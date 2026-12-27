import type { WorkEvent } from '../storage/models/work-event';
import type { PhaseSummary } from './root';

/** The epics of one phase, split into its own work and its remediations. */
export interface PhaseEpics {
  original: string[];
  correction: string[];
  /** The time at deletion of each epic that is gone. Null: not known. */
  removed: Map<string, number | null>;
}

/** The settled time that an `epic_deleted` row holds, or null when it holds none. */
export function settledValue(json: string | null): number | null {
  if (!json) return null;
  try {
    const detail: unknown = JSON.parse(json);
    if (!detail || typeof detail !== 'object' || !('settledTimeMs' in detail)) return null;
    const value = detail.settledTimeMs;
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/** `rows` is the phase's own history, in which each task has one owner. */
export function phaseEpics(
  { rootId, remediations }: Pick<PhaseSummary, 'rootId' | 'remediations'>,
  rows: readonly WorkEvent[],
  isLive: (epicId: string) => boolean,
): PhaseEpics {
  const corrections = new Set(remediations.flatMap((r) => [r.epicId, ...r.taskIds]));
  const epicIds = [...new Set([rootId, ...rows.map((row) => row.epicId)])];
  // An epic can disappear without an `epic_deleted` row, so a missing live row decides.
  const removed = new Map<string, number | null>(
    epicIds.filter((id) => !isLive(id)).map((id) => [id, null]),
  );
  for (const { fact, epicId, detailJson } of rows) {
    if (fact === 'epic_deleted' && removed.has(epicId))
      removed.set(epicId, settledValue(detailJson));
  }
  return {
    original: epicIds.filter((id) => !corrections.has(id)),
    correction: epicIds.filter((id) => corrections.has(id)),
    removed,
  };
}

export const liveEpicIds = (phases: readonly PhaseEpics[]) =>
  phases.flatMap((p) => [...p.original, ...p.correction].filter((id) => !p.removed.has(id)));

function timePart(times: readonly (number | null)[]) {
  const ms = times.reduce<number>((total, value) => total + (value ?? 0), 0);
  return {
    /** Null: no time recorded. */
    ms: ms || null,
    epicCount: times.length,
    unknownEpicCount: times.filter((value) => value === null).length,
  };
}

/** `settled` holds the time of the live epics that have some. */
export function sumAgentTime(phases: readonly PhaseEpics[], settled: ReadonlyMap<string, number>) {
  const times = phases.map((phase) => {
    const read = (id: string) =>
      phase.removed.has(id) ? phase.removed.get(id)! : (settled.get(id) ?? 0);
    return { original: phase.original.map(read), correction: phase.correction.map(read) };
  });
  return {
    original: timePart(times.flatMap((t) => t.original)),
    correction: timePart(times.flatMap((t) => t.correction)),
    phaseCount: phases.length,
    phasesWithTime: times.filter((t) => [...t.original, ...t.correction].some(Boolean)).length,
  };
}
