import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createAntigravityFixtureDb,
  type AgyFixtureGen,
} from '../__fixtures__/antigravity-fixture-db';
import { createOpencodeFixtureDb } from '../__fixtures__/opencode-fixture-db';
import {
  createOpencodeV2FixtureDb,
  V2_FIXTURE_PROJECT,
} from '../__fixtures__/opencode-v2-fixture-db';
import { AntigravitySessionReaderAdapter } from '../adapters/antigravity-session-reader.adapter';
import { ClaudeSessionReaderAdapter } from '../adapters/claude-session-reader.adapter';
import { CopilotSessionReaderAdapter } from '../adapters/copilot-session-reader.adapter';
import { DevinSessionReaderAdapter } from '../adapters/devin-session-reader.adapter';
import { extractClaudeUsage } from '../parsers/claude-jsonl.parser';
import { extractCodexUsage, parseCodexJsonl } from '../parsers/codex-jsonl.parser';
import { extractCopilotUsage, parseCopilotJsonl } from '../parsers/copilot-jsonl.parser';
import { extractDevinUsage, parseDevinAtif } from '../parsers/devin-atif.parser';
import { AntigravityMetricsReader } from '../readers/antigravity-metrics.reader';
import { OpencodeSqliteV1Reader } from '../readers/opencode-sqlite.v1.reader';
import { OpencodeSqliteV2Reader } from '../readers/opencode-sqlite.v2.reader';
import { readOpencodeUsage } from '../readers/opencode-usage';
import { mergeMetrics } from '../services/metrics-merge';
import { PricingService } from '../services/pricing.service';
import {
  estimateUsageCost,
  resolveProviderCatalogKey,
  sumEstimates,
} from '../services/usage-estimate';
import type { UnifiedMetrics } from '../dtos/unified-session.types';
import type { ModelUsage } from '../usage/usage-extract.types';

const MILLION = 1_000_000;
const pricing = new PricingService();
const priced = jest.spyOn(pricing, 'calculateMessageCost');
const pricedKeys = () => [...new Set(priced.mock.calls.map(([key]) => key))];
const oneMillionInput = [{ usage: { input: MILLION, output: 0, cacheRead: 0, cacheCreation: 0 } }];

/** The estimate of the only stored row of a source, with the key it was priced by. */
function estimateOnly(provider: string, rows: ModelUsage[]) {
  expect(rows).toHaveLength(1);
  return {
    key: resolveProviderCatalogKey(provider, rows[0].model, pricing)?.key,
    usd: estimateUsageCost(provider, rows[0], pricing).usd,
  };
}

/** What Analytics shows for all the stored rows of a source. */
const estimateTotal = (provider: string, rows: ModelUsage[]) =>
  sumEstimates(rows.map((row) => estimateUsageCost(provider, row, pricing))).usd;

let dir: string;
beforeEach(() => {
  priced.mockClear();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pricing-agreement-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function copilotTranscript(model: string): string {
  const at = '2026-12-01T10:00:00.000Z';
  return [
    { type: 'user.message', id: 'u', timestamp: at, data: { content: 'q', messageId: 'u' } },
    {
      type: 'session.shutdown',
      id: 's',
      timestamp: at,
      data: {
        currentModel: model,
        modelMetrics: {
          [model]: {
            requests: { count: 1, cost: 0.33 },
            usage: {
              inputTokens: MILLION,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
            },
          },
        },
      },
    },
  ]
    .map((event) => JSON.stringify(event))
    .join('\n');
}

function devinExport(...models: string[]): string {
  const at = '2026-12-01T10:00:00Z';
  return JSON.stringify({
    schema_version: 'ATIF-v1.7',
    session_id: 's',
    steps: [
      { step_id: 1, timestamp: at, source: 'user', message: 'q' },
      ...models.map((model, i) => ({
        step_id: i + 2,
        timestamp: at,
        source: 'agent',
        model_name: model,
        message: 'a',
        metrics: { prompt_tokens: MILLION, completion_tokens: 0, cached_tokens: 0 },
      })),
    ],
  });
}

/** A conversation in agy's own folder layout, so the adapter reads it with its real readers. */
function agyConversation(gens: AgyFixtureGen[]) {
  const id = 'conv-1';
  const filePath = path.join(dir, 'conversations', `${id}.db`);
  const logs = path.join(dir, 'brain', id, '.system_generated', 'logs');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'transcript_full.jsonl'), '');
  createAntigravityFixtureDb(filePath, id, gens);
  return { filePath, providerName: 'agy', kind: 'db' as const, providerSessionId: id };
}

