import { EventEmitter2 } from '@nestjs/event-emitter';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { SettingsService } from '../../settings/services/settings.service';
import { TransactionRunner } from '../../storage/db/transaction-runner';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import type { Team } from '../../storage/models/domain.models';
import { createProjectWriteGateStub } from '../../storage/write-gate/testing/project-write-gate.stub';
import { TeamsService } from '../../teams/services/teams.service';
import { TeamsStore } from '../../teams/storage/teams.store';

// Shared ownership and rollback need the actual SQLite client used by all participants.
describe('Template project transaction participants', () => {
  let sqlite: Database.Database;
  let runner: TransactionRunner;
  let storage: LocalStorageService;
  let settings: SettingsService;
  let teams: TeamsStore;
  let teamsService: TeamsService;
  let projectId: string;
  let existing: Team;
  let createTeam: Parameters<TeamsService['createTeam']>[0];

  const originalPreset = { name: 'Original', description: 'Original preset', agentConfigs: [] };
  const nextPreset = { name: 'Template', description: 'Imported preset', agentConfigs: [] };
  const originalMetadata = {
    templateSlug: 'example',
    installedVersion: '1',
    registryUrl: null,
    installedAt: '2026-01-01T00:00:00.000Z',
  };
  const nextMetadata = { ...originalMetadata, installedVersion: '2' };

  beforeEach(async () => {
    const database = createTestDatabase();
    sqlite = database.sqlite;
    runner = new TransactionRunner(sqlite);
    storage = new LocalStorageService(database.db);
    settings = new SettingsService(database.db, new EventEmitter2());
    teams = new TeamsStore(database.db);
    teamsService = new TeamsService(
      teams,
      storage,
      {} as never,
      createProjectWriteGateStub() as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    const project = await storage.createProject({
      name: 'Template target',
      description: null,
      rootPath: '/tmp/template-target',
      isTemplate: false,
    });
    projectId = project.id;

    const provider = await storage.createProvider({ name: 'test' });
    const profile = await storage.createAgentProfile({ projectId, name: 'Profile' });
    const config = await storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId: provider.id,
      name: 'Config',
      options: null,
      env: null,
    });
    const agent = await storage.createAgent({
      projectId,
      profileId: profile.id,
      providerConfigId: config.id,
      name: 'Member',
    });
    createTeam = {
      name: 'Imported team',
      projectId,
      memberAgentIds: [agent.id],
      profileIds: [profile.id],
      profileConfigSelections: [{ profileId: profile.id, configIds: [config.id] }],
    };
    existing = await teams.createTeam({ ...createTeam, name: 'Existing team' });
    await teams.createTeam({ ...createTeam, name: 'Other team' });
    await settings.setProjectSettings(projectId, { epicAssignedTemplate: 'Original template' });
    await settings.setProjectPresets(projectId, [originalPreset]);
    await settings.setProjectActivePreset(projectId, originalPreset.name);
    await settings.setProjectTemplateMetadata(projectId, originalMetadata);
  });

  afterEach(() => sqlite.close());

  function teamNames(): string[] {
    return sqlite
      .prepare<{ projectId: string }, { name: string }>(
        'SELECT name FROM teams WHERE project_id = @projectId ORDER BY name',
      )
      .all({ projectId })
      .map(({ name }) => name);
  }

  function presetNames(): string[] {
    return settings.getProjectPresets(projectId).map(({ name }) => name);
  }

  function settingsState() {
    return {
      autoClean: settings.getAutoCleanStatusIds(projectId),
      epicAssigned: settings.getEpicAssignedTemplate(),
    };
  }

  const projectSettings = {
    autoCleanStatusIds: ['status-1'],
    epicAssignedTemplate: 'New template',
  };
  const cases: Array<{
    name: string;
    sync: () => unknown;
    read: () => unknown;
    applied: unknown;
  }> = [
    {
      name: 'create team with member, profile and config validation',
      sync: () => teamsService.createTeamInTransaction(createTeam),
      read: teamNames,
      applied: ['Existing team', 'Imported team', 'Other team'],
    },
    {
      name: 'update team',
      sync: () => teams.updateTeamInTransaction(existing.id, { name: 'Renamed' }),
      read: teamNames,
      applied: ['Other team', 'Renamed'],
    },
    {
      name: 'delete project teams',
      sync: () => teamsService.deleteTeamsByProjectInTransaction(projectId),
      read: teamNames,
      applied: [],
    },
    {
      name: 'delete only the imported team IDs',
      sync: () => teamsService.deleteTeamsByIdsInTransaction([existing.id]),
      read: teamNames,
      applied: ['Other team'],
    },
    {
      name: 'set project settings and the global assignment template',
      sync: () => settings.setProjectSettingsInTransaction(projectId, projectSettings),
      read: settingsState,
      applied: { autoClean: ['status-1'], epicAssigned: 'New template' },
    },
    {
      name: 'set presets',
      sync: () => settings.setProjectPresetsInTransaction(projectId, [nextPreset]),
      read: presetNames,
      applied: ['Template'],
    },
    {
      name: 'merge template presets',
      sync: () => settings.mergeProjectTemplatePresetsInTransaction(projectId, [nextPreset], []),
      read: presetNames,
      applied: ['Template'],
    },
    {
      name: 'restore saved presets',
      sync: () => settings.restoreStoredProjectPresetsInTransaction(projectId, [nextPreset]),
      read: presetNames,
      applied: ['Template'],
    },
    {
      name: 'clear project presets',
      sync: () => settings.clearProjectPresetsInTransaction(projectId),
      read: presetNames,
      applied: [],
    },
    {
      name: 'set the active preset',
      sync: () => settings.setProjectActivePresetInTransaction(projectId, nextPreset.name),
      read: () => settings.getProjectActivePreset(projectId),
      applied: nextPreset.name,
    },
    {
      name: 'set template metadata',
      sync: () => settings.setProjectTemplateMetadataInTransaction(projectId, nextMetadata),
      read: () => settings.getProjectTemplateMetadata(projectId),
      applied: nextMetadata,
    },
    {
      name: 'clear template metadata',
      sync: () => settings.clearProjectTemplateMetadataInTransaction(projectId),
      read: () => settings.getProjectTemplateMetadata(projectId),
      applied: null,
    },
    {
      name: 'set vault family access',
      sync: () => storage.setVaultFamilyAccessInTransaction(projectId, { mode: 'all' }),
      read: () =>
        sqlite
          .prepare('SELECT family_slug FROM vault_family_access WHERE project_id = ?')
          .all(projectId),
      applied: [{ family_slug: null }],
    },
  ];

  describe.each(cases)('$name', ({ sync, read, applied }) => {
    const rollback = new Error('abort outer transaction');

    it('rolls back with the synchronous owner', async () => {
      const before = read();
      await expect(
        runner.runImmediateQueued(() => {
          sync();
          expect(read()).toEqual(applied);
          throw rollback;
        }),
      ).rejects.toBe(rollback);
      expect(read()).toEqual(before);
    });
  });
});
