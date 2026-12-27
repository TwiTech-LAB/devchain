import { SessionUsageModule } from '../session-usage/session-usage.module';
import { Module } from '@nestjs/common';
import { AgentMessageDeliveryModule } from '../agent-message-delivery/agent-message-delivery.module';
import { EventsInfraModule } from '../events/events-infra.module';
import { EventsModule } from '../events/events.module';
import { ProjectChangesModule } from '../project-changes/project-changes.module';
import { SessionsLifecycleModule } from '../sessions/sessions-lifecycle.module';
import { SessionsModule } from '../sessions/sessions.module';
import { StorageModule } from '../storage/storage.module';
import { TeamsStore } from '../teams/storage/teams.store';
import { WorktreesModule } from '../worktrees/worktrees.module';
import { TracksController } from './tracks.controller';
import { TracksService } from './tracks.service';

@Module({
  imports: [
    SessionUsageModule,
    AgentMessageDeliveryModule,
    EventsInfraModule,
    EventsModule,
    ProjectChangesModule,
    SessionsLifecycleModule,
    SessionsModule,
    StorageModule,
    WorktreesModule,
  ],
  providers: [TracksService, TeamsStore],
  controllers: [TracksController],
  exports: [TracksService],
})
export class TracksModule {}
