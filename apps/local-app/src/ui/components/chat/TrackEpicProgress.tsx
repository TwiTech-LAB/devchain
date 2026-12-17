import { memo, useState, type RefObject } from 'react';
import { Anchor as PopoverAnchor } from '@radix-ui/react-popover';
import { ChevronDown, X } from 'lucide-react';
import { Button } from '@/ui/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/ui/components/ui/popover';
import type { TrackDetails, TrackEpicSummary } from '@/ui/lib/tracks';
import type { Agent } from '@/ui/lib/agents';
import { cn } from '@/ui/lib/utils';
import { useTrackOverlay } from './TrackOverlays';

type Status = Pick<TrackEpicSummary, 'statusId' | 'statusColor' | 'statusLabel' | 'statusPosition'>;
type Count = { status: Status; count: number };
type Progress = { counts: Count[]; hidden: number };
type TrackProgress = Progress & {
  id: string;
  name: string;
  parents: TrackEpicSummary[];
};

export function trackEpicProgress(tracks: TrackDetails[], items: TrackEpicSummary[]) {
  const byTrack = new Map<string | null, TrackProgress>();
  for (const { id, name } of [{ id: null, name: 'Main' }, ...tracks]) {
    byTrack.set(id, { id: id ?? 'main', name, parents: [], counts: [], hidden: 0 });
  }
  const statuses = new Map<string, Status>();
  for (const epic of items) {
    const scope = byTrack.get(epic.trackId);
    if (!scope) continue;
    scope.parents.push(epic);
    statuses.set(epic.statusId, epic);
  }
  const ordered = [...statuses.values()].sort((a, b) => a.statusPosition - b.statusPosition);
  const seen = new Set<string>();
  const outlined = new Set<string>();
  for (const status of ordered) {
    const color = status.statusColor.toLowerCase();
    if (seen.has(color)) outlined.add(status.statusId);
    seen.add(color);
  }

  const scopes = [...byTrack.values()];
  const combined = new Map<string, number>();
  for (const scope of scopes) {
    const totals = new Map<string, number>();
    for (const { statusId } of scope.parents) {
      totals.set(statusId, (totals.get(statusId) ?? 0) + 1);
    }
    for (const status of ordered) {
      const count = totals.get(status.statusId);
      if (!count) continue;
      scope.counts.push({ status, count });
      combined.set(status.statusId, (combined.get(status.statusId) ?? 0) + count);
    }
  }
  const total: Progress = { counts: [], hidden: 0 };
  for (const status of ordered) {
    const count = combined.get(status.statusId);
    if (count) total.counts.push({ status, count });
  }

  // Large totals must not squeeze the individual track rows.
  return {
    scopes,
    ordered,
    outlined,
    digits: layoutCounts(scopes),
    total,
    totalDigits: layoutCounts([total]),
  };
}

function layoutCounts(scopes: Progress[]) {
  // Slot zero sits next to the working-agent column, regardless of which statuses are present.
  const digits: number[] = [];
  for (const scope of scopes) {
    scope.counts.forEach(({ count }, index) => {
      const slot = scope.counts.length - index - 1;
      digits[slot] = Math.max(digits[slot] ?? 0, String(count).length);
    });
  }

  // In the 320px sidebar, 120px for counts leaves about 90px for the track name.
  // Allow 8px per digit, plus the 8px dot, 3px inner gap and 6px between pairs.
  for (const scope of scopes) {
    let width = 0;
    for (let slot = 0; slot < scope.counts.length; slot++) {
      const remaining = scope.counts.length - slot - 1;
      const next = width + 17 + digits[slot] * 8;
      const overflowWidth = remaining ? 6 + (1 + String(remaining).length) * 8 : 0;
      if (next + overflowWidth > 120) {
        scope.hidden = remaining + 1;
        break;
      }
      width = next;
    }
  }
  return digits;
}

export function describeEpicCounts(counts: Count[]): string {
  return counts.length
    ? counts.map(({ count, status }) => `${count} ${status.statusLabel}`).join(', ')
    : 'No parent epics';
}

function StatusDot({ status, outlined }: { status: Status; outlined: Set<string> }) {
  return (
    <span
      aria-hidden
      className="inline-block h-2 w-2 shrink-0 rounded-full ring-1 ring-foreground/40"
      style={
        outlined.has(status.statusId)
          ? {
              border: '2px solid',
              borderColor: status.statusColor,
              backgroundColor: 'hsl(var(--popover))',
            }
          : { backgroundColor: status.statusColor }
      }
    />
  );
}

