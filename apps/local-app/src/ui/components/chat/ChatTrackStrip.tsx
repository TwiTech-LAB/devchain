import { useId, useState, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  FilePenLine,
  GitMerge,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/ui/components/ui/popover';
import { Button } from '@/ui/components/ui/button';
import { Checkbox } from '@/ui/components/ui/checkbox';
import { Label } from '@/ui/components/ui/label';
import { ConfirmDialog } from '@/ui/components/shared/ConfirmDialog';
import { useConfirmDialog } from '@/ui/hooks/useFormDialog';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { SessionApiError } from '@/ui/lib/http-json';
import { getErrorMessage, useToastHelpers } from '@/ui/lib/toast-helpers';
import {
  mergeTrack,
  removeTrack,
  restoreTrack,
  retryTrack,
  sendTrackConflictBrief,
  tracksQueryKeys,
  type MainGitStatus,
  type TrackDetails,
  type TrackMergeResult,
} from '@/ui/lib/tracks';
import { DropdownMenuItem } from '@/ui/components/ui/dropdown-menu';
import { dismissOnEscape, useTrackOverlay } from './TrackOverlays';
import { ProtectedTrackFiles, TrackMergeOutcome, trackFilePaths } from './TrackMergeOutcome';

const statusLabels = {
  creating: 'Creating…',
  failed: 'Failed',
  removing: 'Removing…',
};

const discardRefusals = new Set(['WORKTREE_DIRTY', 'MERGE_IN_PROGRESS', 'WORKTREE_LOCAL_ENV']);

/** The result of the removal that a merge ran, when it ran one. */
function removalOutcome(result: TrackMergeResult | undefined) {
  return result && 'removal' in result ? result.removal?.outcome : undefined;
}

function CountsPopover({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  useTrackOverlay(open);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      {children}
    </Popover>
  );
}

export function TrackCounts({ track }: { track: TrackDetails | MainGitStatus }) {
  const main = 'comparisonBranch' in track;
  const noTarget = main && !track.comparisonBranch;
  const counts = [
    {
      label: 'Commits ahead',
      unit: 'ahead',
      value: noTarget ? null : track.ahead,
      Icon: ArrowUp,
      color: 'text-primary',
    },
    {
      label: 'Commits behind',
      unit: 'behind',
      value: noTarget ? null : track.behind,
      Icon: ArrowDown,
      color: 'text-muted-foreground',
    },
    {
      label: 'Uncommitted files',
      unit: track.uncommittedFileCount === 1 ? 'file' : 'files',
      value: track.uncommittedFileCount,
      Icon: FilePenLine,
      color: 'text-status-warn',
    },
  ];
  const visible = counts.filter(({ value }) => value !== 0 && (!main || value !== null));
  if (!visible.length) return null;

  const branches = main
    ? [{ label: 'Current branch', value: track.branch ?? 'Detached HEAD' }]
    : [
        { label: 'Track branch', value: track.branch },
        { label: 'Base branch', value: track.baseBranch },
      ];
  if (main && track.comparisonBranch) {
    branches.push({ label: 'Compared with', value: track.comparisonBranch });
  }
  const branchSummary = branches.map(({ label, value }) => `${label} ${value}`).join('. ');
  const summary = visible
    .map(({ label, value }) => `${label} ${value ?? 'unavailable'}`)
    .join(', ');

  return (
    <CountsPopover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          className="h-auto min-h-6 w-full flex-wrap justify-start gap-x-3 px-1 py-0.5 text-xs tabular-nums"
          aria-label={`Git details. ${summary}. ${branchSummary}`}
        >
          {visible.map(({ label, value, unit, Icon, color }) => (
            <span key={label} className="inline-flex items-center gap-1">
              <Icon
                size={14}
                aria-hidden
                className={value === null ? 'text-muted-foreground' : color}
              />
              {value ?? '—'} <span className="font-normal text-muted-foreground">{unit}</span>
            </span>
          ))}
          <ChevronDown size={14} aria-hidden className="text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        aria-label="Git details"
        className="max-h-[var(--radix-popover-content-available-height)] max-w-[calc(100vw-1rem)] overflow-y-auto text-sm"
      >
        <h3 className="mb-2 font-semibold">Git details</h3>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 tabular-nums">
          {branches.map(({ label, value }) => (
            <div key={label} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="break-all text-right font-mono">{value}</dd>
            </div>
          ))}
          {counts.map(({ label, value }) => (
            <div key={label} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="text-right">{value ?? 'Unavailable'}</dd>
            </div>
          ))}
        </dl>
      </PopoverContent>
    </CountsPopover>
  );
}

export function ChatTrackStrip({
  track,
  renderMenu,
  returnToActions,
}: {
  track: TrackDetails;
  renderMenu: (items: ReactNode) => ReactNode;
  returnToActions?: (event: Event) => void;
}) {
  const { projectId, id: trackId } = track;
  const checkboxId = useId();
  const fetchFn = useFetchFactory();
  const queryClient = useQueryClient();
  const { showSuccess, showError } = useToastHelpers();
  const mergeDialog = useConfirmDialog<TrackDetails>();
  const removeDialog = useConfirmDialog<{ refusal?: SessionApiError }>();
  const [removeAfterMerge, setRemoveAfterMerge] = useState(true);

  useTrackOverlay(mergeDialog.isOpen || removeDialog.isOpen);

  async function refreshTracks(removed = false) {
    const queryKey = tracksQueryKeys.list(projectId);
    if (removed) {
      const summaryKey = tracksQueryKeys.epicSummary(projectId);
      await Promise.all([
        queryClient.cancelQueries({ queryKey }),
        queryClient.cancelQueries({ queryKey: summaryKey }),
      ]);
      queryClient.setQueryData<TrackDetails[]>(queryKey, (tracks) =>
        tracks?.filter((item) => item.id !== trackId),
      );
      void queryClient.invalidateQueries({ queryKey: summaryKey });
    }
    await queryClient.invalidateQueries({ queryKey });
  }

  const merge = useMutation({
    mutationFn: (head: string) => mergeTrack(fetchFn, projectId, trackId, head, removeAfterMerge),
    onSuccess: (result) => {
      if (removalOutcome(result) === 'removed') {
        showSuccess({
          title:
            result.outcome === 'merged' ? `Merged into ${result.baseBranch}` : 'Nothing to merge',
          description: `Removed ${track.name}.`,
        });
      }
    },
    onError: (error) =>
      showError({
        title: 'Unable to merge track',
        description: getErrorMessage(error, 'Merge failed'),
      }),
    onSettled: (result) => refreshTracks(removalOutcome(result) === 'removed'),
  });

  const remove = useMutation({
    mutationFn: (discard: boolean) => removeTrack(fetchFn, projectId, trackId, discard),
    onSuccess: async () => {
      showSuccess({
        title: `Removed ${track.name}`,
        description: 'The branch is still available in Git.',
      });
      removeDialog.close();
      await refreshTracks(true);
    },
    onError: (error, discard) => {
      if (
        !discard &&
        error instanceof SessionApiError &&
        discardRefusals.has(error.payload?.code ?? '')
      ) {
        removeDialog.open({ refusal: error });
        return;
      }
      showError({
        title: 'Unable to remove track',
        description: getErrorMessage(error, 'Removal failed'),
      });
    },
  });

  const conflictBrief = useMutation({
    mutationFn: async () => {
      const delivery = await sendTrackConflictBrief(fetchFn, projectId, trackId);
      if (delivery.status !== 'queued' && delivery.status !== 'delivered') {
        const errors = delivery.results.flatMap(({ error }) => (error ? [error] : []));
        throw new Error(errors.join('\n') || 'Delivery could not be confirmed.');
      }
      return delivery.status;
    },
    onSuccess: (status) =>
      showSuccess({
        title: status === 'queued' ? 'Conflict brief queued' : 'Conflict brief sent',
        description: track.ownerCopy?.name ?? track.name,
      }),
    onError: (error) =>
      showError({
        title: 'Unable to send conflict brief',
        description: getErrorMessage(error, 'Delivery failed'),
      }),
  });

  const recover = useMutation({
    mutationFn: async (action: 'restore' | 'retry') =>
      action === 'restore'
        ? restoreTrack(fetchFn, projectId, trackId)
        : retryTrack(fetchFn, projectId, trackId),
    onSuccess: (_, action) => {
      showSuccess({
        title: action === 'restore' ? 'Checkout restored' : 'Track is ready',
        description: track.name,
      });
    },
    onError: (error, action) => {
      showError({
        title: action === 'restore' ? 'Unable to restore checkout' : 'Unable to retry track',
        description: getErrorMessage(error, 'Track recovery failed'),
      });
    },
    onSettled: () => refreshTracks(),
  });

  const active = track.status === 'active';
  const needsCheckout = track.checkoutState === 'missing' || track.checkoutState === 'unregistered';
  const restoreAvailable = active && (track.setupIncomplete || needsCheckout);
  const canMerge =
    active &&
    Boolean(track.headSha) &&
    (track.checkoutState === 'clean' || track.checkoutState === 'dirty');
  const mergePending = merge.isPending || conflictBrief.isPending;
  const busy = mergePending || remove.isPending || recover.isPending;
  const onMergeOpenChange = mergePending ? () => undefined : mergeDialog.onOpenChange;
  const onRemoveOpenChange = remove.isPending ? () => undefined : removeDialog.onOpenChange;
  const mergeResult = merge.data;
  const outcome = mergeResult?.outcome;
  // The server checks the current preview before sending either kind of brief.
  const sendBrief =
    (outcome === 'conflicts' || outcome === 'merge_in_progress') && !conflictBrief.isSuccess;
  const reviewAgain = outcome === 'head_mismatch';
  const showRemove = outcome === 'nothing_to_merge' || removalOutcome(mergeResult) === 'failed';
  const refusal = removeDialog.target?.refusal;
  const mergeTitle = `Merge into ${track.baseBranch}`;
  let mergeConfirmText = mergeTitle;
  if (mergeResult) {
    mergeConfirmText = 'Close';
    if (sendBrief)
      mergeConfirmText = track.ownerCopy
        ? `Send to ${track.ownerCopy.name}`
        : 'Send conflict brief';
    if (reviewAgain) mergeConfirmText = 'Review current head';
    if (showRemove) mergeConfirmText = 'Remove';
  }

  function openMerge() {
    merge.reset();
    conflictBrief.reset();
    setRemoveAfterMerge(true);
    mergeDialog.open(track);
  }

  function openRemove() {
    mergeDialog.close();
    remove.reset();
    removeDialog.open({});
  }

  function confirmMerge() {
    if (busy) return;
    if (sendBrief) {
      if (track.ownerCopy) conflictBrief.mutate();
    } else if (reviewAgain) {
      if (canMerge) {
        merge.reset();
        mergeDialog.open(track);
      }
    } else if (showRemove) {
      openRemove();
    } else if (mergeResult) {
      mergeDialog.close();
    } else if (canMerge && mergeDialog.target?.headSha) {
      merge.mutate(mergeDialog.target.headSha);
    }
  }

  let recovery: { action: 'restore' | 'retry'; label: string } | undefined;
  if (restoreAvailable) {
    recovery = { action: 'restore', label: recover.isPending ? 'Restoring…' : 'Restore' };
  } else if (track.status === 'failed') {
    recovery = { action: 'retry', label: recover.isPending ? 'Retrying…' : 'Retry' };
  }
  let warning: string | undefined;
  if (track.status !== 'active') warning = statusLabels[track.status];
  else if (track.checkoutState === 'missing') warning = 'The track checkout is missing.';
  else if (track.checkoutState === 'unregistered')
    warning = `Move the unregistered folder at ${track.checkoutPath} away before restoring.`;
  else if (track.checkoutState === 'wrong_branch') warning = `Checkout is not on ${track.branch}.`;
  else if (track.checkoutState === 'unknown') warning = 'Checkout status unavailable.';
  else if (!track.headSha) warning = 'Track head unavailable.';

  return (
    <>
      {renderMenu(
        <>
          {active && !needsCheckout && (
            <DropdownMenuItem disabled={!canMerge || busy} onSelect={openMerge}>
              <GitMerge className="mr-2 h-4 w-4 shrink-0" aria-hidden />
              <span className="min-w-0 [overflow-wrap:anywhere]">{mergeTitle}…</span>
            </DropdownMenuItem>
          )}
          {(active || track.status === 'failed') && (
            <DropdownMenuItem
              disabled={busy}
              onSelect={openRemove}
              className="text-destructive focus:text-destructive"
            >
              <Trash2 className="mr-2 h-4 w-4" aria-hidden />
              Remove track…
            </DropdownMenuItem>
          )}
        </>,
      )}
      {active && !needsCheckout && <TrackCounts track={track} />}
      {(warning || restoreAvailable) && (
        <div className="flex w-full items-center gap-1 text-xs">
          {(active || track.status === 'failed') && (
            <TriangleAlert className="h-4 w-4 shrink-0 text-status-warn" aria-hidden />
          )}
          <div role="status" className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            {warning}
            {active && track.setupIncomplete && (
              <p>Checkout setup did not finish. Select Restore to try again.</p>
            )}
          </div>
          {recovery && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2 text-xs text-foreground"
              disabled={busy}
              onClick={() => recover.mutate(recovery.action)}
            >
              {recovery.label}
            </Button>
          )}
        </div>
      )}
      {!!track.savedFolders?.length && (
        <div className="w-full text-xs text-muted-foreground">
          <p>Saved track folders</p>
          <ul aria-label="Saved track folders" className="max-h-28 overflow-y-auto">
            {track.savedFolders.map((folder) => (
              <li key={folder} className="break-all font-mono">
                {folder}
              </li>
            ))}
          </ul>
        </div>
      )}

      <ConfirmDialog
        wrapText
        onCloseAutoFocus={returnToActions}
        open={mergeDialog.isOpen}
        onOpenChange={onMergeOpenChange}
        onKeyDown={dismissOnEscape(onMergeOpenChange)}
        title={mergeTitle}
        description={
          mergeResult ? (
            track.name
          ) : (
            <>
              Reviewed track head <code className="break-all">{mergeDialog.target?.headSha}</code>
              <span className="mt-1 block">
                If the base branch has advanced, DevChain will update the track and merge the
                combined code without rerunning tests.
              </span>
            </>
          )
        }
        closeOnConfirm={false}
        cancelText={
          mergeResult ? (sendBrief || reviewAgain || showRemove ? 'Close' : null) : 'Cancel'
        }
        confirmText={mergeConfirmText}
        variant={!mergeResult && removeAfterMerge ? 'destructive' : 'default'}
        loading={mergePending}
        confirmDisabled={sendBrief ? !track.ownerCopy : (!mergeResult || reviewAgain) && !canMerge}
        onConfirm={confirmMerge}
      >
        {mergeResult ? (
          <TrackMergeOutcome result={mergeResult} track={track} />
        ) : (
          <div className="flex items-center gap-2">
            <Checkbox
              id={checkboxId}
              checked={removeAfterMerge}
              disabled={merge.isPending}
              onCheckedChange={(checked) => setRemoveAfterMerge(checked === true)}
            />
            <Label htmlFor={checkboxId}>Remove track after merge</Label>
          </div>
        )}
        {merge.error && (
          <p role="alert" className="text-sm text-destructive">
            {merge.error.message}
          </p>
        )}
        {conflictBrief.error && (
          <p role="alert" className="text-sm text-destructive">
            {conflictBrief.error.message}
          </p>
        )}
        {conflictBrief.isSuccess && (
          <p role="status" className="text-sm">
            {conflictBrief.data === 'queued' ? 'Conflict brief queued.' : 'Conflict brief sent.'}
          </p>
        )}
      </ConfirmDialog>

      <ConfirmDialog
        wrapText
        onCloseAutoFocus={returnToActions}
        open={removeDialog.isOpen}
        onOpenChange={onRemoveOpenChange}
        onKeyDown={dismissOnEscape(onRemoveOpenChange)}
        title={refusal ? `Discard changes and remove ${track.name}?` : `Remove ${track.name}?`}
        description={
          refusal
            ? 'This permanently discards uncommitted changes, unfinished merges, and differing local environment files in the checkout.'
            : 'This stops track sessions and removes the checkout, agents, and teams. The Git branch is kept and its epics move to Main.'
        }
        closeOnConfirm={false}
        confirmText={refusal ? 'Discard and remove' : 'Remove'}
        variant="destructive"
        loading={remove.isPending}
        onConfirm={() => {
          if (!busy) remove.mutate(Boolean(refusal));
        }}
      >
        {refusal && (
          <div className="space-y-2 text-sm">
            <p>{refusal.message}</p>
            <ProtectedTrackFiles
              files={trackFilePaths(refusal.payload?.details?.files)}
              differingEnvFiles={refusal.payload?.details?.differingEnvFiles}
            />
          </div>
        )}
        {remove.error && remove.error !== refusal && (
          <p role="alert" className="text-sm text-destructive">
            {remove.error.message}
          </p>
        )}
      </ConfirmDialog>
    </>
  );
}
