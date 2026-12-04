import { EventEmitter2 } from '@nestjs/event-emitter';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { SettingsService } from '../../settings/services/settings.service';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import { TeamsStore } from '../../teams/storage/teams.store';
import { readProjectTemplatePlanInputs } from './project-template-plan-reader';

// Real SQLite exercises changes to relationship tables that have no update timestamp.
describe('project template plan input fingerprint', () => {
  let database: ReturnType<typeof createTestDatabase>;
  let storage: LocalStorageService;
  let teams: TeamsStore;
  let settings: SettingsService;

  beforeEach(() => {
    database = createTestDatabase();
    storage = new LocalStorageService(database.db);
    teams = new TeamsStore(database.db);
    settings = new SettingsService(database.db, new EventEmitter2());
  });
  afterEach(() => database.sqlite.close());

  async function seed() {
    const project = await storage.createProject({
      name: 'Fingerprint target',
      rootPath: '/tmp/fingerprint-target',
      description: null,
      isTemplate: false,
    });
    const provider = await storage.createProvider({ name: 'claude' });
    const profile = await storage.createAgentProfile({ projectId: project.id, name: 'Builder' });
    const first = await storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId: provider.id,
      name: 'First',
      model: 'opus',
      options: null,
      env: null,
    });
    const second = await storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId: provider.id,
      name: 'Second',
      model: 'sonnet',
      options: null,
      env: null,
    });
    const agent = await storage.createAgent({
      name: 'Builder',
      projectId: project.id,
      profileId: profile.id,
      providerConfigId: first.id,
    });
    const team = await teams.createTeam({
      name: 'Building',
      projectId: project.id,
      memberAgentIds: [agent.id],
      profileIds: [profile.id],
      profileConfigSelections: [{ profileId: profile.id, configIds: [first.id] }],
    });
    const prompt = await storage.createPrompt({
      projectId: project.id,
      title: 'Start',
      content: 'Build',
      tags: [],
    });
    const tag = await storage.createTag({ projectId: project.id, name: 'new-tag' });

    return {
      projectId: project.id,
      profileId: profile.id,
      firstId: first.id,
      secondId: second.id,
      teamId: team.id,
      promptId: prompt.id,
      tagId: tag.id,
    };
  }

  type Fixture = Awaited<ReturnType<typeof seed>>;
  const mutations = {
    'a provider config model': ({ firstId }: Fixture) => {
      database.sqlite
        .prepare('UPDATE profile_provider_configs SET model = ? WHERE id = ?')
        .run('haiku', firstId);
    },
    'a team selection': async ({ teamId, profileId, secondId }: Fixture) => {
      await teams.updateTeam(teamId, {
        profileConfigSelections: [{ profileId, configIds: [secondId] }],
      });
    },
    'a prompt tag': ({ promptId, tagId }: Fixture) => {
      database.sqlite
        .prepare('INSERT INTO prompt_tags (prompt_id, tag_id, created_at) VALUES (?, ?, ?)')
        .run(promptId, tagId, new Date().toISOString());
    },
  };

  it.each(Object.entries(mutations))('changes when %s changes', async (_name, change) => {
    const fixture = await seed();
    const read = () =>
      readProjectTemplatePlanInputs(fixture.projectId, { storage, teams, settings });
    const before = read().fingerprint;

    await change(fixture);

    expect(read().fingerprint).not.toBe(before);
  });

  it('changes when a stored profile outside the project links to a prompt in the project', async () => {
    const { projectId, promptId } = await seed();
    const other = await storage.createProject({
      name: 'Other',
      rootPath: '/tmp/fingerprint-other',
      description: null,
      isTemplate: false,
    });
    const profile = await storage.createAgentProfile({ projectId: other.id, name: 'Reader' });
    const read = () => readProjectTemplatePlanInputs(projectId, { storage, teams, settings });
    const before = read().fingerprint;

    // Replica snapshots can contain links to prompts outside the profile's project.
    database.sqlite
      .prepare(
        'INSERT INTO agent_profile_prompts (profile_id, prompt_id, created_at) VALUES (?, ?, ?)',
      )
      .run(profile.id, promptId, '2026-01-01T00:00:00.000Z');

    expect(read().fingerprint).not.toBe(before);
  });

  it('is stable across reads and settings changes for another project', async () => {
    const { projectId } = await seed();
    const read = () => readProjectTemplatePlanInputs(projectId, { storage, teams, settings });
    const before = read().fingerprint;
    expect(read().fingerprint).toBe(before);

    const other = await storage.createProject({
      name: 'Other',
      rootPath: '/tmp/fingerprint-other',
      description: null,
      isTemplate: false,
    });
    await settings.setProjectActivePreset(other.id, 'Other preset');

    expect(read().fingerprint).toBe(before);
  });
});
