import { SessionRowStore } from '../../storage/sessions/session-row.store';
import { Test, TestingModule } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import Database from 'better-sqlite3';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import {
  MAX_CACHED_SCOPES,
  POST_STOP_OUTPUT_GRACE_MS,
  TerminalActivityService,
  TURN_FALLBACK_IDLE_MS,
} from './terminal-activity.service';
import { DB_CONNECTION } from '../../storage/db/db.provider';
import { SettingsService } from '../../settings/services/settings.service';
import { PendingAskUserQuestionService } from '../../hooks/services/pending-ask-user-question.service';
import { TerminalSessionRegistry } from './terminal-session/terminal-session-registry';
import { TerminalFrameStream } from './terminal-session/terminal-frame-stream';
import type {
  SessionTranscriptTurnSignal,
  SessionTurnHookSignal,
} from '../../events/signals/session-turn-signals';

// Module-unit with a real in-memory `sessions` table: the state machine's contract is the rows it
// writes and the transitions it emits, which statement-level mocks would assume away.

function makeStream(): TerminalFrameStream {
  return new TerminalFrameStream();
}

function makeSession(sessionId: string, stream: TerminalFrameStream) {
  return { sessionId, stream } as unknown as ReturnType<TerminalSessionRegistry['get']>;
}

interface SessionRow {
  status: string;
  activity_state: string | null;
  busy_since: string | null;
  last_activity_at: string | null;
}

