import { operatorMcpConfigKey, operatorMcpPublicLinkKey } from '@/ui/lib/operator-mcp';
import { QueryClient, QueryClientProvider, type QueryKey } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import type { OperatorMcpConfig } from '@/modules/operator-mcp/operator-mcp-access.service';
import { SettingsPage } from './SettingsPage';

const toastSpy = jest.fn();
const useSelectedProjectMock = jest.fn();
let canUseIntegrations = true;

jest.mock('@/ui/hooks/useIntegrationAvailability', () => ({
  useIntegrationAvailability: () => ({
    canUseIntegrations,
    runtimeResolved: true,
    reason: null,
  }),
}));

jest.mock('@/ui/hooks/useProjectSelection', () => ({
  useSelectedProject: () => useSelectedProjectMock(),
}));

jest.mock('@/ui/hooks/use-toast', () => ({
  useToast: () => ({ toast: toastSpy }),
}));

jest.mock('@/ui/components/ui/select', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require('react');
  let currentTriggerId: string | undefined;

  interface SelectTriggerProps {
    id?: string;
    children: React.ReactNode;
  }

  interface SelectContentProps {
    children: React.ReactNode;
  }

  interface SelectItemProps {
    value: string;
    children: React.ReactNode;
  }

  interface SelectProps {
    value: string;
    onValueChange?: (value: string) => void;
    children: React.ReactNode;
  }

  interface SelectValueProps {
    placeholder?: string;
  }

  const SelectTrigger = ({ id, children }: SelectTriggerProps) => {
    currentTriggerId = id;
    return <>{children}</>;
  };

  const SelectContent = ({ children }: SelectContentProps) => <>{children}</>;

  const SelectItem = ({ value, children }: SelectItemProps) => (
    <option value={value}>{children}</option>
  );
  (SelectItem as { __SELECT_ITEM?: boolean }).__SELECT_ITEM = true;

  const collectOptions = (nodes: React.ReactNode): React.ReactNode[] => {
    const options: React.ReactNode[] = [];
    React.Children.forEach(nodes, (child: React.ReactElement) => {
      if (!child) return;
      if (child.type === SelectTrigger && child.props?.id) {
        currentTriggerId = child.props.id;
      }
      if (child.type === SelectContent) {
        options.push(...collectOptions(child.props.children));
      } else if (child.type && (child.type as { __SELECT_ITEM?: boolean }).__SELECT_ITEM) {
        options.push(
          <option key={child.props.value} value={child.props.value}>
            {child.props.children}
          </option>,
        );
      }
    });
    return options;
  };

  const Select = ({ value, onValueChange, children }: SelectProps) => {
    const options = collectOptions(children);
    const element = (
      <select
        id={currentTriggerId}
        value={value}
        onChange={(event) => onValueChange?.(event.target.value)}
      >
        {options}
      </select>
    );
    currentTriggerId = undefined;
    return element;
  };

  const SelectValue = ({ placeholder }: SelectValueProps) => <>{placeholder}</>;

  return { Select, SelectTrigger, SelectContent, SelectItem, SelectValue };
});

beforeAll(() => {
  // JSDOM does not implement scrollIntoView
  if (!HTMLElement.prototype.scrollIntoView) {
    HTMLElement.prototype.scrollIntoView = () => {};
  }
});

/** Helper: minimal fetch mock that returns safe defaults for all API routes. */
function createBaseFetchMock(overrides?: {
  settings?: Record<string, unknown>;
  prompts?: { items: { id: string; title: string }[] };
  preflight?: () => Promise<Response>;
  createToken?: () => Promise<Response>;
  enablePublic?: () => Promise<Response>;
  operatorMcpConfig?: Partial<OperatorMcpConfig>;
  publicLink?: (method?: string) => Promise<Response>;
}) {
  const settings = overrides?.settings ?? {};
  const prompts = overrides?.prompts ?? { items: [], total: 0, limit: 0, offset: 0 };

  return jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();

    if (url.startsWith('/api/settings') && (!init || !init.method || init.method === 'GET')) {
      return { ok: true, json: async () => settings } as Response;
    }
    if (url.startsWith('/api/prompts')) {
      return { ok: true, json: async () => prompts } as Response;
    }
    if (url === '/api/integrations/connections/directory') {
      return {
        ok: true,
        json: async () => ({
          items: [
            {
              project: { id: 'project-1', name: 'Demo Project' },
              workspace: { id: 'workspace-1', name: 'Main' },
              provider: 'clickup',
              configured: false,
              updatedAt: null,
              subtaskSyncEnabled: false,
              hasMigratedSharedOrigin: false,
            },
            {
              project: { id: 'project-1', name: 'Demo Project' },
              workspace: { id: 'workspace-1', name: 'Main' },
              provider: 'jira',
              configured: false,
              updatedAt: null,
              subtaskSyncEnabled: false,
              hasMigratedSharedOrigin: false,
            },
          ],
          unassignedConnections: [],
          truncated: false,
        }),
      } as Response;
    }
    if (url.startsWith('/api/integrations/connections')) {
      return {
        ok: true,
        json: async () => ({
          items: [
            { provider: 'clickup', connected: false, generation: null, updatedAt: null },
            { provider: 'jira', connected: false, generation: null, updatedAt: null },
          ],
        }),
      } as Response;
    }
    if (url.startsWith('/api/preflight')) {
      if (overrides?.preflight) return overrides.preflight();
      return {
        ok: true,
        json: async () => ({
          overall: 'pass',
          checks: [],
          providers: [],
          timestamp: new Date().toISOString(),
        }),
      } as Response;
    }
    if (
      url === '/api/operator-mcp/enable-public' &&
      init?.method === 'POST' &&
      overrides?.enablePublic
    ) {
      return overrides.enablePublic();
    }
    if (url === '/api/operator-mcp/config') {
      const config: OperatorMcpConfig = {
        localEnabled: true,
        remoteEnabled: false,
        confirmDestructive: true,
        codeReadingEnabled: true,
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
        ...overrides?.operatorMcpConfig,
      };
      return { ok: true, json: async () => config } as Response;
    }
    if (url === '/api/operator-mcp/helpers' || url === '/api/operator-mcp/helpers/pending') {
      return { ok: true, json: async () => [] } as Response;
    }
    if (url === '/api/operator-mcp/token' && init?.method === 'POST' && overrides?.createToken) {
      return overrides.createToken();
    }
    if (url === '/api/operator-mcp/public-link' && overrides?.publicLink) {
      return overrides.publicLink(init?.method);
    }
    if (url === '/api/debug/metrics') {
      return {
        ok: true,
        json: async () => ({
          timestamp: new Date().toISOString(),
          process: {
            pid: 1,
            memory: { rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 },
            eventLoopDelay: null,
            listeners: {},
          },
          caches: {
            aggregate: {
              entries: 0,
              bytesEstimated: 0,
              hits: 0,
              misses: 0,
              hitRate: 0,
              providersFailed: 0,
            },
          },
          frameBuffers: { sessions: 0, totalFrames: 0, bytesEstimated: 0 },
          pty: { activeSessions: 0 },
          sockets: { connectedClients: 0 },
        }),
      } as Response;
    }
    if (url === '/api/settings' && init?.method === 'PUT') {
      const payload = init.body ? JSON.parse(init.body.toString()) : {};
      return { ok: true, json: async () => ({ ...settings, ...payload }) } as Response;
    }
    return { ok: true, json: async () => ({}) } as Response;
  });
}

