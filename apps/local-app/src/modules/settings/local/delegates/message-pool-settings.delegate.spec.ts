import Database from 'better-sqlite3';
import { MessagePoolSettingsDelegate } from './message-pool-settings.delegate';
import type { SettingsDto } from '../../dtos/settings.dto';

describe('MessagePoolSettingsDelegate', () => {
  let delegate: MessagePoolSettingsDelegate;
  let mockGetSettings: jest.Mock<SettingsDto>;
  let sqlite: Database.Database;

  beforeEach(() => {
    mockGetSettings = jest.fn().mockReturnValue({});
    sqlite = new Database(':memory:');
    delegate = new MessagePoolSettingsDelegate({
      getSettings: mockGetSettings,
      sqlite,
    });
  });

  afterEach(() => sqlite.close());

  describe('getMessagePoolConfig', () => {
    it('returns defaults when no settings configured', () => {
      const config = delegate.getMessagePoolConfig();
      expect(config).toEqual({
        enabled: true,
        delayMs: 10000,
        maxWaitMs: 30000,
        maxMessages: 10,
        separator: '\n---\n',
      });
    });

    it('returns stored values when configured', () => {
      mockGetSettings.mockReturnValue({
        messagePool: {
          enabled: false,
          delayMs: 5000,
          maxWaitMs: 15000,
          maxMessages: 5,
          separator: '---',
        },
      });
      const config = delegate.getMessagePoolConfig();
      expect(config).toEqual({
        enabled: false,
        delayMs: 5000,
        maxWaitMs: 15000,
        maxMessages: 5,
        separator: '---',
      });
    });
  });

  describe('getMessagePoolConfigForProject', () => {
    it('returns global config when no project overrides', () => {
      mockGetSettings.mockReturnValue({
        messagePool: { delayMs: 5000 },
      });
      const config = delegate.getMessagePoolConfigForProject('project-1');
      expect(config.delayMs).toBe(5000);
      expect(config.enabled).toBe(true);
    });

    it('applies project overrides on top of global defaults', () => {
      mockGetSettings.mockReturnValue({
        messagePool: {
          delayMs: 5000,
          maxMessages: 10,
          projects: {
            'project-1': { delayMs: 2000, enabled: false },
          },
        },
      });
      const config = delegate.getMessagePoolConfigForProject('project-1');
      expect(config.delayMs).toBe(2000);
      expect(config.enabled).toBe(false);
      expect(config.maxMessages).toBe(10);
      expect(config.maxWaitMs).toBe(30000);
    });

    it('falls back to defaults when global is empty and project has partial overrides', () => {
      mockGetSettings.mockReturnValue({
        messagePool: {
          projects: {
            'project-1': { separator: '***' },
          },
        },
      });
      const config = delegate.getMessagePoolConfigForProject('project-1');
      expect(config.separator).toBe('***');
      expect(config.enabled).toBe(true);
      expect(config.delayMs).toBe(10000);
    });
  });

  describe('getProjectPoolSettings', () => {
    it('returns undefined when no project settings', () => {
      expect(delegate.getProjectPoolSettings('project-1')).toBeUndefined();
    });

    it('returns raw project settings without global fallback', () => {
      mockGetSettings.mockReturnValue({
        messagePool: {
          delayMs: 5000,
          projects: {
            'project-1': { delayMs: 2000 },
          },
        },
      });
      const settings = delegate.getProjectPoolSettings('project-1');
      expect(settings).toEqual({ delayMs: 2000 });
    });
  });
});
