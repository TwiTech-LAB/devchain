import Database from 'better-sqlite3';
import { PresetSettingsDelegate } from './preset-settings.delegate';
import { ValidationError } from '../../../../common/errors/error-types';

function createTestDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE settings (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,
      value TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  return db;
}

function createDelegate(db: Database.Database): PresetSettingsDelegate {
  return new PresetSettingsDelegate({ sqlite: db });
}

const validPreset = {
  name: 'Test Preset',
  agentConfigs: [{ agentName: 'Agent1', providerConfigName: 'Config1' }],
};

const validPreset2 = {
  name: 'Another Preset',
  agentConfigs: [{ agentName: 'Agent2', providerConfigName: 'Config2' }],
};

describe('PresetSettingsDelegate', () => {
  let db: Database.Database;
  let delegate: PresetSettingsDelegate;

  beforeEach(() => {
    db = createTestDb();
    delegate = createDelegate(db);
  });
  afterEach(() => db.close());

  describe('mergeProjectTemplatePresets', () => {
    const builders = { teamName: ' Builders ', profileSelections: [] };
    const retired = { teamName: 'Retired', profileSelections: [] };
    const kept = {
      ...validPreset,
      name: 'My preset',
      origin: 'user',
      description: 'Keep the preset fields',
      teamConfigs: [builders],
    };
    const teamOnly = {
      name: 'Team only',
      origin: 'user',
      agentConfigs: [],
      teamConfigs: [builders],
    };
    const empty = {
      name: 'No surviving entries',
      origin: 'user',
      agentConfigs: validPreset2.agentConfigs,
      teamConfigs: [retired],
    };
    const incoming = { ...validPreset2, name: '  TEST PRESET ' };

    // SQLite verifies the resulting list, including ownership and persisted order.
    it.each([
      {
        rule: 'incoming presets win normalized name collisions and precede surviving user presets',
        stored: [kept, validPreset2, { ...validPreset, origin: 'user' }, teamOnly],
        imports: [
          { ...incoming, origin: 'user' },
          { ...validPreset2, origin: 'invalid' },
        ],
        teams: ['BUILDERS'],
        expected: [incoming, validPreset2, kept, teamOnly],
      },
      {
        rule: 'prunes missing agent and team references and drops a preset without entries',
        stored: [
          {
            ...kept,
            agentConfigs: [...kept.agentConfigs, ...validPreset2.agentConfigs],
            teamConfigs: [builders, retired],
          },
          empty,
        ],
        imports: [incoming],
        teams: ['builders'],
        expected: [incoming, kept],
      },
      {
        rule: 'empty template preset list removes only template presets and prunes users',
        stored: [validPreset, kept, teamOnly],
        imports: [],
        teams: [' builders '],
        expected: [kept, teamOnly],
      },
      {
        rule: 'unavailable team names preserve existing team entries',
        stored: [empty],
        imports: [],
        teams: undefined,
        expected: [{ ...empty, agentConfigs: [] }],
      },
      {
        rule: 'an available team roster can be empty',
        stored: [teamOnly],
        imports: [],
        teams: [],
        expected: [],
      },
    ])('$rule', async ({ stored, imports, teams, expected }) => {
      await delegate.setProjectPresets('proj-1', stored);
      await delegate.mergeProjectTemplatePresets('proj-1', imports, [' aGENT1 '], teams);
      expect(delegate.getProjectPresets('proj-1')).toEqual(expected);
    });

    it('leaves the stored list intact when a template preset fails validation', async () => {
      await delegate.setProjectPresets('proj-1', [kept]);
      await expect(
        delegate.mergeProjectTemplatePresets('proj-1', [incoming, { name: '' }], []),
      ).rejects.toThrow(ValidationError);
      expect(delegate.getProjectPresets('proj-1')).toEqual([kept]);
    });
  });

  const teamConfigs = [
    {
      teamName: 'Builders',
      profileSelections: [{ profileName: 'Coder', configNames: ['Config1'] }],
    },
  ];
  const replacement = [{ teamName: 'Reviewers', profileSelections: [] }];
  const duplicateTeams = [...teamConfigs, { teamName: '  BUILDERS  ', profileSelections: [] }];

  // The in-memory settings database exercises the delegate's persisted JSON contract.
  it('create sets the user mark and an update keeps it and the team entries', async () => {
    const projectId = 'proj-1';
    const created = await delegate.createProjectPreset(projectId, {
      ...validPreset,
      name: ' Test Preset ',
      origin: 'template',
      teamConfigs,
    });
    expect(created).toEqual({ ...validPreset, origin: 'user', teamConfigs });
    expect(delegate.getProjectPresets(projectId)).toEqual([created]);

    await delegate.updateProjectPreset(projectId, validPreset.name, { description: 'Updated' });
    expect(delegate.getProjectPresets(projectId)).toEqual([
      { ...validPreset, origin: 'user', teamConfigs, description: 'Updated' },
    ]);
  });

  it.each([
    {
      rule: 'an update replaces the team entries without marking a template preset',
      stored: { ...validPreset, teamConfigs },
      updates: { teamConfigs: replacement },
      expected: { ...validPreset, teamConfigs: replacement },
    },
    {
      rule: 'an empty array clears the team entries',
      stored: { ...validPreset, teamConfigs },
      updates: { teamConfigs: [] },
      expected: { ...validPreset, teamConfigs: [] },
    },
    {
      rule: 'renaming a legacy preset marks it as user-owned',
      stored: validPreset,
      updates: { name: 'Renamed' },
      expected: { ...validPreset, name: 'Renamed', origin: 'user' },
    },
  ])('$rule', async ({ stored, updates, expected }) => {
    const projectId = 'proj-1';
    await delegate.setProjectPresets(projectId, [stored]);
    await delegate.updateProjectPreset(projectId, validPreset.name, updates);
    expect(delegate.getProjectPresets(projectId)).toEqual([expected]);
  });

  it('creating a preset rejects duplicate team names', async () => {
    const projectId = 'proj-1';
    await expect(
      delegate.createProjectPreset(projectId, { ...validPreset, teamConfigs: duplicateTeams }),
    ).rejects.toThrow(ValidationError);
    expect(delegate.getProjectPresets(projectId)).toEqual([]);
  });

  it('updating a preset rejects duplicate team names', async () => {
    const projectId = 'proj-1';
    await delegate.setProjectPresets(projectId, [validPreset]);
    await expect(
      delegate.updateProjectPreset(projectId, validPreset.name, { teamConfigs: duplicateTeams }),
    ).rejects.toThrow(ValidationError);
    expect(delegate.getProjectPresets(projectId)).toEqual([validPreset]);
  });

  it('reading a stored preset preserves duplicate team entries', async () => {
    const projectId = 'proj-1';
    const stored = { ...validPreset, teamConfigs: duplicateTeams };
    await delegate.setProjectPresets(projectId, [stored]);
    expect(delegate.getProjectPresets(projectId)).toEqual([stored]);
  });

  describe('Invariant: name uniqueness (case-insensitive)', () => {
    it('rejects creating a preset with a name that differs only in case', async () => {
      await delegate.createProjectPreset('proj-1', validPreset);

      await expect(
        delegate.createProjectPreset('proj-1', { ...validPreset, name: 'test preset' }),
      ).rejects.toThrow(ValidationError);

      await expect(
        delegate.createProjectPreset('proj-1', { ...validPreset, name: 'TEST PRESET' }),
      ).rejects.toThrow(ValidationError);
    });

    it('allows same name in different projects', async () => {
      await delegate.createProjectPreset('proj-1', validPreset);
      await delegate.createProjectPreset('proj-2', validPreset);

      expect(delegate.getProjectPresets('proj-1')).toHaveLength(1);
      expect(delegate.getProjectPresets('proj-2')).toHaveLength(1);
    });

    it('rejects renaming to a name that differs only in case from existing', async () => {
      await delegate.createProjectPreset('proj-1', validPreset);
      await delegate.createProjectPreset('proj-1', validPreset2);

      await expect(
        delegate.updateProjectPreset('proj-1', 'Another Preset', { name: 'test preset' }),
      ).rejects.toThrow(ValidationError);
    });

    it('allows renaming to the same name with different case (self-rename)', async () => {
      await delegate.createProjectPreset('proj-1', validPreset);

      await delegate.updateProjectPreset('proj-1', 'Test Preset', { name: 'TEST PRESET' });

      const presets = delegate.getProjectPresets('proj-1');
      expect(presets).toHaveLength(1);
      expect(presets[0].name).toBe('TEST PRESET');
    });

    it('trims and validates preset name on create', async () => {
      await expect(
        delegate.createProjectPreset('proj-1', { ...validPreset, name: '  ' }),
      ).rejects.toThrow(ValidationError);

      await expect(
        delegate.createProjectPreset('proj-1', { ...validPreset, name: '' }),
      ).rejects.toThrow(ValidationError);
    });
  });

  describe('Invariant: rename updates active preset atomically', () => {
    it('migrates activePreset when the active preset is renamed', async () => {
      await delegate.createProjectPreset('proj-1', validPreset);
      await delegate.setProjectActivePreset('proj-1', 'Test Preset');

      await delegate.updateProjectPreset('proj-1', 'Test Preset', { name: 'Renamed Preset' });

      expect(delegate.getProjectActivePreset('proj-1')).toBe('Renamed Preset');
      const presets = delegate.getProjectPresets('proj-1');
      expect(presets.find((p) => p.name === 'Renamed Preset')).toBeDefined();
      expect(presets.find((p) => p.name === 'Test Preset')).toBeUndefined();
    });

    it('does not change activePreset when a non-active preset is renamed', async () => {
      await delegate.createProjectPreset('proj-1', validPreset);
      await delegate.createProjectPreset('proj-1', validPreset2);
      await delegate.setProjectActivePreset('proj-1', 'Test Preset');

      await delegate.updateProjectPreset('proj-1', 'Another Preset', {
        name: 'Renamed Other',
      });

      expect(delegate.getProjectActivePreset('proj-1')).toBe('Test Preset');
    });

    it('renames active preset case-insensitively', async () => {
      await delegate.createProjectPreset('proj-1', validPreset);
      await delegate.setProjectActivePreset('proj-1', 'TEST PRESET');

      await delegate.updateProjectPreset('proj-1', 'test preset', { name: 'New Name' });

      expect(delegate.getProjectActivePreset('proj-1')).toBe('New Name');
    });

    it('preset rename + active migration are atomic (rollback on failure)', async () => {
      await delegate.createProjectPreset('proj-1', validPreset);
      await delegate.setProjectActivePreset('proj-1', 'Test Preset');

      const originalPrepare = db.prepare.bind(db);
      let callCount = 0;
      const spy = jest.spyOn(db, 'prepare').mockImplementation((sql: string) => {
        const stmt = originalPrepare(sql);
        if (sql.includes('INSERT INTO settings')) {
          const originalRun = stmt.run.bind(stmt);
          stmt.run = (...args: unknown[]) => {
            callCount++;
            if (callCount >= 2) {
              throw new Error('Simulated failure');
            }
            return originalRun(...args);
          };
        }
        return stmt;
      });

      await expect(
        delegate.updateProjectPreset('proj-1', 'Test Preset', { name: 'Renamed' }),
      ).rejects.toThrow('Simulated failure');

      spy.mockRestore();

      expect(delegate.getProjectPresets('proj-1')[0].name).toBe('Test Preset');
      expect(delegate.getProjectActivePreset('proj-1')).toBe('Test Preset');
    });
  });

  describe('Invariant: delete cascades on active preset', () => {
    it('clears activePreset when the active preset is deleted', async () => {
      await delegate.createProjectPreset('proj-1', validPreset);
      await delegate.setProjectActivePreset('proj-1', 'Test Preset');

      await delegate.deleteProjectPreset('proj-1', 'Test Preset');

      expect(delegate.getProjectPresets('proj-1')).toHaveLength(0);
      expect(delegate.getProjectActivePreset('proj-1')).toBeNull();
    });

    it('does not clear activePreset when a non-active preset is deleted', async () => {
      await delegate.createProjectPreset('proj-1', validPreset);
      await delegate.createProjectPreset('proj-1', validPreset2);
      await delegate.setProjectActivePreset('proj-1', 'Test Preset');

      await delegate.deleteProjectPreset('proj-1', 'Another Preset');

      expect(delegate.getProjectPresets('proj-1')).toHaveLength(1);
      expect(delegate.getProjectActivePreset('proj-1')).toBe('Test Preset');
    });

    it('delete + active cascade are case-insensitive', async () => {
      await delegate.createProjectPreset('proj-1', validPreset);
      await delegate.setProjectActivePreset('proj-1', 'test preset');

      await delegate.deleteProjectPreset('proj-1', 'TEST PRESET');

      expect(delegate.getProjectActivePreset('proj-1')).toBeNull();
    });

    it('preset delete + active cascade are atomic (rollback on failure)', async () => {
      await delegate.createProjectPreset('proj-1', validPreset);
      await delegate.setProjectActivePreset('proj-1', 'Test Preset');

      const originalPrepare = db.prepare.bind(db);
      let callCount = 0;
      const spy = jest.spyOn(db, 'prepare').mockImplementation((sql: string) => {
        const stmt = originalPrepare(sql);
        if (sql.includes('INSERT INTO settings')) {
          const originalRun = stmt.run.bind(stmt);
          stmt.run = (...args: unknown[]) => {
            callCount++;
            if (callCount >= 2) {
              throw new Error('Simulated failure');
            }
            return originalRun(...args);
          };
        }
        return stmt;
      });

      await expect(delegate.deleteProjectPreset('proj-1', 'Test Preset')).rejects.toThrow(
        'Simulated failure',
      );

      spy.mockRestore();

      expect(delegate.getProjectPresets('proj-1')).toHaveLength(1);
      expect(delegate.getProjectActivePreset('proj-1')).toBe('Test Preset');
    });
  });

  describe('Invariant: a write keeps every stored preset', () => {
    // A replica can bring a preset that no longer matches the schema (an empty config name).
    const unparsed = {
      name: 'Imported',
      description: 'Kept as stored',
      origin: 'user',
      agentConfigs: [
        { agentName: 'Subject', providerConfigName: 'Config1' },
        { agentName: 'Other', providerConfigName: '' },
      ],
    };
    const working = {
      name: 'Working',
      origin: 'user',
      agentConfigs: [{ agentName: 'Subject', providerConfigName: 'Config1' }],
      teamConfigs: [{ teamName: 'Builders', profileSelections: [] }],
    };

    function seed(): void {
      db.prepare(
        "INSERT INTO settings VALUES ('1', 'projectPresets', ?, datetime('now'), datetime('now'))",
      ).run(JSON.stringify({ 'proj-1': [unparsed, working] }));
    }

    function storedPresets(): Array<{ name: string }> {
      const row = db.prepare("SELECT value FROM settings WHERE key = 'projectPresets'").get() as {
        value: string;
      };
      return JSON.parse(row.value)['proj-1'];
    }

    const storedNames = () => storedPresets().map(({ name }) => name);
    const storedUnparsed = () => storedPresets().find(({ name }) => name === 'Imported');

    it.each<[string, (d: PresetSettingsDelegate) => Promise<unknown>, string[]]>([
      [
        'a preset create',
        (d) => d.createProjectPreset('proj-1', { name: 'New', agentConfigs: [] }),
        ['New'],
      ],
      [
        'a preset update',
        (d) => d.updateProjectPreset('proj-1', 'Working', { description: 'Changed' }),
        [],
      ],
      ['a preset delete', (d) => d.deleteProjectPreset('proj-1', 'Working'), []],
    ])('%s keeps a stored preset that does not parse', async (_label, write, added) => {
      seed();

      await write(delegate);

      expect(storedUnparsed()).toEqual(unparsed);
      expect(storedNames()).toEqual(expect.arrayContaining(['Imported', ...added]));
    });

    it('a template preset replaces a stored user preset of the same name that does not parse', async () => {
      seed();

      await delegate.mergeProjectTemplatePresets(
        'proj-1',
        [{ name: ' imported ', agentConfigs: [] }],
        ['Subject'],
        ['Builders'],
      );

      expect(storedUnparsed()).toBeUndefined();
      expect(storedNames()).toEqual([' imported ', 'Working']);
    });

    it('a template merge keeps a stored user preset that does not parse', async () => {
      seed();

      await delegate.mergeProjectTemplatePresets('proj-1', [], ['Subject'], ['Builders']);

      expect(storedUnparsed()).toEqual(unparsed);
      expect(storedNames()).toEqual(['Working', 'Imported']);
    });
  });

  describe('Invariant: schema validation', () => {
    it('rejects update with invalid name type', async () => {
      await delegate.createProjectPreset('proj-1', validPreset);

      await expect(
        delegate.updateProjectPreset('proj-1', 'Test Preset', { name: 123 }),
      ).rejects.toThrow(ValidationError);
    });

    it('rejects update with invalid agentConfigs type', async () => {
      await delegate.createProjectPreset('proj-1', validPreset);

      await expect(
        delegate.updateProjectPreset('proj-1', 'Test Preset', { agentConfigs: 'not-array' }),
      ).rejects.toThrow(ValidationError);
    });

    it('rejects update producing invalid merged preset', async () => {
      await delegate.createProjectPreset('proj-1', validPreset);

      await expect(
        delegate.updateProjectPreset('proj-1', 'Test Preset', {
          agentConfigs: [{ agentName: '', providerConfigName: '' }],
        }),
      ).rejects.toThrow(ValidationError);
    });

    it('filters out invalid presets on read', () => {
      const presets = {
        'proj-1': [
          { name: 'Valid', agentConfigs: [{ agentName: 'A', providerConfigName: 'C' }] },
          { name: '', agentConfigs: [] },
        ],
      };
      db.exec(
        `INSERT INTO settings VALUES ('1','projectPresets','${JSON.stringify(presets)}',datetime('now'),datetime('now'))`,
      );

      const result = delegate.getProjectPresets('proj-1');
      expect(result).toHaveLength(1);
      expect(result[0].name).toBe('Valid');
    });

    it('rejects setProjectPresets with invalid data', async () => {
      await expect(
        delegate.setProjectPresets('proj-1', [{ name: '', agentConfigs: [] }]),
      ).rejects.toThrow(ValidationError);
    });
  });

  describe('Basic CRUD operations', () => {
    it('getProjectPresets returns empty array for unconfigured project', () => {
      expect(delegate.getProjectPresets('proj-1')).toEqual([]);
    });

    it('setProjectPresets overwrites existing presets', async () => {
      await delegate.setProjectPresets('proj-1', [validPreset]);
      await delegate.setProjectPresets('proj-1', [validPreset2]);
      expect(delegate.getProjectPresets('proj-1')).toHaveLength(1);
      expect(delegate.getProjectPresets('proj-1')[0].name).toBe('Another Preset');
    });

    it('clearProjectPresets does not affect other projects', async () => {
      await delegate.setProjectPresets('proj-1', [validPreset]);
      await delegate.setProjectPresets('proj-2', [validPreset2]);
      await delegate.clearProjectPresets('proj-1');

      expect(delegate.getProjectPresets('proj-1')).toEqual([]);
      expect(delegate.getProjectPresets('proj-2')).toHaveLength(1);
    });

    it('getProjectActivePreset returns null when not set', () => {
      expect(delegate.getProjectActivePreset('proj-1')).toBeNull();
    });

    it('setProjectActivePreset sets and clears active preset', async () => {
      await delegate.setProjectActivePreset('proj-1', 'Test');
      expect(delegate.getProjectActivePreset('proj-1')).toBe('Test');

      await delegate.setProjectActivePreset('proj-1', null);
      expect(delegate.getProjectActivePreset('proj-1')).toBeNull();
    });

    it('deleteProjectPreset throws for non-existent preset', async () => {
      await expect(delegate.deleteProjectPreset('proj-1', 'NotThere')).rejects.toThrow(
        ValidationError,
      );
    });

    it('updateProjectPreset throws for non-existent preset', async () => {
      await expect(
        delegate.updateProjectPreset('proj-1', 'NotThere', { name: 'New' }),
      ).rejects.toThrow(ValidationError);
    });

    it('update matches name case-insensitively', async () => {
      await delegate.createProjectPreset('proj-1', validPreset);
      await delegate.updateProjectPreset('proj-1', 'test preset', { description: 'updated' });

      const presets = delegate.getProjectPresets('proj-1');
      expect(presets[0].description).toBe('updated');
    });
  });

  it('preserves effortOverride when updateProjectPreset replaces agentConfigs', async () => {
    await delegate.setProjectPresets('proj-1', [
      {
        name: 'Preset A',
        agentConfigs: [{ agentName: 'Coder', providerConfigName: 'cfg', effortOverride: 'low' }],
      },
    ]);

    await delegate.updateProjectPreset('proj-1', 'Preset A', {
      agentConfigs: [{ agentName: 'Coder', providerConfigName: 'cfg', effortOverride: 'high' }],
    });

    const configs = delegate.getProjectPresets('proj-1')[0].agentConfigs;
    expect(configs[0].effortOverride).toBe('high');
  });
});
