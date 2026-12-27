import type { GateEvent } from '../storage/models/gate-event';
import { gateHistory, summarizeGates, phaseReviews } from './gates';
import type { WorkEvent } from './workflow';

// Timestamped facts are sufficient to test window boundaries and the unit of each measure.
const at = (ms: number) => new Date(ms).toISOString();
function fact(
  f: GateEvent['fact'],
  time: number,
  requestId: string | null,
  patch: Partial<GateEvent> = {},
): GateEvent {
  return {
    id: f + '-' + time,
    projectId: 'p',
    recordedAt: at(time),
    fact: f,
    requestId,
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
    ...patch,
  };
}
const delivery = (
  id: string,
  t: number,
  agentId = 'a',
  outcome: GateEvent['outcome'] = 'delivered',
) => fact('delivery', t, id, { attemptId: 'one', agentId, outcome });
function code(t: number, decision: GateEvent['decision'], phases = ['P'], refs: string[] = []) {
  const id = 'r' + t;
  return [
    fact('request', t, id, { id, kind: 'code_review' }),
    ...phases.map((phaseRootId) =>
      fact('request_epic', t, id, { phaseRootId, epicId: phaseRootId }),
    ),
    delivery(id, t + 1),
    ...(decision ? [fact('reply', t + 2, id, { agentId: 'a', decision })] : []),
    ...refs.map((ref) =>
      fact('finding', t + 2, id, {
        id: ref + '-' + t,
        ref,
        tier: ref.startsWith('C') ? 'critical' : 'defect',
      }),
    ),
  ];
}
const creation = (t: number) => ({
  epicId: 'fix' + t,
  remediatesEpicId: 'P',
  occurredAt: at(t),
});
const history = (facts: GateEvent[], work: ReturnType<typeof creation>[] = []) =>
  gateHistory(facts, work, new Set(['P', 'Q']));
const summary = (h: ReturnType<typeof history>, from = 0, to = 100) =>
  summarizeGates(h, { from: at(from), to: at(to) });
