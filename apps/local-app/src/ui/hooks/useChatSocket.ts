import { useRef, useMemo, useCallback, useLayoutEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Socket } from 'socket.io-client';
import { agentQueryKeys } from '@/ui/lib/agents';
import { type WsEnvelope } from '@/ui/lib/socket';
import { useAmbientBackend } from './useFetchFactory';
import { useAppSocket } from '@/ui/hooks/useAppSocket';
import { useRealtimeDispatch } from '@/ui/hooks/useRealtimeDispatch';
import {
  exactTopic,
  type RealtimeInvalidationEntry,
  type RealtimeInvalidationRegistry,
} from '@/ui/lib/realtime-invalidation-registry';
import { chatQueryKeys } from '@/ui/hooks/useChatQueries';
import { trackRosterQueryKeys, tracksQueryKeys } from '@/ui/lib/tracks';
import { teamsQueryKeys } from '@/ui/lib/teams';
import { agentSessionTreeKeyPrefix } from '@/ui/lib/sessions';

export interface UseChatSocketOptions {
  projectId: string | null;
}

export interface UseChatSocketResult {
  socketRef: React.RefObject<Socket | null>;
}

/** The Chat reads that a track change can alter. */
function trackDependentQueryKeys(projectId: string) {
  return [
    ...trackRosterQueryKeys(projectId),
    [...tracksQueryKeys.epicSummary(projectId)],
    [...teamsQueryKeys.teams(projectId)],
    [...chatQueryKeys.agentPresence(projectId)],
    [...chatQueryKeys.activeSessions(projectId)],
  ];
}

