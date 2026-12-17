import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'path';

const migrationsFolder = join(__dirname, '../../..', 'drizzle');
// Provided by test/jest-node-environment.cjs for batch runs.
declare const copyDatabaseSnapshot: ((build: () => Buffer) => Buffer) | undefined;
let snapshot: Buffer | undefined;

function buildSnapshot(): Buffer {
  const template = new Database(':memory:');
  try {
    template.pragma('foreign_keys = OFF');
    migrate(drizzle(template), { migrationsFolder });
    return template.serialize();
  } finally {
    template.close();
  }
}

function migratedSnapshot(): Buffer {
  snapshot ??=
    typeof copyDatabaseSnapshot === 'function'
      ? copyDatabaseSnapshot(buildSnapshot)
      : buildSnapshot();
  return snapshot;
}

/** A new instance gets a private copy. A restarted instance keeps its existing data. */
export function createTestDatabase(path = ':memory:'): {
  sqlite: Database.Database;
  db: BetterSQLite3Database;
} {
  const memory = path === ':memory:';
  const existing = !memory && existsSync(path);
  if (!memory && !existing) writeFileSync(path, migratedSnapshot(), { flag: 'wx' });
  const sqlite = new Database(memory ? migratedSnapshot() : path);
  sqlite.pragma('journal_mode = WAL');
  const db = drizzle(sqlite);
  if (existing) {
    sqlite.pragma('foreign_keys = OFF');
    migrate(db, { migrationsFolder });
  }
  sqlite.pragma('foreign_keys = ON');
  return { sqlite, db };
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
