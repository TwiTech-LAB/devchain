import type { AgentsController } from '@/modules/agents/controllers/agents.controller';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { projectPresetQueries } from '@/ui/lib/project-presets';
import { profileQueries, type ProfileListItem } from '@/ui/lib/profiles';
import { agentQueries, agentQueryKeys, type Agent, type AgentOrGuestItem } from '@/ui/lib/agents';
import type { WsEnvelope } from '@/ui/lib/socket';
import { useAppSocket } from '@/ui/hooks/useAppSocket';
import type { Socket } from 'socket.io-client';
import { providersQueryKeys, fetchProviders, type Provider } from '@/ui/lib/providers-query-keys';
import { Button } from '@/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from '@/ui/components/ui/dialog';
import { getErrorMessage } from '@/ui/lib/toast-helpers';
import { useConfirmDialog } from '@/ui/hooks/useFormDialog';
import {
  optimisticAdd,
  optimisticRemoveById,
  useCrudMutation,
  type ListContainer,
} from '@/ui/hooks/useCrudMutations';
import { useSelectedProject } from '@/ui/hooks/useProjectSelection';
import { Plus, Bot, AlertCircle, Save } from 'lucide-react';
import { PresetSelector, PresetDialog, DeletePresetDialog } from '@/ui/components/agents';
import type { Preset } from '@/ui/lib/preset-validation';
import { useAgentsPagePresence } from '@/ui/hooks/useAgentsPagePresence';
import { AgentFormDialog } from '@/ui/components/agent/AgentFormDialog';
import type { AgentFormSubmitData } from '@/ui/components/agent/AgentFormDialog';
import { AgentCard } from '@/ui/components/agent/AgentCard';
import type { FetchFn } from '@/ui/lib/api-transport';
import { fetchJsonOrThrow } from '@/ui/lib/http-json';
import { fetchProviderConfigs } from '@/ui/lib/provider-configs';
import { fetchProviderEfforts, launchModelOf } from '@/ui/lib/provider-efforts';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';

// ============================================
// Fetch functions
// ============================================

async function createAgent(
  fetchFn: FetchFn,
  data: {
    projectId: string;
    profileId: string;
    providerConfigId?: string | null;
    modelOverride?: string | null;
    effortOverride?: string | null;
    name: string;
    description?: string | null;
  },
) {
  const res = await fetchFn('/api/agents', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: 'Failed to create agent' }));
    throw new Error(error.message || 'Failed to create agent');
  }
  return res.json() as Promise<Awaited<ReturnType<AgentsController['createAgent']>>>;
}

async function deleteAgent(fetchFn: FetchFn, id: string) {
  const res = await fetchFn(`/api/agents/${id}`, { method: 'DELETE' });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: 'Failed to delete agent' }));
    throw new Error(error.message || 'Failed to delete agent');
  }
}

/** Only the fields that the user changed. The server keeps every omitted field. */
type AgentChanges = Partial<AgentFormSubmitData>;

/**
 * Compares the submitted form with the agent it was filled from. Sending an
 * unchanged field would undo a change that another view saved meanwhile.
 */
function changedAgentFields(opened: AgentOrGuestItem, data: AgentFormSubmitData): AgentChanges {
  const changes: AgentChanges = {};
  if (data.name !== opened.name.trim()) changes.name = data.name;
  if (data.description !== (opened.description?.trim() || null)) {
    changes.description = data.description;
  }
  const isProjectOwner = data.isProjectOwner === true;
  if (isProjectOwner !== opened.isProjectOwner) changes.isProjectOwner = isProjectOwner;

  const { profileId, providerConfigId, modelOverride, effortOverride } = data;
  if (
    profileId !== (opened.profileId ?? '') ||
    providerConfigId !== (opened.providerConfigId || null)
  ) {
    // A config belongs to one profile, and the overrides belong to the provider of the config.
    return { ...changes, profileId, providerConfigId, modelOverride, effortOverride };
  }
  if (modelOverride !== (opened.modelOverride || null)) changes.modelOverride = modelOverride;
  if (effortOverride !== (opened.effortOverride || null)) changes.effortOverride = effortOverride;
  return changes;
}

const CONFIG_CHANGED_MESSAGE =
  "This agent's configuration changed while you were editing. Nothing was saved. Close and reopen Edit Agent to see the current values, then make your change again.";