describe('Copilot', () => {
  it('parses a gpt-5.4-mini transcript at its own price and keeps the native cost apart', async () => {
    const raw = copilotTranscript('gpt-5.4-mini');
    const filePath = path.join(dir, 'events.jsonl');
    fs.writeFileSync(filePath, raw);
    const { metrics } = await parseCopilotJsonl(filePath, { pricingService: pricing });

    expect(metrics.costUsd).toBeCloseTo(0.75, 9);
    expect(metrics.nativeCost).toBe(0.33);
    const estimate = estimateOnly('copilot', extractCopilotUsage(raw).models);
    expect(pricedKeys()).toEqual([estimate.key]);
    expect(estimate.usd).toBeCloseTo(metrics.costUsd, 9);
  });

  it('calculateCost uses the Copilot rate where the generic entry has another one', () => {
    const adapter = new CopilotSessionReaderAdapter(pricing);
    expect(adapter.calculateCost(oneMillionInput, 'gpt-5.6-sol')).toBeCloseTo(4, 9);
  });
});

describe('Devin', () => {
  it.each([
    ['swe-1-7-medium', 'swe-1-7-medium', 0.5],
    ['claude-fable-5-1-xhigh', 'claude-fable-5-1', 10],
  ])('parses %s with the key %s', async (model, key, usd) => {
    const filePath = path.join(dir, 'export.json');
    const raw = devinExport(model);
    fs.writeFileSync(filePath, raw);
    const { metrics } = await parseDevinAtif(filePath, { pricingService: pricing });
    expect(metrics.costUsd).toBeCloseTo(usd, 9);
    expect(pricedKeys()).toEqual([key]);
    const estimate = estimateOnly('devin', extractDevinUsage(raw).models);
    expect(estimate.key).toBe(key);
    expect(estimate.usd).toBeCloseTo(usd, 9);
  });

  it('charges each model at its own rate', async () => {
    const filePath = path.join(dir, 'export.json');
    const raw = devinExport('swe-1-7-medium', 'claude-fable-5-1-xhigh');
    fs.writeFileSync(filePath, raw);
    const { metrics } = await parseDevinAtif(filePath, { pricingService: pricing });
    expect(metrics.costUsd).toBeCloseTo(10.5, 9);
    expect(estimateTotal('devin', extractDevinUsage(raw).models)).toBeCloseTo(10.5, 9);
  });

  it('calculateCost tries the exact variant before its family', () => {
    const adapter = new DevinSessionReaderAdapter(pricing);
    expect(adapter.calculateCost(oneMillionInput, 'swe-1-7-medium')).toBeCloseTo(0.5, 9);
    expect(pricedKeys()).toEqual(['swe-1-7-medium']);
  });
});

