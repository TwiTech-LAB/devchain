import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test, type TestingModule } from '@nestjs/testing';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../common/test/test-database.helper';
import { AnalyticsModule } from '../analytics/analytics.module';
import { AnalyticsUsageService } from '../analytics/analytics-usage.service';
import { ClaudeSessionReaderAdapter } from '../session-reader/adapters/claude-session-reader.adapter';
import { CodexSessionReaderAdapter } from '../session-reader/adapters/codex-session-reader.adapter';
import { CopilotSessionReaderAdapter } from '../session-reader/adapters/copilot-session-reader.adapter';
import { OpenCodeSessionReaderAdapter } from '../session-reader/adapters/opencode-session-reader.adapter';
import { SessionReaderAdapterFactory } from '../session-reader/adapters/session-reader-adapter.factory';
import {
  createOpencodeV2FixtureDb,
  withWritableOpencodeDb,
} from '../session-reader/__fixtures__/opencode-v2-fixture-db';
import type { UnifiedMetrics } from '../session-reader/dtos/unified-session.types';
import { PricingService } from '../session-reader/services/pricing.service';
import { SessionCacheService } from '../session-reader/services/session-cache.service';
import { SessionReaderService } from '../session-reader/services/session-reader.service';
import { TranscriptWatcherService } from '../session-reader/services/transcript-watcher.service';
import { activeRefreshOf } from '../session-reader/__tests__/watcher-poll';
import type { EventsService } from '../events/services/events.service';
import { TranscriptPathValidator } from '../session-reader/services/transcript-path-validator.service';
import type { SessionsService } from '../sessions/services/sessions.service';
import { DB_CONNECTION } from '../storage/db/db.provider';
import { STORAGE_SERVICE, type StorageService } from '../storage/interfaces/storage.interface';
import { SessionRowStore } from '../storage/sessions/session-row.store';
import { SessionRowsModule } from '../storage/sessions/session-rows.module';
import { SessionRunLifecycle } from '../storage/sessions/session-run-lifecycle';
import { SessionUsageStore } from '../storage/sessions/session-usage.store';
import { NativeChildUsageReader } from './native-child-usage.reader';
import { SessionUsageCaptureService } from './session-usage-capture.service';
import { SessionUsageCoordinator } from './session-usage-coordinator';
import { SessionUsageDrainService } from './session-usage-drain.service';
import type { UsageSource } from './usage-extractor.registry';

const T0 = '2026-01-01T00:00:00.000Z';
const PARENT = 'claude-sonnet-4-6';
const CHILD = 'claude-haiku-4-5-20251001';
type Totals = Record<
  string,
  { input: number; output: number; cacheRead: number; cacheWrite: number }
>;

const jsonl = (row: object) => JSON.stringify(row) + '\n';
const claude = (key: string, input: number, agent?: string) =>
  jsonl({
    type: 'assistant',
    uuid: key + '-' + input,
    sessionId: 'root',
    ...(agent ? { agentId: agent, isSidechain: true } : {}),
    requestId: key,
    message: {
      id: key,
      role: 'assistant',
      content: [{ type: 'text', text: key }],
      stop_reason: 'end_turn',
      model: agent ? CHILD : PARENT,
      usage: { input_tokens: input, output_tokens: 2 },
    },
  });
const codexMeta = (id: string, parent?: string) =>
  jsonl({
    type: 'session_meta',
    payload: {
      id,
      ...(parent && { source: { subagent: { thread_spawn: { parent_thread_id: parent } } } }),
    },
  });
const codexCounter = (input: number, output: number) =>
  jsonl({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output },
      },
    },
  });
const codexRecord = (thread: string, response: string, input: number, model = 'gpt-5') =>
  jsonl({
    type: 'token_usage_record',
    payload: {
      thread_id: thread,
      response_id: response,
      model,
      usage: { input_tokens: input, output_tokens: 1 },
    },
  });
const codexLink = (thread: string) =>
  jsonl({
    type: 'event_msg',
    payload: { type: 'item_completed', item: { agent_thread_id: thread } },
  });
const codexContext = (model: string) => jsonl({ type: 'turn_context', payload: { model } });
const codexResponse = (response: string) =>
  jsonl({
    type: 'response_item',
    payload: { type: 'message', role: 'assistant', response_id: response, content: [] },
  });
/** A sidechain request copied into the parent transcript without its agent's identity. */
const anonymous = (key: string, input: number) =>
  jsonl({
    type: 'assistant',
    uuid: key + '-' + input,
    sessionId: 'root',
    isSidechain: true,
    requestId: key,
    message: {
      id: key,
      role: 'assistant',
      content: [{ type: 'text', text: key }],
      stop_reason: 'end_turn',
      model: CHILD,
      usage: { input_tokens: input, output_tokens: 2 },
    },
  });
const inputOf = (totals: Totals) => Object.values(totals).reduce((s, r) => s + r.input, 0);
/** The stored rows of a run by model name: model, evidence, request count and tokens. */
const rowsOf = (item: { models: { model: string; [field: string]: unknown }[] }) =>
  item.models
    .map(({ model, evidence, input, output, requestCount }) => ({
      model,
      evidence,
      input,
      output,
      requestCount,
    }))
    .sort((a, b) => a.model.localeCompare(b.model));

