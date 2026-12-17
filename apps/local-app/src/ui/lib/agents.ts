import { queryOptions } from '@tanstack/react-query';
import type { AgentOrGuestItem } from '@/modules/agents/controllers/agents.controller';
import type { ListResult } from '@/modules/storage/interfaces/storage.interface';
import type { Agent } from '@/modules/storage/models/domain.models';
import type { FetchFn } from './api-transport';
import { fetchJsonOrThrow } from './http-json';

export type { Agent, AgentOrGuestItem };

export const agentQueryKeys = {
  project: <T extends string | null | undefined>(projectId: T) => ['agents', projectId] as const,
  list: <T extends string | null | undefined>(projectId: T, track = 'main') =>
    track === 'main'
      ? (['agents', projectId, 'list'] as const)
      : (['agents', projectId, 'list', track] as const),
  /** Chat's roster of one scope: agents with guests, the complete list for Main. */
  chatRoster: <T extends string | null | undefined>(projectId: T, track = 'main') =>
    ['agents', projectId, 'chat-roster', track] as const,
  /** The paged Main list with guests that the Agents page shows. */
  withGuests: <T extends string | null | undefined>(projectId: T) =>
    ['agents', projectId, 'with-guests'] as const,
};

export function fetchAgents(
  fetchFn: FetchFn,
  projectId: string,
  track?: string,
): Promise<ListResult<Agent>> {
  const params = new URLSearchParams({ projectId });
  if (track) params.set('track', track);
  return fetchJsonOrThrow(`/api/agents?${params}`, {}, 'Failed to fetch agents', fetchFn);
}

export function fetchAgentsWithGuests(
  fetchFn: FetchFn,
  projectId: string,
  track?: string,
  { completeRoster = false } = {},
): Promise<ListResult<AgentOrGuestItem>> {
  const params = new URLSearchParams({ projectId, includeGuests: 'true' });
  if (track) params.set('track', track);
  if (completeRoster) params.set('completeRoster', 'true');
  return fetchJsonOrThrow(`/api/agents?${params}`, {}, 'Failed to fetch agents', fetchFn);
}

export const agentQueries = {
  list: (fetchFn: FetchFn, projectId: string | null | undefined, track?: string) =>
    queryOptions({
      queryKey: agentQueryKeys.list(projectId, track),
      queryFn: () => fetchAgents(fetchFn, projectId!, track),
    }),
  chatRoster: (fetchFn: FetchFn, projectId: string | null, track: string) =>
    queryOptions({
      queryKey: agentQueryKeys.chatRoster(projectId, track),
      queryFn: () =>
        fetchAgentsWithGuests(fetchFn, projectId!, track, { completeRoster: track === 'main' }),
    }),
  withGuests: (fetchFn: FetchFn, projectId: string | null | undefined) =>
    queryOptions({
      queryKey: agentQueryKeys.withGuests(projectId),
      queryFn: () => fetchAgentsWithGuests(fetchFn, projectId!),
    }),
};

/** The agents that an epic of this track can have as its assignee. No track means Main. */
export function agentsInTrack<T extends { trackId?: string | null }>(
  agents: readonly T[],
  trackId: string | null | undefined,
): T[] {
  return agents.filter((agent) => (agent.trackId ?? null) === (trackId ?? null));
}
