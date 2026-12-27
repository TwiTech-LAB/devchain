import { queryOptions, type QueryClient } from '@tanstack/react-query';
import type { EpicsController } from '@/modules/epics/controllers/epics.controller';
import type { Epic } from '@/ui/types';
import type { FetchFn } from './api-transport';
import { fetchJsonOrThrow } from './http-json';
import { exactTopic, type RealtimeInvalidationRegistry } from './realtime-invalidation-registry';

export interface EpicDetail extends Epic {
  skillsRequired: string[] | null;
}

/** Single-epic reads and the children of one open epic. The Board lists belong to `board-cache.ts`. */
export const epicQueryKeys = {
  /** Prefix of every single-epic read. */
  root: ['epic'] as const,
  detail: <T extends string | null | undefined>(epicId: T) => ['epic', epicId] as const,
  relationTarget: (epicId: string | null) => ['epic', 'relation-target', epicId] as const,
  children: <T extends string | undefined>(parentId: T) => ['sub-epics', parentId] as const,
};

export function fetchEpic(
  fetchFn: FetchFn,
  epicId: string,
  signal?: AbortSignal,
): Promise<EpicDetail> {
  return fetchJsonOrThrow(
    `/api/epics/${encodeURIComponent(epicId)}`,
    { signal },
    'Failed to fetch epic',
    fetchFn,
  );
}

/** The most epics that one list or batch request can name. */
export const EPIC_BATCH_LIMIT = 1000;

/** Reads a batch route for any number of epics. One failed part fails the whole read. */
export async function readEpicBatches<T>(
  epicIds: readonly string[],
  read: (part: readonly string[]) => Promise<readonly T[]>,
): Promise<T[]> {
  const parts: (readonly string[])[] = [];
  for (let start = 0; start < epicIds.length; start += EPIC_BATCH_LIMIT)
    parts.push(epicIds.slice(start, start + EPIC_BATCH_LIMIT));
  return (await Promise.all(parts.map(read))).flat();
}

export async function fetchSubEpics(
  parentId: string,
  fetchFn: FetchFn,
  offset?: number,
  signal?: AbortSignal,
) {
  const params = new URLSearchParams({ parentId });
  if (offset !== undefined) params.set('offset', String(offset));
  const res = await fetchFn(`/api/epics?${params}`, signal ? { signal } : undefined);
  if (!res.ok) throw new Error('Failed to fetch sub-epics');
  return res.json() as Promise<Awaited<ReturnType<EpicsController['listEpics']>>>;
}

/** A refused write throws `SessionApiError`, so callers can recognize a version conflict. */
export function updateEpic(id: string, data: Partial<EpicDetail>, fetchFn: FetchFn) {
  return fetchJsonOrThrow<Awaited<ReturnType<EpicsController['updateEpic']>>>(
    `/api/epics/${id}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    },
    'Failed to update epic',
    fetchFn,
  );
}

export const epicQueries = {
  detail: (fetchFn: FetchFn, epicId: string | null | undefined) =>
    queryOptions({
      queryKey: epicQueryKeys.detail(epicId),
      queryFn: ({ signal }) => fetchEpic(fetchFn, epicId!, signal),
    }),
  children: (fetchFn: FetchFn, parentId: string | undefined) =>
    queryOptions({
      queryKey: epicQueryKeys.children(parentId),
      queryFn: ({ signal }) => fetchSubEpics(parentId!, fetchFn, undefined, signal),
    }),
};

type EpicEventPayload = {
  epicId?: string;
  /** A cascade clear sends a snapshot here and no `epicId` or `parentId`. */
  epic?: { id?: string; parentId?: string | null } | null;
  parentId?: string | null;
  changes?: {
    parentId?: { previous?: string | null; current?: string | null };
    trackId?: unknown;
  };
};

/** The parents whose child list an epic event changes: both of them after a move. */
export function affectedParents(payload: EpicEventPayload): string[] {
  const change = payload.changes?.parentId;
  return [payload.epic?.parentId ?? payload.parentId, change?.previous, change?.current].filter(
    (id): id is string => !!id,
  );
}

function refreshDetail(client: QueryClient, epicId: string): void {
  void client.invalidateQueries({ queryKey: epicQueryKeys.detail(epicId) });
}

export function refreshSubEpics(client: QueryClient, parentId: string): void {
  void client.invalidateQueries({ queryKey: epicQueryKeys.children(parentId) });
}

/** Refreshes an open epic and its children, for a change that names no epic or may have been missed. */
export function refreshOpenEpic(client: QueryClient, epicId: string): void {
  refreshDetail(client, epicId);
  refreshSubEpics(client, epicId);
}

/**
 * Keeps one open epic and its children current, so the next versioned save
 * sends the current version. The Board sync owns only the `['epics', …]` list
 * families and is not mounted on the epic route.
 */
export function createOpenEpicInvalidationRegistry(
  projectId: string,
  epicId: string,
): RealtimeInvalidationRegistry {
  const matchEpics = exactTopic(`project/${projectId}/epics`);
  const matchState = exactTopic(`project/${projectId}/state`);
  const both: RealtimeInvalidationRegistry[number]['entries'] = [
    { kind: 'custom-handler', handler: (_payload, client) => refreshOpenEpic(client, epicId) },
  ];
  const childList: RealtimeInvalidationRegistry[number]['entries'] = [
    {
      kind: 'custom-handler',
      handler: (payload, client) => {
        if (affectedParents(payload).includes(epicId)) refreshSubEpics(client, epicId);
      },
    },
  ];
  return [
    { match: matchEpics, type: 'created', entries: childList },
    { match: matchEpics, type: 'deleted', entries: childList },
    {
      match: matchEpics,
      type: 'updated',
      entries: [
        ...childList,
        {
          kind: 'custom-handler',
          handler: (payload: EpicEventPayload, client) => {
            if ((payload.epicId ?? payload.epic?.id) !== epicId) return;
            refreshDetail(client, epicId);
            // A track transfer moves the children with their parent.
            if (payload.parentId == null && payload.changes?.trackId !== undefined) {
              refreshSubEpics(client, epicId);
            }
          },
        },
      ],
    },
    // A replica apply may change any epic of the project.
    { match: matchEpics, type: 'remote-synced', entries: both },
    // Both removals clear assignees and raise epic versions, with no event for each epic.
    { match: matchState, type: 'track.removed', entries: both },
    { match: matchState, type: 'agent.deleted', entries: both },
  ];
}
