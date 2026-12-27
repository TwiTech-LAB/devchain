import React from 'react';
import { act, render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useNavigate, useLocation } from 'react-router-dom';
import { BackendProvider } from '@/ui/lib/backend-provider';
import { BackendBoundary, ProjectGate } from '@/ui/components/BackendBoundary';
import { projectsQueryKeys } from '@/ui/pages/projects/lib/project-query-keys';
import { useBoardPageController } from '@/ui/hooks/useBoardPageController';
import { pendingKey } from '@/ui/hooks/board/usePendingBoardEdits';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { RuntimeProvider } from '@/ui/hooks/useRuntime';
import { fetchSubEpics } from './board/lib/board-api';
import { readBoardMembership, recordBoardTransfer } from '@/ui/lib/board-membership';
import { boardCacheKeys, refreshBoardCache } from '@/ui/lib/board-cache';
import { ToastHost } from '@/ui/components/shared/ToastHost';
import { tracksQueryKeys } from '@/ui/lib/tracks';
import { emptyTrackActions } from '@/ui/components/chat/ChatSidebar.test-helpers';
import { ChatTrackPicker } from '@/ui/components/chat/ChatTrackPicker';
import { useChatTrack } from '@/ui/hooks/chat/useChatTrack';
import type { Epic } from '@/ui/types';
import { BoardPage } from './BoardPage';
// Mock project selection to provide a selected project
let mockVerification: 'checking' | 'failed' | undefined;
let mockSelectedProject = { id: 'project-1', name: 'Project Alpha' } as {
  id: string;
  name: string;
  workspaceId?: string;
} | null;
jest.mock('@/ui/hooks/useProjectSelection', () => ({
  useSelectedProject: () => ({
    projects: [],
    projectsLoading: false,
    projectsError: mockVerification === 'failed',
    projectsRefreshing: mockVerification === 'checking',
    refetchProjects: jest.fn(),
    selectedWorkspaceId: mockSelectedProject?.workspaceId,
    selectedProjectId: mockSelectedProject?.id ?? null,
    selectedProject: mockSelectedProject,
    setSelectedProjectId: jest.fn(),
  }),
}));

// Minimal socket mock to satisfy BoardPage subscription wiring
interface MockSocket {
  on: jest.Mock;
  off: jest.Mock;
  emit: jest.Mock;
  disconnect: jest.Mock;
}
const handlers: Record<string, ((...args: unknown[]) => unknown)[]> = {};
const mockSocket: MockSocket = {
  on: jest.fn(),
  off: jest.fn(),
  emit: jest.fn(),
  disconnect: jest.fn(),
};
mockSocket.on.mockImplementation((event: string, cb: (...args: unknown[]) => unknown) => {
  handlers[event] = handlers[event] || [];
  handlers[event].push(cb);
  return mockSocket;
});
mockSocket.off.mockImplementation((event: string, cb: (...args: unknown[]) => unknown) => {
  if (!handlers[event]) return mockSocket;
  handlers[event] = handlers[event].filter((fn) => fn !== cb);
  return mockSocket;
});
jest.mock('socket.io-client', () => ({ io: () => mockSocket }));

