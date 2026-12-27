import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { HeaderTrackSwitcher } from './shared/HeaderTrackSwitcher';
import { Layout } from './Layout';
import { RuntimeProvider } from '../hooks/useRuntime';
import userEvent from '@testing-library/user-event';

// The agent-request modal has its own spec; these suites mock fetch with other shapes.
jest.mock('@/ui/pages/vault/VaultRequestModal', () => ({ VaultRequestModal: () => null }));
// Layer: UI component unit. Mocking project selection and the activity hook is the cheapest
// reliable proof that Layout owns the wiring without duplicating the hook's event matrix.
const useSelectedProjectMock = jest.fn();
const mockUseProjectActivityReporter = jest.fn();
let cloudUiEnabled = false;

jest.mock('../hooks/useProjectSelection', () => ({
  useSelectedProject: () => useSelectedProjectMock(),
}));

jest.mock('../hooks/useProjectActivityReporter', () => ({
  useProjectActivityReporter: (projectId: string | null | undefined) =>
    mockUseProjectActivityReporter(projectId),
}));

jest.mock('../hooks/use-toast', () => ({
  useToast: () => ({ toast: jest.fn(), toasts: [], dismiss: jest.fn() }),
}));

jest.mock('./shared', () => ({
  ...jest.requireActual('./shared/Breadcrumbs'),
  ToastHost: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ...jest.requireActual('./shared/EpicSearchInput'),
}));

jest.mock('../hooks/useAppSocket', () => ({
  useAppSocket: () => ({}) as never,
}));

jest.mock('../terminal-windows', () => ({
  TerminalWindowsProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TerminalWindowsLayer: () => <div data-testid="terminal-layer" />,
  useTerminalWindowManager: () => jest.fn(),
  useLowerTerminalWindows: jest.fn(),
  useTerminalWindows: () => ({
    windows: [],
    closeWindow: jest.fn(),
    focusedWindowId: null,
    focusWindow: jest.fn(),
    minimizeWindow: jest.fn(),
    restoreWindow: jest.fn(),
  }),
}));

jest.mock('./terminal-dock', () => ({
  TerminalDock: () => <div data-testid="terminal-dock" />,
  OPEN_TERMINAL_DOCK_EVENT: 'devchain:terminal-dock:open',
}));

jest.mock('./cloud/CloudStatusIndicator', () => ({
  CloudStatusIndicator: () => null,
}));

jest.mock('./shared/AutoCompactEnableModal', () => ({
  AutoCompactEnableModal: () => null,
}));

jest.mock('../pages/ReviewsPage.lazy', () => ({
  preloadReviewsPage: jest.fn(),
}));

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: jest.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: jest.fn(),
    removeListener: jest.fn(),
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    dispatchEvent: jest.fn(),
  })),
});

