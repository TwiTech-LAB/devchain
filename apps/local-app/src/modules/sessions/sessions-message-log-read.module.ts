import { Module } from '@nestjs/common';
import { SessionsModule } from './sessions.module';
import { SessionsMessageLogReadFacade } from './services/sessions-message-log-read.facade';

/**
 * Exposes read-only receipts and pending messages from the ledger used by the session pool.
 */
@Module({
  imports: [SessionsModule],
  providers: [SessionsMessageLogReadFacade],
  exports: [SessionsMessageLogReadFacade],
})
export class SessionsMessageLogReadModule {}
