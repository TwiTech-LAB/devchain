import { randomUUID } from 'node:crypto';
import { OPERATOR_PROGRESS_SCOPE, type OperatorPermission } from '@devchain/shared';
import { createApiTestApp, type ApiTestApp } from '../../common/test/api-test-app';
import { fixtureTls } from '../../common/test/tls-fixture';
import {
  seedRemoteProject,
  type SeededRemoteProject,
} from '../../common/test/remote-project.fixture';
import { writeAbandonedProjects } from '../storage/local/helpers/host-abandoned-projects';
import { QuestionsService } from '../questions/questions.service';
import { TerminalSessionRegistry } from '../terminal/services/terminal-session/terminal-session-registry';
import { MessageLogService } from '../sessions/services/message-log.service';
import { OperationCatalog } from './operation-catalog';
import { OperatorWorkspaceReader } from './operator-workspace-resources';
import { operatorWorkspaceRules } from './operator-workspace-rules';
import {
  OperatorWorkspacePolicy,
  type OperatorWorkspaceAuthority,
} from './operator-workspace-policy';
import type { OperationCallArgs } from './operator-mcp.tools';

// Boot the actual inventory and owner stores together. Route changes and cross-table
// relationships are invisible to a standalone list of sample operations.
describe('Operator workspace authority', () => {
  let api: ApiTestApp;
  let catalog: OperationCatalog;
  let policy: OperatorWorkspacePolicy;
  let a: SeededRemoteProject;
  let b: SeededRemoteProject;
  const denied = { status: 403, code: 'OPERATOR_ACCESS_DENIED', details: null };
  function authority(
    permission: OperatorPermission = 'operator.control',
    ids: string[] | 'entire' = [a.workspaceId],
  ): OperatorWorkspaceAuthority {
    const selection =
      ids === 'entire'
        ? { kind: 'entire' as const }
        : { kind: 'selected' as const, workspaceIds: ids };
    return {
      owner: { kind: 'home' },
      context: {
        accountId: 'user',
        homeInstanceId: 'home',
        connectionTag: 'grant',
        permission,
        policy: { v: 1, approved: selection, effective: selection, revision: 1 },
      },
    };
  }
  const authorize = (
    operation: string,
    input: Omit<OperationCallArgs, 'operation'> = {},
    actor = authority(),
  ) => policy.authorize(catalog.get(operation)!, { operation, ...input }, actor);

  beforeAll(async () => {
    api = await createApiTestApp();
    const { app, sqlite } = api;
    catalog = app.get(OperationCatalog);
    policy = app.get(OperatorWorkspacePolicy);
    a = seedRemoteProject(sqlite);
    sqlite.prepare("UPDATE project_workspaces SET name='Alpha' WHERE id=?").run(a.workspaceId);
    b = seedRemoteProject(sqlite);
  });
  afterAll(async () => api.close());

  it('classifies every registered operation, excludes local-only routes and denies unknown IDs', async () => {
    const entries = catalog.list();
    expect(Object.keys(operatorWorkspaceRules).sort()).toEqual(entries.map((o) => o.id).sort());
    const full = authority('operator.control', 'entire');
    expect(entries.filter((o) => !policy.canDiscover(o, full)).map((o) => o.id)).toEqual(
      entries.filter((o) => o.localOnly).map((o) => o.id),
    );
    const suspended = authority();
    suspended.context.policy.effective = { kind: 'selected', workspaceIds: [] };
    expect(policy.canDiscover(catalog.get('projects.list')!, suspended)).toBe(false);
    const unknown = { ...catalog.get('projects.list')!, id: 'new.read' };
    expect(policy.canDiscover(unknown, full)).toBe(false);
    await expect(policy.authorize(unknown, { operation: unknown.id }, full)).rejects.toMatchObject(
      denied,
    );
    await expect(authorize('remotes.list-ssh-keys', {}, full)).rejects.toMatchObject(denied);
  });

  it('holds back what DevChain Cloud has not accepted, here and on a VM', async () => {
    const remote = await api.storage.createRemote({
      name: 'VM',
      baseUrl: 'https://vm.invalid',
      kind: 'address',
      tlsCertificate: fixtureTls.cert,
    });
    await api.storage.createRemoteProjectBinding({ remoteId: remote.id, projectId: b.projectId });
    await api.storage.updateRemoteProjectBinding(b.projectId, { state: 'remote' });
    const reader = api.app.get(OperatorWorkspaceReader);
    const held = (workspaces: string[], ids: string[] | 'entire', remotes: string[] = []) => ({
      ...authority('operator.read', ids),
      owner: {
        kind: 'home' as const,
        held: {
          projects: new Map([[b.projectId, workspaces]]),
          remoteIds: new Set(remotes),
          code: false,
        },
      },
    });
    const seen = (actor: OperatorWorkspaceAuthority) => ({
      home: reader.snapshot(actor).projects.has(b.projectId),
      vm: reader.remoteOwner(actor, remote.id).projects.length,
    });
    const moved = [a.workspaceId, b.workspaceId];
    expect(seen(held(moved, moved))).toEqual({ home: true, vm: 1 });
    expect(seen(held(moved, 'entire'))).toEqual({ home: true, vm: 1 });
    expect(seen(held([], 'entire'))).toEqual({ home: false, vm: 0 });
    expect(reader.snapshot(held(moved, [b.workspaceId])).projects.size).toBe(0);
    expect(() => reader.remoteOwner(held(moved, [b.workspaceId]), remote.id)).toThrow();
    expect(() => reader.remoteOwner(held(moved, 'entire', [remote.id]), remote.id)).toThrow();
    await api.storage.deleteRemoteProjectBinding(b.projectId);
    await api.storage.deleteRemote(remote.id);
  });

  it('requires explicit Entire for both global reads and writes', async () => {
    const all = authority('operator.control', [a.workspaceId, b.workspaceId]);
    for (const id of ['settings.get', 'workspaces.create']) {
      expect(policy.canDiscover(catalog.get(id)!, all)).toBe(false);
      await expect(authorize(id, {}, all)).rejects.toMatchObject(denied);
    }
    const read = authority('operator.read', 'entire');
    await expect(authorize('settings.get', {}, read)).resolves.toMatchObject({ effect: 'read' });
    await expect(
      authorize('workspaces.create', { body: { name: 'New' } }, read),
    ).rejects.toMatchObject(denied);
    await expect(
      authorize(
        'workspaces.create',
        { body: { name: 'New' } },
        authority('operator.control', 'entire'),
      ),
    ).resolves.toMatchObject({ effect: 'write' });
  });

  it('runs the declared dynamic effect on valid inputs only', async () => {
    const read = authority('operator.read');
    const params = { id: a.projectId };
    const body = { statuses: [{ label: 'New', color: '#ffffff', position: 0 }] };
    await expect(
      authorize('projects.import', { params, body, query: { dryRun: 'true' } }, read),
    ).resolves.toMatchObject({ effect: 'read' });
    await expect(authorize('projects.import', { params, body }, read)).rejects.toMatchObject(
      denied,
    );
    const query = { projectId: a.projectId };
    await expect(authorize('provider-usage.get', { query }, read)).resolves.toMatchObject({
      effect: 'read',
    });
    await expect(
      authorize('provider-usage.get', { query: { ...query, maxAgeSec: 30 } }, read),
    ).rejects.toMatchObject(denied);
    await expect(
      authorize('provider-usage.get', { query: { ...query, maxAgeSec: 1 } }),
    ).rejects.toMatchObject(denied);
    expect(policy.canDiscover(catalog.get('tracks.apply-merge')!, read)).toBe(false);
    await expect(authorize('preflight.check', { query }, read)).rejects.toMatchObject(denied);
    await expect(
      authorize(
        'preflight.check',
        { query: { ...query, all: 'true' } },
        authority('operator.read', 'entire'),
      ),
    ).resolves.toMatchObject({ effect: 'read' });
    await expect(
      authorize('preflight.check', { query: { ...query, projectPath: '/tmp/' + b.projectId } }),
    ).rejects.toMatchObject(denied);
  });

  it('permits launch, messaging and assignments in both Full modes and refuses related foreign objects', async () => {
    const { projectId, memberAgentId: agentId, rootEpicId: epicId } = a;
    const calls: [string, Omit<OperationCallArgs, 'operation'>][] = [
      ['sessions.launch', { body: { projectId, agentId, epicId } }],
      ['agents.send-message', { params: { id: agentId }, body: { projectId, text: 'hello' } }],
      ['epics.update', { params: { id: epicId }, body: { agentId, version: 1 } }],
      [
        'teams.update',
        {
          params: { id: a.teamId },
          body: { profileConfigSelections: [{ profileId: a.profileId, configIds: [a.configId] }] },
        },
      ],
    ];
    for (const [operation, input] of calls) {
      for (const actor of [authority(), authority('operator.control', 'entire')])
        await expect(authorize(operation, input, actor)).resolves.toMatchObject({
          projectIds: [projectId],
        });
      await expect(authorize(operation, input, authority('operator.read'))).rejects.toMatchObject(
        denied,
      );
    }
    for (const [operation, input] of [
      ['sessions.launch', { body: { projectId, agentId, epicId: b.rootEpicId } }],
      [
        'agents.send-message',
        { params: { id: b.memberAgentId }, body: { projectId, text: 'hello' } },
      ],
      ['epics.update', { params: { id: epicId }, body: { agentId: b.memberAgentId } }],
      [
        'teams.update',
        {
          params: { id: a.teamId },
          body: { profileConfigSelections: [{ profileId: a.profileId, configIds: [b.configId] }] },
        },
      ],
      [
        'epics.update-batch',
        {
          body: {
            updates: [
              { id: epicId, agentId, version: 1 },
              { id: a.childEpicId, version: 1, statusId: b.statusIds[0] },
            ],
          },
        },
      ],
      ['epics.summarize-relations', { body: { epicIds: [epicId, b.rootEpicId] } }],
      [
        'remotes.disconnect-all',
        {
          params: { id: randomUUID() },
          body: { projects: [{ projectId }, { projectId: b.projectId }] },
        },
      ],
    ] satisfies [string, Omit<OperationCallArgs, 'operation'>][]) {
      await expect(authorize(operation, input)).rejects.toMatchObject(denied);
    }
  });

  it('resolves row owners independently of a routing hint and makes misses indistinguishable', async () => {
    const target = { projectId: a.projectId };
    for (const [operation, own, foreign] of [
      ['epics.get', a.rootEpicId, b.rootEpicId],
      ['comments.delete', a.commentIds[0], b.commentIds[0]],
      ['sessions.get-transcript', a.sessionId, b.sessionId],
      ['provider-configs.get', a.configId, b.configId],
      ['scheduled-epics.get', a.scheduleId, b.scheduleId],
    ]) {
      await expect(authorize(operation, { target, params: { id: own } })).resolves.toMatchObject({
        projectIds: [a.projectId],
      });
      for (const id of [foreign, randomUUID()])
        await expect(authorize(operation, { target, params: { id } })).rejects.toMatchObject(
          denied,
        );
    }
    await expect(
      authorize('epics.list', { query: { projectId: a.projectId, statusId: b.statusIds[0] } }),
    ).rejects.toMatchObject(denied);
    await expect(
      authorize('projects.get-by-path', { query: { path: '/tmp/' + b.projectId } }),
    ).rejects.toMatchObject(denied);
  });

  it('keeps routing evidence separate from resource owners and rechecks it at write and release', async () => {
    const principal = authority('operator.control', 'entire');
    const projectId = a.projectId;
    const owner = {
      kind: 'vm' as const,
      remoteId: randomUUID(),
      peerId: randomUUID(),
      projects: [{ projectId, workspaceId: a.workspaceId }],
    };
    const input = {
      target: { projectId },
      params: { id: randomUUID() },
      body: { autoCompactThreshold: 90 },
    };
    const vm = { ...principal, owner };
    const decision = await authorize('providers.update', input, vm);
    expect(decision.projectIds).toEqual([]);
    expect(decision.filter).toBeNull();
    for (const projects of [[], [{ projectId, workspaceId: b.workspaceId }]]) {
      const changed = { ...principal, owner: { ...owner, projects } };
      await expect(policy.recheck(decision, changed)).rejects.toMatchObject(denied);
      expect(() => policy.assertWrite(decision, undefined, changed)).toThrow();
      expect(() => policy.assertResult(decision, {}, changed)).toThrow();
    }
  });

  it('accepts initial read offset zero only for validated read effects', async () => {
    const input = {
      params: { id: a.projectId },
      body: { statuses: [{ label: 'New', color: '#ffffff', position: 0 }] },
      resultOffset: 0,
    };
    await expect(
      authorize('projects.import', { ...input, query: { dryRun: 'true' } }),
    ).resolves.toMatchObject({ effect: 'read' });
    await expect(authorize('projects.import', input)).rejects.toMatchObject(denied);
    for (const fields of [
      { resultOffset: 1 },
      { resultOffset: -1 },
      { resultOffset: 0, resultId: 'continued' },
    ]) {
      await expect(authorize('projects.list', fields)).rejects.toMatchObject(denied);
    }
  });

  it('checks both ends of a move and re-resolves the source when used', async () => {
    const input = { params: { id: a.projectId }, body: { workspaceId: b.workspaceId } };
    await expect(authorize('projects.update', input)).rejects.toMatchObject(denied);
    await expect(
      authorize('projects.update', input, authority('operator.control', [b.workspaceId])),
    ).rejects.toMatchObject(denied);
    const both = authority('operator.control', [a.workspaceId, b.workspaceId]);
    await expect(authorize('projects.update', input, both)).resolves.toMatchObject({
      workspaceIds: [a.workspaceId, b.workspaceId].sort(),
    });
    const read = await authorize('epics.get', { params: { id: a.rootEpicId } });
    const move = api.sqlite.prepare('UPDATE projects SET workspace_id=? WHERE id=?');
    move.run(b.workspaceId, a.projectId);
    try {
      await expect(policy.recheck(read, authority())).rejects.toMatchObject(denied);
    } finally {
      move.run(a.workspaceId, a.projectId);
    }
  });

  it('supplies allowed query IDs before pagination and refuses nested foreign results', async () => {
    const list = await authorize('projects.list', { query: { limit: '1', offset: '50' } });
    expect(list.filter).toEqual({ workspaceIds: [a.workspaceId], projectIds: [a.projectId] });
    expect(policy.assertResult(list, { items: [{ id: a.projectId }] }, authority())).toEqual([
      a.projectId,
    ]);
    for (const value of [
      { items: [{ id: b.projectId }] },
      { details: { projectId: b.projectId } },
      { nested: [{ relatedEpic: { id: b.rootEpicId } }] },
    ])
      expect(() => policy.assertResult(list, value, authority())).toThrow(
        'Operation unavailable for this connection.',
      );
    await expect(
      authorize('projects.list', { query: { workspaceId: b.workspaceId } }),
    ).rejects.toMatchObject(denied);
    await expect(
      authorize('sessions.list', { query: { projectId: b.projectId } }),
    ).rejects.toMatchObject(denied);
  });

  it.each([false, true])(
    'isolates only the opaque data of verified epic rows, VM=%s',
    async (vm) => {
      const actor = authority();
      if (vm)
        actor.owner = {
          kind: 'vm',
          remoteId: randomUUID(),
          peerId: randomUUID(),
          projects: [{ projectId: a.projectId, workspaceId: a.workspaceId }],
        };
      const data = { external: { projectId: b.projectId, sessionId: b.sessionId } };
      const epic = { ...(await api.storage.getEpic(a.rootEpicId)), data };
      const decision = await authorize('epics.get', { params: { id: epic.id } }, actor);
      const check = (result: unknown) => policy.assertResult(decision, result, actor);
      expect(check(epic)).toEqual([a.projectId]);
      expect(check({ ...epic, details: { epic } })).toEqual([a.projectId]);
      for (const nested of [
        { relatedEpic: { id: b.rootEpicId } },
        { epic: { ...epic, id: b.rootEpicId } },
        { agentId: b.memberAgentId },
        { details: { data: { projectId: b.projectId } } },
        { details: { data: { sessionId: b.sessionId } } },
      ])
        expect(() => check({ ...epic, ...nested })).toThrow('Operation unavailable');
      const list = await authorize('projects.list', {}, actor);
      expect(() =>
        policy.assertResult(list, { items: [{ id: a.projectId, data }] }, actor),
      ).toThrow('Operation unavailable');
      const batch = await authorize(
        'epics.update-batch',
        { body: { updates: [{ id: epic.id, version: epic.version, statusId: epic.statusId }] } },
        actor,
      );
      expect(policy.assertResult(batch, [epic], actor)).toEqual([a.projectId]);
    },
  );

  it('checks both message participants against live VM assignments before paging and again at release', async () => {
    const actor = authority('operator.read');
    actor.owner = {
      kind: 'vm',
      remoteId: randomUUID(),
      peerId: randomUUID(),
      projects: [a, b].map(({ projectId }) => ({ projectId, workspaceId: a.workspaceId })),
    };
    const decision = await authorize(
      'sessions.list-messages',
      { query: { projectId: a.projectId } },
      actor,
    );
    const allowed = policy.messageFilter(decision, actor);
    const entry = { projectId: a.projectId, agentId: a.leadAgentId, senderAgentId: b.leadAgentId };
    expect(allowed(entry)).toBe(true);
    expect(policy.assertResult(decision, { messages: [entry] }, actor)).toEqual(
      [a.projectId, b.projectId].sort(),
    );
    for (const invalid of [
      { ...entry, agentId: b.memberAgentId },
      { ...entry, senderAgentId: randomUUID() },
    ]) {
      expect(allowed(invalid)).toBe(false);
      expect(() => policy.assertResult(decision, { messages: [invalid] }, actor)).toThrow(
        'Operation unavailable',
      );
    }
    const moved = {
      ...actor,
      owner: { ...actor.owner, projects: [{ projectId: a.projectId, workspaceId: a.workspaceId }] },
    };
    expect(policy.messageFilter(decision, moved)(entry)).toBe(false);
    expect(() => policy.assertResult(decision, { messages: [entry] }, moved)).toThrow(
      'Operation unavailable',
    );
  });

  it('limits relation counts and candidates to assigned projects in the focal Home workspace', async () => {
    const input = { params: { epicId: a.rootEpicId } };
    const home = await authorize(
      'epics.list-relation-candidates',
      input,
      authority('operator.read', 'entire'),
    );
    expect(home.filter?.projectIds).toEqual([a.projectId]);
    const vm = {
      ...authority('operator.read'),
      owner: {
        kind: 'vm' as const,
        remoteId: randomUUID(),
        peerId: randomUUID(),
        projects: [a, b].map(({ projectId }) => ({ projectId, workspaceId: a.workspaceId })),
      },
    };
    const candidates = await authorize('epics.list-relation-candidates', input, vm);
    expect(candidates.filter?.projectIds).toEqual([a.projectId, b.projectId].sort());
    expect(
      policy.assertResult(
        candidates,
        { items: [{ id: b.rootEpicId, project: { id: b.projectId } }] },
        vm,
      ),
    ).toEqual([b.projectId]);
    await expect(
      policy.recheck(candidates, {
        ...vm,
        owner: { ...vm.owner, projects: vm.owner.projects.slice(0, 1) },
      }),
    ).rejects.toMatchObject(denied);
  });

  it.each([
    'analytics.get-gates',
    'analytics.list-open-reviews',
    'analytics.get-spend',
    'analytics.get-work',
    'analytics.get-usage',
    'analytics.get-work-usage',
  ])('scopes %s by project after historical records are removed', async (operation) => {
    const epicId = randomUUID();
    const run = { runId: randomUUID(), linkedRootIds: [epicId], agentName: 'Former coder' };
    const result =
      operation === 'analytics.get-work'
        ? {
            header: { rootId: epicId, trackId: randomUUID(), removedTrack: true },
            evidence: [{ epicId, actorAgentId: randomUUID() }],
            tasks: [{ taskId: randomUUID(), attempts: [{ submitterId: randomUUID() }] }],
          }
        : operation === 'analytics.get-gates'
          ? {
              items: [
                { requestId: randomUUID(), phaseIds: [epicId], sender: { agentId: randomUUID() } },
              ],
            }
          : operation === 'analytics.list-open-reviews'
            ? { items: [{ requestId: randomUUID(), senderAgentId: randomUUID() }] }
            : operation === 'analytics.get-spend'
              ? { epics: [{ rootId: epicId, trackId: randomUUID(), removedTrack: true }] }
              : operation === 'analytics.get-usage'
                ? { items: [run] }
                : { phaseOnly: [run], shared: [] };
    const input = (projectId: string) => ({
      ...(operation.startsWith('analytics.get-work') ? { params: { epicId } } : {}),
      query: { projectId, track: 'all' },
    });
    const decision = await authorize(operation, input(a.projectId));
    expect(policy.assertResult(decision, result, authority())).toEqual([a.projectId]);
    await expect(authorize(operation, input(b.projectId))).rejects.toMatchObject(denied);
  });

  it('refuses the list of open reviews to a Progress-only grant', async () => {
    const progressOnly = authority(OPERATOR_PROGRESS_SCOPE as OperatorPermission);
    await expect(
      authorize('analytics.list-open-reviews', { query: { projectId: a.projectId } }, progressOnly),
    ).rejects.toMatchObject(denied);
  });

  it('scopes projects.get-changes by project, also for removed records and a removed track', async () => {
    const page = {
      groups: [{ kind: 'epic', ref: randomUUID(), steps: [{ agentId: randomUUID() }] }],
    };
    const input = ({ projectId }: { projectId: string }) => ({
      params: { id: projectId },
      query: { track: randomUUID() },
    });
    const read = authority('operator.read');
    const decision = await authorize('projects.get-changes', input(a), read);
    expect(decision.projectIds).toEqual([a.projectId]);
    expect(policy.assertResult(decision, page, read)).toEqual([a.projectId]);
    await expect(authorize('projects.get-changes', input(b), read)).rejects.toMatchObject(denied);
  });

  it('derives returned project IDs from real session rows and keyed presence results', async () => {
    const sessions = await authorize('sessions.list');
    expect(policy.assertResult(sessions, [{ id: a.sessionId }], authority())).toEqual([
      a.projectId,
    ]);
    expect(() =>
      policy.assertResult(sessions, [{ id: b.sessionId, projectId: a.projectId }], authority()),
    ).toThrow('Operation unavailable for this connection.');
    const presence = await authorize('sessions.get-agent-presence');
    expect(policy.assertResult(presence, { [a.memberAgentId]: {} }, authority())).toEqual([
      a.projectId,
    ]);
    expect(() => policy.assertResult(presence, { [b.memberAgentId]: {} }, authority())).toThrow(
      'Operation unavailable for this connection.',
    );
    expect(() =>
      policy.assertResult(presence, { [a.memberAgentId]: { sessionId: b.sessionId } }, authority()),
    ).toThrow('Operation unavailable for this connection.');
  });

  it('checks real message and question state, including explicit delegation and the owning session', async () => {
    const { app, sqlite } = api;
    const { projectId, memberAgentId: agentId } = a;
    const id = randomUUID();
    app.get(MessageLogService).addEntry({
      id,
      projectId,
      agentId,
      agentName: 'Member',
      source: 'rest',
      status: 'queued',
      timestamp: 0,
      immediate: false,
      text: 'hello',
    });
    await expect(authorize('sessions.get-message', { params: { id } })).resolves.toMatchObject({
      projectIds: [projectId],
    });
    const sessionId = randomUUID();
    sqlite
      .prepare(
        "INSERT INTO sessions(id,agent_id,status,tmux_session_id,started_at,created_at,updated_at) VALUES (?,?,'running','requester','now','now','now')",
      )
      .run(sessionId, agentId);
    app.get(TerminalSessionRegistry).create(sessionId, 'requester');
    const service = app.get(QuestionsService);
    const q = await service.ask(
      { projectId, agentId, sessionId, trackId: null, startedAt: 'now' },
      { requestKey: 'ask', text: 'Choose' },
    );
    const params = { projectId, requestId: q.requestId };
    const target = { sessionId, runId: q.runId, revision: q.revision, actionKey: randomUUID() };
    await expect(
      authorize('questions.list', { params: { projectId } }, authority('operator.read')),
    ).resolves.toMatchObject({ effect: 'read' });
    await expect(authorize('questions.get', { params })).resolves.toMatchObject({
      projectIds: [projectId],
    });
    await expect(
      authorize(
        'questions.get',
        { params: { ...params, projectId: b.projectId } },
        authority('operator.read', 'entire'),
      ),
    ).rejects.toMatchObject(denied);
    const payload = { params, body: { ...target, action: 'answer', text: 'Yes' } };
    await expect(authorize('questions.apply-action', payload)).rejects.toMatchObject(denied);
    const grant = await service.act(projectId, q.requestId, 'User', {
      ...target,
      action: 'delegate',
    });
    const body = { ...payload.body, actionKey: randomUUID(), revision: grant.revision };
    for (const actor of [authority(), authority('operator.control', 'entire')])
      await expect(
        authorize('questions.apply-action', { params, body }, actor),
      ).resolves.toMatchObject({ effect: 'write' });
    await expect(
      authorize('questions.apply-action', { params, body }, authority('operator.read')),
    ).rejects.toMatchObject(denied);
    await expect(
      authorize('questions.apply-action', {
        params,
        body: { ...target, revision: grant.revision, action: 'delegate' },
      }),
    ).rejects.toMatchObject(denied);
  });

  it('stops issuing project decisions from a Home mirror once the route belongs to a VM', async () => {
    const { sqlite } = api;
    const remoteId = randomUUID();
    const params = { id: a.rootEpicId };
    const read = await authorize('epics.get', { params });
    sqlite
      .prepare(
        "INSERT INTO remotes(id,name,kind,base_url,created_at,updated_at) VALUES (?, 'Assigned', 'address','https://fixture.invalid','now','now')",
      )
      .run(remoteId);
    sqlite
      .prepare(
        "INSERT INTO remote_project_bindings(project_id,remote_id,state,created_at,updated_at) VALUES (?,?,'remote','now','now')",
      )
      .run(a.projectId, remoteId);
    try {
      await expect(policy.recheck(read, authority())).rejects.toMatchObject(denied);
      expect(() => policy.assertResult(read, { id: a.rootEpicId }, authority())).toThrow(
        'Operation unavailable for this connection.',
      );
      await expect(
        authorize('projects.get', { params: { id: a.projectId } }),
      ).resolves.toMatchObject({ projectIds: [a.projectId] });
    } finally {
      sqlite.prepare('DELETE FROM remote_project_bindings WHERE project_id=?').run(a.projectId);
      sqlite.prepare('DELETE FROM remotes WHERE id=?').run(remoteId);
    }
  });

  it('requires an assigned, live VM owner and binds continuation checks to the grant and serving peer', async () => {
    const owner = {
      kind: 'vm' as const,
      peerId: randomUUID(),
      remoteId: randomUUID(),
      projects: [
        { projectId: a.projectId, workspaceId: a.workspaceId },
        { projectId: b.projectId, workspaceId: b.workspaceId },
      ],
    };
    const params = { id: a.rootEpicId };
    for (const permission of ['operator.read', 'operator.control'] as const) {
      const actor = { ...authority(permission), owner };
      const read = await authorize('epics.get', { params }, actor);
      await expect(policy.recheck(read, actor)).resolves.toMatchObject({
        projectIds: [a.projectId],
      });
      await expect(
        authorize('epics.get', { params: { id: b.rootEpicId } }, actor),
      ).rejects.toMatchObject(denied);
      expect(
        policy.assertResult(read, { id: a.rootEpicId, projectId: a.projectId }, actor),
      ).toEqual([a.projectId]);
      expect(() =>
        policy.assertResult(
          read,
          { id: a.rootEpicId },
          { ...actor, owner: { ...owner, projects: [] } },
        ),
      ).toThrow('Operation unavailable for this connection.');
      expect(() => policy.assertResult(read, { projectId: b.projectId }, actor)).toThrow(
        'Operation unavailable for this connection.',
      );
      for (const changed of [
        { ...actor, owner: { ...owner, remoteId: randomUUID() } },
        { ...actor, owner: { ...owner, peerId: randomUUID() } },
        { ...actor, context: { ...actor.context, connectionTag: 'other' } },
        {
          ...actor,
          context: { ...actor.context, policy: { ...actor.context.policy, revision: 2 } },
        },
        { ...actor, owner: { ...owner, projects: [] } },
      ]) {
        await expect(policy.recheck(read, changed)).rejects.toMatchObject(denied);
        expect(() => policy.assertResult(read, { id: a.rootEpicId }, changed)).toThrow(
          'Operation unavailable for this connection.',
        );
      }
      await expect(
        authorize(
          'epics.get',
          { params },
          { ...authority(permission, 'entire'), owner: { ...owner, projects: [] } },
        ),
      ).rejects.toMatchObject(denied);
      writeAbandonedProjects(api.sqlite, [a.projectId]);
      try {
        await expect(policy.recheck(read, actor)).rejects.toMatchObject(denied);
      } finally {
        writeAbandonedProjects(api.sqlite, []);
      }
    }
  });
});
