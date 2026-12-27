import {
  decisionsByPhase,
  lastDecision,
  type Finding,
  type PhaseDecision,
} from '../review-gates/finding-state';
import { gateStates, type GateRequestState, type PhaseState } from '../review-gates/gate-state';
import type { GateEvent } from '../storage/models/gate-event';
import type { WorkEvent, RemediationCreation } from '../storage/models/work-event';
import { standingCompletion } from './root';

type Range = { from?: string; to: string };
/** `direct` means that the next request came without a new remediation. */
type Path = 'epic' | 'direct' | 'pending';
type Target = { requestId: string; phaseIds: string[] };

function add<T>(map: Map<string, T[]>, id: string, item: T) {
  const group = map.get(id) ?? [];
  group.push(item);
  map.set(id, group);
}

function requestDetail(state: GateRequestState, phaseIds: string[]) {
  const { request, rows, phases, delivery } = state;
  const invites = new Map<string, GateEvent>();
  for (const row of rows) {
    if (row.fact === 'delivery' && row.agentId && !invites.has(row.agentId))
      invites.set(row.agentId, row);
  }
  return {
    requestId: request.id,
    ref: request.ref,
    recordedAt: request.recordedAt,
    sender: { agentId: request.agentId, name: request.agentName, role: request.agentRole },
    phaseIds,
    phases: phaseIds.map((phaseId) => ({ phaseId, state: phases.get(phaseId)! })),
    delivery,
    decided: state.recipients.some((r) => r.reply?.decision),
    recipients: state.recipients.map(({ agentId, state }) => {
      const invite = invites.get(agentId);
      return { agentId, name: invite?.agentName ?? null, role: invite?.agentRole ?? null, state };
    }),
  };
}
type Detail = ReturnType<typeof requestDetail>;

function correctionPath(decidedAt: string, next: Detail | undefined, creations: string[]): Path {
  const inWindow = (at: string) => at > decidedAt && (!next || at <= next.recordedAt);
  if (creations.some(inWindow)) return 'epic';
  return next ? 'direct' : 'pending';
}

function phaseRounds(
  phaseId: string,
  decisions: readonly PhaseDecision[],
  requests: Detail[],
  creations: ReadonlyMap<string, string[]>,
) {
  const rounds = decisions.map(({ request, reply, decision, phaseIds, findings }, index) => {
    const at = reply.recordedAt;
    const returned = decision === 'changes_requested';
    // Relative to the decision, which can arrive after a newer request.
    const next = returned ? requests.find((r) => r.recordedAt > at) : undefined;
    // One remediation can fix all the phases that a decision returned together.
    const fixes = phaseIds.flatMap((id) => creations.get(id) ?? []);
    return {
      id: reply.id,
      requestId: request.id,
      ref: request.ref,
      agentId: reply.agentId,
      name: reply.agentName,
      decision,
      at,
      number: index + 1,
      phaseId,
      nextRequestId: next?.requestId ?? null,
      path: returned ? correctionPath(at, next, fixes) : null,
      findings,
    };
  });
  const returned = rounds.find((r) => r.decision === 'changes_requested');
  const approval =
    returned && rounds.find((r) => r.number > returned.number && r.decision === 'approved');
  return {
    phaseId,
    rounds,
    firstPass: rounds.length ? rounds[0].decision === 'approved' : null,
    elapsedMs: approval && returned ? Date.parse(approval.at) - Date.parse(returned.at) : null,
  };
}

export function gateHistory(
  facts: readonly GateEvent[],
  work: readonly RemediationCreation[],
  phaseIds: ReadonlySet<string>,
) {
  const creations = new Map<string, string[]>();
  for (const { remediatesEpicId, occurredAt } of work)
    if (remediatesEpicId) add(creations, remediatesEpicId, occurredAt);
  const deliveryEvidence = new Map<string, GateEvent[]>();
  const byPhase = new Map<string, Detail[]>();
  const requests: Detail[] = [];
  const states = gateStates(facts);
  for (const state of states) {
    const visible = [...state.phases.keys()].filter((id) => phaseIds.has(id));
    if (!visible.length) continue;
    const detail = requestDetail(state, visible);
    // Never timestamp a successful delivery with a later queued callback or failed retry.
    const attempts = new Map(state.recipients.map((r) => [r.agentId, r.attempts]));
    const evidence = state.rows
      .filter((r) => {
        if (r.fact === 'reply') return true;
        if (r.fact !== 'delivery' || !r.agentId || !r.attemptId) return false;
        if (state.delivery === 'open' && r.outcome !== 'delivered') return false;
        return attempts.get(r.agentId)?.get(r.attemptId) === r.outcome;
      })
      .sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
    deliveryEvidence.set(detail.requestId, evidence);
    requests.push(detail);
    for (const id of visible) add(byPhase, id, detail);
  }
  const decisions = decisionsByPhase(states);
  const phases = [...byPhase].map(([id, items]) =>
    phaseRounds(id, decisions.get(id) ?? [], items, creations),
  );
  return { requests, phases, deliveryEvidence };
}
type History = ReturnType<typeof gateHistory>;

