/**
 * An un-pair at Home reaches a VM, and one scan at Home ends it there.
 *
 * Layer: two full apps, the VM claimed. Only here do the pages, the health poll, HTTPS with the API
 * key, the open codes and the key delivery of a phone meet. The rules of the exchange have their
 * own spec, `services/remote-phone-list.service.integration.spec.ts`.
 */
import {
  base64ToBytes,
  buildPairingTranscript,
  bytesToBase64,
  computePairingMac,
  fromX25519PrivateKey,
} from '@devchain/shared';
import { claimOnlyHosts } from '../../common/test/claimed-host-context';
import {
  startTwoInstances,
  waitForValue,
  type TestInstance,
  type TwoInstances,
} from '../../common/test/two-instance.fixture';
import { ControllerRouteInventory } from '../../common/http/controller-route-inventory';
import { TunnelHandlerService } from '../cloud-tunnel/services/tunnel-handler.service';
import { E2eeKeypairService } from '../e2ee/services/e2ee-keypair.service';
import { E2eeVmLinksStore } from '../e2ee/services/e2ee-vm-links.store';

const API_KEY = `dck_${'P'.repeat(43)}`;
const HOME_ID = '99999999-a00a-469b-91b5-b39f968c11f0';
const UNKNOWN_VM = '88888888-a00a-469b-91b5-b39f968c11f0';

type Row = Record<string, unknown>;
type Phone = ReturnType<typeof phone>;

function phone(seed: number) {
  const pair = fromX25519PrivateKey(new Uint8Array(32).fill(seed));
  return { ...pair, publicKeyB64: bytesToBase64(pair.publicKey), label: `Phone ${seed}` };
}

