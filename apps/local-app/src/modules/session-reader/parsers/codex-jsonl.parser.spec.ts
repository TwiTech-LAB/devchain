import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PricingServiceInterface } from '../services/pricing.interface';
import { buildChunks } from '../builders/chunk-builder';
import { getHeaderTokens } from '../../../ui/utils/ai-group-enhancer';
import { estimateMessageTokens } from '../adapters/utils/estimate-content-tokens';

const mockLoggerWarn = jest.fn();
jest.mock('../../../common/logging/logger', () => ({
  createLogger: () => ({
    warn: mockLoggerWarn,
    debug: jest.fn(),
    info: jest.fn(),
    error: jest.fn(),
  }),
}));

// Must import parser after mock is set up (jest.mock is hoisted but this makes intent clear)
/* eslint-disable @typescript-eslint/no-require-imports */
const { parseCodexJsonl, extractCodexUsage, codexUsageAfter, readTokenSnapshotBeforeOffset } =
  require('./codex-jsonl.parser') as typeof import('./codex-jsonl.parser');
/* eslint-enable @typescript-eslint/no-require-imports */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Removed after each test: /tmp is on disk and kept for weeks, and two tests write 11 MB files.
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpFile(lines: object[]): string {
  const dir = makeTempDir('codex-parser-');
  const filePath = path.join(dir, 'rollout-test.jsonl');
  fs.writeFileSync(filePath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return filePath;
}

function sessionMeta(id = 'test-session-id'): object {
  return {
    timestamp: '2026-02-24T10:00:00.000Z',
    type: 'session_meta',
    payload: {
      id,
      cwd: '/home/user/project',
      cli_version: '0.77.0',
      source: 'Cli',
      model_provider: 'openai',
    },
  };
}

function turnContext(model = 'o3'): object {
  return {
    timestamp: '2026-02-24T10:00:01.000Z',
    type: 'turn_context',
    payload: { model, approval_policy: 'on-request' },
  };
}

function taskStarted(turnId = 'turn_001'): object {
  return {
    timestamp: '2026-02-24T10:00:02.000Z',
    type: 'event_msg',
    payload: { type: 'task_started', turn_id: turnId },
  };
}

function turnStarted(turnId = 'turn_002', ts = '2026-02-24T10:00:02.500Z'): object {
  return {
    timestamp: ts,
    type: 'event_msg',
    payload: { type: 'turn_started', turn_id: turnId },
  };
}

function userMessage(text: string, ts = '2026-02-24T10:00:03.000Z'): object {
  return {
    timestamp: ts,
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text }],
    },
  };
}

function assistantMessage(text: string, ts = '2026-02-24T10:00:05.000Z'): object {
  return {
    timestamp: ts,
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text }],
    },
  };
}

function reasoning(text: string, ts = '2026-02-24T10:00:04.000Z'): object {
  return {
    timestamp: ts,
    type: 'response_item',
    payload: {
      type: 'reasoning',
      summary: [{ type: 'summary_text', text }],
    },
  };
}

function functionCall(
  callId: string,
  name: string,
  args: Record<string, unknown>,
  ts = '2026-02-24T10:00:06.000Z',
): object {
  return {
    timestamp: ts,
    type: 'response_item',
    payload: {
      type: 'function_call',
      call_id: callId,
      name,
      arguments: JSON.stringify(args),
    },
  };
}

function functionCallOutput(
  callId: string,
  output: string,
  ts = '2026-02-24T10:00:07.000Z',
): object {
  return {
    timestamp: ts,
    type: 'response_item',
    payload: {
      type: 'function_call_output',
      call_id: callId,
      output,
    },
  };
}

function shellCall(callId: string, command: string[], ts = '2026-02-24T10:00:06.000Z'): object {
  return {
    timestamp: ts,
    type: 'response_item',
    payload: {
      type: 'local_shell_call',
      call_id: callId,
      status: 'completed',
      action: { type: 'exec', command },
    },
  };
}

/**
 * Build a Codex token_count event.
 * In real Codex format, input_tokens INCLUDES cached_input_tokens.
 * @param input - total input tokens (includes cached)
 * @param cached - cached input tokens (subset of input)
 * @param output - output tokens (including reasoning)
 */
function tokenCount(
  input: number,
  cached: number,
  output: number,
  ts = '2026-02-24T10:00:08.000Z',
): object {
  return {
    timestamp: ts,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: input,
          cached_input_tokens: cached,
          output_tokens: output,
          reasoning_output_tokens: 0,
          total_tokens: input + output,
        },
        model_context_window: 128000,
      },
    },
  };
}

function taskComplete(turnId = 'turn_001', ts = '2026-02-24T10:00:09.000Z'): object {
  return {
    timestamp: ts,
    type: 'event_msg',
    payload: { type: 'task_complete', turn_id: turnId },
  };
}

function turnComplete(turnId = 'turn_002', ts = '2026-02-24T10:00:09.500Z'): object {
  return {
    timestamp: ts,
    type: 'event_msg',
    payload: { type: 'turn_complete', turn_id: turnId },
  };
}

/** The event Codex writes when the user interrupts a turn (Esc); no task_complete follows. */
function turnAborted(turnId = 'turn_001', ts = '2026-02-24T10:00:09.000Z'): object {
  return {
    timestamp: ts,
    type: 'event_msg',
    payload: { type: 'turn_aborted', turn_id: turnId, reason: 'interrupted' },
  };
}

function compacted(message = 'Compacted context summary'): object {
  return {
    timestamp: '2026-02-24T10:01:00.000Z',
    type: 'compacted',
    payload: { message },
  };
}

function compactedNoMessage(ts = '2026-02-24T10:01:00.000Z'): object {
  return {
    timestamp: ts,
    type: 'compacted',
    payload: {},
  };
}

