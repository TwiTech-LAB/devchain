/**
 * A paired phone asks its home computer for the keys of the VMs.
 *
 * Layer: two full apps, the VM claimed. The answer needs the key that Home read from a real VM, the
 * sealed lane, the workspace rules and the store. Which keys are named after Remove, a reset or a
 * sign-out is tested with the exchange, in `remote-phone-list.service.integration.spec.ts`.
 */
import {
  CryptoEnvelopeService,
  bytesToBase64,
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
import { E2eeVmLinksStore } from '../../e2ee/services/e2ee-vm-links.store';
import { PairedDeviceWorkspaceAccessService } from '../../e2ee/services/paired-device-workspace-access.service';
import { RemotePhoneListService } from '../../remotes/services/remote-phone-list.service';
import { DEFAULT_PROJECT_WORKSPACE_ID } from '../../storage/db/schema';
import { TunnelHandlerService } from './tunnel-handler.service';
import { TunnelRpcCryptoService, type SealedRpcResult } from './tunnel-rpc-crypto.service';

const INSTANCE_ID = 'inst-vm-keys';
const METHOD = 'e2ee.listVmKeys';
const NONCE = 'nonce-of-this-call';

function phone(seed: number) {
  const pair = fromX25519PrivateKey(new Uint8Array(32).fill(seed));
  return { ...pair, publicKeyB64: bytesToBase64(pair.publicKey) };
}
type Phone = ReturnType<typeof phone>;

describe('e2ee.listVmKeys', () => {
  const implicit = phone(1);
  const granted = phone(2);
  let instances: TwoInstances;
  let claimed: ReturnType<typeof claimOnlyHosts>;

  beforeAll(async () => {
    claimed = claimOnlyHosts();
    instances = await startTwoInstances({
      realTunnelHandler: true,
      claimedHost: { key: `dck_${'V'.repeat(43)}` },
      configureModule: claimed.configureModule,
    });
    claimed.track(instances.home);
    claimed.track(instances.host);
    for (const instance of [instances.home, instances.host]) {
      for (const { kid, publicKeyB64 } of [implicit, granted]) {
        await rpc(instance, 'e2ee.adoptDeviceKey', { kid, publicKeyB64 });
      }
    }
  }, 120_000);
  afterAll(async () => {
    await instances?.close();
    claimed.restore();
  });

  /** A call as the tunnel gets it from the bridge. */
  function rpc(instance: TestInstance, method: string, params: unknown) {
    const handler = instance.app.get(TunnelHandlerService);
    return claimed.on(instance, () =>
      instance.app
        .get(TunnelRpcCryptoService)
        .handle({ jsonrpc: '2.0', id: method, method, params }, INSTANCE_ID, (plain, cryptoCtx) =>
          handler.handle(plain as Parameters<typeof handler.handle>[0], cryptoCtx),
        ),
    );
  }

  async function sealed(
    instance: TestInstance,
    p: Phone,
    params: unknown = { nonce: NONCE },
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
      routeKey: METHOD,
    });
    const response = await rpc(
      instance,
      METHOD,
      await envelope.seal(params, context('mobile-to-pc')),
    );
    expect(response.error).toBeUndefined();
    return (await envelope.open(response.result, context('pc-to-mobile'))) as SealedRpcResult;
  }

  it('answers two empty lists on a computer without VMs', async () => {
    expect(await sealed(instances.home, implicit)).toEqual({
      ok: true,
      data: { v: 1, nonce: NONCE, vms: [], removedKids: [] },
    });
  });

  it('names the key of a VM to each paired phone, with one and with two workspaces', async () => {
    const { home, host } = instances;
    await instances.registerRemote('My VM');
    await waitForValue(async () => home.app.get(E2eeVmLinksStore).namedKeys().vms.length, 10_000);
    const answer = {
      ok: true,
      data: {
        v: 1,
        nonce: NONCE,
        vms: [
          {
            ...(await host.app.get(E2eeKeypairService).exportPublic()),
            instanceId: null,
            name: 'My VM',
          },
        ],
        removedKids: [],
      },
    };
    expect(await sealed(home, implicit)).toEqual(answer);

    const second = await home.storage.createProjectWorkspace('Second');
    const access = home.app.get(PairedDeviceWorkspaceAccessService);
    await access.updateAccess(granted.kid, [second.id]);
    expect(access.getAccess(implicit.kid)).toMatchObject({
      explicit: false,
      workspaceIds: [DEFAULT_PROJECT_WORKSPACE_ID],
    });
    expect(await sealed(home, implicit)).toEqual(answer);
    expect(await sealed(home, granted)).toEqual(answer);
  }, 30_000);

  it('refuses a plain call, one without a sender, and one with a short nonce', async () => {
    const { home } = instances;
    const plain = await rpc(home, METHOD, { nonce: NONCE });
    expect(plain.result).toBeUndefined();
    expect(plain.error).toBeDefined();
    const noSender = await home.app
      .get(TunnelHandlerService)
      .handle({ jsonrpc: '2.0', id: 'no-sender', method: METHOD, params: { nonce: NONCE } });
    expect(noSender).toMatchObject({ error: { code: -32602 } });
    expect(await sealed(home, implicit, { nonce: 'short' })).toMatchObject({
      ok: false,
      error: { code: -32602 },
    });
  });

  it('refuses on a VM', async () => {
    expect(await sealed(instances.host, implicit)).toMatchObject({
      ok: false,
      error: {
        code: -32603,
        message: 'Only the home computer names VM keys.',
        data: { code: 'VM_KEYS_HOME_ONLY' },
      },
    });
  });

  it('answers an error, and no empty list, if the saved keys cannot be read', async () => {
    const { home } = instances;
    // The next exchange would start a new row.
    const exchanges = home.app.get(RemotePhoneListService);
    jest.spyOn(exchanges, 'exchange').mockResolvedValue();
    await new Promise((resolve) => setTimeout(resolve, 300));
    home.sqlite.prepare("UPDATE settings SET value = '{' WHERE key = 'cloud.e2ee.vmLinks'").run();

    const answer = await sealed(home, implicit);

    expect(answer).toMatchObject({ ok: false, error: { data: { code: 'VM_KEYS_UNREADABLE' } } });
    const { message } = (answer as Extract<SealedRpcResult, { ok: false }>).error;
    expect(message).toBe('The saved keys of the VMs cannot be read.');
  });
});
