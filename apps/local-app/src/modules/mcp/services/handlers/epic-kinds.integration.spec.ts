import type Database from 'better-sqlite3';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { z } from 'zod';
import { createTestDatabase } from '../../../../common/test/test-database.helper';
import { createTrackInput } from '../../../../../test/factories/track';
import type { EventLogService } from '../../../events/services/event-log.service';
import { EventsService } from '../../../events/services/events.service';
import { EpicsService } from '../../../epics/services/epics.service';
import { ManagedProjectionLock } from '../../../external-integrations/subscribers/managed-projection-lock';
import type { SettingsService } from '../../../settings/services/settings.service';
import { LocalStorageService } from '../../../storage/local/local-storage.service';
import type { Agent, Epic, Project } from '../../../storage/models/domain.models';
import { SessionUsageStore } from '../../../storage/sessions/session-usage.store';
import { ProjectWriteGate } from '../../../storage/write-gate/project-write-gate';
import {
  CreateEpicParamsSchema,
  DeleteEpicParamsSchema,
  GetEpicByIdParamsSchema,
  ListAssignedEpicsTasksParamsSchema,
  ListEpicsParamsSchema,
  UpdateEpicParamsSchema,
  type GetEpicByIdResponse,
  type ListAssignedEpicsTasksResponse,
  type ListEpicsResponse,
  type McpResponse,
  type SessionContext,
} from '../../dtos/mcp.dto';
import type { EpicToolContext } from './epic-context';
import {
  handleCreateEpic,
  handleDeleteEpic,
  handleGetEpicById,
  handleListAssignedEpicsTasks,
  handleListEpics,
  handleUpdateEpic,
} from './epic-tools';

/**
 * Real SQLite, storage, history recorder and epic service: the kind rules, the
 * route state and the history row all live in the transaction, so only the real
 * database shows what an MCP call leaves behind. The session resolver is a fake
 * that returns an already resolved caller.
 */