describe('Board navigation', () => {
  async function renderLayoutAt(initialEntry: string, page = <div>Layout Test Content</div>) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const result = render(
      <QueryClientProvider client={queryClient}>
        <RuntimeProvider>
          <MemoryRouter initialEntries={[initialEntry]}>
            <Layout>{page}</Layout>
          </MemoryRouter>
        </RuntimeProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      for (let i = 0; i < 5; i++) {
        await Promise.resolve();
      }
    });

    return result;
  }

  function boardLink(): HTMLElement {
    return within(screen.getByRole('navigation', { name: 'Main navigation' })).getByRole('link', {
      name: 'Board',
    });
  }

  describe('Board sidebar active state', () => {
    beforeEach(() => {
      useSelectedProjectMock.mockReturnValue({
        projects: [{ id: 'project-1', name: 'Project One', rootPath: '/tmp/project-one' }],
        projectsLoading: false,
        projectsError: false,
        refetchProjects: jest.fn(),
        selectedProjectId: 'project-1',
        selectedProject: { id: 'project-1', name: 'Project One', rootPath: '/tmp/project-one' },
        setSelectedProjectId: jest.fn(),
      });

      global.fetch = jest.fn(async () => {
        return { ok: true, json: async () => ({}) } as Response;
      }) as jest.Mock;
    });

    afterEach(() => {
      cleanup();
      window.localStorage.clear();
    });

    it('starts collapsed, keeps a click on the toggle, and ignores the value of the old key', async () => {
      const toggle = (name: string) => screen.getByRole('button', { name });
      // Every page load wrote this key, so it does not show a choice.
      window.localStorage.setItem('devchain:sidebarCollapsed', 'false');
      const first = await renderLayoutAt('/board');
      expect(toggle('Expand sidebar')).toBeInTheDocument();

      fireEvent.click(toggle('Expand sidebar'));
      first.unmount();
      const second = await renderLayoutAt('/board');
      expect(toggle('Collapse sidebar')).toBeInTheDocument();

      fireEvent.click(toggle('Collapse sidebar'));
      second.unmount();
      await renderLayoutAt('/board');
      expect(toggle('Expand sidebar')).toBeInTheDocument();
    });

    it('opens fully on a small screen and is collapsed again on a wide one', async () => {
      let onChange: (event: { matches: boolean }) => void = () => {};
      const matchMedia = window.matchMedia;
      window.matchMedia = ((media: string) => ({
        media,
        matches: true,
        addEventListener: (_type: string, listener: typeof onChange) => {
          if (media === '(min-width: 1024px)') onChange = listener;
        },
        removeEventListener: () => {},
      })) as unknown as typeof window.matchMedia;
      try {
        await renderLayoutAt('/board');
        act(() => onChange({ matches: false }));
        expect(screen.getByRole('button', { name: 'Collapse sidebar' })).toBeInTheDocument();
        act(() => onChange({ matches: true }));
        expect(screen.getByRole('button', { name: 'Expand sidebar' })).toBeInTheDocument();
      } finally {
        cleanup();
        window.matchMedia = matchMedia;
      }
    });

    // Layout and the real portal must share a router for navigation to remove the control.
    it('mounts one Track after Project, before search, only for the contributing page', async () => {
      const triggerRef = React.createRef<HTMLButtonElement>();
      const label = 'A long feature name '.repeat(5).trim();
      const page = (
        <Routes>
          <Route
            path="/board"
            element={
              <HeaderTrackSwitcher
                triggerRef={triggerRef}
                options={[{ value: 'feature', label }]}
                value="feature"
                onValueChange={jest.fn()}
              />
            }
          />
          <Route path="/projects" element={<div>Projects page</div>} />
        </Routes>
      );
      await renderLayoutAt('/board', page);
      const header = within(screen.getByRole('banner'));
      const project = header.getByRole('combobox', { name: 'Selected project' });
      const track = screen.getByRole('combobox', { name: 'Track' });
      const search = header.getByRole('textbox', { name: 'Search epics in project' });
      expect(triggerRef.current).toBe(track);
      expect(track).toHaveAttribute('title', label);
      expect(project).toAppearBefore(track);
      expect(track).toAppearBefore(search);
      track.focus();
      await userEvent.keyboard('gp');
      expect(track).toHaveFocus();
      await userEvent.tab();
      expect(search).toHaveFocus();
      await userEvent.click(screen.getByRole('link', { name: 'Projects' }));
      expect(screen.queryByRole('combobox', { name: 'Track' })).toBeNull();
      expect(triggerRef.current).toBeNull();
    });

    it('does not fall back to inline track controls when the project is unavailable', async () => {
      useSelectedProjectMock.mockReturnValue({
        projects: [],
        selectedProjectId: null,
        selectedProject: null,
        setSelectedProjectId: jest.fn(),
      });
      await renderLayoutAt(
        '/board',
        <HeaderTrackSwitcher
          options={[{ value: 'main', label: 'Main' }]}
          value="main"
          onValueChange={jest.fn()}
        />,
      );
      expect(screen.queryByRole('combobox', { name: 'Track' })).toBeNull();
    });

    it('marks Board active and uses its label for the primary heading', async () => {
      await renderLayoutAt('/board');

      expect(boardLink()).toHaveAttribute('aria-current', 'page');
      expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Board');
    });

    it.each(['/board/clickup', '/board/clickup/space-901', '/epics/epic-1'])(
      'keeps Board active and links back to it without a primary heading on %s',
      async (path) => {
        await renderLayoutAt(path);

        expect(boardLink()).toHaveAttribute('aria-current', 'page');
        const trail = within(screen.getByRole('navigation', { name: 'Breadcrumb' }));
        expect(trail.getByRole('link', { name: 'Board' })).toHaveAttribute('href', '/board');
        expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
      },
    );

    it('lists Analytics directly after Reviews and uses its label for the primary heading', async () => {
      await renderLayoutAt('/analytics');

      const sidebar = within(screen.getByRole('navigation', { name: 'Main navigation' }));
      const names = sidebar.getAllByRole('link').map((link) => link.textContent?.trim());
      expect(names[names.indexOf('Reviews') + 1]).toBe('Analytics');
      expect(sidebar.getByRole('link', { name: 'Analytics' })).toHaveAttribute(
        'aria-current',
        'page',
      );
      expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Analytics');
    });

    it('leaves the Board item inactive outside board routes', async () => {
      await renderLayoutAt('/projects');

      expect(boardLink()).not.toHaveAttribute('aria-current');
    });
  });
});
function LocationProbe() {
  const location = useLocation();
  return (
    <div data-testid="current-location">{`${location.pathname}${location.search}${location.hash}`}</div>
  );
}

