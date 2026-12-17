import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { EventLogService } from './event-log.service';
import { EventsStreamService } from './events-stream.service';
import { CommittedEventStore } from './committed-event.store';
import { DurableEventRegistryService } from './durable-event-registry.service';

// Layer: backend integration. Real in-memory SQLite is the cheapest reliable proof
// of limited DELETE behavior, query plans, and foreign-key cascades.
describe('EventLogService', () => {
  let sqlite: Database.Database;
  let service: EventLogService;
  let eventsStreamService: {
    broadcastEventCreated: jest.Mock;
    broadcastHandlerResult: jest.Mock;
  };
  let queries: Array<{ sql: string; params: unknown[] }>;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    sqlite.exec(`
      CREATE TABLE events (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        request_id TEXT,
        published_at TEXT NOT NULL
      );
      CREATE TABLE event_handlers (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        handler TEXT NOT NULL,
        status TEXT NOT NULL,
        delivery_key TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        retry_at TEXT,
        lease_owner TEXT,
        lease_expires_at TEXT,
        detail TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        FOREIGN KEY(event_id) REFERENCES events(id) ON DELETE CASCADE
      );
      CREATE INDEX events_name_idx ON events(name);
      CREATE INDEX events_published_at_idx ON events(published_at);
    `);

    eventsStreamService = {
      broadcastEventCreated: jest.fn(),
      broadcastHandlerResult: jest.fn(),
    };

    queries = [];
    const db = drizzle(sqlite, {
      logger: {
        logQuery(sql, params) {
          queries.push({ sql, params });
        },
      },
    }) as unknown as BetterSQLite3Database;
    service = new EventLogService(
      db,
      eventsStreamService as unknown as EventsStreamService,
      new CommittedEventStore(db, new DurableEventRegistryService()),
    );
  });

  afterEach(() => {
    service.onModuleDestroy();
    jest.useRealTimers();
    sqlite.close();
  });

  /** Writes an event row as stored history would hold it, bypassing the service. */
  function insertEvent(id: string, name: string, publishedAt: string): void {
    sqlite
      .prepare(
        `INSERT INTO events (id, name, payload_json, request_id, published_at)
         VALUES (?, ?, '{}', NULL, ?)`,
      )
      .run(id, name, publishedAt);
  }

  it('records events and handler results then lists them with filters', async () => {
    const { id: eventId, publishedAt } = await service.recordPublished({
      name: 'epic.assigned',
      payload: { epicId: 'epic-1', agentId: 'agent-1' },
      requestId: 'req-123',
    });

    await service.recordHandledOk({
      eventId,
      handler: 'EpicAssignmentNotifier',
      detail: { sessionId: 'session-1' },
    });

    const result = await service.listEvents({
      name: 'epic.assigned',
      handler: 'EpicAssignmentNotifier',
      status: 'success',
      from: new Date(new Date(publishedAt).getTime() - 1).toISOString(),
      to: new Date(new Date(publishedAt).getTime() + 1).toISOString(),
      limit: 10,
      offset: 0,
    });

    expect(result.total).toBe(1);
    const [event] = result.items;
    expect(event.id).toBe(eventId);
    expect(event.handlers).toHaveLength(1);
    expect(event.handlers[0]).toMatchObject({
      handler: 'EpicAssignmentNotifier',
      status: 'success',
      detail: { sessionId: 'session-1' },
    });
    expect(eventsStreamService.broadcastEventCreated).toHaveBeenCalledWith(
      expect.objectContaining({ id: eventId, name: 'epic.assigned' }),
    );
    expect(eventsStreamService.broadcastHandlerResult).toHaveBeenCalledWith(
      expect.objectContaining({ eventId, handler: 'EpicAssignmentNotifier', status: 'success' }),
    );
  });

  it('lists historical events whose names are no longer in the runtime catalog', async () => {
    sqlite
      .prepare(
        `INSERT INTO events (id, name, payload_json, request_id, published_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        'legacy-chat-event',
        'chat.message.read',
        JSON.stringify({ threadId: 'thread-1', messageId: 'message-1' }),
        null,
        '2026-01-01T00:00:00.000Z',
      );

    const result = await service.listEvents({ name: 'chat.message.read' });

    expect(result.total).toBe(1);
    expect(result.items[0]).toMatchObject({
      id: 'legacy-chat-event',
      name: 'chat.message.read',
      payload: { threadId: 'thread-1', messageId: 'message-1' },
    });
  });

  it('filters by status and handler', async () => {
    const { id: eventId } = await service.recordPublished({
      name: 'epic.assigned',
      payload: {},
    });

    await service.recordHandledFail({
      eventId,
      handler: 'EpicAssignmentNotifier',
      detail: { error: 'failed' },
    });

    const successResults = await service.listEvents({ status: 'success' });
    expect(successResults.total).toBe(0);

    const failureResults = await service.listEvents({
      status: 'failure',
      handler: 'EpicAssignmentNotifier',
    });
    expect(failureResults.total).toBe(1);
    expect(failureResults.items[0].handlers[0].status).toBe('failure');
  });

  it('filters events by ownerProjectId and name from payload', async () => {
    await service.recordPublished({
      id: 'evt-owner-a',
      name: 'epic.updated',
      payload: {
        ownerProjectId: 'project-a',
        epicId: 'epic-a',
      },
    });
    await service.recordPublished({
      id: 'evt-owner-b',
      name: 'epic.updated',
      payload: {
        ownerProjectId: 'project-b',
        epicId: 'epic-b',
      },
    });

    const filtered = await service.listEvents({
      name: 'epic.updated',
      ownerProjectId: 'project-a',
      limit: 20,
      offset: 0,
    });

    expect(filtered.total).toBe(1);
    expect(filtered.items[0]?.id).toBe('evt-owner-a');
  });

  it('matches current and historical owners without accepting ambiguous payloads', async () => {
    const insert = sqlite.prepare(
      "INSERT INTO events(id,name,payload_json,published_at) VALUES (?, 'epic.created', ?, ?)",
    );
    const rows = [
      '{"projectId":"a"}',
      '{"ownerProjectId":"a"}',
      '{"projectId":"a","ownerProjectId":"a"}',
      '{"projectId":"a","ownerProjectId":"b"}',
      '{"projectId":"b","ownerProjectId":"a"}',
      '{"projectId":null,"ownerProjectId":"a"}',
      '{"projectId":"a","projectId":"b"}',
      '{"projectId":"a","ownerProjectId":42}',
      '{"projectId":["a"]}',
      '{}',
      'not json',
    ];
    rows.forEach((value, i) => insert.run(String(i), value, new Date(i).toISOString()));
    expect(await service.listEvents({ ownerProjectId: 'a', limit: 2, offset: 1 })).toMatchObject({
      total: 3,
      items: [{ id: '1' }, { id: '0' }],
    });
    expect(await service.listEvents({ ownerProjectId: 'b' })).toMatchObject({
      total: 0,
      items: [],
    });
    expect((await service.listEvents({})).total).toBe(rows.length);
  });

  it('does not throw on malformed payload_json when filtering by ownerProjectId', async () => {
    sqlite
      .prepare(
        `
          INSERT INTO events (id, name, payload_json, request_id, published_at)
          VALUES (?, ?, ?, ?, ?)
        `,
      )
      .run(
        'evt-invalid-owner-filter',
        'epic.updated',
        'not-json',
        null,
        '2026-02-18T00:00:00.000Z',
      );

    await service.recordPublished({
      id: 'evt-valid-owner-filter',
      name: 'epic.updated',
      payload: { ownerProjectId: 'project-safe', epicId: 'epic-1' },
      publishedAt: '2026-02-18T00:00:01.000Z',
    });

    const filtered = await service.listEvents({
      ownerProjectId: 'project-safe',
      limit: 20,
      offset: 0,
    });

    expect(filtered.total).toBe(1);
    expect(filtered.items[0]?.id).toBe('evt-valid-owner-filter');
  });

  it('does not throw on malformed payload_json when filtering by name and ownerProjectId', async () => {
    sqlite
      .prepare(
        `
          INSERT INTO events (id, name, payload_json, request_id, published_at)
          VALUES (?, ?, ?, ?, ?)
        `,
      )
      .run(
        'evt-invalid-activity-filter',
        'session.transcript.updated',
        'not-json',
        null,
        '2026-02-18T00:00:02.000Z',
      );

    await service.recordPublished({
      id: 'evt-valid-activity-filter',
      name: 'session.transcript.updated',
      payload: {
        ownerProjectId: 'project-safe',
        sessionId: 'session-safe',
      },
      publishedAt: '2026-02-18T00:00:03.000Z',
    });

    const filtered = await service.listEvents({
      name: 'session.transcript.updated',
      ownerProjectId: 'project-safe',
      limit: 20,
      offset: 0,
    });

    expect(filtered.total).toBe(1);
    expect(filtered.items[0]?.id).toBe('evt-valid-activity-filter');
  });

  it('filters events by actorId from payload', async () => {
    await service.recordPublished({
      id: 'evt-actor-a',
      name: 'agent.created',
      payload: {
        agentId: 'new-1',
        agentName: 'Bot A',
        projectId: 'project-1',
        profileId: 'profile-1',
        providerConfigId: 'config-1',
        actor: { type: 'agent', id: 'lead-agent-1' },
      },
    });
    await service.recordPublished({
      id: 'evt-actor-b',
      name: 'agent.created',
      payload: {
        agentId: 'new-2',
        agentName: 'Bot B',
        projectId: 'project-1',
        profileId: 'profile-1',
        providerConfigId: 'config-1',
        actor: { type: 'agent', id: 'lead-agent-2' },
      },
    });
    await service.recordPublished({
      id: 'evt-no-actor',
      name: 'agent.created',
      payload: {
        agentId: 'new-3',
        agentName: 'Bot C',
        projectId: 'project-1',
        profileId: 'profile-1',
        providerConfigId: 'config-1',
        actor: null,
      },
    });

    const filtered = await service.listEvents({
      actorId: 'lead-agent-1',
      limit: 20,
      offset: 0,
    });

    expect(filtered.total).toBe(1);
    expect(filtered.items[0]?.id).toBe('evt-actor-a');
  });

  it('does not throw on malformed payload_json when filtering by actorId', async () => {
    sqlite
      .prepare(
        `
          INSERT INTO events (id, name, payload_json, request_id, published_at)
          VALUES (?, ?, ?, ?, ?)
        `,
      )
      .run(
        'evt-invalid-actor-filter',
        'agent.created',
        'not-json',
        null,
        '2026-02-18T00:00:00.000Z',
      );

    await service.recordPublished({
      id: 'evt-valid-actor-filter',
      name: 'agent.created',
      payload: {
        agentId: 'new-1',
        agentName: 'Bot',
        projectId: 'p1',
        profileId: 'pr1',
        providerConfigId: 'c1',
        actor: { type: 'agent', id: 'lead-safe' },
      },
      publishedAt: '2026-02-18T00:00:01.000Z',
    });

    const filtered = await service.listEvents({
      actorId: 'lead-safe',
      limit: 20,
      offset: 0,
    });

    expect(filtered.total).toBe(1);
    expect(filtered.items[0]?.id).toBe('evt-valid-actor-filter');
  });

  describe('skipped handler status', () => {
    const EXECUTE = 'SubscriberExecutorService:execute';
    let clock = 0;

    /** Inserts an epic.updated event one second after the previous one. */
    function insertNextEvent(id: string): void {
      clock += 1;
      insertEvent(id, 'epic.updated', new Date(Date.UTC(2026, 0, 1, 0, 0, clock)).toISOString());
    }

    /** Writes a row as stored history would hold it, bypassing the service. */
    function insertHandler(
      eventId: string,
      row: { id: string; handler?: string; status: string; detail: string | null; key?: string },
    ): void {
      clock += 1;
      sqlite
        .prepare(
          `INSERT INTO event_handlers (id, event_id, handler, status, delivery_key, detail, started_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          row.id,
          eventId,
          row.handler ?? EXECUTE,
          row.status,
          row.key ?? null,
          row.detail,
          new Date(Date.UTC(2026, 0, 1, 0, 0, clock)).toISOString(),
        );
    }

    const legacyCooldown = JSON.stringify({
      subscriberId: 'sub-1',
      success: false,
      skipped: true,
      skipReason: 'cooldown',
    });

    async function ids(status: 'success' | 'failure' | 'skipped', handler?: string) {
      const result = await service.listEvents({ status, handler, limit: 100 });
      return result.items.map((item) => item.id).sort();
    }

    function storedStatus(id: string): string {
      return (
        sqlite.prepare('SELECT status FROM event_handlers WHERE id = ?').get(id) as {
          status: string;
        }
      ).status;
    }

    it('persists a skipped row before it broadcasts the same status', async () => {
      const { id: eventId } = await service.recordPublished({ name: 'epic.updated', payload: {} });
      const storedAtBroadcast: string[] = [];
      eventsStreamService.broadcastHandlerResult.mockImplementation(({ id }: { id: string }) => {
        storedAtBroadcast.push(storedStatus(id));
      });

      const { id } = await service.recordHandled({
        eventId,
        handler: EXECUTE,
        status: 'skipped',
        detail: { skipped: true, skipReason: 'epic_status', skipCount: 3, trackId: null },
      });

      expect(storedAtBroadcast).toEqual(['skipped']);
      expect(eventsStreamService.broadcastHandlerResult).toHaveBeenCalledWith(
        expect.objectContaining({ id, eventId, handler: EXECUTE, status: 'skipped' }),
      );
      const [event] = (await service.listEvents({ status: 'skipped' })).items;
      expect(event.handlers).toEqual([
        expect.objectContaining({
          id,
          status: 'skipped',
          detail: { skipped: true, skipReason: 'epic_status', skipCount: 3, trackId: null },
        }),
      ]);
    });

    it('separates skipped from failure unless the event has its own failing handler', async () => {
      insertNextEvent('only-skip');
      insertHandler('only-skip', {
        id: 'h-sched',
        handler: 'SubscriberExecutorService:schedule',
        status: 'success',
        detail: '{}',
      });
      insertHandler('only-skip', {
        id: 'h-skip',
        status: 'skipped',
        detail: JSON.stringify({ skipped: true, skipReason: 'busy', error: undefined }),
      });
      insertNextEvent('skip-and-fail');
      insertHandler('skip-and-fail', { id: 'h-skip-2', status: 'skipped', detail: '{}' });
      insertHandler('skip-and-fail', {
        id: 'h-fail-2',
        handler: 'OtherNotifier',
        status: 'failure',
        detail: JSON.stringify({ error: 'boom' }),
      });
      insertNextEvent('error-with-skip-flag');
      insertHandler('error-with-skip-flag', {
        id: 'h-origin',
        status: 'failure',
        detail: JSON.stringify({
          skipped: true,
          skipReason: 'event_origin_unavailable',
          error: 'The event origin is unavailable or its track changed.',
        }),
      });

      expect(await ids('skipped')).toEqual(['only-skip', 'skip-and-fail']);
      expect(await ids('failure')).toEqual(['error-with-skip-flag', 'skip-and-fail']);
      expect(await ids('success')).toEqual(['only-skip']);
      // Handler and status must hold on the same row.
      expect(await ids('failure', EXECUTE)).toEqual(['error-with-skip-flag']);
      expect(await ids('skipped', 'OtherNotifier')).toEqual([]);
    });

    it('reads a legacy cooldown failure as skipped without changing stored history', async () => {
      insertNextEvent('legacy');
      insertHandler('legacy', { id: 'h-legacy', status: 'failure', detail: legacyCooldown });

      expect(await ids('skipped')).toEqual(['legacy']);
      expect(await ids('failure')).toEqual([]);
      const [event] = (await service.listEvents({})).items;
      expect(event.handlers[0]).toMatchObject({ id: 'h-legacy', status: 'skipped' });
      expect(storedStatus('h-legacy')).toBe('failure');
    });

    it.each([
      { name: 'invalid JSON', detail: '{"skipped": true, "skipReason": "cooldown"' },
      { name: 'no detail', detail: null },
      { name: 'a JSON array', detail: '[true]' },
      { name: 'skipped as number 1', detail: '{"skipped":1,"skipReason":"cooldown"}' },
      { name: 'skipped as string "true"', detail: '{"skipped":"true","skipReason":"cooldown"}' },
      { name: 'skipped false', detail: '{"skipped":false,"skipReason":"cooldown"}' },
      { name: 'another skip reason', detail: '{"skipped":true,"skipReason":"session_error"}' },
      {
        name: 'an error',
        detail: '{"skipped":true,"skipReason":"cooldown","error":"Session not found"}',
      },
      { name: 'a null error', detail: '{"skipped":true,"skipReason":"cooldown","error":null}' },
      {
        name: 'only an unstructured skip message',
        detail: '{"success":false,"message":"Skipped: 3 epic(s) still in Review"}',
      },
    ])('keeps a legacy failure with $name as failure', async ({ detail }) => {
      insertNextEvent('kept');
      insertHandler('kept', { id: 'h-kept', status: 'failure', detail });

      expect(await ids('failure')).toEqual(['kept']);
      expect(await ids('skipped')).toEqual([]);
      expect((await service.listEvents({})).items[0].handlers[0].status).toBe('failure');
    });

    it.each([
      { name: 'another handler', row: { handler: 'OtherNotifier', status: 'failure' } },
      { name: 'a success row', row: { status: 'success' } },
    ])('does not project a cooldown-shaped row from $name', async ({ row }) => {
      insertNextEvent('unrelated');
      insertHandler('unrelated', { id: 'h-unrelated', detail: legacyCooldown, ...row });

      expect(await ids('skipped')).toEqual([]);
      expect((await service.listEvents({})).items[0].handlers[0].status).toBe(row.status);
    });

    it('keeps an old guard skip recorded as success', async () => {
      insertNextEvent('guard');
      insertHandler('guard', {
        id: 'h-guard',
        status: 'success',
        detail: JSON.stringify({ success: true, message: 'Skipped: 3 epic(s) still in Review' }),
      });

      expect(await ids('success')).toEqual(['guard']);
      expect(await ids('skipped')).toEqual([]);
    });

    it('ignores delivery rows and counts and pages events, listing every diagnostic row', async () => {
      insertNextEvent('delivery-only');
      insertHandler('delivery-only', {
        id: 'h-delivery',
        status: 'failure',
        detail: legacyCooldown,
        key: 'delivery-1',
      });
      for (const id of ['older', 'newer']) {
        insertNextEvent(id);
        insertHandler(id, { id: `${id}-a`, status: 'skipped', detail: '{}' });
        insertHandler(id, { id: `${id}-b`, status: 'skipped', detail: '{}' });
        insertHandler(id, {
          id: `${id}-c`,
          handler: 'OtherNotifier',
          status: 'success',
          detail: '{}',
        });
        insertHandler(id, { id: `${id}-d`, status: 'skipped', detail: '{}', key: 'delivery-2' });
      }

      const page = await service.listEvents({ status: 'skipped', limit: 1, offset: 1 });

      expect(page.total).toBe(2);
      expect(page.items.map((item) => item.id)).toEqual(['older']);
      expect(page.items[0].handlers.map((handler) => handler.id)).toEqual([
        'older-a',
        'older-b',
        'older-c',
      ]);
      expect(await ids('failure')).toEqual([]);
    });
  });

  describe('event retention cleanup', () => {
    const dayMs = 86_400_000;
    const nowIso = '2026-08-03T12:00:00.000Z';

    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(new Date(nowIso));
    });

    it('drains transient rows first, then aged history, under one shared 100-row cap', async () => {
      const now = Date.parse(nowIso);
      const cutoff = new Date(now - 30 * dayMs).toISOString();

      for (let index = 0; index < 101; index += 1) {
        insertEvent(
          `transient-${index}`,
          'session.transcript.updated',
          new Date(now - dayMs).toISOString(),
        );
      }
      insertEvent('old-with-handler', 'epic.updated', new Date(now - 31 * dayMs).toISOString());
      insertEvent('old-other', 'agent.created', new Date(now - 40 * dayMs).toISOString());
      insertEvent('at-cutoff', 'epic.updated', cutoff);
      insertEvent('recent', 'epic.updated', new Date(now - dayMs).toISOString());
      sqlite
        .prepare(
          `INSERT INTO event_handlers
           (id, event_id, handler, status, detail, started_at, ended_at)
           VALUES (?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run('handler-1', 'old-with-handler', 'test-handler', 'success', nowIso, nowIso);

      await expect(service.cleanupExpiredEvents()).resolves.toBe(100);
      expect(
        sqlite
          .prepare('SELECT count(*) AS count FROM events WHERE name = ?')
          .get('session.transcript.updated'),
      ).toEqual({ count: 1 });
      expect(
        sqlite.prepare('SELECT count(*) AS count FROM events WHERE id LIKE ?').get('old-%'),
      ).toEqual({ count: 2 });

      await expect(service.cleanupExpiredEvents()).resolves.toBe(3);
      await expect(service.cleanupExpiredEvents()).resolves.toBe(0);
      expect(sqlite.prepare('SELECT id FROM events ORDER BY id').all()).toEqual([
        { id: 'at-cutoff' },
        { id: 'recent' },
      ]);
      expect(sqlite.prepare('SELECT count(*) AS count FROM event_handlers').get()).toEqual({
        count: 0,
      });
    });

    it('keeps transient progress when the aged-history delete fails', async () => {
      const now = Date.parse(nowIso);
      insertEvent('transient', 'session.transcript.updated', nowIso);
      insertEvent('old', 'epic.updated', new Date(now - 31 * dayMs).toISOString());
      sqlite.exec(`
        CREATE TRIGGER reject_old_event_delete
        BEFORE DELETE ON events
        WHEN OLD.name = 'epic.updated'
        BEGIN
          SELECT RAISE(FAIL, 'aged delete failed');
        END;
      `);

      await expect(service.cleanupExpiredEvents()).rejects.toThrow('aged delete failed');
      expect(sqlite.prepare('SELECT id FROM events').all()).toEqual([{ id: 'old' }]);
    });

    it('preserves aged events while durable delivery is pending, running, or retrying', async () => {
      const old = new Date(Date.parse(nowIso) - 31 * dayMs).toISOString();
      const insertDelivery = sqlite.prepare(
        `INSERT INTO event_handlers
          (id, event_id, handler, status, delivery_key, attempts, retry_at,
           lease_owner, lease_expires_at, detail, started_at, ended_at)
         VALUES (?, ?, 'sync', ?, 'managed-subtask-sync', 1, NULL, NULL, NULL, NULL, ?, NULL)`,
      );
      for (const status of ['pending', 'running', 'retry', 'delivered']) {
        insertEvent(`old-${status}`, 'epic.updated', old);
        insertDelivery.run(`delivery-${status}`, `old-${status}`, status, old);
      }

      await service.cleanupExpiredEvents();

      expect(sqlite.prepare('SELECT id FROM events ORDER BY id').all()).toEqual([
        { id: 'old-pending' },
        { id: 'old-retry' },
        { id: 'old-running' },
      ]);
    });

    it('uses parameterized limited deletes and both production covering indexes', async () => {
      const now = Date.parse(nowIso);
      insertEvent('transient', 'session.transcript.updated', nowIso);
      insertEvent('old', 'epic.updated', new Date(now - 31 * dayMs).toISOString());

      await service.cleanupExpiredEvents();

      const deleteQueries = queries.filter(({ sql }) => sql.startsWith('delete from "events"'));
      expect(deleteQueries).toHaveLength(2);
      for (const query of deleteQueries) {
        expect(query.sql).toContain('?');
        expect(query.sql).toMatch(/ limit \?$/);
        expect(query.sql).not.toMatch(/\b(or|order by|returning|payload_json)\b/i);
      }

      const transientPlan = sqlite
        .prepare('EXPLAIN QUERY PLAN DELETE FROM events WHERE name IN (?) LIMIT ?')
        .all('session.transcript.updated', 100) as Array<{ detail: string }>;
      const agedPlan = sqlite
        .prepare('EXPLAIN QUERY PLAN DELETE FROM events WHERE published_at < ? LIMIT ?')
        .all(new Date(now - 30 * dayMs).toISOString(), 100) as Array<{ detail: string }>;
      expect(
        transientPlan.some(({ detail }) => detail.includes('USING COVERING INDEX events_name_idx')),
      ).toBe(true);
      expect(
        agedPlan.some(({ detail }) =>
          detail.includes('USING COVERING INDEX events_published_at_idx'),
        ),
      ).toBe(true);
    });
  });

  describe('retention scheduler', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    it('runs on init, unrefs the timer, and catches up after five seconds when full', async () => {
      const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
      const cleanupSpy = jest
        .spyOn(service, 'cleanupExpiredEvents')
        .mockResolvedValueOnce(100)
        .mockResolvedValue(0);

      await service.onModuleInit();

      expect(cleanupSpy).toHaveBeenCalledTimes(1);
      expect(setTimeoutSpy).toHaveBeenLastCalledWith(expect.any(Function), 5_000);
      const timer = setTimeoutSpy.mock.results.at(-1)?.value as NodeJS.Timeout;
      expect(timer.hasRef?.()).toBe(false);

      await jest.advanceTimersByTimeAsync(4_999);
      expect(cleanupSpy).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(cleanupSpy).toHaveBeenCalledTimes(2);
    });

    it.each([
      { name: 'partial batch', fails: false, delay: 86400000 },
      { name: 'failed batch', fails: true, delay: 60000 },
    ])('schedules retention after a $name', async ({ fails, delay }) => {
      const timeout = jest.spyOn(global, 'setTimeout');
      const cleanup = jest.spyOn(service, 'cleanupExpiredEvents');
      if (fails) cleanup.mockRejectedValue(new Error('database busy'));
      else cleanup.mockResolvedValue(99);
      await service.onModuleInit();
      expect(timeout).toHaveBeenLastCalledWith(expect.any(Function), delay);
    });

    it('does not resurrect a timer when destroyed during an awaited batch', async () => {
      let resolveCleanup!: (deletedCount: number) => void;
      const cleanup = new Promise<number>((resolve) => {
        resolveCleanup = resolve;
      });
      const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
      jest.spyOn(service, 'cleanupExpiredEvents').mockReturnValue(cleanup);

      const init = service.onModuleInit();
      service.onModuleDestroy();
      resolveCleanup(100);
      await init;

      expect(setTimeoutSpy).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });
  });
});
