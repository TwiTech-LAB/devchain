import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { formatUtcTime } from '@/ui/lib/analytics';

export function AnalyticsTimelineRow({
  icon: Icon,
  title,
  at,
  detail,
  children,
}: {
  icon: LucideIcon;
  title: string;
  /** Null when the event has no recorded time. */
  at: string | null;
  detail?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li className="relative flex gap-3 pb-4 last:pb-0">
      <span
        aria-hidden
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border bg-muted"
      >
        <Icon className="h-4 w-4 text-muted-foreground" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-start justify-between gap-2">
          <span className="text-sm font-semibold">{title}</span>
          {at && (
            <time dateTime={at} className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {formatUtcTime(at)}
            </time>
          )}
        </div>
        <div className="text-xs text-muted-foreground">{detail}</div>
        {children}
      </div>
    </li>
  );
}
