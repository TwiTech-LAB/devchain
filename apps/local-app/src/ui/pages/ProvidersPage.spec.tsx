import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { ProvidersPage } from './ProvidersPage';
import { BackendBoundary } from '@/ui/components/BackendBoundary';
import { buildApiUrl, createApiFetch } from '@/ui/lib/api-transport';
import { DEFAULT_CLAUDE_LAUNCH_SETTINGS_JSON } from '@devchain/shared';

const mockToast = jest.fn();
jest.mock('@/ui/hooks/use-toast', () => ({ useToast: () => ({ toast: mockToast }) }));

// Mutable so individual tests can override per-test project context
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mockSelectedProject: { id: string; rootPath?: string } | null = null;

jest.mock('@/ui/hooks/useProjectSelection', () => ({
  useSelectedProject: () => ({
    selectedProjectId: mockSelectedProject?.id ?? null,
    selectedProject: mockSelectedProject,
    projects: [],
    projectsLoading: false,
    projectsError: false,
    refetchProjects: jest.fn(),
    setSelectedProjectId: jest.fn(),
  }),
}));

// The CLI versions section rides useRemotes, whose live patch path needs the
// shared socket; page-level specs exercise the HTTP path only.
jest.mock('@/ui/hooks/useHomeSocket', () => ({ useHomeSocket: jest.fn() }));

// Mutable so a test can mount the page under a remote backend; undefined means
// "no BackendProvider", which the page treats as home cards.
let mockBackendContext:
  | {
      activeBackend: string;
      activeRemote: {
        id: string;
        name: string;
        online: boolean;
        version: string | null;
        versionMatches: boolean;
      } | null;
      bindings: Map<string, string>;
      ready: boolean;
      bindingsError: null;
      retry: () => void;
      apiFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
      buildApiUrl: (backendId: string, path: string) => string;
    }
  | undefined = undefined;

jest.mock('@/ui/lib/backend-context', () => ({
  ...jest.requireActual('@/ui/lib/backend-context'),
  useOptionalBackend: () => mockBackendContext,
}));

function renderWithQuery(ui: React.ReactElement, queryClient?: QueryClient, url = '/providers') {
  const client =
    queryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  const view = render(
    <MemoryRouter initialEntries={[url]}>
      <QueryClientProvider client={client}>{ui}</QueryClientProvider>
    </MemoryRouter>,
  );
  return { ...view, queryClient: client };
}

// Radix tabs switch on pointer down, which fireEvent.click does not send.
async function openTab(name: string | RegExp) {
  await userEvent.click(screen.getByRole('tab', { name }));
}

function createQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

describe('ProvidersPage - Provider Type presets and command previews', () => {
  beforeEach(() => {
    // Mock fetch for providers list
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as unknown as { fetch: unknown }).fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ items: [] }),
    });

    // jsdom lacks scrollIntoView; Radix Select calls it
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (Element as unknown as { prototype: { scrollIntoView: unknown } }).prototype.scrollIntoView =
      jest.fn();
  });

  it('updates binPath defaults when provider type changes', async () => {
    renderWithQuery(<ProvidersPage />);

    // Ensure initial query completes and page renders
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Providers' })).toBeInTheDocument(),
    );

    // Open dialog
    fireEvent.click(screen.getAllByText('Add Provider')[0]);

    // Open type select and choose Codex (disambiguate duplicates in Radix portal)
    fireEvent.click(screen.getByLabelText('Provider Type'));
    const codexOptions = await screen.findAllByText('Codex');
    fireEvent.click(codexOptions[codexOptions.length - 1]);

    const binInput = screen.getByLabelText('Binary Path') as HTMLInputElement;
    expect(binInput.value).toBe('codex');

    // Change to Claude
    fireEvent.click(screen.getByLabelText('Provider Type'));
    const claudeOptions = await screen.findAllByText('Claude');
    fireEvent.click(claudeOptions[claudeOptions.length - 1]);
    expect(binInput.value).toBe('claude');

    // If user edits binPath, changing type should not override
    fireEvent.change(binInput, { target: { value: 'mybin' } });
    fireEvent.click(screen.getByLabelText('Provider Type'));
    const codexOptions2 = await screen.findAllByText('Codex');
    fireEvent.click(codexOptions2[codexOptions2.length - 1]);
    expect(binInput.value).toBe('mybin');
  });

  it.each([
    ['Antigravity CLI', 'agy'],
    ['Copilot CLI', 'copilot'],
    ['Devin CLI', 'devin'],
  ])('uses the %s default binary path', async (label, binPath) => {
    renderWithQuery(<ProvidersPage />);
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Providers' })).toBeInTheDocument(),
    );
    fireEvent.click(screen.getAllByText('Add Provider')[0]);
    fireEvent.click(screen.getByLabelText('Provider Type'));
    const options = await screen.findAllByText(label);
    fireEvent.click(options[options.length - 1]);
    expect(screen.getByLabelText('Binary Path')).toHaveValue(binPath);
  });

  it('calls ensure endpoint when Configure MCP is clicked', async () => {
    // Mock providers list with one provider
    const mockProvider = {
      id: 'p1',
      name: 'claude',
      binPath: '/usr/local/bin/claude',
      mcpConfigured: false,
      mcpEndpoint: null,
      mcpRegisteredAt: null,
      createdAt: '2024-01-01',
      updatedAt: '2024-01-01',
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as unknown as { fetch: unknown }).fetch = jest.fn(
      (url: string, options?: RequestInit) => {
        if (url === '/api/providers' && !options) {
          return Promise.resolve({
            ok: true,
            json: async () => ({ items: [mockProvider], total: 1, limit: 100, offset: 0 }),
          });
        }
        if (url.startsWith('/api/preflight')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              overall: 'warn',
              checks: [],
              providers: [
                {
                  id: 'p1',
                  name: 'claude',
                  status: 'warn',
                  message: 'MCP not configured',
                  binPath: null,
                  binaryStatus: 'pass',
                  binaryMessage: 'OK',
                  mcpStatus: 'warn',
                  mcpMessage: 'MCP not configured',
                },
              ],
              supportedMcpProviders: ['claude', 'codex', 'opencode'],
              timestamp: new Date().toISOString(),
            }),
          });
        }
        if (url === '/api/providers/p1/mcp/ensure' && options?.method === 'POST') {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              action: 'added',
              endpoint: 'http://127.0.0.1:3000/mcp',
              alias: 'devchain',
            }),
          });
        }
        return Promise.resolve({ ok: false });
      },
    );

    renderWithQuery(<ProvidersPage />);

    // Wait for providers to load
    await waitFor(() => expect(screen.getByText('claude')).toBeInTheDocument());

    // Click Configure MCP button
    const configureButton = screen.getByRole('button', { name: /configure mcp/i });
    fireEvent.click(configureButton);

    // Verify ensure endpoint was called
    await waitFor(() => {
      const fetchMock = (global as unknown as { fetch?: unknown }).fetch as jest.Mock;
      const ensureCalls = fetchMock.mock.calls.filter(
        (call) => call[0] === '/api/providers/p1/mcp/ensure' && call[1]?.method === 'POST',
      );
      expect(ensureCalls.length).toBeGreaterThan(0);
    });
  });
});

// ============================================
// autoCompactThreshold display and edit tests
// ============================================