const phasesOf = (rows: readonly Target[]) => [...new Set(rows.flatMap((r) => r.phaseIds))];
const requestCount = (rows: readonly Target[]) => new Set(rows.map((r) => r.requestId)).size;

/** The requests in `rows`, or `value`, and their phases. The count is null when `basis` is empty. */
function counted(basis: readonly unknown[], rows: readonly Target[], value = requestCount(rows)) {
  return { count: basis.length ? value : null, phaseIds: phasesOf(rows) };
}

/**
 * Each finding once. A review of several phases lists it for all of them, and it is open while one
 * of them still has it open.
 */
function distinctFindings(phases: History['phases']): (Finding & Target)[] {
  const distinct = new Map<string, Finding & Target>();
  for (const { phaseId, rounds } of phases) {
    for (const finding of rounds.flatMap((r) => r.findings ?? [])) {
      const key = `${finding.requestId} ${finding.ref}`;
      const known = distinct.get(key);
      if (!known) {
        distinct.set(key, { ...finding, phaseIds: [phaseId] });
        continue;
      }
      if (!known.phaseIds.includes(phaseId)) known.phaseIds.push(phaseId);
      known.rounds = Math.max(known.rounds, finding.rounds);
      if (finding.state === 'open') known.state = 'open';
    }
  }
  return [...distinct.values()];
}

/** The units are findings, except for `coverage`, which counts decisions. */
function findingMeasures(phases: History['phases'], returns: Round[], selected: Set<string>) {
  const recorded = distinctFindings(phases).filter((f) => selected.has(f.requestId));
  const matching = (test: (f: Finding) => boolean) => {
    const rows = recorded.filter(test);
    return counted(recorded, rows, rows.length);
  };
  const returned = returns.map(roundTarget);
  return {
    recorded: matching(() => true),
    byTier: {
      critical: matching((f) => f.tier === 'critical'),
      defect: matching((f) => f.tier === 'defect'),
    },
    open: matching((f) => f.state === 'open'),
    fixed: matching((f) => f.state === 'fixed'),
    stillOpenAfterReReview: matching((f) => f.rounds > 1),
    coverage: {
      withFindings: returns.length
        ? requestCount(returns.filter((r) => r.findings).map(roundTarget))
        : null,
      of: requestCount(returned) || null,
      phaseIds: phasesOf(returned),
    },
  };
}

type Round = History['phases'][number]['rounds'][number];
const roundTarget = ({ requestId, phaseId }: Round): Target => ({
  requestId,
  phaseIds: [phaseId],
});

export function summarizeGates(history: History, range: Range) {
  const inRange = (at: string) => (!range.from || at >= range.from) && at < range.to;
  const requests = history.requests.filter((r) => inRange(r.recordedAt));
  const selected = new Set(requests.map((r) => r.requestId));
  const first = history.phases.filter((p) => p.rounds.length && inRange(p.rounds[0].at));
  const approved = first.filter((p) => p.firstPass);
  const allReturns = history.phases.flatMap((p) => p.rounds.filter((r) => r.path !== null));
  const returns = allReturns.filter((r) => selected.has(r.requestId));
  // A batch can also hold phases that it reviews for the first time.
  const reReviews = allReturns.flatMap(({ nextRequestId, phaseId }) =>
    nextRequestId && selected.has(nextRequestId)
      ? [{ requestId: nextRequestId, phaseIds: [phaseId] }]
      : [],
  );
  const count = (rows: readonly Target[]) => counted(requests, rows);
  const correctionCount = (path?: Path) =>
    count(returns.filter((r) => !path || r.path === path).map(roundTarget));
  const stateCount = (state: PhaseState) =>
    count(
      requests
        .map(({ requestId, phases }) => ({
          requestId,
          phaseIds: phases.filter((p) => p.state === state).map((p) => p.phaseId),
        }))
        .filter((r) => r.phaseIds.length),
    );
  return {
    finalReview: {
      requests: count(requests),
      decisions: count(requests.filter((r) => r.decided)),
      firstPass: {
        approved: first.length ? approved.length : null,
        of: first.length || null,
        approvedPhaseIds: approved.map((p) => p.phaseId),
        phaseIds: first.map((p) => p.phaseId),
      },
      reReviews: count(reReviews),
      open: stateCount('open'),
      undelivered: stateCount('undelivered'),
      deliveryNotConfirmed: stateCount('delivery_not_confirmed'),
    },
    corrections: {
      ...correctionCount(),
      byPath: {
        epic: correctionCount('epic'),
        direct: correctionCount('direct'),
        pending: correctionCount('pending'),
      },
      elapsed: history.phases
        .filter((p) => p.rounds.some((r) => r.path && selected.has(r.requestId)))
        .map((p) => ({ phaseId: p.phaseId, elapsedMs: p.elapsedMs })),
    },
    findings: findingMeasures(history.phases, returns, selected),
  };
}

