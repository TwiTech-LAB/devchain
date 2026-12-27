import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { Epic } from '@/ui/types';
import { BackendContext } from '@/ui/lib/backend-context';
import { buildApiUrl, createApiFetch } from '@/ui/lib/api-transport';
import type { BoardFilterParams } from '@/ui/lib/url-filters';
import { boardCacheKeys } from '@/ui/lib/board-cache';
import { useAppSocket } from './useAppSocket';
import { useBoardData } from './useBoardData';
import { useBoardDragDrop } from './useBoardDragDrop';
import { useBoardMutations } from './useBoardMutations';
import { useBoardSync } from './useBoardSync';

jest.mock('./useAppSocket', () => ({ useAppSocket: jest.fn() }));

function root(i: number): Epic {
  return {
    id: 'root-' + i,
    projectId: 'one',
    title: 'Root ' + i,
    description: null,
    tags: [],
    parentId: null,
    statusId: 'todo',
    createdBy: null,
    agentId: null,
    version: 1,
    createdAt: '',
    updatedAt: '',
  };
}

function deleteRequest(target: Epic) {
  return { target, canDelete: () => true, onDispatch: jest.fn() };
}

function hold() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const json = (data: unknown, status = 200) =>
  ({
    ok: status === 200,
    status,
    json: async () => JSON.parse(JSON.stringify(data)) as unknown,
  }) as Response;
const original = global.fetch;
afterEach(() => {
  global.fetch = original;
  jest.useRealTimers();
});

function setup(count = 200, filters: BoardFilterParams = {}) {
  const toast = jest.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const requests: { projectId: string; parentIds: string[] }[] = [];
  const state = {
    rows: Array.from({ length: count }, (_, i) => root(i)),
    lists: 0,
    offsets: [] as number[],
    afterPage: undefined as (() => void) | undefined,
    singles: 0,
    version: 1,
    read: undefined as Promise<void> | undefined,
    write: undefined as Promise<void> | undefined,
    remote: false,
    countDelay: undefined as Promise<void> | undefined,
    failCounts: false,
    projectId: 'one',
    failRead: false,
    failWrite: false,
    confirmed: undefined as Epic | undefined,
    childRows: [] as Epic[],
    childCounts: {} as Record<string, number>,
    archivedCount: 0,
    writes: [] as Partial<Epic>[],
    failList: false,
  };
  global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    const path = url.pathname.replace(/^\/r\/vm/, '');
    if (path === '/api/epics/sub-epics/counts/batch') {
      const body = JSON.parse(String(init?.body)) as (typeof requests)[number];
      requests.push(body);
      const items = body.parentIds.map((parentId) => ({
        parentId,
        counts: { todo: parentId === 'root-0' ? state.version : 1, ...state.childCounts },
        archivedCount: state.archivedCount,
      }));
      await (state.countDelay ?? state.read);
      return state.failRead || state.failCounts ? json({}, 503) : json({ items });
    }
    if (url.pathname.endsWith('/sub-epics/counts')) state.singles++;
    if (init?.method && init.method !== 'GET') {
      const response = state.confirmed;
      state.writes.push(JSON.parse(String(init.body ?? '{}')) as Partial<Epic>);
      await state.write;
      return state.failWrite ? json({}, 409) : json(response ?? {});
    }
    if (path === '/api/epics' && url.searchParams.has('projectId')) {
      state.lists++;
      const parentOnly = url.searchParams.get('parentOnly') === 'true';
      const rows = state.rows.filter((row) => !parentOnly || !row.parentId);
      const limit = Number(url.searchParams.get('limit'));
      const offset = Number(url.searchParams.get('offset'));
      state.offsets.push(offset);
      const items = rows.slice(offset, offset + limit);
      state.afterPage?.();
      await state.read;
      return state.failList ? json({}, 503) : json({ items, total: rows.length, limit, offset });
    }
    if (path === '/api/epics' && url.searchParams.has('parentId')) {
      const items = state.childRows;
      await state.read;
      return state.failList ? json({}, 503) : json({ items });
    }
    return json({ items: [] });
  });
  const bindings = new Map([['one', 'vm']]);
  const remote = {
    activeBackend: 'vm',
    activeRemote: null,
    bindings,
    ready: true,
    bindingsError: null,
    retry: jest.fn(),
    apiFetch: createApiFetch(() => ({ bindings, activeProjectId: 'one', authority: 'known' })),
    buildApiUrl,
  };
  const hook = renderHook(
    (params: BoardFilterParams) => {
      const data = useBoardData({
        selectedProjectId: state.projectId,
        filters: params,
        tracks: [],
        tracksPending: false,
      });
      useBoardSync({ selectedProjectId: state.projectId, parentFilter: params.parent });
      const writes = useBoardMutations({ epicsKey: data.epicsKey, toast });
      const drag = useBoardDragDrop({
        epicsKey: data.epicsKey,
        parentFilter: params.parent,
        onDropStatusChange: writes.mutateUpdateEpicStatus,
      });
      return { ...data, ...writes, ...drag };
    },
    {
      initialProps: filters,
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>
          <BackendContext.Provider value={state.remote ? remote : undefined}>
            {children}
          </BackendContext.Provider>
        </QueryClientProvider>
      ),
    },
  );
  const socket = () => jest.mocked(useAppSocket).mock.calls.at(-1)![0];
  const change = (parentId: string | null = 'root-0') =>
    socket().message({
      topic: 'project/one/epics',
      type: 'updated',
      payload: { parentId, epicId: 'root-0', changes: { title: { current: 'partial' } } },
    });
  const counts = () => hook.result.current.subEpicStatusCountsByEpicId;
  const ready = () => waitFor(() => expect(counts()['root-0']?.todo).toBe(1));
  return { ...hook, client, toast, state, requests, socket, change, counts, ready };
}

