/**
 * The exchange of the phone lists between Home and its VMs, in the orders that a user can cause.
 *
 * Layer: integration of the real stores of Home and of two VMs, each on its own SQLite, with the
 * real exchange service. Only HTTP is replaced, and each message goes through its wire schema. The
 * routes, the health poll and the phone itself are in `phone-list.two-instance.integration.spec.ts`.
 */
import { bytesToBase64, fromX25519PrivateKey } from '@devchain/shared';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AppError } from '../../../common/errors/error-types';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { E2EE_PHONES_CHANGED_EVENT } from '../../e2ee/events/phones-changed.event';
import { E2eeDeviceStoreService } from '../../e2ee/services/e2ee-device-store.service';
import { E2eeVmLinksStore } from '../../e2ee/services/e2ee-vm-links.store';
import {
  HomePhoneListSchema,
  VmPhonesSchema,
  type HomePhoneList,
} from '../../e2ee/services/home-phone-list';
import * as hostApiKey from '../host-api-key';
import { RemoteHostRequestError, type RemoteHostClient } from '../operations/remote-host.client';
import type { RemoteHealthState } from '../ports/remote-health.port';
import { RemotePhoneListService } from './remote-phone-list.service';

const A = 'aaaaaaaa-a00a-469b-91b5-b39f968c11f0';
const B = 'bbbbbbbb-a4d8-4d15-b36a-cc5470807a29';
const LINKS = 'cloud.e2ee.vmLinks';
const DEVICES = 'cloud.e2ee.devices';

const key = (seed: number) => {
  const pair = fromX25519PrivateKey(new Uint8Array(32).fill(seed));
  return { kid: pair.kid, publicKeyB64: bytesToBase64(pair.publicKey) };
};
const phone = { ...key(1), label: 'Pixel' };
const other = { ...key(2), label: 'Tablet' };

type Database = ReturnType<typeof createTestDatabase>;
type SettingsRows = Record<string, unknown>[];
const backup = ({ sqlite }: Database): SettingsRows =>
  sqlite.prepare("SELECT * FROM settings WHERE key LIKE 'cloud.e2ee.%'").all() as SettingsRows;
function restore({ sqlite }: Database, rows: SettingsRows): void {
  sqlite.prepare("DELETE FROM settings WHERE key LIKE 'cloud.e2ee.%'").run();
  const insert = sqlite.prepare(
    `INSERT INTO settings (id, key, value, created_at, updated_at)
     VALUES (@id, @key, @value, @created_at, @updated_at)`,
  );
  for (const row of rows) insert.run(row);
}
const saved = ({ sqlite }: Database, name: string) => {
  const row = sqlite.prepare('SELECT value FROM settings WHERE key = ?').get(name) as
    | { value: string }
    | undefined;
  return row && (JSON.parse(row.value) as Record<string, unknown>);
};

