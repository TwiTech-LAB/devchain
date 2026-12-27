import { bucketStart } from './cohort';
import type { Amount, PlacedUsage, PlacementRun } from './placement';
import type { TaskAttempt, TaskHistory } from './attempts';
import type { PricedModel } from './usage-summary';
import type { WorkEvent } from './workflow';

const DAY_MS = 86_400_000;

export type SpendRole = 'planning' | 'building' | 'review' | 'managing' | 'other';
/** Apart from `roleMeaning`, which decides task attempts. */
const spendRoles = new Map<string, SpendRole>([
  ['architect', 'planning'],
  ['sub-architect', 'planning'],
  ['t2-sub-architect', 'planning'],
  ['coder', 'building'],
  ['code reviewer', 'review'],
  ['sub-reviewer', 'review'],
  ['epic manager', 'managing'],
]);
export const spendRole = (slug: string | null): SpendRole => spendRoles.get(slug ?? '') ?? 'other';

export interface SpendRun extends PlacementRun {
  agentRole: string | null;
  providerName: string | null;
}
type Placed = PlacedUsage<SpendRun>;
export interface SpendCell extends Amount {
  role: SpendRole;
  provider: string | null;
  model: string | null;
}

/** Whole UTC days as ISO bounds. `to` is exclusive and never later than the end of today. */
export interface SpendPeriod {
  from?: string;
  to: string;
}
export function spendPeriod(range: { from?: string; to?: string }, now: number): SpendPeriod {
  const end = Math.min(range.to ? Date.parse(range.to) : now, now);
  const day = (at: number) => new Date(at * DAY_MS).toISOString();
  return {
    from: range.from ? day(Math.floor(Date.parse(range.from) / DAY_MS)) : undefined,
    to: day(Math.ceil(end / DAY_MS)),
  };
}
export const inPeriod = (at: string, { from, to }: SpendPeriod) => (!from || at >= from) && at < to;

function sumAmounts(amounts: readonly Amount[]): Amount {
  const total: Amount = { usd: null, tokens: 0, incomplete: false };
  for (const { usd, tokens, incomplete } of amounts) {
    if (usd !== null) total.usd = (total.usd ?? 0) + usd;
    total.tokens += tokens;
    total.incomplete ||= incomplete;
  }
  return total;
}

function groupBy<T, K>(rows: readonly T[], keyOf: (row: T) => K) {
  const groups = new Map<K, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

function spendCells(rows: readonly Placed[]): SpendCell[] {
  const key = ({ run, model }: Placed) =>
    JSON.stringify([spendRole(run.agentRole), run.providerName, model]);
  return [...groupBy(rows, key)]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, group]) => {
      const [{ run, model }] = group;
      return {
        role: spendRole(run.agentRole),
        provider: run.providerName,
        model,
        ...sumAmounts(group),
      };
    });
}

/**
 * Each part is its own sum. The difference of two sums cannot show that a part has no price. The
 * same applies to `exact` and `estimated`.
 */
const workParts = (rows: readonly Placed[]) => ({
  original: sumAmounts(rows.filter((row) => !row.correction)),
  corrections: sumAmounts(rows.filter((row) => row.correction)),
});

/** The whole usage placed on one phase, from all days. */
export function phaseSpend(rows: readonly Placed[]) {
  return {
    total: sumAmounts(rows),
    ...workParts(rows),
    exact: sumAmounts(rows.filter((row) => row.exact)),
    estimated: sumAmounts(rows.filter((row) => !row.exact)),
    cells: spendCells(rows),
  };
}

/** The observed model with the most output in the run, or null when the provider named none. */
export function codingModel(models: readonly PricedModel[]): string | null {
  const outputs = new Map<string, number>();
  for (const { model, evidence, output } of models) {
    if (evidence !== 'none') outputs.set(model, (outputs.get(model) ?? 0) + (output ?? 0));
  }
  const [first] = [...outputs].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
  return first?.[0] ?? null;
}

export interface SpendEpic<Item> {
  item: Item & { rootId: string };
  finishedAt: string | null;
  reviewRounds: number;
  tasks: readonly (Pick<TaskHistory, 'reopenings' | 'firstPassAccepted'> & {
    attempts: readonly Pick<TaskAttempt, 'submitRowId' | 'outcome'>[];
  })[];
  rows: readonly Pick<WorkEvent, 'id' | 'actorRunId'>[];
}

