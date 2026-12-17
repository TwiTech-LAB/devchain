import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronRight, Copy, Eye, EyeOff, type LucideIcon } from 'lucide-react';
import { Button } from '@/ui/components/ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/ui/components/ui/collapsible';

export function Disclosure({
  title,
  icon: Icon,
  summary,
  children,
  consumeOpenRequest,
}: {
  title: string;
  icon?: LucideIcon;
  summary?: ReactNode;
  children: ReactNode;
  consumeOpenRequest?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);

  // The public URL can disappear during publication. Consume only once the trigger exists.
  useEffect(() => {
    if (!consumeOpenRequest || !trigger.current) return;
    setOpen(true);
    trigger.current.focus();
    consumeOpenRequest();
  }, [consumeOpenRequest]);

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="border-t first:border-0">
      <CollapsibleTrigger
        ref={trigger}
        className="group flex w-full items-center gap-2 rounded-sm py-3 text-left text-sm font-semibold hover:text-primary focus-visible:ring-2 focus-visible:ring-ring"
      >
        {Icon && <Icon aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />}
        <span className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-1">
          {title}
          {summary && <span className="font-normal text-muted-foreground">{summary}</span>}
        </span>
        <ChevronRight
          className="h-4 w-4 shrink-0 text-muted-foreground group-data-[state=open]:-rotate-90"
          aria-hidden
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-3 pb-4">{children}</CollapsibleContent>
    </Collapsible>
  );
}

interface CopyFieldProps {
  value: string;
  kind: 'URL' | 'token' | 'app URL';
  publicUrl?: boolean;
}

export function shortPublicUrl(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' || url.protocol === 'http:') return `${url.origin}/…/mcp`;
  } catch {
    // An invalid address must never fall back to displaying the raw link.
  }
  return '…/mcp';
}

function endpointText(value: string) {
  const origin = value.match(/^https?:\/\/[^/?#]+/i)?.[0];
  if (!origin || origin.length === value.length) return value;
  return (
    <>
      {origin}
      <wbr />
      {value.slice(origin.length)}
    </>
  );
}

export function CopyField(props: CopyFieldProps) {
  return <CopyValue key={props.publicUrl ? props.value : props.kind} {...props} />;
}

function CopyValue({ value, kind, publicUrl }: CopyFieldProps) {
  const [revealed, setRevealed] = useState(false);
  const masked = publicUrl && !revealed;
  const [feedback, setFeedback] = useState<'copied' | 'manual'>();
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback('copied');
    } catch {
      setFeedback('manual');
    }
  }
  const Icon = feedback === 'copied' ? Check : Copy;
  const Visibility = revealed ? EyeOff : Eye;
  const toggleLabel = revealed ? 'Hide URL' : 'Reveal URL';
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-[1_1_14rem] items-center rounded-md border bg-muted">
          <code
            translate="no"
            tabIndex={masked ? undefined : 0}
            className={`min-w-0 flex-1 rounded-md px-3 py-2 text-sm [overflow-wrap:anywhere] [word-break:normal] focus-visible:ring-2 focus-visible:ring-ring ${masked ? 'select-none' : 'select-all'}`}
          >
            {kind === 'token' ? value : endpointText(masked ? shortPublicUrl(value) : value)}
          </code>
          {publicUrl && (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-9 w-9 shrink-0"
              aria-label={toggleLabel}
              title={toggleLabel}
              onClick={() => setRevealed(!revealed)}
            >
              <Visibility aria-hidden className="h-4 w-4" />
            </Button>
          )}
        </div>
        <Button type="button" size="sm" variant="outline" className="gap-2" onClick={copy}>
          <Icon aria-hidden className="h-4 w-4" />
          Copy {kind}
        </Button>
      </div>
      <p role="status" className="text-sm text-muted-foreground">
        {feedback === 'copied' && `${kind.charAt(0).toUpperCase()}${kind.slice(1)} copied.`}
        {feedback === 'manual' &&
          (masked
            ? 'Reveal the URL to copy it manually.'
            : `Select and copy the ${kind} manually.`)}
      </p>
    </div>
  );
}
