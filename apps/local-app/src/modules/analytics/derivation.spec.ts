import { deriveTaskAttempts } from './attempts';
import { bucketCohort, summarizeCohort } from './cohort';
import { buildTimeline, orderRemediationParents, summarizeRoot } from './root';
import { roleMeaning, statusMeaning, taskMeasuresAvailable } from './workflow';
import type { WorkEvent } from './workflow';

// Ordered snapshots contain every input to these rules, including simultaneous changes.
const day = 86400000;
const now = 40 * day;
function event(id: string, time: number, changes: Partial<WorkEvent> = {}): WorkEvent {
  const occurredAt = new Date(time).toISOString();
  return {
    id,
    occurredAt,
    recordedAt: occurredAt,
    projectId: 'p',
    sourceEventId: id,
    fact: 'epic_updated',
    epicId: 'task',
    parentEpicId: 'root',
    rootEpicId: 'root',
    rootKind: 'phase',
    remediatesEpicId: null,
    remediatesTaskId: null,
    trackId: null,
    actorType: 'agent',
    actorAgentId: 'w',
    actorRole: 'coder',
    actorSessionId: null,
    actorRunId: null,
    actorName: 'Ada',
    actorProvider: null,
    actorModel: 'model',
    fromStatusLabel: 'In Progress',
    toStatusLabel: 'Review',
    fromAgentId: 'w',
    toAgentId: 'm',
    fromAgentRole: 'coder',
    toAgentRole: 'epic manager',
    fromAgentName: null,
    toAgentName: null,
    fromAgentProvider: null,
    toAgentProvider: null,
    fromAgentModel: null,
    toAgentModel: null,
    detailJson: null,
    ...changes,
    fromStatusId: changes.fromStatusLabel === undefined ? 'In Progress' : changes.fromStatusLabel,
    toStatusId: changes.toStatusLabel === undefined ? 'Review' : changes.toStatusLabel,
  };
}
const submit = event('s', 1);
const manager = {
  actorAgentId: 'm',
  actorRole: 'epic manager',
  fromAgentId: 'm',
  fromAgentRole: 'epic manager',
  fromStatusLabel: 'Review',
};
const back = event('b', 2, { ...manager, toAgentId: 'w', toAgentRole: 'coder' });
const done = event('d', day + 2, { ...manager, toStatusLabel: 'Done' });
const reopen = event('r', day + 3, {
  ...manager,
  fromStatusLabel: 'Done',
  toStatusLabel: 'In Progress',
  toAgentId: 'w',
  toAgentRole: 'coder',
});
const created = event('c', 0, {
  epicId: 'root',
  parentEpicId: null,
  fact: 'epic_created',
  fromStatusLabel: null,
  fromAgentId: null,
  toStatusLabel: 'New',
});
const removed = event('x', day + 5, {
  fact: 'epic_deleted',
  fromStatusLabel: 'Review',
  toStatusLabel: null,
  toAgentId: null,
});

it.each([
  [' In Progress ', 'active'],
  ['REVIEW', 'review'],
  ['Done', 'done'],
  ['Blocked', 'blocked'],
  ['New', 'todo'],
  ['Auto Archived', 'archived'],
  ['Draft', 'parked'],
  ['Backlog', 'parked'],
  ['Completed', 'unknown'],
])('maps %s to %s', (label, meaning) => expect(statusMeaning(label)).toBe(meaning));
it.each([
  ['coder', 'worker'],
  ['epic manager', 'manager'],
  ['code reviewer', 'reviewer'],
  ['lead', 'other'],
])('maps family %s to %s', (slug, meaning) => expect(roleMeaning(slug)).toBe(meaning));

