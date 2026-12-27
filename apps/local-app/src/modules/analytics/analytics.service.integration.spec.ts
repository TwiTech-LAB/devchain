import { Test } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { createTestDatabase } from '../../common/test/test-database.helper';
import { NotFoundError, ValidationError } from '../../common/errors/error-types';
import { createTrackInput } from '../../../test/factories/track';
import { STORAGE_SERVICE } from '../storage/interfaces/storage.interface';
import { LocalStorageService } from '../storage/local/local-storage.service';
import { ProjectWriteGate } from '../storage/write-gate/project-write-gate';
import { SessionUsageStore } from '../storage/sessions/session-usage.store';
import { EpicsService } from '../epics/services/epics.service';
import { EventsService } from '../events/services/events.service';
import type { EventLogService } from '../events/services/event-log.service';
import type { SettingsService } from '../settings/services/settings.service';
import { ManagedProjectionLock } from '../external-integrations/subscribers/managed-projection-lock';
import { AnalyticsService, workFilters } from './analytics.service';
import { AnalyticsTracking } from './analytics-tracking';

const start = '2025-01-01T00:00:00.000Z';
const middle = '2025-02-01T00:00:00.000Z';
const end = '2025-03-01T00:00:00.000Z';

// SQLite exercises the recorder, live joins and scope changes in one database.
describe('AnalyticsService', () => {
  let sqlite: ReturnType<typeof createTestDatabase>['sqlite'];
  let db: ReturnType<typeof createTestDatabase>['db'];
  let gate: ProjectWriteGate;
  let storage: LocalStorageService;
  let service: AnalyticsService;
  let tracking: AnalyticsTracking;
  let epics: EpicsService;
  let projectId: string;
  const project = (name: string) =>
    storage.createProject({ name, description: null, rootPath: '/tmp/' + name, isTemplate: false });
  beforeEach(async () => {
    const database = createTestDatabase();
    ({ sqlite, db } = database);
    sqlite.pragma('foreign_keys = ON');
    gate = new ProjectWriteGate();
    storage = new LocalStorageService(database.db, undefined, undefined, gate);
    const module = await Test.createTestingModule({
      providers: [
        AnalyticsService,
        AnalyticsTracking,
        { provide: STORAGE_SERVICE, useValue: storage },
      ],
    }).compile();
    await module.init();
    service = module.get(AnalyticsService);
    tracking = module.get(AnalyticsTracking);
    const emitter = new EventEmitter2();
    epics = new EpicsService(
      storage,
      new EventsService(emitter, { announceCommitted: jest.fn() } as unknown as EventLogService),
      { getAutoCleanStatusIds: () => [] } as unknown as SettingsService,
      emitter,
      gate,
      {} as never,
      { pullNow: jest.fn() } as never,
      new ManagedProjectionLock(),
      { isClaimedHost: () => false },
      { write: jest.fn() },
    );
    projectId = (await project('analytics')).id;
  });
  afterEach(() => sqlite.close());
  const root = (trackId?: string) =>
    epics.createEpicForProject(projectId, { title: 'Delivery', kind: 'phase', trackId });
  const fix = (id: string, trackId?: string) =>
    epics.createEpicForProject(projectId, {
      title: 'Correction',
      trackId,
      kind: 'remediation',
      relation: { relation: 'related', relatedEpicId: id },
    });
  function dateRows() {
    // Fast writes can share both timestamps. Assign a deterministic event order.
    sqlite.exec(
      "UPDATE work_events SET occurred_at=strftime('%Y-%m-%dT%H:%M:%fZ','2025-01-01', '+' || rowid || ' seconds')",
    );
  }
  it('initializes the instance marker once and uses earlier project evidence', async () => {
    const marker = sqlite.prepare(
      "select id,value,updated_at from settings where key='analytics.trackingStartedAt'",
    );
    const gates = sqlite.prepare(
      "select id,value,updated_at from settings where key='analytics.gatesStartedAt'",
    );
    const started = gates.get();
    expect(started).toMatchObject({ value: tracking.gatesStartedAt });
    const before = marker.get();
    expect(before).toMatchObject({ value: tracking.startedAt });
    await tracking.onModuleInit();
    expect(marker.get()).toEqual(before);
    expect(gates.get()).toEqual(started);
    expect((await service.getOverview({ projectId })).coverage).toMatchObject({
      rowCount: 0,
      collectedSince: tracking.startedAt,
    });
    await root();
    dateRows();
    expect((await service.getOverview({ projectId })).coverage).toMatchObject({
      rowCount: 1,
      collectedSince: '2025-01-01T00:00:01.000Z',
      missingActorDetails: 1,
    });
  });
  it('distinguishes unknown actor roles from absent snapshots and omits unavailable task measures', async () => {
    const parent = await root();
    await fix(parent.id);
    dateRows();
    sqlite
      .prepare(
        "UPDATE work_events SET actor_type='agent',actor_agent_id='a',actor_role='planner',actor_name='A',actor_provider='p',actor_model='m' WHERE epic_id=?",
      )
      .run(parent.id);
    expect(await service.getOverview({ projectId })).toMatchObject({
      coverage: { rowCount: 2, unknownRoles: 1, missingActorDetails: 1 },
      measures: { reopenedTasks: { available: false }, withRemediation: { numerator: 1 } },
    });
    const detail = await service.getWork({ projectId, epicId: parent.id });
    expect(detail.summary.remediations).toMatchObject([
      { title: 'Correction', linkState: 'linked' },
    ]);
    expect(detail.evidence[0]).toMatchObject({
      actorName: 'A',
      actorRole: 'planner',
      actorModel: 'm',
    });
  });
  it('finds the oldest matching root before paging 501 roots', async () => {
    const oldest = await root();
    await fix(oldest.id);
    for (let i = 0; i < 500; i++) await root();
    dateRows();
    expect((await service.getOverview({ projectId })).measures.withRemediation).toMatchObject({
      numerator: 1,
      denominator: 501,
    });
    expect(await service.listWork({ projectId, filter: 'with_remediation' })).toMatchObject({
      total: 1,
      items: [{ rootId: oldest.id }],
    });
    expect((await service.listWork({ projectId, limit: 500 })).items).toHaveLength(200);
    expect((await service.listWork({ projectId, offset: 500 })).items[0].rootId).toBe(oldest.id);
    expect((await service.listWork({ projectId, q: oldest.id.slice(0, 12) })).total).toBe(1);
  });
  it('scopes by live location or the deleted root’s last track after track removal', async () => {
    const track = await storage.createTrack(createTrackInput(projectId));
    const live = await root(track.id);
    const deleted = await root(track.id);
    await epics.deleteEpic(deleted.id);
    await storage.updateTrack(track.id, { status: 'removing' });
    await storage.runInSyncTransaction(() => storage.deleteTrackStackInTransaction(track.id));
    dateRows();
    expect(await service.listWork({ projectId })).toMatchObject({
      total: 1,
      items: [{ rootId: live.id, trackId: null }],
    });
    expect(await service.listWork({ projectId, track: 'all', state: 'removed' })).toMatchObject({
      total: 1,
      items: [{ rootId: deleted.id, title: null, removedTrack: true }],
    });
    await expect(service.getWork({ projectId, epicId: deleted.id })).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
  it('uses the creation range only for delivery roots and retains deleted remediation evidence', async () => {
    const old = await root();
    const current = await root();
    const prior = await fix(old.id);
    const later = await fix(current.id);
    await epics.createEpicForProject(projectId, { title: 'Child', parentId: later.id });
    await epics.deleteEpic(later.id);
    dateRows();
    const setDate = sqlite.prepare(
      "update work_events set occurred_at=? where epic_id=? and fact='epic_created'",
    );
    setDate.run(middle, current.id);
    setDate.run(middle, prior.id);
    sqlite
      .prepare(
        "update work_events set occurred_at=replace(occurred_at,'2025-01','2025-03') where root_epic_id=?",
      )
      .run(later.id);
    expect(await service.listWork({ projectId, from: middle, to: end })).toMatchObject({
      total: 1,
      items: [{ rootId: current.id, remediationCount: 1 }],
    });
    const detail = await service.getWork({ projectId, epicId: current.id });
    expect(detail.summary.remediations).toMatchObject([
      {
        epicId: later.id,
        taskCount: 1,
        deleted: true,
        title: null,
        settledTimeMs: 0,
        settledTimeMissing: false,
      },
    ]);
    expect(detail.timeline.find((i) => i.type === 'remediation')).toMatchObject({
      epicId: later.id,
      deleted: true,
      taskCount: 1,
    });
  });
  it.each([
    ['actual', 32, false],
    ['empty', 0, false],
    ['missing', null, true],
  ] as const)(
    'reports %s direct settled time at removal',
    async (mode, settledTimeMs, settledTimeMissing) => {
      const parent = await root();
      const task = await epics.createEpicForProject(projectId, {
        title: 'Child',
        parentId: parent.id,
      });
      if (mode === 'actual') {
        const insert = sqlite.prepare(
          `INSERT INTO epic_time_segments (id, project_id, epic_id, session_id_snapshot, agent_id_snapshot, agent_name_snapshot, started_at, last_activity_at, closed_at, duration_ms, created_at, updated_at) VALUES (?, ?, ?, 's','a','name', ?, ?, ?, ?, ?, ?)`,
        );
        for (const [id, duration] of [
          [parent.id, 10],
          [task.id, 22],
        ])
          insert.run(id, projectId, id, start, middle, middle, duration, start, middle);
      }
      await epics.deleteEpic(parent.id);
      dateRows();
      if (mode === 'missing')
        sqlite
          .prepare(
            "UPDATE work_events SET detail_json=NULL WHERE fact='epic_deleted' AND epic_id=?",
          )
          .run(task.id);
      expect((await service.getWork({ projectId, epicId: parent.id })).summary).toMatchObject({
        settledTimeMs,
        settledTimeMissing,
      });
    },
  );
  it('keeps the time of each run and phase after an epic is deleted', async () => {
    const a = await root();
    const b = await root();
    const task = await epics.createEpicForProject(projectId, { title: 'Task', parentId: b.id });
    const correction = await fix(a.id);
    const at = (hour: string) => `2025-01-01T${hour}:00:00.000Z`;
    const run = sqlite.prepare(
      `INSERT INTO usage_runs (id, project_id, session_id, ordinal, kind, started_at, updated_at)
       VALUES (?, ?, 's', ?, ?, ?, ?)`,
    );
    run.run('launch', projectId, 0, 'launch', at('10'), at('10'));
    run.run('restore', projectId, 1, 'restore', at('14'), at('14'));
    const segment = sqlite.prepare(
      `INSERT INTO epic_time_segments (id, project_id, epic_id, session_id_snapshot, agent_id_snapshot, agent_name_snapshot, started_at, last_activity_at, closed_at, duration_ms, created_at, updated_at) VALUES (?, ?, ?, 's','a','name', ?, ?, ?, ?, ?, ?)`,
    );
    for (const [id, epicId, hour, ms] of [
      ['a-launch', a.id, '10', 1],
      ['a-restore', a.id, '15', 2],
      ['b-before', b.id, '09', 4],
      ['b-launch', b.id, '11', 8],
      ['b-restore', b.id, '14', 16],
      ['task-restore', task.id, '16', 32],
      ['correction-restore', correction.id, '17', 64],
    ] as const)
      segment.run(id, projectId, epicId, at(hour), at(hour), at(hour), ms, at(hour), at(hour));
    const store = new SessionUsageStore(db, gate);
    const before = store.listRunTimes(projectId);
    const time = (runId: string, phaseId: string, ms: number, isCorrection = false) => ({
      runId,
      phaseId,
      correction: isCorrection,
      day: '2025-01-01',
      ms,
    });
    expect(before).toHaveLength(5);
    expect(before).toEqual(
      expect.arrayContaining([
        time('launch', a.id, 1),
        time('launch', b.id, 8),
        time('restore', a.id, 2),
        time('restore', b.id, 48),
        time('restore', a.id, 64, true),
      ]),
    );

    sqlite.exec(
      "CREATE TRIGGER reject_delete BEFORE DELETE ON epics BEGIN SELECT RAISE(ABORT, 'delete rejected'); END",
    );
    await expect(epics.deleteEpic(b.id)).rejects.toThrow('delete rejected');
    sqlite.exec('DROP TRIGGER reject_delete');
    expect(store.listRunTimes(projectId)).toEqual(before);

    await epics.deleteEpic(b.id);
    await epics.deleteEpic(correction.id);
    expect(store.listRunTimes(projectId)).toEqual(before);
    const { detail } = sqlite
      .prepare(
        "SELECT detail_json AS detail FROM work_events WHERE fact='epic_deleted' AND epic_id=?",
      )
      .get(b.id) as { detail: string };
    expect(JSON.parse(detail)).toEqual({
      settledTimeMs: 28,
      runs: [
        { runId: null, day: '2025-01-01', ms: 4 },
        { runId: 'launch', day: '2025-01-01', ms: 8 },
        { runId: 'restore', day: '2025-01-01', ms: 16 },
      ],
    });
  });
  it('rejects foreign tracks and roots and isolates project counts and history', async () => {
    const other = await project('other');
    const foreign = await epics.createEpicForProject(other.id, {
      title: 'Foreign',
      kind: 'general',
    });
    const track = await storage.createTrack(createTrackInput(other.id));
    const own = await root();
    dateRows();
    await expect(service.getWork({ projectId, epicId: foreign.id })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(service.listWork({ projectId, track: track.id })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(await service.listWork({ projectId, track: 'all' })).toMatchObject({
      total: 1,
      items: [{ rootId: own.id }],
    });
    expect(await service.getOverview({ projectId })).toMatchObject({
      coverage: { rowCount: 1 },
      measures: { workStarted: { ids: [own.id] } },
    });
    expect(
      (await service.getWork({ projectId, epicId: own.id })).evidence.map((e) => e.epicId),
    ).toEqual([own.id]);
  });

  async function workflow(trackId?: string) {
    const provider = await storage.createProvider({ name: 'analytics-provider' });
    async function agent(familySlug: string) {
      const profile = await storage.createAgentProfile({ projectId, name: familySlug, familySlug });
      const config = await storage.createProfileProviderConfig({
        profileId: profile.id,
        providerId: provider.id,
        name: 'default',
        model: 'configured',
        env: null,
        options: null,
      });
      return storage.createAgent({
        projectId,
        profileId: profile.id,
        providerConfigId: config.id,
        trackId,
        name: familySlug,
      });
    }
    const worker = await agent('coder');
    const manager = await agent('epic manager');
    const statuses = (await storage.listStatuses(projectId)).items;
    const status = (name: string) => statuses.find((s) => s.label === name)!.id;
    const submitter = { actor: { type: 'agent' as const, id: worker.id } };
    const receiver = { actor: { type: 'agent' as const, id: manager.id } };
    async function submit(parentId: string) {
      const task = await epics.createEpicForProject(projectId, {
        title: 'Task',
        parentId,
        agentId: worker.id,
        statusId: status('In Progress'),
      });
      return epics.updateEpic(
        task.id,
        { statusId: status('Review'), agentId: manager.id },
        task.version,
        submitter,
      );
    }
    return { submit, worker, submitter, receiver, status };
  }

  // A Board parent edit moves a returned task; the manager accepts its resubmission under B.
  async function movedTask() {
    const a = await root();
    const b = await root();
    const { submit, status, worker, submitter, receiver } = await workflow();
    const submitted = await submit(a.id);
    const returned = await epics.updateEpic(
      submitted.id,
      { agentId: worker.id },
      submitted.version,
      receiver,
    );
    const moved = await epics.updateEpic(returned.id, { parentId: b.id }, returned.version);
    const resubmitted = await epics.updateEpic(
      moved.id,
      { agentId: receiver.actor.id },
      moved.version,
      submitter,
    );
    const accepted = await epics.updateEpic(
      resubmitted.id,
      { statusId: status('Done') },
      resubmitted.version,
      receiver,
    );
    return { a, b, task: accepted, status };
  }
  const taskMeasures = async () => {
    const { reopenedTasks } = (await service.getOverview({ projectId })).measures;
    if (!reopenedTasks.available) throw new Error('Expected recorded workflow');
    return reopenedTasks;
  };

  it('derives the attempts of a moved task over its whole life under its current root only', async () => {
    const { a, b, task } = await movedTask();
    dateRows();
    const measures = await taskMeasures();
    expect(measures.firstPassAccepted).toMatchObject({
      numerator: 0,
      denominator: 1,
      denominatorIds: [task.id],
    });
    expect(measures.returnedTasks).toMatchObject({ numerator: 1, rootIds: [b.id] });
    expect(await service.listWork({ projectId, filter: 'returned_tasks' })).toMatchObject({
      total: 1,
      items: [{ rootId: b.id, taskCount: 1, returnedCount: 1 }],
    });
    const owner = await service.getWork({ projectId, epicId: b.id });
    expect(owner.header).toMatchObject({ taskCount: 1, returnedCount: 1 });
    expect(owner.tasks).toMatchObject([
      {
        taskId: task.id,
        attempts: [
          { number: 1, outcome: 'returned' },
          { number: 2, outcome: 'accepted' },
        ],
      },
    ]);
    expect(owner.timeline.map((i) => i.type)).toContain('task_returned');
    expect(owner.evidence.filter((e) => e.epicId === task.id)).toHaveLength(6);
    const former = await service.getWork({ projectId, epicId: a.id });
    expect(former.header).toMatchObject({ taskCount: 0, returnedCount: 0 });
    expect(former.tasks).toEqual([]);
    expect(former.evidence.map((e) => e.epicId)).toEqual([a.id]);
    // Stored rows keep the root of each action, so one run links both roots.
    sqlite.prepare("UPDATE work_events SET actor_run_id='run' WHERE epic_id=?").run(task.id);
    expect(new SessionUsageStore(db, gate).listRunLinks(projectId, { runIds: ['run'] })).toEqual([
      { runId: 'run', phaseIds: [a.id, b.id].sort(), correctionPhaseIds: [] },
    ]);
  });

  it('counts the reopening of a task moved back after acceptance under its former root', async () => {
    const { a, b, task, status } = await movedTask();
    const back = await epics.updateEpic(task.id, { parentId: a.id }, task.version);
    await epics.updateEpic(back.id, { statusId: status('In Progress') }, back.version);
    dateRows();
    const measures = await taskMeasures();
    expect(measures).toMatchObject({ numerator: 1, ids: [task.id], rootIds: [a.id] });
    const owner = await service.getWork({ projectId, epicId: a.id });
    expect(owner.header).toMatchObject({ taskCount: 1, reopenedCount: 1 });
    expect(owner.tasks).toMatchObject([
      {
        taskId: task.id,
        attempts: [
          { number: 1, outcome: 'returned' },
          { number: 2, outcome: 'accepted' },
        ],
      },
    ]);
    expect((await service.getWork({ projectId, epicId: b.id })).tasks).toEqual([]);
  });

  it('treats a phase that became a child and was deleted as a deleted task, never a root', async () => {
    const a = await root();
    const c = await root();
    const child = await epics.updateEpic(c.id, { parentId: a.id }, c.version);
    expect(child.kind).toBeNull();
    await epics.deleteEpic(c.id);
    dateRows();
    expect(await service.listWork({ projectId, track: 'all' })).toMatchObject({
      total: 1,
      items: [{ rootId: a.id, taskCount: 1 }],
    });
    expect((await service.getOverview({ projectId })).measures.workStarted.ids).toEqual([a.id]);
    expect(await service.openablePhaseIds(projectId, [c.id, a.id])).toEqual(new Set([a.id]));
    await expect(service.getWork({ projectId, epicId: c.id })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    const detail = await service.getWork({ projectId, epicId: a.id });
    expect(detail.tasks).toMatchObject([{ taskId: c.id, title: null }]);
    expect(detail.evidence.filter((e) => e.epicId === c.id).map((e) => e.fact)).toEqual([
      'epic_created',
      'epic_updated',
      'epic_deleted',
    ]);
  });

  it('keeps the submitted attempt when transferring the group before acceptance', async () => {
    const track = await storage.createTrack(createTrackInput(projectId));
    const parent = await root(track.id);
    const { submit, status } = await workflow(track.id);
    const task = await submit(parent.id);
    await epics.transferEpicGroup({
      parentId: parent.id,
      targetTrackId: null,
      updates: [parent, task].map(({ id, version }) => ({ id, version, agentId: null })),
    });
    await epics.updateEpic(
      task.id,
      { statusId: status('Done') },
      (await storage.getEpic(task.id)).version,
    );
    dateRows();
    expect(await service.listWork({ projectId, track: track.id })).toMatchObject({ total: 0 });
    expect(await service.getWork({ projectId, epicId: parent.id })).toMatchObject({
      header: { trackId: null },
      tasks: [
        {
          attempts: [
            { outcome: 'accepted', configuredModel: 'configured', submitterRole: 'coder' },
          ],
        },
      ],
    });
  });

  it('reconciles all filters against their distinct contributing roots in each scope and range', async () => {
    const trackId = (await storage.createTrack(createTrackInput(projectId))).id;
    const { submit, status, receiver, worker } = await workflow();
    const parent = await root();
    for (let i = 0; i < 2; i++) {
      const task = await submit(parent.id);
      const accepted = await epics.updateEpic(
        task.id,
        { statusId: status('Done') },
        task.version,
        receiver,
      );
      await epics.updateEpic(
        task.id,
        { statusId: status('In Progress'), agentId: worker.id },
        accepted.version,
        receiver,
      );
    }
    const returned = await submit(parent.id);
    await epics.updateEpic(returned.id, { agentId: worker.id }, returned.version, receiver);
    for (const [scope, count] of [
      [undefined, 3],
      [undefined, 2],
      [trackId, 2],
      [trackId, 2],
      [trackId, 1],
      [undefined, 0],
    ] as const) {
      const delivery = await root(scope);
      for (let i = 0; i < count; i++) await fix(delivery.id, scope);
    }
    const unclassified = await epics.createEpicForProject(projectId, { title: 'Unknown' });
    dateRows();
    sqlite
      .prepare('update work_events set occurred_at=? where root_epic_id=?')
      .run(middle, unclassified.id);
    for (const track of ['main', trackId, 'all']) {
      for (const to of [middle, end]) {
        const query = { projectId, track, from: start, to };
        const { measures, chart, coverage } = await service.getOverview(query);
        const reopened = measures.reopenedTasks;
        if (!reopened.available) throw new Error('Expected recorded workflow');
        const totals = {
          work_started: measures.workStarted.numerator,
          with_remediation: measures.withRemediation.contributingRoots,
          follow_ups: measures.followUps.contributingRoots,
          remediation_none: chart.buckets.reduce((n, b) => n + b.none.count, 0),
          remediation_one: chart.buckets.reduce((n, b) => n + b.one.count, 0),
          reopened_tasks: reopened.contributingRoots,
          returned_tasks: reopened.returnedTasks.contributingRoots,
          unclassified: coverage.unclassified,
        };
        expect(coverage.unclassified).toBe(to === end && track !== trackId ? 1 : 0);
        expect(measures.workStarted.numerator).toBe(track === 'all' ? 7 : track === 'main' ? 4 : 3);
        expect((await service.listWork(query)).total).toBe(
          measures.workStarted.numerator + coverage.unclassified,
        );
        for (const filter of workFilters) {
          const { items, total } = await service.listWork({ ...query, filter });
          expect(total).toBe(totals[filter]);
          expect(new Set(items.map((item) => item.rootId)).size).toBe(total);
          if (filter === 'unclassified') expect(items.every((i) => i.unclassified)).toBe(true);
          if (filter === 'work_started') expect(items.some((i) => i.unclassified)).toBe(false);
          if (track === 'all' && filter === 'follow_ups') {
            expect(measures.followUps).toMatchObject({
              unit: 'remediation_epics',
              numerator: 5,
              contributingRoots: 4,
            });
            expect(items.reduce((n, r) => n + r.followUpCount, 0)).toBe(5);
          }
          if (track === 'all' && filter === 'reopened_tasks') {
            expect(reopened).toMatchObject({ unit: 'tasks', numerator: 2, contributingRoots: 1 });
            expect(items).toMatchObject([{ rootId: parent.id, reopenedCount: 2 }]);
          }
          if (track === 'all' && filter === 'returned_tasks')
            expect(items).toMatchObject([{ rootId: parent.id, returnedCount: 1 }]);
        }
      }
    }
    expect(await service.listWork({ projectId, q: 'KNOwN' })).toMatchObject({
      total: 1,
      items: [{ rootId: unclassified.id, unclassified: true }],
    });

    // Nobody sets the kind of an older epic, but its remediation shows that it was delivered.
    await fix(unclassified.id);
    const { measures, coverage } = await service.getOverview({ projectId });
    expect(coverage.unclassified).toBe(0);
    expect(measures.withRemediation.ids).toContain(unclassified.id);
    expect(await service.listWork({ projectId, q: 'KNOwN' })).toMatchObject({
      items: [{ kind: 'phase', unclassified: false, remediationCount: 1 }],
    });
  });
});
