import { restartAgentAction, type RestartAgentResultData } from './restart-agent.action';
import type { ActionContext } from './action.interface';

describe('RestartAgentAction', () => {
  let mockContext: ActionContext;
  let mockSessionsService: {
    listActiveSessions: jest.Mock;
    terminateSession: jest.Mock;
  };
  let mockSessionRuntime: {
    launch: jest.Mock;
    restore: jest.Mock;
    verifyAgentProvider: jest.Mock;
  };
  let mockSessionCoordinator: {
    withAgentLock: jest.Mock;
  };
  let mockStorage: {
    getAgentByName: jest.Mock;
    getAgent: jest.Mock;
  };
  let mockLogger: {
    info: jest.Mock;
    debug: jest.Mock;
    error: jest.Mock;
  };

  beforeEach(() => {
    mockSessionsService = {
      listActiveSessions: jest.fn().mockResolvedValue([]),
      terminateSession: jest.fn().mockResolvedValue(undefined),
    };
    mockSessionRuntime = {
      launch: jest.fn().mockResolvedValue({ id: 'new-session-123' }),
      restore: jest.fn(),
      verifyAgentProvider: jest.fn().mockResolvedValue(undefined),
    };

    mockSessionCoordinator = {
      withAgentLock: jest.fn().mockImplementation(async (_agentId, fn) => fn()),
    };

    mockStorage = {
      getAgentByName: jest.fn().mockResolvedValue({
        id: 'resolved-agent-id',
        name: 'Test Agent',
        projectId: 'project-789',
      }),
      getAgent: jest.fn().mockImplementation(async (id: string) => ({
        id,
        projectId: 'project-789',
      })),
    };

    mockLogger = {
      info: jest.fn(),
      debug: jest.fn(),
      error: jest.fn(),
    };

    mockContext = {
      terminalIO: {} as ActionContext['terminalIO'],
      sessionsService: mockSessionsService as unknown as ActionContext['sessionsService'],
      sessionRuntime: mockSessionRuntime as unknown as ActionContext['sessionRuntime'],
      sessionCoordinator: mockSessionCoordinator as unknown as ActionContext['sessionCoordinator'],
      amd: {} as ActionContext['amd'],
      storage: mockStorage as unknown as ActionContext['storage'],
      teamsService: {} as ActionContext['teamsService'],
      sessionId: 'session-123',
      agentId: 'agent-456',
      projectId: 'project-789',
      tmuxSessionName: 'tmux-session-1',
      event: {
        eventName: 'terminal.watcher.triggered',
        projectId: 'project-789',
        agentId: 'agent-456',
        sessionId: 'session-123',
        occurredAt: new Date().toISOString(),
        payload: {
          watcherId: 'watcher-1',
          watcherName: 'Test Watcher',
          customEventName: 'test.event',
          sessionId: 'session-123',
          agentId: 'agent-456',
          agentName: 'Test Agent',
          projectId: 'project-789',
          viewportSnippet: 'test viewport',
          viewportHash: 'hash123',
          triggerCount: 1,
          triggeredAt: new Date().toISOString(),
        },
      },
      logger: mockLogger as unknown as ActionContext['logger'],
    };
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('action definition', () => {
    it('should have correct type', () => {
      expect(restartAgentAction.type).toBe('restart_agent');
    });

    it('should have agentName input', () => {
      const agentNameInput = restartAgentAction.inputs.find((i) => i.name === 'agentName');
      expect(agentNameInput).toBeDefined();
      expect(agentNameInput?.type).toBe('string');
      expect(agentNameInput?.required).toBe(false);
    });
  });

  describe('execute - agent resolution', () => {
    describe('resolution by agentName (highest priority)', () => {
      it('should resolve agent by name when agentName input is provided', async () => {
        const inputs = { agentName: 'MyAgent' };

        const result = await restartAgentAction.execute(mockContext, inputs);

        expect(mockStorage.getAgentByName).toHaveBeenCalledWith('project-789', 'MyAgent', 'main', {
          excludeDisabled: true,
        });
        expect(result.success).toBe(true);
        const data = result.data as RestartAgentResultData;
        expect(data.resolvedAgentId).toBe('resolved-agent-id');
        expect(data.resolvedBy).toBe('agentName');
      });

      it('does not find a disabled agent by name and restarts nothing', async () => {
        mockStorage.getAgentByName.mockImplementation(
          async (
            _projectId: string,
            _name: string,
            _scope: unknown,
            options?: { excludeDisabled?: boolean },
          ) => {
            if (options?.excludeDisabled) throw new Error('Agent not found');
            return { id: 'parked-agent', name: 'Parked', projectId: 'project-789', disabled: true };
          },
        );

        const result = await restartAgentAction.execute(mockContext, { agentName: 'Parked' });

        expect(result.success).toBe(false);
        expect(result.error).toContain('Agent not found');
        expect(mockStorage.getAgent).not.toHaveBeenCalled();
      });

      it('should return error when agent name is not found', async () => {
        mockStorage.getAgentByName.mockRejectedValue(new Error('Agent not found'));
        const inputs = { agentName: 'NonExistentAgent' };

        const result = await restartAgentAction.execute(mockContext, inputs);

        expect(result.success).toBe(false);
        expect(result.error).toContain('Agent not found');
        expect(result.error).toContain('NonExistentAgent');
      });

      it('should trim whitespace from agentName', async () => {
        const inputs = { agentName: '  MyAgent  ' };

        await restartAgentAction.execute(mockContext, inputs);

        expect(mockStorage.getAgentByName).toHaveBeenCalledWith('project-789', 'MyAgent', 'main', {
          excludeDisabled: true,
        });
      });
    });

    describe('legacy agentId input (ignored)', () => {
      it('should ignore agentId input and fall back to context agentId', async () => {
        const inputs = { agentId: 'direct-agent-id' };

        const result = await restartAgentAction.execute(mockContext, inputs);

        expect(mockStorage.getAgentByName).not.toHaveBeenCalled();
        expect(result.success).toBe(true);
        const data = result.data as RestartAgentResultData;
        expect(data.resolvedAgentId).toBe('agent-456');
        expect(data.resolvedBy).toBe('event');
      });
    });

    describe('resolution from event context (fallback)', () => {
      it('should return error when no agent can be resolved', async () => {
        mockContext.agentId = null;
        const inputs = {};

        const result = await restartAgentAction.execute(mockContext, inputs);

        expect(result.success).toBe(false);
        expect(result.error).toContain('No agent specified');
      });
    });
  });

  describe('execute - restart behavior', () => {
    it('should not use outer withAgentLock (launchSession handles locking internally)', async () => {
      const inputs = {};

      await restartAgentAction.execute(mockContext, inputs);

      // Action no longer wraps with withAgentLock - launchSession() has internal locking
      // This prevents deadlock from nested non-reentrant locks
      expect(mockSessionCoordinator.withAgentLock).not.toHaveBeenCalled();
    });

    it('should terminate existing session if one exists', async () => {
      mockSessionsService.listActiveSessions.mockResolvedValue([
        { id: 'existing-session', agentId: 'agent-456' },
      ]);
      const inputs = {};

      const result = await restartAgentAction.execute(mockContext, inputs);

      expect(mockSessionsService.terminateSession).toHaveBeenCalledWith(
        'existing-session',
        {
          source: 'subscriber',
          reason: 'restart',
        },
        { expectedAgentId: 'agent-456' },
      );
      expect(result.success).toBe(true);
      const data = result.data as RestartAgentResultData;
      expect(data.previousSessionId).toBe('existing-session');
    });

    it('should not terminate when no existing session', async () => {
      mockSessionsService.listActiveSessions.mockResolvedValue([]);
      const inputs = {};

      const result = await restartAgentAction.execute(mockContext, inputs);

      expect(mockSessionsService.terminateSession).not.toHaveBeenCalled();
      const data = result.data as RestartAgentResultData;
      expect(data.previousSessionId).toBeUndefined();
    });

    it('passes the restart proof when launching the new independent session', async () => {
      const restartProof = {
        providerId: 'provider-1',
        providerName: 'opencode',
        configuredBinPath: 'pane-cli',
        projectId: 'project-789',
        projectRootPath: '/project',
        paneProof: {
          entry: '/pane-bin/pane-cli',
          path: '/pane-bin:/usr/bin',
          launchPaths: { runtimeRoot: '/runtime' },
        },
        version: { version: '1.0.12', contextKey: 'checked-context' },
      };
      mockSessionRuntime.verifyAgentProvider.mockResolvedValueOnce(restartProof);

      await restartAgentAction.execute(mockContext, {});

      expect(mockSessionRuntime.launch).toHaveBeenCalledWith(
        { agentId: 'agent-456', projectId: 'project-789', options: { silent: true } },
        restartProof,
      );
    });
  });

  describe('execute - error handling', () => {
    it('should handle listActiveSessions errors', async () => {
      mockSessionsService.listActiveSessions.mockRejectedValue(new Error('DB connection lost'));
      const inputs = {};

      const result = await restartAgentAction.execute(mockContext, inputs);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Failed to restart agent');
      expect(result.error).toContain('DB connection lost');
    });

    it('should handle terminateSession errors', async () => {
      mockSessionsService.listActiveSessions.mockResolvedValue([
        { id: 'existing-session', agentId: 'agent-456' },
      ]);
      mockSessionsService.terminateSession.mockRejectedValue(new Error('Cannot terminate'));
      const inputs = {};

      const result = await restartAgentAction.execute(mockContext, inputs);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Failed to restart agent');
    });

    it('refuses before the terminate when the provider check fails, so the session keeps running', async () => {
      mockSessionsService.listActiveSessions.mockResolvedValue([
        { id: 'existing-session', agentId: 'agent-456' },
      ]);
      mockSessionRuntime.verifyAgentProvider.mockRejectedValue(
        new Error('Provider codex failed the binary check: codex binary not accessible'),
      );

      const result = await restartAgentAction.execute(mockContext, {});

      expect(mockSessionRuntime.verifyAgentProvider).toHaveBeenCalledWith(
        'agent-456',
        'project-789',
      );
      expect(mockSessionsService.terminateSession).not.toHaveBeenCalled();
      expect(mockSessionRuntime.launch).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
      expect(result.error).toContain('failed the binary check');
    });

    it('should handle launchSession errors', async () => {
      mockSessionRuntime.launch.mockRejectedValue(new Error('Failed to launch'));
      const inputs = {};

      const result = await restartAgentAction.execute(mockContext, inputs);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Failed to restart agent');
      expect(result.error).toContain('Failed to launch');
    });
  });

  describe('execute - result structure', () => {
    it('should return success with message when session was terminated', async () => {
      mockSessionsService.listActiveSessions.mockResolvedValue([
        { id: 'old-session', agentId: 'agent-456' },
      ]);
      mockSessionRuntime.launch.mockResolvedValue({ id: 'new-session' });
      const inputs = {};

      const result = await restartAgentAction.execute(mockContext, inputs);

      expect(result.success).toBe(true);
      expect(result.message).toContain('terminated session old-session');
      expect(result.message).toContain('launched new-session');
    });

    it('should return success with message when no previous session', async () => {
      mockSessionsService.listActiveSessions.mockResolvedValue([]);
      mockSessionRuntime.launch.mockResolvedValue({ id: 'new-session' });
      const inputs = {};

      const result = await restartAgentAction.execute(mockContext, inputs);

      expect(result.success).toBe(true);
      expect(result.message).toContain('launched session new-session');
      expect(result.message).not.toContain('terminated');
    });

    it('should return complete result data structure', async () => {
      mockSessionsService.listActiveSessions.mockResolvedValue([
        { id: 'prev-session', agentId: 'agent-456' },
      ]);
      mockSessionRuntime.launch.mockResolvedValue({ id: 'new-session' });
      const inputs = {};

      const result = await restartAgentAction.execute(mockContext, inputs);

      const data = result.data as RestartAgentResultData;
      expect(data).toEqual({
        resolvedAgentId: 'agent-456',
        previousSessionId: 'prev-session',
        newSessionId: 'new-session',
        resolvedBy: 'event',
      });
    });
  });

  describe('execute - edge cases', () => {
    it('should only terminate session for the target agent', async () => {
      mockSessionsService.listActiveSessions.mockResolvedValue([
        { id: 'session-other', agentId: 'other-agent' },
        { id: 'session-target', agentId: 'agent-456' },
        { id: 'session-another', agentId: 'another-agent' },
      ]);
      const inputs = {};

      await restartAgentAction.execute(mockContext, inputs);

      expect(mockSessionsService.terminateSession).toHaveBeenCalledTimes(1);
      expect(mockSessionsService.terminateSession).toHaveBeenCalledWith(
        'session-target',
        {
          source: 'subscriber',
          reason: 'restart',
        },
        { expectedAgentId: 'agent-456' },
      );
    });

    it('should handle empty agentName input', async () => {
      const inputs = { agentName: '' };

      const result = await restartAgentAction.execute(mockContext, inputs);

      // Falls back to context agentId
      expect(result.success).toBe(true);
      const data = result.data as RestartAgentResultData;
      expect(data.resolvedBy).toBe('event');
    });
  });

  describe('execute - project safety', () => {
    it('should refuse cross-project target from event context', async () => {
      mockContext.agentId = 'foreign-agent';
      mockStorage.getAgent.mockResolvedValue({ id: 'foreign-agent', projectId: 'other-project' });
      const inputs = {};

      const result = await restartAgentAction.execute(mockContext, inputs);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Refusing to restart agent from a different project');
      expect(mockSessionsService.terminateSession).not.toHaveBeenCalled();
      expect(mockSessionRuntime.launch).not.toHaveBeenCalled();
    });
  });
});
