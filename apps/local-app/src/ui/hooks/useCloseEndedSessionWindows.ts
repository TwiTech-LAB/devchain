import { useEffect, useMemo, useRef } from 'react';
import { hashKey, useQueryClient } from '@tanstack/react-query';
import { TERMINAL_SESSIONS_QUERY_KEY } from '../components/terminal-dock/TerminalDock';
import { isRollbackHeld, onRollbackHoldReleased } from '../lib/rollback-holds';
import { fetchActiveSessions, type ActiveSession } from '../lib/sessions';
import { useTerminalWindows } from '../terminal-windows';
import { useFetchFactory } from './useFetchFactory';

/**
 * Closes a floating window when a completed server read of the running sessions no longer has its
 * session. A cache write, such as an optimistic rename, proves nothing and closes no window.
 *
 * The read must start after the window opened and after the last rollback hold on the session
 * ended. An earlier read can omit a session that runs.
 *
 * The list of one project decides only for a session known to belong to that project. It omits the
 * sessions of other projects and each session without an agent. The list of all projects decides
 * for every window.
 */
export function useCloseEndedSessionWindows(projectId: string | null | undefined): void {
  const queryClient = useQueryClient();
  const fetchFn = useFetchFactory();
  const { windows, closeWindow } = useTerminalWindows();
  const latest = useRef({ windows, closeWindow });
  const queryKey = useMemo(
    () => [...TERMINAL_SESSIONS_QUERY_KEY, projectId ?? 'all'] as const,
    [projectId],
  );
  // Per session with a window: the read that is too old to judge it. Reads are compared by their
  // promise, because two starts can share a timestamp.
  const tooOldReads = useRef(new Map<string, Promise<unknown> | undefined>());

  useEffect(() => {
    latest.current = { windows, closeWindow };
    const reads = tooOldReads.current;
    const sessionIds = new Set(windows.flatMap(({ sessionId }) => sessionId ?? []));
    for (const id of reads.keys()) if (!sessionIds.has(id)) reads.delete(id);
    const lastRead = queryClient.getQueryCache().find({ queryKey, exact: true })?.promise;
    for (const id of sessionIds) if (!reads.has(id)) reads.set(id, lastRead);
  }, [windows, closeWindow, queryClient, queryKey]);

  useEffect(() => {
    const queryHash = hashKey(queryKey);
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.query.queryHash !== queryHash) return;
      if (event.action.type !== 'success' || event.action.manual) return;
      const running = event.action.data as ActiveSession[];
      const reads = tooOldReads.current;
      for (const { id, sessionId, projectId: owner } of latest.current.windows) {
        if (!sessionId || !reads.has(sessionId)) continue;
        if (projectId && owner !== projectId) continue;
        if (reads.get(sessionId) === event.query.promise || isRollbackHeld(sessionId)) continue;
        if (!running.some((session) => session.id === sessionId)) latest.current.closeWindow(id);
      }
    });
  }, [projectId, queryClient, queryKey]);

  // The hold skips each list that arrives during it, and a collapsed dock does not poll. So the
  // end of a hold needs its own read. If that read fails, the next successful one decides.
  useEffect(
    () =>
      onRollbackHoldReleased((sessionId) => {
        const reads = tooOldReads.current;
        if (reads.has(sessionId)) {
          reads.set(
            sessionId,
            queryClient.getQueryCache().find({ queryKey, exact: true })?.promise,
          );
        }
        // `fetchQuery` would join a read that started during the hold, so cancel that one first.
        void queryClient
          .cancelQueries({ queryKey })
          .then(() =>
            queryClient.fetchQuery({
              queryKey,
              queryFn: () => fetchActiveSessions(projectId ?? undefined, fetchFn),
              staleTime: 0,
            }),
          )
          .catch(() => undefined);
      }),
    [fetchFn, projectId, queryClient, queryKey],
  );
}
