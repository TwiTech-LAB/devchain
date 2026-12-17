import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { axe } from 'jest-axe';
import { MemoryRouter, Route, Routes, useLocation, useNavigationType } from 'react-router-dom';
import type { ExternalTaskSourceSummary } from '@/modules/external-integrations/models/external-provider.models';
import type { IntegrationConnectionState } from '@/ui/hooks/useIntegrationConnections';
import type { LinkedTaskComment } from '@/ui/hooks/board/useLinkedTaskComment';
import { parseBoardReturnUrl } from '@/ui/lib/external-board';
import { ExternalLinkedTaskRoute } from './ExternalLinkedTaskPage';

const mockNavigate = jest.fn();
let canUseIntegrations = true;
const useIntegrationConnectionsMock = jest.fn();
const useEpicExternalSourcesMock = jest.fn();
const useLinkedTaskOwnershipMock = jest.fn();
const activateProjectMock = jest.fn();
const mockDialogProps: { last: Record<string, unknown> | null } = { last: null };
const mockSelection: Record<string, unknown> = {
  selectedWorkspaceId: 'workspace-1',
  selectedProjectId: 'project-1',
  selectedProject: { id: 'project-1' },
  projectsLoading: false,
  projectActivation: null,
  activateProject: activateProjectMock,
};

jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => mockNavigate,
}));

jest.mock('../../hooks/useIntegrationAvailability', () => ({
  useIntegrationAvailability: () => ({
    canUseIntegrations,
    runtimeResolved: true,
    reason: null,
  }),
}));

jest.mock('../../hooks/useIntegrationConnections', () => ({
  useIntegrationConnections: (options?: unknown) => useIntegrationConnectionsMock(options),
}));

jest.mock('../../hooks/useProjectSelection', () => ({
  useSelectedProject: () => mockSelection,
}));

jest.mock('../../hooks/board/useLinkedTaskOwnership', () => ({
  useLinkedTaskOwnership: (...args: unknown[]) => useLinkedTaskOwnershipMock(...args),
}));

jest.mock('../../hooks/useEpicExternalSources', () => ({
  useEpicExternalSources: (epicId: string, options?: unknown) =>
    useEpicExternalSourcesMock(epicId, options),
}));

jest.mock('../../components/board/ExternalBoardNav', () => ({
  ExternalBoardNav: () => (
    <nav>
      Board navigation
      <button type="button">Add board</button>
    </nav>
  ),
}));

jest.mock('../../components/board/ExternalTaskDetailDialog', () => ({
  ExternalTaskDetailDialog: (props: {
    onOpenChange: (open: boolean) => void;
    routeWindowNav?: React.ReactNode;
    [key: string]: unknown;
  }) => {
    mockDialogProps.last = props;
    return (
      <aside>
        Task dialog
        {props.routeWindowNav}
        <button type="button" onClick={() => props.onOpenChange(false)}>
          Simulate dialog close
        </button>
      </aside>
    );
  },
}));

function connection(connected: boolean): IntegrationConnectionState {
  return {
    provider: 'jira',
    connected,
    connectionId: connected ? 'conn-1' : null,
    generation: connected ? 1 : null,
    subtaskSyncEnabled: false,
    syncSettingRevision: null,
    updatedAt: connected ? '2026-01-01T00:00:00Z' : null,
  };
}

function source(overrides: Partial<ExternalTaskSourceSummary> = {}): ExternalTaskSourceSummary {
  return {
    id: 'link-1',
    managed: false,
    provider: 'jira',
    remoteTaskId: 'ENG-1',
    remoteKey: 'ENG-1',
    title: 'Ship the linked workspace',
    workAreaName: 'Sprint board',
    statusName: 'In Progress',
    webUrl: 'https://acme.atlassian.net/browse/ENG-1',
    linkedAt: '2026-08-01T10:00:00.000Z',
    ...overrides,
  };
}