describe('ProvidersPage - autoCompactThreshold display and edit', () => {
  const claudeProvider = {
    id: 'p-claude',
    name: 'claude',
    binPath: '/usr/local/bin/claude',
    autoCompactThreshold: 10,
    claudeLaunchSettingsJson: DEFAULT_CLAUDE_LAUNCH_SETTINGS_JSON,
    mcpConfigured: true,
    mcpEndpoint: 'http://127.0.0.1:3000/mcp',
    mcpRegisteredAt: '2024-01-01',
    createdAt: '2024-01-01',
    updatedAt: '2024-01-01',
  };

  const codexProvider = {
    id: 'p-codex',
    name: 'codex',
    binPath: '/usr/local/bin/codex',
    autoCompactThreshold: null,
    claudeLaunchSettingsJson: null,
    mcpConfigured: false,
    mcpEndpoint: null,
    mcpRegisteredAt: null,
    createdAt: '2024-01-01',
    updatedAt: '2024-01-01',
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function setupFetch(providers: any[]) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as unknown as { fetch: unknown }).fetch = jest.fn(
      (url: string, options?: RequestInit) => {
        if (url === '/api/providers' && (!options || !options.method)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              items: providers,
              total: providers.length,
              limit: 100,
              offset: 0,
            }),
          });
        }
        if (url.startsWith('/api/preflight')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              overall: 'pass',
              checks: [],
              providers: providers.map((p) => ({
                id: p.id,
                mcpStatus: p.mcpConfigured ? 'pass' : 'warn',
              })),
              supportedMcpProviders: ['claude', 'codex', 'opencode'],
              timestamp: new Date().toISOString(),
            }),
          });
        }
        // Handle PUT for update
        if (url.match(/\/api\/providers\/[\w-]+$/) && options?.method === 'PUT') {
          const body = JSON.parse(options.body as string);
          const id = url.split('/').pop()!;
          const existing = providers.find((p) => p.id === id);
          return Promise.resolve({
            ok: true,
            json: async () => ({ ...existing, ...body, updatedAt: new Date().toISOString() }),
          });
        }
        // Handle POST for create
        if (url === '/api/providers' && options?.method === 'POST') {
          const body = JSON.parse(options.body as string);
          return Promise.resolve({
            ok: true,
            json: async () => ({
              id: 'p-new',
              ...body,
              mcpConfigured: false,
              mcpEndpoint: null,
              mcpRegisteredAt: null,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            }),
          });
        }
        return Promise.resolve({ ok: false });
      },
    );
  }

  beforeEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (Element as unknown as { prototype: { scrollIntoView: unknown } }).prototype.scrollIntoView =
      jest.fn();
  });

  it.each([
    { threshold: 10, text: /Default threshold:.*10%/ },
    { threshold: null, text: /Default threshold:.*disabled/ },
  ])('displays Claude threshold $threshold', async ({ threshold, text }) => {
    setupFetch([{ ...claudeProvider, autoCompactThreshold: threshold }]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('claude')).toBeInTheDocument());
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it('does not display threshold on non-Claude provider card', async () => {
    setupFetch([codexProvider]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('codex')).toBeInTheDocument());
    expect(screen.queryByText(/Default threshold:/)).not.toBeInTheDocument();
  });

  it('shows threshold input with current value when editing Claude provider', async () => {
    setupFetch([claudeProvider]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('claude')).toBeInTheDocument());

    fireEvent.click(screen.getByText('Edit'));

    await waitFor(() => expect(screen.getByLabelText('Default Threshold (%)')).toBeInTheDocument());
    const thresholdInput = screen.getByLabelText('Default Threshold (%)') as HTMLInputElement;
    expect(thresholdInput.value).toBe('10');
  });

  it('does not show threshold input when editing non-Claude provider', async () => {
    setupFetch([codexProvider]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('codex')).toBeInTheDocument());

    fireEvent.click(screen.getByText('Edit'));

    await waitFor(() => expect(screen.getByText('Edit Provider')).toBeInTheDocument());
    expect(screen.queryByLabelText('Default Threshold (%)')).not.toBeInTheDocument();
  });

  it('shows threshold input in create dialog when Claude type is selected', async () => {
    setupFetch([]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Providers' })).toBeInTheDocument(),
    );

    fireEvent.click(screen.getAllByText('Add Provider')[0]);

    // Default type is Codex - threshold should not show
    expect(screen.queryByLabelText('Default Threshold (%)')).not.toBeInTheDocument();

    // Switch to Claude
    fireEvent.click(screen.getByLabelText('Provider Type'));
    const claudeOptions = await screen.findAllByText('Claude');
    fireEvent.click(claudeOptions[claudeOptions.length - 1]);

    expect(screen.getByLabelText('Default Threshold (%)')).toBeInTheDocument();
    expect(screen.getByLabelText('Advanced: Claude Launch Settings JSON')).toHaveValue(
      DEFAULT_CLAUDE_LAUNCH_SETTINGS_JSON,
    );
  });

  it('sends explicit null when Add-Claude launch settings are cleared', async () => {
    setupFetch([]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Providers' })).toBeInTheDocument(),
    );

    fireEvent.click(screen.getAllByText('Add Provider')[0]);
    fireEvent.click(screen.getByLabelText('Provider Type'));
    const claudeOptions = await screen.findAllByText('Claude');
    fireEvent.click(claudeOptions[claudeOptions.length - 1]);
    fireEvent.change(screen.getByLabelText('Advanced: Claude Launch Settings JSON'), {
      target: { value: '' },
    });
    fireEvent.click(screen.getByText('Create'));

    await waitFor(() => {
      const fetchMock = (global as unknown as { fetch?: unknown }).fetch as jest.Mock;
      const createCall = fetchMock.mock.calls.find(
        (call: [string, RequestInit?]) =>
          call[0] === '/api/providers' && call[1]?.method === 'POST',
      );
      expect(createCall).toBeDefined();
      expect(JSON.parse(createCall![1].body as string)).toMatchObject({
        name: 'claude',
        claudeLaunchSettingsJson: null,
      });
    });
  });

  it('maps stored null to blank, restores the default, and round-trips custom text verbatim', async () => {
    setupFetch([{ ...claudeProvider, claudeLaunchSettingsJson: null }]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('claude')).toBeInTheDocument());

    fireEvent.click(screen.getByText('Edit'));
    const textarea = screen.getByLabelText(
      'Advanced: Claude Launch Settings JSON',
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe('');

    fireEvent.click(screen.getByRole('button', { name: 'Restore DevChain default' }));
    expect(textarea.value).toBe(DEFAULT_CLAUDE_LAUNCH_SETTINGS_JSON);

    const custom = '  {\n    "futureSetting": true\n  }\n';
    fireEvent.change(textarea, { target: { value: custom } });
    fireEvent.click(screen.getByText('Update'));

    await waitFor(() => {
      const fetchMock = (global as unknown as { fetch?: unknown }).fetch as jest.Mock;
      const updateCall = fetchMock.mock.calls.find(
        (call: [string, RequestInit?]) =>
          call[0] === '/api/providers/p-claude' && call[1]?.method === 'PUT',
      );
      expect(updateCall).toBeDefined();
      expect(JSON.parse(updateCall![1].body as string).claudeLaunchSettingsJson).toBe(custom);
    });
  });

  it.each([
    ['malformed JSON', '{'],
    ['reserved context env', '{"env":{"DEVCHAIN_CONTEXT_WINDOW_TOKENS":"1000000"}}'],
    ['reserved base URL env', '{"env":{"ANTHROPIC_BASE_URL":"https://example.com"}}'],
    ['unsafe nested key', '{"nested":{"constructor":{"value":true}}}'],
  ])('blocks %s launch settings before mutation', async (_label, value) => {
    setupFetch([]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Providers' })).toBeInTheDocument(),
    );

    fireEvent.click(screen.getAllByText('Add Provider')[0]);
    fireEvent.click(screen.getByLabelText('Provider Type'));
    const claudeOptions = await screen.findAllByText('Claude');
    fireEvent.click(claudeOptions[claudeOptions.length - 1]);
    const textarea = screen.getByLabelText('Advanced: Claude Launch Settings JSON');
    fireEvent.change(textarea, { target: { value } });
    fireEvent.submit(screen.getByText('Create').closest('form')!);

    await waitFor(() => expect(textarea.className).toContain('border-destructive'));
    const fetchMock = (global as unknown as { fetch?: unknown }).fetch as jest.Mock;
    expect(
      fetchMock.mock.calls.filter(
        (call: [string, RequestInit?]) =>
          call[0] === '/api/providers' && call[1]?.method === 'POST',
      ),
    ).toHaveLength(0);
  });

  it('routes backend launch-settings field errors to the Advanced textarea', async () => {
    setupFetch([claudeProvider]);
    const successfulFetch = (global as unknown as { fetch: jest.Mock }).fetch;
    (global as unknown as { fetch: jest.Mock }).fetch = jest.fn(
      (url: string, options?: RequestInit) => {
        if (url === '/api/providers/p-claude' && options?.method === 'PUT') {
          return Promise.resolve({
            ok: false,
            json: async () => ({
              message: 'Backend rejected Claude launch settings',
              field: 'claudeLaunchSettingsJson',
            }),
          });
        }
        return successfulFetch(url, options);
      },
    );

    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('claude')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Edit'));
    const textarea = screen.getByLabelText('Advanced: Claude Launch Settings JSON');
    fireEvent.click(screen.getByText('Update'));

    await waitFor(() =>
      expect(screen.getByText('Backend rejected Claude launch settings')).toBeInTheDocument(),
    );
    expect(textarea.className).toContain('border-destructive');
  });

  it('includes autoCompactThreshold in update mutation payload', async () => {
    setupFetch([claudeProvider]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('claude')).toBeInTheDocument());

    fireEvent.click(screen.getByText('Edit'));

    await waitFor(() => expect(screen.getByLabelText('Default Threshold (%)')).toBeInTheDocument());
    const thresholdInput = screen.getByLabelText('Default Threshold (%)');
    fireEvent.change(thresholdInput, { target: { value: '25' } });

    fireEvent.click(screen.getByText('Update'));

    await waitFor(() => {
      const fetchMock = (global as unknown as { fetch?: unknown }).fetch as jest.Mock;
      const updateCalls = fetchMock.mock.calls.filter(
        (call: [string, RequestInit?]) =>
          call[0] === '/api/providers/p-claude' && call[1]?.method === 'PUT',
      );
      expect(updateCalls.length).toBeGreaterThan(0);
      const body = JSON.parse(updateCalls[0][1].body as string);
      expect(body.autoCompactThreshold).toBe(25);
      expect(body).not.toHaveProperty('oneMillionContextEnabled');
      expect(body).not.toHaveProperty('autoCompactThreshold1m');
    });
  });

  it('sends null for autoCompactThreshold when threshold input is empty on update', async () => {
    setupFetch([claudeProvider]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('claude')).toBeInTheDocument());

    fireEvent.click(screen.getByText('Edit'));

    await waitFor(() => expect(screen.getByLabelText('Default Threshold (%)')).toBeInTheDocument());
    const thresholdInput = screen.getByLabelText('Default Threshold (%)');
    fireEvent.change(thresholdInput, { target: { value: '' } });

    fireEvent.click(screen.getByText('Update'));

    await waitFor(() => {
      const fetchMock = (global as unknown as { fetch?: unknown }).fetch as jest.Mock;
      const updateCalls = fetchMock.mock.calls.filter(
        (call: [string, RequestInit?]) =>
          call[0] === '/api/providers/p-claude' && call[1]?.method === 'PUT',
      );
      expect(updateCalls.length).toBeGreaterThan(0);
      const body = JSON.parse(updateCalls[0][1].body as string);
      expect(body.autoCompactThreshold).toBeNull();
    });
  });

  it('includes autoCompactThreshold in Claude CREATE payload when value is set', async () => {
    setupFetch([]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Providers' })).toBeInTheDocument(),
    );

    fireEvent.click(screen.getAllByText('Add Provider')[0]);

    // Switch to Claude
    fireEvent.click(screen.getByLabelText('Provider Type'));
    const claudeOptions = await screen.findAllByText('Claude');
    fireEvent.click(claudeOptions[claudeOptions.length - 1]);

    // Set threshold
    const thresholdInput = screen.getByLabelText('Default Threshold (%)');
    fireEvent.change(thresholdInput, { target: { value: '42' } });

    fireEvent.click(screen.getByText('Create'));

    await waitFor(() => {
      const fetchMock = (global as unknown as { fetch?: unknown }).fetch as jest.Mock;
      const createCalls = fetchMock.mock.calls.filter(
        (call: [string, RequestInit?]) =>
          call[0] === '/api/providers' && call[1]?.method === 'POST',
      );
      expect(createCalls.length).toBeGreaterThan(0);
      const body = JSON.parse(createCalls[0][1].body as string);
      expect(body.autoCompactThreshold).toBe(42);
      expect(body).not.toHaveProperty('oneMillionContextEnabled');
      expect(body).not.toHaveProperty('autoCompactThreshold1m');
    });
  });

  it('omits autoCompactThreshold from Claude CREATE payload when value is empty', async () => {
    setupFetch([]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Providers' })).toBeInTheDocument(),
    );

    fireEvent.click(screen.getAllByText('Add Provider')[0]);

    // Switch to Claude
    fireEvent.click(screen.getByLabelText('Provider Type'));
    const claudeOptions = await screen.findAllByText('Claude');
    fireEvent.click(claudeOptions[claudeOptions.length - 1]);

    // Leave threshold empty, just submit
    fireEvent.click(screen.getByText('Create'));

    await waitFor(() => {
      const fetchMock = (global as unknown as { fetch?: unknown }).fetch as jest.Mock;
      const createCalls = fetchMock.mock.calls.filter(
        (call: [string, RequestInit?]) =>
          call[0] === '/api/providers' && call[1]?.method === 'POST',
      );
      expect(createCalls.length).toBeGreaterThan(0);
      const body = JSON.parse(createCalls[0][1].body as string);
      expect(body).not.toHaveProperty('autoCompactThreshold');
    });
  });

  it('non-Claude CREATE never sends autoCompactThreshold even if previously typed while Claude was selected', async () => {
    setupFetch([]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Providers' })).toBeInTheDocument(),
    );

    fireEvent.click(screen.getAllByText('Add Provider')[0]);

    // Switch to Claude and enter a threshold
    fireEvent.click(screen.getByLabelText('Provider Type'));
    const claudeOptions = await screen.findAllByText('Claude');
    fireEvent.click(claudeOptions[claudeOptions.length - 1]);

    const thresholdInput = screen.getByLabelText('Default Threshold (%)');
    fireEvent.change(thresholdInput, { target: { value: '50' } });

    // Switch back to Codex — threshold should be cleared
    fireEvent.click(screen.getByLabelText('Provider Type'));
    const codexOptions = await screen.findAllByText('Codex');
    fireEvent.click(codexOptions[codexOptions.length - 1]);

    fireEvent.click(screen.getByText('Create'));

    await waitFor(() => {
      const fetchMock = (global as unknown as { fetch?: unknown }).fetch as jest.Mock;
      const createCalls = fetchMock.mock.calls.filter(
        (call: [string, RequestInit?]) =>
          call[0] === '/api/providers' && call[1]?.method === 'POST',
      );
      expect(createCalls.length).toBeGreaterThan(0);
      const body = JSON.parse(createCalls[0][1].body as string);
      expect(body).not.toHaveProperty('autoCompactThreshold');
    });
  });

  it('shows error styling on threshold input when backend returns field error for autoCompactThreshold', async () => {
    // Mock fetch where POST returns a field error for autoCompactThreshold
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as unknown as { fetch: unknown }).fetch = jest.fn(
      (url: string, options?: RequestInit) => {
        if (url === '/api/providers' && (!options || !options.method)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({ items: [], total: 0, limit: 100, offset: 0 }),
          });
        }
        if (url.startsWith('/api/preflight')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              overall: 'pass',
              checks: [],
              providers: [],
              supportedMcpProviders: ['claude', 'codex', 'opencode'],
              timestamp: new Date().toISOString(),
            }),
          });
        }
        if (url === '/api/providers' && options?.method === 'POST') {
          return Promise.resolve({
            ok: false,
            json: async () => ({
              message: 'Invalid threshold value',
              field: 'autoCompactThreshold',
            }),
          });
        }
        return Promise.resolve({ ok: false });
      },
    );

    renderWithQuery(<ProvidersPage />);
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Providers' })).toBeInTheDocument(),
    );

    fireEvent.click(screen.getAllByText('Add Provider')[0]);

    // Switch to Claude and set a valid threshold (backend will reject it)
    fireEvent.click(screen.getByLabelText('Provider Type'));
    const claudeOptions = await screen.findAllByText('Claude');
    fireEvent.click(claudeOptions[claudeOptions.length - 1]);

    const thresholdInput = screen.getByLabelText('Default Threshold (%)') as HTMLInputElement;
    fireEvent.change(thresholdInput, { target: { value: '50' } });

    fireEvent.click(screen.getByText('Create'));

    // Wait for the error to appear on the threshold field
    await waitFor(() => {
      expect(screen.getByText('Invalid threshold value')).toBeInTheDocument();
    });
    // Verify error styling is on threshold input, not binPath
    expect(thresholdInput.className).toContain('border-destructive');
    const binPathInput = screen.getByLabelText('Binary Path');
    expect(binPathInput.className).not.toContain('border-destructive');
  });

  it.each([
    { value: '0', label: 'zero' },
    { value: '101', label: 'above 100' },
    { value: '10.5', label: 'non-integer' },
  ])(
    'frontend validation rejects $label threshold value ($value) and blocks mutation',
    async ({ value }) => {
      setupFetch([claudeProvider]);
      renderWithQuery(<ProvidersPage />);
      await waitFor(() => expect(screen.getByText('claude')).toBeInTheDocument());

      fireEvent.click(screen.getByText('Edit'));

      await waitFor(() =>
        expect(screen.getByLabelText('Default Threshold (%)')).toBeInTheDocument(),
      );
      const thresholdInput = screen.getByLabelText('Default Threshold (%)');
      fireEvent.change(thresholdInput, { target: { value } });

      // Use fireEvent.submit on the form to bypass HTML5 native validation
      // (type="number" min/max prevents click-based submit for out-of-range values)
      const form = screen.getByText('Update').closest('form')!;
      fireEvent.submit(form);

      // Error message should appear
      await waitFor(() => {
        expect(
          screen.getByText('Threshold must be an integer between 1 and 100.'),
        ).toBeInTheDocument();
      });

      // Mutation should NOT have been called
      const fetchMock = (global as unknown as { fetch?: unknown }).fetch as jest.Mock;
      const updateCalls = fetchMock.mock.calls.filter(
        (call: [string, RequestInit?]) =>
          call[0] === '/api/providers/p-claude' && call[1]?.method === 'PUT',
      );
      expect(updateCalls).toHaveLength(0);
    },
  );

  it('does not render retired context controls or call the probe endpoint', async () => {
    setupFetch([claudeProvider]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('claude')).toBeInTheDocument());

    fireEvent.click(screen.getByText('Edit'));

    await waitFor(() => expect(screen.getByLabelText('Default Threshold (%)')).toBeInTheDocument());
    expect(screen.queryByLabelText('1M context')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Opus 1M Threshold (%)')).not.toBeInTheDocument();

    const fetchMock = (global as unknown as { fetch?: unknown }).fetch as jest.Mock;
    expect(
      fetchMock.mock.calls.some((call: [string]) => call[0].includes('/1m-context/probe')),
    ).toBe(false);
  });
});

