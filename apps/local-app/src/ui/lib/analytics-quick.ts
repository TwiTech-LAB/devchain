/** The calculations of the Analytics quick view, and what it shares with the epic list. */
import type { AnalyticsSpendDto, AnalyticsSpendEpicDto } from '@/modules/analytics/analytics.dto';
import { EVIDENCE_LABELS } from '@/ui/lib/analytics-usage-text';
import { shortModelName } from '@/ui/lib/model-utils';

export type SpendMeasure = 'cost' | 'tokens';
export type QuickTab = 'total' | 'remediation' | 'models';
/** The filter of the epic list. The quick view sets the first three kinds. */
export type SpendFilter =
  | { kind: 'finished'; start: string; unit: 'day' | 'week' }
  | { kind: 'remediation'; group: 'none' | 'needed' }
  | { kind: 'model'; model: string }
  | { kind: 'open' }
  | { kind: 'unclassified' };

export type SpendAmount = AnalyticsSpendDto['total'];
export type SpendCell = AnalyticsSpendEpicDto['cells'][number];
export type SpendRole = SpendCell['role'];

export const MEASURE_LABELS: Record<SpendMeasure, string> = {
  cost: 'Estimated cost',
  tokens: 'Tokens used',
};

/** Bottom to top in a column. */
export const SPEND_ROLES: readonly { key: SpendRole; label: string; fill: string }[] = [
  { key: 'planning', label: 'Planning', fill: 'bg-role-planning' },
  { key: 'building', label: 'Building', fill: 'bg-role-building' },
  { key: 'review', label: 'Code review', fill: 'bg-role-review' },
  { key: 'managing', label: 'Managing', fill: 'bg-role-managing' },
  { key: 'other', label: 'Other', fill: 'bg-muted-foreground' },
];

/** True when nothing was used. Usage with no token count and no price is `incomplete`, not empty. */
export const isEmptyAmount = ({ usd, tokens, incomplete }: SpendAmount) =>
  !usd && !tokens && !incomplete;

/** The value of an amount, or null when it has usage but no price. An empty amount is 0. */
export function measured({ usd, tokens, incomplete }: SpendAmount, measure: SpendMeasure) {
  if (measure === 'tokens') return tokens;
  return usd ?? (incomplete ? null : 0);
}

export function sumAmounts(amounts: readonly SpendAmount[]): SpendAmount {
  const total: SpendAmount = { usd: null, tokens: 0, incomplete: false };
  for (const { usd, tokens, incomplete } of amounts) {
    if (usd !== null) total.usd = (total.usd ?? 0) + usd;
    total.tokens += tokens;
    total.incomplete ||= incomplete;
  }
  return total;
}

/**
 * The sum of all parts, as the whole of their shares. Null when a part has no price: the sum
 * leaves that part out, so every share of it would be too large.
 */
export function wholeOf(parts: readonly SpendAmount[], measure: SpendMeasure): number | null {
  return parts.some((part) => measured(part, measure) === null)
    ? null
    : measured(sumAmounts(parts), measure);
}

const usdFormat = (digits: number) =>
  new Intl.NumberFormat(undefined, {
    style: 'currency',
    currency: 'USD',
    currencyDisplay: 'narrowSymbol',
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
const wholeUsd = usdFormat(0);
const centUsd = usdFormat(2);
const compact = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumFractionDigits: 1,
});

/** `cents` is for small amounts, such as a spend per task. An amount under $1 always has them. */
export function formatSpend(value: number | null, measure: SpendMeasure, cents = false): string {
  if (value === null) return 'not priced';
  if (measure === 'tokens') return compact.format(value);
  if (value > 0 && value < 0.01) return `under ${centUsd.format(0.01)}`;
  return (cents || (value > 0 && value < 1) ? centUsd : wholeUsd).format(value);
}

/** The amount with its unit, where the text around it does not name the measure. */
export function withUnit(value: number | null, measure: SpendMeasure): string {
  const text = formatSpend(value, measure);
  return measure === 'tokens' ? `${text} tokens` : text;
}

export const modelLabel = (model: string | null) =>
  model ? shortModelName(model) : EVIDENCE_LABELS.none;

export function share(part: number, whole: number): string {
  return `${whole ? Math.round((part / whole) * 100) : 0}%`;
}

export const DAY_MS = 86_400_000;

function startOf(at: string, unit: 'day' | 'week'): string {
  const date = new Date(at);
  date.setUTCHours(0, 0, 0, 0);
  if (unit === 'week') date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString();
}

