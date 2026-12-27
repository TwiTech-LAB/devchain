import { SessionUsageModule } from '../session-usage/session-usage.module';
import { TrackHandoff } from './operations/track-handoff';
import { WorktreesModule } from '../worktrees/worktrees.module';
import { ProjectChangesModule } from '../project-changes/project-changes.module';
import { TeamsStore } from '../teams/storage/teams.store';
import { RemoteWorktreeGuard } from './operations/remote-worktree-guard';
import { RemoteApiKeyManagementService } from './auth/remote-api-key-management.service';
import { RemoteApiKeyController } from './controllers/remote-api-key.controller';
import { RemoteApiKeyModule } from './auth/remote-api-key.module';
import { HostApiKeyModule } from './host/host-api-key.module';
import { ProvidersModule } from '../providers/providers.module';
import { ProviderCliStateModule } from '../providers/services/provider-cli-state.module';
import { HostProviderCliSettingsController } from './host/host-provider-cli-settings.controller';
import { HostProviderCliSettingsService } from './host/host-provider-cli-settings.service';
import { RemoteProviderCliSettingsService } from './services/remote-provider-cli-settings.service';
import { HostProviderUsageSettingsController } from './host/host-provider-usage-settings.controller';
import { HostOperatorPublicSettingsModule } from './host/host-operator-public-settings.module';
import { HostProviderUsageSettingsService } from './host/host-provider-usage-settings.service';
import { RemoteProviderUsageSettingsService } from './services/remote-provider-usage-settings.service';
import { HostProviderSettingsController } from './host/host-provider-settings.controller';
import { HostProviderSettingsService } from './host/host-provider-settings.service';
import { RemoteProviderSettingsService } from './services/remote-provider-settings.service';
import { RemoteVaultPushService } from './services/remote-vault-push.service';
import { VaultModule } from '../vault/vault.module';
import { RemoteSkillSettingsService } from './services/remote-skill-settings.service';
import { SkillsModule } from '../skills/skills.module';
import { SettingsModule } from '../settings/settings.module';
import { OperatorPublicLinkModule } from '../operator-mcp/operator-public-link.module';
import { RemoteOperatorPublicSettingsService } from './services/remote-operator-public-settings.service';
import { HostSkillSettingsController } from './host/host-skill-settings.controller';
import { HostVaultController } from './host/host-vault.controller';
import { HostPhonesController } from './host/host-phones.controller';
import { RemotePhoneListService } from './services/remote-phone-list.service';
import { E2eeModule } from '../e2ee/e2ee.module';
import { CloudModule } from '../cloud/cloud.module';
import { TunnelKeypairModule } from '../cloud-tunnel/tunnel-keypair.module';
import { HostIntegrationsController } from './host/host-integrations.controller';
import { RemoteIntegrationPushService } from './services/remote-integration-push.service';
import { RemoteLinkWriterService } from './services/remote-link-writer.service';
import { IntegrationVmCacheModule } from '../external-integrations/vm-cache/integration-vm-cache.module';
import { VaultVmCacheModule } from '../vault/vault-vm-cache.module';
import { HostSkillSettingsService } from './host/host-skill-settings.service';
import { GitModule } from '../git/git.module';
import { RemoteFileSyncService } from './sync/remote-file-sync.service';
import { GitOwnerStore } from './git-owner.store';
import { FileSyncSuggestionsService } from './sync/file-sync-suggestions.service';
import { ManagedExclusionsCheckService } from './sync/managed-exclusions-check.service';
import { ManagedExclusionsRemovalStore } from './sync/managed-exclusions-removal.store';
import { FileSyncFailuresService } from './sync/file-sync-failures.service';
import { FileSyncPatternPreviewService } from './sync/file-sync-pattern-preview.service';
import { ProjectFileSyncController } from './sync/project-file-sync.controller';
import { FileSyncStatusController } from './sync/file-sync-status.controller';
import { FileSyncStatusService } from './sync/file-sync-status.service';
import { DockerArchiveJournal } from '../core/controllers/docker-archive-journal';
import { HostDockerRecoveryService } from './host/host-docker-recovery.service';
import { HostDockerController } from './host/host-docker.controller';
import { HostDockerService } from './host/host-docker.service';
import { HostDockerVolumeAssociationsStore } from './host/host-docker-volume-associations.store';
import { HostDockerBodyParser } from './host/host-docker-body.parser';
import { DockerPlanController } from './docker/docker-plan.controller';
import { DockerPlanService } from './docker/docker-plan.service';
import { DockerPlanSourceService } from './docker/docker-plan-source.service';
import { DockerHandoff } from './docker/docker-handoff';
import { DockerCopyBack } from './docker/docker-copy-back';
import { DockerCopyBackExclusions } from './docker/docker-copy-back-exclusions';
import { DockerHandoffStore } from './docker/docker-handoff.store';
import { TranscriptPathValidator } from '../session-reader/services/transcript-path-validator.service';
import { TranscriptFilesService } from './transcripts/transcript-files.service';
import { TranscriptHandoff } from './operations/transcript-handoff';
import { HostTranscriptsController } from './host/host-transcripts.controller';
import { HostTranscriptBodyParser } from './host/host-transcript-body.parser';
import { Module } from '@nestjs/common';
import { StorageModule } from '../storage/storage.module';
import { STORAGE_SERVICE } from '../storage/interfaces/storage.interface';
import { RealtimeBroadcastModule } from '../realtime/realtime-broadcast.module';
import { EventsModule } from '../events/events.module';
import { EventsService } from '../events/services/events.service';
import { RemotesController } from './controllers/remotes.controller';
import { RemoteProbeController } from './controllers/remote-probe.controller';
import { RemoteProbeService } from './services/remote-probe.service';
import { RemoteHealthService } from './services/remote-health.service';
import { RemoteProxyService } from './services/remote-proxy.service';
import { RemotesService } from './services/remotes.service';
import { REMOTE_HEALTH_PORT } from './ports/remote-health.port';
import { REMOTE_MIRROR_SYNC_PORT } from './ports/remote-mirror-sync.port';
import { REMOTE_VAULT_DELIVERY_PORT } from './ports/remote-vault-delivery.port';
import { ProjectReplicaBuilder } from './replica/project-replica.builder';
import { ProjectReplicaApplier } from './replica/project-replica.applier';
import { ManagedProjectionLock } from '../external-integrations/subscribers/managed-projection-lock';
import { ManagedProjectionLockModule } from '../external-integrations/subscribers/managed-projection-lock.module';
import { HostController } from './host/host.controller';
import { HostUpdateController } from './host/host-update.controller';
import { HostHelperModule } from './host/host-helper.module';
import { ProviderBaselineService } from './host/provider-baseline.service';
import { HostProviderAuthController } from './host/host-provider-auth.controller';
import { HostProviderAuthService } from './host/host-provider-auth.service';
import { ProcessExecutorModule } from '../terminal/services/process-executor/process-executor.module';
import { HostService } from './host/host.service';
import { HostJsonBodyParser } from './host/host-json-body.parser';
import { ProjectWriteAdmissionModule } from './admission/project-write-admission.module';
import { SessionsModule } from '../sessions/sessions.module';
import { RemoteBindingsService } from './services/remote-bindings.service';
import { ProjectSessionsStopper } from './services/project-sessions-stopper.service';
import { RemoteRoutineScheduler } from './sync/remote-routine-scheduler.service';
import { RemoteLiveSyncService } from './sync/remote-live-sync.service';
import { FolderPairs } from './sync/folder-pair';
import { RemoteHostClient } from './operations/remote-host.client';
import { AttachOperation } from './operations/attach.operation';
import { DetachOperation } from './operations/detach.operation';
import { DisconnectAllOperation } from './operations/disconnect-all.operation';
import { ForceSyncOperation } from './operations/force-sync.operation';
import { ShareFolderOperation } from './operations/share-folder.operation';
import { DockerImportInventoryStore } from './operations/docker-import-inventory.store';
import { RemoteOperationRunner } from './operations/remote-operation.runner';
import { RemoteOperationsService } from './operations/remote-operations.service';
import { RemoteOperationsController } from './operations/remote-operations.controller';
import { ProjectTimeSettler } from './time/project-time-settler.service';
import { EpicTimeStoreModule } from '../epic-time/epic-time-store.module';
import { FileSyncModule } from '../file-sync/file-sync.module';
import { FileSyncHandoff } from './operations/file-sync-handoff';
import { UpdateLoginsOperation } from './operations/update-logins.operation';
import { ClaimOperation } from './operations/claim.operation';
import { UpdateHostOperation } from './operations/update-host.operation';
import { CreateVmOperation } from './operations/create-vm.operation';
import { ResetVmOperation } from './operations/reset-vm.operation';
import { DestroyVmOperation } from './operations/destroy-vm.operation';
import { VmOperationsService } from './operations/vm-operations.service';
import { VmOperationsController } from './operations/vm-operations.controller';
import { ProviderAuthModule } from '../provider-auth/provider-auth.module';
import { ProviderAdaptersModule } from '../providers/adapters/provider-adapters.module';
import { VmProvidersModule } from '../vm-providers/vm-providers.module';
import { HostInstallController } from './host-install/host-install.controller';
import { ProjectSizeService } from './host-install/project-size.service';
import { HostInstallService } from './host-install/host-install.service';
import { SshRunner } from './host-install/ssh-runner';
import { ConnectChoicesController } from './connect-choices.controller';
import { ConnectChoicesStore } from './connect-choices.store';
import { SharedFoldersController } from './shared-folders/shared-folders.controller';
import { SharedFoldersService } from './shared-folders/shared-folders.service';
import { SharedFoldersStore } from './shared-folders/shared-folders.store';
import { SharedFoldersLifecycle } from './shared-folders/shared-folders.lifecycle';
import { SHARED_FOLDER_ENTRIES } from './ports/shared-folder-entries.port';
import { InstallHostOperation } from './operations/install-host.operation';
import { SshKeyService } from './host-install/ssh-key.service';
import { HostSshKeysController } from './host/host-ssh-keys.controller';
import { HostSshKeysService } from './host/host-ssh-keys.service';
import { HostSharedVmController } from './host/host-shared-vm.controller';
import { HostSharedVmService } from './host/host-shared-vm.service';
import { HostSharedVmStore } from './host/host-shared-vm.store';
import { RemoteSharedVmService } from './services/remote-shared-vm.service';
import { RemoteSharedVmStore } from './services/remote-shared-vm.store';
import { HomeSharedVmNoticesService } from './services/home-shared-vm-notices.service';
import { HomeSharedVmNoticesController } from './controllers/home-shared-vm-notices.controller';
import { RemoteForcedDetachService } from './services/remote-forced-detach.service';
import { RemoteForcedDetachStore } from './services/remote-forced-detach.store';
import {
  GitShimRegistryService,
  GIT_SHIM_HOME,
  GIT_SHIM_REFRESH_MS,
} from './git-shim/git-shim-registry.service';
import { gitShimHome } from '../../common/git-shim-paths';
import { HomeGitWriteController } from './git-writes/home-git-write.controller';
import {
  HomeGitWriteService,
  HOME_GIT_WRITE_TIMINGS,
  DEFAULT_HOME_GIT_WRITE_TIMINGS,
} from './git-writes/home-git-write.service';
import { HomeGitWriteStore } from './git-writes/home-git-write.store';
import { HomeGitRecoveryService } from './git-writes/home-git-recovery.service';
import { HomeGitTransitions } from './git-writes/home-git-transitions';
import {
  HomeGitHandoverService,
  HOME_GIT_HANDOVER_TIMINGS,
  DEFAULT_HOME_GIT_HANDOVER_TIMINGS,
} from './git-writes/home-git-handover.service';

