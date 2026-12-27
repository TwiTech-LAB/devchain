/**
 * What must stay true for a phone that is already paired, across versions of DevChain.
 *
 * Layer: backend integration. Full apps (PC = `home`, VMs = hosts) with real SQLite, the
 * real tunnel handler, the real sealed-RPC seam and the real pairing routes, started on
 * rows as older versions saved them. A later change may add cases, not weaken these.
 */
import {
  CryptoEnvelopeService,
  base64ToBytes,
  buildPairingTranscript,
  bytesToBase64,
  computePairingMac,
  deriveSharedKey,
  fromX25519PrivateKey,
  type E2eeContext,
} from '@devchain/shared';
import { randomBytes } from 'node:crypto';
import { claimOnlyHosts } from '../../../common/test/claimed-host-context';
import {
  startTwoInstances,
  waitForValue,
  type TestInstance,
  type TwoInstances,
} from '../../../common/test/two-instance.fixture';
import { E2eeKeypairService } from '../../e2ee/services/e2ee-keypair.service';
import { DEFAULT_PROJECT_WORKSPACE_ID } from '../../storage/db/schema';
import { TunnelHandlerService } from './tunnel-handler.service';
import { TunnelRpcCryptoService, type SealedRpcResult } from './tunnel-rpc-crypto.service';

const INSTANCE_ID = 'inst-compat';
const SETTINGS_KEY = 'cloud.e2ee.devices';
const ADDED_AT = '2026-01-02T03:04:05.000Z';
const ROUTING_KID = 'r'.repeat(43);

type Row = Record<string, unknown>;

function phone(seed: number, installNo = seed) {
  const pair = fromX25519PrivateKey(new Uint8Array(32).fill(seed));
  return {
    ...pair,
    publicKeyB64: bytesToBase64(pair.publicKey),
    installId: `${String(installNo).padStart(8, '0')}-1111-4111-8111-111111111111`,
    label: `Phone ${seed}`,
  };
}
type Phone = ReturnType<typeof phone>;

// One phone per shape that an older version could save.
const noTrust = phone(11);
const oldScan = phone(12);
const emailAdopted = phone(13);
const signed = phone(14);
const byNumber = phone(15);
const OLD_PHONES = [noTrust, oldScan, emailAdopted, signed, byNumber];

const base = (p: Phone): Row => ({
  kid: p.kid,
  publicKeyB64: p.publicKeyB64,
  addedAt: ADDED_AT,
  label: p.label,
});
const OLD_ROWS: Row[] = [
  base(noTrust),
  {
    ...base(oldScan),
    trust: 'verified',
    verifiedVia: 'qr',
    verifiedAt: ADDED_AT,
    installId: oldScan.installId,
    canApproveHelpers: true,
    localAlias: 'My Pixel',
    notificationRoutingKid: ROUTING_KID,
    enrollment: 'unsigned',
  },
  {
    ...base(emailAdopted),
    trust: 'unverified',
    adoptedVia: 'email-tofu',
    installId: emailAdopted.installId,
  },
  {
    ...base(signed),
    trust: 'unverified',
    adoptedVia: 'email-tofu',
    installId: signed.installId,
    enrollment: 'signed',
  },
  {
    ...base(byNumber),
    trust: 'verified',
    adoptedVia: 'email-tofu',
    verifiedVia: 'safety-number',
    verifiedAt: ADDED_AT,
    installId: byNumber.installId,
  },
];

/** Every field and value that a record can have in the versions before this file. */
const KNOWN_FIELDS: Record<string, (value: unknown) => boolean> = {
  kid: (v) => typeof v === 'string',
  publicKeyB64: (v) => typeof v === 'string',
  addedAt: (v) => typeof v === 'string',
  trust: (v) => ['verified', 'unverified'].includes(v as string),
  adoptedVia: (v) => ['qr', 'email-tofu'].includes(v as string),
  verifiedVia: (v) => ['qr', 'safety-number'].includes(v as string),
  verifiedAt: (v) => typeof v === 'string',
  label: (v) => typeof v === 'string',
  localAlias: (v) => typeof v === 'string',
  canApproveHelpers: (v) => v === true,
  installId: (v) => typeof v === 'string',
  notificationRoutingKid: (v) => typeof v === 'string',
  enrollment: (v) => ['signed', 'unsigned'].includes(v as string),
};

