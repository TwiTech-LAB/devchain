import type { PermissionMark } from '../../../hooks/services/pending-ask-user-question.service';
import type { SessionTarget } from '../terminal-io/types';

export const PROVIDER_PROMPT_KINDS = [
  'permission prompt',
  'input needed',
  'sandbox request',
  'worker request',
  'dialog open',
] as const;

/**
 * `other`: the provider waits for a person, for a reason that DevChain does not know. From a screen
 * it is a menu that is not routine.
 */
export type ProviderPromptKind = (typeof PROVIDER_PROMPT_KINDS)[number] | 'other';

export type ProviderPromptState = (
  | {
      readonly kind: 'waiting';
      readonly prompt: ProviderPromptKind;
      /** DevChain request IDs, never provider arguments. */
      readonly logPromptIds?: readonly string[];
      /** Independent screen evidence while a log question takes precedence. */
      readonly screen?: 'waiting' | 'clear' | 'unknown';
      /** The keys that only leave this screen, as `tmux send-keys` names. They confirm nothing. */
      readonly leaveKeys?: readonly string[];
    }
  /** `busy` is also the state while the hook of a question runs, directly before its picker opens. */
  | { readonly kind: 'clear'; readonly activity: 'idle' | 'busy' }
  /** No usable answer. It proves neither an open prompt nor a clear one. */
  | {
      readonly kind: 'unknown';
      /** An unfamiliar layout alone does not require proof of an ordinary draft's end. */
      readonly allowUnknownDraft?: boolean;
    }
) & {
  /** A screen or log observation can be repeated before each write and released after a warning. */
  readonly fromScreen?: boolean;
  /** The log was just read completely. False: only the entries known before, after a failed read. */
  readonly logComplete?: boolean;
};

export const UNKNOWN_PROMPT_STATE: ProviderPromptState = Object.freeze({ kind: 'unknown' });
export const UNKNOWN_SCREEN_STATE: ProviderPromptState = Object.freeze({
  kind: 'unknown',
  fromScreen: true,
});

/** A question that the provider reported and whose end nobody reported yet. */
export interface OpenQuestion {
  readonly id: string;
  /** Epoch ms. After this time a person may release messages although the question is not closed. */
  readonly expiresAt: number;
}

export interface ProviderInputBox {
  readonly sessionId: string;
  readonly marker: string;
}

/** Whether a prompt of the provider is open in a terminal. */
export abstract class ProviderPromptPort {
  /** Undefined for a different program, null when the running session cannot be identified. */
  inputBox?(target: SessionTarget): ProviderInputBox | null | undefined;
  /**
   * One request without a retry, at most 2 s. Never rejects. A failed reading cannot end an observed prompt.
   * `foregroundGroup` comes from `readForegroundState` of the same write. It is undefined when that
   * reading failed.
   */
  abstract read(
    target: SessionTarget,
    foregroundGroup: number | undefined,
    signal?: AbortSignal,
  ): Promise<ProviderPromptState>;

  /** Only a human release with the IDs shown in the warning can end a missing log entry. */
  releaseUncertain?(target: SessionTarget, ids: readonly string[]): void;

  /** Synchronous observations only. A personal key never waits for a provider read. */
  logPrompts?(sessionId: string): readonly { requestId: string; uncertain: boolean }[];
  permissionMarks?(target: SessionTarget): readonly PermissionMark[];
  observePermissions?(target: SessionTarget, state: ProviderPromptState, askedAt: number): void;
  releasePermissions?(target: SessionTarget, shown: readonly PermissionMark[]): boolean;

  abstract findOpenQuestion(target: SessionTarget): OpenQuestion | undefined;

  /** For a question that is over although nobody reported its end. */
  abstract closeQuestion(target: SessionTarget, question: OpenQuestion): void;

  /** Calls `watcher` with the tmux session name after a question ended. */
  abstract watchQuestionEnds(
    watcher: (tmuxSessionName: string, logPromptIds?: readonly string[]) => void,
  ): void;
}