function sourcesValue(overrides: Record<string, unknown> = {}) {
  return {
    data: undefined,
    isLoading: false,
    isError: false,
    error: null,
    refetch: jest.fn(),
    ...overrides,
  };
}

function ownershipValue(overrides: Record<string, unknown> = {}) {
  return {
    epic: { id: 'epic-1', projectId: 'project-1' },
    project: { id: 'project-1', workspaceId: 'workspace-1', name: 'Product' },
    isLoading: false,
    isError: false,
    error: null,
    refetch: jest.fn(),
    ...overrides,
  };
}

function routeTree(provider = 'jira', epicId = 'epic-1', state?: unknown) {
  return (
    <MemoryRouter
      initialEntries={[
        state === undefined
          ? { pathname: `/board/${provider}/linked/${epicId}` }
          : { pathname: `/board/${provider}/linked/${epicId}`, state },
      ]}
    >
      <Routes>
        <Route path="/board/:provider/linked/:epicId" element={<ExternalLinkedTaskRoute />} />
        <Route path="/board" element={<div data-testid="board-home" />} />
        <Route path="/epics/:epicId" element={<EpicLocationProbe />} />
      </Routes>
    </MemoryRouter>
  );
}

// Observes what the DevChain switch link actually did: the navigation type
// proves replace versus push, and the rendered state proves exactly which
// history state crossed the switch.
function EpicLocationProbe() {
  const location = useLocation();
  const navigationType = useNavigationType();
  return (
    <div>
      <span data-testid="epic-navigation-type">{navigationType}</span>
      <span data-testid="epic-location-state">{JSON.stringify(location.state ?? null)}</span>
    </div>
  );
}

function renderRoute(provider = 'jira', epicId = 'epic-1', state?: unknown) {
  return render(routeTree(provider, epicId, state));
}

