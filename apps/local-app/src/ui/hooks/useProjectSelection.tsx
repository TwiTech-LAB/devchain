import {
  ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useInRouterContext } from 'react-router-dom';
import { readProjectSelector, TrackRouteOwner } from './useTrackRoute';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { HOME_BACKEND, apiFetch } from '@/ui/lib/api-transport';
import { projectsQueryKeys } from '@/ui/pages/projects/lib/project-query-keys';

const PROJECT_STORAGE_KEY = 'devchain:selectedProjectId';
const WORKSPACE_STORAGE_KEY = 'devchain:selectedWorkspaceId';
const WORKSPACE_PROJECTS_STORAGE_KEY = 'devchain:selectedProjectIdsByWorkspace';

interface Project {
  id: string;
  workspaceId: string;
  name: string;
  description?: string | null;
  rootPath: string;
  createdAt: string;
  updatedAt: string;
}

interface ProjectStats {
  epicsCount: number;
  agentsCount: number;
}

export interface ProjectWithStats extends Project {
  stats?: ProjectStats;
}

export interface ProjectWorkspace {
  id: string;
  name: string;
  isDefault: boolean;
  position: number;
  projectCount: number;
  deviceGrantCount: number;
  createdAt: string;
  updatedAt: string;
}

interface ProjectsResponse {
  items: ProjectWithStats[];
  total?: number;
}

type ProjectSelectionsByWorkspace = Record<string, string | undefined>;

interface PendingProjectActivation {
  workspaceId: string;
  projectId: string;
  previousDataUpdateCount: number;
}

interface ProjectActivationState {
  workspaceId: string;
  projectId: string;
  status: 'pending' | 'confirmed' | 'failed';
}

interface ProjectSelectionContextValue {
  workspaces: ProjectWorkspace[];
  workspacesLoading: boolean;
  workspacesError: boolean;
  selectedWorkspaceId?: string;
  selectedWorkspace?: ProjectWorkspace;
  setSelectedWorkspaceId: (workspaceId: string) => void;
  projects: ProjectWithStats[];
  projectsLoading: boolean;
  projectsRefreshing: boolean;
  projectsError: boolean;
  refetchProjects: () => Promise<void>;
  selectedProjectId?: string;
  selectedProject?: ProjectWithStats;
  setSelectedProjectId: (projectId?: string) => void;
  projectActivation: ProjectActivationState | null;
  activateProject: (project: Pick<Project, 'id' | 'workspaceId'>) => void;
}

const ProjectSelectionContext = createContext<ProjectSelectionContextValue | undefined>(undefined);

const STATS_TIMEOUT_MS = 5000;

async function fetchWorkspaces({ signal }: { signal?: AbortSignal } = {}): Promise<
  ProjectWorkspace[]
> {
  const response = await apiFetch('/api/workspaces', { signal }, { backend: HOME_BACKEND });
  if (!response.ok) throw new Error('Failed to fetch workspaces');
  return response.json() as Promise<ProjectWorkspace[]>;
}

async function fetchProjects({
  signal,
  workspaceId,
}: { signal?: AbortSignal; workspaceId?: string } = {}): Promise<ProjectsResponse> {
  const projectsUrl = workspaceId
    ? `/api/projects?workspaceId=${encodeURIComponent(workspaceId)}`
    : '/api/projects';
  const res = await apiFetch(projectsUrl, { signal }, { backend: HOME_BACKEND });
  if (!res.ok) throw new Error('Failed to fetch projects');
  const data = (await res.json()) as ProjectsResponse;

  const projectsWithStats = await Promise.all(
    data.items.map(async (project) => {
      try {
        const timeoutSignal =
          typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(STATS_TIMEOUT_MS)
            : undefined;
        const statsSignal =
          signal && timeoutSignal && typeof AbortSignal.any === 'function'
            ? AbortSignal.any([signal, timeoutSignal])
            : (signal ?? timeoutSignal);
        const statsRes = await apiFetch(
          `/api/projects/${project.id}/stats`,
          {
            signal: statsSignal,
          },
          { backend: HOME_BACKEND },
        );
        if (statsRes.ok) {
          const stats = (await statsRes.json()) as ProjectStats;
          return { ...project, stats };
        }
      } catch {
        // Stats are optional; project selection must remain available if enrichment fails.
      }
      return project;
    }),
  );

  return { ...data, items: projectsWithStats };
}

