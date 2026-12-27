import Database from 'better-sqlite3';
import fs, {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { sessionTranscriptUpdatedEvent } from '../../events/catalog/session.transcript.updated';
import { sessionTranscriptEndedEvent } from '../../events/catalog/session.transcript.ended';
import { readChildUsage } from '../services/compose-session-usage';
import type { EventsService } from '../../events/services/events.service';
import type { SessionsService } from '../../sessions/services/sessions.service';
import { NativeChildUsageReader } from '../../session-usage/native-child-usage.reader';
import { SessionUsageStore } from '../../storage/sessions/session-usage.store';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { TranscriptPathValidator } from '../services/transcript-path-validator.service';
import { SessionReaderAdapterFactory } from '../adapters/session-reader-adapter.factory';
import { ClaudeSessionReaderAdapter } from '../adapters/claude-session-reader.adapter';
import { CodexSessionReaderAdapter } from '../adapters/codex-session-reader.adapter';
import { OpenCodeSessionReaderAdapter } from '../adapters/opencode-session-reader.adapter';
import { SessionReaderService } from '../services/session-reader.service';
import { SessionReaderController } from '../controllers/session-reader.controller';
import { TranscriptWatcherService } from '../services/transcript-watcher.service';
import { SessionCacheService } from '../services/session-cache.service';
import { PricingService } from '../services/pricing.service';
import { activeRefreshOf, advancePollCycle } from './watcher-poll';
import {
  createOpencodeFixtureDb,
  createUpgradedOpencodeFixtureDb,
  updatePartInPlace,
} from '../__fixtures__/opencode-fixture-db';
import {
  createOpencodeV2FixtureDb,
  withWritableOpencodeDb,
} from '../__fixtures__/opencode-v2-fixture-db';

const id = '11111111-2222-4333-8444-555555555555';
const jsonl = (row: object) => JSON.stringify(row) + '\n';
const line = (key: string, input: number, side = false) =>
  jsonl({
    type: 'assistant',
    uuid: key,
    sessionId: 'root',
    agentId: side ? 'a' : undefined,
    isSidechain: side,
    requestId: key,
    message: {
      id: key,
      role: 'assistant',
      content: [{ type: 'text', text: key }],
      stop_reason: 'end_turn',
      model: side ? 'claude-haiku-4-5-20251001' : 'claude-sonnet-4-6',
      usage: { input_tokens: input },
    },
  });

const childLine = (agent: string, key: string, input: number, extra: object = {}) =>
  jsonl({
    type: 'assistant',
    uuid: key + '-' + input,
    sessionId: 'root',
    agentId: agent,
    isSidechain: true,
    requestId: key,
    message: {
      id: key,
      role: 'assistant',
      content: [{ type: 'text', text: key }],
      model: 'claude-haiku-4-5-20251001',
      usage: { input_tokens: input },
      ...extra,
    },
  });
const codexMeta = (id: string, parent?: string, extra = {}) =>
  jsonl({
    type: 'session_meta',
    payload: {
      id,
      ...(parent && { source: { subagent: { thread_spawn: { parent_thread_id: parent } } } }),
      ...extra,
    },
  });
const codexCounter = (input: number, output = 1) =>
  jsonl({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output },
      },
    },
  });
const codexRecord = (thread: string, response: string, input: number) =>
  jsonl({
    type: 'token_usage_record',
    payload: {
      thread_id: thread,
      response_id: response,
      model: 'gpt-5',
      usage: { input_tokens: input, output_tokens: 1 },
    },
  });
const codexLink = (thread: string) =>
  jsonl({
    type: 'event_msg',
    payload: { type: 'item_completed', item: { agent_thread_id: thread } },
  });

