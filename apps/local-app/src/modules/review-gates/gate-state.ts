import type { DeliveryOutcome, GateEvent } from '../storage/models/gate-event';

export type RecipientState = 'delivered' | 'failed' | 'not_confirmed';
export type DeliveryState = 'open' | 'undelivered' | 'delivery_not_confirmed';
export type PhaseState = DeliveryState | 'decided' | 'superseded';

/** True while the phase still waits for the decision of the request. */
export function isWaiting(state: PhaseState | undefined): state is DeliveryState {
  return state !== undefined && state !== 'decided' && state !== 'superseded';
}

const precedence: Record<DeliveryOutcome, number> = {
  pending: 0,
  queued: 1,
  delivered: 2,
  failed: 3,
};

export interface GateRecipient {
  agentId: string;
  attempts: Map<string, DeliveryOutcome>;
  reply?: GateEvent;
  state: RecipientState;
}

export interface GateRequestState {
  request: GateEvent;
  /** The other facts of the request, in the order of the input. */
  rows: GateEvent[];
  recipients: GateRecipient[];
  delivery: DeliveryState;
  phases: Map<string, PhaseState>;
}

/** Facts for one request. A pool callback can arrive before the dispatch result. */
export function gateRecipients(facts: readonly GateEvent[]): GateRecipient[] {
  const recipients = new Map<string, GateRecipient>();
  for (const row of facts) {
    const { agentId, attemptId, outcome, fact } = row;
    if (!agentId || (fact !== 'delivery' && fact !== 'reply')) continue;
    let recipient = recipients.get(agentId);
    if (!recipient) {
      recipient = { agentId, attempts: new Map(), state: 'not_confirmed' };
      recipients.set(agentId, recipient);
    }
    if (fact === 'reply') recipient.reply = row;
    else if (attemptId && outcome) {
      const current = recipient.attempts.get(attemptId);
      if (!current || precedence[outcome] > precedence[current])
        recipient.attempts.set(attemptId, outcome);
    }
  }
  for (const recipient of recipients.values()) {
    const outcomes = [...recipient.attempts.values()];
    if (recipient.reply || outcomes.includes('delivered')) recipient.state = 'delivered';
    else if (outcomes.length && outcomes.every((value) => value === 'failed'))
      recipient.state = 'failed';
  }
  return [...recipients.values()];
}

export function gateDelivery(recipients: readonly GateRecipient[]): DeliveryState {
  if (recipients.some((r) => r.state === 'delivered')) return 'open';
  return recipients.some((r) => r.state === 'not_confirmed')
    ? 'delivery_not_confirmed'
    : 'undelivered';
}

/** The facts of every request that covers one of these phases, each once. */
export function phaseFacts(
  phaseIds: Iterable<string>,
  listByPhase: (phaseId: string) => GateEvent[],
): GateEvent[] {
  const facts = new Map<string, GateEvent>();
  for (const id of phaseIds) for (const row of listByPhase(id)) facts.set(row.id, row);
  return [...facts.values()];
}

/** The phases that the review requests in these facts cover. */
export function coveredPhaseIds(facts: readonly GateEvent[]): Set<string> {
  return new Set(
    facts.flatMap((r) => (r.fact === 'request_epic' && r.phaseRootId ? [r.phaseRootId] : [])),
  );
}

/** The epics that the review requests in these facts name, and their phases. */
export function linkedEpicIds(facts: readonly GateEvent[]): string[] {
  const ids = facts.flatMap(({ fact, epicId, phaseRootId }) =>
    fact === 'request_epic' ? [epicId, phaseRootId] : [],
  );
  return [...new Set(ids.filter((id) => id !== null))];
}

/**
 * The live epics whose current track decides who waits for each covered phase: the phase itself,
 * or the epics that the requests name for it when it was deleted. A live remediation keeps the
 * ID of its deleted original as its phase. A phase with no live epic is absent.
 */
export function decidingEpics(
  facts: readonly GateEvent[],
  isLive: (epicId: string) => boolean,
): Map<string, string[]> {
  const deciding = new Map<string, Set<string>>();
  for (const { fact, phaseRootId, epicId } of facts) {
    if (fact !== 'request_epic' || !phaseRootId) continue;
    const id = isLive(phaseRootId) ? phaseRootId : epicId;
    if (!id || !isLive(id)) continue;
    deciding.set(phaseRootId, (deciding.get(phaseRootId) ?? new Set()).add(id));
  }
  return new Map([...deciding].map(([phaseId, ids]) => [phaseId, [...ids]]));
}

/** One project's history, oldest request first. Include later requests before filtering by date. */
export function gateStates(facts: readonly GateEvent[]): GateRequestState[] {
  const byRequest = new Map<string, GateEvent[]>();
  const requests: GateEvent[] = [];
  for (const row of facts) {
    if (row.fact === 'request') requests.push(row);
    else if (row.requestId) {
      const rows = byRequest.get(row.requestId) ?? [];
      rows.push(row);
      byRequest.set(row.requestId, rows);
    }
  }
  requests.sort((a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.id.localeCompare(b.id));
  const covered = new Set<string>();
  const states: GateRequestState[] = [];
  // Walk backwards so each phase sees only newer delivered requests.
  for (const request of requests.reverse()) {
    const rows = byRequest.get(request.id) ?? [];
    const recipients = gateRecipients(rows);
    const delivery = gateDelivery(recipients);
    const phases = new Map<string, PhaseState>();
    if (request.kind === 'code_review') {
      const decided = recipients.some((r) => r.reply?.decision);
      for (const { fact, phaseRootId } of rows) {
        if (fact !== 'request_epic' || !phaseRootId || phases.has(phaseRootId)) continue;
        phases.set(
          phaseRootId,
          decided ? 'decided' : covered.has(phaseRootId) ? 'superseded' : delivery,
        );
        if (delivery === 'open') covered.add(phaseRootId);
      }
    }
    states.push({ request, rows, recipients, delivery, phases });
  }
  return states.reverse();
}
