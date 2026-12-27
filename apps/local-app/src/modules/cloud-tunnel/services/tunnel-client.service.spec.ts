/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports, @typescript-eslint/no-empty-object-type, @typescript-eslint/no-unsafe-function-type, @typescript-eslint/no-wrapper-object-types */
import { TunnelProgressReadService } from './tunnel-progress-read.service';
import type { ActiveSessionLookup } from '../../sessions/services/active-session-lookup.service';
import type { QuestionsService } from '../../questions/questions.service';
import { TunnelClientService } from './tunnel-client.service';
import { CloudSessionManagerService } from '../../cloud/services/cloud-session-manager.service';
import { RefreshGateService } from '../../cloud/services/refresh-gate.service';
import { InstanceLabelService } from '../../cloud/services/instance-label.service';
import { TunnelKeypairService } from './tunnel-keypair.service';
import { E2eeKeypairService } from '../../e2ee/services/e2ee-keypair.service';
import { TunnelHandlerService } from './tunnel-handler.service';
import { TunnelRpcCryptoService } from './tunnel-rpc-crypto.service';
import { WorkspaceModeCoordinatorService } from '../../workspaces/services/workspace-mode-coordinator.service';
import type { HostHelperService } from '../../remotes/host/host-helper.service';
import { HostOperatorPublicSettingsService } from '../../remotes/host/host-operator-public-settings.service';
import type { HostOperatorPublicSettingsSnapshot } from '../../settings/local/delegates/operator-public-settings.delegate';
import { OperatorMcpTunnelStatus } from '../../operator-mcp/operator-mcp-tunnel-status';
import { OperatorMcpAccessService } from '../../operator-mcp/operator-mcp-access.service';
import {
  operatorProgressProof,
  type OperatorVmProgress,
  type TunnelOperatorAnswerFrame,
} from '@devchain/shared';
import { operatorPublicSettingsRevision } from '../../remotes/host/host-operator-public-settings-revision';
import type { TunnelOperatorService } from './tunnel-operator.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  OPERATOR_LINK_ACCEPTED_EVENT,
  operatorPublicLinkHash,
  OperatorPublicLinkService,
} from '../../operator-mcp/operator-public-link.service';
import {
  OPERATOR_MCP_PUBLIC_ACCESS_CHANGED_EVENT,
  type OperatorMcpSettings,
} from '../../settings/local/delegates/operator-mcp-settings.delegate';
import type { OperatorVmBinding } from '../../settings/local/delegates/operator-vm-bindings.delegate';
import type { SettingsService } from '../../settings/services/settings.service';

const mockInstances: any[] = [];

jest.mock('ws', () => {
  const MockWebSocket = jest.fn().mockImplementation(() => {
    const listeners: Record<string, Function[]> = {};
    const instance = {
      on: jest.fn((event: string, fn: Function) => {
        if (!listeners[event]) listeners[event] = [];
        listeners[event].push(fn);
      }),
      send: jest.fn(),
      close: jest.fn(),
      terminate: jest.fn(),
      ping: jest.fn(),
      readyState: 1,
      _emit: (event: string, ...args: any[]) => {
        (listeners[event] ?? []).forEach((fn) => fn(...args));
      },
    };
    mockInstances.push(instance);
    return instance;
  });
  (MockWebSocket as any).OPEN = 1;
  return { __esModule: true, default: MockWebSocket };
});

