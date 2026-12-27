import type { AnalyticsSpendEpicDto } from '@/modules/analytics/analytics.dto';
import {
  DAY_MS,
  formatSpend,
  groupCells,
  isEmptyAmount,
  measured,
  SPEND_ROLES,
  sumAmounts,
  type SpendAmount,
  type SpendCell,
  type SpendFilter,
  type SpendMeasure,
  type SpendRole,
} from '@/ui/lib/analytics-quick';

export type SpendSort = 'size' | 'newest';

/** Tokens are always counted, so only a cost can be incomplete. */
export const isIncomplete = (amount: SpendAmount, measure: SpendMeasure) =>
  measure === 'cost' && amount.incomplete;

export const epicTotal = (epic: AnalyticsSpendEpicDto) => sumAmounts(epic.cells);

// Unpriced amounts sort by their tokens, after every priced one.
const compareAmounts = (a: SpendAmount, b: SpendAmount, measure: SpendMeasure) =>
  (measured(b, measure) ?? -1) - (measured(a, measure) ?? -1) || b.tokens - a.tokens;

export function matchesFilter(epic: AnalyticsSpendEpicDto, filter: SpendFilter | null): boolean {
  if (!filter) return true;
  switch (filter.kind) {
    case 'open':
      return !epic.finishedAt && !epic.deleted;
    case 'unclassified':
      return epic.unclassified;
    case 'remediation':
      return !!epic.finishedAt && (filter.group === 'none') === (epic.remediationCount === 0);
    case 'model':
      return epic.codingModels.includes(filter.model);
    case 'finished': {
      if (!epic.finishedAt) return false;
      const elapsed = Date.parse(epic.finishedAt) - Date.parse(filter.start);
      return elapsed >= 0 && elapsed < (filter.unit === 'week' ? 7 : 1) * DAY_MS;
    }
  }
}

/** Search by title or start of the ID, and the status as the server's work list matches it. */
export function searchEpics(
  epics: readonly AnalyticsSpendEpicDto[],
  search: string,
  state: string | null,
): AnalyticsSpendEpicDto[] {
  const q = search.trim().toLowerCase();
  return epics.filter(
    (epic) =>
      (!state ||
        epic.statusMeaning === state ||
        epic.state === state ||
        epic.statusLabel?.toLowerCase() === state.toLowerCase()) &&
      (!q || !!epic.title?.toLowerCase().includes(q) || epic.rootId.toLowerCase().startsWith(q)),
  );
}

export function sortEpics(
  epics: readonly AnalyticsSpendEpicDto[],
  sort: SpendSort,
  measure: SpendMeasure,
): AnalyticsSpendEpicDto[] {
  if (sort === 'newest') return [...epics].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return epics
    .map((epic) => ({ epic, total: epicTotal(epic) }))
    .sort((a, b) => compareAmounts(a.total, b.total, measure))
    .map(({ epic }) => epic);
}

interface SpendModelTotal extends SpendAmount {
  model: string | null;
}
interface SpendProviderTotal extends SpendAmount {
  provider: string | null;
  models: SpendModelTotal[];
}

function providerTotals(cells: readonly SpendCell[], measure: SpendMeasure): SpendProviderTotal[] {
  const bySize = (a: SpendAmount, b: SpendAmount) => compareAmounts(a, b, measure);
  return [...groupCells(cells, (cell) => cell.provider)]
    .map(([provider, rows]) => ({
      provider,
      ...sumAmounts(rows),
      models: [...groupCells(rows, (cell) => cell.model)]
        .map(([model, modelRows]) => ({ model, ...sumAmounts(modelRows) }))
        .sort(bySize),
    }))
    .sort(bySize);
}

/** The totals of the given epics. `role` narrows the providers only. */
export function spendTotals(
  epics: readonly AnalyticsSpendEpicDto[],
  measure: SpendMeasure,
  role: SpendRole | null,
) {
  const cells = epics.flatMap((epic) => epic.cells);
  const total = sumAmounts(cells);
  const value = measured(total, measure);
  const roleRows = groupCells(cells, (cell) => cell.role);
  const shown = role ? (roleRows.get(role) ?? []) : cells;
  return {
    total,
    average: value !== null && epics.length > 1 ? value / epics.length : null,
    original: sumAmounts(epics.map((epic) => epic.original)),
    corrections: sumAmounts(epics.map((epic) => epic.corrections)),
    exact: sumAmounts(epics.map((epic) => epic.exact)),
    estimated: sumAmounts(epics.map((epic) => epic.estimated)),
    roles: SPEND_ROLES.filter(({ key }) => key !== 'other' || roleRows.has(key)).map((entry) => ({
      ...entry,
      amount: sumAmounts(roleRows.get(entry.key) ?? []),
    })),
    providers: providerTotals(shown, measure),
  };
}

export function formatAmount(amount: SpendAmount, measure: SpendMeasure): string {
  if (isEmptyAmount(amount)) return 'no usage';
  return formatSpend(measured(amount, measure), measure);
}

export const barWidth = (part: number | null, max: number) =>
  `${max && part ? (part / max) * 100 : 0}%`;
