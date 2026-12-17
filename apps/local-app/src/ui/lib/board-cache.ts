import type { Query, QueryClient, QueryFilters } from '@tanstack/react-query';
import { agentQueryKeys } from './agents';
import { HOME_BACKEND, type BackendId } from './api-transport';
import type { RealtimeInvalidationRegistry } from './realtime-invalidation-registry';
import { trackRosterQueryKeys } from './tracks';
import type { BoardArchivedFilter } from '@/ui/pages/board/lib/board-api';

type ProjectId = string | null | undefined;
const scope = (projectId: ProjectId, backend: BackendId) => ['epics', projectId, backend] as const;
const counts = (projectId: ProjectId, backend: BackendId) =>
  ['board-child-counts', backend, projectId] as const;

export const boardCacheKeys = {
  all: ['epics'] as const,
  project: (projectId: string) => ['epics', projectId] as const,
  deletions: (projectId: ProjectId, backend = HOME_BACKEND) =>
    ['board-deletions', backend, projectId] as const,
  countBatches: counts,
  list: (projectId: ProjectId, archived: BoardArchivedFilter, backend = HOME_BACKEND) =>
    [...scope(projectId, backend), 'list', archived] as const,
  parentLookup: (projectId: ProjectId, parentId: string | undefined, backend = HOME_BACKEND) =>
    [...scope(projectId, backend), 'parent-lookup', parentId] as const,
  draftParent: (
    projectId: ProjectId,
    backend: BackendId,
    trackId: string | undefined,
    draftId: number | null,
    parentId: string | undefined,
  ) => [...scope(projectId, backend), 'draft-parent', trackId, draftId, parentId] as const,
  childLists: (projectId: ProjectId, backend: BackendId) =>
    [...scope(projectId, backend), 'children'] as const,
  children: (projectId: ProjectId, parentId: string | null, backend = HOME_BACKEND) =>
    [...scope(projectId, backend), 'children', parentId] as const,
  counts: (
    projectId: ProjectId,
    backend: BackendId,
    archived: BoardArchivedFilter,
    parentIds: readonly string[],
  ) => [...counts(projectId, backend), archived, parentIds] as const,
};

export type BoardListKey = ReturnType<typeof boardCacheKeys.list>;

export function boardListScope([, projectId, backend, , archived]: BoardListKey) {
  return { projectId, backend, archived };
}

interface BoardScope {
  projectId: ProjectId;
  backend?: BackendId;
  parentFilter?: string;
}

type EpicEventPayload = {
  epic?: { parentId?: string | null } | null;
  parentId?: string | null;
  changes?: { parentId?: { previous?: string | null; current?: string | null } };
};

function affectedParents(payload: EpicEventPayload): string[] {
  const change = payload.changes?.parentId;
  return [payload.epic?.parentId ?? payload.parentId, change?.previous, change?.current].filter(
    (id): id is string => !!id,
  );
}

// An invalidation during a fetch can be lost when that fetch commits. Join the
// current request and queue at most one more for the same live Query instance.
const trailing = new WeakMap<Query, Promise<void>>();

async function refresh(
  client: QueryClient,
  filters: QueryFilters,
  refetch: boolean,
): Promise<void> {
  if (!refetch) {
    await client.invalidateQueries({ ...filters, refetchType: 'none' });
    return;
  }
  const cache = client.getQueryCache();
  const waiting = cache
    .findAll({ ...filters, type: 'active', fetchStatus: 'fetching' })
    .map((query) => {
      const pending = trailing.get(query);
      if (pending) return pending;
      const next = async () => {
        trailing.delete(query);
        if (cache.get(query.queryHash) === query) {
          await client.invalidateQueries(
            { queryKey: query.queryKey, exact: true },
            { cancelRefetch: false },
          );
        }
      };
      const queued = Promise.resolve(query.promise).then(next, next);
      trailing.set(query, queued);
      return queued;
    });
  await Promise.all([client.invalidateQueries(filters, { cancelRefetch: false }), ...waiting]);
}

export async function refreshBoardCache(
  client: QueryClient,
  {
    projectId,
    backend = HOME_BACKEND,
    parentFilter,
    parents,
    archived,
    includeCounts = true,
    refetch = true,
  }: BoardScope & {
    parents?: string[];
    archived?: BoardArchivedFilter;
    includeCounts?: boolean;
    refetch?: boolean;
  },
): Promise<void> {
  if (!projectId) return;
  const lists = refresh(
    client,
    {
      queryKey: scope(projectId, backend),
      predicate: ({ queryKey }) => {
        const [, , , kind, id] = queryKey;
        if (kind === 'list' && archived) return id === archived;
        if (kind === 'children' && parents)
          return parents.length ? parents.includes(String(id)) : id === parentFilter;
        return true;
      },
    },
    refetch,
  );
  const batch =
    includeCounts &&
    refresh(
      client,
      {
        queryKey: archived ? [...counts(projectId, backend), archived] : counts(projectId, backend),
      },
      refetch,
    );
  await Promise.all([lists, batch]);
}

export function createBoardInvalidationRegistry(context: BoardScope): RealtimeInvalidationRegistry {
  const { projectId } = context;
  if (!projectId) return [];
  const match = (topic: string) => topic === `project/${projectId}/epics`;
  const matchState = (topic: string) => topic === `project/${projectId}/state`;
  const trackEntries: RealtimeInvalidationRegistry[number]['entries'] = trackRosterQueryKeys(
    projectId,
  ).map((queryKey) => ({ kind: 'invalidate', queryKey: [...queryKey] }));
  const all: RealtimeInvalidationRegistry[number]['entries'] = [
    {
      kind: 'custom-handler',
      handler: (_payload, client) => {
        void refreshBoardCache(client, context);
      },
    },
  ];
  const entries: RealtimeInvalidationRegistry[number]['entries'] = [
    {
      kind: 'custom-handler',
      handler: (payload, client) => {
        const parents = affectedParents(payload);
        void refreshBoardCache(client, { ...context, parents, includeCounts: parents.length > 0 });
      },
    },
  ];
  return [
    {
      match: matchState,
      type: 'agent.deleted',
      entries: [{ kind: 'invalidate', queryKey: [...agentQueryKeys.project(projectId)] }],
    },
    ...['track.created', 'track.updated'].map((type) => ({
      match: matchState,
      type,
      entries: trackEntries,
    })),
    { match: matchState, type: 'track.removed', entries: [...trackEntries, ...all] },
    ...['created', 'updated', 'deleted'].map((type) => ({ match, type, entries })),
    { match, type: 'remote-synced', entries: all },
  ];
}