async function fetchProjectDetail(
  selector: { id?: string; path?: string },
  signal?: AbortSignal,
): Promise<ProjectWithStats> {
  async function lookup(url: string) {
    const response = await apiFetch(url, { signal }, { backend: HOME_BACKEND });
    if (signal?.aborted) throw new DOMException('The operation was aborted', 'AbortError');
    return response.ok ? ((await response.json()) as ProjectWithStats) : null;
  }

  if (selector.id) {
    const project = await lookup(`/api/projects/${encodeURIComponent(selector.id)}`);
    if (project?.id === selector.id) return project;
  }
  if (selector.path) {
    const project = await lookup(`/api/projects/by-path?path=${encodeURIComponent(selector.path)}`);
    if (project?.rootPath === selector.path) return project;
  }

  throw new Error('Failed to resolve project selection');
}

function readHybridStorageValue(key: string): string | null {
  if (typeof window === 'undefined') return null;
  return window.sessionStorage.getItem(key) ?? window.localStorage.getItem(key);
}

function readSelectedProjectId(): string | null {
  return readHybridStorageValue(PROJECT_STORAGE_KEY);
}

function readSelectedWorkspaceId(): string | null {
  return readHybridStorageValue(WORKSPACE_STORAGE_KEY);
}

function readProjectSelectionMap(storage: Storage): Record<string, string> {
  const raw = storage.getItem(WORKSPACE_PROJECTS_STORAGE_KEY);
  if (!raw) return {};

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] =>
          entry[0].length > 0 && typeof entry[1] === 'string' && entry[1].length > 0,
      ),
    );
  } catch {
    return {};
  }
}

function readSelectedProjectsByWorkspace(): ProjectSelectionsByWorkspace {
  if (typeof window === 'undefined') return {};
  return {
    ...readProjectSelectionMap(window.localStorage),
    ...readProjectSelectionMap(window.sessionStorage),
  };
}

function writeProjectSelectionMap(storage: Storage, selections: Record<string, string>): void {
  if (Object.keys(selections).length === 0) {
    storage.removeItem(WORKSPACE_PROJECTS_STORAGE_KEY);
    return;
  }
  storage.setItem(WORKSPACE_PROJECTS_STORAGE_KEY, JSON.stringify(selections));
}

function persistSelectedWorkspace(workspaceId: string): void {
  if (typeof window === 'undefined') return;
  window.sessionStorage.setItem(WORKSPACE_STORAGE_KEY, workspaceId);
  window.localStorage.setItem(WORKSPACE_STORAGE_KEY, workspaceId);
}

function persistSelectedProject(workspaceId: string, projectId?: string): void {
  if (typeof window === 'undefined') return;

  const sessionSelections = readProjectSelectionMap(window.sessionStorage);
  const localSelections = readProjectSelectionMap(window.localStorage);

  if (projectId) {
    sessionSelections[workspaceId] = projectId;
    localSelections[workspaceId] = projectId;
    window.sessionStorage.setItem(PROJECT_STORAGE_KEY, projectId);
    window.localStorage.setItem(PROJECT_STORAGE_KEY, projectId);
  } else {
    delete sessionSelections[workspaceId];
    window.sessionStorage.removeItem(PROJECT_STORAGE_KEY);
  }

  writeProjectSelectionMap(window.sessionStorage, sessionSelections);
  writeProjectSelectionMap(window.localStorage, localSelections);
}