/** A fetch answer that the test sends later with `respond`. */
function pendingResponse() {
  let respond!: (response: Response) => void;
  const promise = new Promise<Response>((resolve) => {
    respond = resolve;
  });
  return { promise, respond };
}

async function invalidate(client: QueryClient, queryKey: QueryKey) {
  await act(async () => {
    await client.invalidateQueries({ queryKey });
  });
}

function expectNoCachedToken(client: QueryClient, token: string) {
  expect(
    JSON.stringify(
      client
        .getQueryCache()
        .getAll()
        .map((query) => query.state),
    ),
  ).not.toContain(token);
  expect(
    JSON.stringify(
      client
        .getMutationCache()
        .getAll()
        .map((mutation) => mutation.state),
    ),
  ).not.toContain(token);
}

function createWrapper(initialEntries: string[] = ['/settings']) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });

  let navigate: ReturnType<typeof useNavigate>;
  let location: ReturnType<typeof useLocation>;
  function HistoryProbe() {
    navigate = useNavigate();
    location = useLocation();
    return null;
  }

  const Wrapper = ({ children }: { children: React.ReactNode }) => (
    <MemoryRouter initialEntries={initialEntries}>
      <HistoryProbe />
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </MemoryRouter>
  );

  async function go(to: string | number) {
    await act(async () => {
      if (typeof to === 'number') await navigate(to);
      else await navigate(to);
    });
  }
  return { Wrapper, queryClient, go, current: () => location };
}

// ---------------------------------------------------------------------------
// Sub-navigation tests
// ---------------------------------------------------------------------------

