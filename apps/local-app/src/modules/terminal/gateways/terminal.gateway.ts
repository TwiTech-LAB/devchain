import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  ConnectedSocket,
  MessageBody,
  WsException,
} from '@nestjs/websockets';
import { Injectable, Inject, Optional, OnModuleInit } from '@nestjs/common';
import { OnCatalogEvent } from '../../events/catalog/on-catalog-event';
import type { EventPayload } from '../../events/catalog';
import { Server, Socket } from 'socket.io';
import { createHash } from 'node:crypto';
import { createLogger } from '../../../common/logging/logger';
import {
  TerminalStreamService,
  type ReconnectReplayResult,
  type SequenceCursor,
} from '../services/terminal-stream.service';
import { PtyService } from '../services/pty.service';
import { PromptNotClearError } from '../services/terminal-io/delivery';
import { TerminalIOService } from '../services/terminal-io/terminal-io.service';
import type { SessionPresence } from '../services/terminal-io/types';
import { TerminalSessionRegistry } from '../services/terminal-session/terminal-session-registry';
import { TerminalSeedDelivery, TerminalSeedService } from '../services/terminal-seed.service';
import { isControlKey, toTmuxKeys } from '../utils/control-keys';
import {
  countPlainTerminalInputCharacters,
  hasPrintableTerminalInput,
} from '../utils/terminal-activity';
import { SettingsService } from '../../settings/services/settings.service';
import {
  createEnvelope,
  FullHistoryRequestPayloadSchema,
  HeartbeatPayload,
  SessionStatePayload,
  SubscribedPayload,
  SubscribedPayloadSchema,
  TerminalResyncAbortPayloadSchema,
  TerminalResyncCompletePayloadSchema,
  TerminalResyncRequestPayloadSchema,
  PROMPT_PASTE_RETRY_WINDOW_MS,
  TerminalAcknowledgedInputSchema,
} from '../dtos/ws-envelope.dto';
import type {
  TerminalAcknowledgedInput,
  TerminalPromptPasteAck,
  TerminalSeedPayload,
  WsEnvelope,
} from '../dtos/ws-envelope.dto';
import type { FrameEvent } from '../services/terminal-session/terminal-frame-stream';
import type { Dimensions, TerminalSession } from '../services/terminal-session/terminal-session';
import { SessionTerminalRuntimeService } from '../../session-terminal-runtime/session-terminal-runtime.service';
import { normalizeLineEndings, stripFinalLineEnding } from '../utils/normalize-line-endings';
import { RealtimeBroadcastService } from '../../realtime/services/realtime-broadcast.service';
import { MetricsService } from '../../metrics/services/metrics.service';
import type { SocketStats } from '../../metrics/types/metrics.types';
import {
  TerminalSendAdmission,
  TerminalSendSchedulerService,
  type TerminalSendAdmissionResult,
} from '../services/terminal-send-scheduler.service';
import { HumanPromptInputService } from '../services/human-prompt-input.service';
import { TerminalImageInputService } from '../services/terminal-image-input.service';
import type {
  ImagePasteInput,
  ImagePasteAck,
  FormSendInput,
  FormSendAck,
} from '../dtos/ws-envelope.dto';

const logger = createLogger('TerminalGateway');

const THEME_HEX_RE = /^#[0-9a-fA-F]{6}$/;

interface ThemeStyle {
  foregroundHex: string;
  backgroundHex: string;
}

interface TerminalAttachAttempt {
  pendingInitialAuthority?: TerminalSession;
}

interface ClientSession {
  socket: Socket;
  sessionId: string;
  lastHeartbeat: Date;
  subscriptions: Set<string>;
  terminalAttaches: Map<string, TerminalAttachAttempt>;
}

const HEARTBEAT_INTERVAL = 30000;
export const TERMINAL_SEED_SETTLE_MS = Symbol('TERMINAL_SEED_SETTLE_MS');

const HEARTBEAT_TIMEOUT = 45000;

// Coalescing window for viewport-mode-restore redraws: collapses simultaneous viewers'
// post-seed/reconnect requests into one resize jiggle, avoiding redraw storms.
const VIEWPORT_RESTORE_COALESCE_MS = 500;
const STOPPED_REPLAY_RETENTION_MS = 60000;

interface LifecycleCleanupPolicy {
  replayRetentionMs: number;
  disposeTerminalState: boolean;
}

/** Wait of a subscribe between two checks while tmux gives no clear answer. */
const TMUX_RECHECK_MS = 2000;
/** Lets a tmux session that is ending end first, so its stream is not started again. */
const STREAM_RESTART_DELAY_MS = 1000;
/** Bounds the fight with a client that detaches DevChain again and again. */
const STREAM_RESTART_WINDOW_MS = 60000;
const STREAM_RESTART_MAX = 3;
const INPUT_RATE_WINDOW_MS = 5000;
const INPUT_RATE_MSG_THRESHOLD = 500; // >100 msg/sec sustained over 5s = 500 msgs in window
const INPUT_RATE_BYTES_THRESHOLD = 512000; // >100KB/sec sustained over 5s = 500KB in window
export const PROMPT_PASTE_MAX_REQUESTS_PER_SESSION = 64;

type TerminalInputPayload =
  | { sessionId: string; data: string; ttyMode?: boolean; kind?: never }
  | TerminalAcknowledgedInput
  | ImagePasteInput
  | FormSendInput;

interface InputQueue {
  tail?: Promise<void>;
  retired: boolean;
}

interface InputRateEntry {
  messages: number;
  bytes: number;
  windowStart: number;
  warned: boolean;
}

interface PromptPastePending {
  kind: 'pending';
  sessionId: string;
  requestId: string;
  fingerprint: string;
  promise: Promise<TerminalPromptPasteAck>;
}

interface PromptPasteTombstone {
  kind: 'tombstone';
  sessionId: string;
  requestId: string;
  fingerprint: string;
  outcome: TerminalPromptPasteAck;
  expiresAt: number;
}

type PromptPasteLedgerEntry = PromptPastePending | PromptPasteTombstone;

interface TerminalRecoveryState {
  socketId: string;
  sessionId: string;
  /** The sequence-domain this recovery belongs to; a domain reset retires it. */
  sequenceEpoch: string;
  recoveryEpoch: number;
  phase: 'seeding' | 'tail-catch-up' | 'replacing';
  replacementAttempt: number;
  capturedSequence?: number;
}

/**
 * Classification of a subscribe cursor. The epoch and sequence are treated as required TOGETHER: a
 * correct client sends both (a domain-scoped cursor) or neither (first attach); a bare sequence is a
 * legacy/pre-epoch client and a bare epoch is malformed.
 */
type SubscribeCursor =
  | { kind: 'first-attach' }
  | { kind: 'cursor'; cursor: { sequenceEpoch: string; sequence: number } }
  | { kind: 'legacy-gap'; sequence: number }
  | { kind: 'invalid' };

function classifySubscribeCursor(lastSequence: unknown, sequenceEpoch: unknown): SubscribeCursor {
  const sequence =
    typeof lastSequence === 'number' && Number.isFinite(lastSequence) ? lastSequence : undefined;
  const epoch =
    typeof sequenceEpoch === 'string' && sequenceEpoch.length > 0 ? sequenceEpoch : undefined;
  if (sequence !== undefined && epoch !== undefined) {
    return { kind: 'cursor', cursor: { sequenceEpoch: epoch, sequence } };
  }
  if (sequence !== undefined) return { kind: 'legacy-gap', sequence };
  if (epoch !== undefined) return { kind: 'invalid' };
  return { kind: 'first-attach' };
}

function isLastSeedChunk(envelope: WsEnvelope): boolean {
  if (envelope.type !== 'seed_ansi') return false;
  const { chunk, totalChunks } = envelope.payload as TerminalSeedPayload;
  return chunk === totalChunks - 1;
}

@WebSocketGateway({ cors: false, transports: ['websocket'] })
@Injectable()
export class TerminalGateway implements OnGatewayConnection, OnGatewayDisconnect, OnModuleInit {
  @WebSocketServer()
  server!: Server;

  private clientSessions = new Map<string, ClientSession>();
  private frameListeners = new Map<
    string,
    { session: TerminalSession; listener: (frame: FrameEvent) => void }
  >();
  private heartbeatInterval?: NodeJS.Timeout;
  private readonly inputQueues = new Map<string, InputQueue>();
  private inputRateTracker = new Map<string, InputRateEntry>();
  private readonly themeCache = new Map<string, ThemeStyle>();
  /** Last viewport-mode-restore redraw per session — coalesces concurrent viewers. */
  private readonly viewportRestoreAt = new Map<string, number>();
  private readonly recoveries = new Map<string, TerminalRecoveryState>();
  private readonly targetedSeedAttempts = new Map<string, symbol>();
  /**
   * In-process at-most-once proof for acknowledged prompt pastes and form texts. Normal session retirement must
   * retain these entries because restore may reuse the session ID; module/process teardown is the
   * durability boundary.
   */
  private readonly promptPasteLedger = new Map<string, Map<string, PromptPasteLedgerEntry>>();
  private readonly promptPasteExpiryTimers = new Map<string, NodeJS.Timeout>();
  private readonly streamRestartTimers = new Map<string, NodeJS.Timeout>();
  /** Times of the recent stream restarts of a session. */
  private readonly streamRestarts = new WeakMap<TerminalSession, number[]>();
  private destroyed = false;