export function ProjectSelectionProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [selectedWorkspaceId, setSelectedWorkspaceIdState] = useState<string | undefined>(
    () => readSelectedWorkspaceId() ?? undefined,
  );
  const [selectedProjectsByWorkspace, setSelectedProjectsByWorkspace] =
    useState<ProjectSelectionsByWorkspace>(readSelectedProjectsByWorkspace);
  const legacySelectedProjectIdRef = useRef(readSelectedProjectId());
  const inRouter = useInRouterContext();
  const urlSelectorRef = useRef(
    typeof window === 'undefined' ? null : readProjectSelector(window.location.search),
  );
  const [selectionVersion, setSelectionVersion] = useState(0);
  // A finished lookup can still lack authority over the initial history entry.
  const [urlProjectId, setUrlProjectId] = useState<string | null | undefined>(() =>
    urlSelectorRef.current ? undefined : null,
  );
  const urlSelectionApplied = urlProjectId !== undefined;
  const pendingActivationRef = useRef<PendingProjectActivation | null>(null);
  const [projectActivation, setProjectActivation] = useState<ProjectActivationState | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const localProjectId = window.localStorage.getItem(PROJECT_STORAGE_KEY);
    if (!window.sessionStorage.getItem(PROJECT_STORAGE_KEY) && localProjectId) {
      window.sessionStorage.setItem(PROJECT_STORAGE_KEY, localProjectId);
    }
    const localWorkspaceId = window.localStorage.getItem(WORKSPACE_STORAGE_KEY);
    if (!window.sessionStorage.getItem(WORKSPACE_STORAGE_KEY) && localWorkspaceId) {
      window.sessionStorage.setItem(WORKSPACE_STORAGE_KEY, localWorkspaceId);
    }
  }, []);

  const workspacesQuery = useQuery({
    queryKey: ['workspaces'],
    queryFn: ({ signal }) => fetchWorkspaces({ signal }),
  });

  const urlProjectQuery = useQuery({
    queryKey: projectsQueryKeys.detail(urlSelectorRef.current ?? {}),
    queryFn: ({ signal }) => fetchProjectDetail(urlSelectorRef.current ?? {}, signal),
    enabled: Boolean(urlSelectorRef.current),
    retry: false,
  });

  useEffect(() => {
    const workspaces = workspacesQuery.data;
    if (!workspaces) return;

    if (urlSelectorRef.current && !urlSelectionApplied) {
      if (urlProjectQuery.fetchStatus !== 'idle') return;

      const targetProject = urlProjectQuery.isSuccess ? urlProjectQuery.data : undefined;
      if (
        targetProject &&
        workspaces.some((workspace) => workspace.id === targetProject.workspaceId)
      ) {
        setSelectedWorkspaceIdState(targetProject.workspaceId);
        persistSelectedWorkspace(targetProject.workspaceId);
        setSelectedProjectsByWorkspace((current) => ({
          ...current,
          [targetProject.workspaceId]: targetProject.id,
        }));
        persistSelectedProject(targetProject.workspaceId, targetProject.id);
        setUrlProjectId(targetProject.id);
        return;
      }
      setUrlProjectId(null);
    }

    if (
      selectedWorkspaceId &&
      workspaces.some((workspace) => workspace.id === selectedWorkspaceId)
    ) {
      return;
    }

    const defaultWorkspace = workspaces.find((workspace) => workspace.isDefault);
    if (!defaultWorkspace) return;
    setSelectedWorkspaceIdState(defaultWorkspace.id);
    persistSelectedWorkspace(defaultWorkspace.id);
  }, [
    selectedWorkspaceId,
    urlSelectionApplied,
    urlProjectQuery.data,
    urlProjectQuery.fetchStatus,
    urlProjectQuery.isSuccess,
    workspacesQuery.data,
  ]);

  const effectiveSelectedWorkspaceId = selectedWorkspaceId;

  const projectsQuery = useQuery({
    queryKey: projectsQueryKeys.available(effectiveSelectedWorkspaceId),
    queryFn: ({ signal }) => fetchProjects({ signal, workspaceId: effectiveSelectedWorkspaceId }),
    enabled: Boolean(effectiveSelectedWorkspaceId),
  });

  const storedSelectedProjectId = effectiveSelectedWorkspaceId
    ? selectedProjectsByWorkspace[effectiveSelectedWorkspaceId]
    : undefined;
  const legacySelectedProjectId =
    !storedSelectedProjectId && workspacesQuery.data?.length === 1
      ? (legacySelectedProjectIdRef.current ?? undefined)
      : undefined;
  const unlockedSelectedProjectId = storedSelectedProjectId ?? legacySelectedProjectId;

  useEffect(() => {
    if (!urlSelectionApplied) return;

    const workspaceId = effectiveSelectedWorkspaceId;
    const projectsData = projectsQuery.data;
    if (!workspaceId || !projectsData) return;

    const projectItems = projectsData.items ?? [];
    const currentProjectId = unlockedSelectedProjectId;
    const pendingActivation = pendingActivationRef.current;
    if (
      pendingActivation?.workspaceId === workspaceId &&
      pendingActivation.projectId === currentProjectId
    ) {
      const hasFreshTargetData =
        !projectsQuery.isFetching &&
        (queryClient.getQueryState(projectsQueryKeys.available(workspaceId))?.dataUpdateCount ??
          0) > pendingActivation.previousDataUpdateCount;
      if (!hasFreshTargetData) return;
      pendingActivationRef.current = null;
    }

    if (currentProjectId && projectItems.some((project) => project.id === currentProjectId)) {
      if (selectedProjectsByWorkspace[workspaceId] !== currentProjectId) {
        setSelectedProjectsByWorkspace((current) => ({
          ...current,
          [workspaceId]: currentProjectId,
        }));
        persistSelectedProject(workspaceId, currentProjectId);
      }
      return;
    }

    // The localStorage fallback only applies to stale selections. A selection the
    // user cleared in this tab must resolve to the first project; consulting the
    // retained localStorage value here would resurrect the cleared project.
    let localFallback: string | undefined;
    if (currentProjectId && typeof window !== 'undefined') {
      localFallback =
        readProjectSelectionMap(window.localStorage)[workspaceId] ??
        (workspacesQuery.data?.length === 1
          ? (window.localStorage.getItem(PROJECT_STORAGE_KEY) ?? undefined)
          : undefined);
    }
    const nextProjectId =
      (localFallback && projectItems.some((project) => project.id === localFallback)
        ? localFallback
        : undefined) ?? projectItems[0]?.id;

    if (!currentProjectId && !nextProjectId) return;

    setSelectedProjectsByWorkspace((current) => ({
      ...current,
      [workspaceId]: nextProjectId,
    }));
    persistSelectedProject(workspaceId, nextProjectId);
    legacySelectedProjectIdRef.current = nextProjectId ?? null;
  }, [
    effectiveSelectedWorkspaceId,
    projectsQuery.data,
    projectsQuery.isFetching,
    queryClient,
    selectedProjectsByWorkspace,
    unlockedSelectedProjectId,
    urlSelectionApplied,
    workspacesQuery.data?.length,
  ]);

  const retireUrlSelection = useCallback(() => {
    urlSelectorRef.current = null;
    setUrlProjectId(null);
  }, []);

  const manualSelection = useCallback(() => {
    retireUrlSelection();
    setSelectionVersion((version) => version + 1);
  }, [retireUrlSelection]);

  const setSelectedWorkspaceId = useCallback(
    (workspaceId: string) => {
      if (!workspacesQuery.data?.some((workspace) => workspace.id === workspaceId)) return;
      if (workspaceId !== effectiveSelectedWorkspaceId) manualSelection();
      pendingActivationRef.current = null;
      setSelectedWorkspaceIdState(workspaceId);
      persistSelectedWorkspace(workspaceId);
    },
    [effectiveSelectedWorkspaceId, manualSelection, workspacesQuery.data],
  );

  const setSelectedProjectId = useCallback(
    (projectId?: string) => {
      if (!effectiveSelectedWorkspaceId) return;
      if (projectId !== unlockedSelectedProjectId) manualSelection();
      pendingActivationRef.current = null;
      setSelectedProjectsByWorkspace((current) => ({
        ...current,
        [effectiveSelectedWorkspaceId]: projectId,
      }));
      persistSelectedProject(effectiveSelectedWorkspaceId, projectId);
      legacySelectedProjectIdRef.current = projectId ?? null;
    },
    [effectiveSelectedWorkspaceId, manualSelection, unlockedSelectedProjectId],
  );

  const activateProject = useCallback(
    (project: Pick<Project, 'id' | 'workspaceId'>): void => {
      if (!workspacesQuery.data?.some((workspace) => workspace.id === project.workspaceId)) {
        return;
      }

      if (
        project.id !== unlockedSelectedProjectId ||
        project.workspaceId !== effectiveSelectedWorkspaceId
      )
        manualSelection();
      const targetQueryKey = projectsQueryKeys.available(project.workspaceId);
      pendingActivationRef.current = {
        workspaceId: project.workspaceId,
        projectId: project.id,
        previousDataUpdateCount: queryClient.getQueryState(targetQueryKey)?.dataUpdateCount ?? 0,
      };
      setSelectedWorkspaceIdState(project.workspaceId);
      setSelectedProjectsByWorkspace((current) => ({
        ...current,
        [project.workspaceId]: project.id,
      }));
      persistSelectedWorkspace(project.workspaceId);
      persistSelectedProject(project.workspaceId, project.id);
      legacySelectedProjectIdRef.current = project.id;
      setProjectActivation({
        workspaceId: project.workspaceId,
        projectId: project.id,
        status: 'pending',
      });
      const settleActivation = (status: ProjectActivationState['status']): void => {
        setProjectActivation((current) =>
          current?.workspaceId === project.workspaceId && current.projectId === project.id
            ? { ...current, status }
            : current,
        );
      };
      void queryClient
        .fetchQuery({
          queryKey: targetQueryKey,
          queryFn: ({ signal }) => fetchProjects({ signal, workspaceId: project.workspaceId }),
          staleTime: 0,
        })
        .then((targetProjects) => {
          settleActivation(
            targetProjects.items.some((candidate) => candidate.id === project.id)
              ? 'confirmed'
              : 'failed',
          );
        })
        .catch(() => settleActivation('failed'));
    },
    [
      effectiveSelectedWorkspaceId,
      manualSelection,
      queryClient,
      unlockedSelectedProjectId,
      workspacesQuery.data,
    ],
  );

  const effectiveSelectedProjectId = unlockedSelectedProjectId;

  const selectedProject = useMemo(() => {
    if (!effectiveSelectedProjectId) return undefined;
    const availableProject = projectsQuery.data?.items.find(
      (project) => project.id === effectiveSelectedProjectId,
    );
    if (availableProject) return availableProject;
    if (urlProjectQuery.data?.id === effectiveSelectedProjectId) return urlProjectQuery.data;
    return undefined;
  }, [effectiveSelectedProjectId, projectsQuery.data, urlProjectQuery.data]);

  const selectedWorkspace = useMemo(
    () => workspacesQuery.data?.find((workspace) => workspace.id === effectiveSelectedWorkspaceId),
    [effectiveSelectedWorkspaceId, workspacesQuery.data],
  );

  const refetchProjects = useCallback(async () => {
    await projectsQuery.refetch();
  }, [projectsQuery]);

  const workspacesLoading = workspacesQuery.isLoading;
  const projectsLoading =
    workspacesLoading ||
    !effectiveSelectedWorkspaceId ||
    projectsQuery.isLoading ||
    (Boolean(urlSelectorRef.current) && !urlSelectionApplied);

  const verifyingProject =
    projectsLoading ||
    projectsQuery.isError ||
    projectsQuery.isRefetching ||
    (!!effectiveSelectedProjectId && !selectedProject);

  const value = useMemo<ProjectSelectionContextValue>(
    () => ({
      workspaces: workspacesQuery.data ?? [],
      workspacesLoading,
      workspacesError: workspacesQuery.isError,
      selectedWorkspaceId: effectiveSelectedWorkspaceId,
      selectedWorkspace,
      setSelectedWorkspaceId,
      projects: projectsQuery.data?.items ?? [],
      projectsLoading,
      projectsRefreshing: projectsQuery.isRefetching,
      projectsError: projectsQuery.isError,
      refetchProjects,
      selectedProjectId: effectiveSelectedProjectId,
      selectedProject,
      projectActivation,
      setSelectedProjectId,
      activateProject,
    }),
    [
      activateProject,
      effectiveSelectedProjectId,
      effectiveSelectedWorkspaceId,
      projectsLoading,
      projectsQuery.data,
      projectsQuery.isError,
      projectsQuery.isRefetching,
      projectActivation,
      refetchProjects,
      selectedProject,
      selectedWorkspace,
      setSelectedProjectId,
      setSelectedWorkspaceId,
      workspacesLoading,
      workspacesQuery.data,
      workspacesQuery.isError,
    ],
  );

  return (
    <ProjectSelectionContext.Provider value={value}>
      {inRouter ? (
        <TrackRouteOwner
          project={verifyingProject ? undefined : selectedProject}
          pendingProject={
            verifyingProject
              ? {
                  projectId: effectiveSelectedProjectId,
                  workspaceId: effectiveSelectedWorkspaceId,
                }
              : undefined
          }
          urlProjectId={urlProjectId}
          retireUrlSelection={retireUrlSelection}
          selectionVersion={selectionVersion}
        >
          {children}
        </TrackRouteOwner>
      ) : (
        children
      )}
    </ProjectSelectionContext.Provider>
  );
}

export function useSelectedProject() {
  const context = useContext(ProjectSelectionContext);
  if (!context) {
    throw new Error('useSelectedProject must be used within a ProjectSelectionProvider');
  }
  return context;
}

export {
  PROJECT_STORAGE_KEY,
  WORKSPACE_PROJECTS_STORAGE_KEY,
  WORKSPACE_STORAGE_KEY,
  fetchProjectDetail,
  fetchProjects,
  fetchWorkspaces,
};
