export const FAILURE_NOTICE_SOURCE = 'pool.failure_notice';

export type FailureDisclosurePolicy = 'legacy' | 'project-safe';

export const MESSAGE_DELIVERY_MODES = ['default', 'immediate', 'on_idle'] as const;

export type MessageDeliveryMode = (typeof MESSAGE_DELIVERY_MODES)[number];

export function isMessageDeliveryMode(value: unknown): value is MessageDeliveryMode {
  return MESSAGE_DELIVERY_MODES.some((mode) => mode === value);
}

/** Refusal codes of a `commandGuard` enqueue; callers may pass them through to their caller. */
export const COMMAND_GUARD_ERRORS = ['SESSION_CHANGED', 'AGENT_BUSY', 'HUMAN_TYPING'] as const;

export type CommandGuardError = (typeof COMMAND_GUARD_ERRORS)[number];

export function isCommandGuardError(value: unknown): value is CommandGuardError {
  return COMMAND_GUARD_ERRORS.some((code) => code === value);
}

export function deliveryModeFromLegacyImmediate(value: unknown): MessageDeliveryMode {
  return value === true || value === 'true' ? 'immediate' : 'default';
}

export interface MessagePoolConfig {
  enabled: boolean;
  delayMs: number;
  maxWaitMs: number;
  maxMessages: number;
  separator: string;
}

/** Restore can reuse both names, but never the terminal's disposal signal. */
export interface ProtectedDeliveryTarget {
  readonly projectId: string;
  readonly sessionId: string;
  readonly tmuxSessionName: string;
  readonly lifetime: AbortSignal;
  readonly admissionFence: number;
}

// Internal routing only. The assignment is still rendered as a System message.
export interface AssignmentIdentity {
  readonly projectId: string;
  readonly epicId: string;
  readonly assignerAgentId: string;
  readonly eventId?: string;
}

export function assignmentForRecipient(
  assignment: AssignmentIdentity | undefined,
  projectId: string,
  recipientAgentId: string,
): AssignmentIdentity | undefined {
  if (assignment?.projectId !== projectId || assignment.assignerAgentId === recipientAgentId)
    return undefined;
  return assignment;
}

export interface PooledMessage {
  readonly assignment?: AssignmentIdentity;
  text: string;
  source: string;
  timestamp: number;
  submitKeys: string[];
  senderAgentId?: string;
  logEntryId: string;
  failureDisclosure?: FailureDisclosurePolicy;
  /** Caller-supplied idempotency key (mobile sends); see {@link EnqueueOptions.clientMessageId}. */
  clientMessageId?: string;
  /** Internal policy; never derived from source text. */
  deferWhileHumanTyping?: boolean;
  protectedTarget?: ProtectedDeliveryTarget;
  /** True when this message also requires provider-idle delivery. */
  requiresProviderIdle?: boolean;
  /** Generation that caused this message to be held; counting/logging metadata only. */
  heldGeneration?: number;
  /** See {@link EnqueueOptions.outsideText}. */
  outsideText?: boolean;
}

export interface EnqueueOptions {
  readonly assignment?: AssignmentIdentity;
  source?: string;
  submitKeys?: string[];
  /** Keys sent before the paste (e.g. `['Escape']`). Honored on the immediate path only. */
  preKeys?: string[];
  /** Delay (ms) after `preKeys`, before the paste. Ignored without `preKeys`. */
  preDelayMs?: number;
  senderAgentId?: string;
  deliveryMode?: MessageDeliveryMode;
  immediate?: boolean;
  /** Deliver raw command text only to this exact idle session; never defer or batch. */
  commandGuard?: { sessionId: string };
  projectId?: string;
  agentName?: string;
  failureDisclosure?: FailureDisclosurePolicy;
  /**
   * Caller-supplied idempotency key. When set, a re-enqueue with the same
   * `clientMessageId` + `agentId` + `source` returns the existing entry instead
   * of delivering again (see the dedup invariant in
   * `SessionsMessagePoolService.enqueue`). Used by mobile so a relay-timeout
   * retry cannot duplicate a send.
   */
  clientMessageId?: string;
  /** Internal policy derived by Agent Message Delivery from structured sender identity. */
  deferWhileHumanTyping?: boolean;
  /** Internal explicit-human-submit marker. */
  humanPromptSubmit?: boolean;
  /**
   * The text comes from outside this DevChain (a guest sender, or automation text bound to
   * an event field). A delivery that holds such a message types no follow note, so the
   * provider keeps treating the pasted text as untrusted.
   */
  outsideText?: boolean;
  /**
   * The agent's disable fence, read before the caller resolved a session. When it no longer
   * matches, the agent was disabled since then and the message is refused, even after Enable.
   */
  admissionFence?: number;
}

/** Enqueue and recipient error for an agent that is disabled. */
export const AGENT_DISABLED_DELIVERY_ERROR = 'AGENT_DISABLED';

export interface EnqueueResult {
  status: 'queued' | 'delivered' | 'failed' | 'unconfirmed';
  poolSize?: number;
  error?: string;
  /** Log-entry id of the enqueued (or deduped) message; the mobile-facing messageId. */
  logEntryId?: string;
  duplicate?: true;
}

export interface FlushResult {
  success: boolean;
  deliveredCount?: number;
  discardedCount?: number;
  reason?: string;
  outcome?: 'delivered' | 'unconfirmed' | 'deferred';
}

export type DeliveryFailureCode =
  | 'paste_not_confirmed'
  | 'no_active_session'
  | 'pool_capacity_exceeded'
  | 'project_delivery_failed'
  | 'send_keys_failed'
  | 'shell_foreground'
  | 'tmux_error';

export interface MessageLogEntry {
  id: string;
  timestamp: number;
  projectId: string;
  agentId: string;
  agentName: string;
  text: string;
  source: string;
  senderAgentId?: string;
  /** Caller-supplied idempotency key; see {@link EnqueueOptions.clientMessageId}. */
  clientMessageId?: string;
  status: 'queued' | 'delivered' | 'failed' | 'unconfirmed';
  batchId?: string;
  deliveredAt?: number;
  error?: string;
  immediate: boolean;
  nonce?: string;
  confirmedAt?: number;
  retryCount?: number;
  failureCode?: DeliveryFailureCode;
}

export type DeferredHoldReason = 'human_draft' | 'awaiting_quiet' | 'awaiting_idle';

export interface PoolDetails {
  agentId: string;
  agentName: string;
  projectId: string;
  messageCount: number;
  humanHeldMessageCount: number;
  /** When the delayed explicit-release affordance may be shown. */
  humanReleaseEligibleAt?: number;
  /** Why the deferred lane is held. */
  holdReason?: DeferredHoldReason;
  /** Earliest time force delivery becomes eligible. */
  forceEligibleAt?: number;
  /** Active session that owns the deferred lane. */
  activeSessionId?: string;
  /** Ordered deferred message log-entry IDs for force confirmation. */
  deferredMessageIds?: string[];
  waitingMs: number;
  messages: Array<{
    id: string;
    preview: string;
    source: string;
    timestamp: number;
  }>;
}

export type ForceDeferredResult =
  | { readonly status: 'delivered'; readonly deliveredCount: number }
  | { readonly status: 'unconfirmed'; readonly deliveredCount: number }
  | { readonly status: 'deferred'; readonly reason: string }
  | { readonly status: 'failed'; readonly reason: string }
  | { readonly status: 'not_found' }
  | { readonly status: 'conflict'; readonly reason: string };
