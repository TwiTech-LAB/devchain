import { ValidationError } from '../../../common/errors/error-types';
import type { StorageService } from '../../storage/interfaces/storage.interface';
import type { Epic } from '../../storage/models/domain.models';
import { agentNameKey } from '../../storage/models/agent-name-key';
import { ALL_PROJECT_ROWS } from './project-list-options';

export type SnapshotEpicAssignments = ReadonlyMap<string, string>;

type EpicReader = Pick<StorageService, 'listEpics'>;

async function* projectEpicPages(projectId: string, storage: EpicReader) {
  const limit = 1000;
  for (let offset = 0; ; offset += limit) {
    const { items } = await storage.listEpics(projectId, { limit, offset });
    if (items.length) yield items;
    if (items.length < limit) return;
  }
}

export async function captureSnapshotEpicAssignments(
  projectId: string,
  agents: ReadonlyArray<{ id: string; name: string }>,
  storage: EpicReader,
): Promise<SnapshotEpicAssignments> {
  const agentNames = new Map(agents.map(({ id, name }) => [id, name]));
  const assignments = new Map<string, string>();
  for await (const epics of projectEpicPages(projectId, storage)) {
    for (const epic of epics) {
      if (!epic.agentId || epic.trackId) continue;
      const name = agentNames.get(epic.agentId);
      if (!name?.trim()) {
        throw new ValidationError(
          `Cannot back up assignment for epic "${epic.title}". Its agent is missing from the project snapshot.`,
        );
      }
      assignments.set(epic.id, name);
    }
  }
  return assignments;
}

type EpicAssignmentUpdate = { epicId: string; agentId: string; version: number };

function collectSnapshotUpdates(
  epics: Epic[],
  assignments: SnapshotEpicAssignments,
  recreatedAgents: ReadonlyMap<string, string>,
  updates: EpicAssignmentUpdate[],
): void {
  for (const epic of epics) {
    const name = assignments.get(epic.id);
    if (name === undefined) continue;
    const agentId = recreatedAgents.get(agentNameKey(name));
    if (!agentId) {
      throw new ValidationError(
        `Cannot restore assignment for epic "${epic.title}". Agent "${name}" is missing from the restored roster.`,
      );
    }
    if (epic.agentId !== agentId) updates.push({ epicId: epic.id, agentId, version: epic.version });
  }
}

export function restoreSnapshotEpicAssignmentsInTransaction(
  projectId: string,
  assignments: SnapshotEpicAssignments,
  recreatedAgents: ReadonlyMap<string, string>,
  storage: Pick<StorageService, 'listEpicsSync' | 'updateEpicInTransaction'>,
) {
  const updates: EpicAssignmentUpdate[] = [];
  // An epic can move into a track after the capture; a Main agent cannot own it there.
  const mainEpics = storage
    .listEpicsSync(projectId, ALL_PROJECT_ROWS)
    .items.filter(({ trackId }) => !trackId);
  const epicsTotal = mainEpics.length;
  collectSnapshotUpdates(mainEpics, assignments, recreatedAgents, updates);
  for (const { epicId, agentId, version } of updates) {
    storage.updateEpicInTransaction(epicId, { agentId }, version);
  }
  return { epicsTotal, epicsRemapped: updates.length, epicsCleared: 0 };
}
