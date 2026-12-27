import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ExternalTaskSourceSummary } from '@/modules/external-integrations/models/external-provider.models';
import { boardBatchOptions, useBoardBadges, type BoardBatchOptions } from './board/useBoardBadges';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { readEpicBatches } from '@/ui/lib/epics';
import { epicExternalSourceQueryKeys } from '@/ui/lib/external-my-work';

export interface EpicExternalSourceBatchItem extends ExternalTaskSourceSummary {
  epicId: string;
}

export type EpicExternalSourceMap = ReadonlyMap<string, ExternalTaskSourceSummary>;

/**
 * One guarded batch read of stored Epic source snapshots. The caller owns the
 * Epic-ID set (sorted and deduplicated here for a stable query key); items are
 * ordered so the first source per Epic is the earliest-created link. The Board
 * retains overlapping records during a failed refresh.
 */
export function useEpicExternalSourcesBatch(
  epicIds: readonly string[],
  { enabled = true, board }: BoardBatchOptions = {},
): { sources: EpicExternalSourceMap | undefined; query: ReturnType<typeof useQuery> } {
  const apiFetch = useFetchFactory();
  // Sort before keying: any arrival order of the same Board context must
  // resolve to one cache entry.
  const sortedIds = useMemo(() => [...new Set(epicIds)].sort(), [epicIds]);

  const query = useQuery({
    ...boardBatchOptions(epicExternalSourceQueryKeys.batch(sortedIds), board),
    queryFn: async ({ signal }): Promise<{ items: EpicExternalSourceBatchItem[] }> => {
      const items = await readEpicBatches(sortedIds, async (epicIds) => {
        const response = await apiFetch('/api/epics/external-sources/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ epicIds }),
          signal,
        });
        if (!response.ok) throw new Error('External task sources could not be loaded.');
        return ((await response.json()) as { items?: EpicExternalSourceBatchItem[] }).items ?? [];
      });
      return { items };
    },
    enabled: enabled && sortedIds.length > 0,
  });

  const sources = useMemo<EpicExternalSourceMap>(() => {
    const map = new Map<string, ExternalTaskSourceSummary>();
    for (const item of query.data?.items ?? []) {
      if (!map.has(item.epicId)) {
        const { epicId: _epicId, ...summary } = item;
        map.set(item.epicId, summary);
      }
    }
    return map;
  }, [query.data]);

  // A disabled context (unresolved runtime or admission off) never reads the
  // active scope's cached data.
  const badges = useBoardBadges(enabled ? board : undefined, sortedIds, query, sources);
  return { sources: enabled ? badges : undefined, query };
}