describe('SettingsPage sub-navigation', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    canUseIntegrations = true;
    useSelectedProjectMock.mockReturnValue({
      selectedProjectId: null,
      selectedProject: null,
      projects: [],
      projectsLoading: false,
      projectsError: false,
      refetchProjects: jest.fn(),
      setSelectedProjectId: jest.fn(),
    });
    global.fetch = createBaseFetchMock() as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    toastSpy.mockReset();
  });

  it.each([
    { route: '/settings?section=general', text: /Initial Session Prompt/i },
    { route: '/settings?section=terminal', text: /Terminal Settings/i },
    { route: '/settings?section=integrations', text: /Demo Project/i },
  ])('renders section for $route', async ({ route, text }) => {
    const { Wrapper } = createWrapper([route]);
    await act(async () => {
      render(
        <Wrapper>
          <SettingsPage />
        </Wrapper>,
      );
    });
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it('renders no cached integration UI or request when runtime access is unavailable', async () => {
    canUseIntegrations = false;
    const { Wrapper, queryClient } = createWrapper(['/settings?section=integrations']);
    queryClient.setQueryData(['integration-connections', 'directory'], {
      items: [
        {
          project: { id: 'project-1', name: 'Demo Project' },
          workspace: { id: 'workspace-1', name: 'Main' },
          provider: 'clickup',
          configured: true,
          updatedAt: null,
          subtaskSyncEnabled: false,
          hasMigratedSharedOrigin: false,
        },
      ],
      unassignedConnections: [],
      truncated: false,
    });

    render(
      <Wrapper>
        <SettingsPage />
      </Wrapper>,
    );

    expect(await screen.findByText('Integrations unavailable')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Demo Project' })).not.toBeInTheDocument();
    expect(
      (global.fetch as jest.Mock).mock.calls.some(([input]) =>
        String(input).startsWith('/api/integrations'),
      ),
    ).toBe(false);
  });

  // The rendered links and fetch boundary expose both route selection and idle reads.
  it('opens the index without loading sections and navigates to Events', async () => {
    const user = userEvent.setup();
    const { Wrapper, current, go } = createWrapper([
      '/settings?other=1&tab=memory&mcp=public#keep',
    ]);
    render(<SettingsPage />, { wrapper: Wrapper });
    const index = within(screen.getByRole('navigation', { name: 'Settings navigation' }));
    for (const [group, names] of [
      ['System', ['Operator MCP', 'Checks', 'Memory']],
      ['Sessions', ['General', 'Terminal', 'Skills']],
      ['Communication', ['Messaging', 'Events']],
      ['Access & integrations', ['Integrations', 'Vault']],
    ] as const) {
      const links = within(index.getByRole('region', { name: group })).getAllByRole('link');
      expect(links).toHaveLength(names.length);
      names.forEach((name, position) => expect(links[position]).toHaveAccessibleName(name));
    }
    expect(global.fetch).not.toHaveBeenCalled();
    await user.click(index.getByRole('link', { name: 'Events' }));
    expect(await screen.findByText(/Epic Assigned message/i)).toBeInTheDocument();
    expect(current()).toMatchObject({ search: '?other=1&section=events', hash: '#keep' });
    await go(-1);
    expect(screen.getByRole('navigation', { name: 'Settings navigation' })).toBeVisible();
  });

  // Real router entries distinguish corrections from pushes and preserve missing defaults.
  it.each<[string, string, string | RegExp, string]>([
    [
      'section=unknown&tab=memory&mcp=public',
      'section=general',
      /Initial Session Prompt/i,
      '/api/settings',
    ],
    ['section=system', 'section=system', 'Overall Status: PASS', '/api/preflight'],
    [
      'section=system&tab=checks',
      'section=system&tab=checks',
      'Overall Status: PASS',
      '/api/preflight',
    ],
    [
      'section=system&tab=unknown&mcp=public',
      'section=system&tab=checks',
      'Overall Status: PASS',
      '/api/preflight',
    ],
    [
      'section=system&tab=operator-mcp',
      'section=system&tab=operator-mcp',
      'Local access',
      '/api/operator-mcp/config',
    ],
    [
      'section=system&tab=operator-mcp&mcp=unknown',
      'section=system&tab=operator-mcp&mcp=local',
      'Local access',
      '/api/operator-mcp/config',
    ],
    [
      'section=system&tab=memory',
      'section=system&tab=memory',
      'Memory & Caches',
      '/api/debug/metrics',
    ],
  ])(
    'resolves %s without an extra history entry',
    async (search, expected, content, activeEndpoint) => {
      const fetchMock = createBaseFetchMock();
      global.fetch = fetchMock;
      const { Wrapper, current, go } = createWrapper([
        '/settings',
        `/settings?keep=1&${search}#hash`,
      ]);
      render(<SettingsPage />, { wrapper: Wrapper });
      if (content === 'Local access')
        expect(await screen.findByRole('switch', { name: content })).toBeVisible();
      else expect(await screen.findByText(content)).toBeVisible();
      expect(current()).toMatchObject({ search: `?keep=1&${expected}`, hash: '#hash' });
      const endpoints = [
        '/api/settings',
        '/api/preflight',
        '/api/operator-mcp/config',
        '/api/debug/metrics',
      ];
      const calledEndpoints = fetchMock.mock.calls.map(([url]) => url);
      expect(endpoints.filter((url) => calledEndpoints.includes(url))).toEqual([activeEndpoint]);
      await go(-1);
      expect(current().search).toBe('');
    },
  );

  it.each([true, false])(
    'keeps Manage providers available when preflight succeeds: %s',
    async (ok) => {
      const { promise: pending, respond } = pendingResponse();
      global.fetch = createBaseFetchMock({ preflight: () => pending });
      const { Wrapper, queryClient } = createWrapper(['/settings?section=system']);
      render(<SettingsPage />, { wrapper: Wrapper });

      expect(await screen.findByText('Running preflight checks...')).toBeVisible();
      expect(screen.getByRole('link', { name: 'Manage providers' })).toHaveAttribute(
        'href',
        '/providers',
      );
      respond({
        ok,
        json: async () => ({
          overall: 'pass',
          checks: [],
          providers: [],
          timestamp: new Date().toISOString(),
        }),
      } as Response);
      await waitFor(() =>
        expect(queryClient.getQueryState(['preflight', 'global'])?.status).toBe(
          ok ? 'success' : 'error',
        ),
      );

      expect(screen.getByRole('link', { name: 'Manage providers' })).toHaveAttribute(
        'href',
        '/providers',
      );
    },
  );

  const operator = '/settings?section=system&tab=operator-mcp';
  const publicAccess = operator + '&mcp=public';
  const checks = '/settings?section=system';

  // The action and recovery read can outlive the card that started them.
  it.each([
    ['conflict', 'before'],
    ['conflict', 'after'],
    ['lost response', 'before'],
    ['lost response', 'after'],
  ])('retains the activation %s when returning %s rejection', async (failure, timing) => {
    const user = userEvent.setup();
    const write = pendingResponse();
    const enablePublic = jest.fn(() => write.promise);
    const settings: Partial<OperatorMcpConfig> = { publicVersion: 'a'.repeat(64) };
    const stoppedAt = '2026-01-02T03:04:05.000Z';
    const conflict = failure === 'conflict';
    const secret = 'dco_private_response';
    global.fetch = createBaseFetchMock({ operatorMcpConfig: settings, enablePublic });
    const { Wrapper, queryClient, go } = createWrapper([publicAccess]);
    render(<SettingsPage />, { wrapper: Wrapper });
    await user.click(await screen.findByRole('switch', { name: 'Public access' }));
    await go(checks);
    const back = () => go(-1);
    if (timing === 'before') await back();
    Object.assign(
      settings,
      conflict
        ? { publicStoppedAt: stoppedAt }
        : {
            publicEnabled: true,
            tokenAccessEnabled: true,
            hasToken: true,
            publicStatus: 'connecting',
          },
    );
    write.respond({
      ok: false,
      status: conflict ? 409 : 502,
      json: async () => ({ message: secret, token: secret }),
    } as Response);
    await waitFor(() =>
      expect(queryClient.getQueryData(operatorMcpConfigKey)).toMatchObject(settings),
    );
    if (timing === 'after') await back();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      conflict ? /Settings changed. Review and try again/ : /Replace token/,
    );
    if (conflict) expect(screen.getByText(new Date(stoppedAt).toLocaleString())).toBeVisible();
    else expect(screen.getByRole('switch', { name: 'Public access' })).toBeChecked();
    expectNoCachedToken(queryClient, secret);
    await user.click(screen.getByRole('link', { name: 'Local access' }));
    await user.click(screen.getByRole('switch', { name: 'Local access' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(enablePublic).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Create token', 'proxy', 'POST'],
    ['Replace token', 'proxy', 'POST'],
    ['Replace token', 'public', 'POST'],
    ['Remove token', 'proxy', 'DELETE'],
  ])(
    'recovers %s from the %s controls on return to Operator MCP',
    async (label, source, method) => {
      const user = userEvent.setup();
      const write = pendingResponse();
      const secret = 'dco_secret_error';
      const settings: Partial<OperatorMcpConfig> = {
        hasToken: label !== 'Create token',
        publicEnabled: source === 'public',
        tokenAccessEnabled: source === 'public',
        publicStatus: source === 'public' ? 'connecting' : 'off',
      };
      const base = createBaseFetchMock({ operatorMcpConfig: settings });
      const tokenRequest = jest.fn(() => write.promise);
      global.fetch = (input, init) =>
        input === '/api/operator-mcp/token' ? tokenRequest() : base(input, init);
      const { Wrapper, queryClient, go } = createWrapper([
        source === 'proxy' ? operator + '&mcp=advanced' : publicAccess,
      ]);
      render(<SettingsPage />, { wrapper: Wrapper });
      await user.click(await screen.findByRole('button', { name: label }));
      if (label !== 'Create token')
        await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: label }));
      await go('/settings?section=system&tab=memory');
      const tokenCreatedAt = method === 'POST' ? '2026-01-02T03:04:05.000Z' : null;
      Object.assign(settings, { hasToken: method === 'POST', tokenCreatedAt });
      write.respond({
        ok: false,
        status: 500,
        json: async () => ({ message: secret, token: secret }),
      } as Response);
      await waitFor(() =>
        expect(queryClient.getQueryData(operatorMcpConfigKey)).toMatchObject(settings),
      );
      await go(-1);
      expect(await screen.findByRole('alert')).toHaveTextContent(
        method === 'POST' ? /Replace token/ : /token removal/,
      );
      expect(screen.queryByText(secret)).toBeNull();
      expectNoCachedToken(queryClient, secret);
      expect(tokenRequest).toHaveBeenCalledTimes(1);
      await user.click(screen.getByRole('link', { name: 'Local access' }));
      await user.click(screen.getByRole('switch', { name: 'Local access' }));
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    },
  );

  it('keeps recovery and load errors separate until a post-failure read succeeds', async () => {
    const user = userEvent.setup();
    const write = pendingResponse();
    const stale = pendingResponse();
    const retry = pendingResponse();
    const enablePublic = jest.fn(() => write.promise);
    const secret = 'dco_hidden_failure';
    const settings: Partial<OperatorMcpConfig> = { publicVersion: 'a'.repeat(64) };
    const base = createBaseFetchMock({ operatorMcpConfig: settings, enablePublic });
    const read = jest
      .fn()
      .mockImplementationOnce(() => base('/api/operator-mcp/config'))
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: async () => ({ message: secret, token: secret }),
      })
      .mockReturnValueOnce(retry.promise);
    global.fetch = (input, init) =>
      input === '/api/operator-mcp/config' ? read() : base(input, init);
    const { Wrapper, queryClient, go } = createWrapper([publicAccess]);
    render(<SettingsPage />, { wrapper: Wrapper });
    await user.click(await screen.findByRole('switch', { name: 'Public access' }));
    await go(checks);
    await go(-1);
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    write.respond({ ok: false, status: 502, json: async () => ({ message: secret }) } as Response);
    expect(await screen.findByText(/Could not load Operator MCP/)).toBeVisible();
    expect(screen.getByText(/Replace token in Advanced settings/)).toBeVisible();
    expect(screen.getAllByRole('alert')).toHaveLength(2);
    expect(screen.queryByText(/refreshed settings/)).toBeNull();
    expectNoCachedToken(queryClient, secret);
    const toggle = screen.getByRole('switch', { name: 'Public access' });
    expect(toggle).toBeDisabled();
    await user.click(screen.getByRole('link', { name: 'Advanced' }));
    expect(screen.getByRole('button', { name: 'Create token' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Retry loading settings' }));
    await act(async () => {
      stale.respond(await base('/api/operator-mcp/config'));
    });
    expect(toggle).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Create token' })).toBeDisabled();
    settings.hasToken = true;
    retry.respond(await base('/api/operator-mcp/config'));
    expect(await screen.findByRole('button', { name: 'Replace token' })).toBeEnabled();
    await user.click(screen.getByRole('link', { name: 'Public access' }));
    expect(screen.getByRole('switch', { name: 'Public access' })).toBeEnabled();
    expect(screen.getByRole('alert')).toHaveTextContent(/Replace token/);
    expect(enablePublic).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(4);
  });

  // The same render can start two writes before React disables the controls.
  it('ignores a late settings error after a newer action reports a conflict across destinations', async () => {
    const user = userEvent.setup();
    const patch = pendingResponse();
    const enable = pendingResponse();
    const base = createBaseFetchMock({
      operatorMcpConfig: { tokenAccessEnabled: true },
      enablePublic: () => enable.promise,
    });
    global.fetch = (input, init) =>
      input === '/api/operator-mcp/config' && init?.method === 'PUT'
        ? patch.promise
        : base(input, init);
    const { Wrapper, queryClient, go } = createWrapper([publicAccess]);
    render(<SettingsPage />, { wrapper: Wrapper });
    await user.click(await screen.findByRole('button', { name: 'Allowed IP addresses' }));
    await user.type(screen.getByRole('textbox', { name: 'Allowed IP addresses' }), '192.0.2.3');
    const save = screen.getByRole('button', { name: 'Save allowed addresses' });
    const cloud = screen.getByRole('switch', { name: 'Public access' });
    act(() => {
      fireEvent.click(save);
      fireEvent.click(cloud);
    });
    await waitFor(() => expect(queryClient.isMutating()).toBe(2));
    await go(checks);
    enable.respond({
      ok: false,
      status: 409,
      json: async () => ({ message: 'dco_private' }),
    } as Response);
    await waitFor(() => expect(queryClient.isMutating()).toBe(1));
    await go(-1);
    expect(await screen.findByRole('alert')).toHaveTextContent(/Settings changed/);
    patch.respond({
      ok: false,
      status: 500,
      json: async () => ({ message: 'dco_private' }),
    } as Response);
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(screen.getByRole('alert')).toHaveTextContent(/Settings changed/);
    expectNoCachedToken(queryClient, 'dco_private');
  });

  // The dialog keeps observing Home when navigation unmounts the card.
  it.each([false, true])('tracks late tokens through setup, Back pending %s', async (cancel) => {
    const user = userEvent.setup();
    const write = jest.spyOn(navigator.clipboard, 'writeText');
    const token = 'dco_once';
    const first = `dcl_${'x'.repeat(43)}`;
    const second = `dcl_${'y'.repeat(43)}`;
    const base = 'https://bridge.example.test/v1/operator-links/instance';
    const { promise, respond } = pendingResponse();
    const enablePublic = jest.fn(() => promise);
    const settings: Partial<OperatorMcpConfig> = { publicVersion: 'a'.repeat(64) };
    let link = { linkId: first, publicVersion: 'b'.repeat(64) };
    global.fetch = createBaseFetchMock({
      operatorMcpConfig: settings,
      enablePublic,
      publicLink: async () => ({ ok: true, json: async () => link }) as Response,
    });
    const { Wrapper, queryClient, go, current } = createWrapper([publicAccess]);
    render(<SettingsPage />, { wrapper: Wrapper });
    await user.click(await screen.findByRole('switch', { name: 'Public access' }));
    await go(checks);
    await go(-1);
    expect(await screen.findByRole('switch', { name: 'Public access' })).toBeDisabled();
    await go(checks);
    Object.assign(settings, {
      publicEnabled: true,
      tokenAccessEnabled: true,
      hasPublicLink: true,
      hasToken: true,
      publicStatus: 'connecting',
      publicPublishState: 'pending',
      tokenCreatedAt: '2026-01-01T00:00:00.000Z',
      publicVersion: 'b'.repeat(64),
    });
    respond({
      ok: true,
      json: async () => ({ config: { ...settings }, token, linkId: first }),
    } as Response);
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText(token)).toBeVisible();
    expect(dialog.getByText(/Connecting to DevChain Cloud/)).toBeVisible();
    expect(dialog.queryByRole('button', { name: 'Copy URL' })).toBeNull();
    write.mockRejectedValueOnce(new Error('clipboard unavailable'));
    await user.click(dialog.getByRole('button', { name: 'Copy token' }));
    expect(await dialog.findByText(/copy the token manually/)).toBeVisible();
    expect(dialog.getByText(token)).toHaveAttribute('tabindex', '0');
    await user.click(dialog.getByRole('button', { name: 'Copy token' }));
    expect(write).toHaveBeenLastCalledWith(token);
    expect(await dialog.findByText('Token copied.')).toBeVisible();
    Object.assign(settings, { publicUrlBase: base + '/', publicStatus: 'pending' });
    await invalidate(queryClient, operatorMcpConfigKey);
    expect(await dialog.findByText('Waiting for DevChain Cloud')).toBeVisible();
    expect(dialog.queryByText('Public access is ready')).toBeNull();
    Object.assign(settings, { publicStatus: 'active', publicPublishState: 'accepted' });
    await invalidate(queryClient, operatorMcpConfigKey);
    await user.click(await dialog.findByRole('button', { name: 'Reveal URL' }));
    expect(await dialog.findByText(`${base}/${first}/mcp`)).toBeVisible();
    expect(dialog.getByText('Public access is ready')).toBeVisible();
    link = { linkId: second, publicVersion: 'c'.repeat(64) };
    await invalidate(queryClient, operatorMcpPublicLinkKey);
    const url = `${base}/${second}/mcp`;
    expect(await dialog.findByText('Waiting for DevChain Cloud')).toBeVisible();
    expect(dialog.getByText(token)).toBeVisible();
    expect(dialog.queryByText(url)).toBeNull();
    expect(dialog.queryByRole('button', { name: 'Copy URL' })).toBeNull();
    expect(dialog.queryByText('Public access is ready')).toBeNull();
    settings.publicVersion = link.publicVersion;
    await invalidate(queryClient, operatorMcpConfigKey);
    await user.click(await dialog.findByRole('button', { name: 'Reveal URL' }));
    expect(await dialog.findByText(url)).toBeVisible();
    expect(dialog.queryByText(`${base}/${first}/mcp`)).toBeNull();
    await user.click(dialog.getByRole('button', { name: 'Copy URL' }));
    expect(write).toHaveBeenLastCalledWith(url);
    expect(await dialog.findByText('URL copied.')).toBeVisible();
    expect(dialog.getByText('Token copied.')).toBeVisible();
    expect(enablePublic).toHaveBeenCalledTimes(1);
    expectNoCachedToken(queryClient, token);
    // The URL can disappear between the click on Checks and mounting Public access.
    const returnToSetup = dialog.getByRole('button', { name: 'Client setup' });
    settings.publicPublishState = 'pending';
    act(() => {
      queryClient.setQueryData<OperatorMcpConfig>(
        operatorMcpConfigKey,
        (current) => current && { ...current, publicPublishState: 'pending' },
      );
      fireEvent.click(returnToSetup);
    });
    const access = within(await screen.findByRole('region', { name: 'Public access' }));
    expect(access.queryByRole('button', { name: 'Client setup' })).toBeNull();
    expect(current().pathname + current().search).toBe(publicAccess);
    expect(screen.queryByText(token)).toBeNull();
    if (cancel) {
      await go(-1);
      expect(current().pathname + current().search).toBe(checks);
      await go(1);
    }
    settings.publicPublishState = 'accepted';
    await invalidate(queryClient, operatorMcpConfigKey);
    const trigger = await within(
      await screen.findByRole('region', { name: 'Public access' }),
    ).findByRole('button', { name: 'Client setup' });
    if (cancel) {
      expect(trigger).toHaveAttribute('aria-expanded', 'false');
      expect(trigger).not.toHaveFocus();
    } else {
      expect(await screen.findByRole('tab', { name: 'Claude apps' })).toBeVisible();
      expect(trigger).toHaveFocus();
    }
    expect(enablePublic).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(token)).toBeNull();
    expectNoCachedToken(queryClient, token);
  });

  // The dialog and Home queries share a URL that unmounts during publication.
  it('opens public setup once per dialog request across pauses and reconnects', async () => {
    const user = userEvent.setup();
    const settings: Partial<OperatorMcpConfig> = {
      hasToken: true,
      hasPublicLink: true,
      publicEnabled: true,
      tokenAccessEnabled: true,
      publicStatus: 'active',
      publicPublishState: 'accepted',
      publicVersion: 'a'.repeat(64),
      publicUrlBase: 'https://bridge.example.test',
    };
    const linkId = 'dcl_' + 's'.repeat(43);
    let replacements = 0;
    global.fetch = createBaseFetchMock({
      operatorMcpConfig: settings,
      publicLink: async () =>
        ({
          ok: true,
          json: async () => ({ linkId, publicVersion: settings.publicVersion }),
        }) as Response,
      createToken: async () => {
        settings.tokenCreatedAt = new Date(++replacements * 1000).toISOString();
        return {
          ok: true,
          json: async () => ({ token: 'dco_fixture', tokenCreatedAt: settings.tokenCreatedAt }),
        } as Response;
      },
    });
    const { Wrapper, queryClient } = createWrapper([operator]);
    render(<SettingsPage />, { wrapper: Wrapper });
    const setup = { name: 'Client setup' };
    const local = within(await screen.findByRole('region', { name: 'Local access' }));
    await user.click(local.getByRole('button', setup));
    await user.click(screen.getByRole('link', { name: 'Public access' }));
    const access = within(await screen.findByRole('region', { name: 'Public access' }));
    async function requestSetup() {
      await user.click(access.getByRole('button', { name: 'Replace token' }));
      await user.click(
        within(screen.getByRole('dialog')).getByRole('button', { name: 'Replace token' }),
      );
      const dialog = within(await screen.findByRole('dialog', { name: 'Public access is ready' }));
      await user.click(dialog.getByRole('button', setup));
      await waitFor(() => expect(access.getByRole('button', setup)).toHaveFocus());
      expect(access.getByRole('button', setup)).toHaveAttribute('aria-expanded', 'true');
    }
    async function refresh(next: Partial<OperatorMcpConfig>) {
      Object.assign(settings, next);
      await invalidate(queryClient, operatorMcpConfigKey);
    }
    await requestSetup();
    await user.keyboard('{Enter}');
    await user.click(access.getByRole('button', { name: 'Allowed IP addresses' }));
    const addresses = access.getByRole('textbox', { name: 'Allowed IP addresses' });
    await user.type(addresses, '192.0.2.3');
    for (const status of ['off', 'connecting'] as const) {
      await refresh({
        publicEnabled: status !== 'off',
        publicStatus: status,
        publicPublishState: 'pending',
      });
      await waitFor(() => expect(access.queryByRole('button', setup)).toBeNull());
      await refresh({
        publicEnabled: true,
        publicStatus: 'active',
        publicPublishState: 'accepted',
      });
      expect(await access.findByRole('button', setup)).toHaveAttribute('aria-expanded', 'false');
      expect(addresses).toHaveFocus();
      expect(addresses).toHaveValue('192.0.2.3');
    }
    await requestSetup();
    await user.click(screen.getByRole('link', { name: 'Local access' }));
    expect(local.getByRole('button', setup)).toHaveAttribute('aria-expanded', 'true');
    await user.click(screen.getByRole('link', { name: 'Advanced' }));
    const proxy = within(screen.getByRole('region', { name: 'Custom HTTPS proxy' }));
    expect(proxy.getByRole('button', setup)).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps a replacement token visible through a failed link lookup and a later phone stop', async () => {
    const user = userEvent.setup();
    const settings: Partial<OperatorMcpConfig> = {
      hasToken: true,
      publicEnabled: true,
      tokenAccessEnabled: true,
      publicStatus: 'active',
      publicPublishState: 'accepted',
      publicVersion: 'a'.repeat(64),
      hasPublicLink: true,
      publicUrlBase: 'https://bridge.example.test',
    };
    const linkId = `dcl_${'a'.repeat(43)}`;
    const token = 'dco_replacement';
    let lookupRecovered = false;
    const { promise, respond } = pendingResponse();
    global.fetch = createBaseFetchMock({
      operatorMcpConfig: settings,
      createToken: async () => {
        settings.tokenCreatedAt = '2026-02-01T00:00:00.000Z';
        settings.publicVersion = 'b'.repeat(64);
        return {
          ok: true,
          json: async () => ({ token, tokenCreatedAt: settings.tokenCreatedAt }),
        } as Response;
      },
      publicLink: async () =>
        lookupRecovered
          ? ({
              ok: true,
              json: async () => ({ linkId, publicVersion: settings.publicVersion }),
            } as Response)
          : promise,
    });
    const { Wrapper, queryClient } = createWrapper([publicAccess]);
    render(<SettingsPage />, { wrapper: Wrapper });
    await user.click(await screen.findByRole('button', { name: 'Replace token' }));
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Replace token' }),
    );
    const dialog = within(await screen.findByRole('dialog', { name: 'New Operator MCP token' }));
    expect(dialog.getByText(token)).toBeVisible();
    expect(dialog.queryByRole('button', { name: 'Copy URL' })).toBeNull();
    respond({ ok: false, status: 500, json: async () => ({}) } as Response);
    expect(await dialog.findByText(/Could not load the current public link/)).toBeVisible();
    expect(dialog.getByText(token)).toBeVisible();
    lookupRecovered = true;
    await invalidate(queryClient, operatorMcpPublicLinkKey);
    expect(await dialog.findByText('Public access is ready')).toBeVisible();
    Object.assign(settings, {
      publicEnabled: false,
      tokenAccessEnabled: false,
      hasPublicLink: false,
      publicStoppedAt: '2026-02-02T00:00:00.000Z',
      publicStatus: 'off',
    });
    await invalidate(queryClient, operatorMcpConfigKey);
    expect(await dialog.findByText('The public link is off.')).toBeVisible();
    expect(dialog.queryByRole('button', { name: 'Copy URL' })).toBeNull();
    expect(dialog.getByText(token)).toBeVisible();
    expectNoCachedToken(queryClient, token);
    await user.keyboard('{Escape}');
    expect(screen.queryByText(token)).toBeNull();
    expect(
      JSON.stringify(queryClient.getQueriesData({ queryKey: operatorMcpPublicLinkKey })),
    ).not.toContain(linkId);
  });

  // Navigation unmounts the card while its mutation is still in flight.
  it.each([checks, '/settings', '/settings?section=terminal'])(
    'keeps a late token until Done on %s',
    async (destination) => {
      const user = userEvent.setup();
      const token = 'dco_fixture';
      const { promise: pending, respond } = pendingResponse();
      const createToken = jest.fn(() => pending);
      global.fetch = createBaseFetchMock({ createToken });
      const { Wrapper, queryClient, go, current } = createWrapper([operator + '&mcp=advanced']);
      render(<SettingsPage />, { wrapper: Wrapper });
      await user.click(await screen.findByRole('button', { name: 'Create token' }));
      expect(createToken).toHaveBeenCalledTimes(1);
      await go(checks);
      expect(screen.queryByText('Local access')).not.toBeInTheDocument();
      await go(-1);
      expect(await screen.findByRole('button', { name: 'Create token' })).toBeDisabled();
      await go(destination);

      respond({
        ok: true,
        json: async () => ({ token, tokenCreatedAt: '2026-01-01T00:00:00.000Z' }),
      } as Response);
      const dialog = await screen.findByRole('dialog', { name: 'New Operator MCP token' });
      expect(within(dialog).getByText(token)).toBeVisible();
      expectNoCachedToken(queryClient, token);
      expect(within(dialog).queryByRole('button', { name: 'Copy URL' })).toBeNull();
      expect(within(dialog).getByRole('button', { name: 'Copy token' })).toBeEnabled();
      await user.click(within(dialog).getByRole('button', { name: 'Done' }));
      expect(screen.queryByText(token)).not.toBeInTheDocument();
      expect(current().pathname + current().search).toBe(destination);
      expect(JSON.stringify(current())).not.toContain(token);
      expect(createToken).toHaveBeenCalledTimes(1);
    },
  );

  it('hides the old link across destinations and discards a superseded rotation response', async () => {
    const user = userEvent.setup();
    const write = jest.spyOn(navigator.clipboard, 'writeText');
    const publicUrlBase = 'https://bridge.example.test';
    const initialLinkId = `dcl_${'a'.repeat(43)}`;
    const superseded = `dcl_${'b'.repeat(43)}`;
    const current = `dcl_${'c'.repeat(43)}`;
    const { promise: pending, respond } = pendingResponse();
    const lookup = pendingResponse();
    const rotateLink = jest.fn(() => pending);
    const settings: Partial<OperatorMcpConfig> = {
      hasToken: true,
      hasPublicLink: true,
      publicEnabled: true,
      tokenAccessEnabled: true,
      publicStatus: 'active',
      publicPublishState: 'accepted',
      publicUrlBase,
      publicVersion: 'a'.repeat(64),
    };
    global.fetch = createBaseFetchMock({
      operatorMcpConfig: settings,
      publicLink: async (method) => {
        if (method === 'POST') return rotateLink();
        if (settings.publicVersion === 'c'.repeat(64)) return lookup.promise;
        return {
          ok: true,
          json: async () => ({ linkId: initialLinkId, publicVersion: settings.publicVersion }),
        } as Response;
      },
    });
    const { Wrapper, go } = createWrapper([publicAccess]);
    render(<SettingsPage />, { wrapper: Wrapper });

    await user.click(await screen.findByRole('button', { name: 'Connection details' }));
    await user.click(await screen.findByRole('button', { name: 'New link' }));
    const dialog = screen.getByRole('dialog', { name: 'Replace public link?' });
    await user.click(within(dialog).getByRole('button', { name: 'New link' }));
    expect(rotateLink).toHaveBeenCalledTimes(1);
    await go(checks);
    await go(-1);

    await user.click(await screen.findByRole('button', { name: 'Connection details' }));
    const newLink = await screen.findByRole('button', { name: 'New link' });
    expect(newLink).toBeDisabled();
    const section = within(screen.getByRole('region', { name: 'Public access' }));
    expect(section.queryByRole('button', { name: 'Copy URL' })).toBeNull();
    expect(section.queryByText(publicUrlBase + '/' + initialLinkId + '/mcp')).toBeNull();
    await user.click(newLink);
    expect(rotateLink).toHaveBeenCalledTimes(1);

    settings.publicVersion = 'c'.repeat(64);
    respond({ ok: true, json: async () => ({ linkId: superseded }) } as Response);
    await waitFor(() => expect(newLink).toBeEnabled());
    expect(section.queryByText(`${publicUrlBase}/${superseded}/mcp`)).toBeNull();
    expect(section.queryByRole('button', { name: 'Copy URL' })).toBeNull();
    lookup.respond({
      ok: true,
      json: async () => ({ linkId: current, publicVersion: settings.publicVersion }),
    } as Response);
    await user.click(await section.findByRole('button', { name: 'Copy URL' }));
    expect(write).toHaveBeenLastCalledWith(`${publicUrlBase}/${current}/mcp`);
  });
});

