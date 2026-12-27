import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { CalendarDays, ChartColumn, FolderOpen, Gauge, Info } from 'lucide-react';
import { AnalyticsEpicSpend } from '@/ui/components/analytics/AnalyticsEpicSpend';
import { AnalyticsHowItsCounted } from '@/ui/components/analytics/AnalyticsHowItsCounted';
import { AnalyticsPhasePanel } from '@/ui/components/analytics/AnalyticsPhasePanel';
import { AnalyticsUsagePanel } from '@/ui/components/analytics/AnalyticsUsagePanel';
import { AnalyticsQuickView } from '@/ui/components/analytics/AnalyticsQuickView';
import {
  AnalyticsReviewsLine,
  AnalyticsReviewsPanel,
} from '@/ui/components/analytics/AnalyticsReviews';
import { HeaderTrackSwitcher } from '@/ui/components/shared/HeaderTrackSwitcher';
import { HelpButton } from '@/ui/components/shared/HelpButton';
import { EmptyState } from '@/ui/components/shared/EmptyState';
import { Alert, AlertDescription } from '@/ui/components/ui/alert';
import { Button } from '@/ui/components/ui/button';
import { Card } from '@/ui/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/ui/components/ui/select';
import { Skeleton } from '@/ui/components/ui/skeleton';
import { ToggleGroup, ToggleGroupItem } from '@/ui/components/ui/toggle-group';
import { useAnalyticsData } from '@/ui/hooks/useAnalyticsData';
import { useAnalyticsScope, type ProjectCheck } from '@/ui/hooks/useAnalyticsScope';
import {
  ANALYTICS_PERIODS,
  type AnalyticsExtent,
  type AnalyticsUpdate,
  formatUtcDate,
  formatUtcTime,
  nextAsOf,
  periodLabel,
  periodRange,
  plural,
  type AnalyticsPeriod,
  type AnalyticsScope,
  type AnalyticsSpendDto,
  type AnalyticsUrlState,
  type AnalyticsWorkItemDto,
  type SetAnalyticsExtent,
} from '@/ui/lib/analytics';
import type { SpendFilter, SpendMeasure } from '@/ui/lib/analytics-quick';
import { USAGE_TEXT } from '@/ui/lib/analytics-usage-text';

const PERIOD_NAMES: Record<AnalyticsPeriod, string> = {
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  '90d': 'Last 90 days',
  all: 'All time',
};

/**
 * The search box text. The URL holds the search of the history entry, written 300 ms after the
 * last keystroke, so Back restores it. A URL change made elsewhere (Back, a link) replaces the text.
 */
function useSearchText(urlQ: string | null, update: AnalyticsUpdate) {
  const [text, setText] = useState(urlQ ?? '');
  const written = useRef(urlQ);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const latest = useRef(update);
  useLayoutEffect(() => {
    latest.current = update;
  });
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (urlQ === written.current) return;
    written.current = urlQ;
    clearTimeout(timer.current);
    setText(urlQ ?? '');
  }, [urlQ]);
  const write = (q: string | null) => {
    written.current = q;
    latest.current({ q }, true);
  };
  return {
    text,
    onChange: (value: string) => {
      setText(value);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => write(value.trim() || null), 300);
    },
    clear: () => {
      clearTimeout(timer.current);
      setText('');
      written.current = null;
    },
  };
}

function AnalyticsSkeleton() {
  return (
    <div className="flex flex-col gap-4" aria-busy="true" aria-label="Loading analytics">
      <Skeleton className="h-96" />
      <Skeleton className="h-10" />
      <Skeleton className="h-60" />
    </div>
  );
}