it('reads the loaded root set once per load, reconnect and timer, independent of status filtering', async () => {
  jest.useFakeTimers();
  const h = setup();
  await h.ready();
  expect(h.requests).toEqual([
    { projectId: 'one', parentIds: h.state.rows.map((e) => e.id).sort() },
  ]);
  h.rerender({ status: ['done'] });
  act(() => h.change(null));
  await waitFor(() => expect(h.state.lists).toBe(2));
  expect(h.requests).toHaveLength(1);
  act(() => h.socket().connect());
  await waitFor(() => expect(h.requests).toHaveLength(2));
  await act(async () => jest.advanceTimersByTimeAsync(60000));
  expect(h.requests).toHaveLength(3);
  expect(h.state.singles).toBe(0);
});

it.each([{}, { parent: 'root-0' }])('skips count reads without a root view %j', async (filters) => {
  const h = setup(filters.parent ? 2 : 0, filters);
  await waitFor(() => expect(h.result.current.epicsData).toBeDefined());
  expect(h.requests).toHaveLength(0);
  expect(h.state.singles).toBe(0);
});

it('coalesces overlapping notifications into one trailing list and count read and shares equal records', async () => {
  const h = setup(2);
  await h.ready();
  const other = h.counts()['root-1'];
  const row = h.result.current.visibleEpics[1];
  const read = hold();
  h.state.read = read.promise;
  act(() => h.change());
  h.state.version = 2;
  h.state.rows = [{ ...root(0), title: 'Authoritative' }, root(1)];
  act(() => {
    h.change();
    h.change();
    h.change();
  });
  expect(h.requests).toHaveLength(2);
  expect(h.state.lists).toBe(2);
  read.release();
  await waitFor(() => expect(h.counts()['root-0'].todo).toBe(2));
  expect(h.requests).toHaveLength(3);
  expect(h.state.lists).toBe(3);
  expect(h.counts()['root-1']).toBe(other);
  expect(h.result.current.visibleEpics[1]).toBe(row);
  expect(h.result.current.visibleEpics[0].title).toBe('Authoritative');
});

it('retains the last good batch on failure and accepts the next refresh', async () => {
  const h = setup(1);
  await h.ready();
  const previous = h.counts();
  h.state.failRead = true;
  act(() => h.change());
  await waitFor(() => expect(h.client.isFetching()).toBe(0));
  expect(h.counts()).toBe(previous);
  h.state.failRead = false;
  h.state.version = 3;
  act(() => h.change());
  await waitFor(() => expect(h.counts()['root-0'].todo).toBe(3));
});