// ---------------------------------------------------------------------------
// Existing interaction tests (adapted for section-based rendering)
// ---------------------------------------------------------------------------

describe('SettingsPage initial session prompt selector', () => {
  const originalFetch = global.fetch;
  const fetchMock = jest.fn();

  beforeEach(() => {
    useSelectedProjectMock.mockReturnValue({
      selectedProjectId: 'project-1',
      selectedProject: { id: 'project-1', name: 'Demo' },
      projects: [],
      projectsLoading: false,
      projectsError: false,
      refetchProjects: jest.fn(),
      setSelectedProjectId: jest.fn(),
    });

    let currentSettings = {
      initialSessionPromptIds: { 'project-1': 'prompt-1' },
      terminal: { scrollbackLines: 10000 },
    };
    const promptsResponse = {
      items: [
        { id: 'prompt-1', title: 'Prompt One' },
        { id: 'prompt-2', title: 'Prompt Two' },
      ],
      total: 2,
      limit: 2,
      offset: 0,
    };

    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url.startsWith('/api/settings') && (!init || !init.method || init.method === 'GET')) {
        return {
          ok: true,
          json: async () => currentSettings,
        } as Response;
      }

      if (url === '/api/prompts?projectId=project-1') {
        return {
          ok: true,
          json: async () => promptsResponse,
        } as Response;
      }

      if (url.startsWith('/api/preflight')) {
        return {
          ok: true,
          json: async () => ({
            overall: 'pass',
            checks: [],
            providers: [],
            timestamp: new Date().toISOString(),
          }),
        } as Response;
      }

      if (url === '/api/settings' && init?.method === 'PUT') {
        const payload = init.body ? JSON.parse(init.body.toString()) : {};
        // Handle initialSessionPromptId updates for specific project
        if ('initialSessionPromptId' in payload && 'projectId' in payload) {
          currentSettings = {
            ...currentSettings,
            initialSessionPromptIds: {
              ...currentSettings.initialSessionPromptIds,
              [payload.projectId]: payload.initialSessionPromptId,
            },
          };
        } else {
          currentSettings = { ...currentSettings, ...payload };
        }
        return {
          ok: true,
          json: async () => currentSettings,
        } as Response;
      }

      return {
        ok: true,
        json: async () => ({}),
      } as Response;
    });

    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    fetchMock.mockReset();
    toastSpy.mockReset();
  });

  it('updates and persists the selected initial session prompt', async () => {
    const { Wrapper } = createWrapper(['/settings?section=general']);

    await act(async () => {
      render(
        <Wrapper>
          <SettingsPage />
        </Wrapper>,
      );
    });

    const selectElement = await screen.findByLabelText(/Initial prompt/i);
    await waitFor(() => expect(selectElement).toHaveValue('prompt-1'));

    await act(async () => {
      fireEvent.change(selectElement, { target: { value: 'prompt-2' } });
    });

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/settings',
        expect.objectContaining({ method: 'PUT' }),
      ),
    );

    const putCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(putCall).toBeTruthy();
    const body = JSON.parse((putCall?.[1]?.body as string) ?? '{}');
    expect(body.initialSessionPromptId).toBe('prompt-2');
    expect(body.projectId).toBe('project-1');

    await waitFor(() => expect(selectElement).toHaveValue('prompt-2'));
  });
});