  constructor(
    private readonly streamService: TerminalStreamService,
    private readonly settingsService: SettingsService,
    private readonly ptyService: PtyService,
    private readonly seedService: TerminalSeedService,
    private readonly terminalIO: TerminalIOService,
    private readonly humanPromptInput: HumanPromptInputService,
    private readonly registry: TerminalSessionRegistry,
    private readonly sessionTerminalRuntime: SessionTerminalRuntimeService,
    private readonly realtimeBroadcast: RealtimeBroadcastService,
    private readonly sendScheduler: TerminalSendSchedulerService,
    private readonly metricsService: MetricsService,
    private readonly imageInput: TerminalImageInputService,
    @Optional()
    @Inject(TERMINAL_SEED_SETTLE_MS)
    private readonly seedSettleMs: number = 50,
  ) {
    // The stopped-session replay-retention timer is owned by TerminalStreamService (the FrameBuffer
    // owner). Register the gateway-owned expiry side effect — retiring in-flight recoveries bound to
    // the retired sequence-domain — so moving timer ownership does not lose that coupling. A runtime
    // callback (not a constructor edge) keeps the service → gateway direction acyclic.
    this.streamService.setClearExpiryHandler((sessionId) =>
      this.retireSessionRecoveries(sessionId),
    );
  }

  onModuleInit(): void {
    this.ptyService.setOutputHandler((sessionId, data) => {
      this.broadcastTerminalData(sessionId, data);
      return this.streamService.getCurrentSequence(sessionId);
    });
    this.ptyService.setExitHandler((sessionId) => this.scheduleStreamRestart(sessionId));
  }

  afterInit() {
    this.realtimeBroadcast.setServer(this.server);
    this.metricsService.registerStatsProvider('sockets', () => this.getSocketStats());
    logger.info('WebSocket gateway initialized');
    this.startHeartbeat();
  }

  getSocketStats(): SocketStats {
    return {
      connectedClients: this.clientSessions.size,
      ...this.sendScheduler.getStats(),
      ...(this.seedService.getCaptureStats?.() ?? {}),
    };
  }

  handleConnection(client: Socket) {
    logger.info(
      { clientId: client.id, transport: client.conn?.transport?.name },
      'Client connected',
    );
    this.clientSessions.set(client.id, {
      socket: client,
      sessionId: '',
      lastHeartbeat: new Date(),
      subscriptions: new Set(),
      terminalAttaches: new Map(),
    });
    this.sendScheduler.registerSocket(client);
    this.sendHeartbeat(client);
  }

  handleDisconnect(client: Socket) {
    logger.info({ clientId: client.id }, 'Client disconnected');
    this.releaseClientSession(client.id);
  }

  /**
   * Release every terminal authority a client held, then drop its tracking. Idempotent — safe
   * to call twice (double-disconnect, or a heartbeat kill that also triggers handleDisconnect).
   *
   * Sweeps the UNION of session ids drawn from the client's `session/<id>` AND `terminal/<id>`
   * subscription entries PLUS the singular `clientSession.sessionId`. The prefixes matter: a
   * subscribe adds `session/<id>` BEFORE the latch but `terminal/<id>` only AFTER the 50ms seed
   * settle, so a client that latches authority then dies inside that window holds only
   * `session/<id>`. A terminal/-only sweep would leak that authority and wedge the session — the
   * latch would then see `authority !== null` forever and no later subscriber could apply
   * geometry or send input until an explicit `terminal:focus` claim.
   */
  private releaseClientSession(clientId: string): void {
    const clientSession = this.clientSessions.get(clientId);
    if (clientSession) {
      const sessionIds = new Set<string>();
      if (clientSession.sessionId) sessionIds.add(clientSession.sessionId);
      for (const sub of clientSession.subscriptions) {
        if (sub.startsWith('session/')) sessionIds.add(sub.slice('session/'.length));
        else if (sub.startsWith('terminal/')) sessionIds.add(sub.slice('terminal/'.length));
      }
      for (const sessionId of sessionIds) {
        const session = this.registry.get(sessionId);
        if (session) this.applyPtyDimensions(session, session.unsubscribe(clientId));
      }
    }
    this.pruneInputRateEntries((key) => key.startsWith(`${clientId}:`));
    for (const [key, recovery] of this.recoveries) {
      if (recovery.socketId === clientId) this.recoveries.delete(key);
    }
    for (const key of this.targetedSeedAttempts.keys()) {
      if (key.startsWith(`${clientId}:`)) this.targetedSeedAttempts.delete(key);
    }
    this.sendScheduler.removeSocket(clientId);
    this.clientSessions.delete(clientId);
  }

  // ── Subscribe / Unsubscribe ─────────────────────────────────────────

  @SubscribeMessage('terminal:subscribe')
  async handleSubscribe(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: {
      sessionId: string;
      lastSequence?: number;
      sequenceEpoch?: string;
      rows?: number;
      cols?: number;
    },
  ) {
    const { sessionId, lastSequence, sequenceEpoch, rows, cols } = payload;
    logger.info(
      { clientId: client.id, sessionId, lastSequence, sequenceEpoch, rows, cols },
      'Client subscribing',
    );

    const clientSession = this.clientSessions.get(client.id);
    if (!clientSession) return;

    // Cancel any pending stopped-session replay cleanup SYNCHRONOUSLY, before buffer init or any
    // await: a quick stop→resubscribe must keep the live sequence-domain (epoch, sequence, recovery
    // counter) instead of letting the old retention timer clear a buffer we are about to reuse.
    this.cancelReplayCleanup(sessionId);

    clientSession.sessionId = sessionId;
    clientSession.subscriptions.add(`session/${sessionId}`);
    client.join(`session:${sessionId}`);
    this.streamService.initializeBuffer(sessionId);

    const cursor = classifySubscribeCursor(lastSequence, sequenceEpoch);

    const session = this.registry.get(sessionId);
    // A retry can inherit a latch grant that has yet to reach the terminal room.
    const pendingInitialAuthority =
      clientSession.terminalAttaches.get(sessionId)?.pendingInitialAuthority;
    const attach: TerminalAttachAttempt = {
      pendingInitialAuthority: pendingInitialAuthority === session ? session : undefined,
    };
    clientSession.terminalAttaches.set(sessionId, attach);
    if (!session) {
      logger.warn({ sessionId }, 'No registry entry — using fallback seed path');
      const decision = this.resolveSubscribeReplay(sessionId, cursor);
      this.emitSubscribed(
        client,
        sessionId,
        decision.cursorSnapshot.currentSequence,
        decision.replayStatus,
        decision.cursorSnapshot.sequenceEpoch,
      );
      clientSession.subscriptions.add(`terminal/${sessionId}`);
      client.join(`terminal:${sessionId}`);
      this.streamService.resumeRetention(sessionId);
      await this.applySubscribeReplay(client, sessionId, cursor, decision, cols, rows, false);
      return;
    }

    session.recordSubscribeDimensions(client.id, { cols, rows });
    const isCurrentSubscribe = () => this.isCurrentAttach(client.id, sessionId, attach, session);

    const target = { name: session.tmuxSessionName };
    let presence = await this.terminalIO.checkSession(target);
    // The client does not subscribe again by itself, so a refusal would leave an empty terminal.
    while (presence === 'unknown' && isCurrentSubscribe()) {
      logger.warn({ sessionId, clientId: client.id }, 'No clear tmux answer — subscribe waits');
      await new Promise<void>((resolve) => setTimeout(resolve, TMUX_RECHECK_MS).unref());
      if (isCurrentSubscribe()) presence = await this.terminalIO.checkSession(target);
    }
    if (!isCurrentSubscribe()) return;
    if (presence === 'gone') {
      await this.handleDeadTmuxSession(sessionId, client);
      return;
    }

    const startedPty = await this.ensurePtyStreaming(
      sessionId,
      session.tmuxSessionName,
      session.getReportedDimensions(client.id),
    );
    if (!isCurrentSubscribe()) {
      if (startedPty && this.registry.get(sessionId) === session) {
        this.applyPtyDimensions(session, session.getAuthorityDimensions());
      }
      return;
    }

    // A seed attach reseeds from a fresh capture (first attach, or an invalid/malformed cursor).
    const isSeedAttach = cursor.kind === 'first-attach' || cursor.kind === 'invalid';
    const initialDimensions = session.claimInitialAuthority(client.id);
    if (initialDimensions) attach.pendingInitialAuthority = session;
    const wonInitialAuthority = attach.pendingInitialAuthority === session;
    this.applyPtyDimensions(session, initialDimensions ?? session.getAuthorityDimensions());
    if (wonInitialAuthority && isSeedAttach) {
      await new Promise((r) => setTimeout(r, this.seedSettleMs));
      if (!isCurrentSubscribe()) return;
    }

    // Resolve the replay AFTER the settle so the ack's epoch + sequence and the replay decision come
    // from one post-settle read of the live domain.
    const decision = this.resolveSubscribeReplay(sessionId, cursor);

    this.emitSubscribed(
      client,
      sessionId,
      decision.cursorSnapshot.currentSequence,
      decision.replayStatus,
      decision.cursorSnapshot.sequenceEpoch,
      session.lifetimeId,
    );
    clientSession.subscriptions.add(`terminal/${sessionId}`);
    client.join(`terminal:${sessionId}`);

    this.wireFrameListener(sessionId);
    // Forward the latched grant now that the listener is wired and the socket has joined
    // terminal:<id>. subscribe() below no-ops its own grant for the winner (authority already
    // set), so this is the sole focus_changed for an initial latch grant.
    if (wonInitialAuthority) {
      attach.pendingInitialAuthority = undefined;
      session.notifyInitialAuthority(client.id);
    }
    this.applyPtyDimensions(session, session.subscribe(client.id));
    this.streamService.resumeRetention(sessionId);

    await this.applySubscribeReplay(client, sessionId, cursor, decision, cols, rows, true);
  }

