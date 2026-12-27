import type Database from 'better-sqlite3';
import { z } from 'zod';
import { ConflictError, NotFoundError } from '../../../../common/errors/error-types';
import { TransactionRunner } from '../../../storage/db/transaction-runner';
import { readSettingValue, writeSettingValue } from '../project-settings-slices';

// Home owns this row across project moves and older versions' operatorMcp saves.
const key = 'operatorMcp.routineAnswersOff';
const projectId = z.string().regex(/^\S+$/);
const disabledIds = z.array(projectId);
export const RoutineAnswersChangeSchema = z.union([
  z.object({ projectId, enabled: z.boolean() }).strict(),
  z.object({ repair: z.literal(true) }).strict(),
]);
export type RoutineAnswersChange = z.infer<typeof RoutineAnswersChangeSchema>;

function readDisabled(sqlite: Database.Database): Set<string> | null {
  const raw = readSettingValue(sqlite, key);
  if (raw === undefined) return new Set();
  try {
    return new Set(disabledIds.parse(JSON.parse(raw)));
  } catch {
    return null;
  }
}

/** Only project deletion owns this cleanup. A VM handoff keeps the Home preference. */
export function removeRoutineAnswersSetting(sqlite: Database.Database, id: string) {
  const disabled = readDisabled(sqlite);
  if (disabled?.delete(id)) writeSettingValue(sqlite, key, [...disabled]);
}

type Project = { id: string; name: string; workspace: string | null; remote: string | null };

function enabled(disabled: Set<string> | null, id: string) {
  return disabled !== null && !disabled.has(id);
}

function snapshot(projects: Project[], disabled: Set<string> | null) {
  return {
    unreadable: disabled === null,
    projects: projects.map((project) => ({ ...project, enabled: enabled(disabled, project.id) })),
  };
}

export class OperatorRoutineAnswersDelegate {
  private readonly transactions: TransactionRunner;

  constructor(private readonly sqlite: Database.Database) {
    this.transactions = new TransactionRunner(sqlite);
  }

  enabled(id: string): boolean {
    return enabled(readDisabled(this.sqlite), id);
  }

  private projects() {
    return this.sqlite
      .prepare(
        `SELECT p.id, p.name, w.name AS workspace, r.name AS remote
         FROM projects p
         LEFT JOIN project_workspaces w ON w.id = p.workspace_id
         LEFT JOIN remote_project_bindings b ON b.project_id = p.id
         LEFT JOIN remotes r ON r.id = b.remote_id
         ORDER BY w.position, p.name COLLATE NOCASE, p.id`,
      )
      .all() as Project[];
  }

  list() {
    return snapshot(this.projects(), readDisabled(this.sqlite));
  }

  update(change: RoutineAnswersChange, assertHome: () => void) {
    return this.transactions.runImmediateQueued(() => {
      assertHome();
      const projects = this.projects();
      let disabled = readDisabled(this.sqlite);
      if ('repair' in change) {
        if (disabled) throw new ConflictError('Routine question settings are already readable.');
        disabled = new Set(projects.map((project) => project.id));
      } else {
        if (!disabled) throw new ConflictError('Repair routine question settings first.');
        if (!projects.some((project) => project.id === change.projectId))
          throw new NotFoundError('Project', change.projectId);
        if (change.enabled) disabled.delete(change.projectId);
        else disabled.add(change.projectId);
      }
      writeSettingValue(this.sqlite, key, [...disabled]);
      return snapshot(projects, disabled);
    });
  }
}
