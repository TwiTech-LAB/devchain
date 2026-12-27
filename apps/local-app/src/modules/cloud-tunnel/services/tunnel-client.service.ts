import { OnCatalogEvent } from '../../events/catalog/on-catalog-event';
import {
  Injectable,
  OnApplicationBootstrap,
  OnModuleDestroy,
  OnModuleInit,
  Inject,
  Optional,
} from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import WebSocket from 'ws';
import { hostname } from 'os';
import {
  TUNNEL_PROTOCOL_VERSION_PUSH,
  TUNNEL_CONTROL_FRAME_TYPE,
  TUNNEL_CONTROL_FRAME_VERSION,
  TUNNEL_OPERATOR_FRAME_TYPE,
  TUNNEL_OPERATOR_PROGRESS_FRAME_TYPE,
  TUNNEL_PROGRESS_READ,
  OPERATOR_PERMISSION_CAPABILITY,
  OPERATOR_ROUTINE_ANSWERS_CAPABILITY,
  isOperatorPermissionCapability,
  isOperatorRoutineAnswersCapability,
  operatorPermissionProof,
  TUNNEL_OPERATOR_SCOPED_REQUEST,
  TUNNEL_OPERATOR_SCOPED_ANSWER,
  OperatorScopedRequestSchema,
  type OperatorScopedAnswer,
  type OperatorScopedRequest,
  type OperatorPermissionPolicy,
  TUNNEL_PROGRESS_ANSWER,
  ProgressReadSchema,
  type ProgressAnswer,
  OPERATOR_PROGRESS_CAPABILITY,
  OperatorProgressReceiptSchema,
  type OperatorProgressPolicy,
  type AcceptedOperatorProgress,
  isOperatorProgressCapability,
  isRepeatSafeOperatorMessage,
  isTunnelOperatorProgressRequestFrame,
  TUNNEL_OPERATOR_SEALED_FRAME_TYPE,
  TUNNEL_OPERATOR_SEALED_FRAME_VERSION,
  OPERATOR_LINK_PATH_PREFIX,
  isOperatorLinkInstanceId,
  operatorHomeReference,
  isOperatorLinkReady,
  isTunnelOperatorLinkResultFrame,
  isTunnelOperatorLinkStoppedFrame,
  isTunnelOperatorLinkStatusResultFrame,
  isTunnelOperatorRequestFrame,
  isTunnelOperatorSealedRequestFrame,
  isTunnelLivenessResultFrame,
  isTunnelWorkspaceModeResultFrame,
  buildE2eeCapability,
  buildWorkspaceSupportCapability,
  type TunnelPushEnvelope,
  type TunnelLivenessQueryFrame,
  type TunnelViewportFrame,
  type E2eeCapability,
  type OperatorLinkAttest,
  type TunnelOperatorAnswerFrame,
  type TunnelOperatorSealedAnswerFrame,
  type TunnelOperatorLinkResultFrame,
  type TunnelOperatorLinkSetFrame,
  type TunnelOperatorLinkStatusQueryFrame,
  type TunnelOperatorLinkStatusResultFrame,
  type TunnelWorkspaceModeCommandFrame,
  type TunnelWorkspaceModeOperation,
} from '@devchain/shared';
import { CloudSessionManagerService } from '../../cloud/services/cloud-session-manager.service';
import { RefreshGateService } from '../../cloud/services/refresh-gate.service';
import { InstanceLabelService } from '../../cloud/services/instance-label.service';
import { E2eeKeypairService } from '../../e2ee/services/e2ee-keypair.service';
import { HostHelperService } from '../../remotes/host/host-helper.service';
import { HostOperatorPublicSettingsService } from '../../remotes/host/host-operator-public-settings.service';
import { OperatorMcpAccessService } from '../../operator-mcp/operator-mcp-access.service';
import {
  OperatorMcpTunnelStatus,
  type AcceptedVmProgress,
  type OperatorMcpLinkConnectionStatus,
  type OperatorMcpPublicLinkStatus,
  type OperatorMcpRelayStatus,
} from '../../operator-mcp/operator-mcp-tunnel-status';
import {
  OPERATOR_LINK_ACCEPTED_EVENT,
  OPERATOR_LINK_RECONCILE_EVENT,
  OperatorPublicLinkService,
} from '../../operator-mcp/operator-public-link.service';
import {
  OPERATOR_MCP_PUBLIC_ACCESS_CHANGED_EVENT,
  type OperatorMcpSettings,
  type OperatorPermissionIdentity,
  type OperatorPermissionHead,
} from '../../settings/local/delegates/operator-mcp-settings.delegate';
import { HOST_OPERATOR_PUBLIC_SETTINGS_CHANGED_EVENT } from '../../settings/local/delegates/operator-public-settings.delegate';
import { codeReadingFromWire } from '../../settings/operator-public-settings';
import {
  OPERATOR_DIRECTORY_CHANGED_EVENT,
  REMOTE_REGISTRATIONS_CHANGED_EVENT,
} from '../../storage/remote-registration-events';
import { TunnelKeypairService } from './tunnel-keypair.service';
import { ConfirmedAccess, vmKey, type AccessSettings } from './confirmed-access';
import { RelayExchange } from './relay-exchange';
import { TunnelHandlerService } from './tunnel-handler.service';
import { TunnelProgressReadService } from './tunnel-progress-read.service';
import { operatorLinkNotFound, TunnelOperatorService } from './tunnel-operator.service';
import { TunnelRpcCryptoService, E2EE_REQUIRED_POLICY } from './tunnel-rpc-crypto.service';
import { ViewportFrameSink } from './viewport-frame-sink';
import { createLogger } from '../../../common/logging/logger';
import { WorkspaceModeCoordinatorService } from '../../workspaces/services/workspace-mode-coordinator.service';
import { WORKSPACE_MODE_CHANGED_EVENT } from '../../workspaces/services/workspace-mode-control';

const logger = createLogger('TunnelClient');

const BASE_RECONNECT_DELAY = 1000;
const MAX_RECONNECT_DELAY = 60_000;
const HEARTBEAT_INTERVAL_MS = 30_000;
const HEARTBEAT_PONG_TIMEOUT_MS = 10_000;
const READY_TIMEOUT_MS = 30_000;
const RECONCILE_CLOSE_CODE = 1012;
const WORKSPACE_MODE_RECONCILE_CLOSE_REASON = 'workspace_mode_reconcile_failed';
// How long to wait for the bridge's liveness reply before failing the query. Kept
// short: the AUQ gate treats an unanswered query as "not live" and delivers native.
const CONTROL_QUERY_TIMEOUT_MS = 5_000;
// The bridge asks for a proof of Identity first (15 s), so a link result can need longer.
const OPERATOR_LINK_TIMEOUT_MS = 20_000;
/** In an outage of Identity, the bridge ends a tunnel this long after its last relay token. */
const RELAY_OUTAGE_LIMIT_MS = 2 * 60 * 60 * 1000;

/** Result of an SSE-liveness control query against the bridge. */
export interface SseLivenessResult {
  live: boolean;
  lastSeenAt: number | null;
}

/** The result of a `code` operation, or a next part of it. An app cannot send a batch. */
function readsCodeOperation({ params }: OperatorScopedRequest['body']): boolean {
  const args = params?.arguments;
  return (
    !!args &&
    typeof args === 'object' &&
    'operation' in args &&
    typeof args.operation === 'string' &&
    args.operation.startsWith('code.')
  );
}