  /**
   * Resolve the `subscribed` ack fields and the replay decision from ONE atomic read of the live
   * domain. A domain-scoped cursor is classified epoch-aware (same domain → replay by number, a
   * retired domain → gap); a legacy bare-sequence cursor is a deterministic gap; first attach and an
   * invalid cursor reseed.
   */
  private resolveSubscribeReplay(
    sessionId: string,
    cursor: SubscribeCursor,
  ): {
    replayStatus: SubscribedPayload['replayStatus'];
    cursorSnapshot: SequenceCursor;
    replay?: ReconnectReplayResult;
  } {
    switch (cursor.kind) {
      case 'cursor': {
        const replay = this.streamService.getReconnectReplay(sessionId, cursor.cursor);
        return {
          replayStatus: replay.status,
          cursorSnapshot: {
            sequenceEpoch: replay.sequenceEpoch,
            currentSequence: replay.currentSequence,
          },
          replay,
        };
      }
      case 'legacy-gap':
        return { replayStatus: 'gap', cursorSnapshot: this.streamService.sampleCursor(sessionId) };
      case 'first-attach':
      case 'invalid':
        return { replayStatus: 'seed', cursorSnapshot: this.streamService.sampleCursor(sessionId) };
    }
  }

  /** Deliver the seed / covered replay / resync for a classified subscribe, after the ack. */
  private async applySubscribeReplay(
    client: Socket,
    sessionId: string,
    cursor: SubscribeCursor,
    decision: { cursorSnapshot: SequenceCursor; replay?: ReconnectReplayResult },
    cols: number | undefined,
    rows: number | undefined,
    restoreViewportOnCovered: boolean,
  ): Promise<void> {
    switch (cursor.kind) {
      case 'first-attach':
      case 'invalid':
        // An invalid (malformed) cursor reseeds exactly like a first attach.
        if (cursor.kind === 'invalid') {
          logger.warn({ sessionId, clientId: client.id }, 'Invalid subscribe cursor — reseeding');
        }
        await this.emitTargetedSeed(client, sessionId, cols, rows);
        return;
      case 'legacy-gap':
        await this.emitReplayResync(
          client,
          sessionId,
          cursor.sequence,
          { status: 'gap', currentSequence: decision.cursorSnapshot.currentSequence },
          cols,
          rows,
        );
        return;
      case 'cursor': {
        const replay = decision.replay;
        if (!replay) return;
        if (replay.status === 'covered') {
          for (const frame of replay.frames) this.enqueueLiveOrRecover(client, sessionId, frame);
          // NO-SEED / post-restart attach: there is no client-side seed window to discard a
          // redraw, so restore alt-screen + mouse modes now — sequenced AFTER ensurePtyStreaming
          // so triggerRedraw isn't a no-op on a freshly-rehydrated PTY. The seeded first attach
          // instead requests this from the client post-seed (terminal:restore_viewport_modes).
          if (restoreViewportOnCovered) this.maybeRestoreViewportModes(sessionId);
        } else {
          await this.emitReplayResync(
            client,
            sessionId,
            cursor.cursor.sequence,
            replay,
            cols,
            rows,
          );
        }
        return;
      }
    }
  }

  /**
   * Emit the validated `subscribed` acknowledgement for both the normal and fallback
   * attach paths. `historyRefreshable` is the immutable provider refresh capability
   * (line-oriented providers can reload primary-buffer history; alternate-screen TUIs
   * cannot) — published here, separate from the per-snapshot `hasHistory` on seeds.
   */
  private emitSubscribed(
    client: Socket,
    sessionId: string,
    currentSequence: number,
    replayStatus: SubscribedPayload['replayStatus'],
    sequenceEpoch: string,
    terminalLifetimeId?: string,
  ): void {
    const payload = SubscribedPayloadSchema.parse({
      sessionId,
      ...(terminalLifetimeId && { terminalLifetimeId }),
      currentSequence,
      sequenceEpoch,
      replayStatus,
      historyRefreshable: !this.sessionTerminalRuntime.getDescriptor(sessionId).usesAlternateScreen,
    });
    client.emit('message', createEnvelope(`terminal/${sessionId}`, 'subscribed', payload));
  }

  private async emitReplayResync(
    client: Socket,
    sessionId: string,
    requestedSequence: number,
    replay: {
      status: 'gap';
      currentSequence: number;
      earliestAvailableSequence?: number;
    },
    cols?: number,
    rows?: number,
  ): Promise<void> {
    client.emit(
      'message',
      createEnvelope(`terminal/${sessionId}`, 'resync_required', {
        sessionId,
        requestedSequence,
        currentSequence: replay.currentSequence,
        earliestAvailableSequence: replay.earliestAvailableSequence,
      }),
    );

    await this.startRecovery(client, sessionId, cols, rows);
  }

  private async emitTargetedSeed(
    client: Socket,
    sessionId: string,
    cols?: number,
    rows?: number,
  ): Promise<void> {
    const { maxBytes } = this.seedService.resolveSeedingConfig();
    const recoveryKey = this.recoveryKey(client.id, sessionId);
    const seedAttempt = Symbol();
    const attach = this.clientSessions.get(client.id)?.terminalAttaches.get(sessionId);
    const isCurrentAttempt = () => {
      const clientSession = this.clientSessions.get(client.id);
      return (
        this.targetedSeedAttempts.get(recoveryKey) === seedAttempt &&
        clientSession?.terminalAttaches.get(sessionId) === attach &&
        clientSession?.subscriptions.has(`terminal/${sessionId}`)
      );
    };
    this.targetedSeedAttempts.set(recoveryKey, seedAttempt);
    let failedAdmission: TerminalSendAdmissionResult | undefined;
    let captureFailed = false;
    let capturedSequence: number | undefined;
    try {
      const result = await this.seedService.emitSeedToClient({
        deliver: (envelope) => {
          if (!isCurrentAttempt() || this.recoveries.has(recoveryKey)) {
            return TerminalSeedDelivery.Abort;
          }
          const admission = this.sendScheduler.enqueueRecovery(client, envelope);
          if (admission === TerminalSendAdmission.Accepted) {
            if (capturedSequence !== undefined && isLastSeedChunk(envelope)) {
              this.replayAfterSeed(client, sessionId, capturedSequence);
            }
            return TerminalSeedDelivery.Continue;
          }
          failedAdmission ??= admission;
          return TerminalSeedDelivery.Abort;
        },
        sessionId,
        maxBytes,
        cols,
        rows,
        // A successful empty first capture must still complete the client's seed attempt:
        // allowEmpty routes it to a non-writing `seed_empty` carrying this baseline sequence.
        allowEmpty: true,
        onCapturedSequence: (sequence) => {
          capturedSequence = sequence;
        },
        getCurrentSequence: () => this.streamService.getCurrentSequence(sessionId),
      });
      captureFailed = result === 'capture_failed';
    } catch (error) {
      captureFailed = true;
      logger.error({ sessionId, clientId: client.id, error }, 'Targeted terminal seed failed');
    }

    const shouldRecover = (captureFailed || failedAdmission) && isCurrentAttempt();
    if (this.targetedSeedAttempts.get(recoveryKey) === seedAttempt) {
      this.targetedSeedAttempts.delete(recoveryKey);
    }
    if (!shouldRecover) return;

    logger.warn(
      { sessionId, clientId: client.id, failedAdmission, captureFailed },
      'Initial targeted seed failed; starting bounded recovery',
    );
    await this.startRecovery(client, sessionId, cols, rows);
  }

  /**
   * The browser resets its screen for the seed, so the output that reached it since the capture
   * is gone there. Call this in the same synchronous step as the last seed chunk:
   * later live output must not get before these frames.
   */
  private replayAfterSeed(client: Socket, sessionId: string, capturedSequence: number): void {
    const replay = this.streamService.getFramesSince(sessionId, capturedSequence);
    if (replay.status === 'gap') {
      void this.startRecovery(client, sessionId);
      return;
    }
    for (const frame of replay.frames) this.enqueueLiveOrRecover(client, sessionId, frame);
  }

  @SubscribeMessage('terminal:resync_request')
  async handleResyncRequest(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: unknown,
  ): Promise<void> {
    const parsed = TerminalResyncRequestPayloadSchema.safeParse(payload);
    if (!parsed.success) return;
    const { sessionId } = parsed.data;
    const clientSession = this.clientSessions.get(client.id);
    if (!clientSession?.subscriptions.has(`terminal/${sessionId}`)) return;
    await this.startRecovery(client, sessionId);
  }

  @SubscribeMessage('terminal:resync_abort')
  handleResyncAbort(@ConnectedSocket() client: Socket, @MessageBody() payload: unknown): boolean {
    const parsed = TerminalResyncAbortPayloadSchema.safeParse(payload);
    if (!parsed.success) return false;
    const { sessionId, sequenceEpoch, recoveryEpoch } = parsed.data;
    const key = this.recoveryKey(client.id, sessionId);
    const state = this.recoveries.get(key);
    // Require the (sequenceEpoch, recoveryEpoch) pair to match the live recovery: an abort carrying
    // a retired domain's epoch — or none — cannot cancel a recovery that now belongs to a fresh
    // domain. `isCurrentRecovery` also rejects the case where the pair still matches a lingering
    // old-domain state but the stream epoch has already moved on, so the abort cannot remove the new
    // domain's lane.
    if (
      !state ||
      !this.isCurrentRecovery(state) ||
      state.phase !== 'seeding' ||
      state.sequenceEpoch !== sequenceEpoch ||
      state.recoveryEpoch !== recoveryEpoch
    ) {
      return false;
    }

    this.recoveries.delete(key);
    this.sendScheduler.removeLane(client.id, sessionId);
    return true;
  }