function expectDevChainSwitch(boardReturnUrl: string): void {
  expect(screen.queryByRole('link', { name: 'Open DevChain task' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('link', { name: 'DevChain' }));
  expect(screen.getByTestId('epic-navigation-type')).toHaveTextContent('REPLACE');
  expect(screen.getByTestId('epic-location-state')).toHaveTextContent(
    JSON.stringify({ boardReturnUrl }),
  );
}

describe('ExternalLinkedTaskPage route ownership', () => {
  beforeEach(() => {
    canUseIntegrations = true;
    mockNavigate.mockReset();
    activateProjectMock.mockReset();
    mockDialogProps.last = null;
    Object.assign(mockSelection, {
      selectedWorkspaceId: 'workspace-1',
      selectedProjectId: 'project-1',
      selectedProject: { id: 'project-1' },
      projectsLoading: false,
      projectsRefreshing: false,
      projectsError: false,
      projectActivation: null,
      activateProject: activateProjectMock,
    });
    useLinkedTaskOwnershipMock.mockReset();
    useLinkedTaskOwnershipMock.mockReturnValue(ownershipValue());
    useIntegrationConnectionsMock.mockReset();
    useIntegrationConnectionsMock.mockReturnValue({
      connections: [connection(true)],
      isLoading: false,
    });
    useEpicExternalSourcesMock.mockReset();
    useEpicExternalSourcesMock.mockReturnValue(sourcesValue({ data: { items: [source()] } }));
  });

  afterEach(() => {
    cleanup();
    window.sessionStorage.clear();
    // Keep the pure history helper isolated: jsdom's window history is shared
    // across tests in this file.
    window.history.replaceState(null, '');
  });

  it('reuses the unknown-provider fallback for an unrecognized provider segment', () => {
    renderRoute('github');
    expect(screen.getByText('Unknown board provider')).toBeInTheDocument();
    expect(useLinkedTaskOwnershipMock).not.toHaveBeenCalled();
  });

  it('does not enable connection or source queries before ownership resolves', () => {
    useLinkedTaskOwnershipMock.mockReturnValue(
      ownershipValue({ epic: undefined, project: undefined, isLoading: true }),
    );
    renderRoute();

    expect(screen.getByText('Resolving the owning DevChain project…')).toBeInTheDocument();
    expect(useIntegrationConnectionsMock).toHaveBeenCalledWith({
      projectId: null,
      enabled: false,
    });
    expect(useEpicExternalSourcesMock).toHaveBeenCalledWith('epic-1', { enabled: false });
    expect(screen.queryByText('Task dialog')).not.toBeInTheDocument();
  });

  it('activates a cross-workspace owner before enabling its connection and detail', () => {
    const owningProject = { id: 'project-2', workspaceId: 'workspace-2', name: 'Platform' };
    useLinkedTaskOwnershipMock.mockReturnValue(
      ownershipValue({
        epic: { id: 'epic-1', projectId: owningProject.id },
        project: owningProject,
      }),
    );
    const view = renderRoute();

    expect(activateProjectMock).toHaveBeenCalledWith(owningProject);
    expect(useIntegrationConnectionsMock).toHaveBeenLastCalledWith({
      projectId: null,
      enabled: false,
    });
    expect(screen.getByText('Activating Platform…')).toBeInTheDocument();
    expect(screen.queryByText('Task dialog')).not.toBeInTheDocument();

    Object.assign(mockSelection, {
      selectedWorkspaceId: 'workspace-2',
      selectedProjectId: 'project-2',
      selectedProject: { id: 'project-2' },
      projectActivation: {
        workspaceId: 'workspace-2',
        projectId: 'project-2',
        status: 'confirmed',
      },
    });
    view.rerender(routeTree());

    expect(useIntegrationConnectionsMock).toHaveBeenLastCalledWith({
      projectId: 'project-2',
      enabled: true,
      verifyOnEntry: true,
    });
    expect(screen.getByText('Task dialog')).toBeInTheDocument();
    expect(mockDialogProps.last).toEqual(
      expect.objectContaining({ projectId: 'project-2', expectedLinkedEpicId: 'epic-1' }),
    );
  });

  it('shows an actionable safe state when the owning project has no connection', async () => {
    useIntegrationConnectionsMock.mockReturnValue({
      connections: [connection(false)],
      isLoading: false,
    });
    const { baseElement } = renderRoute();

    expect(screen.getByText(/Use Add board.*connect Jira for Product/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add board' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Settings.*Integrations/ })).not.toBeInTheDocument();
    expect(screen.queryByText('Task dialog')).not.toBeInTheDocument();
    expect(await axe(baseElement)).toHaveNoViolations();

    {
      expect(screen.getByRole('navigation', { name: 'Task view' })).toBeInTheDocument();
      expect(screen.queryByText('Task dialog')).not.toBeInTheDocument();
    }
  });

  it('offers an explicit retry when cross-workspace activation fails', () => {
    const owningProject = { id: 'project-2', workspaceId: 'workspace-2', name: 'Platform' };
    useLinkedTaskOwnershipMock.mockReturnValue(ownershipValue({ project: owningProject }));
    Object.assign(mockSelection, {
      projectActivation: {
        workspaceId: owningProject.workspaceId,
        projectId: owningProject.id,
        status: 'failed',
      },
    });
    renderRoute();

    expect(screen.getByRole('alert')).toHaveTextContent('could not be activated');
    expect(activateProjectMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(activateProjectMock).toHaveBeenCalledWith(owningProject);
  });

  it('reactivates the owner if selection drifts after an earlier confirmation', () => {
    const owningProject = { id: 'project-2', workspaceId: 'workspace-2', name: 'Platform' };
    useLinkedTaskOwnershipMock.mockReturnValue(ownershipValue({ project: owningProject }));
    Object.assign(mockSelection, {
      projectActivation: {
        workspaceId: owningProject.workspaceId,
        projectId: owningProject.id,
        status: 'confirmed',
      },
    });
    renderRoute();

    expect(activateProjectMock).toHaveBeenCalledWith(owningProject);
  });

  it('renders ownership errors without any vendor admission and retries', () => {
    const refetch = jest.fn();
    useLinkedTaskOwnershipMock.mockReturnValue(
      ownershipValue({
        project: undefined,
        isError: true,
        error: new Error('Project read failed.'),
        refetch,
      }),
    );
    renderRoute();

    expect(screen.getByRole('alert')).toHaveTextContent('Project read failed.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('renders the unavailable state without enabling vendor queries', () => {
    canUseIntegrations = false;
    renderRoute('jira', 'epic-1', { boardReturnUrl: '/board?st=unavailable&pg=2' });
    expect(screen.getByText('External boards unavailable')).toBeInTheDocument();
    expect(useIntegrationConnectionsMock).toHaveBeenCalledWith({
      projectId: 'project-1',
      enabled: false,
    });
    expect(useEpicExternalSourcesMock).toHaveBeenCalledWith('epic-1', { enabled: false });
    expect(screen.queryByText('Task dialog')).not.toBeInTheDocument();
    expectDevChainSwitch('/board?st=unavailable&pg=2');
  });

  it('uses the shared DevChain switch when the durable provider source is missing', () => {
    useEpicExternalSourcesMock.mockReturnValue(sourcesValue({ data: { items: [] } }));
    renderRoute('jira', 'epic-1', { boardReturnUrl: '/board?st=missing&v=kanban' });

    expect(screen.getByRole('alert')).toHaveTextContent(
      'This DevChain task is not linked to a Jira task in the current project.',
    );
    expect(screen.queryByText('Task dialog')).not.toBeInTheDocument();
    expectDevChainSwitch('/board?st=missing&v=kanban');
  });

  it('opens the earliest source only after ownership activation with the expected-Epic gate', () => {
    useEpicExternalSourcesMock.mockReturnValue(
      sourcesValue({
        data: {
          items: [
            source({ remoteTaskId: 'ENG-9', linkedAt: '2026-08-05T00:00:00.000Z' }),
            source({ remoteTaskId: 'ENG-1', linkedAt: '2026-08-01T00:00:00.000Z' }),
          ],
        },
      }),
    );
    renderRoute();

    expect(mockDialogProps.last).toEqual(
      expect.objectContaining({
        provider: 'jira',
        projectId: 'project-1',
        taskId: 'ENG-1',
        expectedLinkedEpicId: 'epic-1',
        connectionEpoch: 'conn-1:1',
      }),
    );
  });

  it.each([
    {
      name: 'validated URL',
      idx: 0,
      state: { boardReturnUrl: '/board?st=s1&v=list&pg=2' },
      path: '/board?st=s1&v=list&pg=2',
    },
    { name: 'history', idx: 3, state: undefined, path: null },
    { name: 'direct', idx: 0, state: undefined, path: '/board' },
  ])('closes route using $name', ({ idx, state, path }) => {
    window.history.replaceState({ idx }, '');
    renderRoute('jira', 'epic-1', state);
    fireEvent.click(screen.getByRole('button', { name: 'Simulate dialog close' }));
    if (path === null) expect(mockNavigate).toHaveBeenCalledWith(-1);
    else expect(mockNavigate).toHaveBeenCalledWith(path, { replace: true });
  });

  it.each(['switch', 'close'])('keeps only the validated Board context on %s', (action) => {
    const entry = { projectId: 'project-1', board: 'default' };
    const boardReturnUrl = '/board?st=s1&v=list';
    renderRoute('jira', 'epic-1', {
      boardReturnUrl,
      boardReturnEntry: { ...entry, extra: 1 },
      other: true,
    });
    if (action === 'switch') {
      fireEvent.click(screen.getByRole('link', { name: 'DevChain' }));
      expect(screen.getByTestId('epic-location-state')).toHaveTextContent(
        JSON.stringify({ boardReturnUrl, boardReturnEntry: entry }),
      );
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'Simulate dialog close' }));
      expect(mockNavigate).toHaveBeenCalledTimes(1);
      expect(mockNavigate).toHaveBeenCalledWith(boardReturnUrl, {
        replace: true,
        state: { trackEntry: entry },
      });
    }
  });

  it.each(['projectsLoading', 'projectsRefreshing', 'projectsError'])(
    'suspends a linked comment during %s and keeps it for the same Board owner',
    (reason) => {
      const state = {
        boardReturnUrl: '/board?v=list&tr=main',
        boardReturnEntry: { projectId: 'project-1', board: 'filters' },
      };
      const route = () => routeTree('jira', 'epic-1', state);
      const view = render(route());
      const draft = () => mockDialogProps.last?.linkedComment as LinkedTaskComment;
      act(() => draft().setText('Unsent'));
      mockSelection[reason] = true;
      view.rerender(route());
      expect(screen.queryByText('Task dialog')).not.toBeInTheDocument();
      expect(screen.queryByText(/unavailable in the current project/)).not.toBeInTheDocument();
      expect(useLinkedTaskOwnershipMock).toHaveBeenLastCalledWith('epic-1', { enabled: false });
      expect(useIntegrationConnectionsMock).toHaveBeenLastCalledWith({
        projectId: null,
        enabled: false,
      });
      expect(activateProjectMock).not.toHaveBeenCalled();
      mockSelection[reason] = false;
      if (reason === 'projectsError') {
        useLinkedTaskOwnershipMock.mockReturnValue(ownershipValue({ isError: true }));
        view.rerender(route());
        expect(screen.getByText('Owning project unavailable')).toBeInTheDocument();
        expect(screen.queryByText('Task dialog')).not.toBeInTheDocument();
        useLinkedTaskOwnershipMock.mockReturnValue(ownershipValue());
      }
      view.rerender(route());
      expect(draft().text).toBe('Unsent');
    },
  );

  it.each(['disconnect', 'unlink'])(
    'clears the draft on confirmed %s even if the other check failed',
    (change) => {
      const route = () =>
        routeTree('jira', 'epic-1', {
          boardReturnUrl: '/board',
          boardReturnEntry: { projectId: 'project-1', board: 'default' },
        });
      const view = render(route());
      const draft = () => mockDialogProps.last?.linkedComment as LinkedTaskComment;
      act(() => draft().setText('Unsent'));
      const connected = { connections: [connection(true)], isLoading: false };
      const linked = { items: [source()] };
      useIntegrationConnectionsMock.mockReturnValue(
        change === 'disconnect'
          ? { connections: [connection(false)], isLoading: false }
          : { ...connected, error: new Error('Unavailable') },
      );
      useEpicExternalSourcesMock.mockReturnValue(
        sourcesValue(
          change === 'unlink' ? { data: { items: [] } } : { data: linked, isError: true },
        ),
      );
      view.rerender(route());
      expect(screen.queryByText('Task dialog')).not.toBeInTheDocument();
      useIntegrationConnectionsMock.mockReturnValue(connected);
      useEpicExternalSourcesMock.mockReturnValue(sourcesValue({ data: linked }));
      view.rerender(route());
      expect(draft().text).toBe('');
    },
  );

  it.each(['confirmed', 'still loading'])(
    'discards the draft when the user switches workspaces and the new project is %s',
    (status) => {
      const state = {
        boardReturnUrl: '/board',
        boardReturnEntry: { projectId: 'project-1', board: 'default' },
      };
      const route = () => routeTree('jira', 'epic-1', state);
      const view = render(route());
      const draft = () => mockDialogProps.last?.linkedComment as LinkedTaskComment;
      act(() => draft().setText('Unsent'));
      mockSelection.selectedWorkspaceId = 'workspace-2';
      if (status === 'still loading') {
        mockSelection.projectsLoading = true;
        mockSelection.selectedProjectId = undefined;
        view.rerender(route());
        expect(screen.queryByText('Task dialog')).not.toBeInTheDocument();
        mockSelection.selectedWorkspaceId = 'workspace-1';
        mockSelection.selectedProjectId = 'project-1';
        mockSelection.projectsLoading = false;
      } else {
        useLinkedTaskOwnershipMock.mockReturnValue(
          ownershipValue({
            project: { id: 'project-1', workspaceId: 'workspace-2', name: 'Other' },
          }),
        );
      }
      view.rerender(route());
      expect(draft().text).toBe('');
    },
  );

  it('does not reactivate an old project on Forward from a different Board', () => {
    mockSelection.selectedProjectId = 'project-2';
    mockSelection.selectedProject = { id: 'project-2' };
    const entry = { projectId: 'project-1', board: 'filters' };
    renderRoute('jira', 'epic-1', { boardReturnUrl: '/board?tr=main', boardReturnEntry: entry });
    expect(activateProjectMock).not.toHaveBeenCalled();
    expect(useLinkedTaskOwnershipMock).toHaveBeenCalledWith('epic-1', { enabled: false });
    expect(useEpicExternalSourcesMock).toHaveBeenCalledWith('epic-1', { enabled: false });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(mockNavigate).toHaveBeenCalledWith('/board?tr=main', {
      replace: true,
      state: { trackEntry: entry },
    });
  });

  it('cannot use return metadata to activate a different owning project', () => {
    useLinkedTaskOwnershipMock.mockReturnValue(
      ownershipValue({
        project: { id: 'project-2', workspaceId: 'workspace-2', name: 'Other' },
      }),
    );
    renderRoute('jira', 'epic-1', {
      boardReturnUrl: '/board?tr=main',
      boardReturnEntry: { projectId: 'project-1', board: 'filters' },
    });
    expect(activateProjectMock).not.toHaveBeenCalled();
    expect(useIntegrationConnectionsMock).toHaveBeenLastCalledWith({
      projectId: null,
      enabled: false,
    });
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });

  it('shows the Task view navigation with the provider view active', async () => {
    const { baseElement } = renderRoute();

    const nav = screen.getByRole('navigation', { name: 'Task view' });
    const links = within(nav).getAllByRole('link');
    expect(links).toHaveLength(2);
    const devChainLink = within(nav).getByRole('link', { name: 'DevChain' });
    const providerLink = within(nav).getByRole('link', { name: 'Jira' });
    expect(devChainLink).toHaveAttribute('href', '/epics/epic-1');
    expect(providerLink).toHaveAttribute('href', '/board/jira/linked/epic-1');
    expect(providerLink).toHaveAttribute('aria-current', 'page');
    expect(devChainLink).not.toHaveAttribute('aria-current');
    expect(await axe(baseElement)).toHaveNoViolations();
  });

  it('forwards no state across the switch when the return URL does not validate', () => {
    renderRoute('jira', 'epic-1', { boardReturnUrl: '/epics/epic-1' });
    fireEvent.click(screen.getByRole('link', { name: 'DevChain' }));

    expect(screen.getByTestId('epic-location-state')).toHaveTextContent('null');
  });
});

describe('parseBoardReturnUrl', () => {
  it('accepts only the native /board entry with an optional query', () => {
    expect(parseBoardReturnUrl({ boardReturnUrl: '/board' })).toBe('/board');
    expect(parseBoardReturnUrl({ boardReturnUrl: '/board?st=s1&v=list&pg=2' })).toBe(
      '/board?st=s1&v=list&pg=2',
    );
  });

  it('rejects non-objects, absolute URLs, hashes, and off-board paths', () => {
    expect(parseBoardReturnUrl(undefined)).toBe('/board');
    expect(parseBoardReturnUrl('/board')).toBe('/board');
    expect(parseBoardReturnUrl({ boardReturnUrl: '//host/board' })).toBe('/board');
    expect(parseBoardReturnUrl({ boardReturnUrl: '/board#h' })).toBe('/board');
    expect(parseBoardReturnUrl({ boardReturnUrl: '/board/sub' })).toBe('/board');
  });
});
