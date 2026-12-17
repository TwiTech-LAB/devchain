import Database from 'better-sqlite3';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { join } from 'node:path';

describe('0108 review tracks migration', () => {
  it('keeps existing active and closed reviews in Main with valid foreign keys', () => {
    const sqlite = new Database(':memory:');
    try {
      const migrations = readMigrationFiles({
        migrationsFolder: join(__dirname, '../../../../drizzle'),
      });
      sqlite.pragma('foreign_keys = OFF');
      for (const migration of migrations.slice(0, 108)) {
        for (const statement of migration.sql) sqlite.exec(statement);
      }

      sqlite.pragma('foreign_keys = ON');
      sqlite.exec(`
        INSERT INTO projects (id, name, root_path, created_at, updated_at)
        VALUES ('project', 'Project', '/tmp/project', 'created', 'updated');
        INSERT INTO reviews
          (id, project_id, title, status, base_ref, head_ref, created_by, created_at, updated_at)
        VALUES
          ('a', 'project', 'Active', 'pending', 'main', 'HEAD', 'user', 'created', 'updated'),
          ('b', 'project', 'Closed', 'closed', 'main', 'HEAD', 'user', 'created', 'updated');
      `);
      sqlite.transaction(() => {
        for (const statement of migrations[108].sql) sqlite.exec(statement);
      })();

      expect(sqlite.prepare('SELECT id, status, track_id FROM reviews ORDER BY id').all()).toEqual([
        { id: 'a', status: 'pending', track_id: null },
        { id: 'b', status: 'closed', track_id: null },
      ]);
      expect(sqlite.pragma('foreign_key_check')).toEqual([]);
    } finally {
      sqlite.close();
    }
  });
});
