import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApiTestApp, type ApiTestApp } from '../../../common/test/api-test-app';
import { EventsService } from '../../events/services/events.service';
import { TemplateCacheService } from '../../registry/services/template-cache.service';
import { ProjectFreezeService } from '../../remotes/host/project-freeze.service';
import { getNextRunAt } from '../../scheduled-epics/helpers/cron-helpers';
import { ScheduledEpicRunnerService } from '../../scheduled-epics/services/scheduled-epic-runner.service';
import { writeRawSettingValue } from '../../settings/local/project-settings-slices';
import { SettingsService } from '../../settings/services/settings.service';
import type {
  Epic,
  ScheduledEpic,
  ScheduledEpicRun,
  UpdateEpic,
  VaultGrantAccess,
} from '../../storage/models/domain.models';
import { TeamsService } from '../../teams/services/teams.service';
import { WatcherRunnerService } from '../../watchers/services/watcher-runner.service';
import { ProjectProviderProvisioningService } from '../services/project-provider-provisioning.service';
import { ProjectTemplateUpgradeService } from '../services/project-template-upgrade.service';
import { ProjectsService } from '../services/projects.service';
import { createTrackInput } from '../../../../test/factories/track';

const profileId = '11111111-1111-4111-8111-111111111111';
const tables = [
  'projects',
  'statuses',
  'prompts',
  'tags',
  'prompt_tags',
  'agent_profile_prompts',
  'agent_profiles',
  'profile_provider_configs',
  'agents',
  'sessions',
  'epics',
  'teams',
  'team_members',
  'team_profiles',
  'team_profile_configs',
  'terminal_watchers',
  'automation_subscribers',
  'scheduled_epics',
  'scheduled_epic_runs',
  'settings',
  'vault_family_access',
  'provider_models',
  'provider_efforts',
] as const;

function template(version = '1.0.0') {
  return {
    _manifest: { slug: 'atomic-import', name: 'Atomic import', version },
    statuses: [
      { label: 'Open', color: '#111111', position: 0 },
      { label: 'Done', color: '#333333', position: 1 },
    ],
    prompts: [{ title: 'Kickoff', content: `Kickoff ${version}`, tags: ['kickoff'] }],
    profiles: [
      {
        id: profileId,
        name: 'Builder',
        familySlug: 'builder',
        provider: { name: 'codex' },
        providerConfigs: [
          { name: 'Default', providerName: 'codex', model: 'first-model', position: 0 },
          { name: 'Second', providerName: 'codex', model: 'second-model', position: 1 },
        ],
      },
    ],
    agents: [
      { name: 'Worker', profileId, providerConfigName: 'Default' },
      { name: 'Reviewer', profileId, providerConfigName: 'Second' },
    ],
    teams: [
      {
        name: 'Building',
        memberAgentNames: ['Worker', 'Reviewer'],
        maxMembers: 4,
        maxConcurrentTasks: 2,
        profileNames: ['Builder'],
        profileSelections: [{ profileName: 'Builder', configNames: ['Default'] }],
      },
    ],
    watchers: [
      {
        name: 'Prompt watcher',
        enabled: true,
        scope: 'all',
        pollIntervalMs: 60_000,
        viewportLines: 20,
        condition: { type: 'contains', pattern: 'READY' },
        cooldownMs: 5000,
        cooldownMode: 'time',
        eventName: 'watcher.idle',
      },
    ],
    subscribers: [
      {
        name: 'Epic subscriber',
        enabled: true,
        eventName: 'epic.created',
        actionType: 'send_message',
        actionInputs: { message: { source: 'custom', customValue: 'hello' } },
        delayMs: 0,
        cooldownMs: 0,
        retryOnError: false,
      },
    ],
    scheduledEpics: [
      {
        name: 'Daily build',
        cronExpression: '0 9 * * *',
        timezone: 'UTC',
        enabled: false,
        titleTemplate: 'Daily build',
        templateStatusLabel: 'Open',
        templateAgentName: 'Worker',
        templateTags: [],
        allowOverlap: false,
        missedRunPolicy: 'skip',
      },
    ],
    projectSettings: {
      initialPromptTitle: 'Kickoff',
      autoCleanStatusLabels: ['Done'],
      epicAssignedTemplate: `Assigned ${version}: {title}`,
      messagePoolSettings: { enabled: true, delayMs: 100, maxWaitMs: 500, maxMessages: 5 },
    },
    presets: [
      {
        name: 'Fast',
        description: `Preset ${version}`,
        agentConfigs: [
          { agentName: 'Worker', providerConfigName: 'Default', modelOverride: 'fast-model' },
        ],
      },
    ],
    vaultAccess: { mode: 'families', familySlugs: ['builder'] },
  };
}

