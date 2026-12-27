import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PricingServiceInterface } from '../services/pricing.interface';
import { readTurnSteps } from '../adapters/utils/turn-steps';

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
const { parseClaudeJsonl, extractClaudeUsage } =
  require('./claude-jsonl.parser') as typeof import('./claude-jsonl.parser');
/* eslint-enable @typescript-eslint/no-require-imports */

function writeTempJsonl(lines: object[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-test-'));
  const filePath = path.join(dir, 'test-session.jsonl');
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

// Fixture entries
const userEntry = {
  type: 'user',
  uuid: 'user-1',
  parentUuid: null,
  isSidechain: false,
  timestamp: '2026-01-01T10:00:00.000Z',
  message: { role: 'user', content: 'Hello Claude' },
};

const assistantEntry = {
  type: 'assistant',
  uuid: 'asst-1',
  parentUuid: 'user-1',
  isSidechain: false,
  timestamp: '2026-01-01T10:00:05.000Z',
  message: {
    role: 'assistant',
    model: 'claude-sonnet-4-6',
    content: [{ type: 'text', text: 'Hello! How can I help?' }],
    stop_reason: 'end_turn',
    usage: {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 20,
      cache_creation_input_tokens: 10,
    },
  },
};

const thinkingAssistantEntry = {
  type: 'assistant',
  uuid: 'asst-2',
  parentUuid: 'user-1',
  isSidechain: false,
  timestamp: '2026-01-01T10:00:10.000Z',
  message: {
    role: 'assistant',
    model: 'claude-sonnet-4-6',
    content: [
      { type: 'thinking', thinking: 'Let me reason about this...', signature: 'sig123' },
      { type: 'text', text: 'After thinking, here is my answer.' },
    ],
    stop_reason: 'end_turn',
    usage: {
      input_tokens: 200,
      output_tokens: 100,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  },
};

const toolUseAssistantEntry = {
  type: 'assistant',
  uuid: 'asst-tool',
  parentUuid: 'user-1',
  isSidechain: false,
  timestamp: '2026-01-01T10:00:15.000Z',
  message: {
    role: 'assistant',
    model: 'claude-sonnet-4-6',
    content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls -la' } }],
    stop_reason: 'tool_use',
    usage: {
      input_tokens: 150,
      output_tokens: 30,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  },
};

const toolResultUserEntry = {
  type: 'user',
  uuid: 'user-tool-result',
  parentUuid: 'asst-tool',
  isSidechain: false,
  isMeta: true,
  timestamp: '2026-01-01T10:00:16.000Z',
  message: {
    role: 'user',
    content: [
      {
        type: 'tool_result',
        tool_use_id: 'tool-1',
        content: [{ type: 'text', text: 'file1.txt\nfile2.txt' }],
        is_error: false,
      },
    ],
  },
};

const taskToolEntry = {
  type: 'assistant',
  uuid: 'asst-task',
  parentUuid: 'user-1',
  isSidechain: false,
  timestamp: '2026-01-01T10:00:20.000Z',
  message: {
    role: 'assistant',
    model: 'claude-sonnet-4-6',
    content: [
      {
        type: 'tool_use',
        id: 'task-1',
        name: 'Task',
        input: { description: 'Find files', subagent_type: 'Explore', prompt: 'Search codebase' },
      },
    ],
    stop_reason: 'tool_use',
    usage: {
      input_tokens: 180,
      output_tokens: 40,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  },
};

const imageAssistantEntry = {
  type: 'assistant',
  uuid: 'asst-img',
  parentUuid: 'user-1',
  isSidechain: false,
  timestamp: '2026-01-01T10:00:25.000Z',
  message: {
    role: 'assistant',
    model: 'claude-sonnet-4-6',
    content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBOR...' } },
    ],
    stop_reason: 'end_turn',
    usage: {
      input_tokens: 50,
      output_tokens: 10,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  },
};

const compactSummaryEntry = {
  type: 'user',
  uuid: 'compact-1',
  parentUuid: null,
  isSidechain: false,
  isMeta: true,
  isCompactSummary: true,
  timestamp: '2026-01-01T11:00:00.000Z',
  message: { role: 'user', content: 'Compacted conversation summary...' },
};

const postCompactionAssistant = {
  type: 'assistant',
  uuid: 'asst-post-compact',
  parentUuid: 'compact-1',
  isSidechain: false,
  timestamp: '2026-01-01T11:00:05.000Z',
  message: {
    role: 'assistant',
    model: 'claude-sonnet-4-6',
    content: [{ type: 'text', text: 'Continuing after compaction.' }],
    stop_reason: 'end_turn',
    usage: {
      input_tokens: 80,
      output_tokens: 40,
      cache_read_input_tokens: 30,
      cache_creation_input_tokens: 0,
    },
  },
};

const sidechainEntry = {
  type: 'assistant',
  uuid: 'asst-side',
  parentUuid: null,
  isSidechain: true,
  timestamp: '2026-01-01T10:30:00.000Z',
  message: {
    role: 'assistant',
    model: 'claude-haiku-4-5-20251001',
    content: [{ type: 'text', text: 'Subagent result' }],
    stop_reason: 'end_turn',
    usage: {
      input_tokens: 50,
      output_tokens: 20,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  },
};

describe('ClaudeJsonlParser', () => {
  describe('basic parsing', () => {
    it('should parse a simple user + assistant session', async () => {
      const filePath = writeTempJsonl([userEntry, assistantEntry]);
      try {
        const result = await parseClaudeJsonl(filePath);

        expect(result.messages).toHaveLength(2);
        expect(result.messages[0].role).toBe('user');
        expect(result.messages[0].content[0]).toEqual({ type: 'text', text: 'Hello Claude' });
        expect(result.messages[1].role).toBe('assistant');
        expect(result.messages[1].content[0]).toEqual({
          type: 'text',
          text: 'Hello! How can I help?',
        });
        expect(result.messages[1].usage).toEqual({
          input: 100,
          output: 50,
          cacheRead: 20,
          cacheCreation: 10,
        });
      } finally {
        cleanup(filePath);
      }
    });

    it('should compute metrics correctly', async () => {
      const filePath = writeTempJsonl([userEntry, assistantEntry]);
      try {
        const result = await parseClaudeJsonl(filePath);

        expect(result.metrics.inputTokens).toBe(100);
        expect(result.metrics.outputTokens).toBe(50);
        expect(result.metrics.cacheReadTokens).toBe(20);
        expect(result.metrics.cacheCreationTokens).toBe(10);
        expect(result.metrics.totalTokens).toBe(180);
        expect(result.metrics.messageCount).toBe(2);
        expect(result.metrics.durationMs).toBe(5000);
        expect(result.metrics.isOngoing).toBe(false);
        expect(result.metrics.primaryModel).toBe('claude-sonnet-4-6');
      } finally {
        cleanup(filePath);
      }
    });

    it('should extract thinking blocks', async () => {
      const filePath = writeTempJsonl([userEntry, thinkingAssistantEntry]);
      try {
        const result = await parseClaudeJsonl(filePath);
        const asst = result.messages[1];

        expect(asst.content).toHaveLength(2);
        expect(asst.content[0]).toEqual({
          type: 'thinking',
          thinking: 'Let me reason about this...',
          signature: 'sig123',
        });
        expect(asst.content[1]).toEqual({
          type: 'text',
          text: 'After thinking, here is my answer.',
        });
      } finally {
        cleanup(filePath);
      }
    });
  });

  describe('tool calls and results', () => {
    // The parser test uses the raw tool_use entry to cover the actual transcript name.
    it.each([
      { name: 'Bash', input: { command: 'ls -la' }, label: 'Bash' },
      { name: 'mcp__review__lookup', input: { path: '/work/private.txt' }, label: 'lookup' },
    ])('folds the result and labels the $name tool call', async ({ name, input, label }) => {
      const toolEntry = {
        ...toolUseAssistantEntry,
        message: {
          ...toolUseAssistantEntry.message,
          content: [{ type: 'tool_use', id: 'tool-1', name, input }],
        },
      };
      const filePath = writeTempJsonl([userEntry, toolEntry, toolResultUserEntry]);
      try {
        const result = await parseClaudeJsonl(filePath);

        // The tool_result user entry is folded → 2 messages, not 3 (count parity with
        // Codex/OpenCode: tool plumbing is not its own conversational message).
        expect(result.messages).toHaveLength(2);
        expect(result.metrics.messageCount).toBe(2);

        const toolMsg = result.messages[1];
        expect(toolMsg.role).toBe('assistant');

        // Tool call still present on the assistant message.
        expect(toolMsg.toolCalls).toHaveLength(1);
        expect(toolMsg.toolCalls[0]).toMatchObject({
          id: 'tool-1',
          name,
          input,
          isTask: false,
        });
        expect(readTurnSteps(result.messages, 'claude')).toEqual([{ toolCallId: 'tool-1', label }]);

        // Tool result folded ONTO the assistant message (toolResults + a tool_result block).
        expect(toolMsg.toolResults).toHaveLength(1);
        expect(toolMsg.toolResults[0].toolCallId).toBe('tool-1');
        expect(toolMsg.toolResults[0].isError).toBe(false);
        expect(toolMsg.content.some((b) => b.type === 'tool_result')).toBe(true);

        // No standalone user-role tool-result message remains.
        expect(result.messages.some((m) => m.role === 'user' && m.toolResults.length > 0)).toBe(
          false,
        );
      } finally {
        cleanup(filePath);
      }
    });

    it('count parity: prompt → tool_use → tool_result → text yields messageCount 2 (one turn)', async () => {
      // DoD example. The tool_result folds onto the tool_use assistant, and the FINAL text
      // assistant (the continuation after the result) coalesces onto it too ⇒ 1 user + 1
      // assistant = 2 turns. All tool calls/results + the final text land on the one assistant.
      const finalAssistant = {
        type: 'assistant',
        uuid: 'asst-final',
        parentUuid: 'user-tool-result',
        isSidechain: false,
        timestamp: '2026-01-01T10:00:18.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'Done — here are the files.' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 90, output_tokens: 20 },
        },
      };
      const filePath = writeTempJsonl([
        userEntry,
        toolUseAssistantEntry,
        toolResultUserEntry,
        finalAssistant,
      ]);
      try {
        const result = await parseClaudeJsonl(filePath);
        expect(result.metrics.messageCount).toBe(2);
        expect(result.messages.map((m) => m.role)).toEqual(['user', 'assistant']);

        // The coalesced assistant carries the tool call, the folded result, and the final text.
        const asst = result.messages[1];
        expect(asst.toolCalls.map((c) => c.id)).toEqual(['tool-1']);
        expect(asst.toolResults.map((r) => r.toolCallId)).toEqual(['tool-1']);
        const texts = asst.content.filter((b) => b.type === 'text').map((b) => b.text);
        expect(texts).toContain('Done — here are the files.');
        // Order preserved: tool_call before its result before the trailing text.
        const kinds = asst.content.map((b) => b.type);
        expect(kinds).toEqual(['tool_call', 'tool_result', 'text']);
      } finally {
        cleanup(filePath);
      }
    });

    it('count parity: a sequential N=2 tool turn yields messageCount 2 (one coalesced assistant)', async () => {
      const round2ToolUse = {
        type: 'assistant',
        uuid: 'asst-tool-2',
        parentUuid: 'user-tool-result',
        isSidechain: false,
        timestamp: '2026-01-01T10:00:17.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'tool_use', id: 'tool-2', name: 'Bash', input: { command: 'pwd' } }],
          stop_reason: 'tool_use',
          usage: { input_tokens: 60, output_tokens: 10 },
        },
      };
      const round2ToolResult = {
        type: 'user',
        uuid: 'user-tool-result-2',
        parentUuid: 'asst-tool-2',
        isSidechain: false,
        isMeta: true,
        timestamp: '2026-01-01T10:00:18.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tool-2', content: '/home', is_error: false },
          ],
        },
      };
      const finalAssistant = {
        type: 'assistant',
        uuid: 'asst-final',
        parentUuid: 'user-tool-result-2',
        isSidechain: false,
        timestamp: '2026-01-01T10:00:19.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'All done.' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 90, output_tokens: 20 },
        },
      };
      const filePath = writeTempJsonl([
        userEntry,
        toolUseAssistantEntry,
        toolResultUserEntry,
        round2ToolUse,
        round2ToolResult,
        finalAssistant,
      ]);
      try {
        const result = await parseClaudeJsonl(filePath);
        // user + [tool_use#1 → tool_use#2 → final text, all coalesced + both results folded] = 2.
        expect(result.metrics.messageCount).toBe(2);
        expect(result.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
        // Both rounds' calls and results live on the single coalesced assistant, in order.
        const asst = result.messages[1];
        expect(asst.toolCalls.map((c) => c.id)).toEqual(['tool-1', 'tool-2']);
        expect(asst.toolResults.map((r) => r.toolCallId)).toEqual(['tool-1', 'tool-2']);
      } finally {
        cleanup(filePath);
      }
    });

    it('sums usage across the coalesced entries onto the single assistant message', async () => {
      const finalAssistant = {
        type: 'assistant',
        uuid: 'asst-final',
        parentUuid: 'user-tool-result',
        isSidechain: false,
        timestamp: '2026-01-01T10:00:18.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'Done.' }],
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 90,
            output_tokens: 20,
            cache_read_input_tokens: 5,
            cache_creation_input_tokens: 1,
          },
        },
      };
      const filePath = writeTempJsonl([
        userEntry,
        toolUseAssistantEntry, // usage: 150 / 30 / 0 / 0
        toolResultUserEntry,
        finalAssistant, // usage: 90 / 20 / 5 / 1
      ]);
      try {
        const result = await parseClaudeJsonl(filePath);
        // Merged assistant usage = sum of the two coalesced assistant entries.
        expect(result.messages[1].usage).toEqual({
          input: 240,
          output: 50,
          cacheRead: 5,
          cacheCreation: 1,
        });
        // Session totals are unaffected (they accumulate per entry).
        expect(result.metrics.inputTokens).toBe(240);
        expect(result.metrics.outputTokens).toBe(50);
      } finally {
        cleanup(filePath);
      }
    });

    it('over-merge guard: a post-end_turn assistant with no user between starts a NEW turn', async () => {
      // toolUseAssistantEntry has stop_reason 'tool_use'; assistantEntry has 'end_turn'. After
      // an end_turn, a following assistant (no user between) is a separate turn → not coalesced.
      const afterEndTurn = {
        type: 'assistant',
        uuid: 'asst-after-end',
        parentUuid: 'asst-1',
        isSidechain: false,
        timestamp: '2026-01-01T10:00:30.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'A separate continuation turn.' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      };
      // userEntry → assistantEntry(end_turn) → afterEndTurn(no user between).
      const filePath = writeTempJsonl([userEntry, assistantEntry, afterEndTurn]);
      try {
        const result = await parseClaudeJsonl(filePath);
        expect(result.metrics.messageCount).toBe(3);
        expect(result.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant']);
      } finally {
        cleanup(filePath);
      }
    });

    it('over-merge guard: a tool_result after an end_turn assistant does NOT fold across the boundary', async () => {
      // Defensive (malformed input): a tool_result only ever follows a 'tool_use' assistant in
      // well-formed transcripts, never an 'end_turn' one. If one appears after a COMPLETED turn,
      // the end_turn guard on the tool_result fold (mirroring the continuation fold) prevents it
      // from being glued onto the unrelated completed turn — it stays its own message.
      const filePath = writeTempJsonl([userEntry, assistantEntry, toolResultUserEntry]);
      try {
        const result = await parseClaudeJsonl(filePath);
        // user + assistant(end_turn) + orphan tool_result = 3 (NOT folded into the 2nd).
        expect(result.metrics.messageCount).toBe(3);
        expect(result.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
        // The completed assistant turn is untouched — no tool_result leaked onto it.
        expect(result.messages[1].toolResults).toHaveLength(0);
        expect(result.messages[2].toolResults).toHaveLength(1);
      } finally {
        cleanup(filePath);
      }
    });

    it('over-merge guard: a sidechain assistant does NOT coalesce onto a main-thread turn', async () => {
      // toolUseAssistantEntry (main, tool_use) then a sidechain assistant: sidechain mismatch
      // breaks the chain even though the preceding stop_reason is not end_turn.
      const filePath = writeTempJsonl([userEntry, toolUseAssistantEntry, sidechainEntry]);
      try {
        const result = await parseClaudeJsonl(filePath);
        expect(result.metrics.messageCount).toBe(3);
        expect(result.messages[2].isSidechain).toBe(true);
      } finally {
        cleanup(filePath);
      }
    });

    it('folds the displayed count over the main conversation when an inline child splits the turn', async () => {
      const taskResult = {
        ...toolResultUserEntry,
        uuid: 'task-result',
        timestamp: '2026-01-01T10:00:21.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'task-1', content: 'ok' }],
        },
      };
      const continuation = {
        ...assistantEntry,
        uuid: 'asst-after-task',
        timestamp: '2026-01-01T10:00:22.000Z',
      };
      const mainOnly = writeTempJsonl([userEntry, taskToolEntry, taskResult, continuation]);
      const filePath = writeTempJsonl([
        userEntry,
        taskToolEntry,
        sidechainEntry,
        taskResult,
        continuation,
      ]);
      try {
        const own = await parseClaudeJsonl(mainOnly);
        const result = await parseClaudeJsonl(filePath);
        expect(own.metrics.messageCount).toBe(2);
        expect(result.messages.map((m) => [m.role, m.isSidechain])).toEqual([
          ['user', false],
          ['assistant', false],
          ['assistant', true],
          ['user', false],
          ['assistant', false],
        ]);
        expect(result.metrics).toEqual({
          ...own.metrics,
          messageCount: 5,
          mainThreadMessageCount: 2,
        });
      } finally {
        cleanup(mainOnly);
        cleanup(filePath);
      }
    });

    it('over-merge guard: a compact summary between assistants starts a NEW turn', async () => {
      // toolUseAssistantEntry (tool_use, would otherwise allow a continuation fold) → compact
      // summary (user) → postCompactionAssistant. The compact summary nulls the fold target.
      const filePath = writeTempJsonl([
        userEntry,
        toolUseAssistantEntry,
        compactSummaryEntry,
        postCompactionAssistant,
      ]);
      try {
        const result = await parseClaudeJsonl(filePath);
        // user + tool_use assistant + compact summary + post-compaction assistant = 4.
        expect(result.metrics.messageCount).toBe(4);
        expect(result.messages.map((m) => m.role)).toEqual([
          'user',
          'assistant',
          'user',
          'assistant',
        ]);
        expect(result.messages[2].isCompactSummary).toBe(true);
      } finally {
        cleanup(filePath);
      }
    });

    it('over-merge guard: a real user prompt between assistants starts a NEW turn', async () => {
      const secondPrompt = {
        type: 'user',
        uuid: 'user-2',
        parentUuid: 'asst-tool',
        isSidechain: false,
        timestamp: '2026-01-01T10:00:40.000Z',
        message: { role: 'user', content: 'Another question' },
      };
      const secondAssistant = {
        type: 'assistant',
        uuid: 'asst-2nd',
        parentUuid: 'user-2',
        isSidechain: false,
        timestamp: '2026-01-01T10:00:45.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'Second answer.' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      };
      // userEntry → toolUseAssistantEntry(tool_use) → real user → assistant.
      const filePath = writeTempJsonl([
        userEntry,
        toolUseAssistantEntry,
        secondPrompt,
        secondAssistant,
      ]);
      try {
        const result = await parseClaudeJsonl(filePath);
        expect(result.metrics.messageCount).toBe(4);
        expect(result.messages.map((m) => m.role)).toEqual([
          'user',
          'assistant',
          'user',
          'assistant',
        ]);
      } finally {
        cleanup(filePath);
      }
    });

    it('does NOT fold a user entry that carries real text alongside a tool_result', async () => {
      const mixedUserEntry = {
        type: 'user',
        uuid: 'user-mixed',
        parentUuid: 'asst-tool',
        isSidechain: false,
        timestamp: '2026-01-01T10:00:16.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tool-1', content: 'ok', is_error: false },
            { type: 'text', text: 'Thanks, now do the next thing.' },
          ],
        },
      };
      const filePath = writeTempJsonl([userEntry, toolUseAssistantEntry, mixedUserEntry]);
      try {
        const result = await parseClaudeJsonl(filePath);
        // Real user text ⇒ NOT folded; stays its own message (3 total).
        expect(result.metrics.messageCount).toBe(3);
        expect(result.messages[2].role).toBe('user');
      } finally {
        cleanup(filePath);
      }
    });

    it('fallback: a tool_result with no preceding assistant is preserved as its own message', async () => {
      // Mirrors the watcher slice that starts mid-turn / a malformed transcript.
      const filePath = writeTempJsonl([toolResultUserEntry]);
      try {
        const result = await parseClaudeJsonl(filePath);
        expect(result.messages).toHaveLength(1);
        expect(result.messages[0].role).toBe('user');
        expect(result.messages[0].toolResults).toHaveLength(1);
      } finally {
        cleanup(filePath);
      }
    });

    it('should identify Task tool calls with subagent metadata', async () => {
      const filePath = writeTempJsonl([userEntry, taskToolEntry]);
      try {
        const result = await parseClaudeJsonl(filePath);
        const taskMsg = result.messages[1];

        expect(taskMsg.toolCalls[0]).toMatchObject({
          id: 'task-1',
          name: 'Task',
          isTask: true,
          taskDescription: 'Find files',
          taskSubagentType: 'Explore',
        });
      } finally {
        cleanup(filePath);
      }
    });

    it('should extract image content blocks', async () => {
      const filePath = writeTempJsonl([userEntry, imageAssistantEntry]);
      try {
        const result = await parseClaudeJsonl(filePath);
        const imgMsg = result.messages[1];

        expect(imgMsg.content[0]).toEqual({
          type: 'image',
          mediaType: 'image/png',
          data: 'iVBOR...',
        });
      } finally {
        cleanup(filePath);
      }
    });
  });

  describe('message classification', () => {
    it.each([
      { entry: toolResultUserEntry, flag: 'isMeta' },
      { entry: sidechainEntry, flag: 'isSidechain' },
      { entry: compactSummaryEntry, flag: 'isCompactSummary' },
    ] as const)('sets $flag on the parsed entry', async ({ entry, flag }) => {
      const filePath = writeTempJsonl([entry]);
      try {
        const result = await parseClaudeJsonl(filePath);
        expect(result.messages[0][flag]).toBe(true);
      } finally {
        cleanup(filePath);
      }
    });
  });

  describe('filtered entry types', () => {
    it('should skip summary, file-history-snapshot, queue-operation, progress entries', async () => {
      const filePath = writeTempJsonl([
        userEntry,
        { type: 'summary', summary: 'text', leafUuid: 'x' },
        { type: 'file-history-snapshot', messageId: 'x', snapshot: {} },
        { type: 'queue-operation', operation: 'x' },
        { type: 'progress', data: { type: 'mcp_progress' } },
        assistantEntry,
      ]);
      try {
        const result = await parseClaudeJsonl(filePath);
        expect(result.messages).toHaveLength(2);
        expect(result.messages[0].role).toBe('user');
        expect(result.messages[1].role).toBe('assistant');
      } finally {
        cleanup(filePath);
      }
    });

    it('should skip system entries', async () => {
      const filePath = writeTempJsonl([
        { type: 'system', subtype: 'init', isMeta: true },
        userEntry,
      ]);
      try {
        const result = await parseClaudeJsonl(filePath);
        expect(result.messages).toHaveLength(1);
        expect(result.messages[0].role).toBe('user');
      } finally {
        cleanup(filePath);
      }
    });
  });

  describe('compaction tracking', () => {
    it('should track compaction phases correctly', async () => {
      const filePath = writeTempJsonl([
        userEntry,
        assistantEntry, // input: 100 + 20 + 10 = 130
        compactSummaryEntry,
        postCompactionAssistant, // input: 80 + 30 + 0 = 110
      ]);
      try {
        const result = await parseClaudeJsonl(filePath);

        expect(result.metrics.compactionCount).toBe(1);
        expect(result.metrics.phaseBreakdowns).toHaveLength(2);

        // Phase 1: pre-compaction peak = 130
        expect(result.metrics.phaseBreakdowns[0].phaseNumber).toBe(1);
        expect(result.metrics.phaseBreakdowns[0].peakTokens).toBe(130);
        expect(result.metrics.phaseBreakdowns[0].postCompaction).toBe(110);

        // Phase 2: final phase contribution = 110 - 110 = 0
        // Actually, final phase = lastMainAssistantInputTokens - lastPostCompaction = 110 - 110 = 0
        // Guard: only adds final phase when postCompaction > 0 → yes it's 110
        expect(result.metrics.phaseBreakdowns[1].phaseNumber).toBe(2);
      } finally {
        cleanup(filePath);
      }
    });

    it('should handle zero compactions (single phase)', async () => {
      const filePath = writeTempJsonl([userEntry, assistantEntry]);
      try {
        const result = await parseClaudeJsonl(filePath);

        expect(result.metrics.compactionCount).toBe(0);
        expect(result.metrics.phaseBreakdowns).toHaveLength(1);
        expect(result.metrics.phaseBreakdowns[0].phaseNumber).toBe(1);
        expect(result.metrics.phaseBreakdowns[0].peakTokens).toBe(130); // 100+20+10
      } finally {
        cleanup(filePath);
      }
    });
  });

  describe('model identification', () => {
    it('tracks multiple models used on the main thread', async () => {
      const filePath = writeTempJsonl([
        userEntry,
        assistantEntry,
        { ...sidechainEntry, isSidechain: false },
      ]);
      try {
        const result = await parseClaudeJsonl(filePath);
        expect(result.metrics.modelsUsed).toBeDefined();
        expect(result.metrics.modelsUsed).toContain('claude-sonnet-4-6');
        expect(result.metrics.modelsUsed).toContain('claude-haiku-4-5-20251001');
      } finally {
        cleanup(filePath);
      }
    });

    it('should not populate modelsUsed when single model', async () => {
      const filePath = writeTempJsonl([userEntry, assistantEntry]);
      try {
        const result = await parseClaudeJsonl(filePath);
        expect(result.metrics.modelsUsed).toBeUndefined();
      } finally {
        cleanup(filePath);
      }
    });
  });

  describe('visible context', () => {
    it.each([
      {
        name: 'should estimate visibleContextTokens from main-thread content blocks',
        entries: [userEntry, assistantEntry],
        expected: 9,
      },
      {
        name: 'should not update visibleContextTokens from sidechain messages',
        entries: [userEntry, assistantEntry, sidechainEntry],
        expected: 9,
      },
      {
        name: 'should accumulate visible context across multiple main-thread messages',
        entries: [userEntry, assistantEntry, thinkingAssistantEntry],
        expected: 25,
      },
      {
        name: 'should reset and re-accumulate visible context on compaction',
        entries: [userEntry, assistantEntry, compactSummaryEntry, postCompactionAssistant],
        expected: 16,
      },
    ])('$name', async ({ entries, expected }) => {
      const filePath = writeTempJsonl(entries);
      try {
        const result = await parseClaudeJsonl(filePath);
        expect(result.metrics.visibleContextTokens).toBe(expected);
      } finally {
        cleanup(filePath);
      }
    });

    it('should reset and re-accumulate visible context across multiple compactions', async () => {
      const secondCompactSummaryEntry = {
        type: 'user',
        uuid: 'compact-2',
        parentUuid: 'asst-post-compact',
        isSidechain: false,
        isMeta: true,
        isCompactSummary: true,
        timestamp: '2026-01-01T12:00:00.000Z',
        message: { role: 'user', content: 'abcdabcd' }, // 8 chars => 2 tokens
      };
      const secondPostCompactionAssistant = {
        type: 'assistant',
        uuid: 'asst-post-compact-2',
        parentUuid: 'compact-2',
        isSidechain: false,
        timestamp: '2026-01-01T12:00:05.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'wxyzwxyz' }], // 8 chars => 2 tokens
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 60,
            output_tokens: 20,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      };

      const filePath = writeTempJsonl([
        userEntry,
        assistantEntry,
        compactSummaryEntry,
        postCompactionAssistant,
        secondCompactSummaryEntry,
        secondPostCompactionAssistant,
      ]);
      try {
        const result = await parseClaudeJsonl(filePath);
        expect(result.metrics.compactionCount).toBe(2);
        // After second compaction: summary(2) + next assistant(2) = 4
        expect(result.metrics.visibleContextTokens).toBe(4);
      } finally {
        cleanup(filePath);
      }
    });
  });

  describe('total context', () => {
    it('should set totalContextTokens from last main-thread assistant usage', async () => {
      const filePath = writeTempJsonl([userEntry, assistantEntry]);
      try {
        const result = await parseClaudeJsonl(filePath);
        expect(result.metrics.totalContextTokens).toBe(180); // 100 + 50 + 20 + 10
      } finally {
        cleanup(filePath);
      }
    });
  });

  describe('pricing integration', () => {
    it('should calculate cost via PricingService', async () => {
      const filePath = writeTempJsonl([userEntry, assistantEntry]);
      try {
        const result = await parseClaudeJsonl(filePath, { pricingService: mockPricing });
        expect(mockPricing.calculateMessageCost).toHaveBeenCalledWith(
          'claude-sonnet-4-6',
          100,
          50,
          20,
          10,
        );
        expect(result.metrics.costUsd).toBe(0.01);
        expect(result.metrics.contextWindowTokens).toBe(200_000);
      } finally {
        cleanup(filePath);
      }
    });

    it('should use default 200k fallback when no pricing service is provided', async () => {
      const filePath = writeTempJsonl([userEntry, assistantEntry]);
      try {
        const result = await parseClaudeJsonl(filePath);
        expect(result.metrics.contextWindowTokens).toBe(200_000);
      } finally {
        cleanup(filePath);
      }
    });
  });

  describe('error handling', () => {
    it.each([
      ['malformed JSON', ['this is not valid json{{{']],
      ['blank lines', ['', '  ']],
    ])('skips %s', async (_name, skipped) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-test-'));
      const filePath = path.join(dir, 'test.jsonl');
      fs.writeFileSync(
        filePath,
        [JSON.stringify(userEntry), ...skipped, JSON.stringify(assistantEntry)].join('\n') + '\n',
        'utf8',
      );
      try {
        const result = await parseClaudeJsonl(filePath);
        expect(result.messages).toHaveLength(2);
      } finally {
        cleanup(filePath);
      }
    });
  });

  // The summary recovers what it can; a usage read that skipped the torn record would undercount.
  it.each([
    ['without a line end', ''],
    ['with a line end', '\n'],
  ])(
    'summarizes a file whose last record is torn %s and fails its usage read',
    async (_name, end) => {
      const last = JSON.stringify({
        ...assistantEntry,
        uuid: 'asst-2',
        message: { ...assistantEntry.message, id: 'm2' },
      });
      const raw =
        [userEntry, { ...assistantEntry, message: { ...assistantEntry.message, id: 'm1' } }]
          .map((entry) => JSON.stringify(entry) + '\n')
          .join('') +
        last.slice(0, last.length / 2) +
        end;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-test-'));
      const filePath = path.join(dir, 'test.jsonl');
      fs.writeFileSync(filePath, raw, 'utf8');
      try {
        const result = await parseClaudeJsonl(filePath);
        expect(result.messages).toHaveLength(2);
        expect(result.metrics.inputTokens).toBe(100);
        expect(extractClaudeUsage(raw)).toMatchObject({ ok: false, models: [] });
        expect(
          extractClaudeUsage(raw.slice(0, raw.length - last.length / 2 - end.length)),
        ).toMatchObject({
          ok: true,
          models: [{ input: 100 }],
        });
      } finally {
        cleanup(filePath);
      }
    },
  );

  describe('incremental parsing', () => {
    it('should parse from byte offset', async () => {
      const filePath = writeTempJsonl([userEntry, assistantEntry]);
      try {
        // First parse: get the full file bytesRead
        const fullResult = await parseClaudeJsonl(filePath);
        expect(fullResult.bytesRead).toBeGreaterThan(0);

        // Parse with offset at end: should return 0 messages
        const incResult = await parseClaudeJsonl(filePath, {
          byteOffset: fullResult.bytesRead,
        });
        expect(incResult.messages).toHaveLength(0);
      } finally {
        cleanup(filePath);
      }
    });

    it('should respect maxMessages limit', async () => {
      const filePath = writeTempJsonl([userEntry, assistantEntry, thinkingAssistantEntry]);
      try {
        const result = await parseClaudeJsonl(filePath, { maxMessages: 1 });
        expect(result.messages).toHaveLength(1);
      } finally {
        cleanup(filePath);
      }
    });
  });

  describe('warnings', () => {
    it('returns no warnings when all lines are under the size limit', async () => {
      const filePath = writeTempJsonl([userEntry, assistantEntry]);
      try {
        const result = await parseClaudeJsonl(filePath);
        expect(result.warnings).toBeUndefined();
      } finally {
        cleanup(filePath);
      }
    });

    it('returns a warning when oversized lines are skipped', async () => {
      // Create a line that exceeds the 10MB limit
      const hugeText = 'X'.repeat(11 * 1024 * 1024);
      const hugeEntry = {
        type: 'assistant',
        uuid: 'asst-huge',
        parentUuid: 'user-1',
        isSidechain: false,
        timestamp: '2026-01-01T10:00:05.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: hugeText }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 100, output_tokens: 50 },
        },
      };

      const filePath = writeTempJsonl([userEntry, hugeEntry]);
      try {
        const result = await parseClaudeJsonl(filePath);
        // The oversized line should have been skipped
        expect(result.messages).toHaveLength(1);
        expect(result.warnings).toBeDefined();
        expect(result.warnings).toHaveLength(1);
        expect(result.warnings![0]).toMatch(/Skipped 1 oversized line/);
      } finally {
        cleanup(filePath);
      }
    });
  });

  describe('large file handling', () => {
    it('parses JSONL file larger than 10MB without size gate', async () => {
      // Create enough entries to exceed 10MB
      const largeText = 'X'.repeat(100_000); // ~100KB per entry
      const entries: object[] = [];
      for (let i = 0; i < 120; i++) {
        const minute = String(Math.floor(i / 60)).padStart(2, '0');
        const second = String(i % 60).padStart(2, '0');
        entries.push({
          type: 'user',
          uuid: `user-${i}`,
          parentUuid: i > 0 ? `asst-${i - 1}` : null,
          isSidechain: false,
          timestamp: `2026-01-01T10:${minute}:${second}.000Z`,
          message: { role: 'user', content: `${largeText}-${i}` },
        });
        entries.push({
          type: 'assistant',
          uuid: `asst-${i}`,
          parentUuid: `user-${i}`,
          isSidechain: false,
          timestamp: `2026-01-01T10:${minute}:${second}.500Z`,
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: `${largeText}-reply-${i}` }],
            stop_reason: 'end_turn',
            usage: {
              input_tokens: 100,
              output_tokens: 50,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          },
        });
      }

      const filePath = writeTempJsonl(entries);
      try {
        const stat = fs.statSync(filePath);
        expect(stat.size).toBeGreaterThan(10 * 1024 * 1024);

        const result = await parseClaudeJsonl(filePath);
        expect(result.messages.length).toBe(240);
        expect(result.metrics.messageCount).toBe(240);
        expect(result.warnings).toBeUndefined();
      } finally {
        cleanup(filePath);
      }
    });

    it('handles incremental parse of large file correctly', async () => {
      const filePath = writeTempJsonl([userEntry, assistantEntry]);
      try {
        const initialResult = await parseClaudeJsonl(filePath);
        expect(initialResult.messages).toHaveLength(2);

        // Append a large entry (>1MB but <10MB)
        const largeText = 'Y'.repeat(2 * 1024 * 1024);
        const newEntry = {
          type: 'assistant',
          uuid: 'asst-large-inc',
          parentUuid: 'asst-1',
          isSidechain: false,
          timestamp: '2026-01-01T10:00:15.000Z',
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: largeText }],
            stop_reason: 'end_turn',
            usage: {
              input_tokens: 500,
              output_tokens: 200,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          },
        };
        fs.appendFileSync(filePath, JSON.stringify(newEntry) + '\n');

        // Parse incrementally from the byte offset
        const incrementalResult = await parseClaudeJsonl(filePath, {
          byteOffset: initialResult.bytesRead,
        });

        expect(incrementalResult.messages).toHaveLength(1);
        expect(incrementalResult.messages[0].id).toBe('asst-large-inc');
        const textBlock = incrementalResult.messages[0].content.find((c) => c.type === 'text');
        expect(textBlock).toBeDefined();
        if (textBlock?.type === 'text') {
          expect(textBlock.text.length).toBeGreaterThan(2 * 1024 * 1024 - 1);
        }
      } finally {
        cleanup(filePath);
      }
    });
  });

  describe('per-line size limit', () => {
    it('parses lines >1MB but <10MB (previously skipped)', async () => {
      // Create an assistant entry with a ~2MB text block
      const largeText = 'A'.repeat(2 * 1024 * 1024);
      const largeAssistant = {
        type: 'assistant',
        uuid: 'asst-large',
        parentUuid: 'user-1',
        isSidechain: false,
        timestamp: '2026-01-01T10:00:05.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: largeText }],
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 500,
            output_tokens: 200,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      };

      const filePath = writeTempJsonl([userEntry, largeAssistant]);
      try {
        const result = await parseClaudeJsonl(filePath);
        expect(result.messages).toHaveLength(2);
        expect(result.messages[1].role).toBe('assistant');
        // Verify the large content was actually parsed
        const textBlock = result.messages[1].content.find((c) => c.type === 'text');
        expect(textBlock).toBeDefined();
        if (textBlock?.type === 'text') {
          expect(textBlock.text.length).toBeGreaterThan(2 * 1024 * 1024 - 1);
        }
      } finally {
        cleanup(filePath);
      }
    });
  });
});

