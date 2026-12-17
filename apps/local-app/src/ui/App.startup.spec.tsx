import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// Polyfill window.matchMedia for Layout's responsive sidebar
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: jest.fn().mockImplementation((query: string) => ({
    matches: true,
    media: query,
    onchange: null,
    addListener: jest.fn(),
    removeListener: jest.fn(),
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    dispatchEvent: jest.fn(),
  })),
});

// Mock components that use ESM-only modules (must be before App import)
jest.mock('./components/review/DiffViewer', () => ({
  DiffViewer: () => null,
}));

jest.mock('./components/review/FileNavigator', () => ({
  FileNavigator: () => null,
}));

jest.mock('./components/review/CommentPanel', () => ({
  CommentPanel: () => null,
}));

jest.mock('./components/review/KeyboardShortcutsHelp', () => ({
  KeyboardShortcutsHelp: () => null,
}));

jest.mock('./hooks/useReviewSubscription', () => ({
  useReviewSubscription: jest.fn(),
}));

jest.mock('./hooks/useCommentMutations', () => ({
  useCreateComment: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useReplyToComment: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));

jest.mock('./hooks/useAppSocket', () => ({
  useAppSocket: jest.fn(() => ({
    connected: true,
    on: jest.fn(),
    off: jest.fn(),
    emit: jest.fn(),
  })),
}));

jest.mock('./lib/socket', () => ({
  getAppSocket: jest.fn(() => ({
    connected: true,
    on: jest.fn(),
    off: jest.fn(),
    emit: jest.fn(),
  })),
  releaseAppSocket: jest.fn(),
}));

jest.mock('./hooks/useKeyboardShortcuts', () => ({
  useKeyboardShortcuts: () => ({ isHelpOpen: false, closeHelp: jest.fn(), openHelp: jest.fn() }),
}));

jest.mock('./terminal-windows', () => ({
  TerminalWindowsProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TerminalWindowsLayer: () => null,
  useTerminalWindowManager: () => jest.fn(),
  useTerminalWindows: () => ({
    windows: [],
    closeWindow: jest.fn(),
    focusedWindowId: null,
    focusWindow: jest.fn(),
    minimizeWindow: jest.fn(),
    restoreWindow: jest.fn(),
  }),
}));

jest.mock('./components/terminal-dock', () => ({
  TerminalDock: () => null,
  OPEN_TERMINAL_DOCK_EVENT: 'devchain:terminal-dock:open',
}));

jest.mock('./pages/ChatPage', () => ({
  ChatPage: () => <h1>Chat Page</h1>,
}));

const boardPageMock = jest.fn(() => <h1>Native Board Page</h1>);

jest.mock('./pages/BoardPage', () => ({
  BoardPage: boardPageMock,
}));

jest.mock('./pages/ReviewsPage.lazy', () => ({
  ReviewsPageWithSuspense: () => <h1>Reviews Page</h1>,
}));

jest.mock('./pages/ReviewDetailPage.lazy', () => ({
  ReviewDetailPageWithSuspense: () => <h1>Review Detail Page</h1>,
}));

import { App } from './App';

// The agent-request modal has its own spec; these suites mock fetch with other shapes.
jest.mock('@/ui/pages/vault/VaultRequestModal', () => ({ VaultRequestModal: () => null }));

// Mock all the hooks and components that App depends on
jest.mock('./hooks/useProjectSelection', () => ({
  ProjectSelectionProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useSelectedProject: () => ({
    selectedProjectId: null,
    selectedProject: null,
    projects: [],
    projectsLoading: false,
    projectsError: null,
    refetchProjects: jest.fn(),
    setSelectedProjectId: jest.fn(),
  }),
}));

jest.mock('./hooks/use-toast', () => ({
  useToast: () => ({ toasts: [], toast: jest.fn(), dismiss: jest.fn() }),
}));

jest.mock('./lib/preflight', () => ({
  fetchPreflightChecks: jest.fn().mockResolvedValue({
    overall: 'pass',
    checks: [],
    providers: [],
    timestamp: new Date().toISOString(),
  }),
}));

function renderAt(queryClient: QueryClient, initialEntry: string) {
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('App startup routing', () => {
  let queryClient: QueryClient;
  let runtimeMode: 'main' | 'normal';

  beforeEach(() => {
    runtimeMode = 'normal';
    queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
        },
      },
    });

    // Mock fetch for settings and other API calls
    global.fetch = jest.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url.startsWith('/api/workspaces')) {
        return Promise.resolve({ ok: true, json: async () => [] } as Response);
      }

      if (url.startsWith('/api/projects')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ items: [], total: 0, limit: 100, offset: 0 }),
        } as Response);
      }

      if (url.startsWith('/api/settings')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({}),
        } as Response);
      }

      if (url.startsWith('/api/preflight')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            overall: 'pass',
            checks: [],
            providers: [],
            timestamp: new Date().toISOString(),
          }),
        } as Response);
      }

      if (url.startsWith('/api/runtime')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            mode: runtimeMode,
            version: '1.0.0',
            integrationAdmission: { allowed: true, reason: null },
          }),
        } as Response);
      }

      if (url.startsWith('/api/integrations/connections')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            items: [
              { provider: 'clickup', connected: false, generation: null, updatedAt: null },
              { provider: 'jira', connected: false, generation: null, updatedAt: null },
            ],
          }),
        } as Response);
      }

      return Promise.resolve({
        ok: true,
        json: async () => ({}),
      } as Response);
    }) as jest.Mock;
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it.each(['/', '/projects/', '/Projects'])(
    'opens %s on Projects without first-run or mode-selection prompts',
    async (path) => {
      renderAt(queryClient, path);
      await waitFor(() => {
        expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Projects');
        expect(screen.getByRole('link', { name: 'Projects', current: 'page' })).toBeInTheDocument();
        expect(screen.getByRole('textbox', { name: 'Search projects' })).toBeInTheDocument();
      });
      expect(screen.queryByText(/choose your instance mode/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/local mode/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/cloud mode/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/welcome to devchain/i)).not.toBeInTheDocument();
    },
  );

  // App routing owns the runtime gate and the error page shown in the shell.
  it('keeps the 404 as the only top-level heading when Cloud is disabled', async () => {
    renderAt(queryClient, '/cloud?section=notifications');

    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
    expect(await screen.findByRole('heading', { level: 1 })).toHaveAccessibleName('404');
  });

  it('should keep /chat accessible in main mode', async () => {
    runtimeMode = 'main';

    renderAt(queryClient, '/Chat/');

    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Chat Page' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Chat' })).toBeInTheDocument();
  });

  it('should keep /reviews and /reviews/:id accessible in main mode', async () => {
    runtimeMode = 'main';

    const reviewsRender = renderAt(queryClient, '/reviews');

    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Reviews Page' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Reviews' })).toBeInTheDocument();

    reviewsRender.unmount();
    renderAt(queryClient, '/reviews/review-1');

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Review Detail Page' })).toBeInTheDocument();
    });
  });

  it('should render the not-found page for the retired /overview routes', async () => {
    const overviewRender = renderAt(queryClient, '/overview');

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Page Not Found' })).toBeInTheDocument();
    });

    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('404');

    overviewRender.unmount();
    renderAt(queryClient, '/overview?section=scope');

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Page Not Found' })).toBeInTheDocument();
    });
  });

  it('should keep /chat and /reviews accessible outside main mode', async () => {
    runtimeMode = 'normal';

    const chatRender = renderAt(queryClient, '/chat');

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Chat Page' })).toBeInTheDocument();
    });

    chatRender.unmount();
    renderAt(queryClient, '/reviews');

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Reviews Page' })).toBeInTheDocument();
    });
  });
});

