import { SessionUsageStore } from '../storage/sessions/session-usage.store';
import { Test, type TestingModule } from '@nestjs/testing';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestDatabase } from '../../common/test/test-database.helper';
import { DB_CONNECTION } from '../storage/db/db.provider';
import { TranscriptPathValidator } from '../session-reader/services/transcript-path-validator.service';
import { PricingService } from '../session-reader/services/pricing.service';
import { extractClaudeUsage } from '../session-reader/parsers/claude-jsonl.parser';
import {
  createOpencodeFixtureDb,
  createUpgradedOpencodeFixtureDb,
} from '../session-reader/__fixtures__/opencode-fixture-db';
import { withWritableOpencodeDb } from '../session-reader/__fixtures__/opencode-v2-fixture-db';
import { SessionUsageModule } from './session-usage.module';
import { NativeChildUsageReader } from './native-child-usage.reader';

const model = 'claude-sonnet-4-5-20250929-v1:0';
const jsonl = (...lines: object[]) => lines.map((l) => JSON.stringify(l) + '\n').join('');
const request = (id: string, input: number, agentId = 'a') => ({
  type: 'assistant',
  sessionId: 'root',
  agentId,
  isSidechain: true,
  requestId: id,
  message: { id, model, usage: { input_tokens: input, output_tokens: 1 } },
});
const meta = (id: string, parent: string, extra = {}) => ({
  type: 'session_meta',
  payload: { id, source: { subagent: { thread_spawn: { parent_thread_id: parent } } }, ...extra },
});
const counter = (input: number) => ({
  type: 'event_msg',
  payload: {
    type: 'token_count',
    info: { total_token_usage: { input_tokens: input, cached_input_tokens: 5, output_tokens: 2 } },
  },
});
const record = (thread_id: string, input: number) => ({
  type: 'token_usage_record',
  payload: {
    thread_id,
    response_id: 'response',
    model,
    usage: { input_tokens: input, output_tokens: 1 },
  },
});
const link = (id: string) => ({
  type: 'event_msg',
  payload: { type: 'item_completed', item: { agent_thread_id: id } },
});