// JSDOM lacks ResizeObserver used by Radix
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(global as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const { on, off, disconnect } = mockSocket;
beforeEach(() => {
  mockVerification = undefined;
  mockSelectedProject = { id: 'project-1', name: 'Project Alpha' };
  Object.keys(handlers).forEach((event) => delete handlers[event]);
  jest.clearAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

function hold() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe('BoardPage.url-filters', () => {
  function Wrapper({
    children,
    initialEntries = ['/board'] as string[],
    client,
  }: {
    children: React.ReactNode;
    initialEntries?: string[];
    /** One client for a test that renders again and needs the same cache. */
    client?: QueryClient;
  }) {
    const queryClient =
      client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return (
      <MemoryRouter initialEntries={initialEntries}>
        <QueryClientProvider client={queryClient}>
          <RuntimeProvider>{children}</RuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>
    );
  }

  let navigate: ReturnType<typeof useNavigate>;
  function LocationProbe() {
    navigate = useNavigate();
    const location = useLocation();
    return <div data-testid="loc-search">{location.search}</div>;
  }

  describe('BoardPage — URL filters and history navigation', () => {
    const originalFetch = global.fetch;
    let fetchMock: jest.Mock;

    beforeEach(() => {
      // Basic fetch stubs for statuses/epics/agents/sub-epics
      fetchMock = jest.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith('/api/statuses')) {
          return {
            ok: true,
            json: async () => ({
              items: [
                { id: 's1', projectId: 'project-1', label: 'Todo', color: '#aaa', position: 0 },
                {
                  id: 's2',
                  projectId: 'project-1',
                  label: 'In Progress',
                  color: '#0af',
                  position: 1,
                },
                { id: 's3', projectId: 'project-1', label: 'Done', color: '#0f0', position: 2 },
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
              items: [
                {
                  id: 'root-1',
                  projectId: 'project-1',
                  title: 'Epic Root',
                  description: null,
                  statusId: 's1',
                  version: 1,
                  parentId: null,
                  agentId: null,
                  tags: [],
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                },
                {
                  id: 'root-2',
                  projectId: 'project-1',
                  title: 'Epic Two',
                  description: null,
                  statusId: 's2',
                  version: 1,
                  parentId: null,
                  agentId: null,
                  tags: [],
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                },
              ],
            }),
          } as Response;
        }
        if (url.startsWith('/api/epics?parentId=')) {
          return { ok: true, json: async () => ({ items: [] }) } as Response;
        }
        if (url.endsWith('/sub-epics/counts/batch')) {
          return { ok: true, json: async () => ({ items: [] }) } as Response;
        }
        return { ok: true, json: async () => ({}) } as Response;
      }) as jest.Mock;
      global.fetch = fetchMock as unknown as typeof fetch;
    });

    afterEach(() => {
      if (originalFetch) {
        global.fetch = originalFetch;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (global.fetch as jest.Mock | undefined)?.mockClear?.();
    });

    it.each([
      ['/board', 'active'],
      ['/board?ar=all', 'all'],
    ])('fetches %s with type=%s', async (path, type) => {
      render(
        <Wrapper initialEntries={[path]}>
          <Routes>
            <Route
              path="/board"
              element={
                <>
                  <LocationProbe />
                  <BoardPage />
                </>
              }
            />
          </Routes>
        </Wrapper>,
      );

      await waitFor(() => {
        // Check that epics fetch was called with type=active (default)
        const epicsCalls = fetchMock.mock.calls.filter((call: unknown[]) =>
          String(call[0]).includes('/api/epics?projectId='),
        );
        expect(epicsCalls.length).toBeGreaterThan(0);
        expect(String(epicsCalls[0][0])).toContain('type=' + type);
      });
    });
  });
  describe('track filter and pickers', () => {
    const originalFetch = global.fetch;
    const projectId = 'project-1';
    const trackId = 'track-1';
    const mainAgent = { projectId, id: 'main-agent', name: 'Main Engineer', trackId: null };
    const trackAgent = { projectId, id: 'track-agent', name: 'Track Engineer', trackId };
    const root: Epic = {
      id: 'main-root',
      createdBy: null,
      projectId,
      title: 'Main epic',
      statusId: 's1',
      parentId: null,
      description: null,
      agentId: null,
      version: 1,
      tags: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const trackRoot = {
      ...root,
      id: 'track-root',
      title: 'Track epic',
      agentId: trackAgent.id,
      trackId,
    };
    const tracks = [{ id: trackId, name: 'Feature Work', projectId, status: 'active' }];
    let projectTracks: typeof tracks;
    let projectAgents: (typeof mainAgent | typeof trackAgent)[];
    let parentOutsideList: Epic | null | Error;
    let parentDelay: Promise<void> | undefined;
    let children: Epic[];
    let createCalls: unknown[];
    let deletedPaths: string[];
    let expectedParents: (string | null)[];
    let childReads: string[];
    let failChildren: boolean;
    let bulkCalls: unknown[];
    let extraStatus: boolean;
    let trackDelay: Promise<void> | undefined;
    let failTrackList: boolean;
    let deleteDelay: Promise<void> | undefined;
    let writeDelay: Promise<void> | undefined;
    let failWrites: boolean;
    let failList: boolean;
    let updates: Partial<Epic>[];
    let saved: Map<string, Epic>;
    let projectRows: Epic[] | undefined;
    let failCounts: boolean;
    let archivedCount: number;
    let listDelay: Promise<void> | undefined;
    let otherProjectRows: Epic[] | null;
    const conflict = () =>
      ({ ok: false, status: 409, json: async () => ({ message: 'Conflict' }) }) as Response;

    beforeEach(() => {
      projectTracks = tracks;
      projectAgents = [mainAgent, trackAgent];
      parentOutsideList = null;
      parentDelay = undefined;
      children = [];
      createCalls = [];
      deletedPaths = [];
      expectedParents = [];
      childReads = [];
      failChildren = false;
      bulkCalls = [];
      extraStatus = false;
      trackDelay = undefined;
      failTrackList = false;
      deleteDelay = undefined;
      writeDelay = undefined;
      failWrites = false;
      failList = false;
      updates = [];
      saved = new Map();
      projectRows = undefined;
      failCounts = false;
      archivedCount = 0;
      listDelay = undefined;
      otherProjectRows = null;
      global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname, searchParams } = new URL(String(input), 'http://localhost');
        const json = (body: unknown) => ({ ok: true, json: async () => body }) as Response;
        if (pathname === '/api/tracks') {
          await trackDelay;
          if (failTrackList) throw new Error('Track list unavailable');
          return json({ items: projectTracks, total: projectTracks.length });
        }
        if (pathname === '/api/statuses') {
          return json({
            items: [
              { id: 's1', projectId, label: 'Todo', color: '#aaa', position: 0 },
              ...(extraStatus
                ? [{ id: 's2', projectId, label: 'Done', color: '#abc', position: 1 }]
                : []),
            ],
          });
        }
        if (pathname === '/api/agents') {
          return json({
            items: searchParams.get('track') === 'all' ? projectAgents : [mainAgent],
          });
        }
        if (pathname === '/api/epics') {
          if (init?.method === 'POST') {
            const payload = JSON.parse(String(init.body)) as Record<string, unknown>;
            createCalls.push(payload);
            await writeDelay;
            if (failWrites) return conflict();
            return json({ ...root, ...payload, id: 'created-epic' });
          }
          await listDelay;
          if (failList) return { ok: false, status: 503 } as Response;
          if (searchParams.has('parentId')) {
            const parentId = searchParams.get('parentId')!;
            childReads.push(parentId);
            if (failChildren) return { ok: false, status: 503 } as Response;
            const items = children.filter((row) => row.parentId === parentId);
            return json({ items, total: items.length });
          }
          if (otherProjectRows && searchParams.get('projectId') === 'project-2') {
            return json({ items: otherProjectRows });
          }
          const rows = projectRows ?? (projectTracks.length ? [root, trackRoot] : [root]);
          const parentOnly = searchParams.get('parentOnly') === 'true';
          return json({ items: rows.filter((row) => !parentOnly || !row.parentId) });
        }
        if (pathname.endsWith('/sub-epics/counts/batch'))
          return failCounts
            ? ({ ok: false, status: 503 } as Response)
            : json({
                items: [{ parentId: root.id, counts: { s1: children.length }, archivedCount }],
              });
        if (pathname === '/api/epics/bulk-update') {
          bulkCalls.push(JSON.parse(String(init?.body)));
          if (failWrites) return conflict();
          return json([]);
        }
        if (pathname.startsWith('/api/epics/')) {
          if (init?.method === 'DELETE') {
            deletedPaths.push(pathname);
            expectedParents.push(searchParams.get('expectedParentId'));
            await deleteDelay;
            return failWrites ? conflict() : json({});
          }
          if (failWrites && init?.method && init.method !== 'GET') {
            await writeDelay;
            return conflict();
          }
          if (init?.method === 'PUT') {
            const data = JSON.parse(String(init.body)) as Partial<Epic>;
            const row = [...(projectRows ?? [root, trackRoot]), ...children].find(
              (item) => pathname === '/api/epics/' + item.id,
            )!;
            updates.push(data);
            const previous = saved.get(row.id) ?? row;
            if (data.version !== previous.version) return conflict();
            const updated = { ...previous, ...data, version: previous.version + 1 };
            saved.set(row.id, updated);
            return json(updated);
          }
          await parentDelay;
          if (parentOutsideList instanceof Error) throw parentOutsideList;
          return parentOutsideList && pathname === `/api/epics/${parentOutsideList.id}`
            ? json(parentOutsideList)
            : ({ ok: false, status: 404 } as Response);
        }
        return json({});
      });
    });

    afterEach(() => {
      global.fetch = originalFetch;
      act(() => {
        window.dispatchEvent(new Event('online'));
      });
    });

    function renderBoard(search = '', client?: QueryClient) {
      const tree = () => (
        <Wrapper initialEntries={[`/board${search}`]} client={client}>
          <LocationProbe />
          <BoardPage />
        </Wrapper>
      );
      const view = render(tree());
      return () => view.rerender(tree());
    }

    async function chooseTrack(name: string) {
      fireEvent.click(await screen.findByRole('combobox', { name: 'Track' }));
      fireEvent.click(await screen.findByRole('option', { name }));
    }

    // These routes exercise the actual selectors, storage and URL without mounting a terminal.
    function ChatPicker() {
      const { tracks, tracksError, selectedTrack, selectTrack } = useChatTrack(projectId);
      return (
        <ChatTrackPicker
          {...emptyTrackActions()}
          tracks={tracks}
          tracksError={tracksError}
          trackId={selectedTrack?.id ?? 'main'}
          onSelect={selectTrack}
          onCreate={jest.fn()}
        />
      );
    }

    function renderChatAndBoard(initialEntry: string, client?: QueryClient) {
      render(
        <Wrapper initialEntries={[initialEntry]} client={client}>
          <LocationProbe />
          <Routes>
            <Route path="/chat" element={<ChatPicker />} />
            <Route path="/board" element={<BoardPage />} />
          </Routes>
        </Wrapper>,
      );
    }

    it('shares Main and named tracks between Chat and Board and keeps All tracks on Board', async () => {
      renderChatAndBoard('/chat');
      const chat = () => screen.getByRole('combobox', { name: 'Track' });
      const board = () => screen.getByRole('combobox', { name: 'Track' });
      fireEvent.keyDown(await screen.findByRole('combobox', { name: 'Track' }), {
        key: 'ArrowDown',
      });
      const option = await screen.findByRole('option', { name: /^Feature Work/ });
      fireEvent.keyDown(option, { key: 'Enter' });
      await waitFor(() => expect(chat()).toHaveTextContent('Feature Work'));
      act(() => navigate('/board'));
      await waitFor(() => expect(board()).toHaveTextContent('Feature Work'));
      expect(screen.queryByText(root.title)).toBeNull();
      await chooseTrack('Main');
      act(() => navigate('/chat'));
      expect(chat()).toHaveTextContent('Main');

      act(() => navigate('/board'));
      await waitFor(() => expect(board()).toHaveTextContent('Main'));
      await chooseTrack('Feature Work');
      await chooseTrack('All tracks');
      expect(board()).toHaveTextContent('All tracks');
      act(() => navigate('/chat'));
      await waitFor(() => expect(chat()).toHaveTextContent('Feature Work'));
    });

    // Keep the real query cache and router alive as Board hands the selection to Chat.
    it.each(['pending', 'failed'] as const)(
      'shares a deliberate cached track with Chat while the Board refresh is %s',
      async (refresh) => {
        const key = `chat-track:${projectId}`;
        const beta = { ...tracks[0], id: 'track-2', name: 'Beta' };
        projectTracks = [...tracks, beta];
        sessionStorage.setItem(key, trackId);
        const client = new QueryClient({
          defaultOptions: { queries: { retry: 1, retryDelay: 0 } },
        });
        const listKey = tracksQueryKeys.list(projectId);
        client.setQueryData(listKey, projectTracks);
        const release = delayTracks();
        renderChatAndBoard('/board', client);
        const trigger = await screen.findByRole('combobox', { name: 'Track' });
        expect(trigger).toHaveTextContent('Feature Work');
        expect(client.getQueryState(listKey)?.fetchStatus).toBe('fetching');
        if (refresh === 'failed') {
          failTrackList = true;
          release();
          await waitFor(() =>
            expect(client.getQueryState(listKey)).toMatchObject({
              status: 'error',
              fetchStatus: 'idle',
              fetchFailureCount: 2,
            }),
          );
          await chooseTrack('Beta');
        } else {
          fireEvent.keyDown(trigger, { key: 'b' });
        }
        expect(trigger).toHaveTextContent('Beta');
        expect(screen.getByTestId('loc-search')).toHaveTextContent('tr=track-2');
        expect(sessionStorage.getItem(key)).toBe(beta.id);
        failTrackList = false;
        act(() => navigate('/chat'));
        expect(screen.getByRole('combobox', { name: 'Track' })).toHaveTextContent('Beta');
        expect(screen.getByRole('region', { name: 'Track controls' })).toHaveTextContent('Beta');
        if (refresh === 'pending') release();
        await waitFor(() =>
          expect(client.getQueryState(listKey)).toMatchObject({
            status: 'success',
            fetchStatus: 'idle',
          }),
        );
        expect(screen.getByRole('combobox', { name: 'Track' })).toHaveTextContent('Beta');
        expect(sessionStorage.getItem(key)).toBe(beta.id);
      },
    );

    it('still changes Board scope and resets parent and page when tab storage is unavailable', async () => {
      const set = Storage.prototype.setItem;
      const write = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
        this: Storage,
        key,
        value,
      ) {
        if (this === sessionStorage && key === `chat-track:${projectId}`)
          throw new Error('blocked');
        set.call(this, key, value);
      });
      try {
        renderBoard('?tr=main&p=main-root&pg=2');
        await chooseTrack('Feature Work');
        expect(screen.getByTestId('loc-search').textContent).toBe('?tr=track-1');
        expect(await screen.findByText(trackRoot.title)).toBeInTheDocument();
        expect(screen.queryByText(root.title)).toBeNull();
      } finally {
        write.mockRestore();
      }
    });

    it('does not save a cached link that the refreshed list no longer contains', async () => {
      const key = `chat-track:${projectId}`;
      sessionStorage.setItem(key, trackId);
      const client = new QueryClient();
      client.setQueryData(tracksQueryKeys.list(projectId), [
        ...tracks,
        { ...tracks[0], id: 'removed', name: 'Removed' },
      ]);
      const release = delayTracks();
      renderBoard('?tr=removed', client);
      const trigger = await screen.findByRole('combobox', { name: 'Track' });
      expect(trigger).toHaveTextContent('Removed');
      expect(sessionStorage.getItem(key)).toBe(trackId);
      release();
      await waitFor(() => expect(trigger).toHaveTextContent('All tracks'));
      expect(sessionStorage.getItem(key)).toBe(trackId);
    });

    it.each(['card', 'collapsed card', 'list row'])(
      'opens Chat on the track selected from a %s in All tracks',
      async (layout) => {
        const user = userEvent.setup();
        renderChatAndBoard('/board?tr=main');
        await chooseTrack('All tracks');
        if (layout === 'collapsed card') {
          fireEvent.doubleClick(await screen.findByTitle('Double-click to collapse this column'));
          await screen.findByRole('button', { name: /^Todo column/ });
        } else if (layout === 'list row') {
          await user.click(screen.getByRole('button', { name: 'List view' }));
          await screen.findByRole('row', { name: /Track epic/ });
        }

        const label = await screen.findByRole('button', { name: 'Open Feature Work in Chat' });
        if (layout === 'collapsed card') {
          label.focus();
          await user.keyboard('{Enter}');
        } else {
          await user.click(label);
        }
        await waitFor(() =>
          expect(screen.getByRole('combobox', { name: 'Track' })).toHaveTextContent('Feature Work'),
        );
      },
    );

    it('remembers only a resolved Board track and restores each project on switch', async () => {
      const key = `chat-track:${projectId}`;
      sessionStorage.setItem(key, 'main');
      sessionStorage.setItem('chat-track:project-2', 'main');
      const rerender = renderBoard('?tr=track-1');
      await waitFor(() => expect(sessionStorage.getItem(key)).toBe(trackId));
      act(() => navigate('/board?tr=missing'));
      expect(screen.getByRole('combobox', { name: 'Track' })).toHaveTextContent('All tracks');
      expect(sessionStorage.getItem(key)).toBe(trackId);
      mockSelectedProject = { id: 'project-2', name: 'Project Beta' };
      rerender();
      await waitFor(() => expect(screen.getByTestId('loc-search')).toHaveTextContent('tr=main'));
      mockSelectedProject = { id: projectId, name: 'Project Alpha' };
      rerender();
      await waitFor(() => expect(screen.getByTestId('loc-search')).toHaveTextContent('tr=track-1'));
      expect(sessionStorage.getItem(key)).toBe(trackId);
    });

    // The real Board route exercises client filtering, URL changes, roster reads, and both layouts.
    it('filters both board layouts and labels tracked epics in the all-tracks view', async () => {
      renderBoard();
      const trackedCard = await screen.findByRole('group', { name: /^Epic: Track epic\./ });
      expect(within(trackedCard).getByText('Feature Work')).toBeInTheDocument();
      expect(within(trackedCard).getByText(trackAgent.name)).toBeInTheDocument();
      expect(screen.getByText(root.title)).toBeInTheDocument();

      await chooseTrack('Main');
      expect(screen.queryByText(trackRoot.title)).toBeNull();
      expect(screen.getByTestId('loc-search')).toHaveTextContent('tr=main');

      fireEvent.click(screen.getByRole('button', { name: 'List view' }));
      await chooseTrack('Feature Work');
      expect(screen.queryByText(root.title)).toBeNull();
      expect(screen.getByTestId('loc-search')).toHaveTextContent('tr=track-1');
      expect(screen.getByRole('row', { name: /Track epic/ })).not.toHaveTextContent('Feature Work');

      await chooseTrack('All tracks');
      expect(screen.getByRole('row', { name: /Track epic/ })).toHaveTextContent('Feature Work');
      expect(screen.getByRole('row', { name: /Main epic/ })).toBeInTheDocument();
      expect(screen.getByTestId('loc-search')).not.toHaveTextContent('tr=');
      fireEvent.click(screen.getByRole('button', { name: 'Kanban view' }));
      expect(await screen.findByRole('group', { name: /^Epic: Track epic\./ })).toBeInTheDocument();
      expect(screen.getByRole('navigation', { name: 'Board source' })).toBeInTheDocument();
    });

    async function openDelete(bulk: boolean, epic: Epic) {
      if (bulk) {
        fireEvent.click(await screen.findByRole('checkbox', { name: `Select ${epic.title}` }));
        fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      } else {
        fireEvent.keyDown(
          await screen.findByRole('group', { name: new RegExp(`^Epic: ${epic.title}\\.`) }),
          { key: 'Delete' },
        );
      }
      return screen.findByRole('dialog', { name: bulk ? 'Delete 1 Epic' : 'Delete Epic' });
    }

    it('uses the confirmed column and version for a second keyboard move during a held refresh', async () => {
      extraStatus = true;
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      renderBoard('?tr=main', client);
      const card = () => screen.getByRole('group', { name: /^Epic: Main epic\./ });
      await screen.findByText(root.title);
      const { promise: held, release } = hold();
      listDelay = held;
      try {
        fireEvent.keyDown(card(), { key: 'ArrowRight' });
        await waitFor(() => expect(updates).toHaveLength(1));
        await waitFor(() => expect(client.isMutating()).toBe(0));
        await waitFor(() =>
          expect(card().closest('[data-board-drop-status-id]')).toHaveAttribute(
            'data-board-drop-status-id',
            's2',
          ),
        );
        fireEvent.keyDown(card(), { key: 'ArrowLeft' });
        await waitFor(() =>
          expect(updates).toEqual([
            { statusId: 's2', version: 1 },
            { statusId: 's1', version: 2 },
          ]),
        );
      } finally {
        release();
      }
    });

    it.each([false, true])(
      'keeps the confirmed List assignment actionable when reads fail (expanded child=%s)',
      async (expanded) => {
        extraStatus = true;
        const child = { ...root, id: 'child', title: 'Child edit', parentId: root.id };
        if (expanded) {
          projectRows = [root, child];
          children = [child];
        }
        renderBoard('?tr=main&v=list');
        if (expanded)
          fireEvent.click(await screen.findByRole('button', { name: 'Expand sub-epics' }));
        const title = expanded ? child.title : root.title;
        const row = () => within(screen.getByRole('row', { name: new RegExp(title) }));
        await screen.findByRole('row', { name: new RegExp(title) });
        failList = true;
        fireEvent.click(row().getByRole('combobox', { name: 'Assignee' }));
        fireEvent.click(await screen.findByRole('option', { name: mainAgent.name }));
        await waitFor(() =>
          expect(row().getByRole('combobox', { name: 'Assignee' })).toHaveTextContent(
            mainAgent.name,
          ),
        );
        fireEvent.keyDown(row().getByRole('combobox', { name: '' }), { key: 'Enter' });
        fireEvent.click(await screen.findByRole('option', { name: 'Done' }));
        await waitFor(() =>
          expect(updates).toEqual([
            { agentId: mainAgent.id, version: 1 },
            { statusId: 's2', version: 2 },
          ]),
        );
        await waitFor(() => expect(row().getByText('Done')).toBeInTheDocument());
      },
    );

    it('keeps a successful dialog create visible when the list cannot refresh', async () => {
      renderBoard('?tr=main');
      const create = await startDraft();
      failList = true;
      fireEvent.click(create);
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(await screen.findByTestId('epic-title-created-epic')).toHaveTextContent('Draft title');
      expect(screen.getAllByText('Draft title')).toHaveLength(1);
    });

    it.each([false, true])(
      'keeps confirmed deletions out of a failed refresh (bulk=%s)',
      async (bulk) => {
        renderBoard(bulk ? '?tr=main&v=list' : '?tr=main');
        const dialog = await openDelete(bulk, root);
        failList = true;
        fireEvent.click(
          within(dialog).getByRole('button', { name: bulk ? 'Delete All' : 'Delete' }),
        );
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(screen.queryByText(root.title)).toBeNull();
      },
    );

    it.each([true, false])('closes the delete confirmation on Back (bulk=%s)', async (bulk) => {
      renderBoard(bulk ? '?v=list&tr=main' : '?tr=main');
      await chooseTrack('Feature Work');
      const dialog = await openDelete(bulk, trackRoot);
      act(() => navigate(-1));
      expect(dialog).not.toBeInTheDocument();
      act(() => navigate(1));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(deletedPaths).toEqual([]);
    });

    it.each([
      { bulk: false, mixed: false },
      { bulk: true, mixed: false },
      { bulk: true, mixed: true },
    ])(
      'keeps the new confirmation and stops further deletes after Back (bulk=$bulk, mixed=$mixed)',
      async ({ bulk, mixed }) => {
        const release = delayDelete();
        renderBoard(bulk ? '?v=list&tr=main' : '?tr=main');
        await chooseTrack(mixed ? 'All tracks' : 'Feature Work');
        if (mixed) {
          fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Track epic' }));
          fireEvent.click(screen.getByRole('checkbox', { name: 'Select Main epic' }));
          fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
        }
        const dialog = mixed
          ? await screen.findByRole('dialog', { name: 'Delete 2 Epics' })
          : await openDelete(bulk, trackRoot);
        const name = bulk ? 'Delete All' : 'Delete';
        fireEvent.click(within(dialog).getByRole('button', { name }));
        await waitFor(() => expect(deletedPaths).toEqual(['/api/epics/track-root']));
        act(() => navigate(-1));
        const next = await openDelete(bulk, root);
        expect(within(next).getByRole('button', { name })).toBeDisabled();
        release();
        await waitFor(() => expect(within(next).getByRole('button', { name })).toBeEnabled());
        expect(next).toBeInTheDocument();
        expect(deletedPaths).toEqual(['/api/epics/track-root']);
      },
    );

    // Keep the last presentation committed while the home cache starts a real refetch.
    // BackendBoundary gives this Board a different query client from project selection.
    const remoteId = '11111111-1111-4111-8111-111111111111';
    async function remoteBoard(path = '/board?v=list') {
      const workspaceId = 'workspace-1';
      mockSelectedProject = { id: projectId, name: 'Remote project', workspaceId };
      const home = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const key = projectsQueryKeys.available(workspaceId);
      const projects = { items: [mockSelectedProject], total: 1 };
      home.setQueryData(key, projects);
      const read = global.fetch;
      const remoteRequests: string[] = [];
      global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/remotes/bindings')
          return {
            ok: true,
            json: async () => ({ items: [{ projectId, remoteId, state: 'remote' }] }),
          } as Response;
        if (url === '/api/remotes')
          return {
            ok: true,
            json: async () => ({
              items: [{ id: remoteId, online: true, versionMatches: true, name: 'VM' }],
            }),
          } as Response;
        if (url.startsWith(`/r/${remoteId}/`)) remoteRequests.push(url);
        return read(url.replace(`/r/${remoteId}`, ''), init);
      });
      let scoped!: QueryClient;
      let board!: ReturnType<typeof useBoardPageController>;
      function Probe() {
        scoped = useQueryClient();
        board = useBoardPageController();
        return null;
      }
      const tree = () => (
        <Wrapper initialEntries={[path]} client={home}>
          <LocationProbe />
          <BackendProvider>
            <BackendBoundary>
              <ProjectGate scope="page">
                <Probe />
              </ProjectGate>
            </BackendBoundary>
          </BackendProvider>
        </Wrapper>
      );
      const view = render(tree());
      await waitFor(() => expect(board?.content.kind).toBe('list'));
      await waitFor(() => expect(scoped.isFetching()).toBe(0));
      expect(scoped).not.toBe(home);
      expect(scoped.getQueryState(key)).toBeUndefined();
      expect(remoteRequests.some((path) => path.includes('/api/epics?projectId='))).toBe(true);
      return {
        home,
        scoped,
        key,
        remoteRequests,
        projects,
        current: () => board,
        renderVerification: (state: typeof mockVerification) => {
          mockVerification = state;
          view.rerender(tree());
        },
        startCheck: () => {
          let finish!: () => void;
          const request = home.fetchQuery({
            queryKey: key,
            queryFn: () =>
              new Promise<typeof projects>((resolve) => {
                finish = () => resolve(projects);
              }),
          });
          expect(home.getQueryState(key)?.fetchStatus).toBe('fetching');
          return async () => {
            finish();
            await request;
          };
        },
      };
    }

    it('blocks retained remote actions and socket refreshes when the home list is checking or absent', async () => {
      const remote = await remoteBoard();
      const { toolbar, content, trackSwitcher } = remote.current();
      if (content.kind !== 'list' || !toolbar || !trackSwitcher)
        throw new Error('Expected the verified List');
      const search = screen.getByTestId('loc-search').textContent;
      const before = remote.remoteRequests.length;
      const resume = remote.startCheck();
      act(() => {
        handlers.connect.forEach((connect) => connect());
        content.openBulkEdit(root);
        content.changePage(2);
        toolbar.changeViewMode('kanban');
        trackSwitcher.onValueChange('main');
      });
      expect(remote.remoteRequests).toHaveLength(before);
      expect(screen.getByTestId('loc-search').textContent).toBe(search);
      expect(sessionStorage.getItem('chat-track:project-1')).toBeNull();
      expect(localStorage.getItem('devchain:board:columns:project-1')).toBeNull();
      expect(remote.current().dialogs.bulkEdit.controller.isOpen).toBe(false);
      await act(resume);
      remote.home.removeQueries({ queryKey: remote.key });
      act(() => content.openEpicDetails(root));
      expect(screen.getByTestId('loc-search').textContent).toBe(search);
      remote.home.setQueryData(remote.key, remote.projects);
      act(() => content.changePage(2));
      expect(screen.getByTestId('loc-search')).toHaveTextContent('pg=2');
    });

    describe('delete dispatch', () => {
      const key = boardCacheKeys.list(projectId, 'active', remoteId);
      const other = { ...trackRoot, trackId: null };
      const child = { ...root, id: 'child', parentId: root.id };
      const original = [root, other, child];

      async function prompt(targets: Epic[]) {
        const remote = await remoteBoard('/board?v=list&tr=main');
        const { scoped } = remote;
        const { content } = remote.current();
        if (content.kind !== 'list') throw new Error('Expected the verified List');
        const publish = (items: Epic[]) => scoped.setQueryData(key, { items, total: items.length });
        publish(original);
        act(() => {
          if (targets.length === 1) content.deleteEpic(targets[0]);
          else content.deleteEpics(targets);
        });
        const dialogs = remote.current().dialogs;
        const confirm =
          targets.length === 1 ? dialogs.deleteEpic.confirm : dialogs.bulkDelete.confirm;
        return { ...remote, publish, confirm };
      }

      it.each([
        { kind: 'single', targets: [root], moved: root },
        { kind: 'bulk', targets: [root, other], moved: other },
        { kind: 'selected descendant', targets: [root, child, other], moved: child },
      ])(
        'rejects a stale $kind confirmation before the next commit',
        async ({ targets, moved }) => {
          const { publish, confirm, current } = await prompt(targets);
          await act(async () => {
            publish(original.map((row) => (row === moved ? { ...row, trackId, version: 2 } : row)));
            await confirm();
          });
          expect(deletedPaths).toEqual([]);
          expect(current().dialogs.deleteEpic.epic).toBeNull();
          expect(current().dialogs.bulkDelete.isOpen).toBe(false);
        },
      );

      it('checks remaining targets when a new roster arrives before staging the delete', async () => {
        const { scoped, publish, confirm } = await prompt([root, other]);
        const newer = [root, { ...other, projectId: 'project-2', version: 2 }, child];
        const unsubscribe = scoped.getMutationCache().subscribe((event) => {
          if (event.type !== 'updated' || event.action.type !== 'pending') return;
          unsubscribe();
          publish(newer);
        });
        await act(async () => {
          await confirm();
        });
        expect(deletedPaths).toEqual([]);
        expect(scoped.getQueryData(key)).toMatchObject({ items: newer });
      });

      function afterOptimisticWrite(scoped: QueryClient, update: () => void) {
        const unsubscribe = scoped.getQueryCache().subscribe((event) => {
          if (
            event.type !== 'updated' ||
            event.action.type !== 'success' ||
            event.query !== scoped.getQueryCache().find({ queryKey: pendingKey(key) })
          )
            return;
          unsubscribe();
          update();
        });
      }

      it.each([root, other])(
        'checks $id again between optimistic removal and fetch',
        async (moved) => {
          const { scoped, publish, confirm } = await prompt([root, other]);
          const newer = original.map((row) =>
            row === moved ? { ...row, trackId, version: 2 } : row,
          );
          afterOptimisticWrite(scoped, () => publish(newer));
          await act(async () => {
            await confirm();
          });
          expect(deletedPaths).toEqual([]);
          expect(scoped.getQueryData(key)).toMatchObject({ items: newer });
        },
      );

      it('does not restore a moved child when dispatch is refused', async () => {
        const { scoped, confirm } = await prompt([child]);
        const childrenKey = boardCacheKeys.children(projectId, root.id, remoteId);
        const moved = { ...child, trackId, version: 2 };
        afterOptimisticWrite(scoped, () =>
          scoped.setQueryData(childrenKey, { items: [moved], total: 1 }),
        );
        await act(async () => {
          await confirm();
        });
        expect(deletedPaths).toEqual([]);
        expect(scoped.getQueryData(childrenKey)).toMatchObject({ items: [moved] });
        // The pending edit never rewrites the roster. The fresher child page
        // must still disqualify this row after the pending edit is released.
        expect(scoped.getQueryData(key)).toMatchObject({ items: original });
        expect(readBoardMembership(scoped, key, 'main')(child)).toBeUndefined();
      });

      it.each(['single', 'bulk', 'edit'])(
        'retires an independent %s prompt on a parent acknowledgement',
        async (kind) => {
          const release = delayDelete();
          const { current, scoped, confirm, publish } = await prompt([root]);
          const { content } = current();
          if (content.kind !== 'list') throw new Error('Expected the verified List');
          let deleting!: Promise<void>;
          act(() => {
            deleting = Promise.resolve(confirm());
          });
          await waitFor(() => expect(deletedPaths).toEqual(['/api/epics/main-root']));
          // The dialog is the only remaining record of the child's old group.
          publish([other]);
          act(() => {
            current().dialogs.deleteEpic.close();
            if (kind === 'edit') content.openBulkEdit([child, other]);
            else if (kind === 'single') content.deleteEpic(child);
            else content.deleteEpics([child, other]);
          });
          const pending = current().dialogs;
          if (kind === 'edit') expect(pending.bulkEdit.controller.isOpen).toBe(true);
          else if (kind === 'single') expect(pending.deleteEpic.epic).toEqual(child);
          else expect(pending.bulkDelete.epicCount).toBe(2);
          await act(async () => {
            release();
            await deleting;
            if (kind !== 'edit')
              await (kind === 'single' ? pending.deleteEpic : pending.bulkDelete).confirm();
          });
          await waitFor(() => expect(scoped.isFetching()).toBe(0));
          expect(current().dialogs.deleteEpic.epic).toBeNull();
          expect(current().dialogs.bulkDelete.isOpen).toBe(false);
          expect(current().dialogs.bulkEdit.controller.isOpen).toBe(false);
          expect(deletedPaths).toEqual(['/api/epics/main-root']);
        },
      );

      it('keeps a parent acknowledgement through verification and a late child read', async () => {
        const release = delayDelete();
        const remote = await prompt([root]);
        const { current, scoped, confirm } = remote;
        const oldChildren = boardCacheKeys.children(projectId, root.id, remoteId);
        act(() => {
          scoped.setQueryData(oldChildren, { items: [child], total: 1 });
        });
        let deleting!: Promise<void>;
        act(() => {
          deleting = Promise.resolve(confirm());
        });
        await waitFor(() => expect(deletedPaths).toEqual(['/api/epics/main-root']));
        remote.renderVerification('checking');
        expect(current().access?.verification).toBeDefined();
        await act(async () => {
          release();
          await deleting;
        });
        await waitFor(() => expect(current().access?.membership?.(child)).toBeUndefined());
        expect(current().access?.membership?.(other)).toEqual(other);
        const readMissing = jest.fn(async () => ({ ok: false, status: 404 }) as Response);
        await expect(
          scoped.fetchQuery({
            queryKey: oldChildren,
            retry: false,
            queryFn: () => fetchSubEpics(root.id, readMissing),
          }),
        ).rejects.toThrow();
        expect(readMissing).toHaveBeenCalledWith('/api/epics?parentId=main-root', undefined);
        expect(readBoardMembership(scoped, key, 'main')(child)).toBeUndefined();
        remote.renderVerification(undefined);
        await waitFor(() => expect(scoped.isFetching()).toBe(0));
        const reparented = { ...child, parentId: other.id, version: 2 };
        await act(async () => {
          remote.publish([other, reparented]);
          scoped.setQueryData(oldChildren, { items: [child], total: 1 });
          scoped.setQueryData(boardCacheKeys.parentLookup(projectId, root.id, remoteId), root);
        });
        const membership = readBoardMembership(scoped, key, 'main');
        expect(membership(root)).toBeUndefined();
        expect(membership(child)).toBeUndefined();
        expect(membership(reparented)).toEqual(reparented);
        expect(deletedPaths).toEqual(['/api/epics/main-root']);
      });

      it('stops the continuation on a move before React commits and cannot replay it', async () => {
        const release = delayDelete();
        const { publish, confirm } = await prompt([other, root]);
        let deleting!: Promise<void>;
        act(() => {
          deleting = Promise.resolve(confirm());
        });
        await waitFor(() => expect(deletedPaths).toEqual(['/api/epics/track-root']));
        await act(async () => {
          publish([{ ...root, trackId, version: 2 }, child]);
          release();
          await deleting;
          publish(original);
          await confirm();
        });
        expect(deletedPaths).toEqual(['/api/epics/track-root']);
      });
    });

    it('stops a remote delete and its refetch before the home verification commit', async () => {
      const release = delayDelete();
      const remote = await remoteBoard();
      const { content } = remote.current();
      if (content.kind !== 'list') throw new Error('Expected the verified List');
      act(() => content.deleteEpics([trackRoot, root]));
      let deleting!: Promise<void>;
      act(() => {
        deleting = Promise.resolve(remote.current().dialogs.bulkDelete.confirm());
      });
      await waitFor(() => expect(deletedPaths).toEqual(['/api/epics/track-root']));
      const before = remote.remoteRequests.length;
      const resume = remote.startCheck();
      projectTracks = [];
      await act(async () => {
        release();
        await deleting;
      });
      expect(deletedPaths).toEqual(['/api/epics/track-root']);
      expect(remote.remoteRequests).toHaveLength(before);
      expect(remote.current().dialogs.bulkDelete.isOpen).toBe(false);
      remote.renderVerification('checking');
      await act(resume);
      remote.renderVerification(undefined);
      await waitFor(() => expect(remote.scoped.isFetching()).toBe(0));
      const recovered = remote.current().content;
      if (recovered.kind !== 'list') throw new Error('Expected the recovered List');
      expect(recovered.epics.map((epic) => epic.id)).toEqual([root.id]);
      expect(deletedPaths).toEqual(['/api/epics/track-root']);
      act(() => recovered.deleteEpics([root]));
      await act(async () => {
        await remote.current().dialogs.bulkDelete.confirm();
      });
      expect(deletedPaths).toEqual(['/api/epics/track-root', '/api/epics/main-root']);
    });

    it('retires a partially completed delete on project verification and requires a fresh confirmation', async () => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const release = delayDelete();
      const rerender = renderBoard('?v=list', client);
      fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Track epic' }));
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select Main epic' }));
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      const dialog = await screen.findByRole('dialog', { name: 'Delete 2 Epics' });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete All' }));
      await waitFor(() => expect(deletedPaths).toEqual(['/api/epics/track-root']));
      mockVerification = 'checking';
      rerender();
      expect(dialog).not.toBeInTheDocument();
      projectTracks = [];
      release();
      await waitFor(() => expect(client.isMutating()).toBe(0));
      mockVerification = 'failed';
      rerender();
      expect(deletedPaths).toEqual(['/api/epics/track-root']);
      mockVerification = undefined;
      rerender();
      await waitFor(() => expect(client.isFetching()).toBe(0));
      expect(screen.queryByText(trackRoot.title)).toBeNull();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(deletedPaths).toEqual(['/api/epics/track-root']);
      const fresh = await openDelete(true, root);
      fireEvent.click(within(fresh).getByRole('button', { name: 'Delete All' }));
      await waitFor(() =>
        expect(deletedPaths).toEqual(['/api/epics/track-root', '/api/epics/main-root']),
      );
    });

    it('guards keyboard and route actions during a check and retires the held selection on a project change', async () => {
      extraStatus = true;
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const rerender = renderBoard('?tr=main', client);
      const card = await screen.findByRole('group', { name: /^Epic: Main epic/ });
      await waitFor(() => expect(client.isFetching()).toBe(0));
      const before = jest.mocked(global.fetch).mock.calls.length;
      mockVerification = 'checking';
      rerender();
      fireEvent.keyDown(card, { key: 'ArrowRight' });
      fireEvent.keyDown(card, { key: 'Delete' });
      fireEvent.click(screen.getByRole('button', { name: 'List view' }));
      await act(async () => {
        await client.invalidateQueries({ queryKey: boardCacheKeys.all });
      });
      expect(jest.mocked(global.fetch).mock.calls).toHaveLength(before);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.getByTestId('loc-search')).toHaveTextContent('?tr=main');
      expect(localStorage.getItem('devchain:board:columns:project-1')).toBeNull();
      mockSelectedProject = { id: 'project-2', name: 'Project Beta' };
      rerender();
      expect(screen.queryByText(root.title)).toBeNull();
    });

    it('rejects a late Board response while a held selection is being rechecked', async () => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const rerender = renderBoard('?tr=main&v=list', client);
      fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Main epic' }));
      const key = boardCacheKeys.list(projectId, 'active');
      const original = client.getQueryData(key);
      let finish!: (response: Response) => void;
      const late = new Promise<Response>((resolve) => {
        finish = resolve;
      });
      const read = global.fetch;
      global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) =>
        String(input).startsWith('/api/epics?projectId=') ? late : read(input, init),
      );
      const request = client.refetchQueries({ queryKey: key });
      mockVerification = 'checking';
      rerender();
      await act(async () => {
        finish({ ok: true, json: async () => ({ items: [] }) } as Response);
        await request;
      });
      expect(client.getQueryData(key)).toEqual(original);
      expect(screen.getByRole('checkbox', { name: 'Select Main epic' })).toBeChecked();
      mockSelectedProject = { id: 'project-2', name: 'Project Beta' };
      rerender();
      expect(screen.queryByText(root.title)).toBeNull();
      mockVerification = undefined;
      global.fetch = read;
      otherProjectRows = [
        { ...root, id: 'next', projectId: 'project-2', title: 'New project epic' },
      ];
      rerender();
      expect(
        await screen.findByRole('checkbox', { name: 'Select New project epic' }),
      ).not.toBeChecked();
    });

    it('dismisses a changed bulk edit on Back without saving', async () => {
      renderBoard('?tr=main');
      await chooseTrack('Feature Work');
      fireEvent.click(
        await screen.findByRole('button', { name: 'Bulk edit parent and sub-epics' }),
      );
      const row = await screen.findByTestId('bulk-row-track-root');
      fireEvent.click(within(row).getByRole('combobox', { name: 'Assignee' }));
      fireEvent.click(await screen.findByRole('option', { name: 'Unassigned' }));
      expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();
      act(() => navigate(-1));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(bulkCalls).toEqual([]);
    });

    async function startDraft() {
      fireEvent.click(await screen.findByRole('button', { name: 'Add epic to Todo' }));
      fireEvent.change(screen.getByLabelText('Title *'), { target: { value: 'Draft title' } });
      return screen.getByRole('button', { name: 'Create' });
    }

    // The full Board controller determines the destination and constructs the REST payload.
    it.each(['Phase', 'Backlog', 'General', null])('creates a root with type %s', async (label) => {
      renderBoard('?tr=main');
      const create = await startDraft();
      if (label) {
        fireEvent.click(screen.getByRole('combobox', { name: 'Type' }));
        fireEvent.click(await screen.findByRole('option', { name: label }));
      }
      fireEvent.click(create);
      await waitFor(() => expect(createCalls).toHaveLength(1));
      if (label) expect(createCalls[0]).toMatchObject({ kind: label.toLowerCase() });
      else expect(createCalls[0]).not.toHaveProperty('kind');
      expect(createCalls[0]).not.toHaveProperty('relation');
    });

    it('clears a stale source without restoring it or losing the Board draft on refresh', async () => {
      projectRows = [{ ...root, kind: 'phase' }];
      renderBoard('?tr=main');
      const create = await startDraft();
      fireEvent.click(screen.getByRole('combobox', { name: 'Type' }));
      fireEvent.click(await screen.findByRole('option', { name: 'Remediation' }));
      const picker = screen.getByRole('combobox', { name: 'Original phase (required)' });
      fireEvent.click(picker);
      fireEvent.click(await screen.findByRole('option', { name: root.title }));
      expect(create).toBeEnabled();
      const refresh = (kind: 'phase' | 'backlog') => {
        projectRows = [{ ...root, kind }];
        act(() =>
          handlers.message.forEach((handler) =>
            handler({
              topic: `project/${projectId}/epics`,
              type: 'updated',
              payload: { epicId: root.id, parentId: null },
            }),
          ),
        );
      };
      refresh('backlog');
      await waitFor(() => expect(create).toBeDisabled());
      expect(screen.getByLabelText('Title *')).toHaveValue('Draft title');
      refresh('phase');
      fireEvent.click(picker);
      await screen.findByRole('option', { name: root.title });
      fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
      expect(create).toBeDisabled();
      expect(picker).toHaveTextContent('Choose a phase or general epic');
    });

    it('requires an eligible Main source in All tracks and keeps refused drafts for retry', async () => {
      projectRows = [
        { ...root, kind: 'phase' },
        { ...trackRoot, kind: 'phase' },
        { ...root, id: 'unknown', title: 'Untyped' },
        { ...root, id: 'queue', title: 'Queue', kind: 'backlog' },
        { ...root, id: 'other-fix', title: 'Other fix', kind: 'remediation' },
        { ...root, id: 'child', title: 'Subtask', parentId: root.id },
      ];
      failWrites = true;
      renderBoard('?tr=all');
      const create = await startDraft();
      fireEvent.click(screen.getByRole('combobox', { name: 'Type' }));
      fireEvent.click(await screen.findByRole('option', { name: 'Remediation' }));
      expect(create).toBeDisabled();
      const picker = screen.getByRole('combobox', { name: 'Original phase (required)' });
      fireEvent.click(picker);
      expect(
        await screen.findByRole('option', { name: /Untyped.*Set its type first/ }),
      ).toHaveAttribute('aria-disabled', 'true');
      expect(
        screen.queryByRole('option', { name: /Track epic|Queue|Other fix|Subtask/ }),
      ).toBeNull();
      fireEvent.click(screen.getByRole('option', { name: root.title }));
      fireEvent.click(create);
      expect(await screen.findByRole('alert')).toHaveTextContent('Conflict');
      expect(createCalls[0]).toMatchObject({
        kind: 'remediation',
        relation: { relatedEpicId: root.id, relation: 'related' },
      });
      expect(createCalls[0]).not.toHaveProperty('trackId');
      expect(screen.getByLabelText('Title *')).toHaveValue('Draft title');
      expect(picker).toHaveTextContent(root.title);
      expect(create).toBeEnabled();

      act(() => navigate('/board?tr=track-1'));
      fireEvent.click(await screen.findByRole('button', { name: 'Create in Feature Work' }));
      expect(picker).not.toHaveTextContent(root.title);
      expect(create).toBeDisabled();
      fireEvent.click(picker);
      fireEvent.click(await screen.findByRole('option', { name: trackRoot.title }));
      failWrites = false;
      fireEvent.click(create);
      await waitFor(() =>
        expect(createCalls[1]).toMatchObject({
          trackId,
          kind: 'remediation',
          relation: { relatedEpicId: trackRoot.id, relation: 'related' },
        }),
      );
    });

    // Exercise the dialog and mutation observer together across two draft lifetimes.
    it.each([true, false])(
      'isolates a reopened draft from a delayed submit (failure=%s)',
      async (fails) => {
        const client = new QueryClient();
        renderBoard('?tr=main', client);
        const { promise: held, release } = hold();
        writeDelay = held;
        failWrites = fails;
        const create = await startDraft();
        fireEvent.click(create);
        await waitFor(() => expect(createCalls).toHaveLength(1));
        expect(create).toBeDisabled();
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Add epic to Todo' }));
        const title = screen.getByLabelText('Title *');
        expect(title).toHaveValue('');
        fireEvent.change(title, { target: { value: 'Next draft' } });
        const next = screen.getByRole('button', { name: 'Create' });
        expect(next).toBeEnabled();
        release();
        await waitFor(() => expect(client.isMutating()).toBe(0));
        expect(screen.getByLabelText('Title *')).toHaveValue('Next draft');
        expect(next).toBeEnabled();
        failWrites = false;
        fireEvent.click(next);
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(createCalls[1]).toMatchObject({ title: 'Next draft' });
        fireEvent.click(await screen.findByRole('button', { name: 'Add epic to Todo' }));
        expect(screen.getByLabelText('Title *')).toHaveValue('');
      },
    );

    describe('explicit draft parent', () => {
      const chosen = { ...root, id: 'chosen', title: 'Chosen epic' };
      const picker = () => screen.getByRole('combobox', { name: 'Parent' });
      const lookup = () =>
        jest.mocked(global.fetch).mock.calls.filter(([url]) => String(url) === '/api/epics/chosen');
      const refresh = () =>
        act(() =>
          handlers.message.forEach((handler) =>
            handler({
              topic: `project/${projectId}/epics`,
              type: 'updated',
              payload: { epicId: chosen.id, parentId: null },
            }),
          ),
        );
      async function choose(label: string) {
        fireEvent.click(picker());
        fireEvent.click(await screen.findByRole('option', { name: label }));
      }
      async function open() {
        projectRows = [root, chosen, trackRoot];
        children = [{ ...root, id: 'current-child', parentId: root.id, title: 'Existing child' }];
        const rerender = renderBoard('?tr=main&p=main-root');
        await screen.findByText('Existing child');
        const create = await startDraft();
        await choose(chosen.title);
        expect(picker()).toHaveTextContent(chosen.title);
        expect(lookup()).toHaveLength(0);
        projectRows = [root, trackRoot];
        return { create, rerender };
      }

      it('keeps the selected archived root through a delayed lookup and submits it on Enter', async () => {
        const user = userEvent.setup();
        const { create } = await open();
        const { promise: held, release } = hold();
        parentDelay = held;
        parentOutsideList = { ...chosen, statusId: 'archived', title: 'Renamed parent' };
        refresh();
        try {
          await waitFor(() => expect(lookup()).toHaveLength(1));
          expect(create).toBeDisabled();
          expect(picker()).toHaveTextContent(chosen.title);
          expect(picker()).toHaveAccessibleDescription(/checking the selected parent/i);
          expect(screen.getByTestId('parent-banner')).toHaveTextContent(root.title);
          const title = screen.getByLabelText('Title *');
          await user.type(title, ' edited{Enter}');
          fireEvent.submit(create.closest('form')!);
          expect(createCalls).toEqual([]);
          expect(title).toHaveValue('Draft title edited');
        } finally {
          release();
        }
        await waitFor(() => expect(create).toBeEnabled());
        expect(picker()).toHaveTextContent('Renamed parent');
        await user.keyboard('{Enter}');
        await waitFor(() =>
          expect(createCalls).toEqual([
            expect.objectContaining({
              projectId,
              parentId: chosen.id,
              title: 'Draft title edited',
            }),
          ]),
        );
      });

      it.each([
        ['deleted', null],
        ['wrong track', { ...chosen, trackId }],
        ['another project', { ...chosen, projectId: 'other' }],
        ['a child', { ...chosen, parentId: root.id }],
      ] as const)('requires a new choice when the off-page parent is %s', async (_, parent) => {
        const { create } = await open();
        parentOutsideList = parent;
        refresh();
        await screen.findByRole('alert');
        expect(picker()).toHaveAccessibleDescription(/unavailable/i);
        expect(create).toBeDisabled();
        fireEvent.submit(create.closest('form')!);
        expect(createCalls).toEqual([]);
        await choose(root.title);
        fireEvent.click(create);
        await waitFor(() =>
          expect(createCalls).toEqual([expect.objectContaining({ parentId: root.id })]),
        );
      });

      it('keeps No parent reachable when the list and both lookups have no candidates', async () => {
        const { create } = await open();
        projectRows = [];
        refresh();
        await screen.findByRole('alert');
        expect(create).toBeDisabled();
        await choose('No parent');
        expect(create).toBeEnabled();
        refresh();
        fireEvent.click(create);
        await waitFor(() =>
          expect(createCalls).toEqual([expect.objectContaining({ parentId: null })]),
        );
      });

      it('keeps the local text on failure and revalidates the resolved selection on another event', async () => {
        const { create } = await open();
        fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Notes' } });
        fireEvent.change(screen.getByLabelText('Tags'), { target: { value: 'one, two' } });
        parentOutsideList = new Error('offline');
        refresh();
        const retry = await screen.findByRole('button', { name: 'Retry parent lookup' });
        expect(create).toBeDisabled();
        parentOutsideList = chosen;
        fireEvent.click(retry);
        await waitFor(() => expect(create).toBeEnabled());
        expect(picker()).toHaveTextContent(chosen.title);
        parentOutsideList = null;
        refresh();
        await screen.findByRole('alert');
        expect(create).toBeDisabled();
        expect(screen.getByLabelText('Title *')).toHaveValue('Draft title');
        expect(screen.getByLabelText('Description')).toHaveValue('Notes');
        expect(screen.getByLabelText('Tags')).toHaveValue('one, two');
        expect(createCalls).toEqual([]);
      });

      it('does not wait for a separate URL lookup after the chosen parent is verified', async () => {
        const { create } = await open();
        projectRows = [];
        const { promise: held, release } = hold();
        const fetch = global.fetch;
        global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          if (String(input) === `/api/epics/${root.id}`) await held;
          return fetch(input, init);
        });
        parentOutsideList = chosen;
        refresh();
        try {
          await waitFor(() => expect(lookup()).toHaveLength(1));
          await waitFor(() => expect(create).toBeEnabled());
          expect(picker()).toHaveTextContent(chosen.title);
          fireEvent.click(create);
          await waitFor(() => expect(createCalls[0]).toMatchObject({ parentId: chosen.id }));
        } finally {
          release();
        }
      });

      it.each(['change selection', 'reopen', 'accept track', 'switch project'])(
        'ignores a delayed resolution after %s',
        async (action) => {
          const { create, rerender } = await open();
          const { promise: held, release } = hold();
          parentDelay = held;
          parentOutsideList = chosen;
          refresh();
          await waitFor(() => expect(lookup()).toHaveLength(1));
          expect(create).toBeDisabled();
          if (action === 'change selection') await choose('No parent');
          if (action === 'reopen') {
            fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
            await startDraft();
          }
          if (action === 'accept track') {
            act(() => navigate('/board?tr=track-1&p=track-root'));
            expect(create).toBeDisabled();
            fireEvent.click(await screen.findByRole('button', { name: 'Create in Feature Work' }));
          }
          if (action === 'switch project') {
            mockSelectedProject = { id: 'project-2', name: 'Project Beta' };
            rerender();
          }
          await act(async () => release());
          const current = screen.getByRole('button', { name: 'Create' });
          expect(screen.getByLabelText('Title *')).toHaveValue('Draft title');
          if (action === 'switch project') {
            expect(current).toBeDisabled();
            fireEvent.submit(current.closest('form')!);
            expect(createCalls).toEqual([]);
            return;
          }
          await waitFor(() => expect(current).toBeEnabled());
          fireEvent.click(current);
          const expected =
            action === 'reopen' ? root.id : action === 'accept track' ? trackRoot.id : null;
          await waitFor(() =>
            expect(createCalls).toEqual([expect.objectContaining({ parentId: expected })]),
          );
        },
      );
    });

    // A real list refresh and POST verify both the parent choice and the submitted text.
    it('keeps No parent and draft fields through refresh and a failed create', async () => {
      children = [{ ...root, id: 'existing-child', title: 'Existing child', parentId: root.id }];
      renderBoard('?tr=main&p=main-root');
      await screen.findByText('Existing child');
      const create = await startDraft();
      fireEvent.click(screen.getByRole('combobox', { name: 'Parent' }));
      fireEvent.click(await screen.findByRole('option', { name: 'No parent' }));
      fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Notes' } });
      fireEvent.change(screen.getByLabelText('Tags'), { target: { value: 'one, , two' } });
      children = [{ ...children[0], title: 'Updated child' }];
      act(() =>
        handlers.message.forEach((handler) =>
          handler({
            topic: `project/${projectId}/epics`,
            type: 'updated',
            payload: { epic: children[0] },
          }),
        ),
      );
      await screen.findByText('Updated child');
      failWrites = true;
      fireEvent.click(create);
      await waitFor(() => expect(createCalls).toHaveLength(1));
      await waitFor(() => expect(create).toBeEnabled());
      expect(screen.getByLabelText('Title *')).toHaveValue('Draft title');
      expect(screen.getByLabelText('Description')).toHaveValue('Notes');
      expect(screen.getByLabelText('Tags')).toHaveValue('one, , two');
      failWrites = false;
      fireEvent.change(screen.getByLabelText('Title *'), { target: { value: 'Retry' } });
      fireEvent.click(create);
      await waitFor(() =>
        expect(createCalls[1]).toMatchObject({
          projectId,
          statusId: 's1',
          parentId: null,
          title: 'Retry',
          description: 'Notes',
          tags: ['one', 'two'],
        }),
      );
    });

    it.each(['Back', 'track.removed'])(
      'requires approval to move a draft to Main after %s',
      async (event) => {
        renderBoard('?tr=main');
        await chooseTrack('Feature Work');
        const create = await startDraft();
        fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'My notes' } });
        fireEvent.change(screen.getByLabelText('Tags'), { target: { value: 'one, two' } });
        if (event === 'Back') {
          act(() => navigate(-1));
        } else {
          projectTracks = [];
          act(() =>
            handlers.message.forEach((handler) =>
              handler({
                topic: `project/${projectId}/state`,
                type: 'track.removed',
                payload: { trackId },
              }),
            ),
          );
        }
        const alert = await screen.findByRole('alert');
        expect(alert).toHaveTextContent('Feature Work');
        expect(alert).toHaveTextContent('Main');
        expect(create).toBeDisabled();
        fireEvent.submit(create.closest('form')!);
        expect(screen.getByLabelText('Title *')).toHaveValue('Draft title');
        fireEvent.click(screen.getByRole('button', { name: 'Create in Main' }));
        expect(createCalls).toEqual([]);
        expect(create).toBeEnabled();
        fireEvent.click(create);
        await waitFor(() => expect(createCalls).toHaveLength(1));
        expect(createCalls[0]).toMatchObject({
          title: 'Draft title',
          description: 'My notes',
          tags: ['one', 'two'],
          parentId: null,
        });
        expect(createCalls[0]).not.toHaveProperty('trackId');
      },
    );

    it('uses the new track and its default parent only after acceptance', async () => {
      renderBoard('?tr=main');
      await screen.findByRole('combobox', { name: 'Track' });
      const create = await startDraft();
      act(() => navigate('/board?tr=track-1&p=track-root'));
      fireEvent.click(await screen.findByRole('button', { name: 'Create in Feature Work' }));
      expect(createCalls).toEqual([]);
      expect(screen.getByRole('combobox', { name: 'Parent' })).toHaveTextContent(trackRoot.title);
      fireEvent.click(create);
      await waitFor(() =>
        expect(createCalls[0]).toMatchObject({ trackId, parentId: trackRoot.id }),
      );
    });

    it('unblocks the original draft on Forward', async () => {
      renderBoard('?tr=main');
      await chooseTrack('Feature Work');
      const create = await startDraft();
      act(() => navigate(-1));
      expect(create).toBeDisabled();
      act(() => navigate(1));
      expect(screen.queryByRole('alert')).toBeNull();
      fireEvent.click(create);
      await waitFor(() => expect(createCalls[0]).toMatchObject({ trackId, title: 'Draft title' }));
    });

    it('keeps a Main draft writable in All tracks', async () => {
      renderBoard();
      await chooseTrack('Main');
      const create = await startDraft();
      act(() => navigate(-1));
      expect(create).toBeEnabled();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('does not offer to move a draft to another project', async () => {
      const rerender = renderBoard('?tr=main');
      const create = await startDraft();
      mockSelectedProject = { id: 'project-2', name: 'Project Beta' };
      rerender();
      expect(create).toBeDisabled();
      expect(screen.getByRole('alert')).toHaveTextContent('Project Alpha');
      expect(screen.getByLabelText('Title *')).toHaveValue('Draft title');
      fireEvent.submit(create.closest('form')!);
      expect(screen.queryByRole('button', { name: /Create in/ })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(createCalls).toEqual([]);
    });

    // A write that waits for the network would be sent on reconnect, after its dialog closed.
    it.each(['delete', 'bulk delete', 'bulk edit', 'create'] as const)(
      'sends a %s confirmed offline at once and nothing on reconnect',
      async (write) => {
        renderBoard(write === 'bulk delete' ? '?v=list&tr=main' : '?tr=main');
        await chooseTrack('Feature Work');
        let confirm: HTMLElement;
        let sent: () => unknown[];
        if (write === 'create') {
          confirm = await startDraft();
          sent = () => createCalls;
        } else if (write === 'bulk edit') {
          fireEvent.click(
            await screen.findByRole('button', { name: 'Bulk edit parent and sub-epics' }),
          );
          const row = await screen.findByTestId('bulk-row-track-root');
          fireEvent.click(within(row).getByRole('combobox', { name: 'Assignee' }));
          fireEvent.click(await screen.findByRole('option', { name: 'Unassigned' }));
          confirm = screen.getByRole('button', { name: 'Save changes' });
          sent = () => bulkCalls;
        } else {
          const bulk = write === 'bulk delete';
          const dialog = await openDelete(bulk, trackRoot);
          confirm = within(dialog).getByRole('button', { name: bulk ? 'Delete All' : 'Delete' });
          sent = () => deletedPaths;
        }
        act(() => {
          window.dispatchEvent(new Event('offline'));
        });
        fireEvent.click(confirm);
        await waitFor(() => expect(sent()).toHaveLength(1));
        act(() => navigate(-1));
        act(() => {
          window.dispatchEvent(new Event('online'));
        });
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(sent()).toHaveLength(1);
      },
    );

    describe('rows of another project', () => {
      const beta = { id: 'project-2', name: 'Project Beta' };
      const betaRoot: Epic = { ...root, id: 'beta-root', projectId: beta.id, title: 'Beta epic' };
      const list = (client: QueryClient, id: string) =>
        client.getQueryData(boardCacheKeys.list(id, 'active'));
      let client: QueryClient;

      beforeEach(() => {
        client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        otherProjectRows = [betaRoot];
      });

      it('applies a late delete acknowledgement only to the originating project', async () => {
        const release = delayDelete();
        const sameId = { ...betaRoot, id: root.id };
        otherProjectRows = [sameId];
        const rerender = renderBoard('?tr=main', client);
        const dialog = await openDelete(false, root);
        fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
        await waitFor(() => expect(deletedPaths).toEqual(['/api/epics/main-root']));
        mockSelectedProject = beta;
        rerender();
        await screen.findByText(sameId.title);
        release();
        await waitFor(() => expect(client.isMutating()).toBe(0));
        const key = boardCacheKeys.list(projectId, 'active');
        client.setQueryData(key, { items: [root], total: 1001 });
        expect(readBoardMembership(client, key, 'main')(root)).toBeUndefined();
        expect(
          readBoardMembership(client, boardCacheKeys.list(beta.id, 'active'), 'main')(sameId),
        ).toEqual(sameId);
        expect(deletedPaths).toEqual(['/api/epics/main-root']);
      });

      // The hook renders for the second project before the request of the first one fails.
      it.each(['create', 'update', 'delete'] as const)(
        'preserves both server lists after a late failed %s',
        async (write) => {
          failWrites = true;
          const { promise: held, release } = hold();
          if (write === 'delete') deleteDelay = held;
          else writeDelay = held;
          if (write === 'update') extraStatus = true;
          const rerender = renderBoard('?tr=main', client);
          if (write === 'create') {
            fireEvent.click(await startDraft());
          } else if (write === 'update') {
            fireEvent.keyDown(await screen.findByRole('group', { name: /^Epic: Main epic\./ }), {
              key: 'ArrowRight',
            });
          } else {
            const dialog = await openDelete(false, root);
            fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
          }
          await waitFor(() => expect(client.isMutating()).toBe(1));
          expect(list(client, projectId)).toEqual({ items: [root, trackRoot] });

          mockSelectedProject = beta;
          rerender();
          await waitFor(() => expect(list(client, beta.id)).toEqual({ items: [betaRoot] }));
          release();
          await waitFor(() => expect(client.isMutating()).toBe(0));

          expect(list(client, beta.id)).toEqual({ items: [betaRoot] });
          expect(list(client, projectId)).toEqual({ items: [root, trackRoot] });
          expect(screen.queryByText(root.title)).toBeNull();
        },
      );

      it('hides a child of the first project when its drilldown URL stays active', async () => {
        children = [{ ...root, id: 'alpha-child', title: 'Alpha child', parentId: root.id }];
        const rerender = renderBoard('?tr=main&v=list&p=main-root', client);
        expect(await screen.findByRole('row', { name: /Alpha child/ })).toBeInTheDocument();

        mockSelectedProject = beta;
        rerender();
        expect(screen.queryByRole('row', { name: /Alpha child/ })).toBeNull();
        await waitFor(() => expect(list(client, beta.id)).toEqual({ items: [betaRoot] }));
        expect(screen.queryByRole('row', { name: /Alpha child/ })).toBeNull();
        expect(screen.queryByRole('checkbox', { name: 'Select Alpha child' })).toBeNull();
      });
    });

    function delayDelete() {
      let release!: () => void;
      deleteDelay = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    }

    function delayTracks() {
      const { promise: held, release } = hold();
      trackDelay = held;
      return release;
    }

    it('resolves a removed track to Main when Add opens during the first load', async () => {
      const release = delayTracks();
      renderBoard('?tr=removed-track');
      fireEvent.click(await screen.findByRole('button', { name: /^Todo column/ }));
      const create = await startDraft();
      expect(create).toBeDisabled();
      release();
      await waitFor(() => expect(create).toBeEnabled());
      expect(screen.queryByRole('alert')).toBeNull();
      fireEvent.click(create);
      await waitFor(() => expect(createCalls).toHaveLength(1));
      expect(createCalls[0]).not.toHaveProperty('trackId');
    });

    it('blocks a draft if the URL changes before the first track response', async () => {
      const release = delayTracks();
      renderBoard('?tr=track-1');
      const create = await startDraft();
      act(() => navigate('/board?tr=main'));
      release();
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Feature Work'));
      expect(create).toBeDisabled();
    });

    it('uses the URL scope for selection during the first track load', async () => {
      const release = delayTracks();
      renderBoard('?tr=track-1&v=list');
      fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Track epic' }));
      act(() => navigate('/board?v=list&tr=main'));
      const box = await screen.findByRole('checkbox', { name: 'Select Main epic' });
      expect(screen.queryByText('1 selected')).toBeNull();
      fireEvent.click(box);
      release();
      await screen.findByRole('combobox', { name: 'Track' });
      expect(box).toBeChecked();
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      fireEvent.click(screen.getByRole('button', { name: 'Delete All' }));
      await waitFor(() => expect(deletedPaths).toEqual(['/api/epics/main-root']));
    });

    it('keeps actionable selections outside a status filter or a partial roster and forgets confirmed removals', async () => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const key = boardCacheKeys.list(projectId, 'active');
      renderBoard('?tr=main&v=list', client);
      const box = () => screen.getByRole('checkbox', { name: 'Select Main epic' });
      await screen.findByText(root.title);
      fireEvent.click(box());
      act(() => navigate('/board?tr=main&v=list&st=s2'));
      expect(screen.queryByText(root.title)).toBeNull();
      expect(screen.getByText('1 selected')).toBeInTheDocument();
      await act(async () => {
        client.setQueryData(key, { items: [], total: 1001 });
      });
      fireEvent.click(screen.getByRole('button', { name: 'Bulk Edit' }));
      expect(await screen.findByTestId('bulk-row-main-root')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      act(() => client.setQueryData(key, { items: [], total: 0 }));
      await waitFor(() => expect(screen.queryByText('1 selected')).toBeNull());
      act(() => {
        client.setQueryData(key, { items: [root], total: 1 });
        navigate('/board?tr=main&v=list');
      });
      await screen.findByText(root.title);
      expect(box()).not.toBeChecked();
    });

    it('uses the child selection across collapse and removes it when only its own query observes a move', async () => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const child = { ...root, id: 'child', title: 'Child', parentId: root.id };
      children = [child];
      renderBoard('?tr=main&v=list', client);
      await screen.findByText(root.title);
      act(() =>
        client.setQueryData(boardCacheKeys.list(projectId, 'active'), {
          items: [root, child],
          total: 2,
        }),
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Expand sub-epics' }));
      fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Child' }));
      fireEvent.click(screen.getByRole('button', { name: 'Collapse sub-epics' }));
      fireEvent.click(screen.getByRole('button', { name: 'Bulk Edit' }));
      expect(await screen.findByTestId('bulk-row-child')).toBeInTheDocument();
      expect(screen.queryByTestId('bulk-row-main-root')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      act(() =>
        client.setQueryData(boardCacheKeys.children(projectId, root.id), {
          items: [{ ...child, version: 2, trackId }],
          total: 1,
        }),
      );
      await waitFor(() => expect(screen.queryByText('1 selected')).toBeNull());
      fireEvent.click(screen.getByRole('button', { name: 'Expand sub-epics' }));
      expect(screen.queryByRole('checkbox', { name: 'Select Child' })).toBeNull();
    });

    it.each(['main', 'all'])(
      'rechecks a %s prompt against the target rather than response identity',
      async (track) => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const key = boardCacheKeys.list(projectId, 'active');
        renderBoard(track === 'main' ? '?v=list&tr=main' : '?v=list', client);
        const prompt = await openDelete(true, root);
        act(() =>
          client.setQueryData(key, {
            items: [{ ...root, title: 'Updated', version: 2 }],
            total: 1,
          }),
        );
        await waitFor(() =>
          expect(client.getQueryData(key)).toMatchObject({ items: [{ title: 'Updated' }] }),
        );
        expect(prompt).toBeInTheDocument();
        act(() =>
          client.setQueryData(key, { items: [{ ...root, trackId, version: 3 }], total: 1 }),
        );
        if (track === 'all') {
          await screen.findByText(root.title);
          expect(prompt).toBeInTheDocument();
          act(() =>
            client.setQueryData(key, {
              items: [{ ...root, projectId: 'other', version: 4 }],
              total: 1,
            }),
          );
        }
        await waitFor(() => expect(prompt).not.toBeInTheDocument());
        expect(deletedPaths).toEqual([]);
      },
    );

    it.each(['roster', 'parent', 'children', 'unchanged'])(
      'keeps selection unavailable after a failed %s recovery until a successful retry',
      async (kind) => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const drilldown = kind === 'parent' || kind === 'children';
        const parent = { ...root, id: 'archived-parent', title: 'Archived' };
        const child = { ...root, id: 'child', title: 'Child', parentId: parent.id };
        if (drilldown) {
          parentOutsideList = parent;
          children = [child];
        }
        const rerender = renderBoard(
          '?tr=main&v=list' + (drilldown ? '&p=' + parent.id : ''),
          client,
        );
        const box = await screen.findByRole('checkbox', {
          name: 'Select ' + (drilldown ? child.title : root.title),
        });
        fireEvent.click(box);
        await waitFor(() => expect(client.isFetching()).toBe(0));
        mockVerification = 'failed';
        rerender();
        let release!: (response: Response) => void;
        const response = new Promise<Response>((resolve) => {
          release = resolve;
        });
        const read = global.fetch;
        const url =
          kind === 'parent'
            ? '/api/epics/' + parent.id
            : kind === 'children'
              ? '/api/epics?parentId='
              : '/api/epics?projectId=';
        let attempts = 0;
        global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
          if (!String(input).startsWith(url)) return read(input, init);
          if (++attempts === 1) return response;
          const moved = {
            ...(kind === 'parent' ? parent : drilldown ? child : root),
            trackId,
            version: 2,
          };
          const payload =
            kind === 'parent'
              ? moved
              : { items: kind === 'unchanged' ? [root] : [moved], total: 1001 };
          return Promise.resolve({ ok: true, json: async () => payload } as Response);
        });
        mockVerification = undefined;
        rerender();
        const attemptDelete = () => {
          fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
          expect(screen.queryByRole('dialog')).toBeNull();
          expect(screen.getByText('1 selected')).toBeInTheDocument();
          expect(box).toBeChecked();
          expect(deletedPaths).toEqual([]);
        };
        attemptDelete();
        await act(async () => release({ ok: false, status: 503 } as Response));
        await waitFor(() => expect(client.isFetching()).toBe(0));
        attemptDelete();
        await act(async () => {
          if (kind === 'roster')
            recordBoardTransfer(
              client,
              projectId,
              {
                parentId: trackRoot.id,
                targetTrackId: null,
                updates: [{ id: trackRoot.id, version: trackRoot.version, agentId: null }],
              },
              [],
            );
          else if (kind === 'parent')
            client.setQueryData(boardCacheKeys.parentLookup(projectId, parent.id), null);
          else if (kind === 'children')
            client.setQueryData(boardCacheKeys.children(projectId, parent.id), {
              items: [child],
              total: 1,
            });
          else
            client.setQueryData(boardCacheKeys.list(projectId, 'active'), {
              items: [root],
              total: 1001,
            });
          // An unrelated successful read must not count for the active roster.
          await client.fetchQuery({
            queryKey: boardCacheKeys.list(projectId, 'archived'),
            queryFn: async () => ({ items: [], total: 0 }),
          });
          rerender();
        });
        expect(screen.getByText('Could not refresh Board epics.')).toBeInTheDocument();
        attemptDelete();
        fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
        await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull());
        await waitFor(() => expect(client.isFetching()).toBe(0));
        expect(attempts).toBe(2);
        if (kind === 'unchanged') {
          expect(box).toBeChecked();
          fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
          expect(await screen.findByRole('dialog', { name: 'Delete 1 Epic' })).toBeInTheDocument();
        } else {
          await waitFor(() => expect(screen.queryByText('1 selected')).toBeNull());
          expect(screen.queryByRole('dialog')).toBeNull();
        }
        expect(deletedPaths).toEqual([]);
      },
    );

    it('discards cancelled and superseded Board recovery reads on the same roster', async () => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const rerender = renderBoard('?tr=main&v=list', client);
      fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Main epic' }));
      await waitFor(() => expect(client.isFetching()).toBe(0));
      const key = boardCacheKeys.list(projectId, 'active');
      const original = client.getQueryData(key);
      const read = global.fetch;
      const release: Array<() => void> = [];
      global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).startsWith('/api/epics?projectId=')) {
          await new Promise<void>((resolve) => release.push(resolve));
        }
        return read(input, init);
      });
      for (let attempt = 1; attempt <= 2; attempt++) {
        mockVerification = 'checking';
        rerender();
        mockVerification = undefined;
        rerender();
        await waitFor(() => expect(release).toHaveLength(attempt));
      }
      await act(async () => release[0]());
      expect(screen.getByText('Refreshing Board epics…')).toBeInTheDocument();
      await act(async () => {
        await client.cancelQueries({ queryKey: key, exact: true });
        client.setQueryData(key, original);
        release[1]();
      });
      fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(release).toHaveLength(3));
      await act(async () => release[2]());
      await waitFor(() => expect(screen.queryByText('Refreshing Board epics…')).toBeNull());
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      expect(screen.getByRole('checkbox', { name: 'Select Main epic' })).toBeChecked();
      expect(deletedPaths).toEqual([]);
    });

    it('replaces an uncached child request started before Board recovery', async () => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const child = { ...root, id: 'child', title: 'Child', parentId: root.id };
      children = [child];
      const rerender = renderBoard('?tr=main&v=list', client);
      await screen.findByText(root.title);
      act(() =>
        client.setQueryData(boardCacheKeys.list(projectId, 'active'), {
          items: [root, child],
          total: 2,
        }),
      );
      await userEvent.click(await screen.findByRole('button', { name: 'Expand sub-epics' }));
      fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Child' }));
      act(() => navigate('/board?tr=main&v=list&p=main-root'));
      await screen.findByTestId('parent-banner');
      await waitFor(() => expect(client.isFetching()).toBe(0));
      mockVerification = 'checking';
      rerender();
      const queryKey = boardCacheKeys.children(projectId, root.id);
      client.removeQueries({ queryKey, exact: true });
      let stale!: () => void;
      const older = client
        .fetchQuery({
          queryKey,
          queryFn: () =>
            new Promise<{ items: Epic[] }>((resolve) => {
              stale = () => resolve({ items: [child] });
            }),
        })
        .catch(() => undefined);
      expect(client.getQueryData(queryKey)).toBeUndefined();
      const read = global.fetch;
      let fresh!: () => void;
      const held = new Promise<void>((resolve) => {
        fresh = resolve;
      });
      let replacements = 0;
      global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).startsWith('/api/epics?parentId=')) {
          replacements++;
          await held;
        }
        return read(input, init);
      });
      children = [{ ...child, trackId, version: 2 }];
      mockVerification = undefined;
      rerender();
      await act(async () => {
        stale();
        await older;
      });
      expect(replacements).toBe(1);
      expect(screen.getByText('Refreshing Board epics…')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      expect(screen.queryByRole('dialog')).toBeNull();
      await act(async () => fresh());
      await waitFor(() => expect(screen.queryByText('Refreshing Board epics…')).toBeNull());
      expect(screen.queryByText('1 selected')).toBeNull();
      expect(deletedPaths).toEqual([]);
    });

    it('keeps retained remote handlers blocked after a failed roster is manually updated', async () => {
      const remote = await remoteBoard('/board?tr=main&v=list');
      const original = remote.current().content;
      if (original.kind !== 'list') throw new Error('Expected List');
      act(() => original.deleteEpics([root]));
      const confirm = remote.current().dialogs.bulkDelete.confirm;
      remote.renderVerification('checking');
      const read = global.fetch;
      global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
        String(input).includes('/api/epics?projectId=')
          ? ({ ok: false, status: 503 } as Response)
          : read(input, init),
      );
      remote.renderVerification(undefined);
      await waitFor(() => expect(remote.current().access?.verification?.retry).toBeDefined());
      const key = boardCacheKeys.list(projectId, 'active');
      await act(async () => {
        remote.scoped.setQueryData(key, { items: [root], total: 1 });
        remote.renderVerification(undefined);
      });
      const search = screen.getByTestId('loc-search').textContent;
      const held = remote.current().content;
      if (held.kind !== 'list') throw new Error('Expected held List');
      await act(async () => {
        original.changePage(3);
        held.changePage(2);
        original.deleteEpic(root);
        held.deleteEpics([root]);
        await confirm();
      });
      expect(screen.getByTestId('loc-search').textContent).toBe(search);
      expect(remote.current().dialogs.deleteEpic.epic).toBeNull();
      expect(remote.current().dialogs.bulkDelete.isOpen).toBe(false);
      expect(remote.current().access?.verification?.retry).toBeDefined();
      global.fetch = read;
      act(() => remote.current().access?.verification?.retry?.());
      await waitFor(() => expect(remote.current().access?.verification).toBeUndefined());
      act(() => held.deleteEpics([root]));
      expect(remote.current().dialogs.bulkDelete.isOpen).toBe(false);
      expect(deletedPaths).toEqual([]);
    });

    it('does not reselect a moved group on a stale response or a later return to Main', async () => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const key = boardCacheKeys.list(projectId, 'active');
      const rerender = renderBoard('?tr=main&v=list', client);
      const box = () => screen.getByRole('checkbox', { name: 'Select Main epic' });
      await screen.findByText(root.title);
      fireEvent.click(box());
      mockVerification = 'checking';
      rerender();
      act(() => client.setQueryData(key, { items: [{ ...root, trackId, version: 2 }], total: 1 }));
      expect(box()).toBeChecked();
      mockVerification = undefined;
      rerender();
      await waitFor(() => expect(client.isFetching()).toBe(0));
      expect(screen.queryByText('1 selected')).toBeNull();
      expect(screen.queryByText(root.title)).toBeNull();
      act(() => client.setQueryData(key, { items: [{ ...root, version: 3 }], total: 1 }));
      await screen.findByText(root.title);
      expect(box()).not.toBeChecked();
    });

    it('edits selected rows across pages in All tracks without assigning across tracks', async () => {
      extraStatus = true;
      renderBoard('?v=list&ps=1');
      fireEvent.click(await screen.findByRole('checkbox', { name: /Select (Main|Track) epic/ }));
      act(() => navigate('/board?v=list&ps=1&pg=2'));
      fireEvent.click(await screen.findByRole('checkbox', { name: /Select (Main|Track) epic/ }));
      expect(screen.getByText('2 selected')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Bulk Edit' }));
      expect(screen.queryByRole('combobox', { name: 'Track' })).toBeNull();
      for (const epic of [root, trackRoot]) {
        const row = await screen.findByTestId(`bulk-row-${epic.id}`);
        expect(within(row).getByRole('combobox', { name: 'Assignee' })).toBeDisabled();
        fireEvent.click(within(row).getByRole('combobox', { name: 'Status' }));
        fireEvent.click(await screen.findByRole('option', { name: 'Done' }));
      }
      fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
      await waitFor(() =>
        expect(bulkCalls).toEqual([
          {
            updates: expect.arrayContaining(
              [root, trackRoot].map(({ id, version }) => ({ id, version, statusId: 's2' })),
            ),
          },
        ]),
      );
    });

    it('deletes a mixed selection in All tracks', async () => {
      renderBoard('?v=list');
      for (const epic of [root, trackRoot]) {
        fireEvent.click(await screen.findByRole('checkbox', { name: `Select ${epic.title}` }));
      }
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      fireEvent.click(screen.getByRole('button', { name: 'Delete All' }));
      await waitFor(() =>
        expect(deletedPaths.sort()).toEqual(['/api/epics/main-root', '/api/epics/track-root']),
      );
    });

    // The list keeps selected ids across pages. A track change must not keep a hidden row selected.
    it('deletes only the visible selection after the track filter hides a selected row', async () => {
      renderBoard('?v=list&tr=main');
      fireEvent.click(await screen.findByRole('checkbox', { name: `Select ${root.title}` }));
      expect(screen.getByText('1 selected')).toBeInTheDocument();

      await chooseTrack('Feature Work');
      expect(screen.queryByText('1 selected')).toBeNull();
      fireEvent.click(await screen.findByRole('checkbox', { name: `Select ${trackRoot.title}` }));
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      expect(await screen.findByRole('heading', { name: 'Delete 1 Epic' })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Delete All' }));

      await waitFor(() => expect(deletedPaths).toEqual([`/api/epics/${trackRoot.id}`]));
    });

    it.each([
      ['?tr=removed-track', '?tr=removed-track'],
      ['?tr=removed-track&p=deleted-parent&pg=3', ''],
    ])('shows surviving roots for the removed-track URL %s', async (search, expectedSearch) => {
      renderBoard(search);
      expect(await screen.findByRole('combobox', { name: 'Track' })).toHaveTextContent(
        'All tracks',
      );
      expect(await screen.findByText(root.title)).toBeInTheDocument();
      expect(screen.getByText(trackRoot.title)).toBeInTheDocument();
      expect(screen.queryByTestId('parent-banner')).toBeNull();
      expect(screen.getByTestId('loc-search').textContent).toBe(expectedSearch);
    });

    it('preserves a surviving parent outside the loaded root list after track removal', async () => {
      const parent = { ...root, id: 'moved-parent', title: 'Archived parent in Main' };
      parentOutsideList = parent;
      children = [{ ...root, id: 'moved-child', title: 'Surviving child', parentId: parent.id }];
      renderBoard(`?tr=removed-track&p=${parent.id}`);

      expect(await screen.findByRole('combobox', { name: 'Track' })).toHaveTextContent(
        'All tracks',
      );
      expect(await screen.findByText(parent.title)).toBeInTheDocument();
      expect(screen.getByText('Surviving child')).toBeInTheDocument();
      expect(screen.queryByText(root.title)).toBeNull();
      expect(screen.getByTestId('loc-search')).toHaveTextContent(`p=${parent.id}`);

      fireEvent.click(screen.getByRole('button', { name: 'Add epic to Todo' }));
      fireEvent.change(screen.getByLabelText('Title *'), { target: { value: 'New child' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create' }));
      await waitFor(() => expect(createCalls[0]).toHaveProperty('parentId', parent.id));
    });

    it('hides the track selector for a project without tracks', async () => {
      projectTracks = [];
      renderBoard();
      expect(await screen.findByText(root.title)).toBeInTheDocument();
      expect(screen.queryByRole('combobox', { name: 'Track' })).toBeNull();
    });

    it('keeps the filtered parent when a Main-only board has not loaded that parent row', async () => {
      projectTracks = [];
      const parentId = 'archived-parent';
      parentOutsideList = { ...root, id: parentId };
      children = [{ ...root, id: 'existing-child', title: 'Existing child', parentId }];
      renderBoard(`?p=${parentId}`);
      await screen.findByText('Existing child');
      fireEvent.click(screen.getByRole('button', { name: 'Add epic to Todo' }));
      fireEvent.change(screen.getByLabelText('Title *'), { target: { value: 'New child' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create' }));
      await waitFor(() => expect(createCalls[0]).toHaveProperty('parentId', parentId));
    });

    describe('a selected sub-epic of a collapsed row', () => {
      const child = { ...root, id: 'child', title: 'Child', parentId: root.id };
      const next = { ...root, id: 'next-root', title: 'Next epic' };
      const childBox = () => screen.queryByRole('checkbox', { name: 'Select Child' });
      const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

      async function selectAndCollapse() {
        children = [child];
        projectRows = [root, next];
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        render(
          <Wrapper initialEntries={['/board?tr=main&v=list']} client={client}>
            <ToastHost>
              <BoardPage />
            </ToastHost>
          </Wrapper>,
        );
        fireEvent.click(await screen.findByRole('button', { name: 'Expand sub-epics' }));
        fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Child' }));
        press('Collapse sub-epics');
        expect(childBox()).toBeNull();
        await waitFor(() => expect(client.isFetching()).toBe(0));
        return () => act(() => refreshBoardCache(client, { projectId }));
      }

      it.each(['retained selection', 'open bulk delete dialog'])(
        'drops a %s when the sub-epic moves to another parent',
        async (held) => {
          const refresh = await selectAndCollapse();
          if (held === 'open bulk delete dialog') {
            press('Delete');
            expect(screen.getByRole('heading', { name: 'Delete 1 Epic' })).toBeInTheDocument();
          }
          children = [{ ...child, parentId: next.id, version: 2 }];
          await refresh();
          await waitFor(() => expect(screen.queryByText('1 selected')).toBeNull());
          expect(screen.queryByRole('heading', { name: 'Delete 1 Epic' })).toBeNull();
          expect(screen.queryByRole('button', { name: 'Delete All' })).toBeNull();
          expect(deletedPaths).toEqual([]);
        },
      );

      it('names the shown parent when the sub-epics cannot be read, and keeps a refused row', async () => {
        const refresh = await selectAndCollapse();
        failChildren = true;
        failWrites = true;
        await refresh();
        expect(screen.getByText('1 selected')).toBeInTheDocument();
        press('Delete');
        press('Delete All');
        expect(await screen.findByText('Conflict')).toBeInTheDocument();
        expect(deletedPaths).toEqual(['/api/epics/child']);
        expect(expectedParents).toEqual([root.id]);
        press('Expand sub-epics');
        expect(childBox()).toBeInTheDocument();
      });

      it('keeps and deletes an unchanged selection after a refresh', async () => {
        const refresh = await selectAndCollapse();
        const reads = childReads.length;
        await refresh();
        expect(childReads.length).toBeGreaterThan(reads);
        expect(screen.getByText('1 selected')).toBeInTheDocument();
        press('Delete');
        press('Delete All');
        await waitFor(() => expect(deletedPaths).toEqual(['/api/epics/child']));
        expect(expectedParents).toEqual([root.id]);
      });

      it('reads no sub-epics while only top-level epics are selected', async () => {
        projectRows = [root, next];
        renderBoard('?tr=main&v=list');
        fireEvent.click(await screen.findByRole('checkbox', { name: `Select ${root.title}` }));
        fireEvent.click(screen.getByRole('checkbox', { name: `Select ${next.title}` }));
        press('Delete');
        press('Delete All');
        await waitFor(() => expect(deletedPaths).toHaveLength(2));
        expect(expectedParents).toEqual([null, null]);
        expect(childReads).toEqual([]);
      });
    });

    const archivedParent = { ...root, id: 'outside-list', title: 'Archived parent' };

    describe('sub-epic counts of the List', () => {
      const child = { ...root, id: 'child', title: 'Child', parentId: root.id };
      const arrow = () => screen.queryByRole('button', { name: 'Expand sub-epics' });
      const open = async () => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        renderBoard('?tr=main&v=list', client);
        await screen.findByRole('checkbox', { name: `Select ${root.title}` });
        await waitFor(() => expect(client.isFetching()).toBe(0));
        return () => act(() => refreshBoardCache(client, { projectId }));
      };

      const closed = async () => {
        await waitFor(() =>
          expect(screen.queryByRole('button', { name: /sub-epics$/ })).toBeNull(),
        );
        expect(screen.queryByRole('checkbox', { name: 'Select Child' })).toBeNull();
        expect(screen.queryByText('No sub-epics')).toBeNull();
      };

      it.each([
        ['no sub-epic', [], 0],
        ['only an archived sub-epic', [child], 1],
      ])('opens a row with an unread count, and closes it when it has %s', async (_, rows, old) => {
        children = rows;
        failCounts = true;
        const refresh = await open();
        expect(arrow()).toHaveAttribute('title', 'The number of sub-epics could not be loaded');
        await refresh();
        fireEvent.click(arrow()!);
        if (rows.length) await screen.findByRole('checkbox', { name: 'Select Child' });
        else await screen.findByText('No sub-epics');
        failCounts = false;
        archivedCount = old;
        await refresh();
        await closed();
      });

      it.each([false, true])(
        'follows a status that is renamed to archived elsewhere, with no status read (open=%s)',
        async (expanded) => {
          children = [child];
          const refresh = await open();
          expect(arrow()).not.toHaveAttribute('title');
          if (expanded) {
            fireEvent.click(arrow()!);
            await screen.findByRole('checkbox', { name: 'Select Child' });
          }
          archivedCount = 1;
          await refresh();
          await closed();
        },
      );
    });

    describe('parent recovery', () => {
      const child = { ...root, id: 'child', title: 'Child', parentId: root.id };
      const other = { ...root, id: 'other', title: 'Other' };
      const drilldown = '?tr=main&v=list&p=main-root&pg=4&keep=ok';

      async function startRecovery(options: { bulk?: boolean; otherSelected?: boolean } = {}) {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const read = global.fetch;
        children = [child];
        let rows = [root, child, other, trackRoot];
        let failRoster = false;
        let holdChildren: Promise<void> | undefined;
        let childFailure = false;
        const requests: string[] = [];
        global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          if (String(input).startsWith('/api/epics?projectId=')) {
            requests.push('roster');
            if (failRoster) return { ok: false, status: 503 } as Response;
            return {
              ok: true,
              json: async () => ({ items: rows, total: rows.length }),
            } as Response;
          }
          if (String(input).startsWith('/api/epics?parentId=')) {
            requests.push('children');
            if (childFailure) return { ok: false, status: 404 } as Response;
            await holdChildren;
          }
          if (String(input) === '/api/epics/' + root.id) requests.push('detail');
          return read(input, init);
        });
        const rerender = renderBoard(options.otherSelected ? '?tr=main&v=list' : drilldown, client);
        if (options.otherSelected) {
          fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Other' }));
          act(() => navigate('/board' + drilldown));
        }
        fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Child' }));
        if (options.bulk) {
          fireEvent.click(screen.getByRole('button', { name: 'Bulk Edit' }));
          await screen.findByTestId('bulk-row-child');
        }
        mockVerification = 'checking';
        rerender();
        rows = [other, trackRoot];
        return {
          client,
          resume: (pending?: Promise<void>) => {
            holdChildren = pending;
            mockVerification = undefined;
            rerender();
          },
          fail: (fail: boolean) => {
            failRoster = fail;
          },
          childReads: () => requests.filter((request) => request === 'children').length,
          requests,
          failChildren: (fail: boolean) => {
            childFailure = fail;
          },
          listParent: (listed: boolean) => {
            rows = listed ? [root, child, other, trackRoot] : [other, trackRoot];
          },
        };
      }

      it.each(['survives', 'temporary error', 'navigation'])(
        'renews an archived parent after a child 404 (%s)',
        async (outcome) => {
          const { client, resume, requests, failChildren } = await startRecovery();
          parentOutsideList = { ...root, title: 'Archived' };
          failChildren(true);
          resume();
          const retry = () => screen.findByRole('button', { name: 'Retry' });
          await retry();
          const box = () => screen.getByRole('checkbox', { name: 'Select Child' });
          expect(box()).toBeChecked();
          requests.length = 0;
          let release!: () => void;
          parentDelay = new Promise<void>((resolve) => {
            release = resolve;
          });
          failChildren(false);
          // The notice can be drawn again before it settles, so click the button that is shown now.
          fireEvent.click(await retry());
          await waitFor(() => expect(requests).toEqual(['detail']));
          const key = boardCacheKeys.parentLookup(projectId, root.id);
          await act(async () => {
            client.setQueryData(key, null);
          });
          expect(screen.getByText('Refreshing Board epics…')).toBeInTheDocument();
          expect(box()).toBeChecked();
          if (outcome === 'navigation') {
            act(() => navigate('/board?tr=track-1&v=list'));
            fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Track epic' }));
            parentOutsideList = null;
          } else if (outcome === 'temporary error') {
            parentOutsideList = new Error('Temporarily unavailable');
          }
          await act(async () => release());
          if (outcome === 'navigation') {
            await waitFor(() => expect(client.isFetching()).toBe(0));
            expect(screen.getByRole('checkbox', { name: 'Select Track epic' })).toBeChecked();
            expect(screen.queryByTestId('parent-banner')).toBeNull();
            expect(requests).toEqual(['detail']);
          } else {
            if (outcome === 'temporary error') {
              const again = await retry();
              expect(box()).toBeChecked();
              expect(requests).toEqual(['detail']);
              parentOutsideList = { ...root, title: 'Archived' };
              requests.length = 0;
              fireEvent.click(again);
            }
            await waitFor(() =>
              expect(screen.getByTestId('parent-banner')).toHaveTextContent('Archived'),
            );
            expect(requests).toEqual(['detail', 'children']);
            expect(box()).toBeChecked();
            expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
          }
          expect(deletedPaths).toEqual([]);
        },
      );

      it('keeps a conflicting listed parent guarded until a retry confirms both absences', async () => {
        const { resume, requests, failChildren, listParent } = await startRecovery();
        listParent(true);
        failChildren(true);
        resume();
        const first = await screen.findByRole('button', { name: 'Retry' });
        requests.length = 0;
        fireEvent.click(first);
        await waitFor(() => expect(requests).toEqual(['roster', 'detail']));
        const again = await screen.findByRole('button', { name: 'Retry' });
        expect(screen.getByRole('checkbox', { name: 'Select Child' })).toBeChecked();
        expect(screen.queryByRole('combobox', { name: 'Track' })).toBeNull();
        listParent(false);
        requests.length = 0;
        fireEvent.click(again);
        await waitFor(() => expect(screen.queryByText('1 selected')).toBeNull());
        expect(requests).toEqual(['roster', 'detail']);
        expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
        expect(deletedPaths).toEqual([]);
      });

      it.each(['current', 'removed'])(
        'drops a deleted parent while preserving the %s track policy',
        async (track) => {
          const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
          parentOutsideList = { ...archivedParent, trackId };
          const rerender = renderBoard(`?tr=${trackId}&p=${archivedParent.id}&pg=4`, client);
          await waitFor(() =>
            expect(screen.getByTestId('parent-banner')).toHaveTextContent(archivedParent.title),
          );
          fireEvent.click(await screen.findByRole('button', { name: /^Todo column/ }));
          if (track === 'current') await startDraft();
          mockVerification = 'checking';
          rerender();
          parentOutsideList = null;
          if (track === 'removed') projectTracks = [];
          const read = global.fetch;
          global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) =>
            String(input).startsWith('/api/epics?parentId=')
              ? Promise.resolve({ ok: false, status: 404 } as Response)
              : read(input, init),
          );
          mockVerification = undefined;
          rerender();
          if (track === 'removed') {
            await waitFor(() => expect(screen.queryByTestId('parent-banner')).toBeNull());
            expect(screen.getByTestId('loc-search').textContent).toBe('');
            expect(screen.queryByRole('combobox', { name: 'Track' })).toBeNull();
            expect(await screen.findByText(root.title)).toBeInTheDocument();
            return;
          }
          const create = screen.getByRole('button', { name: 'Create' });
          await waitFor(() => expect(create).toBeEnabled());
          expect(createCalls).toEqual([]);
          fireEvent.click(create);
          await waitFor(() =>
            expect(createCalls[0]).toMatchObject({ title: 'Draft title', parentId: null, trackId }),
          );
        },
      );

      it('retires an open child editor and ignores a late page once the parent is missing', async () => {
        const { resume, childReads } = await startRecovery({ bulk: true });
        let release!: () => void;
        resume(
          new Promise<void>((resolve) => {
            release = resolve;
          }),
        );
        await waitFor(() => expect(childReads()).toBe(2));
        await waitFor(() => expect(screen.queryByTestId('bulk-row-child')).toBeNull());
        await act(async () => release());
        expect(screen.queryByRole('checkbox', { name: 'Select Child' })).toBeNull();
        expect(screen.queryByText('1 selected')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }));
        expect(await screen.findByText('Other')).toBeInTheDocument();
        expect(screen.getByTestId('loc-search').textContent).toBe('?v=list&tr=main&keep=ok');
        expect(bulkCalls).toEqual([]);
      });

      it('retains the unrelated selection and clears only the obsolete group', async () => {
        const { resume } = await startRecovery({ otherSelected: true });
        resume();
        await waitFor(() => expect(screen.queryByText('2 selected')).toBeNull());
        fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }));
        expect(await screen.findByRole('checkbox', { name: 'Select Other' })).toBeChecked();
        expect(screen.getByText('1 selected')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Bulk Edit' }));
        expect(await screen.findByTestId('bulk-row-other')).toBeInTheDocument();
        expect(screen.queryByTestId('bulk-row-child')).toBeNull();
      });

      it.each(['same', 'switched'])(
        'ignores a cached null until the live request settles for the %s track',
        async (owner) => {
          const { client, resume, fail } = await startRecovery();
          const key = boardCacheKeys.parentLookup(projectId, root.id);
          client.setQueryData(key, null);
          let release!: () => void;
          parentDelay = new Promise<void>((resolve) => {
            release = resolve;
          });
          parentOutsideList = { ...root, title: 'Archived' };
          fail(true);
          resume();
          const retry = await screen.findByRole('button', { name: 'Retry' });
          expect(screen.queryByRole('combobox', { name: 'Track' })).toBeNull();
          expect(screen.getByText('1 selected')).toBeInTheDocument();
          fail(false);
          fireEvent.click(retry);
          await waitFor(() => expect(client.getQueryState(key)?.fetchStatus).toBe('fetching'));
          expect(screen.queryByRole('combobox', { name: 'Track' })).toBeNull();
          expect(screen.getByText('1 selected')).toBeInTheDocument();
          if (owner === 'switched') {
            act(() => navigate('/board?tr=track-1&v=list'));
            fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Track epic' }));
            parentOutsideList = null;
          }
          await act(async () => release());
          await waitFor(() => expect(client.isFetching()).toBe(0));
          if (owner === 'switched') {
            expect(screen.getByRole('checkbox', { name: 'Select Track epic' })).toBeChecked();
            expect(screen.queryByTestId('parent-banner')).toBeNull();
            expect(screen.getByTestId('loc-search').textContent).toBe('?v=list&tr=track-1');
          } else {
            await waitFor(() =>
              expect(screen.getByTestId('parent-banner')).toHaveTextContent('Archived'),
            );
            expect(screen.getByRole('checkbox', { name: 'Select Child' })).toBeChecked();
          }
        },
      );
    });

    async function submitNewEpic() {
      fireEvent.click(await screen.findByRole('button', { name: /^Todo column/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Add epic to Todo' }));
      fireEvent.change(screen.getByLabelText('Title *'), { target: { value: 'New child' } });
      const create = screen.getByRole('button', { name: 'Create' });
      await waitFor(() => expect(create).toBeEnabled());
      fireEvent.click(create);
      await waitFor(() => expect(createCalls).toHaveLength(1));
    }

    it.each([
      { filter: 'tr=track-1&', expectedTrack: trackId },
      { filter: 'tr=main&', expectedTrack: undefined },
      { filter: '', expectedTrack: undefined },
    ])(
      'keeps an unlisted parent in the banner and POST for filter "$filter"',
      async ({ filter, expectedTrack }) => {
        parentOutsideList = { ...archivedParent, trackId: expectedTrack };
        renderBoard(`?${filter}p=${archivedParent.id}`);
        await waitFor(() =>
          expect(screen.getByTestId('parent-banner')).toHaveTextContent(archivedParent.title),
        );
        await submitNewEpic();
        expect(createCalls[0]).toHaveProperty('parentId', archivedParent.id);
        if (expectedTrack) expect(createCalls[0]).toHaveProperty('trackId', expectedTrack);
        else expect(createCalls[0]).not.toHaveProperty('trackId');
      },
    );

    it.each([
      ['another track', { ...archivedParent, trackId: 'track-2' }],
      ['another project', { ...archivedParent, trackId, projectId: 'project-2' }],
      ['a child', { ...archivedParent, trackId, parentId: trackRoot.id }],
      ['a deleted parent', null],
      ['a failed lookup', new Error('Parent unavailable')],
    ] as const)('creates a root on the live track when the URL points to %s', async (_, parent) => {
      parentOutsideList = parent;
      renderBoard(`?tr=${trackId}&p=${archivedParent.id}`);
      await submitNewEpic();
      expect(screen.getByTestId('loc-search')).toHaveTextContent(`tr=${trackId}`);
      expect(screen.getByTestId('parent-banner')).not.toHaveTextContent(archivedParent.title);
      expect(createCalls[0]).toMatchObject({ parentId: null, trackId });
    });

    it('creates in Main without a parent for a track drilldown in All tracks', async () => {
      parentOutsideList = { ...archivedParent, trackId };
      renderBoard(`?p=${archivedParent.id}`);
      await submitNewEpic();
      expect(createCalls[0]).toHaveProperty('parentId', null);
      expect(createCalls[0]).not.toHaveProperty('trackId');
    });

    it('does not trust a missing URL parent on a Main-only board', async () => {
      projectTracks = [];
      renderBoard('?p=deleted-parent');
      await submitNewEpic();
      expect(createCalls[0]).toHaveProperty('parentId', null);
    });

    it.each([true, false])(
      'waits for the URL parent while editing with tracks=%s',
      async (hasTracks) => {
        if (!hasTracks) projectTracks = [];
        parentOutsideList = { ...archivedParent, trackId: hasTracks ? trackId : null };
        const { promise: held, release } = hold();
        parentDelay = held;
        renderBoard(`?p=${archivedParent.id}${hasTracks ? '&tr=track-1' : ''}`);
        fireEvent.click(await screen.findByRole('button', { name: /^Todo column/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Add epic to Todo' }));
        fireEvent.change(screen.getByLabelText('Title *'), {
          target: { value: 'Typed while waiting' },
        });
        const create = screen.getByRole('button', { name: 'Create' });
        expect(create).toBeDisabled();
        release();
        await waitFor(() => expect(create).toBeEnabled());
        expect(screen.getByRole('combobox', { name: 'Parent' })).toHaveTextContent(
          archivedParent.title,
        );
        fireEvent.click(create);
        await waitFor(() =>
          expect(createCalls[0]).toMatchObject({
            title: 'Typed while waiting',
            parentId: archivedParent.id,
          }),
        );
      },
    );

    // The POST body proves which stack the create form targets, including the default Main scope.
    it.each([
      ['', undefined],
      ['?tr=main', undefined],
      ['?tr=track-1', trackId],
    ])('creates an epic in the scope selected by %s', async (search, expectedTrack) => {
      renderBoard(search);
      await screen.findByRole('combobox', { name: 'Track' });
      fireEvent.click(screen.getByRole('button', { name: 'Add epic to Todo' }));
      fireEvent.change(screen.getByLabelText('Title *'), { target: { value: 'New epic' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create' }));
      await waitFor(() => expect(createCalls).toHaveLength(1));
      if (expectedTrack) {
        expect(createCalls[0]).toHaveProperty('trackId', expectedTrack);
      } else {
        expect(createCalls[0]).not.toHaveProperty('trackId');
      }
    });

    it('offers only roots of the creation track in the parent picker', async () => {
      children = [{ ...trackRoot, id: 'child', title: 'Child epic', parentId: trackRoot.id }];
      renderBoard('?tr=track-1&p=track-root');
      await screen.findByRole('combobox', { name: 'Track' });
      fireEvent.click(await screen.findByRole('button', { name: 'Add epic to Todo' }));
      fireEvent.click(screen.getByRole('combobox', { name: 'Parent' }));
      expect(await screen.findByRole('option', { name: trackRoot.title })).toBeInTheDocument();
      expect(screen.queryByRole('option', { name: root.title })).toBeNull();
    });

    it('offers only the row track’s agents for inline assignments', async () => {
      renderBoard('?v=list');
      const row = await screen.findByRole('row', { name: /Track epic/ });
      await waitFor(() => expect(row).toHaveTextContent(trackAgent.name));
      fireEvent.click(within(row).getByRole('combobox', { name: 'Assignee' }));
      expect(await screen.findByRole('option', { name: trackAgent.name })).toBeInTheDocument();
      expect(screen.queryByRole('option', { name: mainAgent.name })).toBeNull();
    });

    async function openParentEditor() {
      fireEvent.click(
        await screen.findByRole('button', { name: 'Bulk edit parent and sub-epics' }),
      );
      return screen.findByRole('combobox', { name: 'Track' });
    }

    // Only the rendered Board exercises the independent URL filter, live query data and dialog.
    it('moves a parent and child with explicit destination choices while keeping the source filter', async () => {
      children = [
        { ...trackRoot, id: 'child', title: 'Child', parentId: trackRoot.id, version: 5 },
      ];
      extraStatus = true;
      renderBoard('?tr=track-1');
      const picker = await openParentEditor();
      expect(picker).toHaveTextContent('Feature Work');
      fireEvent.click(picker);
      expect(screen.queryByRole('option', { name: 'All tracks' })).toBeNull();
      fireEvent.click(await screen.findByRole('option', { name: 'Main' }));
      expect(screen.getByRole('status')).toHaveTextContent('Moving 2 epics to Main');
      const assignees = screen.getAllByRole('combobox', { name: 'Assignee' });
      for (const assignee of assignees) expect(assignee).toHaveTextContent('Unassigned');
      fireEvent.click(assignees[1]);
      expect(screen.queryByRole('option', { name: trackAgent.name })).toBeNull();
      fireEvent.click(await screen.findByRole('option', { name: mainAgent.name }));
      fireEvent.click(screen.getAllByRole('combobox', { name: 'Status' })[0]);
      fireEvent.click(await screen.findByRole('option', { name: 'Done' }));
      expect(bulkCalls).toEqual([]);
      fireEvent.click(screen.getByRole('button', { name: 'Move to Main' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(bulkCalls).toEqual([
        {
          parentId: trackRoot.id,
          targetTrackId: null,
          updates: [
            { id: trackRoot.id, version: 1, agentId: null, statusId: 's2' },
            { id: 'child', version: 5, agentId: mainAgent.id },
          ],
        },
      ]);
      expect(screen.getByTestId('loc-search')).toHaveTextContent('tr=track-1');
    });

    it('offers active project tracks for a childless Main parent and cancels without writing', async () => {
      projectTracks = [
        ...tracks,
        { ...tracks[0], id: 'inactive', name: 'Inactive', status: 'creating' },
        { ...tracks[0], id: 'other', projectId: 'other', name: 'Other project' },
      ];
      renderBoard('?tr=main');
      const picker = await openParentEditor();
      expect(picker).toHaveTextContent('Main');
      fireEvent.click(picker);
      expect(screen.getAllByRole('option')).toHaveLength(2);
      fireEvent.click(await screen.findByRole('option', { name: 'Feature Work' }));
      expect(screen.getByRole('button', { name: 'Move to Feature Work' })).toBeEnabled();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(bulkCalls).toEqual([]);
      expect(await openParentEditor()).toHaveTextContent('Main');
    });

    it('keeps unavailable choices visible until corrected and refreshes after a conflict', async () => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      renderBoard('?tr=main', client);
      const picker = await openParentEditor();
      fireEvent.click(picker);
      fireEvent.click(await screen.findByRole('option', { name: 'Feature Work' }));
      const assignee = screen.getByRole('combobox', { name: 'Assignee' });
      fireEvent.click(assignee);
      fireEvent.click(await screen.findByRole('option', { name: trackAgent.name }));
      const move = screen.getByRole('button', { name: 'Move to Feature Work' });
      projectAgents = [mainAgent];
      act(() =>
        handlers.message.forEach((handler) =>
          handler({
            topic: `project/${projectId}/state`,
            type: 'agent.deleted',
            payload: { agentId: trackAgent.id, agentName: trackAgent.name },
          }),
        ),
      );
      await waitFor(() => expect(assignee).toHaveTextContent('Track Engineer (unavailable)'));
      expect(move).toBeDisabled();
      fireEvent.click(assignee);
      fireEvent.click(await screen.findByRole('option', { name: 'Unassigned' }));
      expect(move).toBeEnabled();
      act(() => {
        client.setQueryData(tracksQueryKeys.list(projectId), [
          { ...tracks[0], status: 'removing' },
        ]);
      });
      await waitFor(() => expect(picker).toHaveTextContent('Feature Work (unavailable)'));
      expect(move).toBeDisabled();
      expect(bulkCalls).toEqual([]);
      act(() => {
        client.setQueryData(tracksQueryKeys.list(projectId), tracks);
      });
      await waitFor(() => expect(move).toBeEnabled());
      failWrites = true;
      fireEvent.click(move);
      expect(await screen.findByRole('alert')).toHaveTextContent('Conflict');
      fireEvent.click(screen.getByRole('button', { name: 'Refresh Board' }));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(bulkCalls).toEqual([
        {
          parentId: root.id,
          targetTrackId: trackId,
          updates: [{ id: root.id, version: 1, agentId: null }],
        },
      ]);
    });

    it.each([false, true])('scopes bulk assignment with mixed tracks set to %s', async (mixed) => {
      extraStatus = true;
      children = [
        {
          ...trackRoot,
          id: 'child',
          title: 'Child epic',
          parentId: trackRoot.id,
          version: 8,
          agentId: mixed ? mainAgent.id : trackAgent.id,
          trackId: mixed ? null : trackId,
        },
      ];
      renderBoard();
      const card = await screen.findByRole('group', { name: /^Epic: Track epic\./ });
      fireEvent.click(within(card).getByRole('button', { name: 'Bulk edit parent and sub-epics' }));
      const childRow = await screen.findByTestId('bulk-row-child');
      const assignee = within(childRow).getByRole('combobox', { name: 'Assignee' });
      if (mixed) {
        expect(assignee).toBeDisabled();
        expect(assignee).toHaveAccessibleDescription(
          'Assignees can only be changed when all selected epics belong to the same track.',
        );
        expect(screen.queryByRole('combobox', { name: 'Track' })).toBeNull();
        const parentRow = screen.getByTestId('bulk-row-track-root');
        expect(within(parentRow).getByRole('combobox', { name: 'Assignee' })).toBeDisabled();
        fireEvent.click(within(childRow).getByRole('combobox', { name: 'Status' }));
        fireEvent.click(await screen.findByRole('option', { name: 'Done' }));
        fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(bulkCalls).toEqual([
          {
            parentId: trackRoot.id,
            updates: [{ id: 'child', version: 8, statusId: 's2' }],
          },
        ]);
      } else {
        fireEvent.click(assignee);
        expect(await screen.findByRole('option', { name: trackAgent.name })).toBeInTheDocument();
        expect(screen.queryByRole('option', { name: mainAgent.name })).toBeNull();
      }
    });
  });
});

describe('BoardPage.saved-filters', () => {
  function Wrapper({ children }: { children: React.ReactNode }) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return (
      <MemoryRouter initialEntries={['/board']}>
        <QueryClientProvider client={queryClient}>
          <RuntimeProvider>{children}</RuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>
    );
  }

  describe('BoardPage — saved-filter wiring', () => {
    const originalFetch = global.fetch;

    beforeEach(() => {
      window.localStorage.clear();
      window.localStorage.setItem(
        'devchain:board:savedFilters:project-1',
        JSON.stringify([{ id: 'todo', name: 'Todo only', qs: 'st=s1' }]),
      );
      global.fetch = jest.fn(async (input: RequestInfo | URL) => {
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
              items: [
                {
                  id: 'todo-epic',
                  projectId: 'project-1',
                  title: 'Todo Epic',
                  description: null,
                  statusId: 's1',
                  version: 1,
                  parentId: null,
                  agentId: null,
                  tags: [],
                },
                {
                  id: 'done-epic',
                  projectId: 'project-1',
                  title: 'Done Epic',
                  description: null,
                  statusId: 's2',
                  version: 1,
                  parentId: null,
                  agentId: null,
                  tags: [],
                },
              ],
            }),
          } as Response;
        }
        if (url.startsWith('/api/epics?parentId=')) {
          return { ok: true, json: async () => ({ items: [] }) } as Response;
        }
        if (url.endsWith('/sub-epics/counts/batch')) {
          return { ok: true, json: async () => ({ items: [] }) } as Response;
        }
        return { ok: true, json: async () => ({}) } as Response;
      }) as typeof fetch;
    });

    afterEach(() => {
      global.fetch = originalFetch;
    });

    it('applies a selected saved filter to Board rendering', async () => {
      render(
        <Wrapper>
          <BoardPage />
        </Wrapper>,
      );

      expect(await screen.findByText('Todo Epic')).toBeInTheDocument();
      expect(screen.getByText('Done Epic')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /saved filters/i }));
      fireEvent.click(await screen.findByText('Todo only'));

      await waitFor(() => expect(screen.queryByText('Done Epic')).not.toBeInTheDocument());
      expect(screen.getByText('Todo Epic')).toBeInTheDocument();
    });
  });
});

