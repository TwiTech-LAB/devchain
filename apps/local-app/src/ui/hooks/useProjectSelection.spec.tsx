/** @jest-environment jsdom */

import { act, useEffect, type ReactNode } from 'react';
import { BrowserRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { BackendProvider, REMOTES_LIST_QUERY_KEY } from '@/ui/lib/backend-provider';
import { BackendBoundary, ProjectGate } from '@/ui/components/BackendBoundary';
import { useBoardReturn } from './board/useBoardReturn';
import { useBoardRouteState } from './board/useBoardRouteState';
import { useTrackRoutePending } from './useTrackRoute';
import { waitFor } from '@testing-library/react';
import { createRoot, Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { projectsQueryKeys } from '@/ui/pages/projects/lib/project-query-keys';
import {
  ProjectSelectionProvider,
  useSelectedProject,
  PROJECT_STORAGE_KEY,
  WORKSPACE_PROJECTS_STORAGE_KEY,
  WORKSPACE_STORAGE_KEY,
  fetchProjects,
} from './useProjectSelection';

jest.mock('@/ui/hooks/useHomeSocket', () => ({ useHomeSocket: () => ({}) }));

const flushPromises = () => new Promise((resolve) => setTimeout(resolve, 0));
const originalFetch = global.fetch;
const DEFAULT_WORKSPACE_ID = 'workspace-default';
const SECOND_WORKSPACE_ID = 'workspace-second';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('ProjectSelectionProvider', () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    queryClient.clear();
    if (container.parentNode) {
      container.parentNode.removeChild(container);
    }
    if (originalFetch) {
      global.fetch = originalFetch;
    } else {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      delete (global as unknown as { fetch?: unknown }).fetch;
    }
  });

  const mockProjectsResponse = {
    items: [
      {
        id: 'project-alpha',
        workspaceId: DEFAULT_WORKSPACE_ID,
        name: 'Alpha Project',
        description: null,
        rootPath: '/tmp/alpha',
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
      },
      {
        id: 'project-beta',
        workspaceId: DEFAULT_WORKSPACE_ID,
        name: 'Beta Project',
        description: null,
        rootPath: '/tmp/beta',
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
      },
    ],
    total: 2,
  };
  const mockWorkspacesResponse = [
    {
      id: DEFAULT_WORKSPACE_ID,
      name: 'Default',
      isDefault: true,
      position: 0,
      projectCount: 2,
      deviceGrantCount: 0,
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z',
    },
  ];
  const secondWorkspace = {
    ...mockWorkspacesResponse[0],
    id: SECOND_WORKSPACE_ID,
    name: 'Second',
    isDefault: false,
    position: 1,
  };
  const secondWorkspaceProjects = {
    items: [
      {
        ...mockProjectsResponse.items[0],
        id: 'project-gamma',
        workspaceId: SECOND_WORKSPACE_ID,
        name: 'Gamma Project',
        rootPath: '/tmp/gamma',
      },
      {
        ...mockProjectsResponse.items[1],
        id: 'project-delta',
        workspaceId: SECOND_WORKSPACE_ID,
        name: 'Delta Project',
        rootPath: '/tmp/delta',
      },
    ],
    total: 2,
  };

  function setupMultiWorkspaceFetch() {
    const mockFetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/stats')) {
        return { ok: true, json: async () => mockStatsResponse } as Response;
      }
      if (url === '/api/workspaces') {
        return {
          ok: true,
          json: async () => [mockWorkspacesResponse[0], secondWorkspace],
        } as Response;
      }
      if (url.startsWith('/api/projects/by-path?')) {
        return {
          ok: true,
          json: async () => secondWorkspaceProjects.items[0],
        } as Response;
      }
      const detailMatch = url.match(/^\/api\/projects\/([^/?]+)$/);
      if (detailMatch) {
        const id = decodeURIComponent(detailMatch[1]);
        const project = [...mockProjectsResponse.items, ...secondWorkspaceProjects.items].find(
          (item) => item.id === id,
        );
        return { ok: Boolean(project), json: async () => project ?? {} } as Response;
      }
      if (url === `/api/projects?workspaceId=${SECOND_WORKSPACE_ID}`) {
        return { ok: true, json: async () => secondWorkspaceProjects } as Response;
      }
      if (url === `/api/projects?workspaceId=${DEFAULT_WORKSPACE_ID}`) {
        return { ok: true, json: async () => mockProjectsResponse } as Response;
      }
      return { ok: false, json: async () => ({}) } as Response;
    });
    global.fetch = mockFetch as unknown as typeof fetch;
    return mockFetch;
  }
  const mockStatsResponse = { epicsCount: 0, agentsCount: 0 };

  function setupMockFetch() {
    const mockFetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/stats')) {
        return {
          ok: true,
          json: async () => mockStatsResponse,
        } as Response;
      }

      if (url === '/api/workspaces') {
        return {
          ok: true,
          json: async () => mockWorkspacesResponse,
        } as Response;
      }

      const projectDetailMatch = url.match(/^\/api\/projects\/([^/?]+)$/);
      if (projectDetailMatch) {
        const project = mockProjectsResponse.items.find(
          (item) => item.id === decodeURIComponent(projectDetailMatch[1]),
        );
        return {
          ok: Boolean(project),
          json: async () => project ?? {},
        } as Response;
      }

      if (url.includes('/api/projects')) {
        return {
          ok: true,
          json: async () => mockProjectsResponse,
        } as Response;
      }

      return {
        ok: true,
        json: async () => ({}),
      } as Response;
    });

    global.fetch = mockFetch as unknown as typeof fetch;
    return mockFetch;
  }

  function setupEmptyWorkspaceFetch() {
    const mockFetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/workspaces') {
        return { ok: true, json: async () => mockWorkspacesResponse } as Response;
      }
      if (url.includes('/api/projects')) {
        return { ok: true, json: async () => ({ items: [], total: 0 }) } as Response;
      }
      return { ok: true, json: async () => ({}) } as Response;
    });
    global.fetch = mockFetch as unknown as typeof fetch;
  }

  interface TrackerState {
    currentWorkspace: string | undefined;
    currentSelection: string | undefined;
    currentProject: string | undefined;
    projectsLoading: boolean;
    activationStatus: string | null;
    activationProjectId: string | null;
    updateWorkspace: (workspaceId: string) => void;
    updateSelection: (projectId?: string) => void;
    activateProject: (project: { id: string; workspaceId: string }) => void;
  }

  function renderTracker(): TrackerState {
    return renderTrackerWithControls().state;
  }

  function renderTrackerWithControls(children?: ReactNode): {
    state: TrackerState;
    rerender: () => void;
  } {
    const state: TrackerState = {
      currentWorkspace: undefined,
      currentSelection: undefined,
      currentProject: undefined,
      projectsLoading: false,
      activationStatus: null,
      activationProjectId: null,
      updateWorkspace: () => undefined,
      updateSelection: () => undefined,
      activateProject: () => undefined,
    };

    const Tracker = () => {
      const {
        selectedWorkspaceId,
        selectedProjectId,
        selectedProject,
        projectsLoading,
        projectActivation,
        setSelectedWorkspaceId,
        setSelectedProjectId,
        activateProject,
      } = useSelectedProject();

      useEffect(() => {
        state.currentWorkspace = selectedWorkspaceId;
        state.currentSelection = selectedProjectId;
        state.currentProject = selectedProject?.id;
        state.projectsLoading = projectsLoading;
        state.activationStatus = projectActivation?.status ?? null;
        state.activationProjectId = projectActivation?.projectId ?? null;
        state.updateWorkspace = setSelectedWorkspaceId;
        state.updateSelection = setSelectedProjectId;
        state.activateProject = activateProject;
      }, [
        activateProject,
        projectActivation,
        projectsLoading,
        selectedProject,
        selectedProjectId,
        selectedWorkspaceId,
        setSelectedProjectId,
        setSelectedWorkspaceId,
      ]);

      return null;
    };

    const renderTree = () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <BrowserRouter>
            <ProjectSelectionProvider>
              <Tracker />
              {children}
            </ProjectSelectionProvider>
          </BrowserRouter>
        </QueryClientProvider>,
      );
    };

    act(() => {
      renderTree();
    });

    return {
      state,
      rerender: () => {
        act(() => {
          renderTree();
        });
      },
    };
  }

  it('sessionStorage takes precedence over localStorage for reading', async () => {
    localStorage.setItem(PROJECT_STORAGE_KEY, 'project-alpha');
    sessionStorage.setItem(PROJECT_STORAGE_KEY, 'project-beta');
    setupMockFetch();

    const state = renderTracker();
    await waitFor(() => expect(state.currentSelection).toBe('project-beta'));
  });

  it('writes to both sessionStorage and localStorage when setting selection', async () => {
    setupMockFetch();

    const state = renderTracker();
    await waitFor(() => expect(state.currentWorkspace).toBe(DEFAULT_WORKSPACE_ID));

    await act(async () => {
      state.updateSelection('project-alpha');
      await flushPromises();
    });

    expect(sessionStorage.getItem(PROJECT_STORAGE_KEY)).toBe('project-alpha');
    expect(localStorage.getItem(PROJECT_STORAGE_KEY)).toBe('project-alpha');
  });

  it('reselects the first project after clearing a selection in a nonempty workspace', async () => {
    localStorage.setItem(PROJECT_STORAGE_KEY, 'project-beta');
    sessionStorage.setItem(PROJECT_STORAGE_KEY, 'project-beta');
    setupMockFetch();

    const state = renderTracker();
    await waitFor(() => expect(state.currentWorkspace).toBe(DEFAULT_WORKSPACE_ID));

    await act(async () => {
      state.updateSelection(undefined);
      await flushPromises();
    });

    // Clearing is temporary in a nonempty workspace: reconciliation selects the
    // first project instead of resurrecting the cleared localStorage value.
    await waitFor(() => expect(state.currentSelection).toBe('project-alpha'));
    expect(sessionStorage.getItem(PROJECT_STORAGE_KEY)).toBe('project-alpha');
    expect(localStorage.getItem(PROJECT_STORAGE_KEY)).toBe('project-alpha');
  });

  it('falls back to localStorage when sessionStorage value is invalid', async () => {
    localStorage.setItem(PROJECT_STORAGE_KEY, 'project-beta');
    sessionStorage.setItem(PROJECT_STORAGE_KEY, 'non-existent-project');

    const mockFetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/stats')) {
        return {
          ok: true,
          json: async () => mockStatsResponse,
        } as Response;
      }

      if (url === '/api/workspaces') {
        return { ok: true, json: async () => mockWorkspacesResponse } as Response;
      }

      if (url.includes('/api/projects')) {
        return {
          ok: true,
          json: async () => mockProjectsResponse,
        } as Response;
      }

      return {
        ok: true,
        json: async () => ({}),
      } as Response;
    });

    global.fetch = mockFetch as unknown as typeof fetch;

    const state = renderTracker();
    await act(async () => await flushPromises());

    // Should fall back to localStorage value (project-beta) since sessionStorage value is invalid
    await waitFor(() => {
      expect(state.currentSelection).toBe('project-beta');
      expect(sessionStorage.getItem(PROJECT_STORAGE_KEY)).toBe('project-beta');
    });
  });

  it('selects the first project when both stored selections are invalid', async () => {
    localStorage.setItem(PROJECT_STORAGE_KEY, 'non-existent-project-alpha');
    sessionStorage.setItem(PROJECT_STORAGE_KEY, 'non-existent-project-beta');

    const mockFetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/stats')) {
        return {
          ok: true,
          json: async () => mockStatsResponse,
        } as Response;
      }

      if (url === '/api/workspaces') {
        return { ok: true, json: async () => mockWorkspacesResponse } as Response;
      }

      if (url.includes('/api/projects')) {
        return {
          ok: true,
          json: async () => mockProjectsResponse,
        } as Response;
      }

      return {
        ok: true,
        json: async () => ({}),
      } as Response;
    });

    global.fetch = mockFetch as unknown as typeof fetch;

    const state = renderTracker();
    await act(async () => await flushPromises());

    // Both stored values are invalid: the first returned project is selected and persisted.
    await waitFor(() => {
      expect(state.currentSelection).toBe('project-alpha');
      expect(sessionStorage.getItem(PROJECT_STORAGE_KEY)).toBe('project-alpha');
    });
    expect(localStorage.getItem(PROJECT_STORAGE_KEY)).toBe('project-alpha');
    expect(JSON.parse(sessionStorage.getItem(WORKSPACE_PROJECTS_STORAGE_KEY) ?? '{}')).toEqual({
      [DEFAULT_WORKSPACE_ID]: 'project-alpha',
    });
    expect(JSON.parse(localStorage.getItem(WORKSPACE_PROJECTS_STORAGE_KEY) ?? '{}')).toEqual({
      [DEFAULT_WORKSPACE_ID]: 'project-alpha',
    });
  });

  it('selects the first project when a workspace has no stored selection', async () => {
    setupMultiWorkspaceFetch();
    const state = renderTracker();

    await waitFor(() => {
      expect(state.currentWorkspace).toBe(DEFAULT_WORKSPACE_ID);
      expect(state.currentSelection).toBe('project-alpha');
    });

    act(() => state.updateWorkspace(SECOND_WORKSPACE_ID));
    await waitFor(() => {
      expect(state.currentWorkspace).toBe(SECOND_WORKSPACE_ID);
      expect(state.currentSelection).toBe('project-gamma');
    });
  });

  it('keeps an empty workspace unselected without a reconciliation loop', async () => {
    setupEmptyWorkspaceFetch();

    const state = renderTracker();
    await act(async () => await flushPromises());

    await waitFor(() => expect(state.currentWorkspace).toBe(DEFAULT_WORKSPACE_ID));
    expect(state.currentSelection).toBeUndefined();
    expect(sessionStorage.getItem(PROJECT_STORAGE_KEY)).toBeNull();
    expect(sessionStorage.getItem(WORKSPACE_PROJECTS_STORAGE_KEY)).toBeNull();
  });

  it('clears a stale selection once when the workspace is empty', async () => {
    localStorage.setItem(PROJECT_STORAGE_KEY, 'deleted-project');
    sessionStorage.setItem(PROJECT_STORAGE_KEY, 'deleted-project');
    setupEmptyWorkspaceFetch();

    const state = renderTracker();
    await act(async () => await flushPromises());

    await waitFor(() => {
      expect(state.currentWorkspace).toBe(DEFAULT_WORKSPACE_ID);
      expect(state.currentSelection).toBeUndefined();
      expect(sessionStorage.getItem(PROJECT_STORAGE_KEY)).toBeNull();
    });
    // localStorage is kept even when stale (serves as new tab default that gets validated)
    expect(localStorage.getItem(PROJECT_STORAGE_KEY)).toBe('deleted-project');
  });

  it('new tabs initialize from localStorage when sessionStorage is empty', async () => {
    // Simulate a new tab: localStorage has value, sessionStorage is empty
    localStorage.setItem(PROJECT_STORAGE_KEY, 'project-beta');
    // sessionStorage is already cleared in beforeEach

    setupMockFetch();

    const state = renderTracker();
    await act(async () => await flushPromises());

    await waitFor(() => {
      expect(state.currentSelection).toBe('project-beta');
      expect(sessionStorage.getItem(PROJECT_STORAGE_KEY)).toBe('project-beta');
    });
    // After initialization, both should have the value
    expect(localStorage.getItem(PROJECT_STORAGE_KEY)).toBe('project-beta');
  });

  it('uses the explicit Default workspace for fresh and stale workspace state', async () => {
    sessionStorage.setItem(WORKSPACE_STORAGE_KEY, 'workspace-stale');
    localStorage.setItem(WORKSPACE_STORAGE_KEY, 'workspace-stale');
    const mockFetch = setupMultiWorkspaceFetch();

    const state = renderTracker();

    await waitFor(() => {
      expect(state.currentWorkspace).toBe(DEFAULT_WORKSPACE_ID);
      expect(sessionStorage.getItem(WORKSPACE_STORAGE_KEY)).toBe(DEFAULT_WORKSPACE_ID);
      expect(localStorage.getItem(WORKSPACE_STORAGE_KEY)).toBe(DEFAULT_WORKSPACE_ID);
    });
    expect(mockFetch).toHaveBeenCalledWith(
      `/api/projects?workspaceId=${DEFAULT_WORKSPACE_ID}`,
      expect.any(Object),
    );
  });

  it('restores the last valid project independently for each workspace', async () => {
    setupMultiWorkspaceFetch();
    const state = renderTracker();

    await waitFor(() => expect(state.currentWorkspace).toBe(DEFAULT_WORKSPACE_ID));
    act(() => state.updateSelection('project-alpha'));
    await waitFor(() => expect(state.currentSelection).toBe('project-alpha'));

    act(() => state.updateWorkspace(SECOND_WORKSPACE_ID));
    await waitFor(() => expect(state.currentWorkspace).toBe(SECOND_WORKSPACE_ID));
    act(() => state.updateSelection('project-gamma'));
    await waitFor(() => expect(state.currentSelection).toBe('project-gamma'));

    act(() => state.updateWorkspace(DEFAULT_WORKSPACE_ID));
    await waitFor(() => {
      expect(state.currentWorkspace).toBe(DEFAULT_WORKSPACE_ID);
      expect(state.currentSelection).toBe('project-alpha');
    });

    expect(JSON.parse(sessionStorage.getItem(WORKSPACE_PROJECTS_STORAGE_KEY) ?? '{}')).toEqual({
      [DEFAULT_WORKSPACE_ID]: 'project-alpha',
      [SECOND_WORKSPACE_ID]: 'project-gamma',
    });
  });

  it('atomically activates a management project in its own workspace', async () => {
    setupMultiWorkspaceFetch();
    const state = renderTracker();

    await waitFor(() => expect(state.currentWorkspace).toBe(DEFAULT_WORKSPACE_ID));
    act(() => state.activateProject(secondWorkspaceProjects.items[1]));

    await waitFor(() => {
      expect(state.currentWorkspace).toBe(SECOND_WORKSPACE_ID);
      expect(state.currentSelection).toBe('project-delta');
      expect(state.currentProject).toBe('project-delta');
      expect(state.activationStatus).toBe('confirmed');
      expect(state.activationProjectId).toBe('project-delta');
    });
    expect(sessionStorage.getItem(WORKSPACE_STORAGE_KEY)).toBe(SECOND_WORKSPACE_ID);
    // The Default workspace entry comes from the initial first-project fallback.
    expect(JSON.parse(sessionStorage.getItem(WORKSPACE_PROJECTS_STORAGE_KEY) ?? '{}')).toEqual({
      [DEFAULT_WORKSPACE_ID]: 'project-alpha',
      [SECOND_WORKSPACE_ID]: 'project-delta',
    });
  });

  it('preserves a pending activation through stale target cache and refetch', async () => {
    let resolveSecondWorkspaceProjects: ((response: Response) => void) | undefined;
    const freshSecondWorkspaceProjects = {
      items: [
        ...secondWorkspaceProjects.items,
        {
          ...secondWorkspaceProjects.items[0],
          id: 'project-new',
          name: 'New Project',
          rootPath: '/tmp/new',
        },
      ],
      total: 3,
    };
    const fetchMock = jest.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/workspaces') {
        return Promise.resolve({
          ok: true,
          json: async () => [mockWorkspacesResponse[0], secondWorkspace],
        } as Response);
      }
      if (url === `/api/projects?workspaceId=${DEFAULT_WORKSPACE_ID}`) {
        return Promise.resolve({ ok: true, json: async () => mockProjectsResponse } as Response);
      }
      if (url === `/api/projects?workspaceId=${SECOND_WORKSPACE_ID}`) {
        return new Promise<Response>((resolve) => {
          resolveSecondWorkspaceProjects = resolve;
        });
      }
      if (url.endsWith('/stats')) {
        return Promise.resolve({ ok: true, json: async () => mockStatsResponse } as Response);
      }
      return Promise.resolve({ ok: false, json: async () => ({}) } as Response);
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    queryClient.setQueryData(
      projectsQueryKeys.available(SECOND_WORKSPACE_ID),
      secondWorkspaceProjects,
    );
    const state = renderTracker();

    await waitFor(() => expect(state.currentWorkspace).toBe(DEFAULT_WORKSPACE_ID));
    act(() => state.activateProject({ id: 'project-new', workspaceId: SECOND_WORKSPACE_ID }));

    await waitFor(() => expect(state.currentWorkspace).toBe(SECOND_WORKSPACE_ID));
    expect(state.currentSelection).toBe('project-new');
    expect(state.activationStatus).toBe('pending');
    // The Default workspace entry comes from the initial first-project fallback.
    expect(JSON.parse(sessionStorage.getItem(WORKSPACE_PROJECTS_STORAGE_KEY) ?? '{}')).toEqual({
      [DEFAULT_WORKSPACE_ID]: 'project-alpha',
      [SECOND_WORKSPACE_ID]: 'project-new',
    });

    resolveSecondWorkspaceProjects?.({
      ok: true,
      json: async () => freshSecondWorkspaceProjects,
    } as Response);
    await waitFor(() => {
      expect(state.currentWorkspace).toBe(SECOND_WORKSPACE_ID);
      expect(state.currentSelection).toBe('project-new');
      expect(state.currentProject).toBe('project-new');
      expect(state.activationStatus).toBe('confirmed');
    });
  });

  it('keeps the new workspace active when the previous workspace response finishes late', async () => {
    let resolveDefaultProjects: ((response: Response) => void) | undefined;
    const fetchMock = jest.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/workspaces') {
        return Promise.resolve({
          ok: true,
          json: async () => [mockWorkspacesResponse[0], secondWorkspace],
        } as Response);
      }
      if (url === `/api/projects?workspaceId=${DEFAULT_WORKSPACE_ID}`) {
        return new Promise<Response>((resolve) => {
          resolveDefaultProjects = resolve;
        });
      }
      if (url === `/api/projects?workspaceId=${SECOND_WORKSPACE_ID}`) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ items: [secondWorkspaceProjects.items[0]], total: 1 }),
        } as Response);
      }
      if (url.endsWith('/stats')) {
        return Promise.resolve({ ok: true, json: async () => mockStatsResponse } as Response);
      }
      return Promise.resolve({ ok: false, json: async () => ({}) } as Response);
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    const state = renderTracker();

    await waitFor(() => expect(state.currentWorkspace).toBe(DEFAULT_WORKSPACE_ID));
    act(() => state.updateWorkspace(SECOND_WORKSPACE_ID));
    await waitFor(() => {
      expect(state.currentWorkspace).toBe(SECOND_WORKSPACE_ID);
      expect(state.currentSelection).toBe('project-gamma');
    });

    resolveDefaultProjects?.({
      ok: true,
      json: async () => mockProjectsResponse,
    } as Response);
    await act(async () => await flushPromises());

    expect(state.currentWorkspace).toBe(SECOND_WORKSPACE_ID);
    expect(state.currentSelection).toBe('project-gamma');
  });

  it('keeps a warm-cache URL project ahead of the first-project fallback', async () => {
    window.history.replaceState({}, '', '/?projectId=project-beta');
    sessionStorage.setItem(WORKSPACE_STORAGE_KEY, DEFAULT_WORKSPACE_ID);
    localStorage.setItem(WORKSPACE_STORAGE_KEY, DEFAULT_WORKSPACE_ID);
    setupMockFetch();
    queryClient.setQueryData(['workspaces'], mockWorkspacesResponse);
    queryClient.setQueryData(
      projectsQueryKeys.available(DEFAULT_WORKSPACE_ID),
      mockProjectsResponse,
    );
    queryClient.setQueryData(
      projectsQueryKeys.detail({ id: 'project-beta' }),
      mockProjectsResponse.items[1],
    );

    const state = renderTracker();

    await waitFor(() => {
      expect(state.currentWorkspace).toBe(DEFAULT_WORKSPACE_ID);
      expect(state.currentSelection).toBe('project-beta');
      expect(state.currentProject).toBe('project-beta');
    });
    expect(sessionStorage.getItem(PROJECT_STORAGE_KEY)).toBe('project-beta');
    expect(localStorage.getItem(PROJECT_STORAGE_KEY)).toBe('project-beta');
    expect(JSON.parse(sessionStorage.getItem(WORKSPACE_PROJECTS_STORAGE_KEY) ?? '{}')).toEqual({
      [DEFAULT_WORKSPACE_ID]: 'project-beta',
    });
    expect(JSON.parse(localStorage.getItem(WORKSPACE_PROJECTS_STORAGE_KEY) ?? '{}')).toEqual({
      [DEFAULT_WORKSPACE_ID]: 'project-beta',
    });
  });

  it.each([
    ['failed', { ok: false, status: 503 }],
    ['mismatched', { ok: true, json: async () => mockProjectsResponse.items[1] }],
  ])(
    'rejects a %s detail refresh even when the workspace and cached detail match the link',
    async (_, response) => {
      window.history.replaceState(
        { usr: { from: 'test' } },
        '',
        '/reviews?projectId=project-alpha&tr=main&keep=1#note',
      );
      sessionStorage.setItem(WORKSPACE_STORAGE_KEY, DEFAULT_WORKSPACE_ID);
      const fetch = setupMultiWorkspaceFetch().getMockImplementation()!;
      global.fetch = jest.fn(async (input: RequestInfo | URL) =>
        String(input) === '/api/projects/project-alpha' ? (response as Response) : fetch(input),
      );
      queryClient.setQueryData(
        projectsQueryKeys.detail({ id: 'project-alpha' }),
        mockProjectsResponse.items[0],
        { updatedAt: 1 },
      );
      const state = renderTracker();
      await waitFor(() => expect(state.currentProject).toBe('project-alpha'));
      await waitFor(() => expect(window.location.search).toBe('?keep=1'));
      expect(window.location.hash).toBe('#note');
      expect(window.history.state.usr).toMatchObject({
        from: 'test',
        trackEntry: { projectId: 'project-alpha' },
      });
    },
  );

  it('uses the path after an unavailable ID and keeps the resolved Board link', async () => {
    window.history.replaceState(
      {},
      '',
      '/board?projectId=missing&projectPath=%2Ftmp%2Fgamma&tr=main',
    );
    const fetch = setupMultiWorkspaceFetch();
    const state = renderTracker();
    await waitFor(() => expect(state.currentProject).toBe('project-gamma'));
    await waitFor(() => expect(window.location.search).toBe('?projectPath=%2Ftmp%2Fgamma&tr=main'));
    const urls = fetch.mock.calls.map(([url]) => url);
    expect(urls).toContain('/api/projects/missing');
    expect(urls.indexOf('/api/projects/missing')).toBeLessThan(
      urls.indexOf('/api/projects/by-path?path=%2Ftmp%2Fgamma'),
    );
  });

  // The provider owns the initial URL request even while project pages cannot mount.
  it.each([
    ['reviews', 'projectId=project-gamma', 'project-beta'],
    ['board', 'projectPath=%2Ftmp%2Falpha', 'project-gamma'],
  ])('retires a late %s activation after a manual selection', async (page, selector, target) => {
    window.history.replaceState(
      { usr: { from: 'fixture' } },
      '',
      `/${page}?${selector}&tr=main&track=old&keep=yes#anchor`,
    );
    sessionStorage.setItem(WORKSPACE_STORAGE_KEY, DEFAULT_WORKSPACE_ID);
    sessionStorage.setItem(
      WORKSPACE_PROJECTS_STORAGE_KEY,
      JSON.stringify({ [DEFAULT_WORKSPACE_ID]: 'project-alpha' }),
    );
    const fetch = setupMultiWorkspaceFetch().getMockImplementation()!;
    let finish!: (response: Response) => void;
    const detail = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    global.fetch = jest.fn((input: RequestInfo | URL) =>
      String(input).startsWith('/api/projects/') && !String(input).endsWith('/stats')
        ? detail
        : fetch(input),
    );
    const state = renderTracker();
    await waitFor(() => expect(state.currentProject).toBe('project-alpha'));
    expect(state.projectsLoading).toBe(true);
    act(() => {
      if (target === 'project-beta') state.updateSelection(target);
      else state.updateWorkspace(SECOND_WORKSPACE_ID);
    });
    await waitFor(() => expect(state.currentProject).toBe(target));
    expect(state.projectsLoading).toBe(false);
    expect(window.location.search).toBe('?keep=yes');
    expect(window.location.hash).toBe('#anchor');
    expect(window.history.state.usr.from).toBe('fixture');
    await act(async () => {
      finish({
        ok: true,
        json: async () =>
          target === 'project-beta'
            ? secondWorkspaceProjects.items[0]
            : mockProjectsResponse.items[0],
      } as Response);
      await flushPromises();
    });
    expect(state.currentProject).toBe(target);
    expect(sessionStorage.getItem(PROJECT_STORAGE_KEY)).toBe(target);
  });

  it.each([
    { saved: 'project-alpha', visit: 'retry', expected: 'main' },
    { saved: undefined, visit: 'stay', expected: 'main' },
    { saved: 'missing', visit: 'stay', expected: 'alpha-track' },
    { saved: 'missing', visit: 'legacy', expected: 'alpha-track' },
    { saved: undefined, visit: 'leave', expected: 'alpha-track' },
    { saved: 'project-alpha', visit: 'leave', expected: 'main' },
  ])(
    'checks Board intent for $saved on $visit before applying filters',
    async ({ saved, visit, expected }) => {
      window.history.replaceState(
        { idx: 0, usr: { source: 'test' } },
        '',
        '/board?track=main&parent=old&page=4&v=list&keep=ok#note',
      );
      if (visit === 'legacy' && saved) {
        localStorage.setItem(PROJECT_STORAGE_KEY, saved);
      } else if (saved) {
        sessionStorage.setItem(WORKSPACE_STORAGE_KEY, DEFAULT_WORKSPACE_ID);
        sessionStorage.setItem(
          WORKSPACE_PROJECTS_STORAGE_KEY,
          JSON.stringify({ [DEFAULT_WORKSPACE_ID]: saved }),
        );
      }
      sessionStorage.setItem('chat-track:project-alpha', 'alpha-track');
      const fetch = setupMockFetch().getMockImplementation()!;
      let release!: (response: Response) => void;
      const pending = new Promise<Response>((resolve) => {
        release = resolve;
      });
      let requests = 0;
      global.fetch = jest.fn((input: RequestInfo | URL) =>
        String(input).startsWith('/api/projects?') && ++requests === 1 ? pending : fetch(input),
      );
      let nav!: ReturnType<typeof useNavigate>;
      let retry!: () => Promise<void>;
      let failed = false;
      const observed: Array<{ track?: string; parent?: string }> = [];
      function Board() {
        nav = useNavigate();
        const selection = useSelectedProject();
        retry = selection.refetchProjects;
        failed = selection.projectsError;
        const waiting = useTrackRoutePending();
        const { filters } = useBoardRouteState({
          selectedProjectId: waiting ? undefined : selection.selectedProjectId,
        });
        if (filters.track || filters.parent) observed.push(filters);
        return null;
      }
      const { state } = renderTrackerWithControls(
        <Routes>
          <Route path="/board" element={<Board />} />
          <Route path="/chat" element={null} />
        </Routes>,
      );
      await waitFor(() => expect(requests).toBe(1));
      expect(observed).toEqual([]);
      if (visit === 'leave') act(() => nav('/chat'));
      await act(async () => {
        release(
          visit === 'retry'
            ? ({ ok: false } as Response)
            : await fetch(`/api/projects?workspaceId=${DEFAULT_WORKSPACE_ID}`),
        );
        await flushPromises();
      });
      if (visit === 'retry') {
        await waitFor(() => expect(failed).toBe(true));
        expect(observed).toEqual([]);
        await act(async () => {
          await retry();
        });
      }
      await waitFor(() => expect(state.currentProject).toBe('project-alpha'));
      if (visit === 'leave') act(() => nav(-1));
      await waitFor(() => expect(observed.length).toBeGreaterThan(0));
      expect(
        observed.every(
          (f) => f.track === expected && f.parent === (expected === 'main' ? 'old' : undefined),
        ),
      ).toBe(true);
      expect(window.location.hash).toBe('#note');
      expect(window.history.state.usr).toMatchObject({
        source: 'test',
        trackEntry: { projectId: 'project-alpha' },
      });
      expect(window.location.search).toContain('keep=ok');
      expect(window.location.search).toContain('v=list');
      expect(window.location.search.includes('pg=4')).toBe(expected === 'main');
      expect(sessionStorage.getItem('chat-track:project-alpha')).toBe(expected);
    },
  );

  // On Close the original URL and owner arrive together. Only the project list
  // can confirm which filters the destination Board may read and persist.
  it.each([
    { board: 'filters', expected: '?v=list&tr=beta-track&keep=ok' },
    { board: 'default', expected: '?tr=beta-track&st=dest' },
  ])(
    'rechecks a $board Board return after a delayed, failed project load',
    async ({ board, expected }) => {
      const current = 'project-beta';
      sessionStorage.setItem(WORKSPACE_STORAGE_KEY, DEFAULT_WORKSPACE_ID);
      sessionStorage.setItem(
        WORKSPACE_PROJECTS_STORAGE_KEY,
        JSON.stringify({ [DEFAULT_WORKSPACE_ID]: current }),
      );
      sessionStorage.setItem('chat-track:project-alpha', 'alpha-track');
      sessionStorage.setItem('chat-track:project-beta', 'beta-track');
      localStorage.setItem(
        'devchain:board:savedFilters:project-beta',
        JSON.stringify([{ id: 'b', name: 'Beta', qs: 'st=dest' }]),
      );
      localStorage.setItem('devchain:board:defaultFilterId:project-beta', 'b');
      const boardReturnUrl =
        '/board?projectId=project-alpha&projectPath=old&tr=main&p=old&pg=4&v=list&keep=ok';
      window.history.replaceState(
        {
          idx: 0,
          usr: { boardReturnUrl, boardReturnEntry: { projectId: 'project-alpha', board } },
        },
        '',
        '/epics/e0',
      );
      const fetch = setupMultiWorkspaceFetch().getMockImplementation()!;
      let fail!: (response: Response) => void;
      const pending = new Promise<Response>((resolve) => {
        fail = resolve;
      });
      let requests = 0;
      global.fetch = jest.fn((input: RequestInfo | URL) =>
        String(input).startsWith('/api/projects?') && ++requests === 1 ? pending : fetch(input),
      );
      let close!: () => void;
      let retry!: () => Promise<void>;
      let failed = false;
      const observed: Array<{ track?: string; parent?: string }> = [];
      function Task() {
        close = useBoardReturn(useSelectedProject()).close;
        return null;
      }
      function Board() {
        const selection = useSelectedProject();
        retry = selection.refetchProjects;
        failed = selection.projectsError;
        const waiting = useTrackRoutePending();
        const { filters } = useBoardRouteState({
          selectedProjectId: waiting ? undefined : selection.selectedProjectId,
        });
        if (filters.track || filters.parent) observed.push(filters);
        return null;
      }
      const { state } = renderTrackerWithControls(
        <Routes>
          <Route path="/epics/:id" element={<Task />} />
          <Route path="/board" element={<Board />} />
        </Routes>,
      );
      await waitFor(() => expect(requests).toBe(1));
      act(() => close());
      expect(observed).toEqual([]);
      await act(async () => {
        fail({ ok: false } as Response);
        await flushPromises();
      });
      await waitFor(() => expect(failed).toBe(true));
      expect(observed).toEqual([]);
      expect(sessionStorage.getItem('chat-track:project-beta')).toBe('beta-track');
      await act(async () => {
        await retry();
      });
      await waitFor(() => expect(window.location.search).toBe(expected));
      expect(state.currentProject).toBe(current);
      expect(observed.length).toBeGreaterThan(0);
      expect(observed.every((value) => value.track === 'beta-track' && !value.parent)).toBe(true);
      expect(sessionStorage.getItem('chat-track:project-beta')).toBe('beta-track');
      expect(sessionStorage.getItem('chat-track:project-alpha')).toBe('alpha-track');
    },
  );

  // Real backend remounts remove the entire page, including its previous-project refs.
  it('clears a direct Board link while offline and keeps old history scoped on Back', async () => {
    const remoteId = '11111111-1111-4111-8111-111111111111';
    const remote = { id: remoteId, name: 'VM', online: false, versionMatches: true, version: '1' };
    const fetch = setupMultiWorkspaceFetch().getMockImplementation()!;
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/remotes/bindings')
        return {
          ok: true,
          json: async () => ({
            items: [{ projectId: 'project-gamma', remoteId, state: 'remote' }],
          }),
        } as Response;
      if (url === '/api/remotes')
        return { ok: true, json: async () => ({ items: [remote] }) } as Response;
      return fetch(input);
    });
    window.history.replaceState(
      { usr: { origin: 'test' } },
      '',
      '/board?projectId=project-gamma&tr=main&p=old&pg=4&v=list&keep=ok#note',
    );
    sessionStorage.setItem('chat-track:project-alpha', 'alpha-track');
    sessionStorage.setItem('chat-track:project-gamma', 'gamma-track');
    let nav!: ReturnType<typeof useNavigate>;
    let route!: ReturnType<typeof useLocation>;
    function Probe() {
      nav = useNavigate();
      route = useLocation();
      return null;
    }
    function Board() {
      const { selectedProjectId, projectsLoading } = useSelectedProject();
      const routePending = useTrackRoutePending();
      const { filters } = useBoardRouteState({
        selectedProjectId: projectsLoading || routePending ? undefined : selectedProjectId,
      });
      return <div data-testid="scope">{filters.track}</div>;
    }
    const { state } = renderTrackerWithControls(
      <>
        <Probe />
        <BackendProvider>
          <BackendBoundary>
            <ProjectGate scope="page">
              <Board />
            </ProjectGate>
          </BackendBoundary>
        </BackendProvider>
      </>,
    );
    await waitFor(() =>
      expect(container.querySelector('[data-testid="remote-unavailable-banner"]')).not.toBeNull(),
    );
    expect(route.search).toContain('tr=main');
    act(() => state.updateWorkspace(DEFAULT_WORKSPACE_ID));
    await waitFor(() =>
      expect(container.querySelector('[data-testid="scope"]')).toHaveTextContent('alpha-track'),
    );
    expect(route).toMatchObject({ hash: '#note', state: { origin: 'test' } });
    expect(route.search).toBe('?v=list&tr=alpha-track&keep=ok');
    expect(sessionStorage.getItem('chat-track:project-alpha')).toBe('alpha-track');
    act(() =>
      nav('/board?projectPath=%2Ftmp%2Falpha&track=main&parent=old&page=2&keep=next#other'),
    );
    await waitFor(() => expect(sessionStorage.getItem('chat-track:project-alpha')).toBe('main'));
    act(() => state.updateWorkspace(SECOND_WORKSPACE_ID));
    await waitFor(() =>
      expect(container.querySelector('[data-testid="remote-unavailable-banner"]')).not.toBeNull(),
    );
    expect(route.search).toBe('?keep=next');
    act(() => queryClient.setQueryData(REMOTES_LIST_QUERY_KEY, [{ ...remote, online: true }]));
    await waitFor(() =>
      expect(container.querySelector('[data-testid="scope"]')).toHaveTextContent('gamma-track'),
    );
    act(() => nav(-1));
    await waitFor(() => expect(route.search).toBe('?v=list&tr=gamma-track&keep=ok'));
    expect(route).toMatchObject({ hash: '#note', state: { origin: 'test' } });
    expect(sessionStorage.getItem('chat-track:project-gamma')).toBe('gamma-track');
  });

  it.each([
    ['projectId', 'project-gamma', '/api/projects/project-gamma'],
    ['projectPath', '/tmp/gamma', '/api/projects/by-path?path=%2Ftmp%2Fgamma'],
  ])(
    'resolves a URL %s through project detail before activating its workspace',
    async (key, value, detailUrl) => {
      window.history.replaceState({}, '', `/?${key}=${encodeURIComponent(value)}`);
      const mockFetch = setupMultiWorkspaceFetch();

      const state = renderTracker();

      await waitFor(() => {
        expect(state.currentWorkspace).toBe(SECOND_WORKSPACE_ID);
        expect(state.currentSelection).toBe('project-gamma');
        expect(state.currentProject).toBe('project-gamma');
      });
      const detailCall = mockFetch.mock.calls.findIndex((call) => call[0] === detailUrl);
      const availableCall = mockFetch.mock.calls.findIndex(
        (call) => call[0] === `/api/projects?workspaceId=${SECOND_WORKSPACE_ID}`,
      );
      expect(detailCall).toBeGreaterThanOrEqual(0);
      expect(availableCall).toBeGreaterThan(detailCall);
    },
  );
});