describe('NativeChildUsageReader', () => {
  let dir: string, folder: string, file: string;
  let database: ReturnType<typeof createTestDatabase>;
  let module: TestingModule;
  let reader: NativeChildUsageReader;
  const claude = () => ({ providerName: 'claude', transcriptPath: join(dir, 'root.jsonl') });
  beforeEach(async () => {
    dir = fs.mkdtempSync(join(tmpdir(), 'child-usage-'));
    folder = join(dir, 'root', 'subagents');
    fs.mkdirSync(folder, { recursive: true });
    file = join(folder, 'agent-a.jsonl');
    fs.writeFileSync(claude().transcriptPath, '');
    database = createTestDatabase();
    module = await Test.createTestingModule({ imports: [SessionUsageModule] })
      .overrideProvider(DB_CONNECTION)
      .useValue(database.db)
      .overrideProvider(TranscriptPathValidator)
      .useValue(new TranscriptPathValidator({ claude: [dir], codex: [dir], opencode: [dir] }))
      .compile();
    reader = module.get(NativeChildUsageReader);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await module.close();
    database.sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('prices final blocks per request and reuses a compact summary until the file changes', async () => {
    const pricing = new PricingService();
    const first = request('one', 250000);
    fs.writeFileSync(
      file,
      jsonl(request('one', 4), first, request('two', 100000), {
        ...request('err', 999),
        isApiErrorMessage: true,
      }) + '{"type":',
    );
    const reads = jest.spyOn(fs, 'createReadStream');
    const parent = { ...claude(), inlineRequests: extractClaudeUsage(jsonl(first)).inlineRequests };
    const result = await reader.read(parent);
    expect(result).toMatchObject({
      count: 1,
      limitations: [],
      models: [{ model, input: 350000, output: 2, requestCount: 2 }],
    });
    expect(result.models[0].costUsd).toBeCloseTo(
      pricing.calculateMessageCost(model, 250000, 1, 0, 0) +
        pricing.calculateMessageCost(model, 100000, 1, 0, 0),
      10,
    );
    expect(await reader.read(parent)).toEqual(result);
    expect(reads).toHaveBeenCalledTimes(1);
    fs.appendFileSync(file, '"system"}\n' + jsonl(request('three', 1)));
    const changed = await reader.read(parent);
    expect(changed.revision).not.toBe(result.revision);
    expect(changed.models[0].input).toBe(350001);
  });

  it('prices different models independently and ignores foreign or synthetic rows in the same file', async () => {
    const second = request('second', 20);
    const synthetic = request('synthetic', 900);
    second.message.model = 'claude-sonnet-4-6';
    synthetic.message.model = '<synthetic>';
    fs.writeFileSync(
      file,
      jsonl(request('first', 10), second, synthetic, request('foreign', 900, 'other')),
    );
    const pricing = new PricingService();
    expect((await reader.read(claude())).models).toMatchObject([
      { model, input: 10, costUsd: pricing.calculateMessageCost(model, 10, 1, 0, 0) },
      {
        model: second.message.model,
        input: 20,
        costUsd: pricing.calculateMessageCost(second.message.model, 20, 1, 0, 0),
      },
    ]);
  });

  it('skips wrong owners and independent sessions, and does not infer a missing child from a copy', async () => {
    fs.writeFileSync(
      file,
      jsonl(request('other', 9, 'wrong'), { ...request('wrong', 9), sessionId: 'other' }),
    );
    const bound = join(folder, 'agent-b.jsonl');
    fs.writeFileSync(bound, jsonl(request('bound', 9, 'b')));
    database.sqlite
      .prepare(
        "INSERT INTO sessions(id,status,started_at,transcript_path,created_at,updated_at) VALUES ('independent','running','0',?,'0','0')",
      )
      .run(bound);
    fs.writeFileSync(join(dir, 'agent-old.jsonl'), jsonl(request('old', 9, 'old')));
    expect(await reader.read(claude())).toMatchObject({ count: 0, models: [] });
    fs.rmSync(folder, { recursive: true });
    expect(await reader.read({ ...claude(), links: ['copied'] })).toMatchObject({
      count: 0,
      limitations: [],
    });
    const inlineRequests = extractClaudeUsage(jsonl(request('one', 40))).inlineRequests;
    expect(await reader.read({ ...claude(), inlineRequests })).toMatchObject({
      count: 1,
      models: [{ input: 40 }],
    });
  });

  const inlineOf = (...rows: object[]) => extractClaudeUsage(jsonl(...rows)).inlineRequests;
  const anonymous = { ...request('anon', 7), agentId: undefined };
  it.each([
    [
      'two inline agents and another file child',
      [request('ra', 40, 'a'), request('rb', 5, 'b')],
      { c: [request('rc', 10, 'c')] },
      3,
      55,
    ],
    [
      'an unidentified inline request beside a known agent',
      [anonymous],
      { a: [request('one', 40)] },
      1,
      47,
    ],
    ['only unidentified inline requests', [anonymous], {}, 1, 7],
  ])('counts each known agent once: %s', async (_case, inline, files, count, input) => {
    for (const [agent, rows] of Object.entries(files))
      fs.writeFileSync(join(folder, `agent-${agent}.jsonl`), jsonl(...rows));
    expect(await reader.read({ ...claude(), inlineRequests: inlineOf(...inline) })).toMatchObject({
      count,
      models: [{ input }],
    });
  });

  it('keeps the agent count when an inline agent’s file appears later', async () => {
    const parent = {
      ...claude(),
      inlineRequests: inlineOf(request('one', 40), request('only', 5), request('rb', 5, 'b')),
    };
    expect(await reader.read(parent)).toMatchObject({ count: 2, models: [{ input: 50 }] });
    fs.writeFileSync(file, jsonl(request('one', 40)));
    expect(await reader.read(parent)).toMatchObject({ count: 2, models: [{ input: 50 }] });
  });

  it('skips a malformed child, fails strict reads and notices recovery', async () => {
    fs.writeFileSync(file, jsonl(request('a', 4)) + 'bad\n');
    const bad = await reader.read(claude());
    expect(bad).toMatchObject({ models: [], limitations: ['child_unreadable'] });
    expect(await reader.read(claude(), 'strict')).toMatchObject({
      ok: false,
      children: [{ ok: false }],
    });
    fs.writeFileSync(file, jsonl(request('a', 7)));
    const recovered = await reader.read(claude());
    expect(recovered.revision).not.toBe(bad.revision);
    expect(recovered).toMatchObject({ ok: true, limitations: [], models: [{ input: 7 }] });
  });

  it('caps concurrent streams and stops on an expired deadline', async () => {
    for (let i = 0; i < 10; i++)
      fs.writeFileSync(
        join(folder, 'agent-' + i + '.jsonl'),
        jsonl(request('r' + i, 1, String(i))),
      );
    const open = fs.createReadStream;
    let active = 0,
      peak = 0;
    jest.spyOn(fs, 'createReadStream').mockImplementation((...args) => {
      const stream = open(...args);
      peak = Math.max(peak, ++active);
      stream.once('close', () => active--);
      return stream;
    });
    expect((await reader.read(claude(), 'strict', Date.now() - 1)).ok).toBe(false);
    expect(peak).toBe(0);
    const results = await Promise.all([reader.read(claude()), reader.read(claude())]);
    expect(results.map((r) => r.count)).toEqual([10, 10]);
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(0);
  });

  it('returns at the deadline even if a filesystem lookup is still pending', async () => {
    jest.useFakeTimers();
    try {
      const pending = reader.read(claude(), 'strict', Date.now() + 10);
      jest.advanceTimersByTime(10);
      await expect(pending).resolves.toMatchObject({
        ok: false,
        limitations: ['child_unreadable'],
      });
    } finally {
      jest.useRealTimers();
    }
  });

  function rollout(id: string, ...entries: object[]) {
    const date = join(dir, '2026', '01', '02');
    fs.mkdirSync(date, { recursive: true });
    const path = join(date, 'rollout-time-' + id + '.jsonl');
    fs.writeFileSync(path, jsonl(...entries));
    return path;
  }
  it('pins fork identity and counts only owned records, following nested counter-only links', async () => {
    const transcriptPath = rollout('root');
    rollout(
      'fork',
      meta('fork', 'root', { forked_from_id: 'ancestor' }),
      meta('ancestor', 'other'),
      counter(999),
      record('ancestor', 900),
      record('fork', 4),
      record('fork', 40),
      link('nested'),
    );
    rollout(
      'nested',
      meta('nested', 'fork'),
      { type: 'turn_context', payload: { model } },
      counter(15),
    );
    rollout('copied', meta('copied', 'ancestor'), record('copied', 1000));
    const result = await reader.read({
      providerName: 'codex',
      transcriptPath,
      providerSessionId: 'root',
      links: ['fork', 'copied', 'fork'],
    });
    expect(result).toMatchObject({
      count: 2,
      models: [{ input: 50, cacheRead: 5, output: 3 }],
      limitations: ['children_partial'],
    });
  });
  it('reports absent and ambiguous links and retries when a unique child appears', async () => {
    const transcriptPath = rollout('root');
    const parent = {
      providerName: 'codex',
      transcriptPath,
      providerSessionId: 'root',
      links: ['late'],
    };
    const missing = await reader.read(parent);
    expect(missing.limitations).toEqual(['child_unlocated']);
    const path = rollout('late', meta('late', 'root'), record('late', 5));
    const duplicate = path.replace('rollout-time', 'rollout-copy');
    fs.copyFileSync(path, duplicate);
    expect(await reader.read(parent)).toMatchObject({ count: 0, limitations: ['child_unlocated'] });
    fs.unlinkSync(duplicate);
    const found = await reader.read(parent);
    expect(found.revision).not.toBe(missing.revision);
    expect(found).toMatchObject({ count: 1, models: [{ input: 5 }], limitations: [] });
    fs.copyFileSync(path, duplicate);
    expect(await reader.read(parent)).toMatchObject({ count: 0, limitations: ['child_unlocated'] });
  });

  // Integration: the saved work is folder listings, which only a real directory tree shows.
  it('lists no folder again for an unlocated link until a date folder changes', async () => {
    const transcriptPath = rollout('root');
    const parent = {
      providerName: 'codex',
      transcriptPath,
      providerSessionId: 'root',
      links: ['late'],
    };
    // A miss is kept only for folder stamps older than a second.
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000);
    const listings = jest.spyOn(fs.promises, 'readdir');
    const missing = await reader.read(parent);
    expect(missing.limitations).toEqual(['child_unlocated']);
    listings.mockClear();
    expect(await reader.read(parent)).toEqual(missing);
    expect(listings).not.toHaveBeenCalled();
    const tomorrow = join(dir, '2026', '01', '03');
    fs.mkdirSync(tomorrow);
    fs.writeFileSync(
      join(tomorrow, 'rollout-time-late.jsonl'),
      jsonl(meta('late', 'root'), record('late', 5)),
    );
    expect(await reader.read(parent)).toMatchObject({
      count: 1,
      models: [{ input: 5 }],
      limitations: [],
    });
  });

  const response = (id: string) => ({ type: 'response_item', payload: { response_id: id } });
  const usageRecord = (response_id: string, usage: object) => ({
    type: 'token_usage_record',
    payload: { thread_id: 'kid', response_id, model, usage },
  });
  const total = (input: number, output: number) => ({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { input_tokens: input, output_tokens: output } },
    },
  });
  it.each([
    ['an unmatched response', [response('r2')], [40, 1], ['children_partial']],
    [
      'a second record without input',
      [response('r2'), usageRecord('r2', { output_tokens: 1 })],
      [40, 1],
      ['children_partial'],
    ],
    [
      'complete records and a counter',
      [response('r2'), usageRecord('r2', { input_tokens: 10, output_tokens: 1 }), total(50, 2)],
      [50, 2],
      [],
    ],
    ['a usable counter', [total(40, 1), response('r2')], [40, 1], []],
  ] as const)(
    'keeps a non-fork child’s verified request after %s, in display and strict reads',
    async (_case, tail, [input, output], limitations) => {
      const transcriptPath = rollout('root');
      rollout(
        'kid',
        meta('kid', 'root'),
        response('r1'),
        usageRecord('r1', { input_tokens: 40, output_tokens: 1 }),
        ...tail,
      );
      const parent = { providerName: 'codex', transcriptPath, providerSessionId: 'root' };
      for (const mode of ['display', 'strict'] as const)
        expect(await reader.read({ ...parent, links: ['kid'] }, mode)).toMatchObject({
          ok: true,
          count: 1,
          models: [{ input, output }],
          limitations,
        });
    },
  );

  it.each(['empty', 'missing'])(
    'matches cold discovery when a duplicate appears in a previously %s date folder and disappears',
    async (initial) => {
      const transcriptPath = rollout('root');
      const original = rollout('one', meta('one', 'root'), record('one', 10));
      const other = rollout('two', meta('two', 'root'), record('two', 20));
      const yesterday = join(dir, '2026', '01', '01');
      if (initial === 'empty') fs.mkdirSync(yesterday);
      const tomorrow = join(dir, '2026', '01', '03');
      fs.mkdirSync(tomorrow);
      fs.renameSync(other, join(tomorrow, 'rollout-time-two.jsonl'));
      const copy = join(yesterday, 'rollout-copy-one.jsonl');
      const parent = {
        providerName: 'codex',
        transcriptPath,
        providerSessionId: 'root',
        links: ['one', 'two'],
      };
      const reads = jest.spyOn(fs, 'createReadStream');
      const originalLedger = await reader.read(parent);
      expect(originalLedger).toMatchObject({ count: 2, models: [{ input: 30 }], limitations: [] });
      expect(await reader.read(parent)).toEqual(originalLedger);
      expect(reads).toHaveBeenCalledTimes(2);
      if (initial === 'missing') fs.mkdirSync(yesterday);
      fs.copyFileSync(original, copy);
      const result = await reader.read(parent);
      const cold = new NativeChildUsageReader(
        module.get(TranscriptPathValidator),
        module.get(SessionUsageStore),
        new PricingService(),
      );
      const coldLedger = await cold.read(parent);
      expect(coldLedger).toMatchObject({
        count: 1,
        models: [{ input: 20 }],
        limitations: ['child_unlocated'],
      });
      expect(result).toEqual(coldLedger);
      fs.unlinkSync(copy);
      expect(await reader.read(parent)).toEqual(originalLedger);
      expect(reads).toHaveBeenCalledTimes(3);
    },
  );

  it('refuses child aliases and skips sync conflicts', async () => {
    const target = join(dir, 'target');
    fs.writeFileSync(target, jsonl(request('owned', 50)));
    fs.symlinkSync(target, file);
    fs.writeFileSync(join(folder, 'agent-b.sync-conflict-1.jsonl'), 'bad\n');
    expect(await reader.read(claude())).toMatchObject({
      count: 0,
      models: [],
      children: [{ key: 'a', ok: false }],
      limitations: ['child_unreadable'],
    });
  });

  it('follows a link from the previous day, breaks cycles and reports the fourth level', async () => {
    const transcriptPath = rollout('root');
    const first = rollout('first', meta('first', 'root'), record('first', 10), link('second'));
    const yesterday = join(dir, '2026', '01', '01');
    fs.mkdirSync(yesterday);
    fs.renameSync(first, join(yesterday, 'rollout-time-first.jsonl'));
    rollout('second', meta('second', 'first'), record('second', 20), link('root'), link('third'));
    rollout('third', meta('third', 'second'), record('third', 30), link('fourth'));
    rollout('fourth', meta('fourth', 'third'), record('fourth', 40));
    expect(
      await reader.read({
        providerName: 'codex',
        transcriptPath,
        providerSessionId: 'root',
        links: ['first'],
      }),
    ).toMatchObject({ count: 3, models: [{ input: 60 }], limitations: ['children_partial'] });
  });

  it('updates depth limitations without a change to the third OpenCode child', async () => {
    const path = join(dir, 'db');
    createOpencodeFixtureDb(
      path,
      ['root', 'a', 'b', 'c', 'd'].map((id, i, ids) => ({
        id,
        parentId: ids[i - 1],
        messages: [],
      })),
    );
    const parent = { providerName: 'opencode', transcriptPath: path, providerSessionId: 'root' };
    expect(await reader.read(parent)).toMatchObject({
      count: 3,
      limitations: ['children_partial'],
    });
    withWritableOpencodeDb(path, (db) => db.exec("DELETE FROM session WHERE id='d'"));
    expect(await reader.read(parent)).toMatchObject({ count: 3, limitations: [] });
  });

  it.each(['v1', 'v2'])(
    'walks only the selected %s layout, pricing each step and noticing grandchild edits',
    async (layout) => {
      const path = join(dir, 'opencode.db');
      const sessions = [
        ['root', null, 100],
        ['first', 'root', 40],
        ['second', 'root', 10],
        ['grand', 'first', 25],
        ['other', null, 900],
      ] as const;
      const legacySessions = sessions.map(([id, parentId, input]) => ({
        id,
        parentId,
        messages: [
          {
            id: 'm' + id,
            timeCreated: 1,
            data: { role: 'assistant', modelID: 'unknown' },
            parts: [0, 1].map((n) => ({
              id: id + n,
              data: {
                type: 'step-finish',
                tokens: { input: n === 0 ? Math.floor(input / 2) : Math.ceil(input / 2) },
                cost: 0.25,
              },
            })),
          },
        ],
      }));
      if (layout === 'v1') createOpencodeFixtureDb(path, legacySessions);
      else {
        const v2Sessions = [...sessions, ['fork', 'root', 600] as const].map(
          ([id, parentId, input]) => ({
            id,
            parentId,
            directory: '/test',
            projectId: 'p',
            timeCreated: 2000,
            messages: [
              {
                id: 'm' + id,
                type: 'assistant',
                seq: 1,
                timeCreated: 1,
                data: { model: { id: 'unknown' }, tokens: { input }, cost: 0.5 },
              },
            ],
          }),
        );
        createUpgradedOpencodeFixtureDb(path, {
          legacySessions,
          v2Sessions,
          projects: [{ id: 'p', worktree: '/test' }],
        });
        withWritableOpencodeDb(path, (db) =>
          db.exec("UPDATE session_v2 SET fork_session_id='root' WHERE id='fork'"),
        );
      }
      const parent = { providerName: 'opencode', transcriptPath: path, providerSessionId: 'root' };
      const result = await reader.read(parent);
      expect(result).toMatchObject({
        count: 3,
        limitations: [],
        models: [{ input: 75, costUsd: 1.5 }],
      });
      const table = layout === 'v1' ? 'part' : 'session_message';
      withWritableOpencodeDb(path, (db) =>
        db.exec(
          'UPDATE ' +
            table +
            " SET time_updated=5000,data=json_set(data,'$.tokens.input',40) WHERE session_id='grand'",
        ),
      );
      const changed = await reader.read(parent);
      expect(changed.revision).not.toEqual(result.revision);
      expect(changed.models[0].input).toBe(layout === 'v1' ? 130 : 90);
      withWritableOpencodeDb(path, (db) =>
        db.exec(
          layout === 'v1'
            ? 'ALTER TABLE session DROP COLUMN parent_id'
            : 'DROP INDEX session_v2_parent_idx; ALTER TABLE session_v2 DROP COLUMN parent_id',
        ),
      );
      expect(await reader.read(parent)).toMatchObject({ count: 0, limitations: [] });
    },
  );
});
