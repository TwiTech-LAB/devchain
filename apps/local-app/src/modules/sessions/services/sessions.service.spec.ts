const mockSessionsLogger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
};

jest.mock('../../../common/logging/logger', () => ({
  createLogger: jest.fn(() => mockSessionsLogger),
}));

import { SessionRowStore } from '../../storage/sessions/session-row.store';
import { SessionsService } from './sessions.service';
import { SessionStepStore } from './session-step.store';
import { PendingAskUserQuestionService } from '../../hooks/services/pending-ask-user-question.service';
import { ForbiddenError, NotFoundError, ValidationError } from '../../../common/errors/error-types';
import type { StorageService } from '../../storage/interfaces/storage.interface';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { PtyService } from '../../terminal/services/pty.service';
import type { PreflightService } from '../../core/services/preflight.service';
import type { ProviderMcpEnsureService } from '../../providers/services/provider-mcp-ensure.service';
import type { EventsService } from '../../events/services/events.service';
import { CliForegroundExecutor } from '../../terminal/services/process-executor/fake-process-executor';
import { HumanPromptStateService } from '../../terminal/services/human-prompt-state.service';
import { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import type { HooksConfigService } from '../../hooks/services/hooks-config.service';
import type { ProviderAdapterFactory } from '../../providers/adapters/provider-adapter.factory';
import { SessionCoordinatorService } from './session-coordinator.service';
import { TerminalSessionRegistry } from '../../terminal/services/terminal-session/terminal-session-registry';
import type { RuntimeContextCaptureService } from '../../runtime-context-capture/runtime-context-capture.service';
import { SessionTerminalRuntimeService } from '../../session-terminal-runtime/session-terminal-runtime.service';
import type { EpicTimeStore } from '../../epic-time/services/epic-time.store';

const TEST_TERMINATION = { source: 'web-api' as const, reason: 'user-requested' as const };

describe('SessionsService', () => {
  let storage: {
    getAgent: jest.Mock;
    getProject: jest.Mock;
    getEpic: jest.Mock;
    getAgentProfile: jest.Mock;
    getProvider: jest.Mock;
    getPrompt: jest.Mock;
    getInitialSessionPrompt: jest.Mock;
    getFeatureFlags: jest.Mock;
    listProfileProviderConfigsByProfile: jest.Mock;
    getProfileProviderConfig: jest.Mock;
    listAgents: jest.Mock;
  };
  let ptyService: { startStreaming: jest.Mock; stopStreaming: jest.Mock };
  let eventsService: { publish: jest.Mock };
  let mockTerminalIO: {
    checkSession: jest.Mock;
    createEmptySession: jest.Mock;
    setAlternateScreen: jest.Mock;
    destroySession: jest.Mock;
    destroyExpectedSession: jest.Mock;
    typeCommand: jest.Mock;
    waitForOutput: jest.Mock;
    deliver: jest.Mock;
    deliverImmediate: jest.Mock;
    sendControl: jest.Mock;
  };
  let sqlitePrepare: jest.Mock;
  let sqliteExec: jest.Mock;
  let insertRunMock: jest.Mock;
  let providerAdapterFactory: {
    getAdapter: jest.Mock;
    getRuntimePromptBehaviorForAgent: jest.Mock;
  };
  let terminalSessionRegistry: {
    create: jest.Mock;
    bind: jest.Mock;
    dispose: jest.Mock;
    get: jest.Mock;
  };
  let runtimeContextCapture: { clear: jest.Mock };
  let claudeLaunchSettings: { cleanupSessionSync: jest.Mock };
  let codexPluginProfiles: { cleanupSession: jest.Mock; reconcileStartup: jest.Mock };
  let service: SessionsService;
  let pendingQuestions: PendingAskUserQuestionService;
  let sessionSteps: SessionStepStore;

  beforeEach(() => {
    jest.clearAllMocks();

    storage = {
      getAgent: jest.fn(),
      getProject: jest.fn(),
      getEpic: jest.fn(),
      getAgentProfile: jest.fn(),
      getProvider: jest.fn(),
      getPrompt: jest.fn(),
      getInitialSessionPrompt: jest.fn().mockResolvedValue(null),
      getFeatureFlags: jest.fn().mockReturnValue({}),
      listProfileProviderConfigsByProfile: jest.fn().mockResolvedValue([]),
      getProfileProviderConfig: jest.fn(),
      listAgents: jest.fn().mockResolvedValue({ items: [] }),
    };

    ptyService = {
      startStreaming: jest.fn().mockResolvedValue(undefined),
      stopStreaming: jest.fn(),
    };

    eventsService = {
      publish: jest.fn().mockResolvedValue('event-log-id'),
    };

    mockTerminalIO = {
      checkSession: jest.fn().mockResolvedValue('gone'),
      createEmptySession: jest.fn().mockResolvedValue({ name: 'tmux-session' }),
      setAlternateScreen: jest.fn().mockResolvedValue(undefined),
      destroySession: jest.fn().mockResolvedValue(undefined),
      destroyExpectedSession: jest.fn().mockResolvedValue({ outcome: 'destroyed' }),
      typeCommand: jest.fn().mockResolvedValue(undefined),
      waitForOutput: jest.fn().mockResolvedValue(true),
      deliver: jest.fn().mockResolvedValue({ confirmed: true, nonce: 'abc1234', retryCount: 0 }),
      deliverImmediate: jest
        .fn()
        .mockResolvedValue({ confirmed: true, nonce: 'abc1234', retryCount: 0 }),
      sendControl: jest.fn().mockResolvedValue(undefined),
    };

    insertRunMock = jest.fn();
    sqlitePrepare = jest
      .fn()
      .mockReturnValue({ run: insertRunMock, get: jest.fn(), all: jest.fn().mockReturnValue([]) });
    sqliteExec = jest.fn();

    const dbMock = {
      session: {
        client: {
          prepare: sqlitePrepare,
          exec: sqliteExec,
        },
      },
    } as unknown as BetterSQLite3Database;

    providerAdapterFactory = {
      getAdapter: jest.fn().mockReturnValue({ providerName: 'claude' }),
      getRuntimePromptBehaviorForAgent: jest.fn().mockResolvedValue({}),
    };

    terminalSessionRegistry = {
      create: jest.fn().mockReturnValue({}),
      bind: jest.fn(),
      dispose: jest.fn(),
      get: jest.fn().mockReturnValue(undefined),
    };
    runtimeContextCapture = { clear: jest.fn() };
    claudeLaunchSettings = { cleanupSessionSync: jest.fn() };
    codexPluginProfiles = {
      cleanupSession: jest.fn().mockResolvedValue(undefined),
      reconcileStartup: jest.fn().mockResolvedValue(undefined),
    };

    pendingQuestions = new PendingAskUserQuestionService();
    sessionSteps = new SessionStepStore();
    service = new SessionsService(
      dbMock,
      storage as unknown as StorageService,
      mockTerminalIO as unknown as TerminalIOService,
      ptyService as unknown as PtyService,
      {} as unknown as PreflightService,
      {} as unknown as ProviderMcpEnsureService,
      {
        withAgentLock: jest.fn().mockImplementation((_id: string, fn: () => unknown) => fn()),
      } as unknown as SessionCoordinatorService,
      {} as unknown as HooksConfigService,
      providerAdapterFactory as unknown as ProviderAdapterFactory,
      eventsService as unknown as EventsService,
      terminalSessionRegistry as unknown as TerminalSessionRegistry,
      new SessionTerminalRuntimeService(
        dbMock,
        providerAdapterFactory as unknown as ProviderAdapterFactory,
        runtimeContextCapture as unknown as RuntimeContextCaptureService,
        claudeLaunchSettings as never,
        codexPluginProfiles as never,
        { cleanupSession: jest.fn().mockResolvedValue(undefined) } as never,
        new SessionRowStore(dbMock),
      ),
      {
        readActivationSettings: jest
          .fn()
          .mockReturnValue({ trackingStartedAt: null, idleTimeoutMs: 30_000 }),
        runTerminationResetSync: jest.fn(),
      } as unknown as EpicTimeStore,
      { listRemoteOwnedProjectIds: () => [] } as never,
      new SessionRowStore(dbMock),
      pendingQuestions,
      sessionSteps,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('terminateSession', () => {
    it('terminates a running session and broadcasts events', async () => {
      const runningRow = {
        id: 'session-1',
        epic_id: null,
        agent_id: 'agent-1',
        tmux_session_id: 'tmux-session',
        status: 'running',
        started_at: '2024-01-01T00:00:00.000Z',
        ended_at: null,
        last_activity_at: null,
        activity_state: null,
        busy_since: null,
        transcript_path: null,
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
      };

      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn().mockReturnValue(runningRow),
        all: jest.fn().mockReturnValue([]),
      });

      await service.terminateSession('session-1', TEST_TERMINATION);

      expect(ptyService.stopStreaming).toHaveBeenCalledWith('session-1');
      expect(terminalSessionRegistry.dispose).toHaveBeenCalledWith('session-1');
      expect(runtimeContextCapture.clear).toHaveBeenCalledWith('session-1');
      expect(claudeLaunchSettings.cleanupSessionSync).toHaveBeenCalledWith('session-1');
      expect(mockTerminalIO.destroyExpectedSession).toHaveBeenCalledWith(
        { name: 'tmux-session' },
        { onUnknownError: 'rearm', sessionId: 'session-1' },
      );
      expect(mockTerminalIO.checkSession).not.toHaveBeenCalled();
      expect(eventsService.publish).toHaveBeenCalledWith('session.stopped', {
        sessionId: 'session-1',
        ...TEST_TERMINATION,
      });
      expect(eventsService.publish).toHaveBeenCalledWith(
        'session.presence.changed',
        expect.objectContaining({ agentId: 'agent-1', online: false, sessionId: null }),
      );
    });

    it('treats missing session as already terminated', async () => {
      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn().mockReturnValue(undefined),
        all: jest.fn().mockReturnValue([]),
      });

      await service.terminateSession('nonexistent', TEST_TERMINATION);
      expect(mockTerminalIO.destroyExpectedSession).not.toHaveBeenCalled();
      expect(runtimeContextCapture.clear).not.toHaveBeenCalled();
    });

    it('treats stopped session as success but still disposes stale in-memory state', async () => {
      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn().mockReturnValue({
          id: 'session-1',
          status: 'stopped',
          agent_id: null,
          tmux_session_id: null,
        }),
        all: jest.fn().mockReturnValue([]),
      });

      await service.terminateSession('session-1', TEST_TERMINATION);

      expect(mockTerminalIO.destroyExpectedSession).not.toHaveBeenCalled();
      expect(ptyService.stopStreaming).toHaveBeenCalledWith('session-1');
      expect(terminalSessionRegistry.dispose).toHaveBeenCalledWith('session-1');
      expect(runtimeContextCapture.clear).toHaveBeenCalledWith('session-1');
      expect(claudeLaunchSettings.cleanupSessionSync).toHaveBeenCalledWith('session-1');
    });

    it('does not dismantle a terminal row when its exact tmux destroy is unknown', async () => {
      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn().mockReturnValue({
          id: 'session-terminal',
          status: 'failed',
          agent_id: 'agent-1',
          tmux_session_id: 'tmux-survivor',
        }),
        all: jest.fn().mockReturnValue([]),
      });
      mockTerminalIO.destroyExpectedSession.mockResolvedValue({
        outcome: 'unknown-error',
        error: new Error('permission denied'),
      });

      await expect(service.terminateSession('session-terminal', TEST_TERMINATION)).rejects.toThrow(
        'permission denied',
      );

      expect(mockTerminalIO.destroyExpectedSession).toHaveBeenCalledWith(
        { name: 'tmux-survivor' },
        { onUnknownError: 'retire' },
      );
      expect(ptyService.stopStreaming).not.toHaveBeenCalled();
      expect(terminalSessionRegistry.dispose).not.toHaveBeenCalled();
      expect(runtimeContextCapture.clear).not.toHaveBeenCalled();
      expect(codexPluginProfiles.cleanupSession).not.toHaveBeenCalled();
    });

    it('completes running termination when exact tmux absence is authoritative', async () => {
      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn().mockReturnValue({
          id: 'session-absent',
          status: 'running',
          agent_id: 'agent-1',
          tmux_session_id: 'tmux-absent',
          transcript_path: null,
        }),
        all: jest.fn().mockReturnValue([]),
      });
      mockTerminalIO.destroyExpectedSession.mockResolvedValue({ outcome: 'known-absent' });

      await service.terminateSession('session-absent', TEST_TERMINATION);

      expect(insertRunMock).toHaveBeenCalledWith(
        'stopped',
        expect.any(String),
        null,
        expect.any(String),
        'session-absent',
      );
      expect(eventsService.publish).toHaveBeenCalledWith('session.stopped', {
        sessionId: 'session-absent',
        ...TEST_TERMINATION,
      });
      expect(mockTerminalIO.checkSession).not.toHaveBeenCalled();
    });

    it('dispose is called after stopStreaming in terminateSession', async () => {
      const runningRow = {
        id: 'session-y',
        epic_id: null,
        agent_id: null,
        tmux_session_id: null,
        status: 'running',
        started_at: '2024-01-01T00:00:00.000Z',
        ended_at: null,
        last_activity_at: null,
        activity_state: null,
        busy_since: null,
        transcript_path: null,
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
      };

      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn().mockReturnValue(runningRow),
        all: jest.fn().mockReturnValue([]),
      });

      const callOrder: string[] = [];
      ptyService.stopStreaming.mockImplementation(() => {
        callOrder.push('stopStreaming');
      });
      terminalSessionRegistry.dispose.mockImplementation(() => {
        callOrder.push('dispose');
      });

      await service.terminateSession('session-y', TEST_TERMINATION);

      expect(callOrder).toEqual(['stopStreaming', 'dispose']);
    });

    it('leaves the running row and all runtime artifacts intact when destroy fails', async () => {
      const runningRow = {
        id: 'session-failure',
        epic_id: null,
        agent_id: 'agent-1',
        tmux_session_id: 'tmux-session',
        status: 'running',
        started_at: '2024-01-01T00:00:00.000Z',
        ended_at: null,
        last_activity_at: null,
        activity_state: null,
        busy_since: null,
        transcript_path: null,
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
      };
      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn().mockReturnValue(runningRow),
        all: jest.fn().mockReturnValue([]),
      });
      mockTerminalIO.destroyExpectedSession.mockResolvedValue({
        outcome: 'unknown-error',
        error: new Error('unclassified tmux failure'),
      });

      await expect(service.terminateSession('session-failure', TEST_TERMINATION)).rejects.toThrow(
        'unclassified tmux failure',
      );

      expect(insertRunMock).not.toHaveBeenCalled();
      expect(ptyService.stopStreaming).not.toHaveBeenCalled();
      expect(terminalSessionRegistry.dispose).not.toHaveBeenCalled();
      expect(runtimeContextCapture.clear).not.toHaveBeenCalled();
      expect(claudeLaunchSettings.cleanupSessionSync).not.toHaveBeenCalled();
      expect(codexPluginProfiles.cleanupSession).not.toHaveBeenCalled();
      expect(eventsService.publish).not.toHaveBeenCalled();
    });

    // Service coverage uses the real artifact orchestrator to prove already-stopped cleanup stays successful.
    it('succeeds and logs the warning when Codex cleanup fails for an already-stopped session', async () => {
      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn().mockReturnValue({
          id: 'already-stopped-cleanup',
          status: 'stopped',
          agent_id: 'agent-1',
          tmux_session_id: 'tmux-stopped',
        }),
        all: jest.fn().mockReturnValue([]),
      });
      codexPluginProfiles.cleanupSession.mockRejectedValue(new Error('cleanup failed'));

      await service.terminateSession('already-stopped-cleanup', TEST_TERMINATION);

      expect(ptyService.stopStreaming).toHaveBeenCalledWith('already-stopped-cleanup');
      expect(terminalSessionRegistry.dispose).toHaveBeenCalledWith('already-stopped-cleanup');
      expect(claudeLaunchSettings.cleanupSessionSync).toHaveBeenCalledWith(
        'already-stopped-cleanup',
      );
      expect(mockSessionsLogger.warn).toHaveBeenCalledWith(
        { sessionId: 'already-stopped-cleanup', errorCode: 'CODEX_PROFILE_CLEANUP_FAILED' },
        'Failed to clean Codex profile lifecycle after session termination',
      );
      expect(insertRunMock).not.toHaveBeenCalled();
      expect(eventsService.publish).not.toHaveBeenCalled();
    });

    it('persists stopped state when post-destroy Codex cleanup fails', async () => {
      // Service-unit coverage is the cheapest layer: the regression is the
      // ordering of one mocked artifact side effect before the durable UPDATE.
      const sessionId = 'session-cleanup-failure';
      const sensitivePath = '/private/machine/path/codex-lifecycle';
      const runningRow = {
        id: sessionId,
        epic_id: null,
        agent_id: 'agent-1',
        tmux_session_id: 'tmux-session',
        status: 'running',
        started_at: '2024-01-01T00:00:00.000Z',
        ended_at: null,
        last_activity_at: null,
        activity_state: null,
        busy_since: null,
        transcript_path: null,
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
      };
      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn().mockReturnValue(runningRow),
        all: jest.fn().mockReturnValue([]),
      });
      codexPluginProfiles.cleanupSession.mockRejectedValue(
        Object.assign(new Error('cleanup lock unavailable'), {
          code: 'EACCES',
          path: sensitivePath,
        }),
      );

      await expect(service.terminateSession(sessionId, TEST_TERMINATION)).resolves.toBeUndefined();

      expect(mockTerminalIO.destroyExpectedSession).toHaveBeenCalledWith(
        { name: 'tmux-session' },
        { onUnknownError: 'rearm', sessionId },
      );
      expect(insertRunMock).toHaveBeenCalledWith(
        'stopped',
        expect.any(String),
        null,
        expect.any(String),
        sessionId,
      );
      expect(eventsService.publish).toHaveBeenCalledWith('session.stopped', {
        sessionId,
        ...TEST_TERMINATION,
      });
      expect(mockSessionsLogger.warn).toHaveBeenCalledWith(
        {
          sessionId,
          errorCode: 'CODEX_PROFILE_CLEANUP_FAILED',
        },
        'Failed to clean Codex profile lifecycle after session termination',
      );
      expect(JSON.stringify(mockSessionsLogger.warn.mock.calls)).not.toContain(sensitivePath);
    });
  });

  describe('getSession', () => {
    it('returns session when found', () => {
      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn().mockReturnValue({
          id: 'session-1',
          epic_id: 'epic-1',
          agent_id: 'agent-1',
          tmux_session_id: 'tmux-1',
          status: 'running',
          started_at: '2024-01-01T00:00:00.000Z',
          ended_at: null,
          last_activity_at: null,
          activity_state: null,
          busy_since: null,
          transcript_path: null,
          created_at: '2024-01-01T00:00:00.000Z',
          updated_at: '2024-01-01T00:00:00.000Z',
        }),
        all: jest.fn().mockReturnValue([]),
      });

      const session = service.getSession('session-1');
      expect(session).not.toBeNull();
      expect(session!.id).toBe('session-1');
      expect(session!.epicId).toBe('epic-1');
      expect(session!.agentId).toBe('agent-1');
      expect(session!.status).toBe('running');
    });

    it('returns null when session not found', () => {
      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn().mockReturnValue(undefined),
        all: jest.fn().mockReturnValue([]),
      });

      const session = service.getSession('nonexistent');
      expect(session).toBeNull();
    });
  });

  describe('injectTextIntoSession', () => {
    function mockSessionRow(overrides: Record<string, unknown> = {}) {
      return {
        id: 'session-1',
        epic_id: null,
        agent_id: 'agent-1',
        tmux_session_id: 'tmux-1',
        status: 'running',
        started_at: '2024-01-01T00:00:00Z',
        ended_at: null,
        last_activity_at: null,
        activity_state: null,
        busy_since: null,
        transcript_path: null,
        created_at: '2024-01-01T00:00:00Z',
        updated_at: '2024-01-01T00:00:00Z',
        ...overrides,
      };
    }

    it('throws NotFoundException when session not found', async () => {
      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn().mockReturnValue(undefined),
        all: jest.fn().mockReturnValue([]),
      });

      await expect(service.injectTextIntoSession('nonexistent', 'hello')).rejects.toThrow(
        'Session not found',
      );
    });

    it.each([{ status: 'stopped' }, { tmux_session_id: null }])(
      'rejects text injection for %j',
      async (overrides) => {
        sqlitePrepare.mockReturnValue({
          run: insertRunMock,
          get: jest.fn().mockReturnValue(mockSessionRow(overrides)),
          all: jest.fn().mockReturnValue([]),
        });
        await expect(service.injectTextIntoSession('session-1', 'hello')).rejects.toThrow(
          ValidationError,
        );
      },
    );

    it.each(['agent-1', null])(
      'rejects injection into %s after an interrupted paste on its pane',
      async (agentId) => {
        sqlitePrepare.mockReturnValue({
          run: insertRunMock,
          get: jest.fn().mockReturnValue(mockSessionRow({ agent_id: agentId })),
        });
        providerAdapterFactory.getRuntimePromptBehaviorForAgent.mockResolvedValue({
          postPasteDelayMs: 0,
        });
        const executor = new CliForegroundExecutor();
        const terminal = new TerminalIOService(
          executor,
          {} as never,
          new HumanPromptStateService(),
          {} as never,
        );
        mockTerminalIO.deliver.mockImplementation(terminal.deliver.bind(terminal));
        mockTerminalIO.deliverImmediate.mockImplementation(
          terminal.deliverImmediate.bind(terminal),
        );
        executor.enqueueResponse({ type: 'success' }, { type: 'failure', exitCode: 1 });
        try {
          await expect(
            terminal.deliverImmediate({ name: 'tmux-1' }, 'earlier', { postPasteDelayMs: 0 }),
          ).rejects.toThrow('paste');
          await expect(service.injectTextIntoSession('session-1', 'later')).rejects.toMatchObject({
            name: 'InterruptedPasteError',
          });
          expect(
            executor.calls.filter((c) => c.argv[1] === 'paste-buffer').map((c) => c.argv.at(-1)),
          ).toEqual(['%42']);
          expect(executor.calls.some((c) => c.argv[1] === 'send-keys')).toBe(false);
        } finally {
          await terminal.beforeApplicationShutdown();
        }
      },
    );

    it.each([1500, undefined])('threads provider post-paste delay %s', async (delay) => {
      providerAdapterFactory.getRuntimePromptBehaviorForAgent.mockResolvedValue({
        postPasteDelayMs: delay,
      });
      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn().mockReturnValue(mockSessionRow()),
      });

      await service.injectTextIntoSession('session-1', 'hello');

      expect(providerAdapterFactory.getRuntimePromptBehaviorForAgent).toHaveBeenCalledWith(
        'agent-1',
      );
      const pasteCall = mockTerminalIO.deliver.mock.calls[0];
      expect(pasteCall[2]).toHaveProperty('postPasteDelayMs', delay);
    });

    it('skips factory call when session has no agentId', async () => {
      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn().mockReturnValue(mockSessionRow({ agent_id: null })),
      });

      await service.injectTextIntoSession('session-1', 'hello');

      expect(providerAdapterFactory.getRuntimePromptBehaviorForAgent).not.toHaveBeenCalled();
      const pasteCall = mockTerminalIO.deliverImmediate.mock.calls[0];
      expect(pasteCall[2]?.postPasteDelayMs).toBeUndefined();
    });
  });

  describe('getAgentPresence', () => {
    it('returns presence map for agents with sessions', async () => {
      storage.listAgents.mockResolvedValue({
        items: [
          { id: 'agent-1', name: 'Agent 1' },
          { id: 'agent-2', name: 'Agent 2' },
        ],
      });

      // No running sessions
      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn().mockReturnValue(undefined),
        all: jest.fn().mockReturnValue([]),
      });

      const presenceMap = await service.getAgentPresence('project-1');

      expect(presenceMap.get('agent-1')).toEqual({ online: false });
      expect(presenceMap.get('agent-2')).toEqual({ online: false });
    });

    it('returns null idleSince for a stored session without live presence', async () => {
      const storedSession = {
        id: 'session-1',
        epic_id: null,
        agent_id: 'agent-1',
        tmux_session_id: null,
        status: 'running',
        started_at: '2026-07-18T10:00:00.000Z',
        ended_at: null,
        last_activity_at: '2026-07-18T10:01:00.000Z',
        activity_state: 'idle',
        busy_since: null,
        transcript_path: null,
        name: null,
        created_at: '2026-07-18T10:00:00.000Z',
        updated_at: '2026-07-18T10:01:00.000Z',
      };
      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn().mockReturnValue(undefined),
        all: jest.fn().mockReturnValue([storedSession]),
      });

      const presenceMap = await service.getAgentPresence();

      expect(presenceMap.get('agent-1')).toMatchObject({
        online: true,
        sessionId: 'session-1',
        activityState: 'idle',
        idleSince: null,
        currentActivityTitle: null,
      });

      const preparedSql = sqlitePrepare.mock.calls.map(([sql]) => String(sql));
      expect(preparedSql).toHaveLength(1);
      expect(preparedSql.join('\n')).not.toMatch(/chat_activities|chat_threads/);
    });

    // Layer: backend unit. The terminal registry and the stored row are the two sources of
    // one presence entry; mocked values for both show which field reads which source.
    it.each([
      {
        name: 'a Codex status heading before any ordinary tool call',
        stored: { activity_state: 'busy', busy_since: '2026-07-18T10:01:00.000Z' },
        terminal: { busySince: null, idleSince: null },
        heading: 'Checking the layout',
        expected: {
          currentActivityTitle: 'Checking the layout',
          recentSteps: [],
        },
      },
      {
        name: 'a quiet tool run: the stored turn is busy, the terminal timer says idle',
        stored: { activity_state: 'busy', busy_since: '2026-07-18T10:01:00.000Z' },
        terminal: { busySince: null, idleSince: Date.parse('2026-07-18T10:01:31.000Z') },
        expected: {
          activityState: 'idle',
          turnActivityState: 'busy',
          turnBusySince: '2026-07-18T10:01:00.000Z',
          currentActivityTitle: 'Running a command',
          recentSteps: ['Bash: Run tests', 'Read: package.json'],
        },
      },
      {
        name: 'output after a finished turn: the stored turn is idle, the terminal says busy',
        stored: { activity_state: 'idle', busy_since: null },
        terminal: { busySince: Date.parse('2026-07-18T10:02:00.000Z'), idleSince: null },
        expected: {
          activityState: 'busy',
          busySince: '2026-07-18T10:02:00.000Z',
          turnActivityState: 'idle',
          turnBusySince: null,
          currentActivityTitle: null,
          recentSteps: [],
        },
      },
      {
        name: 'a busy terminal with no stored turn state',
        stored: { activity_state: null, busy_since: null },
        terminal: { busySince: Date.parse('2026-07-18T10:02:00.000Z'), idleSince: null },
        expected: {
          activityState: 'busy',
          busySince: '2026-07-18T10:02:00.000Z',
          turnActivityState: null,
          currentActivityTitle: 'Running a command',
          recentSteps: ['Bash: Run tests', 'Read: package.json'],
        },
      },
    ])('reports activity and gates step labels for $name', async (row) => {
      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn().mockReturnValue(undefined),
        all: jest.fn().mockReturnValue([
          {
            id: 'session-1',
            epic_id: null,
            agent_id: 'agent-1',
            tmux_session_id: null,
            status: 'running',
            started_at: '2026-07-18T10:00:00.000Z',
            ended_at: null,
            last_activity_at: '2026-07-18T10:01:00.000Z',
            transcript_path: null,
            name: null,
            created_at: '2026-07-18T10:00:00.000Z',
            updated_at: '2026-07-18T10:01:00.000Z',
            ...row.stored,
          },
        ]),
      });
      terminalSessionRegistry.get.mockReturnValue({
        getActivityState: () => ({
          lastDataAt: Date.parse('2026-07-18T10:02:00.000Z'),
          ...row.terminal,
        }),
      });
      if (row.heading) {
        sessionSteps.replace('session-1', [], row.heading);
      } else {
        sessionSteps.replace('session-1', [
          { toolCallId: 'run', label: 'Bash: Run tests' },
          { toolCallId: 'read', label: 'Read: package.json' },
        ]);
      }

      expect((await service.getAgentPresence()).get('agent-1')).toMatchObject(row.expected);
    });

    // Layer: backend unit. The flag is a lookup in an in-memory store, so a real
    // PendingAskUserQuestionService with mocked SQL rows covers it without a database.
    it('flags a pending question until it is answered or the session stops', async () => {
      const runningRow = {
        id: 'session-1',
        epic_id: null,
        agent_id: 'agent-1',
        tmux_session_id: null,
        status: 'running',
        started_at: '2026-07-18T10:00:00.000Z',
        ended_at: null,
        last_activity_at: '2026-07-18T10:01:00.000Z',
        activity_state: 'busy',
        busy_since: '2026-07-18T10:01:00.000Z',
        transcript_path: null,
        name: null,
        created_at: '2026-07-18T10:00:00.000Z',
        updated_at: '2026-07-18T10:01:00.000Z',
      };
      const rows = jest.fn().mockReturnValue([runningRow]);
      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn().mockReturnValue(undefined),
        all: rows,
      });
      const ask = (toolUseId: string) =>
        pendingQuestions.set({
          projectId: 'project-1',
          agentId: 'agent-1',
          sessionId: 'session-1',
          claudeSessionId: 'claude-1',
          toolUseId,
          questions: [],
        });

      expect((await service.getAgentPresence()).get('agent-1')?.pendingQuestion).toBe(false);

      ask('tool-1');
      expect((await service.getAgentPresence()).get('agent-1')?.pendingQuestion).toBe(true);

      pendingQuestions.clearByToolUseId('session-1', 'tool-1', 'answered');
      expect((await service.getAgentPresence()).get('agent-1')?.pendingQuestion).toBe(false);

      ask('tool-2');
      pendingQuestions.onSessionStopped({ sessionId: 'session-1' } as never);
      rows.mockReturnValue([]);
      storage.listAgents.mockResolvedValue({ items: [{ id: 'agent-1', name: 'Agent 1' }] });
      expect((await service.getAgentPresence('project-1')).get('agent-1')).toEqual({
        online: false,
      });
      expect(pendingQuestions.hasPendingQuestion('session-1')).toBe(false);
    });
  });

  describe('listActiveSessions', () => {
    it('returns empty array when no running sessions', async () => {
      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn().mockReturnValue(undefined),
        all: jest.fn().mockReturnValue([]),
      });

      const sessions = await service.listActiveSessions();
      expect(sessions).toEqual([]);
    });

    it('returns stored running rows without probing or mutating runtime state', async () => {
      const orphanedRow = {
        id: 'session-1',
        epic_id: null,
        agent_id: 'agent-1',
        tmux_session_id: 'tmux-gone',
        status: 'running',
        started_at: '2024-01-01T00:00:00.000Z',
        ended_at: null,
        last_activity_at: null,
        activity_state: null,
        busy_since: null,
        transcript_path: null,
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
      };

      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn(),
        all: jest.fn().mockReturnValue([orphanedRow]),
      });

      const results = await Promise.all([
        service.listActiveSessions(),
        service.listActiveSessions(),
        service.listActiveSessions(),
      ]);

      expect(results).toEqual([
        [
          expect.objectContaining({
            id: 'session-1',
            status: 'running',
            tmuxSessionId: 'tmux-gone',
          }),
        ],
        [
          expect.objectContaining({
            id: 'session-1',
            status: 'running',
            tmuxSessionId: 'tmux-gone',
          }),
        ],
        [
          expect.objectContaining({
            id: 'session-1',
            status: 'running',
            tmuxSessionId: 'tmux-gone',
          }),
        ],
      ]);
      expect(mockTerminalIO.checkSession).not.toHaveBeenCalled();
      expect(mockTerminalIO.destroySession).not.toHaveBeenCalled();
      expect(insertRunMock).not.toHaveBeenCalled();
      expect(ptyService.stopStreaming).not.toHaveBeenCalled();
      expect(terminalSessionRegistry.dispose).not.toHaveBeenCalled();
      expect(runtimeContextCapture.clear).not.toHaveBeenCalled();
      expect(claudeLaunchSettings.cleanupSessionSync).not.toHaveBeenCalled();
      expect(codexPluginProfiles.cleanupSession).not.toHaveBeenCalled();
    });
  });

  describe('getActiveSessionForAgent', () => {
    it('returns session when agent has a running session', () => {
      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn().mockReturnValue({
          id: 'session-1',
          epic_id: null,
          agent_id: 'agent-1',
          tmux_session_id: 'tmux-1',
          status: 'running',
          started_at: '2024-01-01T00:00:00.000Z',
          ended_at: null,
          last_activity_at: null,
          activity_state: null,
          busy_since: null,
          transcript_path: null,
          created_at: '2024-01-01T00:00:00.000Z',
          updated_at: '2024-01-01T00:00:00.000Z',
        }),
        all: jest.fn().mockReturnValue([]),
      });

      const session = service.getActiveSessionForAgent('agent-1');
      expect(session).not.toBeNull();
      expect(session!.id).toBe('session-1');
    });

    it('returns null when agent has no running session', () => {
      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn().mockReturnValue(undefined),
        all: jest.fn().mockReturnValue([]),
      });

      const session = service.getActiveSessionForAgent('agent-1');
      expect(session).toBeNull();
    });
  });

  describe('updateName', () => {
    function mockForUpdateName(updatedRow: Record<string, unknown> | undefined, changes = 1) {
      const getMock = jest.fn().mockReturnValue(updatedRow);
      const runMock = jest.fn().mockReturnValue({ changes });
      sqlitePrepare.mockReturnValue({
        run: runMock,
        get: getMock,
        all: jest.fn().mockReturnValue([]),
      });
      return { runMock, getMock };
    }

    const baseRow = {
      id: 'session-1',
      epic_id: null,
      agent_id: 'agent-1',
      tmux_session_id: null,
      status: 'stopped',
      started_at: '2024-01-01T00:00:00.000Z',
      ended_at: '2024-01-01T01:00:00.000Z',
      last_activity_at: null,
      activity_state: null,
      busy_since: null,
      transcript_path: null,
      name: null,
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-01-01T00:00:00.000Z',
    };

    it('updates name and returns updated row with bumped updated_at', () => {
      const updatedRow = { ...baseRow, name: 'My Session', updated_at: '2024-06-01T00:00:00.000Z' };
      const { runMock } = mockForUpdateName(updatedRow);

      const result = service.updateName('session-1', 'My Session');

      expect(runMock).toHaveBeenCalled();
      expect(result.id).toBe('session-1');
      expect(result.name).toBe('My Session');
    });

    it('trims whitespace and stores trimmed name', () => {
      const updatedRow = { ...baseRow, name: 'My Session', updated_at: '2024-06-01T00:00:00.000Z' };
      const { runMock } = mockForUpdateName(updatedRow);

      service.updateName('session-1', '  My Session  ');

      const updateCall = runMock.mock.calls[0];
      expect(updateCall[0]).toBe('My Session');
    });

    it.each(['   ', null])('stores NULL for name %s', (name) => {
      const updatedRow = { ...baseRow, name: null, updated_at: '2024-06-01T00:00:00.000Z' };
      let callCount = 0;
      const getMock = jest.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) return baseRow;
        return updatedRow;
      });
      const runMock = jest.fn().mockReturnValue({ changes: 1 });
      sqlitePrepare.mockReturnValue({
        run: runMock,
        get: getMock,
        all: jest.fn().mockReturnValue([]),
      });

      const result = service.updateName('session-1', name);

      const updateCall = runMock.mock.calls[0];
      expect(updateCall[0]).toBeNull();
      expect(result.name).toBeNull();
    });

    it.each([
      { length: 121, valid: false },
      { length: 120, valid: true },
    ])('validates name length $length', ({ length, valid }) => {
      mockForUpdateName(valid ? { ...baseRow, name: 'a'.repeat(length) } : baseRow);
      const update = () => service.updateName('session-1', 'a'.repeat(length));
      if (valid) expect(update().name).toBe('a'.repeat(length));
      else expect(update).toThrow(ValidationError);
    });

    it('throws NotFoundError when session does not exist', () => {
      const runMock = jest.fn().mockReturnValue({ changes: 0 });
      sqlitePrepare.mockReturnValue({
        run: runMock,
        get: jest.fn().mockReturnValue(undefined),
        all: jest.fn().mockReturnValue([]),
      });

      expect(() => service.updateName('nonexistent', 'Name')).toThrow(NotFoundError);
    });
  });

  describe('hardDeleteRecord', () => {
    const stoppedRow = {
      id: 'session-1',
      epic_id: null,
      agent_id: 'agent-1',
      tmux_session_id: null,
      status: 'stopped',
      started_at: '2024-01-01T00:00:00.000Z',
      ended_at: '2024-01-01T01:00:00.000Z',
      last_activity_at: null,
      activity_state: null,
      busy_since: null,
      transcript_path: null,
      name: null,
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-01-01T00:00:00.000Z',
    };

    it('deletes session and invite rows in a transaction', async () => {
      const runMock = jest
        .fn()
        .mockReturnValueOnce(undefined) // DELETE invites
        .mockReturnValueOnce({ changes: 1 }); // DELETE sessions
      sqlitePrepare.mockReturnValue({
        run: runMock,
        get: jest.fn().mockReturnValue(stoppedRow),
        all: jest.fn().mockReturnValue([]),
      });

      const result = await service.hardDeleteRecord('session-1');

      expect(result).toEqual({ deleted: true });
      expect(sqliteExec).toHaveBeenCalledWith('BEGIN IMMEDIATE');
      expect(sqliteExec).toHaveBeenCalledWith('COMMIT');
      const preparedSqls = sqlitePrepare.mock.calls.map((c: unknown[]) => c[0]);
      expect(preparedSqls).toContain(
        'DELETE FROM chat_thread_session_invites WHERE session_id = ?',
      );
      expect(preparedSqls).toContain('DELETE FROM sessions WHERE id = ?');
    });

    it('returns { deleted: false } when session does not exist', async () => {
      const runMock = jest
        .fn()
        .mockReturnValueOnce(undefined) // DELETE invites
        .mockReturnValueOnce({ changes: 0 }); // DELETE sessions (no row)
      sqlitePrepare.mockReturnValue({
        run: runMock,
        get: jest.fn().mockReturnValue(undefined),
        all: jest.fn().mockReturnValue([]),
      });

      const result = await service.hardDeleteRecord('nonexistent');

      expect(result).toEqual({ deleted: false });
    });

    it('throws ValidationError when session is running', async () => {
      const runningRow = { ...stoppedRow, status: 'running' };
      sqlitePrepare.mockReturnValue({
        run: jest.fn(),
        get: jest.fn().mockReturnValue(runningRow),
        all: jest.fn().mockReturnValue([]),
      });

      await expect(service.hardDeleteRecord('session-1')).rejects.toThrow(ValidationError);
    });

    it('rolls back on error', async () => {
      sqlitePrepare.mockImplementation((sql: string) => {
        if (sql.includes('chat_thread_session_invites')) {
          return {
            run: jest.fn().mockImplementation(() => {
              throw new Error('DB error');
            }),
            get: jest.fn().mockReturnValue(stoppedRow),
            all: jest.fn().mockReturnValue([]),
          };
        }
        return {
          run: jest.fn(),
          get: jest.fn().mockReturnValue(stoppedRow),
          all: jest.fn().mockReturnValue([]),
        };
      });

      await expect(service.hardDeleteRecord('session-1')).rejects.toThrow('DB error');
      expect(sqliteExec).toHaveBeenCalledWith('BEGIN IMMEDIATE');
      expect(sqliteExec).toHaveBeenCalledWith('ROLLBACK');
      expect(sqliteExec).not.toHaveBeenCalledWith('COMMIT');
    });
  });

  describe('validateSessionInProject (shared rename/delete ownership guard)', () => {
    const sessionRow = {
      id: 'session-1',
      epic_id: null,
      agent_id: 'agent-1',
      tmux_session_id: null,
      status: 'stopped',
      started_at: '2024-01-01T00:00:00.000Z',
      ended_at: '2024-01-01T01:00:00.000Z',
      last_activity_at: null,
      activity_state: null,
      busy_since: null,
      transcript_path: null,
      name: null,
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-01-01T00:00:00.000Z',
    };

    function withSessionRow(row: unknown): void {
      sqlitePrepare.mockReturnValue({
        run: insertRunMock,
        get: jest.fn().mockReturnValue(row),
        all: jest.fn().mockReturnValue([]),
      });
    }

    it('returns the session when the agent belongs to the project', async () => {
      withSessionRow(sessionRow);
      storage.getAgent.mockResolvedValue({ id: 'agent-1', projectId: 'project-1' });

      const result = await service.validateSessionInProject('session-1', 'project-1');

      expect(result.id).toBe('session-1');
      expect(storage.getAgent).toHaveBeenCalledWith('agent-1');
    });

    it('throws NotFoundError when the session does not exist', async () => {
      withSessionRow(undefined);

      await expect(service.validateSessionInProject('missing', 'project-1')).rejects.toThrow(
        NotFoundError,
      );
      expect(storage.getAgent).not.toHaveBeenCalled();
    });

    it('throws ForbiddenError when the session has no agent', async () => {
      withSessionRow({ ...sessionRow, agent_id: null });

      await expect(service.validateSessionInProject('session-1', 'project-1')).rejects.toThrow(
        ForbiddenError,
      );
      expect(storage.getAgent).not.toHaveBeenCalled();
    });

    it('throws ForbiddenError when the agent belongs to another project', async () => {
      withSessionRow(sessionRow);
      storage.getAgent.mockResolvedValue({ id: 'agent-1', projectId: 'other-project' });

      await expect(service.validateSessionInProject('session-1', 'project-1')).rejects.toThrow(
        ForbiddenError,
      );
    });
  });
});

