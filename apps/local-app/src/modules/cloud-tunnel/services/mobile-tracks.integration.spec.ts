import { randomUUID } from 'node:crypto';
import { createTrackInput } from '../../../../test/factories/track';
import { createApiTestApp, type ApiTestApp } from '../../../common/test/api-test-app';
import { seedRemoteProject } from '../../../common/test/remote-project.fixture';
import { AppError } from '../../../common/errors/error-types';
import { AgentMessageDeliveryService } from '../../agent-message-delivery/agent-message-delivery.service';
import { PairedDeviceWorkspaceAccessService } from '../../e2ee/services/paired-device-workspace-access.service';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { TracksService } from '../../tracks/tracks.service';
import { WorktreeError } from '../../worktrees/worktrees.errors';
import { WorktreesService } from '../../worktrees/worktrees.service';
import type { TrackCheckoutInspection } from '../../worktrees/worktrees.types';
import { TeamsStore } from '../../teams/storage/teams.store';
import type { MobileRpcMethod, MobileRpcResult } from './mobile-rpc-contract.generated';
import { TunnelHandlerService } from './tunnel-handler.service';

async function seedRosters(api: ApiTestApp) {
  // The handoff fixture adds a workspace. Keep this a single-workspace phone connection.
  const [workspace] = await api.storage.listProjectWorkspaces();
  const main = seedRemoteProject(api.sqlite);
  await api.storage.deleteProjectWorkspace(main.workspaceId, workspace.id);
  const { projectId, profileId, configId, statusIds } = main;
  const track = await api.storage.createTrack(createTrackInput(projectId));
  const trackId = track.id;
  const copy = (name: string) =>
    api.storage.createAgent({ projectId, trackId, name, profileId, providerConfigId: configId });
  const lead = await copy('Lead');
  const member = await copy('Member');
  await api.storage.updateTrack(trackId, { ownerAgentId: lead.id });
  const team = await api.app.get(TeamsStore).createTeam({
    projectId,
    trackId,
    name: 'Builders',
    teamLeadAgentId: lead.id,
    memberAgentIds: [lead.id, member.id],
  });
  const epic = { projectId, trackId, description: null, data: null, tags: [] };
  const parent = await api.storage.createEpic({
    ...epic,
    title: 'Root',
    statusId: statusIds[0],
    agentId: lead.id,
  });
  const children = [];
  for (const title of ['First', 'Second']) {
    children.push(
      await api.storage.createEpic({
        ...epic,
        title,
        statusId: statusIds[1],
        parentId: parent.id,
        agentId: member.id,
      }),
    );
  }
  return { main, trackId, lead, member, team, parent, children };
}

function ids(rows: { id: string }[]) {
  return rows.map(({ id }) => id).sort();
}

