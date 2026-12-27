import { holdTransactionAdmission } from '../../../common/test/transaction-admission.helper';
import {
  FakeProcessExecutor,
  UNCLEAR_TMUX_REPLIES,
} from '../../terminal/services/process-executor/fake-process-executor';
import { checkSession } from '../../terminal/services/terminal-io/lifecycle';
import { SessionRowStore } from '../../storage/sessions/session-row.store';
import { createTestDatabase } from '../../../common/test/test-database.helper';
// Backend integration: real in-memory SQLite is the cheapest layer that proves
// lifecycle publication windows and persisted row cardinality under contention.
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { SessionCoordinatorService } from './session-coordinator.service';
import { SessionsService } from './sessions.service';
import { SessionTerminalRuntimeService } from '../../session-terminal-runtime/session-terminal-runtime.service';
import { SessionLaunchPipeline } from './session-runtime/session-launch-pipeline.service';
import { SessionRestorePipeline } from './session-runtime/session-restore-pipeline.service';
import { SessionRuntimeStarter } from './session-runtime/session-runtime-starter.service';
import { SessionProviderReadinessService } from './session-runtime/session-provider-readiness.service';
import { SessionRuntime } from './session-runtime';
import { SessionLifecycleFacade } from './session-lifecycle-facade.service';
import { EpicTimeStore } from '../../epic-time/services/epic-time.store';
import {
  createVaultLaunchMock,
  fakeAgent,
  fakeProfile,
  fakeProfileProviderConfig,
  fakeProject,
  fakeProvider,
} from './session-runtime/__test-utils__/pipeline-harness';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';

