import { useState, type Ref } from 'react';
import { TooltipProvider } from '@/ui/components/ui/tooltip';
import { plural, type AnalyticsSpendDto, type AnalyticsSpendEpicDto } from '@/ui/lib/analytics';
import {
  sumAmounts,
  type SpendFilter,
  type SpendMeasure,
  type SpendRole,
} from '@/ui/lib/analytics-quick';
import {
  matchesFilter,
  searchEpics,
  sortEpics,
  type SpendSort,
} from '@/ui/lib/analytics-spend-list';
import { AnalyticsSpendList, epicName, epicSummary } from './AnalyticsSpendList';
import { AnalyticsSpendTotals } from './AnalyticsSpendTotals';

const NAMED_EPICS = 3;
const NONE: ReadonlySet<string> = new Set();

export interface AnalyticsEpicSpendProps {
  spend: AnalyticsSpendDto;
  measure: SpendMeasure;
  filter: SpendFilter | null;
  onFilter: (filter: SpendFilter | null) => void;
  search: string;
  onSearch: (q: string) => void;
  state: string | null;
  onState: (state: string | null) => void;
  /** Clears the filter, the status and the search together. */
  onClear: () => void;
  headingRef?: Ref<HTMLHeadingElement>;
  openPhase: string | null;
  onOpenPhase: (rootId: string) => void;
  trackName: (epic: AnalyticsSpendEpicDto) => string;
}

/** The epic list and the totals of its selection. It needs no request: it holds the whole set. */
export function AnalyticsEpicSpend(props: AnalyticsEpicSpendProps) {
  const { spend, measure, filter, search, state } = props;
  const [sort, setSort] = useState<SpendSort>('size');
  const [role, setRole] = useState<SpendRole | null>(null);
  // Ticks and "Show all" belong to one filtered list.
  const listKey = JSON.stringify([filter, search.trim(), state]);
  const [view, setView] = useState({ key: listKey, ticked: NONE, showAll: false });
  if (view.key !== listKey) setView({ key: listKey, ticked: NONE, showAll: false });

  const searched = searchEpics(spend.epics, search, state);
  const epics = sortEpics(
    searched.filter((epic) => matchesFilter(epic, filter)),
    sort,
    measure,
  );
  const picked = epics.filter((epic) => view.ticked.has(epic.rootId));
  const added = picked.length ? picked : epics;
  const count = plural(added.length, 'epic', 'epics');
  let title: string;
  let subtitle: string;
  if (picked.length === 1) {
    title = epicName(picked[0]);
    subtitle = epicSummary(picked[0]);
  } else if (picked.length) {
    title = `${count} selected`;
    const names = picked.slice(0, NAMED_EPICS).map(epicName).join(', ');
    const more = picked.length - NAMED_EPICS;
    subtitle = more > 0 ? `${names} and ${more} more` : names;
  } else {
    title = filter || search || state ? `Filtered list: ${count}` : `All ${count}`;
    subtitle = 'Nothing is ticked, so this adds up the whole list.';
  }

  return (
    <TooltipProvider>
      <div className="flex flex-wrap items-start gap-4">
        <div className="min-w-0 flex-[999_1_40rem]">
          <AnalyticsSpendList
            allEpics={spend.epics}
            searched={searched}
            epics={epics}
            elsewhere={sumAmounts([spend.otherEpics, spend.notTied])}
            measure={measure}
            filter={filter}
            onFilter={props.onFilter}
            search={search}
            onSearch={props.onSearch}
            state={state}
            onState={props.onState}
            onClear={props.onClear}
            sort={sort}
            onSort={setSort}
            showAll={view.showAll}
            onShowAll={(showAll) => setView((current) => ({ ...current, showAll }))}
            ticked={view.ticked}
            onTick={(ticked) => setView((current) => ({ ...current, ticked }))}
            headingRef={props.headingRef}
            openPhase={props.openPhase}
            onOpenPhase={props.onOpenPhase}
            trackName={props.trackName}
          />
        </div>
        <div className="min-w-0 flex-[1_1_21rem]">
          <AnalyticsSpendTotals
            title={title}
            subtitle={subtitle}
            epics={added}
            measure={measure}
            role={role}
            onRole={setRole}
            onClear={
              picked.length ? () => setView((current) => ({ ...current, ticked: NONE })) : undefined
            }
          />
        </div>
      </div>
    </TooltipProvider>
  );
}
