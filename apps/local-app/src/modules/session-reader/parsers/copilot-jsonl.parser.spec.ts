import * as fs from 'node:fs';
import { readTurnSteps } from '../adapters/utils/turn-steps';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PricingServiceInterface } from '../services/pricing.interface';

const mockLoggerWarn = jest.fn();
jest.mock('../../../common/logging/logger', () => ({
  createLogger: () => ({
    warn: mockLoggerWarn,
    debug: jest.fn(),
    info: jest.fn(),
    error: jest.fn(),
  }),
}));

/* eslint-disable @typescript-eslint/no-require-imports */
const { parseCopilotJsonl, extractCopilotUsage, reconcileIntervals } =
  require('./copilot-jsonl.parser') as typeof import('./copilot-jsonl.parser');
/* eslint-enable @typescript-eslint/no-require-imports */

const FIXTURE_MULTITURN = path.join(__dirname, '../__fixtures__/copilot-events-multiturn.jsonl');
const FIXTURE_EMPTY_SHUTDOWN = path.join(
  __dirname,
  '../__fixtures__/copilot-events-empty-shutdown.jsonl',
);
const FIXTURE_SINGLTURN = path.join(__dirname, '../__fixtures__/copilot-events-singleturn.jsonl');

function writeTempJsonl(lines: object[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-test-'));
  const filePath = path.join(dir, 'events.jsonl');
  const content = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function cleanup(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
    fs.rmdirSync(path.dirname(filePath));
  } catch {
    // ignore
  }
}

const mockPricing: PricingServiceInterface = {
  calculateMessageCost: jest.fn().mockReturnValue(0.01),
  getCatalogContextWindowSize: jest.fn().mockReturnValue(200_000),
  getContextWindowSize: jest.fn().mockReturnValue(200_000),
};

// --- Synthetic event builders (mirror the real events.jsonl schema) ----------
function ev(
  type: string,
  data: Record<string, unknown>,
  opts: { ts?: string; id?: string } = {},
): object {
  return {
    type,
    data,
    id: opts.id ?? `${type}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: opts.ts ?? '2026-06-27T10:00:00.000Z',
    parentId: null,
  };
}

const sessionStart = ev('session.start', { sessionId: 'sid-1', version: 1 });
const modelChange = (m: string) => ev('session.model_change', { newModel: m });
const userMessage = (text: string, ts = '2026-06-27T10:00:01.000Z') =>
  ev('user.message', { content: text, messageId: `u-${text.slice(0, 3)}` }, { ts });
const turnStart = (ts = '2026-06-27T10:00:02.000Z') =>
  ev('assistant.turn_start', { turnId: '0', interactionId: 'i-1' }, { ts });
const turnEnd = (ts = '2026-06-27T10:00:03.000Z') =>
  ev('assistant.turn_end', { turnId: '0' }, { ts });
const assistantMessage = (
  content: string,
  opts: {
    model?: string;
    out?: number;
    toolRequests?: object[];
    reasoningText?: string;
    ts?: string;
  } = {},
) =>
  ev(
    'assistant.message',
    {
      messageId: 'm-1',
      model: opts.model ?? 'claude-haiku-4.5',
      content,
      toolRequests: opts.toolRequests ?? [],
      outputTokens: opts.out ?? 10,
      interactionId: 'i-1',
      turnId: '0',
      reasoningText: opts.reasoningText,
    },
    { ts: opts.ts ?? '2026-06-27T10:00:02.500Z' },
  );
const toolComplete = (
  callId: string,
  result: string,
  opts: { success?: boolean; ts?: string } = {},
) =>
  ev(
    'tool.execution_complete',
    {
      toolCallId: callId,
      interactionId: 'i-1',
      model: 'claude-haiku-4.5',
      success: opts.success ?? true,
      result: { content: result },
    },
    { ts: opts.ts ?? '2026-06-27T10:00:02.700Z' },
  );
const shutdown = (usage: {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  cost?: number;
  model?: string;
  /** Multiple model entries (overrides `model` for multi-model aggregation tests). */
  models?: Record<
    string,
    {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      reasoning?: number;
      cost?: number;
    }
  >;
  currentTokens?: number;
  systemTokens?: number;
  conversationTokens?: number;
  toolDefinitionsTokens?: number;
}) => {
  const primary = usage.model ?? 'claude-haiku-4.5';
  const modelMetrics = usage.models
    ? Object.fromEntries(
        Object.entries(usage.models).map(([m, u]) => [
          m,
          {
            requests: { count: 1, cost: u.cost ?? 0.33 },
            usage: {
              inputTokens: u.input ?? 0,
              outputTokens: u.output ?? 0,
              cacheReadTokens: u.cacheRead ?? 0,
              cacheWriteTokens: u.cacheWrite ?? 0,
              reasoningTokens: u.reasoning ?? 0,
            },
          },
        ]),
      )
    : {
        [primary]: {
          requests: { count: 1, cost: usage.cost ?? 0.33 },
          usage: {
            inputTokens: usage.input ?? 100,
            outputTokens: usage.output ?? 50,
            cacheReadTokens: usage.cacheRead ?? 0,
            cacheWriteTokens: usage.cacheWrite ?? 0,
            reasoningTokens: usage.reasoning ?? 0,
          },
        },
      };
  return ev('session.shutdown', {
    shutdownType: 'routine',
    currentModel: primary,
    modelMetrics,
    currentTokens: usage.currentTokens,
    systemTokens: usage.systemTokens,
    conversationTokens: usage.conversationTokens,
    toolDefinitionsTokens: usage.toolDefinitionsTokens,
  });
};

describe('CopilotJsonlParser', () => {
  describe('basic parsing', () => {
    it('parses a user + assistant turn into 2 messages', async () => {
      const filePath = writeTempJsonl([
        sessionStart,
        modelChange('auto'),
        ev('system.message', { role: 'system', content: 'sys-prompt' }),
        userMessage('Hello'),
        turnStart(),
        assistantMessage('Hi there', { out: 12 }),
        turnEnd(),
      ]);
      try {
        const result = await parseCopilotJsonl(filePath);
        expect(result.messages).toHaveLength(2);
        expect(result.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
        expect(result.messages[0].content[0]).toMatchObject({ type: 'text', text: 'Hello' });
        expect(
          result.messages[1].content.some((b) => b.type === 'text' && b.text === 'Hi there'),
        ).toBe(true);
        // System prompt is skipped (Claude/Codex precedent) — not counted as a turn.
        expect(result.messages.some((m) => m.role === 'system')).toBe(false);
      } finally {
        cleanup(filePath);
      }
    });

    it('chains parentId across conversational messages', async () => {
      const filePath = writeTempJsonl([
        userMessage('q'),
        turnStart(),
        assistantMessage('a'),
        turnEnd(),
      ]);
      try {
        const result = await parseCopilotJsonl(filePath);
        expect(result.messages[0].parentId).toBeNull();
        expect(result.messages[1].parentId).toBe(result.messages[0].id);
      } finally {
        cleanup(filePath);
      }
    });

    it('captures reasoningText as a thinking block before the answer', async () => {
      const filePath = writeTempJsonl([
        userMessage('q'),
        turnStart(),
        assistantMessage('Answer', { reasoningText: 'Let me think…', out: 5 }),
        turnEnd(),
      ]);
      try {
        const result = await parseCopilotJsonl(filePath);
        const asst = result.messages[1];
        const kinds = asst.content.map((b) => b.type);
        expect(kinds).toEqual(['thinking', 'text']);
        expect(asst.content[0]).toMatchObject({ type: 'thinking', thinking: 'Let me think…' });
      } finally {
        cleanup(filePath);
      }
    });
  });

  describe('tool calls and results', () => {
    const toolReq = {
      toolCallId: 'tc-1',
      name: 'bash',
      arguments: { command: 'ls' },
      type: 'function',
    };

    // The parser sees the MCP server field on the raw assistant tool request.
    it('keeps a bare MCP tool name even when it matches the built-in view tool', async () => {
      const filePath = writeTempJsonl([
        userMessage('Review this file'),
        turnStart(),
        assistantMessage('', {
          toolRequests: [
            {
              ...toolReq,
              name: 'view',
              mcpServerName: 'review',
              mcpToolName: 'view',
              arguments: { path: '/work/private.txt' },
            },
          ],
        }),
        turnEnd(),
      ]);
      try {
        const { messages } = await parseCopilotJsonl(filePath);
        expect(readTurnSteps(messages, 'copilot')).toEqual([{ toolCallId: 'tc-1', label: 'view' }]);
      } finally {
        cleanup(filePath);
      }
    });

    it('coalesces a tool turn into ONE assistant (call + result + final text)', async () => {
      const filePath = writeTempJsonl([
        userMessage('list files'),
        turnStart(),
        assistantMessage('', { out: 30, toolRequests: [toolReq] }),
        ev('tool.execution_start', {
          toolCallId: 'tc-1',
          toolName: 'bash',
          arguments: { command: 'ls' },
        }),
        toolComplete('tc-1', 'file1\nfile2'),
        turnEnd(),
        ev('assistant.turn_start', { turnId: '1', interactionId: 'i-1' }),
        assistantMessage('Done', { out: 8 }),
        ev('assistant.turn_end', { turnId: '1' }, { ts: '2026-06-27T10:00:04.000Z' }),
      ]);
      try {
        const result = await parseCopilotJsonl(filePath);
        // user + ONE coalesced assistant (the whole tool interaction) = 2.
        expect(result.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
        expect(result.metrics.messageCount).toBe(2);
        const asst = result.messages[1];
        expect(asst.toolCalls.map((c) => c.id)).toEqual(['tc-1']);
        expect(asst.toolResults.map((r) => r.toolCallId)).toEqual(['tc-1']);
        // Per-turn usage sums outputTokens across the coalesced messages.
        expect(asst.usage).toEqual({ input: 0, output: 38, cacheRead: 0, cacheCreation: 0 });
      } finally {
        cleanup(filePath);
      }
    });

    it('marks tool results as error when success=false', async () => {
      const filePath = writeTempJsonl([
        userMessage('q'),
        turnStart(),
        assistantMessage('', { toolRequests: [toolReq] }),
        toolComplete('tc-1', 'boom', { success: false }),
        turnEnd(),
      ]);
      try {
        const result = await parseCopilotJsonl(filePath);
        expect(result.messages[1].toolResults[0].isError).toBe(true);
      } finally {
        cleanup(filePath);
      }
    });
  });

  describe('metrics (authoritative shutdown)', () => {
    it('uses session.shutdown.modelMetrics as authoritative totals', async () => {
      const filePath = writeTempJsonl([
        userMessage('q'),
        turnStart(),
        assistantMessage('a', { out: 50 }),
        turnEnd(),
        shutdown({
          input: 1000,
          output: 50,
          cacheRead: 20,
          cacheWrite: 5,
          reasoning: 7,
          cost: 0.33,
          currentTokens: 1075,
          systemTokens: 500,
          conversationTokens: 60,
          toolDefinitionsTokens: 515,
        }),
      ]);
      try {
        const result = await parseCopilotJsonl(filePath, { pricingService: mockPricing });
        expect(result.metrics.inputTokens).toBe(975);
        expect(result.metrics.outputTokens).toBe(50); // does NOT add reasoning (⊂ output)
        expect(result.metrics.cacheReadTokens).toBe(20);
        expect(result.metrics.cacheCreationTokens).toBe(5);
        expect(result.metrics.isOngoing).toBe(false);
        expect(result.metrics.primaryModel).toBe('claude-haiku-4.5');
        // Context-window breakdown captured.
        expect(result.metrics.totalContextTokens).toBe(1075);
        expect(result.metrics.contextBreakdown).toEqual({
          system: 500,
          conversation: 60,
          toolDefinitions: 515,
        });
        // Copilot native request cost preserved alongside USD.
        expect(result.metrics.nativeCost).toBe(0.33);
      } finally {
        cleanup(filePath);
      }
    });

    it('prices PER MODEL across a mixed-model shutdown (no single collapsed call)', async () => {
      const filePath = writeTempJsonl([
        userMessage('q'),
        turnStart(),
        assistantMessage('a', { model: 'claude-haiku-4.5' }),
        turnEnd(),
        shutdown({
          model: 'claude-haiku-4.5',
          models: {
            'claude-haiku-4.5': { input: 100, output: 10, cost: 0.1 },
            'gpt-5-mini': { input: 200, output: 20, cost: 0.2 },
          },
        }),
      ]);
      (mockPricing.calculateMessageCost as jest.Mock).mockClear();
      try {
        const result = await parseCopilotJsonl(filePath, { pricingService: mockPricing });
        // Aggregated across both models.
        expect(result.metrics.inputTokens).toBe(300);
        expect(result.metrics.outputTokens).toBe(30);
        expect(result.metrics.modelsUsed).toEqual(
          expect.arrayContaining(['claude-haiku-4.5', 'gpt-5-mini']),
        );
        // Priced once per model key (mapped via copilot-model-pricing), not collapsed into one call.
        expect(mockPricing.calculateMessageCost).toHaveBeenCalledTimes(2);
        const pricedModels = (mockPricing.calculateMessageCost as jest.Mock).mock.calls.map(
          (c) => c[0],
        );
        expect(pricedModels).toEqual(expect.arrayContaining(['claude-haiku-4-5', 'gpt-5-mini']));
        // Σ per-model USD cost (mock returns 0.01 each → 0.02); native amounts summed (0.1+0.2).
        expect(result.metrics.costUsd).toBeCloseTo(0.02, 5);
        expect(result.metrics.nativeCost).toBeCloseTo(0.3, 5);
      } finally {
        cleanup(filePath);
      }
    });
  });

  describe('metrics (partial / live, no shutdown)', () => {
    it('exposes per-turn outputTokens only and warns while running', async () => {
      const filePath = writeTempJsonl([
        userMessage('q'),
        turnStart(),
        assistantMessage('a', { out: 42 }),
        turnEnd(),
      ]);
      try {
        const result = await parseCopilotJsonl(filePath, { pricingService: mockPricing });
        expect(result.metrics.isOngoing).toBe(true);
        expect(result.metrics.outputTokens).toBe(42);
        // input/cache unknown mid-session → 0 WITH an explicit partial warning (honest).
        expect(result.metrics.inputTokens).toBe(0);
        expect(result.metrics.cacheReadTokens).toBe(0);
        expect(result.warnings?.some((w) => /Partial metrics/.test(w))).toBe(true);
      } finally {
        cleanup(filePath);
      }
    });

    it('NEVER reports a misleading $0 cost while running (output-only non-zero lower bound)', async () => {
      const filePath = writeTempJsonl([
        userMessage('q'),
        turnStart(),
        assistantMessage('a', { out: 42 }),
        turnEnd(),
      ]);
      try {
        const result = await parseCopilotJsonl(filePath, { pricingService: mockPricing });
        // Output-only lower-bound cost (mockPricing → 0.01); never $0 while there is output.
        expect(result.metrics.costUsd).toBeGreaterThan(0);
      } finally {
        cleanup(filePath);
      }
    });
  });

  describe('resume / multi-shutdown (SUM across runs)', () => {
    it('sums independent shutdowns across runs', async () => {
      const filePath = writeTempJsonl([
        userMessage('q1'),
        turnStart(),
        assistantMessage('a1', { out: 10 }),
        turnEnd(),
        shutdown({ input: 100, output: 10, cost: 0.1 }),
        ev('session.resume', { resumeTime: '2026-06-27T11:00:00.000Z' }),
        ev('system.message', { role: 'system', content: 'sys' }),
        userMessage('q2', '2026-06-27T11:00:01.000Z'),
        ev(
          'assistant.turn_start',
          { turnId: '0', interactionId: 'i-2' },
          { ts: '2026-06-27T11:00:02.000Z' },
        ),
        assistantMessage('a2', { out: 20, ts: '2026-06-27T11:00:03.000Z' }),
        ev('assistant.turn_end', { turnId: '0' }, { ts: '2026-06-27T11:00:04.000Z' }),
        shutdown({ input: 500, output: 20, cost: 0.2 }),
      ]);
      try {
        const result = await parseCopilotJsonl(filePath, { pricingService: mockPricing });
        // Both user turns present; system prompt skipped.
        expect(result.messages.map((m) => m.role)).toEqual([
          'user',
          'assistant',
          'user',
          'assistant',
        ]);
        // SUM across runs (600/30), NOT final-wins (500/20).
        expect(result.metrics.inputTokens).toBe(600);
        expect(result.metrics.outputTokens).toBe(30);
        // Native amounts also summed across runs (0.1 + 0.2).
        expect(result.metrics.nativeCost).toBeCloseTo(0.3, 5);
      } finally {
        cleanup(filePath);
      }
    });

    it('replaces live partials once a shutdown arrives', async () => {
      // Live parse (no shutdown): output-only partial.
      const livePath = writeTempJsonl([
        userMessage('q'),
        turnStart(),
        assistantMessage('a', { out: 40 }),
        turnEnd(),
      ]);
      // Same stream + authoritative shutdown.
      const donePath = writeTempJsonl([
        userMessage('q'),
        turnStart(),
        assistantMessage('a', { out: 40 }),
        turnEnd(),
        shutdown({ input: 900, output: 40, cacheRead: 100 }),
      ]);
      try {
        const live = await parseCopilotJsonl(livePath, { pricingService: mockPricing });
        const done = await parseCopilotJsonl(donePath, { pricingService: mockPricing });
        expect(live.metrics.isOngoing).toBe(true);
        expect(live.metrics.inputTokens).toBe(0);
        expect(live.warnings?.some((w) => /Partial/.test(w))).toBe(true);
        // Shutdown replaces partial: authoritative input/cache now present, no partial warning.
        expect(done.metrics.isOngoing).toBe(false);
        expect(done.metrics.inputTokens).toBe(800);
        expect(done.metrics.cacheReadTokens).toBe(100);
        expect(done.warnings ?? []).not.toContain(expect.stringMatching(/Partial/));
      } finally {
        cleanup(livePath);
        cleanup(donePath);
      }
    });
  });

  // The event stream determines which request rows a shutdown supersedes.
  it('keeps interval IDs and includes only the uncovered tail after resume', async () => {
    const lines = fs.readFileSync(FIXTURE_MULTITURN, 'utf8').trim().split('\n');
    const stops = lines.flatMap((line, i) =>
      JSON.parse(line).type === 'session.shutdown' ? [i] : [],
    );
    const full = extractCopilotUsage(lines.join('\n'));
    expect(full.continuity).toEqual({
      shutdownIds: stops.map((i) => JSON.parse(lines[i]).id),
      tailMessageIds: [],
      openEventIds: [],
      tailApiCallIds: [],
    });
    expect(full.intervals.map((i) => i.models)).toMatchObject([
      [
        {
          input: 9,
          output: 63,
          cacheRead: 0,
          cacheWrite: 15139,
          nativeAmount: 0.33,
          nativeUnit: 'copilot_requests_cost',
          recordedCostUsd: null,
          evidence: 'run_summary',
        },
      ],
      [
        {
          input: 13,
          output: 271,
          cacheRead: 30371,
          cacheWrite: 385,
          nativeAmount: 0.33,
          nativeUnit: 'copilot_requests_cost',
        },
      ],
    ]);
    for (const [index, stop] of stops.entries()) {
      const raw = lines.slice(0, stop);
      const usage = extractCopilotUsage(raw.join('\n'));
      expect(usage.intervals).toHaveLength(index);
      expect(usage.limitations).toEqual(['copilot_no_shutdown']);
      expect(usage.tail.map((t) => t.usage.output)).toEqual(index ? [263, 8] : [63]);
      expect(usage.continuity.tailMessageIds).toEqual(
        raw
          .slice(index ? stops[0] + 1 : 0)
          .map((l) => JSON.parse(l))
          .filter((e) => e.type === 'assistant.message')
          .map((e) => e.id),
      );
      expect(usage.models.at(-1)).toMatchObject({
        input: null,
        cacheRead: null,
        cacheWrite: null,
        output: index ? 271 : 63,
        nativeAmount: null,
        nativeUnit: null,
        evidence: 'request',
      });
      const file = writeTempJsonl(raw.map((l) => JSON.parse(l)));
      try {
        const result = await parseCopilotJsonl(file);
        expect(result.metrics).toMatchObject({
          inputTokens: index ? 9 : 0,
          outputTokens: index ? 334 : 63,
          isOngoing: true,
        });
        expect(result.warnings?.join(' ')).toMatch(/partial/i);
      } finally {
        cleanup(file);
      }
    }
  });

  // A resume with no reply yet still leaves its process run without a shutdown.
  it('reports a resume and turn start after the last shutdown as an uncovered run', async () => {
    const lines = fs.readFileSync(FIXTURE_MULTITURN, 'utf8').trim().split('\n');
    const events = lines.map((line) => JSON.parse(line) as { type: string; id: string });
    const firstStop = events.findIndex((e) => e.type === 'session.shutdown');
    const cut = events.findIndex((e, i) => i > firstStop && e.type === 'assistant.turn_start');
    const raw = lines.slice(0, cut + 1);
    const usage = extractCopilotUsage(raw.join('\n'));
    expect(usage).toMatchObject({
      ok: true,
      limitations: ['copilot_no_shutdown'],
      tail: [],
      continuity: {
        shutdownIds: [events[firstStop].id],
        tailMessageIds: [],
        openEventIds: events
          .slice(firstStop + 1, cut + 1)
          .filter((e) => e.type === 'session.resume' || e.type === 'assistant.turn_start')
          .map((e) => e.id),
      },
    });
    expect(usage.continuity.openEventIds).toHaveLength(2);
    for (const [end, ongoing] of [
      [cut + 1, true],
      [firstStop + 1, false],
    ] as const) {
      const file = writeTempJsonl(lines.slice(0, end).map((l) => JSON.parse(l)));
      try {
        const result = await parseCopilotJsonl(file);
        expect(result.metrics.isOngoing).toBe(ongoing);
        expect(result.metrics.inputTokens).toBe(9);
        expect(/partial/i.test(result.warnings?.join(' ') ?? '')).toBe(ongoing);
      } finally {
        cleanup(file);
      }
    }
  });

  // A shutdown without metrics cannot supersede its run's output, so a later shutdown keeps it.
  it.each([
    ['empty', (data: Record<string, unknown>) => ({ ...data, modelMetrics: {} })],
    ['absent', ({ modelMetrics: _omit, ...data }: Record<string, unknown>) => data],
  ])('keeps the known output of a shutdown with %s modelMetrics', async (_kind, strip) => {
    const events = fs
      .readFileSync(FIXTURE_EMPTY_SHUTDOWN, 'utf8')
      .trim()
      .split('\n')
      .map(
        (line) => JSON.parse(line) as { type: string; id: string; data: Record<string, unknown> },
      );
    const firstStop = events.findIndex((e) => e.type === 'session.shutdown');
    events[firstStop] = { ...events[firstStop], data: strip(events[firstStop].data) };
    const usage = extractCopilotUsage(events.map((e) => JSON.stringify(e)).join('\n'));
    const firstReply = events.find((e) => e.type === 'assistant.message')!;
    expect(usage.intervals).toMatchObject([
      {
        shutdownId: events[firstStop].id,
        sealed: [{ messageId: firstReply.id }],
        models: [
          {
            model: 'claude-haiku-4.5',
            evidence: 'request',
            input: null,
            output: 63,
            nativeUnit: null,
            nativeAmount: null,
          },
        ],
      },
      {
        models: [
          {
            evidence: 'run_summary',
            input: 13,
            output: 271,
            cacheRead: 30371,
            cacheWrite: 385,
            nativeAmount: 0.33,
            nativeUnit: 'copilot_requests_cost',
          },
        ],
      },
    ]);
    expect(usage.intervals[1].sealed).toBeUndefined();
    expect(usage.tail).toEqual([]);
    expect(usage.limitations).toEqual(['copilot_summary_empty']);
    // The resumed run's own replies (263 + 8) are covered by its shutdown, not added again.
    expect(usage.models.reduce((sum, row) => sum + (row.output ?? 0), 0)).toBe(63 + 271);
    // Same model, two evidence kinds: the summary row keeps its native unit, the sealed one none.
    expect(usage.models).toEqual([
      expect.objectContaining({
        model: 'claude-haiku-4.5',
        evidence: 'run_summary',
        input: 13,
        output: 271,
        cacheRead: 30371,
        cacheWrite: 385,
        requestCount: 2,
        nativeAmount: 0.33,
        nativeUnit: 'copilot_requests_cost',
      }),
      expect.objectContaining({
        model: 'claude-haiku-4.5',
        evidence: 'request',
        input: null,
        output: 63,
        cacheRead: null,
        cacheWrite: null,
        nativeAmount: null,
        nativeUnit: null,
      }),
    ]);

    const file = writeTempJsonl(events);
    try {
      const result = await parseCopilotJsonl(file, { pricingService: mockPricing });
      expect(result.metrics).toMatchObject({
        inputTokens: 13,
        outputTokens: 63 + 271,
        cacheReadTokens: 30371,
        cacheCreationTokens: 385,
        nativeCost: 0.33,
        isOngoing: false,
      });
      expect(result.warnings?.join(' ')).toMatch(/no model metrics/);
    } finally {
      cleanup(file);
    }

    // Before the resumed run ends, the sealed output stays and the new run stays ongoing.
    const resumed = events.slice(0, -1);
    const live = extractCopilotUsage(resumed.map((e) => JSON.stringify(e)).join('\n'));
    expect(live.limitations).toEqual(['copilot_no_shutdown', 'copilot_summary_empty']);
    expect(live.models.reduce((sum, row) => sum + (row.output ?? 0), 0)).toBe(63 + 263 + 8);
  });

  // A started interval whose shutdown reports no metrics has no total to replace its work, so the
  // run is partial even when no reply was written before the shutdown.
  describe('shutdown with no metrics before the first reply', () => {
    const measured = () => shutdown({ input: 900, output: 40, cacheRead: 100, cost: 0.5 });
    const closing = (kind: 'empty' | 'absent') =>
      ev('session.shutdown', kind === 'empty' ? { modelMetrics: {} } : {});

    it.each([
      ['empty', 'session.resume'],
      ['absent', 'session.resume'],
      ['empty', 'assistant.turn_start'],
      ['absent', 'assistant.turn_start'],
    ] as const)(
      'is partial with copilot_summary_empty and not ongoing (%s metrics, %s)',
      async (kind, opening) => {
        const events = [
          sessionStart,
          userMessage('q'),
          assistantMessage('a', { out: 40 }),
          measured(),
          ev(opening, {}),
          closing(kind),
        ];
        const usage = extractCopilotUsage(events.map((e) => JSON.stringify(e)).join('\n'));
        expect(usage.limitations).toEqual(['copilot_summary_empty']);

        const file = writeTempJsonl(events);
        try {
          const result = await parseCopilotJsonl(file, { pricingService: mockPricing });
          expect(result.metrics.isOngoing).toBe(false);
          expect(result.warnings?.join(' ')).toMatch(/no model metrics/);
        } finally {
          cleanup(file);
        }
      },
    );

    it('stays complete when the empty shutdown closes a session that never started a turn', () => {
      const events = [sessionStart, userMessage('q'), measured(), closing('empty')];
      const usage = extractCopilotUsage(events.map((e) => JSON.stringify(e)).join('\n'));
      expect(usage.limitations).toEqual([]);
    });

    it('seals complete when a measured shutdown covers the resumed run', () => {
      const events = [
        sessionStart,
        measured(),
        ev('session.resume', {}),
        ev('assistant.turn_start', {}),
        measured(),
      ];
      const usage = extractCopilotUsage(events.map((e) => JSON.stringify(e)).join('\n'));
      expect(usage.limitations).toEqual([]);
    });
  });

  it('keeps sealed output apart from an earlier same-model shutdown summary', async () => {
    const events = [
      sessionStart,
      userMessage('q'),
      assistantMessage('a', { out: 40 }),
      shutdown({ input: 900, output: 40, cacheRead: 100, cost: 0.5 }),
      ev('session.resume', {}),
      userMessage('r'),
      assistantMessage('b', { out: 25 }),
      ev('session.shutdown', { modelMetrics: {} }),
    ];
    const usage = extractCopilotUsage(events.map((e) => JSON.stringify(e)).join('\n'));
    expect(usage.limitations).toEqual(['copilot_summary_empty']);
    expect(usage.models).toEqual([
      expect.objectContaining({
        evidence: 'run_summary',
        input: 800,
        output: 40,
        cacheRead: 100,
        nativeAmount: 0.5,
        nativeUnit: 'copilot_requests_cost',
      }),
      expect.objectContaining({
        evidence: 'request',
        input: null,
        output: 25,
        cacheRead: null,
        nativeAmount: null,
        nativeUnit: null,
      }),
    ]);
    const file = writeTempJsonl(events);
    try {
      const result = await parseCopilotJsonl(file, { pricingService: mockPricing });
      expect(result.metrics).toMatchObject({
        inputTokens: 800,
        outputTokens: 65,
        cacheReadTokens: 100,
        nativeCost: 0.5,
        isOngoing: false,
      });
    } finally {
      cleanup(file);
    }
  });

  it('marks neither partial nor ongoing for a shutdown without metrics and without replies', async () => {
    const usage = extractCopilotUsage(
      [sessionStart, ev('session.shutdown', { modelMetrics: {} })]
        .map((e) => JSON.stringify(e))
        .join('\n'),
    );
    expect(usage).toMatchObject({ ok: true, limitations: [], models: [] });
    expect(usage.intervals[0].sealed).toEqual([]);
  });

  it('uses only model-level token details, preserves zero and ignores a record without usage', () => {
    const usage = extractCopilotUsage(
      [
        ev('session.usage_record', { inputTokens: 123 }),
        ev('session.shutdown', {
          tokenDetails: { input: { tokenCount: 555 } },
          modelMetrics: {
            a: {
              tokenDetails: { input: { tokenCount: 0 } },
              usage: { inputTokens: 9 },
              requests: { cost: 0 },
            },
            b: { usage: { inputTokens: 2, cacheReadTokens: 4, outputTokens: 0 } },
          },
        }),
      ]
        .map((e) => JSON.stringify(e))
        .join('\n'),
    );
    expect(usage.models).toMatchObject([
      { model: 'a', input: 0, output: null, nativeAmount: 0, cacheRead: null },
      {
        model: 'b',
        input: 0,
        output: 0,
        cacheRead: 4,
        nativeAmount: null,
        nativeUnit: 'copilot_requests_cost',
      },
    ]);
  });

  describe('calls a shutdown covers across a resume', () => {
    const call = (id: string, model: string, input: number, output: number) => [
      ev(
        'session.usage_record',
        {
          usage: {
            apiCallId: id,
            model,
            inputTokens: input,
            outputTokens: output,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        },
        { id: 'rec-' + id },
      ),
      ev('assistant.message', { apiCallId: id, model, outputTokens: output }, { id: 'msg-' + id }),
    ];
    const reply = (id: string, output: number) =>
      ev('assistant.message', { model: 'M', outputTokens: output }, { id });
    /** Rows of [requests.count (cost is the same), input, output]; an undefined count is omitted. */
    const stop = (id: string, rows: Record<string, [number | undefined, number, number]>) =>
      ev(
        'session.shutdown',
        {
          modelMetrics: Object.fromEntries(
            Object.entries(rows).map(([model, [n, input, output]]) => [
              model,
              {
                requests: n === undefined ? { cost: 1 } : { count: n, cost: n },
                usage: { inputTokens: input, outputTokens: output },
              },
            ]),
          ),
        },
        { id },
      );
    const resume = (id: string) => ev('session.resume', {}, { id });
    const usageOf = (events: object[]) =>
      extractCopilotUsage(events.map((e) => JSON.stringify(e)).join('\n'));

    it.each<[string, object[], Record<string, [number, number, number]>, object[]]>([
      [
        'gives no row to a model without new calls',
        call('n', 'N', 25, 2),
        { M: [1, 100, 2], N: [1, 25, 2] },
        [{ model: 'N', input: 25, output: 2, requestCount: 1, nativeAmount: 1 }],
      ],
      [
        'keeps an explicit zero of a new call',
        call('z', 'M', 0, 0),
        { M: [2, 100, 2] },
        [{ model: 'M', input: 0, output: 0, requestCount: 1, nativeAmount: 1 }],
      ],
    ])('a cumulative shutdown %s for a run copied before it', (_name, calls, rows, expected) => {
      const usage = usageOf([
        ...call('a', 'M', 100, 2),
        stop('s1', { M: [1, 100, 2] }),
        resume('r1'),
        ...calls,
        stop('s2', rows),
      ]);
      const copied = { shutdownIds: new Set(['s1']), call: () => false };
      expect(reconcileIntervals(usage.intervals, copied)).toEqual({
        rows: expected.map((e) => expect.objectContaining(e)),
        sealed: [],
        inseparable: false,
      });
      expect(usage.limitations).toEqual([]);
    });

    it.each([
      ['since the resume', 1, 7, [20], ['copilot_summary_empty']],
      ['of the interval', 2, 27, [], []],
      [
        'since the resume when it has no request count',
        undefined,
        7,
        [20],
        ['copilot_summary_empty'],
      ],
    ] as const)(
      'covers the calls %s',
      async (_name, requests, summaryOutput, sealed, limitations) => {
        const events = [
          reply('x', 20),
          resume('r1'),
          reply('y', 7),
          stop('s1', { M: [requests, 50, summaryOutput] }),
        ];
        const usage = usageOf(events);
        expect(usage.intervals[0].sealed?.map((c) => c.usage.output) ?? []).toEqual(sealed);
        expect(usage.limitations).toEqual(limitations);
        const file = writeTempJsonl(events);
        try {
          const result = await parseCopilotJsonl(file, { pricingService: mockPricing });
          // The interrupted process's 20 stays beside the shutdown that covers only its successor.
          expect(result.metrics).toMatchObject({
            inputTokens: 50,
            outputTokens: 27,
            isOngoing: false,
          });
          expect(/no model metrics/.test(result.warnings?.join(' ') ?? '')).toBe(
            limitations.length > 0,
          );
        } finally {
          cleanup(file);
        }
      },
    );
  });

  describe('real fixtures from S3', () => {
    it('parses the multi-turn fixture (2 user + coalesced assistants + tools + resume)', async () => {
      const result = await parseCopilotJsonl(FIXTURE_MULTITURN);
      // Turn 1: user + assistant("4"). Turn 2: user + coalesced assistant(tool call + result + "Count: 19").
      expect(result.messages.map((m) => m.role)).toEqual([
        'user',
        'assistant',
        'user',
        'assistant',
      ]);
      expect(result.metrics.messageCount).toBe(4);
      // Authoritative (both shutdowns summed across the resume): isOngoing false, model tracked.
      expect(result.metrics.isOngoing).toBe(false);
      expect(result.metrics.primaryModel).toBe('claude-haiku-4.5');

      expect(result.metrics.inputTokens).toBe(9 + 13);
      expect(result.metrics.outputTokens).toBe(63 + 271);
      // Native request cost summed across runs (0.33 + 0.33).
      expect(result.metrics.nativeCost).toBeCloseTo(0.66, 5);
      // Tool call + result landed on turn 2's coalesced assistant.
      const turn2 = result.messages[3];
      expect(turn2.toolCalls.length).toBeGreaterThanOrEqual(1);
      expect(turn2.toolResults.length).toBeGreaterThanOrEqual(1);
    });

    it('parses the single-turn fixture with a clean shutdown', async () => {
      const result = await parseCopilotJsonl(FIXTURE_SINGLTURN);
      expect(result.metrics.isOngoing).toBe(false);
      expect(result.metrics.primaryModel).toBeTruthy();
      expect(result.messages.length).toBeGreaterThanOrEqual(2);
    });
  });

  describe('error handling', () => {
    it.each([
      ['malformed JSON', ['not-valid-json{{{']],
      ['blank lines', ['', '  ']],
      ['unknown event', [JSON.stringify(ev('some.future.event', { foo: 'bar' }))]],
    ])('skips %s', async (_name, skipped) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-test-'));
      const filePath = path.join(dir, 'events.jsonl');
      fs.writeFileSync(
        filePath,
        [
          JSON.stringify(userMessage('hi')),
          ...skipped,
          JSON.stringify(assistantMessage('hey')),
        ].join('\n') + '\n',
        'utf8',
      );
      try {
        const result = await parseCopilotJsonl(filePath);
        expect(result.messages).toHaveLength(2);
      } finally {
        cleanup(filePath);
      }
    });
  });

  describe('incremental parsing', () => {
    it('parses from a byte offset (delta)', async () => {
      const filePath = writeTempJsonl([
        userMessage('q'),
        turnStart(),
        assistantMessage('a'),
        turnEnd(),
      ]);
      try {
        const full = await parseCopilotJsonl(filePath);
        expect(full.bytesRead).toBeGreaterThan(0);
        const inc = await parseCopilotJsonl(filePath, { byteOffset: full.bytesRead });
        expect(inc.messages).toHaveLength(0);
      } finally {
        cleanup(filePath);
      }
    });

    it('respects maxMessages limit', async () => {
      const filePath = writeTempJsonl([
        userMessage('q1'),
        turnStart(),
        assistantMessage('a1'),
        turnEnd(),
        userMessage('q2', '2026-06-27T10:00:10.000Z'),
        ev(
          'assistant.turn_start',
          { turnId: '0', interactionId: 'i-2' },
          { ts: '2026-06-27T10:00:11.000Z' },
        ),
        assistantMessage('a2', { ts: '2026-06-27T10:00:12.000Z' }),
      ]);
      try {
        const result = await parseCopilotJsonl(filePath, { maxMessages: 1 });
        expect(result.messages).toHaveLength(1);
      } finally {
        cleanup(filePath);
      }
    });
  });

  describe('oversized lines', () => {
    it('returns a warning when oversized lines are skipped', async () => {
      const huge = 'X'.repeat(11 * 1024 * 1024);
      const filePath = writeTempJsonl([
        userMessage('hi'),
        ev('assistant.message', {
          model: 'claude-haiku-4.5',
          content: huge,
          outputTokens: 1,
          toolRequests: [],
        }),
      ]);
      try {
        const result = await parseCopilotJsonl(filePath);
        expect(result.warnings).toBeDefined();
        expect(result.warnings?.some((w) => /oversized line/.test(w))).toBe(true);
      } finally {
        cleanup(filePath);
      }
    });
  });
});
