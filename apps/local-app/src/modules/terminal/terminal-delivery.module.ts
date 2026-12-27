import { Module } from '@nestjs/common';
import { EventsCoreModule } from '../events/events-core.module';
import { HooksModule } from '../hooks/hooks.module';
import { ProviderUsageAccountsModule } from '../provider-usage/provider-usage-accounts.module';
import { RuntimeContextCaptureModule } from '../runtime-context-capture/runtime-context-capture.module';
import { SettingsModule } from '../settings/settings.module';
import { SessionRowsModule } from '../storage/sessions/session-rows.module';
import { ProcessExecutorModule } from './services/process-executor/process-executor.module';
import { GuestDeliveryService } from './services/guest-delivery.service';
import { TerminalDeliveryFacade } from './services/terminal-delivery-facade.service';
import { HumanPromptStateService } from './services/human-prompt-state.service';
import { HumanPromptInputService } from './services/human-prompt-input.service';
import { ProviderPromptPort } from './services/provider-prompt/provider-prompt.port';
import { SessionLogPromptsService } from './services/provider-prompt/session-log-prompts.service';
import { ProviderPromptService } from './services/provider-prompt/provider-prompt.service';
import { TerminalIOService } from './services/terminal-io/terminal-io.service';

@Module({
  imports: [
    EventsCoreModule,
    ProcessExecutorModule,
    SettingsModule,
    SessionRowsModule,
    RuntimeContextCaptureModule,
    ProviderUsageAccountsModule,
    HooksModule,
  ],
  providers: [
    HumanPromptStateService,
    HumanPromptInputService,
    TerminalIOService,
    GuestDeliveryService,
    TerminalDeliveryFacade,
    SessionLogPromptsService,
    { provide: ProviderPromptPort, useClass: ProviderPromptService },
  ],
  exports: [
    HumanPromptStateService,
    HumanPromptInputService,
    TerminalIOService,
    GuestDeliveryService,
    TerminalDeliveryFacade,
    SessionLogPromptsService,
    ProviderPromptPort,
  ],
})
export class TerminalDeliveryModule {}
