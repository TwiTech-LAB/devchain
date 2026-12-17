import { useCallback, useEffect, useMemo, useRef } from 'react';
import { getDefaultFilterId, getFilterById } from '@/ui/lib/saved-filters';
import { readTrackSelection, saveTrackSelection, type TrackDetails } from '@/ui/lib/tracks';
import { useTrackRoute } from '@/ui/hooks/useTrackRoute';
import {
  ParamKeyMap,
  parseBoardFilters,
  serializeBoardFilters,
  type BoardFilterParams,
} from '@/ui/lib/url-filters';

const CANONICALIZED_LONG_KEYS = [
  'archived',
  'track',
  'status',
  'parent',
  'agent',
  'tags',
  'q',
  'sub',
  'sort',
] as const;

export interface UseBoardRouteStateOptions {
  admitted?: () => boolean;
  selectedProjectId: string | null | undefined;
  confirmedTracks?: TrackDetails[];
}

export interface BoardRouteState {
  filters: BoardFilterParams;
  hasActiveFilters: boolean;
  toggleStatus: (statusId: string, statusIds: readonly string[]) => void;
  clearStatuses: () => void;
  setArchivedVisible: (showArchived: boolean) => void;
  setTrack: (track: string, replace?: boolean) => void;
  setParent: (parentId: string | null) => void;
  setView: (view: 'kanban' | 'list') => void;
  setPage: (page: number) => void;
  setPageSize: (pageSize: number) => void;
  applySavedFilter: (queryString: string) => void;
}

function statusKey(statuses: readonly string[] | undefined): string {
  return statuses ? [...statuses].sort().join(',') : '';
}

function resolveBoardEntry(params: URLSearchParams, projectId: string, resolved: boolean) {
  const filters = parseBoardFilters(params);
  // All tracks has no tr. Its history entry must not reapply the tab selection on Back.
  if (resolved || filters.parent || params.has(ParamKeyMap.track) || params.has('track'))
    return filters;
  const track = readTrackSelection(projectId);
  if (!params.size) {
    const defaultId = getDefaultFilterId(projectId);
    const saved = defaultId ? getFilterById(projectId, defaultId) : null;
    const defaults = saved ? parseBoardFilters(new URLSearchParams(saved.qs)) : {};
    return { ...defaults, track: track ?? defaults.track };
  }
  return track ? { ...filters, track } : filters;
}

function boardSearch(filters: BoardFilterParams, params: URLSearchParams) {
  const extra = new URLSearchParams(params);
  for (const [long, short] of Object.entries(ParamKeyMap)) {
    extra.delete(long);
    extra.delete(short);
  }
  return [serializeBoardFilters(filters), extra.toString()].filter(Boolean).join('&');
}

