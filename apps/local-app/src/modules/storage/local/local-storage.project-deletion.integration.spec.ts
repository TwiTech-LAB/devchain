import { holdTransactionAdmission } from '../../../common/test/transaction-admission.helper';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { PROJECT_REPLICA_SETTING_KEYS } from '@devchain/shared';
import { ConflictError, NotFoundError } from '../../../common/errors/error-types';
import { GuestsService } from '../../guests/services/guests.service';
import { writeSettingValue } from '../../settings/local/project-settings-slices';
import { IntegrationCredentialCipher } from './integration-credential-cipher';
import { LocalStorageService } from './local-storage.service';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe('LocalStorageService project deletion transactions', () => {
  let sqlite: Database.Database;
  let service: LocalStorageService;
  let secretDirectory: string;

  beforeEach(() => {
    sqlite = createTestDatabase().sqlite;
    sqlite.pragma('foreign_keys = ON');
    secretDirectory = mkdtempSync(join(tmpdir(), 'devchain-project-deletion-'));
    service = new LocalStorageService(
      drizzle(sqlite),
      new IntegrationCredentialCipher({
        secretDirectory,
        machineIdentity: 'test-host:test-user',
      }),
    );
  });

  afterEach(() => {
    sqlite.close();
    rmSync(secretDirectory, { recursive: true, force: true });
  });

  async function seedProject(name: string): Promise<string> {
    return (
      await service.createProject({
        name,
        description: null,
        rootPath: `/tmp/${name.toLowerCase().replaceAll(' ', '-')}`,
        isTemplate: false,
      })
    ).id;
  }

  async function connectProject(projectId: string): Promise<void> {
    await service.replaceIntegrationConnection(
      {
        projectId,
        provider: 'clickup',
        credentials: { provider: 'clickup', token: 'test-token' },
      },
      async () => undefined,
    );
  }

  // The migrated SQLite schema and the real storage transaction own these cascades.
  it('deletes a project and its tagged prompt, profile, and tags', async () => {
    const projectId = await seedProject('Project with tagged prompt and profile');
    const tag = await service.createTag({ projectId, name: 'project-tag' });
    const prompt = await service.createPrompt({
      projectId,
      title: 'Project prompt',
      content: 'Prompt content',
      tags: [tag.name],
    });
    const profile = await service.createAgentProfile({ projectId, name: 'Project profile' });
    const promptTagRows = () =>
      sqlite.prepare('SELECT tag_id FROM prompt_tags WHERE prompt_id = ?').all(prompt.id);
    expect(promptTagRows()).toContainEqual({ tag_id: tag.id });

    await service.deleteProject(projectId);

    await expect(service.getProject(projectId)).rejects.toThrow(NotFoundError);
    await expect(service.getPrompt(prompt.id)).rejects.toThrow(NotFoundError);
    await expect(service.getAgentProfile(profile.id)).rejects.toThrow(NotFoundError);
    await expect(service.getTag(tag.id)).rejects.toThrow(NotFoundError);
    expect((await service.listPrompts({ projectId })).items).toEqual([]);
    expect((await service.listTags(projectId)).items).toEqual([]);
    expect(promptTagRows()).toEqual([]);
  });

  it('rejects a connected project before deleting any children', async () => {
    const projectId = await seedProject('Connected project');
    const tag = await service.createTag({ projectId, name: 'retained-child' });
    await connectProject(projectId);

    await expect(service.deleteProject(projectId)).rejects.toMatchObject<Partial<ConflictError>>({
      code: 'conflict',
      details: {
        code: 'PROJECT_HAS_INTEGRATION_CONNECTIONS',
        projectId,
      },
    });

    expect(sqlite.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)).toBeDefined();
    expect(sqlite.prepare('SELECT id FROM tags WHERE id = ?').get(tag.id)).toBeDefined();
    expect(
      sqlite.prepare('SELECT id FROM integration_connections WHERE project_id = ?').get(projectId),
    ).toBeDefined();
  });

  it('rolls back earlier cascade deletes when a later child deletion fails', async () => {
    const projectId = await seedProject('Rollback project');
    const tag = await service.createTag({ projectId, name: 'must-survive' });
    sqlite.exec(`
      CREATE TRIGGER reject_status_delete
      BEFORE DELETE ON statuses
      WHEN OLD.project_id = '${projectId}'
      BEGIN
        SELECT RAISE(ABORT, 'forced cascade failure');
      END;
    `);

    await expect(service.deleteProject(projectId)).rejects.toThrow('forced cascade failure');

    expect(sqlite.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)).toBeDefined();
    expect(sqlite.prepare('SELECT id FROM tags WHERE id = ?').get(tag.id)).toBeDefined();
    expect(
      sqlite.prepare('SELECT COUNT(*) AS count FROM statuses WHERE project_id = ?').get(projectId),
    ).toEqual({ count: 5 });
  });

  it('serializes connect-first so deletion observes and preserves the connection', async () => {
    const projectId = await seedProject('Connect first');
    const { held, release } = holdTransactionAdmission(sqlite);

    const verified = deferred();
    const connection = service.replaceIntegrationConnection(
      {
        projectId,
        provider: 'clickup',
        credentials: { provider: 'clickup', token: 'connect-first-token' },
      },
      async () => {
        verified.resolve();
      },
    );
    await verified.promise;
    await Promise.resolve();
    const deletion = service.deleteProject(projectId);

    release();
    await held;
    await expect(connection).resolves.toMatchObject({ projectId, provider: 'clickup' });
    await expect(deletion).rejects.toMatchObject({
      details: { code: 'PROJECT_HAS_INTEGRATION_CONNECTIONS', projectId },
    });
    expect(sqlite.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)).toBeDefined();
  });

  it('rejects a connection insert when its project is deleted during credential verification', async () => {
    const projectId = await seedProject('Delete first');
    const verifying = deferred();
    const verified = deferred();
    const connection = service.replaceIntegrationConnection(
      {
        projectId,
        provider: 'clickup',
        credentials: { provider: 'clickup', token: 'delete-first-token' },
      },
      () => {
        verifying.resolve();
        return verified.promise;
      },
    );

    const rejected = expect(connection).rejects.toMatchObject({
      code: 'SQLITE_CONSTRAINT_FOREIGNKEY',
    });
    await verifying.promise;
    await expect(service.deleteProject(projectId)).resolves.toBeUndefined();
    verified.resolve();
    await rejected;
    expect(sqlite.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)).toBeUndefined();
    expect(sqlite.prepare('SELECT id FROM integration_connections').all()).toEqual([]);
  });

  function settingsRows(): unknown[] {
    return sqlite.prepare('SELECT * FROM settings ORDER BY key').all();
  }

  function settingValue(key: string): string | undefined {
    const row = sqlite.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  }

  // The storage integration exercises the real deletion transaction from both entry points.
  it.each(['regular', 'guest sandbox'])(
    'clears all six settings slices of a %s project',
    async (kind) => {
      const guests = new GuestsService(service, {} as never, {} as never);
      const projectId =
        kind === 'regular'
          ? await seedProject('Settings to delete')
          : (await guests.getOrCreateSandboxProject()).id;
      const survivor = await seedProject('Settings to retain');
      const input = {
        projectId,
        name: 'Visitor',
        tmuxSessionId: 'guest',
        description: null,
        lastSeenAt: new Date().toISOString(),
      };
      const removed = await service.createGuest(input, '123 $1 1700000000');
      const kept = await service.createGuest(
        { ...input, projectId: survivor, tmuxSessionId: 'survivor' },
        '123 $2 1700000000',
      );
      const evidence = await service.getGuestRegistration(kept.id);
      writeSettingValue(sqlite, '__local.guest-session:' + removed.id + '-extra', { kept: true });
      for (const key of PROJECT_REPLICA_SETTING_KEYS) {
        writeSettingValue(sqlite, key, {
          [projectId]: `deleted ${key}`,
          [survivor]: `kept ${key}`,
        });
      }

      if (kind === 'regular') {
        await service.deleteProject(projectId);
      } else {
        await guests.initializeAndCleanup();
      }

      expect(sqlite.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)).toBeUndefined();
      expect(settingValue('__local.guest-session:' + removed.id)).toBeUndefined();
      expect(settingValue('__local.guest-session:' + removed.id + '-extra')).toBeDefined();
      expect(await service.getGuestRegistration(kept.id)).toEqual(evidence);
      for (const key of PROJECT_REPLICA_SETTING_KEYS) {
        expect(JSON.parse(settingValue(key) ?? 'null')).toEqual({ [survivor]: `kept ${key}` });
      }
    },
  );

  it('rolls back project deletion and earlier slice removals when a settings write fails', async () => {
    const projectId = await seedProject('Settings rollback');
    const guest = await service.createGuest(
      {
        projectId,
        name: 'Visitor',
        tmuxSessionId: 'guest',
        description: null,
        lastSeenAt: new Date().toISOString(),
      },
      '123 $0 1700000000',
    );
    const tag = await service.createTag({ projectId, name: 'child to restore' });
    writeSettingValue(sqlite, 'initialSessionPromptIds', { [projectId]: 'prompt-id' });
    writeSettingValue(sqlite, 'projectActivePresets', { [projectId]: 'Base' });
    const before = settingsRows();
    sqlite.exec(`
      CREATE TRIGGER reject_active_preset_clear
      BEFORE UPDATE ON settings
      WHEN NEW.key = 'projectActivePresets'
      BEGIN
        SELECT RAISE(ABORT, 'forced settings cleanup failure');
      END;
    `);

    await expect(service.deleteProject(projectId)).rejects.toThrow(
      'forced settings cleanup failure',
    );

    expect(await service.getProject(projectId)).toMatchObject({ id: projectId });
    expect((await service.getGuestRegistration(guest.id))?.sessionIdentity).toBe(
      '123 $0 1700000000',
    );
    expect(sqlite.prepare('SELECT id FROM tags WHERE id = ?').get(tag.id)).toEqual({ id: tag.id });
    expect(settingsRows()).toEqual(before);
  });

  it.each(['{invalid', '[]'])(
    'preserves an unreadable settings map %j during deletion',
    async (raw) => {
      const projectId = await seedProject('Unreadable settings on delete');
      writeSettingValue(sqlite, 'projectPresets', {});
      sqlite.prepare('UPDATE settings SET value = ? WHERE key = ?').run(raw, 'projectPresets');
      writeSettingValue(sqlite, 'projectActivePresets', { [projectId]: 'Base' });

      await service.deleteProject(projectId);

      expect(sqlite.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)).toBeUndefined();
      expect(settingValue('projectPresets')).toBe(raw);
      expect(settingValue('projectActivePresets')).toBe('{}');
    },
  );

  it('skips settings writes when the project has no slice', async () => {
    const projectId = await seedProject('No settings to delete');
    const survivor = await seedProject('Only project with settings');
    writeSettingValue(sqlite, 'autoClean.statusIds', { [survivor]: ['status-id'] });
    const before = settingsRows();
    sqlite.exec(`
      CREATE TRIGGER reject_settings_update BEFORE UPDATE ON settings
      BEGIN SELECT RAISE(ABORT, 'unexpected settings update'); END;
      CREATE TRIGGER reject_settings_insert BEFORE INSERT ON settings
      BEGIN SELECT RAISE(ABORT, 'unexpected settings insert'); END;
    `);

    await service.deleteProject(projectId);

    expect(sqlite.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)).toBeUndefined();
    expect(settingsRows()).toEqual(before);
  });

  function seedProviderEnv(env: Record<string, string>): string {
    const providerId = randomUUID();
    const now = new Date().toISOString();
    sqlite
      .prepare(
        `INSERT INTO providers (id, name, mcp_configured, env, created_at, updated_at)
         VALUES (?, ?, 0, ?, ?, ?)`,
      )
      .run(providerId, `provider-${providerId.slice(0, 6)}`, JSON.stringify(env), now, now);
    return providerId;
  }

  function insertScopeRow(providerId: string, envKey: string, projectId: string): void {
    sqlite
      .prepare(
        'INSERT INTO provider_env_scopes (provider_id, env_key, project_id, created_at) VALUES (?, ?, ?, ?)',
      )
      .run(providerId, envKey, projectId, new Date().toISOString());
  }

  function providerEnvKeys(providerId: string): string[] {
    const row = sqlite.prepare('SELECT env FROM providers WHERE id = ?').get(providerId) as {
      env: string | null;
    };
    return Object.keys(JSON.parse(row.env ?? '{}')).sort();
  }

  function scopeRows(providerId: string): Array<{ env_key: string; project_id: string }> {
    return sqlite
      .prepare(
        'SELECT env_key, project_id FROM provider_env_scopes WHERE provider_id = ? ORDER BY env_key, project_id',
      )
      .all(providerId) as Array<{ env_key: string; project_id: string }>;
  }

  it('drops a provider env key whose last scope row belonged to the deleted project', async () => {
    const providerId = seedProviderEnv({
      SOLO_KEY: 'solo-value',
      SHARED_KEY: 'shared-value',
      GLOBAL_KEY: 'global-value',
    });
    const deleted = await seedProject('Env scoped deleted');
    const survivor = await seedProject('Env scoped survivor');
    const unrelated = await seedProject('Env unrelated survivor');
    insertScopeRow(providerId, 'SOLO_KEY', deleted);
    insertScopeRow(providerId, 'SHARED_KEY', deleted);
    insertScopeRow(providerId, 'SHARED_KEY', survivor);

    await service.deleteProject(deleted);

    expect(providerEnvKeys(providerId)).toEqual(['GLOBAL_KEY', 'SHARED_KEY']);
    expect(scopeRows(providerId)).toEqual([{ env_key: 'SHARED_KEY', project_id: survivor }]);
    const survivorEnv = service.getProviderEnvForProject(providerId, survivor);
    expect(Object.keys(survivorEnv ?? {}).sort()).toEqual(['GLOBAL_KEY', 'SHARED_KEY']);
    expect(survivorEnv?.SHARED_KEY === 'shared-value').toBe(true);
    expect(survivorEnv?.GLOBAL_KEY === 'global-value').toBe(true);
    const unrelatedEnv = service.getProviderEnvForProject(providerId, unrelated);
    expect(Object.keys(unrelatedEnv ?? {})).toEqual(['GLOBAL_KEY']);
    expect(unrelatedEnv?.GLOBAL_KEY === 'global-value').toBe(true);
  });

  it('leaves a provider env key global on purpose when the deleted project had no scope rows', async () => {
    const providerId = seedProviderEnv({ GLOBAL_KEY: 'global-value' });
    const deleted = await seedProject('Env global deleted');

    await service.deleteProject(deleted);

    expect(providerEnvKeys(providerId)).toEqual(['GLOBAL_KEY']);
    expect(scopeRows(providerId)).toEqual([]);
  });

  it('rolls back the provider env change and the scope rows when the project delete fails after it', async () => {
    const providerId = seedProviderEnv({ SOLO_KEY: 'solo-value', GLOBAL_KEY: 'global-value' });
    const deleted = await seedProject('Env scoped rollback');
    insertScopeRow(providerId, 'SOLO_KEY', deleted);
    sqlite.exec(`
      CREATE TRIGGER reject_env_project_delete
      BEFORE DELETE ON projects
      WHEN OLD.id = '${deleted}'
      BEGIN
        SELECT RAISE(ABORT, 'forced env rollback failure');
      END;
    `);

    await expect(service.deleteProject(deleted)).rejects.toThrow('forced env rollback failure');

    expect(providerEnvKeys(providerId)).toEqual(['GLOBAL_KEY', 'SOLO_KEY']);
    expect(scopeRows(providerId)).toEqual([{ env_key: 'SOLO_KEY', project_id: deleted }]);
    expect(sqlite.prepare('SELECT id FROM projects WHERE id = ?').get(deleted)).toBeDefined();
  });
});