function usePresenceRefresh(projectId: string | null) {
  const client = useQueryClient();
  const backend = useAmbientBackend();
  const scope = useMemo(
    () => ({ backend, projectId, client, notify: () => {} }),
    [backend, projectId, client],
  );
  useLayoutEffect(() => {
    if (!scope.projectId) return;
    const filters = { queryKey: chatQueryKeys.agentPresence(scope.projectId), exact: true };
    let active = true;
    let pending = false;
    let running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function refresh() {
      if (!active) return;
      running = true;
      // Joining an earlier poll cannot account for the notice that just arrived.
      pending = scope.client.isFetching(filters) > 0;
      const next = Date.now() + 250;
      void scope.client.invalidateQueries(filters, { cancelRefetch: false }).then(() => {
        if (!active) return;
        timer = setTimeout(
          () => {
            running = false;
            if (pending) refresh();
          },
          Math.max(0, next - Date.now()),
        );
      });
    }
    scope.notify = () => {
      if (running) pending = true;
      else refresh();
    };
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [scope]);
  return useCallback(
    (payload: Record<string, unknown>) => {
      if (payload.projectId && payload.projectId !== scope.projectId) return;
      scope.notify();
    },
    [scope],
  );
}

export function useChatSocket({ projectId }: UseChatSocketOptions): UseChatSocketResult {
  const queryClient = useQueryClient();

  const socketRef = useRef<Socket | null>(null);
  const refreshPresence = usePresenceRefresh(projectId);

  const refreshMainStatus = useCallback(() => {
    if (!projectId) return;
    const filters = { queryKey: tracksQueryKeys.mainStatus(projectId), exact: true };
    // Invalidation alone can reuse a pending first read from before the merge.
    void queryClient.cancelQueries(filters).then(() => queryClient.invalidateQueries(filters));
  }, [projectId, queryClient]);

  const invalidationRegistry: RealtimeInvalidationRegistry = useMemo(() => {
    if (!projectId) return [];
    const stateTopic = `project/${projectId}/state`;
    const matchEpics = exactTopic(`project/${projectId}/epics`);
    const invalidateSummary: RealtimeInvalidationEntry = {
      kind: 'invalidate',
      queryKey: [...tracksQueryKeys.epicSummary(projectId)],
    };
    const trackEntries = trackDependentQueryKeys(projectId).map<RealtimeInvalidationEntry>(
      (queryKey) => ({ kind: 'invalidate', queryKey }),
    );
    trackEntries.push({ kind: 'custom-handler', handler: refreshMainStatus });
    const trackChanges = ['track.created', 'track.updated', 'track.removed'].map(
      (type): RealtimeInvalidationRegistry[number] => ({
        match: (topic) => topic === stateTopic,
        type,
        entries: trackEntries,
      }),
    );
    return [
      ...trackChanges,
      ...['created', 'updated', 'deleted', 'remote-synced'].map(
        (type): RealtimeInvalidationRegistry[number] => ({
          match: matchEpics,
          type,
          entries: [invalidateSummary],
        }),
      ),
      {
        match: (t: string) => t === stateTopic,
        type: 'agent.created',
        entries: [
          { kind: 'invalidate', queryKey: [...agentQueryKeys.project(projectId)] },
          { kind: 'invalidate', queryKey: ['active-sessions', projectId] },
        ],
      },
      {
        match: (t: string) => t === stateTopic,
        type: 'agent.updated',
        // Turning an agent off stops its session: family trees show its running state.
        entries: [
          { kind: 'invalidate', queryKey: [...agentQueryKeys.project(projectId)] },
          { kind: 'invalidate', queryKey: [...agentSessionTreeKeyPrefix] },
        ],
      },
      {
        match: (t: string) => t === stateTopic,
        type: 'team.member.added',
        entries: [
          { kind: 'invalidate', queryKey: [...agentQueryKeys.project(projectId)] },
          { kind: 'invalidate', queryKey: ['teams', projectId] },
        ],
      },
      {
        match: (t: string) => t === stateTopic,
        type: 'team.member.removed',
        entries: [
          { kind: 'invalidate', queryKey: [...agentQueryKeys.project(projectId)] },
          { kind: 'invalidate', queryKey: ['teams', projectId] },
        ],
      },
      {
        match: (t: string) => t === stateTopic,
        type: 'agent.deleted',
        entries: [
          invalidateSummary,
          { kind: 'invalidate', queryKey: [...agentQueryKeys.project(projectId)] },
          { kind: 'invalidate', queryKey: ['agent-presence', projectId] },
          { kind: 'invalidate', queryKey: ['active-sessions', projectId] },
          { kind: 'invalidate', queryKey: ['teams', projectId] },
          { kind: 'invalidate', queryKey: ['teams', 'detail'] },
          // A deleted agent's stopped sessions move to a family member.
          { kind: 'invalidate', queryKey: [...agentSessionTreeKeyPrefix] },
        ],
      },
      {
        match: (t: string) => t === stateTopic,
        type: 'team.config.updated',
        entries: [{ kind: 'invalidate', queryKey: ['teams', projectId] }],
      },
      {
        match: (t: string) => t.startsWith('agent/'),
        type: 'presence',
        entries: [{ kind: 'custom-handler', handler: refreshPresence }],
      },
      {
        match: (t: string) => t.startsWith('session/'),
        type: 'activity',
        entries: [{ kind: 'custom-handler', handler: refreshPresence }],
      },
    ];
  }, [projectId, refreshMainStatus, refreshPresence]);

  useRealtimeDispatch(invalidationRegistry);

  const handleTeamDetailInvalidation = useCallback(
    (payload: Record<string, unknown>) => {
      const teamId = payload?.teamId as string | undefined;
      if (teamId) {
        queryClient.invalidateQueries({ queryKey: teamsQueryKeys.detail(teamId) });
      }
    },
    [queryClient],
  );

  // A track event that is sent while the socket is down never arrives. The track list has no
  // polling, so each connect reloads what a missed event would have refreshed.
  const handleSocketConnect = useCallback(() => {
    if (!projectId) return;
    for (const queryKey of trackDependentQueryKeys(projectId)) {
      void queryClient.invalidateQueries({ queryKey });
    }
    refreshMainStatus();
  }, [queryClient, projectId, refreshMainStatus]);

  const selectedSocket = useAppSocket(
    {
      connect: handleSocketConnect,
      message: (envelope: WsEnvelope) => {
        const { topic, type, payload } = envelope;

        if (projectId && topic === `project/${projectId}/state`) {
          if (type === 'team.member.added' || type === 'team.member.removed') {
            handleTeamDetailInvalidation(payload as Record<string, unknown>);
          }
          if (type === 'team.config.updated') {
            handleTeamDetailInvalidation(payload as Record<string, unknown>);
          }
        }
      },
    },
    [projectId, handleTeamDetailInvalidation, handleSocketConnect],
  );

  socketRef.current = selectedSocket;

  return { socketRef };
}