describe('ProvidersPage - provider type select disabled in edit mode', () => {
  const claudeProvider = {
    id: 'p-claude',
    name: 'claude',
    binPath: '/usr/local/bin/claude',
    autoCompactThreshold: 10,
    mcpConfigured: true,
    mcpEndpoint: 'http://127.0.0.1:3000/mcp',
    mcpRegisteredAt: '2024-01-01',
    createdAt: '2024-01-01',
    updatedAt: '2024-01-01',
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function setupFetch(providers: any[]) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as unknown as { fetch: unknown }).fetch = jest.fn(
      (url: string, options?: RequestInit) => {
        if (url === '/api/providers' && (!options || !options.method)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              items: providers,
              total: providers.length,
              limit: 100,
              offset: 0,
            }),
          });
        }
        if (url.startsWith('/api/preflight')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              overall: 'pass',
              checks: [],
              providers: providers.map((p) => ({
                id: p.id,
                mcpStatus: p.mcpConfigured ? 'pass' : 'warn',
              })),
              supportedMcpProviders: ['claude', 'codex', 'opencode'],
              timestamp: new Date().toISOString(),
            }),
          });
        }
        if (url.match(/\/api\/providers\/[\w-]+$/) && options?.method === 'PUT') {
          const body = JSON.parse(options.body as string);
          const id = url.split('/').pop()!;
          const existing = providers.find((p) => p.id === id);
          return Promise.resolve({
            ok: true,
            json: async () => ({ ...existing, ...body, updatedAt: new Date().toISOString() }),
          });
        }
        if (url === '/api/providers' && options?.method === 'POST') {
          const body = JSON.parse(options.body as string);
          return Promise.resolve({
            ok: true,
            json: async () => ({
              id: 'p-new',
              ...body,
              mcpConfigured: false,
              mcpEndpoint: null,
              mcpRegisteredAt: null,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            }),
          });
        }
        if (url.match(/\/api\/providers\/[^/]+\/models$/) && (!options || !options.method)) {
          return Promise.resolve({ ok: true, json: async () => [] });
        }
        return Promise.resolve({ ok: false });
      },
    );
  }

  beforeEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (Element as unknown as { prototype: { scrollIntoView: unknown } }).prototype.scrollIntoView =
      jest.fn();
  });

  it('disables type select when editing an existing provider', async () => {
    setupFetch([claudeProvider]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('claude')).toBeInTheDocument());

    fireEvent.click(screen.getByText('Edit'));

    await waitFor(() => expect(screen.getByText('Edit Provider')).toBeInTheDocument());
    const trigger = screen.getByLabelText('Provider Type');
    expect(trigger).toHaveAttribute('data-disabled');
  });

  it('enables type select when adding a new provider', async () => {
    setupFetch([]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Providers' })).toBeInTheDocument(),
    );

    fireEvent.click(screen.getAllByText('Add Provider')[0]);

    const trigger = screen.getByLabelText('Provider Type');
    expect(trigger).not.toHaveAttribute('data-disabled');
  });

  it('update mutation payload does not include name', async () => {
    setupFetch([claudeProvider]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('claude')).toBeInTheDocument());

    fireEvent.click(screen.getByText('Edit'));

    await waitFor(() => expect(screen.getByText('Edit Provider')).toBeInTheDocument());

    fireEvent.click(screen.getByText('Update'));

    await waitFor(() => {
      const fetchMock = (global as unknown as { fetch?: unknown }).fetch as jest.Mock;
      const updateCalls = fetchMock.mock.calls.filter(
        (call: [string, RequestInit?]) =>
          call[0] === '/api/providers/p-claude' && call[1]?.method === 'PUT',
      );
      expect(updateCalls.length).toBeGreaterThan(0);
      const body = JSON.parse(updateCalls[0][1].body as string);
      expect(body).not.toHaveProperty('name');
    });
  });
});