  @SubscribeMessage('terminal:resync_complete')
  handleResyncComplete(@ConnectedSocket() client: Socket, @MessageBody() payload: unknown): void {
    const parsed = TerminalResyncCompletePayloadSchema.safeParse(payload);
    if (!parsed.success) return;
    const completion = parsed.data;
    const state = this.recoveries.get(this.recoveryKey(client.id, completion.sessionId));
    // Require the full (sequenceEpoch, recoveryEpoch, capturedSequence) triple to match the live
    // recovery so an old-domain completion cannot finalize recovery in a new domain.
    // `isCurrentRecovery` additionally rejects a completion whose pair still matches a lingering
    // old-domain state after the stream epoch has moved on, so it cannot synchronize the new lane.
    if (
      !state ||
      !this.isCurrentRecovery(state) ||
      state.phase !== 'seeding' ||
      state.sequenceEpoch !== completion.sequenceEpoch ||
      state.recoveryEpoch !== completion.recoveryEpoch ||
      state.capturedSequence !== completion.capturedSequence
    ) {
      return;
    }

    state.phase = 'tail-catch-up';
    this.deliverCoveredTail(client, state, completion.capturedSequence);
  }

  private async startRecovery(
    client: Socket,
    sessionId: string,
    cols?: number,
    rows?: number,
  ): Promise<void> {
    const key = this.recoveryKey(client.id, sessionId);
    this.targetedSeedAttempts.delete(key);
    if (this.recoveries.has(key)) return;
    await this.launchRecovery(client, sessionId, cols, rows);
  }

  private enqueueLiveOrRecover(
    client: Socket,
    sessionId: string,
    envelope: Parameters<TerminalSendSchedulerService['enqueueLive']>[1],
  ): void {
    const admission = this.sendScheduler.enqueueLive(client, envelope);
    if (admission === TerminalSendAdmission.NewlyDesynchronized) {
      void this.startRecovery(client, sessionId);
    }
  }

  private async launchRecovery(
    client: Socket,
    sessionId: string,
    cols?: number,
    rows?: number,
    replacementAttempt: number = 0,
  ): Promise<void> {
    // A retired terminal has no capture source. A recovery for it cannot succeed, and its failure
    // closes the socket that the other consumers of this connection share. Each entry to a
    // recovery (subscribe gap, failed ordinary seed, client request, replacement) comes through here.
    if (!this.seedService.hasCaptureSource(sessionId)) {
      logger.warn(
        { clientId: client.id, sessionId },
        'Terminal has no capture source; recovery not started',
      );
      return;
    }

    // The recovery counter lives in the FrameBuffer, so it survives a quick stop→restore (same
    // domain: A/6 → A/7) and resets only when a new domain is minted (B/1). Sample the domain epoch
    // atomically with allocating the counter — both read/mutate the same live buffer.
    const sequenceEpoch = this.streamService.sampleCursor(sessionId).sequenceEpoch;
    const recoveryEpoch = this.streamService.nextRecoveryCounter(sessionId);
    const state: TerminalRecoveryState = {
      socketId: client.id,
      sessionId,
      sequenceEpoch,
      recoveryEpoch,
      phase: 'seeding',
      replacementAttempt,
    };
    this.recoveries.set(this.recoveryKey(client.id, sessionId), state);
    if (!this.sendScheduler.beginRecovery(client, sessionId, recoveryEpoch)) {
      this.disconnectUnrecoverableRecovery(client, state, 'recovery_begin_rejected');
      return;
    }

    const { maxBytes } = this.seedService.resolveSeedingConfig();
    let admissionFailed = false;
    try {
      const watermark = await this.seedService.emitSeedToClient({
        deliver: (envelope) => {
          if (!this.isCurrentRecovery(state)) return TerminalSeedDelivery.Abort;
          const admission = this.sendScheduler.enqueueRecovery(client, envelope);
          if (admission !== TerminalSendAdmission.Accepted) {
            admissionFailed = true;
            return TerminalSeedDelivery.Abort;
          }
          return TerminalSeedDelivery.Continue;
        },
        sessionId,
        maxBytes,
        cols,
        rows,
        allowEmpty: true,
        recovery: {
          sequenceEpoch,
          recoveryEpoch,
          getCurrentSequence: () => this.streamService.getCurrentSequence(sessionId),
          onCapturedSequence: (capturedSequence) => {
            if (this.isCurrentRecovery(state)) state.capturedSequence = capturedSequence;
          },
        },
      });
      if (!this.isCurrentRecovery(state)) return;
      if (admissionFailed) {
        this.disconnectUnrecoverableRecovery(client, state, 'recovery_seed_admission_failed');
        return;
      }
      if (!watermark) {
        this.disconnectUnrecoverableRecovery(client, state, 'recovery_seed_capture_failed');
        return;
      }
      state.capturedSequence = watermark.capturedSequence;
    } catch (error) {
      logger.error(
        { sessionId, clientId: client.id, recoveryEpoch, error },
        'Targeted recovery seed failed',
      );
      this.disconnectUnrecoverableRecovery(client, state, 'recovery_seed_failed');
    }
  }

  private deliverCoveredTail(
    client: Socket,
    state: TerminalRecoveryState,
    afterSequence: number,
  ): void {
    if (!this.isCurrentRecovery(state)) return;
    const replay = this.streamService.getFramesSince(state.sessionId, afterSequence);
    if (replay.status === 'gap') {
      this.scheduleReplacementSeed(client, state);
      return;
    }

    if (replay.frames.length === 0) {
      this.finishRecovery(state);
      return;
    }

    for (let index = 0; index < replay.frames.length; index += 1) {
      const isLast = index === replay.frames.length - 1;
      const admission = this.sendScheduler.enqueueRecovery(
        client,
        replay.frames[index],
        isLast ? () => this.deliverCoveredTail(client, state, replay.currentSequence) : undefined,
      );
      if (admission !== TerminalSendAdmission.Accepted) {
        this.disconnectUnrecoverableRecovery(client, state, 'recovery_tail_admission_failed');
        return;
      }
    }
  }

  private scheduleReplacementSeed(client: Socket, state: TerminalRecoveryState): void {
    if (!this.isCurrentRecovery(state) || state.phase === 'replacing') return;
    if (state.replacementAttempt >= 1) {
      this.disconnectUnrecoverableRecovery(client, state, 'recovery_tail_gap_repeated');
      return;
    }
    state.phase = 'replacing';
    void this.launchRecovery(client, state.sessionId, undefined, undefined, 1);
  }

  private disconnectUnrecoverableRecovery(
    client: Socket,
    state: TerminalRecoveryState,
    reason: string,
  ): void {
    if (!this.isCurrentRecovery(state)) return;
    logger.warn(
      {
        clientId: client.id,
        sessionId: state.sessionId,
        recoveryEpoch: state.recoveryEpoch,
        reason,
      },
      'Terminal recovery failed closed; disconnecting affected socket',
    );
    this.recoveries.delete(this.recoveryKey(state.socketId, state.sessionId));
    client.conn.close();
    this.releaseClientSession(client.id);
  }

  private finishRecovery(state: TerminalRecoveryState): void {
    if (!this.isCurrentRecovery(state)) return;
    this.sendScheduler.markSynchronized(state.socketId, state.sessionId, state.recoveryEpoch);
    this.recoveries.delete(this.recoveryKey(state.socketId, state.sessionId));
  }

  private isCurrentRecovery(state: TerminalRecoveryState): boolean {
    // Map identity alone is not enough: a recovery started before a domain reset (e.g. a stopped
    // session's delayed replay-buffer expiry) can linger in the map after its sequence-domain is
    // retired. Every continuation must also confirm the stream's CURRENT epoch still equals the
    // recovery's, so an old-domain seed/tail/callback cannot enqueue frames, synchronize, or cancel a
    // lane in the new domain. A cleared buffer reports `undefined`, which never matches.
    return (
      this.recoveries.get(this.recoveryKey(state.socketId, state.sessionId)) === state &&
      this.streamService.getSequenceEpoch(state.sessionId) === state.sequenceEpoch
    );
  }

  /**
   * True while `attach` is the client's current attach attempt for the session and the registry
   * still holds `session`. An attach attempt belongs to one client session, so its identity also
   * proves that the client session is the same. Check it after each await of an attach or resize.
   */
  private isCurrentAttach(
    clientId: string,
    sessionId: string,
    attach: TerminalAttachAttempt,
    session: TerminalSession,
  ): boolean {
    return (
      this.clientSessions.get(clientId)?.terminalAttaches.get(sessionId) === attach &&
      this.registry.get(sessionId) === session
    );
  }

  private recoveryKey(socketId: string, sessionId: string): string {
    return `${socketId}:${sessionId}`;
  }

  @SubscribeMessage('events:subscribe')
  handleEventsSubscribe(@ConnectedSocket() client: Socket) {
    const cs = this.clientSessions.get(client.id);
    if (!cs) return;
    cs.subscriptions.add('events');
    client.join('events');
    logger.debug({ clientId: client.id }, 'Subscribed to events');
  }

  @SubscribeMessage('terminal:unsubscribe')
  handleUnsubscribe(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { sessionId: string },
  ) {
    const { sessionId } = payload;
    const cs = this.clientSessions.get(client.id);
    if (!cs) return;

    cs.subscriptions.delete(`terminal/${sessionId}`);
    cs.subscriptions.delete(`session/${sessionId}`);
    cs.terminalAttaches.delete(sessionId);
    client.leave(`terminal:${sessionId}`);
    client.leave(`session:${sessionId}`);

    const session = this.registry.get(sessionId);
    if (session) this.applyPtyDimensions(session, session.unsubscribe(client.id));
    const recoveryKey = this.recoveryKey(client.id, sessionId);
    this.recoveries.delete(recoveryKey);
    this.targetedSeedAttempts.delete(recoveryKey);
    this.sendScheduler.removeLane(client.id, sessionId);
  }

