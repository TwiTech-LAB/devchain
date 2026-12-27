import { Module } from '@nestjs/common';
import { EventsCoreModule } from '../events/events-core.module';
import { ProjectChangesModule } from '../project-changes/project-changes.module';
import { SessionRowsModule } from '../storage/sessions/session-rows.module';
import { VaultRequestStore } from './vault-request.store';

/**
 * The pending-request store on its own, so `VaultModule` (the use gate) and
 * `VaultRequestsModule` (the answers) can both hold it without importing each other.
 */
@Module({
  imports: [EventsCoreModule, ProjectChangesModule, SessionRowsModule],
  providers: [VaultRequestStore],
  exports: [VaultRequestStore],
})
export class VaultRequestStoreModule {}
