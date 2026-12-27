import { roleMeaning, reopeningStatuses, statusMeaning } from './workflow';
import type { WorkEvent } from './workflow';

export interface LiveTask {
  statusLabel: string | null;
}
export interface TaskAttempt {
  number: number;
  submitRowId: string;
  submittedAt: string;
  submitterId: string;
  submitterName: string | null;
  submitterRole: string | null;
  configuredModel: string | null;
  managerId: string;
  outcome: 'accepted' | 'returned' | 'transferred' | 'ended' | 'open';
  decisionRowId: string | null;
  decidedAt: string | null;
  decider: 'manager' | 'other' | 'unknown' | null;
  waitMs: number | null;
}
export interface TaskHistory {
  attempts: TaskAttempt[];
  firstPassAccepted: boolean;
  reachedDone: boolean;
  returnedBeforeAcceptance: boolean;
  reopenings: { rowId: string; acceptedRowId: string }[];
}

function outcomeFor(row: WorkEvent, attempt: TaskAttempt): TaskAttempt['outcome'] {
  if (row.fact === 'epic_deleted') return 'ended';
  const after = statusMeaning(row.toStatusLabel);
  if (after === 'done' && statusMeaning(row.fromStatusLabel) !== 'done') return 'accepted';
  if (
    row.actorAgentId === attempt.managerId &&
    row.toAgentId &&
    row.fromAgentId !== row.toAgentId &&
    row.toAgentId !== attempt.managerId
  ) {
    return row.toAgentId === attempt.submitterId ? 'returned' : 'transferred';
  }
  return after === 'review' ? 'open' : 'ended';
}

export function deriveTaskAttempts(
  rows: readonly WorkEvent[],
  now: number,
  liveTask?: LiveTask,
): TaskHistory {
  const attempts: TaskAttempt[] = [];
  const reopenings: TaskHistory['reopenings'] = [];
  let open: TaskAttempt | undefined;
  let acceptedRowId: string | undefined;
  let returnedBeforeAcceptance = false;
  let reachedDone = false;
  for (const row of rows) {
    const before = statusMeaning(row.fromStatusLabel);
    const after = statusMeaning(row.toStatusLabel);
    if (before === 'done' || after === 'done') reachedDone = true;
    if (acceptedRowId && before === 'done' && reopeningStatuses.has(after)) {
      reopenings.push({ rowId: row.id, acceptedRowId });
    }
    if (open) {
      const outcome = outcomeFor(row, open);
      if (outcome === 'open') continue;
      open.outcome = outcome;
      open.decisionRowId = row.id;
      open.decidedAt = row.occurredAt;
      open.waitMs = Date.parse(row.occurredAt) - Date.parse(open.submittedAt);
      if (outcome !== 'ended')
        open.decider = !row.actorAgentId
          ? 'unknown'
          : row.actorAgentId === open.managerId
            ? 'manager'
            : 'other';
      if (outcome === 'accepted') acceptedRowId = row.id;
      if (outcome === 'returned' && !acceptedRowId) returnedBeforeAcceptance = true;
      open = undefined;
    }
    if (
      row.actorAgentId &&
      row.actorAgentId === row.fromAgentId &&
      roleMeaning(row.actorRole) === 'worker' &&
      after === 'review' &&
      row.toAgentId &&
      roleMeaning(row.toAgentRole) === 'manager' &&
      (row.fromStatusId !== row.toStatusId || row.fromAgentId !== row.toAgentId)
    ) {
      open = {
        number: attempts.length + 1,
        submitRowId: row.id,
        submittedAt: row.occurredAt,
        submitterId: row.actorAgentId,
        submitterName: row.actorName,
        submitterRole: row.actorRole,
        configuredModel: row.actorModel,
        managerId: row.toAgentId,
        outcome: 'open',
        decisionRowId: null,
        decidedAt: null,
        decider: null,
        waitMs: now - Date.parse(row.occurredAt),
      };
      attempts.push(open);
    }
  }
  if (open && liveTask && statusMeaning(liveTask.statusLabel) !== 'review') {
    open.outcome = 'ended';
    open.waitMs = null;
  }
  return {
    attempts,
    reopenings,
    reachedDone,
    returnedBeforeAcceptance,
    firstPassAccepted: attempts[0]?.outcome === 'accepted',
  };
}
