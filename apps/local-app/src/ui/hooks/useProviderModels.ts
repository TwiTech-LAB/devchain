import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { providerModelQueries, type ProviderModelOption } from '@/ui/lib/provider-models';
import { useAmbientBackend, useFetchFactory } from '@/ui/hooks/useFetchFactory';

/**
 * Catalog names are unique per provider case-insensitively (the DB index is on
 * `lower(name)`), so a configured override matches its catalog row in any case.
 * The override keeps its own spelling: it is the exact launch string.
 */
export function sameCatalogName(catalogName: string, configured: string): boolean {
  return catalogName.toLowerCase() === configured.toLowerCase();
}

const NO_MODELS: ProviderModelOption[] = [];

export interface UseProviderModelsOptions {
  providerId: string | null;
  /** Current model-override selection (`null` = Default). */
  modelOverride: string | null;
  /** Invoked with `null` when the selection is absent from the loaded catalog. */
  onStaleSelection: (next: string | null) => void;
}

export interface UseProviderModelsResult {
  models: ProviderModelOption[];
  isLoading: boolean;
  /** The last read failed; `models` then holds the previous list, if there was one. */
  isError: boolean;
}

/**
 * Fetches a provider's model catalog (5-min staleTime, enabled only with a
 * providerId) and clears a stale model-override selection when a successful,
 * settled read no longer lists it. The selection state itself is owned by the
 * caller (it lives in form state); this hook only reports staleness via
 * `onStaleSelection` so the caller can reset its field.
 */
export function useProviderModels(options: UseProviderModelsOptions): UseProviderModelsResult {
  const fetchFn = useFetchFactory();
  const backend = useAmbientBackend();
  const { providerId, modelOverride, onStaleSelection } = options;

  const { data, isLoading, isError, isSuccess, fetchStatus } = useQuery({
    ...providerModelQueries.list(fetchFn, providerId, backend),
    enabled: !!providerId,
    staleTime: 5 * 60 * 1000,
    retry: false,
  });
  const models = data ?? NO_MODELS;
  // An old cached list during a refresh (or a paused one) does not prove that a model is gone.
  const isSettled = isSuccess && fetchStatus === 'idle';

  useEffect(() => {
    if (!providerId || !isSettled || !modelOverride) return;
    if (!models.some((model) => sameCatalogName(model.name, modelOverride))) {
      onStaleSelection(null);
    }
  }, [providerId, isSettled, models, modelOverride, onStaleSelection]);

  return { models, isLoading, isError };
}
