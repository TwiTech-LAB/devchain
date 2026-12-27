import type { MouseEvent, Ref } from 'react';
import { Link } from 'react-router-dom';
import { ChevronRight, Search, X } from 'lucide-react';
import { Badge } from '@/ui/components/ui/badge';
import { Button } from '@/ui/components/ui/button';
import { Card } from '@/ui/components/ui/card';
import { Checkbox } from '@/ui/components/ui/checkbox';
import { Input } from '@/ui/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/ui/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/ui/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ui/components/ui/tooltip';
import { formatUtcDay, plural, shortEpicId, type AnalyticsSpendEpicDto } from '@/ui/lib/analytics';
import {
  MEASURE_LABELS,
  formatSpend,
  isEmptyAmount,
  measured,
  share,
  wholeOf,
  type SpendAmount,
  type SpendFilter,
  type SpendMeasure,
} from '@/ui/lib/analytics-quick';
import {
  barWidth,
  epicTotal,
  formatAmount,
  isIncomplete,
  matchesFilter,
  spendTotals,
  type SpendSort,
} from '@/ui/lib/analytics-spend-list';
import { USAGE_TEXT } from '@/ui/lib/analytics-usage-text';
import { shortModelName } from '@/ui/lib/model-utils';
import { cn } from '@/ui/lib/utils';
import { ANALYTICS_STATES, StatusChip } from './AnalyticsStatus';

const ALL_STATES = 'all';

const BUTTON_FILTERS: readonly { label: string; filter: SpendFilter | null }[] = [
  { label: 'All', filter: null },
  { label: 'No remediation', filter: { kind: 'remediation', group: 'none' } },
  { label: 'Needed remediation', filter: { kind: 'remediation', group: 'needed' } },
  { label: 'Open', filter: { kind: 'open' } },
];

const sameFilter = (a: SpendFilter | null, b: SpendFilter | null) =>
  a?.kind === b?.kind &&
  (a?.kind !== 'remediation' || (b?.kind === 'remediation' && a.group === b.group));

/** The label of a filter that has no button of its own in the list, or null. */
function extraFilterLabel(filter: SpendFilter | null): string | null {
  if (filter?.kind === 'unclassified') return 'Unclassified';
  if (filter?.kind === 'model') return `Built with ${shortModelName(filter.model)}`;
  if (filter?.kind !== 'finished') return null;
  const week = filter.unit === 'week' ? 'in the week of ' : '';
  return `Finished ${week}${formatUtcDay(filter.start)}`;
}

export const epicName = (epic: AnalyticsSpendEpicDto) => epic.title ?? shortEpicId(epic.rootId);

export function epicSummary(epic: AnalyticsSpendEpicDto): string {
  const state = epic.finishedAt
    ? `Finished ${formatUtcDay(epic.finishedAt)}`
    : epic.deleted
      ? 'Not finished'
      : 'Open';
  return epic.remediationCount
    ? `${state} · ${plural(epic.remediationCount, 'remediation', 'remediations')}`
    : state;
}

/** An amount, with a mark when a part of it has no price. */
export function AmountText({ amount, measure }: { amount: SpendAmount; measure: SpendMeasure }) {
  return (
    <>
      {formatAmount(amount, measure)}
      {isIncomplete(amount, measure) && amount.usd !== null && (
        <span className="block text-xs font-normal text-muted-foreground">
          {USAGE_TEXT.incompleteEstimate}
        </span>
      )}
    </>
  );
}

