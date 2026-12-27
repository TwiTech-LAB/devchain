export interface ModelUsage {
  model: string;
  evidence: 'request' | 'turn_context' | 'run_summary' | 'none';
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  requestCount: number | null;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  recordedCostUsd: number | null;
  nativeAmount: number | null;
  nativeUnit: string | null;
}

/** Limitation codes that the transcript parsers and readers write. */
export const EXTRACT_LIMITATIONS = {
  subagentsNotIncluded: 'subagents_not_included',
  codexTotalMismatch: 'codex_total_mismatch',
  codexIntervalUnallocated: 'codex_interval_unallocated',
  cacheNotReported: 'cache_not_reported',
  agyRowUndecodable: 'agy_row_undecodable',
  copilotNoShutdown: 'copilot_no_shutdown',
  copilotSummaryEmpty: 'copilot_summary_empty',
  ownUsagePending: 'own_usage_pending',
} as const;

export interface UsageExtract {
  ok: boolean;
  models: ModelUsage[];
  continuity: unknown;
  limitations: string[];
}
