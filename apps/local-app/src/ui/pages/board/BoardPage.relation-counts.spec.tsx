import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RuntimeProvider } from '@/ui/hooks/useRuntime';

import { boardCacheKeys } from '@/ui/lib/board-cache';
import { HOME_BACKEND } from '@/ui/lib/api-transport';
import { toast } from '@/ui/hooks/use-toast';
import * as tooltips from '@/ui/components/shared/EpicTooltipWrapper';
import type { EpicPreviewProps } from '@/ui/components/shared/EpicPreview';

const mockPreviewCommit = jest.fn();
jest.mock('@/ui/components/shared/EpicPreview', () => {
  const actual = jest.requireActual<typeof import('@/ui/components/shared/EpicPreview')>(
    '@/ui/components/shared/EpicPreview',
  );
  return {
    ...actual,
    __esModule: true,
    default: (props: EpicPreviewProps) => (
      <React.Profiler id="preview" onRender={mockPreviewCommit}>
        <actual.EpicPreview {...props} />
      </React.Profiler>
    ),
  };
});

// Layer: page integration. The board data hooks are stubbed at the fetch
// boundary so this spec owns the controller's relation-batch wiring: root
// versus parent-filter ID derivation, badge rendering, and the
// decorative-failure contract.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const BoardPage: React.ComponentType = require('../BoardPage').BoardPage;

jest.mock('@/ui/hooks/useProjectSelection', () => ({
  useSelectedProject: () => ({
    projects: [],
    projectsLoading: false,
    projectsError: false,
    refetchProjects: jest.fn(),
    selectedProjectId: 'project-1',
    selectedProject: { id: 'project-1', name: 'Project Alpha' },
    setSelectedProjectId: jest.fn(),
  }),
}));