function add(
  totals: Totals,
  model: string,
  row: Partial<Record<keyof Totals[string], number | null>>,
) {
  const total = (totals[model] ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  for (const key of Object.keys(total) as (keyof typeof total)[]) total[key] += row[key] ?? 0;
}

/** Per-model totals of the session view: children at their models, the rest at the parent's. */
function displayed(metrics: UnifiedMetrics): Totals {
  const totals: Totals = {};
  const own = {
    input: metrics.inputTokens,
    output: metrics.outputTokens,
    cacheRead: metrics.cacheReadTokens,
    cacheWrite: metrics.cacheCreationTokens,
  };
  for (const child of metrics.nativeChildren?.models ?? []) {
    add(totals, child.model, child);
    own.input -= child.input ?? 0;
    own.output -= child.output ?? 0;
    own.cacheRead -= child.cacheRead ?? 0;
    own.cacheWrite -= child.cacheWrite ?? 0;
  }
  add(totals, metrics.primaryModel, own);
  return totals;
}

function less(a: Totals, b: Totals): Totals {
  const totals: Totals = {};
  for (const [model, row] of Object.entries(a)) {
    const before = b[model];
    const diff = {
      input: row.input - (before?.input ?? 0),
      output: row.output - (before?.output ?? 0),
      cacheRead: row.cacheRead - (before?.cacheRead ?? 0),
      cacheWrite: row.cacheWrite - (before?.cacheWrite ?? 0),
    };
    if (Object.values(diff).some(Boolean)) totals[model] = diff;
  }
  return totals;
}

// One database outlives each module, so a recompile is an app restart. The session view and
// run capture share the module's native child reader, as in the app.
describe('Session and Analytics usage parity', () => {
  let sqlite: Database.Database;
  let database: ReturnType<typeof createTestDatabase>;
  let dir: string;
  let module: TestingModule;
  let reader: SessionReaderService;
  let cache: SessionCacheService;
  let factory: SessionReaderAdapterFactory;
  let validator: TranscriptPathValidator;
  let pricing: PricingService;

  async function boot(): Promise<void> {
    cache?.onModuleDestroy();
    await module?.close();
    validator = new TranscriptPathValidator({
      claude: [dir],
      codex: [dir],
      opencode: [dir],
      copilot: [dir],
    });
    module = await Test.createTestingModule({ imports: [SessionRowsModule, AnalyticsModule] })
      .overrideProvider(TranscriptPathValidator)
      .useValue(validator)
      .overrideProvider(DB_CONNECTION)
      .useValue(database.db)
      .compile();
    pricing = new PricingService();
    factory = new SessionReaderAdapterFactory();
    for (const adapter of [
      new ClaudeSessionReaderAdapter(pricing),
      new CodexSessionReaderAdapter(pricing),
      new OpenCodeSessionReaderAdapter(pricing),
      new CopilotSessionReaderAdapter(pricing),
    ])
      factory.registerAdapter(adapter);
    cache = new SessionCacheService({
      registerCacheStatsProvider: jest.fn(),
      registerStatsProvider: jest.fn(),
    } as never);
    const rows = module.get(SessionRowStore);
    reader = new SessionReaderService(
      factory,
      validator,
      cache,
      { getSession: (id: string) => rows.getSession(id) } as unknown as SessionsService,
      undefined,
      pricing,
      undefined,
      undefined,
      module.get(NativeChildUsageReader),
    );
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'usage-parity-'));
    database = createTestDatabase();
    sqlite = database.sqlite;
    sqlite.exec(`
      INSERT INTO providers (id, name, mcp_configured, created_at, updated_at)
        VALUES ('provider', 'claude', 0, '${T0}', '${T0}');
      INSERT INTO projects (id, name, root_path, is_template, created_at, updated_at)
        VALUES ('p', 'example', '/test', 0, '${T0}', '${T0}');
      INSERT INTO agent_profiles (id, project_id, name, family_slug, created_at, updated_at)
        VALUES ('profile', 'p', 'Profile', 'coder', '${T0}', '${T0}');
      INSERT INTO profile_provider_configs
          (id, profile_id, provider_id, name, position, created_at, updated_at)
        VALUES ('config', 'profile', 'provider', 'sonnet', 0, '${T0}', '${T0}');
      INSERT INTO agents (id, project_id, profile_id, provider_config_id, name, created_at, updated_at)
        VALUES ('agent', 'p', 'profile', 'config', 'Coder', '${T0}', '${T0}');
    `);
    await boot();
  });

  afterEach(async () => {
    cache.onModuleDestroy();
    await module.close();
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const lifecycle = () => module.get(SessionRunLifecycle);
  const capture = () => module.get(SessionUsageCaptureService);
  const run = () => module.get(SessionUsageStore).currentRunSync('root')!;
  const store = (source: UsageSource) => capture().captureRun(run().id, source);

  function session(source: UsageSource) {
    sqlite
      .prepare(
        `INSERT INTO sessions (id, agent_id, status, started_at, created_at, updated_at,
           provider_name_at_launch, transcript_path, provider_session_id)
         VALUES ('root', 'agent', 'running', ?, ?, ?, ?, ?, ?)`,
      )
      .run(T0, T0, T0, source.providerName, source.transcriptPath, source.providerSessionId);
  }

  async function shown(): Promise<{ totals: Totals; metrics: UnifiedMetrics }> {
    cache.invalidate('root');
    const { metrics } = await reader.getTranscriptSummary('root');
    return { totals: displayed(metrics), metrics };
  }

  /** The run as the Analytics usage read reports it. */
  async function analytics(id = run().id) {
    const usage = await module
      .get(AnalyticsUsageService, { strict: false })
      .getUsage({ projectId: 'p', track: 'all' } as never);
    const item = usage.items.find((i) => i.runId === id)!;
    const totals: Totals = {};
    for (const row of item.models) add(totals, row.model, row);
    return { totals, item };
  }

  async function stop() {
    const final = await module.get(SessionUsageCoordinator).finalCapture('root');
    module.get(SessionRowStore).stopSession('root', T0, null, final);
  }

  // Each provider writes its parent and a child, then both grow before the stop.
  const providers = {
    claude: () => {
      const transcriptPath = join(dir, 'root.jsonl');
      const folder = join(dir, 'root', 'subagents');
      mkdirSync(folder, { recursive: true });
      const child = join(folder, 'agent-a.jsonl');
      writeFileSync(transcriptPath, claude('p1', 100) + claude('a1', 40, 'a'));
      writeFileSync(child, claude('a1', 40, 'a'));
      return {
        source: { providerName: 'claude', providerSessionId: 'root', transcriptPath },
        grow: () => {
          appendFileSync(transcriptPath, claude('p2', 20));
          appendFileSync(child, claude('a2', 10, 'a'));
        },
      };
    },
    codex: () => {
      const day = join(dir, '2026', '01', '02');
      mkdirSync(day, { recursive: true });
      const transcriptPath = join(day, 'rollout-time-root.jsonl');
      const kid = join(day, 'rollout-time-kid.jsonl');
      writeFileSync(
        transcriptPath,
        codexMeta('root') +
          jsonl({ type: 'turn_context', payload: { model: 'gpt-5-codex' } }) +
          codexCounter(100, 3) +
          codexLink('kid'),
      );
      writeFileSync(
        kid,
        codexMeta('kid', 'root') + codexRecord('kid', 'k1', 40) + codexCounter(40, 1),
      );
      return {
        source: { providerName: 'codex', providerSessionId: 'root', transcriptPath },
        grow: () => {
          appendFileSync(transcriptPath, codexCounter(120, 5));
          appendFileSync(kid, codexRecord('kid', 'k2', 10) + codexCounter(50, 2));
        },
      };
    },
    opencode: () => {
      const transcriptPath = join(dir, 'opencode.db');
      const sessions = [
        ['root', null, 100],
        ['first', 'root', 40],
        ['grand', 'first', 25],
        ['other', null, 900],
      ] as const;
      createOpencodeV2FixtureDb(transcriptPath, {
        projects: [{ id: 'op', worktree: '/test' }],
        sessions: sessions.map(([id, parentId, input]) => ({
          id,
          parentId,
          directory: '/test',
          projectId: 'op',
          timeCreated: 1,
          messages: [
            {
              id: 'm' + id,
              type: 'assistant',
              seq: 1,
              timeCreated: 1,
              data: {
                model: { id: id === 'root' ? PARENT : CHILD },
                tokens: { input, output: 1 },
              },
            },
          ],
        })),
      });
      return {
        source: { providerName: 'opencode', providerSessionId: 'root', transcriptPath },
        grow: () =>
          withWritableOpencodeDb(transcriptPath, (db) =>
            db.exec(
              "UPDATE session_message SET time_updated=5000,data=json_set(data,'$.tokens.input',30) WHERE session_id='grand'",
            ),
          ),
      };
    },
  };

  it.each(Object.keys(providers) as (keyof typeof providers)[])(
    'counts fresh %s work the same in both views, live and after the stop',
    async (name) => {
      const { source, grow } = providers[name]();
      session(source);
      sqlite.transaction(() => lifecycle().open('root', 'launch', T0))();
      await store(source);
      const live = await shown();
      expect(live.metrics.nativeChildren?.count).toBeGreaterThan(0);
      expect(Object.keys(live.totals).length).toBeGreaterThan(1);
      expect((await analytics()).totals).toEqual(live.totals);

      grow();
      await stop();
      const { totals, item } = await analytics();
      expect(item.captureState).toBe('complete');
      expect(totals).toEqual((await shown()).totals);
    },
  );

  it.each(['restore', 'fork'] as const)(
    'counts only the verified increment since a %s run started',
    async (kind) => {
      const { source, grow } = providers.claude();
      session(source);
      const atOpen = (await shown()).totals;
      const prefix = await capture().readBaseline(source);
      sqlite.transaction(() => lifecycle().open('root', kind, T0, { prefix }))();
      await store(source);
      expect((await analytics()).totals).toEqual({});

      grow();
      writeFileSync(join(dir, 'root', 'subagents', 'agent-b.jsonl'), claude('b1', 7, 'b'));
      await store(source);
      const now = (await shown()).totals;
      expect((await analytics()).totals).toEqual(less(now, atOpen));
      expect(less(now, atOpen)).toEqual({
        [PARENT]: { input: 20, output: 2, cacheRead: 0, cacheWrite: 0 },
        [CHILD]: { input: 17, output: 4, cacheRead: 0, cacheWrite: 0 },
      });
    },
  );

  it('keeps the stopped run after its agent and session rows are deleted', async () => {
    const { source } = providers.claude();
    session(source);
    sqlite.transaction(() => lifecycle().open('root', 'launch', T0))();
    await stop();
    const shownAtStop = (await shown()).totals;
    const id = run().id;
    await module.get<StorageService>(STORAGE_SERVICE).deleteAgent('agent', { presets: 'remove' });
    // Without a family heir the agent's ended sessions go with it; only the run remains.
    expect(sqlite.prepare("SELECT id FROM sessions WHERE id='root'").get()).toBeUndefined();

    const { item, totals } = await analytics(id);
    expect(item).toMatchObject({ agentName: 'Coder', captureState: 'complete' });
    expect(totals).toEqual(shownAtStop);
  });

  // The phase case: 100 + 40, the child goes missing while the parent grows, a restart, the
  // same child returns, then +10.
  it('counts a returning child once across a restart and is partial while it is missing', async () => {
    const { source } = providers.claude();
    const child = join(dir, 'root', 'subagents', 'agent-a.jsonl');
    writeFileSync(source.transcriptPath, claude('p1', 100));
    session(source);
    sqlite.transaction(() => lifecycle().open('root', 'launch', T0))();
    await store(source);
    expect((await analytics()).totals).toEqual((await shown()).totals);
    const sum = (totals: Totals) => Object.values(totals).reduce((s, r) => s + r.input, 0);
    expect(sum((await analytics()).totals)).toBe(140);

    rmSync(child);
    appendFileSync(source.transcriptPath, claude('p2', 20));
    expect(await store(source)).toMatchObject({
      state: 'partial',
      limitations: ['child_unreadable'],
    });
    // The view cannot see the missing child; the run keeps its last good 40 and says so.
    expect(sum((await shown()).totals)).toBe(120);
    expect(sum((await analytics()).totals)).toBe(160);

    await boot();
    writeFileSync(child, claude('a1', 40, 'a'));
    expect(await store(source)).toMatchObject({ state: 'complete', limitations: [] });
    expect((await analytics()).totals).toEqual((await shown()).totals);

    appendFileSync(child, claude('a2', 10, 'a'));
    await stop();
    const { totals, item } = await analytics();
    expect(item).toMatchObject({ captureState: 'complete', limitations: [] });
    expect(sum(totals)).toBe(170);
    expect(totals).toEqual((await shown()).totals);
  });

  it('marks both views partial when a child is unreadable at the stop', async () => {
    const { source } = providers.claude();
    const child = join(dir, 'root', 'subagents', 'agent-a.jsonl');
    // No inline copy, so the view depends on the child file alone.
    writeFileSync(source.transcriptPath, claude('p1', 100));
    session(source);
    sqlite.transaction(() => lifecycle().open('root', 'launch', T0))();
    await store(source);
    writeFileSync(child, 'bad\n');
    await stop();

    const { totals, item } = await analytics();
    expect(item).toMatchObject({ captureState: 'partial', limitations: ['child_unreadable'] });
    const view = await shown();
    expect(view.metrics.nativeChildren?.state).toBe('partial');
    // The run keeps the child's last good part, which the view can no longer read.
    expect(less(totals, view.totals)).toEqual({
      [CHILD]: { input: 40, output: 2, cacheRead: 0, cacheWrite: 0 },
    });
  });

  async function begin(source: UsageSource, kind: 'launch' | 'restore' | 'fork') {
    session(source);
    const atOpen = kind === 'launch' ? {} : (await shown()).totals;
    const prefix = kind === 'launch' ? undefined : await capture().readBaseline(source);
    sqlite.transaction(() => lifecycle().open('root', kind, T0, prefix && { prefix }))();
    return atOpen;
  }

  function codexFamily(kid: string, root = '') {
    const day = join(dir, '2026', '01', '02');
    mkdirSync(day, { recursive: true });
    const transcriptPath = join(day, 'rollout-time-root.jsonl');
    const kidPath = join(day, 'rollout-time-kid.jsonl');
    writeFileSync(
      transcriptPath,
      codexMeta('root') + codexContext('gpt-5-codex') + codexCounter(100, 3) + root,
    );
    writeFileSync(kidPath, kid);
    return {
      source: { providerName: 'codex', providerSessionId: 'root', transcriptPath },
      kidPath,
    };
  }

  describe('a Codex child whose evidence basis changes', () => {
    const opening = codexMeta('kid', 'root') + codexContext('gpt-5') + codexRecord('kid', 'k1', 40);
    const sequences = [
      {
        name: 'a counter without its record',
        start: opening + codexCounter(40, 1),
        appends: [codexContext('gpt-5') + codexCounter(50, 2)],
      },
      {
        name: 'a record before its counter',
        start: opening + codexCounter(40, 1) + codexRecord('kid', 'k2', 10),
        appends: [codexCounter(50, 2)],
      },
      {
        name: 'a response captured before its record and counter',
        start: opening + codexCounter(40, 1),
        appends: [codexResponse('k2'), codexRecord('kid', 'k2', 10) + codexCounter(50, 2)],
      },
    ];
    it.each(
      sequences.flatMap((s) => (['launch', 'restore'] as const).map((kind) => ({ ...s, kind }))),
    )('stores the session growth of a $kind run after $name', async ({ start, appends, kind }) => {
      const { source, kidPath } = codexFamily(start, codexLink('kid'));
      const atOpen = await begin(source, kind);
      await store(source);
      for (const [i, rows] of appends.entries()) {
        appendFileSync(kidPath, rows);
        if (i < appends.length - 1) await store(source);
      }
      await stop();
      const { totals, item } = await analytics();
      const growth = less((await shown()).totals, atOpen);
      expect(totals).toEqual(growth);
      expect(growth['gpt-5'].input).toBe(kind === 'launch' ? 50 : 10);
      expect(item.limitations).not.toContain('source_rewritten');
    });

    // The restore copies k1 under its counter while k2 is still pending; the counter that
    // completes k2 switches the child to its records.
    it.each([
      {
        name: 'a pending record of another model',
        start: codexContext('gpt-5') + codexRecord('kid', 'k1', 40) + codexCounter(40, 1),
        pending: codexRecord('kid', 'k2', 10, 'gpt-5-mini'),
        append: codexCounter(50, 2),
        model: 'gpt-5-mini',
      },
      {
        name: 'a turn context that differs from the first record',
        start: codexContext('gpt-5-codex') + codexRecord('kid', 'k1', 40) + codexCounter(40, 1),
        pending: codexRecord('kid', 'k2', 10, 'gpt-5-mini'),
        append: codexCounter(50, 2),
        model: 'gpt-5-mini',
      },
      {
        name: 'a response before its record',
        start: codexContext('gpt-5') + codexRecord('kid', 'k1', 40) + codexCounter(40, 1),
        pending: codexResponse('k2'),
        append: codexRecord('kid', 'k2', 10) + codexCounter(50, 2),
        model: 'gpt-5',
      },
    ])('stores only k2 as one request at its model after $name', async (s) => {
      const { source, kidPath } = codexFamily(
        codexMeta('kid', 'root') + s.start + s.pending,
        codexLink('kid'),
      );
      const atOpen = await begin(source, 'restore');
      await store(source);
      appendFileSync(kidPath, s.append);
      await stop();
      const { totals, item } = await analytics();
      // The view moves k1 from its turn context to its record model, so only the sums compare.
      expect(inputOf(totals)).toBe(inputOf((await shown()).totals) - inputOf(atOpen));
      expect(item).toMatchObject({ captureState: 'complete', limitations: [] });
      expect(rowsOf(item)).toEqual([
        { model: s.model, evidence: 'request', input: 10, output: 1, requestCount: 1 },
      ]);
    });

    // The restore credits a counter point inside k1. Only the part of k1 beyond that point is
    // the run's, and k1's request may already have started, so it is not counted.
    it.each([
      {
        name: 'records after a counter that stops inside a record',
        start: codexContext('gpt-5') + codexRecord('kid', 'k1', 40) + codexCounter(30, 1),
        append: codexRecord('kid', 'k2', 10) + codexCounter(50, 2),
        state: { captureState: 'complete', limitations: [] },
        row: { model: 'gpt-5', evidence: 'request', input: 20, output: 1, requestCount: 1 },
      },
      {
        name: 'a counter without a turn context that passes the credited records',
        start: codexRecord('kid', 'k1', 40),
        append: codexCounter(60, 2),
        state: { captureState: 'partial', limitations: ['children_partial'] },
        row: { model: '', evidence: 'none', input: 20, output: 1, requestCount: null },
      },
    ])('stores only the remainder beyond the credited sum after $name', async (s) => {
      const { source, kidPath } = codexFamily(codexMeta('kid', 'root') + s.start, codexLink('kid'));
      const atOpen = await begin(source, 'restore');
      await store(source);
      appendFileSync(kidPath, s.append);
      await stop();
      const { totals, item } = await analytics();
      expect(inputOf(totals)).toBe(inputOf((await shown()).totals) - inputOf(atOpen));
      expect(item).toMatchObject(s.state);
      expect(rowsOf(item)).toEqual([s.row]);
    });
  });

  it('keeps a removed OpenCode grandchild and marks the run partial live and at the stop', async () => {
    const { source } = providers.opencode();
    await begin(source, 'launch');
    await store(source);
    expect(inputOf((await analytics()).totals)).toBe(165);
    withWritableOpencodeDb(source.transcriptPath, (db) =>
      db.exec(`DELETE FROM session_message WHERE session_id='grand';
        DELETE FROM session_v2 WHERE id='grand';
        UPDATE session_message SET time_updated=5000,data=json_set(data,'$.tokens.input',120)
          WHERE session_id='root'`),
    );
    const missing = { state: 'partial', limitations: ['child_unreadable'] };
    expect(await store(source)).toMatchObject(missing);
    expect(inputOf((await shown()).totals)).toBe(160);
    expect(inputOf((await analytics()).totals)).toBe(185);
    await stop();
    const { totals, item } = await analytics();
    expect(item).toMatchObject({ captureState: 'partial', limitations: ['child_unreadable'] });
    expect(inputOf(totals)).toBe(185);
  });

  it('names a removed Codex child by its unlocated link and keeps its last good', async () => {
    const { source, kidPath } = codexFamily(
      codexMeta('kid', 'root') + codexRecord('kid', 'k1', 40) + codexCounter(40, 1),
      codexLink('kid'),
    );
    await begin(source, 'launch');
    await store(source);
    rmSync(kidPath);
    await boot();
    expect(await store(source)).toMatchObject({
      state: 'partial',
      limitations: ['child_unlocated'],
    });
    expect(inputOf((await analytics()).totals)).toBe(140);
  });

  describe('a Claude request that moves between its inline copy and its file', () => {
    const child = () => join(dir, 'root', 'subagents', 'agent-a.jsonl');

    it.each([
      { name: 'more requests than the inline copy', extra: claude('a2', 10, 'a'), total: 150 },
      { name: 'only the inline copy', extra: '', total: 140 },
    ])(
      'keeps a file with $name while it is missing and counts it once on return',
      async ({ extra, total }) => {
        const { source } = providers.claude();
        writeFileSync(child(), claude('a1', 40, 'a') + extra);
        await begin(source, 'launch');
        await store(source);
        expect(inputOf((await analytics()).totals)).toBe(total);
        expect((await analytics()).totals).toEqual((await shown()).totals);

        rmSync(child());
        expect(await store(source)).toMatchObject({
          state: 'partial',
          limitations: ['child_unreadable'],
        });
        expect(inputOf((await analytics()).totals)).toBe(total);

        await boot();
        writeFileSync(child(), claude('a1', 40, 'a') + extra + claude('a3', 7, 'a'));
        expect(await store(source)).toMatchObject({ state: 'complete', limitations: [] });
        expect((await analytics()).totals).toEqual((await shown()).totals);
        expect(inputOf((await analytics()).totals)).toBe(total + 7);
      },
    );

    it.each(['launch', 'restore'] as const)(
      'moves an anonymous inline request into its later file once in a %s run',
      async (kind) => {
        const { source } = providers.claude();
        rmSync(child());
        writeFileSync(source.transcriptPath, claude('p1', 100) + anonymous('a1', 40));
        const atOpen = await begin(source, kind);
        await store(source);
        writeFileSync(child(), claude('a1', 40, 'a') + claude('a2', 10, 'a'));
        expect(await store(source)).toMatchObject({ state: 'complete', limitations: [] });
        const growth = less((await shown()).totals, atOpen);
        expect((await analytics()).totals).toEqual(growth);
        expect(inputOf(growth)).toBe(kind === 'launch' ? 150 : 10);
      },
    );

    // Two inline copies without an agent; one file holds its copy at the open and the other
    // file appears after a restart.
    const agentFile = (agent: string) => join(dir, 'root', 'subagents', `agent-${agent}.jsonl`);
    const requests = { a: claude('a1', 40, 'a'), b: claude('b1', 30, 'b') };
    it.each(
      (['launch', 'restore'] as const).flatMap((kind) =>
        (['a', 'b'] as const).map((first) => ({ kind, first, later: first === 'a' ? 'b' : 'a' })),
      ),
    )(
      'counts two anonymous copies once when file $later follows file $first ($kind)',
      async ({ kind, first, later }) => {
        const { source } = providers.claude();
        rmSync(child());
        writeFileSync(
          source.transcriptPath,
          claude('p1', 100) + anonymous('a1', 40) + anonymous('b1', 30),
        );
        writeFileSync(agentFile(first), requests[first]);
        const atOpen = await begin(source, kind);
        await store(source);
        await boot();
        writeFileSync(agentFile(later), requests[later as 'a' | 'b']);
        await stop();
        const view = await shown();
        expect(inputOf(view.totals)).toBe(170);
        const { totals, item } = await analytics();
        expect(totals).toEqual(less(view.totals, atOpen));
        expect(item).toMatchObject({ captureState: 'complete', limitations: [] });
        expect(rowsOf(item)).toEqual(
          kind === 'launch'
            ? [
                { model: CHILD, evidence: 'request', input: 70, output: 4, requestCount: 2 },
                { model: PARENT, evidence: 'request', input: 100, output: 2, requestCount: 1 },
              ]
            : [],
        );
      },
    );

    it.each([
      { kind: 'launch' as const, input: 180, requests: 3 },
      { kind: 'restore' as const, input: 40, requests: 2 },
    ])(
      'counts an anonymous copy that arrives later once when its file follows ($kind)',
      async ({ kind, input, requests: count }) => {
        const { source } = providers.claude();
        writeFileSync(child(), requests.a);
        writeFileSync(source.transcriptPath, claude('p1', 100) + anonymous('a1', 40));
        const atOpen = await begin(source, kind);
        await store(source);
        appendFileSync(source.transcriptPath, anonymous('b1', 30));
        await store(source);
        await boot();
        writeFileSync(agentFile('b'), requests.b);
        await store(source);
        appendFileSync(child(), claude('a2', 10, 'a'));
        await stop();
        const { totals, item } = await analytics();
        expect(totals).toEqual(less((await shown()).totals, atOpen));
        expect(inputOf(totals)).toBe(input);
        expect(item).toMatchObject({ captureState: 'complete', limitations: [] });
        expect(rowsOf(item).find((row) => row.model === CHILD)).toEqual({
          model: CHILD,
          evidence: 'request',
          input: input - (kind === 'launch' ? 100 : 0),
          output: 2 * count,
          requestCount: count,
        });
      },
    );

    // A file that fails the strict read cannot show which inline copies it holds, so each
    // request keeps its credit by identity until a usable file accounts for it.
    describe('when a file of an inline copy is not usable', () => {
      const end = {
        stop,
        drain: async () => {
          module.get(SessionRowStore).retireConfirmedLoss('root', T0);
          await module.get(SessionUsageDrainService).pass();
        },
      };
      const ends = Object.keys(end) as (keyof typeof end)[];
      /** The start of a request line that the writer has not finished. */
      const unfinished = (key: string, agent: string) => claude(key, 10, agent).slice(0, 40);
      const childRequests = (item: Parameters<typeof rowsOf>[0]) =>
        rowsOf(item).find((row) => row.model === CHILD)?.requestCount;
      async function sealed(input: number, requests: number) {
        const { totals, item } = await analytics();
        expect(item).toMatchObject({ captureState: 'partial', limitations: ['child_unreadable'] });
        expect(inputOf(totals)).toBe(input);
        expect(childRequests(item)).toBe(requests);
      }

      it.each(
        ends.flatMap((mode) => [
          { mode, tail: 'an unfinished line', rest: unfinished('a2', 'a') },
          { mode, tail: 'a malformed line', rest: 'bad\n' },
        ]),
      )(
        'keeps a verified inline request when its late file has $tail at the $mode',
        async ({ mode, rest }) => {
          const { source } = providers.claude();
          rmSync(child());
          writeFileSync(source.transcriptPath, claude('p1', 100) + claude('a1', 40, 'a'));
          await begin(source, 'launch');
          await store(source);
          expect(inputOf((await analytics()).totals)).toBe(140);

          writeFileSync(child(), claude('a1', 40, 'a') + rest);
          expect(await store(source)).toEqual({ status: 'failed' });
          expect(inputOf((await analytics()).totals)).toBe(140);
          await end[mode]();
          await sealed(140, 1);
        },
      );

      it.each(ends)(
        'keeps two anonymous inline requests when only a late file is torn at the %s',
        async (mode) => {
          const { source } = providers.claude();
          rmSync(child());
          writeFileSync(
            source.transcriptPath,
            claude('p1', 100) + anonymous('a1', 40) + anonymous('b1', 30),
          );
          await begin(source, 'launch');
          await store(source);
          expect(inputOf((await analytics()).totals)).toBe(170);

          writeFileSync(agentFile('b'), claude('b1', 30, 'b') + unfinished('b2', 'b'));
          await end[mode]();
          await sealed(170, 2);
        },
      );

      it.each(ends)(
        'keeps an inline-only request that a rewritten parent no longer holds at the %s',
        async (mode) => {
          const { source } = providers.claude();
          rmSync(child());
          writeFileSync(source.transcriptPath, claude('p1', 100) + claude('a1', 40, 'a'));
          await begin(source, 'launch');
          await store(source);
          writeFileSync(source.transcriptPath, claude('p1', 100) + claude('p2', 20));
          await end[mode]();
          await sealed(160, 1);
        },
      );

      it('counts a recovered file once while the run stays open', async () => {
        const { source } = providers.claude();
        rmSync(child());
        writeFileSync(source.transcriptPath, claude('p1', 100) + claude('a1', 40, 'a'));
        await begin(source, 'launch');
        await store(source);
        writeFileSync(child(), claude('a1', 40, 'a') + unfinished('a2', 'a'));
        expect(await module.get(SessionUsageCoordinator).finalCapture('root')).toMatchObject({
          state: 'partial',
        });
        expect(inputOf((await analytics()).totals)).toBe(140);

        appendFileSync(child(), claude('a2', 10, 'a').slice(40));
        expect(await store(source)).toMatchObject({ state: 'complete', limitations: [] });
        await stop();
        const { totals, item } = await analytics();
        expect(item).toMatchObject({ captureState: 'complete', limitations: [] });
        expect(inputOf(totals)).toBe(150);
        expect(childRequests(item)).toBe(2);
        expect(totals).toEqual((await shown()).totals);
      });

      // File `first` holds its copy at the first capture; then it fails and file `later`
      // appears with its own copy.
      it.each(
        ends.flatMap((mode) =>
          (['a', 'b'] as const).flatMap((first) =>
            (['torn', 'removed'] as const).map((failure) => ({ mode, first, failure })),
          ),
        ),
      )(
        'moves only the later copy when file $first is $failure at the $mode',
        async ({ mode, first, failure }) => {
          const { source } = providers.claude();
          const later = first === 'a' ? 'b' : 'a';
          rmSync(child());
          writeFileSync(
            source.transcriptPath,
            claude('p1', 100) + anonymous('a1', 40) + anonymous('b1', 30),
          );
          writeFileSync(agentFile(first), requests[first]);
          await begin(source, 'launch');
          await store(source);
          expect(inputOf((await analytics()).totals)).toBe(170);

          if (failure === 'torn') appendFileSync(agentFile(first), unfinished(first + '2', first));
          else {
            rmSync(agentFile(first));
            await boot();
          }
          writeFileSync(agentFile(later), requests[later]);
          await end[mode]();
          await sealed(170, 2);
        },
      );

      it.each([
        { name: 'its later file grows', named: false, extra: claude('b2', 10, 'b'), input: 180 },
        { name: 'its copies are named', named: true, extra: '', input: 170 },
        { name: 'no later file appears', named: false, extra: null, input: 170 },
      ])('adds only new usage beside a torn file when $name', async ({ named, extra, input }) => {
        const { source } = providers.claude();
        const copy = (key: string, tokens: number, agent: string) =>
          named ? claude(key, tokens, agent) : anonymous(key, tokens);
        rmSync(child());
        writeFileSync(
          source.transcriptPath,
          claude('p1', 100) + copy('a1', 40, 'a') + copy('b1', 30, 'b'),
        );
        writeFileSync(agentFile('a'), requests.a);
        await begin(source, 'launch');
        await store(source);
        appendFileSync(agentFile('a'), unfinished('a2', 'a'));
        if (extra !== null) writeFileSync(agentFile('b'), requests.b + extra);
        await stop();
        await sealed(input, input === 180 ? 3 : 2);
      });

      it('keeps the credit of a rewritten file out of its inline copy', async () => {
        const { source } = providers.claude();
        await begin(source, 'launch');
        await store(source);
        expect(inputOf((await analytics()).totals)).toBe(140);

        writeFileSync(child(), claude('a9', 5, 'a'));
        await store(source);
        await stop();
        const { totals, item } = await analytics();
        expect(item).toMatchObject({ captureState: 'partial', limitations: ['source_rewritten'] });
        expect(inputOf(totals)).toBe(140);
        expect(childRequests(item)).toBe(1);
      });
    });

    // A rewritten file carries what it credited. Each request with an inline copy then occurs
    // once across that carried credit, the file's rows and the inline credit.
    describe('when a file with inline-copied requests is rewritten', () => {
      const end = {
        stop,
        drain: async () => {
          module.get(SessionRowStore).retireConfirmedLoss('root', T0);
          await module.get(SessionUsageDrainService).pass();
        },
      };
      const ends = Object.keys(end) as (keyof typeof end)[];
      const childRequests = (item: Parameters<typeof rowsOf>[0]) =>
        rowsOf(item).find((row) => row.model === CHILD)?.requestCount;
      async function rewritten(input: number, requests: number) {
        const { totals, item } = await analytics();
        expect(item).toMatchObject({ captureState: 'partial', limitations: ['source_rewritten'] });
        expect(inputOf(totals)).toBe(input);
        expect(childRequests(item)).toBe(requests);
      }

      it.each(
        ends.flatMap((mode) => [
          { mode, name: 'the same request', replay: claude('a1', 40, 'a'), input: 155, count: 3 },
          { mode, name: 'the request grown', replay: claude('a1', 45, 'a'), input: 160, count: 3 },
          {
            mode,
            name: 'a different request',
            replay: claude('a3', 40, 'a'),
            input: 195,
            count: 4,
          },
        ]),
      )(
        'counts $name once when it returns after a truncation ($mode)',
        async ({ mode, replay, input, count }) => {
          const { source } = providers.claude();
          writeFileSync(source.transcriptPath, claude('p1', 100) + claude('a1', 40, 'a'));
          writeFileSync(child(), claude('a0', 5, 'a') + claude('a1', 40, 'a'));
          await begin(source, 'launch');
          await store(source);
          expect(inputOf((await analytics()).totals)).toBe(145);

          writeFileSync(child(), claude('a0', 5, 'a'));
          await store(source);
          expect(inputOf((await analytics()).totals)).toBe(145);
          await boot();
          appendFileSync(child(), replay + claude('a2', 10, 'a'));
          expect(inputOf((await shown()).totals)).toBe(input);
          await end[mode]();
          await rewritten(input, count);
        },
      );

      it.each(ends)(
        'counts a request credited after a restore once when it returns (%s)',
        async (mode) => {
          const { source } = providers.claude();
          writeFileSync(source.transcriptPath, claude('p1', 100));
          writeFileSync(child(), claude('a0', 5, 'a'));
          await begin(source, 'restore');
          appendFileSync(source.transcriptPath, claude('a1', 40, 'a'));
          appendFileSync(child(), claude('a1', 40, 'a'));
          await store(source);
          expect(inputOf((await analytics()).totals)).toBe(40);

          writeFileSync(child(), claude('a0', 5, 'a'));
          await store(source);
          await boot();
          appendFileSync(child(), claude('a1', 40, 'a') + claude('a2', 10, 'a'));
          await end[mode]();
          await rewritten(50, 2);
        },
      );

      it.each(ends)(
        'keeps an inline credit that a rewrite puts in the file start (%s)',
        async (mode) => {
          const { source } = providers.claude();
          writeFileSync(source.transcriptPath, claude('p1', 100) + claude('a1', 40, 'a'));
          writeFileSync(child(), claude('a0', 60, 'a'));
          await begin(source, 'launch');
          await store(source);
          expect(inputOf((await analytics()).totals)).toBe(200);

          writeFileSync(child(), claude('a1', 40, 'a'));
          await store(source);
          await end[mode]();
          await rewritten(200, 2);
        },
      );

      it('keeps the credit of a rewritten file when its request returns', async () => {
        const { source } = providers.claude();
        await begin(source, 'launch');
        await store(source);
        writeFileSync(child(), claude('a9', 5, 'a'));
        await store(source);
        appendFileSync(child(), claude('a1', 40, 'a'));
        await store(source);
        await stop();
        await rewritten(140, 1);
      });
    });
  });

  describe('Codex gaps copied with the prefix', () => {
    const forkMeta = (id: string) =>
      jsonl({
        type: 'session_meta',
        payload: {
          id,
          forked_from_id: 'old',
          source: { subagent: { thread_spawn: { parent_thread_id: 'root' } } },
        },
      });

    it('keeps a restored run complete when only the parent of an inherited fork child grows', async () => {
      const { source } = codexFamily(forkMeta('kid') + codexCounter(900, 90), codexLink('kid'));
      await begin(source, 'restore');
      expect((await shown()).metrics.nativeChildren?.state).toBe('partial');
      await store(source);
      appendFileSync(source.transcriptPath, codexCounter(120, 5));
      expect(await store(source)).toMatchObject({ state: 'complete', limitations: [] });
      await stop();
      const { item } = await analytics();
      expect(item).toMatchObject({ captureState: 'complete', limitations: [] });
      expect(rowsOf(item)).toEqual([
        {
          model: 'gpt-5-codex',
          evidence: 'turn_context',
          input: 20,
          output: 2,
          requestCount: null,
        },
      ]);
    });

    it.each(['stop', 'record'] as const)(
      'marks a restored run partial for a new response without its record, then ends at the %s',
      async (end) => {
        const { source, kidPath } = codexFamily(
          codexMeta('kid', 'root') + codexRecord('kid', 'k1', 40),
          codexLink('kid'),
        );
        await begin(source, 'restore');
        await store(source);
        appendFileSync(kidPath, codexResponse('r2'));
        const gap = { state: 'partial', limitations: ['children_partial'] };
        expect(await store(source)).toMatchObject(gap);
        if (end === 'record') {
          appendFileSync(kidPath, codexRecord('kid', 'r2', 10));
          expect(await store(source)).toMatchObject({ state: 'complete', limitations: [] });
        }
        await stop();
        const { item } = await analytics();
        expect(item).toMatchObject(
          end === 'stop'
            ? { captureState: 'partial', limitations: ['children_partial'] }
            : { captureState: 'complete', limitations: [] },
        );
        expect(rowsOf(item)).toEqual(
          end === 'stop'
            ? []
            : [{ model: 'gpt-5', evidence: 'request', input: 10, output: 1, requestCount: 1 }],
        );
      },
    );

    it('keeps a fork with an unresolved ancestor link complete for parent growth', async () => {
      const { source } = codexFamily('', codexLink('ancestor'));
      const atOpen = await begin(source, 'fork');
      await store(source);
      appendFileSync(source.transcriptPath, codexCounter(120, 5));
      expect(await store(source)).toMatchObject({ state: 'complete', limitations: [] });
      expect((await analytics()).totals).toEqual(less((await shown()).totals, atOpen));

      appendFileSync(source.transcriptPath, codexLink('unknown'));
      expect(await store(source)).toMatchObject({
        state: 'partial',
        limitations: ['child_unlocated'],
      });
    });

    it('keeps a restored run complete while its partial fork child does not grow', async () => {
      const forkChild =
        jsonl({
          type: 'session_meta',
          payload: {
            id: 'kid',
            forked_from_id: 'old',
            source: { subagent: { thread_spawn: { parent_thread_id: 'root' } } },
          },
        }) +
        codexCounter(30, 1) +
        codexRecord('kid', 'k1', 10) +
        codexCounter(40, 2);
      const { source, kidPath } = codexFamily(forkChild, codexLink('kid'));
      const atOpen = await begin(source, 'restore');
      await store(source);
      appendFileSync(source.transcriptPath, codexCounter(120, 5));
      expect(await store(source)).toMatchObject({ state: 'complete', limitations: [] });
      expect((await analytics()).totals).toEqual(less((await shown()).totals, atOpen));

      appendFileSync(kidPath, codexRecord('kid', 'k2', 5) + codexCounter(45, 3));
      expect(await store(source)).toMatchObject({
        state: 'partial',
        limitations: ['children_partial'],
      });
      expect((await analytics()).totals).toEqual(less((await shown()).totals, atOpen));
    });
  });

  // A child that a restore could not read keeps its work, and the work of its subtree, out of
  // the run; a sibling created after the restore counts in full.
  describe('Codex children that a restore could not read', () => {
    const day = () => join(dir, '2026', '01', '02');
    const rollout = (id: string, parent: string, input: number, rest = '') =>
      codexMeta(id, parent) + codexRecord(id, id + '1', input) + codexCounter(input, 1) + rest;

    // Adoption sets its child boundaries at the first capture instead of at open.
    it.each(['restore', 'adopted'] as const)(
      'counts only the growth of a %s child behind an ambiguous name, and a new sibling in full',
      async (kind) => {
        const kid = rollout('kid', 'root', 40, codexLink('grand'));
        const { source, kidPath } = codexFamily(kid, codexLink('kid'));
        writeFileSync(join(day(), 'rollout-time-grand.jsonl'), rollout('grand', 'kid', 25));
        const twin = join(day(), 'rollout-twin-kid.jsonl');
        writeFileSync(twin, kid);
        if (kind === 'restore') await begin(source, kind);
        else {
          session(source);
          lifecycle().adoptRunning();
          await store(source);
        }
        const children = async () => (await analytics()).totals['gpt-5']?.input ?? 0;
        rmSync(twin);
        appendFileSync(source.transcriptPath, codexLink('sib'));
        writeFileSync(join(day(), 'rollout-time-sib.jsonl'), rollout('sib', 'root', 7));
        await store(source);
        expect(await children()).toBe(7);

        await boot();
        appendFileSync(kidPath, codexRecord('kid', 'k2', 10) + codexCounter(50, 2));
        await store(source);
        expect(await children()).toBe(17);
        expect((await analytics()).item.limitations).toContain('children_baseline_unknown');
      },
    );

    it('keeps an existing grandchild behind an unreadable child out of the run', async () => {
      const kid = rollout('kid', 'root', 40, codexLink('grand'));
      const { source, kidPath } = codexFamily(kid + 'bad\n', codexLink('kid'));
      const grand = join(day(), 'rollout-time-grand.jsonl');
      writeFileSync(grand, rollout('grand', 'kid', 25));
      await begin(source, 'restore');
      writeFileSync(kidPath, kid);
      await store(source);
      expect(inputOf((await analytics()).totals)).toBe(0);

      appendFileSync(grand, codexRecord('grand', 'g2', 10) + codexCounter(35, 2));
      expect(await store(source)).toMatchObject({
        state: 'partial',
        limitations: ['children_baseline_unknown'],
      });
      expect(inputOf((await analytics()).totals)).toBe(10);
    });
  });

  // A child-only write reaches Analytics only through the watcher's usage request, the
  // coordinator's throttle and its capture: the test never captures this run itself.
  it('stores child-only growth from the watcher through the throttled capture', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'performance'] });
    const { source } = providers.claude();
    const child = join(dir, 'root', 'subagents', 'agent-a.jsonl');
    writeFileSync(source.transcriptPath, claude('p1', 100));
    session(source);
    sqlite.transaction(() => lifecycle().open('root', 'launch', T0))();
    const watcher = new TranscriptWatcherService(
      cache,
      factory,
      { publish: jest.fn().mockResolvedValue('event') } as unknown as EventsService,
      undefined,
      undefined,
      undefined,
      undefined,
      module.get(SessionUsageCoordinator),
      module.get(NativeChildUsageReader),
    );
    const rows = module.get(SessionRowStore);
    const watched = new SessionReaderService(
      factory,
      validator,
      cache,
      { getSession: (id: string) => rows.getSession(id) } as unknown as SessionsService,
      watcher,
      pricing,
      undefined,
      undefined,
      module.get(NativeChildUsageReader),
    );
    const captures = jest.spyOn(capture(), 'captureRun');
    const view = async () => displayed((await watched.getTranscriptSummary('root')).metrics);
    // One poll round, then the capture it requested finishes before the clock moves again:
    // a capture still reading at a later tick passes its child read deadline and stores nothing.
    async function poll() {
      jest.advanceTimersByTime(3000);
      await activeRefreshOf(watcher, 'root');
      jest.advanceTimersByTime(200);
      await activeRefreshOf(watcher, 'root');
    }
    /** Lets I/O run until the run's revision passes `revision`, without moving the clock. */
    async function storedAfter(revision: number) {
      for (let i = 0; i < 200 && run().revision <= revision; i++)
        await new Promise((resolve) => setImmediate(resolve));
      expect(run().revision).toBeGreaterThan(revision);
    }
    try {
      await watcher.startWatching('root', source.transcriptPath, 'claude', 'root');
      const opened = run().revision;
      expect((await analytics()).totals).toEqual({});

      appendFileSync(child, claude('a2', 10, 'a'));
      await poll();
      await storedAfter(opened);
      expect(await view()).toEqual({
        [PARENT]: { input: 100, output: 2, cacheRead: 0, cacheWrite: 0 },
        [CHILD]: { input: 50, output: 4, cacheRead: 0, cacheWrite: 0 },
      });
      expect((await analytics()).totals).toEqual(await view());

      // A second change inside the 60 s window waits for the coordinator's trailing timer.
      const first = run().revision;
      appendFileSync(child, claude('a3', 5, 'a'));
      await poll();
      expect((await analytics()).totals[CHILD].input).toBe(50);
      jest.advanceTimersByTime(60_000);
      await storedAfter(first);
      expect((await analytics()).totals).toEqual(await view());
      expect((await analytics()).totals[CHILD].input).toBe(55);
      expect(captures).toHaveBeenCalledTimes(2);
      expect(captures).toHaveBeenCalledWith(run().id, expect.anything(), { openOnly: true });
    } finally {
      watcher.onModuleDestroy();
      jest.useRealTimers();
    }
  });

  // Each step appends one line, or changes one OpenCode row. A run captured only at the stop and
  // one captured after every step see the same final bytes, so they store the same rows.
  describe('child usage whatever the capture schedule', () => {
    type Steps = { source: UsageSource; steps: Array<() => void> };
    type Row = ReturnType<typeof rowsOf>[number];
    const agentPath = (agent: string) => join(dir, 'root', 'subagents', `agent-${agent}.jsonl`);
    const kidPath = () => join(dir, '2026', '01', '02', 'rollout-time-kid.jsonl');
    const append = (path: string, rows: string) =>
      rows.split(/(?<=\n)/).map((line) => () => appendFileSync(path, line));
    const kid =
      (start: string, appends: string, meta = codexMeta('kid', 'root')) =>
      (): Steps => {
        const { source, kidPath } = codexFamily(meta + start, codexLink('kid'));
        return { source, steps: append(kidPath, appends) };
      };
    const forkMeta = jsonl({
      type: 'session_meta',
      payload: {
        id: 'kid',
        forked_from_id: 'old',
        source: { subagent: { thread_spawn: { parent_thread_id: 'root' } } },
      },
    });
    const parentRow = {
      model: 'gpt-5-codex',
      evidence: 'turn_context',
      input: 100,
      output: 3,
      requestCount: null,
    };
    const opening = codexContext('gpt-5') + codexRecord('kid', 'k1', 40);
    const sequences: Array<{
      name: string;
      setup: () => Steps;
      expected?: { launch: Row[]; restore: Row[] };
    }> = [
      {
        name: 'Claude parent and child growth and a new agent',
        setup: () => {
          const { source } = providers.claude();
          return {
            source,
            steps: [
              ...append(source.transcriptPath, claude('p2', 20)),
              ...append(agentPath('a'), claude('a2', 10, 'a')),
              ...append(agentPath('b'), claude('b1', 7, 'b')),
            ],
          };
        },
      },
      {
        name: 'an anonymous inline Claude request that moves into its later file',
        setup: () => {
          const { source } = providers.claude();
          rmSync(agentPath('a'));
          writeFileSync(source.transcriptPath, claude('p1', 100) + anonymous('a1', 40));
          return {
            source,
            steps: append(agentPath('a'), claude('a1', 40, 'a') + claude('a2', 10, 'a')),
          };
        },
      },
      {
        name: 'an anonymous Claude copy that arrives before its file',
        setup: () => {
          const { source } = providers.claude();
          writeFileSync(source.transcriptPath, claude('p1', 100) + anonymous('a1', 40));
          return {
            source,
            steps: [
              ...append(source.transcriptPath, anonymous('b1', 30)),
              ...append(agentPath('b'), claude('b1', 30, 'b')),
              ...append(agentPath('a'), claude('a2', 10, 'a')),
            ],
          };
        },
      },
      ...(['a', 'b'] as const).map((first) => ({
        name: `two anonymous Claude copies whose file ${first} comes first`,
        setup: (): Steps => {
          const { source } = providers.claude();
          const lines = { a: claude('a1', 40, 'a'), b: claude('b1', 30, 'b') };
          const later = first === 'a' ? 'b' : 'a';
          rmSync(agentPath('a'));
          writeFileSync(
            source.transcriptPath,
            claude('p1', 100) + anonymous('a1', 40) + anonymous('b1', 30),
          );
          writeFileSync(agentPath(first), lines[first]);
          return { source, steps: append(agentPath(later), lines[later]) };
        },
      })),
      {
        name: 'OpenCode grandchild growth',
        setup: () => {
          const { source, grow } = providers.opencode();
          return { source, steps: [grow] };
        },
      },
      {
        name: 'Codex parent and child growth',
        setup: () => {
          const { source } = providers.codex();
          return {
            source,
            steps: [
              ...append(source.transcriptPath, codexCounter(120, 5)),
              ...append(kidPath(), codexRecord('kid', 'k2', 10) + codexCounter(50, 2)),
            ],
          };
        },
      },
      {
        name: 'a Codex counter without its record',
        setup: kid(opening + codexCounter(40, 1), codexContext('gpt-5') + codexCounter(50, 2)),
      },
      {
        name: 'a Codex record before its counter',
        setup: kid(
          opening + codexCounter(40, 1) + codexRecord('kid', 'k2', 10),
          codexCounter(50, 2),
        ),
      },
      {
        name: 'a Codex response before its record and counter',
        setup: kid(
          opening + codexCounter(40, 1),
          codexResponse('k2') + codexRecord('kid', 'k2', 10) + codexCounter(50, 2),
        ),
      },
      {
        name: 'a pending Codex record of another model',
        setup: kid(
          opening + codexCounter(40, 1) + codexRecord('kid', 'k2', 10, 'gpt-5-mini'),
          codexCounter(50, 2),
        ),
      },
      {
        name: 'a Codex turn context that differs from the first record',
        setup: kid(
          codexContext('gpt-5-codex') +
            codexRecord('kid', 'k1', 40) +
            codexCounter(40, 1) +
            codexRecord('kid', 'k2', 10, 'gpt-5-mini'),
          codexCounter(50, 2),
        ),
      },
      {
        name: 'a Codex counter that stops inside a record',
        setup: kid(
          opening + codexCounter(30, 1),
          codexRecord('kid', 'k2', 10) + codexCounter(50, 2),
        ),
      },
      {
        name: 'a Codex counter without a turn context that passes the records',
        setup: kid(codexRecord('kid', 'k1', 40), codexCounter(60, 2)),
      },
      // A provisional turn-context read must not fix the model or the request count.
      {
        name: 'a Codex response pending under another turn context model',
        setup: kid(
          codexContext('gpt-5.4') +
            codexRecord('kid', 'k1', 40) +
            codexCounter(40, 1) +
            codexResponse('k2'),
          codexRecord('kid', 'k2', 10) + codexCounter(50, 2),
        ),
        expected: {
          launch: [
            { model: 'gpt-5', evidence: 'request', input: 50, output: 2, requestCount: 2 },
            parentRow,
          ],
          restore: [{ model: 'gpt-5', evidence: 'request', input: 10, output: 1, requestCount: 1 }],
        },
      },
      {
        name: 'two Codex calls after the open, the first read under its turn context',
        setup: kid(
          codexContext('gpt-5.4'),
          codexRecord('kid', 'k1', 10, 'gpt-5-mini') +
            codexCounter(10, 1) +
            codexResponse('k2') +
            codexRecord('kid', 'k2', 12, 'gpt-5-mini') +
            codexCounter(22, 2),
        ),
        expected: {
          launch: [
            parentRow,
            { model: 'gpt-5-mini', evidence: 'request', input: 22, output: 2, requestCount: 2 },
          ],
          restore: [
            { model: 'gpt-5-mini', evidence: 'request', input: 22, output: 2, requestCount: 2 },
          ],
        },
      },
      // A counter that lags the records it follows must not move the credited position back.
      {
        name: 'a Codex counter that lags a record read before it',
        setup: kid(
          opening,
          codexCounter(30, 1) + codexRecord('kid', 'k2', 10) + codexCounter(50, 2),
        ),
        expected: {
          launch: [
            { model: 'gpt-5', evidence: 'request', input: 50, output: 2, requestCount: 2 },
            parentRow,
          ],
          restore: [{ model: 'gpt-5', evidence: 'request', input: 10, output: 1, requestCount: 1 }],
        },
      },
      {
        name: 'two Codex records read before their counters',
        setup: kid(
          opening + codexRecord('kid', 'k2', 10),
          codexCounter(40, 1) + codexCounter(50, 2),
        ),
        expected: {
          launch: [
            { model: 'gpt-5', evidence: 'request', input: 50, output: 2, requestCount: 2 },
            parentRow,
          ],
          restore: [],
        },
      },
      {
        name: 'a Codex response whose record arrives later',
        setup: kid(
          codexRecord('kid', 'k1', 40),
          codexResponse('r2') + codexRecord('kid', 'r2', 10),
        ),
      },
      {
        name: 'a Codex fork child that grows',
        setup: kid(
          codexCounter(30, 1) + codexRecord('kid', 'k1', 10) + codexCounter(40, 2),
          codexRecord('kid', 'k2', 5) + codexCounter(45, 3),
          forkMeta,
        ),
      },
      {
        name: 'a Codex parent beside an inherited fork child',
        setup: () => {
          const { source } = codexFamily(forkMeta + codexCounter(900, 90), codexLink('kid'));
          return { source, steps: append(source.transcriptPath, codexCounter(120, 5)) };
        },
      },
    ];

    /** A new database and folder: the next schedule starts from the same bytes. */
    async function afresh() {
      sqlite.exec('DELETE FROM usage_run_models; DELETE FROM usage_runs; DELETE FROM sessions');
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir);
      await boot();
    }

    /** Runs the sequence and captures after the open (point 0) and after each step in `points`. */
    async function stored(setup: () => Steps, kind: 'launch' | 'restore', points: number[]) {
      await afresh();
      const { source, steps } = setup();
      await begin(source, kind);
      for (const [i, step] of [() => {}, ...steps].entries()) {
        step();
        if (points.includes(i)) await store(source);
      }
      await stop();
      const { item } = await analytics();
      const models = [...item.models].sort((a, b) =>
        `${a.model}/${a.evidence}`.localeCompare(`${b.model}/${b.evidence}`),
      );
      return {
        steps: steps.length,
        state: item.captureState,
        limitations: item.limitations,
        models,
      };
    }

    it.each(
      sequences.flatMap((s) => (['launch', 'restore'] as const).map((kind) => ({ ...s, kind }))),
    )(
      'stores the same rows for a $kind run after $name, whenever it captured before the stop',
      async ({ setup, kind, expected }) => {
        const atStop = await stored(setup, kind, []);
        const points = [...Array(atStop.steps + 1).keys()];
        for (const schedule of [points, ...points.map((point) => [point])]) {
          expect({ schedule, ...(await stored(setup, kind, schedule)) }).toEqual({
            schedule,
            ...atStop,
          });
        }
        if (expected) expect(rowsOf(atStop)).toEqual(expected[kind]);
      },
    );
  });

  // Copilot has no sub-agents; its run rows come from the shutdown intervals of the file.
  describe('Copilot', () => {
    const event = (id: string, type: string, data: object) => jsonl({ id, type, data });
    const reply = (id: string, model: string, output: number) =>
      event(id, 'assistant.message', { model, outputTokens: output });
    const resume = (id: string) => event(id, 'session.resume', {});
    /** A usage record and its message. */
    const call = (id: string, model: string, input: number, output: number) =>
      event('rec-' + id, 'session.usage_record', {
        usage: {
          apiCallId: id,
          model,
          inputTokens: input,
          outputTokens: output,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      }) + event('msg-' + id, 'assistant.message', { apiCallId: id, model, outputTokens: output });
    /** Rows of [requests.count, input, output, cost]; the cost defaults to the count, null omits it. */
    const shutdown = (
      id: string,
      rows: Record<string, [number | undefined, number, number, (number | null)?]>,
    ) =>
      event(id, 'session.shutdown', {
        modelMetrics: Object.fromEntries(
          Object.entries(rows).map(([model, [n, input, output, cost = n]]) => [
            model,
            {
              requests: { count: n, cost: cost ?? undefined },
              usage: { inputTokens: input, outputTokens: output, cacheReadTokens: 0 },
            },
          ]),
        ),
      });
    const emptyStop = (id: string) => event(id, 'session.shutdown', { modelMetrics: {} });
    const copilot = () => {
      const file = join(dir, 'events.jsonl');
      const source: UsageSource = {
        providerName: 'copilot',
        providerSessionId: 'root',
        transcriptPath: file,
      };
      return { file, source };
    };
    const row = (input: number, output: number) => ({ input, output, cacheRead: 0, cacheWrite: 0 });

    it('counts a fresh run with an interrupted process the same in both views', async () => {
      const { file, source } = copilot();
      writeFileSync(
        file,
        reply('x', 'M', 20) + resume('r1') + reply('y', 'M', 7) + shutdown('s1', { M: [1, 50, 7] }),
      );
      session(source);
      sqlite.transaction(() => lifecycle().open('root', 'launch', T0))();
      await stop();
      const { totals, item } = await analytics();
      expect(item.captureState).toBe('partial');
      expect(totals).toEqual((await shown()).totals);
      expect(totals).toEqual({ M: row(50, 27) });
    });

    it('gives a restored run only the model it called after a cumulative shutdown', async () => {
      const { file, source } = copilot();
      writeFileSync(file, reply('a', 'M', 2) + shutdown('s1', { M: [1, 100, 2] }));
      session(source);
      const atOpen = (await shown()).metrics;
      const prefix = await capture().readBaseline(source);
      sqlite.transaction(() => lifecycle().open('root', 'restore', T0, { prefix }))();
      appendFileSync(
        file,
        resume('r1') + reply('n', 'N', 2) + shutdown('s2', { M: [1, 100, 2], N: [1, 25, 2] }),
      );
      await store(source);
      const now = (await shown()).metrics;
      const { totals, item } = await analytics();
      expect(item.models.map((m) => m.model)).toEqual(['N']);
      expect(totals).toEqual({
        N: row(now.inputTokens - atOpen.inputTokens, now.outputTokens - atOpen.outputTokens),
      });
    });

    async function restoreAndStop(prefix: string, added: string) {
      const { file, source } = copilot();
      writeFileSync(file, prefix);
      session(source);
      const baseline = await capture().readBaseline(source);
      sqlite.transaction(() => lifecycle().open('root', 'restore', T0, { prefix: baseline }))();
      appendFileSync(file, added);
      await stop();
      const { item } = await analytics();
      const models = item.models.map(({ model, input, output, requestCount, nativeAmount }) => ({
        model,
        input,
        output,
        requestCount,
        nativeAmount,
      }));
      return { item, models, metrics: (await shown()).metrics };
    }

    // The earlier work of a cumulative shutdown here lacks a measure: the reply's input, or the
    // shutdown's cost. The run keeps its own measured call; the amount it cannot split is NULL.
    describe('a cumulative shutdown whose earlier part is not fully known', () => {
      const prefixes = [
        ['an output-only reply closed without metrics', reply('a', 'M', 20) + emptyStop('s1')],
        [
          'a measured call closed without a cost',
          call('a', 'M', 100, 20) + shutdown('s1', { M: [1, 100, 20, null] }),
        ],
      ] as const;
      const own = { model: 'M', input: 25, output: 2, requestCount: 1, nativeAmount: null };
      const other = { model: 'N', input: 25, output: 2, requestCount: 1, nativeAmount: 1 };
      it.each([
        ...prefixes.map(([name, prefix]) => ({
          name: `${name}, then a call of the same model`,
          prefix,
          added: call('c', 'M', 25, 2) + shutdown('s2', { M: [2, 125, 22] }),
          rows: [own],
          state: 'partial',
          limitations: ['copilot_summary_empty'],
        })),
        ...prefixes.map(([name, prefix]) => ({
          name: `${name}, then a call of another model`,
          prefix,
          added: call('n', 'N', 25, 2) + shutdown('s2', { M: [1, 100, 20], N: [1, 25, 2] }),
          rows: [other],
          state: 'complete',
          limitations: [],
        })),
      ])('$name', async ({ prefix, added, rows, state, limitations }) => {
        const { item, models, metrics } = await restoreAndStop(prefix, resume('r1') + added);
        expect(models).toEqual(rows);
        expect(item).toMatchObject({ captureState: state, limitations });
        expect(metrics).toMatchObject({ inputTokens: 125, outputTokens: 22 });
      });

      it('gives a fresh run the whole cumulative total, as the session shows', async () => {
        const { file, source } = copilot();
        writeFileSync(
          file,
          prefixes[0][1] +
            resume('r1') +
            call('c', 'M', 25, 2) +
            shutdown('s2', { M: [2, 125, 22] }),
        );
        session(source);
        sqlite.transaction(() => lifecycle().open('root', 'launch', T0))();
        await stop();
        const { totals, item } = await analytics();
        expect(item).toMatchObject({ captureState: 'complete', limitations: [] });
        expect(item.models).toMatchObject([{ model: 'M', requestCount: 2, nativeAmount: 2 }]);
        expect(totals).toEqual((await shown()).totals);
        expect(totals).toEqual({ M: { input: 125, output: 22, cacheRead: 0, cacheWrite: 0 } });
      });
    });

    // A shutdown without `requests.count` after a resume covers only the new process.
    it('keeps a per-process shutdown after a resume whole for the restored run', async () => {
      const { item, models, metrics } = await restoreAndStop(
        reply('old', 'M', 90),
        resume('r1') + reply('fresh', 'M', 10) + shutdown('s1', { M: [undefined, 9, 10, 0.33] }),
      );
      expect(models).toEqual([
        { model: 'M', input: 9, output: 10, requestCount: null, nativeAmount: 0.33 },
      ]);
      expect(item).toMatchObject({ captureState: 'complete', limitations: [] });
      expect(metrics).toMatchObject({ inputTokens: 9, outputTokens: 100 });
    });

    // The copied shutdown has no `requests.count`; its own events give the earlier request count,
    // so the cumulative shutdown separates the restored run's call from the copied one.
    describe('a cumulative shutdown after a copied shutdown without a request count', () => {
      const stopM = (id: string, metric: object) =>
        event(id, 'session.shutdown', { modelMetrics: { M: metric } });
      const noCache = { cacheReadTokens: 0, cacheWriteTokens: 0 };
      const cumulative = (input: number, output: number, cost: number) =>
        stopM('s2', {
          requests: { count: 2, cost },
          usage: { inputTokens: input, outputTokens: output, ...noCache },
        });
      const own = { model: 'M', ...row(25, 2), requestCount: 1 };

      it.each([
        {
          name: 'keeps the new call and its share of the cost after a no-count 9/10',
          prefix:
            reply('a', 'M', 10) +
            stopM('s1', { requests: { cost: 0.33 }, usage: { inputTokens: 9, outputTokens: 10 } }),
          s2: cumulative(34, 12, 0.66),
          rows: [{ ...own, nativeAmount: 0.33 }],
          state: 'complete',
          limitations: [],
          session: { inputTokens: 34, outputTokens: 12 },
        },
        {
          name: 'keeps the measured input after an output-only shutdown',
          prefix: reply('a', 'M', 20) + stopM('s1', { usage: { outputTokens: 20 } }),
          s2: cumulative(125, 22, 2),
          rows: [{ ...own, nativeAmount: null }],
          state: 'partial',
          limitations: ['copilot_summary_empty'],
          session: { inputTokens: 125, outputTokens: 22 },
        },
        {
          name: 'keeps the request count after full tokens of a measured call',
          prefix:
            call('a', 'M', 100, 20) +
            stopM('s1', {
              requests: { cost: 1 },
              usage: { inputTokens: 100, outputTokens: 20, ...noCache },
            }),
          s2: cumulative(125, 22, 2),
          rows: [{ ...own, nativeAmount: 1 }],
          state: 'complete',
          limitations: [],
          session: { inputTokens: 125, outputTokens: 22 },
        },
      ])('$name', async ({ prefix, s2, rows, state, limitations, session }) => {
        const { item, metrics } = await restoreAndStop(
          prefix,
          resume('r1') + call('c', 'M', 25, 2) + s2,
        );
        expect(
          item.models.map(
            ({ model, input, output, cacheRead, cacheWrite, requestCount, nativeAmount }) => ({
              model,
              input,
              output,
              cacheRead,
              cacheWrite,
              requestCount,
              nativeAmount,
            }),
          ),
        ).toEqual(rows);
        expect(item).toMatchObject({ captureState: state, limitations });
        expect(metrics).toMatchObject(session);
      });
    });
  });
});