function SpendBar({
  epic,
  measure,
  max,
}: {
  epic: AnalyticsSpendEpicDto;
  measure: SpendMeasure;
  max: number;
}) {
  const totals = spendTotals([epic], measure, null);
  const total = measured(totals.total, measure);
  const first = measured(totals.original, measure);
  const corrections = measured(totals.corrections, measure);
  const whole = wholeOf([totals.original, totals.corrections], measure);
  const part = (value: number | null) =>
    formatSpend(value, measure) + (value !== null && whole ? `, ${share(value, whole)}` : '');
  const text = formatAmount(totals.total, measure);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={`${epicName(epic)}: ${text}. First delivery ${part(first)}. Corrections ${part(corrections)}.`}
          className="flex min-h-9 w-full items-center gap-2 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span aria-hidden className="flex h-3.5 min-w-0 flex-1 gap-0.5">
            {whole !== null ? (
              <>
                <span
                  data-part="first"
                  className={cn(
                    'h-full bg-muted-foreground',
                    corrections ? 'rounded-l' : 'rounded',
                  )}
                  style={{ width: barWidth(first, max) }}
                />
                <span
                  data-part="corrections"
                  className="h-full rounded-r bg-status-warn"
                  style={{ width: barWidth(corrections, max) }}
                />
              </>
            ) : (
              total !== null && (
                <span
                  data-part="unsplit"
                  className="h-full rounded border border-muted-foreground"
                  style={{ width: barWidth(total, max) }}
                />
              )
            )}
          </span>
          <span className="w-20 shrink-0 font-semibold tabular-nums">
            <AmountText amount={totals.total} measure={measure} />
          </span>
        </button>
      </TooltipTrigger>
      <TooltipContent className="w-60 space-y-1">
        <p className="flex justify-between gap-3 font-semibold">
          <span>Whole epic</span>
          <span>{text}</span>
        </p>
        <p>First delivery: {part(first)}</p>
        <p>Corrections: {part(corrections)}</p>
        <div className="border-t pt-1">
          <p className="text-muted-foreground">By role</p>
          {totals.roles.map((entry) => (
            <p key={entry.key} className="flex justify-between gap-3 tabular-nums">
              <span>{entry.label}</span>
              <span>{formatAmount(entry.amount, measure)}</span>
            </p>
          ))}
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

export interface AnalyticsSpendListProps {
  /** Every epic of the response, for the bar scale. */
  allEpics: readonly AnalyticsSpendEpicDto[];
  /** The epics that match the search and the status, for the filter counts. */
  searched: readonly AnalyticsSpendEpicDto[];
  /** The filtered list in display order. */
  epics: readonly AnalyticsSpendEpicDto[];
  /** Usage of the period that is not on an epic of the list. */
  elsewhere: SpendAmount;
  measure: SpendMeasure;
  filter: SpendFilter | null;
  onFilter: (filter: SpendFilter | null) => void;
  search: string;
  onSearch: (q: string) => void;
  state: string | null;
  onState: (state: string | null) => void;
  /** Clears the filter, the status and the search together. */
  onClear: () => void;
  sort: SpendSort;
  onSort: (sort: SpendSort) => void;
  showAll: boolean;
  onShowAll: (showAll: boolean) => void;
  ticked: ReadonlySet<string>;
  onTick: (ids: ReadonlySet<string>) => void;
  /** Takes focus when the row of a closed panel is not in the list. */
  headingRef?: Ref<HTMLHeadingElement>;
  openPhase: string | null;
  onOpenPhase: (rootId: string) => void;
  trackName: (epic: AnalyticsSpendEpicDto) => string;
}

const SPEND_PAGE_SIZE = 10;

export function AnalyticsSpendList(props: AnalyticsSpendListProps) {
  const { epics, measure, filter, state, search, sort, ticked } = props;
  const rows = props.showAll ? epics : epics.slice(0, SPEND_PAGE_SIZE);
  const max = Math.max(0, ...props.allEpics.map((epic) => measured(epicTotal(epic), measure) ?? 0));
  const tickedCount = epics.filter((epic) => ticked.has(epic.rootId)).length;
  const allTicked = tickedCount > 0 && tickedCount === epics.length;
  const extraLabel = extraFilterLabel(filter);
  const { elsewhere } = props;

  const toggle = (rootId: string) => {
    const next = new Set(ticked);
    if (!next.delete(rootId)) next.add(rootId);
    props.onTick(next);
  };
  const selectOnly = (event: MouseEvent, rootId: string) => {
    if ((event.target as Element).closest('a')) return;
    props.onTick(new Set(ticked.size === 1 && ticked.has(rootId) ? [] : [rootId]));
  };

  return (
    <Card className="flex min-w-0 flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3
            ref={props.headingRef}
            tabIndex={-1}
            className="rounded-sm text-base font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {sort === 'newest'
              ? 'Epics, newest first'
              : measure === 'cost'
                ? 'Epics by cost'
                : 'Epics by tokens'}
          </h3>
          <p className="text-sm text-muted-foreground">
            Click an epic to see it alone. Tick several to add them up.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search
              aria-hidden
              className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              aria-label="Find work by title or ID"
              placeholder="Find by title or ID"
              value={search}
              onChange={(event) => props.onSearch(event.target.value)}
              className="h-9 w-56 pl-8"
            />
          </div>
          <Select
            value={state ?? ALL_STATES}
            onValueChange={(value) => props.onState(value === ALL_STATES ? null : value)}
          >
            <SelectTrigger aria-label="Status" className="h-9 w-36">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL_STATES}>All statuses</SelectItem>
              {ANALYTICS_STATES.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            variant="outline"
            size="sm"
            onClick={() => props.onSort(sort === 'size' ? 'newest' : 'size')}
          >
            {sort === 'size' ? 'Sort by newest' : 'Sort by size'}
          </Button>
        </div>
      </div>
      <div role="group" aria-label="Show" className="flex flex-wrap items-center gap-2">
        {BUTTON_FILTERS.map((option) => {
          const pressed = sameFilter(filter, option.filter);
          const count = props.searched.filter((epic) => matchesFilter(epic, option.filter)).length;
          return (
            <Button
              key={option.label}
              size="sm"
              variant={pressed ? 'selected' : 'outline'}
              aria-pressed={pressed}
              onClick={() => props.onFilter(pressed ? null : option.filter)}
            >
              {option.label} {count}
            </Button>
          );
        })}
        {extraLabel && (
          <Button
            size="sm"
            variant="selected"
            aria-label={`Remove filter ${extraLabel}`}
            onClick={() => props.onFilter(null)}
          >
            {extraLabel} {epics.length}
            <X aria-hidden className="ml-1 h-3 w-3" />
          </Button>
        )}
        {(filter || state || search) && (
          <Button variant="link" size="sm" className="px-1" onClick={props.onClear}>
            Clear filters
          </Button>
        )}
      </div>
      <Table className="min-w-[36rem]">
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className="w-10 px-2">
              <Checkbox
                aria-label="Tick all epics in this list"
                checked={allTicked ? true : tickedCount ? 'indeterminate' : false}
                disabled={!epics.length}
                onCheckedChange={() =>
                  props.onTick(new Set(allTicked ? [] : epics.map((epic) => epic.rootId)))
                }
              />
            </TableHead>
            <TableHead className="w-[36%] px-2">Epic</TableHead>
            <TableHead className="px-2">{MEASURE_LABELS[measure]}</TableHead>
            <TableHead className="px-2 text-right">Tasks</TableHead>
            <TableHead className="px-2 text-right">Reviews</TableHead>
            <TableHead className="w-10 px-2">
              <span className="sr-only">History</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((epic) => {
            const name = epicName(epic);
            const checked = ticked.has(epic.rootId);
            return (
              <TableRow
                key={epic.rootId}
                data-state={checked || props.openPhase === epic.rootId ? 'selected' : undefined}
              >
                <TableCell className="px-2 py-2">
                  <Checkbox
                    aria-label={`Add ${name} to the total`}
                    checked={checked}
                    onCheckedChange={() => toggle(epic.rootId)}
                  />
                </TableCell>
                <TableCell
                  className="max-w-0 cursor-pointer px-2 py-2"
                  onClick={(event) => selectOnly(event, epic.rootId)}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    {epic.deleted || epic.title === null ? (
                      <>
                        <span className="font-mono">{shortEpicId(epic.rootId)}</span>
                        {epic.deleted && <Badge variant="outline">removed</Badge>}
                      </>
                    ) : (
                      <Link
                        to={`/epics/${epic.rootId}`}
                        className="min-w-0 truncate font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {epic.title}
                      </Link>
                    )}
                    {epic.unclassified && <Badge variant="secondary">Unclassified</Badge>}
                  </div>
                  <button
                    type="button"
                    aria-label={`Show only ${name}`}
                    className="mt-0.5 flex w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-sm text-left text-xs text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span>{epicSummary(epic)}</span>
                    <StatusChip item={epic} />
                    <span>{props.trackName(epic)}</span>
                  </button>
                </TableCell>
                <TableCell className="px-2 py-2">
                  <SpendBar epic={epic} measure={measure} max={max} />
                </TableCell>
                <TableCell className="px-2 py-2 text-right tabular-nums">
                  {epic.taskCount}
                </TableCell>
                <TableCell className="px-2 py-2 text-right tabular-nums">
                  {epic.reviewRounds}
                </TableCell>
                <TableCell className="px-2 py-2">
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8"
                    aria-label={`Open history of ${name}`}
                    data-phase-trigger={epic.rootId}
                    onClick={() => props.onOpenPhase(epic.rootId)}
                  >
                    <ChevronRight aria-hidden className="h-4 w-4" />
                  </Button>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      {!epics.length && (
        <p className="p-6 text-center text-sm text-muted-foreground">
          {props.allEpics.length
            ? 'No work matches these filters.'
            : 'No epic was created or finished in this period.'}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
        <span>
          Showing {rows.length} of {epics.length}.
          {!isEmptyAmount(elsewhere) &&
            ` ${formatAmount(elsewhere, measure)}${measure === 'tokens' ? ' tokens' : ''}${
              isIncomplete(elsewhere, measure) && elsewhere.usd !== null ? ' (incomplete)' : ''
            } of usage in this period is not on an epic in this list.`}
        </span>
        {epics.length > SPEND_PAGE_SIZE && (
          <Button variant="outline" size="sm" onClick={() => props.onShowAll(!props.showAll)}>
            {props.showAll ? 'Show fewer' : `Show all ${epics.length}`}
          </Button>
        )}
      </div>
    </Card>
  );
}
