import Database from 'better-sqlite3';
import type { KnownPrompt, OpenPromptReader, PromptSnapshot } from './types';

// The port's abort timer cannot interrupt a synchronous SQLite lock wait.
export function sqliteReader(
  path: string,
  snapshot: (db: Database.Database, known: readonly KnownPrompt[]) => PromptSnapshot | null,
): OpenPromptReader {
  return async (known) => {
    try {
      const db = new Database(path, { readonly: true, fileMustExist: true, timeout: 0 });
      try {
        return db.transaction(() => snapshot(db, known))();
      } finally {
        db.close();
      }
    } catch {
      return null;
    }
  };
}