export function useBoardRouteState({
  admitted,
  selectedProjectId,
  confirmedTracks,
}: UseBoardRouteStateOptions): BoardRouteState {
  const { params, search, entry, switching, setSearch } = useTrackRoute(selectedProjectId);
  const resolved = !!entry?.board;
  const filters = useMemo(
    () => (selectedProjectId ? resolveBoardEntry(params, selectedProjectId, resolved) : {}),
    [params, resolved, selectedProjectId],
  );
  const previousStatus = useRef<{ projectId: string; key: string }>();

  const navigateWithFilters = useCallback(
    (nextFilters: BoardFilterParams, replace: boolean): void => {
      if (admitted && !admitted()) return;
      setSearch(boardSearch(nextFilters, params), replace, { board: 'filters' });
    },
    [admitted, params, setSearch],
  );

  useEffect(() => {
    if (!selectedProjectId || (admitted && !admitted())) return;
    const previous = previousStatus.current;
    const key = statusKey(filters.status);
    previousStatus.current = { projectId: selectedProjectId, key };
    if (
      previous?.projectId === selectedProjectId &&
      previous.key !== key &&
      (filters.page ?? 1) > 1
    ) {
      navigateWithFilters({ ...filters, page: undefined }, true);
      return;
    }
    const canonical = CANONICALIZED_LONG_KEYS.some((key) => params.has(key));
    const restore = !resolved && (entry || filters.track || filters.parent || !params.size);
    if (!switching && !restore && !canonical) return;
    const next =
      switching || canonical || !params.size || filters.track
        ? boardSearch(filters, params)
        : search.slice(1);
    if (switching || restore || next !== search.slice(1)) {
      setSearch(next, true, { board: params.size ? 'filters' : 'default' });
    }
  }, [
    admitted,
    entry,
    filters,
    navigateWithFilters,
    params,
    resolved,
    search,
    selectedProjectId,
    setSearch,
    switching,
  ]);

  useEffect(() => {
    const track = filters.track;
    if (!selectedProjectId || !track || (admitted && !admitted())) return;
    if (track === 'main' || confirmedTracks?.some(({ id }) => id === track)) {
      saveTrackSelection(selectedProjectId, track);
    }
  }, [admitted, confirmedTracks, filters.track, selectedProjectId]);

  const toggleStatus = useCallback(
    (statusId: string, statusIds: readonly string[]): void => {
      const currentStatuses = filters.status ?? [];
      let nextStatuses: string[];

      if (currentStatuses.length === 0) {
        nextStatuses = statusIds.filter((id) => id !== statusId);
      } else if (currentStatuses.includes(statusId)) {
        nextStatuses = currentStatuses.filter((id) => id !== statusId);
      } else {
        nextStatuses = [...currentStatuses, statusId];
      }

      const nextFilters: BoardFilterParams = { ...filters };
      if (nextStatuses.length === 0 || nextStatuses.length === statusIds.length) {
        delete nextFilters.status;
      } else {
        nextFilters.status = nextStatuses;
      }
      delete nextFilters.page;
      navigateWithFilters(nextFilters, true);
    },
    [filters, navigateWithFilters],
  );

  const clearStatuses = useCallback((): void => {
    const nextFilters = { ...filters };
    delete nextFilters.status;
    delete nextFilters.page;
    navigateWithFilters(nextFilters, true);
  }, [filters, navigateWithFilters]);

  const setArchivedVisible = useCallback(
    (showArchived: boolean): void => {
      const nextFilters: BoardFilterParams = {
        ...filters,
        archived: showArchived ? 'all' : 'active',
      };
      delete nextFilters.page;
      navigateWithFilters(nextFilters, true);
    },
    [filters, navigateWithFilters],
  );

  const setTrack = useCallback(
    (track: string, replace = false): void => {
      const nextFilters = { ...filters, track };
      delete nextFilters.parent;
      delete nextFilters.page;
      navigateWithFilters(nextFilters, replace);
    },
    [filters, navigateWithFilters],
  );

  const setParent = useCallback(
    (parentId: string | null): void => {
      const nextFilters = { ...filters };
      if (parentId) {
        nextFilters.parent = parentId;
      } else {
        delete nextFilters.parent;
      }
      delete nextFilters.page;
      navigateWithFilters(nextFilters, false);
    },
    [filters, navigateWithFilters],
  );

  const setView = useCallback(
    (view: 'kanban' | 'list'): void => {
      navigateWithFilters({ ...filters, view }, true);
    },
    [filters, navigateWithFilters],
  );

  const setPage = useCallback(
    (page: number): void => {
      navigateWithFilters({ ...filters, page }, true);
    },
    [filters, navigateWithFilters],
  );

  const setPageSize = useCallback(
    (pageSize: number): void => {
      navigateWithFilters({ ...filters, page: 1, pageSize }, true);
    },
    [filters, navigateWithFilters],
  );

  const applySavedFilter = useCallback(
    (queryString: string): void => {
      const savedFilters = parseBoardFilters(queryString);
      delete savedFilters.page;
      delete savedFilters.pageSize;
      navigateWithFilters(savedFilters, false);
    },
    [navigateWithFilters],
  );

  return {
    filters,
    hasActiveFilters:
      (filters.status !== undefined && filters.status.length > 0) || filters.archived === 'all',
    toggleStatus,
    clearStatuses,
    setArchivedVisible,
    setTrack,
    setParent,
    setView,
    setPage,
    setPageSize,
    applySavedFilter,
  };
}
