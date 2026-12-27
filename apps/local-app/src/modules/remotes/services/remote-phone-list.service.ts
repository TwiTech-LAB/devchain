import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { createHash } from 'node:crypto';
import { getEnvConfig } from '../../../common/config/env.config';
import { createLogger } from '../../../common/logging/logger';
import { NotFoundError } from '../../../common/errors/error-types';
import { selectCarriedPhones } from '../../e2ee/services/carried-phones';
import { E2EE_PHONES_CHANGED_EVENT } from '../../e2ee/events/phones-changed.event';
import { E2eeDeviceStoreService } from '../../e2ee/services/e2ee-device-store.service';
import { E2eeVmLinksStore } from '../../e2ee/services/e2ee-vm-links.store';
import {
  MAX_LISTED_PHONES,
  type HomePhoneList,
  type KidTime,
  type VmPhone,
} from '../../e2ee/services/home-phone-list';
import type { PhonesBeforeReset } from '../dtos/phones-before-reset.dto';
import { isClaimedHost } from '../host-api-key';
import { RemoteHostClient, RemoteHostRequestError } from '../operations/remote-host.client';
import type { RemoteHealthState } from '../ports/remote-health.port';

const logger = createLogger('RemotePhoneListService');

type ListContent = Omit<HomePhoneList, 'revision' | 'digest'>;
type VmAnswer = Awaited<ReturnType<RemoteHostClient['getPhones']>>;

/**
 * Tells each VM which phones the user un-paired at Home, until the VM holds that list, and reads
 * the present encryption key of the VM. It does not use the cloud relay, and it works between
 * different versions of DevChain that both have the route.
 *
 * The VM holds the present list only if it reports the same digest. `confirmed` alone does not
 * show it: the user can reset the VM or restore its database.
 */
@Injectable()
export class RemotePhoneListService implements OnModuleDestroy {
  private readonly exchanging = new Map<string, Promise<void>>();
  private readonly rerun = new Set<string>();
  /** The version of each VM that does not have the route. */
  private readonly tooOld = new Map<string, string | null>();
  private health?: (remoteId: string) => RemoteHealthState;
  private stopped = false;

  constructor(
    private readonly links: E2eeVmLinksStore,
    private readonly deviceStore: E2eeDeviceStoreService,
    private readonly host: RemoteHostClient,
  ) {}

  useHealth(read: (remoteId: string) => RemoteHealthState): void {
    this.health = read;
  }

  onModuleDestroy(): void {
    this.stopped = true;
    this.rerun.clear();
  }

  @OnEvent(E2EE_PHONES_CHANGED_EVENT)
  exchangeWithAll(): void {
    if (isVm()) return;
    for (const remoteId of this.links.remoteIds()) {
      if (this.exchanging.has(remoteId)) this.rerun.add(remoteId);
      else void this.exchange(remoteId);
    }
  }

  exchange(remoteId: string): Promise<void> {
    const running = this.exchanging.get(remoteId);
    if (running) return running;
    if (!this.canExchange(remoteId)) return Promise.resolve();
    return this.runAlone(remoteId, () => this.exchangeOnce(remoteId));
  }

  /**
   * Before a reset: saves the un-pairs of the page of this VM and the phones that only it knows, for
   * the VM that replaces it. It never throws, because it must not stop the reset.
   */
  async keepBeforeReset(remoteId: string): Promise<'saved' | 'unreadable'> {
    while (this.exchanging.has(remoteId)) await this.exchanging.get(remoteId);
    let result: 'saved' | 'unreadable' = 'unreadable';
    await this.runAlone(remoteId, async () => {
      // First deliver what waits: only a VM that holds the present list shows which phones the
      // user scanned there after an un-pair at Home. The read below decides, also after a failure.
      await this.exchangeOnce(remoteId).catch(() => undefined);
      const vm = await this.readVm(remoteId);
      // This VM did not get the un-pairs of its predecessor. Its own list does not contain them, so
      // a save now would lose them.
      if (!vm || this.owesUnpairs(remoteId, vm)) return;
      const { kept, scannedThere } = this.snapshotOf(remoteId, vm);
      const { certificateFingerprint, answer } = vm;
      this.links.saveCarried(
        remoteId,
        { certificateFingerprint, phones: kept, unpaired: answer.unpaired },
        scannedThere,
      );
      result = 'saved';
    });
    return result;
  }

