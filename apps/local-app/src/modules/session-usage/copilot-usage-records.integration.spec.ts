import { Test, type TestingModule } from '@nestjs/testing';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTestDatabase } from '../../common/test/test-database.helper';
import { parseCopilotJsonl } from '../session-reader/parsers/copilot-jsonl.parser';
import { DB_CONNECTION } from '../storage/db/db.provider';
import { TransactionRunner } from '../storage/db/transaction-runner';
import { SessionUsageStore, type OpenUsageRun } from '../storage/sessions/session-usage.store';
import { TranscriptPathValidator } from '../session-reader/services/transcript-path-validator.service';
import { SessionUsageModule } from './session-usage.module';
import { SessionUsageCaptureService } from './session-usage-capture.service';
import { usageSourceKey, type UsageSource } from './usage-extractor.registry';

// Synthetic events in the shape of the public Copilot CLI format: `inputTokens` includes both
// cache counts, and a record joins its message by `apiCallId`.
type Call = { input: number; output: number; cacheRead: number; cacheWrite: number };
const record = (call: string, c: Call, model = 'M') =>
  JSON.stringify({
    id: 'rec-' + call,
    type: 'session.usage_record',
    data: {
      usage: {
        model,
        apiCallId: call,
        inputTokens: c.input,
        outputTokens: c.output,
        cacheReadTokens: c.cacheRead,
        cacheWriteTokens: c.cacheWrite,
      },
    },
  });
const message = (call: string | null, id = 'msg-' + call, output?: number) =>
  JSON.stringify({
    id,
    type: 'assistant.message',
    data: { model: 'M', ...(call ? { apiCallId: call } : {}), outputTokens: output },
  });
const both = (call: string, c: Call) => [record(call, c), message(call)].join('\n');
const shutdown = (id: string, metrics: Record<string, unknown>) =>
  JSON.stringify({ id, type: 'session.shutdown', data: { modelMetrics: metrics } });
const summary = (count: number, c: Call, model = 'M') => ({
  [model]: {
    requests: { count, cost: count },
    usage: {
      inputTokens: c.input,
      outputTokens: c.output,
      cacheReadTokens: c.cacheRead,
      cacheWriteTokens: c.cacheWrite,
    },
  },
});
const resume = (id: string) => JSON.stringify({ id, type: 'session.resume', data: {} });

const A: Call = { input: 110, output: 20, cacheRead: 0, cacheWrite: 100 };
const B: Call = { input: 130, output: 5, cacheRead: 100, cacheWrite: 25 };
const C: Call = { input: 140, output: 7, cacheRead: 125, cacheWrite: 10 };
const plus = (...calls: Call[]): Call =>
  calls.reduce((t, c) => ({
    input: t.input + c.input,
    output: t.output + c.output,
    cacheRead: t.cacheRead + c.cacheRead,
    cacheWrite: t.cacheWrite + c.cacheWrite,
  }));
/** The stored row of calls: fresh input is input less both cache counts. */
const stored = (c: Call) => ({
  input: c.input - c.cacheRead - c.cacheWrite,
  output: c.output,
  cacheRead: c.cacheRead,
  cacheWrite: c.cacheWrite,
});

