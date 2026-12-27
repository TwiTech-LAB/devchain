import { deriveTaskAttempts } from './attempts';
import type { LiveTask, TaskHistory } from './attempts';
import { reopeningStatuses, statusMeaning } from './workflow';
import type { WorkEvent, StatusMeaning } from './workflow';

export interface Remediation {
  epicId: string;
  number: number;
  deleted: boolean;
  taskCount: number;
  taskIds: string[];
  rowIds: string[];
}
export function orderRemediationParents(
  rows: readonly WorkEvent[],
  rootId: string,
  _now: number,
): Remediation[] {
  const parents = rows
    .filter(
      (r) =>
        r.fact === 'epic_created' && r.epicId === r.rootEpicId && r.remediatesEpicId === rootId,
    )
    .sort(
      (a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || a.id.localeCompare(b.id),
    );
  const deleted = new Map<string, string>();
  const children = new Map<string, Map<string, string>>();
  for (const row of rows) {
    if (row.fact === 'epic_deleted') deleted.set(row.epicId, row.id);
    if (row.epicId === row.rootEpicId) continue;
    const tasks = children.get(row.rootEpicId) ?? new Map<string, string>();
    if (!tasks.has(row.epicId)) tasks.set(row.epicId, row.id);
    children.set(row.rootEpicId, tasks);
  }
  return parents.map(({ epicId, id }, index) => {
    const tasks = children.get(epicId);
    const deletion = deleted.get(epicId);
    return {
      epicId,
      number: index + 1,
      deleted: !!deletion,
      taskCount: tasks?.size ?? 0,
      taskIds: Array.from(tasks?.keys() ?? []),
      rowIds: [id, ...(tasks?.values() ?? []), ...(deletion ? [deletion] : [])],
    };
  });
}

export interface PhaseSummary {
  rootId: string;
  /** Null, like `elapsedMs`, when no row records the creation of this epic as a root. */
  createdAt: string | null;
  deleted: boolean;
  statusLabel: string | null;
  statusMeaning: StatusMeaning | 'removed';
  state: 'done' | 'open' | 'removed';
  elapsedMs: number | null;
  tasks: (TaskHistory & { taskId: string })[];
  taskCount: number;
  remediations: Remediation[];
  remediationCount: number;
  followUpCount: number;
  reopenedTaskIds: string[];
  returnedTaskIds: string[];
  reopenedCount: number;
  returnedCount: number;
}
export interface RootSummary extends PhaseSummary {
  createdAt: string;
  elapsedMs: number;
}

/** The last move to done that no later row of the epic reopened. */
export function standingCompletion(
  rows: readonly WorkEvent[],
  epicId: string,
): WorkEvent | undefined {
  let completion: WorkEvent | undefined;
  for (const row of rows) {
    if (row.epicId !== epicId) continue;
    const status = statusMeaning(row.toStatusLabel);
    if (status === 'done' && statusMeaning(row.fromStatusLabel) !== 'done') completion = row;
    else if (reopeningStatuses.has(status)) completion = undefined;
  }
  return completion;
}

export function summarizeRoot(
  root: Pick<WorkEvent, 'epicId' | 'occurredAt'>,
  rows: readonly WorkEvent[],
  now: number,
  liveTasks?: ReadonlyMap<string, LiveTask>,
): RootSummary;
export function summarizeRoot(
  root: Pick<WorkEvent, 'epicId'> & { occurredAt?: string },
  rows: readonly WorkEvent[],
  now: number,
  liveTasks?: ReadonlyMap<string, LiveTask>,
): PhaseSummary;
export function summarizeRoot(
  root: Pick<WorkEvent, 'epicId'> & { occurredAt?: string },
  rows: readonly WorkEvent[],
  now: number,
  liveTasks?: ReadonlyMap<string, LiveTask>,
): PhaseSummary {
  const { epicId: rootId, occurredAt: createdAt = null } = root;
  const remediations = orderRemediationParents(rows, rootId, now);
  const parents = new Set([rootId, ...remediations.map((r) => r.epicId)]);
  const histories = new Map<string, WorkEvent[]>();
  let last: WorkEvent | undefined;
  for (const row of rows) {
    if (row.epicId === rootId) {
      last = row;
    } else if (parents.has(row.rootEpicId) && !parents.has(row.epicId)) {
      const history = histories.get(row.epicId) ?? [];
      history.push(row);
      histories.set(row.epicId, history);
    }
  }
  const tasks = Array.from(histories, ([taskId, history]) => ({
    taskId,
    ...deriveTaskAttempts(history, now, liveTasks?.get(taskId)),
  }));
  const reopenedTaskIds = tasks.filter((t) => t.reopenings.length).map((t) => t.taskId);
  const returnedTaskIds = tasks.filter((t) => t.returnedBeforeAcceptance).map((t) => t.taskId);
  const deleted = last?.fact === 'epic_deleted';
  const statusLabel = last?.toStatusLabel ?? null;
  const completion = standingCompletion(rows, rootId);
  const end = completion ?? (deleted ? last : undefined);
  return {
    rootId,
    createdAt,
    deleted,
    statusLabel,
    statusMeaning: deleted ? 'removed' : statusMeaning(statusLabel),
    state: completion ? 'done' : deleted ? 'removed' : 'open',
    elapsedMs:
      createdAt === null ? null : (end ? Date.parse(end.occurredAt) : now) - Date.parse(createdAt),
    tasks,
    taskCount: tasks.length,
    remediations,
    remediationCount: remediations.length,
    followUpCount: Math.max(0, remediations.length - 1),
    reopenedTaskIds,
    returnedTaskIds,
    reopenedCount: reopenedTaskIds.length,
    returnedCount: returnedTaskIds.length,
  };
}

type TimelineItem = { occurredAt: string; epicId: string; rowIds: string[] } & (
  | {
      type:
        | 'created'
        | 'task_returned'
        | 'task_reopened'
        | 'all_tasks_completed'
        | 'entered_review'
        | 'completed'
        | 'removed';
    }
  | ({ type: 'remediation' } & Remediation)
);

export function buildTimeline(
  rows: readonly WorkEvent[],
  root: PhaseSummary,
  _now: number,
): TimelineItem[] {
  const evidence = new Map<string, string>();
  for (const task of root.tasks) {
    for (const attempt of task.attempts) {
      if (attempt.outcome === 'returned' && attempt.decisionRowId)
        evidence.set(attempt.decisionRowId, attempt.submitRowId);
    }
    for (const r of task.reopenings) evidence.set(r.rowId, r.acceptedRowId);
  }
  const items: TimelineItem[] = [];
  const parents = new Map(root.remediations.map((r) => [r.epicId, r]));
  const taskIds = new Set(root.tasks.map((t) => t.taskId));
  // Remediation tasks must not delay the original phase's completion milestone.
  const totals = new Map<string, Set<string>>();
  const completions = new Map<string, Map<string, string>>();
  for (const { rootEpicId, epicId } of rows) {
    if (!taskIds.has(epicId)) continue;
    const ids = totals.get(rootEpicId) ?? new Set<string>();
    ids.add(epicId);
    totals.set(rootEpicId, ids);
  }
  for (const row of rows) {
    const { epicId, occurredAt, id } = row;
    const base = { epicId, occurredAt, rowIds: [id] };
    const before = statusMeaning(row.fromStatusLabel);
    const after = statusMeaning(row.toStatusLabel);
    if (epicId === root.rootId) {
      if (row.fact === 'epic_created') items.push({ ...base, type: 'created' });
      if (row.fact === 'epic_deleted') items.push({ ...base, type: 'removed' });
      if (before !== after && after === 'review') items.push({ ...base, type: 'entered_review' });
      if (before !== after && after === 'done') items.push({ ...base, type: 'completed' });
      continue;
    }
    const parent = parents.get(epicId);
    if (parent && row.fact === 'epic_created')
      items.push({ type: 'remediation', occurredAt, ...parent });
    if (!taskIds.has(epicId)) continue;
    const proof = evidence.get(id);
    if (proof)
      items.push({
        ...base,
        type: before === 'done' ? 'task_reopened' : 'task_returned',
        rowIds: [proof, id],
      });
    const completed = completions.get(row.rootEpicId) ?? new Map<string, string>();
    completions.set(row.rootEpicId, completed);
    if (after === 'done' && before !== 'done') {
      completed.set(epicId, id);
      if (completed.size === totals.get(row.rootEpicId)?.size)
        items.push({
          type: 'all_tasks_completed',
          epicId: row.rootEpicId,
          occurredAt,
          rowIds: [...completed.values()],
        });
    } else if (reopeningStatuses.has(after)) completed.delete(epicId);
  }
  return items;
}
