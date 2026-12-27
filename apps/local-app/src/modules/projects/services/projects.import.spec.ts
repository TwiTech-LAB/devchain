import { runInNewContext } from 'node:vm';
import { Test, TestingModule } from '@nestjs/testing';
import { mockReplaceStorage } from '../testing/mock-replace-storage';
import { SessionRemovalService } from '../../sessions/services/session-removal.service';
import { WorktreesService } from '../../worktrees/worktrees.service';
import { ProjectsService } from './projects.service';
import { ProjectProviderProvisioningService } from './project-provider-provisioning.service';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { SessionsService } from '../../sessions/services/sessions.service';
import { SettingsService } from '../../settings/services/settings.service';
import { WatchersService } from '../../watchers/services/watchers.service';
import { UnifiedTemplateService } from '../../registry/services/unified-template.service';
import { TeamsService } from '../../teams/services/teams.service';
import { SCHEDULED_EPIC_RUNNER_REFRESH } from '../../scheduled-epics/services/scheduled-epics.service';
import { StorageError, ValidationError } from '../../../common/errors/error-types';
import * as devchainShared from '@devchain/shared';

jest.mock('../../../common/logging/logger', () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }),
}));

import { createMockProject, createMockSessionPlanCounts } from '../../../../test/factories';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { createProjectWriteGateStub } from '../../storage/write-gate/testing/project-write-gate.stub';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';

type ParsedExport = ReturnType<typeof devchainShared.ExportSchema.parse>;

// Completes the fields ExportSchema.parse() defaults so payloads carry only the fields under test.
function mockParseResult(overrides: Partial<ParsedExport>): ParsedExport {
  return {
    version: 1,
    prompts: [],
    profiles: [],
    agents: [],
    statuses: [],
    watchers: [],
    subscribers: [],
    teams: [],
    providerModels: [],
    providerEfforts: [],
    presets: [],
    scheduledEpics: [],
    ...overrides,
  };
}

