import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, type TestingModule } from '@nestjs/testing';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { EpicTimeStoreModule } from '../../epic-time/epic-time-store.module';
import { AgentTimeAccountingService } from '../../epic-time/services/agent-time-accounting.service';
import { EpicTimeStore } from '../../epic-time/services/epic-time.store';
import { EventsCoreModule } from '../../events/events-core.module';
import { EventsService } from '../../events/services/events.service';
import {
  SESSION_TURN_HOOK_SIGNAL,
  type SessionTurnHookSignal,
} from '../../events/signals/session-turn-signals';
import { ManagedProjectionLock } from '../../external-integrations/subscribers/managed-projection-lock';
import { ProjectReplicaApplier } from '../../remotes/replica/project-replica.applier';
import { ProjectReplicaBuilder } from '../../remotes/replica/project-replica.builder';
import { SettingsService } from '../../settings/services/settings.service';
import { aggregatePresence } from '../../sessions/services/agent-presence-aggregator';
import { SessionsService } from '../../sessions/services/sessions.service';
import { SessionsModule } from '../../sessions/sessions.module';
import { DB_CONNECTION } from '../../storage/db/db.provider';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import { StorageModule } from '../../storage/storage.module';
import { TerminalModule } from '../terminal.module';
import { FakeProcessExecutor } from './process-executor/fake-process-executor';
import { ProcessExecutor } from './process-executor/process-executor.port';
import { TerminalActivityService } from './terminal-activity.service';
import { TerminalSessionRegistry } from './terminal-session/terminal-session-registry';
import {
  ensureProvider,
  replicaSeeder,
  stamps,
  T,
} from '../../remotes/replica/__fixtures__/replica-seed';

// Nest composition exercises the real settings save and both catalog subscriptions
// without requiring a PTY or a running provider.
describe('Live activity idle timeout', () => {
  it('updates pending terminal activity and presence deadlines after a committed settings save', async () => {
    const { sqlite, db } = createTestDatabase();
    const module = await Test.createTestingModule({ imports: [TerminalModule] })
      .overrideProvider(DB_CONNECTION)
      .useValue(db)
      .overrideProvider(ProcessExecutor)
      .useValue(new FakeProcessExecutor())
      .compile();
    const registry = module.get(TerminalSessionRegistry);

    try {
      await module.init();
      const { insert, seedProject, seedProfile, seedAgent } = replicaSeeder(sqlite);
      seedProject('A');
      const providerId = ensureProvider(sqlite, 'provider-1', 'opencode', null);
      seedProfile('profile-1', 'A', providerId);
      seedAgent('agent-1', 'A', 'profile-1');
      insert('sessions', {
        id: 'session-1',
        agent_id: 'agent-1',
        status: 'running',
        started_at: T,
        provider_name_at_launch: 'opencode',
        ...stamps,
      });

      jest.useFakeTimers();
      const settings = module.get(SettingsService);
      expect(settings.getActivityIdleTimeoutMs()).toBe(30_000);
      const activity = module.get(TerminalActivityService);
      const session = registry.create('session-1', 'tmux-session-1');
      activity.watchSession(session.sessionId);
      const presence = () =>
        aggregatePresence(registry, [{ sessionId: session.sessionId, agentId: 'agent-1' }]).get(
          'agent-1',
        )?.activityState;
      const storedState = () =>
        sqlite
          .prepare('SELECT activity_state FROM sessions WHERE id = ?')
          .pluck()
          .get(session.sessionId);
      const commits: Array<{ inTransaction: boolean; idleTimeoutMs: number }> = [];
      module.get(EventEmitter2).on('settings.activity.changed', () => {
        commits.push({
          inTransaction: sqlite.inTransaction,
          idleTimeoutMs: settings.getActivityIdleTimeoutMs(),
        });
      });

      session.pushFrame('Working on the task');
      expect(presence()).toBe('busy');
      expect(storedState()).toBe('busy');
      await jest.advanceTimersByTimeAsync(400);

      await settings.updateSettings({ activity: { idleTimeoutMs: 1_000 } });
      await settings.updateSettings({ activity: { idleTimeoutMs: 1_000 } });
      expect(commits).toEqual([{ inTransaction: false, idleTimeoutMs: 1_000 }]);

      await jest.advanceTimersByTimeAsync(599);
      expect(session.getActivityState().busySince).not.toBeNull();
      expect(storedState()).toBe('busy');
      await jest.advanceTimersByTimeAsync(1);
      expect(session.getActivityState().idleSince).toBe(Date.now());
      expect(presence()).toBe('idle');
      expect(storedState()).toBe('idle');
    } finally {
      registry.dispose('session-1');
      jest.useRealTimers();
      await module.close();
      sqlite.close();
    }
  });
});

