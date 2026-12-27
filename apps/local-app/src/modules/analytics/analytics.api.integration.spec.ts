import { randomUUID } from 'node:crypto';
import { AnalyticsUsageService } from './analytics-usage.service';
import { SessionUsageStore } from '../storage/sessions/session-usage.store';
import { extractCopilotUsage } from '../session-reader/parsers/copilot-jsonl.parser';
import { deriveUsage } from '../session-usage/usage-derivation';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { usageRuns, usageRunModels } from '../storage/db/schema';
import type { AnalyticsUsageDto, AnalyticsWorkUsageDto } from './analytics.dto';
import { EpicTimeStore } from '../epic-time/services/epic-time.store';
import { PricingService, type ModelPricing } from '../session-reader/services/pricing.service';
import { usageGroup } from './usage-groups';
import { Test, type TestingModule } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestDatabase } from '../../common/test/test-database.helper';
import { AllExceptionsFilter } from '../../common/filters/http-exception.filter';
import { createTrackInput } from '../../../test/factories/track';
import { STORAGE_SERVICE } from '../storage/interfaces/storage.interface';
import { LocalStorageService } from '../storage/local/local-storage.service';
import { ProjectWriteGate } from '../storage/write-gate/project-write-gate';
import { DB_CONNECTION } from '../storage/db/db.provider';
import { EpicsService } from '../epics/services/epics.service';
import { EventsService } from '../events/services/events.service';
import type { EventLogService } from '../events/services/event-log.service';
import type { SettingsService } from '../settings/services/settings.service';
import { ManagedProjectionLock } from '../external-integrations/subscribers/managed-projection-lock';
import { AnalyticsController } from './analytics.controller';
import { AnalyticsService, workFilters } from './analytics.service';
import { AnalyticsTracking } from './analytics-tracking';
import type {
  AnalyticsGatesDto,
  AnalyticsOverviewDto,
  AnalyticsSpendDto,
  AnalyticsWorkDetailDto,
  AnalyticsWorkListDto,
} from './analytics.dto';

// Fixed rates keep the amounts below independent of the next price refresh.
const RATES: Record<string, ModelPricing> = {
  alpha: { input_cost_per_token: 1, output_cost_per_token: 2, cache_read_input_token_cost: 0.5 },
  beta: { input_cost_per_token: 3, output_cost_per_token: 3 },
};
const catalog: Pick<PricingService, 'getPricing' | 'hasPricing' | 'getSnapshotDate'> = {
  getPricing: (model) => RATES[model] ?? null,
  hasPricing: (model) => model in RATES,
  getSnapshotDate: () => '2026-12-17',
};

const MISSING_PROJECT_ID = '99999999-9999-4999-8999-999999999999';