it('drops only the rejected create at the 1000-root limit, preserving a concurrent child change', async () => {
  const h = setup(1000);
  await h.ready();
  const write = hold();
  h.state.write = write.promise;
  h.state.failWrite = true;
  act(() =>
    h.result.current.createMutation.mutate({
      title: 'Pending',
      projectId: 'one',
      parentId: null,
      statusId: 'todo',
    }),
  );
  await waitFor(() => expect(h.result.current.visibleEpics).toHaveLength(1001));
  h.state.version = 2;
  h.state.rows = h.state.rows.map((e) => (e.id === 'root-0' ? { ...e, title: 'Latest' } : e));
  act(() => h.change());
  await waitFor(() => expect(h.counts()['root-0'].todo).toBe(2));
  write.release();
  await waitFor(() => expect(h.result.current.createMutation.isError).toBe(true));
  expect(h.result.current.visibleEpics).toHaveLength(1000);
  expect(h.result.current.visibleEpics[0].title).toBe('Latest');
  expect(h.counts()['root-0'].todo).toBe(2);
  expect(h.requests).toHaveLength(3);
  for (const request of h.requests)
    expect(request.parentIds).toEqual(h.state.rows.map((e) => e.id).sort());
});

it('rejects duplicate roots before building a batch and preserves the last valid list', async () => {
  const h = setup(2);
  await h.ready();
  const previous = h.result.current.epicsData;
  h.state.rows = [root(1), root(1)];
  act(() => h.change(null));
  await waitFor(() =>
    expect(h.client.getQueryState(h.result.current.epicsKey)?.status).toBe('error'),
  );
  expect(h.result.current.epicsData).toBe(previous);
  expect(h.requests).toHaveLength(1);
});

it('counts the sub-epics in the archive scope for List, and all of them by status', async () => {
  const h = setup(2);
  h.state.childCounts = { gone: 4 };
  h.state.archivedCount = 4;
  await h.ready();
  const listed = () => h.result.current.subEpicCountsMap;
  expect(listed()).toEqual({ 'root-0': 1, 'root-1': 1 });
  h.rerender({ archived: 'archived' });
  await waitFor(() => expect(listed()).toEqual({ 'root-0': 4, 'root-1': 4 }));
  h.rerender({ archived: 'all' });
  await waitFor(() => expect(listed()).toEqual({ 'root-0': 5, 'root-1': 5 }));
  expect(h.counts()['root-0']).toEqual({ todo: 1, gone: 4 });
});

it('follows a status that becomes archived elsewhere on the next count read', async () => {
  const h = setup(1);
  await h.ready();
  expect(h.result.current.subEpicCountsMap).toEqual({ 'root-0': 1 });
  h.state.archivedCount = 1;
  act(() => h.change());
  await waitFor(() => expect(h.result.current.subEpicCountsMap).toEqual({ 'root-0': 0 }));
  expect(h.counts()['root-0']).toEqual({ todo: 1 });
});

it('tells counts that could not be read from no sub-epics until a read succeeds', async () => {
  const h = setup(2);
  h.state.failCounts = true;
  const listed = () => h.result.current.subEpicCountsMap;
  await waitFor(() => expect(listed()).toEqual({ 'root-0': null, 'root-1': null }));
  const read = hold();
  h.state.read = read.promise;
  act(() => h.change());
  await waitFor(() => expect(h.requests).toHaveLength(2));
  // Also during the next read, and after it failed again.
  expect(listed()).toEqual({ 'root-0': null, 'root-1': null });
  read.release();
  await waitFor(() => expect(h.client.isFetching()).toBe(0));
  expect(listed()).toEqual({ 'root-0': null, 'root-1': null });
  h.state.failCounts = false;
  h.state.archivedCount = 1;
  act(() => h.change());
  await waitFor(() => expect(listed()).toEqual({ 'root-0': 0, 'root-1': 0 }));
});

it('reads counts only for the roots of the project, including archived views', async () => {
  const h = setup(2);
  await h.ready();
  h.state.version = 9;
  h.state.archivedCount = 9;
  h.state.rows = [
    root(0),
    { ...root(1), parentId: 'root-0' },
    { ...root(2), projectId: 'foreign' },
  ];
  h.rerender({ archived: 'archived', status: ['done'] });
  await waitFor(() => expect(h.counts()['root-0']?.todo).toBe(9));
  expect(h.requests[1].parentIds).toEqual(['root-0']);
  expect(h.result.current.subEpicCountsMap).toEqual({ 'root-0': 9 });
});