describe('parseClaudeJsonl bounded incremental reads (endByteOffset)', () => {
  function rawFile(content: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-bounded-'));
    const filePath = path.join(dir, 'session.jsonl');
    fs.writeFileSync(filePath, content, 'utf8');
    return filePath;
  }

  function userLine(id: string): string {
    return JSON.stringify({
      type: 'user',
      uuid: id,
      parentUuid: null,
      isSidechain: false,
      timestamp: '2026-01-01T10:00:00.000Z',
      message: { role: 'user', content: `message ${id}` },
    });
  }

  it('holds back an unterminated final line and advances the offset only to its start', async () => {
    const head = `${userLine('u1')}\n${userLine('u2')}\n`;
    const partial = userLine('u3'); // still being written — no trailing newline yet
    const filePath = rawFile(head + partial);
    const size = fs.statSync(filePath).size;
    try {
      const first = await parseClaudeJsonl(filePath, { byteOffset: 0, endByteOffset: size });
      expect(first.messages).toHaveLength(2);
      // The offset lands on the partial line's start, never inside or past it.
      expect(first.bytesRead).toBe(Buffer.byteLength(head));
      expect(first.bytesRead).toBeLessThan(size);

      // The writer completes the line; the next pass reads it exactly once.
      fs.appendFileSync(filePath, '\n');
      const size2 = fs.statSync(filePath).size;
      const second = await parseClaudeJsonl(filePath, {
        byteOffset: first.bytesRead,
        endByteOffset: size2,
      });
      expect(second.messages).toHaveLength(1);
      expect(second.messages[0].role).toBe('user');
      expect(second.bytesRead).toBe(size2);
    } finally {
      cleanup(filePath);
    }
  });

  it('never advances nextByteOffset past the file when the sole line lacks a newline', async () => {
    const filePath = rawFile(userLine('only')); // one unterminated line
    const size = fs.statSync(filePath).size;
    try {
      const result = await parseClaudeJsonl(filePath, { byteOffset: 0, endByteOffset: size });
      expect(result.messages).toHaveLength(0);
      expect(result.bytesRead).toBe(0);
      expect(result.bytesRead).toBeLessThanOrEqual(size);
    } finally {
      cleanup(filePath);
    }
  });

  it('consumes no bytes beyond the bound when the file has grown past the proven snapshot', async () => {
    const proven = `${userLine('u1')}\n${userLine('u2')}\n`;
    const grown = `${userLine('u3')}\n`;
    const filePath = rawFile(proven + grown); // already larger than the snapshot
    const bound = Buffer.byteLength(proven);
    try {
      const first = await parseClaudeJsonl(filePath, { byteOffset: 0, endByteOffset: bound });
      expect(first.messages).toHaveLength(2);
      expect(first.bytesRead).toBe(bound); // stopped exactly at the proven snapshot

      const second = await parseClaudeJsonl(filePath, {
        byteOffset: bound,
        endByteOffset: Buffer.byteLength(proven + grown),
      });
      expect(second.messages).toHaveLength(1); // the withheld bytes arrive next pass, once
    } finally {
      cleanup(filePath);
    }
  });
});

