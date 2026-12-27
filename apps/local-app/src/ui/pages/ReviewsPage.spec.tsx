import { EventEmitter } from 'node:events';
import { NewCommentForm } from '@/ui/components/review/InlineComment';
import { tracksQueryKeys } from '@/ui/lib/tracks';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useNavigationType,
} from 'react-router-dom';
import { useChatTrack } from '@/ui/hooks/chat/useChatTrack';
import { useBoardRouteState } from '@/ui/hooks/board/useBoardRouteState';
import type { ReactNode } from 'react';

// Mock resizable components (react-resizable-panels uses DOM measurements that don't work in JSDOM)
jest.mock('@/ui/components/ui/resizable', () => ({
  ResizablePanelGroup: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  ResizablePanel: ({ children }: { children: ReactNode }) => <>{children}</>,
  ResizableHandle: () => <div data-testid="resize-handle" />,
  useDefaultLayout: () => ({
    defaultLayout: undefined,
    onLayoutChanged: jest.fn(),
  }),
}));

// Mock components that use ESM-only modules
jest.mock('@/ui/components/review/DiffViewer', () => ({
  DiffViewer: ({
    viewType,
    onViewTypeChange,
    diff,
    filePath,
    fileInfo,
    trackId,
    selectedCommentId,
    onAddComment,
    projectId,
  }: {
    viewType: 'unified' | 'split';
    onViewTypeChange: (viewType: 'unified' | 'split') => void;
    diff: string;
    filePath: string;
    trackId?: string;
    selectedCommentId?: string;
    projectId: string;
    onAddComment: (
      start: number,
      end: number,
      side: 'new',
      text: string,
      type: 'comment',
    ) => Promise<void>;
    fileInfo?: { path: string; status: string; additions: number; deletions: number };
  }) => (
    <div
      data-testid="diff-viewer"
      data-track={trackId}
      data-comment={selectedCommentId}
      data-view-type={viewType}
      data-file-path={filePath}
      data-has-diff={diff.length > 0 ? 'true' : 'false'}
      data-file-status={fileInfo?.status ?? 'unknown'}
      data-file-additions={fileInfo?.additions ?? -1}
    >
      DiffViewer ({viewType})
      <NewCommentForm
        projectId={projectId}
        trackId={trackId}
        lineStart={1}
        lineEnd={1}
        side="new"
        onCancel={jest.fn()}
        onSubmit={(text) => onAddComment(1, 1, 'new', text, 'comment')}
      />
      {diff.length > 0 && <span data-testid="diff-content">Has diff content</span>}
      {diff.length === 0 && fileInfo?.status === 'added' && fileInfo?.additions === 0 && (
        <span data-testid="untracked-empty-state">Untracked file - no diff</span>
      )}
      <button data-testid="toggle-split" onClick={() => onViewTypeChange('split')}>
        Split
      </button>
      <button data-testid="toggle-unified" onClick={() => onViewTypeChange('unified')}>
        Unified
      </button>
    </div>
  ),
}));

jest.mock('@/ui/components/review/FileNavigator', () => ({
  FileNavigator: ({
    files,
    onSelectFile,
  }: {
    files: Array<{ path: string }>;
    onSelectFile: (path: string) => void;
  }) => (
    <div data-testid="file-navigator">
      {files.map((f) => (
        <button key={f.path} onClick={() => onSelectFile(f.path)}>
          {f.path}
        </button>
      ))}
    </div>
  ),
}));

jest.mock('@/ui/components/review/CommentPanel', () => ({
  CommentPanel: ({
    onCloseReview,
    isClosingReview,
    onNavigateToComment,
    trackId,
  }: {
    onCloseReview?: () => void;
    isClosingReview?: boolean;
    trackId?: string;
    onNavigateToComment: (target: { filePath: string; commentId: string }) => void;
  }) => (
    <div data-testid="comment-panel" data-track={trackId}>
      <button onClick={() => onNavigateToComment({ filePath: 'src/index.ts', commentId: 'c1' })}>
        Go to comment
      </button>
      CommentPanel
      {onCloseReview && (
        <button onClick={onCloseReview} disabled={isClosingReview}>
          Close Review
        </button>
      )}
    </div>
  ),
}));

jest.mock('@/ui/components/review/KeyboardShortcutsHelp', () => ({
  KeyboardShortcutsHelp: () => null,
}));

jest.mock('@/ui/components/review/ReviewCommentsSection', () => ({
  ReviewCommentsSection: ({
    comments,
    onReply,
  }: {
    comments: { id: string; content: string }[];
    onReply: (id: string, content: string) => Promise<void>;
  }) => (
    <div data-testid="review-comments-section">
      {comments.map(({ id, content }) => (
        <button key={id} onClick={() => onReply(id, 'A reply')}>
          Reply to {content} ({id})
        </button>
      ))}
    </div>
  ),
}));

const mockSocket = new EventEmitter();
jest.mock('@/ui/lib/socket', () => ({
  getAppSocket: () => mockSocket,
  releaseAppSocket: jest.fn(),
}));

const mockToast = jest.fn();
jest.mock('@/ui/hooks/use-toast', () => ({
  useToast: () => ({ toast: mockToast }),
  toast: (...args: unknown[]) => mockToast(...args),
}));

jest.mock('@/ui/terminal-windows/TerminalWindowsContext', () => ({
  useTerminalWindows: () => ({
    windows: [],
    openWindow: jest.fn(),
    closeWindow: jest.fn(),
    focusWindow: jest.fn(),
    minimizeWindow: jest.fn(),
    restoreWindow: jest.fn(),
  }),
}));

import { ReviewsPage } from './ReviewsPage';
import { reviewQueryKeys, type Review } from '@/ui/lib/reviews';

const useSelectedProjectMock = jest.fn();

jest.mock('@/ui/hooks/useProjectSelection', () => ({
  useSelectedProject: () => useSelectedProjectMock(),
}));

const baseReview: Review = {
  id: 'review-1',
  projectId: 'project-1',
  epicId: null,
  title: 'Pre-commit review',
  description: null,
  status: 'draft',
  mode: 'working_tree',
  baseRef: 'HEAD',
  headRef: 'HEAD',
  baseSha: 'abc123',
  headSha: 'def456',
  createdBy: 'user',
  createdByAgentId: null,
  version: 1,
  commentCount: 0,
  createdAt: '2024-01-01T00:00:00.000Z',
  updatedAt: '2024-01-02T00:00:00.000Z',
};

