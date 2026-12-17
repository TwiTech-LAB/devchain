import { HOME_BACKEND, apiFetch, type FetchFn } from '@/ui/lib/api-transport';

export type PreflightStatus = 'pass' | 'fail' | 'warn';

export interface PreflightCheck {
  name: string;
  status: PreflightStatus;
  message: string;
  details?: string;
  remediation?: string;
}

export interface ProviderCheck {
  id: string;
  name: string;
  status: PreflightStatus;
  message: string;
  details?: string;
  binPath: string | null;
  binaryStatus: PreflightStatus;
  binaryMessage: string;
  binaryDetails?: string;
  mcpStatus?: PreflightStatus;
  mcpMessage?: string;
  mcpDetails?: string;
  mcpEndpoint?: string | null;
  usedByAgents?: string[];
  requiresProjectContext?: boolean;
}

export interface PreflightResult {
  overall: PreflightStatus;
  checks: PreflightCheck[];
  providers: ProviderCheck[];
  supportedMcpProviders: string[];
  timestamp: string;
}

export interface ProjectPreflightScope {
  projectId: string;
  trackId?: string;
  fetchFn: FetchFn;
}

export async function fetchPreflightChecks(
  projectPath?: string,
  opts?: { includeAllProviders?: boolean; project?: ProjectPreflightScope },
): Promise<PreflightResult> {
  const params = new URLSearchParams();
  if (opts?.project) {
    params.set('projectId', opts.project.projectId);
    if (opts.project.trackId) params.set('trackId', opts.project.trackId);
  } else if (projectPath) params.set('projectPath', projectPath);
  if (opts?.includeAllProviders === true) params.set('all', '1');
  const query = params.size > 0 ? `?${params.toString()}` : '';
  const url = `/api/preflight${query}`;
  const res = opts?.project
    ? await opts.project.fetchFn(url)
    : await apiFetch(url, undefined, { backend: HOME_BACKEND });
  if (!res.ok) {
    throw new Error('Failed to fetch preflight checks');
  }
  return res.json() as Promise<PreflightResult>;
}