function contextCompacted(ts = '2026-02-24T10:01:00.000Z'): object {
  return {
    timestamp: ts,
    type: 'event_msg',
    payload: { type: 'context_compacted' },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('CodexJsonlParser', () => {
  // Only raw rollout lines retain both the request records and cumulative counters.
  const jsonl = (lines: object[]) => lines.map((line) => JSON.stringify(line)).join('\n');
  const usage = {
    input_tokens: 1518700,
    cached_input_tokens: 1431102,
    output_tokens: 6543,
    reasoning_output_tokens: 402,
    total_tokens: 1525243,
  };
  const record = {
    type: 'token_usage_record',
    payload: { response_id: 'one', model: 'actual', usage },
  };
  const counter = {
    type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: usage } },
  };

  it('counts a late counter once and reconciles request records against the endpoint', async () => {
    const before = [turnContext('selected'), record];
    const file = tmpFile(before);
    const first = await parseCodexJsonl(file);
    expect(first.metrics.totalTokens).toBe(0);
    fs.appendFileSync(file, jsonl([counter]) + '\n');
    const second = await parseCodexJsonl(file, {
      byteOffset: first.bytesRead,
      baseline: first.endTokenSnapshot,
    });
    const full = await parseCodexJsonl(file);
    const totals = { inputTokens: 87598, cacheReadTokens: 1431102, outputTokens: 6543 };
    expect(full.metrics).toMatchObject({ ...totals, totalTokens: 1525243 });
    expect(second.metrics.totalTokens).toBe(full.metrics.totalTokens);
    expect(await readTokenSnapshotBeforeOffset(file, full.bytesRead)).toMatchObject(totals);
    expect(extractCodexUsage(jsonl([...before, record, counter]))).toMatchObject({
      ok: true,
      limitations: [],
      models: [
        {
          model: 'actual',
          evidence: 'request',
          input: 87598,
          cacheRead: 1431102,
          output: 6543,
          requestCount: 1,
        },
      ],
    });
  });

  it('uses only turn contexts for a mix of recorded and unrecorded responses', () => {
    const before = [turnContext('selected'), record];
    expect(
      extractCodexUsage(
        jsonl([...before, counter, turnContext('next'), tokenCount(1518710, 1431102, 6545)]),
      ).models,
    ).toMatchObject([
      { model: 'selected', evidence: 'turn_context', input: 87598, output: 6543 },
      { model: 'next', evidence: 'turn_context', input: 10, output: 2 },
    ]);
  });

  it('keeps earlier intervals through a reset and resumes from the reset endpoint', async () => {
    const lines = [
      turnContext('A'),
      tokenCount(100, 20, 10),
      turnContext('B'),
      tokenCount(8, 3, 2),
      tokenCount(18, 6, 6),
    ];
    const file = tmpFile(lines);
    const result = extractCodexUsage(jsonl(lines));
    expect(result).toMatchObject({
      limitations: ['codex_interval_unallocated'],
      models: [
        { model: 'A', input: 80, cacheRead: 20, output: 10 },
        { model: '', evidence: 'none', input: 5, cacheRead: 3, output: 2 },
        { model: 'B', input: 7, cacheRead: 3, output: 4 },
      ],
    });
    expect(extractCodexUsage(jsonl(lines))).toEqual(result);
    const full = await parseCodexJsonl(file);
    expect(full.metrics.totalTokens).toBe(134);
    const prefix = await parseCodexJsonl(file, {
      endByteOffset: Buffer.byteLength(jsonl(lines.slice(0, 2)) + '\n'),
    });
    const tail = await parseCodexJsonl(file, {
      byteOffset: prefix.bytesRead,
      baseline: prefix.endTokenSnapshot,
    });
    expect(prefix.metrics.totalTokens + tail.metrics.totalTokens).toBe(full.metrics.totalTokens);
  });

  it('flags mismatched counters and ambiguous contexts without adjusting output', () => {
    const bad = { ...usage, total_tokens: 1 };
    const lines = [
      turnContext('A'),
      turnContext('B'),
      { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: bad } } },
    ];
    const result = extractCodexUsage(jsonl(lines));
    expect(result.models).toMatchObject([{ model: '', evidence: 'none', output: 6543 }]);
    expect(result.limitations).toEqual(
      expect.arrayContaining(['codex_total_mismatch', 'codex_interval_unallocated']),
    );
  });

  it('pins the first identity and accumulates unique child links across offset reads', async () => {
    const link = (id: string) => ({
      type: 'event_msg',
      payload: { type: 'item_completed', item: { agent_thread_id: id } },
    });
    const file = tmpFile([sessionMeta('root'), link('one')]);
    const first = await parseCodexJsonl(file);
    fs.appendFileSync(file, jsonl([sessionMeta('ancestor'), link('one'), link('two')]) + '\n');
    for (const opts of [
      {},
      { byteOffset: first.bytesRead },
      { byteOffset: first.bytesRead, baseline: first.endTokenSnapshot },
    ]) {
      const result = await parseCodexJsonl(file, opts);
      expect(result.sessionId).toBe('root');
      expect(result.endTokenSnapshot.childThreadIds).toEqual(['one', 'two']);
    }
  });

  it.each([{ history_base: 1 }, { forked_from_id: 'ancestor' }])(
    'leaves a fork’s first unanchored counter unallocated for %j',
    (payload) => {
      expect(
        extractCodexUsage(
          jsonl([{ type: 'session_meta', payload }, sessionMeta(), turnContext(), counter]),
        ).models[0].model,
      ).toBe('');
    },
  );

  // The summary keeps the readable endpoint; a usage read that skipped the torn counter would undercount.
  it.each([
    ['without a line end', ''],
    ['with a line end', '\n'],
  ])(
    'summarizes a rollout whose last counter is torn %s and fails its usage read',
    async (_name, end) => {
      const last = JSON.stringify(tokenCount(100, 0, 10));
      const complete = jsonl([turnContext('A'), tokenCount(40, 0, 4)]) + '\n';
      const raw = complete + last.slice(0, last.length / 2) + end;
      const file = path.join(makeTempDir('codex-parser-'), 'rollout-test.jsonl');
      fs.writeFileSync(file, raw);
      const result = await parseCodexJsonl(file);
      expect(result.metrics).toMatchObject({ inputTokens: 40, outputTokens: 4 });
      expect(extractCodexUsage(raw)).toMatchObject({ ok: false, models: [] });
      expect(extractCodexUsage(complete)).toMatchObject({ ok: true, models: [{ input: 40 }] });
    },
  );

  it('holds a response without a cumulative endpoint until its counter arrives', () => {
    expect(extractCodexUsage(jsonl([record]))).toMatchObject({ ok: false, models: [] });
  });

  // The suffix rule is pure; raw rollout lines are the cheapest input that builds its steps.
  describe('codexUsageAfter', () => {
    const response = (id: string) => ({
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', response_id: id, content: [] },
    });
    const request = (id: string, model: string, input: number, output: number) => ({
      type: 'token_usage_record',
      payload: { response_id: id, model, usage: { input_tokens: input, output_tokens: output } },
    });
    const position = (input: number, output: number) => ({
      input,
      output,
      cacheRead: 0,
      cacheWrite: 0,
    });
    const after = (lines: object[], at: ReturnType<typeof position> | null) =>
      codexUsageAfter(extractCodexUsage(jsonl(lines)).continuity, at);
    const reconciled = [
      turnContext('S'),
      response('a'),
      request('a', 'A', 100, 10),
      tokenCount(100, 0, 10),
    ];

    it('starts at the first matching point, so a later reset at that sum stays in the suffix', () => {
      const lines = [
        ...reconciled,
        tokenCount(0, 0, 0),
        response('b'),
        request('b', 'B', 20, 2),
        tokenCount(20, 0, 2),
      ];
      expect(after(lines, position(100, 10))).toMatchObject({
        unallocated: true,
        models: [
          { model: '', evidence: 'none', input: 0, output: 0 },
          { model: 'S', evidence: 'turn_context', input: 20, output: 2, requestCount: null },
        ],
      });
    });

    it('leaves records after the last counter pending', () => {
      const lines = [...reconciled, response('b'), request('b', 'B', 20, 2)];
      expect(extractCodexUsage(jsonl(lines)).models).toMatchObject([
        { model: 'S', evidence: 'turn_context' },
      ]);
      expect(after(lines, null)).toEqual({
        unallocated: false,
        models: [expect.objectContaining({ model: 'A', evidence: 'request', requestCount: 1 })],
      });
      expect(after([...lines, tokenCount(120, 0, 12)], position(100, 10))).toEqual({
        unallocated: false,
        models: [expect.objectContaining({ model: 'B', input: 20, output: 2, requestCount: 1 })],
      });
    });

    it('uses the interval rows when a record in the suffix is incomplete', () => {
      const incomplete = {
        type: 'token_usage_record',
        payload: { model: 'A', usage: { input_tokens: 0, output_tokens: 0 } },
      };
      const lines = [turnContext('S'), response('a'), request('a', 'A', 100, 10), incomplete];
      expect(after([...lines, tokenCount(100, 0, 10)], null)).toMatchObject({
        unallocated: false,
        models: [{ model: 'S', evidence: 'turn_context', input: 100, requestCount: null }],
      });
    });

    it('finds no suffix when no point has the running sum of the position', () => {
      const lines = [turnContext('S'), tokenCount(70, 0, 7), tokenCount(130, 0, 13)];
      expect(after(lines, position(100, 10))).toBeNull();
      expect(after(lines, position(130, 13))).toEqual({ models: [], unallocated: false });
    });
  });

  // The parser sees the original event types, before summaries and calls are folded.
  it.each([
    ['public heading', reasoning('**Checking    the build**'), 'Checking the build'],
    ['long heading', reasoning('**' + 'a'.repeat(79) + '📄extra**'), 'a'.repeat(79) + '📄'],
    [
      'malformed summary and raw content',
      {
        type: 'response_item',
        payload: {
          type: 'reasoning',
          summary: [null, { type: 'summary_text', text: 10 }],
          raw_content: '**Private**',
        },
      },
      undefined,
    ],
    ['summary prose', reasoning('Private summary with **bold** text'), undefined],
    ['inline bold text', reasoning('**A detail** about private data'), undefined],
    ['assistant text', assistantMessage('**Not a heading**'), undefined],
    ['function call', functionCall('1', 'read_file', { path: '/private' }), 'Reading files'],
    [
      'custom patch',
      {
        type: 'response_item',
        payload: { type: 'custom_tool_call', name: 'apply_patch', input: 'private' },
      },
      'Editing files',
    ],
    [
      'web search',
      { type: 'response_item', payload: { type: 'web_search_call', action: { query: 'private' } } },
      'Searching the web',
    ],
    [
      'unknown tool',
      { type: 'response_item', payload: { type: 'custom_tool_call', name: 'private' } },
      'Using a tool',
    ],
    [
      'MCP result',
      {
        type: 'event_msg',
        payload: { type: 'item_completed', item: { type: 'McpToolCall', tool: 'private' } },
      },
      'Using a tool',
    ],
    [
      'file change',
      {
        type: 'event_msg',
        payload: { type: 'item_completed', item: { type: 'FileChange', changes: 'private' } },
      },
      'Editing files',
    ],
  ] as const)('uses only status data for %s', async (_name, entry, expected) => {
    const result = await parseCodexJsonl(tmpFile([taskStarted(), entry]));
    expect(result.endTokenSnapshot.activity?.title).toBe(expected);
  });

  it('parses session metadata and extracts session ID', async () => {
    const file = tmpFile([sessionMeta('my-session-uuid'), turnContext()]);
    const result = await parseCodexJsonl(file);

    expect(result.sessionId).toBe('my-session-uuid');
  });

  it('parses a simple user → assistant exchange', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext(),
      taskStarted(),
      userMessage('Hello Codex'),
      assistantMessage('Hi! How can I help?'),
      taskComplete(),
    ]);

    const result = await parseCodexJsonl(file);

    expect(result.messages).toHaveLength(2);
    expect(result.messages[0].role).toBe('user');
    expect(result.messages[0].content[0]).toEqual({ type: 'text', text: 'Hello Codex' });
    expect(result.messages[1].role).toBe('assistant');
    expect(result.messages[1].content[0]).toEqual({ type: 'text', text: 'Hi! How can I help?' });
  });

  it('coalesces reasoning into assistant message', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext(),
      taskStarted(),
      userMessage('Fix the bug'),
      reasoning('Let me think about this...'),
      assistantMessage('I found the issue.'),
      taskComplete(),
    ]);

    const result = await parseCodexJsonl(file);

    expect(result.messages).toHaveLength(2);
    const assistant = result.messages[1];
    expect(assistant.role).toBe('assistant');
    expect(assistant.content).toHaveLength(2);
    expect(assistant.content[0]).toEqual({
      type: 'thinking',
      thinking: 'Let me think about this...',
    });
    expect(assistant.content[1]).toEqual({ type: 'text', text: 'I found the issue.' });
  });

  it('maps function_call and function_call_output to tool calls/results', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext(),
      taskStarted(),
      userMessage('Read the file'),
      functionCall('call_1', 'read_file', { path: '/tmp/test.txt' }),
      functionCallOutput('call_1', 'file contents here'),
      assistantMessage('The file contains...'),
      taskComplete(),
    ]);

    const result = await parseCodexJsonl(file);

    // The whole tool turn coalesces into ONE assistant message: user + assistant
    // (tool_call + folded result + final text). 2 messages, not 3 — a tool turn counts
    // as a single conversational turn (cross-provider invariant).
    expect(result.messages).toHaveLength(2);
    expect(result.metrics.messageCount).toBe(2);
    expect(result.messages.map((m) => m.role)).toEqual(['user', 'assistant']);

    // The single assistant carries the tool call AND its folded result.
    const assistant = result.messages[1];
    expect(assistant.toolCalls).toHaveLength(1);
    expect(assistant.toolCalls[0].name).toBe('read_file');
    expect(assistant.toolCalls[0].id).toBe('call_1');
    expect(assistant.toolResults).toHaveLength(1);
    expect(assistant.toolResults[0].toolCallId).toBe('call_1');
    expect(assistant.toolResults[0].content).toBe('file contents here');
    // Ordering preserved: tool_call → tool_result → final text.
    expect(assistant.content.map((b) => b.type)).toEqual(['tool_call', 'tool_result', 'text']);
    // No synthetic user-role tool-result message.
    expect(result.messages.filter((m) => m.role === 'user')).toHaveLength(1);
  });

  it('folds N tool calls + N results into one assistant turn (messageCount not inflated)', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext(),
      taskStarted(),
      userMessage('Do three things'),
      functionCall('call_1', 'read_file', { path: '/a' }),
      functionCall('call_2', 'read_file', { path: '/b' }),
      functionCall('call_3', 'read_file', { path: '/c' }),
      functionCallOutput('call_1', 'contents a'),
      functionCallOutput('call_2', 'contents b'),
      functionCallOutput('call_3', 'contents c'),
      assistantMessage('Done with all three'),
      taskComplete(),
    ]);

    const result = await parseCodexJsonl(file);

    // 2 messages: user + ONE coalesced assistant (3 tool calls + 3 results + final text).
    // The whole tool turn is a single conversational turn.
    expect(result.metrics.messageCount).toBe(2);
    expect(result.messages.map((m) => m.role)).toEqual(['user', 'assistant']);

    // All tool calls and results are preserved on the one assistant turn (no data loss).
    const assistant = result.messages[1];
    expect(assistant.toolCalls).toHaveLength(3);
    expect(assistant.toolResults).toHaveLength(3);
    expect(assistant.toolResults.map((r) => r.toolCallId)).toEqual(['call_1', 'call_2', 'call_3']);

    // No synthetic user-role tool-result message is emitted.
    expect(result.messages.filter((m) => m.role === 'user')).toHaveLength(1);

    // Tool result content blocks render within the assistant message; final text last.
    const toolResultBlocks = assistant.content.filter((b) => b.type === 'tool_result');
    expect(toolResultBlocks).toHaveLength(3);
    expect(assistant.content[assistant.content.length - 1]).toEqual({
      type: 'text',
      text: 'Done with all three',
    });
  });

  it('coalesces sequential tool rounds in one turn into a single assistant (Bug-A reopened)', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext(),
      taskStarted(),
      userMessage('Fix the bug'),
      assistantMessage('Let me check', '2026-02-24T10:00:04.000Z'),
      functionCall('call_1', 'read_file', { path: 'src/index.ts' }, '2026-02-24T10:00:05.000Z'),
      functionCallOutput('call_1', 'file contents', '2026-02-24T10:00:06.000Z'),
      assistantMessage('Found it, applying fix', '2026-02-24T10:00:07.000Z'),
      functionCall('call_2', 'write_file', { path: 'src/index.ts' }, '2026-02-24T10:00:08.000Z'),
      functionCallOutput('call_2', 'ok', '2026-02-24T10:00:09.000Z'),
      assistantMessage('All done', '2026-02-24T10:00:10.000Z'),
      taskComplete(),
    ]);

    const result = await parseCodexJsonl(file);

    // 2 messages: user + ONE coalesced assistant spanning BOTH rounds (was 4 pre-fix).
    // A tool-using turn = a single conversational turn regardless of round count.
    expect(result.metrics.messageCount).toBe(2);
    expect(result.messages.map((m) => m.role)).toEqual(['user', 'assistant']);

    const assistant = result.messages[1];
    // Both rounds' calls + results land on the one assistant.
    expect(assistant.toolCalls.map((c) => c.id)).toEqual(['call_1', 'call_2']);
    expect(assistant.toolResults.map((r) => r.toolCallId)).toEqual(['call_1', 'call_2']);
    // Ordering preserved across rounds: text → call → result → text → call → result → text.
    expect(assistant.content.map((b) => b.type)).toEqual([
      'text',
      'tool_call',
      'tool_result',
      'text',
      'tool_call',
      'tool_result',
      'text',
    ]);
    // No synthetic user-role tool-result message.
    expect(result.messages.filter((m) => m.role === 'user')).toHaveLength(1);
  });

  it('does not double-count folded tool-result tokens in visibleContextTokens (open buffer)', async () => {
    // Regression: sequential tool rounds coalesce into ONE still-open assistant buffer. The
    // mid-turn flushPendingToolResults folds each round's result into that OPEN buffer; the
    // whole coalesced content is then counted once when flushAssistantBuffer runs. Counting
    // the tool-result tokens again at fold time inflated visibleContextTokens (double-count).
    const file = tmpFile([
      sessionMeta(),
      turnContext(),
      taskStarted(),
      userMessage('Fix the bug'),
      assistantMessage('Let me check', '2026-02-24T10:00:04.000Z'),
      functionCall('call_1', 'read_file', { path: 'src/index.ts' }, '2026-02-24T10:00:05.000Z'),
      functionCallOutput('call_1', 'file contents here', '2026-02-24T10:00:06.000Z'),
      assistantMessage('Found it, applying fix', '2026-02-24T10:00:07.000Z'),
      functionCall('call_2', 'write_file', { path: 'src/index.ts' }, '2026-02-24T10:00:08.000Z'),
      functionCallOutput('call_2', 'ok', '2026-02-24T10:00:09.000Z'),
      assistantMessage('All done', '2026-02-24T10:00:10.000Z'),
      taskComplete(),
    ]);

    const result = await parseCodexJsonl(file);

    // No compaction, no sidechain → visibleContextTokens MUST equal the token estimate of the
    // actual (de-duplicated) message content. A double-count would make it strictly larger.
    const expectedTokens = estimateMessageTokens(result.messages.flatMap((m) => m.content));
    expect(result.metrics.visibleContextTokens).toBe(expectedTokens);
  });

  it('over-merge guard: a real user prompt ends the turn even without turn_complete (unframed)', async () => {
    // Two separate user exchanges, NO turn_complete framing (unframed transcript). The
    // user-message flush must terminate the first turn so we get 4 messages, not a single
    // over-merged assistant.
    const file = tmpFile([
      sessionMeta(),
      turnContext(),
      userMessage('First question', '2026-02-24T10:00:00.000Z'),
      assistantMessage('Let me look', '2026-02-24T10:00:01.000Z'),
      functionCall('call_1', 'read_file', { path: '/a' }, '2026-02-24T10:00:02.000Z'),
      functionCallOutput('call_1', 'contents a', '2026-02-24T10:00:03.000Z'),
      assistantMessage('First answer', '2026-02-24T10:00:04.000Z'),
      userMessage('Second question', '2026-02-24T10:00:05.000Z'),
      assistantMessage('Second answer', '2026-02-24T10:00:06.000Z'),
    ]);

    const result = await parseCodexJsonl(file);

    // user, assistant(round folded), user, assistant — two turns, each ends at the prompt.
    expect(result.metrics.messageCount).toBe(4);
    expect(result.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    // First assistant carries its tool call+result; no cross-turn fold into it afterwards.
    expect(result.messages[1].toolCalls).toHaveLength(1);
    expect(result.messages[1].toolResults).toHaveLength(1);
    expect(result.messages[1].toolResults[0].toolCallId).toBe('call_1');
    // Second assistant is a clean, separate turn (no leaked tool data).
    expect(result.messages[3].toolCalls).toHaveLength(0);
    expect(result.messages[3].toolResults).toHaveLength(0);
    expect(result.messages.filter((m) => m.role === 'user')).toHaveLength(2);
  });

  it('maps local_shell_call to tool call', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext(),
      taskStarted(),
      userMessage('List files'),
      shellCall('call_shell', ['bash', '-lc', 'ls -la']),
      assistantMessage('Here are the files'),
      taskComplete(),
    ]);

    const result = await parseCodexJsonl(file);

    const assistantWithTools = result.messages.find(
      (m) => m.role === 'assistant' && m.toolCalls.length > 0,
    );
    expect(assistantWithTools).toBeDefined();
    expect(assistantWithTools!.toolCalls[0].name).toBe('shell');
    expect(assistantWithTools!.toolCalls[0].input).toEqual({ command: 'bash -lc ls -la' });
  });

  it('extracts token metrics from token_count events (cumulative)', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext('o3'),
      taskStarted(),
      userMessage('Hello'),
      assistantMessage('Hi'),
      tokenCount(1000, 500, 200),
      taskComplete(),
    ]);

    const result = await parseCodexJsonl(file);

    expect(result.metrics.inputTokens).toBe(500);
    expect(result.metrics.cacheReadTokens).toBe(500);
    expect(result.metrics.outputTokens).toBe(200);
    expect(result.metrics.totalTokens).toBe(1200);
    expect(result.metrics.totalContextTokens).toBe(1200); // single snapshot fallback
    expect(result.metrics.contextWindowTokens).toBe(128000);
  });

  it('attaches per-turn usage to the single coalesced assistant of a turn', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext('o3'),
      taskStarted('turn_001'),
      userMessage('Start'),
      assistantMessage('First assistant response', '2026-02-24T10:00:04.000Z'),
      functionCall('call_1', 'read_file', { path: 'README.md' }, '2026-02-24T10:00:05.000Z'),
      functionCallOutput('call_1', 'ok', '2026-02-24T10:00:06.000Z'),
      assistantMessage('Final assistant response', '2026-02-24T10:00:07.000Z'),
      tokenCount(220, 20, 80, '2026-02-24T10:00:08.000Z'),
      taskComplete('turn_001', '2026-02-24T10:00:09.000Z'),
    ]);

    const result = await parseCodexJsonl(file);
    // The turn coalesces to ONE assistant carrying both texts; the turn usage lands on it.
    const assistants = result.messages.filter((m) => m.role === 'assistant');
    expect(assistants).toHaveLength(1);
    const assistant = assistants[0];
    const texts = assistant.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text);
    expect(texts).toEqual(['First assistant response', 'Final assistant response']);
    expect(assistant.usage).toEqual({
      input: 200,
      output: 80,
      cacheRead: 20,
      cacheCreation: 0,
    });
  });

  it('computes per-turn usage deltas correctly across multiple turns', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext('o3'),
      taskStarted('turn_001'),
      assistantMessage('Turn 1 assistant', '2026-02-24T10:00:03.000Z'),
      tokenCount(120, 20, 40, '2026-02-24T10:00:04.000Z'),
      taskComplete('turn_001', '2026-02-24T10:00:05.000Z'),
      taskStarted('turn_002'),
      assistantMessage('Turn 2 assistant', '2026-02-24T10:01:00.000Z'),
      tokenCount(300, 80, 95, '2026-02-24T10:01:01.000Z'),
      taskComplete('turn_002', '2026-02-24T10:01:02.000Z'),
    ]);

    const result = await parseCodexJsonl(file);
    const assistants = result.messages.filter((m) => m.role === 'assistant');

    expect(assistants).toHaveLength(2);
    expect(assistants[0].usage).toEqual({
      input: 100,
      output: 40,
      cacheRead: 20,
      cacheCreation: 0,
    });
    expect(assistants[1].usage).toEqual({
      input: 120,
      output: 55,
      cacheRead: 60,
      cacheCreation: 0,
    });
  });

  it('attaches usage during EOF drain when a turn remains open', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext('o3'),
      taskStarted('turn_001'),
      assistantMessage('Still working', '2026-02-24T10:00:03.000Z'),
      tokenCount(180, 30, 70, '2026-02-24T10:00:04.000Z'),
      // no task_complete (open turn)
    ]);

    const result = await parseCodexJsonl(file);
    const assistant = result.messages.find((m) => m.role === 'assistant');

    expect(assistant).toBeDefined();
    expect(assistant!.usage).toEqual({
      input: 150,
      output: 70,
      cacheRead: 30,
      cacheCreation: 0,
    });
    expect(result.metrics.isOngoing).toBe(true);
  });

  it('per-turn usage reflects last API call (not cumulative turn consumption) when multiple token_count events fire', async () => {
    // Simulates a turn with 3 tool-call round-trips, each producing a token_count event.
    // Cumulative totals grow: 50k → 101k → 153k input.
    // The header should show ~52k (last API call), not ~153k (total consumption).
    const file = tmpFile([
      sessionMeta(),
      turnContext('gpt-5.3-codex'),
      taskStarted('turn_001'),
      userMessage('Fix the bug'),
      assistantMessage('Let me check', '2026-02-24T10:00:04.000Z'),
      functionCall('call_1', 'read_file', { path: 'src/index.ts' }, '2026-02-24T10:00:05.000Z'),
      functionCallOutput('call_1', 'file contents', '2026-02-24T10:00:06.000Z'),
      // After 1st API call: cumulative input=50k (cache=5k)
      tokenCount(50000, 5000, 2000, '2026-02-24T10:00:06.500Z'),
      assistantMessage('Found it, applying fix', '2026-02-24T10:00:07.000Z'),
      functionCall('call_2', 'write_file', { path: 'src/index.ts' }, '2026-02-24T10:00:08.000Z'),
      functionCallOutput('call_2', 'ok', '2026-02-24T10:00:09.000Z'),
      // After 2nd API call: cumulative input=101k (cache=10k)
      tokenCount(101000, 10000, 5000, '2026-02-24T10:00:09.500Z'),
      assistantMessage('Fix applied, running tests', '2026-02-24T10:00:10.000Z'),
      functionCall('call_3', 'run_tests', {}, '2026-02-24T10:00:11.000Z'),
      functionCallOutput('call_3', 'all pass', '2026-02-24T10:00:12.000Z'),
      // After 3rd API call: cumulative input=153k (cache=15k)
      tokenCount(153000, 15000, 8000, '2026-02-24T10:00:12.500Z'),
      assistantMessage('All tests pass', '2026-02-24T10:00:13.000Z'),
      taskComplete('turn_001', '2026-02-24T10:00:14.000Z'),
    ]);

    const result = await parseCodexJsonl(file);
    // Find the LAST assistant message (usage is attached to it)
    const assistants = result.messages.filter((m) => m.role === 'assistant');
    const lastAssistant = assistants[assistants.length - 1];

    expect(lastAssistant.usage).toBeDefined();
    // Should reflect last API call delta (153k→101k), NOT total turn (153k→0).
    // input: (153000-15000) - (101000-10000) = 138000 - 91000 = 47000
    // output: 8000 - 5000 = 3000
    // cacheRead: 15000 - 10000 = 5000
    expect(lastAssistant.usage!.input).toBe(47000);
    expect(lastAssistant.usage!.output).toBe(3000);
    expect(lastAssistant.usage!.cacheRead).toBe(5000);
  });

  it('does not mutate prior assistant usage when a later turn has no assistant', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext('o3'),
      taskStarted('turn_001'),
      assistantMessage('Turn 1 response', '2026-02-24T10:00:03.000Z'),
      tokenCount(110, 10, 30, '2026-02-24T10:00:04.000Z'),
      taskComplete('turn_001', '2026-02-24T10:00:05.000Z'),
      taskStarted('turn_002'),
      userMessage('Turn 2 user only', '2026-02-24T10:01:00.000Z'),
      tokenCount(200, 50, 45, '2026-02-24T10:01:01.000Z'),
      taskComplete('turn_002', '2026-02-24T10:01:02.000Z'),
    ]);

    const result = await parseCodexJsonl(file);
    const assistants = result.messages.filter((m) => m.role === 'assistant');

    expect(assistants).toHaveLength(1);
    expect(assistants[0].usage).toEqual({
      input: 100,
      output: 30,
      cacheRead: 10,
      cacheCreation: 0,
    });
  });

  it('surfaces non-zero header tokens through parse -> buildChunks -> getHeaderTokens', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext('o3'),
      taskStarted('turn_001'),
      userMessage('Summarize'),
      assistantMessage('Summary ready', '2026-02-24T10:00:03.000Z'),
      tokenCount(160, 20, 50, '2026-02-24T10:00:04.000Z'),
      taskComplete('turn_001', '2026-02-24T10:00:05.000Z'),
    ]);

    const parsed = await parseCodexJsonl(file);
    const chunks = buildChunks(parsed.messages);
    const aiChunk = chunks.find((chunk) => chunk.type === 'ai');
    expect(aiChunk).toBeDefined();

    if (!aiChunk || aiChunk.type !== 'ai') {
      throw new Error('Expected an AI chunk from parsed Codex messages');
    }

    const header = getHeaderTokens(aiChunk);
    expect(header).toEqual({
      input: 140,
      output: 50,
      cacheRead: 20,
      cacheCreation: 0,
    });
    expect((header?.input ?? 0) + (header?.output ?? 0) + (header?.cacheRead ?? 0)).toBeGreaterThan(
      0,
    );
  });

  it('uses last token_count for final metrics (cumulative)', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext('o3'),
      taskStarted(),
      userMessage('Hello'),
      assistantMessage('Hi'),
      tokenCount(500, 200, 100),
      taskComplete(),
      taskStarted('turn_002'),
      userMessage('More', '2026-02-24T10:01:00.000Z'),
      assistantMessage('Sure', '2026-02-24T10:01:01.000Z'),
      tokenCount(1200, 800, 300, '2026-02-24T10:01:02.000Z'),
      taskComplete('turn_002', '2026-02-24T10:01:03.000Z'),
    ]);

    const result = await parseCodexJsonl(file);

    // Should use the LAST cumulative token_count
    expect(result.metrics.inputTokens).toBe(400);
    expect(result.metrics.cacheReadTokens).toBe(800);
    expect(result.metrics.outputTokens).toBe(300);
    expect(result.metrics.totalContextTokens).toBe(900); // (400+800+300) - (300+200+100)
  });

  it('emits delta token metrics for incremental parse with byteOffset', async () => {
    const initialLines = [
      sessionMeta(),
      turnContext('o3'),
      taskStarted(),
      userMessage('Hello'),
      assistantMessage('Hi'),
      tokenCount(1000, 500, 200),
      taskComplete(),
    ];
    const file = tmpFile(initialLines);
    const byteOffset = fs.statSync(file).size;

    const appendedLines = [
      taskStarted('turn_002'),
      userMessage('More work', '2026-02-24T10:01:00.000Z'),
      assistantMessage('Done', '2026-02-24T10:01:01.000Z'),
      tokenCount(1300, 650, 260, '2026-02-24T10:01:02.000Z'),
      taskComplete('turn_002', '2026-02-24T10:01:03.000Z'),
    ];
    fs.appendFileSync(file, appendedLines.map((l) => JSON.stringify(l)).join('\n') + '\n');

    const incremental = await parseCodexJsonl(file, { byteOffset });

    expect(incremental.metrics.inputTokens).toBe(150);
    expect(incremental.metrics.cacheReadTokens).toBe(150);
    expect(incremental.metrics.outputTokens).toBe(60);
    expect(incremental.metrics.totalTokens).toBe(360);
    expect(incremental.metrics.totalContextTokens).toBe(360);
    expect(incremental.metrics.visibleContextTokens).toBe(4); // "More work"(3) + "Done"(1)
  });

  it('incremental parse with nested open turns seeds correct stack depth', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext('o3'),
      taskStarted('turn_outer'),
      turnStarted('turn_inner'),
    ]);
    const initial = await parseCodexJsonl(file);
    const byteOffset = initial.bytesRead;

    const appendedLines = [
      assistantMessage('Nested inner response', '2026-02-24T10:01:00.000Z'),
      tokenCount(400, 100, 80, '2026-02-24T10:01:01.000Z'),
      turnComplete('turn_inner', '2026-02-24T10:01:02.000Z'),
      tokenCount(700, 250, 120, '2026-02-24T10:01:03.000Z'),
      taskComplete('turn_outer', '2026-02-24T10:01:04.000Z'),
    ];
    fs.appendFileSync(file, appendedLines.map((line) => JSON.stringify(line)).join('\n') + '\n');

    const incremental = await parseCodexJsonl(file, { byteOffset });
    const assistant = incremental.messages.find((m) => m.role === 'assistant');

    expect(assistant).toBeDefined();
    expect(assistant!.usage).toEqual({
      input: 300,
      output: 80,
      cacheRead: 100,
      cacheCreation: 0,
    });
    expect(incremental.metrics.isOngoing).toBe(false);
  });

  it('incremental split-turn parse -> buildChunks -> getHeaderTokens non-zero', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext('o3'),
      taskStarted('turn_001'),
      userMessage('Start'),
    ]);
    const initial = await parseCodexJsonl(file);
    const byteOffset = initial.bytesRead;

    const appendedLines = [
      assistantMessage('Split-turn summary', '2026-02-24T10:01:00.000Z'),
      tokenCount(1000, 500, 200, '2026-02-24T10:01:01.000Z'),
      taskComplete('turn_001', '2026-02-24T10:01:02.000Z'),
    ];
    fs.appendFileSync(file, appendedLines.map((line) => JSON.stringify(line)).join('\n') + '\n');

    const incremental = await parseCodexJsonl(file, { byteOffset });
    const assistant = incremental.messages.find((m) => m.role === 'assistant');
    expect(assistant).toBeDefined();
    expect(assistant!.usage).toEqual({
      input: 500,
      output: 200,
      cacheRead: 500,
      cacheCreation: 0,
    });

    const chunks = buildChunks(incremental.messages);
    const aiChunk = chunks.find((chunk) => chunk.type === 'ai');
    expect(aiChunk).toBeDefined();

    if (!aiChunk || aiChunk.type !== 'ai') {
      throw new Error('Expected an AI chunk from incremental split-turn parse');
    }

    const header = getHeaderTokens(aiChunk);
    expect(header).toEqual({
      input: 500,
      output: 200,
      cacheRead: 500,
      cacheCreation: 0,
    });
    expect(header).not.toBeNull();
    expect((header?.input ?? 0) + (header?.output ?? 0)).toBeGreaterThan(0);
  });

  it('returns totalContextTokens=0 when incremental slice has no token_count events', async () => {
    const initialLines = [
      sessionMeta(),
      turnContext('o3'),
      taskStarted(),
      userMessage('Hello'),
      assistantMessage('Hi'),
      tokenCount(100, 20, 30),
      taskComplete(),
    ];
    const file = tmpFile(initialLines);
    const byteOffset = fs.statSync(file).size;

    const appendedLines = [
      taskStarted('turn_002'),
      userMessage('User-only delta', '2026-02-24T10:01:00.000Z'),
      taskComplete('turn_002', '2026-02-24T10:01:01.000Z'),
    ];
    fs.appendFileSync(file, appendedLines.map((l) => JSON.stringify(l)).join('\n') + '\n');

    const incremental = await parseCodexJsonl(file, { byteOffset });

    expect(incremental.metrics.inputTokens).toBe(0);
    expect(incremental.metrics.cacheReadTokens).toBe(0);
    expect(incremental.metrics.outputTokens).toBe(0);
    expect(incremental.metrics.totalTokens).toBe(0);
    expect(incremental.metrics.totalContextTokens).toBe(0);
  });

  it('computes net delta when incremental section contains multiple cumulative token_count events', async () => {
    const initialLines = [
      sessionMeta(),
      turnContext('o3'),
      taskStarted(),
      userMessage('Hello'),
      assistantMessage('Hi'),
      tokenCount(100, 20, 30),
      taskComplete(),
    ];
    const file = tmpFile(initialLines);
    const byteOffset = fs.statSync(file).size;

    const appendedLines = [
      taskStarted('turn_002'),
      userMessage('Continue', '2026-02-24T10:01:00.000Z'),
      assistantMessage('Working', '2026-02-24T10:01:01.000Z'),
      tokenCount(120, 25, 35, '2026-02-24T10:01:02.000Z'),
      tokenCount(150, 40, 50, '2026-02-24T10:01:03.000Z'),
      taskComplete('turn_002', '2026-02-24T10:01:04.000Z'),
    ];
    fs.appendFileSync(file, appendedLines.map((l) => JSON.stringify(l)).join('\n') + '\n');

    const incremental = await parseCodexJsonl(file, { byteOffset });

    expect(incremental.metrics.inputTokens).toBe(30); // (150-40) - (100-20)
    expect(incremental.metrics.cacheReadTokens).toBe(20); // 40 - 20
    expect(incremental.metrics.outputTokens).toBe(20); // 50 - 30
    expect(incremental.metrics.totalTokens).toBe(70);
    expect(incremental.metrics.totalContextTokens).toBe(45); // (110+40+50) - (95+25+35)
  });

  it('uses baseline model for incremental cost when slice has no turn_context', async () => {
    const mockPricing: PricingServiceInterface = {
      calculateMessageCost: jest.fn().mockReturnValue(0.0123),
      getCatalogContextWindowSize: jest.fn().mockReturnValue(200_000),
      getContextWindowSize: jest.fn().mockReturnValue(200_000),
    };

    const initialLines = [
      sessionMeta(),
      turnContext('o3'),
      taskStarted(),
      userMessage('Start'),
      assistantMessage('Ack'),
      tokenCount(100, 20, 30),
      taskComplete(),
    ];
    const file = tmpFile(initialLines);
    const byteOffset = fs.statSync(file).size;

    const appendedLines = [
      assistantMessage('Continuing', '2026-02-24T10:01:00.000Z'),
      tokenCount(150, 30, 40, '2026-02-24T10:01:01.000Z'),
    ];
    fs.appendFileSync(file, appendedLines.map((l) => JSON.stringify(l)).join('\n') + '\n');

    const incremental = await parseCodexJsonl(file, { byteOffset, pricingService: mockPricing });

    expect(incremental.metrics.primaryModel).toBe('o3');
    expect(incremental.metrics.costUsd).toBe(0.0123);
    expect(mockPricing.calculateMessageCost).toHaveBeenCalledWith('o3', 40, 10, 10, 0);
  });

  it.each([
    {
      name: 'keeps incremental isOngoing=true when turn started before offset and not completed in slice',
      initialLines: [
        sessionMeta(),
        turnContext('o3'),
        taskStarted(),
        userMessage('Start'),
        assistantMessage('Working'),
        tokenCount(100, 20, 30),
        // no taskComplete before offset
      ],
      appendedLines: [
        assistantMessage('Still working', '2026-02-24T10:01:00.000Z'),
        tokenCount(110, 25, 34, '2026-02-24T10:01:01.000Z'),
        // still no taskComplete in slice
      ],
      expected: true,
    },
    {
      name: 'closes baseline-open turn when incremental slice contains task_complete only',
      initialLines: [
        sessionMeta(),
        turnContext('o3'),
        taskStarted(),
        userMessage('Start'),
        assistantMessage('Working'),
        tokenCount(100, 20, 30),
      ],
      appendedLines: [
        tokenCount(120, 25, 38, '2026-02-24T10:01:00.000Z'),
        taskComplete('turn_001', '2026-02-24T10:01:01.000Z'),
      ],
      expected: false,
    },
    {
      name: 'keeps isOngoing=false when turn completed before offset and no new task_started after offset',
      initialLines: [
        sessionMeta(),
        turnContext('o3'),
        taskStarted(),
        userMessage('Start'),
        assistantMessage('Done'),
        tokenCount(100, 20, 30),
        taskComplete(),
      ],
      appendedLines: [
        assistantMessage('Post-turn output', '2026-02-24T10:01:00.000Z'),
        tokenCount(120, 25, 38, '2026-02-24T10:01:01.000Z'),
      ],
      expected: false,
    },
  ])('$name', async ({ initialLines, appendedLines, expected }) => {
    const file = tmpFile(initialLines);
    const byteOffset = fs.statSync(file).size;
    fs.appendFileSync(file, appendedLines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const incremental = await parseCodexJsonl(file, { byteOffset });
    expect(incremental.metrics.isOngoing).toBe(expected);
  });

  it('ends an interrupted turn, so the next completion ends the session turn', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext('o3'),
      taskStarted('turn_001'),
      userMessage('Start'),
      turnAborted('turn_001', '2026-02-24T10:00:05.000Z'),
    ]);
    expect((await parseCodexJsonl(file)).metrics.isOngoing).toBe(false);

    fs.appendFileSync(
      file,
      [taskStarted('turn_002'), userMessage('Again'), taskComplete('turn_002')]
        .map((l) => JSON.stringify(l))
        .join('\n') + '\n',
    );
    expect((await parseCodexJsonl(file)).metrics.isOngoing).toBe(false);
  });

  it('counts an interrupted turn before the offset as ended', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext('o3'),
      taskStarted('turn_001'),
      userMessage('Start'),
      turnAborted('turn_001', '2026-02-24T10:00:05.000Z'),
    ]);
    const byteOffset = fs.statSync(file).size;
    fs.appendFileSync(
      file,
      [taskStarted('turn_002'), userMessage('Again'), taskComplete('turn_002')]
        .map((l) => JSON.stringify(l))
        .join('\n') + '\n',
    );

    const incremental = await parseCodexJsonl(file, { byteOffset });
    expect(incremental.metrics.isOngoing).toBe(false);
  });

  it('tracks multiple models across turns', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext('o3'),
      taskStarted(),
      userMessage('Hello'),
      assistantMessage('Hi'),
      taskComplete(),
      turnContext('gpt-4o'),
      taskStarted('turn_002'),
      userMessage('More', '2026-02-24T10:01:00.000Z'),
      assistantMessage('Sure', '2026-02-24T10:01:01.000Z'),
      taskComplete('turn_002', '2026-02-24T10:01:02.000Z'),
    ]);

    const result = await parseCodexJsonl(file);

    expect(result.metrics.primaryModel).toBe('gpt-4o');
    expect(result.metrics.modelsUsed).toEqual(expect.arrayContaining(['o3', 'gpt-4o']));
  });

  it('detects completed session when all turns complete', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext(),
      taskStarted(),
      userMessage('Hello'),
      assistantMessage('Hi'),
      taskComplete(),
    ]);

    const result = await parseCodexJsonl(file);

    expect(result.metrics.isOngoing).toBe(false);
  });

  it('handles compacted events as compact summary messages', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext(),
      taskStarted(),
      userMessage('Hello'),
      assistantMessage('Hi'),
      compacted('Summary of prior context'),
      userMessage('Continue', '2026-02-24T10:02:00.000Z'),
      assistantMessage('OK', '2026-02-24T10:02:01.000Z'),
      taskComplete('turn_001', '2026-02-24T10:02:02.000Z'),
    ]);

    const result = await parseCodexJsonl(file);

    const compactMsg = result.messages.find((m) => m.isCompactSummary);
    expect(compactMsg).toBeDefined();
    expect(compactMsg!.content[0]).toEqual({
      type: 'text',
      text: 'Summary of prior context',
    });
    expect(result.metrics.compactionCount).toBe(1);
    expect(result.metrics.visibleContextTokens).toBe(9); // summary(6) + continue(2) + ok(1)
  });

  it('resets visible context on context_compacted event', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext(),
      taskStarted(),
      userMessage('Before'),
      assistantMessage('Answer'),
      contextCompacted('2026-02-24T10:00:30.000Z'),
      userMessage('After', '2026-02-24T10:00:31.000Z'),
      assistantMessage('Ok', '2026-02-24T10:00:32.000Z'),
      taskComplete(),
    ]);

    const result = await parseCodexJsonl(file);
    expect(result.metrics.visibleContextTokens).toBe(3); // after(2) + ok(1)
  });

  it.each([
    ['explicit summary', compacted('Summary'), 2],
    ['fallback message', compactedNoMessage(), 5],
  ] as const)('resets visible context on compaction with %s', async (_name, event, expected) => {
    const file = tmpFile([
      sessionMeta(),
      turnContext(),
      taskStarted(),
      userMessage('Longer before'),
      assistantMessage('Also long before'),
      event,
      taskComplete(),
    ]);
    const result = await parseCodexJsonl(file);
    expect(result.metrics.visibleContextTokens).toBe(expected);
  });

  it('calculates duration from first to last timestamp', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext(),
      {
        timestamp: '2026-02-24T10:00:00.000Z',
        type: 'event_msg',
        payload: { type: 'task_started' },
      },
      userMessage('Hello', '2026-02-24T10:00:01.000Z'),
      assistantMessage('Hi', '2026-02-24T10:00:10.000Z'),
      taskComplete('turn_001', '2026-02-24T10:00:15.000Z'),
    ]);

    const result = await parseCodexJsonl(file);

    expect(result.metrics.durationMs).toBe(15_000);
  });

  it('chains parentId across messages', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext(),
      taskStarted(),
      userMessage('Hello'),
      assistantMessage('Hi'),
      taskComplete(),
    ]);

    const result = await parseCodexJsonl(file);

    expect(result.messages[0].parentId).toBeNull();
    expect(result.messages[1].parentId).toBe(result.messages[0].id);
  });

  it('skips developer/system role messages', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext(),
      taskStarted(),
      {
        timestamp: '2026-02-24T10:00:02.500Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: 'System prompt' }],
        },
      },
      userMessage('Hello'),
      assistantMessage('Hi'),
      taskComplete(),
    ]);

    const result = await parseCodexJsonl(file);

    // developer message should be skipped
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0].role).toBe('user');
    expect(result.messages[1].role).toBe('assistant');
  });

  it('skips malformed lines gracefully', async () => {
    const dir = makeTempDir('codex-parser-');
    const filePath = path.join(dir, 'rollout-test.jsonl');
    const lines = [
      JSON.stringify(sessionMeta()),
      'not valid json {{{',
      JSON.stringify(turnContext()),
      JSON.stringify(taskStarted()),
      '',
      JSON.stringify(userMessage('Hello')),
      JSON.stringify(assistantMessage('Hi')),
      JSON.stringify(taskComplete()),
    ];
    fs.writeFileSync(filePath, lines.join('\n') + '\n');

    const result = await parseCodexJsonl(filePath);

    expect(result.messages).toHaveLength(2);
    expect(result.messages[0].role).toBe('user');
  });

  it('skips unknown rollout line types gracefully', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext(),
      taskStarted(),
      userMessage('Hello'),
      {
        timestamp: '2026-02-24T10:00:04.000Z',
        type: 'future_unknown_type',
        payload: { data: 123 },
      },
      assistantMessage('Hi'),
      taskComplete(),
    ]);

    const result = await parseCodexJsonl(file);

    expect(result.messages).toHaveLength(2);
  });

  it('respects maxMessages option (stops reading after limit reached)', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext(),
      taskStarted(),
      userMessage('Hello'),
      assistantMessage('Hi'),
      userMessage('More', '2026-02-24T10:01:00.000Z'),
      assistantMessage('Sure', '2026-02-24T10:01:01.000Z'),
      taskComplete(),
    ]);

    const result = await parseCodexJsonl(file, { maxMessages: 2 });

    // maxMessages stops after processing the line that reaches the limit;
    // flushing may push multiple messages per line, so result is >= limit
    expect(result.messages.length).toBeGreaterThanOrEqual(2);
    expect(result.messages.length).toBeLessThan(4); // but not all 4
  });

  it('excludes tool calls when includeToolCalls is false', async () => {
    const file = tmpFile([
      sessionMeta(),
      turnContext(),
      taskStarted(),
      userMessage('Read file'),
      functionCall('call_1', 'read_file', { path: '/tmp/test.txt' }),
      functionCallOutput('call_1', 'file contents here'),
      assistantMessage('Done'),
      taskComplete(),
    ]);

    const result = await parseCodexJsonl(file, { includeToolCalls: false });

    const toolCallBlocks = result.messages.flatMap((m) =>
      m.content.filter((b) => b.type === 'tool_call'),
    );
    const toolResultBlocks = result.messages.flatMap((m) =>
      m.content.filter((b) => b.type === 'tool_result'),
    );
    const toolCalls = result.messages.flatMap((m) => m.toolCalls);
    const toolResults = result.messages.flatMap((m) => m.toolResults);

    expect(toolCallBlocks).toHaveLength(0);
    expect(toolResultBlocks).toHaveLength(0);
    expect(toolCalls).toHaveLength(0);
    expect(toolResults).toHaveLength(0);
  });

  it('calculates cost using pricing service', async () => {
    const mockPricing: PricingServiceInterface = {
      calculateMessageCost: jest.fn().mockReturnValue(0.05),
      getCatalogContextWindowSize: jest.fn().mockReturnValue(128000),
      getContextWindowSize: jest.fn().mockReturnValue(128000),
    };

    const file = tmpFile([
      sessionMeta(),
      turnContext('o3'),
      taskStarted(),
      userMessage('Hello'),
      assistantMessage('Hi'),
      tokenCount(1000, 500, 200),
      taskComplete(),
    ]);

    const result = await parseCodexJsonl(file, { pricingService: mockPricing });

    expect(result.metrics.costUsd).toBe(0.05);
    expect(mockPricing.calculateMessageCost).toHaveBeenCalledWith('o3', 500, 200, 500, 0);
  });

  it('returns empty messages and zero metrics for empty file', async () => {
    const dir = makeTempDir('codex-parser-');
    const filePath = path.join(dir, 'rollout-empty.jsonl');
    fs.writeFileSync(filePath, '');

    const result = await parseCodexJsonl(filePath);

    expect(result.messages).toHaveLength(0);
    expect(result.metrics.totalTokens).toBe(0);
    expect(result.metrics.durationMs).toBe(0);
    expect(result.metrics.isOngoing).toBe(false);
  });

  describe('warnings', () => {
    it('returns no warnings when all lines are under the size limit', async () => {
      const lines = [
        sessionMeta(),
        turnContext(),
        taskStarted(),
        userMessage('Hello'),
        assistantMessage('World'),
        taskComplete(),
      ];
      const filePath = tmpFile(lines);
      const result = await parseCodexJsonl(filePath);
      expect(result.warnings).toBeUndefined();
    });

    it('returns a warning when oversized lines are skipped', async () => {
      mockLoggerWarn.mockClear();
      const hugeText = 'X'.repeat(11 * 1024 * 1024);
      const lines = [
        sessionMeta(),
        turnContext(),
        taskStarted(),
        userMessage('Hello'),
        assistantMessage(hugeText),
        taskComplete(),
      ];
      const filePath = tmpFile(lines);
      const result = await parseCodexJsonl(filePath);
      // The oversized assistant line is skipped
      const assistantMsgs = result.messages.filter((m) => m.role === 'assistant');
      expect(assistantMsgs).toHaveLength(0);
      expect(result.warnings).toBeDefined();
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings![0]).toMatch(/Skipped 1 oversized line/);

      await parseCodexJsonl(filePath, { byteOffset: result.bytesRead });
      expect(mockLoggerWarn.mock.calls.map(([metadata]) => metadata)).toEqual([
        { filePath, lineBytes: expect.any(Number), byteOffset: expect.any(Number) },
        { filePath, lineBytes: expect.any(Number) },
      ]);
    });
  });

  it('parses lines >1MB but <10MB (previously skipped)', async () => {
    // Create a response_item with a ~2MB text block
    const largeText = 'B'.repeat(2 * 1024 * 1024);
    const lines = [
      sessionMeta(),
      turnContext(),
      taskStarted(),
      userMessage('Hello'),
      assistantMessage(largeText, '2026-02-24T10:00:06.000Z'),
      taskComplete(),
    ];

    const filePath = tmpFile(lines);
    const result = await parseCodexJsonl(filePath);

    // Should have both user and assistant messages
    expect(result.messages.length).toBeGreaterThanOrEqual(2);
    const assistantMsg = result.messages.find((m) => m.role === 'assistant');
    expect(assistantMsg).toBeDefined();
    // Verify the large content was actually parsed
    const textBlock = assistantMsg!.content.find((c) => c.type === 'text');
    expect(textBlock).toBeDefined();
    if (textBlock?.type === 'text') {
      expect(textBlock.text.length).toBeGreaterThan(2 * 1024 * 1024 - 1);
    }
  });
});

