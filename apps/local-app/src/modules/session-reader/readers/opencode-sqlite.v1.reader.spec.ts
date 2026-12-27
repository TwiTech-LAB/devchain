import { readOpencodeUsage } from './opencode-usage';
import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { OpencodeSqliteV1Reader } from './opencode-sqlite.v1.reader';
import { NotFoundError, ValidationError } from '../../../common/errors/error-types';
import { PricingService } from '../services/pricing.service';
import type { PricingServiceInterface } from '../services/pricing.interface';
import { coalesceAssistantTurns } from '../adapters/utils/coalesce-turns';
import { toStepLabel } from '../adapters/utils/turn-steps';

// ---------------------------------------------------------------------------
// Fixture DB helpers — reproduce the opencode 1.15.x relational layout
// ---------------------------------------------------------------------------

type DatabaseInstance = Database.Database;

const SCHEMA_SQL = `
  CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL);
  CREATE TABLE session (
    id TEXT PRIMARY KEY, title TEXT, model TEXT, agent TEXT, parent_id TEXT,
    directory TEXT, project_id TEXT,
    time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL
  );
  CREATE TABLE message (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
    time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL
  );
  CREATE TABLE part (
    id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL,
    time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL
  );
  CREATE INDEX message_session_time_created_id_idx ON message (session_id, time_created, id);
  CREATE INDEX part_session_idx ON part (session_id);
  CREATE INDEX part_message_id_id_idx ON part (message_id, id);
`;

interface SeedPart {
  data: Record<string, unknown>;
  timeUpdated?: number;
}
interface SeedMessage {
  id: string;
  timeCreated: number;
  timeUpdated?: number;
  data: Record<string, unknown>;
  parts: SeedPart[];
}

let tmpDir: string;
let partSeq = 0;

function newDbPath(name = 'opencode.db'): string {
  return path.join(tmpDir, `${name}-${Math.floor(Math.random() * 1e9)}.db`);
}

function withWritable(dbPath: string, fn: (db: DatabaseInstance) => void): void {
  const db = new Database(dbPath);
  try {
    db.pragma('journal_mode = WAL'); // verify the reader (NOT immutable) reads WAL DBs
    fn(db);
  } finally {
    db.close();
  }
}