describe('BoardPage.realtime', () => {
  function createWrapper() {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const Wrapper = ({ children }: { children: React.ReactNode }) => (
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <RuntimeProvider>{children}</RuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>
    );
    return { Wrapper, queryClient };
  }

  describe('BoardPage realtime subscription', () => {
    const originalFetch = global.fetch;

    beforeEach(() => {
      Object.keys(handlers).forEach((event) => delete handlers[event]);
      on.mockClear();
      off.mockClear();
      disconnect.mockClear();
      mockSocket.emit.mockClear();

      // Basic fetch stubs for statuses/epics/agents
      global.fetch = jest.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith('/api/statuses')) {
          return { ok: true, json: async () => ({ items: [] }) } as Response;
        }
        if (url.startsWith('/api/epics?projectId=')) {
          return { ok: true, json: async () => ({ items: [] }) } as Response;
        }
        if (url.startsWith('/api/agents')) {
          return { ok: true, json: async () => ({ items: [] }) } as Response;
        }
        return { ok: true, json: async () => ({}) } as Response;
      }) as unknown as typeof fetch;
    });

    afterEach(() => {
      if (originalFetch) {
        global.fetch = originalFetch;
      }
    });

    it('reads the authoritative list after a project-scoped epic event', async () => {
      const { Wrapper, queryClient } = createWrapper();
      render(<BoardPage />, { wrapper: Wrapper });
      const key = boardCacheKeys.list('project-1', 'active');
      await waitFor(() => expect(queryClient.getQueryState(key)?.dataUpdateCount).toBe(1));
      act(() =>
        handlers['message']?.forEach((fn) =>
          fn({
            topic: 'project/project-1/epics',
            type: 'updated',
            payload: {},
            ts: new Date().toISOString(),
          }),
        ),
      );
      await waitFor(() => expect(queryClient.getQueryState(key)?.dataUpdateCount).toBe(2));
    });

    it('invalidates cached sub-epic counts when the socket reconnects', async () => {
      const { Wrapper, queryClient } = createWrapper();
      const countKey = boardCacheKeys.counts('project-1', 'home', 'active', ['root-1']);
      queryClient.setQueryData(countKey, { status: 1 });

      render(<BoardPage />, { wrapper: Wrapper });
      handlers['connect']?.forEach((fn) => fn());

      await waitFor(() => {
        expect(queryClient.getQueryState(countKey)?.isInvalidated).toBe(true);
      });
    });

    it('cleans up message listener and releases socket on unmount', async () => {
      const { Wrapper } = createWrapper();
      const { unmount } = render(<BoardPage />, { wrapper: Wrapper });

      // Ensure an on(message) registration happened
      expect(on).toHaveBeenCalledWith('message', expect.any(Function));

      unmount();

      // Verify off(message) was called during cleanup
      expect(off).toHaveBeenCalledWith('message', expect.any(Function));
      // With leak fix, final consumer cleanup should release/disconnect the socket.
      expect(disconnect).toHaveBeenCalled();
    });
  });
});