@Module({
  imports: [
    // Install root admission before the proxy plugin inherits Fastify hooks.
    HostApiKeyModule,
    RemoteApiKeyModule,
    ProvidersModule,
    ProviderCliStateModule,
    SkillsModule,
    SettingsModule,
    OperatorPublicLinkModule,
    StorageModule,
    ProjectChangesModule,
    SessionUsageModule,
    RealtimeBroadcastModule,
    EventsModule,
    ProjectWriteAdmissionModule,
    HostHelperModule,
    HostOperatorPublicSettingsModule,
    E2eeModule,
    CloudModule,
    TunnelKeypairModule,
    SessionsModule,
    EpicTimeStoreModule,
    FileSyncModule,
    WorktreesModule,
    GitModule,
    ProcessExecutorModule,
    ProviderAuthModule,
    ProviderAdaptersModule,
    VmProvidersModule,
    VaultVmCacheModule,
    IntegrationVmCacheModule,
    VaultModule,
    ManagedProjectionLockModule,
  ],
  controllers: [
    HomeGitWriteController,
    ConnectChoicesController,
    SharedFoldersController,
    ProjectFileSyncController,
    FileSyncStatusController,
    RemoteApiKeyController,
    HostProviderCliSettingsController,
    HostProviderUsageSettingsController,
    HostProviderSettingsController,
    HostSkillSettingsController,
    HostVaultController,
    HostIntegrationsController,
    HostPhonesController,
    RemotesController,
    RemoteProbeController,
    RemoteOperationsController,
    VmOperationsController,
    HostController,
    HostTranscriptsController,
    HostDockerController,
    DockerPlanController,
    HostUpdateController,
    HostProviderAuthController,
    HostInstallController,
    HostSshKeysController,
    HostSharedVmController,
    HomeSharedVmNoticesController,
  ],
  providers: [
    GitShimRegistryService,
    { provide: GIT_SHIM_HOME, useFactory: () => gitShimHome() },
    // Tests never touch the developer's own shim files unless they provide a home.
    {
      provide: GIT_SHIM_REFRESH_MS,
      useFactory: () => (process.env.NODE_ENV === 'test' ? 0 : 2_000),
    },
    HomeGitWriteService,
    HomeGitWriteStore,
    HomeGitRecoveryService,
    { provide: HomeGitTransitions, useClass: HomeGitHandoverService },
    { provide: HOME_GIT_HANDOVER_TIMINGS, useValue: DEFAULT_HOME_GIT_HANDOVER_TIMINGS },
    { provide: HOME_GIT_WRITE_TIMINGS, useValue: DEFAULT_HOME_GIT_WRITE_TIMINGS },
    RemoteWorktreeGuard,
    TeamsStore,
    TrackHandoff,
    ConnectChoicesStore,
    SharedFoldersStore,
    SharedFoldersService,
    SharedFoldersLifecycle,
    { provide: SHARED_FOLDER_ENTRIES, useExisting: SharedFoldersStore },
    RemoteApiKeyManagementService,
    HostProviderCliSettingsService,
    RemoteProviderCliSettingsService,
    HostProviderUsageSettingsService,
    RemoteProviderUsageSettingsService,
    RemoteOperatorPublicSettingsService,
    RemotePhoneListService,
    HostProviderSettingsService,
    RemoteProviderSettingsService,
    RemoteVaultPushService,
    RemoteIntegrationPushService,
    RemoteLinkWriterService,
    HostSkillSettingsService,
    RemotesService,
    RemoteProbeService,
    RemoteHealthService,
    RemoteSkillSettingsService,
    RemoteProxyService,
    HostService,
    HostSharedVmService,
    HostSharedVmStore,
    RemoteSharedVmService,
    RemoteSharedVmStore,
    HomeSharedVmNoticesService,
    RemoteForcedDetachService,
    RemoteForcedDetachStore,
    ProviderBaselineService,
    HostProviderAuthService,
    HostJsonBodyParser,
    HostTranscriptBodyParser,
    HostDockerBodyParser,
    HostDockerService,
    HostDockerVolumeAssociationsStore,
    HostDockerRecoveryService,
    { provide: DockerArchiveJournal, useFactory: () => new DockerArchiveJournal() },
    TranscriptPathValidator,
    TranscriptFilesService,
    TranscriptHandoff,
    RemoteBindingsService,
    ProjectSessionsStopper,
    RemoteRoutineScheduler,
    RemoteLiveSyncService,
    RemoteFileSyncService,
    FolderPairs,
    FileSyncStatusService,
    GitOwnerStore,
    FileSyncSuggestionsService,
    ManagedExclusionsCheckService,
    ManagedExclusionsRemovalStore,
    FileSyncFailuresService,
    FileSyncPatternPreviewService,
    RemoteHostClient,
    FileSyncHandoff,
    DockerImportInventoryStore,
    DockerPlanSourceService,
    DockerPlanService,
    { provide: DockerHandoffStore, useFactory: () => new DockerHandoffStore() },
    DockerHandoff,
    DockerCopyBack,
    DockerCopyBackExclusions,
    AttachOperation,
    DetachOperation,
    DisconnectAllOperation,
    ForceSyncOperation,
    ShareFolderOperation,
    ClaimOperation,
    UpdateLoginsOperation,
    UpdateHostOperation,
    CreateVmOperation,
    ResetVmOperation,
    DestroyVmOperation,
    RemoteOperationRunner,
    RemoteOperationsService,
    VmOperationsService,
    ProjectTimeSettler,
    ProjectSizeService,
    HostInstallService,
    SshKeyService,
    HostSshKeysService,
    SshRunner,
    InstallHostOperation,
    { provide: REMOTE_HEALTH_PORT, useExisting: RemoteHealthService },
    { provide: REMOTE_MIRROR_SYNC_PORT, useExisting: RemoteLiveSyncService },
    { provide: REMOTE_VAULT_DELIVERY_PORT, useExisting: RemoteVaultPushService },
    {
      provide: ProjectReplicaBuilder,
      useFactory: (storage: ConstructorParameters<typeof ProjectReplicaBuilder>[0]) =>
        new ProjectReplicaBuilder(storage),
      inject: [STORAGE_SERVICE],
    },
    {
      provide: ProjectReplicaApplier,
      useFactory: (
        storage: ConstructorParameters<typeof ProjectReplicaApplier>[0],
        events: EventsService,
        projectionLock: ManagedProjectionLock,
      ) => new ProjectReplicaApplier(storage, events, projectionLock),
      inject: [STORAGE_SERVICE, EventsService, ManagedProjectionLock],
    },
  ],
  exports: [
    HomeGitRecoveryService,
    DockerArchiveJournal,
    DockerPlanService,
    REMOTE_HEALTH_PORT,
    REMOTE_MIRROR_SYNC_PORT,
    REMOTE_VAULT_DELIVERY_PORT,
    RemoteHostClient,
    RemoteLinkWriterService,
    ProjectReplicaBuilder,
    ProjectReplicaApplier,
  ],
})
export class RemotesModule {}
