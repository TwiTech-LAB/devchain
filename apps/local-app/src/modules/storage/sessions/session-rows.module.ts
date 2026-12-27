import { Module } from '@nestjs/common';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import { ProjectChangesModule } from '../../project-changes/project-changes.module';
import { SessionUsageModule } from '../../session-usage/session-usage.module';
import { DB_CONNECTION } from '../db/db.provider';
import { DbModule } from '../db/db.module';
import { SessionRowStore } from './session-row.store';
import { SessionRunLifecycle } from './session-run-lifecycle';

@Module({
  imports: [DbModule, ProjectChangesModule, SessionUsageModule],
  providers: [
    SessionRunLifecycle,
    {
      provide: SessionRowStore,
      inject: [DB_CONNECTION, SessionRunLifecycle, ProjectChangeJournal],
      useFactory: (
        db: BetterSQLite3Database,
        usage: SessionRunLifecycle,
        journal: ProjectChangeJournal,
      ) => new SessionRowStore(db, usage, journal),
    },
  ],
  exports: [SessionRowStore, SessionRunLifecycle],
})
export class SessionRowsModule {}
