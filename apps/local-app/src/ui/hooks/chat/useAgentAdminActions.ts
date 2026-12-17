import type { AgentsController } from '@/modules/agents/controllers/agents.controller';
import { useCallback, useMemo, useState } from 'react';
import { onlineManager, useMutation, useQueryClient, type QueryState } from '@tanstack/react-query';
import { agentQueryKeys } from '@/ui/lib/agents';
import { getErrorMessage, useToastHelpers } from '@/ui/lib/toast-helpers';
import { chatQueryKeys, type AgentOrGuest } from '@/ui/hooks/useChatQueries';
import { teamsQueryKeys } from '@/ui/lib/teams';
import { agentSessionTreeKeyPrefix, terminateSession } from '@/ui/lib/sessions';
import type { ActiveSession, AgentPresenceMap } from '@/ui/lib/sessions';
import type { QuickAddPayload } from '@/ui/components/chat/TeamQuickAddButton';

type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** The latest request succeeded, and no newer request is in flight or due. */
function isCurrentAnswer<T>(state: QueryState<T> | undefined): state is QueryState<T> {
  return state?.status === 'success' && state.fetchStatus === 'idle' && !state.isInvalidated;
}

export interface CloneAgentRequest {
  agent: AgentOrGuest;
  teamId?: string;
  teamName?: string;
  isTeamLead?: boolean;
}

export interface UseAgentAdminActionsOptions {
  apiFetch: FetchFn;
  projectId: string | null;
  agents: AgentOrGuest[];
  activeSessions: ActiveSession[];
}

export interface UseAgentAdminActionsResult {
  // Clone
  pendingCloneAgent: CloneAgentRequest | null;
  setPendingCloneAgent: (payload: CloneAgentRequest | null) => void;
  pendingCloneName: string;
  cloneTargetTeam: { teamId: string; teamName: string } | null;
  handleConfirmClone: () => void;
  cloningAgent: boolean;
  // Delete
  pendingDeleteAgent: AgentOrGuest | null;
  setPendingDeleteAgent: (agent: AgentOrGuest | null) => void;
  pendingDeleteAgentId: string | null;
  pendingDeleteHasSession: boolean;
  handleConfirmDelete: () => void;
  deletingAgent: boolean;
  // Disable / Enable
  /** Disables at once only for an agent known to be offline; otherwise opens the confirmation first. */
  requestDisableAgent: (agent: AgentOrGuest) => void;
  pendingDisableAgent: AgentOrGuest | null;
  cancelDisableAgent: () => void;
  handleConfirmDisable: () => void;
  disablingAgent: boolean;
  enableAgent: (agent: AgentOrGuest) => void;
  // Quick-add
  handleAddTeamAgent: (payload: QuickAddPayload) => void;
}

/**
 * Agent admin mutations (clone / delete / team quick-add), extracted from ChatPage.
 * Owns the two confirmation-dialog targets and their pending state; ChatPage renders
 * the dialogs from this state. Toast copy, the shared invalidation fan-out
 * (agents + presence + active-sessions + teams list + `['teams','detail']`), the 409
 * delete-conflict message, and the terminate-then-delete ordering are preserved
 * verbatim.
 */