describe('BoardPage.bulk-edit', () => {
  // Radix Select checks pointer capture APIs that JSDOM does not implement
  if (!HTMLElement.prototype.hasPointerCapture) {
    HTMLElement.prototype.hasPointerCapture = () => false;
  }
  if (!HTMLElement.prototype.releasePointerCapture) {
    HTMLElement.prototype.releasePointerCapture = () => {};
  }

  function Wrapper({ children }: { children: React.ReactNode }) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return (
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <RuntimeProvider>{children}</RuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>
    );
  }

  describe('BoardPage bulk edit for parent epics', () => {
    const originalFetch = global.fetch;
    let putCalls: Array<{ url: string; body: unknown }>;

    beforeEach(() => {
      const parentEpic = {
        id: 'parent-1',
        projectId: 'project-1',
        title: 'Parent Epic',
        description: 'Parent description',
        statusId: 's1',
        version: 1,
        parentId: null,
        agentId: null,
        tags: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const subEpic = {
        id: 'child-1',
        projectId: 'project-1',
        title: 'Child Epic',
        description: 'Child description',
        statusId: 's1',
        version: 1,
        parentId: 'parent-1',
        agentId: 'agent-1',
        tags: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const agents = [
        { id: 'agent-1', projectId: 'project-1', profileId: 'p1', name: 'Alpha' },
        { id: 'agent-2', projectId: 'project-1', profileId: 'p1', name: 'Bravo' },
      ];
      const statuses = [
        { id: 's1', projectId: 'project-1', label: 'Todo', color: '#ccc', position: 0 },
        { id: 's2', projectId: 'project-1', label: 'In Progress', color: '#888', position: 1 },
      ];
      putCalls = [];

      global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('/api/statuses')) {
          return { ok: true, json: async () => ({ items: statuses }) } as Response;
        }
        if (url.startsWith('/api/agents')) {
          return { ok: true, json: async () => ({ items: agents }) } as Response;
        }
        if (url.startsWith('/api/epics?projectId=')) {
          return { ok: true, json: async () => ({ items: [parentEpic] }) } as Response;
        }
        if (url.startsWith('/api/epics?parentId=')) {
          return { ok: true, json: async () => ({ items: [subEpic], total: 1 }) } as Response;
        }
        if (url.endsWith('/sub-epics/counts/batch')) {
          return {
            ok: true,
            json: async () => ({
              items: [{ parentId: parentEpic.id, counts: { s1: 1 }, archivedCount: 0 }],
            }),
          } as Response;
        }
        if (url === '/api/epics/bulk-update' && init?.method === 'POST') {
          const parsedBody = init.body ? JSON.parse(init.body as string) : {};
          putCalls.push({ url, body: parsedBody });
          return {
            ok: true,
            json: async () =>
              parsedBody.updates.map(
                ({
                  id,
                  statusId,
                  agentId,
                }: {
                  id: string;
                  statusId?: string;
                  agentId?: string | null;
                }) => ({
                  ...subEpic,
                  id,
                  statusId: statusId ?? subEpic.statusId,
                  agentId: agentId ?? subEpic.agentId,
                }),
              ),
          } as Response;
        }
        return { ok: true, json: async () => ({}) } as Response;
      }) as unknown as typeof fetch;
    });

    afterEach(() => {
      if (originalFetch) {
        global.fetch = originalFetch;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (global as unknown as { fetch?: any }).fetch?.mockClear?.();
    });

    it('shows parent-only bulk icon and updates sub-epic via modal', async () => {
      render(<BoardPage />, { wrapper: Wrapper });

      // Card renders with parent epic
      await waitFor(() => expect(screen.getByText('Parent Epic')).toBeInTheDocument());

      const bulkButton = screen.getByLabelText(/Bulk edit parent and sub-epics/i);
      expect(bulkButton).toBeInTheDocument();

      fireEvent.click(bulkButton);

      await waitFor(() =>
        expect(screen.getByText(/Bulk edit parent & sub-epics/i)).toBeInTheDocument(),
      );
      await waitFor(() => expect(screen.getByTestId('bulk-row-parent-1')).toBeInTheDocument());
      expect(screen.getByTestId('bulk-row-child-1')).toBeInTheDocument();

      // Change Child Epic status to s2
      const childRow = within(screen.getByTestId('bulk-row-child-1'));
      const statusTrigger = childRow.getByRole('combobox', { name: /status/i });
      fireEvent.click(statusTrigger);
      const statusOptions = screen.getAllByText('In Progress');
      fireEvent.click(statusOptions[statusOptions.length - 1]);

      const saveButton = screen.getByRole('button', { name: /save changes/i });
      await waitFor(() => expect(saveButton).not.toBeDisabled());
      fireEvent.click(saveButton);

      await waitFor(() => expect(screen.queryByText(/Bulk edit parent & sub-epics/i)).toBeNull());

      expect(putCalls.length).toBe(1);
      expect(putCalls[0].url).toBe('/api/epics/bulk-update');
      expect(putCalls[0].body).toMatchObject({
        updates: [
          {
            id: 'child-1',
            statusId: 's2',
            version: 1,
          },
        ],
      });
    });
  });
});

