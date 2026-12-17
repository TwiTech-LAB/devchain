import type { QueryClient } from '@tanstack/react-query';
import { HOME_BACKEND, type BackendId } from './api-transport';
import type { Epic, EpicsQueryData } from '@/ui/types';
import type { BulkUpdateEpicsPayload } from '@/ui/pages/board/lib/board-api';
import { boardCacheKeys, boardListScope, type BoardListKey } from './board-cache';

export type BoardMembership = (epic: Epic) => Epic | undefined;

function complete(page: EpicsQueryData | undefined) {
  return !!page?.items && !page.offset && page.total === page.items.length;
}

// A parent DELETE confirms the old association, not the identity of every
// child. A child moved before the cascade can reappear under a different parent.
export function isBoardDeleted(deleted: ReadonlySet<string> | undefined, row: Epic) {
  return !!deleted && (deleted.has(row.id) || (!!row.parentId && deleted.has(row.parentId)));
}

function updateBoardPages(
  client: QueryClient,
  projectId: string,
  parentId: string,
  backend: BackendId,
  update: (page: EpicsQueryData | undefined) => EpicsQueryData | undefined,
) {
  for (const type of ['active', 'archived', 'all'] as const) {
    client.setQueryData<EpicsQueryData>(boardCacheKeys.list(projectId, type, backend), update);
  }
  client.setQueryData<EpicsQueryData>(
    boardCacheKeys.children(projectId, parentId, backend),
    update,
  );
}

export function recordBoardDeletion(client: QueryClient, target: Epic, backend: BackendId) {
  const { projectId, id, parentId } = target;
  client.setQueryData<ReadonlySet<string>>(
    boardCacheKeys.deletions(projectId, backend),
    (previous) => new Set(previous).add(id),
  );

  updateBoardPages(client, projectId, parentId ?? id, backend, (data) => {
    if (!data) return;
    const items = data.items.filter(
      (row) => row.projectId !== projectId || (row.id !== id && row.parentId !== id),
    );
    // Rewriting an unchanged query can also clear its error or invalidation.
    const removed = data.items.length - items.length;
    return removed
      ? { ...data, items, ...(data.total !== undefined && { total: data.total - removed }) }
      : undefined;
  });
}

// Resolve a previously observed row against the unfiltered Board cache. Call again
// at action time because a cache write can precede the next React commit.
export function readBoardMembership(
  client: QueryClient,
  key: BoardListKey,
  track: string,
): BoardMembership {
  const { projectId, backend } = boardListScope(key);
  const deleted = client.getQueryData<ReadonlySet<string>>(
    boardCacheKeys.deletions(projectId, backend),
  );
  const roster = client.getQueryState<EpicsQueryData>(key);
  let rows: Map<string, Epic> | undefined;
  const completeList =
    roster?.status === 'success' && !roster.isInvalidated && complete(roster.data);
  const matches = (epic: Epic) =>
    !!projectId &&
    epic.projectId === projectId &&
    (track === 'all' || (epic.trackId ?? 'main') === track);

  return (snapshot) => {
    if (snapshot.projectId !== projectId || isBoardDeleted(deleted, snapshot)) return undefined;
    rows ??= new Map(roster?.data?.items?.map((row) => [row.id, row]));
    const listed = rows.get(snapshot.id);
    if (!listed && !snapshot.parentId && completeList) return undefined;
    let current = listed && listed.version >= snapshot.version ? listed : snapshot;
    if (current.parentId) {
      const parentId = current.parentId;
      const children = client.getQueryState<EpicsQueryData>(
        boardCacheKeys.children(projectId, parentId, backend),
      );
      const child = children?.data?.items?.find((row) => row.id === current.id);
      if (child && child.version > current.version) current = child;
      if (
        !child &&
        (!listed || (children?.dataUpdatedAt ?? 0) > (roster?.dataUpdatedAt ?? 0)) &&
        children?.status === 'success' &&
        !children.isInvalidated &&
        complete(children.data)
      )
        return undefined;
      // A group moves atomically. An expanded row may still be from the prior track.
      const root = rows.get(parentId);
      const lookup = client.getQueryData<Epic | null>(
        boardCacheKeys.parentLookup(projectId, parentId, backend),
      );
      const parent = root && (!lookup || root.version >= lookup.version) ? root : lookup;
      if (parent === null || (parent && !matches(parent))) return undefined;
    }
    if (current.parentId !== snapshot.parentId) return undefined;
    return matches(current) ? current : undefined;
  };
}

export function recordBoardTransfer(
  client: QueryClient,
  projectId: string,
  payload: BulkUpdateEpicsPayload,
  result: Epic[],
  backend = HOME_BACKEND,
) {
  const { parentId, targetTrackId } = payload;
  if (!parentId || targetTrackId === undefined) return;
  const updated = new Map(result.map((row) => [row.id, row]));
  const updates = new Map(payload.updates.map((update) => [update.id, update]));
  const move = (row: Epic) => {
    const update = updates.get(row.id);
    if (!update || row.projectId !== projectId || row.version > update.version) return row;
    return (
      updated.get(row.id) ?? {
        ...row,
        ...update,
        trackId: targetTrackId,
        version: update.version + 1,
      }
    );
  };
  updateBoardPages(
    client,
    projectId,
    parentId,
    backend,
    (data) => data && { ...data, items: data.items.map(move) },
  );
  client.setQueryData<Epic | null>(
    boardCacheKeys.parentLookup(projectId, parentId, backend),
    (row) => row && move(row),
  );
}
