import { useMemo, useState, type ReactNode } from 'react';
import {
  ArrowRightLeft,
  CheckCheck,
  CircleCheck,
  ChevronDown,
  Eye,
  GitPullRequestArrow,
  Layers,
  RefreshCcw,
  RotateCcw,
  Trash2,
  Undo2,
  type LucideIcon,
} from 'lucide-react';
import { cn } from '@/ui/lib/utils';
import {
  formatElapsed,
  formatUtcTime,
  plural,
  type AnalyticsWorkDetailDto,
} from '@/ui/lib/analytics';
import { EpicReference } from './AnalyticsEpicReference';
import { AnalyticsPhaseReviews } from './AnalyticsReviewParts';
import { AnalyticsTimelineRow } from './AnalyticsTimelineRow';

type Detail = AnalyticsWorkDetailDto;
type TimelineItem = Exclude<Detail['timeline'][number], { requestId: string }>;
type EvidenceRow = Detail['evidence'][number];
type Remediation = Detail['summary']['remediations'][number];

const LINK_STATES: Record<string, string> = {
  linked: 'Linked to original phase',
  detached: 'Link removed',
  retargeted: 'Link changed',
  source_deleted: 'Original phase deleted',
};

const FACTS: Record<string, string> = {
  epic_created: 'Created',
  epic_deleted: 'Removed from Board',
};

export function remediationLabel(number: number) {
  return number === 1 ? 'Initial remediation' : `Follow-up remediation ${number - 1}`;
}

/** Agent-time line for a deleted epic: only the settled time recorded at removal. */
export function settledTimeText(settledTimeMs: number | null | undefined) {
  return typeof settledTimeMs === 'number' ? formatElapsed(settledTimeMs) : 'unknown';
}

// Roles come from the recorded snapshot only; a name never stands in for a role.
function assignee(id: string | null, name: string | null, role: string | null) {
  if (!id) return 'unassigned';
  return `${name ?? 'unknown agent'} (${role ? `role ${role}` : 'role not recorded'})`;
}

function change(row: EvidenceRow) {
  const parts: string[] = [];
  if (FACTS[row.fact]) parts.push(FACTS[row.fact]);
  if (row.fromStatusLabel !== row.toStatusLabel)
    parts.push(`Status ${row.fromStatusLabel ?? 'none'} → ${row.toStatusLabel ?? 'none'}`);
  if (row.fromAgentId !== row.toAgentId)
    parts.push(
      `Assignee ${assignee(row.fromAgentId, row.fromAgentName, row.fromAgentRole)} → ${assignee(
        row.toAgentId,
        row.toAgentName,
        row.toAgentRole,
      )}`,
    );
  return parts.join(' · ') || 'No status or assignee change';
}

function actor(row: EvidenceRow) {
  if (row.actorType === null && row.actorName === null) return 'Actor not recorded';
  const name = row.actorName ?? (row.actorType === 'guest' ? 'Guest' : 'Unknown agent');
  const details = [
    row.actorRole && `role ${row.actorRole}`,
    row.actorModel && `configured model ${row.actorModel}`,
  ].filter(Boolean);
  return details.length ? `${name} · ${details.join(' · ')}` : name;
}

function Evidence({ rows }: { rows: EvidenceRow[] }) {
  return (
    <ul className="mt-2 flex flex-col gap-2 border-l-2 border-border pl-3">
      {rows.map((row) => (
        <li key={row.id} className="text-xs">
          <div className="font-medium text-foreground">
            <time dateTime={row.occurredAt}>{formatUtcTime(row.occurredAt)}</time> · {change(row)}
          </div>
          <div className="text-muted-foreground">{actor(row)}</div>
          <div className="font-mono text-muted-foreground">
            Row <span className="select-all">{row.id}</span>
          </div>
        </li>
      ))}
    </ul>
  );
}

interface ItemView {
  icon: LucideIcon;
  title: string;
  detail: ReactNode;
}

