import { useCallback } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Button } from '@/ui/components/ui/button';
import { Skeleton } from '@/ui/components/ui/skeleton';
import { useLoadedPages } from '@/ui/hooks/useAnalyticsData';
import { useAmbientBackend, useFetchFactory } from '@/ui/hooks/useFetchFactory';
import {
  analyticsQueries,
  analyticsQueryKeys,
  formatUtcDate,
  plural,
  type AnalyticsScope,
  type ListExtent,
  type SetAnalyticsExtent,
} from '@/ui/lib/analytics';
import { USAGE_TEXT, limitationSentence } from '@/ui/lib/analytics-usage-text';
import { AnalyticsDrawer } from './AnalyticsDrawer';
import {
  AgentTimeSplit,
  PriceBasis,
  UsageModelTable,
  UsageRunSummary,
} from './AnalyticsUsageParts';

interface ExtentProps {
  extent?: ListExtent;
  setExtent?: SetAnalyticsExtent;
}

function UsageBody({ scope, extent, setExtent }: { scope: AnalyticsScope } & ExtentProps) {
  const fetchFn = useFetchFactory();
  const backend = useAmbientBackend();
  const usage = useInfiniteQuery(analyticsQueries.usage(fetchFn, scope, backend));
  const onExtent = useCallback((value: ListExtent) => setExtent?.('usage', value), [setExtent]);
  useLoadedPages(
    usage,
    JSON.stringify(analyticsQueryKeys.usage(scope, backend)),
    extent,
    setExtent && onExtent,
  );

  if (usage.isPending)
    return (
      <div className="flex flex-col gap-3 px-6 py-4" aria-busy="true" aria-label="Loading usage">
        <Skeleton className="h-5 w-1/2" />
        <Skeleton className="h-24" />
        <Skeleton className="h-40" />
      </div>
    );
  if (usage.isError)
    return (
      <div role="alert" className="flex items-center gap-3 px-6 py-4 text-sm">
        {USAGE_TEXT.loadFailed}
        <Button variant="outline" size="sm" onClick={() => void usage.refetch()}>
          Retry
        </Button>
      </div>
    );

  // Counts, totals and limits cover the whole scope; only the run list is paged.
  const [first] = usage.data.pages;
  const { estimate, agentTime } = first;
  const runs = usage.data.pages.flatMap((page) => page.items);
  const states = [
    ['Complete', first.runs.complete],
    ['Partial', first.runs.partial],
    ['Unavailable', first.runs.unavailable],
    ['In progress', first.runs.inProgress],
    [USAGE_TEXT.notLinked, first.runs.notLinked],
  ] as const;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
      <div className="flex flex-col gap-5">
        <p className="text-sm">
          {first.collectedSince
            ? `Collected since ${formatUtcDate(first.collectedSince)}. ${USAGE_TEXT.sessionBasis}`
            : 'No session has been recorded for this project yet.'}
        </p>
        <dl
          aria-label="Sessions by state"
          className="grid grid-cols-2 gap-3 rounded-lg border p-4 sm:grid-cols-5"
        >
          {states.map(([label, count]) => (
            <div key={label}>
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="text-lg font-semibold tabular-nums">{count}</dd>
            </div>
          ))}
        </dl>
        <section aria-labelledby="usage-models">
          <h3 id="usage-models" className="mb-2 text-sm font-semibold">
            Recorded usage by model
          </h3>
          <UsageModelTable rows={first.models} label="Usage by model in this scope" />
          <p className="text-xs text-muted-foreground">
            {USAGE_TEXT.fullyPriced(estimate.runsFullyPriced, estimate.runsWithUsage)}
            {estimate.unpricedModels.length > 0 &&
              ` ${USAGE_TEXT.unpricedModels(estimate.unpricedModels)}`}
          </p>
          <PriceBasis snapshotDate={estimate.snapshotDate} />
        </section>
        <section aria-labelledby="usage-limits">
          <h3 id="usage-limits" className="mb-2 text-sm font-semibold">
            {USAGE_TEXT.limitsHeading}
          </h3>
          {first.limitations.length ? (
            <ul className="flex flex-col gap-1 text-sm">
              {first.limitations.map(({ code, runCount }) => (
                <li key={code}>
                  <span className="tabular-nums font-medium">
                    {plural(runCount, 'session', 'sessions')}
                  </span>{' '}
                  · {limitationSentence(code)}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">No limitation was recorded.</p>
          )}
        </section>
        <section aria-labelledby="usage-agent-time" className="flex flex-col gap-2">
          <div>
            <h3 id="usage-agent-time" className="text-sm font-semibold">
              {USAGE_TEXT.agentTimeHeading}
            </h3>
            <p className="text-xs text-muted-foreground">
              {USAGE_TEXT.phaseTimeBasis} {USAGE_TEXT.agentTimeNote}
            </p>
          </div>
          {agentTime.phaseCount === 0 ? (
            <p className="text-sm text-muted-foreground">{USAGE_TEXT.noPhases}</p>
          ) : (
            <>
              <AgentTimeSplit time={agentTime} />
              <p className="text-xs text-muted-foreground">
                {USAGE_TEXT.timeCoverage(agentTime.phasesWithTime, agentTime.phaseCount)}
              </p>
            </>
          )}
        </section>
        <section aria-labelledby="usage-runs">
          <h3 id="usage-runs" className="mb-2 text-sm font-semibold">
            Sessions <span className="font-normal text-muted-foreground">({first.total})</span>
          </h3>
          <ul className="flex flex-col gap-3" aria-label="Sessions">
            {runs.map((run) => (
              <li key={run.runId} className="rounded-md border p-3">
                <UsageRunSummary run={run} />
                {!run.linkedRootIds.length && (
                  <span className="mt-1 block text-xs text-muted-foreground">
                    {USAGE_TEXT.notLinked}
                  </span>
                )}
              </li>
            ))}
          </ul>
          {usage.hasNextPage && (
            <div className="mt-3 flex items-center justify-center gap-3 text-xs text-muted-foreground">
              Showing {runs.length} of {first.total}
              <Button
                variant="outline"
                size="sm"
                pending={usage.isFetchingNextPage}
                onClick={() => void usage.fetchNextPage()}
              >
                Load more
              </Button>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

export function AnalyticsUsagePanel({
  scope,
  extent,
  setExtent,
  open,
  onClose,
  onCloseAutoFocus,
}: {
  scope: AnalyticsScope;
  open: boolean;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
} & ExtentProps) {
  return (
    <AnalyticsDrawer
      open={open}
      title={USAGE_TEXT.drawerTitle}
      description={USAGE_TEXT.drawerDescription}
      onClose={onClose}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      {open && <UsageBody scope={scope} extent={extent} setExtent={setExtent} />}
    </AnalyticsDrawer>
  );
}
