export interface SessionTarget {
  readonly name: string;
}

export interface PinnedPane extends SessionTarget {
  readonly paneId: string;
}

export function tmuxPaneTarget(target: SessionTarget | PinnedPane): string {
  return 'paneId' in target ? target.paneId : `=${target.name}:`;
}

export type ExpectedSessionDestroyResult =
  | { readonly outcome: 'destroyed' }
  | { readonly outcome: 'known-absent' }
  | { readonly outcome: 'unknown-error'; readonly error: Error };

export type ExpectedSessionDestroyPolicy =
  | {
      readonly onUnknownError: 'rearm';
      readonly sessionId: string;
      readonly intervalMs?: number;
    }
  | { readonly onUnknownError: 'retire' };

export interface CreateSessionOptions {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
}

export interface CaptureResult {
  readonly ok: boolean;
  readonly output: string;
  readonly error?: string;
}

export interface CursorPosition {
  readonly x: number;
  readonly y: number;
}

export interface HealthResult {
  readonly alive: boolean;
}

export interface WaitForOutputOptions {
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly settleMs?: number;
  readonly lines?: number;
}

export interface DeliveryOptions {
  readonly agentId: string;
  readonly requireForegroundProgram?: boolean;
  /** Set only by internal human input paths. Guests also bypass the foreground check. */
  readonly humanPrompt?: boolean;
  /** Opts a protected send into one pre-input recovery. The check must never release a draft. */
  readonly protectedDelivery?: {
    readonly signal: AbortSignal;
    /** Mixed batches, notices and shutdown flushes still require the draft check. */
    readonly allowRecovery?: boolean;
    /** After a possible write, validate session identity without treating the input as deferred. */
    readonly isCurrent: (writePossible: boolean) => boolean;
  };
  readonly bracketed?: boolean;
  readonly submitKeys?: readonly string[];
  readonly preKeys?: readonly string[];
  readonly preDelayMs?: number;
  readonly postPasteDelayMs?: number;
  readonly confirm?: boolean;
  readonly confirmTimeoutMs?: number;
  readonly maxAttempts?: number;
  /** A warning cannot replay a paste or submit another caller's paste-only input. */
  readonly failureNotice?: boolean;
  /** Recheck access before each write. Neither the paste nor the submit may be replayed. */
  readonly authorizeNonReplayableWrite?: () => Promise<void>;
  /** Only explicit false establishes trusted origin for an unsent automated paste. */
  readonly outsideText?: boolean;
  readonly followNote?: boolean;
  /** Line prefix of the provider's input box; enables the after-submit check in `delivery.ts`. */
  readonly inputPromptMarker?: string;
  /**
   * Runs synchronously right before the first pane write. When it returns false nothing is
   * written and the delivery rejects with `DeliveryRefusedError`.
   */
  readonly firstMutationGuard?: () => boolean;
}

export interface DeliveryResult {
  readonly confirmed: boolean;
  readonly nonce: string;
  readonly retryCount: number;
  readonly method?: 'nonce' | 'paste_indicator' | 'paste_changed';
}

export interface HumanDraftDeferredResult {
  readonly deferred: 'human_draft';
}

export type GuardedDeliveryResult = DeliveryResult | HumanDraftDeferredResult;

export interface GuardedDeliveryMutationFence {
  canStartMutation(): boolean;
  markMutationStarted(): void;
}