describe('agy', () => {
  const MODELS: [modelId: string, display: string, usd: number][] = [
    ['gemini-3.5-flash-lite', 'Gemini 3.5 Flash Lite (High)', 0.3],
    ['gemini-3-flash-a', 'Gemini 3.5 Flash (High)', 1.5],
    ['Gemini 3.5 Flash (High)', '', 1.5],
    ['gpt-oss-120b-medium', 'GPT-OSS 120B (Medium)', 0],
  ];

  it.each(MODELS)('getSummary prices %s (%s) at $%d', async (modelId, display, usd) => {
    const source = agyConversation([{ input: MILLION, output: 0, modelId, display }]);
    const { metrics, warnings } = await new AntigravitySessionReaderAdapter(pricing).getSummary(
      source,
    );
    expect(metrics.costUsd).toBeCloseTo(usd, 9);
    expect(warnings).toBeUndefined();
  });

  it.each(MODELS)(
    'the full session and the estimate price %s (%s) at $%d',
    async (modelId, display, usd) => {
      const source = agyConversation([{ input: MILLION, output: 0, modelId, display }]);
      const { metrics } = await new AntigravitySessionReaderAdapter(pricing).parseFullSession(
        source.filePath,
        source,
      );
      expect(metrics.costUsd).toBeCloseTo(usd, 9);
      const { models } = new AntigravityMetricsReader().readUsage(
        source.filePath,
        source.providerSessionId,
      );
      const estimate = estimateOnly('agy', models);
      expect(estimate.usd).toBeCloseTo(usd, 9);
      expect(pricedKeys()).toEqual(usd === 0 ? [] : [estimate.key]);
    },
  );

  const tokens = { input: 100_000, output: 1_000 };
  const flash = { ...tokens, modelId: 'gemini-3-flash-a', display: 'Gemini 3.5 Flash (High)' };
  const lite = { ...tokens, modelId: 'gemini-3.5-flash-lite', display: '' };
  const free = { ...tokens, modelId: 'gpt-oss-120b-medium', display: 'GPT-OSS 120B (Medium)' };
  const unpriced = { ...tokens, modelId: 'future-model', display: '' };
  const displayOnly = { ...flash, modelId: '' };
  const nameless = { ...tokens, modelId: '', display: '' };

  describe.each([
    [
      'getSummary',
      (source: ReturnType<typeof agyConversation>) =>
        new AntigravitySessionReaderAdapter(pricing).getSummary(source),
    ],
    [
      'the full session',
      (source: ReturnType<typeof agyConversation>) =>
        new AntigravitySessionReaderAdapter(pricing).parseFullSession(source.filePath, source),
    ],
  ])('%s with more than one model', (_view, read) => {
    it.each<[name: string, gens: AgyFixtureGen[], usd: number, estimated: number]>([
      ['the cheap model last', [flash, lite], 0.1915, 0.1915],
      ['the cheap model first', [lite, flash], 0.1915, 0.1915],
      ['a free model last', [flash, free], 0.159, 0.159],
      ['a generation with only a display name', [displayOnly, lite], 0.1915, 0.0325],
      ['a generation without a name', [nameless, flash, lite], 0.224, 0.1915],
    ])('charges each model at its own rate: %s', async (_name, gens, usd, estimated) => {
      const source = agyConversation(gens);
      const { metrics, warnings } = await read(source);
      expect(metrics.costUsd).toBeCloseTo(usd, 9);
      expect(warnings).toBeUndefined();
      const { models } = new AntigravityMetricsReader().readUsage(
        source.filePath,
        source.providerSessionId,
      );
      expect(estimateTotal('agy', models)).toBeCloseTo(estimated, 9);
    });

    it('charges the priced model and warns once about the unpriced one', async () => {
      const { metrics, warnings } = await read(agyConversation([unpriced, flash, unpriced]));
      expect(metrics.costUsd).toBeCloseTo(0.159, 9);
      expect(warnings).toEqual([
        'agy metrics: no pricing mapping for model "future-model" — cost reported as $0',
      ]);
    });

    it('takes the primary model and the context window from the last model', async () => {
      const { metrics } = await read(agyConversation([flash, free]));
      expect(metrics).toMatchObject({
        primaryModel: 'gpt-oss-120b-medium',
        contextWindowTokens: 131_072,
      });
    });
  });
});