// The real terminal hints and accounting timers must converge on the same migrated rows.
describe('Agent time across idle timeout changes', () => {
  let sqlite: ReturnType<typeof createTestDatabase>['sqlite'];
  let module: TestingModule;
  const start = Date.parse(T);
  const iso = (offset: number) => new Date(start + offset).toISOString();

  async function setup({ timeout = 30_000, provider = 'claude', team = false } = {}) {
    const database = createTestDatabase();
    sqlite = database.sqlite;
    jest.useFakeTimers({ now: start });
    await new SettingsService(database.db, new EventEmitter2()).updateSettings({
      activity: { idleTimeoutMs: timeout },
    });
    module = await Test.createTestingModule({
      imports: [SessionsModule, StorageModule, EpicTimeStoreModule, EventsCoreModule],
      providers: [AgentTimeAccountingService],
    })
      .overrideProvider(DB_CONNECTION)
      .useValue(database.db)
      .overrideProvider(ProcessExecutor)
      .useValue(new FakeProcessExecutor())
      .compile();
    await module.init();

    const { insert, seedProject, seedProfile, seedAgent, seedEpic } = replicaSeeder(sqlite);
    seedProject('time-project');
    const providerId = ensureProvider(sqlite, 'time-provider', provider, null);
    seedProfile('time-profile', 'time-project', providerId);
    seedAgent('time-agent', 'time-project', 'time-profile');
    if (team) {
      seedAgent('time-lead', 'time-project', 'time-profile');
      insert('teams', {
        id: 'time-team',
        project_id: 'time-project',
        name: 'Research',
        team_lead_agent_id: 'time-lead',
        ...stamps,
      });
      insert('team_members', { team_id: 'time-team', agent_id: 'time-agent', created_at: T });
    } else {
      seedEpic('time-epic', 'time-project');
    }
    insert('sessions', {
      id: 'time-session',
      agent_id: 'time-agent',
      epic_id: team ? null : 'time-epic',
      status: 'running',
      started_at: T,
      provider_name_at_launch: provider,
      ...stamps,
    });
    const session = module.get(TerminalSessionRegistry).create('time-session', 'time-pane');
    module.get(TerminalActivityService).watchSession(session.sessionId);
    await advanceTo(100);
    return session;
  }

  afterEach(async () => {
    try {
      module?.get(TerminalSessionRegistry).dispose('time-session');
      await module?.close();
    } finally {
      sqlite?.close();
      jest.useRealTimers();
    }
  });

  function advanceTo(offset: number): Promise<void> {
    return jest.advanceTimersByTimeAsync(start + offset - Date.now());
  }

  async function turn(kind: SessionTurnHookSignal['kind']): Promise<void> {
    module.get(EventEmitter2).emit(SESSION_TURN_HOOK_SIGNAL, {
      sessionId: 'time-session',
      providerName: 'claude',
      kind,
      firedAtMs: Date.now(),
    } satisfies SessionTurnHookSignal);
    await jest.advanceTimersByTimeAsync(0);
  }

  async function saveTimeout(idleTimeoutMs: number): Promise<void> {
    await module.get(SettingsService).updateSettings({ activity: { idleTimeoutMs } });
    await jest.advanceTimersByTimeAsync(0);
  }

  async function applyTimeout(idleTimeoutMs: number): Promise<void> {
    const source = createTestDatabase();
    try {
      replicaSeeder(source.sqlite).seedProject('another-project');
      await new SettingsService(source.db, new EventEmitter2()).updateSettings({
        activity: { idleTimeoutMs },
      });
      const replica = await new ProjectReplicaBuilder(new LocalStorageService(source.db)).build({
        projectIds: ['another-project'],
        scope: 'attach',
      });
      if (!replica.ok) throw new Error(JSON.stringify(replica.errors));
      await new ProjectReplicaApplier(
        module.get<LocalStorageService>(STORAGE_SERVICE),
        module.get(EventsService),
        new ManagedProjectionLock(),
      ).apply(replica.replica, { mode: 'full', remoteId: null, cursor: null });
      await jest.advanceTimersByTimeAsync(0);
    } finally {
      source.sqlite.close();
    }
  }

  function segments() {
    return sqlite
      .prepare<
        [],
        {
          duration_ms: number;
          last_activity_at: string;
          closed_at: string | null;
        }
      >(
        `SELECT duration_ms, last_activity_at, closed_at FROM epic_time_segments
       WHERE session_id_snapshot = 'time-session' ORDER BY started_at`,
      )
      .all();
  }

  function sweepStarts(): number[] {
    const store = module.get(EpicTimeStore);
    const starts: number[] = [];
    const selectSessions = store.listReconciliationSessionIds.bind(store);
    jest.spyOn(store, 'listReconciliationSessionIds').mockImplementation((...args) => {
      starts.push(Date.now() - start);
      return selectSessions(...args);
    });
    return starts;
  }

  function holdNextSweep(): () => void {
    const store = module.get(EpicTimeStore);
    const processBatches = store.processTeamBatches.bind(store);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    jest.spyOn(store, 'processTeamBatches').mockImplementationOnce(async (...args) => {
      const result = await processBatches(...args);
      await held;
      return result;
    });
    return release;
  }

  it.each([
    { source: 'settings save', timeout: 3_000, change: saveTimeout },
    { source: 'settings save', timeout: 1_000, change: saveTimeout },
    { source: 'replica apply', timeout: 3_000, change: applyTimeout },
  ])(
    'credits output that starts just after a $source to $timeout ms',
    async ({ timeout, change }) => {
      const session = await setup({ provider: 'opencode' });
      await advanceTo(1_000);
      await change(timeout);
      for (let offset = 1_100; offset <= 19_600; offset += 250) {
        await advanceTo(offset);
        session.pushFrame(`Output at ${offset}`);
      }
      await advanceTo(19_600 + timeout);

      expect(segments()).toEqual([
        { duration_ms: 18_500, last_activity_at: iso(19_600), closed_at: iso(19_600) },
      ]);
    },
  );

  it('credits a held turn that starts just after a save to 1,000 ms', async () => {
    await setup();
    await advanceTo(1_000);
    await saveTimeout(1_000);
    await advanceTo(1_100);
    await turn('prompt-submitted');
    await advanceTo(19_600);
    await turn('stopped');

    expect(segments()).toEqual([
      { duration_ms: 18_500, last_activity_at: iso(19_600), closed_at: iso(19_600) },
    ]);
  });

  it('keeps the existing sweep cadence during repeated replica syncs with the same timeout', async () => {
    await setup();
    const starts = sweepStarts();
    for (let at = 1_000; at <= 15_000; at += 1_000) {
      await advanceTo(at);
      await applyTimeout(30_000);
    }

    expect(starts).toEqual([5_000, 10_000, 15_000]);
  });

  it.each([
    {
      scenario: 'requested time when the running sweep finishes early',
      finishesAt: 5_200,
      next: 5_500,
    },
    {
      scenario: 'end of the running sweep when the requested time has passed',
      finishesAt: 5_700,
      next: 5_700,
    },
  ])(
    'starts the next sweep at the $scenario, then keeps one timer chain',
    async ({ finishesAt, next }) => {
      await setup();
      const starts = sweepStarts();
      const finish = holdNextSweep();
      try {
        await advanceTo(5_000);
        expect(starts).toEqual([5_000]);
        await saveTimeout(1_000);
        await advanceTo(5_100);
        await applyTimeout(1_000);
        await advanceTo(finishesAt);
        expect(starts).toEqual([5_000]);

        finish();
        if (finishesAt < next) {
          await advanceTo(next - 1);
          expect(starts).toEqual([5_000]);
        }
        await advanceTo(next);
        expect(starts).toEqual([5_000, next]);

        await advanceTo(next + 1_500);
        expect(starts).toEqual([5_000, next, next + 500, next + 1_000, next + 1_500]);
      } finally {
        finish();
      }
    },
  );

  it('cancels the pending sweep when accounting is destroyed after a timeout change', async () => {
    await setup();
    const starts = sweepStarts();
    await advanceTo(1_000);
    await saveTimeout(1_000);

    const timers = jest.getTimerCount();
    module.get(AgentTimeAccountingService).onModuleDestroy();
    expect(jest.getTimerCount()).toBe(timers - 1);
    await advanceTo(7_000);
    expect(starts).toEqual([]);
  });

  it('leaves no scheduled sweep when accounting is destroyed during a sweep with a new deadline', async () => {
    await setup();
    const starts = sweepStarts();
    const finish = holdNextSweep();
    try {
      await advanceTo(5_000);
      expect(starts).toEqual([5_000]);
      await saveTimeout(1_000);

      module.get(AgentTimeAccountingService).onModuleDestroy();
      const timers = jest.getTimerCount();
      finish();
      await advanceTo(5_000);
      expect(jest.getTimerCount()).toBe(timers);
      await advanceTo(7_000);
      expect(starts).toEqual([5_000]);
    } finally {
      finish();
    }
  });

  it.each([
    { source: 'settings save', before: 30_000, after: 3_000, change: saveTimeout, delay: 0 },
    { source: 'settings save', before: 30_000, after: 1_000, change: saveTimeout, delay: 0 },
    { source: 'replica apply', before: 30_000, after: 3_000, change: applyTimeout, delay: 0 },
    { source: 'settings save', before: 3_000, after: 30_000, change: saveTimeout, delay: 0 },
    { source: 'settings save', before: 30_000, after: 3_000, change: saveTimeout, delay: 60_000 },
  ])(
    'credits the whole held turn after a $source changes $before ms to $after ms (wait before turn: $delay ms)',
    async ({ before, after, change, delay }) => {
      await setup({ timeout: before });
      await advanceTo(delay + 100);
      await turn('prompt-submitted');
      await advanceTo(delay + 6_600);
      await change(after);
      await advanceTo(delay + 18_600);
      await turn('stopped');

      expect(segments()).toEqual([
        {
          duration_ms: 18_500,
          last_activity_at: iso(delay + 18_600),
          closed_at: iso(delay + 18_600),
        },
      ]);
    },
  );

  it('credits the whole held turn when one heartbeat is 1 ms late after a shrink to 1,000 ms', async () => {
    await setup();
    await turn('prompt-submitted');
    await advanceTo(6_600);
    await saveTimeout(1_000);
    // Timer jitter: the sixth heartbeat after the save stamps 1 ms after its due time.
    const heartbeat = TerminalActivityService.prototype as unknown as {
      stampLastActivity(sessionId: string): void;
    };
    const stamp = heartbeat.stampLastActivity;
    let stamps = 0;
    const late = jest.spyOn(heartbeat, 'stampLastActivity').mockImplementation(function (
      this: TerminalActivityService,
      sessionId: string,
    ) {
      stamps += 1;
      if (stamps === 6) jest.setSystemTime(Date.now() + 1);
      stamp.call(this, sessionId);
    });
    try {
      await advanceTo(18_600);
      await turn('stopped');
    } finally {
      late.mockRestore();
    }

    expect(stamps).toBeGreaterThan(6);
    // The late stamp moves the clock 1 ms forward, so the turn ends at 18,601 ms.
    expect(segments()).toEqual([
      { duration_ms: 18_501, last_activity_at: iso(18_601), closed_at: iso(18_601) },
    ]);
  });

  it('credits the whole burst when meaningful output spans a shrink', async () => {
    const session = await setup({ provider: 'opencode' });
    for (let offset = 100; offset <= 18_600; offset += 250) {
      await advanceTo(offset);
      session.pushFrame(`Output at ${offset}`);
      if (offset === 6_600) await saveTimeout(3_000);
    }
    await advanceTo(21_600);

    expect(segments()).toEqual([
      { duration_ms: 18_500, last_activity_at: iso(18_600), closed_at: iso(18_600) },
    ]);
  });

  it('leaves a held turn open at the first sweep after a shrink', async () => {
    await setup();
    await turn('prompt-submitted');
    await advanceTo(9_900);
    await saveTimeout(3_000);
    await advanceTo(10_000);

    expect(segments()).toEqual([{ duration_ms: 0, last_activity_at: iso(100), closed_at: null }]);
  });

  it('keeps the team batch active across a shrink before the next heartbeat', async () => {
    await setup({ team: true });
    await turn('prompt-submitted');
    const batches = () => sqlite.prepare('SELECT id, sealed_at FROM epic_time_team_batches').all();
    const active = batches();
    expect(active).toEqual([{ id: expect.any(String), sealed_at: null }]);
    await advanceTo(9_900);
    await saveTimeout(3_000);
    await advanceTo(10_000);

    expect(batches()).toEqual(active);

    await advanceTo(44_900);
    // At replacement + 30 s + 5 s, the next sweep can drop the old window.
    jest.setSystemTime(start + 48_900);
    await module.get(AgentTimeAccountingService).requestFullSweep();
    expect(batches()).toEqual([]);
  });

  it.each([
    { scenario: 'wholly after the shrink', pauseAt: 11_000, afterChange: true, gapMs: 5_000 },
    {
      scenario: 'across the shrink past both timeouts',
      pauseAt: 6_600,
      afterChange: false,
      gapMs: 31_000,
    },
  ])('splits a held turn when the PC pauses $scenario', async ({ pauseAt, afterChange, gapMs }) => {
    await setup();
    await turn('prompt-submitted');
    await advanceTo(6_600);
    await saveTimeout(3_000);
    await advanceTo(pauseAt);
    const priorSegments = segments();
    const beforePause = priorSegments[priorSegments.length - 1];
    const lastSample = Date.parse(beforePause.last_activity_at);
    expect(lastSample >= start + 6_600).toBe(afterChange);
    const resumedAt = new Date(lastSample + gapMs);
    // Jump the wall clock without delivering the timers missed while the PC slept.
    jest.setSystemTime(resumedAt);
    await turn('stopped');

    expect(segments()).toEqual([
      ...priorSegments.slice(0, -1),
      { ...beforePause, closed_at: beforePause.last_activity_at },
      {
        duration_ms: 0,
        last_activity_at: resumedAt.toISOString(),
        closed_at: resumedAt.toISOString(),
      },
    ]);
  });

  it('keeps the last heartbeat in the same segment when termination runs before the next sweep', async () => {
    await setup();
    await turn('prompt-submitted');
    await advanceTo(6_600);
    await saveTimeout(3_000);
    await advanceTo(7_600);
    await module.get(SessionsService).terminateSession('time-session', {
      source: 'web-api',
      reason: 'user-requested',
    });

    const settled = segments();
    await jest.advanceTimersByTimeAsync(0);
    expect(settled).toEqual([
      { duration_ms: 7_500, last_activity_at: iso(7_600), closed_at: iso(7_600) },
    ]);
  });
});
