import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactNode,
} from 'react';
import {
  matchPath,
  useLocation,
  useNavigate,
  useNavigationType,
  type Location,
} from 'react-router-dom';
import type { NativeBoardEntry } from '@/ui/lib/external-board';
import { ANALYTICS_PARAM_KEYS, type AnalyticsExtent } from '@/ui/lib/analytics';
import { ParamKeyMap } from '@/ui/lib/url-filters';

interface ProjectIntent {
  workspaceId?: string;
  projectId?: string;
}

interface TrackEntry {
  /** The rows loaded into the Analytics lists of this entry. A project change drops them. */
  analytics?: AnalyticsExtent;
  intent?: ProjectIntent;
  projectId: string | null;
  board?: NativeBoardEntry['board'];
  implicitMain?: boolean;
}

type TrackLocation = Location<{ trackEntry?: TrackEntry } | null>;

function trackEntry(location: Pick<TrackLocation, 'state'>): TrackEntry | undefined {
  return location.state?.trackEntry;
}

function entryState(location: TrackLocation, entry: TrackEntry) {
  return { ...location.state, trackEntry: entry };
}

type RouteProject = { id: string; rootPath: string; workspaceId: string };

export function readProjectSelector(search: string) {
  const params = new URLSearchParams(search);
  const id = params.get('projectId')?.trim() || undefined;
  const path = params.get('projectPath')?.trim() || undefined;
  return id || path ? { id, path } : null;
}

function matchesProject(selector: ReturnType<typeof readProjectSelector>, project: RouteProject) {
  if (!selector) return true;
  return selector.id ? selector.id === project.id : selector.path === project.rootPath;
}

export function nativeBoardRoute(route: string, project: RouteProject) {
  const { search, hash } = new URL(route, window.location.origin);
  if (matchesProject(readProjectSelector(search), project)) return route;
  const clean = withoutProject({ pathname: '/board', search, state: null }).toString();
  return `/board${clean ? '?' + clean : ''}${hash}`;
}

function withoutProject(
  location: Pick<TrackLocation, 'pathname' | 'search' | 'state'>,
): URLSearchParams {
  const board = matchPath('/board', location.pathname);
  if (board && trackEntry(location)?.board === 'default') return new URLSearchParams();
  const params = new URLSearchParams(location.search);
  for (const key of ['projectId', 'projectPath', ParamKeyMap.track, 'track']) params.delete(key);
  if (board) {
    for (const key of [ParamKeyMap.parent, 'parent', ParamKeyMap.page, 'page']) params.delete(key);
  }
  if (matchPath('/analytics', location.pathname)) {
    for (const key of Object.values(ANALYTICS_PARAM_KEYS)) params.delete(key);
  }
  return params;
}

const TrackRoutePending = createContext(false);
export function useTrackRoutePending() {
  return useContext(TrackRoutePending);
}

function isTrackPage(pathname: string) {
  return !!(
    matchPath('/board', pathname) ||
    matchPath('/reviews', pathname) ||
    matchPath('/analytics', pathname)
  );
}

function matchesOwner(entry: TrackEntry, project: RouteProject, revisiting: boolean) {
  const { intent } = entry;
  if (!intent) return entry.projectId === project.id;
  if (intent.workspaceId && intent.workspaceId !== project.workspaceId) return false;
  // A fresh tab with no selection can accept the first project only on its original visit.
  return intent.projectId ? intent.projectId === project.id : !revisiting;
}

