import React from 'react';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { OperatorMcpConfig } from '@/modules/operator-mcp/operator-mcp-access.service';
import { SettingsPage } from '@/ui/pages/SettingsPage';

const mockSetSelectedWorkspaceId = jest.fn();
let mockProjectSelection: Record<string, unknown> = {};
let mockTerminalWindows: Array<{ id: string; sessionId: string }> = [];
const mockCloseWindow = jest.fn();
const mockSocketOn = jest.fn<void, [string, (frame: unknown) => void]>();
const mockToast = jest.fn();
let mockDockProps: { onSessionsChange: (sessions: unknown[]) => void } | undefined;

// Polyfill window.matchMedia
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

jest.mock('../hooks/useAppSocket', () => ({
  useAppSocket: jest.fn(),
}));

jest.mock('../lib/socket', () => ({
  getAppSocket: jest.fn(() => ({
    connected: true,
    on: mockSocketOn,
    off: jest.fn(),
    emit: jest.fn(),
  })),
  releaseAppSocket: jest.fn(),
}));

jest.mock('../terminal-windows', () => ({
  TerminalWindowsProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TerminalWindowsLayer: () => null,
  useTerminalWindowManager: () => jest.fn(),
  useTerminalWindows: () => ({
    windows: mockTerminalWindows,
    closeWindow: mockCloseWindow,
    focusedWindowId: null,
    focusWindow: jest.fn(),
    minimizeWindow: jest.fn(),
    restoreWindow: jest.fn(),
  }),
}));

jest.mock('./terminal-dock', () => ({
  TerminalDock: (props: NonNullable<typeof mockDockProps>) => {
    mockDockProps = props;
    return null;
  },
  OPEN_TERMINAL_DOCK_EVENT: 'devchain:terminal-dock:open',
  TERMINAL_SESSIONS_QUERY_KEY: ['terminal-dock', 'sessions'],
}));

jest.mock('../hooks/useProjectSelection', () => ({
  useSelectedProject: () => ({
    workspaces: [],
    selectedWorkspaceId: undefined,
    setSelectedWorkspaceId: mockSetSelectedWorkspaceId,
    selectedProjectId: null,
    selectedProject: null,
    projects: [],
    projectsLoading: false,
    projectsError: null,
    refetchProjects: jest.fn(),
    setSelectedProjectId: jest.fn(),
    ...mockProjectSelection,
  }),
}));

jest.mock('../hooks/use-toast', () => ({
  useToast: () => ({ toasts: [], toast: mockToast, dismiss: jest.fn() }),
}));

jest.mock('../lib/preflight', () => ({
  fetchPreflightChecks: jest.fn().mockResolvedValue({
    overall: 'pass',
    checks: [],
    providers: [],
    timestamp: new Date().toISOString(),
  }),
}));

jest.mock('./cloud/CloudStatusIndicator', () => ({
  CloudStatusIndicator: () => null,
}));

jest.mock('@/ui/components/ThemeSelect', () => ({
  ThemeSelect: () => null,
  getStoredTheme: () => 'ocean',
}));

jest.mock('./shared', () => ({
  ToastHost: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  Breadcrumbs: () => null,
  EpicSearchInput: () => null,
}));

jest.mock('./shared/AutoCompactEnableModal', () => ({
  AutoCompactEnableModal: () => null,
}));

jest.mock('../pages/ReviewsPage.lazy', () => ({
  preloadReviewsPage: jest.fn(),
}));

jest.mock('../hooks/useBreadcrumbs', () => ({
  BreadcrumbsProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useBreadcrumbs: () => ({ items: [] }),
}));

jest.mock('../hooks/useRuntime', () => ({
  useRuntimeSync: jest.fn(),
  useRuntime: () => ({ cloudUiEnabled: true }),
}));

import { Layout } from './Layout';
import { holdRollback } from '../lib/rollback-holds';

