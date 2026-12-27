import { SessionUsageModule } from '../session-usage/session-usage.module';
import { Module } from '@nestjs/common';
import { ProjectsController } from './controllers/projects.controller';
import { ProjectsService } from './services/projects.service';
import { ProjectProviderProvisioningService } from './services/project-provider-provisioning.service';
import { ProjectProgressService } from './services/project-progress.service';
import { ProjectTemplateUpgradeService } from './services/project-template-upgrade.service';
import { ProjectRegistryImportService } from './services/project-registry-import.service';
import { TemplatePipeline } from './template-codec/template-pipeline';
import { StorageModule } from '../storage/storage.module';
import { ProjectChangesModule } from '../project-changes/project-changes.module';
import { ProjectChangeLookup } from '../project-changes/project-change-lookup';
import { ProjectChangesReadService } from '../project-changes/project-changes-read.service';
import {
  ProjectChangesService,
  StoredProjectChangeLookup,
} from './services/project-changes.service';
import { ProjectChangesWaitService } from './services/project-changes-wait.service';
import { WorktreesModule } from '../worktrees/worktrees.module';
import { TerminalModule } from '../terminal/terminal.module';
import { SessionsModule } from '../sessions/sessions.module';
import { SettingsModule } from '../settings/settings.module';
import { WatchersModule } from '../watchers/watchers.module';
import { TeamsModule } from '../teams/teams.module';
import { RegistryModule } from '../registry/registry.module';
import { CoreNormalModule } from '../core/core-normal.module';
import { ProviderUsageModule } from '../provider-usage/provider-usage.module';
import { ProvidersModule } from '../providers/providers.module';
import { ScheduledEpicsModule } from '../scheduled-epics/scheduled-epics.module';
import { EventsCoreModule } from '../events/events-core.module';
import { QuestionsModule } from '../questions/questions.module';
import { VaultRequestStoreModule } from '../vault-requests/vault-request-store.module';

@Module({
  imports: [
    SessionUsageModule,
    StorageModule,
    ProjectChangesModule,
    SessionsModule,
    TerminalModule,
    WorktreesModule,
    SettingsModule,
    WatchersModule,
    TeamsModule,
    RegistryModule,
    CoreNormalModule,
    ProvidersModule,
    ProviderUsageModule,
    ScheduledEpicsModule,
    EventsCoreModule,
    QuestionsModule,
    VaultRequestStoreModule,
  ],
  controllers: [ProjectsController],
  providers: [
    ProjectsService,
    ProjectProgressService,
    ProjectChangesService,
    ProjectChangesReadService,
    ProjectChangesWaitService,
    { provide: ProjectChangeLookup, useClass: StoredProjectChangeLookup },
    ProjectProviderProvisioningService,
    ProjectTemplateUpgradeService,
    ProjectRegistryImportService,
    TemplatePipeline,
  ],
  exports: [ProjectsService, ProjectTemplateUpgradeService, ProjectRegistryImportService],
})
export class ProjectsModule {}