describe('Exchange of the phone lists', () => {
  let onVm = false;
  let now: number;
  let home: ReturnType<typeof makeHome>;
  let vms: Record<string, ReturnType<typeof makeVm>>;
  let puts: Array<{ remoteId: string; list: HomePhoneList }>;

  beforeEach(() => {
    now = Date.parse('2026-12-25T10:00:00.000Z');
    jest.useFakeTimers({ now, doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    jest.spyOn(hostApiKey, 'isClaimedHost').mockImplementation(() => onVm);
    puts = [];
    vms = { [A]: makeVm(3), [B]: makeVm(4) };
    home = makeHome();
    for (const p of [phone, other]) {
      home.scan(p);
      vms[A].deliver(p);
      vms[B].deliver(p);
    }
  });
  afterEach(() => {
    home.service.onModuleDestroy();
    home.db.sqlite.close();
    for (const vm of Object.values(vms)) vm.db.sqlite.close();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function later(ms = 1_000): void {
    now += ms;
    jest.setSystemTime(now);
  }

  /** The actions of a user and of a phone on one machine, each at its own time. */
  function machine(store: E2eeDeviceStoreService, isVm: boolean) {
    const run = <T>(call: () => T): T => {
      later();
      onVm = isVm;
      try {
        return call();
      } finally {
        onVm = false;
      }
    };
    return {
      run,
      store,
      scan: (p: typeof phone, fromThisMachine = true) =>
        run(() =>
          store.add(
            {
              ...p,
              adoptedVia: 'qr',
              ...(fromThisMachine && {
                trust: 'verified',
                verifiedVia: 'qr',
                verifiedAt: new Date().toISOString(),
              }),
            },
            { preserveVerified: !fromThisMachine },
          ),
        ),
      deliver: (p: typeof phone) => run(() => store.reconcile(p)),
      accepts: (p: typeof phone) => {
        try {
          run(() => store.reconcile(p));
          return true;
        } catch (error) {
          expect(error).toMatchObject({ code: 'WORKSPACE_DEVICE_PAIRING_REQUIRED' });
          return false;
        }
      },
      unpair: (p: typeof phone, remoteIds?: string[]) =>
        run(() => store.unpairByUser(p.kid, undefined, remoteIds)),
    };
  }

  function makeVm(seed: number) {
    const db = createTestDatabase();
    const store = new E2eeDeviceStoreService(db.db, new EventEmitter2());
    return {
      db,
      ...machine(store, true),
      online: true,
      version: '0.30.0',
      hasRoute: true,
      answersPut: true,
      fingerprint: 'F'.repeat(64),
      key: key(seed) as { kid: string; publicKeyB64: string } | undefined,
      instanceId: `instance-${seed}` as string | null,
    };
  }

  function makeHome() {
    const db = createTestDatabase();
    const events = new EventEmitter2();
    const remotes = [A, B].map((id) => ({ id, name: id, tlsFingerprint: 'F'.repeat(64) }));
    const links = new E2eeVmLinksStore(db.db, {
      listRemoteOperatorLinkRegistrations: () => remotes,
    });
    const store = new E2eeDeviceStoreService(db.db, events, links);
    const failure = (status: number | null, hostCode: string | null = null) =>
      new RemoteHostRequestError('failed', { remoteId: '', path: '', status, hostCode });
    const reach = (remoteId: string) => {
      const vm = vms[remoteId];
      if (!vm.online) throw failure(null);
      if (!vm.hasRoute) throw failure(404, 'not_found');
      return vm;
    };
    const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
    const host = {
      getPhones: jest.fn(async (remoteId: string, homeId: string) => {
        const vm = reach(remoteId);
        const answer = vm.run(() => ({
          v: 1,
          ...vm.store.phonesForHome(homeId),
          instanceId: vm.instanceId,
          key: vm.key,
        }));
        return {
          answer: VmPhonesSchema.parse(wire(answer)),
          certificateFingerprint: vm.fingerprint,
        };
      }),
      putPhones: jest.fn(async (remoteId: string, list: HomePhoneList) => {
        const vm = reach(remoteId);
        puts.push({ remoteId, list });
        if (!vm.answersPut) throw failure(null);
        try {
          vm.run(() => vm.store.applyHomeList(HomePhoneListSchema.parse(wire(list))));
        } catch (error) {
          throw failure((error as AppError).statusCode, (error as AppError).code);
        }
      }),
    };
    const service = new RemotePhoneListService(links, store, host as unknown as RemoteHostClient);
    service.useHealth(
      (id) =>
        ({
          online: vms[id].online,
          version: vms[id].version,
          versionMatches: vms[id].version === '0.30.0',
          apiKeyRejected: false,
        }) as RemoteHealthState,
    );
    return {
      db,
      events,
      remotes,
      links,
      host,
      service,
      ...machine(store, false),
      waiting: (p: typeof phone = phone) =>
        store
          .listUnpaired()
          .find(({ kid }) => kid === p.kid)
          ?.vms?.filter(({ confirmed }) => !confirmed)
          .map(({ remoteId }) => remoteId) ?? [],
    };
  }

  /** The next health polls. */
  async function poll(times = 2): Promise<void> {
    for (let i = 0; i < times; i++) {
      for (const { id } of home.remotes) await home.service.exchange(id);
    }
  }

  it('changes no phone without an un-pair, and repeats no list without a change', async () => {
    const onlyThere = { ...key(9), label: 'Only on the VM' };
    vms[A].deliver(onlyThere);
    const before = Object.values(vms).map(({ db }) => saved(db, DEVICES));

    await poll(3);

    expect(puts.map(({ remoteId }) => remoteId)).toEqual([A, B]);
    expect(Object.values(vms).map(({ db }) => saved(db, DEVICES))).toEqual(before);
    expect(vms[A].accepts(onlyThere)).toBe(true);
  });

  it('sends at most 1,000 phones: the verified ones, then the oldest', async () => {
    type Directory = { devices: Record<string, Record<string, unknown>> };
    const write = (change: (devices: Directory['devices']) => Directory['devices']) => {
      const directory = saved(home.db, DEVICES) as Directory;
      directory.devices = change(directory.devices);
      home.db.sqlite
        .prepare('UPDATE settings SET value = ? WHERE key = ?')
        .run(JSON.stringify(directory), DEVICES);
    };
    const invented = (i: number) => {
      const kid = i.toString(16).padStart(32, '0');
      const addedAt = new Date(Date.parse('2027-01-01') + i).toISOString();
      return [kid, { kid, publicKeyB64: phone.publicKeyB64, trust: 'unverified', addedAt }];
    };
    write((devices) => ({
      ...devices,
      ...Object.fromEntries(Array.from({ length: 1_500 }, (_, i) => invented(i))),
    }));

    await poll();
    const [first] = puts;
    expect(first.list.phones).toHaveLength(1_000);
    expect(first.list.phones).toEqual(
      expect.arrayContaining([phone.kid, other.kid, invented(997)[0] as string]),
    );
    expect(first.list.phones).not.toContain(invented(998)[0]);
    expect(vms[A].store.phonesForHome(first.list.homeId).phones).toHaveLength(2);

    write((devices) =>
      Object.fromEntries([
        ...Object.entries(devices).reverse(),
        invented(2_000) as [string, never],
      ]),
    );
    await poll();
    expect(puts.map(({ remoteId }) => remoteId)).toEqual([A, B]);
  });

  it('un-pairs the selected VMs, also one that is offline, until one scan at Home', async () => {
    vms[B].online = false;
    home.unpair(phone, [A, B]);
    await poll();

    expect([home.accepts(phone), vms[A].accepts(phone), vms[B].accepts(phone)]).toEqual([
      false,
      false,
      true,
    ]);
    expect(home.waiting()).toEqual([B]);
    expect(vms[A].store.listUnpaired()).toEqual([
      { kid: phone.kid, name: 'Pixel', at: expect.any(String) },
    ]);
    vms[B].online = true;
    await poll();
    expect(vms[B].accepts(phone)).toBe(false);
    expect(home.waiting()).toEqual([]);

    home.scan(phone);
    await poll();
    for (const machine of [home, vms[A], vms[B]]) expect(machine.accepts(phone)).toBe(true);
    expect(vms[A].store.get(phone.kid)?.trust).toBe('unverified');
    for (const machine of [home, vms[A], vms[B]]) expect(machine.accepts(other)).toBe(true);
  });

  it('keeps the phone on a VM that the user did not select', async () => {
    home.unpair(phone, [B]);
    await poll();
    expect([vms[A].accepts(phone), vms[B].accepts(phone)]).toEqual([true, false]);
    expect(home.store.listUnpaired()).toMatchObject([{ vms: [{ remoteId: B, confirmed: true }] }]);
  });

  it.each([
    ['a removal that the phone or an agent asked for', () => void home.store.revoke(phone.kid)],
    [
      'a new key with the same installation ID',
      () => {
        const installId = '11111111-1111-4111-8111-111111111111';
        home.store.reconcile(phone, undefined, { installId });
        home.store.reconcile(key(8), undefined, { installId });
      },
    ],
    ['Remove or Destroy of the VM', () => void home.remotes.splice(0, 1)],
    [
      'Reset of the VM',
      () => {
        const { db } = vms[A];
        vms[A] = makeVm(7);
        db.sqlite.close();
        vms[A].fingerprint = home.remotes[0].tlsFingerprint = 'E'.repeat(64);
      },
    ],
  ])('un-pairs no phone on a VM after %s', async (_name, action) => {
    await poll();
    action();
    await poll();

    const { vms: links } = home.links.read();
    expect(Object.values(links).flatMap(({ unpaired }) => unpaired)).toEqual([]);
    expect(puts.flatMap(({ list }) => [...list.unpaired, ...list.pageUnpaired])).toEqual([]);
    for (const vm of Object.values(vms)) expect(vm.accepts(phone)).toBe(true);
  });

  it.each([false, true])(
    'tells a VM that was offline about a scan before a new un-pair (removed and added: %s)',
    async (addedAgain) => {
      home.unpair(phone, [A]);
      await poll();
      vms[A].unpair(other);
      vms[A].online = false;
      home.scan(phone);
      home.unpair(phone);
      await poll();
      if (addedAgain) {
        const remote = home.remotes.shift()!;
        await poll();
        const id = 'cccccccc-a00a-469b-91b5-b39f968c11f0';
        home.remotes.push({ ...remote, id });
        vms[id] = vms[A];
        delete vms[A];
      }
      const vm = vms[home.remotes.find(({ id }) => id !== B)!.id];
      vm.online = true;
      await poll();

      expect(home.accepts(phone)).toBe(false);
      expect(vm.accepts(phone)).toBe(true);
      expect(vm.accepts(other)).toBe(false);
    },
  );

  it('keeps a newer un-pair when only the database of Home is restored', async () => {
    home.unpair(phone, [A]);
    home.scan(phone);
    home.unpair(phone);
    await poll();
    const old = backup(home.db);
    home.scan(phone);
    home.unpair(phone, [A]);
    await poll();
    const { revision } = puts.at(-1)!.list;

    restore(home.db, old);
    await poll();

    // It can still send its list, but the old end in it is not for the newer un-pair.
    expect(puts.at(-1)!.list.revision).toBeGreaterThan(revision);
    expect(vms[A].accepts(phone)).toBe(false);
  });

  it('makes a new un-pair later than the last end, also if the clock went back', async () => {
    home.unpair(phone, [A]);
    home.scan(phone);
    later(-3_600_000);
    home.unpair(phone, [A]);
    await poll();
    expect(vms[A].accepts(phone)).toBe(false);
    home.scan(phone);
    await poll();
    expect(vms[A].accepts(phone)).toBe(true);
  });

  it('keeps the un-pair of the page of a VM until a scan there', async () => {
    vms[A].unpair(phone);
    home.unpair(phone, [A]);
    await poll();
    home.scan(phone);
    await poll();
    expect(vms[A].accepts(phone)).toBe(false);
    vms[A].scan(phone);
    await poll();
    expect(vms[A].accepts(phone)).toBe(true);
  });

  it('ends with a scan on the VM, and does not come back', async () => {
    home.unpair(phone, [A]);
    await poll();
    vms[A].scan(phone);
    await poll();
    const count = puts.length;
    // A changed list still goes out, and the un-pair is not in it.
    home.deliver({ ...key(8), label: 'New' });
    await poll(3);

    expect(vms[A].accepts(phone)).toBe(true);
    expect(home.accepts(phone)).toBe(false);
    expect(home.waiting()).toEqual([]);
    expect(puts.slice(count).filter(({ remoteId }) => remoteId === A)).toHaveLength(1);
    expect(puts.at(-1)!.list.unpaired).toEqual([]);
  });

  it('does not repeat an un-pair after a scan on a VM whose clock is late', async () => {
    home.unpair(phone, [A]);
    await poll();
    later(-3_600_000);
    vms[A].scan(phone);
    later(3_600_000);
    // The next list is another one, so it names the un-pair again.
    home.deliver({ ...key(8), label: 'New' });
    await poll();
    expect(puts.filter(({ list }) => list.unpaired.length > 0).length).toBeGreaterThan(1);
    expect(vms[A].accepts(phone)).toBe(true);
    expect(home.waiting()).toEqual([]);
  });

  it.each([
    ['on the same machine', true],
    // The record then keeps its old dates, so only the noted time shows the scan.
    ['from another machine', false],
  ])('lets a scan %s win over an un-pair that waits', async (_name, fromThisMachine) => {
    vms[A].scan(phone);
    vms[A].online = false;
    home.unpair(phone, [A]);
    vms[A].scan(phone, fromThisMachine);
    const record = vms[A].store.get(phone.kid);
    vms[A].online = true;
    await poll();

    expect(vms[A].store.get(phone.kid)).toEqual(record);
    expect(home.waiting()).toEqual([]);
  });

  it.each(['replaced', 'restored'])(
    'un-pairs again on a VM whose database is %s after its confirmation',
    async (change) => {
      await poll();
      const old = backup(vms[A].db);
      home.unpair(phone, [A]);
      await poll();
      expect(home.waiting()).toEqual([]);

      restore(vms[A].db, change === 'restored' ? old : []);
      vms[A].deliver(phone);
      vms[A].answersPut = false;
      let waitsDuringPut: string[] = [];
      const put = home.host.putPhones.getMockImplementation()!;
      home.host.putPhones.mockImplementation((remoteId, list) => {
        waitsDuringPut = home.waiting();
        return put(remoteId, list);
      });
      await home.service.exchange(A);
      expect(waitsDuringPut).toEqual(change === 'replaced' ? [A] : []);
      expect(home.waiting()).toEqual([A]);

      vms[A].answersPut = true;
      await poll();
      expect(vms[A].accepts(phone)).toBe(false);
      expect(home.waiting()).toEqual([]);
    },
  );

  it('finishes an un-pair whose answer got lost', async () => {
    const put = home.host.putPhones.getMockImplementation()!;
    home.unpair(phone, [A]);
    await poll(0);
    await new Promise((resolve) => setImmediate(resolve));
    restore(vms[A].db, []);
    home.host.putPhones.mockImplementationOnce(async (remoteId, list) => {
      await put(remoteId, list);
      throw new Error('socket hang up');
    });
    await home.service.exchange(A);
    expect(home.waiting()).toEqual([A]);
    const count = puts.length;
    await home.service.exchange(A);
    expect(home.waiting()).toEqual([]);
    expect(puts).toHaveLength(count);
  });

  it('refuses a late older list and changes nothing', async () => {
    home.unpair(phone, [A]);
    await poll();
    const { list } = puts.find(({ remoteId }) => remoteId === A)!;
    home.scan(phone);
    await poll();
    const before = backup(vms[A].db);

    let refusal: unknown;
    try {
      vms[A].run(() => vms[A].store.applyHomeList(list));
    } catch (error) {
      refusal = error;
    }

    const { revision } = puts.filter(({ remoteId }) => remoteId === A).at(-1)!.list;
    expect(refusal).toMatchObject({
      code: 'PHONE_LIST_REVISION',
      statusCode: 409,
      details: { revision },
    });
    expect(backup(vms[A].db)).toEqual(before);
  });

  it('lets only the same Home end its un-pair', async () => {
    home.unpair(phone, [A]);
    await poll();
    const { list } = puts.find(({ remoteId }) => remoteId === A)!;
    const second = {
      ...list,
      homeId: '99999999-a00a-469b-91b5-b39f968c11f0',
      phones: [phone.kid],
      unpaired: [],
      ended: [{ kid: phone.kid, at: '2027-01-01T00:00:00.000Z' }],
    };
    vms[A].run(() => vms[A].store.applyHomeList(second));
    expect(vms[A].accepts(phone)).toBe(false);
  });

  it('takes an un-pair of the page of the VM, and keeps a later one', () => {
    const list = (revision: number, at: string): HomePhoneList => ({
      v: 1,
      homeId: '99999999-a00a-469b-91b5-b39f968c11f0',
      revision,
      digest: 'd'.repeat(64),
      phones: [phone.kid],
      unpaired: [],
      ended: [],
      pageUnpaired: [{ kid: phone.kid, at, name: 'Old name' }],
    });
    const vm = vms[A];
    later();
    const first = new Date(now).toISOString();
    vm.run(() => vm.store.applyHomeList(list(1, first)));
    expect(vm.store.phonesForHome(list(1, first).homeId).unpaired).toEqual([
      { kid: phone.kid, at: first, name: 'Pixel' },
    ]);
    vm.run(() => vm.store.applyHomeList(list(2, '2020-01-01T00:00:00.000Z')));
    expect(vm.store.listUnpaired()).toMatchObject([{ at: first }]);
    expect(vm.accepts(phone)).toBe(false);
  });

  it.each([
    ['damaged JSON', '{'],
    ['another version', JSON.stringify({ v: 2, devices: {} })],
    ['a wrong shape', JSON.stringify({ v: 1, devices: [] })],
  ])('sends nothing if the phones of Home cannot be read: %s', async (_name, value) => {
    home.db.sqlite.prepare('UPDATE settings SET value = ? WHERE key = ?').run(value, DEVICES);
    await poll();
    expect(puts).toEqual([]);

    home.db.sqlite.prepare('DELETE FROM settings WHERE key = ?').run(DEVICES);
    await poll();
    expect(puts[0].list.phones).toEqual([]);
  });

  it('sends nothing to a VM without the route until its version changes', async () => {
    vms[A].hasRoute = false;
    vms[A].version = '0.29.0';
    // As the first versions saved a phone: without a trust level.
    const { kid, publicKeyB64, label } = phone;
    const oldRow = { kid, publicKeyB64, label, addedAt: '2026-01-02T03:04:05.000Z' };
    vms[A].db.sqlite
      .prepare('UPDATE settings SET value = ? WHERE key = ?')
      .run(JSON.stringify({ v: 1, devices: { [kid]: oldRow } }), DEVICES);
    home.unpair(phone, [A]);
    await poll(3);
    expect(home.host.getPhones.mock.calls.filter(([id]) => id === A)).toHaveLength(1);
    expect(puts.filter(({ remoteId }) => remoteId === A)).toEqual([]);
    expect(vms[A].accepts(phone)).toBe(true);
    expect(home.waiting()).toEqual([A]);

    vms[A].hasRoute = true;
    // Still not the version of Home.
    vms[A].version = '0.29.1';
    await poll();
    expect(vms[A].accepts(phone)).toBe(false);
    expect(home.waiting()).toEqual([]);
  });

  it('starts at once after a change, and once more for a change during an exchange', async () => {
    home.events.on(E2EE_PHONES_CHANGED_EVENT, () => home.service.exchangeWithAll());
    const put = home.host.putPhones.getMockImplementation()!;
    home.host.putPhones.mockImplementationOnce((remoteId, list) => {
      home.unpair(phone, [A]);
      return put(remoteId, list);
    });
    home.remotes.pop();
    home.deliver({ ...key(8), label: 'New' });
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(puts).toHaveLength(2);
    expect(vms[A].accepts(phone)).toBe(false);
    expect(home.waiting()).toEqual([]);
  });

  it('does nothing on a claimed VM', async () => {
    onVm = true;
    await home.service.exchange(A);
    home.service.exchangeWithAll();
    expect(home.host.getPhones).not.toHaveBeenCalled();
  });

  describe('a reset of a VM', () => {
    const FINGERPRINTS = ['E', 'D', 'C'].map((c) => c.repeat(64));
    let resets: number;
    beforeEach(() => {
      resets = 0;
    });

    /** The VM is gone and a new one answers under another certificate, before its first exchange. */
    function replaceVm(): void {
      vms[A].db.sqlite.close();
      vms[A] = makeVm(20 + resets);
      vms[A].fingerprint = home.remotes[0].tlsFingerprint = FINGERPRINTS[resets++];
    }
    const keep = () => home.service.keepBeforeReset(A);
    const carried = () => home.links.carried(A)!;

    it('gives the un-pairs of the page to the new VM only, also after a lost answer', async () => {
      vms[A].unpair(phone);
      expect(await keep()).toBe('saved');
      // The poll still reaches the old VM between the save and the delete.
      await poll();
      expect(carried().unpaired).toHaveLength(1);
      expect(puts.filter(({ list }) => list.pageUnpaired.length > 0)).toEqual([]);

      replaceVm();
      vms[A].deliver(phone);
      const put = home.host.putPhones.getMockImplementation()!;
      home.host.putPhones.mockImplementationOnce(async (remoteId, list) => {
        await put(remoteId, list);
        throw new Error('socket hang up');
      });
      await home.service.exchange(A);
      expect(vms[A].store.listUnpaired()).toMatchObject([{ kid: phone.kid, name: 'Pixel' }]);
      expect(carried().unpaired).toHaveLength(1);
      vms[A].scan(phone);
      await poll(3);
      expect(carried().unpaired).toEqual([]);
      expect(vms[A].accepts(phone)).toBe(true);
    });

    it.each([
      ['takes the list', 'saved'],
      ['does not take the list', 'unreadable'],
    ])(
      'loses no un-pair if the next reset comes before an exchange and the VM %s',
      async (_name, result) => {
        vms[A].unpair(phone);
        await keep();
        replaceVm();
        if (result === 'unreadable') {
          home.host.putPhones.mockImplementationOnce(async () => {
            throw new Error('socket hang up');
          });
        }
        expect(await keep()).toBe(result);
        expect(carried().unpaired).toMatchObject([{ kid: phone.kid }]);
        replaceVm();
        vms[A].deliver(phone);
        await poll();
        expect(vms[A].accepts(phone)).toBe(false);
      },
    );

    it('sends the un-pairs from Home again', async () => {
      home.unpair(phone, [A]);
      await poll();
      await keep();
      replaceVm();
      vms[A].deliver(phone);
      expect(carried().phones).toEqual([]);
      await poll();
      expect(vms[A].accepts(phone)).toBe(false);
      expect(home.waiting()).toEqual([]);
    });

    it('does not refuse a phone that the user scanned on the old VM after an un-pair at Home', async () => {
      home.unpair(phone, [A]);
      await poll();
      vms[A].scan(phone);
      expect(await home.service.phonesBeforeReset(A)).toEqual({
        readable: true,
        phones: [{ kid: phone.kid, name: 'Pixel' }],
        notSaved: 0,
      });
      expect(home.links.unpairs(A)).toHaveLength(1);
      await keep();
      replaceVm();
      vms[A].deliver(phone);
      await poll();
      expect(vms[A].accepts(phone)).toBe(true);
    });

    it('sees such a scan also while another un-pair at Home waits for the VM', async () => {
      home.unpair(phone, [A]);
      await poll();
      home.unpair(other, [A]);
      vms[A].scan(phone);
      expect(await keep()).toBe('saved');
      replaceVm();
      vms[A].deliver(phone);
      vms[A].deliver(other);
      await poll();
      expect([vms[A].accepts(phone), vms[A].accepts(other)]).toEqual([true, false]);
    });

    it('saves the un-pairs of the page also if the VM does not take the list', async () => {
      vms[A].unpair(phone);
      vms[A].answersPut = false;
      home.unpair(other, [A]);
      expect(await keep()).toBe('saved');
      replaceVm();
      vms[A].deliver(phone);
      vms[A].deliver(other);
      await poll();
      expect([vms[A].accepts(phone), vms[A].accepts(other)]).toEqual([false, false]);
    });

    it('does not refuse a phone that an older version of the VM scanned again', async () => {
      vms[A].unpair(phone);
      later();
      // An older version does not know the list and saves a scanned phone beside it.
      const directory = saved(vms[A].db, DEVICES) as { devices: Record<string, unknown> };
      const addedAt = new Date(now).toISOString();
      directory.devices[phone.kid] = { ...phone, trust: 'verified', verifiedAt: addedAt, addedAt };
      vms[A].db.sqlite
        .prepare('UPDATE settings SET value = ? WHERE key = ?')
        .run(JSON.stringify(directory), DEVICES);
      await keep();
      replaceVm();
      vms[A].deliver(phone);
      await poll();
      expect(vms[A].accepts(phone)).toBe(true);
    });

    it('does not use an old save for a phone that the user scanned again', async () => {
      vms[A].unpair(phone);
      await keep();
      replaceVm();
      await poll();
      vms[A].scan(phone);
      vms[A].online = false;
      expect(await keep()).toBe('unreadable');
      replaceVm();
      vms[A].deliver(phone);
      await poll();
      expect(vms[A].accepts(phone)).toBe(true);
    });

    it('follows the old VM after a cancelled reset', async () => {
      vms[A].unpair(phone);
      await keep();
      vms[A].scan(phone);
      await poll();
      vms[A].online = false;
      expect(await keep()).toBe('unreadable');
      replaceVm();
      vms[A].deliver(phone);
      await poll();
      expect(vms[A].accepts(phone)).toBe(true);
    });

    it('names the saved phones to the new VM, and forgets one that the user un-pairs at Home', async () => {
      const onlyThere = { ...key(9), label: 'Only on the VM' };
      vms[A].scan(onlyThere);
      await keep();
      expect(carried().phones).toEqual([
        { kid: onlyThere.kid, name: 'Only on the VM', proven: true },
      ]);
      replaceVm();
      await poll();
      expect(puts.filter(({ remoteId }) => remoteId === A).at(-1)!.list.phones).toContain(
        onlyThere.kid,
      );
      expect(vms[A].store.get(onlyThere.kid)).toBeNull();

      home.unpair(onlyThere, [A]);
      expect(carried().phones).toEqual([]);
      await poll();
      expect(vms[A].accepts(onlyThere)).toBe(false);
    });

    it('leaves out a phone whose un-pair at Home did not reach the VM', async () => {
      vms[A].scan({ ...key(9), label: 'Only on the VM' });
      vms[A].answersPut = false;
      home.unpair(key(9) as typeof phone, [A]);
      await keep();
      expect(carried().phones).toEqual([]);
    });

    it('keeps the un-pairs if Home cannot read its phones to deliver them', async () => {
      vms[A].unpair(phone);
      await keep();
      replaceVm();
      home.db.sqlite.prepare('UPDATE settings SET value = ? WHERE key = ?').run('{', DEVICES);
      expect(await keep()).toBe('unreadable');
      expect(carried().unpaired).toMatchObject([{ kid: phone.kid }]);
    });

    it('keeps a name and its proof over a second reset, and shows no phone that Home knows since then', async () => {
      const [first, second] = [9, 10].map((n) => ({ ...key(n), label: `Phone ${n}` }));
      vms[A].scan(first);
      vms[A].scan(second);
      await keep();
      replaceVm();
      // One phone comes back without a scan, the other one does not come back.
      vms[A].deliver(first);
      home.deliver(second);
      expect(await home.service.phonesBeforeReset(A)).toEqual({
        readable: true,
        phones: [{ kid: first.kid, name: first.label }],
        notSaved: 0,
      });
      await keep();
      expect(carried().phones).toEqual(
        [first, second].map(({ kid, label }) => ({ kid, name: label, proven: true })),
      );
    });

    it('sends at most 1,000 phones: the verified ones of Home, the saved ones, then the others', async () => {
      const onlyThere = { ...key(9), label: 'Only on the VM' };
      vms[A].scan(onlyThere);
      await keep();
      const listed = async (verified: number) => {
        const addedAt = new Date(now).toISOString();
        const devices = Array.from({ length: verified + 5 }, (_, i) => {
          const kid = i.toString(16).padStart(32, '0');
          const trust = i < verified ? 'verified' : 'unverified';
          const proof = i < verified && { verifiedAt: addedAt };
          return [kid, { kid, publicKeyB64: phone.publicKeyB64, addedAt, trust, ...proof }];
        });
        home.db.sqlite
          .prepare('UPDATE settings SET value = ? WHERE key = ?')
          .run(JSON.stringify({ v: 1, devices: Object.fromEntries(devices) }), DEVICES);
        await poll();
        const { phones } = puts.filter(({ remoteId }) => remoteId === A).at(-1)!.list;
        expect(phones).toHaveLength(1_000);
        return phones;
      };
      expect(await listed(999)).toContain(onlyThere.kid);
      expect(await listed(1_000)).not.toContain(onlyThere.kid);
    });

    it('waits for a running exchange, and another one waits for it', async () => {
      vms[A].unpair(phone);
      const order: string[] = [];
      const get = home.host.getPhones.getMockImplementation()!;
      home.host.getPhones.mockImplementation(async (...args) => {
        order.push('start');
        await new Promise((resolve) => setImmediate(resolve));
        order.push('end');
        return get(...args);
      });
      const exchange = home.service.exchange(A);
      const kept = keep();
      await Promise.all([exchange, kept, home.service.exchange(A)]);
      // The save starts with an exchange of its own.
      expect(order.join(' ')).toBe('start end start end start end');
      expect(await kept).toBe('saved');
    });

    it.each([
      ['is offline', () => void (vms[A].online = false)],
      ['has an older version', () => void (vms[A].hasRoute = false)],
      ['answers with another certificate', () => void (vms[A].fingerprint = 'E'.repeat(64))],
    ])('changes nothing if the VM %s', async (_name, change) => {
      vms[A].unpair(phone);
      await keep();
      const before = carried();
      change();
      expect(await keep()).toBe('unreadable');
      expect(carried()).toEqual(before);
    });

    it('reads a saved row and an answer of a version without these fields', async () => {
      await poll();
      const row = saved(home.db, LINKS) as { vms: Record<string, object> };
      expect(row.vms[A]).not.toHaveProperty('carried');
      const get = home.host.getPhones.getMockImplementation()!;
      home.host.getPhones.mockImplementation(async (...args) => {
        const { answer, ...rest } = await get(...args);
        const phones = answer.phones.map(({ kid, name }) => ({ kid, name }));
        return { ...rest, answer: { ...answer, phones } };
      });
      vms[A].scan({ ...key(9), label: 'Scanned' });
      await keep();
      expect(carried().phones).toEqual([{ kid: key(9).kid, name: 'Scanned' }]);
    });
  });

  describe('the key of a VM', () => {
    const link = () => home.links.read().vms[A];
    const removed = () => home.links.read().removedKeys.map(({ kid }) => kid);

    it('follows a new key, a removed VM and one that is added again', async () => {
      await poll();
      expect(link()).toMatchObject({ key: key(3), instanceId: 'instance-3' });

      vms[A].key = key(5);
      vms[A].instanceId = null;
      await poll();
      expect(link()).toMatchObject({ key: key(5), instanceId: null });
      expect(removed()).toEqual([key(3).kid]);

      vms[A].key = undefined;
      await poll();
      expect(link().key).toEqual(key(5));

      const [remote] = home.remotes.splice(0, 1);
      expect(removed()).toEqual([key(5).kid, key(3).kid]);
      await poll();
      expect(Object.keys((saved(home.db, LINKS) as { vms: object }).vms)).toEqual([B]);

      vms[A].key = key(5);
      home.remotes.push(remote);
      await poll();
      expect(link().key).toEqual(key(5));
      expect(removed()).toEqual([key(3).kid]);
    });

    it('is named to the phones only while it is sure, and never as present and removed', async () => {
      const named = () => {
        const { vms: present, removedKids } = home.links.namedKeys();
        return { present: present.map(({ kid }) => kid), removed: removedKids };
      };
      expect(named()).toEqual({ present: [], removed: [] });
      await poll();
      expect(home.links.namedKeys().vms[0]).toEqual({
        ...key(3),
        instanceId: 'instance-3',
        name: A,
      });

      vms[A].instanceId = null;
      await poll();
      expect(home.links.namedKeys().vms[0]).toMatchObject({ ...key(3), instanceId: null });

      // A reset: first no certificate, then a new one, then the first answer of the new VM.
      const [remote] = home.remotes as Array<{ tlsFingerprint: string | null }>;
      remote.tlsFingerprint = null;
      expect(named()).toEqual({ present: [key(4).kid], removed: [] });
      remote.tlsFingerprint = vms[A].fingerprint = 'E'.repeat(64);
      vms[A].key = key(5);
      expect(named()).toEqual({ present: [key(4).kid], removed: [] });
      await poll();
      expect(named()).toEqual({ present: [key(5).kid, key(4).kid], removed: [key(3).kid] });

      const [gone] = home.remotes.splice(0, 1);
      expect(named()).toEqual({ present: [key(4).kid], removed: [key(5).kid, key(3).kid] });
      const id = 'cccccccc-a00a-469b-91b5-b39f968c11f0';
      home.remotes.push({ ...gone, id });
      vms[id] = vms[A];
      delete vms[A];
      await poll();
      expect(named()).toEqual({ present: [key(4).kid, key(5).kid], removed: [key(3).kid] });
    });

    it('is not saved from another certificate or with a wrong ID', async () => {
      vms[A].fingerprint = 'E'.repeat(64);
      vms[B].key = { ...key(4), kid: key(5).kid };
      await poll();
      expect(link()).toBeUndefined();
      expect(home.links.read().vms[B].key).toBeUndefined();
      expect(puts.map(({ remoteId }) => remoteId)).toEqual([B]);
    });

    it('is read again after the row of Home was damaged, and a read changes nothing', async () => {
      await poll();
      const { homeId } = home.links.read();
      home.db.sqlite.prepare("UPDATE settings SET value = '{' WHERE key = ?").run(LINKS);
      expect(home.links.read().vms).toEqual({});
      home.store.listUnpaired();
      expect(() => saved(home.db, LINKS)).toThrow();

      await poll();
      expect(link().key).toEqual(key(3));
      expect(home.links.read().homeId).not.toBe(homeId);
    });
  });
});
