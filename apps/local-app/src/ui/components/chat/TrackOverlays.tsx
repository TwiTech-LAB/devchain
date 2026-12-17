import {
  createContext,
  useContext,
  useLayoutEffect,
  useState,
  type Dispatch,
  type KeyboardEvent,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { Portal as TooltipPortal } from '@radix-ui/react-tooltip';
import { Button, type ButtonProps } from '@/ui/components/ui/button';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/ui/components/ui/tooltip';
import { cn } from '@/ui/lib/utils';

const TrackOverlays = createContext<Dispatch<SetStateAction<number>> | null>(null);

export function TrackOverlayProvider({
  children,
  onOpenChange,
}: {
  children: ReactNode;
  onOpenChange?: (open: boolean) => void;
}) {
  const [count, setCount] = useState(0);
  const open = count > 0;
  useLayoutEffect(() => {
    if (!open || !onOpenChange) return;
    onOpenChange(true);
    return () => onOpenChange(false);
  }, [open, onOpenChange]);

  return <TrackOverlays.Provider value={setCount}>{children}</TrackOverlays.Provider>;
}

// A switch can unmount a surface without Radix ever calling onOpenChange(false).
export function useTrackOverlay(open: boolean) {
  const setCount = useContext(TrackOverlays);
  useLayoutEffect(() => {
    if (!open || !setCount) return;
    setCount((count) => count + 1);
    return () => setCount((count) => count - 1);
  }, [open, setCount]);
}

// Focus can reach a dialog before Radix has registered it as the top Escape layer.
// Its document capture handler prevents default once it owns the key.
export function dismissOnEscape(onOpenChange: (open: boolean) => void) {
  return (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      event.key !== 'Escape' ||
      event.defaultPrevented ||
      !event.currentTarget.contains(event.target as Node)
    )
      return;
    event.preventDefault();
    onOpenChange(false);
  };
}

export function TrackAction({
  label,
  className,
  disabled,
  ...props
}: ButtonProps & { label: string }) {
  const [open, setOpen] = useState(false);
  useTrackOverlay(open);
  const button = (
    <Button
      type="button"
      variant="outline"
      size="icon"
      aria-label={label}
      className={cn('h-7 w-7 shrink-0', className)}
      disabled={disabled}
      {...props}
    />
  );
  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip open={open} onOpenChange={setOpen}>
        <TooltipTrigger asChild>
          {disabled ? (
            <span
              tabIndex={0}
              aria-label={label}
              className="inline-flex rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            >
              {button}
            </span>
          ) : (
            button
          )}
        </TooltipTrigger>
        <TooltipPortal>
          <TooltipContent
            className="max-w-xs break-all text-xs"
            // Hover leaves focus in xterm. Stop the key during capture without cancelling Radix dismissal.
            onEscapeKeyDown={(event) => event.stopPropagation()}
          >
            {label}
          </TooltipContent>
        </TooltipPortal>
      </Tooltip>
    </TooltipProvider>
  );
}
