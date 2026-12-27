import { Inject, Injectable } from '@nestjs/common';
import Database from 'better-sqlite3';
import { base64ToBytes, deriveKid } from '@devchain/shared';
import { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError, ValidationError } from '../../../common/errors/error-types';
import { createLogger } from '../../../common/logging/logger';
import { readSettingValue, writeSettingValue } from '../../settings/local/project-settings-slices';
import { DB_CONNECTION } from '../../storage/db/db.provider';
import { getRawSqliteClient } from '../../storage/db/sqlite-raw';
import { TransactionRunner } from '../../storage/db/transaction-runner';
import { STORAGE_SERVICE, type RemoteStorage } from '../../storage/interfaces/storage.interface';
import { CarriedSchema, type Carried } from './carried-phones';
import {
  KidTimeSchema,
  VmPublicKeySchema,
  type KidTime,
  type VmPhones,
  type VmPublicKey,
} from './home-phone-list';

const logger = createLogger('E2eeVmLinks');

const VM_LINKS_KEY = 'cloud.e2ee.vmLinks';
/** For the ended un-pairs and for the old VM keys. */
const HISTORY_LIMIT = 200;

const VmLinkSchema = z
  .object({
    certificateFingerprint: z.string().optional(),
    key: VmPublicKeySchema.optional(),
    instanceId: z.string().nullable().optional(),
    unpaired: z.array(KidTimeSchema.extend({ confirmed: z.literal(true).optional() })),
    carried: CarriedSchema.optional(),
  })
  .passthrough();
const VmLinksSchema = z
  .object({
    v: z.literal(1),
    homeId: z.string().uuid(),
    vms: z.record(VmLinkSchema),
    ended: z.array(KidTimeSchema).optional(),
    removedKeys: z.array(KidTimeSchema),
  })
  .passthrough();
export type VmLink = z.infer<typeof VmLinkSchema>;
export type VmLinks = z.infer<typeof VmLinksSchema>;

/** The present keys of the VMs of this Home, and the keys that no VM has any more. */
export interface NamedVmKeys {
  vms: Array<VmPublicKey & { instanceId: string | null; name: string }>;
  removedKids: string[];
}

/** Whether a VM already confirmed an un-pair of this computer. */
export interface VmUnpairState {
  remoteId: string;
  confirmed: boolean;
}

const time = (item: KidTime) => Date.parse(item.at);
const includes = (items: readonly KidTime[], { kid, at }: KidTime) =>
  items.some((item) => item.kid === kid && item.at === at);
const newest = (items: KidTime[]) =>
  [...items].sort((a, b) => time(b) - time(a)).slice(0, HISTORY_LIMIT);

/**
 * What Home knows about each of its VMs for the exchange of the phone lists: the encryption key of
 * the VM, and the un-pairs of the user that the VM must still get or confirm.
 *
 * Only an un-pair that the user made for a VM writes an `unpaired` item. A cleanup, a sign-out or
 * the removal of a VM never does.
 */
@Injectable()
export class E2eeVmLinksStore {
  private readonly sqlite: Database.Database;
  private readonly transactionRunner: TransactionRunner;

  constructor(
    @Inject(DB_CONNECTION) db: BetterSQLite3Database,
    @Inject(STORAGE_SERVICE)
    private readonly storage: Pick<RemoteStorage, 'listRemoteOperatorLinkRegistrations'>,
  ) {
    this.sqlite = getRawSqliteClient(db);
    this.transactionRunner = new TransactionRunner(this.sqlite);
  }

  /** The present VMs with their keys. A read never writes, so a damaged row stays as it is. */
  read(): VmLinks {
    return this.withPresentVms(this.load() ?? this.empty());
  }

  /**
   * What Home tells a phone about its VMs. A VM whose certificate is not the one that gave the key,
   * for example during a reset, is in neither list. Throws if the row is damaged: an empty answer
   * would say that this Home has no VM.
   */
  namedKeys(): NamedVmKeys {
    const saved = this.load();
    if (!saved && this.readRow() !== undefined) {
      throw new AppError('The saved keys of the VMs cannot be read.', 'VM_KEYS_UNREADABLE', 500);
    }
    const links = this.withPresentVms(saved ?? this.empty());
    return {
      vms: this.registrations().flatMap(({ id, name, tlsFingerprint }) => {
        const vm = links.vms[id];
        if (!vm?.key || !tlsFingerprint || vm.certificateFingerprint !== tlsFingerprint) return [];
        const { kid, publicKeyB64 } = vm.key;
        return [{ kid, publicKeyB64, instanceId: vm.instanceId ?? null, name }];
      }),
      removedKids: withoutPresentKeys(links).map(({ kid }) => kid),
    };
  }