describe('ProvidersPage - provider models management', () => {
  const opencodeProvider = {
    id: 'p-opencode',
    name: 'opencode',
    binPath: '/usr/local/bin/opencode',
    autoCompactThreshold: null,
    mcpConfigured: true,
    mcpEndpoint: 'http://127.0.0.1:3000/mcp',
    mcpRegisteredAt: '2024-01-01',
    createdAt: '2024-01-01',
    updatedAt: '2024-01-01',
  };

  const codexProvider = {
    id: 'p-codex',
    name: 'codex',
    binPath: '/usr/local/bin/codex',
    autoCompactThreshold: null,
    mcpConfigured: true,
    mcpEndpoint: 'http://127.0.0.1:3000/mcp',
    mcpRegisteredAt: '2024-01-01',
    createdAt: '2024-01-01',
    updatedAt: '2024-01-01',
  };

  const agyProvider = {
    id: 'p-agy',
    name: 'agy',
    binPath: '/usr/local/bin/agy',
    autoCompactThreshold: null,
    mcpConfigured: true,
    mcpEndpoint: 'http://127.0.0.1:3000/mcp',
    mcpRegisteredAt: '2024-01-01',
    createdAt: '2024-01-01',
    updatedAt: '2024-01-01',
  };

  const modelsByProvider: Record<
    string,
    Array<{ id: string; providerId: string; name: string }>
  > = {
    'p-opencode': [
      { id: 'm-1', providerId: 'p-opencode', name: 'opencode/model-a' },
      { id: 'm-2', providerId: 'p-opencode', name: 'opencode/model-b' },
    ],
    'p-codex': [{ id: 'm-3', providerId: 'p-codex', name: 'openai/gpt-5' }],
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function setupFetch(providers: any[]) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as unknown as { fetch: unknown }).fetch = jest.fn(
      (url: string, options?: RequestInit) => {
        if (url === '/api/providers' && (!options || !options.method)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              items: providers,
              total: providers.length,
              limit: 100,
              offset: 0,
            }),
          });
        }
        if (url.startsWith('/api/preflight')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              overall: 'pass',
              checks: [],
              providers: providers.map((p) => ({
                id: p.id,
                mcpStatus: p.mcpConfigured ? 'pass' : 'warn',
              })),
              supportedMcpProviders: ['claude', 'codex', 'opencode'],
              timestamp: new Date().toISOString(),
            }),
          });
        }
        if (url.match(/^\/api\/providers\/[^/]+\/models$/) && (!options || !options.method)) {
          const providerId = url.split('/')[3];
          const models = modelsByProvider[providerId] ?? [];
          return Promise.resolve({
            ok: true,
            json: async () =>
              models.map((model, index) => ({
                ...model,
                position: index,
                createdAt: '2024-01-01',
                updatedAt: '2024-01-01',
              })),
          });
        }
        if (url.match(/^\/api\/providers\/[^/]+\/models$/) && options?.method === 'POST') {
          const body = JSON.parse(options.body as string);
          return Promise.resolve({
            ok: true,
            json: async () => ({
              id: 'm-new',
              providerId: url.split('/')[3],
              name: body.name,
              position: 0,
              createdAt: '2024-01-01',
              updatedAt: '2024-01-01',
            }),
          });
        }
        if (
          url.match(/^\/api\/providers\/[^/]+\/models\/discover$/) &&
          options?.method === 'POST'
        ) {
          return Promise.resolve({
            ok: true,
            json: async () => ({ added: ['new-1', 'new-2'], existing: ['old-1'], total: 3 }),
          });
        }
        if (url.match(/^\/api\/providers\/[^/]+\/models\/[^/]+$/) && options?.method === 'DELETE') {
          return Promise.resolve({
            ok: true,
            json: async () => ({ success: true }),
          });
        }
        if (url.match(/\/api\/providers\/[\w-]+$/) && options?.method === 'PUT') {
          const id = url.split('/').pop()!;
          const body = JSON.parse(options.body as string);
          const existing = providers.find((p: { id: string }) => p.id === id);
          return Promise.resolve({
            ok: true,
            json: async () => ({ ...existing, ...body, updatedAt: new Date().toISOString() }),
          });
        }
        return Promise.resolve({ ok: false });
      },
    );
  }

  beforeEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (Element as unknown as { prototype: { scrollIntoView: unknown } }).prototype.scrollIntoView =
      jest.fn();
  });

  it('fetches models on page load and shows correct collapsed model count', async () => {
    setupFetch([opencodeProvider]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('opencode')).toBeInTheDocument());

    const fetchMock = (global as unknown as { fetch?: unknown }).fetch as jest.Mock;
    const modelCallsOnLoad = fetchMock.mock.calls.filter(
      (call: [string, RequestInit?]) =>
        call[0] === '/api/providers/p-opencode/models' && (!call[1] || !call[1].method),
    );
    expect(modelCallsOnLoad.length).toBeGreaterThan(0);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Models \(2\)/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Models \(/i }));

    await waitFor(() => expect(screen.getByText('opencode/model-a')).toBeInTheDocument());
  });

  it('adds and deletes models from the models section', async () => {
    setupFetch([opencodeProvider]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('opencode')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /Models \(/i }));
    await waitFor(() => expect(screen.getByText('opencode/model-a')).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText('Add Model'), {
      target: { value: 'opencode/model-new' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add Model' }));

    await waitFor(() => {
      const fetchMock = (global as unknown as { fetch?: unknown }).fetch as jest.Mock;
      const postCalls = fetchMock.mock.calls.filter(
        (call: [string, RequestInit?]) =>
          call[0] === '/api/providers/p-opencode/models' && call[1]?.method === 'POST',
      );
      expect(postCalls.length).toBeGreaterThan(0);
      const postBody = JSON.parse(postCalls[0][1].body as string);
      expect(postBody).toEqual({ name: 'opencode/model-new' });
    });

    fireEvent.click(screen.getByRole('button', { name: 'Delete model opencode/model-a' }));
    await waitFor(() => expect(screen.getByText('Delete Model')).toBeInTheDocument());
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

    await waitFor(() => {
      const fetchMock = (global as unknown as { fetch?: unknown }).fetch as jest.Mock;
      const deleteCalls = fetchMock.mock.calls.filter(
        (call: [string, RequestInit?]) =>
          call[0] === '/api/providers/p-opencode/models/m-1' && call[1]?.method === 'DELETE',
      );
      expect(deleteCalls.length).toBeGreaterThan(0);
    });
  });

  it('shows Auto Discover only for providers with model discovery and calls discover endpoint', async () => {
    setupFetch([opencodeProvider, codexProvider, agyProvider]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('opencode')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText('codex')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText('agy')).toBeInTheDocument());

    for (const button of screen.getAllByRole('button', { name: /Models \(/i })) {
      fireEvent.click(button);
    }

    // opencode and agy discover models; codex does not.
    const discoverButtons = await screen.findAllByRole('button', { name: /Auto Discover/i });
    expect(discoverButtons).toHaveLength(2);
    for (const button of discoverButtons) fireEvent.click(button);

    await waitFor(() => {
      const fetchMock = (global as unknown as { fetch?: unknown }).fetch as jest.Mock;
      const discovered = fetchMock.mock.calls
        .filter(
          (call: [string, RequestInit?]) =>
            /\/models\/discover$/.test(call[0]) && call[1]?.method === 'POST',
        )
        .map((call: [string, RequestInit?]) => call[0]);
      expect(new Set(discovered)).toEqual(
        new Set([
          '/api/providers/p-opencode/models/discover',
          '/api/providers/p-agy/models/discover',
        ]),
      );
    });
  });

  it('invalidates provider-models caches across contexts after add/delete/discover', async () => {
    setupFetch([opencodeProvider]);
    const queryClient = createQueryClient();
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    renderWithQuery(<ProvidersPage />, queryClient);
    await waitFor(() => expect(screen.getByText('opencode')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /Models \(/i }));
    await waitFor(() => expect(screen.getByText('opencode/model-a')).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText('Add Model'), {
      target: { value: 'opencode/model-new' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add Model' }));
    await waitFor(() => {
      expect(
        invalidateSpy.mock.calls.some(
          ([arg]) =>
            (arg as { queryKey?: unknown[] })?.queryKey?.length === 1 &&
            (arg as { queryKey?: unknown[] })?.queryKey?.[0] === 'provider-models',
        ),
      ).toBe(true);
    });

    invalidateSpy.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Delete model opencode/model-a' }));
    await waitFor(() => expect(screen.getByText('Delete Model')).toBeInTheDocument());
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => {
      expect(
        invalidateSpy.mock.calls.some(
          ([arg]) =>
            (arg as { queryKey?: unknown[] })?.queryKey?.length === 1 &&
            (arg as { queryKey?: unknown[] })?.queryKey?.[0] === 'provider-models',
        ),
      ).toBe(true);
    });

    invalidateSpy.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /Auto Discover/i }));
    await waitFor(() => {
      expect(
        invalidateSpy.mock.calls.some(
          ([arg]) =>
            (arg as { queryKey?: unknown[] })?.queryKey?.length === 1 &&
            (arg as { queryKey?: unknown[] })?.queryKey?.[0] === 'provider-models',
        ),
      ).toBe(true);
    });
  });

  it('closes delete confirmation dialog when delete request fails', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as unknown as { fetch: unknown }).fetch = jest.fn(
      (url: string, options?: RequestInit) => {
        if (url === '/api/providers' && (!options || !options.method)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({ items: [opencodeProvider], total: 1, limit: 100, offset: 0 }),
          });
        }
        if (url.startsWith('/api/preflight')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              overall: 'pass',
              checks: [],
              providers: [{ id: opencodeProvider.id, mcpStatus: 'pass' }],
              supportedMcpProviders: ['opencode'],
              timestamp: new Date().toISOString(),
            }),
          });
        }
        if (url === '/api/providers/p-opencode/models' && (!options || !options.method)) {
          return Promise.resolve({
            ok: true,
            json: async () => [
              {
                id: 'm-1',
                providerId: 'p-opencode',
                name: 'opencode/model-a',
                position: 0,
                createdAt: '2024-01-01',
                updatedAt: '2024-01-01',
              },
            ],
          });
        }
        if (url === '/api/providers/p-opencode/models/m-1' && options?.method === 'DELETE') {
          return Promise.resolve({
            ok: false,
            json: async () => ({ message: 'Delete failed on server' }),
          });
        }
        return Promise.resolve({ ok: false });
      },
    );

    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('opencode')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /Models \(/i }));
    await waitFor(() => expect(screen.getByText('opencode/model-a')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Delete model opencode/model-a' }));
    await waitFor(() => expect(screen.getByText('Delete Model')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => {
      expect(screen.queryByText('Delete Model')).not.toBeInTheDocument();
    });
  });

  it('preselects OpenCode in edit dialog for opencode providers', async () => {
    setupFetch([opencodeProvider]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('opencode')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(screen.getByText('Edit Provider')).toBeInTheDocument());
    expect(screen.getByLabelText('Provider Type')).toHaveTextContent('OpenCode');
  });
});

// ============================================
// Sync to Projects tests
// ============================================

describe('ProvidersPage - create provider auto-propagation', () => {
  it('create-provider sends POST and receives { provider, sync } response', async () => {
    const mockProvider = {
      id: 'p1',
      name: 'claude',
      binPath: '/usr/local/bin/claude',
      autoCompactThreshold: null,
      mcpConfigured: false,
      mcpEndpoint: null,
      mcpRegisteredAt: null,
      createdAt: '2024-01-01',
      updatedAt: '2024-01-01',
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as unknown as { fetch: unknown }).fetch = jest.fn(
      (url: string, options?: RequestInit) => {
        if (url === '/api/providers' && (!options || !options.method || options.method === 'GET')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({ items: [], total: 0, limit: 100, offset: 0 }),
          });
        }
        if (url.startsWith('/api/preflight')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              overall: 'pass',
              checks: [],
              providers: [],
              supportedMcpProviders: ['claude', 'codex', 'opencode'],
              timestamp: new Date().toISOString(),
            }),
          });
        }
        if (url === '/api/providers' && options?.method === 'POST') {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              provider: { ...mockProvider, id: 'new-p' },
              sync: {
                providerId: 'new-p',
                insertedCount: 3,
                affectedProjectIds: ['proj-1'],
                skippedExistingCount: 0,
                skippedConflictCount: 0,
                warnings: [],
                excludedAuthorCount: 0,
                scopeConfigHash: 'test',
              },
            }),
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({}) });
      },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (Element as unknown as { prototype: { scrollIntoView: unknown } }).prototype.scrollIntoView =
      jest.fn();

    renderWithQuery(<ProvidersPage />);

    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Providers' })).toBeInTheDocument(),
    );

    fireEvent.click(screen.getAllByText('Add Provider')[0]);
    await waitFor(() =>
      expect(screen.getByText('Add Provider', { selector: 'h2' })).toBeInTheDocument(),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => {
      const fetchMock = (global as unknown as { fetch?: unknown }).fetch as jest.Mock;
      const createCalls = fetchMock.mock.calls.filter(
        (call) => call[0] === '/api/providers' && call[1]?.method === 'POST',
      );
      expect(createCalls.length).toBeGreaterThan(0);
    });
  });
});

// ============================================
// Rescan button tests
// ============================================

describe('ProvidersPage - Rescan', () => {
  function setupRescanFetch(rescanResult?: {
    discovered: Array<{ name: string; binPath: string }>;
    alreadyPresent: string[];
    notFound: string[];
    syncResults: Array<{ providerId: string; insertedCount: number }>;
  }) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as unknown as { fetch: unknown }).fetch = jest.fn(
      (url: string, options?: RequestInit) => {
        if (url === '/api/providers' && (!options || !options.method || options.method === 'GET')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({ items: [], total: 0, limit: 100, offset: 0 }),
          });
        }
        if (url.startsWith('/api/preflight')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              overall: 'pass',
              checks: [],
              providers: [],
              supportedMcpProviders: ['claude', 'codex', 'opencode'],
              timestamp: new Date().toISOString(),
            }),
          });
        }
        if (url === '/api/providers/rescan' && options?.method === 'POST') {
          return Promise.resolve({
            ok: true,
            json: async () =>
              rescanResult ?? {
                discovered: [{ name: 'claude', binPath: '/usr/bin/claude' }],
                alreadyPresent: ['codex'],
                notFound: ['opencode'],
                syncResults: [{ providerId: 'p1', insertedCount: 3 }],
              },
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({}) });
      },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (Element as unknown as { prototype: { scrollIntoView: unknown } }).prototype.scrollIntoView =
      jest.fn();
  }

  it('invalidates queries after successful rescan', async () => {
    setupRescanFetch();
    const qc = createQueryClient();
    const invalidateSpy = jest.spyOn(qc, 'invalidateQueries');
    renderWithQuery(<ProvidersPage />, qc);

    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Providers' })).toBeInTheDocument(),
    );

    fireEvent.click(screen.getByRole('button', { name: /rescan/i }));

    await waitFor(() => {
      const predicateCalls = invalidateSpy.mock.calls.filter(
        (call) => call[0] && typeof (call[0] as { predicate?: unknown }).predicate === 'function',
      );
      expect(predicateCalls.length).toBeGreaterThan(0);
    });
    expect(global.fetch).toHaveBeenCalledWith(
      '/api/providers/rescan',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('reports the rescan failure to the user', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as unknown as { fetch: unknown }).fetch = jest.fn(
      (url: string, options?: RequestInit) => {
        if (url === '/api/providers' && (!options || !options.method || options.method === 'GET')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({ items: [], total: 0, limit: 100, offset: 0 }),
          });
        }
        if (url.startsWith('/api/preflight')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              overall: 'pass',
              checks: [],
              providers: [],
              supportedMcpProviders: [],
              timestamp: new Date().toISOString(),
            }),
          });
        }
        if (url === '/api/providers/rescan' && options?.method === 'POST') {
          return Promise.resolve({
            ok: false,
            json: async () => ({ message: 'Rescan failed: internal error' }),
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({}) });
      },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (Element as unknown as { prototype: { scrollIntoView: unknown } }).prototype.scrollIntoView =
      jest.fn();

    renderWithQuery(<ProvidersPage />);
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Providers' })).toBeInTheDocument(),
    );

    fireEvent.click(screen.getByRole('button', { name: /rescan/i }));

    await waitFor(() => {
      const fetchMock = (global as unknown as { fetch?: unknown }).fetch as jest.Mock;
      const rescanCalls = fetchMock.mock.calls.filter(
        (call) => call[0] === '/api/providers/rescan' && call[1]?.method === 'POST',
      );
      expect(rescanCalls.length).toBeGreaterThan(0);
    });

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Rescan failed',
          description: 'Rescan failed: internal error',
          variant: 'destructive',
        }),
      ),
    );
  });
});

// ============================================
// MCP badge + Configure button state coverage
// ============================================

