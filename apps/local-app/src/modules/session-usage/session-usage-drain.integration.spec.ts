import { SessionUsageCoordinator } from './session-usage-coordinator';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test, type TestingModule } from '@nestjs/testing';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../common/test/test-database.helper';
import {
  createOpencodeV2FixtureDb,
  withWritableOpencodeDb,
} from '../session-reader/__fixtures__/opencode-v2-fixture-db';
import { TranscriptPathValidator } from '../session-reader/services/transcript-path-validator.service';
import { DB_CONNECTION } from '../storage/db/db.provider';
import { SessionRowStore } from '../storage/sessions/session-row.store';
import { SessionRowsModule } from '../storage/sessions/session-rows.module';
import { SessionRunLifecycle } from '../storage/sessions/session-run-lifecycle';
import { SessionUsageStore } from '../storage/sessions/session-usage.store';
import { ProjectWriteGate } from '../storage/write-gate/project-write-gate';
import { SessionUsageCaptureService } from './session-usage-capture.service';
import { SessionUsageDrainService } from './session-usage-drain.service';
import { UsageExtractorRegistry, usageSourceKey } from './usage-extractor.registry';

const T0 = '2026-01-01T00:00:00.000Z';

// One real database outlives each module, so a recompile is an app restart.
describe('SessionUsageDrainService and adoption', () => {
  let sqlite: Database.Database;
  let database: ReturnType<typeof createTestDatabase>;
  let dir: string;
  let module: TestingModule;
  let rows: SessionRowStore;
  let usage: SessionUsageStore;
  let lifecycle: SessionRunLifecycle;
  let drain: SessionUsageDrainService;

  async function boot(): Promise<void> {
    await module?.close();
    module = await Test.createTestingModule({ imports: [SessionRowsModule] })
      .overrideProvider(TranscriptPathValidator)
      .useValue(
        new TranscriptPathValidator({ claude: [dir], codex: [dir], devin: [dir], opencode: [dir] }),
      )
      .overrideProvider(DB_CONNECTION)
      .useValue(database.db)
      .compile();
    rows = module.get(SessionRowStore);
    usage = module.get(SessionUsageStore);
    lifecycle = module.get(SessionRunLifecycle);
    drain = module.get(SessionUsageDrainService);
  }

  function file(name: string, ...counts: number[]) {
    const transcriptPath = join(dir, name + '.jsonl');
    writeFileSync(
      transcriptPath,
      counts
        .map((input, i) =>
          JSON.stringify({
            type: 'assistant',
            message: { id: String(i), model: 'observed', usage: { input_tokens: input } },
          }),
        )
        .join('\n'),
    );
    return { providerName: 'claude', providerSessionId: name, transcriptPath };
  }

  function session(
    id: string,
    options: {
      status?: string;
      parent?: string;
      source?: { providerName: string; providerSessionId: string; transcriptPath: string };
    } = {},
  ) {
    sqlite
      .prepare(
        `INSERT INTO agents (id, project_id, profile_id, provider_config_id, name, created_at, updated_at)
         VALUES (?, 'p', 'profile', 'config', 'Coder', ?, ?)`,
      )
      .run(`agent-${id}`, T0, T0);
    sqlite
      .prepare(
        `INSERT INTO sessions (id, agent_id, status, started_at, created_at, updated_at,
           parent_session_id, provider_name_at_launch, transcript_path, provider_session_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        `agent-${id}`,
        options.status ?? 'running',
        T0,
        T0,
        T0,
        options.parent ?? null,
        options.source?.providerName ?? 'claude',
        options.source?.transcriptPath ?? null,
        options.source?.providerSessionId ?? null,
      );
  }

  // A Devin launch with no transcript yet: Devin writes its export at turn end.
  async function launchDevin(id: string) {
    sqlite
      .prepare(
        `INSERT INTO agents (id, project_id, profile_id, provider_config_id, name, created_at, updated_at)
         VALUES (?, 'p', 'profile', 'config', 'Coder', ?, ?)`,
      )
      .run(`agent-${id}`, T0, T0);
    await rows.insertSession({
      sessionId: id,
      epicId: null,
      agentId: `agent-${id}`,
      tmuxSessionName: id,
      providerName: 'devin',
      now: new Date().toISOString(),
      admit: () => undefined,
    });
    const transcriptPath = join(dir, id + '.json');
    const discovery = {
      sessionId: id,
      transcriptPath,
      providerSessionId: null,
      updatedAt: new Date().toISOString(),
      expectedRunId: run(id).id,
    };
    return {
      discovery,
      export: () =>
        writeFileSync(
          transcriptPath,
          JSON.stringify({
            steps: [
              {
                source: 'agent',
                model_name: 'observed',
                metrics: { prompt_tokens: 81, completion_tokens: 10 },
              },
            ],
          }),
        ),
    };
  }

  const capture = () => module.get(SessionUsageCaptureService);
  const run = (sessionId: string) => usage.currentRunSync(sessionId)!;
  const totals = (sessionId: string) => usage.modelRowsSync([run(sessionId).id]);

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'usage-drain-'));
    database = createTestDatabase();
    sqlite = database.sqlite;
    sqlite.exec(`
      INSERT INTO providers (id, name, mcp_configured, created_at, updated_at)
        VALUES ('provider', 'claude', 0, '${T0}', '${T0}');
      INSERT INTO projects (id, name, root_path, is_template, created_at, updated_at)
        VALUES ('p', 'example', '/test', 0, '${T0}', '${T0}');
      INSERT INTO agent_profiles (id, project_id, name, family_slug, created_at, updated_at)
        VALUES ('profile', 'p', 'Profile', 'coder', '${T0}', '${T0}');
      INSERT INTO profile_provider_configs
          (id, profile_id, provider_id, name, position, created_at, updated_at)
        VALUES ('config', 'profile', 'provider', 'sonnet', 0, '${T0}', '${T0}');
    `);
    await boot();
  });

  afterEach(async () => {
    await module.close();
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function sidechain(agentId: string, input: number, id = agentId) {
    return (
      JSON.stringify({
        type: 'assistant',
        sessionId: 'root',
        agentId,
        isSidechain: true,
        message: { id, model: 'observed', usage: { input_tokens: input } },
      }) + '\n'
    );
  }

  function child(agentId: string, input: number) {
    const folder = join(dir, 'root', 'subagents');
    mkdirSync(folder, { recursive: true });
    const path = join(folder, 'agent-' + agentId + '.jsonl');
    writeFileSync(path, sidechain(agentId, input));
    return path;
  }

  function launchRoot() {
    const source = file('root', 100);
    session('root', { source });
    sqlite.transaction(() => lifecycle.open('root', 'launch', T0))();
    return source;
  }

  it.each(['stop', 'return'])('retains a missing child across restart until %s', async (mode) => {
    const source = launchRoot();
    const path = child('a', 40);
    const read = () => capture().captureRun(run('root').id, source);
    await read();
    expect(totals('root')).toMatchObject([{ input: 140 }]);
    rmSync(path);
    file('root', 120);
    expect(await read()).toMatchObject({ state: 'partial', limitations: ['child_unreadable'] });
    expect(totals('root')).toMatchObject([{ input: 160 }]);
    await boot();
    if (mode === 'stop') {
      const final = await module.get(SessionUsageCoordinator).finalCapture('root');
      rows.stopSession('root', T0, null, final);
      expect(run('root')).toMatchObject({
        captureState: 'partial',
        limitations: ['child_unreadable'],
      });
      expect(totals('root')).toMatchObject([{ input: 160 }]);
      return;
    }
    child('a', 40);
    expect(await read()).toMatchObject({ state: 'complete', limitations: [] });
    expect(totals('root')).toMatchObject([{ input: 160 }]);
    child('a', 50);
    expect(await read()).toMatchObject({ state: 'complete', limitations: [] });
    expect(totals('root')).toMatchObject([{ input: 170 }]);
  });

  it.each(['stop', 'drain', 'recover'])(
    'keeps healthy siblings and last good evidence through %s',
    async (mode) => {
      const source = launchRoot();
      const path = child('a', 40);
      await capture().captureRun(run('root').id, source);
      file('root', 120);
      child('b', 10);
      writeFileSync(path, 'bad\n');
      writeFileSync(child('c', 30), 'bad\n');
      if (mode === 'drain') {
        rows.retireConfirmedLoss('root', T0);
        await drain.pass();
      } else {
        const result = await module.get(SessionUsageCoordinator).finalCapture('root');
        expect(result?.state).toBe('partial');
        if (mode === 'stop') rows.stopSession('root', T0, null, result);
      }
      expect(run('root')).toMatchObject({
        captureState: mode === 'recover' ? 'open' : 'partial',
        limitations: ['child_unreadable'],
      });
      expect(totals('root')).toMatchObject([{ input: 170 }]);
      if (mode === 'recover') {
        child('a', 50);
        child('c', 30);
        expect(await capture().captureRun(run('root').id, source)).toMatchObject({
          state: 'complete',
        });
        expect(totals('root')).toMatchObject([{ input: 210 }]);
      }
    },
  );

  // The file was credited before its request had an inline copy; the copy cannot show that the
  // unreadable file still holds the request.
  it.each(['stop', 'drain'])(
    'keeps an inline copy out while its credited file is unreadable at %s',
    async (mode) => {
      const source = launchRoot();
      const path = child('a', 40);
      await capture().captureRun(run('root').id, source);
      expect(totals('root')).toMatchObject([{ input: 140 }]);
      writeFileSync(path, 'bad\n');
      appendFileSync(source.transcriptPath, '\n' + sidechain('a', 40));
      if (mode === 'drain') {
        rows.retireConfirmedLoss('root', T0);
        await drain.pass();
      } else {
        const final = await module.get(SessionUsageCoordinator).finalCapture('root');
        rows.stopSession('root', T0, null, final);
      }
      expect(run('root')).toMatchObject({
        captureState: 'partial',
        limitations: ['child_unreadable'],
      });
      expect(totals('root')).toMatchObject([{ model: 'observed', input: 140, requestCount: 2 }]);
    },
  );

  /** `passes` lookups of the stalled path succeed before the stall. */
  async function withStalledChild<T>(
    healthy: string | undefined,
    stalled: string,
    read: () => Promise<T>,
    passes = 0,
  ) {
    const validator = module.get(TranscriptPathValidator);
    const snapshot = validator.snapshotForRead.bind(validator);
    const pinned = healthy ? await snapshot(healthy, 'claude') : undefined;
    let started!: () => void;
    const pending = new Promise<void>((resolve) => {
      started = resolve;
    });
    const lookup = jest.spyOn(validator, 'snapshotForRead').mockImplementation((path, ...args) => {
      if (pinned && path === healthy) return Promise.resolve(pinned);
      if (path !== stalled || passes-- > 0) return snapshot(path, ...args);
      started();
      return new Promise(() => {});
    });
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      const result = read();
      await pending;
      await jest.advanceTimersToNextTimerAsync();
      return await result;
    } finally {
      lookup.mockRestore();
      jest.useRealTimers();
    }
  }

  it.each(['stop', 'drain'])(
    'reconciles healthy inline and file usage when a sibling stalls at %s',
    async (mode) => {
      const source = launchRoot();
      const healthy = child('a', 10);
      appendFileSync(
        source.transcriptPath,
        '\n' +
          sidechain('a', 10) +
          sidechain('a', 5, 'extra') +
          (mode === 'drain' ? sidechain('c', 7) : ''),
      );
      // Warm the same child cache before blocking the sibling's filesystem lookup.
      if (mode === 'stop') await capture().captureRun(run('root').id, source);
      else await capture().readBaseline(source);
      const stalled = child('b', 40);
      if (mode === 'drain') rows.retireConfirmedLoss('root', T0);
      await withStalledChild(healthy, stalled, async () => {
        if (mode === 'drain') await drain.pass();
        else
          expect(await module.get(SessionUsageCoordinator).finalCapture('root')).toMatchObject({
            state: 'partial',
          });
      });
      expect(run('root').limitations).toEqual(['child_unreadable']);
      expect(totals('root')).toMatchObject([{ input: mode === 'stop' ? 115 : 122 }]);
    },
  );

  // The parent's inline copies of child requests are already verified when child discovery
  // fails, so the last read keeps them.
  describe('a Claude child discovery that fails at the stop', () => {
    const stop = async () => {
      const final = await module.get(SessionUsageCoordinator).finalCapture('root');
      rows.stopSession('root', T0, null, final);
    };
    /** Moves the child folder away and leaves a link to it: the folder lookup refuses the alias. */
    function aliasFolder() {
      const folder = join(dir, 'root', 'subagents');
      const moved = join(dir, 'moved');
      mkdirSync(folder, { recursive: true });
      renameSync(folder, moved);
      symlinkSync(moved, folder);
    }
    // The parent read takes the first snapshot of the transcript, the child read the second.
    const failures: Record<string, (path: string) => Promise<void>> = {
      'a refused folder alias': async () => {
        aliasFolder();
        await stop();
      },
      'a failed transcript snapshot': async (path) => {
        const validator = module.get(TranscriptPathValidator);
        const snapshot = validator.snapshotForRead.bind(validator);
        let passes = 1;
        const lookup = jest
          .spyOn(validator, 'snapshotForRead')
          .mockImplementation((file, ...args) =>
            file !== path || passes-- > 0
              ? snapshot(file, ...args)
              : Promise.reject(new Error('EIO')),
          );
        try {
          await stop();
        } finally {
          lookup.mockRestore();
        }
      },
      'a transcript snapshot past the deadline': (path) =>
        withStalledChild(undefined, path, stop, 1),
    };

    it.each(Object.keys(failures))('stores an inline-only child partial after %s', async (name) => {
      const source = launchRoot();
      appendFileSync(source.transcriptPath, '\n' + sidechain('b', 40));
      await failures[name](source.transcriptPath);
      expect(run('root')).toMatchObject({
        captureState: 'partial',
        limitations: ['child_unreadable'],
      });
      expect(totals('root')).toMatchObject([{ input: 140 }]);
    });

    it('adds inline growth once beside the last good file of the same agent', async () => {
      const source = launchRoot();
      child('a', 40);
      appendFileSync(source.transcriptPath, '\n' + sidechain('a', 40) + sidechain('b', 40));
      await capture().captureRun(run('root').id, source);
      expect(totals('root')).toMatchObject([{ input: 180 }]);
      appendFileSync(source.transcriptPath, sidechain('b', 10, 'b2'));
      aliasFolder();
      await stop();
      expect(run('root')).toMatchObject({
        captureState: 'partial',
        limitations: ['child_unreadable'],
      });
      expect(totals('root')).toMatchObject([{ input: 190 }]);
    });
  });

  // A parent with no step of its own yet is still a valid read when a child has measured rows.
  describe('an OpenCode parent with no usage rows of its own', () => {
    function launchOpencode() {
      const transcriptPath = join(dir, 'opencode.db');
      const sessions = [
        ['root', null, 0],
        ['first', 'root', 40],
        ['bad', 'first', 5],
      ] as const;
      createOpencodeV2FixtureDb(transcriptPath, {
        projects: [{ id: 'op', worktree: '/test' }],
        sessions: sessions.map(([id, parentId, input]) => ({
          id,
          parentId,
          directory: '/test',
          projectId: 'op',
          timeCreated: 1,
          messages: input
            ? [
                {
                  id: 'm' + id,
                  type: 'assistant',
                  seq: 1,
                  timeCreated: 1,
                  data: { model: { id: 'observed' }, tokens: { input } },
                },
              ]
            : [],
        })),
      });
      withWritableOpencodeDb(transcriptPath, (db) =>
        db.exec("UPDATE session_message SET data='{' WHERE session_id='bad'"),
      );
      const source = { providerName: 'opencode', providerSessionId: 'root', transcriptPath };
      session('root', { source });
      sqlite.transaction(() => lifecycle.open('root', 'launch', T0))();
      return source;
    }

    it.each(['stop', 'drain'])(
      'stores the healthy child partial at %s and refuses the live read',
      async (mode) => {
        const source = launchOpencode();
        expect(await capture().captureRun(run('root').id, source)).toEqual({ status: 'failed' });
        if (mode === 'drain') {
          rows.retireConfirmedLoss('root', T0);
          await drain.pass();
        } else {
          const final = await module.get(SessionUsageCoordinator).finalCapture('root');
          rows.stopSession('root', T0, null, final);
        }
        expect(run('root')).toMatchObject({
          captureState: 'partial',
          limitations: ['child_unreadable'],
        });
        expect(totals('root')).toMatchObject([{ model: 'observed', input: 40 }]);
      },
    );
  });

  // A parent can call a sub-agent before its own usage is written. That read is valid.
  describe('a parent whose own usage is not reported yet', () => {
    const jsonl = (...rows: object[]) => rows.map((row) => JSON.stringify(row) + '\n').join('');
    const parents = {
      claude: () => {
        child('a', 40);
        return jsonl({
          type: 'assistant',
          message: {
            id: 'p',
            model: 'observed',
            content: [{ type: 'tool_use', id: 't', name: 'Agent', input: {} }],
          },
        });
      },
      // The child is found only through the parent's spawn link.
      codex: () => {
        writeFileSync(
          join(dir, 'rollout-time-child.jsonl'),
          jsonl(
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
                model: 'observed',
                usage: { input_tokens: 40, output_tokens: 0 },
              },
            },
          ),
        );
        return jsonl(
          { type: 'session_meta', payload: { id: 'root' } },
          { type: 'turn_context', payload: { model: 'parent' } },
          {
            type: 'event_msg',
            payload: { type: 'item_completed', item: { agent_thread_id: 'child' } },
          },
        );
      },
    };

    it.each([
      ['claude', 'stop'],
      ['claude', 'drain'],
      ['codex', 'stop'],
      ['codex', 'drain'],
    ] as const)('stores the verified %s child partial at %s', async (provider, mode) => {
      const transcriptPath = join(dir, 'root.jsonl');
      writeFileSync(transcriptPath, parents[provider]());
      session('root', {
        source: { providerName: provider, providerSessionId: 'root', transcriptPath },
      });
      sqlite.transaction(() => lifecycle.open('root', 'launch', T0))();
      if (mode === 'drain') {
        rows.retireConfirmedLoss('root', T0);
        await drain.pass();
      } else {
        const final = await module.get(SessionUsageCoordinator).finalCapture('root');
        rows.stopSession('root', T0, null, final);
      }
      expect(run('root')).toMatchObject({
        captureState: 'partial',
        limitations: ['own_usage_pending'],
      });
      expect(totals('root')).toMatchObject([{ model: 'observed', input: 40 }]);
    });
  });

  // A baseline read of a parent with no usage of its own yet is a known boundary when only
  // the child discovery after it fails: the parent read and the discovery use separate lookups.
  describe('a pending parent whose child discovery fails at the baseline', () => {
    const jsonl = (...rows: object[]) => rows.map((row) => JSON.stringify(row) + '\n').join('');
    const providers = {
      claude: {
        pending: () =>
          jsonl({
            type: 'assistant',
            message: {
              id: 'p',
              model: 'parent',
              content: [{ type: 'tool_use', id: 't', name: 'Agent', input: {} }],
            },
          }),
        reported: () =>
          jsonl({
            type: 'assistant',
            message: { id: 'p', model: 'parent', usage: { input_tokens: 100 } },
          }),
        child: (...inputs: number[]) => inputs.forEach((input, i) => child('a' + i, input)),
      },
      codex: {
        pending: () =>
          jsonl(
            { type: 'session_meta', payload: { id: 'root' } },
            { type: 'turn_context', payload: { model: 'parent' } },
            {
              type: 'event_msg',
              payload: { type: 'item_completed', item: { agent_thread_id: 'child' } },
            },
          ),
        reported: () =>
          jsonl({
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: { total_token_usage: { input_tokens: 100, output_tokens: 0 } },
            },
          }),
        child: (...inputs: number[]) =>
          writeFileSync(
            join(dir, 'rollout-time-child.jsonl'),
            jsonl(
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
                  model: 'observed',
                  usage: { input_tokens: input, output_tokens: 0 },
                },
              })),
            ),
          ),
      },
    };
    const inputs = () => Object.fromEntries(totals('root').map((row) => [row.model, row.input]));

    /** The parent read takes the first lookup of the transcript, the child discovery the second. */
    async function failSecondLookup<T>(
      kind: 'error' | 'deadline',
      path: string,
      read: () => Promise<T>,
    ): Promise<T> {
      if (kind === 'deadline') return withStalledChild(undefined, path, read, 1);
      const validator = module.get(TranscriptPathValidator);
      const snapshot = validator.snapshotForRead.bind(validator);
      let passes = 1;
      const lookup = jest
        .spyOn(validator, 'snapshotForRead')
        .mockImplementation((file, ...args) =>
          file !== path || passes-- > 0
            ? snapshot(file, ...args)
            : Promise.reject(new Error('EIO')),
        );
      try {
        return await read();
      } finally {
        lookup.mockRestore();
      }
    }

    function restoreSource(provider: 'claude' | 'codex') {
      const transcriptPath = join(dir, 'root.jsonl');
      writeFileSync(transcriptPath, providers[provider].pending());
      const source = { providerName: provider, providerSessionId: 'root', transcriptPath };
      session('root', { source });
      return source;
    }

    it.each([
      ['claude', 'error'],
      ['claude', 'deadline'],
      ['codex', 'error'],
      ['codex', 'deadline'],
    ] as const)(
      'keeps the %s parent boundary and counts later growth after a %s',
      async (provider, kind) => {
        const flow = providers[provider];
        const source = restoreSource(provider);
        flow.child(40);
        const prefix = await failSecondLookup(kind, source.transcriptPath, () =>
          capture().readBaseline(source),
        );
        expect(prefix).toMatchObject({ ok: true, limitations: ['children_baseline_unknown'] });
        sqlite.transaction(() => lifecycle.open('root', 'restore', T0, { prefix }))();
        appendFileSync(source.transcriptPath, flow.reported());
        expect(await capture().captureRun(run('root').id, source)).toMatchObject({
          state: 'partial',
        });
        expect(inputs()).toEqual({ parent: 100 });
        flow.child(40, 10);
        const final = await module.get(SessionUsageCoordinator).finalCapture('root');
        rows.stopSession('root', T0, null, final);
        expect(run('root')).toMatchObject({
          captureState: 'partial',
          limitations: ['children_baseline_unknown'],
        });
        expect(inputs()).toEqual({ parent: 100, observed: 10 });
      },
    );

    it('keeps a malformed parent a failed baseline when its child discovery also fails', async () => {
      const source = restoreSource('claude');
      appendFileSync(source.transcriptPath, '{\n');
      providers.claude.child(40);
      const prefix = await failSecondLookup('error', source.transcriptPath, () =>
        capture().readBaseline(source),
      );
      expect(prefix).toMatchObject({ ok: false, limitations: ['baseline_unknown'] });
    });

    it('stores nothing from a live capture whose child discovery fails', async () => {
      const source = restoreSource('claude');
      providers.claude.child(40);
      sqlite.transaction(() => lifecycle.open('root', 'launch', T0))();
      const result = await failSecondLookup('error', source.transcriptPath, () =>
        capture().captureRun(run('root').id, source),
      );
      expect(result).toEqual({ status: 'failed' });
      expect(totals('root')).toEqual([]);
    });
  });

  it.each(['restore', 'fork'] as const)(
    'defers a stalled %s baseline without absorbing new children',
    async (kind) => {
      const source = file('root', 100);
      session('root', { source });
      const healthy = child('a', 10);
      await capture().readBaseline(source);
      const stalled = child('b', 40);
      const prefix = await withStalledChild(healthy, stalled, () => capture().readBaseline(source));
      expect(prefix.limitations).toEqual([]);
      sqlite.transaction(() => lifecycle.open('root', kind, T0, { prefix }))();
      await capture().captureRun(run('root').id, source);
      expect(totals('root')).toEqual([]);
      child('b', 50);
      child('new', 7);
      await capture().captureRun(run('root').id, source);
      expect(totals('root')).toMatchObject([{ input: 17 }]);
    },
  );

  describe('adoption at start-up', () => {
    it('baselines children on the first adoption capture while counting the whole parent', async () => {
      const source = file('root', 100);
      session('root', { source });
      child('a', 40);
      lifecycle.adoptRunning();
      await capture().captureRun(run('root').id, source);
      expect(totals('root')).toMatchObject([{ input: 100 }]);
      child('a', 50);
      await capture().captureRun(run('root').id, source);
      expect(totals('root')).toMatchObject([{ input: 110 }]);
    });

    it('adopts running sessions from their rows once and never reads a provider source', () => {
      const read = jest
        .spyOn(module.get(UsageExtractorRegistry), 'read')
        .mockRejectedValue(new Error('start-up must not read a source'));
      const root = file('root', 10);
      session('root', { source: root });
      session('fork', { parent: 'root' });
      session('ended', { status: 'stopped', source: file('ended', 5) });

      expect(lifecycle.adoptRunning()).toBe(2);
      expect(lifecycle.adoptRunning()).toBe(0);

      expect(run('root')).toMatchObject({
        kind: 'adopted',
        ordinal: 0,
        captureState: 'open',
        limitations: ['adopted_running'],
        baseline: null,
        configuredModel: null,
        configuredEffort: null,
        agentId: 'agent-root',
        agentName: 'Coder',
        agentRole: 'coder',
        providerName: 'claude',
        providerConfigName: 'sonnet',
      });
      expect(run('root').sourceKey).toEqual(expect.any(String));
      expect(run('fork')).toMatchObject({
        kind: 'adopted',
        parentSessionId: 'root',
        limitations: ['prefix_not_captured'],
        sourceKey: null,
      });
      expect(usage.currentRunSync('ended')).toBeUndefined();
      expect(read).not.toHaveBeenCalled();
    });

    it('counts the whole source without a parent and only later usage with one', async () => {
      const root = file('root', 10);
      session('root', { source: root });
      session('fork', { parent: 'root' });
      lifecycle.adoptRunning();
      const forked = file('fork', 70);
      rows.bindTranscriptFromHook({ ...forked, sessionId: 'fork', updatedAt: T0 });

      await capture().captureRun(run('root').id, root);
      await capture().captureRun(run('fork').id, forked);
      file('fork', 70, 5);
      await capture().captureRun(run('fork').id, forked);

      expect(totals('root')).toMatchObject([{ input: 10 }]);
      expect(run('fork').limitations).toEqual(['prefix_not_captured']);
      expect(totals('fork')).toMatchObject([{ input: 5 }]);
    });

    it('skips a project that this instance cannot write', () => {
      session('root', { source: file('root', 10) });
      module.get(ProjectWriteGate).markFrozen('p', T0);
      expect(lifecycle.adoptRunning()).toBe(0);
      expect(usage.currentRunSync('root')).toBeUndefined();
    });
  });

  describe('restart', () => {
    it('keeps the open run of a living terminal without counting twice', async () => {
      const source = file('live', 10);
      session('live', { source });
      lifecycle.adoptRunning();
      await capture().captureRun(run('live').id, source);
      const before = run('live');

      await boot();
      expect(lifecycle.adoptRunning()).toBe(0);
      file('live', 10, 5);
      await capture().captureRun(before.id, source);

      expect(run('live')).toMatchObject({
        id: before.id,
        ordinal: 0,
        captureState: 'open',
        baseline: before.baseline,
      });
      expect(totals('live')).toMatchObject([{ input: 15 }]);
    });

    it('drains a dead terminal with usage from the still-bound source', async () => {
      const source = file('dead', 10);
      session('dead', { source });
      lifecycle.adoptRunning();
      rows.retireConfirmedLoss('dead', T0);
      expect(run('dead')).toMatchObject({
        captureState: 'final_pending',
        endReason: 'terminal_lost',
      });

      await drain.pass();

      expect(run('dead')).toMatchObject({
        captureState: 'partial',
        limitations: ['adopted_running'],
      });
      expect(totals('dead')).toMatchObject([{ input: 10 }]);
    });

    it('closes an open run whose session already stopped and then drains it', async () => {
      const source = file('stale', 10);
      session('stale', { source });
      lifecycle.adoptRunning();
      sqlite.exec(`UPDATE sessions SET status = 'stopped', ended_at = '${T0}' WHERE id = 'stale'`);

      await drain.pass();

      expect(run('stale')).toMatchObject({
        captureState: 'partial',
        limitations: ['adopted_running'],
        endedAt: T0,
        endReason: 'session_ended',
      });
      expect(totals('stale')).toMatchObject([{ input: 10 }]);
    });
  });

  describe('pending runs without their source', () => {
    it('seals a run whose session row is gone and keeps its totals', async () => {
      const source = file('gone', 10);
      session('gone', { source });
      lifecycle.adoptRunning();
      await capture().captureRun(run('gone').id, source);
      const id = run('gone').id;
      rows.retireConfirmedLoss('gone', T0);
      sqlite.exec(`DELETE FROM sessions WHERE id = 'gone'`);

      await boot();
      await drain.pass();

      expect(usage.getRunSync(id)).toMatchObject({
        captureState: 'partial',
        limitations: ['adopted_running', 'source_gone_at_cleanup'],
      });
      expect(usage.modelRowsSync([id])).toMatchObject([{ input: 10 }]);
    });

    it('waits one pass before sealing a source lost in this process', async () => {
      session('gone', { source: file('gone', 10) });
      lifecycle.adoptRunning();
      const id = run('gone').id;
      rows.retireConfirmedLoss('gone', T0);
      sqlite.exec(`DELETE FROM sessions WHERE id = 'gone'`);

      await drain.pass();
      expect(usage.getRunSync(id)?.captureState).toBe('final_pending');
      await drain.pass();
      expect(usage.getRunSync(id)?.captureState).toBe('partial');
    });

    it('seals the old run of a rebind after a restart and never writes the new source to it', async () => {
      const old = file('old', 10);
      session('rebound', { source: old });
      lifecycle.adoptRunning();
      const first = run('rebound');
      await capture().captureRun(first.id, old);
      const read = jest.spyOn(module.get(UsageExtractorRegistry), 'read');
      const next = file('next', 400);
      // Simulates a crash before the rebind's in-memory capture of the old file.
      read.mockRejectedValueOnce(new Error('process ended'));
      rows.bindTranscriptFromHook({ ...next, sessionId: 'rebound', updatedAt: T0 });
      await new Promise((resolve) => setImmediate(resolve));
      expect(usage.getRunSync(first.id)?.captureState).toBe('final_pending');

      await boot();
      await drain.pass();

      expect(usage.getRunSync(first.id)).toMatchObject({
        captureState: 'partial',
        limitations: ['adopted_running', 'source_gone_at_cleanup'],
      });
      expect(usage.modelRowsSync([first.id])).toMatchObject([{ input: 10 }]);
      expect(run('rebound')).toMatchObject({ kind: 'rebind', captureState: 'open' });
    });

    it('seals a run as final_read_failed after three failed passes', async () => {
      const source = file('broken', 10);
      session('broken', { source });
      lifecycle.adoptRunning();
      rows.retireConfirmedLoss('broken', T0);
      rmSync(source.transcriptPath);

      await drain.pass();
      await drain.pass();
      expect(run('broken').captureState).toBe('final_pending');
      await drain.pass();

      expect(run('broken')).toMatchObject({
        captureState: 'partial',
        limitations: ['adopted_running', 'final_read_failed'],
      });
      expect(totals('broken')).toEqual([]);
    });

    it('binds a first discovery after the stop to the pending run and drains it', async () => {
      const devin = await launchDevin('late');
      const original = run('late');
      rows.stopSession('late', new Date().toISOString(), null);
      await drain.pass();
      expect(run('late')).toMatchObject({ captureState: 'final_pending', sourceKey: null });

      devin.export();
      const { discovery } = devin;
      await expect(rows.bindDiscoveredTranscript(discovery)).resolves.toEqual({ kind: 'bound' });
      expect(run('late')).toMatchObject({
        id: original.id,
        captureState: 'final_pending',
        sourceKey: usageSourceKey({ ...discovery, providerName: 'devin' }),
      });
      await drain.pass();

      expect(run('late')).toMatchObject({ id: original.id, captureState: 'complete' });
      expect(totals('late')).toMatchObject([{ model: 'observed', input: 81, output: 10 }]);
    });

    it('binds neither run with a discovery that started before a restore', async () => {
      const devin = await launchDevin('restored');
      const original = run('restored');
      rows.stopSession('restored', new Date().toISOString(), null);
      await rows.claimRestore({
        sessionId: 'restored',
        ownerId: 'agent-restored',
        targetId: 'agent-restored',
        tmuxSessionName: 'restored',
        now: new Date().toISOString(),
        admit: () => undefined,
      });
      const restored = run('restored');
      devin.export();
      const { discovery } = devin;

      await expect(rows.bindDiscoveredTranscript(discovery)).resolves.toEqual({
        kind: 'staleAttempt',
      });

      expect(restored).toMatchObject({ kind: 'restore', ordinal: 1, sourceKey: null });
      expect(run('restored')).toEqual(restored);
      expect(usage.getRunSync(original.id)).toMatchObject({
        captureState: 'partial',
        sourceKey: null,
      });
      expect(rows.getTranscriptMetadata('restored')).toEqual({
        transcript_path: null,
        provider_session_id: null,
      });
    });

    it('leaves a sealed run unchanged when its first discovery arrives', async () => {
      const devin = await launchDevin('sealed');
      rows.markLaunchFailed('sealed', new Date().toISOString());
      const sealed = run('sealed');
      expect(sealed.captureState).toBe('unavailable');
      devin.export();

      await rows.bindDiscoveredTranscript(devin.discovery);
      await drain.pass();

      expect(run('sealed')).toEqual(sealed);
      expect(totals('sealed')).toEqual([]);
    });

    it('seals an unbound pending run on the first pass a minute after one saw it', async () => {
      await launchDevin('never');
      rows.stopSession('never', new Date().toISOString(), null);
      const seen = Date.now();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(seen);
      try {
        await drain.pass();
        clock.mockReturnValue(seen + 59_999);
        await drain.pass();
        expect(run('never').captureState).toBe('final_pending');
        clock.mockReturnValue(seen + 60_000);
        await drain.pass();
      } finally {
        clock.mockRestore();
      }

      expect(run('never')).toMatchObject({
        captureState: 'partial',
        limitations: ['source_gone_at_cleanup'],
      });
      expect(totals('never')).toEqual([]);
    });

    it('does not drain a project that this instance cannot write', async () => {
      session('dead', { source: file('dead', 10) });
      lifecycle.adoptRunning();
      rows.retireConfirmedLoss('dead', T0);
      const read = jest.spyOn(module.get(UsageExtractorRegistry), 'read');
      module.get(ProjectWriteGate).markFrozen('p', T0);

      await drain.pass();

      expect(run('dead').captureState).toBe('final_pending');
      expect(read).not.toHaveBeenCalled();
    });
  });
});