describe('Phone records: compatibility with existing pairs', () => {
  let instances: TwoInstances;
  let secondVm: TestInstance;
  let claimed: ReturnType<typeof claimOnlyHosts> | undefined;
  const everyInstance = () => [instances.home, instances.host, secondVm];

  beforeAll(async () => {
    instances = await startTwoInstances({ realTunnelHandler: true });
    secondVm = await instances.startAdditionalHost();
  }, 120_000);

  afterAll(async () => {
    await instances?.close();
  });

  beforeEach(() => {
    for (const instance of everyInstance()) seed(instance);
  });

  // Rollback: an older version must be able to read whatever is saved now.
  afterEach(() => {
    for (const instance of everyInstance()) {
      const directory = JSON.parse(rawDirectory(instance)) as { v: number; devices: Row };
      expect(directory.v).toBe(1);
      for (const [kid, record] of Object.entries(directory.devices)) {
        expect((record as Row)['kid']).toBe(kid);
        for (const [field, value] of Object.entries(record as Row)) {
          expect([field, KNOWN_FIELDS[field]?.(value)]).toEqual([field, true]);
        }
      }
    }
  });

  function seed(instance: TestInstance): void {
    const devices = Object.fromEntries(OLD_ROWS.map((row) => [row['kid'], row]));
    instance.sqlite.prepare('DELETE FROM settings WHERE key = ?').run(SETTINGS_KEY);
    // An un-pair of the test before is no old row.
    instance.sqlite.prepare("DELETE FROM settings WHERE key = 'cloud.e2ee.unpairedDevices'").run();
    instance.sqlite
      .prepare(
        `INSERT INTO settings (id, key, value, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run('compat-devices', SETTINGS_KEY, JSON.stringify({ v: 1, devices }), ADDED_AT, ADDED_AT);
    instance.sqlite.prepare('DELETE FROM paired_device_workspace_grants').run();
    instance.sqlite
      .prepare(
        'INSERT INTO paired_device_workspace_grants (device_kid, workspace_id) VALUES (?, ?)',
      )
      .run(oldScan.kid, DEFAULT_PROJECT_WORKSPACE_ID);
  }

  function rawDirectory(instance: TestInstance): string {
    const row = instance.sqlite
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get(SETTINGS_KEY) as { value: string };
    return row.value;
  }

  const record = (instance: TestInstance, p: Phone): Row =>
    (JSON.parse(rawDirectory(instance)) as { devices: Record<string, Row> }).devices[p.kid];

  const grantedKids = (instance: TestInstance): string[] =>
    (
      instance.sqlite.prepare('SELECT device_kid FROM paired_device_workspace_grants').all() as {
        device_kid: string;
      }[]
    ).map((row) => row.device_kid);

  function rpc(instance: TestInstance, method: string, params: unknown) {
    const handler = instance.app.get(TunnelHandlerService);
    const call = () =>
      instance.app
        .get(TunnelRpcCryptoService)
        .handle({ jsonrpc: '2.0', id: method, method, params }, INSTANCE_ID, (plain, cryptoCtx) =>
          handler.handle(plain as Parameters<typeof handler.handle>[0], cryptoCtx),
        );
    return claimed ? claimed.on(instance, call) : call();
  }

  /** The plain key delivery that a phone sends at each app start. */
  async function deliver(instance: TestInstance, p: Phone, extra: Row = {}) {
    const response = await rpc(instance, 'e2ee.adoptDeviceKey', {
      kid: p.kid,
      publicKeyB64: p.publicKeyB64,
      label: p.label,
      installId: p.installId,
      ...extra,
    });
    expect(response.error).toBeUndefined();
    return response.result as Row;
  }

  /** A sealed call, as the paired phone makes it. */
  async function sealedCall(
    instance: TestInstance,
    p: Phone,
    method: string,
  ): Promise<SealedRpcResult> {
    const pc = await instance.app.get(E2eeKeypairService).getOrCreate();
    const key = deriveSharedKey(p.privateKey, pc.publicKey);
    const envelope = new CryptoEnvelopeService(
      {
        resolveSealKey: () => ({ kid: p.kid, key }),
        getKeyById: (kid) => (kid === pc.kid || kid === p.kid ? key : undefined),
      },
      (length) => Uint8Array.from(randomBytes(length)),
    );
    const context = (direction: E2eeContext['direction']): E2eeContext => ({
      lane: 'rpc',
      direction,
      instanceId: INSTANCE_ID,
      routeKey: method,
    });
    const response = await rpc(instance, method, await envelope.seal({}, context('mobile-to-pc')));
    expect(response.error).toBeUndefined();
    return (await envelope.open(response.result, context('pc-to-mobile'))) as SealedRpcResult;
  }

  async function expectSealedCallWorks(instance: TestInstance, p: Phone): Promise<void> {
    expect(await sealedCall(instance, p, 'board.listProjects')).toMatchObject({ ok: true });
  }

  async function post(instance: TestInstance, path: string, body: Row) {
    const response = await fetch(`${instance.url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(201);
    return (await response.json()) as Row;
  }

  /** A QR scan that is completed on the same machine. */
  async function scan(instance: TestInstance, p: Phone, channelId: string) {
    const begun = await post(instance, '/api/e2ee/pairing/begin', { channelId });
    const transcript = buildPairingTranscript({
      pcPublicKey: base64ToBytes(begun['pcEncPubKey'] as string),
      pcKid: begun['pcEncKid'] as string,
      mobilePublicKey: p.publicKey,
      mobileKid: p.kid,
      channelId,
    });
    return post(instance, '/api/e2ee/pairing/complete', {
      channelId,
      deviceEncPubKey: p.publicKeyB64,
      deviceEncKid: p.kid,
      pairingMac: bytesToBase64(
        computePairingMac(base64ToBytes(begun['pairingSecret'] as string), transcript),
      ),
      label: p.label,
      installId: p.installId,
    });
  }

  async function listed(instance: TestInstance): Promise<Row[]> {
    const response = await fetch(`${instance.url}/api/e2ee/devices`);
    expect(response.status).toBe(200);
    return (await response.json()) as Row[];
  }

  /** Level, name, age, alias, helper right, routing ID and grants as the old version saved them. */
  function expectPairsUnchanged(instance: TestInstance, phones: Phone[] = OLD_PHONES): void {
    for (const p of phones) {
      expect(record(instance, p)).toMatchObject(OLD_ROWS.find((row) => row['kid'] === p.kid)!);
    }
    expect(grantedKids(instance)).toEqual([oldScan.kid]);
  }

  it('opens rows of older versions and changes no record', async () => {
    const { home } = instances;
    const before = rawDirectory(home);

    const devices = await listed(home);
    for (const p of OLD_PHONES) await expectSealedCallWorks(home, p);

    expect(devices.map((d) => d['kid']).sort()).toEqual(OLD_PHONES.map((p) => p.kid).sort());
    expect(devices.find((d) => d['kid'] === oldScan.kid)).toMatchObject({
      trust: 'verified',
      verifiedVia: 'qr',
      localAlias: 'My Pixel',
      canApproveHelpers: true,
    });
    expect(devices.find((d) => d['kid'] === noTrust.kid)).toMatchObject({ trust: 'unverified' });
    expect(rawDirectory(home)).toBe(before);
  });

  // The PC is updated first, or the phone signs out and in again with an app that keeps its key.
  it('keeps every pair when each phone delivers the same key again', async () => {
    const { home } = instances;
    for (const p of OLD_PHONES) await deliver(home, p);

    expectPairsUnchanged(home);
    for (const p of OLD_PHONES) await expectSealedCallWorks(home, p);
  });

  it('keeps every pair when an app without name and installation ID delivers', async () => {
    const { home } = instances;
    for (const p of OLD_PHONES) {
      await deliver(home, p, { label: undefined, installId: undefined });
    }

    expectPairsUnchanged(home);
  });

  // Apps before 1.7.1 made a new key at each sign-out and kept the installation ID.
  it('gives the new key of an app before 1.7.1 a working connection', async () => {
    const { home } = instances;
    const again = phone(21, 15);

    await deliver(home, again);

    await expectSealedCallWorks(home, again);
    expectPairsUnchanged(home);
  });

  // The phone is updated while the PC is off; its first delivery arrives after the PC update.
  it('keeps every pair over a restart of the PC, before and after the phones deliver', async () => {
    await instances.restartHome();
    expectPairsUnchanged(instances.home);
    for (const p of OLD_PHONES) await expectSealedCallWorks(instances.home, p);

    for (const p of OLD_PHONES) await deliver(instances.home, p);
    await instances.restartHome();

    expectPairsUnchanged(instances.home);
    for (const p of OLD_PHONES) await expectSealedCallWorks(instances.home, p);
  });

  it('adds a second phone beside the existing pairs', async () => {
    const { home } = instances;
    const second = phone(22);

    await deliver(home, second);

    expect(await listed(home)).toHaveLength(OLD_PHONES.length + 1);
    await expectSealedCallWorks(home, second);
    await expectSealedCallWorks(home, oldScan);
    expectPairsUnchanged(home);
  });

  it('keeps alias, helper right and grants when a verified phone is scanned again', async () => {
    const { home } = instances;

    await expect(scan(home, oldScan, 'rescan')).resolves.toEqual({
      kid: oldScan.kid,
      trust: 'verified',
    });

    expect(record(home, oldScan)).toMatchObject({
      trust: 'verified',
      verifiedVia: 'qr',
      label: oldScan.label,
      localAlias: 'My Pixel',
      canApproveHelpers: true,
      notificationRoutingKid: ROUTING_KID,
      installId: oldScan.installId,
    });
    expect(grantedKids(home)).toEqual([oldScan.kid]);
    await expectSealedCallWorks(home, oldScan);
  });

  // Only the action of the user on the page is an un-pair. Everything here can also come from an
  // old app at its sign-out, from an agent, or from a relay that repeats a message.
  it.each([
    [
      'the sealed call of an old app at its sign-out',
      (home: TestInstance) => sealedCall(home, emailAdopted, 'e2ee.revokeDeviceKey'),
    ],
    [
      'the DELETE route',
      async (home: TestInstance) => {
        const url = `${home.url}/api/e2ee/devices/${emailAdopted.kid}`;
        expect((await fetch(url, { method: 'DELETE' })).status).toBe(200);
      },
    ],
  ])('lets a phone come back by itself after %s', async (_name, remove) => {
    await remove(instances.home);
    expect(record(instances.home, emailAdopted)).toBeUndefined();
    await instances.restartHome();
    const { home } = instances;

    await deliver(home, emailAdopted);

    await expectSealedCallWorks(home, emailAdopted);
    expectPairsUnchanged(
      home,
      OLD_PHONES.filter((p) => p !== emailAdopted),
    );
  });

  it('lets a phone that an older version un-paired come back by itself', async () => {
    const formerly = phone(23);
    instances.home.sqlite
      .prepare(
        `INSERT INTO settings (id, key, value, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(
        'compat-history',
        'cloud.e2ee.revokedDeviceKids',
        JSON.stringify([formerly.kid]),
        ADDED_AT,
        ADDED_AT,
      );
    const before = rawDirectory(instances.home);
    await instances.restartHome();
    const { home } = instances;
    expect(rawDirectory(home)).toBe(before);

    await deliver(home, formerly);

    await expectSealedCallWorks(home, formerly);
    expectPairsUnchanged(home);
  });

  it('keeps the pairs of two VMs when one of them is offline during a delivery', async () => {
    await instances.host.close();
    for (const p of OLD_PHONES) await deliver(secondVm, p);
    expectPairsUnchanged(secondVm);

    const restarted = await instances.restartHost();
    expectPairsUnchanged(restarted);
    for (const p of OLD_PHONES) await deliver(restarted, p);

    expectPairsUnchanged(restarted);
    await expectSealedCallWorks(restarted, oldScan);
    await expectSealedCallWorks(secondVm, oldScan);
  });

  // Home and its VMs talk to each other here. Whatever they exchange, no phone notices it: the
  // user did nothing on a VM.
  describe('with two VMs that this PC manages', () => {
    const API_KEY = `dck_${'K'.repeat(43)}`;
    let remoteIds: string[];

    beforeAll(async () => {
      await instances.close();
      claimed = claimOnlyHosts();
      instances = await startTwoInstances({
        realTunnelHandler: true,
        claimedHost: { key: API_KEY },
        configureModule: claimed.configureModule,
      });
      secondVm = await instances.startAdditionalHost();
      everyInstance().forEach(claimed.track);
      // The pages of a VM answer a loopback caller without the key.
      instances.hostApiKey!.setSeenPeerAddress('127.0.0.1');
      remoteIds = [
        (await instances.registerRemote('first')).id,
        (await instances.registerRemote('second', secondVm)).id,
      ];
    }, 120_000);
    afterAll(() => claimed?.restore());

    /** Waits until Home polled the VM again two times, and so finished what it does in a poll. */
    async function polled(remoteId: string): Promise<void> {
      const lastSeen = async () => {
        const response = await fetch(`${instances.home.url}/api/remotes`);
        const { items } = (await response.json()) as { items: Row[] };
        return items.find((row) => row['id'] === remoteId && row['online'])?.['lastSeenAt'];
      };
      for (let i = 0; i < 3; i++) {
        const before = await lastSeen();
        await waitForValue(async () => {
          const now = await lastSeen();
          return now !== undefined && now !== before;
        }, 15_000);
      }
    }

    it('changes no phone of the PC or of a VM, also after a restart of both', async () => {
      const { home, host } = instances;
      const before = everyInstance().map(rawDirectory);
      for (const id of remoteIds) await polled(id);

      expect(everyInstance().map(rawDirectory)).toEqual(before);
      for (const instance of [home, host, secondVm]) {
        for (const p of OLD_PHONES) await expectSealedCallWorks(instance, p);
      }

      claimed!.track(await instances.restartHost());
      claimed!.track(await instances.restartHome());
      for (const id of remoteIds) await polled(id);

      expect(everyInstance().map(rawDirectory)).toEqual(before);
      for (const instance of everyInstance()) await expectSealedCallWorks(instance, oldScan);
    }, 60_000);

    it('keeps a phone that only a VM knows, and accepts a new one there', async () => {
      const onlyThere = phone(24);
      await deliver(instances.host, onlyThere);
      for (const id of remoteIds) await polled(id);

      await deliver(instances.host, onlyThere);
      await expectSealedCallWorks(instances.host, onlyThere);
      expectPairsUnchanged(instances.host);
      expect(record(instances.home, onlyThere)).toBeUndefined();
    }, 30_000);

    // Only the choice of the user in the un-pair dialog reaches a VM.
    it.each([
      [
        'an un-pair for this PC only',
        async (home: TestInstance) => {
          const response = await fetch(`${home.url}/api/e2ee/devices/${byNumber.kid}/unpair`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          });
          expect(response.status).toBe(200);
        },
      ],
      [
        'the DELETE route',
        async (home: TestInstance) => {
          const url = `${home.url}/api/e2ee/devices/${byNumber.kid}`;
          expect((await fetch(url, { method: 'DELETE' })).status).toBe(200);
        },
      ],
      [
        'the sealed call of an old app at its sign-out',
        (home: TestInstance) => sealedCall(home, byNumber, 'e2ee.revokeDeviceKey'),
      ],
    ])(
      'keeps the phone on both VMs after %s, one VM offline',
      async (_name, remove) => {
        await instances.host.close();
        await remove(instances.home);
        expect(record(instances.home, byNumber)).toBeUndefined();
        await polled(remoteIds[1]);
        claimed!.track(await instances.restartHost());
        await polled(remoteIds[0]);

        for (const vm of [instances.host, secondVm]) {
          await deliver(vm, byNumber);
          await expectSealedCallWorks(vm, byNumber);
          expectPairsUnchanged(vm);
        }
        expectPairsUnchanged(
          instances.home,
          OLD_PHONES.filter((p) => p !== byNumber),
        );
      },
      60_000,
    );
  });
});
