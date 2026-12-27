import { createTrackInput } from '../../../../test/factories/track';
import { createApiTestApp, type ApiTestApp } from '../../../common/test/api-test-app';
import { AgentMessageDeliveryService } from '../../agent-message-delivery/agent-message-delivery.service';
import { EventsService } from '../../events/services/events.service';
import { MessageEnqueueService } from '../../sessions/services/message-enqueue.service';
import { SessionLauncherFacade } from '../../sessions/services/session-launcher-facade.service';
import { SettingsService } from '../../settings/services/settings.service';
import { TeamsService } from '../../teams/services/teams.service';

// HTTP injection proves the public contract: route wiring, the serialized agent and the error
// codes that the HTTP exception filter returns.
describe('Agent API', () => {
  let api: ApiTestApp;
  let projectId: string;
  let lead: string;
  let member: string;
  let owner: string;
  let loner: string;

  beforeAll(async () => {
    api = await createApiTestApp();
    const project = await api.storage.createProject({
      name: 'Disable Project',
      description: null,
      rootPath: api.rootDir,
      isTemplate: false,
    });
    projectId = project.id;
    const provider = await api.storage.createProvider({ name: 'claude' });
    const profile = await api.storage.createAgentProfile({ projectId, name: 'Coder' });
    const config = await api.storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId: provider.id,
      name: 'Default',
      options: null,
      env: null,
    });
    const createAgent = async (name: string, isProjectOwner = false) =>
      (
        await api.storage.createAgent({
          projectId,
          profileId: profile.id,
          providerConfigId: config.id,
          name,
          isProjectOwner,
        })
      ).id;
    lead = await createAgent('Lead');
    member = await createAgent('Member');
    owner = await createAgent('Owner', true);
    loner = await createAgent('Loner');
    await api.app.get(TeamsService).createTeam({
      projectId,
      name: 'Builders',
      teamLeadAgentId: lead,
      memberAgentIds: [lead, member, owner],
    });
  });

  afterAll(async () => {
    await api?.close();
  });

  const post = (agentId: string, action: string, payload?: object) =>
    api.app.inject({ method: 'POST', url: `/api/agents/${agentId}/${action}`, payload });

  /** Send an agent edit; return the response and the `agent.updated` events that it published. */
  const editAgent = async (method: 'PUT' | 'PATCH', agentId: string, payload: object) => {
    const publish = jest.spyOn(api.app.get(EventsService), 'publish');
    try {
      const response = await api.app.inject({ method, url: `/api/agents/${agentId}`, payload });
      const published = publish.mock.calls.filter(([name]) => name === 'agent.updated');
      return { response, published };
    } finally {
      publish.mockRestore();
    }
  };

  it.each(['PUT', 'PATCH'] as const)(
    '%s /api/agents/:id stores the change and publishes agent.updated once',
    async (method) => {
      const payload = { description: `edited by ${method}` };
      const { response, published } = await editAgent(method, loner, payload);

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ id: loner, ...payload });
      expect(published).toEqual([['agent.updated', { agentId: loner, projectId }]]);
    },
  );

  // The comment target pickers of a track review read this list and have no second page.
  it('returns complete track, all and Chat rosters while paging Main by default', async () => {
    const track = await api.storage.createTrack(createTrackInput(projectId, 'large-roster'));
    const source = api.sqlite
      .prepare('SELECT profile_id, provider_config_id FROM agents WHERE id = ?')
      .get(lead) as { profile_id: string; provider_config_id: string };
    const insert = api.sqlite.prepare(
      'INSERT INTO agents (id, project_id, track_id, profile_id, provider_config_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    for (let i = 0; i < 103; i++) {
      insert.run(
        `copy-${i}`,
        projectId,
        track.id,
        source.profile_id,
        source.provider_config_id,
        `Developer ${i}`,
        'created',
        'updated',
      );
    }

    for (const includeGuests of [undefined, 'true']) {
      const response = await api.app.inject({
        method: 'GET',
        url: '/api/agents',
        query: { projectId, track: track.id, ...(includeGuests && { includeGuests }) },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.total).toBe(103);
      expect(body.items).toHaveLength(103);
      expect(body.items.map(({ id }: { id: string }) => id)).toContain('copy-102');
    }

    const main = await api.app.inject({ method: 'GET', url: '/api/agents', query: { projectId } });
    expect(
      main
        .json()
        .items.map(({ id }: { id: string }) => id)
        .sort(),
    ).toEqual([lead, member, owner, loner].sort());
    // Reuse 97 copies alongside the four Main agents to exercise the real page boundary.
    api.sqlite
      .prepare(
        'UPDATE agents SET track_id = NULL WHERE id IN (SELECT id FROM agents WHERE track_id = ? LIMIT 97)',
      )
      .run(track.id);
    const all = await api.app.inject({
      method: 'GET',
      url: '/api/agents',
      query: { projectId, track: 'all' },
    });
    expect(all.statusCode).toBe(200);
    expect(all.json().items).toHaveLength(107);
    for (const complete of [false, true]) {
      const response = await api.app.inject({
        method: 'GET',
        url: '/api/agents',
        query: {
          projectId,
          track: 'main',
          includeGuests: 'true',
          ...(complete && { completeRoster: 'true' }),
        },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().total).toBe(101);
      expect(response.json().items).toHaveLength(complete ? 101 : 100);
    }
    api.sqlite
      .prepare("DELETE FROM agents WHERE project_id = ? AND id LIKE 'copy-%'")
      .run(projectId);
    await api.storage.deleteTrack(track.id);
  });

  it('renames the agent in the project presets that name it', async () => {
    const settings = api.app.get(SettingsService);
    await settings.createProjectPreset(projectId, {
      name: 'Rename preset',
      agentConfigs: [{ agentName: 'Loner', providerConfigName: 'Default' }],
    });
    try {
      const { response } = await editAgent('PATCH', loner, { name: '  Solo  ' });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ name: 'Solo' });
      expect(settings.getProjectPresets(projectId)).toEqual([
        expect.objectContaining({
          name: 'Rename preset',
          agentConfigs: [{ agentName: 'Solo', providerConfigName: 'Default' }],
        }),
      ]);
    } finally {
      // Later tests use the original name and no preset.
      await editAgent('PATCH', loner, { name: 'Loner' });
      await settings.deleteProjectPreset(projectId, 'Rename preset');
    }
  });

  it("serializes ownership errors without including the config's foreign profile id", async () => {
    const foreignProject = await api.storage.createProject({
      name: 'Other Project',
      description: null,
      rootPath: api.rootDir,
      isTemplate: false,
    });
    const foreignProfile = await api.storage.createAgentProfile({
      projectId: foreignProject.id,
      name: 'Other Profile',
    });
    const agent = await api.storage.getAgent(loner);
    const { response: forbidden } = await editAgent('PATCH', loner, {
      profileId: foreignProfile.id,
      providerConfigId: 'missing-config',
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json()).toMatchObject({
      code: 'forbidden',
      details: { code: 'PROFILE_PROJECT_MISMATCH', profileId: foreignProfile.id, projectId },
    });

    const { response: missing } = await editAgent('PATCH', loner, {
      providerConfigId: 'missing-config',
    });
    expect(missing.statusCode).toBe(400);
    expect(missing.json()).toMatchObject({
      code: 'validation_error',
      details: { code: 'CONFIG_NOT_FOUND', configId: 'missing-config' },
    });

    const foreignConfig = await api.storage.createProfileProviderConfig({
      profileId: foreignProfile.id,
      providerId: (await api.storage.getProfileProviderConfig(agent.providerConfigId)).providerId,
      name: 'Default',
      options: null,
      env: null,
    });
    const { response: mismatch } = await editAgent('PATCH', loner, {
      providerConfigId: foreignConfig.id,
    });
    expect(mismatch.statusCode).toBe(400);
    expect(mismatch.json().details).toEqual({
      code: 'CONFIG_PROFILE_MISMATCH',
      configId: foreignConfig.id,
      expectedProfileId: agent.profileId,
    });
  });

  it('returns 409 with AGENT_NAME_EXISTS for a duplicate name', async () => {
    const { profileId, providerConfigId } = await api.storage.getAgent(loner);
    const response = await api.app.inject({
      method: 'POST',
      url: '/api/agents',
      payload: { projectId, profileId, providerConfigId, name: '  LONER  ' },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      code: 'conflict',
      details: { code: 'AGENT_NAME_EXISTS', agentName: 'LONER' },
    });
  });

  it.each(['running', 'stopped'] as const)(
    'deletes a member through REST without launching the lead when their session is %s',
    async (status) => {
      const { profileId, providerConfigId } = await api.storage.getAgent(lead);
      const target = await api.storage.createAgent({
        projectId,
        profileId,
        providerConfigId,
        name: `Departing Member (${status})`,
      });
      const team = await api.app.get(TeamsService).createTeam({
        projectId,
        name: `Removal Test Team (${status})`,
        teamLeadAgentId: lead,
        memberAgentIds: [lead, target.id],
      });
      const now = new Date().toISOString();
      api.sqlite
        .prepare(
          `
        INSERT INTO sessions (id, agent_id, tmux_session_id, status, started_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
        )
        .run(team.id, lead, `tmux-${team.id}`, status, now, now, now);

      const deliver = jest.spyOn(api.app.get(AgentMessageDeliveryService), 'deliver');
      const enqueue = jest
        .spyOn(api.app.get(MessageEnqueueService), 'enqueue')
        .mockResolvedValue([{ agentId: lead, status: 'queued' }]);
      const launch = jest.spyOn(api.app.get(SessionLauncherFacade), 'ensureActiveSession');
      const publish = jest.spyOn(api.app.get(EventsService), 'publish');
      try {
        const response = await api.app.inject({
          method: 'DELETE',
          url: `/api/agents/${target.id}`,
        });
        expect(response.statusCode).toBe(200);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(deliver).toHaveBeenCalledWith(
          [lead],
          expect.objectContaining({
            source: 'team.member.removed',
            body: `Agent '${target.name}' was removed from team '${team.name}'.`,
          }),
          { submitKeys: ['Enter'], requireActiveSession: true },
        );
        await Promise.all(deliver.mock.results.map(({ value }) => value));

        if (status === 'running') {
          expect(enqueue).toHaveBeenCalledWith([
            expect.objectContaining({
              agentId: lead,
              text: expect.stringContaining('was removed from team'),
              source: 'team.member.removed',
            }),
          ]);
        } else {
          expect(enqueue).not.toHaveBeenCalled();
        }
        expect(launch).not.toHaveBeenCalled();
        expect(publish).toHaveBeenCalledWith(
          'agent.deleted',
          expect.objectContaining({ agentId: target.id, teamId: team.id, teamName: team.name }),
        );
      } finally {
        deliver.mockRestore();
        enqueue.mockRestore();
        launch.mockRestore();
        publish.mockRestore();
        api.sqlite.prepare('DELETE FROM sessions WHERE id = ?').run(team.id);
      }
    },
  );

  // A project owner change writes two rows: the new owner and the former owner.
  it('publishes agent.updated once for each agent row that a project owner change writes', async () => {
    const makeOwner = async (agentId: string) => {
      const { response, published } = await editAgent('PATCH', agentId, { isProjectOwner: true });
      expect(response.statusCode).toBe(200);
      return published;
    };
    try {
      expect(await makeOwner(owner)).toEqual([['agent.updated', { agentId: owner, projectId }]]);

      expect(await makeOwner(loner)).toEqual([
        ['agent.updated', { agentId: loner, projectId }],
        ['agent.updated', { agentId: owner, projectId }],
      ]);
      expect((await api.storage.getAgent(owner)).isProjectOwner).toBe(false);
      expect((await api.storage.getAgent(loner)).isProjectOwner).toBe(true);
    } finally {
      // Later tests expect `owner` to own the project.
      await makeOwner(owner);
    }
  });

  it('disables and enables a team member and shows the flag in agent reads', async () => {
    const disabled = await post(member, 'disable');
    expect(disabled.statusCode).toBe(201);
    expect(disabled.json()).toMatchObject({ id: member, disabled: true });
    expect((await post(member, 'disable')).statusCode).toBe(201);

    const single = await api.app.inject({ method: 'GET', url: `/api/agents/${member}` });
    expect(single.json()).toMatchObject({ disabled: true });
    const list = await api.app.inject({ method: 'GET', url: `/api/agents?projectId=${projectId}` });
    expect(list.json().items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: member, disabled: true }),
        expect.objectContaining({ id: lead, disabled: false }),
      ]),
    );

    const enabled = await post(member, 'enable');
    expect(enabled.statusCode).toBe(201);
    expect(enabled.json()).toMatchObject({ id: member, disabled: false });
  });

  it.each([
    ['Project Owner', () => owner, 'AGENT_IS_PROJECT_OWNER'],
    ['team lead', () => lead, 'AGENT_IS_TEAM_LEAD'],
    ['agent in no team', () => loner, 'AGENT_NOT_IN_TEAM'],
  ])('rejects Disable for the %s with %s', async (_name, agentId, code) => {
    const response = await post(agentId(), 'disable');

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'conflict', details: { code } });
  });

  it('refuses a restart of a disabled agent before it stops or starts a session', async () => {
    await post(member, 'disable');

    const response = await post(member, 'restart', { projectId });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      code: 'AGENT_DISABLED',
      message: 'Agent Member is disabled. Enable it first.',
    });
    expect(api.sqlite.prepare('SELECT id FROM sessions WHERE agent_id = ?').all(member)).toEqual(
      [],
    );
  });

  describe('a move to a config of another provider', () => {
    let profileId: string;
    let claudeId: string;
    let codexId: string;
    let count = 0;

    beforeAll(async () => {
      profileId = (await api.storage.createAgentProfile({ projectId, name: 'Switcher' })).id;
      claudeId = (
        await api.storage.getProvider(
          (
            await api.storage
              .getAgent(lead)
              .then(({ providerConfigId }) =>
                api.storage.getProfileProviderConfig(providerConfigId),
              )
          ).providerId,
        )
      ).id;
      codexId = (await api.storage.createProvider({ name: 'codex' })).id;
    });

    const createConfig = async (providerId: string) =>
      (
        await api.storage.createProfileProviderConfig({
          profileId,
          providerId,
          name: `Config ${++count}`,
          options: null,
          env: null,
        })
      ).id;

    async function agentWith(overrides: { modelOverride?: string; effortOverride?: string }) {
      const providerConfigId = await createConfig(claudeId);
      return api.storage.createAgent({
        projectId,
        profileId,
        providerConfigId,
        name: `Switching ${++count}`,
        ...overrides,
      });
    }
    const row = (agentId: string) =>
      api.sqlite.prepare('SELECT * FROM agents WHERE id = ?').get(agentId);
    const stored = { modelOverride: 'claude-opus', effortOverride: 'high' };

    it.each([
      {
        method: 'PUT',
        overrides: stored,
        request: {},
        fields: ['modelOverride', 'effortOverride'],
      },
      {
        method: 'PATCH',
        overrides: stored,
        request: {},
        fields: ['modelOverride', 'effortOverride'],
      },
      {
        method: 'PATCH',
        overrides: stored,
        request: { modelOverride: null },
        fields: ['effortOverride'],
      },
      {
        method: 'PUT',
        overrides: { modelOverride: 'claude-opus' },
        request: {},
        fields: ['modelOverride'],
      },
      {
        method: 'PATCH',
        overrides: { effortOverride: 'high' },
        request: { modelOverride: 'gpt-5' },
        fields: ['effortOverride'],
      },
    ] as const)(
      '$method refuses $request while the agent keeps $overrides',
      async ({ method, overrides, request, fields }) => {
        const agent = await agentWith(overrides);
        const before = row(agent.id);

        const { response, published } = await editAgent(method, agent.id, {
          providerConfigId: await createConfig(codexId),
          name: 'Renamed by a refused request',
          ...request,
        });

        expect(response.statusCode).toBe(409);
        expect(response.json()).toMatchObject({
          details: { code: 'PROVIDER_CHANGE_KEEPS_MODEL', agentId: agent.id, fields },
        });
        for (const field of fields) expect(response.json().message).toContain(field);
        expect(row(agent.id)).toEqual(before);
        expect(published).toEqual([]);
      },
    );

    it.each([
      {
        title: 'another provider with both fields set to values',
        overrides: stored,
        provider: 'codex',
        request: { modelOverride: 'gpt-5', effortOverride: 'low' },
      },
      {
        title: 'another provider with both fields cleared',
        overrides: stored,
        provider: 'codex',
        request: { modelOverride: null, effortOverride: null },
      },
      {
        title: 'another provider with the only stored field set',
        overrides: { modelOverride: 'claude-opus' },
        provider: 'codex',
        request: { modelOverride: 'gpt-5' },
      },
      {
        title: 'another provider without stored overrides',
        overrides: {},
        provider: 'codex',
        request: {},
      },
      { title: 'the same provider', overrides: stored, provider: 'claude', request: {} },
      { title: 'no config in the request', overrides: stored, request: { description: 'x' } },
    ])('accepts $title', async ({ overrides, provider, request }) => {
      const agent = await agentWith(overrides);
      const config = provider && (await createConfig(provider === 'codex' ? codexId : claudeId));

      const { response } = await editAgent('PATCH', agent.id, {
        ...(config && { providerConfigId: config }),
        ...request,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        providerConfigId: config || agent.providerConfigId,
        modelOverride: agent.modelOverride,
        effortOverride: agent.effortOverride,
        ...request,
      });
    });

    it.each(['the agent update', 'the config update'])(
      'stores no wrong pair when %s is sent first beside the other',
      async (first) => {
        const agent = await agentWith({ modelOverride: 'claude-opus' });
        const target = await createConfig(claudeId);
        const moveAgent = () =>
          api.app.inject({
            method: 'PATCH',
            url: `/api/agents/${agent.id}`,
            payload: { providerConfigId: target },
          });
        const moveConfig = () =>
          api.app.inject({
            method: 'PUT',
            url: `/api/provider-configs/${target}`,
            payload: { providerId: codexId },
          });

        const responses = await Promise.all(
          first === 'the agent update' ? [moveAgent(), moveConfig()] : [moveConfig(), moveAgent()],
        );

        expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 409]);
        const { providerConfigId } = await api.storage.getAgent(agent.id);
        const { providerId } = await api.storage.getProfileProviderConfig(providerConfigId);
        expect(providerId).toBe(claudeId);
      },
    );
  });
});
