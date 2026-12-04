import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { join } from 'path';

// Jest's module registry scopes this snapshot to one spec file.
let snapshot: Buffer | undefined;

export function createTestDatabase(): {
  sqlite: Database.Database;
  db: BetterSQLite3Database;
} {
  if (!snapshot) {
    const template = new Database(':memory:');
    try {
      template.pragma('foreign_keys = OFF');
      migrate(drizzle(template), { migrationsFolder: join(__dirname, '../../..', 'drizzle') });
      snapshot = template.serialize();
    } finally {
      template.close();
    }
  }

  const sqlite = new Database(snapshot);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  return { sqlite, db: drizzle(sqlite) };
}

/** Schedules a direct write in a separate microtask on the same SQLite connection. */
export function observeIndependentSqliteWrite(sqlite: Database.Database) {
  sqlite.exec('CREATE TEMP TABLE IF NOT EXISTS independent_writes (id INTEGER PRIMARY KEY)');
  sqlite.exec('DELETE FROM independent_writes');

  const schedule = () => {
    queueMicrotask(() => sqlite.prepare('INSERT INTO independent_writes DEFAULT VALUES').run());
  };
  return {
    schedule,
    count: () =>
      (
        sqlite.prepare('SELECT count(*) AS count FROM independent_writes').get() as {
          count: number;
        }
      ).count,
  };
}

export function observeIndependentWriteOnEpicInsert(sqlite: Database.Database) {
  const write = observeIndependentSqliteWrite(sqlite);
  sqlite.function('schedule_independent_write', write.schedule);
  sqlite.exec(`
    CREATE TEMP TRIGGER schedule_epic_insert_write AFTER INSERT ON epics
    BEGIN
      SELECT schedule_independent_write();
    END;
  `);
  return write;
}
