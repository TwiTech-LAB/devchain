import type { ProjectsQueryData } from '@/ui/pages/projects/lib/project-contracts';
import type { ProvidersController } from '@/modules/providers/controllers/providers.controller';
import { useEffect, useRef, useState, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { providerConfigQueryPredicates } from '@/ui/lib/provider-configs';
import { Button } from '@/ui/components/ui/button';
import { Input } from '@/ui/components/ui/input';
import { Textarea } from '@/ui/components/ui/textarea';
import { Label } from '@/ui/components/ui/label';
import { Badge, OpaqueBadge } from '@/ui/components/ui/badge';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/ui/components/ui/tooltip';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/ui/components/ui/collapsible';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/ui/components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from '@/ui/components/ui/dialog';
import { getErrorMessage, useToastHelpers } from '@/ui/lib/toast-helpers';
import { HOME_BACKEND } from '@/ui/lib/api-transport';
import {
  Plus,
  Server,
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Trash2,
  Loader2,
  Search,
} from 'lucide-react';
import { TONE_CLASSES } from '@/ui/lib/status-tone';
import { cn } from '@/ui/lib/utils';
import { EnvEditor, type EnvEditorHandle } from '@/ui/components/EnvEditor';
import { ProviderEnvScopePopover } from '@/ui/components/ProviderEnvScopePopover';
import { fetchPreflightChecks } from '@/ui/lib/preflight';
import { providerModelQueryKeys } from '@/ui/lib/provider-model-query-keys';
import {
  providerEffortQueries,
  providerEffortQueryKeys,
  type ProviderEffort,
} from '@/ui/lib/provider-efforts';
import { providersQueryKeys, fetchProviders, type Provider } from '@/ui/lib/providers-query-keys';
import { useSelectedProject } from '@/ui/hooks/useProjectSelection';
import {
  useCrudMutation,
  optimisticAdd,
  optimisticMergeById,
  optimisticRemoveById,
} from '@/ui/hooks/useCrudMutations';
import { getMcpEndpointUrl } from '@/ui/lib/mcp-endpoint';
import {
  DEFAULT_CLAUDE_LAUNCH_SETTINGS_JSON,
  PROVIDER_CLI_NAMES,
  validateClaudeLaunchSettingsJson,
  type ProviderCliName,
} from '@devchain/shared';
import type { FetchFn } from '@/ui/lib/api-transport';
import {
  useAmbientBackend,
  useBackendFetch,
  useFetchFactory,
  useHomeFetch,
} from '@/ui/hooks/useFetchFactory';
import { markProviderCliOwnInstall, useProviderClisOverview } from '@/ui/hooks/useProviderClis';
import { ProviderCliVersionsSection } from '@/ui/components/providers/ProviderCliVersionsSection';
import { ProviderUsageSettingsCard } from '@/ui/components/providers/ProviderUsageSettingsCard';
import { CountBadge } from '@/ui/components/shared/CountBadge';
import { ConfirmDialog } from '@/ui/components/shared/ConfirmDialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/ui/components/ui/tabs';
import { useConfirmDialog } from '@/ui/hooks/useFormDialog';
import { useSubNavSearchParam } from '@/ui/hooks/useSubNavSearchParam';
import { useHomeQueryClient } from '@/ui/components/BackendBoundary';
import { useOptionalBackend } from '@/ui/lib/backend-context';

const PROVIDER_TYPES = ['codex', 'claude', 'opencode', 'agy', 'copilot', 'devin'] as const;
type ProviderType = (typeof PROVIDER_TYPES)[number];

function getDefaultBinPathForType(t: ProviderType) {
  if (t === 'codex') return 'codex';
  if (t === 'claude') return 'claude';
  if (t === 'opencode') return 'opencode';
  if (t === 'agy') return 'agy';
  if (t === 'copilot') return 'copilot';
  if (t === 'devin') return 'devin';
  return '';
}

interface ProviderModel {
  id: string;
  providerId: string;
  name: string;
  position: number;
  createdAt: string;
  updatedAt: string;
}

interface ProviderMutationError extends Error {
  field?: string;
}

function isProviderMutationError(error: unknown): error is ProviderMutationError {
  return Boolean(error && typeof error === 'object' && 'field' in error);
}

async function toProviderMutationError(
  res: Response,
  fallbackMessage: string,
): Promise<ProviderMutationError> {
  const body = await res.json().catch(() => ({ message: fallbackMessage }));
  const mutationError = new Error(body.message || fallbackMessage) as ProviderMutationError;
  // The HTTP exception filter nests the hint under `details`.
  const field = body.field ?? body.details?.field;
  if (typeof field === 'string') {
    mutationError.field = field;
  }
  return mutationError;
}

type FormErrorField = 'binPath' | 'autoCompactThreshold' | 'claudeLaunchSettingsJson' | 'env';

function formErrorFieldFor(field: string, fallback: FormErrorField = 'binPath'): FormErrorField {
  if (field === 'autoCompactThreshold' || field === 'claudeLaunchSettingsJson') return field;
  if (/^env(Scopes)?(\.|$)/.test(field)) return 'env';
  return fallback;
}

interface ProvidersQueryData {
  items: Provider[];
  total?: number;
  limit?: number;
  offset?: number;
}

async function createProvider(
  fetchFn: FetchFn,
  data: {
    name: string;
    binPath: string | null;
    autoCompactThreshold?: number;
    claudeLaunchSettingsJson?: string | null;
    env?: Record<string, string> | null;
  },
) {
  const res = await fetchFn('/api/providers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    throw await toProviderMutationError(res, 'Failed to create provider');
  }
  return res.json() as Promise<Awaited<ReturnType<ProvidersController['createProvider']>>>;
}

interface HomeOwnedProviderFields {
  autoCompactThreshold?: number | null;
  claudeLaunchSettingsJson?: string | null;
  env?: Record<string, string> | null;
  envScopes?: Record<string, string[]>;
}

type ProviderUpdateData = HomeOwnedProviderFields & { binPath?: string | null; vmOwned?: false };

const ALL_PROJECTS_QUERY_KEY = ['projects', 'all'] as const;

async function fetchAllProjects(fetchFn: FetchFn): Promise<ProjectsQueryData> {
  const res = await fetchFn('/api/projects?limit=10000');
  return res.json() as Promise<ProjectsQueryData>;
}

async function updateProvider(fetchFn: FetchFn, id: string, data: ProviderUpdateData) {
  const res = await fetchFn(`/api/providers/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    throw await toProviderMutationError(res, 'Failed to update provider');
  }
  return res.json() as Promise<Awaited<ReturnType<ProvidersController['updateProvider']>>>;
}

async function deleteProvider(fetchFn: FetchFn, id: string) {
  const res = await fetchFn(`/api/providers/${id}`, { method: 'DELETE' });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: 'Failed to delete provider' }));
    // Use the detailed message from the backend if available
    const message = error.message || error.details || 'Failed to delete provider';
    throw new Error(message);
  }
}

async function ensureProviderMcp(fetchFn: FetchFn, id: string, projectPath?: string) {
  const body = projectPath ? JSON.stringify({ projectPath }) : JSON.stringify({});
  const res = await fetchFn(`/api/providers/${id}/mcp/ensure`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: 'Failed to ensure MCP configuration' }));
    throw new Error(error.message || 'Failed to ensure MCP configuration');
  }
  return res.json() as Promise<Awaited<ReturnType<ProvidersController['ensureMcp']>>>;
}

async function fetchProviderModels(fetchFn: FetchFn, providerId: string): Promise<ProviderModel[]> {
  const res = await fetchFn(`/api/providers/${providerId}/models`);
  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: 'Failed to fetch provider models' }));
    throw new Error(error.message || 'Failed to fetch provider models');
  }
  return res.json() as Promise<ProviderModel[]>;
}

async function addProviderModel(
  fetchFn: FetchFn,
  providerId: string,
  name: string,
): Promise<ProviderModel> {
  const res = await fetchFn(`/api/providers/${providerId}/models`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: 'Failed to add model' }));
    throw new Error(error.message || 'Failed to add model');
  }
  return res.json() as Promise<ProviderModel>;
}

async function removeProviderModel(
  fetchFn: FetchFn,
  providerId: string,
  modelId: string,
): Promise<void> {
  const res = await fetchFn(`/api/providers/${providerId}/models/${modelId}`, {
    method: 'DELETE',
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: 'Failed to delete model' }));
    throw new Error(error.message || 'Failed to delete model');
  }
}

async function discoverProviderModels(
  fetchFn: FetchFn,
  providerId: string,
): Promise<{ added: string[]; existing: string[]; total: number }> {
  const res = await fetchFn(`/api/providers/${providerId}/models/discover`, { method: 'POST' });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: 'Failed to auto-discover models' }));
    throw new Error(error.message || 'Failed to auto-discover models');
  }
  return res.json() as Promise<{ added: string[]; existing: string[]; total: number }>;
}

async function addProviderEffort(
  fetchFn: FetchFn,
  providerId: string,
  name: string,
): Promise<ProviderEffort> {
  const res = await fetchFn(`/api/providers/${providerId}/efforts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: 'Failed to add effort' }));
    throw new Error(error.message || 'Failed to add effort');
  }
  return res.json() as Promise<ProviderEffort>;
}