describe('Codex', () => {
  const line = (type: string, payload: object) =>
    `${JSON.stringify({ timestamp: '2026-12-01T10:00:00.000Z', type, payload })}\n`;
  const turn = (model: string) => line('turn_context', { model });
  const response = (id: string) => line('response_item', { type: 'other', response_id: id });
  /** The usage of `n` requests of 100,000 input and 1,000 output tokens. */
  const usage = (n: number) => ({ input_tokens: n * 100_000, output_tokens: n * 1_000 });
  const record = (id: string, model: string, tokens: object = usage(1)) =>
    line('token_usage_record', { response_id: id, model, usage: tokens });
  const counter = (n: number) =>
    line('event_msg', { type: 'token_count', info: { total_token_usage: usage(n) } });
  const fork = line('session_meta', { id: 'child', forked_from_id: 'parent' });
  const parse = (filePath: string, options = {}) =>
    parseCodexJsonl(filePath, { pricingService: pricing, ...options });
  const merge = (total: UnifiedMetrics, slice: UnifiedMetrics) =>
    mergeMetrics(total, slice, { messageCount: 0, visibleContextTokens: 0, durationMs: 0 });
  /**
   * The usage read of the whole file. A stored run can wait for the counter of a pending record.
   * No usable amount counts as 0 here, as in the session views.
   */
  const estimate = (raw: string) => estimateTotal('codex', extractCodexUsage(raw).models) ?? 0;

  const [full, mini] = ['gpt-5.4', 'gpt-5.4-mini'];
  const ALLOCATED: [name: string, lines: string[], usd: number][] = [
    [
      'the second response reports another model',
      [
        turn(full),
        ...[response('r1'), record('r1', full), counter(1)],
        ...[response('r2'), record('r2', mini), counter(2)],
      ],
      0.3445,
    ],
    [
      'both responses report the model of the second turn',
      [turn(full), record('r1', mini), counter(1), turn(mini), record('r2', mini), counter(2)],
      0.159,
    ],
    ['counters only', [turn(full), counter(1), turn(mini), counter(2)], 0.3445],
    [
      'a counter without a record',
      [turn(full), record('r1', mini), counter(1), turn(mini), counter(2)],
      0.3445,
    ],
    [
      'a duplicate record id',
      [
        turn(full),
        ...[record('r1', full), record('r1', mini), counter(1)],
        ...[record('r2', full), counter(2)],
      ],
      0.3445,
    ],
    [
      'a response without its record',
      [turn(full), response('r1'), record('r1', mini), response('r2'), counter(1)],
      0.265,
    ],
    [
      'an incomplete record',
      [turn(full), record('r1', mini), counter(1), record('r2', mini, { input_tokens: 0 })],
      0.265,
    ],
    ['a record after its counter', [turn(full), counter(1), record('r1', mini)], 0.0795],
    [
      'only an unpriced model in late records',
      [
        turn(full),
        ...[counter(1), counter(2), counter(3)],
        ...['r1', 'r2', 'r3'].map((id) => record(id, 'unlisted-model')),
      ],
      0,
    ],
  ];
  // Analytics leaves some of these tokens without a model, so it shows less.
  const UNALLOCATED: [name: string, lines: string[], usd: number, estimated: number][] = [
    [
      'a counter reset',
      [turn(full), record('r1', mini), counter(1), counter(2), counter(1), counter(2)],
      1.06,
      0.795,
    ],
    ['a fork', [fork, turn(full), counter(1), turn(mini), counter(2)], 0.3445, 0.0795],
    [
      'tokens before the first turn context',
      [counter(1), turn(full), counter(2), turn(mini), counter(3)],
      0.6095,
      0.3445,
    ],
  ];

  it.each([
    ...ALLOCATED.map(([name, lines, usd]) => [name, lines, usd, usd] as const),
    ...UNALLOCATED,
  ])('a read split at any line costs the same as the full read: %s', async (...testCase) => {
    const [, lines, usd, estimated] = testCase;
    const filePath = path.join(dir, 'rollout.jsonl');
    const raw = lines.join('');
    fs.writeFileSync(filePath, raw);
    const { metrics } = await parse(filePath);
    expect(metrics.costUsd).toBeCloseTo(usd, 9);
    expect(estimate(raw)).toBeCloseTo(estimated, 9);
    const counted = extractCodexUsage(raw).continuity.at(-1)!.sum;
    expect(metrics.totalTokens).toBe(counted.input + counted.output);

    for (let split = 1; split < lines.length; split++) {
      const byteOffset = Buffer.byteLength(lines.slice(0, split).join(''));
      const first = await parse(filePath, { endByteOffset: byteOffset });
      const carried = first.endTokenSnapshot;
      // The same baseline twice, then no baseline: the prefix scan must build the same state.
      for (const baseline of [carried, carried, undefined]) {
        const second = await parse(filePath, { byteOffset, baseline });
        const merged = merge(first.metrics, second.metrics);
        expect(merged.costUsd).toBeCloseTo(usd, 9);
        expect(merged.totalTokens).toBe(metrics.totalTokens);
      }
    }
  });

  it.each(ALLOCATED)(
    'line by line, the session agrees with the usage read of the file: %s',
    async (_name, lines) => {
      const filePath = path.join(dir, 'rollout.jsonl');
      fs.writeFileSync(filePath, lines[0]);
      let last = await parse(filePath);
      let total = last.metrics;
      for (let end = 1; end < lines.length; end++) {
        fs.appendFileSync(filePath, lines[end]);
        last = await parse(filePath, {
          byteOffset: last.bytesRead,
          baseline: last.endTokenSnapshot,
        });
        total = merge(total, last.metrics);
        // The transcript events refuse a negative session cost.
        expect(total.costUsd).toBeGreaterThanOrEqual(0);
        expect(total.costUsd).toBeCloseTo(estimate(lines.slice(0, end + 1).join('')), 9);
      }
    },
  );

  /** The Map and Set entries that `run` iterates or copies. */
  async function visitedEntries(run: () => Promise<unknown>): Promise<number> {
    let visited = 0;
    const spies = [Map.prototype, Set.prototype].flatMap((prototype) =>
      ([Symbol.iterator, 'entries', 'keys', 'values', 'forEach'] as const).map((name) => {
        const original = Reflect.get(prototype, name) as (...args: unknown[]) => unknown;
        const counted = function (this: Map<unknown, unknown>, ...args: unknown[]) {
          visited += this.size;
          return original.apply(this, args);
        };
        Object.defineProperty(prototype, name, { value: counted, configurable: true });
        return () =>
          Object.defineProperty(prototype, name, { value: original, configurable: true });
      }),
    );
    try {
      await run();
    } finally {
      for (const restore of spies) restore();
    }
    return visited;
  }

  it.each([
    ['no usage', () => [line('event_msg', { type: 'task_complete' })]],
    ['one response', (n: number) => [record(`r${n + 1}`, full), counter(n + 1)]],
  ])('an append with %s does the same work after 1, 3 and 10 responses', async (_name, append) => {
    const visited: number[] = [];
    for (const n of [1, 3, 10]) {
      const filePath = path.join(dir, `rollout-${n}.jsonl`);
      const ids = Array.from({ length: n }, (_, i) => i + 1);
      const history = ids.flatMap((i) => [record(`r${i}`, full), counter(i)]);
      fs.writeFileSync(filePath, [turn(full), ...history].join(''));
      const { bytesRead: byteOffset, endTokenSnapshot: baseline } = await parse(filePath);
      fs.appendFileSync(filePath, append(n).join(''));
      visited.push(await visitedEntries(() => parse(filePath, { byteOffset, baseline })));
    }
    expect(visited).toEqual([visited[0], visited[0], visited[0]]);
  });

  it('starts two different parses from one baseline', async () => {
    const start = [turn(full), record('r1', full), counter(1)].join('');
    const read = async (name: string, lines: string[], options = {}) => {
      const filePath = path.join(dir, name);
      fs.writeFileSync(filePath, start + lines.join(''));
      return parse(filePath, options);
    };
    const first = await read('start.jsonl', []);
    const options = { byteOffset: first.bytesRead, baseline: first.endTokenSnapshot };
    const other = [record('r1', mini), record('r2', mini), counter(2)];
    const [a, b, again] = [
      await read('a.jsonl', [record('r2', full), counter(2)], options),
      await read('b.jsonl', other, options),
      await read('a.jsonl', [record('r2', full), counter(2)], options),
    ];
    const total = (slice: typeof a) => merge(first.metrics, slice.metrics).costUsd;
    expect(total(a)).toBeCloseTo(0.53, 9);
    expect(total(b)).toBeCloseTo(0.159, 9);
    expect(total(again)).toBeCloseTo(0.53, 9);
    const together = await Promise.all([
      read('a.jsonl', [record('r2', full), counter(2)], options),
      read('b.jsonl', other, options),
    ]);
    expect(together.map(total)).toEqual([total(a), total(b)]);
  });

  it('charges a session with one model exactly the price of its tokens', async () => {
    const filePath = path.join(dir, 'rollout.jsonl');
    const lines = [turn(full), record('r1', full), counter(1), record('r2', full), counter(3)];
    fs.writeFileSync(filePath, lines.join(''));
    const price = (n: number) => pricing.calculateMessageCost(full, n * 100_000, n * 1_000, 0, 0);
    const byteOffset = Buffer.byteLength(lines.slice(0, 3).join(''));
    expect((await parse(filePath)).metrics.costUsd).toBe(price(3));
    expect((await parse(filePath, { byteOffset })).metrics.costUsd).toBe(price(2));
  });
});

