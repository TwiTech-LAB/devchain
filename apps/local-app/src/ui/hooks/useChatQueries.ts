import { useCallback, useMemo } from 'react';
import { useQuery, type QueryObserverResult } from '@tanstack/react-query';
import { profileQueries, type ProfileListItem } from '@/ui/lib/profiles';
import { agentQueries, type AgentOrGuestItem as AgentOrGuest } from '@/ui/lib/agents';
import {
  fetchAgentPresence,
  fetchActiveSessions,
  type ActiveSession,
  type AgentPresenceMap,
} from '@/ui/lib/sessions';
import { fetchPreflightChecks, type PreflightResult } from '@/ui/lib/preflight';
import { fetchProviders, providersQueryKeys } from '@/ui/lib/providers-query-keys';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { trackAgentOrder } from '@/ui/lib/agent-ordering';

// ============================================
// Types
// ============================================

export type { AgentOrGuestItem as AgentOrGuest } from '@/ui/lib/agents';

export interface UseChatQueriesOptions {
  projectId: string | null;
  trackId?: string;
  ownerAgentId?: string | null;
}

export interface UseChatQueriesResult {
  // Agent presence
  agentPresence: AgentPresenceMap;
  agentPresenceLoading: boolean;
  presenceReady: boolean;
  /** The latest presence read succeeded and a roster is available. */
  hasPresenceSnapshot: boolean;

  // Active sessions
  activeSessions: ActiveSession[];
  isSessionRunning: (id: string | null) => boolean | undefined;

  // Agents and guests
  agents: AgentOrGuest[];
  guests: AgentOrGuest[];
  allAgentsAndGuests: AgentOrGuest[];
  agentsLoading: boolean;
  /** The roster failed to load and has no rows; a failed refresh keeps the last rows. */
  agentsError: boolean;
  agentsQuerySuccess: boolean;

  // Profiles and providers
  profiles: ProfileListItem[];
  providers: Array<{ id: string; name: string }>;

  // Provider lookups
  agentToProviderMap: Map<string, string>;
  agentToProviderIdMap: Map<string, string>;
  getProviderForAgent: (agentId: string | null | undefined) => string | null;
  getProviderIdForAgent: (agentId: string) => string | null;

  // Preflight
  preflightResult: PreflightResult | undefined;
  refetchPreflight: () => Promise<QueryObserverResult<PreflightResult | undefined, Error>>;
}

// ============================================
// Query Keys
// ============================================

export const chatQueryKeys = {
  agentPresence: <T extends string | null>(projectId: T) => ['agent-presence', projectId] as const,
  activeSessions: <T extends string | null>(projectId: T) =>
    ['active-sessions', projectId] as const,
  providers: () => providersQueryKeys.list(),
  preflight: (projectId: string | null, trackId: string) =>
    ['preflight', 'chat-page', projectId, trackId] as const,
};

// Local session writes can update the map before a full presence read succeeds.
export const INCOMPLETE_PRESENCE_TIMESTAMP = 0;

// ============================================
// Hook
// ============================================

const EMPTY_PRESENCE: AgentPresenceMap = {};
const EMPTY_SESSIONS: ActiveSession[] = [];
const EMPTY_PROFILES: ProfileListItem[] = [];
const EMPTY_PROVIDERS: Array<{ id: string; name: string }> = [];

export function hasRunningSession(sessions: ActiveSession[], id: string): boolean {
  return (
    Array.isArray(sessions) &&
    sessions.some((session) => session.id === id && session.status === 'running')
  );
}

export function hasOnlineSession(presence: AgentPresenceMap, id: string): boolean {
  return Object.values(presence).some((entry) => entry?.online && entry.sessionId === id);
}

