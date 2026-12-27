import type { GateEvent, DeliveryOutcome } from '../storage/models/gate-event';
import { gateStates, gateRecipients, gateDelivery } from './gate-state';

// Pure facts exercise permutations without clocks, SQLite row order or a message pool.
const fact = (
  requestId: string,
  type: GateEvent['fact'],
  fields: Partial<GateEvent> = {},
): GateEvent => ({
  id: requestId,
  requestId,
  projectId: 'p',
  recordedAt: requestId,
  fact: type,
  kind: null,
  ref: null,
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
  ...fields,
});
const delivery = (outcome: DeliveryOutcome, attemptId = 'one', agentId = 'a', requestId = '1') =>
  fact(requestId, 'delivery', { outcome, attemptId, agentId });
const reply = fact('1', 'reply', { agentId: 'a' });
it.each([
  ['pending', 'queued'],
  ['queued', 'delivered'],
  ['delivered', 'failed'],
] as const)('ranks %s below %s in either writer order', (lower, higher) => {
  const rows = [delivery(lower), delivery(higher)];
  for (const order of [rows, [...rows].reverse()])
    expect(gateRecipients(order)[0].attempts.get('one')).toBe(higher);
});
it.each([
  {
    rows: [delivery('failed'), delivery('failed', 'two')],
    recipient: 'failed',
    request: 'undelivered',
  },
  {
    rows: [delivery('failed'), delivery('pending', 'two')],
    recipient: 'not_confirmed',
    request: 'delivery_not_confirmed',
  },
  {
    rows: [delivery('delivered'), delivery('failed', 'two')],
    recipient: 'delivered',
    request: 'open',
  },
  { rows: [reply, delivery('failed')], recipient: 'delivered', request: 'open' },
])('combines attempts and replies as $recipient / $request', ({ rows, recipient, request }) => {
  const recipients = gateRecipients(rows);
  expect(recipients[0].state).toBe(recipient);
  expect(gateDelivery(recipients)).toBe(request);
});
it('keeps a failed recipient separate from a queued recipient in the same attempt', () => {
  const rows = [delivery('failed'), delivery('queued', 'one', 'b')];
  expect(gateDelivery(gateRecipients(rows))).toBe('delivery_not_confirmed');
  expect(gateDelivery(gateRecipients([...rows, delivery('delivered', 'one', 'b')]))).toBe('open');
});
const review = (id: string, roots: string[], outcome: DeliveryOutcome = 'delivered') => [
  fact(id, 'request', { kind: 'code_review' }),
  ...roots.map((phaseRootId) => fact(id, 'request_epic', { phaseRootId })),
  delivery(outcome, 'one', 'a', id),
];
it('supersedes only shared phases with a newer delivered request', () => {
  const states = gateStates([
    ...review('3', ['P2'], 'queued'),
    ...review('2', ['P1']),
    ...review('1', ['P1', 'P2']),
  ]);
  expect(Object.fromEntries(states[0].phases)).toEqual({ P1: 'superseded', P2: 'open' });
  expect(states[1].phases.get('P1')).toBe('open');
  expect(states[2].phases.get('P2')).toBe('delivery_not_confirmed');
});
it('keeps a late decision with its original request', () => {
  const [older, newer] = gateStates([
    ...review('1', ['P']),
    ...review('2', ['P']),
    { ...reply, decision: 'approved', recordedAt: '3' },
  ]);
  expect(older.phases.get('P')).toBe('decided');
  expect(newer.phases.get('P')).toBe('open');
});
it.each(['plan_validation', 'peer_review'] as const)('covers no phase with a %s', (kind) => {
  const rows = [...review('1', ['P']), ...review('2', ['P'])];
  const [older, other] = gateStates(rows.map((r) => (r.id === '2' && r.kind ? { ...r, kind } : r)));
  expect(other.phases.size).toBe(0);
  expect(older.phases.get('P')).toBe('open');
});
