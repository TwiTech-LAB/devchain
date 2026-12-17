import type {
  BulkUpdateEpicsPayload,
  EpicsController,
} from '@/modules/epics/controllers/epics.controller';
import type { Epic } from '@/ui/types';
import { fetchJsonOrThrow } from '@/ui/lib/http-json';
import type { FetchFn } from '@/ui/lib/api-transport';

export type BoardArchivedFilter = 'active' | 'archived' | 'all';

export type { BulkUpdateEpicsPayload };

export async function fetchEpics(
  projectId: string,
  archived: BoardArchivedFilter = 'active',
  fetchFn: FetchFn,
  signal?: AbortSignal,
) {
  const params = new URLSearchParams({ projectId, limit: '1000', type: archived });
  const res = await fetchFn(`/api/epics?${params.toString()}`, { signal });
  if (!res.ok) throw new Error('Failed to fetch epics');
  const page = (await res.json()) as Awaited<ReturnType<EpicsController['listEpics']>>;
  const roots = new Set<string>();
  for (const epic of page.items) {
    if (epic.parentId || epic.projectId !== projectId) continue;
    if (roots.has(epic.id)) throw new Error('Duplicate Board root ID');
    roots.add(epic.id);
  }
  return page;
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

export async function fetchSubEpicCountsBatch(
  projectId: string,
  parentIds: readonly string[],
  fetchFn: FetchFn,
  signal: AbortSignal,
): Promise<Record<string, Record<string, number>>> {
  const { items } = await fetchJsonOrThrow<
    Awaited<ReturnType<EpicsController['countSubEpicsByStatusBatch']>>
  >(
    '/api/epics/sub-epics/counts/batch',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, parentIds }),
      signal,
    },
    'Failed to fetch sub-epic counts',
    fetchFn,
  );
  return Object.fromEntries(items.map(({ parentId, counts }) => [parentId, counts]));
}

export async function createEpic(data: Partial<Epic>, fetchFn: FetchFn) {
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

export async function updateEpic(id: string, data: Partial<Epic>, fetchFn: FetchFn) {
  const res = await fetchFn(`/api/epics/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: 'Failed to update epic' }));
    throw new Error(error.message || 'Failed to update epic');
  }
  return res.json() as Promise<Awaited<ReturnType<EpicsController['updateEpic']>>>;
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

export async function deleteEpic(id: string, fetchFn: FetchFn) {
  const res = await fetchFn(`/api/epics/${id}`, { method: 'DELETE' });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: 'Failed to delete epic' }));
    throw new Error(error.message || 'Failed to delete epic');
  }
}