describe('SettingsPage events template editor', () => {
  const originalFetch = global.fetch;
  const fetchMock = jest.fn();

  beforeEach(() => {
    useSelectedProjectMock.mockReturnValue({
      selectedProjectId: null,
      selectedProject: null,
      projects: [],
      projectsLoading: false,
      projectsError: false,
      refetchProjects: jest.fn(),
      setSelectedProjectId: jest.fn(),
    });

    let currentSettings = {
      events: {
        epicAssigned: {
          template: '[Epic Assignment]\nInitial Template',
        },
      },
      terminal: { scrollbackLines: 10000 },
    };

    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url === '/api/settings' && (!init || !init.method || init.method === 'GET')) {
        return {
          ok: true,
          json: async () => currentSettings,
        } as Response;
      }

      if (url.startsWith('/api/preflight')) {
        return {
          ok: true,
          json: async () => ({
            overall: 'pass',
            checks: [],
            providers: [],
            timestamp: new Date().toISOString(),
          }),
        } as Response;
      }

      if (url === '/api/events' || url === '/api/prompts') {
        return {
          ok: true,
          json: async () => ({ items: [], total: 0, limit: 0, offset: 0 }),
        } as Response;
      }

      if (url === '/api/settings' && init?.method === 'PUT') {
        const payload = init.body ? JSON.parse(init.body.toString()) : {};
        currentSettings = { ...currentSettings, ...payload };
        return {
          ok: true,
          json: async () => currentSettings,
        } as Response;
      }

      return {
        ok: true,
        json: async () => ({}),
      } as Response;
    });

    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    fetchMock.mockReset();
    toastSpy.mockReset();
  });

  it('edits and saves the epic assigned template', async () => {
    // Deep-link to events section
    const { Wrapper } = createWrapper(['/settings?section=events']);

    await act(async () => {
      render(
        <Wrapper>
          <SettingsPage />
        </Wrapper>,
      );
    });

    const textarea = await screen.findByLabelText(/Epic Assigned message/i);
    await waitFor(() => expect(textarea).toHaveValue('[Epic Assignment]\nInitial Template'));

    fireEvent.change(textarea, { target: { value: 'Updated template' } });
    const saveButton = (await screen.findAllByRole('button', { name: /^Save$/i })).find((button) =>
      button.parentElement?.textContent?.includes('Reset to default'),
    );
    expect(saveButton).toBeDefined();
    fireEvent.click(saveButton!);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/settings', expect.anything()));
    const putCalls = fetchMock.mock.calls.filter(
      ([, init]) => init && (init as RequestInit).method === 'PUT',
    );
    const payloads = putCalls.map(([, init]) => JSON.parse((init as RequestInit).body as string));
    const body = payloads.find((payload) => 'events' in payload) ?? ({} as Record<string, unknown>);
    expect(body.events?.epicAssigned?.template).toBe('Updated template');
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Epic assignment message updated' }),
    );
  });
});

