import type {
  OperatorEnablePublicRequest,
  OperatorMcpAccessService,
  OperatorMcpConfig,
  OperatorMcpConfigPatch,
  OperatorPermissionsRequest,
  OperatorTokenRequest,
} from '@/modules/operator-mcp/operator-mcp-access.service';
import type { RoutineAnswersChange } from '@/modules/settings/local/delegates/operator-routine-answers.delegate';
import type { OperatorMcpConfigController } from '@/modules/operator-mcp/operator-mcp.controller';
import type { PendingOperatorHelper } from '@/modules/events/catalog/operator.helper';
import type {
  ApprovedOperatorHelper,
  OperatorHelperApproval,
} from '@/modules/settings/operator-helper-settings';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { HOME_BACKEND, apiFetch } from './api-transport';
import type { ActiveRemote } from './backend-context';
import { REMOTES_QUERY_PREFIX } from './backend-provider';
import { fetchJsonOrThrow, fetchOrThrow } from './http-json';

const configPath = '/api/operator-mcp/config';
const tokenPath = '/api/operator-mcp/token';
const publicLinkPath = '/api/operator-mcp/public-link';
const helpersPath = '/api/operator-mcp/helpers';
const homeFetch = (input: RequestInfo | URL, init?: RequestInit) =>
  apiFetch(input, init, { backend: HOME_BACKEND });

export const operatorMcpConfigKey = ['operator-mcp', 'config'] as const;
export const operatorMcpPublicLinkKey = ['operator-mcp', 'public-link'] as const;
export const operatorMcpRemotesKey = [...REMOTES_QUERY_PREFIX, 'operator-mcp'] as const;
export const operatorHelpersKey = ['operator-mcp', 'helpers'] as const;
export const approvedOperatorHelpersKey = [...operatorHelpersKey, 'approved'] as const;
export const pendingOperatorHelpersKey = [...operatorHelpersKey, 'pending'] as const;

export async function fetchOperatorMcpRemotes({ signal }: { signal: AbortSignal }) {
  const remotes: ActiveRemote[] = [];
  let offset = 0;
  for (;;) {
    const { items = [], total = items.length } = await fetchJsonOrThrow<{
      items?: ActiveRemote[];
      total?: number;
    }>(
      offset ? `/api/remotes?offset=${offset}` : '/api/remotes',
      { signal },
      'Could not load VMs.',
      homeFetch,
    );
    remotes.push(...items);
    offset += items.length;
    if (items.length === 0 || offset >= total) return remotes;
  }
}

export function fetchOperatorMcpConfig() {
  return fetchJsonOrThrow<OperatorMcpConfig>(
    configPath,
    {},
    'Could not load Operator MCP.',
    homeFetch,
  );
}

export function updateOperatorMcpConfig(patch: OperatorMcpConfigPatch) {
  return fetchJsonOrThrow<OperatorMcpConfig>(
    configPath,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    },
    'Could not update Operator MCP.',
    homeFetch,
  );
}

const routineAnswersPath = '/api/operator-mcp/routine-answers';
type RoutineAnswers = ReturnType<OperatorMcpConfigController['routineAnswers']>;

export function fetchRoutineAnswers({ signal }: { signal: AbortSignal }) {
  return fetchJsonOrThrow<RoutineAnswers>(
    routineAnswersPath,
    { signal },
    'Could not load routine questions.',
    homeFetch,
  );
}

export function updateRoutineAnswers(change: RoutineAnswersChange) {
  return fetchJsonOrThrow<RoutineAnswers>(
    routineAnswersPath,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(change),
    },
    'Could not update routine questions.',
    homeFetch,
  );
}

export function updateOperatorPermissions(request: OperatorPermissionsRequest) {
  return fetchJsonOrThrow<OperatorMcpConfig>(
    '/api/operator-mcp/permissions',
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    },
    'Could not change OAuth app access.',
    homeFetch,
  );
}

