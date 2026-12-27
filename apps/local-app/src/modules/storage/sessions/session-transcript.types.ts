export interface SessionTranscriptMetadata {
  transcript_path: string | null;
  provider_session_id: string | null;
}

export interface SessionTranscriptRow extends SessionTranscriptMetadata {
  provider_name_at_launch: string | null;
}

export interface TranscriptBindInput {
  sessionId: string;
  transcriptPath: string;
  providerSessionId: string | null;
  updatedAt: string;
}

export interface DiscoveredTranscriptInput extends TranscriptBindInput {
  /**
   * The session's usage run when the discovery started. A different current
   * run means a later launch attempt, and the binding is refused.
   */
  expectedRunId?: string;
}

export type TranscriptBindOutcome =
  | { kind: 'bound' }
  | { kind: 'needsBackfill' }
  | { kind: 'sessionNotFound' }
  | { kind: 'staleAttempt' }
  | { kind: 'providerSessionIdTaken'; conflictingSessionId: string };

export interface TranscriptBackfillInput extends TranscriptBindInput {
  providerName: string;
  normalizedTranscriptPath: string;
}

export type TranscriptBackfillOutcome =
  | { kind: 'backfilledId'; sessionId: string }
  | { kind: 'alreadyComplete'; sessionId: string }
  | { kind: 'pathMismatch'; sessionId: string; existing: string; incoming: string }
  | { kind: 'skipped'; sessionId: string; reason: string }
  | { kind: 'noIdAvailable' };
