import { replaceEqualDeep, type QueryClient, type QueryKey } from '@tanstack/react-query';
import type { Epic, EpicsQueryData, Status } from '@/ui/types';
import { boardCacheKeys, boardListScope, type BoardListKey } from './board-cache';
import { statusQueryKeys } from './statuses';

type Snapshot = EpicsQueryData & {
  // A deleted ID stays excluded until a list omits it. An archive move
  // can also be superseded by a higher version moving the epic back.
  excluded?: ReadonlyMap<string, number>;
};

type BoardWrite = { kind: 'create' | 'update'; row: Epic } | { kind: 'delete'; id: string };

// Network pages may reorder rows. Reuse equal rows by ID and never
// replace a confirmed version with a lower version.
export function shareBoardRows(previous: unknown, next: unknown) {
  const old = previous as Snapshot | undefined;
  const fresh = next as Snapshot;
  if (!old?.items || fresh.excluded) return fresh;

  const byId = new Map(old.items.map((row) => [row.id, row]));
  const excluded = new Map<string, number>();
  const items: Epic[] = [];
  for (const row of fresh.items) {
    const floor = old.excluded?.get(row.id);
    if (floor !== undefined && row.version <= floor) {
      excluded.set(row.id, floor);
      continue;
    }
    const prior = byId.get(row.id);
    items.push(prior && prior.version > row.version ? prior : replaceEqualDeep(prior, row));
  }
  if (excluded.size) return { ...fresh, items, excluded };
  if (items.length === old.items.length && items.every((row, i) => row === old.items[i])) {
    return replaceEqualDeep(old, { ...fresh, items: old.items });
  }
  return { ...fresh, items };
}

function inArchiveScope(
  client: QueryClient,
  { projectId, archived }: ReturnType<typeof boardListScope>,
  row: Epic,
) {
  if (archived === 'all') return true;
  const status = client
    .getQueryData<{ items: Status[] }>(statusQueryKeys.project(projectId))
    ?.items?.find((s) => s.id === row.statusId);
  return !status || /archiv/i.test(status.label) === (archived === 'archived');
}

function patchPage(
  page: Snapshot,
  current: Epic | undefined,
  write: BoardWrite,
  belongs: boolean,
  childPage: boolean,
): Snapshot {
  const id = write.kind === 'delete' ? write.id : write.row.id;
  const excluded = new Map(page.excluded);
  let items: Epic[];
  let delta = 0;
  if (write.kind === 'delete' || !belongs) {
    items = page.items.filter((item) => {
      if (item.id !== id && !(write.kind === 'delete' && item.parentId === id)) return true;
      // A cascade confirms the old parent association only. A surviving child
      // can reappear under a different parent on the next authoritative read.
      if (item.id === id) excluded.set(id, write.kind === 'delete' ? Infinity : write.row.version);
      return false;
    });
    delta = items.length - page.items.length;
    if (!delta) return page;
  } else {
    const { row } = write;
    if ((excluded.get(id) ?? 0) >= row.version) return page;
    if (current) {
      items = page.items.map((item) => (item.id === id ? replaceEqualDeep(item, row) : item));
    } else {
      if (write.kind !== 'create') return page;
      // The root list is newest first and holds all pages. The child endpoint is oldest first.
      items = childPage ? [...page.items, row].slice(0, page.limit ?? 100) : [row, ...page.items];
      delta = 1;
    }
    excluded.delete(id);
  }
  return {
    ...page,
    items,
    excluded,
    ...(page.total !== undefined && { total: page.total + delta }),
  };
}

// A changed root set mounts its own count query. The caller must not
// also refresh the old batch in that case.
export function publishBoardWrite(
  client: QueryClient,
  list: BoardListKey,
  write: BoardWrite,
  cancelReads = true,
): boolean {
  const scope = boardListScope(list);
  const { projectId, backend } = scope;
  const id = write.kind === 'delete' ? write.id : write.row.id;
  const row = write.kind === 'delete' ? undefined : write.row;
  if (!projectId || !id || (row && row.projectId !== projectId)) return false;

  function publish(key: QueryKey, parent?: string) {
    const page = client.getQueryData<Snapshot>(key);
    // The project list holds roots only.
    const belongs =
      !!row &&
      (parent ? row.parentId === parent : !row.parentId && inArchiveScope(client, scope, row));
    const current = page?.items.find((item) => item.id === id);
    if (parent && !current && !belongs && parent !== id) return false;
    if (row && current && current.version > row.version) return false;
    // A read begun before this write can omit the create or contain the
    // deleted row. Cancel only this page, then start a fresh read on settle.
    if (cancelReads) void client.cancelQueries({ queryKey: key, exact: true });
    const insert = write.kind === 'create' && belongs;
    if (!page && (!insert || !client.getQueryCache().find({ queryKey: key })?.isActive()))
      return false;
    const before: Snapshot = page ?? { items: [] };
    const after = patchPage(before, current, write, belongs, !!parent);
    if (after === before) return false;
    client.setQueryData(key, after);
    if (parent) return false;
    if (current && row && belongs) return Boolean(current.parentId) !== Boolean(row.parentId);
    const roots = new Set(before.items.filter((item) => !item.parentId).map((item) => item.id));
    const retained = after.items.filter((item) => !item.parentId);
    return retained.length !== roots.size || retained.some((item) => !roots.has(item.id));
  }

  const rootsChanged = publish(list);
  for (const [key] of client.getQueriesData({
    queryKey: boardCacheKeys.childLists(projectId, backend),
  })) {
    if (typeof key[4] === 'string') publish(key, key[4]);
  }
  return rootsChanged;
}
