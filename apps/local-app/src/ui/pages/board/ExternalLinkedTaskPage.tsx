import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { useParams } from 'react-router-dom';
import { RefreshCw } from 'lucide-react';
import type { ExternalTaskSourceSummary } from '@/modules/external-integrations/models/external-provider.models';
import { ExternalBoardNav } from '@/ui/components/board/ExternalBoardNav';
import {
  ExternalTaskDetailDialog,
  type ExternalTaskDetailDialogProps,
} from '@/ui/components/board/ExternalTaskDetailDialog';
import { EpicTaskViewNav } from '@/ui/components/epics/EpicTaskViewNav';
import { Alert, AlertDescription, AlertTitle } from '@/ui/components/ui/alert';
import { Button } from '@/ui/components/ui/button';
import { useEpicExternalSources } from '@/ui/hooks/useEpicExternalSources';
import { useIntegrationAvailability } from '@/ui/hooks/useIntegrationAvailability';
import { useIntegrationConnections } from '@/ui/hooks/useIntegrationConnections';
import { useSelectedProject } from '@/ui/hooks/useProjectSelection';
import { useLinkedTaskComment } from '@/ui/hooks/board/useLinkedTaskComment';
import { useBoardReturn } from '@/ui/hooks/board/useBoardReturn';
import { useLinkedTaskOwnership } from '@/ui/hooks/board/useLinkedTaskOwnership';
import {
  externalBoardProviderLabel,
  isExternalBoardProvider,
  type ExternalBoardProvider,
} from '@/ui/lib/external-board';
import { getIntegrationConnectionEpoch } from '@/ui/lib/integration-connections';
import { getErrorMessage } from '@/ui/lib/toast-helpers';
import { UnknownExternalBoardProviderPage } from '@/ui/pages/board/UnknownExternalBoardProviderPage';

/**
 * Earliest-created source wins: when a later import linked the same Epic to a
 * second task in the same provider, the workspace must open the original
 * link, not the newest one. ISO timestamps compare chronologically as strings;
 * the remote-task ID tie-break keeps selection deterministic.
 */
function earliestSourceForProvider(
  items: readonly ExternalTaskSourceSummary[],
  provider: ExternalBoardProvider,
): ExternalTaskSourceSummary | null {
  const matches = items.filter((item) => item.provider === provider);
  if (matches.length === 0) return null;
  return matches.reduce((earliest, candidate) =>
    candidate.linkedAt < earliest.linkedAt ||
    (candidate.linkedAt === earliest.linkedAt && candidate.remoteTaskId < earliest.remoteTaskId)
      ? candidate
      : earliest,
  );
}

interface ValidExternalLinkedTaskPageProps {
  provider: ExternalBoardProvider;
  epicId: string;
}

// The dialog must unmount when access is suspended. Only the draft and
// its submission live as long as this route's confirmed identity.
function LinkedCommentOwner({ dialog }: { dialog: ExternalTaskDetailDialogProps | null }) {
  const draft = useLinkedTaskComment();
  return dialog ? <ExternalTaskDetailDialog {...dialog} linkedComment={draft} /> : null;
}