@Injectable()
export class TunnelClientService
  implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy, ViewportFrameSink
{
  private ws: WebSocket | null = null;
  private reconnectDelay = BASE_RECONNECT_DELAY;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatPongTimer: ReturnType<typeof setTimeout> | null = null;
  private awaitingHeartbeatPong = false;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingChallenge: { nonce: string; ts: string } | null = null;
  private destroyed = false;
  private connecting = false;
  private readonly relay: RelayExchange;
  /** The bridge sent a challenge that asks for a relay token on this socket. */
  private relayChallenged = false;
  private serverTooOld = false;
  /** The relay token that this PC sent last, until the bridge says yes to it. */
  private sentProof?: { nonce: string; endsAt: number };
  /** The end of the last relay token that the bridge accepted on this socket. */
  private provenUntil?: number;
  /** An update that the bridge did not accept for lack of a proof. The tunnel stays open. */
  private operatorLinkHeld = false;
  // True only between receiving `ready` and the socket being torn down. Gates push
  // sends so a frame is never written before the handshake completes or after close.
  private tunnelReady = false;
  // Bridge-assigned instance id (from the `ready` frame). Used to stamp AUQ egress
  // payloads; the bridge derives liveness from the tunnel itself, so queries omit it.
  private instanceId: string | null = null;
  // In-flight control-frame queries (reverse-direction request/response), keyed by a
  // local correlation id. DELIBERATELY separate from anything RPC: the local-app only
  // RESPONDS to RPC, so there is no RPC inflight map here for this to collide with.
  private readonly pendingControl = new Map<
    string,
    { resolve: (r: SseLivenessResult) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly pendingWorkspaceModeControl = new Map<
    string,
    {
      operation: TunnelWorkspaceModeOperation;
      resolve: () => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  // Events only mark the authoritative snapshot stale. One in-flight flush rereads
  // the coordinator until clean; reconnect attestation is the recovery path after failure.
  private workspaceModeDirty = false;
  private workspaceModeFlushPromise: Promise<void> | null = null;
  private operatorLinkSupported = false;
  private socketAccountId?: string;
  private operatorRoutineAnswers: 'off' | 'offered' | 'enabled' = 'off';
  private operatorPermissions: 'off' | 'offered' | 'enabled' = 'off';
  private acceptedPermission?: OperatorPermissionPolicy;
  /** What the bridge accepted on this socket. Access goes on with it while a change waits. */
  private confirmedAccess?: ConfirmedAccess;
  /**
   * What the bridge accepted last and each update after it, because an answer can get lost. It
   * stays after the end of the connection. It opens no call. It only shows which versions must
   * not come back.
   */
  private readonly knownAccess = new Map<string, ConfirmedAccess>();
  /** By ID: updates that a newer one replaced. The bridge may have accepted them before that. */
  private readonly replacedAccess = new Map<string, ConfirmedAccess>();
  private preparingPermissions = false;
  private operatorProgress: 'off' | 'offered' | 'enabled' = 'off';
  private bridgeSupportsVmFallback = false;
  private lastAnnouncedOperatorLink: {
    publicEnabled: boolean;
    revision: string | null;
    progressRevision?: string;
    permissionRevision?: string;
    resume?: string;
    vms: string;
    access?: ConfirmedAccess;
  } | null = null;
  private acceptedProgress?: AcceptedOperatorProgress;
  private acceptedOperatorLinkVersion: string | null = null;
  private pendingOperatorLink: {
    id: string;
    publicEnabled: boolean;
    isHost: boolean;
    policy?: OperatorProgressPolicy;
    access?: ConfirmedAccess;
    permissionsOnly: boolean;
    helperKids: string[];
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  /** The newest update, if its answer did not come in time. The bridge can still accept it. */
  private lateOperatorLink: typeof this.pendingOperatorLink = null;
  private pendingOperatorLinkStatus: {
    id: string;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private operatorVmEligibility: ReadonlyMap<string, boolean> | undefined;
  private controlSeq = 0;
  // Listeners notified each time the tunnel (re)reaches `ready`. The viewport streamer
  // uses this to re-anchor with a fresh full-screen after a reconnect (the latest-only
  // bridge buffer must be re-primed). Pure observers — they never write to this map.
  private readonly readyListeners = new Set<() => void>();

  constructor(
    private readonly cloudSession: CloudSessionManagerService,
    private readonly refreshGate: RefreshGateService,
    private readonly keypair: TunnelKeypairService,
    private readonly handler: TunnelHandlerService,
    private readonly e2eeKeypair: E2eeKeypairService,
    private readonly rpcCrypto: TunnelRpcCryptoService,
    private readonly workspaceMode: WorkspaceModeCoordinatorService,
    private readonly instanceLabel: InstanceLabelService,
    // Claimed-host state: the only source for the attest `role` field. Absent
    // role means an old Local App, home, or a manual remote — never inferred
    // from the label.
    private readonly hostHelper: HostHelperService,
    private readonly operator: TunnelOperatorService,
    private readonly operatorStatus: OperatorMcpTunnelStatus,
    private readonly operatorPublicLink: OperatorPublicLinkService,
    private readonly eventEmitter: EventEmitter2,
    private readonly hostOperatorSettings: HostOperatorPublicSettingsService,
    private readonly operatorAccess: OperatorMcpAccessService,
    private readonly progressReads: TunnelProgressReadService,
    // PC-side E2EE-required policy (Phase 2, Task:2): advertised in the attest capability
    // descriptor so the mobile negotiates consistently, AND enforced by TunnelRpcCryptoService.
    @Optional() @Inject(E2EE_REQUIRED_POLICY) private readonly e2eeRequired: boolean = false,
  ) {
    this.relay = new RelayExchange(cloudSession, refreshGate);
  }

  onModuleInit() {
    this.operatorStatus.bind(
      (enabled, settings) => this.getOperatorLinkStatus(enabled, settings),
      (version) =>
        this.canPush() &&
        (!this.pendingOperatorLink || this.pendingOperatorLink.permissionsOnly) &&
        this.acceptedOperatorLinkVersion === version,
      () => this.getSealedHomeEndpoint(),
      () => this.getAcceptedProgress(),
      () => this.getAcceptedPermission(),
      () => this.permissionIdentity(),
    );
    // The bridge can have accepted these settings before this start.
    this.rememberAccess(this.accessOf(this.currentOperatorLink()));
    if (this.cloudSession.getStatus().connected) {
      this.connect();
    }
  }

  onApplicationBootstrap() {
    if (this.cloudSession.getStatus().connected) {
      this.connect();
    }
  }

  onModuleDestroy() {
    this.destroyed = true;
    this.disconnect();
  }

  @OnCatalogEvent('session.cloud_connected')
  handleCloudConnected() {
    this.connect();
  }

  @OnCatalogEvent('session.cloud_disconnected')
  handleCloudDisconnected() {
    this.disconnect();
  }

  @OnEvent(WORKSPACE_MODE_CHANGED_EVENT)
  handleWorkspaceModeChanged(): void {
    if (this.destroyed || !this.cloudSession.getStatus().connected) return;
    this.workspaceModeDirty = true;
    this.startWorkspaceModeFlush();
  }

  @OnEvent(OPERATOR_MCP_PUBLIC_ACCESS_CHANGED_EVENT)
  handleOperatorSettingsChanged(): void {
    this.flushOperatorLink();
  }

  @OnEvent(REMOTE_REGISTRATIONS_CHANGED_EVENT)
  @OnEvent(OPERATOR_DIRECTORY_CHANGED_EVENT)
  @OnEvent(HOST_OPERATOR_PUBLIC_SETTINGS_CHANGED_EVENT)
  handleOperatorPublicAccessChanged(): void {
    this.flushOperatorLink();
  }

  @OnEvent(OPERATOR_LINK_RECONCILE_EVENT)
  reconcileOperatorLink(): void {
    this.flushOperatorLink(true);
    this.queryOperatorVmEligibility();
  }

  private async connect(): Promise<void> {
    if (this.destroyed || this.ws || this.connecting) return;

    // Every new socket starts not-ready; push sends stay gated until its own `ready`.
    this.tunnelReady = false;

    if (!this.cloudSession.getAccessToken()) return;
    if (this.relay.loginEndsWithin()) {
      this.connecting = true;
      await this.relay.refreshLogin();
      this.connecting = false;
      if (this.destroyed || !this.cloudSession.getAccessToken()) return;
      if (this.relay.loginEndsWithin(0)) return this.scheduleReconnect();
    }
    this.relayChallenged = false;
    this.sentProof = undefined;
    this.provenUntil = undefined;

    const wsUrl = this.bridgeUrl().replace(/^http/, 'ws') + '/v1/tunnel';

    try {
      const socket = new WebSocket(wsUrl, {
        // The bridge never gets the account token.
        headers: { 'x-devchain-relay-auth': '1' },
      });
      this.ws = socket;
      this.socketAccountId = this.cloudSession.getStatus().userId;

      socket.on('message', (data) => {
        void this.handleMessage(socket, data).catch((err: unknown) => {
          logger.error({ err }, 'Failed to handle tunnel message');
        });
      });
      socket.on('close', (code, reason) => {
        if (this.ws !== socket) return;
        void this.handleClose(code, String(reason)).catch((err: unknown) => {
          logger.error({ err, code }, 'Failed to handle tunnel close');
        });
      });
      socket.on('error', (err) => {
        if (this.ws !== socket) return;
        logger.error({ err }, 'Tunnel WS error');
        this.handleSocketError();
      });
      this.startReadyTimeout(socket);
    } catch (err) {
      logger.error({ err }, 'Failed to create tunnel WS connection');
      this.scheduleReconnect();
    }
  }

  private async handleMessage(socket: WebSocket, data: WebSocket.RawData): Promise<void> {
    if (this.ws !== socket) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString());
    } catch {
      return;
    }

    if (typeof parsed !== 'object' || parsed === null) return;
    const msg = parsed as Record<string, unknown>;

    if (msg.type === 'challenge') {
      const nonce = msg.nonce as string;
      const ts = msg.ts as string;
      this.pendingChallenge = { nonce, ts };
      this.relayChallenged = msg.relayAuth !== undefined;
      if (!this.relayChallenged) {
        this.reportOldServer();
        return socket.close();
      }
      this.serverTooOld = false;
      const proof = await this.relay.exchange(nonce);
      if (this.ws !== socket) return;
      if (!proof) return socket.close();
      this.sentProof = { nonce, endsAt: proof.endsAt };
      await this.respondToChallenge(socket, nonce, ts, proof.token);
      return;
    }

    if (msg.type === 'relay_auth') {
      if (msg.kind === 'challenge' && typeof msg.nonce === 'string') {
        await this.relay.answer(msg.nonce, (nonce, proof) => {
          if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
          if (proof) this.sentProof = { nonce, endsAt: proof.endsAt };
          socket.send(JSON.stringify({ type: 'relay_auth', v: 1, nonce, token: proof?.token }));
        });
      }
      if (msg.kind === 'result' && msg.ok === true) {
        if (msg.nonce === this.sentProof?.nonce) this.provenUntil = this.sentProof?.endsAt;
        // Identity works again: send the newest state now. An update that already waits for
        // its answer does the same after it.
        if (this.operatorLinkHeld) {
          this.operatorLinkHeld = false;
          if (!this.pendingOperatorLink) this.lastAnnouncedOperatorLink = null;
          this.flushOperatorLink();
        }
      }
      return;
    }

    if (msg.type === 'ready') {
      this.stopReadyTimeout();
      this.reconnectDelay = BASE_RECONNECT_DELAY;
      this.provenUntil = this.sentProof?.endsAt;
      const instanceId = msg.instanceId as string;
      this.instanceId = instanceId;
      const operatorLink = isOperatorLinkReady(msg.operatorLink) ? msg.operatorLink : null;
      this.operatorLinkSupported = operatorLink?.sealed === true;
      this.operatorProgress =
        this.operatorProgress === 'offered' &&
        this.operatorLinkSupported &&
        isOperatorProgressCapability(msg.operatorProgress)
          ? 'enabled'
          : 'off';
      this.operatorPermissions =
        this.operatorPermissions === 'offered' &&
        this.operatorLinkSupported &&
        isOperatorPermissionCapability(msg.operatorPermissions)
          ? 'enabled'
          : 'off';
      this.operatorRoutineAnswers =
        this.operatorRoutineAnswers === 'offered' &&
        this.operatorPermissions === 'enabled' &&
        !this.hostHelper.isClaimedHost() &&
        isOperatorRoutineAnswersCapability(msg.operatorRoutineAnswers)
          ? 'enabled'
          : 'off';
      this.bridgeSupportsVmFallback = this.operatorLinkSupported && operatorLink?.fallback === true;
      const stoppedAt = this.hostHelper.isClaimedHost() ? undefined : operatorLink?.stoppedAt;
      if (stoppedAt) {
        await this.applyOperatorLinkStop(socket, stoppedAt);
      }
      if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
      await this.keypair.setInstanceId(instanceId);
      if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
      this.startHeartbeat();
      this.tunnelReady = true;
      logger.info({ instanceId }, 'Tunnel ready');
      this.notifyReadyListeners();
      this.startWorkspaceModeFlush();
      this.reconcileOperatorLink();
      return;
    }

    // Reverse-direction control reply (e.g. SSE liveness). Routed before the JSON-RPC
    // branch and never touched by RPC correlation.
    if (msg.type === TUNNEL_CONTROL_FRAME_TYPE && isTunnelLivenessResultFrame(msg)) {
      this.resolveControlQuery(msg.id, { live: msg.live, lastSeenAt: msg.lastSeenAt });
      return;
    }

    if (msg.type === TUNNEL_CONTROL_FRAME_TYPE && isTunnelWorkspaceModeResultFrame(msg)) {
      this.resolveWorkspaceModeControl(msg);
      return;
    }

    if (isTunnelOperatorLinkResultFrame(msg)) {
      await this.resolveOperatorLink(socket, msg);
      return;
    }

    if (isTunnelOperatorLinkStoppedFrame(msg)) {
      if (!this.hostHelper.isClaimedHost()) await this.applyOperatorLinkStop(socket, msg.stoppedAt);
      return;
    }

    if (isTunnelOperatorLinkStatusResultFrame(msg)) {
      this.resolveOperatorVmEligibility(msg.id, msg.members);
      return;
    }

    if (msg.type === TUNNEL_OPERATOR_SCOPED_ANSWER) return;
    if (msg.type === TUNNEL_OPERATOR_SCOPED_REQUEST) {
      const parsed = OperatorScopedRequestSchema.safeParse(msg);
      if (!parsed.success) return;
      const frame = parsed.data;
      if (this.operatorRoutineAnswers !== 'enabled') delete frame.context.routineAnswers;
      const signedIn = !frame.fallback && !!this.permissionIdentity();
      const access = signedIn ? this.confirmedAccess : undefined;
      const start = access && this.narrowAccess();
      const held = start && access.held(start);
      // Only a write can make a project itself, and its result contains this project.
      const older = [access?.policy, start?.announce.permissionPolicy];
      const known = new Set(older.flatMap((p) => p?.projects ?? []).map((p) => p.projectId));
      const isOwn = (id: string) => !isRepeatSafeOperatorMessage(frame.body) && !known.has(id);
      const readsCode = access?.readsCode;
      // No other answer has code, so the switch must not end other calls.
      const isCodeCall = readsCodeOperation(frame.body);
      const current = () => {
        const identity = this.permissionIdentity();
        if (
          this.ws !== socket ||
          !identity ||
          this.operatorPermissions !== 'enabled' ||
          identity.accountId !== frame.context.accountId
        )
          return;
        if (frame.fallback) {
          if (
            this.pendingOperatorLink ||
            !this.hostHelper.isClaimedHost() ||
            !this.bridgeSupportsVmFallback ||
            frame.fallback.proof.instanceId !== this.instanceId ||
            this.lastAnnouncedOperatorLink?.permissionRevision !== frame.fallback.proof.digest
          )
            return;
          const snapshot = this.hostOperatorSettings.getSnapshot();
          const policy = this.hostOperatorSettings.getPermission(snapshot);
          if (snapshot && policy)
            return {
              policy,
              confirmDestructive: snapshot.settings.confirmDestructive,
              codeReadingEnabled: codeReadingFromWire(snapshot.settings),
            };
          return;
        }
        // The bridge checks the accepted settings only. This PC took away what is not in the
        // newest ones, and the handler checks the live owner of each project.
        const live = this.narrowAccess();
        if (
          !access?.policy ||
          this.hostHelper.isClaimedHost() ||
          frame.context.homeInstanceId !== this.instanceId ||
          !access.allowsApp(frame.context, frame.clientIp) ||
          (isCodeCall && access.readsCode !== readsCode)
        )
          return;
        return {
          policy: access.policy,
          held: (this.confirmedAccess ?? access).held(live, held, isOwn),
          confirmDestructive: this.operatorAccess.shouldConfirmDestructive(),
          codeReadingEnabled: this.operatorAccess.isCodeReadingEnabled(),
        };
      };
      this.sendOperatorAnswer(socket, await this.operator.handleScoped(frame, current));
      return;
    }

    if (msg.type === TUNNEL_PROGRESS_ANSWER) return;
    if (msg.type === TUNNEL_PROGRESS_READ) {
      const parsed = ProgressReadSchema.safeParse(msg);
      if (!parsed.success) return;
      const read = parsed.data;
      const current = () =>
        this.ws === socket &&
        this.canPush() &&
        this.operatorProgress === 'enabled' &&
        (read.op === 'home-page'
          ? !this.hostHelper.isClaimedHost() &&
            this.instanceId === read.homeInstanceId &&
            // The reader has an own answer for an address that the newest settings refuse.
            (!!this.confirmedAccess?.allowsAddress(read.clientIp) ||
              this.operatorAccess.checkProgress(read.clientIp) !== 'admitted')
          : (!this.pendingOperatorLink || this.pendingOperatorLink.permissionsOnly) &&
            this.hostHelper.isClaimedHost() &&
            this.instanceId === read.instanceId &&
            this.lastAnnouncedOperatorLink?.progressRevision === read.digest);
      this.sendOperatorAnswer(socket, await this.progressReads.handle(read, current));
      return;
    }

    if (msg.type === TUNNEL_OPERATOR_PROGRESS_FRAME_TYPE) {
      if (isTunnelOperatorProgressRequestFrame(msg)) {
        // A legacy bridge must never run a complete MCP exchange at a peer.
        this.sendOperatorAnswer(socket, operatorLinkNotFound(msg.id));
      }
      return;
    }

    if (msg.type === TUNNEL_OPERATOR_SEALED_FRAME_TYPE) {
      if (isTunnelOperatorSealedRequestFrame(msg)) {
        const instanceId = this.getSealedInstanceId(msg.fallback !== undefined);
        const { helperKid, op } = msg.frame;
        const waits = () =>
          op === 'call' && !msg.fallback && !this.confirmedAccess?.allowsHelper(helperKid);
        this.sendOperatorAnswer(
          socket,
          instanceId
            ? await this.operator.handleSealed(msg, instanceId, waits, () => this.heldAccess())
            : {
                type: TUNNEL_OPERATOR_SEALED_FRAME_TYPE,
                v: TUNNEL_OPERATOR_SEALED_FRAME_VERSION,
                id: msg.id,
                status: 404,
                body: null,
              },
        );
      }
      return;
    }

    // Reserve the operator discriminator even for invalid frames so they cannot reach mobile RPC.
    if (msg.type === TUNNEL_OPERATOR_FRAME_TYPE) {
      if (isTunnelOperatorRequestFrame(msg)) {
        if (
          this.hostHelper.isClaimedHost() &&
          (!this.canPush() || !this.bridgeSupportsVmFallback || msg.fallback?.tokenChecked !== true)
        ) {
          this.sendOperatorAnswer(socket, operatorLinkNotFound(msg.id));
        } else {
          const confirmed = () => !!this.confirmedAccess?.allowsLink(msg.clientIp);
          const held = () => this.heldAccess();
          this.sendOperatorAnswer(socket, await this.operator.handle(msg, confirmed, held));
        }
      } else if ('fallback' in msg) {
        const { fallback: _fallback, ...envelope } = msg;
        if (isTunnelOperatorRequestFrame(envelope)) {
          this.sendOperatorAnswer(socket, operatorLinkNotFound(envelope.id));
        }
      }
      return;
    }

    if ('jsonrpc' in msg && msg.method) {
      // RPC transport seam (Phase 2): decrypt encrypted params BEFORE the handler runs its
      // scope/auth (decrypt-then-auth), then seal the handler's result/error on the way
      // back. `method` + `id` stay cleartext. Plaintext params pass straight through.
      const response = await this.rpcCrypto.handle(
        msg as unknown as Parameters<typeof this.handler.handle>[0],
        this.instanceId,
        // The crypto layer supplies a trusted `cryptoCtx` (verified sender kid) ONLY on the
        // sealed lane; thread it to the handler so sealed-only methods can act on it.
        (plain, cryptoCtx) =>
          this.handler.handle(
            plain as unknown as Parameters<typeof this.handler.handle>[0],
            cryptoCtx,
          ),
      );
      this.ws?.send(JSON.stringify(response));
    }
  }

  /**
   * Whether an unsolicited server→client push frame can be written right now: the
   * handshake has completed (`ready` received) and the socket is open. Used by the
   * tunnel event forwarder to skip projection work when nothing can be sent — the
   * mobile SSE per-topic catch-up is the source of truth, so dropping while
   * disconnected is safe.
   */
  canPush(): boolean {
    return this.tunnelReady && this.ws?.readyState === WebSocket.OPEN;
  }

  /**
   * Send a discriminated `{type:'push', v:2, …}` frame up the tunnel, alongside the
   * JSON-RPC responses this client already sends. Best-effort: returns `false`
   * (never throws) when the tunnel isn't push-ready. `eventId` is bridge-assigned,
   * so it is intentionally absent from the wire envelope.
   */
  sendPush(frame: TunnelPushEnvelope): boolean {
    if (!this.canPush()) return false;
    try {
      this.ws!.send(JSON.stringify(frame));
      return true;
    } catch (err) {
      logger.warn({ err, topic: frame.topic }, 'Failed to send tunnel push frame');
      return false;
    }
  }

  /**
   * Send a discriminated `{type:'viewport', …}` frame up the tunnel. A SEPARATE LANE from
   * push: it carries the live tmux screen for one `{sessionId, subscriptionId}` and is
   * gated by the same `canPush()` readiness. Best-effort — returns `false` (never throws)
   * when the tunnel isn't ready; the streamer re-anchors with a full on the next `ready`.
   */
  sendViewport(frame: TunnelViewportFrame): boolean {
    if (!this.canPush()) return false;
    try {
      this.ws!.send(JSON.stringify(frame));
      return true;
    } catch (err) {
      logger.warn(
        { err, sessionId: frame.sessionId, subscriptionId: frame.subscriptionId },
        'Failed to send tunnel viewport frame',
      );
      return false;
    }
  }

  /**
   * Register a callback fired each time the tunnel (re)reaches `ready`. Returns an
   * idempotent unregister fn. Used by the viewport streamer to re-send a full screen after
   * a reconnect so the bridge's latest-only buffer is re-primed.
   */
  onPushReady(listener: () => void): () => void {
    this.readyListeners.add(listener);
    return () => {
      this.readyListeners.delete(listener);
    };
  }

  private notifyReadyListeners(): void {
    for (const listener of this.readyListeners) {
      try {
        listener();
      } catch (err) {
        logger.warn({ err }, 'Tunnel ready listener threw');
      }
    }
  }

  /** Bridge-assigned instance id once the tunnel is `ready`, else `null`. */
  getInstanceId(): string | null {
    return this.instanceId;
  }

  private bridgeUrl(): string {
    return (process.env.BRIDGE_SERVICE_URL ?? 'https://api.devchain.cc').replace(/\/+$/, '');
  }

  private getSealedHomeEndpoint() {
    const instanceId = this.getSealedInstanceId(false);
    return instanceId ? { instanceId, bridgeUrl: this.bridgeUrl() } : null;
  }

  private getSealedInstanceId(fallback: boolean): string | null {
    if (
      !this.canPush() ||
      !this.operatorLinkSupported ||
      this.hostHelper.isClaimedHost() !== fallback ||
      (fallback && !this.bridgeSupportsVmFallback) ||
      !isOperatorLinkInstanceId(this.instanceId)
    ) {
      return null;
    }
    return this.instanceId;
  }

  private permissionIdentity(): OperatorPermissionIdentity | undefined {
    const session = this.cloudSession.getStatus();
    if (
      !this.canPush() ||
      !session.connected ||
      !session.userId ||
      session.userId !== this.socketAccountId ||
      !isOperatorLinkInstanceId(this.instanceId) ||
      this.keypair.getInstanceId() !== this.instanceId
    )
      return;
    return { accountId: session.userId, homeInstanceId: this.instanceId };
  }

  private getOperatorLinkStatus(
    enabled: boolean,
    settings?: OperatorMcpSettings,
  ): OperatorMcpLinkConnectionStatus {
    const publicUrlBase = this.instanceId
      ? `${this.bridgeUrl()}${OPERATOR_LINK_PATH_PREFIX}${encodeURIComponent(this.instanceId)}`
      : null;
    // The given settings can be a preview, so they take nothing away.
    this.narrowAccess();
    const { announce, revision, isHost } = this.currentOperatorLink(settings);
    const published =
      this.canPush() &&
      this.operatorLinkSupported &&
      (enabled
        ? Boolean(announce.version && this.operatorStatus.isVersionAccepted(announce.version))
        : this.lastAnnouncedOperatorLink?.publicEnabled === false &&
          this.lastAnnouncedOperatorLink.revision === revision &&
          this.pendingOperatorLink === null &&
          !this.operatorLinkHeld &&
          this.acceptedOperatorLinkVersion === null);
    const identity = this.permissionIdentity();
    const publicPermissionsSupported = isHost
      ? false
      : !this.canPush()
        ? null
        : !!identity && this.operatorPermissions === 'enabled';
    const approval = (settings ?? this.operatorPublicLink.read()).permissionApproval;
    const optedIn =
      enabled &&
      !isHost &&
      !!approval &&
      (!identity ||
        (identity.accountId === approval.accountId &&
          identity.homeInstanceId === approval.homeInstanceId));
    let publicProgressSupported: boolean | null = false;
    if (!isHost && this.operatorAccess.isProgressEnabled()) {
      publicProgressSupported = this.canPush() ? this.operatorProgress === 'enabled' : null;
    }
    let publicStatus: OperatorMcpPublicLinkStatus['publicStatus'];
    if (!this.cloudSession.getStatus().connected) publicStatus = 'not-signed-in';
    else if (!this.canPush()) publicStatus = 'connecting';
    else if (!this.operatorLinkSupported) publicStatus = 'unsupported';
    else if (published) publicStatus = 'active';
    else publicStatus = 'pending';
    return {
      publicStatus,
      publicUrlBase,
      publicVersion: isHost ? null : revision,
      publicProgressSupported,
      publicPermissionsSupported,
      publicPermissionsEnabled: optedIn,
      publicControlEnabled: optedIn && approval?.controlEnabled === true,
      publicPermissionsRevision:
        announce.permissionPolicy?.revision ??
        (publicPermissionsSupported && identity && !optedIn
          ? this.operatorPublicLink.disabledPermissionRevision(identity)
          : null),
      publicPermissionsPublishState:
        enabled &&
        published &&
        !this.pendingOperatorLink &&
        announce.permissionPolicy &&
        this.acceptedPermission?.revision === announce.permissionPolicy.revision
          ? 'accepted'
          : 'pending',
      publicProgressPublishState:
        enabled &&
        published &&
        announce.progressPolicy &&
        this.acceptedProgress?.policy.revision === announce.progressPolicy.revision
          ? 'accepted'
          : 'pending',
      ...((publicProgressSupported || publicPermissionsSupported) &&
        isOperatorLinkInstanceId(this.instanceId) && {
          publicProgressReference: operatorHomeReference(this.instanceId),
        }),
      publicFallbackSupported: this.canPush() ? this.bridgeSupportsVmFallback : null,
      publicPublishState: published ? 'accepted' : 'pending',
      publicRelay: this.relayStatus(),
      boundVmIds: new Set(announce.members?.map(({ remoteId }) => remoteId)),
      vmEligibility: enabled && published ? this.operatorVmEligibility : undefined,
    };
  }

  private sendOperatorAnswer(
    socket: WebSocket,
    answer:
      | TunnelOperatorAnswerFrame
      | TunnelOperatorSealedAnswerFrame
      | ProgressAnswer
      | OperatorScopedAnswer,
  ): void {
    if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify(answer));
    } catch {
      logger.warn('Failed to send public Operator MCP answer');
    }
  }