describe('deriveTaskAttempts', () => {
  it.each([
    ['done', [done], 'Review', 'accepted'],
    ['escalation', [{ ...back, toAgentId: 'w2' }], 'Review', 'transferred'],
    ['deletion', [removed], undefined, 'ended'],
    ['exit', [event('exit', 3, { ...manager, toStatusLabel: 'Blocked' })], 'Blocked', 'ended'],
    ['still in review', [], 'Review', 'open'],
    ['live exit', [], 'New', 'ended'],
    [
      'return with status change',
      [event('back', 3, { ...manager, toStatusLabel: 'In Progress', toAgentId: 'w' })],
      'In Progress',
      'returned',
    ],
    ['unrelated actor', [{ ...back, actorAgentId: 'other' }], 'Review', 'open'],
  ] as const)('handles %s', (_, rows, statusLabel, outcome) => {
    const task = deriveTaskAttempts(
      [submit, ...rows],
      now,
      statusLabel ? { statusLabel } : undefined,
    );
    expect(task.attempts).toMatchObject([
      { number: 1, outcome, submitRowId: 's', submitterName: 'Ada', configuredModel: 'model' },
    ]);
    expect(task.firstPassAccepted).toBe(outcome === 'accepted');
  });
  it.each([
    ['m', 'manager'],
    ['reviewer', 'other'],
    [null, 'unknown'],
  ])('records acceptance by %s', (actorAgentId, decider) => {
    expect(deriveTaskAttempts([submit, { ...done, actorAgentId }], now).attempts[0]).toMatchObject({
      decider,
      waitMs: day + 1,
      decisionRowId: 'd',
    });
  });
  it.each([
    { actorAgentId: null },
    { fromAgentId: 'other' },
    { fromAgentId: 'm', actorAgentId: 'm', fromStatusLabel: 'Review' },
    { toStatusLabel: 'Blocked' },
    { actorRole: 'unknown' },
    { toAgentRole: 'unknown' },
  ])('ignores invalid submission %j', (change) => {
    expect(deriveTaskAttempts([event('ignore', 1, change)], now).attempts).toEqual([]);
  });
  it.each(['In Progress', 'Review', 'New', 'Blocked', 'Archive', 'Backlog', 'Custom'])(
    'preserves acceptance on Done to %s',
    (toStatusLabel) => {
      const task = deriveTaskAttempts(
        [submit, done, event('r', day + 3, { ...manager, fromStatusLabel: 'Done', toStatusLabel })],
        now,
      );
      expect(task.reopenings.map((r) => r.rowId)).toEqual(
        ['Archive', 'Backlog', 'Custom'].includes(toStatusLabel) ? [] : ['r'],
      );
      expect(task.firstPassAccepted).toBe(true);
    },
  );
  it('numbers a review-only resubmission across days', () => {
    const task = deriveTaskAttempts(
      [submit, back, event('s2', day + 1, { fromStatusLabel: 'Review' }), done],
      now,
    );
    expect(task.attempts).toMatchObject([
      { number: 1, outcome: 'returned' },
      { number: 2, outcome: 'accepted', submittedAt: new Date(day + 1).toISOString() },
    ]);
    expect(task.firstPassAccepted).toBe(false);
  });
});