it.each(['backend', 'archive filter'])(
  'discards late list and count responses and queued work after a %s change',
  async (scope) => {
    const h = setup(1);
    await h.ready();
    const read = hold();
    h.state.read = read.promise;
    h.state.version = 2;
    act(() => {
      h.change();
      h.change();
    });
    h.state.read = undefined;
    h.state.version = 3;
    h.state.rows = [{ ...root(0), title: 'Archived' }];
    h.state.remote = scope === 'backend';
    h.rerender(h.state.remote ? {} : { archived: 'archived' });
    await waitFor(() => expect(h.counts()['root-0']?.todo).toBe(3));
    await act(async () => read.release());
    if (h.state.remote)
      expect(global.fetch).toHaveBeenCalledWith(
        '/r/vm/api/epics/sub-epics/counts/batch',
        expect.objectContaining({ method: 'POST' }),
      );
    expect(h.result.current.visibleEpics[0].title).toBe('Archived');
    expect(h.counts()['root-0'].todo).toBe(3);
    expect(h.requests).toHaveLength(3);
    expect(h.state.lists).toBe(3);
  },
);

it.each(['create', 'update', 'delete'] as const)(
  'settles a successful %s from the server list',
  async (write) => {
    const h = setup(2);
    await h.ready();
    const other = h.result.current.visibleEpics[1];
    const held = hold();
    h.state.write = held.promise;
    h.state.confirmed =
      write === 'create'
        ? root(3)
        : write === 'update'
          ? { ...root(0), version: 2, statusId: 'done' }
          : undefined;
    act(() => {
      if (write === 'create')
        h.result.current.createMutation.mutate({ ...root(3), title: 'Pending' });
      if (write === 'update') h.result.current.mutateUpdateEpicStatus(root(0), 'done');
      if (write === 'delete') h.result.current.deleteMutation.mutate(deleteRequest(root(0)));
    });
    await waitFor(() => {
      const rows = h.result.current.visibleEpics;
      if (write === 'create') expect(rows[0].title).toBe('Pending');
      if (write === 'update') expect(rows[0].statusId).toBe('done');
      if (write === 'delete') expect(rows).toEqual([root(1)]);
    });
    const latest = { ...root(0), title: 'From server', version: 2, statusId: 'done' };
    h.state.rows =
      write === 'delete'
        ? [root(1)]
        : write === 'create'
          ? [root(3), latest, root(1)]
          : [latest, root(1)];
    held.release();
    await waitFor(() => expect(h.result.current.visibleEpics).toEqual(h.state.rows));
    expect(h.result.current.visibleEpics.at(-1)).toBe(other);
    expect(h.state.lists).toBe(2);
    await waitFor(() => expect(h.requests).toHaveLength(2));
  },
);

it('settles an old write without refreshing a newly selected archive filter', async () => {
  const h = setup(1);
  await h.ready();
  const originalKey = h.result.current.epicsKey;
  const held = hold();
  h.state.write = held.promise;
  h.state.failWrite = true;
  act(() => h.result.current.deleteMutation.mutate(deleteRequest(root(0))));
  await waitFor(() => expect(h.result.current.visibleEpics).toEqual([]));
  h.state.rows = [{ ...root(0), title: 'Archived' }];
  h.rerender({ archived: 'archived' });
  await h.ready();
  held.release();
  await waitFor(() => expect(h.result.current.deleteMutation.isError).toBe(true));
  expect(h.client.getQueryState(originalKey)?.isInvalidated).toBe(true);
  expect(h.toast).not.toHaveBeenCalled();
  expect(h.result.current.visibleEpics).toEqual(h.state.rows);
  expect(h.state.lists).toBe(2);
  expect(h.requests).toHaveLength(2);
});

