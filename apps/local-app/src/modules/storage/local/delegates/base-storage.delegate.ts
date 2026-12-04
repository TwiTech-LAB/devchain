import type Database from 'better-sqlite3';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { getRawSqliteClient } from '../../db/sqlite-raw';
import { TransactionRunner } from '../../db/transaction-runner';
import { VersionedMutationExecutor } from '../versioned-mutation.executor';
import type { ProjectWriteGate } from '../../write-gate/project-write-gate';

export interface StorageDelegateContext {
  db: BetterSQLite3Database;
  rawClient: Database.Database;
  gate?: ProjectWriteGate;
}

export function createStorageDelegateContext(
  db: BetterSQLite3Database,
  gate?: ProjectWriteGate,
): StorageDelegateContext {
  return {
    db,
    rawClient: getRawSqliteClient(db),
    gate,
  };
}

export abstract class BaseStorageDelegate {
  protected readonly db: BetterSQLite3Database;
  protected readonly rawClient: Database.Database;
  protected readonly writeGate?: ProjectWriteGate;
  protected readonly txRunner: TransactionRunner;
  protected readonly versionedMutationExecutor: VersionedMutationExecutor;

  protected constructor(context: StorageDelegateContext) {
    this.db = context.db;
    this.rawClient = context.rawClient;
    this.writeGate = context.gate;
    this.txRunner = new TransactionRunner(context.rawClient);
    this.versionedMutationExecutor = new VersionedMutationExecutor(this.txRunner);
  }
}