export function useAgentAdminActions({
  apiFetch,
  projectId,
  agents,
  activeSessions,
}: UseAgentAdminActionsOptions): UseAgentAdminActionsResult {
  const queryClient = useQueryClient();
  const { toast, showError } = useToastHelpers();

  const invalidateAgentAndTeamCaches = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: agentQueryKeys.project(projectId) });
    queryClient.invalidateQueries({ queryKey: chatQueryKeys.agentPresence(projectId) });
    queryClient.invalidateQueries({ queryKey: chatQueryKeys.activeSessions(projectId) });
    if (projectId) {
      queryClient.invalidateQueries({ queryKey: teamsQueryKeys.teams(projectId) });
    }
    queryClient.invalidateQueries({ queryKey: ['teams', 'detail'] });
  }, [queryClient, projectId]);

  // ── Clone agent ──
  const [pendingCloneAgent, setPendingCloneAgent] = useState<CloneAgentRequest | null>(null);

  const computeCloneName = useCallback(
    (baseName: string): string => {
      const existingNames = new Set(agents.map((a) => a.name.toLowerCase()));
      for (let n = 1; ; n++) {
        const candidate = `${baseName} (${n})`;
        if (!existingNames.has(candidate.toLowerCase())) return candidate;
      }
    },
    [agents],
  );

  const pendingCloneName = pendingCloneAgent ? computeCloneName(pendingCloneAgent.agent.name) : '';
  const cloneTargetTeam = useMemo(
    () =>
      pendingCloneAgent?.teamId && !pendingCloneAgent?.isTeamLead
        ? { teamId: pendingCloneAgent.teamId, teamName: pendingCloneAgent.teamName ?? '' }
        : null,
    [pendingCloneAgent],
  );

  const cloneAgentMutation = useMutation({
    mutationFn: async (payload: {
      projectId: string;
      profileId: string;
      name: string;
      description?: string | null;
      providerConfigId: string;
      modelOverride?: string | null;
      targetTeamId?: string | null;
    }) => {
      const res = await apiFetch('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: payload.projectId,
          profileId: payload.profileId,
          name: payload.name,
          description: payload.description,
          providerConfigId: payload.providerConfigId,
          modelOverride: payload.modelOverride,
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.message ?? 'Failed to clone agent');
      }
      const created = (await res.json()) as Awaited<ReturnType<AgentsController['createAgent']>> & {
        teamAddFailed?: boolean;
      };

      if (payload.targetTeamId) {
        try {
          const teamDetailRes = await apiFetch(`/api/teams/${payload.targetTeamId}`);
          if (!teamDetailRes.ok) {
            return { ...created, teamAddFailed: true };
          }
          const teamDetail = await teamDetailRes.json();
          const currentMemberIds = (teamDetail.members ?? []).map(
            (m: { agentId: string }) => m.agentId,
          );
          const putRes = await apiFetch(`/api/teams/${payload.targetTeamId}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              memberAgentIds: [...currentMemberIds, created.id],
            }),
          });
          if (!putRes.ok) {
            return { ...created, teamAddFailed: true };
          }
        } catch {
          return { ...created, teamAddFailed: true };
        }
      }

      return created;
    },
    onSuccess: (result) => {
      const targetTeamName = cloneTargetTeam?.teamName;
      const sourceAgentName = pendingCloneAgent?.agent.name ?? '';
      setPendingCloneAgent(null);
      if (result?.teamAddFailed && targetTeamName) {
        toast({
          title: `Cloned ${pendingCloneName}`,
          description: `Couldn't add it to ${targetTeamName}. Add it manually via Teams page.`,
          variant: 'destructive',
        });
      } else if (targetTeamName) {
        toast({ title: `Cloned ${sourceAgentName} into ${targetTeamName}` });
      } else {
        toast({ title: 'Cloned agent' });
      }
      invalidateAgentAndTeamCaches();
    },
    onError: (error) => {
      showError({
        title: 'Failed to clone agent',
        description: getErrorMessage(error, 'Unknown error'),
      });
    },
  });

  const handleConfirmClone = useCallback(() => {
    if (!pendingCloneAgent || !projectId) return;
    const src = pendingCloneAgent.agent;
    cloneAgentMutation.mutate({
      projectId,
      profileId: src.profileId ?? '',
      name: pendingCloneName,
      description: src.description ?? null,
      providerConfigId: src.providerConfigId ?? '',
      modelOverride: src.modelOverride ?? null,
      targetTeamId: cloneTargetTeam?.teamId ?? null,
    });
  }, [pendingCloneAgent, projectId, pendingCloneName, cloneTargetTeam, cloneAgentMutation]);

  // ── Delete agent ──
  const [pendingDeleteAgent, setPendingDeleteAgent] = useState<AgentOrGuest | null>(null);
  const [pendingDeleteAgentId, setPendingDeleteAgentId] = useState<string | null>(null);

  const pendingDeleteHasSession = useMemo(() => {
    if (!pendingDeleteAgent) return false;
    return activeSessions.some(
      (s) => s.agentId === pendingDeleteAgent.id && s.status === 'running',
    );
  }, [pendingDeleteAgent, activeSessions]);

  const deleteAgentMutation = useMutation({
    mutationFn: async (agentId: string) => {
      const agentSessions = activeSessions.filter(
        (s) => s.agentId === agentId && s.status === 'running',
      );
      if (agentSessions.length > 0) {
        await Promise.all(
          agentSessions.map((s) => terminateSession(s.id, apiFetch, { expectedAgentId: agentId })),
        );
      }
      const res = await apiFetch(`/api/agents/${agentId}`, { method: 'DELETE' });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (res.status === 409) {
          throw new Error("Can't delete — agent is currently running. Try again in a moment.");
        }
        throw new Error(body.message ?? 'Failed to delete agent');
      }
    },
    onMutate: (agentId) => {
      setPendingDeleteAgentId(agentId);
    },
    onSuccess: () => {
      setPendingDeleteAgent(null);
      toast({ title: 'Agent deleted' });
      invalidateAgentAndTeamCaches();
      // The deleted agent's stopped sessions move to a family member.
      void queryClient.invalidateQueries({ queryKey: agentSessionTreeKeyPrefix });
    },
    onError: (error) => {
      showError({
        title: 'Failed to delete agent',
        description: getErrorMessage(error, 'Unknown error'),
      });
    },
    onSettled: () => {
      setPendingDeleteAgentId(null);
    },
  });

  const handleConfirmDelete = useCallback(() => {
    if (!pendingDeleteAgent) return;
    deleteAgentMutation.mutate(pendingDeleteAgent.id);
  }, [pendingDeleteAgent, deleteAgentMutation]);

  // ── Disable / Enable agent ──
  const [pendingDisableAgent, setPendingDisableAgent] = useState<AgentOrGuest | null>(null);

  const setAgentDisabledMutation = useMutation({
    mutationFn: async (payload: { agentId: string; action: 'disable' | 'enable' }) => {
      const res = await apiFetch(`/api/agents/${payload.agentId}/${payload.action}`, {
        method: 'POST',
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.message ?? `Failed to ${payload.action} agent`);
      }
    },
    onSuccess: (_data, { action }) => {
      setPendingDisableAgent(null);
      invalidateAgentAndTeamCaches();
      // Turning an agent off stops its session: family trees show its running state.
      void queryClient.invalidateQueries({ queryKey: agentSessionTreeKeyPrefix });
      toast({ title: action === 'disable' ? 'Agent disabled' : 'Agent enabled' });
    },
    onError: (error, { action }) => {
      setPendingDisableAgent(null);
      showError({
        title: `Failed to ${action} agent`,
        description: getErrorMessage(error, 'Unknown error'),
      });
    },
  });
  const mutateDisabled = setAgentDisabledMutation.mutate;

  // Disable at once only for an agent that is known to be offline: the browser
  // is connected, and the latest presence and session-list requests both
  // succeeded, are settled, and show no session. A failed, missing or
  // invalidated answer, a refresh in flight, or two answers that disagree asks
  // first. A cached answer says nothing while a newer one is on its way, and a
  // disconnected browser would send the request later, on reconnect.
  const requestDisableAgent = useCallback(
    (agent: AgentOrGuest) => {
      const sessions = queryClient.getQueryState<ActiveSession[]>(
        chatQueryKeys.activeSessions(projectId),
      );
      const presence = queryClient.getQueryState<AgentPresenceMap>(
        chatQueryKeys.agentPresence(projectId),
      );
      const confirmedOffline =
        onlineManager.isOnline() &&
        isCurrentAnswer(sessions) &&
        isCurrentAnswer(presence) &&
        !sessions.data?.some((s) => s.agentId === agent.id && s.status === 'running') &&
        presence.data?.[agent.id]?.online !== true;
      if (!confirmedOffline) {
        setPendingDisableAgent(agent);
        return;
      }
      mutateDisabled({ agentId: agent.id, action: 'disable' });
    },
    [mutateDisabled, projectId, queryClient],
  );

  const cancelDisableAgent = useCallback(() => setPendingDisableAgent(null), []);

  const handleConfirmDisable = useCallback(() => {
    if (!pendingDisableAgent) return;
    mutateDisabled({ agentId: pendingDisableAgent.id, action: 'disable' });
  }, [pendingDisableAgent, mutateDisabled]);

  const enableAgent = useCallback(
    (agent: AgentOrGuest) => mutateDisabled({ agentId: agent.id, action: 'enable' }),
    [mutateDisabled],
  );

  // ── Quick-add team agent ──
  const createTeamAgentMutation = useMutation({
    mutationFn: async (payload: {
      teamId: string;
      teamName: string;
      providerConfigId: string;
      name: string;
    }) => {
      const res = await apiFetch(`/api/teams/${payload.teamId}/agents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerConfigId: payload.providerConfigId,
          name: payload.name,
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.message ?? 'Failed to add agent');
      }
      return { agent: await res.json(), teamName: payload.teamName };
    },
    onSuccess: ({ agent, teamName }) => {
      toast({ title: `Added ${agent.name} to ${teamName}` });
      invalidateAgentAndTeamCaches();
    },
    onError: (error) => {
      showError({
        title: 'Failed to add agent',
        description: getErrorMessage(error, 'Unknown error'),
      });
    },
  });

  const { mutate: createTeamAgent } = createTeamAgentMutation;
  const handleAddTeamAgent = useCallback(
    (payload: QuickAddPayload) => {
      createTeamAgent({
        teamId: payload.teamId,
        teamName: payload.teamName,
        providerConfigId: payload.providerConfigId,
        name: payload.computedName,
      });
    },
    [createTeamAgent],
  );

  return {
    pendingCloneAgent,
    setPendingCloneAgent,
    pendingCloneName,
    cloneTargetTeam,
    handleConfirmClone,
    cloningAgent: cloneAgentMutation.isPending,
    pendingDeleteAgent,
    setPendingDeleteAgent,
    pendingDeleteAgentId,
    pendingDeleteHasSession,
    handleConfirmDelete,
    deletingAgent: deleteAgentMutation.isPending,
    requestDisableAgent,
    pendingDisableAgent,
    cancelDisableAgent,
    handleConfirmDisable,
    disablingAgent: setAgentDisabledMutation.isPending,
    enableAgent,
    handleAddTeamAgent,
  };
}