it('removes only its own pending edit after a failed update and keeps a newer server row', async () => {
  const h = setup(2);
  await h.ready();
  const update = hold();
  h.state.write = update.promise;
  h.state.failWrite = true;
  act(() => h.result.current.mutateUpdateEpicStatus(root(0), 'done'));
  await waitFor(() => expect(h.result.current.visibleEpics[0].statusId).toBe('done'));
  const deletion = hold();
  h.state.write = deletion.promise;
  act(() => h.result.current.deleteMutation.mutate(deleteRequest(root(1))));
  await waitFor(() => expect(h.result.current.visibleEpics).toHaveLength(1));
  h.state.rows = [{ ...root(0), version: 2, statusId: 'review' }, root(1)];
  act(() => h.change(null));
  await waitFor(() => expect(h.result.current.visibleEpics[0].statusId).toBe('review'));
  update.release();
  await waitFor(() => expect(h.result.current.updateMutation.isError).toBe(true));
  expect(h.result.current.visibleEpics).toEqual([h.state.rows[0]]);
  deletion.release();
  await waitFor(() => expect(h.result.current.visibleEpics).toEqual(h.state.rows));
});

it('reconciles an edited root title without reading counts', async () => {
  const h = setup(1);
  await h.ready();
  h.state.rows = [{ ...root(0), title: 'From server', version: 2 }];
  act(() =>
    h.result.current.updateMutation.mutate({ id: 'root-0', data: { version: 1, title: 'New' } }),
  );
  await waitFor(() => expect(h.result.current.visibleEpics).toEqual(h.state.rows));
  expect(h.requests).toHaveLength(1);
});

it('keeps 199 retained records through archival, a failed retry and an equal refresh', async () => {
  const h = setup();
  await h.ready();
  const first = h.counts();
  const batch = hold();
  h.state.countDelay = batch.promise;
  h.state.failCounts = true;
  h.state.rows = h.state.rows.slice(0, -1);
  act(() => h.change(null));
  await waitFor(() => expect(h.requests).toHaveLength(2));
  expect(h.counts()['root-199']).toBeUndefined();
  expect(Object.keys(h.counts())).toHaveLength(199);
  batch.release();
  await waitFor(() => expect(h.client.isFetching()).toBe(0));
  act(() => h.change());
  await waitFor(() => expect(h.client.isFetching()).toBe(0));
  for (const { id } of h.state.rows) expect(h.counts()[id]).toBe(first[id]);
  h.state.failCounts = false;
  act(() => h.change());
  await waitFor(() => expect(h.client.isFetching()).toBe(0));
  for (const { id } of h.state.rows) expect(h.counts()[id]).toBe(first[id]);
  expect(h.requests.map((r) => r.parentIds.length)).toEqual([200, 199, 199, 199]);
  expect(h.state.singles).toBe(0);
});

it.each(['backend', 'archive', 'project'])(
  'drops retained records before the next %s batch can settle',
  async (scope) => {
    const h = setup(1);
    await h.ready();
    const held = hold();
    h.state.countDelay = held.promise;
    h.state.version = 2;
    h.state.remote = scope === 'backend';
    if (scope === 'project') {
      h.state.projectId = 'two';
      h.state.rows = [{ ...root(0), projectId: 'two' }];
    }
    h.rerender(scope === 'archive' ? { archived: 'archived' } : {});
    await waitFor(() => expect(h.requests).toHaveLength(2));
    expect(h.counts()).toEqual({});
    held.release();
    await waitFor(() => expect(h.counts()['root-0']?.todo).toBe(2));
  },
);

it('prunes removed IDs on each pending batch and rejects stale completions on re-addition', async () => {
  const h = setup(3);
  await h.ready();
  const original = h.counts();
  const first = hold();
  h.state.countDelay = first.promise;
  h.state.version = 2;
  const list = boardCacheKeys.list('one', 'active');
  act(() => {
    h.client.setQueryData(list, { items: [root(0), root(1)] });
  });
  await waitFor(() => expect(h.requests).toHaveLength(2));
  const second = hold();
  h.state.countDelay = second.promise;
  h.state.version = 3;
  act(() => {
    h.client.setQueryData(list, { items: [root(0), root(1), root(2)] });
  });
  await waitFor(() => expect(h.requests).toHaveLength(3));
  expect(h.counts()['root-2']).toBeUndefined();
  expect(h.counts()['root-0']).toBe(original['root-0']);
  second.release();
  await waitFor(() => expect(h.counts()['root-0'].todo).toBe(3));
  await act(async () => first.release());
  expect(h.counts()['root-0'].todo).toBe(3);
  expect(h.counts()['root-1']).toBe(original['root-1']);
});