/**
 * Regression tests for nested lock deadlock prevention.
 *
 * These tests use a REAL SessionCoordinatorService (not mocked) to verify
 * that the lock behavior works correctly and doesn't cause deadlocks.
 *
 * Background: launchSession() wraps itself in withAgentLock(). Previously,
 * some callers also wrapped launchSession() with withAgentLock(), causing
 * nested non-reentrant locks -> deadlock. The fix removed outer locks from callers.
 */
describe('SessionCoordinatorService - nested lock deadlock regression', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  it('single lock completes without deadlock', async () => {
    const realCoordinator = new SessionCoordinatorService();
    const agentId = 'agent-single-lock';

    // This simulates what launchSession does - single lock around the operation
    const pending = realCoordinator.withAgentLock(agentId, async () => {
      // Simulate some async work
      await new Promise((resolve) => setTimeout(resolve, 10));
      return 'completed';
    });

    await jest.advanceTimersByTimeAsync(10);
    expect(await pending).toBe('completed');
  });

  it('demonstrates that nested locks on same agent cause deadlock (timeout test)', async () => {
    const realCoordinator = new SessionCoordinatorService();
    const agentId = 'agent-deadlock-test';

    // Simulate what would happen if launchSession() has internal lock
    // AND the caller also wraps with lock (the old buggy pattern)
    const innerOperation = async () => {
      // This simulates launchSession's internal withAgentLock
      return realCoordinator.withAgentLock(agentId, async () => {
        return 'inner-completed';
      });
    };

    // This is the problematic pattern: outer lock wrapping inner lock on same agent
    const nestedLockPromise = realCoordinator.withAgentLock(agentId, async () => {
      // The inner lock will wait for outer lock to release (which never happens)
      return innerOperation();
    });

    // Use Promise.race with a timeout to detect deadlock
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      setTimeout(() => resolve('timeout'), 500); // 500ms should be enough for non-deadlock
    });

    const resultPromise = Promise.race([nestedLockPromise, timeoutPromise]);
    await jest.advanceTimersByTimeAsync(500);
    const result = await resultPromise;

    // This SHOULD timeout because nested locks deadlock
    expect(result).toBe('timeout');
  }, 2000);

  it('sequential locks on same agent work correctly (no deadlock)', async () => {
    const realCoordinator = new SessionCoordinatorService();
    const agentId = 'agent-sequential-test';
    const results: string[] = [];

    // First lock
    await realCoordinator.withAgentLock(agentId, async () => {
      results.push('first');
    });

    // Second lock (after first completes) - should work fine
    await realCoordinator.withAgentLock(agentId, async () => {
      results.push('second');
    });

    expect(results).toEqual(['first', 'second']);
  });

  it('concurrent locks on different agents work correctly (no blocking)', async () => {
    const realCoordinator = new SessionCoordinatorService();
    const results: string[] = [];

    // Concurrent operations on different agents should not block each other
    const pending = Promise.all([
      realCoordinator.withAgentLock('agent-a', async () => {
        await new Promise((r) => setTimeout(r, 50));
        results.push('agent-a');
      }),
      realCoordinator.withAgentLock('agent-b', async () => {
        results.push('agent-b');
      }),
    ]);

    await jest.advanceTimersByTimeAsync(50);
    await pending;

    // agent-b should complete before agent-a (no blocking between different agents)
    expect(results).toEqual(['agent-b', 'agent-a']);
  });

  it('concurrent locks on same agent serialize correctly', async () => {
    const realCoordinator = new SessionCoordinatorService();
    const agentId = 'agent-concurrent-test';
    const results: string[] = [];

    // Two concurrent operations on same agent should serialize
    const pending = Promise.all([
      realCoordinator.withAgentLock(agentId, async () => {
        await new Promise((r) => setTimeout(r, 50));
        results.push('first');
      }),
      realCoordinator.withAgentLock(agentId, async () => {
        results.push('second');
      }),
    ]);

    await jest.advanceTimersByTimeAsync(50);
    await pending;

    // Even though second was started later, first should complete first due to serialization
    expect(results).toEqual(['first', 'second']);
  });
});
