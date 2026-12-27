import { Module } from '@nestjs/common';
import { AgentMessageDeliveryModule } from '../agent-message-delivery/agent-message-delivery.module';
import { SessionsMessageLogReadModule } from '../sessions/sessions-message-log-read.module';
import { SessionsReadModule } from '../sessions/sessions-read.module';
import { StorageModule } from '../storage/storage.module';
import { UserAgentMessagingService } from './services/user-agent-messaging.service';

@Module({
  imports: [
    StorageModule,
    SessionsReadModule,
    SessionsMessageLogReadModule,
    AgentMessageDeliveryModule,
  ],
  providers: [UserAgentMessagingService],
  exports: [UserAgentMessagingService],
})
export class UserAgentMessagingModule {}
