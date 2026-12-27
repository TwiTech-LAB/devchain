import type { WorkflowEvidence } from '../storage/models/work-event';

export type { WorkEvent } from '../storage/models/work-event';

const statuses = new Map<string, StatusMeaning>([
  ['in progress', 'active'],
  ['review', 'review'],
  ['done', 'done'],
  ['blocked', 'blocked'],
  ['new', 'todo'],
  ['backlog', 'parked'],
  ['draft', 'parked'],
] as const);
const roles = new Map<string, 'worker' | 'manager' | 'reviewer'>([
  ['coder', 'worker'],
  ['epic manager', 'manager'],
  ['code reviewer', 'reviewer'],
] as const);
export type StatusMeaning =
  | 'active'
  | 'review'
  | 'done'
  | 'blocked'
  | 'todo'
  | 'parked'
  | 'archived'
  | 'unknown';
export const reopeningStatuses = new Set<StatusMeaning>(['active', 'review', 'todo', 'blocked']);

export function statusMeaning(label: string | null): StatusMeaning {
  const key = label?.trim().toLowerCase() ?? '';
  return key.includes('archiv') ? 'archived' : (statuses.get(key) ?? 'unknown');
}
export function roleMeaning(slug: string | null): 'worker' | 'manager' | 'reviewer' | 'other' {
  return roles.get(slug ?? '') ?? 'other';
}

export function taskMeasuresAvailable(projectRows: readonly WorkflowEvidence[]): boolean {
  const states = new Set<StatusMeaning>();
  const families = new Set<string>();
  for (const row of projectRows) {
    states.add(statusMeaning(row.fromStatusLabel));
    states.add(statusMeaning(row.toStatusLabel));
    for (const role of [row.actorRole, row.fromAgentRole, row.toAgentRole])
      families.add(roleMeaning(role));
    if (
      states.has('review') &&
      states.has('done') &&
      families.has('worker') &&
      families.has('manager')
    )
      return true;
  }
  return false;
}