type ReviewTimelineItem = {
  type: 'review_requested' | 'review_delivery' | 'review_decided' | 'review_superseded';
  epicId: string;
  occurredAt: string;
  rowIds: string[];
  requestId: string;
  ref: string | null;
  delivery?: Detail['delivery'];
  decision?: Round['decision'];
  agentId?: string | null;
  name?: string | null;
};

/** Whether the last decision accepted the phase. `facts` must hold its full history. */
export function phaseAcceptance(facts: readonly GateEvent[], phaseId: string) {
  const latest = lastDecision(facts, phaseId);
  if (!latest) return 'not_recorded';
  return latest.decision === 'approved' ? 'approved' : 'not_approved';
}

export function phaseReviews(
  history: History,
  phaseId: string,
  work: readonly WorkEvent[],
  collectedSince: string,
) {
  const requests = history.requests.filter((r) => r.phaseIds.includes(phaseId));
  const phase = history.phases.find((p) => p.phaseId === phaseId);
  const rounds = phase?.rounds ?? [];
  const timeline: ReviewTimelineItem[] = [];
  let replacement: { requestId: string; proof: GateEvent } | undefined;
  for (const request of [...requests].reverse()) {
    const { requestId, ref, recordedAt, sender } = request;
    const common = { requestId, ref, epicId: phaseId };
    timeline.push({
      ...common,
      type: 'review_requested',
      occurredAt: recordedAt,
      rowIds: [requestId],
      agentId: sender.agentId,
      name: sender.name,
    });
    const deliveries = history.deliveryEvidence.get(requestId) ?? [];
    const proof = request.delivery === 'open' ? deliveries[0] : deliveries.at(-1);
    timeline.push({
      ...common,
      type: 'review_delivery',
      occurredAt: proof?.recordedAt ?? recordedAt,
      rowIds: deliveries.map((r) => r.id),
      delivery: request.delivery,
    });
    for (const { id, at, decision, agentId, name } of rounds.filter(
      (r) => r.requestId === requestId,
    ))
      timeline.push({
        ...common,
        type: 'review_decided',
        occurredAt: at,
        rowIds: [id],
        decision,
        agentId,
        name,
      });
    if (
      replacement &&
      request.phases.some((p) => p.phaseId === phaseId && p.state === 'superseded')
    ) {
      timeline.push({
        ...common,
        type: 'review_superseded',
        occurredAt: replacement.proof.recordedAt,
        rowIds: [requestId, replacement.requestId, replacement.proof.id],
      });
    }
    if (
      request.delivery === 'open' &&
      proof &&
      (!replacement || proof.recordedAt < replacement.proof.recordedAt)
    )
      replacement = { requestId, proof };
  }
  const done = standingCompletion(work, phaseId);
  const latest = rounds.at(-1);
  let label: string | null = null;
  if (done && latest?.decision === 'changes_requested' && done.occurredAt > latest.at)
    label = 'Done after changes requested, approval not recorded';
  else if (done && !latest)
    label =
      done.occurredAt < collectedSince ? 'Not recorded' : 'Completed without a recorded decision';
  else if (!requests.length) label = 'Not recorded';
  return {
    timeline,
    reviews: {
      label,
      requests,
      rounds,
      firstPass: phase?.firstPass ?? null,
      elapsedMs: phase?.elapsedMs ?? null,
    },
  };
}