describe('TunnelClientService', () => {
  let service: TunnelClientService;
  let cloudSession: Partial<CloudSessionManagerService>;
  let refreshGate: Partial<RefreshGateService>;
  let identity: jest.SpiedFunction<typeof fetch>;
  let keypair: Partial<TunnelKeypairService>;
  let handler: Partial<TunnelHandlerService>;
  let e2eeKeypair: Partial<E2eeKeypairService>;
  let rpcCrypto: Partial<TunnelRpcCryptoService>;
  let workspaceMode: Partial<WorkspaceModeCoordinatorService>;
  let instanceLabel: Partial<InstanceLabelService>;
  let hostHelper: { isClaimedHost: jest.Mock };
  let operator: jest.Mocked<Pick<TunnelOperatorService, 'handle' | 'handleSealed'>>;
  let operatorStatus: OperatorMcpTunnelStatus;
  let operatorSettings: OperatorMcpSettings;
  let operatorAccess: OperatorMcpAccessService;
  let updateOperatorSettings: jest.MockedFunction<SettingsService['updateOperatorMcpSettings']>;
  let remotes: { id: string; name: string }[];
  let vmBindings: Record<string, OperatorVmBinding>;
  let assignments: { remoteId: string; projectId: string }[];
  let operatorLink: OperatorPublicLinkService;
  let events: EventEmitter2;
  let hostOperatorSettings: HostOperatorPublicSettingsService;
  let hostSnapshot: HostOperatorPublicSettingsSnapshot | null;
  let vmProgress: OperatorVmProgress | null;

  beforeEach(() => {
    jest.useFakeTimers();
    mockInstances.length = 0;
    (require('ws').default as jest.Mock).mockClear();

    cloudSession = {
      getAccessToken: jest.fn().mockReturnValue('valid-jwt'),
      getStatus: jest.fn().mockReturnValue({ connected: false }),
    };

    refreshGate = {
      attemptRefresh: jest.fn().mockResolvedValue('success'),
    };
    // Identity gives a relay token for each nonce.
    identity = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(
        async () => new Response(JSON.stringify({ relay_token: 'relay-token' }), { status: 200 }),
      );

    keypair = {
      getOrCreate: jest.fn().mockResolvedValue({
        publicKey: 'test-pub-key',
        privateKey: 'test-priv-key',
        instanceId: undefined,
      }),
      sign: jest.fn().mockResolvedValue('test-signature'),
      setInstanceId: jest.fn().mockResolvedValue(undefined),
    };

    handler = {
      handle: jest.fn().mockResolvedValue({ jsonrpc: '2.0', id: 'r1', result: {} }),
    };

    e2eeKeypair = {
      exportPublic: jest.fn().mockResolvedValue({ kid: 'e2ee-kid', publicKeyB64: 'e2ee-pub-b64' }),
    };

    // Default: the RPC crypto seam delegates straight to the inner handler (plaintext
    // path). Encryption behaviour is unit-tested in tunnel-rpc-crypto.service.spec.ts.
    rpcCrypto = {
      handle: jest.fn((req, _instanceId, dispatch) => dispatch(req)),
    };

    workspaceMode = {
      getSnapshot: jest.fn().mockResolvedValue({
        multiWorkspaceMode: false,
        failClosedPending: false,
      }),
    };

    instanceLabel = {
      getLabel: jest.fn().mockReturnValue(null),
    };

    hostHelper = { isClaimedHost: jest.fn().mockReturnValue(false) };
    operator = { handle: jest.fn(), handleSealed: jest.fn() };
    operatorStatus = new OperatorMcpTunnelStatus();
    operatorSettings = {
      localEnabled: true,
      remoteEnabled: false,
      publicEnabled: false,
      tokenAccessEnabled: false,
      publicLinkId: null,
      publicStoppedAt: null,
      publicResumeOf: null,
      tokenSha256: 'c'.repeat(64),
      tokenCreatedAt: null,
      confirmDestructive: true,
      codeReadingEnabled: true,
      publicAllowlist: ['192.0.2.1', '192.0.2.2'],
      publicLastConnection: null,
      approvedHelpers: [],
      revokedHelpers: [],
    };
    remotes = [];
    vmBindings = {};
    events = new EventEmitter2();
    updateOperatorSettings = jest.fn(async (mutate) => {
      const previous = operatorSettings;
      operatorSettings = mutate(previous);
      if (
        operatorSettings.publicEnabled !== previous.publicEnabled ||
        operatorSettings.tokenAccessEnabled !== previous.tokenAccessEnabled ||
        operatorSettings.publicLinkId !== previous.publicLinkId
      ) {
        events.emit(OPERATOR_MCP_PUBLIC_ACCESS_CHANGED_EVENT);
      }
      return operatorSettings;
    });
    const settings = {
      getOperatorMcpSettings: () => operatorSettings,
      getOperatorVmBindings: () => vmBindings,
      getOperatorVersionSalt: () => undefined,
      saveOperatorVersionSalt: async () => undefined,
      updateOperatorMcpSettings: updateOperatorSettings,
    } as unknown as SettingsService;
    operatorAccess = new OperatorMcpAccessService(settings, operatorStatus);
    assignments = [];
    operatorLink = new OperatorPublicLinkService(settings, {
      getOperatorPermissionDirectory: () => ({ workspaces: [], projects: [] }),
      listOperatorProgressBindings: () => assignments,
      listRemoteOperatorLinkRegistrations: () =>
        remotes.map((remote) => ({ ...remote, tlsFingerprint: vmCertificateFingerprint })),
    });
    hostSnapshot = null;
    vmProgress = null;
    hostOperatorSettings = new HostOperatorPublicSettingsService(
      {
        getHostOperatorPublicSettings: () => hostSnapshot,
        getHostOperatorProgress: () => vmProgress,
      } as SettingsService,
      keypair as TunnelKeypairService,
      cloudSession as CloudSessionManagerService,
      e2eeKeypair as E2eeKeypairService,
    );

    service = new TunnelClientService(
      cloudSession as CloudSessionManagerService,
      refreshGate as RefreshGateService,
      keypair as TunnelKeypairService,
      handler as TunnelHandlerService,
      e2eeKeypair as E2eeKeypairService,
      rpcCrypto as TunnelRpcCryptoService,
      workspaceMode as WorkspaceModeCoordinatorService,
      instanceLabel as InstanceLabelService,
      hostHelper as unknown as HostHelperService,
      operator as unknown as TunnelOperatorService,
      operatorStatus,
      operatorLink,
      events,
      hostOperatorSettings,
      operatorAccess,
      new TunnelProgressReadService(
        {
          listProgressProjects: async ({ offset = 0, limit = 100, projectIds }) => ({
            offset,
            limit,
            total: projectIds?.length ?? 0,
            roster: 'd'.repeat(64),
            items: (projectIds ?? []).map((id) => ({ id, name: 'Private' })),
          }),
          listOperatorProgressBindings: () => assignments,
        },
        { listRunningMainSessions: () => [] } as unknown as ActiveSessionLookup,
        { waiting: () => [] } as unknown as QuestionsService,
        operatorAccess,
        operatorStatus,
        hostOperatorSettings,
      ),
    );
    events.on(OPERATOR_MCP_PUBLIC_ACCESS_CHANGED_EVENT, () =>
      service.handleOperatorPublicAccessChanged(),
    );
    service.onModuleInit();
  });

  afterEach(() => {
    service.onModuleDestroy();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('should connect on cloud.connected event', () => {
    const WebSocket = require('ws').default;
    service.handleCloudConnected();
    expect(WebSocket).toHaveBeenCalledTimes(1);
  });

  it('connects on application bootstrap when cloud session was restored before tunnel init completes', () => {
    const WebSocket = require('ws').default;
    (cloudSession.getStatus as jest.Mock).mockReturnValue({ connected: true });

    service.onApplicationBootstrap();

    expect(WebSocket).toHaveBeenCalledTimes(1);
  });

  it('does not open a duplicate tunnel on application bootstrap if already connected', () => {
    const WebSocket = require('ws').default;
    (cloudSession.getStatus as jest.Mock).mockReturnValue({ connected: true });

    service.onModuleInit();
    service.onApplicationBootstrap();

    expect(WebSocket).toHaveBeenCalledTimes(1);
  });

  it('remembers the public settings from its start, also without a connection', () => {
    operatorSettings = { ...operatorSettings, publicEnabled: true };
    service.onModuleInit();
    const { version } = operatorLink.read();
    for (const codeReadingEnabled of [true, false, true]) {
      operatorSettings = { ...operatorSettings, codeReadingEnabled };
      service.handleOperatorPublicAccessChanged();
    }
    expect(operatorLink.read().version).not.toBe(version);
  });

  it('should disconnect on cloud.disconnected event', () => {
    service.handleCloudConnected();
    const ws = mockInstances[0];
    service.handleCloudDisconnected();
    expect(ws.close).toHaveBeenCalled();
  });

  it('should reconnect with exponential backoff after normal WS close', async () => {
    const WebSocket = require('ws').default;
    service.handleCloudConnected();
    expect(WebSocket).toHaveBeenCalledTimes(1);

    mockInstances[0]._emit('close', 1006, 'abnormal');
    await Promise.resolve();

    jest.advanceTimersByTime(2000);
    expect(WebSocket).toHaveBeenCalledTimes(2);

    mockInstances[1]._emit('close', 1006, 'abnormal');
    await Promise.resolve();

    jest.advanceTimersByTime(3000);
    expect(WebSocket).toHaveBeenCalledTimes(3);
  });

  it('should terminate and reconnect after WS error even without a close event', () => {
    const WebSocket = require('ws').default;
    service.handleCloudConnected();
    expect(WebSocket).toHaveBeenCalledTimes(1);

    mockInstances[0]._emit('error', new Error('network reset'));

    expect(mockInstances[0].terminate).toHaveBeenCalled();

    jest.advanceTimersByTime(2000);
    expect(WebSocket).toHaveBeenCalledTimes(2);
  });

  it('should terminate and reconnect if tunnel never becomes ready', () => {
    const WebSocket = require('ws').default;
    service.handleCloudConnected();
    expect(WebSocket).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(30_000);

    expect(mockInstances[0].terminate).toHaveBeenCalled();

    jest.advanceTimersByTime(2000);
    expect(WebSocket).toHaveBeenCalledTimes(2);
  });

  it('should reset backoff after ready message', async () => {
    service.handleCloudConnected();
    const ws = mockInstances[0];

    ws._emit('message', Buffer.from(JSON.stringify({ type: 'ready', instanceId: 'inst-1' })));
    await Promise.resolve();
    await Promise.resolve();

    expect(keypair.setInstanceId).toHaveBeenCalledWith('inst-1');
    jest.advanceTimersByTime(30_000);
    expect(ws.terminate).not.toHaveBeenCalled();
  });

  it('should terminate and reconnect when heartbeat pong is missed', async () => {
    const WebSocket = require('ws').default;
    service.handleCloudConnected();
    const ws = mockInstances[0];

    ws._emit('message', Buffer.from(JSON.stringify({ type: 'ready', instanceId: 'inst-1' })));
    await Promise.resolve();
    await Promise.resolve();

    jest.advanceTimersByTime(30_000);
    expect(ws.ping).toHaveBeenCalledTimes(1);
    expect(ws.terminate).not.toHaveBeenCalled();

    jest.advanceTimersByTime(10_000);
    expect(ws.terminate).toHaveBeenCalled();

    jest.advanceTimersByTime(2000);
    expect(WebSocket).toHaveBeenCalledTimes(2);
  });

  it.each(['before', 'after'])(
    'never refreshes or ends the login for a 4001 %s the challenge, and tries again',
    async (when) => {
      const WebSocket = require('ws').default;
      service.handleCloudConnected();
      const ws = mockInstances[0];
      if (when === 'after') await attest(ws);

      ws._emit('close', 4001, 'auth_failed');
      await jest.advanceTimersByTimeAsync(2000);

      expect(refreshGate.attemptRefresh).not.toHaveBeenCalled();
      expect(WebSocket).toHaveBeenCalledTimes(2);
    },
  );

  it('waits 3 to 10 s after "busy", so that many PCs do not come back together', async () => {
    const WebSocket = require('ws').default;
    jest.spyOn(Math, 'random').mockReturnValue(0);
    service.handleCloudConnected();
    mockInstances[0]._emit('close', 1013, 'busy');
    await jest.advanceTimersByTimeAsync(2_999);
    expect(WebSocket).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(WebSocket).toHaveBeenCalledTimes(2);
  });

  describe('relay token', () => {
    const answer = (status: number, relay_token?: string) =>
      new Response(JSON.stringify({ relay_token }), { status });
    const nonces = () =>
      identity.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).nonce);
    const relayAnswers = (ws: any) => sent(ws).filter(({ type }) => type === 'relay_auth');
    const challenge = (nonce: string) => ({ type: 'relay_auth', v: 1, kind: 'challenge', nonce });
    const accepted = { type: 'relay_auth', v: 1, kind: 'result', ok: true };
    const status = (endsInMs: number) => ({
      connected: true,
      identityServiceUrl: 'https://identity.invalid',
      expiresAt: new Date(Date.now() + endsInMs).toISOString(),
    });

    it('gives the account token only to Identity, and the relay token to the bridge', async () => {
      (cloudSession.getStatus as jest.Mock).mockReturnValue(status(900_000));
      service.handleCloudConnected();
      const [, options] = require('ws').default.mock.calls[0];
      expect(options.headers).toEqual({ 'x-devchain-relay-auth': '1' });
      const ws = mockInstances[0];
      await attest(ws);
      expect(identity).toHaveBeenCalledWith(
        'https://identity.invalid/auth/relay-token',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ Authorization: 'Bearer valid-jwt' }),
          body: JSON.stringify({ purpose: 'tunnel', nonce: 'operator-test' }),
        }),
      );
      expect(sent(ws)[0]).toMatchObject({ type: 'attest', relayToken: 'relay-token' });
      expect(JSON.stringify(sent(ws))).not.toContain('valid-jwt');
    });

    it.each([
      ['no answer', () => Promise.reject(new Error('down'))],
      ['429', async () => answer(429)],
      ['503', async () => answer(503)],
    ])('closes without an attest and tries again after %s of Identity', async (_name, reply) => {
      identity.mockImplementation(reply);
      service.handleCloudConnected();
      const ws = mockInstances[0];
      await attest(ws);
      expect(sent(ws)).toEqual([]);
      expect(ws.close).toHaveBeenCalledTimes(1);
      expect(refreshGate.attemptRefresh).not.toHaveBeenCalled();
      ws._emit('close', 1005, '');
      await jest.advanceTimersByTimeAsync(2000);
      expect(mockInstances).toHaveLength(2);
    });

    it('refreshes the login once after a 401 of Identity and asks again', async () => {
      identity.mockResolvedValueOnce(answer(401));
      refreshGate.attemptRefresh = jest.fn(async () => {
        (cloudSession.getAccessToken as jest.Mock).mockReturnValue('new-jwt');
        return 'success' as const;
      });
      service.handleCloudConnected();
      await attest(mockInstances[0]);
      expect(refreshGate.attemptRefresh).toHaveBeenCalledTimes(1);
      expect(identity.mock.calls[1][1]!.headers).toMatchObject({ Authorization: 'Bearer new-jwt' });
      expect(sent(mockInstances[0])[0]).toMatchObject({ relayToken: 'relay-token' });

      // A second 401 within 30 s does not ask for one more refresh.
      identity.mockResolvedValueOnce(answer(401));
      receive(mockInstances[0], challenge('n2'));
      await flushMicrotasks();
      expect(refreshGate.attemptRefresh).toHaveBeenCalledTimes(1);
      expect(relayAnswers(mockInstances[0])).toEqual([{ type: 'relay_auth', v: 1, nonce: 'n2' }]);
    });

    it('refreshes a login that ends within a minute before it opens one socket', async () => {
      const WebSocket = require('ws').default;
      const getStatus = cloudSession.getStatus as jest.Mock;
      getStatus.mockReturnValue(status(59_000));
      let refreshed!: () => void;
      refreshGate.attemptRefresh = jest.fn(
        () => new Promise((resolve) => (refreshed = () => resolve('success'))),
      );
      service.handleCloudConnected();
      service.onApplicationBootstrap();
      expect(WebSocket).not.toHaveBeenCalled();
      getStatus.mockReturnValue(status(900_000));
      refreshed();
      await flushMicrotasks();
      expect(refreshGate.attemptRefresh).toHaveBeenCalledTimes(1);
      expect(WebSocket).toHaveBeenCalledTimes(1);
    });

    it('waits at most 10 s for the refresh and opens no socket with an ended login', async () => {
      const WebSocket = require('ws').default;
      (cloudSession.getStatus as jest.Mock).mockReturnValue(status(-1));
      refreshGate.attemptRefresh = jest.fn(() => new Promise(() => {}));
      service.handleCloudConnected();
      await jest.advanceTimersByTimeAsync(10_000);
      (cloudSession.getStatus as jest.Mock).mockReturnValue(status(900_000));
      expect(WebSocket).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(2_000);
      expect(WebSocket).toHaveBeenCalledTimes(1);
    });

    it('answers the newest nonce of the open tunnel, one request at a time', async () => {
      const ws = await driveToReady();
      const waiting: ((response: Response) => void)[] = [];
      identity.mockImplementation(() => new Promise((resolve) => waiting.push(resolve)));
      for (const nonce of ['n1', 'n2', 'n3']) receive(ws, challenge(nonce));
      await flushMicrotasks();
      expect(nonces()).toEqual(['n1']);
      waiting[0](answer(200, 't1'));
      await flushMicrotasks();
      expect(nonces()).toEqual(['n1', 'n3']);
      waiting[1](answer(503));
      await flushMicrotasks();
      expect(relayAnswers(ws)).toEqual([
        { type: 'relay_auth', v: 1, nonce: 'n1', token: 't1' },
        { type: 'relay_auth', v: 1, nonce: 'n3' },
      ]);
    });

    it('answers a nonce of a new tunnel although an exchange of the old one still runs', async () => {
      const old = await driveToReady();
      const waiting: ((response: Response) => void)[] = [];
      identity.mockImplementation(() => new Promise((resolve) => waiting.push(resolve)));
      receive(old, challenge('n1'));
      await flushMicrotasks();
      const next: any = { readyState: 1, send: jest.fn(), close: jest.fn() };
      (service as any).ws = next;
      void (service as any).handleMessage(next, Buffer.from(JSON.stringify(challenge('n2'))));
      waiting[0](answer(200, 't1'));
      await flushMicrotasks();
      waiting[1](answer(200, 't2'));
      await flushMicrotasks();
      expect(relayAnswers(old)).toEqual([]);
      expect(relayAnswers(next)).toEqual([{ type: 'relay_auth', v: 1, nonce: 'n2', token: 't2' }]);
    });

    describe('what the settings page shows', () => {
      const relay = () => operatorStatus.read(true).publicRelay;
      const down = () => identity.mockRejectedValue(new Error('down'));
      const tokenEnd = () => Date.now() + 900_000;
      const twoHours = 7_200_000;
      const outage = (end: number | null) => ({
        problem: 'sign-in-unreachable',
        endsAt: end && new Date(end + twoHours).toISOString(),
        changeWaits: false,
      });

      beforeEach(() => {
        (cloudSession.getStatus as jest.Mock).mockReturnValue(status(3_600_000));
        identity.mockImplementation(
          async () => new Response(JSON.stringify({ relay_token: 't', expires_in: 900 })),
        );
      });

      async function open() {
        service.handleCloudConnected();
        const ws = mockInstances[0];
        await attest(ws);
        const end = tokenEnd();
        receive(ws, { type: 'ready', instanceId: 'inst-42' });
        await flushMicrotasks();
        return { ws, end };
      }

      it('shows the end of the last token that the bridge accepted, plus 2 h', async () => {
        const { ws, end } = await open();
        expect(relay()).toBeUndefined();

        await jest.advanceTimersByTimeAsync(5_000);
        receive(ws, challenge('n1'));
        await flushMicrotasks();
        const newer = tokenEnd();
        await jest.advanceTimersByTimeAsync(5_000);
        down();
        receive(ws, challenge('n2'));
        await flushMicrotasks();
        // The bridge has not said yes to n1.
        expect(relay()).toEqual(outage(end));
        receive(ws, { ...accepted, nonce: 'other' });
        await flushMicrotasks();
        expect(relay()).toEqual(outage(end));
        receive(ws, { ...accepted, nonce: 'n1' });
        await flushMicrotasks();
        expect(relay()).toEqual(outage(newer));

        // The next connection knows nothing of the old one.
        ws._emit('close', 1013, 'identity_unavailable');
        expect(relay()).toEqual(outage(null));
        await jest.advanceTimersByTimeAsync(2_000);
        await attest(mockInstances[1]);
        expect(relay()).toEqual(outage(null));
      });

      it('sees an outage by its own login, and by the close of the bridge', async () => {
        const { ws, end } = await open();
        (cloudSession.getStatus as jest.Mock).mockReturnValue(status(-1));
        expect(relay()).toEqual(outage(end));
        (cloudSession.getStatus as jest.Mock).mockReturnValue(status(900_000));
        expect(relay()).toBeUndefined();
        ws._emit('close', 4001, 'relay_expired');
        expect(relay()).toBeUndefined();
        await jest.advanceTimersByTimeAsync(2_000);
        mockInstances[1]._emit('close', 1013, 'identity_unavailable');
        expect(relay()).toEqual(outage(null));
        service.handleCloudDisconnected();
        expect(relay()).toBeUndefined();
      });

      it.each(['a close with 4001', 'an old challenge'])(
        'says that the relay server is too old after %s, until a new one answers',
        async (sign) => {
          const old = { problem: 'server-too-old', endsAt: null, changeWaits: false };
          service.handleCloudConnected();
          const ws = mockInstances[0];
          if (sign === 'an old challenge') {
            receive(ws, { type: 'challenge', nonce: 'n', ts: 't' });
            await flushMicrotasks();
            expect(sent(ws)).toEqual([]);
            expect(ws.close).toHaveBeenCalled();
            ws._emit('close', 1005, '');
          } else ws._emit('close', 4001, 'auth_failed');
          expect(relay()).toEqual(old);
          expect(identity).not.toHaveBeenCalled();
          expect(refreshGate.attemptRefresh).not.toHaveBeenCalled();

          await jest.advanceTimersByTimeAsync(2_000);
          expect(relay()).toEqual(old);
          await attest(mockInstances[1]);
          expect(relay()).toBeUndefined();
        },
      );
    });

    describe('link update without a proof', () => {
      let ws: any;
      const kid = 'a'.repeat(32);
      const helper = { kid } as OperatorMcpSettings['approvedHelpers'][number];
      const refuse = (id: string) =>
        receive(ws, {
          type: 'ctrl',
          v: 1,
          ctrl: 'operator_link_result',
          id,
          accepted: false,
          acceptedVersion: null,
          waiting: 'identity',
        });
      const change = (patch: Partial<OperatorMcpSettings>) => {
        operatorSettings = { ...operatorSettings, ...patch };
        service.handleOperatorPublicAccessChanged();
      };

      beforeEach(async () => {
        (cloudSession.getStatus as jest.Mock).mockReturnValue(status(900_000));
        setPublicLink(firstLink);
        operatorSettings.approvedHelpers = [helper];
        service.handleCloudConnected();
        ws = mockInstances[0];
        await attest(ws);
        await readyForOperator(ws, true, operatorLink.read().version);
        ws.send.mockClear();
      });

      it.each(['a refusal', '20 s without an answer'])(
        'keeps the tunnel after %s and sends the newest state after the next proof',
        async (what) => {
          change({ publicLinkId: nextLink });
          const [first] = operatorLinkCommands(ws);
          if (what === 'a refusal') refuse(first.id);
          else await jest.advanceTimersByTimeAsync(20_000);
          await flushMicrotasks();
          expect(operatorLinkCommands(ws)).toHaveLength(1);
          expect(ws.close).not.toHaveBeenCalled();
          expect(operatorStatus.read(true).publicStatus).not.toBe('active');

          receive(ws, accepted);
          await flushMicrotasks();
          const again = operatorLinkCommands(ws)[1];
          expect(again).toMatchObject({ linkHash: nextHash, helperKids: [kid] });
          acknowledgeOperatorLink(ws, again.id, again.version);
          await flushMicrotasks();
          expect(operatorStatus.read(true).publicStatus).toBe('active');
          receive(ws, accepted);
          await flushMicrotasks();
          expect(operatorLinkCommands(ws)).toHaveLength(2);
        },
      );

      it('waits 20 s for the answer and not less, and shows that the change waits', async () => {
        const waits = () => operatorStatus.read(true).publicRelay?.changeWaits;
        change({ publicLinkId: nextLink });
        await jest.advanceTimersByTimeAsync(19_999);
        expect(waits()).toBeUndefined();
        await jest.advanceTimersByTimeAsync(1);
        expect(waits()).toBe(true);
        // "Off" needs no proof, so nothing waits after its answer.
        change({ publicEnabled: false });
        acknowledgeOperatorLink(ws, operatorLinkCommands(ws)[1].id, null, false);
        await flushMicrotasks();
        expect(waits()).toBeUndefined();
      });

      it('takes a yes that comes after more than 20 s at once', async () => {
        change({ publicLinkId: nextLink });
        const [update] = operatorLinkCommands(ws);
        await jest.advanceTimersByTimeAsync(25_000);
        expect(operatorStatus.read(true).publicRelay?.changeWaits).toBe(true);
        acknowledgeOperatorLink(ws, update.id, update.version);
        await flushMicrotasks();
        expect(operatorStatus.read(true).publicRelay).toBeUndefined();
        expect(operatorStatus.read(true).publicStatus).toBe('active');
        operator.handle.mockResolvedValueOnce({
          type: 'operator',
          v: 1,
          id: 'late',
          status: 200,
          headers: {},
          body: '',
        });
        receive(ws, {
          type: 'operator',
          v: 1,
          id: 'late',
          linkHash: nextHash,
          clientIp: '192.0.2.1',
          headers: {},
          body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        });
        await flushMicrotasks();
        const [, isConfirmed] = operator.handle.mock.lastCall!;
        expect(isConfirmed()).toBe(true);
        receive(ws, accepted);
        await flushMicrotasks();
        expect(operatorLinkCommands(ws)).toHaveLength(1);
      });

      it('does not send the same state twice if the proof comes while a newer update waits', async () => {
        change({ publicLinkId: nextLink });
        refuse(operatorLinkCommands(ws)[0].id);
        await flushMicrotasks();
        change({ confirmDestructive: false });
        const [, second] = operatorLinkCommands(ws);
        receive(ws, accepted);
        await flushMicrotasks();
        acknowledgeOperatorLink(ws, second.id, second.version);
        await flushMicrotasks();
        expect(operatorLinkCommands(ws)).toHaveLength(2);
        expect(operatorStatus.read(true)).toMatchObject({ publicStatus: 'active' });
        expect(operatorStatus.read(true).publicRelay).toBeUndefined();
      });

      it('sends an update for a new VM that has no relay login, and none for a new name', async () => {
        remotes = [{ id: 'vm-1', name: 'VM' }];
        service.handleOperatorPublicAccessChanged();
        const [update] = operatorLinkCommands(ws);
        expect(update).toMatchObject({ members: [] });
        acknowledgeOperatorLink(ws, update.id, update.version);
        await flushMicrotasks();
        remotes = [{ id: 'vm-1', name: 'Renamed' }];
        service.handleOperatorPublicAccessChanged();
        expect(operatorLinkCommands(ws)).toHaveLength(1);
        change({ publicEnabled: false });
        acknowledgeOperatorLink(ws, operatorLinkCommands(ws)[1].id, null, false);
        await flushMicrotasks();
        remotes = [];
        service.handleOperatorPublicAccessChanged();
        expect(operatorLinkCommands(ws)).toHaveLength(2);
      });

      it('sends "off" and a removed helper at once, and any other change after the wait', async () => {
        change({ publicLinkId: nextLink });
        change({ confirmDestructive: false });
        expect(operatorLinkCommands(ws)).toHaveLength(1);
        change({ approvedHelpers: [] });
        expect(operatorLinkCommands(ws)).toHaveLength(2);
        expect(operatorLinkCommands(ws)[1]).toMatchObject({ publicEnabled: true, helperKids: [] });

        // The answer to the replaced update changes nothing.
        refuse(operatorLinkCommands(ws)[0].id);
        change({ approvedHelpers: [helper] });
        await flushMicrotasks();
        expect(operatorLinkCommands(ws)).toHaveLength(2);
        refuse(operatorLinkCommands(ws)[1].id);
        await flushMicrotasks();
        expect(operatorLinkCommands(ws)).toHaveLength(3);
        expect(operatorLinkCommands(ws)[2]).toMatchObject({ helperKids: [kid] });

        change({ publicEnabled: false });
        expect(operatorLinkCommands(ws)).toHaveLength(4);
        expect(operatorLinkCommands(ws)[3]).toMatchObject({ publicEnabled: false });
        expect(ws.close).not.toHaveBeenCalled();
      });
    });
  });

  it.each([
    [4002, 'revoked'],
    [4003, 'protocol_unsupported'],
  ])('does not reconnect after close %s (%s)', async (code, reason) => {
    const WebSocket = require('ws').default;
    service.handleCloudConnected();

    mockInstances[0]._emit('close', code, reason);
    await Promise.resolve();

    jest.advanceTimersByTime(120_000);
    expect(WebSocket).toHaveBeenCalledTimes(1);
  });

  it.each(['lab-vm', null])('attests label %s with hostname fallback', async (label) => {
    (instanceLabel.getLabel as jest.Mock).mockReturnValue(label);
    service.handleCloudConnected();
    const ws = mockInstances[0];

    ws._emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'challenge', nonce: 'n', ts: 't', relayAuth: { v: 1 } })),
    );
    await flushMicrotasks();

    const attestCall = ws.send.mock.calls.find((c: any[]) => JSON.parse(c[0]).type === 'attest');
    expect(JSON.parse(attestCall[0]).label).toBe(label ?? require('os').hostname());
  });

  it.each([true, false])('attests role for claimed=%s', async (claimed) => {
    hostHelper.isClaimedHost.mockReturnValue(claimed);
    service.handleCloudConnected();
    const ws = mockInstances[0];

    ws._emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'challenge', nonce: 'n', ts: 't', relayAuth: { v: 1 } })),
    );
    await flushMicrotasks();

    const attestCall = ws.send.mock.calls.find((c: any[]) => JSON.parse(c[0]).type === 'attest');
    if (claimed) {
      expect(JSON.parse(attestCall[0]).role).toBe('host');
      expect(JSON.parse(attestCall[0])).not.toHaveProperty('operatorRoutineAnswers');
    } else {
      expect(JSON.parse(attestCall[0])).not.toHaveProperty('role');
      expect(JSON.parse(attestCall[0]).operatorRoutineAnswers).toEqual({ v: 1 });
    }
  });

  it('advertises the E2EE capability (pubkey + fingerprint) in the attest handshake', async () => {
    service.handleCloudConnected();
    const ws = mockInstances[0];

    ws._emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'challenge', nonce: 'n', ts: 't', relayAuth: { v: 1 } })),
    );
    // Flush the respondToChallenge microtask chain (getOrCreate → sign → exportPublic → send).
    await flushMicrotasks();

    const attestCall = ws.send.mock.calls.find((c: any[]) => JSON.parse(c[0]).type === 'attest');
    const e2ee = JSON.parse(attestCall[0]).e2ee;
    expect(e2ee).toMatchObject({
      e2eeSupported: true,
      e2eeRequired: false,
      keyFingerprint: 'e2ee-kid',
      publicKeyB64: 'e2ee-pub-b64',
    });
    expect(typeof e2ee.v).toBe('number');
    expect(typeof e2ee.envelopeVersion).toBe('number');
  });

  it('advertises workspace support and the authoritative live mode independently', async () => {
    (workspaceMode.getSnapshot as jest.Mock).mockResolvedValueOnce({
      multiWorkspaceMode: true,
      failClosedPending: true,
    });
    service.handleCloudConnected();
    const ws = mockInstances[0];

    ws._emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'challenge', nonce: 'n', ts: 't', relayAuth: { v: 1 } })),
    );
    await flushMicrotasks();

    const attest = ws.send.mock.calls
      .map((call: any[]) => JSON.parse(call[0]))
      .find((message: any) => message.type === 'attest');
    expect(attest).toMatchObject({
      workspaceSupport: { v: 1 },
      multiWorkspaceMode: true,
      workspaceModePending: true,
    });
  });

  it('still attests (advertising no E2EE) when the E2EE keypair export fails', async () => {
    (e2eeKeypair.exportPublic as jest.Mock).mockRejectedValueOnce(new Error('keystore locked'));
    service.handleCloudConnected();
    const ws = mockInstances[0];

    ws._emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'challenge', nonce: 'n', ts: 't', relayAuth: { v: 1 } })),
    );
    // Flush the respondToChallenge microtask chain (getOrCreate → sign → exportPublic → send).
    await flushMicrotasks();

    const attestCall = ws.send.mock.calls.find((c: any[]) => JSON.parse(c[0]).type === 'attest');
    expect(attestCall).toBeDefined();
    expect(JSON.parse(attestCall[0]).e2ee).toBeUndefined();
    expect(JSON.parse(attestCall[0]).protocolVersion).toBe('2');
  });

  it('sendPush is gated: false (no write) before ready, true (writes frame) after ready', async () => {
    service.handleCloudConnected();
    const ws = mockInstances[0];
    const frame = {
      type: 'push' as const,
      v: 2 as const,
      topic: 'session/s1/transcript',
      eventType: 'updated',
      payload: { x: 1 },
    };

    // Before `ready`: gated.
    expect(service.canPush()).toBe(false);
    const sendsBefore = ws.send.mock.calls.length;
    expect(service.sendPush(frame)).toBe(false);
    expect(ws.send.mock.calls.length).toBe(sendsBefore);

    // After `ready`: writes exactly the serialized frame.
    ws._emit('message', Buffer.from(JSON.stringify({ type: 'ready', instanceId: 'inst-1' })));
    await Promise.resolve();
    await Promise.resolve();

    expect(service.canPush()).toBe(true);
    expect(service.sendPush(frame)).toBe(true);
    const pushWrite = ws.send.mock.calls
      .map((c: any[]) => c[0])
      .find((s: string) => {
        try {
          return JSON.parse(s).type === 'push';
        } catch {
          return false;
        }
      });
    expect(pushWrite).toBe(JSON.stringify(frame));
  });

  it('sendPush stops writing after the socket closes', async () => {
    service.handleCloudConnected();
    const ws = mockInstances[0];

    ws._emit('message', Buffer.from(JSON.stringify({ type: 'ready', instanceId: 'inst-1' })));
    await Promise.resolve();
    await Promise.resolve();
    expect(service.canPush()).toBe(true);

    ws._emit('close', 1006, 'abnormal');
    await Promise.resolve();

    expect(service.canPush()).toBe(false);
    expect(
      service.sendPush({
        type: 'push',
        v: 2,
        topic: 'session/s1/transcript',
        eventType: 'updated',
        payload: {},
      }),
    ).toBe(false);
  });

  async function driveToReady() {
    service.handleCloudConnected();
    const ws = mockInstances[0];
    ws._emit('message', Buffer.from(JSON.stringify({ type: 'ready', instanceId: 'inst-42' })));
    await Promise.resolve();
    await Promise.resolve();
    return ws;
  }

  async function flushMicrotasks(count = 30): Promise<void> {
    for (let i = 0; i < count; i++) await Promise.resolve();
  }

  const firstLink = `dcl_${'a'.repeat(43)}`;
  const nextLink = `dcl_${'b'.repeat(43)}`;
  const firstHash = operatorPublicLinkHash(firstLink);
  const nextHash = operatorPublicLinkHash(nextLink);
  const stoppedAt = '2026-12-09T14:00:00.123Z';
  const firstVmInstance = 'cb459e13-d8c3-4621-82fb-13514feb71fb';
  const secondVmInstance = 'e2b50e70-5418-419a-9c83-e1affaecd4f7';
  const vmCertificateFingerprint = 'A'.repeat(64);
  const vmSettings = {
    publicEnabled: true,
    tokenAccessEnabled: true,
    linkHash: firstHash,
    version: 'a'.repeat(64),
    remoteId: '23b3fea4-e315-4368-8091-b8b5a16b3726',
    name: 'VM A',
    confirmDestructive: true,
    allowlist: [],
  };

  function enableVmLink() {
    hostHelper.isClaimedHost.mockReturnValue(true);
    hostSnapshot = { revision: 'd'.repeat(64), lastConnection: null, settings: vmSettings };
    service.handleCloudConnected();
    return mockInstances[0];
  }

  function setPublicLink(linkId: string | null): void {
    operatorSettings = {
      ...operatorSettings,
      publicEnabled: linkId !== null,
      tokenAccessEnabled: linkId !== null,
      publicLinkId: linkId,
    };
  }

  function receive(ws: any, frame: object): void {
    ws._emit('message', Buffer.from(JSON.stringify(frame)));
  }

  function sent(ws: any): any[] {
    return ws.send.mock.calls.map(([payload]: [string]) => JSON.parse(payload));
  }

  function operatorLinkCommands(ws: any): any[] {
    return sent(ws).filter((frame) => frame.ctrl === 'operator_link_set');
  }

  function operatorLinkStatusQueries(ws: any): any[] {
    return sent(ws).filter((frame) => frame.ctrl === 'operator_link_status_query');
  }

  function recordVmStatus(
    remoteId: string,
    cloudInstanceId: string | null,
    version: string | null = null,
  ): void {
    if (cloudInstanceId === null) delete vmBindings[remoteId];
    else
      vmBindings[remoteId] = { cloudInstanceId, certificateFingerprint: vmCertificateFingerprint };
    operatorStatus.recordVmStatus(remoteId, {
      appliedRevision: null,
      version,
      cloudInstanceId,
      lastConnection: null,
    });
  }

  async function attest(ws: any): Promise<void> {
    receive(ws, {
      type: 'challenge',
      nonce: 'operator-test',
      ts: 'test-time',
      relayAuth: { v: 1 },
    });
    await flushMicrotasks();
  }

  async function readyForOperator(
    ws: any,
    accepted: boolean,
    acceptedVersion?: string | null,
    fallback = false,
  ): Promise<void> {
    const operatorLink = {
      v: 1,
      accepted: false,
      sealed: true,
      ...(fallback ? { fallback: true } : {}),
    };
    receive(ws, { type: 'ready', instanceId: 'inst-public', operatorLink });
    await flushMicrotasks();
    if (accepted && acceptedVersion) {
      const [initial] = operatorLinkCommands(ws);
      acknowledgeOperatorLink(ws, initial.id, acceptedVersion);
      await flushMicrotasks();
    }
  }

  function acknowledgeOperatorLink(
    ws: any,
    id: string,
    acceptedVersion: string | null,
    accepted = true,
  ) {
    receive(ws, {
      type: 'ctrl',
      v: 1,
      ctrl: 'operator_link_result',
      id,
      accepted,
      acceptedVersion,
    });
  }

  function reportOperatorLinkStop(ws: any) {
    receive(ws, { type: 'ctrl', v: 1, ctrl: 'operator_link_stopped', id: 'notice', stoppedAt });
  }

  // The socket boundary is where capability negotiation, reconnect and frame routing meet.
  describe('progress handshake', () => {
    const call = {
      type: 'operator_progress',
      v: 1,
      id: 'progress',
      clientIp: '192.0.2.1',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    };
    const ready = {
      type: 'ready',
      instanceId: 'c65e5fe4-a00d-403b-bdad-7a4ec8fe2cb9',
      operatorLink: { v: 1, sealed: true, accepted: false },
    };

    beforeEach(() => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        DEVCHAIN_OPERATOR_PROGRESS_ENABLED: 'false',
      });
      operatorSettings.publicEnabled = true;
    });

    it('reports negotiation changes in off-state Home config without a settings revision', async () => {
      operatorSettings.publicEnabled = false;
      (cloudSession.getStatus as jest.Mock).mockReturnValue({ connected: true });
      service.handleCloudConnected();
      const ws = mockInstances[0];
      await attest(ws);
      const publicVersion = operatorLink.read().version;
      const check = (publicProgressSupported: boolean | null) =>
        expect(operatorAccess.getConfig()).toMatchObject({
          publicStatus: 'off',
          publicEnableBlocker: null,
          publicVersion,
          publicProgressSupported,
        });
      check(null);
      const instanceId = 'c65e5fe4-a00d-403b-bdad-7a4ec8fe2cb9';
      receive(ws, { ...ready, instanceId, operatorProgress: { v: 2 } });
      await flushMicrotasks();
      check(true);
      expect(operatorAccess.getConfig().publicProgressReference).toBe('A559-0E73-ADB9-8711');
      ws._emit('close', 1012);
      check(null);
      service.handleCloudConnected();
      const next = mockInstances[1];
      await attest(next);
      receive(next, ready);
      await flushMicrotasks();
      check(false);
      expect(operatorAccess.getConfig().publicProgressReference).toBeUndefined();
      expect(updateOperatorSettings).not.toHaveBeenCalled();
    });

    it('does not count a late yes for a removal as the accepted progress of a VM', async () => {
      operatorSettings.publicAllowlist = ['192.0.2.1'];
      operatorSettings.approvedHelpers = [
        { kid: 'a'.repeat(32) } as OperatorMcpSettings['approvedHelpers'][number],
      ];
      service.handleCloudConnected();
      const ws = mockInstances[0];
      await attest(ws);
      receive(ws, { ...ready, operatorProgress: { v: 2 } });
      await flushMicrotasks();
      const accept = async (update: any) => {
        receive(ws, {
          type: 'ctrl',
          v: 1,
          ctrl: 'operator_link_result',
          id: update.id,
          accepted: true,
          acceptedVersion: update.version,
          progressReceipt: {
            revision: update.progressPolicy.revision,
            confirmedAt: new Date().toISOString(),
          },
        });
        await flushMicrotasks();
      };
      const change = (patch: Partial<OperatorMcpSettings>) => {
        operatorSettings = { ...operatorSettings, ...patch };
        service.handleOperatorPublicAccessChanged();
      };
      const [first] = operatorLinkCommands(ws);
      await accept(first);
      change({ publicAllowlist: ['192.0.2.1', '192.0.2.2'] });
      expect(operatorStatus.getAcceptedProgress()).toMatchObject({ onlyAdds: true });
      const [, wider] = operatorLinkCommands(ws);
      await accept(wider);

      change({ approvedHelpers: [] });
      const [, , removal] = operatorLinkCommands(ws);
      await jest.advanceTimersByTimeAsync(20_000);
      change({ publicAllowlist: ['192.0.2.1', '192.0.2.2', '192.0.2.3'] });
      expect(operatorLinkCommands(ws)).toHaveLength(4);
      await accept(removal);
      // The VMs still hold the state with the helper, so nothing may keep a push from them.
      expect(operatorStatus.getAcceptedProgress()).toMatchObject({
        policy: { revision: wider.progressPolicy.revision },
        onlyAdds: false,
      });
    });

    it('isolates typed Home reads from MCP and RPC and requires the accepted socket revision', async () => {
      service.handleCloudConnected();
      const ws = mockInstances[0];
      await attest(ws);
      receive(ws, { ...ready, operatorProgress: { v: 2 } });
      await flushMicrotasks();
      const [publish] = operatorLinkCommands(ws);
      const read = {
        type: 'operator_progress_read',
        v: 2,
        id: '62fb75ee-d98f-47b6-a973-e763871f5708',
        op: 'home-page',
        homeInstanceId: ready.instanceId,
        baseVersion: publish.version,
        revision: publish.progressPolicy.revision,
        expiresAt: Date.now() + 10000,
        clientIp: '192.0.2.1',
        limit: 1,
        offset: 0,
      };
      const readResult = async (extra: object = {}) => {
        receive(ws, { ...read, ...extra });
        await flushMicrotasks();
        return sent(ws)
          .filter((frame) => frame.id === read.id)
          .at(-1)?.result;
      };
      expect(await readResult()).toEqual({ op: 'error', code: 'stale' });
      receive(ws, {
        type: 'ctrl',
        v: 1,
        ctrl: 'operator_link_result',
        id: publish.id,
        accepted: true,
        acceptedVersion: publish.version,
        progressReceipt: { revision: read.revision, confirmedAt: new Date().toISOString() },
      });
      await flushMicrotasks();
      expect(await readResult()).toEqual({
        op: 'home-page',
        asOf: expect.any(String),
        roster: 'd'.repeat(64),
        total: 0,
        items: [],
      });
      expect(await readResult({ clientIp: '198.51.100.1' })).toEqual({
        op: 'error',
        code: 'forbidden',
      });
      expect(await readResult({ revision: '0'.repeat(64) })).toEqual({
        op: 'error',
        code: 'stale',
      });
      expect(await readResult({ expiresAt: Date.now() })).toEqual({ op: 'error', code: 'expired' });

      // A change that waits for its proof stops nothing, but an address that was away waits too.
      const allow = (publicAllowlist: string[]) => {
        operatorSettings = { ...operatorSettings, publicAllowlist };
        service.handleOperatorSettingsChanged();
        return readResult();
      };
      const known = operatorSettings.publicAllowlist;
      expect(await allow([...known, '192.0.2.77'])).toMatchObject({ op: 'home-page' });
      expect(await allow(['192.0.2.77'])).toEqual({ op: 'error', code: 'forbidden' });
      expect(await allow(known)).toEqual({ op: 'error', code: 'stale' });
      const before = ws.send.mock.calls.length;
      await readResult({ method: 'chat.getPendingMessages', jsonrpc: '2.0' });
      await readResult({ v: 1 });
      expect(ws.send).toHaveBeenCalledTimes(before);
      expect(operator.handle).not.toHaveBeenCalled();
      expect(rpcCrypto.handle).not.toHaveBeenCalled();
      service.handleCloudDisconnected();
      await readResult();
      expect(ws.send).toHaveBeenCalledTimes(before);
    });

    it('refuses the retired MCP relay even on a negotiated progress socket', async () => {
      service.handleCloudConnected();
      const ws = mockInstances[0];
      await attest(ws);
      expect(sent(ws)).toContainEqual(expect.objectContaining({ operatorProgress: { v: 2 } }));
      receive(ws, { ...ready, operatorProgress: { v: 2 } });
      await flushMicrotasks();
      const [publish] = operatorLinkCommands(ws);
      expect(publish).toMatchObject({ publicEnabled: true, linkHash: null, tokenSha256: null });
      receive(ws, {
        type: 'ctrl',
        v: 1,
        ctrl: 'operator_link_result',
        id: publish.id,
        accepted: true,
        acceptedVersion: publish.version,
        progressReceipt: {
          revision: publish.progressPolicy.revision,
          confirmedAt: new Date().toISOString(),
        },
      });
      await flushMicrotasks();
      expect(operatorStatus.read(true).publicProgressSupported).toBe(true);
      receive(ws, call);
      await flushMicrotasks();
      expect(sent(ws)).toContainEqual(expect.objectContaining({ id: call.id, status: 404 }));
      reportOperatorLinkStop(ws);
      receive(ws, { ...call, id: 'stopped' });
      await flushMicrotasks();
      expect(sent(ws)).toContainEqual(expect.objectContaining({ id: 'stopped', status: 404 }));

      service.handleCloudDisconnected();
      service.handleCloudConnected();
      const next = mockInstances[1];
      operatorSettings.publicEnabled = true;
      await attest(next);
      await readyForOperator(next, true, operatorLink.read().version);
      receive(next, call);
      await flushMicrotasks();
      expect(sent(next)).toContainEqual(expect.objectContaining({ id: call.id, status: 404 }));
      expect(operatorStatus.read(true).publicProgressSupported).toBe(false);
      expect(operator.handle).not.toHaveBeenCalled();
    });

    it('replaces only the assignment revision on binding changes and requires a matching receipt', async () => {
      const remoteId = vmSettings.remoteId;
      const projectId = '8814b720-db46-4fd0-b612-d4d196ead49c';
      remotes = [{ id: remoteId, name: 'VM' }];
      recordVmStatus(remoteId, 'cdce4cf4-a309-461d-9c6e-504b502ce960');
      service.handleCloudConnected();
      const ws = mockInstances[0];
      await attest(ws);
      receive(ws, { ...ready, operatorProgress: { v: 2 } });
      await flushMicrotasks();
      const [first] = operatorLinkCommands(ws);
      const ack = (id: string, revision: string) =>
        receive(ws, {
          type: 'ctrl',
          v: 1,
          ctrl: 'operator_link_result',
          id,
          accepted: true,
          acceptedVersion: first.version,
          progressReceipt: { revision, confirmedAt: new Date().toISOString() },
        });
      assignments.push({ remoteId, projectId });
      ack(first.id, first.progressPolicy.revision);
      await flushMicrotasks();
      expect(operatorStatus.getAcceptedProgress()?.policy).toEqual(first.progressPolicy);
      expect(operatorStatus.read(true).publicProgressPublishState).toBe('pending');
      const [, second] = operatorLinkCommands(ws);
      expect(second.version).toBe(first.version);
      expect(second.progressPolicy.assignments[0].projectIds).toEqual([projectId]);
      ack(second.id, first.progressPolicy.revision);
      await flushMicrotasks();
      expect(operatorStatus.getAcceptedProgress()).toBeUndefined();
      service.reconcileOperatorLink();
      const third = operatorLinkCommands(ws).at(-1);
      ack(third.id, third.progressPolicy.revision);
      await flushMicrotasks();
      expect(operatorStatus.getAcceptedProgress()?.policy).toEqual(second.progressPolicy);
      assignments = [];
      service.reconcileOperatorLink();
      expect(operatorStatus.getAcceptedProgress()?.policy).toEqual(second.progressPolicy);
      expect(operatorStatus.read(true).publicProgressPublishState).toBe('pending');
      expect(operatorLinkCommands(ws).at(-1).progressPolicy.assignments[0].projectIds).toEqual([]);
    });

    it('reannounces the VM proof without Home acceptance or project IDs and drops it on reset', async () => {
      const ws = enableVmLink();
      const instanceId = 'c65e5fe4-a00d-403b-bdad-7a4ec8fe2cb9';
      (cloudSession.getStatus as jest.Mock).mockReturnValue({ connected: true });
      keypair.getInstanceId = () => instanceId;
      const settings = { ...vmSettings, tokenAccessEnabled: false, linkHash: null };
      const revision = operatorPublicSettingsRevision(settings);
      hostSnapshot = { revision, settings, lastConnection: null };
      const policy = {
        homeInstanceId: '02420cea-65a2-4451-b4d8-6c3750976229',
        baseVersion: settings.version,
        revision: 'b'.repeat(64),
        allowlist: settings.allowlist,
      };
      const assignment = {
        instanceId,
        remoteId: settings.remoteId,
        projectIds: ['ee7b316a-251a-4da2-93af-b33766478858'],
      };
      const proof = operatorProgressProof(policy, assignment);
      vmProgress = {
        ...proof,
        ...assignment,
        baseRevision: revision,
        baseVersion: settings.version,
        confirmedAt: new Date().toISOString(),
      };
      await attest(ws);
      expect(sent(ws)).toContainEqual(
        expect.objectContaining({ role: 'host', operatorProgress: { v: 2 } }),
      );
      receive(ws, {
        ...ready,
        instanceId,
        operatorLink: { ...ready.operatorLink, fallback: true },
        operatorProgress: { v: 2 },
      });
      await flushMicrotasks();
      const [publish] = operatorLinkCommands(ws);
      expect(publish.progressProof).toEqual(proof);
      expect(JSON.stringify(publish)).not.toContain(assignment.projectIds[0]);
      acknowledgeOperatorLink(ws, publish.id, null, true);
      await flushMicrotasks();
      expect(operatorStatus.isVersionAccepted(settings.version)).toBe(false);
      expect(operatorStatus.getAcceptedProgress()).toBeUndefined();
      jest.spyOn(operatorAccess, 'isClaimed').mockReturnValue(true);
      const read = {
        ...proof,
        ...assignment,
        type: 'operator_progress_read',
        op: 'vm-counts',
        id: 'ab54b987-6248-4c36-a096-6156bd927155',
        clientIp: '192.0.2.1',
        expiresAt: Date.now() + 5000,
        baseVersion: settings.version,
      };
      receive(ws, read);
      await flushMicrotasks();
      expect(sent(ws).at(-1)).toEqual({
        type: 'operator_progress_answer',
        v: 2,
        id: read.id,
        result: {
          op: 'vm-counts',
          asOf: expect.any(String),
          items: [{ projectId: assignment.projectIds[0], waitingQuestions: 0 }],
        },
      });
      vmProgress = null;
      receive(ws, read);
      await flushMicrotasks();
      expect(sent(ws).at(-1).result).toEqual({ op: 'error', code: 'stale' });
      expect(operator.handle).not.toHaveBeenCalled();
      expect(rpcCrypto.handle).not.toHaveBeenCalled();
      service.handleOperatorPublicAccessChanged();
      expect(operatorLinkCommands(ws)).toHaveLength(2);
      expect(operatorLinkCommands(ws)[1]).not.toHaveProperty('progressProof');
    });

    it.each(['absent', 'claimed', 'proof only'])(
      'refuses Home MCP forwarding for %s',
      async (reason) => {
        if (reason === 'claimed') hostHelper.isClaimedHost.mockReturnValue(true);
        service.handleCloudConnected();
        const ws = mockInstances[0];
        await attest(ws);
        const hello = sent(ws).find((frame) => frame.type === 'attest');
        expect(hello.operatorProgress).toEqual({ v: 2 });
        receive(ws, {
          ...ready,
          operatorProgress: reason === 'absent' ? undefined : { v: reason === 'claimed' ? 2 : 1 },
        });
        await flushMicrotasks();
        const [publish] = operatorLinkCommands(ws);
        if (publish) acknowledgeOperatorLink(ws, publish.id, publish.version);
        receive(ws, call);
        receive(ws, {
          ...call,
          jsonrpc: '2.0',
          method: 'chat.getPendingMessages',
          tokenChecked: true,
        });
        await flushMicrotasks();
        expect(sent(ws)).toContainEqual(expect.objectContaining({ id: call.id, status: 404 }));
        expect(operator.handle).not.toHaveBeenCalled();
        expect(rpcCrypto.handle).not.toHaveBeenCalled();
      },
    );
  });

  // The fake socket lets a stop arrive while the home settings write is still pending.
  it('applies the ready stop before the first publication and suppresses acceptance', async () => {
    const accepted = jest.fn();
    events.on(OPERATOR_LINK_ACCEPTED_EVENT, accepted);
    const update = updateOperatorSettings.getMockImplementation()!;
    let finishWrite!: () => void;
    const write = new Promise<void>((resolve) => (finishWrite = resolve));
    updateOperatorSettings.mockImplementationOnce(async (mutate) => {
      await write;
      return update(mutate);
    });
    setPublicLink(firstLink);
    service.handleCloudConnected();
    const ws = mockInstances[0];
    await attest(ws);
    setPublicLink(nextLink);
    receive(ws, {
      type: 'ready',
      instanceId: 'inst-public',
      operatorLink: {
        v: 1,
        accepted: false,
        acceptedVersion: null,
        stoppedAt,
        fallback: true,
        sealed: true,
      },
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(service.canPush()).toBe(false);
    expect(operatorLinkCommands(ws)).toEqual([]);

    finishWrite();
    await jest.advanceTimersByTimeAsync(0);
    expect(service.canPush()).toBe(true);
    expect(operatorAccess.getConfig()).toMatchObject({
      publicEnabled: false,
      publicStoppedAt: stoppedAt,
      hasPublicLink: false,
      publicStatus: 'off',
    });
    expect(operatorLinkCommands(ws)).toEqual([expect.objectContaining({ linkHash: null })]);
    expect(accepted).not.toHaveBeenCalled();
  });

  // Deliver both control frame types through the socket that owns publication and eligibility.
  it.each(['operator_link_result', 'operator_link_stopped'])(
    'switches off and drops acceptance after %s',
    async (ctrl) => {
      (cloudSession.getStatus as jest.Mock).mockReturnValue({ connected: true });
      const accepted = jest.fn();
      events.on(OPERATOR_LINK_ACCEPTED_EVENT, accepted);
      setPublicLink(firstLink);
      service.handleCloudConnected();
      const ws = mockInstances[0];
      await attest(ws);
      const version = operatorLink.read().version;
      await readyForOperator(ws, true, version, true);
      expect(operatorStatus.isVersionAccepted(version)).toBe(true);
      accepted.mockClear();

      if (ctrl === 'operator_link_result') {
        operatorSettings.confirmDestructive = false;
        service.handleOperatorPublicAccessChanged();
        const [, pending] = operatorLinkCommands(ws);
        receive(ws, {
          type: 'ctrl',
          v: 1,
          ctrl,
          id: pending.id,
          accepted: false,
          acceptedVersion: null,
          stoppedAt,
        });
      } else {
        reportOperatorLinkStop(ws);
      }
      await jest.advanceTimersByTimeAsync(0);
      expect(operatorAccess.getConfig()).toMatchObject({
        publicEnabled: false,
        publicStoppedAt: stoppedAt,
        hasPublicLink: false,
        publicStatus: 'off',
      });
      expect(operatorStatus.isVersionAccepted(version)).toBe(false);
      const commands = operatorLinkCommands(ws);
      expect(commands.at(-1)).toMatchObject({ linkHash: null });
      acknowledgeOperatorLink(ws, commands.at(-1).id, null, false);
      reportOperatorLinkStop(ws);
      await jest.advanceTimersByTimeAsync(0);
      expect(operatorLinkCommands(ws)).toEqual(commands);
      expect(accepted).not.toHaveBeenCalled();
    },
  );

  // Exercise the claimed VM's frame handling while its own link remains advertised.
  it('ignores a stop notification on a claimed host', async () => {
    const ws = enableVmLink();
    await attest(ws);
    await readyForOperator(ws, false, null, true);
    const [announce] = operatorLinkCommands(ws);
    acknowledgeOperatorLink(ws, announce.id, null);
    reportOperatorLinkStop(ws);
    await jest.advanceTimersByTimeAsync(0);

    expect(operatorAccess.getConfig().publicStoppedAt).toBeNull();
    expect(operatorLinkCommands(ws)).toEqual([announce]);
    expect(ws.close).not.toHaveBeenCalled();
  });

  // The replacement socket must advertise capability before receiving the saved resume.
  it('publishes the saved resume after reconnect and clears it on acceptance', async () => {
    (cloudSession.getStatus as jest.Mock).mockReturnValue({ connected: true });
    setPublicLink(firstLink);
    service.handleCloudConnected();
    const ws = mockInstances[0];
    await attest(ws);
    await readyForOperator(ws, true, operatorLink.read().version, true);
    reportOperatorLinkStop(ws);
    await jest.advanceTimersByTimeAsync(0);
    expect(operatorLinkCommands(ws).at(-1)).toMatchObject({ publicEnabled: false });
    ws._emit('close', 1012);

    await operatorAccess.updateConfig({ publicEnabled: true });
    const resumed = operatorLink.read();
    jest.advanceTimersByTime(2_000);
    const replacement = mockInstances[1];
    await attest(replacement);
    expect(operatorLinkCommands(replacement)).toEqual([]);
    receive(replacement, {
      type: 'ready',
      instanceId: 'inst-public',
      operatorLink: {
        v: 1,
        accepted: false,
        acceptedVersion: null,
        stoppedAt,
        fallback: true,
        sealed: true,
      },
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(operatorStatus.isVersionAccepted(resumed.version)).toBe(false);
    const [publish] = operatorLinkCommands(replacement);
    expect(publish).toMatchObject({
      publicEnabled: true,
      linkHash: null,
      tokenSha256: null,
      resume: stoppedAt,
    });
    acknowledgeOperatorLink(replacement, publish.id, resumed.version);

    await jest.advanceTimersByTimeAsync(0);
    expect(operatorAccess.getConfig()).toMatchObject({
      publicStoppedAt: null,
      publicStatus: 'active',
    });
    expect(operatorLink.read().publicResumeOf).toBeNull();
    expect(operatorLinkCommands(replacement)).toEqual([publish]);
  });

  it('attests the claimed VM without sending operator link settings', async () => {
    const ws = enableVmLink();
    await attest(ws);
    const handshake = sent(ws).find((frame) => frame.type === 'attest');
    expect(handshake).toMatchObject({ role: 'host' });
    expect(handshake).not.toHaveProperty('operatorLink');
    expect(operatorLinkCommands(ws)).toEqual([]);
  });

  async function readyForVmOperator(ws: any): Promise<void> {
    receive(ws, {
      type: 'ready',
      instanceId: 'vm',
      operatorLink: { v: 1, accepted: true, fallback: true, sealed: true },
    });
    await flushMicrotasks();
  }

  it('announces the VM hash and version once after fallback-ready and handles settings updates', async () => {
    const ws = enableVmLink();
    await attest(ws);
    await readyForVmOperator(ws);
    service.reconcileOperatorLink();
    const { linkHash, version } = vmSettings;
    expect(operatorLinkCommands(ws)).toEqual([
      {
        type: 'ctrl',
        v: 1,
        ctrl: 'operator_link_set',
        id: expect.any(String),
        publicEnabled: true,
        linkHash,
        tokenSha256: null,
        version,
        helperKids: [],
      },
    ]);
    const [initial] = operatorLinkCommands(ws);
    expect(initial).toEqual(expect.objectContaining({ linkHash: vmSettings.linkHash }));
    acknowledgeOperatorLink(ws, initial.id, null);

    const updatedVersion = 'b'.repeat(64);
    hostSnapshot = {
      revision: 'e'.repeat(64),
      lastConnection: null,
      settings: { ...vmSettings, version: updatedVersion, name: 'Renamed VM' },
    };
    service.handleOperatorPublicAccessChanged();
    const [, setLink] = operatorLinkCommands(ws);
    expect(setLink).toEqual({
      type: 'ctrl',
      v: 1,
      ctrl: 'operator_link_set',
      id: expect.any(String),
      publicEnabled: true,
      linkHash,
      tokenSha256: null,
      version: updatedVersion,
      helperKids: [],
    });
    acknowledgeOperatorLink(ws, setLink.id, null);

    hostSnapshot = {
      revision: 'c'.repeat(64),
      lastConnection: null,
      settings: { ...vmSettings, tokenAccessEnabled: false },
    };
    service.handleOperatorPublicAccessChanged();
    const tokenOff = operatorLinkCommands(ws).at(-1);
    expect(tokenOff).toMatchObject({
      publicEnabled: true,
      linkHash: null,
      tokenSha256: null,
      version,
    });
    acknowledgeOperatorLink(ws, tokenOff.id, null);

    hostSnapshot = {
      revision: 'f'.repeat(64),
      lastConnection: null,
      settings: { ...vmSettings, publicEnabled: false },
    };
    service.handleOperatorPublicAccessChanged();
    const clearLink = operatorLinkCommands(ws).at(-1);
    expect(clearLink).toEqual({
      type: 'ctrl',
      v: 1,
      ctrl: 'operator_link_set',
      id: expect.any(String),
      publicEnabled: false,
      linkHash: null,
      tokenSha256: null,
      helperKids: [],
    });
    acknowledgeOperatorLink(ws, clearLink.id, null, false);
    expect(ws.close).not.toHaveBeenCalled();
  });

  it('closes once after a rejected VM announce and waits for the replacement socket ready', async () => {
    const ws = enableVmLink();
    await attest(ws);
    await readyForVmOperator(ws);
    const [initial] = operatorLinkCommands(ws);
    acknowledgeOperatorLink(ws, initial.id, null);
    const version = 'b'.repeat(64);
    hostSnapshot = {
      revision: 'e'.repeat(64),
      lastConnection: null,
      settings: { ...vmSettings, version },
    };
    service.handleOperatorPublicAccessChanged();
    const [, setLink] = operatorLinkCommands(ws);
    acknowledgeOperatorLink(ws, setLink.id, null, false);
    acknowledgeOperatorLink(ws, setLink.id, null, false);
    jest.advanceTimersByTime(5_001);
    expect(ws.close).toHaveBeenCalledWith(1012, 'operator_link_reconcile_failed');
    expect(ws.close).toHaveBeenCalledTimes(1);

    ws._emit('close', 1012);
    jest.advanceTimersByTime(2_000);
    const replacement = mockInstances[1];
    await attest(replacement);
    expect(sent(replacement)).toContainEqual(
      expect.objectContaining({
        type: 'attest',
      }),
    );
    service.handleOperatorPublicAccessChanged();
    await readyForVmOperator(ws);
    expect(operatorLinkCommands(replacement)).toEqual([]);
    await readyForVmOperator(replacement);
    expect(operatorLinkCommands(replacement)).toEqual([
      expect.objectContaining({ linkHash: vmSettings.linkHash, version }),
    ]);
  });

  it.each([
    ['no operator support', {}],
    ['Phase 1', { operatorLink: { v: 1, accepted: true } }],
    [
      'version acknowledgment only',
      { operatorLink: { v: 1, accepted: true, acceptedVersion: null } },
    ],
    [
      'fallback without the sealed capability',
      { operatorLink: { v: 1, accepted: true, fallback: true } },
    ],
  ])(
    'keeps the VM tunnel open without updates or operator dispatch on a bridge with %s',
    async (_bridge, readyFields) => {
      const ws = enableVmLink();
      await attest(ws);
      receive(ws, { type: 'ready', instanceId: 'vm', ...readyFields });
      await flushMicrotasks();
      hostSnapshot = {
        revision: 'e'.repeat(64),
        lastConnection: null,
        settings: { ...vmSettings, version: 'b'.repeat(64) },
      };
      service.handleOperatorPublicAccessChanged();
      const call = {
        type: 'operator',
        v: 1,
        id: 'public-call',
        linkHash: firstHash,
        clientIp: null,
        headers: {},
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      };
      operator.handle.mockResolvedValue({
        type: 'operator',
        v: 1,
        id: call.id,
        status: 200,
        headers: {},
        body: null,
      });
      receive(ws, call);
      receive(ws, {
        ...call,
        id: 'fallback-call',
        fallback: { version: vmSettings.version, tokenChecked: true, peers: [] },
      });
      await flushMicrotasks();
      jest.advanceTimersByTime(5_001);
      expect(operatorLinkCommands(ws)).toEqual([]);
      expect(operator.handle).not.toHaveBeenCalled();
      expect(sent(ws).filter((frame) => frame.type === 'operator')).toEqual(
        ['public-call', 'fallback-call'].map((id) => ({
          type: 'operator',
          v: 1,
          id,
          status: 404,
          headers: {},
          body: null,
        })),
      );
      expect(service.canPush()).toBe(true);
      expect(ws.close).not.toHaveBeenCalled();
    },
  );

  it('keeps answering mobile RPC after an acknowledgment that only confirms storage', async () => {
    const ws = enableVmLink();
    await attest(ws);
    await readyForVmOperator(ws);
    const [announce] = operatorLinkCommands(ws);
    expect(announce).toEqual(expect.objectContaining({ linkHash: vmSettings.linkHash }));
    receive(ws, {
      type: 'ctrl',
      v: 1,
      ctrl: 'operator_link_result',
      id: announce.id,
      accepted: true,
    });
    receive(ws, { jsonrpc: '2.0', id: 'r1', method: 'chat.getPendingMessages', params: {} });
    await flushMicrotasks();
    jest.advanceTimersByTime(5_001);
    expect(sent(ws)).toContainEqual({ jsonrpc: '2.0', id: 'r1', result: {} });
    expect(operatorLinkCommands(ws)).toHaveLength(1);
    expect(service.canPush()).toBe(true);
    expect(ws.close).not.toHaveBeenCalled();
  });

  it.each([
    ['no fallback', {}, 404],
    [
      'unverified fallback',
      { fallback: { version: vmSettings.version, tokenChecked: false, peers: [] } },
      404,
    ],
    [
      'verified fallback',
      { fallback: { version: vmSettings.version, tokenChecked: true, peers: [] } },
      200,
    ],
  ])(
    'answers a VM call with %s and status %i after fallback-ready',
    async (_label, fields, status) => {
      const ws = enableVmLink();
      await attest(ws);
      await readyForVmOperator(ws);
      const call = {
        type: 'operator',
        v: 1,
        id: 'vm-call',
        linkHash: firstHash,
        clientIp: null,
        headers: {},
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        ...fields,
      };
      operator.handle.mockResolvedValue({
        type: 'operator',
        v: 1,
        id: call.id,
        status: 200,
        headers: {},
        body: null,
      });
      receive(ws, call);
      await flushMicrotasks();
      expect(operator.handle.mock.calls).toEqual(
        status === 200 ? [[call, expect.any(Function), expect.any(Function)]] : [],
      );
      expect(sent(ws)).toContainEqual({
        type: 'operator',
        v: 1,
        id: call.id,
        status,
        headers: {},
        body: null,
      });
    },
  );

  it('publishes each canonical settings or membership change once', async () => {
    (cloudSession.getStatus as jest.Mock).mockReturnValue({ connected: true });
    setPublicLink(firstLink);
    remotes = [{ id: 'remote-b', name: 'VM B' }];
    service.handleCloudConnected();
    const ws = mockInstances[0];
    await attest(ws);
    let accepted = operatorLink.read().version;
    await readyForOperator(ws, true, accepted, true);

    const mutations = [
      () => setPublicLink(nextLink),
      () => {
        operatorSettings.tokenSha256 = 'f'.repeat(64);
      },
      () => {
        operatorSettings.publicAllowlist.push('192.0.2.3');
      },
      () => {
        operatorSettings.confirmDestructive = false;
      },
      () => {
        operatorSettings.tokenAccessEnabled = false;
      },
      () => recordVmStatus('remote-b', firstVmInstance),
      () => recordVmStatus('remote-b', secondVmInstance),
      () => recordVmStatus('remote-b', null),
    ];
    for (const [index, mutate] of mutations.entries()) {
      mutate();
      service.handleOperatorPublicAccessChanged();
      service.reconcileOperatorLink();
      const { version, linkHash, tokenSha256 } = operatorLink.read();
      expect(version).not.toBe(accepted);
      const commands = operatorLinkCommands(ws);
      expect(commands).toHaveLength(index + 2);
      expect(commands[index + 1]).toMatchObject({ version, linkHash, tokenSha256 });
      expect(operatorStatus.read(true).publicPublishState).toBe('pending');
      acknowledgeOperatorLink(ws, commands[index + 1].id, version);
      expect(operatorStatus.read(true)).toMatchObject({
        publicFallbackSupported: true,
        publicPublishState: 'accepted',
        publicVersion: version,
      });
      accepted = version;
    }

    operatorSettings.publicAllowlist.reverse();
    operatorSettings.publicLastConnection = { at: '2026-01-01T10:00:00Z', ip: '192.0.2.1' };
    expect(operatorLink.read().version).toBe(accepted);
    service.handleOperatorPublicAccessChanged();
    service.reconcileOperatorLink();
    expect(operatorLinkCommands(ws)).toHaveLength(mutations.length + 1);
    expect(
      operatorLinkCommands(ws)
        .slice(-3)
        .map(({ members }) => members),
    ).toEqual([
      [{ remoteId: 'remote-b', name: 'VM B', instanceId: firstVmInstance }],
      [{ remoteId: 'remote-b', name: 'VM B', instanceId: secondVmInstance }],
      [],
    ]);

    recordVmStatus('remote-b', firstVmInstance);
    operatorSettings.publicEnabled = false;
    expect(operatorLink.read().members).toHaveLength(1);
    expect(operatorLink.read().version).not.toBe(accepted);
    service.handleOperatorPublicAccessChanged();
    const commands = operatorLinkCommands(ws);
    expect(commands).toHaveLength(mutations.length + 2);
    expect(commands.at(-1)).toEqual({
      type: 'ctrl',
      v: 1,
      ctrl: 'operator_link_set',
      id: expect.any(String),
      publicEnabled: false,
      linkHash: null,
      tokenSha256: null,
    });
  });

  it('publishes unique reported VM bindings in remote ID order', async () => {
    setPublicLink(firstLink);
    remotes = [
      { id: 'remote-b', name: 'VM B' },
      { id: 'remote-d', name: 'VM D' },
      { id: 'remote-a', name: 'VM A' },
      { id: 'remote-c', name: 'VM C' },
      { id: 'remote-offline', name: 'VM offline' },
    ];
    recordVmStatus('remote-a', firstVmInstance);
    recordVmStatus('remote-b', secondVmInstance);
    recordVmStatus('remote-c', vmSettings.remoteId);
    recordVmStatus('remote-d', vmSettings.remoteId);
    service.handleCloudConnected();
    const ws = mockInstances[0];
    await attest(ws);

    await readyForOperator(ws, false);
    expect(operatorLinkCommands(ws)[0].members).toEqual([
      { remoteId: 'remote-a', name: 'VM A', instanceId: firstVmInstance },
      { remoteId: 'remote-b', name: 'VM B', instanceId: secondVmInstance },
    ]);
  });

  it('reports the bridge eligibility in config and clears it when a poll query times out', async () => {
    (cloudSession.getStatus as jest.Mock).mockReturnValue({ connected: true });
    setPublicLink(firstLink);
    remotes = [
      { id: 'remote-a', name: 'VM A' },
      { id: 'remote-b', name: 'VM B' },
    ];
    recordVmStatus('remote-a', firstVmInstance);
    recordVmStatus('remote-b', secondVmInstance);
    const version = operatorLink.read().version;
    recordVmStatus('remote-a', firstVmInstance, version);
    recordVmStatus('remote-b', secondVmInstance, version);
    const access = new OperatorMcpAccessService(
      { getOperatorMcpSettings: () => operatorSettings } as SettingsService,
      operatorStatus,
    );
    service.handleCloudConnected();
    const ws = mockInstances[0];
    await attest(ws);
    await readyForOperator(ws, true, version, true);
    expect(operatorLinkStatusQueries(ws)).toHaveLength(1);
    const [query] = operatorLinkStatusQueries(ws);
    receive(ws, {
      type: 'ctrl',
      v: 1,
      ctrl: 'operator_link_status_result',
      id: query.id,
      members: [
        { remoteId: 'remote-b', eligible: false },
        { remoteId: 'remote-a', eligible: true },
      ],
    });
    expect(access.getConfig().publicVmStatuses).toEqual([
      {
        remoteId: 'remote-a',
        appliedRevision: null,
        version,
        bound: true,
        eligible: true,
        lastConnection: null,
      },
      {
        remoteId: 'remote-b',
        appliedRevision: null,
        version,
        bound: true,
        eligible: false,
        lastConnection: null,
      },
    ]);

    service.reconcileOperatorLink();
    expect(operatorLinkStatusQueries(ws)).toHaveLength(2);
    jest.advanceTimersByTime(5_001);
    expect(access.getConfig().publicVmStatuses.map(({ eligible }) => eligible)).toEqual([
      null,
      null,
    ]);
    expect(ws.close).not.toHaveBeenCalled();
  });

  it('queries again after a binding update and ignores the earlier publication reply', async () => {
    (cloudSession.getStatus as jest.Mock).mockReturnValue({ connected: true });
    setPublicLink(firstLink);
    remotes = [{ id: 'remote-b', name: 'VM B' }];
    recordVmStatus('remote-b', firstVmInstance);
    service.handleCloudConnected();
    const ws = mockInstances[0];
    await attest(ws);
    await readyForOperator(ws, true, operatorLink.read().version, true);
    const [firstQuery] = operatorLinkStatusQueries(ws);

    recordVmStatus('remote-b', secondVmInstance);
    service.reconcileOperatorLink();
    const [, changed] = operatorLinkCommands(ws);
    acknowledgeOperatorLink(ws, changed.id, changed.version);
    const [, newQuery] = operatorLinkStatusQueries(ws);

    const reply = (id: string, eligible: boolean) =>
      receive(ws, {
        type: 'ctrl',
        v: 1,
        ctrl: 'operator_link_status_result',
        id,
        members: [{ remoteId: 'remote-b', eligible }],
      });
    reply(firstQuery.id, true);
    expect(operatorStatus.read(true).publicVmStatuses[0].eligible).toBeNull();
    reply(newQuery.id, false);
    expect(operatorStatus.read(true).publicVmStatuses[0].eligible).toBe(false);
  });

  it('does not query member eligibility without the ready fallback capability', async () => {
    setPublicLink(firstLink);
    service.handleCloudConnected();
    const ws = mockInstances[0];
    await attest(ws);
    await readyForOperator(ws, true, operatorLink.read().version);
    service.reconcileOperatorLink();
    expect(operatorLinkStatusQueries(ws)).toEqual([]);
  });

  it('publishes the Home bindings when ready advertises fallback without an accepted version', async () => {
    setPublicLink(firstLink);
    remotes = [{ id: 'remote-a', name: 'VM A' }];
    recordVmStatus('remote-a', firstVmInstance);
    service.handleCloudConnected();
    const ws = mockInstances[0];
    await attest(ws);
    await readyForOperator(ws, true, undefined, true);

    expect(operatorLinkCommands(ws)).toEqual([
      expect.objectContaining({
        version: operatorLink.read().version,
        members: [{ remoteId: 'remote-a', name: 'VM A', instanceId: firstVmInstance }],
      }),
    ]);
  });

  it('retries a rejected version on the next health poll and gates acceptance to the current socket', async () => {
    const push = jest.fn();
    events.on(OPERATOR_LINK_ACCEPTED_EVENT, push);
    (cloudSession.getStatus as jest.Mock).mockReturnValue({ connected: true });
    setPublicLink(firstLink);
    service.handleCloudConnected();
    const ws = mockInstances[0];
    await attest(ws);
    const former = operatorLink.read().version;
    await readyForOperator(ws, true, former);
    expect(push).toHaveBeenCalledTimes(1);

    operatorSettings.confirmDestructive = false;
    const current = operatorLink.read().version;
    service.handleOperatorPublicAccessChanged();
    const [, rejected] = operatorLinkCommands(ws);
    acknowledgeOperatorLink(ws, rejected.id, former, false);
    expect(operatorLinkCommands(ws)).toHaveLength(2);
    expect(operatorStatus.isVersionAccepted(current)).toBe(false);
    expect(push).toHaveBeenCalledTimes(1);

    service.reconcileOperatorLink();
    const [, , retry] = operatorLinkCommands(ws);
    expect(retry).toMatchObject({ version: current });
    ws._emit('close', 1012);
    jest.advanceTimersByTime(2_000);
    const replacement = mockInstances[1];
    await attest(replacement);
    expect(sent(replacement).find((frame) => frame.type === 'attest')).not.toHaveProperty(
      'operatorLink',
    );
    acknowledgeOperatorLink(ws, retry.id, current);
    expect(operatorStatus.isVersionAccepted(current)).toBe(false);
    expect(push).toHaveBeenCalledTimes(1);
    await readyForOperator(replacement, true, current);
    expect(operatorStatus.isVersionAccepted(current)).toBe(true);
    expect(push).toHaveBeenCalledTimes(2);
  });

  it('requires a new acknowledgment when settings revert during an in-flight publish', async () => {
    (cloudSession.getStatus as jest.Mock).mockReturnValue({ connected: true });
    setPublicLink(firstLink);
    service.handleCloudConnected();
    const ws = mockInstances[0];
    await attest(ws);
    const original = operatorLink.read().version;
    await readyForOperator(ws, true, original);

    operatorSettings.confirmDestructive = false;
    const changed = operatorLink.read().version;
    service.handleOperatorPublicAccessChanged();
    const [, first] = operatorLinkCommands(ws);
    operatorSettings.confirmDestructive = true;
    service.handleOperatorPublicAccessChanged();
    expect(operatorStatus.isVersionAccepted(original)).toBe(false);
    expect(operatorLinkCommands(ws)).toHaveLength(2);

    acknowledgeOperatorLink(ws, first.id, changed);
    const [, , reverted] = operatorLinkCommands(ws);
    const { version } = operatorLink.read();
    expect(reverted).toMatchObject({ version });
    // The bridge accepted "changed", and this PC took a right of it away.
    expect([original, changed]).not.toContain(version);
    expect(operatorStatus.isVersionAccepted(version)).toBe(false);
    acknowledgeOperatorLink(ws, reverted.id, version);
    expect(operatorStatus.isVersionAccepted(version)).toBe(true);
  });

  it.each([
    { v: 1, accepted: true },
    { v: 1, accepted: false, acceptedVersion: null, fallback: true },
  ])(
    'does not publish Home settings to a bridge without the sealed capability (%j)',
    async (operatorLink) => {
      (cloudSession.getStatus as jest.Mock).mockReturnValue({ connected: true });
      setPublicLink(firstLink);
      service.handleCloudConnected();
      const ws = mockInstances[0];
      await attest(ws);
      expect(sent(ws).find((frame) => frame.type === 'attest')).not.toHaveProperty('operatorLink');
      receive(ws, { type: 'ready', instanceId: 'inst-public', operatorLink });
      await flushMicrotasks();
      service.reconcileOperatorLink();
      jest.advanceTimersByTime(5_001);
      expect(operatorLinkCommands(ws)).toEqual([]);
      expect(operatorStatus.read(true).publicStatus).toBe('unsupported');
      expect(operatorStatus.read(false)).toMatchObject({
        publicStatus: 'off',
        publicEnableBlocker: 'unsupported',
      });
      expect(ws.close).not.toHaveBeenCalled();
    },
  );

  it('reports off, not signed in, connecting, pending, and active from tunnel state', async () => {
    expect(operatorStatus.read(false)).toMatchObject({
      publicStatus: 'off',
      publicUrlBase: null,
      publicEnableBlocker: 'not-signed-in',
    });
    expect(operatorStatus.read(true)).toMatchObject({
      publicStatus: 'not-signed-in',
      publicUrlBase: null,
    });
    (cloudSession.getStatus as jest.Mock).mockReturnValue({ connected: true });
    service.handleCloudConnected();
    const ws = mockInstances[0];
    expect(operatorStatus.read(true).publicStatus).toBe('connecting');
    expect(operatorStatus.read(false).publicEnableBlocker).toBeNull();
    setPublicLink(firstLink);
    await attest(ws);
    await readyForOperator(ws, false);
    expect(operatorStatus.read(true)).toMatchObject({
      publicStatus: 'pending',
      publicUrlBase: `${(process.env.BRIDGE_SERVICE_URL ?? 'https://api.devchain.cc').replace(/\/+$/, '')}/v1/operator-links/inst-public`,
    });

    const [setLink] = operatorLinkCommands(ws);
    const result = {
      type: 'ctrl',
      v: 1,
      ctrl: 'operator_link_result',
      accepted: true,
      acceptedVersion: operatorLink.read().version,
    };
    receive(ws, { ...result, id: 'unmatched' });
    expect(operatorStatus.read(true).publicStatus).toBe('pending');
    receive(ws, { ...result, id: setLink.id });
    expect(operatorStatus.read(true).publicStatus).toBe('active');

    setPublicLink(null);
    service.handleOperatorPublicAccessChanged();
    expect(operatorLinkCommands(ws).map(({ linkHash }) => linkHash)).toEqual([firstHash, null]);
    expect(operatorStatus.read(false).publicStatus).toBe('off');
  });

  it('publishes the latest settings after a link change while waiting for ready', async () => {
    (cloudSession.getStatus as jest.Mock).mockReturnValue({ connected: true });
    setPublicLink(firstLink);
    service.handleCloudConnected();
    const ws = mockInstances[0];
    await attest(ws);
    setPublicLink(nextLink);
    service.handleOperatorPublicAccessChanged();
    expect(operatorLinkCommands(ws)).toHaveLength(0);
    await readyForOperator(ws, true);
    expect(operatorStatus.read(true).publicStatus).toBe('pending');
    expect(operatorLinkCommands(ws)).toEqual([expect.objectContaining({ linkHash: nextHash })]);
  });

  it('keeps an older bridge connected and reports unsupported without sending a command', async () => {
    (cloudSession.getStatus as jest.Mock).mockReturnValue({ connected: true });
    const ws = await driveToReady();
    setPublicLink(nextLink);
    service.handleOperatorPublicAccessChanged();
    jest.advanceTimersByTime(5_001);
    expect(operatorLinkCommands(ws)).toHaveLength(0);
    expect(ws.close).not.toHaveBeenCalled();
    expect(operatorStatus.read(true).publicStatus).toBe('unsupported');
  });

  it('closes the tunnel once and reattests after an operator link send error', async () => {
    (cloudSession.getStatus as jest.Mock).mockReturnValue({ connected: true });
    setPublicLink(firstLink);
    service.handleCloudConnected();
    const ws = mockInstances[0];
    await attest(ws);
    await readyForOperator(ws, true, operatorLink.read().version);
    expect(operatorStatus.read(true).publicStatus).toBe('active');

    ws.send.mockImplementationOnce((_payload: string, callback: (error: Error) => void) => {
      callback(new Error('socket error'));
    });
    setPublicLink(nextLink);
    service.handleOperatorPublicAccessChanged();
    expect(operatorLinkCommands(ws)).toHaveLength(2);
    expect(ws.close).toHaveBeenCalledTimes(1);
    expect(ws.close).toHaveBeenCalledWith(1012, 'operator_link_reconcile_failed');
    expect(operatorStatus.read(true).publicStatus).toBe('connecting');

    ws._emit('close', 1012);
    jest.advanceTimersByTime(2_000);
    const replacement = mockInstances[1];
    await attest(replacement);
    expect(operatorLinkCommands(replacement)).toEqual([]);
    await readyForOperator(replacement, false);
    expect(operatorLinkCommands(replacement)).toEqual([
      expect.objectContaining({
        publicEnabled: true,
        linkHash: nextHash,
        version: operatorLink.read().version,
      }),
    ]);
  });

  it('processes operator calls independently and drops a late answer from a closed socket', async () => {
    const ws = await driveToReady();
    const frame = {
      type: 'operator',
      v: 1,
      id: 'held',
      linkHash: firstHash,
      clientIp: null,
      headers: {},
      body: {},
    };
    const answer = {
      type: 'operator',
      v: 1,
      id: 'held',
      status: 200,
      headers: {},
      body: null,
    } as const;
    let finish!: (answer: TunnelOperatorAnswerFrame) => void;
    operator.handle.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    operator.handle.mockResolvedValueOnce({ ...answer, id: 'second', status: 500 });
    receive(ws, frame);
    receive(ws, { ...frame, id: 'second' });
    await flushMicrotasks();
    expect(sent(ws)).toEqual([{ ...answer, id: 'second', status: 500 }]);
    expect(ws.close).not.toHaveBeenCalled();
    expect(rpcCrypto.handle).not.toHaveBeenCalled();

    ws._emit('close', 1006);
    jest.advanceTimersByTime(2_000);
    const replacement = mockInstances[1];
    await readyForOperator(replacement, true);
    finish(answer);
    await flushMicrotasks();
    expect(sent(ws)).toHaveLength(1);
    expect(sent(replacement).filter((frame) => frame.type === 'operator')).toEqual([]);
  });

  it('reserves malformed operator frames and still routes mobile JSON-RPC through crypto', async () => {
    const ws = await driveToReady();
    const rpc = { jsonrpc: '2.0', id: 'r1', method: 'chat.getPendingMessages', params: {} };
    receive(ws, { ...rpc, type: 'operator', v: 1 });
    receive(ws, { ...rpc, type: 'operator_sealed', v: 1 });
    expect(rpcCrypto.handle).not.toHaveBeenCalled();
    expect(operator.handle).not.toHaveBeenCalled();
    expect(operator.handleSealed).not.toHaveBeenCalled();
    receive(ws, rpc);
    await flushMicrotasks();
    expect(rpcCrypto.handle).toHaveBeenCalledWith(rpc, 'inst-42', expect.any(Function));
    expect(handler.handle).toHaveBeenCalledWith(rpc, undefined);
  });

  it.each([
    { claimed: false, sealed: true, vmSupport: true, fallback: false, forwarded: true },
    { claimed: false, sealed: false, vmSupport: false, fallback: false, forwarded: false },
    { claimed: false, sealed: true, vmSupport: true, fallback: true, forwarded: false },
    { claimed: true, sealed: true, vmSupport: true, fallback: false, forwarded: false },
    { claimed: true, sealed: true, vmSupport: false, fallback: true, forwarded: false },
    { claimed: true, sealed: true, vmSupport: true, fallback: true, forwarded: true },
  ])(
    'routes sealed requests with host claim $claimed, sealed support $sealed, VM support $vmSupport, and fallback $fallback',
    async ({ claimed, sealed, vmSupport, fallback, forwarded }) => {
      hostHelper.isClaimedHost.mockReturnValue(claimed);
      const instanceId = 'c2dc1829-a28d-4881-a44c-3a8cf8cbfbb4';
      service.handleCloudConnected();
      const ws = mockInstances[0];
      receive(ws, {
        type: 'ready',
        instanceId,
        operatorLink: {
          v: 1,
          accepted: false,
          ...(sealed && { sealed: true }),
          ...(vmSupport && { fallback: true }),
        },
      });
      await flushMicrotasks();
      const peer = { remoteId: vmSettings.remoteId, name: vmSettings.name };
      const frame = {
        type: 'operator_sealed',
        v: 1,
        id: 'relay-id',
        clientIp: null,
        frame: {
          v: 1,
          op: fallback ? 'call' : 'status',
          rid: 'A'.repeat(22),
          helperKid: 'a'.repeat(32),
          recipient: fallback ? peer.remoteId : 'home',
          envelope: {},
        },
        ...(fallback && { fallback: { version: vmSettings.version, peers: [peer] } }),
      };
      operator.handleSealed.mockResolvedValue({
        type: 'operator_sealed',
        v: 1,
        id: frame.id,
        status: 200,
        body: {},
      });
      receive(ws, frame);
      await flushMicrotasks();
      expect(operator.handleSealed.mock.calls).toEqual(
        forwarded ? [[frame, instanceId, expect.any(Function), expect.any(Function)]] : [],
      );
      expect(sent(ws)).toContainEqual(
        expect.objectContaining({
          type: 'operator_sealed',
          id: frame.id,
          status: forwarded ? 200 : 404,
        }),
      );
      expect(rpcCrypto.handle).not.toHaveBeenCalled();
    },
  );

  function workspaceModeCommands(ws: any): any[] {
    return ws.send.mock.calls
      .map((call: any[]) => JSON.parse(call[0]))
      .filter((message: any) => message.ctrl === 'workspace_mode_command');
  }

  it('exposes the bridge-assigned instanceId after ready', async () => {
    expect(service.getInstanceId()).toBeNull();
    await driveToReady();
    expect(service.getInstanceId()).toBe('inst-42');
  });

  it('querySseLiveness sends a control query and resolves from the bridge reply', async () => {
    const ws = await driveToReady();

    const promise = service.querySseLiveness();
    const queryWrite = ws.send.mock.calls
      .map((c: any[]) => c[0])
      .map((s: string) => {
        try {
          return JSON.parse(s);
        } catch {
          return null;
        }
      })
      .find((m: any) => m?.type === 'ctrl' && m?.ctrl === 'sse_liveness_query');
    expect(queryWrite).toBeTruthy();
    expect(typeof queryWrite.id).toBe('string');

    // Bridge replies on the same correlation id.
    ws._emit(
      'message',
      Buffer.from(
        JSON.stringify({
          type: 'ctrl',
          v: 1,
          ctrl: 'sse_liveness_result',
          id: queryWrite.id,
          live: true,
          lastSeenAt: 1234,
        }),
      ),
    );
    await Promise.resolve();

    await expect(promise).resolves.toEqual({ live: true, lastSeenAt: 1234 });
  });

  it('querySseLiveness resolves not-live when the tunnel is not push-ready', async () => {
    // No ready handshake → canPush() false.
    service.handleCloudConnected();
    await expect(service.querySseLiveness()).resolves.toEqual({ live: false, lastSeenAt: null });
  });

  it('querySseLiveness times out to not-live when the bridge never replies', async () => {
    await driveToReady();
    const promise = service.querySseLiveness();
    jest.advanceTimersByTime(5_000);
    await expect(promise).resolves.toEqual({ live: false, lastSeenAt: null });
  });

  it('querySseLiveness resolves not-live when the socket closes mid-query', async () => {
    const ws = await driveToReady();
    const promise = service.querySseLiveness();
    ws._emit('close', 1006, 'abnormal');
    await expect(promise).resolves.toEqual({ live: false, lastSeenAt: null });
  });

  it('ignores workspace-mode events while the cloud session is disconnected', () => {
    expect(service.handleWorkspaceModeChanged()).toBeUndefined();

    expect(workspaceMode.getSnapshot).not.toHaveBeenCalled();
    expect(require('ws').default).not.toHaveBeenCalled();
  });

  it('coalesces connected pre-ready events and flushes only the latest snapshot after ready', async () => {
    (cloudSession.getStatus as jest.Mock).mockReturnValue({ connected: true });
    (workspaceMode.getSnapshot as jest.Mock).mockResolvedValue({
      multiWorkspaceMode: true,
      failClosedPending: false,
    });
    const sendCommand = jest
      .spyOn(service, 'sendWorkspaceModeCommand')
      .mockResolvedValue(undefined);
    service.handleCloudConnected();
    const ws = mockInstances[0];

    service.handleWorkspaceModeChanged();
    service.handleWorkspaceModeChanged();
    expect(workspaceMode.getSnapshot).not.toHaveBeenCalled();
    expect(sendCommand).not.toHaveBeenCalled();

    ws._emit('message', Buffer.from(JSON.stringify({ type: 'ready', instanceId: 'inst-42' })));
    await flushMicrotasks();

    expect(workspaceMode.getSnapshot).toHaveBeenCalledTimes(1);
    expect(sendCommand.mock.calls).toEqual([
      ['prepare', true],
      ['commit', true],
    ]);
  });

  it.each([
    {
      name: 'committed multi-workspace takes precedence over pending',
      snapshot: { multiWorkspaceMode: true, failClosedPending: true },
      commands: [
        ['prepare', true],
        ['commit', true],
      ],
    },
    {
      name: 'pending-only mode',
      snapshot: { multiWorkspaceMode: false, failClosedPending: true },
      commands: [['prepare', true]],
    },
    {
      name: 'committed single-workspace mode',
      snapshot: { multiWorkspaceMode: false, failClosedPending: false },
      commands: [['commit', false]],
    },
  ])('maps $name to the existing command contract', async ({ snapshot, commands }) => {
    (cloudSession.getStatus as jest.Mock).mockReturnValue({ connected: true });
    await driveToReady();
    (workspaceMode.getSnapshot as jest.Mock).mockResolvedValue(snapshot);
    const sendCommand = jest
      .spyOn(service, 'sendWorkspaceModeCommand')
      .mockResolvedValue(undefined);

    service.handleWorkspaceModeChanged();
    await flushMicrotasks();

    expect(workspaceMode.getSnapshot).toHaveBeenCalledTimes(1);
    expect(sendCommand.mock.calls).toEqual(commands);
  });

  it('performs one more latest-state pass when an event arrives during a flush', async () => {
    (cloudSession.getStatus as jest.Mock).mockReturnValue({ connected: true });
    await driveToReady();
    (workspaceMode.getSnapshot as jest.Mock)
      .mockResolvedValueOnce({ multiWorkspaceMode: false, failClosedPending: false })
      .mockResolvedValueOnce({ multiWorkspaceMode: false, failClosedPending: true });
    let finishFirstCommand!: () => void;
    const sendCommand = jest
      .spyOn(service, 'sendWorkspaceModeCommand')
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishFirstCommand = resolve;
          }),
      )
      .mockResolvedValue(undefined);

    service.handleWorkspaceModeChanged();
    await flushMicrotasks(2);
    expect(workspaceMode.getSnapshot).toHaveBeenCalledTimes(1);

    service.handleWorkspaceModeChanged();
    finishFirstCommand();
    await flushMicrotasks();

    expect(workspaceMode.getSnapshot).toHaveBeenCalledTimes(2);
    expect(sendCommand.mock.calls).toEqual([
      ['commit', false],
      ['prepare', true],
    ]);
  });

  it('contains snapshot-read rejection and closes the current tunnel for retry', async () => {
    (cloudSession.getStatus as jest.Mock).mockReturnValue({ connected: true });
    const ws = await driveToReady();
    (workspaceMode.getSnapshot as jest.Mock).mockRejectedValueOnce(new Error('storage busy'));

    expect(service.handleWorkspaceModeChanged()).toBeUndefined();
    await flushMicrotasks();

    expect(ws.close).toHaveBeenCalledWith(1012, 'workspace_mode_reconcile_failed');
    expect(service.canPush()).toBe(false);
  });

  it('closes the current tunnel when a live workspace command is rejected', async () => {
    (cloudSession.getStatus as jest.Mock).mockReturnValue({ connected: true });
    const ws = await driveToReady();
    (workspaceMode.getSnapshot as jest.Mock).mockResolvedValue({
      multiWorkspaceMode: false,
      failClosedPending: true,
    });

    service.handleWorkspaceModeChanged();
    await flushMicrotasks(2);
    const command = workspaceModeCommands(ws)[0];
    ws._emit(
      'message',
      Buffer.from(
        JSON.stringify({
          type: 'ctrl',
          v: 1,
          ctrl: 'workspace_mode_result',
          id: command.id,
          operation: command.operation,
          ok: false,
          error: 'bridge cleanup failed',
        }),
      ),
    );
    await flushMicrotasks();

    expect(ws.close).toHaveBeenCalledWith(1012, 'workspace_mode_reconcile_failed');
    expect(service.canPush()).toBe(false);
  });

  it('uses command timeout to force normal reconnect and next-attestation convergence', async () => {
    const WebSocket = require('ws').default;
    (cloudSession.getStatus as jest.Mock).mockReturnValue({ connected: true });
    const ws = await driveToReady();
    (workspaceMode.getSnapshot as jest.Mock).mockResolvedValue({
      multiWorkspaceMode: false,
      failClosedPending: true,
    });

    service.handleWorkspaceModeChanged();
    await flushMicrotasks(2);
    expect(workspaceModeCommands(ws)).toHaveLength(1);

    jest.advanceTimersByTime(5_000);
    await flushMicrotasks();
    expect(ws.close).toHaveBeenCalledWith(1012, 'workspace_mode_reconcile_failed');

    ws._emit('close', 1012, 'workspace_mode_reconcile_failed');
    await flushMicrotasks();
    jest.advanceTimersByTime(2_000);
    expect(WebSocket).toHaveBeenCalledTimes(2);

    const reconnected = mockInstances[1];
    reconnected._emit(
      'message',
      Buffer.from(
        JSON.stringify({
          type: 'challenge',
          nonce: 'next',
          ts: 'attestation',
          relayAuth: { v: 1 },
        }),
      ),
    );
    await flushMicrotasks();
    const attest = reconnected.send.mock.calls
      .map((call: any[]) => JSON.parse(call[0]))
      .find((message: any) => message.type === 'attest');
    expect(attest).toMatchObject({
      multiWorkspaceMode: false,
      workspaceModePending: true,
    });

    reconnected._emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'ready', instanceId: 'inst-reconnected' })),
    );
    await flushMicrotasks();
    expect(workspaceModeCommands(reconnected)).toHaveLength(0);
  });

  it('sends workspace-mode control and resolves only its matching acknowledgement', async () => {
    const ws = await driveToReady();
    const promise = service.sendWorkspaceModeCommand('prepare', true);
    const command = ws.send.mock.calls
      .map((call: any[]) => JSON.parse(call[0]))
      .find((message: any) => message.ctrl === 'workspace_mode_command');

    expect(command).toMatchObject({
      type: 'ctrl',
      v: 1,
      operation: 'prepare',
      multiWorkspaceMode: true,
    });
    ws._emit(
      'message',
      Buffer.from(
        JSON.stringify({
          type: 'ctrl',
          v: 1,
          ctrl: 'workspace_mode_result',
          id: command.id,
          operation: 'prepare',
          ok: true,
        }),
      ),
    );

    await expect(promise).resolves.toBeUndefined();
  });

  it('rejects workspace-mode control when the bridge rejects or disconnects', async () => {
    const ws = await driveToReady();
    const rejected = service.sendWorkspaceModeCommand('commit', true);
    const command = ws.send.mock.calls
      .map((call: any[]) => JSON.parse(call[0]))
      .find((message: any) => message.ctrl === 'workspace_mode_command');
    ws._emit(
      'message',
      Buffer.from(
        JSON.stringify({
          type: 'ctrl',
          v: 1,
          ctrl: 'workspace_mode_result',
          id: command.id,
          operation: 'commit',
          ok: false,
          error: 'workspace_mode_control_failed',
        }),
      ),
    );
    await expect(rejected).rejects.toThrow('workspace_mode_control_failed');

    const disconnected = service.sendWorkspaceModeCommand('abort', false);
    ws._emit('close', 1006, 'abnormal');
    await expect(disconnected).rejects.toThrow('Bridge tunnel closed');
  });

  it('routes inbound RPC through the crypto seam (instanceId bound) and sends the response', async () => {
    const ws = await driveToReady();
    const rpcMsg = { jsonrpc: '2.0', id: 'r1', method: 'board.listProjects', params: {} };
    ws._emit('message', Buffer.from(JSON.stringify(rpcMsg)));
    await Promise.resolve();
    await Promise.resolve();

    // The seam is invoked with the bridge-assigned instanceId + a dispatch callback.
    expect(rpcCrypto.handle).toHaveBeenCalledTimes(1);
    const [seenReq, seenInstanceId, dispatch] = (rpcCrypto.handle as jest.Mock).mock.calls[0];
    expect(seenReq).toMatchObject({ id: 'r1', method: 'board.listProjects' });
    expect(seenInstanceId).toBe('inst-42');
    expect(typeof dispatch).toBe('function');

    // The (delegated) handler result is written back on the socket.
    const rpcSend = ws.send.mock.calls
      .map((c: any[]) => JSON.parse(c[0]))
      .find((m: any) => m.id === 'r1');
    expect(rpcSend).toEqual({ jsonrpc: '2.0', id: 'r1', result: {} });
    expect(handler.handle).toHaveBeenCalled();
  });
});
