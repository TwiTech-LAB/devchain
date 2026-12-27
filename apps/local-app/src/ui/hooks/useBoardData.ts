import { useCallback, useMemo, useEffect, useReducer, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { readBoardMembership, type BoardMembership } from '@/ui/lib/board-membership';
import { statusQueries } from '@/ui/lib/statuses';
import type { TrackDetails } from '@/ui/lib/tracks';
import { agentQueries } from '@/ui/lib/agents';
import type { BoardFilterParams } from '@/ui/lib/url-filters';
import {
  fetchBoardParent,
  fetchEpics,
  fetchSubEpics,
  fetchSubEpicCountsBatch,
  type SubEpicCounts,
} from '@/ui/pages/board/lib/board-api';
import type { Agent, Epic, EpicsQueryData, Status } from '@/ui/types';
import { useBoardRecoveryRead, type BoardRecovery } from './board/useBoardRecoveryRead';
import { useAmbientBackend, useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { applyBoardEdits, usePendingBoardEdits } from './board/usePendingBoardEdits';
import { useBoardBadges } from './board/useBoardBadges';
import { shareBoardRows } from '@/ui/lib/board-snapshot';
import { boardCacheKeys, type BoardListKey } from '@/ui/lib/board-cache';

const EMPTY_COUNTS = new Map<string, SubEpicCounts>();
const countsByParent = (counts: Record<string, SubEpicCounts>) => new Map(Object.entries(counts));

export interface UseBoardDataArgs {
  recovery?: BoardRecovery;
  selectedProjectId: string | null | undefined;
  filters: BoardFilterParams;
  tracks: TrackDetails[] | undefined;
  tracksPending: boolean;
}

export interface UseBoardDataResult {
  readMembership: () => BoardMembership;
  membershipRecovery?: { retry?: () => void };
  archivedFilter: 'active' | 'archived' | 'all';
  epicsKey: BoardListKey;
  rootEpicIds: readonly string[];
  statusesData: { items?: Status[] } | undefined;
  statusesLoading: boolean;
  epicsData: { items?: Epic[] } | undefined;
  visibleEpics: Epic[];
  trackFilter: string;
  trackFilterPending: boolean;
  createScopePending: boolean;
  removedTrackParentMissing: boolean;
  parentMissing: boolean;
  trackNames?: ReadonlyMap<string, string>;
  agentsData: { items?: Agent[] } | undefined;
  subEpicsData: { items?: Epic[] } | undefined;
  subEpicsLoading: boolean;
  sortedStatuses: Status[];
  visibleStatuses: Status[];
  agentMap: Map<string, Agent>;
  getAgentName: (agentId: string | null) => string | null;
  activeParent: Epic | null;
  getEpicsByStatus: (statusId: string) => Epic[];
  subEpicStatusCountsByEpicId: Record<string, Record<string, number>>;
  /** Null: the counts could not be read. No entry: not read yet, or no such root. */
  subEpicCountsMap: Record<string, number | null>;
}

export function useBoardData({
  recovery,
  selectedProjectId,
  filters,
  tracks,
  tracksPending,
}: UseBoardDataArgs): UseBoardDataResult {
  const apiFetch = useFetchFactory();
  const client = useQueryClient();
  const backend = useAmbientBackend();

  const recovering = !!recovery;
  const archivedFilter = filters.archived ?? 'active';
  const epicsKey = useMemo(
    () => boardCacheKeys.list(selectedProjectId, archivedFilter, backend),
    [selectedProjectId, archivedFilter, backend],
  );

  // Reconnect verifies the project first. Reattaching the authorized query keys
  // refreshes the Board without racing that workspace request.
  const { data: statusesData, isLoading: statusesLoading } = useQuery({
    ...statusQueries.list(apiFetch, selectedProjectId),
    refetchOnReconnect: false,
    enabled: !!selectedProjectId,
  });

  const rosterRead = useBoardRecoveryRead<EpicsQueryData>(recovery, epicsKey);
  const roster = useQuery({
    queryKey: epicsKey,
    queryFn: ({ signal }) =>
      fetchEpics(selectedProjectId as string, archivedFilter, apiFetch, signal),
    structuralSharing: shareBoardRows,
    refetchOnReconnect: false,
    enabled: !!selectedProjectId,
  });

  const { data: epicsData, isPending: epicsPending } = roster;

  const { data: agentsData } = useQuery({
    ...agentQueries.list(apiFetch, selectedProjectId, 'all'),
    refetchOnReconnect: false,
    enabled: !!selectedProjectId,
  });

  const requestedTrack = filters.track;
  const namedTrack = requestedTrack === 'main' ? undefined : requestedTrack;
  const trackFilterPending = Boolean(namedTrack && tracksPending);
  const removedTrack = Boolean(namedTrack && tracks && !tracks.some(({ id }) => id === namedTrack));
  const trackFilter = removedTrack ? 'all' : (requestedTrack ?? 'all');
  const verifiedRows = recovering ? rosterRead?.data : epicsData;
  const listedParent = useMemo(
    () =>
      filters.parent ? verifiedRows?.items.find((epic) => epic.id === filters.parent) : undefined,
    [verifiedRows, filters.parent],
  );
  // The parent can disappear between a successful detail and a failed child
  // read. Each explicit Retry must supersede that detail, even on the same key.
  const [parentAttempt, setParentAttempt] = useState(0);
  if (!recovering && parentAttempt) setParentAttempt(0);
  const recheckParent = parentAttempt > 0;
  const needsParent = Boolean(
    selectedProjectId && filters.parent && (removedTrack || !listedParent || recheckParent),
  );
  const rosterReady =
    roster.fetchStatus === 'idle' && (recovering ? !!rosterRead : roster.isSuccess);
  const parentEnabled = needsParent && !epicsPending && (!recovering || rosterReady);
  const parentKey = useMemo(
    () => boardCacheKeys.parentLookup(selectedProjectId, filters.parent, backend),
    [selectedProjectId, filters.parent, backend],
  );
  const parentRead = useBoardRecoveryRead<Epic | null>(
    parentEnabled ? recovery : undefined,
    parentKey,
    parentAttempt,
  );
  const parentLookup = useQuery({
    queryKey: parentKey,
    queryFn: ({ signal }) => fetchBoardParent(filters.parent!, apiFetch, signal),
    refetchOnReconnect: false,
    enabled: parentEnabled,
  });
  // An archived parent's observer can stay enabled across retries. Start its
  // read after the recovery listener is mounted and join any automatic fetch.
  const { refetch: refetchParent } = parentLookup;
  useEffect(() => {
    if (parentAttempt > 0 && parentEnabled) void refetchParent({ cancelRefetch: false });
  }, [parentAttempt, parentEnabled, refetchParent]);

  const detail = recovering ? parentRead?.data : parentLookup.data;
  const parentReady =
    parentLookup.fetchStatus === 'idle' &&
    (recovering
      ? detail === null ||
        (detail?.id === filters.parent && detail?.projectId === selectedProjectId)
      : parentLookup.isSuccess);
  const parentMissing =
    needsParent && rosterReady && !listedParent && parentReady && detail === null;
  const conflicting = recovering && !!listedParent && needsParent && parentReady && detail === null;

  const childEnabled =
    !!selectedProjectId &&
    !!filters.parent &&
    !parentMissing &&
    (!recheckParent || (rosterReady && parentReady && !conflicting));
  const childKey = useMemo(
    () => boardCacheKeys.children(selectedProjectId, filters.parent ?? null, backend),
    [selectedProjectId, filters.parent, backend],
  );
  const childRead = useBoardRecoveryRead<EpicsQueryData>(
    childEnabled ? recovery : undefined,
    childKey,
  );
  const children = useQuery({
    queryKey: childKey,
    structuralSharing: shareBoardRows,
    queryFn: ({ signal }) => fetchSubEpics(filters.parent!, apiFetch, undefined, signal),
    refetchOnReconnect: false,
    enabled: childEnabled,
  });

  // Only a fresh parent detail 404 can excuse a failed child read.
  const subEpicsData = parentMissing ? undefined : children.data;
  const subEpicsLoading = !parentMissing && children.isLoading;
  const childrenReady =
    !filters.parent || parentMissing || (recovering ? !!childRead : children.isSuccess);
  const settled =
    roster.fetchStatus === 'idle' &&
    (!parentEnabled || parentLookup.fetchStatus === 'idle') &&
    (!childEnabled || children.fetchStatus === 'idle');
  const ready =
    settled && rosterReady && (!needsParent || parentReady) && !conflicting && childrenReady;
  const retry = () => {
    const recheckGroup = !childrenReady || conflicting;
    if (recheckGroup) setParentAttempt((attempt) => attempt + 1);
    if (!rosterReady || (listedParent && recheckGroup)) {
      void roster.refetch({ cancelRefetch: false });
    } else if (!recheckGroup && parentEnabled && !parentReady) {
      void refetchParent({ cancelRefetch: false });
    }
  };
  const membershipRecovery = ready ? undefined : { retry: settled ? retry : undefined };

  const parentPending =
    needsParent && (epicsPending || parentLookup.isPending || parentLookup.isFetching);
  const parent = needsParent ? (parentLookup.isSuccess ? parentLookup.data : null) : listedParent;
  const projectParent = parent && parent.projectId === selectedProjectId ? parent : null;
  const removedTrackParentMissing =
    removedTrack && needsParent && !parentPending && parentLookup.isSuccess && !projectParent;
  const activeParent =
    projectParent &&
    !projectParent.parentId &&
    (trackFilter === 'all' || (projectParent.trackId ?? 'main') === trackFilter)
      ? projectParent
      : null;
  const trackNames = useMemo(
    () =>
      trackFilter === 'all' && tracks
        ? new Map(tracks.map(({ id, name }) => [id, name]))
        : undefined,
    [trackFilter, tracks],
  );

  const sortedStatuses = useMemo(() => {
    return [...(statusesData?.items ?? [])].sort((a: Status, b: Status) => a.position - b.position);
  }, [statusesData]);

  // Client-side status filtering: filter statuses based on URL filter (for Kanban columns)
  // When filters.status is set, only show those statuses; otherwise show all
  const visibleStatuses = useMemo(() => {
    if (!filters.status || filters.status.length === 0) {
      return sortedStatuses;
    }
    // Create a Set for O(1) lookup - filters.status contains status IDs
    const selectedStatusIds = new Set(filters.status);
    return sortedStatuses.filter((s: Status) => selectedStatusIds.has(s.id));
  }, [sortedStatuses, filters.status]);

  const agentMap = useMemo(() => {
    const map = new Map<string, Agent>();
    for (const agent of agentsData?.items || []) {
      map.set(agent.id, agent);
    }
    return map;
  }, [agentsData]);

  const getAgentName = useCallback(
    (agentId: string | null) => {
      if (!agentId) {
        return null;
      }
      return agentMap.get(agentId)?.name ?? null;
    },
    [agentMap],
  );

  // Expanded child queries live in individual rows. Their accepted results also
  // affect retained selections and confirmations after the row has collapsed.
  const [, refreshMembership] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!selectedProjectId) return;
    return client.getQueryCache().subscribe((event) => {
      if (
        event.type === 'updated' &&
        event.action.type === 'success' &&
        event.query.queryKey[0] === 'epics' &&
        event.query.queryKey[1] === selectedProjectId &&
        event.query.queryKey[2] === backend &&
        event.query.queryKey[3] === 'children'
      )
        refreshMembership();
    });
  }, [client, selectedProjectId, backend]);
  const readMembership = useCallback(
    () => readBoardMembership(client, epicsKey, trackFilter),
    [client, epicsKey, trackFilter],
  );
  const pending = usePendingBoardEdits(epicsKey);
  const visibleEpics = useMemo(() => {
    if (filters.parent && !listedParent && parentLookup.data === null) return [];
    const loaded = filters.parent
      ? (subEpicsData?.items ?? [])
      : (epicsData?.items ?? []).filter((epic) => !epic.parentId);
    const resolve = readMembership();
    const confirmed = loaded
      .map(resolve)
      .filter(
        (epic): epic is Epic => !!epic && (!filters.parent || epic.parentId === filters.parent),
      );
    // Pending creates have no persisted membership yet. Apply the view scope to them too.
    return applyBoardEdits(confirmed, pending, filters.parent).filter(
      (row) =>
        row.projectId === selectedProjectId &&
        (trackFilter === 'all' || (row.trackId ?? 'main') === trackFilter),
    );
  }, [
    epicsData,
    filters.parent,
    subEpicsData,
    readMembership,
    listedParent,
    parentLookup.data,
    pending,
    selectedProjectId,
    trackFilter,
  ]);

  const getEpicsByStatus = useMemo(() => {
    const groups = new Map<string, Epic[]>();
    for (const epic of visibleEpics) {
      const group = groups.get(epic.statusId);
      if (group) group.push(epic);
      else groups.set(epic.statusId, [epic]);
    }
    return (statusId: string) => groups.get(statusId) ?? [];
  }, [visibleEpics]);

  // Batch all persisted roots before applying client-side track or status filters.
  const parentIds = useMemo(() => {
    if (!selectedProjectId || filters.parent) return [];
    return (epicsData?.items ?? [])
      .filter((epic) => !epic.parentId && epic.projectId === selectedProjectId)
      .map((epic) => epic.id)
      .sort();
  }, [selectedProjectId, filters.parent, epicsData]);
  const countQuery = useQuery({
    queryKey: boardCacheKeys.counts(selectedProjectId, backend, archivedFilter, parentIds),
    queryFn: ({ signal }) =>
      fetchSubEpicCountsBatch(selectedProjectId!, parentIds, apiFetch, signal),
    select: countsByParent,
    gcTime: 0,
    enabled: parentIds.length > 0,
    refetchOnReconnect: false,
  });

  const retainedCounts = useBoardBadges(
    epicsKey,
    parentIds,
    countQuery,
    countQuery.data ?? EMPTY_COUNTS,
  );
  const subEpicStatusCountsByEpicId = useMemo(
    () => Object.fromEntries([...retainedCounts].map(([id, { counts }]) => [id, counts])),
    [retainedCounts],
  );

  // A refetch without data starts as pending again, so the earlier errors of the query count too.
  const countsFailed =
    !countQuery.isSuccess && (countQuery.failureCount > 0 || countQuery.errorUpdateCount > 0);
  // The sub-epics of each root in the archive scope of the list. The server applies the labels.
  const subEpicCountsMap = useMemo(() => {
    const map: Record<string, number | null> = {};
    for (const id of parentIds) {
      const known = retainedCounts.get(id);
      if (known) {
        const total = Object.values(known.counts).reduce((sum, count) => sum + count, 0);
        const archived = known.archivedCount;
        map[id] = { active: total - archived, archived, all: total }[archivedFilter];
      } else if (countsFailed) map[id] = null;
    }
    return map;
  }, [parentIds, retainedCounts, countsFailed, archivedFilter]);

  return {
    readMembership,
    membershipRecovery,
    archivedFilter,
    epicsKey,
    rootEpicIds: parentIds,
    statusesData,
    statusesLoading,
    epicsData,
    visibleEpics,
    trackFilter,
    trackFilterPending,
    createScopePending: trackFilterPending || parentPending,
    removedTrackParentMissing,
    parentMissing,
    trackNames,
    agentsData,
    subEpicsData,
    subEpicsLoading: subEpicsLoading || parentPending,
    sortedStatuses,
    visibleStatuses,
    agentMap,
    getAgentName,
    activeParent,
    getEpicsByStatus,
    subEpicStatusCountsByEpicId,
    subEpicCountsMap,
  };
}
