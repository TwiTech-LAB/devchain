import { QuestionsService } from '../../questions/questions.service';
import { QuestionDeliveryService } from '../../questions/question-delivery.service';
import { TerminalSessionRegistry } from '../../terminal/services/terminal-session/terminal-session-registry';
import { DB_CONNECTION } from '../../storage/db/db.provider';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AsyncResource } from 'node:async_hooks';
import { once, on } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import WebSocket, { WebSocketServer } from 'ws';
import {
  bytesToBase64Url,
  createOperatorPermissionPolicy,
  CryptoEnvelopeService,
  deriveOperatorSharedKey,
  fromX25519PrivateKey,
  generateOperatorRequestId,
  operatorAnswerContext,
  operatorRequestContext,
  operatorVmPermission,
  operatorPermissionProof,
  operatorProgressProof,
  OperatorScopedAnswerSchema,
  type OperatorPermissionPolicy,
  type TunnelOperatorLinkSetFrame,
} from '@devchain/shared';
import { runOperatorExecution } from '../../../common/http/operator-request';
import { fixtureTls, otherTls } from '../../../common/test/tls-fixture';
import { certificateFingerprint } from '../../../common/tls/certificate';
import { createApiTestApp, type ApiTestApp } from '../../../common/test/api-test-app';
import {
  seedRemoteProject,
  type SeededRemoteProject,
} from '../../../common/test/remote-project.fixture';
import { CloudSessionManagerService } from '../../cloud/services/cloud-session-manager.service';
import { E2eeKeypairService } from '../../e2ee/services/e2ee-keypair.service';
import {
  OperatorMcpAccessService,
  type OperatorMcpConfig,
} from '../../operator-mcp/operator-mcp-access.service';
import { OperatorMcpTunnelStatus } from '../../operator-mcp/operator-mcp-tunnel-status';
import { OperatorPublicLinkService } from '../../operator-mcp/operator-public-link.service';
import { OperatorTargetResolver } from '../../operator-mcp/operator-target-resolver';
import { ProjectsService } from '../../projects/services/projects.service';
import { SettingsService } from '../../settings/services/settings.service';
import { TransactionRunner } from '../../storage/db/transaction-runner';
import { RemoteApiKeyService } from '../../remotes/auth/remote-api-key.service';
import { RemoteHealthService } from '../../remotes/services/remote-health.service';
import { RemoteHostClient } from '../../remotes/operations/remote-host.client';
import { RemoteOperatorPublicSettingsService } from '../../remotes/services/remote-operator-public-settings.service';
import { HostOperatorPublicSettingsService } from '../../remotes/host/host-operator-public-settings.service';
import { operatorPublicSettingsRevision } from '../../remotes/host/host-operator-public-settings-revision';
import { TunnelClientService } from './tunnel-client.service';
import { TunnelKeypairService } from './tunnel-keypair.service';
import { TunnelOperatorService } from './tunnel-operator.service';

const accountId = 'fixture-owner';
const configPath = '/api/operator-mcp/config';
const home = randomUUID();

function request(policy: OperatorPermissionPolicy, workspaceId: string) {
  const selector = { kind: 'selected', workspaceIds: [workspaceId] };
  return {
    type: 'operator_scoped_request',
    v: 1,
    id: randomUUID(),
    context: {
      accountId,
      homeInstanceId: policy.homeInstanceId,
      connectionTag: 'app',
      permission: 'operator.read',
      policy: { v: 1, approved: selector, effective: selector, revision: 1 },
    },
    baseVersion: policy.baseVersion,
    generation: policy.generation,
    permissionRevision: policy.revision,
    clientIp: '192.0.2.1',
    expiresAt: Date.now() + 60000,
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'devchain_operations_read', arguments: { operation: 'projects.list' } },
    },
  };
}

