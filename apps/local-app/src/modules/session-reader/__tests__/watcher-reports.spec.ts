import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import { Test, type TestingModule } from '@nestjs/testing';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventsService } from '../../events/services/events.service';
import { MetricsService } from '../../metrics/services/metrics.service';
import {
  AgentReportStore,
  type AgentReportOwner,
} from '../../sessions/services/agent-report.store';
import { SessionRowStore } from '../../storage/sessions/session-row.store';
import { SessionReaderAdapterFactory } from '../adapters/session-reader-adapter.factory';
import { ClaudeSessionReaderAdapter } from '../adapters/claude-session-reader.adapter';
import { CodexSessionReaderAdapter } from '../adapters/codex-session-reader.adapter';
import { AntigravitySessionReaderAdapter } from '../adapters/antigravity-session-reader.adapter';
import { OpenCodeSessionReaderAdapter } from '../adapters/opencode-session-reader.adapter';
import { createOpencodeFixtureDb } from '../__fixtures__/opencode-fixture-db';
import {
  createOpencodeV2FixtureDb,
  updateV2MessageInPlace,
  withWritableOpencodeDb,
  V2_FIXTURE_PROJECT,
  V2_FIXTURE_SESSION,
} from '../__fixtures__/opencode-v2-fixture-db';
import { PRICING_SERVICE } from '../services/pricing.interface';
import { SessionCacheService } from '../services/session-cache.service';
import {
  TranscriptPathValidator,
  TRANSCRIPT_PROVIDER_ROOTS,
} from '../services/transcript-path-validator.service';
import { TranscriptWatcherService } from '../services/transcript-watcher.service';
import { TranscriptReportCapture } from '../services/transcript-report-capture';
import { advancePollCycle } from './watcher-poll';

const sessionId = 'owner';
const providerSessionId = 'native';
const timestamp = '2026-03-01T10:00:00.000Z';
const now = Date.parse(timestamp);
const json = (entry: object) => JSON.stringify(entry) + '\n';
const codex = (id: string, text = id) => [
  json({ type: 'event_msg', timestamp, payload: { type: 'task_started', turn_id: id } }),
  json({
    type: 'response_item',
    timestamp,
    payload: {
      type: 'message',
      role: 'assistant',
      phase: 'final_answer',
      content: [{ type: 'output_text', text }],
    },
  }),
  json({ type: 'event_msg', timestamp, payload: { type: 'task_complete', turn_id: id } }),
];
const turn = (id: string) => codex(id).join('');
const plannerStep = (index: number, content: string) =>
  json({
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    source: 'MODEL',
    step_index: index,
    created_at: timestamp,
    content,
  });
const claude = (id: string, stop_reason: 'end_turn' | null = 'end_turn') =>
  json({
    type: 'assistant',
    timestamp,
    uuid: id + stop_reason,
    message: { id, role: 'assistant', content: [{ type: 'text', text: id }], stop_reason },
  });

