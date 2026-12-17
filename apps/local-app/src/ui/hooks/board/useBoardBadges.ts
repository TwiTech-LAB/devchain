import { useLayoutEffect, useMemo, useRef } from 'react';
import {
  hashKey,
  replaceEqualDeep,
  type QueryKey,
  type UseQueryResult,
} from '@tanstack/react-query';
import type { BoardListKey } from '@/ui/lib/board-cache';

export interface BoardBatchOptions {
  enabled?: boolean;
  board?: BoardListKey;
}

// Keep the existing invalidation prefixes. The current view owns the
// overlap, so inactive Board batches need no extra cache lifetime.
export function boardBatchOptions(queryKey: QueryKey, board?: BoardListKey) {
  return board
    ? { queryKey: [...queryKey, board], gcTime: 0, refetchOnReconnect: false }
    : { queryKey };
}

// Query shares data within a key. The Board also needs sharing between two
// different ID sets, but only for IDs present in both committed views.
export function useBoardBadges<T>(
  board: BoardListKey | undefined,
  ids: readonly string[],
  { isSuccess, isFetchedAfterMount }: Pick<UseQueryResult, 'isSuccess' | 'isFetchedAfterMount'>,
  values: ReadonlyMap<string, T>,
): ReadonlyMap<string, T> {
  const scope = board && hashKey(board);
  const last = useRef<{ scope: string; values: ReadonlyMap<string, T> }>();
  const resolved = isSuccess && isFetchedAfterMount;
  const badges = useMemo(() => {
    if (!scope) return values;
    const previous = last.current?.scope === scope ? last.current.values : undefined;
    // A previous visit to this exact set can still be cached. Only a fresh
    // success may restore a removed ID or clear a retained badge by omission.
    const source = resolved ? values : previous;
    const next = new Map<string, T>();
    let changed = false;
    for (const id of ids) {
      const value = source?.get(id);
      if (value === undefined) continue;
      const old = previous?.get(id);
      const shared = replaceEqualDeep(old, value);
      next.set(id, shared);
      if (shared !== old) changed = true;
    }
    return previous && !changed && previous.size === next.size ? previous : next;
  }, [scope, ids, resolved, values]);
  useLayoutEffect(() => {
    last.current = scope ? { scope, values: badges } : undefined;
  }, [scope, badges]);
  return badges;
}
