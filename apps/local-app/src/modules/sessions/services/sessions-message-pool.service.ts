import { Injectable, Inject, OnModuleDestroy, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { OnCatalogEvent } from '../../events/catalog/on-catalog-event';
import {
  SESSION_TRANSCRIPT_TURN_SIGNAL,
  SESSION_TURN_HOOK_SIGNAL,
  type SessionTranscriptTurnSignal,
  type SessionTurnHookSignal,
} from '../../events/signals/session-turn-signals';
import { randomUUID } from 'crypto';
import { SessionsService } from './sessions.service';
import { SessionCoordinatorService } from './session-coordinator.service';
import { MessageActivityStreamService } from './message-activity-stream.service';
import { MessageLogService } from './message-log.service';
import { DeliveryFailureNotifierService } from './delivery-failure-notifier.service';
import { SettingsService } from '../../settings/services/settings.service';
import {
  DEFAULT_MESSAGE_POOL_DELAY_MS,
  DEFAULT_MESSAGE_POOL_ENABLED,
  DEFAULT_MESSAGE_POOL_MAX_MESSAGES,
  DEFAULT_MESSAGE_POOL_MAX_WAIT_MS,
  DEFAULT_MESSAGE_POOL_SEPARATOR,
} from '../../settings/services/settings.constants';
import {
  STORAGE_SERVICE,
  type AgentStorage,
  type TransactionalStorage,
} from '../../storage/interfaces/storage.interface';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import { createLogger } from '../../../common/logging/logger';
import { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import { assignmentFailureNotice, type AssignmentFailureNotice } from './assignment-failure-notice';
import { TerminalSessionRegistry } from '../../terminal/services/terminal-session/terminal-session-registry';
import type {
  DeliveryOptions,
  GuardedDeliveryMutationFence,
} from '../../terminal/services/terminal-io/types';
import {
  DeliveryRefusedError,
  ForegroundUnavailableError,
  isForegroundRefusal,
  PromptHeldError,
  PromptNotClearError,
  ShellForegroundError,
} from '../../terminal/services/terminal-io/delivery';
import { ProviderAdapterFactory } from '../../providers/adapters/provider-adapter.factory';
import {
  type MessagePoolConfig,
  type MessageDeliveryMode,
  type CommandGuardError,
  isCommandGuardError,
  type MessageOrigin,
  deliveryModeFromLegacyImmediate,
  isMessageDeliveryMode,
  type PooledMessage,
  type ProtectedDeliveryTarget,
  type AssignmentIdentity,
  reviewDelivery,
  type ReviewDelivery,
  assignmentForRecipient,
  FAILURE_NOTICE_SOURCE,
  type EnqueueOptions,
  type EnqueueResult,
  type FlushResult,
  type ForceDeferredResult,
  type DeliveryFailureCode,
  type FailureDisclosurePolicy,
  type MessageLogEntry,
  type PoolDetails,
  AGENT_DISABLED_DELIVERY_ERROR,
  PROMPT_REFUSALS,
  isPromptRefusal,
  repeatedRefusal,
} from './message-pool.types';
import type { SessionActivityChangedEventPayload } from '../../events/catalog/session.activity.changed';
import type { SessionStoppedEventPayload } from '../../events/catalog/session.stopped';
import type { SessionCrashedEventPayload } from '../../events/catalog/session.crashed';
import {
  sessionHumanPromptStateChangedEvent,
  type SessionHumanPromptStateChangedEventPayload,
} from '../../events/catalog/session.human-prompt-state-changed';
import {
  HUMAN_DRAFT_IDLE_GRACE_MS,
  HumanPromptStateService,
  sanitizeTmuxSessionName,
  type HumanPromptQuietSnapshot,
  type ForcePromptSnapshot,
  type HumanPromptState,
  type HoldReason,
  type TerminalInputState,
} from '../../terminal/services/human-prompt-state.service';
import {
  classifyDeliveryFailure,
  getStrictestFailureDisclosure,
  PROJECT_SAFE_DELIVERY_ERROR,
} from './delivery-failure-disclosure';
import {
  recordMessageFailure,
  recordMessagesHeld,
  type MessageFailureCode,
} from './message-failure-change';
export {
  FAILURE_NOTICE_SOURCE,
  type MessageDeliveryMode,
  type MessagePoolConfig,
  type PooledMessage,
  type EnqueueOptions,
  type EnqueueResult,
  type FlushResult,
  type ForceDeferredResult,
  type DeliveryFailureCode,
  type FailureDisclosurePolicy,
  type MessageLogEntry,
  type PoolDetails,
  type DeferredHoldReason,
} from './message-pool.types';

const logger = createLogger('SessionsMessagePoolService');

interface QueuedMessage extends PooledMessage {
  readonly origin: MessageOrigin;
  // Separate lanes can admit multiple messages in the same clock tick.
  readonly admissionOrder: number;
}

interface AgentPool {
  messages: QueuedMessage[];
  timer: NodeJS.Timeout | null;
  maxWaitTimer: NodeJS.Timeout | null;
  firstEnqueueTime: number;
  config: MessagePoolConfig;
  projectId: string;
}

interface AgentDeferredLane {
  readonly sessionId: string;
  readonly tmuxSessionName: string;
  readonly agentId: string;
  readonly projectId: string;
  readonly messages: QueuedMessage[];
  separator: string;
  requiredGeneration: number | null;
  quietTimer: NodeJS.Timeout | null;
  quietBaseline: HumanPromptQuietSnapshot | null;
  activeClaim: DeferredLaneClaim | null;
  /** The messages waited for a clear prompt, so no later message may overtake them. */
  keepsOrder: boolean;
}

interface HumanSubmitTarget {
  readonly sessionId: string;
  readonly tmuxSessionName: string;
  readonly generation: number;
  readonly lifetime: AbortSignal;
}

interface ResolvedEnqueueInput extends ReviewDelivery {
  readonly origin: MessageOrigin;
  readonly assignment?: AssignmentIdentity;
  readonly agentId: string;
  readonly text: string;
  readonly source: string;
  readonly submitKeys: string[];
  readonly preKeys?: string[];
  readonly preDelayMs?: number;
  readonly senderAgentId?: string;
  readonly clientMessageId?: string;
  readonly failureDisclosure: FailureDisclosurePolicy;
  readonly projectId: string;
  readonly agentName: string;
  readonly logEntryId: string;
  readonly timestamp: number;
  readonly deliveryMode: MessageDeliveryMode;
  readonly deferWhileHumanTyping: boolean;
  readonly humanPromptSubmit: boolean;
  readonly humanTarget?: HumanSubmitTarget;
  readonly outsideText?: boolean;
  readonly admissionFence?: number;
  readonly protectedTarget?: ProtectedDeliveryTarget;
  /** Never waits: a prompt that is not clear refuses it. */
  readonly command?: true;
}

/** What a lane needs to know of the session that it is bound to. */
type LaneTarget = Pick<ProtectedDeliveryTarget, 'projectId' | 'sessionId' | 'tmuxSessionName'>;

interface HeldNotices {
  readonly sessionId: string;
  readonly terminalName: string;
  readonly holdReason: HoldReason;
  readonly agentName: string;
  readonly projectId: string;
  readonly count: number;
  /** Epoch ms. */
  readonly since: number;
}

/** The part of a message that its final outcome needs. */
type Receipt = Pick<QueuedMessage, 'logEntryId' | 'origin'>;

class DeferredBeforeInput extends Error {
  constructor() {
    super('Delivery interrupted before input');
  }
}
class StaleDeliveryTarget extends Error {
  constructor() {
    super('Target session is no longer active');
  }
}

interface DeliveryPreparation {
  readonly notice: boolean;
  readonly agentId: string;
  readonly target: ProtectedDeliveryTarget;
  readonly controller: AbortController;
  readonly guard: NonNullable<DeliveryOptions['protectedDelivery']>;
  readonly claim?: DeferredLaneClaim;
}

type DeferredClaimState =
  | { readonly phase: 'preparing'; readonly cancellationReason?: string }
  | { readonly phase: 'mutating' }
  // These receipts have a terminal result, but are still in the lane until locked removal.
  | { readonly phase: 'settling' }
  | { readonly phase: 'complete' };

interface DeferredLaneClaim {
  readonly remaining: QueuedMessage[];
  readonly releaseTarget?: ProtectedDeliveryTarget;
  readonly agentId: string;
  readonly sessionId: string;
  readonly tmuxSessionName: string;
  readonly projectId: string;
  readonly messages: QueuedMessage[];
  readonly separator: string;
  readonly quietSnapshot: HumanPromptQuietSnapshot | null;
  readonly forceSnapshot: ForcePromptSnapshot | null;
  prompt: HumanPromptState;
  state: DeferredClaimState;
  detachReason?: string;
  readonly completion: Promise<AgentDeferredLane | null>;
  readonly resolveCompletion: (failureLane: AgentDeferredLane | null) => void;
}

interface GenericFailureNotice {
  readonly recipientAgentId: string;
  readonly messages: QueuedMessage[];
  readonly reason: string;
  readonly failureDisclosure: FailureDisclosurePolicy;
}

type PeerNotice = AssignmentFailureNotice | GenericFailureNotice;

interface DeferredLaneDetachment {
  readonly reason: string;
  readonly failureLane: AgentDeferredLane | null;
  readonly claimCompletion: Promise<AgentDeferredLane | null> | null;
}

export type ManualHumanHoldReleaseResult =
  | { readonly status: 'released' }
  | { readonly status: 'not_found' }
  | { readonly status: 'not_ready'; readonly eligibleAt: number | null }
  /** The provider reports an open prompt, or a recent question has no known end. */
  | { readonly status: 'prompt_open' };

export { HUMAN_DRAFT_IDLE_GRACE_MS };
export const FORCE_ELIGIBLE_DELAY_MS = 30_000;
const FORCE_REFUSED_DISABLED_REASON = 'Agent is disabled';
export const PROMPT_OPEN_REASON = 'Answer the prompt in the terminal first';
const PROMPT_NOT_CLEAR_REASON = 'Text or a menu may be open in the prompt';
const HELD_REASONS: Readonly<Record<HoldReason, string>> = {
  provider_prompt: PROMPT_OPEN_REASON,
  unsent_text: 'Unsent text may still be in the input box',
  operator_input: PROMPT_NOT_CLEAR_REASON,
};

// Only contiguous ordinary messages with identical submit keys may share a paste.
// A notice always owns its paste budget, submission and receipt. A message for an idle provider
// can be a command such as `/compact`, which would take the rest of the paste as its argument.
function firstDeliveryGroup(messages: readonly QueuedMessage[]): QueuedMessage[] {
  const first = messages[0];
  if (first.source === FAILURE_NOTICE_SOURCE) return [first];
  const end = messages.findIndex(
    (message) =>
      message.source === FAILURE_NOTICE_SOURCE ||
      Boolean(message.requiresProviderIdle) !== Boolean(first.requiresProviderIdle) ||
      message.submitKeys.length !== first.submitKeys.length ||
      message.submitKeys.some((key, i) => key !== first.submitKeys[i]),
  );
  return end < 0 ? [...messages] : messages.slice(0, end);
}

function unclaimedMessages(lane: AgentDeferredLane, claim: DeferredLaneClaim): QueuedMessage[] {
  const claimedIds = new Set(claim.messages.map((message) => message.logEntryId));
  return lane.messages.filter((message) => !claimedIds.has(message.logEntryId));
}

function byAdmissionOrder(a: QueuedMessage, b: QueuedMessage): number {
  return a.admissionOrder - b.admissionOrder;
}

// Each lane already preserves admission order. Only mixed lanes need a merge.
function messagesInAdmissionOrder(
  pooled: readonly QueuedMessage[] = [],
  deferred: readonly QueuedMessage[] = [],
): readonly QueuedMessage[] {
  if (!deferred.length) return pooled;
  if (!pooled.length) return deferred;
  return [...pooled, ...deferred].sort(byAdmissionOrder);
}

// Only a fully attributed batch can leave trusted paste-only input.
function batchOutsideText(messages: readonly QueuedMessage[]): boolean | undefined {
  if (messages.some((message) => message.outsideText === true)) return true;
  if (messages.every((message) => message.outsideText === false)) return false;
  return undefined;
}

function canStartDeferredClaimMutation(claim: DeferredLaneClaim): boolean {
  return claim.state.phase === 'preparing' && !claim.state.cancellationReason;
}

function deferredClaimCancellationResult(
  claim: DeferredLaneClaim | undefined,
  discardedCount: number,
): FlushResult | null {
  const reason = claim?.state.phase === 'preparing' ? claim.state.cancellationReason : undefined;
  return reason ? { success: false, discardedCount, reason } : null;
}

// A refused delivery reports why by its error type; other failures keep the caller's code.
function deliveryFailureCode(error: unknown, fallback: DeliveryFailureCode): DeliveryFailureCode {
  if (error instanceof StaleDeliveryTarget) return 'no_active_session';
  if (error instanceof ForegroundUnavailableError) return 'tmux_error';
  return error instanceof ShellForegroundError ? 'shell_foreground' : fallback;
}

/** The log keeps a disabled agent and a refusal only as error text. */
function recordedFailureCode({ error, failureCode }: MessageLogEntry): MessageFailureCode {
  if (error === AGENT_DISABLED_DELIVERY_ERROR) return 'agent_disabled';
  if (isPromptRefusal(error)) return 'prompt_not_clear';
  if (isCommandGuardError(error)) return error.toLowerCase() as Lowercase<CommandGuardError>;
  return failureCode ?? 'delivery_failed';
}

function foregroundDiagnostic(error: unknown) {
  if (!isForegroundRefusal(error)) return undefined;
  const { stage, attempt, writePossible } = error;
  if (error instanceof ShellForegroundError)
    return { kind: 'shell', stage, attempt, writePossible };
  const { kind, step, reason, elapsedMs, exitCode } = error.failure;
  return { kind, stage, attempt, writePossible, step, reason, elapsedMs, exitCode };
}

const DEFAULT_CONFIG: MessagePoolConfig = {
  enabled: DEFAULT_MESSAGE_POOL_ENABLED,
  delayMs: DEFAULT_MESSAGE_POOL_DELAY_MS,
  maxWaitMs: DEFAULT_MESSAGE_POOL_MAX_WAIT_MS,
  maxMessages: DEFAULT_MESSAGE_POOL_MAX_MESSAGES,
  separator: DEFAULT_MESSAGE_POOL_SEPARATOR,
};

@Injectable()
export class SessionsMessagePoolService implements OnModuleDestroy {
  private nextAdmissionOrder = 0;
  private pools = new Map<string, AgentPool>();
  private readonly disableFences = new Map<string, number>();
  private deferredLanes = new Map<string, AgentDeferredLane>();
  private config: MessagePoolConfig;
  private closing = false;
  private readonly noticeShutdown = new AbortController();
  private readonly peerWork = new Set<Promise<void>>();
  private readonly shutdownDeadline = new AbortController();
  private readonly preparing = new Set<DeliveryPreparation>();
  private readonly unwatchHolds: () => void;

  constructor(
    private readonly sessions: SessionsService,
    private readonly coordinator: SessionCoordinatorService,
    private readonly terminalIO: TerminalIOService,
    private readonly settings: SettingsService,
    @Inject(STORAGE_SERVICE)
    private readonly storage: AgentStorage & Pick<TransactionalStorage, 'getAgentSync'>,
    private readonly activityStream: MessageActivityStreamService,
    private readonly providerAdapterFactory: ProviderAdapterFactory,
    private readonly messageLog: MessageLogService,
    private readonly failureNotifier: DeliveryFailureNotifierService,
    private readonly humanPromptState: HumanPromptStateService,
    private readonly terminals: TerminalSessionRegistry,
    @Optional() private readonly journal: ProjectChangeJournal = new ProjectChangeJournal(),
  ) {
    this.config = this.loadConfigFromSettings();
    this.unwatchHolds = this.humanPromptState.watchHolds((name) => this.followHold(name));
    logger.info({ config: this.config }, 'SessionsMessagePoolService initialized with config');
  }

  private loadConfigFromSettings(): MessagePoolConfig {
    try {
      const settingsConfig = this.settings.getMessagePoolConfig();
      return {
        enabled: settingsConfig.enabled,
        delayMs: settingsConfig.delayMs,
        maxWaitMs: settingsConfig.maxWaitMs,
        maxMessages: settingsConfig.maxMessages,
        separator: settingsConfig.separator,
      };
    } catch (error) {
      logger.warn({ error }, 'Failed to load config from settings, using defaults');
      return { ...DEFAULT_CONFIG };
    }
  }

  private getConfigForProject(
    projectId: string,
    failureDisclosure: FailureDisclosurePolicy = 'legacy',
  ): MessagePoolConfig {
    try {
      const settingsConfig = this.settings.getMessagePoolConfigForProject(projectId);
      return {
        enabled: settingsConfig.enabled,
        delayMs: settingsConfig.delayMs,
        maxWaitMs: settingsConfig.maxWaitMs,
        maxMessages: settingsConfig.maxMessages,
        separator: settingsConfig.separator,
      };
    } catch (error) {
      logger.warn(
        { projectId, error: this.disclosedLogError(failureDisclosure, error) },
        'Failed to load project config, using global config',
      );
      return this.config;
    }
  }

  configure(config: Partial<MessagePoolConfig>): void {
    this.config = { ...this.config, ...config };
    logger.info({ config: this.config }, 'Message pool configuration updated');
  }

  private configsEqual(a: MessagePoolConfig, b: MessagePoolConfig): boolean {
    return (
      a.enabled === b.enabled &&
      a.delayMs === b.delayMs &&
      a.maxWaitMs === b.maxWaitMs &&
      a.maxMessages === b.maxMessages &&
      a.separator === b.separator
    );
  }

  private resolveDeliveryMode(options: EnqueueOptions): MessageDeliveryMode {
    if (isMessageDeliveryMode(options.deliveryMode)) {
      return options.deliveryMode;
    }
    return deliveryModeFromLegacyImmediate(options.immediate);
  }

  private resetPoolTimers(agentId: string, pool: AgentPool, newConfig: MessagePoolConfig): void {
    if (pool.timer) {
      clearTimeout(pool.timer);
      pool.timer = null;
    }
    if (pool.maxWaitTimer) {
      clearTimeout(pool.maxWaitTimer);
      pool.maxWaitTimer = null;
    }

    const elapsed = Date.now() - pool.firstEnqueueTime;
    const remaining = newConfig.maxWaitMs - elapsed;

    if (remaining <= 0) {
      logger.debug(
        { agentId, projectId: pool.projectId, elapsed, maxWaitMs: newConfig.maxWaitMs },
        'Max wait already exceeded after config reload, scheduling immediate flush',
      );
      this.createPoolFlushTimer(agentId, pool, 0, 'Immediate flush after config reload failed');
      return;
    }

    pool.maxWaitTimer = this.createPoolFlushTimer(
      agentId,
      pool,
      remaining,
      'Max wait flush failed',
      'Max wait timer triggered (after config reload)',
    );
  }

  async enqueue(
    agentId: string,
    text: string,
    options: EnqueueOptions = {},
  ): Promise<EnqueueResult> {
    const {
      source = 'unknown',
      submitKeys = ['Enter'],
      preKeys,
      preDelayMs,
      senderAgentId,
      clientMessageId,
      failureDisclosure = 'legacy',
    } = options;

    const protect =
      options.deferWhileHumanTyping === true && !options.commandGuard && !options.humanPromptSubmit;
    const admissionFence =
      options.admissionFence ?? (protect ? this.getAdmissionFence(agentId) : undefined);
    const humanPromptSubmit = options.humanPromptSubmit === true && !options.commandGuard;
    const session =
      protect || humanPromptSubmit ? this.sessions.getActiveSessionForAgent(agentId) : null;
    const terminal = protect && session && this.terminals.get(session.id);
    const humanTarget =
      humanPromptSubmit && session?.tmuxSessionId
        ? {
            sessionId: session.id,
            tmuxSessionName: session.tmuxSessionId,
            generation: this.humanPromptState.getState(session.tmuxSessionId).generation,
            lifetime: this.humanPromptState.captureTerminalInput(session.tmuxSessionId).signal,
          }
        : undefined;
    const { projectId, agentName } = await this.resolveProjectInfo(agentId, options);
    const logEntryId = randomUUID();
    const timestamp = Date.now();
    const deliveryMode = this.resolveDeliveryMode(options);

    const input: ResolvedEnqueueInput = {
      agentId,
      text,
      source,
      submitKeys: source === FAILURE_NOTICE_SOURCE ? ['Enter'] : submitKeys,
      preKeys,
      preDelayMs,
      senderAgentId,
      clientMessageId,
      failureDisclosure,
      projectId,
      agentName,
      logEntryId,
      timestamp,
      deliveryMode,
      ...reviewDelivery(options),
      origin: options.origin ?? { projectId, sender: senderAgentId ?? 'system' },
      assignment: protect
        ? assignmentForRecipient(options.assignment, projectId, agentId)
        : undefined,
      deferWhileHumanTyping: protect,
      protectedTarget:
        session &&
        terminal &&
        terminal.tmuxSessionName === session.tmuxSessionId &&
        admissionFence !== undefined
          ? {
              projectId,
              sessionId: session.id,
              tmuxSessionName: terminal.tmuxSessionName,
              lifetime: terminal.disposedSignal,
              admissionFence,
            }
          : undefined,
      humanPromptSubmit,
      humanTarget,
      outsideText: options.outsideText,
      admissionFence,
    };

    // No await between this check and the pool push below, so a Disable that commits later
    // finds the message in the pool and discards it.
    const refused = this.refuseDisabledAgent(input);
    if (refused) return refused;

    if (options.commandGuard) {
      return this.enqueueCommand(
        { ...input, deliveryMode: 'immediate', humanPromptSubmit: false, command: true },
        options.commandGuard,
      );
    }

    if (input.deferWhileHumanTyping || input.humanPromptSubmit || deliveryMode === 'on_idle') {
      return this.enqueueSerialized(input);
    }

    const projectConfig = this.getConfigForProject(projectId, failureDisclosure);
    const immediateDelivery = deliveryMode === 'immediate';

    if (immediateDelivery || !projectConfig.enabled) {
      const reason = immediateDelivery ? 'delivery mode' : 'pooling disabled';
      logger.debug(
        { agentId, projectId, source, reason },
        'Bypassing pool, delivering immediately',
      );

      const duplicate = this.findDuplicate(input);
      if (duplicate) {
        logger.debug(
          { agentId, source, clientMessageId, logEntryId: duplicate.logEntryId },
          'Duplicate clientMessageId — returning existing entry, skipping re-delivery',
        );
        return duplicate;
      }
      this.recordEnqueued(this.createLogEntry(input, true));

      try {
        return await this.coordinator.withAgentLock(agentId, async () => {
          if (this.isRefusedAsDisabled(input)) return this.refuseImmediateAsDisabled(input);
          const line = this.findLine(agentId);
          if (line) {
            const result = this.deferImmediateUnderAgentLock(input, line);
            this.requestPromptCheck(line);
            return result;
          }
          try {
            const delivery = await this.deliverMessageUnderAgentLock(agentId, text, submitKeys, {
              skipConfirmation: immediateDelivery,
              preKeys,
              preDelayMs,
              outsideText: input.outsideText,
            });
            return this.recordImmediateDelivered(input, delivery);
          } catch (error) {
            const target = error instanceof PromptHeldError && this.laneTarget(input);
            if (!target || this.closing) throw error;
            return this.deferImmediateUnderAgentLock(input, target);
          }
        });
      } catch (error) {
        return this.recordImmediateFailed(input, error);
      }
    }

    let pool = this.pools.get(agentId);
    if (!pool) {
      pool = this.createAgentPool(agentId, projectId, projectConfig, 'Max wait timer triggered');

      logger.debug(
        { agentId, projectId, config: projectConfig },
        'Created new pool with project-specific config',
      );
    } else {
      if (!this.configsEqual(pool.config, projectConfig)) {
        logger.debug(
          { agentId, projectId, oldConfig: pool.config, newConfig: projectConfig },
          'Pool config changed, updating timers',
        );
        const oldMaxMessages = pool.config.maxMessages;
        pool.config = projectConfig;
        if (pool.messages.length > 0) {
          this.resetPoolTimers(agentId, pool, projectConfig);
        }
        if (
          projectConfig.maxMessages < oldMaxMessages &&
          pool.messages.length >= projectConfig.maxMessages
        ) {
          logger.debug(
            {
              agentId,
              projectId,
              count: pool.messages.length,
              newMaxMessages: projectConfig.maxMessages,
            },
            'Config reduced maxMessages below current count, will flush after adding message',
          );
        }
      }
    }

    const duplicate = this.findDuplicate(input);
    if (duplicate) {
      logger.debug(
        { agentId, source, clientMessageId, logEntryId: duplicate.logEntryId },
        'Duplicate clientMessageId — returning existing entry, skipping re-enqueue',
      );
      return duplicate;
    }
    this.recordEnqueued(this.createLogEntry(input, false));

    pool.messages.push(this.createPooledMessage(input));

    logger.debug(
      { agentId, projectId, source, poolSize: pool.messages.length },
      'Message enqueued to pool',
    );

    if (pool.messages.length >= pool.config.maxMessages) {
      logger.debug(
        { agentId, projectId, count: pool.messages.length, maxMessages: pool.config.maxMessages },
        'Max messages reached, flushing',
      );
      const flushResult = await this.flushNow(agentId);
      if (!flushResult.success) {
        return { status: 'failed', error: flushResult.reason };
      }
      if (flushResult.outcome === 'deferred') {
        return { status: 'queued', poolSize: this.getSharedQueuedCount(agentId), logEntryId };
      }
      return { status: flushResult.outcome === 'unconfirmed' ? 'unconfirmed' : 'delivered' };
    }

    this.schedulePoolDebounce(agentId, pool, 'Debounce timer triggered');

    return { status: 'queued', poolSize: pool.messages.length, logEntryId };
  }

  private async enqueueCommand(
    input: ResolvedEnqueueInput,
    commandGuard: NonNullable<EnqueueOptions['commandGuard']>,
  ): Promise<EnqueueResult> {
    return this.coordinator.withAgentLock(input.agentId, async () => {
      const refused = this.refuseDisabledAgent(input);
      if (refused) return refused;
      const activeSession = this.sessions.getActiveSessionForAgent(input.agentId);
      let error: CommandGuardError | undefined;
      if (!activeSession || activeSession.id !== commandGuard.sessionId) {
        error = 'SESSION_CHANGED';
      } else if (
        activeSession.activityState !== 'idle' ||
        // A deferred claim writes outside the agent lock, so idle is stale until it completes.
        this.deferredLanes.get(input.agentId)?.activeClaim
      ) {
        error = 'AGENT_BUSY';
      } else if (
        activeSession.tmuxSessionId &&
        this.humanPromptState.getState(activeSession.tmuxSessionId).phase !== 'inactive'
      ) {
        error = 'HUMAN_TYPING';
      }

      if (!error) {
        const duplicate = this.findDuplicate(input);
        if (duplicate) return duplicate;
      }
      const logEntry = this.createLogEntry(input, true);
      this.recordEnqueued(logEntry);
      return error
        ? this.recordImmediateFailed(input, error)
        : this.deliverImmediateUnderAgentLock(input);
    });
  }

  private async enqueueSerialized(input: ResolvedEnqueueInput): Promise<EnqueueResult> {
    const notices: PeerNotice[] = [];
    while (true) {
      const step:
        | { result: EnqueueResult; claim: DeferredLaneClaim | null }
        | { detachment: DeferredLaneDetachment } = await this.coordinator.withAgentLock(
        input.agentId,
        async () => {
          const existingLane = this.deferredLanes.get(input.agentId);
          const activeSession =
            existingLane || input.deliveryMode === 'on_idle'
              ? this.sessions.getActiveSessionForAgent(input.agentId)
              : null;
          const detachment = this.detachReplacedLaneUnderAgentLock(existingLane, activeSession);
          if (detachment) return { detachment };
          const result = await this.enqueueSerializedUnderAgentLock(input, notices);
          const claim =
            result.status === 'queued' &&
            input.deliveryMode === 'on_idle' &&
            activeSession?.activityState === 'idle'
              ? this.claimDeferredLaneUnderAgentLock(input.agentId, activeSession.id, false)
              : null;
          return { result, claim };
        },
        input.source === FAILURE_NOTICE_SOURCE ? this.noticeShutdown.signal : undefined,
      );

      if ('result' in step) {
        if (notices.length) await this.dispatchPeerNotices(notices);
        if (!step.claim) return step.result;
        await this.deliverDeferredClaim(step.claim);
        // An earlier group can fail independently of the newly admitted message.
        const id = step.result.logEntryId ?? input.logEntryId;
        const entry = this.messageLog.getById(id);
        if (!entry || entry.status === 'queued') return step.result;
        return {
          logEntryId: id,
          status: entry.status,
          ...(entry.error ? { error: entry.error } : {}),
          ...(step.result.duplicate ? { duplicate: true } : {}),
        };
      }
      await this.settleDeferredLaneDetachment(step.detachment);
    }
  }

  private async enqueueSerializedUnderAgentLock(
    input: ResolvedEnqueueInput,
    notices: PeerNotice[],
  ): Promise<EnqueueResult> {
    if (input.source === FAILURE_NOTICE_SOURCE) {
      // The assigner may have changed projects while this notice waited for the lock.
      const assigner = await this.storage.getAgent(input.agentId);
      if (
        assigner.id !== input.agentId ||
        assigner.projectId !== input.projectId ||
        assigner.disabled
      ) {
        return { status: 'failed', error: PROJECT_SAFE_DELIVERY_ERROR };
      }
    }
    const refused = this.refuseDisabledAgent(input);
    if (refused) return refused;
    const duplicate = this.findDuplicate(input);
    if (duplicate) return duplicate;

    const projectConfig = this.getConfigForProject(input.projectId, input.failureDisclosure);
    const activeSession = input.protectedTarget
      ? this.getCurrentTarget(input.agentId, input.protectedTarget)
      : this.sessions.getActiveSessionForAgent(input.agentId);
    if (input.deferWhileHumanTyping && (!input.protectedTarget || !activeSession || this.closing)) {
      return this.refuseWithoutSession(input);
    }
    const promptState = activeSession?.tmuxSessionId
      ? this.humanPromptState.getState(activeSession.tmuxSessionId)
      : null;
    const heldGeneration =
      input.deferWhileHumanTyping && promptState && promptState.phase !== 'inactive'
        ? promptState.generation
        : undefined;

    const mustWait =
      input.deferWhileHumanTyping &&
      !!activeSession?.tmuxSessionId &&
      (this.humanPromptState.getHoldReason(activeSession.tmuxSessionId) !== undefined ||
        this.findLine(input.agentId) !== undefined);

    if (heldGeneration !== undefined || mustWait || input.deliveryMode === 'on_idle') {
      return this.enqueueDeferredUnderAgentLock(
        input,
        projectConfig,
        activeSession,
        heldGeneration,
      );
    }

    if (
      input.humanPromptSubmit ||
      input.deliveryMode === 'immediate' ||
      input.source === FAILURE_NOTICE_SOURCE ||
      !projectConfig.enabled
    ) {
      const logEntry = this.createLogEntry(input, true);
      this.recordEnqueued(logEntry);
      return this.deliverImmediateUnderAgentLock(input, notices);
    }

    return this.enqueueProtectedPoolUnderAgentLock(input, projectConfig, notices);
  }

  // IDEMPOTENCY INVARIANT: findDuplicate and recordEnqueued MUST have ZERO await
  // between the check and addEntry. Both helpers are synchronous, so concurrent
  // same-clientMessageId enqueues suspended at resolveProjectInfo cannot both miss.
  // Do NOT hoist dedup before that await: both callers could pass before either adds.
  private findDuplicate(input: ResolvedEnqueueInput): EnqueueResult | null {
    if (!input.clientMessageId) return null;
    const existing = this.messageLog.findByClientMessageId(
      input.clientMessageId,
      input.agentId,
      input.source,
    );
    return existing
      ? {
          status: existing.status,
          logEntryId: existing.id,
          duplicate: true,
          ...repeatedRefusal(existing),
        }
      : null;
  }

  private recordEnqueued(logEntry: MessageLogEntry): void {
    this.messageLog.addEntry(logEntry);
    this.activityStream.broadcastEnqueued(logEntry);
    this.broadcastPoolsUpdate();
  }

  private recordImmediateDelivered(
    receipt: Receipt,
    delivery: Awaited<ReturnType<SessionsMessagePoolService['deliverMessageUnderAgentLock']>>,
  ): EnqueueResult {
    const { logEntryId } = receipt;
    const status = delivery.unconfirmed ? 'unconfirmed' : 'delivered';
    const deliveredAt = Date.now();
    this.messageLog.update(logEntryId, {
      status,
      deliveredAt,
      nonce: delivery.skipped ? undefined : delivery.nonce,
      confirmedAt: delivery.skipped || delivery.unconfirmed ? undefined : deliveredAt,
      retryCount: delivery.retryCount,
      failureCode: delivery.unconfirmed ? 'paste_not_confirmed' : undefined,
    });
    const updated = this.messageLog.getById(logEntryId);
    if (updated) {
      if (delivery.unconfirmed) {
        this.activityStream.broadcastUnconfirmed(logEntryId, [updated]);
        this.recordOutcome('unconfirmed', receipt, updated);
      } else this.activityStream.broadcastDelivered(logEntryId, [updated]);
    }
    return { status, logEntryId };
  }

  private recordImmediateFailed(input: ResolvedEnqueueInput, error: unknown): EnqueueResult {
    if (error instanceof DeliveryRefusedError) {
      return this.refuseImmediateAsDisabled(input);
    }
    const errorMsg = error instanceof Error ? error.message : String(error);
    const failure = classifyDeliveryFailure(
      input.failureDisclosure,
      errorMsg,
      deliveryFailureCode(error, 'tmux_error'),
    );
    logger.error(
      {
        agentId: input.agentId,
        receiptId: input.logEntryId,
        foreground: foregroundDiagnostic(error),
        source: input.source,
        error: failure.error,
      },
      'Immediate delivery failed',
    );
    return this.failImmediateReceipt(input, failure);
  }

  private failImmediateReceipt(
    receipt: Receipt,
    failure: ReturnType<typeof classifyDeliveryFailure>,
  ): EnqueueResult {
    this.failReceipt(receipt, failure);
    return { status: 'failed', error: failure.error, logEntryId: receipt.logEntryId };
  }

  /** Every failure of a message that has a log entry ends here. */
  private failReceipt(
    receipt: Receipt,
    failure: Pick<MessageLogEntry, 'error' | 'failureCode' | 'batchId'>,
  ): void {
    this.messageLog.update(receipt.logEntryId, { status: 'failed', ...failure });
    const failed = this.messageLog.getById(receipt.logEntryId);
    if (!failed) return;
    this.activityStream.broadcastFailed(failed);
    this.recordOutcome('failed', receipt, failed);
  }

  private recordOutcome(
    outcome: 'failed' | 'unconfirmed',
    { origin }: Receipt,
    entry: MessageLogEntry,
  ): void {
    recordMessageFailure(this.journal, this.storage, {
      outcome,
      failure: recordedFailureCode(entry),
      origin,
      recipient: entry,
      messageId: entry.id,
      reviewRequestId: entry.requestId,
    });
  }

  /** Every refusal before a log entry exists ends here. */
  private refuse(
    input: ResolvedEnqueueInput,
    error: string,
    failure: MessageFailureCode,
  ): EnqueueResult {
    // A notice tells of a failure that is already recorded.
    if (input.source !== FAILURE_NOTICE_SOURCE) {
      recordMessageFailure(this.journal, this.storage, {
        outcome: 'failed',
        failure,
        origin: input.origin,
        recipient: input,
        reviewRequestId: input.requestId,
      });
    }
    return { status: 'failed', error };
  }

  private refuseWithoutSession(input: ResolvedEnqueueInput): EnqueueResult {
    const { error, failureCode } = classifyDeliveryFailure(
      input.failureDisclosure,
      'No active session',
      'no_active_session',
    );
    return this.refuse(input, error, failureCode);
  }

  private createLogEntry(input: ResolvedEnqueueInput, immediate: boolean): MessageLogEntry {
    return {
      id: input.logEntryId,
      timestamp: input.timestamp,
      projectId: input.projectId,
      agentId: input.agentId,
      agentName: input.agentName,
      text: input.text,
      source: input.source,
      senderAgentId: input.senderAgentId,
      ...reviewDelivery(input),
      clientMessageId: input.clientMessageId,
      status: 'queued',
      immediate,
    };
  }

  private createPooledMessage(
    input: ResolvedEnqueueInput,
    options?: { requiresProviderIdle?: boolean; heldGeneration?: number },
  ): QueuedMessage {
    return {
      admissionOrder: this.nextAdmissionOrder++,
      text: input.text,
      source: input.source,
      timestamp: input.timestamp,
      submitKeys: input.submitKeys,
      senderAgentId: input.senderAgentId,
      logEntryId: input.logEntryId,
      ...reviewDelivery(input),
      origin: input.origin,
      clientMessageId: input.clientMessageId,
      failureDisclosure: input.failureDisclosure,
      deferWhileHumanTyping: input.deferWhileHumanTyping,
      protectedTarget: input.protectedTarget,
      assignment: input.assignment,
      requiresProviderIdle: options?.requiresProviderIdle === true,
      heldGeneration: options?.heldGeneration,
      outsideText: input.outsideText,
    };
  }

  private async enqueueProtectedPoolUnderAgentLock(
    input: ResolvedEnqueueInput,
    projectConfig: MessagePoolConfig,
    notices: PeerNotice[],
  ): Promise<EnqueueResult> {
    if (this.getSharedQueuedCount(input.agentId) >= projectConfig.maxMessages) {
      return this.capacityFailure(input);
    }

    let pool = this.pools.get(input.agentId);
    if (!pool) {
      pool = this.createAgentPool(input.agentId, input.projectId, projectConfig);
    } else if (!this.configsEqual(pool.config, projectConfig)) {
      pool.config = projectConfig;
      if (pool.messages.length > 0) this.resetPoolTimers(input.agentId, pool, projectConfig);
    }

    const logEntry = this.createLogEntry(input, false);
    pool.messages.push(this.createPooledMessage(input));
    this.recordEnqueued(logEntry);

    if (pool.messages.length >= pool.config.maxMessages) {
      const result = await this.flushPoolUnderAgentLock(input.agentId, notices);
      if (
        this.deferredLanes
          .get(input.agentId)
          ?.messages.some((message) => message.logEntryId === input.logEntryId)
      ) {
        return {
          status: 'queued',
          poolSize: this.getSharedQueuedCount(input.agentId),
          logEntryId: input.logEntryId,
        };
      }
      if (!result.success) return { status: 'failed', error: result.reason };
      return {
        status: result.outcome === 'unconfirmed' ? 'unconfirmed' : 'delivered',
        logEntryId: input.logEntryId,
      };
    }

    this.schedulePoolDebounce(input.agentId, pool);
    return {
      status: 'queued',
      poolSize: this.getSharedQueuedCount(input.agentId),
      logEntryId: input.logEntryId,
    };
  }

  private async enqueueDeferredUnderAgentLock(
    input: ResolvedEnqueueInput,
    projectConfig: MessagePoolConfig,
    activeSession: ReturnType<SessionsService['getActiveSessionForAgent']>,
    heldGeneration: number | undefined,
  ): Promise<EnqueueResult> {
    if (!activeSession?.tmuxSessionId) {
      return this.refuseWithoutSession(input);
    }

    if (this.getSharedQueuedCount(input.agentId) >= projectConfig.maxMessages) {
      return this.capacityFailure(input);
    }

    let lane = this.deferredLanes.get(input.agentId);
    if (!lane) {
      lane = {
        sessionId: activeSession.id,
        tmuxSessionName: activeSession.tmuxSessionId,
        agentId: input.agentId,
        projectId: input.projectId,
        messages: [],
        separator: projectConfig.separator,
        requiredGeneration: heldGeneration ?? null,
        quietTimer: null,
        quietBaseline: null,
        activeClaim: null,
        keepsOrder: false,
      };
      this.deferredLanes.set(input.agentId, lane);
    }
    lane.separator = projectConfig.separator;
    const terminal = this.humanPromptState.findTerminalInput(lane.tmuxSessionName);
    const held = lane.keepsOrder || this.mustKeepOrder(terminal);
    // An older message of the pool would otherwise go out after this one.
    if (held) this.movePoolToLaneUnderAgentLock(lane);

    const logEntry = this.createLogEntry(
      input,
      input.deliveryMode === 'immediate' || !projectConfig.enabled,
    );
    const message = this.createPooledMessage(input, {
      requiresProviderIdle: input.deliveryMode === 'on_idle',
      heldGeneration,
    });
    lane.messages.push(message);
    if (heldGeneration !== undefined) this.rebindLaneGeneration(lane, heldGeneration);
    this.reportWaitingQueueUnderAgentLock(lane);
    this.recordEnqueued(logEntry);

    if (held) {
      this.requestPromptCheck(lane);
      this.resumeDeferredLaneUnderAgentLock(lane);
    } else if (lane.requiredGeneration !== null) {
      this.ensureHumanQuietTimerUnderAgentLock(lane);
    }

    return {
      status: 'queued',
      poolSize: this.getSharedQueuedCount(input.agentId),
      logEntryId: input.logEntryId,
    };
  }

  private capacityFailure(input: ResolvedEnqueueInput, hasReceipt = false): EnqueueResult {
    const failure = classifyDeliveryFailure(
      input.failureDisclosure,
      'Message pool capacity reached',
      'pool_capacity_exceeded',
    );
    return hasReceipt
      ? this.failImmediateReceipt(input, failure)
      : this.refuse(input, failure.error, failure.failureCode);
  }

  private getSharedQueuedCount(agentId: string): number {
    return (
      (this.pools.get(agentId)?.messages.length ?? 0) +
      (this.deferredLanes.get(agentId)?.messages.length ?? 0)
    );
  }

  private createAgentPool(
    agentId: string,
    projectId: string,
    config: MessagePoolConfig,
    triggerLog?: string,
  ): AgentPool {
    const pool: AgentPool = {
      messages: [],
      timer: null,
      maxWaitTimer: null,
      firstEnqueueTime: Date.now(),
      config,
      projectId,
    };
    this.pools.set(agentId, pool);
    pool.maxWaitTimer = this.createPoolFlushTimer(
      agentId,
      pool,
      config.maxWaitMs,
      'Max wait flush failed',
      triggerLog,
    );
    return pool;
  }

  private schedulePoolDebounce(agentId: string, pool: AgentPool, triggerLog?: string): void {
    if (pool.timer) clearTimeout(pool.timer);
    pool.timer = this.createPoolFlushTimer(
      agentId,
      pool,
      pool.config.delayMs,
      'Debounce flush failed',
      triggerLog,
    );
  }

  private createPoolFlushTimer(
    agentId: string,
    pool: AgentPool,
    delayMs: number,
    failureMessage: string,
    triggerLog?: string,
  ): NodeJS.Timeout {
    return setTimeout(() => {
      if (triggerLog) logger.debug({ agentId, projectId: pool.projectId }, triggerLog);
      this.flushNow(agentId).catch((error) => {
        logger.error(
          {
            agentId,
            error: this.disclosedLogError(getStrictestFailureDisclosure(pool.messages), error),
          },
          failureMessage,
        );
      });
    }, delayMs);
  }

  /**
   * Fails every message waiting in the agent's pool, so none of them reaches a session that
   * starts after Enable. Deferred lanes need no call: they fail when their session stops.
   */
  async discardPooledMessages(agentId: string): Promise<number> {
    return this.coordinator.withAgentLock(agentId, async () =>
      this.discardPoolUnderAgentLock(agentId),
    );
  }

  /** Current disable fence of the agent; see {@link EnqueueOptions.admissionFence}. */
  getAdmissionFence(agentId: string): number {
    return this.disableFences.get(agentId) ?? 0;
  }

  /** Call once the disabled flag is written: refuses messages admitted against an older fence. */
  advanceDisableFence(agentId: string): void {
    this.disableFences.set(agentId, this.getAdmissionFence(agentId) + 1);
    for (const pending of this.preparing) {
      if (pending.agentId === agentId) pending.controller.abort();
    }
  }

  private discardPoolUnderAgentLock(agentId: string): number {
    const pool = this.pools.get(agentId);
    if (!pool || pool.messages.length === 0) return 0;
    this.clearPoolTimers(pool);
    this.pools.delete(agentId);
    this.failAsDisabled(pool.messages);
    this.broadcastPoolsUpdate();
    logger.info({ agentId, count: pool.messages.length }, 'Discarded pooled messages');
    return pool.messages.length;
  }

  private failAsDisabled(receipts: readonly Receipt[]): void {
    for (const receipt of receipts) {
      this.failReceipt(receipt, {
        error: AGENT_DISABLED_DELIVERY_ERROR,
        failureCode: 'no_active_session',
      });
    }
  }

  private refuseImmediateAsDisabled(receipt: Receipt): EnqueueResult {
    this.failAsDisabled([receipt]);
    const { logEntryId } = receipt;
    return { status: 'failed', error: AGENT_DISABLED_DELIVERY_ERROR, logEntryId };
  }

  async flushNow(agentId: string): Promise<FlushResult> {
    const notices: PeerNotice[] = [];
    while (true) {
      const step: { result: FlushResult } | { detachment: DeferredLaneDetachment } =
        await this.coordinator.withAgentLock(agentId, async () => {
          const existingLane = this.deferredLanes.get(agentId);
          if (existingLane) {
            const detachment = this.detachReplacedLaneUnderAgentLock(
              existingLane,
              this.sessions.getActiveSessionForAgent(agentId),
            );
            if (detachment) return { detachment };
          }
          return { result: await this.flushPoolUnderAgentLock(agentId, notices) };
        });

      if ('result' in step) {
        if (notices.length) await this.dispatchPeerNotices(notices);
        return step.result;
      }
      await this.settleDeferredLaneDetachment(step.detachment);
    }
  }

  private async flushPoolUnderAgentLock(
    agentId: string,
    notices: PeerNotice[],
  ): Promise<FlushResult> {
    const pool = this.pools.get(agentId);
    if (!pool || pool.messages.length === 0) {
      return { success: true, deliveredCount: 0 };
    }
    // Between the flag write and the session stop, the original session is still running.
    if (this.storage.isAgentDisabled(agentId)) {
      const discardedCount = this.discardPoolUnderAgentLock(agentId);
      return { success: false, discardedCount, reason: AGENT_DISABLED_DELIVERY_ERROR };
    }

    this.clearPoolTimers(pool);
    this.pools.delete(agentId);
    // A restore can leave messages for two terminal lifetimes in one debounce window.
    const expired: QueuedMessage[] = [];
    const current: QueuedMessage[] = [];
    const session = pool.messages.some((message) => message.protectedTarget)
      ? this.sessions.getActiveSessionForAgent(agentId)
      : null;
    for (const message of pool.messages) {
      const target = message.protectedTarget;
      if (target && !this.getCurrentTarget(agentId, target, session)) expired.push(message);
      else current.push(message);
    }
    const discarded = expired.length
      ? this.failMissingSession(agentId, expired, notices)
      : undefined;
    if (!current.length && discarded) return discarded;

    const bound = current.find((message) => message.protectedTarget)?.protectedTarget;
    const line = this.findLine(agentId);
    if (line) {
      this.moveMessagesToDeferredLaneUnderAgentLock(agentId, pool.config.separator, line, current);
      this.requestPromptCheck(line);
      return {
        success: true,
        deliveredCount: 0,
        outcome: 'deferred',
        ...(discarded && { discardedCount: expired.length }),
      };
    }
    const result = bound
      ? await this.deliverBatchToTarget(agentId, current, pool.config.separator, bound, notices)
      : await this.deliverBatch(agentId, current, pool.config.separator, notices);
    return discarded
      ? { ...result, discardedCount: (result.discardedCount ?? 0) + expired.length }
      : result;
  }

  async flushAll(): Promise<void> {
    const pendingPools = Array.from(this.pools.entries()).map(([agentId, pool]) => ({
      agentId,
      failureDisclosure: getStrictestFailureDisclosure(pool.messages),
    }));
    logger.info({ agentCount: pendingPools.length }, 'Flushing all message pools');

    await Promise.all(
      pendingPools.map(({ agentId, failureDisclosure }) =>
        this.flushNow(agentId).catch((err) => {
          logger.error(
            { agentId, error: this.disclosedLogError(failureDisclosure, err) },
            'Failed to flush pool during flushAll',
          );
        }),
      ),
    );
  }

  getPoolStats(): { agentId: string; messageCount: number; waitingMs: number }[] {
    const now = Date.now();
    const agentIds = new Set([...this.pools.keys(), ...this.deferredLanes.keys()]);
    return Array.from(agentIds).map((agentId) => {
      const pool = this.pools.get(agentId);
      const deferredLane = this.deferredLanes.get(agentId);
      const oldestMessageTime = Math.min(
        pool?.messages[0]?.timestamp ?? Number.POSITIVE_INFINITY,
        deferredLane?.messages[0]?.timestamp ?? Number.POSITIVE_INFINITY,
      );
      return {
        agentId,
        messageCount: (pool?.messages.length ?? 0) + (deferredLane?.messages.length ?? 0),
        waitingMs: now - oldestMessageTime,
      };
    });
  }

  getPoolDetails(projectId?: string): PoolDetails[] {
    const now = Date.now();
    const PREVIEW_LENGTH = 100;
    const details: PoolDetails[] = [];

    const allNotices = this.listHeldNotices();
    const agentIds = new Set([
      ...this.pools.keys(),
      ...this.deferredLanes.keys(),
      ...allNotices.keys(),
    ]);
    for (const agentId of agentIds) {
      const pool = this.pools.get(agentId);
      const deferredLane = this.deferredLanes.get(agentId);
      const notices = allNotices.get(agentId);
      const pooledMessages = messagesInAdmissionOrder(pool?.messages, deferredLane?.messages);
      if (!pooledMessages.length && !notices) continue;

      const firstMessage = pooledMessages.at(0);
      const logEntry = firstMessage && this.messageLog.getById(firstMessage.logEntryId);

      const poolProjectId =
        logEntry?.projectId ??
        pool?.projectId ??
        deferredLane?.projectId ??
        notices?.projectId ??
        'unknown';
      const agentName = logEntry?.agentName ?? notices?.agentName ?? 'unknown';

      if (projectId && poolProjectId !== projectId) continue;

      const messages = pooledMessages.map((msg) => {
        const preview =
          msg.text.length > PREVIEW_LENGTH ? msg.text.slice(0, PREVIEW_LENGTH) + '...' : msg.text;
        return {
          id: msg.logEntryId,
          preview,
          source: msg.source,
          timestamp: msg.timestamp,
        };
      });
      const holdReason =
        deferredLane && this.humanPromptState.getHoldReason(deferredLane.tmuxSessionName);
      const heldInLane =
        deferredLane && (deferredLane.requiredGeneration !== null || holdReason)
          ? deferredLane.messages.length
          : 0;
      const humanHeldMessageCount = heldInLane + (notices?.count ?? 0);
      const heldTerminal = heldInLane > 0 ? deferredLane?.tmuxSessionName : notices?.terminalName;
      const humanReleaseEligibleAt =
        heldTerminal === undefined ? null : this.getManualReleaseEligibleAt(heldTerminal);

      const detail: PoolDetails = {
        agentId,
        agentName,
        projectId: poolProjectId,
        messageCount: pooledMessages.length + (notices?.count ?? 0),
        humanHeldMessageCount,
        waitingMs: now - Math.min(firstMessage?.timestamp ?? now, notices?.since ?? now),
        messages,
      };
      if (humanReleaseEligibleAt !== null) {
        detail.humanReleaseEligibleAt = humanReleaseEligibleAt;
      }
      const input =
        heldTerminal === undefined
          ? undefined
          : this.humanPromptState.findTerminalInput(heldTerminal);
      const drafting =
        heldTerminal !== undefined &&
        this.humanPromptState.getState(heldTerminal).phase === 'draft_active';
      const heldSessionId = heldInLane > 0 ? deferredLane?.sessionId : notices?.sessionId;
      const logIds =
        heldSessionId && (drafting || input?.promptHold?.logPromptIds)
          ? this.terminalIO.logPromptIds?.(heldSessionId)
          : undefined;
      const seesMenu = !!logIds?.length || input?.seesMenu;
      const marks = heldTerminal && this.terminalIO.permissionMarks?.({ name: heldTerminal });
      if (marks && marks.length) detail.permissionMarks = marks;
      if (seesMenu && logIds?.length) {
        detail.logPromptIds = logIds;
        if (drafting) detail.hasDraft = true;
      }
      if (
        heldTerminal &&
        input?.draftEndUnproven &&
        (seesMenu || marks?.length || input.hasReportedPrompt) &&
        this.terminalIO.hasUnprovenDraft(heldTerminal)
      )
        detail.hasDraft = true;
      if (deferredLane && deferredLane.messages.length > 0) {
        const promptState = this.humanPromptState.getState(deferredLane.tmuxSessionName);
        detail.activeSessionId = deferredLane.sessionId;
        detail.deferredMessageIds = deferredLane.messages.map((m) => m.logEntryId);
        // A person can have typed into a menu, so the menu comes before the draft.
        if (seesMenu) {
          detail.holdReason = 'terminal_menu';
        } else if (promptState.phase === 'draft_active' && holdReason !== 'unsent_text') {
          detail.holdReason = 'human_draft';
        } else if (holdReason) {
          detail.holdReason = holdReason;
        } else {
          detail.holdReason = deferredLane.messages.every((m) => m.requiresProviderIdle)
            ? 'awaiting_idle'
            : 'awaiting_quiet';
          // Force delivery is never offered over an active human draft.
          detail.forceEligibleAt = deferredLane.messages[0].timestamp + FORCE_ELIGIBLE_DELAY_MS;
        }
      } else if (notices) {
        detail.holdReason = seesMenu
          ? 'terminal_menu'
          : drafting
            ? 'human_draft'
            : notices.holdReason;
      }
      details.push(detail);
    }

    details.sort((a, b) => b.waitingMs - a.waitingMs);
    return details;
  }

  /** Releases everything that waits for the prompt of the agent, inside and outside the queue. */
  async releaseHumanHeldMessages(
    agentId: string,
    projectId: string,
    {
      menuWarningShown,
      draftWarningShown,
      logPromptIds,
      permissionMarks,
      permissionWarningShown,
    }: {
      menuWarningShown?: boolean;
      draftWarningShown?: boolean;
      logPromptIds?: string[];
      permissionMarks?: PoolDetails['permissionMarks'];
      permissionWarningShown?: boolean;
    } = {},
  ): Promise<ManualHumanHoldReleaseResult> {
    return this.coordinator.withAgentLock(agentId, async () => {
      const activeSession = this.sessions.getActiveSessionForAgent(agentId);
      const tmuxSessionName = activeSession?.tmuxSessionId;
      if (!activeSession || !tmuxSessionName) return { status: 'not_found' };
      const bound = this.deferredLanes.get(agentId);
      const lane =
        bound?.sessionId === activeSession.id && bound.tmuxSessionName === tmuxSessionName
          ? bound
          : undefined;
      const terminal = this.humanPromptState.findTerminalInput(tmuxSessionName);
      const held = terminal?.holdReason !== undefined;
      const isWaiting = lane
        ? lane.requiredGeneration !== null || held
        : held && terminal.waitingNotices > 0;
      if (!isWaiting || (lane ?? this.storage.getAgentSync(agentId)).projectId !== projectId) {
        return { status: 'not_found' };
      }

      const eligibleAt = this.getManualReleaseEligibleAt(tmuxSessionName);
      if (eligibleAt === null || Date.now() < eligibleAt) {
        return { status: 'not_ready', eligibleAt };
      }

      const target = { name: tmuxSessionName };
      const lifetime = this.humanPromptState.captureTerminalInput(tmuxSessionName);
      const before = this.humanPromptState.getState(tmuxSessionName);
      const released = await this.terminalIO.releaseHolds(target, {
        menuWarningShown,
        draftWarningShown,
        logPromptIds,
        permissionMarks,
        permissionWarningShown,
      });
      // Input during the check also refuses the release, but it says nothing about a prompt.
      if (
        this.humanPromptState.findTerminalInput(tmuxSessionName) !== lifetime ||
        !this.humanPromptState.sameInput(tmuxSessionName, before)
      )
        return {
          status: 'not_ready',
          eligibleAt: this.getManualReleaseEligibleAt(tmuxSessionName),
        };
      if (!released) return { status: 'prompt_open' };
      const state = this.humanPromptState.getState(tmuxSessionName);
      if (state.phase !== 'draft_active') {
        if (held || terminal?.promptHold) {
          if (lane) this.resumeDeferredLaneUnderAgentLock(lane);
          this.broadcastPoolsUpdate();
          return { status: 'released' };
        }
        return { status: 'not_ready', eligibleAt: null };
      }
      const transition = this.humanPromptState.transitionToAwaiting(
        tmuxSessionName,
        state.generation,
        true,
        'verified',
      );
      if (!transition.accepted) {
        return { status: 'not_ready', eligibleAt: null };
      }

      this.handleHumanPromptStateChangedUnderAgentLock(agentId, {
        sessionId: activeSession.id,
        tmuxSessionName,
        generation: transition.state.generation,
        phase: 'awaiting_stable_idle',
      });
      return { status: 'released' };
    });
  }

  /** Null when no person has to confirm anything. */
  private getManualReleaseEligibleAt(tmuxSessionName: string): number | null {
    const draft = this.humanPromptState.getManualReleaseEligibleAt(tmuxSessionName);
    const hold = this.humanPromptState.findTerminalInput(tmuxSessionName)?.releaseEligibleAt;
    return hold === undefined ? draft : Math.max(draft ?? 0, hold);
  }

  async forceDeferredDelivery(
    agentId: string,
    projectId: string,
    sessionId: string,
    messageIds: string[],
  ): Promise<ForceDeferredResult> {
    let forceClaim: DeferredLaneClaim | null = null;
    const rejection = await this.coordinator.withAgentLock(
      agentId,
      async (): Promise<ForceDeferredResult | null> => {
        const lane = this.deferredLanes.get(agentId);
        const activeSession = this.sessions.getActiveSessionForAgent(agentId);
        const session = this.sessions.getSession(sessionId);
        if (
          !lane ||
          lane.projectId !== projectId ||
          lane.sessionId !== sessionId ||
          !session ||
          session.status !== 'running' ||
          session.tmuxSessionId !== lane.tmuxSessionName ||
          activeSession?.id !== sessionId
        ) {
          return { status: 'not_found' };
        }
        if (lane.activeClaim) {
          return { status: 'conflict', reason: 'Delivery already in progress' };
        }
        const laneIds = lane.messages.map((m) => m.logEntryId);
        if (
          messageIds.length !== laneIds.length ||
          !messageIds.every((id, i) => id === laneIds[i])
        ) {
          return { status: 'conflict', reason: 'Message batch has changed' };
        }
        if (this.humanPromptState.getOperatorHold(lane.tmuxSessionName)) {
          return { status: 'conflict', reason: PROMPT_NOT_CLEAR_REASON };
        }
        const oldest = lane.messages[0];
        if (!oldest || Date.now() - oldest.timestamp < FORCE_ELIGIBLE_DELAY_MS) {
          return { status: 'conflict', reason: 'Messages not yet eligible for force send' };
        }
        const hasDraft = () =>
          this.humanPromptState.getForceSnapshot(lane.tmuxSessionName) === null;
        const target = { name: lane.tmuxSessionName };
        // Only Release warns about unsent text, so here the box is still checked.
        const options = { keepsStoppedText: true };
        if (!hasDraft() && !(await this.terminalIO.releaseHolds(target, options)))
          return { status: 'conflict', reason: PROMPT_OPEN_REASON, promptOpen: true };
        // A person can start a draft during the request.
        const forceSnapshot = this.humanPromptState.getForceSnapshot(lane.tmuxSessionName);
        if (!forceSnapshot) {
          return { status: 'conflict', reason: 'Active human draft prevents force send' };
        }

        forceClaim = this.startDeferredClaimUnderAgentLock(agentId, lane, {
          quietSnapshot: null,
          forceSnapshot,
        });
        return forceClaim ? null : { status: 'conflict', reason: FORCE_REFUSED_DISABLED_REASON };
      },
    );
    if (rejection) return rejection;

    const result = await this.deliverDeferredClaim(forceClaim!);
    if (result.outcome === 'deferred' && this.storage.isAgentDisabled(agentId)) {
      return { status: 'conflict', reason: FORCE_REFUSED_DISABLED_REASON };
    }
    if (result.outcome === 'delivered') {
      return { status: 'delivered', deliveredCount: result.deliveredCount ?? 0 };
    }
    if (result.outcome === 'unconfirmed') {
      return { status: 'unconfirmed', deliveredCount: result.deliveredCount ?? 0 };
    }
    if (result.outcome === 'deferred') {
      const { heldBy } = result;
      const reason = heldBy ? HELD_REASONS[heldBy] : 'Input changed before paste';
      return { status: 'deferred', reason };
    }
    return { status: 'failed', reason: result.reason ?? 'Delivery failed' };
  }

  async onModuleDestroy(): Promise<void> {
    this.closing = true;
    this.unwatchHolds();
    this.noticeShutdown.abort();
    for (const pending of this.preparing) pending.controller.abort();
    const poolStats = this.getPoolStats();
    const totalMessages = poolStats.reduce((sum, p) => sum + p.messageCount, 0);

    logger.info(
      { agentCount: poolStats.length, totalMessages },
      'Shutting down message pool, flushing default lanes and failing deferred lanes...',
    );

    for (const [agentId, pool] of this.pools.entries()) {
      if (pool.timer) {
        clearTimeout(pool.timer);
        pool.timer = null;
      }
      if (pool.maxWaitTimer) {
        clearTimeout(pool.maxWaitTimer);
        pool.maxWaitTimer = null;
      }
      logger.debug({ agentId }, 'Cleared timers for agent pool');
    }

    const deferredLanes = Array.from(this.deferredLanes.values());
    const deferredSettlements = deferredLanes.map(async (lane) => {
      const detachment = await this.coordinator.withAgentLock(lane.agentId, async () => {
        const current = this.deferredLanes.get(lane.agentId);
        return current === lane
          ? this.detachDeferredLaneUnderAgentLock(lane, 'Service stopped before deferred delivery')
          : null;
      });
      if (detachment) await this.settleDeferredLaneDetachment(detachment, false);
    });
    if (deferredLanes.length > 0) {
      logger.info(
        {
          agentCount: deferredLanes.length,
          totalMessages: deferredLanes.reduce((sum, lane) => sum + lane.messages.length, 0),
        },
        'Settling deferred delivery lanes before terminal shutdown',
      );
    }

    const SHUTDOWN_TIMEOUT_MS = 5000;
    const shutdownWork = Promise.all([
      ...deferredSettlements,
      ...this.peerWork,
      this.flushAll(),
    ]).then(() => undefined);
    let timeout: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<void>((resolve) => {
      timeout = setTimeout(() => {
        this.shutdownDeadline.abort();
        const remainingPools = this.pools.size;
        const remainingMessages = this.getPoolStats().reduce(
          (sum, pool) => sum + pool.messageCount,
          0,
        );
        if (remainingMessages > 0) {
          logger.warn(
            { remainingPools, remainingMessages, timeoutMs: SHUTDOWN_TIMEOUT_MS },
            'Shutdown flush timeout reached, some messages may be lost',
          );
        }
        resolve();
      }, SHUTDOWN_TIMEOUT_MS);
    });

    await Promise.race([shutdownWork, timeoutPromise]);
    if (timeout) clearTimeout(timeout);
    for (const lane of deferredLanes) {
      if (lane.requiredGeneration !== null)
        this.humanPromptState.clearSession(lane.tmuxSessionName);
    }
    void shutdownWork.catch((error: unknown) =>
      logger.error({ error }, 'Message pool shutdown settlement failed'),
    );
    logger.info('Message pool shutdown complete');
  }

  // ─── Public log accessors (delegate to MessageLogService) ──────────────

  getMessageLog(options?: {
    projectId?: string;
    agentId?: string;
    status?: MessageLogEntry['status'];
    source?: string;
    limit?: number;
  }): MessageLogEntry[] {
    return this.messageLog.query(options);
  }

  getMessageById(messageId: string): MessageLogEntry | null {
    return this.messageLog.getMessageById(messageId);
  }

  @OnCatalogEvent(sessionHumanPromptStateChangedEvent.name, { suppressErrors: false })
  async handleHumanPromptStateChanged(
    event: SessionHumanPromptStateChangedEventPayload,
    signal?: AbortSignal,
  ): Promise<void> {
    const session = this.sessions.getSession(event.sessionId);
    if (!session?.agentId || session.tmuxSessionId !== event.tmuxSessionName) return;
    const agentId = session.agentId;

    while (true) {
      const step: { done: true } | { detachment: DeferredLaneDetachment } =
        await this.coordinator.withAgentLock(
          agentId,
          async () => {
            const existingLane = this.deferredLanes.get(agentId);
            const activeSession = existingLane && this.sessions.getActiveSessionForAgent(agentId);
            if (activeSession?.id === event.sessionId) {
              const detachment = this.detachReplacedLaneUnderAgentLock(existingLane, activeSession);
              if (detachment) return { detachment };
            }
            this.handleHumanPromptStateChangedUnderAgentLock(agentId, event);
            return { done: true };
          },
          signal,
        );
      if ('done' in step) return;
      await this.settleDeferredLaneDetachment(step.detachment);
    }
  }

  private handleHumanPromptStateChangedUnderAgentLock(
    agentId: string,
    event: SessionHumanPromptStateChangedEventPayload,
  ): void {
    if (this.closing) return;
    const state = this.humanPromptState.getState(event.tmuxSessionName);
    if (state.generation !== event.generation || state.phase !== event.phase) return;
    if (event.phase === 'draft_active') {
      const pool = this.pools.get(agentId);
      const lifetime = this.terminals.get(event.sessionId)?.disposedSignal;
      const target =
        lifetime &&
        pool?.messages.find((message) => message.protectedTarget?.lifetime === lifetime)
          ?.protectedTarget;
      if (pool && target && this.getCurrentTarget(agentId, target)) {
        const messages = this.takeProtectedMessages(agentId, target);
        this.moveMessagesToDeferredLaneUnderAgentLock(
          agentId,
          pool.config.separator,
          target,
          messages,
        );
      }
    }

    const lane = this.deferredLanes.get(agentId);
    if (
      !lane ||
      lane.sessionId !== event.sessionId ||
      lane.tmuxSessionName !== event.tmuxSessionName
    ) {
      return;
    }

    this.rebindLaneGeneration(lane, event.generation);
    if (event.phase === 'draft_active') {
      this.clearDeferredLaneTimer(lane);
    } else {
      this.ensureHumanQuietTimerUnderAgentLock(lane);
    }
    this.broadcastPoolsUpdate();
  }

  private takeProtectedMessages(agentId: string, target: ProtectedDeliveryTarget): QueuedMessage[] {
    return this.takePooledMessages(
      agentId,
      (message) =>
        message.protectedTarget?.lifetime === target.lifetime &&
        message.protectedTarget.admissionFence === target.admissionFence,
    );
  }

  private takePooledMessages(
    agentId: string,
    matches: (message: QueuedMessage) => boolean,
  ): QueuedMessage[] {
    const pool = this.pools.get(agentId);
    if (!pool) return [];
    const held = pool.messages.filter(matches);
    pool.messages = pool.messages.filter((message) => !matches(message));
    if (pool.messages.length === 0) {
      this.clearPoolTimers(pool);
      this.pools.delete(agentId);
    }
    return held;
  }

  @OnCatalogEvent('session.activity.changed', { async: true })
  async handleSessionActivityChanged(event: SessionActivityChangedEventPayload): Promise<void> {
    const session = this.sessions.getSession(event.sessionId);
    if (!session?.agentId) return;
    // A turn that starts or ends can have cleared the prompt or answered the provider.
    if (session.tmuxSessionId)
      this.humanPromptState.findTerminalInput(session.tmuxSessionId)?.requestHoldCheck();
    if (event.state !== 'idle') return;

    await this.flushDeferredLane(session.agentId, event.sessionId);
  }

  @OnEvent(SESSION_TURN_HOOK_SIGNAL)
  handleTurnHook({ sessionId, kind, firedAtMs }: SessionTurnHookSignal): void {
    if (kind === 'prompt-submitted') this.recordTurnStart(sessionId, firedAtMs);
    const terminal = this.terminals.get(sessionId);
    if (terminal)
      this.humanPromptState.findTerminalInput(terminal.tmuxSessionName)?.requestPromptCheck();
  }

  @OnEvent(SESSION_TRANSCRIPT_TURN_SIGNAL)
  handleTranscriptTurn({ sessionId, turn }: SessionTranscriptTurnSignal): void {
    if (turn?.open && turn.atMs !== null) this.recordTurnStart(sessionId, turn.atMs);
  }

  private recordTurnStart(sessionId: string, startedAt: number): void {
    const terminal = this.terminals.get(sessionId);
    if (!terminal) return;
    this.humanPromptState.findTerminalInput(terminal.tmuxSessionName)?.recordTurnStart(startedAt);
  }

  /** Runs after each change of a hold, also from inside a pane operation: never wait here. */
  private followHold(name: string): void {
    const agentId = this.closing ? undefined : this.findAgentOfTerminal(name);
    if (!agentId) return;
    // The lock lets a delivery that was just refused put its messages back into the lane first.
    void this.coordinator
      .withAgentLock(agentId, async () => {
        const lane = this.deferredLanes.get(agentId);
        if (lane && sanitizeTmuxSessionName(lane.tmuxSessionName) === name) {
          this.resumeDeferredLaneUnderAgentLock(lane);
        }
        this.broadcastPoolsUpdate();
        this.reportHoldUnderAgentLock(agentId, name);
      })
      .catch((error) => logger.error({ agentId, error }, 'Could not follow a prompt hold'));
  }

  private findAgentOfTerminal(name: string): string | undefined {
    for (const sessionId of this.terminals.list()) {
      const terminal = this.terminals.get(sessionId);
      if (terminal && sanitizeTmuxSessionName(terminal.tmuxSessionName) === name)
        return this.sessions.getSession(sessionId)?.agentId ?? undefined;
    }
    return undefined;
  }

  /** By agent: what waits outside the queue for a clear prompt. */
  private listHeldNotices(): Map<string, HeldNotices> {
    const held = new Map<string, HeldNotices>();
    for (const sessionId of this.terminals.list()) {
      const terminalName = this.terminals.get(sessionId)?.tmuxSessionName;
      const input = terminalName
        ? this.humanPromptState.findTerminalInput(terminalName)
        : undefined;
      if (!terminalName || !input?.holdReason || input.waitingNotices === 0) continue;
      const agentId = this.sessions.getSession(sessionId)?.agentId;
      if (!agentId) continue;
      const { name: agentName, projectId } = this.storage.getAgentSync(agentId);
      const { holdReason, waitingNotices: count, noticesWaitSince: since = Date.now() } = input;
      held.set(agentId, {
        sessionId,
        terminalName,
        holdReason,
        agentName,
        projectId,
        count,
        since,
      });
    }
    return held;
  }

  private reportHoldUnderAgentLock(agentId: string, name: string): void {
    const terminal = this.humanPromptState.findTerminalInput(name);
    if (!terminal) return;
    const waiting = this.getSharedQueuedCount(agentId) + terminal.waitingNotices;
    if (waiting === 0) return;
    const report = (reason: HoldReason) => {
      terminal.markHoldReported(reason);
      recordMessagesHeld(this.journal, this.storage.getAgentSync(agentId), waiting, reason);
    };
    const { promptHold, operatorHold } = terminal;
    if (promptHold && !promptHold.released && !promptHold.reported) report(promptHold.reason);
    if (
      operatorHold?.notClear &&
      !operatorHold.reported &&
      this.humanPromptState.getState(name).phase !== 'draft_active'
    )
      report('operator_input');
  }

  /**
   * The session where a new message must line up behind the ones that wait for a clear prompt.
   * Undefined when nothing waits in order.
   */
  private findLine(agentId: string): LaneTarget | undefined {
    if (this.closing || !this.humanPromptState.hasAnyLine()) return undefined;
    const name = this.sessions.getActiveSessionForAgent(agentId)?.tmuxSessionId;
    const terminal = name && this.humanPromptState.findTerminalInput(name);
    if (!terminal || !(terminal.promptHold || terminal.hasLine || terminal.hasLogDraft))
      return undefined;
    return this.laneTarget({ agentId });
  }

  private requestPromptCheck({ tmuxSessionName }: Pick<LaneTarget, 'tmuxSessionName'>): void {
    this.humanPromptState.findTerminalInput(tmuxSessionName)?.requestPromptCheck();
  }

  /** A later message must not overtake what waits for this terminal, or a notice on its way. */
  private mustKeepOrder(terminal: TerminalInputState | undefined): boolean {
    return (
      terminal !== undefined &&
      (terminal.holdReason !== undefined || terminal.hasLine || terminal.hasLogDraft)
    );
  }

  /** Tells the terminal what waits for it. Call it after each change of the messages of a lane. */
  private reportWaitingQueueUnderAgentLock(lane: AgentDeferredLane): void {
    const terminal = this.humanPromptState.findTerminalInput(lane.tmuxSessionName);
    if (!terminal) return;
    const isWaiting = this.deferredLanes.get(lane.agentId) === lane && lane.messages.length > 0;
    // Messages that wait for an idle provider hold nothing else back.
    const oldest = isWaiting
      ? lane.messages.find((message) => !message.requiresProviderIdle)
      : undefined;
    if (!oldest) lane.keepsOrder = false;
    const report = () =>
      terminal.setWaitingQueue(
        isWaiting
          ? { since: oldest?.timestamp ?? Infinity, keepsOrder: lane.keepsOrder }
          : undefined,
      );
    report();
    if (!oldest || lane.keepsOrder || !this.mustKeepOrder(terminal)) return;
    lane.keepsOrder = true;
    report();
  }

  @OnCatalogEvent('session.stopped', { async: true })
  async handleSessionStopped(event: SessionStoppedEventPayload): Promise<void> {
    this.cancelSessionPreparations(event.sessionId);
    const session = this.sessions.getSession(event.sessionId);
    if (!session?.agentId) return;
    const agentId = session.agentId;

    await this.failMatchingDeferredLane(
      agentId,
      event.sessionId,
      'Target session stopped before deferred delivery',
    );
  }

  @OnCatalogEvent('session.crashed', { async: true })
  async handleSessionCrashed(event: SessionCrashedEventPayload): Promise<void> {
    this.cancelSessionPreparations(event.sessionId);
    const session = this.sessions.getSession(event.sessionId);
    if (!session?.agentId) return;
    const agentId = session.agentId;

    await this.failMatchingDeferredLane(
      agentId,
      event.sessionId,
      'Target session crashed before deferred delivery',
    );
  }

  // ─── Private delivery methods ──────────────────────────────────────────

  private async flushDeferredLane(
    agentId: string,
    expectedSessionId: string,
    quietGraceElapsed = false,
  ): Promise<FlushResult> {
    const claim = await this.coordinator.withAgentLock(agentId, async () =>
      this.claimDeferredLaneUnderAgentLock(agentId, expectedSessionId, quietGraceElapsed),
    );
    if (!claim) return { success: true, deliveredCount: 0 };

    return this.deliverDeferredClaim(claim);
  }

  private async deliverDeferredClaim(first: DeferredLaneClaim): Promise<FlushResult> {
    const notices: PeerNotice[] = [];
    let current: DeferredLaneClaim | null = first;
    let deliveredCount = 0;
    let unconfirmed = false;
    let deferred = false;
    let heldBy: HoldReason | undefined;
    let failure: FlushResult | undefined;
    while (current) {
      const claim: DeferredLaneClaim = current;
      const result = await this.deliverBatchToTarget(
        claim.agentId,
        claim.messages,
        claim.separator,
        { sessionId: claim.sessionId, tmuxSessionName: claim.tmuxSessionName },
        notices,
        claim,
      );
      current = await this.coordinator.withAgentLock(claim.agentId, async () =>
        this.completeDeferredClaimUnderAgentLock(claim),
      );
      deliveredCount += result.deliveredCount ?? 0;
      if (!result.success) failure ??= result;
      if (result.outcome === 'unconfirmed') unconfirmed = true;
      heldBy ??= result.heldBy;
      if (result.outcome === 'deferred' || (!current && claim.remaining.length)) deferred = true;
    }
    if (notices.length) await this.dispatchPeerNotices(notices);
    if (failure) {
      const disclosure = getStrictestFailureDisclosure([...first.messages, ...first.remaining]);
      return disclosure === 'project-safe'
        ? { ...failure, reason: PROJECT_SAFE_DELIVERY_ERROR }
        : failure;
    }
    if (deferred) return { success: true, deliveredCount, outcome: 'deferred', heldBy };
    return { success: true, deliveredCount, outcome: unconfirmed ? 'unconfirmed' : 'delivered' };
  }

  private claimDeferredLaneUnderAgentLock(
    agentId: string,
    expectedSessionId: string,
    quietGraceElapsed: boolean,
  ): DeferredLaneClaim | null {
    const lane = this.deferredLanes.get(agentId);
    const expectedSession = this.sessions.getSession(expectedSessionId);
    const activeSession = this.sessions.getActiveSessionForAgent(agentId);
    if (
      !lane ||
      lane.activeClaim ||
      lane.sessionId !== expectedSessionId ||
      expectedSession?.status !== 'running' ||
      expectedSession.tmuxSessionId !== lane.tmuxSessionName ||
      activeSession?.id !== expectedSessionId ||
      // Also checked where every claim starts; refusing here keeps the quiet-timer branches
      // below from re-arming while the agent is disabled. Last, because it reads storage and
      // most calls have no lane.
      this.storage.isAgentDisabled(agentId)
    ) {
      return null;
    }

    let quietSnapshot: HumanPromptQuietSnapshot | null = null;
    if (lane.requiredGeneration !== null) {
      quietSnapshot = this.humanPromptState.getQuietSnapshot(lane.tmuxSessionName);
      if (
        !quietGraceElapsed ||
        !quietSnapshot ||
        quietSnapshot.expectedGeneration !== lane.requiredGeneration ||
        !lane.quietBaseline ||
        !this.quietSnapshotsEqual(lane.quietBaseline, quietSnapshot)
      ) {
        const current = this.humanPromptState.getState(lane.tmuxSessionName);
        if (current.phase === 'inactive') {
          lane.requiredGeneration = null;
          lane.quietBaseline = null;
        } else {
          this.rebindLaneGeneration(lane, current.generation);
          if (current.phase === 'awaiting_stable_idle') {
            this.ensureHumanQuietTimerUnderAgentLock(lane, true);
          }
          return null;
        }
      }
    }

    if (this.humanPromptState.getHoldDelay(lane.tmuxSessionName) > 0) {
      this.resumeDeferredLaneUnderAgentLock(lane);
      return null;
    }
    // The end of the older notice resumes the lane.
    if (this.humanPromptState.findTerminalInput(lane.tmuxSessionName)?.isQueueNext() === false)
      return null;

    const claim = this.startDeferredClaimUnderAgentLock(agentId, lane, {
      quietSnapshot: lane.requiredGeneration !== null ? quietSnapshot : null,
      forceSnapshot: null,
    });
    if (!claim && !this.closing) {
      if (lane.requiredGeneration !== null) this.ensureHumanQuietTimerUnderAgentLock(lane, true);
      this.terminalIO.settleHoldWithoutDelivery({ name: lane.tmuxSessionName });
    }
    return claim;
  }

  /** What may go out now: a message for an idle provider waits only for itself. */
  private dueMessages(
    lane: AgentDeferredLane,
    messages: readonly QueuedMessage[],
    isForced: boolean,
  ): readonly QueuedMessage[] {
    if (isForced || this.sessions.getSession(lane.sessionId)?.activityState === 'idle')
      return messages;
    return messages.filter((message) => !message.requiresProviderIdle);
  }

  /**
   * The one place that decides what may go out now. Returns null when nothing may, or when an older
   * message came back into the lane in front of the rest of `previous`. Also null for a disabled
   * agent: the lane and its timer stay as they are, and the stop that follows Disable fails the lane.
   */
  private startDeferredClaimUnderAgentLock(
    agentId: string,
    lane: AgentDeferredLane,
    snapshots: Pick<DeferredLaneClaim, 'quietSnapshot' | 'forceSnapshot'>,
    previous?: DeferredLaneClaim,
  ): DeferredLaneClaim | null {
    if (this.closing || this.storage.isAgentDisabled(agentId)) return null;
    const isForced = snapshots.forceSnapshot !== null;
    const due = this.dueMessages(lane, lane.messages, isForced);
    const selection = previous ? this.dueMessages(lane, previous.remaining, isForced) : due;
    if (!selection.length || selection.some((message, i) => message !== due[i])) return null;
    this.clearDeferredLaneTimer(lane);
    let resolveCompletion!: (failureLane: AgentDeferredLane | null) => void;
    const completion = new Promise<AgentDeferredLane | null>((resolve) => {
      resolveCompletion = resolve;
    });
    const messages = firstDeliveryGroup(selection);
    const claim: DeferredLaneClaim = {
      agentId,
      remaining: selection.slice(messages.length),
      releaseTarget:
        previous?.releaseTarget ??
        selection.find((message) => message.protectedTarget)?.protectedTarget,
      sessionId: lane.sessionId,
      tmuxSessionName: lane.tmuxSessionName,
      projectId: lane.projectId,
      messages,
      separator: previous?.separator ?? lane.separator,
      prompt: previous?.prompt ?? this.humanPromptState.getState(lane.tmuxSessionName),
      ...snapshots,
      state: { phase: 'preparing' },
      completion,
      resolveCompletion,
    };
    lane.activeClaim = claim;
    // A new message could otherwise reach the pane between two groups.
    if (!lane.keepsOrder && claim.remaining.some((message) => !message.requiresProviderIdle)) {
      lane.keepsOrder = true;
      this.reportWaitingQueueUnderAgentLock(lane);
    }
    return claim;
  }

  private completeDeferredClaimUnderAgentLock(claim: DeferredLaneClaim): DeferredLaneClaim | null {
    const { state } = claim;
    if (state.phase === 'complete') return null;
    let next: DeferredLaneClaim | null = null;
    const cancelled = state.phase === 'preparing' && state.cancellationReason;
    const deferred = state.phase !== 'settling' && !cancelled;
    const lane = this.deferredLanes.get(claim.agentId);
    if (lane?.activeClaim === claim) {
      lane.activeClaim = null;
      if (state.phase === 'settling') {
        lane.messages.splice(0, lane.messages.length, ...unclaimedMessages(lane, claim));
      }
      if (!lane.messages.length) {
        this.clearDeferredLaneTimer(lane);
        this.deferredLanes.delete(claim.agentId);
      }
      this.reportWaitingQueueUnderAgentLock(lane);
      if (lane.messages.length) {
        if (state.phase === 'settling' && claim.remaining.length) {
          // A successful first-write guard can consume awaiting_stable_idle. Never
          // take a fresh generation or input epoch on behalf of the original release.
          const inactive = claim.prompt.phase === 'inactive';
          next = this.startDeferredClaimUnderAgentLock(
            claim.agentId,
            lane,
            {
              quietSnapshot: inactive ? null : claim.quietSnapshot,
              forceSnapshot:
                inactive && claim.forceSnapshot
                  ? { ...claim.forceSnapshot, phase: 'inactive' }
                  : claim.forceSnapshot,
            },
            claim,
          );
        }
        if (!next) this.resumeDeferredLaneUnderAgentLock(lane);
      }
      this.broadcastPoolsUpdate();
    }
    claim.state = { phase: 'complete' };
    claim.resolveCompletion(
      claim.detachReason && deferred
        ? this.copyDeferredLaneWithMessages(claim, claim.messages)
        : null,
    );
    return next;
  }

  private resumeDeferredLaneUnderAgentLock(lane: AgentDeferredLane): void {
    if (this.closing || lane.activeClaim) return;
    const state = this.humanPromptState.getState(lane.tmuxSessionName);
    this.clearDeferredLaneTimer(lane);
    if (state.phase === 'inactive') {
      lane.requiredGeneration = null;
      lane.quietTimer = setTimeout(() => {
        lane.quietTimer = null;
        void this.flushDeferredLane(lane.agentId, lane.sessionId).catch((error) =>
          logger.error({ agentId: lane.agentId, error }, 'Deferred follow-up delivery failed'),
        );
      }, this.humanPromptState.getHoldDelay(lane.tmuxSessionName));
    } else {
      this.rebindLaneGeneration(lane, state.generation);
      if (state.phase === 'awaiting_stable_idle') {
        this.ensureHumanQuietTimerUnderAgentLock(lane);
      }
    }
  }

  private async failMatchingDeferredLane(
    agentId: string,
    sessionId: string,
    reason: string,
    notifySenders = true,
  ): Promise<void> {
    const detachment = await this.coordinator.withAgentLock(agentId, async () => {
      const lane = this.deferredLanes.get(agentId);
      return !lane || lane.sessionId !== sessionId
        ? null
        : this.detachDeferredLaneUnderAgentLock(lane, reason);
    });
    if (detachment) {
      await this.settleDeferredLaneDetachment(detachment, notifySenders);
    }
  }

  private detachDeferredLaneUnderAgentLock(
    lane: AgentDeferredLane,
    reason: string,
  ): DeferredLaneDetachment {
    if (this.deferredLanes.get(lane.agentId) === lane) {
      this.deferredLanes.delete(lane.agentId);
      this.reportWaitingQueueUnderAgentLock(lane);
    }
    this.clearDeferredLaneTimer(lane);

    const claim = lane.activeClaim;
    lane.activeClaim = null;
    if (!claim) {
      return {
        reason,
        failureLane: this.copyDeferredLaneWithMessages(lane, lane.messages),
        claimCompletion: null,
      };
    }

    claim.detachReason = reason;
    if (claim.state.phase === 'preparing') {
      claim.state = { phase: 'preparing', cancellationReason: reason };
      for (const pending of this.preparing) {
        if (pending.claim === claim) pending.controller.abort();
      }
      return {
        reason,
        failureLane: this.copyDeferredLaneWithMessages(lane, lane.messages),
        claimCompletion: null,
      };
    }

    const remaining = unclaimedMessages(lane, claim);
    return {
      reason,
      failureLane: remaining.length ? this.copyDeferredLaneWithMessages(lane, remaining) : null,
      claimCompletion: claim.completion,
    };
  }

  private async settleDeferredLaneDetachment(
    detachment: DeferredLaneDetachment,
    notifySenders = true,
  ): Promise<void> {
    const notices: PeerNotice[] = [];
    if (detachment.failureLane) {
      this.failDeferredLane(detachment.failureLane, detachment.reason, notices);
    }
    const lateFailureLane = await detachment.claimCompletion;
    if (lateFailureLane) this.failDeferredLane(lateFailureLane, detachment.reason, notices);
    if (notifySenders && notices.length) await this.dispatchPeerNotices(notices);
  }

  private copyDeferredLaneWithMessages(
    lane: Pick<
      AgentDeferredLane,
      'sessionId' | 'tmuxSessionName' | 'agentId' | 'projectId' | 'separator'
    >,
    messages: QueuedMessage[],
  ): AgentDeferredLane {
    return {
      sessionId: lane.sessionId,
      tmuxSessionName: lane.tmuxSessionName,
      agentId: lane.agentId,
      projectId: lane.projectId,
      messages: [...messages],
      separator: lane.separator,
      requiredGeneration: null,
      quietTimer: null,
      quietBaseline: null,
      activeClaim: null,
      keepsOrder: false,
    };
  }

  // Each receipt keeps its own disclosure policy, even in a mixed batch.
  private recordBatchFailure(
    batchId: string,
    messages: readonly QueuedMessage[],
    reason: string,
    failureCode: DeliveryFailureCode,
  ): void {
    for (const message of messages) {
      const failure = classifyDeliveryFailure(message.failureDisclosure, reason, failureCode);
      this.failReceipt(message, { batchId, ...failure });
    }
    this.broadcastPoolsUpdate();
  }

  private failDeferredLane(lane: AgentDeferredLane, reason: string, notices?: PeerNotice[]): void {
    this.clearDeferredLaneTimer(lane);
    const batchId = randomUUID();
    const failureDisclosure = getStrictestFailureDisclosure(lane.messages);
    const batchFailure = classifyDeliveryFailure(failureDisclosure, reason, 'no_active_session');
    this.recordBatchFailure(batchId, lane.messages, reason, 'no_active_session');

    logger.warn(
      {
        agentId: lane.agentId,
        sessionId: lane.sessionId,
        messageCount: lane.messages.length,
        error: batchFailure.error,
      },
      'Deferred delivery lane discarded',
    );

    if (notices)
      this.collectGenericNotice(notices, lane.agentId, lane.messages, batchFailure.error);
  }

  private clearPoolTimers(pool: AgentPool): void {
    if (pool.timer) clearTimeout(pool.timer);
    if (pool.maxWaitTimer) clearTimeout(pool.maxWaitTimer);
    pool.timer = null;
    pool.maxWaitTimer = null;
  }

  private clearDeferredLaneTimer(lane: AgentDeferredLane): void {
    if (lane.quietTimer) clearTimeout(lane.quietTimer);
    lane.quietTimer = null;
    lane.quietBaseline = null;
  }

  private rebindLaneGeneration(lane: AgentDeferredLane, generation: number): void {
    if (lane.requiredGeneration !== generation) this.clearDeferredLaneTimer(lane);
    lane.requiredGeneration = generation;
    for (const message of lane.messages) message.heldGeneration = generation;
  }

  private ensureHumanQuietTimerUnderAgentLock(lane: AgentDeferredLane, restart = false): void {
    if (lane.activeClaim || this.closing) return;
    if (restart) this.clearDeferredLaneTimer(lane);
    if (lane.quietTimer) return;

    const snapshot = this.humanPromptState.getQuietSnapshot(lane.tmuxSessionName);
    if (!snapshot || snapshot.expectedGeneration !== lane.requiredGeneration) return;
    lane.quietBaseline = snapshot;
    const holdDelay = this.humanPromptState.getHoldDelay(lane.tmuxSessionName);
    lane.quietTimer = setTimeout(
      () => {
        lane.quietTimer = null;
        void this.flushDeferredLane(lane.agentId, lane.sessionId, true).catch((error) =>
          logger.error({ agentId: lane.agentId, error }, 'Human-quiet delivery failed'),
        );
      },
      Math.max(HUMAN_DRAFT_IDLE_GRACE_MS, holdDelay),
    );
  }

  private quietSnapshotsEqual(
    left: HumanPromptQuietSnapshot,
    right: HumanPromptQuietSnapshot,
  ): boolean {
    return (
      left.expectedGeneration === right.expectedGeneration &&
      left.executedInputEpoch === right.executedInputEpoch
    );
  }

  private moveMessagesToDeferredLaneUnderAgentLock(
    agentId: string,
    separator: string,
    target: LaneTarget,
    messages: QueuedMessage[],
  ): void {
    let lane = this.deferredLanes.get(agentId);
    if (!lane) {
      lane = this.copyDeferredLaneWithMessages({ ...target, agentId, separator }, []);
      this.deferredLanes.set(agentId, lane);
    }
    lane.separator = separator;
    lane.messages.push(...messages);
    lane.messages.sort(byAdmissionOrder);
    this.reportWaitingQueueUnderAgentLock(lane);
    if (lane.keepsOrder) {
      this.movePoolToLaneUnderAgentLock(lane);
      this.reportWaitingQueueUnderAgentLock(lane);
    }
    this.resumeDeferredLaneUnderAgentLock(lane);
    this.broadcastPoolsUpdate();
  }

  private movePoolToLaneUnderAgentLock(lane: AgentDeferredLane): void {
    const pool = this.pools.get(lane.agentId);
    if (!pool) return;
    const lifetime = this.terminals.get(lane.sessionId)?.disposedSignal;
    const belongs = ({ protectedTarget }: QueuedMessage) =>
      !protectedTarget || protectedTarget.lifetime === lifetime;
    const moved = this.takePooledMessages(lane.agentId, belongs);
    lane.messages.push(...moved);
    lane.messages.sort(byAdmissionOrder);
  }

  /** The session that a message without its own target would reach now. */
  private laneTarget(input: Pick<ResolvedEnqueueInput, 'agentId'>): LaneTarget | undefined {
    const session = this.sessions.getActiveSessionForAgent(input.agentId);
    if (!session?.tmuxSessionId) return undefined;
    const { projectId } = this.storage.getAgentSync(input.agentId);
    return { projectId, sessionId: session.id, tmuxSessionName: session.tmuxSessionId };
  }

  private detachReplacedLaneUnderAgentLock(
    lane: AgentDeferredLane | undefined,
    session: ReturnType<SessionsService['getActiveSessionForAgent']>,
  ): DeferredLaneDetachment | null {
    if (!lane) return null;
    if (
      lane.sessionId === session?.id &&
      lane.tmuxSessionName === session.tmuxSessionId &&
      !lane.messages.some((message) => message.protectedTarget?.lifetime.aborted)
    )
      return null;
    return this.detachDeferredLaneUnderAgentLock(
      lane,
      'Target session was replaced before deferred delivery',
    );
  }

  private getCurrentTarget(
    agentId: string,
    target: ProtectedDeliveryTarget,
    session = this.sessions.getActiveSessionForAgent(agentId),
  ) {
    return session?.id === target.sessionId &&
      session.status === 'running' &&
      session.agentId === agentId &&
      session.tmuxSessionId === target.tmuxSessionName &&
      !target.lifetime.aborted &&
      this.terminals.get(session.id)?.disposedSignal === target.lifetime
      ? session
      : null;
  }

  private prepareDelivery(
    agentId: string,
    target: ProtectedDeliveryTarget,
    messages: readonly Pick<PooledMessage, 'source' | 'protectedTarget'>[],
    claim?: DeferredLaneClaim,
  ): DeliveryPreparation {
    const controller = new AbortController();
    const before = claim?.prompt ?? this.humanPromptState.getState(target.tmuxSessionName);
    const requiresIdle =
      claim &&
      !claim.forceSnapshot &&
      claim.messages.some((message) => message.requiresProviderIdle);
    const notice = messages.some((message) => message.source === FAILURE_NOTICE_SOURCE);
    const signals = [controller.signal, target.lifetime, this.shutdownDeadline.signal];
    if (notice) signals.push(this.noticeShutdown.signal);
    const guard = {
      signal: AbortSignal.any(signals),
      allowRecovery:
        !notice && !this.closing && messages.every((message) => message.protectedTarget),
      isCurrent: (writePossible: boolean) => {
        const session = this.getCurrentTarget(agentId, target);
        if (!session) return false;
        // A later keystroke must never turn a possible paste into a pending replay.
        if (writePossible) {
          if (!notice) return true;
          const state = this.humanPromptState.getState(target.tmuxSessionName);
          return (
            state.phase === 'inactive' &&
            state.generation === before.generation &&
            state.executedInputEpoch === before.executedInputEpoch &&
            target.admissionFence === this.getAdmissionFence(agentId) &&
            !this.storage.isAgentDisabled(agentId)
          );
        }
        if (
          target.admissionFence !== this.getAdmissionFence(agentId) ||
          this.storage.isAgentDisabled(agentId) ||
          (claim && !canStartDeferredClaimMutation(claim))
        )
          return false;
        const now = this.humanPromptState.getState(target.tmuxSessionName);
        if (
          now.generation !== before.generation ||
          now.executedInputEpoch !== before.executedInputEpoch ||
          now.phase !== before.phase ||
          (now.phase !== 'inactive' && !claim?.quietSnapshot && !claim?.forceSnapshot) ||
          (requiresIdle && session.activityState !== 'idle')
        ) {
          throw new DeferredBeforeInput();
        }
        return true;
      },
    };
    const pending = { agentId, target, controller, guard, claim, notice };
    this.preparing.add(pending);
    return pending;
  }

  private preparationFailure(pending: DeliveryPreparation | undefined, error: unknown): unknown {
    if (!pending || !this.preparing.has(pending)) return error;
    const { agentId, target } = pending;
    if (
      target.admissionFence !== this.getAdmissionFence(agentId) ||
      this.storage.isAgentDisabled(agentId)
    )
      return new DeliveryRefusedError(target.tmuxSessionName);
    if (pending.guard.signal.aborted || !this.getCurrentTarget(agentId, target))
      return new StaleDeliveryTarget();
    return error;
  }

  private beginDelivery(agentId: string, pending?: DeliveryPreparation): boolean {
    if (
      this.storage.isAgentDisabled(agentId) ||
      (pending && pending.target.admissionFence !== this.getAdmissionFence(agentId))
    )
      return false;
    if (pending) this.preparing.delete(pending);
    return true;
  }

  private cancelSessionPreparations(sessionId: string): void {
    for (const pending of this.preparing) {
      if (!pending.claim && pending.target.sessionId === sessionId) pending.controller.abort();
    }
  }

  private async deliverBatch(
    agentId: string,
    messages: QueuedMessage[],
    separator: string,
    notices: PeerNotice[],
  ): Promise<FlushResult> {
    const activeSessions = await this.sessions.listActiveSessions();
    const session = activeSessions.find((s) => s.agentId === agentId);
    if (!session?.tmuxSessionId) return this.failMissingSession(agentId, messages, notices);

    return this.deliverBatchToTarget(
      agentId,
      messages,
      separator,
      {
        sessionId: session.id,
        tmuxSessionName: session.tmuxSessionId,
      },
      notices,
    );
  }

  private failMissingSession(
    agentId: string,
    messages: QueuedMessage[],
    notices: PeerNotice[],
  ): FlushResult {
    const batchId = randomUUID();
    const failureDisclosure = getStrictestFailureDisclosure(messages);
    const rawReason = 'No active session';
    const batchFailure = classifyDeliveryFailure(failureDisclosure, rawReason, 'no_active_session');
    logger.warn(
      { agentId, messageCount: messages.length },
      'No active session for agent, messages discarded',
    );
    this.recordBatchFailure(batchId, messages, rawReason, 'no_active_session');
    this.collectGenericNotice(notices, agentId, messages, batchFailure.error);
    return { success: false, discardedCount: messages.length, reason: batchFailure.error };
  }

  private deferredMutationFence(
    claim: DeferredLaneClaim,
    pending?: DeliveryPreparation,
  ): GuardedDeliveryMutationFence {
    return {
      canStartMutation: () => {
        // Disable can commit between claim creation and the paste.
        if (this.storage.isAgentDisabled(claim.agentId)) return false;
        if (!canStartDeferredClaimMutation(claim)) return false;
        if (!claim.forceSnapshot) return true;
        return this.humanPromptState.applyForceDelivery(claim.tmuxSessionName, claim.forceSnapshot);
      },
      markMutationStarted: () => {
        if (!canStartDeferredClaimMutation(claim)) return;
        if (pending) this.preparing.delete(pending);
        claim.prompt = { ...claim.prompt, phase: 'inactive' };
        claim.state = { phase: 'mutating' };
      },
    };
  }

  private async deliverBatchToTarget(
    agentId: string,
    messages: QueuedMessage[],
    separator: string,
    target: { sessionId: string; tmuxSessionName: string },
    notices: PeerNotice[],
    claim?: DeferredLaneClaim,
  ): Promise<FlushResult> {
    const batchId = randomUUID();
    const failureDisclosure = getStrictestFailureDisclosure(messages);
    const baseText = messages.map((message) => message.text).join(separator);
    const notice = messages[0].source === FAILURE_NOTICE_SOURCE;
    const submitKeys = notice
      ? ['Enter']
      : (messages[messages.length - 1]?.submitKeys ?? ['Enter']);
    const bound =
      claim?.releaseTarget ?? messages.find((message) => message.protectedTarget)?.protectedTarget;
    const pending = bound && this.prepareDelivery(agentId, bound, messages, claim);

    try {
      if (
        bound &&
        (bound.sessionId !== target.sessionId ||
          bound.tmuxSessionName !== target.tmuxSessionName ||
          messages.some((m) => m.protectedTarget && m.protectedTarget.lifetime !== bound.lifetime))
      )
        throw new StaleDeliveryTarget();
      if (pending && !pending.guard.isCurrent(false)) throw new StaleDeliveryTarget();
      const { postPasteDelayMs, followNote, inputPromptMarker } =
        await this.providerAdapterFactory.getRuntimePromptBehaviorForAgent(agentId);
      const outsideText = batchOutsideText(messages);
      const destination = { name: target.tmuxSessionName };
      const options: DeliveryOptions = {
        agentId,
        submitKeys,
        postPasteDelayMs,
        followNote: followNote === true && outsideText !== true,
        outsideText,
        inputPromptMarker,
        failureNotice: notice,
        protectedDelivery: pending?.guard,
      };
      const result = claim
        ? await this.terminalIO.deliverGuarded(
            destination,
            baseText,
            options,
            claim.forceSnapshot ? undefined : (claim.quietSnapshot ?? undefined),
            this.deferredMutationFence(claim, pending),
          )
        : await this.terminalIO.deliver(destination, baseText, {
            ...options,
            firstMutationGuard: () => this.beginDelivery(agentId, pending),
          });
      const cancellation = deferredClaimCancellationResult(claim, messages.length);
      if (cancellation) return cancellation;
      if ('deferred' in result) {
        return { success: true, deliveredCount: 0, outcome: 'deferred' };
      }

      const deliveredAt = Date.now();
      const status = result.confirmed ? 'delivered' : 'unconfirmed';
      if (claim) claim.state = { phase: 'settling' };
      const entries: MessageLogEntry[] = [];
      for (const message of messages) {
        this.messageLog.update(message.logEntryId, {
          status,
          batchId,
          deliveredAt,
          nonce: result.nonce,
          confirmedAt: result.confirmed ? deliveredAt : undefined,
          retryCount: result.retryCount,
          failureCode: result.confirmed ? undefined : 'paste_not_confirmed',
        });
        const entry = this.messageLog.getById(message.logEntryId);
        if (!entry) continue;
        entries.push(entry);
        if (!result.confirmed) this.recordOutcome('unconfirmed', message, entry);
      }

      if (result.confirmed) {
        this.activityStream.broadcastDelivered(batchId, entries);
      } else {
        this.activityStream.broadcastUnconfirmed(batchId, entries);
      }
      this.broadcastPoolsUpdate();
      return {
        success: true,
        deliveredCount: messages.length,
        outcome: result.confirmed ? 'delivered' : 'unconfirmed',
      };
    } catch (cause) {
      const cancellation = deferredClaimCancellationResult(claim, messages.length);
      if (cancellation) return cancellation;
      const error = this.preparationFailure(pending, cause);
      if (error instanceof PromptHeldError) {
        if (claim)
          return { success: true, deliveredCount: 0, outcome: 'deferred', heldBy: error.reason };
        const lane = bound ?? this.laneTarget({ agentId });
        if (lane && !this.closing) {
          this.moveMessagesToDeferredLaneUnderAgentLock(agentId, separator, lane, messages);
          return { success: true, deliveredCount: 0, outcome: 'deferred' };
        }
      }
      if (error instanceof DeferredBeforeInput && bound) {
        if (claim) return { success: true, deliveredCount: 0, outcome: 'deferred' };
        const protectedMessages = messages.filter((message) => message.protectedTarget);
        const legacy = messages.filter((message) => !message.protectedTarget);
        if (this.closing) {
          const reason = 'Service stopped before human-held delivery';
          this.failDeferredLane(
            this.copyDeferredLaneWithMessages({ ...bound, agentId, separator }, protectedMessages),
            reason,
          );
          if (!legacy.length)
            return { success: false, discardedCount: protectedMessages.length, reason };
        } else {
          this.moveMessagesToDeferredLaneUnderAgentLock(
            agentId,
            separator,
            bound,
            protectedMessages,
          );
          if (!legacy.length) return { success: true, deliveredCount: 0, outcome: 'deferred' };
        }
        return this.deliverBatchToTarget(agentId, legacy, separator, target, notices);
      }
      if (claim) claim.state = { phase: 'settling' };
      if (error instanceof DeliveryRefusedError) {
        this.failAsDisabled(messages);
        this.broadcastPoolsUpdate();
        return {
          success: false,
          discardedCount: messages.length,
          reason: AGENT_DISABLED_DELIVERY_ERROR,
        };
      }
      const errorMsg = error instanceof Error ? error.message : String(error);
      const failureCode = deliveryFailureCode(
        error,
        errorMsg.includes('send keys') ? 'send_keys_failed' : 'tmux_error',
      );
      const batchFailure = classifyDeliveryFailure(failureDisclosure, errorMsg, failureCode);
      logger.error(
        {
          agentId,
          sessionId: target.sessionId,
          batchId,
          receiptIds: messages.map((message) => message.logEntryId),
          foreground: foregroundDiagnostic(error),
          error: batchFailure.error,
        },
        'Failed to deliver batch to exact agent session',
      );
      this.recordBatchFailure(batchId, messages, errorMsg, failureCode);
      for (const message of messages) {
        const notice = assignmentFailureNotice(message, agentId, error, batchId);
        if (notice) notices.push(notice);
      }
      this.collectGenericNotice(notices, agentId, messages, batchFailure.error);
      return { success: false, discardedCount: messages.length, reason: batchFailure.error };
    } finally {
      if (pending) this.preparing.delete(pending);
    }
  }

  private collectGenericNotice(
    notices: PeerNotice[],
    recipientAgentId: string,
    batch: QueuedMessage[],
    reason: string,
  ): void {
    // An assigner can also be a direct sender in the same batch. This exclusion
    // survives cancellation, even when no protected notice can be delivered.
    const assigners = new Set(batch.map((message) => message.assignment?.assignerAgentId));
    const messages = batch.filter(
      (message) =>
        message.senderAgentId &&
        !message.assignment &&
        message.source !== FAILURE_NOTICE_SOURCE &&
        !assigners.has(message.senderAgentId),
    );
    if (messages.length)
      notices.push({
        recipientAgentId,
        messages,
        reason,
        failureDisclosure: getStrictestFailureDisclosure(batch),
      });
  }

  // Consume each operation's work only after releasing the recipient lock and
  // completing its claim. A slow sender must not keep another receipt cancellable.
  private async dispatchPeerNotices(notices: PeerNotice[]): Promise<void> {
    if (this.closing) return;
    const pending = notices.splice(0);
    const work = Promise.resolve().then(async () => {
      if (!this.closing)
        await Promise.all(pending.map((notice) => this.dispatchPeerNotice(notice)));
    });
    this.peerWork.add(work);
    try {
      await work;
    } finally {
      this.peerWork.delete(work);
    }
  }

  private async dispatchPeerNotice(notice: PeerNotice): Promise<void> {
    if (!('assignment' in notice)) {
      const { recipientAgentId, messages, reason, failureDisclosure } = notice;
      try {
        const held = await this.failureNotifier.notifySendersOfFailure(
          messages,
          recipientAgentId,
          reason,
          { failureDisclosure, signal: this.noticeShutdown.signal },
        );
        for (const { senderAgentId, text } of held ?? []) {
          const result = await this.enqueue(senderAgentId, text, {
            source: FAILURE_NOTICE_SOURCE,
            deliveryMode: 'immediate',
            deferWhileHumanTyping: true,
            failureDisclosure,
          });
          logger.info(
            { senderAgentId, recipientAgentId, noticeStatus: result.status },
            'Failure notice waits in the queue of the sender',
          );
        }
      } catch (error) {
        logger.warn(
          { agentId: recipientAgentId, error: this.disclosedLogError(failureDisclosure, error) },
          'Failure notification error (best-effort)',
        );
      }
      return;
    }
    const { assignment, recipientAgentId, receiptId, batchId, text } = notice;
    const { projectId, assignerAgentId, epicId, eventId } = assignment;
    const context = { recipientAgentId, receiptId, batchId, epicId };
    try {
      const recipient = await this.storage.getAgent(recipientAgentId);
      if (recipient.projectId !== projectId || recipient.id !== recipientAgentId || this.closing)
        return;
      // The same event can appear more than once. A later reassignment of the
      // same epic is a separate event and gets its own notice.
      const result = await this.enqueue(assignerAgentId, text, {
        projectId,
        source: FAILURE_NOTICE_SOURCE,
        deliveryMode: 'immediate',
        deferWhileHumanTyping: true,
        failureDisclosure: 'project-safe',
        clientMessageId: JSON.stringify([eventId ?? receiptId, epicId, recipientAgentId]),
      });
      logger.info(
        { ...context, noticeStatus: result.status, noticeReceiptId: result.logEntryId },
        'Assignment failure notice outcome',
      );
    } catch {
      if (this.closing) return;
      logger.warn(context, 'Could not deliver assignment failure notice');
    }
  }

  private async deliverMessageUnderAgentLock(
    agentId: string,
    text: string,
    submitKeys: string[],
    opts?: {
      skipConfirmation?: boolean;
      pending?: DeliveryPreparation;
      humanTarget?: HumanSubmitTarget;
      preKeys?: string[];
      preDelayMs?: number;
      outsideText?: boolean;
    },
  ): Promise<{
    nonce: string;
    unconfirmed?: boolean;
    skipped?: boolean;
    retryCount: number;
    sessionId: string;
    tmuxSessionName: string;
  }> {
    const pending = opts?.pending;
    const session = pending
      ? { id: pending.target.sessionId, tmuxSessionId: pending.target.tmuxSessionName }
      : (await this.sessions.listActiveSessions()).find(
          (candidate) => candidate.agentId === agentId,
        );
    if (!session?.tmuxSessionId) throw new Error(`No active session for agent ${agentId}`);

    const behavior = await this.providerAdapterFactory.getRuntimePromptBehaviorForAgent(agentId);
    const human = opts?.humanTarget;
    if (
      human &&
      (human.lifetime.aborted ||
        human.sessionId !== session.id ||
        human.tmuxSessionName !== session.tmuxSessionId)
    ) {
      throw new StaleDeliveryTarget();
    }
    const destination = { name: session.tmuxSessionId };
    const options: Omit<DeliveryOptions, 'agentId'> = {
      submitKeys,
      postPasteDelayMs: behavior.postPasteDelayMs,
      preKeys: opts?.preKeys,
      preDelayMs: opts?.preDelayMs,
      followNote: behavior.followNote === true && opts?.outsideText !== true,
      outsideText: opts?.outsideText,
      inputPromptMarker: behavior.inputPromptMarker,
      // Disable can commit during the awaits above.
      firstMutationGuard: () => this.beginDelivery(agentId, pending),
      failureNotice: pending?.notice,
      humanPrompt: !!human,
      refuseOpenPrompt: !!human,
      refuseVisibleInput: !!human,
      protectedDelivery: pending?.guard,
    };
    if (opts?.skipConfirmation) {
      const delivery = await this.terminalIO.deliverImmediate(destination, text, {
        ...options,
        confirm: false,
      });
      return {
        nonce: delivery.nonce,
        unconfirmed: !delivery.confirmed,
        skipped: true,
        retryCount: 0,
        sessionId: session.id,
        tmuxSessionName: session.tmuxSessionId,
      };
    }

    const delivery = await this.terminalIO.deliver(destination, text, { agentId, ...options });
    return {
      nonce: delivery.nonce,
      unconfirmed: !delivery.confirmed,
      retryCount: delivery.retryCount,
      sessionId: session.id,
      tmuxSessionName: session.tmuxSessionId,
    };
  }

  /** An immediate send has a receipt but only needs a queue slot if interrupted. */
  private deferImmediateUnderAgentLock(
    input: ResolvedEnqueueInput,
    target: LaneTarget,
  ): EnqueueResult {
    const { agentId, protectedTarget } = input;
    const config = this.getConfigForProject(input.projectId, input.failureDisclosure);
    const full = this.getSharedQueuedCount(agentId) >= config.maxMessages;
    // The draft event waits on this lock. Preserve all previously admitted messages.
    const held = protectedTarget ? this.takeProtectedMessages(agentId, protectedTarget) : [];
    if (!full) held.push(this.createPooledMessage(input));
    if (held.length)
      this.moveMessagesToDeferredLaneUnderAgentLock(agentId, config.separator, target, held);
    if (full) return this.capacityFailure(input, true);
    return {
      status: 'queued',
      logEntryId: input.logEntryId,
      poolSize: this.getSharedQueuedCount(agentId),
    };
  }

  private async deliverImmediateUnderAgentLock(
    input: ResolvedEnqueueInput,
    notices?: PeerNotice[],
  ): Promise<EnqueueResult> {
    const pending =
      input.protectedTarget && this.prepareDelivery(input.agentId, input.protectedTarget, [input]);
    try {
      const expectedSubmit = input.humanTarget;
      if (input.humanPromptSubmit && !expectedSubmit) throw new StaleDeliveryTarget();
      const delivery = await this.deliverMessageUnderAgentLock(
        input.agentId,
        input.text,
        input.submitKeys,
        {
          pending,
          humanTarget: expectedSubmit,
          skipConfirmation:
            input.deliveryMode === 'immediate' || input.source === FAILURE_NOTICE_SOURCE,
          preKeys: input.preKeys,
          preDelayMs: input.preDelayMs,
          outsideText: input.outsideText,
        },
      );
      const result = this.recordImmediateDelivered(input, delivery);

      if (
        expectedSubmit &&
        !expectedSubmit.lifetime.aborted &&
        expectedSubmit.sessionId === delivery.sessionId &&
        expectedSubmit.tmuxSessionName === delivery.tmuxSessionName
      ) {
        await this.completeHumanSubmitUnderAgentLock(
          input.agentId,
          delivery.sessionId,
          delivery.tmuxSessionName,
          expectedSubmit.generation,
        );
      }
      return result;
    } catch (cause) {
      const error = this.preparationFailure(pending, cause);
      if (error instanceof PromptHeldError && input.command)
        return this.recordImmediateFailed(input, 'HUMAN_TYPING' satisfies CommandGuardError);
      if (
        (error instanceof DeferredBeforeInput || error instanceof PromptHeldError) &&
        pending &&
        !this.closing
      )
        return this.deferImmediateUnderAgentLock(input, pending.target);
      const failed = this.recordImmediateFailed(
        input,
        error instanceof PromptNotClearError ? PROMPT_REFUSALS[error.reason] : error,
      );
      const notice = assignmentFailureNotice(input, input.agentId, error);
      if (notice) notices?.push(notice);
      return failed;
    } finally {
      if (pending) this.preparing.delete(pending);
    }
  }

  private async completeHumanSubmitUnderAgentLock(
    agentId: string,
    sessionId: string,
    tmuxSessionName: string,
    expectedGeneration: number,
  ): Promise<void> {
    const transition = this.humanPromptState.transitionToAwaiting(
      tmuxSessionName,
      expectedGeneration,
    );
    if (!transition.accepted) return;
    this.handleHumanPromptStateChangedUnderAgentLock(agentId, {
      sessionId,
      tmuxSessionName,
      generation: transition.state.generation,
      phase: 'awaiting_stable_idle',
    });
  }

  private broadcastPoolsUpdate(): void {
    const pools = this.getPoolDetails();
    this.activityStream.broadcastPoolsUpdated(pools);
  }

  private refuseDisabledAgent(input: ResolvedEnqueueInput): EnqueueResult | null {
    return this.isRefusedAsDisabled(input)
      ? this.refuse(input, AGENT_DISABLED_DELIVERY_ERROR, 'agent_disabled')
      : null;
  }

  private isRefusedAsDisabled({ agentId, admissionFence }: ResolvedEnqueueInput): boolean {
    const staleFence =
      admissionFence !== undefined && admissionFence !== this.getAdmissionFence(agentId);
    if (!staleFence && !this.storage.isAgentDisabled(agentId)) return false;
    logger.debug({ agentId, staleFence }, 'Refused message for a disabled agent');
    return true;
  }

  private async resolveProjectInfo(
    agentId: string,
    options: EnqueueOptions,
  ): Promise<{ projectId: string; agentName: string }> {
    let projectId = options.projectId ?? 'unknown';
    let agentName = options.agentName ?? 'unknown';

    if (!options.projectId || !options.agentName) {
      try {
        const agent = await this.storage.getAgent(agentId);
        if (!options.agentName) agentName = agent.name;
        if (!options.projectId && agent.projectId) projectId = agent.projectId;
      } catch (error) {
        logger.debug(
          { agentId, error: this.disclosedLogError(options.failureDisclosure, error) },
          'Failed to resolve project info from storage',
        );
      }
    }

    return { projectId, agentName };
  }

  private disclosedLogError(
    failureDisclosure: FailureDisclosurePolicy | undefined,
    error: unknown,
  ): unknown {
    return failureDisclosure === 'project-safe' ? PROJECT_SAFE_DELIVERY_ERROR : error;
  }
}