jest.mock('socket.io-client', () => ({
  io: () => ({
    on: jest.fn().mockReturnThis(),
    off: jest.fn().mockReturnThis(),
    emit: jest.fn(),
    disconnect: jest.fn(),
  }),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(global as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

function epicFixture(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    projectId: 'project-1',
    title: `Epic ${id}`,
    description: null,
    statusId: 's1',
    version: 1,
    parentId: null,
    agentId: null,
    tags: [],
    createdAt: '2026-08-21T10:00:00.000Z',
    updatedAt: '2026-08-21T10:00:00.000Z',
    ...overrides,
  };
}

const runtimeAllowed = {
  runtimeInfo: null as null | { integrationAdmission: { allowed: boolean; reason: string | null } },
  fetchRuntime: jest.fn(),
};

jest.mock('@/ui/hooks/useRuntime', () => {
  const Actual = jest.requireActual('@/ui/hooks/useRuntime');
  return {
    ...Actual,
    useRuntime: () => runtimeAllowed,
  };
});

function renderBoard(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={queryClient}>
        <RuntimeProvider>
          <Routes>
            <Route path="/board" element={<BoardPage />} />
          </Routes>
        </RuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return { view, queryClient };
}

type RelationsBatchHandler = () => {
  ok: boolean;
  json: () => Promise<unknown>;
};

describe('BoardPage relation count batch read', () => {
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;
  let relationsBatch: RelationsBatchHandler;

  beforeEach(() => {
    localStorage.clear();
    runtimeAllowed.runtimeInfo = {
      integrationAdmission: { allowed: true, reason: null },
    };
    relationsBatch = () => ({
      ok: true,
      json: async () => ({ items: [] }),
    });
    fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/statuses')) {
        return {
          ok: true,
          json: async () => ({
            items: [
              { id: 's1', projectId: 'project-1', label: 'Todo', color: '#aaa', position: 0 },
              { id: 's2', projectId: 'project-1', label: 'Done', color: '#0f0', position: 1 },
            ],
          }),
        } as Response;
      }
      if (url.startsWith('/api/agents')) {
        return { ok: true, json: async () => ({ items: [] }) } as Response;
      }
      if (url.startsWith('/api/epics?projectId=')) {
        return {
          ok: true,
          json: async () => ({
            items: [epicFixture('root-1'), epicFixture('root-2', { statusId: 's2' })],
          }),
        } as Response;
      }
      if (url.startsWith('/api/epics?parentId=')) {
        return {
          ok: true,
          json: async () => ({
            items: [epicFixture('child-1', { parentId: 'root-1' })],
          }),
        } as Response;
      }
      if (url.endsWith('/sub-epics/counts/batch')) {
        return { ok: true, json: async () => ({ items: [] }) } as Response;
      }
      if (url === '/api/epics/relations/batch') {
        return relationsBatch() as Response;
      }
      return { ok: true, json: async () => ({}) } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  function relationBatchCalls(): Array<string | undefined> {
    return fetchMock.mock.calls
      .filter(([url, _init]) => String(url) === '/api/epics/relations/batch')
      .map(([_url, init]) => String((init as RequestInit | undefined)?.body));
  }

  // The page supplies the real action bindings and query sharing to both column layouts.
  it('only renders the affected rows and preserves focus and actions across Board updates', async () => {
    const { queryClient } = renderBoard('/board');
    await screen.findByText('Epic root-2');
    const list = boardCacheKeys.list('project-1', 'active');
    const items = ['a', 'b', 'c', 'd'].map((id, i) =>
      epicFixture(id, { statusId: i < 2 ? 's1' : 's2' }),
    );
    act(() => {
      queryClient.setQueryData(list, { items: [...items] });
    });
    await screen.findByText('Epic d');
    fireEvent.doubleClick(screen.getByRole('heading', { name: 'Done' }));
    await screen.findByRole('button', { name: /Done column/ });
    const focused = screen.getByRole('group', { name: /^Epic: Epic b/ });
    act(() => focused.focus());
    const rows = jest.spyOn(tooltips, 'EpicTooltipWrapper');
    const titles = () => rows.mock.calls.map(([props]) => props.title);
    try {
      mockPreviewCommit.mockClear();
      act(() => {
        toast({ title: 'Board notice' });
        queryClient.setQueryData(list, { items: items.map((item) => ({ ...item })) });
      });
      expect(titles()).toEqual([]);
      expect(mockPreviewCommit).not.toHaveBeenCalled();

      const counts = boardCacheKeys.counts('project-1', HOME_BACKEND, 'active', [
        'a',
        'b',
        'c',
        'd',
      ]);
      act(() => {
        queryClient.setQueryData(counts, { a: { counts: { s1: 7 }, archivedCount: 0 } });
      });
      expect(await screen.findByTitle('Sub-epics')).toHaveTextContent('7');
      expect(titles()).toEqual(['Epic a']);
      expect(mockPreviewCommit).toHaveBeenCalledTimes(1);

      rows.mockClear();
      mockPreviewCommit.mockClear();
      items[2] = epicFixture('c', { statusId: 's2', title: 'Updated compact' });
      act(() => {
        queryClient.setQueryData(list, { items: [...items] });
      });
      await screen.findByText('Updated compact');
      expect(titles()).toEqual(['Updated compact']);
      expect(mockPreviewCommit).not.toHaveBeenCalled();

      rows.mockClear();
      items[0] = epicFixture('a', { title: 'Updated expanded', version: 2 });
      act(() => {
        queryClient.setQueryData(list, { items: [...items] });
      });
      await screen.findByText('Updated expanded');
      expect(titles()).toEqual(['Updated expanded']);
      expect(focused).toHaveFocus();
      fireEvent.keyDown(screen.getByRole('group', { name: /^Epic: Updated expanded/ }), {
        key: 'Delete',
      });
      expect(await screen.findByRole('dialog')).toHaveTextContent('Updated expanded');
    } finally {
      rows.mockRestore();
    }
  });

  function badgeBatches() {
    const a = epicFixture('a'),
      b = epicFixture('b'),
      c = epicFixture('c', { statusId: 's2' }),
      d = epicFixture('d', { statusId: 's2' });
    const child = epicFixture('child', { parentId: 'c' });
    const base = fetchMock.getMockImplementation()!;
    const state = { fail: false, clear: false, delay: undefined as Promise<void> | undefined };
    function hold() {
      let release!: () => void;
      state.delay = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    }
    const calls: string[] = [];
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/epics?projectId='))
        return { ok: true, json: async () => ({ items: [a, b, c, child] }) };
      if (!url.endsWith('/batch')) return base(input, init);
      const { parentIds, epicIds } = JSON.parse(String(init?.body)) as {
        parentIds?: string[];
        epicIds: string[];
      };
      const ids = parentIds ?? epicIds;
      calls.push(url);
      await state.delay;
      if (state.fail) return { ok: false, status: 503 };
      const items = ids
        .filter((id) => id !== 'd' && !(state.clear && id === 'b' && !parentIds))
        .map((epicId) => {
          if (parentIds) {
            const counts = state.clear && epicId === 'b' ? {} : { s1: 7 };
            return { parentId: epicId, counts, archivedCount: 0 };
          }
          if (url.includes('/relations/'))
            return { epicId, related: 2, blocks: 0, blockedBy: 0, total: 2 };
          if (url.includes('/time-summary/')) return { epicId, totalMinutes: 45 };
          return {
            epicId,
            provider: 'jira',
            remoteTaskId: epicId,
            remoteKey: 'ENG-' + epicId,
            title: 'Remote',
            workAreaName: 'Delivery',
            statusName: 'Open',
            webUrl: null,
            linkedAt: '2026-08-19T10:00:00.000Z',
          };
        });
      return { ok: true, json: async () => ({ items }) };
    });
    return { b, c, d, child, state, hold, calls };
  }

  it('does not show old badges while a new archive mode loads the same IDs', async () => {
    const { hold, calls } = badgeBatches();
    renderBoard('/board');
    await screen.findByRole('link', { name: 'Open linked task ENG-b in DevChain' });
    const release = hold();
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Filter epics' }));
      fireEvent.click(await screen.findByRole('switch', { name: 'Show archived epics' }));
      await waitFor(() => expect(calls).toHaveLength(8));
      expect(screen.getByText('Epic b')).toBeInTheDocument();
      expect(screen.queryByTitle('Sub-epics')).toBeNull();
      expect(screen.queryByTestId('epic-time-badge')).toBeNull();
      expect(screen.queryByText('Related 2')).toBeNull();
      expect(screen.queryByRole('link', { name: 'Open linked task ENG-b in DevChain' })).toBeNull();
    } finally {
      release();
    }
    await screen.findByRole('link', { name: 'Open linked task ENG-b in DevChain' });
  });

  it('keeps both row layouts stable through membership changes, failure and a fresh batch', async () => {
    const list = boardCacheKeys.list('project-1', 'active');
    const { b, c, d, child, state, hold, calls } = badgeBatches();
    const { queryClient } = renderBoard('/board');
    await screen.findByRole('link', { name: 'Open linked task ENG-b in DevChain' });
    fireEvent.doubleClick(screen.getByRole('heading', { name: 'Done' }));
    await screen.findByRole('button', { name: /Done column/ });
    const rows = jest.spyOn(tooltips, 'EpicTooltipWrapper');
    const retained = () => {
      expect(screen.getByTitle('Sub-epics')).toHaveTextContent('7');
      expect(screen.getByText('Related 2')).toBeInTheDocument();
      expect(screen.getByTestId('epic-relation-total-badge')).toHaveTextContent('2');
      expect(screen.getAllByTestId('epic-time-badge')).toHaveLength(2);
      expect(
        screen.getByRole('link', { name: 'Open linked task ENG-b in DevChain' }),
      ).toBeInTheDocument();
      expect(rows.mock.calls.map(([props]) => props.title)).not.toContain('Epic c');
      expect(mockPreviewCommit).not.toHaveBeenCalled();
    };
    let release = hold();
    try {
      mockPreviewCommit.mockClear();
      calls.length = 0;
      act(() => {
        queryClient.setQueryData(list, { items: [b, c, child] });
      });
      await waitFor(() => expect(calls).toHaveLength(4));
      retained();
      state.fail = true;
      release();
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      retained();
      state.fail = false;
      await act(async () => {
        await queryClient.refetchQueries({
          type: 'active',
          predicate: (q) => q.state.status === 'error',
        });
      });
      expect(calls).toHaveLength(8);
      retained();

      release = hold();
      act(() => {
        queryClient.setQueryData(list, { items: [b, c, d, child] });
      });
      await waitFor(() => expect(calls).toHaveLength(12));
      retained();
      state.clear = true;
      release();
      await waitFor(() => expect(screen.queryByTitle('Sub-epics')).toBeNull());
      await waitFor(() => expect(screen.queryByText('Related 2')).toBeNull());
      expect(screen.getAllByTestId('epic-time-badge')).toHaveLength(1);
      expect(screen.queryByRole('link', { name: 'Open linked task ENG-b in DevChain' })).toBeNull();
      expect(screen.getByTestId('epic-relation-total-badge')).toHaveTextContent('2');
      expect(rows.mock.calls.map(([props]) => props.title)).not.toContain('Epic c');
      expect(mockPreviewCommit).toHaveBeenCalled();
    } finally {
      release();
      rows.mockRestore();
    }
  });

  it('performs one batch read of the loaded root Epics and renders typed badges', async () => {
    relationsBatch = () => ({
      ok: true,
      json: async () => ({
        items: [{ epicId: 'root-1', related: 2, blocks: 0, blockedBy: 1, total: 3 }],
      }),
    });
    renderBoard('/board');

    expect(await screen.findByText('Related 2')).toBeInTheDocument();
    expect(screen.getByText('Blocked by 1')).toBeInTheDocument();
    expect(screen.queryByText(/Blocks /)).not.toBeInTheDocument();
    // root-2 has no relation summary: no badges anywhere for it.
    expect(screen.getByText('Epic root-2')).toBeInTheDocument();

    await waitFor(() => expect(relationBatchCalls().length).toBeGreaterThanOrEqual(1));
    for (const body of relationBatchCalls()) {
      expect(body).toBe(JSON.stringify({ epicIds: ['root-1', 'root-2'] }));
    }
  });

  it('renders directional Related pieces when the batch carries a complete group', async () => {
    relationsBatch = () => ({
      ok: true,
      json: async () => ({
        items: [
          {
            epicId: 'root-1',
            related: 3,
            blocks: 0,
            blockedBy: 1,
            total: 4,
            relatedSources: 1,
            relatedTargets: 1,
            relatedNeutral: 1,
          },
        ],
      }),
    });
    renderBoard('/board');

    // One source, one target, and one legacy neutral piece replace the plain
    // Related total; Blocks and Blocked by stay separate.
    expect(await screen.findByTitle(/Related sources: 1\./)).toBeInTheDocument();
    expect(screen.getByTitle(/Related targets: 1\./)).toBeInTheDocument();
    expect(screen.getByTitle('Related without direction: 1')).toBeInTheDocument();
    expect(screen.getByText('Blocked by 1')).toBeInTheDocument();
    expect(screen.queryByText('Related 3')).not.toBeInTheDocument();
  });

  it('batches the loaded sub-Epics under a parent filter', async () => {
    relationsBatch = () => ({
      ok: true,
      json: async () => ({
        items: [{ epicId: 'child-1', related: 0, blocks: 2, blockedBy: 0, total: 2 }],
      }),
    });
    renderBoard('/board?p=root-1');

    expect(await screen.findByText('Blocks 2')).toBeInTheDocument();

    await waitFor(() => expect(relationBatchCalls().length).toBeGreaterThanOrEqual(1));
    for (const body of relationBatchCalls()) {
      expect(body).toBe(JSON.stringify({ epicIds: ['child-1'] }));
    }
  });

  it('keeps the Board rendered and badge-free when the batch read fails', async () => {
    relationsBatch = () => ({ ok: false, status: 502, json: async () => ({}) });
    renderBoard('/board');

    expect(await screen.findByText('Epic root-1')).toBeInTheDocument();
    expect(screen.getByText('Epic root-2')).toBeInTheDocument();
    await waitFor(() => expect(relationBatchCalls().length).toBeGreaterThanOrEqual(1));
    expect(screen.queryByTestId('epic-relation-badges')).not.toBeInTheDocument();
  });

  it('renders no badges when the batch returns no relation summaries', async () => {
    renderBoard('/board');

    expect(await screen.findByText('Epic root-1')).toBeInTheDocument();
    await waitFor(() => expect(relationBatchCalls().length).toBeGreaterThanOrEqual(1));
    expect(screen.queryByTestId('epic-relation-badges')).not.toBeInTheDocument();
  });
});