export function useChatQueries({
  projectId,
  trackId = 'main',
  ownerAgentId,
}: UseChatQueriesOptions): UseChatQueriesResult {
  const apiFetch = useFetchFactory();
  const hasSelectedProject = Boolean(projectId);
  const isMain = trackId === 'main';

  const {
    data: agentsResponse,
    isLoading: agentsLoading,
    isError: agentsQueryError,
    isSuccess: agentsQuerySuccess,
  } = useQuery({
    ...agentQueries.chatRoster(apiFetch, projectId, trackId),
    enabled: hasSelectedProject,
    // Refresh when another tab has changed the roster.
    refetchOnWindowFocus: true,
  });

  const { agents, guests, allAgentsAndGuests, rosterIds } = useMemo(() => {
    const roster = (agentsResponse?.items ?? []).filter((item) => isMain || item.type !== 'guest');
    const order = trackAgentOrder(ownerAgentId);
    return {
      agents: roster.filter((item) => item.type !== 'guest').sort(order),
      guests: roster.filter((item) => item.type === 'guest').sort(order),
      allAgentsAndGuests: roster,
      rosterIds: new Set(roster.map((item) => item.id)),
    };
  }, [agentsResponse, isMain, ownerAgentId]);

  const {
    data: projectPresence = EMPTY_PRESENCE,
    isLoading: agentPresenceLoading,
    isSuccess: agentPresenceSuccess,
    dataUpdatedAt: presenceUpdatedAt,
  } = useQuery({
    queryKey: chatQueryKeys.agentPresence(projectId),
    queryFn: () => fetchAgentPresence(projectId!, apiFetch),
    enabled: hasSelectedProject,
    refetchInterval: 10000,
  });

  const completePresence =
    agentPresenceSuccess && presenceUpdatedAt > INCOMPLETE_PRESENCE_TIMESTAMP;

  const { data: projectSessions = EMPTY_SESSIONS, isSuccess: sessionsSuccess } = useQuery({
    queryKey: chatQueryKeys.activeSessions(projectId),
    queryFn: () => fetchActiveSessions(projectId!, apiFetch),
    enabled: hasSelectedProject,
    refetchInterval: 10000,
  });

  const agentPresence = useMemo(
    () => Object.fromEntries(Object.entries(projectPresence).filter(([id]) => rosterIds.has(id))),
    [projectPresence, rosterIds],
  );
  const activeSessions = useMemo(
    () =>
      Array.isArray(projectSessions)
        ? projectSessions.filter(
            (session) => session.agentId !== null && rosterIds.has(session.agentId),
          )
        : EMPTY_SESSIONS,
    [projectSessions, rosterIds],
  );

  // A family transcript can belong to a running agent outside the selected roster.
  const isSessionRunning = useCallback(
    (id: string | null) => {
      if (!id) return undefined;
      if (hasRunningSession(projectSessions, id) || hasOnlineSession(projectPresence, id)) {
        return true;
      }
      return completePresence && sessionsSuccess ? false : undefined;
    },
    [projectSessions, projectPresence, completePresence, sessionsSuccess],
  );

  // Profiles query
  const { data: profilesResponse = EMPTY_PROFILES } = useQuery({
    ...profileQueries.list(apiFetch, projectId),
    enabled: hasSelectedProject,
  });

  // Providers query
  const { data: providersResponse = EMPTY_PROVIDERS } = useQuery({
    queryKey: chatQueryKeys.providers(),
    queryFn: () => fetchProviders(apiFetch),
  });

  // Preflight query
  const { data: preflightResult, refetch: refetchPreflight } = useQuery({
    queryKey: chatQueryKeys.preflight(projectId, trackId),
    queryFn: () =>
      fetchPreflightChecks(
        undefined,
        projectId
          ? { project: { projectId, trackId: isMain ? undefined : trackId, fetchFn: apiFetch } }
          : undefined,
      ),
    staleTime: 30000,
    refetchInterval: 60000,
  });

  // ============================================
  // Derived Data
  // ============================================

  const profiles: ProfileListItem[] = Array.isArray(profilesResponse)
    ? profilesResponse
    : (profilesResponse?.items ?? EMPTY_PROFILES);
  const providers: Array<{ id: string; name: string }> = Array.isArray(providersResponse)
    ? providersResponse
    : (providersResponse?.items ?? EMPTY_PROVIDERS);

  const { agentToProviderMap, agentToProviderIdMap } = useMemo(() => {
    const agentToProviderMap = new Map<string, string>();
    const agentToProviderIdMap = new Map<string, string>();
    const profileMap = new Map(profiles.map((profile) => [profile.id, profile.provider?.id]));
    const providerMap = new Map(providers.map((provider) => [provider.id, provider.name]));
    for (const agent of agents) {
      const providerId =
        agent.providerConfig?.providerId ??
        (agent.profileId ? profileMap.get(agent.profileId) : null);
      if (!providerId) continue;
      agentToProviderIdMap.set(agent.id, providerId);
      const providerName = providerMap.get(providerId);
      if (providerName) agentToProviderMap.set(agent.id, providerName);
    }
    return { agentToProviderMap, agentToProviderIdMap };
  }, [agents, profiles, providers]);
  const getProviderForAgent = useCallback(
    (agentId: string | null | undefined) =>
      agentId ? (agentToProviderMap.get(agentId) ?? null) : null,
    [agentToProviderMap],
  );
  const getProviderIdForAgent = useCallback(
    (agentId: string) => agentToProviderIdMap.get(agentId) ?? null,
    [agentToProviderIdMap],
  );

  return {
    // Agent presence
    agentPresence,
    agentPresenceLoading,
    presenceReady: !agentPresenceLoading && !agentsLoading,
    hasPresenceSnapshot: completePresence && agentsResponse !== undefined,

    // Active sessions
    activeSessions,
    isSessionRunning,

    // Agents and guests
    agents,
    guests,
    allAgentsAndGuests,
    agentsLoading,
    agentsError: agentsQueryError && agentsResponse === undefined,
    agentsQuerySuccess,

    // Profiles and providers
    profiles,
    providers,

    // Provider lookups
    agentToProviderMap,
    agentToProviderIdMap,
    getProviderForAgent,
    getProviderIdForAgent,

    // Preflight
    preflightResult,
    refetchPreflight,
  };
}
