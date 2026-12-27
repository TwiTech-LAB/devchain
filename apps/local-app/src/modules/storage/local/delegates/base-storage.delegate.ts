import type Database from 'better-sqlite3';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { getRawSqliteClient } from '../../db/sqlite-raw';
import { recordProjectChange } from '../../db/record-project-change';
import { TransactionRunner } from '../../db/transaction-runner';
import type { ProjectChangeInput } from '../../../project-changes/project-change-entry';
import { ProjectChangeJournal } from '../../../project-changes/project-change-journal';
import { VersionedMutationExecutor } from '../versioned-mutation.executor';
import { SessionUsageStore } from '../../sessions/session-usage.store';
import { ProjectWriteGate } from '../../write-gate/project-write-gate';

export interface StorageDelegateContext {
  db: BetterSQLite3Database;
  rawClient: Database.Database;
  gate?: ProjectWriteGate;
  usage?: SessionUsageStore;
  journal: ProjectChangeJournal;
}

export function createStorageDelegateContext(
  db: BetterSQLite3Database,
  gate?: ProjectWriteGate,
  usage?: SessionUsageStore,
  journal: ProjectChangeJournal = new ProjectChangeJournal(),
): StorageDelegateContext {
  return {
    db,
    rawClient: getRawSqliteClient(db),
    gate,
    usage: usage ?? new SessionUsageStore(db, gate ?? new ProjectWriteGate()),
    journal,
  };
}

export abstract class BaseStorageDelegate {
  protected readonly db: BetterSQLite3Database;
  protected readonly rawClient: Database.Database;
  private readonly usageStore?: SessionUsageStore;
  protected get sessionUsage(): SessionUsageStore {
    if (!this.usageStore) throw new Error('Session cleanup requires the usage store');
    return this.usageStore;
  }
  protected readonly writeGate?: ProjectWriteGate;
  protected readonly txRunner: TransactionRunner;
  protected readonly versionedMutationExecutor: VersionedMutationExecutor;
  protected readonly journal: ProjectChangeJournal;

  protected constructor(context: StorageDelegateContext) {
    this.usageStore = context.usage;
    this.db = context.db;
    this.rawClient = context.rawClient;
    this.writeGate = context.gate;
    this.journal = context.journal;
    this.txRunner = new TransactionRunner(context.rawClient);
    this.versionedMutationExecutor = new VersionedMutationExecutor(this.txRunner);
  }

  /** For a change that appends no event in its transaction. The event store records the others. */
  protected recordChange(projectId: string, change: ProjectChangeInput): void {
    recordProjectChange(this.txRunner, this.journal, projectId, change, this.rawClient);
  }
}
