import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import {
  useNavigate,
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigationType,
} from 'react-router-dom';
import { EpicDetailPage } from './EpicDetailPage';

// Layer: page unit. Transport, routing context, toasts, and terminal-window
// dependencies are stubbed at the hook boundary because this spec owns the
// route-window contract: one window shell for every /epics/:id state, the
// two-view switcher admission, terminal coexistence, Escape origin rules,
// and the Board close policy. Router navigation stays real — assertions
// observe routes and location state through probe routes.
const fetchMock = jest.fn();

jest.mock('@/ui/hooks/useFetchFactory', () => ({
  useFetchFactory: () => fetchMock,
  useAmbientBackend: () => 'home',
}));

jest.mock('@/ui/hooks/useProjectSelection', () => ({
  useSelectedProject: () => ({
    selectedProject: {
      id: 'project-1',
      workspaceId: 'ws-1',
      name: 'Demo Project',
      rootPath: '/workspace/project',
    },
  }),
}));

jest.mock('@/ui/hooks/use-toast', () => ({
  useToast: () => ({ toast: jest.fn() }),
}));

let canUseIntegrations = true;

jest.mock('@/ui/hooks/useIntegrationAvailability', () => ({
  useIntegrationAvailability: () => ({
    canUseIntegrations,
    runtimeResolved: true,
    reason: null,
  }),
}));

jest.mock('@/ui/terminal-windows', () => ({
  useTerminalWindowManager: () => jest.fn(),
}));

jest.mock('@/ui/components/skills/SkillDetailDrawer', () => ({
  SkillDetailDrawer: () => null,
}));

jest.mock('@/ui/components/shared/SubEpicsBoard', () => ({
  SubEpicsBoard: () => null,
}));

jest.mock('@/ui/components/shared/ConfirmDialog', () => ({
  ConfirmDialog: () => null,
}));

function jsonResponse(data: unknown): Response {
  return { ok: true, json: async () => data } as Response;
}

