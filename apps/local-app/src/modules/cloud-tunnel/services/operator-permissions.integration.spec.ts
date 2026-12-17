import { DB_CONNECTION } from '../../storage/db/db.provider';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import { once, on } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import WebSocket, { WebSocketServer } from 'ws';
import {
  createOperatorPermissionPolicy,
  operatorVmPermission,
  operatorPermissionProof,
  OperatorScopedAnswerSchema,
  type OperatorPermissionPolicy,
  type TunnelOperatorLinkSetFrame,
} from '@devchain/shared';
import { fixtureTls } from '../../../common/test/tls-fixture';
import { certificateFingerprint } from '../../../common/tls/certificate';
import { createApiTestApp, type ApiTestApp } from '../../../common/test/api-test-app';
import {
  seedRemoteProject,
  type SeededRemoteProject,
} from '../../../common/test/remote-project.fixture';
import { CloudSessionManagerService } from '../../cloud/services/cloud-session-manager.service';
import {
  OperatorMcpAccessService,
  type OperatorMcpConfig,
} from '../../operator-mcp/operator-mcp-access.service';
import { OperatorMcpTunnelStatus } from '../../operator-mcp/operator-mcp-tunnel-status';
import { OperatorPublicLinkService } from '../../operator-mcp/operator-public-link.service';
import { SettingsService } from '../../settings/services/settings.service';
import { HostOperatorPublicSettingsService } from '../../remotes/host/host-operator-public-settings.service';
import { operatorPublicSettingsRevision } from '../../remotes/host/host-operator-public-settings-revision';
import { TunnelClientService } from './tunnel-client.service';
import { TunnelKeypairService } from './tunnel-keypair.service';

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
  async function connect(permissions = true) {
    const connected = once(server, 'connection');
    client.handleCloudConnected();
    [socket] = await connected;
    frames = on(socket, 'message', { close: ['close'] });
    send({ type: 'challenge', nonce: 'test', ts: 'test' });
    expect(await next('attest')).toMatchObject({
      operatorPermissions: { v: 1 },
      operatorProgress: { v: 2 },
    });
    send({
      type: 'ready',
      operatorLink: { v: 1, sealed: true, accepted: false, fallback: true },
      instanceId,
      operatorProgress: { v: 2 },
      ...(permissions && { operatorPermissions: { v: 1 } }),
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
  async function enable() {
    await accept(await connect());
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
    expect(await call(read)).toEqual({ op: 'error', code: 'stale' });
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