function view(
  item: TimelineItem,
  detail: Detail,
  titles: ReadonlyMap<string, string | null>,
): ItemView {
  const { header, summary } = detail;
  const task = (
    <EpicReference epicId={item.epicId} title={titles.get(item.epicId) ?? null} deleted={false} />
  );
  switch (item.type) {
    case 'created':
      return {
        icon: Layers,
        title: 'Created',
        detail: plural(header.taskCount, 'task', 'tasks'),
      };
    case 'task_returned':
      return { icon: Undo2, title: 'Task returned', detail: <>Before acceptance · {task}</> };
    case 'task_reopened':
      return { icon: RotateCcw, title: 'Task reopened', detail: <>After Done · {task}</> };
    case 'all_tasks_completed': {
      const remediation = summary.remediations.find((r) => r.epicId === item.epicId);
      return {
        icon: CheckCheck,
        title: remediation
          ? `All tasks of ${remediationLabel(remediation.number).toLowerCase()} completed`
          : 'All tasks completed',
        detail: plural(item.rowIds.length, 'task', 'tasks'),
      };
    }
    case 'entered_review':
      return { icon: Eye, title: 'Entered review', detail: 'Status moved to review' };
    case 'remediation': {
      const remediation = item as TimelineItem & Remediation;
      return {
        icon: remediation.number === 1 ? GitPullRequestArrow : RefreshCcw,
        title: remediationLabel(remediation.number),
        detail: (
          <>
            <EpicReference
              epicId={remediation.epicId}
              title={remediation.title}
              deleted={remediation.deleted}
            />{' '}
            · {plural(remediation.taskCount, 'task', 'tasks')}
            {!remediation.deleted && remediation.linkState && (
              <> · {LINK_STATES[remediation.linkState] ?? remediation.linkState}</>
            )}
            {remediation.deleted && (
              <span className="block">
                Agent time (estimate) at removal · this epic and its tasks only:{' '}
                {settledTimeText(remediation.settledTimeMs)}
              </span>
            )}
          </>
        ),
      };
    }
    case 'completed':
      // Each completion shows its own time since creation. The summary holds the current total.
      return {
        icon: CircleCheck,
        title: 'Completed',
        detail: header.createdAt
          ? `${formatElapsed(Date.parse(item.occurredAt) - Date.parse(header.createdAt))} elapsed`
          : null,
      };
    case 'removed':
      return { icon: Trash2, title: 'Removed from Board', detail: 'The epic was deleted' };
    default:
      return { icon: ArrowRightLeft, title: 'Change', detail: '' };
  }
}

export function AnalyticsTimeline({ detail }: { detail: Detail }) {
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const rows = useMemo(() => new Map(detail.evidence.map((row) => [row.id, row])), [detail]);
  const titles = useMemo(
    () => new Map(detail.tasks.map((task) => [task.taskId, task.title])),
    [detail],
  );
  const work = useMemo(
    () => detail.timeline.filter((item): item is TimelineItem => !('requestId' in item)),
    [detail],
  );
  const toggle = (index: number) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });

  return (
    <div className="flex flex-col gap-4">
      <ol className="flex flex-col" aria-label="Timeline">
        {work.map((item, index) => {
          const { icon: Icon, title, detail: line } = view(item, detail, titles);
          const open = expanded.has(index);
          const evidenceId = `analytics-evidence-${index}`;
          return (
            <AnalyticsTimelineRow
              key={`${item.type}-${index}`}
              icon={Icon}
              title={title}
              at={item.occurredAt}
              detail={line}
            >
              <button
                type="button"
                aria-expanded={open}
                aria-controls={open ? evidenceId : undefined}
                onClick={() => toggle(index)}
                className="mt-1 inline-flex items-center gap-1 rounded-sm text-xs text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ChevronDown
                  aria-hidden
                  className={cn('h-3 w-3 transition-transform', open && 'rotate-180')}
                />
                {open ? 'Hide evidence' : 'Show evidence'}
                <span className="sr-only"> for {title}</span>
              </button>
              {open && (
                <div id={evidenceId}>
                  <Evidence
                    rows={item.rowIds.flatMap((id) => {
                      const row = rows.get(id);
                      return row ? [row] : [];
                    })}
                  />
                </div>
              )}
            </AnalyticsTimelineRow>
          );
        })}
      </ol>
      <AnalyticsPhaseReviews detail={detail} />
      <p className="rounded-md bg-muted p-3 text-xs text-muted-foreground">
        Follow-up counts come from linked epics. A review round can cover more than one epic.
      </p>
    </div>
  );
}
