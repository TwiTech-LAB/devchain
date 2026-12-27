import { ROUTED_BINDING_STATES } from '@devchain/shared';
import { Inject, Module } from '@nestjs/common';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { DbModule } from './db/db.module';
import { DB_CONNECTION } from './db/db.provider';
import { getRawSqliteClient } from './db/sqlite-raw';
import { TransactionRunner } from './db/transaction-runner';
import { LocalStorageService } from './local/local-storage.service';
import {
  STORAGE_SERVICE,
  type ProjectHostStorage,
  type RemoteStorage,
} from './interfaces/storage.interface';
import { SNAPSHOT_PROMPT_WRITER } from './interfaces/snapshot-prompt-writer.interface';
import { EventsInfraModule } from '../events/events-infra.module';
import { ProjectChangesModule } from '../project-changes/project-changes.module';
import { ProjectWriteGate } from './write-gate/project-write-gate';
import { ProjectChangeJournal } from '../project-changes/project-change-journal';
import { VaultStoreKey } from './local/vault-store-key';
import { SessionUsageStore } from './sessions/session-usage.store';

@Module({
  imports: [DbModule, EventsInfraModule, ProjectChangesModule],
  providers: [
    ProjectWriteGate,
    SessionUsageStore,
    VaultStoreKey,
    LocalStorageService,
    {
      provide: TransactionRunner,
      useFactory: (db: BetterSQLite3Database) => new TransactionRunner(getRawSqliteClient(db)),
      inject: [DB_CONNECTION],
    },
    {
      provide: STORAGE_SERVICE,
      useExisting: LocalStorageService,
    },
    {
      provide: SNAPSHOT_PROMPT_WRITER,
      useExisting: LocalStorageService,
    },
  ],
  exports: [
    STORAGE_SERVICE,
    SNAPSHOT_PROMPT_WRITER,
    ProjectWriteGate,
    SessionUsageStore,
    TransactionRunner,
    VaultStoreKey,
  ],
})
export class StorageModule {
  constructor(
    @Inject(STORAGE_SERVICE) storage: RemoteStorage & ProjectHostStorage,
    gate: ProjectWriteGate,
    journal: ProjectChangeJournal,
  ) {
    gate.bindStorage(storage);
    journal.bindOwnership((projectId) => {
      const remote = gate.getRemoteOwner(projectId);
      return !remote || !ROUTED_BINDING_STATES.has(remote.state);
    });
  }
}
