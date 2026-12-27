import type { GateEvent } from '../storage/models/gate-event';
import { gateStates, type GateRequestState } from './gate-state';

/** The reviewer's short ref of a finding that must be fixed before approval, as in C1 or D2. */
export const FINDING_REF_PATTERN = /^[A-Z]\d{1,3}$/;

type FindingTier = NonNullable<GateEvent['tier']>;

/** C is critical. Every other letter is a defect. */
export function findingTier(ref: string): FindingTier {
  return ref.startsWith('C') ? 'critical' : 'defect';
}

export interface Finding {
  ref: string;
  tier: FindingTier;
  /** The request whose decision listed it first. */
  requestId: string;
  /** How many decisions listed it. */
  rounds: number;
  state: 'open' | 'fixed';
}

export interface PhaseDecision {
  request: GateEvent;
  reply: GateEvent;
  decision: NonNullable<GateEvent['decision']>;
  /** Every phase that the decision covers. */
  phaseIds: string[];
  /** What the decision lists as not fixed. Null when it asks for changes and lists nothing. */
  findings: Finding[] | null;
}

/**
 * The decisions on each phase, oldest first. `states` must hold the full history of the phases. A
 * finding keeps its ref while it is open: it is fixed when the next decision does not list it.
 */
export function decisionsByPhase(
  states: readonly GateRequestState[],
): Map<string, PhaseDecision[]> {
  const decided = states.flatMap(({ request, rows, phases }) =>
    rows.flatMap((reply) =>
      reply.fact === 'reply' && reply.decision
        ? [{ request, rows, reply, decision: reply.decision, phaseIds: [...phases.keys()] }]
        : [],
    ),
  );
  decided.sort(
    (a, b) =>
      a.reply.recordedAt.localeCompare(b.reply.recordedAt) || a.reply.id.localeCompare(b.reply.id),
  );
  const open = new Map<string, Map<string, Finding>>();
  const byPhase = new Map<string, PhaseDecision[]>();
  for (const { rows, ...round } of decided) {
    const { request, decision, phaseIds } = round;
    // A phase that joins a later round shares the findings that another phase brings into it.
    const listed = rows.flatMap(({ fact, ref, tier }) => {
      if (fact !== 'finding' || !ref || !tier) return [];
      const known = phaseIds.flatMap((id) => open.get(id)?.get(ref) ?? []);
      return [{ ref, tier, requestId: known[0]?.requestId ?? request.id }];
    });
    // Changes were asked for without a list, so nothing says which findings are fixed.
    const silent = decision === 'changes_requested' && !listed.length;
    for (const phaseId of phaseIds) {
      const before = open.get(phaseId);
      const findings = listed.map((entry): Finding => {
        const finding = before?.get(entry.ref) ?? { ...entry, rounds: 0, state: 'open' };
        finding.rounds += 1;
        return finding;
      });
      if (!silent) {
        const now = new Map(findings.map((finding) => [finding.ref, finding]));
        for (const [ref, finding] of before ?? []) if (!now.has(ref)) finding.state = 'fixed';
        open.set(phaseId, now);
      }
      const decisions = byPhase.get(phaseId) ?? [];
      decisions.push({ ...round, findings: silent ? null : sortRefs(findings) });
      byPhase.set(phaseId, decisions);
    }
  }
  return byPhase;
}

/** The last decision on the phase. `facts` must hold its full history. */
export function lastDecision(
  facts: readonly GateEvent[],
  phaseId: string,
): PhaseDecision | undefined {
  return decisionsByPhase(gateStates(facts)).get(phaseId)?.at(-1);
}

/** The refs that are still open in these phases. `facts` must hold their full history. */
export function openFindingRefs(facts: readonly GateEvent[], phaseIds: Iterable<string>): string[] {
  const byPhase = decisionsByPhase(gateStates(facts));
  const open = new Map<string, Finding>();
  for (const phaseId of phaseIds)
    for (const { findings } of byPhase.get(phaseId) ?? [])
      for (const finding of findings ?? [])
        if (finding.state === 'open') open.set(finding.ref, finding);
  return sortRefs([...open.values()]).map(({ ref }) => ref);
}

function sortRefs(findings: Finding[]): Finding[] {
  return findings.sort((a, b) => a.ref.localeCompare(b.ref, 'en', { numeric: true }));
}