export function enableOperatorMcpPublic(request: OperatorEnablePublicRequest) {
  return fetchJsonOrThrow<Awaited<ReturnType<OperatorMcpAccessService['enablePublic']>>>(
    '/api/operator-mcp/enable-public',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    },
    'Could not enable Public access.',
    homeFetch,
  );
}

export function replaceOperatorMcpToken({ createOnly = false }: OperatorTokenRequest = {}) {
  return fetchJsonOrThrow<Awaited<ReturnType<OperatorMcpAccessService['replaceToken']>>>(
    tokenPath,
    {
      method: 'POST',
      ...(createOnly && {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ createOnly }),
      }),
    },
    'Could not create an Operator MCP token.',
    homeFetch,
  );
}

export function removeOperatorMcpToken() {
  return fetchJsonOrThrow<OperatorMcpConfig>(
    tokenPath,
    { method: 'DELETE' },
    'Could not remove the Operator MCP token.',
    homeFetch,
  );
}

export function fetchOperatorMcpPublicLink() {
  return fetchJsonOrThrow<ReturnType<OperatorMcpAccessService['getPublicLink']>>(
    publicLinkPath,
    { cache: 'no-store' },
    'Could not load the Operator MCP public link.',
    homeFetch,
  );
}

export function replaceOperatorMcpPublicLink() {
  return fetchJsonOrThrow<Awaited<ReturnType<OperatorMcpAccessService['replacePublicLink']>>>(
    publicLinkPath,
    { method: 'POST' },
    'Could not replace the Operator MCP public link.',
    homeFetch,
  );
}

export function createOperatorHelperOffer() {
  return fetchJsonOrThrow<Awaited<ReturnType<OperatorMcpConfigController['createHelperOffer']>>>(
    `${helpersPath}/offer`,
    { method: 'POST' },
    'Could not create a helper setup command.',
    homeFetch,
  );
}

async function fetchHelperList<T>(path: string, signal: AbortSignal, error: string): Promise<T[]> {
  const helpers = await fetchJsonOrThrow<T[]>(path, { signal }, error, homeFetch);
  if (!Array.isArray(helpers)) throw new Error(error);
  return helpers;
}

export function fetchApprovedOperatorHelpers({ signal }: { signal: AbortSignal }) {
  return fetchHelperList<ApprovedOperatorHelper>(
    helpersPath,
    signal,
    'Could not load approved helpers.',
  );
}

export function fetchPendingOperatorHelpers({ signal }: { signal: AbortSignal }) {
  return fetchHelperList<PendingOperatorHelper>(
    `${helpersPath}/pending`,
    signal,
    'Could not load pending requests.',
  );
}

// A decision changes both the device lists and which method Public access resumes.
export async function refreshOperatorHelpers(client: QueryClient) {
  await Promise.all(
    [operatorHelpersKey, operatorMcpConfigKey].map(async (queryKey) => {
      await client.cancelQueries({ queryKey });
      await client.invalidateQueries({ queryKey });
    }),
  );
}

/** Remove entries from a cached helper list, then refetch. */
export async function dropFromHelperList<T>(
  client: QueryClient,
  key: QueryKey,
  keep: (helper: T) => boolean,
): Promise<void> {
  await client.cancelQueries({ queryKey: key, exact: true });
  client.setQueryData<T[]>(key, (helpers) => helpers?.filter(keep));
  await refreshOperatorHelpers(client);
}

export function decideOperatorHelper({
  pendingId,
  action,
}: {
  pendingId: string;
  action: 'approve' | 'deny';
}) {
  return fetchOrThrow(
    `${helpersPath}/pending/${encodeURIComponent(pendingId)}/${action}`,
    { method: 'POST' },
    'Could not decide the helper request. Try again.',
    homeFetch,
  );
}

export function revokeOperatorHelper({ kid, approvedAt }: OperatorHelperApproval) {
  const query = new URLSearchParams({ approvedAt });
  return fetchOrThrow(
    `${helpersPath}/${encodeURIComponent(kid)}?${query}`,
    { method: 'DELETE' },
    'Could not revoke the helper. Try again.',
    homeFetch,
  );
}
