import { randomUUID } from 'node:crypto';
import type { DeliveryOutcome } from '../../agent-message-delivery/dtos/delivery.types';
import type { EpicsService } from '../../epics/services/epics.service';
import { findingTier, lastDecision, openFindingRefs } from '../../review-gates/finding-state';
import { gateRecipients, gateStates, isWaiting, phaseFacts } from '../../review-gates/gate-state';
import type {
  EpicStorage,
  GateEventStorage,
  ProjectStorage,
  WorkEventStorage,
} from '../../storage/interfaces/storage.interface';
import type { Epic, Status } from '../../storage/models/domain.models';
import type { GateAttempt, GateEvent } from '../../storage/models/gate-event';
import type { AgentSessionContext, SendMessageParams } from '../dtos/mcp.dto';
import { inSessionTrack } from './utils/session-context-helpers';
import { epicOperationContext, loadEpicInSession } from './utils/session-epics';

export type ReviewMessageStorage = GateEventStorage &
  EpicStorage &
  Pick<ProjectStorage, 'runInSyncTransaction'> &
  Pick<WorkEventStorage, 'listRemediationCreations'>;
type ReviewReply = NonNullable<NonNullable<SendMessageParams['review']>['reply']>;

interface ReviewActor {
  projectId: string;
  agentId: string;
  sessionId: string;
}

export interface PreparedReview {
  ref: string;
  /** The epics that the decision covers, by full ID. */
  epicIds: string[];
  /** Only for a request. */
  attempt?: GateAttempt;
}

export interface ReviewRequest extends PreparedReview {
  attempt: GateAttempt;
  /** What the last decision on these phases left open. */
  openFindings: string[];
}

/** The message tells the agent what to do next. */
export class ReviewRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const set = new Set(a);
  return a.length === b.length && b.every((item) => set.has(item));
}

const epicIdsOf = (rows: readonly GateEvent[]) =>
  rows.flatMap((r) => (r.fact === 'request_epic' && r.epicId ? [r.epicId] : [])).sort();

/**
 * The phase, and the others that wait for the same approval: those that the last decision on it
 * returned together, with no later decision of their own.
 */
function returnedTogether(storage: GateEventStorage, projectId: string, phaseId: string): string[] {
  const last = (id: string) => lastDecision(storage.listGateEventsByPhase(projectId, id), id);
  const returned = last(phaseId);
  if (returned?.decision !== 'changes_requested') return [phaseId];
  return returned.phaseIds.filter((id) => last(id)?.request.id === returned.request.id);
}

/**
 * The named epics, and the phases and remediations that wait with them, by phase. "Wait with
 * them" means in the same status, so that one decision closes all that is finished.
 */
async function coveredEpics(
  storage: ReviewMessageStorage,
  session: AgentSessionContext,
  projectId: string,
  addresses: readonly string[],
): Promise<Map<string, string>> {
  const load = (address: string) => loadEpicInSession({ storage }, projectId, address, session);
  // A deleted phase keeps its ID in the history. A phase in another track is not for this caller.
  const phaseOf = async ({ id, remediatesEpicId }: Epic) => {
    if (!remediatesEpicId) return id;
    const phase = (await storage.getEpicScopes([remediatesEpicId])).get(remediatesEpicId);
    const visible = !phase || (phase.projectId === projectId && inSessionTrack(phase, session));
    return visible ? remediatesEpicId : id;
  };
  const covered = new Map<string, string>();
  for (const address of addresses) {
    const found = await load(address);
    if (!('epic' in found)) {
      const { code, message } = found.error!;
      throw new ReviewRefusal(code, message);
    }
    const { epic } = found;
    const parent = epic.parentId ? await load(epic.parentId) : undefined;
    const phaseId = await phaseOf(parent && 'epic' in parent ? parent.epic : epic);
    covered.set(epic.id, phaseId);
    if (epic.parentId) continue;
    const waits = async (id: string) => {
      const other = await load(id);
      return 'epic' in other && other.epic.statusId === epic.statusId;
    };
    for (const id of returnedTogether(storage, projectId, phaseId)) {
      if (await waits(id)) covered.set(id, id);
      else if (id !== phaseId) continue;
      for (const { epicId } of await storage.listRemediationCreations(projectId, [id]))
        if (await waits(epicId)) covered.set(epicId, id);
    }
  }
  return covered;
}