async function renderLayout(initialEntries: string[] = ['/projects']) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  const result = render(
    <QueryClientProvider client={queryClient}>
      <RuntimeProvider>
        <MemoryRouter initialEntries={initialEntries}>
          <Layout>
            <div>Layout Test Content</div>
            <LocationProbe />
          </Layout>
        </MemoryRouter>
      </RuntimeProvider>
    </QueryClientProvider>,
  );

  await act(async () => {
    for (let i = 0; i < 5; i++) {
      await Promise.resolve();
    }
  });

  // Expand the System collapsible section so Cloud/Settings links render
  const systemToggle = screen.queryByRole('button', { name: /system/i });
  if (systemToggle) {
    await userEvent.click(systemToggle);
  }

  return result;
}

describe('Cloud sidebar navigation', () => {
  beforeEach(() => {
    cloudUiEnabled = false;
    mockUseProjectActivityReporter.mockClear();
    useSelectedProjectMock.mockReturnValue({
      projects: [{ id: 'project-1', name: 'Project One', rootPath: '/tmp/project-one' }],
      projectsLoading: false,
      projectsError: false,
      refetchProjects: jest.fn(),
      selectedProjectId: 'project-1',
      selectedProject: { id: 'project-1', name: 'Project One', rootPath: '/tmp/project-one' },
      setSelectedProjectId: jest.fn(),
    });

    // Override default fetch mock with Layout-aware responses
    (global.fetch as jest.Mock).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/preflight')) {
        return {
          ok: true,
          json: async () => ({
            overall: 'pass',
            checks: [],
            providers: [],
            supportedMcpProviders: [],
          }),
        } as Response;
      }
      if (url === '/health') {
        return { ok: true, json: async () => ({ version: '1.0.0' }) } as Response;
      }
      if (url === '/api/runtime') {
        return {
          ok: true,
          json: async () => ({
            mode: 'normal',
            version: '1.0.0',
            dockerAvailable: false,
            features: { cloudUi: cloudUiEnabled },
          }),
        } as Response;
      }
      return { ok: true, json: async () => ({}) } as Response;
    });
  });

  afterEach(() => {
    window.localStorage.clear();
    cloudUiEnabled = false;
    cleanup();
  });

  it('hides Cloud and Notifications nav items when cloud UI is disabled', async () => {
    await renderLayout();
    expect(screen.queryByRole('link', { name: 'Cloud' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Notifications' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Settings' })).toBeInTheDocument();
  });

  // A mounted shell observes both the link state and the real breadcrumb on query-only changes.
  it('keeps the Cloud heading and current link in sync with the exact section', async () => {
    cloudUiEnabled = true;
    await renderLayout(['/cloud?othersection=notifications&section=remote-vm']);

    const cloud = await screen.findByRole('link', { name: 'Cloud' });
    const notifications = screen.getByRole('link', { name: 'Notifications' });
    expect(cloud).toHaveAttribute('aria-current', 'page');
    expect(notifications).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Cloud');

    await userEvent.click(notifications);

    expect(cloud).not.toHaveAttribute('aria-current');
    expect(notifications).toHaveAttribute('aria-current', 'page');
    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading).toHaveAccessibleName('Notifications');
    expect(heading).toHaveAttribute('aria-current', 'page');
  });

  // Only the mounted shell ties the real Radix menu and router to the primary heading.
  it('switches Settings destinations from the keyboard and keeps the sidebar active', async () => {
    const user = userEvent.setup();
    // The expanded sidebar has the second Preflight link.
    window.localStorage.setItem('devchain:sidebarExpanded', 'true');
    await renderLayout(['/settings?section=system&tab=operator-mcp&mcp=public&keep=1#focus']);
    const trail = within(screen.getByRole('navigation', { name: 'Breadcrumb' }));
    const sidebar = within(screen.getByRole('navigation', { name: 'Main navigation' }));
    expect(sidebar.getByRole('link', { name: 'Settings', current: 'page' })).toHaveAttribute(
      'href',
      '/settings?keep=1#focus',
    );
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Operator MCP');
    const trigger = trail.getByRole('button', { name: 'Operator MCP' });
    trigger.focus();
    await user.keyboard('{ArrowDown}');
    const current = await screen.findByRole('menuitem', { current: 'page' });
    expect(current).toHaveAttribute(
      'href',
      '/settings?section=system&tab=operator-mcp&mcp=public&keep=1#focus',
    );
    expect(screen.getAllByRole('menuitem')).toHaveLength(10);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(trigger).toHaveFocus());
    await user.keyboard('{Enter}');
    await waitFor(() =>
      expect(screen.getByRole('menuitem', { name: 'Operator MCP' })).toHaveFocus(),
    );
    await user.keyboard('{Enter}');
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.getByTestId('current-location').textContent).toBe(
      '/settings?section=system&tab=operator-mcp&mcp=public&keep=1#focus',
    );
    await user.keyboard('{Enter}');
    await waitFor(() =>
      expect(screen.getByRole('menuitem', { name: 'Operator MCP' })).toHaveFocus(),
    );
    await user.keyboard('{ArrowDown}');
    const checks = screen.getByRole('menuitem', { name: 'Checks' });
    await waitFor(() => expect(checks).toHaveFocus());
    await user.keyboard('{Enter}');
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Checks');
    expect(screen.getByTestId('current-location').textContent).toBe(
      '/settings?section=system&keep=1#focus',
    );
    expect(screen.getAllByRole('link', { name: /Preflight/ })).toHaveLength(2);
    await user.click(trail.getByRole('link', { name: 'Settings' }));
    expect(screen.getByTestId('current-location').textContent).toBe('/settings?keep=1#focus');
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Settings');
    expect(trail.queryByRole('button')).toBeNull();
  });

  it('mounts the plugin policy hint outside the heading only on Plugins', async () => {
    await renderLayout(['/plugins']);
    const hint = 'Policy changes don’t install plugins.';
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Plugins');
    expect(screen.getByText(hint)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('link', { name: 'Projects' }));
    expect(screen.queryByText(hint)).not.toBeInTheDocument();
  });

  it('mounts the activity reporter with the effective selected project', async () => {
    await renderLayout();

    expect(mockUseProjectActivityReporter).toHaveBeenCalledWith('project-1');
  });

  it('shows Cloud and Notifications nav items when Cloud UI is enabled', async () => {
    cloudUiEnabled = true;

    await renderLayout(['/Cloud/?section=notifications']);

    expect(await screen.findByRole('link', { name: 'Cloud' })).not.toHaveAttribute('aria-current');
    expect(
      screen.getByRole('link', { name: 'Notifications', current: 'page' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Notifications');
    expect(screen.getByRole('link', { name: 'Cloud' })).toHaveAttribute('href', '/cloud');
    expect(screen.getByRole('link', { name: 'Settings' })).toBeInTheDocument();
  });

  it.each([
    ['l', '/cloud'],
    ['n', '/cloud?section=notifications'],
  ])(
    'keyboard shortcut g %s navigates to %s when Cloud UI is enabled',
    async (key, destination) => {
      cloudUiEnabled = true;

      await renderLayout(['/projects']);

      fireEvent.keyDown(document, { key: 'g', code: 'KeyG' });
      fireEvent.keyDown(document, { key, code: key === 'l' ? 'KeyL' : 'KeyN' });

      expect(screen.getByTestId('current-location').textContent).toBe(destination);
    },
  );

  it('keyboard shortcut g l is ignored when Cloud UI is disabled', async () => {
    await renderLayout(['/projects']);

    await userEvent.keyboard('g');
    await userEvent.keyboard('l');

    expect(screen.getByTestId('current-location')).toHaveTextContent('/projects');
  });
});