  /** The VM is gone. The one that replaces it can have the same version and also the route. */
  forgetVersion(remoteId: string): void {
    this.tooOld.delete(remoteId);
  }

  /** For the reset dialog: the phones that Home does not know. It changes nothing. */
  async phonesBeforeReset(remoteId: string): Promise<PhonesBeforeReset> {
    if (!this.links.remoteIds().includes(remoteId)) throw new NotFoundError('Remote', remoteId);
    try {
      const vm = await this.host.getPhones(remoteId, this.links.read().homeId);
      const { kept, cut, atHome } = this.snapshotOf(remoteId, vm);
      const onlyThere = ({ kid }: VmPhone) => !atHome.has(kid);
      return {
        readable: true,
        phones: kept
          .filter(onlyThere)
          .map(({ kid, name }) => ({ kid, ...(name !== undefined && { name }) })),
        notSaved: cut.filter(onlyThere).length,
      };
    } catch (error) {
      const status = error instanceof RemoteHostRequestError ? error.status : null;
      logger.debug({ remoteId, status }, 'The phones of the VM cannot be read before a reset');
      return { readable: false, phones: [], notSaved: 0 };
    }
  }

  /** One work at a time for each VM. A failure only ends this work. */
  private runAlone(remoteId: string, start: () => Promise<void>): Promise<void> {
    const work = start()
      .catch((error: unknown) => {
        const status = error instanceof RemoteHostRequestError ? error.status : null;
        logger.debug(
          { remoteId, status },
          'Exchange of the phone lists failed; the next poll retries',
        );
      })
      .finally(() => {
        this.exchanging.delete(remoteId);
        if (this.rerun.delete(remoteId)) void this.exchange(remoteId);
      });
    this.exchanging.set(remoteId, work);
    return work;
  }

  private canExchange(remoteId: string): boolean {
    const state = this.health?.(remoteId);
    if (this.stopped || !state?.online || state.apiKeyRejected || isVm()) return false;
    return this.tooOld.get(remoteId) !== state.version;
  }

  /** Reads the VM and saves who it is. Null if it is not the present VM of this remote any more. */
  private async readVm(remoteId: string): Promise<VmAnswer | null> {
    const version = this.health?.(remoteId).version ?? null;
    let vm: VmAnswer;
    try {
      vm = await this.host.getPhones(remoteId, this.links.homeId());
    } catch (error) {
      if (error instanceof RemoteHostRequestError && error.status === 404) {
        this.tooOld.set(remoteId, version);
      }
      throw error;
    }
    if (this.stopped) return null;
    if (!this.links.saveVmAnswer(remoteId, vm.certificateFingerprint, vm.answer)) return null;
    for (const { kid } of this.links.unpairs(remoteId)) this.deviceStore.endUnpairIfPaired(kid);
    return vm;
  }

  private async exchangeOnce(remoteId: string): Promise<void> {
    const vm = await this.readVm(remoteId);
    if (!vm) return;
    const { answer } = vm;
    const phones = this.deviceStore.readPairedPhones();
    if (!phones) {
      logger.warn('The paired phones cannot be read, so the VMs get no list');
      return;
    }

    let content = this.content(remoteId, vm, phones);
    let digest = digestOf(content);
    if (digest === answer.digest) {
      this.confirm(remoteId, content);
      const scannedThere = scannedOnVm(content.unpaired, answer);
      if (scannedThere.length === 0) return;
      this.links.dropUnpairs(remoteId, scannedThere);
      content = this.content(remoteId, vm, phones);
      digest = digestOf(content);
    }

    try {
      await this.host.putPhones(remoteId, { ...content, revision: answer.revision + 1, digest });
    } catch (error) {
      const isOlder =
        error instanceof RemoteHostRequestError && error.hostCode === 'PHONE_LIST_REVISION';
      if (!isOlder) this.links.unconfirmUnpairs(remoteId);
      throw error;
    }
    this.confirm(remoteId, content);
  }

