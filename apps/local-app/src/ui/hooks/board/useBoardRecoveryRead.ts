import { useLayoutEffect, useMemo, useState } from 'react';
import { useQueryClient, type QueryKey } from '@tanstack/react-query';

export interface BoardRecovery {
  workspaceId?: string;
  projectId: string;
  entryKey: string;
}

// Query status and update counts include optimistic writes and rollbacks. Only
// a fetch started and accepted in this scope can verify a retained selection.
export function useBoardRecoveryRead<T>(
  recovery: BoardRecovery | undefined,
  key: QueryKey,
  attempt = 0,
) {
  const client = useQueryClient();
  const scope = useMemo(
    () => recovery && { client, key, recovery, attempt },
    [client, key, recovery, attempt],
  );
  const [accepted, setAccepted] = useState<{ scope: typeof scope; data: T }>();

  useLayoutEffect(() => {
    if (!scope) {
      setAccepted(undefined);
      return;
    }
    const cache = client.getQueryCache();
    const filter = { queryKey: key, exact: true };
    // QueryObserver reattaches in a passive effect. Retire a shared request
    // first, since cancelRefetch reuses an in-flight query without cached data.
    void client.cancelQueries(filter);
    const query = cache.find<T>(filter);
    let fetching = false;
    return cache.subscribe((event) => {
      if (event.type !== 'updated' || event.query !== query) return;
      const { action } = event;
      if (action.type === 'fetch') {
        fetching = true;
        setAccepted(undefined);
      } else if (fetching && action.type === 'success' && !action.manual) {
        fetching = false;
        setAccepted({ scope, data: action.data });
      } else if (event.query.state.fetchStatus === 'idle') {
        fetching = false;
      }
    });
  }, [scope, client, key]);

  return scope && accepted?.scope === scope ? accepted : undefined;
}