it.each(['create', 'update', 'delete'] as const)(
  'publishes the confirmed %s through a stale in-flight read and failed recovery',
  async (action) => {
    const h = setup(2);
    await h.ready();
    const old = hold();
    h.state.read = old.promise;
    act(() => h.change(null));
    const recovery = hold();
    h.state.read = recovery.promise;
    const saved = {
      ...root(action === 'create' ? 3 : 0),
      version: 2,
      title: 'Confirmed',
      statusId: 'done',
    };
    h.state.confirmed = saved;
    await act(async () => {
      if (action === 'create')
        await h.result.current.createMutation.mutateAsync({ ...saved, title: 'Draft' });
      if (action === 'update') await h.result.current.mutateUpdateEpicStatusAsync(root(0), 'done');
      if (action === 'delete')
        await h.result.current.deleteMutation.mutateAsync(deleteRequest(root(0)));
    });
    const expected =
      action === 'delete'
        ? [root(1)]
        : action === 'create'
          ? [saved, root(0), root(1)]
          : [saved, root(1)];
    await waitFor(() => expect(h.result.current.visibleEpics).toEqual(expected));
    expect(h.result.current.epicsData?.items).toEqual(expected);
    old.release();
    await waitFor(() => expect(h.state.lists).toBe(3));
    expect(h.result.current.visibleEpics).toEqual(expected);
    h.state.failList = true;
    recovery.release();
    await waitFor(() => expect(h.client.isFetching()).toBe(0));
    expect(h.result.current.visibleEpics).toEqual(expected);
    expect(h.toast).not.toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive' }));
    h.state.failList = false;
    h.state.rows = expected.map((row) => ({ ...row, version: row.version + 1 }));
    act(() => h.change(null));
    await waitFor(() => expect(h.result.current.visibleEpics).toEqual(h.state.rows));
    expect(h.requests.every((r) => r.parentIds.every((id) => !id.startsWith('temp-')))).toBe(true);
  },
);

it('keeps the newest server version when a delayed write and a lower-version read arrive', async () => {
  const h = setup(1);
  await h.ready();
  const held = hold();
  h.state.write = held.promise;
  h.state.confirmed = { ...root(0), statusId: 'done', version: 2 };
  act(() => h.result.current.mutateUpdateEpicStatus(root(0), 'done'));
  await waitFor(() => expect(h.state.writes).toHaveLength(1));
  const newer = { ...root(0), statusId: 'review', version: 3 };
  h.state.rows = [newer];
  act(() => h.change(null));
  await waitFor(() => expect(h.result.current.visibleEpics).toEqual([newer]));
  h.state.rows = [root(0)];
  held.release();
  await waitFor(() => expect(h.result.current.updateMutation.isSuccess).toBe(true));
  await waitFor(() => expect(h.client.isFetching()).toBe(0));
  expect(h.result.current.visibleEpics).toEqual([newer]);
});

it('publishes persisted creates once and keeps every row and each count request bounded on a full page', async () => {
  const h = setup(1000);
  await h.ready();
  h.state.failList = true;
  h.state.confirmed = root(1001);
  await act(async () => {
    await h.result.current.createMutation.mutateAsync({ title: 'Added', projectId: 'one' });
  });
  await waitFor(() => expect(h.result.current.visibleEpics[0]).toEqual(root(1001)));
  expect(h.result.current.visibleEpics).toHaveLength(1001);
  await waitFor(() => expect(h.requests).toHaveLength(3));
  expect(h.requests.map((r) => r.parentIds.length)).toEqual([1000, 1000, 1]);
  expect(h.requests.slice(1).flatMap((r) => r.parentIds)).toContain('root-1001');
});

it('loads and counts every root of a project with more than 1,000, down to the oldest draft', async () => {
  const h = setup(2001);
  const oldest = { ...root(2000), statusId: 'draft', kind: null } as Epic;
  h.state.rows[2000] = oldest;
  await h.ready();
  expect(h.state.offsets).toEqual([0, 1000, 2000]);
  expect(h.result.current.visibleEpics).toEqual(h.state.rows);
  expect(h.result.current.getEpicsByStatus('draft')).toEqual([oldest]);
  expect(h.requests.map((r) => r.parentIds.length)).toEqual([1000, 1000, 1]);
  await waitFor(() => expect(h.counts()['root-2000']).toEqual({ todo: 1 }));
  expect(Object.keys(h.result.current.subEpicCountsMap)).toHaveLength(2001);
});

