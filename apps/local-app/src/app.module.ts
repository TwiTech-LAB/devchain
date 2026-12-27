import { Module, NestModule, MiddlewareConsumer } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { CoreCommonModule } from './modules/core/core-common.module';
import { CoreNormalHealthModule } from './modules/core/core-normal-health.module';
import { CoreNormalModule } from './modules/core/core-normal.module';
import { StorageModule } from './modules/storage/storage.module';
import { TerminalModule } from './modules/terminal/terminal.module';
import { SessionsModule } from './modules/sessions/sessions.module';
import { SessionsReadModule } from './modules/sessions/sessions-read.module';
import { SessionsDeliveryModule } from './modules/sessions/sessions-delivery.module';
import { McpFullModule } from './modules/mcp/mcp-full.module';
import { OperatorMcpModule } from './modules/operator-mcp/operator-mcp.module';
import { UiModule } from './modules/ui/ui.module';
import { SettingsModule } from './modules/settings/settings.module';
import { SkillsModule } from './modules/skills/skills.module';
import { ProjectsModule } from './modules/projects/projects.module';
import { WorkspacesModule } from './modules/workspaces/workspaces.module';
import { RemotesModule } from './modules/remotes/remotes.module';
import { ProviderAuthModule } from './modules/provider-auth/provider-auth.module';
import { PromptsModule } from './modules/prompts/prompts.module';
import { ProfilesModule } from './modules/profiles/profiles.module';
import { ProvidersModule } from './modules/providers/providers.module';
import { AgentsModule } from './modules/agents/agents.module';
import { StatusesModule } from './modules/statuses/statuses.module';
import { EpicsModule } from './modules/epics/epics.module';
import { ScheduledEpicsModule } from './modules/scheduled-epics/scheduled-epics.module';
import { RecordsModule } from './modules/records/records.module';
import { FsModule } from './modules/fs/fs.module';
import { WatchersModule } from './modules/watchers/watchers.module';
import { SubscribersModule } from './modules/subscribers/subscribers.module';
import { RegistryModule } from './modules/registry/registry.module';
import { GuestsModule } from './modules/guests/guests.module';
import { HooksModule } from './modules/hooks/hooks.module';
import { SessionReaderModule } from './modules/session-reader/session-reader.module';
import { TeamsModule } from './modules/teams/teams.module';
import { DataSeederModule } from './modules/seeders/seeders.module';
import { CloudModule } from './modules/cloud/cloud.module';
import { CloudTunnelModule } from './modules/cloud-tunnel/cloud-tunnel.module';
import { E2eeModule } from './modules/e2ee/e2ee.module';
import { AgentMessageDeliveryModule } from './modules/agent-message-delivery/agent-message-delivery.module';
import { MetricsModule } from './modules/metrics/metrics.module';
import { RequestIdMiddleware } from './common/middleware/request-id.middleware';
import { EventsCoreModule } from './modules/events/events-core.module';
import { AllExceptionsFilter } from './common/filters/http-exception.filter';
import { AllWsExceptionsFilter } from './common/filters/ws-exception.filter';
import { ExternalIntegrationsModule } from './modules/external-integrations/external-integrations.module';
import { EpicTimeModule } from './modules/epic-time/epic-time.module';
import { AnalyticsModule } from './modules/analytics/analytics.module';
import { WorktreesModule } from './modules/worktrees/worktrees.module';
import { TracksModule } from './modules/tracks/tracks.module';
import { ProviderUsageModule } from './modules/provider-usage/provider-usage.module';
import { VaultModule } from './modules/vault/vault.module';
import { GithubStarModule } from './modules/github-star/github-star.module';
import { CodeReadingModule } from './modules/code-reading/code-reading.module';

@Module({
  imports: [
    EventsCoreModule,
    CoreNormalHealthModule,
    CoreCommonModule,
    CoreNormalModule,
    MetricsModule,
    StorageModule,
    TerminalModule,
    SessionsModule,
    SessionsReadModule,
    SessionsDeliveryModule,
    McpFullModule,
    OperatorMcpModule,
    UiModule,
    SettingsModule,
    SkillsModule,
    ProjectsModule,
    WorkspacesModule,
    RemotesModule,
    ProviderAuthModule,
    VaultModule,
    PromptsModule,
    ProfilesModule,
    ProvidersModule,
    AgentsModule,
    StatusesModule,
    EpicsModule,
    ScheduledEpicsModule,
    RecordsModule,
    FsModule,
    CodeReadingModule,
    WatchersModule,
    DataSeederModule,
    SubscribersModule,
    RegistryModule,
    GuestsModule,
    HooksModule,
    SessionReaderModule,
    TeamsModule,
    CloudModule,
    CloudTunnelModule,
    E2eeModule,
    AgentMessageDeliveryModule,
    ExternalIntegrationsModule,
    EpicTimeModule,
    AnalyticsModule,
    WorktreesModule,
    TracksModule,
    ProviderUsageModule,
    GithubStarModule,
  ],
  controllers: [],
  providers: [
    // Order matters: WS filter first (re-throws for non-WS), HTTP filter second.
    { provide: APP_FILTER, useClass: AllWsExceptionsFilter },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(RequestIdMiddleware).forRoutes('*');
  }
}