describe('Un-pair at Home, also on a VM', () => {
  let instances: TwoInstances;
  let claimed: ReturnType<typeof claimOnlyHosts>;
  let remoteId: string;
  let codes = 0;
  let seed = 40;
  let mine: Phone;

  beforeAll(async () => {
    claimed = claimOnlyHosts();
    instances = await startTwoInstances({
      realTunnelHandler: true,
      claimedHost: { key: API_KEY },
      configureModule: claimed.configureModule,
    });
    claimed.track(instances.home);
    claimed.track(instances.host);
    // The pages of a VM answer a loopback caller without the key.
    instances.hostApiKey!.setSeenPeerAddress('127.0.0.1');
    remoteId = (await instances.registerRemote('My VM')).id;
  }, 120_000);
  afterAll(async () => {
    await instances?.close();
    claimed.restore();
  });
  beforeEach(async () => {
    mine = phone(++seed);
    for (const instance of [instances.home, instances.host]) {
      expect((await deliver(instance, mine)).error).toBeUndefined();
    }
  });

  /** The plain key delivery that a phone sends at each start and directly after a scan. */
  const deliver = (instance: TestInstance, { kid, publicKeyB64, label }: Phone) =>
    claimed.on(instance, () =>
      instance.app.get(TunnelHandlerService).handle({
        jsonrpc: '2.0',
        id: 'adopt',
        method: 'e2ee.adoptDeviceKey',
        params: { kid, publicKeyB64, label },
      }),
    );

  async function http(
    instance: TestInstance,
    method: string,
    path: string,
    body?: unknown,
    apiKey?: string,
  ) {
    const response = await fetch(`${instance.url}/api/${path}`, {
      method,
      headers: {
        ...(body !== undefined && { 'content-type': 'application/json' }),
        ...(apiKey && { authorization: `Bearer ${apiKey}` }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Row };
  }
  const unpair = (instance: TestInstance, p: Phone, body: Row = {}) =>
    http(instance, 'POST', `e2ee/devices/${p.kid}/unpair`, body);
  const unpairedRow = async (instance: TestInstance, p: Phone) => {
    const { body } = await http(instance, 'GET', 'e2ee/devices/unpaired');
    return (body as unknown as Row[]).find((row) => row['kid'] === p.kid);
  };
  const confirmed = () =>
    waitForValue(async () => {
      const row = await unpairedRow(instances.home, mine);
      return (row?.['vms'] as Row[] | undefined)?.every((vm) => vm['confirmed']);
    }, 10_000);

  /** Opens a code that the phone scans. The returned call is the scan result from the browser. */
  async function scan(instance: TestInstance, p: Phone) {
    const channelId = `code-${++codes}`;
    const { body } = await http(instance, 'POST', 'e2ee/pairing/begin', { channelId });
    const transcript = buildPairingTranscript({
      pcPublicKey: base64ToBytes(body['pcEncPubKey'] as string),
      pcKid: body['pcEncKid'] as string,
      mobilePublicKey: p.publicKey,
      mobileKid: p.kid,
      channelId,
    });
    const mac = computePairingMac(base64ToBytes(body['pairingSecret'] as string), transcript);
    return () =>
      http(instance, 'POST', 'e2ee/pairing/complete', {
        channelId,
        deviceEncPubKey: p.publicKeyB64,
        deviceEncKid: p.kid,
        pairingMac: bytesToBase64(mac),
        label: p.label,
      });
  }

  it('waits for an offline VM, is refused there, and ends with one scan at Home', async () => {
    await instances.host.close();
    expect((await unpair(instances.home, mine, { remoteIds: [remoteId] })).status).toBe(200);
    expect(await unpairedRow(instances.home, mine)).toMatchObject({
      vms: [{ remoteId, confirmed: false }],
    });

    claimed.track(await instances.restartHost());
    await confirmed();
    expect(await unpairedRow(instances.host, mine)).toEqual({
      kid: mine.kid,
      name: mine.label,
      at: expect.any(String),
    });

    // The phone calls both machines directly after the scan, before the browser has the result.
    const scanned = await scan(instances.home, mine);
    const first = [instances.home, instances.host].map((instance) => deliver(instance, mine));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await scanned()).status).toBe(201);
    for (const delivery of first) expect((await delivery).error).toBeUndefined();
    expect(await unpairedRow(instances.host, mine)).toBeUndefined();
  }, 40_000);

  /** Phones as the relay can add them: not verified, and newer than the real ones. */
  function invent({ sqlite }: TestInstance, count: number): () => void {
    const read = sqlite.prepare(`SELECT value FROM settings WHERE key = 'cloud.e2ee.devices'`);
    const write = sqlite.prepare(`UPDATE settings SET value = ? WHERE key = 'cloud.e2ee.devices'`);
    const before = (read.get() as { value: string }).value;
    const directory = JSON.parse(before) as { devices: Row };
    for (let i = 0; i < count; i++) {
      const kid = `f${i.toString(16).padStart(31, '0')}`;
      directory.devices[kid] = {
        kid,
        publicKeyB64: mine.publicKeyB64,
        trust: 'unverified',
        addedAt: '2099-01-01T00:00:00.000Z',
      };
    }
    write.run(JSON.stringify(directory));
    return () => void write.run(before);
  }

  it('brings an un-pair to a VM with 40,000 invented phones on both machines', async () => {
    const remove = [instances.home, instances.host].map((instance) => invent(instance, 40_000));
    try {
      await unpair(instances.home, mine, { remoteIds: [remoteId] });
      await confirmed();
      expect((await deliver(instances.host, mine)).error).toBeDefined();

      expect((await (await scan(instances.home, mine))()).status).toBe(201);
      expect((await deliver(instances.host, mine)).error).toBeUndefined();
    } finally {
      remove.forEach((restore) => restore());
    }
  }, 90_000);

  it('names the machine where the user must scan', async () => {
    await unpair(instances.home, mine, { remoteIds: [remoteId] });
    await confirmed();
    const text = async () => (await deliver(instances.host, mine)).error?.message;
    expect(await text()).toMatch(/^You un-paired this phone on the computer\./);

    await unpair(instances.host, mine);
    expect(await text()).toMatch(/^You un-paired this phone on this VM\./);
  }, 40_000);

  it('does not let a code of the VM that was open before bring the phone back', async () => {
    const late = await scan(instances.host, mine);
    await unpair(instances.home, mine, { remoteIds: [remoteId] });
    await confirmed();

    expect(await late()).toMatchObject({
      status: 409,
      body: {
        code: 'E2EE_CODE_BEFORE_UNPAIR',
        message:
          'You un-paired this phone after this code was opened. Open a new code and scan it.',
      },
    });
    expect(await unpairedRow(instances.host, mine)).toBeDefined();
    expect((await (await scan(instances.host, mine))()).status).toBe(201);
    expect((await deliver(instances.host, mine)).error).toBeUndefined();
  }, 40_000);

  it.each([
    ['at Home', () => instances.home, () => [remoteId, UNKNOWN_VM]],
    ['on a VM, which has none', () => instances.host, () => [remoteId]],
  ])('refuses an unknown VM %s and un-pairs nothing', async (_name, instance, remoteIds) => {
    expect((await unpair(instance(), mine, { remoteIds: remoteIds() })).status).toBe(400);
    expect(await unpairedRow(instance(), mine)).toBeUndefined();
    expect((await deliver(instance(), mine)).error).toBeUndefined();
  });

  it('gives Home the key of the VM', async () => {
    const links = () => instances.home.app.get(E2eeVmLinksStore).read();
    const key = await waitForValue(async () => links().vms[remoteId]?.key, 10_000);
    expect(key).toEqual(await instances.host.app.get(E2eeKeypairService).exportPublic());
  });

  describe('the routes', () => {
    const list = (over: Row = {}) => ({
      v: 1,
      homeId: HOME_ID,
      revision: 1,
      digest: 'd'.repeat(64),
      phones: [],
      unpaired: [],
      ended: [],
      pageUnpaired: [],
      ...over,
    });
    const read = (instance: TestInstance, apiKey?: string, homeId = HOME_ID) =>
      http(instance, 'GET', `host/phones?homeId=${homeId}`, undefined, apiKey);
    const put = (instance: TestInstance, body: unknown, apiKey?: string) =>
      http(instance, 'PUT', 'host/phones', body, apiKey);

    it('need the API key, also from loopback, and a claimed VM', async () => {
      for (const answer of [
        await read(instances.host),
        await put(instances.host, list()),
        await read(instances.home, API_KEY),
        await put(instances.home, list(), API_KEY),
      ]) {
        expect(answer.status).toBe(401);
      }
      expect((await read(instances.host, API_KEY)).body).toMatchObject({
        v: 1,
        revision: 0,
        digest: null,
        instanceId: null,
      });
    });

    it('refuse a wrong list and an older revision', async () => {
      for (const wrong of [
        { v: 2 },
        { phones: ['A'.repeat(32)] },
        { unpaired: [{ kid: mine.kid, at: 'today' }] },
        { revision: 0 },
      ]) {
        expect((await put(instances.host, list(wrong), API_KEY)).status).toBe(400);
      }
      expect((await read(instances.host, API_KEY, 'me')).status).toBe(400);

      expect(await put(instances.host, list({ revision: 5 }), API_KEY)).toEqual({
        status: 200,
        body: { revision: 5 },
      });
      expect(await put(instances.host, list({ revision: 5 }), API_KEY)).toMatchObject({
        status: 409,
        body: { code: 'PHONE_LIST_REVISION', details: { revision: 5 } },
      });
      expect((await read(instances.host, API_KEY)).body).toMatchObject({
        revision: 5,
        digest: 'd'.repeat(64),
      });
    });

    it('are no operations for an agent', () => {
      const routes = instances.host.app
        .get(ControllerRouteInventory)
        .listRoutes()
        .filter(
          ({ path }) =>
            path === '/api/host/phones' || path === '/api/remotes/:id/phones-before-reset',
        );
      expect(routes.map(({ method, classification }) => [method, classification]).sort()).toEqual([
        ['GET', 'excluded'],
        ['GET', 'excluded'],
        ['PUT', 'excluded'],
      ]);
    });
  });
});
