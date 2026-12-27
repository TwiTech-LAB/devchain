import { SessionRowsModule } from '../storage/sessions/session-rows.module';
import { Module } from '@nestjs/common';
import { TerminalStreamService } from './services/terminal-stream.service';
import { PtyService } from './services/pty.service';
import { TerminalGateway } from './gateways/terminal.gateway';
import { EventsCoreModule } from '../events/events-core.module';
import { SettingsModule } from '../settings/settings.module';
import { SessionTerminalRuntimeModule } from '../session-terminal-runtime/session-terminal-runtime.module';
import { TerminalSeedService } from './services/terminal-seed.service';
import { TerminalSessionRegistry } from './services/terminal-session/terminal-session-registry';
import { SettingsService } from '../settings/services/settings.service';
import { TerminalRegistryRehydrator } from './services/terminal-registry-rehydrator.service';
import { TerminalActivityService } from './services/terminal-activity.service';
import { PermissionPromptWatchService } from './services/provider-prompt/permission-prompt-watch.service';
import { RealtimeBroadcastModule } from '../realtime/realtime-broadcast.module';
import { TerminalDeliveryModule } from './terminal-delivery.module';
import { MetricsModule } from '../metrics/metrics.module';
import { TerminalSocketDrainAdapter } from './services/terminal-socket-drain.adapter';
import { TerminalSendSchedulerService } from './services/terminal-send-scheduler.service';
import { HumanPromptStateService } from './services/human-prompt-state.service';
import { StandaloneTerminalService } from './services/standalone-terminal.service';
import { ProcessExecutorModule } from './services/process-executor/process-executor.module';
import { HooksModule } from '../hooks/hooks.module';
import { TerminalImageInputService } from './services/terminal-image-input.service';
import { RuntimeDirectoryModule } from '../runtime-directory/runtime-directory.module';
import { StorageModule } from '../storage/storage.module';
import { ProjectChangesModule } from '../project-changes/project-changes.module';

@Module({
  imports: [
    RuntimeDirectoryModule,
    StorageModule,
    SessionRowsModule,
    ProjectChangesModule,
    TerminalDeliveryModule,
    ProcessExecutorModule,
    EventsCoreModule,
    SettingsModule,
    SessionTerminalRuntimeModule,
    RealtimeBroadcastModule,
    MetricsModule,
    HooksModule,
  ],
  providers: [
    TerminalImageInputService,
    TerminalStreamService,
    PtyService,
    TerminalGateway,
    TerminalSeedService,
    TerminalSocketDrainAdapter,
    TerminalSendSchedulerService,
    {
      provide: TerminalSessionRegistry,
      useFactory: (settingsService: SettingsService, humanPromptState: HumanPromptStateService) =>
        new TerminalSessionRegistry(
          () => settingsService.getActivityIdleTimeoutMs(),
          humanPromptState,
        ),
      inject: [SettingsService, HumanPromptStateService],
    },
    TerminalRegistryRehydrator,
    TerminalActivityService,
    PermissionPromptWatchService,
    StandaloneTerminalService,
  ],
  exports: [
    TerminalStreamService,
    PtyService,
    TerminalGateway,
    TerminalSeedService,
    TerminalSendSchedulerService,
    TerminalDeliveryModule,
    TerminalSessionRegistry,
    TerminalActivityService,
    StandaloneTerminalService,
  ],
})
export class TerminalModule {}