describe('Copilot usage records', () => {
  let dir: string;
  let database: ReturnType<typeof createTestDatabase>;
  let module: TestingModule;
  let service: SessionUsageCaptureService;
  let store: SessionUsageStore;
  let tx: TransactionRunner;
  let path: string;
  const source = (): UsageSource => ({ providerName: 'copilot', transcriptPath: path });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'copilot-usage-'));
    path = join(dir, 'events.jsonl');
    database = createTestDatabase();
    database.sqlite.exec(
      "INSERT INTO projects(id,name,root_path,created_at,updated_at) VALUES ('p','example','/test','0','0')",
    );
    module = await Test.createTestingModule({ imports: [SessionUsageModule] })
      .overrideProvider(DB_CONNECTION)
      .useValue(database.db)
      .overrideProvider(TranscriptPathValidator)
      .useValue(new TranscriptPathValidator({ copilot: [dir] }))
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

  function open(options: Partial<OpenUsageRun> = {}) {
    const run = tx.runImmediate(() =>
      store.openRunSync({
        projectId: 'p',
        sessionId: 's',
        kind: 'launch',
        providerName: 'copilot',
        sourceKey: usageSourceKey(source()),
        startedAt: new Date().toISOString(),
        ...options,
      }),
    );
    return {
      capture: () => service.captureRun(run.id, source(), { busyTimeoutMs: 1 }),
      rows: () =>
        store
          .modelRowsSync([run.id])
          .map(({ model, evidence, input, output, cacheRead, cacheWrite }) => ({
            model,
            evidence,
            input,
            output,
            cacheRead,
            cacheWrite,
          })),
      requests: () =>
        store.modelRowsSync([run.id]).map(({ model, requestCount, nativeAmount, nativeUnit }) => ({
          model,
          requestCount,
          nativeAmount,
          nativeUnit,
        })),
    };
  }

  async function restored() {
    const prefix = await service.readBaseline(source());
    return open({ kind: 'restore', baseline: prefix.baseline, checkpoint: prefix.checkpoint });
  }

  /** Session totals of the whole file, from the display parser. */
  async function session() {
    const { metrics } = await parseCopilotJsonl(path);
    return {
      input: metrics.inputTokens,
      output: metrics.outputTokens,
      cacheRead: metrics.cacheReadTokens,
      cacheWrite: metrics.cacheCreationTokens,
    };
  }

  it('counts records before a shutdown with full input and cache, equal to the session', async () => {
    const run = open();
    writeFileSync(path, [both('a', A), both('b', B)].join('\n'));
    expect(await run.capture()).toMatchObject({
      state: 'partial',
      limitations: ['copilot_no_shutdown'],
    });
    expect(run.rows()).toEqual([{ model: 'M', evidence: 'request', ...stored(plus(A, B)) }]);
    expect(await session()).toEqual(stored(plus(A, B)));
  });

  it('counts records and an equal shutdown once', async () => {
    const run = open();
    writeFileSync(path, [both('a', A), both('b', B)].join('\n'));
    await run.capture();
    appendFileSync(path, '\n' + shutdown('s1', summary(2, plus(A, B))));
    expect(await run.capture()).toMatchObject({ state: 'complete', limitations: [] });
    expect(run.rows()).toEqual([{ model: 'M', evidence: 'run_summary', ...stored(plus(A, B)) }]);
    expect(await session()).toEqual(stored(plus(A, B)));
  });

  it('uses the records of a shutdown with empty model metrics', async () => {
    const run = open();
    writeFileSync(path, [both('a', A), both('b', B), shutdown('s1', {})].join('\n'));
    expect(await run.capture()).toMatchObject({
      state: 'partial',
      limitations: ['copilot_summary_empty'],
    });
    expect(run.rows()).toEqual([{ model: 'M', evidence: 'request', ...stored(plus(A, B)) }]);
    expect(await session()).toEqual(stored(plus(A, B)));
  });

  it('excludes calls before the baseline of a resumed run', async () => {
    writeFileSync(path, [both('a', A), record('b', B)].join('\n'));
    const run = await restored();
    // The pre-run call's message arrives after the baseline; its record already counted there.
    appendFileSync(path, '\n' + [message('b'), both('c', C)].join('\n'));
    await run.capture();
    expect(run.rows()).toEqual([{ model: 'M', evidence: 'request', ...stored(C) }]);
    // The shutdown also counts the pre-run calls; the run keeps only its own. Its amount covers
    // all three calls and cannot be split.
    appendFileSync(path, '\n' + shutdown('s1', summary(3, plus(A, B, C))));
    expect(await run.capture()).toMatchObject({
      state: 'partial',
      limitations: ['copilot_summary_empty'],
    });
    expect(run.rows()).toEqual([{ model: 'M', evidence: 'run_summary', ...stored(C) }]);
    expect(run.requests()).toEqual([
      { model: 'M', requestCount: 1, nativeAmount: null, nativeUnit: 'copilot_requests_cost' },
    ]);
    expect(await session()).toEqual(stored(plus(A, B, C)));
  });

  describe("a resumed run's share of a shutdown", () => {
    const Z: Call = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

    it.each([
      [
        'a model it never called after a cumulative shutdown',
        [both('a', A), shutdown('s1', summary(1, A))],
        [resume('r1'), record('n', B, 'N')],
        { ...summary(1, A), ...summary(1, B, 'N') },
      ],
      [
        'a model whose only call was copied without a shutdown',
        [both('a', A)],
        [record('n', B, 'N')],
        { ...summary(1, A), ...summary(1, B, 'N') },
      ],
    ])('gives no row to %s', async (_name, prefix, added, metrics) => {
      writeFileSync(path, prefix.join('\n'));
      const run = await restored();
      appendFileSync(path, '\n' + [...added, shutdown('s2', metrics)].join('\n'));
      expect(await run.capture()).toMatchObject({ state: 'complete', limitations: [] });
      expect(run.rows()).toEqual([{ model: 'N', evidence: 'run_summary', ...stored(B) }]);
    });

    it('keeps a new call with explicit zeros', async () => {
      writeFileSync(path, both('a', A));
      const run = await restored();
      appendFileSync(path, '\n' + [both('z', Z), shutdown('s1', summary(2, A))].join('\n'));
      await run.capture();
      expect(run.rows()).toEqual([{ model: 'M', evidence: 'run_summary', ...Z }]);
      expect(run.requests()).toMatchObject([{ model: 'M', requestCount: 1 }]);
    });

    // An interrupted process ends without a shutdown; the next one's per-process summary covers
    // only the calls since its resume.
    it('keeps the calls of an interrupted process apart from the next shutdown', async () => {
      const Y: Call = { input: 50, output: 7, cacheRead: 0, cacheWrite: 0 };
      const fresh = open({ sessionId: 'fresh' });
      writeFileSync(path, message(null, 'msg-x', 20));
      const run = await restored();
      appendFileSync(
        path,
        '\n' + [resume('r1'), message(null, 'msg-y', 7), shutdown('s1', summary(1, Y))].join('\n'),
      );
      expect(await run.capture()).toMatchObject({ state: 'complete', limitations: [] });
      expect(run.rows()).toEqual([{ model: 'M', evidence: 'run_summary', ...stored(Y) }]);
      expect(await fresh.capture()).toMatchObject({
        state: 'partial',
        limitations: ['copilot_summary_empty'],
      });
      expect(fresh.rows()).toEqual([
        {
          model: 'M',
          evidence: 'request',
          input: null,
          output: 20,
          cacheRead: null,
          cacheWrite: null,
        },
        { model: 'M', evidence: 'run_summary', ...stored(Y) },
      ]);
      expect(await session()).toEqual({ ...stored(Y), output: 27 });
    });

    it('keeps its measured call when the shutdown also counts a copied message', async () => {
      const own: Call = { input: 25, output: 2, cacheRead: 0, cacheWrite: 0 };
      writeFileSync(path, message(null, 'msg-x', 20));
      const run = await restored();
      appendFileSync(path, '\n' + [resume('r1'), both('c', own)].join('\n'));
      await run.capture();
      expect(run.rows()).toEqual([{ model: 'M', evidence: 'request', ...stored(own) }]);
      const all: Call = { input: 125, output: 22, cacheRead: 0, cacheWrite: 0 };
      appendFileSync(path, '\n' + shutdown('s1', summary(2, all)));
      expect(await run.capture()).toMatchObject({
        state: 'partial',
        limitations: ['copilot_summary_empty'],
      });
      expect(run.rows()).toEqual([{ model: 'M', evidence: 'run_summary', ...stored(own) }]);
      expect(run.requests()).toMatchObject([{ requestCount: 1, nativeAmount: null }]);
      expect(await session()).toEqual(stored(all));
    });
  });

  it('excludes joined calls of a baseline stored before records were read', async () => {
    writeFileSync(path, [both('a', A)].join('\n'));
    const prefix = await service.readBaseline(source());
    const { tailApiCallIds: _absent, ...older } = prefix.baseline as { tailApiCallIds: string[] };
    const run = open({ kind: 'restore', baseline: older, checkpoint: older });
    appendFileSync(path, '\n' + both('c', C));
    await run.capture();
    expect(run.rows()).toEqual([{ model: 'M', evidence: 'request', ...stored(C) }]);
  });

  describe('a cumulative shutdown after a resume', () => {
    const file = (withRecords: boolean) => [
      withRecords ? both('a', A) : message('a', 'msg-a', A.output),
      withRecords ? both('b', B) : message('b', 'msg-b', B.output),
      shutdown('s1', summary(2, plus(A, B))),
      resume('r1'),
      withRecords ? both('c', C) : message('c', 'msg-c', C.output),
      shutdown('s2', summary(3, plus(A, B, C))),
    ];

    it.each([true, false])('counts each call once (records: %s)', async (withRecords) => {
      const run = open();
      writeFileSync(path, file(withRecords).join('\n'));
      expect(await run.capture()).toMatchObject({ state: 'complete', limitations: [] });
      expect(run.rows()).toEqual([
        { model: 'M', evidence: 'run_summary', ...stored(plus(A, B, C)) },
      ]);
      expect(await session()).toEqual(stored(plus(A, B, C)));
    });

    it('gives a run resumed after the first shutdown only the growth', async () => {
      const events = file(true);
      writeFileSync(path, events.slice(0, 3).join('\n'));
      const run = await restored();
      writeFileSync(path, events.join('\n'));
      await run.capture();
      expect(run.rows()).toEqual([{ model: 'M', evidence: 'run_summary', ...stored(C) }]);
    });

    it.each([
      ['cumulative', 3, (s1: Call, s2: Call) => s2],
      ['per process', 1, (s1: Call, s2: Call) => plus(s1, s2)],
    ] as const)(
      'counts the reported calls of a shutdown without call events (%s)',
      async (_kind, count, total) => {
        const s1 = plus(A, B);
        const s2 = count === 3 ? plus(A, B, C) : C;
        const run = open();
        writeFileSync(
          path,
          [shutdown('s1', summary(2, s1)), resume('r1'), both('c', C)]
            .concat(shutdown('s2', summary(count, s2)))
            .join('\n'),
        );
        await run.capture();
        expect(run.rows()).toEqual([
          { model: 'M', evidence: 'run_summary', ...stored(total(s1, s2)) },
        ]);
        expect(await session()).toEqual(stored(total(s1, s2)));
      },
    );

    it('stays per process when the count covers only the new run', async () => {
      const run = open();
      writeFileSync(
        path,
        [both('a', A), shutdown('s1', summary(1, A)), resume('r1'), both('c', C)]
          .concat(shutdown('s2', summary(1, C)))
          .join('\n'),
      );
      await run.capture();
      expect(run.rows()).toEqual([{ model: 'M', evidence: 'run_summary', ...stored(plus(A, C)) }]);
    });
  });

  describe('a shutdown model row without token counts', () => {
    const countOnly = { M: { requests: { count: 1 } } };

    it.each([
      ['an output-only message', message(null, 'msg-x', 79), { input: null, output: 79 }],
      ['a record', both('a', A), stored(A)],
    ])('keeps the known counts of %s and is partial', async (_kind, call, expected) => {
      const run = open();
      writeFileSync(path, [call, shutdown('s1', countOnly)].join('\n'));
      expect(await run.capture()).toMatchObject({
        state: 'partial',
        limitations: ['copilot_summary_empty'],
      });
      expect(run.rows()).toEqual([expect.objectContaining({ evidence: 'request', ...expected })]);
    });

    it('keeps the calls of a model the shutdown leaves out, once and partial', async () => {
      const run = open();
      const zero = { M: { requests: { count: 1 }, usage: { inputTokens: 0, outputTokens: 0 } } };
      writeFileSync(path, [both('a', A), record('n', B, 'N'), shutdown('s1', zero)].join('\n'));
      expect(await run.capture()).toMatchObject({
        state: 'partial',
        limitations: ['copilot_summary_empty'],
      });
      expect(run.rows()).toEqual([
        {
          model: 'M',
          evidence: 'run_summary',
          input: 0,
          output: 0,
          cacheRead: null,
          cacheWrite: null,
        },
        { model: 'N', evidence: 'request', ...stored(B) },
      ]);
      const parsed = await parseCopilotJsonl(path);
      expect(await session()).toEqual(stored(B));
      expect(parsed.warnings?.join(' ')).toMatch(/no model metrics/);
    });

    it('keeps a reported zero as zero and complete', async () => {
      const run = open();
      const zero = { M: { requests: { count: 1 }, usage: { inputTokens: 0, outputTokens: 0 } } };
      writeFileSync(path, [message(null, 'msg-x', 79), shutdown('s1', zero)].join('\n'));
      expect(await run.capture()).toMatchObject({ state: 'complete', limitations: [] });
      expect(run.rows()).toEqual([
        {
          model: 'M',
          evidence: 'run_summary',
          input: 0,
          output: 0,
          cacheRead: null,
          cacheWrite: null,
        },
      ]);
    });
  });
});
