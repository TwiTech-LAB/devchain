import type { ProfilesController } from '@/modules/profiles/controllers/profiles.controller';
import { useRef, useState, useMemo, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { promptQueries, type PromptSummary } from '@/ui/lib/prompts';
import { projectPresetQueryKeys } from '@/ui/lib/project-presets';
import { profileQueries, type ProfileListItem, profileQueryKeys } from '@/ui/lib/profiles';
import {
  providerConfigQueries,
  type ProfileProviderConfig,
  providerConfigQueryKeys,
  providerConfigQueryPredicates,
} from '@/ui/lib/provider-configs';
import { MODEL_LIST_FAILED_MESSAGE, providerModelQueries } from '@/ui/lib/provider-models';
import { providerEffortQueries } from '@/ui/lib/provider-efforts';
import { Button } from '@/ui/components/ui/button';
import { Input } from '@/ui/components/ui/input';
import { Label } from '@/ui/components/ui/label';
import { Badge, OpaqueBadge } from '@/ui/components/ui/badge';
import { TONE_CLASSES } from '@/ui/lib/status-tone';
import { Textarea } from '@/ui/components/ui/textarea';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/ui/components/ui/dialog';
import { getErrorMessage, useToastHelpers } from '@/ui/lib/toast-helpers';
import { useConfirmDialog, useFormDialog } from '@/ui/hooks/useFormDialog';
import {
  optimisticAdd,
  optimisticMergeById,
  optimisticRemoveById,
  useCrudMutation,
  type ListContainer,
} from '@/ui/hooks/useCrudMutations';
import {
  Plus,
  GripVertical,
  X,
  ArrowUp,
  ArrowDown,
  Settings2,
  Trash2,
  ChevronDown,
  ChevronUp,
  AlertCircle,
} from 'lucide-react';
import { cn } from '@/ui/lib/utils';
import { providersQueryKeys, fetchProviders, type Provider } from '@/ui/lib/providers-query-keys';
import { EnvEditor, type EnvEditorHandle } from '@/ui/components/EnvEditor';
import { ConfirmDialog } from '@/ui/components/shared/ConfirmDialog';
import { MarkdownReferenceInput } from '@/ui/components/shared';
import { useSelectedProject } from '@/ui/hooks/useProjectSelection';
import type { FetchFn } from '@/ui/lib/api-transport';
import { useAmbientBackend, useFetchFactory } from '@/ui/hooks/useFetchFactory';

// Note: providerId and options removed in Phase 4
// Provider configuration now managed via ProviderConfigsSection
async function createProfile(
  fetchFn: FetchFn,
  data: {
    projectId: string;
    name: string;
    familySlug?: string | null;
    promptIds?: string[];
    instructions?: string | null;
  },
) {
  const res = await fetchFn('/api/profiles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) throw new Error('Failed to create profile');
  return res.json() as Promise<Awaited<ReturnType<ProfilesController['createProfile']>>>;
}

async function updateProfile(
  fetchFn: FetchFn,
  id: string,
  data: {
    name?: string;
    familySlug?: string | null;
    promptIds?: string[];
    instructions?: string | null;
  },
) {
  const res = await fetchFn(`/api/profiles/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) throw new Error('Failed to update profile');
  return res.json() as Promise<Awaited<ReturnType<ProfilesController['updateProfile']>>>;
}

async function replaceProfilePrompts(fetchFn: FetchFn, id: string, promptIds: string[]) {
  const res = await fetchFn(`/api/profiles/${id}/prompts`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ promptIds }),
  });
  if (!res.ok) throw new Error('Failed to update profile prompts');
  return res.json() as Promise<Awaited<ReturnType<ProfilesController['replaceProfilePrompts']>>>;
}

async function deleteProfile(fetchFn: FetchFn, id: string) {
  const res = await fetchFn(`/api/profiles/${id}`, { method: 'DELETE' });
  if (!res.ok) throw new Error('Failed to delete profile');
}

// Provider Config API functions
async function createProviderConfig(
  fetchFn: FetchFn,
  profileId: string,
  data: {
    providerId: string;
    name?: string;
    description?: string | null;
    options?: string | null;
    env?: Record<string, string> | null;
    model?: string | null;
    effort?: string | null;
  },
): Promise<ProfileProviderConfig> {
  const res = await fetchFn(`/api/profiles/${profileId}/provider-configs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({}));
    throw new Error(error.message || 'Failed to create provider config');
  }
  return res.json() as Promise<ProfileProviderConfig>;
}

async function updateProviderConfig(
  fetchFn: FetchFn,
  id: string,
  data: {
    name?: string;
    description?: string | null;
    options?: string | null;
    env?: Record<string, string> | null;
    model?: string | null;
    effort?: string | null;
  },
): Promise<ProfileProviderConfig> {
  const res = await fetchFn(`/api/provider-configs/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({}));
    throw new Error(error.message || 'Failed to update provider config');
  }
  return res.json() as Promise<ProfileProviderConfig>;
}

async function deleteProviderConfig(fetchFn: FetchFn, id: string): Promise<void> {
  const res = await fetchFn(`/api/provider-configs/${id}`, { method: 'DELETE' });
  if (!res.ok) {
    const error = await res.json().catch(() => ({}));
    throw new Error(error.message || 'Failed to delete provider config');
  }
}

// Detect whether raw options text carries a conflicting flag for a structured
// selection. Intentionally simple string/flag matching (full options parsing is
// a registered backlog item).
const MODEL_FLAG_RES = /(^|\s)--model(=|\s)|(^|\s)-m(\s)/;
const EFFORT_FLAG_RES =
  /(^|\s)--effort(=|\s)|(^|\s)--reasoning-effort(=|\s)|-c\s+model_reasoning_effort=/;

function hasModelFlagConflict(options: string, model: string | null): boolean {
  return model != null && MODEL_FLAG_RES.test(options);
}

function hasEffortFlagConflict(options: string, effort: string | null): boolean {
  return effort != null && EFFORT_FLAG_RES.test(options);
}

// Structured Model + Effort selectors with a non-blocking conflict warning.
// Used by both the create and edit config paths.
export function ProviderConfigDefaultsFields({
  providerId,
  model,
  effort,
  options,
  onModelChange,
  onEffortChange,
}: {
  providerId: string;
  model: string | null;
  effort: string | null;
  options: string;
  onModelChange: (value: string | null) => void;
  onEffortChange: (value: string | null) => void;
}) {
  const fetchFn = useFetchFactory();
  const backend = useAmbientBackend();
  const { data: models, isError: modelsFailed } = useQuery({
    ...providerModelQueries.list(fetchFn, providerId, backend),
    enabled: !!providerId,
  });

  const { data: effortsCatalog } = useQuery({
    ...providerEffortQueries.catalog(fetchFn, providerId, backend),
    enabled: !!providerId,
  });

  const supportsEffort = effortsCatalog?.supportsEffort ?? false;
  const efforts = effortsCatalog?.efforts ?? [];
  const modelOptions = models ?? [];

  const modelConflict = hasModelFlagConflict(options, model);
  const effortConflict = hasEffortFlagConflict(options, effort);
  const showWarning = modelConflict || effortConflict;

  const selectClass =
    'flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm';

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <Label className="text-xs">Model</Label>
          <select
            value={model ?? ''}
            onChange={(e) => onModelChange(e.target.value || null)}
            className={selectClass}
            aria-label="Structured model default"
          >
            <option value="">None (use raw options)</option>
            {/* With no list, the stored model needs its own option, or the select shows None. */}
            {modelsFailed && model && !modelOptions.some((m) => m.name === model) && (
              <option value={model}>{model}</option>
            )}
            {modelOptions.map((m) => (
              <option key={m.name} value={m.name}>
                {m.name}
              </option>
            ))}
          </select>
          {modelsFailed && (
            <p className="text-xs text-destructive mt-1" role="status">
              {MODEL_LIST_FAILED_MESSAGE}
            </p>
          )}
        </div>
        {supportsEffort && (
          <div>
            <Label className="text-xs">Effort</Label>
            <select
              value={effort ?? ''}
              onChange={(e) => onEffortChange(e.target.value || null)}
              className={selectClass}
              disabled={efforts.length === 0}
              aria-label="Structured effort default"
            >
              <option value="">None (use raw options)</option>
              {efforts.map((e) => (
                <option key={e.name} value={e.name}>
                  {e.name}
                </option>
              ))}
            </select>
            {efforts.length === 0 && (
              <p className="text-xs text-muted-foreground mt-1">No effort levels configured</p>
            )}
          </div>
        )}
      </div>
      {showWarning && (
        <div className="flex items-start gap-2 text-xs text-status-warn">
          <AlertCircle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
          <span>
            The flag in options will be overridden by the structured selection
            {modelConflict && effortConflict ? 's' : ''}.
          </span>
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        Precedence: agent override → these structured defaults → raw options flags.
      </p>
    </div>
  );
}

// Drag and Drop Prompt List Component
function PromptOrderList({
  prompts,
  orderedPromptIds,
  onReorder,
}: {
  prompts: PromptSummary[];
  orderedPromptIds: string[];
  onReorder: (ids: string[]) => void;
}) {
  const [draggedIndex, setDraggedIndex] = useState<number | null>(null);
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);

  const orderedPrompts = orderedPromptIds
    .map((id) => prompts.find((p) => p.id === id))
    .filter((p): p is PromptSummary => p !== undefined);

  const handleDragStart = (index: number) => {
    setDraggedIndex(index);
  };

  const handleDragOver = (e: React.DragEvent, index: number) => {
    e.preventDefault();
    if (draggedIndex === null || draggedIndex === index) return;

    const newOrder = [...orderedPromptIds];
    const [removed] = newOrder.splice(draggedIndex, 1);
    newOrder.splice(index, 0, removed);

    setDraggedIndex(index);
    onReorder(newOrder);
  };

  const handleDragEnd = () => {
    setDraggedIndex(null);
  };

  const moveUp = (index: number) => {
    if (index === 0) return;
    const newOrder = [...orderedPromptIds];
    [newOrder[index - 1], newOrder[index]] = [newOrder[index], newOrder[index - 1]];
    onReorder(newOrder);
    setFocusedIndex(index - 1);
  };

  const moveDown = (index: number) => {
    if (index === orderedPromptIds.length - 1) return;
    const newOrder = [...orderedPromptIds];
    [newOrder[index], newOrder[index + 1]] = [newOrder[index + 1], newOrder[index]];
    onReorder(newOrder);
    setFocusedIndex(index + 1);
  };

  const handleRemove = (index: number) => {
    const newOrder = [...orderedPromptIds];
    newOrder.splice(index, 1);
    onReorder(newOrder);
  };

  if (orderedPrompts.length === 0) {
    return (
      <div className="text-center text-muted-foreground py-4 border rounded-md">
        No prompts assigned. Select prompts below to add them.
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {orderedPrompts.map((prompt, index) => (
        <div
          key={prompt.id}
          draggable
          onDragStart={() => handleDragStart(index)}
          onDragOver={(e) => handleDragOver(e, index)}
          onDragEnd={handleDragEnd}
          className={cn(
            'flex items-center gap-2 p-3 border rounded-md bg-card cursor-move transition-colors',
            draggedIndex === index && 'opacity-50',
            focusedIndex === index && 'ring-2 ring-ring',
          )}
        >
          <GripVertical className="h-4 w-4 text-muted-foreground" />
          <div className="flex-1">
            <div className="font-medium text-sm">{prompt.title}</div>
            <div className="text-xs text-muted-foreground">Order: {index + 1}</div>
          </div>
          <div className="flex gap-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => moveUp(index)}
              disabled={index === 0}
              aria-label="Move up"
            >
              <ArrowUp className="h-4 w-4" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => moveDown(index)}
              disabled={index === orderedPrompts.length - 1}
              aria-label="Move down"
            >
              <ArrowDown className="h-4 w-4" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => handleRemove(index)}
              aria-label="Remove"
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
}

function ProviderConfigEditor({
  profileId,
  config,
  configs,
  providers,
  trigger,
  onClose,
  onSaved,
}: {
  profileId: string;
  config: ProfileProviderConfig | null;
  configs: ProfileProviderConfig[];
  providers: Provider[];
  trigger: HTMLButtonElement;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const fetchFn = useFetchFactory();
  const queryClient = useQueryClient();
  const { showSuccess } = useToastHelpers();
  const envEditor = useRef<EnvEditorHandle>(null);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState({
    providerId: config?.providerId ?? '',
    name: config?.name ?? '',
    description: config?.description ?? '',
    options: config?.options ?? '',
    model: config?.model ?? null,
    effort: config?.effort ?? null,
    env: config?.env ?? {},
  });
  const save = useMutation({
    mutationFn: (env: Record<string, string>) => {
      const fields = {
        name: draft.name.trim(),
        description: draft.description.trim() || null,
        options: draft.options.trim() || null,
        model: draft.model,
        effort: draft.effort,
        env: Object.keys(env).length > 0 ? env : null,
      };
      return config
        ? updateProviderConfig(fetchFn, config.id, fields)
        : createProviderConfig(fetchFn, profileId, { ...fields, providerId: draft.providerId });
    },
    onSuccess: (saved) => {
      void queryClient.invalidateQueries({ queryKey: providerConfigQueryKeys.profile(profileId) });
      if (config && config.name.trim() !== saved.name.trim()) {
        void queryClient.invalidateQueries({ queryKey: projectPresetQueryKeys.all });
        void queryClient.invalidateQueries({
          predicate: providerConfigQueryPredicates.aggregatesForProfile(profileId),
        });
      }
      showSuccess({
        title: 'Success',
        description: config ? 'Provider configuration updated' : 'Provider configuration created',
      });
      onSaved?.();
      onClose();
    },
    onError: (cause) => setError(getErrorMessage(cause, 'Failed to save configuration')),
  });

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // React submit events from this portal also reach the profile form.
    event.stopPropagation();
    if (save.isPending || !draft.providerId || !draft.name.trim()) return;
    if (configs.some((other) => other.id !== config?.id && other.name === draft.name.trim())) {
      setError('A configuration with this name already exists');
      return;
    }
    setError('');
    const env = envEditor.current?.commitPending();
    if (env != null) save.mutate(env);
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !save.isPending) onClose();
      }}
    >
      <DialogContent
        className="flex max-w-xl flex-col overflow-hidden"
        showCloseButton={!save.isPending}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
            event.stopPropagation();
            if (!save.isPending) onClose();
          }
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          trigger.focus({ preventScroll: true });
        }}
      >
        <DialogHeader className="shrink-0">
          <DialogTitle>
            {config ? `Edit configuration · ${config.name}` : 'Add provider configuration'}
          </DialogTitle>
          <DialogDescription>
            Configuration changes save separately from other profile edits.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col gap-4">
          <div className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1 pb-1">
            <fieldset disabled={save.isPending} className="min-w-0 space-y-4">
              {config ? (
                <Badge variant="outline">
                  {providers.find((p) => p.id === config.providerId)?.name ?? 'Unknown provider'}
                </Badge>
              ) : (
                <div>
                  <Label htmlFor="config-provider">Provider</Label>
                  <select
                    id="config-provider"
                    required
                    value={draft.providerId}
                    onChange={(event) => {
                      const providerId = event.target.value;
                      setDraft({
                        ...draft,
                        providerId,
                        name: providers.find((p) => p.id === providerId)?.name ?? '',
                        model: null,
                        effort: null,
                      });
                    }}
                    className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
                  >
                    <option value="">Select provider</option>
                    {providers.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <div>
                <Label htmlFor="config-name">Name</Label>
                <Input
                  id="config-name"
                  required
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                />
              </div>
              <div>
                <Label htmlFor="config-description">Description</Label>
                <Textarea
                  id="config-description"
                  value={draft.description}
                  onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                  rows={2}
                />
              </div>
              <div>
                <Label htmlFor="config-options">Options</Label>
                <Textarea
                  id="config-options"
                  value={draft.options}
                  onChange={(e) => setDraft({ ...draft, options: e.target.value })}
                  rows={2}
                  placeholder="--model claude-3 --max-tokens 4000"
                />
              </div>
              <ProviderConfigDefaultsFields
                providerId={draft.providerId}
                model={draft.model}
                effort={draft.effort}
                options={draft.options}
                onModelChange={(model) => setDraft({ ...draft, model })}
                onEffortChange={(effort) => setDraft({ ...draft, effort })}
              />
              <div>
                <Label>Environment Variables</Label>
                <EnvEditor
                  ref={envEditor}
                  env={draft.env}
                  onChange={(env) => setDraft({ ...draft, env })}
                />
              </div>
            </fieldset>
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter className="shrink-0">
            <Button type="button" variant="outline" disabled={save.isPending} onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={save.isPending || !draft.providerId || !draft.name.trim()}
            >
              Save configuration
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// Provider Configs Section for a Profile
function ProviderConfigsSection({
  profileId,
  providers,
  providersById,
  onConfigChange,
}: {
  profileId: string;
  providers: Provider[];
  providersById: Map<string, Provider>;
  onConfigChange?: () => void;
}) {
  const fetchFn = useFetchFactory();
  const queryClient = useQueryClient();
  const { showSuccess, showError } = useToastHelpers();
  const [expanded, setExpanded] = useState(true);
  const [editor, setEditor] = useState<{
    config: ProfileProviderConfig | null;
    trigger: HTMLButtonElement;
  } | null>(null);
  const [localConfigIds, setLocalConfigIds] = useState<string[]>([]);
  const [draggedIndex, setDraggedIndex] = useState<number | null>(null);
  const [pendingDeleteConfig, setPendingDeleteConfig] = useState<ProfileProviderConfig | null>(
    null,
  );
  const { data: configs, isLoading } = useQuery({
    ...providerConfigQueries.profile(fetchFn, profileId),
    enabled: !!profileId,
  });

  // Sync local order with fetched data
  useEffect(() => {
    if (configs) {
      setLocalConfigIds(configs.map((c) => c.id));
    }
  }, [configs]);

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteProviderConfig(fetchFn, id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: providerConfigQueryKeys.profile(profileId) });
      showSuccess({ title: 'Success', description: 'Provider configuration deleted' });
      onConfigChange?.();
    },
    onError: (error) => {
      showError({
        title: 'Error',
        description: getErrorMessage(error, 'Failed to delete configuration'),
      });
    },
  });

  const reorderMutation = useMutation({
    mutationFn: async (configIds: string[]) => {
      const res = await fetchFn(`/api/profiles/${profileId}/provider-configs/order`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configIds }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message || 'Failed to reorder configurations');
      }
      return res.json() as Promise<
        Awaited<ReturnType<ProfilesController['reorderProviderConfigs']>>
      >;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: providerConfigQueryKeys.profile(profileId) });
      showSuccess({ title: 'Success', description: 'Provider configurations reordered' });
      onConfigChange?.();
    },
    onError: (error) => {
      showError({
        title: 'Error',
        description: getErrorMessage(error, 'Failed to reorder configurations'),
      });
      // Revert local order on error
      if (configs) {
        setLocalConfigIds(configs.map((c) => c.id));
      }
    },
  });

  const handleDelete = (config: ProfileProviderConfig) => {
    setPendingDeleteConfig(config);
  };

  const handleConfirmDelete = () => {
    if (pendingDeleteConfig) {
      deleteMutation.mutate(pendingDeleteConfig.id);
    }
  };

  const handleDragStart = (index: number) => {
    setDraggedIndex(index);
  };

  const handleDragOver = (e: React.DragEvent, index: number) => {
    e.preventDefault();
    if (draggedIndex === null || draggedIndex === index) return;

    const newOrder = [...localConfigIds];
    const [removed] = newOrder.splice(draggedIndex, 1);
    newOrder.splice(index, 0, removed);

    setLocalConfigIds(newOrder);
    setDraggedIndex(index);
  };

  const handleDragEnd = () => {
    setDraggedIndex(null);
    // Persist to server
    reorderMutation.mutate(localConfigIds);
  };

  const moveUp = (index: number) => {
    if (index === 0) return;
    const newOrder = [...localConfigIds];
    [newOrder[index - 1], newOrder[index]] = [newOrder[index], newOrder[index - 1]];
    setLocalConfigIds(newOrder);
    reorderMutation.mutate(newOrder);
  };

  const moveDown = (index: number) => {
    if (index === localConfigIds.length - 1) return;
    const newOrder = [...localConfigIds];
    [newOrder[index], newOrder[index + 1]] = [newOrder[index + 1], newOrder[index]];
    setLocalConfigIds(newOrder);
    reorderMutation.mutate(newOrder);
  };

  // Get ordered configs
  const orderedConfigs = localConfigIds
    .map((id) => configs?.find((c) => c.id === id))
    .filter((c): c is ProfileProviderConfig => c !== undefined);

  return (
    <div className="border rounded-lg">
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center justify-between p-3 hover:bg-muted/50 transition-colors"
      >
        <div className="flex items-center gap-2">
          <Settings2 className="h-4 w-4" />
          <span className="font-medium">Provider Configurations</span>
          <Badge variant="secondary">{configs?.length || 0}</Badge>
        </div>
        {expanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
      </button>

      {expanded && (
        <div className="p-3 pt-0 space-y-3">
          {isLoading && <p className="text-sm text-muted-foreground">Loading...</p>}

          {orderedConfigs.length === 0 && (
            <p className="text-sm text-muted-foreground py-2">
              No provider configurations. Add one to enable agent launching.
            </p>
          )}

          {/* Existing Configs */}
          {orderedConfigs.map((config, index) => (
            <div
              key={config.id}
              draggable={!reorderMutation.isPending}
              onDragStart={() => !reorderMutation.isPending && handleDragStart(index)}
              onDragOver={(e) => !reorderMutation.isPending && handleDragOver(e, index)}
              onDragEnd={handleDragEnd}
              className={cn(
                'group border rounded-md p-3 space-y-3 transition-colors',
                draggedIndex === index && 'opacity-50',
                reorderMutation.isPending && 'cursor-not-allowed opacity-70',
              )}
            >
              <div className="flex items-center gap-2">
                <GripVertical className="h-4 w-4 text-muted-foreground cursor-move" />
                <div className="flex-1 flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="font-medium">{config.name}</span>
                    <Badge variant="outline" className="text-xs">
                      {providersById.get(config.providerId)?.name || 'Unknown'}
                    </Badge>
                  </div>
                  <div className="flex gap-1 relative">
                    <span className="absolute right-full mr-1 inline-flex items-center opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity duration-200">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => moveUp(index)}
                        disabled={index === 0 || reorderMutation.isPending}
                        aria-label="Move up"
                      >
                        <ArrowUp className="h-4 w-4" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => moveDown(index)}
                        disabled={index === orderedConfigs.length - 1 || reorderMutation.isPending}
                        aria-label="Move down"
                      >
                        <ArrowDown className="h-4 w-4" />
                      </Button>
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`Edit configuration ${config.name}`}
                      onClick={(event) => setEditor({ config, trigger: event.currentTarget })}
                    >
                      Edit
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => handleDelete(config)}
                      disabled={deleteMutation.isPending}
                      aria-label={`Delete configuration ${config.name}`}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              </div>
              {config.description && (
                <div className="text-sm text-muted-foreground">{config.description}</div>
              )}
              {config.options && (
                <div className="text-sm">
                  <span className="text-muted-foreground">Options:</span>{' '}
                  <span className="font-mono">{config.options}</span>
                </div>
              )}
              {config.env && Object.keys(config.env).length > 0 && (
                <div className="text-sm">
                  <span className="text-muted-foreground">Env:</span>{' '}
                  <span className="font-mono">{Object.keys(config.env).join(', ')}</span>
                </div>
              )}
            </div>
          ))}

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={(event) => setEditor({ config: null, trigger: event.currentTarget })}
            className="w-full"
          >
            <Plus className="h-4 w-4 mr-2" />
            Add Provider Configuration
          </Button>
        </div>
      )}
      {editor && (
        <ProviderConfigEditor
          profileId={profileId}
          config={editor.config}
          configs={configs ?? []}
          providers={providers}
          trigger={editor.trigger}
          onClose={() => setEditor(null)}
          onSaved={onConfigChange}
        />
      )}
      <ConfirmDialog
        open={pendingDeleteConfig !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDeleteConfig(null);
        }}
        title="Delete configuration?"
        description="Are you sure you want to delete this configuration?"
        confirmText="Delete"
        cancelText="Cancel"
        variant="destructive"
        loading={deleteMutation.isPending}
        onConfirm={handleConfirmDelete}
      />
    </div>
  );
}

export function ProfilesPage() {
  const fetchFn = useFetchFactory();
  const queryClient = useQueryClient();
  const { showError, showSuccess } = useToastHelpers();
  const { selectedProjectId } = useSelectedProject();
  const formDialog = useFormDialog<ProfileListItem>();
  const deleteDialog = useConfirmDialog<ProfileListItem>();
  const editingProfile = formDialog.isEdit ? formDialog.entity : null;
  const pendingDeleteProfile = deleteDialog.target;
  // Note: providerId and options removed in Phase 4
  // Provider configuration now managed via ProviderConfigsSection
  const [formData, setFormData] = useState({
    name: '',
    familySlug: '',
    instructions: '',
    orderedPromptIds: [] as string[],
  });

  const { data: profilesData, isLoading: profilesLoading } = useQuery({
    ...profileQueries.list(fetchFn, selectedProjectId),
    enabled: !!selectedProjectId,
  });

  const { data: promptsData } = useQuery({
    ...promptQueries.list(fetchFn, selectedProjectId),
    enabled: !!selectedProjectId,
  });

  const { data: providersData } = useQuery({
    queryKey: providersQueryKeys.list(),
    queryFn: () => fetchProviders(fetchFn),
  });

  const providersById = useMemo(() => {
    const map = new Map<string, Provider>();
    if (providersData?.items) {
      providersData.items.forEach((provider: Provider) => {
        map.set(provider.id, provider);
      });
    }
    return map;
  }, [providersData]);

  const profilesKey = profileQueryKeys.project(selectedProjectId);
  type ProfilesList = ListContainer<ProfileListItem>;

  const createMutation = useCrudMutation<
    Awaited<ReturnType<typeof createProfile>>,
    Parameters<typeof createProfile>[1],
    void
  >({
    mutationFn: (data) => createProfile(fetchFn, data),
    optimistic: {
      queryKey: profilesKey,
      // temp-id add — Profiles prepends the new row.
      project: (previous, newProfile) => {
        const list = previous as ProfilesList | undefined;
        if (!list) return previous;
        const optimistic: ProfileListItem = {
          id: `temp-${Date.now()}`,
          name: newProfile.name,
          familySlug: newProfile.familySlug ?? null,
          instructions: newProfile.instructions ?? null,
          prompts: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        return optimisticAdd(list, optimistic);
      },
    },
    toast: {
      error: (error) => ({
        title: 'Error',
        description: getErrorMessage(error, 'Failed to create profile'),
      }),
    },
    // Invalidate + success toast run AFTER the prompt-ordering chain: refetching
    // earlier would serve a list without the just-persisted prompt order. A
    // prompt-order failure is a soft warning — the dialog still closes and the
    // create itself is not rolled back.
    onSuccessSideEffects: async (created) => {
      try {
        if (formData.orderedPromptIds.length > 0 && created?.id) {
          await replaceProfilePrompts(fetchFn, created.id, formData.orderedPromptIds);
        }
      } catch (e) {
        showError({
          title: 'Warning',
          description: getErrorMessage(e, 'Failed to persist prompt ordering'),
        });
      } finally {
        queryClient.invalidateQueries({ queryKey: profileQueryKeys.project(selectedProjectId) });
        formDialog.close();
        resetForm();
        showSuccess({
          title: 'Success',
          description: 'Profile created successfully',
        });
      }
    },
  });

  type UpdateProfileVars = {
    id: string;
    data: {
      name?: string;
      providerId?: string;
      familySlug?: string | null;
      options?: string | null;
      promptIds?: string[];
      instructions?: string | null;
    };
  };

  const updateMutation = useCrudMutation<unknown, UpdateProfileVars, void>({
    mutationFn: ({ id, data }) => updateProfile(fetchFn, id, data),
    optimistic: {
      queryKey: profilesKey,
      // in-place merge — same per-field precedence as before.
      project: (previous, { id, data }) => {
        const list = previous as ProfilesList | undefined;
        if (!list) return previous;
        return optimisticMergeById(list, id, (p: ProfileListItem) => ({
          ...p,
          name: data.name ?? p.name,
          instructions:
            data.instructions !== undefined ? (data.instructions ?? null) : p.instructions,
          updatedAt: new Date().toISOString(),
        }));
      },
    },
    toast: {
      error: (error) => ({
        title: 'Error',
        description: getErrorMessage(error, 'Failed to update profile'),
      }),
    },
    // See createMutation: invalidate + success toast must follow the prompt chain.
    onSuccessSideEffects: async (_updated, variables) => {
      try {
        if (formData.orderedPromptIds.length >= 0 && variables?.id) {
          await replaceProfilePrompts(fetchFn, variables.id, formData.orderedPromptIds);
        }
      } catch (e) {
        showError({
          title: 'Warning',
          description: getErrorMessage(e, 'Failed to persist prompt ordering'),
        });
      } finally {
        queryClient.invalidateQueries({ queryKey: profileQueryKeys.project(selectedProjectId) });
        formDialog.close();
        resetForm();
        showSuccess({
          title: 'Success',
          description: 'Profile updated successfully',
        });
      }
    },
  });

  const deleteMutation = useCrudMutation<void, string, void>({
    mutationFn: (id: string) => deleteProfile(fetchFn, id),
    optimistic: {
      queryKey: profilesKey,
      // filter-out.
      project: (previous, id) => {
        const list = previous as ProfilesList | undefined;
        if (!list) return previous;
        return optimisticRemoveById(list, id);
      },
    },
    invalidateKeys: [profilesKey],
    toast: {
      success: () => ({ title: 'Success', description: 'Profile deleted successfully' }),
      error: (error) => ({
        title: 'Error',
        description: getErrorMessage(error, 'Failed to delete profile'),
      }),
    },
  });

  const resetForm = () => {
    setFormData({
      name: '',
      familySlug: '',
      instructions: '',
      orderedPromptIds: [],
    });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProjectId) {
      showError({
        title: 'Error',
        description: 'Please select a project first',
      });
      return;
    }

    const instructionsValue =
      formData.instructions.trim().length > 0 ? formData.instructions : null;
    const familySlugValue = formData.familySlug.trim();
    const familySlugPayload = familySlugValue.length > 0 ? familySlugValue : null;

    if (editingProfile) {
      updateMutation.mutate({
        id: editingProfile.id,
        data: {
          name: formData.name,
          familySlug: familySlugPayload,
          promptIds: formData.orderedPromptIds,
          instructions: instructionsValue,
        },
      });
    } else {
      createMutation.mutate({
        projectId: selectedProjectId,
        name: formData.name,
        familySlug: familySlugPayload,
        promptIds: formData.orderedPromptIds,
        instructions: instructionsValue,
      });
    }
  };

  const handleEdit = (profile: ProfileListItem) => {
    formDialog.openEdit(profile);
    setFormData({
      name: profile.name,
      familySlug: profile.familySlug ?? '',
      instructions: profile.instructions ?? '',
      orderedPromptIds: (profile.prompts || [])
        .sort((a, b) => a.order - b.order)
        .map((pp) => pp.promptId),
    });
  };

  const handleDelete = (profile: ProfileListItem) => {
    deleteDialog.open(profile);
  };

  const handleConfirmProfileDelete = () => {
    if (pendingDeleteProfile) {
      deleteMutation.mutate(pendingDeleteProfile.id);
    }
  };

  const availablePrompts = useMemo(() => {
    return promptsData?.items || [];
  }, [promptsData]);

  const unassignedPrompts = useMemo(() => {
    return availablePrompts.filter((p: PromptSummary) => !formData.orderedPromptIds.includes(p.id));
  }, [availablePrompts, formData.orderedPromptIds]);

  return (
    <div>
      <div className="mb-3 flex justify-end">
        <Button
          onClick={() => {
            resetForm();
            formDialog.openCreate();
          }}
        >
          <Plus className="h-4 w-4 mr-2" />
          Create Profile
        </Button>
      </div>

      {profilesLoading && <p className="text-muted-foreground">Loading...</p>}

      {selectedProjectId && profilesData && (
        <div className="grid gap-4">
          {profilesData.items.map((profile: ProfileListItem) => (
            <div key={profile.id} className="border rounded-lg p-4 bg-card">
              <div className="flex justify-between items-start mb-3">
                <div className="flex-1">
                  <div className="flex items-center gap-2 mb-1">
                    <h3 className="text-lg font-semibold">
                      {profile.name}
                      {profile.familySlug && (
                        <span className="ml-2 text-sm font-normal text-muted-foreground">
                          ({profile.familySlug})
                        </span>
                      )}
                    </h3>
                    {profile.provider?.name ? (
                      <Badge variant="secondary">{profile.provider.name}</Badge>
                    ) : (
                      <OpaqueBadge variant="outline" className={cn('gap-1', TONE_CLASSES.warn)}>
                        <AlertCircle className="h-3 w-3" />
                        No provider config
                      </OpaqueBadge>
                    )}
                    {/* Options are now managed via ProviderConfigsSection, not shown here */}
                  </div>
                  <p className="text-sm text-muted-foreground">
                    {(profile.prompts || []).length} prompt
                    {(profile.prompts || []).length !== 1 ? 's' : ''} assigned
                  </p>
                </div>
                <div className="flex gap-2">
                  <Button variant="outline" size="sm" onClick={() => handleEdit(profile)}>
                    Edit
                  </Button>
                  <Button
                    variant="destructive"
                    size="sm"
                    onClick={() => handleDelete(profile)}
                    aria-label={`Delete profile ${profile.name}`}
                  >
                    Delete
                  </Button>
                </div>
              </div>
              {profile.prompts && profile.prompts.length > 0 && (
                <div className="mt-3 space-y-2">
                  <p className="text-sm font-medium">Prompts (in order):</p>
                  <div className="space-y-1">
                    {profile.prompts
                      .sort((a, b) => a.order - b.order)
                      .map((pp, idx) => (
                        <div
                          key={pp.promptId}
                          className="flex items-center gap-2 text-sm p-2 bg-muted/50 rounded"
                        >
                          <span className="text-muted-foreground">{idx + 1}.</span>
                          <span>{pp.prompt.title}</span>
                        </div>
                      ))}
                  </div>
                </div>
              )}
            </div>
          ))}
          {profilesData.items.length === 0 && (
            <p className="text-center text-muted-foreground py-8">
              No profiles found. Create your first profile to get started.
            </p>
          )}
        </div>
      )}

      <Dialog open={formDialog.isOpen} onOpenChange={formDialog.onOpenChange}>
        <DialogContent className="max-w-5xl w-full max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editingProfile ? 'Edit Profile' : 'Create Profile'}</DialogTitle>
            <DialogDescription>
              {editingProfile
                ? 'Update profile settings, prompt ordering, and instructions.'
                : 'Create a profile with prompts and instructions for agents.'}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="grid gap-6 lg:grid-cols-[1fr_1.5fr]">
              {/* Left Column */}
              <div className="space-y-4">
                <div>
                  <Label htmlFor="name">Name *</Label>
                  <Input
                    id="name"
                    type="text"
                    value={formData.name}
                    onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                    required
                    placeholder="Enter profile name"
                  />
                </div>

                <div>
                  <Label htmlFor="familySlug">Family Slug</Label>
                  <Input
                    id="familySlug"
                    type="text"
                    value={formData.familySlug}
                    onChange={(e) => setFormData({ ...formData, familySlug: e.target.value })}
                    placeholder="e.g., coder, architect"
                  />
                  <p className="mt-1 text-sm text-muted-foreground">
                    Groups equivalent profiles across providers. Profiles with the same family slug
                    can be switched between providers.
                  </p>
                </div>

                {/* Provider Configs Section - only show when editing */}
                {editingProfile && (
                  <ProviderConfigsSection
                    profileId={editingProfile.id}
                    providers={providersData?.items || []}
                    providersById={providersById}
                    onConfigChange={() => {
                      queryClient.invalidateQueries({
                        queryKey: profileQueryKeys.project(selectedProjectId),
                      });
                    }}
                  />
                )}

                <div>
                  <Label>Assigned Prompts (ordered)</Label>
                  <p className="text-sm text-muted-foreground mb-2">
                    Drag to reorder, or use arrow buttons for keyboard navigation
                  </p>
                  <PromptOrderList
                    prompts={availablePrompts}
                    orderedPromptIds={formData.orderedPromptIds}
                    onReorder={(ids) => setFormData({ ...formData, orderedPromptIds: ids })}
                  />
                </div>

                {unassignedPrompts.length > 0 && (
                  <div>
                    <Label>Add Prompts</Label>
                    <div className="grid grid-cols-2 gap-2 mt-2">
                      {unassignedPrompts.map((prompt: PromptSummary) => (
                        <button
                          key={prompt.id}
                          type="button"
                          onClick={() =>
                            setFormData({
                              ...formData,
                              orderedPromptIds: [...formData.orderedPromptIds, prompt.id],
                            })
                          }
                          className="text-left p-2 border rounded-md hover:bg-muted transition-colors text-sm"
                        >
                          {prompt.title}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* Right Column - Instructions */}
              <div className="space-y-2">
                <Label htmlFor="instructions">Instructions</Label>
                <p className="text-sm text-muted-foreground">
                  Use <span className="font-mono">@</span> to search prompts while you type.
                </p>
                <MarkdownReferenceInput
                  id="instructions"
                  value={formData.instructions}
                  onChange={(instructions) => setFormData({ ...formData, instructions })}
                  placeholder="Add guidance for this profile..."
                  rows={22}
                  projectId={selectedProjectId}
                />
              </div>
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  formDialog.close();
                  resetForm();
                }}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={createMutation.isPending || updateMutation.isPending}>
                {editingProfile ? 'Update' : 'Create'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={deleteDialog.isOpen}
        onOpenChange={deleteDialog.onOpenChange}
        title="Delete profile?"
        description="Are you sure you want to delete this profile?"
        confirmText="Delete"
        cancelText="Cancel"
        variant="destructive"
        loading={deleteMutation.isPending}
        onConfirm={handleConfirmProfileDelete}
      />
    </div>
  );
}
