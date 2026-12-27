/**
 * In-process turn signals that drive busy/idle in {@link TerminalActivityService}, whose result is
 * published as `session.activity.changed`. They are not catalog events. The message pool also reads
 * them, because only they prove that a prompt was submitted: terminal output alone does not.
 */

/** A provider hook marked a turn boundary (`UserPromptSubmit` opens, `Stop` ends). */
export const SESSION_TURN_HOOK_SIGNAL = 'session.turn.hook';

export interface SessionTurnHookSignal {
  sessionId: string;
  providerName: string;
  kind: 'prompt-submitted' | 'stopped';
  backgroundTasks?: readonly { id: string; type: string }[];
  /** When the provider fired the hook (relay clock), else when DevChain received it. */
  firedAtMs: number;
}

/** Claude or another provider ran a hook in the session. It says only that something happened. */
export const SESSION_HOOK_SIGNAL = 'session.hook';

export interface SessionHookSignal {
  sessionId: string;
}

/** Attach or a source wake, even if the main turn and message counters did not change. */
export const SESSION_LOG_SIGNAL = 'session.log.changed';

export interface SessionLogSignal {
  sessionId: string;
}

/** The transcript watcher finished a pass over a session's transcript. */
export const SESSION_TRANSCRIPT_TURN_SIGNAL = 'session.turn.transcript';

/** Whether a transcript's latest turn is open, and when the evidence was written. */
export interface TranscriptTurnState {
  open: boolean;
  /** Epoch ms of the evidence entry; null when the provider's evidence carries no time. */
  atMs: number | null;
}

export interface TranscriptQuestionResult {
  toolUseId: string;
  rejected: boolean;
}

export interface SessionTranscriptTurnSignal {
  /** Last completed main-thread AskUserQuestion, including results read on an earlier pass. */
  questionResult?: TranscriptQuestionResult;
  sessionId: string;
  providerName: string;
  /** The transcript's turn state; null when the transcript holds no turn evidence. */
  turn: TranscriptTurnState | null;
  /** The pass read new transcript content. */
  grew: boolean;
}
