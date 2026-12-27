import type { ReactNode } from 'react';
import { limitationSentence } from '@/ui/lib/analytics-usage-text';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/ui/components/ui/tooltip';
import type { NativeChildrenUsage } from '@/modules/session-reader/dtos/unified-session.types';

/** "incl. N sub-agents", or null when no child was located. */
export function subAgentHint(children: NativeChildrenUsage | undefined): string | null {
  if (!children || children.count <= 0) return null;
  return `incl. ${children.count} sub-agent${children.count === 1 ? '' : 's'}`;
}

/** The live Session view counts only readable sub-agents, so these gaps exclude usage there. */
const SESSION_SENTENCES: Record<string, string> = {
  child_unreadable: 'A sub-agent transcript could not be read; its usage is not included.',
  child_unlocated:
    'A sub-agent transcript was not found, or more than one matched; its usage is not included.',
};

export function partialSentences(children: NativeChildrenUsage | undefined): string[] {
  if (children?.state !== 'partial') return [];
  return children.limitations.map((code) => SESSION_SENTENCES[code] ?? limitationSentence(code));
}

/** The hint and "partial" texts that the plain-text form shows, in display order. */
export function nativeChildrenLabels(children: NativeChildrenUsage | undefined): string[] {
  if (!children) return [];
  const hint = subAgentHint(children);
  return [hint, children.state === 'partial' ? 'partial' : null].filter(
    (part): part is string => !!part,
  );
}

function HintFrame({
  nativeChildren,
  partial,
}: {
  nativeChildren: NativeChildrenUsage;
  partial: ReactNode;
}) {
  const hint = subAgentHint(nativeChildren);
  return (
    <span className="inline-flex items-center gap-1" data-testid="native-children-hint">
      {hint && <span>{hint}</span>}
      {partial}
    </span>
  );
}

/** Hint and partial label as plain text, for a parent that owns the tooltip (the chip). */
export function NativeChildrenText({ nativeChildren }: { nativeChildren: NativeChildrenUsage }) {
  return (
    <HintFrame
      nativeChildren={nativeChildren}
      partial={
        nativeChildren.state === 'partial' && (
          <span className="text-status-warn" data-testid="native-children-partial">
            partial
          </span>
        )
      }
    />
  );
}

/** Hint with a focusable "partial" label whose tooltip lists the gaps. */
export function NativeChildrenHint({ nativeChildren }: { nativeChildren: NativeChildrenUsage }) {
  const gaps = partialSentences(nativeChildren);
  return (
    <HintFrame
      nativeChildren={nativeChildren}
      partial={
        gaps.length > 0 && (
          <TooltipProvider delayDuration={300}>
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  tabIndex={0}
                  className="cursor-help rounded text-status-warn underline decoration-dotted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  data-testid="native-children-partial"
                >
                  partial
                </span>
              </TooltipTrigger>
              <TooltipContent className="max-w-72 p-2 text-xs">
                <ul className="space-y-0.5" data-testid="native-children-gaps">
                  {gaps.map((sentence) => (
                    <li key={sentence}>{sentence}</li>
                  ))}
                </ul>
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        )
      }
    />
  );
}