describe('Atomic project import API', () => {
  let api: ApiTestApp;

  beforeEach(async () => {
    api = await createApiTestApp();
    // Keep scheduled runs at the state set by the request or the explicit claim in each test.
    const scheduler = api.app.get(ScheduledEpicRunnerService);
    scheduler.onModuleDestroy();
    jest.spyOn(scheduler, 'refreshScheduleWindow').mockImplementation(() => {});
    jest
      .spyOn(api.app.get(ProjectProviderProvisioningService), 'provisionProject')
      .mockResolvedValue({ warnings: [] });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await api?.close();
  });

  function importTemplate(projectId: string, payload: Record<string, unknown>) {
    return api.app.inject({ method: 'POST', url: `/api/projects/${projectId}/import`, payload });
  }

  async function callOperator<Value = unknown>(
    tool: 'read' | 'write' | 'destroy',
    args: object,
  ): Promise<{ isError?: boolean; value: Value }> {
    const response = await api.app.inject({
      method: 'POST',
      url: '/operator/mcp',
      headers: { accept: 'application/json, text/event-stream' },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: `devchain_operations_${tool}`, arguments: args },
      },
    });
    expect(response.statusCode).toBe(200);
    const { result } = response.json<{
      result: { isError?: boolean; content: [{ text: string }] };
    }>();
    return { isError: result.isError, value: JSON.parse(result.content[0].text) as Value };
  }

  async function cacheTemplate(content: Record<string, unknown>, slug: string, version: string) {
    await api.app.get(TemplateCacheService).saveTemplate(slug, version, content, {
      cachedAt: new Date().toISOString(),
      checksum: 'checksum',
      size: JSON.stringify(content).length,
    });
  }

  function previewImport(projectId: string, payload: Record<string, unknown>) {
    return api.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/import?dryRun=true`,
      payload,
    });
  }

  async function saveVaultAccess(projectId: string, access: VaultGrantAccess) {
    const response = await api.app.inject({
      method: 'PUT',
      url: `/api/vault/projects/${projectId}/grants`,
      payload: { entries: [], access },
    });
    expect(response.statusCode).toBe(200);
  }

  function readRows() {
    return Object.fromEntries(
      tables.map((table) => [
        table,
        api.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
      ]),
    );
  }

  function runner() {
    return api.app.get(WatcherRunnerService);
  }

  async function requestManualRun(scheduleId: string): Promise<ScheduledEpicRun> {
    const response = await api.app.inject({
      method: 'POST',
      url: `/api/scheduled-epics/${scheduleId}/run-now`,
    });
    expect(response.statusCode).toBe(201);
    const result = response.json<{ claimed: boolean; run: ScheduledEpicRun }>();
    expect(result).toMatchObject({
      claimed: true,
      run: { status: 'pending', source: 'manual' },
    });
    return result.run;
  }

  async function renameSchedule(schedule: ScheduledEpic, name: string): Promise<ScheduledEpic> {
    const response = await api.app.inject({
      method: 'PUT',
      url: `/api/scheduled-epics/${schedule.id}`,
      payload: { name, configVersion: schedule.configVersion },
    });
    expect(response.statusCode).toBe(200);
    return response.json<ScheduledEpic>();
  }

  async function editEpic(epic: Epic, fields: Pick<UpdateEpic, 'agentId' | 'statusId' | 'title'>) {
    const response = await api.app.inject({
      method: 'PUT',
      url: `/api/epics/${epic.id}`,
      payload: { version: epic.version, ...fields },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ...fields, version: epic.version + 1 });
  }

  async function seed(initialTemplate = template()) {
    const project = await api.storage.createProject({
      name: 'Import target',
      description: null,
      rootPath: api.rootDir,
      isTemplate: false,
    });
    await api.storage.createProvider({ name: 'codex' });
    const initial = await importTemplate(project.id, { ...initialTemplate, presetName: 'Fast' });
    expect(initial.json()).toMatchObject({ success: true });

    const worker = await api.storage.getAgentByName(project.id, 'Worker', 'main');
    const reviewer = await api.storage.getAgentByName(project.id, 'Reviewer', 'main');
    const [watcher] = await api.storage.listWatchers(project.id);
    const [schedule] = (await api.storage.listScheduledEpics(project.id)).items;
    const [team] = (await api.app.get(TeamsService).listTeams(project.id, 'main')).items;
    const [prompt] = (await api.storage.listPrompts({ projectId: project.id })).items;
    const tag = await api.storage.createTag({ projectId: project.id, name: 'reviewed' });
    const open = (await api.storage.listStatuses(project.id)).items.find(
      ({ label }) => label === 'Open',
    )!;
    const epic = await api.storage.createEpic({
      projectId: project.id,
      title: 'Existing epic',
      description: null,
      statusId: open.id,
      agentId: worker.id,
      tags: [],
      data: null,
    });
    const timestamp = '2026-01-01T00:00:00.000Z';
    const { run } = await api.storage.createScheduledEpicRun({
      scheduleId: schedule.id,
      plannedFor: timestamp,
      source: 'scheduler',
      status: 'pending',
    });
    api.sqlite
      .prepare(
        'INSERT INTO sessions (id, agent_id, epic_id, status, started_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(randomUUID(), worker.id, epic.id, 'stopped', timestamp, timestamp, timestamp);
    const settings = api.app.get(SettingsService);
    expect(settings.getProjectActivePreset(project.id)).toBe('Fast');
    expect(settings.getProjectTemplateMetadata(project.id)).toMatchObject({
      installedVersion: '1.0.0',
    });
    expect(readRows().vault_family_access).toHaveLength(1);
    expect(readRows().scheduled_epic_runs).toHaveLength(1);
    expect(runner().isWatcherRunning(watcher.id)).toBe(true);
    return { project, worker, reviewer, watcher, schedule, run, team, prompt, tag, open, epic };
  }

  it('refuses inline Vault access and keeps the configured rows', async () => {
    const { project } = await seed();
    const before = readRows().vault_family_access;
    const params = { id: project.id };
    const target = { projectId: project.id };
    const vaultAccess = { mode: 'all' };
    const cases = [
      [
        'destroy',
        { operation: 'projects.import', params, target, body: { vaultAccess } },
        'vaultAccess',
      ],
      [
        'read',
        { operation: 'projects.preview-setup', body: { rawContent: { vaultAccess } } },
        'rawContent.vaultAccess',
      ],
      [
        'write',
        { operation: 'projects.create-from-template', body: { rawContent: { vaultAccess } } },
        'rawContent.vaultAccess',
      ],
    ] as const;

    for (const [tool, args, path] of cases) {
      expect(await callOperator(tool, args)).toMatchObject({
        isError: true,
        value: { code: 'SECRET_INPUT_REFUSED', details: { path } },
      });
      expect(readRows().vault_family_access).toEqual(before);
    }

    expect(
      await callOperator('read', { operation: 'projects.export', params, target }),
    ).toMatchObject({ value: { vaultAccess: template().vaultAccess } });
    const templatePath = join(api.rootDir, 'access-preview.json');
    await writeFile(templatePath, JSON.stringify({ _manifest: template()._manifest, vaultAccess }));
    expect(
      await callOperator('read', { operation: 'projects.preview-setup', body: { templatePath } }),
    ).toMatchObject({ value: { payload: { vaultAccess } } });
  });

  it.each(['operator', 'REST'] as const)(
    'upgrades a template through %s with its Vault policy',
    async (transport) => {
      const { project } = await seed();
      const incoming = template('2.0.0');
      const { slug, version } = incoming._manifest;
      await cacheTemplate(incoming, slug, version);
      await saveVaultAccess(project.id, { mode: 'all' });

      const before = readRows().vault_family_access;
      const payload = { targetVersion: version };
      if (transport === 'operator') {
        expect(
          await callOperator('destroy', {
            operation: 'projects.upgrade-template',
            params: { id: project.id },
            target: { projectId: project.id },
            body: payload,
          }),
        ).toMatchObject({
          value: { success: true, newVersion: version, vaultAccessSkipped: 'operator' },
        });
        expect(readRows().vault_family_access).toEqual(before);
      } else {
        const response = await api.app.inject({
          method: 'POST',
          url: `/api/projects/${project.id}/upgrade-template`,
          payload,
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ success: true, newVersion: version });
        expect(await api.storage.listVaultFamilyAccess({ projectId: project.id })).toMatchObject([
          { familySlug: 'builder' },
        ]);
      }
    },
  );

  it('restores a backup through the operator without applying its Vault access', async () => {
    const { project } = await seed();
    const upgrade = api.app.get(ProjectTemplateUpgradeService);
    const operatorBackup = await upgrade.createBackup(project.id);
    await saveVaultAccess(project.id, { mode: 'all' });
    const before = readRows().vault_family_access;

    expect(
      await callOperator('destroy', {
        operation: 'projects.restore-backup',
        params: { id: project.id },
        target: { projectId: project.id },
        body: { backupId: operatorBackup },
      }),
    ).toMatchObject({ value: { success: true, vaultAccessSkipped: 'operator' } });
    expect(readRows().vault_family_access).toEqual(before);

    await saveVaultAccess(project.id, { mode: 'families', familySlugs: ['builder'] });
    const directBackup = await upgrade.createBackup(project.id);
    await saveVaultAccess(project.id, { mode: 'all' });
    const response = await api.app.inject({
      method: 'POST',
      url: `/api/projects/${project.id}/restore-backup`,
      payload: { backupId: directBackup },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ success: true });
    expect(await api.storage.listVaultFamilyAccess({ projectId: project.id })).toMatchObject([
      { familySlug: 'builder' },
    ]);
  });

  it.each(['template', 'registry'] as const)(
    'creates projects from a %s with the request Vault policy',
    async (source) => {
      const slug = 'vault-access-fixture';
      const version = '1.0.0';
      const content = {
        _manifest: { slug, version, name: 'Vault access fixture' },
        vaultAccess: { mode: 'all' },
      };
      const templatePath = join(api.rootDir, 'vault-access-template.json');
      await writeFile(templatePath, JSON.stringify(content));
      await cacheTemplate(content, slug, version);

      async function createPayload(name: string) {
        const rootPath = await mkdtemp(join(api.rootDir, 'project-'));
        return source === 'registry'
          ? { projectName: name, rootPath, slug, version }
          : { name, rootPath, templatePath };
      }

      type Result = { project: { id: string }; vaultAccessSkipped?: string };
      const operator = await callOperator<Result>('write', {
        operation: `projects.create-from-${source}`,
        body: await createPayload('Operator project'),
      });
      expect(operator.value).toMatchObject({
        project: { id: expect.any(String) },
        vaultAccessSkipped: 'operator',
      });
      expect(
        await api.storage.listVaultFamilyAccess({ projectId: operator.value.project.id }),
      ).toEqual([]);

      const direct = await api.app.inject({
        method: 'POST',
        url: `/api/projects/from-${source}`,
        payload: await createPayload('REST project'),
      });
      expect(direct.statusCode).toBe(201);
      expect(
        await api.storage.listVaultFamilyAccess({ projectId: direct.json<Result>().project.id }),
      ).toMatchObject([{ familySlug: null }]);
    },
  );

  it('rolls back a duplicate config position and lets an independent write survive', async () => {
    const { project, watcher } = await seed();
    const other = await api.storage.createProject({
      name: 'Independent project',
      description: null,
      rootPath: join(api.rootDir, 'independent'),
      isTemplate: false,
    });
    const before = readRows();
    let release!: () => void;
    const independentWrite = new Promise<void>((resolve) => {
      release = resolve;
    }).then(() =>
      api.storage.createStatus({
        projectId: other.id,
        label: 'Independent',
        color: '#111111',
        position: 9,
      }),
    );
    const createConfig = api.storage.createProfileProviderConfigInTransaction.bind(api.storage);
    const createConfigSpy = jest
      .spyOn(api.storage, 'createProfileProviderConfigInTransaction')
      .mockImplementationOnce((config) => {
        release();
        return createConfig(config);
      });
    const incoming = template('2.0.0');
    incoming.profiles[0].providerConfigs[1].position = 0;

    const preview = await previewImport(project.id, incoming);
    expect(preview.json()).toMatchObject({ readiness: { ready: true, issues: [] } });
    const response = await importTemplate(project.id, incoming);

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      code: 'validation_error',
      message: 'Import failed: Duplicate entry detected.',
    });
    expect(createConfigSpy).toHaveBeenCalledTimes(2);
    const inserted = await independentWrite;
    expect(readRows()).toEqual({
      ...before,
      statuses: [
        ...before.statuses,
        expect.objectContaining({ id: inserted.id, project_id: other.id }),
      ],
    });
    expect(runner().isWatcherRunning(watcher.id)).toBe(true);
  });

  // Only HTTP over real SQLite exercises the writer's conflict translation and import rollback.
  it('returns 400 with the team writer message for a case-insensitive duplicate name', async () => {
    const { project } = await seed();
    const before = readRows();
    const incoming = template('2.0.0');
    incoming.teams.push({ ...incoming.teams[0], name: 'BUILDING' });

    const preview = await previewImport(project.id, incoming);
    expect(preview.json()).toMatchObject({ readiness: { ready: true, issues: [] } });
    const response = await importTemplate(project.id, incoming);

    expect(response.json()).toMatchObject({
      code: 'validation_error',
      message: 'Import failed: Team name "BUILDING" already exists in this project',
    });
    expect(response.statusCode).toBe(400);
    expect(readRows()).toEqual(before);
  });

  it('deduplicates repeated member names before writing the roster', async () => {
    const { project } = await seed();
    const incoming = template('2.0.0');
    incoming.teams[0].memberAgentNames.push('worker');

    const preview = await previewImport(project.id, incoming);
    expect(preview.json()).toMatchObject({ readiness: { ready: true, issues: [] } });
    expect((await importTemplate(project.id, incoming)).statusCode).toBe(201);
    expect(readRows().team_members).toHaveLength(2);
  });

  // The service dedupes team members, so SQLite has to raise the constraint at the actual insert.
  it('returns 400 with the member writer message if SQLite rejects a team member insert', async () => {
    const { project } = await seed();
    const before = readRows();
    api.sqlite.exec(`
      CREATE TRIGGER duplicate_team_member AFTER INSERT ON team_members
      BEGIN
        INSERT INTO team_members (team_id, agent_id, created_at)
        VALUES (NEW.team_id, NEW.agent_id, NEW.created_at);
      END;
    `);

    const response = await importTemplate(project.id, template('2.0.0'));

    expect(response.json()).toMatchObject({
      code: 'validation_error',
      message: 'Import failed: Duplicate agent in team members',
    });
    expect(response.statusCode).toBe(400);
    expect(readRows()).toEqual(before);
  });

  // Preset selections only update a team's restrictions. Force a real UNIQUE error on that write.
  it('returns 400 and rolls back if the imported preset hits a translated team update conflict', async () => {
    const { project } = await seed();
    const before = readRows();
    api.sqlite.exec(`
      CREATE TRIGGER duplicate_team_on_update BEFORE UPDATE ON teams
      BEGIN
        INSERT INTO teams (id, project_id, name, created_at, updated_at)
        VALUES (NEW.id || '-duplicate', NEW.project_id, NEW.name, NEW.created_at, NEW.updated_at);
      END;
    `);
    const incoming = template('2.0.0');
    const preset = {
      ...incoming.presets[0],
      teamConfigs: [
        {
          teamName: 'Building',
          profileSelections: [{ profileName: 'Builder', configNames: ['Second'] }],
        },
      ],
    };

    const response = await importTemplate(project.id, {
      ...incoming,
      presets: [preset],
      presetName: preset.name,
    });

    expect(response.json()).toMatchObject({
      code: 'validation_error',
      message: 'Import failed: Team name "(unchanged)" already exists in this project',
    });
    expect(response.statusCode).toBe(400);
    expect(readRows()).toEqual(before);
  });

  type Fixture = Awaited<ReturnType<typeof seed>>;
  const edits = {
    'a provider config model changes': ({ worker }: Fixture) => {
      api.sqlite
        .prepare('UPDATE profile_provider_configs SET model = ? WHERE id = ?')
        .run('concurrent-model', worker.providerConfigId);
    },
    'a team profile selection changes': ({ team, worker, reviewer }: Fixture) => {
      api.sqlite
        .prepare(
          'UPDATE team_profile_configs SET provider_config_id = ? WHERE team_id = ? AND provider_config_id = ?',
        )
        .run(reviewer.providerConfigId, team.id, worker.providerConfigId);
    },
    'a prompt tag is added': ({ prompt, tag }: Fixture) => {
      api.sqlite
        .prepare('INSERT INTO prompt_tags (prompt_id, tag_id, created_at) VALUES (?, ?, ?)')
        .run(prompt.id, tag.id, '2026-01-01T00:00:00.000Z');
    },
    'a profile prompt link is added': async ({ worker, prompt }: Fixture) => {
      const response = await api.app.inject({
        method: 'PUT',
        url: `/api/profiles/${worker.profileId}/prompts`,
        payload: { promptIds: [prompt.id] },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ prompts: [{ promptId: prompt.id }] });
    },
    'a Vault access selection changes': async ({ project }: Fixture) => {
      await saveVaultAccess(project.id, { mode: 'all' });
    },
  };
  it.each(Object.entries(edits))('refuses to apply when %s after planning', async (_name, edit) => {
    const fixture = await seed();
    let editedRows: ReturnType<typeof readRows> | undefined;
    const transact = api.storage.runInSyncTransaction.bind(api.storage);
    jest.spyOn(api.storage, 'runInSyncTransaction').mockImplementationOnce(async (apply) => {
      await edit(fixture);
      editedRows = readRows();
      return transact(apply);
    });

    const response = await importTemplate(fixture.project.id, {
      ...template('2.0.0'),
      preserveTeamSetup: {},
    });

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      success: false,
      mutationStarted: false,
      code: 'target_changed',
    });
    expect(readRows()).toEqual(editedRows);
    expect(runner().isWatcherRunning(fixture.watcher.id)).toBe(true);
  });

  // The HTTP edit must commit between the replace's plan read and its SQLite write transaction.
  it.each(['assignee', 'mapped status'] as const)(
    'keeps an acknowledged epic %s edit by refusing the replace',
    async (field) => {
      const { project, epic, reviewer } = await seed();
      const legacy =
        field === 'mapped status'
          ? await api.storage.createStatus({
              projectId: project.id,
              label: 'Legacy',
              color: '#222222',
              position: 100,
            })
          : null;
      const change = legacy ? { statusId: legacy.id } : { agentId: reviewer.id };
      const transact = api.storage.runInSyncTransaction.bind(api.storage);
      let editedRows: ReturnType<typeof readRows> | undefined;
      jest.spyOn(api.storage, 'runInSyncTransaction').mockImplementationOnce(async (apply) => {
        await editEpic(epic, change);
        editedRows = readRows();
        return transact(apply);
      });

      const response = await importTemplate(project.id, {
        ...template('2.0.0'),
        ...(legacy ? { statusMappings: { [legacy.id]: 'Done' } } : {}),
      });

      expect(response.statusCode).toBe(201);
      expect(response.json()).toMatchObject({
        success: false,
        mutationStarted: false,
        code: 'target_changed',
      });
      expect(readRows()).toEqual(editedRows);
      expect(await api.storage.getEpic(epic.id)).toMatchObject({
        agentId: epic.agentId,
        ...change,
        version: epic.version + 1,
      });
    },
  );

  it.each(['title', 'unmapped status'] as const)(
    'keeps a concurrent epic %s edit through a successful replace',
    async (field) => {
      const { project, epic } = await seed();
      const legacy = await api.storage.createStatus({
        projectId: project.id,
        label: 'Legacy',
        color: '#222222',
        position: 100,
      });
      const kept = await api.storage.createStatus({
        projectId: project.id,
        label: 'Kept',
        color: '#222222',
        position: 101,
      });
      const change = field === 'title' ? { title: 'Edited epic title' } : { statusId: kept.id };
      const transact = api.storage.runInSyncTransaction.bind(api.storage);
      jest.spyOn(api.storage, 'runInSyncTransaction').mockImplementationOnce(async (apply) => {
        await editEpic(epic, change);
        return transact(apply);
      });

      const response = await importTemplate(project.id, {
        ...template('2.0.0'),
        statusMappings: { [legacy.id]: 'Done' },
      });

      expect(response.statusCode).toBe(201);
      expect(response.json()).toMatchObject({ success: true });
      expect(await api.storage.getEpic(epic.id)).toMatchObject(change);
    },
  );

  it('refuses to delete a schedule when a new manual run was accepted after planning', async () => {
    const { project, schedule } = await seed();
    const transact = api.storage.runInSyncTransaction.bind(api.storage);
    jest.spyOn(api.storage, 'runInSyncTransaction').mockImplementationOnce(async (apply) => {
      await requestManualRun(schedule.id);
      return transact(apply);
    });

    const response = await importTemplate(project.id, { ...template('2.0.0'), scheduledEpics: [] });

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ success: false, code: 'target_changed' });
    expect(await api.storage.listScheduledEpicRuns(schedule.id)).toMatchObject({ total: 2 });
  });

  it('keeps schedule identity, history and the due slot while applying the template configuration', async () => {
    const initial = template();
    initial.scheduledEpics[0].enabled = true;
    const { project, schedule, run, epic, open } = await seed(initial);
    const finishedAt = new Date(Date.now() - 3_600_000).toISOString();
    await api.storage.updateScheduledEpicRun(run.id, {
      status: 'failed',
      createdEpicId: epic.id,
      finishedAt,
      errorMessage: 'Previous failure',
    });
    const due = new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString();
    await api.storage.updateScheduledEpicRuntimeState(schedule.id, {
      nextRunAt: due,
      lastRunAt: finishedAt,
      lastRunStatus: 'failed',
      lastError: 'Previous failure',
    });
    const history = await api.storage.getScheduledEpicRun(run.id);
    const pending = await requestManualRun(schedule.id);
    const payload = {
      ...template('2.0.0'),
      scheduledEpics: [
        {
          ...initial.scheduledEpics[0],
          name: ' daily BUILD ',
          titleTemplate: 'Latest build',
          descriptionTemplate: 'Latest description',
          templateAgentName: 'Reviewer',
          templateParentEpicTitle: epic.title,
          templateTags: ['latest'],
          missedRunPolicy: 'run_once',
          allowOverlap: true,
        },
      ],
    };

    const response = await importTemplate(project.id, payload);

    expect(response.json()).toMatchObject({
      success: true,
      counts: { imported: { scheduledEpics: 1 }, deleted: { scheduledEpics: 0 } },
    });
    const reviewer = await api.storage.getAgentByName(project.id, 'Reviewer', 'main');
    expect((await api.storage.listScheduledEpics(project.id)).items).toEqual([
      expect.objectContaining({
        id: schedule.id,
        projectId: project.id,
        createdAt: schedule.createdAt,
        configVersion: schedule.configVersion + 1,
        nextRunAt: due,
        lastRunAt: finishedAt,
        lastRunStatus: 'failed',
        lastError: 'Previous failure',
        name: ' daily BUILD ',
        enabled: true,
        titleTemplate: 'Latest build',
        descriptionTemplate: 'Latest description',
        templateStatusId: open.id,
        templateParentEpicId: epic.id,
        templateAgentId: reviewer.id,
        templateTags: ['latest'],
        missedRunPolicy: 'run_once',
        allowOverlap: true,
      }),
    ]);
    expect(await api.storage.getScheduledEpicRun(run.id)).toEqual(history);
    expect(await api.storage.getScheduledEpicRun(pending.id)).toEqual(pending);
    const staleEdit = await api.app.inject({
      method: 'PUT',
      url: `/api/scheduled-epics/${schedule.id}`,
      payload: { name: 'Stale edit', configVersion: schedule.configVersion },
    });
    expect(staleEdit.statusCode).toBe(409);

    const scheduler = api.app.get(ScheduledEpicRunnerService);
    await scheduler['scanProject'](project.id);
    await scheduler['scanProject'](project.id);

    const runs = await api.storage.listScheduledEpicRuns(schedule.id);
    const executed = runs.items.filter(({ status }) => status === 'completed');
    expect(executed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 'scheduler', plannedFor: due }),
        expect.objectContaining({ source: 'manual', id: pending.id }),
      ]),
    );
    expect(runs.total).toBe(3);
    expect(executed).toHaveLength(2);
    for (const { createdEpicId } of executed) {
      expect(await api.storage.getEpic(createdEpicId!)).toMatchObject({
        title: 'Latest build',
        parentId: epic.id,
        agentId: reviewer.id,
        statusId: open.id,
      });
    }
  });

  it('preserves a manual run accepted during planning, even on a disabled schedule', async () => {
    const { project, schedule } = await seed();
    const scheduler = api.app.get(ScheduledEpicRunnerService);
    const transact = api.storage.runInSyncTransaction.bind(api.storage);
    let pending: ScheduledEpicRun | undefined;
    jest.spyOn(api.storage, 'runInSyncTransaction').mockImplementationOnce(async (apply) => {
      pending = await requestManualRun(schedule.id);
      return transact(apply);
    });

    expect((await importTemplate(project.id, template('2.0.0'))).json()).toMatchObject({
      success: true,
    });
    await scheduler['scanProject'](project.id);

    expect(await api.storage.getScheduledEpicRun(pending!.id)).toMatchObject({
      status: 'completed',
      source: 'manual',
    });
  });

  it('uses the next future slot when a disabled schedule is enabled by the template', async () => {
    const { project, schedule, run } = await seed();
    const staleSlot = new Date(Date.now() - 3_000).toISOString();
    await api.storage.updateScheduledEpicRuntimeState(schedule.id, { nextRunAt: staleSlot });
    const incoming = template('2.0.0');
    incoming.scheduledEpics[0].enabled = true;

    expect((await importTemplate(project.id, incoming)).json()).toMatchObject({ success: true });

    const updated = await api.storage.getScheduledEpic(schedule.id);
    expect(updated.enabled).toBe(true);
    expect(updated.nextRunAt).toBe(
      getNextRunAt(updated.cronExpression, updated.timezone)?.toISOString(),
    );
    expect(Date.parse(updated.nextRunAt!)).toBeGreaterThan(Date.now());
    await api.app.get(ScheduledEpicRunnerService)['scanProject'](project.id);
    expect((await api.storage.listScheduledEpicRuns(schedule.id)).items).toEqual([
      expect.objectContaining({ id: run.id }),
    ]);
  });

  it('uses the new template for a claimed run and rejects the scan cursor from the old cron', async () => {
    const minutely = template();
    Object.assign(minutely.scheduledEpics[0], { enabled: true, cronExpression: '* * * * *' });
    const { project, schedule, run, worker } = await seed(minutely);
    await api.storage.updateScheduledEpicRun(run.id, { status: 'skipped' });
    const due = new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString();
    await api.storage.updateScheduledEpicRuntimeState(schedule.id, { nextRunAt: due });
    const incoming = template('2.0.0');
    incoming.statuses.push({ label: 'Scheduled', color: '#555555', position: 2 });
    Object.assign(incoming.scheduledEpics[0], {
      cronExpression: '0 0 1 * *',
      enabled: true,
      templateStatusLabel: 'Scheduled',
      templateAgentName: 'Reviewer',
    });
    const claimRun = api.storage.claimScheduledEpicRun.bind(api.storage);
    let claimedRunId: string | undefined;
    let monthlyCursor: string | null | undefined;
    jest.spyOn(api.storage, 'claimScheduledEpicRun').mockImplementationOnce(async (runId) => {
      const claim = await claimRun(runId);
      expect(claim.claimed).toBe(true);
      claimedRunId = runId;
      expect((await importTemplate(project.id, incoming)).json()).toMatchObject({ success: true });
      monthlyCursor = (await api.storage.getScheduledEpic(schedule.id)).nextRunAt;
      return claim;
    });

    await api.app.get(ScheduledEpicRunnerService)['scanProject'](project.id);

    const current = await api.storage.getScheduledEpic(schedule.id);
    expect(monthlyCursor).toBe(getNextRunAt('0 0 1 * *', 'UTC')?.toISOString());
    expect(current.nextRunAt).toBe(monthlyCursor);
    expect(current.nextRunAt).not.toBe(due);
    const executed = await api.storage.getScheduledEpicRun(claimedRunId!);
    expect(executed.status).toBe('completed');
    const reviewer = await api.storage.getAgentByName(project.id, 'Reviewer', 'main');
    const scheduled = (await api.storage.listStatuses(project.id)).items.find(
      ({ label }) => label === 'Scheduled',
    );
    expect(reviewer.id).not.toBe(worker.id);
    expect(await api.storage.getEpic(executed.createdEpicId!)).toMatchObject({
      agentId: reviewer.id,
      statusId: scheduled!.id,
    });
  });

  it('retries a claimed run with the current template when a replace commits before the epic insert', async () => {
    const { project, schedule, worker, open } = await seed();
    const manual = await requestManualRun(schedule.id);
    const incoming = template('2.0.0');
    incoming.statuses.push({ label: 'Scheduled', color: '#555555', position: 2 });
    Object.assign(incoming.scheduledEpics[0], {
      templateStatusLabel: 'Scheduled',
      templateAgentName: 'Reviewer',
      titleTemplate: 'Replaced build',
    });
    const statusLookup = jest.spyOn(api.storage, 'getStatus');
    const getAgent = api.storage.getAgent.bind(api.storage);
    let reportLookup!: (id: string) => void;
    const lookedUpAgent = new Promise<string>((resolve) => {
      reportLookup = resolve;
    });
    let resumeLookup!: () => void;
    const resume = new Promise<void>((resolve) => {
      resumeLookup = resolve;
    });
    // Pause name resolution after a real read so both writers still go through SQLite.
    jest.spyOn(api.storage, 'getAgent').mockImplementationOnce(async (id) => {
      const oldAgent = await getAgent(id);
      reportLookup(id);
      await resume;
      return oldAgent;
    });

    const execution = api.app.get(ScheduledEpicRunnerService).executeRun(manual);
    try {
      expect(await Promise.race([lookedUpAgent, execution])).toBe(worker.id);
      expect(statusLookup).toHaveBeenCalledWith(open.id);
      expect(await api.storage.getScheduledEpicRun(manual.id)).toMatchObject({ status: 'running' });
      expect((await importTemplate(project.id, incoming)).json()).toMatchObject({ success: true });
      await expect(getAgent(worker.id)).rejects.toMatchObject({ code: 'not_found' });
    } finally {
      resumeLookup();
      await execution;
    }

    const updated = await api.storage.getScheduledEpic(schedule.id);
    expect(updated).toMatchObject({ enabled: false, lastRunStatus: 'completed' });
    const reviewer = await api.storage.getAgentByName(project.id, 'Reviewer', 'main');
    const scheduled = (await api.storage.listStatuses(project.id)).items.find(
      ({ label }) => label === 'Scheduled',
    );
    const executed = await api.storage.getScheduledEpicRun(manual.id);
    expect(executed.status).toBe('completed');
    expect(await api.storage.getEpic(executed.createdEpicId!)).toMatchObject({
      title: 'Replaced build',
      agentId: reviewer.id,
      statusId: scheduled!.id,
    });
    expect((await api.storage.listEpics(project.id)).total).toBe(2);
  });

  it.each(['a cursor advance', 'a successful run'])(
    'accepts %s between the planning and apply reads',
    async (operation) => {
      const initial = template();
      initial.scheduledEpics[0].enabled = true;
      const { project, schedule, run } = await seed(initial);
      const transact = api.storage.runInSyncTransaction.bind(api.storage);
      const advancedCursor = new Date(Date.parse(schedule.nextRunAt!) + 86_400_000).toISOString();
      jest.spyOn(api.storage, 'runInSyncTransaction').mockImplementationOnce(async (apply) => {
        if (operation === 'a cursor advance') {
          expect(
            await api.storage.advanceScheduledEpicCursor(schedule.id, schedule, advancedCursor),
          ).toBe(true);
        } else {
          await api.app.get(ScheduledEpicRunnerService).executeRun(run);
          const completed = await api.storage.getScheduledEpicRun(run.id);
          expect(completed.status).toBe('completed');
          expect(await api.storage.getEpic(completed.createdEpicId!)).toMatchObject({
            title: schedule.titleTemplate,
          });
        }
        return transact(apply);
      });

      const response = await importTemplate(project.id, {
        ...initial,
        _manifest: template('2.0.0')._manifest,
      });

      expect(response.statusCode).toBe(201);
      expect(response.json()).toMatchObject({ success: true });
      const updated = await api.storage.getScheduledEpic(schedule.id);
      if (operation === 'a cursor advance') {
        expect(updated.nextRunAt).toBe(advancedCursor);
      } else {
        expect(updated.lastRunStatus).toBe('completed');
        const completed = await api.storage.getScheduledEpicRun(run.id);
        expect(await api.storage.getEpic(completed.createdEpicId!)).toMatchObject({
          title: schedule.titleTemplate,
        });
      }
    },
  );

  // Both HTTP routes must carry the reviewed IDs into the transaction that can cascade history.
  it.each(['import', 'upgrade-template'] as const)(
    'refuses a newly destructive %s confirmation and accepts an unguarded request',
    async (route) => {
      const { project, schedule } = await seed();
      const manualRun = await requestManualRun(schedule.id);
      await api.app.get(ScheduledEpicRunnerService).executeRun(manualRun);
      const history = await api.storage.getScheduledEpicRun(manualRun.id);
      expect(history.status).toBe('completed');

      const incoming = template('2.0.0');
      const response = await previewImport(project.id, incoming);
      const review = response.json<{ deletedSchedules: Array<{ id: string }> }>();
      expect(review).toMatchObject({ readiness: { ready: true }, deletedSchedules: [] });
      await renameSchedule(schedule, 'Renamed during review');

      const { slug, version } = incoming._manifest;
      if (route === 'upgrade-template') {
        await api.app.get(TemplateCacheService).saveTemplate(slug, version, incoming, {
          cachedAt: new Date().toISOString(),
          checksum: 'checksum',
          size: JSON.stringify(incoming).length,
        });
      }
      const url = `/api/projects/${project.id}/${route}`;
      const payload = route === 'import' ? incoming : { targetVersion: version };
      const before = readRows();
      const refusal = await api.app.inject({
        method: 'POST',
        url,
        payload: {
          ...payload,
          expectedDeletedScheduleIds: review.deletedSchedules.map(({ id }) => id),
        },
      });

      expect(refusal.statusCode).toBe(409);
      expect(refusal.json()).toMatchObject({
        success: false,
        mutationStarted: false,
        code: 'schedule_deletions_changed',
      });
      expect(readRows()).toEqual(before);
      expect(await api.storage.getScheduledEpicRun(manualRun.id)).toEqual(history);
      expect(api.app.get(ProjectTemplateUpgradeService).getProjectBackups(project.id)).toEqual([]);

      const direct = await api.app.inject({ method: 'POST', url, payload });
      expect(direct.statusCode).toBe(route === 'import' ? 201 : 200);
      expect(direct.json()).toMatchObject({ success: true });
      expect((await api.storage.listScheduledEpicRuns(schedule.id)).items).toEqual([]);
    },
  );

  it('allows a confirmation when the actual schedule deletions are fewer than reviewed', async () => {
    const { project, schedule } = await seed();
    const renamed = await renameSchedule(schedule, 'Review for removal');
    const incoming = template('2.0.0');
    const response = await previewImport(project.id, incoming);
    const { deletedSchedules } = response.json<{ deletedSchedules: Array<{ id: string }> }>();
    expect(deletedSchedules).toEqual([expect.objectContaining({ id: schedule.id })]);

    await renameSchedule(renamed, schedule.name);
    const result = await importTemplate(project.id, {
      ...incoming,
      expectedDeletedScheduleIds: deletedSchedules.map(({ id }) => id),
    });

    expect(result.statusCode).toBe(201);
    expect(result.json()).toMatchObject({
      success: true,
      counts: { deleted: { scheduledEpics: 0 } },
    });
    expect(await api.storage.getScheduledEpic(schedule.id)).toMatchObject({ name: schedule.name });
  });

  it('keeps schedule history through a committed upgrade and manual restore of its backup', async () => {
    const { project, schedule, run } = await seed();
    await api.app.get(ScheduledEpicRunnerService).executeRun(await requestManualRun(schedule.id));
    const history = await api.storage.listScheduledEpicRuns(schedule.id);
    const before = await api.storage.getScheduledEpic(schedule.id);
    expect(history.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: 'completed', source: 'manual' }),
        run,
      ]),
    );
    const incoming = template('2.0.0');
    incoming.scheduledEpics[0].titleTemplate = 'New title';
    const { slug, version } = incoming._manifest;
    await api.app.get(TemplateCacheService).saveTemplate(slug, version, incoming, {
      cachedAt: new Date().toISOString(),
      checksum: 'checksum',
      size: JSON.stringify(incoming).length,
    });
    const projects = api.app.get(ProjectsService);
    const replace = projects.importProject.bind(projects);
    jest
      .spyOn(projects, 'importProject')
      .mockImplementationOnce(async (request) => {
        await replace(request);
        throw new Error('Failure after the upgrade commit');
      })
      .mockRejectedValueOnce(new Error('Automatic recovery unavailable'));

    const upgrade = await api.app.inject({
      method: 'POST',
      url: `/api/projects/${project.id}/upgrade-template`,
      payload: { targetVersion: version },
    });
    expect(upgrade.statusCode).toBe(200);
    const recovery = upgrade.json<{ backupId: string }>();
    expect(recovery).toMatchObject({ restored: false, backupId: expect.any(String) });
    expect(await api.storage.getScheduledEpic(schedule.id)).toMatchObject({
      titleTemplate: 'New title',
    });
    expect(await api.storage.listScheduledEpicRuns(schedule.id)).toEqual(history);

    const restore = await api.app.inject({
      method: 'POST',
      url: `/api/projects/${project.id}/restore-backup`,
      payload: { backupId: recovery.backupId },
    });

    expect(restore.statusCode).toBe(200);
    expect(restore.json()).toMatchObject({ success: true });
    expect(await api.storage.listScheduledEpicRuns(schedule.id)).toEqual(history);
    expect(await api.storage.getScheduledEpic(schedule.id)).toMatchObject({
      titleTemplate: before.titleTemplate,
      lastRunAt: before.lastRunAt,
      lastRunStatus: before.lastRunStatus,
      configVersion: before.configVersion + 2,
    });
  });

  it.each([
    { incoming: ['Second'], deleted: ['First'], retained: ['Second'] },
    { incoming: ['New first', 'New second'], deleted: ['First', 'Second'], retained: [] },
    { incoming: ['Renamed'], deleted: ['First', 'Second'], retained: [] },
    { incoming: ['Second', 'Second'], deleted: ['First', 'Second'], retained: [] },
  ])(
    'lists deleted schedule histories when replacing Daily with $incoming',
    async ({ incoming, deleted, retained }) => {
      const initial = template();
      const base = { ...initial.scheduledEpics[0], name: 'Daily' };
      initial.scheduledEpics = ['First', 'Second'].map((titleTemplate) => ({
        ...base,
        titleTemplate,
      }));
      const { project, run } = await seed(initial);
      api.sqlite
        .prepare('UPDATE scheduled_epics SET created_at = ? WHERE project_id = ?')
        .run('2026-01-01T00:00:00.000Z', project.id);
      const [first, second] = (await api.storage.listScheduledEpics(project.id)).items;
      expect([first.titleTemplate, second.titleTemplate]).toEqual(['First', 'Second']);
      const { run: secondRun } = await api.storage.createScheduledEpicRun({
        scheduleId: second.id,
        plannedFor: run.plannedFor,
        source: 'scheduler',
        status: 'completed',
      });
      const payload = {
        ...template('2.0.0'),
        scheduledEpics: incoming.map((titleTemplate) => ({
          ...base,
          name: titleTemplate === 'Renamed' ? 'Renamed' : ' daily ',
          titleTemplate,
        })),
      };
      const removed = [first, second].filter(({ titleTemplate }) =>
        deleted.includes(titleTemplate),
      );
      const preview = await api.app.inject({
        method: 'POST',
        url: `/api/projects/${project.id}/import?dryRun=true`,
        payload,
      });
      expect(preview.json()).toMatchObject({
        counts: { toDelete: { scheduledEpics: removed.length } },
        deletedSchedules: removed.map(({ id, name, titleTemplate }) => ({
          id,
          name,
          titleTemplate,
        })),
      });

      const response = await importTemplate(project.id, payload);

      expect(response.json()).toMatchObject({
        success: true,
        counts: { deleted: { scheduledEpics: removed.length } },
      });
      const after = (await api.storage.listScheduledEpics(project.id)).items;
      expect(after.map(({ titleTemplate }) => titleTemplate)).toEqual(incoming);
      expect(
        after
          .filter(({ id }) => id === first.id || id === second.id)
          .map(({ titleTemplate }) => titleTemplate),
      ).toEqual(retained);
      expect(readRows().scheduled_epic_runs).toEqual(
        retained.length
          ? [expect.objectContaining({ id: secondRun.id, schedule_id: second.id })]
          : [],
      );
    },
  );

  it('uses the parent title produced by export to distinguish otherwise identical schedules', async () => {
    const initial = template();
    initial.scheduledEpics.push({ ...initial.scheduledEpics[0] });
    const { project, schedule } = await seed(initial);
    const [, second] = (await api.storage.listScheduledEpics(project.id)).items;
    const parentProject = await api.storage.createProject({
      name: 'Parent project',
      description: null,
      rootPath: join(api.rootDir, 'parent'),
      isTemplate: false,
    });
    const [parentStatus] = (await api.storage.listStatuses(parentProject.id)).items;
    const parent = await api.storage.createEpic({
      projectId: parentProject.id,
      title: 'Linked parent',
      description: null,
      statusId: parentStatus.id,
      tags: [],
      data: null,
    });
    await api.storage.updateScheduledEpic(
      second.id,
      { templateParentEpicId: parent.id },
      second.configVersion,
    );

    const exported = await api.app.inject({
      method: 'GET',
      url: `/api/projects/${project.id}/export`,
    });
    expect(exported.statusCode).toBe(200);
    const definition = exported.json<ReturnType<typeof template>>().scheduledEpics[1];
    expect(definition).toMatchObject({ templateParentEpicTitle: parent.title });
    const payload = { ...template('2.0.0'), scheduledEpics: [definition] };
    const preview = await api.app.inject({
      method: 'POST',
      url: `/api/projects/${project.id}/import?dryRun=true`,
      payload,
    });
    expect(preview.json()).toMatchObject({
      deletedSchedules: [{ id: schedule.id }],
    });

    expect((await importTemplate(project.id, payload)).json()).toMatchObject({ success: true });
    expect((await api.storage.listScheduledEpics(project.id)).items).toEqual([
      expect.objectContaining({ id: second.id }),
    ]);
  });

  it('applies when a pending schedule run is claimed after planning', async () => {
    const { project, schedule, run } = await seed();
    await api.storage.createScheduledEpicRun({
      scheduleId: schedule.id,
      plannedFor: '2026-01-02T00:00:00.000Z',
      source: 'scheduler',
      status: 'pending',
    });
    const transact = api.storage.runInSyncTransaction.bind(api.storage);
    jest.spyOn(api.storage, 'runInSyncTransaction').mockImplementationOnce(async (apply) => {
      const claim = await api.storage.claimScheduledEpicRun(run.id);
      expect(claim).toMatchObject({ claimed: true, run: { id: run.id, status: 'running' } });
      return transact(apply);
    });

    const response = await importTemplate(project.id, template('2.0.0'));

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ success: true });
  });

  it('applies when the same Vault access selection is saved after planning', async () => {
    const { project } = await seed();
    const previousRows = readRows().vault_family_access;
    const transact = api.storage.runInSyncTransaction.bind(api.storage);
    jest.spyOn(api.storage, 'runInSyncTransaction').mockImplementationOnce(async (apply) => {
      await saveVaultAccess(project.id, { mode: 'families', familySlugs: ['builder'] });
      expect(readRows().vault_family_access).not.toEqual(previousRows);
      return transact(apply);
    });

    const response = await importTemplate(project.id, template('2.0.0'));

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ success: true });
  });

  it.each(['import', 'upgrade-template'] as const)(
    'refuses a stale status mapping from the dry-run during %s',
    async (route) => {
      const { project, open, watcher } = await seed();
      const payload = template('2.0.0');
      payload.scheduledEpics[0].templateStatusLabel = 'Done';
      await api.storage.updateStatus(open.id, { label: 'Legacy' });
      const dryRunUrl = `/api/projects/${project.id}/import?dryRun=true`;
      const preview = await api.app.inject({ method: 'POST', url: dryRunUrl, payload });
      expect(preview.json()).toMatchObject({
        unmatchedStatuses: [{ id: open.id, label: 'Legacy', epicCount: 1 }],
      });

      if (route === 'upgrade-template') {
        const { slug, version } = payload._manifest;
        await api.app.get(TemplateCacheService).saveTemplate(slug, version, payload, {
          cachedAt: '2026-01-01T00:00:00.000Z',
          checksum: 'checksum',
          size: JSON.stringify(payload).length,
        });
      }
      await api.storage.updateStatus(open.id, { label: ' OpEn ' });
      const before = readRows();
      const transact = jest.spyOn(api.storage, 'runInSyncTransaction');
      const response = await api.app.inject({
        method: 'POST',
        url: `/api/projects/${project.id}/${route}`,
        payload: {
          ...(route === 'import' ? payload : { targetVersion: '2.0.0' }),
          statusMappings: { [open.id]: 'Done' },
        },
      });

      expect(response.statusCode).toBe(route === 'import' ? 201 : 200);
      const result = response.json<{ error?: string }>();
      expect(result).toMatchObject({
        success: false,
        mutationStarted: false,
        code: 'status_mapping_stale',
        error: expect.stringContaining(dryRunUrl),
      });
      expect(result.error).toContain(`"${open.id}" to "Done"`);
      expect(result.error).toContain('source must be an unmatched status');
      expect(readRows()).toEqual(before);
      expect(transact).not.toHaveBeenCalled();
      expect(runner().isWatcherRunning(watcher.id)).toBe(true);
      expect(api.app.get(ProjectTemplateUpgradeService).getProjectBackups(project.id)).toEqual([]);
    },
  );

  it('refuses a source status from another project before remapping its epics', async () => {
    const { project } = await seed();
    const foreign = await api.storage.createProject({
      name: 'Other project',
      rootPath: join(api.rootDir, 'other'),
      description: null,
      isTemplate: false,
    });
    const status = await api.storage.createStatus({
      projectId: foreign.id,
      label: 'Foreign status',
      color: '#222222',
      position: 100,
    });
    const epic = await api.storage.createEpic({
      projectId: foreign.id,
      title: 'Foreign epic',
      description: null,
      statusId: status.id,
      agentId: null,
      tags: [],
      data: null,
    });
    const before = readRows();

    const response = await importTemplate(project.id, {
      ...template('2.0.0'),
      statusMappings: { [status.id]: 'Done' },
    });

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      success: false,
      mutationStarted: false,
      code: 'status_mapping_stale',
      error: expect.stringContaining(`"${status.id}" to "Done"`),
    });
    expect(readRows()).toEqual(before);
    expect(await api.storage.getEpic(epic.id)).toMatchObject({ statusId: status.id });
  });

  it.each(['Unknown', 'Kept'])(
    'refuses the %s destination when it is absent from the incoming template',
    async (destination) => {
      const { project, open } = await seed();
      await api.storage.updateStatus(open.id, { label: 'Legacy' });
      await api.storage.createStatus({
        projectId: project.id,
        label: 'Kept',
        color: '#222222',
        position: 100,
      });
      const before = readRows();

      const response = await importTemplate(project.id, {
        ...template('2.0.0'),
        statusMappings: { [open.id]: destination },
      });

      expect(response.statusCode).toBe(201);
      const result = response.json<{ error?: string }>();
      expect(result).toMatchObject({
        success: false,
        mutationStarted: false,
        code: 'status_mapping_stale',
        error: expect.stringContaining(`"${open.id}" to "${destination}"`),
      });
      expect(result.error).toContain('destination must match an incoming template status');
      expect(readRows()).toEqual(before);
    },
  );

  it('remaps a retained assignment after its status mapping updates the epic version', async () => {
    const { project, worker, open, epic } = await seed();
    const incoming = template('2.0.0');
    incoming.statuses = incoming.statuses.filter(({ label }) => label === 'Done');
    incoming.scheduledEpics[0].templateStatusLabel = 'Done';
    const response = await importTemplate(project.id, {
      ...incoming,
      preserveTeamSetup: {},
      statusMappings: { [open.id]: ' dOnE ' },
    });

    expect(response.json()).toMatchObject({
      success: true,
      counts: { epics: { agentRemapped: 1, agentCleared: 0 } },
    });
    const newWorker = await api.storage.getAgentByName(project.id, 'Worker', 'main');
    const statuses = (await api.storage.listStatuses(project.id)).items;
    expect(statuses.some(({ id }) => id === open.id)).toBe(false);
    const [done] = statuses;
    expect(newWorker.id).not.toBe(worker.id);
    const remapped = await api.storage.getEpic(epic.id);
    expect(remapped).toMatchObject({ agentId: newWorker.id, statusId: done.id });
    expect(remapped.version).toBeGreaterThan(epic.version);
  });

  it('keeps the exact-case row across two imports when a local status differs only in case', async () => {
    const { project, open, epic } = await seed();
    const done = (await api.storage.listStatuses(project.id)).items.find(
      ({ label }) => label === 'Done',
    )!;
    const lowercase = await api.storage.createStatus({
      projectId: project.id,
      label: 'done',
      color: '#444444',
      position: 50,
    });
    const incoming = template('2.0.0');
    const id = randomUUID();
    const statuses = incoming.statuses
      .filter(({ label }) => label === 'Done')
      .map((status) => ({ ...status, id }));
    incoming.scheduledEpics[0].templateStatusLabel = 'Done';

    const first = await importTemplate(project.id, {
      ...incoming,
      statuses,
      statusMappings: { [open.id]: 'Done' },
    });
    const second = await importTemplate(project.id, { ...incoming, statuses });

    for (const response of [first, second]) {
      expect(response.json()).toMatchObject({
        success: true,
        mappings: { statusIdMap: { [id]: done.id } },
      });
    }
    expect(await api.storage.getStatus(lowercase.id)).toMatchObject({ label: 'done' });
    expect(await api.storage.getEpic(epic.id)).toMatchObject({ statusId: done.id });
    const [schedule] = (await api.storage.listScheduledEpics(project.id)).items;
    expect(schedule.templateStatusId).toBe(done.id);
    expect(api.app.get(SettingsService).getAutoCleanStatusIds(project.id)).toEqual([done.id]);
  });

  it('resolves a mapping, a schedule and auto-clean to the exact incoming label', async () => {
    const { project, open, epic } = await seed();
    const incoming = template('2.0.0');
    incoming.statuses = [
      ...incoming.statuses.filter(({ label }) => label === 'Done'),
      { label: 'done', color: '#444444', position: 2 },
    ];
    incoming.scheduledEpics[0].templateStatusLabel = 'Done';

    const response = await importTemplate(project.id, {
      ...incoming,
      statusMappings: { [open.id]: 'Done' },
    });

    expect(response.json()).toMatchObject({ success: true });
    const [done] = (await api.storage.listStatuses(project.id)).items;
    expect(done).toMatchObject({ label: 'Done' });
    expect(await api.storage.getEpic(epic.id)).toMatchObject({ statusId: done.id });
    const [schedule] = (await api.storage.listScheduledEpics(project.id)).items;
    expect(schedule.templateStatusId).toBe(done.id);
    expect(api.app.get(SettingsService).getAutoCleanStatusIds(project.id)).toEqual([done.id]);
  });

  it('lists an unbound case variant in the dry-run and accepts it as a mapping source', async () => {
    const { project, epic } = await seed();
    const lowercase = await api.storage.createStatus({
      projectId: project.id,
      label: 'done',
      color: '#444444',
      position: 50,
    });
    await api.storage.updateEpic(epic.id, { statusId: lowercase.id }, epic.version);
    const incoming = template('2.0.0');
    incoming.scheduledEpics[0].templateStatusLabel = 'Done';

    const preview = await api.app.inject({
      method: 'POST',
      url: `/api/projects/${project.id}/import?dryRun=true`,
      payload: incoming,
    });

    expect(preview.json()).toMatchObject({
      unmatchedStatuses: [{ id: lowercase.id, label: 'done', epicCount: 1 }],
      counts: { toDelete: { statuses: 1 } },
    });
    const response = await importTemplate(project.id, {
      ...incoming,
      statusMappings: { [lowercase.id]: 'Done' },
    });

    expect(response.json()).toMatchObject({ success: true });
    const statuses = (await api.storage.listStatuses(project.id)).items;
    const done = statuses.find(({ label }) => label === 'Done')!;
    expect(statuses.some(({ id }) => id === lowercase.id)).toBe(false);
    expect(await api.storage.getEpic(epic.id)).toMatchObject({ statusId: done.id });
  });

  it('keeps the same rows at their template positions across imports with equal labels', async () => {
    const { project } = await seed();
    const incoming = template('2.0.0');
    incoming.statuses.push({ label: 'Done', color: '#444444', position: 2 });
    const readDoneRows = async () =>
      (await api.storage.listStatuses(project.id)).items
        .filter(({ label }) => label === 'Done')
        .map(({ id, position }) => ({ id, position }));

    expect((await importTemplate(project.id, incoming)).json()).toMatchObject({ success: true });
    const first = await readDoneRows();
    expect(first.map(({ position }) => position)).toEqual([1, 2]);

    expect((await importTemplate(project.id, incoming)).json()).toMatchObject({ success: true });
    expect(await readDoneRows()).toEqual(first);
  });

  it('omits a schedule status that the same import maps away', async () => {
    const { project, open } = await seed();
    const incoming = template('2.0.0');
    incoming.statuses = incoming.statuses.filter(({ label }) => label === 'Done');

    const response = await importTemplate(project.id, {
      ...incoming,
      statusMappings: { [open.id]: 'Done' },
    });

    expect(response.json()).toMatchObject({ success: true });
    const [schedule] = (await api.storage.listScheduledEpics(project.id)).items;
    expect(schedule.templateStatusId).toBeNull();
  });

  it.each(['readable', 'unreadable'])(
    'matches a spaced auto-clean label with a %s settings map',
    async (map) => {
      const { project } = await seed();
      const done = (await api.storage.listStatuses(project.id)).items.find(
        ({ label }) => label === 'Done',
      )!;
      const settings = api.app.get(SettingsService);
      await settings.setProjectSettings(project.id, { autoCleanStatusIds: [] });
      if (map === 'unreadable') writeRawSettingValue(api.sqlite, 'autoClean.statusIds', '[]');
      const before = readRows();
      const transact = jest.spyOn(api.storage, 'runInSyncTransaction');
      const incoming = template('2.0.0');
      incoming.statuses.find(({ label }) => label === 'Done')!.label = ' Done ';
      incoming.projectSettings.autoCleanStatusLabels = [' Done '];

      const response = await importTemplate(project.id, incoming);

      if (map === 'unreadable') {
        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({
          code: 'SETTINGS_UNREADABLE',
          details: { key: 'autoClean.statusIds' },
        });
        expect(transact).not.toHaveBeenCalled();
        expect(readRows()).toEqual(before);
      } else {
        expect(response.json()).toMatchObject({ success: true });
        expect(settings.getAutoCleanStatusIds(project.id)).toEqual([done.id]);
      }
    },
  );

  function statusIdsOf(response: { json(): unknown }, ids: string[]) {
    const { mappings } = response.json() as { mappings: { statusIdMap: Record<string, string> } };
    return ids.map((id) => mappings.statusIdMap[id]);
  }

  it('keeps each incoming status on its row after a label-key match on the next import', async () => {
    const { project } = await seed();
    const local = await api.storage.createStatus({
      projectId: project.id,
      label: 'qa',
      color: '#444444',
      position: 40,
    });
    const ids = [randomUUID(), randomUUID()];
    const incoming = template('2.0.0');
    const statuses = [
      ...incoming.statuses,
      { id: ids[0], label: 'QA', color: '#555555', position: 30 },
      { id: ids[1], label: 'QA', color: '#666666', position: 31 },
    ];

    const first = await importTemplate(project.id, { ...incoming, statuses });
    const second = await importTemplate(project.id, { ...incoming, statuses });

    expect(statusIdsOf(first, ids)[0]).toBe(local.id);
    expect(statusIdsOf(second, ids)).toEqual(statusIdsOf(first, ids));
    expect(await api.storage.getStatus(local.id)).toMatchObject({ label: 'QA' });
  });

  it('accepts incoming positions inside the old temporary range in a new order', async () => {
    const { project } = await seed();
    const existing = (await api.storage.listStatuses(project.id)).items;
    const base = Math.max(...existing.map(({ position }) => position)) + 100000;
    const [first, second] = existing;
    const incoming = template('2.0.0');
    const statuses = [
      { label: second.label, color: second.color, position: base },
      { label: first.label, color: first.color, position: base + 1 },
    ];

    const response = await importTemplate(project.id, { ...incoming, statuses });

    expect(response.json()).toMatchObject({ success: true });
    expect(await api.storage.getStatus(second.id)).toMatchObject({ position: base });
    expect(await api.storage.getStatus(first.id)).toMatchObject({ position: base + 1 });
  });

  it('keeps the bound row of two equal local labels when the template position is high', async () => {
    const { project } = await seed();
    const lower = await api.storage.createStatus({
      projectId: project.id,
      label: 'QA',
      color: '#444444',
      position: 40,
    });
    await api.storage.createStatus({
      projectId: project.id,
      label: 'QA',
      color: '#555555',
      position: 41,
    });
    const id = randomUUID();
    const incoming = template('2.0.0');
    const statuses = [
      ...incoming.statuses,
      { id, label: 'QA', color: '#666666', position: 200054 },
    ];

    const first = await importTemplate(project.id, { ...incoming, statuses });
    const second = await importTemplate(project.id, { ...incoming, statuses });

    expect(statusIdsOf(first, [id])).toEqual([lower.id]);
    expect(statusIdsOf(second, [id])).toEqual([lower.id]);
  });

  it.each([
    {
      name: 'an explicit selection that names only the mapped-away status',
      labels: ['Open'],
      kept: [],
    },
    { name: 'an explicit empty selection', labels: [] as string[], kept: [] },
    { name: 'an omitted selection', labels: undefined, kept: ['Done'] },
  ])('removes a mapped-away status from auto-clean with $name', async ({ labels, kept }) => {
    const { project, open } = await seed();
    const settings = api.app.get(SettingsService);
    const done = (await api.storage.listStatuses(project.id)).items.find(
      ({ label }) => label === 'Done',
    )!;
    await settings.setProjectSettings(project.id, { autoCleanStatusIds: [open.id, done.id] });
    const incoming = template('2.0.0');
    incoming.statuses = incoming.statuses.filter(({ label }) => label === 'Done');
    incoming.scheduledEpics[0].templateStatusLabel = 'Done';
    const { autoCleanStatusLabels: _omitted, ...projectSettings } = incoming.projectSettings;
    void _omitted;

    const response = await importTemplate(project.id, {
      ...incoming,
      projectSettings: labels
        ? { ...projectSettings, autoCleanStatusLabels: labels }
        : projectSettings,
      statusMappings: { [open.id]: 'Done' },
    });

    expect(response.json()).toMatchObject({ success: true });
    const ids = { Done: done.id };
    expect(settings.getAutoCleanStatusIds(project.id)).toEqual(
      kept.map((label) => ids[label as keyof typeof ids]),
    );
  });

  it.each([
    { name: 'an explicit empty selection', labels: [] as string[], mapped: false },
    { name: 'an omitted selection and a status mapping', labels: undefined, mapped: true },
  ])(
    'refuses before the transaction when auto-clean is unreadable with $name',
    async ({ labels, mapped }) => {
      const { project, open } = await seed();
      writeRawSettingValue(api.sqlite, 'autoClean.statusIds', '[]');
      const before = readRows();
      const transact = jest.spyOn(api.storage, 'runInSyncTransaction');
      const incoming = template('2.0.0');
      incoming.statuses = incoming.statuses.filter(({ label }) => label === 'Done');
      incoming.scheduledEpics[0].templateStatusLabel = 'Done';
      const { autoCleanStatusLabels: _omitted, ...projectSettings } = incoming.projectSettings;
      void _omitted;

      const response = await importTemplate(project.id, {
        ...incoming,
        projectSettings: labels
          ? { ...projectSettings, autoCleanStatusLabels: labels }
          : projectSettings,
        ...(mapped ? { statusMappings: { [open.id]: 'Done' } } : {}),
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        code: 'SETTINGS_UNREADABLE',
        details: { key: 'autoClean.statusIds' },
      });
      expect(transact).not.toHaveBeenCalled();
      expect(readRows()).toEqual(before);
    },
  );

  it('admits only one replacement when both requests plan against the same rows', async () => {
    const { project } = await seed();
    let planned = 0;
    let release!: () => void;
    const bothPlanned = new Promise<void>((resolve) => {
      release = resolve;
    });
    const transact = api.storage.runInSyncTransaction.bind(api.storage);
    jest.spyOn(api.storage, 'runInSyncTransaction').mockImplementation(async (apply) => {
      planned++;
      if (planned === 2) release();
      await bothPlanned;
      return transact(apply);
    });

    const responses = await Promise.all([
      importTemplate(project.id, template('2.0.0')),
      importTemplate(project.id, template('3.0.0')),
    ]);
    const results = responses.map((response) => response.json<{ success: boolean }>());
    const winningRequest = results.findIndex(({ success }) => success);

    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ success: true }),
        expect.objectContaining({
          success: false,
          mutationStarted: false,
          code: 'target_changed',
        }),
      ]),
    );
    expect(api.app.get(SettingsService).getProjectTemplateMetadata(project.id)).toMatchObject({
      installedVersion: ['2.0.0', '3.0.0'][winningRequest],
    });
  });

  it('runs watcher and agent effects after commit and reports a provider model write failure', async () => {
    const { project, watcher } = await seed();
    const events = api.app.get(EventsService);
    const publish = events.publish.bind(events);
    const observations: Array<{
      inTransaction: boolean;
      payload: unknown;
      watcherRunning: boolean;
    }> = [];
    jest.spyOn(events, 'publish').mockImplementation((name, payload, options) => {
      if (name === 'agent.updated') {
        const currentWatcher = api.storage.listWatchersSync(project.id)[0];
        observations.push({
          inTransaction: api.sqlite.inTransaction,
          payload,
          watcherRunning: runner().isWatcherRunning(currentWatcher.id),
        });
      }
      return publish(name, payload, options);
    });
    const beforeModels = readRows().provider_models;
    api.sqlite.exec(`
      CREATE TRIGGER fail_catalog_model BEFORE INSERT ON provider_models
      WHEN NEW.name = 'failing-model'
      BEGIN SELECT RAISE(ABORT, 'Provider model write failed'); END;
    `);

    const response = await importTemplate(project.id, {
      ...template('2.0.0'),
      agentOverrides: [{ agentName: 'Worker', providerConfigName: 'Second' }],
      providerModels: [{ providerName: 'codex', models: ['catalog-model', 'failing-model'] }],
    });

    expect(response.json()).toMatchObject({
      success: true,
      warnings: [{ effect: 'providerModels', message: expect.any(String) }],
    });
    expect(readRows().provider_models).toEqual(beforeModels);
    const [newWatcher] = await api.storage.listWatchers(project.id);
    const worker = await api.storage.getAgentByName(project.id, 'Worker', 'main');
    const reviewer = await api.storage.getAgentByName(project.id, 'Reviewer', 'main');
    expect(worker.providerConfigId).toBe(reviewer.providerConfigId);
    expect(runner().isWatcherRunning(watcher.id)).toBe(false);
    expect(runner().isWatcherRunning(newWatcher.id)).toBe(true);
    expect(observations).toEqual([
      {
        inTransaction: false,
        payload: { agentId: worker.id, projectId: project.id },
        watcherRunning: true,
      },
    ]);
  });

  it('preserves the Frozen HTTP error when the project freezes before admission', async () => {
    const { project, watcher } = await seed();
    const transact = api.storage.runInSyncTransaction.bind(api.storage);
    let frozenRows: ReturnType<typeof readRows> | undefined;
    jest.spyOn(api.storage, 'runInSyncTransaction').mockImplementationOnce(async (apply) => {
      await api.app.get(ProjectFreezeService).freeze(project.id);
      frozenRows = readRows();
      return transact(apply);
    });

    const response = await importTemplate(project.id, template('2.0.0'));

    expect(response.statusCode).toBe(423);
    expect(response.json()).toMatchObject({ code: 'PROJECT_FROZEN' });
    expect(readRows()).toEqual(frozenRows);
    expect(runner().isWatcherRunning(watcher.id)).toBe(true);
  });

  it('returns 500 and rolls back project settings when writing the active preset fails', async () => {
    const { project, watcher } = await seed();
    const before = readRows();
    api.sqlite.exec(`
      CREATE TRIGGER fail_active_preset BEFORE UPDATE ON settings
      WHEN NEW.key = 'projectActivePresets'
      BEGIN SELECT RAISE(ABORT, 'Active preset write failed'); END;
    `);

    const incoming = template('2.0.0');
    incoming.presets[0].name = 'Fresh';
    const response = await importTemplate(project.id, { ...incoming, presetName: 'Fresh' });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({ code: 'storage_error' });
    expect(readRows()).toEqual(before);
    expect(runner().isWatcherRunning(watcher.id)).toBe(true);

    api.sqlite.exec('DROP TRIGGER fail_active_preset');
    const retry = await importTemplate(project.id, { ...incoming, presetName: 'Fresh' });
    expect(retry.json()).toMatchObject({ success: true });
    expect(api.app.get(SettingsService).getProjectActivePreset(project.id)).toBe('Fresh');
  });

  // Only HTTP over real SQLite runs the real team writer inside the import rollback.
  it('rolls back a failed track rebind and re-points the track rows on retry', async () => {
    const { project, worker, reviewer } = await seed();
    const teams = api.app.get(TeamsService);
    const track = await api.storage.createTrack(createTrackInput(project.id, 'feature'));
    const trackWorker = await api.storage.createAgent({
      projectId: project.id,
      trackId: track.id,
      name: 'Worker',
      profileId: worker.profileId,
      providerConfigId: reviewer.providerConfigId,
      modelOverride: 'track-model',
    });
    const trackTeam = await teams.createTeam({
      projectId: project.id,
      trackId: track.id,
      name: 'Building',
      teamLeadAgentId: trackWorker.id,
      memberAgentIds: [trackWorker.id],
      profileIds: [worker.profileId],
      profileConfigSelections: [
        { profileId: worker.profileId, configIds: [worker.providerConfigId] },
      ],
    });
    const before = readRows();
    api.sqlite.exec(`
      CREATE TRIGGER fail_track_rebind BEFORE INSERT ON team_profile_configs
      WHEN NEW.team_id = '${trackTeam.id}'
      BEGIN SELECT RAISE(ABORT, 'Track rebind failed'); END;
    `);

    const failed = await importTemplate(project.id, template('2.0.0'));

    expect(failed.statusCode).toBe(500);
    expect(readRows()).toEqual(before);

    api.sqlite.exec('DROP TRIGGER fail_track_rebind');
    const retry = await importTemplate(project.id, template('2.0.0'));

    expect(retry.json()).toMatchObject({ success: true });
    const [builder, ...parked] = (await api.storage.listAgentProfiles({ projectId: project.id }))
      .items;
    expect(parked).toEqual([]);
    const configs = new Map(
      (await api.storage.listProfileProviderConfigsByProfile(builder.id)).map(({ name, id }) => [
        name,
        id,
      ]),
    );
    expect(await api.storage.getAgent(trackWorker.id)).toMatchObject({
      profileId: builder.id,
      providerConfigId: configs.get('Second'),
      modelOverride: 'track-model',
    });
    expect(await teams.getTeam(trackTeam.id)).toMatchObject({
      teamLeadAgentId: trackWorker.id,
      profileIds: [builder.id],
      profileConfigSelections: [{ profileId: builder.id, configIds: [configs.get('Default')] }],
    });
  });

  it('commits the replacement and preserves previous vault access if its savepoint fails', async () => {
    const { project } = await seed();
    const beforeVault = readRows().vault_family_access;
    api.sqlite.exec(`
      CREATE TRIGGER fail_vault_access BEFORE INSERT ON vault_family_access
      BEGIN SELECT RAISE(ABORT, 'Vault access write failed'); END;
    `);

    const response = await importTemplate(project.id, {
      ...template('2.0.0'),
      vaultAccess: { mode: 'all' },
    });

    expect(response.json()).toMatchObject({ success: true });
    expect(readRows().vault_family_access).toEqual(beforeVault);
    expect(api.app.get(SettingsService).getProjectTemplateMetadata(project.id)).toMatchObject({
      installedVersion: '2.0.0',
    });
  });

  // The HTTP route and real storage cover readiness, admission, and rollback together.
  it.each([
    {
      label: 'an invalid cron expression',
      configure: (incoming: ReturnType<typeof template>) => {
        incoming.scheduledEpics[0].cronExpression = 'not a cron';
        return incoming;
      },
      message: 'CronPattern: invalid configuration format',
    },
    {
      label: 'an invalid timezone',
      configure: (incoming: ReturnType<typeof template>) => {
        incoming.scheduledEpics[0].timezone = 'Invalid/Timezone';
        return incoming;
      },
      message: 'Invalid/Timezone',
    },
    {
      label: 'a blank model name',
      configure: (incoming: ReturnType<typeof template>) => ({
        ...incoming,
        providerModels: [{ providerName: 'codex', models: [' '] }],
      }),
      message: 'Provider model names must not be empty',
    },
    {
      label: 'a blank effort name',
      configure: (incoming: ReturnType<typeof template>) => ({
        ...incoming,
        providerEfforts: [{ providerName: 'codex', efforts: [' '] }],
      }),
      message: 'Provider effort names must not be empty',
    },
    {
      label: 'a team member absent from the replacement',
      configure: (incoming: ReturnType<typeof template>) => ({
        ...incoming,
        agents: incoming.agents.filter(({ name }) => name !== 'Reviewer'),
      }),
      message: 'references agent "Reviewer" which was not found in the project',
    },
    {
      label: 'an override with too few member slots',
      configure: (incoming: ReturnType<typeof template>) => {
        incoming.agents.push({ name: 'Tester', profileId, providerConfigName: 'Default' });
        incoming.teams[0].memberAgentNames.push('Tester');
        return { ...incoming, teamOverrides: [{ teamName: 'Building', maxMembers: 2 }] };
      },
      message: 'Initial team exceeds maxMembers',
    },
    {
      label: 'a team concurrency limit above its capacity',
      configure: (incoming: ReturnType<typeof template>) => {
        incoming.teams[0].maxMembers = 2;
        incoming.teams[0].maxConcurrentTasks = 3;
        return incoming;
      },
      message: 'maxConcurrentTasks cannot exceed maxMembers',
    },
  ])('reports $label before admitting the import', async ({ configure, message }) => {
    const { project, open, watcher } = await seed();
    await api.storage.updateStatus(open.id, { label: 'Legacy' });
    const before = readRows();
    const transact = jest.spyOn(api.storage, 'runInSyncTransaction');
    const incoming = configure(template('2.0.0'));

    const preview = await previewImport(project.id, incoming);
    const response = await importTemplate(project.id, incoming);

    expect(preview.statusCode).toBe(201);
    expect(response.statusCode).toBe(400);
    const failure = {
      success: false,
      mutationStarted: false,
      readiness: {
        ready: false,
        issues: [{ code: 'template_plan_failed', message: expect.stringContaining(message) }],
      },
    };
    expect(preview.json()).toMatchObject({
      ...failure,
      unmatchedStatuses: [{ id: open.id, label: 'Legacy', epicCount: 1 }],
      counts: { toDelete: { statuses: 1 } },
    });
    expect(response.json()).toMatchObject(failure);
    expect(transact).not.toHaveBeenCalled();
    expect(readRows()).toEqual(before);
    expect(runner().isWatcherRunning(watcher.id)).toBe(true);
  });

  it('reports an invalid schedule as a failure before mutation for internal callers', async () => {
    const { project } = await seed();
    const incoming = template('2.0.0');
    incoming.scheduledEpics[0].cronExpression = 'not a cron';

    const result = await api.app.get(ProjectsService).importProject({
      vaultAccess: 'apply',
      projectId: project.id,
      payload: incoming,
      reportPreMutationFailure: true,
    });

    expect(result).toMatchObject({
      success: false,
      mutationStarted: false,
      readiness: { ready: false, issues: [{ code: 'template_plan_failed' }] },
      error: expect.stringContaining(
        "Import failed: CronPattern: invalid configuration format ('not a cron')",
      ),
    });
  });

  it('accepts a team config reference that provider pruning removes', async () => {
    const { project } = await seed();
    const incoming = template('2.0.0');
    incoming.profiles[0].providerConfigs.push({
      name: 'Unavailable',
      providerName: 'uninstalled-provider',
      model: 'unused-model',
      position: 2,
    });
    incoming.teams[0].profileSelections[0].configNames = ['Unavailable'];

    const preview = await previewImport(project.id, incoming);
    expect(preview.json()).toMatchObject({ readiness: { ready: true, issues: [] } });
    const response = await importTemplate(project.id, incoming);
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ success: true });
    const teams = api.app.get(TeamsService);
    const { items } = await teams.listTeams(project.id, 'main');
    expect(await teams.getTeam(items[0].id)).toMatchObject({
      name: 'Building',
      profileIds: [],
      profileConfigSelections: [],
    });
  });
});
