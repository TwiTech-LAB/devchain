import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { chatQueryKeys } from '../hooks/useChatQueries';
import { holdRollback } from '../lib/rollback-holds';
import { fetchActiveSessions, type ActiveSession } from '../lib/sessions';
import { useTerminalWindowManager, useTerminalWindows } from '../terminal-windows';
import { Layout } from './Layout';
import { TERMINAL_SESSIONS_QUERY_KEY } from './terminal-dock';

// The dock, the window manager and the window content are real. Only the server and the terminal
// itself are stubs.
let mockProjectId: string | null = 'project-a';

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: true,
    media: query,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
  }),
});

jest.mock('../hooks/useAppSocket', () => ({ useAppSocket: jest.fn() }));
jest.mock('../lib/socket', () => ({
  getAppSocket: jest.fn(() => ({
    connected: true,
    on: jest.fn(),
    off: jest.fn(),
    emit: jest.fn(),
  })),
  releaseAppSocket: jest.fn(),
}));
jest.mock('../hooks/useProjectSelection', () => ({
  useSelectedProject: () => ({
    workspaces: [],
    selectedProjectId: mockProjectId,
    selectedProject: null,
    projects: [],
    projectsLoading: false,
    projectsError: null,
    refetchProjects: jest.fn(),
    setSelectedWorkspaceId: jest.fn(),
    setSelectedProjectId: jest.fn(),
  }),
}));
jest.mock('../hooks/use-toast', () => {
  // A new function for each render would make the windows publish their details forever.
  const value = { toasts: [], toast: jest.fn(), dismiss: jest.fn() };
  return { useToast: () => value };
});
jest.mock('../hooks/useProviderUsage', () => ({
  useProviderUsage: () => ({ data: null, refreshForHover: jest.fn() }),
}));
jest.mock('../hooks/useRuntime', () => ({
  useRuntimeSync: jest.fn(),
  useRuntime: () => ({ cloudUiEnabled: false }),
}));
jest.mock('../lib/preflight', () => ({
  fetchPreflightChecks: jest.fn().mockResolvedValue({
    overall: 'pass',
    checks: [],
    providers: [],
    timestamp: '2026-01-01T00:00:00.000Z',
  }),
}));
jest.mock('@/ui/components/ThemeSelect', () => ({
  ThemeSelect: () => null,
  getStoredTheme: () => 'ocean',
}));
jest.mock('./shared', () => ({
  ...jest.requireActual('./shared'),
  ToastHost: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  EpicSearchInput: () => null,
}));
jest.mock('./shared/AutoCompactEnableModal', () => ({ AutoCompactEnableModal: () => null }));
jest.mock('../pages/ReviewsPage.lazy', () => ({ preloadReviewsPage: jest.fn() }));
jest.mock('@/ui/pages/vault/VaultRequestModal', () => ({ VaultRequestModal: () => null }));
jest.mock('@/ui/pages/settings/operator-mcp/OperatorHelperApprovalModal', () => ({
  OperatorHelperApprovalModal: () => null,
}));
jest.mock('@/ui/components/Terminal', () => {
  const { forwardRef } = jest.requireActual<typeof import('react')>('react');
  return { Terminal: forwardRef(() => null) };
});

const session = (id: string, name: string | null = null): ActiveSession => ({
  id,
  name,
  epicId: null,
  agentId: 'agent-1',
  tmuxSessionId: null,
  status: 'running',
  startedAt: '2026-01-01T00:00:00.000Z',
  endedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});
const ok = (value: unknown) => ({ ok: true, json: async () => value }) as Response;

interface PendingRead {
  url: string;
  /** Answers with the list from the time when the read started, or with an error. */
  finish: (result?: 'fail') => Promise<void>;
}

