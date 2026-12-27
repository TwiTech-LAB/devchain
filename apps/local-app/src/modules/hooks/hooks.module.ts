import { QuestionAnswerService } from './services/question-answer.service';
import { Module } from '@nestjs/common';
import { dirname, resolve } from 'node:path';
import { getDbConfig } from '../storage/db/db.config';
import { HooksController } from './controllers/hooks.controller';
import { HooksService } from './services/hooks.service';
import { CLAUDE_HOOKS_ROOT, HooksConfigService } from './services/hooks-config.service';
import { CopilotHooksConfigService } from './services/copilot-hooks-config.service';
import { DevinHooksConfigService } from './services/devin-hooks-config.service';
import { PendingAskUserQuestionService } from './services/pending-ask-user-question.service';
import { ProjectChangesModule } from '../project-changes/project-changes.module';
import { SessionRowsModule } from '../storage/sessions/session-rows.module';
import { StorageModule } from '../storage/storage.module';
import { EventsCoreModule } from '../events/events-core.module';
import { RuntimeContextCaptureModule } from '../runtime-context-capture/runtime-context-capture.module';
import { ProcessExecutorModule } from '../terminal/services/process-executor/process-executor.module';

@Module({
  imports: [
    StorageModule,
    SessionRowsModule,
    ProjectChangesModule,
    EventsCoreModule,
    RuntimeContextCaptureModule,
    ProcessExecutorModule,
  ],
  controllers: [HooksController],
  providers: [
    HooksService,
    {
      provide: CLAUDE_HOOKS_ROOT,
      useFactory: () => resolve(dirname(getDbConfig().dbPath), 'claude-hooks'),
    },
    HooksConfigService,
    CopilotHooksConfigService,
    DevinHooksConfigService,
    PendingAskUserQuestionService,
    QuestionAnswerService,
  ],
  exports: [
    HooksService,
    HooksConfigService,
    CopilotHooksConfigService,
    DevinHooksConfigService,
    PendingAskUserQuestionService,
    QuestionAnswerService,
  ],
})
export class HooksModule {}
