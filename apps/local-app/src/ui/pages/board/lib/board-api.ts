import type {
  BulkUpdateEpicsPayload,
  EpicsController,
} from '@/modules/epics/controllers/epics.controller';
import type { Epic } from '@/ui/types';
import type { SubEpicStatusCounts } from '@/modules/storage/interfaces/storage.interface';
import { isRemediationSourceKind } from '@/modules/storage/models/domain.models';
import { EPIC_BATCH_LIMIT, fetchSubEpics, readEpicBatches } from '@/ui/lib/epics';
import { fetchJsonOrThrow } from '@/ui/lib/http-json';
import type { BackendId, FetchFn } from '@/ui/lib/api-transport';
import { boardCacheKeys, type BoardArchivedFilter } from '@/ui/lib/board-cache';
import { shareBoardRows } from '@/ui/lib/board-snapshot';

export type { BulkUpdateEpicsPayload };
export { fetchSubEpics, updateEpic } from '@/ui/lib/epics';

/** One definition for all observers of a row's sub-epics, so that they cannot disagree. */
export function subEpicsQuery(
  projectId: string,
  parentId: string,
  backend: BackendId,
  fetchFn: FetchFn,
) {
  return {
    queryKey: boardCacheKeys.children(projectId, parentId, backend),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      fetchSubEpics(parentId, fetchFn, undefined, signal),
    staleTime: 30000,
    structuralSharing: shareBoardRows,
    refetchOnReconnect: false,
  };
}

type EpicPage = Awaited<ReturnType<EpicsController['listEpics']>>;

/**
 * Every top-level epic. Sub-epics stay out, so that they cannot use up the places of older roots.
 * One request holds all roots of most projects. More pages follow only when `total` asks for them.
 */
export async function fetchEpics(
  projectId: string,
  archived: BoardArchivedFilter = 'active',
  fetchFn: FetchFn,
  signal?: AbortSignal,
): Promise<EpicPage> {
  const params = new URLSearchParams({
    projectId,
    limit: String(EPIC_BATCH_LIMIT),
    type: archived,
    parentOnly: 'true',
  });
  const readPage = async (offset: number) => {
    if (offset) params.set('offset', String(offset));
    else params.delete('offset');
    const res = await fetchFn(`/api/epics?${params.toString()}`, { signal });
    if (!res.ok) throw new Error('Failed to fetch epics');
    const page = (await res.json()) as EpicPage;
    const roots = new Set<string>();
    for (const epic of page.items) {
      if (epic.parentId || epic.projectId !== projectId) continue;
      if (roots.has(epic.id)) throw new Error('Duplicate Board root ID');
      roots.add(epic.id);
    }
    return page;
  };

  for (let attempt = 1; ; attempt += 1) {
    const first = await readPage(0);
    const rows = new Map(first.items.map((row) => [row.id, row]));
    let page = first;
    let read = first.items.length;
    while (page.items.length === EPIC_BATCH_LIMIT && page.total > read) {
      page = await readPage(read);
      read += page.items.length;
      for (const row of page.items) {
        const known = rows.get(row.id);
        if (!known || row.version >= known.version) rows.set(row.id, row);
      }
    }
    if (page === first) return first;
    // The latest change comes first, so a write during the read moves rows between the pages. A
    // root can then be missing. Read once more; a change event also refreshes the list later.
    const settled = page.total === first.total && page.total === rows.size;
    if (settled || attempt === 2) return { ...first, items: [...rows.values()], total: page.total };
  }
}

export async function fetchBoardParent(
  parentId: string,
  fetchFn: FetchFn,
  signal?: AbortSignal,
): Promise<Epic | null> {
  const res = await fetchFn(`/api/epics/${encodeURIComponent(parentId)}`, { signal });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('Failed to fetch parent epic');
  return res.json() as Promise<Epic>;
}

export type SubEpicCounts = Omit<SubEpicStatusCounts, 'parentId'>;

export async function fetchSubEpicCountsBatch(
  projectId: string,
  parentIds: readonly string[],
  fetchFn: FetchFn,
  signal: AbortSignal,
): Promise<Record<string, SubEpicCounts>> {
  const items = await readEpicBatches(parentIds, async (part) => {
    const batch = await fetchJsonOrThrow<
      Awaited<ReturnType<EpicsController['countSubEpicsByStatusBatch']>>
    >(
      '/api/epics/sub-epics/counts/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, parentIds: part }),
        signal,
      },
      'Failed to fetch sub-epic counts',
      fetchFn,
    );
    return batch.items;
  });
  return Object.fromEntries(items.map(({ parentId, ...counts }) => [parentId, counts]));
}

export type CreateEpicInput = Partial<Epic> & {
  relation?: { relatedEpicId: string; relation: 'related' };
};

export async function fetchRemediationSources(
  projectId: string,
  trackId: string | undefined,
  fetchFn: FetchFn,
  signal: AbortSignal,
): Promise<Epic[]> {
  const params = new URLSearchParams({
    projectId,
    track: trackId ?? 'main',
    type: 'all',
    limit: '1000',
  });
  const roots: Epic[] = [];
  let offset = 0;
  while (true) {
    params.set('offset', String(offset));
    const page = await fetchJsonOrThrow<Awaited<ReturnType<EpicsController['listEpics']>>>(
      `/api/epics?${params}`,
      { signal },
      'Could not load original phases.',
      fetchFn,
    );
    for (const epic of page.items) {
      if (
        epic.projectId === projectId &&
        !epic.parentId &&
        (epic.trackId ?? undefined) === trackId &&
        (!epic.kind || isRemediationSourceKind(epic.kind))
      )
        roots.push(epic);
    }
    offset += page.items.length;
    if (!page.items.length || !page.total || offset >= page.total) return roots;
  }
}

export async function createEpic(data: CreateEpicInput, fetchFn: FetchFn) {
  const res = await fetchFn('/api/epics', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: 'Failed to create epic' }));
    throw new Error(error.message || 'Failed to create epic');
  }
  return res.json() as Promise<Awaited<ReturnType<EpicsController['createEpic']>>>;
}

export async function bulkUpdateEpicsApi(payload: BulkUpdateEpicsPayload, fetchFn: FetchFn) {
  return fetchJsonOrThrow<Awaited<ReturnType<EpicsController['bulkUpdateEpics']>>>(
    '/api/epics/bulk-update',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    'Failed to apply bulk updates',
    fetchFn,
  );
}

export async function deleteEpic(id: string, fetchFn: FetchFn, expectedParentId?: string | null) {
  const query = expectedParentId ? `?${new URLSearchParams({ expectedParentId })}` : '';
  const res = await fetchFn(`/api/epics/${id}${query}`, { method: 'DELETE' });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: 'Failed to delete epic' }));
    throw new Error(error.message || 'Failed to delete epic');
  }
}