describe('Layout floating windows and the running session list', () => {
  /** The sessions that run on the server. */
  let running: ActiveSession[];
  let holdReads: boolean;
  let reads: PendingRead[];
  let rename: jest.Mock<Promise<Response>, []>;
  let client: QueryClient;
  let view: ReturnType<typeof render>;
  let openWindow: ReturnType<typeof useTerminalWindowManager>;
  let openIds: string[];

  function Page() {
    openWindow = useTerminalWindowManager();
    openIds = useTerminalWindows().windows.map(({ id }) => id);
    return null;
  }
  const tree = () => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/chat']}>
        <Layout>
          <Page />
        </Layout>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const dockKey = () => [...TERMINAL_SESSIONS_QUERY_KEY, mockProjectId ?? 'all'];
  const cached = () => client.getQueryData<ActiveSession[]>(dockKey());
  const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  const open = (...sessions: ActiveSession[]) =>
    act(() => sessions.forEach((item) => openWindow(item, mockProjectId)));
  /**
   * Starts a server read of the list and returns it while `holdReads` is set. `fetchQuery` also
   * reads while the collapsed dock does not.
   */
  const read = async () => {
    const queryFn = () => fetchActiveSessions(mockProjectId ?? undefined, fetch);
    await act(async () => {
      client.fetchQuery({ queryKey: dockKey(), queryFn, staleTime: 0 }).catch(() => undefined);
    });
    await flush();
    return reads[reads.length - 1];
  };

  /** Renders with a collapsed dock that read `running` once, and opens windows for these sessions. */
  async function start(...sessions: ActiveSession[]) {
    running = sessions;
    view = render(tree());
    await waitFor(() => expect(cached()).toEqual(sessions));
    open(...sessions);
    expect(openIds).toEqual(sessions.map(({ id }) => id));
  }

  /** Renames the session of an open window through the menu of that window. */
  async function renameInWindow(id: string, name: string) {
    const user = userEvent.setup();
    const floating = document.querySelector<HTMLElement>(`[data-floating-terminal="${id}"]`)!;
    const menu = within(floating).getByRole('button', { name: 'Open terminal actions' });
    await user.click(menu);
    await user.click(await screen.findByRole('menuitem', { name: 'Rename session' }));
    const input = await screen.findByRole('textbox', { name: 'Session name' });
    fireEvent.change(input, { target: { value: name } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(rename).toHaveBeenCalled());
  }

  beforeEach(() => {
    localStorage.clear();
    mockProjectId = 'project-a';
    running = [];
    holdReads = false;
    reads = [];
    rename = jest.fn(async () => ok({}));
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'PATCH') return rename();
      if (/\/questions$/.test(url)) return ok({ items: [] });
      if (!/\/api\/sessions(\?|$)/.test(url)) return ok({});
      const list = running.map((item) => ({ ...item }));
      if (!holdReads) return ok(list);
      return new Promise<Response>((resolve, reject) => {
        reads.push({
          url,
          finish: async (result) => {
            await act(async () =>
              result === 'fail' ? reject(new Error('Network error')) : resolve(ok(list)),
            );
            await flush();
          },
        });
      });
    }) as jest.Mock;
  });

  afterEach(() => {
    view.unmount();
    client.clear();
  });

  it('keeps the window of a new session when another session is renamed', async () => {
    await start(session('a', 'Old'));
    // The collapsed dock does not read the list again after this launch.
    open(session('b'));

    await renameInWindow('a', 'New');

    await waitFor(() => expect(cached()).toEqual([session('a', 'New')]));
    expect(openIds).toEqual(['a', 'b']);
  });

  it('keeps the window of a session launched during a rename that fails', async () => {
    await start(session('a', 'Old'));
    let refuse!: () => void;
    rename.mockImplementation(
      () =>
        new Promise((_, reject) => {
          refuse = () => reject(new Error('Rename refused'));
        }),
    );
    await renameInWindow('a', 'New');
    expect(cached()).toEqual([session('a', 'New')]);
    open(session('b'));

    await act(async () => refuse());

    await waitFor(() => expect(cached()).toEqual([session('a', 'Old')]));
    expect(openIds).toEqual(['a', 'b']);
  });

  it.each([
    ['the dock list', () => dockKey()],
    [
      'the Chat list, primed before its first read',
      () => chatQueryKeys.activeSessions('project-a'),
    ],
  ])('closes no window on a write to %s', async (_name, key) => {
    await start(session('a'), session('b'));
    act(() => void client.setQueryData(key(), [session('c')]));
    await flush();
    expect(openIds).toEqual(['a', 'b']);
  });

  it('closes the window of an ended session after the next successful read only', async () => {
    await start(session('a'), session('b'));
    running = [session('a')];
    holdReads = true;

    await (await read()).finish('fail');
    expect(openIds).toEqual(['a', 'b']);

    await (await read()).finish();
    expect(openIds).toEqual(['a']);
  });

  it('closes the window of a session that no list ever had', async () => {
    await start(session('a'));
    open(session('b'));
    // The answer equals the cached list, so the dock itself sees no change.
    await read();
    expect(openIds).toEqual(['a']);
  });

  it('ignores a read that started before the window opened', async () => {
    await start(session('a'));
    holdReads = true;
    const earlier = await read();
    running = [session('a'), session('b')];
    open(session('b'));

    await earlier.finish();
    expect(openIds).toEqual(['a', 'b']);

    running = [session('a')];
    await (await read()).finish();
    expect(openIds).toEqual(['a']);
  });

  it('without a project, judges each window by the list of all projects', async () => {
    mockProjectId = null;
    await start(session('a'), session('b'));
    running = [session('b')];
    await read();
    expect(openIds).toEqual(['b']);
  });

  it('keeps the window of a session that the epic page launched for another project', async () => {
    await start(session('a'));
    act(() => openWindow(session('foreign'), 'project-b'));
    running = [];
    await read();
    expect(openIds).toEqual(['foreign']);
  });

  it('keeps the window of a session with an unknown project', async () => {
    await start(session('a'));
    act(() => openWindow(session('unknown'), null));
    await read();
    expect(openIds).toEqual(['a', 'unknown']);
  });

  it.each([
    ['project-a', ['no-agent']],
    [null, []],
  ])(
    'judges a session without an agent by the list of all projects only (%s)',
    async (id, left) => {
      mockProjectId = id;
      await start(session('a'));
      open({ ...session('no-agent'), agentId: null });
      running = [];
      await read();
      expect(openIds).toEqual(left);
    },
  );

  it('ignores a list of the project that the user left', async () => {
    await start(session('a'));
    holdReads = true;
    const left = await read();

    mockProjectId = 'project-b';
    view.rerender(tree());
    await flush();
    open(session('b'));
    expect(left.url).toContain('projectId=project-a');
    await left.finish();
    expect(openIds).toEqual(['b']);
  });

  describe('during a rollback', () => {
    let release: () => void;

    /** The row of A is stopped while the server copies the save point. */
    async function startRollback(...others: ActiveSession[]) {
      await start(session('a'), ...others);
      release = holdRollback('a');
      running = [];
      await read();
      expect(openIds).toEqual(['a']);
      holdReads = true;
    }

    afterEach(() => release());

    it.each([
      { outcome: 'succeeds', after: ['a'], left: ['a'] },
      { outcome: 'fails', after: [], left: [] },
    ])(
      'closes windows of other sessions, and decides with a fresh list when it $outcome',
      async ({ after, left }) => {
        await startRollback(session('other'));
        running = after.map((id) => session(id));
        act(() => release());
        await waitFor(() => expect(reads).toHaveLength(1));
        // The list of the stopped state is still in the cache.
        expect(openIds).toEqual(['a']);

        await reads[0].finish();
        expect(openIds).toEqual(left);
      },
    );

    it('ignores a read that started during the hold', async () => {
      await startRollback();
      const during = await read();
      running = [session('a')];
      act(() => release());
      await waitFor(() => expect(reads).toHaveLength(2));

      await during.finish();
      expect(openIds).toEqual(['a']);
      await reads[1].finish();
      expect(openIds).toEqual(['a']);
    });

    it('keeps the window of a session launched during the read after the rollback', async () => {
      await startRollback();
      running = [session('a')];
      act(() => release());
      await waitFor(() => expect(reads).toHaveLength(1));
      running = [session('a'), session('b')];
      open(session('b'));

      await reads[0].finish();
      expect(openIds).toEqual(['a', 'b']);
    });

    it.each(['fails', 'is cancelled'])(
      'keeps the window until the next successful read if the read after it %s',
      async (problem) => {
        await startRollback();
        act(() => release());
        await waitFor(() => expect(reads).toHaveLength(1));
        if (problem === 'fails') await reads[0].finish('fail');
        else await act(() => client.cancelQueries({ queryKey: dockKey() }));
        // A cache write that repeats the list of the stopped state.
        act(() => void client.setQueryData(dockKey(), [session('c')]));
        act(() => void client.setQueryData(dockKey(), []));
        await flush();
        expect(openIds).toEqual(['a']);

        await (await read()).finish();
        expect(openIds).toEqual([]);
      },
    );
  });
});