  private owesUnpairs(remoteId: string, { certificateFingerprint }: VmAnswer): boolean {
    const carried = this.links.carried(remoteId);
    return (
      carried !== undefined &&
      carried.unpaired.length > 0 &&
      carried.certificateFingerprint !== certificateFingerprint
    );
  }

  /** The VM holds this list. */
  private confirm(remoteId: string, content: ListContent): void {
    this.links.confirmUnpairs(remoteId, content.unpaired);
    this.links.dropCarriedUnpairs(remoteId, content.pageUnpaired);
  }

  /** What a reset saves of the phones of this VM. The dialog shows the same. */
  private snapshotOf(remoteId: string, vm: VmAnswer) {
    const { answer } = vm;
    const phones = this.deviceStore.readPairedPhones();
    const own = this.links.unpairs(remoteId);
    // As in an exchange: the VM holds the un-pair and accepts the phone, so the user scanned it.
    const holdsList = phones && digestOf(this.content(remoteId, vm, phones)) === answer.digest;
    const scannedThere = holdsList ? scannedOnVm(own, answer) : [];
    const stillUnpaired = own.filter((item) => !scannedThere.includes(item));
    const atHome = new Set(phones?.map(({ kid }) => kid));
    const selected = selectCarriedPhones(
      this.links.carried(remoteId)?.phones ?? [],
      answer.phones.filter(({ kid }) => !atHome.has(kid)),
      new Set([...answer.unpaired, ...stillUnpaired].map(({ kid }) => kid)),
    );
    return { ...selected, scannedThere, atHome };
  }

  private content(
    remoteId: string,
    { certificateFingerprint }: VmAnswer,
    phones: ReadonlyArray<{ kid: string; verified: boolean }>,
  ): ListContent {
    const { homeId, ended = [], vms } = this.links.read();
    const { carried, unpaired = [] } = vms[remoteId] ?? {};
    const isOldVm = carried?.certificateFingerprint === certificateFingerprint;
    const kids = new Set(
      [
        ...phones.filter(({ verified }) => verified),
        ...(carried?.phones ?? []),
        ...phones.filter(({ verified }) => !verified),
      ].map(({ kid }) => kid),
    );
    return {
      v: 1,
      homeId,
      phones: [...kids].slice(0, MAX_LISTED_PHONES).sort(),
      unpaired: byKid(unpaired.map(({ kid, at }) => ({ kid, at }))),
      ended: byKid(ended.map(({ kid, at }) => ({ kid, at }))),
      // The old VM has these un-pairs. If it confirmed them, the new one would never get them.
      pageUnpaired: byKid(
        (isOldVm ? [] : (carried?.unpaired ?? [])).map(({ kid, at, name }) => ({
          kid,
          at,
          ...(name !== undefined && { name }),
        })),
      ),
    };
  }
}

/** The un-pairs whose phone the VM accepts although it holds them. */
function scannedOnVm(items: readonly KidTime[], answer: VmAnswer['answer']): KidTime[] {
  const accepted = new Set(answer.phones.map(({ kid }) => kid));
  return items.filter(({ kid }) => accepted.has(kid));
}

function isVm(): boolean {
  return isClaimedHost(getEnvConfig().DEVCHAIN_HOST_ETC_DIR);
}

function byKid<T extends KidTime>(items: T[]): T[] {
  return items.sort((a, b) => (a.kid < b.kid ? -1 : 1));
}

function digestOf({ v, homeId, phones, unpaired, ended, pageUnpaired }: ListContent): string {
  const content = [v, homeId, phones, unpaired, ended, pageUnpaired];
  return createHash('sha256').update(JSON.stringify(content)).digest('hex');
}