function PeriodSelect({
  value,
  asOf,
  onChange,
}: {
  value: AnalyticsPeriod;
  asOf: string;
  onChange: (period: AnalyticsPeriod) => void;
}) {
  return (
    <Select value={value} onValueChange={(next) => onChange(next as AnalyticsPeriod)}>
      <SelectTrigger aria-label="Period" className="h-9 w-auto min-w-48 gap-2">
        <CalendarDays aria-hidden className="h-4 w-4 text-muted-foreground" />
        <SelectValue>{periodLabel(value, Date.parse(asOf))}</SelectValue>
      </SelectTrigger>
      <SelectContent align="end">
        {ANALYTICS_PERIODS.map((period) => (
          <SelectItem key={period} value={period} textValue={PERIOD_NAMES[period]}>
            {PERIOD_NAMES[period]}
            {period !== 'all' && (
              <span className="block text-xs text-muted-foreground">{periodLabel(period)}</span>
            )}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function MeasureSwitch({
  value,
  onChange,
}: {
  value: SpendMeasure;
  onChange: (measure: SpendMeasure) => void;
}) {
  return (
    <ToggleGroup
      type="single"
      size="sm"
      aria-label="Measure"
      value={value}
      onValueChange={(next) => next && onChange(next as SpendMeasure)}
      className="h-9 rounded-md border p-0.5"
    >
      <ToggleGroupItem value="cost" className="h-full px-3.5">
        Cost
      </ToggleGroupItem>
      <ToggleGroupItem value="tokens" className="h-full px-3.5">
        Tokens
      </ToggleGroupItem>
    </ToggleGroup>
  );
}

function CoverageNotice({
  coverage,
  scope,
  onShowUnclassified,
}: {
  coverage: AnalyticsSpendDto['coverage'];
  scope: AnalyticsScope;
  onShowUnclassified: () => void;
}) {
  const { from } = periodRange(scope.period, Date.parse(scope.asOf));
  const lateStart = !from || coverage.collectedSince > from;
  if (!lateStart && !coverage.unclassified) return null;
  return (
    <Alert variant="info">
      <Info aria-hidden className="h-4 w-4" />
      <AlertDescription className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {lateStart && (
          <span>
            Collection started on {formatUtcDate(coverage.collectedSince)}. Earlier work is not
            counted.
          </span>
        )}
        {coverage.unclassified > 0 && (
          <span>
            {plural(coverage.unclassified, 'epic has', 'epics have')} no kind.{' '}
            <Button variant="link" size="sm" className="h-auto p-0" onClick={onShowUnclassified}>
              Show unclassified
            </Button>
          </span>
        )}
      </AlertDescription>
    </Alert>
  );
}

function AnalyticsOverview({
  scope,
  url,
  update,
  closePhase,
  trackNames,
  projectName,
  activeTrackIds,
  projectCheck,
  extent,
  setExtent,
}: {
  projectName?: string;
  scope: AnalyticsScope;
  url: AnalyticsUrlState;
  update: AnalyticsUpdate;
  closePhase: () => void;
  extent?: AnalyticsExtent;
  setExtent: SetAnalyticsExtent;
  trackNames: ReadonlyMap<string, string>;
  activeTrackIds?: readonly string[];
  projectCheck?: ProjectCheck;
}) {
  const navigate = useNavigate();
  const search = useSearchText(url.q, update);
  const [usageOpen, setUsageOpen] = useState(false);
  const usageLink = useRef<HTMLButtonElement>(null);
  const [reviewsOpen, setReviewsOpen] = useState(false);
  const reviewsLink = useRef<HTMLButtonElement>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const [returnTo, setReturnTo] = useState<string | null>(null);
  const { spend, gates, pending, noActivity } = useAnalyticsData(scope);
  const onFilter = (filter: SpendFilter | null) => update({ filter, phase: null });
  const refresh = () => {
    const asOf = nextAsOf(scope.asOf);
    update({ asOf }, true);
    // A new UTC day is a new query, which reads by itself.
    if (asOf.slice(0, 10) === scope.asOf.slice(0, 10)) void spend.refetch();
  };
  const trackName = (item: Pick<AnalyticsWorkItemDto, 'trackId' | 'removedTrack'>) =>
    item.removedTrack
      ? 'Removed track'
      : item.trackId
        ? (trackNames.get(item.trackId) ?? 'Track')
        : 'Main';

  const data = spend.data;
  const emptyPeriod = !!data && !data.epics.length && !data.prices.runsWithUsage;
  const phaseTitles = useMemo(
    () => new Map(data?.epics.map((epic) => [epic.rootId, epic.title])),
    [data],
  );
  const reviewsLine = (
    <AnalyticsReviewsLine
      gates={gates}
      open={reviewsOpen}
      onOpen={() => setReviewsOpen(true)}
      buttonRef={reviewsLink}
    />
  );

  // After the panel closes, focus its row, or the list heading when the row is not shown.
  useEffect(() => {
    if (!returnTo || pending) return;
    const trigger = Array.from(document.querySelectorAll<HTMLElement>('[data-phase-trigger]')).find(
      (element) => element.dataset.phaseTrigger === returnTo,
    );
    (trigger ?? listHeading.current)?.focus();
    setReturnTo(null);
  }, [returnTo, pending]);

  return (
    <div className="flex flex-col gap-4 pb-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-2xl font-semibold">Project overview</h2>
          <p className="text-sm text-muted-foreground">
            Usage and epics of the whole days of this period (UTC).
          </p>
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            Up to {formatUtcTime(scope.asOf)} UTC
            <Button variant="link" size="sm" className="h-auto p-0 text-xs" onClick={refresh}>
              Refresh
            </Button>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <HelpButton featureId="analytics" className="h-9 w-9" />
          <AnalyticsHowItsCounted coverage={data?.coverage} />
          <Button
            ref={usageLink}
            variant="link"
            size="sm"
            className="h-9 gap-1 px-1"
            aria-haspopup="dialog"
            aria-expanded={usageOpen}
            onClick={() => setUsageOpen(true)}
          >
            <Gauge aria-hidden className="h-4 w-4" />
            {USAGE_TEXT.drawerTitle}
          </Button>
          <MeasureSwitch value={url.measure} onChange={(measure) => update({ measure })} />
          <PeriodSelect
            value={url.period}
            asOf={scope.asOf}
            onChange={(period) =>
              update({
                period,
                phase: null,
                // The column of a day or a week belongs to the old period.
                ...(url.filter?.kind === 'finished' && { filter: null }),
              })
            }
          />
        </div>
      </div>

      {spend.isError && (
        <Alert variant="destructive">
          <AlertDescription className="flex items-center gap-3">
            {data ? 'Analytics were not refreshed.' : 'Failed to load analytics.'}
            <Button variant="outline" size="sm" onClick={() => void spend.refetch()}>
              Retry
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {pending ? (
        <AnalyticsSkeleton />
      ) : noActivity ? (
        <>
          {/* "No activity" is then the last known state, not the current one. */}
          {gates.isError && reviewsLine}
          <Card>
            <EmptyState
              icon={ChartColumn}
              className="border-0"
              title="No activity recorded yet"
              description="Work appears here as soon as the first epic is created in this project."
              action={
                <Button variant="outline" onClick={() => navigate('/board')}>
                  Open the Board
                </Button>
              }
            />
          </Card>
        </>
      ) : emptyPeriod ? (
        <>
          {reviewsLine}
          <Card>
            <EmptyState
              icon={CalendarDays}
              className="border-0"
              title="No work in this period"
              description="No epic in this track was created or finished between these dates, and no usage was recorded."
              action={
                url.period !== 'all' && (
                  <Button variant="outline" onClick={() => update({ period: 'all' })}>
                    Show all time
                  </Button>
                )
              }
            />
          </Card>
        </>
      ) : data ? (
        <>
          <CoverageNotice
            coverage={data.coverage}
            scope={scope}
            onShowUnclassified={() => onFilter({ kind: 'unclassified' })}
          />
          <AnalyticsQuickView
            data={data}
            measure={url.measure}
            tab={url.tab}
            onTabChange={(tab) => update({ tab })}
            filter={url.filter}
            onFilter={onFilter}
          />
          {reviewsLine}
          <AnalyticsEpicSpend
            spend={data}
            measure={url.measure}
            filter={url.filter}
            onFilter={onFilter}
            search={search.text}
            onSearch={search.onChange}
            state={url.state}
            onState={(state) => update({ state, phase: null })}
            onClear={() => {
              search.clear();
              update({ filter: null, state: null, q: null, phase: null });
            }}
            headingRef={listHeading}
            openPhase={url.phase}
            onOpenPhase={(phase) => update({ phase })}
            trackName={trackName}
          />
        </>
      ) : null}
      <AnalyticsPhasePanel
        projectId={scope.projectId}
        track={scope.track}
        rootId={url.phase}
        onClose={closePhase}
        // The Reviews drawer comes back with its own focus when it opened the phase.
        onReturnFocus={(phase) => !reviewsOpen && setReturnTo(phase)}
        // Another phase can be in another track; All tracks always contains it.
        onOpenPhase={(phase) => update({ phase, track: 'all' })}
        trackName={trackName}
        projectName={projectName}
        activeTrackIds={activeTrackIds}
        projectCheck={projectCheck}
      />
      <AnalyticsReviewsPanel
        gates={gates}
        open={reviewsOpen}
        suspended={url.phase !== null}
        phaseTitles={phaseTitles}
        onOpenPhase={(phase) => update({ phase })}
        onClose={() => setReviewsOpen(false)}
        onReturnFocus={() => reviewsLink.current?.focus()}
        projectCheck={projectCheck}
      />
      <AnalyticsUsagePanel
        scope={scope}
        extent={extent?.usage}
        setExtent={setExtent}
        open={usageOpen}
        onClose={() => setUsageOpen(false)}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          usageLink.current?.focus();
        }}
      />
    </div>
  );
}

export function AnalyticsPage() {
  const navigate = useNavigate();
  const {
    projectId,
    projectName,
    loading,
    scope,
    url,
    update,
    closePhase,
    trackSwitcher,
    trackNames,
    tracksError,
    activeTrackIds,
    projectCheck,
    extent,
    setExtent,
  } = useAnalyticsScope();

  if (!projectId && loading) return <AnalyticsSkeleton />;
  if (!projectId) {
    return (
      <EmptyState
        icon={FolderOpen}
        title="No project selected"
        description="Select a project to see its analytics."
        action={<Button onClick={() => navigate('/projects')}>Go to Projects</Button>}
      />
    );
  }
  return (
    <>
      {trackSwitcher && <HeaderTrackSwitcher {...trackSwitcher} />}
      {tracksError && (
        <Alert variant="destructive" className="mb-3">
          <AlertDescription className="flex items-center gap-3">
            Failed to load tracks.
            <Button variant="outline" size="sm" onClick={tracksError}>
              Retry
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {scope ? (
        <AnalyticsOverview
          key={scope.projectId}
          scope={scope}
          url={url}
          update={update}
          closePhase={closePhase}
          trackNames={trackNames}
          projectName={projectName}
          activeTrackIds={activeTrackIds}
          projectCheck={projectCheck}
          extent={extent}
          setExtent={setExtent}
        />
      ) : (
        !tracksError && <AnalyticsSkeleton />
      )}
    </>
  );
}
