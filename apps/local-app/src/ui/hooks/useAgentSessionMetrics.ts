import { useMemo } from 'react';
import { BACKGROUND_INTERVAL_MS, useTranscriptSummaries } from './useTranscriptSummaries';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AgentSessionEntry {
  agentId: string;
  sessionId: string;
}

export interface AgentContextMetrics {
  contextPercent: number;
  totalContextTokens: number;
  contextWindowTokens: number;
}

export const METRICS_WATCHDOG_MIN_MS = 60_000;
const METRICS_WATCHDOG_STAGGER_MS = 30_000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a lookup key for agent metrics. */
export function getMetricsKey(agentId: string): string {
  return agentId;
}

export function getMetricsWatchdogInterval(entry: AgentSessionEntry): number {
  const key = getMetricsKey(entry.agentId);
  let hash = 0;
  for (let index = 0; index < key.length; index += 1) {
    hash = (hash * 31 + key.charCodeAt(index)) >>> 0;
  }
  return METRICS_WATCHDOG_MIN_MS + (hash % METRICS_WATCHDOG_STAGGER_MS);
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useAgentSessionMetrics(
  entries: AgentSessionEntry[],
): Map<string, AgentContextMetrics> {
  const interests = useMemo(
    () =>
      entries.map((entry, index) => ({
        sessionId: entry.sessionId,
        running: true,
        backgroundOffset: Math.floor((index * BACKGROUND_INTERVAL_MS) / entries.length),
        watchdogMs: getMetricsWatchdogInterval(entry),
      })),
    [entries],
  );
  const summaries = useTranscriptSummaries(interests);

  const map = new Map<string, AgentContextMetrics>();

  entries.forEach((entry, index) => {
    const summary = summaries[index];
    if (!summary?.metrics) return;

    const { totalContextTokens, contextWindowTokens } = summary.metrics;
    if (!contextWindowTokens) return;

    const contextPercent = Math.max(
      0,
      Math.min((totalContextTokens / contextWindowTokens) * 100, 100),
    );

    if (contextPercent > 0) {
      map.set(getMetricsKey(entry.agentId), {
        contextPercent,
        totalContextTokens,
        contextWindowTokens,
      });
    }
  });

  return map;
}