  // ── Theme sync ─────────────────────────────────────────────────────

  @SubscribeMessage('terminal:theme')
  async handleTheme(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { foregroundHex: string; backgroundHex: string },
  ): Promise<void> {
    const cs = this.clientSessions.get(client.id);
    if (!cs) return;

    const { foregroundHex, backgroundHex } = payload ?? {};
    if (!THEME_HEX_RE.test(foregroundHex) || !THEME_HEX_RE.test(backgroundHex)) {
      throw new WsException(
        'Invalid terminal:theme payload: foregroundHex and backgroundHex must be strict #RRGGBB hex',
      );
    }

    // V1: any subscribed client may set theme; last-writer-wins across multiple clients.
    const subscribedSessionIds = [...cs.subscriptions]
      .filter((s) => s.startsWith('terminal/'))
      .map((s) => s.slice('terminal/'.length));

    for (const sessionId of subscribedSessionIds) {
      const session = this.registry.get(sessionId);
      if (!session) continue;

      const cached = this.themeCache.get(sessionId);
      if (cached?.foregroundHex === foregroundHex && cached?.backgroundHex === backgroundHex) {
        logger.debug({ sessionId }, 'terminal_theme_skipped_unchanged');
        continue;
      }

      try {
        await this.terminalIO.applyWindowTheme(
          { name: session.tmuxSessionName },
          foregroundHex,
          backgroundHex,
        );
        this.themeCache.set(sessionId, { foregroundHex, backgroundHex });
        logger.debug({ sessionId }, 'terminal_theme_applied');
        // Gate the SIGWINCH redraw jiggle on the provider's alt-screen policy. A non-alt-screen
        // Ink TUI (claude/codex) repaints its transcript tail into scrollback at the resized
        // geometry, baking duplicated history. tmux window style + the dedup cache stay ungated
        // for every provider — only the jiggle is skipped (mirrors maybeRestoreViewportModes).
        if (this.sessionTerminalRuntime.getDescriptor(sessionId).usesAlternateScreen) {
          void this.ptyService.triggerRedraw(sessionId);
        } else {
          logger.debug({ sessionId }, 'terminal_theme_redraw_skipped_non_altscreen');
        }
      } catch (error) {
        logger.debug({ sessionId, error: String(error) }, 'terminal_theme_apply_failed');
      }
    }
  }

  // ── Focus / Resize / Input ──────────────────────────────────────────

  @SubscribeMessage('terminal:focus')
  handleFocus(@ConnectedSocket() client: Socket, @MessageBody() payload: { sessionId: string }) {
    const session = this.registry.get(payload.sessionId);
    if (!session) return;
    if (!session.hasSubscriber(client.id)) {
      logger.warn(
        { sessionId: payload.sessionId, clientId: client.id, reason: 'not_subscriber' },
        'Focus rejected',
      );
      return;
    }
    this.applyPtyDimensions(session, session.claimAuthority(client.id));
  }

  @SubscribeMessage('terminal:resize')
  async handleResize(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { sessionId: string; rows: number; cols: number },
  ) {
    const { sessionId, rows, cols } = payload;
    const clientSession = this.clientSessions.get(client.id);
    const attach = clientSession?.terminalAttaches.get(sessionId);
    const session = this.registry.get(sessionId);
    if (!clientSession || !attach || !session?.resize(client.id, { cols, rows })) return;

    const presence = await this.terminalIO.checkSession({ name: session.tmuxSessionName });
    if (
      !this.isCurrentAttach(client.id, sessionId, attach, session) ||
      !session.hasSubscriber(client.id)
    )
      return;
    if (presence === 'gone') {
      await this.handleDeadTmuxSession(sessionId, client);
      return;
    }

    // Without a clear answer, resize as well: this changes only the local PTY.
    this.applyPtyDimensions(session, session.getAuthorityDimensions());
  }

  @SubscribeMessage('terminal:image-begin')
  async handleImageBegin(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: unknown,
  ): Promise<ImagePasteAck> {
    return this.imageInput.begin(client.id, payload, (sessionId, admit) =>
      this.enqueueInput(sessionId, admit),
    );
  }

  @SubscribeMessage('terminal:image-end')
  handleImageEnd(@ConnectedSocket() client: Socket, @MessageBody() payload: unknown): void {
    this.imageInput.end(client.id, payload);
  }

  @SubscribeMessage('terminal:input')
  async handleInput(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: TerminalInputPayload,
  ): Promise<void | TerminalPromptPasteAck | ImagePasteAck | FormSendAck> {
    const { sessionId } = payload;
    if (payload.kind === undefined && payload.ttyMode === true) {
      const { data } = payload;
      if (typeof data !== 'string') throw new WsException('Invalid TTY input');
      // Authority can move while earlier input waits. Bind accepted keys to this session now.
      const session = this.admitInput(client, sessionId, data);
      if (!session) return;
      const { disposedSignal } = session;
      return this.enqueueInput(sessionId, async (retired) => {
        if (retired || disposedSignal.aborted) return;
        if (data.includes('\0')) throw new WsException('Invalid TTY input');
        try {
          await this.processKeys(client, session, data, disposedSignal);
        } catch {
          if (!disposedSignal.aborted) throw new WsException('TTY input failed');
        }
      });
    }
    const formSend =
      payload.kind === 'form-send'
        ? this.imageInput.prepareFormSend(client.id, payload)
        : undefined;
    return this.enqueueInput(sessionId, async (retired) => {
      if (retired) {
        if (payload.kind === 'form-send')
          return {
            sendId: payload.sendId,
            status: payload.resume ? 'inspect' : 'rejected',
            confirmedSegments: 0,
            acknowledgedImages: 0,
          } satisfies FormSendAck;
        if (payload.kind === 'image-paste')
          return {
            gestureId: payload.gestureId,
            index: payload.index,
            status: 'stale',
          } satisfies ImagePasteAck;
        return payload.kind === 'prompt-paste' || payload.kind === 'form-text'
          ? this.promptPasteFailure(payload.requestId, 'UNKNOWN_SESSION')
          : undefined;
      }
      return payload.kind === 'form-send' ? formSend!() : this.processInput(client, payload);
    });
  }

  private enqueueInput<T>(
    sessionId: string,
    operation: (retired: boolean) => T | Promise<T>,
  ): Promise<T> {
    const queue = this.inputQueues.get(sessionId) ?? { retired: false };
    this.inputQueues.set(sessionId, queue);
    const run = async () => operation(queue.retired);
    // Serialize before liveness and prompt activation, not just at the pane write.
    const result = queue.tail ? queue.tail.then(run) : Promise.resolve(run());
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    queue.tail = tail;
    void tail.then(() => {
      if (this.inputQueues.get(sessionId) === queue && queue.tail === tail) {
        this.inputQueues.delete(sessionId);
      }
    });
    return result;
  }

  private async processInput(
    client: Socket,
    payload: Exclude<TerminalInputPayload, FormSendInput>,
  ): Promise<void | TerminalPromptPasteAck | ImagePasteAck> {
    if (payload.kind === 'image-paste') return this.imageInput.paste(client.id, payload);
    if (payload.kind === 'prompt-paste' || payload.kind === 'form-text') {
      return this.handleAcknowledgedInput(client, payload);
    }

    const session = this.admitInput(client, payload.sessionId, payload.data);
    if (session) await this.processKeys(client, session, payload.data);
  }

  private admitInput(client: Socket, sessionId: string, data: string): TerminalSession | undefined {
    const session = this.registry.get(sessionId);
    if (!session) {
      logger.warn({ sessionId }, 'Input for unknown session');
      return;
    }

    if (!session.hasSubscriber(client.id)) {
      logger.warn({ sessionId, clientId: client.id, reason: 'not_subscriber' }, 'Input rejected');
      return;
    }

    if (session.getAuthority() !== client.id) {
      logger.warn({ sessionId, clientId: client.id, reason: 'not_authority' }, 'Input rejected');
      return;
    }

    this.trackInputRate(client.id, sessionId, data.length);
    return session;
  }

  private async processKeys(
    client: Socket,
    session: TerminalSession,
    data: string,
    ttyLifetime?: AbortSignal,
  ): Promise<void> {
    const { sessionId } = session;
    const target = { name: session.tmuxSessionName };
    const expectedGeneration = this.humanPromptInput.observe(session.tmuxSessionName);
    const providerName =
      data === '\x03' ? this.sessionTerminalRuntime.getProviderNameAtLaunch(sessionId) : null;

    let presence: SessionPresence;
    if (ttyLifetime) {
      const exists = await this.terminalIO.ttySessionExists(target, ttyLifetime);
      ttyLifetime.throwIfAborted();
      presence = exists ? 'alive' : 'gone';
    } else {
      presence = await this.terminalIO.checkSession(target);
    }
    if (presence === 'unknown') {
      logger.warn({ sessionId }, 'No clear tmux answer — input not sent');
      return;
    }
    if (presence === 'gone') {
      await this.handleDeadTmuxSession(sessionId, client);
      return;
    }

    if (isControlKey(data)) {
      const tmuxKeys = toTmuxKeys(data);
      await this.humanPromptInput.run(
        session,
        {
          kind: 'control',
          tmuxKey: tmuxKeys[0]!,
          expectedGeneration,
          providerName,
          signal: ttyLifetime,
        },
        () =>
          ttyLifetime
            ? this.terminalIO.sendControl(target, tmuxKeys, ttyLifetime)
            : this.terminalIO.sendControl(target, tmuxKeys),
      );
    } else if (ttyLifetime) {
      await this.humanPromptInput.run(
        session,
        hasPrintableTerminalInput(data)
          ? {
              kind: 'text',
              characterCount: countPlainTerminalInputCharacters(data) ?? undefined,
              signal: ttyLifetime,
            }
          : {
              kind: 'control',
              tmuxKey: 'Unknown',
              expectedGeneration,
              providerName,
              signal: ttyLifetime,
            },
        () => this.terminalIO.sendLiteralText(target, data, ttyLifetime),
      );
    } else {
      try {
        await this.humanPromptInput.run(session, { kind: 'submit-text' }, () =>
          this.terminalIO.deliverImmediate(target, data, {
            humanPrompt: true,
            refuseOpenPrompt: true,
            bracketed: true,
            requireForegroundProgram: false,
          }),
        );
      } catch (error) {
        logger.warn({ sessionId, error: String(error) }, 'deliverImmediate failed');
        return;
      }
    }
  }