const CONFIG_CHECK_FAILED_MESSAGE =
  "Could not check the agent's current configuration. Nothing was saved. Try again.";

const readForCheck = <T,>(read: Promise<T>): Promise<T> =>
  read.catch(() => {
    throw new Error(CONFIG_CHECK_FAILED_MESSAGE);
  });

/**
 * Throws when a config, model or effort change no longer fits what another view saved since the
 * form opened. Not atomic: the agent API has no conditional write, so a change between this read
 * and the PATCH can still be overwritten or give a wrong pair.
 */
async function assertChangesStillFit(
  fetchFn: FetchFn,
  opened: AgentOrGuestItem,
  changes: AgentChanges,
): Promise<void> {
  // A profile change always carries the config, so these three cover all four fields.
  const configPicked = changes.providerConfigId !== undefined;
  if (!configPicked && !('modelOverride' in changes) && !('effortOverride' in changes)) return;

  const current = await readForCheck(
    fetchJsonOrThrow<Agent>(`/api/agents/${opened.id}`, {}, CONFIG_CHECK_FAILED_MESSAGE, fetchFn),
  );
  const configChanged =
    current.profileId !== opened.profileId ||
    (current.providerConfigId || null) !== (opened.providerConfigId || null);
  if (configPicked) {
    if (configChanged) throw new Error(CONFIG_CHANGED_MESSAGE);
    return;
  }
  const overridesChanged =
    (current.modelOverride || null) !== (opened.modelOverride || null) ||
    (current.effortOverride || null) !== (opened.effortOverride || null);
  const changedElsewhere = configChanged || overridesChanged;
  if (!changedElsewhere && !current.providerConfigId) return;

  // Read also when the agent is unchanged: the same config can move to another provider.
  const configs = await readForCheck(fetchProviderConfigs(fetchFn, current.profileId));
  const config = configs.find(({ id }) => id === current.providerConfigId);
  if (!config || config.providerId !== opened.providerConfig?.providerId) {
    throw new Error(CONFIG_CHANGED_MESSAGE);
  }
  if (!changedElsewhere) return;

  // The pair that the server would then store must still launch.
  const model = changes.modelOverride !== undefined ? changes.modelOverride : current.modelOverride;
  const effort =
    changes.effortOverride !== undefined ? changes.effortOverride : current.effortOverride;
  if (!(effort || config.effort) || launchModelOf(model, config)) return;
  const catalog = await readForCheck(fetchProviderEfforts(fetchFn, config.providerId));
  if (catalog.requiresModelForEffort) throw new Error(CONFIG_CHANGED_MESSAGE);
}

