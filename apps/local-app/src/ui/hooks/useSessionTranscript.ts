import { useCallback, useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAppSocket } from './useAppSocket';
import { agentSessionTreeKeyPrefix } from '@/ui/lib/sessions';
import type { WsEnvelope } from '@/ui/lib/socket';
import { useAmbientBackend } from './useFetchFactory';
import { summaryKey, useTranscriptSummaries } from './useTranscriptSummaries';
import type {
  UnifiedMetrics,
  UnifiedMessage,
} from '@/modules/session-reader/dtos/unified-session.types';
import type {
  UnifiedChunk,
  UnifiedSemanticStep,
} from '@/modules/session-reader/dtos/unified-chunk.types';

export { computeAdaptiveDebounceMs } from './useTranscriptSummaries';

// ---------------------------------------------------------------------------
// Serialized REST types (Date fields → ISO string over HTTP)
// ---------------------------------------------------------------------------

/** Message shape from REST API (timestamp serialized as ISO string) */
export type SerializedMessage = Omit<UnifiedMessage, 'timestamp'> & {
  timestamp: string;
};

/** Semantic step with serialized dates */
export type SerializedSemanticStep = Omit<UnifiedSemanticStep, 'startTime'> & {
  startTime: string;
};

/** Chunk with serialized dates */
export type SerializedChunk = Omit<
  UnifiedChunk,
  'startTime' | 'endTime' | 'messages' | 'semanticSteps' | 'turns'
> & {
  startTime: string;
  endTime: string;
  messages: SerializedMessage[];
  semanticSteps?: SerializedSemanticStep[];
};

// Re-export TranscriptSummary from sessions.ts for backward compatibility
export type { TranscriptSummary } from '@/ui/lib/sessions';

// ---------------------------------------------------------------------------
// Query Keys
// ---------------------------------------------------------------------------

export const transcriptQueryKeys = {
  summary: summaryKey,
  index: (sessionId: string | null) => ['transcript-index', sessionId] as const,
  chunkPage: (sessionId: string | null, cursor: string | null, limit: number) =>
    ['transcript-chunk-page', sessionId, cursor, limit] as const,
};

// ---------------------------------------------------------------------------
// Hook Return Type
// ---------------------------------------------------------------------------

export interface UseSessionTranscriptResult {
  /** Session metrics from the lightweight summary endpoint */
  metrics: UnifiedMetrics | undefined;
  /** Whether the session is live (ongoing and not ended) */
  isLive: boolean;
  /** Force a summary re-fetch */
  refetch: () => void;
}

export interface UseSessionTranscriptOptions {
  /**
   * Whether the owning DevChain session is still running.
   *
   * Transcript `isOngoing` is turn-level state: it becomes false after a normal
   * assistant `end_turn`, even while the tmux/provider session remains live.
   * When lifecycle state is available, it is therefore the polling authority;
   * transcript parsing remains the authority for model and metric values.
   */
  isSessionRunning?: boolean;
  /** Debounce window for WS transcript invalidation bursts. Overrides adaptive debounce when set. */
  wsInvalidationDebounceMs?: number;
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

// Chips also mount in terminal-only views. Only useTranscriptWindow requests bodies.
export function useSessionTranscript(
  sessionId: string | null,
  options?: UseSessionTranscriptOptions,
): UseSessionTranscriptResult {
  const client = useQueryClient();
  const backend = useAmbientBackend();
  const { isSessionRunning, wsInvalidationDebounceMs } = options ?? {};
  const entries = useMemo(
    () =>
      sessionId
        ? [
            {
              sessionId,
              running: isSessionRunning,
              debounceMs: wsInvalidationDebounceMs,
              watchdogMs: 5000,
            },
          ]
        : [],
    [sessionId, isSessionRunning, wsInvalidationDebounceMs],
  );
  const [summary] = useTranscriptSummaries(entries);
  const refetch = useCallback(() => {
    if (sessionId)
      void client.invalidateQueries({ queryKey: summaryKey(sessionId, backend), exact: true });
  }, [client, backend, sessionId]);
  return {
    metrics: summary?.metrics,
    isLive: !!sessionId && (isSessionRunning ?? summary?.isOngoing ?? false),
    refetch,
  };
}

/**
 * Reads the session tree again when the server reports the conversation binding of the live
 * session: `discovered` or `providerSessionId.discovered` on the topic `session/<id>/transcript`.
 * The session's node in the tree holds the binding. Controls that read it, such as the Fork of
 * the live session, need a binding that came after the tree request started.
 */
export function useLiveSessionBindingRefresh(liveSessionId: string | null): void {
  const queryClient = useQueryClient();

  const handleMessage = useCallback(
    (envelope: WsEnvelope) => {
      if (!liveSessionId || envelope.topic !== `session/${liveSessionId}/transcript`) return;
      if (envelope.type !== 'discovered' && envelope.type !== 'providerSessionId.discovered') {
        return;
      }
      // An invalidation joins a first load that is still pending, and that response can be older
      // than the binding. So the pending load is cancelled first, and the tree is read again.
      void queryClient
        .cancelQueries({ queryKey: agentSessionTreeKeyPrefix })
        .then(() => queryClient.invalidateQueries({ queryKey: agentSessionTreeKeyPrefix }));
    },
    [liveSessionId, queryClient],
  );

  const handlers = useMemo(() => ({ message: handleMessage }), [handleMessage]);

  useAppSocket(handlers, [liveSessionId]);
}