describe('Native usage display', () => {
  let dir: string, file: string, child: string;
  let database: ReturnType<typeof createTestDatabase>;
  let watcher: TranscriptWatcherService,
    cache: SessionCacheService,
    service: SessionReaderService,
    controller: SessionReaderController,
    reader: NativeChildUsageReader;
  let provider: string;
  const changed = jest.fn();
  const publish = jest.fn().mockResolvedValue('event');
  const emit = jest.fn();
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'performance'] });
    dir = mkdtempSync(join(tmpdir(), 'child-display-'));
    file = join(dir, 'root.jsonl');
    mkdirSync(join(dir, 'root', 'subagents'), { recursive: true });
    child = join(dir, 'root', 'subagents', 'agent-a.jsonl');
    database = createTestDatabase();
    provider = 'claude';
    const validator = new TranscriptPathValidator({ claude: [dir], codex: [dir], opencode: [dir] });
    const pricing = new PricingService();
    reader = new NativeChildUsageReader(
      validator,
      new SessionUsageStore(database.db, {} as never),
      pricing,
    );
    const factory = new SessionReaderAdapterFactory();
    for (const adapter of [
      new ClaudeSessionReaderAdapter(pricing),
      new CodexSessionReaderAdapter(pricing),
      new OpenCodeSessionReaderAdapter(pricing),
    ])
      factory.registerAdapter(adapter);
    const metrics = {
      registerCacheStatsProvider: jest.fn(),
      registerStatsProvider: jest.fn(),
    } as never;
    cache = new SessionCacheService(metrics);
    const emitter = new EventEmitter2();
    emitter.onAny(emit);
    watcher = new TranscriptWatcherService(
      cache,
      factory,
      { publish } as unknown as EventsService,
      emitter,
      undefined,
      undefined,
      undefined,
      { changed } as never,
      reader,
    );
    const sessions = {
      getSession: () => ({
        id,
        providerNameAtLaunch: provider,
        transcriptPath: file,
        providerSessionId: 'root',
        status: 'running',
      }),
    } as unknown as SessionsService;
    service = new SessionReaderService(
      factory,
      validator,
      cache,
      sessions,
      watcher,
      pricing,
      undefined,
      undefined,
      reader,
    );
    controller = new SessionReaderController(service, metrics, cache);
  });
  afterEach(() => {
    watcher.onModuleDestroy();
    cache.onModuleDestroy();
    database.sqlite.close();
    rmSync(dir, { recursive: true, force: true });
    jest.useRealTimers();
    jest.restoreAllMocks();
    publish.mockClear();
    emit.mockClear();
  });

  it.each(['copilot', 'devin', 'agy'])(
    'does not request child usage for %s',
    async (providerName) => {
      const read = jest.spyOn(reader, 'read');
      expect(
        await readChildUsage(reader, { kind: 'file', providerName, filePath: file }, undefined),
      ).toBeUndefined();
      expect(read).not.toHaveBeenCalled();
    },
  );

  it('does not reuse children from the previous source while a session is rebound to a copy', async () => {
    writeFileSync(file, line('parent', 100));
    writeFileSync(child, line('sub', 40, true));
    await watcher.startWatching(id, file, provider);
    expect((await service.getTranscriptSummary(id)).metrics.totalTokens).toBe(140);
    file = join(dir, 'copy.jsonl');
    writeFileSync(file, line('parent', 100));
    const copied = await service.getTranscriptSummary(id);
    expect(copied.metrics.totalTokens).toBe(100);
    expect(copied.metrics.nativeChildren).toBeUndefined();
  });

  it('updates cached display totals before and after a child-only write outside a watcher', async () => {
    writeFileSync(file, line('parent', 100));
    const first = await controller.getTranscript(id);
    expect(first.metrics).not.toHaveProperty('nativeChildren');
    const pricing = new PricingService();
    const row = JSON.parse(line('sub', 40, true));
    row.message.usage = {
      input_tokens: 40,
      output_tokens: 5,
      cache_read_input_tokens: 10,
      cache_creation_input_tokens: 15,
    };
    writeFileSync(child, jsonl(row));
    const summary = await service.getTranscriptSummary(id);
    expect(summary.metrics).toMatchObject({
      totalTokens: 170,
      inputTokens: 140,
      outputTokens: 5,
      cacheReadTokens: 10,
      cacheCreationTokens: 15,
      totalContextTokens: 100,
    });
    expect(summary.metrics.costUsd).toBeCloseTo(
      pricing.calculateMessageCost('claude-sonnet-4-6', 100, 0, 0, 0) +
        pricing.calculateMessageCost(row.message.model, 40, 5, 10, 15),
      10,
    );
    expect(await controller.getTranscript(id)).toMatchObject({
      cursor: first.cursor,
      metrics: summary.metrics,
    });
    expect(cache.getEntry(id)?.session.metrics.nativeChildren).toBeUndefined();
  });

  it('counts an agent once when its requests are split between inline records and its file', async () => {
    writeFileSync(file, line('parent', 100) + line('sub', 40, true) + line('extra', 5, true));
    writeFileSync(child, line('sub', 40, true));
    const expected = { totalTokens: 145, nativeChildren: { count: 1, state: 'complete' } };
    expect((await service.getTranscriptSummary(id)).metrics).toMatchObject(expected);
    await watcher.startWatching(id, file, provider);
    expect(watcher.getLastKnownSummaryMetrics(id)).toMatchObject(expected);
  });

  it('shows the main conversation count across an inline child live, from a warm cache and reopened', async () => {
    const prompt = jsonl({
      type: 'user',
      uuid: 'prompt',
      sessionId: 'root',
      message: { role: 'user', content: 'Research' },
    });
    const task = jsonl({
      type: 'assistant',
      uuid: 'task',
      sessionId: 'root',
      requestId: 'task',
      message: {
        id: 'task',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'tool_use', id: 'toolu_task', name: 'Task', input: { prompt: 'x' } }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 10 },
      },
    });
    const result = jsonl({
      type: 'user',
      uuid: 'result',
      sessionId: 'root',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_task' }] },
    });
    writeFileSync(file, prompt + task);
    await watcher.startWatching(id, file, provider);
    await service.getTranscript(id);
    for (const next of [line('sub', 40, true), result, line('parent', 100)]) {
      appendFileSync(file, next);
      await advancePollCycle(watcher, id);
    }
    const expected = {
      messageCount: 2,
      metrics: { messageCount: 5, mainThreadMessageCount: 2, totalTokens: 150 },
    };
    expect(await service.getTranscriptSummary(id)).toMatchObject(expected);
    const body = await service.getTranscript(id);
    expect(body.messages.map((m) => m.id)).toEqual(['prompt', 'task', 'sub', 'result', 'parent']);
    expect(body.metrics).toMatchObject(expected.metrics);
    await watcher.stopWatching(id);
    cache.invalidate(id);
    expect(await service.getTranscriptSummary(id)).toMatchObject(expected);
  });

  it('keeps the previous child part on a failed watcher refresh and retries on the next tick', async () => {
    writeFileSync(file, line('parent', 100));
    writeFileSync(child, line('sub', 40, true));
    await watcher.startWatching(id, file, provider);
    appendFileSync(child, line('next', 20, true));
    jest.spyOn(reader, 'read').mockRejectedValueOnce(new Error('interrupted'));
    jest.advanceTimersByTime(3000);
    await activeRefreshOf(watcher, id);
    expect(watcher.getLastKnownSummaryMetrics(id)?.totalTokens).toBe(140);
    jest.advanceTimersByTime(3000);
    await activeRefreshOf(watcher, id);
    expect(watcher.getLastKnownSummaryMetrics(id)?.totalTokens).toBe(160);
  });

  it.each([false, true])(
    'counts child usage once through cold, watched, cached, evicted and ended reads (inline %s)',
    async (inline) => {
      const copy = line('sub', 40, true);
      writeFileSync(file, line('parent', 100) + (inline ? copy : ''));
      writeFileSync(child, copy);
      const expected = {
        totalTokens: 140,
        totalContextTokens: 100,
        primaryModel: 'claude-sonnet-4-6',
        nativeChildren: { count: 1, state: 'complete', models: [{ input: 40 }] },
      };
      expect((await service.getTranscriptSummary(id)).metrics).toMatchObject(expected);
      await watcher.startWatching(id, file, provider);
      expect(watcher.getLastKnownSummaryMetrics(id)).toMatchObject(expected);
      expect((await service.getTranscript(id)).metrics).toMatchObject(expected);
      expect((await controller.getTranscript(id)).metrics).toMatchObject(expected);
      const cursor = await service.getTranscriptSummaryWithCursor(id);
      expect(cursor.metrics).toMatchObject(expected);
      expect(cache.getEntry(id)?.session.metrics.totalTokens).toBe(100);
      const read = jest.spyOn(reader, 'read');
      expect((await service.getTranscriptSummary(id)).metrics).toMatchObject(expected);
      expect(read).not.toHaveBeenCalled();
      publish.mockClear();
      emit.mockClear();
      appendFileSync(child, line('sub2', 10, true));
      jest.advanceTimersByTime(3000);
      await activeRefreshOf(watcher, id);
      expect(publish.mock.calls).toEqual([['session.runtime-context.updated', { sessionId: id }]]);
      expect(emit).not.toHaveBeenCalled();
      expect(watcher.getLastKnownMessageCount(id)).toBe(inline ? 2 : 1);
      expect((await service.getTranscriptSummary(id)).metrics.totalTokens).toBe(150);
      expect(await service.getTranscriptTail(id, cursor.cursor)).toMatchObject({
        cursor: cursor.cursor,
        deltaMessages: [],
        metrics: { totalTokens: 150 },
      });
      expect(await controller.getTranscript(id)).toMatchObject({ metrics: { totalTokens: 150 } });
      appendFileSync(child, jsonl({ type: 'system' }));
      await advancePollCycle(watcher, id);
      expect(publish).toHaveBeenCalledTimes(1);
      appendFileSync(file, line('parent2', 5));
      await advancePollCycle(watcher, id);
      expect(publish).toHaveBeenCalledWith(
        'session.transcript.updated',
        expect.objectContaining({
          kind: 'delta',
          metrics: expect.objectContaining({ totalTokens: 155 }),
        }),
      );
      const delta = publish.mock.calls.find(([name]) => name === 'session.transcript.updated')?.[1];
      expect(sessionTranscriptUpdatedEvent.schema.parse(delta)).toMatchObject({
        metrics: { nativeChildren: { count: 1 }, totalTokens: 155 },
      });
      expect(await service.getTranscriptTail(id, cursor.cursor)).toMatchObject({
        metrics: { totalTokens: 155 },
      });
      expect(cache.getEntry(id)?.session.metrics.totalTokens).toBe(105);
      cache.invalidate(id);
      appendFileSync(file, line('parent3', 2));
      await advancePollCycle(watcher, id);
      expect((await service.getTranscriptSummary(id)).metrics.totalTokens).toBe(157);
      appendFileSync(child, line('sub3', 3, true));
      await watcher.stopWatching(id);
      expect(publish).toHaveBeenCalledWith(
        'session.transcript.ended',
        expect.objectContaining({ finalMetrics: expect.objectContaining({ totalTokens: 160 }) }),
      );
      const ended = publish.mock.calls.find(([name]) => name === 'session.transcript.ended')?.[1];
      expect(sessionTranscriptEndedEvent.schema.parse(ended).finalMetrics).toMatchObject({
        totalTokens: 160,
        nativeChildren: { count: 1 },
      });
      expect((await service.getTranscriptSummary(id)).metrics.totalTokens).toBe(160);
    },
  );

  it('learns a Codex link on append and recovers from missing and malformed child rollouts', async () => {
    provider = 'codex';
    const day = join(dir, '2026', '01', '02');
    mkdirSync(day, { recursive: true });
    file = join(day, 'rollout-time-root.jsonl');
    writeFileSync(file, jsonl({ type: 'session_meta', payload: { id: 'root' } }));
    await watcher.startWatching(id, file, provider);
    expect((await service.getTranscriptSummary(id)).metrics.nativeChildren).toBeUndefined();
    appendFileSync(
      file,
      jsonl({
        type: 'event_msg',
        payload: { type: 'item_completed', item: { agent_thread_id: 'child' } },
      }),
    );
    await advancePollCycle(watcher, id);
    expect((await service.getTranscriptSummary(id)).metrics.nativeChildren).toMatchObject({
      state: 'partial',
      limitations: ['child_unlocated'],
    });
    const rollout = join(day, 'rollout-new-child.jsonl');
    writeFileSync(rollout, 'bad\n');
    await advancePollCycle(watcher, id);
    expect((await service.getTranscriptSummary(id)).metrics.nativeChildren?.limitations).toEqual([
      'child_unreadable',
    ]);
    publish.mockClear();
    writeFileSync(
      rollout,
      jsonl({
        type: 'session_meta',
        payload: {
          id: 'child',
          source: { subagent: { thread_spawn: { parent_thread_id: 'root' } } },
        },
      }) +
        jsonl({
          type: 'token_usage_record',
          payload: {
            thread_id: 'child',
            response_id: 'first',
            model: 'gpt-5',
            usage: { input_tokens: 40, output_tokens: 1 },
          },
        }),
    );
    await advancePollCycle(watcher, id);
    expect((await service.getTranscriptSummary(id)).metrics).toMatchObject({
      totalTokens: 41,
      nativeChildren: { state: 'complete', count: 1 },
    });
    expect(publish.mock.calls).toEqual([['session.runtime-context.updated', { sessionId: id }]]);
    expect((await service.getTranscript(id)).metrics.totalTokens).toBe(41);
    appendFileSync(
      rollout,
      jsonl({
        type: 'token_usage_record',
        payload: {
          thread_id: 'child',
          response_id: 'second',
          model: 'gpt-5',
          usage: { input_tokens: 2, output_tokens: 1 },
        },
      }),
    );
    await watcher.stopWatching(id);
    expect(publish).toHaveBeenCalledWith(
      'session.transcript.ended',
      expect.objectContaining({
        finalMetrics: expect.objectContaining({
          totalTokens: 44,
          nativeChildren: expect.objectContaining({ count: 1 }),
        }),
      }),
    );
  });
  it('refreshes an OpenCode grandchild while preserving the cached parent and cursor', async () => {
    provider = 'opencode';
    file = join(dir, 'opencode.db');
    createOpencodeFixtureDb(
      file,
      ['root', 'sub', 'grand'].map((key, i, ids) => ({
        id: key,
        parentId: ids[i - 1],
        messages: [
          {
            id: 'm' + key,
            timeCreated: 1,
            data: { role: 'assistant', modelID: 'claude-sonnet-4-6' },
            parts: [
              { id: key, data: { type: 'step-finish', tokens: { input: [100, 40, 25][i] } } },
            ],
          },
        ],
      })),
    );
    await watcher.startWatching(id, file, provider, 'root');
    const before = await service.getTranscriptSummaryWithCursor(id);
    expect(before.metrics.totalTokens).toBe(165);
    const own = cache.getEntry(id)?.session;
    publish.mockClear();
    updatePartInPlace(file, {
      partId: 'grand',
      data: { type: 'step-finish', tokens: { input: 50 } },
      timeUpdated: 5000,
    });
    await advancePollCycle(watcher, id);
    expect(publish.mock.calls).toEqual([['session.runtime-context.updated', { sessionId: id }]]);
    expect(await service.getTranscriptSummaryWithCursor(id)).toMatchObject({
      cursor: before.cursor,
      metrics: { totalTokens: 190 },
    });
    expect(cache.getEntry(id)?.session).toBe(own);
    expect(own?.metrics.totalTokens).toBe(100);
  });

  // A quiet parent: only the child poll can tell the user that coverage changed.
  describe('child-only notices while the parent is quiet', () => {
    const notices = () => publish.mock.calls.map(([name]) => name);
    const sibling = () => join(dir, 'root', 'subagents', 'agent-b.jsonl');
    const subB = () => line('subb', 7, true).replace('"agentId":"a"', '"agentId":"b"');

    async function quiet153() {
      writeFileSync(file, line('parent', 100));
      writeFileSync(child, line('sub', 53, true));
      await watcher.startWatching(id, file, provider);
      expect((await service.getTranscriptSummary(id)).metrics).toMatchObject({
        totalTokens: 153,
        nativeChildren: { count: 1, state: 'complete' },
      });
      publish.mockClear();
      emit.mockClear();
    }

    function expectSummaryOnly(count: number) {
      expect(notices()).toEqual(Array(count).fill('session.runtime-context.updated'));
      expect(emit).not.toHaveBeenCalled();
      expect(watcher.getLastKnownMessageCount(id)).toBe(1);
    }

    it('sends one notice when coverage turns partial at the same total and one on recovery', async () => {
      await quiet153();
      changed.mockClear();
      writeFileSync(sibling(), 'bad\n');
      await advancePollCycle(watcher, id);
      expectSummaryOnly(1);
      expect((await service.getTranscriptSummary(id)).metrics).toMatchObject({
        totalTokens: 153,
        nativeChildren: { count: 1, state: 'partial', limitations: ['child_unreadable'] },
      });
      await advancePollCycle(watcher, id);
      expectSummaryOnly(1);
      writeFileSync(sibling(), subB());
      await advancePollCycle(watcher, id);
      expectSummaryOnly(2);
      expect(changed).toHaveBeenCalledTimes(2);
      expect(changed).toHaveBeenCalledWith(id, expect.objectContaining({ transcriptPath: file }));
      expect((await service.getTranscriptSummary(id)).metrics).toMatchObject({
        totalTokens: 160,
        nativeChildren: { count: 2, state: 'complete', limitations: [] },
      });
    });

    it('stays silent for a timestamp-only change and an unchanged tick', async () => {
      await quiet153();
      const read = jest.spyOn(reader, 'read');
      utimesSync(child, new Date(5_000_000), new Date(5_000_000));
      await advancePollCycle(watcher, id);
      expect(read).toHaveBeenCalled();
      await advancePollCycle(watcher, id);
      expectSummaryOnly(0);
      expect(watcher.getLastKnownSummaryMetrics(id)?.totalTokens).toBe(153);
    });

    it('sends one notice when only the child count changes', async () => {
      await quiet153();
      writeFileSync(sibling(), '');
      await advancePollCycle(watcher, id);
      expectSummaryOnly(1);
      expect((await service.getTranscriptSummary(id)).metrics).toMatchObject({
        totalTokens: 153,
        nativeChildren: { count: 2, state: 'complete' },
      });
    });

    it('compares gap reasons as a set', async () => {
      await quiet153();
      const base = await reader.read({
        providerName: 'claude',
        transcriptPath: file,
        providerSessionId: 'root',
      });
      const ledger = (revision: string, limitations: string[]) => ({
        ...base,
        revision,
        limitations,
      });
      let next = ledger('r1', ['child_unreadable']);
      jest.spyOn(reader, 'read').mockImplementation(async () => next);
      for (const [step, expected] of [
        [ledger('r1', ['child_unreadable']), 1],
        [ledger('r2', ['child_unreadable', 'children_partial']), 2],
        [ledger('r3', ['children_partial', 'child_unreadable']), 2],
        [ledger('r4', ['children_partial', 'child_unreadable', 'child_unreadable']), 2],
      ] as const) {
        next = step;
        await advancePollCycle(watcher, id);
        expectSummaryOnly(expected);
      }
    });
  });

  describe('phase acceptance through the reader, cache, watcher and controller', () => {
    it('counts duplicate blocks, nested and late children once; copied Task links alone add nothing', async () => {
      rmSync(join(dir, 'root'), { recursive: true });
      const task = jsonl({
        type: 'assistant',
        uuid: 'task',
        sessionId: 'root',
        requestId: 'task',
        message: {
          id: 'task',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'tool_use', id: 'toolu_task', name: 'Task', input: { prompt: 'x' } }],
          stop_reason: 'tool_use',
          usage: { input_tokens: 0 },
        },
      });
      writeFileSync(file, task + line('parent', 100));
      await watcher.startWatching(id, file, provider);
      const copied = await service.getTranscriptSummary(id);
      expect(copied.metrics.totalTokens).toBe(100);
      expect(copied.metrics.nativeChildren).toBeUndefined();
      publish.mockClear();
      mkdirSync(join(dir, 'root', 'subagents'), { recursive: true });
      writeFileSync(child, childLine('a', 'dup', 30) + childLine('a', 'dup', 40));
      writeFileSync(join(dir, 'root', 'subagents', 'agent-b.jsonl'), childLine('b', 'nested', 10));
      await advancePollCycle(watcher, id);
      expect(publish.mock.calls).toEqual([['session.runtime-context.updated', { sessionId: id }]]);
      const live = watcher.getLastKnownSummaryMetrics(id);
      expect(live).toMatchObject({
        totalTokens: 150,
        totalContextTokens: 100,
        nativeChildren: { count: 2, state: 'complete' },
      });
      expect((await service.getTranscriptSummary(id)).metrics).toEqual(live);
      await watcher.stopWatching(id);
      cache.invalidate(id);
      expect((await service.getTranscriptSummary(id)).metrics).toMatchObject({
        totalTokens: 150,
        nativeChildren: { count: 2, state: 'complete' },
      });
    });

    it('rereads none of 100 unchanged children on a watcher tick', async () => {
      writeFileSync(file, line('parent', 100));
      for (let n = 0; n < 100; n++)
        writeFileSync(
          join(dir, 'root', 'subagents', `agent-c${n}.jsonl`),
          childLine(`c${n}`, `r${n}`, 1),
        );
      await watcher.startWatching(id, file, provider);
      expect(watcher.getLastKnownSummaryMetrics(id)).toMatchObject({
        totalTokens: 200,
        nativeChildren: { count: 100 },
      });
      const streams = jest.spyOn(fs, 'createReadStream');
      const childReads = () =>
        streams.mock.calls.filter(([path]) => String(path).includes('/subagents/')).length;
      const started = performance.now();
      await advancePollCycle(watcher, id);
      const tickMs = performance.now() - started;
      expect(childReads()).toBe(0);
      appendFileSync(join(dir, 'root', 'subagents', 'agent-c7.jsonl'), childLine('c7', 'more', 4));
      await advancePollCycle(watcher, id);
      expect(childReads()).toBe(1);
      expect(watcher.getLastKnownSummaryMetrics(id)?.totalTokens).toBe(204);
      // Recorded for the handoff; not an assertion.
      process.stdout.write(`100 unchanged children: two poll ticks took ${tickMs.toFixed(1)} ms\n`);
    });

    it.each(['v1', 'v2'])(
      'counts the OpenCode %s tree once and never the unrelated session or the fork',
      async (layout) => {
        provider = 'opencode';
        file = join(dir, 'opencode.db');
        const sessions = [
          ['root', null, 100],
          ['first', 'root', 40],
          ['second', 'root', 10],
          ['grand', 'first', 25],
          ['other', null, 900],
        ] as const;
        const legacySessions = sessions.map(([key, parentId, input]) => ({
          id: key,
          parentId: parentId ?? undefined,
          messages: [
            {
              id: 'm' + key,
              timeCreated: 1,
              data: { role: 'assistant', modelID: 'claude-sonnet-4-6' },
              parts: (key === 'first' ? [20, 20] : [input]).map((tokens, n) => ({
                id: key + n,
                data: { type: 'step-finish', tokens: { input: tokens } },
              })),
            },
          ],
        }));
        if (layout === 'v1') createOpencodeFixtureDb(file, legacySessions);
        else {
          createUpgradedOpencodeFixtureDb(file, {
            legacySessions,
            v2Sessions: [...sessions, ['fork', null, 600] as const].map(
              ([key, parentId, input]) => ({
                id: key,
                parentId,
                directory: '/test',
                projectId: 'p',
                timeCreated: 2000,
                messages: [
                  {
                    id: 'm' + key,
                    type: 'assistant',
                    seq: 1,
                    timeCreated: 1,
                    data: { model: { id: 'claude-sonnet-4-6' }, tokens: { input } },
                  },
                ],
              }),
            ),
            projects: [{ id: 'p', worktree: '/test' }],
          });
          withWritableOpencodeDb(file, (db) =>
            db.exec("UPDATE session_v2 SET fork_session_id='root' WHERE id='fork'"),
          );
        }
        await watcher.startWatching(id, file, provider, 'root');
        const before = await service.getTranscriptSummaryWithCursor(id);
        const parent = cache.getEntry(id)!.session.metrics;
        expect(parent.totalTokens).toBe(100);
        expect(before.metrics).toMatchObject({
          totalTokens: 175,
          totalContextTokens: parent.totalContextTokens,
          contextWindowTokens: parent.contextWindowTokens,
          nativeChildren: { count: 3, state: 'complete' },
        });
        publish.mockClear();
        withWritableOpencodeDb(file, (db) =>
          db.exec(
            'UPDATE ' +
              (layout === 'v1' ? 'part' : 'session_message') +
              " SET time_updated=5000,data=json_set(data,'$.tokens.input',30) WHERE session_id='grand'",
          ),
        );
        await advancePollCycle(watcher, id);
        expect(publish.mock.calls).toEqual([
          ['session.runtime-context.updated', { sessionId: id }],
        ]);
        expect(await service.getTranscriptSummaryWithCursor(id)).toMatchObject({
          cursor: before.cursor,
          metrics: { totalTokens: 180, totalContextTokens: parent.totalContextTokens },
        });
      },
    );

    it('counts Codex children by their own records or counters, live and after a restart', async () => {
      provider = 'codex';
      const day = join(dir, '2026', '01', '02');
      mkdirSync(day, { recursive: true });
      file = join(day, 'rollout-time-root.jsonl');
      const rollout = (key: string, body: string) =>
        writeFileSync(join(day, `rollout-time-${key}.jsonl`), body);
      writeFileSync(file, codexMeta('root') + codexCounter(100, 0));
      const own = (await service.getTranscriptSummary(id)).metrics.totalTokens;
      appendFileSync(file, codexLink('kid') + codexLink('fork') + codexLink('plain'));
      rollout('kid', codexMeta('kid', 'root') + codexRecord('kid', 'k1', 40) + codexCounter(40));
      rollout(
        'fork',
        codexMeta('fork', 'root', { forked_from_id: 'ancestor' }) +
          codexMeta('ancestor', 'other') +
          codexCounter(900) +
          codexRecord('ancestor', 'a1', 900) +
          codexRecord('fork', 'f1', 5) +
          codexCounter(905, 2),
      );
      rollout(
        'plain',
        codexMeta('plain', 'root') +
          jsonl({ type: 'turn_context', payload: { model: 'gpt-5' } }) +
          codexCounter(20),
      );
      cache.invalidate(id);
      await watcher.startWatching(id, file, provider);
      // kid 40+1 by records, plain 20+1 by counter, fork only its own 5+1: never the inherited 900.
      const expected = {
        totalTokens: own + 68,
        inputTokens: 100 + 65,
        totalContextTokens: 100,
        nativeChildren: {
          count: 3,
          state: 'partial',
          limitations: ['children_partial'],
          models: [{ model: 'gpt-5', input: 65, output: 3 }],
        },
      };
      expect(own).toBe(100);
      expect(watcher.getLastKnownSummaryMetrics(id)).toMatchObject(expected);
      expect((await controller.getTranscript(id)).metrics).toMatchObject(expected);
      publish.mockClear();
      appendFileSync(
        join(day, 'rollout-time-kid.jsonl'),
        codexRecord('kid', 'k2', 2) + codexCounter(42, 2),
      );
      await advancePollCycle(watcher, id);
      expect(publish.mock.calls).toEqual([['session.runtime-context.updated', { sessionId: id }]]);
      const live = watcher.getLastKnownSummaryMetrics(id);
      expect(live?.totalTokens).toBe(own + 71);
      await watcher.stopWatching(id);
      const ended = publish.mock.calls.find(([name]) => name === 'session.transcript.ended')?.[1];
      expect(ended.finalMetrics).toMatchObject({ totalTokens: own + 71 });
      cache.invalidate(id);
      const reopened = (await service.getTranscriptSummary(id)).metrics;
      expect(reopened).toMatchObject({ totalTokens: live?.totalTokens, costUsd: live?.costUsd });
      await watcher.startWatching(id, file, provider);
      expect(watcher.getLastKnownSummaryMetrics(id)).toMatchObject({
        totalTokens: own + 71,
        nativeChildren: { count: 3 },
      });
    });

    it('keeps a Codex child’s recorded request as partial when a later response has no record, live, at stop and reopened', async () => {
      provider = 'codex';
      const day = join(dir, '2026', '01', '02');
      mkdirSync(day, { recursive: true });
      file = join(day, 'rollout-time-root.jsonl');
      writeFileSync(file, codexMeta('root') + codexCounter(100, 0) + codexLink('kid'));
      writeFileSync(
        join(day, 'rollout-time-kid.jsonl'),
        codexMeta('kid', 'root') +
          jsonl({ type: 'response_item', payload: { response_id: 'k1' } }) +
          codexRecord('kid', 'k1', 40) +
          jsonl({ type: 'response_item', payload: { response_id: 'k2' } }),
      );
      const expected = {
        totalTokens: 141,
        nativeChildren: { count: 1, state: 'partial', limitations: ['children_partial'] },
      };
      await watcher.startWatching(id, file, provider);
      expect(watcher.getLastKnownSummaryMetrics(id)).toMatchObject(expected);
      await watcher.stopWatching(id);
      const ended = publish.mock.calls.find(([name]) => name === 'session.transcript.ended')?.[1];
      expect(ended.finalMetrics).toMatchObject(expected);
      cache.invalidate(id);
      expect((await service.getTranscriptSummary(id)).metrics).toMatchObject(expected);
    });
  });

  // Integration layer: each race needs the real watcher scheduler, fs events, SQLite WAL, cache
  // flights and controller together; a unit fake would hide the interleaving under test.
  describe('display usage under concurrent watcher and reader work', () => {
    const summaryNotices = () =>
      publish.mock.calls.filter(([name]) => name === 'session.runtime-context.updated').length;
    const deliverFsEvents = async () => {
      for (let turn = 0; turn < 3; turn++) await new Promise((resolve) => setImmediate(resolve));
    };

    function seedOpencode(layout: 'v1' | 'v2') {
      const tree = [
        ['root', null, 100],
        ['sub', 'root', 40],
      ] as const;
      if (layout === 'v1') {
        createOpencodeFixtureDb(
          file,
          tree.map(([key, parentId, input]) => ({
            id: key,
            parentId,
            messages: [
              {
                id: 'm' + key,
                timeCreated: 1,
                data: { role: 'assistant', modelID: 'claude-sonnet-4-6' },
                parts: [{ id: key, data: { type: 'step-finish', tokens: { input } } }],
              },
            ],
          })),
        );
      } else {
        createOpencodeV2FixtureDb(file, {
          projects: [{ id: 'p', worktree: '/test' }],
          sessions: tree.map(([key, parentId, input]) => ({
            id: key,
            parentId,
            directory: '/test',
            projectId: 'p',
            timeCreated: 1,
            messages: [
              {
                id: 'm' + key,
                type: 'assistant',
                seq: 1,
                timeCreated: 1,
                data: { model: { id: 'claude-sonnet-4-6' }, tokens: { input } },
              },
            ],
          })),
        });
      }
    }

    it.each(['v1', 'v2', 'claude'] as const)(
      'shows each child change at the next poll while a quiet parent gets a change event every 50 ms (%s)',
      async (layout) => {
        let busy: (tick: number) => void;
        let childGrows: () => void;
        let writer: Database.Database | undefined;
        let childInput = 40;
        if (layout === 'claude') {
          writeFileSync(file, line('parent', 100));
          writeFileSync(child, childLine('a', 'sub', 40));
          // A mode change is an fs.watch change event with no new transcript bytes.
          busy = () => chmodSync(file, 0o644);
          childGrows = () => appendFileSync(child, childLine('a', 'more' + childInput, 10));
        } else {
          provider = 'opencode';
          file = join(dir, 'opencode.db');
          seedOpencode(layout);
          // A long-lived WAL writer, as OpenCode is: every child write moves the -wal file.
          writer = new Database(file);
          writer.pragma('journal_mode = WAL');
          const stream = writer.prepare(
            `UPDATE ${layout === 'v1' ? 'part' : 'session_message'} ` +
              "SET time_updated = ?, data = json_set(data, '$.tokens.input', ?) WHERE session_id = 'sub'",
          );
          busy = (tick) => stream.run(10_000 + tick, childInput);
          childGrows = () => undefined;
          busy(0);
        }
        try {
          await watcher.startWatching(id, file, provider, 'root');
          expect(watcher.getLastKnownSummaryMetrics(id)?.totalTokens).toBe(140);
          publish.mockClear();
          for (let tick = 50; tick <= 9_200; tick += 50) {
            if (tick % 3_000 === 1_500) {
              childInput += 10;
              childGrows();
            }
            busy(tick);
            await deliverFsEvents();
            jest.advanceTimersByTime(50);
            await activeRefreshOf(watcher, id);
            if (tick % 3_000 === 200) {
              const polls = Math.floor(tick / 3_000);
              expect(watcher.getLastKnownSummaryMetrics(id)?.totalTokens).toBe(140 + 10 * polls);
              expect(summaryNotices()).toBe(polls);
            }
          }
          expect(publish.mock.calls.map(([name]) => name)).toEqual(
            Array(3).fill('session.runtime-context.updated'),
          );
          expect(await service.getTranscriptSummary(id)).toMatchObject({
            metrics: { totalTokens: 170 },
          });
        } finally {
          writer?.close();
        }
      },
    );

    it.each(['append', 'rebind'] as const)(
      'serves later transcript reads from the newer parent after a late %s race',
      async (race) => {
        writeFileSync(file, line('parent', 100));
        if (race === 'append') writeFileSync(child, line('sub', 40, true));
        else rmSync(join(dir, 'root'), { recursive: true });
        const read = reader.read.bind(reader);
        let raced = false;
        // The first request holds its parsed parent while it reads children; meanwhile an index
        // read parses a newer parent (an append, or the row rebound to another transcript).
        jest.spyOn(reader, 'read').mockImplementation(async (...args) => {
          if (!raced) {
            raced = true;
            if (race === 'append') appendFileSync(file, line('parent2', 5));
            else {
              file = join(dir, 'copy.jsonl');
              writeFileSync(file, line('parent', 100) + line('parent3', 7));
            }
            await controller.getTranscriptIndex(id);
          }
          return read(...args);
        });
        const early = await controller.getTranscript(id);
        expect(early).toMatchObject({
          messages: [{}],
          metrics: { totalTokens: 100 + 40 * +(race === 'append') },
        });
        const current = await service.getTranscriptSummaryWithCursor(id);
        const total = race === 'append' ? 145 : 107;
        expect(current.metrics.totalTokens).toBe(total);
        for (let request = 0; request < 2; request++) {
          const later = await controller.getTranscript(id);
          expect(later.messages).toHaveLength(2);
          expect(later.cursor).toBe(current.cursor);
          expect(later.cursor).not.toBe(early.cursor);
          expect(later).toMatchObject({ metrics: { totalTokens: total } });
        }
      },
    );

    it.each([
      [1, 'lane'],
      [1, 'body'],
      [100, 'lane'],
      [100, 'body'],
    ] as const)(
      'never serves an uncomposed total while a restored watcher reads %i children (%s seed)',
      async (count, seed) => {
        writeFileSync(file, line('parent', 100));

        const each = count === 1 ? 40 : 1;
        for (let n = 0; n < count; n++)
          writeFileSync(
            join(dir, 'root', 'subagents', `agent-c${n}.jsonl`),
            childLine(`c${n}`, `r${n}`, each),
          );
        const expected = 100 + count * each;
        // A body seed needs a parsed entry before the watcher starts.
        if (seed === 'body') await service.getTranscript(id);
        publish.mockClear();
        const read = reader.read.bind(reader);
        const seen: number[] = [];
        let first = true;
        const reads = jest.spyOn(reader, 'read').mockImplementation(async (...args) => {
          if (first) {
            first = false;
            // A reader arrives while the watcher's first child read is in flight.
            seen.push((await service.getTranscriptSummary(id)).metrics.totalTokens);
          }
          return read(...args);
        });
        await watcher.startWatching(id, file, provider, undefined, true);
        expect(seen).toEqual([expected]);
        expect(publish.mock.calls).toEqual([
          ['session.runtime-context.updated', { sessionId: id }],
        ]);
        reads.mockClear();
        expect((await service.getTranscriptSummary(id)).metrics.totalTokens).toBe(expected);
        expect(reads).not.toHaveBeenCalled();
      },
    );

    it.each(['readdir EIO', 'reader deadline'] as const)(
      'keeps the previous child part through a %s and recovers without a notice',
      async (failure) => {
        writeFileSync(file, line('parent', 100));
        writeFileSync(child, line('sub', 40, true));
        await watcher.startWatching(id, file, provider);
        publish.mockClear();
        const folder = join(dir, 'root', 'subagents');
        const readdir = fs.promises.readdir;
        let reached!: () => void;
        const hung = new Promise<void>((resolve) => (reached = resolve));
        let failing = true;
        jest.spyOn(fs.promises, 'readdir').mockImplementation(((path: string, ...rest: never[]) => {
          if (failing && path === folder) {
            failing = false;
            reached();
            if (failure === 'readdir EIO')
              return Promise.reject(Object.assign(new Error('I/O error'), { code: 'EIO' }));
            return new Promise(() => undefined);
          }
          return (readdir as (...args: unknown[]) => unknown)(path, ...rest);
        }) as typeof fs.promises.readdir);
        const kept = { totalTokens: 140, nativeChildren: { count: 1, state: 'complete' } };
        jest.advanceTimersByTime(3_000);
        await hung;
        // The reader's own deadline ends the hung collection.
        jest.advanceTimersByTime(2_500);
        await activeRefreshOf(watcher, id);
        expect(watcher.getLastKnownSummaryMetrics(id)).toMatchObject(kept);
        await advancePollCycle(watcher, id);
        expect(watcher.getLastKnownSummaryMetrics(id)).toMatchObject(kept);
        expect(summaryNotices()).toBe(0);
        writeFileSync(join(folder, 'agent-b.jsonl'), 'bad\n');
        await advancePollCycle(watcher, id);
        expect(watcher.getLastKnownSummaryMetrics(id)).toMatchObject({
          totalTokens: 140,
          nativeChildren: { count: 1, state: 'partial', limitations: ['child_unreadable'] },
        });
        expect(summaryNotices()).toBe(1);
      },
    );
  });
});
