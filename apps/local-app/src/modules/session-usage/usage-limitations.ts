import { EXTRACT_LIMITATIONS } from '../session-reader/usage/usage-extract.types';

export const USAGE_LIMITATIONS = {
  childrenBaselineUnknown: 'children_baseline_unknown',
  childUnreadable: 'child_unreadable',
  childUnlocated: 'child_unlocated',
  childrenPartial: 'children_partial',
  baselineUnknown: 'baseline_unknown',
  prefixNotCaptured: 'prefix_not_captured',
  sourceRewritten: 'source_rewritten',
  sourceGoneAtCleanup: 'source_gone_at_cleanup',
  finalReadFailed: 'final_read_failed',
  rebindOverlapUnverified: 'rebind_overlap_unverified',
  adoptedRunning: 'adopted_running',
  ownerLost: 'owner_lost',
  handoffBudgetExceeded: 'handoff_budget_exceeded',
  ...EXTRACT_LIMITATIONS,
  devinExportReduced: 'devin_export_reduced',
  devinContinuityLost: 'devin_continuity_lost',
} as const;

const L = USAGE_LIMITATIONS;

/** Codes that each read with children derives again, so a capture clears the stored ones first. */
export const CHILD_READ_CODES: readonly string[] = [
  L.childUnreadable,
  L.childUnlocated,
  L.childrenPartial,
  L.subagentsNotIncluded,
];

/**
 * Codes that never refuse a read without rows: the parent's own usage is not reported yet, or
 * only the children's boundary is unknown and the parent is verified.
 */
export const NON_REFUSING_CODES: readonly string[] = [L.ownUsagePending, L.childrenBaselineUnknown];

/** Codes that describe the copied state of a baseline; each capture of the run sets them again. */
export const BASELINE_TRANSIENT_CODES: readonly string[] = [
  L.copilotNoShutdown,
  L.copilotSummaryEmpty,
  L.ownUsagePending,
];
