import type { ProjectCheckoutInspection } from '@/modules/worktrees/worktrees.types';
import { fetchOrThrow, SessionApiError } from '@/ui/lib/http-json';
import type {
  ConfiguredReplaceCommitInput,
  CreateFromTemplateInput,
  CreateFromTemplateResponse,
  ImportDryRunResponse,
  ImportProjectResponse,
  PathStatResult,
  ProjectRemoteOwner,
  ProjectWorkspace,
  DeleteProjectWorkspaceResult,
  ProjectPreMutationFailure,
  Project,
  ProjectsQueryData,
  ProjectTemplate,
  SetupPreviewRequest,
  SetupPreviewResponse,
  TemplateManifest,
  UpdateProjectInput,
  UpdateProjectResponse,
  UpgradeProjectResponse,
} from '@/ui/pages/projects/lib/project-contracts';
import { SCHEDULE_DELETIONS_CHANGED } from '@/common/project-replace.contract';
import { isProjectPreMutationFailure } from '@/ui/pages/projects/lib/project-failures';
import type { ProjectsPageApi } from '@/ui/pages/projects/lib/projects-page-api';
import type { WorkspaceTransitionDevice } from '@/ui/pages/projects/lib/projects-page-api';
import { HOME_BACKEND, apiFetch, type BackendId } from '@/ui/lib/api-transport';
import type { ExportData } from '@devchain/shared';

type ErrorBody = { message?: string; error?: string };

function failureText(body: ErrorBody, fallback: string): string {
  return body.message || body.error || fallback;
}

async function serverFailureMessage(response: Response): Promise<string> {
  const body = (await response.json().catch(() => ({}))) as ErrorBody;
  return failureText(body, `Request failed with status ${response.status}`);
}

async function postConfiguredReplace<T>(
  url: string,
  body: Record<string, unknown>,
  backend: BackendId = HOME_BACKEND,
): Promise<T> {
  const response = await apiFetch(
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    { backend },
  );
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    if (
      ((response.status === 409 && result?.code === SCHEDULE_DELETIONS_CHANGED) ||
        (response.status === 400 &&
          (result?.readiness?.ready === false ||
            (result?.dryRun === true && result.providerMappingRequired?.canImport === true)))) &&
      isProjectPreMutationFailure(result)
    ) {
      return result as T;
    }
    throw new Error(failureText(result, `Request failed with status ${response.status}`));
  }
  return response.json() as Promise<T>;
}

export function projectCheckoutRefusal(error: unknown): ProjectCheckoutInspection | undefined {
  if (!(error instanceof SessionApiError) || error.payload?.code !== 'PROJECT_CHECKOUTS_NOT_CLEAN')
    return;
  const { checkouts, discardToken } = error.payload.details ?? {};
  if (Array.isArray(checkouts) && typeof discardToken === 'string')
    return { checkouts, discardToken };
}

export class ProjectsHttpApi implements ProjectsPageApi {
  async listProjects(): Promise<ProjectsQueryData> {
    const response = await apiFetch('/api/projects', undefined, { backend: HOME_BACKEND });
    if (!response.ok) throw new Error('Failed to fetch projects');
    const data = (await response.json()) as ProjectsQueryData;

    const items = await Promise.all(
      data.items.map(async (project: Project) => {
        try {
          const statsResponse = await apiFetch(`/api/projects/${project.id}/stats`, undefined, {
            backend: HOME_BACKEND,
          });
          if (statsResponse.ok) {
            return { ...project, stats: await statsResponse.json() };
          }
        } catch {
          // Project statistics are supplementary; the project list remains usable without them.
        }
        return project;
      }),
    );

    return { ...data, items };
  }

  async listWorkspaces(): Promise<ProjectWorkspace[]> {
    const response = await apiFetch('/api/workspaces', undefined, { backend: HOME_BACKEND });
    if (!response.ok) throw new Error('Failed to fetch workspaces');
    return response.json() as Promise<ProjectWorkspace[]>;
  }

  async listPairedDevices(): Promise<WorkspaceTransitionDevice[]> {
    const response = await apiFetch('/api/e2ee/devices', undefined, { backend: HOME_BACKEND });
    if (!response.ok) throw new Error('Failed to fetch paired devices');
    return response.json() as Promise<WorkspaceTransitionDevice[]>;
  }