describe('BoardPage.external-nav', () => {
  function zeroConnectionItems() {
    return {
      items: [
        { provider: 'clickup', connected: false, generation: null, updatedAt: null },
        { provider: 'jira', connected: false, generation: null, updatedAt: null },
      ],
    };
  }

  function renderBoardRoute({
    integrationAdmission,
  }: {
    integrationAdmission: { allowed: boolean; reason: string | null };
  }) {
    mockSelectedProject = null;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('/api/runtime')) {
        return {
          ok: true,
          json: async () => ({
            mode: 'normal',
            version: 'test',
            dockerAvailable: false,
            integrationAdmission,
          }),
        } as Response;
      }
      if (url.startsWith('/api/integrations/connections')) {
        return { ok: true, json: async () => zeroConnectionItems() } as Response;
      }
      return { ok: true, json: async () => ({}) } as Response;
    }) as jest.Mock;

    return render(
      <QueryClientProvider client={queryClient}>
        <RuntimeProvider>
          <MemoryRouter initialEntries={['/board']}>
            <Routes>
              <Route path="/board" element={<BoardPage />} />
              <Route path="/board/:providerName" element={<div data-testid="my-work-route" />} />
            </Routes>
          </MemoryRouter>
        </RuntimeProvider>
      </QueryClientProvider>,
    );
  }

  describe('BoardPage external navigation composition', () => {
    it('renders DevChain, hides disconnected provider tabs, and keeps Add board with the native view', async () => {
      renderBoardRoute({
        integrationAdmission: { allowed: true, reason: null },
      });

      const nav = await screen.findByRole('navigation', { name: 'Board source' });
      expect(nav).toBeInTheDocument();

      expect(await screen.findByRole('button', { name: /add board/i })).toBeInTheDocument();

      expect(within(nav).getByRole('link', { name: 'DevChain' })).toHaveAttribute('href', '/board');
      expect(screen.getByText(/Use the project selector in the header/)).toBeInTheDocument();
      expect(screen.getByText('No Project Selected')).toBeInTheDocument();
    });
  });
});
