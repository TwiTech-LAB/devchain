import type Database from 'better-sqlite3';
import { ValidationError } from '../../../common/errors/error-types';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import {
  removeAgentFromProjectPresets,
  removeTeamFromProjectPresets,
  renameAgentInProjectPresets,
  renameProfileInProjectPresets,
  renameProviderConfigInProjectPresets,
  renameTeamInProjectPresets,
} from './project-preset-references';

// Raw SQLite exposes malformed stored rows and changes that schema-based reads would hide.
describe('Project preset reference cascades', () => {
  const projectId = 'project';
  const otherProjectId = 'other-project';
  const coderProfile = { id: 'profile-coder', name: 'Coder' };
  let sqlite: Database.Database;

  beforeEach(() => {
    sqlite = createTestDatabase().sqlite;
  });

  afterEach(() => sqlite.close());

  function seedRaw(value: string): void {
    sqlite
      .prepare(
        `INSERT INTO settings (id, key, value, created_at, updated_at)
         VALUES ('preset-setting', 'projectPresets', ?, datetime('now'), datetime('now'))`,
      )
      .run(value);
  }

  function seed(presets: Record<string, unknown[]>): void {
    seedRaw(JSON.stringify(presets));
  }

  function readRaw(): string {
    const row = sqlite.prepare("SELECT value FROM settings WHERE key = 'projectPresets'").get() as {
      value: string;
    };
    return row.value;
  }

  function read(): unknown {
    return JSON.parse(readRaw());
  }

  describe('parsed presets', () => {
    const builderSelection = { profileName: ' CODER ', configNames: [' CONFIG1 ', 'Other'] };
    const reviewerSelection = { profileName: 'Reviewer', configNames: ['Config1'] };
    const builders = {
      teamName: ' BUILDERS ',
      profileSelections: [builderSelection, reviewerSelection],
    };
    const reviewers = { teamName: 'Reviewers', profileSelections: [] };
    const coders = { ...builders, teamName: 'Coders' };
    const original = {
      name: 'Team setup',
      description: 'Kept during cascades',
      origin: 'user',
      agentConfigs: [
        { agentName: ' Coder1 ', providerConfigName: 'Config1', effortOverride: 'high' },
        { agentName: 'Reviewer1', providerConfigName: 'Config1', modelOverride: 'opus' },
      ],
      teamConfigs: [builders, reviewers],
    };
    const configRename = {
      profile: coderProfile,
      oldName: 'Config1',
      newName: 'Config2',
    };
    const configRenamed = {
      ...builders,
      profileSelections: [
        { ...builderSelection, configNames: ['Config2', 'Other'] },
        reviewerSelection,
      ],
    };

    // SQLite verifies each cascade preserves the rest of the persisted preset.
    it.each([
      {
        rule: 'config rename updates agent and team references for the matching profile',
        stored: original,
        cascade: () =>
          renameProviderConfigInProjectPresets(sqlite, projectId, {
            ...configRename,
            agentNames: ['Coder1'],
          }),
        expected: {
          ...original,
          agentConfigs: [
            { ...original.agentConfigs[0], providerConfigName: 'Config2' },
            original.agentConfigs[1],
          ],
          teamConfigs: [configRenamed, reviewers],
        },
      },
      {
        rule: 'config rename updates team references when no agents use the profile',
        stored: original,
        cascade: () =>
          renameProviderConfigInProjectPresets(sqlite, projectId, {
            ...configRename,
            agentNames: [],
          }),
        expected: { ...original, teamConfigs: [configRenamed, reviewers] },
      },
      {
        rule: 'config rename writes a case-only change and keeps agent overrides',
        stored: original,
        cascade: () =>
          renameProviderConfigInProjectPresets(sqlite, projectId, {
            oldName: 'Config1',
            newName: 'config1',
            agentNames: ['Coder1'],
          }),
        expected: {
          ...original,
          agentConfigs: [
            { ...original.agentConfigs[0], providerConfigName: 'config1' },
            original.agentConfigs[1],
          ],
        },
      },
      {
        rule: 'team rename updates the matching entry',
        stored: original,
        cascade: () => renameTeamInProjectPresets(sqlite, projectId, 'Builders', 'Coders'),
        expected: { ...original, teamConfigs: [coders, reviewers] },
      },
      {
        rule: 'team rename keeps the first source entry when the destination already exists',
        stored: {
          ...original,
          teamConfigs: [
            { teamName: ' CODERS ', profileSelections: [] },
            builders,
            { teamName: 'builders', profileSelections: [] },
            reviewers,
          ],
        },
        cascade: () => renameTeamInProjectPresets(sqlite, projectId, 'Builders', 'Coders'),
        expected: { ...original, teamConfigs: [coders, reviewers] },
      },
      {
        rule: 'agent rename updates the matching entry',
        stored: original,
        cascade: () => renameAgentInProjectPresets(sqlite, projectId, 'Coder1', 'Builder1'),
        expected: {
          ...original,
          agentConfigs: [
            { ...original.agentConfigs[0], agentName: 'Builder1' },
            original.agentConfigs[1],
          ],
        },
      },
      {
        rule: 'agent removal drops each matching entry',
        stored: original,
        cascade: () => removeAgentFromProjectPresets(sqlite, projectId, 'Coder1'),
        expected: { ...original, agentConfigs: [original.agentConfigs[1]] },
      },
      {
        rule: 'agent rename keeps the first source entry when the destination already exists',
        stored: {
          ...original,
          agentConfigs: [
            { agentName: ' BUILDER1 ', providerConfigName: 'Other' },
            ...original.agentConfigs,
            { agentName: 'coder1', providerConfigName: 'Other' },
          ],
        },
        cascade: () => renameAgentInProjectPresets(sqlite, projectId, 'Coder1', 'Builder1'),
        expected: {
          ...original,
          agentConfigs: [
            { ...original.agentConfigs[0], agentName: 'Builder1' },
            original.agentConfigs[1],
          ],
        },
      },
      {
        rule: 'team disband removes all matching entries',
        stored: { ...original, teamConfigs: [builders, reviewers, { ...builders }] },
        cascade: () => removeTeamFromProjectPresets(sqlite, projectId, 'Builders'),
        expected: { ...original, teamConfigs: [reviewers] },
      },
      {
        rule: 'profile rename updates the matching selection',
        stored: original,
        cascade: () => renameProfileInProjectPresets(sqlite, projectId, coderProfile, 'Developer'),
        expected: {
          ...original,
          teamConfigs: [
            {
              ...builders,
              profileSelections: [
                { ...builderSelection, profileName: 'Developer' },
                reviewerSelection,
              ],
            },
            reviewers,
          ],
        },
      },
    ])('$rule', ({ stored, cascade, expected }) => {
      const sibling = { name: 'Other preset', agentConfigs: [] };
      seed({ [projectId]: [stored, sibling], [otherProjectId]: [stored] });

      sqlite.transaction(cascade)();

      expect(read()).toEqual({ [projectId]: [expected, sibling], [otherProjectId]: [stored] });
    });
  });

  describe('unparsed presets', () => {
    const agent = {
      agentName: ' Coder1 ',
      providerConfigName: ' default ',
      modelOverride: 'model',
      extra: true,
    };
    const unrelatedAgent = { agentName: 'Reviewer', providerConfigName: { name: 'Default' } };
    const selection = { profileName: ' Coder ', configNames: [' default ', null, 'Other'] };
    const unrelatedProfile = { profileName: 'Reviewer', configNames: { name: 'Default' } };
    const team = { teamName: ' Builders ', profileSelections: [selection, unrelatedProfile, 123] };
    const preset = {
      name: 'Imported',
      origin: 'user',
      extra: { description: 'kept' },
      agentConfigs: [null, agent, unrelatedAgent],
      teamConfigs: [team, { teamName: 'Reviewers', profileSelections: [] }],
    };

    function renameConfig() {
      return renameProviderConfigInProjectPresets(sqlite, projectId, {
        oldName: 'Default',
        newName: '  New config  ',
        agentNames: ['Coder1'],
        profile: coderProfile,
      });
    }

    it.each([
      {
        rule: 'team rename',
        cascade: () => renameTeamInProjectPresets(sqlite, projectId, 'Builders', 'Coders'),
        expected: {
          ...preset,
          teamConfigs: [{ ...team, teamName: 'Coders' }, preset.teamConfigs[1]],
        },
      },
      {
        rule: 'team removal',
        cascade: () => removeTeamFromProjectPresets(sqlite, projectId, 'Builders'),
        expected: { ...preset, teamConfigs: [preset.teamConfigs[1]] },
      },
      {
        rule: 'profile rename',
        cascade: () => renameProfileInProjectPresets(sqlite, projectId, coderProfile, 'Builder'),
        expected: {
          ...preset,
          teamConfigs: [
            {
              ...team,
              profileSelections: [{ ...selection, profileName: 'Builder' }, unrelatedProfile, 123],
            },
            preset.teamConfigs[1],
          ],
        },
      },
      {
        rule: 'scoped config rename',
        cascade: renameConfig,
        expected: {
          ...preset,
          agentConfigs: [null, { ...agent, providerConfigName: 'New config' }, unrelatedAgent],
          teamConfigs: [
            {
              ...team,
              profileSelections: [
                { ...selection, configNames: ['New config', null, 'Other'] },
                unrelatedProfile,
                123,
              ],
            },
            preset.teamConfigs[1],
          ],
        },
      },
    ])(
      'updates readable references and preserves the rest after $rule',
      ({ cascade, expected }) => {
        const sibling = { name: 'Sibling', agentConfigs: 'invalid' };
        seed({ [projectId]: [sibling, preset] });

        sqlite.transaction(cascade)();

        expect(read()).toEqual({ [projectId]: [sibling, expected] });
      },
    );

    it.each([
      {
        rule: 'agent rename with a nested array element',
        broken: { agentConfigs: [[{ agentName: ' Coder1 ' }]] },
        cascade: () => renameAgentInProjectPresets(sqlite, projectId, 'Coder1', 'Builder'),
      },
      {
        rule: 'agent removal with a nested array element',
        broken: { agentConfigs: [[{ agentName: ' Coder1 ' }]] },
        cascade: () => removeAgentFromProjectPresets(sqlite, projectId, 'Coder1'),
      },
      {
        rule: 'team rename with a non-array collection',
        broken: { teamConfigs: { first: team } },
        cascade: () => renameTeamInProjectPresets(sqlite, projectId, 'Builders', 'Coders'),
      },
      {
        rule: 'team removal with a nested array element',
        broken: { teamConfigs: [[team]] },
        cascade: () => removeTeamFromProjectPresets(sqlite, projectId, 'Builders'),
      },
      {
        rule: 'profile rename with a non-array selection collection',
        broken: { teamConfigs: [{ ...team, profileSelections: { first: selection } }] },
        cascade: () => renameProfileInProjectPresets(sqlite, projectId, coderProfile, 'Builder'),
      },
      {
        rule: 'config rename with a nested scoped agent entry',
        broken: { agentConfigs: [[agent]] },
        cascade: renameConfig,
      },
      {
        rule: 'config rename with a non-text config on a scoped agent',
        broken: { agentConfigs: [{ ...agent, providerConfigName: { name: 'Default' } }] },
        cascade: renameConfig,
      },
      {
        rule: 'config rename with a non-array selection on a scoped profile',
        broken: {
          teamConfigs: [
            { ...team, profileSelections: [{ ...selection, configNames: { name: 'Default' } }] },
          ],
        },
        cascade: renameConfig,
      },
    ])('refuses an unreadable target during $rule', ({ broken, cascade }) => {
      seed({ [projectId]: [preset, { ...preset, ...broken, name: 'Broken reference' }] });
      const before = readRaw();

      expect(sqlite.transaction(cascade)).toThrow(
        expect.objectContaining({
          code: 'PRESET_REFERENCE_UNREADABLE',
          details: { code: 'PRESET_REFERENCE_UNREADABLE', presetName: 'Broken reference' },
        }),
      );
      expect(readRaw()).toBe(before);
    });

    // A replica can store one preset object as a project's value: no list, so no rewrite can run.
    describe('a project value that is not a list', () => {
      const cascades = [
        ['team rename', () => renameTeamInProjectPresets(sqlite, projectId, 'Builders', 'Coders')],
        ['team removal', () => removeTeamFromProjectPresets(sqlite, projectId, 'Builders')],
        ['agent rename', () => renameAgentInProjectPresets(sqlite, projectId, 'Coder1', 'Builder')],
        ['agent removal', () => removeAgentFromProjectPresets(sqlite, projectId, 'Coder1')],
        [
          'profile rename',
          () => renameProfileInProjectPresets(sqlite, projectId, coderProfile, 'Builder'),
        ],
        ['config rename', renameConfig],
      ] as const;

      it.each(cascades)('refuses a %s whose target it names', (_step, cascade) => {
        seedRaw(JSON.stringify({ [projectId]: preset, [otherProjectId]: [preset] }));
        const before = readRaw();

        expect(sqlite.transaction(cascade)).toThrow(
          expect.objectContaining({
            code: 'PRESET_REFERENCE_UNREADABLE',
            details: { code: 'PRESET_REFERENCE_UNREADABLE', presetName: 'Imported' },
          }),
        );
        expect(readRaw()).toBe(before);
      });

      it.each(cascades)(
        'keeps a value that does not name the target during a %s',
        (_step, cascade) => {
          const unrelated = { name: 'Unrelated', agentConfigs: [unrelatedAgent] };
          seedRaw(JSON.stringify({ [projectId]: unrelated }));
          const before = readRaw();

          sqlite.transaction(cascade)();
          expect(readRaw()).toBe(before);
        },
      );
    });

    it.each([
      {
        rule: 'agent rename',
        fields: { agentConfigs: [agent] },
        cascade: () => renameAgentInProjectPresets(sqlite, projectId, 'Coder1', 'Builder'),
      },
      {
        rule: 'agent removal',
        fields: { agentConfigs: [agent] },
        cascade: () => removeAgentFromProjectPresets(sqlite, projectId, 'Coder1'),
      },
      {
        rule: 'team rename',
        fields: { teamConfigs: [team] },
        cascade: () => renameTeamInProjectPresets(sqlite, projectId, 'Builders', 'Coders'),
      },
      {
        rule: 'team removal',
        fields: { teamConfigs: [team] },
        cascade: () => removeTeamFromProjectPresets(sqlite, projectId, 'Builders'),
      },
      {
        rule: 'profile rename',
        fields: { teamConfigs: [team] },
        cascade: () => renameProfileInProjectPresets(sqlite, projectId, coderProfile, 'Builder'),
      },
      {
        rule: 'config rename for a scoped agent',
        fields: { agentConfigs: [agent] },
        cascade: renameConfig,
      },
      {
        rule: 'config rename for the owning profile',
        fields: { teamConfigs: [team] },
        cascade: renameConfig,
      },
    ])('refuses a target in an array-wrapped preset during $rule', ({ fields, cascade }) => {
      const wrapped = [{ name: 'Wrapped preset', agentConfigs: [], ...fields }];
      const raw = JSON.stringify({ [projectId]: [preset, wrapped] }, null, 2);
      seedRaw(raw);
      const row = sqlite.prepare("SELECT * FROM settings WHERE key = 'projectPresets'");
      const before = row.get();

      expect(sqlite.transaction(cascade)).toThrow(
        expect.objectContaining({
          code: 'PRESET_REFERENCE_UNREADABLE',
          details: { code: 'PRESET_REFERENCE_UNREADABLE', presetName: 'Wrapped preset' },
        }),
      );
      expect(row.get()).toEqual(before);
    });

    it.each([false, true])('ignores unscoped config references with wrapped=%s', (wrapped) => {
      const unscoped = {
        ...preset,
        agentConfigs: { first: unrelatedAgent },
        teamConfigs: { first: { profileSelections: [unrelatedProfile] } },
        extra: { agent, selection },
      };
      const raw = JSON.stringify({ [projectId]: [wrapped ? [unscoped] : unscoped] }, null, 2);
      seedRaw(raw);
      sqlite.exec(`
        CREATE TRIGGER refuse_preset_write BEFORE UPDATE ON settings
        BEGIN SELECT RAISE(FAIL, 'unexpected settings write'); END;
      `);

      expect(sqlite.transaction(renameConfig)()).toBe(false);
      expect(readRaw()).toBe(raw);
    });

    it('ignores a wrapped team selection when renaming a global config', () => {
      const wrapped = [{ name: 'Wrapped local preset', agentConfigs: [], teamConfigs: [team] }];
      const raw = JSON.stringify({ [projectId]: [wrapped] }, null, 2);
      seedRaw(raw);

      expect(
        sqlite.transaction(() =>
          renameProviderConfigInProjectPresets(sqlite, projectId, {
            oldName: 'Default',
            newName: 'Global config',
            agentNames: ['Coder1'],
          }),
        )(),
      ).toBe(false);
      expect(readRaw()).toBe(raw);
    });

    it('repairs whitespace-only config names on agents and in team selections', () => {
      const storedAgent = { ...agent, providerConfigName: '  ' };
      const storedSelection = { ...selection, configNames: ['\t', null, 'Other'] };
      const storedTeam = { ...team, profileSelections: [storedSelection] };
      seed({
        [projectId]: [{ ...preset, agentConfigs: [storedAgent], teamConfigs: [storedTeam] }],
      });

      sqlite.transaction(() =>
        renameProviderConfigInProjectPresets(sqlite, projectId, {
          oldName: ' ',
          newName: ' Repaired ',
          agentNames: ['Coder1'],
          profile: coderProfile,
        }),
      )();

      expect(read()).toEqual({
        [projectId]: [
          {
            ...preset,
            agentConfigs: [{ ...storedAgent, providerConfigName: 'Repaired' }],
            teamConfigs: [
              {
                ...storedTeam,
                profileSelections: [
                  { ...storedSelection, configNames: ['Repaired', null, 'Other'] },
                ],
              },
            ],
          },
        ],
      });
    });
  });

  it.each([
    ['agent rename', () => renameAgentInProjectPresets(sqlite, projectId, 'Old', 'New')],
    ['agent removal', () => removeAgentFromProjectPresets(sqlite, projectId, 'Old')],
    ['team rename', () => renameTeamInProjectPresets(sqlite, projectId, 'Old', 'New')],
    ['team removal', () => removeTeamFromProjectPresets(sqlite, projectId, 'Old')],
    [
      'profile rename',
      () =>
        renameProfileInProjectPresets(sqlite, projectId, { id: 'profile-old', name: 'Old' }, 'New'),
    ],
    [
      'config rename',
      () =>
        renameProviderConfigInProjectPresets(sqlite, projectId, {
          oldName: 'Old',
          newName: 'New',
          agentNames: [],
        }),
    ],
  ] as const)('reads the presets map strictly during %s', (_step, cascade) => {
    const invalidRows = [
      { value: '{', message: 'Invalid JSON in projectPresets' },
      { value: '', message: 'Invalid JSON in projectPresets' },
      { value: '[]', message: 'Expected an object in projectPresets' },
      { value: 'null', message: 'Expected an object in projectPresets' },
    ];

    seedRaw(invalidRows[0].value);
    for (const { value, message } of invalidRows) {
      sqlite.prepare("UPDATE settings SET value = ? WHERE key = 'projectPresets'").run(value);

      expect(sqlite.transaction(cascade)).toThrow(
        expect.objectContaining({
          constructor: ValidationError,
          code: 'PRESETS_UNREADABLE',
          statusCode: 400,
          message,
        }),
      );
      expect(readRaw()).toBe(value);
    }
  });

  it('rejects a whitespace-only destination before changing any reference', () => {
    const preset = {
      name: 'Original',
      agentConfigs: [{ agentName: 'Coder', providerConfigName: 'Default' }],
    };
    seed({ [projectId]: [preset] });

    expect(
      sqlite.transaction(() =>
        renameProviderConfigInProjectPresets(sqlite, projectId, {
          oldName: 'Default',
          newName: '  ',
          agentNames: ['Coder'],
        }),
      ),
    ).toThrow('New provider config name cannot be empty or whitespace only');
    expect(read()).toEqual({ [projectId]: [preset] });
  });

  it('renames a legacy global Coder config without changing the local Coder team selection', () => {
    sqlite.exec(`
      INSERT INTO projects (id, name, root_path, created_at, updated_at)
      VALUES ('project', 'Project', '/tmp/project', datetime('now'), datetime('now'));
      INSERT INTO providers (id, name, created_at, updated_at)
      VALUES ('provider', 'Test provider', datetime('now'), datetime('now'));
      INSERT INTO agent_profiles (id, project_id, name, created_at, updated_at)
      VALUES ('global', NULL, 'Coder', datetime('now'), datetime('now')),
             ('local', 'project', 'Coder', datetime('now'), datetime('now'));
      INSERT INTO profile_provider_configs
        (id, profile_id, provider_id, name, position, created_at, updated_at)
      VALUES ('global-config', 'global', 'provider', 'Default', 0, datetime('now'), datetime('now')),
             ('local-config', 'local', 'provider', 'Default', 0, datetime('now'), datetime('now'));
      INSERT INTO agents
        (id, project_id, profile_id, provider_config_id, name, created_at, updated_at)
      VALUES ('legacy-agent', 'project', 'global', 'global-config', 'Legacy', datetime('now'), datetime('now')),
             ('local-agent', 'project', 'local', 'local-config', 'Local', datetime('now'), datetime('now'));
      INSERT INTO teams (id, project_id, name, created_at, updated_at)
      VALUES ('team', 'project', 'Builders', datetime('now'), datetime('now'));
      INSERT INTO team_profiles (team_id, profile_id, created_at)
      VALUES ('team', 'local', datetime('now'));
      INSERT INTO team_profile_configs (team_id, profile_id, provider_config_id, created_at)
      VALUES ('team', 'local', 'local-config', datetime('now'));
    `);
    const preset = {
      name: 'Same profile names',
      agentConfigs: [
        { agentName: 'Legacy', providerConfigName: 'Default' },
        { agentName: 'Local', providerConfigName: 'Default' },
      ],
      teamConfigs: [
        {
          teamName: 'Builders',
          profileSelections: [
            { profileName: 'Coder', configNames: ['Default'], replicaMetadata: 'keep' },
          ],
        },
      ],
    };
    seed({ [projectId]: [preset] });

    sqlite.transaction(() => {
      const agents = sqlite
        .prepare('SELECT name FROM agents WHERE project_id = ? AND profile_id = ?')
        .all(projectId, 'global') as { name: string }[];
      renameProviderConfigInProjectPresets(sqlite, projectId, {
        oldName: 'Default',
        newName: 'Global default',
        agentNames: agents.map(({ name }) => name),
      });
    })();

    expect(read()).toEqual({
      [projectId]: [
        {
          ...preset,
          agentConfigs: [
            { agentName: 'Legacy', providerConfigName: 'Global default' },
            preset.agentConfigs[1],
          ],
        },
      ],
    });
  });
});