it('takes a root that moves under a parent out of the project list, and back in after a promotion', async () => {
  const h = setup(2);
  await h.ready();
  h.state.failList = true;
  h.state.confirmed = { ...root(1), parentId: 'root-0', version: 2 };
  await act(async () => {
    await h.result.current.updateMutation.mutateAsync({
      id: 'root-1',
      data: { parentId: 'root-0', version: 1 },
    });
  });
  await waitFor(() => expect(h.result.current.epicsData?.items).toEqual([root(0)]));
  expect(h.result.current.rootEpicIds).toEqual(['root-0']);

  h.state.failList = false;
  h.state.rows = [{ ...root(1), version: 3 }, root(0)];
  act(() => h.change(null));
  await waitFor(() => expect(h.result.current.visibleEpics).toEqual(h.state.rows));
  expect(h.result.current.epicsData).toMatchObject({ total: 2 });
});

it('sends one list and one count request for 1,000 roots', async () => {
  const h = setup(1000);
  await h.ready();
  expect(h.state.offsets).toEqual([0]);
  expect(h.requests).toHaveLength(1);
});

it.each([
  [
    'changes',
    (rows: Epic[]) => [{ ...rows[1100], version: 2 }, ...rows.filter((_, i) => i !== 1100)],
  ],
  ['is deleted', (rows: Epic[]) => rows.filter((_, i) => i !== 3)],
  ['is created', (rows: Epic[]) => [root(9999), ...rows]],
])('reads the pages once more when a root %s between two pages', async (_, change) => {
  const h = setup(1200);
  await h.ready();
  h.state.offsets = [];
  h.state.afterPage = () => {
    h.state.rows = change(h.state.rows);
    h.state.afterPage = undefined;
  };
  act(() => h.change(null));
  await waitFor(() => expect(h.result.current.visibleEpics).toEqual(h.state.rows));
  expect(h.state.offsets).toEqual([0, 1000, 0, 1000]);
  expect(h.result.current.epicsData).toMatchObject({ total: h.state.rows.length });
});

it('sends the confirmed version after the drag debounce and keeps a concurrent rejected edit isolated', async () => {
  jest.useFakeTimers();
  const h = setup(1);
  await h.ready();
  h.state.failList = true;
  const saved = { ...root(0), version: 2, statusId: 'review' };
  h.state.confirmed = saved;
  act(() => h.result.current.handleDrop(root(0), 'review'));
  await act(async () => jest.advanceTimersByTimeAsync(299));
  expect(h.result.current.visibleEpics[0].statusId).toBe('review');
  expect(h.state.writes).toHaveLength(0);
  await act(async () => jest.advanceTimersByTimeAsync(1));
  await waitFor(() => expect(h.result.current.visibleEpics).toEqual([saved]));
  h.state.failWrite = true;
  act(() => h.result.current.mutateUpdateEpicStatus(h.result.current.visibleEpics[0], 'done'));
  await waitFor(() => expect(h.result.current.updateMutation.isError).toBe(true));
  expect(h.state.writes).toEqual([
    { statusId: 'review', version: 1 },
    { statusId: 'done', version: 2 },
  ]);
  expect(h.result.current.visibleEpics).toEqual([saved]);
});