// Layer: Fastify over the migrated schema, so query parsing, the error filter and the
// project scoping of the service are proven together.
describe('Analytics API', () => {
  let sqlite: ReturnType<typeof createTestDatabase>['sqlite'];
  let app: NestFastifyApplication;
  let moduleRef: TestingModule;
  let storage: LocalStorageService;
  let epics: EpicsService;

  beforeEach(async () => {
    const database = createTestDatabase();
    sqlite = database.sqlite;
    sqlite.pragma('foreign_keys = ON');
    const gate = new ProjectWriteGate();
    storage = new LocalStorageService(database.db, undefined, undefined, gate);
    gate.bindStorage(storage);
    moduleRef = await Test.createTestingModule({
      controllers: [AnalyticsController],
      providers: [
        AnalyticsService,
        AnalyticsTracking,
        AnalyticsUsageService,
        SessionUsageStore,
        EpicTimeStore,
        { provide: PricingService, useValue: catalog },
        { provide: ProjectWriteGate, useValue: gate },
        { provide: STORAGE_SERVICE, useValue: storage },
        { provide: DB_CONNECTION, useValue: database.db },
      ],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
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
  });

  afterEach(async () => {
    await app.close();
    await moduleRef.close();
    sqlite.close();
  });

  const project = (name: string) =>
    storage.createProject({ name, description: null, rootPath: '/tmp/' + name, isTemplate: false });
  const get = (url: string) => app.inject({ method: 'GET', url });

  it('serves the overview, work list and phase history of a seeded project', async () => {
    const { id: projectId } = await project('analytics');
    const other = await project('other');
    const root = await epics.createEpicForProject(projectId, { title: 'Delivery', kind: 'phase' });
    const fix = await epics.createEpicForProject(projectId, {
      title: 'Correction',
      kind: 'remediation',
      relation: { relation: 'related', relatedEpicId: root.id },
    });
    const foreign = await epics.createEpicForProject(other.id, { title: 'Other', kind: 'phase' });
    const foreignTrack = await storage.createTrack(createTrackInput(other.id));

    const overview = await get(`/api/analytics/overview?projectId=${projectId}&track=main`);
    expect(overview.statusCode).toBe(200);
    expect(overview.json<AnalyticsOverviewDto>()).toMatchObject({
      coverage: { rowCount: 2 },
      measures: { workStarted: { numerator: 1 }, withRemediation: { numerator: 1 } },
      chart: { unit: 'day', buckets: [{ one: { ids: [root.id] } }] },
    });

    const list = await get(
      `/api/analytics/work?projectId=${projectId}&filter=with_remediation&limit=10&offset=0`,
    );
    expect(list.statusCode).toBe(200);
    expect(list.json<AnalyticsWorkListDto>()).toMatchObject({
      total: 1,
      limit: 10,
      offset: 0,
      items: [{ rootId: root.id, title: 'Delivery', remediationCount: 1 }],
    });

    const snapshot = sqlite.prepare(
      `UPDATE work_events SET from_agent_id=?, from_agent_name=?, from_agent_role=?,
         to_agent_id=?, to_agent_name=?, to_agent_role=? WHERE epic_id=?`,
    );
    snapshot.run(null, null, null, 'agent-avery', 'Avery', null, root.id);
    snapshot.run('agent-avery', 'Avery', 'coder', 'agent-blake', 'Blake', 'epic manager', fix.id);
    const detail = await get(`/api/analytics/work/${root.id}?projectId=${projectId}&track=all`);
    expect(detail.statusCode).toBe(200);
    const body = detail.json<AnalyticsWorkDetailDto>();
    expect(body).toMatchObject({
      header: { rootId: root.id },
      summary: { remediations: [{ number: 1, title: 'Correction' }] },
    });
    const evidence = new Map(body.evidence.map((row) => [row.epicId, row]));
    expect(evidence.get(root.id)).toMatchObject({
      fromAgentId: null,
      fromAgentRole: null,
      toAgentName: 'Avery',
      toAgentRole: null,
    });
    expect(evidence.get(fix.id)).toMatchObject({
      fromAgentName: 'Avery',
      fromAgentRole: 'coder',
      toAgentName: 'Blake',
      toAgentRole: 'epic manager',
    });

    expect((await get('/api/analytics/overview')).statusCode).toBe(400);
    expect((await get(`/api/analytics/overview?projectId=${MISSING_PROJECT_ID}`)).statusCode).toBe(
      404,
    );
    expect(
      (await get(`/api/analytics/work?projectId=${projectId}&track=${foreignTrack.id}`)).statusCode,
    ).toBe(400);
    expect((await get(`/api/analytics/work?projectId=${projectId}&limit=201`)).statusCode).toBe(
      400,
    );

    const answer = async (epicId: string) => {
      const response = await get(`/api/analytics/work/${epicId}?projectId=${projectId}`);
      const { timestamp: _t, path: _p, ...body } = response.json<Record<string, unknown>>();
      return { status: response.statusCode, body: JSON.stringify(body).replaceAll(epicId, '<id>') };
    };
    const foreignAnswer = await answer(foreign.id);
    expect(foreignAnswer).toEqual(await answer(MISSING_PROJECT_ID));
    expect(foreignAnswer.status).toBe(404);
    expect(foreignAnswer.body).not.toContain(other.id);
  });

  it('scopes reviews by the current track of their phase and counts them by request date', async () => {
    const { id: projectId } = await project('reviews');
    const track = await storage.createTrack(createTrackInput(projectId));
    const root = await epics.createEpicForProject(projectId, {
      kind: 'general',
      title: 'Private phase title',
    });
    const url = '/api/analytics/gates?projectId=' + projectId;
    const gates = async (params = '') => {
      const response = await get(url + params);
      expect(response.statusCode).toBe(200);
      return response.json<AnalyticsGatesDto>();
    };
    expect(await gates()).toMatchObject({
      firstRecordedAt: null,
      finalReview: { requests: { count: null } },
    });
    const { initial, again } = await storage.runInSyncTransaction(() => {
      const round = (decision: 'approved' | 'changes_requested') => {
        const request = storage.appendGateRequestInTransaction({
          projectId,
          agentId: 'manager',
          recipientIds: ['lead'],
          attemptId: 'one',
          epics: [{ epicId: root.id, phaseRootId: root.id }],
        });
        storage.appendGateReplyInTransaction({
          projectId,
          agentId: 'lead',
          requestId: request.id,
          decision,
        });
        return request;
      };
      return { initial: round('changes_requested'), again: round('approved') };
    });
    const fix = await epics.createEpicForProject(projectId, {
      title: 'Fix',
      kind: 'remediation',
      relation: { relation: 'related', relatedEpicId: root.id },
    });
    await epics.deleteEpic(fix.id);
    const at = (day: number) => new Date(Date.UTC(2025, 0, day)).toISOString();
    const date = sqlite.prepare(
      'UPDATE gate_events SET recorded_at=? WHERE request_id=? AND fact=?',
    );
    for (const [row, day] of [
      [initial, 1],
      [again, 5],
    ] as const) {
      for (const fact of ['request', 'request_epic', 'delivery']) date.run(at(day), row.id, fact);
      date.run(at(day + 1), row.id, 'reply');
    }
    sqlite
      .prepare("UPDATE work_events SET occurred_at=? WHERE epic_id=? AND fact='epic_created'")
      .run(at(4), fix.id);
    sqlite.prepare('UPDATE epics SET track_id=? WHERE id=?').run(track.id, root.id);
    expect(await gates()).toMatchObject({
      firstRecordedAt: at(1),
      collectedSince: at(1),
      finalReview: { requests: { count: null } },
    });
    const scoped = await gates('&track=' + track.id);
    expect(scoped).toMatchObject({
      finalReview: {
        requests: { count: 2 },
        decisions: { count: 2 },
        firstPass: { approved: 0, of: 1 },
      },
      corrections: { byPath: { epic: { count: 1 } } },
    });
    expect(JSON.stringify(scoped)).not.toContain('Private phase title');
    expect(await gates('&track=all&from=' + at(5) + '&to=' + at(9))).toMatchObject({
      finalReview: { requests: { count: 1 }, firstPass: { of: null }, reReviews: { count: 1 } },
    });
    const detail = (
      await get('/api/analytics/work/' + root.id + '?projectId=' + projectId + '&track=' + track.id)
    ).json<AnalyticsWorkDetailDto>();
    expect(detail.reviews).toMatchObject({
      firstPass: false,
      rounds: [{ path: 'epic' }, { decision: 'approved' }],
    });
    expect(detail.timeline.filter((t) => t.type.startsWith('review_')).map((t) => t.type)).toEqual([
      'review_requested',
      'review_delivery',
      'review_decided',
      'review_requested',
      'review_delivery',
      'review_decided',
    ]);
  });

  async function approve(projectId: string, epicId: string) {
    await storage.runInSyncTransaction(() => {
      const request = storage.appendGateRequestInTransaction({
        projectId,
        agentId: 'manager',
        epics: [{ epicId, phaseRootId: epicId }],
        recipientIds: ['reviewer'],
        attemptId: 'one',
      });
      storage.appendGateReplyInTransaction({
        projectId,
        requestId: request.id,
        agentId: 'reviewer',
        decision: 'approved',
      });
    });
    // A read with no `to` leaves out the current millisecond, so date the facts a second back.
    sqlite.exec(
      "UPDATE gate_events SET recorded_at=strftime('%Y-%m-%dT%H:%M:%fZ',recorded_at,'-1 second')",
    );
  }
  const promotedPhase = async (projectId: string, trackId?: string) => {
    const parent = await epics.createEpicForProject(projectId, {
      title: 'Parent',
      kind: 'phase',
      trackId,
    });
    const child = await epics.createEpicForProject(projectId, {
      title: 'Phase',
      parentId: parent.id,
    });
    return epics.updateEpic(child.id, { parentId: null, kind: 'phase' }, child.version);
  };
  const createdAs = async (projectId: string, kind?: 'phase' | 'backlog') =>
    epics.createEpicForProject(projectId, { title: 'Phase', kind });
  const forget = (epicId: string) =>
    sqlite.prepare('DELETE FROM work_events WHERE epic_id=?').run(epicId);

  it.each([
    {
      name: 'a child promoted to a phase',
      create: (projectId: string) => promotedPhase(projectId),
      expected: { kind: 'phase', started: false, events: ['created', 'completed'] },
    },
    {
      name: 'an older root classified after collection began',
      create: async (projectId: string) => {
        const older = await createdAs(projectId);
        forget(older.id);
        return epics.updateEpic(older.id, { kind: 'phase' }, older.version);
      },
      expected: { kind: 'phase', started: false, events: ['completed'] },
    },
    {
      name: 'an older root with no recorded change',
      create: (projectId: string) => createdAs(projectId, 'phase'),
      unrecorded: true,
      expected: { kind: 'phase', started: false, events: [] },
    },
    {
      name: 'a backlog root that became a phase',
      create: async (projectId: string) => {
        const backlog = await createdAs(projectId, 'backlog');
        return epics.updateEpic(backlog.id, { kind: 'phase' }, backlog.version);
      },
      expected: { kind: 'phase', started: true, events: ['created', 'completed'] },
    },
    {
      name: 'a phase that became a child',
      create: async (projectId: string) => {
        const [phase, parent] = [
          await createdAs(projectId, 'phase'),
          await createdAs(projectId, 'phase'),
        ];
        return epics.updateEpic(phase.id, { parentId: parent.id }, phase.version);
      },
      expected: { kind: null, started: true, events: ['created', 'completed'] },
    },
    {
      name: 'a root created as a phase',
      create: (projectId: string) => createdAs(projectId, 'phase'),
      eligible: true,
      expected: { kind: 'phase', started: true, events: ['created', 'completed'] },
    },
  ])(
    'opens the recorded review of $name',
    async ({ create, expected, eligible = false, unrecorded = false }) => {
      const { id: projectId } = await project('recorded');
      const epic = await create(projectId);
      const done = (await storage.listStatuses(projectId)).items.find((s) => s.label === 'Done')!;
      await epics.updateEpic(epic.id, { statusId: done.id }, epic.version);
      if (unrecorded) forget(epic.id);
      // Fast writes can share a timestamp. Date the rows in write order.
      sqlite.exec(
        "UPDATE work_events SET actor_run_id='run', occurred_at=strftime('%Y-%m-%dT%H:%M:%fZ','2025-01-01','+' || rowid || ' seconds')",
      );
      run(projectId, 'run');
      const work = '/api/analytics/work/' + epic.id;
      const query = '?projectId=' + projectId;
      for (const path of [work, work + '/usage'])
        expect((await get(path + query)).statusCode).toBe(eligible ? 200 : 404);

      await approve(projectId, epic.id);
      for (const track of ['main', 'all']) {
        const gates = await get('/api/analytics/gates' + query + '&track=' + track);
        expect(gates.json()).toMatchObject({
          finalReview: {
            requests: { count: 1 },
            decisions: { count: 1 },
            firstPass: { approved: 1, of: 1, phaseIds: [epic.id] },
          },
        });
      }
      const detail = (await get(work + query)).json<AnalyticsWorkDetailDto>();
      expect(detail).toMatchObject({
        header: {
          rootId: epic.id,
          title: 'Phase',
          kind: expected.kind,
          statusMeaning: 'done',
          createdAt: expected.started ? expect.any(String) : null,
          elapsedMs: expected.started ? expect.any(Number) : null,
        },
        reviews: { firstPass: true, rounds: [{ decision: 'approved' }] },
        tasks: [],
      });
      expect(detail.summary.elapsedMs).toBe(detail.header.elapsedMs);
      expect(detail.timeline.map((t) => t.type)).toEqual([
        ...expected.events,
        'review_requested',
        'review_delivery',
        'review_decided',
      ]);
      const { phaseOnly, shared } = await phase(projectId, epic.id);
      expect([...phaseOnly, ...shared].map((r) => r.runId)).toEqual(unrecorded ? [] : ['run']);

      const cohort = [
        (await get('/api/analytics/overview' + query)).json<AnalyticsOverviewDto>().measures
          .workStarted.ids,
        (await workPage(projectId, '')).items.map((r) => r.rootId),
      ];
      for (const ids of cohort) expect(ids.includes(epic.id)).toBe(eligible);
    },
  );

  it('scopes a reviewed phase with no work-start row by its live, then its last recorded track', async () => {
    const { id: projectId } = await project('scoped');
    const { id: trackId } = await storage.createTrack(createTrackInput(projectId));
    const epic = await promotedPhase(projectId, trackId);
    await approve(projectId, epic.id);
    const visible = async (track: string) => {
      const query = `?projectId=${projectId}&track=${track}`;
      const gates = (await get('/api/analytics/gates' + query)).json<AnalyticsGatesDto>();
      const work = '/api/analytics/work/' + epic.id;
      const codes = [await get(work + query), await get(work + '/usage' + query)].map(
        (r) => r.statusCode,
      );
      return [gates.finalReview.requests.count, ...codes];
    };
    expect(await visible(trackId)).toEqual([1, 200, 200]);
    expect(await visible('main')).toEqual([null, 404, 404]);
    await epics.deleteEpic(epic.id);
    expect(await visible(trackId)).toEqual([1, 200, 200]);
    await storage.updateTrack(trackId, { status: 'removing' });
    await storage.runInSyncTransaction(() => storage.deleteTrackStackInTransaction(trackId));
    expect(await visible('main')).toEqual([null, 404, 404]);
    expect(await visible('all')).toEqual([1, 200, 200]);
    const detail = await get(`/api/analytics/work/${epic.id}?projectId=${projectId}&track=all`);
    expect(detail.json()).toMatchObject({
      header: { deleted: true, title: null, kind: 'phase', removedTrack: true, createdAt: null },
    });
  });

  const workPage = async (projectId: string, query: string) => {
    const response = await get(`/api/analytics/work?projectId=${projectId}&limit=50${query}`);
    expect(response.statusCode).toBe(200);
    return response.json<AnalyticsWorkListDto>();
  };
  const after = (cursor: string | null) => '&cursor=' + encodeURIComponent(cursor!);

  it('continues the work list after its cursor when a newer root or a status change lands between pages', async () => {
    const { id: projectId } = await project('paging');
    const seeded: string[] = [];
    for (let i = 0; i < 51; i++)
      seeded.push(
        (await epics.createEpicForProject(projectId, { title: 'P' + i, kind: 'phase' })).id,
      );
    sqlite.exec(
      "UPDATE work_events SET occurred_at=strftime('%Y-%m-%dT%H:%M:%fZ','2025-01-01', '+' || rowid || ' seconds')",
    );
    const first = await workPage(projectId, '');
    expect(first.items.map((i) => i.rootId)).toEqual(seeded.slice(1).reverse());
    expect(first.nextCursor).toEqual(expect.any(String));

    await epics.createEpicForProject(projectId, { title: 'Newer', kind: 'phase' });
    const next = await workPage(projectId, after(first.nextCursor));
    expect(next.items.map((i) => i.rootId)).toEqual([seeded[0]]);
    expect(next.nextCursor).toBeNull();

    // A root on page one leaves the status filter before page two is read.
    const label = first.items[0].statusLabel!;
    const state = '&state=' + encodeURIComponent(label);
    const filtered = await workPage(projectId, state);
    const statuses = (await storage.listStatuses(projectId)).items;
    const moved = await storage.getEpic(filtered.items[1].rootId);
    await epics.updateEpic(
      moved.id,
      { statusId: statuses.find((s) => s.label !== label)!.id },
      moved.version,
    );
    const rest = await workPage(projectId, state + after(filtered.nextCursor));
    const shown = [...filtered.items, ...rest.items].map((i) => i.rootId);
    expect(new Set(shown).size).toBe(shown.length);
    expect(rest.items.map((i) => i.rootId)).toEqual([seeded[1], seeded[0]]);

    expect((await get(`/api/analytics/work?projectId=${projectId}&cursor=bad`)).statusCode).toBe(
      400,
    );
  });

  it('keys every work page by the whole filtered set, without its titles', async () => {
    const { id: projectId } = await project('set-key');
    const seeded: string[] = [];
    for (let i = 0; i < 51; i++)
      seeded.push(
        (await epics.createEpicForProject(projectId, { title: 'P' + i, kind: 'phase' })).id,
      );
    sqlite.exec(
      "UPDATE work_events SET occurred_at=strftime('%Y-%m-%dT%H:%M:%fZ','2025-01-01', '+' || rowid || ' seconds')",
    );
    const label = (await workPage(projectId, '')).items[0].statusLabel!;
    const state = '&state=' + encodeURIComponent(label);
    const first = await workPage(projectId, state);
    const second = await workPage(projectId, state + after(first.nextCursor));
    expect(first.setKey).toMatch(/^[0-9a-f]{16}$/);
    expect(second.setKey).toBe(first.setKey);

    await storage.updateEpic(seeded[3], { title: 'Renamed' }, 1);
    expect((await workPage(projectId, state)).setKey).toBe(first.setKey);

    const statuses = (await storage.listStatuses(projectId)).items;
    const oldest = await storage.getEpic(seeded[0]);
    const other = statuses.find((s) => s.label !== label)!.id;
    const back = statuses.find((s) => s.label === label)!.id;
    const moved = await epics.updateEpic(oldest.id, { statusId: other }, oldest.version);
    const left = await workPage(projectId, state + after(first.nextCursor));
    expect(left).toMatchObject({ items: [], nextCursor: null, total: 50 });
    expect(left.setKey).not.toBe(first.setKey);
    await epics.updateEpic(oldest.id, { statusId: back }, moved.version);
    expect((await workPage(projectId, state)).setKey).toBe(first.setKey);
  });

  const from = '2025-01-01T00:00:00.000Z';
  const to = '2025-02-01T00:00:00.000Z';
  function run(projectId: string, id: string, extra: Partial<typeof usageRuns.$inferInsert> = {}) {
    const internal = { text: '/private/transcript.jsonl' };
    drizzle(sqlite)
      .insert(usageRuns)
      .values({
        id,
        projectId,
        sessionId: id,
        ordinal: 0,
        kind: 'launch',
        agentName: 'Former coder',
        agentRole: 'coder',
        providerName: 'provider',
        configuredModel: 'configured',
        configuredEffort: 'high',
        startedAt: from,
        updatedAt: from,
        captureState: 'complete',
        sourceKey: 'private-key',
        baseline: internal,
        checkpoint: internal,
        lastGood: internal,
        carried: internal,
        ...extra,
      })
      .run();
  }
  function model(
    runId: string,
    input: number | null,
    extra: Partial<typeof usageRunModels.$inferInsert> = {},
  ) {
    drizzle(sqlite)
      .insert(usageRunModels)
      .values({
        runId,
        model: 'observed',
        evidence: 'request',
        input,
        output: 0,
        cacheRead: 2,
        cacheWrite: null,
        requestCount: 1,
        recordedCostUsd: 0.25,
        ...extra,
      })
      .run();
  }
  const usage = async (projectId: string, query = '') => {
    const response = await get('/api/analytics/usage?projectId=' + projectId + query);
    expect(response.statusCode).toBe(200);
    return response.json<AnalyticsUsageDto>();
  };
  const phase = async (projectId: string, epicId: string, track = 'main') => {
    const response = await get(
      `/api/analytics/work/${epicId}/usage?projectId=${projectId}&track=${track}`,
    );
    expect(response.statusCode).toBe(200);
    return response.json<AnalyticsWorkUsageDto>();
  };
  it('sums by observed model and evidence before paging and keeps native units separate', async () => {
    const { id } = await project('usage');
    expect(await usage(id)).toMatchObject({ total: 0, collectedSince: null, models: [] });
    run(id, 'a', { limitations: ['baseline_unknown'] });
    run(id, 'b', {
      captureState: 'partial',
      limitations: ['baseline_unknown', 'source_rewritten'],
    });
    run(id, 'c', { captureState: 'open' });
    run(id, 'd', { captureState: 'final_pending' });
    run(id, 'e', { captureState: 'unavailable', startedAt: to });
    model('a', null, { nativeUnit: 'unit_a', nativeAmount: 3 });
    model('b', 10, { nativeUnit: 'unit_b', nativeAmount: 5 });
    model('b', null, { evidence: 'turn_context', recordedCostUsd: null });
    const page = await usage(id, '&limit=1&offset=1');
    expect(page).toMatchObject({
      collectedSince: from,
      total: 5,
      runs: { total: 5, complete: 1, partial: 1, inProgress: 2, unavailable: 1, notLinked: 5 },
      items: [{ runId: 'd' }],
    });
    expect(page.limitations).toEqual([
      { code: 'baseline_unknown', runCount: 2 },
      { code: 'source_rewritten', runCount: 1 },
    ]);
    expect(page.models).toHaveLength(2);
    expect(page.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          model: 'observed',
          evidence: 'request',
          input: 10,
          output: 0,
          cacheRead: 4,
          cacheWrite: null,
          requestCount: 2,
          recordedCostUsd: 0.5,
          incomplete: true,
          rowsWithoutValue: 1,
          runCount: 2,
          native: [
            { unit: 'unit_a', amount: 3 },
            { unit: 'unit_b', amount: 5 },
          ],
        }),
        expect.objectContaining({
          evidence: 'turn_context',
          input: null,
          recordedCostUsd: null,
          runCount: 1,
        }),
      ]),
    );
    expect((await get('/api/analytics/usage?projectId=' + id + '&limit=201')).statusCode).toBe(400);
  });

  it('continues the run list after its cursor when a newer run starts between pages', async () => {
    const { id } = await project('run-paging');
    const at = (seconds: number) => new Date(Date.parse(from) + seconds * 1000).toISOString();
    for (let i = 0; i < 51; i++) run(id, 'run-' + String(i).padStart(2, '0'), { startedAt: at(i) });
    const first = await usage(id, '&limit=50');
    expect(first.items).toHaveLength(50);
    expect(first.items[0].runId).toBe('run-50');

    run(id, 'newer', { startedAt: at(100) });
    const next = await usage(id, '&limit=50' + after(first.nextCursor));
    expect(next.items.map((r) => r.runId)).toEqual(['run-00']);
    expect(next.nextCursor).toBeNull();
    expect(next.total).toBe(52);
  });

  it('keys every run page by the whole selected set of runs', async () => {
    const { id } = await project('run-set-key');
    const at = (seconds: number) => new Date(Date.parse(from) + seconds * 1000).toISOString();
    for (let i = 0; i < 51; i++) run(id, 'run-' + String(i).padStart(2, '0'), { startedAt: at(i) });
    const first = await usage(id, '&limit=50');
    const second = await usage(id, '&limit=50' + after(first.nextCursor));
    expect(first.setKey).toMatch(/^[0-9a-f]{16}$/);
    expect(second.setKey).toBe(first.setKey);
    run(id, 'newer', { startedAt: at(100) });
    expect((await usage(id, '&limit=50')).setKey).not.toBe(first.setKey);
  });

  // Raw shutdown events pass the parser and the capture derivation, as a captured run does.
  function copilotRun(projectId: string, id: string, cost?: number) {
    run(projectId, id, { baseline: null, checkpoint: null, lastGood: null, carried: null });
    const requests = cost === undefined ? { count: 2 } : { count: 2, cost };
    const shutdown = {
      type: 'session.shutdown',
      id: 'shutdown-' + id,
      timestamp: from,
      data: {
        modelMetrics: { observed: { usage: { inputTokens: 5, outputTokens: 1 }, requests } },
      },
    };
    const derived = deriveUsage(
      moduleRef.get(SessionUsageStore).getRunSync(id)!,
      'copilot',
      extractCopilotUsage(JSON.stringify(shutdown)),
    )!;
    drizzle(sqlite)
      .insert(usageRunModels)
      .values(derived.models.map((row) => ({ ...row, runId: id })))
      .run();
    return derived.models;
  }
  it.each([
    ['one of two runs omits the native amount', [2.5, undefined], 2.5, 1],
    ['no run reports the native amount', [undefined, undefined], null, 0],
  ] as const)(
    'discloses a partial Copilot native total when %s, in both usage reads',
    async (_case, costs, amount, rowsWithoutValue) => {
      const { id } = await project('copilot');
      const phaseRoot = await epics.createEpicForProject(id, { title: 'A', kind: 'phase' });
      const child = await epics.createEpicForProject(id, { title: 'T', parentId: phaseRoot.id });
      const [first] = copilotRun(id, 'first', costs[0]);
      copilotRun(id, 'second', costs[1]);
      run(id, 'other');
      model('other', first.input, { ...first, nativeUnit: 'other_unit', nativeAmount: 4 });
      const link = sqlite.prepare('UPDATE work_events SET actor_run_id=? WHERE epic_id=?');
      link.run('first', phaseRoot.id);
      link.run('second', child.id);
      const expected = {
        model: 'observed',
        evidence: 'run_summary',
        incomplete: rowsWithoutValue > 0,
        rowsWithoutValue,
      };
      expect((await usage(id)).models).toEqual([
        expect.objectContaining({
          ...expected,
          runCount: 3,
          native: [
            { unit: 'copilot_requests_cost', amount },
            { unit: 'other_unit', amount: 4 },
          ],
        }),
      ]);
      expect((await phase(id, phaseRoot.id)).totals).toEqual([
        expect.objectContaining({
          ...expected,
          runCount: 2,
          native: [{ unit: 'copilot_requests_cost', amount }],
        }),
      ]);
    },
  );

  it('uses the launch track and half-open date range, retaining removed tracks only under all', async () => {
    const { id } = await project('tracks');
    const track = await storage.createTrack(createTrackInput(id));
    run(id, 'main');
    run(id, 'scoped', { trackId: track.id });
    run(id, 'removed', { trackId: MISSING_PROJECT_ID });
    run(id, 'later', { startedAt: to });
    run((await project('foreign')).id, 'foreign');
    const range = '&from=' + from + '&to=' + to;
    expect((await usage(id, range)).items.map((r) => r.runId)).toEqual(['main']);
    expect((await usage(id, range + '&track=' + track.id)).items.map((r) => r.runId)).toEqual([
      'scoped',
    ]);
    expect((await usage(id, range + '&track=all')).items.map((r) => r.runId)).toEqual([
      'scoped',
      'removed',
      'main',
    ]);
    expect((await usage(id, '&from=' + to)).collectedSince).toBe(from);
    expect(
      (await get('/api/analytics/usage?projectId=' + id + '&track=' + MISSING_PROJECT_ID))
        .statusCode,
    ).toBe(400);
  });

  it('keeps restored runs separate and counts shared runs in neither phase total', async () => {
    const { id } = await project('phase');
    const { id: trackId } = await storage.createTrack(createTrackInput(id));
    const a = await epics.createEpicForProject(id, { title: 'A', kind: 'phase', trackId });
    const b = await epics.createEpicForProject(id, { title: 'B', kind: 'general' });
    const fix = await epics.createEpicForProject(id, {
      title: 'Fix',
      trackId,
      kind: 'remediation',
      relation: { relation: 'related', relatedEpicId: a.id },
    });
    const child = await epics.createEpicForProject(id, { title: 'Child', parentId: fix.id });
    run(id, 'only');
    model('only', 4);
    run(id, 'restore', { sessionId: 'only', ordinal: 1, kind: 'restore' });
    model('restore', 50);
    run(id, 'shared');
    model('shared', 100);
    const link = sqlite.prepare('UPDATE work_events SET actor_run_id=? WHERE epic_id=?');
    link.run('only', child.id);
    link.run('only', a.id);
    link.run('shared', fix.id);
    link.run('shared', b.id);
    await epics.deleteEpic(fix.id);
    const history = (target: string) =>
      get(`/api/analytics/work/${target}?projectId=${id}&track=all`);
    expect((await history(fix.id)).statusCode).toBe(404);
    const first = await phase(id, a.id, trackId);
    const second = await phase(id, b.id);
    expect(first).toMatchObject({
      phaseOnly: [{ runId: 'only' }],
      totals: [{ input: 4, runCount: 1 }],
      shared: [
        { runId: 'shared', models: [{ input: 100 }], otherRootIds: [b.id], otherPhaseIds: [b.id] },
      ],
    });
    expect(second).toMatchObject({
      phaseOnly: [],
      totals: [],
      shared: [{ runId: 'shared', otherRootIds: [a.id], otherPhaseIds: [a.id] }],
    });
    for (const run of [...first.shared, ...second.shared]) {
      for (const target of run.otherPhaseIds) expect((await history(target)).statusCode).toBe(200);
    }
    expect((await usage(id)).runs.notLinked).toBe(1);
    expect(JSON.stringify(first)).not.toMatch(
      /private|baseline_json|checkpoint_json|sourceKey|lastGood|carried/,
    );
  });

  it('joins a phase with its remediation and ignores a backlog root in a shared run', async () => {
    const { id } = await project('navigation');
    const a = await epics.createEpicForProject(id, { title: 'A', kind: 'phase' });
    const b = await epics.createEpicForProject(id, { title: 'B', kind: 'general' });
    await epics.createEpicForProject(id, {
      title: 'Correction',
      kind: 'remediation',
      relation: { relation: 'related', relatedEpicId: b.id },
    });
    await epics.createEpicForProject(id, { title: 'Backlog', kind: 'backlog' });
    run(id, 'shared');
    model('shared', 100);
    sqlite.prepare("UPDATE work_events SET actor_run_id='shared' WHERE project_id=?").run(id);
    const result = await phase(id, a.id);
    expect(result.shared[0].linkedRootIds).toEqual([a.id, b.id].sort());
    expect(result.shared[0].otherRootIds).toEqual([b.id]);
    expect(result.shared[0].otherPhaseIds).toEqual([b.id]);
    expect(result.totals).toEqual([]);
  });

  /** An open run whose session can write review facts. */
  const openRun = (projectId: string, id: string) =>
    run(projectId, id, { captureState: 'open', endedAt: null });
  const link = (runId: string, ...epicIds: string[]) => {
    for (const epicId of epicIds)
      sqlite.prepare('UPDATE work_events SET actor_run_id=? WHERE epic_id=?').run(runId, epicId);
  };
  function review(
    projectId: string,
    sessionId: string | null,
    covered: { epicId: string; phaseRootId: string }[],
  ) {
    return storage.runInSyncTransaction(
      () =>
        storage.appendGateRequestInTransaction({
          projectId,
          agentId: 'manager',
          sessionId,
          epics: covered,
          recipientIds: ['reviewer'],
          attemptId: 'one',
        }).id,
    );
  }
  const phasesByRun = (result: AnalyticsUsageDto) =>
    Object.fromEntries(result.items.map((item) => [item.runId, item.linkedRootIds]));
  /** Both usage reads must put each run in the same group, once. */
  async function expectAgreement(projectId: string, phaseIds: string[]) {
    const all = await usage(projectId, '&limit=200');
    const ids = (group: string, phaseId?: string) =>
      all.items
        .filter((item) => usageGroup(item.linkedRootIds) === group)
        .filter((item) => !phaseId || item.linkedRootIds.includes(phaseId))
        .map((item) => item.runId);
    const grouped = [...ids('phase'), ...ids('shared'), ...ids('none')];
    expect(grouped.sort()).toEqual(all.items.map((item) => item.runId).sort());
    expect(all.items).toHaveLength(all.runs.total);
    expect(all.runs.notLinked).toBe(ids('none').length);
    const inPhases: string[] = [];
    for (const phaseId of phaseIds) {
      const work = await phase(projectId, phaseId);
      expect(work.phaseOnly.map((item) => item.runId)).toEqual(ids('phase', phaseId));
      expect(work.shared.map((item) => item.runId)).toEqual(ids('shared', phaseId));
      inPhases.push(...work.phaseOnly.map((item) => item.runId));
    }
    expect(inPhases.sort()).toEqual(ids('phase').sort());
  }

  it('links runs that only requested or answered a review to the covered phases', async () => {
    const { id } = await project('review-links');
    const a = await epics.createEpicForProject(id, { title: 'A', kind: 'phase' });
    const b = await epics.createEpicForProject(id, { title: 'B', kind: 'phase' });
    const fix = await epics.createEpicForProject(id, {
      title: 'Fix',
      kind: 'remediation',
      relation: { relation: 'related', relatedEpicId: a.id },
    });
    const backlog = await epics.createEpicForProject(id, { title: 'Backlog', kind: 'backlog' });
    for (const name of ['sender', 'batch', 'reviewer', 'backlog']) openRun(id, name);
    const onFix = { epicId: fix.id, phaseRootId: a.id };
    const onB = { epicId: b.id, phaseRootId: b.id };
    await review(id, 'sender', [onFix]);
    const requestId = await review(id, 'batch', [onFix, onB]);
    await review(id, 'backlog', [{ epicId: backlog.id, phaseRootId: backlog.id }]);
    await storage.runInSyncTransaction(() => {
      const reviewer = { projectId: id, agentId: 'reviewer', sessionId: 'reviewer', requestId };
      storage.appendGateReplyInTransaction({ ...reviewer, decision: 'changes_requested' });
      storage.appendGateFindingInTransaction({ ...reviewer, ref: 'D1', tier: 'defect' });
    });
    const both = [a.id, b.id].sort();
    expect(phasesByRun(await usage(id))).toEqual({
      sender: [a.id],
      batch: both,
      reviewer: both,
      backlog: [],
    });
    await expectAgreement(id, [a.id, b.id]);
  });

  it('groups every run once from its epic changes, with a backlog epic adding no phase', async () => {
    const { id } = await project('groups');
    const phaseA = await epics.createEpicForProject(id, { title: 'A', kind: 'phase' });
    const general = await epics.createEpicForProject(id, { title: 'G', kind: 'general' });
    const unclassified = await epics.createEpicForProject(id, { title: 'No kind' });
    const [mixed, only] = [
      await epics.createEpicForProject(id, { title: 'Backlog 1', kind: 'backlog' }),
      await epics.createEpicForProject(id, { title: 'Backlog 2', kind: 'backlog' }),
    ];
    const tasks: string[] = [];
    for (const parentId of [phaseA.id, unclassified.id])
      tasks.push((await epics.createEpicForProject(id, { title: 'Task', parentId })).id);
    for (const name of ['with-backlog', 'only-backlog', 'null-kind', 'several', 'idle'])
      run(id, name);
    link('with-backlog', phaseA.id, mixed.id);
    link('only-backlog', only.id);
    link('null-kind', unclassified.id);
    link('several', general.id, ...tasks);
    await epics.deleteEpic(unclassified.id);
    expect(phasesByRun(await usage(id))).toEqual({
      'with-backlog': [phaseA.id],
      'only-backlog': [],
      'null-kind': [unclassified.id],
      several: [phaseA.id, general.id, unclassified.id].sort(),
      idle: [],
    });
    await expectAgreement(id, [phaseA.id, general.id, unclassified.id]);
  });

  it('maps a remediation to its recorded phase when that phase has no history', async () => {
    const { id } = await project('lost-phase');
    const lost = await epics.createEpicForProject(id, { title: 'Lost', kind: 'phase' });
    const fix = await epics.createEpicForProject(id, {
      title: 'Fix',
      kind: 'remediation',
      relation: { relation: 'related', relatedEpicId: lost.id },
    });
    run(id, 'fixer');
    link('fixer', fix.id);
    await epics.deleteEpic(fix.id);
    await epics.deleteEpic(lost.id);
    sqlite.prepare('DELETE FROM work_events WHERE epic_id=?').run(lost.id);
    expect(phasesByRun(await usage(id))).toEqual({ fixer: [lost.id] });
  });

  it('uses the current kind of a root, and its last kind as a root after it became a child', async () => {
    const { id } = await project('kind-edits');
    const parent = await epics.createEpicForProject(id, { title: 'Parent', kind: 'phase' });
    const promoted = await epics.createEpicForProject(id, { title: 'P', kind: 'backlog' });
    const nested = await epics.createEpicForProject(id, { title: 'N', kind: 'backlog' });
    run(id, 'promoted');
    run(id, 'nested');
    link('promoted', promoted.id);
    link('nested', nested.id);
    await epics.updateEpic(promoted.id, { kind: 'phase' }, promoted.version);
    await epics.updateEpic(nested.id, { parentId: parent.id }, nested.version);
    expect(phasesByRun(await usage(id))).toEqual({ promoted: [promoted.id], nested: [] });
  });

  it('offers a reviewed phase without a creation row as a link of a shared run', async () => {
    const { id } = await project('reviewed-link');
    const current = await epics.createEpicForProject(id, { title: 'A', kind: 'phase' });
    const old = await epics.createEpicForProject(id, { title: 'Old', kind: 'phase' });
    sqlite.prepare('DELETE FROM work_events WHERE epic_id=?').run(old.id);
    openRun(id, 'manager');
    link('manager', current.id);
    await review(id, 'manager', [{ epicId: old.id, phaseRootId: old.id }]);
    expect(await phase(id, current.id)).toMatchObject({
      phaseOnly: [],
      shared: [{ runId: 'manager', otherPhaseIds: [old.id] }],
    });
    segment(id, old.id, 9);
    expect(await phase(id, old.id)).toMatchObject({
      shared: [{ otherPhaseIds: [current.id] }],
      agentTime: { original: { ms: 9, epicCount: 1, unknownEpicCount: 0 } },
    });
  });

  function segment(
    projectId: string,
    epicId: string,
    durationMs: number,
    { closed = true, session = randomUUID() as string, source = 'direct', at = from } = {},
  ) {
    sqlite
      .prepare(
        `INSERT INTO epic_time_segments(id, project_id, epic_id, attribution_source, session_id_snapshot,
           agent_id_snapshot, agent_name_snapshot, started_at, last_activity_at, closed_at, duration_ms,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'agent', 'Agent', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ...[randomUUID(), projectId, epicId, source, session, at, at],
        ...[closed ? at : null, durationMs, at, at],
      );
  }

  const spend = async (projectId: string, query = '') => {
    const response = await get('/api/analytics/spend?projectId=' + projectId + query);
    expect(response.statusCode).toBe(200);
    return response.json<AnalyticsSpendDto>();
  };
  const amount = (usd: number | null, tokens: number, incomplete = false) => ({
    usd: usd === null ? null : expect.closeTo(usd, 6),
    tokens,
    incomplete,
  });
  const tokensOf = (amounts: { tokens: number }[]) =>
    amounts.reduce((total, { tokens }) => total + tokens, 0);
  const on = (day: number) => `2025-01-${String(day).padStart(2, '0')}T12:00:00.000Z`;
  const datedRow = (epicId: string, fact: string, day: number) =>
    sqlite
      .prepare('UPDATE work_events SET occurred_at=? WHERE epic_id=? AND fact=?')
      .run(on(day), epicId, fact);
  /** A run whose session is its ID, with input tokens at 1 USD each unless the model has no price. */
  const spent = (
    projectId: string,
    runId: string,
    day: number,
    tokens: number,
    { trackId = null as string | null, name = 'alpha' } = {},
  ) => {
    run(projectId, runId, { startedAt: on(day), trackId });
    model(runId, tokens, { model: name, cacheRead: 0 });
  };

  it('serves the usage of a period, with the whole usage of each epic created or finished in it', async () => {
    const { id } = await project('spend');
    const create = async (title: string, day: number, extra: object) => {
      const epic = await epics.createEpicForProject(id, { title, ...extra });
      datedRow(epic.id, 'epic_created', day);
      return epic;
    };
    const finished = await create('Finished', 1, { kind: 'phase' });
    const current = await create('Current', 10, { kind: 'phase' });
    const elsewhere = await create('Elsewhere', 2, { kind: 'phase' });
    const removed = await create('Removed', 10, { kind: 'phase' });
    const plain = await create('Plain', 12, {});
    const backlog = await create('Backlog', 10, { kind: 'backlog' });
    const relation = { relation: 'related', relatedEpicId: current.id };
    const fix = await create('Fix', 11, { kind: 'remediation', relation });
    const done = (await storage.listStatuses(id)).items.find((s) => s.label === 'Done')!;
    await epics.updateEpic(finished.id, { statusId: done.id }, finished.version);
    datedRow(finished.id, 'epic_updated', 11);

    spent(id, 'before', 8, 100);
    segment(id, finished.id, 40, { session: 'before', at: on(9) });
    segment(id, finished.id, 40, { session: 'before', at: on(10) });
    segment(id, current.id, 20, { session: 'before', at: on(10) });
    spent(id, 'mixed', 10, 60);
    segment(id, elsewhere.id, 30, { session: 'mixed', at: on(11) });
    segment(id, fix.id, 20, { session: 'mixed', at: on(11) });
    segment(id, backlog.id, 10, { session: 'mixed', at: on(12) });
    spent(id, 'removed', 12, 5);
    segment(id, removed.id, 10, { session: 'removed', at: on(12) });
    spent(id, 'unpriced', 12, 7, { name: 'mystery' });
    link('unpriced', removed.id);
    spent(id, 'free', 11, 3);
    spent(id, 'after', 13, 1000);
    await epics.deleteEpic(removed.id);
    datedRow(removed.id, 'epic_deleted', 12);

    const result = await spend(id, '&from=2025-01-10T00:00:00Z&to=2025-01-12T18:00:00Z');
    expect(result).toMatchObject({
      coverage: { unclassified: 1 },
      taskMeasuresAvailable: false,
      total: amount(128, 135, true),
      original: amount(108, 115, true),
      corrections: amount(20, 20),
      notTied: amount(13, 13),
      otherEpics: amount(30, 30),
      prices: {
        snapshotDate: '2026-12-17',
        runsWithUsage: 5,
        unpricedModels: [{ model: 'mystery', runCount: 1 }],
      },
    });
    expect(
      result.days.buckets.map(({ start, cells, original, corrections }) => [
        start.slice(0, 10),
        tokensOf(cells),
        original.tokens,
        corrections.tokens,
      ]),
    ).toEqual([
      ['2025-01-10', 60, 60, 0],
      ['2025-01-11', 53, 33, 20],
      ['2025-01-12', 22, 22, 0],
    ]);
    const cell = (name: string, ...of: Parameters<typeof amount>) => ({
      role: 'building',
      provider: 'provider',
      model: name,
      ...amount(...of),
    });
    const none = amount(null, 0);
    const byId = new Map(result.epics.map((epic) => [epic.rootId, epic]));
    expect([...byId.keys()].sort()).toEqual([finished.id, current.id, removed.id, plain.id].sort());
    expect(byId.get(finished.id)).toMatchObject({
      finishedAt: on(11),
      cells: [cell('alpha', 80, 80)],
      original: amount(80, 80),
      corrections: none,
      exact: none,
      estimated: amount(80, 80),
      codingModels: ['alpha'],
    });
    expect(byId.get(current.id)).toMatchObject({
      finishedAt: null,
      remediationCount: 1,
      cells: [cell('alpha', 40, 40)],
      original: amount(20, 20),
      corrections: amount(20, 20),
      exact: none,
      estimated: amount(40, 40),
    });
    expect(byId.get(removed.id)).toMatchObject({
      deleted: true,
      cells: [cell('alpha', 5, 5), cell('mystery', null, 7, true)],
      exact: amount(5, 12, true),
      estimated: none,
    });
    expect(byId.get(plain.id)).toMatchObject({ unclassified: true, cells: [], codingModels: [] });

    for (const { rootId, cells, original, corrections, exact, estimated } of result.epics) {
      const { placed } = await phase(id, rootId, 'all');
      const parts = { original, corrections, exact, estimated };
      expect(placed).toEqual({ total: placed.total, cells, ...parts });
      for (const sums of [cells, [original, corrections], [exact, estimated]])
        expect(tokensOf(sums)).toBe(placed.total.tokens);
    }
  });

  it('counts a review of only a remediation as a correction before it has settled time', async () => {
    const { id } = await project('spend-review');
    const a = await epics.createEpicForProject(id, { title: 'A', kind: 'phase' });
    const relation = { relation: 'related' as const, relatedEpicId: a.id };
    const fix = await epics.createEpicForProject(id, {
      title: 'Fix',
      kind: 'remediation',
      relation,
    });
    for (const [runId, tokens] of Object.entries({ sender: 100, reviewer: 10, both: 1 })) {
      openRun(id, runId);
      model(runId, tokens, { model: 'alpha', cacheRead: 0 });
    }
    const onFix = { epicId: fix.id, phaseRootId: a.id };
    const requestId = await review(id, 'sender', [onFix]);
    await review(id, 'both', [onFix, { epicId: a.id, phaseRootId: a.id }]);
    await storage.runInSyncTransaction(() => {
      const reviewer = { projectId: id, agentId: 'reviewer', sessionId: 'reviewer', requestId };
      storage.appendGateReplyInTransaction({ ...reviewer, decision: 'approved' });
    });
    expect((await phase(id, a.id)).placed).toMatchObject({
      total: amount(111, 111),
      original: amount(1, 1),
      corrections: amount(110, 110),
    });
  });

  it('splits the usage of all tracks between the current track of each epic and the launch track', async () => {
    const { id } = await project('spend-tracks');
    const { id: trackId } = await storage.createTrack(createTrackInput(id));
    const moved = await epics.createEpicForProject(id, { title: 'Moved', kind: 'phase' });
    const stays = await epics.createEpicForProject(id, { title: 'Stays', kind: 'phase' });
    spent(id, 'main', 10, 90);
    segment(id, moved.id, 50, { session: 'main', at: on(10) });
    segment(id, stays.id, 30, { session: 'main', at: on(10) });
    spent(id, 'untied-main', 10, 4);
    spent(id, 'untied-track', 10, 6, { trackId });
    spent(id, 'untied-removed', 10, 8, { trackId: MISSING_PROJECT_ID });
    await epics.transferEpicGroup({
      parentId: moved.id,
      targetTrackId: trackId,
      updates: [{ id: moved.id, version: moved.version, agentId: null }],
    });

    const seen = async (track: string) => {
      const { epics, total, notTied, otherEpics } = await spend(id, '&track=' + track);
      expect(otherEpics.tokens).toBe(0);
      expect(tokensOf([...epics.flatMap((epic) => epic.cells), notTied])).toBe(total.tokens);
      return [epics.map((epic) => epic.title).sort(), total.tokens, notTied.tokens];
    };
    expect(await seen('main')).toEqual([['Stays'], 38, 4]);
    expect(await seen(trackId)).toEqual([['Moved'], 62, 6]);
    expect(await seen('all')).toEqual([['Moved', 'Stays'], 108, 18]);
  });

  it('serves the usage of a period with no epic', async () => {
    const { id } = await project('spend-empty');
    expect(await spend(id)).toMatchObject({
      total: amount(null, 0),
      days: { buckets: [] },
      codingModels: [],
      epics: [],
    });
    spent(id, 'free', 10, 3);
    expect(await spend(id)).toMatchObject({
      total: amount(3, 3),
      notTied: amount(3, 3),
      days: { buckets: [{ corrections: amount(null, 0) }] },
      epics: [],
    });
  });

  it('prices each run row before grouping and keeps estimated, recorded and native amounts apart', async () => {
    const { id } = await project('estimates');
    const a = await epics.createEpicForProject(id, { title: 'A', kind: 'phase' });
    const b = await epics.createEpicForProject(id, { title: 'B', kind: 'phase' });
    const [taskA, taskB] = [
      await epics.createEpicForProject(id, { title: 'TA', parentId: a.id }),
      await epics.createEpicForProject(id, { title: 'TB', parentId: a.id }),
    ];
    for (const name of ['full', 'gaps', 'both', 'idle']) run(id, name);
    run(id, 'opening', { captureState: 'open' });
    link('full', a.id);
    link('gaps', taskA.id);
    link('both', taskB.id, b.id);
    model('full', 10, { model: 'alpha', output: 5 });
    model('gaps', 4, { model: 'alpha', cacheRead: null, recordedCostUsd: null });
    model('gaps', 1000, { model: 'mystery', recordedCostUsd: null });
    model('gaps', 50, { model: '', evidence: 'none', recordedCostUsd: null });
    model('both', 7, {
      model: 'beta',
      cacheRead: null,
      recordedCostUsd: null,
      nativeUnit: 'unit_a',
      nativeAmount: 3,
    });
    const phaseGroup = {
      runCount: 2,
      partialOrInProgress: 0,
      estimatedUsd: 10 + 5 * 2 + 2 * 0.5 + 4,
      runsNotFullyPriced: 1,
      recordedCostUsd: 0.25,
      runsWithoutRecordedCost: 1,
      native: [],
    };
    const sharedGroup = {
      runCount: 1,
      partialOrInProgress: 0,
      estimatedUsd: 21,
      runsNotFullyPriced: 0,
      recordedCostUsd: null,
      runsWithoutRecordedCost: 0,
      native: [{ unit: 'unit_a', amount: 3 }],
    };
    const all = await usage(id);
    expect(all.groups).toEqual({
      phase: phaseGroup,
      shared: sharedGroup,
      none: {
        runCount: 2,
        partialOrInProgress: 1,
        estimatedUsd: null,
        runsNotFullyPriced: 1,
        recordedCostUsd: null,
        runsWithoutRecordedCost: 0,
        native: [],
      },
    });
    expect(all.estimate).toEqual({
      snapshotDate: '2026-12-17',
      runsWithUsage: 3,
      runsFullyPriced: 2,
      unpricedModels: [
        { model: 'mystery', runCount: 1 },
        { model: null, runCount: 1 },
      ],
    });
    const work = await phase(id, a.id);
    expect(work.estimate).toEqual({
      snapshotDate: '2026-12-17',
      phaseOnly: phaseGroup,
      shared: sharedGroup,
    });
    expect(work.shared.map((r) => r.estimate)).toEqual([{ usd: 21, incomplete: false }]);
    expect(work.totals.find((row) => row.model === 'alpha')).toMatchObject({
      estimatedUsd: 25,
      runCount: 2,
      runsNotFullyPriced: 1,
    });
    expect(work.totals.find((row) => row.model === 'mystery')).toMatchObject({
      estimatedUsd: null,
      runsNotFullyPriced: 1,
    });
  });

  it('sums usage by the role snapshot and the observed model', async () => {
    const { id } = await project('roles');
    run(id, 'first', { configuredModel: 'alpha' });
    run(id, 'reconfigured', { configuredModel: 'beta' });
    run(id, 'no-role', { agentRole: null });
    model('first', 1, { model: 'alpha' });
    model('first', 2, { model: 'alpha', evidence: 'turn_context' });
    model('first', 3, { model: 'beta', cacheRead: null });
    model('reconfigured', 4, { model: 'alpha', cacheRead: null, recordedCostUsd: null });
    model('no-role', 5, { model: 'alpha', cacheRead: null, recordedCostUsd: null });
    const { byRole } = await usage(id);
    expect(byRole).toHaveLength(3);
    expect(byRole).toMatchObject([
      {
        role: 'coder',
        model: 'alpha',
        runCount: 2,
        input: 7,
        output: 0,
        cacheRead: 4,
        cacheWrite: null,
        estimatedUsd: 9,
        recordedCostUsd: 0.5,
        runsWithoutRecordedCost: 1,
        runsNotFullyPriced: 1,
      },
      { role: 'coder', model: 'beta', runCount: 1, input: 3, cacheRead: null, estimatedUsd: 9 },
      { role: null, model: 'alpha', runCount: 1, input: 5, estimatedUsd: 5, recordedCostUsd: null },
    ]);
  });

  it('splits agent time into original and correction work, with each epic counted once', async () => {
    const { id } = await project('time');
    const create = async (title: string, extra: object) =>
      (await epics.createEpicForProject(id, { title, ...extra })).id;
    const p1 = await create('P1', { kind: 'phase' });
    const p2 = await create('P2', { kind: 'general' });
    const p3 = await create('P3', { kind: 'phase' });
    const unclassified = await create('Unclassified', {});
    const relation = { relation: 'related', relatedEpicId: p1 };
    const fix = await create('Fix', { kind: 'remediation', relation });
    const removedFix = await create('Removed fix', { kind: 'remediation', relation });
    const [task, removed, noSnapshot, noRow] = [
      await create('Task', { parentId: p1 }),
      await create('Removed', { parentId: p1 }),
      await create('No snapshot', { parentId: p1 }),
      await create('No row', { parentId: p1 }),
    ];
    const fixTask = await create('Fix task', { parentId: fix });
    segment(id, task, 100, { session: 'shared' });
    segment(id, p2, 60, { session: 'shared' });
    segment(id, task, 5, { source: 'team' });
    segment(id, p1, 999, { closed: false });
    segment(id, unclassified, 5000);
    for (const [epicId, ms] of [
      [fix, 30],
      [fixTask, 20],
      [removed, 40],
      [removedFix, 7],
    ] as const)
      segment(id, epicId, ms);
    const part = (ms: number | null, epicCount: number, unknownEpicCount = 0) => ({
      ms,
      epicCount,
      unknownEpicCount,
    });
    const before = {
      original: part(205, 7),
      correction: part(57, 3),
      phaseCount: 3,
      phasesWithTime: 2,
    };
    expect((await usage(id)).agentTime).toEqual(before);
    // The deletion snapshot must hold what the live read counted.
    await epics.deleteEpic(removed);
    await epics.deleteEpic(removedFix);
    expect((await usage(id)).agentTime).toEqual(before);

    await epics.deleteEpic(noSnapshot);
    sqlite
      .prepare("UPDATE work_events SET detail_json=NULL WHERE epic_id=? AND fact='epic_deleted'")
      .run(noSnapshot);
    sqlite.prepare('DELETE FROM epics WHERE id=?').run(noRow);
    expect((await usage(id)).agentTime).toEqual({ ...before, original: part(205, 7, 2) });
    expect((await phase(id, p1)).agentTime).toEqual({
      original: part(145, 5, 2),
      correction: part(57, 3),
      phaseCount: 1,
      phasesWithTime: 1,
    });
    expect((await phase(id, p3)).agentTime).toEqual({
      original: part(null, 1),
      correction: part(null, 0),
      phaseCount: 1,
      phasesWithTime: 0,
    });
    expect((await usage(id, '&to=' + from)).agentTime).toMatchObject({ phaseCount: 0 });
  });

  // Kinds are read by joins over the live epic and its rows, so only real storage can prove this.
  it.each(['main', 'track'] as const)(
    'counts each root by its current kind on %s, in every read',
    async (scope) => {
      const { id: projectId } = await project('current-kind');
      const trackId =
        scope === 'track' ? (await storage.createTrack(createTrackInput(projectId))).id : undefined;
      type Kind = 'phase' | 'general' | 'backlog';
      const create = async (title: string, kind?: Kind) =>
        epics.createEpicForProject(projectId, { title, kind, trackId });
      const setKind = async (id: string, kind: Kind) =>
        epics.updateEpic(id, { kind }, (await storage.getEpic(id)).version);
      const fix = async (id: string) =>
        epics.createEpicForProject(projectId, {
          title: 'Fix',
          kind: 'remediation',
          trackId,
          relation: { relation: 'related', relatedEpicId: id },
        });

      const typedPhase = (await create('Typed phase')).id;
      const typedGeneral = (await create('Typed general')).id;
      const shelved = (await create('Shelved', 'phase')).id;
      const shelvedUntyped = (await create('Shelved untyped')).id;
      const bornBacklog = (await create('Born backlog', 'backlog')).id;
      const deletedTyped = (await create('Deleted typed')).id;
      const deletedShelved = (await create('Deleted shelved', 'phase')).id;
      const untyped = (await create('Untyped')).id;
      await fix(shelved);
      await fix(shelved);
      sqlite
        .prepare("UPDATE work_events SET occurred_at=? WHERE epic_id=? AND fact='epic_created'")
        .run('2025-01-01T00:00:00.000Z', shelved);
      await setKind(typedPhase, 'phase');
      await setKind(typedGeneral, 'general');
      await setKind(shelved, 'backlog');
      await setKind(shelvedUntyped, 'backlog');
      await setKind(bornBacklog, 'phase');
      await setKind(deletedTyped, 'phase');
      await setKind(deletedShelved, 'backlog');
      await epics.deleteEpic(deletedTyped);
      await epics.deleteEpic(deletedShelved);
      segment(projectId, typedPhase, 1);
      segment(projectId, shelved, 10);
      segment(projectId, bornBacklog, 100);
      segment(projectId, untyped, 1000);

      const query = `&track=${trackId ?? 'main'}`;
      const reads = async (range = '') => {
        const response = await get(
          `/api/analytics/overview?projectId=${projectId}${query}${range}`,
        );
        const overview = response.json<AnalyticsOverviewDto>();
        const list = async (filter: string) =>
          (await workPage(projectId, query + range + filter)).items.map((i) => i.rootId).sort();
        const filtered: Record<string, string[]> = {};
        for (const filter of workFilters) filtered[filter] = await list('&filter=' + filter);
        return {
          started: [...overview.measures.workStarted.ids].sort(),
          withRemediation: overview.measures.withRemediation.numerator,
          unclassified: overview.coverage.unclassified,
          all: await list(''),
          filtered,
          agentMs: (await usage(projectId, query + range)).agentTime.original.ms,
        };
      };
      const check = async (started: string[], agentMs: number, remediated: string[] = []) => {
        const result = await reads();
        const ids = [...started].sort();
        expect(result).toMatchObject({
          started: ids,
          withRemediation: remediated.length,
          unclassified: 1,
          all: [...ids, untyped].sort(),
          agentMs,
        });
        expect(result.filtered).toEqual({
          work_started: ids,
          with_remediation: remediated,
          follow_ups: remediated,
          remediation_none: ids.filter((id) => !remediated.includes(id)),
          remediation_one: [],
          reopened_tasks: [],
          returned_tasks: [],
          unclassified: [untyped],
        });
      };
      const opens = async (id: string) =>
        (await get(`/api/analytics/work/${id}?projectId=${projectId}${query}`)).statusCode;

      await check([typedPhase, typedGeneral, deletedTyped], 1);
      expect(await opens(shelved)).toBe(200);
      expect(await opens(deletedShelved)).toBe(200);

      await setKind(shelved, 'phase');
      await check([typedPhase, typedGeneral, deletedTyped, shelved], 11, [shelved]);
      // It counts in the period of its creation, not of the type change.
      expect((await reads('&to=2025-02-01T00:00:00.000Z')).started).toEqual([shelved]);
    },
  );

  it('reports the latest code review decision of a phase as accepted or not', async () => {
    const { id } = await project('accepted');
    const { id: epicId } = await epics.createEpicForProject(id, { title: 'A', kind: 'phase' });
    const accepted = async () => (await phase(id, epicId)).accepted;
    const seen = [await accepted()];
    for (const decision of ['changes_requested', 'approved'] as const) {
      const requestId = await review(id, null, [{ epicId, phaseRootId: epicId }]);
      await storage.runInSyncTransaction(() =>
        storage.appendGateReplyInTransaction({
          projectId: id,
          agentId: 'reviewer',
          requestId,
          decision,
        }),
      );
      // Decisions order by time, and both replies can fall in one millisecond.
      if (decision === 'changes_requested')
        sqlite
          .prepare('UPDATE gate_events SET recorded_at=? WHERE request_id=?')
          .run(from, requestId);
      seen.push(await accepted());
    }
    expect(seen).toEqual(['not_recorded', 'not_approved', 'approved']);
  });

  it('keeps a run shared when the other root has no history in this project', async () => {
    const { id } = await project('missing-history');
    const current = await epics.createEpicForProject(id, { title: 'A', kind: 'phase' });
    const foreign = await epics.createEpicForProject((await project('another')).id, {
      title: 'Outside',
      kind: 'phase',
    });
    run(id, 'shared');
    model('shared', 100);
    sqlite.prepare("UPDATE work_events SET actor_run_id='shared' WHERE epic_id=?").run(current.id);
    // A change can outlive the project's record of the original creation.
    sqlite
      .prepare(
        `INSERT INTO work_events(id, project_id, source_event_id, recorded_at, occurred_at, fact, epic_id, root_epic_id, actor_run_id)
      VALUES ('change', ?, 'source', ?, ?, 'epic_updated', ?, ?, 'shared')`,
      )
      .run(id, from, from, foreign.id, foreign.id);
    expect(await phase(id, current.id)).toMatchObject({
      phaseOnly: [],
      totals: [],
      shared: [{ runId: 'shared', otherRootIds: [foreign.id], otherPhaseIds: [] }],
    });
  });

  it('returns only public run fields after the agent and session have been deleted', async () => {
    const { id } = await project('cleanup');
    sqlite.exec(`INSERT INTO providers(id,name,created_at,updated_at) VALUES ('p','example','0','0');
 INSERT INTO agent_profiles(id,name,created_at,updated_at) VALUES ('profile','Coder','0','0');
 INSERT INTO profile_provider_configs(id,profile_id,provider_id,name,created_at,updated_at) VALUES ('config','profile','p','default','0','0');
 INSERT INTO agents(id,project_id,profile_id,provider_config_id,name,created_at,updated_at) VALUES ('agent','${id}','profile','config','Coder','0','0');
 INSERT INTO sessions(id,agent_id,status,started_at,created_at,updated_at) VALUES ('session','agent','running','0','0','0');`);
    run(id, 'gone', { sessionId: 'session', agentId: 'agent' });
    sqlite.exec("DELETE FROM sessions WHERE id='session'; DELETE FROM agents WHERE id='agent'");
    const result = await usage(id);
    expect(result.items).toEqual([
      {
        runId: 'gone',
        kind: 'launch',
        agentName: 'Former coder',
        agentRole: 'coder',
        providerName: 'provider',
        configuredModel: 'configured',
        configuredEffort: 'high',
        startedAt: from,
        endedAt: null,
        captureState: 'complete',
        limitations: [],
        models: [],
        estimate: { usd: null, incomplete: false },
        linkedRootIds: [],
      },
    ]);
    expect(JSON.stringify(result)).not.toMatch(
      /private|baseline_json|checkpoint_json|sourceKey|lastGood|carried/,
    );
  });
});
