import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useBoardBulkEdit } from '@/ui/hooks/board/useBoardBulkEdit';
import { boardCacheKeys } from '@/ui/lib/board-cache';
import type { Epic } from '@/ui/types/domain';

const mockToast = jest.fn();
const mockApiFetch = jest.fn();

jest.mock('@/ui/hooks/use-toast', () => ({
  useToast: () => ({ toast: mockToast }),
}));

jest.mock('@/ui/hooks/useFetchFactory', () => ({
  useFetchFactory: () => mockApiFetch,
  useAmbientBackend: () => 'home',
}));

function createEpic(overrides: Partial<Epic> = {}): Epic {
  return {
    id: 'parent-1',
    projectId: 'project-1',
    title: 'Parent',
    description: null,
    statusId: 'todo',
    version: 3,
    parentId: null,
    agentId: null,
    createdBy: null,
    tags: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: jest.fn().mockResolvedValue(body),
  } as unknown as Response;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const tracks = ['one', 'two'].map((id) => ({
  id,
  name: id.toUpperCase(),
  status: 'active' as const,
  projectId: 'project-1',
}));
const agents = [null, 'one', 'two'].map((trackId) => ({
  id: 'agent-' + (trackId ?? 'main'),
  name: 'Engineer',
  trackId,
  projectId: 'project-1',
}));

function createHarness(projectId: string | null = 'project-1') {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  interface Props {
    selectedProjectId: string | null;
    track: string;
    paused?: boolean;
    roster?: typeof agents;
    destinations?: typeof tracks;
  }
  const hook = renderHook(
    ({ selectedProjectId, track, paused = false, roster = agents, destinations = tracks }: Props) =>
      useBoardBulkEdit({
        paused,
        selectedProjectId,
        agents: roster,
        tracks: destinations,
        scopeKey: `${selectedProjectId}:${track}`,
      }),
    { wrapper, initialProps: { selectedProjectId: projectId, track: 'main' } as Props },
  );
  return { ...hook, queryClient };
}

async function openLoadedSession(
  result: ReturnType<typeof createHarness>['result'],
  parent = createEpic(),
  children: Epic[] = [],
) {
  mockApiFetch.mockResolvedValueOnce(jsonResponse({ items: children, total: children.length }));
  act(() => result.current.open(parent));
  await waitFor(() => expect(result.current.isLoading).toBe(false));
}

describe('useBoardBulkEdit', () => {
  beforeEach(() => {
    mockApiFetch.mockReset();
    mockToast.mockReset();
  });

  it('rejects child targets and loads a snapshotted parent before current children', async () => {
    const parent = createEpic({ title: 'Original parent', tags: ['original'] });
    const child = createEpic({
      id: 'child-1',
      title: 'Current child',
      parentId: parent.id,
      version: 8,
    });
    const load = deferred<Response>();
    mockApiFetch.mockReturnValueOnce(load.promise);
    const { result } = createHarness();

    act(() => result.current.open(child));
    expect(result.current.isOpen).toBe(false);
    expect(mockApiFetch).not.toHaveBeenCalled();

    act(() => result.current.open(parent));
    parent.title = 'Refetched parent';
    parent.tags.push('refetched');
    await act(async () => load.resolve(jsonResponse({ items: [child], total: 1 })));

    expect(result.current.rows.map((row) => row.epic.id)).toEqual(['parent-1', 'child-1']);
    expect(result.current.rows[0].epic).toMatchObject({
      title: 'Original parent',
      tags: ['original'],
    });
  });

  // The hook owns pagination and constructs the single request from the complete draft.
  it('loads all pages before moving every row to Main with explicit null assignments', async () => {
    const { result } = createHarness();
    const parent = createEpic({ trackId: 'one' });
    const children = Array.from({ length: 101 }, (_, index) =>
      createEpic({ trackId: 'one', parentId: parent.id, id: 'child-' + index, version: index + 1 }),
    );
    const last = deferred<Response>();
    mockApiFetch
      .mockResolvedValueOnce(jsonResponse({ items: children.slice(0, 100), total: 101, offset: 0 }))
      .mockReturnValueOnce(last.promise)
      .mockResolvedValueOnce(jsonResponse([]));
    act(() => result.current.open(parent));
    await waitFor(() => expect(mockApiFetch).toHaveBeenCalledTimes(2));
    expect(mockApiFetch.mock.calls[1][0]).toContain('offset=100');
    expect(result.current.isLoading).toBe(true);
    await act(async () =>
      last.resolve(jsonResponse({ items: children.slice(100), total: 101, offset: 100 })),
    );
    expect(result.current.rows).toHaveLength(102);
    act(() => result.current.changeTrack(null));
    expect(result.current.canSubmit).toBe(true);
    act(() => result.current.submit());
    await waitFor(() => expect(result.current.isOpen).toBe(false));
    expect(JSON.parse(mockApiFetch.mock.calls[2][1].body)).toEqual({
      targetTrackId: null,
      parentId: parent.id,
      updates: [parent, ...children].map(({ id, version }) => ({ id, version, agentId: null })),
    });
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Moved to Main' }));
  });

  it('requires an explicit pick even for a same-name agent and sends the destination ID once', async () => {
    const { result } = createHarness();
    await openLoadedSession(result, createEpic({ agentId: 'agent-main' }));
    act(() => result.current.changeTrack('one'));
    expect(result.current.rows[0].agentId).toBeNull();
    expect(result.current.track?.agents.map(({ id }) => id)).toEqual(['agent-one']);
    act(() => result.current.changeRow('parent-1', 'agentId', 'agent-one'));
    mockApiFetch.mockResolvedValueOnce(jsonResponse([]));
    act(() => {
      result.current.submit();
      result.current.submit();
    });
    await waitFor(() => expect(result.current.isOpen).toBe(false));
    expect(mockApiFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(mockApiFetch.mock.calls[1][1].body)).toEqual({
      targetTrackId: 'one',
      parentId: 'parent-1',
      updates: [{ id: 'parent-1', version: 3, agentId: 'agent-one' }],
    });
  });

  it('restores only source assignments and keeps status edits through destination switches', async () => {
    const { result } = createHarness();
    await openLoadedSession(result);
    act(() => result.current.changeRow('parent-1', 'agentId', 'agent-main'));
    act(() => result.current.changeTrack('one'));
    act(() => {
      result.current.changeRow('parent-1', 'statusId', 'done');
      result.current.changeRow('parent-1', 'agentId', 'agent-one');
    });
    for (const id of ['two', 'one', null]) {
      act(() => result.current.changeTrack(id));
      expect(result.current.rows[0]).toMatchObject({
        agentId: id === null ? 'agent-main' : null,
        statusId: 'done',
      });
    }
    mockApiFetch.mockResolvedValueOnce(jsonResponse([]));
    act(() => result.current.submit());
    await waitFor(() => expect(result.current.isOpen).toBe(false));
    expect(JSON.parse(mockApiFetch.mock.calls[1][1].body)).toEqual({
      parentId: 'parent-1',
      updates: [{ id: 'parent-1', version: 3, agentId: 'agent-main', statusId: 'done' }],
    });
  });

  it.each(['missing track', 'removed agent'])(
    'blocks even a saved submit handler after a %s',
    async (failure) => {
      const { result, rerender } = createHarness();
      await openLoadedSession(result);
      act(() => result.current.changeTrack('one'));
      act(() => result.current.changeRow('parent-1', 'agentId', 'agent-one'));
      const submit = result.current.submit;
      expect(result.current.canSubmit).toBe(true);
      rerender({
        selectedProjectId: 'project-1',
        track: 'main',
        ...(failure === 'missing track' ? { destinations: [] } : { roster: [] }),
      });
      expect(result.current.canSubmit).toBe(false);
      expect(result.current.rows[0].agentId).toBe('agent-one');
      await act(async () => {
        submit();
        result.current.submit();
      });
      expect(mockApiFetch).toHaveBeenCalledTimes(1);
    },
  );

  const child = createEpic({ id: 'child', parentId: 'parent-1' });

  it('rejects direct transfer and assignment actions for a fully loaded mixed group', async () => {
    const { result } = createHarness();
    await openLoadedSession(result, createEpic(), [{ ...child, trackId: 'one' }]);
    act(() => result.current.changeTrack('two'));
    act(() => result.current.changeRow('parent-1', 'agentId', 'agent-main'));
    expect(result.current.error).toBeNull();
    expect(result.current.track).toBeNull();
    expect(result.current.rows[0].agentId).toBeNull();
    expect(result.current.canSubmit).toBe(false);
  });

  it.each([
    ['missing total', { items: [] }],
    ['empty page', { items: [], total: 2 }],
    ['changed total', { items: [], total: 1 }],
    ['duplicate', { items: [child], total: 2 }],
    ['wrong parent', { items: [{ ...child, id: 'other', parentId: null }], total: 2 }],
    ['wrong project', { items: [{ ...child, id: 'other', projectId: 'other' }], total: 2 }],
    ['request failure', null],
  ])('keeps a failed child load blocked after an edit (%s)', async (_, page) => {
    const { result } = createHarness();
    mockApiFetch
      .mockResolvedValueOnce(jsonResponse({ items: [child], total: 2 }))
      .mockResolvedValueOnce(jsonResponse(page, page ? 200 : 500));
    act(() => result.current.open(createEpic()));
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    act(() => {
      result.current.changeRow('parent-1', 'statusId', 'done');
      result.current.changeTrack('one');
    });
    expect(result.current.error).toBeTruthy();
    expect(result.current.canSubmit).toBe(false);
    await act(async () => result.current.submit());
    expect(mockApiFetch).toHaveBeenCalledTimes(2);
  });

  it('builds a payload from only changed fields and baseline versions', async () => {
    const child = createEpic({
      id: 'child-1',
      parentId: 'parent-1',
      statusId: 'todo',
      agentId: 'agent-1',
      version: 8,
    });
    const { result } = createHarness();
    await openLoadedSession(result, createEpic({ agentId: null, version: 3 }), [child]);
    mockApiFetch.mockResolvedValueOnce(jsonResponse({ items: [] }));

    act(() => {
      result.current.changeRow('parent-1', 'agentId', 'agent-2');
      result.current.changeRow('child-1', 'statusId', 'done');
    });
    act(() => result.current.submit());

    await waitFor(() => expect(mockApiFetch).toHaveBeenCalledTimes(2));
    const [, init] = mockApiFetch.mock.calls[1] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      parentId: 'parent-1',
      updates: [
        { id: 'parent-1', version: 3, agentId: 'agent-2' },
        { id: 'child-1', version: 8, statusId: 'done' },
      ],
    });
  });

  it('sends no request for an unchanged draft and shows the current notice', async () => {
    const { result } = createHarness();
    await openLoadedSession(result);

    act(() => result.current.submit());

    expect(mockApiFetch).toHaveBeenCalledTimes(1);
    expect(mockToast).toHaveBeenCalledWith({
      title: 'No changes',
      description: 'Update at least one epic before saving.',
    });
  });

  it('does not replace loaded rows or the draft during routine rerenders', async () => {
    const child = createEpic({ id: 'child-1', parentId: 'parent-1', version: 4 });
    const { result, rerender } = createHarness();
    await openLoadedSession(result, createEpic(), [child]);
    act(() => result.current.changeRow('child-1', 'agentId', 'agent-2'));

    rerender({ selectedProjectId: 'project-1', track: 'main' });

    expect(result.current.rows[1].agentId).toBe('agent-2');
    expect(mockApiFetch).toHaveBeenCalledTimes(1);
  });

  it('ignores a late child page during verification and keeps edits across a later check', async () => {
    const late = deferred<Response>();
    const child = createEpic({ id: 'child', parentId: 'parent-1' });
    mockApiFetch
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(jsonResponse({ items: [child], total: 1 }))
      .mockResolvedValueOnce(jsonResponse([]));
    const { result, rerender } = createHarness();
    const props = { selectedProjectId: 'project-1', track: 'main' };
    act(() => result.current.open(createEpic()));
    rerender({ ...props, paused: true });
    await act(async () =>
      late.resolve(jsonResponse({ items: [{ ...child, id: 'obsolete' }], total: 2 })),
    );
    expect(mockApiFetch).toHaveBeenCalledTimes(1);
    expect(result.current.rows.map((row) => row.epic.id)).toEqual(['parent-1']);
    rerender(props);
    await waitFor(() =>
      expect(result.current.rows.map((row) => row.epic.id)).toEqual(['parent-1', 'child']),
    );
    act(() => result.current.changeRow('child', 'statusId', 'done'));
    const stale = result.current.submit;
    rerender({ ...props, paused: true });
    expect(result.current.canSubmit).toBe(false);
    act(() => stale());
    rerender(props);
    expect(result.current.rows[1].statusId).toBe('done');
    expect(mockApiFetch).toHaveBeenCalledTimes(2);
    act(() => result.current.submit());
    await waitFor(() => expect(mockApiFetch).toHaveBeenCalledTimes(3));
  });

  it('discards old loads after close and after a newer target session', async () => {
    const firstLoad = deferred<Response>();
    const secondLoad = deferred<Response>();
    const thirdLoad = deferred<Response>();
    mockApiFetch
      .mockReturnValueOnce(firstLoad.promise)
      .mockReturnValueOnce(secondLoad.promise)
      .mockReturnValueOnce(thirdLoad.promise);
    const { result } = createHarness();

    act(() => result.current.open(createEpic({ id: 'parent-1' })));
    act(() => result.current.close());
    await act(async () => firstLoad.resolve(jsonResponse({ items: [], total: 0 })));
    expect(result.current.isOpen).toBe(false);

    act(() => result.current.open(createEpic({ id: 'parent-2', title: 'Second' })));
    act(() => result.current.open(createEpic({ id: 'parent-3', title: 'Third' })));
    await act(async () => secondLoad.resolve(jsonResponse({ items: [], total: 0 })));
    expect(result.current.rows[0].epic.id).toBe('parent-3');
    expect(result.current.isLoading).toBe(true);
    await act(async () => thirdLoad.resolve(jsonResponse({ items: [], total: 0 })));
    expect(result.current.rows[0].epic.id).toBe('parent-3');
    expect(result.current.isLoading).toBe(false);
  });

  it('closes presentation immediately and discards loads when the project changes', async () => {
    const load = deferred<Response>();
    mockApiFetch.mockReturnValueOnce(load.promise);
    const { result, rerender } = createHarness();
    act(() => result.current.open(createEpic()));

    rerender({ selectedProjectId: 'project-2', track: 'main' });

    expect(result.current.isOpen).toBe(false);
    expect(result.current.rows).toEqual([]);
    await act(async () => load.resolve(jsonResponse({ items: [createEpic({ id: 'late' })] })));
    expect(result.current.isOpen).toBe(false);
  });

  it('rejects a saved submit handler after leaving its track', async () => {
    const { result, rerender } = createHarness();
    await openLoadedSession(result);
    act(() => result.current.changeRow('parent-1', 'statusId', 'done'));
    const submit = result.current.submit;
    rerender({ selectedProjectId: 'project-1', track: 'track-1' });
    expect(result.current.isOpen).toBe(false);
    await act(async () => submit());
    expect(mockApiFetch).toHaveBeenCalledTimes(1);
    expect(mockToast).not.toHaveBeenCalled();
  });

  it.each([200, 500])(
    'keeps the next track edit when a previous save returns %s',
    async (status) => {
      const { result, rerender, queryClient } = createHarness();
      await openLoadedSession(result);
      const save = deferred<Response>();
      mockApiFetch.mockReturnValueOnce(save.promise);
      act(() => result.current.changeRow('parent-1', 'statusId', 'done'));
      act(() => result.current.submit());
      await waitFor(() => expect(mockApiFetch).toHaveBeenCalledTimes(2));
      rerender({ selectedProjectId: 'project-1', track: 'track-1' });
      await openLoadedSession(result, createEpic({ id: 'next', trackId: 'track-1' }));
      act(() => result.current.changeRow('next', 'statusId', 'progress'));
      await act(async () => save.resolve(jsonResponse({ message: 'Old save failed' }, status)));
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
      expect(result.current.rows[0].statusId).toBe('progress');
      expect(result.current.error).toBeNull();
      if (status === 500)
        expect(mockToast).toHaveBeenCalledWith(
          expect.objectContaining({ description: 'Old save failed' }),
        );
      else expect(mockToast).not.toHaveBeenCalled();
    },
  );

  it('discards a pending load after unmount', async () => {
    const load = deferred<Response>();
    mockApiFetch.mockReturnValueOnce(load.promise);
    const { result, unmount } = createHarness();
    act(() => result.current.open(createEpic()));

    unmount();
    await act(async () => load.resolve(jsonResponse({ items: [], total: 0 })));

    expect(mockApiFetch).toHaveBeenCalledTimes(1);
  });

  it.each([['ordinary failure', 500, 'Failed to save']])(
    'keeps the dialog and draft on %s',
    async (_label, status, message) => {
      const { result } = createHarness();
      await openLoadedSession(result);
      mockApiFetch.mockResolvedValueOnce(jsonResponse({ message }, status));
      act(() => result.current.changeRow('parent-1', 'statusId', 'done'));

      act(() => result.current.submit());

      await waitFor(() => expect(result.current.error).toBe(message));
      expect(result.current.isOpen).toBe(true);
      expect(result.current.rows[0].statusId).toBe('done');
      expect(mockToast).toHaveBeenCalledWith({
        title: 'Error',
        description: message,
        variant: 'destructive',
      });
    },
  );

  it('invalidates only the bulk contract keys before resetting a successful session', async () => {
    const { result, queryClient } = createHarness();
    const keys = [
      boardCacheKeys.list('project-1', 'active'),
      boardCacheKeys.counts('project-1', 'home', 'active', ['parent-1']),
      boardCacheKeys.children('project-1', 'parent-1'),
    ];
    const unrelated = boardCacheKeys.list('project-2', 'active');
    for (const key of [...keys, unrelated]) queryClient.setQueryData(key, {});
    await openLoadedSession(result);
    mockApiFetch.mockResolvedValueOnce(jsonResponse({ items: [] }));
    act(() => result.current.changeRow('parent-1', 'agentId', 'agent-2'));

    act(() => result.current.submit());

    await waitFor(() => expect(result.current.isOpen).toBe(false));
    for (const key of keys) expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(unrelated)?.isInvalidated).toBe(false);
    expect(mockToast).toHaveBeenCalledWith({
      title: 'Updates applied',
      description: 'Bulk changes saved successfully.',
    });
  });
});
