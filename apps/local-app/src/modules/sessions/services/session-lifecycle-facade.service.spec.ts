import { SessionLifecycleFacade } from './session-lifecycle-facade.service';
import { ConflictError } from '../../../common/errors/error-types';
import type { SessionRuntime } from './session-runtime';
import type { SessionsService } from './sessions.service';
import { createProjectWriteGateStub } from '../../storage/write-gate/testing/project-write-gate.stub';
import { SessionCoordinatorService } from './session-coordinator.service';

function build() {
  const sessionRuntime = {
    launch: jest.fn().mockResolvedValue({ id: 'new-session' }),
    restore: jest.fn().mockResolvedValue({ id: 'restored-session' }),
    verifyAgentProvider: jest.fn().mockResolvedValue(undefined),
  } as unknown as jest.Mocked<Pick<SessionRuntime, 'launch' | 'restore' | 'verifyAgentProvider'>>;
  const sessionsService = {
    listActiveSessions: jest.fn().mockResolvedValue([]),
    terminateSession: jest.fn().mockResolvedValue(undefined),
    getAgentSessionHistory: jest.fn().mockResolvedValue({
      items: [],
      nextCursor: null,
      hasMore: false,
      total: 0,
    }),
    validateSessionInProject: jest.fn(),
    hardDeleteRecord: jest.fn().mockReturnValue({ deleted: true }),
    updateName: jest.fn().mockReturnValue({ id: 's1', name: 'New name' }),
  } as unknown as jest.Mocked<
    Pick<
      SessionsService,
      | 'listActiveSessions'
      | 'terminateSession'
      | 'getAgentSessionHistory'
      | 'validateSessionInProject'
      | 'hardDeleteRecord'
      | 'updateName'
    >
  >;
  const facade = new SessionLifecycleFacade(
    sessionRuntime as unknown as SessionRuntime,
    sessionsService as unknown as SessionsService,
    createProjectWriteGateStub() as never,
    new SessionCoordinatorService(),
    {
      advanceDisableFence: jest.fn(),
      discardPooledMessages: jest.fn().mockResolvedValue(0),
    } as never,
  );
  return { facade, sessionRuntime, sessionsService };
}

