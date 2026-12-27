import type Database from 'better-sqlite3';
import type {
  ProjectChangeInput,
  ProjectChangePair,
} from '../../project-changes/project-change-entry';
import type { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import type { TransactionRunner } from './transaction-runner';

const isStep = ({ before, after }: ProjectChangePair): boolean => before !== after;

/**
 * The entry of one epic update, or null when nothing changed. An entry without `edits` changed
 * only its pairs: readers count such status moves in bulk and do not show them one by one.
 */
export function toEpicUpdate(
  epic: Pick<ProjectChangeInput, 'ref' | 'trackId'>,
  changes: NonNullable<ProjectChangeInput['changes']>,
  edited: boolean,
): ProjectChangeInput | null {
  const moved = Object.values(changes).some(isStep);
  if (!moved && !edited) return null;
  return {
    kind: 'epic',
    code: moved ? 'updated' : 'edited',
    ...epic,
    changes,
    ...(edited && { counters: { edits: 1 } }),
  };
}

/**
 * Appends the change when the current transaction commits, so journal order is commit order.
 * A transaction that the runner does not own has no commit effects. The project then starts a
 * new generation, because its readers would otherwise miss the change.
 */
export function recordProjectChange(
  runner: TransactionRunner,
  journal: ProjectChangeJournal,
  projectId: string,
  change: ProjectChangeInput,
  client: Database.Database,
): void {
  // Checked now: the mute has ended when the commit effect runs.
  if (journal.isMuted(projectId)) return;
  if (!runner.hasActiveOwnership()) {
    journal.replaceGeneration(projectId, 'continuity_lost');
    return;
  }
  // Now, not after the commit: this transaction can still delete the status row.
  const own = withoutForeignStatus(projectId, change, client);
  runner.afterCommit(() => {
    journal.append(projectId, own);
    return undefined;
  });
}

/** An epic can hold a status of another project, whose IDs a reader of this project may not see. */
function withoutForeignStatus(
  projectId: string,
  change: ProjectChangeInput,
  client: Database.Database,
): ProjectChangeInput {
  const { status, ...others } = change.changes ?? {};
  if (change.kind !== 'epic' || !status || !isStep(status)) return change;
  // A deleted status has no row. Its ID stays, because it is history of this project.
  const isForeign = client.prepare('SELECT 1 FROM statuses WHERE id = ? AND project_id <> ?');
  const own = (id: string | null) => (id === null || isForeign.get(id, projectId) ? null : id);
  const visible = { before: own(status.before), after: own(status.after) };
  if (isStep(visible)) return { ...change, changes: { ...others, status: visible } };
  // The epic did change, so its reader still gets an edit.
  const code =
    change.code === 'updated' && !Object.values(others).some(isStep) ? 'edited' : change.code;
  return { ...change, code, changes: others, counters: { ...change.counters, edits: 1 } };
}