describe('parseCodexJsonl bounded incremental reads (endByteOffset)', () => {
  function rawFile(content: string): string {
    const dir = makeTempDir('codex-bounded-');
    const filePath = path.join(dir, 'rollout.jsonl');
    fs.writeFileSync(filePath, content);
    return filePath;
  }
  const serialize = (lines: object[]): string => lines.map((l) => JSON.stringify(l)).join('\n');
  const userCount = (messages: { role: string }[]): number =>
    messages.filter((m) => m.role === 'user').length;

  it('holds back an unterminated final line and advances the offset only to its start', async () => {
    const head =
      serialize([sessionMeta(), turnContext('o3'), taskStarted(), userMessage('first')]) + '\n';
    const partial = JSON.stringify(userMessage('second')); // no trailing newline yet
    const filePath = rawFile(head + partial);
    const size = fs.statSync(filePath).size;

    const first = await parseCodexJsonl(filePath, { byteOffset: 0, endByteOffset: size });
    expect(userCount(first.messages)).toBe(1);
    expect(first.bytesRead).toBe(Buffer.byteLength(head));
    expect(first.bytesRead).toBeLessThan(size);

    fs.appendFileSync(filePath, '\n');
    const size2 = fs.statSync(filePath).size;
    const second = await parseCodexJsonl(filePath, {
      byteOffset: first.bytesRead,
      endByteOffset: size2,
    });
    expect(userCount(second.messages)).toBe(1); // completed line read exactly once
    expect(second.bytesRead).toBe(size2);
  });

  it('never advances nextByteOffset past the file when the sole line lacks a newline', async () => {
    const filePath = rawFile(JSON.stringify(userMessage('only'))); // one unterminated line
    const size = fs.statSync(filePath).size;
    const result = await parseCodexJsonl(filePath, { byteOffset: 0, endByteOffset: size });
    expect(result.bytesRead).toBe(0);
    expect(result.bytesRead).toBeLessThanOrEqual(size);
  });

  it('consumes no bytes beyond the bound when the file has grown past the proven snapshot', async () => {
    const proven =
      serialize([sessionMeta(), turnContext('o3'), taskStarted(), userMessage('a')]) + '\n';
    const grown = JSON.stringify(userMessage('b')) + '\n';
    const filePath = rawFile(proven + grown);
    const bound = Buffer.byteLength(proven);

    const first = await parseCodexJsonl(filePath, { byteOffset: 0, endByteOffset: bound });
    expect(userCount(first.messages)).toBe(1);
    expect(first.bytesRead).toBe(bound); // stopped exactly at the proven snapshot

    const second = await parseCodexJsonl(filePath, {
      byteOffset: bound,
      endByteOffset: Buffer.byteLength(proven + grown),
    });
    expect(userCount(second.messages)).toBe(1); // withheld bytes arrive next pass, once
  });
});