describe('ProjectsService', () => {
  let service: ProjectsService;
  let storage: {
    getProject: jest.Mock;
    listProviders: jest.Mock;
    listProvidersByIds: jest.Mock;
    listEnvScopesByProviderIds: jest.Mock;
    listProviderModelsByProviderIds: jest.Mock;
    listProviderEffortsByProviderIds: jest.Mock;
    bulkCreateProviderModels: jest.Mock;
    bulkCreateProviderEfforts: jest.Mock;
    listPrompts: jest.Mock;
    getPrompt: jest.Mock;
    listAgentProfiles: jest.Mock;
    listAgents: jest.Mock;
    listStatuses: jest.Mock;
    getInitialSessionPrompt: jest.Mock;
    getProvider: jest.Mock;
    mergeProviderSettings: jest.Mock;
    createStatus: jest.Mock;
    createPrompt: jest.Mock;
    createAgentProfile: jest.Mock;
    createAgent: jest.Mock;
    updateAgent: jest.Mock;
    deleteAgent: jest.Mock;
    deleteAgentProfile: jest.Mock;
    deletePrompt: jest.Mock;
    deleteStatus: jest.Mock;
    createProjectWithTemplate: jest.Mock;
    countEpicsByStatus: jest.Mock;
    listEpics: jest.Mock;
    updateEpic: jest.Mock;
    updateStatus: jest.Mock;
    updateEpicsStatus: jest.Mock;
    listWatchers: jest.Mock;
    listSubscribers: jest.Mock;
    listVaultFamilyAccess: jest.Mock;
    listScheduledEpics: jest.Mock;
    createScheduledEpic: jest.Mock;
    deleteScheduledEpic: jest.Mock;
    createWatcher: jest.Mock;
    createSubscriber: jest.Mock;
    deleteSubscriber: jest.Mock;
    listProfileProviderConfigsByProfile: jest.Mock;
    createProfileProviderConfig: jest.Mock;
    deleteProfileProviderConfig: jest.Mock;
    getAgent: jest.Mock;
    getAgentProfile: jest.Mock;
    getProfileProviderConfig: jest.Mock;
    parkSessionsFromAgents: jest.Mock;
    applySessionPlan: jest.Mock;
  };
  let sessions: {
    listActiveSessions: jest.Mock;
    getActiveSessionsForProject: jest.Mock;
  };
  let settings: {
    updateSettings: jest.Mock;
    setProjectSettings: jest.Mock;
    getSettings: jest.Mock;
    getAutoCleanStatusIds: jest.Mock;
    getRegistryConfig: jest.Mock;
    assertProjectMapsReadable: jest.Mock;
    readStoredProjectPresets: jest.Mock;
    setProjectTemplateMetadata: jest.Mock;
    getProjectTemplateMetadata: jest.Mock;
    getProjectPresets: jest.Mock;
    mergeProjectTemplatePresets: jest.Mock;
  };
  let watchersService: {
    deleteWatcher: jest.Mock;
    createWatcher: jest.Mock;
  };
  let unifiedTemplateService: {
    getTemplate: jest.Mock;
    getBundledTemplate: jest.Mock;
    listTemplates: jest.Mock;
    hasTemplate: jest.Mock;
    hasVersion: jest.Mock;
    getTemplateFromFilePath: jest.Mock;
  };

  beforeEach(async () => {
    storage = {
      getProject: jest.fn().mockReturnValue(
        createMockProject({
          id: 'project-123',
          description: 'A test project',
          rootPath: '/test/path',
        }),
      ),
      listProviders: jest.fn().mockReturnValue({ items: [] }),
      listProvidersByIds: jest.fn().mockReturnValue([]),
      listEnvScopesByProviderIds: jest.fn().mockReturnValue(new Map()),
      listProviderModelsByProviderIds: jest.fn().mockReturnValue([]),
      listProviderEffortsByProviderIds: jest.fn().mockReturnValue([]),
      bulkCreateProviderModels: jest.fn().mockReturnValue({ added: [], existing: [] }),
      bulkCreateProviderEfforts: jest.fn().mockReturnValue({ added: [], existing: [] }),
      listPrompts: jest.fn().mockReturnValue({ items: [], total: 0 }),
      getPrompt: jest.fn(),
      listAgentProfiles: jest.fn().mockReturnValue({ items: [], total: 0 }),
      listAgents: jest.fn().mockReturnValue({ items: [], total: 0 }),
      listStatuses: jest.fn().mockReturnValue({ items: [], total: 0 }),
      getInitialSessionPrompt: jest.fn(),
      getProvider: jest.fn(),
      mergeProviderSettings: jest.fn(),
      createStatus: jest.fn(),
      createPrompt: jest.fn(),
      createAgentProfile: jest.fn(),
      createAgent: jest.fn(),
      updateAgent: jest.fn(),
      deleteAgent: jest.fn(),
      deleteAgentProfile: jest.fn(),
      deletePrompt: jest.fn(),
      deleteStatus: jest.fn(),
      createProjectWithTemplate: jest.fn(),
      countEpicsByStatus: jest.fn().mockReturnValue(0),
      listEpics: jest.fn().mockReturnValue({ items: [], total: 0, limit: 1000, offset: 0 }),
      updateEpic: jest.fn(),
      updateStatus: jest.fn(),
      updateEpicsStatus: jest.fn().mockReturnValue(0),
      listWatchers: jest.fn().mockReturnValue([]),
      listSubscribers: jest.fn().mockReturnValue([]),
      listVaultFamilyAccess: jest.fn().mockReturnValue([]),
      listScheduledEpics: jest.fn().mockReturnValue({ items: [], total: 0 }),
      createScheduledEpic: jest.fn().mockReturnValue({ id: 'sched-1' }),
      deleteScheduledEpic: jest.fn().mockReturnValue(undefined),
      createWatcher: jest.fn(),
      createSubscriber: jest.fn(),
      deleteSubscriber: jest.fn(),
      listProfileProviderConfigsByProfile: jest.fn().mockReturnValue([]),
      createProfileProviderConfig: jest.fn().mockImplementation((data) => ({
        id: `config-${Date.now()}`,
        ...data,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })),
      deleteProfileProviderConfig: jest.fn().mockReturnValue(undefined),
      getAgent: jest.fn(),
      getAgentProfile: jest.fn(),
      getProfileProviderConfig: jest.fn(),
      parkSessionsFromAgents: jest.fn().mockReturnValue(new Map()),
      applySessionPlan: jest.fn().mockReturnValue(createMockSessionPlanCounts()),
    };

    sessions = {
      listActiveSessions: jest.fn(),
      getActiveSessionsForProject: jest.fn().mockReturnValue([]),
    };

    settings = {
      updateSettings: jest.fn(),
      setProjectSettings: jest.fn().mockReturnValue(undefined),
      getSettings: jest.fn().mockReturnValue({}),
      getAutoCleanStatusIds: jest.fn().mockReturnValue([]),
      getRegistryConfig: jest.fn().mockReturnValue({ url: 'https://registry.example.com' }),
      assertProjectMapsReadable: jest.fn(),
      readStoredProjectPresets: jest.fn(),
      setProjectTemplateMetadata: jest.fn().mockReturnValue(undefined),
      getProjectTemplateMetadata: jest.fn().mockReturnValue(null),
      getProjectPresets: jest.fn().mockReturnValue([]),
      mergeProjectTemplatePresets: jest.fn((_projectId, presets: unknown[]) => {
        settings.getProjectPresets.mockReturnValue(presets);
      }),
    };

    watchersService = {
      deleteWatcher: jest.fn(),
      createWatcher: jest.fn().mockReturnValue({ id: 'mock-watcher-id', enabled: false }),
    };

    unifiedTemplateService = {
      getTemplate: jest.fn(),
      getBundledTemplate: jest.fn(),
      listTemplates: jest.fn(),
      hasTemplate: jest.fn(),
      hasVersion: jest.fn().mockReturnValue(false),
      getTemplateFromFilePath: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ProjectWriteGate, useValue: createProjectWriteGateStub() },
        ProjectsService,
        ProjectChangeJournal,
        { provide: WorktreesService, useValue: {} },
        { provide: SessionRemovalService, useValue: {} },
        {
          provide: STORAGE_SERVICE,
          useValue: mockReplaceStorage(storage),
        },
        {
          provide: SessionsService,
          useValue: sessions,
        },
        {
          provide: SettingsService,
          useValue: {
            ...settings,
            readTemplatePlanSettings: jest.fn().mockReturnValue({}),
            setProjectSettingsInTransaction: settings.setProjectSettings,
            setProjectTemplateMetadataInTransaction: settings.setProjectTemplateMetadata,
            mergeProjectTemplatePresetsInTransaction: settings.mergeProjectTemplatePresets,
            setProjectActivePresetInTransaction: jest.fn(),
          },
        },
        {
          provide: WatchersService,
          useValue: {
            createWatcherInTransaction: watchersService.createWatcher,
            deleteWatcherInTransaction: watchersService.deleteWatcher,
          },
        },
        {
          provide: UnifiedTemplateService,
          useValue: unifiedTemplateService,
        },
        {
          provide: TeamsService,
          useValue: {
            deleteTeamsByIdsInTransaction: jest.fn(),
            listTeams: jest.fn().mockReturnValue({ items: [] }),
            listTeamsSync: jest.fn().mockReturnValue({ items: [] }),
            getTeam: jest.fn().mockReturnValue(null),
            getTeamSync: jest.fn().mockReturnValue(null),
            createTeamInTransaction: jest
              .fn()
              .mockImplementation((data: Record<string, unknown>) => ({
                id: `team-${Date.now()}`,
                ...data,
              })),
          },
        },
        {
          provide: ProjectProviderProvisioningService,
          useValue: { provisionProject: jest.fn().mockReturnValue({ warnings: [] }) },
        },
        {
          provide: SCHEDULED_EPIC_RUNNER_REFRESH,
          useValue: { refreshScheduleWindow: jest.fn() },
        },
      ],
    }).compile();

    service = module.get<ProjectsService>(ProjectsService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('importProject', () => {
    it('rejects multiple project owners before replacing any project data', async () => {
      await expect(
        service.importProject({
          vaultAccess: 'apply',
          projectId: 'project-123',
          payload: {
            agents: [
              { name: 'Coder', isProjectOwner: true },
              { name: 'Reviewer', isProjectOwner: true },
            ],
          },
          dryRun: false,
        }),
      ).rejects.toThrow('At most one agent can be designated as project owner');

      expect(storage.parkSessionsFromAgents).not.toHaveBeenCalled();
      expect(storage.deleteAgent).not.toHaveBeenCalled();
      expect(storage.deleteAgentProfile).not.toHaveBeenCalled();
      expect(storage.deletePrompt).not.toHaveBeenCalled();
      expect(storage.deleteStatus).not.toHaveBeenCalled();
    });

    it('returns counts and missing providers when agent admission blocks a dry run', async () => {
      const projectId = 'project-123';
      const payload = {
        prompts: [{ title: 'Prompt 1', content: 'Content' }],
        profiles: [
          {
            name: 'Profile 1',
            provider: { name: 'missing-provider' },
          },
        ],
        agents: [{ name: 'Agent 1' }],
        statuses: [{ label: 'Status 1', color: '#000', position: 0 }],
      };

      // Mock provider check - provider not found
      storage.listProviders.mockReturnValue({
        items: [],
        total: 0,
        limit: 100,
        offset: 0,
      });

      // Mock existing data
      storage.listPrompts.mockReturnValue({
        items: [{ id: 'p1' } as unknown as never],
        total: 1,
        limit: 100,
        offset: 0,
      });
      storage.listAgentProfiles.mockReturnValue({
        items: [{ id: 'pr1' } as unknown as never],
        total: 1,
        limit: 100,
        offset: 0,
      });
      storage.listAgents.mockReturnValue({
        items: [{ id: 'a1' } as unknown as never],
        total: 1,
        limit: 100,
        offset: 0,
      });
      storage.listStatuses.mockReturnValue({
        items: [{ id: 's1', label: 'Status 1', color: '#000' }] as unknown as never[],
        total: 1,
        limit: 100,
        offset: 0,
      });

      const result = await service.importProject({
        vaultAccess: 'apply',
        projectId,
        payload,
        dryRun: true,
      });

      expect(result).toEqual({
        dryRun: true,
        success: false,
        mutationStarted: false,
        error: '"Agent 1" needs a template profile.',
        readiness: {
          ready: false,
          issues: [
            {
              code: 'agent_binding_unavailable',
              message: '"Agent 1" needs a template profile.',
              details: {
                agents: [
                  {
                    agentName: 'Agent 1',
                    profileId: null,
                    profileName: null,
                    reason: 'profile_not_stored',
                    providerNames: [],
                  },
                ],
              },
            },
          ],
        },
        missingProviders: ['missing-provider'],
        unmatchedStatuses: [],
        deletedSchedules: [],
        templateStatuses: [{ label: 'Status 1', color: '#000' }],
        counts: {
          toImport: {
            prompts: 1,
            // Profile count is 0 because the provider is missing and profile can't be created
            profiles: 0,
            agents: 1,
            statuses: 1,
            watchers: 0,
            subscribers: 0,
            scheduledEpics: 0,
          },
          toDelete: {
            prompts: 1,
            profiles: 1,
            agents: 1,
            statuses: 0,
            watchers: 0,
            subscribers: 0,
            scheduledEpics: 0,
          },
        },
        promptTransfer: {
          imported: 1,
          deleted: 1,
          preserved: 0,
          skipped: 0,
        },
      });

      // Verify no DB mutations occurred
      expect(storage.deleteAgent).not.toHaveBeenCalled();
      expect(storage.deleteAgentProfile).not.toHaveBeenCalled();
      expect(storage.deletePrompt).not.toHaveBeenCalled();
      expect(storage.deleteStatus).not.toHaveBeenCalled();
      expect(storage.createStatus).not.toHaveBeenCalled();
      expect(storage.createPrompt).not.toHaveBeenCalled();
      expect(storage.createAgentProfile).not.toHaveBeenCalled();
      expect(storage.createAgent).not.toHaveBeenCalled();
      expect(settings.updateSettings).not.toHaveBeenCalled();
      expect(settings.setProjectSettings).not.toHaveBeenCalled();
    });

    it('should return unmatchedStatuses in dry run when existing statuses have epics but no template match', async () => {
      const projectId = 'project-123';
      const payload = {
        prompts: [],
        profiles: [],
        agents: [],
        statuses: [{ label: 'New', color: '#00f', position: 0 }],
      };

      storage.listProviders.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listPrompts.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listAgentProfiles.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listAgents.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listStatuses.mockReturnValue({
        items: [
          { id: 's1', label: 'Old Status', color: '#f00' },
          { id: 's2', label: 'New', color: '#0f0' }, // This one matches template
        ] as unknown as never[],
        total: 2,
        limit: 100,
        offset: 0,
      });

      // Mock countEpicsByStatus - Old Status has 5 epics, New has 0
      storage.countEpicsByStatus.mockImplementation((statusId: string) => {
        if (statusId === 's1') return Promise.resolve(5);
        return Promise.resolve(0);
      });

      const result = await service.importProject({
        vaultAccess: 'apply',
        projectId,
        payload,
        dryRun: true,
      });

      expect(result).toMatchObject({
        dryRun: true,
        unmatchedStatuses: [{ id: 's1', label: 'Old Status', color: '#f00', epicCount: 5 }],
        templateStatuses: [{ label: 'New', color: '#00f' }],
      });
    });

    it('should throw StorageError with friendly message on FK constraint violation', async () => {
      const projectId = 'project-123';
      const payload = {
        prompts: [],
        profiles: [],
        agents: [],
        statuses: [],
      };

      storage.listProviders.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listPrompts.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listAgentProfiles.mockReturnValue({
        items: [{ id: 'pr1', name: 'Profile 1' }] as unknown as never[],
        total: 1,
        limit: 100,
        offset: 0,
      });
      storage.listAgents.mockReturnValue({
        items: [{ id: 'a1', name: 'Agent 1' }] as unknown as never[],
        total: 1,
        limit: 100,
        offset: 0,
      });
      storage.listStatuses.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      sessions.listActiveSessions.mockReturnValue([]);

      // Simulate FK constraint violation when deleting agent
      storage.deleteAgent.mockImplementation(() => {
        throw new Error('FOREIGN KEY constraint failed');
      });

      await expect(
        service.importProject({
          vaultAccess: 'apply',
          projectId,
          payload,
          dryRun: false,
        }),
      ).rejects.toThrow(StorageError);

      await expect(
        service.importProject({
          vaultAccess: 'apply',
          projectId,
          payload,
          dryRun: false,
        }),
      ).rejects.toThrow('Cannot delete items that are still referenced');
    });

    const ForeignError = runInNewContext('Error') as ErrorConstructor;
    it.each([
      {
        label: 'a SQLite UNIQUE error from another realm',
        error: Object.assign(new ForeignError('UNIQUE constraint failed'), {
          code: 'SQLITE_CONSTRAINT_UNIQUE',
        }),
        message: 'Import failed: Duplicate entry detected.',
      },
      {
        label: 'a UNIQUE error without a SQLite code',
        error: new Error('UNIQUE constraint failed'),
        message: 'Import failed: Duplicate entry detected.',
      },
      {
        label: 'a domain validation error during apply',
        error: new ValidationError('Invalid status'),
        message: 'Import failed: Invalid status',
      },
    ])('maps $label to HTTP 400 with a useful message', async ({ error, message }) => {
      const projectId = 'project-123';
      const payload = {
        prompts: [],
        profiles: [],
        agents: [],
        statuses: [{ label: 'New', color: '#00f', position: 0 }],
      };

      storage.listProviders.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listPrompts.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listAgentProfiles.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listAgents.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listStatuses.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      sessions.listActiveSessions.mockReturnValue([]);
      settings.updateSettings.mockReturnValue(undefined);

      storage.createStatus.mockImplementation(() => {
        throw error;
      });

      await expect(
        service.importProject({
          vaultAccess: 'apply',
          projectId,
          payload,
          dryRun: false,
        }),
      ).rejects.toMatchObject({ name: 'ValidationError', statusCode: 400, message });
    });

    it('should pass all agent fields including description to createAgent', async () => {
      const projectId = 'project-123';
      const profId = '11111111-1111-1111-1111-111111111111';
      const agentId = '22222222-2222-2222-2222-222222222222';
      const provId = '33333333-3333-3333-3333-333333333333';
      const payload = {
        prompts: [],
        profiles: [
          {
            id: profId,
            name: 'Test Profile',
            provider: { id: provId, name: 'claude' },
            options: null,
            instructions: 'Test instructions',
            temperature: 0.7,
            maxTokens: 1000,
          },
        ],
        agents: [
          {
            id: agentId,
            name: 'Test Agent',
            profileId: profId,
            isProjectOwner: false,
            description: 'Agent description text',
            modelOverride: 'openai/gpt-5',
          },
        ],
        statuses: [],
      };
      jest.spyOn(devchainShared.ExportSchema, 'parse').mockReturnValue(mockParseResult(payload));

      storage.listProviders.mockReturnValue({
        items: [{ id: provId, name: 'claude' }],
        total: 1,
        limit: 100,
        offset: 0,
      });
      storage.listPrompts.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listAgentProfiles.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listAgents.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listStatuses.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      sessions.listActiveSessions.mockReturnValue([]);
      settings.updateSettings.mockReturnValue(undefined);

      storage.createAgentProfile.mockReturnValue({ id: 'new-prof-1' });
      storage.createAgent.mockReturnValue({ id: 'new-agent-1' });

      await service.importProject({ vaultAccess: 'apply', projectId, payload, dryRun: false });

      expect(storage.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId,
          name: 'Test Agent',
          description: 'Agent description text',
          modelOverride: 'openai/gpt-5',
        }),
      );
      jest.restoreAllMocks();
    });

    it('passes config model/effort and agent effortOverride through to storage on import', async () => {
      const projectId = 'project-123';
      const profId = '11111111-1111-1111-1111-111111111111';
      const agentId = '22222222-2222-2222-2222-222222222222';
      const provId = '33333333-3333-3333-3333-333333333333';
      const payload = {
        prompts: [],
        profiles: [
          {
            id: profId,
            name: 'Test Profile',
            provider: { id: provId, name: 'claude' },
            providerConfigs: [
              {
                name: 'claude-cfg',
                providerName: 'claude',
                options: null,
                env: null,
                model: 'opus',
                effort: 'high',
              },
            ],
          },
        ],
        agents: [
          {
            id: agentId,
            name: 'Test Agent',
            profileId: profId,
            isProjectOwner: false,
            description: null,
            effortOverride: 'medium',
          },
        ],
        statuses: [],
      };
      jest.spyOn(devchainShared.ExportSchema, 'parse').mockReturnValue(mockParseResult(payload));

      storage.listProviders.mockReturnValue({
        items: [{ id: provId, name: 'claude' }],
        total: 1,
        limit: 100,
        offset: 0,
      });
      storage.listPrompts.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listAgentProfiles.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listAgents.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listStatuses.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      sessions.listActiveSessions.mockReturnValue([]);
      settings.updateSettings.mockReturnValue(undefined);

      storage.createAgentProfile.mockReturnValue({ id: 'new-prof-1' });
      storage.createProfileProviderConfig.mockReturnValue({ id: 'new-cfg-1' });
      storage.createAgent.mockReturnValue({ id: 'new-agent-1' });

      await service.importProject({ vaultAccess: 'apply', projectId, payload, dryRun: false });

      expect(storage.createProfileProviderConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'claude-cfg',
          model: 'opus',
          effort: 'high',
        }),
      );
      expect(storage.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Test Agent',
          effortOverride: 'medium',
        }),
      );
      jest.restoreAllMocks();
    });

    it('should pass all profile fields to createAgentProfile', async () => {
      const projectId = 'project-123';
      const profId = '11111111-1111-1111-1111-111111111111';
      const provId = '33333333-3333-3333-3333-333333333333';
      const payload = {
        prompts: [],
        profiles: [
          {
            id: profId,
            name: 'Test Profile',
            provider: { id: provId, name: 'claude' },
            options: { model: 'opus' },
            instructions: 'Custom instructions',
            temperature: 0.8,
            maxTokens: 2000,
          },
        ],
        agents: [],
        statuses: [],
      };

      storage.listProviders.mockReturnValue({
        items: [{ id: provId, name: 'claude' }],
        total: 1,
        limit: 100,
        offset: 0,
      });
      storage.listPrompts.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listAgentProfiles.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listAgents.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listStatuses.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      sessions.listActiveSessions.mockReturnValue([]);
      settings.updateSettings.mockReturnValue(undefined);

      storage.createAgentProfile.mockReturnValue({ id: 'new-prof-1' });

      await service.importProject({ vaultAccess: 'apply', projectId, payload, dryRun: false });

      // Phase 4: providerId and options are no longer on profile
      expect(storage.createAgentProfile).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId,
          name: 'Test Profile',
          // Note: providerId and options now go to provider configs, not profile
          instructions: 'Custom instructions',
          temperature: 0.8,
          maxTokens: 2000,
        }),
      );
    });

    describe('with familyProviderMappings', () => {
      const projectId = 'project-123';
      const profileId1 = '11111111-1111-1111-1111-111111111111';
      const profileId2 = '22222222-2222-2222-2222-222222222222';
      const agentId = '33333333-3333-3333-3333-333333333333';
      const providerId = '44444444-4444-4444-4444-444444444444';

      it('dry-run is ready without reporting an installed but deselected provider as missing', async () => {
        const payload = {
          prompts: [],
          profiles: [
            {
              id: profileId1,
              name: 'Coder Codex',
              provider: { name: 'codex' },
              familySlug: 'coder',
            },
            {
              id: profileId2,
              name: 'Coder Claude',
              provider: { name: 'claude' },
              familySlug: 'coder',
            },
          ],
          agents: [{ id: agentId, name: 'Coder', profileId: profileId1, isProjectOwner: false }],
          statuses: [{ label: 'To Do', color: '#3b82f6', position: 0, mcpHidden: false }],
        };

        jest.spyOn(devchainShared.ExportSchema, 'parse').mockReturnValue(mockParseResult(payload));

        // BOTH providers installed; the wizard deselects codex — the family default.
        storage.listProviders.mockReturnValue({
          items: [
            { id: providerId, name: 'claude' },
            { id: '55555555-5555-5555-5555-555555555555', name: 'codex' },
          ],
          total: 2,
          limit: 100,
          offset: 0,
        });
        storage.listPrompts.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        storage.listAgentProfiles.mockReturnValue({
          items: [],
          total: 0,
          limit: 10000,
          offset: 0,
        });
        storage.listAgents.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        storage.listStatuses.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });

        const result = await service.importProject({
          vaultAccess: 'apply',
          projectId,
          payload,
          dryRun: true,
          selectedProviderNames: ['claude'],
        });

        expect(result).toMatchObject({
          dryRun: true,
          missingProviders: [],
          readiness: { ready: true },
        });
        expect(result).not.toHaveProperty('providerMappingRequired');

        jest.restoreAllMocks();
      });

      it('should import with remapped profiles when mappings are provided', async () => {
        const payload = {
          prompts: [],
          profiles: [
            {
              id: profileId1,
              name: 'Coder Codex',
              provider: { name: 'codex' },
              familySlug: 'coder',
            },
            {
              id: profileId2,
              name: 'Coder Claude',
              provider: { name: 'claude' },
              familySlug: 'coder',
            },
          ],
          agents: [{ id: agentId, name: 'Coder', profileId: profileId1, isProjectOwner: false }],
          statuses: [{ label: 'To Do', color: '#3b82f6', position: 0, mcpHidden: false }],
        };

        // Mock ExportSchema.parse to preserve familySlug (ESM compatibility workaround)
        jest.spyOn(devchainShared.ExportSchema, 'parse').mockReturnValue(mockParseResult(payload));

        // Only claude is available
        storage.listProviders.mockReturnValue({
          items: [{ id: providerId, name: 'claude' }],
          total: 1,
          limit: 100,
          offset: 0,
        });

        // Mock existing data (empty project)
        storage.listPrompts.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        storage.listAgentProfiles.mockReturnValue({
          items: [],
          total: 0,
          limit: 10000,
          offset: 0,
        });
        storage.listAgents.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        storage.listStatuses.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        sessions.getActiveSessionsForProject.mockReturnValue([]);
        settings.updateSettings.mockReturnValue(undefined);

        // Mock create operations
        storage.createStatus.mockReturnValue({ id: 'new-status-1' });
        storage.createAgentProfile.mockReturnValue({ id: 'new-profile-1' });
        storage.createAgent.mockReturnValue({ id: 'new-agent-1' });

        await service.importProject({
          vaultAccess: 'apply',
          projectId,
          payload,
          dryRun: false,
          familyProviderMappings: { coder: 'claude' }, // Remap coder family to claude
        });

        // Verify createAgentProfile was called with the claude profile (not codex)
        // Phase 4: providerId is no longer on profile, only on provider configs
        expect(storage.createAgentProfile).toHaveBeenCalledTimes(1);
        expect(storage.createAgentProfile).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'Coder Claude',
            familySlug: 'coder',
          }),
        );

        // Cleanup
        jest.restoreAllMocks();
      });

      it('imports one profile per family (family-unique), plus non-agent-referenced families', async () => {
        // Post-migration-0031 the DB enforces UNIQUE(project_id, family_slug): a family may
        // materialize AT MOST ONE profile. So within the 'coder' family only the agent's provider
        // profile (Coder Claude) is created — the sibling 'Coder Agy' is NOT duplicated — while a
        // DISTINCT family with no agent reference (Reviewer Agy) is still imported.
        const profile1 = '11111111-1111-1111-1111-111111111111';
        const profile2 = '22222222-2222-2222-2222-222222222222';
        const profile3 = '33333333-3333-3333-3333-333333333333';
        const agentIdLocal = '44444444-4444-4444-4444-444444444444';
        const claudeProviderId = '55555555-5555-5555-5555-555555555555';
        const agyProviderId = '66666666-6666-6666-6666-666666666666';

        const payload = {
          prompts: [],
          profiles: [
            // Coder family - Claude profile (agent uses this)
            {
              id: profile1,
              name: 'Coder Claude',
              provider: { name: 'claude' },
              familySlug: 'coder',
            },
            // Coder family - Agy profile (NOT used by any agent, but should be imported)
            {
              id: profile2,
              name: 'Coder Agy',
              provider: { name: 'agy' },
              familySlug: 'coder',
            },
            // Another family - Agy profile (also not used by agent)
            {
              id: profile3,
              name: 'Reviewer Agy',
              provider: { name: 'agy' },
              familySlug: 'reviewer',
            },
          ],
          agents: [{ id: agentIdLocal, name: 'Coder', profileId: profile1, isProjectOwner: false }], // Only references profile1
          statuses: [{ label: 'To Do', color: '#3b82f6', position: 0, mcpHidden: false }],
        };

        jest.spyOn(devchainShared.ExportSchema, 'parse').mockReturnValue(mockParseResult(payload));

        // Both claude and agy are available
        storage.listProviders.mockReturnValue({
          items: [
            { id: claudeProviderId, name: 'claude' },
            { id: agyProviderId, name: 'agy' },
          ],
          total: 2,
          limit: 100,
          offset: 0,
        });

        // Mock existing data (empty project)
        storage.listPrompts.mockReturnValue({
          items: [],
          total: 0,
          limit: 10000,
          offset: 0,
        });
        storage.listAgentProfiles.mockReturnValue({
          items: [],
          total: 0,
          limit: 10000,
          offset: 0,
        });
        storage.listAgents.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        storage.listStatuses.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        sessions.getActiveSessionsForProject.mockReturnValue([]);
        settings.updateSettings.mockReturnValue(undefined);

        // Mock create operations
        storage.createStatus.mockReturnValue({ id: 'new-status-1' });
        storage.createAgentProfile.mockReturnValue({ id: 'new-profile-1' });
        storage.createAgent.mockReturnValue({ id: 'new-agent-1' });

        await service.importProject({
          vaultAccess: 'apply',
          projectId,
          payload,
          dryRun: false,
        });

        // One profile per family: Coder Claude (coder) + Reviewer Agy (reviewer). Coder Agy is
        // the same-family sibling and must NOT be created (would violate family uniqueness).
        expect(storage.createAgentProfile).toHaveBeenCalledTimes(2);

        const createdProfiles = storage.createAgentProfile.mock.calls.map((call) => call[0].name);
        expect(createdProfiles).toContain('Coder Claude');
        expect(createdProfiles).toContain('Reviewer Agy');
        expect(createdProfiles).not.toContain('Coder Agy');

        jest.restoreAllMocks();
      });

      it('should assign agent to original profile provider when all providers available (no mapping)', async () => {
        // This tests the bug fix: when all providers are available (no mapping needed),
        // agents should use their original profile's provider, not the first one in template order
        const codexProfileId = '11111111-1111-1111-1111-111111111111';
        const claudeProfileId = '22222222-2222-2222-2222-222222222222';
        const coderAgentId = '33333333-3333-3333-3333-333333333333';
        const codexProviderId = '44444444-4444-4444-4444-444444444444';
        const claudeProviderId = '55555555-5555-5555-5555-555555555555';

        const payload = {
          prompts: [],
          profiles: [
            // IMPORTANT: Codex profile comes FIRST in the array
            {
              id: codexProfileId,
              name: 'CodeGPT',
              provider: { name: 'codex' },
              familySlug: 'coder',
            },
            // Claude profile comes SECOND in the array
            {
              id: claudeProfileId,
              name: 'CodeOpus',
              provider: { name: 'claude' },
              familySlug: 'coder',
            },
          ],
          // Agent is assigned to Claude profile (second in array)
          agents: [
            { id: coderAgentId, name: 'Coder', profileId: claudeProfileId, isProjectOwner: false },
          ],
          statuses: [{ label: 'To Do', color: '#3b82f6', position: 0, mcpHidden: false }],
        };

        jest.spyOn(devchainShared.ExportSchema, 'parse').mockReturnValue(mockParseResult(payload));

        // BOTH providers are available - this is the key condition
        storage.listProviders.mockReturnValue({
          items: [
            { id: codexProviderId, name: 'codex' },
            { id: claudeProviderId, name: 'claude' },
          ],
          total: 2,
          limit: 100,
          offset: 0,
        });

        // Mock existing data (empty project)
        storage.listPrompts.mockReturnValue({
          items: [],
          total: 0,
          limit: 10000,
          offset: 0,
        });
        storage.listAgentProfiles.mockReturnValue({
          items: [],
          total: 0,
          limit: 10000,
          offset: 0,
        });
        storage.listAgents.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        storage.listStatuses.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        sessions.getActiveSessionsForProject.mockReturnValue([]);
        settings.updateSettings.mockReturnValue(undefined);

        // Track profile ID mappings
        let newClaudeProfileId: string | undefined;
        storage.createAgentProfile.mockImplementation((input) => {
          const id = `new-profile-${input.name}`;
          if (input.name === 'CodeOpus') {
            newClaudeProfileId = id;
          }
          return { id };
        });
        storage.createStatus.mockReturnValue({ id: 'new-status-1' });

        // Track which profile the agent is assigned to
        let agentAssignedProfileId: string | undefined;
        storage.createAgent.mockImplementation((input) => {
          agentAssignedProfileId = input.profileId;
          return { id: 'new-agent-1' };
        });

        // Import WITHOUT providing familyProviderMappings (all providers available)
        await service.importProject({
          vaultAccess: 'apply',
          projectId,
          payload,
          dryRun: false,
          // No familyProviderMappings - should use original provider assignment
        });

        // Agent should be assigned to Claude profile (original assignment), NOT Codex (first in array)
        expect(agentAssignedProfileId).toBe(newClaudeProfileId);

        jest.restoreAllMocks();
      });

      it('should fall back to first available provider when original provider is not available', async () => {
        // When the agent's original provider is unavailable, fall back to first available
        const codexProfileId = '11111111-1111-1111-1111-111111111111';
        const claudeProfileId = '22222222-2222-2222-2222-222222222222';
        const coderAgentId = '33333333-3333-3333-3333-333333333333';
        const claudeProviderId = '55555555-5555-5555-5555-555555555555';

        const payload = {
          prompts: [],
          profiles: [
            // Codex profile comes FIRST
            {
              id: codexProfileId,
              name: 'CodeGPT',
              provider: { name: 'codex' },
              familySlug: 'coder',
            },
            // Claude profile comes SECOND
            {
              id: claudeProfileId,
              name: 'CodeOpus',
              provider: { name: 'claude' },
              familySlug: 'coder',
            },
          ],
          // Agent is assigned to Codex profile (first in array)
          agents: [
            { id: coderAgentId, name: 'Coder', profileId: codexProfileId, isProjectOwner: false },
          ],
          statuses: [{ label: 'To Do', color: '#3b82f6', position: 0, mcpHidden: false }],
        };

        jest.spyOn(devchainShared.ExportSchema, 'parse').mockReturnValue(mockParseResult(payload));

        // Only Claude is available - Codex (agent's original) is missing
        storage.listProviders.mockReturnValue({
          items: [{ id: claudeProviderId, name: 'claude' }],
          total: 1,
          limit: 100,
          offset: 0,
        });

        // Mock existing data (empty project)
        storage.listPrompts.mockReturnValue({
          items: [],
          total: 0,
          limit: 10000,
          offset: 0,
        });
        storage.listAgentProfiles.mockReturnValue({
          items: [],
          total: 0,
          limit: 10000,
          offset: 0,
        });
        storage.listAgents.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        storage.listStatuses.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        sessions.getActiveSessionsForProject.mockReturnValue([]);
        settings.updateSettings.mockReturnValue(undefined);

        // Track profile ID mappings
        let newClaudeProfileId: string | undefined;
        storage.createAgentProfile.mockImplementation((input) => {
          const id = `new-profile-${input.name}`;
          if (input.name === 'CodeOpus') {
            newClaudeProfileId = id;
          }
          return { id };
        });
        storage.createStatus.mockReturnValue({ id: 'new-status-1' });

        // Track which profile the agent is assigned to
        let agentAssignedProfileId: string | undefined;
        storage.createAgent.mockImplementation((input) => {
          agentAssignedProfileId = input.profileId;
          return { id: 'new-agent-1' };
        });

        // Import with mapping since Codex is unavailable
        await service.importProject({
          vaultAccess: 'apply',
          projectId,
          payload,
          dryRun: false,
          familyProviderMappings: { coder: 'claude' },
        });

        // Agent should be assigned to Claude profile (mapped provider) since Codex is unavailable
        expect(agentAssignedProfileId).toBe(newClaudeProfileId);

        jest.restoreAllMocks();
      });

      it('should return structured readiness when canImport is false', async () => {
        const payload = {
          prompts: [],
          profiles: [
            {
              id: profileId1,
              name: 'Special Profile',
              provider: { name: 'special-provider' },
              familySlug: 'special',
            },
          ],
          agents: [
            { id: agentId, name: 'Special Agent', profileId: profileId1, isProjectOwner: false },
          ],
          statuses: [{ label: 'To Do', color: '#3b82f6', position: 0, mcpHidden: false }],
        };

        jest.spyOn(devchainShared.ExportSchema, 'parse').mockReturnValue(mockParseResult(payload));

        // No providers available at all
        storage.listProviders.mockReturnValue({
          items: [],
          total: 0,
          limit: 100,
          offset: 0,
        });

        // Mock existing data (empty project)
        storage.listPrompts.mockReturnValue({
          items: [],
          total: 0,
          limit: 10000,
          offset: 0,
        });
        storage.listAgentProfiles.mockReturnValue({
          items: [],
          total: 0,
          limit: 10000,
          offset: 0,
        });
        storage.listAgents.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        storage.listStatuses.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });

        const result = await service.importProject({
          vaultAccess: 'apply',
          projectId,
          payload,
          dryRun: false,
          familyProviderMappings: { special: 'anything' },
        });

        expect(result).toMatchObject({
          success: false,
          mutationStarted: false,
          readiness: {
            ready: false,
            issues: [{ code: 'provider_mapping_required' }],
          },
          providerMappingRequired: { canImport: false },
        });

        jest.restoreAllMocks();
      });

      it('refuses a replacement until the caller chooses between installed substitute variants', async () => {
        const payload = {
          prompts: [],
          profiles: [
            {
              id: profileId1,
              name: 'Coder Codex',
              provider: { name: 'codex' },
              familySlug: 'coder',
            },
            {
              id: profileId2,
              name: 'Coder Claude',
              provider: { name: 'claude' },
              familySlug: 'coder',
            },
            {
              id: '55555555-5555-4555-8555-555555555555',
              name: 'Coder Copilot',
              provider: { name: 'copilot' },
              familySlug: 'coder',
            },
          ],
          agents: [{ id: agentId, name: 'Coder', profileId: profileId1, isProjectOwner: false }],
          statuses: [{ label: 'To Do', color: '#3b82f6', position: 0, mcpHidden: false }],
        };

        jest.spyOn(devchainShared.ExportSchema, 'parse').mockReturnValue(mockParseResult(payload));

        storage.listProviders.mockReturnValue({
          items: [
            { id: providerId, name: 'claude' },
            { id: 'copilot-id', name: 'copilot' },
          ],
          total: 2,
          limit: 100,
          offset: 0,
        });

        // Mock existing data (empty project)
        storage.listPrompts.mockReturnValue({
          items: [],
          total: 0,
          limit: 10000,
          offset: 0,
        });
        storage.listAgentProfiles.mockReturnValue({
          items: [],
          total: 0,
          limit: 10000,
          offset: 0,
        });
        storage.listAgents.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        storage.listStatuses.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });

        // Non-dry-run without mappings should return providerMappingRequired
        const result = await service.importProject({
          vaultAccess: 'apply',
          projectId,
          payload,
          dryRun: false,
          // No familyProviderMappings provided
        });

        expect(result.success).toBe(false);
        const mappingRequired =
          'providerMappingRequired' in result ? result.providerMappingRequired : undefined;
        expect(mappingRequired).toBeDefined();
        expect(mappingRequired?.missingProviders).toContain('codex');
        expect(mappingRequired?.canImport).toBe(true);
        expect(mappingRequired?.familyAlternatives).toHaveLength(1);
        expect(mappingRequired?.familyAlternatives[0].familySlug).toBe('coder');

        jest.restoreAllMocks();
      });
    });

    describe('providerConfigs import', () => {
      const projectId = 'project-123';
      const providerId = 'provider-claude-id';

      it('should create provider configs and update agents with providerConfigId when importing new format', async () => {
        const payload = {
          prompts: [],
          profiles: [
            {
              id: 'profile-1',
              name: 'Test Profile',
              provider: { name: 'claude' },
              familySlug: 'coder',
              providerConfigs: [
                {
                  name: 'claude',
                  providerName: 'claude',
                  options: '--model claude-3',
                  env: { ANTHROPIC_API_KEY: 'sk-xxx' },
                },
              ],
            },
          ],
          agents: [
            {
              id: 'agent-1',
              name: 'Test Agent',
              profileId: 'profile-1',
              isProjectOwner: false,
              providerConfigName: 'claude',
            },
          ],
          statuses: [{ label: 'To Do', color: '#3b82f6', position: 0, mcpHidden: false }],
        };

        jest.spyOn(devchainShared.ExportSchema, 'parse').mockReturnValue(mockParseResult(payload));

        storage.listProviders.mockReturnValue({
          items: [{ id: providerId, name: 'claude' }],
          total: 1,
          limit: 100,
          offset: 0,
        });
        storage.listPrompts.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        storage.listAgentProfiles.mockReturnValue({
          items: [],
          total: 0,
          limit: 10000,
          offset: 0,
        });
        storage.listAgents.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        storage.listStatuses.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        sessions.getActiveSessionsForProject.mockReturnValue([]);

        storage.createStatus.mockReturnValue({ id: 'new-status-1' });
        storage.createAgentProfile.mockReturnValue({ id: 'new-profile-1' });
        storage.createProfileProviderConfig.mockReturnValue({ id: 'new-config-1' });
        storage.createAgent.mockReturnValue({ id: 'new-agent-1' });

        await service.importProject({
          vaultAccess: 'apply',
          projectId,
          payload,
          dryRun: false,
        });

        // Verify provider config was created
        expect(storage.createProfileProviderConfig).toHaveBeenCalledWith({
          profileId: 'new-profile-1',
          providerId,
          name: 'claude',
          description: null,
          options: '--model claude-3',
          env: { ANTHROPIC_API_KEY: 'sk-xxx' },
          model: null,
          effort: null,
        });

        // Verify agent was created with providerConfigId
        expect(storage.createAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'Test Agent',
            profileId: 'new-profile-1',
            providerConfigId: 'new-config-1',
          }),
        );

        jest.restoreAllMocks();
      });

      it('should handle backward compatibility with legacy format (no providerConfigs)', async () => {
        // Phase 4: Legacy format now creates a default config since providerConfigId is required
        const payload = {
          prompts: [],
          profiles: [
            {
              id: 'profile-1',
              name: 'Legacy Profile',
              provider: { name: 'claude' },
              familySlug: 'coder',
              // No providerConfigs field
            },
          ],
          agents: [
            {
              id: 'agent-1',
              name: 'Legacy Agent',
              profileId: 'profile-1',
              isProjectOwner: false,
              // No providerConfigName
            },
          ],
          statuses: [{ label: 'To Do', color: '#3b82f6', position: 0, mcpHidden: false }],
        };

        jest.spyOn(devchainShared.ExportSchema, 'parse').mockReturnValue(mockParseResult(payload));

        storage.listProviders.mockReturnValue({
          items: [{ id: providerId, name: 'claude' }],
          total: 1,
          limit: 100,
          offset: 0,
        });
        storage.listPrompts.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        storage.listAgentProfiles.mockReturnValue({
          items: [],
          total: 0,
          limit: 10000,
          offset: 0,
        });
        storage.listAgents.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        storage.listStatuses.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        sessions.getActiveSessionsForProject.mockReturnValue([]);

        storage.createStatus.mockReturnValue({ id: 'new-status-1' });
        storage.createAgentProfile.mockReturnValue({ id: 'new-profile-1' });
        storage.createProfileProviderConfig.mockReturnValue({ id: 'default-config-1' });
        storage.createAgent.mockReturnValue({ id: 'new-agent-1' });

        await service.importProject({
          vaultAccess: 'apply',
          projectId,
          payload,
          dryRun: false,
        });

        // Verify a default provider config WAS created for legacy format (Phase 4: providerConfigId is NOT NULL)
        expect(storage.createProfileProviderConfig).toHaveBeenCalledWith(
          expect.objectContaining({
            profileId: 'new-profile-1',
            providerId: providerId,
          }),
        );

        // Verify agent was created WITH providerConfigId (Phase 4: required)
        expect(storage.createAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'Legacy Agent',
            profileId: 'new-profile-1',
            providerConfigId: 'default-config-1',
            modelOverride: null,
          }),
        );

        jest.restoreAllMocks();
      });

      it('round-trips agent modelOverride values through export and import', async () => {
        const projectId = 'project-123';
        const providerId = 'provider-claude-id';
        const profileId = 'profile-1';
        const providerConfigId = 'config-1';

        storage.getProject.mockReturnValue({
          id: projectId,
          name: 'Round Trip Project',
          rootPath: '/test/path',
          isTemplate: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
        storage.listPrompts.mockReturnValue({ items: [], total: 0, limit: 1000, offset: 0 });
        storage.listAgentProfiles.mockReturnValue({
          items: [
            {
              id: profileId,
              name: 'Runner',
              providerId,
              familySlug: 'coder',
              options: null,
              instructions: null,
              temperature: null,
              maxTokens: null,
            },
          ],
          total: 1,
          limit: 1000,
          offset: 0,
        });
        storage.listAgents.mockReturnValue({
          items: [
            {
              id: 'agent-1',
              name: 'Coder',
              profileId,
              providerConfigId,
              description: null,
              modelOverride: 'openai/gpt-5',
            },
            {
              id: 'agent-2',
              name: 'Reviewer',
              profileId,
              providerConfigId,
              description: null,
              modelOverride: null,
            },
          ],
          total: 2,
          limit: 1000,
          offset: 0,
        });
        storage.listStatuses.mockReturnValue({
          items: [{ id: 'status-1', label: 'To Do', color: '#3b82f6', position: 0 }],
          total: 1,
          limit: 1000,
          offset: 0,
        });
        storage.listWatchers.mockReturnValue([]);
        storage.listSubscribers.mockReturnValue([]);
        storage.getInitialSessionPrompt.mockReturnValue(null);
        storage.listProvidersByIds.mockReturnValue([{ id: providerId, name: 'claude' }]);
        storage.listProfileProviderConfigsByProfile.mockReturnValue([
          {
            id: providerConfigId,
            profileId,
            providerId,
            name: 'claude',
            options: null,
            env: null,
            position: 0,
          },
        ]);

        const exported = await service.exportProject(projectId);
        expect(exported.agents).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: 'Coder', modelOverride: 'openai/gpt-5' }),
            expect.objectContaining({ name: 'Reviewer', modelOverride: null }),
          ]),
        );

        storage.listProviders.mockReturnValue({
          items: [{ id: providerId, name: 'claude' }],
          total: 1,
          limit: 100,
          offset: 0,
        });
        storage.listPrompts.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        storage.listAgentProfiles.mockReturnValue({
          items: [],
          total: 0,
          limit: 10000,
          offset: 0,
        });
        storage.listAgents.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        storage.listStatuses.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        sessions.getActiveSessionsForProject.mockReturnValue([]);
        storage.createStatus.mockReturnValue({ id: 'new-status-1' });
        storage.createAgentProfile.mockReturnValue({ id: 'new-profile-1' });
        storage.createProfileProviderConfig.mockReturnValue({ id: 'new-config-1' });
        storage.createAgent
          .mockReturnValueOnce({ id: 'new-agent-1' })
          .mockReturnValueOnce({ id: 'new-agent-2' });

        const { _manifest: _omittedManifest, ...importPayload } = exported;
        void _omittedManifest;
        jest.spyOn(devchainShared.ExportSchema, 'parse').mockReturnValue(
          mockParseResult({
            ...importPayload,
            agents: importPayload.agents.map((agent) => ({ isProjectOwner: false, ...agent })),
            teams: importPayload.teams?.map((team) => ({
              allowTeamLeadCreateAgents: false,
              ...team,
            })),
            // Export emits nullable provider/env and omits defaulted fields; parse output
            // requires both non-null, and the import path maps empty env back to null.
            profiles: importPayload.profiles.map((profile) => ({
              ...profile,
              provider: profile.provider ?? { name: 'unknown' },
              providerConfigs: profile.providerConfigs?.map((config) => ({
                ...config,
                env: config.env ?? {},
              })),
            })),
          }),
        );

        await service.importProject({
          vaultAccess: 'apply',
          projectId,
          payload: importPayload,
          dryRun: false,
        });

        expect(storage.createAgent).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({
            name: 'Coder',
            modelOverride: 'openai/gpt-5',
          }),
        );
        expect(storage.createAgent).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({
            name: 'Reviewer',
            modelOverride: null,
          }),
        );

        jest.restoreAllMocks();
      });
    });

    describe('presets import', () => {
      it('stores imported presets preserving modelOverride values', async () => {
        const projectId = 'project-123';
        const payload = {
          prompts: [],
          profiles: [],
          agents: [],
          statuses: [],
          presets: [
            {
              name: 'with-model',
              agentConfigs: [
                {
                  agentName: 'Coder',
                  providerConfigName: 'claude-config',
                  modelOverride: 'openai/gpt-5',
                },
              ],
            },
          ],
        };

        jest.spyOn(devchainShared.ExportSchema, 'parse').mockReturnValue(mockParseResult(payload));

        storage.listProviders.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
        storage.listPrompts.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        storage.listAgentProfiles.mockReturnValue({
          items: [],
          total: 0,
          limit: 10000,
          offset: 0,
        });
        storage.listAgents.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        storage.listStatuses.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        sessions.getActiveSessionsForProject.mockReturnValue([]);
        settings.updateSettings.mockReturnValue(undefined);

        await service.importProject({ vaultAccess: 'apply', projectId, payload, dryRun: false });

        expect(settings.mergeProjectTemplatePresets).toHaveBeenCalledWith(
          projectId,
          payload.presets,
          [],
          [],
        );
      });

      it('stores legacy imported presets without modelOverride (backward compatibility)', async () => {
        const projectId = 'project-123';
        const payload = {
          prompts: [],
          profiles: [],
          agents: [],
          statuses: [],
          presets: [
            {
              name: 'legacy',
              agentConfigs: [{ agentName: 'Coder', providerConfigName: 'claude-config' }],
            },
          ],
        };

        jest.spyOn(devchainShared.ExportSchema, 'parse').mockReturnValue(mockParseResult(payload));

        storage.listProviders.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
        storage.listPrompts.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        storage.listAgentProfiles.mockReturnValue({
          items: [],
          total: 0,
          limit: 10000,
          offset: 0,
        });
        storage.listAgents.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        storage.listStatuses.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
        sessions.getActiveSessionsForProject.mockReturnValue([]);
        settings.updateSettings.mockReturnValue(undefined);

        await service.importProject({ vaultAccess: 'apply', projectId, payload, dryRun: false });

        expect(settings.mergeProjectTemplatePresets).toHaveBeenCalledWith(
          projectId,
          payload.presets,
          [],
          [],
        );
      });
    });
  });

  describe('importProject providerSettings', () => {
    const projectId = 'project-123';

    function buildMinimalPayload(
      providerSettings?: Array<{
        name: string;
        autoCompactThreshold?: number | null;
      }>,
      providerModels?: Array<{ providerName: string; models: string[] }>,
    ) {
      return mockParseResult({
        providerModels: providerModels ?? [],
        ...(providerSettings !== undefined ? { providerSettings } : {}),
      });
    }

    function setupImportMocks() {
      storage.listPrompts.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
      storage.listAgentProfiles.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
      storage.listAgents.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
      storage.listStatuses.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
      storage.listWatchers.mockReturnValue([]);
      storage.listSubscribers.mockReturnValue([]);
      storage.listEpics.mockReturnValue({ items: [], total: 0, limit: 100000, offset: 0 });
    }

    it('should import correctly when template has no providerSettings (backward compat)', async () => {
      const payload = buildMinimalPayload();
      jest.spyOn(devchainShared.ExportSchema, 'parse').mockReturnValue(payload);
      setupImportMocks();

      storage.listProviders.mockReturnValue({
        items: [{ id: 'prov-1', name: 'claude', autoCompactThreshold: null }],
        total: 1,
        limit: 100,
        offset: 0,
      });

      await service.importProject({ vaultAccess: 'apply', projectId, payload, dryRun: false });

      expect(storage.mergeProviderSettings).not.toHaveBeenCalled();

      jest.restoreAllMocks();
    });

    it('should import providerModels for matching local providers', async () => {
      const payload = buildMinimalPayload(undefined, [
        { providerName: 'claude', models: ['anthropic/claude-sonnet-4-5', 'openai/gpt-5'] },
      ]);
      jest.spyOn(devchainShared.ExportSchema, 'parse').mockReturnValue(payload);
      setupImportMocks();

      storage.listProviders.mockReturnValue({
        items: [{ id: 'prov-1', name: 'claude', autoCompactThreshold: null }],
        total: 1,
        limit: 100,
        offset: 0,
      });
      storage.bulkCreateProviderModels.mockReturnValue({
        added: ['anthropic/claude-sonnet-4-5', 'openai/gpt-5'],
        existing: [],
      });

      await service.importProject({ vaultAccess: 'apply', projectId, payload, dryRun: false });

      expect(storage.bulkCreateProviderModels).toHaveBeenCalledTimes(1);
      expect(storage.bulkCreateProviderModels).toHaveBeenCalledWith('prov-1', [
        'anthropic/claude-sonnet-4-5',
        'openai/gpt-5',
      ]);

      jest.restoreAllMocks();
    });

    it('should skip providerModels entries when provider is not found locally', async () => {
      const payload = buildMinimalPayload(undefined, [
        { providerName: 'missing-provider', models: ['model-a'] },
      ]);
      jest.spyOn(devchainShared.ExportSchema, 'parse').mockReturnValue(payload);
      setupImportMocks();

      storage.listProviders.mockReturnValue({
        items: [{ id: 'prov-1', name: 'claude', autoCompactThreshold: null }],
        total: 1,
        limit: 100,
        offset: 0,
      });

      await service.importProject({ vaultAccess: 'apply', projectId, payload, dryRun: false });

      expect(storage.bulkCreateProviderModels).not.toHaveBeenCalled();

      jest.restoreAllMocks();
    });

    it('should deduplicate existing models via bulkCreateProviderModels existing result', async () => {
      const payload = buildMinimalPayload(undefined, [
        { providerName: 'claude', models: ['anthropic/claude-sonnet-4-5', 'openai/gpt-5'] },
      ]);
      jest.spyOn(devchainShared.ExportSchema, 'parse').mockReturnValue(payload);
      setupImportMocks();

      storage.listProviders.mockReturnValue({
        items: [{ id: 'prov-1', name: 'claude', autoCompactThreshold: null }],
        total: 1,
        limit: 100,
        offset: 0,
      });
      storage.bulkCreateProviderModels.mockReturnValue({
        added: ['openai/gpt-5'],
        existing: ['anthropic/claude-sonnet-4-5'],
      });

      const result = await service.importProject({
        vaultAccess: 'apply',
        projectId,
        payload,
        dryRun: false,
      });

      expect(storage.bulkCreateProviderModels).toHaveBeenCalledTimes(1);
      expect(result.success).toBe(true);

      jest.restoreAllMocks();
    });

    it('should no-op when providerModels is an empty array', async () => {
      const payload = buildMinimalPayload(undefined, []);
      jest.spyOn(devchainShared.ExportSchema, 'parse').mockReturnValue(payload);
      setupImportMocks();

      storage.listProviders.mockReturnValue({
        items: [{ id: 'prov-1', name: 'claude', autoCompactThreshold: null }],
        total: 1,
        limit: 100,
        offset: 0,
      });

      await service.importProject({ vaultAccess: 'apply', projectId, payload, dryRun: false });

      expect(storage.bulkCreateProviderModels).not.toHaveBeenCalled();
      expect(storage.listProviders).toHaveBeenCalledTimes(2);

      jest.restoreAllMocks();
    });

    it('should preserve providerModels names and order on export/import round trip', async () => {
      storage.listPrompts.mockReturnValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgentProfiles.mockReturnValue({
        items: [{ id: 'prof-1', name: 'Test Profile' }],
        total: 1,
        limit: 1000,
        offset: 0,
      });
      storage.listProfileProviderConfigsByProfile.mockReturnValue([
        {
          id: 'config-1',
          profileId: 'prof-1',
          providerId: 'prov-1',
          name: 'default',
          options: null,
          env: null,
          position: 0,
          createdAt: '',
          updatedAt: '',
        },
      ]);
      storage.listProvidersByIds.mockReturnValue([
        { id: 'prov-1', name: 'claude', autoCompactThreshold: null },
      ]);
      storage.listProviderModelsByProviderIds.mockReturnValue([
        {
          id: 'model-1',
          providerId: 'prov-1',
          name: 'anthropic/claude-opus-4-1',
          position: 1,
          createdAt: '',
          updatedAt: '',
        },
        {
          id: 'model-2',
          providerId: 'prov-1',
          name: 'anthropic/claude-sonnet-4-5',
          position: 2,
          createdAt: '',
          updatedAt: '',
        },
      ]);
      storage.listAgents.mockReturnValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listStatuses.mockReturnValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.getInitialSessionPrompt.mockReturnValue(null);
      storage.listWatchers.mockReturnValue([]);
      storage.listSubscribers.mockReturnValue([]);

      const exported = await service.exportProject(projectId);
      expect(exported.providerModels).toEqual([
        {
          providerName: 'claude',
          models: ['anthropic/claude-opus-4-1', 'anthropic/claude-sonnet-4-5'],
        },
      ]);

      setupImportMocks();
      storage.listProviders.mockReturnValue({
        items: [{ id: 'prov-1', name: 'claude', autoCompactThreshold: null }],
        total: 1,
        limit: 100,
        offset: 0,
      });
      storage.bulkCreateProviderModels.mockReturnValue({
        added: ['anthropic/claude-opus-4-1', 'anthropic/claude-sonnet-4-5'],
        existing: [],
      });

      const importPayload = buildMinimalPayload(undefined, exported.providerModels);
      jest.spyOn(devchainShared.ExportSchema, 'parse').mockReturnValue(importPayload);

      await service.importProject({
        vaultAccess: 'apply',
        projectId,
        payload: importPayload,
        dryRun: false,
      });

      expect(storage.bulkCreateProviderModels).toHaveBeenCalledTimes(1);
      expect(storage.bulkCreateProviderModels).toHaveBeenCalledWith('prov-1', [
        'anthropic/claude-opus-4-1',
        'anthropic/claude-sonnet-4-5',
      ]);

      jest.restoreAllMocks();
    });
  });

  describe('importProject scheduledEpics', () => {
    const projectId = 'project-123';
    const profId = '11111111-1111-1111-1111-111111111111';
    const provId = '33333333-3333-3333-3333-333333333333';
    const agentId = '22222222-2222-2222-2222-222222222222';

    function makePayload(scheduledEpics: ParsedExport['scheduledEpics']) {
      const payload = {
        prompts: [],
        profiles: [
          {
            id: profId,
            name: 'Test Profile',
            provider: { id: provId, name: 'claude' },
            options: null,
            instructions: null,
            temperature: null,
            maxTokens: null,
          },
        ],
        agents: [
          {
            id: agentId,
            name: 'Coder',
            profileId: profId,
            isProjectOwner: false,
            description: null,
            modelOverride: null,
          },
        ],
        statuses: [],
        scheduledEpics,
      };
      jest.spyOn(devchainShared.ExportSchema, 'parse').mockReturnValue(mockParseResult(payload));
      return payload;
    }

    const defaultSchedule = {
      name: 'Daily Task',
      cronExpression: '0 9 * * 1-5',
      timezone: 'America/New_York',
      enabled: true,
      titleTemplate: 'Daily {{date}}',
      descriptionTemplate: null,
      templateStatusLabel: null,
      templateParentEpicTitle: null,
      templateAgentName: 'Coder',
      templateTags: ['daily'],
      allowOverlap: false,
      missedRunPolicy: 'skip' as const,
    };

    beforeEach(() => {
      storage.listProviders.mockReturnValue({
        items: [{ id: provId, name: 'claude' }],
        total: 1,
        limit: 100,
        offset: 0,
      });
      storage.listPrompts.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listAgentProfiles.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listAgents.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listStatuses.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.createAgentProfile.mockReturnValue({ id: 'new-prof-1' });
      storage.createAgent.mockReturnValue({ id: 'new-agent-1' });
    });

    it('should preserve enabled=false state during import', async () => {
      const payload = makePayload([{ ...defaultSchedule, enabled: false }]);

      await service.importProject({ vaultAccess: 'apply', projectId, payload, dryRun: false });

      expect(storage.createScheduledEpic).toHaveBeenCalledWith(
        expect.objectContaining({ enabled: false }),
      );
      jest.restoreAllMocks();
    });

    it('deletes unmatched schedules before importing new ones', async () => {
      storage.listScheduledEpics.mockReturnValue({
        items: [
          { ...defaultSchedule, id: 'old-sched-1', name: 'Old first schedule' },
          { ...defaultSchedule, id: 'old-sched-2', name: 'Old second schedule' },
        ],
        total: 2,
      });
      const payload = makePayload([defaultSchedule]);

      await service.importProject({ vaultAccess: 'apply', projectId, payload, dryRun: false });

      expect(storage.deleteScheduledEpic).toHaveBeenCalledWith('old-sched-1');
      expect(storage.deleteScheduledEpic).toHaveBeenCalledWith('old-sched-2');
      expect(storage.createScheduledEpic).toHaveBeenCalledTimes(1);
      jest.restoreAllMocks();
    });

    it('should set templateAgentId to null when agent name not found', async () => {
      const payload = makePayload([{ ...defaultSchedule, templateAgentName: 'NonExistent' }]);

      await service.importProject({ vaultAccess: 'apply', projectId, payload, dryRun: false });

      expect(storage.createScheduledEpic).toHaveBeenCalledWith(
        expect.objectContaining({ templateAgentId: null }),
      );
      jest.restoreAllMocks();
    });

    it('exposes sessionPreservation counts in result — mixed preserve/delete scenario', async () => {
      const projectId = 'project-123';
      const profTplId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
      const provId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
      const agentTplId = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

      // Two old agents: Coder (will match) and Reviewer (will not match new template)
      storage.listAgents.mockReturnValue({
        items: [
          { id: 'old-a-coder', name: 'Coder', profileId: 'old-profile-1' },
          { id: 'old-a-reviewer', name: 'Reviewer', profileId: 'old-profile-1' },
        ],
        total: 2,
        limit: 10000,
        offset: 0,
      });
      storage.listAgentProfiles.mockReturnValue({
        items: [{ id: 'old-profile-1', name: 'Default Profile' }],
        total: 1,
        limit: 10000,
        offset: 0,
      });
      storage.listPrompts.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
      storage.listStatuses.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });

      storage.listProviders.mockReturnValue({
        items: [{ id: provId, name: 'claude' }],
        total: 1,
        limit: 100,
        offset: 0,
      });

      // Coder has sess-1; Reviewer has sess-2
      storage.parkSessionsFromAgents.mockReturnValue(
        new Map([
          ['old-a-coder', ['sess-1']],
          ['old-a-reviewer', ['sess-2']],
        ]),
      );

      storage.applySessionPlan.mockReturnValue({ byName: 1, byFamily: 0, deleted: 1 });

      // New template includes only Coder
      const payload = {
        profiles: [{ id: profTplId, name: 'Default Profile', provider: { name: 'claude' } }],
        agents: [{ id: agentTplId, name: 'Coder', profileId: profTplId, isProjectOwner: false }],
        statuses: [],
        prompts: [],
      };

      storage.createAgentProfile.mockReturnValue({ id: 'new-profile-1' });
      storage.createProfileProviderConfig.mockReturnValue({ id: 'new-config-1' });
      storage.createAgent.mockReturnValue({ id: 'new-coder-id', name: 'Coder' });
      settings.updateSettings.mockReturnValue(undefined);

      jest.spyOn(devchainShared.ExportSchema, 'parse').mockReturnValue(mockParseResult(payload));

      const result = await service.importProject({
        vaultAccess: 'apply',
        projectId,
        payload,
        dryRun: false,
      });

      expect(result).toMatchObject({
        success: true,
        sessionPreservation: { preservedCount: 1, removedCount: 1 },
      });
      expect(storage.applySessionPlan).toHaveBeenCalledWith(
        [{ sessionId: 'sess-1', newAgentId: 'new-coder-id' }],
        [],
        [{ projectId, familySlug: null, sessionIds: ['sess-2'] }],
      );

      jest.restoreAllMocks();
    });
  });
});