export function EpicCounts({
  progress,
  digits,
  outlined,
}: {
  progress: Progress;
  digits: number[];
  outlined: Set<string>;
}) {
  const { counts, hidden } = progress;
  return (
    <span className="flex shrink-0 items-center justify-end gap-1.5 tabular-nums">
      {hidden > 0 && (
        <span className="text-muted-foreground" title={describeEpicCounts(counts.slice(0, hidden))}>
          +{hidden}
        </span>
      )}
      {counts.slice(hidden).map(({ status, count }, index, visible) => (
        <span
          key={status.statusId}
          className="inline-flex items-center gap-[3px]"
          title={`${status.statusLabel} · ${count} parent epic${count === 1 ? '' : 's'}`}
        >
          <StatusDot status={status} outlined={outlined} />
          <span className="text-right" style={{ width: `${digits[visible.length - 1 - index]}ch` }}>
            {count}
          </span>
        </span>
      ))}
    </span>
  );
}

type TrackPreview = Pick<TrackProgress, 'name' | 'parents'> & { agents?: Agent[] };

interface EpicPanelProps {
  anchor: RefObject<HTMLElement>;
  outlined: Set<string>;
  track?: TrackPreview;
  statuses: Status[];
  message?: string;
}

export function EpicPanel({ anchor, outlined, track, statuses, message }: EpicPanelProps) {
  const [open, setOpen] = useState(false);
  useTrackOverlay(open);
  const label = track ? `Show parent epics for ${track.name}` : 'Epic status key';
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          aria-label={label}
          title={label}
          className={cn(
            'focus-visible:ring-inset aria-expanded:bg-selected aria-expanded:text-selected-foreground',
            track
              ? 'group h-full w-7 shrink-0 px-0 text-muted-foreground'
              : 'h-7 px-2 text-xs underline decoration-dotted underline-offset-4',
          )}
        >
          {track ? (
            <ChevronDown aria-hidden size={15} className="group-aria-expanded:rotate-180" />
          ) : (
            'Epics'
          )}
        </Button>
      </PopoverTrigger>
      {/* Radix first registers the trigger as its anchor. Register the whole list after it. */}
      <PopoverAnchor virtualRef={anchor} />
      <PopoverContent
        side="top"
        align="center"
        sideOffset={6}
        collisionPadding={8}
        aria-label={track ? `${track.name} parent epics` : 'Parent epic statuses'}
        className="flex max-h-[min(14rem,var(--radix-popover-content-available-height))] w-[calc(var(--radix-popover-trigger-width)-1rem)] flex-col p-0 text-xs"
      >
        <div className="flex shrink-0 items-center gap-1.5 border-b py-1 pl-3 pr-1">
          <h4 className="truncate font-medium" title={track?.name}>
            {track?.name ?? 'Parent epic statuses'}
          </h4>
          {track && (
            <span className="shrink-0 text-muted-foreground">
              {track.parents.length} parent epic{track.parents.length === 1 ? '' : 's'}
            </span>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="ml-auto h-7 w-7 shrink-0"
            aria-label="Close"
            onClick={() => setOpen(false)}
          >
            <X size={14} aria-hidden />
          </Button>
        </div>
        <div
          tabIndex={0}
          className="min-h-0 overflow-y-auto overscroll-contain px-3 py-1 [overflow-wrap:anywhere] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {track ? (
            <ParentList {...track} outlined={outlined} />
          ) : (
            <StatusKey statuses={statuses} outlined={outlined} message={message} />
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function StatusKey({
  statuses,
  outlined,
  message,
}: Pick<EpicPanelProps, 'statuses' | 'outlined' | 'message'>) {
  if (message || !statuses.length) {
    return <p className="py-2 text-muted-foreground">{message ?? 'No parent epics'}</p>;
  }
  return (
    <ul>
      {statuses.map((status) => (
        <li key={status.statusId} className="flex items-center gap-2 py-1">
          <StatusDot status={status} outlined={outlined} />
          {status.statusLabel}
        </li>
      ))}
    </ul>
  );
}

const ParentList = memo(function ParentList({
  parents,
  agents,
  outlined,
}: TrackPreview & { outlined: Set<string> }) {
  const roster = new Map(agents?.map((agent) => [agent.id, agent]));
  function assignee(epic: TrackEpicSummary) {
    if (epic.agentId === null) return 'Unassigned';
    const agent = roster.get(epic.agentId);
    return agent?.trackId === epic.trackId ? agent.name : 'Unknown assignee';
  }
  return (
    <ul className="divide-y">
      {parents.map((epic) => (
        <li key={epic.id} className="space-y-1 py-1.5">
          <div className="font-medium">{epic.title}</div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
            <span className="inline-flex items-center gap-1 text-foreground">
              <StatusDot status={epic} outlined={outlined} />
              {epic.statusLabel}
            </span>
            <span>{assignee(epic)}</span>
            {epic.totalChildren > 0 && (
              <span className="ml-auto tabular-nums">
                {epic.doneChildren}/{epic.totalChildren} tasks done
              </span>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
});
