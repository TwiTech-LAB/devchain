import { SessionUsageCoordinator } from './session-usage-coordinator';
import { Test, type TestingModule } from '@nestjs/testing';
import Database from 'better-sqlite3';
import {
  appendFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTestDatabase } from '../../common/test/test-database.helper';
import { parseCodexJsonl } from '../session-reader/parsers/codex-jsonl.parser';
import { DB_CONNECTION } from '../storage/db/db.provider';
import { TransactionRunner } from '../storage/db/transaction-runner';
import { SessionUsageStore, type OpenUsageRun } from '../storage/sessions/session-usage.store';
import { TranscriptPathValidator } from '../session-reader/services/transcript-path-validator.service';
import { createAntigravityFixtureDb } from '../session-reader/__fixtures__/antigravity-fixture-db';
import { createOpencodeV2FixtureDb } from '../session-reader/__fixtures__/opencode-v2-fixture-db';
import { SessionUsageModule } from './session-usage.module';
import { SessionUsageCaptureService } from './session-usage-capture.service';
import {
  UsageExtractorRegistry,
  usageSourceKey,
  type UsageSource,
} from './usage-extractor.registry';

const claude = (input: number) =>
  JSON.stringify({
    type: 'assistant',
    message: { id: 'm', model: 'B', usage: { input_tokens: input } },
  });
const shutdown = (id: string, output: number) =>
  JSON.stringify({
    id,
    type: 'session.shutdown',
    data: {
      modelMetrics: {
        B: { requests: { cost: 0.33 }, usage: { inputTokens: 9, outputTokens: output } },
      },
    },
  });
const emptyStop = (id: string) => JSON.stringify({ id, type: 'session.shutdown', data: {} });
const resume = (id: string) => JSON.stringify({ id, type: 'session.resume', data: {} });
const tail = (id: string, output: number) =>
  JSON.stringify({ id, type: 'assistant.message', data: { model: 'B', outputTokens: output } });
const step = (prompt: number, timestamp?: string) => ({
  source: 'agent',
  timestamp,
  model_name: 'B',
  metrics: { prompt_tokens: prompt },
});

