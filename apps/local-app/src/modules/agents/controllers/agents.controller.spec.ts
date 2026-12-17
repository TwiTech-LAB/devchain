import { Test, TestingModule } from '@nestjs/testing';
import { AgentsController } from './agents.controller';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { ALL_PROJECT_ROWS } from '../../projects/helpers/project-list-options';
import { BadRequestException } from '@nestjs/common';
import { Agent, Provider, ProfileProviderConfig } from '../../storage/models/domain.models';

import { SessionsService } from '../../sessions/services/sessions.service';
import { SessionCoordinatorService } from '../../sessions/services/session-coordinator.service';
import { AgentLifecycleService } from '../../teams/services/agent-lifecycle.service';
import { UserAgentMessagingService } from '../services/user-agent-messaging.service';
import { SessionRuntime } from '../../sessions/services/session-runtime';
import { TeamsService } from '../../teams/services/teams.service';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { createProjectWriteGateStub } from '../../storage/write-gate/testing/project-write-gate.stub';

jest.mock('../../../common/logging/logger', () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }),
}));

describe('AgentsController', () => {
  let controller: AgentsController;
  let storage: {
    listAgents: jest.Mock;
    listGuests: jest.Mock;
    getAgent: jest.Mock;
    getAgentProfile: jest.Mock;
    getProvider: jest.Mock;
    getProfileProviderConfig: jest.Mock;
    listProfileProviderConfigsByIds: jest.Mock;
    listProvidersByIds: jest.Mock;
  };
  let sessionsService: {
    listActiveSessions: jest.Mock;
    terminateSession: jest.Mock;
    launchSession: jest.Mock;
  };
  let mockSessionRuntime: {
    launch: jest.Mock;
    restore: jest.Mock;
    verifyAgentProvider: jest.Mock;
  };
  let agentLifecycle: { create: jest.Mock };

  const mockAgent: Agent = {
    id: 'agent-1',
    projectId: 'project-1',
    trackId: null,
    isProjectOwner: false,
    disabled: false,
    profileId: 'profile-1',
    providerConfigId: 'config-1', // Required after Phase 4
    modelOverride: null,
    effortOverride: null,
    name: 'Test Agent',
    description: null,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
  };

  // mockProfile commented out - currently unused but kept for potential future tests
  // const mockProfile: AgentProfile = {
  //   id: 'profile-1',
  //   projectId: 'project-1',
  //   name: 'Test Profile',
  //   // Note: providerId and options removed in Phase 4
  //   systemPrompt: null,
  //   instructions: null,
  //   temperature: null,
  //   maxTokens: null,
  //   createdAt: '2024-01-01T00:00:00.000Z',
  //   updatedAt: '2024-01-01T00:00:00.000Z',
  // };

  const mockProvider: Provider = {
    id: 'provider-1',
    name: 'claude-code',
    binPath: '/usr/bin/claude',
    mcpConfigured: false,
    mcpEndpoint: null,
    mcpRegisteredAt: null,
    autoCompactThreshold: null,
    claudeLaunchSettingsJson: null,
    vmOwned: false,
    env: null,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
  };

  const mockConfig: ProfileProviderConfig = {
    id: 'config-1',
    profileId: 'profile-1',
    providerId: 'provider-1',
    name: 'default',
    description: null,
    options: '--model opus',
    env: { API_KEY: 'test-key' },
    model: 'claude-sonnet-4-5',
    effort: 'high',
    position: 0,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
  };

  // Note: mockAgent removed - mockAgent now always has providerConfigId (Phase 4 NOT NULL)

  beforeEach(async () => {
    storage = {
      listAgents: jest.fn(),
      listGuests: jest.fn().mockResolvedValue([]),
      getAgent: jest.fn().mockResolvedValue(mockAgent),
      getAgentProfile: jest.fn(),
      getProvider: jest.fn(),
      getProfileProviderConfig: jest.fn(),
      listProfileProviderConfigsByIds: jest.fn().mockResolvedValue([]),
      listProvidersByIds: jest.fn().mockResolvedValue([]),
    };

    sessionsService = {
      listActiveSessions: jest.fn(),
      terminateSession: jest.fn(),
      launchSession: jest.fn(),
    };
    mockSessionRuntime = {
      launch: jest.fn(),
      restore: jest.fn(),
      verifyAgentProvider: jest.fn().mockResolvedValue(undefined),
    };

    agentLifecycle = { create: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AgentsController],
      providers: [
        { provide: ProjectWriteGate, useValue: createProjectWriteGateStub() },
        {
          provide: STORAGE_SERVICE,
          useValue: storage,
        },
        {
          provide: SessionsService,
          useValue: sessionsService,
        },
        {
          provide: SessionCoordinatorService,
          useValue: {},
        },
        {
          provide: AgentLifecycleService,
          useValue: agentLifecycle,
        },
        {
          provide: SessionRuntime,
          useValue: mockSessionRuntime,
        },
        { provide: TeamsService, useValue: {} },
        { provide: UserAgentMessagingService, useValue: {} },
      ],
    }).compile();

    controller = module.get(AgentsController);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('GET /api/agents', () => {
    it('passes the requested track scope and keeps project guests out of a track roster', async () => {
      storage.listAgents.mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 });
      const trackId = '00000000-0000-4000-8000-000000000123';
      await controller.listAgents('project-1', 'true', trackId);
      expect(storage.listAgents).toHaveBeenCalledWith('project-1', { trackId }, ALL_PROJECT_ROWS);
      expect(storage.listGuests).not.toHaveBeenCalled();
      await controller.listAgents('project-1', undefined, 'all');
      expect(storage.listAgents).toHaveBeenLastCalledWith('project-1', 'all');
    });
    it('throws BadRequestException when projectId is missing', async () => {
      await expect(controller.listAgents(undefined as unknown as string)).rejects.toThrow(
        BadRequestException,
      );
      expect(storage.listAgents).not.toHaveBeenCalled();
    });

    it('includes guests when includeGuests=true', async () => {
      storage.listAgents.mockResolvedValue({
        items: [{ ...mockAgent, modelOverride: 'openai/gpt-4.1' }],
        total: 1,
        limit: 100,
        offset: 0,
      });
      storage.listGuests.mockResolvedValue([
        {
          id: 'guest-1',
          projectId: 'project-1',
          name: 'GuestBot',
          tmuxSessionId: 'tmux-guest-1',
          lastSeenAt: '2024-01-01T00:00:00.000Z',
          createdAt: '2024-01-01T00:00:00.000Z',
          updatedAt: '2024-01-01T00:00:00.000Z',
        },
      ]);
      // Mock batch-loading of provider configs and providers
      storage.listProfileProviderConfigsByIds.mockResolvedValue([mockConfig]);
      storage.listProvidersByIds.mockResolvedValue([mockProvider]);

      const result = await controller.listAgents('project-1', 'true');

      expect(storage.listAgents).toHaveBeenCalledWith('project-1', 'main');
      expect(storage.listGuests).toHaveBeenCalledWith('project-1');
      expect(storage.listProfileProviderConfigsByIds).toHaveBeenCalledWith(['config-1']);
      expect(storage.listProvidersByIds).toHaveBeenCalledWith(['provider-1']);
      expect(result.items).toHaveLength(2);
      expect(result.total).toBe(2);

      // Verify agent item includes providerConfig
      const agentItem = result.items.find((item) => item.id === 'agent-1');
      expect(agentItem).toMatchObject({
        id: 'agent-1',
        name: 'Test Agent',
        isProjectOwner: false,
        profileId: 'profile-1',
        type: 'agent',
        modelOverride: 'openai/gpt-4.1',
        effortOverride: null,
        providerConfigId: 'config-1',
        providerConfig: {
          id: 'config-1',
          providerId: 'provider-1',
          providerName: 'claude-code',
          model: 'claude-sonnet-4-5',
          effort: 'high',
        },
      });

      // Verify guest item has null providerConfig
      const guestItem = result.items.find((item) => item.id === 'guest-1');
      expect(guestItem).toMatchObject({
        id: 'guest-1',
        name: 'GuestBot',
        isProjectOwner: false,
        profileId: null,
        type: 'guest',
        modelOverride: null,
        effortOverride: null,
        tmuxSessionId: 'tmux-guest-1',
        providerConfigId: null,
        providerConfig: null,
      });
    });
  });

  describe('GET /api/agents/:id', () => {
    it('returns agent with providerConfig (Phase 4: providerConfigId is always set)', async () => {
      storage.getAgent.mockResolvedValue(mockAgent);
      storage.getProfileProviderConfig.mockResolvedValue(mockConfig);
      storage.getProvider.mockResolvedValue(mockProvider);

      const result = await controller.getAgent('agent-1');

      expect(storage.getAgent).toHaveBeenCalledWith('agent-1');
      expect(storage.getProfileProviderConfig).toHaveBeenCalledWith('config-1');
      expect(result.providerConfigId).toBe('config-1');
      expect(result.providerConfig).toEqual({
        id: 'config-1',
        providerId: 'provider-1',
        providerName: 'claude-code',
        options: '--model opus',
        hasEnv: true,
      });
    });

    it('returns providerConfig.hasEnv=false when env is null', async () => {
      const configWithNoEnv = { ...mockConfig, env: null };
      storage.getAgent.mockResolvedValue(mockAgent);
      storage.getProfileProviderConfig.mockResolvedValue(configWithNoEnv);
      storage.getProvider.mockResolvedValue(mockProvider);

      const result = await controller.getAgent('agent-1');

      expect(result.providerConfig?.hasEnv).toBe(false);
    });

    it('returns agent without providerConfig when config lookup fails (Phase 4)', async () => {
      // No fallback to profile.providerId anymore - config is the only source
      storage.getAgent.mockResolvedValue(mockAgent);
      storage.getProfileProviderConfig.mockRejectedValue(new Error('Config not found'));

      const result = await controller.getAgent('agent-1');

      // No provider info since config lookup failed and no profile fallback
      expect(result.providerId).toBeUndefined();
      expect(result.providerName).toBeUndefined();
      expect(result.providerConfig).toBeUndefined();
    });
  });

  describe('POST /api/agents', () => {
    it('does not expose project-owner assignment through public creation', async () => {
      const createData = {
        projectId: 'project-1',
        profileId: 'profile-1',
        name: 'New Agent',
        providerConfigId: 'config-1',
        isProjectOwner: true,
      };
      agentLifecycle.create.mockResolvedValue({ ...mockAgent, name: createData.name });

      await controller.createAgent(createData);

      expect(agentLifecycle.create).toHaveBeenCalledWith(
        {
          projectId: 'project-1',
          profileId: 'profile-1',
          name: 'New Agent',
          providerConfigId: 'config-1',
        },
        { actor: null },
      );
    });
  });

  describe('POST /api/agents/:id/restart', () => {
    const mockNewSession = {
      id: 'session-new',
      epicId: null,
      agentId: 'agent-1',
      tmuxSessionId: 'tmux-new',
      status: 'running' as const,
      startedAt: '2024-01-01T00:00:00.000Z',
      endedAt: null,
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z',
      epic: null,
      agent: { id: 'agent-1', name: 'Test Agent', profileId: 'profile-1' },
      project: { id: 'project-1', name: 'Test Project', rootPath: '/test' },
    };

    it.each([
      { status: 'not_found', hasSession: false, error: false },
      { status: 'success', hasSession: true, error: false },
      { status: 'error', hasSession: true, error: true },
    ])(
      'restarts the agent after termination status $status',
      async ({ status, hasSession, error }) => {
        storage.getAgent.mockResolvedValue(mockAgent);
        sessionsService.listActiveSessions.mockResolvedValue(
          hasSession ? [{ id: 'session-old', agentId: 'agent-1', status: 'running' }] : [],
        );
        if (error)
          sessionsService.terminateSession.mockRejectedValue(new Error('Terminate failed'));
        else sessionsService.terminateSession.mockResolvedValue(undefined);
        mockSessionRuntime.launch.mockResolvedValue(mockNewSession);
        const result = await controller.restartAgent('agent-1', { projectId: 'project-1' });
        if (hasSession)
          expect(sessionsService.terminateSession).toHaveBeenCalledWith(
            'session-old',
            {
              source: 'web-api',
              reason: 'restart',
            },
            { expectedAgentId: 'agent-1', admit: expect.any(Function) },
          );
        else expect(sessionsService.terminateSession).not.toHaveBeenCalled();
        expect(mockSessionRuntime.launch).toHaveBeenCalledWith(
          { agentId: 'agent-1', projectId: 'project-1' },
          undefined,
        );
        expect(result.terminateStatus).toBe(status);
        if (error) {
          expect(result.terminateWarning).toContain('Previous session may still be running');
          expect(result.terminateWarning).toContain('Terminate failed');
        } else expect(result.terminateWarning).toBeUndefined();
        expect(result.session.id).toBe('session-new');
      },
    );

    it('refuses before the terminate when the agent provider check fails', async () => {
      storage.getAgent.mockResolvedValue(mockAgent);
      sessionsService.listActiveSessions.mockResolvedValue([
        { id: 'session-old', agentId: 'agent-1', status: 'running' },
      ]);
      mockSessionRuntime.verifyAgentProvider.mockRejectedValue(new Error('binary not accessible'));

      await expect(controller.restartAgent('agent-1', { projectId: 'project-1' })).rejects.toThrow(
        'binary not accessible',
      );

      expect(mockSessionRuntime.verifyAgentProvider).toHaveBeenCalledWith('agent-1', 'project-1');
      expect(sessionsService.terminateSession).not.toHaveBeenCalled();
      expect(mockSessionRuntime.launch).not.toHaveBeenCalled();
    });

    it('refuses an agent of another project before it checks the provider', async () => {
      storage.getAgent.mockResolvedValue({ ...mockAgent, projectId: 'other-project' });

      await expect(
        controller.restartAgent('agent-1', { projectId: 'project-1' }),
      ).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'AGENT_PROJECT_MISMATCH', agentId: 'agent-1', projectId: 'project-1' },
      });
      expect(mockSessionRuntime.verifyAgentProvider).not.toHaveBeenCalled();
    });
  });
});