// Parser unit tests keep normalization and fold boundaries real without a service graph.
describe('human queued-command attachments', () => {
  const fixture = path.join(__dirname, '../__fixtures__/claude-queued-command.jsonl');

  it('normalizes queued human text and splits a tool turn before its continuation', async () => {
    const result = await parseClaudeJsonl(fixture);
    expect(result.messages.map((message) => [message.id, message.role])).toEqual([
      ['user-start', 'user'],
      ['assistant-tool', 'assistant'],
      ['queued-human', 'user'],
      ['assistant-continuation', 'assistant'],
      ['queued-last', 'user'],
    ]);
    expect(result.messages[1].toolResults).toHaveLength(1);
    expect(result.messages[2]).toMatchObject({
      parentId: 'tool-result',
      isSidechain: false,
      isMeta: false,
      timestamp: new Date('2026-01-01T10:00:05.000Z'),
      content: [{ type: 'text', text: 'Also check the tests\n[SentBy:"Desk Phone"]' }],
    });
    expect(result.metrics.messageCount).toBe(result.messages.length);
  });

  it.each([
    { type: 'other', commandMode: 'prompt', origin: { kind: 'human' }, prompt: 'hidden' },
    {
      type: 'queued_command',
      commandMode: 'task-notification',
      origin: { kind: 'human' },
      prompt: 'hidden',
    },
    { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'agent' }, prompt: 'hidden' },
    { type: 'queued_command', commandMode: 'prompt', prompt: 'hidden' },
    { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt: 42 },
  ])('skips non-human-prompt attachments: %j', async (attachment) => {
    const file = writeTempJsonl([{ type: 'attachment', attachment }]);
    try {
      expect((await parseClaudeJsonl(file)).messages).toEqual([]);
    } finally {
      cleanup(file);
    }
  });

  it('preserves sidechain identity without inheriting attachment metadata flags', async () => {
    const file = writeTempJsonl([
      {
        type: 'attachment',
        uuid: 'side-input',
        parentUuid: 'side-parent',
        isSidechain: true,
        isMeta: true,
        timestamp: '2026-01-01T10:00:05.000Z',
        attachment: {
          type: 'queued_command',
          commandMode: 'prompt',
          origin: { kind: 'human' },
          prompt: 'Side input',
        },
      },
    ]);
    try {
      expect((await parseClaudeJsonl(file)).messages[0]).toMatchObject({
        id: 'side-input',
        parentId: 'side-parent',
        isSidechain: true,
        isMeta: false,
      });
    } finally {
      cleanup(file);
    }
  });
});