  /** The identity of this Home for its VMs. It must be saved before a VM sees it. */
  homeId(): string {
    return this.change((links) => links.homeId);
  }

  remoteIds(): string[] {
    return this.registrations().map(({ id }) => id);
  }

  /** The un-pairs that the user made for this VM. */
  unpairs(remoteId: string): VmLink['unpaired'] {
    return this.read().vms[remoteId]?.unpaired ?? [];
  }

  /** What the last save before a reset kept for this VM. */
  carried(remoteId: string): Carried | undefined {
    return this.read().vms[remoteId]?.carried;
  }

  /** The VMs that must un-pair each phone, by kid. */
  unpairStates(): Map<string, VmUnpairState[]> {
    const states = new Map<string, VmUnpairState[]>();
    for (const [remoteId, vm] of Object.entries(this.read().vms)) {
      for (const { kid, confirmed } of vm.unpaired) {
        states.set(kid, [...(states.get(kid) ?? []), { remoteId, confirmed: confirmed === true }]);
      }
    }
    return states;
  }

  /** When the last un-pair of this phone ended. A new un-pair must be later than this. */
  endedAt(kid: string): string | undefined {
    return this.read().ended?.find((item) => item.kid === kid)?.at;
  }

  /**
   * The user un-pairs a phone on these VMs too. Throws for an unknown VM. The caller owns the
   * transaction, so nothing is saved then.
   */
  addUnpair(kid: string, at: string, remoteIds: readonly string[]): void {
    if (remoteIds.length === 0) return;
    this.apply((links) => {
      const present = new Set(this.remoteIds());
      for (const remoteId of new Set(remoteIds)) {
        if (!present.has(remoteId)) throw new ValidationError('Unknown VM', { remoteId });
        const vm = this.vm(links, remoteId);
        vm.unpaired = [...vm.unpaired.filter((item) => item.kid !== kid), { kid, at }];
        if (vm.carried) vm.carried.phones = vm.carried.phones.filter((item) => item.kid !== kid);
      }
    });
  }

  /**
   * The un-pair of a phone at Home is over. `notBefore` is the time of that un-pair: the end is
   * never earlier, also if the clock went back. The caller owns the transaction.
   */
  endUnpair(kid: string, notBefore?: string): void {
    this.apply((links) => {
      const times = [Date.now(), ...(notBefore ? [Date.parse(notBefore)] : [])];
      for (const vm of Object.values(links.vms)) {
        for (const item of vm.unpaired) if (item.kid === kid) times.push(time(item));
        vm.unpaired = vm.unpaired.filter((item) => item.kid !== kid);
      }
      const ended = links.ended ?? [];
      for (const item of ended) if (item.kid === kid) times.push(time(item));
      const at = new Date(Math.max(...times)).toISOString();
      links.ended = newest([...ended.filter((item) => item.kid !== kid), { kid, at }]);
    });
  }

  /**
   * Saves who the VM is. Returns false, and saves nothing, if the VM did not answer over the saved
   * certificate of this remote, because the user can have replaced or removed it since then.
   */
  saveVmAnswer(
    remoteId: string,
    certificateFingerprint: string,
    answer: Pick<VmPhones, 'key' | 'instanceId' | 'revision' | 'unpaired'>,
  ): boolean {
    return this.change((links) => {
      const isPresent = this.registrations().some(
        ({ id, tlsFingerprint }) => id === remoteId && tlsFingerprint === certificateFingerprint,
      );
      if (!isPresent) return false;
      const vm = this.vm(links, remoteId);
      vm.certificateFingerprint = certificateFingerprint;
      vm.instanceId = answer.instanceId;
      if (answer.key && isOwnKid(answer.key)) {
        if (vm.key && vm.key.kid !== answer.key.kid) removeKey(links, vm.key);
        vm.key = answer.key;
      } else if (answer.key) {
        logger.warn({ remoteId }, 'The key of the VM does not match its ID and is not saved');
      }
      // The VM has no list, so it does not hold an un-pair that it confirmed before.
      if (answer.revision === 0) unconfirm(vm);
      // The user can cancel a reset and scan a phone on this VM again. The saved list must follow.
      if (vm.carried?.certificateFingerprint === certificateFingerprint) {
        vm.carried.unpaired = answer.unpaired;
      }
      return true;
    });
  }

