import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, GitFork } from 'lucide-react';
import { Button } from '@/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/ui/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@/ui/components/ui/dropdown-menu';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { useFormDialog } from '@/ui/hooks/useFormDialog';
import type { UseChatSessionControlsResult } from '@/ui/hooks/useChatSessionControls';
import { SessionApiError } from '@/ui/lib/http-json';
import {
  trackForkAvailability,
  type TrackForkSource,
  type TrackForkRequest,
} from '@/ui/lib/tracks';
import { SessionForkAction } from './SessionBar';
import { TrackFields } from './ChatTrackPicker';

// LAN HTTP pages can use getRandomValues but lack secure-context randomUUID.
function fallbackRequestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

interface Props {
  source: TrackForkSource;
  disabledReason?: string;
  pending: boolean;
  onFork: (trigger?: HTMLButtonElement | null) => void;
  onTrackFork: UseChatSessionControlsResult['handleTrackFork'];
  onDestination: (trackId: string, agentId: string) => void;
  onOverlayChange: (open: boolean) => void;
}

export function MainForkMenu({
  source,
  disabledReason,
  pending,
  onFork,
  onTrackFork,
  onDestination,
  onOverlayChange,
}: Props) {
  const fetchFn = useFetchFactory();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const dialog = useFormDialog({ createValues: () => ({ name: '', baseBranch: '' }) });
  const [request, setRequest] = useState<TrackForkRequest | null>(null);
  const [failure, setFailure] = useState<{ message: string; blocked: boolean } | null>(null);
  const submitting = useRef(false);
  const availability = useQuery({
    ...trackForkAvailability(fetchFn, source),
    enabled: open && !disabledReason && !pending,
  });
  const reason = disabledReason ?? availabilityReason();
  const overlay = open || dialog.isOpen;
  useLayoutEffect(() => {
    onOverlayChange(overlay);
    return () => onOverlayChange(false);
  }, [overlay, onOverlayChange]);

  function availabilityReason() {
    if (availability.isFetching) return 'Checking availability…';
    if (availability.isError) return 'Unable to check availability.';
    if (availability.data?.available) return undefined;
    if (availability.data?.reason === 'SESSION_BUSY')
      return 'Wait until the agent completes its turn.';
    return 'This conversation cannot be copied to a track.';
  }

  function openReplacement() {
    onFork(trigger.current);
  }

  function openDialog() {
    setRequest(null);
    setFailure(null);
    dialog.openCreate();
  }

  function returnFocus(event: Event) {
    event.preventDefault();
    trigger.current?.focus();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const { name, baseBranch } = dialog.values;
    if (submitting.current || pending || failure?.blocked || disabledReason || !name.trim()) return;
    submitting.current = true;
    setFailure(null);
    try {
      const input = request ?? {
        ...source,
        name: name.trim(),
        baseBranch: baseBranch || undefined,
        requestId: crypto.randomUUID?.() ?? fallbackRequestId(),
      };
      setRequest(input);
      const result = await onTrackFork(input, () => !!trigger.current);
      // The bar is keyed by the live source. Navigation unmounts its trigger.
      if (!result || !trigger.current) return;
      if (result === 'inactive') {
        setFailure({
          blocked: true,
          message: 'The forked session stopped or changed. Open the track to review its sessions.',
        });
        return;
      }
      onDestination(result.track.id, result.copiedAgentId);
    } catch (error) {
      const details = error instanceof SessionApiError ? error.payload?.details : undefined;
      if (
        !request &&
        error instanceof SessionApiError &&
        error.status < 500 &&
        !error.hasCode('TRACK_FORK_INCOMPLETE')
      )
        setRequest(null);
      const message =
        error instanceof Error
          ? error.message
          : 'Unable to fork. Retry to check the original request.';
      setFailure({
        blocked: details?.retryable === false,
        message:
          details?.reason === 'SESSION_BUSY'
            ? 'Wait until the agent completes its turn, then retry.'
            : message,
      });
    } finally {
      submitting.current = false;
    }
  }

  if (disabledReason && !overlay)
    return (
      <SessionForkAction onFork={onFork} disabledReason={disabledReason} pendingAction={null} />
    );
  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            ref={trigger}
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 shrink-0 gap-1.5 px-2 py-0 text-xs"
            disabled={pending || !!disabledReason}
            pending={pending}
          >
            {!pending && <GitFork className="h-3.5 w-3.5" aria-hidden />} Fork{' '}
            <ChevronDown className="h-3 w-3" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="start">
          <DropdownMenuItem onSelect={openReplacement} disabled={pending || !!disabledReason}>
            Fork session
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={openDialog} disabled={pending || !!reason}>
            Fork into new track
          </DropdownMenuItem>
          {reason && (
            <p role="status" className="max-w-56 px-2 py-1 text-xs text-muted-foreground">
              {reason}
            </p>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={dialog.isOpen} onOpenChange={pending ? undefined : dialog.onOpenChange}>
        <DialogContent onCloseAutoFocus={returnFocus}>
          <DialogHeader>
            <DialogTitle>Fork into new track</DialogTitle>
            <DialogDescription>
              Continue this conversation in a new worktree while Main stays running. The worktree
              starts from the selected branch’s latest commit. Uncommitted changes stay on Main.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={submit} className="space-y-4">
            <TrackFields
              projectId={source.projectId}
              dialog={dialog}
              disabled={!!request || pending}
            />
            {(failure?.message || disabledReason) && (
              <p role="alert" className="text-sm text-destructive">
                {failure?.message || disabledReason}
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={pending} onClick={dialog.close}>
                Cancel
              </Button>
              <Button
                type="submit"
                pending={pending}
                disabled={
                  !dialog.values.name.trim() || pending || failure?.blocked || !!disabledReason
                }
              >
                {request && !pending ? 'Retry' : 'Fork into new track'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
