import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { useQueryClient, useQuery } from '@tanstack/react-query';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { useTrackRoutePending } from '@/ui/hooks/useTrackRoute';
import { useHomeQueryClient } from '@/ui/components/BackendBoundary';
import type { BoardAccess } from '@/ui/components/board/BoardVerification';
import { useOptionalBackend } from '@/ui/lib/backend-context';
import { useSelectedProject, type ProjectWithStats } from '@/ui/hooks/useProjectSelection';
import { useBoardData, type UseBoardDataResult } from '@/ui/hooks/useBoardData';
import { useBoardRouteState } from '@/ui/hooks/board/useBoardRouteState';
import { projectsQueryKeys } from '@/ui/pages/projects/lib/project-query-keys';
import { useLocation } from 'react-router-dom';
import { trackQueries, tracksQueryKeys } from '@/ui/lib/tracks';
import { recordBoardDeletion } from '@/ui/lib/board-membership';
import { boardCacheKeys } from '@/ui/lib/board-cache';
import { agentQueryKeys } from '@/ui/lib/agents';

// Project selection lives above BackendBoundary. The active Board can have its
// own remote cache, which never observes the home workspace refetch.
function useProjectAdmission(projectId: string | undefined, workspaceId: string | undefined) {
  const home = useHomeQueryClient();
  const standalone = !useOptionalBackend() && !workspaceId;
  return useCallback(() => {
    if (!projectId) return false;
    if (standalone) return true;
    if (!workspaceId) return false;
    const query = home.getQueryState<{ items: ProjectWithStats[] }>(
      projectsQueryKeys.available(workspaceId),
    );
    return (
      query?.status === 'success' &&
      query.fetchStatus === 'idle' &&
      !!query.data?.items.some(
        (project) => project.id === projectId && project.workspaceId === workspaceId,
      )
    );
  }, [home, standalone, projectId, workspaceId]);
}

function useBoardAccessGuard(admitted: () => boolean, entryKey: string, track: string) {
  const scope = useMemo(() => ({ admitted, entryKey, track }), [admitted, entryKey, track]);
  const committed = useRef<typeof scope>();
  useLayoutEffect(() => {
    committed.current = scope;
    return () => {
      committed.current = undefined;
    };
  }, [scope]);

  // A mutation continuation can run between the start of a refetch and React's next commit.
  return useCallback(() => committed.current === scope && scope.admitted(), [scope]);
}

const blocked = () => false;

export function useVerifiedBoard() {
  const location = useLocation();
  const client = useQueryClient();
  const {
    selectedProjectId: projectId,
    selectedProject: activeProject,
    projectsLoading,
    projectsRefreshing,
    projectsError,
    refetchProjects,
    selectedWorkspaceId,
  } = useSelectedProject();
  const routePending = useTrackRoutePending();
  const checkingProject = projectsLoading || projectsRefreshing || projectsError;
  const candidate =
    routePending || checkingProject || activeProject?.id !== projectId ? undefined : projectId;
  const admitted = useProjectAdmission(candidate, selectedWorkspaceId);
  // A write can change the batch keys before the home project's observer renders.
  const verifying = checkingProject || (!!candidate && !admitted());
  const verifiedProjectId = verifying ? undefined : candidate;
  const fetchFn = useFetchFactory();
  const trackList = useQuery({
    ...trackQueries.list(fetchFn, verifiedProjectId ?? null),
    refetchOnReconnect: false,
  });
  // A retained filter or pagination handler could otherwise replace the entry
  // and discard the hold as soon as the home project check finishes.
  const recovering = useRef(false);
  const canNavigate = useCallback(() => !recovering.current && admitted(), [admitted]);
  const routeState = useBoardRouteState({
    admitted: canNavigate,
    selectedProjectId: verifiedProjectId,
    confirmedTracks:
      trackList.isSuccess && trackList.fetchStatus === 'idle' ? trackList.data : undefined,
  });
  // A background check may display the last committed entry. The retained
  // snapshot cannot authorize a different history entry, workspace or project.
  const confirmed = useRef<typeof current>();
  const previous = confirmed.current;
  const sameEntry =
    previous &&
    previous.key === location.key &&
    previous.workspaceId === selectedWorkspaceId &&
    previous.projectId === projectId &&
    (!activeProject || activeProject.id === projectId);
  const checkingRows = !!sameEntry && recovering.current && !!verifiedProjectId;
  const recovery = useMemo(
    () =>
      checkingRows && verifiedProjectId
        ? { workspaceId: selectedWorkspaceId, projectId: verifiedProjectId, entryKey: location.key }
        : undefined,
    [checkingRows, selectedWorkspaceId, verifiedProjectId, location.key],
  );
  const data: UseBoardDataResult = useBoardData({
    recovery,
    selectedProjectId: verifiedProjectId,
    filters: routeState.filters,
    tracks: trackList.data,
    tracksPending: trackList.isPending,
  });
  const current = {
    key: location.key,
    workspaceId: selectedWorkspaceId,
    projectId: verifiedProjectId,
    projectName: activeProject?.name,
    filters: routeState.filters,
    hasActiveFilters: routeState.hasActiveFilters,
    tracks: trackList.data,
    data,
  };
  const held =
    sameEntry && (verifying || (checkingRows && data.membershipRecovery)) ? previous : undefined;
  useLayoutEffect(() => {
    recovering.current = !!held;
    if (held) return;
    confirmed.current = verifiedProjectId ? current : undefined;

    // A late child page must not revive the association after Clear filter.
    const parent = previous?.data.activeParent;
    if (
      checkingRows &&
      data.parentMissing &&
      parent &&
      parent.id === current.filters.parent &&
      admitted()
    ) {
      void client.cancelQueries({
        queryKey: boardCacheKeys.children(parent.projectId, parent.id, data.epicsKey[2]),
        exact: true,
      });
      recordBoardDeletion(client, parent, data.epicsKey[2]);
    }
  });
  const display = held ?? current;
  const canRetry = useBoardAccessGuard(
    held ? admitted : blocked,
    location.key,
    display.data.trackFilter,
  );
  const canAct = useBoardAccessGuard(
    held ? blocked : admitted,
    location.key,
    display.data.trackFilter,
  );
  let verification: BoardAccess['verification'];
  if (held && verifying) {
    verification = { retry: projectsError && !projectsRefreshing ? refetchProjects : undefined };
  } else if (held) {
    const retry = data.membershipRecovery?.retry;
    verification = { kind: 'epics' };
    if (retry) {
      verification.retry = () => {
        if (canRetry()) retry();
      };
    }
  }

  // Disabled observers stop future reads. Cancel unfinished requests as well so
  // a late result cannot replace the last verified rows in the cache on Retry.
  useLayoutEffect(() => {
    if (!verifying || !held?.projectId) return;
    const id = held.projectId;
    void client.cancelQueries({ queryKey: tracksQueryKeys.list(id) });
    void client.cancelQueries({ queryKey: agentQueryKeys.list(id, 'all') });
    void client.cancelQueries({ queryKey: boardCacheKeys.project(id) });
    void client.cancelQueries({ queryKey: boardCacheKeys.countBatches(id, held.data.epicsKey[2]) });
  }, [client, held, verifying]);

  return {
    verifiedProjectId: held ? undefined : verifiedProjectId,
    display,
    routeState,
    canAct,
    verification,
  };
}
