import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../../../common/test/test-database.helper';
import { LocalStorageService } from '../../../storage/local/local-storage.service';
import { ImportContext } from '../import-context';
import { providerSettingsCodec } from './provider-settings.codec';

// The codec and SQLite together exercise the merge against the row as it exists at admission.
describe('providerSettings codec import', () => {
  let sqlite: Database.Database;
  let storage: LocalStorageService;

  beforeEach(() => {
    const database = createTestDatabase();
    sqlite = database.sqlite;
    storage = new LocalStorageService(database.db);
  });

  afterEach(() => sqlite.close());

  function apply(settings: Parameters<typeof providerSettingsCodec.apply>[0]) {
    return providerSettingsCodec.apply(settings, new ImportContext(), 'replace', {
      projectId: 'project-1',
      storage,
    });
  }

  it.each([
    { existing: null, expected: 95, updates: 1 },
    { existing: 80, expected: 80, updates: 0 },
  ])('imports a threshold only when the local threshold is absent ($existing)', async (row) => {
    const provider = await storage.createProvider({
      name: 'claude',
      autoCompactThreshold: row.existing,
    });

    const result = await apply([{ name: 'claude', autoCompactThreshold: 95 }]);

    expect(result.log).toEqual({ providersUpdated: row.updates });
    await expect(storage.getProvider(provider.id)).resolves.toMatchObject({
      autoCompactThreshold: row.expected,
    });
  });

  it('returns a zero update count for an unknown provider', async () => {
    const result = await apply([{ name: 'missing', autoCompactThreshold: 95 }]);

    expect(result).toEqual({ section: 'providerSettings', log: { providersUpdated: 0 } });
  });

  it('keeps both concurrent imports and preserves existing keys and the first threshold', async () => {
    const provider = await storage.createProvider({
      name: 'claude',
      autoCompactThreshold: null,
      env: { API_BASE: 'local-value', EXISTING: 'keep' },
    });

    const [first, second] = await Promise.all([
      apply([
        { name: 'claude', autoCompactThreshold: 80, env: { API_BASE: 'template', FIRST: '***' } },
      ]),
      apply([{ name: 'claude', autoCompactThreshold: 95, env: { SECOND: 'second' } }]),
    ]);

    expect(first.log).toEqual({ providersUpdated: 1 });
    expect(second.log).toEqual({ providersUpdated: 1 });
    await expect(storage.getProvider(provider.id)).resolves.toMatchObject({
      autoCompactThreshold: 80,
      env: { API_BASE: 'local-value', EXISTING: 'keep', FIRST: '***', SECOND: 'second' },
    });
  });

  it('drops only the exact retired Claude provider-level window before merge', async () => {
    const provider = await storage.createProvider({ name: 'claude' });

    await apply([
      {
        name: 'claude',
        env: {
          CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000',
          CLAUDE_CODE_DISABLE_1M_CONTEXT: '1',
          KEEP: 'value',
        },
      },
    ]);

    expect((await storage.getProvider(provider.id)).env).toEqual({
      CLAUDE_CODE_DISABLE_1M_CONTEXT: '1',
      KEEP: 'value',
    });
  });

  it.each([
    ['claude', '999999'],
    ['claude', '1000001'],
    ['glm', '1000000'],
  ])('preserves the window for %s with value %s', async (name, window) => {
    const provider = await storage.createProvider({ name });

    await apply([{ name, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: window } }]);

    expect((await storage.getProvider(provider.id)).env).toEqual({
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: window,
    });
  });

  it('is a no-op when the retired window is the only imported value', async () => {
    const provider = await storage.createProvider({ name: 'claude' });

    const result = await apply([
      { name: 'claude', env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000' } },
    ]);

    expect(result.log).toEqual({ providersUpdated: 0 });
    expect((await storage.getProvider(provider.id)).env).toBeNull();
  });
});
