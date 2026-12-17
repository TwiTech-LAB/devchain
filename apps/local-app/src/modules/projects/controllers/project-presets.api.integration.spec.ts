import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApiTestApp, type ApiTestApp } from '../../../common/test/api-test-app';
import { RegistryOrchestrationService } from '../../registry/services/registry-orchestration.service';
import {
  decodeProjectMap,
  writeRawSettingValue,
} from '../../settings/local/project-settings-slices';
import { SettingsService } from '../../settings/services/settings.service';
import { TeamsService } from '../../teams/services/teams.service';

// HTTP injection exercises request schemas and serialized project responses with real storage.
describe('Projects API', () => {
  let api: ApiTestApp;
  let projectId: string;
  let projectUrl: string;

  beforeAll(async () => {
    api = await createApiTestApp();
    const project = await api.storage.createProject({
      name: 'Preset Project',
      description: null,
      rootPath: api.rootDir,
      isTemplate: false,
    });
    projectId = project.id;
    projectUrl = `/api/projects/${projectId}`;
  });

  afterAll(async () => {
    await api?.close();
  });

  describe('project and agent totals', () => {
    let countedProjectId: string;

    beforeAll(async () => {
      const project = await api.storage.createProject({
        name: 'Project with multiple pages',
        description: null,
        rootPath: join(api.rootDir, 'multiple-pages'),
        isTemplate: false,
      });
      countedProjectId = project.id;
      const { items: statuses } = await api.storage.listStatuses(countedProjectId);
      const provider = await api.storage.createProvider({ name: 'stats-provider' });
      const profile = await api.storage.createAgentProfile({
        projectId: countedProjectId,
        name: 'Counted profile',
      });
      const config = await api.storage.createProfileProviderConfig({
        profileId: profile.id,
        providerId: provider.id,
        name: 'Default',
        options: null,
        env: null,
      });
      for (let index = 0; index < 137; index++) {
        await api.storage.createEpicForProject(countedProjectId, {
          title: `Epic ${index}`,
          statusId: statuses[0].id,
        });
      }
      for (let index = 0; index < 103; index++) {
        await api.storage.createAgent({
          projectId: countedProjectId,
          name: `Agent ${index}`,
          profileId: profile.id,
          providerConfigId: config.id,
        });
      }
    });

    it('serves project-wide counts above the default storage page size', async () => {
      const response = await api.app.inject(`/api/projects/${countedProjectId}/stats`);

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ epicsCount: 137, agentsCount: 103 });
    });

    it('reports the full agent total alongside the default page', async () => {
      const response = await api.app.inject(`/api/agents?projectId=${countedProjectId}`);

      expect(response.statusCode).toBe(200);
      const result = response.json<{ items: unknown[] }>();
      expect(result.items).toHaveLength(100);
      expect(result).toMatchObject({ total: 103, limit: 100, offset: 0 });
    });
  });

  const teamConfigs = [{ teamName: 'Builders', profileSelections: [] }];
  const editablePreset = {
    name: 'Editable',
    description: 'Original description',
    agentConfigs: [],
  };
  const presetAgentConfigs = [
    { agentName: 'Coder', providerConfigName: 'new-config' },
    { agentName: 'Reviewer', providerConfigName: 'review-config' },
  ];

  async function seedEditablePreset(name: string) {
    const project = await api.storage.createProject({
      name,
      description: null,
      rootPath: api.rootDir,
      isTemplate: false,
    });
    const settings = api.app.get(SettingsService);
    await settings.setProjectPresets(project.id, [editablePreset]);
    return { project, settings, url: `/api/projects/${project.id}/presets` };
  }

  it.each([
    { label: 'lists the stored preset with no marker', marker: null, expected: null },
    { label: 'keeps a matching active marker', marker: 'Editable', expected: 'Editable' },
    { label: 'repairs the casing of the active marker', marker: 'editable', expected: 'Editable' },
    { label: 'clears a readable orphan marker', marker: 'Missing', expected: null },
  ])('$label on GET', async ({ label, marker, expected }) => {
    const { project, settings, url } = await seedEditablePreset(label);
    await settings.setProjectActivePreset(project.id, marker);

    const response = await api.app.inject({ method: 'GET', url });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ presets: [editablePreset], activePreset: expected });
    expect(settings.getProjectActivePreset(project.id)).toBe(expected);
  });

  it('keeps a matching active marker on GET while the project is frozen', async () => {
    const { project, settings, url } = await seedEditablePreset('Frozen matching marker');
    await settings.setProjectActivePreset(project.id, 'Editable');
    await api.storage.setProjectFrozen(project.id, new Date().toISOString());

    const response = await api.app.inject({ method: 'GET', url });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ presets: [editablePreset], activePreset: 'Editable' });
  });

  it('returns the renamed preset and updated agent configs on PATCH', async () => {
    const { url } = await seedEditablePreset('Rename preset');
    const updates = { name: 'Renamed Preset', agentConfigs: presetAgentConfigs };

    const response = await api.app.inject({
      method: 'PATCH',
      url,
      payload: { presetName: 'editable', updates },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ...editablePreset, ...updates, origin: 'user' });
  });

  it.each(['Editable', 'editable'])(
    'deletes %s and confirms success on DELETE',
    async (presetName) => {
      const { project, settings, url } = await seedEditablePreset(`Delete ${presetName}`);

      const response = await api.app.inject({ method: 'DELETE', url, payload: { presetName } });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ deleted: true });
      expect(settings.getProjectPresets(project.id)).toEqual([]);
    },
  );

  it('returns an apply warning when a preset agent is missing', async () => {
    const { project, settings, url } = await seedEditablePreset('Apply missing agent');
    await settings.setProjectPresets(project.id, [
      {
        ...editablePreset,
        agentConfigs: [{ agentName: 'MissingAgent', providerConfigName: 'config' }],
      },
    ]);

    const response = await api.app.inject({
      method: 'POST',
      url: `${url}/apply`,
      payload: { presetName: editablePreset.name },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      applied: 0,
      teamsApplied: 0,
      warnings: ['Agent "MissingAgent" not found in project'],
      agents: [],
    });
  });

  it('keeps the active preset when the presets map is unreadable', async () => {
    const settings = api.app.get(SettingsService);
    await settings.setProjectPresets(projectId, [{ name: 'Active', agentConfigs: [] }]);
    await settings.setProjectActivePreset(projectId, 'Active');
    const readMap = api.sqlite.prepare("SELECT value FROM settings WHERE key = 'projectPresets'");
    const { value } = readMap.get() as { value: string };
    const writeMap = api.sqlite.prepare(
      "UPDATE settings SET value = ? WHERE key = 'projectPresets'",
    );
    writeMap.run('{');
    try {
      const response = await api.app.inject({ method: 'GET', url: `${projectUrl}/presets` });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ presets: [], activePreset: 'Active' });
      expect(settings.getProjectActivePreset(projectId)).toBe('Active');
    } finally {
      writeMap.run(value);
      await settings.setProjectActivePreset(projectId, null);
      await settings.clearProjectPresets(projectId);
    }
  });

  it('keeps the active preset when the stored presets of the project are not a list', async () => {
    const settings = api.app.get(SettingsService);
    await settings.setProjectPresets(projectId, [{ name: 'Active', agentConfigs: [] }]);
    await settings.setProjectActivePreset(projectId, 'Active');
    const readMap = api.sqlite.prepare("SELECT value FROM settings WHERE key = 'projectPresets'");
    const { value } = readMap.get() as { value: string };
    const writeMap = api.sqlite.prepare(
      "UPDATE settings SET value = ? WHERE key = 'projectPresets'",
    );
    writeMap.run(JSON.stringify({ [projectId]: { name: 'Active', agentConfigs: [] } }));
    try {
      const response = await api.app.inject({ method: 'GET', url: `${projectUrl}/presets` });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ presets: [], activePreset: 'Active' });
      expect(settings.getProjectActivePreset(projectId)).toBe('Active');
    } finally {
      writeMap.run(value);
      await settings.setProjectActivePreset(projectId, null);
      await settings.clearProjectPresets(projectId);
    }
  });

  it.each([
    { caseName: 'the active preset has an invalid description', name: '  aCTIVE  ' },
    { caseName: 'an unparsed preset has no readable name', name: 42 },
  ])('keeps the active marker when $caseName', async ({ caseName, name }) => {
    const project = await api.storage.createProject({
      name: caseName,
      description: null,
      rootPath: api.rootDir,
      isTemplate: false,
    });
    const settings = api.app.get(SettingsService);
    const parsed = { name: 'Other', agentConfigs: [] };
    const unparsed = { name, description: 42, agentConfigs: [] };
    const map = decodeProjectMap(api.sqlite, 'projectPresets');
    writeRawSettingValue(
      api.sqlite,
      'projectPresets',
      JSON.stringify({ ...map, [project.id]: [parsed, unparsed] }),
    );
    await settings.setProjectActivePreset(project.id, 'Active');

    const response = await api.app.inject({
      method: 'GET',
      url: `/api/projects/${project.id}/presets`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ presets: [parsed], activePreset: 'Active' });
    expect(settings.getProjectActivePreset(project.id)).toBe('Active');
  });

  it.each([
    { label: 'POST', method: 'POST', payload: { name: 'Unrelated', agentConfigs: [] } },
    {
      label: 'PATCH',
      method: 'PATCH',
      payload: { presetName: 'Current', updates: { description: 'Edited' } },
    },
    { label: 'DELETE', method: 'DELETE', payload: { presetName: 'Current' } },
  ] as const)(
    'refuses a preset $label when the stored presets of the project are not a list',
    async ({ label, method, payload }) => {
      const project = await api.storage.createProject({
        name: `Unlisted presets ${label}`,
        description: null,
        rootPath: api.rootDir,
        isTemplate: false,
      });
      // A detach replica can carry one preset as an object.
      const map = decodeProjectMap(api.sqlite, 'projectPresets');
      const stored = JSON.stringify({
        ...map,
        [project.id]: { name: 'Current', description: 'Kept', agentConfigs: [] },
      });
      writeRawSettingValue(api.sqlite, 'projectPresets', stored);

      const response = await api.app.inject({
        method,
        url: `/api/projects/${project.id}/presets`,
        payload,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'PRESETS_UNREADABLE' });
      expect(
        api.sqlite.prepare("SELECT value FROM settings WHERE key = 'projectPresets'").get(),
      ).toEqual({ value: stored });
    },
  );

  it.each([
    {
      label: 'duplicate POST',
      method: 'POST',
      payload: { name: 'TAKEN', agentConfigs: [] },
      statusCode: 409,
      error: 'Conflict',
      message: 'Preset with name "TAKEN" already exists (case-insensitive)',
    },
    {
      label: 'conflicting PATCH rename',
      method: 'PATCH',
      payload: { presetName: 'Editable', updates: { name: 'TAKEN' } },
      statusCode: 409,
      error: 'Conflict',
      message: 'Preset with name "TAKEN" already exists (case-insensitive)',
    },
    {
      label: 'missing PATCH target',
      method: 'PATCH',
      payload: { presetName: ' Missing ', updates: { name: 'Renamed' } },
      statusCode: 404,
      error: 'Not Found',
      message: 'Preset "Missing" not found',
    },
    {
      label: 'missing PATCH target named already exists',
      method: 'PATCH',
      payload: { presetName: 'already exists', updates: { name: 'Renamed' } },
      statusCode: 404,
      error: 'Not Found',
      message: 'Preset "already exists" not found',
    },
    {
      label: 'missing DELETE target',
      method: 'DELETE',
      payload: { presetName: ' Missing ' },
      statusCode: 404,
      error: 'Not Found',
      message: 'Preset "Missing" not found',
    },
  ] as const)('serializes the expected error for $label', async (testCase) => {
    const project = await api.storage.createProject({
      name: testCase.label,
      description: null,
      rootPath: api.rootDir,
      isTemplate: false,
    });
    await api.app.get(SettingsService).setProjectPresets(project.id, [
      { name: 'Editable', agentConfigs: [] },
      { name: 'Taken', agentConfigs: [] },
    ]);
    const url = `/api/projects/${project.id}/presets`;
    const { method, payload, statusCode, error, message } = testCase;
    const response = await api.app.inject({ method, url, payload });

    expect(response.statusCode).toBe(statusCode);
    expect(response.json()).toEqual({
      statusCode,
      code: 'http_exception',
      message,
      details: { statusCode, error, message },
      timestamp: expect.any(String),
      path: url,
    });
  });

  it('writes team entries while keeping preset ownership server-controlled', async () => {
    const url = `${projectUrl}/presets`;
    const preset = { name: 'My preset', agentConfigs: [], teamConfigs };
    const created = await api.app.inject({
      method: 'POST',
      url,
      payload: { ...preset, name: ' My preset ', origin: 'template' },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toEqual({ ...preset, origin: 'user' });

    const updated = await api.app.inject({
      method: 'PATCH',
      url,
      payload: { presetName: preset.name, updates: { teamConfigs: [] } },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toEqual({ ...preset, origin: 'user', teamConfigs: [] });

    const invalidUpdate = await api.app.inject({
      method: 'PATCH',
      url,
      payload: { presetName: preset.name, updates: { origin: 'user' } },
    });
    expect(invalidUpdate.statusCode).toBe(400);

    const duplicateTeams = [...teamConfigs, { teamName: ' BUILDERS ', profileSelections: [] }];
    const duplicateCreate = await api.app.inject({
      method: 'POST',
      url,
      payload: { ...preset, name: 'Duplicate teams', teamConfigs: duplicateTeams },
    });
    expect(duplicateCreate.statusCode).toBe(400);

    const duplicateUpdate = await api.app.inject({
      method: 'PATCH',
      url,
      payload: { presetName: preset.name, updates: { teamConfigs: duplicateTeams } },
    });
    expect(duplicateUpdate.statusCode).toBe(400);
  });

  it('includes team entries from export overrides and omits the ownership mark', async () => {
    const preset = { name: 'Export override', agentConfigs: [], teamConfigs };
    const response = await api.app.inject({
      method: 'POST',
      url: `${projectUrl}/export`,
      payload: { presets: [{ ...preset, origin: 'user' }] },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json().presets).toEqual([preset]);
  });

  it('returns the applied team count and clears the active marker after a team edit', async () => {
    const provider = await api.storage.createProvider({ name: 'claude' });
    const profile = await api.storage.createAgentProfile({ projectId, name: 'Coder' });
    const config = await api.storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId: provider.id,
      name: 'Fast',
      options: null,
      env: null,
    });
    const initial = await api.storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId: provider.id,
      name: 'Default',
      options: null,
      env: null,
    });
    const agent = await api.storage.createAgent({
      projectId,
      profileId: profile.id,
      providerConfigId: initial.id,
      name: 'Builder',
    });
    const teams = api.app.get(TeamsService);
    const team = await teams.createTeam({
      projectId,
      name: 'Builders',
      memberAgentIds: [agent.id],
      profileIds: [profile.id],
    });
    const url = `${projectUrl}/presets`;
    const preset = {
      name: 'Fast teams',
      agentConfigs: [{ agentName: 'Builder', providerConfigName: 'Fast' }],
      teamConfigs: [
        {
          teamName: 'Builders',
          profileSelections: [{ profileName: 'Coder', configNames: ['Fast'] }],
        },
      ],
    };
    const created = await api.app.inject({ method: 'POST', url, payload: preset });
    expect(created.statusCode).toBe(201);

    const applied = await api.app.inject({
      method: 'POST',
      url: `${url}/apply`,
      payload: { presetName: preset.name },
    });
    expect(applied.statusCode).toBe(200);
    const updatedAgent = await api.storage.getAgent(agent.id);
    expect(updatedAgent.providerConfigId).toBe(config.id);
    expect(applied.json()).toEqual({
      applied: 1,
      teamsApplied: 1,
      warnings: [],
      agents: [updatedAgent],
    });
    expect((await teams.getTeam(team.id))?.profileConfigSelections).toEqual([
      { profileId: profile.id, configIds: [config.id] },
    ]);
    expect((await api.app.inject({ method: 'GET', url })).json().activePreset).toBe(preset.name);

    await teams.updateTeam(team.id, { profileConfigSelections: [] });

    expect((await api.app.inject({ method: 'GET', url })).json().activePreset).toBeNull();
    expect(api.app.get(SettingsService).getProjectActivePreset(projectId)).toBeNull();
  });

  // The route and SQLite together expose a 400 that arrives after roster changes.
  describe('unreadable active preset map', () => {
    const presetName = 'Fast';
    const key = 'projectActivePresets';
    const agentConfig = { agentName: 'Builder', providerConfigName: 'Fast' };
    const teamConfig = {
      teamName: 'Builders',
      profileSelections: [{ profileName: 'Coder', configNames: ['Fast'] }],
    };
    const mixedPreset = {
      name: presetName,
      agentConfigs: [agentConfig, { ...agentConfig, agentName: 'Missing' }],
    };
    const providerName = 'opencode';
    let providerId: string;
    let savedMap: string | undefined;

    beforeAll(async () => {
      providerId = (await api.storage.createProvider({ name: providerName })).id;
    });

    beforeEach(() => {
      savedMap = api.app.get(SettingsService).getSetting(key) ?? undefined;
      writeRawSettingValue(api.sqlite, key, '[]');
    });
    afterEach(() => {
      if (savedMap === undefined) {
        api.sqlite.prepare('DELETE FROM settings WHERE key = ?').run(key);
      } else {
        writeRawSettingValue(api.sqlite, key, savedMap);
      }
    });

    async function seedRoster(name: string, teamName = 'Builders') {
      const project = await api.storage.createProject({
        name,
        description: null,
        rootPath: api.rootDir,
        isTemplate: false,
      });
      const profile = await api.storage.createAgentProfile({
        projectId: project.id,
        name: 'Coder',
      });
      const config = { profileId: profile.id, providerId, options: null, env: null };
      const initial = await api.storage.createProfileProviderConfig({ ...config, name: 'Default' });
      const target = await api.storage.createProfileProviderConfig({ ...config, name: 'Fast' });
      const agent = await api.storage.createAgent({
        name: 'Builder',
        projectId: project.id,
        profileId: profile.id,
        providerConfigId: initial.id,
      });
      const teams = api.app.get(TeamsService);
      const team = await teams.createTeam({
        name: teamName,
        projectId: project.id,
        memberAgentIds: [agent.id],
        profileIds: [profile.id],
        profileConfigSelections: [{ profileId: profile.id, configIds: [initial.id] }],
      });
      return { project, agent, target, team, teams };
    }

    const mapRow = () => api.sqlite.prepare('SELECT * FROM settings WHERE key = ?').get(key);
    const apply = (id: string) =>
      api.app.inject({
        method: 'POST',
        url: `/api/projects/${id}/presets/apply`,
        payload: { presetName },
      });

    it.each([
      { label: 'a full match', agentConfigs: [agentConfig], teamConfigs: [teamConfig] },
      { label: 'an empty preset', agentConfigs: [], teamConfigs: [] },
    ])('refuses $label before any preset writes', async ({ label, agentConfigs, teamConfigs }) => {
      const settings = api.app.get(SettingsService);
      const { project, agent, team, teams } = await seedRoster(label);
      await settings.setProjectPresets(project.id, [
        { name: presetName, agentConfigs, teamConfigs },
      ]);
      const beforeMap = mapRow();
      const beforeTeam = await teams.getTeam(team.id);
      const writeMarker = jest.spyOn(settings, 'setProjectActivePreset');
      try {
        const response = await apply(project.id);

        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({ code: 'SETTINGS_UNREADABLE', details: { key } });
        expect(await api.storage.getAgent(agent.id)).toEqual(agent);
        expect(await teams.getTeam(team.id)).toEqual(beforeTeam);
        expect(mapRow()).toEqual(beforeMap);
        expect(writeMarker).not.toHaveBeenCalled();
      } finally {
        writeMarker.mockRestore();
      }
    });

    it('applies a partial match even when the missing team name becomes available during the agent write', async () => {
      const { project, agent, target, team, teams } = await seedRoster('Partial match', 'Reserve');
      await api.app
        .get(SettingsService)
        .setProjectPresets(project.id, [
          { name: presetName, agentConfigs: [agentConfig], teamConfigs: [teamConfig] },
        ]);
      const beforeMap = mapRow();
      const beforeTeam = await teams.getTeam(team.id);
      // Change the roster at the first write so a second lookup would turn the plan into a full match.
      api.sqlite.exec(`
        CREATE TEMP TRIGGER rename_reserve_team AFTER UPDATE OF provider_config_id ON agents
        BEGIN
          UPDATE teams SET name = 'Builders' WHERE project_id = NEW.project_id AND name = 'Reserve';
        END;
      `);
      try {
        const response = await apply(project.id);

        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({
          applied: 1,
          teamsApplied: 0,
          warnings: ['Team "Builders" not found in project'],
        });
        expect((await api.storage.getAgent(agent.id)).providerConfigId).toBe(target.id);
        expect(await teams.getTeam(team.id)).toEqual({ ...beforeTeam, name: 'Builders' });
        expect(mapRow()).toEqual(beforeMap);
      } finally {
        api.sqlite.exec('DROP TRIGGER rename_reserve_team');
      }
    });

    function mixedTemplate() {
      const profileId = randomUUID();
      return {
        version: 1,
        _manifest: { name: 'Mixed preset template', slug: 'mixed-preset' },
        profiles: [
          {
            id: profileId,
            name: 'Coder',
            provider: { name: providerName },
            providerConfigs: [{ name: 'Fast', providerName }],
          },
        ],
        agents: [{ name: 'Builder', profileId, providerConfigName: 'Fast' }],
        presets: [mixedPreset],
      };
    }

    it('refuses a template create with a mixed preset before inserting the project', async () => {
      const projectId = randomUUID();
      const templatePath = join(api.rootDir, 'mixed-preset.json');
      writeFileSync(templatePath, JSON.stringify(mixedTemplate()));
      const beforeMap = mapRow();

      const response = await api.app.inject({
        method: 'POST',
        url: '/api/projects/from-template',
        payload: {
          projectId,
          name: 'Mixed preset create',
          rootPath: api.rootDir,
          templatePath,
          presetName,
        },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'SETTINGS_UNREADABLE', details: { key } });
      expect(
        api.sqlite.prepare('SELECT id FROM projects WHERE id = ?').get(projectId),
      ).toBeUndefined();
      expect(mapRow()).toEqual(beforeMap);
    });

    it('refuses a template replace with a mixed preset before modifying existing data', async () => {
      const { project } = await seedRoster('Mixed preset replace');
      await api.app
        .get(SettingsService)
        .setProjectPresets(project.id, [{ name: 'Original', agentConfigs: [] }]);
      const snapshot = () =>
        ['projects', 'agents', 'agent_profiles', 'teams', 'statuses', 'settings'].map((table) =>
          api.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
        );
      const before = snapshot();

      const response = await api.app.inject({
        method: 'POST',
        url: `/api/projects/${project.id}/import`,
        payload: { ...mixedTemplate(), presetName },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'SETTINGS_UNREADABLE', details: { key } });
      expect(snapshot()).toEqual(before);
    });
  });

  it('reads the merged presets and clears the active marker for a preset pruned by replace import', async () => {
    const project = await api.storage.createProject({
      name: 'Replace Presets Project',
      description: null,
      rootPath: api.rootDir,
      isTemplate: false,
    });
    const settings = api.app.get(SettingsService);
    const kept = {
      name: 'Personal',
      origin: 'user' as const,
      agentConfigs: [{ agentName: ' Coder ', providerConfigName: 'Default' }],
    };
    await settings.setProjectPresets(project.id, [
      kept,
      { name: 'Old template', agentConfigs: [] },
      {
        name: 'Orphan',
        origin: 'user',
        agentConfigs: [{ agentName: 'Retired', providerConfigName: 'Default' }],
      },
    ]);
    await settings.setProjectActivePreset(project.id, 'Orphan');
    const provider = await api.storage.createProvider({ name: 'codex' });
    const originalProfile = await api.storage.createAgentProfile({
      projectId: project.id,
      name: 'Original Coder',
    });
    const originalConfig = await api.storage.createProfileProviderConfig({
      profileId: originalProfile.id,
      providerId: provider.id,
      name: 'Default',
      options: null,
      env: null,
    });
    const originalAgent = await api.storage.createAgent({
      projectId: project.id,
      name: 'Coder',
      profileId: originalProfile.id,
      providerConfigId: originalConfig.id,
    });

    const profileId = '11111111-1111-4111-8111-111111111111';
    const incoming = { name: 'New template', agentConfigs: [] };
    const url = `/api/projects/${project.id}`;
    const replaced = await api.app.inject({
      method: 'POST',
      url: `${url}/import`,
      payload: {
        version: 1,
        profiles: [
          {
            id: profileId,
            name: 'Coder',
            provider: { name: 'codex' },
            providerConfigs: [{ name: 'Default', providerName: 'codex' }],
          },
        ],
        agents: [{ name: 'Coder', profileId, providerConfigName: 'Default' }],
        presets: [incoming],
      },
    });
    expect(replaced.json()).toMatchObject({ success: true });

    const read = await api.app.inject({ method: 'GET', url: `${url}/presets` });
    expect(read.json()).toEqual({ presets: [incoming, kept], activePreset: null });
    const recreatedAgent = await api.storage.getAgentByName(project.id, 'Coder', 'main');
    expect(recreatedAgent.id).not.toBe(originalAgent.id);
  });

  it('stores registry presets as template presets, so a later import replaces them', async () => {
    await api.storage.createProvider({ name: 'agy' });
    const profileId = '33333333-3333-4333-8333-333333333333';
    const template = {
      version: 1,
      profiles: [
        {
          id: profileId,
          name: 'Coder',
          provider: { name: 'agy' },
          providerConfigs: [{ name: 'Default', providerName: 'agy' }],
        },
      ],
      agents: [{ name: 'Coder', profileId, providerConfigName: 'Default' }],
    };
    const preset = {
      name: 'Registry default',
      agentConfigs: [{ agentName: 'Coder', providerConfigName: 'Default' }],
    };
    const acquire = jest
      .spyOn(api.app.get(RegistryOrchestrationService), 'getOrDownloadTemplate')
      .mockResolvedValue({
        content: { ...template, presets: [{ ...preset, origin: 'user' }] },
        metadata: {
          slug: 'example',
          version: '1.0.0',
          checksum: 'checksum',
          cachedAt: '2026-01-01T00:00:00.000Z',
          size: 1,
        },
      });

    const created = await api.app.inject({
      method: 'POST',
      url: '/api/projects/from-registry',
      payload: {
        slug: 'example',
        version: '1.0.0',
        projectName: 'Registry Presets Project',
        rootPath: api.rootDir,
      },
    });
    acquire.mockRestore();
    expect(created.statusCode).toBe(201);
    expect(created.json().imported.agents).toBe(1);

    const url = `/api/projects/${created.json().project.id}`;
    const stored = await api.app.inject({ method: 'GET', url: `${url}/presets` });
    expect(stored.json().presets).toEqual([preset]);

    const replaced = await api.app.inject({
      method: 'POST',
      url: `${url}/import`,
      payload: { ...template, presets: [] },
    });
    expect(replaced.json()).toMatchObject({ success: true });

    const read = await api.app.inject({ method: 'GET', url: `${url}/presets` });
    expect(read.json().presets).toEqual([]);
  });
});