function rootRow(row: WorkEvent, rootId = 'root'): WorkEvent {
  return { ...row, epicId: rootId, rootEpicId: rootId, parentEpicId: null };
}
function remediation(n: number, rootId = 'root'): WorkEvent {
  const id = rootId + '-fix' + n;
  return { ...rootRow(created, id), id, rootKind: 'remediation', remediatesEpicId: rootId };
}
it('orders parents by creation time then ID including deleted parents', () => {
  const rows = Array.from({ length: 7 }, (_, i) => remediation(7 - i));
  rows[0].occurredAt = new Date(-1).toISOString();
  const parents = orderRemediationParents(
    [...rows, remediation(1, 'other'), rootRow(removed, 'root-fix7')],
    'root',
    now,
  );
  expect(parents.map((p) => p.epicId)).toEqual([7, 1, 2, 3, 4, 5, 6].map((n) => 'root-fix' + n));
  expect(parents[0]).toMatchObject({ number: 1, deleted: true });
  expect(parents.filter((p) => p.number > 1)).toHaveLength(6);
});
it.each([
  ['open', [reopen], now, 'open'],
  ['removed', [removed], day + 5, 'removed'],
  ['last done', [done, reopen, event('last', day + 4, { toStatusLabel: 'Done' })], day + 4, 'done'],
  ['cleanup after done', [done, removed], day + 2, 'done'],
] as const)('uses the right end of elapsed time for %s', (_, events, elapsedMs, state) => {
  expect(
    summarizeRoot(created, [created, ...events.map((row) => rootRow(row))], now),
  ).toMatchObject({ elapsedMs, state });
});
function histories(clean: number, returned: number, reopened: number): WorkEvent[] {
  const resubmit = event('s2', day + 1, { fromStatusLabel: 'Review' });
  return Array.from({ length: clean + returned + reopened }, (_, i) => {
    const rows =
      i < clean
        ? [submit, done]
        : i < clean + returned
          ? [submit, back, resubmit, done]
          : [
              submit,
              done,
              reopen,
              event('s3', day + 4),
              event('d2', day + 5, { ...manager, toStatusLabel: 'Done' }),
            ];
    return rows.map((r) => ({ ...r, epicId: 't' + i, id: r.id + '-' + i }));
  })
    .flat()
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
}
it('counts decided first attempts across returns and reopenings', () => {
  const rows = [created, ...histories(51, 2, 3)];
  const root = summarizeRoot(created, rows, now);
  const attempts = root.tasks.flatMap((t) => t.attempts);
  expect(attempts).toHaveLength(61);
  expect(attempts.filter((a) => a.number === 1)).toHaveLength(56);
  expect(summarizeCohort([root], taskMeasuresAvailable(rows), now).reopenedTasks).toMatchObject({
    available: true,
    numerator: 3,
    denominator: 56,
    returnedTasks: { numerator: 2 },
    firstPassAccepted: { numerator: 54, denominator: 56 },
  });
});
it('keeps undecided attempts out of first-pass decisions', () => {
  const rows = [
    submit,
    { ...submit, id: 'sb', epicId: 'b' },
    { ...submit, id: 'sc', epicId: 'c' },
    { ...back, epicId: 'b', toAgentId: 'other' },
    { ...removed, epicId: 'c' },
  ];
  const root = summarizeRoot(created, [created, ...rows], now);
  expect(summarizeCohort([root], true, now).reopenedTasks).toMatchObject({
    firstPassAccepted: { denominator: 0 },
    open: { ids: ['s'] },
    transferred: { count: 1, ids: ['sb'] },
    ended: { count: 1, ids: ['sc'] },
  });
});
it.each(
  [
    [],
    [event('u', 1, { fromStatusLabel: 'Custom', toStatusLabel: 'Custom' })],
    [
      { ...submit, actorRole: null, fromAgentRole: null },
      { ...done, actorRole: null, fromAgentRole: null },
    ],
  ].map((rows) => ({ rows })),
)('reports missing workflow evidence without hiding remediations %#', ({ rows }) => {
  const root = summarizeRoot(created, [created, remediation(1)], now);
  expect(summarizeCohort([root], taskMeasuresAvailable(rows), now)).toMatchObject({
    withRemediation: { numerator: 1 },
    reopenedTasks: { available: false },
  });
});
it.each([
  [31, 'day'],
  [32, 'week'],
] as const)('reconciles measures and UTC buckets over %i days', (days, unit) => {
  const roots = [3, 2, 2, 2, 1, 0].map((count, i) => {
    const id = 'r' + i;
    const start = rootRow({ ...created, occurredAt: new Date(i * day).toISOString() }, id);
    return summarizeRoot(
      start,
      [
        start,
        ...Array.from({ length: count }, (_, j) => remediation(j, id)),
        ...(i
          ? []
          : histories(0, 0, 2).map((row) => ({ ...row, rootEpicId: id, parentEpicId: id }))),
      ],
      now,
    );
  });
  expect(summarizeCohort(roots, true, now)).toMatchObject({
    workStarted: { unit: 'roots', numerator: 6, contributingRoots: 6, open: { count: 6 } },
    withRemediation: { unit: 'roots', numerator: 5, denominator: 6, contributingRoots: 5 },
    followUps: { unit: 'remediation_epics', numerator: 5, contributingRoots: 4 },
    reopenedTasks: { unit: 'tasks', numerator: 2, contributingRoots: 1, rootIds: ['r0'] },
  });
  const chart = bucketCohort(roots, 0, days * day, now);
  expect(chart.unit).toBe(unit);
  expect(chart.buckets.map((b) => b.start)).toEqual(
    unit === 'day'
      ? roots.map((r) => r.createdAt)
      : ['1969-12-29T00:00:00.000Z', '1970-01-05T00:00:00.000Z'],
  );
  expect(chart.buckets.flatMap((b) => b.none.ids)).toEqual(['r5']);
  expect(chart.buckets.flatMap((b) => b.one.ids)).toEqual(['r4']);
  expect(chart.buckets.flatMap((b) => b.twoOrMore.ids)).toEqual(['r0', 'r1', 'r2', 'r3']);
});
it('links timeline events to the rows proving the handoff, completion and remediation', () => {
  const rows = [
    created,
    remediation(1),
    submit,
    back,
    event('s2', 3, { fromStatusLabel: 'Review' }),
    done,
    reopen,
    rootRow(event('review', day + 4)),
    rootRow(event('end', day + 5, { ...manager, toStatusLabel: 'Done' })),
    rootRow(removed),
  ];
  const timeline = buildTimeline(rows, summarizeRoot(created, rows, now), now);
  expect(timeline.map((item) => [item.type, item.rowIds])).toEqual([
    ['created', ['c']],
    ['remediation', ['root-fix1']],
    ['task_returned', ['s', 'b']],
    ['all_tasks_completed', ['d']],
    ['task_reopened', ['d', 'r']],
    ['entered_review', ['review']],
    ['completed', ['end']],
    ['removed', ['x']],
  ]);
});

it('preserves completion of the original tasks when a later remediation has its own tasks', () => {
  const fix = remediation(1);
  const fixTask = {
    ...done,
    epicId: 'fix-task',
    rootEpicId: fix.epicId,
    parentEpicId: fix.epicId,
    id: 'fix-done',
    occurredAt: new Date(day + 4).toISOString(),
  };
  const rows = [
    created,
    submit,
    done,
    { ...fix, occurredAt: new Date(day + 3).toISOString() },
    fixTask,
    rootRow(removed, fix.epicId),
  ];
  const root = summarizeRoot(created, rows, now);
  expect(buildTimeline(rows, root, now).slice(1)).toMatchObject([
    { type: 'all_tasks_completed', epicId: 'root', rowIds: ['d'] },
    {
      type: 'remediation',
      number: 1,
      epicId: fix.epicId,
      taskCount: 1,
      deleted: true,
      rowIds: [fix.id, 'fix-done', 'x'],
    },
    { type: 'all_tasks_completed', epicId: fix.epicId, rowIds: ['fix-done'] },
  ]);
});