  private handleAcknowledgedInput(
    client: Socket,
    rawPayload: TerminalAcknowledgedInput,
  ): Promise<TerminalPromptPasteAck> {
    const parsed = TerminalAcknowledgedInputSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return Promise.resolve({
        ok: false,
        code: 'INVALID_REQUEST',
        requestId:
          typeof (rawPayload as { requestId?: unknown }).requestId === 'string'
            ? rawPayload.requestId
            : '',
      });
    }

    const payload = parsed.data;
    const session = this.registry.get(payload.sessionId);
    if (!session) {
      return Promise.resolve(this.promptPasteFailure(payload.requestId, 'UNKNOWN_SESSION'));
    }
    if (!session.hasSubscriber(client.id)) {
      return Promise.resolve(this.promptPasteFailure(payload.requestId, 'NOT_SUBSCRIBER'));
    }
    if (session.getAuthority() !== client.id) {
      return Promise.resolve(this.promptPasteFailure(payload.requestId, 'NOT_AUTHORITY'));
    }

    this.trackInputRate(client.id, payload.sessionId, payload.data.length);

    const fingerprint = createHash('sha256')
      .update(`${payload.kind}:${payload.data}`, 'utf8')
      .digest('hex');
    const requests = this.getPromptPasteRequests(payload.sessionId);
    this.pruneExpiredPromptPastes(payload.sessionId, requests);