async function removeProviderEffort(
  fetchFn: FetchFn,
  providerId: string,
  effortId: string,
): Promise<void> {
  const res = await fetchFn(`/api/providers/${providerId}/efforts/${effortId}`, {
    method: 'DELETE',
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: 'Failed to delete effort' }));
    throw new Error(error.message || 'Failed to delete effort');
  }
}

interface SyncResult {
  providerId: string;
  insertedCount: number;
  affectedProjectIds: string[];
  skippedExistingCount: number;
  skippedConflictCount: number;
  warnings: Array<{ projectId: string; profileId?: string; configName?: string; reason: string }>;
}

interface RescanResult {
  discovered: Array<{ name: string; binPath: string }>;
  alreadyPresent: string[];
  notFound: string[];
  syncResults: SyncResult[];
}

async function rescanProviders(fetchFn: FetchFn): Promise<RescanResult> {
  const res = await fetchFn('/api/providers/rescan', { method: 'POST' });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: 'Rescan failed' }));
    throw new Error(error.message || 'Failed to rescan providers');
  }
  return res.json() as Promise<RescanResult>;
}

function invalidateProviderConfigQueries(queryClient: ReturnType<typeof useQueryClient>) {
  queryClient.invalidateQueries({
    predicate: (query) =>
      query.queryKey[0] === providersQueryKeys.list()[0] ||
      providerConfigQueryPredicates.all(query),
  });
  // Also refresh the providers-page preflight badge
  queryClient.invalidateQueries({ queryKey: providersQueryKeys.preflightAll() });
}

