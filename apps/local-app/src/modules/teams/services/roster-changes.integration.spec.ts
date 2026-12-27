import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { TeamMemberCapReachedError } from '../../../common/errors/error-types';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import { groupChanges } from '../../project-changes/project-change-groups';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import { createProjectWriteGateStub } from '../../storage/write-gate/testing/project-write-gate.stub';
import { TeamsStore } from '../storage/teams.store';
import { AgentLifecycleService } from './agent-lifecycle.service';
import { TeamsService } from './teams.service';

/** Real SQLite and the real writers: each roster fact must reach the journal exactly once. */
describe('roster changes in the project journal', () => {
  let sqlite: Database.Database;
  let journal: ProjectChangeJournal;
  let storage: LocalStorageService;
  let teamsStore: TeamsStore;
  let lifecycle: AgentLifecycleService;
  let teams: TeamsService;
  let generation: string;
  let profileId: string;
  let providerConfigId: string;
  const projectId = randomUUID();
  const actor = { type: 'user' } as never;

  beforeEach(() => {
    sqlite = createTestDatabase().sqlite;
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite);
    journal = new ProjectChangeJournal();
    const none = undefined;
    storage = new LocalStorageService(db, none, none, none, none, none, none, journal);
    teamsStore = new TeamsStore(db, none, journal);
    // Every publication fails in every test: no entry may depend on an event or wait for one.
    const publish = jest.fn().mockRejectedValue(new Error('publish failed'));
    lifecycle = new AgentLifecycleService(storage, teamsStore, { publish } as never);
    teams = new TeamsService(
      teamsStore,
      storage,
      {} as never,
      createProjectWriteGateStub() as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      lifecycle,
      { publish } as never,
    );

    const providerId = randomUUID();
    profileId = randomUUID();
    providerConfigId = randomUUID();
    const now = new Date().toISOString();
    sqlite.exec(`
      INSERT INTO projects (id, name, description, root_path, created_at, updated_at)
      VALUES ('${projectId}', 'Roster', NULL, '/tmp/roster', '${now}', '${now}');
      INSERT INTO providers (id, name, created_at, updated_at)
      VALUES ('${providerId}', 'test-provider', '${now}', '${now}');
      INSERT INTO agent_profiles (id, project_id, name, created_at, updated_at)
      VALUES ('${profileId}', '${projectId}', 'Profile', '${now}', '${now}');
      INSERT INTO profile_provider_configs (id, profile_id, provider_id, name, position, created_at, updated_at)
      VALUES ('${providerConfigId}', '${profileId}', '${providerId}', 'default', 0, '${now}', '${now}');
    `);
    generation = journal.readAfter(projectId, null, 0).generation;
  });

  afterEach(() => sqlite.close());

  const createAgent = (name: string, isProjectOwner = false) =>
    lifecycle.create({ projectId, name, profileId, providerConfigId, isProjectOwner }, { actor });

  /** The entries after the last call, without their position. */
  let read = 0;
  beforeEach(() => (read = 0));
  function appended() {
    const { position, entries } = journal.readAfter(projectId, generation, read);
    expect(position).toBe('ok');
    read += entries.length;
    return entries.map(({ seq: _seq, at: _at, ...entry }) => entry);
  }

  const agentEntry = (ref: string, code: string) => ({
    kind: 'agent',
    code,
    ref,
    trackId: null,
  });
  const ownerEntry = (before: string | null, after: string | null) => ({
    kind: 'owner',
    code: 'changed',
    ref: projectId,
    trackId: null,
    changes: { owner: { before, after } },
  });
  const teamEntry = (ref: string, code: string, agentId?: string) => ({
    kind: 'team',
    code,
    ref,
    trackId: null,
    ...(agentId && { related: { agentId } }),
  });
  const flag = (ref: string, before: boolean) => ({
    ...agentEntry(ref, 'disabled_changed'),
    changes: { disabled: { before: String(before), after: String(!before) } },
  });

  it('records agent create and delete once, and nothing for a rename', async () => {
    const { id } = await createAgent('Coder');
    expect(appended()).toEqual([agentEntry(id, 'created')]);

    await storage.updateAgent(id, { name: 'Renamed' });
    await storage.enableAgent(id);
    expect(appended()).toEqual([]);

    await lifecycle.delete(id, { actor });
    expect(appended()).toEqual([agentEntry(id, 'deleted')]);
  });

  it('records each real change of the disabled flag once', async () => {
    const lead = await createAgent('Lead');
    const member = await createAgent('Member');
    await teams.createTeam({
      projectId,
      name: 'Team',
      teamLeadAgentId: lead.id,
      memberAgentIds: [lead.id, member.id],
    });
    appended();

    await storage.disableAgent(member.id);
    await storage.disableAgent(member.id);

    await storage.enableAgent(member.id);
    await storage.enableAgent(member.id);

    expect(appended()).toEqual([flag(member.id, false), flag(member.id, true)]);
  });

  it('records one owner change with both agents, without a disabled change', async () => {
    const first = await createAgent('First');
    const second = await createAgent('Second');
    appended();

    await storage.updateAgent(first.id, { isProjectOwner: true });
    await storage.updateAgent(second.id, { isProjectOwner: true });
    await storage.updateAgent(second.id, { isProjectOwner: true });
    await storage.updateAgent(second.id, { isProjectOwner: false });

    expect(appended()).toEqual([
      ownerEntry(null, first.id),
      ownerEntry(first.id, second.id),
      ownerEntry(second.id, null),
    ]);
  });

  it('records each team change once and folds the membership of a page', async () => {
    const [a, b, c] = [await createAgent('A'), await createAgent('B'), await createAgent('C')];
    appended();

    const team = await teams.createTeam({ projectId, name: 'Team', memberAgentIds: [a.id] });
    await teams.updateTeam(team.id, { memberAgentIds: [a.id, b.id, c.id] });
    await teams.updateTeam(team.id, { memberAgentIds: [a.id, c.id] });
    await teams.updateTeam(team.id, { description: 'no membership change' });
    const changes = appended();
    expect(changes).toEqual([
      teamEntry(team.id, 'created'),
      teamEntry(team.id, 'member_added', b.id),
      teamEntry(team.id, 'member_added', c.id),
      teamEntry(team.id, 'member_removed', b.id),
    ]);

    const page = changes.slice(1).map((entry, index) => ({ ...entry, seq: index + 1, at: 0 }));
    expect(groupChanges(page as never, new Set(), () => '')).toEqual([
      { kind: 'team', ref: team.id, track: 'main', steps: [], membersAdded: 2, membersRemoved: 1 },
    ]);

    await teams.disbandTeam(team.id);
    expect(appended()).toEqual([teamEntry(team.id, 'deleted')]);
  });

  it('records the team changes that agent creation and deletion make', async () => {
    const lead = await createAgent('Lead');
    const team = await teams.createTeam({ projectId, name: 'Team', memberAgentIds: [lead.id] });
    appended();

    const added = await lifecycle.create(
      { projectId, name: 'Added', profileId, providerConfigId },
      { actor, team: { id: team.id, maxMembers: 5, teamLeadAgentId: null } },
    );
    await lifecycle.delete(added.id, { actor });
    await lifecycle.delete(lead.id, { actor });

    expect(appended()).toEqual([
      agentEntry(added.id, 'created'),
      teamEntry(team.id, 'member_added', added.id),
      agentEntry(added.id, 'deleted'),
      teamEntry(team.id, 'member_removed', added.id),
      agentEntry(lead.id, 'deleted'),
      teamEntry(team.id, 'deleted'),
    ]);
  });

  describe('for writes that start together', () => {
    let a: string;
    let b: string;
    let teamId: string;

    beforeEach(async () => {
      a = (await createAgent('A')).id;
      b = (await createAgent('B')).id;
      teamId = (await teams.createTeam({ projectId, name: 'Team', memberAgentIds: [a] })).id;
      appended();
    });

    it('keeps the commit order of a new member and the end of its team', async () => {
      await Promise.all([
        teams.updateTeam(teamId, { memberAgentIds: [a, b] }),
        teams.disbandTeam(teamId),
      ]);
      expect(appended()).toEqual([
        teamEntry(teamId, 'member_added', b),
        teamEntry(teamId, 'deleted'),
      ]);
    });

    it('keeps the commit order of a new member with a new option and its removal', async () => {
      await Promise.all([
        teams.updateTeam(teamId, { maxConcurrentTasks: 4, memberAgentIds: [a, b] }),
        teams.updateTeam(teamId, { memberAgentIds: [a] }),
      ]);
      expect(appended()).toEqual([
        teamEntry(teamId, 'member_added', b),
        teamEntry(teamId, 'member_removed', b),
      ]);
    });
  });

  it('records the deletion of several teams once for each team that existed', async () => {
    const { id: agentId } = await createAgent('A');
    const first = await teams.createTeam({ projectId, name: 'First', memberAgentIds: [agentId] });
    const second = await teams.createTeam({ projectId, name: 'Second', memberAgentIds: [agentId] });
    appended();

    await teams.deleteTeamsByIds([first.id, randomUUID()]);
    await teams.deleteTeamsByIds([first.id]);
    expect(appended()).toEqual([teamEntry(first.id, 'deleted')]);
    await teams.deleteTeamsByProject(projectId);
    expect(appended()).toEqual([teamEntry(second.id, 'deleted')]);
  });

  it('records the owner that an agent creation sets', async () => {
    const { id } = await createAgent('Owner', true);
    expect(appended()).toEqual([agentEntry(id, 'created'), ownerEntry(null, id)]);
  });

  it('records nothing for an agent that a full team refuses', async () => {
    const lead = await createAgent('Lead');
    const team = await teams.createTeam({ projectId, name: 'Team', memberAgentIds: [lead.id] });
    appended();
    await expect(
      lifecycle.create(
        { projectId, name: 'Extra', profileId, providerConfigId },
        { actor, team: { id: team.id, maxMembers: 1, teamLeadAgentId: null } },
      ),
    ).rejects.toThrow(TeamMemberCapReachedError);
    expect(appended()).toEqual([]);
  });

  it('records nothing for an agent deletion that rolls back', async () => {
    const { id } = await createAgent('Owner', true);
    await teams.createTeam({ projectId, name: 'Team', memberAgentIds: [id] });
    appended();
    // The statement fails after the team of the agent was already deleted.
    sqlite.exec(`
      CREATE TRIGGER keep_agent BEFORE DELETE ON agents
      BEGIN SELECT RAISE(ABORT, 'fixture deletion failure'); END;
    `);
    await expect(lifecycle.delete(id, { actor })).rejects.toThrow('fixture deletion failure');
    expect(appended()).toEqual([]);
  });

  it('records only the writes outside a savepoint that rolls back', async () => {
    const data = { projectId, profileId, providerConfigId };
    const { id: memberId } = await createAgent('Member');
    appended();
    const kept = await storage.runInSyncTransaction(() => {
      expect(() =>
        teamsStore.runTeamSavepoint(() => {
          const { id } = storage.createAgentInTransaction({ ...data, name: 'Lost' });
          teams.createTeamInTransaction({ projectId, name: 'Lost', memberAgentIds: [id] });
          storage.deleteAgentInTransaction(memberId, { presets: 'keep' });
          throw new Error('fixture savepoint failure');
        }),
      ).toThrow('fixture savepoint failure');
      return storage.createAgentInTransaction({ ...data, name: 'Kept' });
    });
    expect(appended()).toEqual([agentEntry(kept.id, 'created')]);
  });

  it('leaves nothing of a deleted project', async () => {
    const { id } = await createAgent('Owner', true);
    await teams.createTeam({ projectId, name: 'Team', memberAgentIds: [id] });
    await storage.deleteProject(projectId);
    expect(journal.readAfter(projectId, generation, 0)).toMatchObject({
      position: 'other_generation',
      head: 0,
    });
  });

  // Old data can hold these references. The writers no longer allow them.
  it('tells another project about its team and its epic without the ID of the agent', async () => {
    const otherId = randomUUID();
    const [ownAgent, soleTeam, sharedTeam, editedTeam, epicId, statusId, otherProfile, config] =
      Array.from({ length: 8 }, () => randomUUID());
    const { id: agentId } = await createAgent('Foreign');
    const now = new Date().toISOString();
    const providerId = sqlite.prepare('SELECT id FROM providers').pluck().get();
    sqlite.exec(`
      INSERT INTO projects (id, name, description, root_path, created_at, updated_at)
      VALUES ('${otherId}', 'Other', NULL, '/tmp/other', '${now}', '${now}');
      INSERT INTO agent_profiles (id, project_id, name, created_at, updated_at)
      VALUES ('${otherProfile}', '${otherId}', 'Profile', '${now}', '${now}');
      INSERT INTO profile_provider_configs (id, profile_id, provider_id, name, position, created_at, updated_at)
      VALUES ('${config}', '${otherProfile}', '${providerId}', 'default', 0, '${now}', '${now}');
      INSERT INTO agents (id, project_id, profile_id, provider_config_id, name, created_at, updated_at)
      VALUES ('${ownAgent}', '${otherId}', '${otherProfile}', '${config}', 'Own', '${now}', '${now}');
      INSERT INTO statuses (id, project_id, label, color, position, created_at, updated_at)
      VALUES ('${statusId}', '${otherId}', 'New', '#000000', 0, '${now}', '${now}');
      INSERT INTO epics (id, project_id, title, status_id, agent_id, version, created_at, updated_at)
      VALUES ('${epicId}', '${otherId}', 'Epic', '${statusId}', '${agentId}', 1, '${now}', '${now}');
      INSERT INTO teams (id, project_id, name, max_members, max_concurrent_tasks, created_at, updated_at)
      VALUES ('${soleTeam}', '${otherId}', 'Sole', 5, 5, '${now}', '${now}'),
             ('${sharedTeam}', '${otherId}', 'Shared', 5, 5, '${now}', '${now}'),
             ('${editedTeam}', '${otherId}', 'Edited', 5, 5, '${now}', '${now}');
      INSERT INTO team_members (team_id, agent_id, created_at)
      VALUES ('${soleTeam}', '${agentId}', '${now}'), ('${sharedTeam}', '${agentId}', '${now}'),
             ('${sharedTeam}', '${ownAgent}', '${now}'), ('${editedTeam}', '${agentId}', '${now}'),
             ('${editedTeam}', '${ownAgent}', '${now}');
    `);
    const start = journal.readAfter(otherId, null, 0);

    await teams.updateTeam(editedTeam, { memberAgentIds: [ownAgent] });
    await lifecycle.delete(agentId, { actor });

    const { entries } = journal.readAfter(otherId, start.generation, start.head);
    const [edited, epic, ...others] = entries.map(({ seq: _seq, at: _at, ...entry }) => entry);
    expect(edited).toEqual(teamEntry(editedTeam, 'member_removed'));
    expect(epic).toEqual({
      kind: 'epic',
      code: 'edited',
      ref: epicId,
      trackId: null,
      counters: { edits: 1 },
    });
    expect(others).toHaveLength(2);
    expect(others).toEqual(
      expect.arrayContaining([
        teamEntry(soleTeam, 'deleted'),
        teamEntry(sharedTeam, 'member_removed'),
      ]),
    );
  });
});
