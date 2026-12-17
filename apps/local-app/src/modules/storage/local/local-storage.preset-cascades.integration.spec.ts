import { holdTransactionAdmission } from '../../../common/test/transaction-admission.helper';
import { randomUUID } from 'node:crypto';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { ProjectFreezeService } from '../../remotes/host/project-freeze.service';
import { PresetSettingsDelegate } from '../../settings/local/delegates/preset-settings.delegate';
import { writeProjectPresetsMap } from '../../settings/local/project-preset-references';
import { TeamsStore } from '../../teams/storage/teams.store';
import { ProjectWriteGate } from '../write-gate/project-write-gate';
import { LocalStorageService } from './local-storage.service';
import { createTrackInput } from '../../../../test/factories/track';

const frozenAt = '2026-11-29T12:00:00.000Z';
const preset = {
  name: 'Setup',
  agentConfigs: [{ agentName: 'Coder1', providerConfigName: 'Default' }],
  teamConfigs: [
    {
      teamName: 'Builders',
      profileSelections: [{ profileName: 'Coder', configNames: ['Default'] }],
    },
  ],
};

// Real SQLite provides the FIFO admission, rollback, and relationships these writers depend on.
describe('Preset cascade storage transactions', () => {
  let database: ReturnType<typeof createTestDatabase>;
  let gate: ProjectWriteGate;
  let freeze: ProjectFreezeService;
  let storage: LocalStorageService;
  let teams: TeamsStore;
  let presets: PresetSettingsDelegate;
  let providerId: string;

  beforeEach(async () => {
    database = createTestDatabase();
    gate = new ProjectWriteGate();
    storage = new LocalStorageService(database.db, undefined, undefined, gate);
    freeze = new ProjectFreezeService(storage, gate);
    teams = new TeamsStore(database.db, gate);
    presets = new PresetSettingsDelegate({ sqlite: database.sqlite, gate });
    providerId = (await storage.createProvider({ name: 'test-provider' })).id;
  });

  afterEach(() => database.sqlite.close());

  async function seed(name: string) {
    const project = await storage.createProject({
      name,
      rootPath: `/tmp/${name}`,
      description: null,
      isTemplate: false,
    });
    const profile = await storage.createAgentProfile({ projectId: project.id, name: 'Coder' });
    const config = await storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId,
      name: 'Default',
      options: null,
      env: null,
    });
    const agent = await storage.createAgent({
      projectId: project.id,
      name: 'Coder1',
      profileId: profile.id,
      providerConfigId: config.id,
    });
    const team = await teams.createTeam({
      projectId: project.id,
      name: 'Builders',
      memberAgentIds: [agent.id],
      profileIds: [profile.id],
      profileConfigSelections: [{ profileId: profile.id, configIds: [config.id] }],
    });
    await presets.setProjectPresets(project.id, [preset]);
    return { project, profile, config, agent, team };
  }

  function snapshot() {
    return [
      'agents',
      'teams',
      'team_members',
      'team_profiles',
      'team_profile_configs',
      'agent_profiles',
      'profile_provider_configs',
      'settings',
    ].map((table) => database.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  }

  type Fixture = Awaited<ReturnType<typeof seed>>;
  type Writer = () => Promise<unknown>;

  it.each<[string, (seeded: Fixture) => Writer | Promise<Writer>]>([
    [
      'agent rename',
      ({ agent }) =>
        () =>
          storage.updateAgent(agent.id, { name: 'Renamed' }),
    ],
    [
      'agent delete',
      ({ agent }) =>
        () =>
          storage.deleteAgent(agent.id, { presets: 'remove' }),
    ],
    [
      'team rename',
      ({ team }) =>
        () =>
          teams.updateTeam(team.id, { name: 'Renamed' }),
    ],
    [
      'team disband',
      ({ team }) =>
        () =>
          teams.deleteTeam(team.id),
    ],
    [
      'profile rename',
      ({ profile }) =>
        () =>
          storage.updateAgentProfile(profile.id, { name: 'Renamed' }),
    ],
    [
      'local config rename',
      ({ config }) =>
        () =>
          storage.updateProfileProviderConfig(config.id, { name: 'Renamed' }),
    ],
    [
      'global config rename',
      async (seeded) => {
        const config = await seedGlobalProfile([seeded]);
        await presets.setProjectPresets(seeded.project.id, [legacyPreset]);
        return () => storage.updateProfileProviderConfig(config.id, { name: 'Renamed' });
      },
    ],
  ])('refuses a queued %s when a freeze commits first', async (name, prepareWrite) => {
    const seeded = await seed(name);
    const write = await prepareWrite(seeded);
    const before = snapshot();
    const { held, release } = holdTransactionAdmission(database.sqlite);

    try {
      const frozen = freeze.freeze(seeded.project.id);
      const refused = expect(write()).rejects.toMatchObject({
        statusCode: 423,
        code: 'PROJECT_FROZEN',
      });
      release();
      const [durableFreeze] = await Promise.all([frozen, refused]);
      expect(await storage.listFrozenProjects()).toEqual([durableFreeze]);
    } finally {
      release();
      await held;
    }

    expect(snapshot()).toEqual(before);
  });

  it.each(['keep', 'remove'] as const)(
    'auto-disbands the last member with presets=%s',
    async (mode) => {
      const { project, agent, team } = await seed('Disband');
      const settingsRow = database.sqlite.prepare(
        "SELECT * FROM settings WHERE key = 'projectPresets'",
      );
      const before = settingsRow.get();

      await storage.deleteAgent(agent.id, { presets: mode });

      expect(await teams.getTeam(team.id)).toBeNull();
      if (mode === 'keep') {
        expect(settingsRow.get()).toEqual(before);
      } else {
        expect(presets.getProjectPresets(project.id)).toEqual([
          { ...preset, agentConfigs: [], teamConfigs: [] },
        ]);
      }
    },
  );

  it('rejects a whitespace-only config rename before changing the config or its presets', async () => {
    const { config } = await seed('Blank config');
    const before = snapshot();

    await expect(
      storage.updateProfileProviderConfig(config.id, { name: ' \t ', description: 'Changed' }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'validation_error' });
    expect(snapshot()).toEqual(before);
  });

  function createTrack(projectId: string) {
    return storage.createTrack(createTrackInput(projectId));
  }

  it('leaves the Main preset unchanged when a config of a track agent with the same name is renamed', async () => {
    const { project } = await seed('Track roster');
    const trackProfile = await storage.createAgentProfile({
      projectId: project.id,
      name: 'Track coder',
    });
    const trackConfig = await storage.createProfileProviderConfig({
      profileId: trackProfile.id,
      providerId,
      name: 'Default',
      options: null,
      env: null,
    });
    const track = await createTrack(project.id);
    await storage.createAgent({
      projectId: project.id,
      trackId: track.id,
      name: 'Coder1',
      profileId: trackProfile.id,
      providerConfigId: trackConfig.id,
    });

    await storage.updateProfileProviderConfig(trackConfig.id, { name: 'Track only' });

    expect(presets.getProjectPresets(project.id)).toEqual([preset]);
  });

  describe('team selections for profiles with the same name key', () => {
    async function seedCaseVariants() {
      const seeded = await seed('Case variants');
      const other = await storage.createAgentProfile({
        projectId: seeded.project.id,
        name: 'coder',
      });
      const otherConfig = await storage.createProfileProviderConfig({
        profileId: other.id,
        providerId,
        name: 'Default',
        options: null,
        env: null,
      });
      await storage.createProfileProviderConfig({
        profileId: other.id,
        providerId,
        name: 'Fast',
        options: null,
        env: null,
      });
      await teams.updateTeam(seeded.team.id, {
        profileIds: [other.id],
        profileConfigSelections: [{ profileId: other.id, configIds: [otherConfig.id] }],
      });
      return { ...seeded, other };
    }

    type Rename = 'profile' | 'config';
    function rename(kind: Rename, { profile, config }: Fixture): Promise<{ name: string }> {
      return kind === 'profile'
        ? storage.updateAgentProfile(profile.id, { name: 'Other profile' })
        : storage.updateProfileProviderConfig(config.id, { name: 'Fast' });
    }

    const kinds = ['profile', 'config'] as const;
    const selection = { profileName: 'coder', configNames: ['Default'] };
    const teamEntry = { teamName: 'Builders', profileSelections: [selection] };
    const saved = { name: 'Setup', agentConfigs: [], teamConfigs: [teamEntry] };

    it.each(kinds)('preserves the linked profile on an unlinked %s rename', async (kind) => {
      const seeded = await seedCaseVariants();
      await presets.setProjectPresets(seeded.project.id, [saved]);
      const settingsRow = database.sqlite.prepare(
        "SELECT * FROM settings WHERE key = 'projectPresets'",
      );
      const before = settingsRow.get();

      await expect(rename(kind, seeded)).resolves.toMatchObject({
        name: kind === 'profile' ? 'Other profile' : 'Fast',
      });
      expect(settingsRow.get()).toEqual(before);
    });

    it.each(kinds)(
      'resolves the Main team on a %s rename when a track has a team with the same name',
      async (kind) => {
        const seeded = await seed('Track team copy');
        const { project, profile } = seeded;
        await storage.createAgentProfile({ projectId: project.id, name: 'coder' });
        const track = await createTrack(project.id);
        await teams.createTeam({
          projectId: project.id,
          trackId: track.id,
          name: 'Builders',
          memberAgentIds: [],
          profileIds: [profile.id],
        });
        const ambiguous = { ...selection, profileName: ' CODER ' };
        await presets.setProjectPresets(project.id, [
          { ...saved, teamConfigs: [{ teamName: 'Builders', profileSelections: [ambiguous] }] },
        ]);

        await (kind === 'profile'
          ? storage.updateAgentProfile(profile.id, { name: 'Other profile' })
          : storage.updateProfileProviderConfig(seeded.config.id, { name: 'Fast' }));

        expect(presets.getProjectPresets(project.id)).toEqual([
          {
            ...saved,
            teamConfigs: [
              {
                teamName: 'Builders',
                profileSelections: [
                  kind === 'profile'
                    ? { ...ambiguous, profileName: 'Other profile' }
                    : { ...ambiguous, configNames: ['Fast'] },
                ],
              },
            ],
          },
        ]);
      },
    );

    it.each(kinds)('resolves team links and exact selections on a %s rename', async (kind) => {
      const seeded = await seedCaseVariants();
      const { project, team, profile, other } = seeded;
      await teams.updateTeam(team.id, { profileIds: [profile.id, other.id] });
      const upperOnly = await teams.createTeam({
        projectId: project.id,
        name: 'Single link',
        memberAgentIds: [],
        profileIds: [profile.id],
      });
      const neither = await teams.createTeam({
        projectId: project.id,
        name: 'No link',
        memberAgentIds: [],
      });
      const exact = { ...selection, profileName: ' Coder ' };
      const lower = { ...selection, profileName: ' coder ' };
      const ambiguous = { ...selection, profileName: ' CODER ' };
      const unowned = [neither.name, 'Missing team'].map((teamName) => ({
        teamName,
        profileSelections: [exact],
      }));
      const singleLink = { teamName: upperOnly.name, profileSelections: [ambiguous] };
      const bothLinks = {
        teamName: ' BUILDERS ',
        profileSelections: [exact, lower, ambiguous],
      };
      await presets.setProjectPresets(project.id, [
        { ...saved, teamConfigs: [bothLinks, singleLink, ...unowned] },
      ]);

      await rename(kind, seeded);

      const renamed = (entry: typeof selection) =>
        kind === 'profile'
          ? { ...entry, profileName: 'Other profile' }
          : { ...entry, configNames: ['Fast'] };
      expect(presets.getProjectPresets(project.id)).toEqual([
        {
          ...saved,
          teamConfigs: [
            { ...bothLinks, profileSelections: [renamed(exact), lower, ambiguous] },
            { ...singleLink, profileSelections: [renamed(ambiguous)] },
            ...unowned,
          ],
        },
      ]);
    });

    it.each(kinds.flatMap((kind) => [true, false].map((owned) => [kind, owned] as const)))(
      'rejects unreadable %s selections only when owned (owned=%s)',
      async (kind, owned) => {
        const seeded = await seedCaseVariants();
        const { project, team, profile, other } = seeded;
        await teams.updateTeam(team.id, { profileIds: [profile.id, other.id] });
        writeProjectPresetsMap(database.sqlite, {
          [project.id]: [
            {
              ...saved,
              teamConfigs: {
                first: {
                  teamName: ' BUILDERS ',
                  profileSelections: {
                    first: { ...selection, profileName: owned ? ' Coder ' : ' CODER ' },
                    second: { ...selection, profileName: ['Coder', 'coder'] },
                  },
                },
              },
            },
          ],
        });
        const settingsRow = database.sqlite.prepare(
          "SELECT * FROM settings WHERE key = 'projectPresets'",
        );
        const before = settingsRow.get();
        const operation = rename(kind, seeded);

        if (owned) {
          await expect(operation).rejects.toMatchObject({ code: 'PRESET_REFERENCE_UNREADABLE' });
        } else {
          await expect(operation).resolves.toMatchObject({
            name: kind === 'profile' ? 'Other profile' : 'Fast',
          });
        }
        expect(settingsRow.get()).toEqual(before);
      },
    );
  });

  async function seedGlobalProfile(projects: readonly Fixture[]) {
    const profile = await storage.createAgentProfile({ name: 'Coder' });
    const config = await storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId,
      name: 'Default',
      options: null,
      env: null,
    });
    const insert = database.sqlite.prepare(
      `INSERT INTO agents
        (id, project_id, profile_id, provider_config_id, name, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Legacy', ?, ?)`,
    );
    for (const { project } of projects) {
      insert.run(randomUUID(), project.id, profile.id, config.id, frozenAt, frozenAt);
    }
    return config;
  }

  const legacyReference = { agentName: 'Legacy', providerConfigName: 'Default' };
  const legacyPreset = { ...preset, agentConfigs: [...preset.agentConfigs, legacyReference] };

  it('refuses an unreferenced global config rename until the presets map is repaired', async () => {
    const { project } = await seed('Frozen unrelated project');
    const config = await seedGlobalProfile([]);
    gate.markFrozen(project.id, frozenAt);

    const settingRow = database.sqlite.prepare(
      "SELECT * FROM settings WHERE key = 'projectPresets'",
    );
    const setValue = database.sqlite.prepare(
      "UPDATE settings SET value = ? WHERE key = 'projectPresets'",
    );
    const { value: healthyValue } = settingRow.get() as { value: string };
    setValue.run('{');
    const before = snapshot();
    const rename = { name: 'Renamed global config' };

    await expect(storage.updateProfileProviderConfig(config.id, rename)).rejects.toMatchObject({
      statusCode: 400,
      code: 'PRESETS_UNREADABLE',
    });
    expect(snapshot()).toEqual(before);

    setValue.run(healthyValue);
    const repaired = settingRow.get();
    database.sqlite.exec(`
      CREATE TRIGGER refuse_preset_update BEFORE UPDATE ON settings WHEN OLD.key = 'projectPresets'
      BEGIN SELECT RAISE(ABORT, 'unexpected preset write'); END;
    `);

    await expect(storage.updateProfileProviderConfig(config.id, rename)).resolves.toMatchObject(
      rename,
    );
    await expect(storage.getProfileProviderConfig(config.id)).resolves.toMatchObject(rename);
    expect(settingRow.get()).toEqual(repaired);
  });

  it('renames the legacy global agent reference and leaves same-name local selections and frozen unreferenced projects intact', async () => {
    const writable = await seed('Writable');
    const alsoWritable = await seed('Also writable');
    const frozen = await seed('Frozen');
    const config = await seedGlobalProfile([writable, alsoWritable, frozen]);
    for (const { project } of [writable, alsoWritable]) {
      await presets.setProjectPresets(project.id, [legacyPreset]);
    }
    gate.markFrozen(frozen.project.id, frozenAt);

    await expect(
      storage.updateProfileProviderConfig(config.id, { name: 'Global default' }),
    ).resolves.toMatchObject({ name: 'Global default' });

    const renamed = [
      {
        ...legacyPreset,
        agentConfigs: [
          ...preset.agentConfigs,
          { ...legacyReference, providerConfigName: 'Global default' },
        ],
      },
    ];
    for (const { project } of [writable, alsoWritable]) {
      expect(presets.getProjectPresets(project.id)).toEqual(renamed);
    }
    expect(presets.getProjectPresets(frozen.project.id)).toEqual([preset]);
  });

  it.each([
    ['a readable reference', 'Default', 'Changed'],
    ['an unreadable reference', ['Default'], 'Changed'],
    ['a reference already using the requested casing', 'default', 'default'],
  ] as const)(
    'refuses a global rename when a frozen project holds %s',
    async (_shape, providerConfigName, newName) => {
      const writable = await seed('Writable');
      const frozen = await seed('Frozen');
      const config = await seedGlobalProfile([writable, frozen]);
      writeProjectPresetsMap(database.sqlite, {
        [writable.project.id]: [legacyPreset],
        [frozen.project.id]: [
          {
            ...legacyPreset,
            agentConfigs: [{ ...legacyReference, providerConfigName }],
          },
        ],
      });
      gate.markFrozen(frozen.project.id, frozenAt);
      const before = snapshot();

      await expect(
        storage.updateProfileProviderConfig(config.id, { name: newName }),
      ).rejects.toMatchObject({ statusCode: 423, code: 'PROJECT_FROZEN' });
      expect(snapshot()).toEqual(before);
    },
  );

  // A project value that is not a list (one preset object from a replica) still names the config.
  it.each([
    { frozen: true, expected: { statusCode: 423, code: 'PROJECT_FROZEN' } },
    { frozen: false, expected: { statusCode: 400, code: 'PRESET_REFERENCE_UNREADABLE' } },
  ])(
    'refuses a global rename when a project value that is not a list names the config (frozen=$frozen)',
    async ({ frozen: isFrozen, expected }) => {
      const writable = await seed('Writable');
      const target = await seed('Target');
      const config = await seedGlobalProfile([writable, target]);
      writeProjectPresetsMap(database.sqlite, {
        [writable.project.id]: [legacyPreset],
        [target.project.id]: legacyPreset as unknown as unknown[],
      });
      if (isFrozen) gate.markFrozen(target.project.id, frozenAt);
      const before = snapshot();

      await expect(
        storage.updateProfileProviderConfig(config.id, { name: 'Changed' }),
      ).rejects.toMatchObject(expected);
      expect(snapshot()).toEqual(before);
    },
  );

  it('renames a global config when a frozen project value that is not a list does not name it', async () => {
    const writable = await seed('Writable');
    const frozen = await seed('Frozen');
    const config = await seedGlobalProfile([writable, frozen]);
    const unrelated = {
      name: 'Unrelated',
      agentConfigs: [{ agentName: 'Other', providerConfigName: 'Default' }],
    };
    writeProjectPresetsMap(database.sqlite, {
      [writable.project.id]: [legacyPreset],
      [frozen.project.id]: unrelated as unknown as unknown[],
    });
    gate.markFrozen(frozen.project.id, frozenAt);

    await expect(
      storage.updateProfileProviderConfig(config.id, { name: 'Changed' }),
    ).resolves.toMatchObject({ name: 'Changed' });
    expect(presets.getProjectPresets(writable.project.id)).toEqual([
      {
        ...legacyPreset,
        agentConfigs: [
          ...preset.agentConfigs,
          { ...legacyReference, providerConfigName: 'Changed' },
        ],
      },
    ]);
  });
});
