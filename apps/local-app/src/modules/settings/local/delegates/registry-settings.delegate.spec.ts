import Database from 'better-sqlite3';
import type { SettingsDto, RegistryTemplateMetadataDto } from '../../dtos/settings.dto';
import { RegistrySettingsDelegate } from './registry-settings.delegate';

describe('RegistrySettingsDelegate', () => {
  let delegate: RegistrySettingsDelegate;
  let settings: SettingsDto;
  let updateSettingsMock: jest.Mock;
  let sqlite: Database.Database;

  beforeEach(() => {
    settings = {};
    sqlite = new Database(':memory:');
    updateSettingsMock = jest.fn(async (s: SettingsDto) => {
      Object.assign(settings, s);
      return settings;
    });
    delegate = new RegistrySettingsDelegate({
      sqlite,
      getSettings: () => settings,
      updateSettings: updateSettingsMock,
    });
  });

  afterEach(() => sqlite.close());

  describe('getRegistryConfig', () => {
    it('returns default URL when no setting or env', () => {
      delete process.env.REGISTRY_URL;
      const config = delegate.getRegistryConfig();
      expect(config.url).toBe('https://a1-devchain.twitechlab.com');
      expect(config.cacheDir).toBe('');
      expect(config.checkUpdatesOnStartup).toBe(true);
    });

    it('uses env var over default', () => {
      process.env.REGISTRY_URL = 'https://env-registry.example.com';
      const config = delegate.getRegistryConfig();
      expect(config.url).toBe('https://env-registry.example.com');
      delete process.env.REGISTRY_URL;
    });

    it('uses DB setting over env var', () => {
      process.env.REGISTRY_URL = 'https://env-registry.example.com';
      settings.registry = { url: 'https://db-registry.example.com' };
      const config = delegate.getRegistryConfig();
      expect(config.url).toBe('https://db-registry.example.com');
      delete process.env.REGISTRY_URL;
    });

    it('returns configured cacheDir and checkUpdatesOnStartup', () => {
      settings.registry = {
        cacheDir: '/tmp/cache',
        checkUpdatesOnStartup: false,
      };
      const config = delegate.getRegistryConfig();
      expect(config.cacheDir).toBe('/tmp/cache');
      expect(config.checkUpdatesOnStartup).toBe(false);
    });
  });

  describe('setRegistryConfig', () => {
    it('merges config with existing registry settings', async () => {
      settings.registry = { url: 'https://old.example.com', checkUpdatesOnStartup: true };
      await delegate.setRegistryConfig({ url: 'https://new.example.com' });
      expect(updateSettingsMock).toHaveBeenCalledWith(
        expect.objectContaining({
          registry: expect.objectContaining({
            url: 'https://new.example.com',
            checkUpdatesOnStartup: true,
          }),
        }),
      );
    });
  });

  describe('template metadata', () => {
    const metadata: RegistryTemplateMetadataDto = {
      templateSlug: 'test-template',
      installedVersion: '1.0.0',
      registryUrl: null,
      installedAt: '2026-01-01T00:00:00Z',
      lastUpdateCheckAt: '2026-01-01T00:00:00Z',
    };

    it('returns null for unknown project', () => {
      expect(delegate.getProjectTemplateMetadata('unknown')).toBeNull();
    });

    it('lists all tracked projects', () => {
      settings.registryTemplates = { 'proj-1': metadata, 'proj-2': metadata };
      const tracked = delegate.getAllTrackedProjects();
      expect(tracked).toHaveLength(2);
      expect(tracked[0].projectId).toBe('proj-1');
    });

    it('returns metadata map', () => {
      settings.registryTemplates = { 'proj-1': metadata };
      const map = delegate.getAllProjectTemplateMetadataMap();
      expect(map.get('proj-1')).toEqual(metadata);
      expect(map.size).toBe(1);
    });
  });
});