describe('SessionLifecycleFacade', () => {
  it.each([
    { options: undefined, source: 'mobile-rpc', expectedAgentId: undefined },
    {
      options: { source: 'team-management' as const },
      source: 'team-management',
      expectedAgentId: undefined,
    },
    {
      options: { source: 'team-management' as const, expectedAgentId: 'agent-1' },
      source: 'team-management',
      expectedAgentId: 'agent-1',
    },
  ])(
    'terminate delegates to SessionsService.terminateSession with source=$source and expected owner $expectedAgentId',
    async ({ options, source, expectedAgentId }) => {
      const { facade, sessionsService } = build();
      await facade.terminate('s1', options);
      expect(sessionsService.terminateSession).toHaveBeenCalledWith(
        's1',
        { source, reason: 'user-requested' },
        { expectedAgentId },
      );
    },
  );

  describe('restart (sequential terminate + launch)', () => {
    // Module-unit: the termination boundary verifies source attribution without running a CLI.
    it.each([
      { options: undefined, source: 'mobile-rpc' },
      { options: { source: 'team-management' as const }, source: 'team-management' },
    ])(
      'terminates the agent existing session with source=$source then launches a new one',
      async ({ options, source }) => {
        const { facade, sessionRuntime, sessionsService } = build();
        (sessionsService.listActiveSessions as jest.Mock).mockResolvedValue([
          { id: 'old-session', agentId: 'a1' },
          { id: 'other', agentId: 'a2' },
        ]);

        const restartProof = {
          providerId: 'provider-1',
          providerName: 'opencode',
          configuredBinPath: 'pane-cli',
          projectId: 'p1',
          projectRootPath: '/project',
          paneProof: {
            entry: '/pane-bin/pane-cli',
            path: '/pane-bin:/usr/bin',
            launchPaths: { runtimeRoot: '/runtime' },
          },
          version: { version: '1.0.12', contextKey: 'checked-context' },
        };
        sessionRuntime.verifyAgentProvider.mockResolvedValue(restartProof);
        const result = await facade.restart('a1', 'p1', options);

        expect(sessionsService.terminateSession).toHaveBeenCalledWith(
          'old-session',
          { source, reason: 'restart' },
          { expectedAgentId: 'a1', admit: expect.any(Function) },
        );
        expect(sessionRuntime.launch).toHaveBeenCalledWith(
          { agentId: 'a1', projectId: 'p1' },
          restartProof,
        );
        expect(result).toEqual({ id: 'new-session' });
      },
    );

    it('refuses before the terminate when the agent provider check fails', async () => {
      const { facade, sessionRuntime, sessionsService } = build();
      (sessionsService.listActiveSessions as jest.Mock).mockResolvedValue([
        { id: 'old-session', agentId: 'a1' },
      ]);
      sessionRuntime.verifyAgentProvider.mockRejectedValue(new Error('binary not accessible'));

      await expect(facade.restart('a1', 'p1')).rejects.toThrow('binary not accessible');

      expect(sessionRuntime.verifyAgentProvider).toHaveBeenCalledWith('a1', 'p1');
      expect(sessionsService.terminateSession).not.toHaveBeenCalled();
      expect(sessionRuntime.launch).not.toHaveBeenCalled();
    });

    it('launches even when no existing session is found', async () => {
      const { facade, sessionRuntime, sessionsService } = build();
      await facade.restart('a1', 'p1');
      expect(sessionsService.terminateSession).not.toHaveBeenCalled();
      expect(sessionRuntime.launch).toHaveBeenCalledWith(
        { agentId: 'a1', projectId: 'p1' },
        undefined,
      );
    });

    it('still launches when terminating the existing session fails (best-effort)', async () => {
      const { facade, sessionRuntime, sessionsService } = build();
      (sessionsService.listActiveSessions as jest.Mock).mockResolvedValue([
        { id: 'old-session', agentId: 'a1' },
      ]);
      (sessionsService.terminateSession as jest.Mock).mockRejectedValue(new Error('tmux gone'));

      const result = await facade.restart('a1', 'p1');

      expect(sessionRuntime.launch).toHaveBeenCalledWith(
        { agentId: 'a1', projectId: 'p1' },
        undefined,
      );
      expect(result).toEqual({ id: 'new-session' });
    });
  });

  describe('deleteSessionRecord', () => {
    it('runs the shared guard then deletes a non-running session record', async () => {
      const { facade, sessionsService } = build();
      (sessionsService.validateSessionInProject as jest.Mock).mockResolvedValue({
        id: 's1',
        status: 'stopped',
      });

      const result = await facade.deleteSessionRecord('s1', 'p1');

      expect(sessionsService.validateSessionInProject).toHaveBeenCalledWith('s1', 'p1');
      expect(sessionsService.hardDeleteRecord).toHaveBeenCalledWith('s1');
      expect(result).toEqual({ deleted: true });
    });

    it('throws ConflictError (STATUS_RUNNING) and does NOT delete a running session', async () => {
      const { facade, sessionsService } = build();
      (sessionsService.validateSessionInProject as jest.Mock).mockResolvedValue({
        id: 's1',
        status: 'running',
      });

      await expect(facade.deleteSessionRecord('s1', 'p1')).rejects.toMatchObject({
        code: 'conflict',
        details: { code: 'STATUS_RUNNING' },
      });
      await expect(facade.deleteSessionRecord('s1', 'p1')).rejects.toBeInstanceOf(ConflictError);
      expect(sessionsService.hardDeleteRecord).not.toHaveBeenCalled();
    });

    it('propagates the guard error (e.g. cross-project) without deleting', async () => {
      const { facade, sessionsService } = build();
      (sessionsService.validateSessionInProject as jest.Mock).mockRejectedValue(
        new Error('forbidden'),
      );

      await expect(facade.deleteSessionRecord('s1', 'p1')).rejects.toThrow('forbidden');
      expect(sessionsService.hardDeleteRecord).not.toHaveBeenCalled();
    });
  });

  describe('renameSession', () => {
    it('runs the shared guard then delegates to updateName (preserving null)', async () => {
      const { facade, sessionsService } = build();
      (sessionsService.validateSessionInProject as jest.Mock).mockResolvedValue({ id: 's1' });

      const result = await facade.renameSession('s1', 'p1', null);

      expect(sessionsService.validateSessionInProject).toHaveBeenCalledWith('s1', 'p1');
      expect(sessionsService.updateName).toHaveBeenCalledWith('s1', null);
      expect(result).toEqual({ id: 's1', name: 'New name' });
    });

    it('propagates the guard error without renaming', async () => {
      const { facade, sessionsService } = build();
      (sessionsService.validateSessionInProject as jest.Mock).mockRejectedValue(
        new Error('not found'),
      );

      await expect(facade.renameSession('s1', 'p1', 'X')).rejects.toThrow('not found');
      expect(sessionsService.updateName).not.toHaveBeenCalled();
    });
  });
});
