import { createTestDatabase } from '../../../common/test/test-database.helper';
import { LocalStorageService } from './local-storage.service';
import { ValidationError } from '../../../common/errors/error-types';

// The provider env contract spans the stored encoding and the public storage results.
describe('LocalStorageService - Provider env', () => {
  let database: ReturnType<typeof createTestDatabase>;
  let service: LocalStorageService;

  beforeEach(() => {
    database = createTestDatabase();
    service = new LocalStorageService(database.db);
  });

  afterEach(() => database.sqlite.close());

  function writeRawEnv(id: string, env: string): void {
    database.sqlite.prepare('UPDATE providers SET env = ? WHERE id = ?').run(env, id);
  }

  describe('createProvider with env', () => {
    it('creates a provider with env and returns parsed env', async () => {
      const env = { API_BASE: 'https://api.example.com', DEBUG: 'true' };
      const provider = await service.createProvider({ name: 'claude', env });

      expect(provider.env).toEqual(env);
      await expect(service.getProvider(provider.id)).resolves.toEqual(provider);
    });

    it('normalizes empty env to null without the Claude no-flicker default', async () => {
      const provider = await service.createProvider({ name: 'claude', env: {} });

      expect(provider.env).toBeNull();
      await expect(service.getProvider(provider.id)).resolves.toMatchObject({ env: null });
    });
  });

  describe('getProvider with env', () => {
    it('parses JSON env from the stored column', async () => {
      const provider = await service.createProvider({ name: 'claude' });
      writeRawEnv(provider.id, '{"API_BASE":"https://api.example.com","LOG_LEVEL":"debug"}');

      await expect(service.getProvider(provider.id)).resolves.toMatchObject({
        env: { API_BASE: 'https://api.example.com', LOG_LEVEL: 'debug' },
      });
    });

    it('returns null when the env column is NULL', async () => {
      const provider = await service.createProvider({ name: 'claude', env: null });

      await expect(service.getProvider(provider.id)).resolves.toMatchObject({ env: null });
    });

    it('throws ValidationError for corrupt env JSON', async () => {
      const provider = await service.createProvider({ name: 'claude' });
      writeRawEnv(provider.id, 'not-valid-json');

      await expect(service.getProvider(provider.id)).rejects.toThrow(ValidationError);
    });
  });

  it('parses env independently for each listed provider', async () => {
    const first = await service.createProvider({ name: 'claude', env: { KEY1: 'val1' } });
    const second = await service.createProvider({ name: 'opencode', env: null });

    const { items } = await service.listProviders();

    expect(items.find(({ id }) => id === first.id)?.env).toEqual({ KEY1: 'val1' });
    expect(items.find(({ id }) => id === second.id)?.env).toBeNull();
  });

  describe('updateProvider with env', () => {
    it('updates env to a new map', async () => {
      const provider = await service.createProvider({
        name: 'claude',
        env: { OLD_KEY: 'old-value' },
      });
      const env = { NEW_KEY: 'new-value' };

      await expect(service.updateProvider(provider.id, { env })).resolves.toMatchObject({ env });
      await expect(service.getProvider(provider.id)).resolves.toMatchObject({ env });
    });

    it('clears env when explicitly set to null', async () => {
      const provider = await service.createProvider({
        name: 'claude',
        env: { OLD_KEY: 'old-value' },
      });

      await expect(service.updateProvider(provider.id, { env: null })).resolves.toMatchObject({
        env: null,
      });
      await expect(service.getProvider(provider.id)).resolves.toMatchObject({ env: null });
    });

    it('leaves env unchanged when omitted from the update', async () => {
      const env = { EXISTING: 'keep' };
      const provider = await service.createProvider({ name: 'opencode', env });

      await expect(
        service.updateProvider(provider.id, { name: 'updated-name' }),
      ).resolves.toMatchObject({
        env,
        name: 'updated-name',
      });
      await expect(service.getProvider(provider.id)).resolves.toMatchObject({ env });
    });
  });
});
