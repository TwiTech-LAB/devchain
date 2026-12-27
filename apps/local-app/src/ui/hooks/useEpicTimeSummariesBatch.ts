import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { boardBatchOptions, useBoardBadges, type BoardBatchOptions } from './board/useBoardBadges';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { epicTimeQueryKeys, resolveEpicTimeZone } from '@/ui/lib/epic-time';
import { readEpicBatches } from '@/ui/lib/epics';

export type EpicTimeTotalsMap = ReadonlyMap<string, number>;

interface BatchTimeSummaryPayload {
  items?: Array<{ epicId?: unknown; totalMinutes?: unknown }>;
}

/**
 * One guarded batch read of estimated-time totals. Any Epic ID may join
 * the request: a root focal total carries its sub-Epic and Related
 * rollups, a sub-Epic focal total stays self-only. A disabled caller
 * (passed `enabled: false`) issues no request, keys under the disabled cache
 * scope, and never sees active-scope cached data through any returned field.
 * The Board retains overlapping records during a failed refresh.
 */
export function useEpicTimeSummariesBatch(
  epicIds: readonly string[],
  { enabled = true, board }: BoardBatchOptions = {},
): { totals: EpicTimeTotalsMap | undefined; query: ReturnType<typeof useQuery> } {
  const apiFetch = useFetchFactory();
  const admitted = enabled;
  const scope = admitted ? 'active' : 'disabled';
  const timeZone = useMemo(() => resolveEpicTimeZone(), []);
  // Sort before keying: any arrival order of the same Board context must
  // resolve to one cache entry.
  const sortedIds = useMemo(() => [...new Set(epicIds)].sort(), [epicIds]);

  const query = useQuery({
    ...boardBatchOptions(epicTimeQueryKeys.batch(sortedIds, timeZone, scope), board),
    queryFn: async ({ signal }): Promise<EpicTimeTotalsMap> => {
      const items = await readEpicBatches(sortedIds, async (epicIds) => {
        const response = await apiFetch('/api/epics/time-summary/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ epicIds, timeZone }),
          signal,
        });
        if (!response.ok) throw new Error('Epic time summaries could not be loaded.');
        return ((await response.json()) as BatchTimeSummaryPayload).items ?? [];
      });
      const totals = new Map<string, number>();
      for (const item of items) {
        if (typeof item?.epicId === 'string' && typeof item.totalMinutes === 'number') {
          totals.set(item.epicId, item.totalMinutes);
        }
      }
      return totals;
    },
    enabled: admitted && sortedIds.length > 0,
    refetchInterval: 60_000,
  });

  const totals = useMemo<EpicTimeTotalsMap>(
    () => query.data ?? new Map<string, number>(),
    [query.data],
  );

  // A disabled caller never sees an active-scope cache entry's data.
  const badges = useBoardBadges(admitted ? board : undefined, sortedIds, query, totals);
  return { totals: admitted ? badges : undefined, query };
}
