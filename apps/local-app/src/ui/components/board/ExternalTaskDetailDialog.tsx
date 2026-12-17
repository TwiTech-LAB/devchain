import { useCallback, useEffect, useRef, useState, type ChangeEvent, type ReactNode } from 'react';
import { ExternalLink, Loader2 } from 'lucide-react';
import { Link } from 'react-router-dom';
import type {
  ExternalTaskDetail,
  ExternalTaskLinkStateSummary,
} from '@/modules/external-integrations/models/external-provider.models';
import { ExternalTaskCommentsPanel } from '@/ui/components/board/ExternalTaskCommentsPanel';
import { ExternalTaskSubtasksPanel } from '@/ui/components/board/ExternalTaskSubtasksPanel';
import { ExternalTaskTimeTracking } from '@/ui/components/board/ExternalTaskTimeTracking';
import { Alert, AlertDescription, AlertTitle } from '@/ui/components/ui/alert';
import { Button } from '@/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/ui/components/ui/dialog';
import { Label } from '@/ui/components/ui/label';
import type { LinkedTaskComment } from '@/ui/hooks/board/useLinkedTaskComment';
import { useExternalTaskController } from '@/ui/hooks/board/useExternalTaskController';
import { useExternalTaskTimeEntries } from '@/ui/hooks/board/useExternalTaskTimeEntries';
import { useExternalRichDescriptionEdit } from '@/ui/hooks/board/useExternalRichDescriptionEdit';
import { ExternalTaskRichDescription } from '@/ui/components/board/ExternalTaskRichDescription';
import type { ExternalBoardProvider } from '@/ui/lib/external-board';
import {
  externalBoardProviderLabel,
  externalTaskStatusOptionLabel,
  safeExternalTaskUrl,
} from '@/ui/lib/external-board';
import type { IntegrationConnectionEpoch } from '@/ui/lib/integration-connections';
import { getErrorMessage } from '@/ui/lib/toast-helpers';

export interface ExternalTaskDetailDialogProps {
  provider: ExternalBoardProvider;
  projectId: string | null;
  taskId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreateDevChainTask?: (detail: ExternalTaskDetail) => void;
  enabled?: boolean;
  connectionEpoch: IntegrationConnectionEpoch | null;
  /** Selected-project link attribution from the Board batch-link lookup. */
  projectLink?: ExternalTaskLinkStateSummary | null;
  /**
   * When set, this dialog is the DevChain linked-task workspace: detail,
   * comments, composer, and actions stay hidden until the loaded task links
   * to exactly this Epic, so a replaced connection cannot expose another
   * account's task that merely reuses the remote ID. It also turns the
   * dialog into a non-modal route window that must coexist with body-level
   * floating terminals.
   */
  expectedLinkedEpicId?: string | null;
  /**
   * Rendered as the route window's top bar — hosts the DevChain/provider
   * view switcher on the linked-task route. Ordinary modal task dialogs
   * pass nothing.
   */
  routeWindowNav?: ReactNode;
  linkedComment?: LinkedTaskComment;
  /** Focus target when this dialog closes; defaults to the heading fallback. */
  returnFocusTo?: () => HTMLElement | null;
  /**
   * Receives the dialog's Import return-focus resolver: the Create button when
   * present, otherwise the heading. The page passes it to the nested Import
   * dialog so closing Import refocuses this dialog's real origin.
   */
  onImportFocusTargetReady?: (resolve: (() => HTMLElement | null) | null) => void;
}

function supports(detail: ExternalTaskDetail, action: string): boolean {
  return detail.actions.some((capability) => capability.action === action && capability.supported);
}

function currentStatusOptionValue(detail: ExternalTaskDetail): string {
  return `current-status:${detail.status.remoteId ?? detail.status.name}`;
}

/** `add_comment` is absent on purpose: its success is announced by the comments panel. */
function mutationSuccessLabel(action: string | undefined): string | null {
  if (action === 'change_status') return 'Status updated.';
  return null;
}

function taskDialogDescription(
  providerLabel: string,
  detail: ExternalTaskDetail | undefined,
  identityMismatch: boolean,
): string {
  if (identityMismatch) return `${providerLabel} · Linked task unavailable`;
  if (detail) return `${providerLabel} · ${detail.remoteKey} · ${detail.location.workAreaName}`;
  return `${providerLabel} · Loading task detail`;
}