function deferredVoid() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// A real watcher, provider adapters and disposable transcripts exercise cache races and stop
// drains. Only the owner projection, event transport, pricing and metrics registration are stubbed.
describe('owner report capture on transcript watcher passes', () => {
  let directory: string;
  let file: string;
  let owner: AgentReportOwner | null;
  let module: TestingModule;
  let watcher: TranscriptWatcherService;
  let cache: SessionCacheService;
  let store: AgentReportStore;
  let validator: TranscriptPathValidator;
  const reports = () => store.page('project').items.map(({ turnId, summary }) => [turnId, summary]);
  const start = (provider = 'codex') =>
    watcher.startWatching(sessionId, file, provider, providerSessionId);
  const poll = () => advancePollCycle(watcher, sessionId);

  async function createAgyConversation(id: string, history: string) {
    const db = join(directory, 'conversations', id + '.db');
    const folder = join(directory, 'brain', id, '.system_generated', 'logs');
    const log = join(folder, 'transcript_full.jsonl');
    await fs.mkdir(join(directory, 'conversations'), { recursive: true });
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(db, '');
    await fs.writeFile(log, history);
    return { db, log };
  }

  beforeEach(async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    directory = await fs.mkdtemp(join(tmpdir(), 'owner-capture-'));
    file = join(directory, 'events.jsonl');
    owner = {
      sessionId,
      projectId: 'project',
      agentId: 'agent',
      trackId: null,
      startedAt: new Date(now - 1000).toISOString(),
      parentSessionId: null,
      providerSessionId,
      transcriptPath: file,
    };
    module = await Test.createTestingModule({
      providers: [
        SessionCacheService,
        SessionReaderAdapterFactory,
        TranscriptWatcherService,
        TranscriptReportCapture,
        AgentReportStore,
        ProjectChangeJournal,
        TranscriptPathValidator,
        ClaudeSessionReaderAdapter,
        CodexSessionReaderAdapter,
        OpenCodeSessionReaderAdapter,
        AntigravitySessionReaderAdapter,
        { provide: MetricsService, useValue: {} },
        { provide: SessionRowStore, useValue: { getAgentReportOwner: () => owner } },
        { provide: EventsService, useValue: { publish: jest.fn().mockResolvedValue('event') } },
        {
          provide: TRANSCRIPT_PROVIDER_ROOTS,
          useValue: {
            codex: [directory],
            claude: [directory],
            opencode: [directory],
            agy: [directory],
          },
        },
        {
          provide: PRICING_SERVICE,
          useValue: {
            calculateMessageCost: () => 0,
            getContextWindowSize: () => 200000,
            getCatalogContextWindowSize: () => 200000,
          },
        },
      ],
    }).compile();
    watcher = module.get(TranscriptWatcherService);
    cache = module.get(SessionCacheService);
    store = module.get(AgentReportStore);
    validator = module.get(TranscriptPathValidator);
    const factory = module.get(SessionReaderAdapterFactory);
    for (const adapter of [
      ClaudeSessionReaderAdapter,
      CodexSessionReaderAdapter,
      OpenCodeSessionReaderAdapter,
      AntigravitySessionReaderAdapter,
    ]) {
      factory.registerAdapter(module.get(adapter));
    }
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await module.close();
    jest.useRealTimers();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it('drains a large Codex user image on unchanged ticks before publishing the proven final', async () => {
    const [begin, final, complete] = codex('image', 'Review the diagram');
    const input = json({
      type: 'response_item',
      timestamp,
      payload: {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(5_254_000) },
        ],
      },
    });
    const usage = json({
      type: 'token_usage_record',
      timestamp,
      payload: { turn_id: 'image', usage: {} },
    });
    await fs.writeFile(file, begin + input + final + usage + complete + turn('later'));
    await start();
    expect(reports()).toEqual([]);
    await poll();
    await poll();
    expect(reports()).toEqual([
      ['image', 'Review the diagram'],
      ['later', 'later'],
    ]);
    await watcher.stopWatching(sessionId);
    expect(reports()).toHaveLength(2);
  });

  it('captures fast replies before discovery and later split turns through the metrics lane', async () => {
    const [begin, text, end] = codex('second');
    await fs.writeFile(
      file,
      turn('stale').replaceAll(timestamp, new Date(now - 2000).toISOString()) +
        turn('first') +
        begin +
        text,
    );
    await start();
    expect(reports()).toEqual([['first', 'first']]);
    await fs.appendFile(file, end + turn('third'));
    await poll();
    expect(reports()).toEqual([
      ['first', 'first'],
      ['second', 'second'],
      ['third', 'third'],
    ]);
    expect(cache.getEntry(sessionId)).toBeUndefined();
  });

  it('captures first creation even after an earlier poll saw no file', async () => {
    await start();
    await poll();
    await fs.writeFile(file, turn('fast'));
    await poll();
    expect(reports()).toEqual([['fast', 'fast']]);
  });

  it('captures a cache hit when a viewer wins the refresh, then drains a stop during debounce', async () => {
    const adapter = module.get(CodexSessionReaderAdapter);
    await fs.writeFile(file, '');
    await cache.getOrParse(sessionId, file, adapter);
    await start();
    await fs.appendFile(file, turn('viewer'));
    await cache.getOrParse(sessionId, file, adapter);
    await poll();
    expect(reports()).toEqual([['viewer', 'viewer']]);
    await fs.appendFile(file, turn('stop'));
    await watcher.stopWatching(sessionId);
    expect(reports()).toEqual([
      ['viewer', 'viewer'],
      ['stop', 'stop'],
    ]);
  });

  it('drains multiple windows on a lane stop before the poll', async () => {
    await fs.writeFile(file, '');
    await start();
    await fs.appendFile(file, '\n'.repeat(4096) + turn('stop'));
    await watcher.stopWatching(sessionId);
    expect(reports()).toEqual([['stop', 'stop']]);
  });

  it('retries a transient read and an exhausted budget on unchanged polls', async () => {
    await fs.writeFile(file, '\n'.repeat(4096) + turn('retry'));
    jest.spyOn(validator, 'validateForRead').mockRejectedValueOnce(new Error('temporary'));
    await start();
    expect(reports()).toEqual([]);
    await poll();
    expect(reports()).toEqual([['retry', 'retry']]);
  });

  it.each(['stat', 'summary', 'cached body'])(
    'retries a failed initial %s on an unchanged owner poll',
    async (stage) => {
      await fs.writeFile(file, turn('fast'));
      const adapter = module.get(CodexSessionReaderAdapter);
      const error = Object.assign(new Error('temporary read failure'), { code: 'EIO' });
      if (stage === 'stat') {
        jest
          .spyOn(jest.requireActual<typeof fs>('node:fs/promises'), 'stat')
          .mockRejectedValueOnce(error);
      } else if (stage === 'summary') {
        jest.spyOn(adapter, 'getSummary').mockRejectedValueOnce(error);
      } else {
        await cache.getOrParse(sessionId, file, adapter);
        jest.spyOn(cache, 'getOrParseWithMeta').mockRejectedValueOnce(error);
      }
      const capture = jest.spyOn(store, 'capture');
      await start();
      expect(reports()).toEqual([]);
      await poll();
      expect(reports()).toEqual([['fast', 'fast']]);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(watcher.getLastKnownMessageCount(sessionId)).toBe(1);
    },
  );

  it.each([
    ['codex', 'poll'],
    ['claude', 'poll'],
    ['codex', 'stop'],
    ['claude', 'stop'],
  ])(
    'preserves the original %s boundary after failed validation until %s',
    async (provider, via) => {
      const old = provider === 'claude' ? claude('old') + claude('split', null) : turn('old');
      const append = provider === 'claude' ? claude('split') + claude('live') : turn('live');
      await fs.writeFile(file, old);
      jest.spyOn(validator, 'validateForRead').mockRejectedValueOnce(new Error('temporary'));
      const capture = jest.spyOn(store, 'capture');
      await watcher.startWatching(sessionId, file, provider, providerSessionId, true);
      expect(reports()).toEqual([]);
      await fs.appendFile(file, append);
      if (via === 'stop') await watcher.stopWatching(sessionId);
      else await poll();
      expect(reports()).toEqual([['live', 'live']]);
      expect(capture).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps a live Claude reply appended during the initial history validation', async () => {
    await fs.writeFile(file, claude('old'));
    const validate = validator.validateForRead.bind(validator);
    jest.spyOn(validator, 'validateForRead').mockImplementationOnce(async (...args) => {
      await fs.appendFile(file, claude('live'));
      return validate(...args);
    });
    const capture = jest.spyOn(store, 'capture');
    await watcher.startWatching(sessionId, file, 'claude', providerSessionId, true);
    await poll();
    expect(reports()).toEqual([['live', 'live']]);
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it('keeps growth after the first validated snapshot and before the summary', async () => {
    await fs.writeFile(file, turn('history'));
    const snapshot = validator.snapshotForRead.bind(validator);
    jest.spyOn(validator, 'snapshotForRead').mockImplementationOnce(async (...args) => {
      const observed = await snapshot(...args);
      await fs.appendFile(file, turn('first'));
      return observed;
    });
    const capture = jest.spyOn(store, 'capture');
    await watcher.startWatching(sessionId, file, 'codex', providerSessionId, true);
    await fs.appendFile(file, turn('second'));
    await poll();
    expect(reports()).toEqual([
      ['first', 'first'],
      ['second', 'second'],
    ]);
    expect(capture).toHaveBeenCalledTimes(2);
  });

  it('keeps a validated history cutoff when stop takes over the initial snapshot', async () => {
    await fs.writeFile(file, turn('history'));
    const snapshot = validator.snapshotForRead.bind(validator);
    const { promise: pending, resolve: release } = deferredVoid();
    const { promise: attached, resolve: ready } = deferredVoid();
    jest.spyOn(validator, 'snapshotForRead').mockImplementationOnce(async (...args) => {
      const observed = await snapshot(...args);
      ready();
      await pending;
      return observed;
    });
    const seed = watcher.startWatching(sessionId, file, 'codex', providerSessionId, true);
    await attached;
    await fs.appendFile(file, turn('live'));
    const stop = watcher.stopWatching(sessionId);
    release();
    await Promise.all([seed, stop]);
    expect(reports()).toEqual([['live', 'live']]);
  });

  it('keeps the first append after promotion when validation needs a retry', async () => {
    await fs.writeFile(file, turn('worker'));
    const saved = owner;
    owner = null;
    await start();
    owner = saved;
    const validation = jest
      .spyOn(validator, 'validateForRead')
      .mockRejectedValue(new Error('temporary'));
    await poll();
    validation.mockRestore();
    await fs.appendFile(file, turn('live'));
    await poll();
    expect(reports()).toEqual([['live', 'live']]);
  });

  it('fences uncertain bytes when the earliest snapshot cannot be validated', async () => {
    await fs.writeFile(file, turn('history'));
    jest.spyOn(validator, 'snapshotForRead').mockImplementationOnce(async () => {
      await fs.appendFile(file, turn('uncertain'));
      throw new Error('unavailable');
    });
    const capture = jest.spyOn(store, 'capture');
    await watcher.startWatching(sessionId, file, 'codex', providerSessionId, true);
    await poll();
    await fs.appendFile(file, turn('live'));
    await poll();
    expect(reports()).toEqual([['live', 'live']]);
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it('holds back rewritten history across a failed summary and replacement', async () => {
    await fs.writeFile(file, turn('history'));
    jest
      .spyOn(module.get(CodexSessionReaderAdapter), 'getSummary')
      .mockRejectedValueOnce(new Error('EIO'));
    await watcher.startWatching(sessionId, file, 'codex', providerSessionId, true);
    await fs.rename(file, file + '.old');
    await fs.writeFile(file, turn('copy'));
    await poll();
    await fs.appendFile(file, turn('live'));
    await poll();
    expect(reports()).toEqual([['live', 'live']]);
  });

  it('retains the OpenCode history key across a failed body seed and a new row', async () => {
    const data = { role: 'assistant', finish: 'stop', time: { completed: now } };
    createOpencodeFixtureDb(file, [
      {
        id: providerSessionId,
        messages: [
          {
            id: 'old',
            timeCreated: now,
            data,
            parts: [{ id: 'p1', data: { type: 'text', text: 'history' } }],
          },
        ],
      },
    ]);
    jest.spyOn(cache, 'getOrParseWithMeta').mockRejectedValueOnce(new Error('EIO'));
    await watcher.startWatching(sessionId, file, 'opencode', providerSessionId, true);
    withWritableOpencodeDb(file, (db) => {
      db.prepare(
        "INSERT INTO message(id,session_id,time_created,time_updated,data) VALUES ('next',?,?,?,?)",
      ).run(
        providerSessionId,
        now + 1,
        now + 2,
        JSON.stringify({ ...data, time: { completed: now + 2 } }),
      );
      db.prepare(
        "INSERT INTO part(id,message_id,session_id,time_created,time_updated,data) VALUES ('p2','next',?,?,?,?)",
      ).run(providerSessionId, now + 1, now + 2, JSON.stringify({ type: 'text', text: 'live' }));
    });
    await poll();
    expect(reports()).toEqual([['next', 'live']]);
  });

  it('uses the original agy log boundary when validation fails before stop', async () => {
    const { db, log } = await createAgyConversation(providerSessionId, plannerStep(1, 'history'));
    file = db;
    owner!.transcriptPath = file;
    jest.spyOn(validator, 'validateForRead').mockRejectedValueOnce(new Error('EIO'));
    await watcher.startWatching(sessionId, file, 'agy', providerSessionId, true);
    await fs.appendFile(log, plannerStep(2, 'live'));
    await watcher.stopWatching(sessionId);
    expect(reports().map(([, summary]) => summary)).toEqual(['live']);
  });

  it('fences a partial historical line when the first summary fails', async () => {
    await fs.writeFile(file, claude('old').slice(0, -2));
    jest
      .spyOn(module.get(ClaudeSessionReaderAdapter), 'getSummary')
      .mockRejectedValueOnce(new Error('EIO'));
    await watcher.startWatching(sessionId, file, 'claude', providerSessionId, true);
    await fs.appendFile(file, '}\n' + json({ type: 'user' }) + claude('live'));
    await watcher.stopWatching(sessionId);
    expect(reports()).toEqual([['live', 'live']]);
  });

  it('does not trust same-inode growth after historical bytes were rewritten during validation', async () => {
    await fs.writeFile(file, turn('old'));
    const validate = validator.validateForRead.bind(validator);
    jest.spyOn(validator, 'validateForRead').mockImplementationOnce(async (...args) => {
      await fs.writeFile(file, turn('new') + turn('copy'));
      return validate(...args);
    });
    await watcher.startWatching(sessionId, file, 'codex', providerSessionId, true);
    await poll();
    await fs.appendFile(file, turn('live'));
    await poll();
    expect(reports()).toEqual([['live', 'live']]);
  });

  it.each(['fork', 'restore', 'rehydrate'])(
    'fences complete history and split Claude answers on %s',
    async (mode) => {
      await fs.writeFile(file, claude('old') + claude('split', null));
      if (mode === 'fork') owner!.parentSessionId = 'parent';
      if (mode === 'restore') {
        await watcher.handleTranscriptDiscovered({
          sessionId,
          agentId: 'agent',
          projectId: 'project',
          transcriptPath: file,
          providerName: 'claude',
          providerSessionId,
          restored: true,
        });
      } else
        await watcher.startWatching(
          sessionId,
          file,
          'claude',
          providerSessionId,
          mode === 'rehydrate',
        );
      await fs.appendFile(file, claude('split') + claude('new'));
      await poll();
      expect(reports()).toEqual([['new', 'new']]);
    },
  );

  it('never reads evidence for a worker or imports existing answers after promotion', async () => {
    const saved = owner;
    owner = null;
    const validate = jest.spyOn(validator, 'validateForRead');
    await fs.writeFile(file, turn('worker'));
    await start();
    await poll();
    expect(validate).not.toHaveBeenCalled();
    owner = saved;
    await poll();
    await fs.appendFile(file, turn('owner'));
    await poll();
    expect(reports()).toEqual([['owner', 'owner']]);
  });

  it('keeps transcript watching available if the initial owner lookup fails', async () => {
    await fs.writeFile(file, turn('unknown'));
    jest.spyOn(store, 'owner').mockImplementationOnce(() => {
      throw new Error('temporarily unavailable');
    });
    await start();
    expect(watcher.activeWatcherCount).toBe(1);
    await fs.appendFile(file, turn('next'));
    await poll();
    expect(reports()).toEqual([['next', 'next']]);
  });

  it('fences rotation even when the first read failed before returning a cursor', async () => {
    await fs.writeFile(file, turn('seed'));
    jest.spyOn(validator, 'validateForRead').mockRejectedValueOnce(new Error('temporary'));
    await start();
    await fs.rename(file, file + '.old');
    await fs.writeFile(file, turn('copied'));
    await poll();
    await fs.appendFile(file, turn('later'));
    await poll();
    expect(reports()).toEqual([['later', 'later']]);
  });

  it('replays a partially captured window once after a storage failure', async () => {
    await fs.writeFile(file, turn('first') + turn('second'));
    const capture = store.capture.bind(store);
    jest
      .spyOn(store, 'capture')
      .mockImplementationOnce(capture)
      .mockImplementationOnce(() => {
        throw new Error('retry');
      });
    await start();
    expect(reports()).toEqual([['first', 'first']]);
    await poll();
    expect(reports()).toEqual([
      ['first', 'first'],
      ['second', 'second'],
    ]);
  });

  it('rejects an ending read when another watcher has taken over', async () => {
    await fs.writeFile(file, '');
    await start();
    await fs.appendFile(file, turn('stale'));
    const next = join(directory, 'next');
    await fs.writeFile(next, turn('history'));
    jest.spyOn(validator, 'validateForRead').mockImplementationOnce(async () => {
      owner!.transcriptPath = next;
      await watcher.startWatching(sessionId, next, 'codex', providerSessionId);
      return file;
    });
    await watcher.stopWatching(sessionId);
    await fs.appendFile(next, turn('live'));
    await poll();
    expect(reports()).toEqual([['live', 'live']]);
  });

  it('ignores a replaced source and pending evidence, then accepts a fresh append', async () => {
    await fs.writeFile(file, codex('split').slice(0, 2).join(''));
    await start();
    const next = join(directory, 'replacement');
    await fs.writeFile(next, turn('copy') + codex('split')[2]);
    await fs.rename(next, file);
    await poll();
    await fs.appendFile(file, turn('new'));
    await poll();
    expect(reports()).toEqual([['new', 'new']]);
  });

  it('drops pending work when the source changes while a read awaits validation', async () => {
    await fs.writeFile(file, turn('stale'));
    const next = join(directory, 'next');
    await fs.writeFile(next, turn('copied'));
    jest.spyOn(validator, 'validateForRead').mockImplementationOnce(async () => {
      owner!.transcriptPath = next;
      await watcher.startWatching(sessionId, next, 'codex', providerSessionId);
      return file;
    });
    await start();
    await fs.appendFile(next, turn('new'));
    await poll();
    expect(reports()).toEqual([['new', 'new']]);
  });

  it('rechecks the owner after validation and fences answers seen by a different owner', async () => {
    await fs.writeFile(file, turn('stale'));
    const validate = validator.validateForRead.bind(validator);
    jest.spyOn(validator, 'validateForRead').mockImplementationOnce(async (...args) => {
      owner = { ...owner!, agentId: 'new' };
      return validate(...args);
    });
    await start();
    await poll();
    await fs.appendFile(file, turn('fresh'));
    await poll();
    expect(reports()).toEqual([['fresh', 'fresh']]);
  });

  it('serializes a concurrent watcher seed and ending read without reporting twice', async () => {
    await fs.writeFile(file, turn('first'));
    const validate = validator.validateForRead.bind(validator);
    const { promise: pending, resolve: release } = deferredVoid();
    const { promise: started, resolve: entered } = deferredVoid();
    const capture = jest.spyOn(store, 'capture');
    jest.spyOn(validator, 'validateForRead').mockImplementationOnce(async (...args) => {
      entered();
      await pending;
      return validate(...args);
    });
    const seed = start();
    await started;
    await fs.appendFile(file, turn('second'));
    const stop = watcher.stopWatching(sessionId);
    release();
    await Promise.all([seed, stop]);
    expect(reports()).toEqual([
      ['first', 'first'],
      ['second', 'second'],
    ]);
    expect(capture).toHaveBeenCalledTimes(2);
  });

  it('serializes two callers waiting on the same active capture', async () => {
    await fs.writeFile(file, turn('once'));
    const capture = module.get(TranscriptReportCapture);
    const watch = capture.begin(
      sessionId,
      { kind: 'file', providerName: 'codex', providerSessionId, filePath: file },
      false,
    )!;
    const validate = validator.validateForRead.bind(validator);
    let active = 0;
    let peak = 0;
    jest.spyOn(validator, 'validateForRead').mockImplementation(async (...args) => {
      peak = Math.max(peak, ++active);
      try {
        return await validate(...args);
      } finally {
        active--;
      }
    });
    const read = () => capture.capture(watch, () => true, undefined);
    await Promise.all([read(), read(), read()]);
    expect(peak).toBe(1);
    expect(reports()).toEqual([['once', 'once']]);
  });

  it('never sends a DB container without a session identity to a file reader', async () => {
    await fs.writeFile(file, turn('unrelated'));
    owner!.providerSessionId = null;
    const validate = jest.spyOn(validator, 'validateForRead');
    await watcher.startWatching(sessionId, file, 'opencode');
    expect(watcher.activeWatcherCount).toBe(0);
    expect(validate).not.toHaveBeenCalled();
    expect(reports()).toEqual([]);
  });

  it('preserves agy replies when rollback reuses a step in another conversation', async () => {
    const history = plannerStep(1, 'Copied');
    const original = await createAgyConversation(providerSessionId, history);
    file = original.db;
    owner!.transcriptPath = file;
    await start('agy');
    await fs.appendFile(original.log, plannerStep(3, 'Original'));
    await poll();
    const before = store.page('project');
    expect(before.items.map((item) => item.summary)).toEqual(['Copied', 'Original']);
    const old = before.items[1];

    const replacement = await createAgyConversation('replacement', history);
    owner = { ...owner!, providerSessionId: 'replacement', transcriptPath: replacement.db };
    await fs.appendFile(original.log, plannerStep(4, 'Stale watcher'));
    await poll();
    const restore = () =>
      watcher.handleTranscriptDiscovered({
        sessionId,
        agentId: 'agent',
        projectId: 'project',
        providerName: 'agy',
        transcriptPath: replacement.db,
        providerSessionId: 'replacement',
        restored: true,
      });
    await restore();
    expect(store.page('project', before.nextCursor).items).toEqual([]);
    await fs.appendFile(replacement.log, plannerStep(3, 'After rollback'));
    await poll();
    const after = store.page('project', before.nextCursor);
    expect(after.items.map((item) => item.summary)).toEqual(['After rollback']);
    const fresh = after.items[0];
    expect(fresh.turnId).not.toBe(old.turnId);
    expect(fresh.reportId).not.toBe(old.reportId);

    // Restarting the watcher clears its recent IDs, so the store must still reject a retry.
    await restore();
    await fs.appendFile(replacement.log, plannerStep(3, 'Repeated') + plannerStep(4, 'Continued'));
    await watcher.stopWatching(sessionId);
    expect(store.page('project', after.nextCursor).items.map((item) => item.summary)).toEqual([
      'Continued',
    ]);
    expect(store.get('project', sessionId, old.reportId)?.text).toBe('Original');
    expect(store.get('project', sessionId, fresh.reportId)?.text).toBe('After rollback');
  });

  it('finishes a bounded OpenCode page on an unchanged DB poll', async () => {
    const messages = Array.from({ length: 33 }, (_, i) => ({
      id: 'msg-' + i,
      timeCreated: now + i,
      data: { role: i === 32 ? 'assistant' : 'user', finish: 'stop', time: { completed: now + i } },
      parts: [{ id: 'p-' + i, data: { type: 'text', text: 'final' } }],
    }));
    createOpencodeFixtureDb(file, [{ id: providerSessionId, messages }]);
    await start('opencode');
    expect(reports()).toEqual([]);
    await poll();
    expect(reports()).toEqual([['msg-32', 'final']]);
  });

  it('requires actual v1 stop and time.completed and reads only ordinary matching text parts', async () => {
    const row = (id: string, data: object) => ({
      id,
      timeCreated: now,
      data: { role: 'assistant', finish: 'stop', time: { completed: now }, ...data },
      parts: [
        { id: id + '-0a', data: { type: 'text', text: 'progress' } },
        {
          id: id + '-0b',
          data: {
            type: 'tool',
            callID: 'read',
            tool: 'read',
            state: { status: 'completed', output: 'tool result' },
          },
        },
        { id: id + '-1', data: { type: 'text', text: 'final' } },
        { id: id + '-2', data: { type: 'reasoning', text: 'hidden' } },
        { id: id + '-3', data: { type: 'text', text: 'hidden', ignored: true } },
        { id: id + '-4', data: { type: 'text', text: 'hidden', synthetic: true } },
      ],
    });
    createOpencodeFixtureDb(file, [
      { id: 'other', messages: [row('wrong', {})] },
      {
        id: providerSessionId,
        messages: [
          row('tools', { finish: 'tool-calls' }),
          row('incomplete', { time: {} }),
          row('fallback', { finish: undefined }),
          row('error', { error: {} }),
          row('ok', {}),
        ],
      },
    ]);
    await start('opencode');
    expect(reports()).toEqual([['ok', 'final']]);
  });

  it('reports the final OpenCode v2 sentence after a completed tool exactly once', async () => {
    createOpencodeV2FixtureDb(file, {
      projects: [V2_FIXTURE_PROJECT],
      sessions: [V2_FIXTURE_SESSION],
    });
    owner = {
      ...owner!,
      providerSessionId: V2_FIXTURE_SESSION.id,
      startedAt: new Date(V2_FIXTURE_SESSION.timeCreated).toISOString(),
    };
    await watcher.startWatching(sessionId, file, 'opencode', V2_FIXTURE_SESSION.id);
    const sentence = 'The note.txt file contains the single line "hello fixture".';
    const first = store.page('project');
    expect(reports()).toEqual([[V2_FIXTURE_SESSION.messages[1].id, sentence]]);
    expect(store.get('project', sessionId, first.items[0].reportId)?.text).toBe(sentence);
    await poll();
    await watcher.stopWatching(sessionId);
    expect(store.page('project', first.nextCursor).items).toEqual([]);
  });

  it('reads a native OpenCode v2 stop completed in place, including the final DB stop pass', async () => {
    const content = [
      { type: 'text', text: 'answer' },
      { type: 'reasoning', text: 'hidden' },
      { type: 'text', text: 'synthetic', synthetic: true },
    ];
    const row = (id: string, seq: number, data: object) => ({
      id,
      seq,
      type: 'assistant',
      timeCreated: now + seq,
      data: { content, ...data },
    });
    createOpencodeV2FixtureDb(file, {
      projects: [V2_FIXTURE_PROJECT],
      sessions: [
        {
          id: providerSessionId,
          projectId: V2_FIXTURE_PROJECT.id,
          directory,
          timeCreated: now,
          messages: [
            row('incomplete', 1, { finish: 'other' }),
            row('no-time', 2, { finish: 'stop' }),
            row('tool', 3, {
              finish: 'stop',
              time: { completed: now + 3 },
              content: [...content, { type: 'tool', id: 't' }],
            }),
            row('stream', 4, {}),
          ],
        },
      ],
    });
    await start('opencode');
    expect(reports()).toEqual([]);
    updateV2MessageInPlace(file, {
      messageId: 'stream',
      timeUpdated: now + 6,
      data: { content, finish: 'stop', time: { completed: now + 5 } },
    });
    await poll();
    expect(reports()).toEqual([['stream', 'answer']]);
    expect(store.page('project').items[0].completedAt).toBe(new Date(now + 5).toISOString());
    withWritableOpencodeDb(file, (db) => {
      db.prepare(
        "INSERT INTO session_message(id,session_id,type,seq,time_created,time_updated,data) VALUES ('last',?,'assistant',5,?,?,?)",
      ).run(
        providerSessionId,
        now + 7,
        now + 9,
        JSON.stringify({ content, finish: 'stop', time: { completed: now + 8 } }),
      );
    });
    await watcher.stopWatching(sessionId);
    expect(reports()).toEqual([
      ['stream', 'answer'],
      ['last', 'answer'],
    ]);
  });
});
