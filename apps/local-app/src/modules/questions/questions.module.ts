import { EventsCoreModule } from '../events/events-core.module';
import { SettingsModule } from '../settings/settings.module';
import { Module } from '@nestjs/common';
import { HooksModule } from '../hooks/hooks.module';
import { ProjectChangesModule } from '../project-changes/project-changes.module';
import { ProviderAdaptersModule } from '../providers/adapters/provider-adapters.module';
import { SessionsModule } from '../sessions/sessions.module';
import { StorageModule } from '../storage/storage.module';
import { TerminalModule } from '../terminal/terminal.module';
import { QuestionDeliveryService } from './question-delivery.service';
import { QuestionsController } from './questions.controller';
import { QuestionsService } from './questions.service';

@Module({
  imports: [
    SettingsModule,
    EventsCoreModule,
    StorageModule,
    SessionsModule,
    TerminalModule,
    HooksModule,
    ProjectChangesModule,
    ProviderAdaptersModule,
  ],
  controllers: [QuestionsController],
  providers: [QuestionsService, QuestionDeliveryService],
  exports: [QuestionsService],
})
export class QuestionsModule {}