/** Records the request. The same unanswered request keeps its ref, so a repeat is safe. */
export async function requestReview(
  storage: ReviewMessageStorage,
  session: AgentSessionContext,
  actor: ReviewActor,
  addresses: readonly string[],
  recipientIds: readonly string[],
): Promise<ReviewRequest> {
  const { projectId, agentId } = actor;
  const covered = await coveredEpics(storage, session, projectId, addresses);
  const epicIds = [...covered.keys()].sort();
  const phaseIds = new Set(covered.values());
  return storage.runInSyncTransaction(() => {
    const facts = phaseFacts(phaseIds, (id) => storage.listGateEventsByPhase(projectId, id));
    const waiting = gateStates(facts).find(
      ({ request, rows, phases }) =>
        request.agentId === agentId &&
        phases.size > 0 &&
        [...phases.values()].every(isWaiting) &&
        sameSet(epicIds, epicIdsOf(rows)),
    );
    const attemptId = randomUUID();
    const request =
      waiting?.request ??
      storage.appendGateRequestInTransaction({
        ...actor,
        epics: [...covered].map(([epicId, phaseRootId]) => ({ epicId, phaseRootId })),
        attemptId,
        recipientIds,
      });
    const attempt = { projectId, requestId: request.id, attemptId, recipientIds };
    if (waiting) storage.appendGateAttemptInTransaction(attempt);
    return {
      ref: request.ref!,
      epicIds,
      openFindings: openFindingRefs(facts, phaseIds),
      attempt,
    };
  });
}

/** The line under a request: what the decision covers, what is still open and how to answer. */
export function reviewRequestLine({ ref, epicIds, openFindings }: ReviewRequest): string {
  const open = openFindings.length ? ` Open findings: ${openFindings.join(', ')}.` : '';
  return `Review request ${ref} covers ${epicIds.join(', ')}.${open} Answer with review.reply.to = "${ref}".`;
}

/** Records the one decision of a request. The same answer again changes nothing. */
export function answerReview(
  storage: ReviewMessageStorage,
  actor: ReviewActor,
  { to, decision, findings = [] }: ReviewReply,
): Promise<PreparedReview> {
  const { projectId, agentId } = actor;
  const refs = [...new Set(findings)];
  // One writer at a time checks the earlier answers and claims the decision.
  return storage.runInSyncTransaction(() => {
    const request = storage.getGateRequestByRef(projectId, to);
    const rows = request ? storage.listGateEventsByRequest(projectId, request.id) : [];
    if (!request || !rows.some((r) => r.fact === 'delivery' && r.agentId === agentId))
      throw new ReviewRefusal(
        'REVIEW_NOT_INVITED',
        `No review request ${to} was sent to you. Copy the ref from the request text. When another agent got the request, send this message without review.`,
      );
    const answer = rows.find((r) => r.fact === 'reply' && r.decision);
    if (!answer) {
      const source = { ...actor, requestId: request.id };
      storage.appendGateReplyInTransaction({ ...source, decision });
      for (const ref of refs)
        storage.appendGateFindingInTransaction({ ...source, ref, tier: findingTier(ref) });
    } else {
      const listed = rows.flatMap((r) => (r.fact === 'finding' && r.ref ? [r.ref] : []));
      if (answer.agentId !== agentId || answer.decision !== decision || !sameSet(refs, listed)) {
        const given = [answer.decision, ...(listed.length ? [listed.join(', ')] : [])].join(': ');
        throw new ReviewRefusal(
          'REVIEW_ALREADY_ANSWERED',
          `${answer.agentName ?? 'An agent'} already answered ${to} (${given}), and that decision stands. Send this message without review. A new decision needs a new review request.`,
        );
      }
    }
    return { ref: to, epicIds: epicIdsOf(rows) };
  });
}

/** Each move is a normal update by the agent, so its events, automations and cleanup run. */
export async function moveReviewedEpics(
  ctx: { storage: EpicStorage; epicsService: Pick<EpicsService, 'updateEpic'> },
  session: AgentSessionContext,
  projectId: string,
  epicIds: readonly string[],
  status: Status,
): Promise<void> {
  for (const id of epicIds) {
    const found = await loadEpicInSession(ctx, projectId, id, session);
    // An epic that was deleted or moved to another track since the request has nothing to close.
    if (!('epic' in found) || found.epic.statusId === status.id) continue;
    try {
      await ctx.epicsService.updateEpic(
        id,
        { statusId: status.id },
        found.epic.version,
        epicOperationContext(session),
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new ReviewRefusal(
        'REVIEW_STATUS_NOT_SET',
        `The decision is recorded, but epic ${id} did not move to ${status.label}: ${reason} Nothing was sent. Send the same answer again.`,
      );
    }
  }
}

export async function dispatchReview(
  storage: ReviewMessageStorage,
  attempt: GateAttempt,
  send: () => Promise<DeliveryOutcome>,
): Promise<DeliveryOutcome> {
  const { projectId, requestId, attemptId } = attempt;
  let result: DeliveryOutcome;
  try {
    result = await send();
  } catch (error) {
    await storage.runInSyncTransaction(() => {
      const rows = storage.listGateEventsByRequest(projectId, requestId);
      for (const { agentId, attempts } of gateRecipients(rows)) {
        if (attempts.get(attemptId) === 'pending')
          storage.appendGateDeliveryInTransaction({
            projectId,
            requestId,
            attemptId,
            agentId,
            outcome: 'failed',
          });
      }
    });
    throw error;
  }
  await storage.runInSyncTransaction(() => {
    for (const { agentId, status } of result.results) {
      storage.appendGateDeliveryInTransaction({
        projectId,
        requestId,
        attemptId,
        agentId,
        outcome: status === 'failed' ? 'failed' : 'queued',
      });
    }
  });
  return result;
}
