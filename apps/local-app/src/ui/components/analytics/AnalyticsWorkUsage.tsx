import { useQuery } from '@tanstack/react-query';
import { Button } from '@/ui/components/ui/button';
import { Skeleton } from '@/ui/components/ui/skeleton';
import { useAmbientBackend, useFetchFactory } from '@/ui/hooks/useFetchFactory';
import {
  analyticsQueries,
  shortEpicId,
  type AnalyticsTrack,
  type AnalyticsWorkUsageDto,
} from '@/ui/lib/analytics';
import {
  formatSpend,
  isEmptyAmount,
  measured,
  share,
  wholeOf,
  withUnit,
} from '@/ui/lib/analytics-quick';
import { USAGE_TEXT } from '@/ui/lib/analytics-usage-text';
import {
  AgentTimeSplit,
  EstimateValue,
  PriceBasis,
  UsageModelTable,
  UsageRunSummary,
  runTotals,
} from './AnalyticsUsageParts';

function PlacedUsage({ placed }: { placed: AnalyticsWorkUsageDto['placed'] }) {
  const { total, exact, estimated, original, corrections } = placed;
  if (isEmptyAmount(total))
    return <p className="text-sm text-muted-foreground">{USAGE_TEXT.placedNone}</p>;
  const placedWhole = wholeOf([exact, estimated], 'cost');
  const parts = [
    [USAGE_TEXT.placedTotal, total, null],
    [USAGE_TEXT.placedExact, exact, placedWhole],
    [USAGE_TEXT.placedEstimated, estimated, placedWhole],
    [USAGE_TEXT.placedCorrections, corrections, wholeOf([original, corrections], 'cost')],
  ] as const;
  return (
    <>
      <dl
        aria-label={USAGE_TEXT.placedHeading}
        className="grid grid-cols-2 gap-3 rounded-lg border p-3 sm:grid-cols-4"
      >
        {parts.map(([label, amount, whole]) => {
          const usd = measured(amount, 'cost');
          return (
            <div key={label}>
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="text-sm font-semibold tabular-nums">
                {formatSpend(usd, 'cost')}
                {usd !== null && !!whole && (
                  <span className="font-normal text-muted-foreground"> {share(usd, whole)}</span>
                )}
                <span className="block text-xs font-normal text-muted-foreground">
                  {withUnit(amount.tokens, 'tokens')}
                </span>
              </dd>
            </div>
          );
        })}
      </dl>
      {total.incomplete && <p className="text-xs font-medium">{USAGE_TEXT.incompleteAmount}</p>}
      <p className="text-xs text-muted-foreground">{USAGE_TEXT.placedNote}</p>
    </>
  );
}

/** Mounted only while the Usage tab is open, so it reads only then. */
export function AnalyticsWorkUsage({
  projectId,
  track,
  epicId,
  onOpenPhase,
}: {
  projectId: string;
  track: AnalyticsTrack;
  epicId: string;
  onOpenPhase: (rootId: string) => void;
}) {
  const fetchFn = useFetchFactory();
  const backend = useAmbientBackend();
  const usage = useQuery(analyticsQueries.workUsage(fetchFn, projectId, backend, track, epicId));

  if (usage.isPending)
    return (
      <div className="flex flex-col gap-2" aria-busy="true" aria-label="Loading usage">
        <Skeleton className="h-5 w-2/3" />
        <Skeleton className="h-24" />
      </div>
    );
  if (usage.isError)
    return (
      <div role="alert" className="flex items-center gap-3 text-sm">
        {USAGE_TEXT.loadFailed}
        <Button variant="outline" size="sm" onClick={() => void usage.refetch()}>
          Retry
        </Button>
      </div>
    );

  const { phaseOnly, totals, shared, estimate, agentTime, accepted, placed } = usage.data;

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm">{USAGE_TEXT.acceptance[accepted]}</p>
      <section aria-labelledby="phase-placed" className="flex flex-col gap-2">
        <h4 id="phase-placed" className="text-sm font-semibold">
          {USAGE_TEXT.placedHeading}
        </h4>
        <PlacedUsage placed={placed} />
        <PriceBasis snapshotDate={estimate.snapshotDate} />
      </section>
      <section aria-labelledby="phase-time" className="flex flex-col gap-2">
        <h4 id="phase-time" className="text-sm font-semibold">
          {USAGE_TEXT.agentTimeHeading}
        </h4>
        <p className="text-xs text-muted-foreground">
          {USAGE_TEXT.thisPhase} {USAGE_TEXT.agentTimeNote}
        </p>
        <AgentTimeSplit time={agentTime} />
      </section>
      {!phaseOnly.length && !shared.length && (
        <p className="text-sm text-muted-foreground">{USAGE_TEXT.phaseEmpty}</p>
      )}
      {phaseOnly.length > 0 && (
        <section aria-labelledby="phase-sessions" className="flex flex-col gap-3">
          <h4 id="phase-sessions" className="text-sm font-semibold">
            {USAGE_TEXT.phaseSessions}
          </h4>
          <UsageModelTable rows={totals} label="Usage by model" />
          <ul className="flex flex-col gap-3">
            {phaseOnly.map((run) => (
              <li key={run.runId} className="rounded-md border p-3">
                <UsageRunSummary run={run} />
              </li>
            ))}
          </ul>
        </section>
      )}
      {shared.length > 0 && (
        <section aria-labelledby="shared-sessions">
          <h4 id="shared-sessions" className="text-sm font-semibold">
            {USAGE_TEXT.sharedHeading}
          </h4>
          <p className="mb-2 text-xs text-muted-foreground">{USAGE_TEXT.sharedNote}</p>
          <ul className="flex flex-col gap-3">
            {shared.map((run) => (
              <li key={run.runId} className="flex flex-col gap-2 rounded-md border p-3">
                <UsageRunSummary run={run} />
                <div className="text-xs">
                  {USAGE_TEXT.sharedEstimate} <EstimateValue {...run.estimate} />
                </div>
                <UsageModelTable
                  rows={runTotals(run)}
                  label={`Usage of the session of ${run.agentName ?? 'an unknown agent'}`}
                />
                {run.otherPhaseIds.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                    Other phases:
                    {run.otherPhaseIds.map((rootId) => (
                      <Button
                        key={rootId}
                        variant="link"
                        size="sm"
                        className="h-auto p-0 font-mono text-xs"
                        aria-label={`Open phase ${shortEpicId(rootId)}`}
                        onClick={() => onOpenPhase(rootId)}
                      >
                        {shortEpicId(rootId)}
                      </Button>
                    ))}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