const projectSelectionValue = {
  projects: [],
  projectsLoading: false,
  projectsError: false,
  refetchProjects: jest.fn(),
  selectedProjectId: 'project-1',
  selectedProject: { id: 'project-1', name: 'Test Project', rootPath: '/test' },
  setSelectedProjectId: jest.fn(),
};

interface WorkingTreeFileChange {
  path: string;
  status: string;
  additions: number;
  deletions: number;
}

const workingTreeResponse: {
  changes: {
    staged: WorkingTreeFileChange[];
    unstaged: WorkingTreeFileChange[];
    untracked: string[];
  };
  diff: string;
} = {
  changes: {
    staged: [{ path: 'src/index.ts', status: 'modified', additions: 10, deletions: 5 }],
    unstaged: [{ path: 'src/app.ts', status: 'modified', additions: 3, deletions: 2 }],
    untracked: [],
  },
  diff: 'diff --git a/src/index.ts...',
};

const commitsResponse = [
  {
    sha: 'abc123',
    message: 'First commit',
    author: 'Test',
    authorEmail: 'test@test.com',
    date: '2024-01-01',
  },
  {
    sha: 'def456',
    message: 'Second commit',
    author: 'Test',
    authorEmail: 'test@test.com',
    date: '2024-01-02',
  },
];

const branchesResponse = [
  { name: 'main', sha: 'abc123', isCurrent: false },
  { name: 'master', sha: 'abc123', isCurrent: false },
  { name: 'develop', sha: 'def456', isCurrent: true },
];

let navigate: ReturnType<typeof useNavigate>;
let location: ReturnType<typeof useLocation>;
let action: ReturnType<typeof useNavigationType>;

function LocationProbe() {
  navigate = useNavigate();
  location = useLocation();
  action = useNavigationType();
  return (
    <span hidden data-testid="search">
      {location.search}
    </span>
  );
}

function createWrapper(entry = '/reviews') {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });

  const Wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[entry]}>
        <LocationProbe />
        {children}
      </MemoryRouter>
    </QueryClientProvider>
  );

  return { Wrapper, queryClient };
}

const track = { id: 't1', name: 'Feature', branch: 'tracks/feature', status: 'active' };
const inactive = { ...track, id: 't2', name: 'Removing', status: 'removing' };

function json(data: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => data } as Response;
}

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function postComment() {
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Check this' } });
  fireEvent.click(screen.getByRole('button', { name: 'Comment' }));
}

function emitTrackChange(type: string, trackId = 't1') {
  act(() => {
    if (type === 'connect') {
      mockSocket.emit('disconnect');
      mockSocket.emit('connect');
    } else {
      mockSocket.emit('message', { topic: 'project/project-1/state', type, payload: { trackId } });
    }
  });
}

async function selectScope(name: string) {
  fireEvent.click(await screen.findByRole('combobox', { name: 'Track' }));
  expect((await screen.findAllByRole('option')).map((option) => option.textContent)).toEqual([
    'Main',
    'Feature',
  ]);
  fireEvent.click(screen.getByRole('option', { name }));
}

function buildFetchMock(
  options: {
    activeReview?: Review | null;
    tracks?: (typeof track)[];
    request?: (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined;
    workingTree?: typeof workingTreeResponse;
    commits?: typeof commitsResponse;
    branches?: typeof branchesResponse;
  } = {},
) {
  return jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();

    const response = options.request?.(new URL(url, 'http://localhost'), init);
    if (response) return response;
    if (url.includes('/api/agents?')) return json({ items: [], total: 0 });
    if (url.includes('/api/tracks'))
      return json({ items: options.tracks ?? [], total: options.tracks?.length ?? 0 });
    if (url.includes('/api/reviews/active')) {
      return {
        ok: true,
        json: async () => ({ review: options.activeReview ?? null }),
      } as Response;
    }

    if (url.includes('/api/git/working-tree')) {
      return {
        ok: true,
        json: async () => options.workingTree ?? workingTreeResponse,
      } as Response;
    }

    if (url.includes('/api/git/commits')) {
      return {
        ok: true,
        json: async () => options.commits ?? commitsResponse,
      } as Response;
    }

    if (url.includes('/api/git/branches')) {
      return {
        ok: true,
        json: async () => options.branches ?? branchesResponse,
      } as Response;
    }

    if (url.includes('/api/reviews/') && url.includes('/comments')) {
      return {
        ok: true,
        json: async () => ({ items: [], total: 0, limit: 100, offset: 0 }),
      } as Response;
    }

    return { ok: false, status: 404 } as Response;
  });
}

