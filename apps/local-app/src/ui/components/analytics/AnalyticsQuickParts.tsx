import type { ReactElement, ReactNode } from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ui/components/ui/tooltip';
import { providerDisplayName } from '@/ui/components/project/wizard/providerDisplay';
import { formatSpend, modelLabel, share, type SpendMeasure } from '@/ui/lib/analytics-quick';
import { cn } from '@/ui/lib/utils';

export function modelName(provider: string | null, model: string | null) {
  const name = modelLabel(model);
  return provider ? `${name} (${providerDisplayName(provider)})` : name;
}

/**
 * The hover box of one mark. It also opens when the mark gets keyboard focus. A mark as wide as the
 * page has no room beside it: open its box at the bottom.
 */
export function HoverBox({
  children,
  box,
  side = 'right',
}: {
  children: ReactElement;
  box: ReactNode;
  side?: 'right' | 'bottom';
}) {
  return (
    <Tooltip disableHoverableContent>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent
        side={side}
        align={side === 'right' ? 'start' : 'center'}
        collisionPadding={8}
        className="pointer-events-none w-64 space-y-1.5 p-3 text-xs"
      >
        {box}
      </TooltipContent>
    </Tooltip>
  );
}

export function BoxTitle({ name, value }: { name: string; value: string }) {
  return (
    <div className="flex justify-between gap-3 font-semibold">
      <span>{name}</span>
      <span className="tabular-nums">{value}</span>
    </div>
  );
}

export function BoxRow({
  fill,
  name,
  value,
  whole,
  measure,
  highlighted,
}: {
  fill: string;
  name: string;
  value: number | null;
  whole: number | null;
  measure: SpendMeasure;
  highlighted?: boolean;
}) {
  return (
    <div
      data-highlighted={highlighted || undefined}
      className={cn(
        '-mx-1.5 flex items-center gap-2 rounded px-1.5 py-0.5 tabular-nums',
        highlighted && 'bg-selected font-semibold text-selected-foreground',
      )}
    >
      <span aria-hidden className={cn('h-2.5 w-2.5 shrink-0 rounded-sm', fill)} />
      <span className="min-w-0 flex-1">{name}</span>
      <span>{formatSpend(value, measure)}</span>
      <span className="w-9 text-right font-normal text-muted-foreground">
        {value === null || !whole ? '' : share(value, whole)}
      </span>
    </div>
  );
}

export function Swatch({ fill, children }: { fill: string; children: ReactNode }) {
  return (
    <span className="flex items-center gap-1.5">
      <span aria-hidden className={cn('h-2.5 w-2.5 shrink-0 rounded-sm', fill)} />
      {children}
    </span>
  );
}

export function TabHeading({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <h2 className="text-lg font-semibold leading-snug">{title}</h2>
      <p className="mt-0.5 text-[13px] text-muted-foreground">{children}</p>
    </div>
  );
}