// The agent-request modal has its own spec; these suites mock fetch with other shapes.
jest.mock('@/ui/pages/vault/VaultRequestModal', () => ({ VaultRequestModal: () => null }));

const pendingHelpersUrl = '/api/operator-mcp/helpers/pending';

function renderLayout(
  initialPath: string,
  fetchOperatorMcp?: typeof fetch,
  content: React.ReactNode = <div>page content</div>,
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  global.fetch = jest.fn(async (input, init) => {
    if (String(input).startsWith('/api/operator-mcp/') && fetchOperatorMcp) {
      return fetchOperatorMcp(input, init);
    }
    return {
      ok: true,
      json: async () => (input === pendingHelpersUrl ? [] : {}),
    } as Response;
  });

  const tree = () => (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialPath]}>
        <Layout>{content}</Layout>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(tree());
  return { ...view, rerenderLayout: () => view.rerender(tree()) };
}

describe('Operator MCP helper approvals', () => {
  const pendingId = 'c65e5fe4-a00d-403b-bdad-7a4ec8fe2cb9';
  const receiveHelperFrame = (type: string) => {
    act(() => {
      for (const [event, listener] of mockSocketOn.mock.calls) {
        if (event === 'message') listener({ topic: 'operator-helpers', type, payload: {} });
      }
    });
  };

  it.each([
    ['Approve', 'approve', 204],
    ['Deny', 'deny', 204],
    ['Approve', 'approve', 409],
  ] as const)(
    'handles %s (%s) with HTTP %d after a socket update',
    async (button, action, status) => {
      mockSocketOn.mockClear();
      mockToast.mockClear();
      const now = Date.now();
      const request = {
        pendingId,
        label: 'Build workstation',
        clientIp: '192.0.2.42',
        createdAt: now,
        expiresAt: now + 60_000,
        safetyCode: '845 317',
      };
      let pending: (typeof request)[] = [];
      const fetchHelpers = jest.fn(async (_input, init) => {
        if (init?.method === 'POST') {
          pending = [];
          return { ok: status === 204, status, json: async () => ({}) } as Response;
        }
        return { ok: true, json: async () => pending } as Response;
      });
      renderLayout('/projects', fetchHelpers);
      await waitFor(() =>
        expect(fetchHelpers).toHaveBeenCalledWith(pendingHelpersUrl, expect.anything()),
      );
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

      pending = [request];
      receiveHelperFrame('pending');

      const dialog = within(
        await screen.findByRole('dialog', { name: 'Approve Operator MCP helper?' }),
      );
      expect(dialog.getByText('Label reported by the machine')).toBeVisible();
      expect(dialog.getByText(request.label)).toBeVisible();
      expect(dialog.getByText(request.clientIp)).toBeVisible();
      expect(dialog.getByText(request.safetyCode)).toBeVisible();
      expect(dialog.getByText(new Date(now).toLocaleString())).toHaveAttribute(
        'datetime',
        new Date(now).toISOString(),
      );
      expect(
        dialog.getByText(
          'This helper gets Operator MCP access to every project on home and its VMs.',
        ),
      ).toBeVisible();

      fireEvent.click(dialog.getByRole('button', { name: button }));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(fetchHelpers).toHaveBeenCalledWith(`${pendingHelpersUrl}/${pendingId}/${action}`, {
        method: 'POST',
      });
      if (status === 409) expect(mockToast).toHaveBeenCalledWith({ title: 'Already decided' });
    },
  );

  // Layout owns socket updates and dismissal, while Settings owns the resume switch.
  it('updates the approved helpers list when another browser resolves or revokes access', async () => {
    mockSocketOn.mockClear();
    const config: OperatorMcpConfig = {
      localEnabled: true,
      remoteEnabled: false,
      confirmDestructive: true,
      hasToken: false,
      tokenCreatedAt: null,
      claimedHost: false,
      publicEnabled: false,
      tokenAccessEnabled: false,
      publicStoppedAt: null,
      publicAllowlist: [],
      publicLastConnection: null,
      hasPublicLink: false,
      hasApprovedHelpers: false,
      publicEnableBlocker: null,
      publicStatus: 'off',
      publicUrlBase: null,
      publicVersion: null,
      publicProgressSupported: false,
      publicFallbackSupported: null,
      publicPublishState: 'pending',
      publicVmStatuses: [],
    };
    const helper = {
      kid: '1a2b3c4d'.repeat(4),
      label: 'Build workstation',
      approvedAt: '2026-02-01T10:20:30.000Z',
      lastSeenAt: '2026-02-02T10:20:30.000Z',
    };
    let approved: (typeof helper)[] = [];
    const now = Date.now();
    const request = {
      pendingId,
      label: helper.label,
      safetyCode: '845 317',
      createdAt: now,
      expiresAt: now + 60_000,
    };
    let pending = [request];
    renderLayout(
      '/settings?section=system&tab=operator-mcp&mcp=public',
      async (input) =>
        ({
          ok: true,
          json: async () => {
            if (input === '/api/operator-mcp/config')
              return { ...config, hasApprovedHelpers: approved.length > 0 };
            if (input === pendingHelpersUrl) return pending;
            if (input === '/api/operator-mcp/helpers') return approved;
            return [];
          },
        }) as Response,
      <SettingsPage />,
    );
    fireEvent.keyDown(await screen.findByRole('dialog'), { key: 'Escape' });
    const disclosure = await screen.findByRole('button', {
      name: /End-to-end encrypted access.*1 pending request/,
    });
    expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    const toggle = screen.getByRole('switch', { name: 'Public access' });
    expect(toggle).not.toBeChecked();
    fireEvent.click(disclosure);
    expect(await screen.findByText(request.safetyCode)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
    expect(screen.getByText('No approved helpers.')).toBeVisible();
    pending = [];
    approved = [helper];
    receiveHelperFrame('resolved');
    expect(await screen.findByText(helper.label)).toBeVisible();
    await waitFor(() => expect(toggle).toHaveAccessibleDescription(/resume encrypted access only/));
    expect(disclosure).not.toHaveAccessibleName(/pending request/);
    expect(screen.queryByText(request.safetyCode)).not.toBeInTheDocument();
    approved = [];
    receiveHelperFrame('revoked');
    await waitFor(() => expect(toggle).toHaveAccessibleDescription(/create a public link/));
    expect(await screen.findByText('No approved helpers.')).toBeVisible();
    expect(screen.queryByText(helper.label)).not.toBeInTheDocument();
  });
});

describe('Layout nav-item active state', () => {
  beforeEach(() => {
    mockProjectSelection = {};
    mockSetSelectedWorkspaceId.mockReset();
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it.each([
    { route: '/cloud?section=notifications', active: true },
    { route: '/cloud?section=account', active: false },
  ] as const)('Notifications active=$active on $route', async ({ route, active }) => {
    renderLayout(route);
    await waitFor(() =>
      expect(
        screen.getByRole('link', { name: /notifications/i }).getAttribute('aria-current') ===
          'page',
      ).toBe(active),
    );
  });

  it.each([
    { route: '/cloud?section=notifications', active: false },
    { route: '/cloud', active: true },
  ] as const)('Cloud active=$active on $route', async ({ route, active }) => {
    renderLayout(route);
    fireEvent.click(screen.getByRole('button', { name: /^system/i }));
    await waitFor(() => {
      const link = screen.getAllByRole('link').find((el) => el.getAttribute('title') === 'Cloud');
      expect(link).toBeDefined();
      expect(link?.getAttribute('aria-current') === 'page').toBe(active);
    });
  });

  it('marks Projects nav item active when on /projects (pathname-only regression)', async () => {
    renderLayout('/projects');

    await waitFor(() => {
      // Use exact name to avoid matching "No projects yet? Create one" link
      const projectsLink = screen.getByRole('link', { name: 'Projects' });
      expect(projectsLink).toHaveAttribute('aria-current', 'page');
    });
  });
});

describe('Layout workspace switcher', () => {
  beforeEach(() => {
    mockSetSelectedWorkspaceId.mockReset();
    mockProjectSelection = {
      workspaces: [
        {
          id: 'workspace-alpha',
          name: 'Alpha',
          isDefault: true,
          position: 0,
          projectCount: 1,
          deviceGrantCount: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'workspace-archive',
          name: 'Archive',
          isDefault: false,
          position: 1,
          projectCount: 1,
          deviceGrantCount: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      selectedWorkspaceId: 'workspace-alpha',
    };
  });

  afterEach(() => {
    mockProjectSelection = {};
    jest.clearAllMocks();
  });

  it('selects a workspace while preserving the current route', async () => {
    const user = userEvent.setup();
    renderLayout('/board');

    await user.click(screen.getByRole('button', { name: 'Switch to workspace Archive' }));

    expect(mockSetSelectedWorkspaceId).toHaveBeenCalledWith('workspace-archive');
    expect(screen.getByRole('link', { name: /board/i })).toHaveAttribute('aria-current', 'page');
  });
});

// The dock stub hands Layout its lists; the collapsed-dock case gets the last list from Layout itself.
describe('Layout floating windows during a rollback', () => {
  afterEach(() => {
    mockProjectSelection = {};
    mockTerminalWindows = [];
    mockDockProps = undefined;
    jest.clearAllMocks();
  });

  it.each([
    { outcome: 'succeeds', running: ['rolled-back'], closed: false },
    { outcome: 'fails', running: [], closed: true },
    { outcome: 'fails after the user left the project', running: [], closed: false, leave: true },
  ])(
    'keeps the window of a session open during its rollback and applies a fresh list when it $outcome',
    async ({ running, closed, leave }) => {
      mockProjectSelection = { selectedProjectId: 'project-a' };
      mockTerminalWindows = [
        { id: 'rolled-back-window', sessionId: 'rolled-back' },
        { id: 'other-window', sessionId: 'other' },
      ];
      const { rerenderLayout } = renderLayout('/chat');
      let respond!: () => void;
      const sessionsFetch = jest.fn(
        () =>
          new Promise((resolve) => {
            respond = () =>
              resolve({
                ok: true,
                json: async () => running.map((id) => ({ id, status: 'running' })),
              });
          }),
      );
      global.fetch = jest.fn(async (input: RequestInfo | URL) =>
        /\/api\/sessions\?projectId=project-a$/.test(String(input))
          ? sessionsFetch()
          : { ok: true, json: async () => ({}) },
      ) as jest.Mock;
      const otherCloses = () => mockCloseWindow.mock.calls.filter(([id]) => id === 'other-window');
      const release = holdRollback('rolled-back');

      // A poll while the server copies the save point: the row is stopped.
      act(() => mockDockProps!.onSessionsChange([]));
      expect(otherCloses()).toHaveLength(1);
      expect(mockCloseWindow).not.toHaveBeenCalledWith('rolled-back-window');

      act(() => release());
      await waitFor(() => expect(sessionsFetch).toHaveBeenCalledTimes(1));
      // The dock sends its cached list from the stopped state again before the fresh list.
      act(() => mockDockProps!.onSessionsChange([]));
      expect(otherCloses()).toHaveLength(2);
      expect(mockCloseWindow).not.toHaveBeenCalledWith('rolled-back-window');

      if (leave) {
        mockProjectSelection = { selectedProjectId: 'project-b' };
        rerenderLayout();
      }
      await act(async () => respond());
      // The fresh list also lacks the other session, so a third close marks it as applied.
      if (leave) {
        await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
        expect(otherCloses()).toHaveLength(2);
      } else {
        await waitFor(() => expect(otherCloses()).toHaveLength(3));
      }
      expect(mockCloseWindow.mock.calls.some(([id]) => id === 'rolled-back-window')).toBe(closed);
    },
  );
});