describe('ProvidersPage - MCP badge and Configure MCP button states', () => {
  const baseProvider = {
    id: 'p-badge',
    name: 'codex',
    binPath: '/usr/local/bin/codex',
    autoCompactThreshold: null,
    mcpConfigured: false,
    mcpEndpoint: null,
    mcpRegisteredAt: null,
    createdAt: '2024-01-01',
    updatedAt: '2024-01-01',
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function setupFetch(preflightProviders: any[], preflightOk = true, neverResolve = false) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as unknown as { fetch: unknown }).fetch = jest.fn(
      (url: string, options?: RequestInit) => {
        if (url === '/api/providers' && (!options || !options.method)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({ items: [baseProvider], total: 1, limit: 100, offset: 0 }),
          });
        }
        if (url.startsWith('/api/preflight')) {
          if (neverResolve) return new Promise(() => {});
          return Promise.resolve({
            ok: preflightOk,
            json: async () => ({
              overall: 'pass',
              checks: [],
              providers: preflightProviders,
              supportedMcpProviders: ['codex', 'claude', 'opencode'],
              timestamp: new Date().toISOString(),
            }),
          });
        }
        return Promise.resolve({ ok: false });
      },
    );
  }

  beforeEach(() => {
    mockSelectedProject = null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (Element as unknown as { prototype: { scrollIntoView: unknown } }).prototype.scrollIntoView =
      jest.fn();
  });

  it('shows MCP OK badge and hides Configure button when mcpStatus is pass (unused provider)', async () => {
    mockSelectedProject = { id: 'proj-1', rootPath: '/proj-1' };
    setupFetch([
      {
        id: 'p-badge',
        name: 'codex',
        status: 'pass',
        message: 'OK',
        binPath: null,
        binaryStatus: 'pass',
        binaryMessage: 'OK',
        mcpStatus: 'pass',
        usedByAgents: [],
      },
    ]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('codex')).toBeInTheDocument());
    expect(screen.getByText('MCP OK')).toHaveClass(
      'bg-status-ok/10',
      'text-status-ok',
      'border-status-ok/40',
    );
    expect(screen.getByText('MCP OK').parentElement).toHaveClass('bg-background');
    expect(screen.queryByRole('button', { name: /configure mcp/i })).not.toBeInTheDocument();
  });

  it('shows MCP WARN badge and enabled Configure button when mcpStatus is warn (unused provider)', async () => {
    mockSelectedProject = { id: 'proj-1', rootPath: '/proj-1' };
    setupFetch([
      {
        id: 'p-badge',
        name: 'codex',
        status: 'warn',
        message: 'Not configured',
        binPath: null,
        binaryStatus: 'pass',
        binaryMessage: 'OK',
        mcpStatus: 'warn',
        mcpMessage: 'Not configured',
        usedByAgents: [],
      },
    ]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('codex')).toBeInTheDocument());
    expect(screen.getByText('MCP WARN')).toHaveClass(
      'bg-status-warn/10',
      'text-status-warn',
      'border-status-warn/40',
    );
    expect(screen.getByText('MCP WARN').parentElement).toHaveClass('bg-background');
    const configBtn = screen.getByRole('button', { name: /configure mcp/i });
    expect(configBtn).toBeInTheDocument();
    expect(configBtn).not.toBeDisabled();
  });

  it('shows amber MCP WARN badge and disabled Configure button when requiresProjectContext and no project selected', async () => {
    mockSelectedProject = null;
    setupFetch([
      {
        id: 'p-badge',
        name: 'codex',
        status: 'warn',
        message: 'Requires project context',
        binPath: null,
        binaryStatus: 'pass',
        binaryMessage: 'OK',
        mcpStatus: 'warn',
        requiresProjectContext: true,
      },
    ]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('codex')).toBeInTheDocument());
    expect(screen.getByText('MCP WARN')).toBeInTheDocument();
    const configBtn = screen.getByRole('button', { name: /configure mcp/i });
    expect(configBtn).toBeDisabled();
  });

  it.each([
    { state: 'loading', success: true, loading: true, text: /Checking/ },
    { state: 'failure', success: false, loading: false, text: /Check failed/ },
    { state: 'missing', success: true, loading: false, text: /MCP —/ },
  ])('renders $state preflight without Configure', async ({ success, loading, text }) => {
    setupFetch([], success, loading);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('codex')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText(text)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /configure mcp/i })).not.toBeInTheDocument();
  });
});

// ============================================
// Mutation → preflight invalidation
// ============================================

describe('ProvidersPage - CRUD mutations invalidate preflight query', () => {
  const provider = {
    id: 'p-mut',
    name: 'codex',
    binPath: '/usr/local/bin/codex',
    autoCompactThreshold: null,
    mcpConfigured: false,
    mcpEndpoint: null,
    mcpRegisteredAt: null,
    createdAt: '2024-01-01',
    updatedAt: '2024-01-01',
  };

  beforeEach(() => {
    mockSelectedProject = null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (Element as unknown as { prototype: { scrollIntoView: unknown } }).prototype.scrollIntoView =
      jest.fn();
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function setupFetch(providers: any[]) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as unknown as { fetch: unknown }).fetch = jest.fn(
      (url: string, options?: RequestInit) => {
        if (url === '/api/providers' && (!options || !options.method)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              items: providers,
              total: providers.length,
              limit: 100,
              offset: 0,
            }),
          });
        }
        if (url.startsWith('/api/preflight')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              overall: 'pass',
              checks: [],
              providers: providers.map((p) => ({
                id: p.id,
                name: p.name,
                status: 'pass',
                message: 'OK',
                binPath: null,
                binaryStatus: 'pass',
                binaryMessage: 'OK',
                mcpStatus: p.mcpConfigured ? ('pass' as const) : ('warn' as const),
              })),
              supportedMcpProviders: ['codex', 'claude', 'opencode'],
              timestamp: new Date().toISOString(),
            }),
          });
        }
        if (url === '/api/providers' && options?.method === 'POST') {
          const body = JSON.parse(options.body as string);
          return Promise.resolve({
            ok: true,
            json: async () => ({
              provider: {
                id: 'p-new',
                ...body,
                mcpConfigured: false,
                mcpEndpoint: null,
                mcpRegisteredAt: null,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
              sync: null,
            }),
          });
        }
        if (url.match(/\/api\/providers\/[\w-]+$/) && options?.method === 'PUT') {
          const body = JSON.parse(options.body as string);
          const id = url.split('/').pop()!;
          const existing = providers.find((p) => p.id === id);
          return Promise.resolve({
            ok: true,
            json: async () => ({ ...existing, ...body, updatedAt: new Date().toISOString() }),
          });
        }
        if (url.match(/\/api\/providers\/[\w-]+$/) && options?.method === 'DELETE') {
          return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
        }
        return Promise.resolve({ ok: false });
      },
    );
  }

  it('create mutation invalidates preflight providers-page query on success', async () => {
    setupFetch([]);
    const qc = createQueryClient();
    const invalidateSpy = jest.spyOn(qc, 'invalidateQueries');
    renderWithQuery(<ProvidersPage />, qc);
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Providers' })).toBeInTheDocument(),
    );

    fireEvent.click(screen.getAllByText('Add Provider')[0]);
    await waitFor(() =>
      expect(screen.getByText('Add Provider', { selector: 'h2' })).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => {
      const preflightPageInvalidated = invalidateSpy.mock.calls.some(([arg]) => {
        const key = (arg as { queryKey?: unknown[] })?.queryKey;
        return Array.isArray(key) && key[0] === 'preflight' && key[1] === 'providers-page';
      });
      expect(preflightPageInvalidated).toBe(true);
    });
  });

  it('delete mutation invalidates preflight providers-page query on success', async () => {
    setupFetch([provider]);
    const qc = createQueryClient();
    const invalidateSpy = jest.spyOn(qc, 'invalidateQueries');
    renderWithQuery(<ProvidersPage />, qc);
    await waitFor(() => expect(screen.getByText('codex')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /^delete$/i }));
    await waitFor(() => expect(screen.getByText('Delete Provider')).toBeInTheDocument());
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /^delete$/i }));

    await waitFor(() => {
      const preflightPageInvalidated = invalidateSpy.mock.calls.some(([arg]) => {
        const key = (arg as { queryKey?: unknown[] })?.queryKey;
        return Array.isArray(key) && key[0] === 'preflight' && key[1] === 'providers-page';
      });
      expect(preflightPageInvalidated).toBe(true);
    });
  });

  it('update mutation invalidates preflight providers-page query on success', async () => {
    setupFetch([provider]);
    const qc = createQueryClient();
    const invalidateSpy = jest.spyOn(qc, 'invalidateQueries');
    renderWithQuery(<ProvidersPage />, qc);
    await waitFor(() => expect(screen.getByText('codex')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /^edit$/i }));
    await waitFor(() => expect(screen.getByText('Edit Provider')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /^update$/i }));

    await waitFor(() => {
      const preflightPageInvalidated = invalidateSpy.mock.calls.some(([arg]) => {
        const key = (arg as { queryKey?: unknown[] })?.queryKey;
        return Array.isArray(key) && key[0] === 'preflight' && key[1] === 'providers-page';
      });
      expect(preflightPageInvalidated).toBe(true);
    });
  });
});

// ============================================
// Aggregate-fail guard: mcpStatus:'fail' rendering
// ============================================

describe('ProvidersPage - aggregate-fail MCP badge guard', () => {
  const baseProvider = {
    id: 'p-fail',
    name: 'codex',
    binPath: '/usr/local/bin/codex',
    autoCompactThreshold: null,
    mcpConfigured: false,
    mcpEndpoint: null,
    mcpRegisteredAt: null,
    createdAt: '2024-01-01',
    updatedAt: '2024-01-01',
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function setupFetch(preflightProviders: any[]) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as unknown as { fetch: unknown }).fetch = jest.fn(
      (url: string, options?: RequestInit) => {
        if (url === '/api/providers' && (!options || !options.method)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({ items: [baseProvider], total: 1, limit: 100, offset: 0 }),
          });
        }
        if (url.startsWith('/api/preflight')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              overall: 'fail',
              checks: [],
              providers: preflightProviders,
              supportedMcpProviders: ['codex', 'claude', 'opencode'],
              timestamp: new Date().toISOString(),
            }),
          });
        }
        return Promise.resolve({ ok: false });
      },
    );
  }

  beforeEach(() => {
    mockSelectedProject = { id: 'proj-1', rootPath: '/proj-1' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (Element as unknown as { prototype: { scrollIntoView: unknown } }).prototype.scrollIntoView =
      jest.fn();
  });

  it('shows red MCP FAIL badge and enabled Configure button when mcpStatus is fail', async () => {
    setupFetch([
      {
        id: 'p-fail',
        name: 'codex',
        status: 'fail',
        message: 'MCP check failed',
        binPath: null,
        binaryStatus: 'pass',
        binaryMessage: 'OK',
        mcpStatus: 'fail',
        mcpMessage: 'boom',
      },
    ]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('codex')).toBeInTheDocument());
    expect(screen.getByText('MCP FAIL')).toHaveClass(
      'bg-destructive/10',
      'text-destructive',
      'border-destructive/40',
    );
    expect(screen.getByText('MCP FAIL').parentElement).toHaveClass('bg-background');
    const configBtn = screen.getByRole('button', { name: /configure mcp/i });
    expect(configBtn).toBeInTheDocument();
    expect(configBtn).not.toBeDisabled();
  });

  // Guard: aggregate status:'fail' with mcpStatus absent must NOT render the neutral "—" badge.
  // The UI defensively derives MCP FAIL from pf.status when mcpStatus is missing, preventing
  // silent regression if the backend rejection fallback ever omits mcpStatus again.
  it('renders MCP FAIL (not neutral —) when aggregate status is fail but mcpStatus is absent', async () => {
    setupFetch([
      {
        id: 'p-fail',
        name: 'codex',
        status: 'fail',
        message: 'unexpected error',
        binPath: null,
        binaryStatus: 'warn',
        binaryMessage: 'unknown',
        // mcpStatus deliberately omitted to simulate allSettled rejection without populated mcpStatus
      },
    ]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('codex')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText('MCP FAIL')).toBeInTheDocument());
    expect(screen.queryByText('MCP —')).not.toBeInTheDocument();
  });
});