/** Spend and tasks both come from the listed epics, so that a spend per task has one basis. */
function codingModels<Item>(
  epics: readonly SpendEpic<Item>[],
  byPhase: ReadonlyMap<string | null, readonly Placed[]>,
  runs: readonly SpendRun[],
) {
  const runOf = new Map(
    runs.map((run) => [run.runId, { provider: run.providerName, model: codingModel(run.models) }]),
  );
  const newRow = (provider: string | null, model: string) => ({
    provider,
    model,
    spend: [] as Amount[],
    tasks: 0,
    decided: 0,
    acceptedFirst: 0,
    reopened: 0,
  });
  const rows = new Map<string, ReturnType<typeof newRow>>();
  const modelsOf = new Map<string, Set<string>>();
  for (const { item, tasks, rows: history } of epics) {
    const used = new Set<string>();
    modelsOf.set(item.rootId, used);
    const rowOf = (runId: string | null | undefined) => {
      const run = runId ? runOf.get(runId) : undefined;
      if (!run?.model) return undefined;
      const key = JSON.stringify([run.provider, run.model]);
      const row = rows.get(key) ?? newRow(run.provider, run.model);
      rows.set(key, row);
      used.add(run.model);
      return row;
    };
    const runIds = new Map(history.map((row) => [row.id, row.actorRunId]));
    for (const { attempts, reopenings, firstPassAccepted } of tasks) {
      const [first] = attempts;
      const row = first && rowOf(runIds.get(first.submitRowId));
      if (!row) continue;
      row.tasks += 1;
      if (first.outcome === 'accepted' || first.outcome === 'returned') row.decided += 1;
      if (firstPassAccepted) row.acceptedFirst += 1;
      if (reopenings.length) row.reopened += 1;
    }
    for (const placed of byPhase.get(item.rootId) ?? []) {
      if (spendRole(placed.run.agentRole) === 'building')
        rowOf(placed.run.runId)?.spend.push(placed);
    }
  }
  return {
    modelsOf: (rootId: string) => [...(modelsOf.get(rootId) ?? [])].sort(),
    rows: [...rows]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([, { spend, ...row }]) => ({ ...row, ...sumAmounts(spend) })),
  };
}

/**
 * `placed` holds the usage of the track scope from all days. `since` starts the period when it has
 * no `from`. The result holds only sums of `placed`, so its parts always add up.
 */
export function summarizeSpend<Item, R extends SpendRun>(
  placed: readonly PlacedUsage<R>[],
  epics: readonly SpendEpic<Item>[],
  runs: readonly R[],
  period: SpendPeriod,
  since: string,
) {
  const byPhase = groupBy(placed, (row) => row.phaseId);
  const listed = new Set(epics.map((epic) => epic.item.rootId));
  const dayStart = (row: Placed) => `${row.day}T00:00:00.000Z`;
  const inTotal = placed.filter((row) => inPeriod(dayStart(row), period));
  const weekly =
    Date.parse(period.to) - Math.floor(Date.parse(period.from ?? since) / DAY_MS) * DAY_MS >
    31 * DAY_MS;
  const coding = codingModels(epics, byPhase, runs);
  return {
    /** The runs with a part in `total`. */
    pricedRuns: [...new Set(inTotal.map((row) => row.run))],
    total: sumAmounts(inTotal),
    ...workParts(inTotal),
    notTied: sumAmounts(inTotal.filter((row) => row.phaseId === null)),
    otherEpics: sumAmounts(
      inTotal.filter((row) => row.phaseId !== null && !listed.has(row.phaseId)),
    ),
    days: {
      unit: weekly ? ('week' as const) : ('day' as const),
      buckets: [...groupBy(inTotal, (row) => bucketStart(dayStart(row), weekly))]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([start, rows]) => ({
          start,
          cells: spendCells(rows),
          ...workParts(rows),
        })),
    },
    codingModels: coding.rows,
    epics: epics.map(({ item, finishedAt, reviewRounds }) => {
      const { total: _total, ...spend } = phaseSpend(byPhase.get(item.rootId) ?? []);
      return {
        ...item,
        finishedAt,
        reviewRounds,
        codingModels: coding.modelsOf(item.rootId),
        ...spend,
      };
    }),
  };
}
