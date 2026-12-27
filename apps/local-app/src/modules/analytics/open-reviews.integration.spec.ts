import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTrackInput } from '../../../test/factories/track';
import { AllExceptionsFilter } from '../../common/filters/http-exception.filter';
import { createTestDatabase } from '../../common/test/test-database.helper';
import { formatToolResultText } from '../mcp/services/utils/tool-result-text';
import { STORAGE_SERVICE } from '../storage/interfaces/storage.interface';
import { LocalStorageService } from '../storage/local/local-storage.service';
import type { GateRequest } from '../storage/models/gate-event';
import { AnalyticsTracking } from './analytics-tracking';
import { AnalyticsUsageService } from './analytics-usage.service';
import { AnalyticsController } from './analytics.controller';
import type { AnalyticsOpenReviewsDto } from './analytics.dto';
import { AnalyticsService } from './analytics.service';
import { MAX_OPEN_REVIEW_BYTES, MAX_OPEN_REVIEW_ROWS } from './open-reviews';

const PRIVATE = 'PRIVATE-MARKER';

// Layer: Fastify over the migrated schema. The scope of a request depends on stored epics and
// tracks, and the page limits hold for the response body.
describe('GET /api/analytics/open-reviews', () => {
  let sqlite: ReturnType<typeof createTestDatabase>['sqlite'];
  let app: NestFastifyApplication;
  let storage: LocalStorageService;
  let projectId: string;
  let statusId: string;
  let clock: number;

  beforeEach(async () => {
    const database = createTestDatabase();
    sqlite = database.sqlite;
    sqlite.pragma('foreign_keys = ON');
    storage = new LocalStorageService(database.db);
    const module = await Test.createTestingModule({
      controllers: [AnalyticsController],
      providers: [
        AnalyticsService,
        AnalyticsTracking,
        { provide: AnalyticsUsageService, useValue: {} },
        { provide: STORAGE_SERVICE, useValue: storage },
      ],
    }).compile();
    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    projectId = (
      await storage.createProject({
        name: 'reviews',
        description: null,
        rootPath: '/tmp/open-reviews',
        isTemplate: false,
      })
    ).id;
    statusId = (await storage.listStatuses(projectId)).items[0].id;
    clock = Date.UTC(2026, 0, 1);
  });

  afterEach(async () => {
    await app.close();
    sqlite.close();
  });

  async function phase(trackId: string | null = null) {
    const title = `${PRIVATE} phase`;
    const input = { projectId, statusId, title, description: null, tags: [], data: {}, trackId };
    return (await storage.createEpic({ ...input, kind: 'phase' })).id;
  }
  async function phases(count: number) {
    const ids: string[] = [];
    while (ids.length < count) ids.push(await phase());
    return ids;
  }
  const createTrack = async (slug: string) =>
    (await storage.createTrack(createTrackInput(projectId, slug))).id;
  const moveTo = (trackId: string | null, epicId: string) =>
    sqlite.prepare('UPDATE epics SET track_id = ? WHERE id = ?').run(trackId, epicId);

  type RequestInput = {
    epics: Array<string | GateRequest['epics'][number]>;
    recipientIds?: string[];
    delivered?: boolean;
  };
  /** Records a request one minute after the previous one. */
  async function request({ epics, recipientIds = ['lead'], delivered = true }: RequestInput) {
    const row = await storage.runInSyncTransaction(() => {
      const created = storage.appendGateRequestInTransaction({
        projectId,
        agentId: 'manager',
        attemptId: 'one',
        recipientIds,
        epics: epics.map((e) => (typeof e === 'string' ? { epicId: e, phaseRootId: e } : e)),
      });
      if (delivered) deliver(created.id, recipientIds[0]);
      return created;
    });
    const recordedAt = new Date((clock += 60_000)).toISOString();
    sqlite
      .prepare('UPDATE gate_events SET recorded_at = ? WHERE request_id = ?')
      .run(recordedAt, row.id);
    return { id: row.id, ref: row.ref, recordedAt };
  }
  const deliver = (requestId: string, agentId = 'lead') =>
    storage.appendGateDeliveryInTransaction({
      projectId,
      requestId,
      attemptId: 'one',
      agentId,
      outcome: 'delivered',
    });
  const reply = (requestId: string, decision: 'approved' | 'changes_requested') =>
    storage.runInSyncTransaction(() =>
      storage.appendGateReplyInTransaction({ projectId, requestId, agentId: 'lead', decision }),
    );

  const get = (query: Record<string, string> = {}, path = 'open-reviews') =>
    app.inject({ url: `/api/analytics/${path}`, query: { projectId, ...query } });
  async function read(query: Record<string, string> = {}) {
    const { statusCode, body } = await get(query);
    expect(statusCode).toBe(200);
    expect(body).not.toContain(PRIVATE);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MAX_OPEN_REVIEW_BYTES);
    const page = JSON.parse(body) as AnalyticsOpenReviewsDto;
    expect(page.items.length).toBeLessThanOrEqual(MAX_OPEN_REVIEW_ROWS);
    return page;
  }
  async function readAll(query: Record<string, string> = {}) {
    const pages = [await read(query)];
    for (let cursor = pages[0].nextCursor; cursor; cursor = pages.at(-1)!.nextCursor) {
      pages.push(await read({ ...query, cursor }));
      expect(pages.at(-1)!.items).not.toHaveLength(0);
    }
    return { pages, ids: pages.flatMap(({ items }) => items.map((r) => r.requestId)) };
  }
  /** The epics that wait for each request, by request ID. */
  const waiting = async (track?: string) =>
    Object.fromEntries(
      (await read(track ? { track } : {})).items.map((r) => [r.requestId, r.epicIds]),
    );

  it('finds one old open request behind 249 approved ones in one small page', async () => {
    const [waits, ...done] = await phases(250);
    const old = await request({ epics: [waits], recipientIds: ['lead', 'critic'] });
    for (const epicId of done) await reply((await request({ epics: [epicId] })).id, 'approved');

    expect(await read()).toEqual({
      items: [
        {
          requestId: old.id,
          ref: old.ref,
          state: 'open',
          recordedAt: old.recordedAt,
          senderAgentId: 'manager',
          recipients: 2,
          epicIds: [waits],
        },
      ],
      total: 1,
      nextCursor: null,
    });

    // The repository has no o200k_base tokenizer. DEVCHAIN_O200K names a module with encode().
    const { DEVCHAIN_O200K: tokenizer } = process.env;
    const encode = tokenizer
      ? jest.requireActual<{ encode(text: string): number[] }>(tokenizer).encode
      : null;
    const size = (text: string) =>
      `${Buffer.byteLength(text)} bytes` + (encode ? `, ${encode(text).length} tokens` : '');
    const lines: string[] = [];
    for (const [name, path] of [
      ['analytics.list-open-reviews', 'open-reviews'],
      ['analytics.get-gates', 'gates'],
    ] as const) {
      const { body } = await get({}, path);
      const formatted = formatToolResultText(JSON.parse(body));
      lines.push(`${name}: compact ${size(body)}; formatted ${size(formatted)}`);
    }
    console.info(lines.join('\n'));
  });

  it('gives 60 requests, each once and newest first', async () => {
    const requests: string[] = [];
    for (const epicId of await phases(60))
      requests.unshift((await request({ epics: [epicId] })).id);

    const { pages, ids } = await readAll();
    expect(ids).toEqual(requests);
    for (const { total } of pages) expect(total).toBe(60);
  });

  // With 15 requests, the page that is too large is also the last one.
  it.each([15, 16, 31])('cuts a page of %i requests with 20 phases by its size', async (count) => {
    const epics = await phases(20);
    const requests: string[] = [];
    while (requests.length < count)
      requests.unshift((await request({ epics, delivered: false })).id);

    const { pages, ids } = await readAll();
    expect(pages[0].items.length).toBeLessThan(MAX_OPEN_REVIEW_ROWS);
    expect(ids).toEqual(requests);
  });

  it('follows a live remediation after its original phase was deleted', async () => {
    const track = await createTrack('fixes');
    const original = await phase();
    const fix = await phase(track);
    const { id } = await request({ epics: [{ epicId: fix, phaseRootId: original }] });
    expect(await waiting()).toEqual({ [id]: [original] });
    expect(await waiting(track)).toEqual({});

    await storage.deleteEpic(original);
    expect(await waiting()).toEqual({});
    expect(await waiting(track)).toEqual({ [id]: [fix] });

    await storage.deleteEpic(fix);
    expect(await waiting('all')).toEqual({});
  });

  it('splits a request over the current tracks of its phases', async () => {
    const track = await createTrack('moved');
    const [p, q] = await phases(2);
    const { id } = await request({ epics: [p, q] });
    moveTo(track, p);
    expect(await waiting()).toEqual({ [id]: [q] });
    expect(await waiting(track)).toEqual({ [id]: [p] });
    expect((await read({ track: 'all' })).items).toMatchObject([{ requestId: id }]);
    expect(new Set((await waiting('all'))[id])).toEqual(new Set([p, q]));

    const newer = await request({ epics: [p] });
    expect(await waiting('all')).toEqual({ [newer.id]: [p], [id]: [q] });
    expect(await waiting(track)).toEqual({ [newer.id]: [p] });
  });

  it('gives the open requests of a removed track to Main', async () => {
    const track = await createTrack('short-lived');
    const epicId = await phase(track);
    const { id } = await request({ epics: [epicId] });
    expect(await waiting()).toEqual({});
    expect(await waiting(track)).toEqual({ [id]: [epicId] });

    await storage.updateTrack(track, { status: 'removing' });
    await storage.runInSyncTransaction(() => storage.deleteTrackStackInTransaction(track));
    expect(await waiting()).toEqual({ [id]: [epicId] });
    expect((await get({ track })).statusCode).toBe(400);
  });

  it('neither repeats nor skips a request when another one is decided between two pages', async () => {
    const requests: string[] = [];
    for (const epicId of await phases(5)) requests.unshift((await request({ epics: [epicId] })).id);
    const first = await read({ limit: '2' });
    expect(first.items.map((r) => r.requestId)).toEqual(requests.slice(0, 2));

    await reply(requests[1], 'approved');
    await reply(requests[2], 'changes_requested');
    const next = await read({ limit: '2', cursor: first.nextCursor! });
    expect(next.items.map((r) => r.requestId)).toEqual(requests.slice(3));
    expect(next).toMatchObject({ total: 3, nextCursor: null });
  });

  it('opens a request when its delivery is confirmed late', async () => {
    const { id } = await request({ epics: [await phase()], delivered: false });
    expect((await read()).items).toMatchObject([{ state: 'delivery_not_confirmed' }]);
    await storage.runInSyncTransaction(() => deliver(id));
    expect((await read()).items).toMatchObject([{ state: 'open' }]);
  });

  it.each<Record<string, string>>([{ cursor: 'nonsense' }, { limit: '16' }])(
    'refuses %j',
    async (query) => {
      expect((await get(query)).statusCode).toBe(400);
    },
  );
});