const changes = code(1, 'changes_requested');
it.each([
  { path: 'epic', work: [creation(10)] },
  { path: 'direct', work: [creation(3), creation(11)] },
] as const)(
  'derives $path from (decision, next request] and retains first-pass across ranges',
  ({ path, work }) => {
    const h = history([...changes, ...code(10, 'approved')], [...work]);
    expect(h.phases[0]).toMatchObject({
      firstPass: false,
      elapsedMs: 9,
      rounds: [
        { number: 1, path },
        { number: 2, path: null },
      ],
    });
    expect(summary(h)).toMatchObject({
      finalReview: { firstPass: { approved: 0, of: 1 } },
      corrections: { count: 1, byPath: { [path]: { count: 1, phaseIds: ['P'] } } },
    });
    expect(summary(h, 10).finalReview.firstPass.of).toBeNull();
    expect(summary(h, 3, 4).finalReview.firstPass.phaseIds).toEqual(['P']);
  },
);
it('keeps sequential remediation windows independent and waits for the next request', () => {
  const h = history(
    [...changes, ...code(10, 'changes_requested'), ...code(20, 'changes_requested')],
    [creation(4), creation(14)],
  );
  expect(h.phases[0].rounds.map((r) => r.path)).toEqual(['epic', 'epic', 'pending']);
  expect(summary(h).finalReview.reReviews.count).toBe(2);
  expect(
    history([...changes, ...code(10, 'changes_requested'), ...code(20, 'approved')], [creation(4)])
      .phases[0].rounds[1].path,
  ).toBe('direct');
});
it('gives a returned batch one path, also when its remediation belongs to one phase', () => {
  const batch = code(1, 'changes_requested', ['P', 'Q']);
  const h = history([...batch, ...code(10, 'approved', ['P', 'Q'])], [creation(4)]);
  expect(h.phases.map((p) => p.rounds[0].path)).toEqual(['epic', 'epic']);
  expect(summary(h).corrections.byPath).toMatchObject({
    epic: { count: 1, phaseIds: ['P', 'Q'] },
    direct: { count: 0 },
  });
});
it('counts a shared decision once and both phases in first-pass', () => {
  const h = history(code(1, 'approved', ['P', 'Q']));
  expect(h.phases.map((p) => p.rounds.length)).toEqual([1, 1]);
  expect(summary(h)).toMatchObject({
    finalReview: {
      decisions: { count: 1, phaseIds: ['P', 'Q'] },
      firstPass: { approved: 2, of: 2 },
    },
  });
});
it('links a mixed batch as a re-review only to the phase that was returned', () => {
  const h = history([...changes, ...code(10, 'approved', ['P', 'Q'])]);
  expect(summary(h).finalReview.reReviews).toEqual({ count: 1, phaseIds: ['P'] });
});
it('retains the open part of a shared request and dates supersession by the first delivery', () => {
  const h = history([...code(1, null, ['P', 'Q']), ...code(10, 'approved')]);
  expect(summary(h).finalReview.open).toEqual({ count: 1, phaseIds: ['Q'] });
  expect(phaseReviews(h, 'P', [], at(0)).timeline).toContainEqual(
    expect.objectContaining({ type: 'review_superseded', occurredAt: at(11), requestId: 'r1' }),
  );
});
const retried = [
  ...code(12, null).slice(0, 2),
  delivery('r12', 12, 'a', 'failed'),
  { ...delivery('r12', 15), attemptId: 'two' },
];
it.each([
  { proof: 'a delivered retry', newer: retried, time: 15, rowIds: ['r12', 'delivery-15'] },
  {
    proof: 'an earlier delivery of a third request',
    newer: [...retried, ...code(13, null)],
    time: 14,
    rowIds: ['r13', 'delivery-14'],
  },
  {
    proof: 'a reply with no delivered row',
    newer: [
      ...code(12, null).slice(0, 2),
      delivery('r12', 13, 'a', 'queued'),
      fact('reply', 16, 'r12', { agentId: 'a', decision: 'approved' }),
    ],
    time: 16,
    rowIds: ['r12', 'reply-16'],
  },
])('dates supersession from $proof', ({ newer, time, rowIds }) => {
  const { timeline } = phaseReviews(history([...code(10, null), ...newer]), 'P', [], at(0));
  expect(
    timeline.find((t) => t.type === 'review_superseded' && t.requestId === 'r10'),
  ).toMatchObject({
    occurredAt: at(time),
    rowIds: ['r10', ...rowIds],
  });
});
it('dates delivery from proof, even with a later queued callback and a failed retry', () => {
  const h = history([
    ...code(1, null),
    delivery('r1', 4, 'a', 'queued'),
    { ...delivery('r1', 6, 'a', 'failed'), attemptId: 'two' },
  ]);
  expect(phaseReviews(h, 'P', [], at(0)).timeline).toContainEqual(
    expect.objectContaining({ type: 'review_delivery', delivery: 'open', occurredAt: at(2) }),
  );
});

it('orders rounds by decision, even for an older request answered later', () => {
  const rows = code(1, 'changes_requested');
  rows[rows.length - 1].recordedAt = at(30);
  expect(history([...rows, ...code(10, 'approved')]).phases[0]).toMatchObject({
    firstPass: true,
    rounds: [{ requestId: 'r10' }, { requestId: 'r1', path: 'pending' }],
  });
});
const afterChanges = 'Done after changes requested, approval not recorded';
const noDecision = 'Completed without a recorded decision';
const move = (time: number, from: string, to: string) =>
  ({ epicId: 'P', occurredAt: at(time), fromStatusLabel: from, toStatusLabel: to }) as WorkEvent;
