import {
  sumEstimates,
  type EstimateNote,
  type UsageEstimate,
} from '../session-reader/services/usage-estimate';
import type { UsageRun, UsageRunModel } from '../storage/sessions/session-usage.store';
import { usageGroup, type UsageGroup } from './usage-groups';

export type PricedModel = Omit<UsageRunModel, 'runId'> & { estimate: UsageEstimate };
export type PricedRun = Pick<UsageRun, 'agentRole' | 'captureState'> & {
  linkedRootIds: string[];
  models: PricedModel[];
};
type UnlinkedRun = Omit<PricedRun, 'linkedRootIds'>;
interface Entry {
  run: UnlinkedRun;
  row: PricedModel;
}

const measures = [
  'input',
  'output',
  'cacheRead',
  'cacheWrite',
  'requestCount',
  'recordedCostUsd',
] as const;

function sumRows(rows: readonly PricedModel[]) {
  const sums: Pick<PricedModel, (typeof measures)[number]> = {
    input: null,
    output: null,
    cacheRead: null,
    cacheWrite: null,
    requestCount: null,
    recordedCostUsd: null,
  };
  const units = new Map<string, number | null>();
  for (const row of rows) {
    for (const field of measures) {
      const value = row[field];
      if (value !== null) sums[field] = (sums[field] ?? 0) + value;
    }
    if (row.nativeUnit !== null) {
      const previous = units.get(row.nativeUnit) ?? null;
      units.set(
        row.nativeUnit,
        row.nativeAmount === null ? previous : (previous ?? 0) + row.nativeAmount,
      );
    }
  }
  // A wholly unreported field stays null. Count a row once even when several sums lack its values.
  const rowsWithoutValue = rows.filter(
    (row) =>
      measures.some((field) => sums[field] !== null && row[field] === null) ||
      (row.nativeUnit !== null && units.get(row.nativeUnit) !== null && row.nativeAmount === null),
  ).length;
  const native = [...units]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([unit, amount]) => ({ unit, amount }));
  return { ...sums, native, incomplete: rowsWithoutValue > 0, rowsWithoutValue };
}

/** Runs whose usage has no recorded USD, while other usage in the sum has one. 0 without a sum. */
function runsWithoutRecordedCost(entries: readonly Entry[]) {
  if (entries.every(({ row }) => row.recordedCostUsd === null)) return 0;
  return new Set(entries.flatMap(({ run, row }) => (row.recordedCostUsd === null ? [run] : [])))
    .size;
}

export const isFullyPriced = ({ estimate }: PricedModel) =>
  estimate.usd !== null && !estimate.incomplete;

/** The estimate of one run. A run that ended complete with no usage has nothing to price. */
export function runEstimate({ captureState, models }: Pick<PricedRun, 'captureState' | 'models'>) {
  return {
    usd: sumEstimates(models.map((row) => row.estimate)).usd,
    incomplete: models.length ? !models.every(isFullyPriced) : captureState !== 'complete',
  };
}

function summarizeEntries(entries: readonly Entry[]) {
  const runCount = (part: readonly Entry[]) => new Set(part.map((entry) => entry.run)).size;
  const rows = entries.map((entry) => entry.row);
  const notes = new Set<EstimateNote>(rows.flatMap((row) => row.estimate.notes));
  return {
    ...sumRows(rows),
    runsWithoutRecordedCost: runsWithoutRecordedCost(entries),
    runCount: runCount(entries),
    estimatedUsd: sumEstimates(rows.map((row) => row.estimate)).usd,
    runsNotFullyPriced: runCount(entries.filter((entry) => !isFullyPriced(entry.row))),
    estimateNotes: [...notes].sort(),
  };
}

function groupEntries<T>(runs: readonly UnlinkedRun[], select: (entry: Entry) => T) {
  const groups = new Map<string, { group: T; entries: Entry[] }>();
  for (const run of runs) {
    for (const row of run.models) {
      const group = select({ run, row });
      const key = JSON.stringify(group);
      const found = groups.get(key) ?? { group, entries: [] };
      found.entries.push({ run, row });
      groups.set(key, found);
    }
  }
  return [...groups.values()];
}

/** The observed model, or null when the provider named none. */
export const observedModel = (row: PricedModel) => (row.evidence === 'none' ? null : row.model);

export function modelTotals(runs: readonly PricedRun[]) {
  return groupEntries(runs, ({ row }) => ({ model: row.model, evidence: row.evidence })).map(
    ({ group, entries }) => ({ ...group, ...summarizeEntries(entries) }),
  );
}

const byName = (a: string | null, b: string | null) =>
  Number(a === null) - Number(b === null) || (a ?? '').localeCompare(b ?? '');

/** One row for each role and observed model. A run with two models is in two rows. */
export function roleTotals(runs: readonly PricedRun[]) {
  return groupEntries(runs, ({ run, row }) => ({ role: run.agentRole, model: observedModel(row) }))
    .map(({ group, entries }) => ({ ...group, ...summarizeEntries(entries) }))
    .sort((a, b) => byName(a.role, b.role) || byName(a.model, b.model));
}

/** Recorded USD, estimated USD and native units are separate figures. Never add them. */
export function runTotals(runs: readonly PricedRun[]) {
  const rows = runs.flatMap((run) => run.models);
  const { recordedCostUsd, native } = sumRows(rows);
  return {
    runCount: runs.length,
    partialOrInProgress: runs.filter(
      ({ captureState }) => captureState !== 'complete' && captureState !== 'unavailable',
    ).length,
    estimatedUsd: sumEstimates(rows.map((row) => row.estimate)).usd,
    runsNotFullyPriced: runs.filter((run) => runEstimate(run).incomplete).length,
    recordedCostUsd,
    runsWithoutRecordedCost: runsWithoutRecordedCost(
      runs.flatMap((run) => run.models.map((row) => ({ run, row }))),
    ),
    native,
  };
}

export function groupTotals(runs: readonly PricedRun[]) {
  const of = (group: UsageGroup) =>
    runTotals(runs.filter((run) => usageGroup(run.linkedRootIds) === group));
  return { phase: of('phase'), shared: of('shared'), none: of('none') };
}

export function estimateCoverage(runs: readonly UnlinkedRun[]) {
  const used = runs.filter((run) => run.models.length);
  const unpriced = groupEntries(runs, ({ row }) =>
    row.estimate.usd === null ? { model: observedModel(row) } : null,
  );
  return {
    runsWithUsage: used.length,
    runsFullyPriced: used.filter((run) => !runEstimate(run).incomplete).length,
    unpricedModels: unpriced
      .flatMap(({ group, entries }) =>
        group ? [{ ...group, runCount: new Set(entries.map((entry) => entry.run)).size }] : [],
      )
      .sort((a, b) => byName(a.model, b.model)),
  };
}