    const existing = requests.get(payload.requestId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return Promise.resolve(this.promptPasteFailure(payload.requestId, 'REQUEST_CONFLICT'));
      }
      return existing.kind === 'pending' ? existing.promise : Promise.resolve(existing.outcome);
    }

    if (requests.size >= PROMPT_PASTE_MAX_REQUESTS_PER_SESSION) {
      return Promise.resolve(this.promptPasteFailure(payload.requestId, 'BUSY'));
    }

    let settle!: (outcome: TerminalPromptPasteAck) => void;
    const promise = new Promise<TerminalPromptPasteAck>((resolve) => {
      settle = resolve;
    });
    const pending: PromptPastePending = {
      kind: 'pending',
      sessionId: payload.sessionId,
      requestId: payload.requestId,
      fingerprint,
      promise,
    };

    // Publish the single-flight promise before checkSession/delivery reaches its first await.
    requests.set(payload.requestId, pending);
    void this.deliverAcknowledgedInput(session, client, payload).then((outcome) => {
      const current = requests.get(payload.requestId);
      if (current === pending) {
        const expiresAt = Date.now() + PROMPT_PASTE_RETRY_WINDOW_MS;
        requests.set(payload.requestId, {
          kind: 'tombstone',
          sessionId: payload.sessionId,
          requestId: payload.requestId,
          fingerprint,
          outcome,
          expiresAt,
        });
        this.schedulePromptPasteExpiry(payload.sessionId, payload.requestId, expiresAt);
      }
      settle(outcome);
    });

    return promise;
  }

  private async deliverAcknowledgedInput(
    session: TerminalSession,
    client: Socket,
    payload: TerminalAcknowledgedInput,
  ): Promise<TerminalPromptPasteAck> {
    try {
      const target = { name: session.tmuxSessionName };
      const presence = await this.terminalIO.checkSession(target);
      if (presence !== 'alive') {
        if (presence === 'gone') await this.handleDeadTmuxSession(payload.sessionId, client);
        return this.promptPasteFailure(payload.requestId, 'TMUX_UNAVAILABLE');
      }

      const submit = payload.kind === 'form-text';
      const { confirmed } = await this.humanPromptInput.run(
        session,
        { kind: submit ? 'submit-text' : 'paste' },
        () =>
          this.terminalIO.deliverImmediate(target, payload.data, {
            humanPrompt: true,
            bracketed: true,
            ...(submit ? { refuseOpenPrompt: true } : { submitKeys: [] }),
            requireForegroundProgram: false,
          }),
      );
      return confirmed
        ? { ok: true, code: 'OK', requestId: payload.requestId }
        : this.promptPasteFailure(payload.requestId, 'DELIVERY_ERROR');
    } catch (error) {
      logger.warn(
        {
          sessionId: payload.sessionId,
          requestId: payload.requestId,
          kind: payload.kind,
          error: String(error),
        },
        'Acknowledged input delivery failed',
      );
      return this.promptPasteFailure(
        payload.requestId,
        error instanceof PromptNotClearError ? 'PROMPT_NOT_CLEAR' : 'DELIVERY_ERROR',
      );
    }
  }

  private promptPasteFailure(
    requestId: string,
    code: Exclude<TerminalPromptPasteAck, { ok: true }>['code'],
  ): TerminalPromptPasteAck {
    return { ok: false, code, requestId };
  }

  private getPromptPasteRequests(sessionId: string): Map<string, PromptPasteLedgerEntry> {
    const existing = this.promptPasteLedger.get(sessionId);
    if (existing) return existing;
    const requests = new Map<string, PromptPasteLedgerEntry>();
    this.promptPasteLedger.set(sessionId, requests);
    return requests;
  }

  private pruneExpiredPromptPastes(
    sessionId: string,
    requests: Map<string, PromptPasteLedgerEntry>,
  ): void {
    const now = Date.now();
    for (const [requestId, entry] of requests) {
      if (entry.kind === 'tombstone' && entry.expiresAt <= now) {
        requests.delete(requestId);
        const timerKey = this.promptPasteTimerKey(sessionId, requestId);
        const timer = this.promptPasteExpiryTimers.get(timerKey);
        if (timer) clearTimeout(timer);
        this.promptPasteExpiryTimers.delete(timerKey);
      }
    }
  }

  private schedulePromptPasteExpiry(sessionId: string, requestId: string, expiresAt: number): void {
    const timerKey = this.promptPasteTimerKey(sessionId, requestId);
    const existing = this.promptPasteExpiryTimers.get(timerKey);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(
      () => {
        this.promptPasteExpiryTimers.delete(timerKey);
        const requests = this.promptPasteLedger.get(sessionId);
        const entry = requests?.get(requestId);
        if (entry?.kind === 'tombstone' && entry.expiresAt <= Date.now()) {
          requests?.delete(requestId);
          if (requests?.size === 0) this.promptPasteLedger.delete(sessionId);
        }
      },
      Math.max(0, expiresAt - Date.now()),
    );
    timer.unref();
    this.promptPasteExpiryTimers.set(timerKey, timer);
  }

  private promptPasteTimerKey(sessionId: string, requestId: string): string {
    return `${sessionId}:${requestId}`;
  }

  @SubscribeMessage('terminal:request_full_history')
  async handleRequestFullHistory(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: { sessionId: string; maxLines?: number; correlationId?: string },
  ) {
    const { sessionId } = payload;

    // Validate the optional correlation token without disturbing the bespoke maxLines
    // error contract below; a malformed token is rejected rather than silently echoed.
    const correlationParse = FullHistoryRequestPayloadSchema.shape.correlationId.safeParse(
      payload.correlationId,
    );
    if (!correlationParse.success) {
      throw new WsException('correlationId must be a string');
    }
    const correlationId = correlationParse.data;

    let maxLines = 10000;
    if (payload.maxLines !== undefined && payload.maxLines !== null) {
      const parsed = Math.floor(Number(payload.maxLines));
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new WsException('maxLines must be a positive integer');
      }
      maxLines = parsed;
    }
    maxLines = Math.min(maxLines, this.settingsService.getScrollbackLines());

    const cs = this.clientSessions.get(client.id);
    if (!cs?.subscriptions.has(`terminal/${sessionId}`)) return;

    const session = this.registry.get(sessionId);
    if (!session) return;

    // Sample the domain epoch before capture; if it changes across the capture the
    // snapshot belongs to a retired domain and its lower `capturedSequence` would mislead the
    // client, so we drop the response rather than emit under the wrong (or new) epoch.
    const beforeEpoch = this.streamService.sampleCursor(sessionId).sequenceEpoch;

    const getCurrentSequence = () => this.streamService.getCurrentSequence(sessionId);
    const capture = await this.seedService.captureWithSequence(
      sessionId,
      session.tmuxSessionName,
      maxLines,
      getCurrentSequence,
    );
    const capturedSequence = capture?.sequence ?? getCurrentSequence();
    let history = capture?.output ?? '';
    history = normalizeLineEndings(stripFinalLineEnding(history));

    const { maxBytes } = this.seedService.resolveSeedingConfig();
    let hasHistory = false;
    if (Buffer.byteLength(history, 'utf-8') > maxBytes) {
      const { truncated, wasTruncated } = this.seedService.truncateToMaxBytes(history, maxBytes);
      history = truncated;
      hasHistory = wasTruncated;
    }

    const afterEpoch = this.streamService.sampleCursor(sessionId).sequenceEpoch;
    if (afterEpoch !== beforeEpoch) {
      logger.warn(
        { sessionId, beforeEpoch, afterEpoch },
        'Sequence domain changed during full_history capture; dropping response',
      );
      return;
    }

    client.emit(
      'message',
      createEnvelope(`terminal/${sessionId}`, 'full_history', {
        history,
        cursorX: capture?.cursor.x,
        cursorY: capture?.cursor.y,
        hasHistory,
        capturedSequence,
        // The (unchanged) domain this snapshot belongs to, so the client can accept a fresh
        // domain's lower `capturedSequence` instead of suppressing it against a stale baseline.
        sequenceEpoch: beforeEpoch,
        // Echo the request token so recovery can drop a response that arrives after the
        // request it belongs to was superseded.
        ...(correlationId !== undefined && { correlationId }),
      }),
    );
  }

  /**
   * Client-initiated, post-seed request to restore the terminal's viewport modes
   * (alt-screen + mouse-tracking). `capture-pane -e` replays visible cells but NOT DEC
   * private modes, and frames arriving DURING the client seed are discarded — so on a
   * seeded (re)connect into a full-screen TUI the modes are lost until something repaints.
   * The client fires this once its seed has settled; the server GATES it on the provider's
   * alt-screen policy (non-alt-screen providers no-op) and coalesces the resize jiggle.
   */
  @SubscribeMessage('terminal:restore_viewport_modes')
  handleRestoreViewportModes(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { sessionId: string },
  ) {
    const sessionId = payload?.sessionId;
    if (!sessionId) return;
    const cs = this.clientSessions.get(client.id);
    if (!cs?.subscriptions.has(`terminal/${sessionId}`)) return;
    this.maybeRestoreViewportModes(sessionId);
  }

  @SubscribeMessage('pong')
  handlePong(@ConnectedSocket() client: Socket) {
    const cs = this.clientSessions.get(client.id);
    if (cs) cs.lastHeartbeat = new Date();
  }

  // ── Broadcasts ──────────────────────────────────────────────────────

  broadcastTerminalData(sessionId: string, data: string): void {
    const session = this.registry.get(sessionId);
    if (!this.hasWebSubscribers(sessionId)) {
      session?.pushFrame(data);
      this.streamService.markDiscontinuous(sessionId);
      return;
    }

    this.streamService.resumeRetention(sessionId);
    const envelopes = this.streamService.addFrame(sessionId, data);
    for (const envelope of envelopes) {
      const chunk = (envelope.payload as { data: string }).data;
      session?.pushFrame(chunk);
      for (const clientSession of this.clientSessions.values()) {
        if (clientSession.subscriptions.has(`terminal/${sessionId}`)) {
          this.enqueueLiveOrRecover(clientSession.socket, sessionId, envelope);
        }
      }
    }
  }

  private hasWebSubscribers(sessionId: string): boolean {
    const session = this.registry.get(sessionId);
    if (session) return session.getSubscriberCount() > 0;
    for (const clientSession of this.clientSessions.values()) {
      if (clientSession.subscriptions.has(`terminal/${sessionId}`)) return true;
    }
    return false;
  }

  // ── Session lifecycle events ────────────────────────────────────────

  @OnCatalogEvent('session.crashed')
  handleSessionCrashed(payload: EventPayload<'session.crashed'>) {
    // Mirror handleDeadTmuxSession: without this the DB row stays 'running'
    // and the registry entry survives, blocking a later restore with
    // "TerminalSession already exists".
    this.sessionTerminalRuntime.retireConfirmedLoss(
      payload.sessionId,
      'tmux session lost (health check)',
      'crashed',
    );
    this.cleanupSessionLifecycle(payload.sessionId, {
      replayRetentionMs: 0,
      disposeTerminalState: true,
    });
    const ep: SessionStatePayload = {
      sessionId: payload.sessionId,
      status: 'crashed',
      message: 'Session unexpectedly terminated',
    };
    this.server
      .to(`session:${payload.sessionId}`)
      .emit('message', createEnvelope(`session/${payload.sessionId}`, 'state_change', ep));
  }

  @OnCatalogEvent('session.started')
  handleSessionStarted(payload: EventPayload<'session.started'>) {
    const ep: SessionStatePayload = {
      sessionId: payload.sessionId,
      status: 'started',
      message: 'Session started successfully',
    };
    this.server.emit('message', createEnvelope('sessions', 'started', ep));
  }

  @OnCatalogEvent('session.restored')
  handleSessionRestored(payload: EventPayload<'session.restored'>) {
    // Defense-in-depth: the restore pipeline already cancels the replay clear SYNCHRONOUSLY at its
    // true start (before the first buffer-producing await), which is the boundary that actually keeps
    // the live sequence-domain. This event fires only at pipeline Phase 9, far too late to be that
    // guarantee; the re-cancel here is a harmless idempotent backstop for any restore path that
    // reaches this handler without having gone through that seam.
    this.cancelReplayCleanup(payload.sessionId);

    if (!this.registry.get(payload.sessionId) && payload.tmuxSessionName) {
      try {
        this.registry.create(payload.sessionId, payload.tmuxSessionName, {
          normalizeCapturedLineEndings: true,
        });
        this.registry.bind(payload.sessionId, this.terminalIO);
      } catch {
        // Registry entry may already exist from a concurrent restore
      }
    }
    const ep: SessionStatePayload = {
      sessionId: payload.sessionId,
      status: 'started',
      message: 'Session restored successfully',
    };
    this.server.emit('message', createEnvelope('sessions', 'started', ep));

    // A view subscribes once per mount, and the restart replaced the registry entry it subscribed
    // to. Views attached before the restart are still in this room and must attach again.
    const restarted: SessionStatePayload = { sessionId: payload.sessionId, status: 'restarted' };
    this.server
      .to(`session:${payload.sessionId}`)
      .emit('message', createEnvelope(`session/${payload.sessionId}`, 'state_change', restarted));
  }

  @OnCatalogEvent('session.stopped')
  handleSessionStopped(payload: EventPayload<'session.stopped'>) {
    this.cleanupSessionLifecycle(payload.sessionId, {
      replayRetentionMs: STOPPED_REPLAY_RETENTION_MS,
      disposeTerminalState: false,
    });
    const ep: SessionStatePayload = {
      sessionId: payload.sessionId,
      status: 'ended',
      message: 'Session terminated',
    };
    this.server.emit('message', createEnvelope('sessions', 'stopped', ep));
  }

  /**
   * Ends a terminal that has no `sessions` row (see StandaloneTerminalService):
   * stops its PTY, drops its registry entry and replay, and tells attached views.
   */
  endStandaloneTerminal(sessionId: string, message: string): void {
    this.cleanupSessionLifecycle(sessionId, { replayRetentionMs: 0, disposeTerminalState: true });
    const ep: SessionStatePayload = { sessionId, status: 'ended', message };
    this.server
      ?.to(`session:${sessionId}`)
      .emit('message', createEnvelope(`session/${sessionId}`, 'state_change', ep));
  }

  // ── Heartbeat ───────────────────────────────────────────────────────

  private startHeartbeat(): void {
    this.heartbeatInterval = setInterval(() => {
      const now = new Date();
      this.clientSessions.forEach((cs, clientId) => {
        if (now.getTime() - cs.lastHeartbeat.getTime() > HEARTBEAT_TIMEOUT) {
          logger.warn({ clientId }, 'Client heartbeat timeout');
          // Close the transport so Socket.IO reports `transport close` and automatically reconnects.
          // `disconnect(true)` reports `io server disconnect`, which permanently disables client
          // reconnection and strands every realtime UI consumer until a full page reload.
          this.server.sockets.sockets.get(clientId)?.conn.close();
          // Same authority sweep as handleDisconnect — the transport close may not route through it,
          // and a plain clientSessions.delete would leak authority on every latched session.
          this.releaseClientSession(clientId);
        } else {
          const sock = this.server.sockets.sockets.get(clientId);
          if (sock) this.sendHeartbeat(sock);
        }
      });
    }, HEARTBEAT_INTERVAL);
  }

  private sendHeartbeat(client: Socket): void {
    const p: HeartbeatPayload = { timestamp: new Date().toISOString() };
    client.emit('message', createEnvelope('system', 'ping', p));
  }

  // ── Helpers ─────────────────────────────────────────────────────────

  private wireFrameListener(sessionId: string): void {
    const session = this.registry.get(sessionId);
    if (!session) return;

    const existing = this.frameListeners.get(sessionId);
    if (existing?.session === session) return;

    if (existing) {
      existing.session.stream.off('frame', existing.listener);
      logger.info({ sessionId }, 'Rewiring stale frame listener for restored session');
      this.frameListeners.delete(sessionId);
    }

    const FORWARDED_FRAME_TYPES = new Set(['focus_changed', 'resize_jiggle', 'full_history']);
    const listener = (frame: FrameEvent) => {
      if (FORWARDED_FRAME_TYPES.has(frame.type)) {
        this.server
          .to(`terminal:${sessionId}`)
          .emit('message', createEnvelope(`terminal/${sessionId}`, frame.type, frame.payload));
      }
    };
    session.stream.on('frame', listener);
    this.frameListeners.set(sessionId, { session, listener });
  }

  private unwireFrameListener(sessionId: string): void {
    const existing = this.frameListeners.get(sessionId);
    if (!existing) return;

    existing.session.stream.off('frame', existing.listener);
    this.frameListeners.delete(sessionId);
  }

  private async handleDeadTmuxSession(sessionId: string, client: Socket): Promise<void> {
    logger.warn({ sessionId }, 'Dead tmux detected — marking session failed');
    this.sessionTerminalRuntime.retireConfirmedLoss(
      sessionId,
      'tmux session no longer exists',
      'crashed',
    );
    this.cleanupSessionLifecycle(sessionId, {
      replayRetentionMs: 0,
      disposeTerminalState: true,
    });
    const ep: SessionStatePayload = {
      sessionId,
      status: 'crashed',
      message: 'Terminal session is no longer available',
    };
    const envelope = createEnvelope(`session/${sessionId}`, 'state_change', ep);
    client.emit('message', envelope);
    this.server.to(`session:${sessionId}`).emit('message', envelope);
  }

  /** Cancel a pending stopped-session replay clear, if any. Idempotent. Delegates to the replay
   * -lifecycle owner (TerminalStreamService), which owns the timer. */
  private cancelReplayCleanup(sessionId: string): void {
    this.streamService.cancelScheduledClear(sessionId);
  }

  private cleanupSessionLifecycle(sessionId: string, policy: LifecycleCleanupPolicy): void {
    this.cancelReplayCleanup(sessionId);
    const inputQueue = this.inputQueues.get(sessionId);
    if (inputQueue) inputQueue.retired = true;
    this.inputQueues.delete(sessionId);

    this.unwireFrameListener(sessionId);
    this.themeCache.delete(sessionId);
    this.viewportRestoreAt.delete(sessionId);
    this.pruneInputRateEntries((key) => key.endsWith(`:${sessionId}`));
    this.retireSessionRecoveries(sessionId);
    // The recovery counter is now domain-local (owned by the FrameBuffer); it is retired together
    // with the buffer when the domain is cleared below, and retained otherwise.

    if (policy.disposeTerminalState) {
      this.ptyService.stopStreaming(sessionId);
      this.registry.dispose(sessionId);
    }

    if (policy.replayRetentionMs === 0) {
      this.streamService.clearBuffer(sessionId);
      return;
    }

    // Delegate the delayed clear to the FrameBuffer owner. On expiry it clears the buffer and runs
    // the registered expiry handler (retireSessionRecoveries): a still-subscribed client can send
    // terminal:resync_request in the retention window (after this stop cleanup, before the timer
    // fires), starting a recovery whose FrameBuffer domain the expiry now retires — dropping it keeps
    // its map entry/lane from outliving the domain and its late callbacks no-ops.
    this.streamService.scheduleClear(sessionId, policy.replayRetentionMs);
  }

  /**
   * Drop every in-flight recovery state, targeted-seed attempt, and scheduler lane bound to
   * `sessionId`. Run both at stop cleanup and when the delayed retention timer clears the buffer, so a
   * recovery started in the retention window cannot outlive its retired sequence-domain.
   */
  private retireSessionRecoveries(sessionId: string): void {
    for (const [key, recovery] of this.recoveries) {
      if (recovery.sessionId === sessionId) this.recoveries.delete(key);
    }
    for (const clientId of this.clientSessions.keys()) {
      this.targetedSeedAttempts.delete(this.recoveryKey(clientId, sessionId));
    }
    this.sendScheduler.removeSession(sessionId);
  }

  private async ensurePtyStreaming(
    sessionId: string,
    tmuxSessionName: string,
    options?: { cols?: number; rows?: number },
  ): Promise<boolean> {
    // A stream that still starts has no size yet. `startStreaming` then waits for it.
    if (this.ptyService.isStreaming(sessionId) && this.ptyService.getDimensions(sessionId)) {
      return false;
    }
    await this.ptyService.startStreaming(sessionId, tmuxSessionName, options);
    return true;
  }

  /** A PTY ended by itself: its tmux session is gone, or another tmux client detached DevChain. */
  private scheduleStreamRestart(sessionId: string): void {
    const session = this.registry.get(sessionId);
    if (this.destroyed || !session) return;
    clearTimeout(this.streamRestartTimers.get(sessionId));
    const timer = setTimeout(() => {
      this.streamRestartTimers.delete(sessionId);
      void this.restartStream(session);
    }, STREAM_RESTART_DELAY_MS);
    timer.unref();
    this.streamRestartTimers.set(sessionId, timer);
  }

  /** Tries one time. If it starts nothing, the next subscribe starts the stream. */
  private async restartStream(session: TerminalSession): Promise<void> {
    const { sessionId, tmuxSessionName } = session;
    const target = { name: tmuxSessionName };
    const canStart = () =>
      !this.destroyed &&
      this.registry.get(sessionId) === session &&
      !this.ptyService.isStreaming(sessionId);
    try {
      if (!canStart()) return;
      const presence = await this.terminalIO.checkSession(target);
      if (presence !== 'alive' || !canStart()) return;
      const size =
        session.getAuthorityDimensions() ?? (await this.terminalIO.getWindowSize(target));
      if (!size || !canStart()) return;

      const now = Date.now();
      const recent = (this.streamRestarts.get(session) ?? []).filter(
        (startedAt) => now - startedAt < STREAM_RESTART_WINDOW_MS,
      );
      if (recent.length >= STREAM_RESTART_MAX) {
        logger.warn({ sessionId }, 'Terminal stream ended too often — not started again');
        return;
      }
      this.streamRestarts.set(session, [...recent, now]);
      logger.info({ sessionId }, 'Terminal stream ended — starting it again');
      await this.ptyService.startStreaming(sessionId, tmuxSessionName, size);
    } catch (error) {
      logger.warn({ sessionId, error }, 'Failed to start the terminal stream again');
      return;
    }
    // The views missed the output of the gap.
    for (const { socket, subscriptions } of this.clientSessions.values()) {
      if (subscriptions.has(`terminal/${sessionId}`)) void this.startRecovery(socket, sessionId);
    }
  }

  private applyPtyDimensions(session: TerminalSession, dimensions?: Dimensions): void {
    if (!dimensions) return;
    const { sessionId } = session;
    const current = this.ptyService.getDimensions(sessionId);
    if (!current) return;
    if (current.cols === dimensions.cols && current.rows === dimensions.rows) {
      // The owner can select the same size as a redraw's temporary shrink.
      this.ptyService.cancelRedraw(sessionId);
      return;
    }
    session.suppressResizeActivity();
    this.ptyService.resize(sessionId, dimensions.cols, dimensions.rows);
  }

  /**
   * Restore a TUI session's alt-screen + mouse modes via a {@link PtyService.triggerRedraw}
   * jiggle. GATED on the provider's alt-screen policy (non-alt-screen providers no-op) and
   * COALESCED across simultaneous viewers within {@link VIEWPORT_RESTORE_COALESCE_MS} so a
   * burst of post-seed/reconnect requests collapses to a single redraw. triggerRedraw is
   * itself a no-op when the PTY isn't streaming.
   */
  private maybeRestoreViewportModes(sessionId: string): void {
    if (!this.sessionTerminalRuntime.getDescriptor(sessionId).usesAlternateScreen) return;
    const now = Date.now();
    const last = this.viewportRestoreAt.get(sessionId) ?? 0;
    if (now - last < VIEWPORT_RESTORE_COALESCE_MS) {
      logger.debug({ sessionId }, 'viewport_mode_restore_coalesced');
      return;
    }
    this.viewportRestoreAt.set(sessionId, now);
    logger.debug({ sessionId }, 'viewport_mode_restore_redraw');
    void this.ptyService.triggerRedraw(sessionId);
  }

  private trackInputRate(clientId: string, sessionId: string, dataBytes: number): void {
    const key = `${clientId}:${sessionId}`;
    const now = Date.now();
    let entry = this.inputRateTracker.get(key);

    if (!entry) {
      entry = { messages: 0, bytes: 0, windowStart: now, warned: false };
      this.inputRateTracker.set(key, entry);
    }

    const elapsed = now - entry.windowStart;

    if (elapsed >= INPUT_RATE_WINDOW_MS) {
      if (
        !entry.warned &&
        (entry.messages > INPUT_RATE_MSG_THRESHOLD || entry.bytes > INPUT_RATE_BYTES_THRESHOLD)
      ) {
        const windowSec = elapsed / 1000;
        logger.warn(
          {
            clientId,
            sessionId,
            msgRate: Math.round(entry.messages / windowSec),
            byteRate: Math.round(entry.bytes / windowSec),
            messages: entry.messages,
            bytes: entry.bytes,
            windowMs: elapsed,
          },
          'Input rate threshold exceeded',
        );
      }
      entry.messages = 0;
      entry.bytes = 0;
      entry.windowStart = now;
      entry.warned = false;
    }

    entry.messages++;
    entry.bytes += dataBytes;
  }

  private pruneInputRateEntries(matches: (key: string) => boolean): void {
    for (const key of this.inputRateTracker.keys()) {
      if (matches(key)) this.inputRateTracker.delete(key);
    }
  }

  onModuleDestroy() {
    this.destroyed = true;
    for (const timer of this.streamRestartTimers.values()) clearTimeout(timer);
    this.streamRestartTimers.clear();
    if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
    // Scheduled replay clears are owned by TerminalStreamService now and retired in its own
    // onModuleDestroy.
    for (const sessionId of [...this.frameListeners.keys()]) {
      this.unwireFrameListener(sessionId);
    }
    this.themeCache.clear();
    this.viewportRestoreAt.clear();
    this.inputRateTracker.clear();
    for (const queue of this.inputQueues.values()) queue.retired = true;
    this.inputQueues.clear();
    this.recoveries.clear();
    for (const timer of this.promptPasteExpiryTimers.values()) clearTimeout(timer);
    this.promptPasteExpiryTimers.clear();
    this.promptPasteLedger.clear();
    this.sendScheduler.dispose();
    this.clientSessions.clear();
  }
}