function ProviderModelsSection({ provider }: { provider: Provider }) {
  const fetchFn = useFetchFactory();
  const backend = useAmbientBackend();
  const queryClient = useQueryClient();
  const { toast, showSuccess, showError } = useToastHelpers();
  const [isOpen, setIsOpen] = useState(false);
  const [newModelName, setNewModelName] = useState('');
  const [modelDeleteConfirm, setModelDeleteConfirm] = useState<ProviderModel | null>(null);
  const modelsQueryKey = providerModelQueryKeys.main(provider.id, backend);

  const {
    data: models = [],
    isLoading,
    isFetching,
    isError,
    error,
  } = useQuery({
    queryKey: modelsQueryKey,
    queryFn: () => fetchProviderModels(fetchFn, provider.id),
    enabled: true,
  });

  const addModelMutation = useMutation({
    mutationFn: (name: string) => addProviderModel(fetchFn, provider.id, name),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: providerModelQueryKeys.all });
      setNewModelName('');
      showSuccess({
        title: 'Model added',
        description: `Added model to ${provider.name}.`,
      });
    },
    onError: (mutationError) => {
      showError({
        title: 'Add failed',
        description: getErrorMessage(mutationError, 'Failed to add model.'),
      });
    },
  });

  const deleteModelMutation = useMutation({
    mutationFn: (modelId: string) => removeProviderModel(fetchFn, provider.id, modelId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: providerModelQueryKeys.all });
      setModelDeleteConfirm(null);
      showSuccess({
        title: 'Model deleted',
        description: `Removed model from ${provider.name}.`,
      });
    },
    onError: (mutationError) => {
      setModelDeleteConfirm(null);
      showError({
        title: 'Delete failed',
        description: getErrorMessage(mutationError, 'Failed to delete model.'),
      });
    },
  });

  const discoverModelsMutation = useMutation({
    mutationFn: () => discoverProviderModels(fetchFn, provider.id),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: providerModelQueryKeys.all });
      showSuccess({
        title: 'Discovery complete',
        description: `Added ${result.added.length} models, ${result.existing.length} already existed.`,
      });
    },
    onError: (mutationError) => {
      showError({
        title: 'Auto-discover failed',
        description: getErrorMessage(mutationError, 'Failed to discover models for provider.'),
      });
    },
  });

  const handleAddModel = () => {
    const name = newModelName.trim();
    if (!name) {
      toast({
        title: 'Model name required',
        description: 'Enter a model name before adding.',
        variant: 'destructive',
      });
      return;
    }
    addModelMutation.mutate(name);
  };

  const modelCount = models.length;

  return (
    <>
      <Collapsible open={isOpen} onOpenChange={setIsOpen} className="mt-4 border-t pt-4">
        <CollapsibleTrigger asChild>
          <Button variant="ghost" className="w-full justify-between px-2">
            <span className="flex items-center gap-2 text-sm font-medium">
              {isOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
              Models ({modelCount})
              {isFetching && <span className="text-xs text-muted-foreground">Refreshing...</span>}
            </span>
            <span className="text-xs text-muted-foreground">Manage provider models</span>
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-3 pt-3">
          {isLoading && <p className="text-sm text-muted-foreground">Loading models...</p>}
          {isError && (
            <p className="text-sm text-destructive">
              {getErrorMessage(error, 'Failed to load models.')}
            </p>
          )}

          {!isLoading && !isError && (
            <>
              <div className="max-h-56 overflow-y-auto rounded-md border bg-background">
                {models.length === 0 && (
                  <p className="px-3 py-2 text-sm text-muted-foreground">No models configured.</p>
                )}
                {models.map((model) => (
                  <div
                    key={model.id}
                    className="flex items-center justify-between gap-2 border-b px-3 py-2 last:border-b-0"
                  >
                    <code className="text-xs">{model.name}</code>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setModelDeleteConfirm(model)}
                      aria-label={`Delete model ${model.name}`}
                    >
                      <Trash2 className="h-4 w-4 text-destructive" />
                    </Button>
                  </div>
                ))}
              </div>

              <div className="flex items-center gap-2">
                <Input
                  value={newModelName}
                  onChange={(e) => setNewModelName(e.target.value)}
                  placeholder="provider/model-name"
                  aria-label="Add Model"
                />
                <Button onClick={handleAddModel} disabled={addModelMutation.isPending}>
                  Add Model
                </Button>
              </div>

              <div className="flex flex-wrap gap-2">
                {['opencode', 'agy', 'devin'].includes(provider.name.toLowerCase()) && (
                  <Button
                    variant="outline"
                    onClick={() => discoverModelsMutation.mutate()}
                    disabled={discoverModelsMutation.isPending}
                  >
                    {discoverModelsMutation.isPending ? 'Discovering...' : 'Auto Discover'}
                  </Button>
                )}
              </div>
            </>
          )}
        </CollapsibleContent>
      </Collapsible>

      <Dialog
        open={!!modelDeleteConfirm}
        onOpenChange={(open) => !open && setModelDeleteConfirm(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete Model</DialogTitle>
            <DialogDescription>
              Delete <strong>{modelDeleteConfirm?.name}</strong> from {provider.name}?
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setModelDeleteConfirm(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() =>
                modelDeleteConfirm && deleteModelMutation.mutate(modelDeleteConfirm.id)
              }
              disabled={deleteModelMutation.isPending}
            >
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function ProviderEffortsSection({ provider }: { provider: Provider }) {
  const fetchFn = useFetchFactory();
  const backend = useAmbientBackend();
  const queryClient = useQueryClient();
  const { toast, showSuccess, showError } = useToastHelpers();
  const [isOpen, setIsOpen] = useState(false);
  const [newEffortName, setNewEffortName] = useState('');
  const [effortDeleteConfirm, setEffortDeleteConfirm] = useState<ProviderEffort | null>(null);

  const { data, isLoading, isFetching, isError, error } = useQuery({
    ...providerEffortQueries.catalog(fetchFn, provider.id, backend),
    enabled: true,
  });

  const efforts = data?.efforts ?? [];
  const supportsEffort = data?.supportsEffort ?? false;
  const requiresModelForEffort = data?.requiresModelForEffort ?? false;

  const addEffortMutation = useMutation({
    mutationFn: (name: string) => addProviderEffort(fetchFn, provider.id, name),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: providerEffortQueryKeys.all });
      setNewEffortName('');
      showSuccess({
        title: 'Effort level added',
        description: `Added effort level to ${provider.name}.`,
      });
    },
    onError: (mutationError) => {
      showError({
        title: 'Add failed',
        description: getErrorMessage(mutationError, 'Failed to add effort level.'),
      });
    },
  });

  const deleteEffortMutation = useMutation({
    mutationFn: (effortId: string) => removeProviderEffort(fetchFn, provider.id, effortId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: providerEffortQueryKeys.all });
      setEffortDeleteConfirm(null);
      showSuccess({
        title: 'Effort level deleted',
        description: `Removed effort level from ${provider.name}.`,
      });
    },
    onError: (mutationError) => {
      setEffortDeleteConfirm(null);
      showError({
        title: 'Delete failed',
        description: getErrorMessage(mutationError, 'Failed to delete effort level.'),
      });
    },
  });

  const handleAddEffort = () => {
    const name = newEffortName.trim();
    if (!name) {
      toast({
        title: 'Effort level required',
        description: 'Enter an effort level before adding.',
        variant: 'destructive',
      });
      return;
    }
    addEffortMutation.mutate(name);
  };

  // Hidden entirely when the provider is not effort-capable (e.g. agy) or until the
  // capability signal resolves. Empty ≠ unsupported: a capable provider with an empty
  // catalog still shows the section + add affordance below (mirrors Models empty state).
  if (!supportsEffort) {
    return null;
  }

  const effortCount = efforts.length;

  return (
    <>
      <Collapsible open={isOpen} onOpenChange={setIsOpen} className="mt-4 border-t pt-4">
        <CollapsibleTrigger asChild>
          <Button variant="ghost" className="w-full justify-between px-2">
            <span className="flex items-center gap-2 text-sm font-medium">
              {isOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
              Effort Levels ({effortCount})
              {isFetching && <span className="text-xs text-muted-foreground">Refreshing...</span>}
            </span>
            <span className="text-xs text-muted-foreground">Manage provider effort levels</span>
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-3 pt-3">
          {isLoading && <p className="text-sm text-muted-foreground">Loading effort levels...</p>}
          {isError && (
            <p className="text-sm text-destructive">
              {getErrorMessage(error, 'Failed to load effort levels.')}
            </p>
          )}

          {!isLoading && !isError && (
            <>
              <div className="max-h-56 overflow-y-auto rounded-md border bg-background">
                {efforts.length === 0 && (
                  <p className="px-3 py-2 text-sm text-muted-foreground">
                    No effort levels configured.
                  </p>
                )}
                {efforts.map((effort) => (
                  <div
                    key={effort.id}
                    className="flex items-center justify-between gap-2 border-b px-3 py-2 last:border-b-0"
                  >
                    <code className="text-xs">{effort.name}</code>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setEffortDeleteConfirm(effort)}
                      aria-label={`Delete effort level ${effort.name}`}
                    >
                      <Trash2 className="h-4 w-4 text-destructive" />
                    </Button>
                  </div>
                ))}
              </div>

              <div className="flex items-center gap-2">
                <Input
                  value={newEffortName}
                  onChange={(e) => setNewEffortName(e.target.value)}
                  placeholder="high"
                  aria-label="Add Effort Level"
                />
                <Button onClick={handleAddEffort} disabled={addEffortMutation.isPending}>
                  Add Effort Level
                </Button>
              </div>

              {requiresModelForEffort && (
                <p className="text-xs text-muted-foreground">
                  Effort values for this provider apply per-model.
                </p>
              )}
            </>
          )}
        </CollapsibleContent>
      </Collapsible>

      <Dialog
        open={!!effortDeleteConfirm}
        onOpenChange={(open) => !open && setEffortDeleteConfirm(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete Effort Level</DialogTitle>
            <DialogDescription>
              Delete <strong>{effortDeleteConfirm?.name}</strong> from {provider.name}?
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEffortDeleteConfirm(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() =>
                effortDeleteConfirm && deleteEffortMutation.mutate(effortDeleteConfirm.id)
              }
              disabled={deleteEffortMutation.isPending}
            >
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

const HOME_OWNED_NOTE =
  'These settings belong to this PC. DevChain copies them to the VM at the next successful health check.';
const HOME_OWNED_SESSION_NOTE = 'A session that runs keeps its values until the next start.';

/**
 * Where a provider's home-owned fields (threshold, launch settings, env, env
 * scopes) live for the selected backend. A VM takes them from a home-managed
 * row of the same name at each health check, so they must be read and saved there.
 * - `own`: use the selected backend for every field (home cards, or a VM card
 *   without a home-managed row).
 * - `pending`: home's list is loading or failed; whether home owns the fields
 *   is unknown, so they are neither shown from the VM nor saved.
 * - `home`: home's row owns them.
 */
type HomeRowState =
  | { kind: 'own' }
  | { kind: 'pending'; failed: boolean }
  | { kind: 'home'; row: Provider };

function resolveHomeRow(
  name: string,
  cardsAreHome: boolean,
  homeProviders: Provider[] | undefined,
  homeFailed: boolean,
): HomeRowState {
  if (cardsAreHome) return { kind: 'own' };
  if (!homeProviders) return { kind: 'pending', failed: homeFailed };
  const row = homeProviders.find((p) => p.name === name && !p.vmOwned);
  return row ? { kind: 'home', row } : { kind: 'own' };
}

/** The row an edit loads the home-owned form fields from; null while home's list is unavailable. */
function homeOwnedSource(state: HomeRowState, provider: Provider): Provider | null {
  if (state.kind === 'pending') return null;
  return state.kind === 'home' ? state.row : provider;
}

function homeOwnedFormFields(provider: Provider | null) {
  return {
    autoCompactThreshold:
      provider?.autoCompactThreshold != null ? String(provider.autoCompactThreshold) : '',
    claudeLaunchSettingsJson: provider?.claudeLaunchSettingsJson ?? '',
    env: provider?.env ?? {},
    envScopes: provider?.envScopes ?? {},
  };
}

interface SplitSaveVars {
  /** The VM part: the binary path only; null when it did not change. */
  vm: { id: string; binPath: string | null } | null;
  /** The home part, keyed by home's own provider id. */
  home: { id: string; data: HomeOwnedProviderFields } | null;
}

class SplitSaveError extends Error {
  constructor(readonly failures: Array<{ target: 'vm' | 'home'; error: unknown }>) {
    super('Provider save failed');
  }
}

const TAB_KEYS = ['providers', 'cli-versions'] as const;
type TabKey = (typeof TAB_KEYS)[number];

export function ProvidersPage() {
  const [tab, setTab] = useSubNavSearchParam([...TAB_KEYS], 'providers', 'tab');
  const fetchFn = useFetchFactory();
  const homeFetch = useHomeFetch();
  const queryClient = useQueryClient();
  const homeQueryClient = useHomeQueryClient();
  const { toast, showSuccess, showError } = useToastHelpers();
  const { selectedProject } = useSelectedProject();
  // The provider cards follow the selected project's backend; the CLI-version
  // setting always belongs to home. `cardsAreHome` gates every home-managed
  // hint so a VM's cards never display home's managed state.
  const backend = useOptionalBackend();
  const cardsAreHome = !backend || backend.activeBackend === HOME_BACKEND;
  const { data: clisOverview } = useProviderClisOverview();
  const isManaged = (name: string): name is ProviderCliName =>
    PROVIDER_CLI_NAMES.some(
      (cli) => cli === name && clisOverview?.providers?.[cli]?.setting.homeManaged === true,
    );
  const [showDialog, setShowDialog] = useState(false);
  const [editingProvider, setEditingProvider] = useState<Provider | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<Provider | null>(null);
  const manageFromHomeDialog = useConfirmDialog<Provider>();
  // Edit mode only: where the home-owned form fields were loaded from. While
  // it is `pending`, the fields stay empty and locked until home's list loads.
  const [editHomeState, setEditHomeState] = useState<HomeRowState>({ kind: 'own' });
  const [pendingOwnInstallUpdate, setPendingOwnInstallUpdate] = useState<{
    id: string;
    data: ProviderUpdateData;
    cliProvider: ProviderCliName;
  } | null>(null);
  const [formData, setFormData] = useState({
    binPath: '',
    autoCompactThreshold: '',
    claudeLaunchSettingsJson: '',
    env: {} as Record<string, string>,
    envScopes: {} as Record<string, string[]>,
  });
  const [formError, setFormError] = useState<string | null>(null);
  const [formErrorField, setFormErrorField] = useState<FormErrorField | null>(null);
  const [providerType, setProviderType] = useState<ProviderType>('codex');
  const [binPathTouched, setBinPathTouched] = useState(false);
  const envEditorRef = useRef<EnvEditorHandle>(null);

  const { data: providersData, isLoading } = useQuery({
    queryKey: providersQueryKeys.list(),
    queryFn: () => fetchProviders(fetchFn),
  });

  // Home's provider list, on home's client: the ambient client is the VM's
  // when a remote project is selected.
  const homeProvidersQuery = useQuery(
    {
      queryKey: providersQueryKeys.list(),
      queryFn: () => fetchProviders(homeFetch),
      enabled: !cardsAreHome,
    },
    homeQueryClient,
  );
  const homeProviders = homeProvidersQuery.data?.items;
  const homeProvidersFailed = homeProvidersQuery.isError;
  const homeRowStateFor = (name: string) =>
    resolveHomeRow(name, cardsAreHome, homeProviders, homeProvidersFailed);

  // An edit opened before home's list arrived fills its home-owned fields
  // once the list resolves.
  useEffect(() => {
    if (!editingProvider || editHomeState.kind !== 'pending') return;
    const state = resolveHomeRow(
      editingProvider.name,
      cardsAreHome,
      homeProviders,
      homeProvidersFailed,
    );
    if (state.kind === 'pending') return;
    setFormData((prev) => ({
      ...prev,
      ...homeOwnedFormFields(homeOwnedSource(state, editingProvider)),
    }));
    setEditHomeState(state);
  }, [editingProvider, editHomeState, cardsAreHome, homeProviders, homeProvidersFailed]);

  // The env-scope picker offers the projects of the machine that saves the
  // scopes, because that machine accepts only its own project ids. Home's list
  // stays on home's client: the ambient client is the VM's when a remote
  // project is selected. The ambient fetch sends `/api/projects` to home for
  // every project (a home-always route), so the VM's list needs a fetch that
  // names the selected backend.
  const selectedBackendFetch = useBackendFetch(backend?.activeBackend ?? HOME_BACKEND);
  const homeProjectsQuery = useQuery(
    {
      queryKey: ALL_PROJECTS_QUERY_KEY,
      queryFn: () => fetchAllProjects(homeFetch),
      staleTime: 60000,
    },
    homeQueryClient,
  );
  const vmProjectsQuery = useQuery({
    queryKey: ALL_PROJECTS_QUERY_KEY,
    queryFn: () => fetchAllProjects(selectedBackendFetch),
    enabled: !cardsAreHome,
    staleTime: 60000,
  });

  const {
    data: preflightResult,
    isLoading: isPreflightLoading,
    isError: isPreflightError,
  } = useQuery({
    queryKey: providersQueryKeys.preflight(selectedProject?.rootPath),
    queryFn: () => fetchPreflightChecks(selectedProject?.rootPath, { includeAllProviders: true }),
    staleTime: 60000,
    refetchInterval: false,
  });

  const supportedProviders = useMemo(
    () => preflightResult?.supportedMcpProviders ?? [],
    [preflightResult?.supportedMcpProviders],
  );

  type ProvidersList = ProvidersQueryData;
  const providersListKey = providersQueryKeys.list();

  const resetDialog = () => {
    setShowDialog(false);
    setEditingProvider(null);
    setFormData({ binPath: '', ...homeOwnedFormFields(null) });
    setFormError(null);
    setFormErrorField(null);
  };

  const createMutation = useCrudMutation<
    Awaited<ReturnType<typeof createProvider>>,
    Parameters<typeof createProvider>[1],
    void
  >({
    mutationFn: (data) => createProvider(fetchFn, data),
    optimistic: {
      queryKey: providersListKey,
      // temp-id prepend. total is server-owned and corrected on invalidate, so
      // the optimistic row does not bump it (matches the prior inline behavior).
      project: (previous, newProvider) => {
        const list = (previous as ProvidersList | undefined) ?? { items: [] as Provider[] };
        const optimisticRow = {
          id: 'temp-' + Date.now(),
          ...newProvider,
          vmOwned: false,
          env: newProvider.env ?? null,
          mcpConfigured: false,
          mcpEndpoint: null,
          mcpRegisteredAt: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        } as Provider;
        return optimisticAdd(list, optimisticRow, { trackTotal: false });
      },
    },
    toast: {
      error: (error) => ({
        title: 'Error',
        description: getErrorMessage(error, 'Failed to create provider'),
      }),
    },
    // No invalidateKeys: the create fan-out is a predicate over multiple domains
    // (invalidateProviderConfigQueries), which the kit's key-list can't express.
    onSuccessSideEffects: (data) => {
      invalidateProviderConfigQueries(queryClient);
      resetDialog();
      if (data.sync) {
        const desc =
          data.sync.insertedCount > 0
            ? `Propagated ${data.sync.insertedCount} config(s) across ${data.sync.affectedProjectIds.length} project(s)${data.sync.warnings.length > 0 ? ` with ${data.sync.warnings.length} warning(s)` : ''}`
            : 'No new configs needed';
        showSuccess({ title: `Provider ${data.provider.name} created`, description: desc });
      } else if (data.syncError) {
        showError({
          title: `Provider ${data.provider.name} created`,
          description: `Propagation failed: ${data.syncError}`,
        });
      } else {
        showSuccess({ title: 'Success', description: 'Provider created successfully' });
      }
    },
    onErrorSideEffects: (error) => {
      if (isProviderMutationError(error) && error.field) {
        setFormError(error.message);
        setFormErrorField(formErrorFieldFor(error.field));
      }
    },
  });

  const updateMutation = useCrudMutation<
    Provider,
    {
      id: string;
      data: ProviderUpdateData;
      // Set only when the save went through the own-install confirmation; it
      // names the home CLI whose cached overview must flip to own install.
      cliProvider?: ProviderCliName;
    },
    void
  >({
    mutationFn: ({ id, data }) => updateProvider(fetchFn, id, data),
    optimistic: {
      queryKey: providersListKey,
      // in-place merge — per-field spread + server-authored updatedAt.
      project: (previous, { id, data }) => {
        const list = (previous as ProvidersList | undefined) ?? { items: [] as Provider[] };
        return optimisticMergeById(list, id, (p) => ({
          ...p,
          ...data,
          updatedAt: new Date().toISOString(),
        }));
      },
    },
    invalidateKeys: [providersListKey, providersQueryKeys.preflightAll()],
    toast: {
      error: (error) => ({
        title: 'Error',
        description: getErrorMessage(error, 'Failed to update provider'),
      }),
    },
    onSuccessSideEffects: (_data, vars) => {
      if (vars.cliProvider) {
        markProviderCliOwnInstall(homeQueryClient, vars.cliProvider);
      }
      if (vars.data.vmOwned === false) {
        setEditingProvider((current) =>
          current?.id === vars.id ? { ...current, vmOwned: false } : current,
        );
      } else {
        resetDialog();
      }
      showSuccess({
        title: 'Success',
        description: 'Provider updated successfully',
      });
    },
    onErrorSideEffects: (error) => {
      if (isProviderMutationError(error) && error.field) {
        setFormError(error.message);
        setFormErrorField(formErrorFieldFor(error.field));
      }
    },
  });

  // The VM part of a split save. It has no toast and no dialog effects: the
  // split save reports both parts together.
  const vmBinPathMutation = useCrudMutation<Provider, NonNullable<SplitSaveVars['vm']>, void>({
    mutationFn: ({ id, binPath }) => updateProvider(fetchFn, id, { binPath }),
    optimistic: {
      queryKey: providersListKey,
      project: (previous, { id, binPath }) => {
        const list = (previous as ProvidersList | undefined) ?? { items: [] as Provider[] };
        return optimisticMergeById(list, id, (p) => ({
          ...p,
          binPath,
          updatedAt: new Date().toISOString(),
        }));
      },
    },
    invalidateKeys: [providersListKey, providersQueryKeys.preflightAll()],
  });

  // Each part keeps its own cache update when the other part fails, so a
  // second save may resend values that already landed.
  const splitUpdateMutation = useMutation<void, SplitSaveError, SplitSaveVars>({
    mutationFn: async ({ vm, home }) => {
      const failures: SplitSaveError['failures'] = [];
      if (vm) {
        await vmBinPathMutation
          .mutateAsync(vm)
          .catch((error: unknown) => failures.push({ target: 'vm', error }));
      }
      if (home) {
        try {
          await updateProvider(homeFetch, home.id, home.data);
          await homeQueryClient.invalidateQueries({ queryKey: providersQueryKeys.list() });
        } catch (error) {
          failures.push({ target: 'home', error });
        }
      }
      if (failures.length > 0) throw new SplitSaveError(failures);
    },
    onSuccess: () => {
      resetDialog();
      showSuccess({ title: 'Success', description: 'Provider updated successfully' });
    },
    onError: ({ failures }) => {
      let fieldShown = false;
      for (const { target, error: partError } of failures) {
        showError({
          title: 'Error',
          description: getErrorMessage(
            partError,
            target === 'vm'
              ? 'Failed to update the binary path on the VM'
              : "Failed to save this PC's provider settings",
          ),
        });
        if (!fieldShown && isProviderMutationError(partError) && partError.field) {
          setFormError(partError.message);
          setFormErrorField(
            formErrorFieldFor(partError.field, target === 'vm' ? 'binPath' : 'env'),
          );
          fieldShown = true;
        }
      }
    },
  });

  const deleteMutation = useCrudMutation<void, string, void>({
    mutationFn: (id: string) => deleteProvider(fetchFn, id),
    optimistic: {
      queryKey: providersListKey,
      // filter-out the matched id.
      project: (previous, id) => {
        const list = (previous as ProvidersList | undefined) ?? { items: [] as Provider[] };
        return optimisticRemoveById(list, id, { trackTotal: false });
      },
    },
    invalidateKeys: [providersListKey, providersQueryKeys.preflightAll()],
    toast: {
      error: (error) => ({
        title: 'Error',
        description: getErrorMessage(error, 'Failed to delete provider'),
      }),
    },
    onSuccessSideEffects: () => {
      setDeleteConfirm(null);
      showSuccess({
        title: 'Success',
        description: 'Provider deleted successfully',
      });
    },
    onErrorSideEffects: () => {
      setDeleteConfirm(null);
    },
  });

  const configureMutation = useMutation({
    mutationFn: (id: string) => ensureProviderMcp(fetchFn, id, selectedProject?.rootPath),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: providersListKey });
      // Refresh preflight so MCP badge updates immediately
      queryClient.invalidateQueries({ queryKey: ['preflight'] });
      queryClient.refetchQueries({ queryKey: ['preflight'] });

      const actionText =
        {
          added: 'MCP configured successfully',
          fixed_mismatch: 'MCP configuration fixed',
          already_configured: 'MCP already configured',
        }[result?.action as 'added' | 'fixed_mismatch' | 'already_configured'] ||
        'MCP configuration updated';

      showSuccess({
        title: actionText,
        description: `Endpoint: ${getMcpEndpointUrl()}`,
      });
    },
    onError: (error) => {
      showError({
        title: 'MCP configuration failed',
        description: getErrorMessage(error, 'Failed to configure MCP.'),
      });
    },
  });

  const rescanMutation = useMutation({
    mutationFn: () => rescanProviders(fetchFn),
    onSuccess: (result) => {
      invalidateProviderConfigQueries(queryClient);
      queryClient.invalidateQueries({ queryKey: ['preflight'] });
      const totalPropagated = result.syncResults.reduce((sum, s) => sum + s.insertedCount, 0);
      let desc = `${result.discovered.length} new, ${result.alreadyPresent.length} already registered, ${result.notFound.length} not found`;
      if (result.discovered.length > 0) {
        const names = result.discovered.map((d) => d.name).join(', ');
        desc +=
          `\nDiscovered: ${names}` +
          (totalPropagated > 0 ? ` (${totalPropagated} configs propagated)` : '');
      }
      showSuccess({ title: 'Rescan complete', description: desc });
    },
    onError: (error) => {
      showError({
        title: 'Rescan failed',
        description: getErrorMessage(error, 'Failed to rescan providers.'),
      });
    },
  });

  const dialogHomeState = homeRowStateFor(editingProvider?.name ?? providerType);
  // An edit keeps the source its fields were loaded from; a create follows
  // the chosen type.
  const homeFieldsMode = editingProvider ? editHomeState.kind : dialogHomeState.kind;
  const hideHomeFields = !editingProvider && homeFieldsMode === 'home';
  // `own` on a VM card saves the form on that VM; every other mode saves the scopes at home.
  const savesOnVm = !cardsAreHome && homeFieldsMode === 'own';
  const scopeProjectsData = savesOnVm ? vmProjectsQuery.data : homeProjectsQuery.data;
  const allProjectsForScope: Array<{ id: string; name: string }> = useMemo(
    () =>
      (scopeProjectsData?.items ?? []).map((p: { id: string; name: string }) => ({
        id: p.id,
        name: p.name,
      })),
    [scopeProjectsData],
  );
  const vmOwnedHomeProvider = cardsAreHome && editingProvider?.vmOwned ? editingProvider : null;

  const openManageFromHomeDialog = () => {
    if (vmOwnedHomeProvider) manageFromHomeDialog.open(vmOwnedHomeProvider);
  };

  const confirmManageFromHome = () => {
    if (cardsAreHome && manageFromHomeDialog.target) {
      updateMutation.mutate({ id: manageFromHomeDialog.target.id, data: { vmOwned: false } });
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const binPath = formData.binPath.trim() === '' ? null : formData.binPath.trim();
    const providerName = editingProvider?.name ?? providerType;
    setFormError(null);
    setFormErrorField(null);

    // Locked or hidden home-owned fields are not part of this save. Values
    // read on one machine are never saved to the other.
    const homeOwned = homeFieldsMode === 'pending' || hideHomeFields ? 'skip' : homeFieldsMode;

    const thresholdStr = homeOwned === 'skip' ? '' : formData.autoCompactThreshold.trim();
    // Validate autoCompactThreshold when non-empty
    if (thresholdStr !== '') {
      const parsed = Number(thresholdStr);
      if (isNaN(parsed) || !Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
        setFormError('Threshold must be an integer between 1 and 100.');
        setFormErrorField('autoCompactThreshold');
        return;
      }
    }

    const isClaude = providerName.toLowerCase() === 'claude';
    const claudeLaunchSettingsJson =
      formData.claudeLaunchSettingsJson.trim() === '' ? null : formData.claudeLaunchSettingsJson;
    if (isClaude && homeOwned !== 'skip') {
      const validation = validateClaudeLaunchSettingsJson(claudeLaunchSettingsJson);
      if (!validation.valid) {
        setFormError(validation.message);
        setFormErrorField('claudeLaunchSettingsJson');
        return;
      }
    }

    let env = formData.env;
    if (homeOwned !== 'skip') {
      const committedEnv = envEditorRef.current?.commitPending();
      if (committedEnv === null) return;
      env = committedEnv ?? formData.env;
    }

    if (editingProvider) {
      const autoCompactThreshold: number | null = thresholdStr === '' ? null : Number(thresholdStr);
      const homeOwnedData: HomeOwnedProviderFields = {
        autoCompactThreshold,
        ...(isClaude ? { claudeLaunchSettingsJson } : {}),
        env: Object.keys(env).length > 0 ? env : null,
        envScopes: formData.envScopes,
      };
      if (homeOwned !== 'own') {
        splitUpdateMutation.mutate({
          vm:
            binPath !== (editingProvider.binPath ?? null)
              ? { id: editingProvider.id, binPath }
              : null,
          home:
            editHomeState.kind === 'home'
              ? { id: editHomeState.row.id, data: homeOwnedData }
              : null,
        });
        return;
      }
      const updateData = { binPath, ...homeOwnedData };
      // A custom Binary Path on a DevChain-managed provider switches it back to
      // the own install; the switch is server-side, the confirmation is here.
      if (cardsAreHome && isManaged(providerName) && binPath !== editingProvider.binPath) {
        setPendingOwnInstallUpdate({
          id: editingProvider.id,
          data: updateData,
          cliProvider: providerName,
        });
        return;
      }
      updateMutation.mutate({ id: editingProvider.id, data: updateData });
    } else {
      const payload: {
        name: string;
        binPath: string | null;
        autoCompactThreshold?: number;
        claudeLaunchSettingsJson?: string | null;
        env?: Record<string, string> | null;
      } = { name: providerName, binPath };
      if (homeOwned === 'own') {
        payload.env = Object.keys(env).length > 0 ? env : null;
        if (thresholdStr !== '' && providerType === 'claude') {
          payload.autoCompactThreshold = Number(thresholdStr);
        }
        if (providerType === 'claude') {
          payload.claudeLaunchSettingsJson = claudeLaunchSettingsJson;
        }
      }
      createMutation.mutate(payload);
    }
  };

  const handleEdit = (provider: Provider) => {
    const state = homeRowStateFor(provider.name);
    setEditingProvider(provider);
    setEditHomeState(state);
    setFormData({
      binPath: provider.binPath || '',
      ...homeOwnedFormFields(homeOwnedSource(state, provider)),
    });
    // derive provider type from existing provider
    const t: ProviderType = (PROVIDER_TYPES as readonly string[]).includes(provider.name)
      ? (provider.name as ProviderType)
      : 'codex';
    setProviderType(t);
    setBinPathTouched(false);
    setFormError(null);
    setFormErrorField(null);
    setShowDialog(true);
  };

  const handleDelete = (provider: Provider) => {
    setDeleteConfirm(provider);
  };

  const confirmDelete = () => {
    if (deleteConfirm) {
      deleteMutation.mutate(deleteConfirm.id);
    }
  };

  const handleConfigure = (provider: Provider) => {
    if (!supportedProviders.includes(provider.name)) {
      toast({
        title: 'Unsupported provider',
        description: `${provider.name} does not support MCP registration.`,
      });
      return;
    }

    configureMutation.mutate(provider.id);
  };

  const handleOpenDialog = () => {
    setEditingProvider(null);
    const initialType = 'codex';
    setFormData({
      binPath: getDefaultBinPathForType(initialType),
      autoCompactThreshold: '',
      claudeLaunchSettingsJson: '',
      env: {},
      envScopes: {},
    });
    setProviderType(initialType);
    setBinPathTouched(false);
    setFormError(null);
    setFormErrorField(null);
    setShowDialog(true);
  };

  return (
    <div>
      <div className="mb-6">
        <h1 className="text-3xl font-bold mb-2">Providers</h1>
        <p className="text-muted-foreground">
          Manage AI provider configurations for agent profiles
        </p>
      </div>
      <Tabs value={tab} onValueChange={(value) => setTab(value as TabKey)}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <TabsList className="h-auto flex-wrap">
            <TabsTrigger value="providers">
              Providers
              {providersData && <CountBadge count={providersData.items.length} />}
            </TabsTrigger>
            <TabsTrigger value="cli-versions">CLI versions</TabsTrigger>
          </TabsList>
          {tab === 'providers' && (
            <div className="flex gap-2">
              <Button
                variant="outline"
                onClick={() => rescanMutation.mutate()}
                disabled={rescanMutation.isPending}
              >
                {rescanMutation.isPending ? (
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                ) : (
                  <Search className="h-4 w-4 mr-2" />
                )}
                Rescan
              </Button>
              <Button onClick={handleOpenDialog}>
                <Plus className="h-4 w-4 mr-2" />
                Add Provider
              </Button>
            </div>
          )}
        </div>

        <TabsContent value="providers" className="mt-4">
          {isLoading && <p className="text-muted-foreground">Loading providers...</p>}

          {providersData && (
            <div className="space-y-4">
              {providersData.items.length === 0 && (
                <div className="flex flex-col items-center justify-center py-12 text-center border rounded-lg">
                  <Server className="h-12 w-12 text-muted-foreground mb-4" />
                  <p className="text-lg font-medium mb-2">No Providers Yet</p>
                  <p className="text-muted-foreground mb-4">
                    Add your first AI provider (Claude, Codex, etc.) to get started
                  </p>
                  <Button onClick={handleOpenDialog}>
                    <Plus className="h-4 w-4 mr-2" />
                    Add Provider
                  </Button>
                </div>
              )}

              {providersData.items.map((provider: Provider) => {
                const isSupported = supportedProviders.includes(provider.name);
                const cardHomeState = homeRowStateFor(provider.name);
                // The VM list refetches before home's push lands; home's row
                // is what the VM will hold.
                const settings = cardHomeState.kind === 'home' ? cardHomeState.row : provider;
                const pf = preflightResult?.providers?.find((p) => p.id === provider.id);
                const mcpStatus = pf?.mcpStatus;

                let mcpBadge: React.ReactNode;
                if (isPreflightLoading && !preflightResult) {
                  mcpBadge = (
                    <Badge
                      variant="secondary"
                      className="text-xs border border-muted-foreground/30 text-muted-foreground"
                    >
                      <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                      Checking…
                    </Badge>
                  );
                } else if (isPreflightError) {
                  mcpBadge = (
                    <OpaqueBadge variant="outline" className={cn('text-xs', TONE_CLASSES.error)}>
                      MCP Check failed
                    </OpaqueBadge>
                  );
                } else if (mcpStatus === 'pass') {
                  mcpBadge = (
                    <OpaqueBadge variant="outline" className={cn('text-xs', TONE_CLASSES.ok)}>
                      MCP OK
                    </OpaqueBadge>
                  );
                } else if (mcpStatus === 'fail') {
                  mcpBadge = (
                    <OpaqueBadge variant="outline" className={cn('text-xs', TONE_CLASSES.error)}>
                      MCP FAIL
                    </OpaqueBadge>
                  );
                } else if (
                  mcpStatus === 'warn' &&
                  pf?.requiresProjectContext === true &&
                  !selectedProject
                ) {
                  mcpBadge = (
                    <TooltipProvider>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span className="inline-flex w-fit rounded-full bg-background">
                            <Badge variant="outline" className={cn('text-xs', TONE_CLASSES.warn)}>
                              MCP WARN
                            </Badge>
                          </span>
                        </TooltipTrigger>
                        <TooltipContent>Select a project to verify</TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  );
                } else if (mcpStatus === 'warn') {
                  const warnBadge = (
                    <span className="inline-flex w-fit rounded-full bg-background">
                      <Badge variant="outline" className={cn('text-xs', TONE_CLASSES.warn)}>
                        MCP WARN
                      </Badge>
                    </span>
                  );
                  mcpBadge = pf?.mcpMessage ? (
                    <TooltipProvider>
                      <Tooltip>
                        <TooltipTrigger asChild>{warnBadge}</TooltipTrigger>
                        <TooltipContent>{pf.mcpMessage}</TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  ) : (
                    warnBadge
                  );
                } else if (pf?.status === 'fail') {
                  // Defensive: allSettled rejection set status:'fail' but mcpStatus was not populated.
                  // Render FAIL badge so this anomaly is never silently dropped to neutral "—".
                  mcpBadge = (
                    <OpaqueBadge variant="outline" className={cn('text-xs', TONE_CLASSES.error)}>
                      MCP FAIL
                    </OpaqueBadge>
                  );
                } else {
                  mcpBadge = (
                    <Badge variant="outline" className="text-xs text-muted-foreground">
                      MCP —
                    </Badge>
                  );
                }

                return (
                  <div key={provider.id} className="border rounded-lg p-4 bg-card">
                    <div className="flex justify-between items-start gap-4">
                      <div className="flex-1 space-y-2">
                        <div className="flex items-center gap-2">
                          <Server className="h-5 w-5 text-muted-foreground" />
                          <h3 className="text-lg font-semibold">{provider.name}</h3>
                        </div>
                        <div className="flex items-center gap-2 text-sm text-muted-foreground">
                          <span className="text-sm">Binary Path:</span>
                          {cardsAreHome && isManaged(provider.name) ? (
                            <Badge
                              variant="secondary"
                              className="text-xs border border-primary/30 bg-primary/10 text-primary"
                            >
                              Auto-update
                            </Badge>
                          ) : (
                            <code className="text-sm bg-muted px-2 py-0.5 rounded">
                              {provider.binPath || 'Not configured'}
                            </code>
                          )}
                        </div>
                        {provider.name.toLowerCase() === 'claude' && (
                          <div className="text-sm text-muted-foreground">
                            Default threshold:{' '}
                            {settings.autoCompactThreshold != null
                              ? `${settings.autoCompactThreshold}%`
                              : 'disabled'}
                          </div>
                        )}
                        {settings.env && Object.keys(settings.env).length > 0 && (
                          <div className="text-sm">
                            <span className="text-muted-foreground">Env:</span>{' '}
                            <span className="font-mono">
                              {Object.keys(settings.env).join(', ')}
                            </span>
                          </div>
                        )}
                        <div className="flex flex-wrap items-center gap-2">
                          {mcpBadge}
                          {provider.mcpRegisteredAt && (
                            <span className="text-xs text-muted-foreground">
                              Registered {new Date(provider.mcpRegisteredAt).toLocaleString()}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          Created {new Date(provider.createdAt).toLocaleDateString()}
                        </p>
                      </div>
                      <div className="flex flex-col gap-2 sm:flex-row">
                        {isSupported &&
                          pf &&
                          (pf.mcpStatus === 'warn' || pf.mcpStatus === 'fail') &&
                          (pf.requiresProjectContext === true && !selectedProject ? (
                            <TooltipProvider>
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <span>
                                    <Button
                                      variant="outline"
                                      size="sm"
                                      disabled
                                      style={{ pointerEvents: 'none' }}
                                    >
                                      Configure MCP
                                    </Button>
                                  </span>
                                </TooltipTrigger>
                                <TooltipContent>Select a project first</TooltipContent>
                              </Tooltip>
                            </TooltipProvider>
                          ) : (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => handleConfigure(provider)}
                              disabled={configureMutation.isPending}
                            >
                              Configure MCP
                            </Button>
                          ))}
                        <Button variant="outline" size="sm" onClick={() => handleEdit(provider)}>
                          Edit
                        </Button>
                        <Button
                          variant="destructive"
                          size="sm"
                          onClick={() => handleDelete(provider)}
                        >
                          Delete
                        </Button>
                      </div>
                    </div>
                    <ProviderModelsSection provider={provider} />
                    <ProviderEffortsSection provider={provider} />
                  </div>
                );
              })}
            </div>
          )}
        </TabsContent>

        <TabsContent value="cli-versions" className="mt-4">
          <ProviderCliVersionsSection />
          <ProviderUsageSettingsCard />
        </TabsContent>
      </Tabs>

      {/* Create/Edit Provider Dialog */}
      <Dialog
        open={showDialog}
        onOpenChange={(open) => {
          setShowDialog(open);
          if (!open) resetDialog();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editingProvider ? 'Edit Provider' : 'Add Provider'}</DialogTitle>
            <DialogDescription>
              {editingProvider
                ? 'Update the provider configuration'
                : 'Configure a new AI provider for use in agent profiles'}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleSubmit} className="space-y-4">
            {vmOwnedHomeProvider && (
              <div className="space-y-2">
                <p className="text-sm text-muted-foreground">
                  Sync added this provider. Changes here apply to this PC, and VMs keep their own
                  settings for this provider.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  onClick={openManageFromHomeDialog}
                  disabled={updateMutation.isPending}
                >
                  Manage from this PC
                </Button>
              </div>
            )}
            <div>
              <Label htmlFor="provider-type">Provider Type</Label>
              <Select
                value={providerType}
                disabled={!!editingProvider}
                onValueChange={(value) => {
                  const prevDefault = getDefaultBinPathForType(providerType);
                  const nextType = value as ProviderType;
                  const nextDefault = getDefaultBinPathForType(nextType);
                  setProviderType(nextType);
                  setFormData((prev) => {
                    const updates: Partial<typeof prev> = {};
                    // Update binPath if user hasn't touched it or it equals previous default
                    if (!binPathTouched || prev.binPath.trim() === prevDefault) {
                      updates.binPath = nextDefault;
                    }
                    // Clear Claude-specific fields when switching away from Claude
                    if (nextType !== 'claude') {
                      updates.autoCompactThreshold = '';
                      updates.claudeLaunchSettingsJson = '';
                    } else if (providerType !== 'claude') {
                      updates.claudeLaunchSettingsJson = DEFAULT_CLAUDE_LAUNCH_SETTINGS_JSON;
                    }
                    return Object.keys(updates).length > 0 ? { ...prev, ...updates } : prev;
                  });
                }}
              >
                <SelectTrigger id="provider-type">
                  <SelectValue placeholder="Select provider type" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="codex">Codex</SelectItem>
                  <SelectItem value="claude">Claude</SelectItem>
                  <SelectItem value="opencode">OpenCode</SelectItem>
                  <SelectItem value="agy">Antigravity CLI</SelectItem>
                  <SelectItem value="copilot">Copilot CLI</SelectItem>
                  <SelectItem value="devin">Devin CLI</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground mt-1">
                Select the provider type (controls default binary name).
              </p>
            </div>
            {/* Name field removed — provider name derived from preset type */}

            <div>
              <Label htmlFor="provider-binpath">Binary Path</Label>
              <Input
                id="provider-binpath"
                type="text"
                value={formData.binPath}
                onChange={(e) => {
                  setFormData((prev) => ({
                    ...prev,
                    binPath: e.target.value,
                  }));
                  setBinPathTouched(true);
                  setFormError(null);
                  setFormErrorField(null);
                }}
                className={cn(
                  formErrorField === 'binPath' &&
                    'border-destructive focus-visible:ring-destructive',
                )}
                placeholder="/path/to/provider/binary"
              />
              <p className="text-xs text-muted-foreground mt-1">
                Absolute path to provider binary (optional, can be configured later)
              </p>
              {formError && formErrorField === 'binPath' && (
                <p className="mt-2 text-sm text-destructive">{formError}</p>
              )}
            </div>

            {hideHomeFields && <p className="text-xs text-muted-foreground">{HOME_OWNED_NOTE}</p>}

            {!hideHomeFields && (
              <fieldset
                disabled={homeFieldsMode === 'pending'}
                className="min-w-0 space-y-4"
                aria-label={
                  editingProvider && savesOnVm ? 'Provider settings' : 'Settings owned by this PC'
                }
              >
                {homeFieldsMode === 'pending' && (
                  <p role="status" className="text-xs text-muted-foreground">
                    {dialogHomeState.kind === 'pending' && dialogHomeState.failed
                      ? "Could not load this PC's settings for this provider. Only the binary path can be saved."
                      : "Loading this PC's settings for this provider…"}
                  </p>
                )}
                {(editingProvider?.name ?? providerType).toLowerCase() === 'claude' && (
                  <>
                    {homeFieldsMode === 'home' && (
                      <p className="text-xs text-muted-foreground">{HOME_OWNED_NOTE}</p>
                    )}
                    <div>
                      <Label htmlFor="provider-threshold">Default Threshold (%)</Label>
                      <Input
                        id="provider-threshold"
                        type="number"
                        min={1}
                        max={100}
                        value={formData.autoCompactThreshold}
                        onChange={(e) => {
                          setFormData({ ...formData, autoCompactThreshold: e.target.value });
                          if (formErrorField === 'autoCompactThreshold') {
                            setFormError(null);
                            setFormErrorField(null);
                          }
                        }}
                        className={cn(
                          formErrorField === 'autoCompactThreshold' &&
                            'border-destructive focus-visible:ring-destructive',
                        )}
                        placeholder="Default: 85"
                      />
                      <p className="text-xs text-muted-foreground mt-1">
                        Context usage percentage (1-100) that triggers auto-compact. Leave empty to
                        use default on create, or to disable on edit.
                      </p>
                      {formError && formErrorField === 'autoCompactThreshold' && (
                        <p className="mt-2 text-sm text-destructive">{formError}</p>
                      )}
                    </div>

                    <div className="space-y-2 rounded-md border p-3">
                      <div className="flex items-center justify-between gap-3">
                        <Label htmlFor="provider-claude-launch-settings">
                          Advanced: Claude Launch Settings JSON
                        </Label>
                        {editingProvider && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              setFormData((previous) => ({
                                ...previous,
                                claudeLaunchSettingsJson: DEFAULT_CLAUDE_LAUNCH_SETTINGS_JSON,
                              }));
                              setFormError(null);
                              setFormErrorField(null);
                            }}
                          >
                            Restore DevChain default
                          </Button>
                        )}
                      </div>
                      <Textarea
                        id="provider-claude-launch-settings"
                        rows={9}
                        spellCheck={false}
                        value={formData.claudeLaunchSettingsJson}
                        onChange={(event) => {
                          setFormData((previous) => ({
                            ...previous,
                            claudeLaunchSettingsJson: event.target.value,
                          }));
                          if (formErrorField === 'claudeLaunchSettingsJson') {
                            setFormError(null);
                            setFormErrorField(null);
                          }
                        }}
                        className={cn(
                          'font-mono text-xs',
                          formErrorField === 'claudeLaunchSettingsJson' &&
                            'border-destructive focus-visible:ring-destructive',
                        )}
                      />
                      {formError && formErrorField === 'claudeLaunchSettingsJson' && (
                        <p className="text-sm text-destructive">{formError}</p>
                      )}
                    </div>
                  </>
                )}

                <div>
                  <Label>Environment Variables</Label>
                  <p className="text-xs text-muted-foreground mt-1 mb-2">
                    {homeFieldsMode === 'home'
                      ? `${HOME_OWNED_NOTE} ${HOME_OWNED_SESSION_NOTE}`
                      : 'This env is shared across all projects using this provider.'}
                  </p>
                  <EnvEditor
                    ref={envEditorRef}
                    env={formData.env}
                    onChange={(env) =>
                      setFormData((prev) => {
                        const prevKeys = new Set(Object.keys(prev.env));
                        const nextKeys = new Set(Object.keys(env));
                        const removed = [...prevKeys].filter((k) => !nextKeys.has(k));
                        if (removed.length === 0) return { ...prev, env };
                        const envScopes = { ...prev.envScopes };
                        removed.forEach((k) => delete envScopes[k]);
                        return { ...prev, env, envScopes };
                      })
                    }
                    renderRowExtra={(key, _value) => (
                      <ProviderEnvScopePopover
                        envKey={key}
                        selectedProjectIds={formData.envScopes[key] ?? []}
                        allProjects={allProjectsForScope}
                        onChange={(ids) =>
                          setFormData((prev) => {
                            const envScopes = { ...prev.envScopes };
                            if (ids.length === 0) {
                              delete envScopes[key];
                            } else {
                              envScopes[key] = ids;
                            }
                            return { ...prev, envScopes };
                          })
                        }
                      />
                    )}
                  />
                  {formError && formErrorField === 'env' && (
                    <p className="mt-2 text-sm text-destructive">{formError}</p>
                  )}
                </div>
              </fieldset>
            )}

            {/* MCP endpoint is auto-configured: ${window.location.origin}/mcp */}

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setShowDialog(false);
                  setEditingProvider(null);
                  const initialType = 'codex';
                  setFormData({
                    binPath: getDefaultBinPathForType(initialType),
                    autoCompactThreshold: '',
                    claudeLaunchSettingsJson: '',
                    env: {},
                    envScopes: {},
                  });
                  setProviderType(initialType);
                  setBinPathTouched(false);
                  setFormError(null);
                  setFormErrorField(null);
                }}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={
                  createMutation.isPending ||
                  updateMutation.isPending ||
                  splitUpdateMutation.isPending
                }
              >
                {editingProvider ? 'Update' : 'Create'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={manageFromHomeDialog.isOpen}
        onOpenChange={manageFromHomeDialog.onOpenChange}
        onConfirm={confirmManageFromHome}
        title="Manage from this PC"
        description="This PC’s saved settings for this provider will replace its settings on every connected VM at the next successful health check."
        confirmText="Manage from this PC"
      />

      {/* Own-install switch confirmation: saving a custom path on a managed provider */}
      <Dialog
        open={!!pendingOwnInstallUpdate}
        onOpenChange={(open) => !open && setPendingOwnInstallUpdate(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Switch to your own install?</DialogTitle>
            <DialogDescription>
              Saving a custom Binary Path turns off <strong>Auto-update</strong> for{' '}
              <strong>{editingProvider?.name}</strong>. New sessions will launch with your path;
              DevChain&apos;s copy stays on disk.
            </DialogDescription>
          </DialogHeader>
          <div className="bg-status-warn/10 border border-status-warn/40 rounded-lg p-3 flex items-start gap-2">
            <AlertCircle className="h-5 w-5 text-status-warn mt-0.5 flex-shrink-0" />
            <p className="text-sm text-status-warn">
              You can turn Auto-update back on in the CLI versions section.
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPendingOwnInstallUpdate(null)}>
              Cancel
            </Button>
            <Button
              onClick={() => {
                if (pendingOwnInstallUpdate) {
                  updateMutation.mutate(pendingOwnInstallUpdate);
                  setPendingOwnInstallUpdate(null);
                }
              }}
              disabled={updateMutation.isPending}
            >
              Save and switch
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation Dialog */}
      <Dialog open={!!deleteConfirm} onOpenChange={(open) => !open && setDeleteConfirm(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete Provider</DialogTitle>
            <DialogDescription>
              Are you sure you want to delete <strong>{deleteConfirm?.name}</strong>? Any agent
              profiles using this provider will be affected.
            </DialogDescription>
          </DialogHeader>
          <div className="bg-status-warn/10 border border-status-warn/40 rounded-lg p-3 flex items-start gap-2">
            <AlertCircle className="h-5 w-5 text-status-warn mt-0.5 flex-shrink-0" />
            <p className="text-sm text-status-warn">
              This action cannot be undone. Make sure no profiles are currently using this provider.
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteConfirm(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={confirmDelete}
              disabled={deleteMutation.isPending}
            >
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