describe('TerminalActivityService', () => {
  let service: TerminalActivityService;
  let db: Database.Database;
  let mockEventEmitter: { emit: jest.Mock };
  let mockSettings: { getActivityIdleTimeoutMs: jest.Mock };
  let mockRegistry: { get: jest.Mock };
  let journal: ProjectChangeJournal;
  let mockPending: {
    hasPendingQuestion: jest.Mock;
    endMainTurn: jest.Mock;
  };

  async function createService(): Promise<TerminalActivityService> {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SessionRowStore,
        TerminalActivityService,
        { provide: DB_CONNECTION, useValue: db },
        { provide: EventEmitter2, useValue: mockEventEmitter },
        { provide: SettingsService, useValue: mockSettings },
        { provide: TerminalSessionRegistry, useValue: mockRegistry },
        { provide: PendingAskUserQuestionService, useValue: mockPending },
        { provide: ProjectChangeJournal, useValue: journal },
      ],
    }).compile();
    return module.get<TerminalActivityService>(TerminalActivityService);
  }

  beforeEach(async () => {
    db = new Database(':memory:');
    db.exec(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      activity_state TEXT,
      busy_since TEXT,
      last_activity_at TEXT,
      updated_at TEXT,
      provider_name_at_launch TEXT,
      agent_id TEXT
    );
    CREATE TABLE agents (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, track_id TEXT);
    INSERT INTO agents VALUES ('coder', 'project', 'track')`);
    journal = new ProjectChangeJournal();
    mockEventEmitter = { emit: jest.fn() };
    mockSettings = { getActivityIdleTimeoutMs: jest.fn().mockReturnValue(30000) };
    mockRegistry = { get: jest.fn() };
    mockPending = {
      hasPendingQuestion: jest.fn().mockReturnValue(false),
      endMainTurn: jest.fn(),
    };
    service = await createService();
  });

  afterEach(() => {
    service.onModuleDestroy();
    db.close();
    jest.restoreAllMocks();
    jest.clearAllMocks();
    jest.useRealTimers();
  });

  function addSession(
    id: string,
    provider: string | null = 'opencode',
    activityState: string | null = null,
    status = 'running',
  ): void {
    db.prepare(
      `INSERT INTO sessions (id, status, activity_state, provider_name_at_launch, agent_id)
       VALUES (?, ?, ?, ?, 'coder')`,
    ).run(id, status, activityState, provider);
  }

  function row(id: string): SessionRow {
    return db
      .prepare(
        `SELECT status, activity_state, busy_since, last_activity_at FROM sessions WHERE id = ?`,
      )
      .get(id) as SessionRow;
  }

  function transitions(id: string): string[] {
    return mockEventEmitter.emit.mock.calls
      .filter(
        ([name, payload]) =>
          name === 'session.activity.changed' &&
          (payload as { sessionId: string }).sessionId === id,
      )
      .map(([, payload]) => (payload as { state: string }).state);
  }

  /** Watch `id` and return a function that emits one meaningful output frame. */
  function watchOutput(id: string): (data?: string) => void {
    const stream = makeStream();
    mockRegistry.get.mockReturnValue(makeSession(id, stream));
    service.watchSession(id);
    return (data = 'hello') =>
      stream.emit('frame', { type: 'data', sessionId: id, payload: { data } });
  }

  function hook(id: string, kind: SessionTurnHookSignal['kind'], providerName = 'claude'): void {
    service.handleTurnHook({ sessionId: id, providerName, kind, firedAtMs: Date.now() });
  }

  function transcript(
    id: string,
    turn: SessionTranscriptTurnSignal['turn'],
    { grew = true, providerName = 'claude' }: { grew?: boolean; providerName?: string } = {},
  ): void {
    service.handleTranscriptTurn({ sessionId: id, providerName, turn, grew });
  }

  describe('watchSession', () => {
    it('replaces the listener when called twice for the same session', () => {
      const stream = makeStream();
      const offSpy = jest.spyOn(stream, 'off');
      const onSpy = jest.spyOn(stream, 'on');
      mockRegistry.get.mockReturnValue(makeSession('s1', stream));

      service.watchSession('s1');
      service.watchSession('s1');

      expect(offSpy).toHaveBeenCalledTimes(1);
      expect(onSpy).toHaveBeenCalledTimes(2);
    });

    describe('frame listener', () => {
      const sessionId = 'sess-42';
      let output: (data?: string) => void;

      beforeEach(() => {
        addSession(sessionId);
        output = watchOutput(sessionId);
      });

      it('signals activity for real text in a data frame', () => {
        output('hello world');
        expect(row(sessionId)).toMatchObject({ activity_state: 'busy' });
        expect(row(sessionId).last_activity_at).not.toBeNull();
      });

      it.each([['ANSI-only', '\x1B[31m\x1B[0m']])(
        'does not signal for %s data frames',
        (_label, data) => {
          output(data);
          expect(row(sessionId).last_activity_at).toBeNull();
        },
      );

      it('does not treat a split ANSI sequence as visible output', () => {
        output('\x1b[');
        output('31');
        output('m');
        expect(row(sessionId).last_activity_at).toBeNull();
      });

      it('ignores non-data frame types', () => {
        const stream = mockRegistry.get.mock.results[0].value.stream as TerminalFrameStream;
        stream.emit('frame', { type: 'seed_ansi', sessionId, payload: { data: 'hello' } });
        expect(row(sessionId).last_activity_at).toBeNull();
      });

      it('suppresses frames emitted before suppressUntil and allows them afterwards', () => {
        jest.useFakeTimers();
        service.updateSuppression(sessionId, Date.now() + 1000);
        output();
        expect(row(sessionId).last_activity_at).toBeNull();

        jest.advanceTimersByTime(1001);
        output();
        expect(row(sessionId).activity_state).toBe('busy');
      });
    });
  });

  describe('output-driven providers', () => {
    it('emits busy once, then idle after the idle timeout', () => {
      jest.useFakeTimers();
      addSession('s1');
      const output = watchOutput('s1');

      output();
      output();
      expect(transitions('s1')).toEqual(['busy']);
      expect(row('s1').busy_since).not.toBeNull();

      jest.advanceTimersByTime(29_999);
      expect(transitions('s1')).toEqual(['busy']);
      jest.advanceTimersByTime(1);
      expect(transitions('s1')).toEqual(['busy', 'idle']);
      expect(row('s1').activity_state).toBe('idle');
    });

    it('does not signal when the session is not running', () => {
      addSession('s1', 'opencode', null, 'stopped');
      watchOutput('s1')();
      expect(row('s1').last_activity_at).toBeNull();
      expect(transitions('s1')).toEqual([]);
    });

    it('treats a Claude session without any turn evidence like an output provider', () => {
      jest.useFakeTimers();
      addSession('s1', 'claude');
      watchOutput('s1')();
      jest.advanceTimersByTime(30_000);
      expect(transitions('s1')).toEqual(['busy', 'idle']);
    });

    it('clearSession cancels a pending idle transition', () => {
      jest.useFakeTimers();
      addSession('s1');
      watchOutput('s1')();
      service.clearSession('s1');
      jest.advanceTimersByTime(60_000);
      expect(transitions('s1')).toEqual(['busy']);
    });
  });

  describe('Claude turns', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      addSession('c1', 'claude');
    });

    it('is busy from prompt submit to Stop and stamps the turn end', () => {
      hook('c1', 'prompt-submitted');
      expect(transitions('c1')).toEqual(['busy']);
      const busySince = row('c1').busy_since;

      jest.advanceTimersByTime(95_000);
      hook('c1', 'stopped');

      expect(transitions('c1')).toEqual(['busy', 'idle']);
      expect(row('c1').last_activity_at).toBe(
        new Date(Date.parse(busySince!) + 95_000).toISOString(),
      );
    });

    it('ends the turn on a transcript interrupt', () => {
      hook('c1', 'prompt-submitted');
      jest.advanceTimersByTime(5_000);
      transcript('c1', { open: false, atMs: Date.now() });
      expect(transitions('c1')).toEqual(['busy', 'idle']);
    });

    it('stays busy through a quiet tool run and keeps agent time continuous', () => {
      hook('c1', 'prompt-submitted');
      const stamps: string[] = [];
      for (let second = 0; second < 300; second += 5) {
        jest.advanceTimersByTime(5_000);
        stamps.push(row('c1').last_activity_at!);
      }

      expect(transitions('c1')).toEqual(['busy']);
      // No gap between activity stamps reaches the idle timeout.
      const times = [row('c1').busy_since!, ...stamps].map((stamp) => Date.parse(stamp));
      const gaps = times.slice(1).map((time, index) => time - times[index]);
      expect(Math.max(...gaps)).toBeLessThan(30_000);
    });

    it('ignores output after the turn and typing while idle', () => {
      const output = watchOutput('c1');
      hook('c1', 'prompt-submitted');
      hook('c1', 'stopped');

      output('repaint after the turn');
      output('typing in the input box');
      jest.advanceTimersByTime(60_000);

      expect(transitions('c1')).toEqual(['busy', 'idle']);
      expect(row('c1').activity_state).toBe('idle');
    });

    it('does not let the previous turn end cancel a new prompt', () => {
      hook('c1', 'prompt-submitted');
      jest.advanceTimersByTime(10_000);
      const previousEnd = Date.now();
      hook('c1', 'stopped');
      jest.advanceTimersByTime(1_000);
      hook('c1', 'prompt-submitted');

      // The watcher reports the previous turn's end_turn after the new prompt.
      transcript('c1', { open: false, atMs: previousEnd });

      expect(transitions('c1')).toEqual(['busy', 'idle', 'busy']);
      expect(row('c1').activity_state).toBe('busy');
    });

    // A controlled clock distinguishes first observation from the latest Stop across lifetimes.
    it('forgets finished shells and resets observations on service restart or session cleanup', async () => {
      const stop = (id?: string) =>
        service.handleTurnHook({
          sessionId: 'c1',
          providerName: 'claude',
          kind: 'stopped',
          firedAtMs: Date.now(),
          backgroundTasks: id ? [{ id, type: 'shell' }] : [],
        });
      const now = () => new Date().toISOString();
      stop('one');
      expect(service.getBackground('c1')).toEqual({
        subagents: 0,
        shells: 1,
        other: 0,
        oldestSince: now(),
        observedAt: now(),
      });
      jest.advanceTimersByTime(100);
      stop();
      expect(service.getBackground('c1')?.oldestSince).toBeNull();
      jest.advanceTimersByTime(100);
      stop('two');
      expect(service.getBackground('c1')?.oldestSince).toBe(now());
      service.onModuleDestroy();
      service = await createService();
      service.onApplicationBootstrap();
      expect(service.getBackground('c1')).toBeUndefined();
      jest.advanceTimersByTime(100);
      stop('two');
      expect(service.getBackground('c1')?.oldestSince).toBe(now());
      service.clearSession('c1');
      expect(service.getBackground('c1')).toBeUndefined();
      jest.advanceTimersByTime(100);
      stop('two');
      expect(service.getBackground('c1')?.oldestSince).toBe(now());
    });

    it('drops the old observation on a transcript-only open even when its Stop is lost', () => {
      service.handleTurnHook({
        sessionId: 'c1',
        providerName: 'claude',
        kind: 'stopped',
        firedAtMs: Date.now(),
        backgroundTasks: [{ id: 'one', type: 'subagent' }],
      });
      expect(service.getBackground('c1')?.subagents).toBe(1);
      jest.advanceTimersByTime(100);
      transcript('c1', { open: true, atMs: Date.now() });
      expect(service.getBackground('c1')).toBeUndefined();
      transcript('c1', { open: false, atMs: Date.now() });
      expect(service.getBackground('c1')).toBeUndefined();
      expect(transitions('c1')).toEqual(['busy', 'idle']);
    });

    it('ignores a Stop that fired before the latest prompt', () => {
      const staleStop = Date.now();
      jest.advanceTimersByTime(1_000);
      hook('c1', 'prompt-submitted');
      service.handleTurnHook({
        sessionId: 'c1',
        providerName: 'claude',
        kind: 'stopped',
        firedAtMs: staleStop,
        backgroundTasks: [{ id: 'stale', type: 'shell' }],
      });
      expect(service.getBackground('c1')).toBeUndefined();
      expect(row('c1').activity_state).toBe('busy');
    });

    it('ignores a prompt hook that arrives after a later Stop', () => {
      const firedAtMs = Date.now();
      jest.advanceTimersByTime(1_000);
      hook('c1', 'stopped');
      service.handleTurnHook({
        sessionId: 'c1',
        providerName: 'claude',
        kind: 'prompt-submitted',
        firedAtMs,
      });
      expect(transitions('c1')).toEqual([]);
    });

    it('keeps idle when an append after end_turn carries no turn evidence', () => {
      hook('c1', 'prompt-submitted');
      transcript('c1', { open: false, atMs: Date.now() });
      // A tool_result-only or metadata-only append leaves the parsed turn ended.
      transcript('c1', { open: false, atMs: Date.now() - 1 });
      transcript('c1', null);
      expect(transitions('c1')).toEqual(['busy', 'idle']);
    });

    it('opens a turn from the transcript when no prompt hook arrived', () => {
      transcript('c1', { open: true, atMs: Date.now() });
      expect(transitions('c1')).toEqual(['busy']);
    });

    describe('when the Stop is lost', () => {
      it('goes idle after the turn fallback without output or transcript growth', () => {
        hook('c1', 'prompt-submitted');
        jest.advanceTimersByTime(TURN_FALLBACK_IDLE_MS - 1);
        expect(row('c1').activity_state).toBe('busy');
        jest.advanceTimersByTime(1);
        expect(transitions('c1')).toEqual(['busy', 'idle']);
      });

      it('restarts the fallback window on output and transcript growth', () => {
        const output = watchOutput('c1');
        hook('c1', 'prompt-submitted');
        jest.advanceTimersByTime(TURN_FALLBACK_IDLE_MS - 1_000);
        output();
        jest.advanceTimersByTime(TURN_FALLBACK_IDLE_MS - 1_000);
        transcript('c1', { open: true, atMs: Date.now() });
        jest.advanceTimersByTime(TURN_FALLBACK_IDLE_MS - 1_000);
        expect(transitions('c1')).toEqual(['busy']);

        jest.advanceTimersByTime(1_000);
        expect(transitions('c1')).toEqual(['busy', 'idle']);
      });

      it('never fires while an AskUserQuestion is pending', () => {
        hook('c1', 'prompt-submitted');
        mockPending.hasPendingQuestion.mockReturnValue(true);

        jest.advanceTimersByTime(TURN_FALLBACK_IDLE_MS * 3);
        expect(transitions('c1')).toEqual(['busy']);
        expect(mockPending.hasPendingQuestion).toHaveBeenCalledWith('c1');

        mockPending.hasPendingQuestion.mockReturnValue(false);
        jest.advanceTimersByTime(TURN_FALLBACK_IDLE_MS);
        expect(transitions('c1')).toEqual(['busy', 'idle']);
      });
    });

    it('holds a deferred-delivery window shut while a question is pending, then opens on Stop', () => {
      // Deferred `on_idle` delivery waits for an idle transition; none may happen mid-question.
      const output = watchOutput('c1');
      hook('c1', 'prompt-submitted');
      mockPending.hasPendingQuestion.mockReturnValue(true);
      output('Which option?');
      jest.advanceTimersByTime(TURN_FALLBACK_IDLE_MS * 2);
      expect(transitions('c1')).toEqual(['busy']);

      mockPending.hasPendingQuestion.mockReturnValue(false);
      hook('c1', 'stopped');
      expect(transitions('c1')).toEqual(['busy', 'idle']);
    });

    describe('with the real pending-question store', () => {
      const SESSION = 'c1';
      let store: PendingAskUserQuestionService;
      let clock: number;

      /** Records a question the way the AskUserQuestion PreToolUse hook does. */
      const ask = (toolUseId = 'tu-1', agoMs = 0) =>
        store.set({
          projectId: 'p1',
          agentId: 'a1',
          sessionId: SESSION,
          claudeSessionId: 'cs1',
          toolUseId,
          questions: [],
          firedAtMs: Date.now() - agoMs,
          now: clock,
        });

      beforeEach(async () => {
        const scope = { agentId: 'coder', projectId: 'project', trackId: 'track' };
        store = new PendingAskUserQuestionService({
          getSessionProjectScope: (sessionId) => ({ ...scope, sessionId }),
        } as SessionRowStore);
        service.onModuleDestroy();
        mockPending = store as unknown as typeof mockPending;
        service = await createService();
        clock = Date.now();
      });

      it('keeps the open turn busy through a 45-minute wait, past the fallback', () => {
        const output = watchOutput(SESSION);
        hook(SESSION, 'prompt-submitted');
        ask();
        output('Which option?');

        jest.advanceTimersByTime(45 * 60 * 1000);

        expect(transitions(SESSION)).toEqual(['busy']);
        expect(store.hasPendingQuestion(SESSION)).toBe(true);
        // The mobile poll hides the entry once it is older than its TTL.
        expect(store.getBySession(SESSION, clock + 45 * 60 * 1000)).toEqual([]);
      });

      it('ends the turn at the next fallback after the answer clears the entry', () => {
        hook(SESSION, 'prompt-submitted');
        ask();
        jest.advanceTimersByTime(45 * 60 * 1000);
        expect(transitions(SESSION)).toEqual(['busy']);

        store.clearByToolUseId(SESSION, 'tu-1', 'answered');
        jest.advanceTimersByTime(TURN_FALLBACK_IDLE_MS);

        expect(transitions(SESSION)).toEqual(['busy', 'idle']);
      });

      it('clears an entry whose PostToolUse never arrived when the turn ends', () => {
        hook(SESSION, 'prompt-submitted');
        ask();
        jest.advanceTimersByTime(45 * 60 * 1000);

        hook(SESSION, 'stopped');

        expect(transitions(SESSION)).toEqual(['busy', 'idle']);
        expect(store.hasPendingQuestion(SESSION)).toBe(false);

        // The next turn (a prompt later than the Stop) gets the fallback again.
        jest.advanceTimersByTime(1_000);
        hook(SESSION, 'prompt-submitted');
        jest.advanceTimersByTime(TURN_FALLBACK_IDLE_MS);
        expect(transitions(SESSION)).toEqual(['busy', 'idle', 'busy', 'idle']);
      });

      it('clears the entry when the transcript shows the turn ended', () => {
        hook(SESSION, 'prompt-submitted');
        ask();
        jest.advanceTimersByTime(1_000);
        transcript(SESSION, { open: false, atMs: Date.now() });

        expect(store.hasPendingQuestion(SESSION)).toBe(false);
        expect(transitions(SESSION)).toEqual(['busy', 'idle']);
      });

      const askPermission = (subagentId: string | null, tool = 'Bash') => {
        const { requestId } = store.requestPermission({
          sessionId: SESSION,
          subagent: subagentId === null ? null : { id: subagentId, type: 'Explore' },
          tool,
          firedAtMs: Date.now(),
        })!;
        store.openPermission(SESSION, requestId);
        return requestId;
      };
      const openIds = () => store.getOpenEntries(SESSION).map(({ requestId }) => requestId);
      const turnEnds: Array<[string, (atMs: number) => void]> = [
        [
          'the hook',
          (firedAtMs) =>
            service.handleTurnHook({
              sessionId: SESSION,
              providerName: 'claude',
              kind: 'stopped',
              firedAtMs,
            }),
        ],
        ['the transcript', (atMs) => transcript(SESSION, { open: false, atMs })],
      ];

      it.each(turnEnds)(
        'ends the prompts of the main agent only, at the turn end of %s',
        (_name, end) => {
          hook(SESSION, 'prompt-submitted');
          const sub = askPermission('sub');
          ask();
          jest.advanceTimersByTime(1_000);
          askPermission(null);
          expect(openIds()).toHaveLength(3);
          jest.advanceTimersByTime(1_000);
          end(Date.now());
          expect(openIds()).toEqual([sub]);
        },
      );

      // The turn ended at 400 ms, and the user sent the next prompt at 550 ms.
      describe.each(turnEnds)('a late turn end of %s', (_name, end) => {
        it.each([400, 650, 1500])(
          'leaves only the request of the next turn: at %i ms',
          (arrival) => {
            const start = Date.now();
            const at = (ms: number, run: () => unknown) => {
              jest.advanceTimersByTime(start + ms - Date.now());
              run();
            };
            const steps: Array<[number, () => unknown]> = [
              [0, () => askPermission(null, 'Bash')],
              [550, () => hook(SESSION, 'prompt-submitted')],
              [1400, () => askPermission(null, 'Read')],
              [arrival, () => end(start + 400)],
            ];
            hook(SESSION, 'prompt-submitted');
            for (const [ms, run] of steps.sort(([a], [b]) => a - b)) at(ms, run);
            // A request that DevChain had counted for the old prompt is a candidate again.
            for (const { requestId } of store.listPermissionRequests(SESSION))
              store.openPermission(SESSION, requestId);
            expect(store.getOpenPermissions(SESSION)).toMatchObject([
              { tool: 'Read', requests: 1, createdAt: start + 1400 },
            ]);
          },
        );
      });

      it.each(turnEnds)('keeps a question when an older end of %s comes again', (_name, end) => {
        hook(SESSION, 'prompt-submitted');
        jest.advanceTimersByTime(500);
        const stoppedAt = Date.now();
        hook(SESSION, 'stopped');
        jest.advanceTimersByTime(300);
        ask();
        const ids = openIds();
        jest.advanceTimersByTime(250);
        end(stoppedAt);
        expect(ids).toHaveLength(1);
        expect(openIds()).toEqual(ids);
      });

      it.each(turnEnds)(
        'refuses the hook of a question from before the end of %s',
        (_name, end) => {
          hook(SESSION, 'prompt-submitted');
          jest.advanceTimersByTime(500);
          end(Date.now());
          jest.advanceTimersByTime(100);
          expect(ask('late', 200)).toBeUndefined();
          expect(openIds()).toEqual([]);
        },
      );

      it.each([
        ['closes an older question', 0, 0],
        ['keeps a newer question', 2_000, 1],
      ])('%s with a transcript end that it reads 15 s late', (_name, askedAfter, left) => {
        const start = Date.now();
        jest.advanceTimersByTime(askedAfter);
        ask();
        jest.advanceTimersByTime(16_000 - askedAfter);
        transcript(SESSION, { open: false, atMs: start + 1_000 });
        expect(openIds()).toHaveLength(left);
      });

      it('closes nothing with a transcript end without a time, and still becomes idle', () => {
        hook(SESSION, 'prompt-submitted');
        ask();
        const ids = openIds();
        jest.advanceTimersByTime(1_000);
        transcript(SESSION, { open: false, atMs: null });
        expect(openIds()).toEqual(ids);
        expect(transitions(SESSION)).toEqual(['busy', 'idle']);
      });

      it.each(turnEnds)('gives the store the time of the evidence of %s', (_name, end) => {
        const stoppedAt = Date.now();
        jest.advanceTimersByTime(1_000);
        const newer = askPermission(null);
        jest.advanceTimersByTime(1_000);
        end(stoppedAt);
        expect(openIds()).toEqual([newer]);
      });

      it('ends no permission prompt with the fallback', () => {
        hook(SESSION, 'prompt-submitted');
        const ids = [askPermission(null), askPermission('sub')];
        jest.advanceTimersByTime(TURN_FALLBACK_IDLE_MS);
        expect(transitions(SESSION)).toEqual(['busy', 'idle']);
        expect(openIds()).toEqual(ids);
      });

      it('keeps the question when an earlier turn end arrives late', () => {
        hook(SESSION, 'prompt-submitted');
        ask();
        transcript(SESSION, { open: false, atMs: Date.now() - 60_000 });

        expect(store.hasPendingQuestion(SESSION)).toBe(true);
        expect(transitions(SESSION)).toEqual(['busy']);
      });
    });
  });

  describe('Codex turns', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      addSession('x1', 'codex');
    });

    const codex = (open: boolean, grew = true) =>
      transcript('x1', { open, atMs: null }, { grew, providerName: 'codex' });

    it('goes idle on a completion-only transcript event', () => {
      codex(true);
      codex(false);
      expect(transitions('x1')).toEqual(['busy', 'idle']);
    });

    it('keeps a quiet known-open turn busy past the output timeout', () => {
      const output = watchOutput('x1');
      output();
      codex(true);
      jest.advanceTimersByTime(5 * 60_000);
      expect(transitions('x1')).toEqual(['busy']);
    });

    it('uses the output timeout when no open turn is known', () => {
      const output = watchOutput('x1');
      codex(false, false);
      output();
      jest.advanceTimersByTime(30_000);
      expect(transitions('x1')).toEqual(['busy', 'idle']);
    });
  });

  describe('Copilot turns', () => {
    it('goes idle on Stop and busy again for the next turn', () => {
      jest.useFakeTimers();
      addSession('p1', 'copilot');
      const output = watchOutput('p1');

      output('working');
      hook('p1', 'stopped', 'copilot');
      output('final repaint');
      expect(transitions('p1')).toEqual(['busy', 'idle']);

      jest.advanceTimersByTime(POST_STOP_OUTPUT_GRACE_MS);
      output('second turn');
      expect(transitions('p1')).toEqual(['busy', 'idle', 'busy']);
    });
  });

  describe('project changes', () => {
    const edges = () => {
      const { generation } = journal.readAfter('project', null, 0);
      return journal
        .readAfter('project', generation, 0)
        .entries.map(({ seq: _seq, at: _at, ...entry }) => entry);
    };
    const edge = (code: string, sessionId = 's1', extra: object = {}) => ({
      kind: 'activity',
      code,
      ref: 'coder',
      trackId: 'track',
      related: { sessionId },
      ...extra,
    });

    beforeEach(() => jest.useFakeTimers());

    it('records the two edges around 1,000 busy observations and none of them', () => {
      addSession('s1', 'opencode', 'busy');
      const scope = jest.spyOn(SessionRowStore.prototype, 'getSessionProjectScope');
      const output = watchOutput('s1');
      for (let i = 0; i < 1_000; i++) output(`line ${i}`);
      expect(edges()).toEqual([]);
      expect(scope).not.toHaveBeenCalled();

      jest.advanceTimersByTime(30_000);
      output();
      expect(edges()).toEqual([edge('idle'), edge('busy')]);
      expect(scope).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['the fallback', { details: { fallback: true } }],
      ['a turn hook', {}],
      ['the transcript', {}],
    ])('records an idle that %s caused', (cause, extra) => {
      addSession('s1', 'claude');
      hook('s1', 'prompt-submitted');
      if (cause === 'the fallback') jest.advanceTimersByTime(TURN_FALLBACK_IDLE_MS);
      if (cause === 'a turn hook') hook('s1', 'stopped');
      if (cause === 'the transcript') transcript('s1', { open: false, atMs: Date.now() + 1 });
      expect(edges()).toEqual([edge('busy'), edge('idle', 's1', extra)]);
    });

    it('records nothing when a session that is not busy ends a turn', () => {
      addSession('s1', 'claude', 'idle');
      hook('s1', 'stopped');
      expect(edges()).toEqual([]);
    });

    it('records the edges of a session whose cached scope was dropped', () => {
      const sessions = Array.from({ length: MAX_CACHED_SCOPES + 1 }, (_, i) => `s${i}`);
      for (const id of sessions) {
        addSession(id, 'claude');
        hook(id, 'prompt-submitted');
      }
      jest.advanceTimersByTime(1);
      hook('s0', 'stopped');
      expect(edges().at(-1)).toEqual(edge('idle', 's0'));
    });
  });

  describe('restart', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    it('gives a stored busy of an output provider the idle timeout', () => {
      addSession('s1', 'opencode', 'busy');
      service.onApplicationBootstrap();
      jest.advanceTimersByTime(30_000);
      expect(transitions('s1')).toEqual(['idle']);
    });

    // The end of a stream clears the timers, but the row stays busy.
    it.each([
      ['opencode', 30_000],
      ['claude', TURN_FALLBACK_IDLE_MS],
    ])('gives a stored busy of %s a deadline when its stream starts again', (provider, wait) => {
      addSession('s1', provider);
      watchOutput('s1')();
      service.clearSession('s1');
      watchOutput('s1');

      jest.advanceTimersByTime(wait - 1);
      expect(transitions('s1')).toEqual(['busy']);
      jest.advanceTimersByTime(1);
      expect(transitions('s1')).toEqual(['busy', 'idle']);
      expect(row('s1').activity_state).toBe('idle');
    });

    it('keeps the deadline of a held session when its stream is watched again', () => {
      addSession('s1');
      watchOutput('s1')();
      jest.advanceTimersByTime(20_000);
      watchOutput('s1');
      jest.advanceTimersByTime(10_000);
      expect(transitions('s1')).toEqual(['busy', 'idle']);
    });

    it.each([
      ['an ended transcript', { open: false, atMs: 1 }, 'idle'],
      ['an ongoing transcript', { open: true, atMs: 1 }, 'busy'],
    ])('reconciles a stored Claude busy with %s', (_label, turn, expected) => {
      addSession('c1', 'claude', 'busy');
      service.onApplicationBootstrap();
      transcript('c1', turn, { grew: false });

      jest.advanceTimersByTime(60_000);
      expect(row('c1').activity_state).toBe(expected);
    });

    it('turns a stored idle Claude session busy when its transcript shows a new prompt', () => {
      addSession('c1', 'claude', 'idle');
      service.onApplicationBootstrap();
      transcript('c1', { open: true, atMs: 1 }, { grew: false });
      expect(transitions('c1')).toEqual(['busy']);
    });

    it('goes idle within the fallback when the Stop was lost mid-turn', () => {
      addSession('c1', 'claude', 'busy');
      service.onApplicationBootstrap();
      transcript('c1', { open: true, atMs: 1 }, { grew: false });

      jest.advanceTimersByTime(TURN_FALLBACK_IDLE_MS);
      expect(transitions('c1')).toEqual(['idle']);
    });
  });

  describe('idle timeout refresh', () => {
    it('picks up a replica-written setting on the remote sync wake-up', () => {
      mockSettings.getActivityIdleTimeoutMs.mockReturnValue(45000);

      service.handleRemoteProjectSynced();

      expect(service.idleTimeoutMs).toBe(45000);
    });

    it('applies a refreshed timeout to newly scheduled idle transitions', () => {
      jest.useFakeTimers();
      mockSettings.getActivityIdleTimeoutMs.mockReturnValue(45000);
      service.handleRemoteProjectSynced();
      addSession('s1');

      watchOutput('s1')();

      jest.advanceTimersByTime(44999);
      expect(transitions('s1')).toEqual(['busy']);
      jest.advanceTimersByTime(1);
      expect(transitions('s1')).toEqual(['busy', 'idle']);
    });

    it('re-arms each open turn heartbeat once at the new interval', () => {
      jest.useFakeTimers();
      addSession('c1', 'claude');
      addSession('c2', 'claude');
      hook('c1', 'prompt-submitted');
      hook('c2', 'prompt-submitted');
      const setIntervalBefore = global.setInterval;
      let armed = 0;
      jest.spyOn(global, 'setInterval').mockImplementation(((
        handler: () => void,
        intervalMs?: number,
      ) => {
        armed += 1;
        // A refresh that keeps re-arming never returns: fail instead of hanging the run.
        if (armed > 2) throw new Error('a heartbeat was re-armed more than once');
        return setIntervalBefore(handler, intervalMs);
      }) as unknown as typeof setInterval);

      mockSettings.getActivityIdleTimeoutMs.mockReturnValue(60000);
      service.handleRemoteProjectSynced();

      expect(armed).toBe(2);
      jest.advanceTimersByTime(20_000);
      const now = new Date().toISOString();
      expect(row('c1').last_activity_at).toBe(now);
      expect(row('c2').last_activity_at).toBe(now);
    });

    describe('with an idle transition already pending', () => {
      const idleCount = () => transitions('s1').filter((state) => state === 'idle').length;

      beforeEach(() => {
        jest.useFakeTimers();
        addSession('s1');
        watchOutput('s1')();
        jest.advanceTimersByTime(1000);
      });

      it.each([
        { timeout: 45000, before: 29000, remaining: 15000 },
        { timeout: 10000, before: 8999, remaining: 1 },
      ])('reschedules pending idle deadline to $timeout', ({ timeout, before, remaining }) => {
        mockSettings.getActivityIdleTimeoutMs.mockReturnValue(timeout);
        service.handleRemoteProjectSynced();
        jest.advanceTimersByTime(before);
        expect(idleCount()).toBe(0);
        jest.advanceTimersByTime(remaining);
        expect(idleCount()).toBe(1);
      });

      it('does not re-arm a transition that already fired', () => {
        jest.advanceTimersByTime(29000);
        expect(idleCount()).toBe(1);

        mockSettings.getActivityIdleTimeoutMs.mockReturnValue(45000);
        service.handleRemoteProjectSynced();
        jest.advanceTimersByTime(60000);
        expect(idleCount()).toBe(1);
      });
    });
  });
});