// Provider files and real SQLite exercise both the extraction boundary and revision-guarded writes.
describe('SessionUsageCaptureService', () => {
  let dir: string;
  let database: ReturnType<typeof createTestDatabase>;
  let module: TestingModule;
  let service: SessionUsageCaptureService;
  let store: SessionUsageStore;
  let tx: TransactionRunner;
  let path: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'usage-'));
    path = join(dir, 'session.jsonl');
    const roots = Object.fromEntries(
      ['claude', 'codex', 'opencode', 'agy', 'copilot', 'devin'].map((name) => [name, [dir]]),
    );
    database = createTestDatabase();
    database.sqlite.exec(
      "INSERT INTO projects(id,name,root_path,created_at,updated_at) VALUES ('p','example','/test','0','0')",
    );
    module = await Test.createTestingModule({ imports: [SessionUsageModule] })
      .overrideProvider(DB_CONNECTION)
      .useValue(database.db)
      .overrideProvider(TranscriptPathValidator)
      .useValue(new TranscriptPathValidator(roots))
      .compile();
    service = module.get(SessionUsageCaptureService);
    store = module.get(SessionUsageStore);
    tx = module.get(TransactionRunner);
  });
  afterEach(async () => {
    await module.close();
    database.sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function open(
    providerName: string,
    options: Partial<OpenUsageRun> = {},
    providerSessionId?: string,
  ) {
    const source: UsageSource = { providerName, transcriptPath: path, providerSessionId };
    const run = tx.runImmediate(() =>
      store.openRunSync({
        projectId: 'p',
        sessionId: 's',
        kind: 'launch',
        providerName,
        sourceKey: usageSourceKey(source),
        startedAt: new Date().toISOString(),
        ...options,
      }),
    );
    return {
      id: run.id,
      source,
      capture: () => service.captureRun(run.id, source, { busyTimeoutMs: 1 }),
      rows: () => store.modelRowsSync([run.id]),
      current: () => store.getRunSync(run.id),
    };
  }

  describe('watcher capture scheduling', () => {
    beforeEach(() => {
      jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it('stores the last quiet change exactly at the end of one window', async () => {
      const coordinator = module.get(SessionUsageCoordinator);
      const captures = jest.spyOn(service, 'captureRun');
      const run = open('claude');
      writeFileSync(path, claude(100));
      coordinator.changed('s', run.source);
      await captures.mock.results[0].value;
      jest.advanceTimersByTime(10_000);
      writeFileSync(path, claude(140));
      coordinator.changed('s', run.source);
      coordinator.changed('s', run.source);
      jest.advanceTimersByTime(49_999);
      expect(run.rows()).toMatchObject([{ input: 100 }]);
      expect(jest.getTimerCount()).toBe(1);
      jest.advanceTimersByTime(1);
      await captures.mock.results[1].value;
      expect(run.rows()).toMatchObject([{ input: 140 }]);
      expect(run.current()?.revision).toBe(3);
      expect(jest.getTimerCount()).toBe(0);
    });

    it.each(['close', 'destroy'])('cancels the pending timer on %s', async (operation) => {
      const coordinator = module.get(SessionUsageCoordinator);
      const captures = jest.spyOn(service, 'captureRun');
      const run = open('claude');
      writeFileSync(path, claude(10));
      coordinator.changed('s', run.source);
      await captures.mock.results[0].value;
      coordinator.changed('s', run.source);
      expect(jest.getTimerCount()).toBe(1);
      if (operation === 'close')
        tx.runImmediate(() => store.closeRunSync(run.id, { endReason: 'stop' }));
      else coordinator.onModuleDestroy();
      await Promise.resolve();
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(60_000);
      expect(run.rows()).toMatchObject([{ input: 10 }]);
      expect(captures).toHaveBeenCalledTimes(1);
    });

    it('captures every Devin export within the same window', async () => {
      const coordinator = module.get(SessionUsageCoordinator);
      const captures = jest.spyOn(service, 'captureRun');
      const run = open('devin');
      for (const [i, steps] of [[step(10)], [step(10), step(20)]].entries()) {
        writeFileSync(path, JSON.stringify({ steps }));
        coordinator.changed('s', run.source);
        await captures.mock.results[i].value;
      }
      expect(run.rows()).toMatchObject([{ input: 30 }]);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('does not let a trailing capture queued before close act as the pending drain', async () => {
      const coordinator = module.get(SessionUsageCoordinator);
      const captures = jest.spyOn(service, 'captureRun');
      const run = open('claude');
      writeFileSync(path, claude(10));
      coordinator.changed('s', run.source);
      await captures.mock.results[0].value;
      writeFileSync(path, claude(30));
      coordinator.changed('s', run.source);
      jest.advanceTimersByTime(60_000);
      tx.runImmediate(() => store.closeRunSync(run.id, { endReason: 'stop' }));
      await expect(captures.mock.results[1].value).resolves.toEqual({ status: 'stale' });
      expect(run.current()?.captureState).toBe('final_pending');
      expect(run.rows()).toMatchObject([{ input: 10 }]);
    });
  });

  it('serializes three concurrent captures and replaces identical usage on each accepted write', async () => {
    writeFileSync(path, claude(100));
    const run = open('claude');
    const results = await Promise.all([run.capture(), run.capture(), run.capture()]);
    expect(results.map((r) => r.status)).toEqual(['stored', 'stored', 'stored']);
    expect(run.current()?.revision).toBe(4);
    expect(run.rows()).toMatchObject([{ model: 'B', input: 100, output: null, requestCount: 1 }]);
  });

  it('leaves every field and row intact after a failed read then counts the retry once', async () => {
    const run = open('claude');
    writeFileSync(path, claude(100));
    await run.capture();
    const before = run.current();
    const rows = run.rows();
    writeFileSync(path, '{');
    expect(await run.capture()).toEqual({ status: 'failed' });
    expect(run.current()).toEqual(before);
    expect(run.rows()).toEqual(rows);
    writeFileSync(path, claude(100));
    await run.capture();
    expect(run.rows()).toMatchObject([{ input: 100 }]);
  });

  it('accepts a repeated valid empty read and still refuses an empty read after measured usage', async () => {
    const empty = JSON.stringify({ steps: [] });
    writeFileSync(path, empty);
    const run = open('devin');
    expect((await run.capture()).status).toBe('stored');
    expect((await run.capture()).status).toBe('stored');
    expect(run.rows()).toEqual([]);
    expect(run.current()?.limitations ?? []).toEqual([]);

    writeFileSync(path, JSON.stringify({ steps: [step(100)] }));
    expect((await run.capture()).status).toBe('stored');
    const rows = run.rows();
    writeFileSync(path, empty);
    expect(await run.capture()).toEqual({ status: 'failed' });
    expect(await service.captureRun(run.id, run.source, { lastChance: true })).toEqual({
      status: 'failed',
    });
    expect(run.rows()).toEqual(rows);
  });

  it('uses the fork destination prefix, independent of later parent growth', async () => {
    const parent = join(dir, 'parent.jsonl');
    writeFileSync(parent, claude(80));
    writeFileSync(path, claude(80));
    const prefix = await service.readBaseline({ providerName: 'claude', transcriptPath: path });
    writeFileSync(parent, claude(900));
    const run = open('claude', {
      kind: 'fork',
      baseline: prefix.baseline,
      checkpoint: prefix.checkpoint,
    });
    writeFileSync(path, claude(120));
    await run.capture();
    expect(run.rows()).toMatchObject([{ model: 'B', input: 40 }]);
  });

  it('uses the first good read for an unknown baseline', async () => {
    const prefix = await service.readBaseline({ providerName: 'claude', transcriptPath: path });
    expect(prefix).toEqual({
      ok: false,
      baseline: null,
      checkpoint: null,
      limitations: ['baseline_unknown'],
    });
    const run = open('claude', { limitations: prefix.limitations });
    writeFileSync(path, claude(80));
    await run.capture();
    expect(run.rows()).toEqual([]);
    writeFileSync(path, claude(120));
    await run.capture();
    expect(run.rows()).toMatchObject([{ input: 40 }]);
  });

  it('carries the last good total across a rewrite and adds only new growth', async () => {
    const run = open('claude');
    for (const [input, expected] of [
      [300, 300],
      [5, 300],
      [20, 315],
      [20, 315],
    ]) {
      writeFileSync(path, claude(input));
      await run.capture();
      expect(run.rows()).toMatchObject([{ input: expected }]);
    }
    expect(run.current()).toMatchObject({
      limitations: ['source_rewritten'],
      baseline: [{ input: 5 }],
      carried: [{ input: 300 }],
    });
  });

  it('rejects a changed revision between the real file read and the write without retrying', async () => {
    const run = open('claude');
    writeFileSync(path, claude(20));
    const registry = module.get(UsageExtractorRegistry);
    const read = registry.read.bind(registry);
    jest.spyOn(registry, 'read').mockImplementationOnce(async (source) => {
      expect(database.sqlite.inTransaction).toBe(false);
      const result = await read(source);
      tx.runImmediate(() => store.closeRunSync(run.id, { endReason: 'stop' }));
      return result;
    });
    expect(await run.capture()).toEqual({ status: 'stale' });
    expect(run.current()).toMatchObject({
      revision: 2,
      captureState: 'final_pending',
      lastGood: null,
    });
    expect(run.rows()).toEqual([]);
    await run.capture();
    expect(run.current()).toMatchObject({ revision: 3, captureState: 'complete' });
  });

  it('refuses another source and validates the bound path before reading', async () => {
    const run = open('claude');
    expect(
      await service.captureRun(run.id, { ...run.source, transcriptPath: join(dir, 'other') }),
    ).toEqual({ status: 'stale' });
    expect(
      (await service.readBaseline({ providerName: 'claude', transcriptPath: __filename })).ok,
    ).toBe(false);
    expect(run.current()?.revision).toBe(1);
  });

  it('keeps Codex child requests outside the parent counter position', async () => {
    const lines = (...rows: object[]) => rows.map((row) => JSON.stringify(row) + '\n').join('');
    const parent = (input: number) =>
      lines(
        { type: 'turn_context', payload: { model: 'P' } },
        {
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: { total_token_usage: { input_tokens: input, output_tokens: 1 } },
          },
        },
      );
    writeFileSync(path, lines({ type: 'session_meta', payload: { id: 'root' } }) + parent(100));
    const prefix = await service.readBaseline({ providerName: 'codex', transcriptPath: path });
    const run = open('codex', {
      kind: 'restore',
      baseline: prefix.baseline,
      checkpoint: prefix.checkpoint,
    });
    appendFileSync(
      path,
      lines({
        type: 'event_msg',
        payload: { type: 'item_completed', item: { agent_thread_id: 'child' } },
      }) + parent(120),
    );
    writeFileSync(
      join(dir, 'rollout-time-child.jsonl'),
      lines(
        {
          type: 'session_meta',
          payload: {
            id: 'child',
            source: { subagent: { thread_spawn: { parent_thread_id: 'root' } } },
          },
        },
        {
          type: 'token_usage_record',
          payload: {
            thread_id: 'child',
            response_id: 'r',
            model: 'C',
            usage: { input_tokens: 40, output_tokens: 1 },
          },
        },
      ),
    );
    await run.capture();
    expect(run.current()?.baseline).toMatchObject({ input: 100 });
    expect(run.rows()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ model: 'P', input: 20 }),
        expect.objectContaining({ model: 'C', input: 40 }),
      ]),
    );
  });

  it('stores only the OpenCode root and its descendants', async () => {
    const sessions = [
      ['root', null, 100],
      ['first', 'root', 40],
      ['second', 'root', 10],
      ['grand', 'first', 25],
      ['other', null, 900],
    ] as const;
    createOpencodeV2FixtureDb(path, {
      projects: [{ id: 'p', worktree: '/test' }],
      sessions: sessions.map(([id, parentId, input]) => ({
        id,
        parentId,
        directory: '/test',
        projectId: 'p',
        timeCreated: 1,
        messages: [
          {
            id: 'm' + id,
            type: 'assistant',
            seq: 1,
            timeCreated: 1,
            data: { model: { id: 'M' }, tokens: { input } },
          },
        ],
      })),
    });
    const run = open('opencode', {}, 'root');
    await run.capture();
    expect(run.rows()).toMatchObject([{ input: 175, model: 'M' }]);
  });

  function child(agentId: string, input: number, id = agentId) {
    const folder = join(dir, 'session', 'subagents');
    mkdirSync(folder, { recursive: true });
    const file = join(folder, 'agent-' + agentId + '.jsonl');
    const line =
      JSON.stringify({
        type: 'assistant',
        sessionId: 'session',
        agentId,
        requestId: id,
        isSidechain: true,
        message: { id, model: 'C', usage: { input_tokens: input } },
      }) + '\n';
    writeFileSync(file, line);
    return { file, line };
  }

  it('merges inline and file usage per agent and retries a torn child without a write', async () => {
    const run = open('claude');
    expect(run.current()?.checkpoint).toEqual({ v: 2, children: {} });
    const inline = child('private', 5, 'extra').line;
    const { file, line } = child('private', 35);
    writeFileSync(path, claude(100) + '\n' + line + inline);
    appendFileSync(file, '{"type":');
    expect(await run.capture()).toEqual({ status: 'failed' });
    expect(run.current()?.revision).toBe(1);
    appendFileSync(file, '"user"}\n');
    expect(await run.capture()).toMatchObject({ state: 'complete' });
    expect(run.rows()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ model: 'B', input: 100 }),
        expect.objectContaining({ model: 'C', input: 40, requestCount: 2 }),
      ]),
    );
    expect(JSON.stringify(run.current()?.checkpoint)).not.toMatch(/private|costUsd/);
    child('private', 4);
    writeFileSync(path, claude(200) + '\n' + inline);
    expect(await run.capture()).toMatchObject({ limitations: ['source_rewritten'] });
    // The carried credit accounts for request `private` through 35, so its return at 14 adds
    // nothing: the same request is never counted twice.
    child('private', 14);
    expect(await run.capture()).toMatchObject({ limitations: ['source_rewritten'] });
    expect(run.rows().find((r) => r.model === 'C')?.input).toBe(40);
  });

  it('keeps one constant-size part for a child file however many requests it holds', async () => {
    const run = open('claude');
    writeFileSync(path, claude(100));
    const { file } = child('long', 1, 'r0');
    const part = () => JSON.stringify(run.current()?.checkpoint).length;
    const request = (i: number) =>
      JSON.stringify({
        type: 'assistant',
        sessionId: 'session',
        agentId: 'long',
        requestId: 'r' + i,
        message: { id: 'r' + i, model: 'C', usage: { input_tokens: 1 } },
      }) + '\n';
    appendFileSync(file, request(1));
    await run.capture();
    const small = part();
    appendFileSync(file, Array.from({ length: 498 }, (_, i) => request(i + 2)).join(''));
    await run.capture();
    expect(run.rows()).toEqual(
      expect.arrayContaining([expect.objectContaining({ model: 'C', requestCount: 500 })]),
    );
    // Only the digits of the counts grow.
    expect(part() - small).toBeLessThan(16);
  });

  // Each inherited response without an own record is gap evidence that the prefix holds.
  it('keeps one constant-size part for a restored Codex fork child however many responses it inherits', async () => {
    const lines = (...rows: object[]) => rows.map((row) => JSON.stringify(row) + '\n').join('');
    const counter = (n: number) => ({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: { input_tokens: n, output_tokens: n } },
      },
    });
    const record = (thread: string, id: string) => ({
      type: 'token_usage_record',
      payload: {
        thread_id: thread,
        response_id: id,
        model: 'C',
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
    const kid = join(dir, 'rollout-time-child.jsonl');
    async function part(inherited: number) {
      writeFileSync(
        path,
        lines(
          { type: 'session_meta', payload: { id: 'root' } },
          { type: 'turn_context', payload: { model: 'P' } },
          counter(100),
          {
            type: 'event_msg',
            payload: { type: 'item_completed', item: { agent_thread_id: 'child' } },
          },
        ),
      );
      const ancestor = Array.from({ length: inherited }, (_, i) => [
        {
          type: 'response_item',
          payload: { type: 'message', role: 'assistant', response_id: 'r' + i },
        },
        record('old', 'r' + i),
      ]).flat();
      writeFileSync(
        kid,
        lines(
          {
            type: 'session_meta',
            payload: {
              id: 'child',
              forked_from_id: 'old',
              source: { subagent: { thread_spawn: { parent_thread_id: 'root' } } },
            },
          },
          ...ancestor,
          counter(inherited),
          record('child', 'own'),
        ),
      );
      const prefix = await service.readBaseline({ providerName: 'codex', transcriptPath: path });
      const run = open('codex', {
        kind: 'restore',
        baseline: prefix.baseline,
        checkpoint: prefix.checkpoint,
      });
      appendFileSync(kid, lines(record('child', 'next')));
      expect(await run.capture()).toMatchObject({ status: 'stored' });
      expect(run.rows()).toEqual([
        expect.objectContaining({ model: 'C', input: 1, requestCount: 1 }),
      ]);
      return JSON.stringify(run.current()?.checkpoint).length;
    }
    const small = await part(2);
    // Only the digits of the line ordinal grow.
    expect((await part(500)) - small).toBeLessThan(16);
  });

  it.each(['restore', 'fork'] as const)(
    'baselines existing children at %s without copying gaps',
    async (kind) => {
      writeFileSync(path, claude(100));
      child('old', 40);
      const copied = child('copied', 60);
      appendFileSync(path, '\n' + copied.line);
      writeFileSync(child('broken', 20).file, 'bad\n');
      const prefix = await service.readBaseline({ providerName: 'claude', transcriptPath: path });
      expect(prefix.limitations).toEqual([]);
      const run = open('claude', {
        kind,
        baseline: prefix.baseline,
        checkpoint: prefix.checkpoint,
      });
      rmSync(copied.file);
      writeFileSync(path, claude(100));
      child('old', 50);
      child('new', 15);
      child('broken', 20);
      // The first good read of the child the open could not read is its boundary.
      expect(await run.capture()).toMatchObject({
        state: 'partial',
        limitations: ['children_baseline_unknown'],
      });
      expect(run.rows()).toMatchObject([{ model: 'C', input: 25 }]);
    },
  );

  it('keeps parent growth and defers unknown children when discovery times out at open', async () => {
    writeFileSync(path, claude(100));
    child('old', 40);
    const prefix = await service.readBaseline(
      { providerName: 'claude', transcriptPath: path },
      { deadline: Date.now() - 1 },
    );
    expect(prefix.limitations).toEqual(['children_baseline_unknown']);
    const run = open('claude', {
      kind: 'restore',
      baseline: prefix.baseline,
      checkpoint: prefix.checkpoint,
      limitations: prefix.limitations,
    });
    writeFileSync(path, claude(120));
    await run.capture();
    expect(run.rows()).toMatchObject([{ model: 'B', input: 20 }]);
    child('old', 50);
    await run.capture();
    expect(run.rows().find((row) => row.model === 'C')?.input).toBe(10);
  });

  it('keeps the credit of a v1 child part and adds only its later growth', async () => {
    const credited = {
      model: 'C',
      evidence: 'request',
      input: 40,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      requestCount: 1,
      firstSeenAt: null,
      lastSeenAt: null,
      recordedCostUsd: null,
      nativeAmount: null,
      nativeUnit: null,
    };
    const key = createHash('sha256').update('a').digest('hex');
    const run = open('claude', {
      checkpoint: { v: 1, children: { [key]: { lastGood: [credited] } } },
    });
    writeFileSync(path, claude(100));
    child('a', 40);
    expect(await run.capture()).toMatchObject({ limitations: ['children_baseline_unknown'] });
    expect(run.rows().find((r) => r.model === 'C')).toMatchObject({ input: 40, requestCount: 1 });
    child('a', 50);
    await run.capture();
    expect(run.rows().find((r) => r.model === 'C')?.input).toBe(50);
  });

  it.each(['launch', 'restore'] as const)('upgrades a null %s checkpoint once', async (kind) => {
    const run = open('claude', { kind });
    database.sqlite.prepare('UPDATE usage_runs SET checkpoint_json=NULL WHERE id=?').run(run.id);
    writeFileSync(path, claude(100));
    child('a', 40);
    await run.capture();
    child('a', 50);
    await run.capture();
    expect(run.current()?.limitations).toEqual(
      kind === 'launch' ? [] : ['children_baseline_unknown'],
    );
    expect(run.rows().find((r) => r.model === 'C')?.input).toBe(kind === 'launch' ? 50 : 10);
  });

  it.each([
    { kind: 'shutdown', prefix: shutdown('old', 90) },
    { kind: 'tail', prefix: tail('old', 90) },
  ])(
    'excludes the copied Copilot $kind and replaces the new tail at shutdown',
    async ({ prefix }) => {
      writeFileSync(path, prefix);
      const source = { providerName: 'copilot', transcriptPath: path };
      const baseline = await service.readBaseline(source);
      const run = open('copilot', {
        kind: 'restore',
        baseline: baseline.baseline,
        checkpoint: baseline.checkpoint,
      });
      const partial = [prefix, tail('fresh', 12)].join('\n');
      writeFileSync(path, partial);
      expect(await run.capture()).toMatchObject({
        state: 'partial',
        limitations: ['copilot_no_shutdown'],
      });
      expect(run.rows()).toMatchObject([{ evidence: 'request', input: null, output: 12 }]);
      writeFileSync(path, partial + '\n' + shutdown('end', 10));
      expect(await run.capture()).toMatchObject({ state: 'complete', limitations: [] });
      expect(run.rows()).toMatchObject([
        { evidence: 'run_summary', input: 9, output: 10, nativeAmount: 0.33 },
      ]);
      expect(run.current()?.carried).toEqual([]);
    },
  );

  // A shutdown that can also count the copied message keeps only what can be taken out of it:
  // the copied output, not its input or the amount.
  it('takes the copied Copilot output out of a shutdown that can include it', async () => {
    writeFileSync(path, tail('old', 90));
    const baseline = await service.readBaseline({ providerName: 'copilot', transcriptPath: path });
    const run = open('copilot', {
      kind: 'restore',
      baseline: baseline.baseline,
      checkpoint: baseline.checkpoint,
    });
    writeFileSync(path, [tail('old', 90), tail('fresh', 12), shutdown('end', 102)].join('\n'));
    expect(await run.capture()).toMatchObject({
      state: 'partial',
      limitations: ['copilot_summary_empty'],
    });
    expect(run.rows()).toMatchObject([
      { evidence: 'run_summary', input: null, output: 12, nativeAmount: null },
    ]);
  });

  describe('Copilot shutdown without model metrics', () => {
    const compact = (rows: { evidence: string; input: number | null; output: number | null }[]) =>
      rows
        .map(({ evidence, input, output }) => ({ evidence, input, output }))
        .sort((a, b) => a.evidence.localeCompare(b.evidence));

    it('keeps the sealed output once and counts the resumed run from its shutdown', async () => {
      const run = open('copilot');
      const steps: [string, string[], object[]][] = [
        [
          tail('a', 12),
          ['copilot_no_shutdown'],
          [{ evidence: 'request', input: null, output: 12 }],
        ],
        [
          emptyStop('s1'),
          ['copilot_summary_empty'],
          [{ evidence: 'request', input: null, output: 12 }],
        ],
        [
          [resume('r1'), tail('b', 5)].join('\n'),
          ['copilot_no_shutdown', 'copilot_summary_empty'],
          [{ evidence: 'request', input: null, output: 17 }],
        ],
        [
          shutdown('s2', 10),
          ['copilot_summary_empty'],
          [
            { evidence: 'request', input: null, output: 12 },
            { evidence: 'run_summary', input: 9, output: 10 },
          ],
        ],
      ];
      for (const [line, limitations, rows] of steps) {
        appendFileSync(path, line + '\n');
        const result = await run.capture();
        expect(result).toMatchObject({ status: 'stored', state: 'partial' });
        expect(result.status === 'stored' && [...result.limitations].sort()).toEqual(limitations);
        expect(compact(run.rows())).toEqual(rows);
      }
    });

    it('does not count copied output that an empty shutdown seals after a restore', async () => {
      writeFileSync(path, tail('old', 90) + '\n');
      const baseline = await service.readBaseline({
        providerName: 'copilot',
        transcriptPath: path,
      });
      const run = open('copilot', {
        kind: 'restore',
        baseline: baseline.baseline,
        checkpoint: baseline.checkpoint,
      });
      appendFileSync(path, [tail('fresh', 12), emptyStop('s1')].join('\n') + '\n');
      expect(await run.capture()).toMatchObject({
        state: 'partial',
        limitations: ['copilot_summary_empty'],
      });
      expect(compact(run.rows())).toEqual([{ evidence: 'request', input: null, output: 12 }]);
    });

    describe('after a stored shutdown baseline, a started run closed before its first reply', () => {
      const turnStart = (id: string) =>
        JSON.stringify({ id, type: 'assistant.turn_start', data: {} });
      const emptyMetricsStop = (id: string) =>
        JSON.stringify({ id, type: 'session.shutdown', data: { modelMetrics: {} } });

      async function restoreAfterShutdown() {
        writeFileSync(path, shutdown('s0', 40) + '\n');
        const baseline = await service.readBaseline({
          providerName: 'copilot',
          transcriptPath: path,
        });
        return open('copilot', {
          kind: 'restore',
          baseline: baseline.baseline,
          checkpoint: baseline.checkpoint,
        });
      }

      it.each([
        ['empty', emptyMetricsStop('s1')],
        ['absent', emptyStop('s1')],
      ])(
        'is partial with copilot_summary_empty and no ongoing code (%s metrics)',
        async (_kind, stop) => {
          const run = await restoreAfterShutdown();
          appendFileSync(path, [resume('r1'), turnStart('t1'), stop].join('\n') + '\n');
          expect(await run.capture()).toMatchObject({
            status: 'stored',
            state: 'partial',
            limitations: ['copilot_summary_empty'],
          });
          expect(run.rows()).toEqual([]);
        },
      );

      it('adds no gap for an opening copied with the baseline', async () => {
        writeFileSync(path, [shutdown('s0', 40), resume('r0'), turnStart('t0')].join('\n') + '\n');
        const baseline = await service.readBaseline({
          providerName: 'copilot',
          transcriptPath: path,
        });
        const run = open('copilot', {
          kind: 'fork',
          baseline: baseline.baseline,
          checkpoint: baseline.checkpoint,
        });
        appendFileSync(path, emptyStop('s1') + '\n');
        expect(await run.capture()).toMatchObject({ state: 'complete', limitations: [] });
      });

      it('stays complete when the run never started a turn', async () => {
        const run = await restoreAfterShutdown();
        appendFileSync(path, emptyStop('s1') + '\n');
        expect(await run.capture()).toMatchObject({ state: 'complete', limitations: [] });
      });

      it('seals complete with its row when a measured shutdown covers the run', async () => {
        const run = await restoreAfterShutdown();
        appendFileSync(path, [resume('r1'), turnStart('t1'), shutdown('s1', 10)].join('\n') + '\n');
        expect(await run.capture()).toMatchObject({ state: 'complete', limitations: [] });
        expect(compact(run.rows())).toEqual([{ evidence: 'run_summary', input: 9, output: 10 }]);
      });
    });

    describe('a first turn closed before its reply, with no earlier model rows', () => {
      const turnStart = (id: string) =>
        JSON.stringify({ id, type: 'assistant.turn_start', data: {} });
      const stops: [string, (id: string) => string][] = [
        [
          'empty',
          (id) => JSON.stringify({ id, type: 'session.shutdown', data: { modelMetrics: {} } }),
        ],
        ['absent', emptyStop],
      ];

      it.each(stops)('stores the launch run partial (%s metrics)', async (_kind, stop) => {
        const run = open('copilot');
        writeFileSync(path, [turnStart('t1'), stop('s1')].join('\n') + '\n');
        expect(await run.capture()).toMatchObject({
          status: 'stored',
          state: 'partial',
          limitations: ['copilot_summary_empty'],
        });
        expect(run.rows()).toEqual([]);
      });

      it.each(stops)(
        'gives a usable baseline, so a restore counts its first measured shutdown once (%s metrics)',
        async (_kind, stop) => {
          writeFileSync(path, [turnStart('t1'), stop('s1')].join('\n') + '\n');
          const baseline = await service.readBaseline({
            providerName: 'copilot',
            transcriptPath: path,
          });
          expect(baseline).toMatchObject({
            ok: true,
            limitations: [],
            baseline: { shutdownIds: ['s1'] },
          });
          const run = open('copilot', {
            kind: 'restore',
            baseline: baseline.baseline,
            checkpoint: baseline.checkpoint,
          });
          appendFileSync(
            path,
            [resume('r2'), turnStart('t2'), shutdown('s2', 10)].join('\n') + '\n',
          );
          for (let i = 0; i < 2; i++) {
            expect(await run.capture()).toMatchObject({ state: 'complete', limitations: [] });
            expect(compact(run.rows())).toEqual([
              { evidence: 'run_summary', input: 9, output: 10 },
            ]);
          }
        },
      );
    });

    // The baseline format is unchanged, so a baseline stored earlier derives the same totals.
    it('keeps a stored baseline whose copied prefix ends with an empty shutdown', async () => {
      writeFileSync(path, [tail('old', 90), emptyStop('s0')].join('\n') + '\n');
      const baseline = await service.readBaseline({
        providerName: 'copilot',
        transcriptPath: path,
      });
      expect(baseline).toMatchObject({
        ok: true,
        limitations: [],
        baseline: { shutdownIds: ['s0'], tailMessageIds: [], openEventIds: [] },
      });
      const run = open('copilot', {
        kind: 'restore',
        baseline: { shutdownIds: ['s0'], tailMessageIds: [], openEventIds: [] },
        checkpoint: { shutdownIds: ['s0'], tailMessageIds: [], openEventIds: [] },
      });
      appendFileSync(
        path,
        [resume('r1'), tail('fresh', 12), shutdown('end', 10)].join('\n') + '\n',
      );
      expect(await run.capture()).toMatchObject({ state: 'complete', limitations: [] });
      expect(compact(run.rows())).toEqual([{ evidence: 'run_summary', input: 9, output: 10 }]);
    });
  });

  it('retains the Devin overlap once, including a later correction to the same tail step', async () => {
    const run = open('devin');
    for (const [steps, expected] of [
      [[40, 60], 100],
      [[60, 20], 120],
      [[60, 70], 170],
      [[60, 70], 170],
    ] as const) {
      writeFileSync(path, JSON.stringify({ steps: steps.map((n) => step(n)) }));
      await run.capture();
      expect(run.rows()).toMatchObject([{ input: expected }]);
    }
  });

  it.each([true, false])(
    'keeps the last counted Devin step across truncation (restore before append: %s)',
    async (restoreFirst) => {
      const run = open('devin');
      const a = step(40, '2026-01-01T00:00:01Z');
      const b = step(60, '2026-01-01T00:00:02Z');
      const c = step(20, '2026-01-01T00:00:03Z');
      async function capture(steps: ReturnType<typeof step>[], expected: number) {
        writeFileSync(path, JSON.stringify({ steps }));
        expect(await run.capture()).toMatchObject({ status: 'stored' });
        expect(run.rows()).toMatchObject([{ input: expected }]);
      }
      await capture([a, b], 100);
      await capture([a], 100);
      if (restoreFirst) await capture([a, b], 100);
      await capture([a, b, c], 120);
      await capture([a, b, c], 120);
    },
  );

  it('counts only later timestamps after a lost Devin signature', async () => {
    const run = open('devin');
    const at = (n: number) => new Date(n * 1000).toISOString();
    writeFileSync(path, JSON.stringify({ steps: [step(40, at(1)), step(60, at(2))] }));
    await run.capture();
    writeFileSync(path, JSON.stringify({ steps: [step(500, at(2)), step(20, at(3))] }));
    await run.capture();
    expect(run.current()?.limitations).toEqual(['devin_export_reduced']);
    expect(run.rows()).toMatchObject([{ input: 120 }]);
  });

  it.each([
    {
      reason: 'missing',
      exports: [
        [[5], 100],
        [[5, 12], 112],
      ],
    },
    {
      reason: 'ambiguous',
      exports: [
        [[60, 60], 100],
        [[60, 60, 5], 100],
        [[60, 60, 5, 12], 112],
      ],
    },
  ] as const)(
    'keeps the previous total for a $reason Devin signature until the overlap is unique',
    async ({ exports }) => {
      const run = open('devin');
      writeFileSync(path, JSON.stringify({ steps: [step(40), step(60)] }));
      await run.capture();
      for (const [values, expected] of exports) {
        writeFileSync(path, JSON.stringify({ steps: values.map((n) => step(n)) }));
        await run.capture();
        expect(run.current()?.limitations).toEqual(['devin_continuity_lost']);
        expect(run.rows()).toMatchObject([{ input: expected }]);
      }
    },
  );

  it('uses provider identity to isolate OpenCode sessions sharing one database', async () => {
    createOpencodeV2FixtureDb(path, {
      projects: [{ id: 'p', worktree: '/test' }],
      sessions: ['a', 'b'].map((id, i) => ({
        id,
        projectId: 'p',
        directory: '/test',
        timeCreated: 1,
        messages: [
          {
            id,
            type: 'assistant',
            seq: 1,
            timeCreated: 1,
            data: { model: { id: 'M' }, tokens: { input: 80 + i }, cost: 0.5 },
          },
        ],
      })),
    });
    const run = open('opencode', {}, 'a');
    expect(await service.captureRun(run.id, { ...run.source, providerSessionId: 'b' })).toEqual({
      status: 'stale',
    });
    await run.capture();
    expect(run.rows()).toMatchObject([{ input: 80, recordedCostUsd: 0.5 }]);
  });

  it('preserves missing agy cache measurements', async () => {
    createAntigravityFixtureDb(path, 'a', [{ input: 20, output: 4 }]);
    const run = open('agy', {}, 'a');
    await run.capture();
    expect(run.rows()).toMatchObject([{ input: 20, output: 4, cacheRead: null, cacheWrite: null }]);
  });

  it('reads Codex usage through its event extractor', async () => {
    writeFileSync(
      path,
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 10,
              cached_input_tokens: 2,
              output_tokens: 5,
              total_tokens: 15,
            },
          },
        },
      }),
    );
    const run = open('codex');
    await run.capture();
    expect(run.rows()).toMatchObject([{ input: 8, cacheRead: 2, output: 5 }]);
  });

  const lines = (rows: object[]) => rows.map((row) => JSON.stringify(row) + '\n').join('');

  describe('Codex evidence basis changes', () => {
    const context = { type: 'turn_context', payload: { model: 'M' } };
    const response = (id: string) => ({
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', response_id: id, content: [] },
    });
    const record = (id: string, input: number, output: number, model = 'M') => ({
      type: 'token_usage_record',
      payload: {
        response_id: id,
        model,
        usage: { input_tokens: input, output_tokens: output },
      },
    });
    const counter = (input: number, output: number) => ({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: { input_tokens: input, output_tokens: output } },
      },
    });
    const a = [context, response('a'), record('a', 100, 10), counter(100, 10)];
    // B's counter without its record, and B's record before its counter.
    const mixed = [...a, response('b'), counter(120, 12)];
    const pending = [...a, response('b'), record('b', 20, 2)];
    const both = [...pending, counter(120, 12)];

    it.each([
      {
        sequence: 'a reconciled request, a counter without a record, a re-read',
        files: [a, mixed, mixed],
        evidence: ['request', 'turn_context', 'turn_context'],
        requests: [1, null, null],
      },
      {
        sequence: 'a reconciled request, a pending record, its counter',
        files: [a, pending, both],
        // A record after the last counter is pending, so the second pass counts request a only.
        evidence: ['request', 'request', 'request'],
        requests: [1, 1, 2],
      },
    ])(
      'stores the parser totals after every pass of $sequence',
      async ({ files, evidence, requests }) => {
        const run = open('codex');
        for (const [i, rows] of files.entries()) {
          writeFileSync(path, lines(rows));
          expect(await run.capture()).toMatchObject({ status: 'stored' });
          const { metrics } = await parseCodexJsonl(path);
          expect(run.rows()).toMatchObject([
            {
              model: 'M',
              evidence: evidence[i],
              input: metrics.inputTokens,
              output: metrics.outputTokens,
              requestCount: requests[i],
            },
          ]);
          expect(run.current()?.limitations).not.toContain('source_rewritten');
        }
        expect(run.rows()).toMatchObject([{ input: 120, output: 12 }]);
      },
    );

    it.each([
      {
        kind: 'fork',
        prefix: a,
        files: [mixed, both],
        evidence: ['turn_context', 'request'],
        requests: [null, 1],
      },
      {
        kind: 'restore',
        prefix: pending,
        files: [both],
        evidence: ['request'],
        // The record of the new interval follows the prefix counter, so it is in the suffix.
        requests: [1],
      },
    ] as const)(
      'counts only the new interval after a $kind prefix read under the other basis',
      async ({ kind, prefix, files, evidence, requests }) => {
        writeFileSync(path, lines(prefix));
        const baseline = await service.readBaseline({
          providerName: 'codex',
          transcriptPath: path,
        });
        const run = open('codex', {
          kind,
          baseline: baseline.baseline,
          checkpoint: baseline.checkpoint,
        });
        for (const [i, rows] of files.entries()) {
          writeFileSync(path, lines(rows));
          expect(await run.capture()).toMatchObject({ status: 'stored' });
          expect(run.rows()).toMatchObject([
            { evidence: evidence[i], input: 20, output: 2, requestCount: requests[i] },
          ]);
          expect(run.current()?.limitations).not.toContain('source_rewritten');
        }
      },
    );

    it('still treats lower totals under the same basis as a rewrite', async () => {
      const run = open('codex');
      writeFileSync(path, lines(both));
      await run.capture();
      writeFileSync(path, lines([context, response('a'), record('a', 50, 5), counter(50, 5)]));
      await run.capture();
      expect(run.rows()).toMatchObject([{ evidence: 'request', input: 120, output: 12 }]);
      expect(run.current()?.limitations).toEqual(['source_rewritten']);
    });

    // The turn selects S. The requests report A and B, so a row of S is never request evidence.
    const selected = (model: string) => ({ type: 'turn_context', payload: { model } });
    const forked = { type: 'session_meta', payload: { history_base: 1 } };
    const row = (
      model: string,
      evidence: string,
      input: number,
      output: number,
      requestCount: number | null,
    ) => ({ model, evidence, input, output, requestCount });
    const exact = (run: ReturnType<typeof open>) =>
      run
        .rows()
        .map((r) => row(r.model, r.evidence, r.input!, r.output!, r.requestCount))
        .sort((x, y) => `${x.model}/${x.evidence}`.localeCompare(`${y.model}/${y.evidence}`));
    const opening = [selected('S'), response('a'), record('a', 100, 10, 'A'), counter(100, 10)];
    const awaiting = [...opening, response('b'), record('b', 20, 2, 'B')];
    const counted = [...awaiting, counter(120, 12)];
    const unrecorded = [selected('S'), response('a'), counter(100, 10)];
    const forkOpening = [
      forked,
      selected('A'),
      response('a'),
      record('a', 100, 10, 'A'),
      counter(100, 10),
    ];
    const forkAwaiting = [...forkOpening, response('c'), record('c', 20, 2, 'A')];
    const forkCounted = [...forkAwaiting, counter(120, 12)];

    async function captures(
      run: ReturnType<typeof open>,
      files: readonly object[][],
      expected: object[][],
    ) {
      for (const [i, rows] of files.entries()) {
        writeFileSync(path, lines(rows));
        expect(await run.capture()).toMatchObject({ status: 'stored' });
        expect(exact(run)).toEqual(expected[i]);
      }
    }

    async function copied(prefix: object[], options: Partial<OpenUsageRun> = {}) {
      writeFileSync(path, lines(prefix));
      const baseline = await service.readBaseline({ providerName: 'codex', transcriptPath: path });
      return open('codex', {
        baseline: baseline.baseline,
        checkpoint: baseline.checkpoint,
        limitations: baseline.limitations,
        ...options,
      });
    }

    it.each([
      {
        sequence: 'a reconciled request, a pending record of another model, its counter, a re-read',
        files: [awaiting, counted, counted],
        expected: [
          [row('A', 'request', 100, 10, 1)],
          [row('A', 'request', 100, 10, 1), row('B', 'request', 20, 2, 1)],
          [row('A', 'request', 100, 10, 1), row('B', 'request', 20, 2, 1)],
        ],
      },
      {
        sequence: 'a counter whose record never arrives',
        files: [unrecorded, unrecorded],
        expected: [
          [row('S', 'turn_context', 100, 10, null)],
          [row('S', 'turn_context', 100, 10, null)],
        ],
      },
    ])(
      'stores only the reported models of a launch after $sequence',
      async ({ files, expected }) => {
        const run = open('codex');
        await captures(run, files, expected);
        expect(run.current()?.limitations).toEqual([]);
      },
    );

    it.each([
      { kind: 'fork', prefix: awaiting, files: [awaiting, counted, counted], model: 'B' },
      { kind: 'restore', prefix: awaiting, files: [awaiting, counted, counted], model: 'B' },
      { kind: 'rollback', prefix: awaiting, files: [awaiting, counted, counted], model: 'B' },
      // The same model on both sides of the copied prefix, whose first interval is unanchored.
      {
        kind: 'fork',
        prefix: forkOpening,
        files: [forkAwaiting, forkCounted, forkCounted],
        model: 'A',
      },
    ] as const)(
      'counts only the new request of model $model after a copied $kind prefix',
      async ({ kind, prefix, files, model }) => {
        const run = await copied(prefix, { kind });
        const added = [row(model, 'request', 20, 2, 1)];
        await captures(run, files, [[], added, added]);
        expect(run.current()?.limitations).toEqual([]);
      },
    );

    it('counts growth after an unknown prefix with the evidence of that growth only', async () => {
      const run = open('codex', { limitations: ['baseline_unknown'] });
      const grown = [...unrecorded, response('b'), record('b', 20, 2, 'B'), counter(120, 12)];
      await captures(
        run,
        [unrecorded, grown, grown],
        [[], [row('B', 'request', 20, 2, 1)], [row('B', 'request', 20, 2, 1)]],
      );
    });

    it.each([
      { suffix: [response('b'), counter(120, 12)], total: [20, 2] },
      {
        suffix: [
          ...[response('b'), record('b', 20, 2, 'B'), counter(120, 12)],
          ...[response('c'), counter(130, 13)],
        ],
        total: [30, 3],
      },
    ])(
      'stores the whole suffix under the turn context when a counter has no record',
      async ({ suffix, total }) => {
        const run = await copied(opening, { kind: 'fork' });
        await captures(
          run,
          [[...opening, ...suffix]],
          [[row('S', 'turn_context', total[0], total[1], null)]],
        );
      },
    );

    it('keeps the stored rows when the position is missing from a larger rewrite, then adds new growth', async () => {
      const run = await copied(opening, { kind: 'fork' });
      // Running sums 77 and 143: no point equals the position 110 of the prefix.
      const rewritten = [
        ...[selected('S'), response('x'), record('x', 70, 7, 'A'), counter(70, 7)],
        ...[response('y'), record('y', 60, 6, 'A'), counter(130, 13)],
      ];
      const grown = [...rewritten, response('z'), record('z', 20, 2, 'A'), counter(150, 15)];
      const first = [...opening, response('b'), record('b', 20, 2, 'A'), counter(120, 12)];
      await captures(
        run,
        [first, rewritten, grown],
        [
          [row('A', 'request', 20, 2, 1)],
          [row('A', 'request', 20, 2, 1)],
          [row('A', 'request', 40, 4, 2)],
        ],
      );
      expect(run.current()?.limitations).toEqual(['source_rewritten']);
    });

    it('keeps the evidence of a carried row and stores new reported growth apart', async () => {
      const run = open('codex');
      const smaller = [selected('S'), response('x'), counter(50, 5)];
      const grown = [...smaller, response('y'), record('y', 20, 2, 'A'), counter(70, 7)];
      await captures(
        run,
        [unrecorded, smaller, grown],
        [
          [row('S', 'turn_context', 100, 10, null)],
          [row('S', 'turn_context', 100, 10, null)],
          [row('A', 'request', 20, 2, 1), row('S', 'turn_context', 100, 10, null)],
        ],
      );
      expect(run.current()?.limitations).toEqual(['source_rewritten']);
    });

    it('drops the unallocated code of a fork prefix when the suffix reconciles', async () => {
      const prefix = [forked, selected('S'), counter(100, 10)];
      const run = await copied(prefix, { kind: 'fork' });
      expect(run.current()?.limitations).toEqual(['codex_interval_unallocated']);
      await captures(
        run,
        [[...prefix, response('b'), record('b', 20, 2, 'B'), counter(120, 12)]],
        [[row('B', 'request', 20, 2, 1)]],
      );
      expect(run.current()?.limitations).toEqual([]);
    });
  });

  describe('malformed usage records', () => {
    const records = {
      claude: [
        { type: 'assistant', message: { id: 'm1', model: 'B', usage: { input_tokens: 40 } } },
        { type: 'assistant', message: { id: 'm2', model: 'B', usage: { input_tokens: 60 } } },
      ],
      codex: [
        { type: 'turn_context', payload: { model: 'B' } },
        {
          type: 'event_msg',
          payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 40 } } },
        },
        {
          type: 'event_msg',
          payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100 } } },
        },
      ],
    };
    // The last record cut in half, as a reader sees it while the provider is writing it.
    const torn = (rows: object[]) => {
      const last = JSON.stringify(rows.at(-1));
      return lines(rows.slice(0, -1)) + last.slice(0, last.length / 2);
    };

    it.each(['claude', 'codex'] as const)(
      'changes nothing for a %s read whose last record is torn, then counts the restored bytes once',
      async (provider) => {
        const run = open(provider);
        writeFileSync(path, lines(records[provider]));
        await run.capture();
        expect(run.rows()).toMatchObject([{ input: 100 }]);
        const before = run.current();
        const rows = run.rows();
        for (const content of [torn(records[provider]), torn(records[provider]) + '\n']) {
          writeFileSync(path, content);
          expect(await run.capture()).toEqual({ status: 'failed' });
          expect(run.current()).toEqual(before);
          expect(run.rows()).toEqual(rows);
        }
        writeFileSync(path, lines(records[provider]));
        await run.capture();
        expect(run.rows()).toMatchObject([{ input: 100 }]);
        expect(run.current()).toMatchObject({ revision: before!.revision + 1, limitations: [] });
      },
    );

    it.each(['claude', 'codex'] as const)(
      'changes nothing for a %s read torn inside a record above the display line limit',
      async (provider) => {
        const prefix = lines(records[provider].slice(0, -1));
        // An image-bearing record, larger than the 10 MiB line limit of the display parsers.
        const image = JSON.stringify({ type: 'user', image: 'x'.repeat(11 * 1024 * 1024) });
        const whole = prefix + image + '\n' + lines(records[provider].slice(-1));
        const run = open(provider);
        writeFileSync(path, whole);
        await run.capture();
        expect(run.rows()).toMatchObject([{ input: 100 }]);
        const before = run.current();
        const rows = run.rows();
        // A rewrite stops inside the image. The visible part is still above the limit.
        writeFileSync(path, prefix + image.slice(0, image.length - 1024));
        expect(await run.capture()).toEqual({ status: 'failed' });
        expect(run.current()).toEqual(before);
        expect(run.rows()).toEqual(rows);
        writeFileSync(path, whole);
        await run.capture();
        expect(run.rows()).toEqual(rows);
        expect(run.current()).toMatchObject({ revision: before!.revision + 1, limitations: [] });
      },
    );

    it.each(['claude', 'codex'] as const)(
      'fails a %s read while the last line has no line end, then counts the complete line',
      async (provider) => {
        const run = open(provider);
        writeFileSync(path, lines(records[provider].slice(0, -1)));
        await run.capture();
        expect(run.rows()).toMatchObject([{ input: 40 }]);
        const before = run.current();
        writeFileSync(path, torn(records[provider]));
        expect(await run.capture()).toEqual({ status: 'failed' });
        expect(run.current()).toEqual(before);
        writeFileSync(path, lines(records[provider]));
        await run.capture();
        expect(run.rows()).toMatchObject([{ input: 100 }]);
        expect(run.current()?.limitations).toEqual([]);
      },
    );
  });

  // A parent can call a sub-agent before its own usage is written. That read is valid.
  describe('a parent whose own usage is not reported yet', () => {
    const codexChild = (...inputs: number[]) =>
      writeFileSync(
        join(dir, 'rollout-time-child.jsonl'),
        lines([
          {
            type: 'session_meta',
            payload: {
              id: 'child',
              source: { subagent: { thread_spawn: { parent_thread_id: 'root' } } },
            },
          },
          ...inputs.map((input, i) => ({
            type: 'token_usage_record',
            payload: {
              thread_id: 'child',
              response_id: 'r' + i,
              model: 'C',
              usage: { input_tokens: input, output_tokens: 0 },
            },
          })),
        ]),
      );
    const parents = {
      claude: {
        model: 'B',
        pending: lines([
          { type: 'user', message: { role: 'user', content: 'go' } },
          {
            type: 'assistant',
            message: {
              id: 'p',
              model: 'B',
              content: [{ type: 'tool_use', id: 't', name: 'Agent', input: {} }],
            },
          },
        ]),
        reported: lines([
          { type: 'assistant', message: { id: 'p', model: 'B', usage: { input_tokens: 100 } } },
        ]),
        // Sub-agent usage of 40, then 10 more.
        child: (grown = false) => {
          child('a', 40);
          if (grown) child('b', 10);
        },
      },
      codex: {
        model: 'P',
        pending: lines([
          { type: 'session_meta', payload: { id: 'root' } },
          { type: 'turn_context', payload: { model: 'P' } },
          {
            type: 'event_msg',
            payload: { type: 'item_completed', item: { agent_thread_id: 'child' } },
          },
        ]),
        reported: lines([
          {
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: { total_token_usage: { input_tokens: 100, output_tokens: 0 } },
            },
          },
        ]),
        child: (grown = false) => codexChild(40, ...(grown ? [10] : [])),
      },
    };
    const inputs = (run: ReturnType<typeof open>) =>
      Object.fromEntries(run.rows().map((row) => [row.model, row.input]));

    it.each(['claude', 'codex'] as const)(
      'stores the verified child of a %s parent partial, then counts the parent once',
      async (provider) => {
        const parent = parents[provider];
        writeFileSync(path, parent.pending);
        parent.child();
        const run = open(provider);
        expect(await run.capture()).toMatchObject({
          state: 'partial',
          limitations: ['own_usage_pending'],
        });
        expect(inputs(run)).toEqual({ C: 40 });
        appendFileSync(path, parent.reported);
        for (let pass = 0; pass < 2; pass++) {
          expect(await run.capture()).toMatchObject({ state: 'complete', limitations: [] });
          expect(inputs(run)).toEqual({ C: 40, [parent.model]: 100 });
        }
      },
    );

    it.each(['claude', 'codex'] as const)(
      'takes a %s parent without its own usage as a known boundary',
      async (provider) => {
        const parent = parents[provider];
        writeFileSync(path, parent.pending);
        parent.child();
        const prefix = await service.readBaseline({ providerName: provider, transcriptPath: path });
        expect(prefix).toMatchObject({ ok: true, limitations: [] });
        const run = open(provider, {
          kind: 'restore',
          baseline: prefix.baseline,
          checkpoint: prefix.checkpoint,
          limitations: prefix.limitations,
        });
        parent.child(true);
        appendFileSync(path, parent.reported);
        expect(await run.capture()).toMatchObject({ state: 'complete', limitations: [] });
        expect(inputs(run)).toEqual({ C: 10, [parent.model]: 100 });
      },
    );

    const user = { type: 'user', message: { role: 'user', content: 'go' } };
    it.each([
      {
        name: 'a Claude parent with no assistant entry is an ordinary empty read',
        provider: 'claude',
        file: lines([user]),
        withChild: false,
        result: { status: 'stored', state: 'complete', limitations: [] },
      },
      {
        name: 'a Codex parent with no call is an ordinary empty read',
        provider: 'codex',
        file: lines([{ type: 'session_meta', payload: { id: 'root' } }]),
        withChild: false,
        result: { status: 'stored', state: 'complete', limitations: [] },
      },
      {
        name: 'a malformed Claude parent line fails',
        provider: 'claude',
        file: parents.claude.pending + '{\n',
        withChild: true,
        result: { status: 'failed' },
      },
      {
        name: 'a Claude usage block without a readable count fails',
        provider: 'claude',
        file:
          parents.claude.pending +
          lines([
            { type: 'assistant', message: { id: 'q', model: 'B', usage: { input_tokens: 'x' } } },
          ]),
        withChild: true,
        result: { status: 'failed' },
      },
      {
        name: 'a Codex record without its counter fails',
        provider: 'codex',
        file:
          parents.codex.pending +
          lines([
            {
              type: 'token_usage_record',
              payload: {
                response_id: 'a',
                model: 'P',
                usage: { input_tokens: 9, output_tokens: 1 },
              },
            },
          ]),
        withChild: true,
        result: { status: 'failed' },
      },
      {
        name: 'a malformed Codex counter fails',
        provider: 'codex',
        file:
          parents.codex.pending +
          lines([
            {
              type: 'event_msg',
              payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 'x' } } },
            },
          ]),
        withChild: true,
        result: { status: 'failed' },
      },
    ] as const)('$name at the last chance', async ({ provider, file, withChild, result }) => {
      writeFileSync(path, file);
      if (withChild) parents[provider].child();
      const run = open(provider);
      expect(await service.captureRun(run.id, run.source, { lastChance: true })).toEqual(result);
      expect(run.rows()).toEqual([]);
      expect(run.current()?.revision).toBe(result.status === 'failed' ? 1 : 2);
    });
  });

  describe('Copilot resume before the first reply', () => {
    const events = readFileSync(
      join(__dirname, '../session-reader/__fixtures__/copilot-events-multiturn.jsonl'),
      'utf8',
    )
      .split('\n')
      .filter(Boolean);
    const types = events.map((line) => (JSON.parse(line) as { type: string }).type);
    const firstStop = types.indexOf('session.shutdown') + 1;
    // Cut after the second turn start, before its assistant message.
    const resumedTurn = types.indexOf('assistant.turn_start', firstStop) + 1;
    const upTo = (end: number) => lines(events.slice(0, end).map((line) => JSON.parse(line)));
    const stop = (id: string) =>
      tx.runImmediate(() => store.closeRunSync(id, { endReason: 'stop' }));

    async function copy(kind: 'restore' | 'fork', end: number) {
      writeFileSync(path, upTo(end));
      const prefix = await service.readBaseline({ providerName: 'copilot', transcriptPath: path });
      expect(prefix.ok).toBe(true);
      return open('copilot', { kind, baseline: prefix.baseline, checkpoint: prefix.checkpoint });
    }

    it('seals a pending run partial with no rows when no shutdown covers the resume', async () => {
      const run = await copy('restore', firstStop);
      writeFileSync(path, upTo(resumedTurn));
      stop(run.id);
      expect(await run.capture()).toMatchObject({
        status: 'stored',
        state: 'partial',
        limitations: ['copilot_no_shutdown'],
      });
      expect(run.current()).toMatchObject({
        captureState: 'partial',
        limitations: ['copilot_no_shutdown'],
      });
      expect(run.rows()).toEqual([]);
    });

    it('completes the resumed run with the rows of the shutdown that covers it', async () => {
      const run = await copy('restore', firstStop);
      writeFileSync(path, upTo(resumedTurn));
      expect(await run.capture()).toMatchObject({
        state: 'partial',
        limitations: ['copilot_no_shutdown'],
      });
      writeFileSync(path, upTo(events.length));
      stop(run.id);
      expect(await run.capture()).toMatchObject({ state: 'complete', limitations: [] });
      expect(run.current()?.captureState).toBe('complete');
      expect(run.rows()).toMatchObject([
        { evidence: 'run_summary', input: 13, output: 271, cacheRead: 30371, cacheWrite: 385 },
      ]);
    });

    it('seals complete when the file ends right after a shutdown', async () => {
      writeFileSync(path, upTo(firstStop));
      const run = open('copilot');
      stop(run.id);
      expect(await run.capture()).toMatchObject({ state: 'complete', limitations: [] });
      expect(run.rows()).toMatchObject([{ evidence: 'run_summary', input: 9, output: 63 }]);
    });

    it('treats copied events after the last shutdown as baseline and a new resume as uncovered', async () => {
      const run = await copy('fork', resumedTurn);
      expect(await run.capture()).toMatchObject({ state: 'complete', limitations: [] });
      appendFileSync(
        path,
        JSON.stringify({ id: 'resumed', type: 'session.resume', data: {} }) + '\n',
      );
      expect(await run.capture()).toMatchObject({
        state: 'partial',
        limitations: ['copilot_no_shutdown'],
      });
      expect(run.rows()).toEqual([]);
    });
  });

  // A second real connection holds the lock; a synchronous SQLite wait blocks every timer.
  describe('bounded provider waits on a locked database', () => {
    const LOCKED_READ_LIMIT_MS = 1500;

    function locked(provider: 'agy' | 'opencode') {
      if (provider === 'agy') createAntigravityFixtureDb(path, 'a', [{ input: 20, output: 4 }]);
      else
        createOpencodeV2FixtureDb(path, {
          projects: [{ id: 'p', worktree: '/test' }],
          sessions: [
            {
              id: 'a',
              projectId: 'p',
              directory: '/test',
              timeCreated: 1,
              messages: [
                {
                  id: 'a',
                  type: 'assistant',
                  seq: 1,
                  timeCreated: 1,
                  data: { model: { id: 'M' }, tokens: { input: 80 } },
                },
              ],
            },
          ],
        });
      const run = open(provider, {}, 'a');
      database.sqlite
        .prepare(
          `INSERT INTO sessions (id, status, started_at, created_at, updated_at,
             transcript_path, provider_session_id)
           VALUES ('s', 'running', '0', '0', '0', ?, 'a')`,
        )
        .run(path);
      const lock = new Database(path);
      lock.pragma('journal_mode = DELETE');
      lock.exec('BEGIN EXCLUSIVE');
      return { run, lock };
    }

    it.each(['agy', 'opencode'] as const)(
      'returns a progressive %s capture within the bound',
      async (provider) => {
        const { run, lock } = locked(provider);
        try {
          const started = Date.now();
          expect(await service.captureRun(run.id, run.source, { openOnly: true })).toEqual({
            status: 'failed',
          });
          expect(Date.now() - started).toBeLessThan(LOCKED_READ_LIMIT_MS);
          expect(run.current()?.revision).toBe(1);
        } finally {
          lock.close();
        }
      },
      60_000,
    );

    it.each(['agy', 'opencode'] as const)(
      'returns an unknown %s baseline within the bound',
      async (provider) => {
        const { run, lock } = locked(provider);
        try {
          const started = Date.now();
          expect(await service.readBaseline(run.source)).toMatchObject({
            ok: false,
            limitations: ['baseline_unknown'],
          });
          expect(Date.now() - started).toBeLessThan(LOCKED_READ_LIMIT_MS);
        } finally {
          lock.close();
        }
      },
      60_000,
    );

    it.each(['agy', 'opencode'] as const)(
      'keeps the %s final capture budget and timers after a progressive capture',
      async (provider) => {
        const { run, lock } = locked(provider);
        const coordinator = module.get(SessionUsageCoordinator);
        try {
          const started = Date.now();
          let fired = Infinity;
          setTimeout(() => (fired = Date.now() - started), 50);
          coordinator.changed('s', run.source);
          expect(await coordinator.finalCapture('s')).toEqual({
            runId: run.id,
            state: 'final_pending',
          });
          expect(Date.now() - started).toBeLessThan(5000);
          expect(fired).toBeLessThan(LOCKED_READ_LIMIT_MS);
        } finally {
          lock.close();
        }
      },
      90_000,
    );
  });
});