  /**
   * Ask the bridge whether this instance's mobile SSE stream is live (reverse-direction
   * control frame). Resolves `{live:false}` — never rejects — when the tunnel isn't
   * push-ready or the bridge doesn't answer within {@link CONTROL_QUERY_TIMEOUT_MS}, so
   * the AUQ gate fails toward delivering the native push rather than silently dropping it.
   */
  querySseLiveness(): Promise<SseLivenessResult> {
    if (!this.canPush()) {
      return Promise.resolve({ live: false, lastSeenAt: null });
    }

    const id = `ctrl-${++this.controlSeq}`;
    return new Promise<SseLivenessResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingControl.delete(id);
        resolve({ live: false, lastSeenAt: null });
      }, CONTROL_QUERY_TIMEOUT_MS);
      if (typeof timer.unref === 'function') timer.unref();

      this.pendingControl.set(id, { resolve, timer });

      const frame: TunnelLivenessQueryFrame = {
        type: TUNNEL_CONTROL_FRAME_TYPE,
        v: TUNNEL_CONTROL_FRAME_VERSION,
        ctrl: 'sse_liveness_query',
        id,
      };
      try {
        this.ws!.send(JSON.stringify(frame));
      } catch (err) {
        logger.warn({ err }, 'Failed to send SSE liveness query');
        this.resolveControlQuery(id, { live: false, lastSeenAt: null });
      }
    });
  }

  sendWorkspaceModeCommand(
    operation: TunnelWorkspaceModeOperation,
    multiWorkspaceMode: boolean,
  ): Promise<void> {
    if (!this.canPush()) {
      return Promise.reject(new Error('Bridge tunnel is not ready for workspace-mode control'));
    }

    const id = `workspace-mode-${++this.controlSeq}`;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingWorkspaceModeControl.delete(id);
        reject(new Error(`Bridge workspace-mode ${operation} timed out`));
      }, CONTROL_QUERY_TIMEOUT_MS);
      if (typeof timer.unref === 'function') timer.unref();
      this.pendingWorkspaceModeControl.set(id, { operation, resolve, reject, timer });

      const frame: TunnelWorkspaceModeCommandFrame = {
        type: TUNNEL_CONTROL_FRAME_TYPE,
        v: TUNNEL_CONTROL_FRAME_VERSION,
        ctrl: 'workspace_mode_command',
        id,
        operation,
        multiWorkspaceMode,
      };
      try {
        this.ws!.send(JSON.stringify(frame));
      } catch (error) {
        this.rejectWorkspaceModeControl(
          id,
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    });
  }

  private startWorkspaceModeFlush(): void {
    if (!this.workspaceModeDirty || this.workspaceModeFlushPromise || !this.canPush()) return;

    const socket = this.ws!;
    const flushPromise = this.flushWorkspaceMode(socket)
      .catch((error: unknown) => {
        this.handleWorkspaceModeReconciliationFailure(socket, error);
      })
      .finally(() => {
        if (this.workspaceModeFlushPromise !== flushPromise) return;
        this.workspaceModeFlushPromise = null;
        if (this.workspaceModeDirty) this.startWorkspaceModeFlush();
      });
    this.workspaceModeFlushPromise = flushPromise;
  }

  private async flushWorkspaceMode(socket: WebSocket): Promise<void> {
    while (this.workspaceModeDirty && this.ws === socket && this.canPush()) {
      this.workspaceModeDirty = false;
      const snapshot = await this.workspaceMode.getSnapshot();
      if (this.ws !== socket || !this.canPush()) return;

      if (snapshot.multiWorkspaceMode) {
        await this.sendWorkspaceModeCommand('prepare', true);
        await this.sendWorkspaceModeCommand('commit', true);
      } else if (snapshot.failClosedPending) {
        await this.sendWorkspaceModeCommand('prepare', true);
      } else {
        await this.sendWorkspaceModeCommand('commit', false);
      }
    }
  }

  private handleWorkspaceModeReconciliationFailure(socket: WebSocket, error: unknown): void {
    this.workspaceModeDirty = false;
    if (this.ws !== socket) return;

    logger.warn({ error }, 'Workspace mode reconciliation failed; reconnecting tunnel');
    this.tunnelReady = false;
    this.closeForReconcile(socket, WORKSPACE_MODE_RECONCILE_CLOSE_REASON);
  }

  /** Close the tunnel so that the next attestation carries the current local state. */
  private closeForReconcile(socket: WebSocket, reason: string): void {
    try {
      socket.close(RECONCILE_CLOSE_CODE, reason);
    } catch {
      socket.terminate();
    }
  }

  private resetWorkspaceModeReconciliation(): void {
    this.workspaceModeDirty = false;
    this.workspaceModeFlushPromise = null;
  }

  private currentOperatorLink(homeSettings?: OperatorMcpSettings): {
    announce: Omit<OperatorLinkAttest, 'v'> &
      Pick<
        TunnelOperatorLinkSetFrame,
        'progressPolicy' | 'progressProof' | 'permissionProof' | 'permissionPolicy'
      >;
    prepare?: { identity: OperatorPermissionIdentity; head: OperatorPermissionHead };
    revision: string | null;
    isHost: boolean;
  } & Omit<AccessSettings, 'announce'> {
    if (this.hostHelper.isClaimedHost()) {
      const snapshot = this.hostOperatorSettings.getSnapshot();
      const settings = snapshot?.settings;
      const progress =
        this.operatorProgress === 'enabled' && settings?.publicEnabled
          ? this.hostOperatorSettings.getProgress()
          : null;
      const permission =
        this.operatorPermissions === 'enabled' &&
        this.permissionIdentity() &&
        settings?.publicEnabled
          ? this.hostOperatorSettings.getPermission(snapshot)
          : null;
      const announce = {
        ...(permission &&
          permission.instanceId === this.instanceId && {
            permissionProof: operatorPermissionProof(permission),
          }),
        ...(progress &&
          progress.instanceId === this.instanceId && {
            progressProof: {
              v: progress.v,
              homeInstanceId: progress.homeInstanceId,
              remoteId: progress.remoteId,
              revision: progress.revision,
              digest: progress.digest,
            },
          }),
        helperKids: settings?.approvedHelpers?.map(({ kid }) => kid) ?? [],
        publicEnabled: settings?.publicEnabled ?? false,
        linkHash: settings?.publicEnabled && settings.tokenAccessEnabled ? settings.linkHash : null,
        tokenSha256: null,
        ...(settings?.publicEnabled ? { version: settings.version } : {}),
      };
      const revision = snapshot?.revision ?? null;
      const none = { allowlist: [], codeReading: false, confirmDestructive: true };
      return { announce, revision, isHost: true, ...none, assignments: [], vms: [] };
    }
    const link = this.operatorPublicLink.read(homeSettings);
    const { publicEnabled, linkHash, tokenSha256, version, members, publicResumeOf } = link;
    let progressPolicy: OperatorProgressPolicy | undefined;
    if (
      publicEnabled &&
      this.operatorProgress === 'enabled' &&
      isOperatorLinkInstanceId(this.instanceId)
    ) {
      try {
        progressPolicy = this.operatorPublicLink.progressPolicy(this.instanceId, link);
      } catch {
        logger.warn('Operator progress assignments unavailable');
      }
    }
    const identity = this.permissionIdentity();
    let publication: ReturnType<OperatorPublicLinkService['permissionPublication']> = {};
    if (identity && link.permissionApproval) {
      try {
        publication = this.operatorPublicLink.permissionPublication(
          identity,
          this.operatorPermissions === 'enabled',
          link,
        );
      } catch {
        logger.warn('Operator permissions unavailable');
        try {
          publication = this.operatorPublicLink.permissionPublication(identity, false, link);
        } catch {
          /* Invalid metadata cannot authorize access. */
        }
      }
    }
    return {
      ...(identity && publication.pending && { prepare: { identity, head: publication.pending } }),
      announce: publicEnabled
        ? {
            publicEnabled: true,
            linkHash,
            version,
            tokenSha256,
            members,
            helperKids: link.approvedHelpers.map(({ kid }) => kid),
            ...(progressPolicy && { progressPolicy }),
            ...(publication.policy && { permissionPolicy: publication.policy }),
            ...(publicResumeOf ? { resume: publicResumeOf } : {}),
          }
        : { publicEnabled: false, linkHash: null, tokenSha256: null },
      revision: version,
      isHost: false,
      allowlist: link.allowlist,
      codeReading: codeReadingFromWire(link),
      confirmDestructive: link.confirmDestructive,
      assignments: publicEnabled ? this.operatorPublicLink.assignments(link) : [],
      vms: link.remotes,
    };
  }

  private getAcceptedPermission(): OperatorPermissionPolicy | undefined {
    const accepted = this.acceptedPermission;
    if (
      !accepted ||
      this.pendingOperatorLink ||
      !this.operatorStatus.isVersionAccepted(accepted.baseVersion)
    )
      return;
    const current = this.currentOperatorLink();
    if (!current.prepare && current.announce.permissionPolicy?.revision === accepted.revision)
      return accepted;
  }

  private getAcceptedProgress(): AcceptedVmProgress | undefined {
    // The readers compare the revision or check the address, so a change that waits is no reason.
    const newest = this.narrowAccess().announce.progressPolicy;
    const accepted = newest && this.acceptedProgress;
    if (!accepted || newest.revision === accepted.policy.revision) return accepted;
    // Not the same policy: a replaced update was accepted late, and its memory is newer.
    const onlyAdds = this.confirmedAccess?.unreducedProgress === accepted.policy;
    return { ...accepted, onlyAdds, apps: this.confirmedAccess?.policy };
  }

  /** For what the bridge can accept. "Off" and a VM have nothing that can come back. */
  private accessOf(
    link: ReturnType<TunnelClientService['currentOperatorLink']>,
  ): ConfirmedAccess | undefined {
    return !link.isHost && link.announce.publicEnabled ? new ConfirmedAccess(link) : undefined;
  }

  /** The same settings again count from now on, so they move to the end. */
  private rememberAccess(access?: ConfirmedAccess): void {
    if (!access) return;
    this.knownAccess.delete(access.key);
    this.knownAccess.set(access.key, access);
  }

  /**
   * A right that this PC takes away ends now, and also in the settings that still wait. A version
   * never comes back after one of its rights was away. So equal versions always mean that these
   * rights were there the whole time: here, at the bridge and on a VM.
   */
  private narrowAccess() {
    const link = this.currentOperatorLink();
    const newest = this.lastAnnouncedOperatorLink?.access;
    const known = [...this.knownAccess.values()];
    this.confirmedAccess?.narrow(link);
    newest?.narrow(link);
    for (const access of [...known, ...this.replacedAccess.values()]) access.narrow(link);
    // At the loss, because then the version changes anyway. If it does not, the public link and
    // helpers go on with it until the right comes back.
    const isRenewed = known.some((access) =>
      access.version === link.revision ? access.wasAway(link) === 'all' : access.isReduced,
    );
    if (isRenewed) {
      this.knownAccess.clear();
      this.operatorPublicLink.renewVersions();
      return this.currentOperatorLink();
    }
    // The rights of apps have an own revision, so they need no new version.
    if ([this.confirmedAccess, newest].some((access) => access?.wasAway(link) === 'apps'))
      this.acceptedPermission = undefined;
    return link;
  }

  /** What the public link and a helper cannot use yet. */
  private heldAccess() {
    return ConfirmedAccess.heldFromAll(this.narrowAccess(), this.confirmedAccess);
  }

  private notifyOperatorLinkAccepted(): void {
    const version = this.acceptedOperatorLinkVersion;
    if (!version) return;
    const { isHost, announce } = this.currentOperatorLink();
    if (!isHost && announce.version === version) {
      this.eventEmitter.emit(OPERATOR_LINK_ACCEPTED_EVENT);
    }
  }

  /** "Off" and a removed helper need no proof, so they never wait for an update that does. */
  private takesAccessAway(
    pending: { publicEnabled: boolean; helperKids: string[] },
    { announce }: ReturnType<TunnelClientService['currentOperatorLink']>,
  ): boolean {
    if (!announce.publicEnabled) return pending.publicEnabled;
    return pending.helperKids.some((kid) => !announce.helperKids?.includes(kid));
  }

  private flushOperatorLink(retryRejectedVersion = false): void {
    // First, because a change without a connection takes rights away too.
    const link = this.narrowAccess();
    const socket = this.ws;
    if (!socket || !this.canPush() || !this.operatorLinkSupported) return;
    if (this.pendingOperatorLink) {
      if (!this.takesAccessAway(this.pendingOperatorLink, link)) return;
      this.replacePendingLink();
    }

    if (this.preparingPermissions) return;
    const { announce, revision, isHost, prepare } = link;
    if (prepare) {
      // The generation must survive a restart even if the socket drops before the receipt.
      this.preparingPermissions = true;
      void this.operatorPublicLink.savePermissionHead(prepare.identity, prepare.head).then(
        () => {
          this.preparingPermissions = false;
          this.flushOperatorLink(retryRejectedVersion);
        },
        () => {
          this.preparingPermissions = false;
          this.failOperatorLinkReconciliation(socket);
        },
      );
      return;
    }
    if (isHost && !this.bridgeSupportsVmFallback) return;
    const { publicEnabled, version, resume, progressPolicy, progressProof } = announce;
    const progressRevision = progressPolicy?.revision ?? progressProof?.digest;
    const permissionRevision =
      announce.permissionPolicy?.revision ?? announce.permissionProof?.digest;
    const baseChanged =
      publicEnabled !== this.lastAnnouncedOperatorLink?.publicEnabled ||
      resume !== this.lastAnnouncedOperatorLink?.resume ||
      revision !== this.lastAnnouncedOperatorLink?.revision ||
      progressRevision !== this.lastAnnouncedOperatorLink?.progressRevision;
    // The bridge gets no list of all VMs. But a new one needs a proof like any other new right.
    const vms = publicEnabled ? link.vms.map(vmKey).join() : '';
    const changed =
      baseChanged ||
      permissionRevision !== this.lastAnnouncedOperatorLink?.permissionRevision ||
      vms !== this.lastAnnouncedOperatorLink?.vms ||
      // A right of apps that was away for a moment is sent again, also with unchanged settings.
      // The new update knows no loss, so this happens once.
      this.lastAnnouncedOperatorLink?.access?.wasAway(link) === 'apps';
    const needsRetry =
      !isHost &&
      ((version ?? null) !== this.acceptedOperatorLinkVersion ||
        progressPolicy?.revision !== this.acceptedProgress?.policy.revision ||
        announce.permissionPolicy?.revision !== this.acceptedPermission?.revision);
    if (!changed && !(retryRejectedVersion && needsRetry)) return;

    if (!isHost) this.resetOperatorVmEligibility();
    // Without a progress policy the bridge does not know the projects of a VM.
    const access = this.accessOf(progressPolicy ? link : { ...link, assignments: [] });
    this.rememberAccess(access);
    this.lastAnnouncedOperatorLink = {
      publicEnabled,
      revision,
      resume,
      progressRevision,
      permissionRevision,
      vms,
      access,
    };
    const id = `operator-link-${++this.controlSeq}`;
    const timer = setTimeout(() => {
      const late = this.pendingOperatorLink;
      if (late?.id !== id) return;
      this.replacePendingLink();
      this.lateOperatorLink = late;
      this.waitForProof();
    }, OPERATOR_LINK_TIMEOUT_MS);
    timer.unref?.();
    this.lateOperatorLink = null;
    this.pendingOperatorLink = {
      id,
      publicEnabled,
      isHost,
      timer,
      policy: progressPolicy,
      access,
      permissionsOnly: !baseChanged,
      helperKids: announce.helperKids ?? [],
    };
    const frame: TunnelOperatorLinkSetFrame = {
      type: TUNNEL_CONTROL_FRAME_TYPE,
      v: TUNNEL_CONTROL_FRAME_VERSION,
      ctrl: 'operator_link_set',
      id,
      ...announce,
    };
    try {
      socket.send(JSON.stringify(frame), (error) => {
        if (error) this.failOperatorLinkUpdate(socket, id);
      });
    } catch {
      this.failOperatorLinkUpdate(socket, id);
    }
  }

  private async resolveOperatorLink(
    socket: WebSocket,
    frame: TunnelOperatorLinkResultFrame,
  ): Promise<void> {
    if (this.lateOperatorLink?.id === frame.id && frame.waiting !== 'identity') {
      this.pendingOperatorLink = this.lateOperatorLink;
      this.lateOperatorLink = null;
      this.replacedAccess.delete(frame.id);
    }
    const pending = this.pendingOperatorLink;
    if (!pending || pending.id !== frame.id) {
      const access = this.replacedAccess.get(frame.id);
      this.replacedAccess.delete(frame.id);
      if (frame.accepted && access) {
        // The bridge now has older settings than the version that this PC knows as accepted.
        this.acceptedOperatorLinkVersion = null;
        this.confirmAccess(access, frame);
      }
      return;
    }
    if (frame.waiting === 'identity') {
      // The bridge still has other settings. Without a version, it does not know what it has.
      if (
        pending.access &&
        frame.acceptedVersion &&
        frame.acceptedVersion !== pending.access.version
      )
        this.knownAccess.delete(pending.access.key);
      return this.holdOperatorLink(frame.id);
    }
    this.operatorLinkHeld = false;
    if (pending.isHost && pending.publicEnabled && !frame.accepted) {
      this.failOperatorLinkUpdate(socket, frame.id);
      return;
    }
    clearTimeout(pending.timer);
    const stoppedAt = pending.isHost ? undefined : frame.stoppedAt;
    if (!pending.isHost) {
      if (stoppedAt) {
        await this.applyOperatorLinkStop(socket, stoppedAt);
      } else if (
        !frame.accepted &&
        pending.permissionsOnly &&
        frame.acceptedVersion &&
        frame.acceptedVersion === this.acceptedOperatorLinkVersion
      ) {
        // The Bridge retained the unchanged base and progress publication.
        this.acceptedPermission = undefined;
        this.confirmedAccess?.stopApps();
      } else {
        this.acceptedOperatorLinkVersion = frame.accepted ? (frame.acceptedVersion ?? null) : null;
        this.acceptedPermission = undefined;
        const receipt = OperatorProgressReceiptSchema.safeParse(frame.progressReceipt);
        this.acceptedProgress =
          pending.policy &&
          this.acceptedOperatorLinkVersion === pending.policy.baseVersion &&
          receipt.success &&
          receipt.data.revision === pending.policy.revision
            ? { policy: pending.policy, confirmedAt: receipt.data.confirmedAt }
            : undefined;
        if (frame.accepted && pending.access) this.confirmAccess(pending.access, frame);
        else this.confirmedAccess?.stopApps();
        const resume = this.lastAnnouncedOperatorLink?.resume;
        if (frame.accepted && resume) await this.acknowledgeOperatorLinkResume(socket, resume);
      }
    }
    if (this.ws !== socket || this.pendingOperatorLink !== pending) return;
    this.pendingOperatorLink = null;
    const homeResult = !pending.isHost && !stoppedAt;
    if (homeResult) this.notifyOperatorLinkAccepted();
    this.flushOperatorLink();
    if (homeResult && frame.accepted) this.queryOperatorVmEligibility();
  }

  /** The bridge now checks each call against these settings, so this PC must do the same. */
  private confirmAccess(access: ConfirmedAccess, frame: TunnelOperatorLinkResultFrame): void {
    const { policy } = access;
    this.acceptedPermission =
      policy &&
      frame.acceptedVersion === policy.baseVersion &&
      frame.permissionReceipt?.revision === policy.revision
        ? policy
        : undefined;
    if (!this.acceptedPermission) access.stopApps();
    // A call that still runs must pass both.
    if (this.confirmedAccess) this.confirmedAccess.next = access;
    this.confirmedAccess = access;
    const known = [...this.knownAccess.values()];
    for (const { key } of known.slice(0, Math.max(known.indexOf(access), 0)))
      this.knownAccess.delete(key);
    this.narrowAccess();
  }

  /** The answer of the bridge for this update can still be on its way. */
  private replacePendingLink(): void {
    const { id, timer, access } = this.pendingOperatorLink!;
    clearTimeout(timer);
    if (access) this.replacedAccess.set(id, access);
    this.pendingOperatorLink = null;
  }

  private async applyOperatorLinkStop(socket: WebSocket, stoppedAt: string): Promise<void> {
    // Drop the accepted state while the stop waits for its settings transaction.
    this.acceptedOperatorLinkVersion = null;
    this.acceptedProgress = undefined;
    this.acceptedPermission = undefined;
    this.confirmedAccess?.stopApps();
    this.resetOperatorVmEligibility();
    await this.writeOperatorLinkSettings(
      socket,
      this.operatorAccess.applyPublicLinkStop(stoppedAt),
    );
  }

  private async acknowledgeOperatorLinkResume(socket: WebSocket, resume: string): Promise<void> {
    const announced = this.lastAnnouncedOperatorLink;
    await this.writeOperatorLinkSettings(
      socket,
      this.operatorAccess.acknowledgePublicLinkResume(resume),
    );
    if (this.ws === socket && announced && this.lastAnnouncedOperatorLink === announced) {
      announced.resume = undefined;
    }
  }

  private async writeOperatorLinkSettings(socket: WebSocket, write: Promise<void>): Promise<void> {
    try {
      await write;
    } catch (error) {
      this.failOperatorLinkReconciliation(socket);
      throw error;
    }
  }

  private queryOperatorVmEligibility(): void {
    const socket = this.ws;
    if (
      !socket ||
      !this.canPush() ||
      !this.bridgeSupportsVmFallback ||
      this.pendingOperatorLink ||
      this.pendingOperatorLinkStatus ||
      this.hostHelper.isClaimedHost()
    ) {
      return;
    }

    const id = `operator-link-status-${++this.controlSeq}`;
    const timer = setTimeout(() => this.resolveOperatorVmEligibility(id), CONTROL_QUERY_TIMEOUT_MS);
    timer.unref?.();
    this.pendingOperatorLinkStatus = { id, timer };
    const query: TunnelOperatorLinkStatusQueryFrame = {
      type: TUNNEL_CONTROL_FRAME_TYPE,
      v: TUNNEL_CONTROL_FRAME_VERSION,
      ctrl: 'operator_link_status_query',
      id,
    };
    try {
      socket.send(JSON.stringify(query), (error) => {
        if (error) this.resolveOperatorVmEligibility(id);
      });
    } catch {
      this.resolveOperatorVmEligibility(id);
    }
  }

  private resolveOperatorVmEligibility(
    id: string,
    members?: TunnelOperatorLinkStatusResultFrame['members'],
  ): void {
    if (this.pendingOperatorLinkStatus?.id !== id) return;

    this.resetOperatorVmEligibility();
    if (members) {
      this.operatorVmEligibility = new Map(
        members.map(({ remoteId, eligible }) => [remoteId, eligible]),
      );
    }
  }

  private resetOperatorVmEligibility(): void {
    if (this.pendingOperatorLinkStatus) clearTimeout(this.pendingOperatorLinkStatus.timer);
    this.pendingOperatorLinkStatus = null;
    this.operatorVmEligibility = undefined;
  }

  /** No proof or no answer. The bridge keeps its last accepted state, and so do we. */
  private holdOperatorLink(id: string): void {
    if (this.pendingOperatorLink?.id !== id) return;
    clearTimeout(this.pendingOperatorLink.timer);
    this.pendingOperatorLink = null;
    this.waitForProof();
  }

  private waitForProof(): void {
    this.operatorLinkHeld = true;
    // Something can have changed while this update waited. It is sent once, not in a loop.
    this.flushOperatorLink();
  }

  private failOperatorLinkUpdate(socket: WebSocket, id: string): void {
    if (this.pendingOperatorLink?.id !== id) return;
    this.failOperatorLinkReconciliation(socket);
  }

  private failOperatorLinkReconciliation(socket: WebSocket): void {
    if (this.ws !== socket) return;
    this.resetOperatorLink();
    this.tunnelReady = false;
    logger.warn('Operator link reconciliation failed; reconnecting tunnel');
    this.closeForReconcile(socket, 'operator_link_reconcile_failed');
  }

  private resetOperatorLink(): void {
    if (this.pendingOperatorLink) clearTimeout(this.pendingOperatorLink.timer);
    this.pendingOperatorLink = null;
    this.lateOperatorLink = null;
    this.operatorLinkHeld = false;
    this.operatorLinkSupported = false;
    this.operatorProgress = 'off';
    this.operatorRoutineAnswers = 'off';
    this.operatorPermissions = 'off';
    this.bridgeSupportsVmFallback = false;
    this.resetOperatorVmEligibility();
    this.lastAnnouncedOperatorLink = null;
    this.acceptedOperatorLinkVersion = null;
    this.acceptedProgress = undefined;
    this.acceptedPermission = undefined;
    this.confirmedAccess = undefined;
    this.replacedAccess.clear();
  }

  private resolveControlQuery(id: string, result: SseLivenessResult): void {
    const pending = this.pendingControl.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingControl.delete(id);
    pending.resolve(result);
  }

  private resolveWorkspaceModeControl(result: {
    id: string;
    operation: TunnelWorkspaceModeOperation;
    ok: boolean;
    error?: string;
  }): void {
    const pending = this.pendingWorkspaceModeControl.get(result.id);
    if (!pending || pending.operation !== result.operation) return;
    clearTimeout(pending.timer);
    this.pendingWorkspaceModeControl.delete(result.id);
    if (result.ok) pending.resolve();
    else pending.reject(new Error(result.error ?? `Bridge rejected ${result.operation}`));
  }

  private rejectWorkspaceModeControl(id: string, error: Error): void {
    const pending = this.pendingWorkspaceModeControl.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingWorkspaceModeControl.delete(id);
    pending.reject(error);
  }

  /** Settle every in-flight control operation when the socket is torn down. */
  private failPendingControlQueries(): void {
    this.resetOperatorLink();
    for (const { resolve, timer } of this.pendingControl.values()) {
      clearTimeout(timer);
      resolve({ live: false, lastSeenAt: null });
    }
    this.pendingControl.clear();
    for (const { reject, timer } of this.pendingWorkspaceModeControl.values()) {
      clearTimeout(timer);
      reject(new Error('Bridge tunnel closed during workspace-mode control'));
    }
    this.pendingWorkspaceModeControl.clear();
  }

  private async respondToChallenge(
    socket: WebSocket,
    nonce: string,
    ts: string,
    relayToken: string,
  ): Promise<void> {
    try {
      const kp = await this.keypair.getOrCreate();
      const signPayload = nonce + (kp.instanceId ?? '') + ts;
      const signature = await this.keypair.sign(signPayload, kp.privateKey);
      const e2ee = await this.buildE2eeCapability();
      const workspaceMode = await this.workspaceMode.getSnapshot();
      if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
      const isHost = this.hostHelper.isClaimedHost();

      this.operatorProgress = 'offered';
      this.operatorPermissions = 'offered';
      this.operatorRoutineAnswers = isHost ? 'off' : 'offered';

      // Operator link publication starts after the bridge advertises its capabilities in ready.
      socket.send(
        JSON.stringify({
          type: 'attest',
          relayToken,
          publicKey: kp.publicKey,
          signature,
          // The user-set instance name when configured (usually the name home
          // gave this remote); falls back to the machine hostname.
          label: this.instanceLabel.getLabel() ?? hostname(),
          // v2 = RPC + server→client push. The bridge accepts both v1 and v2, so this
          // bump is backward-compatible (sub-epic 2: tunnel.gateway handleAttest).
          protocolVersion: TUNNEL_PROTOCOL_VERSION_PUSH,
          instanceId: kp.instanceId,
          // E2EE capability descriptor (Task:5): the bridge stores it in presence and
          // relays it to the mobile via the instance listing so an email-logged-in phone
          // can adopt this PC key (TOFU). Best-effort: a failure falls back to advertising
          // no E2EE support rather than blocking the (Ed25519-authenticated) tunnel.
          ...(e2ee ? { e2ee } : {}),
          operatorProgress: OPERATOR_PROGRESS_CAPABILITY,
          operatorPermissions: OPERATOR_PERMISSION_CAPABILITY,
          ...(!isHost && { operatorRoutineAnswers: OPERATOR_ROUTINE_ANSWERS_CAPABILITY }),
          workspaceSupport: buildWorkspaceSupportCapability(),
          multiWorkspaceMode: workspaceMode.multiWorkspaceMode,
          workspaceModePending: workspaceMode.failClosedPending,
          // 'host' only when this instance is a claimed VM; the field is
          // omitted everywhere else so absence stays unambiguous.
          ...(isHost ? { role: 'host' as const } : {}),
        }),
      );
    } catch (err) {
      logger.error({ err }, 'Failed to respond to challenge');
      if (this.ws === socket) socket.close();
    }
  }

  /**
   * Build this PC's E2EE capability descriptor for the attest handshake: the dedicated
   * X25519 public key + kid (fingerprint) so the mobile can adopt it on email login.
   * Returns `null` (advertise "no E2EE") if the keypair can't be exported — never blocks
   * the tunnel, which authenticates separately via the Ed25519 attestation key.
   */
  private async buildE2eeCapability(): Promise<E2eeCapability | null> {
    try {
      const pub = await this.e2eeKeypair.exportPublic();
      return buildE2eeCapability({
        e2eeRequired: this.e2eeRequired,
        key: { kid: pub.kid, publicKeyB64: pub.publicKeyB64 },
      });
    } catch (err) {
      logger.warn({ err }, 'Failed to export E2EE public key for attest — advertising no E2EE');
      return null;
    }
  }

  private async handleClose(code: number, reason: string): Promise<void> {
    this.stopReadyTimeout();
    this.stopHeartbeat();
    this.ws = null;
    this.pendingChallenge = null;
    this.resetWorkspaceModeReconciliation();
    this.failPendingControlQueries();

    if (this.destroyed) return;

    logger.info({ code }, 'Tunnel closed');

    // Only Identity can end the login. The bridge cannot make this PC refresh or sign out.
    if (code === 4001 && !this.relayChallenged) this.reportOldServer();
    if (reason === 'identity_unavailable') this.relay.report(true);

    if (code === 4002) {
      logger.warn('Instance revoked; not reconnecting');
      return;
    }

    if (code === 4003) {
      logger.error('Protocol incompatible; not reconnecting');
      return;
    }

    if (reason === 'busy') return this.scheduleReconnect(3000 + Math.random() * 7000);
    this.scheduleReconnect();
  }

  private reportOldServer(): void {
    this.serverTooOld = true;
    logger.warn('The relay server is too old for this version of DevChain');
  }

  /** For the settings page. Undefined while everything works. */
  private relayStatus(): OperatorMcpRelayStatus | undefined {
    if (!this.cloudSession.getStatus().connected) return;
    const changeWaits = this.operatorLinkHeld;
    if (this.serverTooOld) return { problem: 'server-too-old', endsAt: null, changeWaits };
    if (!this.relay.unanswered)
      return changeWaits ? { problem: null, endsAt: null, changeWaits } : undefined;
    const end = this.canPush() ? this.provenUntil : undefined;
    return {
      problem: 'sign-in-unreachable',
      endsAt: end ? new Date(end + RELAY_OUTAGE_LIMIT_MS).toISOString() : null,
      changeWaits,
    };
  }

  private handleSocketError(): void {
    const socket = this.ws;
    if (!socket) return;

    this.stopReadyTimeout();
    this.stopHeartbeat();
    this.ws = null;
    this.pendingChallenge = null;
    this.resetWorkspaceModeReconciliation();
    this.failPendingControlQueries();

    try {
      socket.terminate();
    } catch {
      socket.close();
    }

    this.scheduleReconnect();
  }

  private startReadyTimeout(socket: WebSocket): void {
    this.stopReadyTimeout();
    this.readyTimer = setTimeout(() => {
      if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;

      logger.warn('Tunnel ready timeout — reconnecting');
      this.stopHeartbeat();
      this.ws = null;
      this.pendingChallenge = null;
      this.resetWorkspaceModeReconciliation();
      this.failPendingControlQueries();

      try {
        socket.terminate();
      } catch {
        socket.close();
      }

      this.scheduleReconnect();
    }, READY_TIMEOUT_MS);
  }

  private stopReadyTimeout(): void {
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
  }

  private scheduleReconnect(fixedDelay?: number): void {
    if (this.destroyed || this.reconnectTimer) return;
    const jitter = Math.random() * 1000;
    const delay = fixedDelay ?? this.reconnectDelay + jitter;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    if (fixedDelay !== undefined) return;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, MAX_RECONNECT_DELAY);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const socket = this.ws;
    if (!socket) return;

    socket.on('pong', () => {
      if (this.ws !== socket) return;
      this.clearHeartbeatPongTimeout();
    });

    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) {
        this.stopHeartbeat();
        return;
      }

      if (this.awaitingHeartbeatPong) {
        this.handleHeartbeatTimeout(socket);
        return;
      }

      this.awaitingHeartbeatPong = true;
      socket.ping();
      this.heartbeatPongTimer = setTimeout(() => {
        if (
          this.ws === socket &&
          this.awaitingHeartbeatPong &&
          socket.readyState === WebSocket.OPEN
        ) {
          this.handleHeartbeatTimeout(socket);
        }
      }, HEARTBEAT_PONG_TIMEOUT_MS);
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.clearHeartbeatPongTimeout();
  }

  private clearHeartbeatPongTimeout(): void {
    if (this.heartbeatPongTimer) {
      clearTimeout(this.heartbeatPongTimer);
      this.heartbeatPongTimer = null;
    }
    this.awaitingHeartbeatPong = false;
  }

  private handleHeartbeatTimeout(socket: WebSocket): void {
    logger.warn('Tunnel heartbeat timeout — reconnecting');
    this.stopReadyTimeout();
    this.stopHeartbeat();

    if (this.ws === socket) {
      this.ws = null;
      this.pendingChallenge = null;
      this.resetWorkspaceModeReconciliation();
    }
    this.failPendingControlQueries();

    try {
      socket.terminate();
    } catch {
      socket.close();
    }

    this.scheduleReconnect();
  }

  private disconnect(): void {
    this.relay.report(false);
    this.serverTooOld = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopReadyTimeout();
    this.stopHeartbeat();
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.pendingChallenge = null;
    this.resetWorkspaceModeReconciliation();
    this.failPendingControlQueries();
  }
}
