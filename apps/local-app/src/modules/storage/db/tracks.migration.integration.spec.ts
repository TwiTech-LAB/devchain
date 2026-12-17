import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { join } from 'node:path';
import { LocalStorageService } from '../local/local-storage.service';
import { TeamsStore } from '../../teams/storage/teams.store';

// Upgrade a populated database so defaults and constraints run against pre-fork rows.
describe('Track migrations', () => {
  it('preserves Main teams and enforces case-insensitive names within each scope', async () => {
    const sqlite = new Database(':memory:');
    try {
      const migrations = readMigrationFiles({
        migrationsFolder: join(__dirname, '../../../../drizzle'),
      });
      sqlite.pragma('foreign_keys = OFF');
      for (const migration of migrations.slice(0, 107)) {
        for (const statement of migration.sql) sqlite.exec(statement);
      }

      sqlite.pragma('foreign_keys = ON');
      sqlite.exec(`
        INSERT INTO projects (id, name, root_path, created_at, updated_at)
        VALUES ('project', 'Project', '/tmp/project', 'created', 'updated');
        INSERT INTO teams (id, project_id, name, created_at, updated_at)
        VALUES ('main-team', 'project', 'Builders', 'created', 'updated');
      `);
      sqlite.transaction(() => {
        for (const statement of migrations[107].sql) sqlite.exec(statement);
      })();

      sqlite.exec(`
        INSERT INTO tracks (id, project_id, name, slug, branch, base_branch, base_sha, status, created_at, updated_at)
        VALUES ('track', 'project', 'Feature', 'feature', 'dev/feature', 'main', 'base', 'active', 'created', 'updated');
      `);
      sqlite.transaction(() => {
        for (const migration of migrations.slice(108, 110)) {
          for (const statement of migration.sql) sqlite.exec(statement);
        }
      })();
      const db = drizzle(sqlite);
      const storage = new LocalStorageService(db);
      const teams = new TeamsStore(db);
      const track = await storage.getTrack('track');
      expect(track).toMatchObject({ name: 'Feature', status: 'active' });
      expect(await storage.isForkTrack(track.id)).toBe(false);
      const team = { projectId: 'project', memberAgentIds: [] };
      expect(await teams.getTeam('main-team')).toMatchObject({ name: 'Builders', trackId: null });
      await expect(teams.createTeam({ ...team, name: 'BUILDERS' })).rejects.toThrow(
        'already exists',
      );
      await expect(
        teams.createTeam({ ...team, trackId: track.id, name: 'Builders' }),
      ).resolves.toMatchObject({ trackId: track.id });
      await expect(
        teams.createTeam({ ...team, trackId: track.id, name: 'BUILDERS' }),
      ).rejects.toThrow('already exists');
      expect(sqlite.pragma('foreign_key_check')).toEqual([]);
    } finally {
      sqlite.close();
    }
  });
});