const relationsPayload = {
  items: [
    {
      relationId: 'rel-1',
      type: 'related',
      relatedEpic: {
        id: '11111111-1111-1111-1111-111111111111',
        shortId: '11111111',
        title: 'Design API',
        status: { id: 'status-1', label: 'In Progress', color: '#2563eb' },
        project: { id: 'project-1', name: 'Demo Project' },
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      relationId: 'rel-2',
      type: 'blocked_by',
      relatedEpic: {
        id: '22222222-2222-2222-2222-222222222222',
        shortId: '22222222',
        title: 'Ship CLI',
        status: { id: 'status-1', label: 'In Progress', color: '#2563eb' },
        project: { id: 'project-2', name: 'Other Project' },
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ],
  total: 2,
  limit: 20,
  offset: 0,
};
const timeLogsPayload = {
  isRoot: true,
  directMinutes: 30,
  totalMinutes: 90,
  items: [{ activityDate: '2026-08-22', agentId: 'agent-1', agentName: 'Alpha', minutes: 75 }],
  taskItems: [],
};
let pageEpic: typeof epicPayload & Partial<import('@/ui/types').Epic>;
let pageTime = timeLogsPayload;

const epicPayload = {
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
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const jiraSource = {
  provider: 'jira',
  remoteTaskId: 'ENG-1',
  remoteKey: 'ENG-1',
  title: 'Remote task',
  workAreaName: 'Sprint',
  statusName: 'In Progress',
  webUrl: 'https://acme.atlassian.net/browse/ENG-1',
  linkedAt: '2026-08-01T10:00:00.000Z',
};

type SourcesMode = 'items' | 'empty' | 'error' | 'pending';

let sourcesMode: SourcesMode;
let resolveSources: ((payload: unknown) => void) | undefined;
let epicPending: boolean;
let resolveEpic: ((payload: unknown) => void) | undefined;

function mockPageFetches() {
  fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();

    if (url === `/api/epics/${pageEpic.id}`) {
      if (epicPending) {
        return new Promise<Response>((resolve) => {
          resolveEpic = (payload: unknown) => resolve(jsonResponse(payload));
        });
      }
      return jsonResponse(pageEpic);
    }
    if (url === '/api/epics/original-1234')
      return jsonResponse({ ...epicPayload, id: 'original-1234', title: 'Original delivery' });
    if (url.startsWith('/api/epics?projectId='))
      return jsonResponse({ items: [pageEpic], total: 1 });
    if (url.startsWith('/api/statuses')) {
      return jsonResponse({ items: [] });
    }
    if (url.startsWith('/api/agents')) {
      return jsonResponse({ items: [] });
    }
    if (url.startsWith('/api/sessions')) {
      return jsonResponse([]);
    }
    if (url.startsWith('/api/epics?parentId=')) {
      return jsonResponse({ items: [] });
    }
    if (url.startsWith('/api/epics/') && url.includes('/comments')) {
      return jsonResponse({ items: [] });
    }
    if (url.startsWith('/api/preflight')) {
      return jsonResponse({ overall: 'pass', checks: [], providers: [] });
    }
    if (url.startsWith(`/api/epics/${pageEpic.id}/relations`)) {
      return jsonResponse(relationsPayload);
    }
    if (url.startsWith(`/api/epics/${pageEpic.id}/time-logs`)) {
      return jsonResponse(pageTime);
    }
    if (url === '/api/epics/epic-1/external-sources') {
      if (sourcesMode === 'error') {
        return { ok: false, json: async () => ({}) } as Response;
      }
      if (sourcesMode === 'pending') {
        return new Promise<Response>((resolve) => {
          resolveSources = (payload: unknown) => resolve(jsonResponse(payload));
        });
      }
      return jsonResponse({ items: sourcesMode === 'items' ? [jiraSource] : [] });
    }
    return jsonResponse({});
  });
}

function BoardProbe() {
  const location = useLocation();
  return (
    <div>
      <span data-testid="board-state">{JSON.stringify(location.state)}</span>
      <span data-testid="board-probe-path">{`${location.pathname}${location.search}`}</span>
    </div>
  );
}

function LinkedRouteProbe() {
  const location = useLocation();
  const navigationType = useNavigationType();
  return (
    <div>
      <span data-testid="linked-navigation-type">{navigationType}</span>
      <span data-testid="linked-location-state">{JSON.stringify(location.state ?? null)}</span>
    </div>
  );
}

function renderAt(
  path: string,
  state?: unknown,
  boardFirst = false,
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  }),
) {
  // Object entries keep pathname and search separate, so split before building one.
  const [pathname, search = ''] = path.split('?');
  const entry =
    state === undefined ? path : { pathname, search: search ? `?${search}` : '', state };
  const initialEntries = boardFirst ? ['/board?from=board', entry] : [entry];
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={initialEntries}>
        <Routes>
          <Route path="/epics/:id" element={<EpicDetailPage />} />
          <Route path="/epics-missing" element={<EpicDetailPage />} />
          <Route path="/board" element={<BoardProbe />} />
          <Route path="/board/:provider/linked/:epicId" element={<LinkedRouteProbe />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function mountBodyTerminal(): HTMLButtonElement {
  const terminal = document.createElement('button');
  terminal.type = 'button';
  terminal.textContent = 'Body terminal';
  document.body.appendChild(terminal);
  return terminal;
}

beforeEach(() => {
  fetchMock.mockReset();
  canUseIntegrations = true;
  sourcesMode = 'items';
  resolveSources = undefined;
  pageEpic = { ...epicPayload };
  pageTime = timeLogsPayload;
  epicPending = false;
  resolveEpic = undefined;
  mockPageFetches();
});

describe('EpicDetailPage route window', () => {
  afterEach(() => {
    window.history.replaceState(null, '');
  });

  it.each([
    ['linked', ''],
    ['detached', ' · link removed'],
    ['retargeted', ' · link changed'],
    ['source_deleted', ' · deleted'],
  ] as const)(
    'shows the recorded source independently of current relations for %s',
    async (state, suffix) => {
      pageEpic = {
        ...epicPayload,
        kind: 'remediation',
        remediates: { epicId: 'original-1234', taskId: null, state },
      };
      renderAt('/epics/epic-1');
      expect(await screen.findByText('Remediation')).toBeVisible();
      expect(screen.queryByRole('combobox', { name: 'Type' })).toBeNull();
      if (state === 'source_deleted') {
        expect(screen.getByText('Remediates original · deleted')).toBeVisible();
      } else {
        const link = await screen.findByRole('link', { name: 'Original delivery' });
        expect(link).toHaveAttribute('href', '/epics/original-1234');
        expect(link.parentElement?.textContent).toBe('Remediates Original delivery' + suffix);
      }
    },
  );

  it('opens the shared create dialog with the current delivery preselected', async () => {
    pageEpic = { ...epicPayload, kind: 'general' };
    const user = userEvent.setup();
    renderAt('/epics/epic-1');
    const action = await screen.findByRole('button', { name: 'Create remediation' });
    action.focus();
    await user.keyboard('{Enter}');
    const form = within(await screen.findByRole('dialog', { name: 'Create Epic' }));
    expect(form.getByRole('combobox', { name: 'Type' })).toHaveTextContent('Remediation');
    expect(form.getByRole('combobox', { name: 'Original phase (required)' })).toHaveTextContent(
      pageEpic.title,
    );
    await user.type(form.getByLabelText('Title *'), 'Follow up');
    await user.click(form.getByRole('button', { name: 'Create' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/epics',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"relatedEpicId":"epic-1"'),
        }),
      ),
    );
  });

  // A refresh replaces the detail query while the form's source list can still contain the old row.
  it.each([false, true])(
    'preserves the remediation draft through a source change (refused save=%s)',
    async (refused) => {
      pageEpic = { ...epicPayload, kind: 'phase' };
      const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
      const user = userEvent.setup();
      renderAt('/epics/epic-1', undefined, false, client);
      await user.click(await screen.findByRole('button', { name: 'Create remediation' }));
      const form = within(await screen.findByRole('dialog', { name: 'Create Epic' }));
      const submit = form.getByRole('button', { name: 'Create' });
      const picker = form.getByRole('combobox', { name: 'Original phase (required)' });
      fireEvent.change(form.getByLabelText('Title *'), { target: { value: 'Follow up' } });
      fireEvent.change(form.getByLabelText('Description'), {
        target: { value: 'Keep these notes' },
      });
      fireEvent.change(form.getByLabelText('Tags'), { target: { value: 'urgent' } });
      if (refused) {
        fetchMock.mockResolvedValueOnce({
          ok: false,
          json: async () => ({ message: 'Source unavailable' }),
        });
        await user.click(submit);
        expect(await form.findByRole('alert')).toHaveTextContent('Source unavailable');
      }
      const refresh = async (kind: 'phase' | 'backlog') => {
        pageEpic = { ...pageEpic, kind, version: pageEpic.version + 1 };
        await act(async () => {
          await client.invalidateQueries({ queryKey: ['epic', pageEpic.id] });
        });
      };
      await refresh('backlog');
      expect(screen.getByRole('dialog', { name: 'Create Epic' })).toBeVisible();
      await waitFor(() => expect(picker).toHaveTextContent('Choose a phase or general epic'));
      expect(form.getByLabelText('Title *')).toHaveValue('Follow up');
      expect(form.getByLabelText('Description')).toHaveValue('Keep these notes');
      expect(form.getByLabelText('Tags')).toHaveValue('urgent');
      expect(submit).toBeDisabled();
      if (refused) {
        expect(form.getByRole('alert')).toHaveTextContent('Source unavailable');
        await user.click(form.getByRole('button', { name: 'Cancel' }));
        expect(screen.queryByRole('button', { name: 'Create remediation' })).toBeNull();
        return;
      }
      await refresh('phase');
      expect(submit).toBeDisabled();
      await user.click(picker);
      await user.click(await screen.findByRole('option', { name: pageEpic.title }));
      await user.click(submit);
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Create Epic' })).toBeNull());
      const posts = fetchMock.mock.calls.filter(
        ([url, init]) => url === '/api/epics' && init.method === 'POST',
      );
      expect(posts).toHaveLength(1);
      expect(JSON.parse(posts[0][1].body)).toMatchObject({
        title: 'Follow up',
        description: 'Keep these notes',
        tags: ['urgent'],
        relation: { relatedEpicId: pageEpic.id, relation: 'related' },
      });
    },
  );

  it('starts clean when navigating from an open draft to another epic', async () => {
    pageEpic = { ...epicPayload, kind: 'phase' };
    let navigate!: ReturnType<typeof useNavigate>;
    function Page() {
      navigate = useNavigate();
      return <EpicDetailPage />;
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/epics/epic-1']}>
          <Routes>
            <Route path="/epics/:id" element={<Page />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const open = async () =>
      fireEvent.click(await screen.findByRole('button', { name: 'Create remediation' }));
    await open();
    fireEvent.change(screen.getByLabelText('Title *'), { target: { value: 'First draft' } });
    pageEpic = { ...pageEpic, id: 'epic-2', title: 'Second epic' };
    await act(async () => {
      await navigate('/epics/epic-2');
    });
    await open();
    expect(screen.getByLabelText('Title *')).toHaveValue('');
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Original phase (required)' })).toHaveTextContent(
        pageEpic.title,
      ),
    );
  });

  it('classifies a root by keyboard with a versioned update', async () => {
    renderAt('/epics/epic-1');
    const type = await screen.findByRole('combobox', { name: 'Type' });
    type.focus();
    const user = userEvent.setup();
    await user.keyboard('{Enter}');
    await screen.findByRole('option', { name: 'Phase' });
    await user.keyboard('{Home}{Enter}');
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/epics/epic-1',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({ kind: 'phase', version: 1 }),
        }),
      ),
    );
  });

  it('renders the missing-ID state in the same named route window', () => {
    renderAt('/epics-missing');

    const dialog = screen.getByRole('dialog', { name: 'Epic unavailable' });
    expect(within(dialog).getByText('Epic ID not provided')).toBeInTheDocument();
  });

  it('renders the not-found state in the same named route window', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/epics/epic-1') {
        return { ok: false, json: async () => ({}) } as Response;
      }
      if (url.startsWith('/api/statuses')) return jsonResponse({ items: [] });
      if (url.startsWith('/api/agents')) return jsonResponse({ items: [] });
      if (url.startsWith('/api/sessions')) return jsonResponse([]);
      return jsonResponse({});
    });
    renderAt('/epics/epic-1');

    const dialog = await screen.findByRole('dialog', { name: 'Epic not found' });
    expect(within(dialog).getByText('Not Found')).toBeInTheDocument();
  });

  // The detail route mounts the real picker, using the roster returned for the requested scope.
  it('offers the epic track roster in the assignee picker', async () => {
    const trackId = 'track-1';
    const trackAgent = { id: 'track-agent', name: 'Track Engineer', trackId };
    const mainAgent = { id: 'main-agent', name: 'Main Engineer', trackId: null };
    const originalMock = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === `/api/epics/${pageEpic.id}`) {
        return jsonResponse({ ...pageEpic, trackId, agentId: trackAgent.id });
      }
      if (url.pathname === '/api/agents') {
        return jsonResponse({
          items: url.searchParams.get('track') === trackId ? [trackAgent] : [mainAgent],
        });
      }
      return originalMock?.(input, init);
    });
    renderAt('/epics/epic-1');

    const assignee = await screen.findByRole('combobox', { name: 'Assignee' });
    expect(assignee).toHaveTextContent(trackAgent.name);
    fireEvent.click(assignee);
    expect(await screen.findByRole('option', { name: trackAgent.name })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: mainAgent.name })).toBeNull();
  });

  it('keeps one window shell across loading, loaded, and source-loading states', async () => {
    epicPending = true;
    sourcesMode = 'pending';
    renderAt('/epics/epic-1');

    const loadingDialog = await screen.findByRole('dialog', { name: 'Loading epic' });
    expect(within(loadingDialog).getByText('Loading epic…')).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Task view' })).not.toBeInTheDocument();

    await act(async () => {
      resolveEpic?.(epicPayload);
    });
    const loadedDialog = await screen.findByRole('dialog', { name: 'Imported Epic' });
    expect(loadedDialog).toBe(loadingDialog);
    expect(within(loadedDialog).getByRole('button', { name: 'Imported Epic' })).toBeInTheDocument();
    // Source loading never controls the shell: the window and its content
    // are already present while the source request is still pending.
    expect(screen.queryByRole('navigation', { name: 'Task view' })).not.toBeInTheDocument();

    await act(async () => {
      resolveSources?.({ items: [jiraSource] });
    });
    expect(screen.getByRole('dialog')).toBe(loadedDialog);
    await screen.findByRole('navigation', { name: 'Task view' });
  });

  it('shows the switcher with DevChain active and the provider linked route', async () => {
    const { baseElement } = renderAt('/epics/epic-1', { boardReturnUrl: '/board?st=s1' });

    const nav = await screen.findByRole('navigation', { name: 'Task view' });
    const devChainLink = within(nav).getByRole('link', { name: 'DevChain' });
    const providerLink = within(nav).getByRole('link', { name: 'Jira' });
    expect(devChainLink).toHaveAttribute('aria-current', 'page');
    expect(providerLink).toHaveAttribute('href', '/board/jira/linked/epic-1');
    expect(providerLink).not.toHaveAttribute('aria-current');
    expect(await axe(baseElement)).toHaveNoViolations();

    {
      await screen.findByRole('dialog', { name: 'Imported Epic' });
      fireEvent.click(screen.getByRole('link', { name: 'Jira' }));
      expect(screen.getByTestId('linked-navigation-type')).toHaveTextContent('REPLACE');
      expect(screen.getByTestId('linked-location-state')).toHaveTextContent(
        JSON.stringify({ boardReturnUrl: '/board?st=s1' }),
      );
    }
  });

  it.each(['switch', 'close'])('keeps only the validated Board context on %s', async (action) => {
    const entry = { projectId: 'project-1', board: 'filters' };
    const boardReturnUrl = '/board?st=s1&v=list';
    renderAt('/epics/epic-1?edit=1', {
      boardReturnUrl,
      boardReturnEntry: { ...entry, extra: 1 },
      unrelated: true,
    });
    await screen.findByRole('navigation', { name: 'Task view' });
    if (action === 'switch') {
      fireEvent.click(screen.getByRole('link', { name: 'Jira' }));
      expect(screen.getByTestId('linked-location-state')).toHaveTextContent(
        JSON.stringify({ boardReturnUrl, boardReturnEntry: entry }),
      );
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      expect(await screen.findByTestId('board-state')).toHaveTextContent(
        JSON.stringify({ trackEntry: entry }),
      );
      expect(screen.getByTestId('board-probe-path')).toHaveTextContent(boardReturnUrl);
    }
  });

  it('forwards no state to the linked route when the return URL does not validate', async () => {
    renderAt('/epics/epic-1', { boardReturnUrl: '/epics/other' });
    await screen.findByRole('dialog', { name: 'Imported Epic' });

    fireEvent.click(screen.getByRole('link', { name: 'Jira' }));

    expect(screen.getByTestId('linked-location-state')).toHaveTextContent('null');
  });

  it('renders no switcher for unsourced, source-error, and integration-denied Epics', async () => {
    sourcesMode = 'empty';
    const unsourced = renderAt('/epics/epic-1');
    await screen.findByRole('dialog', { name: 'Imported Epic' });
    expect(screen.queryByRole('navigation', { name: 'Task view' })).not.toBeInTheDocument();
    unsourced.unmount();

    sourcesMode = 'error';
    const errored = renderAt('/epics/epic-1');
    await screen.findByRole('dialog', { name: 'Imported Epic' });
    expect(screen.queryByRole('navigation', { name: 'Task view' })).not.toBeInTheDocument();
    errored.unmount();

    canUseIntegrations = false;
    const denied = renderAt('/epics/epic-1');
    await screen.findByRole('dialog', { name: 'Imported Epic' });
    expect(screen.queryByRole('navigation', { name: 'Task view' })).not.toBeInTheDocument();
    denied.unmount();
  });

  it('keeps the window open for outside pointer, focus, and Escape from a body terminal', async () => {
    const terminal = mountBodyTerminal();
    renderAt('/epics/epic-1', { boardReturnUrl: '/board?st=s1' });
    await screen.findByRole('dialog', { name: 'Imported Epic' });

    expect(terminal.hasAttribute('aria-hidden')).toBe(false);

    // Radix attaches its document-level outside-pointer listener on the next
    // macrotask after mount.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.pointerDown(terminal);
    terminal.dispatchEvent(new Event('focusin', { bubbles: true }));
    fireEvent.keyDown(terminal, { key: 'Escape' });

    expect(screen.getByRole('dialog', { name: 'Imported Epic' })).toBeInTheDocument();
    expect(screen.queryByTestId('board-probe-path')).not.toBeInTheDocument();
    terminal.remove();
  });

  it.each([
    {
      name: 'validated Board URL',
      state: { boardReturnUrl: '/board?st=s1&v=list&pg=2' },
      history: false,
      path: '/board?st=s1&v=list&pg=2',
    },
    { name: 'in-app history', state: undefined, history: true, path: '/board?from=board' },
    { name: 'direct deep link', state: undefined, history: false, path: '/board' },
  ])('closes on Escape using $name', async ({ state, history, path }) => {
    if (history) window.history.replaceState({ idx: 2 }, '');
    renderAt('/epics/epic-1', state, history);
    const description = await screen.findByPlaceholderText('Add a description');
    description.focus();
    fireEvent.keyDown(description, { key: 'Escape' });
    await waitFor(() => expect(screen.getByTestId('board-probe-path')).toHaveTextContent(path));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    if (!history) await waitFor(() => expect(document.activeElement).toBe(document.body));
  });

  it('cancels title editing on Escape without closing the window', async () => {
    const user = userEvent.setup();
    renderAt('/epics/epic-1', { boardReturnUrl: '/board?st=s1' });

    await user.click(await screen.findByRole('button', { name: 'Imported Epic' }));

    const input = await screen.findByDisplayValue('Imported Epic');
    expect(input).toHaveFocus();

    await user.keyboard('{Escape}');

    expect(screen.getByRole('dialog', { name: 'Imported Epic' })).toBeInTheDocument();
    expect(screen.queryByTestId('board-probe-path')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Imported Epic' })).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Imported Epic')).not.toBeInTheDocument();
  });
});

describe('EpicDetailPage card endpoint wiring', () => {
  it.each([false, true])('passes the focal Epic to both cards (sub-epic: %s)', async (isChild) => {
    pageEpic = {
      ...epicPayload,
      id: isChild ? 'sub-epic-1' : 'epic-1',
      parentId: isChild ? 'epic-1' : null,
    } as typeof epicPayload;
    pageTime = { ...timeLogsPayload, isRoot: !isChild, directMinutes: isChild ? 90 : 30 };
    mockPageFetches();
    renderAt('/epics/' + pageEpic.id);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/epics/' + pageEpic.id + '/relations?limit=20&offset=0',
        expect.anything(),
      ),
    );
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/epics/' +
          pageEpic.id +
          '/time-logs?timeZone=' +
          encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone),
        expect.anything(),
      ),
    );
  });
});
