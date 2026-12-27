import { useCallback, useMemo } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type WsEnvelope } from '@/ui/lib/socket';
import { useAppSocket } from '@/ui/hooks/useAppSocket';
import {
  type RealtimeInvalidationRegistry,
  dispatchRealtimeEnvelope,
  exactTopic,
} from '@/ui/lib/realtime-invalidation-registry';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';

export type DeferredHoldReason =
  | 'human_draft'
  | 'operator_input'
  | 'provider_prompt'
  | 'terminal_menu'
  | 'unsent_text'
  | 'awaiting_quiet'
  | 'awaiting_idle';

export const HOLD_REASON_LABELS: Record<DeferredHoldReason, string> = {
  human_draft: 'Waiting for you to finish typing',
  operator_input: "Text or a menu may be open in the agent's prompt",
  provider_prompt: 'The agent waits for an answer in the terminal',
  terminal_menu: 'A menu may be open in the terminal',
  unsent_text: 'Unsent text may still be in the input box',
  awaiting_quiet: 'Waiting for terminal quiet',
  awaiting_idle: 'Waiting for provider idle',
};

/** Pool details from the API */
export interface PoolDetails {
  agentId: string;
  agentName: string;
  projectId: string;
  messageCount: number;
  humanHeldMessageCount: number;
  humanReleaseEligibleAt?: number;
  holdReason?: DeferredHoldReason;
  logPromptIds?: string[];
  hasDraft?: boolean;
  permissionMarks?: { requestId: string; requests: number }[];
  forceEligibleAt?: number;
  activeSessionId?: string;
  deferredMessageIds?: string[];
  waitingMs: number;
  messages: Array<{
    id: string;
    preview: string;
    source: string;
    timestamp: number;
  }>;
}

/** Server-derived Send now eligibility; never inferred from waitingMs or held counts. */
export function isForceEligible(pool: PoolDetails, now: number): boolean {
  return (
    (pool.holdReason === 'awaiting_quiet' || pool.holdReason === 'awaiting_idle') &&
    pool.forceEligibleAt !== undefined &&
    pool.forceEligibleAt <= now &&
    pool.activeSessionId !== undefined &&
    pool.deferredMessageIds !== undefined &&
    pool.deferredMessageIds.length > 0
  );
}

export interface ForceDeliveryResult {
  status: 'delivered' | 'unconfirmed' | 'deferred' | 'failed';
  deliveredCount?: number;
  reason?: string;
}

export class ForceConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ForceConflictError';
  }
}

export interface ForceDeliveryRequest {
  agentId: string;
  sessionId: string;
  messageIds: string[];
}

interface PoolsResponse {
  pools: PoolDetails[];
}

type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface ConflictBody {
  message?: string;
  code?: string;
}

/** The body of a refusal. Throws its message when the agent waits for an answer in the terminal. */
async function readConflict(response: Response): Promise<ConflictBody> {
  const body = (await response.json().catch(() => ({}))) as ConflictBody;
  if (body.code === 'PROMPT_OPEN') throw new Error(body.message);
  return body;
}

async function fetchPools(projectId: string, fetchFn: FetchFn): Promise<PoolDetails[]> {
  const res = await fetchFn(`/api/sessions/pools?projectId=${encodeURIComponent(projectId)}`);
  if (!res.ok) {
    throw new Error('Failed to fetch pools');
  }
  const data: PoolsResponse = await res.json();
  return data.pools;
}

async function forceDeferred(
  projectId: string,
  agentId: string,
  sessionId: string,
  messageIds: string[],
  fetchFn: FetchFn,
): Promise<ForceDeliveryResult> {
  const response = await fetchFn(
    `/api/sessions/pools/${encodeURIComponent(agentId)}/force-deferred`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, sessionId, messageIds }),
    },
  );
  if (response.status === 409) {
    throw new ForceConflictError((await readConflict(response)).message ?? 'Snapshot changed');
  }
  if (!response.ok) {
    throw new Error('Failed to force-send messages.');
  }
  return response.json() as Promise<ForceDeliveryResult>;
}