  /** The VM holds these un-pairs. One that the user made in the meantime stays open. */
  confirmUnpairs(remoteId: string, sent: readonly KidTime[]): void {
    if (sent.length === 0) return;
    this.changeVm(remoteId, (vm) => {
      for (const item of vm.unpaired) if (includes(sent, item)) item.confirmed = true;
    });
  }

  unconfirmUnpairs(remoteId: string): void {
    this.changeVm(remoteId, unconfirm);
  }

  /** The user scanned these phones on the VM after the un-pair, so it is over there. */
  dropUnpairs(remoteId: string, scanned: readonly KidTime[]): void {
    this.changeVm(remoteId, (vm) => {
      vm.unpaired = vm.unpaired.filter((item) => !includes(scanned, item));
    });
  }

  /**
   * Replaces what the reset of this VM needs. It is never merged with an older save: an old un-pair
   * could refuse a phone that the user scanned again.
   */
  saveCarried(remoteId: string, carried: Carried, scanned: readonly KidTime[]): void {
    this.change((links) => {
      const vm = this.vm(links, remoteId);
      vm.carried = carried;
      vm.unpaired = vm.unpaired.filter((item) => !includes(scanned, item));
    });
  }

  /** The new VM holds these un-pairs of the old one now. */
  dropCarriedUnpairs(remoteId: string, sent: readonly KidTime[]): void {
    if (sent.length === 0) return;
    this.changeVm(remoteId, (vm) => {
      if (!vm.carried) return;
      vm.carried.unpaired = vm.carried.unpaired.filter((item) => !includes(sent, item));
    });
  }

  private changeVm(remoteId: string, change: (vm: VmLink) => void): void {
    this.change((links) => {
      const vm = links.vms[remoteId];
      if (vm) change(vm);
    });
  }

  private vm(links: VmLinks, remoteId: string): VmLink {
    return (links.vms[remoteId] ??= { unpaired: [] });
  }

  private change<T>(change: (links: VmLinks) => T): T {
    let result!: T;
    this.transactionRunner.runImmediate(() => {
      result = this.apply(change);
    });
    return result;
  }

  private apply<T>(change: (links: VmLinks) => T): T {
    const saved = this.load();
    const before = JSON.stringify(saved);
    const links = this.withPresentVms(saved ?? this.empty());
    const result = change(links);
    links.removedKeys = withoutPresentKeys(links);
    if (JSON.stringify(links) !== before) writeSettingValue(this.sqlite, VM_LINKS_KEY, links);
    return result;
  }

  /** No code that deletes a remote knows this store, so each use compares with the present ones. */
  private withPresentVms(links: VmLinks): VmLinks {
    const present = new Set(this.remoteIds());
    for (const [remoteId, vm] of Object.entries(links.vms)) {
      if (present.has(remoteId)) continue;
      if (vm.key) removeKey(links, vm.key);
      delete links.vms[remoteId];
    }
    return links;
  }

  private registrations() {
    return this.storage.listRemoteOperatorLinkRegistrations();
  }

  private empty(): VmLinks {
    return { v: 1, homeId: randomUUID(), vms: {}, ended: [], removedKeys: [] };
  }

  private readRow(): string | undefined {
    return readSettingValue(this.sqlite, VM_LINKS_KEY);
  }

  private load(): VmLinks | undefined {
    const row = this.readRow();
    if (row === undefined) return undefined;
    try {
      return VmLinksSchema.parse(JSON.parse(row));
    } catch {
      logger.warn('The saved VM links are damaged and are not used');
      return undefined;
    }
  }
}

function isOwnKid({ kid, publicKeyB64 }: VmPublicKey): boolean {
  try {
    return deriveKid(base64ToBytes(publicKeyB64)) === kid;
  } catch {
    return false;
  }
}

function unconfirm(vm: VmLink): void {
  for (const item of vm.unpaired) delete item.confirmed;
}

function removeKey(links: VmLinks, { kid }: VmPublicKey): void {
  links.removedKeys = newest([
    ...links.removedKeys.filter((item) => item.kid !== kid),
    { kid, at: new Date().toISOString() },
  ]);
}

/** A VM that the user added again has its old key, so this key is not removed any more. */
function withoutPresentKeys({ vms, removedKeys }: VmLinks): KidTime[] {
  const present = new Set(Object.values(vms).map((vm) => vm.key?.kid));
  return removedKeys.filter(({ kid }) => !present.has(kid));
}