export interface SpendColumn {
  start: string;
  total: SpendAmount;
  original: SpendAmount;
  corrections: SpendAmount;
  cells: SpendCell[];
  finished: { none: number; needed: number };
}

/**
 * One column for each day or week, from the first to the last one with usage or a finished epic.
 * The response has no bucket for an empty one.
 */
export function spendColumns({ days, epics }: AnalyticsSpendDto): SpendColumn[] {
  const buckets = new Map(days.buckets.map((bucket) => [bucket.start, bucket]));
  const finished = new Map<string, SpendColumn['finished']>();
  for (const { finishedAt, remediationCount } of epics) {
    if (!finishedAt) continue;
    const start = startOf(finishedAt, days.unit);
    const count = finished.get(start) ?? { none: 0, needed: 0 };
    count[remediationCount ? 'needed' : 'none'] += 1;
    finished.set(start, count);
  }
  const starts = [...buckets.keys(), ...finished.keys()].sort();
  if (!starts.length) return [];
  const step = (days.unit === 'week' ? 7 : 1) * DAY_MS;
  const first = Date.parse(starts[0]);
  const length = Math.round((Date.parse(starts[starts.length - 1]) - first) / step) + 1;
  return Array.from({ length }, (_, index) => {
    const start = new Date(first + index * step).toISOString();
    const bucket = buckets.get(start);
    const cells = bucket?.cells ?? [];
    return {
      start,
      total: sumAmounts(cells),
      original: bucket?.original ?? sumAmounts([]),
      corrections: bucket?.corrections ?? sumAmounts([]),
      cells,
      finished: finished.get(start) ?? { none: 0, needed: 0 },
    };
  });
}

export function groupCells<K>(cells: readonly SpendCell[], keyOf: (cell: SpendCell) => K) {
  const groups = new Map<K, SpendCell[]>();
  for (const cell of cells) {
    const key = keyOf(cell);
    const group = groups.get(key);
    if (group) group.push(cell);
    else groups.set(key, [cell]);
  }
  return groups;
}

/** The models of the cells, largest first. */
export function modelAmounts(cells: readonly SpendCell[], measure: SpendMeasure) {
  return [...groupCells(cells, ({ provider, model }) => JSON.stringify([provider, model]))]
    .map(([key, rows]) => ({
      key,
      provider: rows[0].provider,
      model: rows[0].model,
      value: measured(sumAmounts(rows), measure),
    }))
    .sort((a, b) => (b.value ?? -1) - (a.value ?? -1));
}

export const finishedEpics = (epics: readonly AnalyticsSpendEpicDto[]) =>
  epics.filter((epic) => epic.finishedAt);

export interface EpicAverage {
  epics: number;
  /** All epics of the group together. */
  sum: number | null;
  total: number | null;
  /** Null when this part has usage but no price. */
  original: number | null;
  corrections: number | null;
  /** `original` and `corrections` together, or null when one of them has no price. */
  whole: number | null;
  tasks: number;
}

/** The average whole epic of a group, or null when the group is empty. */
export function averageEpic(
  epics: readonly AnalyticsSpendEpicDto[],
  measure: SpendMeasure,
): EpicAverage | null {
  if (!epics.length) return null;
  const sum = measured(sumAmounts(epics.flatMap((epic) => epic.cells)), measure);
  const original = sumAmounts(epics.map((epic) => epic.original));
  const corrections = sumAmounts(epics.map((epic) => epic.corrections));
  const perEpic = (value: number | null) => (value === null ? null : value / epics.length);
  return {
    epics: epics.length,
    sum,
    total: perEpic(sum),
    original: perEpic(measured(original, measure)),
    corrections: perEpic(measured(corrections, measure)),
    whole: perEpic(wholeOf([original, corrections], measure)),
    tasks: epics.reduce((tasks, epic) => tasks + epic.taskCount, 0) / epics.length,
  };
}

export function codingModelRows({ codingModels }: AnalyticsSpendDto, measure: SpendMeasure) {
  return codingModels
    .map((row) => {
      const spend = measured(row, measure);
      return {
        ...row,
        spend,
        perTask: row.tasks && spend !== null ? spend / row.tasks : null,
        acceptance: row.decided ? row.acceptedFirst / row.decided : null,
      };
    })
    .sort((a, b) => b.tasks - a.tasks);
}
