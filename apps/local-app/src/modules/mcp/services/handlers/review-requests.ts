import { openFindingRefs } from '../../../review-gates/finding-state';
import {
  gateStates,
  isWaiting,
  phaseFacts,
  type DeliveryState,
} from '../../../review-gates/gate-state';
import type {
  AgentStorage,
  EpicStorage,
  GateEventStorage,
} from '../../../storage/interfaces/storage.interface';
import type { GateEvent } from '../../../storage/models/gate-event';
import type { Epic } from '../../../storage/models/domain.models';
import type { ReviewRequestSummary, ReviewRequestsPage, SessionContext } from '../../dtos/mcp.dto';
import { resolveAgentNames } from '../utils/agent-name-resolver';
import { inSessionTrack } from '../utils/session-context-helpers';

export const REVIEW_REQUEST_LIMIT = 10;

export type ReviewRequestReader = Pick<
  GateEventStorage,
  'listGateEventsByEpic' | 'listGateEventsByPhase'
>;

/**
 * The unresolved code reviews that cover the epic. A phase root also gets those that name
 * only one of its remediations. Each request is read with the full history of its phase, so a
 * newer request that covers the phase without this epic still supersedes it.
 *
 * A request does not count for a phase in another track. The current track of the phase decides,
 * not the request's `trackId` snapshot: when a track is removed, its epics and their open
 * requests continue in Main.
 */
export async function listReviewRequests(
  gates: ReviewRequestReader,
  storage: AgentStorage & Pick<EpicStorage, 'getEpicScopes'>,
  epic: Epic,
  session: SessionContext,
): Promise<ReviewRequestsPage | undefined> {
  const isPhase = !epic.parentId && epic.kind !== 'remediation';
  // The phase that each request covers through this epic.
  const coveredPhase = (rows: readonly GateEvent[]) =>
    rows.find(
      (row) =>
        row.fact === 'request_epic' &&
        (row.epicId === epic.id || (isPhase && row.phaseRootId === epic.id)),
    )?.phaseRootId;

  const named = gates.listGateEventsByEpic(epic.projectId, epic.id);
  const phases = new Set<string>();
  if (isPhase) phases.add(epic.id);
  for (const row of named) {
    if (row.fact === 'request_epic' && row.epicId === epic.id && row.phaseRootId)
      phases.add(row.phaseRootId);
  }
  const byPhase = (id: string) => gates.listGateEventsByPhase(epic.projectId, id);
  const facts = new Map(phaseFacts(phases, byPhase).map((row) => [row.id, row]));
  if (!facts.size) return undefined;

  const linkedIds = new Set<string>();
  for (const { fact, epicId, phaseRootId } of facts.values()) {
    if (fact !== 'request_epic') continue;
    if (epicId) linkedIds.add(epicId);
    if (phaseRootId) linkedIds.add(phaseRootId);
  }
  const scopes = await storage.getEpicScopes([...linkedIds]);
  const visible = (id: string) => {
    const scope = scopes.get(id);
    return !!scope && scope.projectId === epic.projectId && inSessionTrack(scope, session);
  };
  const namedEpics = new Map<string, string[]>();
  for (const { id, fact, requestId, epicId, phaseRootId } of facts.values()) {
    if (fact !== 'request_epic') continue;
    if (phaseRootId && scopes.has(phaseRootId) && !visible(phaseRootId)) facts.delete(id);
    // An epic whose phase is out of scope is no part of the set: a follow-up cannot name it.
    else if (requestId && epicId && visible(epicId))
      namedEpics.set(requestId, [...(namedEpics.get(requestId) ?? []), epicId]);
  }

  const unresolved: Array<{
    request: GateEvent;
    phaseIds: string[];
    state: DeliveryState;
    agentIds: string[];
    rows: GateEvent[];
  }> = [];
  for (const { request, rows, phases: phaseStates, recipients } of gateStates([
    ...facts.values(),
  ])) {
    const phase = coveredPhase(rows);
    const state = phase ? phaseStates.get(phase) : undefined;
    if (!phase || !isWaiting(state)) continue;
    unresolved.push({
      request,
      phaseIds: [...phaseStates.keys()],
      state,
      agentIds: recipients.map((recipient) => recipient.agentId),
      rows,
    });
  }
  if (!unresolved.length) return undefined;

  unresolved.sort(
    (a, b) =>
      b.request.recordedAt.localeCompare(a.request.recordedAt) ||
      b.request.id.localeCompare(a.request.id),
  );
  const page = unresolved.slice(0, REVIEW_REQUEST_LIMIT);

  // Each request shows the names that its own rows recorded: an agent renamed between two
  // requests keeps its old name on the old ref and its new name on the new ref.
  const missing = new Set<string>();
  const recordedNames = page.map(({ request, agentIds, rows }) => {
    const recorded = new Map<string, string>();
    for (const row of [request, ...rows]) {
      if (row.agentId && row.agentName && !recorded.has(row.agentId))
        recorded.set(row.agentId, row.agentName);
    }
    for (const id of [request.agentId, ...agentIds]) if (id && !recorded.has(id)) missing.add(id);
    return recorded;
  });
  const live = await resolveAgentNames(storage, missing);
  const nameOf = (recorded: Map<string, string>, id: string) => recorded.get(id) ?? live.get(id);

  const items: ReviewRequestSummary[] = page.map(
    ({ request, phaseIds, state, agentIds }, index) => {
      const recorded = recordedNames[index];
      return {
        ref: request.ref ?? '',
        epicIds: (namedEpics.get(request.id) ?? []).sort(),
        openFindings: openFindingRefs(phaseFacts(phaseIds, byPhase), phaseIds),
        senderName: (request.agentId && nameOf(recorded, request.agentId)) || null,
        recipients: agentIds.map((id) => nameOf(recorded, id) ?? id),
        state,
        createdAt: request.recordedAt,
      };
    },
  );
  return { items, total: unresolved.length, truncated: unresolved.length > items.length };
}