export function ExternalTaskDetailDialog({
  provider,
  projectId,
  taskId,
  open,
  onOpenChange,
  onCreateDevChainTask,
  enabled = true,
  connectionEpoch,
  projectLink = null,
  expectedLinkedEpicId,
  routeWindowNav,
  linkedComment,
  returnFocusTo,
  onImportFocusTargetReady,
}: ExternalTaskDetailDialogProps) {
  const controller = useExternalTaskController(provider, taskId, {
    enabled: enabled && open,
    connectionEpoch,
    projectId,
    expectedLinkedEpicId,
    linkedComment,
  });
  const detail = enabled ? controller.detail.data : undefined;
  const linkedEpicId = detail?.linkState.linked ? (detail.linkState.epicId ?? null) : null;
  const timeWriteScope = `${projectId ?? ''}:${provider}:${connectionEpoch ?? ''}:${taskId ?? ''}`;
  const [historyDisclosure, setHistoryDisclosure] = useState({
    scope: timeWriteScope,
    open: false,
  });
  const historyOpen = historyDisclosure.scope === timeWriteScope && historyDisclosure.open;
  const handleHistoryOpenChange = useCallback(
    (historyIsOpen: boolean) => {
      setHistoryDisclosure({ scope: timeWriteScope, open: historyIsOpen });
    },
    [timeWriteScope],
  );
  const timeTrackingEnabled = Boolean(detail && supports(detail, 'log_time'));
  const timeEntries = useExternalTaskTimeEntries(provider, taskId, {
    enabled: enabled && open,
    historyOpen,
    connectionEpoch,
    projectId,
    remoteScopeKey: detail?.location.scopeKey ?? null,
    identityAccepted: controller.identityAccepted,
    timeTrackingEnabled,
  });
  const richEdit = useExternalRichDescriptionEdit(provider, connectionEpoch, taskId, {
    enabled: enabled && open && controller.identityAccepted,
    projectId,
  });
  const sourceUrl = detail ? safeExternalTaskUrl(provider, detail.webUrl) : null;
  const createButtonRef = useRef<HTMLButtonElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  useEffect(() => {
    if (!onImportFocusTargetReady) return;
    onImportFocusTargetReady(() => createButtonRef.current ?? headingRef.current);
    return () => onImportFocusTargetReady(null);
  }, [onImportFocusTargetReady]);
  const [status, setStatus] = useState('');

  const { reset: resetTaskMutation } = controller.mutation;
  useEffect(() => {
    setStatus('');
    resetTaskMutation();
  }, [taskId, resetTaskMutation]);

  useEffect(() => {
    setStatus('');
  }, [detail?.status.name, detail?.status.remoteId]);

  const handleStatusChange = (event: ChangeEvent<HTMLSelectElement>) => {
    const nextStatus = event.target.value;
    if (!detail || !nextStatus || controller.mutation.isPending) return;
    const selected = detail.allowedStatuses.find(
      (candidate) => candidate.actionValue === nextStatus,
    );
    if (!selected) return;
    setStatus(nextStatus);
    controller.mutation.mutate(
      {
        action: 'change_status',
        input: { status: selected.actionValue },
      },
      {
        onError: () => setStatus(''),
      },
    );
  };

  const handleCreate = () => {
    if (detail) onCreateDevChainTask?.(detail);
  };

  const successMessage = mutationSuccessLabel(controller.mutation.data?.action);
  const providerLabel = externalBoardProviderLabel(provider);
  const isRouteWindow = expectedLinkedEpicId != null;
  // Escape closes the route window only when the keypress targets this
  // window's content; focus that lives in a body-level terminal or header
  // must keep the window open, and Radix still routes nested dialogs (the
  // highest layer) ahead of this guard.
  const routeWindowContentRef = useRef<HTMLDivElement | null>(null);
  const guardRouteWindowEscape = (event: KeyboardEvent) => {
    const content = routeWindowContentRef.current;
    if (content && event.target instanceof Node && content.contains(event.target)) return;
    event.preventDefault();
  };
  let devChainAction: ReactNode = null;
  const projectAttributedLink = projectLink?.linked && projectLink.epicId ? projectLink : null;
  if (expectedLinkedEpicId == null && projectAttributedLink) {
    devChainAction = (
      <div className="flex flex-wrap items-center justify-end gap-2 text-sm">
        <span className="text-muted-foreground">
          DevChain project: {projectAttributedLink.projectName ?? 'Unknown'}
        </span>
        <Button asChild variant="outline" size="sm">
          <Link to={`/epics/${projectAttributedLink.epicId}`}>Open linked DevChain task</Link>
        </Button>
      </div>
    );
  } else if (expectedLinkedEpicId == null && detail?.linkState.linked && detail.linkState.epicId) {
    devChainAction = (
      <Button asChild variant="outline" size="sm">
        <Link to={`/epics/${detail.linkState.epicId}`}>Open linked DevChain task</Link>
      </Button>
    );
  } else if (expectedLinkedEpicId == null && detail) {
    devChainAction = (
      <Button
        type="button"
        size="sm"
        onClick={handleCreate}
        disabled={!onCreateDevChainTask}
        ref={createButtonRef}
      >
        Create DevChain task
      </Button>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} modal={!isRouteWindow}>
      <DialogContent
        ref={isRouteWindow ? routeWindowContentRef : undefined}
        className="flex h-[calc(100vh-2rem)] w-[calc(100vw-2rem)] max-w-none flex-col gap-0 overflow-hidden bg-background p-0 supports-[height:100dvh]:h-[calc(100dvh-2rem)] sm:rounded-lg"
        onCloseAutoFocus={(event) => {
          // Prefer the owner's Kanban focus target; fall back to this dialog's
          // heading so focus never lands on document.body.
          const target = returnFocusTo?.() ?? headingRef.current;
          if (target) {
            event.preventDefault();
            target.focus();
          }
        }}
        // The route window has no overlay or modal focus trap: body-level
        // surfaces can take focus without dismissing it. Radix still loops
        // Tab navigation within the window.
        onInteractOutside={isRouteWindow ? (event) => event.preventDefault() : undefined}
        onEscapeKeyDown={isRouteWindow ? guardRouteWindowEscape : undefined}
      >
        {routeWindowNav ? (
          <div className="flex flex-none items-center border-b bg-muted/40 px-5 py-2">
            {routeWindowNav}
          </div>
        ) : null}
        <DialogHeader className="grid flex-none gap-4 space-y-0 border-b bg-card p-5 pr-14 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start">
          <div className="min-w-0">
            {/* The fallback ref keeps the last attached node: on unmount React
                nulls refs before Radix runs onCloseAutoFocus, and the heading
                must stay resolvable through the close lifecycle. */}
            <DialogTitle
              className="break-words text-balance"
              tabIndex={-1}
              ref={(node) => {
                if (node) headingRef.current = node;
              }}
            >
              {detail?.title ?? 'Remote task'}
            </DialogTitle>
            <DialogDescription className="break-words">
              {taskDialogDescription(providerLabel, detail, controller.identityMismatch)}
            </DialogDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:justify-end">
            {sourceUrl ? (
              <Button asChild type="button" variant="outline" size="sm">
                <a href={sourceUrl} target="_blank" rel="noreferrer">
                  Open in source <ExternalLink className="ml-1 h-3.5 w-3.5" aria-hidden="true" />
                </a>
              </Button>
            ) : null}
            {/* The linked workspace already sits on the expected Epic's own
                context, so devChainAction is intentionally empty there. */}
            {devChainAction}
          </div>
        </DialogHeader>

        {detail ? (
          <section
            className="flex-none border-b bg-muted/40 px-5 py-4"
            aria-labelledby="external-task-details-heading"
          >
            <h3 id="external-task-details-heading" className="sr-only">
              Task details
            </h3>
            <dl className="grid grid-cols-1 gap-4 text-sm sm:grid-cols-3 sm:gap-6">
              <div className="min-w-0 space-y-1.5">
                <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {supports(detail, 'change_status') && detail.allowedStatuses.length > 0 ? (
                    <Label
                      htmlFor="external-task-status"
                      className="text-xs font-medium uppercase tracking-wide"
                    >
                      Status
                    </Label>
                  ) : (
                    'Status'
                  )}
                </dt>
                <dd className="min-w-0">
                  {supports(detail, 'change_status') && detail.allowedStatuses.length > 0 ? (
                    <select
                      id="external-task-status"
                      name="status"
                      autoComplete="off"
                      value={status || currentStatusOptionValue(detail)}
                      onChange={handleStatusChange}
                      disabled={controller.mutation.isPending}
                      aria-busy={controller.mutation.isPending}
                      className="flex h-9 w-full min-w-0 rounded-md border border-input bg-background px-3 py-1.5 text-sm font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-wait disabled:opacity-70"
                    >
                      <option value={currentStatusOptionValue(detail)} disabled>
                        {detail.status.name}
                      </option>
                      {detail.allowedStatuses.map((candidate) => (
                        <option key={candidate.actionValue} value={candidate.actionValue}>
                          {externalTaskStatusOptionLabel(candidate)}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span className="inline-flex max-w-full break-words rounded-full border bg-background px-2.5 py-1 text-xs font-medium">
                      {detail.status.name}
                    </span>
                  )}
                </dd>
              </div>
              <div className="min-w-0 space-y-1.5">
                <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  Priority
                </dt>
                <dd className="break-words font-medium text-foreground">
                  {detail.priority?.name ?? 'None'}
                </dd>
              </div>
              <div className="min-w-0 space-y-1.5">
                <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  Due
                </dt>
                <dd className="break-words font-medium text-foreground">
                  {detail.dueAt ? new Date(detail.dueAt).toLocaleString() : 'None'}
                </dd>
              </div>
            </dl>
          </section>
        ) : null}

        <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto lg:grid-cols-[minmax(0,7fr)_minmax(0,3fr)] lg:overflow-hidden">
          <div className="min-w-0 space-y-6 p-5 lg:min-h-0 lg:overflow-y-auto lg:overscroll-contain">
            {controller.detail.isLoading ? (
              <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading task detail
              </div>
            ) : null}

            {controller.detail.isError ? (
              <Alert variant="destructive">
                <AlertTitle>Task detail unavailable</AlertTitle>
                <AlertDescription>
                  {getErrorMessage(controller.detail.error, 'Task detail could not be loaded.')}
                  {isRouteWindow && controller.detail.isEnabled && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="ml-2"
                      disabled={controller.detail.fetchStatus !== 'idle'}
                      onClick={() => void controller.detail.refetch({ cancelRefetch: false })}
                    >
                      Retry
                    </Button>
                  )}
                </AlertDescription>
              </Alert>
            ) : null}

            {controller.identityMismatch && expectedLinkedEpicId != null ? (
              <Alert variant="destructive">
                <AlertTitle>Linked task unavailable for the current connection</AlertTitle>
                <AlertDescription>
                  <p>The remote task is not linked to the expected DevChain task.</p>
                </AlertDescription>
              </Alert>
            ) : null}

            {detail ? (
              <>
                <ExternalTaskRichDescription
                  detail={detail}
                  controller={richEdit}
                  provider={provider}
                  webUrl={detail.webUrl}
                  identityAccepted={controller.identityAccepted}
                />

                <ExternalTaskSubtasksPanel
                  provider={provider}
                  projectId={projectId}
                  subtasks={detail.subtasks}
                  subtasksTruncated={detail.subtasksTruncated}
                  connectionEpoch={connectionEpoch}
                  parentTaskId={taskId}
                  identityAccepted={controller.identityAccepted}
                />

                <ExternalTaskTimeTracking
                  provider={provider}
                  taskId={taskId}
                  projectId={projectId}
                  remoteScopeKey={detail.location.scopeKey}
                  linkedEpicId={linkedEpicId}
                  connectionEpoch={connectionEpoch}
                  enabled={enabled && open}
                  identityAccepted={controller.identityAccepted}
                  timeTrackingEnabled={timeTrackingEnabled}
                  taskTotalDurationMs={detail.taskTotalDurationMs ?? null}
                  sourceUrl={sourceUrl}
                  timeEntries={timeEntries}
                  onHistoryOpenChange={handleHistoryOpenChange}
                />

                {controller.mutation.isError &&
                controller.mutation.variables?.action !== 'add_comment' ? (
                  <Alert variant="destructive">
                    <AlertTitle>Remote action failed</AlertTitle>
                    <AlertDescription>
                      {getErrorMessage(
                        controller.mutation.error,
                        'The remote action could not be completed.',
                      )}
                    </AlertDescription>
                  </Alert>
                ) : null}
                {successMessage ? (
                  <p className="text-sm font-medium text-primary" role="status">
                    {successMessage}
                  </p>
                ) : null}
              </>
            ) : null}
          </div>

          {/* Mounted only after identity acceptance: an unaccepted linked route
              must not expose cached comments or a composer, and a disabled
              query would still surface its cached data through the panel. */}
          {controller.identityAccepted ? (
            <div className="flex min-w-0 flex-none flex-col border-t bg-card p-5 lg:min-h-0 lg:border-l lg:border-t-0">
              <ExternalTaskCommentsPanel
                provider={provider}
                projectId={projectId}
                taskId={taskId}
                controller={controller}
                canComment={Boolean(detail && supports(detail, 'add_comment'))}
                richEditEnabled={Boolean(richEdit.description?.canEdit)}
                ownedDeleteEnabled={Boolean(richEdit.description?.canDeleteOwnedComments)}
                className="flex min-h-0 flex-none flex-col border-t-0 pt-0 lg:flex-1"
              />
            </div>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
