import { createApiTestApp, type ApiTestApp } from '../../../common/test/api-test-app';
import { RegistryOrchestrationService } from '../../registry/services/registry-orchestration.service';
import { TemplateCacheService } from '../../registry/services/template-cache.service';
import { ProjectFreezeService } from '../../remotes/host/project-freeze.service';
import {
  decodeProjectMap,
  writeRawSettingValue,
} from '../../settings/local/project-settings-slices';
import { SettingsService } from '../../settings/services/settings.service';
import { TeamsService } from '../../teams/services/teams.service';
import { ProjectProviderProvisioningService } from '../services/project-provider-provisioning.service';
import { ProjectTemplateUpgradeService } from '../services/project-template-upgrade.service';

// HTTP injection with SQLite verifies restore responses and the stored rows together.
describe('Project template backup API', () => {
  let api: ApiTestApp;

  beforeEach(async () => {
    api = await createApiTestApp();
  });

  afterEach(async () => {
    await api?.close();
  });

  const linkedMetadata = {
    templateSlug: 'restore-test',
    source: 'registry',
    installedVersion: '1.0.0',
    registryUrl: 'https://registry.example',
    installedAt: '2026-01-01T00:00:00.000Z',
  } as const;

  function linkTemplate(projectId: string) {
    return api.app.get(SettingsService).setProjectTemplateMetadata(projectId, linkedMetadata);
  }

  function restore(projectId: string, backupId: string) {
    return api.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/restore-backup`,
      payload: { backupId },
    });
  }

  it.each(['Ready for QA', ' Ready for QA '])(
    'restores the case-distinct columns and their references for label %j',
    async (label) => {
      const { id: projectId } = await api.storage.createProject({
        name: 'Restore status references',
        rootPath: api.rootDir,
        description: null,
        isTemplate: false,
      });
      const first = await api.storage.createStatus({
        projectId,
        label,
        position: 41,
        color: '#112233',
      });
      const second = await api.storage.createStatus({
        projectId,
        label: 'ready for qa',
        position: 42,
        color: '#445566',
      });
      await api.storage.createScheduledEpic({
        projectId,
        name: 'QA check',
        enabled: false,
        cronExpression: '0 9 * * *',
        timezone: 'UTC',
        titleTemplate: 'QA',
        descriptionTemplate: null,
        templateStatusId: first.id,
        templateParentEpicId: null,
        templateAgentId: null,
        templateTags: [],
        allowOverlap: false,
        missedRunPolicy: 'skip',
      });
      const settings = api.app.get(SettingsService);
      await settings.setProjectSettings(projectId, { autoCleanStatusIds: [first.id] });
      await linkTemplate(projectId);
      const backupId = await api.app.get(ProjectTemplateUpgradeService).createBackup(projectId);
      await settings.setProjectSettings(projectId, { autoCleanStatusIds: [] });

      const response = await restore(projectId, backupId);

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ success: true });
      const columns = (await api.storage.listStatuses(projectId)).items.filter(
        (status) => status.label.trim().toLowerCase() === 'ready for qa',
      );
      expect(columns).toMatchObject([
        { id: first.id, label, position: 41 },
        { id: second.id, label: 'ready for qa', position: 42 },
      ]);
      const [schedule] = (await api.storage.listScheduledEpics(projectId)).items;
      expect(schedule.templateStatusId).toBe(first.id);
      expect(settings.getAutoCleanStatusIds(projectId)).toEqual([first.id]);
    },
  );

  // Large team and schedule reads are covered in large-project.integration.spec.ts.
  it.each([
    {
      table: 'prompts',
      nameColumn: 'title',
      count: 1001,
      columns: 'content',
      values: "'Saved prompt'",
    },
    {
      table: 'agent_profiles',
      nameColumn: 'name',
      count: 1001,
    },
    {
      table: 'agents',
      nameColumn: 'name',
      count: 1001,
      columns: 'profile_id, provider_config_id',
      values: '@profileId, @configId',
    },
    {
      table: 'statuses',
      nameColumn: 'label',
      count: 1001,
      columns: 'color, position',
      values: "'#112233', @position",
    },
    {
      table: 'teams',
      nameColumn: 'name',
      count: 2,
    },
    {
      table: 'scheduled_epics',
      nameColumn: 'name',
      count: 2,
      columns: 'cron_expression, timezone, enabled, title_template',
      values: "'0 0 * * *', 'UTC', 0, 'Saved scheduled epic'",
    },
  ])(
    'restores every $table row after backing up $count rows',
    async ({ table, nameColumn, count, columns, values }) => {
      const { id: projectId } = await api.storage.createProject({
        name: 'Large backup',
        rootPath: api.rootDir,
        description: null,
        isTemplate: false,
      });
      const provider = await api.storage.createProvider({ name: 'codex' });
      const profile =
        table === 'agents' || table === 'teams'
          ? await api.storage.createAgentProfile({ projectId, name: 'Worker profile' })
          : null;
      const config = profile
        ? await api.storage.createProfileProviderConfig({
            profileId: profile.id,
            providerId: provider.id,
            name: 'Default',
            options: null,
            env: null,
          })
        : null;
      const member =
        table === 'teams' && profile && config
          ? await api.storage.createAgent({
              projectId,
              profileId: profile.id,
              providerConfigId: config.id,
              name: 'Team member',
            })
          : null;
      const insert = api.sqlite.prepare(`
        INSERT INTO ${table} (id, project_id, ${nameColumn}, created_at, updated_at${columns ? `, ${columns}` : ''})
        VALUES (@id, @projectId, @name, @timestamp, @timestamp${values ? `, ${values}` : ''})
      `);
      const insertProfileConfig = api.sqlite.prepare(`
        INSERT INTO profile_provider_configs (id, profile_id, provider_id, name, created_at, updated_at)
        VALUES (?, ?, ?, 'Default', ?, ?)
      `);
      const insertTeamMember = api.sqlite.prepare(`
        INSERT INTO team_members (team_id, agent_id, created_at) VALUES (?, ?, ?)
      `);
      const createdAt = Date.parse('2026-01-01T00:00:00.000Z');
      api.sqlite.transaction(() => {
        if (table === 'statuses') {
          api.sqlite.prepare('DELETE FROM statuses WHERE project_id = ?').run(projectId);
        }
        for (let position = 0; position < count; position++) {
          const suffix = String(position).padStart(12, '0');
          const id = `10000000-0000-4000-8000-${suffix}`;
          const timestamp = new Date(createdAt + position).toISOString();
          insert.run({
            id,
            projectId,
            name: `${table}-${suffix}`,
            timestamp,
            position,
            profileId: profile?.id,
            configId: config?.id,
          });
          if (table === 'agent_profiles') {
            insertProfileConfig.run(
              `20000000-0000-4000-8000-${suffix}`,
              id,
              provider.id,
              timestamp,
              timestamp,
            );
          }
          if (member) insertTeamMember.run(id, member.id, timestamp);
        }
      })();
      const names = api.sqlite
        .prepare(`SELECT ${nameColumn} FROM ${table} WHERE project_id = ? ORDER BY ${nameColumn}`)
        .pluck();
      const expected = names.all(projectId);
      expect(expected).toHaveLength(count);
      await linkTemplate(projectId);
      const backupId = await api.app.get(ProjectTemplateUpgradeService).createBackup(projectId);

      if (table === 'statuses' || table === 'teams' || table === 'scheduled_epics') {
        // A row that survives replacement would mask an omission from the backup.
        api.sqlite
          .prepare(`DELETE FROM ${table} WHERE project_id = ? AND ${nameColumn} = ?`)
          .run(projectId, expected.at(-1));
      }
      const response = await restore(projectId, backupId);

      expect(response.json()).toMatchObject({ success: true });
      const restored = names.all(projectId);
      expect(restored).toHaveLength(count);
      expect(restored).toEqual(expected);
    },
    60_000,
  );

  it('refuses manual restore before replacing an edited agent when the active preset map is unreadable', async () => {
    const project = await api.storage.createProject({
      name: 'Restore Project',
      description: null,
      rootPath: api.rootDir,
      isTemplate: false,
    });
    const provider = await api.storage.createProvider({ name: 'codex' });
    const profile = await api.storage.createAgentProfile({ projectId: project.id, name: 'Coder' });
    const config = await api.storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId: provider.id,
      name: 'Default',
      options: null,
      env: null,
    });
    const agent = await api.storage.createAgent({
      projectId: project.id,
      profileId: profile.id,
      providerConfigId: config.id,
      name: 'Worker',
      description: 'Original description',
    });
    await linkTemplate(project.id);
    const templateUpgrade = api.app.get(ProjectTemplateUpgradeService);
    const backupId = await templateUpgrade.createBackup(project.id);
    await api.storage.updateAgent(agent.id, { description: 'Edited description' });
    writeRawSettingValue(api.sqlite, 'projectActivePresets', '[]');

    const refusal = await restore(project.id, backupId);

    expect(refusal.statusCode).toBe(400);
    expect(refusal.json()).toMatchObject({
      code: 'SETTINGS_UNREADABLE',
      details: { key: 'projectActivePresets' },
    });
    await expect(api.storage.getAgentByName(project.id, agent.name, 'main')).resolves.toMatchObject(
      {
        id: agent.id,
        description: 'Edited description',
      },
    );
    expect(templateUpgrade.getBackupInfo(backupId)).toMatchObject({ projectId: project.id });

    writeRawSettingValue(api.sqlite, 'projectActivePresets', '{}');
    expect((await restore(project.id, backupId)).statusCode).toBe(200);
    await expect(api.storage.getAgentByName(project.id, agent.name, 'main')).resolves.toMatchObject(
      {
        description: 'Original description',
      },
    );
    expect(templateUpgrade.getBackupInfo(backupId)).toBeNull();
  });

  const targetVersion = '2.0.0';
  const targetProfileId = '11111111-1111-4111-8111-111111111111';

  async function seedUpgradeProject() {
    const project = await api.storage.createProject({
      name: 'Upgrade Project',
      rootPath: api.rootDir,
      description: null,
      isTemplate: false,
    });
    const provider = await api.storage.createProvider({ name: 'codex' });
    const profile = await api.storage.createAgentProfile({
      projectId: project.id,
      name: 'Existing Coder',
    });
    const config = await api.storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId: provider.id,
      name: 'default',
      options: null,
      env: null,
    });
    const agent = await api.storage.createAgent({
      projectId: project.id,
      name: 'Worker',
      profileId: profile.id,
      providerConfigId: config.id,
    });
    await linkTemplate(project.id);
    return { project, provider, profile, config, agent };
  }

  const referenceTimestamp = '2026-01-01T00:00:00.000Z';

  function referenceRowId(prefix: string, index: number) {
    return `${prefix}0000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
  }

  function seedAgentRows(projectId: string, profileId: string, configId: string, count: number) {
    const insert = api.sqlite.prepare(`
      INSERT INTO agents (id, project_id, profile_id, provider_config_id, name, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const nameAt = (index: number) => `Worker ${String(index).padStart(6, '0')}`;
    api.sqlite.transaction(() => {
      for (let index = 1; index <= count; index++) {
        insert.run(
          referenceRowId('a', index),
          projectId,
          profileId,
          configId,
          nameAt(index),
          referenceTimestamp,
          referenceTimestamp,
        );
      }
    })();
    return { id: referenceRowId('a', count), name: nameAt(count) };
  }

  function seedProfileRows(projectId: string, providerId: string, count: number) {
    const insertProfile = api.sqlite.prepare(`
      INSERT INTO agent_profiles (id, project_id, name, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    const insertConfig = api.sqlite.prepare(`
      INSERT INTO profile_provider_configs (id, profile_id, provider_id, name, created_at, updated_at)
      VALUES (?, ?, ?, 'Boundary', ?, ?)
    `);
    const nameAt = (index: number) => `Profile ${String(index).padStart(6, '0')}`;
    api.sqlite.transaction(() => {
      for (let index = 1; index <= count; index++) {
        const id = referenceRowId('b', index);
        insertProfile.run(id, projectId, nameAt(index), referenceTimestamp, referenceTimestamp);
        insertConfig.run(
          referenceRowId('c', index),
          id,
          providerId,
          referenceTimestamp,
          referenceTimestamp,
        );
      }
    })();
    return {
      id: referenceRowId('b', count),
      name: nameAt(count),
      configId: referenceRowId('c', count),
    };
  }

  async function restoreSeededProject(projectId: string) {
    const backupId = await api.app.get(ProjectTemplateUpgradeService).createBackup(projectId);
    const response = await restore(projectId, backupId);
    const { success, message } = response.json<{ success?: boolean; message?: string }>();
    expect({ success, message }).toMatchObject({ success: true });
  }

  it('restores team membership and leadership using the recreated agent ID', async () => {
    const { project, agent: lead } = await seedUpgradeProject();
    const teams = api.app.get(TeamsService);
    await teams.createTeam({
      projectId: project.id,
      name: 'Boundary team',
      teamLeadAgentId: lead.id,
      memberAgentIds: [lead.id],
    });

    await restoreSeededProject(project.id);

    const restoredLead = await api.storage.getAgentByName(project.id, lead.name, 'main');
    expect(restoredLead.id).not.toBe(lead.id);
    const {
      items: [team],
    } = await teams.listTeams(project.id, 'main');
    expect(await teams.getTeam(team.id)).toMatchObject({
      teamLeadAgentId: restoredLead.id,
      members: [{ agentId: restoredLead.id }],
    });
  });

  it('restores a team link and config selection for profile 101', async () => {
    const { project, provider, agent } = await seedUpgradeProject();
    const profile = seedProfileRows(project.id, provider.id, 100);
    const teams = api.app.get(TeamsService);
    await teams.createTeam({
      projectId: project.id,
      name: 'Boundary team',
      memberAgentIds: [agent.id],
      profileIds: [profile.id],
      profileConfigSelections: [{ profileId: profile.id, configIds: [profile.configId] }],
    });

    await restoreSeededProject(project.id);

    const {
      items: [team],
    } = await teams.listTeams(project.id, 'main');
    const restored = await teams.getTeam(team.id);
    expect(restored?.profileIds).toHaveLength(1);
    const [profileId] = restored?.profileIds ?? [];
    expect(await api.storage.getAgentProfile(profileId)).toMatchObject({ name: profile.name });
    const [restoredConfig] = await api.storage.listProfileProviderConfigsByProfile(profileId);
    expect(restored).toMatchObject({
      profileConfigSelections: [{ profileId, configIds: [restoredConfig.id] }],
    });
  });

  it('restores family-specific Vault access after it was disabled', async () => {
    const { project, profile } = await seedUpgradeProject();
    const familySlug = 'worker-family';
    await api.storage.updateAgentProfile(profile.id, { familySlug });
    await api.storage.setVaultFamilyAccess(project.id, {
      mode: 'families',
      familySlugs: [familySlug],
    });
    const backupId = await api.app.get(ProjectTemplateUpgradeService).createBackup(project.id);
    await api.storage.setVaultFamilyAccess(project.id, { mode: 'none' });
    expect(await api.storage.listVaultFamilyAccess({ projectId: project.id })).toEqual([]);

    const response = await restore(project.id, backupId);

    expect(response.json()).toMatchObject({ success: true });
    expect(await api.storage.listVaultFamilyAccess({ projectId: project.id })).toMatchObject([
      { familySlug, familyMatched: true },
    ]);
  });

  it('recreates a deleted schedule with its original parent epic', async () => {
    const { project } = await seedUpgradeProject();
    const [status] = (await api.storage.listStatuses(project.id)).items;
    const parent = await api.storage.createEpic({
      projectId: project.id,
      title: 'Linked epic',
      statusId: status.id,
      agentId: null,
      description: null,
      tags: [],
      data: null,
    });
    const schedule = await api.storage.createScheduledEpic({
      projectId: project.id,
      name: 'Boundary schedule',
      cronExpression: '0 0 * * *',
      timezone: 'UTC',
      enabled: false,
      titleTemplate: 'Scheduled epic',
      descriptionTemplate: null,
      templateStatusId: null,
      templateAgentId: null,
      templateParentEpicId: parent.id,
      templateTags: [],
      allowOverlap: false,
      missedRunPolicy: 'skip',
    });

    const backupId = await api.app.get(ProjectTemplateUpgradeService).createBackup(project.id);
    await api.storage.deleteScheduledEpic(schedule.id);
    const response = await restore(project.id, backupId);

    expect(response.json()).toMatchObject({ success: true });
    expect((await api.storage.listScheduledEpics(project.id)).items).toMatchObject([
      { name: 'Boundary schedule', templateParentEpicId: parent.id },
    ]);
  });

  it.each(['agent', 'profile'] as const)(
    'applies a preset past the first 1,000 %s rows',
    async (section) => {
      const { project, profile, provider, config } = await seedUpgradeProject();
      const boundaryProfile =
        section === 'profile' ? seedProfileRows(project.id, provider.id, 1000) : null;
      const agent = seedAgentRows(
        project.id,
        boundaryProfile?.id ?? profile.id,
        boundaryProfile?.configId ?? config.id,
        section === 'agent' ? 1000 : 1,
      );
      await api.app.get(SettingsService).setProjectPresets(project.id, [
        {
          name: 'Last row',
          agentConfigs: [
            {
              agentName: agent.name,
              providerConfigName: boundaryProfile ? 'Boundary' : config.name,
              modelOverride: 'boundary-model',
            },
          ],
        },
      ]);

      const response = await api.app.inject({
        method: 'POST',
        url: `/api/projects/${project.id}/presets/apply`,
        payload: { presetName: 'Last row' },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ applied: 1, warnings: [] });
      expect(await api.storage.getAgent(agent.id)).toMatchObject({
        modelOverride: 'boundary-model',
      });
    },
  );

  async function cacheUpgradeTemplate(payload: Record<string, unknown>) {
    const content = {
      _manifest: { slug: 'restore-test', name: 'Upgrade Test', version: targetVersion },
      ...payload,
    };
    await api.app.get(TemplateCacheService).saveTemplate('restore-test', targetVersion, content, {
      cachedAt: '2026-01-01T00:00:00.000Z',
      checksum: 'checksum',
      size: JSON.stringify(content).length,
    });
    return content;
  }

  function upgrade(projectId: string, controls: Record<string, unknown> = {}) {
    return api.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/upgrade-template`,
      payload: { targetVersion, ...controls },
    });
  }

  it('rolls back a failed upgrade metadata write and reports a failed effect on retry', async () => {
    const { project, agent } = await seedUpgradeProject();
    await cacheUpgradeTemplate({
      providerModels: [{ providerName: 'codex', models: ['failing-model'] }],
    });
    const service = api.app.get(ProjectTemplateUpgradeService);
    const restoreBackup = jest.spyOn(service, 'restoreBackup');
    const settings = api.app.get(SettingsService);
    const metadata = settings.getProjectTemplateMetadata(project.id);
    api.sqlite.exec(`
      CREATE TRIGGER fail_upgrade_metadata BEFORE UPDATE ON settings
      WHEN NEW.key = 'registryTemplates'
      BEGIN SELECT RAISE(ABORT, 'Upgrade metadata write failed'); END;
    `);

    const failure = await upgrade(project.id);

    expect(failure.statusCode).toBe(200);
    expect(failure.json()).toMatchObject({
      success: false,
      mutationStarted: false,
      code: 'storage_error',
    });
    expect(service.getProjectBackups(project.id)).toEqual([]);
    expect(restoreBackup).not.toHaveBeenCalled();
    expect(await api.storage.getAgent(agent.id)).toEqual(agent);
    expect(settings.getProjectTemplateMetadata(project.id)).toEqual(metadata);

    api.sqlite.exec(`
      DROP TRIGGER fail_upgrade_metadata;
      CREATE TRIGGER fail_upgrade_model BEFORE INSERT ON provider_models
      WHEN NEW.name = 'failing-model'
      BEGIN SELECT RAISE(ABORT, 'Provider model write failed'); END;
    `);
    const success = await upgrade(project.id);

    expect(success.statusCode).toBe(200);
    expect(success.json()).toMatchObject({
      success: true,
      newVersion: targetVersion,
      warnings: [{ effect: 'providerModels', message: expect.any(String) }],
    });
    expect((await api.storage.listAgents(project.id, 'main')).items).toEqual([]);
    expect(service.getProjectBackups(project.id)).toEqual([]);
    expect(restoreBackup).not.toHaveBeenCalled();
  });

  it('reports a warning-level provisioning failure after a committed upgrade and restore', async () => {
    const { project } = await seedUpgradeProject();
    await cacheUpgradeTemplate({});
    jest
      .spyOn(api.app.get(ProjectProviderProvisioningService), 'provisionProject')
      .mockResolvedValue({
        warnings: [
          {
            providerId: 'codex-provider',
            providerName: 'codex',
            level: 'warn',
            message: 'Codex trust config is not valid TOML',
            code: 'CODEX_TRUST_CONFIG_INVALID',
          },
        ],
      });
    const provisioningWarning = [{ effect: 'provisioning', message: expect.any(String) }];

    const upgraded = await upgrade(project.id);

    expect(upgraded.statusCode).toBe(200);
    expect(upgraded.json()).toMatchObject({ success: true, warnings: provisioningWarning });
    const backupId = await api.app.get(ProjectTemplateUpgradeService).createBackup(project.id);
    const restored = await restore(project.id, backupId);

    expect(restored.statusCode).toBe(200);
    expect(restored.json()).toMatchObject({ warnings: provisioningWarning });
  });

  it('discards the backup when handoff freezes the project before import', async () => {
    const { project, agent } = await seedUpgradeProject();
    await cacheUpgradeTemplate({});
    const service = api.app.get(ProjectTemplateUpgradeService);
    const createBackup = service.createBackup.bind(service);
    jest.spyOn(service, 'createBackup').mockImplementationOnce(async (projectId) => {
      const backupId = await createBackup(projectId);
      await api.app.get(ProjectFreezeService).freeze(projectId);
      return backupId;
    });
    const restoreBackup = jest.spyOn(service, 'restoreBackup');

    const response = await upgrade(project.id);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: false,
      mutationStarted: false,
      code: 'PROJECT_FROZEN',
    });
    expect(service.getProjectBackups(project.id)).toEqual([]);
    expect(restoreBackup).not.toHaveBeenCalled();
    expect(await api.storage.getAgent(agent.id)).toEqual(agent);
    expect(api.app.get(SettingsService).getProjectTemplateMetadata(project.id)).toMatchObject({
      installedVersion: '1.0.0',
    });
  });

  // HTTP and SQLite exercise both upgrade guards and the metadata commit with real settings writes.
  const editedRegistryUrl = 'https://other-registry.example';

  it.each([
    { templateSlug: 'other-template' },
    { source: 'bundled' as const },
    { installedVersion: '1.1.0' },
    { registryUrl: editedRegistryUrl },
  ])('refuses a stale target when download overlaps a metadata change to %o', async (edit) => {
    const { project, profile, agent } = await seedUpgradeProject();
    await cacheUpgradeTemplate({});
    const settings = api.app.get(SettingsService);
    const service = api.app.get(ProjectTemplateUpgradeService);
    const createBackup = jest.spyOn(service, 'createBackup');
    const updated = { ...linkedMetadata, ...edit };
    const registry = api.app.get(RegistryOrchestrationService);
    const getOrDownload = registry.getOrDownloadTemplate.bind(registry);
    jest.spyOn(registry, 'getOrDownloadTemplate').mockImplementationOnce(async (...args) => {
      await settings.setProjectTemplateMetadata(project.id, updated);
      return getOrDownload(...args);
    });

    const response = await upgrade(project.id);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: false,
      mutationStarted: false,
      code: 'target_changed',
    });
    expect(await api.storage.getAgent(agent.id)).toEqual(agent);
    expect(await api.storage.getAgentProfile(profile.id)).toEqual(profile);
    expect(settings.getProjectTemplateMetadata(project.id)).toEqual(updated);
    expect(createBackup).not.toHaveBeenCalled();
    expect(service.getProjectBackups(project.id)).toEqual([]);
  });

  it.each([
    { edit: 'is removed', updated: null },
    {
      edit: 'gets a new registry URL',
      updated: { ...linkedMetadata, registryUrl: editedRegistryUrl },
    },
  ])(
    'refuses to apply an upgrade if the template link $edit during backup',
    async ({ updated }) => {
      const { project, profile, agent } = await seedUpgradeProject();
      await cacheUpgradeTemplate({});
      const settings = api.app.get(SettingsService);
      const service = api.app.get(ProjectTemplateUpgradeService);
      const createBackup = service.createBackup.bind(service);
      jest.spyOn(service, 'createBackup').mockImplementationOnce(async (projectId) => {
        const backupId = await createBackup(projectId);
        if (updated) {
          await settings.setProjectTemplateMetadata(projectId, updated);
        } else {
          await settings.clearProjectTemplateMetadata(projectId);
        }
        return backupId;
      });

      const response = await upgrade(project.id);

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        success: false,
        mutationStarted: false,
        code: 'target_changed',
      });
      expect(await api.storage.getAgent(agent.id)).toEqual(agent);
      expect(await api.storage.getAgentProfile(profile.id)).toEqual(profile);
      expect(settings.getProjectTemplateMetadata(project.id)).toEqual(updated);
      expect(service.getProjectBackups(project.id)).toEqual([]);
    },
  );

  it('keeps the update-check timestamp written during download', async () => {
    const { project } = await seedUpgradeProject();
    await cacheUpgradeTemplate({});
    const settings = api.app.get(SettingsService);
    const registry = api.app.get(RegistryOrchestrationService);
    const getOrDownload = registry.getOrDownloadTemplate.bind(registry);
    let lastUpdateCheckAt: string | undefined;
    jest.spyOn(registry, 'getOrDownloadTemplate').mockImplementationOnce(async (...args) => {
      await settings.updateLastUpdateCheck(project.id);
      lastUpdateCheckAt = settings.getProjectTemplateMetadata(project.id)?.lastUpdateCheckAt;
      return getOrDownload(...args);
    });

    const response = await upgrade(project.id);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ success: true, newVersion: targetVersion });
    expect(lastUpdateCheckAt).toEqual(expect.any(String));
    expect(settings.getProjectTemplateMetadata(project.id)?.lastUpdateCheckAt).toBe(
      lastUpdateCheckAt,
    );
  });

  it('keeps stored registry provenance when applying a new template version', async () => {
    const { project } = await seedUpgradeProject();
    await cacheUpgradeTemplate({});

    const response = await upgrade(project.id);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ success: true, newVersion: targetVersion });
    const metadata = api.app.get(SettingsService).getProjectTemplateMetadata(project.id);
    expect(metadata).toEqual({
      ...linkedMetadata,
      installedVersion: targetVersion,
      installedAt: expect.any(String),
    });
    expect(metadata?.installedAt).not.toBe(linkedMetadata.installedAt);
  });

  describe('preset and agent override validation over HTTP', () => {
    const projectUrl = '/api/projects/11111111-1111-4111-8111-111111111111';
    const conflict = {
      presetName: 'Balanced',
      agentOverrides: [{ agentName: 'Worker', providerConfigName: 'Default' }],
    };
    const conflictMessage = 'Provide either presetName or agentOverrides, but not both';
    const versionMessage = 'Version must be in semver format (e.g., 1.0.0, 1.0.0-beta.1)';

    async function expectHttpBadRequest(
      url: string,
      payload: Record<string, unknown>,
      message: string,
    ) {
      const response = await api.app.inject({ method: 'POST', url, payload });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({
        statusCode: 400,
        code: 'http_exception',
        message,
        details: { statusCode: 400, error: 'Bad Request', message },
        timestamp: expect.any(String),
        path: url,
      });
    }

    it.each([
      ['upgrade-template', 'Invalid template upgrade request'],
      ['upgrade-template/preview', 'Invalid template upgrade preview request'],
    ])('preserves the validation message and issue order for %s', async (route, prefix) => {
      const url = `${projectUrl}/${route}`;
      await expectHttpBadRequest(
        url,
        { targetVersion, ...conflict },
        `${prefix}: agentOverrides: ${conflictMessage}`,
      );
      await expectHttpBadRequest(
        url,
        { targetVersion: '2.0.0-invalid+', ...conflict },
        `${prefix}: targetVersion: ${versionMessage}; agentOverrides: ${conflictMessage}`,
      );
      await expectHttpBadRequest(
        url,
        { targetVersion, ...conflict, preserveTeamSetup: {} },
        `${prefix}: agentOverrides: ${conflictMessage}; preserveTeamSetup: preserveTeamSetup cannot be combined with presetName, agentOverrides or teamOverrides`,
      );
    });

    it('preserves the ordered Zod issues for create-from-template', async () => {
      const url = '/api/projects/from-template';
      const payload = { name: 'Project', rootPath: api.rootDir, slug: 'fixture', ...conflict };
      const presetIssue = { code: 'custom', path: ['agentOverrides'], message: conflictMessage };

      const cases = [
        { payload, details: [presetIssue] },
        {
          payload: { ...payload, templatePath: '/fixture.json', version: 'invalid' },
          details: [
            {
              code: 'invalid_string',
              validation: 'regex',
              path: ['version'],
              message: versionMessage,
            },
            {
              code: 'custom',
              path: [],
              message:
                'Provide either (slug or templateId) OR templatePath, but not both or neither',
            },
            {
              code: 'custom',
              path: ['version'],
              message: 'version cannot be specified when using templatePath',
            },
            presetIssue,
          ],
        },
      ];

      for (const testCase of cases) {
        const response = await api.app.inject({ method: 'POST', url, payload: testCase.payload });
        expect(response.statusCode).toBe(400);
        expect(response.json()).toEqual({
          statusCode: 400,
          code: 'validation_error',
          message: 'Bad Request',
          details: testCase.details,
          timestamp: expect.any(String),
          path: url,
        });
      }
    });

    it('uses raw presence and preserves validation precedence for import', async () => {
      const url = `${projectUrl}/import`;
      await expectHttpBadRequest(url, conflict, conflictMessage);
      await expectHttpBadRequest(url, { ...conflict, presetName: null }, conflictMessage);
      await expectHttpBadRequest(url, { ...conflict, presetName: '' }, conflictMessage);
      await expectHttpBadRequest(url, { ...conflict, selectedProviderNames: [] }, conflictMessage);
      await expectHttpBadRequest(
        url,
        { ...conflict, familyProviderMappings: [] },
        'Invalid familyProviderMappings: : Expected object, received array',
      );
    });
  });

  it('returns the cached target preview with HTTP 200', async () => {
    const { project } = await seedUpgradeProject();
    const content = await cacheUpgradeTemplate({});

    const response = await api.app.inject({
      method: 'POST',
      url: `/api/projects/${project.id}/upgrade-template/preview`,
      payload: { targetVersion },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ payload: { _manifest: content._manifest } });
  });

  it.each([
    { secondName: 'standard', refuses: true },
    { secondName: 'Alternative', refuses: false },
  ])(
    'checks the recovery snapshot with options Standard and $secondName',
    async ({ secondName, refuses }) => {
      const { project, profile, agent } = await seedUpgradeProject();
      const copilot = await api.storage.createProvider({ name: 'copilot' });
      const existingConfig = await api.storage.getProfileProviderConfig(agent.providerConfigId);
      await api.storage.createProfileProviderConfig({
        profileId: profile.id,
        providerId: copilot.id,
        name: 'Standard',
        options: null,
        env: null,
      });
      await api.storage.createProfileProviderConfig({
        profileId: profile.id,
        providerId: existingConfig.providerId,
        name: secondName,
        options: null,
        env: null,
      });
      await cacheUpgradeTemplate({
        profiles: [
          {
            id: targetProfileId,
            name: 'Incoming',
            provider: { name: 'copilot' },
            providerConfigs: [
              { name: 'Standard', providerName: 'copilot' },
              { name: 'Alternative', providerName: 'codex' },
            ],
          },
        ],
        agents: [{ name: 'Worker', profileId: targetProfileId, providerConfigName: 'Standard' }],
      });
      const service = api.app.get(ProjectTemplateUpgradeService);
      const capture = jest.spyOn(service, 'createBackup');
      try {
        const result = await upgrade(project.id);
        expect(result.statusCode).toBe(200);
        if (refuses) {
          expect(result.json()).toMatchObject({
            success: false,
            mutationStarted: false,
            error: expect.stringMatching(/Existing Coder.*"Standard".*"standard"/),
          });
          expect(await api.storage.getAgent(agent.id)).toEqual(agent);
        } else {
          expect(result.json()).toMatchObject({ success: true, newVersion: targetVersion });
          const {
            items: [worker],
          } = await api.storage.listAgents(project.id, 'main');
          expect(await api.storage.getProfileProviderConfig(worker.providerConfigId)).toMatchObject(
            {
              name: 'Standard',
              providerId: copilot.id,
              profileId: worker.profileId,
            },
          );
        }
        expect(service.getBackupInfo(await capture.mock.results[0].value)).toBeNull();
      } finally {
        capture.mockRestore();
      }
    },
  );

  it.each([
    {
      label: 'profile admission',
      installed: [],
      agents: [],
      controls: {},
      code: 'selected_profiles_unavailable',
      message: /Unavailable Reviewer.*claude/,
    },
    {
      label: 'agent admission',
      installed: ['claude'],
      agents: [{ name: 'Incoming Worker', profileId: targetProfileId }],
      controls: { selectedProviderNames: ['codex'] },
      code: 'agent_binding_unavailable',
      message: /Incoming Worker.*Unavailable Reviewer.*claude/,
    },
  ])(
    'discards the backup and leaves the project intact on $label refusal',
    async ({ installed, agents, controls, code, message }) => {
      const { project, profile, agent } = await seedUpgradeProject();
      for (const name of installed) await api.storage.createProvider({ name });
      await cacheUpgradeTemplate({
        profiles: [
          {
            id: targetProfileId,
            name: 'Unavailable Reviewer',
            provider: { name: 'claude' },
            providerConfigs: [{ name: 'Claude only', providerName: 'claude' }],
          },
        ],
        agents,
      });

      const templateUpgrade = api.app.get(ProjectTemplateUpgradeService);
      const createBackup = jest.spyOn(templateUpgrade, 'createBackup');
      const restoreBackup = jest.spyOn(templateUpgrade, 'restoreBackup');
      try {
        const refusal = await upgrade(project.id, controls);

        expect(refusal.statusCode).toBe(200);
        expect(refusal.json()).toMatchObject({
          success: false,
          mutationStarted: false,
          error: expect.stringMatching(message),
          readiness: { ready: false, issues: [{ code }] },
        });
        expect(refusal.json()).not.toHaveProperty('backupId');
        expect(createBackup).toHaveBeenCalledTimes(1);
        const backupId = await createBackup.mock.results[0].value;
        expect(templateUpgrade.getBackupInfo(backupId)).toBeNull();
        expect(restoreBackup).not.toHaveBeenCalled();
        expect((await api.storage.listAgentProfiles({ projectId: project.id })).items).toEqual([
          profile,
        ]);
        expect((await api.storage.listAgents(project.id, 'main')).items).toEqual([agent]);
        expect(api.app.get(SettingsService).getProjectTemplateMetadata(project.id)).toMatchObject({
          installedVersion: '1.0.0',
        });
      } finally {
        createBackup.mockRestore();
        restoreBackup.mockRestore();
      }
    },
  );

  // Keep composes the roster before checking whether its agents can bind.
  describe('Keep upgrade', () => {
    async function seedKeepProject(targetProvider: string, targetName = 'Existing Coder') {
      const { project, agent } = await seedUpgradeProject();
      await api.storage.createProvider({ name: 'claude' });
      await api.app.get(TeamsService).createTeam({
        projectId: project.id,
        name: 'Existing Team',
        teamLeadAgentId: agent.id,
        memberAgentIds: [agent.id],
      });
      const optionalId = '22222222-2222-4222-8222-222222222222';
      await cacheUpgradeTemplate({
        profiles: [
          {
            id: targetProfileId,
            name: targetName,
            provider: { name: targetProvider },
          },
          {
            id: optionalId,
            name: 'Optional Claude Worker',
            provider: { name: 'claude' },
          },
        ],
        agents: [
          { name: 'Worker', profileId: targetProfileId },
          { name: 'Optional Worker', profileId: optionalId },
        ],
        teams: [
          { name: 'Existing Team', teamLeadAgentName: 'Worker', memberAgentNames: ['Worker'] },
          { name: 'Optional Team', memberAgentNames: ['Optional Worker'] },
        ],
      });
      return { project, agent };
    }

    const controls = { preserveTeamSetup: {}, selectedProviderNames: ['codex'] };

    it('links a schedule and remaps the assignment of epic 100,001 during a Keep upgrade', async () => {
      const count = 100_001;
      const { project, agent, profile } = await seedUpgradeProject();
      const [status] = (await api.storage.listStatuses(project.id)).items;
      const insert = api.sqlite.prepare(`
        WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < @count)
        INSERT INTO epics (id, project_id, title, status_id, created_at, updated_at)
        SELECT printf('e0000000-0000-4000-8000-%012d', i), @projectId, 'Epic ' || i, @statusId,
               @timestamp, @timestamp FROM seq
      `);
      insert.run({
        count,
        projectId: project.id,
        statusId: status.id,
        timestamp: referenceTimestamp,
      });

      // Use the last epic in storage order for both reads during the same upgrade.
      const [epic] = (await api.storage.listEpics(project.id, { offset: count - 1, limit: 1 }))
        .items;
      await api.storage.updateEpic(epic.id, { agentId: agent.id }, epic.version);
      await cacheUpgradeTemplate({
        profiles: [{ id: targetProfileId, name: profile.name, provider: { name: 'codex' } }],
        agents: [{ name: agent.name, profileId: targetProfileId }],
        scheduledEpics: [
          {
            name: 'Incoming schedule',
            enabled: false,
            cronExpression: '0 0 * * *',
            timezone: 'UTC',
            titleTemplate: 'Scheduled epic',
            templateParentEpicTitle: epic.title,
          },
        ],
      });

      const response = await upgrade(project.id, controls);

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ success: true, newVersion: targetVersion });
      const retained = await api.storage.getAgentByName(project.id, agent.name, 'main');
      expect(retained.id).not.toBe(agent.id);
      expect(await api.storage.getEpic(epic.id)).toMatchObject({ agentId: retained.id });
      expect((await api.storage.listScheduledEpics(project.id)).items).toMatchObject([
        { name: 'Incoming schedule', templateParentEpicId: epic.id },
      ]);
    }, 30_000);

    it('upgrades when the only unbindable agent belongs to an excluded addition', async () => {
      const { project } = await seedKeepProject('codex');

      const result = await upgrade(project.id, controls);

      expect(result.statusCode).toBe(200);
      expect(result.json()).toMatchObject({ success: true, newVersion: targetVersion });
      expect(
        (await api.storage.listAgents(project.id, 'main')).items.map(({ name }) => name),
      ).toEqual(['Worker']);
    });

    it.each([
      { provider: 'claude', profileName: 'Existing Coder', code: 'preserve_no_eligible_options' },
      { provider: 'codex', profileName: 'Other Coder', code: 'preserve_profile_missing' },
    ])(
      'reports only the existing $code issue for the retained agent',
      async ({ provider, profileName, code }) => {
        const { project, agent } = await seedKeepProject(provider, profileName);

        const result = await upgrade(project.id, controls);

        expect(result.statusCode).toBe(200);
        expect(result.json()).toMatchObject({
          success: false,
          mutationStarted: false,
          readiness: { ready: false, issues: [{ code, details: { agentName: 'Worker' } }] },
        });
        expect((await api.storage.listAgents(project.id, 'main')).items).toEqual([agent]);
      },
    );
  });

  const agentConfig = { agentName: 'Worker', providerConfigName: 'Default' };
  const firstPreset = { name: 'First', origin: 'user', agentConfigs: [agentConfig] };
  const secondPreset = {
    name: 'Second',
    origin: 'user',
    description: 'Remember the worker configuration',
    agentConfigs: [agentConfig],
  };

  it('rolls back a failed restore sidecar and reports an effect failure after a committed retry', async () => {
    const { project, agent } = await seedUpgradeProject();
    const settings = api.app.get(SettingsService);
    const metadata = linkedMetadata;
    await settings.setProjectPresets(project.id, [firstPreset]);
    const originalPresets = settings.readStoredProjectPresets(project.id);
    await settings.setProjectActivePreset(project.id, firstPreset.name);
    const service = api.app.get(ProjectTemplateUpgradeService);
    const backupId = await service.createBackup(project.id);

    const edited = await api.storage.updateAgent(agent.id, { description: 'Edited' });
    const editedMetadata = {
      ...metadata,
      registryUrl: 'https://other.example',
      installedVersion: '2.0.0',
    };
    await settings.setProjectTemplateMetadata(project.id, editedMetadata);
    await settings.setProjectPresets(project.id, [secondPreset]);
    const editedPresets = settings.readStoredProjectPresets(project.id);
    await settings.setProjectActivePreset(project.id, secondPreset.name);
    api.sqlite.exec(`
      CREATE TRIGGER fail_restore_active_preset BEFORE UPDATE ON settings
      WHEN NEW.key = 'projectActivePresets'
      BEGIN SELECT RAISE(ABORT, 'Restore active preset write failed'); END;
    `);

    const failure = await restore(project.id, backupId);

    expect(failure.statusCode).toBe(500);
    expect(await api.storage.getAgent(agent.id)).toEqual(edited);
    expect(settings.getProjectTemplateMetadata(project.id)).toEqual(editedMetadata);
    expect(settings.readStoredProjectPresets(project.id)).toEqual(editedPresets);
    expect(settings.getProjectActivePreset(project.id)).toBe(secondPreset.name);
    expect(service.getBackupInfo(backupId)).toMatchObject({ projectId: project.id });

    api.sqlite.exec('DROP TRIGGER fail_restore_active_preset');
    jest
      .spyOn(api.app.get(ProjectProviderProvisioningService), 'provisionProject')
      .mockRejectedValueOnce(new Error('Provisioning failed'));
    const success = await restore(project.id, backupId);

    expect(success.statusCode).toBe(200);
    expect(success.json()).toMatchObject({
      success: true,
      warnings: [{ effect: 'provisioning', message: expect.any(String) }],
    });
    const restored = await api.storage.getAgentByName(project.id, agent.name, 'main');
    expect(restored.description).toBe(agent.description);
    expect(settings.getProjectTemplateMetadata(project.id)).toEqual(metadata);
    expect(settings.readStoredProjectPresets(project.id)).toEqual(originalPresets);
    expect(settings.getProjectActivePreset(project.id)).toBe(firstPreset.name);
    expect(service.getBackupInfo(backupId)).toBeNull();
  });

  it.each([
    {
      name: 'an unparsed preset',
      presets: [
        firstPreset,
        { ...secondPreset, agentConfigs: [agentConfig, { ...agentConfig, agentName: 3 }] },
      ],
      activePreset: secondPreset.name,
    },
    {
      name: 'an extra stored field on a parsed preset',
      presets: [firstPreset, { ...secondPreset, legacyOptions: { speed: 3 } }],
      activePreset: secondPreset.name,
    },
    {
      name: 'an absent preset list',
      presets: undefined,
      activePreset: null,
    },
  ])('restores the stored presets with $name', async ({ name, presets, activePreset }) => {
    const project = await api.storage.createProject({
      name,
      description: null,
      rootPath: api.rootDir,
      isTemplate: false,
    });
    await linkTemplate(project.id);
    const settings = api.app.get(SettingsService);
    if (presets !== undefined) {
      const map = decodeProjectMap(api.sqlite, 'projectPresets');
      writeRawSettingValue(
        api.sqlite,
        'projectPresets',
        JSON.stringify({ ...map, [project.id]: presets }),
      );
    }
    await settings.setProjectActivePreset(project.id, activePreset);
    const backupId = await api.app.get(ProjectTemplateUpgradeService).createBackup(project.id);

    await settings.setProjectPresets(project.id, [{ name: 'Replacement', agentConfigs: [] }]);
    await settings.setProjectActivePreset(project.id, 'Replacement');

    const response = await restore(project.id, backupId);

    expect(response.statusCode).toBe(200);
    const restored = decodeProjectMap(api.sqlite, 'projectPresets');
    expect(restored[project.id]).toEqual(presets);
    expect(Object.hasOwn(restored, project.id)).toBe(presets !== undefined);
    expect(settings.getProjectActivePreset(project.id)).toBe(activePreset);
  });
});
