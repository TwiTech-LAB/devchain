import { Test, TestingModule } from '@nestjs/testing';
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
import * as devchainShared from '@devchain/shared';

jest.mock('../../../common/logging/logger', () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }),
}));

type ParsedExport = ReturnType<typeof devchainShared.ExportSchema.parse>;

// Completes the fields ExportSchema.parse() defaults so round-trip payloads type-check.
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

import { createMockProject, createMockSessionPlanCounts } from '../../../../test/factories';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { createProjectWriteGateStub } from '../../storage/write-gate/testing/project-write-gate.stub';
import { mockReplaceStorage } from '../testing/mock-replace-storage';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';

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
    listPrompts: jest.Mock;
    getPrompt: jest.Mock;
    listAgentProfiles: jest.Mock;
    listAgents: jest.Mock;
    listStatuses: jest.Mock;
    getInitialSessionPrompt: jest.Mock;
    getProvider: jest.Mock;
    updateProvider: jest.Mock;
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
    getTemplateFromFilePath: jest.Mock;
  };

  beforeEach(async () => {
    storage = {
      getProject: jest.fn().mockResolvedValue(
        createMockProject({
          id: 'project-123',
          description: 'A test project',
          rootPath: '/test/path',
        }),
      ),
      listProviders: jest.fn(),
      listProvidersByIds: jest.fn().mockResolvedValue([]),
      listEnvScopesByProviderIds: jest.fn().mockReturnValue(new Map()),
      listProviderModelsByProviderIds: jest.fn().mockResolvedValue([]),
      listProviderEffortsByProviderIds: jest.fn().mockResolvedValue([]),
      bulkCreateProviderModels: jest.fn().mockResolvedValue({ added: [], existing: [] }),
      listPrompts: jest.fn(),
      getPrompt: jest.fn(),
      listAgentProfiles: jest.fn(),
      listAgents: jest.fn(),
      listStatuses: jest.fn(),
      getInitialSessionPrompt: jest.fn(),
      getProvider: jest.fn(),
      updateProvider: jest.fn(),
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
      countEpicsByStatus: jest.fn().mockResolvedValue(0),
      listEpics: jest.fn().mockReturnValue({ items: [], total: 0, limit: 1000, offset: 0 }),
      updateEpic: jest.fn(),
      updateStatus: jest.fn(),
      updateEpicsStatus: jest.fn().mockResolvedValue(0),
      listWatchers: jest.fn().mockResolvedValue([]),
      listSubscribers: jest.fn().mockResolvedValue([]),
      listVaultFamilyAccess: jest.fn().mockResolvedValue([]),
      listScheduledEpics: jest.fn().mockReturnValue({ items: [], total: 0 }),
      createWatcher: jest.fn(),
      createSubscriber: jest.fn(),
      deleteSubscriber: jest.fn(),
      listProfileProviderConfigsByProfile: jest.fn().mockResolvedValue([]),
      createProfileProviderConfig: jest.fn().mockImplementation(async (data) => ({
        id: `config-${Date.now()}`,
        ...data,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })),
      deleteProfileProviderConfig: jest.fn().mockResolvedValue(undefined),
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
      setProjectSettings: jest.fn(),
      getSettings: jest.fn().mockReturnValue({}),
      getAutoCleanStatusIds: jest.fn().mockReturnValue([]),
      getRegistryConfig: jest.fn().mockReturnValue({ url: 'https://registry.example.com' }),
      assertProjectMapsReadable: jest.fn(),
      readStoredProjectPresets: jest.fn(),
      setProjectTemplateMetadata: jest.fn().mockResolvedValue(undefined),
      getProjectTemplateMetadata: jest.fn().mockReturnValue(null),
      getProjectPresets: jest.fn().mockReturnValue([]),
      mergeProjectTemplatePresets: jest.fn(),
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
            readTemplatePlanSettings: jest.fn(),
            setProjectSettingsInTransaction: settings.setProjectSettings,
            mergeProjectTemplatePresetsInTransaction: settings.mergeProjectTemplatePresets,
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
            listTeams: jest.fn().mockResolvedValue({ items: [] }),
            listTeamsSync: jest.fn().mockReturnValue({ items: [] }),
            createTeamInTransaction: jest.fn(),
            getTeam: jest.fn().mockResolvedValue(null),
          },
        },
        {
          provide: ProjectProviderProvisioningService,
          useValue: { provisionProject: jest.fn().mockResolvedValue({ warnings: [] }) },
        },
      ],
    }).compile();

    service = module.get<ProjectsService>(ProjectsService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('exportProject', () => {
    it('should export all agent fields including description', async () => {
      const projectId = 'project-123';

      storage.listPrompts.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgentProfiles.mockResolvedValue({
        items: [
          {
            id: 'prof-1',
            name: 'Test Profile',
            providerId: 'prov-1',
            options: '{"model":"opus"}',
            instructions: 'Profile instructions',
            temperature: 0.7,
            maxTokens: 1500,
          },
        ],
        total: 1,
        limit: 1000,
        offset: 0,
      });
      storage.listAgents.mockResolvedValue({
        items: [
          {
            id: 'agent-1',
            name: 'Test Agent',
            profileId: 'prof-1',
            description: 'Detailed agent description',
          },
        ],
        total: 1,
        limit: 1000,
        offset: 0,
      });
      storage.listStatuses.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.getInitialSessionPrompt.mockResolvedValue(null);
      storage.getProvider.mockResolvedValue({ id: 'prov-1', name: 'claude' });
      storage.listProvidersByIds.mockResolvedValue([{ id: 'prov-1', name: 'claude' }]);

      const result = await service.exportProject(projectId);

      expect(result.agents).toHaveLength(1);
      expect(result.agents[0]).toEqual({
        id: 'agent-1',
        name: 'Test Agent',
        profileId: 'prof-1',
        description: 'Detailed agent description',
        modelOverride: null,
      });
    });

    it('should export all profile fields', async () => {
      const projectId = 'project-123';

      storage.listPrompts.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgentProfiles.mockResolvedValue({
        items: [
          {
            id: 'prof-1',
            name: 'Advanced Profile',
            // Note: providerId/options removed in Phase 4
            instructions: 'Do complex tasks',
            temperature: 0.9,
            maxTokens: 4096,
          },
        ],
        total: 1,
        limit: 1000,
        offset: 0,
      });
      // Provider info now comes from configs
      storage.listProfileProviderConfigsByProfile.mockResolvedValue([
        {
          id: 'config-1',
          profileId: 'prof-1',
          providerId: 'prov-1',
          options: '{"model":"sonnet","temperature":0.5}',
          env: null,
          createdAt: '',
          updatedAt: '',
        },
      ]);
      storage.listAgents.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listStatuses.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.getInitialSessionPrompt.mockResolvedValue(null);
      storage.getProvider.mockResolvedValue({ id: 'prov-1', name: 'claude' });
      storage.listProvidersByIds.mockResolvedValue([{ id: 'prov-1', name: 'claude' }]);

      const result = await service.exportProject(projectId);

      expect(result.profiles).toHaveLength(1);
      expect(result.profiles[0]).toMatchObject({
        id: 'prof-1',
        name: 'Advanced Profile',
        provider: { id: 'prov-1', name: 'claude' },
        // options is now on providerConfigs, not directly on profile
        instructions: 'Do complex tasks',
        temperature: 0.9,
        maxTokens: 4096,
      });
    });

    it('should export all prompt fields', async () => {
      const projectId = 'project-123';

      storage.listPrompts.mockResolvedValue({
        items: [
          {
            id: 'prompt-1',
            title: 'Init Prompt',
            version: 3,
            tags: ['init', 'setup'],
          },
        ],
        total: 1,
        limit: 1000,
        offset: 0,
      });
      storage.getPrompt.mockResolvedValue({
        id: 'prompt-1',
        title: 'Init Prompt',
        content: 'Initialize the agent',
        version: 3,
        tags: ['init', 'setup'],
      });
      storage.listAgentProfiles.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgents.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listStatuses.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.getInitialSessionPrompt.mockResolvedValue(null);

      const result = await service.exportProject(projectId);

      expect(result.prompts).toHaveLength(1);
      expect(result.prompts[0]).toEqual({
        id: 'prompt-1',
        title: 'Init Prompt',
        content: 'Initialize the agent',
        version: 3,
        tags: ['init', 'setup'],
      });
    });

    it('allows a System prompt to satisfy an instruction when a Custom title duplicate exists', async () => {
      const prompts = [
        {
          id: 'prompt-custom',
          projectId: 'project-123',
          title: 'Shared SOP',
          content: 'private',
          version: 1,
          tags: ['type:custom'],
          createdAt: '',
          updatedAt: '',
        },
        {
          id: 'prompt-system',
          projectId: 'project-123',
          title: 'Shared SOP',
          content: 'shared',
          version: 1,
          tags: ['type:system'],
          createdAt: '',
          updatedAt: '',
        },
      ];
      storage.listPrompts.mockResolvedValue({
        items: prompts,
        total: prompts.length,
        limit: 1000,
        offset: 0,
      });
      storage.getPrompt.mockImplementation(async (id: string) =>
        prompts.find((prompt) => prompt.id === id),
      );
      storage.listAgentProfiles.mockResolvedValue({
        items: [
          {
            id: 'prof-1',
            name: 'Coder',
            instructions: 'Follow [[prompt:shared sop]].',
          },
        ],
        total: 1,
        limit: 1000,
        offset: 0,
      });
      storage.listAgents.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listStatuses.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.getInitialSessionPrompt.mockResolvedValue(null);

      const result = await service.exportProject('project-123');

      expect(result.profiles).toEqual([expect.objectContaining({ name: 'Coder' })]);
      expect(result.prompts).toEqual([
        expect.objectContaining({ id: 'prompt-custom', tags: ['type:custom'] }),
        expect.objectContaining({ id: 'prompt-system', tags: ['type:system'] }),
      ]);
    });

    it('includes Custom prompts and initial fields in the default export', async () => {
      const customPrompt = {
        id: 'prompt-custom',
        projectId: 'project-123',
        title: 'Private SOP',
        content: 'private',
        version: 1,
        tags: ['type:custom'],
        createdAt: '',
        updatedAt: '',
      };
      storage.listPrompts.mockResolvedValue({
        items: [customPrompt],
        total: 1,
        limit: 1000,
        offset: 0,
      });
      storage.getPrompt.mockResolvedValue(customPrompt);
      storage.listAgentProfiles.mockResolvedValue({
        items: [
          {
            id: 'prof-1',
            name: 'Coder',
            instructions: 'Follow [[prompt:Private SOP]].',
          },
        ],
        total: 1,
        limit: 1000,
        offset: 0,
      });
      storage.listAgents.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listStatuses.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.getInitialSessionPrompt.mockResolvedValue(customPrompt);

      const result = await service.exportProject('project-123');

      expect(result.prompts).toEqual([expect.objectContaining({ id: 'prompt-custom' })]);
      expect(result.initialPrompt).toEqual({
        promptId: 'prompt-custom',
        title: 'Private SOP',
      });
      expect(result.projectSettings?.initialPromptTitle).toBe('Private SOP');
    });

    it('should export all status fields', async () => {
      const projectId = 'project-123';

      storage.listPrompts.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgentProfiles.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgents.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listStatuses.mockResolvedValue({
        items: [
          { id: 'status-1', label: 'In Progress', color: '#007bff', position: 1 },
          { id: 'status-2', label: 'Done', color: '#28a745', position: 2 },
        ],
        total: 2,
        limit: 1000,
        offset: 0,
      });
      storage.getInitialSessionPrompt.mockResolvedValue(null);

      const result = await service.exportProject(projectId);

      expect(result.statuses).toHaveLength(2);
      expect(result.statuses[0]).toEqual({
        id: 'status-1',
        label: 'In Progress',
        color: '#007bff',
        position: 1,
      });
    });

    it.each([
      { label: 'off', rows: [], expected: undefined },
      {
        label: 'all agents',
        rows: [{ projectId: 'project-123', familySlug: null, familyMatched: true }],
        expected: { mode: 'all' },
      },
      {
        label: 'chosen roles, without the stale one',
        rows: [
          { projectId: 'project-123', familySlug: 'coder', familyMatched: true },
          { projectId: 'project-123', familySlug: 'gone', familyMatched: false },
          { projectId: 'project-123', familySlug: 'reviewer', familyMatched: true },
        ],
        expected: { mode: 'families', familySlugs: ['coder', 'reviewer'] },
      },
      {
        label: 'chosen roles that are all stale',
        rows: [{ projectId: 'project-123', familySlug: 'gone', familyMatched: false }],
        expected: undefined,
      },
    ])(
      'exports the Vault access of a project with the Vault $label',
      async ({ rows, expected }) => {
        const none = { items: [], total: 0, limit: 1000, offset: 0 };
        for (const list of [
          'listPrompts',
          'listAgentProfiles',
          'listAgents',
          'listStatuses',
        ] as const)
          storage[list].mockResolvedValue(none);
        storage.getInitialSessionPrompt.mockResolvedValue(null);
        storage.listVaultFamilyAccess.mockResolvedValue(rows);

        const result = await service.exportProject('project-123');

        expect(storage.listVaultFamilyAccess).toHaveBeenCalledWith({ projectId: 'project-123' });
        if (expected) expect(result.vaultAccess).toEqual(expected);
        else expect(result).not.toHaveProperty('vaultAccess');
      },
    );

    it('should export projectSettings with autoCleanStatusLabels', async () => {
      const projectId = 'project-123';

      storage.listPrompts.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgentProfiles.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgents.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listStatuses.mockResolvedValue({
        items: [
          { id: 'status-archive', label: 'Archive', color: '#000', position: 5 },
          { id: 'status-done', label: 'Done', color: '#28a745', position: 3 },
        ],
        total: 2,
        limit: 1000,
        offset: 0,
      });
      storage.getInitialSessionPrompt.mockResolvedValue(null);

      // Mock settings with autoClean configured
      settings.getSettings.mockReturnValue({
        autoClean: {
          statusIds: {
            [projectId]: ['status-archive'],
          },
        },
      });

      const result = await service.exportProject(projectId);

      expect(result.projectSettings).toBeDefined();
      expect(result.projectSettings?.autoCleanStatusLabels).toEqual(['Archive']);
    });

    it('should include _manifest in export with project data', async () => {
      const projectId = 'project-123';

      storage.getProject.mockResolvedValue({
        id: projectId,
        name: 'My Test Project',
        description: 'A project for testing',
        rootPath: '/test/path',
        isTemplate: false,
      });
      storage.listPrompts.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgentProfiles.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgents.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listStatuses.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.getInitialSessionPrompt.mockResolvedValue(null);

      const result = await service.exportProject(projectId);

      expect(result._manifest).toBeDefined();
      expect(result._manifest.name).toBe('My Test Project');
      expect(result._manifest.description).toBe('A project for testing');
      expect(result._manifest.slug).toBe('my-test-project'); // slugified from name
      expect(result._manifest.version).toBe('1.0.0'); // default when no template metadata
      expect(result._manifest.publishedAt).toBeDefined();
      expect(result).not.toHaveProperty('workspaceId');
      expect(result._manifest).not.toHaveProperty('workspaceId');
    });

    it('should use template metadata when available in _manifest', async () => {
      const projectId = 'project-123';

      storage.getProject.mockResolvedValue({
        id: projectId,
        name: 'My Project',
        description: 'Description',
        rootPath: '/test/path',
        isTemplate: false,
      });
      storage.listPrompts.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgentProfiles.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgents.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listStatuses.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.getInitialSessionPrompt.mockResolvedValue(null);

      // Mock template metadata from registry link
      settings.getProjectTemplateMetadata.mockReturnValue({
        templateSlug: 'original-template',
        installedVersion: '2.5.0',
        source: 'registry',
      });

      const result = await service.exportProject(projectId);

      expect(result._manifest.slug).toBe('original-template');
      expect(result._manifest.version).toBe('2.5.0');
    });

    it('should apply manifest overrides in export', async () => {
      const projectId = 'project-123';

      storage.getProject.mockResolvedValue({
        id: projectId,
        name: 'My Project',
        description: 'Original description',
        rootPath: '/test/path',
        isTemplate: false,
      });
      storage.listPrompts.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgentProfiles.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgents.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listStatuses.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.getInitialSessionPrompt.mockResolvedValue(null);

      const result = await service.exportProject(projectId, {
        manifestOverrides: {
          name: 'Overridden Name',
          description: 'Overridden description',
          category: 'development',
          tags: ['custom', 'export'],
          authorName: 'Test Author',
        },
      });

      expect(result._manifest.name).toBe('Overridden Name');
      expect(result._manifest.description).toBe('Overridden description');
      expect(result._manifest.category).toBe('development');
      expect(result._manifest.tags).toEqual(['custom', 'export']);
      expect(result._manifest.authorName).toBe('Test Author');
    });

    it('should slugify project name correctly', async () => {
      const projectId = 'project-123';

      storage.getProject.mockResolvedValue({
        id: projectId,
        name: 'My Special Project! (v2)',
        description: null,
        rootPath: '/test/path',
        isTemplate: false,
      });
      storage.listPrompts.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgentProfiles.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgents.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listStatuses.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.getInitialSessionPrompt.mockResolvedValue(null);

      const result = await service.exportProject(projectId);

      expect(result._manifest.slug).toBe('my-special-project-v2');
    });

    it('should export profile providerConfigs when present', async () => {
      const projectId = 'project-123';

      storage.listPrompts.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgentProfiles.mockResolvedValue({
        items: [
          {
            id: 'prof-1',
            name: 'Test Profile',
            providerId: 'prov-1',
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
      storage.listAgents.mockResolvedValue({
        items: [
          {
            id: 'agent-1',
            name: 'Test Agent',
            profileId: 'prof-1',
            providerConfigId: 'config-1',
            description: null,
            modelOverride: 'anthropic/claude-sonnet-4-5',
          },
        ],
        total: 1,
        limit: 1000,
        offset: 0,
      });
      storage.listStatuses.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.getInitialSessionPrompt.mockResolvedValue(null);
      storage.getProvider.mockImplementation(async (id) => {
        if (id === 'prov-1') return { id: 'prov-1', name: 'claude' };
        if (id === 'prov-2') return { id: 'prov-2', name: 'agy' };
        throw new Error(`Provider not found: ${id}`);
      });
      // Bulk fetch providers (used by optimized export)
      storage.listProvidersByIds.mockResolvedValue([
        { id: 'prov-1', name: 'claude' },
        { id: 'prov-2', name: 'agy' },
      ]);

      // Mock provider configs for the profile (name column added in Phase 5)
      storage.listProfileProviderConfigsByProfile.mockResolvedValue([
        {
          id: 'config-1',
          profileId: 'prof-1',
          providerId: 'prov-1',
          name: 'claude',
          options: '--model claude-3',
          env: { ANTHROPIC_API_KEY: 'sk-xxx' },
        },
        {
          id: 'config-2',
          profileId: 'prof-1',
          providerId: 'prov-2',
          name: 'agy',
          options: '--model agy-pro',
          env: { GOOGLE_API_KEY: 'xxx' },
        },
      ]);

      const result = await service.exportProject(projectId);

      // Profile should have providerConfigs
      expect(result.profiles).toHaveLength(1);
      expect(result.profiles[0].providerConfigs).toBeDefined();
      expect(result.profiles[0]?.providerConfigs).toHaveLength(2);
      expect(result.profiles[0]?.providerConfigs?.[0]).toEqual(
        expect.objectContaining({
          name: 'claude',
          providerName: 'claude',
          options: '--model claude-3',
          env: { ANTHROPIC_API_KEY: '***' },
        }),
      );
      expect(result.profiles[0]?.providerConfigs?.[1]).toEqual(
        expect.objectContaining({
          name: 'agy',
          providerName: 'agy',
          options: '--model agy-pro',
          env: { GOOGLE_API_KEY: '***' },
        }),
      );

      // Agent should have providerConfigName
      expect(result.agents).toHaveLength(1);
      expect(result.agents[0].providerConfigName).toBe('claude');
      expect(result.agents[0].modelOverride).toBe('anthropic/claude-sonnet-4-5');
    });

    it('should allow only profile-config env to bypass sanitization for internal snapshots', async () => {
      const projectId = 'project-123';

      storage.listPrompts.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgentProfiles.mockResolvedValue({
        items: [{ id: 'prof-1', name: 'Test Profile' }],
        total: 1,
        limit: 1000,
        offset: 0,
      });
      storage.listProfileProviderConfigsByProfile.mockResolvedValue([
        {
          id: 'config-1',
          profileId: 'prof-1',
          providerId: 'prov-1',
          name: 'default',
          options: null,
          env: { PROFILE_API_KEY: 'profile-secret' },
          position: 0,
        },
      ]);
      storage.listProvidersByIds.mockResolvedValue([
        {
          id: 'prov-1',
          name: 'claude',
          autoCompactThreshold: null,
          env: { PROVIDER_API_KEY: 'provider-secret' },
        },
      ]);
      storage.listAgents.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listStatuses.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.getInitialSessionPrompt.mockResolvedValue(null);

      const result = await service.exportProject(projectId, {
        profileConfigEnvTransform: (env) => env ?? null,
      });

      expect(result.profiles[0].providerConfigs?.[0].env).toEqual({
        PROFILE_API_KEY: 'profile-secret',
      });
      // Provider-level env never exports, and a provider with no threshold has no row.
      expect(result.providerSettings).toBeUndefined();
    });

    it('should not include providerConfigs in export when profile has none', async () => {
      const projectId = 'project-123';

      storage.listPrompts.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgentProfiles.mockResolvedValue({
        items: [
          {
            id: 'prof-1',
            name: 'Test Profile',
            providerId: 'prov-1',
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
      storage.listAgents.mockResolvedValue({
        items: [
          {
            id: 'agent-1',
            name: 'Test Agent',
            profileId: 'prof-1',
            providerConfigId: null, // No config
            description: null,
          },
        ],
        total: 1,
        limit: 1000,
        offset: 0,
      });
      storage.listStatuses.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.getInitialSessionPrompt.mockResolvedValue(null);
      storage.getProvider.mockResolvedValue({ id: 'prov-1', name: 'claude' });

      // No provider configs
      storage.listProfileProviderConfigsByProfile.mockResolvedValue([]);

      const result = await service.exportProject(projectId);

      // Profile should NOT have providerConfigs field
      expect(result.profiles).toHaveLength(1);
      expect(result.profiles[0].providerConfigs).toBeUndefined();

      // Agent should NOT have providerConfigName
      expect(result.agents).toHaveLength(1);
      expect(result.agents[0].providerConfigName).toBeUndefined();
      expect(result.agents[0].modelOverride).toBeNull();
    });

    it('should preserve watcher idleAfterSeconds on export/import round trip', async () => {
      const projectId = 'project-123';
      const watcherId = '22222222-2222-2222-2222-222222222222';

      storage.listPrompts.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgentProfiles.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgents.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listStatuses.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.getInitialSessionPrompt.mockResolvedValue(null);
      storage.listSubscribers.mockResolvedValue([]);
      storage.listWatchers.mockResolvedValue([
        {
          id: watcherId,
          projectId,
          name: 'Roundtrip watcher',
          description: null,
          enabled: true,
          scope: 'all',
          scopeFilterId: null,
          pollIntervalMs: 30000,
          viewportLines: 50,
          idleAfterSeconds: 20,
          condition: { type: 'contains', pattern: 'Context low' },
          cooldownMs: 60000,
          cooldownMode: 'time',
          eventName: 'watcher.roundtrip',
          createdAt: '2024-01-01T00:00:00.000Z',
          updatedAt: '2024-01-01T00:00:00.000Z',
        },
      ]);

      const exported = await service.exportProject(projectId);
      expect(exported.watchers).toHaveLength(1);
      expect(exported.watchers[0]).toEqual(
        expect.objectContaining({ id: watcherId, idleAfterSeconds: 20 }),
      );

      storage.listProviders.mockReturnValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listPrompts.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
      storage.listAgentProfiles.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
      storage.listAgents.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
      storage.listStatuses.mockReturnValue({ items: [], total: 0, limit: 10000, offset: 0 });
      storage.listWatchers.mockReturnValue([]);
      storage.listSubscribers.mockReturnValue([]);
      storage.listEpics.mockReturnValue({ items: [], total: 0, limit: 100000, offset: 0 });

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

      expect(watchersService.createWatcher).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Roundtrip watcher',
          idleAfterSeconds: 20,
        }),
        expect.any(Function),
      );
    });

    it.each([
      {
        label: 'configured',
        threshold: 10,
        expected: [{ name: 'claude', autoCompactThreshold: 10 }],
      },
      { label: 'unset', threshold: null, expected: undefined },
    ])('$label', async ({ threshold, expected }) => {
      const projectId = 'project-123';

      storage.listPrompts.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgentProfiles.mockResolvedValue({
        items: [{ id: 'prof-1', name: 'Test Profile' }],
        total: 1,
        limit: 1000,
        offset: 0,
      });
      storage.listProfileProviderConfigsByProfile.mockResolvedValue([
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
      storage.listProvidersByIds.mockResolvedValue([
        { id: 'prov-1', name: 'claude', autoCompactThreshold: threshold },
      ]);
      storage.listAgents.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listStatuses.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.getInitialSessionPrompt.mockResolvedValue(null);
      storage.listWatchers.mockResolvedValue([]);
      storage.listSubscribers.mockResolvedValue([]);

      const result = await service.exportProject(projectId);

      expect(result.providerSettings).toEqual(expected);
    });

    it('should include providerModels for providers that have models using a single batch call', async () => {
      const projectId = 'project-123';

      storage.listPrompts.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgentProfiles.mockResolvedValue({
        items: [{ id: 'prof-1', name: 'Test Profile' }],
        total: 1,
        limit: 1000,
        offset: 0,
      });
      storage.listProfileProviderConfigsByProfile.mockResolvedValue([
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
      storage.listProvidersByIds.mockResolvedValue([
        { id: 'prov-1', name: 'claude', autoCompactThreshold: null },
      ]);
      storage.listProviderModelsByProviderIds.mockResolvedValue([
        {
          id: 'model-1',
          providerId: 'prov-1',
          name: 'anthropic/claude-sonnet-4-5',
          position: 1,
          createdAt: '',
          updatedAt: '',
        },
        {
          id: 'model-2',
          providerId: 'prov-1',
          name: 'anthropic/claude-opus-4-1',
          position: 2,
          createdAt: '',
          updatedAt: '',
        },
      ]);
      storage.listProviderEffortsByProviderIds.mockResolvedValue([
        {
          id: 'effort-1',
          providerId: 'prov-1',
          name: 'high',
          position: 2,
          createdAt: '',
          updatedAt: '',
        },
        {
          id: 'effort-2',
          providerId: 'prov-1',
          name: 'low',
          position: 0,
          createdAt: '',
          updatedAt: '',
        },
      ]);
      storage.listAgents.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listStatuses.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.getInitialSessionPrompt.mockResolvedValue(null);
      storage.listWatchers.mockResolvedValue([]);
      storage.listSubscribers.mockResolvedValue([]);

      const result = await service.exportProject(projectId);

      expect(storage.listProviderModelsByProviderIds).toHaveBeenCalledTimes(1);
      expect(storage.listProviderModelsByProviderIds).toHaveBeenCalledWith(['prov-1']);
      expect(result.providerModels).toEqual([
        {
          providerName: 'claude',
          models: ['anthropic/claude-sonnet-4-5', 'anthropic/claude-opus-4-1'],
        },
      ]);
      expect(storage.listProviderEffortsByProviderIds).toHaveBeenCalledTimes(1);
      expect(storage.listProviderEffortsByProviderIds).toHaveBeenCalledWith(['prov-1']);
      expect(result.providerEfforts).toEqual([
        { providerName: 'claude', efforts: ['high', 'low'] },
      ]);
    });

    it('should exclude providers with zero models from providerModels export', async () => {
      const projectId = 'project-123';

      storage.listPrompts.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgentProfiles.mockResolvedValue({
        items: [{ id: 'prof-1', name: 'Test Profile' }],
        total: 1,
        limit: 1000,
        offset: 0,
      });
      storage.listProfileProviderConfigsByProfile.mockResolvedValue([
        {
          id: 'config-1',
          profileId: 'prof-1',
          providerId: 'prov-1',
          name: 'claude-default',
          options: null,
          env: null,
          position: 0,
          createdAt: '',
          updatedAt: '',
        },
        {
          id: 'config-2',
          profileId: 'prof-1',
          providerId: 'prov-2',
          name: 'agy-default',
          options: null,
          env: null,
          position: 1,
          createdAt: '',
          updatedAt: '',
        },
      ]);
      storage.listProvidersByIds.mockResolvedValue([
        { id: 'prov-1', name: 'claude', autoCompactThreshold: null },
        { id: 'prov-2', name: 'agy', autoCompactThreshold: null },
      ]);
      storage.listProviderModelsByProviderIds.mockResolvedValue([
        {
          id: 'model-1',
          providerId: 'prov-1',
          name: 'anthropic/claude-sonnet-4-5',
          position: 1,
          createdAt: '',
          updatedAt: '',
        },
      ]);
      storage.listAgents.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listStatuses.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.getInitialSessionPrompt.mockResolvedValue(null);
      storage.listWatchers.mockResolvedValue([]);
      storage.listSubscribers.mockResolvedValue([]);

      const result = await service.exportProject(projectId);

      expect(storage.listProviderModelsByProviderIds).toHaveBeenCalledTimes(1);
      expect(storage.listProviderModelsByProviderIds).toHaveBeenCalledWith(['prov-1', 'prov-2']);
      expect(result.providerModels).toEqual([
        {
          providerName: 'claude',
          models: ['anthropic/claude-sonnet-4-5'],
        },
      ]);
    });
  });

  describe('exportProject with presets', () => {
    it.each([
      {
        label: 'stored presets',
        stored: [
          {
            name: 'default',
            description: 'Default configuration',
            agentConfigs: [{ agentName: 'Coder', providerConfigName: 'claude-config' }],
          },
        ],
        options: undefined,
        expected: [
          {
            name: 'default',
            description: 'Default configuration',
            agentConfigs: [{ agentName: 'Coder', providerConfigName: 'claude-config' }],
          },
        ],
      },
      { label: 'no presets', stored: [], options: undefined, expected: undefined },
      {
        label: 'empty override',
        stored: [
          {
            name: 'stored-preset',
            agentConfigs: [{ agentName: 'Agent', providerConfigName: 'config' }],
          },
        ],
        options: { presets: [] },
        expected: [],
      },
      {
        label: 'override presets',
        stored: [
          {
            name: 'stored-preset',
            agentConfigs: [{ agentName: 'Agent', providerConfigName: 'old-config' }],
          },
        ],
        options: {
          presets: [
            {
              name: 'override-preset',
              description: 'Custom override',
              agentConfigs: [{ agentName: 'NewAgent', providerConfigName: 'new-config' }],
            },
          ],
        },
        expected: [
          {
            name: 'override-preset',
            description: 'Custom override',
            agentConfigs: [{ agentName: 'NewAgent', providerConfigName: 'new-config' }],
          },
        ],
      },
    ])('$label', async ({ stored, options, expected }) => {
      const projectId = 'project-123';

      settings.getProjectPresets.mockReturnValue(stored);

      storage.getProject.mockResolvedValue({
        id: projectId,
        name: 'Test Project',
        rootPath: '/test/path',
        isTemplate: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      storage.listPrompts.mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listAgentProfiles.mockResolvedValue({
        items: [],
        total: 0,
        limit: 100,
        offset: 0,
      });
      storage.listAgents.mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listStatuses.mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listWatchers.mockResolvedValue([]);
      storage.listSubscribers.mockResolvedValue([]);

      const result = await service.exportProject(projectId, options);

      expect(result.presets).toEqual(expected);
    });

    it('round-trips exported presets with modelOverride through import', async () => {
      const projectId = 'project-123';
      const presets = [
        {
          name: 'with-model',
          description: 'Has model override',
          agentConfigs: [
            {
              agentName: 'Coder',
              providerConfigName: 'claude-config',
              modelOverride: 'openai/gpt-5',
            },
            {
              agentName: 'Reviewer',
              providerConfigName: 'agy-config',
              modelOverride: null,
            },
          ],
        },
        {
          name: 'legacy-no-model',
          agentConfigs: [{ agentName: 'Tester', providerConfigName: 'default-config' }],
        },
      ];

      settings.getProjectPresets.mockReturnValue(presets);

      storage.getProject.mockResolvedValue({
        id: projectId,
        name: 'Test Project',
        rootPath: '/test/path',
        isTemplate: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      storage.listPrompts.mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listAgentProfiles.mockResolvedValue({
        items: [],
        total: 0,
        limit: 100,
        offset: 0,
      });
      storage.listAgents.mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listStatuses.mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listWatchers.mockResolvedValue([]);
      storage.listSubscribers.mockResolvedValue([]);

      const exported = await service.exportProject(projectId);
      expect(exported.presets).toEqual(presets);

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
      storage.listWatchers.mockReturnValue([]);
      storage.listSubscribers.mockReturnValue([]);
      sessions.getActiveSessionsForProject.mockReturnValue([]);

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

      expect(settings.mergeProjectTemplatePresets).toHaveBeenCalledWith(
        projectId,
        presets,
        expect.any(Array),
        [],
      );
      const setPresetCalls = settings.mergeProjectTemplatePresets.mock.calls;
      const importedPresets = setPresetCalls[setPresetCalls.length - 1]?.[1] as
        | Array<{
            name: string;
            agentConfigs: Array<{
              agentName: string;
              providerConfigName: string;
              modelOverride?: string | null;
            }>;
          }>
        | undefined;

      expect(importedPresets?.[0].agentConfigs[0].modelOverride).toBe('openai/gpt-5');
      expect(importedPresets?.[0].agentConfigs[1].modelOverride).toBeNull();
      expect(importedPresets?.[1].agentConfigs[0].modelOverride).toBeUndefined();
    });
  });

  describe('scheduledEpics export', () => {
    const projectId = 'project-123';

    beforeEach(() => {
      storage.getProject.mockResolvedValue({
        id: projectId,
        name: 'Test Project',
        rootPath: '/test/path',
        isTemplate: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      storage.listPrompts.mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listAgentProfiles.mockResolvedValue({
        items: [],
        total: 0,
        limit: 100,
        offset: 0,
      });
      storage.listAgents.mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.listStatuses.mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 });
      storage.getInitialSessionPrompt.mockResolvedValue(null);
      storage.listWatchers.mockResolvedValue([]);
      storage.listSubscribers.mockResolvedValue([]);
      storage.listProfileProviderConfigsByProfile.mockResolvedValue([]);
    });

    it('should export empty scheduledEpics when none exist', async () => {
      storage.listScheduledEpics.mockResolvedValue({ items: [], total: 0 });

      const result = await service.exportProject(projectId);

      expect(result.scheduledEpics).toEqual([]);
    });

    it('should export scheduled epic definitions with name-based references', async () => {
      storage.listStatuses.mockResolvedValue({
        items: [{ id: 'status-1', label: 'In Progress', color: '#007bff', position: 1 }],
        total: 1,
        limit: 100,
        offset: 0,
      });
      storage.listAgents.mockResolvedValue({
        items: [{ id: 'agent-1', name: 'Coder', profileId: 'prof-1' }],
        total: 1,
        limit: 100,
        offset: 0,
      });
      storage.listScheduledEpics.mockResolvedValue({
        items: [
          {
            id: 'sched-1',
            projectId,
            name: 'Daily Standup',
            cronExpression: '0 9 * * 1-5',
            timezone: 'America/New_York',
            enabled: true,
            titleTemplate: 'Standup {{date}}',
            descriptionTemplate: 'Notes for {{date}}',
            templateStatusId: 'status-1',
            templateParentEpicId: null,
            templateAgentId: 'agent-1',
            templateTags: ['standup'],
            allowOverlap: false,
            missedRunPolicy: 'skip',
            configVersion: 1,
            nextRunAt: '2024-01-02T14:00:00Z',
            lastRunAt: '2024-01-01T14:00:00Z',
            lastRunStatus: 'completed',
            lastError: null,
            createdAt: '2024-01-01T00:00:00Z',
            updatedAt: '2024-01-01T00:00:00Z',
          },
        ],
        total: 1,
      });

      const result = await service.exportProject(projectId);

      expect(result.scheduledEpics).toHaveLength(1);
      expect(result.scheduledEpics[0]).toEqual({
        name: 'Daily Standup',
        cronExpression: '0 9 * * 1-5',
        timezone: 'America/New_York',
        enabled: true,
        titleTemplate: 'Standup {{date}}',
        descriptionTemplate: 'Notes for {{date}}',
        templateStatusLabel: 'In Progress',
        templateParentEpicTitle: null,
        templateAgentName: 'Coder',
        templateTags: ['standup'],
        allowOverlap: false,
        missedRunPolicy: 'skip',
      });
    });

    it('should exclude runtime fields from export', async () => {
      storage.listScheduledEpics.mockResolvedValue({
        items: [
          {
            id: 'sched-1',
            projectId,
            name: 'Weekly',
            cronExpression: '0 0 * * 0',
            timezone: 'UTC',
            enabled: false,
            titleTemplate: 'Week {{week}}',
            descriptionTemplate: null,
            templateStatusId: null,
            templateParentEpicId: null,
            templateAgentId: null,
            templateTags: [],
            allowOverlap: true,
            missedRunPolicy: 'run_once',
            configVersion: 3,
            nextRunAt: '2024-01-07T00:00:00Z',
            lastRunAt: '2024-01-01T00:00:00Z',
            lastRunStatus: 'failed',
            lastError: 'timeout',
            createdAt: '2023-12-01T00:00:00Z',
            updatedAt: '2024-01-01T00:00:00Z',
          },
        ],
        total: 1,
      });

      const result = await service.exportProject(projectId);
      const exported = result.scheduledEpics[0];

      expect(exported).not.toHaveProperty('id');
      expect(exported).not.toHaveProperty('projectId');
      expect(exported).not.toHaveProperty('nextRunAt');
      expect(exported).not.toHaveProperty('lastRunAt');
      expect(exported).not.toHaveProperty('lastRunStatus');
      expect(exported).not.toHaveProperty('lastError');
      expect(exported).not.toHaveProperty('configVersion');
      expect(exported).not.toHaveProperty('createdAt');
      expect(exported).not.toHaveProperty('updatedAt');
    });

    it('should preserve enabled state in export', async () => {
      storage.listScheduledEpics.mockResolvedValue({
        items: [
          {
            id: 'sched-1',
            projectId,
            name: 'Disabled',
            cronExpression: '0 0 * * *',
            timezone: 'UTC',
            enabled: false,
            titleTemplate: 'Task',
            descriptionTemplate: null,
            templateStatusId: null,
            templateParentEpicId: null,
            templateAgentId: null,
            templateTags: [],
            allowOverlap: false,
            missedRunPolicy: 'skip',
            configVersion: 1,
            nextRunAt: null,
            lastRunAt: null,
            lastRunStatus: null,
            lastError: null,
            createdAt: '2024-01-01T00:00:00Z',
            updatedAt: '2024-01-01T00:00:00Z',
          },
        ],
        total: 1,
      });

      const result = await service.exportProject(projectId);

      expect(result.scheduledEpics[0].enabled).toBe(false);
    });
  });

  describe('provider-level env on export', () => {
    const projectId = 'project-123';
    const otherProjectId = 'project-other';

    beforeEach(() => {
      storage.listPrompts.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listAgentProfiles.mockResolvedValue({
        items: [{ id: 'prof-1', name: 'Test Profile' }],
        total: 1,
        limit: 1000,
        offset: 0,
      });
      storage.listAgents.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.listStatuses.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
      storage.getInitialSessionPrompt.mockResolvedValue(null);
      storage.listWatchers.mockResolvedValue([]);
      storage.listSubscribers.mockResolvedValue([]);
      storage.listProfileProviderConfigsByProfile.mockResolvedValue([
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
    });

    it('exports no row for a provider that has only env', async () => {
      storage.listProvidersByIds.mockResolvedValue([
        {
          id: 'prov-1',
          name: 'claude',
          autoCompactThreshold: null,
          env: { SOURCE_KEY: 'val-source', GLOBAL_A: 'a' },
        },
      ]);

      const result = await service.exportProject(projectId);

      expect(result.providerSettings).toBeUndefined();
    });

    it('exports the threshold without env', async () => {
      storage.listProvidersByIds.mockResolvedValue([
        {
          id: 'prov-1',
          name: 'claude',
          autoCompactThreshold: 85,
          env: { SCOPED_KEY: 'secret' },
        },
      ]);

      const scopeMap = new Map([['prov-1', { SCOPED_KEY: [otherProjectId] }]]);
      storage.listEnvScopesByProviderIds.mockReturnValue(scopeMap);

      const result = await service.exportProject(projectId);

      expect(result.providerSettings).toHaveLength(1);
      expect(result.providerSettings![0]).toEqual({
        name: 'claude',
        autoCompactThreshold: 85,
      });
      expect(result.providerSettings![0]).not.toHaveProperty('env');
    });

    it('should not include scope project IDs anywhere in exported JSON', async () => {
      storage.listProvidersByIds.mockResolvedValue([
        {
          id: 'prov-1',
          name: 'claude',
          autoCompactThreshold: null,
          env: { SCOPED_KEY: 'val' },
        },
      ]);

      const scopeMap = new Map([['prov-1', { SCOPED_KEY: [projectId] }]]);
      storage.listEnvScopesByProviderIds.mockReturnValue(scopeMap);

      const result = await service.exportProject(projectId);

      const json = JSON.stringify(result);
      expect(json).not.toContain(otherProjectId);
      expect(json).not.toContain('provider_env_scopes');
    });
  });
});
