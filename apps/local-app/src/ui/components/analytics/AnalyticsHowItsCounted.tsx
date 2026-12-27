import { CircleHelp } from 'lucide-react';
import { Button } from '@/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/ui/components/ui/dialog';
import { formatUtcDate, type AnalyticsSpendDto } from '@/ui/lib/analytics';

const DEFINITIONS = [
  {
    title: 'Total cost and tokens',
    text: 'All usage on the days of the period. Cost is an estimate at list prices, not a bill. Tokens are input, output and cache.',
  },
  {
    title: 'Epic in the list',
    text: 'A Phase or General epic that was created or finished in the period, with its whole usage, also from other days. Finished means moved to Done and not reopened.',
  },
  {
    title: 'Average per finished epic',
    text: 'The whole cost of the finished epics, divided by their number. It is not the total of the period divided by the epics.',
  },
  {
    title: 'Exact and estimated',
    text: 'A session that worked only on one epic counts there exactly. Any other session is divided over its epics by agent time. This is an estimate.',
  },
  {
    title: 'Corrections',
    text: 'The usage on the remediation epics of an epic. The rest is the first delivery.',
  },
  {
    title: 'Coding model of a task',
    text: 'The model with the most output in the session that submitted the task first. Spend per task is the building usage of that model divided by its tasks, not the cost of one task.',
  },
  {
    title: 'Not on an epic in the list',
    text: 'Usage of the period without an epic, on a Backlog epic, or on an epic that is not in the list.',
  },
] as const;

const LIMITS = [
  'A direct fix without a remediation epic counts as first delivery. Reviews shows it as a correction round when agents record it.',
  'The split assumes that a session uses tokens evenly over its active time.',
  'When members of a team work at the same time, DevChain keeps the time of the longest one only.',
  'Elapsed time is wall-clock time from creation. It is not agent time.',
] as const;

export function AnalyticsHowItsCounted({ coverage }: { coverage?: AnalyticsSpendDto['coverage'] }) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="link" size="sm" className="h-9 gap-1 px-1">
          <CircleHelp aria-hidden className="h-4 w-4" />
          How it’s counted
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>How it’s counted</DialogTitle>
          <DialogDescription>
            The period covers whole days in UTC. Its total is the usage on those days. The list
            holds the epics that were created or finished on them.
          </DialogDescription>
        </DialogHeader>
        {coverage && (
          <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 rounded-md bg-muted p-3 text-sm">
            <dt className="text-muted-foreground">Collected since</dt>
            <dd className="text-right">{formatUtcDate(coverage.collectedSince)}</dd>
            <dt className="text-muted-foreground">Recorded changes</dt>
            <dd className="text-right tabular-nums">{coverage.rowCount}</dd>
            <dt className="text-muted-foreground">Unclassified epics in this period</dt>
            <dd className="text-right tabular-nums">{coverage.unclassified}</dd>
            <dt className="text-muted-foreground">Changes with missing actor details</dt>
            <dd className="text-right tabular-nums">{coverage.missingActorDetails}</dd>
            <dt className="text-muted-foreground">Changes by an unknown role</dt>
            <dd className="text-right tabular-nums">{coverage.unknownRoles}</dd>
          </dl>
        )}
        <section aria-labelledby="analytics-definitions">
          <h3 id="analytics-definitions" className="mb-2 text-sm font-semibold">
            Definitions
          </h3>
          <dl className="flex flex-col gap-2 text-sm">
            {DEFINITIONS.map((definition) => (
              <div key={definition.title}>
                <dt className="font-medium">{definition.title}</dt>
                <dd className="text-muted-foreground">{definition.text}</dd>
              </div>
            ))}
          </dl>
        </section>
        <section aria-labelledby="analytics-limits">
          <h3 id="analytics-limits" className="mb-2 text-sm font-semibold">
            Limits
          </h3>
          <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
            {LIMITS.map((limit) => (
              <li key={limit}>{limit}</li>
            ))}
          </ul>
        </section>
      </DialogContent>
    </Dialog>
  );
}