  async createWorkspace(name: string): Promise<ProjectWorkspace> {
    return this.workspaceRequest('/api/workspaces', 'POST', { name });
  }

  async renameWorkspace(workspaceId: string, name: string): Promise<ProjectWorkspace> {
    return this.workspaceRequest(`/api/workspaces/${encodeURIComponent(workspaceId)}`, 'PATCH', {
      name,
    });
  }

  async reorderWorkspaces(workspaceIds: string[]): Promise<ProjectWorkspace[]> {
    return this.workspaceRequest('/api/workspaces/reorder', 'PUT', { workspaceIds });
  }

  async deleteWorkspace(
    workspaceId: string,
    replacementWorkspaceId: string,
  ): Promise<DeleteProjectWorkspaceResult> {
    return this.workspaceRequest(`/api/workspaces/${encodeURIComponent(workspaceId)}`, 'DELETE', {
      replacementWorkspaceId,
    });
  }

  private async workspaceRequest<T>(
    url: string,
    method: 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    body: Record<string, unknown>,
  ): Promise<T> {
    const response = await apiFetch(
      url,
      {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      { backend: HOME_BACKEND },
    );
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.message || error.error || 'Workspace request failed');
    }
    return response.json() as Promise<T>;
  }

  async statPath(path: string): Promise<PathStatResult> {
    const response = await apiFetch(
      '/api/fs/stat',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      },
      { backend: HOME_BACKEND },
    );
    if (!response.ok) return { exists: false, isFile: false };
    const stat = (await response.json()) as Partial<PathStatResult>;
    return { exists: stat.exists === true, isFile: stat.isFile === true };
  }

  async listTemplates(): Promise<ProjectTemplate[]> {
    const response = await apiFetch('/api/templates', undefined, { backend: HOME_BACKEND });
    if (!response.ok) throw new Error('Failed to fetch templates');
    const data = (await response.json()) as { templates: ProjectTemplate[] };
    return data.templates.map(({ slug, name, source, versions, latestVersion, description }) => ({
      slug,
      name,
      source,
      versions,
      latestVersion,
      description: description ?? null,
    }));
  }

  async readTemplateManifest(projectId: string): Promise<TemplateManifest | null> {
    try {
      const response = await apiFetch(`/api/projects/${projectId}/template-manifest`, undefined, {
        backend: HOME_BACKEND,
      });
      if (!response.ok) return null;
      return (await response.json()) as TemplateManifest | null;
    } catch {
      return null;
    }
  }

  async createFromTemplate(input: CreateFromTemplateInput): Promise<CreateFromTemplateResponse> {
    const response = await apiFetch(
      '/api/projects/from-template',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...input, version: input.version || null }),
      },
      { backend: HOME_BACKEND },
    );
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      if (response.status === 400 && result?.success === false && result.providerMappingRequired) {
        return result as CreateFromTemplateResponse;
      }
      throw new Error(failureText(result, 'Failed to create project from template'));
    }
    return response.json() as Promise<CreateFromTemplateResponse>;
  }

  async updateProject(
    projectId: string,
    input: UpdateProjectInput,
  ): Promise<UpdateProjectResponse> {
    const response = await apiFetch(
      `/api/projects/${projectId}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
      { backend: HOME_BACKEND },
    );
    if (!response.ok) {
      const error = await response.json().catch(() => ({ message: 'Failed to update project' }));
      throw new Error(error.message || 'Failed to update project');
    }
    return response.json() as Promise<UpdateProjectResponse>;
  }

  async deleteProject(projectId: string, discardToken?: string): Promise<void> {
    const query = discardToken ? `?discardToken=${encodeURIComponent(discardToken)}` : '';
    await fetchOrThrow(
      `/api/projects/${projectId}${query}`,
      { method: 'DELETE' },
      'Failed to delete project',
      (input, init) => apiFetch(input, init, { backend: HOME_BACKEND }),
    );
  }

  async loadSetupPreview(
    request: SetupPreviewRequest,
    backend: BackendId = HOME_BACKEND,
  ): Promise<SetupPreviewResponse> {
    const response = await apiFetch(
      '/api/projects/setup-preview',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      },
      { backend },
    );
    if (!response.ok) {
      const error = await response
        .json()
        .catch(() => ({ message: 'Failed to load template preview' }));
      throw new Error(error.message || 'Failed to load template preview');
    }
    return response.json() as Promise<SetupPreviewResponse>;
  }

  async readHomeTemplateContent(
    slug: string,
    version?: string | null,
  ): Promise<Record<string, unknown>> {
    const path = version
      ? `/api/templates/${encodeURIComponent(slug)}/versions/${encodeURIComponent(version)}`
      : `/api/templates/${encodeURIComponent(slug)}`;
    const response = await apiFetch(path, undefined, { backend: HOME_BACKEND });
    if (!response.ok) throw new Error(await serverFailureMessage(response));
    const body = (await response.json()) as { content: Record<string, unknown> };
    return body.content;
  }

  async loadUpgradePreview(
    projectId: string,
    targetVersion: string,
    backend: BackendId = HOME_BACKEND,
  ): Promise<SetupPreviewResponse> {
    const response = await apiFetch(
      `/api/projects/${encodeURIComponent(projectId)}/upgrade-template/preview`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetVersion }),
      },
      { backend },
    );
    const result = (await response.json().catch(() => ({}))) as
      | SetupPreviewResponse
      | ProjectPreMutationFailure
      | ErrorBody;
    if (isProjectPreMutationFailure(result)) throw new Error(result.error);
    if (!response.ok) {
      throw new Error(failureText(result as ErrorBody, 'Failed to load upgrade preview'));
    }
    return result as SetupPreviewResponse;
  }

  async loadProjectExport(
    projectId: string,
    backend: BackendId = HOME_BACKEND,
  ): Promise<ExportData> {
    const response = await apiFetch(
      `/api/projects/${encodeURIComponent(projectId)}/export`,
      undefined,
      { backend },
    );
    if (!response.ok) throw new Error(await serverFailureMessage(response));
    return (await response.json()) as ExportData;
  }

  runImportDryRun(
    projectId: string,
    input: Record<string, unknown>,
    backend?: BackendId,
  ): Promise<ImportDryRunResponse> {
    return postConfiguredReplace(
      `/api/projects/${encodeURIComponent(projectId)}/import?dryRun=true`,
      input,
      backend,
    );
  }

  commitImport(
    projectId: string,
    input: ConfiguredReplaceCommitInput,
    backend?: BackendId,
  ): Promise<ImportProjectResponse> {
    return postConfiguredReplace(
      `/api/projects/${encodeURIComponent(projectId)}/import`,
      input,
      backend,
    );
  }

  commitUpgrade(
    projectId: string,
    input: ConfiguredReplaceCommitInput,
    backend?: BackendId,
  ): Promise<UpgradeProjectResponse> {
    return postConfiguredReplace(
      `/api/projects/${encodeURIComponent(projectId)}/upgrade-template`,
      input,
      backend,
    );
  }

  async pullRemoteProject(projectId: string): Promise<void> {
    const response = await apiFetch(
      `/api/remotes/bindings/${encodeURIComponent(projectId)}/pull`,
      { method: 'POST' },
      { backend: HOME_BACKEND },
    );
    if (!response.ok) throw new Error(await serverFailureMessage(response));
  }

  async listRemoteOwners(): Promise<ProjectRemoteOwner[]> {
    const [bindingsResponse, remotesResponse] = await Promise.all([
      apiFetch('/api/remotes/bindings', undefined, { backend: HOME_BACKEND }),
      apiFetch('/api/remotes', undefined, { backend: HOME_BACKEND }),
    ]);
    if (!bindingsResponse.ok) throw new Error('Failed to fetch remote bindings');
    const bindings = (
      (await bindingsResponse.json()) as {
        items?: Array<{ projectId: string; remoteId: string; state: string }>;
      }
    ).items;
    // Names only label the lock; an unavailable remote list still disables the actions.
    const remotes = remotesResponse.ok
      ? (((await remotesResponse.json()) as { items?: Array<{ id: string; name: string }> })
          .items ?? [])
      : [];
    const names = new Map(remotes.map((remote) => [remote.id, remote.name]));
    return (bindings ?? []).flatMap((binding) =>
      isRemoteOwnedState(binding.state)
        ? [
            {
              projectId: binding.projectId,
              remoteId: binding.remoteId,
              remoteName: names.get(binding.remoteId) ?? null,
              state: binding.state,
            },
          ]
        : [],
    );
  }
}

function isRemoteOwnedState(state: string): state is ProjectRemoteOwner['state'] {
  return state === 'attaching' || state === 'remote' || state === 'detaching';
}

export const projectsHttpApi = new ProjectsHttpApi();
