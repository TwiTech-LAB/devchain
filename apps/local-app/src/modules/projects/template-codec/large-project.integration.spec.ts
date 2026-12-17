import { ExportSchema } from '@devchain/shared';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { SettingsService } from '../../settings/services/settings.service';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import { TeamsStore } from '../../teams/storage/teams.store';
import { selectProfilesForFamilies } from '../helpers/profile-mapping.helpers';
import { exportProjectWithHelper } from '../helpers/project-export';
import { readProjectTemplatePlanInputs } from '../helpers/project-template-plan-reader';
import { slugify } from '../helpers/template-file.helpers';
import { teamsCodec } from './codecs/teams.codec';
import { vaultAccessCodec } from './codecs/vault-access.codec';
import { ImportContext } from './import-context';
import { SyncSectionOperations } from './section-program';

// Exercise the former 10,000-row limits with real SQLite reads. The backup API
// tests cover the full restore with small projects, including recreated IDs.
describe('Large project templates', () => {
  const count = 10_001;
  const timestamp = '2026-01-01T00:00:00.000Z';
  const series =
    'WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < @count)';
  let database: ReturnType<typeof createTestDatabase>;
  let storage: LocalStorageService;
  let teams: TeamsStore;
  let settings: SettingsService;
  let projectId: string;

  beforeEach(async () => {
    database = createTestDatabase();
    storage = new LocalStorageService(database.db);
    teams = new TeamsStore(database.db);
    settings = new SettingsService(database.db, new EventEmitter2());
    const project = await storage.createProject({
      name: 'Large project',
      rootPath: '/tmp/large-project',
      description: null,
      isTemplate: false,
    });
    projectId = project.id;
  });

  afterEach(() => database.sqlite.close());

  async function seedWorker() {
    const provider = await storage.createProvider({ name: 'codex' });
    const profile = await storage.createAgentProfile({ projectId, name: 'Worker profile' });
    const config = await storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId: provider.id,
      name: 'Default',
      options: null,
      env: null,
    });
    return storage.createAgent({
      projectId,
      profileId: profile.id,
      providerConfigId: config.id,
      name: 'Worker',
    });
  }

  async function exportProject() {
    const snapshot = await exportProjectWithHelper(projectId, undefined, {
      storage,
      settings,
      slugify,
      teamsService: teams,
    });
    return ExportSchema.parse(snapshot);
  }

  function readRestoreInputs() {
    return readProjectTemplatePlanInputs(projectId, { storage, teams, settings }).data;
  }

  it('exports agent 10,001 and restores the agent as team member and lead', async () => {
    const worker = await seedWorker();
    const insertAgents = database.sqlite.prepare(`
      ${series}
      INSERT INTO agents (id, project_id, profile_id, provider_config_id, name, created_at, updated_at)
      SELECT printf('a0000000-0000-4000-8000-%012d', i), @projectId, @profileId, @configId,
             'Worker ' || i, @timestamp, @timestamp FROM seq
    `);
    insertAgents.run({
      count: count - 1,
      projectId,
      profileId: worker.profileId,
      configId: worker.providerConfigId,
      timestamp,
    });

    // Select the boundary through the same list order used to resolve team members.
    const [lead] = storage.listAgentsSync(projectId, 'main', { offset: count - 1, limit: 1 }).items;
    await teams.createTeam({
      projectId,
      name: 'Boundary team',
      memberAgentIds: [lead.id],
      teamLeadAgentId: lead.id,
    });
    const snapshot = await exportProject();
    expect(snapshot.agents).toHaveLength(count);
    expect(snapshot.agents?.map(({ name }) => name)).toContain(lead.name);
    expect(readRestoreInputs().agents.items).toHaveLength(count);

    const context = new ImportContext(
      {
        selectedProfilesByFamily: selectProfilesForFamilies([], [], undefined, new Map()),
        profileIdMap: {},
        configLookupMap: new Map(),
      },
      ['agentsPersisted'],
    );
    const apply = teamsCodec.plan(snapshot.teams, context, 'replace', {});
    await storage.runInSyncTransaction(() => {
      teams.deleteTeamsByProjectInTransaction(projectId);
      apply(context, new SyncSectionOperations({ projectId, storage, teamsService: teams }));
    });

    const [team] = teams.listTeamsSync(projectId, 'main').items;
    expect(teams.getTeamSync(team.id)).toMatchObject({
      teamLeadAgentId: lead.id,
      members: [{ agentId: lead.id }],
    });
  }, 30_000);

  it('restores Vault access for a family that only profile 10,001 has', async () => {
    const provider = await storage.createProvider({ name: 'codex' });
    const insertProfiles = database.sqlite.prepare(`
      ${series}
      INSERT INTO agent_profiles (id, project_id, name, created_at, updated_at)
      SELECT printf('d0000000-0000-4000-8000-%012d', i), @projectId, 'Profile ' || i,
             @timestamp, @timestamp FROM seq
    `);
    insertProfiles.run({ count, projectId, timestamp });
    const insertConfigs = database.sqlite.prepare(`
      INSERT INTO profile_provider_configs (id, profile_id, provider_id, name, created_at, updated_at)
      SELECT printf('e0000000-0000-4000-8000-%012d', rowid), id, @providerId, 'Default',
             @timestamp, @timestamp FROM agent_profiles WHERE project_id = @projectId
    `);
    insertConfigs.run({ projectId, providerId: provider.id, timestamp });

    // Each profile has one fixed config. Read them once for export and planning
    // so the two passes avoid 20,002 unrelated provider lookups.
    const configs = await storage.listAllProfileProviderConfigs();
    const byProfile = new Map(configs.map((config) => [config.profileId, [config]]));
    storage.listProfileProviderConfigsByProfileSync = (id) => byProfile.get(id) ?? [];
    storage.listProfileProviderConfigsByProfile = async (id) => byProfile.get(id) ?? [];

    const familySlug = 'boundary-family';
    const [last] = storage.listAgentProfilesSync({ projectId, offset: count - 1, limit: 1 }).items;
    await storage.updateAgentProfile(last.id, { familySlug });
    await storage.setVaultFamilyAccess(projectId, { mode: 'families', familySlugs: [familySlug] });
    const snapshot = await exportProject();
    expect(snapshot.profiles).toHaveLength(count);
    expect(snapshot.profiles.find(({ id }) => id === last.id)).toMatchObject({ familySlug });
    expect(readRestoreInputs().profiles.items).toHaveLength(count);

    // Apply just the access section against the profiles already in SQLite.
    const context = new ImportContext({}, ['profilesPersisted']);
    const apply = vaultAccessCodec.plan(snapshot.vaultAccess, context, 'replace', {});
    await storage.runInSyncTransaction(() => {
      storage.setVaultFamilyAccessInTransaction(projectId, { mode: 'none' });
      apply(context, new SyncSectionOperations({ projectId, storage }));
    });

    expect(storage.listVaultFamilyAccessSync({ projectId })).toMatchObject([
      { familySlug, familyMatched: true },
    ]);
  }, 30_000);

  it('includes all 10,001 teams in the backup and restore plan', async () => {
    const worker = await seedWorker();
    const insertTeams = database.sqlite.prepare(`
      ${series}
      INSERT INTO teams (id, project_id, name, created_at, updated_at)
      SELECT printf('b0000000-0000-4000-8000-%012d', i), @projectId, 'Team ' || i,
             @timestamp, @timestamp FROM seq
    `);
    insertTeams.run({ count, projectId, timestamp });
    const insertMembers = database.sqlite.prepare(`
      INSERT INTO team_members (team_id, agent_id, created_at)
      SELECT id, @agentId, @timestamp FROM teams WHERE project_id = @projectId
    `);
    insertMembers.run({ projectId, agentId: worker.id, timestamp });

    const snapshot = await exportProject();
    expect(snapshot.teams).toHaveLength(count);
    expect(readRestoreInputs().teams).toHaveLength(count);
    expect(snapshot.teams?.map(({ name }) => name)).toEqual(
      Array.from({ length: count }, (_, i) => `Team ${i + 1}`),
    );
    expect(snapshot.teams?.at(-1)?.memberAgentNames).toEqual([worker.name]);
  }, 30_000);

  it('includes all 10,001 scheduled epics in the backup and restore plan', async () => {
    const insertSchedules = database.sqlite.prepare(`
      ${series}
      INSERT INTO scheduled_epics (id, project_id, name, created_at, updated_at,
                                   cron_expression, timezone, enabled, title_template)
      SELECT printf('c0000000-0000-4000-8000-%012d', i), @projectId, 'Schedule ' || i,
             @timestamp, @timestamp, '0 0 * * *', 'UTC', 0, 'Saved scheduled epic' FROM seq
    `);
    insertSchedules.run({ count, projectId, timestamp });

    const snapshot = await exportProject();
    expect(snapshot.scheduledEpics).toHaveLength(count);
    expect(readRestoreInputs().scheduledEpics.items).toHaveLength(count);
    expect(snapshot.scheduledEpics?.map(({ name }) => name)).toEqual(
      Array.from({ length: count }, (_, i) => `Schedule ${i + 1}`),
    );
  }, 30_000);
});