async function updateAgentRequest(
  fetchFn: FetchFn,
  id: string,
  data: AgentChanges,
): Promise<Agent> {
  const res = await fetchFn(`/api/agents/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: 'Failed to update agent' }));
    throw new Error(error.message || 'Failed to update agent');
  }
  return res.json() as Promise<Agent>;
}

// ============================================
// Component
// ============================================

export function AgentsPage() {
  const fetchFn = useFetchFactory();
  const queryClient = useQueryClient();
  const { selectedProjectId, selectedProject: activeProject } = useSelectedProject();

  // ---- Data queries ----
  const { data: profilesData } = useQuery({
    ...profileQueries.list(fetchFn, selectedProjectId),
    enabled: !!selectedProjectId,
  });
  const { data: providersData } = useQuery({
    queryKey: providersQueryKeys.list(),
    queryFn: () => fetchProviders(fetchFn),
  });
  const { data: agentsData, isLoading } = useQuery({
    ...agentQueries.withGuests(fetchFn, selectedProjectId),
    enabled: !!selectedProjectId,
  });

  const { data: presetsData } = useQuery({
    ...projectPresetQueries.list(fetchFn, selectedProjectId),
    enabled: !!selectedProjectId,
  });
  const existingPresetNames = (presetsData?.presets ?? []).map((p) => p.name);

  // ---- Read-only agent presence (preset safety) ----
  const agentPresence = useAgentsPagePresence({ projectId: selectedProjectId ?? null });

  // ---- Live-update via events socket ----
  const handleAgentEventEnvelope = useCallback(
    (envelope: WsEnvelope) => {
      if (!envelope) return;
      const { topic, type, payload } = envelope;
      if (
        topic === 'events/logs' &&
        type === 'event_created' &&
        payload &&
        typeof payload === 'object' &&
        (payload as Record<string, unknown>).name === 'agent.created' &&
        ((payload as Record<string, unknown>).payload as Record<string, unknown>)?.projectId ===
          selectedProjectId
      ) {
        queryClient.invalidateQueries({
          queryKey: agentQueryKeys.project(selectedProjectId!),
        });
      }
    },
    [selectedProjectId, queryClient],
  );

  const eventsSocketRef = useRef<Socket | null>(null);
  const agentEventsSocket = useAppSocket(
    {
      connect: () => {
        eventsSocketRef.current?.emit('events:subscribe');
      },
      message: handleAgentEventEnvelope,
    },
    [handleAgentEventEnvelope],
  );
  eventsSocketRef.current = agentEventsSocket;

  useEffect(() => {
    if (agentEventsSocket?.connected) {
      agentEventsSocket.emit('events:subscribe');
    }
  }, [agentEventsSocket]);

  // ---- Derived data ----
  const providersById = useMemo(() => {
    const map = new Map<string, Provider>();
    if (providersData?.items) {
      providersData.items.forEach((provider: Provider) => {
        map.set(provider.id, provider);
      });
    }
    return map;
  }, [providersData]);

  const profilesById = useMemo(() => {
    const map = new Map<string, ProfileListItem>();
    if (profilesData?.items) {
      profilesData.items.forEach((profile) => {
        map.set(profile.id, profile);
      });
    }
    return map;
  }, [profilesData]);

  const availableProfiles = useMemo(() => {
    if (profilesById.size > 0) {
      return Array.from(profilesById.values());
    }
    return profilesData?.items || [];
  }, [profilesById, profilesData]);

  // ---- Dialog state ----
  const [showDialog, setShowDialog] = useState(false);
  const [editAgent, setEditAgent] = useState<AgentOrGuestItem | null>(null);
  const deleteDialog = useConfirmDialog<AgentOrGuestItem>();
  const deleteConfirm = deleteDialog.target;
  const [updatingAgentId, setUpdatingAgentId] = useState<string | null>(null);

  // ---- Preset state ----
  const [presetDialogOpen, setPresetDialogOpen] = useState(false);
  const [presetToEdit, setPresetToEdit] = useState<Preset | null>(null);
  const [deletePresetDialogOpen, setDeletePresetDialogOpen] = useState(false);
  const [presetToDelete, setPresetToDelete] = useState<Preset | null>(null);

  // ---- Preset handlers ----
  const handleEditPreset = (preset: Preset) => {
    setPresetToEdit(preset);
    setPresetDialogOpen(true);
  };

  const handleDeletePreset = (preset: Preset) => {
    setPresetToDelete(preset);
    setDeletePresetDialogOpen(true);
  };

  const handlePresetDialogOpenChange = (open: boolean) => {
    setPresetDialogOpen(open);
    if (!open) {
      setPresetToEdit(null);
    }
  };

  // ---- Create mutation ----
  const agentsKey = agentQueryKeys.withGuests(selectedProjectId);
  const agentsProjectKey = agentQueryKeys.project(selectedProjectId);
  type AgentsList = ListContainer<AgentOrGuestItem>;

  const createMutation = useCrudMutation<Agent, Parameters<typeof createAgent>[1], void>({
    mutationFn: (data) => createAgent(fetchFn, data),
    optimistic: {
      queryKey: agentsKey,
      project: (previous, newAgent) => {
        const list = previous as AgentsList | undefined;
        if (!list) return previous;
        const optimistic: AgentOrGuestItem = {
          id: `temp-${Date.now()}`,
          name: newAgent.name,
          profileId: newAgent.profileId,
          providerConfigId: newAgent.providerConfigId,
          modelOverride: newAgent.modelOverride ?? null,
          effortOverride: newAgent.effortOverride ?? null,
          description: newAgent.description,
          isProjectOwner: false,
          type: 'agent',
          disabled: false,
          providerConfig: null,
        };
        return optimisticAdd(list, optimistic);
      },
    },
    invalidateKeys: [agentsProjectKey],
    toast: {
      success: () => ({ title: 'Success', description: 'Agent created successfully' }),
      error: (error) => ({
        title: 'Error',
        description: getErrorMessage(error, 'Failed to create agent'),
      }),
    },
    onSuccessSideEffects: () => setShowDialog(false),
  });

  // ---- Delete mutation ----
  const deleteMutation = useCrudMutation<void, string, void>({
    mutationFn: (id: string) => deleteAgent(fetchFn, id),
    optimistic: {
      queryKey: agentsKey,
      // filter-out.
      project: (previous, id) => {
        const list = previous as AgentsList | undefined;
        if (!list) return previous;
        return optimisticRemoveById(list, id);
      },
    },
    invalidateKeys: [agentsProjectKey],
    toast: {
      success: () => ({ title: 'Success', description: 'Agent deleted successfully' }),
      error: (error) => ({
        title: 'Error',
        description: getErrorMessage(error, 'Failed to delete agent'),
      }),
    },
    // The confirm dialog closes on both outcomes (success and error).
    onSuccessSideEffects: () => deleteDialog.close(),
    onErrorSideEffects: () => deleteDialog.close(),
  });

  // ---- Update mutation ----
  const updateMutation = useCrudMutation<
    Agent,
    { id: string; opened: AgentOrGuestItem; changes: AgentChanges },
    void
  >({
    mutationFn: async ({ id, opened, changes }) => {
      await assertChangesStillFit(fetchFn, opened, changes);
      return updateAgentRequest(fetchFn, id, changes);
    },
    optimistic: {
      queryKey: agentsKey,
      project: (previous, { id, changes }) => {
        const list = previous as AgentsList | undefined;
        if (!list) return previous;
        return {
          ...list,
          items: list.items.map((agent) => {
            if (agent.id === id) return { ...agent, ...changes } satisfies AgentOrGuestItem;
            return changes.isProjectOwner ? { ...agent, isProjectOwner: false } : agent;
          }),
        };
      },
    },
    invalidateKeys: [agentsProjectKey],
    toast: {
      success: () => ({ title: 'Agent updated', description: 'Agent updated successfully.' }),
      error: (error) => ({
        title: 'Update failed',
        description: getErrorMessage(error, 'Failed to update agent'),
      }),
    },
    onSuccessSideEffects: () => {
      setEditAgent(null);
      setUpdatingAgentId(null);
    },
    onErrorSideEffects: () => {
      queryClient.invalidateQueries({ queryKey: agentsProjectKey });
      setUpdatingAgentId(null);
    },
  });

  // ---- Form submit handlers ----
  const handleCreateSubmit = (data: AgentFormSubmitData) => {
    if (!selectedProjectId) return;
    createMutation.mutate({
      projectId: selectedProjectId,
      name: data.name,
      profileId: data.profileId,
      providerConfigId: data.providerConfigId,
      modelOverride: data.modelOverride,
      effortOverride: data.effortOverride,
      description: data.description,
    });
  };

  const handleEditSubmit = (data: AgentFormSubmitData) => {
    if (!editAgent) return;
    setUpdatingAgentId(editAgent.id);
    updateMutation.mutate({
      id: editAgent.id,
      opened: editAgent,
      changes: changedAgentFields(editAgent, data),
    });
  };

  // ---- Delete handlers ----
  const handleDelete = (agent: AgentOrGuestItem) => {
    deleteDialog.open(agent);
  };

  const confirmDelete = () => {
    if (deleteConfirm) {
      deleteMutation.mutate(deleteConfirm.id);
    }
  };

  // ---- Edit dialog computed values ----
  const editInitialValues = editAgent
    ? {
        name: editAgent.name,
        profileId: editAgent.profileId ?? '',
        providerConfigId: editAgent.providerConfigId ?? '',
        modelOverride: editAgent.modelOverride ?? null,
        effortOverride: editAgent.effortOverride ?? null,
        isProjectOwner: editAgent.isProjectOwner === true,
        description: editAgent.description ?? '',
      }
    : undefined;

  const editInitialProfile = editAgent?.profileId
    ? profilesById.get(editAgent.profileId)
    : undefined;

  return (
    <div>
      {!selectedProjectId ? (
        <div className="flex flex-col items-center justify-center py-12 text-center">
          <AlertCircle className="h-12 w-12 text-muted-foreground mb-4" />
          <p className="text-lg font-medium mb-2">No Project Selected</p>
          <p className="text-muted-foreground">
            Use the project selector in the header to choose a project and manage its agents here.
          </p>
        </div>
      ) : (
        <>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <PresetSelector
              projectId={selectedProjectId}
              agents={agentsData?.items ?? []}
              agentPresence={agentPresence}
              onAgentsRefresh={() =>
                queryClient.invalidateQueries({
                  queryKey: agentQueryKeys.project(selectedProjectId),
                })
              }
              onEditPreset={handleEditPreset}
              onDeletePreset={handleDeletePreset}
            />
            <div className="ml-auto flex flex-wrap justify-end gap-2">
              <Button variant="outline" onClick={() => setPresetDialogOpen(true)}>
                <Save className="h-4 w-4 mr-2" />
                Save as Preset
              </Button>
              <Button onClick={() => setShowDialog(true)}>
                <Plus className="h-4 w-4 mr-2" />
                Create Agent
              </Button>
            </div>
          </div>

          {isLoading && <p className="text-muted-foreground">Loading agents...</p>}

          {agentsData && (
            <div className="space-y-4" data-testid="agents-list">
              {agentsData.items.length === 0 && (
                <div className="flex flex-col items-center justify-center py-12 text-center border rounded-lg">
                  <Bot className="h-12 w-12 text-muted-foreground mb-4" />
                  <p className="text-lg font-medium mb-2">No Agents Yet</p>
                  <p className="text-muted-foreground mb-4">
                    Create your first agent for {activeProject?.name ?? 'this project'}
                  </p>
                  <Button onClick={() => setShowDialog(true)}>
                    <Plus className="h-4 w-4 mr-2" />
                    Create Agent
                  </Button>
                </div>
              )}

              {agentsData.items.map((agent) => {
                const profile = agent.profileId ? profilesById.get(agent.profileId) : undefined;
                const providerName =
                  (agent.providerConfig
                    ? providersById.get(agent.providerConfig.providerId)?.name
                    : null) || profile?.provider?.name;

                return (
                  <AgentCard
                    key={agent.id}
                    agent={agent}
                    profile={profile}
                    providerName={providerName}
                    providersById={providersById}
                    isUpdating={updatingAgentId === agent.id && updateMutation.isPending}
                    isDeleting={deleteMutation.isPending && deleteConfirm?.id === agent.id}
                    onEdit={setEditAgent}
                    onDelete={handleDelete}
                  />
                );
              })}
            </div>
          )}
        </>
      )}

      {/* Create Agent Dialog */}
      <AgentFormDialog
        mode="create"
        open={showDialog}
        onOpenChange={setShowDialog}
        onSubmit={handleCreateSubmit}
        isSubmitting={createMutation.isPending}
        projectName={activeProject?.name}
        profiles={availableProfiles}
        providers={providersById}
        existingAgents={agentsData?.items ?? []}
      />

      {/* Edit Agent Dialog */}
      <AgentFormDialog
        mode="edit"
        open={!!editAgent}
        onOpenChange={(open) => {
          if (!open) setEditAgent(null);
        }}
        initialValues={editInitialValues}
        initialProfile={editInitialProfile}
        onSubmit={handleEditSubmit}
        isSubmitting={updateMutation.isPending}
        projectName={activeProject?.name}
        profiles={availableProfiles}
        providers={providersById}
        existingAgents={agentsData?.items ?? []}
        editAgentId={editAgent?.id}
      />

      {/* Delete Confirmation Dialog */}
      <Dialog open={deleteDialog.isOpen} onOpenChange={deleteDialog.onOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete Agent</DialogTitle>
            <DialogDescription>
              Are you sure you want to delete <strong>{deleteConfirm?.name}</strong>? This action
              cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => deleteDialog.close()}>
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

      <PresetDialog
        open={presetDialogOpen}
        onOpenChange={handlePresetDialogOpenChange}
        projectId={selectedProjectId ?? ''}
        agents={agentsData?.items ?? []}
        existingPresetNames={existingPresetNames}
        presetToEdit={presetToEdit}
      />

      <DeletePresetDialog
        open={deletePresetDialogOpen}
        onOpenChange={setDeletePresetDialogOpen}
        projectId={selectedProjectId ?? ''}
        presetToDelete={presetToDelete}
      />
    </div>
  );
}
