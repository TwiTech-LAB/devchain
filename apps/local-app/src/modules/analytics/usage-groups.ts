export type UsageGroup = 'phase' | 'shared' | 'none';

/** The one group of a run, from the distinct phases that it is linked to. */
export function usageGroup(phaseIds: readonly string[]): UsageGroup {
  if (!phaseIds.length) return 'none';
  return phaseIds.length === 1 ? 'phase' : 'shared';
}