// Real SQLite distinguishes same-named copies. Dispatch also checks every result against the wire schema.
it('keeps Main and track rosters, Board summaries and assignments separate through mobile RPC', async () => {
  const api = await createApiTestApp((builder) =>
    builder.overrideProvider(TunnelHandlerService).useClass(TunnelHandlerService),
  );
  try {
    const { main, trackId, lead, member, team, parent, children } = await seedRosters(api);
    const {
      projectId,
      statusIds: [statusId, childStatusId],
    } = main;
    const handler = api.app.get(TunnelHandlerService);
    const request = (method: MobileRpcMethod, params: Record<string, unknown> = {}) =>
      handler.handle({ jsonrpc: '2.0', id: method, method, params: { projectId, ...params } });
    async function read<M extends MobileRpcMethod>(method: M, params?: Record<string, unknown>) {
      const response = await request(method, params);
      expect(response).toHaveProperty('result');
      return response.result as MobileRpcResult<M>;
    }

    expect(await read('board.listTracks')).toEqual([
      { id: trackId, name: 'feature', slug: 'feature', status: 'active', ownerAgentId: lead.id },
    ]);

    for (const scope of [
      {
        params: {},
        agents: [main.leadAgentId, main.memberAgentId],
        teamId: main.teamId,
        parents: [main.rootEpicId, main.peerEpicId, main.spareEpicId],
        children: [main.childEpicId],
      },
      {
        params: { trackId },
        agents: [lead.id, member.id],
        teamId: team.id,
        parents: [parent.id],
        children: ids(children),
      },
    ]) {
      const agents = await read('chat.listAgents', scope.params);
      expect(ids(agents)).toEqual([...scope.agents].sort());
      if (scope.params.trackId) {
        expect(agents.find(({ id }) => id === lead.id)).toMatchObject({
          trackId,
          isTrackOwner: true,
        });
        expect(agents.find(({ id }) => id === member.id)).toMatchObject({ trackId });
      } else {
        for (const agent of agents) {
          expect(agent).not.toHaveProperty('trackId');
          expect(agent).not.toHaveProperty('isTrackOwner');
        }
      }
      const teams = await read('chat.listTeams', scope.params);
      expect(teams).toMatchObject([{ id: scope.teamId, teamLeadAgentId: scope.agents[0] }]);
      expect([...teams[0].memberAgentIds].sort()).toEqual([...scope.agents].sort());

      const statuses = await read('board.listStatuses', scope.params);
      expect(statuses.find(({ status }) => status.id === statusId)?.epicCount).toBe(
        scope.parents.length,
      );
      const parents = await read('board.listParentEpics', scope.params);
      const byStatus = await read('board.listParentEpicsByStatus', { ...scope.params, statusId });
      for (const page of [parents, byStatus]) {
        expect(ids(page.items)).toEqual([...scope.parents].sort());
        if (!scope.params.trackId) {
          for (const item of page.items) expect(item).not.toHaveProperty('trackId');
        }
        expect(page.items.find(({ id }) => id === scope.parents[0])).toMatchObject({
          ...scope.params,
          agentName: 'Lead',
          childCount: scope.children.length,
          childStatusCounts: [{ statusId: childStatusId, count: scope.children.length }],
        });
      }
      const inProgress = await read('board.listEpicsByStatus', {
        ...scope.params,
        statusId: childStatusId,
      });
      expect(ids(inProgress)).toEqual(scope.children);
    }

    const epicId = parent.id;
    const detail = await read('board.getEpicDetail', { epicId });
    expect(detail).toMatchObject({ id: epicId, trackId, agentId: lead.id, agentName: 'Lead' });
    const page = await read('board.listParentChildren', { parentId: epicId });
    expect(ids(page.items)).toEqual(ids(children));
    expect(page.childStatusCounts).toMatchObject([{ statusId: childStatusId, count: 2 }]);
    for (const child of page.items) expect(child).toMatchObject({ trackId, agentName: 'Member' });

    const assigned = await read('board.updateEpicAssignment', {
      epicId,
      version: detail.version,
      agentId: member.id,
    });
    expect(assigned).toMatchObject({ trackId, agentId: member.id, agentName: 'Member' });
    expect(
      await request('board.updateEpicAssignment', {
        epicId,
        version: assigned.version,
        agentId: main.memberAgentId,
      }),
    ).toMatchObject({
      error: {
        code: -32602,
        data: { code: 'validation_error', details: { agentId: main.memberAgentId } },
      },
    });
    expect(await request('board.listStatuses', { trackId: randomUUID() })).toMatchObject({
      error: { code: -32602, data: { details: { code: 'TRACK_NOT_FOUND' } } },
    });
  } finally {
    await api.close();
  }
});