function seedDb(
  dbPath: string,
  opts: {
    session?: Partial<{
      id: string;
      title: string;
      model: string | null;
      agent: string;
      parentId: string | null;
      timeCreated: number;
      timeUpdated: number;
    }>;
    messages: SeedMessage[];
  },
): string {
  withWritable(dbPath, (db) => {
    db.exec(SCHEMA_SQL);
    const s = {
      id: 'ses_test',
      title: 'Test session',
      model: 'glm-5.1',
      agent: 'build',
      parentId: null,
      timeCreated: 1_000,
      timeUpdated: 9_999,
      ...opts.session,
    };
    db.prepare(
      `INSERT INTO session (id, title, model, agent, parent_id, time_created, time_updated)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(s.id, s.title, s.model, s.agent, s.parentId, s.timeCreated, s.timeUpdated);

    const insMsg = db.prepare(
      `INSERT INTO message (id, session_id, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const insPart = db.prepare(
      `INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const m of opts.messages) {
      insMsg.run(m.id, s.id, m.timeCreated, m.timeUpdated ?? m.timeCreated, JSON.stringify(m.data));
      for (const p of m.parts) {
        const id = `prt_${String(++partSeq).padStart(6, '0')}`;
        insPart.run(
          id,
          m.id,
          s.id,
          m.timeCreated,
          p.timeUpdated ?? m.timeCreated,
          JSON.stringify(p.data),
        );
      }
    }
  });
  return dbPath;
}

function makePricing(): jest.Mocked<PricingServiceInterface> {
  return {
    calculateMessageCost: jest.fn().mockReturnValue(0.4242),
    getCatalogContextWindowSize: jest.fn().mockReturnValue(256_000),
    getContextWindowSize: jest.fn().mockReturnValue(256_000),
  };
}

// The reader's default model-catalog path is under the home dir; keep specs off the real one.
let mockHome = '';
jest.mock('node:os', () => ({
  ...jest.requireActual('node:os'),
  homedir: () => mockHome || jest.requireActual('node:os').homedir(),
}));

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-reader-'));
  mockHome = tmpDir;
});
afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
beforeEach(() => {
  partSeq = 0;
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('OpencodeSqliteV1Reader', () => {
  // Only a relational fixture exercises the step-to-message join.
  it('counts step-finish per parent model without also counting message tokens', () => {
    const dbPath = seedDb(newDbPath(), {
      messages: ['a', 'b'].map((modelID, i) => ({
        id: modelID,
        timeCreated: i + 1,
        data: { role: 'assistant', modelID, tokens: { input: 900 } },
        parts: [
          { data: { type: 'step-finish', tokens: { input: 7 + i, output: 1 }, cost: i * 0.25 } },
        ],
      })),
    });
    const reader = new OpencodeSqliteV1Reader(undefined, { busyTimeoutMs: 1, openRetries: 0 });
    expect(readOpencodeUsage(dbPath, 'ses_test').models).toMatchObject([
      { model: 'a', input: 7, output: 1, recordedCostUsd: null, evidence: 'request' },
      { model: 'b', input: 8, output: 1, recordedCostUsd: 0.25, evidence: 'request' },
    ]);
    expect(reader.readSummary(dbPath, 'ses_test').metrics.totalTokens).toBe(17);
    expect(reader.readSession(dbPath, 'ses_test').session.metrics.totalTokens).toBe(17);
    expect(readOpencodeUsage(dbPath, 'absent').ok).toBe(false);
  });

  it('fails the usage read on a locked container', () => {
    const dbPath = seedDb(newDbPath(), { messages: [] });
    const db = new Database(dbPath);
    try {
      db.pragma('journal_mode = DELETE');
      db.exec('BEGIN EXCLUSIVE');
      expect(
        readOpencodeUsage(dbPath, 'ses_test', { busyTimeoutMs: 1, openRetries: 0 }),
      ).toMatchObject({ ok: false, models: [] });
    } finally {
      db.close();
    }
  });

  describe('model catalog, context usage and cost', () => {
    /** A GLM session whose assistant rows carry OpenCode's recorded cost and (optionally) tokens. */
    function glmMessages(
      steps: { tokens?: Record<string, unknown>; cost?: number }[],
    ): SeedMessage[] {
      return steps.map((step, i) => ({
        id: `msg_${i + 1}`,
        timeCreated: 1_000 + i * 100,
        data: { role: 'assistant', modelID: 'glm-5.3', providerID: 'zai-coding-plan', ...step },
        parts: [{ data: { type: 'text', text: `step ${i + 1}` } }],
      }));
    }

    function writeCatalog(catalog: unknown): string {
      const file = newDbPath('models') + '.json';
      fs.writeFileSync(file, JSON.stringify(catalog));
      return file;
    }

    /** Full read and SQL summary must agree on every value a test asserts. */
    function readBoth(
      dbPath: string,
      options: { modelsCatalogPath: string },
      pricing?: PricingServiceInterface,
    ) {
      const reader = new OpencodeSqliteV1Reader(pricing, options);
      const full = reader.readSession(dbPath, 'ses_test').session.metrics;
      const summary = reader.readSummary(dbPath, 'ses_test').metrics;
      expect(summary).toMatchObject({
        contextWindowTokens: full.contextWindowTokens,
        totalContextTokens: full.totalContextTokens,
        costUsd: full.costUsd,
      });
      return full;
    }

    const catalogOf = (zai: number) => ({
      'zai-coding-plan': { models: { 'glm-5.3': { limit: { context: zai, output: 131_072 } } } },
      other: { models: { 'glm-5.3': { limit: { context: 128_000 } } } },
    });

    it('takes the context window from models.json by provider and model, and re-reads the file when it changes', () => {
      const dbPath = seedDb(newDbPath(), { messages: glmMessages([{}]) });
      const catalogPath = writeCatalog(catalogOf(1_000_000));
      const pricing = {
        ...makePricing(),
        getContextWindowSize: jest.fn().mockReturnValue(300_000),
      };

      expect(
        readBoth(dbPath, { modelsCatalogPath: catalogPath }, pricing).contextWindowTokens,
      ).toBe(1_000_000);

      fs.writeFileSync(catalogPath, JSON.stringify(catalogOf(2_000_000)));
      fs.utimesSync(catalogPath, new Date(), new Date(Date.now() + 5_000));
      expect(
        readBoth(dbPath, { modelsCatalogPath: catalogPath }, pricing).contextWindowTokens,
      ).toBe(2_000_000);
    });

    it.each([
      { name: 'the file is missing', file: () => path.join(tmpDir, 'no-such-models.json') },
      {
        name: 'the model is not in the file',
        file: () => writeCatalog({ 'zai-coding-plan': { models: {} } }),
      },
      {
        name: 'the file is not JSON',
        file: () => {
          const file = newDbPath('models') + '.json';
          fs.writeFileSync(file, 'not json');
          return file;
        },
      },
    ])('falls back to the pricing window, then 200,000, when $name', ({ file }) => {
      const dbPath = seedDb(newDbPath(), { messages: glmMessages([{}]) });
      const options = { modelsCatalogPath: file() };

      expect(readBoth(dbPath, options, makePricing()).contextWindowTokens).toBe(256_000);
      expect(readBoth(dbPath, options).contextWindowTokens).toBe(200_000);
    });

    it('reports the last non-zero assistant total as context usage, skipping streaming and zero-token rows', () => {
      const tokens = (input: number, output = 0) => ({
        tokens: { input, output, reasoning: 0, cache: { read: 0, write: 0 } },
      });
      const dbPath = seedDb(newDbPath(), {
        messages: glmMessages([tokens(1_000, 200), tokens(0), {}]),
      });

      const full = readBoth(dbPath, { modelsCatalogPath: writeCatalog({}) });
      expect(full.totalContextTokens).toBe(1_200);
    });

    it('uses the cost OpenCode recorded only when pricing.json lacks the model', () => {
      const dbPath = seedDb(newDbPath(), {
        messages: glmMessages([{ cost: 0.25 }, { cost: 0.5 }, {}]),
      });
      const options = { modelsCatalogPath: writeCatalog({}) };
      const unpriced = { ...makePricing(), hasPricing: jest.fn().mockReturnValue(false) };
      const priced = { ...makePricing(), hasPricing: jest.fn().mockReturnValue(true) };

      expect(readBoth(dbPath, options, unpriced).costUsd).toBe(0.75);
      expect(unpriced.calculateMessageCost).not.toHaveBeenCalled();
      expect(readBoth(dbPath, options, priced).costUsd).toBe(0.4242);
    });
  });

  describe('recorded cost of a model without a price', () => {
    const pricing = new PricingService();
    const tokens = { input: 100_000, output: 1_000 };

    interface CostMessage {
      model?: string;
      messageCost?: number;
      /** One step-finish part for each entry; undefined is a step that reports no cost. */
      stepCosts: (number | undefined)[];
    }

    function seedCosts(messages: CostMessage[]): string {
      return seedDb(newDbPath(), {
        messages: messages.map(({ model = 'unlisted-model', messageCost, stepCosts }, i) => ({
          id: `msg_${i + 1}`,
          timeCreated: 1_000 + i,
          data: { role: 'assistant', modelID: model, cost: messageCost },
          parts: [
            { data: { type: 'text', text: 'Hi' } },
            ...stepCosts.map((cost) => ({ data: { type: 'step-finish', tokens, cost } })),
          ],
        })),
      });
    }

    function sessionCost(dbPath: string): number {
      const reader = new OpencodeSqliteV1Reader(pricing);
      const full = reader.readSession(dbPath, 'ses_test').session.metrics.costUsd;
      expect(reader.readSummary(dbPath, 'ses_test').metrics.costUsd).toBe(full);
      return full;
    }

    function usageCost(dbPath: string): number {
      const usage = readOpencodeUsage(dbPath, 'ses_test');
      expect(usage.ok).toBe(true);
      return usage.models.reduce((sum, row) => sum + (row.recordedCostUsd ?? 0), 0);
    }

    it('adds it to the priced cost of another model', () => {
      const dbPath = seedCosts([
        { model: 'gpt-5.4', stepCosts: [undefined] },
        { stepCosts: [0.5] },
      ]);

      expect(sessionCost(dbPath)).toBeCloseTo(0.765, 10);
      expect(usageCost(dbPath)).toBe(0.5);
    });

    it.each([
      { name: 'on the step only', stepCosts: [0.5], messageCost: undefined, expected: 0.5 },
      { name: 'on the message only', stepCosts: [undefined], messageCost: 0.5, expected: 0.5 },
      { name: 'on both, once', stepCosts: [0.5], messageCost: 0.7, expected: 0.5 },
      { name: 'on one of two steps', stepCosts: [undefined, 0.5], messageCost: 0.7, expected: 0.5 },
      { name: 'of 0 on the step', stepCosts: [0], messageCost: 0.7, expected: 0 },
    ])('takes a recorded cost $name', ({ stepCosts, messageCost, expected }) => {
      const dbPath = seedCosts([{ stepCosts, messageCost }]);

      expect(sessionCost(dbPath)).toBe(expected);
      expect(usageCost(dbPath)).toBe(expected);
    });

    it('takes the message cost when the message has no step-finish part', () => {
      expect(sessionCost(seedCosts([{ stepCosts: [], messageCost: 0.5 }]))).toBe(0.5);
    });

    it('takes the step cost when another part of the message holds malformed JSON', () => {
      const dbPath = seedCosts([{ stepCosts: [0.5], messageCost: 0.7 }]);
      withWritable(dbPath, (db) => {
        db.prepare("UPDATE part SET data = '{' WHERE json_extract(data,'$.type') = 'text'").run();
      });

      expect(sessionCost(dbPath)).toBe(0.5);
    });

    it('keeps the recorded cost of each of two models', () => {
      const dbPath = seedCosts([
        { model: 'unlisted-a', stepCosts: [0.5] },
        { model: 'unlisted-b', stepCosts: [0.25], messageCost: 0.7 },
      ]);

      expect(sessionCost(dbPath)).toBe(0.75);
      expect(usageCost(dbPath)).toBe(0.75);
    });
  });

  describe('readSummary — native aggregate parity', () => {
    it('keeps the summary when an unrelated part holds malformed JSON, and fails the capture', () => {
      const dbPath = seedDb(newDbPath(), {
        messages: [
          {
            id: 'msg_assistant',
            timeCreated: 2_000,
            data: { role: 'assistant', modelID: 'glm-5.1' },
            parts: [
              { data: { type: 'text', text: 'Hi' } },
              { data: { type: 'step-finish', tokens: { input: 80, output: 1 } } },
            ],
          },
        ],
      });
      const db = new Database(dbPath);
      db.prepare("UPDATE part SET data = '{' WHERE json_extract(data,'$.type') = 'text'").run();
      db.close();

      const summary = new OpencodeSqliteV1Reader(makePricing()).readSummary(dbPath, 'ses_test');
      expect(summary.metrics.inputTokens).toBe(80);
      expect(readOpencodeUsage(dbPath, 'ses_test').ok).toBe(false);
    });

    it('matches every exact full-parse metric without constructing message graphs', () => {
      const pricing = makePricing();
      const dbPath = seedDb(newDbPath(), {
        messages: [
          {
            id: 'msg_user',
            timeCreated: 1_000,
            data: { role: 'user' },
            parts: [{ data: { type: 'text', text: 'Hello' } }],
          },
          {
            id: 'msg_assistant',
            timeCreated: 2_000,
            data: {
              role: 'assistant',
              modelID: 'glm-5.1',
              tokens: { input: 10, output: 3, cache: { read: 2, write: 1 } },
            },
            parts: [
              { data: { type: 'text', text: 'Hi' } },
              {
                data: {
                  type: 'step-finish',
                  tokens: { input: 10, output: 3, reasoning: 1, cache: { read: 2, write: 1 } },
                },
              },
            ],
          },
        ],
      });
      const reader = new OpencodeSqliteV1Reader(pricing);

      const full = reader.readSession(dbPath, 'ses_test').session.metrics;
      const summary = reader.readSummary(dbPath, 'ses_test').metrics;

      for (const field of [
        'inputTokens',
        'outputTokens',
        'cacheReadTokens',
        'cacheCreationTokens',
        'totalTokens',
        'compactionCount',
        'totalContextTokens',
        'contextWindowTokens',
        'costUsd',
        'primaryModel',
        'modelsUsed',
        'durationMs',
        'messageCount',
        'isOngoing',
      ] as const) {
        expect(summary[field]).toEqual(full[field]);
      }
    });
  });

  describe('readSession — normalization', () => {
    // The v1 reader takes the recorded MCP name from the tool field of the part's JSON data.
    it.each([
      { tool: 'read', input: { filePath: '/a.ts' }, label: 'read: a.ts' },
      { tool: 'read_file', input: { path: '/a.ts' }, label: 'read_file' },
    ])('reconstructs and labels a v1 $tool call', ({ tool, input, label }) => {
      const pricing = makePricing();
      const dbPath = seedDb(newDbPath(), {
        messages: [
          {
            id: 'msg_001',
            timeCreated: 1_000,
            data: { role: 'user' },
            parts: [{ data: { type: 'text', text: 'Hi' } }],
          },
          {
            id: 'msg_002',
            timeCreated: 2_000,
            data: {
              role: 'assistant',
              modelID: 'glm-5.1',
              providerID: 'zai',
              parentID: 'msg_001',
              tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 7, write: 3 } },
            },
            parts: [
              { data: { type: 'reasoning', text: 'thinking about it' } },
              {
                data: {
                  type: 'tool',
                  callID: 'call_1',
                  tool,
                  state: { status: 'completed', input, output: 'file body' },
                },
              },
              { data: { type: 'text', text: 'Done.' } },
              {
                data: {
                  type: 'step-finish',
                  tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 7, write: 3 } },
                },
              },
            ],
          },
        ],
      });

      const reader = new OpencodeSqliteV1Reader(pricing);
      const { session, sizeBytes, freshness } = reader.readSession(dbPath, 'ses_test');

      expect(session.id).toBe('ses_test');
      expect(session.providerName).toBe('opencode');
      expect(session.filePath).toBe(dbPath);
      expect(session.messages).toHaveLength(2);

      const [user, assistant] = session.messages;
      expect(user.role).toBe('user');
      expect(user.content).toEqual([{ type: 'text', text: 'Hi' }]);
      expect(user.timestamp).toEqual(new Date(1_000));

      expect(assistant.role).toBe('assistant');
      expect(assistant.parentId).toBe('msg_001');
      expect(assistant.model).toBe('glm-5.1');
      expect(assistant.timestamp).toEqual(new Date(2_000));
      // thinking → tool_call → tool_result → text, in part order
      expect(assistant.content.map((b) => b.type)).toEqual([
        'thinking',
        'tool_call',
        'tool_result',
        'text',
      ]);
      expect(assistant.toolCalls).toEqual([{ id: 'call_1', name: tool, input, isTask: false }]);
      expect(toStepLabel(assistant.toolCalls[0], session.providerName)).toBe(label);
      expect(assistant.toolResults).toEqual([
        { toolCallId: 'call_1', content: 'file body', isError: false },
      ]);
      expect(assistant.usage).toEqual({ input: 100, output: 25, cacheRead: 7, cacheCreation: 3 });

      // Metrics: token totals from step-finish (output includes reasoning).
      expect(session.metrics.inputTokens).toBe(100);
      expect(session.metrics.outputTokens).toBe(25);
      expect(session.metrics.cacheReadTokens).toBe(7);
      expect(session.metrics.cacheCreationTokens).toBe(3);
      expect(session.metrics.totalTokens).toBe(135);
      expect(session.metrics.primaryModel).toBe('glm-5.1');
      expect(session.metrics.durationMs).toBe(1_000);

      // Cost via the token-only pricing service (not session.cost / step.cost).
      expect(pricing.calculateMessageCost).toHaveBeenCalledWith('glm-5.1', 100, 25, 7, 3);
      expect(session.metrics.costUsd).toBe(0.4242);
      expect(session.metrics.contextWindowTokens).toBe(256_000);

      // Session-specific size = sum of this session's part-blob byte sizes.
      const expectedSize = countSeededPartBytes(dbPath, 'ses_test');
      expect(sizeBytes).toBe(expectedSize);

      // Freshness: part count (1 user text + 4 assistant parts) + max(time_updated).
      expect(freshness.count).toBe(5);
      expect(freshness.maxUpdated).toBe(9_999); // session.time_updated dominates here
    });

    it('maps a tool error to an errored tool_result using state.error', () => {
      const dbPath = seedDb(newDbPath(), {
        messages: [
          {
            id: 'msg_001',
            timeCreated: 1,
            data: { role: 'assistant', modelID: 'glm-5.1' },
            parts: [
              {
                data: {
                  type: 'tool',
                  callID: 'call_err',
                  tool: 'read',
                  state: {
                    status: 'error',
                    input: { filePath: '/missing' },
                    error: 'File not found',
                  },
                },
              },
            ],
          },
        ],
      });

      const { session } = new OpencodeSqliteV1Reader().readSession(dbPath, 'ses_test');
      const result = session.messages[0].toolResults[0];
      expect(result.isError).toBe(true);
      expect(result.content).toBe('File not found');
    });

    it('caps large tool outputs and flags truncation', () => {
      const big = 'X'.repeat(5_000);
      const dbPath = seedDb(newDbPath(), {
        messages: [
          {
            id: 'msg_001',
            timeCreated: 1,
            data: { role: 'assistant', modelID: 'glm-5.1' },
            parts: [
              {
                data: {
                  type: 'tool',
                  callID: 'c1',
                  tool: 'read',
                  state: { status: 'completed', input: {}, output: big },
                },
              },
            ],
          },
        ],
      });

      const reader = new OpencodeSqliteV1Reader(undefined, { maxToolOutputChars: 1_000 });
      const { session } = reader.readSession(dbPath, 'ses_test');
      const result = session.messages[0].toolResults[0];
      expect((result.content as string).length).toBe(1_000);
      expect(result.isTruncated).toBe(true);
      expect(result.fullLength).toBe(5_000);
    });

    it('emits finish→stopReason so a multi-row turn coalesces to messageCount 2 (regression target)', () => {
      // OpenCode writes ONE message row per agent STEP. A tool turn spans several
      // assistant rows, each carrying `data.finish`: 'tool-calls' (continuation —
      // another assistant step follows) or 'stop' (turn boundary). The reader maps
      // finish → stopReason ('tool-calls'→'tool_use', everything else→'end_turn') so
      // the shared coalescer (`coalesceAssistantTurns`, applied centrally in
      // getOrParse) folds the step-rows into ONE assistant turn → 1 user + 1 = 2.
      //
      // Real DB (~/.local/share/opencode/opencode.db) confirms the signal contract:
      // 'tool-calls' is the ONLY continuation value; 'stop'/'\u200B'/'other'/null are
      // always followed by a user row or are trailing — never another assistant — so
      // mapping them to end_turn is fail-safe (verified: 0 ''/other → assistant cases).
      const dbPath = seedDb(newDbPath(), {
        messages: [
          {
            id: 'msg_user',
            timeCreated: 1_000,
            data: { role: 'user' },
            parts: [{ data: { type: 'text', text: 'Check and fix the bug' } }],
          },
          {
            id: 'msg_asst_1',
            timeCreated: 2_000,
            data: {
              role: 'assistant',
              modelID: 'glm-5.1',
              parentID: 'msg_user',
              finish: 'tool-calls',
              tokens: { input: 200, output: 60, reasoning: 10, cache: { read: 5, write: 5 } },
            },
            parts: [
              { data: { type: 'text', text: 'Let me investigate.' } },
              {
                data: {
                  type: 'tool',
                  callID: 'call_1',
                  tool: 'read',
                  state: {
                    status: 'completed',
                    input: { filePath: '/src/auth.ts' },
                    output: 'file contents',
                  },
                },
              },
              {
                data: {
                  type: 'step-finish',
                  tokens: { input: 200, output: 60, reasoning: 10, cache: { read: 5, write: 5 } },
                },
              },
            ],
          },
          {
            id: 'msg_asst_2',
            timeCreated: 3_000,
            data: {
              role: 'assistant',
              modelID: 'glm-5.1',
              parentID: 'msg_asst_1',
              finish: 'tool-calls',
              tokens: { input: 300, output: 40, cache: { read: 10 } },
            },
            parts: [
              { data: { type: 'text', text: 'Found it, applying the fix.' } },
              {
                data: {
                  type: 'tool',
                  callID: 'call_2',
                  tool: 'write',
                  state: {
                    status: 'completed',
                    input: { filePath: '/src/auth.ts' },
                    output: 'ok',
                  },
                },
              },
              {
                data: {
                  type: 'step-finish',
                  tokens: { input: 300, output: 40, cache: { read: 10 } },
                },
              },
            ],
          },
          {
            id: 'msg_asst_3',
            timeCreated: 4_000,
            data: {
              role: 'assistant',
              modelID: 'glm-5.1',
              parentID: 'msg_asst_2',
              finish: 'stop',
              tokens: { input: 400, output: 20, cache: { read: 15 } },
            },
            parts: [
              { data: { type: 'text', text: 'All done.' } },
              {
                data: {
                  type: 'step-finish',
                  tokens: { input: 400, output: 20, cache: { read: 15 } },
                },
              },
            ],
          },
        ],
      });

      const { session } = new OpencodeSqliteV1Reader().readSession(dbPath, 'ses_test');

      // RAW reader output: one message per row — NO coalescing in the reader (the
      // shared coalescer runs centrally in getOrParse). 1 user + 3 assistant steps.
      expect(session.messages).toHaveLength(4);
      expect(session.metrics.messageCount).toBe(4);
      expect(session.messages.map((m) => m.role)).toEqual([
        'user',
        'assistant',
        'assistant',
        'assistant',
      ]);

      // The reader emits the turn-boundary signal on each assistant step.
      expect(session.messages[0].stopReason).toBeUndefined(); // user — no signal
      expect(session.messages[1].stopReason).toBe('tool_use'); // finish: 'tool-calls'
      expect(session.messages[2].stopReason).toBe('tool_use'); // finish: 'tool-calls'
      expect(session.messages[3].stopReason).toBe('end_turn'); // finish: 'stop'

      // Apply the shared coalescer (the central pass in getOrParse) → step-rows
      // collapse into ONE assistant turn.
      const coalesced = coalesceAssistantTurns(session);
      expect(coalesced.messages).toHaveLength(2);
      expect(coalesced.metrics.messageCount).toBe(2);
      expect(coalesced.messages.map((m) => m.role)).toEqual(['user', 'assistant']);

      const asst = coalesced.messages[1];
      // Both rounds' tool calls + results preserved on the single assistant (no data loss).
      expect(asst.toolCalls.map((c) => c.id)).toEqual(['call_1', 'call_2']);
      expect(asst.toolResults.map((r) => r.toolCallId)).toEqual(['call_1', 'call_2']);
      // Semantic-step order preserved across the folded rows:
      // text → tool_call → tool_result → text → tool_call → tool_result → text.
      expect(asst.content.map((b) => b.type)).toEqual([
        'text',
        'tool_call',
        'tool_result',
        'text',
        'tool_call',
        'tool_result',
        'text',
      ]);
      // The coalesced turn adopts the LAST step's boundary signal.
      expect(asst.stopReason).toBe('end_turn');
      // Per-message usage is summed across the folded steps (output includes reasoning).
      expect(asst.usage).toEqual({
        input: 200 + 300 + 400,
        output: 60 + 10 + 40 + 20,
        cacheRead: 5 + 10 + 15,
        cacheCreation: 5,
      });
      // isSidechain stays false (subagents are child sessions — not in a parent read).
      expect(asst.isSidechain).toBe(false);
    });

    it('maps every non-tool-calls finish value to end_turn (boundary), never tool_use', () => {
      // Fail-safe contract: only 'tool-calls' is a continuation. 'stop', '',
      // 'other', and a missing finish key are all boundaries → end_turn.
      for (const finish of ['stop', '', 'other', undefined]) {
        const dbPath = seedDb(newDbPath(), {
          messages: [
            {
              id: 'msg_u',
              timeCreated: 1,
              data: { role: 'user' },
              parts: [{ data: { type: 'text', text: 'q' } }],
            },
            {
              id: 'msg_a',
              timeCreated: 2,
              data:
                finish === undefined
                  ? { role: 'assistant', modelID: 'm' }
                  : { role: 'assistant', modelID: 'm', finish },
              parts: [{ data: { type: 'text', text: 'a' } }],
            },
          ],
        });
        const { session } = new OpencodeSqliteV1Reader().readSession(dbPath, 'ses_test');
        expect(session.messages[1].stopReason).toBe('end_turn');
      }
    });

    it('marks compaction (isCompactSummary + compactionCount) and renders patch markers', () => {
      const dbPath = seedDb(newDbPath(), {
        messages: [
          {
            id: 'msg_001',
            timeCreated: 1,
            data: { role: 'assistant', modelID: 'glm-5.1' },
            parts: [{ data: { type: 'compaction', auto: true, overflow: false } }],
          },
          {
            id: 'msg_002',
            timeCreated: 2,
            data: { role: 'assistant', modelID: 'glm-5.1' },
            parts: [{ data: { type: 'patch', hash: 'h', files: ['/a.ts', '/b.ts'] } }],
          },
        ],
      });

      const { session } = new OpencodeSqliteV1Reader().readSession(dbPath, 'ses_test');
      expect(session.metrics.compactionCount).toBe(1);
      expect(session.messages[0].isCompactSummary).toBe(true);
      const patchText = session.messages[1].content[0];
      expect(patchText).toEqual({
        type: 'text',
        text: '📝 Updated 2 file(s):\n- /a.ts\n- /b.ts',
      });
    });

    it('drops empty messages (pure step boundaries) but still counts their tokens', () => {
      const dbPath = seedDb(newDbPath(), {
        messages: [
          {
            id: 'msg_001',
            timeCreated: 1,
            data: { role: 'user' },
            parts: [{ data: { type: 'text', text: 'hi' } }],
          },
          {
            id: 'msg_002',
            timeCreated: 2,
            data: { role: 'assistant', modelID: 'glm-5.1' },
            parts: [
              { data: { type: 'step-start', snapshot: 's' } },
              {
                data: {
                  type: 'step-finish',
                  tokens: { input: 50, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
                },
              },
            ],
          },
        ],
      });

      const { session } = new OpencodeSqliteV1Reader().readSession(dbPath, 'ses_test');
      // Empty assistant message dropped → only the user message remains.
      expect(session.messages).toHaveLength(1);
      // But its step-finish tokens are still in the totals.
      expect(session.metrics.inputTokens).toBe(50);
      expect(session.metrics.outputTokens).toBe(10);
    });

    it('collects modelsUsed when more than one model appears', () => {
      const dbPath = seedDb(newDbPath(), {
        session: { model: null },
        messages: [
          {
            id: 'm1',
            timeCreated: 1,
            data: { role: 'assistant', modelID: 'glm-5.1' },
            parts: [{ data: { type: 'text', text: 'a' } }],
          },
          {
            id: 'm2',
            timeCreated: 2,
            data: { role: 'assistant', modelID: 'glm-4.6' },
            parts: [{ data: { type: 'text', text: 'b' } }],
          },
        ],
      });

      const { session } = new OpencodeSqliteV1Reader().readSession(dbPath, 'ses_test');
      expect(session.metrics.primaryModel).toBe('glm-5.1'); // first observed
      expect(session.metrics.modelsUsed).toEqual(expect.arrayContaining(['glm-5.1', 'glm-4.6']));
    });

    it('extracts primaryModel id from the JSON session.model column when messages lack modelID', () => {
      const dbPath = seedDb(newDbPath(), {
        session: { model: JSON.stringify({ id: 'claude-sonnet-4-6', providerID: 'anthropic' }) },
        messages: [
          {
            id: 'm1',
            timeCreated: 1,
            data: { role: 'user' }, // no modelID anywhere in messages
            parts: [{ data: { type: 'text', text: 'hi' } }],
          },
        ],
      });

      const { session } = new OpencodeSqliteV1Reader().readSession(dbPath, 'ses_test');
      expect(session.metrics.primaryModel).toBe('claude-sonnet-4-6');
    });
  });

  describe('getFreshness', () => {
    it('returns part count and max time_updated for the session', () => {
      const dbPath = seedDb(newDbPath(), {
        session: { timeUpdated: 100 },
        messages: [
          {
            id: 'm1',
            timeCreated: 10,
            timeUpdated: 500,
            data: { role: 'user' },
            parts: [
              { data: { type: 'text', text: 'a' }, timeUpdated: 300 },
              { data: { type: 'text', text: 'b' }, timeUpdated: 800 },
            ],
          },
        ],
      });

      const fresh = new OpencodeSqliteV1Reader().getFreshness(dbPath, 'ses_test');
      expect(fresh.count).toBe(2);
      expect(fresh.maxUpdated).toBe(800); // max across part/message/session time_updated
    });
  });

  describe('findSessionCandidates', () => {
    function seedCandidate(
      db: DatabaseInstance,
      id: string,
      directory: string,
      timeCreated: number,
    ): void {
      db.prepare(
        `INSERT INTO session (id, title, model, agent, parent_id, directory, time_created, time_updated)
         VALUES (?, '', NULL, '', NULL, ?, ?, ?)`,
      ).run(id, directory, timeCreated, timeCreated);
    }

    it('matches by directory within the launch window, ranked by closeness', () => {
      const dbPath = newDbPath('disc');
      withWritable(dbPath, (db) => {
        db.exec(SCHEMA_SQL);
        seedCandidate(db, 'ses_close', '/home/me/proj', 10_000);
        seedCandidate(db, 'ses_child', '/home/me/proj', 10_100);
        db.exec("UPDATE session SET parent_id='ses_close' WHERE id='ses_child'");
        seedCandidate(db, 'ses_near', '/home/me/proj', 10_500);
        seedCandidate(db, 'ses_other_dir', '/home/me/elsewhere', 10_050);
        seedCandidate(db, 'ses_out_of_window', '/home/me/proj', 999_999);
      });

      const candidates = new OpencodeSqliteV1Reader().findSessionCandidates(dbPath, {
        directory: '/home/me/proj',
        startedAtMs: 10_100,
        windowMs: 2_000,
      });

      // out-of-window and other-directory excluded; closest first.
      expect(candidates.map((c) => c.providerSessionId)).toEqual(['ses_close', 'ses_near']);
    });

    it('also matches via the owning project.worktree', () => {
      const dbPath = newDbPath('disc-wt');
      withWritable(dbPath, (db) => {
        db.exec(SCHEMA_SQL);
        db.prepare(`INSERT INTO project (id, worktree) VALUES ('p1', '/home/me/wt')`).run();
        // directory does NOT match; only the owning project's worktree does.
        db.prepare(
          `INSERT INTO session (id, title, model, agent, parent_id, directory, project_id, time_created, time_updated)
           VALUES ('ses_wt', '', NULL, '', NULL, '/somewhere/else', 'p1', 10000, 10000)`,
        ).run();
        db.exec('ALTER TABLE session DROP COLUMN parent_id');
      });

      const candidates = new OpencodeSqliteV1Reader().findSessionCandidates(dbPath, {
        directory: '/home/me/wt',
        startedAtMs: 10_000,
        windowMs: 1_000,
      });
      expect(candidates.map((c) => c.providerSessionId)).toEqual(['ses_wt']);
    });
  });

  describe('error handling', () => {
    it('throws NotFoundError for an unknown session id', () => {
      const dbPath = seedDb(newDbPath(), {
        messages: [
          {
            id: 'm1',
            timeCreated: 1,
            data: { role: 'user' },
            parts: [{ data: { type: 'text', text: 'x' } }],
          },
        ],
      });
      expect(() => new OpencodeSqliteV1Reader().readSession(dbPath, 'ses_missing')).toThrow(
        NotFoundError,
      );
    });

    it('throws ValidationError when the DB file does not exist (fileMustExist)', () => {
      const missing = newDbPath('does-not-exist');
      expect(() => new OpencodeSqliteV1Reader().readSession(missing, 'ses_test')).toThrow(
        ValidationError,
      );
    });

    it('fails gracefully (ValidationError) on schema drift — missing table', () => {
      const dbPath = newDbPath('drift');
      withWritable(dbPath, (db) => {
        db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, time_updated INTEGER);`);
        // no message / part tables
      });
      expect(() => new OpencodeSqliteV1Reader().readSession(dbPath, 'ses_test')).toThrow(
        ValidationError,
      );
    });

    it('fails gracefully (ValidationError) on schema drift — missing column', () => {
      const dbPath = newDbPath('drift-col');
      withWritable(dbPath, (db) => {
        db.exec(`
          CREATE TABLE session (id TEXT PRIMARY KEY, time_updated INTEGER);
          CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT);  -- missing 'data'
          CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);
        `);
      });
      expect(() => new OpencodeSqliteV1Reader().getFreshness(dbPath, 'ses_test')).toThrow(
        /schema drift/i,
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Local helper: exact UTF-8 byte size of a session's part blobs (oracle)
// ---------------------------------------------------------------------------

function countSeededPartBytes(dbPath: string, sessionId: string): number {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.prepare('SELECT data FROM part WHERE session_id = ?').all(sessionId) as {
      data: string;
    }[];
    return rows.reduce((sum, r) => sum + Buffer.byteLength(r.data, 'utf8'), 0);
  } finally {
    db.close();
  }
}
