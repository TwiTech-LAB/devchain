import type { ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useBoardDragDrop } from '@/ui/hooks/useBoardDragDrop';
import { boardCacheKeys } from '@/ui/lib/board-cache';
import { applyBoardEdits, usePendingBoardEdits } from './board/usePendingBoardEdits';
import type { Epic } from '@/ui/types';

// Hook unit tests use the real QueryClient to verify cache keys and debounce without transport.
const epic: Epic = {
  id: 'epic',
  projectId: 'project',
  title: 'Epic',
  description: null,
  statusId: 'todo',
  version: 1,
  parentId: 'parent',
  agentId: null,
  createdBy: null,
  tags: [],
  createdAt: '',
  updatedAt: '',
};

function setup(parentFilter = 'parent') {
  const client = new QueryClient();
  const epicsKey = boardCacheKeys.list('project', 'active');
  const data = { items: [epic, { ...epic, id: 'other' }], total: 2, limit: 100, offset: 0 };
  client.setQueryData(epicsKey, data);
  client.setQueryData(boardCacheKeys.children('project', 'parent'), data);
  const onDropStatusChange = jest.fn();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const hook = renderHook(
    () => ({
      ...useBoardDragDrop({ epicsKey, parentFilter, onDropStatusChange }),
      visible: applyBoardEdits(data.items, usePendingBoardEdits(epicsKey), parentFilter),
    }),
    {
      wrapper,
    },
  );
  return { ...hook, client, epicsKey, onDropStatusChange, data };
}

describe('useBoardDragDrop', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it.each([
    {
      label: 'drag end',
      finish: (h: ReturnType<typeof setup>) => h.result.current.handleDragEnd(),
    },
    {
      label: 'same-status drop',
      finish: (h: ReturnType<typeof setup>) => h.result.current.handleDrop(epic, 'todo'),
    },
  ] as const)('keeps caches and save untouched on $label', ({ finish }) => {
    const h = setup();
    act(() => h.result.current.handleDragStart(epic));
    expect(h.result.current.draggedEpic).toEqual(epic);
    act(() => finish(h));
    expect(h.result.current.draggedEpic).toBeNull();
    expect(h.client.getQueryData(h.epicsKey)).toEqual(h.data);
    act(() => jest.runOnlyPendingTimers());
    expect(h.onDropStatusChange).not.toHaveBeenCalled();
  });

  it('shows the pending drop without overwriting server rows and saves the epic after 300 ms', async () => {
    const h = setup();
    act(() => {
      h.result.current.handleDragStart(epic);
      h.result.current.handleDrop(epic, 'done');
    });
    await act(async () => jest.advanceTimersByTimeAsync(0));
    expect(h.result.current.visible[0]).toEqual({ ...epic, statusId: 'done' });
    expect(h.result.current.visible[1]).toBe(h.data.items[1]);
    expect(h.client.getQueryData(h.epicsKey)).toBe(h.data);
    expect(h.client.getQueryData(boardCacheKeys.children('project', 'parent'))).toBe(h.data);
    expect(h.result.current.draggedEpic).toBeNull();
    act(() => jest.advanceTimersByTime(299));
    expect(h.onDropStatusChange).not.toHaveBeenCalled();
    act(() => jest.advanceTimersByTime(1));
    expect(h.onDropStatusChange).toHaveBeenCalledWith(epic, 'done', { skipSuccessToast: true });
  });

  it('retains the dropped status until the asynchronous save takes ownership', async () => {
    const h = setup();
    let release!: () => void;
    h.onDropStatusChange.mockReturnValue(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    act(() => h.result.current.handleDrop(epic, 'done'));
    await act(async () => jest.advanceTimersByTimeAsync(301));
    expect(h.result.current.visible[0].statusId).toBe('done');
    await act(async () => {
      release();
      await jest.advanceTimersByTimeAsync(1);
    });
    expect(h.result.current.visible[0]).toBe(epic);
  });

  it('saves each of two epics dropped within 300 ms and only the last drop of one epic', () => {
    const h = setup();
    const other = { ...epic, id: 'other' };
    act(() => {
      h.result.current.handleDrop(epic, 'doing');
      h.result.current.handleDrop(other, 'done');
      h.result.current.handleDrop(epic, 'done');
    });
    act(() => jest.advanceTimersByTime(300));
    expect(h.onDropStatusChange).toHaveBeenCalledTimes(2);
    expect(h.onDropStatusChange).toHaveBeenCalledWith(other, 'done', { skipSuccessToast: true });
    expect(h.onDropStatusChange).toHaveBeenCalledWith(epic, 'done', { skipSuccessToast: true });
  });

  it('does not update the children cache outside the parent scope and clears a pending save on unmount', () => {
    const h = setup('different-parent');
    act(() => h.result.current.handleDrop(epic, 'done'));
    expect(h.client.getQueryData(boardCacheKeys.children('project', 'parent'))).toEqual(h.data);
    h.unmount();
    act(() => jest.runOnlyPendingTimers());
    expect(h.onDropStatusChange).not.toHaveBeenCalled();
  });
});
