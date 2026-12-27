/**
 * The un-pair by the user is final until a new scan, in every lane that a phone has.
 *
 * Layer: backend integration. A full app with real SQLite, the real tunnel handler, the real
 * sealed-RPC seam and the real routes. The specs of the store and of the pairing service test the
 * rules one by one. Only the full app shows that no lane, route or restart goes around them.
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
import { EventEmitter2 } from '@nestjs/event-emitter';
import { randomBytes } from 'node:crypto';
import { ControllerRouteInventory } from '../../../common/http/controller-route-inventory';
import { startTwoInstances, type TwoInstances } from '../../../common/test/two-instance.fixture';
import { NotificationRecipientResolverService } from '../../cloud/services/notification-recipient-resolver.service';
import { PAIRED_DEVICE_WORKSPACE_ACCESS_REVOKED_EVENT } from '../../e2ee/events/paired-device-workspace-access.events';
import { E2eeDeviceStoreService } from '../../e2ee/services/e2ee-device-store.service';
import { E2eeKeypairService } from '../../e2ee/services/e2ee-keypair.service';
import { PairedDeviceWorkspaceAccessService } from '../../e2ee/services/paired-device-workspace-access.service';
import * as hostApiKey from '../../remotes/host-api-key';
import { DEFAULT_PROJECT_WORKSPACE_ID } from '../../storage/db/schema';
import type { StorageService } from '../../storage/interfaces/storage.interface';
import { TunnelHandlerService } from './tunnel-handler.service';
import { TunnelPushCryptoService } from './tunnel-push-crypto.service';
import { TunnelRpcCryptoService, type SealedRpcResult } from './tunnel-rpc-crypto.service';
import { TunnelViewportCryptoService } from './tunnel-viewport-crypto.service';

const INSTANCE_ID = 'inst-unpair';
const PC_TEXT =
  'You un-paired this phone on the computer. To use it again, open Cloud > Account in DevChain on the computer and select Sign in mobile device. Then open Preferences > Link DevChain Desktop on this phone and scan the code.';
const VM_TEXT =
  'You un-paired this phone on this VM. In DevChain on your computer, open Cloud > Account, select this VM, and select Sign in mobile device. Then open Preferences > Link DevChain Desktop on this phone and scan the code.';
const refusal = (message: string) => ({
  code: -32603,
  message,
  data: { code: 'WORKSPACE_DEVICE_PAIRING_REQUIRED', details: { reason: 'device-unpaired' } },
});

type Row = Record<string, unknown>;

function phone(seed: number) {
  const pair = fromX25519PrivateKey(new Uint8Array(32).fill(seed));
  return {
    ...pair,
    publicKeyB64: bytesToBase64(pair.publicKey),
    label: `Phone ${seed}`,
    routingKid: String.fromCharCode(96 + seed).repeat(43),
  };
}
type Phone = ReturnType<typeof phone>;

describe('Un-pair by the user', () => {
  const mine = phone(1);
  const other = phone(2);
  let instances: TwoInstances;
  let channel = 0;

  beforeAll(async () => {
    instances = await startTwoInstances({ realTunnelHandler: true });
  }, 120_000);
  afterAll(async () => {
    await instances?.close();
  });
  beforeEach(async () => {
    const { sqlite } = instances.home;
    sqlite.prepare("DELETE FROM settings WHERE key LIKE 'cloud.e2ee.%Device%'").run();
    sqlite.prepare("DELETE FROM settings WHERE key = 'cloud.e2ee.devices'").run();
    sqlite.prepare('DELETE FROM paired_device_workspace_grants').run();
    for (const p of [mine, other]) {
      expect((await deliver(p)).error).toBeUndefined();
      await sealed(p, 'e2ee.bindNotificationRoutingIdentity', { routingKid: p.routingKid });
    }
  });
  afterEach(() => jest.restoreAllMocks());

  const get = <T>(token: Parameters<TwoInstances['home']['app']['get']>[0]): T =>
    instances.home.app.get(token) as T;

  function rpc(method: string, params: unknown) {
    const handler = get<TunnelHandlerService>(TunnelHandlerService);
    return get<TunnelRpcCryptoService>(TunnelRpcCryptoService).handle(
      { jsonrpc: '2.0', id: method, method, params },
      INSTANCE_ID,
      (plain, cryptoCtx) =>
        handler.handle(plain as Parameters<typeof handler.handle>[0], cryptoCtx),
    );
  }
  /** The plain key delivery that a phone sends at each app start and directly after a scan. */
  const deliver = (p: Phone) =>
    rpc('e2ee.adoptDeviceKey', { kid: p.kid, publicKeyB64: p.publicKeyB64, label: p.label });

  async function sealed(p: Phone, method = 'board.listWorkspaces', params: Row = {}) {
    const pc = await get<E2eeKeypairService>(E2eeKeypairService).getOrCreate();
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
    const response = await rpc(method, await envelope.seal(params, context('mobile-to-pc')));
    if (response.error) return { error: response.error };
    const opened = await envelope.open(response.result, context('pc-to-mobile'));
    expect(opened).toMatchObject({ ok: true });
    return { data: (opened as Extract<SealedRpcResult, { ok: true }>).data };
  }

  async function http(method: string, path: string, body?: Row) {
    const response = await fetch(`${instances.home.url}/api/e2ee/${path}`, {
      method,
      ...(body && {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    });
    return { status: response.status, body: (await response.json()) as Row };
  }
  const unpair = (kid: string, body: Row = {}) => http('POST', `devices/${kid}/unpair`, body);
  const listed = async (path = 'devices') =>
    ((await http('GET', path)).body as unknown as Row[]).map((row) => row['kid']);

  /** Opens a code that the phone scans. The returned call is the scan result from the browser. */
  async function scan(p: Phone) {
    const channelId = `code-${++channel}`;
    const { body } = await http('POST', 'pairing/begin', { channelId });
    const transcript = buildPairingTranscript({
      pcPublicKey: base64ToBytes(body['pcEncPubKey'] as string),
      pcKid: body['pcEncKid'] as string,
      mobilePublicKey: p.publicKey,
      mobileKid: p.kid,
      channelId,
    });
    const mac = computePairingMac(base64ToBytes(body['pairingSecret'] as string), transcript);
    return () =>
      http('POST', 'pairing/complete', {
        channelId,
        deviceEncPubKey: p.publicKeyB64,
        deviceEncKid: p.kid,
        pairingMac: bytesToBase64(mac),
        label: p.label,
      });
  }

  const receivers = () => {
    const resolver = new NotificationRecipientResolverService(
      {
        getProject: async () => ({ workspaceId: DEFAULT_PROJECT_WORKSPACE_ID }),
      } as unknown as StorageService,
      get(E2eeDeviceStoreService),
      get(PairedDeviceWorkspaceAccessService),
    );
    return resolver.resolveProjectRecipientRoutingKids('p');
  };
  const terminal = async (p: Phone) =>
    (
      await get<TunnelViewportCryptoService>(TunnelViewportCryptoService).resolveViewportChannel(
        INSTANCE_ID,
        p.kid,
      )
    ).mode;

  it('closes every lane for this phone only, also after a restart, until a new scan', async () => {
    instances.home.sqlite
      .prepare(
        'INSERT INTO paired_device_workspace_grants (device_kid, workspace_id) VALUES (?, ?)',
      )
      .run(mine.kid, DEFAULT_PROJECT_WORKSPACE_ID);
    expect(await receivers()).toEqual([mine.routingKid, other.routingKid]);
    const revoked = jest.fn();
    get<EventEmitter2>(EventEmitter2).on(PAIRED_DEVICE_WORKSPACE_ACCESS_REVOKED_EVENT, revoked);
    const otherBefore = (await http('GET', 'devices')).body;

    expect(await unpair(mine.kid)).toEqual({
      status: 200,
      body: { kid: mine.kid, removed: true },
    });

    expect(revoked).toHaveBeenCalledWith({ deviceKid: mine.kid, reason: 'device-revoked' });
    for (const restarted of [false, true]) {
      if (restarted) await instances.restartHome();
      expect((await deliver(mine)).error).toEqual(refusal(PC_TEXT));
      expect((await sealed(mine)).error).toEqual(refusal(PC_TEXT));
      expect(await terminal(mine)).toBe('blocked');
      expect(await receivers()).toEqual([other.routingKid]);
      expect((await http('GET', 'devices')).body).toEqual(
        (otherBefore as unknown as Row[]).filter((row) => row['kid'] === other.kid),
      );
      expect((await http('GET', 'devices/unpaired')).body).toEqual([
        { kid: mine.kid, name: mine.label, at: expect.any(String) },
      ]);
      expect((await http('GET', `devices/${mine.kid}/safety-number`)).status).toBe(404);
      expect((await http('POST', `devices/${mine.kid}/verify`)).status).toBe(404);

      expect((await deliver(other)).error).toBeUndefined();
      expect((await sealed(other)).data).toHaveLength(1);
      expect(await terminal(other)).toBe('encrypted');
    }

    // An unknown phone gets the same answer as before.
    expect((await sealed(phone(3))).error).toEqual({
      code: -32602,
      message: 'E2EE decrypt failed',
    });

    expect((await (await scan(mine))()).body).toEqual({ kid: mine.kid, trust: 'verified' });
    expect((await deliver(mine)).result).toMatchObject({ trust: 'verified' });
    expect((await sealed(mine)).data).toHaveLength(1);
    expect(await listed('devices/unpaired')).toEqual([]);
    expect((await http('GET', `devices/${mine.kid}/workspaces`)).body).toEqual({
      kid: mine.kid,
      explicit: false,
      workspaceIds: [DEFAULT_PROJECT_WORKSPACE_ID],
    });
  });

  it('seals no live event for a phone that was the only one', async () => {
    await unpair(other.kid);
    const push = () =>
      get<TunnelPushCryptoService>(TunnelPushCryptoService).resolvePushChannel(INSTANCE_ID);
    expect((await push()).mode).toBe('encrypted');
    await unpair(mine.kid);
    expect((await push()).mode).not.toBe('encrypted');
  });

  it('names the VM on a claimed VM', async () => {
    await unpair(mine.kid);
    jest.spyOn(hostApiKey, 'isClaimedHost').mockReturnValue(true);
    expect((await deliver(mine)).error).toEqual(refusal(VM_TEXT));
    expect((await sealed(mine)).error).toEqual(refusal(VM_TEXT));
  });

  it('lets the first delivery after a scan wait for the scan result of the browser', async () => {
    await unpair(mine.kid);
    await unpair(other.kid);
    const result = await scan(mine);

    const first = deliver(mine);
    const stranger = deliver(other);
    // A sealed call never waits: it would use a place of the bridge.
    expect((await sealed(mine)).error).toEqual(refusal(PC_TEXT));
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect((await result()).status).toBe(201);

    expect((await first).result).toMatchObject({ kid: mine.kid, trust: 'verified' });
    expect((await stranger).error).toEqual(refusal(PC_TEXT));
  }, 15_000);

  it('does not let a code that was already open bring the phone back', async () => {
    const late = await scan(mine);
    const lateOther = await scan(other);
    await unpair(mine.kid);

    expect(await late()).toMatchObject({
      status: 409,
      body: {
        code: 'E2EE_CODE_BEFORE_UNPAIR',
        message:
          'You un-paired this phone after this code was opened. Open a new code and scan it.',
      },
    });
    expect(await listed('devices/unpaired')).toEqual([mine.kid]);
    expect((await sealed(mine)).error).toEqual(refusal(PC_TEXT));
    expect((await lateOther()).status).toBe(201);
    expect((await (await scan(mine))()).status).toBe(201);
    expect((await sealed(mine)).data).toHaveLength(1);
  });

  it.each([
    ['the sealed call', () => sealed(mine, 'e2ee.revokeDeviceKey')],
    ['the DELETE route', () => http('DELETE', `devices/${mine.kid}`)],
  ])('is not what %s does: the phone comes back by itself', async (_name, revoke) => {
    await revoke();
    expect(await listed()).toEqual([other.kid]);
    expect(await listed('devices/unpaired')).toEqual([]);
    expect((await deliver(mine)).error).toBeUndefined();
    expect((await sealed(mine)).data).toHaveLength(1);
  });

  it('works also when the record is already gone', async () => {
    await sealed(mine, 'e2ee.revokeDeviceKey');
    expect((await unpair(mine.kid)).body).toEqual({ kid: mine.kid, removed: false });
    expect(await listed('devices/unpaired')).toEqual([mine.kid]);
    expect((await deliver(mine)).error).toEqual(refusal(PC_TEXT));
  });

  it.each([
    ['upper case', 'A'.repeat(32), {}],
    ['another length', 'a'.repeat(31), {}],
    ['an unknown field', mine.kid, { force: true }],
  ])('answers 400 and writes nothing for %s', async (_name, kid, body) => {
    expect((await unpair(kid, body)).status).toBe(400);
    expect(await listed('devices/unpaired')).toEqual([]);
    expect(await listed()).toHaveLength(2);
  });

  it('is not an operation for an agent', () => {
    const routes = get<ControllerRouteInventory>(ControllerRouteInventory)
      .listRoutes()
      .filter(({ path }) => /^\/api\/e2ee\/devices\/(unpaired|:kid\/unpair)$/.test(path));
    expect(routes.map(({ method, classification }) => [method, classification]).sort()).toEqual([
      ['GET', 'excluded'],
      ['POST', 'excluded'],
    ]);
  });
});