describe('SettingsPage terminal streaming settings', () => {
  const originalFetch = global.fetch;
  const fetchMock = jest.fn();
  let deferTerminalPut = false;
  let releaseTerminalPut: (() => void) | undefined;

  beforeEach(() => {
    useSelectedProjectMock.mockReturnValue({
      selectedProjectId: null,
      selectedProject: null,
      projects: [],
      projectsLoading: false,
      projectsError: false,
      refetchProjects: jest.fn(),
      setSelectedProjectId: jest.fn(),
    });

    let currentSettings = {
      terminal: {
        scrollbackLines: 8000,
        seedingMaxBytes: 1024 * 1024,
        suppressCtrlCWithSelection: false,
      },
    };

    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url === '/api/settings' && (!init || !init.method || init.method === 'GET')) {
        return {
          ok: true,
          json: async () => currentSettings,
        } as Response;
      }

      if (url.startsWith('/api/preflight')) {
        return {
          ok: true,
          json: async () => ({
            overall: 'pass',
            checks: [],
            providers: [],
            timestamp: new Date().toISOString(),
          }),
        } as Response;
      }

      if (url === '/api/settings' && init?.method === 'PUT') {
        const payload = init.body ? JSON.parse(init.body.toString()) : {};
        const respond = () => {
          currentSettings = { ...currentSettings, ...payload };
          return { ok: true, json: async () => currentSettings } as Response;
        };
        if (deferTerminalPut) {
          return new Promise<Response>((resolve) => {
            releaseTerminalPut = () => resolve(respond());
          });
        }
        return respond();
      }

      return {
        ok: true,
        json: async () => ({}),
      } as Response;
    });

    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    fetchMock.mockReset();
    toastSpy.mockReset();
    deferTerminalPut = false;
    releaseTerminalPut = undefined;
  });

  async function findTerminalSettingsControls() {
    const ctrlCSwitch = await screen.findByRole('switch', {
      name: /Ctrl\+C copies selected text/i,
    });
    const card = ctrlCSwitch.closest('.max-w-md') as HTMLElement;
    const saveButton = within(card).getByRole('button', { name: /^Save$/i });
    return { ctrlCSwitch, saveButton };
  }

  async function renderTerminalSettings() {
    const { Wrapper } = createWrapper(['/settings?section=terminal']);
    await act(async () => {
      render(
        <Wrapper>
          <SettingsPage />
        </Wrapper>,
      );
    });
  }

  it('updates scrollback lines and seed max bytes', async () => {
    await renderTerminalSettings();

    // Note: seed mode selector removed (tmux-based seeding is now implicit)
    // Wait for settings to load and populate the inputs
    const scrollbackInput = await screen.findByLabelText(/Scrollback lines/i);
    await waitFor(() => expect(scrollbackInput).toHaveValue(8000));

    fireEvent.change(scrollbackInput, { target: { value: '12000' } });

    const seedMaxInput = await screen.findByLabelText(/Seed snapshot cap/i);
    await waitFor(() => expect(seedMaxInput).toHaveValue(1024));
    fireEvent.change(seedMaxInput, { target: { value: '2048' } });

    const card = seedMaxInput.closest('.max-w-md') as HTMLElement;
    const saveButton = within(card).getByRole('button', { name: /^Save$/i });
    fireEvent.click(saveButton);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/settings', expect.anything()));
    const putCall = fetchMock.mock.calls.find(
      ([input, init]) =>
        input === '/api/settings' && init && (init as RequestInit).method === 'PUT',
    );
    expect(putCall).toBeDefined();
    const body = JSON.parse((putCall?.[1] as RequestInit).body as string);
    expect(body.terminal.scrollbackLines).toBe(12000);
    expect(body.terminal.seedingMaxBytes).toBe(2048 * 1024);
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Terminal settings updated' }),
    );
  });

  it('loads the stored value and saves the exact boolean', async () => {
    // Layer note: a jsdom component test is the cheapest reliable layer here —
    // the contract is settings-response-to-switch hydration plus the exact PUT
    // body, both observable through fetch interception with no backend.
    await renderTerminalSettings();

    const { ctrlCSwitch, saveButton } = await findTerminalSettingsControls();
    await waitFor(() => expect(ctrlCSwitch).toHaveAttribute('aria-checked', 'false'));

    fireEvent.click(ctrlCSwitch);
    await waitFor(() => expect(ctrlCSwitch).toHaveAttribute('aria-checked', 'true'));

    fireEvent.click(saveButton);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/settings',
        expect.objectContaining({ method: 'PUT' }),
      ),
    );
    const putCall = fetchMock.mock.calls.find(
      ([input, init]) =>
        input === '/api/settings' && init && (init as RequestInit).method === 'PUT',
    );
    expect(putCall).toBeDefined();
    const body = JSON.parse((putCall?.[1] as RequestInit).body as string);
    expect(body.terminal.suppressCtrlCWithSelection).toBe(true);
  });

  it('disables the Ctrl+C switch while the terminal mutation is pending', async () => {
    // Layer note: the disabled-during-mutation contract is React state
    // wiring between useMutation and a controlled input; jsdom observes the
    // disabled attribute across the mutation lifecycle without a browser.
    deferTerminalPut = true;
    await renderTerminalSettings();

    const { ctrlCSwitch, saveButton } = await findTerminalSettingsControls();
    await waitFor(() => expect(ctrlCSwitch).not.toBeDisabled());

    fireEvent.click(saveButton);

    await waitFor(() => expect(ctrlCSwitch).toBeDisabled());
    expect(saveButton).toBeDisabled();

    await act(async () => {
      releaseTerminalPut?.();
    });

    await waitFor(() => expect(ctrlCSwitch).not.toBeDisabled());
  });
});