describe('ProvidersPage - provider effort levels management', () => {
  const claudeProvider = {
    id: 'p-claude',
    name: 'claude',
    binPath: '/usr/local/bin/claude',
    autoCompactThreshold: null,
    mcpConfigured: true,
    mcpEndpoint: 'http://127.0.0.1:3000/mcp',
    mcpRegisteredAt: '2024-01-01',
    createdAt: '2024-01-01',
    updatedAt: '2024-01-01',
  };

  const agyProvider = {
    ...claudeProvider,
    id: 'p-agy',
    name: 'agy',
    binPath: '/usr/local/bin/agy',
  };

  // Per-provider effort state. supportsEffort is the capability signal; empty efforts
  // is a valid manageable state (empty ≠ unsupported).
  const effortsByProvider: Record<
    string,
    Array<{ id: string; providerId: string; name: string }>
  > = {
    'p-claude': [{ id: 'e-1', providerId: 'p-claude', name: 'high' }],
  };
  const supportsByProvider: Record<string, boolean> = {
    'p-claude': true,
    'p-agy': false,
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function setupFetch(providers: any[]) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as unknown as { fetch: unknown }).fetch = jest.fn(
      (url: string, options?: RequestInit) => {
        if (url === '/api/providers' && (!options || !options.method)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              items: providers,
              total: providers.length,
              limit: 100,
              offset: 0,
            }),
          });
        }
        if (url.startsWith('/api/preflight')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              overall: 'pass',
              checks: [],
              providers: providers.map((p) => ({
                id: p.id,
                mcpStatus: p.mcpConfigured ? 'pass' : 'warn',
              })),
              supportedMcpProviders: ['claude', 'codex', 'opencode'],
              timestamp: new Date().toISOString(),
            }),
          });
        }
        // Models endpoint — return empty so the sibling Models section doesn't interfere.
        if (url.match(/^\/api\/providers\/[^/]+\/models$/) && (!options || !options.method)) {
          return Promise.resolve({ ok: true, json: async () => [] });
        }
        // Efforts GET → capability-gated response shape.
        if (url.match(/^\/api\/providers\/[^/]+\/efforts$/) && (!options || !options.method)) {
          const providerId = url.split('/')[3];
          const efforts = effortsByProvider[providerId] ?? [];
          return Promise.resolve({
            ok: true,
            json: async () => ({
              efforts: efforts.map((effort, index) => ({
                ...effort,
                position: index,
                createdAt: '2024-01-01',
                updatedAt: '2024-01-01',
              })),
              supportsEffort: supportsByProvider[providerId] ?? false,
              requiresModelForEffort: false,
            }),
          });
        }
        if (url.match(/^\/api\/providers\/[^/]+\/efforts$/) && options?.method === 'POST') {
          const body = JSON.parse(options.body as string);
          return Promise.resolve({
            ok: true,
            json: async () => ({
              id: 'e-new',
              providerId: url.split('/')[3],
              name: body.name,
              position: 0,
              createdAt: '2024-01-01',
              updatedAt: '2024-01-01',
            }),
          });
        }
        if (
          url.match(/^\/api\/providers\/[^/]+\/efforts\/[^/]+$/) &&
          options?.method === 'DELETE'
        ) {
          return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
        }
        if (url.match(/\/api\/providers\/[\w-]+$/) && options?.method === 'PUT') {
          return Promise.resolve({ ok: true, json: async () => providers[0] });
        }
        return Promise.resolve({ ok: false });
      },
    );
  }

  beforeEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (Element as unknown as { prototype: { scrollIntoView: unknown } }).prototype.scrollIntoView =
      jest.fn();
  });

  it('shows the effort section with add affordance for a capable provider even when empty (empty ≠ unsupported)', async () => {
    // Capable provider with NO effort values yet — section must still render + be usable.
    effortsByProvider['p-claude'] = [];
    setupFetch([claudeProvider]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('claude')).toBeInTheDocument());

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Effort Levels \(0\)/i })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /Effort Levels \(/i }));

    await waitFor(() =>
      expect(screen.getByText('No effort levels configured.')).toBeInTheDocument(),
    );
    expect(screen.getByLabelText('Add Effort Level')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add Effort Level' })).toBeInTheDocument();
  });

  it('hides the effort section entirely for a non-capable provider (agy)', async () => {
    setupFetch([agyProvider]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('agy')).toBeInTheDocument());

    // The effort query resolves with supportsEffort:false → section renders nothing.
    await waitFor(() => {
      const effortCalls = (
        (global as unknown as { fetch?: unknown }).fetch as jest.Mock
      ).mock.calls.filter(
        (call: [string, RequestInit?]) =>
          call[0] === '/api/providers/p-agy/efforts' && (!call[1] || !call[1].method),
      );
      expect(effortCalls.length).toBeGreaterThan(0);
    });
    expect(screen.queryByText(/Effort Levels/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Add Effort Level')).not.toBeInTheDocument();
  });

  it('adds and deletes effort levels from the effort section (themed confirm dialog)', async () => {
    effortsByProvider['p-claude'] = [{ id: 'e-1', providerId: 'p-claude', name: 'high' }];
    setupFetch([claudeProvider]);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('claude')).toBeInTheDocument());

    // The effort section renders null until the capability query resolves (unlike
    // Models, which always renders), so await the button before expanding.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Effort Levels \(1\)/i })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /Effort Levels \(/i }));
    await waitFor(() => expect(screen.getByText('high')).toBeInTheDocument());

    // Add
    fireEvent.change(screen.getByLabelText('Add Effort Level'), { target: { value: 'max' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add Effort Level' }));
    await waitFor(() => {
      const postCalls = (
        (global as unknown as { fetch?: unknown }).fetch as jest.Mock
      ).mock.calls.filter(
        (call: [string, RequestInit?]) =>
          call[0] === '/api/providers/p-claude/efforts' && call[1]?.method === 'POST',
      );
      expect(postCalls.length).toBeGreaterThan(0);
      expect(JSON.parse(postCalls[0][1].body as string)).toEqual({ name: 'max' });
    });

    // Delete via themed dialog (not window.confirm)
    fireEvent.click(screen.getByRole('button', { name: 'Delete effort level high' }));
    await waitFor(() => expect(screen.getByText('Delete Effort Level')).toBeInTheDocument());
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => {
      const deleteCalls = (
        (global as unknown as { fetch?: unknown }).fetch as jest.Mock
      ).mock.calls.filter(
        (call: [string, RequestInit?]) =>
          call[0] === '/api/providers/p-claude/efforts/e-1' && call[1]?.method === 'DELETE',
      );
      expect(deleteCalls.length).toBeGreaterThan(0);
    });
  });

  it('invalidates provider-efforts caches across contexts after add/delete', async () => {
    effortsByProvider['p-claude'] = [{ id: 'e-1', providerId: 'p-claude', name: 'high' }];
    setupFetch([claudeProvider]);
    const queryClient = createQueryClient();
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    renderWithQuery(<ProvidersPage />, queryClient);
    await waitFor(() => expect(screen.getByText('claude')).toBeInTheDocument());

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Effort Levels \(1\)/i })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /Effort Levels \(/i }));
    await waitFor(() => expect(screen.getByText('high')).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText('Add Effort Level'), { target: { value: 'max' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add Effort Level' }));
    await waitFor(() => {
      expect(
        invalidateSpy.mock.calls.some(
          ([arg]) =>
            (arg as { queryKey?: unknown[] })?.queryKey?.length === 1 &&
            (arg as { queryKey?: unknown[] })?.queryKey?.[0] === 'provider-efforts',
        ),
      ).toBe(true);
    });

    invalidateSpy.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Delete effort level high' }));
    await waitFor(() => expect(screen.getByText('Delete Effort Level')).toBeInTheDocument());
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => {
      expect(
        invalidateSpy.mock.calls.some(
          ([arg]) =>
            (arg as { queryKey?: unknown[] })?.queryKey?.length === 1 &&
            (arg as { queryKey?: unknown[] })?.queryKey?.[0] === 'provider-efforts',
        ),
      ).toBe(true);
    });
  });
});

// ============================================
// CLI versions section + managed Binary Path
// ============================================