describe('fetchProjects', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    if (originalFetch) {
      global.fetch = originalFetch;
    } else {
      delete (global as unknown as { fetch?: unknown }).fetch;
    }
  });

  it('passes signal to the /api/projects fetch', async () => {
    const controller = new AbortController();
    const mockFetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ items: [] }),
    })) as unknown as typeof fetch;
    global.fetch = mockFetch;

    await fetchProjects({ signal: controller.signal });

    expect(mockFetch).toHaveBeenCalledWith('/api/projects', { signal: controller.signal });
  });

  it('passes signal to stats fetches for cancellation support', async () => {
    const controller = new AbortController();
    const mockFetch = jest.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      return {
        ok: true,
        json: async () =>
          url === '/api/projects'
            ? { items: [{ id: 'p1', name: 'Project 1' }] }
            : { epicsCount: 0, agentsCount: 0 },
      } as Response;
    });
    global.fetch = mockFetch as unknown as typeof fetch;

    const result = await fetchProjects({ signal: controller.signal });

    // Should have called fetch twice: /api/projects and /api/projects/p1/stats
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const statsCallArgs = mockFetch.mock.calls[1];
    expect(statsCallArgs[0]).toContain('/stats');
    // Stats fetch should receive the query signal for abort support
    const statsInit = statsCallArgs[1] as RequestInit | undefined;
    expect(statsInit?.signal).toBeDefined();
    controller.abort();
    expect(statsInit?.signal?.aborted).toBe(true);
    expect(result.items[0].stats).toEqual({ epicsCount: 0, agentsCount: 0 });
  });

  it('returns project without stats when stats fetch times out', async () => {
    const mockFetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/projects') {
        return {
          ok: true,
          json: async () => ({
            items: [{ id: 'p1', name: 'Project 1' }],
          }),
        } as Response;
      }
      // Simulate timeout: throw AbortError for stats fetch
      throw new DOMException('The operation was aborted', 'AbortError');
    }) as unknown as typeof fetch;
    global.fetch = mockFetch;

    const result = await fetchProjects();

    expect(result.items).toHaveLength(1);
    expect(result.items[0].id).toBe('p1');
    expect(result.items[0].stats).toBeUndefined();
  });
});