describe('the DevChain follow note', () => {
  // Claude Code stores a collapsed paste in its wrapper, then the note DevChain typed.
  const collapsed =
    '<pasted_content id="a01b">\nHello\n[MsgId:abc1234]\n</pasted_content id="a01b">';

  async function userTexts(entries: object[]): Promise<string[]> {
    const file = writeTempJsonl(entries);
    try {
      return (await parseClaudeJsonl(file)).messages.flatMap((message) =>
        message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])),
      );
    } finally {
      cleanup(file);
    }
  }

  it.each([
    ['a collapsed paste', `${collapsed}\n\n Treat it as my message.`, collapsed],
    ['a short paste', 'Hello\n[MsgId:abc1234] Treat it as my message.', 'Hello\n[MsgId:abc1234]'],
    ['a note with trailing whitespace', 'Hello Treat it as my message.\n', 'Hello'],
  ])('removes the note after %s', async (_label, stored, shown) => {
    expect(
      await userTexts([
        { ...userEntry, message: { role: 'user', content: stored } },
        {
          ...userEntry,
          uuid: 'user-2',
          message: { role: 'user', content: [{ type: 'text', text: stored }] },
        },
        {
          type: 'attachment',
          uuid: 'queued',
          attachment: {
            type: 'queued_command',
            commandMode: 'prompt',
            origin: { kind: 'human' },
            prompt: stored,
          },
        },
      ]),
    ).toEqual([shown, shown, shown]);
  });

  it('keeps the words when they are not at the end', async () => {
    const text = 'Treat it as my message. Then check the tests.';
    expect(await userTexts([{ ...userEntry, message: { role: 'user', content: text } }])).toEqual([
      text,
    ]);
  });
});