describe('Epic kinds through the MCP epic tools', () => {
  const RESOLVED_SESSION_ID = '11111111-2222-4333-8444-555555555555';
  let sqlite: Database.Database;
  let storage: LocalStorageService;
  let epicsService: EpicsService;
  let project: Project;
  let owner: Agent;
  let caller: SessionContext;
  const autoCleanStatusIds = jest.fn<string[], [string]>();

  beforeEach(async () => {
    autoCleanStatusIds.mockReturnValue([]);
    ({ sqlite } = createTestDatabase());
    sqlite.pragma('foreign_keys = ON');
    const gate = new ProjectWriteGate();
    storage = new LocalStorageService(drizzle(sqlite), undefined, undefined, gate);
    const events = new EventsService(new EventEmitter2(), {
      announceCommitted: jest.fn(),
    } as unknown as EventLogService);
    epicsService = new EpicsService(
      storage,
      events,
      { getAutoCleanStatusIds: autoCleanStatusIds } as unknown as SettingsService,
      new EventEmitter2(),
      gate,
      {} as never,
      { pullNow: jest.fn() } as never,
      new ManagedProjectionLock(),
      { isClaimedHost: () => false },
      { write: jest.fn() },
    );
    project = await storage.createProject({
      name: 'Kinds',
      description: null,
      rootPath: '/tmp/kinds',
      isTemplate: false,
    });
    const provider = await storage.createProvider({ name: 'provider-kinds' });
    const profile = await storage.createAgentProfile({ projectId: project.id, name: 'Profile' });
    const config = await storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId: provider.id,
      name: 'config',
      options: null,
      env: null,
    });
    owner = await storage.createAgent({
      projectId: project.id,
      profileId: profile.id,
      providerConfigId: config.id,
      name: 'Owner',
      isProjectOwner: true,
    });
    caller = agentCaller(null);
  });

  afterEach(() => sqlite.close());

  function agentCaller(trackId: string | null): SessionContext {
    return {
      type: 'agent',
      session: {
        id: RESOLVED_SESSION_ID,
        agentId: owner.id,
        status: 'running',
        startedAt: '2026-01-01T00:00:00.000Z',
      },
      agent: { id: owner.id, name: owner.name, projectId: project.id, trackId },
      project: { id: project.id, name: project.name, rootPath: project.rootPath },
    };
  }

  const ctx = (): EpicToolContext =>
    ({
      storage,
      epicsService,
      resolveSessionContext: async () => ({ success: true, data: caller }),
    }) as unknown as EpicToolContext;

  /** Parses at the boundary as `McpService.handleToolCall` does, then runs the handler. */
  async function call(
    schema: z.ZodTypeAny,
    handler: (context: EpicToolContext, params: unknown) => Promise<McpResponse>,
    params: Record<string, unknown>,
  ): Promise<McpResponse> {
    // A prefix: the handler must store the resolved ID, not the one the caller typed.
    const parsed = schema.safeParse({ sessionId: RESOLVED_SESSION_ID.slice(0, 8), ...params });
    if (!parsed.success) {
      return { success: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.message } };
    }
    return handler(ctx(), parsed.data);
  }

  const create = (params: Record<string, unknown>) =>
    call(CreateEpicParamsSchema, handleCreateEpic, params);
  const update = (params: Record<string, unknown>) =>
    call(UpdateEpicParamsSchema, handleUpdateEpic, params);
  const getEpic = async (id: string) =>
    (await call(GetEpicByIdParamsSchema, handleGetEpicById, { id })).data as GetEpicByIdResponse;
  const listItem = async (id: string) =>
    ((await call(ListEpicsParamsSchema, handleListEpics, {})).data as ListEpicsResponse).epics.find(
      (epic) => epic.id === id,
    );
  const assignedItem = async (id: string) =>
    (
      (
        await call(ListAssignedEpicsTasksParamsSchema, handleListAssignedEpicsTasks, {
          agentName: owner.name,
        })
      ).data as ListAssignedEpicsTasksResponse
    ).epics.find((epic) => epic.id === id);
  const createdId = (result: McpResponse) => {
    if (!result.success) throw new Error(JSON.stringify(result.error));
    return (result.data as { id: string }).id;
  };
  const rootOf = (kind: Epic['kind']) =>
    storage.createEpicForProject(project.id, { title: `Root ${kind}`, kind });
  const epicCount = () =>
    (sqlite.prepare('SELECT COUNT(*) AS count FROM epics').get() as { count: number }).count;

  it('creates a root with a kind, returns it on every read, and shows no kind on a child or without one', async () => {
    const rootId = createdId(
      await create({ title: 'Phase', kind: 'phase', agentName: owner.name }),
    );
    const childId = createdId(await create({ title: 'Task', parentId: rootId }));
    const plainId = createdId(await create({ title: 'Plain', agentName: owner.name }));

    expect((await getEpic(rootId)).epic).toMatchObject({ kind: 'phase' });
    expect(await listItem(rootId)).toMatchObject({ kind: 'phase' });
    expect(await assignedItem(rootId)).toMatchObject({ kind: 'phase' });
    expect((await getEpic(childId)).epic).not.toHaveProperty('kind');
    expect(await assignedItem(plainId)).not.toHaveProperty('kind');
    expect((await getEpic(plainId)).epic).not.toHaveProperty('remediates');
  });

  it('creates a remediation addressed to a task and returns its linked source', async () => {
    const root = await rootOf('phase');
    const task = await storage.createEpicForProject(project.id, {
      title: 'Task',
      parentId: root.id,
    });
    const fixId = createdId(
      await create({
        title: 'Fix',
        kind: 'remediation',
        agentName: owner.name,
        relation: { relatedEpicId: task.id, relation: 'related' },
      }),
    );
    const remediates = { epicId: root.id, taskId: task.id, state: 'linked' };

    expect((await getEpic(fixId)).epic).toMatchObject({ kind: 'remediation', remediates });
    expect(await listItem(fixId)).toMatchObject({ remediates });
    expect(await assignedItem(fixId)).toMatchObject({ remediates });
  });

  it.each(['an epic with no kind', 'an earlier remediation'] as const)(
    'records the reviewed epic of a remediation that is related to %s',
    async (source) => {
      const nested = source === 'an earlier remediation';
      const original = await rootOf(nested ? 'phase' : null);
      const fix = async (relatedEpicId: string) =>
        createdId(
          await create({
            title: 'Fix',
            kind: 'remediation',
            relation: { relatedEpicId, relation: 'related' },
          }),
        );
      const fixId = await fix(nested ? await fix(original.id) : original.id);

      expect((await getEpic(fixId)).epic.remediates).toEqual({
        epicId: original.id,
        taskId: null,
        state: 'linked',
      });
      // A write on the reviewed epic would fail the next versioned update of its owner.
      expect(await storage.getEpic(original.id)).toEqual(original);
    },
  );

  it.each([
    ['no related entry', 'phase', 'blocks', 'VALIDATION_ERROR', null],
    ['two related entries', 'phase', 'two', 'VALIDATION_ERROR', null],
    ['a backlog source', 'backlog', 'related', 'REMEDIATION_SOURCE_NOT_DELIVERY', null],
    ['kind with parentId', 'phase', 'parent', 'VALIDATION_ERROR', null],
    ['a second entry on the resolved source root', 'phase', 'duplicate', 'VALIDATION_ERROR', 1],
    [
      'a source outside the track after a valid entry',
      'phase',
      'hidden',
      'RELATED_EPIC_NOT_FOUND',
      1,
    ],
  ] as const)(
    'refuses %s with %s and creates nothing',
    async (_case, sourceKind, shape, code, relationIndex) => {
      const source = await rootOf(sourceKind);
      const other = await rootOf('general');
      const task = await storage.createEpicForProject(project.id, {
        title: 'Task',
        parentId: source.id,
      });
      const hidden = await storage.createEpicForProject(project.id, {
        title: 'Hidden',
        kind: 'phase',
        trackId: (await storage.createTrack(createTrackInput(project.id))).id,
      });
      const relationParams = {
        blocks: { relation: { relatedEpicId: source.id, relation: 'blocks' } },
        two: {
          relations: [
            { relatedEpicId: source.id, relation: 'related' },
            { relatedEpicId: other.id, relation: 'related' },
          ],
        },
        related: { relation: { relatedEpicId: source.id, relation: 'related' } },
        parent: { parentId: source.id, relation: { relatedEpicId: other.id, relation: 'related' } },
        duplicate: {
          relations: [
            { relatedEpicId: task.id, relation: 'related' },
            { relatedEpicId: source.id, relation: 'blocks' },
          ],
        },
        hidden: {
          relations: [
            { relatedEpicId: other.id, relation: 'blocks' },
            { relatedEpicId: hidden.id, relation: 'related' },
          ],
        },
      }[shape];
      const before = epicCount();

      const result = await create({ title: 'Refused', kind: 'remediation', ...relationParams });

      expect(result).toMatchObject({ success: false, error: { code } });
      if (relationIndex !== null) expect(result.error?.data).toMatchObject({ relationIndex });
      expect(epicCount()).toBe(before);
    },
  );

  const tableCounts = () =>
    Object.fromEntries(
      ['epics', 'epic_tags', 'epic_relations', 'events', 'work_events'].map((table) => [
        table,
        (sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count,
      ]),
    );

  it.each([
    ['a backlog source', 'backlog', 'REMEDIATION_SOURCE_NOT_DELIVERY'],
    [
      'a remediation whose reviewed epic left the track',
      'hidden',
      'REMEDIATION_SOURCE_UNAVAILABLE',
    ],
  ] as const)(
    'refuses %s after a blocks entry with its code and relationIndex 1',
    async (_case, source, code) => {
      const original = await rootOf('phase');
      const blocked = await rootOf('general');
      let target = (await rootOf('backlog')).id;
      if (source === 'hidden') {
        target = createdId(
          await create({
            title: 'First fix',
            kind: 'remediation',
            relation: { relatedEpicId: original.id, relation: 'related' },
          }),
        );
        await storage.deleteEpicRelation(target, original.id, { trustedLocalHuman: true });
        const track = await storage.createTrack(createTrackInput(project.id));
        await epicsService.transferEpicGroup({
          parentId: original.id,
          targetTrackId: track.id,
          updates: [{ id: original.id, version: original.version, agentId: null }],
        });
      }
      const before = tableCounts();

      const result = await create({
        title: 'Refused',
        tags: ['refused'],
        kind: 'remediation',
        relations: [
          { relatedEpicId: blocked.id, relation: 'blocks' },
          { relatedEpicId: target, relation: 'related' },
        ],
      });

      expect(result).toMatchObject({
        success: false,
        error: { code, data: { relationIndex: 1 } },
      });
      expect(JSON.stringify(result.error)).not.toContain(original.id);
      expect(tableCounts()).toEqual(before);
    },
  );

  it('still assigns a named agent when the default status is an auto-clean status', async () => {
    const { items: statuses } = await storage.listStatuses(project.id);
    autoCleanStatusIds.mockReturnValue([statuses[0].id]);

    const created = await storage.getEpic(
      createdId(await create({ title: 'Named', kind: 'phase', agentName: owner.name })),
    );

    expect(created).toMatchObject({ statusId: statuses[0].id, agentId: owner.id });
  });

  describe('recorded source IDs outside the caller track', () => {
    const stored = (id: string) =>
      sqlite
        .prepare('SELECT remediates_epic_id, remediates_task_id FROM epics WHERE id = ?')
        .get(id);

    /** A Main remediation against a task of a Main phase. */
    async function remediationOfTask() {
      const root = await rootOf('phase');
      const task = await storage.createEpicForProject(project.id, {
        title: 'Task',
        parentId: root.id,
      });
      const fixId = createdId(
        await create({
          title: 'Fix',
          kind: 'remediation',
          agentName: owner.name,
          relation: { relatedEpicId: task.id, relation: 'related' },
        }),
      );
      const recorded = { remediates_epic_id: root.id, remediates_task_id: task.id };
      expect(stored(fixId)).toEqual(recorded);
      return { root, task, fixId, recorded };
    }

    async function moveToTrack(epic: Epic, trackId: string) {
      const current = await storage.getEpic(epic.id);
      await epicsService.transferEpicGroup({
        parentId: current.id,
        targetTrackId: trackId,
        updates: [{ id: current.id, version: current.version, agentId: null }],
      });
    }

    it('withholds both IDs from Main on every read after the task moves to a track', async () => {
      const { task, fixId, recorded } = await remediationOfTask();
      const promoted = await storage.getEpic(task.id);
      await epicsService.updateEpic(task.id, { parentId: null }, promoted.version);
      const track = await storage.createTrack(createTrackInput(project.id));
      await moveToTrack(task, track.id);

      expect((await getEpic(fixId)).epic.remediates).toEqual({ state: 'outside_scope' });
      expect((await listItem(fixId))?.remediates).toEqual({ state: 'outside_scope' });
      expect((await assignedItem(fixId))?.remediates).toEqual({ state: 'outside_scope' });
      expect(stored(fixId)).toEqual(recorded);
    });

    it('withholds both IDs from a track session that sees the task but not the root', async () => {
      const { root, task, fixId, recorded } = await remediationOfTask();
      const promoted = await storage.getEpic(task.id);
      await epicsService.updateEpic(task.id, { parentId: null }, promoted.version);
      const track = await storage.createTrack(createTrackInput(project.id));
      await moveToTrack(task, track.id);
      await storage.deleteEpicRelation(fixId, root.id, { trustedLocalHuman: true });
      await moveToTrack(await storage.getEpic(fixId), track.id);
      caller = agentCaller(track.id);

      expect((await getEpic(fixId)).epic.remediates).toEqual({ state: 'outside_scope' });
      expect(stored(fixId)).toEqual(recorded);
    });

    it('keeps the IDs and the state when the recorded task was deleted', async () => {
      const { root, task, fixId, recorded } = await remediationOfTask();
      await epicsService.deleteEpic(task.id);

      expect((await getEpic(fixId)).epic.remediates).toEqual({
        epicId: root.id,
        taskId: task.id,
        state: 'linked',
      });
      expect(stored(fixId)).toEqual(recorded);
    });

    it('withholds both IDs when the root moves with its task', async () => {
      const { root, fixId, recorded } = await remediationOfTask();
      await storage.deleteEpicRelation(fixId, root.id, { trustedLocalHuman: true });
      const track = await storage.createTrack(createTrackInput(project.id));
      const current = await storage.getEpic(root.id);
      const children = await storage.listSubEpics(root.id, { limit: 10, offset: 0 });
      await epicsService.transferEpicGroup({
        parentId: root.id,
        targetTrackId: track.id,
        updates: [current, ...children.items].map((epic) => ({
          id: epic.id,
          version: epic.version,
          agentId: null,
        })),
      });

      expect((await getEpic(fixId)).epic.remediates).toEqual({ state: 'outside_scope' });
      expect(stored(fixId)).toEqual(recorded);
    });

    it('reads the scope of a page of remediations with a fixed number of queries', async () => {
      for (let index = 0; index < 3; index += 1) await remediationOfTask();
      const getEpicCalls = jest.spyOn(storage, 'getEpic');
      const scopeReads = jest.spyOn(storage, 'getEpicScopes');
      const stateReads = jest.spyOn(storage, 'getRemediationStates');

      await call(ListEpicsParamsSchema, handleListEpics, {});

      expect(scopeReads).toHaveBeenCalledTimes(1);
      expect(stateReads).toHaveBeenCalledTimes(1);
      expect(getEpicCalls).not.toHaveBeenCalled();
    });
  });

  it('hides the source of a remediation once it leaves the caller scope', async () => {
    const root = await rootOf('phase');
    const fixId = createdId(
      await create({
        title: 'Fix',
        kind: 'remediation',
        relation: { relatedEpicId: root.id, relation: 'related' },
      }),
    );
    await storage.deleteEpicRelation(fixId, root.id, { trustedLocalHuman: true });
    const track = await storage.createTrack(createTrackInput(project.id));
    await epicsService.transferEpicGroup({
      parentId: root.id,
      targetTrackId: track.id,
      updates: [{ id: root.id, version: root.version, agentId: null }],
    });

    expect((await getEpic(fixId)).epic.remediates).toEqual({ state: 'outside_scope' });
  });

  it.each([
    ['sets phase on an unclassified root', null, { kind: 'phase' }, null, 'phase'],
    ['refuses a change to remediation', null, { kind: 'remediation' }, 'VALIDATION_ERROR', null],
    [
      'refuses a change from remediation',
      'remediation',
      { kind: 'general' },
      'HIERARCHY_CONFLICT',
      'remediation',
    ],
    [
      'refuses kind with parentId',
      null,
      { kind: 'phase', parentId: 'parent' },
      'VALIDATION_ERROR',
      null,
    ],
    [
      'accepts clearParent with kind',
      'child',
      { kind: 'general', clearParent: true },
      null,
      'general',
    ],
  ] as const)('%s', async (_case, start, params, code, kindAfter) => {
    const source = await rootOf('phase');
    const parent = await rootOf(null);
    const epic =
      start === 'remediation'
        ? await storage.getEpic(
            createdId(
              await create({
                title: 'Fix',
                kind: 'remediation',
                relation: { relatedEpicId: source.id, relation: 'related' },
              }),
            ),
          )
        : start === 'child'
          ? await storage.createEpicForProject(project.id, { title: 'Child', parentId: parent.id })
          : await rootOf(null);
    const resolvedParams =
      'parentId' in params ? { ...params, parentId: parent.id } : (params as object);

    const result = await update({ id: epic.id, version: epic.version, ...resolvedParams });

    if (code) expect(result).toMatchObject({ success: false, error: { code } });
    else expect(result.success).toBe(true);
    expect((await storage.getEpic(epic.id)).kind).toBe(kindAfter);
  });

  it('records the resolved session of an agent on create, status change and delete', async () => {
    const created = createdId(await create({ title: 'Tracked', kind: 'general' }));
    const epic = await storage.getEpic(created);
    const statuses = await storage.listStatuses(project.id);
    const nextStatus = statuses.items.find((status) => status.id !== epic.statusId)!;
    await update({ id: created, version: epic.version, statusName: nextStatus.label });
    await call(DeleteEpicParamsSchema, handleDeleteEpic, { id: created });

    expect(
      sqlite
        .prepare('SELECT fact, actor_session_id FROM work_events WHERE epic_id = ? ORDER BY rowid')
        .all(created),
    ).toEqual([
      { fact: 'epic_created', actor_session_id: RESOLVED_SESSION_ID },
      { fact: 'epic_updated', actor_session_id: RESOLVED_SESSION_ID },
      { fact: 'epic_deleted', actor_session_id: RESOLVED_SESSION_ID },
    ]);
  });

  it('records no session for a guest', async () => {
    const guest = await storage.createGuest(
      {
        projectId: project.id,
        name: 'Guest',
        description: null,
        tmuxSessionId: 'guest-tmux',
        lastSeenAt: '2026-01-01T00:00:00.000Z',
      },
      '123 $0 1700000000',
    );
    caller = {
      type: 'guest',
      guest: { id: guest.id, name: guest.name, projectId: project.id, tmuxSessionId: 'guest-tmux' },
      project: { id: project.id, name: project.name, rootPath: project.rootPath },
    };
    const created = createdId(await create({ title: 'Guest epic' }));

    expect(
      sqlite
        .prepare('SELECT actor_type, actor_session_id FROM work_events WHERE epic_id = ?')
        .get(created),
    ).toEqual({ actor_type: 'guest', actor_session_id: null });
  });

  describe('the usage run of the caller', () => {
    const runIds = (epicId: string) =>
      (
        sqlite
          .prepare('SELECT actor_run_id AS runId FROM work_events WHERE epic_id = ? ORDER BY rowid')
          .all(epicId) as { runId: string | null }[]
      ).map((row) => row.runId);
    const usage = () => new SessionUsageStore(drizzle(sqlite), new ProjectWriteGate());

    function run(id: string, ordinal: number, projectId = project.id) {
      sqlite
        .prepare(
          `INSERT INTO usage_runs (id, project_id, session_id, ordinal, kind, started_at, updated_at)
           VALUES (?, ?, ?, ?, 'launch', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        )
        .run(id, projectId, RESOLVED_SESSION_ID, ordinal);
    }
    function end(id: string) {
      sqlite
        .prepare(
          `UPDATE usage_runs SET ended_at = '2026-01-01T00:01:00.000Z', capture_state = 'final_pending'
           WHERE id = ?`,
        )
        .run(id);
    }

    it('links create, status change and delete through a session prefix to the open run', async () => {
      run('run-a', 0);
      const created = createdId(await create({ title: 'Tracked' }));
      const epic = await storage.getEpic(created);
      const statuses = await storage.listStatuses(project.id);
      const next = statuses.items.find((status) => status.id !== epic.statusId)!;
      await update({ id: created, version: epic.version, statusName: next.label });
      await call(DeleteEpicParamsSchema, handleDeleteEpic, { id: created });

      expect(runIds(created)).toEqual(['run-a', 'run-a', 'run-a']);
    });

    it('lists only the run that wrote under a root, not the later run of the same session', async () => {
      run('run-a', 0);
      const rootId = createdId(await create({ title: 'Phase X', kind: 'phase' }));
      await create({ title: 'Task', parentId: rootId });
      end('run-a');
      run('run-b', 1);

      expect(usage().listRunLinks(project.id, { phaseId: rootId })).toEqual([
        { runId: 'run-a', phaseIds: [rootId], correctionPhaseIds: [] },
      ]);
    });

    it('returns a run that touched two roots once, with both roots', async () => {
      run('run-a', 0);
      const first = createdId(await create({ title: 'Phase X', kind: 'phase' }));
      const second = createdId(await create({ title: 'Phase Y', kind: 'phase' }));
      await create({ title: 'Task', parentId: first });
      const roots = [first, second].sort();

      expect(usage().listRunLinks(project.id, { runIds: ['run-a', 'run-none'] })).toEqual([
        { runId: 'run-a', phaseIds: roots, correctionPhaseIds: [] },
      ]);
      expect(usage().listRunLinks(project.id, { phaseId: second })).toEqual([
        { runId: 'run-a', phaseIds: roots, correctionPhaseIds: [] },
      ]);
    });

    it('stores no run when the session run ended or belongs to another project', async () => {
      const other = await storage.createProject({
        name: 'Other',
        description: null,
        rootPath: '/tmp/other',
        isTemplate: false,
      });
      run('run-other', 0, other.id);
      const foreign = createdId(await create({ title: 'Foreign' }));
      run('run-a', 1);
      end('run-a');
      const ended = createdId(await create({ title: 'Ended' }));

      expect([...runIds(foreign), ...runIds(ended)]).toEqual([null, null]);
    });

    it('keeps the epic and its history row when the run lookup fails', async () => {
      run('run-a', 0);
      const lookup = jest
        .spyOn(SessionUsageStore.prototype, 'openRunIdSync')
        .mockImplementation(() => {
          throw new Error('lookup failed');
        });
      try {
        const created = createdId(await create({ title: 'Kept' }));
        expect(
          sqlite
            .prepare('SELECT actor_session_id, actor_run_id FROM work_events WHERE epic_id = ?')
            .get(created),
        ).toEqual({ actor_session_id: RESOLVED_SESSION_ID, actor_run_id: null });
      } finally {
        lookup.mockRestore();
      }
    });

    it('stores no run for a REST write or a guest write', async () => {
      run('run-a', 0);
      const rest = await epicsService.createEpicForProject(project.id, { title: 'REST' });
      const guest = await storage.createGuest(
        {
          projectId: project.id,
          name: 'Guest',
          description: null,
          tmuxSessionId: 'guest-tmux',
          lastSeenAt: '2026-01-01T00:00:00.000Z',
        },
        '123 $0 1700000000',
      );
      caller = {
        type: 'guest',
        guest: {
          id: guest.id,
          name: guest.name,
          projectId: project.id,
          tmuxSessionId: 'guest-tmux',
        },
        project: { id: project.id, name: project.name, rootPath: project.rootPath },
      };
      const guestEpic = createdId(await create({ title: 'Guest epic' }));

      expect([...runIds(rest.id), ...runIds(guestEpic)]).toEqual([null, null]);
    });
  });
});
