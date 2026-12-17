import { createContext } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type { ActiveSession, AgentPresenceMap } from '@/ui/lib/sessions';
import { chatQueryKeys, hasOnlineSession, hasRunningSession } from './useChatQueries';

export const TranscriptProject = createContext<string | null>(null);

// The backend boundary owns the query client. Only the two project queries can
// confirm a missed restoration, even if React Query reuses the previous data.
export class TranscriptLifecycle {
  private stopped = false;
  private unsubscribe?: () => void;

  constructor(
    private readonly client: QueryClient,
    readonly projectId: string | null,
    private readonly sessionId: string,
  ) {}

  get ended() {
    return this.stopped;
  }

  stop(resume: () => void) {
    if (this.ended) return false;
    this.stopped = true;
    if (!this.projectId) return true;

    const cache = this.client.getQueryCache();
    const presence = chatQueryKeys.agentPresence(this.projectId);
    const sessions = chatQueryKeys.activeSessions(this.projectId);
    // A request already in flight can finish after end with a pre-stop snapshot.
    // Compare the fetch identity, since even two starts can share a timestamp.
    const earlier = new WeakSet<Promise<unknown>>();
    for (const queryKey of [presence, sessions]) {
      const request = cache.find({ queryKey, exact: true })?.promise;
      if (request) earlier.add(request);
    }
    this.unsubscribe = cache.subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'success' || event.action.manual)
        return;
      const { queryKey, promise } = event.query;
      if (
        queryKey.length !== 2 ||
        queryKey[1] !== this.projectId ||
        !promise ||
        earlier.has(promise)
      )
        return;
      const data = event.action.data;
      if (
        queryKey[0] === sessions[0] &&
        hasRunningSession(data as ActiveSession[], this.sessionId)
      ) {
        resume();
      } else if (
        queryKey[0] === presence[0] &&
        data &&
        hasOnlineSession(data as AgentPresenceMap, this.sessionId)
      ) {
        resume();
      }
    });
    return true;
  }

  clear() {
    this.stopped = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }
}
