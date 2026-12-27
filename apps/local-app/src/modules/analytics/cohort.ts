import type { RootSummary } from './root';
import type { TaskAttempt } from './attempts';

function count(ids: string[]) {
  return { count: ids.length, ids };
}
function measure(
  roots: readonly RootSummary[],
  unit: 'roots' | 'remediation_epics' | 'tasks',
  select: (root: RootSummary) => string[],
  denominatorIds?: string[],
) {
  const rootIds: string[] = [];
  const ids = roots.flatMap((root) => {
    const matches = select(root);
    if (matches.length) rootIds.push(root.rootId);
    return matches;
  });
  return {
    unit,
    numerator: ids.length,
    ids,
    rootIds,
    contributingRoots: rootIds.length,
    ...(denominatorIds ? { denominator: denominatorIds.length, denominatorIds } : {}),
  };
}

function taskMeasures(roots: readonly RootSummary[]) {
  const tasks = roots.flatMap((r) => r.tasks);
  const attempts = tasks.flatMap((t) => t.attempts);
  const excluded = (outcome: TaskAttempt['outcome']) =>
    count(attempts.filter((a) => a.outcome === outcome).map((a) => a.submitRowId));
  const decided = tasks
    .filter((t) => ['accepted', 'returned'].includes(t.attempts[0]?.outcome))
    .map((t) => t.taskId);
  return {
    available: true as const,
    ...measure(
      roots,
      'tasks',
      (r) => r.reopenedTaskIds,
      tasks.filter((t) => t.reachedDone).map((t) => t.taskId),
    ),
    returnedTasks: measure(roots, 'tasks', (r) => r.returnedTaskIds),
    firstPassAccepted: measure(
      roots,
      'tasks',
      (r) => r.tasks.filter((t) => t.firstPassAccepted).map((t) => t.taskId),
      decided,
    ),
    open: excluded('open'),
    transferred: excluded('transferred'),
    ended: excluded('ended'),
  };
}

export function summarizeCohort(roots: readonly RootSummary[], available: boolean, _now: number) {
  const byState = (state: RootSummary['state']) =>
    count(roots.filter((r) => r.state === state).map((r) => r.rootId));
  const workStarted = {
    ...measure(roots, 'roots', (r) => [r.rootId]),
    done: byState('done'),
    open: byState('open'),
    removed: byState('removed'),
  };
  return {
    workStarted,
    withRemediation: measure(
      roots,
      'roots',
      (r) => (r.remediationCount ? [r.rootId] : []),
      workStarted.ids,
    ),
    followUps: measure(roots, 'remediation_epics', (r) =>
      r.remediations.slice(1).map((p) => p.epicId),
    ),
    reopenedTasks: available ? taskMeasures(roots) : { available: false as const },
  };
}

/** The UTC day of `at`, or the Monday of its week. */
export function bucketStart(at: string, weekly: boolean): string {
  const date = new Date(at);
  date.setUTCHours(0, 0, 0, 0);
  if (weekly) date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString();
}

export function bucketCohort(
  roots: readonly RootSummary[],
  from: number,
  to: number | undefined,
  now: number,
) {
  const weekly = (to ?? now) - from > 31 * 86400000;
  const buckets = new Map<string, { none: string[]; one: string[]; twoOrMore: string[] }>();
  for (const root of roots) {
    const start = bucketStart(root.createdAt, weekly);
    const group = buckets.get(start) ?? { none: [], one: [], twoOrMore: [] };
    group[
      root.remediationCount === 0 ? 'none' : root.remediationCount === 1 ? 'one' : 'twoOrMore'
    ].push(root.rootId);
    buckets.set(start, group);
  }
  return {
    unit: weekly ? ('week' as const) : ('day' as const),
    buckets: [...buckets.keys()].sort().map((start) => {
      const group = buckets.get(start)!;
      return {
        start,
        none: count(group.none),
        one: count(group.one),
        twoOrMore: count(group.twoOrMore),
      };
    }),
  };
}
