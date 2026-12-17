import { useId, type ReactNode, type Ref } from 'react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '@/ui/lib/utils';
import { Switch } from '@/ui/components/ui/switch';
import { TONE_CLASSES, type StatusTone } from '@/ui/lib/status-tone';

export interface AccessCardStatus {
  label: string;
  tone: StatusTone;
}

export function MethodStatus({ status }: { status: AccessCardStatus }) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 text-xs font-medium',
        TONE_CLASSES[status.tone],
        'bg-transparent',
      )}
    >
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" />
      {status.label}
    </span>
  );
}

interface AccessCardProps {
  title: string;
  headingRef?: Ref<HTMLHeadingElement>;
  description?: ReactNode;
  icon?: LucideIcon;
  status?: AccessCardStatus;
  toggle?: {
    ref?: Ref<HTMLButtonElement>;
    checked: boolean;
    disabled: boolean;
    disabledReason?: string | null;
    onCheckedChange?: (checked: boolean) => void;
  };
  children?: ReactNode;
}

export function AccessCard({
  title,
  headingRef,
  description,
  icon: Icon,
  status,
  toggle,
  children,
}: AccessCardProps) {
  const titleId = useId();
  const descriptionId = useId();
  const reasonId = useId();
  let describedBy = description ? descriptionId : undefined;
  if (toggle?.disabledReason) describedBy = reasonId;

  return (
    <section aria-labelledby={titleId} className="min-w-0 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h2
              ref={headingRef}
              tabIndex={headingRef ? -1 : undefined}
              id={titleId}
              className="flex items-center gap-2 text-xl font-semibold"
            >
              {Icon && <Icon aria-hidden className="h-5 w-5 shrink-0" />}
              {title}
            </h2>
            {status && <MethodStatus status={status} />}
          </div>
          {description && (
            <p id={descriptionId} className="text-sm text-muted-foreground">
              {description}
            </p>
          )}
          {toggle?.disabledReason && (
            <p id={reasonId} className="text-sm text-muted-foreground">
              {toggle.disabledReason}
            </p>
          )}
        </div>
        {toggle && (
          <Switch
            ref={toggle.ref}
            className="mt-1"
            aria-labelledby={titleId}
            aria-describedby={describedBy}
            checked={toggle.checked}
            disabled={toggle.disabled || Boolean(toggle.disabledReason)}
            onCheckedChange={toggle.onCheckedChange}
          />
        )}
      </div>
      {children}
    </section>
  );
}
