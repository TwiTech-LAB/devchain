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
import { ProjectWriteGate } from './write-gate/project-write-gate';
import { VaultStoreKey } from './local/vault-store-key';

@Module({
  imports: [DbModule, EventsInfraModule],
  providers: [
    ProjectWriteGate,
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
    TransactionRunner,
    VaultStoreKey,
  ],
})
export class StorageModule {
  constructor(
    @Inject(STORAGE_SERVICE) storage: RemoteStorage & ProjectHostStorage,
    gate: ProjectWriteGate,
  ) {
    gate.bindStorage(storage);
  }
}
