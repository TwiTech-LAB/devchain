import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { matchQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import type { HeaderTrackSwitcherProps } from '@/ui/components/shared/HeaderTrackSwitcher';
import { useAppSocket } from '@/ui/hooks/useAppSocket';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { useSelectedProject } from '@/ui/hooks/useProjectSelection';
import { useTrackRoute, useTrackRoutePending } from '@/ui/hooks/useTrackRoute';
import {
  analyticsQueryKeys,
  nextAsOf,
  readAnalyticsParams,
  writeAnalyticsParams,
  type AnalyticsExtent,
  type AnalyticsScope,
  type AnalyticsTrack,
  type AnalyticsUrlState,
  type ListExtent,
} from '@/ui/lib/analytics';
import { SessionApiError } from '@/ui/lib/http-json';
import type { WsEnvelope } from '@/ui/lib/socket';
import {
  activeTracks,
  readTrackSelection,
  refreshTrackRoster,
  saveTrackSelection,
  trackQueries,
  tracksQueryKeys,
} from '@/ui/lib/tracks';

/** Set while the selected project is checked again; `retry` reads the projects again after a failure. */
export type ProjectCheck = { retry?: () => void };

export function useAnalyticsScope() {
  const fetchFn = useFetchFactory();
  const queryClient = useQueryClient();
  const {
    selectedProject,
    selectedProjectId,
    projectsLoading,
    projectsRefreshing,
    projectsError,
    refetchProjects,
  } = useSelectedProject();
  const routePending = useTrackRoutePending();
  const { key: entryKey } = useLocation();
  const projectId =
    !routePending && !projectsLoading && !projectsError && selectedProject?.id === selectedProjectId
      ? selectedProjectId
      : undefined;

  const tracks = useQuery(trackQueries.list(fetchFn, projectId ?? null));
  const active = useMemo(() => activeTracks(tracks.data ?? []), [tracks.data]);
  const settled = tracks.isSuccess && tracks.fetchStatus === 'idle';

  const { params, setSearch, entry } = useTrackRoute(projectId);
  const extent = entry?.analytics;
  const url = useMemo(() => readAnalyticsParams(params), [params]);
  const requested = url.track ?? (projectId ? readTrackSelection(projectId) : undefined) ?? 'main';
  const named = requested !== 'main' && requested !== 'all';
  // A track that is removed or not yet usable falls back to Main once the roster is fresh.
  const freshTrack = () => {
    if (!named) return requested;
    if (!settled) return undefined;
    if (active.some(({ id }) => id === requested)) return requested;
    return 'main';
  };
  const fresh = freshTrack();
  // A recheck of the confirmed project and track keeps the scope and every editor under it.
  const [confirmed, setConfirmed] = useState<{ projectId: string; track: AnalyticsTrack }>();
  const track =
    fresh ??
    (confirmed?.projectId === projectId && confirmed?.track === requested ? requested : undefined);
  useLayoutEffect(() => {
    if (projectId && fresh) setConfirmed({ projectId, track: fresh });
  }, [projectId, fresh]);

  const refreshTracks = useCallback(() => {
    if (projectId) void refreshTrackRoster(queryClient, projectId);
  }, [projectId, queryClient]);
  const onTrackEvent = useCallback(
    ({ topic, type }: WsEnvelope) => {
      if (topic !== `project/${projectId}/state`) return;
      if (type === 'track.created' || type === 'track.updated' || type === 'track.removed')
        refreshTracks();
    },
    [projectId, refreshTracks],
  );
  useAppSocket({ message: onTrackEvent, connect: refreshTracks }, [onTrackEvent, refreshTracks]);

  // The server answers 400 for a track outside the project. A roster that still lists the
  // track is out of date: read it again, once for all the reads that failed together.
  useEffect(() => {
    if (!projectId || !named) return;
    const roster = tracksQueryKeys.list(projectId);
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'error') return;
      const { error } = event.action;
      if (!(error instanceof SessionApiError) || error.status !== 400) return;
      if (!matchQuery({ queryKey: analyticsQueryKeys.project(projectId) }, event.query)) return;
      const listed = queryClient.getQueryData<{ id: string }[]>(roster);
      if (
        queryClient.isFetching({ queryKey: roster }) ||
        !listed?.some(({ id }) => id === requested)
      )
        return;
      void queryClient.refetchQueries({ queryKey: roster }, { cancelRefetch: false });
    });
  }, [named, projectId, queryClient, requested]);

  // Setting the track or the period starts a new window; only Refresh moves it otherwise.
  const update = useCallback(
    (changes: Partial<AnalyticsUrlState>, replace = false) => {
      const rescoped =
        (changes.track !== undefined && changes.track !== url.track) ||
        (changes.period !== undefined && changes.period !== url.period);
      const next =
        rescoped && changes.asOf === undefined ? { ...changes, asOf: nextAsOf() } : changes;
      // The extent goes with the entry; a list with another query key ignores it.
      setSearch(writeAnalyticsParams(params, next).toString(), replace, { analytics: extent });
    },
    [extent, params, setSearch, url.period, url.track],
  );
  const setExtent = useCallback(
    (list: keyof AnalyticsExtent, value: ListExtent) =>
      setSearch(params.toString(), true, { analytics: { ...extent, [list]: value } }),
    [extent, params, setSearch],
  );

  useEffect(() => {
    if (!projectId || !track) return;
    if (track !== 'all') saveTrackSelection(projectId, track);
    if (url.track !== track || !url.asOf) update({ track, asOf: url.asOf ?? nextAsOf() }, true);
  }, [projectId, track, update, url.asOf, url.track]);

  // No data of an earlier project stays in the cache once another project is selected. Leaving
  // the page keeps the project's data, so Back shows the same loaded pages again.
  useEffect(() => {
    if (!projectId) return;
    queryClient.removeQueries({
      queryKey: analyticsQueryKeys.all,
      predicate: ({ queryKey }) => queryKey[1] !== projectId,
    });
  }, [projectId, queryClient]);

  const selectTrack = useCallback(
    (value: string) => {
      if (!projectId) return;
      if (value !== 'main' && value !== 'all' && !active.some(({ id }) => id === value)) return;
      update({ track: value, phase: null });
    },
    [active, projectId, update],
  );

  const trackSwitcher: HeaderTrackSwitcherProps | null =
    projectId && track
      ? {
          value: track,
          onValueChange: selectTrack,
          options: [
            { value: 'all', label: 'All tracks' },
            { value: 'main', label: 'Main' },
            ...active.map(({ id, name }) => ({ value: id, label: name })),
          ],
        }
      : null;

  const trackNames = useMemo(
    () => new Map((tracks.data ?? []).map(({ id, name }) => [id, name])),
    [tracks.data],
  );

  const scope: AnalyticsScope | undefined =
    projectId && track && url.asOf
      ? { projectId, track, period: url.period, asOf: url.asOf }
      : undefined;

  const closePhase = useCallback(() => update({ phase: null }), [update]);

  const current = {
    projectId,
    projectName: projectId ? selectedProject?.name : undefined,
    loading: projectsLoading || routePending,
    scope,
    url,
    update,
    closePhase,
    extent,
    setExtent,
    trackSwitcher,
    trackNames,
    tracksError: named && tracks.isError ? () => void tracks.refetch() : undefined,
    /** Active track IDs of a fresh roster; undefined while the roster is being read. */
    activeTrackIds: settled ? active.map(({ id }) => id) : undefined,
    /** Set while the selected project is being checked again; writes wait for it. */
    projectCheck: undefined as ProjectCheck | undefined,
  };

  // A recheck of the same selected project (pending, failed or retried) keeps the page that
  // was confirmed for this history entry. Its handlers cannot navigate until the check ends;
  // only a close of the panel is kept and applied after it.
  const confirmedPage = useRef<{ entryKey: string; page: typeof current }>();
  const previous = confirmedPage.current;
  const checkingProject = projectsLoading || projectsRefreshing || projectsError || routePending;
  const held =
    !projectId &&
    checkingProject &&
    previous?.entryKey === entryKey &&
    previous.page.projectId === selectedProjectId
      ? previous.page
      : undefined;
  useLayoutEffect(() => {
    if (held) return;
    confirmedPage.current = current.scope ? { entryKey, page: current } : undefined;
  });

  // A close during the check takes effect at once; its URL change waits until the same project
  // is confirmed for the same history entry, and is dropped otherwise. The close stays in force
  // until the entry changes, because the navigation lands after this state.
  const [closing, setClosing] = useState<{ entryKey: string; projectId: string; sent?: true }>();
  const closed = closing?.entryKey === entryKey && closing.projectId === selectedProjectId;
  const heldProjectId = held?.projectId;
  const scoped = !!scope;
  useEffect(() => {
    if (!closing || heldProjectId) return;
    if (!closed) setClosing(undefined);
    else if (scoped && !closing.sent) {
      setClosing({ ...closing, sent: true });
      closePhase();
    }
  }, [closePhase, closed, closing, heldProjectId, scoped]);

  const page = held
    ? {
        ...held,
        closePhase: () => {
          if (heldProjectId) setClosing({ entryKey, projectId: heldProjectId });
        },
        projectCheck: { retry: projectsError ? () => void refetchProjects() : undefined },
      }
    : current;
  return closed ? { ...page, url: { ...page.url, phase: null } } : page;
}