// The real WebSocket, settings transaction and REST handler must agree about the same
// publication. Only the signed-in Cloud session and device key are fixture identities.
describe('scoped Operator tunnel', () => {
  let api: ApiTestApp;
  let server: WebSocketServer;
  let socket: WebSocket;
  let frames: ReturnType<typeof on>;
  let client: TunnelClientService;
  let project: SeededRemoteProject;
  let previous: string | undefined;
  let instanceId: string;
  let user: string;
  beforeEach(async () => {
    previous = process.env.BRIDGE_SERVICE_URL;
    server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture port');
    process.env.BRIDGE_SERVICE_URL = 'http://127.0.0.1:' + address.port;
    api = await createApiTestApp((builder) =>
      builder.overrideProvider(TunnelClientService).useClass(TunnelClientService),
    );
    client = api.app.get(TunnelClientService);
    project = seedRemoteProject(api.sqlite);
    instanceId = home;
    user = accountId;
    const cloud = api.app.get(CloudSessionManagerService);
    jest.spyOn(cloud, 'getStatus').mockImplementation(() => ({
      connected: true,
      userId: user,
      identityServiceUrl: 'https://fixture.invalid',
    }));
    jest.spyOn(cloud, 'getAccessToken').mockReturnValue('isolated');
    // Identity gives a relay token for each nonce. Every other request goes through.
    const send = globalThis.fetch;
    jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (url, init) =>
        String(url).endsWith('/auth/relay-token')
          ? new Response(JSON.stringify({ relay_token: 'relay-token' }), { status: 200 })
          : send(url, init),
      );
    jest
      .mocked(api.app.get(TunnelKeypairService).getInstanceId)
      .mockImplementation(() => instanceId);
  });
  afterEach(async () => {
    client?.handleCloudDisconnected();
    for (const peer of server.clients) peer.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    jest.restoreAllMocks();
    await api?.close();
    if (previous === undefined) delete process.env.BRIDGE_SERVICE_URL;
    else process.env.BRIDGE_SERVICE_URL = previous;
  });
  async function next(type: string) {
    for (;;) {
      const event = await frames.next();
      if (event.done) throw new Error('Socket closed');
      const frame = JSON.parse(String(event.value[0]));
      if (frame.ctrl === type || frame.type === type) return frame;
    }
  }
  const publication = (): Promise<TunnelOperatorLinkSetFrame> => next('operator_link_set');
  function send(body: object) {
    socket.send(JSON.stringify(body));
  }
  async function connect(permissions = true, progress = true, routine = false) {
    const connected = once(server, 'connection');
    client.handleCloudConnected();
    [socket] = await connected;
    frames = on(socket, 'message', { close: ['close'] });
    send({ type: 'challenge', nonce: 'test', ts: 'test', relayAuth: { v: 1 } });
    expect(await next('attest')).toMatchObject({
      operatorPermissions: { v: 1 },
      operatorProgress: { v: 2 },
    });
    send({
      type: 'ready',
      operatorLink: { v: 1, sealed: true, accepted: false, fallback: true },
      instanceId,
      ...(progress && { operatorProgress: { v: 2 } }),
      ...(permissions && { operatorPermissions: { v: 1 } }),
      ...(routine && { operatorRoutineAnswers: { v: 1 } }),
    });
    return publication();
  }
  async function accept(
    frame: TunnelOperatorLinkSetFrame,
    revision = frame.permissionPolicy?.revision,
  ) {
    const confirmedAt = new Date().toISOString();
    send({
      type: 'ctrl',
      ctrl: 'operator_link_result',
      v: 1,
      id: frame.id,
      accepted: true,
      acceptedVersion: frame.permissionProof ? null : (frame.version ?? null),
      ...(frame.progressPolicy && {
        progressReceipt: { confirmedAt, revision: frame.progressPolicy.revision },
      }),
      ...(revision && { permissionReceipt: { v: 1, confirmedAt, revision } }),
    });
    const pong = once(socket, 'pong');
    socket.ping();
    await pong;
  }
  const config = () => api.app.get(OperatorMcpAccessService).getConfig();
  const change = (state: OperatorMcpConfig, enabled = true, controlEnabled = false) =>
    api.app.inject({
      method: 'PUT',
      url: '/api/operator-mcp/permissions',
      payload: {
        enabled,
        controlEnabled,
        expectedPublicVersion: state.publicVersion,
        expectedStoppedAt: state.publicStoppedAt,
        expectedPermissionsRevision: state.publicPermissionsRevision,
        expectedPermissionsSupported: state.publicPermissionsSupported,
      },
    });
  async function call(input: object) {
    send(input);
    return OperatorScopedAnswerSchema.parse(await next('operator_scoped_answer')).result;
  }
  async function enable(routine = false) {
    await accept(await connect(true, true, routine));
    const state = config();
    expect(state).toMatchObject({
      publicStatus: 'off',
      publicPermissionsSupported: true,
      publicPermissionsEnabled: false,
      publicControlEnabled: false,
    });
    const response = await api.app.inject({
      method: 'POST',
      url: '/api/operator-mcp/enable-public',
      payload: {
        method: 'encrypted-only',
        expectedStoppedAt: null,
        expectedPublicVersion: state.publicVersion,
        expectedProgressSupported: true,
      },
    });
    expect(response.json()).toMatchObject({ token: null, linkId: null });
    const active = await publication();
    expect(active.permissionPolicy).toBeUndefined();
    await accept(active);
    expect((await change(config())).statusCode).toBe(200);
    const scoped = await publication();
    expect(scoped.permissionPolicy).toMatchObject({
      controlEnabled: false,
      accountId,
      homeInstanceId: home,
      projects: [{ projectId: project.projectId, workspaceId: project.workspaceId }],
    });
    expect(scoped.progressPolicy).toEqual(active.progressPolicy);
    expect(scoped.version).toBe(active.version);
    return scoped;
  }

  it('requires current opt-in and receipts, enforces both modes, and withdraws independently of a manual link', async () => {
    const initial = await enable();
    const policy = initial.permissionPolicy!;
    const read = request(policy, project.workspaceId);
    expect(await call(read)).toEqual({ op: 'error', code: 'stale' });
    await accept(initial, 'c'.repeat(64));
    expect(config()).toMatchObject({
      publicPermissionsPublishState: 'pending',
      publicProgressPublishState: 'accepted',
    });
    client.reconcileOperatorLink();
    const retry = await publication();
    expect(retry.permissionPolicy).toEqual(policy);
    await accept(retry);
    const state = config();
    expect(state.publicPermissionsPublishState).toBe('accepted');
    const result = await call(read);
    expect(result).toMatchObject({
      op: 'response',
      status: 200,
      projectAccess: {
        targetProjectIds: [project.projectId],
        returnedProjectIds: [project.projectId],
      },
    });
    const full = { ...read, context: { ...read.context, permission: 'operator.control' } };
    expect(await call(full)).toMatchObject({ op: 'error' });
    expect(
      (
        await api.app.inject({
          method: 'PUT',
          url: configPath,
          payload: { publicControlEnabled: true },
        })
      ).statusCode,
    ).toBe(400);
    expect((await change(state, true, true)).statusCode).toBe(200);
    const control = await publication();
    expect(control.version).toBe(initial.version);
    expect(control.progressPolicy).toEqual(initial.progressPolicy);
    expect(control.permissionPolicy!.generation).toBeGreaterThan(policy.generation);
    expect(control.permissionPolicy!.controlEnabled).toBe(true);
    expect((await change(state)).statusCode).toBe(409);
    send({
      type: 'ctrl',
      ctrl: 'operator_link_result',
      v: 1,
      id: control.id,
      accepted: false,
      acceptedVersion: initial.version,
    });
    const pong = once(socket, 'pong');
    socket.ping();
    await pong;
    expect(config()).toMatchObject({
      publicStatus: 'active',
      publicProgressPublishState: 'accepted',
      publicPermissionsPublishState: 'pending',
    });
    expect(await call(read)).toMatchObject({ op: 'error' });
    client.reconcileOperatorLink();
    const resent = await publication();
    expect(resent.permissionPolicy).toEqual(control.permissionPolicy);
    await accept(resent);
    expect(await call(read)).toMatchObject({ op: 'error' });
    const now = request(control.permissionPolicy!, project.workspaceId);
    expect(await call({ ...now, context: full.context })).toMatchObject({
      op: 'response',
      status: 200,
    });
    expect(await call({ ...now, expiresAt: Date.now() - 1 })).toMatchObject({
      op: 'error',
      code: 'expired',
    });
    user = 'another';
    expect(await call(now)).toMatchObject({ op: 'error' });
    user = accountId;
    await api.app.get(OperatorMcpAccessService).replaceToken({});
    await accept(await publication());
    await api.app.get(OperatorMcpAccessService).updateConfig({ tokenAccessEnabled: true });
    const manual = await publication();
    await accept(manual);
    expect(manual.permissionPolicy).toBeDefined();
    const activeManual = config();
    expect((await change(activeManual, false)).statusCode).toBe(200);
    const withdrawal = await publication();
    expect(withdrawal.permissionPolicy).toBeUndefined();
    expect(withdrawal.linkHash).toBe(manual.linkHash);
    expect(withdrawal.tokenSha256).toBe(manual.tokenSha256);
    expect(withdrawal.progressPolicy).toEqual(manual.progressPolicy);
    await accept(withdrawal);
    expect((await change(activeManual, true, true)).statusCode).toBe(409);
    expect((await change(config())).statusCode).toBe(200);
    const resumed = await publication();
    expect(resumed.permissionPolicy!.generation).toBeGreaterThan(
      manual.permissionPolicy!.generation,
    );
    await accept(resumed);
    expect(config()).toMatchObject({ publicControlEnabled: false, tokenAccessEnabled: true });
  });

  it('persists generations across reconnect, ignores old receipts after moves and handles deletion and Stop', async () => {
    const initial = await enable();
    await accept(initial);
    const restarted = new SettingsService(api.app.get(DB_CONNECTION), api.app.get(EventEmitter2));
    const link = new OperatorPublicLinkService(restarted, api.storage);
    const saved = link.permissionPublication({ homeInstanceId: home, accountId }, true);
    expect(saved.policy).toEqual(initial.permissionPolicy);
    expect(saved.pending).toBeUndefined();
    client.handleCloudDisconnected();
    const reconnected = await connect();
    expect(reconnected.permissionPolicy).toEqual(initial.permissionPolicy);
    await accept(reconnected);
    const workspace = await api.storage.createProjectWorkspace('New');
    const directory = await publication();
    await api.storage.updateProject(project.projectId, { workspaceId: workspace.id });
    await accept(directory);
    const moved = await publication();
    expect(moved.permissionPolicy!.generation).toBeGreaterThan(
      directory.permissionPolicy!.generation,
    );
    expect(moved.permissionPolicy!.projects[0].workspaceId).toBe(workspace.id);
    expect(api.app.get(OperatorMcpTunnelStatus).getAcceptedPermissions()).toBeUndefined();
    await accept(moved);
    await api.storage.deleteProjectWorkspace(workspace.id, project.workspaceId);
    const removed = await publication();
    expect(removed.permissionPolicy!.workspaces).not.toContainEqual(
      expect.objectContaining({ workspaceId: workspace.id }),
    );
    expect(removed.permissionPolicy!.projects[0].workspaceId).toBe(project.workspaceId);
    await accept(removed);
    expect((await change(config(), true, true)).statusCode).toBe(200);
    const enabled = await publication();
    await accept(enabled);
    send({
      type: 'ctrl',
      v: 1,
      ctrl: 'operator_link_stopped',
      id: 'stop',
      stoppedAt: new Date().toISOString(),
    });
    expect((await publication()).publicEnabled).toBe(false);
    expect(config()).toMatchObject({
      publicControlEnabled: false,
      publicPermissionsEnabled: false,
      publicEnabled: false,
    });
  });

  it('keeps a new version of the settings, whoever noticed the loss', async () => {
    const settings = api.app.get(SettingsService);
    const link = new OperatorPublicLinkService(settings, api.storage);
    const afterRestart = () => new OperatorPublicLinkService(settings, api.storage).read().version;
    const versions = [link.read().version];
    const expectKept = async () => {
      const { version } = link.read();
      expect(versions).not.toContain(version);
      versions.push(version);
      for (let n = 0; n < 50 && afterRestart() !== version; n++)
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect(afterRestart()).toBe(version);
    };
    await settings.updateOperatorMcpSettings((current) => {
      link.renewVersions();
      return current;
    });
    await expectKept();
    const assertWrite = () => {
      throw new Error('This app may only read');
    };
    const scope = { assertWrite } as unknown as Parameters<typeof runOperatorExecution>[0];
    await runOperatorExecution(scope, async () => link.renewVersions());
    await expectKept();

    // A failed save and an unreadable row stop nothing, and no old version comes back.
    jest.spyOn(settings, 'saveOperatorVersionSalt').mockRejectedValueOnce(new Error('Disk full'));
    link.renewVersions();
    expect(versions).not.toContain(link.read().version);
    api.sqlite
      .prepare("UPDATE settings SET value='{' WHERE key='operatorMcp.publicVersionSalt'")
      .run();
    expect(versions).not.toContain(afterRestart());
    expect(settings.getOperatorMcpSettings().localEnabled).toBe(true);
  });

  it('publishes the pinned VM membership and routed projects after binding and disconnect commits', async () => {
    const initial = await enable();
    await accept(initial);
    const vm = randomUUID();
    const remote = await api.storage.createRemote({
      name: 'Workspace VM',
      baseUrl: 'https://vm.invalid',
      kind: 'address',
      tlsCertificate: fixtureTls.cert,
    });
    // The new VM itself needs a yes, also before Home knows its relay login.
    await accept(await publication());
    const link = api.app.get(OperatorPublicLinkService);
    await link.confirmVmBinding(
      remote.id,
      certificateFingerprint(fixtureTls.cert),
      { cloudInstanceId: vm },
      () => true,
    );
    client.reconcileOperatorLink();
    const registered = await publication();
    const owner = { remoteId: remote.id, instanceId: vm, projectIds: [] };
    expect(registered.permissionPolicy!.assignments).toEqual([owner]);
    await accept(registered);
    await api.storage.createRemoteProjectBinding({
      remoteId: remote.id,
      projectId: project.projectId,
    });
    await api.storage.updateRemoteProjectBinding(project.projectId, { state: 'remote' });
    const bound = await publication();
    expect(bound.permissionPolicy!.assignments).toEqual([
      { ...owner, projectIds: [project.projectId] },
    ]);
    await accept(bound);
    await api.storage.deleteRemoteProjectBinding(project.projectId);
    const detached = await publication();
    expect(detached.permissionPolicy!.assignments).toEqual([owner]);
    expect(detached.permissionPolicy!.generation).toBeGreaterThan(
      bound.permissionPolicy!.generation,
    );
    await accept(detached);
    await api.storage.deleteRemote(remote.id);
    const removed = await publication();
    expect(removed.permissionPolicy!.assignments).toEqual([]);
    expect(removed.permissionPolicy!.generation).toBeGreaterThan(
      detached.permissionPolicy!.generation,
    );
    await accept(removed);
  });

  it('binds direct VM dispatch, project evidence and peer-only replies to one live proof', async () => {
    instanceId = randomUUID();
    const directory = join(api.rootDir, 'host-etc');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'claim.json'), '{}');
    const remoteId = randomUUID();
    const workspaceId = randomUUID();
    const other = seedSibling();
    const base = {
      publicEnabled: true,
      tokenAccessEnabled: false,
      version: 'a'.repeat(64),
      linkHash: null,
      allowlist: ['192.0.2.0/24'],
      confirmDestructive: true,
      remoteId,
      name: 'VM',
    };
    const revision = operatorPublicSettingsRevision(base);
    const policy = createOperatorPermissionPolicy({
      v: 1,
      accountId,
      homeInstanceId: home,
      baseVersion: base.version,
      generation: 2,
      controlEnabled: true,
      allowlist: base.allowlist,
      workspaces: [
        { workspaceId, name: 'Selected' },
        { workspaceId: other.workspaceId, name: 'Other' },
      ],
      projects: [
        { projectId: project.projectId, workspaceId },
        { projectId: other.projectId, workspaceId: other.workspaceId },
      ],
      assignments: [{ remoteId, instanceId, projectIds: [project.projectId, other.projectId] }],
    });
    const permission = operatorVmPermission(policy, instanceId)!;
    const host = api.app.get(HostOperatorPublicSettingsService);
    await host.accept({ revision, settings: base, permission });
    const frame = await connect();
    expect(
      (
        await change(
          { ...config(), publicVersion: base.version, publicPermissionsSupported: true },
          true,
          true,
        )
      ).statusCode,
    ).toBe(409);
    expect(frame.permissionProof).toEqual(operatorPermissionProof(permission));
    expect(frame).not.toHaveProperty('permissionPolicy');
    await accept(frame);
    const input = request(policy, workspaceId);
    const fallback = { proof: frame.permissionProof, peers: [{ remoteId, name: 'VM' }] };
    const target = { remoteId };
    const read = {
      ...input,
      fallback,
      body: {
        ...input.body,
        params: {
          ...input.body.params,
          arguments: { operation: 'epics.get', target, params: { id: project.rootEpicId } },
        },
      },
    };
    const success = await call(read);
    expect(success).toMatchObject({
      op: 'response',
      status: 200,
      projectAccess: {
        targetProjectIds: [project.projectId],
        returnedProjectIds: [project.projectId],
      },
    });
    if (success.op !== 'response') throw new Error('Expected HTTP result');
    expect(JSON.parse(success.body!).result.isError).toBeUndefined();
    const denied = await call({
      ...read,
      body: {
        ...read.body,
        params: {
          ...read.body.params,
          arguments: { operation: 'epics.get', target, params: { id: other.rootEpicId } },
        },
      },
    });
    expect(JSON.stringify(denied)).not.toContain(other.projectId);
    if (denied.op !== 'response') throw new Error('Expected HTTP refusal');
    expect(JSON.parse(denied.body!).result.isError).toBe(true);
    const codeRead = async () => {
      const answer = await call({
        ...read,
        body: {
          ...read.body,
          params: {
            ...read.body.params,
            arguments: {
              operation: 'code.get-tree',
              target,
              body: { projectId: project.projectId },
            },
          },
        },
      });
      if (answer.op !== 'response') throw new Error('Expected HTTP result');
      return JSON.parse(answer.body!).result as { isError?: boolean; content: { text: string }[] };
    };
    expect((await codeRead()).isError).toBeUndefined();
    const off = { ...base, codeReadingEnabled: false as const };
    await host.accept({ revision: operatorPublicSettingsRevision(off), settings: off, permission });
    // A new snapshot is announced again; the VM admits fallback calls only after acceptance.
    await accept(await publication());
    const refused = await codeRead();
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.content[0].text)).toMatchObject({ code: 'OPERATOR_ACCESS_DENIED' });
    expect((await call(read)).op).toBe('response');
    await host.accept({ revision, settings: base, permission });
    await accept(await publication());
    const redacted = {
      ...read,
      headers: {},
      fallback: { ...fallback, peerListOnly: true },
      body: { ...read.body, params: { name: 'devchain_operations_read' } },
    };
    expect(await call(redacted)).toEqual({ op: 'peers', peers: fallback.peers });
    expect(await call({ ...read, clientIp: '203.0.113.1' })).toMatchObject({ op: 'error' });
    expect(
      await call({
        ...read,
        fallback: { ...fallback, proof: { ...frame.permissionProof, digest: 'c'.repeat(64) } },
      }),
    ).toMatchObject({ op: 'error' });
    await host.accept({ revision, expectedPermissionDigest: permission.digest, permission: null });
    await expect(
      host.accept({ revision, expectedPermissionDigest: null, permission }),
    ).rejects.toThrow('Operator permission assignment changed');
    const withdrawn = await publication();
    expect(withdrawn.permissionProof).toBeUndefined();
    await accept(withdrawn);
    expect(await call(read)).toMatchObject({ op: 'error' });
  });

  function seedSibling() {
    api.sqlite
      .prepare("UPDATE project_workspaces SET name='First' WHERE id=?")
      .run(project.workspaceId);
    return seedRemoteProject(api.sqlite);
  }

  it('releases a permitted workspace move while publishing the new directory, without admitting stale calls', async () => {
    const initial = await enable();
    await accept(initial);
    const destination = await api.storage.createProjectWorkspace('Destination');
    await accept(await publication());
    expect((await change(config(), true, true)).statusCode).toBe(200);
    const publish = await publication();
    await accept(publish);
    const read = request(publish.permissionPolicy!, project.workspaceId);
    const selection = { kind: 'selected', workspaceIds: [project.workspaceId, destination.id] };
    read.context.policy = { ...read.context.policy, approved: selection, effective: selection };
    const move = {
      ...read,
      context: { ...read.context, permission: 'operator.control' },
      body: {
        ...read.body,
        params: {
          name: 'devchain_operations_write',
          arguments: {
            operation: 'projects.update',
            params: { id: project.projectId },
            body: { workspaceId: destination.id },
          },
        },
      },
    };
    const result = await call(move);
    expect((await api.storage.getProject(project.projectId)).workspaceId).toBe(destination.id);
    expect(result).toMatchObject({
      op: 'response',
      status: 200,
      projectAccess: { targetProjectIds: [project.projectId] },
    });
    // The app had both workspaces, so it keeps the project. An app with one of them waits.
    expect(await call(read)).toMatchObject({
      projectAccess: { returnedProjectIds: [project.projectId] },
    });
    for (const id of [project.workspaceId, destination.id])
      expect(await call(request(publish.permissionPolicy!, id))).toMatchObject({
        projectAccess: { returnedProjectIds: [] },
      });
    client.handleCloudDisconnected();
    const refreshed = await connect();
    expect(refreshed.permissionPolicy!.projects).toEqual([
      { projectId: project.projectId, workspaceId: destination.id },
    ]);
    expect(refreshed.permissionPolicy!.generation).toBeGreaterThan(
      publish.permissionPolicy!.generation,
    );
    await accept(refreshed);
    expect(await call(request(refreshed.permissionPolicy!, destination.id))).toMatchObject({
      op: 'response',
      projectAccess: { returnedProjectIds: [project.projectId] },
    });
  });

  it.each(['legacy', 'enabled', 'Stop public access', 'Full'])(
    'binds a routine answer to the confirmed tunnel and live authority (%s)',
    async (mode) => {
      await accept(await enable(mode !== 'legacy'));
      expect((await change(config(), true, true)).statusCode).toBe(200);
      const published = await publication();
      await accept(published);
      const { projectId, memberAgentId: agentId } = project;
      const sessionId = randomUUID();
      const startedAt = new Date().toISOString();
      api.sqlite
        .prepare(
          "INSERT INTO sessions(id,agent_id,tmux_session_id,status,started_at,created_at,updated_at) VALUES (?,?,'ask','running',?,?,?)",
        )
        .run(sessionId, agentId, startedAt, startedAt, startedAt);
      api.app.get(TerminalSessionRegistry).create(sessionId, 'ask');
      const service = api.app.get(QuestionsService);
      const q = await service.ask(
        { projectId, agentId, sessionId, startedAt, trackId: null },
        { requestKey: randomUUID(), text: 'Choose' },
      );
      const frame = request(published.permissionPolicy!, project.workspaceId);
      const context = { ...frame.context, permission: 'operator.control', routineAnswers: true };
      const params = { projectId, requestId: q.requestId };
      const sendAnswer = jest
        .spyOn(api.app.get(QuestionDeliveryService), 'send')
        .mockResolvedValue('sent');
      const args = {
        operation: 'questions.apply-action',
        params,
        body: {
          sessionId,
          runId: q.runId,
          revision: q.revision,
          actionKey: randomUUID(),
          action: 'answer',
          text: 'red',
        },
      };
      // Stop access inside the last read, after the handler has admitted and routed this call.
      if (mode === 'Stop public access' || mode === 'Full') {
        const act = service.act.bind(service);
        const load = api.storage.getProject.bind(api.storage);
        const narrow = AsyncResource.bind(async () => {
          if (mode === 'Full') expect((await change(config())).statusCode).toBe(200);
          else await api.app.get(OperatorMcpAccessService).updateConfig({ publicEnabled: false });
        });
        jest.spyOn(service, 'act').mockImplementationOnce((...args) => {
          jest.spyOn(api.storage, 'getProject').mockImplementationOnce(async (id) => {
            const project = await load(id);
            await narrow();
            return project;
          });
          return act(...args);
        });
      }
      const result = await call({
        ...frame,
        context,
        body: { ...frame.body, params: { name: 'devchain_operations_write', arguments: args } },
      });
      const saved = await service.get(projectId, q.requestId, 'User');
      if (mode === 'enabled') {
        expect(result).toMatchObject({ op: 'response', status: 200 });
        expect(saved).toMatchObject({ state: 'answered', result: { responder: 'Operator' } });
        expect(sendAnswer).toHaveBeenCalledTimes(1);
      } else {
        if (mode === 'Full' || mode === 'Stop public access')
          expect(service.act).toHaveBeenCalledTimes(1);
        expect(saved).toMatchObject({ state: 'open', result: null });
        expect(sendAnswer).not.toHaveBeenCalled();
      }
    },
  );

  it.each(['account change', 'Public off'])(
    'reports outcome unknown after %s invalidates an admitted change without replay',
    async (cause) => {
      const initial = await enable();
      await accept(initial);
      expect((await change(config(), true, true)).statusCode).toBe(200);
      const publish = await publication();
      await accept(publish);
      const read = request(publish.permissionPolicy!, project.workspaceId);
      const args = {
        operation: 'projects.update',
        params: { id: project.projectId },
        body: { name: 'Changed' },
      };
      const apply = {
        ...read,
        context: { ...read.context, permission: 'operator.control' },
        body: { ...read.body, params: { name: 'devchain_operations_write', arguments: args } },
      };
      const update = api.storage.updateProject.bind(api.storage);
      const writes = jest
        .spyOn(api.storage, 'updateProject')
        .mockImplementationOnce(async (id, data) => {
          const saved = await update(id, data);
          if (cause === 'account change') user = 'signed-out';
          else await api.app.get(OperatorMcpAccessService).updateConfig({ publicEnabled: false });
          return saved;
        });
      expect(await call(apply)).toEqual({ op: 'error', code: 'outcome_unknown' });
      expect(writes).toHaveBeenCalledTimes(1);
      expect((await api.storage.getProject(project.projectId)).name).toBe('Changed');
    },
  );

  // The bridge goes on with the last accepted settings. This PC must not give more, and not less.
  describe('while a change waits for its proof', () => {
    let accepted: OperatorPermissionPolicy;
    let other: SeededRemoteProject;
    const access = () => api.app.get(OperatorMcpAccessService);
    const allow = (publicAllowlist: string[]) => access().updateConfig({ publicAllowlist });
    const move = (id: string, workspaceId: string) =>
      api.storage.updateProject(id, { workspaceId });

    beforeEach(async () => {
      await accept(await enable());
      other = seedSibling();
      client.reconcileOperatorLink();
      const both = await publication();
      await accept(both);
      accepted = both.permissionPolicy!;
    });

    /** Without a proof of Identity, the bridge keeps what it accepted. */
    async function refuse(
      frame: TunnelOperatorLinkSetFrame,
      reason: object = { waiting: 'identity' },
    ) {
      const result = { type: 'ctrl', v: 1, ctrl: 'operator_link_result', id: frame.id };
      send({ ...result, accepted: false, acceptedVersion: null, ...reason });
      const pong = once(socket, 'pong');
      socket.ping();
      await pong;
    }
    /** An app with these workspaces, or with the entire Home. */
    function app(ids: string[], { control = false, args = {}, clientIp = '192.0.2.1' } = {}) {
      const read = request(accepted, 'none');
      const selection = ids.length ? { kind: 'selected', workspaceIds: ids } : { kind: 'entire' };
      const name = control ? 'devchain_operations_write' : 'devchain_operations_read';
      return {
        ...read,
        clientIp,
        context: {
          ...read.context,
          permission: control ? 'operator.control' : 'operator.read',
          policy: { ...read.context.policy, approved: selection, effective: selection },
        },
        body: {
          ...read.body,
          params: { name, arguments: { operation: 'projects.list', ...args } },
        },
      };
    }
    async function projects(...ids: string[]) {
      const result = await call(app(ids));
      return result.op === 'response' ? result.projectAccess!.returnedProjectIds : result;
    }
    /** Updates that come while a call runs. */
    function watchUpdates() {
      const seen: TunnelOperatorLinkSetFrame[] = [];
      socket.on('message', (data) => {
        const frame = JSON.parse(String(data));
        if (frame.ctrl === 'operator_link_set') seen.push(frame);
      });
      return async (index: number, wait = 4_000) => {
        for (const end = Date.now() + wait; !seen[index]; ) {
          if (Date.now() > end) throw new Error('No link update ' + index);
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        return seen[index];
      };
    }
    /** The answer to a call while the owner works. */
    async function during(work: () => Promise<void>) {
      const list = api.storage.listProjects.bind(api.storage);
      // The owner works outside of the call of the app.
      const owner = AsyncResource.bind(work);
      jest.spyOn(api.storage, 'listProjects').mockImplementationOnce(async (options) => {
        await owner();
        return list(options);
      });
      return projects(project.workspaceId);
    }
    /** The address of the app is away for a moment. */
    async function flip() {
      await allow(['198.51.100.7']);
      await allow(['192.0.2.0/24']);
    }
    const setCode = (codeReadingEnabled: boolean) => access().updateConfig({ codeReadingEnabled });
    /** The owner works after the next call came in, and before it reads or writes. */
    function whileRunning(work: () => Promise<unknown>) {
      const resolver = api.app.get(OperatorTargetResolver);
      const resolve = resolver.resolve.bind(resolver);
      const owner = AsyncResource.bind(work);
      jest.spyOn(resolver, 'resolve').mockImplementationOnce(async (...input) => {
        await owner();
        return resolve(...input);
      });
    }
    const sorted = (...ids: string[]) => ids.sort();
    const stale = { op: 'error', code: 'stale' };

    it('keeps each project that an app had before and has now, and holds what is new', async () => {
      const [one, two] = [project.workspaceId, other.workspaceId];
      const [p1, p2] = [project.projectId, other.projectId];
      await move(p2, one);
      const check = async () => {
        expect(await projects(one)).toEqual([p1]);
        expect(await projects(two)).toEqual([]);
        expect(await projects(one, two)).toEqual(sorted(p1, p2));
        expect(await projects()).toEqual(sorted(p1, p2));
        const args = {
          operation: 'epics.get',
          target: { projectId: p2 },
          params: { id: other.rootEpicId },
        };
        expect(JSON.stringify(await call(app([one], { args })))).toContain(
          'OPERATOR_ACCESS_DENIED',
        );
      };
      const first = await publication();
      await check();
      // The seventh change in a minute, or an outage.
      await refuse(first);
      await check();
      api.sqlite.prepare("UPDATE project_workspaces SET name='Renamed' WHERE id=?").run(two);
      const added = seedRemoteProject(api.sqlite);
      api.sqlite.prepare('UPDATE projects SET workspace_id=? WHERE id=?').run(one, added.projectId);
      client.reconcileOperatorLink();
      const second = await publication();
      await check();
      await accept(second);
      accepted = second.permissionPolicy!;
      expect(await projects(one)).toEqual(sorted(p1, p2, added.projectId));
      expect(await projects()).toEqual(sorted(p1, p2, added.projectId));
    });

    it('never gives back what was away for a moment without a new proof', async () => {
      const [one, two] = [project.workspaceId, other.workspaceId];
      const p1 = project.projectId;
      const elsewhere = '198.51.100.7';
      const write = {
        operation: 'projects.update',
        params: { id: p1 },
        body: { description: 'by the app' },
      };
      const full = () => call(app([one], { control: true, args: write }));
      expect((await change(config(), true, true)).statusCode).toBe(200);
      const enabled = await publication();
      await accept(enabled);
      accepted = enabled.permissionPolicy!;
      expect(await full()).toMatchObject({ op: 'response' });

      expect((await change(config())).statusCode).toBe(200);
      const first = await publication();
      expect(await full()).toEqual(stale);
      expect((await change(config(), true, true)).statusCode).toBe(200);
      await move(p1, two);
      await move(p1, one);
      await allow([elsewhere]);
      expect(await projects(one)).toEqual(stale);
      await allow([]);
      const check = async () => {
        expect(await full()).toEqual(stale);
        expect(await projects(one)).toEqual(stale);
        expect(await call(app([one], { clientIp: elsewhere }))).toMatchObject({
          projectAccess: { returnedProjectIds: [] },
        });
      };
      await check();
      // The bridge accepts the first change now. The later ones still wait.
      await accept(first);
      accepted = first.permissionPolicy!;
      const newest = await publication();
      await check();
      await accept(newest);
      accepted = newest.permissionPolicy!;
      expect(await full()).toMatchObject({ op: 'response' });
      expect(await projects(one)).toEqual([p1]);
    });

    it('turns Full, a mode or Public access off at once, and on only with a proof', async () => {
      expect((await change(config(), true, true)).statusCode).toBe(200);
      const enabled = await publication();
      await accept(enabled);
      accepted = enabled.permissionPolicy!;
      await allow(['192.0.2.0/24']);
      const waiting = await publication();
      expect(await projects()).toHaveLength(2);
      expect(config().publicStatus).toBe('pending');
      expect((await change(config())).statusCode).toBe(200);
      expect(await call(app([], { control: true }))).toEqual(stale);
      expect(await projects()).toHaveLength(2);
      expect((await change(config(), true, true)).statusCode).toBe(409);
      expect((await change(config(), false)).statusCode).toBe(200);
      expect(await projects()).toEqual(stale);
      expect((await change(config())).statusCode).toBe(409);
      await access().updateConfig({ publicEnabled: false });
      const off = await publication();
      expect(off.publicEnabled).toBe(false);
      await access().updateConfig({ publicEnabled: true });
      expect(await projects()).toEqual(stale);
      await accept(waiting);
      expect(await projects()).toEqual(stale);
    });

    it('lets a call end if each change allows it, and stops it otherwise', async () => {
      const update = watchUpdates();
      const own = [project.projectId];
      expect(await during(async () => void (await allow(['192.0.2.0/24'])))).toEqual(own);
      const first = await update(0);
      expect(await during(() => accept(first))).toEqual(own);
      accepted = first.permissionPolicy!;
      expect(await during(async () => void (await setCode(false)))).toEqual(own);
      expect(await during(flip)).toMatchObject({ op: 'error' });
    });

    it('ends only a running read of code when code reading goes off, and saves a running write', async () => {
      expect((await change(config(), true, true)).statusCode).toBe(200);
      const full = await publication();
      await accept(full);
      accepted = full.permissionPolicy!;
      const update = watchUpdates();
      whileRunning(() => setCode(false));
      const code = { operation: 'code.get-tree', body: { projectId: project.projectId } };
      expect(await call(app([], { args: code }))).toMatchObject({ op: 'error' });
      await accept(await update(0));
      await setCode(true);
      await accept(await update(1));
      accepted = (await update(1)).permissionPolicy!;

      whileRunning(() => setCode(false));
      const args = {
        operation: 'projects.update',
        params: { id: project.projectId },
        body: { description: 'by the app' },
      };
      expect(await call(app([], { control: true, args }))).toMatchObject({
        op: 'response',
        status: 200,
      });
      expect((await api.storage.getProject(project.projectId)).description).toBe('by the app');
    });

    it('stops a running call for what ended after a newer state was accepted', async () => {
      const update = watchUpdates();
      await allow(['192.0.2.0/24']);
      const accepting = async () => accept(await update(0));
      const ended = await during(async () => {
        await accepting();
        await flip();
      });
      expect(ended).toMatchObject({ op: 'error' });
    });

    it('gives a call that already runs no project that nobody confirmed', async () => {
      const [one, two] = [project.workspaceId, other.workspaceId];
      const resolver = api.app.get(OperatorTargetResolver);
      const resolve = resolver.resolve.bind(resolver);
      const read = async (work: () => Promise<unknown>) => {
        // The owner works after this call came in and before its check of the project.
        const owner = AsyncResource.bind(work);
        jest.spyOn(resolver, 'resolve').mockImplementationOnce(async (...input) => {
          await owner();
          return resolve(...input);
        });
        const args = {
          operation: 'epics.get',
          target: { projectId: other.projectId },
          params: { id: other.rootEpicId },
        };
        return JSON.stringify(await call(app([one], { args })));
      };
      const denied = 'OPERATOR_ACCESS_DENIED';
      const update = watchUpdates();
      expect(await read(() => move(other.projectId, one))).toContain(denied);
      const first = await update(0);
      // Its answer comes while the call runs. The next call may read the project.
      const during = await read(async () => {
        await accept(first);
        accepted = first.permissionPolicy!;
      });
      expect(during).toContain(denied);
      expect(await read(async () => undefined)).toContain(other.rootEpicId);
      const back = async () => {
        await move(other.projectId, two);
        await move(other.projectId, one);
      };
      expect(await read(back)).toContain(denied);
    });

    it('shows a new project to the write that made it, and to a running read of nobody', async () => {
      expect((await change(config(), true, true)).statusCode).toBe(200);
      const enabled = await publication();
      await accept(enabled);
      accepted = enabled.permissionPolicy!;
      const create = (name: string) =>
        api.storage.createProject({
          name,
          description: null,
          rootPath: '/tmp/' + name,
          isTemplate: false,
          workspaceId: project.workspaceId,
        });
      jest
        .spyOn(api.app.get(ProjectsService), 'createFromTemplate')
        .mockImplementationOnce(async () => ({ projectId: (await create('own')).id }) as never);
      const args = {
        operation: 'projects.create-from-template',
        body: { name: 'own', rootPath: '/tmp/own', slug: 'x', workspaceId: project.workspaceId },
      };
      const own = await call(app([project.workspaceId], { control: true, args }));
      expect(own).toMatchObject({ op: 'response', status: 200 });
      expect(own).toHaveProperty('projectAccess.returnedProjectIds.length', 1);
      const resolver = api.app.get(OperatorTargetResolver);
      const owner = AsyncResource.bind(() => create('owner'));
      jest.spyOn(resolver, 'resolve').mockImplementationOnce(async () => {
        await owner();
        return { kind: 'home' };
      });
      expect(await projects()).toEqual(sorted(project.projectId, other.projectId));
    });

    it('goes on with an update that the bridge accepted while a removed helper replaced it', async () => {
      const settings = api.app.get(SettingsService);
      const helper = {
        kid: 'a'.repeat(32),
        publicKey: Buffer.alloc(32, 1).toString('base64url'),
        label: 'laptop',
        approvedAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
      };
      const helpers = (approvedHelpers: (typeof helper)[]) =>
        settings.updateOperatorMcpSettings((current) => ({ ...current, approvedHelpers }));
      await helpers([helper]);
      await accept(await publication());
      await allow(['192.0.2.0/24']);
      const first = await publication();
      await helpers([]);
      const second = await publication();
      expect(second.helperKids).toEqual([]);
      const own = other.workspaceId;
      await move(other.projectId, project.workspaceId);
      await move(other.projectId, own);
      await accept(first);
      accepted = first.permissionPolicy!;
      // The minute has no proof left for the second one.
      const update = watchUpdates();
      await refuse(second);
      // The project that was away has an own update.
      await refuse(await update(0));
      expect(await projects()).toHaveLength(2);
      // This project was away since the accepted update, so an app with one workspace waits.
      expect(await projects(own)).toEqual([]);
      expect(await call(app([], { clientIp: '198.51.100.7' }))).toEqual(stale);

      // A helper that was away waits for the bridge too, also if the bridge does not mark its call.
      const sealed = jest.spyOn(api.app.get(TunnelOperatorService), 'handleSealed');
      const waits = async () => {
        const { kid: helperKid } = helper;
        const recipient = 'home';
        send({
          type: 'operator_sealed',
          v: 1,
          id: randomUUID(),
          clientIp: null,
          frame: { v: 1, op: 'call', rid: 'A'.repeat(22), helperKid, recipient, envelope: {} },
        });
        await next('operator_sealed');
        return sealed.mock.lastCall![2]();
      };
      await helpers([helper]);
      expect(await waits()).toBe(true);
      const last = await update(1);
      expect(last.helperKids).toEqual([helper.kid]);
      await accept(last);
      expect(await waits()).toBe(false);
    });

    const readsCode = async (options = {}) => {
      const args = { operation: 'code.get-tree', body: { projectId: project.projectId } };
      const result = await call(app([project.workspaceId], { ...options, args }));
      if (result.op !== 'response') throw new Error('Expected HTTP result');
      return !JSON.parse(result.body!).result.isError;
    };

    it('reads code only after the bridge accepted the switch', async () => {
      const read = readsCode;
      expect(await read()).toBe(true);
      await access().updateConfig({ codeReadingEnabled: false });
      const off = await publication();
      expect(await read()).toBe(false);
      await accept(off);
      accepted = off.permissionPolicy!;
      await access().updateConfig({ codeReadingEnabled: true });
      const on = await publication();
      expect(await read()).toBe(false);
      expect(await projects()).toHaveLength(2);
      await accept(on);
      accepted = on.permissionPolicy!;
      expect(await read()).toBe(true);
    });

    describe('a right that was away for a moment', () => {
      let update: ReturnType<typeof watchUpdates>;
      const waits = { publicStatus: 'pending', publicPublishState: 'pending' };
      const works = { publicStatus: 'active', publicPublishState: 'accepted' };
      const confirm = async (frame: TunnelOperatorLinkSetFrame) => {
        await accept(frame);
        if (frame.permissionPolicy) accepted = frame.permissionPolicy;
      };
      const noUpdate = async (index: number) => {
        await expect(update(index, 100)).rejects.toThrow('No link update');
      };
      const flipCode = async () => {
        await setCode(false);
        await setCode(true);
      };
      /** Call it before an update. The result ends the time limit of this update. */
      const watchLimit = () => {
        const timers = jest.spyOn(globalThis, 'setTimeout');
        return () => {
          const [end] = timers.mock.calls.filter(([, ms]) => ms === 20_000).at(-1)!;
          timers.mockRestore();
          end();
        };
      };
      /** The same settings again, so only the ID is another one. */
      const again = ({ id: _id, ...content }: TunnelOperatorLinkSetFrame) =>
        expect.objectContaining(content);
      /** The same settings with a version that was never there. */
      const expectRenewed = (
        now: TunnelOperatorLinkSetFrame,
        first: TunnelOperatorLinkSetFrame,
      ) => {
        const { publicEnabled, linkHash, tokenSha256, members, helperKids } = first;
        expect(now).toMatchObject({ publicEnabled, linkHash, tokenSha256, members, helperKids });
        expect(now.progressPolicy!.assignments).toEqual(first.progressPolicy!.assignments);
        expect(now.version).not.toBe(first.version);
      };

      beforeEach(() => {
        update = watchUpdates();
      });

      it.each<[string, () => Promise<unknown>]>([
        ['code reading on', () => setCode(true)],
        ['one more address', () => allow(['192.0.2.0/24', '198.51.100.7'])],
      ])('reads code only after an own update, while %s waits', async (what, begin) => {
        if (what === 'code reading on') await setCode(false);
        else await allow(['192.0.2.0/24']);
        await confirm(await update(0));
        await begin();
        const first = await update(1);
        await flipCode();
        await noUpdate(2);

        await confirm(first);
        const second = await update(2);
        expectRenewed(second, first);
        expect(config()).toMatchObject(waits);
        expect(await readsCode()).toBe(false);
        // Everything else goes on, also the address that waited and the live counts.
        expect(await projects()).toHaveLength(2);
        const { policy } = api.app.get(OperatorMcpTunnelStatus).getAcceptedProgress()!;
        expect(policy).toEqual(first.progressPolicy);
        if (what === 'one more address')
          expect(await call(app([], { clientIp: '198.51.100.7' }))).toMatchObject({ status: 200 });

        await confirm(second);
        expect(config()).toMatchObject(works);
        expect(await readsCode()).toBe(true);
        expect(await projects()).toHaveLength(2);
        client.reconcileOperatorLink();
        await noUpdate(3);
      });

      it('sends one more update while the bridge waits for Identity, and then waits as before', async () => {
        await setCode(false);
        await confirm(await update(0));
        await setCode(true);
        await flipCode();
        await refuse(await update(1));
        await refuse(await update(2));
        await noUpdate(3);
        expect(config()).toMatchObject(waits);
        client.reconcileOperatorLink();
        await refuse(await update(3));
        await noUpdate(4);
        // A second loss while the update for the first one waits.
        client.reconcileOperatorLink();
        const waiting = await update(4);
        await flipCode();
        await refuse(waiting);
        await refuse(await update(5));
        await noUpdate(6);
        expect(await readsCode()).toBe(false);

        send({ type: 'relay_auth', v: 1, kind: 'result', ok: true });
        const newest = await update(6);
        expect(config()).toMatchObject(waits);
        await confirm(newest);
        expect(config()).toMatchObject(works);
        expect(await readsCode()).toBe(true);
        await noUpdate(7);
      });

      it('does not count a late answer for a right that was away before it', async () => {
        await setCode(false);
        await confirm(await update(0));
        const endLimit = watchLimit();
        await setCode(true);
        const first = await update(1);
        await flipCode();
        await noUpdate(2);
        endLimit();
        const second = await update(2);
        expectRenewed(second, first);
        await confirm(first);
        expect(config()).toMatchObject(waits);
        expect(await readsCode()).toBe(false);
        expect(await projects()).toHaveLength(2);
        await confirm(second);
        expect(config()).toMatchObject(works);
        expect(await readsCode()).toBe(true);
        await noUpdate(3);
      });

      it('waits with code reading on again after a late answer for "off"', async () => {
        const endLimit = watchLimit();
        await setCode(false);
        const first = await update(0);
        endLimit();
        await noUpdate(1);
        client.reconcileOperatorLink();
        const second = await update(1);
        expect(second).toEqual(again(first));
        await confirm(first);
        await setCode(true);
        expect(config()).toMatchObject(waits);
        expect(await readsCode()).toBe(false);
        await confirm(second);
        await confirm(await update(2));
        expect(config()).toMatchObject(works);
        expect(await readsCode()).toBe(true);
        await noUpdate(3);
      });

      it.each<[string, () => Promise<unknown>, () => Promise<unknown>]>([
        ['code reading', () => setCode(false), () => setCode(true)],
        [
          'Public access',
          () => access().updateConfig({ publicEnabled: false }),
          () => access().updateConfig({ publicEnabled: true }),
        ],
      ])('waits with %s that was away while Home stored the new rights', async (what, off, on) => {
        const link = api.app.get(OperatorPublicLinkService);
        const save = link.savePermissionHead.bind(link);
        let stored = () => {};
        const storing = new Promise<void>((resolve) => (stored = resolve));
        jest.spyOn(link, 'savePermissionHead').mockImplementationOnce(async (...head) => {
          await storing;
          return save(...head);
        });
        await allow(['192.0.2.0/24']);
        await off();
        await on();
        await allow([]);
        await noUpdate(0);
        expect(config()).toMatchObject(waits);
        stored();
        const only = await update(0);
        expect(config()).toMatchObject(waits);
        if (what === 'code reading') expect(await readsCode()).toBe(false);
        await refuse(only, { acceptedVersion: only.version });
        expect(config()).toMatchObject(waits);
        client.reconcileOperatorLink();
        await confirm(await update(1));
        expect(config()).toMatchObject(works);
        if (what === 'code reading') expect(await readsCode()).toBe(true);
        await noUpdate(2);
      });

      it('announces again after a refusal, and shows the waiting right until then', async () => {
        await setCode(false);
        await confirm(await update(0));
        await setCode(true);
        const first = await update(1);
        await flipCode();
        await confirm(first);
        const { version: acceptedVersion } = first;
        for (const index of [2, 3]) {
          await refuse(await update(index), { acceptedVersion });
          await noUpdate(index + 1);
          expect(config()).toMatchObject(waits);
          expect(await projects()).toEqual(stale);
          client.reconcileOperatorLink();
        }
        await confirm(await update(4));
        expect(config()).toMatchObject(works);
        expect(await readsCode()).toBe(true);
        await noUpdate(5);
      });

      it('shows the waiting right while off and on both wait for Identity', async () => {
        await setCode(false);
        await refuse(await update(0));
        await setCode(true);
        await refuse(await update(1));
        expect(await readsCode()).toBe(false);
        expect(config()).toMatchObject(waits);
        client.reconcileOperatorLink();
        await confirm(await update(2));
        expect(config()).toMatchObject(works);
        expect(await readsCode()).toBe(true);
      });

      describe('each kind of right', () => {
        let remoteId: string;
        let unknownId: string;
        const bindProject = async () => {
          const { projectId } = other;
          await api.storage.createRemoteProjectBinding({ projectId, remoteId });
          await api.storage.updateRemoteProjectBinding(projectId, { state: 'remote' });
        };
        /** Of a VM without a relay login, which the bridge does not know. */
        const certify = (tls: typeof fixtureTls) =>
          api.storage.updateRemoteTlsCertificate(unknownId, tls.cert);
        const setFull = (full: boolean) => change(config(), true, full);
        const token = (tokenAccessEnabled: boolean) =>
          access().updateConfig({ tokenAccessEnabled });
        const setConfirm = (confirmDestructive: boolean) =>
          access().updateConfig({ confirmDestructive });
        type Work = () => Promise<unknown>;
        const nothing = async () => undefined;
        const appsWait = { ...works, publicPermissionsPublishState: 'pending' };
        let sent: number;
        /** The bridge accepts every update. Gives the number of the next one. */
        async function settle() {
          client.reconcileOperatorLink();
          for (;;) {
            const frame = await update(sent, 50).catch(() => undefined);
            if (!frame) return sent;
            sent++;
            await confirm(frame);
          }
        }

        beforeEach(async () => {
          sent = 0;
          const createVm = async (name: string, address: string) =>
            (
              await api.storage.createRemote({
                name,
                baseUrl: 'https://' + address,
                kind: 'address',
                tlsCertificate: fixtureTls.cert,
              })
            ).id;
          remoteId = await createVm('VM', '192.0.2.8');
          unknownId = await createVm('Unknown VM', '192.0.2.9');
          await api.app
            .get(OperatorPublicLinkService)
            .confirmVmBinding(
              remoteId,
              certificateFingerprint(fixtureTls.cert),
              { cloudInstanceId: randomUUID() },
              () => true,
            );
          await bindProject();
          await access().replaceToken({});
          await token(true);
          await setConfirm(false);
        });

        it.each<[string, object, Work, Work, Work]>([
          ['confirmation off', waits, nothing, () => setConfirm(true), () => setConfirm(false)],
          [
            'an address',
            waits,
            () => allow(['192.0.2.0/24', '198.51.100.7']),
            () => allow(['192.0.2.0/24']),
            () => allow(['192.0.2.0/24', '198.51.100.7']),
          ],
          ['every address', waits, nothing, () => allow(['192.0.2.0/24']), () => allow([])],
          ['the link', waits, nothing, () => token(false), () => token(true)],
          ['Full', appsWait, () => setFull(true), () => setFull(false), () => setFull(true)],
          ['the apps', appsWait, nothing, () => change(config(), false), () => change(config())],
          [
            'a project of a workspace',
            appsWait,
            nothing,
            () => move(project.projectId, other.workspaceId),
            () => move(project.projectId, project.workspaceId),
          ],
          ['a VM', waits, nothing, () => certify(otherTls), () => certify(fixtureTls)],
          [
            'a project of a VM',
            waits,
            nothing,
            () => api.storage.deleteRemoteProjectBinding(other.projectId),
            bindProject,
          ],
        ])('announces %s again', async (_name, waiting, start, takeAway, giveBack) => {
          await settle();
          await start();
          const index = await settle();
          await api.storage.createProjectWorkspace('New');
          const first = await update(index);
          expect(config()).toMatchObject(works);
          await takeAway();
          await giveBack();
          expect(config()).toMatchObject(waiting);
          await confirm(first);
          const second = await update(index + 1);
          // The rights of apps have an own revision.
          if (waiting === waits) expectRenewed(second, first);
          else expect(second.version).toBe(first.version);
          expect(second.permissionPolicy!.projects).toEqual(first.permissionPolicy!.projects);
          expect(config()).toMatchObject(waiting);
          await refuse(second);
          expect(config()).toMatchObject(waiting);
          client.reconcileOperatorLink();
          await refuse(await update(index + 2), { acceptedVersion: first.version });
          expect(config()).toMatchObject(waiting);
          client.reconcileOperatorLink();
          await confirm(await update(index + 3));
          expect(config()).toMatchObject({ ...works, publicPermissionsPublishState: 'accepted' });
          await noUpdate(index + 4);
        });

        it.each<[string, Work, Work]>([
          ['code reading', () => setCode(false), () => setCode(true)],
          ['a VM', () => certify(otherTls), () => certify(fixtureTls)],
        ])('announces %s again also without apps', async (_name, takeAway, giveBack) => {
          expect((await change(config(), false)).statusCode).toBe(200);
          const index = await settle();
          await allow(['192.0.2.0/24']);
          const first = await update(index);
          await takeAway();
          await giveBack();
          await confirm(first);
          const refused = await update(index + 1);
          expectRenewed(refused, first);
          expect(config()).toMatchObject(waits);
          await refuse(refused, { acceptedVersion: first.version });
          expect(config()).toMatchObject(waits);
          client.reconcileOperatorLink();
          await refuse(await update(index + 2));
          expect(config()).toMatchObject(waits);
          client.reconcileOperatorLink();
          await confirm(await update(index + 3));
          expect(config()).toMatchObject(works);
          client.reconcileOperatorLink();
          await noUpdate(index + 4);
        });

        // Neither the version nor the rights of apps show that this VM waits.
        const setHelpers = (...seeds: string[]) =>
          api.app.get(SettingsService).updateOperatorMcpSettings((current) => ({
            ...current,
            approvedHelpers: seeds.map((seed) => ({
              kid: seed.repeat(32),
              publicKey: Buffer.alloc(32, seed).toString('base64url'),
              label: seed,
              approvedAt: new Date(0).toISOString(),
              lastSeenAt: new Date(0).toISOString(),
            })),
          }));
        const cloudInstanceId = randomUUID();
        const signVm = async (signedIn: boolean) => {
          await api.app
            .get(OperatorPublicLinkService)
            .confirmVmBinding(
              remoteId,
              certificateFingerprint(fixtureTls.cert),
              { cloudInstanceId: signedIn ? cloudInstanceId : null },
              () => true,
            );
          client.reconcileOperatorLink();
        };
        const setPublic = (publicEnabled: boolean) => access().updateConfig({ publicEnabled });
        const version = () => config().publicVersion!;
        /** Home knows only what it saved. */
        const restart = async () => {
          client.handleCloudDisconnected();
          const before = version();
          const saved = () =>
            new OperatorPublicLinkService(
              new SettingsService(api.app.get(DB_CONNECTION), api.app.get(EventEmitter2)),
              api.storage,
            ).read().version;
          // The save waits for its turn.
          for (let n = 0; n < 50 && saved() !== before; n++)
            await new Promise((resolve) => setTimeout(resolve, 5));
          Object.assign(api.app.get(OperatorPublicLinkService), { salt: undefined });
          Object.assign(client, { knownAccess: new Map() });
          jest
            .spyOn(client as unknown as { connect(): void }, 'connect')
            .mockImplementationOnce(() => undefined);
          client.onModuleInit();
        };
        const reconnect = async () => {
          const first = await connect();
          update = watchUpdates();
          sent = 0;
          await confirm(first);
        };

        // Without the new version, the bridge and a VM cannot tell these settings from the old ones.
        describe.each<[string, Work, Work]>([
          ['Public access', () => setPublic(false), () => setPublic(true)],
          ['code reading', () => setCode(false), () => setCode(true)],
          ['confirmation off', () => setConfirm(true), () => setConfirm(false)],
          [
            'an address',
            () => allow(['192.0.2.0/24']),
            () => allow(['192.0.2.0/24', '198.51.100.7']),
          ],
          ['a helper', () => setHelpers(), () => setHelpers('a')],
          ['the link', () => token(false), () => token(true)],
          ['a VM', () => signVm(false), () => signVm(true)],
          ['the certificate of a VM', () => certify(otherTls), () => certify(fixtureTls)],
          [
            'a project of a VM',
            () => api.storage.deleteRemoteProjectBinding(other.projectId),
            bindProject,
          ],
        ])('the version after %s was away', (name, takeAway, giveBack) => {
          let accepted: string;
          let away: string;
          /** The bridge gets these two outside of the version. */
          const isOutside = ['the certificate of a VM', 'a project of a VM'].includes(name);
          beforeEach(async () => {
            await signVm(true);
            await allow(['192.0.2.0/24', '198.51.100.7']);
            await setHelpers('a');
            await settle();
            accepted = version();
          });
          const expectNew = async () => {
            const renewed = version();
            expect(renewed).not.toBe(accepted);
            expect(away === accepted).toBe(isOutside);
            expect(renewed).not.toBe(away);
            expect(config()).toMatchObject(waits);
            // One new version for each loss.
            client.reconcileOperatorLink();
            expect([version(), access().getPublicLink()]).toEqual([
              renewed,
              expect.objectContaining({ publicVersion: renewed }),
            ]);
            return renewed;
          };

          it('is a new one while the bridge does not answer or an update for apps waits', async () => {
            await takeAway();
            away = version();
            await giveBack();
            const first = await expectNew();
            await settle();
            expect(version()).toBe(first);
            expect(config()).toMatchObject(works);

            // Public access off also ends the apps.
            if (name === 'Public access') await change(config());
            await settle();
            accepted = first;
            await api.storage.createProjectWorkspace('New');
            await update(sent);
            await takeAway();
            away = version();
            await giveBack();
            const second = await expectNew();
            await settle();
            expect(version()).toBe(second);
            expect(config()).toMatchObject(works);
          });

          it('is a new one also without a connection, and after a restart', async () => {
            client.handleCloudDisconnected();
            // Nobody reads the settings in between.
            await takeAway();
            await giveBack();
            const first = version();
            expect(first).not.toBe(accepted);
            await restart();
            expect(version()).toBe(first);
            await reconnect();
            await settle();
            expect(version()).toBe(first);
            expect(config()).toMatchObject(works);

            // Off in one connection and on in the next one.
            accepted = first;
            await takeAway();
            await update(sent);
            away = version();
            client.handleCloudDisconnected();
            await giveBack();
            expect([accepted, away]).not.toContain(version());
          });

          it.each([true, false])(
            'is a new one after a restart in between (connection: %s)',
            async (connected) => {
              if (!connected) client.handleCloudDisconnected();
              await takeAway();
              if (connected) await update(sent);
              away = version();
              await restart();
              expect(version()).toBe(away);
              await giveBack();
              // Nothing in the version shows this loss, so the public link and helpers went on.
              expect(version() === accepted).toBe(isOutside);
              expect(version() === away).toBe(isOutside);
            },
          );

          it('is a new one if the answer of the bridge got lost', async () => {
            await takeAway();
            await settle();
            await giveBack();
            const { version: lost } = await update(sent);
            client.handleCloudDisconnected();
            await takeAway();
            await giveBack();
            expect(version()).not.toBe(lost);
          });

          it('costs no more updates if the bridge accepted the change in between', async () => {
            const start = sent;
            await takeAway();
            await settle();
            await giveBack();
            await settle();
            expect(sent - start).toBe(2);
            expect(version() === accepted).toBe(isOutside);
            expect(config()).toMatchObject(works);
          });
        });

        it.each([
          ['keeps the version if the bridge still has the settings of before', 'waiting'],
          ['gives a new version if the bridge does not know what it has', 'unknown'],
          ['gives a new version if no answer came', 'none'],
        ])('%s: an address is added and removed again', async (_name, answer) => {
          await allow(['192.0.2.0/24']);
          await settle();
          const accepted = version();
          await allow(['192.0.2.0/24', '198.51.100.7']);
          const more = await update(sent);
          expect(more.version).not.toBe(accepted);
          if (answer === 'none') client.handleCloudDisconnected();
          else {
            const acceptedVersion = answer === 'waiting' ? accepted : null;
            await refuse(more, { waiting: 'identity', acceptedVersion });
          }
          await allow(['192.0.2.0/24']);
          expect(version() === accepted).toBe(answer === 'waiting');
          expect(version()).not.toBe(more.version);
          const back = version();
          client.handleCloudDisconnected();
          await reconnect();
          await settle();
          expect(version()).toBe(back);
        });

        it('gives a new version if the bridge did not know two times what it stored', async () => {
          await setCode(false);
          await settle();
          await setCode(true);
          const first = await update(sent);
          await refuse(first);
          client.reconcileOperatorLink();
          const second = await update(sent + 1);
          expect(second).toEqual(again(first));
          await refuse(second);
          await setCode(false);
          await setCode(true);
          expect(version()).not.toBe(first.version);
        });

        it('knows what the bridge accepted last when a name comes back', async () => {
          const rename = (name: string) => api.storage.updateRemoteName(remoteId, name);
          await signVm(true);
          await settle();
          const accepted = version();
          const endLimit = watchLimit();
          await rename('Renamed');
          const first = await update(sent);
          endLimit();
          await rename('VM');
          const second = await update(sent + 1);
          expect(second.version).toBe(accepted);
          await confirm(first);
          await confirm(second);
          await api.storage.deleteRemoteProjectBinding(other.projectId);
          expect(version()).toBe(accepted);
          await bindProject();
          expect(version()).not.toBe(accepted);
        });

        it('shows a new version when a VM signed out and in between two reads of the page', async () => {
          await signVm(true);
          await settle();
          const accepted = version();
          const bind = (id: string | null) =>
            api.app
              .get(OperatorPublicLinkService)
              .confirmVmBinding(
                remoteId,
                certificateFingerprint(fixtureTls.cert),
                { cloudInstanceId: id },
                () => true,
              );
          await bind(null);
          expect(version()).not.toBe(accepted);
          await bind(cloudInstanceId);
          expect(version()).not.toBe(accepted);
        });

        it('lets the user go on with the version of the page after a loss', async () => {
          await settle();
          await allow(['192.0.2.0/24']);
          const first = await update(sent++);
          await flipCode();
          const page = config();
          await confirm(first);
          expect((await change(page, false)).statusCode).toBe(200);
        });

        it('lets the page save again with the version of the last answer', async () => {
          await settle();
          const less = await setCode(false);
          expect((await change(less, false)).statusCode).toBe(200);
          const off = await setPublic(false);
          const { statusCode } = await api.app.inject({
            method: 'POST',
            url: '/api/operator-mcp/enable-public',
            payload: {
              method: 'encrypted-only',
              expectedStoppedAt: off.publicStoppedAt,
              expectedPublicVersion: off.publicVersion,
              expectedProgressSupported: off.publicProgressSupported,
            },
          });
          expect(statusCode).toBe(201);
        });

        it('gives one new version when a change that somebody saw was not saved', async () => {
          await settle();
          const accepted = version();
          const seen: string[] = [];
          const work = new TransactionRunner(api.sqlite).runImmediateQueued(() => {
            api.sqlite
              .prepare(
                "UPDATE settings SET value=json_set(value,'$.codeReadingEnabled',json('false')) WHERE key='operatorMcp'",
              )
              .run();
            seen.push(version());
            throw new Error('Not saved');
          });
          await expect(work).rejects.toThrow('Not saved');
          const back = version();
          expect(new Set([accepted, ...seen, back]).size).toBe(3);
          expect(config()).toMatchObject({ ...waits, codeReadingEnabled: true });
          await settle();
          expect(version()).toBe(back);
          expect(config()).toMatchObject(works);
          expect(await readsCode()).toBe(true);
        });

        it('waits with Public access off that gets no answer in time', async () => {
          const index = await settle();
          await allow(['192.0.2.0/24']);
          const first = await update(index);
          await setCode(false);
          await setCode(true);
          await confirm(first);
          await update(index + 1);
          const endLimit = watchLimit();
          await access().updateConfig({ publicEnabled: false });
          const off = await update(index + 2);
          endLimit();
          expect(config().publicPublishState).toBe('pending');
          client.reconcileOperatorLink();
          const second = await update(index + 3);
          expect(second).toEqual(again(off));
          await refuse(second, {});
          expect(config().publicPublishState).toBe('accepted');
        });

        it('gives an app no project that moved away and back before an own update', async () => {
          const index = await settle();
          const own = [project.projectId];
          expect(await projects(project.workspaceId)).toEqual(own);
          await allow(['192.0.2.0/24']);
          const first = await update(index);
          await move(project.projectId, other.workspaceId);
          await move(project.projectId, project.workspaceId);
          await confirm(first);
          expect(await projects(project.workspaceId)).toEqual([]);
          await confirm(await update(index + 1));
          expect(await projects(project.workspaceId)).toEqual(own);
          await noUpdate(index + 2);
        });
      });
    });

    /** One read of each kind of caller, over the real tunnel or at this computer. */
    async function openAll(protocol: 'legacy' | 'modern') {
      const receiver = await api.app.get(E2eeKeypairService).getOrCreate();
      const helper = fromX25519PrivateKey(randomBytes(32));
      const { token } = await access().replaceToken({});
      await access().updateConfig({ tokenAccessEnabled: true, remoteEnabled: true });
      const { linkId } = access().getPublicLink();
      const now = new Date().toISOString();
      await api.app.get(SettingsService).updateOperatorMcpSettings((current) => ({
        ...current,
        approvedHelpers: [
          {
            kid: helper.kid,
            publicKey: bytesToBase64Url(helper.publicKey),
            label: 'laptop',
            approvedAt: now,
            lastSeenAt: now,
          },
        ],
      }));
      await accept(await publication());
      const ready = await publication();
      await accept(ready);
      accepted = ready.permissionPolicy!;

      const key = deriveOperatorSharedKey(helper.privateKey, receiver.publicKey);
      const crypto = new CryptoEnvelopeService(
        { resolveSealKey: () => ({ kid: helper.kid, key }), getKeyById: () => key },
        randomBytes,
      );
      const mcp = (args: object, effect = 'read', id = 1) => {
        const name = 'devchain_operations_' + effect;
        const meta = {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        };
        const modern = protocol === 'modern';
        return {
          headers: {
            ...app([]).headers,
            ...(modern && {
              'mcp-protocol-version': '2026-07-28',
              'mcp-method': 'tools/call',
              'mcp-name': name,
            }),
          },
          body: {
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: { name, arguments: args, ...(modern && { _meta: meta }) },
          },
        };
      };
      const outcome = (status: number, body: string) => {
        if (status !== 200) return body ? JSON.parse(body).code : status;
        const read = ({
          result,
        }: {
          result: { isError?: boolean; content: { text: string }[] };
        }) => (result.isError ? JSON.parse(result.content[0].text).code : 'ok');
        const answer = JSON.parse(body);
        return Array.isArray(answer) ? answer.sort((a, b) => a.id - b.id).map(read) : read(answer);
      };
      /** Only the old protocol has batches. */
      const batch = (read: object, write: object) => ({
        headers: mcp(read).headers,
        body: [mcp(read).body, mcp(write, 'write', 2).body],
      });
      const oauth = async (args: object) => {
        const { headers, body } = mcp(args);
        const result = await call({ ...app([]), headers, body });
        if (result.op === 'peers') return result.op;
        return result.op === 'error' ? result.code : outcome(result.status, result.body!);
      };
      const sendLink = async ({ headers, body }: { headers: object; body: object }) => {
        send({
          type: 'operator',
          v: 1,
          id: randomUUID(),
          linkHash: createHash('sha256').update(linkId!).digest('hex'),
          clientIp: '192.0.2.1',
          headers: { ...headers, authorization: 'Bearer ' + token },
          body,
        });
        const answer = await next('operator');
        return outcome(answer.status, answer.body);
      };
      const sendSealed = async (message: object) => {
        const route = {
          op: 'call',
          rid: generateOperatorRequestId(randomBytes),
          recipient: 'home',
        } as const;
        const envelope = await crypto.seal(
          { ts: Date.now(), ...message },
          operatorRequestContext(home, route),
        );
        const frame = { v: 1, ...route, helperKid: helper.kid, envelope };
        send({ type: 'operator_sealed', v: 1, id: randomUUID(), clientIp: null, frame });
        const { status, body } = await next('operator_sealed');
        if (status !== 200) return status;
        const answer = (await crypto.open(body, operatorAnswerContext(home, route))) as {
          code?: string;
          status: number;
          body: string;
        };
        return answer.code ?? outcome(answer.status, answer.body);
      };
      const link = (args: object, effect?: string) => sendLink(mcp(args, effect));
      const sealed = (args: object, effect?: string) => sendSealed(mcp(args, effect));
      const direct = async (url: string, args: object, authorization?: string) => {
        const { headers, body } = mcp(args);
        const answer = await api.app.inject({
          method: 'POST',
          url,
          headers: { ...headers, host: '127.0.0.1', ...(authorization && { authorization }) },
          payload: body,
        });
        return outcome(answer.statusCode, answer.body);
      };
      const proxy = (args: object) => direct('/operator-remote/mcp', args, 'Bearer ' + token);
      const readAll = async (args: object) => ({
        app: await oauth(args),
        link: await link(args),
        helper: await sealed(args),
        local: await direct('/operator/mcp', args),
        proxy: await proxy(args),
      });
      return Object.assign(readAll, {
        link,
        helper: sealed,
        proxy,
        batch: {
          link: (read: object, write: object) => sendLink(batch(read, write)),
          helper: (read: object, write: object) => sendSealed(batch(read, write)),
        },
      });
    }
    const dropHelpers = () =>
      api.app
        .get(SettingsService)
        .updateOperatorMcpSettings((current) => ({ ...current, approvedHelpers: [] }));
    async function flipHelpers() {
      const settings = api.app.get(SettingsService);
      const { approvedHelpers } = settings.getOperatorMcpSettings();
      await dropHelpers();
      await settings.updateOperatorMcpSettings((current) => ({ ...current, approvedHelpers }));
    }
    /** Only the user at this computer and an own HTTPS proxy do not need the bridge. */
    const all = { app: 'ok', link: 'ok', helper: 'ok', local: 'ok', proxy: 'ok' };
    const waits = {
      ...all,
      app: 'OPERATOR_ACCESS_DENIED',
      link: 'ACCESS_CHANGE_WAITS',
      helper: 'ACCESS_CHANGE_WAITS',
    };

    it.each(['legacy', 'modern'] as const)(
      'gives code to no caller of the bridge before the switch is accepted (%s MCP)',
      async (protocol) => {
        const read = await openAll(protocol);
        const update = watchUpdates();
        const code = () =>
          read({ operation: 'code.get-tree', body: { projectId: project.projectId } });
        expect(await code()).toEqual(all);
        const toggle = (codeReadingEnabled: boolean) =>
          access().updateConfig({ codeReadingEnabled });

        await toggle(false);
        const disabled = 'CODE_READING_DISABLED';
        const off = {
          app: 'OPERATOR_ACCESS_DENIED',
          link: disabled,
          helper: disabled,
          local: disabled,
          proxy: disabled,
        };
        expect(await code()).toEqual(off);
        // On again, before the bridge answered the first change and after it.
        await toggle(true);
        expect(await code()).toEqual(waits);
        const first = await update(0);
        await accept(first);
        accepted = first.permissionPolicy!;
        expect(await code()).toEqual(waits);
        await refuse(await update(1));
        expect(await code()).toEqual(waits);
        expect(await read({ operation: 'projects.list' })).toEqual(all);

        send({ type: 'relay_auth', v: 1, kind: 'result', ok: true });
        const newest = await update(2);
        expect(await code()).toEqual(waits);
        await accept(newest);
        accepted = newest.permissionPolicy!;
        expect(await code()).toEqual(all);
        await toggle(false);
        expect(await code()).toEqual(off);
      },
    );

    // The owner ends the right while the call reads. Its answer must not have the data.
    it.each([
      ['link', 'a new token', () => access().replaceToken({})],
      ['link', 'a new link', () => access().replacePublicLink()],
      ['link', 'a removed address', () => allow(['198.51.100.7'])],
      ['link', 'an address that was away for a moment', flip],
      ['link', 'Public access off', () => access().updateConfig({ publicEnabled: false })],
      ['helper', 'Public access off', () => access().updateConfig({ publicEnabled: false })],
      ['helper', 'its removal', dropHelpers],
      ['helper', 'a removal for a moment', flipHelpers],
    ] as const)('gives a running read of the %s no data after %s', async (kind, _what, end) => {
      const read = await openAll('modern');
      whileRunning(end);
      expect(await read[kind]({ operation: 'projects.list' })).toBe(404);
    });

    it.each(['link', 'helper'] as const)(
      'gives the %s the answer of a write that already ran, and no code',
      async (kind) => {
        const read = await openAll('legacy');
        const code = { operation: 'code.get-tree', body: { projectId: project.projectId } };
        whileRunning(() => setCode(false));
        expect(await read[kind](code)).toBe('CODE_READING_DISABLED');
        const write = {
          operation: 'projects.update',
          params: { id: project.projectId },
          body: { description: 'saved' },
        };
        whileRunning(() => access().updateConfig({ publicEnabled: false }));
        expect(await read[kind](write, 'write')).toBe('ok');
        expect((await api.storage.getProject(project.projectId)).description).toBe('saved');
      },
    );

    it.each([
      ['link', () => access().replaceToken({})],
      ['helper', dropHelpers],
    ] as const)(
      'gives the %s in a batch no data of a read after its right is gone, and the answer of a write',
      async (kind, end) => {
        const read = await openAll('legacy');
        const list = { operation: 'projects.list' };
        const write = {
          operation: 'projects.update',
          params: { id: project.projectId },
          body: { description: 'in a batch' },
        };
        expect(await read.batch[kind](list, write)).toEqual(['ok', 'ok']);
        whileRunning(end);
        expect(await read.batch[kind](list, write)).toEqual(['OPERATOR_ACCESS_DENIED', 'ok']);
      },
    );

    it('goes on with a long wait of the link and of the own proxy while other access changes', async () => {
      const read = await openAll('legacy');
      const bootstrap = await api.app.inject('/api/projects/' + project.projectId + '/changes');
      const args = {
        operation: 'projects.get-changes',
        params: { id: project.projectId },
        query: { after: bootstrap.json().cursor, waitMs: 1_000 },
      };
      whileRunning(async () => {
        await allow(['192.0.2.0/24', '198.51.100.7']);
        await access().updateConfig({ remoteEnabled: false });
      });
      expect(await read.link(args)).toBe('ok');
      await access().updateConfig({ remoteEnabled: true });
      whileRunning(() => allow(['192.0.2.0/24']));
      expect(await read.proxy(args)).toBe('ok');
      whileRunning(() => access().updateConfig({ remoteEnabled: false }));
      expect(await read.proxy(args)).toBe('OPERATOR_ACCESS_DENIED');
    });

    it('gives a new socket nothing of what the bridge accepted on the old one', async () => {
      const read = await openAll('legacy');
      client.handleCloudDisconnected();
      const first = await connect();
      expect(await read({ operation: 'projects.list' })).toEqual({
        ...all,
        app: 'stale',
        link: 'ACCESS_CHANGE_WAITS',
        helper: 'HELPER_PENDING_APPROVAL',
      });
      await accept(first);
      accepted = first.permissionPolicy!;
      expect(await read({ operation: 'projects.list' })).toEqual(all);
    });

    it('stops the apps before the stop from a phone is saved', async () => {
      const apply = jest.spyOn(access(), 'applyPublicLinkStop');
      apply.mockReturnValueOnce(new Promise(() => {}));
      const stoppedAt = new Date().toISOString();
      send({ type: 'ctrl', v: 1, ctrl: 'operator_link_stopped', id: 'stop', stoppedAt });
      expect(await projects()).toEqual(stale);
      expect(apply).toHaveBeenCalled();
    });

    describe('with VMs', () => {
      const vms: ReturnType<typeof createServer>[] = [];
      afterEach(async () => {
        for (const vm of vms.splice(0)) {
          vm.closeAllConnections();
          await new Promise((resolve) => vm.close(resolve));
        }
      });
      async function addVm(name: string, tls = fixtureTls) {
        let calls = 0;
        const vm = createServer({ cert: tls.cert, key: tls.key }, (input, output) => {
          // Home also asks each VM for its settings.
          if (!input.url!.includes('/operator-public-settings/')) calls++;
          output.setHeader('content-type', 'application/json').end('{"items":[],"total":0}');
        });
        vms.push(vm);
        vm.listen(0, '127.0.0.1');
        await once(vm, 'listening');
        const { port } = vm.address() as { port: number };
        const { id } = await api.storage.createRemote({
          name,
          baseUrl: 'https://127.0.0.1:' + port,
          kind: 'address',
          tlsCertificate: tls.cert,
        });
        return { id, calls: () => calls, args: { target: { remoteId: id } } };
      }
      const listVm = 'projects.list-progress';

      it.each(['legacy', 'modern'] as const)(
        'sends no call of the bridge to a new VM before an update with it is accepted (%s MCP)',
        async (protocol) => {
          const online = { online: true, versionMatches: true, apiKeyRejected: false };
          jest
            .spyOn(api.app.get(RemoteHealthService), 'getState')
            .mockReturnValue(online as ReturnType<RemoteHealthService['getState']>);
          jest.spyOn(api.app.get(RemoteApiKeyService), 'get').mockResolvedValue('key');
          const known = await addVm('Known VM');
          await accept(await publication());
          const read = await openAll(protocol);
          const ask = (vm: typeof known) => read({ operation: listVm, ...vm.args });
          // This stand-in cannot answer the request of an app. It counts as used.
          const used = { ...all, app: 'OPERATOR_ACCESS_DENIED' };
          expect(await ask(known)).toEqual(used);
          expect(known.calls()).toBe(5);

          const update = watchUpdates();
          const added = await addVm('New VM');
          expect(await ask(added)).toEqual(waits);
          expect(added.calls()).toBe(2);
          // This operation runs on Home and asks the VM.
          const home = { operation: 'remotes.get-shared-vm', params: { id: added.id } };
          expect(await read(home)).toEqual(waits);
          expect(added.calls()).toBe(4);
          // The bridge cannot see this VM, and it needs a proof all the same.
          const frame = await update(0);
          expect(frame.version).toBe(accepted.baseVersion);
          expect(frame.members).toEqual([]);
          await refuse(frame);
          expect(await ask(added)).toEqual(waits);
          expect(added.calls()).toBe(6);
          expect(await ask(known)).toEqual(used);
          expect(known.calls()).toBe(10);
          expect(config().publicRelay).toEqual({ problem: null, endsAt: null, changeWaits: true });

          send({ type: 'relay_auth', v: 1, kind: 'result', ok: true });
          await accept(await update(1));
          expect(config().publicRelay).toBeUndefined();
          expect(await ask(added)).toEqual(used);
          expect(added.calls()).toBe(11);
        },
      );

      it('gives a call that started before the proof no code and no new VM', async () => {
        await setCode(false);
        const off = await publication();
        await accept(off);
        accepted = off.permissionPolicy!;
        const update = watchUpdates();
        const added = await addVm('New VM');
        await setCode(true);
        const spy = jest.spyOn(api.app.get(TunnelOperatorService), 'handleScoped');
        const held = () => spy.mock.lastCall![1]()?.held;
        const ids = async () => [held()?.code, ...(held()?.remoteIds ?? [])];
        let running: unknown;
        await during(async () => {
          await accept(await update(0));
          const newest = await update(1);
          await accept(newest);
          accepted = newest.permissionPolicy!;
          running = await ids();
        });
        expect(running).toEqual([true, added.id]);
        await projects();
        expect(await ids()).toEqual([undefined]);
      });

      // The bridge does not know this VM, so only the list of Home shows its new certificate.
      it('asks for a proof when a VM without a relay login gets another certificate', async () => {
        const vm = await addVm('VM');
        await accept(await publication());
        const update = watchUpdates();
        await api.storage.updateRemoteTlsCertificate(vm.id, otherTls.cert);
        const spy = jest.spyOn(api.app.get(TunnelOperatorService), 'handleScoped');
        const held = async () => {
          await projects();
          return [...(spy.mock.lastCall![1]()?.held?.remoteIds ?? [])];
        };
        expect(await held()).toEqual([vm.id]);
        await accept(await update(0));
        expect(await held()).toEqual([]);
      });

      it('goes on with a known VM that signs in, and stops one with another certificate', async () => {
        const remote = await addVm('VM');
        await api.storage.updateRemoteProjectBinding(
          (
            await api.storage.createRemoteProjectBinding({
              projectId: other.projectId,
              remoteId: remote.id,
            })
          ).projectId,
          { state: 'remote' },
        );
        let update = await publication();
        await accept(update);
        while (update.permissionPolicy!.revision !== config().publicPermissionsRevision) {
          update = await publication();
          await accept(update);
        }
        accepted = update.permissionPolicy!;
        const spy = jest.spyOn(api.app.get(TunnelOperatorService), 'handleScoped');
        const held = async () => {
          await projects();
          const caller = spy.mock.lastCall![1]();
          return [...(caller?.held?.remoteIds ?? [])];
        };
        expect(await held()).toEqual([]);

        const link = api.app.get(OperatorPublicLinkService);
        const bind = (certificate: string) =>
          link.confirmVmBinding(
            remote.id,
            certificateFingerprint(certificate),
            { cloudInstanceId: randomUUID() },
            () => true,
          );
        await bind(fixtureTls.cert);
        client.reconcileOperatorLink();
        const signedIn = await publication();
        expect(signedIn.members).toHaveLength(1);
        expect(await held()).toEqual([]);
        await accept(signedIn);
        accepted = signedIn.permissionPolicy!;

        await api.storage.updateRemoteTlsCertificate(remote.id, otherTls.cert);
        expect(await held()).toEqual([remote.id]);
        await api.storage.updateRemoteTlsCertificate(remote.id, fixtureTls.cert);
        expect(await held()).toEqual([remote.id]);
      });
    });

    // The VMs are stand-ins that keep what Home sends. The tunnel, the settings and the push are real.
    describe.each([false, true])('settings on the VMs (public link: %s)', (hasLink) => {
      type Status = Awaited<ReturnType<RemoteHostClient['getOperatorPublicSettingsStatus']>>;
      type Vm = { id: string; status: Status['status'] };
      let vms: Vm[];
      /** False while the VMs do not keep what they get. So two pushes start from the same state. */
      let keeps: boolean;
      let update: ReturnType<typeof watchUpdates>;
      let nextUpdate: number;
      let put: jest.SpiedFunction<RemoteHostClient['putOperatorPublicSettings']>;
      const helper = (seed: string) => ({
        kid: seed.repeat(32),
        publicKey: Buffer.alloc(32, seed).toString('base64url'),
        label: seed,
        approvedAt: new Date(0).toISOString(),
        lastSeenAt: new Date(0).toISOString(),
      });
      const setHelpers = (...seeds: string[]) =>
        api.app.get(SettingsService).updateOperatorMcpSettings((current) => ({
          ...current,
          approvedHelpers: seeds.map(helper),
        }));
      const setConfirm = (confirmDestructive: boolean) =>
        access().updateConfig({ confirmDestructive });

      async function pushAll() {
        const settings = api.app.get(RemoteOperatorPublicSettingsService);
        // The first round ends the pushes that an event started.
        for (let round = 0; round < 3; round++) {
          for (const { id } of vms) await settings.pushIfChanged(id);
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }
      /** The bridge accepts every update, and the VMs get the result. */
      async function acceptAll() {
        for (let idle = 0; idle < 5; idle++) {
          const frame = await update(nextUpdate, 20).catch(() => undefined);
          if (!frame) continue;
          nextUpdate++;
          idle = 0;
          await accept(frame);
          if (frame.permissionPolicy) accepted = frame.permissionPolicy;
        }
        await pushAll();
      }
      const isCurrent = ({ id, status }: Vm) => {
        const policy = api.app.get(OperatorMcpTunnelStatus).getAcceptedProgress()!.policy;
        const own = policy.assignments.find(({ remoteId }) => remoteId === id)!;
        return (
          status.version === config().publicVersion &&
          status.progress?.digest === operatorProgressProof(policy, own).digest
        );
      };
      /** What the VMs get after this change of the owner, now and without the rule for a wait. */
      async function requestsAfter(work: () => Promise<unknown>) {
        keeps = false;
        await work();
        const requests = async () => {
          await pushAll();
          put.mockClear();
          const settings = api.app.get(RemoteOperatorPublicSettingsService);
          for (const { id } of vms) await settings.pushIfChanged(id);
          return structuredClone(put.mock.calls);
        };
        const now = await requests();
        const tunnel = api.app.get(OperatorMcpTunnelStatus);
        const real = tunnel.getAcceptedProgress.bind(tunnel);
        const without = jest.spyOn(tunnel, 'getAcceptedProgress').mockImplementation(() => {
          const progress = real();
          return progress && { policy: progress.policy, confirmedAt: progress.confirmedAt };
        });
        const before = await requests();
        without.mockRestore();
        keeps = true;
        return { now, before };
      }

      beforeEach(async () => {
        keeps = true;
        vms = [];
        const online = { online: true, versionMatches: true, apiKeyRejected: false };
        jest
          .spyOn(api.app.get(RemoteHealthService), 'getState')
          .mockReturnValue(online as ReturnType<RemoteHealthService['getState']>);
        const host = api.app.get(RemoteHostClient);
        jest.spyOn(host, 'getOperatorPublicSettingsStatus').mockImplementation(async (id) => {
          const remotes = api.app.get(OperatorPublicLinkService).read().remotes;
          return {
            status: structuredClone(vms.find((vm) => vm.id === id)!.status),
            certificateFingerprint: remotes.find((remote) => remote.id === id)!.tlsFingerprint!,
          };
        });
        put = jest.spyOn(host, 'putOperatorPublicSettings');
        put.mockImplementation(async (id, body) => {
          const { status } = vms.find((vm) => vm.id === id)!;
          if (!keeps) return;
          const previous = status.progress;
          if ('settings' in body && body.settings) {
            status.appliedRevision = body.revision;
            status.version = body.settings.version;
            status.permissions = { v: 1, digest: null };
          }
          if ('permission' in body)
            status.permissions = { v: 1, digest: body.permission?.digest ?? null };
          if ('progress' in body && body.progress !== undefined)
            status.progress = {
              v: 2,
              homeInstanceId: home,
              digest: body.progress?.digest ?? null,
            };
          else status.progress = previous;
        });

        update = watchUpdates();
        nextUpdate = 0;
        for (const [index, projectId] of [project.projectId, other.projectId].entries()) {
          const { id } = await api.storage.createRemote({
            name: 'VM ' + index,
            baseUrl: 'https://192.0.2.' + index,
            kind: 'address',
            tlsCertificate: fixtureTls.cert,
          });
          vms.push({
            id,
            status: {
              appliedRevision: null,
              version: null,
              cloudInstanceId: randomUUID(),
              lastConnection: null,
              progress: { v: 2, digest: null, homeInstanceId: home },
              permissions: { v: 1, digest: null },
            },
          });
          await api.storage.createRemoteProjectBinding({ projectId, remoteId: id });
          await api.storage.updateRemoteProjectBinding(projectId, { state: 'remote' });
        }
        await allow(['192.0.2.0/24', '198.51.100.7']);
        await setHelpers('a', 'b');
        await setConfirm(false);
        if (hasLink) {
          await access().replaceToken({});
          await access().updateConfig({ tokenAccessEnabled: true });
        }
        client.reconcileOperatorLink();
        await acceptAll();
        expect((await change(config(), true, true)).statusCode).toBe(200);
        await acceptAll();
        expect(vms.map(isCurrent)).toEqual([true, true]);
      });

      it('keeps the live counts while a change waits that only adds access, and updates after it', async () => {
        const address = ['192.0.2.0/24', '198.51.100.7'];
        const bindNewProject = async () => {
          const { id: projectId } = await api.storage.createProject({
            name: 'new',
            description: null,
            rootPath: '/tmp/new',
            isTemplate: false,
            workspaceId: project.workspaceId,
          });
          await api.storage.createRemoteProjectBinding({ projectId, remoteId: vms[0].id });
          await api.storage.updateRemoteProjectBinding(projectId, { state: 'remote' });
        };
        const additions: [string, () => Promise<unknown>][] = [
          ['one more address', () => allow([...address, '203.0.113.9'])],
          ['a new project on a VM', bindNewProject],
          ['one more helper', () => setHelpers('a', 'b', 'c')],
          ['a new name', () => api.storage.updateRemoteName(vms[0].id, 'Renamed')],
        ];
        for (const [name, add] of additions) {
          const { now, before } = await requestsAfter(add);
          expect({ name, now }).toEqual({ name, now: [] });
          expect({ name, isMissing: before.length > 0 }).toEqual({ name, isMissing: true });
          await acceptAll();
          expect({ name, current: vms.map(isCurrent) }).toEqual({ name, current: [true, true] });
        }
        // The same for a Home on which apps have only "Progress only".
        expect((await change(config(), false)).statusCode).toBe(200);
        await acceptAll();
        const progressOnly = await requestsAfter(() =>
          allow([...address, '203.0.113.9', '203.0.113.10']),
        );
        expect(progressOnly.now).toEqual([]);
        expect(progressOnly.before).toHaveLength(2);
      });

      it('gives no VM the old version after a loss without a connection', async () => {
        const old = config().publicVersion;
        put.mockClear();
        client.handleCloudDisconnected();
        await setCode(false);
        if (!hasLink) await pushAll();
        await setCode(true);
        await pushAll();
        const version = config().publicVersion;
        expect(version).not.toBe(old);
        const sent = put.mock.calls.map(([, body]) => 'settings' in body && body.settings?.version);
        expect(sent).not.toContain(old);
        // With a public link, the VMs get these settings only after the bridge accepted them.
        expect(vms.map(({ status }) => status.version)).toEqual(
          vms.map(() => (hasLink ? old : version)),
        );

        const first = await connect();
        update = watchUpdates();
        nextUpdate = 0;
        await accept(first);
        accepted = first.permissionPolicy!;
        await acceptAll();
        expect(config().publicVersion).toBe(version);
        expect(vms.map(isCurrent)).toEqual([true, true]);
      });

      it('goes on with the public link and helpers while a project of a VM is away', async () => {
        const old = config().publicVersion;
        await api.storage.deleteRemoteProjectBinding(project.projectId);
        const frame = await update(nextUpdate++);
        await refuse(frame);
        await pushAll();
        expect([frame.version, config().publicVersion]).toEqual([old, old]);
        expect(vms.map(({ status }) => status.version)).toEqual([old, old]);
      });

      it('sends nothing for a project of a VM if the bridge does not know the projects', async () => {
        client.handleCloudDisconnected();
        await accept(await connect(false, false));
        // Such a bridge never gave a VM a proof for its projects.
        for (const { status } of vms) status.progress!.digest = null;
        await pushAll();
        const old = config().publicVersion;
        const sent = watchUpdates();
        put.mockClear();
        const { projectId } = project;
        await api.storage.deleteRemoteProjectBinding(projectId);
        client.reconcileOperatorLink();
        await api.storage.createRemoteProjectBinding({ projectId, remoteId: vms[0].id });
        await api.storage.updateRemoteProjectBinding(projectId, { state: 'remote' });
        client.reconcileOperatorLink();
        await pushAll();
        await expect(sent(0, 50)).rejects.toThrow('No link update 0');
        expect(config().publicVersion).toBe(old);
        expect(put).not.toHaveBeenCalled();
      });

      it('gives a VM that signs out and in again no old version', async () => {
        const old = config().publicVersion;
        const push = api.app.get(RemoteOperatorPublicSettingsService);
        const [{ id, status }] = vms;
        const { cloudInstanceId } = status;
        const pushed = async (instance: string | null) => {
          put.mockClear();
          status.cloudInstanceId = instance;
          await push.pushIfChanged(id);
          return put.mock.calls.flatMap(([, body]) =>
            'settings' in body && body.settings ? [body.settings.version] : [],
          );
        };
        // The push itself notices the loss, and it sends the new version at once.
        const less = await pushed(null);
        expect(less).toEqual(less.map(() => config().publicVersion));
        await update(nextUpdate);
        expect(await pushed(cloudInstanceId)).not.toContain(old);
        await acceptAll();
        expect(config().publicVersion).not.toBe(old);
        expect(vms.map(isCurrent)).toEqual([true, true]);
      });

      it('gives no VM the old version when a right goes and comes during a push', async () => {
        const old = config().publicVersion;
        const host = api.app.get(RemoteHostClient);
        const status = host.getOperatorPublicSettingsStatus.bind(host);
        const push = api.app.get(RemoteOperatorPublicSettingsService);
        // The VM lost its settings, so it needs all of them.
        for (const { status } of vms)
          Object.assign(status, { appliedRevision: null, version: null });
        jest.spyOn(host, 'getOperatorPublicSettingsStatus').mockImplementationOnce(async (id) => {
          const answer = await status(id);
          await setCode(false);
          await setCode(true);
          return answer;
        });
        put.mockClear();
        await push.pushIfChanged(vms[0].id);
        await pushAll();
        const sent = put.mock.calls.map(([, body]) => 'settings' in body && body.settings?.version);
        expect(sent).not.toContain(old);
        await acceptAll();
        expect(config().publicVersion).not.toBe(old);
        expect(vms.map(isCurrent)).toEqual([true, true]);
      });

      it('announces the new name of a VM at once, and nothing for the same name', async () => {
        const rename = () => api.storage.updateRemoteName(vms[0].id, 'Renamed');
        put.mockClear();
        await rename();
        await update(nextUpdate);
        expect(config().publicStatus).toBe('pending');
        await acceptAll();
        expect(config().publicStatus).toBe('active');
        expect(vms.map(isCurrent)).toEqual([true, true]);
        const settings = expect.objectContaining({ name: 'Renamed' });
        expect(put).toHaveBeenCalledWith(vms[0].id, expect.objectContaining({ settings }));

        const sent = nextUpdate;
        await rename();
        await acceptAll();
        expect(nextUpdate).toBe(sent);
      });

      it('handles each change that takes something away as without this rule', async () => {
        const known = '192.0.2.0/24';
        const [{ id: vmId }, { id: otherVmId }] = vms;
        const settled = async (work: () => Promise<unknown>) => {
          await work();
          await acceptAll();
        };
        type Removal = [string, () => Promise<unknown>, (() => Promise<unknown>)?];
        const link: Removal[] = [
          ['another token', () => access().replaceToken({})],
          ['another link', () => access().replacePublicLink()],
          ['no link', () => access().updateConfig({ tokenAccessEnabled: false })],
        ];
        const removals: Removal[] = [
          ['one address less', () => allow([known])],
          [
            'an address that comes back',
            async () => {
              await allow(['198.51.100.7']);
              await allow([known, '203.0.113.9']);
            },
          ],
          ['an address in place of another', () => allow([known, '203.0.113.10'])],
          [
            'one more address, and then a helper less',
            async () => {
              await allow([known, '203.0.113.10', '203.0.113.11']);
              await setHelpers('a');
            },
          ],
          ['the first address', () => allow([known]), () => allow([])],
          ['a helper less', () => setHelpers()],
          ['confirmation on', () => setConfirm(true)],
          ['code reading off', () => setCode(false)],
          ...(hasLink ? link : []),
          [
            'a project in another workspace',
            async () => {
              await move(other.projectId, project.workspaceId);
              await allow([known, '203.0.113.9']);
            },
          ],
          [
            'Full off',
            async () => {
              await allow([known, '203.0.113.9', '203.0.113.10']);
              expect((await change(config())).statusCode).toBe(200);
            },
          ],
          [
            'a project that leaves its VM',
            async () => {
              await api.storage.deleteRemoteProjectBinding(project.projectId);
              await allow([]);
            },
          ],
          [
            'another certificate',
            async () => {
              await api.storage.updateRemoteTlsCertificate(otherVmId, otherTls.cert);
            },
          ],
          [
            'no apps',
            async () => {
              await setHelpers('a');
              expect((await change(config(), false)).statusCode).toBe(200);
            },
          ],
          [
            'a VM less',
            async () => {
              await api.storage.deleteRemoteProjectBinding(other.projectId);
              vms = vms.filter(({ id }) => id === vmId);
              await api.storage.deleteRemote(otherVmId);
              await setHelpers('a', 'b');
            },
          ],
          ['Public access off', () => access().updateConfig({ publicEnabled: false })],
        ];
        for (const [name, takeAway, first] of removals) {
          if (first) await settled(first);
          const { now, before } = await requestsAfter(takeAway);
          expect({ name, sent: before.length > 0 }).toEqual({ name, sent: true });
          expect({ name, now }).toEqual({ name, now: before });
          await acceptAll();
        }
      }, 30_000);

      it('takes a right of apps from a VM that was off when the bridge accepted the removal', async () => {
        const [vm] = vms;
        const address = ['192.0.2.0/24', '198.51.100.7'];
        const offline = structuredClone(vm.status);
        expect((await change(config())).statusCode).toBe(200);
        await acceptAll();
        expect(vms.map(isCurrent)).toEqual([true, true]);
        vm.status = offline;
        const { now, before } = await requestsAfter(() => allow([...address, '203.0.113.9']));
        const to = (calls: typeof now, id: string) => calls.filter(([to]) => to === id);
        expect(to(before, vm.id)).not.toEqual([]);
        expect(to(now, vm.id)).toEqual(to(before, vm.id));
        expect(to(now, vms[1].id)).toEqual([]);
      });

      it('sends a removal to the VMs that came before the first answer after a reconnect', async () => {
        const { now, before } = await requestsAfter(async () => {
          client.handleCloudDisconnected();
          const first = await connect();
          await setConfirm(true);
          await accept(first);
        });
        expect(before.length).toBeGreaterThan(0);
        expect(now).toEqual(before);
      });

      it('does the same as before after a restart of Home, and for a VM that was offline', async () => {
        const [vm] = vms;
        const offline = structuredClone(vm.status);
        await allow(['192.0.2.0/24', '198.51.100.7', '203.0.113.9']);
        await acceptAll();
        vm.status = offline;
        const late = await requestsAfter(() =>
          allow(['192.0.2.0/24', '198.51.100.7', '203.0.113.9', '203.0.113.10']),
        );
        const to = (calls: typeof late.now, id: string) => calls.filter(([to]) => to === id);
        expect(to(late.before, vm.id)).not.toEqual([]);
        expect(to(late.now, vm.id)).toEqual(to(late.before, vm.id));
        expect(to(late.now, vms[1].id)).toEqual([]);

        const restarted = await requestsAfter(async () => {
          client.handleCloudDisconnected();
          await connect();
        });
        expect(restarted.now).toEqual(restarted.before);
      });
    });

    it('keeps the public link, and a new token or address waits', async () => {
      const link = async (token: string, clientIp = '192.0.2.1') => {
        const { linkId } = access().getPublicLink();
        send({
          type: 'operator',
          v: 1,
          id: randomUUID(),
          linkHash: createHash('sha256').update(linkId!).digest('hex'),
          clientIp,
          headers: { ...app([]).headers, authorization: 'Bearer ' + token },
          body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        });
        return (await next('operator')).status;
      };
      await allow(['192.0.2.1']);
      await accept(await publication());
      const { token } = await access().replaceToken({});
      await accept(await publication());
      await access().updateConfig({ tokenAccessEnabled: true });
      await accept(await publication());
      expect(await link(token)).toBe(200);
      await allow(['192.0.2.1', '192.0.2.2']);
      const first = await publication();
      expect([await link(token), await link(token, '192.0.2.2')]).toEqual([200, 503]);
      const { token: newest } = await access().replaceToken({});
      expect([await link(token), await link(newest)]).toEqual([401, 503]);
      await accept(first);
      const second = await publication();
      expect(await link(newest)).toBe(503);
      await accept(second);
      expect(await link(newest, '192.0.2.2')).toBe(200);
      // A new link waits too, also with the known token.
      await access().replacePublicLink();
      const third = await publication();
      expect(await link(newest)).toBe(503);
      await accept(third);
      expect(await link(newest)).toBe(200);
      // A definite refusal: the bridge keeps the link and stops the apps, and so does this PC.
      accepted = third.permissionPolicy!;
      expect(await projects()).toHaveLength(2);
      await allow([]);
      await refuse(await publication(), {});
      expect(await link(newest, '192.0.2.2')).toBe(200);
      expect(await projects()).toEqual(stale);
    });
  });

  it('leaves old progress-only peers operational and forbids stale opt-in', async () => {
    const initial = await enable();
    await accept(initial);
    const old = config();
    client.handleCloudDisconnected();
    const progress = await connect(false);
    expect(progress.permissionPolicy).toBeUndefined();
    await accept(progress);
    expect(config()).toMatchObject({
      publicPermissionsSupported: false,
      publicProgressPublishState: 'accepted',
    });
    expect((await change(old, true, true)).statusCode).toBe(409);
    client.handleCloudDisconnected();
    const fresh = await connect();
    expect(fresh.permissionPolicy!.generation).toBeGreaterThan(
      initial.permissionPolicy!.generation,
    );
    await accept(fresh);
    expect((await change(config(), true, true)).statusCode).toBe(200);
    await accept(await publication());
    await api.app.get(OperatorMcpAccessService).updateConfig({ publicEnabled: false });
    expect((await publication()).publicEnabled).toBe(false);
    expect(config().publicControlEnabled).toBe(false);
  });
});
