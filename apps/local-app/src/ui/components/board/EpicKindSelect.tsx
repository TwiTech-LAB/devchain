import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/ui/components/ui/select';
import type { EpicKind } from '@/modules/storage/models/domain.models';
import type { Epic } from './types';

export type { EpicKind };
export const kindLabels = {
  phase: 'Phase',
  remediation: 'Remediation',
  backlog: 'Backlog',
  general: 'General',
} satisfies Record<EpicKind, string>;

export function EpicKindSelect({
  value,
  onChange,
  creating,
  disabled,
}: {
  value?: Epic['kind'];
  onChange: (kind: EpicKind | undefined) => void;
  creating?: boolean;
  disabled?: boolean;
}) {
  return (
    <Select
      value={value ?? 'none'}
      disabled={disabled}
      onValueChange={(next) => onChange(next === 'none' ? undefined : (next as EpicKind))}
    >
      <SelectTrigger
        id={creating ? 'epic-type' : undefined}
        aria-label="Type"
        className={creating ? undefined : 'h-7 w-auto gap-2 text-xs'}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {(creating || !value) && (
          <SelectItem value="none" disabled={!creating}>
            Unclassified
          </SelectItem>
        )}
        {Object.entries(kindLabels).map(
          ([kind, label]) =>
            (creating || kind !== 'remediation') && (
              <SelectItem key={kind} value={kind}>
                {label}
              </SelectItem>
            ),
        )}
      </SelectContent>
    </Select>
  );
}