jest.mock('../../../common/logging/logger', () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = performance.now() + 2_000;
  while (performance.now() < deadline) {
    if (check()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('Timed out waiting for lifecycle checkpoint');
}

const AGENT_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const RESTORE_SESSION_ID = '33333333-3333-4333-8333-333333333333';
const NOW = '2026-08-08T18:00:00.000Z';
const TEST_TERMINATION = { source: 'web-api' as const, reason: 'user-requested' as const };

describe('session lifecycle race serialization', () => {
  let sqlite: Database.Database;
  let db: BetterSQLite3Database;
  let coordinator: SessionCoordinatorService;
  let writeGate: ProjectWriteGate;
  let preflightChecks: jest.Mock;
  let store: EpicTimeStore;
  let sessionsService: SessionsService;
  let sessionRuntime: SessionRuntime;
  let facade: SessionLifecycleFacade;
  let disableAgent: () => void;
  let createGate: Deferred | null;
  let nowMs: number;
  let liveTmux: Set<string>;

  let terminalIO: {
    createEmptySession: jest.Mock;
    destroySession: jest.Mock;
    destroyExpectedSession: jest.Mock;
    setAlternateScreen: jest.Mock;
    typeCommand: jest.Mock;
    waitForOutput: jest.Mock;
    deliver: jest.Mock;
    deliverImmediate: jest.Mock;
    checkSession: jest.Mock;
    startHealthCheck: jest.Mock;
  };
  let ptyService: { startStreaming: jest.Mock; stopStreaming: jest.Mock; isStreaming: jest.Mock };
  let terminalSessionRegistry: {
    create: jest.Mock;
    bind: jest.Mock;
    dispose: jest.Mock;
    get: jest.Mock;
  };
  let eventsService: { publish: jest.Mock };
  let runtimeContextCapture: {
    rotateEpoch: jest.Mock;
    clear: jest.Mock;
    snapshot: jest.Mock;
    restoreSnapshot: jest.Mock;
  };
  let claudeLaunchSettings: {
    prepare: jest.Mock;
    cleanupSessionSync: jest.Mock;
  };
  let codexPluginProfiles: {
    prepare: jest.Mock;
    buildHelperArgv: jest.Mock;
    awaitAcknowledgement: jest.Mock;
    cleanupPrepared: jest.Mock;
    cleanupSession: jest.Mock;
  };

  beforeEach(() => {
    ({ sqlite } = createTestDatabase());
    db = drizzle(sqlite);
    coordinator = new SessionCoordinatorService();
    writeGate = new ProjectWriteGate();
    store = new EpicTimeStore(db);
    createGate = null;
    nowMs = Date.parse(NOW);
    liveTmux = new Set<string>();
    jest.spyOn(Date, 'now').mockImplementation(() => nowMs);

    terminalIO = {
      createEmptySession: jest.fn().mockImplementation(async (name: string) => {
        const gate = createGate;
        createGate = null;
        if (gate) await gate.promise;
        liveTmux.add(name);
        return { name };
      }),
      destroySession: jest.fn().mockImplementation(async ({ name }: { name: string }) => {
        liveTmux.delete(name);
      }),
      destroyExpectedSession: jest.fn().mockImplementation(async ({ name }: { name: string }) => {
        if (!liveTmux.delete(name)) return { outcome: 'known-absent' };
        return { outcome: 'destroyed' };
      }),
      setAlternateScreen: jest.fn().mockResolvedValue(undefined),
      typeCommand: jest.fn().mockResolvedValue(undefined),
      waitForOutput: jest.fn().mockImplementation(async () => {
        nowMs += 7_000;
        return true;
      }),
      deliver: jest.fn().mockResolvedValue(undefined),
      deliverImmediate: jest.fn().mockResolvedValue(undefined),
      checkSession: jest
        .fn()
        .mockImplementation(async ({ name }: { name: string }) =>
          liveTmux.has(name) ? 'alive' : 'gone',
        ),
      startHealthCheck: jest.fn(),
    };
    ptyService = {
      startStreaming: jest.fn().mockResolvedValue(undefined),
      stopStreaming: jest.fn(),
      isStreaming: jest.fn().mockReturnValue(false),
    };
    terminalSessionRegistry = {
      create: jest.fn(),
      bind: jest.fn(),
      dispose: jest.fn(),
      get: jest.fn().mockReturnValue(undefined),
    };
    eventsService = { publish: jest.fn().mockResolvedValue(undefined) };
    runtimeContextCapture = {
      rotateEpoch: jest.fn().mockReturnValue('epoch-1'),
      clear: jest.fn(),
      snapshot: jest.fn().mockReturnValue(null),
      restoreSnapshot: jest.fn(),
    };
    claudeLaunchSettings = {
      prepare: jest.fn().mockResolvedValue({
        optionArgs: [],
        runtimeEnv: {},
      }),
      cleanupSessionSync: jest.fn(),
    };
    codexPluginProfiles = {
      prepare: jest.fn().mockResolvedValue(null),
      buildHelperArgv: jest.fn(),
      awaitAcknowledgement: jest.fn().mockResolvedValue('/tmp/codex-profile'),
      cleanupPrepared: jest.fn().mockResolvedValue(undefined),
      cleanupSession: jest.fn().mockResolvedValue(undefined),
    };

    const agent = fakeAgent({ id: AGENT_ID, projectId: PROJECT_ID, epicId: null });
    const project = fakeProject({ id: PROJECT_ID });
    const profile = fakeProfile();
    const provider = fakeProvider({ name: 'test-provider' });
    const config = fakeProfileProviderConfig();
    const storage = {
      getAgent: jest.fn().mockResolvedValue(agent),
      getProject: jest.fn().mockResolvedValue(project),
      getEpic: jest.fn().mockRejectedValue(new Error('no epic')),
      getAgentProfile: jest.fn().mockResolvedValue(profile),
      getProvider: jest.fn().mockResolvedValue(provider),
      getProviderEnvForProject: jest.fn().mockReturnValue(null),
      getInitialSessionPrompt: jest.fn().mockResolvedValue(null),
      listProfileProviderConfigsByProfile: jest.fn().mockResolvedValue([config]),
      listAgents: jest.fn().mockResolvedValue({ items: [agent], total: 1, limit: 100, offset: 0 }),
    };
    disableAgent = () => storage.getAgent.mockResolvedValue({ ...agent, disabled: true });
    const adapter = {
      providerName: 'test-provider',
      buildLaunchArgs: jest
        .fn()
        .mockImplementation((input: { mode: 'new' | 'restore'; providerSessionId?: string }) => ({
          argv:
            input.mode === 'restore'
              ? ['--resume', input.providerSessionId!]
              : ['--session', 'new'],
        })),
    };
    const providerAdapterFactory = { getAdapter: jest.fn().mockReturnValue(adapter) };
    const hooksConfigService = { ensureHooksConfig: jest.fn().mockResolvedValue(undefined) };
    const copilotHooksConfigService = {
      providerName: 'copilot',
      ensureHooksConfig: jest.fn().mockResolvedValue(undefined),
    };
    const devinHooksConfigService = {
      providerName: 'devin',
      ensureHooksConfig: jest.fn().mockResolvedValue(undefined),
    };
    preflightChecks = jest.fn().mockResolvedValue({ overall: 'pass', checks: [], providers: [] });
    const preflightService = { runChecks: preflightChecks };
    const mcpEnsureService = { ensureMcp: jest.fn().mockResolvedValue(undefined) };
    const teamsStore = { listTeamsByAgent: jest.fn().mockResolvedValue([]) };
    const streamService = {
      cancelScheduledClear: jest.fn().mockReturnValue(null),
      scheduleClear: jest.fn(),
    };
    const providerRuntimePreparation = {
      createPlan: jest.fn().mockImplementation(async (input) => input),
      materialize: jest.fn().mockImplementation(async (plan) => ({
        config: {
          argv:
            plan.mode === 'restore' ? ['--resume', plan.providerSessionId] : ['--session', 'new'],
          commandArgs:
            plan.mode === 'restore' ? ['--resume', plan.providerSessionId] : ['--session', 'new'],
          env: null,
          contextWindowOverride: null,
        },
        typedArgs: ['/bin/sh', '/private/launch/session.sh'],
        afterCommand: jest.fn().mockResolvedValue(undefined),
        rollback: jest.fn().mockResolvedValue(undefined),
      })),
    };

    const sessionTerminalRuntime = new SessionTerminalRuntimeService(
      db,
      providerAdapterFactory as never,
      runtimeContextCapture as never,
      claudeLaunchSettings as never,
      codexPluginProfiles as never,
      { cleanupSession: jest.fn().mockResolvedValue(undefined) } as never,
      new SessionRowStore(db),
    );
    const providerReadiness = new SessionProviderReadinessService(
      storage as never,
      preflightService as never,
      mcpEnsureService as never,
      providerAdapterFactory as never,
      terminalIO as never,
      {} as never,
    );
    const runtimeStarter = new SessionRuntimeStarter(
      providerRuntimePreparation as never,
      hooksConfigService as never,
      copilotHooksConfigService as never,
      devinHooksConfigService as never,
      terminalIO as never,
      ptyService as never,
      terminalSessionRegistry as never,
      eventsService as never,
    );
    const launchPipeline = new SessionLaunchPipeline(
      db,
      storage as never,
      coordinator,
      providerAdapterFactory as never,
      terminalIO as never,
      runtimeStarter,
      providerReadiness,
      eventsService as never,
      teamsStore as never,
      sessionTerminalRuntime,
      providerRuntimePreparation as never,
      new SessionRowStore(db),
      createVaultLaunchMock() as never,
    );
    const restorePipeline = new SessionRestorePipeline(
      db,
      storage as never,
      coordinator,
      runtimeStarter,
      eventsService as never,
      streamService as never,
      providerRuntimePreparation as never,
      providerReadiness,
      new SessionRowStore(db),
      // Plain restore does not use the rollback collaborators.
      {} as never,
      {} as never,
    );
    sessionsService = new SessionsService(
      db,
      storage as never,
      terminalIO as never,
      ptyService as never,
      preflightService as never,
      mcpEnsureService as never,
      coordinator,
      hooksConfigService as never,
      providerAdapterFactory as never,
      eventsService as never,
      terminalSessionRegistry as never,
      sessionTerminalRuntime,
      store,
      { listRemoteOwnedProjectIds: () => [] } as never,
      new SessionRowStore(db),
    );
    sessionRuntime = new SessionRuntime(
      launchPipeline,
      restorePipeline,
      writeGate,
      sessionsService,
      coordinator,
      {} as never,
      providerReadiness,
    );
    facade = new SessionLifecycleFacade(sessionRuntime, sessionsService, writeGate, coordinator, {
      advanceDisableFence: jest.fn(),
      discardPooledMessages: jest.fn().mockResolvedValue(0),
    } as never);
    seedAgentFixtures();
  });

  /**
   * The migrated schema enforces foreign keys, so the agent/project fixture
   * chain behind every session row in this suite must really exist.
   */
  function seedAgentFixtures(): void {
    const createdAt = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare(
        `INSERT INTO projects
           (id, workspace_id, name, root_path, is_template, is_private, created_at, updated_at)
         VALUES (?, '0defa017-0000-4000-8000-000000000001', 'Race', '/tmp/race', 0, 0, ?, ?)`,
      )
      .run(PROJECT_ID, createdAt, createdAt);
    sqlite
      .prepare(
        `INSERT INTO providers (id, name, mcp_configured, created_at, updated_at)
         VALUES ('provider-race', 'test-provider', 0, ?, ?)`,
      )
      .run(createdAt, createdAt);
    sqlite
      .prepare(
        `INSERT INTO agent_profiles (id, project_id, name, created_at, updated_at)
         VALUES ('profile-race', ?, 'Race profile', ?, ?)`,
      )
      .run(PROJECT_ID, createdAt, createdAt);
    sqlite
      .prepare(
        `INSERT INTO profile_provider_configs
           (id, profile_id, provider_id, name, position, created_at, updated_at)
         VALUES ('config-race', 'profile-race', 'provider-race', 'Race config', 0, ?, ?)`,
      )
      .run(createdAt, createdAt);
    seedAgent(AGENT_ID, 'Coder');
  }

  function seedAgent(agentId: string, name: string): void {
    sqlite
      .prepare(
        `INSERT INTO agents
           (id, project_id, profile_id, provider_config_id, name, created_at, updated_at)
         VALUES (?, ?, 'profile-race', 'config-race', ?, ?, ?)`,
      )
      .run(agentId, PROJECT_ID, name, NOW, NOW);
  }

  afterEach(() => {
    jest.restoreAllMocks();
    sqlite.close();
  });

  function seedRestorableSession(): void {
    sqlite
      .prepare(
        `INSERT INTO sessions
          (id, agent_id, status, provider_session_id, provider_name_at_launch,
           started_at, ended_at, created_at, updated_at)
         VALUES (?, ?, 'stopped', ?, 'test-provider', ?, ?, ?, ?)`,
      )
      .run(RESTORE_SESSION_ID, AGENT_ID, 'provider-session-1', NOW, NOW, NOW, NOW);
  }

  function readRows(
    agentId = AGENT_ID,
  ): Array<{ id: string; tmux_session_id: string; status: string }> {
    return sqlite
      .prepare(
        `SELECT id, tmux_session_id, status FROM sessions
         WHERE agent_id = ? ORDER BY started_at DESC, id DESC`,
      )
      .all(agentId) as Array<{ id: string; tmux_session_id: string; status: string }>;
  }

  describe('launch admission', () => {
    const launch = () => sessionRuntime.launch({ agentId: AGENT_ID, projectId: PROJECT_ID });
    const frozen = { statusCode: 423, code: 'PROJECT_FROZEN', details: { projectId: PROJECT_ID } };
    const orphan = { id: RESTORE_SESSION_ID, tmux_session_id: 'tmux-orphan', status: 'running' };

    function seedOrphan(): void {
      seedRestorableSession();
      sqlite
        .prepare(
          "UPDATE sessions SET status = 'running', tmux_session_id = ?, ended_at = NULL WHERE id = ?",
        )
        .run(orphan.tmux_session_id, orphan.id);
    }

    it('allows launch again when a deletion fails', async () => {
      await expect(
        writeGate.withProjectDeletion(PROJECT_ID, async () => {
          await expect(launch()).rejects.toMatchObject({
            statusCode: 409,
            code: 'PROJECT_BEING_DELETED',
          });
          throw new Error('delete failed');
        }),
      ).rejects.toThrow('delete failed');
      const launched = await launch();
      expect(readRows()).toMatchObject([{ id: launched.id, status: 'running' }]);
    });

    it('refuses before probing an orphan when the project freezes while the launch waits for the agent lock', async () => {
      seedOrphan();
      const held = deferred();
      const holder = coordinator.withAgentLock(AGENT_ID, () => held.promise);
      const refused = expect(launch()).rejects.toMatchObject(frozen);

      writeGate.markFrozen(PROJECT_ID, NOW);
      held.resolve();
      await holder;
      await refused;

      expect(readRows()).toEqual([orphan]);
      expect(terminalIO.checkSession).not.toHaveBeenCalled();
    });

    it('leaves the orphan running if the project freezes during the tmux probe', async () => {
      seedOrphan();
      terminalIO.checkSession.mockImplementationOnce(async () => {
        writeGate.markFrozen(PROJECT_ID, NOW);
        return 'gone';
      });

      await expect(launch()).rejects.toMatchObject(frozen);

      expect(readRows()).toEqual([orphan]);
      expect(preflightChecks).not.toHaveBeenCalled();
    });

    it.each(UNCLEAR_TMUX_REPLIES)(
      'starts no second CLI and keeps the running row when tmux gives %s',
      async (_name, reply) => {
        seedOrphan();
        const executor = new FakeProcessExecutor();
        executor.setDefaultResponse(reply);
        terminalIO.checkSession.mockImplementation((target) => checkSession(executor, target));

        await expect(launch()).rejects.toMatchObject({
          statusCode: 409,
          code: 'TERMINAL_CHECK_FAILED',
        });
        expect(readRows()).toEqual([orphan]);
        expect(claudeLaunchSettings.cleanupSessionSync).not.toHaveBeenCalled();
        expect(terminalIO.createEmptySession).not.toHaveBeenCalled();

        executor.setDefaultResponse({ type: 'failure', stderr: `can't find session: tmux-orphan` });
        const { id } = await launch();
        expect(readRows()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id, status: 'running' }),
            { ...orphan, status: 'stopped' },
          ]),
        );
      },
    );

    it('limits orphan cleanup to the project admitted for launch', async () => {
      seedOrphan();
      writeGate.markFrozen(PROJECT_ID, NOW);
      const otherProjectId = '44444444-4444-4444-8444-444444444444';

      await expect(
        sessionRuntime.launch({ agentId: AGENT_ID, projectId: otherProjectId }),
      ).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'AGENT_PROJECT_MISMATCH', agentId: AGENT_ID, projectId: otherProjectId },
      });

      expect(readRows()).toEqual([orphan]);
      expect(terminalIO.checkSession).not.toHaveBeenCalled();
    });

    // Real SQLite evaluates the agent and project predicates against the same live session.
    it('launches a new session when another agent in the same project is running', async () => {
      const otherAgentId = '55555555-5555-4555-8555-555555555555';
      const otherSession = {
        id: RESTORE_SESSION_ID,
        tmux_session_id: 'tmux-other',
        status: 'running',
      };
      seedAgent(otherAgentId, 'Reviewer');
      sqlite
        .prepare(
          `INSERT INTO sessions
             (id, agent_id, tmux_session_id, status, started_at, created_at, updated_at)
           VALUES (?, ?, ?, 'running', ?, ?, ?)`,
        )
        .run(otherSession.id, otherAgentId, otherSession.tmux_session_id, NOW, NOW, NOW);
      liveTmux.add(otherSession.tmux_session_id);

      const launched = await launch();

      expect(launched.agentId).toBe(AGENT_ID);
      expect(launched.id).not.toBe(otherSession.id);
      expect(readRows()).toEqual([
        { id: launched.id, tmux_session_id: launched.tmuxSessionId, status: 'running' },
      ]);
      expect(readRows(otherAgentId)).toEqual([otherSession]);
    });

    it('refuses the insert if the project freezes during readiness', async () => {
      preflightChecks.mockImplementationOnce(async () => {
        writeGate.markFrozen(PROJECT_ID, NOW);
        return { overall: 'pass', checks: [], providers: [] };
      });

      await expect(launch()).rejects.toMatchObject(frozen);

      expect(readRows()).toEqual([]);
      expect(terminalIO.createEmptySession).not.toHaveBeenCalled();
    });

    it('checks admission inside the queued insert transaction', async () => {
      const { held: queue, release } = holdTransactionAdmission(sqlite);
      const insert = jest.spyOn(SessionRowStore.prototype, 'insertSession');
      const refused = expect(launch()).rejects.toMatchObject(frozen);

      try {
        await waitFor(() => insert.mock.calls.length === 1);
        expect(readRows()).toEqual([]);
        writeGate.markFrozen(PROJECT_ID, NOW);
      } finally {
        release();
        await queue;
      }
      await refused;

      expect(readRows()).toEqual([]);
      expect(terminalIO.createEmptySession).not.toHaveBeenCalled();
    });

    it('refuses a duplicate launch queued behind the first launch when the project freezes', async () => {
      const creating = deferred();
      createGate = creating;
      const first = launch();
      await waitFor(() => terminalIO.createEmptySession.mock.calls.length === 1);
      const refused = expect(launch()).rejects.toMatchObject(frozen);

      writeGate.markFrozen(PROJECT_ID, NOW);
      creating.resolve();
      const started = await first;
      await refused;

      expect(readRows()).toEqual([
        { id: started.id, tmux_session_id: started.tmuxSessionId, status: 'running' },
      ]);
      expect(terminalIO.createEmptySession).toHaveBeenCalledTimes(1);
      expect(terminalIO.checkSession).not.toHaveBeenCalled();
    });
  });

  it('keeps parallel active-session reads pure during a fresh launch publication window', async () => {
    const gate = deferred();
    createGate = gate;
    const launch = sessionRuntime.launch({ agentId: AGENT_ID, projectId: PROJECT_ID });
    await waitFor(() => terminalIO.createEmptySession.mock.calls.length === 1);
    const exactTmux = terminalIO.createEmptySession.mock.calls[0][0] as string;

    const reads = await Promise.all([
      sessionsService.listActiveSessions(),
      sessionsService.listActiveSessions(),
      sessionsService.listActiveSessions(),
    ]);

    for (const result of reads) {
      expect(result).toEqual([
        expect.objectContaining({ agentId: AGENT_ID, status: 'running', tmuxSessionId: exactTmux }),
      ]);
    }
    expect(terminalIO.checkSession).not.toHaveBeenCalled();
    expect(ptyService.stopStreaming).not.toHaveBeenCalled();
    expect(terminalSessionRegistry.dispose).not.toHaveBeenCalled();
    expect(runtimeContextCapture.clear).not.toHaveBeenCalled();
    expect(claudeLaunchSettings.cleanupSessionSync).not.toHaveBeenCalled();
    expect(codexPluginProfiles.cleanupSession).not.toHaveBeenCalled();

    gate.resolve();
    const launched = await launch;
    expect(readRows()).toEqual([
      { id: launched.id, tmux_session_id: exactTmux, status: 'running' },
    ]);
    expect(liveTmux).toEqual(new Set([exactTmux]));
  });

  it('keeps active-session reads pure during restore and preserves the exact replacement tmux', async () => {
    seedRestorableSession();
    const gate = deferred();
    createGate = gate;
    const restore = sessionRuntime.restore(RESTORE_SESSION_ID, PROJECT_ID);
    await waitFor(() => terminalIO.createEmptySession.mock.calls.length === 1);
    const exactTmux = terminalIO.createEmptySession.mock.calls[0][0] as string;

    const reads = await Promise.all([
      sessionsService.listActiveSessions(),
      sessionsService.listActiveSessions(),
    ]);
    for (const result of reads) {
      expect(result).toEqual([
        expect.objectContaining({
          id: RESTORE_SESSION_ID,
          status: 'running',
          tmuxSessionId: exactTmux,
        }),
      ]);
    }
    expect(terminalIO.checkSession).not.toHaveBeenCalled();
    expect(runtimeContextCapture.clear).not.toHaveBeenCalled();

    gate.resolve();
    await restore;
    expect(readRows()).toEqual([
      { id: RESTORE_SESSION_ID, tmux_session_id: exactTmux, status: 'running' },
    ]);
    expect(liveTmux).toEqual(new Set([exactTmux]));
  });

  it('queues termination behind launch and never publishes started after stopped', async () => {
    const gate = deferred();
    createGate = gate;
    const launch = sessionRuntime.launch({ agentId: AGENT_ID, projectId: PROJECT_ID });
    await waitFor(() => terminalIO.createEmptySession.mock.calls.length === 1);
    const exactTmux = terminalIO.createEmptySession.mock.calls[0][0] as string;
    const sessionId = readRows()[0].id;

    const terminate = sessionsService.terminateSession(sessionId, TEST_TERMINATION);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(terminalIO.checkSession).not.toHaveBeenCalled();
    expect(ptyService.stopStreaming).not.toHaveBeenCalled();
    expect(runtimeContextCapture.clear).not.toHaveBeenCalled();

    gate.resolve();
    await launch;
    await terminate;

    expect(terminalIO.destroyExpectedSession).toHaveBeenCalledWith(
      { name: exactTmux },
      { onUnknownError: 'rearm', sessionId },
    );
    expect(liveTmux).not.toContain(exactTmux);
    expect(readRows()).toEqual([{ id: sessionId, tmux_session_id: exactTmux, status: 'stopped' }]);
    const eventNames = eventsService.publish.mock.calls.map(([name]) => name);
    expect(eventNames.indexOf('session.started')).toBeLessThan(
      eventNames.indexOf('session.stopped'),
    );
  });

  describe('disabled agent', () => {
    it('stops a launch that passed its agent check before Disable read the session', async () => {
      const gate = deferred();
      createGate = gate;
      const launch = sessionRuntime.launch({ agentId: AGENT_ID, projectId: PROJECT_ID });
      await waitFor(() => terminalIO.createEmptySession.mock.calls.length === 1);
      disableAgent();

      const stop = facade.stopDisabledAgent(AGENT_ID, TEST_TERMINATION);
      gate.resolve();
      const launched = await launch;
      await stop;

      expect(readRows()).toEqual([expect.objectContaining({ id: launched.id, status: 'stopped' })]);
      expect(liveTmux.size).toBe(0);
    });

    it('fails a launch after Disable with AGENT_DISABLED and starts nothing', async () => {
      disableAgent();

      await expect(
        sessionRuntime.launch({ agentId: AGENT_ID, projectId: PROJECT_ID }),
      ).rejects.toMatchObject({ code: 'AGENT_DISABLED' });
      expect(readRows()).toEqual([]);
      expect(terminalIO.createEmptySession).not.toHaveBeenCalled();
    });

    it('fails a launch for a disabled agent that still has a live session', async () => {
      const first = await sessionRuntime.launch({ agentId: AGENT_ID, projectId: PROJECT_ID });
      disableAgent();

      await expect(
        sessionRuntime.launch({ agentId: AGENT_ID, projectId: PROJECT_ID }),
      ).rejects.toMatchObject({ code: 'AGENT_DISABLED' });
      expect(readRows()).toEqual([expect.objectContaining({ id: first.id, status: 'running' })]);
      expect(terminalIO.createEmptySession).toHaveBeenCalledTimes(1);
    });

    it('fails a restore with AGENT_DISABLED when Disable lands while restore waits for the lock', async () => {
      seedRestorableSession();
      const held = deferred();
      const holder = coordinator.withAgentLock(AGENT_ID, () => held.promise);
      const restore = sessionRuntime.restore(RESTORE_SESSION_ID, PROJECT_ID);
      // Restore passes its pre-lock check, then queues behind the held lock.
      await new Promise<void>((resolve) => setImmediate(resolve));
      disableAgent();
      held.resolve();
      await holder;

      await expect(restore).rejects.toMatchObject({ code: 'AGENT_DISABLED' });
      expect(readRows()).toEqual([expect.objectContaining({ status: 'stopped' })]);
      expect(terminalIO.createEmptySession).not.toHaveBeenCalled();
    });
  });

  it('queues every termination artifact cleanup behind a held restore lock', async () => {
    seedRestorableSession();
    const gate = deferred();
    createGate = gate;
    const restore = sessionRuntime.restore(RESTORE_SESSION_ID, PROJECT_ID);
    await waitFor(() => terminalIO.createEmptySession.mock.calls.length === 1);
    const exactTmux = terminalIO.createEmptySession.mock.calls[0][0] as string;

    const terminate = sessionsService.terminateSession(RESTORE_SESSION_ID, TEST_TERMINATION);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(terminalIO.checkSession).not.toHaveBeenCalled();
    expect(ptyService.stopStreaming).not.toHaveBeenCalled();
    expect(terminalSessionRegistry.dispose).not.toHaveBeenCalled();
    expect(runtimeContextCapture.clear).not.toHaveBeenCalled();
    expect(claudeLaunchSettings.cleanupSessionSync).not.toHaveBeenCalled();
    expect(codexPluginProfiles.cleanupSession).not.toHaveBeenCalled();

    gate.resolve();
    await restore;
    await terminate;

    expect(terminalIO.destroyExpectedSession).toHaveBeenCalledWith(
      { name: exactTmux },
      { onUnknownError: 'rearm', sessionId: RESTORE_SESSION_ID },
    );
    expect(readRows()).toEqual([
      { id: RESTORE_SESSION_ID, tmux_session_id: exactTmux, status: 'stopped' },
    ]);
  });

  it('uses sequential terminate and launch acquisitions for restart during launch', async () => {
    const gate = deferred();
    createGate = gate;
    const firstLaunch = sessionRuntime.launch({ agentId: AGENT_ID, projectId: PROJECT_ID });
    await waitFor(() => terminalIO.createEmptySession.mock.calls.length === 1);
    const oldTmux = terminalIO.createEmptySession.mock.calls[0][0] as string;
    const oldSessionId = readRows()[0].id;

    const restart = facade.restart(AGENT_ID, PROJECT_ID);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(terminalIO.destroyExpectedSession).not.toHaveBeenCalled();

    gate.resolve();
    await firstLaunch;
    const replacement = await restart;
    const replacementTmux = terminalIO.createEmptySession.mock.calls[1][0] as string;

    expect(replacement.id).not.toBe(oldSessionId);
    expect(terminalIO.destroyExpectedSession).toHaveBeenCalledWith(
      { name: oldTmux },
      { onUnknownError: 'rearm', sessionId: oldSessionId },
    );
    expect(liveTmux.has(oldTmux)).toBe(false);
    expect(liveTmux).toEqual(new Set([replacementTmux]));
    expect(readRows()).toEqual(
      expect.arrayContaining([
        { id: replacement.id, tmux_session_id: replacementTmux, status: 'running' },
        { id: oldSessionId, tmux_session_id: oldTmux, status: 'stopped' },
      ]),
    );
  });

  it('keeps the durable row and runtime/provider artifacts intact on unknown destroy failure', async () => {
    sqlite
      .prepare(
        `INSERT INTO sessions
          (id, agent_id, tmux_session_id, status, provider_name_at_launch,
           started_at, created_at, updated_at)
         VALUES (?, ?, ?, 'running', 'test-provider', ?, ?, ?)`,
      )
      .run(RESTORE_SESSION_ID, AGENT_ID, 'tmux-unknown', NOW, NOW, NOW);
    liveTmux.add('tmux-unknown');
    terminalIO.destroyExpectedSession.mockResolvedValueOnce({
      outcome: 'unknown-error',
      error: new Error('unknown destroy failure'),
    });

    await expect(
      sessionsService.terminateSession(RESTORE_SESSION_ID, TEST_TERMINATION),
    ).rejects.toThrow('unknown destroy failure');

    expect(readRows()).toEqual([
      { id: RESTORE_SESSION_ID, tmux_session_id: 'tmux-unknown', status: 'running' },
    ]);
    expect(liveTmux).toEqual(new Set(['tmux-unknown']));
    expect(ptyService.stopStreaming).not.toHaveBeenCalled();
    expect(terminalSessionRegistry.dispose).not.toHaveBeenCalled();
    expect(runtimeContextCapture.clear).not.toHaveBeenCalled();
    expect(claudeLaunchSettings.cleanupSessionSync).not.toHaveBeenCalled();
    expect(codexPluginProfiles.cleanupSession).not.toHaveBeenCalled();
  });

  it('blocks a same-agent restart behind the queued stop/reset transaction and preserves replacement time', async () => {
    // A running session with tracked activity: the termination must
    // reconcile its final activity and clear the agent's settled balance.
    sqlite
      .prepare(
        `INSERT INTO sessions
           (id, agent_id, tmux_session_id, status, started_at, last_activity_at,
            activity_state, busy_since, created_at, updated_at)
         VALUES ('session-race', ?, 'tmux-race', 'running', ?, ?, 'busy', ?, ?, ?)`,
      )
      .run(
        AGENT_ID,
        '2026-01-01T00:00:10.000Z',
        '2026-01-01T00:00:12.000Z',
        '2026-01-01T00:00:11.000Z',
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z',
      );
    liveTmux.add('tmux-race');

    const activation = await store.activate(new Date('2026-01-01T00:00:10.000Z'));
    await store.reconcileSession(
      'session-race',
      activation.trackingStartedAt,
      new Date('2026-01-01T00:00:12.000Z'),
    );
    // Final activity at T2 is only reconciled by termination itself, and one
    // settled row rounds out the balance the reset must clear.
    sqlite
      .prepare(`UPDATE sessions SET last_activity_at = ?, updated_at = ? WHERE id = ?`)
      .run('2026-01-01T00:00:16.000Z', '2026-01-01T00:00:16.000Z', 'session-race');
    sqlite
      .prepare(
        `INSERT INTO epic_time_segments
           (id, project_id, epic_id, session_id_snapshot, agent_id_snapshot,
            agent_name_snapshot, started_at, last_activity_at, closed_at,
            duration_ms, created_at, updated_at)
         VALUES ('race-settled', ?, NULL, 'session-race-older', ?, 'Coder',
                 '2026-01-01T00:01:00.000Z', '2026-01-01T00:02:30.000Z',
                 '2026-01-01T00:02:30.000Z', 90000, '2026-01-01T00:02:30.000Z',
                 '2026-01-01T00:02:30.000Z')`,
      )
      .run(PROJECT_ID, AGENT_ID);

    // Hold the shared per-client transaction queue so termination parks with
    // the agent lock held, its stop/reset transaction not yet committed.
    const { held, release } = holdTransactionAdmission(sqlite);

    const terminate = sessionsService.terminateSession('session-race', TEST_TERMINATION);
    await waitFor(() => terminalIO.destroyExpectedSession.mock.calls.length === 1);

    let restartSettled = false;
    const restart = facade.restart(AGENT_ID, PROJECT_ID).then((result) => {
      restartSettled = true;
      return result;
    });
    for (let tick = 0; tick < 5; tick += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    // While the stop/reset transaction is parked, the restart replacement is
    // blocked behind the agent lock: no replacement terminal, no durable row
    // change, and no lifecycle event from either operation.
    expect(restartSettled).toBe(false);
    expect(terminalIO.createEmptySession).not.toHaveBeenCalled();
    expect(readRows()).toEqual([
      { id: 'session-race', tmux_session_id: 'tmux-race', status: 'running' },
    ]);
    expect(eventsService.publish).not.toHaveBeenCalled();

    release();
    await held;
    await terminate;
    const replacement = await restart;

    // The parked reset committed with the stop before the replacement could
    // start: the old row is stopped, the agent's settled unlogged rows are
    // gone, and the replacement is running on a fresh terminal.
    expect(replacement.id).not.toBe('session-race');
    expect(readRows()).toEqual(
      expect.arrayContaining([
        { id: 'session-race', tmux_session_id: 'tmux-race', status: 'stopped' },
        { id: replacement.id, tmux_session_id: expect.any(String), status: 'running' },
      ]),
    );
    expect(sqlite.prepare(`SELECT id FROM epic_time_segments ORDER BY id`).all()).toEqual([]);
    expect(
      sqlite
        .prepare(`SELECT last_activity_at FROM epic_time_session_watermarks WHERE session_id = ?`)
        .get('session-race'),
    ).toEqual({ last_activity_at: '2026-01-01T00:00:16.000Z' });
    const eventNames = eventsService.publish.mock.calls.map(([name]) => name);
    expect(eventNames.indexOf('session.stopped')).toBeLessThan(
      eventNames.indexOf('session.started'),
    );

    // Fresh activity on the replacement accumulates normally and survives a
    // full sweep: the completed reset can never touch the new time.
    const T3 = '2026-01-01T00:01:20.000Z';
    const T4 = '2026-01-01T00:01:22.000Z';
    sqlite
      .prepare(
        `UPDATE sessions
         SET started_at = ?, last_activity_at = ?, busy_since = ?, activity_state = 'busy',
             updated_at = ?
         WHERE id = ?`,
      )
      .run('2026-01-01T00:00:10.000Z', T4, T3, T4, replacement.id);
    await store.reconcileSession(replacement.id, activation.trackingStartedAt, new Date(T4));
    for (const sessionId of store.listReconciliationSessionIds(activation.trackingStartedAt)) {
      await store.reconcileSession(sessionId, activation.trackingStartedAt, new Date(T4));
    }
    await store.processTeamBatches('epic-time-accounting', new Date(T4));

    expect(
      sqlite
        .prepare(
          `SELECT agent_id_snapshot, epic_id, closed_at, duration_ms FROM epic_time_segments`,
        )
        .all(),
    ).toEqual([{ agent_id_snapshot: AGENT_ID, epic_id: null, closed_at: null, duration_ms: 2000 }]);
    expect(
      sqlite
        .prepare(`SELECT last_activity_at FROM epic_time_session_watermarks WHERE session_id = ?`)
        .get('session-race'),
    ).toEqual({ last_activity_at: '2026-01-01T00:00:16.000Z' });
  });
});
