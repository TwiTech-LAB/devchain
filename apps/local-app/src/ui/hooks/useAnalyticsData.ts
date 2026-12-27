import { useEffect, useRef } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useAmbientBackend, useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { analyticsQueries, type AnalyticsScope, type ListExtent } from '@/ui/lib/analytics';

/** The reads share the scope in their keys, so a scope change refetches all of them. */
export function useAnalyticsData(scope: AnalyticsScope) {
  const fetchFn = useFetchFactory();
  const backend = useAmbientBackend();
  const spend = useQuery(analyticsQueries.spend(fetchFn, scope));
  const gates = useQuery(analyticsQueries.gates(fetchFn, scope));
  const noWork = spend.data?.coverage.rowCount === 0 && !spend.data.prices.runsWithUsage;
  const noReviews = noWork && gates.data?.firstRecordedAt === null;
  // The spend covers the period only. This read says whether the project ever had a session, so it
  // runs only when nothing else shows activity.
  const usage = useInfiniteQuery({
    ...analyticsQueries.usage(fetchFn, scope, backend),
    enabled: noReviews,
  });
  return {
    spend,
    gates,
    pending: spend.isPending || (noWork && gates.isPending) || (noReviews && usage.isPending),
    /** The project has no history, no review and no session in any period. */
    noActivity: noReviews && usage.data?.pages[0].collectedSince === null,
  };
}

export type AnalyticsGatesQuery = ReturnType<typeof useAnalyticsData>['gates'];

interface PagedList {
  data?: { pages: readonly { items: readonly unknown[]; setKey: string }[] };
  isPending: boolean;
  isSuccess: boolean;
  isFetching: boolean;
  hasNextPage: boolean;
  fetchNextPage: () => Promise<unknown>;
  refetch: () => Promise<unknown>;
}

/**
 * Keeps the loaded pages of a list cut from one server set, and as many rows as the history entry
 * remembers. A page whose `setKey` differs from the first page rereads every loaded page, once per
 * change: the result of a reread is never reread. `busy` stays true until the list has settled.
 */
export function useLoadedPages(
  list: PagedList,
  key: string,
  extent: ListExtent | undefined,
  onExtent: ((value: ListExtent) => void) | undefined,
) {
  const pages = list.data?.pages ?? [];
  const rows = pages.reduce((n, page) => n + page.items.length, 0);
  const wanted = extent?.key === key ? extent.rows : 0;
  const mixed = pages.some((page) => page.setKey !== pages[0].setKey);
  // Data is compared by identity: each fetch result is a new object, even within one millisecond.
  // `rereadOf` is the data that a running reread replaces; the next data is the reread's result.
  const rereadOf = useRef<unknown>();
  const checked = useRef<unknown>();
  const { data, isSuccess, isFetching, hasNextPage, fetchNextPage, refetch } = list;
  const needsReread = mixed && rereadOf.current === undefined && checked.current !== data;
  const restoring = rows < wanted && hasNextPage;

  useEffect(() => {
    // Each data is checked once, so a render that repeats it starts nothing.
    if (!isSuccess || isFetching || checked.current === data) return;
    const resultOfReread = rereadOf.current !== undefined;
    rereadOf.current = undefined;
    checked.current = data;
    if (mixed && !resultOfReread) {
      rereadOf.current = data;
      void refetch();
    } else if (restoring) void fetchNextPage();
  }, [data, fetchNextPage, isFetching, isSuccess, mixed, refetch, restoring]);

  // Only Load more grows a list past its first page; a restore stops at the remembered rows.
  // A write refused during a project check runs again with the next `onExtent`.
  useEffect(() => {
    if (onExtent && pages.length > 1 && rows > wanted) onExtent({ key, rows });
  }, [key, onExtent, pages.length, rows, wanted]);

  const busy =
    list.isPending || isFetching || needsReread || rereadOf.current !== undefined || restoring;
  return { busy };
}