// The page can be absent while the backend is offline, switching or still being resolved.
export function TrackRouteOwner({
  project,
  pendingProject,
  urlProjectId,
  retireUrlSelection,
  selectionVersion,
  children,
}: {
  project?: RouteProject;
  pendingProject?: ProjectIntent;
  urlProjectId: string | null | undefined;
  retireUrlSelection: () => void;
  selectionVersion: number;
  children: ReactNode;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const navigationType = useNavigationType();
  const initial = useRef(location);
  const previous = useRef({ key: location.key, selectionVersion });
  const firstEntry = initial.current.key === location.key;
  const scoped = isTrackPage(location.pathname);
  const owner = trackEntry(location);
  const projectId = project?.id;

  // Leaving during the lookup must retire its activation before the provider's effects run.
  useLayoutEffect(() => {
    if (!firstEntry && urlProjectId === undefined && isTrackPage(initial.current.pathname)) {
      retireUrlSelection();
    }
  }, [firstEntry, retireUrlSelection, urlProjectId]);

  const manual =
    previous.current.key === location.key && previous.current.selectionVersion !== selectionVersion;
  const selector = readProjectSelector(location.search);
  const revisiting = navigationType === 'POP';
  const wrongOwner = project && owner && !matchesOwner(owner, project, revisiting);
  const mismatch =
    project &&
    (firstEntry && selector ? urlProjectId !== project.id : !matchesProject(selector, project));
  const invalid = manual || mismatch || wrongOwner;
  const replace = scoped && (invalid || (!!project && (!owner || !!owner.intent)));
  const pending = scoped && (replace || !!pendingProject || (!!owner?.board && !project));

  // The legacy selection only becomes available once the workspace count is known.
  // Never fill in missing intent from the destination of Back or Forward.
  const learnedSelection =
    !revisiting &&
    owner?.intent &&
    !owner.intent.projectId &&
    pendingProject?.projectId &&
    (!owner.intent.workspaceId || owner.intent.workspaceId === pendingProject.workspaceId);
  const recordIntent =
    scoped && !selector && !manual && (!owner || learnedSelection) ? pendingProject : undefined;

  useEffect(() => {
    previous.current = { key: location.key, selectionVersion };
    if (!replace && !recordIntent) return;
    // A state-only replace changes the key. An explicit link must keep its
    // initial key until the provider has settled its ID/path lookup.
    const nextEntry: TrackEntry = recordIntent
      ? { projectId: null, intent: recordIntent }
      : { projectId: projectId ?? null };
    const search = invalid ? withoutProject(location) : new URLSearchParams(location.search);
    // A successful path fallback must not replay a failed ID on the next visit.
    if (search.get('projectId')?.trim() !== projectId) search.delete('projectId');
    if (search.get('projectPath')?.trim() !== project?.rootPath) search.delete('projectPath');
    navigate(
      {
        pathname: location.pathname,
        search: recordIntent ? location.search : search.toString(),
        hash: location.hash,
      },
      { replace: true, state: entryState(location, nextEntry) },
    );
  }, [
    replace,
    recordIntent,
    invalid,
    location,
    navigate,
    projectId,
    project?.rootPath,
    selectionVersion,
  ]);

  return <TrackRoutePending.Provider value={pending}>{children}</TrackRoutePending.Provider>;
}

export function useTrackRoute(projectId: string | null | undefined) {
  const location = useLocation();
  const navigate = useNavigate();
  const owner = trackEntry(location);
  const pending = useTrackRoutePending();
  const switching = pending || (!!owner && owner.projectId !== projectId);
  const params = useMemo(
    () => (switching ? withoutProject(location) : new URLSearchParams(location.search)),
    [location, switching],
  );
  const setSearch = useCallback(
    (
      search: string,
      replace: boolean,
      state: Pick<TrackEntry, 'board' | 'implicitMain' | 'analytics'>,
    ) => {
      if (!projectId || pending || committedSearch.current !== setSearch) return;
      navigate(
        { pathname: location.pathname, search, hash: location.hash },
        { replace, state: entryState(location, { projectId, ...state }) },
      );
    },
    [location, navigate, pending, projectId],
  );
  // A handler retained by a popover cannot navigate after access or the entry changes.
  const committedSearch = useRef<typeof setSearch>();
  useLayoutEffect(() => {
    committedSearch.current = setSearch;
    return () => {
      committedSearch.current = undefined;
    };
  }, [setSearch]);
  return {
    params,
    search: location.search,
    entry: switching ? undefined : owner,
    switching,
    setSearch,
  };
}
