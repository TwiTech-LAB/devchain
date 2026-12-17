import { Module } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { CloudModule } from '../cloud/cloud.module';
import { CloudEgressBridgeService } from '../cloud/services/cloud-egress-bridge.service';
import { StorageModule } from '../storage/storage.module';
import { SessionsReadModule } from '../sessions/sessions-read.module';
import { SessionsLifecycleModule } from '../sessions/sessions-lifecycle.module';
import { SessionReaderModule } from '../session-reader/session-reader.module';
import { UserAgentMessagingModule } from '../agents/user-agent-messaging.module';
import { SessionsMessageLogReadModule } from '../sessions/sessions-message-log-read.module';
import { TracksModule } from '../tracks/tracks.module';
import { TeamsModule } from '../teams/teams.module';
import { EpicsModule } from '../epics/epics.module';
import { HooksModule } from '../hooks/hooks.module';
import { TerminalViewportModule } from '../terminal/terminal-viewport.module';
import { TerminalKeyInputModule } from '../terminal/terminal-key-input.module';
import { E2eeModule } from '../e2ee/e2ee.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { HostHelperModule } from '../remotes/host/host-helper.module';
import { HostOperatorPublicSettingsModule } from '../remotes/host/host-operator-public-settings.module';
import { RealtimeBroadcastModule } from '../realtime/realtime-broadcast.module';
import { ProviderUsageModule } from '../provider-usage/provider-usage.module';
import { TunnelKeypairModule } from './tunnel-keypair.module';
import {
  TunnelHandlerService,
  E2EE_REQUIRE_SIGNED_ENROLLMENT_POLICY,
} from './services/tunnel-handler.service';
import { TunnelRpcCryptoService, E2EE_REQUIRED_POLICY } from './services/tunnel-rpc-crypto.service';
import { TunnelPushCryptoService } from './services/tunnel-push-crypto.service';
import { TunnelViewportCryptoService } from './services/tunnel-viewport-crypto.service';
import { TunnelClientService } from './services/tunnel-client.service';
import { TunnelEventForwarderService } from './services/tunnel-event-forwarder.service';
import { AskUserQuestionPushGateService } from './services/ask-user-question-push-gate.service';
import { OperatorHelperPushService } from './services/operator-helper-push.service';
import { MobileVaultRpcService } from './services/mobile-vault-rpc.service';
import { VaultRequestPushGateService } from './services/vault-request-push-gate.service';
import { VaultUseOptInRegistry } from './services/vault-use-opt-in';
import { VaultRequestsModule } from '../vault-requests/vault-requests.module';
import { VaultVmCacheModule } from '../vault/vault-vm-cache.module';
import { QuestionsModule } from '../questions/questions.module';
import { MobileChatRpcService } from './services/mobile-chat-rpc.service';
import { MobileTrackRpcService } from './services/mobile-track-rpc.service';
import { MobileBoardRpcService } from './services/mobile-board-rpc.service';
import { LifecycleOperationTracker } from './services/lifecycle-operation-tracker';
import { ViewportStreamerService } from './services/viewport-streamer.service';
import { ViewportFrameSink } from './services/viewport-frame-sink';
import { MobileRpcWorkspaceAccessService } from './services/mobile-rpc-workspace-access.service';
import { OperatorMcpModule } from '../operator-mcp/operator-mcp.module';
import { OperatorPublicLinkModule } from '../operator-mcp/operator-public-link.module';
import { TunnelProgressReadService } from './services/tunnel-progress-read.service';
import { TunnelOperatorService } from './services/tunnel-operator.service';