const done = move(9, 'Review', 'Done');
const archived = move(20, 'Done', 'Archive');
const reopened = move(20, 'Done', 'Review');
it.each([
  { name: 'done after changes', facts: changes, work: [done], label: afterChanges },
  { name: 'archived afterwards', facts: changes, work: [done, archived], label: afterChanges },
  { name: 'reopened after that', facts: changes, work: [done, reopened], label: null },
  {
    name: 'reopened, then changes requested',
    facts: code(30, 'changes_requested'),
    work: [done, reopened],
    label: null,
  },
  {
    name: 'changes requested after done',
    facts: code(30, 'changes_requested'),
    work: [done],
    label: null,
  },
  { name: 'done with no decision', facts: code(1, null), work: [done], label: noDecision },
  { name: 'reopened, no decision', facts: code(1, null), work: [done, reopened], label: null },
  { name: 'done with no review', facts: [], work: [done], label: noDecision },
  { name: 'reopened with no review', facts: [], work: [done, reopened], label: 'Not recorded' },
  { name: 'done before collection', facts: [], work: [done], start: 10, label: 'Not recorded' },
])('labels a phase: $name', ({ facts, work, start = 0, label }) => {
  expect(phaseReviews(history(facts), 'P', work, at(start)).reviews.label).toBe(label);
});

it('counts each finding of a batch once, in the range of the review that listed it first', () => {
  const batch = ['P', 'Q'];
  const h = history([
    ...code(1, 'changes_requested', batch, ['C1', 'D1']),
    ...code(10, 'changes_requested', batch, ['D1', 'D2']),
  ]);
  const both = (count: number) => ({ count, phaseIds: batch });
  expect(summary(h).findings).toMatchObject({
    recorded: both(3),
    byTier: { critical: both(1), defect: both(2) },
    open: both(2),
    fixed: both(1),
    stillOpenAfterReReview: both(1),
    coverage: { withFindings: 2, of: 2, phaseIds: batch },
  });
  expect(summary(h, 10).findings).toMatchObject({
    recorded: both(1),
    fixed: { count: 0, phaseIds: [] },
    stillOpenAfterReReview: { count: 0 },
  });
});
it('counts an open finding once when a new phase joins the re-review', () => {
  const h = history([
    ...code(1, 'changes_requested', ['P'], ['C1', 'D1']),
    ...code(10, 'changes_requested', ['P', 'Q'], ['D1', 'D2']),
  ]);
  const both = (count: number) => ({ count, phaseIds: ['P', 'Q'] });
  expect(summary(h).findings).toMatchObject({
    recorded: both(3),
    byTier: { critical: { count: 1, phaseIds: ['P'] }, defect: both(2) },
    open: both(2),
    fixed: { count: 1 },
    stillOpenAfterReReview: both(1),
  });
});
it('keeps a finding of a batch open until no phase of the batch has it open', () => {
  const batch = code(1, 'changes_requested', ['P', 'Q'], ['D1']);
  const states = (facts: GateEvent[]) => {
    const { open, fixed } = summary(history(facts)).findings;
    return [open.count, fixed.count];
  };
  expect(states([...batch, ...code(10, 'approved', ['P'])])).toEqual([1, 0]);
  expect(states([...batch, ...code(10, 'approved', ['Q'])])).toEqual([1, 0]);
  expect(
    states([...batch, ...code(10, 'approved', ['P']), ...code(20, 'approved', ['Q'])]),
  ).toEqual([0, 1]);
});
it('gives no 0 and lowers the coverage for a decision that lists no finding', () => {
  const silent = [...changes, ...code(10, 'changes_requested')];
  const none = { count: null, phaseIds: [] };
  expect(summary(history(silent)).findings).toMatchObject({
    recorded: none,
    open: none,
    coverage: { withFindings: 0, of: 2, phaseIds: ['P'] },
  });
  expect(summary(history(code(1, 'approved'))).findings.coverage).toMatchObject({
    withFindings: null,
    of: null,
  });
  const h = history([...silent, ...code(20, 'changes_requested', ['P'], ['D1'])]);
  expect(summary(h).findings.coverage).toMatchObject({ withFindings: 1, of: 3 });
  expect(
    phaseReviews(h, 'P', [], at(0)).reviews.rounds.map(
      (r) => r.findings?.map((f) => f.ref) ?? null,
    ),
  ).toEqual([null, null, ['D1']]);
});