describe('ProvidersPage - CLI versions section and managed Binary Path', () => {
  const managedClaude = {
    id: 'p-claude',
    name: 'claude',
    binPath: '/home/user/.local/share/devchain/provider-clis/bin/claude',
    autoCompactThreshold: null,
    claudeLaunchSettingsJson: null,
    mcpConfigured: true,
    mcpEndpoint: 'http://127.0.0.1:3000/mcp',
    mcpRegisteredAt: '2024-01-01',
    createdAt: '2024-01-01',
    updatedAt: '2024-01-01',
  };

  function clisOverview(managed: boolean) {
    const entry = (name: string) => ({
      provider: name,
      npmPackage: name,
      setting: { version: 'latest', homeManaged: name === 'claude' ? managed : false },
      lookup: {
        latestVersion: '2.1.285',
        versions: ['2.1.285'],
        checkedAt: '2026-09-28T10:00:00.000Z',
        error: null,
      },
      install: {
        desiredVersion: 'latest',
        installedVersion: name === 'claude' && managed ? '2.1.285' : null,
        state: 'idle',
        error: null,
        checkedAt: '2026-09-28T10:00:00.000Z',
      },
    });
    return {
      providers: {
        claude: entry('claude'),
        codex: entry('codex'),
        copilot: entry('copilot'),
        devin: entry('devin'),
        opencode: entry('opencode'),
      },
    };
  }

  let updateCalls: Array<{ url: string; body: Record<string, unknown> }> = [];

  function setupFetch(managed: boolean) {
    updateCalls = [];
    (global as unknown as { fetch: unknown }).fetch = jest.fn(
      (url: string, options?: RequestInit) => {
        if (url === '/api/providers' && (!options || !options.method)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({ items: [managedClaude], total: 1, limit: 100, offset: 0 }),
          });
        }
        if (url === '/api/provider-clis' && (!options || !options.method)) {
          return Promise.resolve({ ok: true, json: async () => clisOverview(managed) });
        }
        if (url === '/api/remotes' && (!options || !options.method)) {
          return Promise.resolve({ ok: true, json: async () => ({ items: [] }) });
        }
        if (url === '/api/providers/p-claude/models' && (!options || !options.method)) {
          return Promise.resolve({ ok: true, json: async () => [] });
        }
        if (url === '/api/providers/p-claude/efforts' && (!options || !options.method)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              efforts: [],
              supportsEffort: false,
              requiresModelForEffort: false,
            }),
          });
        }
        if (url.startsWith('/api/preflight')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              overall: 'pass',
              checks: [],
              providers: [{ id: 'p-claude', mcpStatus: 'pass' }],
              supportedMcpProviders: ['claude', 'codex', 'opencode'],
              timestamp: new Date().toISOString(),
            }),
          });
        }
        if (url === '/api/providers/p-claude' && options?.method === 'PUT') {
          updateCalls.push({ url, body: JSON.parse(options.body as string) });
          return Promise.resolve({
            ok: true,
            json: async () => ({ ...managedClaude, ...JSON.parse(options.body as string) }),
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({}) });
      },
    );
  }

  beforeEach(() => {
    mockBackendContext = undefined;
    (Element as unknown as { prototype: { scrollIntoView: unknown } }).prototype.scrollIntoView =
      jest.fn();
  });

  it('shows the provider cards first and CLI versions on its own tab', async () => {
    setupFetch(false);
    renderWithQuery(<ProvidersPage />);

    await waitFor(() => expect(screen.getByText('claude')).toBeInTheDocument());
    expect(screen.getByRole('tab', { name: /^Providers/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByRole('tab', { name: /^Providers/ })).toHaveTextContent('Providers1');
    expect(screen.queryByRole('region', { name: 'CLI versions' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Rescan' })).toBeInTheDocument();

    await openTab('CLI versions');

    expect(await screen.findByRole('region', { name: 'CLI versions' })).toBeInTheDocument();

    expect(screen.queryByText('claude')).not.toBeInTheDocument();
    // Rescan and Add Provider belong to the provider cards.
    expect(screen.queryByRole('button', { name: 'Rescan' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add Provider' })).not.toBeInTheDocument();
  });

  it('opens the CLI versions tab from the tab in the URL', async () => {
    setupFetch(false);
    renderWithQuery(<ProvidersPage />, undefined, '/providers?tab=cli-versions');

    expect(await screen.findByRole('region', { name: 'CLI versions' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'CLI versions' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it.each([true, false])('renders managed binary path: %s', async (managed) => {
    setupFetch(managed);
    renderWithQuery(<ProvidersPage />);
    const path = '/home/user/.local/share/devchain/provider-clis/bin/claude';
    if (managed) {
      await screen.findByText('Auto-update');
      expect(screen.queryByText(path)).not.toBeInTheDocument();
    } else expect(await screen.findByText(path)).toBeInTheDocument();
  });

  it('asks before a Binary Path edit switches a managed provider to own install', async () => {
    setupFetch(true);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('claude')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const binInput = (await screen.findByLabelText('Binary Path')) as HTMLInputElement;
    fireEvent.change(binInput, { target: { value: '/usr/local/bin/claude' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));

    const dialog = await screen.findByRole('dialog', { name: 'Switch to your own install?' });
    expect(updateCalls).toHaveLength(0);

    // Cancel keeps the provider untouched; the still-open edit dialog then closes.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(updateCalls).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Edit Provider' })).not.toBeInTheDocument(),
    );

    // Confirm saves the custom path (the switch to own install is server-side).
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const binInput2 = (await screen.findByLabelText('Binary Path')) as HTMLInputElement;
    fireEvent.change(binInput2, { target: { value: '/usr/local/bin/claude' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    const dialog2 = await screen.findByRole('dialog', { name: 'Switch to your own install?' });
    fireEvent.click(within(dialog2).getByRole('button', { name: 'Save and switch' }));

    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]?.body.binPath).toBe('/usr/local/bin/claude');
  });

  it('saves a Binary Path edit on an unmanaged provider without confirmation', async () => {
    setupFetch(false);
    renderWithQuery(<ProvidersPage />);
    await waitFor(() => expect(screen.getByText('claude')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const binInput = (await screen.findByLabelText('Binary Path')) as HTMLInputElement;
    fireEvent.change(binInput, { target: { value: '/opt/claude' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));

    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]?.body.binPath).toBe('/opt/claude');
  });

  function clisGetCalls(): number {
    return ((global as unknown as { fetch: unknown }).fetch as jest.Mock).mock.calls.filter(
      (call: [string, RequestInit?]) => call[0] === '/api/provider-clis' && !call[1]?.method,
    ).length;
  }

  function findCliPutCall(url: string): [string, RequestInit?] | undefined {
    return ((global as unknown as { fetch: unknown }).fetch as jest.Mock).mock.calls.find(
      (call: [string, RequestInit?]) => call[0] === url && call[1]?.method === 'PUT',
    ) as [string, RequestInit?] | undefined;
  }

  async function expectClaudePinSaveSendsOwnInstall() {
    const claudeRow = () => screen.getByRole('row', { name: 'Claude CLI version' });
    fireEvent.click(within(claudeRow()).getByRole('combobox', { name: 'Claude version' }));
    fireEvent.click(await screen.findByRole('option', { name: '2.1.285' }));
    await waitFor(() => {
      const putCall = findCliPutCall('/api/provider-clis/claude');
      expect(putCall).toBeDefined();
      expect(JSON.parse(putCall![1]!.body as string)).toEqual({
        version: '2.1.285',
        homeManaged: false,
      });
    });
  }

  // The overview refetch after a Binary Path save never settles here, so only
  // the synchronous cache write can keep the next pin save off the stale flag.
  function hangOverviewRefetchAfterFirstLoad() {
    const server = (global as unknown as { fetch: unknown }).fetch as typeof fetch;
    let loads = 0;
    (global as unknown as { fetch: unknown }).fetch = jest.fn(
      (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/api/provider-clis' && !init?.method) {
          loads += 1;
          if (loads > 1) return new Promise<Response>(() => {});
        }
        return server(input, init);
      },
    );
  }

  async function saveCustomBinaryPathViaOwnInstallDialog() {
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(await screen.findByLabelText('Binary Path'), {
      target: { value: '/opt/custom/claude' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    const dialog = await screen.findByRole('dialog', { name: 'Switch to your own install?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save and switch' }));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
  }

  it('sends homeManaged false on the next pin save even while the overview refetch is in flight', async () => {
    setupFetch(true);
    hangOverviewRefetchAfterFirstLoad();
    renderWithQuery(<ProvidersPage />);

    await waitFor(() => expect(screen.getByText('Auto-update')).toBeInTheDocument());
    await saveCustomBinaryPathViaOwnInstallDialog();
    await openTab('CLI versions');

    const claudeRow = () => screen.getByRole('row', { name: 'Claude CLI version' });
    await waitFor(() =>
      expect(within(claudeRow()).getByText('Your own install')).toBeInTheDocument(),
    );

    await expectClaudePinSaveSendsOwnInstall();
  });

  it('refetches the home CLI overview to the server truth after Save and switch', async () => {
    setupFetch(true);
    const server = (global as unknown as { fetch: unknown }).fetch as typeof fetch;
    (global as unknown as { fetch: unknown }).fetch = jest.fn(
      (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/api/provider-clis' && !init?.method) {
          // The home server reports the provider as unmanaged after the save.
          return Promise.resolve({
            ok: true,
            json: async () => clisOverview(updateCalls.length === 0),
          } as Response);
        }
        return server(input, init);
      },
    );
    renderWithQuery(<ProvidersPage />);

    await waitFor(() => expect(screen.getByText('Auto-update')).toBeInTheDocument());
    await saveCustomBinaryPathViaOwnInstallDialog();
    await openTab('CLI versions');

    const claudeRow = () => screen.getByRole('row', { name: 'Claude CLI version' });
    await waitFor(() =>
      expect(within(claudeRow()).getByText('Your own install')).toBeInTheDocument(),
    );
    await waitFor(() => expect(clisGetCalls()).toBeGreaterThanOrEqual(2));

    await expectClaudePinSaveSendsOwnInstall();
  });

  it('keeps the home CLI overview untouched when a remote project cards Binary Path save runs', async () => {
    setupFetch(true);
    hangOverviewRefetchAfterFirstLoad();
    const remoteId = '22222222-2222-4222-8222-222222222222';
    mockBackendContext = {
      activeBackend: remoteId,
      activeRemote: {
        id: remoteId,
        name: 'lab-vm',
        online: true,
        version: '1.0.0',
        versionMatches: true,
      },
      bindings: new Map(),
      ready: true,
      bindingsError: null,
      retry: () => {},
      apiFetch: (input, init) => (global.fetch as typeof fetch)(input, init),
      buildApiUrl: (_backendId, path) => path,
    };
    const { queryClient } = renderWithQuery(<ProvidersPage />);

    await waitFor(() => expect(screen.getByText('claude')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(await screen.findByLabelText('Binary Path'), {
      target: { value: '/opt/custom/claude' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));

    // A VM's cards save directly: no own-install confirmation for home. Home
    // has the same provider here, so the save also writes home's settings.
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[0]?.body).toEqual({ binPath: '/opt/custom/claude' });
    expect(
      screen.queryByRole('dialog', { name: 'Switch to your own install?' }),
    ).not.toBeInTheDocument();

    // Home's cached overview keeps the server value: no flip, no refetch.
    const cached = queryClient.getQueryData(['provider-clis']) as ReturnType<typeof clisOverview>;
    expect(cached.providers.claude.setting.homeManaged).toBe(true);
    expect(clisGetCalls()).toBe(1);
  });
});

// Page-level: the routing under test spans two query clients and two
// backends, which only the mounted page with BackendBoundary wires together.
describe('ProvidersPage - provider settings ownership', () => {
  const remoteId = '33333333-3333-4333-8333-333333333333';
  // The page runs on the production router with one project bound to the VM, so each
  // request goes where it goes in the app: the VM's requests carry its proxy prefix,
  // and a home-always route such as `/api/projects` stays at home.
  const VM = buildApiUrl(remoteId, '/').replace(/\/$/, '');
  const routing = {
    bindings: new Map([['proj-1', remoteId]]),
    activeProjectId: 'proj-1',
    authority: 'known' as const,
  };

  const row = (overrides: Record<string, unknown>) => ({
    vmOwned: false,
    mcpConfigured: false,
    mcpEndpoint: null,
    mcpRegisteredAt: null,
    createdAt: '2024-01-01',
    updatedAt: '2024-01-01',
    ...overrides,
  });
  const vmClaude = row({
    id: 'vm-claude',
    name: 'claude',
    binPath: '/vm/claude',
    autoCompactThreshold: 50,
    claudeLaunchSettingsJson: '{"vm":true}',
    env: { VM_ONLY: 'v' },
    envScopes: {},
  });
  const vmCodex = row({
    id: 'vm-codex',
    name: 'codex',
    binPath: '/vm/codex',
    autoCompactThreshold: null,
    claudeLaunchSettingsJson: null,
    env: { CODEX_VM: 'c' },
    envScopes: {},
  });
  const homeClaude = row({
    id: 'home-claude',
    name: 'claude',
    binPath: '/home/claude',
    autoCompactThreshold: 70,
    claudeLaunchSettingsJson: '{"home":true}',
    env: { HOME_KEY: 'h' },
    envScopes: { HOME_KEY: ['proj-1'] },
  });

  type Target = 'vm' | 'home';
  let homeList: 'pending' | 'fail' | Record<string, unknown>[];
  let projects: Record<Target, Array<{ id: string; name: string }>>;
  let putFailures: Partial<Record<Target, { message: string; field: string }>>;
  let puts: Array<{ target: Target; url: string; body: Record<string, unknown> }>;
  let posts: Array<Record<string, unknown>>;

  const reply = (body: unknown, status = 200) =>
    Promise.resolve({ ok: status < 400, status, json: async () => body } as Response);

  beforeEach(() => {
    homeList = [homeClaude];
    projects = {
      home: [{ id: 'proj-1', name: 'Alpha' }],
      vm: [{ id: 'proj-1', name: 'Alpha' }],
    };
    putFailures = {};
    puts = [];
    posts = [];
    mockToast.mockClear();
    mockBackendContext = {
      activeBackend: remoteId,
      activeRemote: {
        id: remoteId,
        name: 'lab-vm',
        online: true,
        version: '1.0.0',
        versionMatches: true,
      },
      bindings: routing.bindings,
      ready: true,
      bindingsError: null,
      retry: () => {},
      apiFetch: createApiFetch(() => routing),
      buildApiUrl,
    };
    (Element as unknown as { prototype: { scrollIntoView: unknown } }).prototype.scrollIntoView =
      jest.fn();
    (global as unknown as { fetch: unknown }).fetch = jest.fn(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const raw = String(input);
        const target: Target = raw.startsWith(VM) ? 'vm' : 'home';
        const url = target === 'vm' ? raw.slice(VM.length) : raw;
        const method = init?.method ?? 'GET';
        if (method === 'PUT') {
          const body = JSON.parse(init!.body as string);
          puts.push({ target, url, body });
          const failure = putFailures[target];
          if (failure) {
            return reply({ message: failure.message, details: { field: failure.field } }, 400);
          }
          if (target === 'home' && Array.isArray(homeList)) {
            homeList = homeList.map((provider) =>
              `/api/providers/${String(provider.id)}` === url ? { ...provider, ...body } : provider,
            );
          }
          return reply(body);
        }
        if (method === 'POST' && url === '/api/providers') {
          posts.push(JSON.parse(init!.body as string));
          return reply({ provider: { name: 'claude' } });
        }
        if (url === '/api/providers') {
          if (target === 'vm') return reply({ items: [vmClaude, vmCodex] });
          if (homeList === 'pending') return new Promise<Response>(() => {});
          if (homeList === 'fail') return reply({ message: 'down' }, 500);
          return reply({ items: homeList });
        }
        if (url.startsWith('/api/projects')) {
          return reply({ items: projects[target] });
        }
        if (url.endsWith('/models')) return reply([]);
        if (url.endsWith('/efforts')) {
          return reply({ efforts: [], supportsEffort: false, requiresModelForEffort: false });
        }
        return reply({});
      },
    );
  });

  afterEach(() => {
    mockBackendContext = undefined;
  });

  function renderRemote() {
    render(
      <MemoryRouter initialEntries={['/providers']}>
        <QueryClientProvider client={createQueryClient()}>
          <BackendBoundary>
            <ProvidersPage />
          </BackendBoundary>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  const card = (name: string) =>
    screen.getByRole('heading', { name }).closest('div.bg-card') as HTMLElement;

  // Home's claude card value proves home's list has loaded.
  const homeListLoaded = () => screen.findByText('Default threshold: 70%');

  async function openEdit(name: string) {
    await screen.findByRole('heading', { name });
    fireEvent.click(within(card(name)).getByRole('button', { name: 'Edit' }));
    return screen.findByRole('dialog', { name: 'Edit Provider' });
  }

  const homeFields = (dialog: HTMLElement) =>
    within(dialog).getByRole('group', { name: 'Settings owned by this PC' });

  it("shows home's threshold, launch settings, env and scopes in the dialog", async () => {
    renderRemote();
    await homeListLoaded();
    const dialog = await openEdit('claude');

    expect(within(dialog).getByLabelText('Binary Path')).toHaveValue('/vm/claude');
    expect(within(dialog).getByLabelText('Default Threshold (%)')).toHaveValue(70);
    expect(within(dialog).getByLabelText('Advanced: Claude Launch Settings JSON')).toHaveValue(
      '{"home":true}',
    );
    expect(within(dialog).getByDisplayValue('HOME_KEY')).toBeInTheDocument();
    expect(within(dialog).queryByDisplayValue('VM_ONLY')).not.toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: 'Scope HOME_KEY to projects' }),
    ).toHaveTextContent('(1)');
  });

  it("shows home's threshold and env key names on the card of a provider home has", async () => {
    renderRemote();
    await homeListLoaded();

    expect(within(card('claude')).getByText('HOME_KEY')).toBeInTheDocument();
    expect(within(card('claude')).queryByText('VM_ONLY')).not.toBeInTheDocument();
    // Home has no codex: its card keeps the VM's values.
    expect(within(card('codex')).getByText('CODEX_VM')).toBeInTheDocument();
  });

  it("saves the binary path on the VM and the other fields at home under home's id", async () => {
    renderRemote();
    await homeListLoaded();
    const dialog = await openEdit('claude');

    fireEvent.change(within(dialog).getByLabelText('Binary Path'), {
      target: { value: '/opt/claude' },
    });
    fireEvent.change(within(dialog).getByLabelText('Default Threshold (%)'), {
      target: { value: '60' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Update' }));

    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Edit Provider' })).not.toBeInTheDocument(),
    );
    expect(puts).toEqual([
      { target: 'vm', url: '/api/providers/vm-claude', body: { binPath: '/opt/claude' } },
      {
        target: 'home',
        url: '/api/providers/home-claude',
        body: {
          autoCompactThreshold: 60,
          claudeLaunchSettingsJson: '{"home":true}',
          env: { HOME_KEY: 'h' },
          envScopes: { HOME_KEY: ['proj-1'] },
        },
      },
    ]);
  });

  it('sends no VM request when the binary path did not change', async () => {
    renderRemote();
    await homeListLoaded();
    const dialog = await openEdit('claude');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Update' }));

    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Edit Provider' })).not.toBeInTheDocument(),
    );
    expect(puts.map((put) => put.target)).toEqual(['home']);
  });

  it.each([
    ['loading', 'pending', "Loading this PC's settings for this provider…"],
    [
      'failed',
      'fail',
      "Could not load this PC's settings for this provider. Only the binary path can be saved.",
    ],
  ] as const)(
    "locks the home-owned fields without the VM's values while home's list is %s",
    async (_label, list, status) => {
      homeList = list;
      renderRemote();
      const dialog = await openEdit('claude');

      expect(await within(dialog).findByRole('status')).toHaveTextContent(status);
      const threshold = within(dialog).getByLabelText('Default Threshold (%)');
      expect(threshold).toBeDisabled();
      expect(threshold).toHaveValue(null);
      expect(within(dialog).getByLabelText('Advanced: Claude Launch Settings JSON')).toHaveValue(
        '',
      );
      expect(within(dialog).queryByDisplayValue('VM_ONLY')).not.toBeInTheDocument();
      expect(within(dialog).getByPlaceholderText('NEW_KEY')).toBeDisabled();
    },
  );

  it("saves only the binary path on the VM when home's list failed", async () => {
    homeList = 'fail';
    renderRemote();
    const dialog = await openEdit('claude');
    await within(dialog).findByRole('status');

    fireEvent.change(within(dialog).getByLabelText('Binary Path'), {
      target: { value: '/opt/claude' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Update' }));

    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Edit Provider' })).not.toBeInTheDocument(),
    );
    expect(puts).toEqual([
      { target: 'vm', url: '/api/providers/vm-claude', body: { binPath: '/opt/claude' } },
    ]);
  });

  it.each([
    ['VM', 'vm', { message: 'Binary not found', field: 'binPath' }, false],
    ['home', 'home', { message: 'Unknown project', field: 'envScopes.HOME_KEY' }, true],
  ] as const)(
    'keeps the dialog open and shows the %s error when only that part fails',
    async (_label, target, failure, inHomeFields) => {
      putFailures = { [target]: failure };
      renderRemote();
      await homeListLoaded();
      const dialog = await openEdit('claude');

      fireEvent.change(within(dialog).getByLabelText('Binary Path'), {
        target: { value: '/opt/claude' },
      });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Update' }));

      const error = await within(dialog).findByText(failure.message);
      expect(puts.map((put) => put.target)).toEqual(['vm', 'home']);
      expect(homeFields(dialog).contains(error)).toBe(inHomeFields);
      expect(screen.getByRole('dialog', { name: 'Edit Provider' })).toBeInTheDocument();
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ description: failure.message, variant: 'destructive' }),
      );
      expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Success' }));
    },
  );

  it('saves every field on the VM for a provider home does not have', async () => {
    renderRemote();
    await homeListLoaded();
    const dialog = await openEdit('codex');

    expect(within(dialog).getByDisplayValue('CODEX_VM')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Update' }));

    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toEqual({
      target: 'vm',
      url: '/api/providers/vm-codex',
      body: {
        binPath: '/vm/codex',
        autoCompactThreshold: null,
        env: { CODEX_VM: 'c' },
        envScopes: {},
      },
    });
  });

  // The rendered edit form and HTTP requests together verify the source and destination.
  it('loads and saves all settings on the VM when the matching home row is VM-owned', async () => {
    homeList = [{ ...homeClaude, vmOwned: true }];
    renderRemote();
    const dialog = await openEdit('claude');

    const threshold = within(dialog).getByLabelText('Default Threshold (%)');
    await waitFor(() => expect(threshold).toHaveValue(50));
    expect(within(dialog).getByLabelText('Binary Path')).toHaveValue('/vm/claude');
    expect(within(dialog).getByLabelText('Advanced: Claude Launch Settings JSON')).toHaveValue(
      '{"vm":true}',
    );
    expect(within(dialog).getByDisplayValue('VM_ONLY')).toBeInTheDocument();
    fireEvent.change(threshold, { target: { value: '55' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Update' }));

    await waitFor(() =>
      expect(puts).toEqual([
        {
          target: 'vm',
          url: '/api/providers/vm-claude',
          body: {
            binPath: '/vm/claude',
            autoCompactThreshold: 55,
            claudeLaunchSettingsJson: '{"vm":true}',
            env: { VM_ONLY: 'v' },
            envScopes: {},
          },
        },
      ]),
    );
  });

  // The machine that saves the env scopes accepts only its own project ids. With a
  // different project list on each machine, the rendered picker and the saved request
  // show which list the form used.
  it.each([
    {
      owner: 'the VM for a VM-owned provider',
      vmOwned: true,
      envKey: 'VM_ONLY',
      offered: 'VM project',
      absent: 'PC project',
      saved: { target: 'vm', url: '/api/providers/vm-claude', scopes: { VM_ONLY: ['vm-only'] } },
    },
    {
      owner: 'this PC for a provider that this PC manages',
      vmOwned: false,
      envKey: 'HOME_KEY',
      offered: 'PC project',
      absent: 'VM project',
      saved: {
        target: 'home',
        url: '/api/providers/home-claude',
        scopes: { HOME_KEY: ['proj-1', 'pc-only'] },
      },
    },
  ])(
    'offers the projects of $owner in the scope picker',
    async ({ vmOwned, envKey, offered, absent, saved }) => {
      projects = {
        home: [
          { id: 'proj-1', name: 'Alpha' },
          { id: 'pc-only', name: 'PC project' },
        ],
        vm: [
          { id: 'proj-1', name: 'Alpha' },
          { id: 'vm-only', name: 'VM project' },
        ],
      };
      homeList = [{ ...homeClaude, vmOwned }];
      renderRemote();
      const user = userEvent.setup();
      const dialog = await openEdit('claude');

      await user.click(
        await within(dialog).findByRole('button', { name: `Scope ${envKey} to projects` }),
      );
      await user.click(await screen.findByRole('checkbox', { name: offered }));
      expect(screen.getByRole('checkbox', { name: 'Alpha' })).toBeInTheDocument();
      expect(screen.queryByRole('checkbox', { name: absent })).not.toBeInTheDocument();
      await user.keyboard('{Escape}');
      await user.click(within(dialog).getByRole('button', { name: 'Update' }));

      await waitFor(() => expect(puts).toHaveLength(1));
      expect(puts[0]).toMatchObject({
        target: saved.target,
        url: saved.url,
        body: { envScopes: saved.scopes },
      });
    },
  );

  // The page test exercises confirmation and the ownership request through the edit dialog.
  it('switches a VM-owned provider to this PC only after confirmation', async () => {
    homeList = [{ ...homeClaude, vmOwned: true }];
    mockBackendContext = undefined;
    renderWithQuery(<ProvidersPage />);

    const user = userEvent.setup();
    const dialog = await openEdit('claude');
    const action = within(dialog).getByRole('button', { name: 'Manage from this PC' });
    const threshold = within(dialog).getByLabelText('Default Threshold (%)');
    expect(threshold).toHaveValue(70);
    fireEvent.change(threshold, { target: { value: '75' } });
    await user.click(action);
    const confirmation = await screen.findByRole('dialog', { name: 'Manage from this PC' });
    await user.click(within(confirmation).getByRole('button', { name: 'Cancel' }));
    expect(puts).toEqual([]);

    await user.click(action);
    const reopened = await screen.findByRole('dialog', { name: 'Manage from this PC' });
    await user.click(within(reopened).getByRole('button', { name: 'Manage from this PC' }));

    await waitFor(() => expect(action).not.toBeInTheDocument());
    expect(puts).toEqual([
      { target: 'home', url: '/api/providers/home-claude', body: { vmOwned: false } },
    ]);
    expect(threshold).toHaveValue(75);
  });

  it('hides the home-owned fields and omits them when adding a provider home has', async () => {
    renderRemote();
    await homeListLoaded();

    fireEvent.click(screen.getByRole('button', { name: 'Add Provider' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add Provider' });
    fireEvent.click(within(dialog).getByLabelText('Provider Type'));
    const claudeOptions = await screen.findAllByText('Claude');
    fireEvent.click(claudeOptions[claudeOptions.length - 1]);

    expect(within(dialog).queryByLabelText('Default Threshold (%)')).not.toBeInTheDocument();
    expect(within(dialog).queryByPlaceholderText('NEW_KEY')).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ name: 'claude', binPath: 'claude' });
  });
});