// A track is a whole copy of Main's roster, and the phone method has no paging.
it('returns a running track owner that is beyond the first 100 agents of the track', async () => {
  const api = await createApiTestApp((builder) =>
    builder.overrideProvider(TunnelHandlerService).useClass(TunnelHandlerService),
  );
  try {
    const { main, trackId } = await seedRosters(api);
    const { projectId, profileId, configId } = main;
    const copy = (name: string) =>
      api.storage.createAgent({ projectId, trackId, name, profileId, providerConfigId: configId });
    for (let index = 0; index < 100; index++) await copy('Worker ' + index);
    const owner = await copy('Late owner');
    await api.storage.updateTrack(trackId, { ownerAgentId: owner.id });
    const now = new Date().toISOString();
    api.sqlite
      .prepare(
        'INSERT INTO sessions (id, agent_id, status, started_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(randomUUID(), owner.id, 'running', now, now, now);

    const handler = api.app.get(TunnelHandlerService);
    for (const includeDisabled of [false, true]) {
      const response = await handler.handle({
        jsonrpc: '2.0',
        id: 'roster',
        method: 'chat.listAgents',
        params: { projectId, trackId, includeDisabled },
      });
      const agents = response.result as MobileRpcResult<'chat.listAgents'>;
      expect(agents).toHaveLength(103);
      expect(agents.find(({ id }) => id === owner.id)).toMatchObject({
        isTrackOwner: true,
        online: true,
      });
    }
  } finally {
    await api.close();
  }
}, 30000);

// Real dispatch, SQLite and the project queue exercise authorization and retries across deletion.
// Git and message delivery are the external boundaries that can outlast the relay.
describe('mobile track lifecycle', () => {
  const head = 'a'.repeat(40);
  const checkout: TrackCheckoutInspection = {
    status: 'clean',
    path: '/private/checkout',
    expectedBranch: 'track/feature',
    registered: true,
    setupIncomplete: false,
    directoryPresent: true,
    currentBranch: 'track/feature',
    headSha: head,
    ahead: 1,
    behind: 0,
    dirtyFiles: [],
    mergeInProgress: false,
    differingEnvFiles: [],
    unsavedWork: [],
  };
  const git = {
    inspectTrackCheckout: jest.fn(),
    mergeTrackCheckout: jest.fn(),
    previewTrackMerge: jest.fn(),
    planTrackCheckout: jest.fn(),
    createTrackCheckout: jest.fn(),
    removeTrackCheckout: jest.fn(),
  };
  const deliver = jest.fn();
  let api: ApiTestApp;
  let projectId: string;
  let trackId: string;
  let ownerId: string;
  let gate: ProjectWriteGate;

  beforeEach(async () => {
    jest.resetAllMocks();
    git.inspectTrackCheckout.mockResolvedValue(checkout);
    git.mergeTrackCheckout.mockResolvedValue({
      oldSha: 'b'.repeat(40),
      newSha: head,
      baseBranch: 'main',
    });
    api = await createApiTestApp((builder) =>
      builder
        .overrideProvider(TunnelHandlerService)
        .useClass(TunnelHandlerService)
        .overrideProvider(WorktreesService)
        .useValue(git)
        .overrideProvider(AgentMessageDeliveryService)
        .useValue({ deliver }),
    );
    const roster = await seedRosters(api);
    projectId = roster.main.projectId;
    trackId = roster.trackId;
    ownerId = roster.lead.id;
    gate = api.app.get(ProjectWriteGate);
    await api.storage.createWorktree({
      projectId,
      trackId,
      name: 'feature',
      branch: checkout.expectedBranch,
      baseBranch: 'main',
      baseSha: head,
      path: checkout.path,
      createdByType: 'user',
    });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await api.close();
  });

  function rpc(
    method: MobileRpcMethod,
    params: Record<string, unknown>,
    senderKid: string | null = 'phone',
  ) {
    return api.app
      .get(TunnelHandlerService)
      .handle(
        { jsonrpc: '2.0', id: method, method, params: { projectId, ...params } },
        senderKid ? { senderKid } : undefined,
      );
  }

  async function terminal(operationId: string) {
    for (let i = 0; i < 100; i++) {
      const response = await rpc('board.getTrackOperation', { operationId });
      if (response.error) throw new Error(JSON.stringify(response.error));
      const result = response.result as MobileRpcResult<'board.getTrackOperation'>;
      if (result.status !== 'pending') return result;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    throw new Error('Operation did not settle');
  }

  async function run(method: MobileRpcMethod, params: Record<string, unknown> = {}) {
    const operationId = randomUUID();
    expect(await rpc(method, { trackId, operationId, ...params })).toMatchObject({
      result: { operationId },
    });
    return terminal(operationId);
  }

  it('inspects just the selected checkout without removal inventory and projects only review fields', async () => {
    await rpc('board.listTracks', {});
    expect(git.inspectTrackCheckout).not.toHaveBeenCalled();
    expect((await rpc('board.getTrackDetails', { trackId })).result).toEqual({
      trackId,
      name: 'feature',
      baseBranch: 'main',
      headSha: head,
      checkoutReady: true,
      ownerAvailable: true,
    });
    expect(git.inspectTrackCheckout).toHaveBeenCalledWith(projectId, trackId, 'review');
    api.sqlite.prepare('UPDATE agents SET disabled = 1 WHERE id = ?').run(ownerId);
    git.inspectTrackCheckout.mockResolvedValueOnce({
      ...checkout,
      status: 'unknown',
      stateError: '/private/stderr',
      headSha: null,
    });
    expect((await rpc('board.getTrackDetails', { trackId })).result).toEqual({
      trackId,
      name: 'feature',
      baseBranch: 'main',
      headSha: null,
      checkoutReady: false,
      ownerAvailable: false,
    });
  });

  it('denies missing senders, frozen writes, mirrors and revoked workspace access without starting work', async () => {
    const operationId = randomUUID();
    const write = { operationId, trackId };
    expect(await rpc('board.removeTrack', write, null)).toMatchObject({
      error: { data: { code: 'WORKSPACE_DEVICE_PAIRING_REQUIRED' } },
    });
    gate.markFrozen(projectId, new Date().toISOString());
    expect(await rpc('board.removeTrack', write)).toMatchObject({
      error: { data: { code: 'PROJECT_FROZEN' } },
    });
    gate.markThawed(projectId);
    const completed = await run('board.mergeTrack', { expectedHead: head });
    const remote = jest.spyOn(gate, 'getRemoteOwner').mockReturnValue({
      projectId,
      remoteId: randomUUID(),
      state: 'remote',
      remoteName: '/private',
    });
    const calls = [
      ['board.getTrackDetails', { trackId }],
      ['board.removeTrack', write],
      ['board.getTrackOperation', { operationId: completed.operationId }],
    ] as const;
    for (const [method, params] of calls) {
      expect((await rpc(method, params)).error).toEqual({
        code: -32603,
        message: 'Not found',
        data: { code: 'not_found' },
      });
    }
    remote.mockRestore();
    const other = await api.storage.createProjectWorkspace('Other');
    jest.spyOn(api.app.get(PairedDeviceWorkspaceAccessService), 'getAccess').mockReturnValue({
      kid: 'phone',
      explicit: true,
      workspaceIds: [other.id],
    });
    for (const [method, params] of calls) {
      expect(await rpc(method, params)).toMatchObject({
        error: { message: 'Workspace access denied', data: { code: 'forbidden' } },
      });
    }
    expect(git.inspectTrackCheckout).not.toHaveBeenCalled();
    expect((await api.storage.getTrack(trackId)).status).toBe('active');
  });

  it('makes foreign and missing tracks indistinguishable before inspection or removal', async () => {
    const hidden = { error: { code: -32602, data: { details: { code: 'TRACK_NOT_FOUND' } } } };
    for (const target of [{ projectId: randomUUID(), trackId }, { trackId: randomUUID() }]) {
      expect(await rpc('board.getTrackDetails', target)).toMatchObject(hidden);
      expect(
        await rpc('board.removeTrack', { ...target, operationId: randomUUID() }),
      ).toMatchObject(hidden);
    }
    expect(git.inspectTrackCheckout).not.toHaveBeenCalled();
    expect((await api.storage.getTrack(trackId)).status).toBe('active');
  });

  it('acknowledges a slow create once and returns only the activated identity', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    git.planTrackCheckout.mockImplementation(async () => {
      await pending;
      return { baseBranch: 'main', baseSha: head };
    });
    git.createTrackCheckout.mockResolvedValue({
      branch: 'track/test',
      baseBranch: 'main',
      baseSha: head,
    });
    const operationId = randomUUID();
    const create = (name: string) => rpc('board.createTrack', { operationId, name });
    const handles = await Promise.all([create('  Test '), create('Test')]);
    for (const handle of handles) expect(handle.result).toEqual({ operationId });
    expect((await rpc('board.getTrackOperation', { operationId })).result).toEqual({
      operationId,
      action: 'create',
      status: 'pending',
    });
    expect(await create('Different')).toMatchObject({
      error: { data: { code: 'TRACK_OPERATION_CONFLICT' } },
    });
    release();
    const result = await terminal(operationId);
    const created = await api.storage.getTrackBySlug(projectId, 'test');
    expect(created?.status).toBe('active');
    expect(result).toEqual({
      operationId,
      action: 'create',
      status: 'completed',
      outcome: 'created',
      trackId: created?.id,
      name: 'Test',
      baseBranch: 'main',
    });
    expect(git.planTrackCheckout).toHaveBeenCalledTimes(1);
  });

  it('keeps the handle and result private after removal and never repeats teardown', async () => {
    const operationId = randomUUID();
    const remove = () => rpc('board.removeTrack', { operationId, trackId });
    const handles = await Promise.all([remove(), remove()]);
    for (const handle of handles) expect(handle.result).toEqual({ operationId });
    expect(await terminal(operationId)).toEqual({
      operationId,
      action: 'remove',
      status: 'completed',
      outcome: 'removed',
      trackId,
    });
    expect(await api.storage.listTracks(projectId)).toEqual([]);
    expect(await rpc('board.removeTrack', { operationId, trackId: randomUUID() })).toMatchObject({
      error: { data: { code: 'TRACK_OPERATION_CONFLICT' } },
    });
    gate.markFrozen(projectId, new Date().toISOString());
    expect((await remove()).result).toEqual({ operationId });
    expect(await rpc('board.sendTrackConflictBrief', { trackId, operationId })).toMatchObject({
      error: { data: { code: 'TRACK_OPERATION_CONFLICT' } },
    });
    const missing = await rpc('board.getTrackOperation', {
      operationId: '00000000-0000-5000-8000-000000000000',
    });
    expect(missing.error).toEqual({
      code: -32603,
      message: 'Not found',
      data: { code: 'not_found', details: { code: 'TRACK_OPERATION_NOT_FOUND' } },
    });
    expect((await rpc('board.getTrackOperation', { operationId }, 'other')).error).toEqual(
      missing.error,
    );
    expect(
      (
        await rpc('board.getTrackOperation', {
          projectId: randomUUID(),
          operationId,
        })
      ).error,
    ).toEqual({ code: -32603, message: 'Not found', data: { code: 'not_found' } });
    expect(git.removeTrackCheckout).toHaveBeenCalledTimes(1);
    expect(git.removeTrackCheckout).toHaveBeenCalledWith(projectId, trackId, {
      discard: false,
      retainRecord: true,
    });
  });

  it('rechecks active status after an earlier web action leaves the queue', async () => {
    let release!: () => void;
    git.mergeTrackCheckout.mockReturnValueOnce(
      new Promise((resolve) => {
        release = () => resolve({ oldSha: head, newSha: head, baseBranch: 'main' });
      }),
    );
    const web = api.app.get(TracksService).merge(projectId, trackId, head);
    const operationId = randomUUID();
    expect((await rpc('board.removeTrack', { operationId, trackId })).result).toEqual({
      operationId,
    });
    await api.storage.updateTrack(trackId, { status: 'removing' });
    release();
    await web;
    expect(await terminal(operationId)).toMatchObject({
      status: 'failed',
      errorCode: 'TRACK_NOT_ACTIVE',
    });
    expect(git.inspectTrackCheckout).not.toHaveBeenCalled();
    expect((await api.storage.getTrack(trackId)).status).toBe('removing');
  });

  it.each(['merged', 'nothing_to_merge'])(
    'preserves %s alongside refusal to remove protected files',
    async (outcome) => {
      if (outcome === 'nothing_to_merge')
        git.mergeTrackCheckout.mockResolvedValueOnce({ oldSha: head, newSha: head });
      git.inspectTrackCheckout.mockResolvedValue({
        ...checkout,
        status: 'dirty',
        differingEnvFiles: ['/private/.env'],
      });
      const operationId = randomUUID();
      const params = {
        operationId,
        trackId,
        expectedHead: head.toUpperCase(),
        removeAfterMerge: true,
      };
      await rpc('board.mergeTrack', params);
      expect(await terminal(operationId)).toEqual({
        operationId,
        action: 'merge',
        status: 'completed',
        outcome,
        removal: { outcome: 'failed', errorCode: 'WORKTREE_LOCAL_ENV' },
      });
      expect((await rpc('board.mergeTrack', { ...params, expectedHead: head })).result).toEqual({
        operationId,
      });
      expect(await rpc('board.mergeTrack', { ...params, removeAfterMerge: false })).toMatchObject({
        error: { data: { code: 'TRACK_OPERATION_CONFLICT' } },
      });
      expect(git.mergeTrackCheckout).toHaveBeenCalledTimes(1);
      expect(git.mergeTrackCheckout).toHaveBeenCalledWith(projectId, trackId, head, {
        updateFromBase: true,
      });
      expect(await run('board.removeTrack')).toMatchObject({
        status: 'failed',
        errorCode: 'WORKTREE_LOCAL_ENV',
      });
      expect(git.removeTrackCheckout).not.toHaveBeenCalled();
      expect((await api.storage.getTrack(trackId)).status).toBe('active');
    },
  );

  it('keeps the track for unchecked and omitted cleanup and refuses a stale head', async () => {
    for (const options of [{ removeAfterMerge: false }, {}]) {
      expect(await run('board.mergeTrack', { expectedHead: head, ...options })).toEqual({
        operationId: expect.any(String),
        status: 'completed',
        action: 'merge',
        outcome: 'merged',
      });
    }
    git.mergeTrackCheckout.mockRejectedValueOnce(new WorktreeError('HEAD_MISMATCH', '/private'));
    expect(
      await run('board.mergeTrack', { expectedHead: head, removeAfterMerge: true }),
    ).toMatchObject({ outcome: 'head_mismatch' });
    expect(git.inspectTrackCheckout).not.toHaveBeenCalled();
    expect(git.removeTrackCheckout).not.toHaveBeenCalled();
  });

  it('returns only safe conflict paths and sends a fresh preview to the server-selected owner', async () => {
    const files = [
      'src/a file.ts',
      '한글.md',
      '/home/private',
      'C:\\private',
      '../secret',
      'a\\..\\secret',
      'bad\0path',
      { path: '/private' },
    ];
    git.mergeTrackCheckout.mockRejectedValueOnce(
      new WorktreeError('WORKTREE_MERGE_CONFLICTS', 'private', 409, { files, stderr: 'secret' }),
    );
    expect(await run('board.mergeTrack', { expectedHead: head })).toEqual({
      operationId: expect.any(String),
      status: 'completed',
      action: 'merge',
      outcome: 'conflicts',
      files: files.slice(0, 2),
    });
    expect(deliver).not.toHaveBeenCalled();
    git.previewTrackMerge.mockResolvedValue({
      row: { path: checkout.path, branch: checkout.currentBranch, baseBranch: 'main' },
      preview: { status: 'conflicts', files: ['new.txt'] },
    });
    for (const status of ['queued', 'delivered', 'failed', 'unconfirmed']) {
      deliver.mockResolvedValueOnce({
        status,
        results: [{ agentId: ownerId, status, error: 'private' }],
      });
      expect(await run('board.sendTrackConflictBrief')).toEqual({
        operationId: expect.any(String),
        status: 'completed',
        action: 'sendConflictBrief',
        outcome: status,
      });
    }
    expect(deliver).toHaveBeenCalledWith(
      [ownerId],
      expect.objectContaining({ body: expect.stringContaining('new.txt') }),
    );
    deliver.mockResolvedValueOnce({ status: 'delivered', results: [] });
    expect(await run('board.sendTrackConflictBrief')).toMatchObject({ outcome: 'unconfirmed' });
    deliver.mockResolvedValueOnce({
      status: 'failed',
      results: [{ agentId: ownerId, status: 'failed', error: 'AGENT_DISABLED' }],
    });
    expect(await run('board.sendTrackConflictBrief')).toMatchObject({
      status: 'failed',
      errorCode: 'AGENT_DISABLED',
    });
    git.previewTrackMerge.mockResolvedValueOnce({ preview: { status: 'clean', files: [] } });
    expect(await run('board.sendTrackConflictBrief')).toMatchObject({
      status: 'failed',
      errorCode: 'TRACK_NO_CONFLICTS',
    });
    await api.storage.updateTrack(trackId, { ownerAgentId: null });
    expect(await run('board.sendTrackConflictBrief')).toMatchObject({
      status: 'failed',
      errorCode: 'TRACK_OWNER_MISSING',
    });
  });

  it('redacts arbitrary codes, messages and nested diagnostics in immediate and delayed errors', async () => {
    const error = new AppError('/home/private', 'SECRET_CODE', 409, {
      stderr: 'secret',
      nested: { path: '/private' },
    });
    git.inspectTrackCheckout.mockRejectedValueOnce(error);
    expect((await rpc('board.getTrackDetails', { trackId })).error).toEqual({
      code: -32603,
      message: 'Track request failed.',
      data: { code: 'TRACK_OPERATION_FAILED' },
    });
    git.inspectTrackCheckout.mockRejectedValueOnce(error);
    expect(await run('board.removeTrack')).toEqual({
      operationId: expect.any(String),
      status: 'failed',
      action: 'remove',
      errorCode: 'TRACK_OPERATION_FAILED',
    });
    git.removeTrackCheckout.mockRejectedValueOnce(error);
    expect(
      await run('board.mergeTrack', { expectedHead: head, removeAfterMerge: true }),
    ).toMatchObject({
      outcome: 'merged',
      removal: { outcome: 'failed', errorCode: 'TRACK_REMOVE_FAILED' },
    });
  });
});
