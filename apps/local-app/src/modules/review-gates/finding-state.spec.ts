import type { GateEvent } from '../storage/models/gate-event';
import { decisionsByPhase, openFindingRefs } from './finding-state';
import { gateStates } from './gate-state';

// Pure facts reach every state without a database or a message flow.
const base: GateEvent = {
  id: '',
  projectId: 'p',
  recordedAt: '1',
  fact: 'request',
  requestId: null,
  ref: null,
  kind: null,
  trackId: null,
  epicId: null,
  phaseRootId: null,
  agentId: null,
  agentName: null,
  agentRole: null,
  sessionId: null,
  runId: null,
  attemptId: null,
  outcome: null,
  decision: null,
  tier: null,
};
type Decision = NonNullable<GateEvent['decision']>;
const tierOf = (ref: string) => (ref.startsWith('C') ? 'critical' : 'defect');
/** One decided code review. The decision is recorded at `at`, by default right after the request. */
const review = (
  n: number,
  decision: Decision,
  refs: string[] = [],
  { phases = ['P'], at = n }: { phases?: string[]; at?: number } = {},
): GateEvent[] => {
  const row = (fact: GateEvent['fact'], id: string, fields: Partial<GateEvent>): GateEvent => ({
    ...base,
    id: `r${n}${id}`,
    fact,
    requestId: `r${n}`,
    recordedAt: `${n}`,
    ...fields,
  });
  const answer = { agentId: 'reviewer', recordedAt: `${at}.5` };
  return [
    row('request', '', { kind: 'code_review' }),
    ...phases.map((phaseRootId) => row('request_epic', `-${phaseRootId}`, { phaseRootId })),
    row('reply', '-reply', { ...answer, decision }),
    ...refs.map((ref) => row('finding', `-${ref}`, { ...answer, ref, tier: tierOf(ref) })),
  ];
};
const decisions = (facts: GateEvent[], phaseId = 'P') =>
  decisionsByPhase(gateStates(facts))
    .get(phaseId)!
    .map(({ request, findings }) => ({
      request: request.id,
      findings: findings?.map((f) => [f.ref, f.state, f.rounds, f.requestId]) ?? null,
    }));
const open = (facts: GateEvent[], phases = ['P']) => openFindingRefs(facts, phases);

it('fixes a finding when the next decision leaves it out, and keeps the rest open', () => {
  const first = review(1, 'changes_requested', ['D10', 'D2', 'C1']);
  const second = review(2, 'changes_requested', ['D2', 'D11']);
  const third = review(3, 'approved');

  expect(open(first)).toEqual(['C1', 'D2', 'D10']);
  expect(open([...first, ...second])).toEqual(['D2', 'D11']);
  expect(open([...first, ...second, ...third])).toEqual([]);
  expect(decisions([...first, ...second])).toEqual([
    {
      request: 'r1',
      findings: [
        ['C1', 'fixed', 1, 'r1'],
        ['D2', 'open', 2, 'r1'],
        ['D10', 'fixed', 1, 'r1'],
      ],
    },
    {
      request: 'r2',
      findings: [
        ['D2', 'open', 2, 'r1'],
        ['D11', 'open', 1, 'r2'],
      ],
    },
  ]);
});

it('keeps the findings open when a later decision asks for changes and lists nothing', () => {
  const facts = [...review(1, 'changes_requested', ['D1']), ...review(2, 'changes_requested')];
  expect(decisions(facts)[1]).toEqual({ request: 'r2', findings: null });
  expect(open(facts)).toEqual(['D1']);
  expect(open([...facts, ...review(3, 'approved')])).toEqual([]);
});

it('starts a new finding when the ref of a fixed one is used again', () => {
  const facts = [
    ...review(1, 'changes_requested', ['D1']),
    ...review(2, 'changes_requested', ['D2']),
    ...review(3, 'changes_requested', ['D1']),
  ];
  expect(decisions(facts).map((d) => d.findings)).toEqual([
    [['D1', 'fixed', 1, 'r1']],
    [['D2', 'fixed', 1, 'r2']],
    [['D1', 'open', 1, 'r3']],
  ]);
});

it('follows the time of the decisions, not of the requests', () => {
  const facts = [
    ...review(1, 'approved', [], { at: 4 }),
    ...review(2, 'changes_requested', ['D1']),
  ];
  expect(decisions(facts).map((d) => d.request)).toEqual(['r2', 'r1']);
  expect(open(facts)).toEqual([]);
});

it('gives a phase that joins a later round the open finding of the other phase', () => {
  const facts = [
    ...review(1, 'changes_requested', ['D1']),
    ...review(2, 'changes_requested', ['D1', 'D2'], { phases: ['P', 'Q'] }),
  ];
  expect(decisions(facts, 'Q')).toEqual([
    {
      request: 'r2',
      findings: [
        ['D1', 'open', 1, 'r1'],
        ['D2', 'open', 1, 'r2'],
      ],
    },
  ]);
});

it('keeps a finding of a batch open for the phase that was not approved yet', () => {
  const facts = [
    ...review(1, 'changes_requested', ['D1'], { phases: ['P', 'Q'] }),
    ...review(2, 'approved'),
  ];
  expect(open(facts, ['P'])).toEqual([]);
  expect(open(facts, ['P', 'Q'])).toEqual(['D1']);
});