describe('App board routes', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
        },
      },
    });
    boardPageMock.mockClear();

    global.fetch = jest.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url.startsWith('/api/projects')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ items: [], total: 0, limit: 100, offset: 0 }),
        } as Response);
      }

      if (url.startsWith('/api/settings')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({}),
        } as Response);
      }

      if (url.startsWith('/api/preflight')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            overall: 'pass',
            checks: [],
            providers: [],
            timestamp: new Date().toISOString(),
          }),
        } as Response);
      }

      if (url.startsWith('/api/runtime')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            mode: 'normal',
            version: '1.0.0',
            integrationAdmission: { allowed: true, reason: null },
          }),
        } as Response);
      }

      if (url.startsWith('/api/integrations/connections')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            items: [
              { provider: 'clickup', connected: false, generation: null, updatedAt: null },
              { provider: 'jira', connected: false, generation: null, updatedAt: null },
            ],
          }),
        } as Response);
      }

      if (url.startsWith('/api/epics/epic-1/comments')) {
        return Promise.resolve({ ok: true, json: async () => ({ items: [] }) } as Response);
      }

      if (url === '/api/epics/epic-1') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            id: 'epic-1',
            projectId: 'project-1',
            title: 'Imported Epic',
            description: null,
            statusId: 'status-1',
            version: 1,
            parentId: null,
            agentId: null,
            createdBy: null,
            tags: [],
            skillsRequired: [],
            createdAt: '2026-08-19T10:00:00.000Z',
            updatedAt: '2026-08-19T10:00:00.000Z',
          }),
        } as Response);
      }

      if (url.startsWith('/api/epics?parentId=')) {
        return Promise.resolve({ ok: true, json: async () => ({ items: [] }) } as Response);
      }

      if (url.startsWith('/api/statuses') || url.startsWith('/api/agents')) {
        return Promise.resolve({ ok: true, json: async () => ({ items: [] }) } as Response);
      }

      if (url.startsWith('/api/sessions')) {
        return Promise.resolve({ ok: true, json: async () => [] } as Response);
      }

      return Promise.resolve({
        ok: true,
        json: async () => ({}),
      } as Response);
    }) as jest.Mock;
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('renders the native Board page on /board', async () => {
    renderAt(queryClient, '/board');

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Native Board Page' })).toBeInTheDocument();
    });
  });

  it.each([
    ['/board/clickup', 'ClickUp'],
    ['/board/jira', 'Jira'],
  ])(
    'renders the external My Work page on %s without mounting the native board',
    async (path, heading) => {
      renderAt(queryClient, path);

      await waitFor(() => {
        expect(screen.getByRole('heading', { name: heading })).toBeInTheDocument();
      });
      expect(boardPageMock).not.toHaveBeenCalled();
    },
  );

  it('renders the external work-area route without mounting the native board', async () => {
    renderAt(queryClient, '/board/clickup/space-901');

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'ClickUp board' })).toBeInTheDocument();
    });
    expect(screen.getByRole('link', { name: 'Clickup' })).toHaveAttribute('href', '/board/clickup');
    expect(boardPageMock).not.toHaveBeenCalled();
  });
});