describe('parseCodexJsonl carried token baseline (continuation state)', () => {
  function rawFile(content: string): string {
    const dir = makeTempDir('codex-baseline-');
    const filePath = path.join(dir, 'rollout.jsonl');
    fs.writeFileSync(filePath, content);
    return filePath;
  }

  // A fixture with two turns, two token_count events, and a model change between the turns.
  const fixtureLines: object[] = [
    sessionMeta(),
    turnContext('o3'),
    taskStarted('turn_001'),
    userMessage('Question one', '2026-02-24T10:00:03.000Z'),
    assistantMessage('Answer one', '2026-02-24T10:00:05.000Z'),
    tokenCount(1000, 200, 500, '2026-02-24T10:00:06.000Z'),
    taskComplete('turn_001', '2026-02-24T10:00:07.000Z'),
    turnContext('gpt-5-codex'), // model change
    taskStarted('turn_002'),
    userMessage('Question two', '2026-02-24T10:01:00.000Z'),
    assistantMessage('Answer two', '2026-02-24T10:01:02.000Z'),
    tokenCount(1600, 400, 800, '2026-02-24T10:01:03.000Z'),
    taskComplete('turn_002', '2026-02-24T10:01:04.000Z'),
  ];
  const serialized = fixtureLines.map((line) => JSON.stringify(line));
  const content = serialized.join('\n') + '\n';
  // Exclusive byte offset at the end of each line (a valid line boundary).
  const lineEnds: number[] = [];
  serialized.reduce((acc, line) => {
    const next = acc + Buffer.byteLength(line) + 1;
    lineEnds.push(next);
    return next;
  }, 0);

  it.each([
    { label: 'mid first turn (before the assistant / any token_count)', lineIndex: 3 },
    { label: 'across a token_count event', lineIndex: 5 },
    { label: 'across the model change', lineIndex: 7 },
    { label: 'across the second token_count', lineIndex: 11 },
  ])('a carried baseline is deep-equal to the prefix rescan: $label', async ({ lineIndex }) => {
    const filePath = rawFile(content);
    const cut = lineEnds[lineIndex];

    // The baseline the cache would carry: the end state of the parse that stopped at `cut`.
    const prefix = await parseCodexJsonl(filePath, { byteOffset: 0, endByteOffset: cut });
    const withBaseline = await parseCodexJsonl(filePath, {
      byteOffset: cut,
      baseline: prefix.endTokenSnapshot,
    });
    const withRescan = await parseCodexJsonl(filePath, { byteOffset: cut });

    expect(withBaseline.messages).toEqual(withRescan.messages);
    expect(withBaseline.metrics).toEqual(withRescan.metrics);
    expect(withBaseline.endTokenSnapshot).toEqual(withRescan.endTokenSnapshot);
    expect(withBaseline.bytesRead).toBe(withRescan.bytesRead);
  });

  it('does not open a prefix read stream when a baseline is provided', async () => {
    const filePath = rawFile(content);
    const cut = lineEnds[7];
    const prefix = await parseCodexJsonl(filePath, { byteOffset: 0, endByteOffset: cut });

    // The prefix rescan is the only read that opens the file at `start: 0`; the main read
    // opens at `start: cut`. Record the `start` of every stream the parser opens. The parser's
    // `import * as fs` delegates to the real module at call time, so patch that singleton (the
    // wrapped namespace's getter is non-configurable and cannot be spied directly).
    const realFs = jest.requireActual<typeof import('node:fs')>('node:fs');
    const originalCreateReadStream = realFs.createReadStream;
    const starts: (number | undefined)[] = [];
    const recordStart: typeof realFs.createReadStream = (streamPath, opts) => {
      starts.push((opts as { start?: number } | undefined)?.start);
      return originalCreateReadStream(streamPath as string, opts as never);
    };

    try {
      realFs.createReadStream = recordStart;

      starts.length = 0;
      await parseCodexJsonl(filePath, { byteOffset: cut, baseline: prefix.endTokenSnapshot });
      // Only the main read from `cut`; the prefix (start: 0) is never opened.
      expect(starts).not.toContain(0);

      starts.length = 0;
      await parseCodexJsonl(filePath, { byteOffset: cut });
      // Without a baseline the prefix IS rescanned from 0 (the once-per-full-parse fallback).
      expect(starts).toContain(0);
    } finally {
      realFs.createReadStream = originalCreateReadStream;
    }
  });
});
