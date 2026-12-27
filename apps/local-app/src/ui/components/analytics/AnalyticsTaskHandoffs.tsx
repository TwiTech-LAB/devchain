import { useMemo } from 'react';
import {
  CircleCheck,
  CircleDashed,
  CircleSlash,
  Forward,
  Undo2,
  type LucideIcon,
} from 'lucide-react';
import { TONE_CLASSES, type StatusTone } from '@/ui/lib/status-tone';
import { cn } from '@/ui/lib/utils';
import {
  formatElapsed,
  formatUtcTime,
  shortEpicId,
  type AnalyticsWorkDetailDto,
} from '@/ui/lib/analytics';
import { EpicReference } from './AnalyticsEpicReference';

type Detail = AnalyticsWorkDetailDto;
type Attempt = Detail['tasks'][number]['attempts'][number];

const OUTCOMES: Record<Attempt['outcome'], { label: string; tone: StatusTone; icon: LucideIcon }> =
  {
    accepted: { label: 'Accepted', tone: 'ok', icon: CircleCheck },
    returned: { label: 'Returned', tone: 'warn', icon: Undo2 },
    transferred: { label: 'Transferred', tone: 'neutral', icon: Forward },
    ended: { label: 'Ended', tone: 'neutral', icon: CircleSlash },
    open: { label: 'Open', tone: 'info', icon: CircleDashed },
  };

function Outcome({ outcome }: { outcome: Attempt['outcome'] }) {
  const { label, tone, icon: Icon } = OUTCOMES[outcome];
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium',
        TONE_CLASSES[tone],
      )}
    >
      <Icon aria-hidden className="h-3 w-3" />
      {label}
    </span>
  );
}

function WaitText({ attempt }: { attempt: Attempt }) {
  if (attempt.outcome === 'open') return <>still waiting</>;
  if (attempt.outcome === 'ended' || attempt.waitMs === null) return <>no decision</>;
  return <>{formatElapsed(attempt.waitMs)}</>;
}

export function AnalyticsTaskHandoffs({ detail }: { detail: Detail }) {
  const rows = useMemo(() => new Map(detail.evidence.map((row) => [row.id, row])), [detail]);
  const tasks = detail.tasks.filter((task) => task.attempts.length);
  if (!tasks.length)
    return (
      <p className="text-sm text-muted-foreground">
        No task was submitted for review in this phase.
      </p>
    );
  return (
    <ul className="flex flex-col gap-4" aria-label="Task handoffs">
      {tasks.map((task) => (
        <li key={task.taskId} className="rounded-md border p-3">
          <h4 className="text-sm font-semibold">
            <EpicReference epicId={task.taskId} title={task.title} deleted={task.title === null} />
          </h4>
          <ol
            className="mt-2 flex flex-col gap-2"
            aria-label={`Attempts of ${task.title ?? shortEpicId(task.taskId)}`}
          >
            {task.attempts.map((attempt) => {
              // An ended attempt has an end row (a deletion or an exit to another status), not a
              // decision. Its actor is not shown as a decider.
              const ended = attempt.outcome === 'ended';
              const decision = attempt.decisionRowId ? rows.get(attempt.decisionRowId) : undefined;
              const decider = decision?.actorName ?? 'Not recorded';
              return (
                <li key={attempt.number} className="text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">Attempt {attempt.number}</span>
                    <Outcome outcome={attempt.outcome} />
                  </div>
                  <div className="mt-1 text-muted-foreground">
                    Submitted{' '}
                    <time dateTime={attempt.submittedAt}>{formatUtcTime(attempt.submittedAt)}</time>{' '}
                    by {attempt.submitterName ?? 'unknown agent'}
                    {attempt.submitterRole && ` (${attempt.submitterRole})`} · configured model{' '}
                    {attempt.configuredModel ?? 'not recorded'}
                  </div>
                  {attempt.decidedAt && ended && (
                    <div className="text-muted-foreground">
                      Ended{' '}
                      <time dateTime={attempt.decidedAt}>{formatUtcTime(attempt.decidedAt)}</time>{' '}
                      without a decision
                    </div>
                  )}
                  {attempt.decidedAt && !ended && (
                    <div className="text-muted-foreground">
                      Decided{' '}
                      <time dateTime={attempt.decidedAt}>{formatUtcTime(attempt.decidedAt)}</time>{' '}
                      by {decider}
                    </div>
                  )}
                  <div className="text-muted-foreground">
                    Wait: <WaitText attempt={attempt} />
                  </div>
                </li>
              );
            })}
          </ol>
        </li>
      ))}
    </ul>
  );
}