function ValidExternalLinkedTaskPage({ provider, epicId }: ValidExternalLinkedTaskPageProps) {
  const label = externalBoardProviderLabel(provider);
  const availability = useIntegrationAvailability();
  const selection = useSelectedProject();
  const { boardReturnState, boardUnavailable, boardVerifying, close } = useBoardReturn(selection);
  const origin = boardReturnState?.boardReturnEntry;
  const verifyingProject = origin
    ? boardVerifying
    : selection.projectsRefreshing || selection.projectsError;
  const ownership = useLinkedTaskOwnership(epicId, {
    enabled: !boardUnavailable && !verifyingProject,
  });
  const projectMismatch =
    (!boardVerifying && boardUnavailable) ||
    (origin && ownership.project && origin.projectId !== ownership.project.id);
  const ownerCheckFailed = !projectMismatch && ownership.isError;
  const owningProject =
    projectMismatch || verifyingProject || ownerCheckFailed ? undefined : ownership.project;
  const currentActivation = selection.projectActivation;
  const activationTargetsOwner =
    owningProject !== undefined &&
    currentActivation?.workspaceId === owningProject.workspaceId &&
    currentActivation.projectId === owningProject.id;
  const selectionMatchesOwner =
    owningProject !== undefined &&
    selection.selectedWorkspaceId === owningProject.workspaceId &&
    selection.selectedProjectId === owningProject.id &&
    selection.selectedProject?.id === owningProject.id &&
    !selection.projectsLoading;
  const activationReady =
    selectionMatchesOwner && (!activationTargetsOwner || currentActivation?.status === 'confirmed');

  useEffect(() => {
    if (!owningProject || selectionMatchesOwner) return;
    if (
      activationTargetsOwner &&
      (currentActivation?.status === 'pending' || currentActivation?.status === 'failed')
    ) {
      return;
    }

    selection.activateProject(owningProject);
  }, [
    activationTargetsOwner,
    currentActivation?.status,
    owningProject,
    selection,
    selectionMatchesOwner,
  ]);

  const selectedProjectId = activationReady ? owningProject.id : null;
  const checkConnections = availability.canUseIntegrations && activationReady;
  const {
    connections,
    isLoading: connectionsLoading,
    isFetching: checkingConnection,
    error: connectionError,
    refetch: refetchConnections,
  } = useIntegrationConnections({
    projectId: selectedProjectId,
    enabled: checkConnections,
    ...(checkConnections && { verifyOnEntry: true }),
  });
  const connectionEpoch = getIntegrationConnectionEpoch(
    connections.find((connection) => connection.provider === provider),
  );
  const sources = useEpicExternalSources(epicId, {
    enabled: availability.canUseIntegrations && owningProject !== undefined,
  });
  const source = sources.data ? earliestSourceForProvider(sources.data.items, provider) : null;
  const checking =
    !projectMismatch &&
    availability.canUseIntegrations &&
    (verifyingProject ||
      ownership.isLoading ||
      ownership.isFetching ||
      connectionsLoading ||
      checkingConnection ||
      sources.isLoading ||
      sources.isFetching);
  const connectionCheckFailed = !!connectionError;
  const providerCheckFailed = connectionCheckFailed || sources.isError;
  const workspaceReady =
    !checking &&
    !providerCheckFailed &&
    checkConnections &&
    connectionEpoch !== null &&
    source !== null;

  // The two reads settle independently. An error in one cannot erase the
  // draft, or mask a confirmed disconnect or task change in the other.
  const lastTask = useRef<{ epoch: string; taskId: string } | null>(null);
  const previous = lastTask.current;
  const connectionVerified =
    activationReady && !connectionsLoading && !checkingConnection && !connectionError;
  const sourceVerified =
    !!owningProject && !sources.isLoading && !sources.isFetching && !sources.isError;
  const suspended =
    !projectMismatch &&
    availability.canUseIntegrations &&
    (checking || ownerCheckFailed || providerCheckFailed) &&
    (!connectionVerified || previous?.epoch === connectionEpoch) &&
    (!sourceVerified || previous?.taskId === source?.remoteTaskId);
  let task = suspended ? previous : null;
  if (workspaceReady) task = { epoch: connectionEpoch, taskId: source.remoteTaskId };
  useLayoutEffect(() => {
    lastTask.current = task;
  });

  const taskViewNav = (
    <EpicTaskViewNav
      epicId={epicId}
      provider={provider}
      activeView="provider"
      boardReturnState={boardReturnState}
    />
  );

  const dialog: ExternalTaskDetailDialogProps | null = workspaceReady
    ? {
        provider,
        projectId: selectedProjectId,
        taskId: source.remoteTaskId,
        open: true,
        onOpenChange(open) {
          if (!open) close();
        },
        enabled: true,
        connectionEpoch,
        expectedLinkedEpicId: epicId,
        routeWindowNav: taskViewNav,
      }
    : null;

  let pageContent: ReactNode = null;
  if (checking && !ownership.isLoading) {
    pageContent = (
      <div className="mt-4 space-y-4">
        <p role="status">
          {selection.projectsError
            ? 'Could not verify this project. Select Retry in the header.'
            : 'Checking project and task access…'}
        </p>
        <Button type="button" onClick={close}>
          Close
        </Button>
      </div>
    );
  } else if (projectMismatch) {
    pageContent = (
      <div className="mt-4 space-y-4">
        <p>This task is unavailable in the current project. Close it to return to the Board.</p>
        <Button type="button" onClick={close}>
          Close
        </Button>
      </div>
    );
  } else if (!availability.canUseIntegrations) {
    pageContent = (
      <div className="mt-4 space-y-4">
        <Alert>
          <AlertTitle>External boards unavailable</AlertTitle>
          <AlertDescription>
            {availability.reason === 'resolving'
              ? 'Runtime access is still being resolved.'
              : 'External boards are available only from the main local runtime.'}
          </AlertDescription>
        </Alert>
      </div>
    );
  } else if (ownership.isLoading) {
    pageContent = (
      <p className="mt-2 text-sm text-muted-foreground" role="status">
        Resolving the owning DevChain project…
      </p>
    );
  } else if (ownership.isError || !owningProject) {
    pageContent = (
      <div className="mt-4 space-y-4">
        <Alert variant="destructive">
          <AlertTitle>Owning project unavailable</AlertTitle>
          <AlertDescription>
            {getErrorMessage(ownership.error, 'The owning DevChain project could not be loaded.')}
          </AlertDescription>
        </Alert>
        <Button type="button" variant="outline" onClick={() => void ownership.refetch()}>
          <RefreshCw className="mr-2 h-4 w-4" aria-hidden="true" />
          Retry
        </Button>
      </div>
    );
  } else if (activationTargetsOwner && currentActivation?.status === 'failed') {
    pageContent = (
      <div className="mt-4 space-y-4">
        <Alert variant="destructive">
          <AlertTitle>Owning project could not be activated</AlertTitle>
          <AlertDescription>
            {owningProject.name} is not available in its expected workspace. Refresh the project
            list and try again.
          </AlertDescription>
        </Alert>
        <Button
          type="button"
          variant="outline"
          onClick={() => selection.activateProject(owningProject)}
        >
          Retry
        </Button>
      </div>
    );
  } else if (!activationReady) {
    pageContent = (
      <p className="mt-2 text-sm text-muted-foreground" role="status">
        Activating {owningProject.name}…
      </p>
    );
  } else if (connectionEpoch === null && !connectionCheckFailed) {
    pageContent = (
      <p className="mt-2 text-sm text-muted-foreground">
        Use Add board in the Board navigation above to connect {label} for {owningProject.name},
        then reopen this linked task.
      </p>
    );
  } else if (providerCheckFailed) {
    pageContent = (
      <div className="mt-4 space-y-4">
        <Alert variant="destructive">
          <AlertTitle>Could not verify the linked task</AlertTitle>
          <AlertDescription>
            {connectionCheckFailed
              ? `The ${label} connection could not be checked.`
              : getErrorMessage(sources.error, 'The linked task source could not be loaded.')}
          </AlertDescription>
        </Alert>
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            refetchConnections();
            void sources.refetch();
          }}
        >
          <RefreshCw className="mr-2 h-4 w-4" aria-hidden="true" />
          Retry
        </Button>
        <Button type="button" onClick={close}>
          Close
        </Button>
      </div>
    );
  } else if (!source) {
    pageContent = (
      <div className="mt-4 space-y-4">
        <Alert>
          <AlertTitle>Linked task unavailable</AlertTitle>
          <AlertDescription>
            This DevChain task is not linked to a {label} task in the current project.
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col gap-3">
      {activationReady ? <ExternalBoardNav /> : null}
      <main className="flex-1 overflow-y-auto">
        <h1 className="text-2xl font-semibold">Linked {label} task</h1>
        {/* The route window covers the page once ready; before that the
            switcher lives here so every fallback state can still reach the
            DevChain view. */}
        {workspaceReady ? null : <div className="mt-3">{taskViewNav}</div>}
        {pageContent}
      </main>

      {/* The workspace opens only after runtime admission, a resolved
          connection, and a durable provider source all hold; the dialog's own
          expected-Epic gate then verifies the live link before exposing
          anything. The vendor webUrl is never used for internal navigation. */}
      {task ? (
        <LinkedCommentOwner
          key={JSON.stringify([
            selection.selectedWorkspaceId,
            origin?.projectId ?? selection.selectedProjectId,
            task,
          ])}
          dialog={dialog}
        />
      ) : null}
    </div>
  );
}

/** Route element for `/board/:provider/linked/:epicId` — validates both segments once. */
export function ExternalLinkedTaskRoute() {
  const { provider, epicId } = useParams<{ provider: string; epicId: string }>();
  if (!provider || !isExternalBoardProvider(provider) || !epicId) {
    return <UnknownExternalBoardProviderPage />;
  }
  return (
    <ValidExternalLinkedTaskPage
      key={JSON.stringify([provider, epicId])}
      provider={provider}
      epicId={epicId}
    />
  );
}
