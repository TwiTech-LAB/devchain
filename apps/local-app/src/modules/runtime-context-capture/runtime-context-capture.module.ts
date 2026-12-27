import { Module } from '@nestjs/common';
import { DbModule } from '../storage/db/db.module';
import { EventsInfraModule } from '../events/events-infra.module';
import { RuntimeContextCaptureService } from './runtime-context-capture.service';
import { LaunchedProviderCliStore } from './launched-provider-cli.store';
import { ClaudeLaunchSettingsMaterializerService } from './claude-launch-settings-materializer.service';
import { CodexPluginProfileMaterializerService } from './codex-plugin-profile-materializer.service';

@Module({
  imports: [DbModule, EventsInfraModule],
  providers: [
    RuntimeContextCaptureService,
    LaunchedProviderCliStore,
    ClaudeLaunchSettingsMaterializerService,
    CodexPluginProfileMaterializerService,
  ],
  exports: [
    RuntimeContextCaptureService,
    LaunchedProviderCliStore,
    ClaudeLaunchSettingsMaterializerService,
    CodexPluginProfileMaterializerService,
  ],
})
export class RuntimeContextCaptureModule {}