it('publishes a child change to its parent-filtered page and reads the counts of its root again', async () => {
  const h = setup(1);
  await h.ready();
  const child = { ...root(2), parentId: 'root-0' };
  h.state.rows = [root(0), child];
  h.state.childRows = [child];
  act(() => h.change());
  h.rerender({ parent: 'root-0' });
  await waitFor(() => expect(h.result.current.visibleEpics).toEqual([child]));
  h.state.failList = true;
  const saved = { ...child, version: 2, agentId: 'assigned' };
  h.state.confirmed = saved;
  await act(async () => {
    await h.result.current.mutateUpdateEpicAgentAsync(child, 'assigned');
  });
  await waitFor(() => expect(h.result.current.visibleEpics).toEqual([saved]));
  expect(h.result.current.epicsData?.items).toEqual([root(0)]);
  expect(h.result.current.subEpicsData?.items).toEqual([saved]);
  h.state.version = 5;
  await act(async () => {
    await h.result.current.deleteMutation.mutateAsync(deleteRequest(child));
  });
  await waitFor(() => expect(h.result.current.visibleEpics).toEqual([]));
  expect(h.result.current.epicsData?.items).toEqual([root(0)]);
  const created = { ...root(3), parentId: 'root-0' };
  h.state.confirmed = created;
  await act(async () => {
    await h.result.current.createMutation.mutateAsync({
      projectId: 'one',
      title: 'New child',
      parentId: 'root-0',
    });
  });
  await waitFor(() => expect(h.result.current.visibleEpics).toEqual([created]));
  // The project list holds roots only, also between a write and the next read.
  expect(h.result.current.epicsData?.items).toEqual([root(0)]);
  h.rerender({});
  await waitFor(() => expect(h.result.current.subEpicCountsMap).toEqual({ 'root-0': 5 }));
});

it('rejects stale rows after a delete and accepts a later authoritative replacement page', async () => {
  const h = setup(2);
  await h.ready();
  await act(async () => {
    await h.result.current.deleteMutation.mutateAsync(deleteRequest(root(0)));
  });
  await waitFor(() => expect(h.client.isFetching()).toBe(0));
  expect(h.result.current.visibleEpics).toEqual([root(1)]);
  h.state.rows = [root(1), root(2)];
  act(() => h.change(null));
  await waitFor(() => expect(h.result.current.visibleEpics).toEqual(h.state.rows));
});

it('removes a newly archived row from the active page and accepts a higher version on return', async () => {
  const h = setup(2);
  await h.ready();
  h.client.setQueryData(['statuses', 'one'], { items: [{ id: 'archived', label: 'Archived' }] });
  h.state.confirmed = { ...root(0), version: 2, statusId: 'archived' };
  await act(async () => {
    await h.result.current.mutateUpdateEpicStatusAsync(root(0), 'archived');
  });
  await waitFor(() => expect(h.client.isFetching()).toBe(0));
  expect(h.result.current.visibleEpics).toEqual([root(1)]);
  h.state.rows = [{ ...root(0), version: 3 }, root(1)];
  act(() => h.change(null));
  await waitFor(() => expect(h.result.current.visibleEpics).toEqual(h.state.rows));
});

it('settles a delayed write in its original project even when the new list uses the same ID', async () => {
  const h = setup(1);
  await h.ready();
  const originalKey = h.result.current.epicsKey;
  const held = hold();
  h.state.write = held.promise;
  const confirmed = { ...root(0), version: 2, statusId: 'review' };
  h.state.confirmed = confirmed;
  act(() => h.result.current.mutateUpdateEpicStatus(root(0), 'review'));
  await waitFor(() => expect(h.state.writes).toHaveLength(1));
  h.state.projectId = 'two';
  h.state.rows = [{ ...root(0), projectId: 'two', title: 'Other' }];
  h.rerender({});
  await waitFor(() => expect(h.result.current.visibleEpics).toEqual(h.state.rows));
  held.release();
  await waitFor(() => expect(h.client.isMutating()).toBe(0));
  expect(h.client.getQueryData(originalKey)).toMatchObject({ items: [confirmed] });
  expect(h.result.current.visibleEpics).toEqual(h.state.rows);
  expect(h.toast).not.toHaveBeenCalled();
  expect(h.state.lists).toBe(2);
});

it('deduplicates a create already echoed by the list and keeps the newer version', async () => {
  const h = setup(1);
  await h.ready();
  const held = hold();
  h.state.write = held.promise;
  h.state.confirmed = root(2);
  act(() => h.result.current.createMutation.mutate({ title: 'Added', projectId: 'one' }));
  await waitFor(() => expect(h.state.writes).toHaveLength(1));
  const newer = { ...root(2), version: 2, statusId: 'review' };
  h.state.rows = [newer, root(0)];
  act(() => h.change(null));
  await waitFor(() => expect(h.result.current.epicsData?.items).toEqual(h.state.rows));
  h.state.failList = true;
  held.release();
  await waitFor(() => expect(h.result.current.createMutation.isSuccess).toBe(true));
  expect(h.result.current.visibleEpics).toEqual([newer, root(0)]);
});