describe('Claude', () => {
  it('charges each model at its own rate, in a full read and split at any line', async () => {
    const request = (id: string, model: string, output: number) =>
      `${JSON.stringify({
        type: 'assistant',
        uuid: `${id}-${output}`,
        timestamp: '2026-12-01T10:00:00.000Z',
        requestId: id,
        message: {
          id,
          role: 'assistant',
          model,
          content: [{ type: 'text', text: 'a' }],
          usage: {
            input_tokens: 1_000,
            output_tokens: output,
            cache_read_input_tokens: 100_000,
            cache_creation_input_tokens: 10_000,
          },
        },
      })}\n`;
    const lines = [
      request('m1', 'claude-opus-4-6', 500),
      request('m1', 'claude-opus-4-6', 1_000),
      request('m2', 'claude-sonnet-4-6', 1_000),
    ];
    const raw = lines.join('');
    const filePath = path.join(dir, 'session.jsonl');
    fs.writeFileSync(filePath, raw);
    const adapter = new ClaudeSessionReaderAdapter(pricing);
    const { metrics } = await adapter.parseSessionFile(filePath);
    expect(metrics?.costUsd).toBeCloseTo(0.228, 9);
    expect(estimateTotal('claude', extractClaudeUsage(raw).models)).toBeCloseTo(0.228, 9);

    for (let split = 1; split < lines.length; split++) {
      const byteOffset = Buffer.byteLength(lines.slice(0, split).join(''));
      const first = await adapter.parseIncremental(filePath, { endByteOffset: byteOffset });
      const { continuationState } = first;
      const second = await adapter.parseIncremental(filePath, { byteOffset, continuationState });
      expect(first.metrics!.costUsd + second.metrics!.costUsd).toBeCloseTo(0.228, 9);
    }
  });
});