describe('ReviewsPage', () => {
  beforeEach(() => {
    sessionStorage.clear();
    useSelectedProjectMock.mockReturnValue(projectSelectionValue);
  });

  afterEach(() => {
    jest.resetAllMocks();
  });

  it('shows the working tree controls and changed files when ready', async () => {
    global.fetch = buildFetchMock();
    const { Wrapper } = createWrapper();

    const { container } = render(<ReviewsPage />, { wrapper: Wrapper });

    expect(await screen.findByRole('radio', { name: /working changes/i })).toBeChecked();
    expect(screen.getByRole('radio', { name: /commit/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Help' })).toBeEnabled();

    {
      await waitFor(() => {
        expect(screen.getByRole('radio', { name: 'All' })).toBeInTheDocument();
        expect(screen.getByRole('radio', { name: 'Staged' })).toBeInTheDocument();
        expect(screen.getByRole('radio', { name: 'Unstaged' })).toBeInTheDocument();
      });
    }
    {
      await waitFor(() => {
        expect(screen.getByTestId('file-navigator')).toBeInTheDocument();
      });
      await waitFor(() => {
        expect(screen.getByText('src/index.ts')).toBeInTheDocument();
        expect(screen.getByText('src/app.ts')).toBeInTheDocument();
      });
    }
    expect(screen.queryByRole('button', { name: /close review/i })).not.toBeInTheDocument();
    {
      await waitFor(() => {
        expect(screen.getByText('2 files')).toBeInTheDocument();
      });
    }
    {
      await waitFor(() => {
        expect(screen.getByTitle('Refresh')).toBeInTheDocument();
      });
    }
    {
      await waitFor(() => {
        expect(screen.getByTestId('file-navigator')).toBeInTheDocument();
      });
      expect(screen.getByText('Add a comment to start a review')).toBeInTheDocument();
    }
    {
      await waitFor(() => {
        expect(screen.getByTestId('file-navigator')).toBeInTheDocument();
      });
      const gridContainer = document.querySelector('.grid');
      expect(gridContainer).toBeInTheDocument();
      expect(gridContainer).toHaveClass('grid-cols-[1fr_320px]');
    }
    {
      await waitFor(() => {
        expect(screen.getByTestId('file-navigator')).toBeInTheDocument();
      });
      const results = await axe(container);
      expect(results).toHaveNoViolations();
    }
  });

  // The actual router and Radix control distinguish an implicit fallback from choosing Main.
  it.each([
    { entry: '/reviews', saved: undefined },
    { entry: '/reviews', saved: 't2' },
    { entry: '/reviews?tr=missing', saved: 't1' },
  ])('keeps $saved on implicit Main at $entry until Main is chosen', async ({ entry, saved }) => {
    const key = 'chat-track:project-1';
    if (saved) sessionStorage.setItem(key, saved);
    global.fetch = buildFetchMock({ tracks: [track, inactive] });
    const { Wrapper } = createWrapper(entry);
    render(<ReviewsPage />, { wrapper: Wrapper });
    expect(await screen.findByRole('combobox', { name: 'Track' })).toHaveTextContent('Main');
    await waitFor(() => expect(location.search).toBe(''));
    expect(sessionStorage.getItem(key)).toBe(saved ?? null);
    await selectScope('Main');
    await waitFor(() => expect(sessionStorage.getItem(key)).toBe('main'));
    expect(location.search).toBe('?tr=main');
    expect(action).toBe('PUSH');
    act(() => navigate(-1));
    expect(location.search).toBe('');
    expect(action).toBe('POP');
    await selectScope('Feature');
    act(() => navigate(-1));
    expect(screen.getByRole('combobox', { name: 'Track' })).toHaveTextContent('Main');
    expect(sessionStorage.getItem(key)).toBe('t1');
  });

  // Exercise the same per-tab key through the three page hooks and real history entries.
  it('restores Chat on entry, follows Back and Forward and shares explicit links with Board', async () => {
    const key = 'chat-track:project-1';
    global.fetch = buildFetchMock({ tracks: [track] });
    const { Wrapper } = createWrapper('/chat');
    function Chat() {
      const { selectTrack, selectedTrack } = useChatTrack('project-1');
      return <button onClick={() => selectTrack('t1')}>{selectedTrack?.name ?? 'Main'}</button>;
    }
    function Board() {
      const { filters, setTrack } = useBoardRouteState({ selectedProjectId: 'project-1' });
      return <button onClick={() => setTrack('main')}>{filters.track}</button>;
    }
    render(
      <Routes>
        <Route path="/chat" element={<Chat />} />
        <Route path="/board" element={<Board />} />
        <Route path="/reviews" element={<ReviewsPage />} />
      </Routes>,
      { wrapper: Wrapper },
    );
    fireEvent.click(screen.getByText('Main'));
    await screen.findByText('Feature');
    act(() => navigate('/reviews?keep=1#note', { state: { from: 'chat' } }));
    await waitFor(() => expect(location.search).toBe('?keep=1&tr=t1'));
    expect(action).toBe('REPLACE');
    await selectScope('Main');
    expect(location).toMatchObject({
      search: '?keep=1&tr=main',
      hash: '#note',
      state: { from: 'chat' },
    });
    expect(sessionStorage.getItem(key)).toBe('main');
    act(() => navigate(-1));
    await waitFor(() => expect(sessionStorage.getItem(key)).toBe('t1'));
    expect(action).toBe('POP');
    act(() => navigate(1));
    expect(sessionStorage.getItem(key)).toBe('main');
    act(() => navigate('/reviews?tr=t1'));
    await waitFor(() => expect(sessionStorage.getItem(key)).toBe('t1'));
    act(() => navigate('/board'));
    fireEvent.click(await screen.findByText('t1'));
    act(() => navigate('/reviews'));
    await waitFor(() => expect(location.search).toBe('?tr=main'));
    await selectScope('Feature');
    act(() => navigate('/chat'));
    expect(await screen.findByText('Feature')).toBeInTheDocument();
  });

  it('waits for the project and a fresh list before using a cached match, including on Retry', async () => {
    const key = 'chat-track:project-1';
    sessionStorage.setItem(key, 't2');
    const pending = deferredResponse();
    let lists = 0;
    const fetchMock = buildFetchMock({
      tracks: [track],
      request: ({ pathname }) => {
        if (pathname === '/api/tracks' && ++lists === 1) return pending.promise;
      },
    });
    global.fetch = fetchMock;
    const { Wrapper, queryClient } = createWrapper('/reviews?tr=t1');
    queryClient.setQueryData(tracksQueryKeys.list('project-1'), [track]);
    useSelectedProjectMock.mockReturnValue({ ...projectSelectionValue, projectsLoading: true });
    const { rerender } = render(<ReviewsPage />, { wrapper: Wrapper });
    expect(fetchMock).not.toHaveBeenCalled();
    useSelectedProjectMock.mockReturnValue(projectSelectionValue);
    rerender(<ReviewsPage />);
    await waitFor(() => expect(lists).toBe(1));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(key)).toBe('t2');
    pending.resolve(json({}, 503));
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(key)).toBe('t2');
    fireEvent.click(retry);
    await screen.findByText('src/index.ts');
    expect(sessionStorage.getItem(key)).toBe('t1');
    expect(lists).toBe(2);
  });

  it('keeps the focused trigger mounted while loading the next review with track storage blocked', async () => {
    const key = 'chat-track:project-1';
    const get = Storage.prototype.getItem;
    const set = Storage.prototype.setItem;
    const read = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(function (
      this: Storage,
      k,
    ) {
      if (this === sessionStorage && k === key) throw new Error('blocked');
      return get.call(this, k);
    });
    const write = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      k,
      value,
    ) {
      if (this === sessionStorage && k === key) throw new Error('blocked');
      set.call(this, k, value);
    });
    try {
      const pending = deferredResponse();
      global.fetch = buildFetchMock({
        tracks: [track],
        request: ({ pathname, searchParams }) =>
          pathname === '/api/reviews/active' && searchParams.has('trackId')
            ? pending.promise
            : undefined,
      });
      const { Wrapper } = createWrapper();
      render(<ReviewsPage />, { wrapper: Wrapper });
      const trigger = await screen.findByRole('combobox', { name: 'Track' });
      const user = userEvent.setup();
      trigger.focus();
      await user.keyboard('{ArrowDown}');
      const option = await screen.findByRole('option', { name: 'Feature' });
      fireEvent.keyDown(option, { key: 'Enter' });
      await waitFor(() => expect(trigger).toHaveFocus());
      expect(trigger).toHaveTextContent('Feature');
      expect(screen.queryByTestId('file-navigator')).toBeNull();
      pending.resolve(json({ review: null }));
      await screen.findByText('src/index.ts');
      expect(screen.getByRole('combobox', { name: 'Track' })).toBe(trigger);
      expect(location.search).toBe('?tr=t1');
      expect(write).toHaveBeenCalledWith(key, 't1');
    } finally {
      read.mockRestore();
      write.mockRestore();
    }
  });

  it.each(['track.removed', 'connect'])(
    'waits for a link missing from the cached list and returns to Main after %s',
    async (event) => {
      const pending = deferredResponse();
      const reads: URL[] = [];
      let lists = 0;
      global.fetch = buildFetchMock({
        request: (url) => {
          if (url.pathname === '/api/tracks' && ++lists === 1) return pending.promise;
          if (
            ['/api/git/commits', '/api/git/working-tree', '/api/reviews/active'].includes(
              url.pathname,
            )
          )
            reads.push(url);
        },
      });
      const { Wrapper, queryClient } = createWrapper('/reviews?tr=t1&keep=yes');
      queryClient.setQueryData(tracksQueryKeys.list('project-1'), []);
      render(<ReviewsPage />, { wrapper: Wrapper });
      await waitFor(() => expect(lists).toBe(1));
      expect(reads).toEqual([]);
      pending.resolve(json({ items: [track], total: 1 }));
      expect(await screen.findByRole('combobox', { name: 'Track' })).toHaveTextContent('Feature');
      expect(
        reads.map((url) => [
          url.pathname,
          url.searchParams.get('trackId'),
          url.searchParams.get('ref'),
        ]),
      ).toEqual(
        expect.arrayContaining([
          ['/api/git/commits', null, track.branch],
          ['/api/git/working-tree', 't1', null],
          ['/api/reviews/active', 't1', null],
        ]),
      );
      expect(reads).toHaveLength(3);
      emitTrackChange(event);
      await waitFor(() => expect(screen.getByTestId('search').textContent).toBe('?keep=yes'));
      expect(await screen.findByText('src/index.ts')).toBeInTheDocument();
      expect(screen.queryByRole('combobox', { name: 'Track' })).toBeNull();
      expect(lists).toBe(2);
      // A reconnect refreshes the review on screen before the track list shows that the track is gone.
      const beforeSwitch = event === 'connect' ? ['/api/reviews/active'] : [];
      expect(
        reads
          .slice(3)
          .filter(({ searchParams }) => searchParams.has('trackId'))
          .map(({ pathname }) => pathname),
      ).toEqual(beforeSwitch);
      expect(reads).toHaveLength(6 + beforeSwitch.length);
      expect(
        reads
          .slice(3 + beforeSwitch.length)
          .every(({ searchParams }) => !searchParams.has('trackId') && !searchParams.has('ref')),
      ).toBe(true);
    },
  );

  it.each(['track.removed', 'track.updated', 'track.created', 'connect'])(
    'restarts an unfinished first track read on %s and ignores its stale response',
    async (event) => {
      const first = deferredResponse();
      const second = deferredResponse();
      let lists = 0;
      const scopedReads: string[] = [];
      global.fetch = buildFetchMock({
        request: ({ pathname, searchParams }) => {
          if (pathname === '/api/tracks') return ++lists === 1 ? first.promise : second.promise;
          if (searchParams.has('trackId') || searchParams.has('track') || searchParams.has('ref'))
            scopedReads.push(pathname);
        },
      });
      const { Wrapper } = createWrapper('/reviews?tr=t1&keep=yes');
      render(<ReviewsPage />, { wrapper: Wrapper });
      await waitFor(() => expect(lists).toBe(1));
      emitTrackChange(event);
      await act(async () => first.resolve(json({ items: [track], total: 1 })));
      await waitFor(() => expect(lists).toBe(2));
      expect(screen.getByTestId('search')).toHaveTextContent('tr=t1');
      expect(screen.queryByRole('radio', { name: /working changes/i })).not.toBeInTheDocument();
      expect(scopedReads).toEqual([]);
      second.resolve(json({ items: [], total: 0 }));
      await waitFor(() => expect(screen.getByTestId('search').textContent).toBe('?keep=yes'));
      fireEvent.click(await screen.findByText('src/index.ts'));
      expect(await screen.findByRole('textbox')).toBeInTheDocument();
      expect(scopedReads).toEqual([]);
    },
  );

  it.each(['track.created', 'connect'])(
    'preserves the selected file and draft during %s and refreshes pending agent reads',
    async (event) => {
      const list = deferredResponse();
      const agents = deferredResponse();
      let lists = 0;
      let agentReads = 0;
      global.fetch = buildFetchMock({
        tracks: [track],
        request: ({ pathname, searchParams }) => {
          if (pathname === '/api/tracks' && ++lists === 2) return list.promise;
          if (pathname === '/api/agents' && searchParams.get('track') === 't1') {
            if (++agentReads === 1) return agents.promise;
            return json({ items: [{ id: 'a2', name: 'New agent' }] });
          }
        },
      });
      const { Wrapper } = createWrapper('/reviews?tr=t1');
      render(<ReviewsPage />, { wrapper: Wrapper });
      fireEvent.click(await screen.findByText('src/index.ts'));
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Unsent text' } });
      expect(agentReads).toBe(1);
      emitTrackChange(event, 't2');
      await waitFor(() => expect(lists).toBe(2));
      expect(screen.getByRole('textbox')).toHaveValue('Unsent text');
      await act(async () => {
        agents.resolve(json({ items: [{ id: 'a1', name: 'Old agent' }] }));
        list.resolve(json({ items: [{ ...track, name: 'Refreshed' }], total: 1 }));
      });
      await waitFor(() =>
        expect(screen.getByRole('combobox', { name: 'Track' })).toHaveTextContent('Refreshed'),
      );
      expect(
        await screen.findByRole('button', { name: 'Assign to New agent' }),
      ).toBeInTheDocument();
      expect(screen.getByTestId('diff-viewer')).toHaveAttribute('data-file-path', 'src/index.ts');
      expect(screen.getByRole('textbox')).toHaveValue('Unsent text');
    },
  );

  it('keeps a Main draft while its project reloads and drops it before another project loads', async () => {
    global.fetch = buildFetchMock();
    const { Wrapper } = createWrapper('/reviews?tr=main');
    const { rerender } = render(<ReviewsPage />, { wrapper: Wrapper });
    fireEvent.click(await screen.findByText('src/index.ts'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Project draft' } });
    const loading = { ...projectSelectionValue, selectedProject: undefined, projectsLoading: true };
    useSelectedProjectMock.mockReturnValue(loading);
    rerender(<ReviewsPage />);
    expect(screen.getByRole('textbox')).toHaveValue('Project draft');
    expect(screen.getByRole('button', { name: 'Comment' })).toBeDisabled();
    useSelectedProjectMock.mockReturnValue(projectSelectionValue);
    rerender(<ReviewsPage />);
    expect(screen.getByRole('textbox')).toHaveValue('Project draft');
    useSelectedProjectMock.mockReturnValue({ ...loading, selectedProjectId: 'project-2' });
    rerender(<ReviewsPage />);
    expect(screen.queryByTestId('diff-viewer')).toBeNull();
    useSelectedProjectMock.mockReturnValue({
      ...projectSelectionValue,
      selectedProjectId: 'project-2',
      selectedProject: { ...projectSelectionValue.selectedProject, id: 'project-2' },
    });
    rerender(<ReviewsPage />);
    fireEvent.click(await screen.findByText('src/index.ts'));
    expect(screen.getByRole('textbox')).toHaveValue('');
  });

  it('holds active review and checkout results, actions and file shortcuts until the roster settles', async () => {
    const list = deferredResponse();
    const poll = deferredResponse();
    const active = deferredResponse();
    let lists = 0,
      trees = 0,
      reviews = 0;
    const writes: string[] = [];
    global.fetch = buildFetchMock({
      tracks: [track],
      activeReview: { ...baseReview, trackId: 't1' },
      request: ({ pathname }, init) => {
        if (pathname === '/api/tracks' && ++lists === 2) return list.promise;
        if (pathname === '/api/git/working-tree' && ++trees === 2) return poll.promise;
        if (pathname === '/api/reviews/active' && ++reviews === 2) return active.promise;
        if (init?.method === 'POST') {
          writes.push(pathname);
          return json({});
        }
      },
    });
    const { Wrapper, queryClient } = createWrapper('/reviews?tr=t1');
    render(<ReviewsPage />, { wrapper: Wrapper });
    fireEvent.click(await screen.findByText('src/index.ts'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Still here' } });
    const refetch = () =>
      Promise.all(
        ['active-review', 'working-tree'].map((key) =>
          queryClient.refetchQueries({ queryKey: [key] }),
        ),
      );
    const pending = refetch();
    await waitFor(() => expect([trees, reviews]).toEqual([2, 2]));
    emitTrackChange('track.updated');
    await waitFor(() => expect(lists).toBe(2));
    screen.getByRole('textbox').blur();
    fireEvent.keyDown(document, { key: 'k' });
    fireEvent.click(screen.getByText('src/app.ts'));
    fireEvent.click(screen.getByText('Close Review'));
    fireEvent.click(screen.getByRole('button', { name: 'Comment' }));
    await act(async () => {
      poll.resolve(json({ message: 'checkout unavailable' }, 409));
      active.resolve(json({ review: null }));
      await pending;
    });
    expect(writes).toEqual([]);
    await act(async () => {
      await refetch();
    });
    expect([trees, reviews]).toEqual([2, 2]);
    expect(screen.getByTestId('diff-viewer')).toHaveAttribute('data-file-path', 'src/index.ts');
    expect(screen.getByText('Close Review')).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('Still here');
    list.resolve(json({ items: [track], total: 1 }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Comment' })).toBeEnabled());
    expect(screen.getByRole('textbox')).toHaveValue('Still here');
    fireEvent.keyDown(document, { key: 'j' });
    expect(screen.getByTestId('diff-viewer')).toHaveAttribute('data-file-path', 'src/app.ts');
  });

  it.each(['missing', 't2', 'all'])(
    'clears invalid scope %s and omits trackId on Main',
    async (id) => {
      const fetchMock = buildFetchMock({ tracks: [inactive] });
      global.fetch = fetchMock;
      const { Wrapper } = createWrapper('/reviews?tr=' + id);
      render(<ReviewsPage />, { wrapper: Wrapper });
      expect(await screen.findByText('src/index.ts')).toBeInTheDocument();
      await waitFor(() => expect(screen.getByTestId('search')).toBeEmptyDOMElement());
      expect(screen.queryByRole('combobox', { name: 'Track' })).toBeNull();
      expect(fetchMock.mock.calls.every(([url]) => !String(url).includes('trackId'))).toBe(true);
    },
  );

  it('resets commit, file and comment selections across scopes and preserves unrelated URL parameters', async () => {
    global.fetch = buildFetchMock({
      tracks: [track, inactive],
      request: ({ pathname, searchParams }) => {
        if (pathname === '/api/reviews/active' && searchParams.has('trackId'))
          return json({ review: { ...baseReview, mode: 'commit', headRef: 'abc123' } });
        if (pathname === '/api/git/commit/abc123')
          return json({
            sha: 'abc123',
            changedFiles: workingTreeResponse.changes.staged,
            diff: 'patch',
          });
      },
    });
    const { Wrapper } = createWrapper('/reviews?keep=yes');
    render(<ReviewsPage />, { wrapper: Wrapper });
    await selectScope('Feature');
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Select commit to review' })).toHaveTextContent(
        'abc123',
      ),
    );
    expect(screen.getByTestId('search')).toHaveTextContent('?keep=yes&tr=t1');
    fireEvent.click(await screen.findByText('Go to comment'));
    expect(screen.getByTestId('comment-panel')).toHaveAttribute('data-track', 't1');
    expect(screen.getByTestId('diff-viewer')).toHaveAttribute('data-comment', 'c1');
    await selectScope('Main');
    const file = await screen.findByText('src/index.ts');
    expect(screen.getByTestId('search').textContent).toBe('?keep=yes&tr=main');
    expect(screen.getByRole('radio', { name: 'Working Changes' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.queryByTestId('diff-viewer')).toBeNull();
    fireEvent.click(file);
    expect(screen.getByTestId('diff-viewer')).not.toHaveAttribute('data-comment');
    fireEvent.click(screen.getByRole('radio', { name: 'Commit' }));
    expect(screen.getByRole('combobox', { name: 'Select commit to review' })).toHaveTextContent(
      'Select a commit to review',
    );
  });

  it('creates the first Main review without a trackId when no tracks exist', async () => {
    let body: unknown;
    global.fetch = buildFetchMock({
      request: ({ pathname }, init) => {
        if (pathname === '/api/reviews' && init?.method === 'POST') {
          body = JSON.parse(String(init.body));
          return json(baseReview);
        }
      },
    });
    const { Wrapper } = createWrapper();
    render(<ReviewsPage />, { wrapper: Wrapper });
    fireEvent.click(await screen.findByText('src/index.ts'));
    postComment();
    expect(await screen.findByText('Active Review')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Track' })).toBeNull();
    expect(body).toMatchObject({ projectId: 'project-1' });
    expect(body).not.toHaveProperty('trackId');
  });

  it.each([
    ['success', 'switch'],
    ['conflict', 'switch'],
    ['conflict', 'hold'],
    ['conflict', 'live'],
  ])(
    'checks the live editor after review creation returns %s during %s',
    async (outcome, state) => {
      const pending = deferredResponse();
      const review = { ...baseReview, trackId: 't1' };
      let body: unknown;
      const postedTo: string[] = [];
      let fallbackReads = 0;
      global.fetch = buildFetchMock({
        tracks: [track],
        request: ({ pathname, searchParams }, init) => {
          if (pathname === '/api/reviews' && init?.method === 'POST') {
            body = JSON.parse(String(init.body));
            return pending.promise;
          }
          if (pathname === '/api/reviews/active' && body && searchParams.get('trackId') === 't1') {
            fallbackReads++;
            return json({ review });
          }
          if (pathname.endsWith('/comments') && init?.method === 'POST') {
            postedTo.push(pathname);
            return json({ id: 'c1' });
          }
        },
      });
      const { Wrapper, queryClient } = createWrapper('/reviews?tr=t1');
      const { rerender } = render(<ReviewsPage />, { wrapper: Wrapper });
      fireEvent.click(await screen.findByText('src/index.ts'));
      expect(screen.getByTestId('diff-viewer')).toHaveAttribute('data-track', 't1');
      postComment();
      await waitFor(() => expect(body).toMatchObject({ projectId: 'project-1', trackId: 't1' }));
      if (state === 'switch') {
        await selectScope('Main');
        await screen.findByText('Add a comment to start a review');
      } else if (state === 'hold') {
        useSelectedProjectMock.mockReturnValue({ ...projectSelectionValue, projectsError: true });
        rerender(<ReviewsPage />);
      }
      await act(async () => {
        pending.resolve(outcome === 'success' ? json(review) : json({}, 409));
      });
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
      expect(fallbackReads).toBe(state === 'live' ? 1 : 0);
      expect(postedTo).toEqual(state === 'live' ? ['/api/reviews/review-1/comments'] : []);
      expect(queryClient.getQueryData(reviewQueryKeys.active('project-1', 't1'))).toEqual(
        outcome === 'success' || state === 'live' ? review : null,
      );
      if (state === 'switch') {
        expect(queryClient.getQueryData(reviewQueryKeys.active('project-1'))).toBeNull();
        expect(screen.queryByText('Active Review')).toBeNull();
        expect(screen.queryByTestId('diff-viewer')).toBeNull();
      }
      if (state === 'hold') {
        expect(screen.getByRole('textbox')).toHaveValue('Check this');
      }
    },
  );

  describe('changes made elsewhere', () => {
    async function renderWithReview() {
      const server = {
        review: { ...baseReview } as Review | null,
        comments: [] as { id: string; content: string }[],
      };
      global.fetch = buildFetchMock({
        request: ({ pathname }) => {
          if (pathname === '/api/reviews/active') return json({ review: server.review });
          if (pathname === '/api/reviews/review-1/comments')
            return json({ items: [...server.comments], total: server.comments.length });
        },
      });
      const { Wrapper } = createWrapper();
      render(<ReviewsPage />, { wrapper: Wrapper });
      await screen.findByText('Active Review');
      return server;
    }

    it('shows a comment that arrived while the socket was down', async () => {
      const server = await renderWithReview();
      server.comments = [{ id: 'c9', content: 'Missed comment' }];
      emitTrackChange('connect');
      expect(await screen.findByText('Reply to Missed comment (c9)')).toBeInTheDocument();
    });

    it('keeps the selected mode when the same review is refreshed', async () => {
      const server = await renderWithReview();
      fireEvent.click(screen.getByRole('radio', { name: /commit/i }));
      server.review = { ...baseReview, version: 2, title: 'Renamed review', commentCount: 1 };
      const activeReads = () =>
        jest.mocked(global.fetch).mock.calls.filter(([url]) => String(url).includes('/active'))
          .length;
      const before = activeReads();
      emitTrackChange('connect');
      await waitFor(() => expect(activeReads()).toBeGreaterThan(before));
      await act(async () => undefined);
      expect(screen.getByRole('radio', { name: /commit/i })).toBeChecked();
    });

    it('drops a review that was closed in another view', async () => {
      const server = await renderWithReview();
      server.review = null;
      act(() => {
        mockSocket.emit('message', {
          topic: 'project/project-1/reviews',
          type: 'review.updated',
          payload: { reviewId: 'review-1', version: 2 },
        });
      });
      await waitFor(() => expect(screen.queryByText('Active Review')).toBeNull());
    });
  });

  describe('closing a track review', () => {
    const activeKey = reviewQueryKeys.active('project-1', 't1');
    const original = { ...baseReview, trackId: 't1' };
    const replacement = { ...original, id: 'review-2' };

    async function startClose() {
      const close = deferredResponse();
      const nextRead = deferredResponse();
      let activeReads = 0;
      const writes: string[] = [];
      const comments: { id: string; content: string }[] = [];
      global.fetch = buildFetchMock({
        tracks: [track],
        request: ({ pathname, searchParams }, init) => {
          if (pathname === '/api/reviews/active' && searchParams.get('trackId') === 't1') {
            return ++activeReads === 1 ? json({ review: original }) : nextRead.promise;
          }
          if (pathname === '/api/reviews/review-1/close') return close.promise;
          if (init?.method === 'POST') {
            writes.push(pathname);
            if (pathname === '/api/reviews') return json(replacement);
            const { content }: { content: string } = JSON.parse(String(init.body));
            const comment = { id: 'c' + (comments.length + 1), content };
            comments.push(comment);
            return json(comment);
          }
          if (pathname === '/api/reviews/review-1/comments') {
            return json({ items: [{ id: 'old', content: 'Old comment' }], total: 1 });
          }
          if (pathname === '/api/reviews/review-2/comments') {
            return json({ items: [...comments], total: comments.length });
          }
        },
      });
      const { Wrapper, queryClient } = createWrapper('/reviews?tr=t1');
      render(<ReviewsPage />, { wrapper: Wrapper });
      await screen.findByText('Reply to Old comment (old)');
      fireEvent.click(screen.getByText('Close Review'));
      const confirmClose = async () => {
        await act(async () => close.resolve(json({ ...original, status: 'closed' })));
      };
      return { queryClient, nextRead, writes, confirmClose, reads: () => activeReads };
    }

    it.each(['pending', '503'])(
      'retires the review after leaving the scope even if the return read is %s',
      async (result) => {
        const { queryClient, nextRead, confirmClose, writes, reads } = await startClose();
        await selectScope('Main');
        await screen.findByText('Add a comment to start a review');
        await confirmClose();
        expect(queryClient.getQueryState(['review-comments', original.id])?.isInvalidated).toBe(
          true,
        );
        await selectScope('Feature');
        await waitFor(() => expect(reads()).toBe(2));
        if (result === '503') {
          nextRead.resolve(json({}, 503));
          await waitFor(() => expect(queryClient.getQueryState(activeKey)?.status).toBe('error'));
        }
        fireEvent.click(await screen.findByText('src/index.ts'));
        expect(screen.queryByText('Active Review')).toBeNull();
        expect(screen.queryByText('Reply to Old comment (old)')).toBeNull();
        postComment();
        fireEvent.click(await screen.findByText('Reply to Check this (c1)'));
        await waitFor(() =>
          expect(writes).toEqual([
            '/api/reviews',
            '/api/reviews/review-2/comments',
            '/api/reviews/review-2/comments',
          ]),
        );
      },
    );

    it('discards a pre-close read that returns the closed review after the user leaves', async () => {
      const { queryClient, confirmClose, nextRead, reads } = await startClose();
      const staleRead = queryClient.refetchQueries({ queryKey: activeKey });
      await waitFor(() => expect(reads()).toBe(2));
      await selectScope('Main');
      await screen.findByText('Add a comment to start a review');
      await confirmClose();
      nextRead.resolve(json({ review: original }));
      await staleRead;
      expect(queryClient.getQueryData(activeKey)).toBeNull();
    });

    it('preserves a newer review when the earlier close completes', async () => {
      const { queryClient, confirmClose } = await startClose();
      await selectScope('Main');
      await screen.findByText('Add a comment to start a review');
      queryClient.setQueryData(activeKey, replacement);
      await confirmClose();
      expect(queryClient.getQueryData(activeKey)).toEqual(replacement);
    });

    it('keeps new comments when the post-close read and a late review event arrive', async () => {
      const { queryClient, confirmClose, nextRead, writes, reads } = await startClose();
      await confirmClose();
      await waitFor(() => expect(reads()).toBe(2));
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Review closed' }));
      await screen.findByText('Add a comment to start a review');
      act(() => {
        mockSocket.emit('message', {
          topic: 'review/review-1',
          type: 'review.updated',
          payload: original,
        });
        mockSocket.emit('message', {
          topic: 'project/project-1/reviews',
          type: 'review.updated',
          payload: original,
        });
      });
      expect(queryClient.getQueryData(activeKey)).toBeNull();
      fireEvent.click(screen.getByText('src/index.ts'));
      postComment();
      await screen.findByText('Reply to Check this (c1)');
      await act(async () => nextRead.resolve(json({ review: null })));
      expect(queryClient.getQueryData(activeKey)).toEqual(replacement);
      expect(screen.getByText('Active Review')).toBeInTheDocument();
      expect(screen.getByText('Reply to Check this (c1)')).toBeInTheDocument();
      postComment();
      await waitFor(() =>
        expect(writes).toEqual([
          '/api/reviews',
          '/api/reviews/review-2/comments',
          '/api/reviews/review-2/comments',
        ]),
      );
    });
  });

  it('displays the track checkout error in place of the clean state', async () => {
    global.fetch = buildFetchMock({
      tracks: [track],
      request: ({ pathname }) =>
        pathname === '/api/git/working-tree'
          ? json({ code: 'TRACK_CHECKOUT_MISSING', message: 'Track checkout is unavailable' }, 409)
          : undefined,
    });
    const { Wrapper } = createWrapper('/reviews?tr=t1');
    render(<ReviewsPage />, { wrapper: Wrapper });
    expect(await screen.findByText('Track checkout is unavailable')).toBeInTheDocument();
    expect(screen.queryByText('Your working tree is clean')).toBeNull();
  });

  it('shows loading skeleton while fetching', async () => {
    global.fetch = jest.fn(() => new Promise(() => {})); // Never resolves
    const { Wrapper } = createWrapper();

    render(<ReviewsPage />, { wrapper: Wrapper });

    // Should show skeleton
    const skeletons = document.querySelectorAll('.animate-pulse');
    expect(skeletons.length).toBeGreaterThan(0);
  });

  it('shows project guard when no project selected', async () => {
    useSelectedProjectMock.mockReturnValue({
      ...projectSelectionValue,
      selectedProjectId: undefined,
      selectedProject: undefined,
    });

    const { Wrapper } = createWrapper();

    render(<ReviewsPage />, { wrapper: Wrapper });

    expect(screen.getByText('No project selected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /go to projects/i })).toBeInTheDocument();
  });

  it('shows empty state when working tree has no changes', async () => {
    global.fetch = buildFetchMock({
      workingTree: { changes: { staged: [], unstaged: [], untracked: [] }, diff: '' },
    });
    const { Wrapper } = createWrapper();

    render(<ReviewsPage />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByText('No changes to review')).toBeInTheDocument();
    });
  });

  it('includes untracked files in file navigator with added status', async () => {
    global.fetch = buildFetchMock({
      workingTree: {
        changes: {
          staged: [],
          unstaged: [],
          untracked: ['src/new-file.ts', 'src/another-new.ts'],
        },
        diff: '',
      },
    });
    const { Wrapper } = createWrapper();

    render(<ReviewsPage />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId('file-navigator')).toBeInTheDocument();
    });

    // Untracked files should appear in the navigator
    await waitFor(() => {
      expect(screen.getByText('src/new-file.ts')).toBeInTheDocument();
      expect(screen.getByText('src/another-new.ts')).toBeInTheDocument();
    });

    // File count should reflect untracked files
    expect(screen.getByText('2 files')).toBeInTheDocument();
  });

  it('does not duplicate files that are both staged/unstaged and untracked', async () => {
    global.fetch = buildFetchMock({
      workingTree: {
        changes: {
          staged: [{ path: 'src/index.ts', status: 'modified', additions: 10, deletions: 5 }],
          unstaged: [],
          untracked: ['src/index.ts'], // Same file as staged (edge case)
        },
        diff: '',
      },
    });
    const { Wrapper } = createWrapper();

    render(<ReviewsPage />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId('file-navigator')).toBeInTheDocument();
    });

    // Should only show 1 file (not duplicated)
    await waitFor(() => {
      expect(screen.getByText('1 files')).toBeInTheDocument();
    });
  });

  it('passes diff content to DiffViewer when selecting untracked file with diff', async () => {
    const untrackedFileDiff = `diff --git a/src/new-file.ts b/src/new-file.ts
new file mode 100644
--- /dev/null
+++ b/src/new-file.ts
@@ -0,0 +1,3 @@
+export const hello = 'world';
+export const foo = 'bar';
+export default hello;
`;

    global.fetch = buildFetchMock({
      workingTree: {
        changes: {
          staged: [],
          unstaged: [],
          untracked: ['src/new-file.ts'],
        },
        diff: untrackedFileDiff,
      },
    });
    const { Wrapper } = createWrapper();

    render(<ReviewsPage />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId('file-navigator')).toBeInTheDocument();
    });

    // Select the untracked file
    await userEvent.click(screen.getByText('src/new-file.ts'));

    // DiffViewer should be rendered with diff content
    await waitFor(() => {
      const diffViewer = screen.getByTestId('diff-viewer');
      expect(diffViewer).toBeInTheDocument();
      expect(diffViewer).toHaveAttribute('data-has-diff', 'true');
      expect(diffViewer).toHaveAttribute('data-file-path', 'src/new-file.ts');
      expect(diffViewer).toHaveAttribute('data-file-status', 'added');
    });

    // Should show that diff content is present
    expect(screen.getByTestId('diff-content')).toBeInTheDocument();
  });

  it('shows empty state when selecting untracked file without diff patch', async () => {
    global.fetch = buildFetchMock({
      workingTree: {
        changes: {
          staged: [],
          unstaged: [],
          untracked: ['src/binary-file.png'],
        },
        diff: '', // No diff content for this file (e.g., binary or skipped)
      },
    });
    const { Wrapper } = createWrapper();

    render(<ReviewsPage />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId('file-navigator')).toBeInTheDocument();
    });

    // Select the untracked file
    await userEvent.click(screen.getByText('src/binary-file.png'));

    // DiffViewer should be rendered with empty state for untracked file
    await waitFor(() => {
      const diffViewer = screen.getByTestId('diff-viewer');
      expect(diffViewer).toBeInTheDocument();
      expect(diffViewer).toHaveAttribute('data-has-diff', 'false');
      expect(diffViewer).toHaveAttribute('data-file-status', 'added');
      expect(diffViewer).toHaveAttribute('data-file-additions', '0');
    });

    // Should show untracked empty state indicator
    expect(screen.getByTestId('untracked-empty-state')).toBeInTheDocument();
  });

  it('shows Active Review badge and Close button when review is active', async () => {
    global.fetch = buildFetchMock({ activeReview: baseReview });
    const { Wrapper } = createWrapper();

    render(<ReviewsPage />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByText('Active Review')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /close review/i })).toBeInTheDocument();
    });

    {
      await waitFor(() => {
        expect(screen.getByTestId('file-navigator')).toBeInTheDocument();
      });
      expect(screen.getByTestId('comment-panel')).toBeInTheDocument();
    }
  });

  it('switches to commit mode when Commit button clicked', async () => {
    global.fetch = buildFetchMock();
    const { Wrapper } = createWrapper();

    render(<ReviewsPage />, { wrapper: Wrapper });

    // Wait for initial render
    await waitFor(() => {
      expect(screen.getByRole('radio', { name: /commit/i })).toBeInTheDocument();
    });

    // Switch to commit mode - verify mode can be changed
    const commitModeButton = screen.getByRole('radio', { name: /commit/i });
    await userEvent.click(commitModeButton);

    // Filter toggle should disappear in commit mode (it's only for working-tree)
    await waitFor(() => {
      expect(screen.queryByRole('radio', { name: 'Staged' })).not.toBeInTheDocument();
    });
  });

  it('renders three-panel layout when files exist', async () => {
    global.fetch = buildFetchMock();
    const { Wrapper } = createWrapper();

    render(<ReviewsPage />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId('file-navigator')).toBeInTheDocument();
    });

    // Select a file to show diff viewer
    await userEvent.click(screen.getByText('src/index.ts'));

    await waitFor(() => {
      expect(screen.getByTestId('diff-viewer')).toBeInTheDocument();
    });

    {
      await waitFor(() => {
        expect(screen.getByTestId('file-navigator')).toBeInTheDocument();
      });
      await userEvent.click(screen.getByText('src/index.ts'));
      await waitFor(() => {
        expect(screen.getByTestId('diff-viewer')).toBeInTheDocument();
      });
      const diffViewer = screen.getByTestId('diff-viewer');
      expect(diffViewer).toHaveAttribute('data-view-type', 'unified');
    }
    {
      await waitFor(() => {
        expect(screen.getByTestId('file-navigator')).toBeInTheDocument();
      });
      await userEvent.click(screen.getByText('src/index.ts'));
      await waitFor(() => {
        expect(screen.getByTestId('diff-viewer')).toBeInTheDocument();
      });
      await userEvent.click(screen.getByTestId('toggle-split'));
      const gridContainer = document.querySelector('.grid');
      expect(gridContainer).toBeNull();
      const commentPanelContainer = document.querySelector('.border-t.bg-card');
      expect(commentPanelContainer).toBeInTheDocument();
      const diffViewer = screen.getByTestId('diff-viewer');
      expect(diffViewer).toHaveAttribute('data-view-type', 'split');
    }
    {
      await waitFor(() => {
        expect(screen.getByTestId('file-navigator')).toBeInTheDocument();
      });
      await userEvent.click(screen.getByText('src/index.ts'));
      await waitFor(() => {
        expect(screen.getByTestId('diff-viewer')).toBeInTheDocument();
      });
      await userEvent.click(screen.getByTestId('toggle-split'));
      let gridContainer = document.querySelector('.grid');
      expect(gridContainer).toBeNull();
      expect(document.querySelector('.border-t.bg-card')).toBeInTheDocument();
      await userEvent.click(screen.getByTestId('toggle-unified'));
      gridContainer = document.querySelector('.grid');
      expect(gridContainer).toHaveClass('grid-cols-[1fr_320px]');
    }
    {
      await waitFor(() => {
        expect(screen.getByTestId('file-navigator')).toBeInTheDocument();
      });
      await userEvent.click(screen.getByText('src/index.ts'));
      await waitFor(() => {
        expect(screen.getByTestId('diff-viewer')).toBeInTheDocument();
      });
      await userEvent.click(screen.getByTestId('toggle-split'));
      expect(screen.getByTestId('diff-viewer')).toBeInTheDocument();
      await userEvent.click(screen.getByTestId('toggle-unified'));
      expect(screen.getByTestId('diff-viewer')).toBeInTheDocument();
    }
  });
});