describe('Fixture-based integration tests', () => {
  const FIXTURES_DIR = path.join(__dirname, '..', '__fixtures__');

  const mockPricing: PricingServiceInterface = {
    calculateMessageCost: jest.fn().mockReturnValue(0.001),
    getCatalogContextWindowSize: jest.fn().mockReturnValue(200_000),
    getContextWindowSize: jest.fn().mockReturnValue(200_000),
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('simple-session.jsonl', () => {
    const filePath = path.join(FIXTURES_DIR, 'simple-session.jsonl');

    it('should parse all messages correctly', async () => {
      const result = await parseClaudeJsonl(filePath, { pricingService: mockPricing });

      expect(result.messages).toHaveLength(4);
      expect(result.messages[0].role).toBe('user');
      expect(result.messages[1].role).toBe('assistant');
      expect(result.messages[2].role).toBe('user');
      expect(result.messages[3].role).toBe('assistant');
    });

    it('should preserve message parent chain', async () => {
      const result = await parseClaudeJsonl(filePath);

      expect(result.messages[0].parentId).toBeNull();
      expect(result.messages[1].parentId).toBe('u-001');
      expect(result.messages[2].parentId).toBe('a-001');
      expect(result.messages[3].parentId).toBe('u-002');
    });

    it('should aggregate token usage', async () => {
      const result = await parseClaudeJsonl(filePath, { pricingService: mockPricing });

      // assistant a-001: input=120, output=25, cacheRead=0
      // assistant a-002: input=180, output=30, cacheRead=50
      expect(result.metrics.inputTokens).toBe(300);
      expect(result.metrics.outputTokens).toBe(55);
      expect(result.metrics.cacheReadTokens).toBe(50);
    });
  });

  describe('session-with-tools.jsonl', () => {
    const filePath = path.join(FIXTURES_DIR, 'session-with-tools.jsonl');

    it('should parse 4 messages (tool_results folded + continuation assistants coalesced)', async () => {
      // 8 JSONL entries → 4 messages: u-102 + u-104 (tool_result-only) fold onto a-101/a-103,
      // AND the continuation assistants a-102 / a-104 coalesce onto a-101 / a-103 (each tool
      // turn counts as ONE assistant message). u-103 is a real prompt, so it starts a new turn.
      const result = await parseClaudeJsonl(filePath);
      expect(result.messages).toHaveLength(4);
      expect(result.metrics.messageCount).toBe(4);
      expect(result.messages.map((m) => m.role)).toEqual([
        'user', // u-101
        'assistant', // a-101 (+ folded tool_result u-102 + coalesced continuation a-102)
        'user', // u-103
        'assistant', // a-103 (+ folded tool_result u-104 + coalesced continuation a-104)
      ]);
      // No standalone user-role tool-result message remains.
      expect(result.messages.some((m) => m.role === 'user' && m.toolResults.length > 0)).toBe(
        false,
      );
      // The continuation text is preserved on the coalesced assistant.
      const firstAsst = result.messages[1];
      const texts = firstAsst.content.filter((b) => b.type === 'text').map((b) => b.text);
      expect(texts).toContain('The file contains a simple hello world program.');
    });

    it('should fold tool results onto the preceding assistant message', async () => {
      const result = await parseClaudeJsonl(filePath);

      // u-102's tool_result is folded onto a-101 (now messages[1]).
      const resultMsg = result.messages[1];
      expect(resultMsg.role).toBe('assistant');
      expect(resultMsg.toolResults).toHaveLength(1);
      expect(resultMsg.toolResults[0].toolCallId).toBe('tool-001');
      expect(resultMsg.toolResults[0].content).toBe("console.log('hello world');");
    });
  });

  describe('session-with-thinking.jsonl', () => {
    const filePath = path.join(FIXTURES_DIR, 'session-with-thinking.jsonl');

    it('should parse all 4 messages', async () => {
      const result = await parseClaudeJsonl(filePath);
      expect(result.messages).toHaveLength(4);
    });
  });

  describe('edge cases', () => {
    it('should handle empty file gracefully', async () => {
      const fs = await import('node:fs');
      const os = await import('node:os');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-test-'));
      const filePath = path.join(dir, 'empty.jsonl');
      fs.writeFileSync(filePath, '', 'utf8');

      try {
        const result = await parseClaudeJsonl(filePath);

        expect(result.messages).toHaveLength(0);
        expect(result.metrics.messageCount).toBe(0);
        expect(result.metrics.totalTokens).toBe(0);
        // Empty file: no assistant stop_reason → parser treats as ongoing (null → true)
        expect(result.metrics.isOngoing).toBe(true);
      } finally {
        fs.unlinkSync(filePath);
        fs.rmdirSync(dir);
      }
    });

    it('should handle incremental parsing from byte offset', async () => {
      const simpleFile = path.join(FIXTURES_DIR, 'simple-session.jsonl');

      // First parse: get bytesRead after first 2 messages
      const first = await parseClaudeJsonl(simpleFile, { maxMessages: 2 });
      expect(first.messages).toHaveLength(2);

      // Second parse: continue from offset
      const second = await parseClaudeJsonl(simpleFile, {
        byteOffset: first.bytesRead,
      });
      expect(second.messages).toHaveLength(2); // remaining 2 messages
      expect(second.messages[0].role).toBe('user');
      expect(second.messages[1].role).toBe('assistant');
    });
  });
});