interface OpencodeTestStep {
  model?: string;
  cost?: number;
}

/** A session whose steps each use 100,000 input and 1,000 output tokens. */
function opencodeSession(layout: 'v1' | 'v2', steps: OpencodeTestStep[]) {
  const dbPath = path.join(dir, 'opencode.db');
  const id = 'ses_test';
  const tokens = { input: 100_000, output: 1_000, reasoning: 0, cache: { read: 0, write: 0 } };
  if (layout === 'v1') {
    createOpencodeFixtureDb(dbPath, [
      {
        id,
        messages: steps.map(({ model, cost }, i) => ({
          id: `m${i}`,
          timeCreated: i,
          data: { role: 'assistant', modelID: model, cost },
          parts: [{ id: `p${i}`, data: { type: 'step-finish', tokens, cost } }],
        })),
      },
    ]);
  } else {
    createOpencodeV2FixtureDb(dbPath, {
      projects: [V2_FIXTURE_PROJECT],
      sessions: [
        {
          id,
          projectId: V2_FIXTURE_PROJECT.id,
          directory: '/workspace/demo',
          timeCreated: 0,
          messages: steps.map(({ model, cost }, i) => ({
            id: `m${i}`,
            type: 'assistant',
            seq: i,
            timeCreated: i,
            data: { model: model && { id: model, providerID: 'demo' }, content: [], tokens, cost },
          })),
        },
      ],
    });
  }
  return { dbPath, id };
}

describe.each([
  ['v1', 'summary', OpencodeSqliteV1Reader],
  ['v1', 'full read', OpencodeSqliteV1Reader],
  ['v2', 'summary', OpencodeSqliteV2Reader],
  ['v2', 'full read', OpencodeSqliteV2Reader],
] as const)('OpenCode %s %s', (layout, view, Reader) => {
  const recorded = { model: 'unlisted-model', cost: 0.5 };

  it.each<[name: string, steps: OpencodeTestStep[], usd: number, estimated: number]>([
    ['two priced models', [{ model: 'gpt-5.4' }, { model: 'gpt-5.4-mini' }], 0.3445, 0.3445],
    [
      'an unpriced model with a recorded cost after a priced one',
      [{ model: 'gpt-5.4', cost: 9 }, recorded, recorded],
      1.265,
      0.265,
    ],
    [
      'an unpriced model with a recorded cost before a priced one',
      [recorded, { model: 'gpt-5.4', cost: 9 }],
      0.765,
      0.265,
    ],
    [
      'a step without a model goes to the primary model',
      [{}, { model: 'gpt-5.4' }, { model: 'gpt-5.4-mini' }],
      0.6095,
      0.3445,
    ],
  ])('charges each model at its own rate: %s', (_name, steps, usd, estimated) => {
    const { dbPath, id } = opencodeSession(layout, steps);
    const reader = new Reader(pricing);
    const { metrics } =
      view === 'summary' ? reader.readSummary(dbPath, id) : reader.readSession(dbPath, id).session;
    expect(metrics.costUsd).toBeCloseTo(usd, 9);
    expect(estimateTotal('opencode', readOpencodeUsage(dbPath, id).models)).toBeCloseTo(
      estimated,
      9,
    );
  });
});
