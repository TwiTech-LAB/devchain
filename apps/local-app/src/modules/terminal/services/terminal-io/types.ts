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
  /** The pane keeps at least this many lines. A larger tmux value of the user stays in use. */
  readonly historyLimit?: number;
}

export interface CaptureResult {
  readonly ok: boolean;
  readonly output: string;
  readonly error?: string;
}

export interface WindowSize {
  readonly cols: number;
  readonly rows: number;
}

export interface CursorPosition {
  readonly x: number;
  readonly y: number;
}

/** The output that tmux counted for one attached client. */
export interface ClientOutput {
  /** Bytes that tmux queued for this client. */
  readonly written: number;
  /** Bytes that tmux dropped because the client read too slowly. */
  readonly discarded: number;
}

/** By process ID. Empty when tmux does not know these counters. */
export type ClientOutputs = ReadonlyMap<number, ClientOutput>;

/** tmux reads all parts in one step, so no pane output comes between them. */
export interface ScreenCapture {
  readonly output: string;
  readonly cursor: CursorPosition;
  readonly clients: ClientOutputs;
}

/**
 * Only `gone` proves that tmux lost the session. `unknown` means that tmux gave no clear answer:
 * never retire a session, stop its row or remove its launch files on it.
 */
export type SessionPresence = 'alive' | 'gone' | 'unknown';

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
  /** The reply of a person to the open question of the provider. It never waits. */
  readonly directReply?: boolean;
  /** Refuse at once after a guarded key. The caller gives the text to a queue that can wait. */
  readonly refuseDuringHold?: boolean;
  /**
   * A message of a person: refuse while the provider waits for an answer. It never waits, and it is
   * never an answer.
   */
  readonly refuseOpenPrompt?: boolean;
  /**
   * Refuse after a guarded key or a stopped delivery, but only when the screen clearly shows text or
   * a menu in the prompt.
   */
  readonly refuseVisibleInput?: boolean;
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
