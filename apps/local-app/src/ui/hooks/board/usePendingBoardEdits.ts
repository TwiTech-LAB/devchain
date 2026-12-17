import { skipToken, useQuery, type QueryClient } from '@tanstack/react-query';
import type { BoardListKey } from '@/ui/lib/board-cache';
import type { Epic } from '@/ui/types';

type Edit =
  | { kind: 'create'; data: Partial<Epic> }
  | { kind: 'update'; id: string; data: Partial<Epic> }
  | { kind: 'delete'; id: string };
type Pending = Edit & { token: number; timestamp: string };
let sequence = 0;
export const pendingKey = (list: BoardListKey) => ['board-pending', ...list] as const;

// Keep the server snapshot intact. Concurrent writes and the drag debounce
// each own one removable edit, even when a refresh replaces the list.
export function stageBoardEdit(client: QueryClient, list: BoardListKey, edit: Edit) {
  const key = pendingKey(list);
  const token = ++sequence;
  const timestamp = new Date().toISOString();
  client.setQueryData<Pending[]>(key, (old = []) => [...old, { ...edit, token, timestamp }]);
  return () => {
    client.setQueryData<Pending[]>(key, (old) => old?.filter((item) => item.token !== token));
  };
}

export function usePendingBoardEdits(list: BoardListKey) {
  return useQuery<Pending[]>({ queryKey: pendingKey(list), queryFn: skipToken }).data;
}

export function applyBoardEdits(
  items: Epic[],
  pending: Pending[] | undefined,
  parentId?: string,
): Epic[] {
  if (!pending?.length) return items;
  let rows = items;
  for (const edit of pending) {
    if (edit.kind === 'create') {
      if ((edit.data.parentId ?? undefined) !== parentId) continue;
      const row: Epic = {
        projectId: edit.data.projectId ?? '',
        parentId: null,
        statusId: '',
        title: '',
        tags: [],
        createdBy: null,
        agentId: null,
        description: null,
        createdAt: edit.timestamp,
        updatedAt: edit.timestamp,
        ...edit.data,
        id: 'temp-' + edit.token,
        version: 1,
      };
      rows = [row, ...rows];
    } else if (edit.kind === 'delete') {
      rows = rows.filter((row) => row.id !== edit.id);
    } else {
      rows = rows.map((row) =>
        row.id === edit.id && (edit.data.version === undefined || row.version === edit.data.version)
          ? { ...row, ...edit.data }
          : row,
      );
    }
  }
  return rows;
}
