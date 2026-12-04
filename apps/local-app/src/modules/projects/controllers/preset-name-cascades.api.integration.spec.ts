import { createApiTestApp, type ApiTestApp } from '../../../common/test/api-test-app';
import { SettingsService } from '../../settings/services/settings.service';
import { TeamsService } from '../../teams/services/teams.service';

// Real routes and SQLite storage verify the primary write and its preset cascade together.
describe('Preset name cascades', () => {
  let api: ApiTestApp;
  let settings: SettingsService;
  let teams: TeamsService;
  let providerId: string;

  beforeAll(async () => {
    api = await createApiTestApp();
    settings = api.app.get(SettingsService);
    teams = api.app.get(TeamsService);
    providerId = (await api.storage.createProvider({ name: 'claude' })).id;
  });

  afterAll(async () => {
    await api?.close();
  });

  const preset = {
    name: 'Team setup',
    origin: 'user',
    agentConfigs: [{ agentName: 'Coder1', providerConfigName: 'Default' }],
    teamConfigs: [
      {
        teamName: 'Builders',
        profileSelections: [{ profileName: 'Coder', configNames: ['Default'] }],
      },
    ],
  };

  async function seedProject(name: string) {
    const project = await api.storage.createProject({
      name,
      description: null,
      rootPath: api.rootDir,
      isTemplate: false,
    });
    const profile = await api.storage.createAgentProfile({ projectId: project.id, name: 'Coder' });
    const config = await api.storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId,
      name: 'Default',
      options: null,
      env: null,
    });
    const agent = await api.storage.createAgent({
      projectId: project.id,
      profileId: profile.id,
      providerConfigId: config.id,
      name: 'Coder1',
    });
    const team = await teams.createTeam({
      projectId: project.id,
      name: 'Builders',
      memberAgentIds: [agent.id],
      profileIds: [profile.id],
    });
    await settings.setProjectPresets(project.id, [preset]);
    return {
      projectId: project.id,
      profileId: profile.id,
      teamId: team.id,
      agentId: agent.id,
      configId: config.id,
    };
  }

  it('updates preset entries after config, profile and team renames and removes them on disband', async () => {
    const { projectId, profileId, teamId, configId } = await seedProject('Cascade success');
    const config = await api.app.inject({
      method: 'PUT',
      url: `/api/provider-configs/${configId}`,
      payload: { name: ' Tuned ' },
    });
    const profileUrl = `/api/profiles/${profileId}`;
    const teamUrl = `/api/teams/${teamId}`;
    const profile = await api.app.inject({
      method: 'PUT',
      url: profileUrl,
      payload: { name: 'Developer' },
    });
    const team = await api.app.inject({
      method: 'PUT',
      url: teamUrl,
      payload: { name: 'Coders' },
    });
    expect([config.statusCode, profile.statusCode, team.statusCode]).toEqual([200, 200, 200]);
    const renamedAgentConfigs = [{ agentName: 'Coder1', providerConfigName: 'Tuned' }];
    expect(settings.getProjectPresets(projectId)).toEqual([
      {
        ...preset,
        agentConfigs: renamedAgentConfigs,
        teamConfigs: [
          {
            teamName: 'Coders',
            profileSelections: [{ profileName: 'Developer', configNames: ['Tuned'] }],
          },
        ],
      },
    ]);

    const disband = await api.app.inject({ method: 'DELETE', url: teamUrl });
    expect(disband.statusCode).toBe(200);
    expect(settings.getProjectPresets(projectId)).toEqual([
      { ...preset, agentConfigs: renamedAgentConfigs, teamConfigs: [] },
    ]);
  });

  it('keeps preset entries during project team teardown', async () => {
    const { projectId, teamId } = await seedProject('Import teardown');
    await teams.deleteTeamsByProject(projectId);
    expect(await teams.getTeam(teamId)).toBeNull();
    expect(settings.getProjectPresets(projectId)).toEqual([preset]);
  });

  const malformedTeam = { teamConfigs: { first: preset.teamConfigs[0] } };
  const snapshot = () =>
    [
      'agents',
      'teams',
      'team_members',
      'team_profiles',
      'agent_profiles',
      'profile_provider_configs',
      'settings',
    ].map((table) => api.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());

  it.each([
    {
      name: 'team rename',
      route: 'teams',
      id: 'teamId',
      method: 'PUT',
      malformed: malformedTeam,
    },
    {
      name: 'explicit disband',
      route: 'teams',
      id: 'teamId',
      method: 'DELETE',
      malformed: malformedTeam,
    },
    {
      name: 'auto-disband',
      route: 'agents',
      id: 'agentId',
      method: 'DELETE',
      malformed: malformedTeam,
    },
    {
      name: 'profile rename',
      route: 'profiles',
      id: 'profileId',
      method: 'PUT',
      malformed: {
        teamConfigs: [
          { teamName: 'Builders', profileSelections: { first: { profileName: 'Coder' } } },
        ],
      },
    },
    {
      name: 'provider config rename',
      route: 'provider-configs',
      id: 'configId',
      method: 'PUT',
      malformed: { agentConfigs: [{ agentName: 'Coder1', providerConfigName: ['Default'] }] },
    },
  ] as const)(
    'rolls back entity and settings rows on an unreadable preset during $name',
    async ({ name, route, id, method, malformed }) => {
      const rows = await seedProject(name);
      const setting = api.sqlite
        .prepare("SELECT value FROM settings WHERE key = 'projectPresets'")
        .get() as { value: string };
      const map = JSON.parse(setting.value) as Record<string, unknown[]>;
      map[rows.projectId] = [{ ...preset, ...malformed }];
      api.sqlite
        .prepare("UPDATE settings SET value = ? WHERE key = 'projectPresets'")
        .run(JSON.stringify(map, null, 2));
      const before = snapshot();

      const response = await api.app.inject({
        method,
        url: `/api/${route}/${rows[id]}`,
        payload: method === 'PUT' ? { name: 'Renamed' } : undefined,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'PRESET_REFERENCE_UNREADABLE' });
      expect(snapshot()).toEqual(before);
    },
  );
});
