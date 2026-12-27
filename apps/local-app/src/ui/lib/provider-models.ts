import { queryOptions } from '@tanstack/react-query';
import type { BackendId, FetchFn } from './api-transport';
import { fetchJsonOrThrow } from './http-json';
import { providerModelQueryKeys } from './provider-model-query-keys';

export interface ProviderModelOption {
  id: string;
  /** The provider-native model identifier, used verbatim in overrides. */
  name: string;
}

export const MODEL_LIST_FAILED_MESSAGE = 'Could not load the model list.';

/**
 * Throws on any unexpected shape: a list read as shorter than it is would make a form drop a
 * model override that still exists.
 */
export function parseProviderModels(payload: unknown): ProviderModelOption[] {
  if (!Array.isArray(payload)) throw new Error('Malformed provider model list');
  return payload.map((entry: unknown) => {
    const { id, name } = (entry ?? {}) as { id?: unknown; name?: unknown };
    if (typeof id !== 'string' || !id || typeof name !== 'string' || !name.trim()) {
      throw new Error('Malformed provider model list');
    }
    return { id, name: name.trim() };
  });
}

export const providerModelQueries = {
  /** `backend` must be the backend that `fetchFn` sends the request to. */
  list: (fetchFn: FetchFn, providerId: string | null, backend: BackendId) =>
    queryOptions({
      queryKey: providerModelQueryKeys.main(providerId ?? 'none', backend),
      queryFn: async () =>
        parseProviderModels(
          await fetchJsonOrThrow<unknown>(
            `/api/providers/${encodeURIComponent(providerId!)}/models`,
            {},
            'Failed to fetch provider models',
            fetchFn,
          ),
        ),
    }),
};