describe('SettingsPage preflight MCP provider rendering', () => {
  const originalFetch = global.fetch;
  const fetchMock = jest.fn();

  beforeEach(() => {
    useSelectedProjectMock.mockReturnValue({
      selectedProjectId: null,
      selectedProject: null,
      projects: [],
      projectsLoading: false,
      projectsError: false,
      refetchProjects: jest.fn(),
      setSelectedProjectId: jest.fn(),
    });

    let currentPreflight = {
      overall: 'warn',
      checks: [],
      providers: [
        {
          id: 'p1',
          name: 'codex',
          status: 'warn',
          message: 'MCP check completed without success signal (expected 1).',
          details: 'stdout: 0',
          binPath: '/usr/bin/codex',
          binaryStatus: 'pass',
          binaryMessage: 'codex binary available at /usr/bin/codex',
          mcpStatus: 'warn',
          mcpMessage: 'MCP check completed without success signal (expected 1).',
          mcpDetails: 'stdout: 0',
          mcpEndpoint: 'ws://127.0.0.1:3000/mcp',
        },
      ],
      timestamp: new Date().toISOString(),
    } as const;

    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url === '/api/settings' && (!init || !init.method || init.method === 'GET')) {
        return {
          ok: true,
          json: async () => ({}),
        } as Response;
      }

      if (url.startsWith('/api/preflight')) {
        return {
          ok: true,
          json: async () => currentPreflight,
        } as Response;
      }

      if (url === '/api/prompts') {
        return {
          ok: true,
          json: async () => ({ items: [], total: 0, limit: 0, offset: 0 }),
        } as Response;
      }

      return {
        ok: true,
        json: async () => ({}),
      } as Response;
    });

    global.fetch = fetchMock as unknown as typeof fetch;

    // Allow test to switch preflight result later
    (global as unknown as { __setPreflight?: (p: unknown) => void }).__setPreflight = (p) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      currentPreflight = p as unknown as typeof currentPreflight;
    };
  });

  afterEach(() => {
    global.fetch = originalFetch;
    fetchMock.mockReset();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as unknown as { __setPreflight?: unknown }).__setPreflight = undefined;
  });

  it('renders MCP status and details, and updates on refresh', async () => {
    // Deep-link to system section
    const { Wrapper } = createWrapper(['/settings?section=system']);

    await act(async () => {
      render(
        <Wrapper>
          <SettingsPage />
        </Wrapper>,
      );
    });

    // Shows MCP WARN initially
    expect(await screen.findByText(/MCP WARN/i)).toBeInTheDocument();
    expect(screen.getByText(/MCP check completed without success signal/i)).toBeInTheDocument();
    // Details suppressed; no raw stdout shown

    // Switch to PASS and click Refresh
    (global as unknown as { __setPreflight?: (p: unknown) => void }).__setPreflight?.({
      overall: 'pass',
      checks: [],
      providers: [
        {
          id: 'p1',
          name: 'codex',
          status: 'pass',
          message: 'All good',
          details: '',
          binPath: '/usr/bin/codex',
          binaryStatus: 'pass',
          binaryMessage: 'codex binary available at /usr/bin/codex',
          mcpStatus: 'pass',
          mcpMessage: 'MCP check passed.',
          mcpDetails: '1',
          mcpEndpoint: 'ws://127.0.0.1:3000/mcp',
        },
      ],
      timestamp: new Date().toISOString(),
    });

    const refresh = await screen.findByRole('button', { name: /Refresh/i });
    await act(async () => {
      fireEvent.click(refresh);
    });

    await waitFor(() => expect(screen.getByText(/MCP PASS/i)).toBeInTheDocument());
    expect(screen.getByText(/MCP check passed\./i)).toBeInTheDocument();
  });
});
