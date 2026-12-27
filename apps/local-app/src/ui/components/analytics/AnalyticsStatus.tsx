import { TONE_CLASSES, type StatusTone } from '@/ui/lib/status-tone';
import { cn } from '@/ui/lib/utils';
import type { AnalyticsWorkItemDto } from '@/ui/lib/analytics';

/** Values that match the status meaning or the state of an epic. */
export const ANALYTICS_STATES = [
  { value: 'active', label: 'In progress' },
  { value: 'review', label: 'Review' },
  { value: 'blocked', label: 'Blocked' },
  { value: 'todo', label: 'New' },
  { value: 'done', label: 'Done' },
  { value: 'removed', label: 'Removed' },
] as const;

const TONES: Partial<Record<AnalyticsWorkItemDto['statusMeaning'], StatusTone>> = {
  done: 'ok',
  active: 'running',
  review: 'info',
  blocked: 'warn',
};

export function StatusChip({
  item,
}: {
  item: Pick<AnalyticsWorkItemDto, 'deleted' | 'statusLabel' | 'statusMeaning'>;
}) {
  const label = item.deleted ? 'Removed' : (item.statusLabel ?? 'Unknown');
  const tone = item.deleted ? 'neutral' : (TONES[item.statusMeaning] ?? 'neutral');
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium',
        TONE_CLASSES[tone],
      )}
    >
      {label}
    </span>
  );
}
