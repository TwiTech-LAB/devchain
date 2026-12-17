import { randomUUID } from 'crypto';
import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createTestDatabase } from '../../../../common/test/test-database.helper';
import { PresetSettingsDelegate } from '../../../settings/local/delegates/preset-settings.delegate';
import { TeamsStore } from '../../../teams/storage/teams.store';
import { AgentNameConflictError } from '../../models/agent-errors';
import { LocalStorageService } from '../local-storage.service';
import { createTrackInput } from '../../../../../test/factories/track';

/**
 * Real SQLite with migrations verifies write admission, rollback, and legacy persisted rows.
 */
describe('Agent storage writes', () => {
  let sqlite: Database.Database;
  let service: LocalStorageService;
  let presets: PresetSettingsDelegate;
  let projectId: string;
  let profileId: string;
  let configId: string;

  beforeEach(() => {
    sqlite = createTestDatabase().sqlite;
    sqlite.pragma('foreign_keys = ON');
    service = new LocalStorageService(drizzle(sqlite));
    presets = new PresetSettingsDelegate({ sqlite });

    projectId = randomUUID();
    const providerId = randomUUID();
    profileId = randomUUID();
    configId = randomUUID();
    const now = new Date().toISOString();
    sqlite.exec(`
      INSERT INTO projects (id, name, description, root_path, created_at, updated_at)
      VALUES ('${projectId}', 'Test Project', NULL, '/tmp/test', '${now}', '${now}');
      INSERT INTO providers (id, name, created_at, updated_at)
      VALUES ('${providerId}', 'test-provider', '${now}', '${now}');
      INSERT INTO agent_profiles (id, project_id, name, created_at, updated_at)
      VALUES ('${profileId}', '${projectId}', 'Test Profile', '${now}', '${now}');
      INSERT INTO profile_provider_configs (id, profile_id, provider_id, name, position, created_at, updated_at)
      VALUES ('${configId}', '${profileId}', '${providerId}', 'default', 0, '${now}', '${now}');
    `);
  });

  afterEach(() => {
    sqlite.close();
  });

  /** Inserts without the `disabled` column, as rows written before the migration. */
  function seedAgent(name: string, options: { owner?: boolean } = {}): string {
    const id = randomUUID();
    const now = new Date().toISOString();
    sqlite
      .prepare(
        `INSERT INTO agents (id, project_id, is_project_owner, profile_id, provider_config_id, name, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, projectId, options.owner ? 1 : 0, profileId, configId, name, now, now);
    return id;
  }

  function seedTeam(name: string, leadAgentId: string | null, memberAgentIds: string[]): string {
    const id = randomUUID();
    const now = new Date().toISOString();
    sqlite
      .prepare(
        `INSERT INTO teams (id, project_id, name, team_lead_agent_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, projectId, name, leadAgentId, now, now);
    for (const agentId of memberAgentIds) {
      sqlite
        .prepare('INSERT INTO team_members (team_id, agent_id, created_at) VALUES (?, ?, ?)')
        .run(id, agentId, now);
    }
    return id;
  }

  function storedFlag(agentId: string): number {
    return (
      sqlite.prepare('SELECT disabled FROM agents WHERE id = ?').get(agentId) as {
        disabled: number;
      }
    ).disabled;
  }

  function createTrack(slug: string) {
    return service.createTrack(createTrackInput(projectId, slug));
  }

  function createTrackAgent(trackId: string, name: string) {
    return service.createAgent({ projectId, trackId, name, profileId, providerConfigId: configId });
  }

  it('scopes names and owner reads, guards the track owner, and leaves Main’s owner in place', async () => {
    const mainOwner = seedAgent('Coder', { owner: true });
    const track = await createTrack('feature');
    const owner = await createTrackAgent(track.id, 'Coder');
    const scope = { trackId: track.id };
    await service.updateTrack(track.id, { ownerAgentId: owner.id });

    await expect(service.getAgentByName(projectId, 'CODER', 'main')).resolves.toMatchObject({
      id: mainOwner,
    });
    await expect(service.getAgentByName(projectId, ' coder ', scope)).resolves.toMatchObject({
      id: owner.id,
    });
    await expect(createTrackAgent(track.id, ' CODER ')).rejects.toThrow(AgentNameConflictError);
    await expect(service.hasAgentName(projectId, 'Coder', 'all')).resolves.toBe(true);
    await expect(service.getAgentByName(projectId, 'Coder', 'all')).rejects.toMatchObject({
      details: { code: 'AMBIGUOUS_AGENT_NAME' },
    });
    await expect(service.updateAgent(owner.id, { isProjectOwner: true })).rejects.toThrow('Main');
    await expect(service.listProjectOwners([projectId], 'main')).resolves.toMatchObject([
      { id: mainOwner, isProjectOwner: true },
    ]);
    await expect(service.listProjectOwners([projectId], scope)).resolves.toMatchObject([
      { id: owner.id, isProjectOwner: false },
    ]);
    await expect(service.deleteAgent(owner.id, { presets: 'remove' })).rejects.toMatchObject({
      details: { code: 'AGENT_IS_TRACK_OWNER' },
    });
    await expect(service.disableAgent(owner.id)).rejects.toMatchObject({
      details: { code: 'AGENT_IS_TRACK_OWNER' },
    });
  });

  it('lists every project agent when no page size is provided for all tracks', async () => {
    const track = await createTrack('feature');
    const insert = sqlite.prepare(
      'INSERT INTO agents (id, project_id, track_id, profile_id, provider_config_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    for (let i = 0; i < 101; i++) {
      insert.run(
        `member-${i}`,
        projectId,
        track.id,
        profileId,
        configId,
        `Member ${i}`,
        'created',
        'updated',
      );
    }
    seedAgent('Main');
    const roster = await service.listAgents(projectId, 'all');
    expect(roster.total).toBe(102);
    expect(roster.items).toHaveLength(102);
    expect((await service.listAgents(projectId, 'main')).items.map(({ name }) => name)).toEqual([
      'Main',
    ]);
  });

  it('deletes a track agent’s history instead of moving it outside the track', async () => {
    const track = await createTrack('feature');
    const anotherTrack = await createTrack('another');
    const agent = await createTrackAgent(track.id, 'Coder');
    seedAgent('Coder');
    await createTrackAgent(anotherTrack.id, 'Coder');
    const time = new Date().toISOString();
    sqlite
      .prepare(
        "INSERT INTO sessions (id, agent_id, status, started_at, ended_at, created_at, updated_at) VALUES ('history', ?, 'stopped', ?, ?, ?, ?)",
      )
      .run(agent.id, time, time, time, time);

    await service.deleteAgent(agent.id, { presets: 'remove' });
    expect(
      sqlite.prepare("SELECT agent_id FROM sessions WHERE id = 'history'").get(),
    ).toBeUndefined();
  });

  it('leaves Main preset names unchanged when renaming and deleting a track agent and team', async () => {
    const track = await createTrack('feature');
    const agent = await createTrackAgent(track.id, 'Coder');
    const store = new TeamsStore(drizzle(sqlite));
    const team = await store.createTeam({
      projectId,
      trackId: track.id,
      name: 'Builders',
      memberAgentIds: [agent.id],
    });
    const saved = [
      {
        name: 'Main setup',
        agentConfigs: [{ agentName: 'Coder', providerConfigName: 'default' }],
        teamConfigs: [{ teamName: 'Builders', profileSelections: [] }],
      },
    ];
    await presets.setProjectPresets(projectId, saved);

    await service.updateAgent(agent.id, { name: 'Reviewer' });
    await store.updateTeam(team.id, { name: 'Reviewers' });
    expect(presets.getProjectPresets(projectId)).toEqual(saved);

    await service.updateAgent(agent.id, { name: 'Coder' });
    await store.updateTeam(team.id, { name: 'Builders' });
    await store.deleteTeam(team.id);
    await service.deleteAgent(agent.id, { presets: 'remove' });
    expect(presets.getProjectPresets(projectId)).toEqual(saved);
  });

  // Real SQLite checks that the count and page agree on the disabled-agent predicate.
  it('reports the full agent total for the same filter as the page', async () => {
    seedAgent('Coder');
    seedAgent('Reviewer');
    seedAgent('Manager');
    const disabled = seedAgent('Disabled');
    sqlite.prepare('UPDATE agents SET disabled = 1 WHERE id = ?').run(disabled);

    const page = { limit: 1, offset: 1 };
    const all = await service.listAgents(projectId, 'main', page);
    const enabled = await service.listAgents(projectId, 'main', { ...page, excludeDisabled: true });

    expect(all.items).toHaveLength(1);
    expect(all).toMatchObject({ total: 4, ...page });
    expect(enabled.items).toHaveLength(1);
    expect(enabled.items[0].disabled).toBe(false);
    expect(enabled).toMatchObject({ total: 3, ...page });
  });

  it.each([' coder ', 'CODER', '\u00a0coder\t', 'ÄGENT'])(
    'refuses a second agent with the same normalized key as %j',
    async (name) => {
      const firstName = name === 'ÄGENT' ? 'ägent' : 'Coder';
      const create = (name: string) =>
        service.createAgent({ projectId, profileId, providerConfigId: configId, name });
      const [first, second] = await Promise.allSettled([create(firstName), create(name)]);

      expect(first).toMatchObject({ status: 'fulfilled', value: { name: firstName } });
      expect(second).toMatchObject({
        status: 'rejected',
        reason: expect.any(AgentNameConflictError),
      });
      expect(second).toMatchObject({
        reason: { details: { code: 'AGENT_NAME_EXISTS', agentName: name } },
      });
      expect(
        (await service.listAgents(projectId, 'main')).items.map((agent) => agent.name),
      ).toEqual([firstName]);
    },
  );

  it("refuses to rename an agent to another agent's key", async () => {
    seedAgent('Coder');
    const agentId = seedAgent('Reviewer');

    await expect(service.updateAgent(agentId, { name: ' CODER ' })).rejects.toThrow(
      AgentNameConflictError,
    );
    await expect(service.getAgent(agentId)).resolves.toMatchObject({ name: 'Reviewer' });
  });

  it('allows edits to a legacy duplicate pair and renames its shared preset on a case change', async () => {
    const agentId = seedAgent('Coder');
    const duplicate = seedAgent('coder');
    await presets.createProjectPreset(projectId, {
      name: 'Preset',
      agentConfigs: [{ agentName: 'Coder', providerConfigName: 'default' }],
    });

    await expect(
      service.updateAgentReportingWrites(agentId, {
        name: 'Coder',
        profileId,
        providerConfigId: configId,
        description: 'Edited',
      }),
    ).resolves.toMatchObject({ agent: { name: 'Coder', description: 'Edited' } });
    await expect(service.updateAgent(duplicate, { modelOverride: 'model' })).resolves.toMatchObject(
      {
        name: 'coder',
        modelOverride: 'model',
      },
    );
    await expect(service.updateAgent(agentId, { name: 'CODER' })).resolves.toMatchObject({
      name: 'CODER',
    });
    expect(presets.getProjectPresets(projectId)[0].agentConfigs).toEqual([
      { agentName: 'CODER', providerConfigName: 'default' },
    ]);
  });

  function readPresetRow(): unknown {
    return sqlite
      .prepare("SELECT value, updated_at FROM settings WHERE key = 'projectPresets'")
      .get();
  }

  describe.each(['delete', 'rename'] as const)('agent %s preset handling', (operation) => {
    const write = (agentId: string) =>
      operation === 'delete'
        ? service.deleteAgent(agentId, { presets: 'remove' })
        : service.updateAgent(agentId, { name: 'Reviewer' });

    it.each([
      { failure: 'failed SQLite write', message: 'injected preset write failure' },
      { failure: 'malformed JSON', payload: '{', message: 'Invalid JSON in projectPresets' },
      { failure: 'empty JSON', payload: '', message: 'Invalid JSON in projectPresets' },
      {
        failure: 'an array as the root',
        payload: '[]',
        message: 'Expected an object in projectPresets',
      },
      {
        failure: 'null as the root',
        payload: 'null',
        message: 'Expected an object in projectPresets',
      },
    ])('rolls back on $failure', async ({ payload, message }) => {
      const agentId = seedAgent('Coder');
      const teamId = seedTeam('Solo', agentId, [agentId]);
      await presets.createProjectPreset(projectId, {
        name: 'Preset',
        agentConfigs: [{ agentName: 'Coder', providerConfigName: 'default' }],
      });
      if (payload === undefined) {
        sqlite.exec(`
          CREATE TRIGGER fail_preset_write BEFORE UPDATE ON settings WHEN OLD.key = 'projectPresets'
          BEGIN SELECT RAISE(FAIL, 'injected preset write failure'); END;
        `);
      } else {
        sqlite.prepare("UPDATE settings SET value = ? WHERE key = 'projectPresets'").run(payload);
        expect(presets.getProjectPresets(projectId)).toEqual([]);
      }
      const presetBefore = readPresetRow();

      await expect(write(agentId)).rejects.toThrow(message);
      await expect(service.getAgent(agentId)).resolves.toMatchObject({ name: 'Coder' });
      expect(readPresetRow()).toEqual(presetBefore);
      expect(sqlite.prepare('SELECT id FROM teams WHERE id = ?').get(teamId)).toEqual({
        id: teamId,
      });
    });

    it('succeeds with no projectPresets row', async () => {
      const agentId = seedAgent('Coder');
      expect(readPresetRow()).toBeUndefined();

      const result = await write(agentId);

      expect(result).toMatchObject(
        operation === 'delete' ? { agent: { id: agentId } } : { id: agentId, name: 'Reviewer' },
      );
      expect(readPresetRow()).toBeUndefined();
    });

    // A replica can bring a preset that no longer matches the schema (an empty config name).
    const otherEntry = { agentName: 'Other', providerConfigName: '' };
    const unparsed = {
      name: 'Imported',
      description: 'Kept as stored',
      agentConfigs: [{ agentName: 'Coder', providerConfigName: 'default' }, otherEntry],
    };
    const working = {
      name: 'Working',
      agentConfigs: [{ agentName: 'Coder', providerConfigName: 'default' }],
    };
    const updatedEntries = () =>
      operation === 'delete' ? [] : [{ agentName: 'Reviewer', providerConfigName: 'default' }];

    function seedStoredPresets(list: unknown[]): void {
      sqlite
        .prepare(
          "INSERT INTO settings (id, key, value, created_at, updated_at) VALUES ('p', 'projectPresets', ?, datetime('now'), datetime('now'))",
        )
        .run(JSON.stringify({ [projectId]: list }));
    }

    function storedList(): Array<Record<string, unknown>> {
      return JSON.parse((readPresetRow() as { value: string }).value)[projectId];
    }

    it.each([
      { sibling: 'with a valid matching sibling', list: [unparsed, working] },
      { sibling: 'with no valid sibling', list: [unparsed] },
    ])(
      'updates the readable reference of a preset that does not parse, $sibling',
      async ({ list }) => {
        const agentId = seedAgent('Coder');
        seedStoredPresets(list);

        await write(agentId);

        const stored = storedList();
        expect(stored[0]).toEqual({ ...unparsed, agentConfigs: [...updatedEntries(), otherEntry] });
        if (list.length > 1) {
          expect(stored[1]).toMatchObject({ name: 'Working', agentConfigs: updatedEntries() });
        }
      },
    );

    it('rolls back when a preset names the agent in a form that cannot be updated', async () => {
      const agentId = seedAgent('Coder');
      seedStoredPresets([
        { name: 'Broken', agentConfigs: { first: { agentName: ' coder ' } } },
        working,
      ]);
      const presetBefore = readPresetRow();

      await expect(write(agentId)).rejects.toMatchObject({
        details: { code: 'PRESET_REFERENCE_UNREADABLE', presetName: 'Broken' },
      });
      await expect(service.getAgent(agentId)).resolves.toMatchObject({ name: 'Coder' });
      expect(readPresetRow()).toEqual(presetBefore);
    });

    it('is not blocked by a malformed preset that does not name the agent', async () => {
      const agentId = seedAgent('Coder');
      const unrelated = { name: 'Broken', agentConfigs: { first: { agentName: 'Other' } } };
      seedStoredPresets([unrelated, working]);

      await write(agentId);

      expect(storedList()).toEqual([
        unrelated,
        expect.objectContaining({ name: 'Working', agentConfigs: updatedEntries() }),
      ]);
    });
  });

  it('deletes with presets kept even if the persisted payload is unreadable', async () => {
    const agentId = seedAgent('Coder');
    await presets.setProjectPresets(projectId, []);
    sqlite.prepare("UPDATE settings SET value = ? WHERE key = 'projectPresets'").run('{');
    const presetBefore = readPresetRow();

    await expect(service.deleteAgent(agentId, { presets: 'keep' })).resolves.toMatchObject({
      agent: { id: agentId },
    });
    expect(readPresetRow()).toEqual(presetBefore);
  });

  it('removes a whitespace-only legacy name from a preset by its empty key', async () => {
    const agentId = seedAgent('   ');
    const unrelated = { agentName: 'Reviewer', providerConfigName: 'default' };
    await presets.createProjectPreset(projectId, {
      name: 'Preset',
      agentConfigs: [{ agentName: '\t ', providerConfigName: 'default' }, unrelated],
    });

    await service.deleteAgent(agentId, { presets: 'remove' });

    expect(presets.getProjectPresets(projectId)[0].agentConfigs).toEqual([unrelated]);
  });

  it('creates an agent and membership in the capped team transaction', async () => {
    const lead = seedAgent('Lead');
    const teamId = seedTeam('Team', lead, [lead]);
    const teams = new TeamsStore(drizzle(sqlite));

    const agent = await teams.createTeamAgentAtomicCapped({
      teamId,
      maxMembers: 1,
      teamLeadAgentId: lead,
      createAgentFn: () =>
        service.createAgentInTransaction({
          projectId,
          profileId,
          providerConfigId: configId,
          name: 'Member',
        }),
    });

    await expect(service.getAgent(agent.id)).resolves.toEqual(agent);
    expect(
      sqlite.prepare('SELECT team_id FROM team_members WHERE agent_id = ?').get(agent.id),
    ).toEqual({ team_id: teamId });
  });

  it('reads disabled false for an agent stored without a disabled value', async () => {
    const agentId = seedAgent('Legacy');

    await expect(service.getAgent(agentId)).resolves.toMatchObject({ disabled: false });
  });

  it.each([
    {
      code: 'AGENT_IS_PROJECT_OWNER',
      arrange: (target: string, other: string) => {
        sqlite.prepare('UPDATE agents SET is_project_owner = 1 WHERE id = ?').run(target);
        seedTeam('Team', other, [other, target]);
      },
    },
    {
      // A member of one team that leads another team.
      code: 'AGENT_IS_TEAM_LEAD',
      arrange: (target: string, other: string) => {
        seedTeam('Member team', other, [other, target]);
        seedTeam('Led team', target, [target]);
      },
    },
    { code: 'AGENT_NOT_IN_TEAM', arrange: () => undefined },
  ])('rejects Disable with $code and keeps the agent enabled', async ({ code, arrange }) => {
    const target = seedAgent('Target');
    const other = seedAgent('Other');
    arrange(target, other);

    await expect(service.disableAgent(target)).rejects.toMatchObject({ details: { code } });
    expect(storedFlag(target)).toBe(0);
  });

  it('disables a team member, and a repeat succeeds without a change', async () => {
    const lead = seedAgent('Lead');
    const member = seedAgent('Member');
    seedTeam('Team', lead, [lead, member]);

    await expect(service.disableAgent(member)).resolves.toMatchObject({
      agent: { id: member, disabled: true },
      changed: true,
    });
    await expect(service.disableAgent(member)).resolves.toMatchObject({
      agent: { id: member, disabled: true },
      changed: false,
    });
    expect(storedFlag(member)).toBe(1);
  });

  it('enables a disabled agent that is in no team', async () => {
    const agentId = seedAgent('Orphan');
    sqlite.prepare('UPDATE agents SET disabled = 1 WHERE id = ?').run(agentId);

    await expect(service.enableAgent(agentId)).resolves.toMatchObject({ disabled: false });
    expect(storedFlag(agentId)).toBe(0);
  });

  it('rejects a disabled agent as Project Owner and keeps the current owner', async () => {
    const owner = seedAgent('Owner', { owner: true });
    const agentId = seedAgent('Parked');
    sqlite.prepare('UPDATE agents SET disabled = 1 WHERE id = ?').run(agentId);

    await expect(service.updateAgent(agentId, { isProjectOwner: true })).rejects.toMatchObject({
      code: 'AGENT_DISABLED',
    });
    await expect(service.getAgent(owner)).resolves.toMatchObject({ isProjectOwner: true });
  });

  it('rejects a protected delete of a disabled agent', async () => {
    const lead = seedAgent('Lead');
    const member = seedAgent('Member');
    seedTeam('Team', lead, [lead, member]);
    sqlite.prepare('UPDATE agents SET disabled = 1 WHERE id = ?').run(member);

    await expect(
      service.deleteAgent(member, { presets: 'remove', protectDisabled: true }),
    ).rejects.toMatchObject({
      code: 'AGENT_DISABLED',
    });
    expect(sqlite.prepare('SELECT id FROM agents WHERE id = ?').get(member)).toEqual({
      id: member,
    });
  });
});

/** Real SQLite shows that the move and the delete share one transaction. */
describe('Agent storage – delete keeps family sessions', () => {
  let sqlite: Database.Database;
  let service: LocalStorageService;
  let projectId: string;
  let providerId: string;
  const now = new Date().toISOString();

  beforeEach(() => {
    sqlite = createTestDatabase().sqlite;
    sqlite.pragma('foreign_keys = ON');
    service = new LocalStorageService(drizzle(sqlite));
    projectId = randomUUID();
    providerId = randomUUID();
    sqlite.exec(`
      INSERT INTO projects (id, name, description, root_path, created_at, updated_at)
      VALUES ('${projectId}', 'Test Project', NULL, '/tmp/test', '${now}', '${now}');
      INSERT INTO providers (id, name, created_at, updated_at)
      VALUES ('${providerId}', 'test-provider', '${now}', '${now}');
    `);
  });

  afterEach(() => {
    sqlite.close();
  });

  function seedProfile(familySlug: string | null): string {
    const id = randomUUID();
    sqlite
      .prepare(
        `INSERT INTO agent_profiles (id, project_id, name, family_slug, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, projectId, id, familySlug, now, now);
    sqlite
      .prepare(
        `INSERT INTO profile_provider_configs (id, profile_id, provider_id, name, position, created_at, updated_at)
         VALUES (?, ?, ?, 'default', 0, ?, ?)`,
      )
      .run(id, id, providerId, now, now);
    return id;
  }

  function seedAgent(name: string, profileId: string, disabled = false): string {
    const id = randomUUID();
    sqlite
      .prepare(
        `INSERT INTO agents (id, project_id, profile_id, provider_config_id, name, disabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, projectId, profileId, profileId, name, disabled ? 1 : 0, now, now);
    return id;
  }

  /** A stopped root, a failed root, and a save point of the stopped root. */
  function seedSessions(agentId: string): string[] {
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const insert = sqlite.prepare(
      `INSERT INTO sessions (id, agent_id, parent_session_id, kind, status, started_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(ids[0], agentId, null, 'session', 'stopped', now, now, now);
    insert.run(ids[1], agentId, null, 'session', 'failed', now, now, now);
    insert.run(ids[2], agentId, ids[0], 'save_point', 'stopped', now, now, now);
    return ids;
  }

  function owners(sessionIds: string[]): (string | undefined)[] {
    return sessionIds.map(
      (id) =>
        (
          sqlite.prepare('SELECT agent_id FROM sessions WHERE id = ?').get(id) as
            | { agent_id: string }
            | undefined
        )?.agent_id,
    );
  }

  it('moves stopped, failed and saved sessions to the enabled member first by name', async () => {
    const gone = seedAgent('Gone', seedProfile('coder'));
    seedAgent('Aaron', seedProfile(' CODER '), true);
    seedAgent('Zed', seedProfile('Coder'));
    const bob = seedAgent('bob', seedProfile('coder '));
    const sessionIds = seedSessions(gone);

    await service.deleteAgent(gone, { presets: 'remove' });

    expect(owners(sessionIds)).toEqual([bob, bob, bob]);
  });

  it('breaks a name tie by id', async () => {
    const profileId = seedProfile(null);
    const gone = seedAgent('Gone', profileId);
    const [first] = [seedAgent('Twin', profileId), seedAgent('twin', profileId)].sort();
    const sessionIds = seedSessions(gone);

    await service.deleteAgent(gone, { presets: 'remove' });

    expect(owners(sessionIds)).toEqual([first, first, first]);
  });

  it('deletes the sessions of the last member; agents of another slugless profile do not count', async () => {
    const gone = seedAgent('Gone', seedProfile(null));
    seedAgent('Stranger', seedProfile(null));
    const sessionIds = seedSessions(gone);

    await service.deleteAgent(gone, { presets: 'remove' });

    expect(owners(sessionIds)).toEqual([undefined, undefined, undefined]);
  });

  it('leaves the agent and its sessions unchanged when the delete fails', async () => {
    const profileId = seedProfile('coder');
    const gone = seedAgent('Gone', profileId);
    seedAgent('Heir', profileId);
    const sessionIds = seedSessions(gone);
    sqlite.exec(`
      CREATE TRIGGER fail_agent_delete BEFORE DELETE ON agents WHEN OLD.id = '${gone}'
      BEGIN SELECT RAISE(FAIL, 'injected agent delete failure'); END;
    `);

    await expect(service.deleteAgent(gone, { presets: 'remove' })).rejects.toThrow(
      'injected agent delete failure',
    );

    expect(sqlite.prepare('SELECT id FROM agents WHERE id = ?').get(gone)).toEqual({ id: gone });
    expect(owners(sessionIds)).toEqual([gone, gone, gone]);
  });
});