@Module({
  // Mobile chat composes domain services through the *narrowest* facade modules
  // only — never HTTP controllers and never ChatModule (thread-free by design).
  //   - SessionsReadModule        → ActiveSessionLookup (presence + ownership)
  //   - SessionReaderModule       → SessionReaderService (transcripts)
  //   - SessionsLifecycleModule   → SessionLifecycleFacade (launch/restart/restore/terminate)
  //   - UserAgentMessagingModule  → UserAgentMessagingService (thread-free send)
  imports: [
    CloudModule,
    TunnelKeypairModule,
    OperatorMcpModule,
    OperatorPublicLinkModule,
    RealtimeBroadcastModule,
    StorageModule,
    SessionsReadModule,
    SessionsLifecycleModule,
    SessionReaderModule,
    UserAgentMessagingModule,
    // NARROW message-log read facade (SessionsMessageLogReadFacade only) for
    // chat.getPendingMessages. Imported instead of SessionsModule wholesale so
    // CloudTunnel never depends on SessionsMessagePoolService directly.
    SessionsMessageLogReadModule,
    TeamsModule,
    TracksModule,
    // Board mutations + comments route through EpicsService (events/invariants).
    // EpicsModule exports EpicsService and pulls Teams + AMD transitively (an SCC
    // CloudTunnel already participates in) — no NEW cycle (madge:check clean).
    EpicsModule,
    // PendingAskUserQuestionService (the in-memory store HooksService writes to on
    // a PreToolUse(AskUserQuestion) hook) is consumed by chat.listPendingAskQuestions.
    // Imported (not re-provided) so mobile reads the SAME
    // singleton the hooks write — re-providing would create a divergent instance.
    // HooksModule only adds StorageModule + EventsCoreModule edges (no new cycle).
    HooksModule,
    QuestionsModule,
    // Agent Vault requests: the store (workspace scope of a requestId) and the shared
    // fulfill service behind vault.* RPCs.
    VaultRequestsModule,
    VaultVmCacheModule,
    // NARROW viewport facade (TerminalViewportFacade only) for the live tmux viewport
    // streamer. Imported instead of TerminalModule wholesale to bound the dependency surface.
    TerminalViewportModule,
    // NARROW key-input facade (TerminalKeyInputFacade only) for discrete mobile key presses
    // (terminal.sendKey). Same leaf-consumer rationale as TerminalViewportModule above;
    // TerminalIOService is never injected into CloudTunnel — the facade owns the tmux send.
    TerminalKeyInputModule,
    // E2EE keypair (public-key export only) so the attest handshake can advertise this
    // PC's capability + X25519 public key for relayed delivery (Task:5). E2eeModule is a
    // DbModule-only leaf — no import cycle.
    E2eeModule,
    WorkspacesModule,
    HostHelperModule,
    HostOperatorPublicSettingsModule,
    // chat.getProviderUsage reads the same ProviderUsageService singleton the web API uses.
    ProviderUsageModule,
  ],
  providers: [
    TunnelHandlerService,
    // RPC transport encryption seam (Phase 2): seals params/result around the handler,
    // decrypt-then-auth. Consumes E2eeKeypairService + E2eeDeviceStoreService (E2eeModule).
    TunnelRpcCryptoService,
    // Push transport encryption seam (Phase 3, Task:1): seals the push `payload` for the
    // paired mobile and decides the content-bearing guard mode. Consumes E2eeKeypairService +
    // E2eeDeviceStoreService (E2eeModule) — same key model as the RPC seam.
    TunnelPushCryptoService,
    // Viewport transport encryption seam (Phase 4, Task:1): seals the full tmux screen so the
    // bridge relays/buffers it opaque. Same key model + E2eeModule deps as the push seam.
    TunnelViewportCryptoService,
    { provide: E2EE_REQUIRED_POLICY, useFactory: () => process.env.E2EE_REQUIRED !== 'false' },
    {
      provide: E2EE_REQUIRE_SIGNED_ENROLLMENT_POLICY,
      useFactory: () => process.env.E2EE_REQUIRE_SIGNED_ENROLLMENT === 'true',
    },
    TunnelClientService,
    TunnelOperatorService,
    TunnelProgressReadService,
    TunnelEventForwarderService,
    AskUserQuestionPushGateService,
    OperatorHelperPushService,
    VaultRequestPushGateService,
    VaultUseOptInRegistry,
    MobileVaultRpcService,
    MobileChatRpcService,
    MobileBoardRpcService,
    MobileTrackRpcService,
    LifecycleOperationTracker,
    ViewportStreamerService,
    MobileRpcWorkspaceAccessService,
    // Dependency-inversion binding: the viewport streamer pushes frames through the
    // ViewportFrameSink abstraction. The factory depends ONLY on ModuleRef and resolves the
    // concrete TunnelClientService LAZILY (at first send / onPushReady), so there is no
    // construction-time DI cycle (TunnelClient → TunnelHandler → ViewportStreamer →
    // ViewportFrameSink → ModuleRef) and the import graph stays acyclic.
    {
      provide: ViewportFrameSink,
      useFactory: (moduleRef: ModuleRef): ViewportFrameSink => ({
        sendViewport: (frame) =>
          moduleRef.get(TunnelClientService, { strict: false }).sendViewport(frame),
        onPushReady: (listener) =>
          moduleRef.get(TunnelClientService, { strict: false }).onPushReady(listener),
        getInstanceId: () => moduleRef.get(TunnelClientService, { strict: false }).getInstanceId(),
      }),
      inject: [ModuleRef],
    },
  ],
})
export class CloudTunnelModule {
  constructor(egressBridge: CloudEgressBridgeService, tunnelClient: TunnelClientService) {
    egressBridge.setInstanceIdReader(() => tunnelClient.getInstanceId());
  }
}