export interface HumanReleaseRequest {
  agentId: string;
  /** The person saw the warning about a menu. Without it the server refuses over a menu. */
  menuWarningShown?: boolean;
  draftWarningShown?: boolean;
  logPromptIds?: string[];
  permissionMarks?: PoolDetails['permissionMarks'];
  permissionWarningShown?: boolean;
}

async function releaseHumanHold(
  projectId: string,
  {
    agentId,
    menuWarningShown,
    draftWarningShown,
    logPromptIds,
    permissionWarningShown,
    permissionMarks,
  }: HumanReleaseRequest,
  fetchFn: FetchFn,
): Promise<void> {
  const response = await fetchFn(
    `/api/sessions/pools/${encodeURIComponent(agentId)}/release-human-hold`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId,
        menuWarningShown,
        draftWarningShown,
        logPromptIds,
        permissionWarningShown,
        permissionMarks,
      }),
    },
  );
  if (response.status === 409) await readConflict(response);
  if (!response.ok) {
    throw new Error(
      response.status === 409
        ? 'More recent terminal input postponed queued-message release.'
        : 'Failed to release queued messages.',
    );
  }
}

/**
 * Sole owner of the project-scoped message-pool query and its `messages/pools`
 * realtime invalidation. Consumers read the returned cache state directly; a
 * second subscriber joins the same shared socket and query key.
 */
export function useMessagePools(projectId: string | null) {
  const queryClient = useQueryClient();
  const apiFetch = useFetchFactory();
  // Realtime registry keys are string[]; the no-project placeholder keeps the
  // key well-formed while the disabled query never fetches.
  const poolsQueryKey = useMemo(() => ['pools', projectId ?? 'no-project'], [projectId]);

  const {
    data: pools,
    isLoading,
    error,
  } = useQuery({
    queryKey: poolsQueryKey,
    queryFn: () => fetchPools(projectId!, apiFetch),
    enabled: Boolean(projectId),
    refetchInterval: 5000, // Fallback poll; realtime invalidation is the primary refresh path
    staleTime: 1000,
  });

  const releaseMutation = useMutation({
    mutationFn: (request: HumanReleaseRequest) => releaseHumanHold(projectId!, request, apiFetch),
    // Also after a refusal: it can have changed the reason why the messages wait.
    onSettled: () => queryClient.invalidateQueries({ queryKey: poolsQueryKey }),
  });

  const forceMutation = useMutation({
    mutationFn: (req: ForceDeliveryRequest) =>
      forceDeferred(projectId!, req.agentId, req.sessionId, req.messageIds, apiFetch),
    onSettled: () => queryClient.invalidateQueries({ queryKey: poolsQueryKey }),
  });

  const poolsRegistry: RealtimeInvalidationRegistry = useMemo(
    () => [
      {
        match: exactTopic('messages/pools'),
        type: 'updated',
        entries: [{ kind: 'invalidate' as const, queryKey: poolsQueryKey }],
      },
    ],
    [poolsQueryKey],
  );

  const handleEnvelope = useCallback(
    (envelope: WsEnvelope) => {
      dispatchRealtimeEnvelope(envelope, poolsRegistry, queryClient);
    },
    [poolsRegistry, queryClient],
  );

  useAppSocket({ message: handleEnvelope }, [handleEnvelope]);

  return {
    pools,
    isLoading,
    error,
    releaseHumanHeldMessages: releaseMutation.mutateAsync,
    releasingAgentId: releaseMutation.isPending ? releaseMutation.variables.agentId : null,
    forceDeferredDelivery: forceMutation.mutateAsync,
    forcingAgentId: forceMutation.isPending ? (forceMutation.variables?.agentId ?? null) : null,
  };
}
