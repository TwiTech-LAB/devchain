import type { GateEventStorageDelegate } from './delegates/gate-event.delegate';
import type { WorkEventStorageDelegate } from './delegates/work-event.delegate';
import {
  combineScopes,
  entityProjects,
  ownedBy,
  projectIds,
} from '../write-gate/storage-write-scope';
import type { StorageScopeResolver } from '../write-gate/storage-write-scope';
import type {
  StorageService,
  TransactionalStorage,
  GateEventStorage,
} from '../interfaces/storage.interface';
import type { SnapshotPromptWriter } from '../interfaces/snapshot-prompt-writer.interface';
import type { ProjectStorageDelegate } from './delegates/project.delegate';
import type { ProjectWorkspaceStorageDelegate } from './delegates/project-workspace.delegate';
import type { RemoteStorageDelegate } from './delegates/remote.delegate';
import type { ProviderAuthStorageDelegate } from './delegates/provider-auth.delegate';
import type { VaultKeySlotStorageDelegate } from './delegates/vault-key-slot.delegate';
import type { VaultEntryStorageDelegate } from './delegates/vault-entry.delegate';
import type { ProjectReplicaReadStorageDelegate } from './delegates/project-replica-read.delegate';
import type { ProjectReplicaStorageDelegate } from './delegates/project-replica.delegate';
import type { ProjectHostStorageDelegate } from './delegates/project-host.delegate';
import type { StatusStorageDelegate } from './delegates/status.delegate';
import type { EpicStorageDelegate } from './delegates/epic.delegate';
import type { TagStorageDelegate } from './delegates/tag.delegate';
import type { PromptStorageDelegate } from './delegates/prompt.delegate';
import type { ProviderStorageDelegate } from './delegates/provider.delegate';
import type { SkillSourceStorageDelegate } from './delegates/skill-source.delegate';
import type { AgentProfileStorageDelegate } from './delegates/agent-profile.delegate';
import type { ProfileProviderConfigStorageDelegate } from './delegates/profile-provider-config.delegate';
import type { AgentStorageDelegate } from './delegates/agent.delegate';
import type { RecordStorageDelegate } from './delegates/record.delegate';
import type { WatcherStorageDelegate } from './delegates/watcher.delegate';
import type { SubscriberStorageDelegate } from './delegates/subscriber.delegate';
import type { GuestStorageDelegate } from './delegates/guest.delegate';
import type { TrackStorageDelegate } from './delegates/track.delegate';
import type { WorktreeStorageDelegate } from './delegates/worktree.delegate';
import type { ReviewStorageDelegate } from './delegates/review.delegate';
import type { ProviderModelStorageDelegate } from './delegates/provider-model.delegate';
import type { ProviderEffortStorageDelegate } from './delegates/provider-effort.delegate';
import type { ProviderPluginPolicyStorageDelegate } from './delegates/provider-plugin-policy.delegate';
import type { ScheduledEpicStorageDelegate } from './delegates/scheduled-epic.delegate';
import type { SessionStorageDelegate } from './delegates/session.delegate';
import type { IntegrationStorageDelegate } from './delegates/integration.delegate';
import type { ExternalManagedSubtaskStorageDelegate } from './delegates/external-managed-subtask.delegate';
import type { ExternalEstimateLogStorageDelegate } from './delegates/external-estimate-log.delegate';

export type LocalStorageDelegates = {
  project: ProjectStorageDelegate;
  projectWorkspace: ProjectWorkspaceStorageDelegate;
  remote: RemoteStorageDelegate;
  providerAuth: ProviderAuthStorageDelegate;
  vaultKeySlot: VaultKeySlotStorageDelegate;
  vaultEntry: VaultEntryStorageDelegate;
  projectReplicaRead: ProjectReplicaReadStorageDelegate;
  projectReplica: ProjectReplicaStorageDelegate;
  projectHost: ProjectHostStorageDelegate;
  status: StatusStorageDelegate;
  epic: EpicStorageDelegate;
  tag: TagStorageDelegate;
  prompt: PromptStorageDelegate;
  provider: ProviderStorageDelegate;
  skillSource: SkillSourceStorageDelegate;
  agentProfile: AgentProfileStorageDelegate;
  profileProviderConfig: ProfileProviderConfigStorageDelegate;
  agent: AgentStorageDelegate;
  record: RecordStorageDelegate;
  watcher: WatcherStorageDelegate;
  subscriber: SubscriberStorageDelegate;
  guest: GuestStorageDelegate;
  gateEvent: GateEventStorageDelegate;
  workEvent: WorkEventStorageDelegate;
  track: TrackStorageDelegate;
  worktree: WorktreeStorageDelegate;
  review: ReviewStorageDelegate;
  providerModel: ProviderModelStorageDelegate;
  providerEffort: ProviderEffortStorageDelegate;
  providerPluginPolicy: ProviderPluginPolicyStorageDelegate;
  scheduledEpic: ScheduledEpicStorageDelegate;
  session: SessionStorageDelegate;
  integration: IntegrationStorageDelegate;
  externalManagedSubtask: ExternalManagedSubtaskStorageDelegate;
  externalEstimateLog: ExternalEstimateLogStorageDelegate;
};

export type StorageContract = StorageService & SnapshotPromptWriter;

/** Delegate keys whose member `K` matches the contract signature; a wrong route fails to compile. */
type RouteFor<K extends keyof StorageContract> = {
  [D in keyof LocalStorageDelegates]: LocalStorageDelegates[D] extends Record<K, StorageContract[K]>
    ? D
    : never;
}[keyof LocalStorageDelegates];

type SynchronousStorageMethod =
  | keyof GateEventStorage
  | keyof TransactionalStorage
  | 'createPromptFromSnapshotInTransaction';

export type StorageRoutes = {
  [K in keyof StorageContract]: { delegate: RouteFor<K> } & (K extends SynchronousStorageMethod
    ? { synchronous: true }
    : { synchronous?: never }) &
    (
      | { scope: 'exempt'; reason: string }
      | { scope: 'read' | 'global' | StorageScopeResolver<Parameters<StorageContract[K]>> }
    );
};

const HOME_OWNED_VAULT_REASON =
  'Vault entries, grants, access and approvals are home-only and never replicated, so a remote project keeps them.';

const HOME_OWNED_INTEGRATION_REASON =
  'External integration state remains owned by home when projects run remotely.';

const STANDARD_STORAGE_ROUTES = {
  getFeatureFlags: { delegate: 'project', scope: 'read' },
  createProject: { delegate: 'project', scope: 'global' },
  runInSyncTransaction: { delegate: 'project', scope: 'read' },
  runInTransactionSavepoint: { delegate: 'project', scope: 'read' },
  createProjectShell: { delegate: 'project', scope: 'global' },
  getProject: { delegate: 'project', scope: 'read' },
  findProjectByPath: { delegate: 'project', scope: 'read' },
  listProjects: { delegate: 'project', scope: 'read' },
  listProgressProjects: { delegate: 'project', scope: 'read' },
  isProjectAbandoned: { delegate: 'project', scope: 'read' },
  listForeignIds: { delegate: 'project', scope: 'read' },
  getProjectsByIdPrefix: { delegate: 'project', scope: 'read' },
  getProjectWorkspaceSnapshot: { delegate: 'project', scope: 'read' },
  updateProject: { delegate: 'project', scope: projectIds(([id]) => [id]) },
  deleteProject: { delegate: 'project', scope: projectIds(([id]) => [id]) },
  listProjectWorkspaces: { delegate: 'projectWorkspace', scope: 'read' },
  getProjectWorkspace: { delegate: 'projectWorkspace', scope: 'read' },
  createProjectWorkspace: { delegate: 'projectWorkspace', scope: 'global' },
  renameProjectWorkspace: { delegate: 'projectWorkspace', scope: 'global' },
  reorderProjectWorkspaces: { delegate: 'projectWorkspace', scope: 'global' },
  deleteProjectWorkspace: { delegate: 'projectWorkspace', scope: 'global' },
  readRemoteApiKey: { delegate: 'remote', scope: 'read' },
  saveRemoteApiKey: { delegate: 'remote', scope: 'global' },
  readPendingRemoteApiKey: { delegate: 'remote', scope: 'read' },
  savePendingRemoteApiKey: { delegate: 'remote', scope: 'global' },
  createRemote: { delegate: 'remote', scope: 'global' },
  getRemote: { delegate: 'remote', scope: 'read' },
  listRemotes: { delegate: 'remote', scope: 'read' },
  listRemoteRegistrationIdentities: { delegate: 'remote', scope: 'read' },
  getOperatorPermissionDirectory: { delegate: 'remote', scope: 'read' },
  listOperatorProgressBindings: { delegate: 'remote', scope: 'read' },
  listRemoteOperatorLinkRegistrations: { delegate: 'remote', scope: 'read' },
  updateRemoteName: { delegate: 'remote', scope: 'global' },
  updateRemoteBaseUrl: { delegate: 'remote', scope: 'global' },
  updateRemoteVmIdentity: { delegate: 'remote', scope: 'global' },
  updateRemoteTlsCertificate: { delegate: 'remote', scope: 'global' },
  createVmProviderConnection: { delegate: 'remote', scope: 'global' },
  listVmProviderConnections: { delegate: 'remote', scope: 'read' },
  getVmProviderConnection: { delegate: 'remote', scope: 'read' },
  readVmProviderTokenSecret: { delegate: 'remote', scope: 'read' },
  migrateVmProviderTokensToVault: { delegate: 'remote', scope: 'global' },
  deleteVmProviderConnection: { delegate: 'remote', scope: 'global' },
  deleteRemote: { delegate: 'remote', scope: 'global' },
  listProviderAuthEntries: { delegate: 'providerAuth', scope: 'read' },
  getProviderAuthEntry: { delegate: 'providerAuth', scope: 'read' },
  readProviderAuthPayload: { delegate: 'providerAuth', scope: 'read' },
  createProviderAuthEntry: { delegate: 'providerAuth', scope: 'global' },
  deleteProviderAuthEntry: { delegate: 'providerAuth', scope: 'global' },
  deleteUnchangedProviderAuthEntry: { delegate: 'providerAuth', scope: 'global' },
  refreshProviderAuthLogin: { delegate: 'providerAuth', scope: 'global' },
  renameProviderAuthEntry: { delegate: 'providerAuth', scope: 'global' },
  checkoutProviderAuthEntry: { delegate: 'providerAuth', scope: 'global' },
  releaseProviderAuthEntry: { delegate: 'providerAuth', scope: 'global' },
  migrateProviderAuthPayloadsToVault: { delegate: 'providerAuth', scope: 'global' },
  listVaultKeySlots: { delegate: 'vaultKeySlot', scope: 'read' },
  initializeVaultKeySlots: { delegate: 'vaultKeySlot', scope: 'global' },
  replaceVaultKeySlot: { delegate: 'vaultKeySlot', scope: 'global' },
  clearVaultPendingRecoveryCode: { delegate: 'vaultKeySlot', scope: 'global' },
  listVaultEntries: { delegate: 'vaultEntry', scope: 'read' },
  getVaultEntry: { delegate: 'vaultEntry', scope: 'read' },
  createVaultEntry: { delegate: 'vaultEntry', scope: 'exempt', reason: HOME_OWNED_VAULT_REASON },
  updateVaultEntry: { delegate: 'vaultEntry', scope: 'exempt', reason: HOME_OWNED_VAULT_REASON },
  replaceVaultEntryValue: {
    delegate: 'vaultEntry',
    scope: 'exempt',
    reason: HOME_OWNED_VAULT_REASON,
  },
  deleteVaultEntry: { delegate: 'vaultEntry', scope: 'exempt', reason: HOME_OWNED_VAULT_REASON },
  listVaultEntryGrants: { delegate: 'vaultEntry', scope: 'read' },
  listVaultGrants: { delegate: 'vaultEntry', scope: 'read' },
  setVaultProjectGrants: {
    delegate: 'vaultEntry',
    scope: 'exempt',
    reason: HOME_OWNED_VAULT_REASON,
  },
  setVaultEntryProjectGrants: {
    delegate: 'vaultEntry',
    scope: 'exempt',
    reason: HOME_OWNED_VAULT_REASON,
  },
  addVaultEntryGrant: {
    delegate: 'vaultEntry',
    scope: 'exempt',
    reason: HOME_OWNED_VAULT_REASON,
  },
  grantVaultEntryToRequester: {
    delegate: 'vaultEntry',
    scope: 'exempt',
    reason: HOME_OWNED_VAULT_REASON,
  },
  listVaultUseFamilyApprovals: { delegate: 'vaultEntry', scope: 'read' },
  addVaultUseFamilyApproval: {
    delegate: 'vaultEntry',
    scope: 'exempt',
    reason: HOME_OWNED_VAULT_REASON,
  },
  removeVaultUseFamilyApproval: {
    delegate: 'vaultEntry',
    scope: 'exempt',
    reason: HOME_OWNED_VAULT_REASON,
  },
  listVaultFamilyAccess: { delegate: 'vaultEntry', scope: 'read' },
  setVaultFamilyAccess: {
    delegate: 'vaultEntry',
    scope: 'exempt',
    reason: HOME_OWNED_VAULT_REASON,
  },
  getVaultAccessDecision: { delegate: 'vaultEntry', scope: 'read' },
  resolveVaultGrantsForAgent: { delegate: 'vaultEntry', scope: 'read' },
  readVaultEntryCiphertexts: { delegate: 'vaultEntry', scope: 'read' },
  markVaultEntriesUsed: {
    delegate: 'vaultEntry',
    scope: 'exempt',
    reason: HOME_OWNED_VAULT_REASON,
  },
  readVaultSnapshot: { delegate: 'vaultEntry', scope: 'read' },
  readVaultPushSnapshot: { delegate: 'vaultEntry', scope: 'read' },
  replaceVaultSnapshot: {
    delegate: 'vaultEntry',
    scope: 'exempt',
    reason: 'A claimed VM gets its Vault snapshot only from the push of its home.',
  },
  listRemoteProjectBindings: { delegate: 'remote', scope: 'read' },
  getRemoteProjectBinding: { delegate: 'remote', scope: 'read' },
  createRemoteProjectBinding: {
    delegate: 'remote',
    scope: 'exempt',
    reason: 'Binding changes establish remote ownership during handoff.',
  },
  updateRemoteProjectBinding: {
    delegate: 'remote',
    scope: 'exempt',
    reason: 'Binding changes transition ownership while the project is blocked.',
  },
  deleteRemoteProjectBinding: {
    delegate: 'remote',
    scope: 'exempt',
    reason: 'Binding deletion returns remote ownership to home.',
  },
  markVmLinkOwners: {
    delegate: 'remote',
    scope: 'exempt',
    reason: "Home records the VM as the owner of a bound project's links while it is remote.",
  },
  getVmLinkOwnerSince: { delegate: 'remote', scope: 'read' },
  createRemoteOperation: { delegate: 'remote', scope: 'global' },
  getRemoteOperation: { delegate: 'remote', scope: 'read' },
  listRemoteOperations: { delegate: 'remote', scope: 'read' },
  updateRemoteOperation: { delegate: 'remote', scope: 'global' },
  readReplicaReconciliation: { delegate: 'projectReplicaRead', scope: 'read' },
  readProjectReplicaSource: { delegate: 'projectReplicaRead', scope: 'read' },
  applyProjectReplica: {
    delegate: 'projectReplica',
    scope: 'exempt',
    reason: 'Replica application writes the non-owning mirror during handoff and live sync.',
  },
  setProjectFrozen: {
    delegate: 'projectHost',
    scope: 'exempt',
    reason: 'Handoff must persist the freeze while the project is blocked.',
  },
  listFrozenProjects: { delegate: 'projectHost', scope: 'read' },
  releaseProject: {
    delegate: 'projectHost',
    scope: 'exempt',
    reason: 'Host release removes a frozen replica.',
  },
  findEpicIdByIdempotencyKey: { delegate: 'projectHost', scope: 'read' },
  createStatus: { delegate: 'status', scope: projectIds(([data]) => [data.projectId]) },
  getStatus: { delegate: 'status', scope: 'read' },
  listStatuses: { delegate: 'status', scope: 'read' },
  listProjectStatusSummaries: { delegate: 'status', scope: 'read' },
  listProjectStatusProgress: { delegate: 'status', scope: 'read' },
  findStatusByName: { delegate: 'status', scope: 'read' },
  updateStatus: {
    delegate: 'status',
    scope: combineScopes(
      ownedBy('status'),
      projectIds(([, data]) => [data.projectId]),
    ),
  },
  deleteStatus: { delegate: 'status', scope: ownedBy('status') },
  createEpic: { delegate: 'epic', scope: projectIds(([data]) => [data.projectId]) },
  getEpic: { delegate: 'epic', scope: 'read' },
  listEpics: { delegate: 'epic', scope: 'read' },
  listRecentProjectEpics: { delegate: 'epic', scope: 'read' },
  listEpicTitles: { delegate: 'epic', scope: 'read' },
  listAgentCurrentEpics: { delegate: 'epic', scope: 'read' },
  listEpicsByStatus: { delegate: 'epic', scope: 'read' },
  listProjectEpics: { delegate: 'epic', scope: 'read' },
  listTrackEpicSummaries: { delegate: 'epic', scope: 'read' },
  listAssignedEpics: { delegate: 'epic', scope: 'read' },
  createEpicForProject: { delegate: 'epic', scope: projectIds(([projectId]) => [projectId]) },
  updateEpic: {
    delegate: 'epic',
    scope: combineScopes(
      ownedBy('epic'),
      projectIds(([, data]) => [data.projectId]),
    ),
  },
  updateEpicAndClearSubEpicAgents: {
    delegate: 'epic',
    scope: combineScopes(
      ownedBy('epic'),
      projectIds(([, data]) => [data.projectId]),
    ),
  },
  transferEpicGroup: {
    delegate: 'epic',
    scope: entityProjects('epic', ([{ parentId, updates }]) => [
      parentId,
      ...updates.map(({ id }) => id),
    ]),
  },
  deleteEpic: { delegate: 'epic', scope: ownedBy('epic') },
  listSubEpics: { delegate: 'epic', scope: 'read' },
  listDirectChildEpicIds: { delegate: 'epic', scope: 'read' },
  listParentChildren: { delegate: 'epic', scope: 'read' },
  listSubEpicsForParents: { delegate: 'epic', scope: 'read' },
  countSubEpicsByStatus: { delegate: 'epic', scope: 'read' },
  countSubEpicsByStatusBatch: { delegate: 'epic', scope: 'read' },
  countEpicsByStatus: { delegate: 'epic', scope: 'read' },
  updateEpicsStatus: {
    delegate: 'epic',
    scope: entityProjects('status', ([oldId, newId]) => [oldId, newId]),
  },
  listEpicComments: { delegate: 'epic', scope: 'read' },
  createEpicComment: { delegate: 'epic', scope: entityProjects('epic', ([data]) => [data.epicId]) },
  deleteEpicComment: { delegate: 'epic', scope: ownedBy('epicComment') },
  deleteEpicCommentScoped: { delegate: 'epic', scope: ownedBy('epic') },
  getEpicsByIdPrefix: { delegate: 'epic', scope: 'read' },
  setEpicRelation: {
    delegate: 'epic',
    scope: entityProjects('epic', ([data]) => [data.epicId, data.relatedEpicId]),
  },
  deleteEpicRelation: {
    delegate: 'epic',
    scope: entityProjects('epic', ([epicId, relatedEpicId]) => [epicId, relatedEpicId]),
  },
  listEpicRelations: { delegate: 'epic', scope: 'read' },
  getRemediationStates: { delegate: 'epic', scope: 'read' },
  getEpicScopes: { delegate: 'epic', scope: 'read' },
  summarizeEpicRelationsBatch: { delegate: 'epic', scope: 'read' },
  listEpicRelationCandidates: { delegate: 'epic', scope: 'read' },
  getWorkspaceEpicsByIdPrefix: { delegate: 'epic', scope: 'read' },
  createPrompt: { delegate: 'prompt', scope: projectIds(([data]) => [data.projectId]) },
  createPromptFromSnapshot: { delegate: 'prompt', scope: projectIds(([data]) => [data.projectId]) },
  getPrompt: { delegate: 'prompt', scope: 'read' },
  listPrompts: { delegate: 'prompt', scope: 'read' },
  findFirstTaggedProjectPrompt: { delegate: 'prompt', scope: 'read' },
  updatePrompt: {
    delegate: 'prompt',
    scope: combineScopes(
      ownedBy('prompt'),
      projectIds(([, data]) => [data.projectId]),
    ),
  },
  deletePrompt: { delegate: 'prompt', scope: ownedBy('prompt') },
  getInitialSessionPrompt: { delegate: 'prompt', scope: 'read' },
  createTag: { delegate: 'tag', scope: projectIds(([data]) => [data.projectId]) },
  getTag: { delegate: 'tag', scope: 'read' },
  listTags: { delegate: 'tag', scope: 'read' },
  updateTag: {
    delegate: 'tag',
    scope: combineScopes(
      ownedBy('tag'),
      projectIds(([, data]) => [data.projectId]),
    ),
  },
  deleteTag: { delegate: 'tag', scope: ownedBy('tag') },
  createProvider: { delegate: 'provider', scope: 'global' },
  createProviderModel: { delegate: 'providerModel', scope: 'global' },
  listProviderModelsByProvider: { delegate: 'providerModel', scope: 'read' },
  listProviderModelsByProviderIds: { delegate: 'providerModel', scope: 'read' },
  deleteProviderModel: { delegate: 'providerModel', scope: 'global' },
  bulkCreateProviderModels: { delegate: 'providerModel', scope: 'global' },
  createProviderEffort: { delegate: 'providerEffort', scope: 'global' },
  listProviderEffortsByProvider: { delegate: 'providerEffort', scope: 'read' },
  listProviderEffortsByProviderIds: { delegate: 'providerEffort', scope: 'read' },
  deleteProviderEffort: { delegate: 'providerEffort', scope: 'global' },
  bulkCreateProviderEfforts: { delegate: 'providerEffort', scope: 'global' },
  getProvider: { delegate: 'provider', scope: 'read' },
  listProviders: { delegate: 'provider', scope: 'read' },
  listProvidersByIds: { delegate: 'provider', scope: 'read' },
  updateProvider: { delegate: 'provider', scope: 'global' },
  mergeProviderSettings: { delegate: 'provider', scope: 'global' },
  deleteProvider: { delegate: 'provider', scope: 'global' },
  upsertProviderPluginDefault: { delegate: 'providerPluginPolicy', scope: 'global' },
  getProviderPluginDefault: { delegate: 'providerPluginPolicy', scope: 'read' },
  listProviderPluginDefaults: { delegate: 'providerPluginPolicy', scope: 'read' },
  deleteProviderPluginDefault: { delegate: 'providerPluginPolicy', scope: 'global' },
  upsertProjectProviderPluginOverride: {
    delegate: 'providerPluginPolicy',
    scope: projectIds(([data]) => [data.projectId]),
  },
  getProjectProviderPluginOverride: { delegate: 'providerPluginPolicy', scope: 'read' },
  listProjectProviderPluginOverrides: { delegate: 'providerPluginPolicy', scope: 'read' },
  deleteProjectProviderPluginOverride: {
    delegate: 'providerPluginPolicy',
    scope: projectIds(([projectId]) => [projectId]),
  },
  getProviderEnvForProject: { delegate: 'provider', scope: 'read' },
  listEnvScopesByProviderIds: { delegate: 'provider', scope: 'read' },
  // Home owns provider env scopes, also for memberships of remote-owned or frozen projects.
  updateProviderWithScopes: { delegate: 'provider', scope: 'global' },
  applyHomeProviderSettings: {
    delegate: 'provider',
    scope: 'exempt',
    reason:
      'Home owns provider settings; the VM mirrors them also while a handoff freezes a project.',
  },
  listProviderSettingsSources: { delegate: 'provider', scope: 'read' },
  readProviderSettingsFingerprint: { delegate: 'provider', scope: 'read' },
  getProviderMcpMetadata: { delegate: 'provider', scope: 'read' },
  updateProviderMcpMetadata: { delegate: 'provider', scope: 'global' },
  getSourceProjectEnabled: { delegate: 'skillSource', scope: 'read' },
  setSourceProjectEnabled: {
    delegate: 'skillSource',
    scope: 'exempt',
    reason: 'The host mirrors home switches even while a handoff freezes it.',
  },
  listSourceProjectEnabled: { delegate: 'skillSource', scope: 'read' },
  listCommunitySkillSources: { delegate: 'skillSource', scope: 'read' },
  getCommunitySkillSource: { delegate: 'skillSource', scope: 'read' },
  getCommunitySkillSourceByName: { delegate: 'skillSource', scope: 'read' },
  createCommunitySkillSource: { delegate: 'skillSource', scope: 'global' },
  deleteCommunitySkillSource: { delegate: 'skillSource', scope: 'global' },
  listLocalSkillSources: { delegate: 'skillSource', scope: 'read' },
  getLocalSkillSource: { delegate: 'skillSource', scope: 'read' },
  getLocalSkillSourceByName: { delegate: 'skillSource', scope: 'read' },
  createLocalSkillSource: { delegate: 'skillSource', scope: 'global' },
  deleteLocalSkillSource: { delegate: 'skillSource', scope: 'global' },
  createAgentProfile: { delegate: 'agentProfile', scope: projectIds(([data]) => [data.projectId]) },
  getAgentProfile: { delegate: 'agentProfile', scope: 'read' },
  listAgentProfiles: { delegate: 'agentProfile', scope: 'read' },
  updateAgentProfile: {
    delegate: 'agentProfile',
    scope: combineScopes(
      ownedBy('profile'),
      projectIds(([, data]) => [data.projectId]),
    ),
  },
  deleteAgentProfile: { delegate: 'agentProfile', scope: ownedBy('profile') },
  setAgentProfilePrompts: { delegate: 'agentProfile', scope: ownedBy('profile') },
  getAgentProfilePrompts: { delegate: 'agentProfile', scope: 'read' },
  getAgentProfileWithPrompts: { delegate: 'agentProfile', scope: 'read' },
  listAgentProfilesWithPrompts: { delegate: 'agentProfile', scope: 'read' },
  createProfileProviderConfig: {
    delegate: 'profileProviderConfig',
    scope: entityProjects('profile', ([data]) => [data.profileId]),
  },
  createIfMissing: {
    delegate: 'profileProviderConfig',
    scope: entityProjects('profile', ([data]) => [data.profileId]),
  },
  getProfileProviderConfig: { delegate: 'profileProviderConfig', scope: 'read' },
  listProfileProviderConfigsByProfile: { delegate: 'profileProviderConfig', scope: 'read' },
  listProfileProviderConfigsByIds: { delegate: 'profileProviderConfig', scope: 'read' },
  listAllProfileProviderConfigs: { delegate: 'profileProviderConfig', scope: 'read' },
  updateProfileProviderConfig: {
    delegate: 'profileProviderConfig',
    scope: ownedBy('profileConfig'),
  },
  deleteProfileProviderConfig: {
    delegate: 'profileProviderConfig',
    scope: ownedBy('profileConfig'),
  },
  reorderProfileProviderConfigs: {
    delegate: 'profileProviderConfig',
    scope: combineScopes(
      ownedBy('profile'),
      entityProjects('profileConfig', ([, configIds]) => configIds),
    ),
  },
  createAgent: { delegate: 'agent', scope: projectIds(([data]) => [data.projectId]) },
  getAgent: { delegate: 'agent', scope: 'read' },
  listAgents: { delegate: 'agent', scope: 'read' },
  listProjectAgentRoster: { delegate: 'agent', scope: 'read' },
  listProjectOwners: { delegate: 'agent', scope: 'read' },
  hasAgentName: { delegate: 'agent', scope: 'read' },
  getAgentByName: { delegate: 'agent', scope: 'read' },
  updateAgent: {
    delegate: 'agent',
    scope: combineScopes(
      ownedBy('agent'),
      projectIds(([, data]) => [data.projectId]),
    ),
  },
  updateAgentReportingWrites: {
    delegate: 'agent',
    scope: combineScopes(
      ownedBy('agent'),
      projectIds(([, data]) => [data.projectId]),
    ),
  },
  deleteAgent: { delegate: 'agent', scope: ownedBy('agent') },
  disableAgent: { delegate: 'agent', scope: ownedBy('agent') },
  enableAgent: { delegate: 'agent', scope: ownedBy('agent') },
  isAgentDisabled: { delegate: 'agent', scope: 'read' },
  createRecord: { delegate: 'record', scope: entityProjects('epic', ([data]) => [data.epicId]) },
  getRecord: { delegate: 'record', scope: 'read' },
  listRecords: { delegate: 'record', scope: 'read' },
  updateRecord: { delegate: 'record', scope: ownedBy('record') },
  deleteRecord: { delegate: 'record', scope: ownedBy('record') },
  listWatchers: { delegate: 'watcher', scope: 'read' },
  getWatcher: { delegate: 'watcher', scope: 'read' },
  createWatcher: { delegate: 'watcher', scope: projectIds(([data]) => [data.projectId]) },
  updateWatcher: { delegate: 'watcher', scope: ownedBy('watcher') },
  deleteWatcher: { delegate: 'watcher', scope: ownedBy('watcher') },
  listEnabledWatchers: { delegate: 'watcher', scope: 'read' },
  listSubscribers: { delegate: 'subscriber', scope: 'read' },
  getSubscriber: { delegate: 'subscriber', scope: 'read' },
  createSubscriber: { delegate: 'subscriber', scope: projectIds(([data]) => [data.projectId]) },
  updateSubscriber: { delegate: 'subscriber', scope: ownedBy('subscriber') },
  deleteSubscriber: { delegate: 'subscriber', scope: ownedBy('subscriber') },
  findSubscribersByEventName: { delegate: 'subscriber', scope: 'read' },
  getProjectByRootPath: { delegate: 'project', scope: 'read' },
  findProjectContainingPath: { delegate: 'project', scope: 'read' },
  createGuest: {
    delegate: 'guest',
    scope: combineScopes(
      projectIds(([data]) => [data.projectId]),
      entityProjects('guest', ([, , replace]) => [replace?.guest.id]),
    ),
  },
  createTrack: { delegate: 'track', scope: projectIds(([data]) => [data.projectId]) },
  reserveTrackFork: { delegate: 'track', scope: projectIds(([request]) => [request.projectId]) },
  findTrackFork: { delegate: 'track', scope: 'read' },
  isForkTrack: { delegate: 'track', scope: 'read' },
  getTrack: { delegate: 'track', scope: 'read' },
  getTrackBySlug: { delegate: 'track', scope: 'read' },
  ensureAnalyticsTrackingStartedAt: { delegate: 'workEvent', scope: 'global' },
  listWorkRoots: { delegate: 'workEvent', scope: 'read' },
  listGatePhases: { delegate: 'workEvent', scope: 'read' },
  listRemediationCreations: { delegate: 'workEvent', scope: 'read' },
  listWorkHistory: { delegate: 'workEvent', scope: 'read' },
  getWorkCoverage: { delegate: 'workEvent', scope: 'read' },
  listTracks: { delegate: 'track', scope: 'read' },
  updateTrack: { delegate: 'track', scope: ownedBy('track') },
  deleteTrack: { delegate: 'track', scope: ownedBy('track') },
  listTrackSessions: { delegate: 'track', scope: 'read' },
  createWorktree: { delegate: 'worktree', scope: projectIds(([data]) => [data.projectId]) },
  createWorktreeAtomicCapped: {
    delegate: 'worktree',
    scope: projectIds(([data]) => [data.projectId]),
  },
  getWorktree: { delegate: 'worktree', scope: 'read' },
  getWorktreeByName: { delegate: 'worktree', scope: 'read' },
  findTrackWorktreeByPath: { delegate: 'worktree', scope: 'read' },
  listWorktrees: { delegate: 'worktree', scope: 'read' },
  deleteWorktree: { delegate: 'worktree', scope: ownedBy('worktree') },
  deleteReleasedTrackWorktree: {
    delegate: 'worktree',
    scope: 'exempt',
    reason:
      'Handoff releases machine-local track rows during the project freeze. The delegate checks ownership.',
  },
  getGuest: { delegate: 'guest', scope: 'read' },
  getGuestRegistration: { delegate: 'guest', scope: 'read' },
  applyGuestHealth: {
    delegate: 'guest',
    scope: entityProjects('guest', ([expected]) => [expected.guest.id]),
  },
  getGuestByName: { delegate: 'guest', scope: 'read' },
  getGuestByTmuxSessionId: { delegate: 'guest', scope: 'read' },
  getGuestsByIdPrefix: { delegate: 'guest', scope: 'read' },
  listGuests: { delegate: 'guest', scope: 'read' },
  listAllGuests: { delegate: 'guest', scope: 'read' },
  deleteGuest: { delegate: 'guest', scope: ownedBy('guest') },
  updateGuestLastSeen: { delegate: 'guest', scope: ownedBy('guest') },
  createReview: { delegate: 'review', scope: projectIds(([data]) => [data.projectId]) },
  getReview: { delegate: 'review', scope: 'read' },
  getActiveReview: { delegate: 'review', scope: 'read' },
  updateReview: { delegate: 'review', scope: ownedBy('review') },
  deleteReview: { delegate: 'review', scope: ownedBy('review') },
  listReviews: { delegate: 'review', scope: 'read' },
  createReviewComment: {
    delegate: 'review',
    scope: combineScopes(
      entityProjects('review', ([data]) => [data.reviewId]),
      entityProjects('agent', ([, agentIds]) => agentIds ?? []),
    ),
  },
  getReviewComment: { delegate: 'review', scope: 'read' },
  updateReviewComment: { delegate: 'review', scope: ownedBy('reviewComment') },
  listReviewComments: { delegate: 'review', scope: 'read' },
  addReviewCommentTargets: {
    delegate: 'review',
    scope: combineScopes(
      ownedBy('reviewComment'),
      entityProjects('agent', ([, agentIds]) => agentIds),
    ),
  },
  getReviewCommentTargets: { delegate: 'review', scope: 'read' },
  deleteReviewComment: { delegate: 'review', scope: ownedBy('reviewComment') },
  deleteNonResolvedComments: { delegate: 'review', scope: ownedBy('review') },
  createScheduledEpic: {
    delegate: 'scheduledEpic',
    scope: projectIds(([data]) => [data.projectId]),
  },
  getScheduledEpic: { delegate: 'scheduledEpic', scope: 'read' },
  listScheduledEpics: { delegate: 'scheduledEpic', scope: 'read' },
  updateScheduledEpic: { delegate: 'scheduledEpic', scope: ownedBy('schedule') },
  deleteScheduledEpic: { delegate: 'scheduledEpic', scope: ownedBy('schedule') },
  updateScheduledEpicRuntimeState: { delegate: 'scheduledEpic', scope: ownedBy('schedule') },
  advanceScheduledEpicCursor: { delegate: 'scheduledEpic', scope: ownedBy('schedule') },
  listDueScheduledEpics: { delegate: 'scheduledEpic', scope: 'read' },
  createScheduledEpicRun: {
    delegate: 'scheduledEpic',
    scope: entityProjects('schedule', ([data]) => [data.scheduleId]),
  },
  getScheduledEpicRun: { delegate: 'scheduledEpic', scope: 'read' },
  listScheduledEpicRuns: { delegate: 'scheduledEpic', scope: 'read' },
  updateScheduledEpicRun: { delegate: 'scheduledEpic', scope: ownedBy('scheduledRun') },
  claimScheduledEpicRun: { delegate: 'scheduledEpic', scope: ownedBy('scheduledRun') },
  getRunningForkTrackSession: { delegate: 'session', scope: 'read' },
  parkSessionsFromAgents: {
    delegate: 'session',
    scope: entityProjects('agent', ([agentIds]) => agentIds),
  },
  applySessionPlan: {
    delegate: 'session',
    scope: combineScopes(
      entityProjects('session', ([toReassign, toDelete, familyGroups = []]) => [
        ...toReassign.map((entry) => entry.sessionId),
        ...toDelete,
        ...familyGroups.flatMap((group) => group.sessionIds),
      ]),
      entityProjects('agent', ([toReassign]) => toReassign.map((entry) => entry.newAgentId)),
      projectIds(([, , familyGroups = []]) => familyGroups.map((group) => group.projectId)),
    ),
  },
  replaceIntegrationConnection: {
    delegate: 'integration',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
  getIntegrationConnection: { delegate: 'integration', scope: 'read' },
  getIntegrationConnectionById: { delegate: 'integration', scope: 'read' },
  assignUnassignedIntegrationConnection: {
    delegate: 'integration',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
  listIntegrationConnectionsByLegacySourceConnectionId: { delegate: 'integration', scope: 'read' },
  listIntegrationConnections: { delegate: 'integration', scope: 'read' },
  replaceDeliveredIntegrationConnections: {
    delegate: 'integration',
    scope: 'exempt',
    reason: 'Home delivers the connections of its projects to a claimed VM.',
  },
  readExternalLinkSyncState: { delegate: 'integration', scope: 'read' },
  listOrdinaryExternalTaskLinkRows: { delegate: 'integration', scope: 'read' },
  listExternalLinkReceiptIds: { delegate: 'integration', scope: 'read' },
  assertExternalLinkReleaseAllowed: { delegate: 'integration', scope: 'read' },
  beginExternalLinkRelease: {
    delegate: 'integration',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
  closeExternalLinkReleaseAttempt: {
    delegate: 'integration',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
  getIntegrationConnectionCredentials: { delegate: 'integration', scope: 'read' },
  getIntegrationConnectionCredentialsById: { delegate: 'integration', scope: 'read' },
  migrateIntegrationCredentialsToVault: {
    delegate: 'integration',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
  disconnectIntegrationConnection: {
    delegate: 'integration',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
  disconnectIntegrationConnectionById: {
    delegate: 'integration',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
  disconnectUnassignedIntegrationConnection: {
    delegate: 'integration',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
  updateIntegrationConnectionSyncSetting: {
    delegate: 'integration',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
  updateIntegrationConnectionSyncSettingById: {
    delegate: 'integration',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
  createExternalTaskLink: {
    delegate: 'integration',
    scope: entityProjects('epic', ([data]) => [data.epicId]),
  },
  setEpicExternalTaskLink: { delegate: 'integration', scope: ownedBy('epic') },
  deleteExternalTaskLink: { delegate: 'integration', scope: ownedBy('epic') },
  listProjectionIdsReleasedByEpicLinkChange: { delegate: 'integration', scope: 'read' },
  updateLinkedEpic: {
    delegate: 'integration',
    scope: combineScopes(
      entityProjects('epic', ([input]) => [input.epicId]),
      projectIds(([input]) => [input.data.projectId]),
    ),
  },
  importHostedExternalTask: {
    delegate: 'integration',
    scope: projectIds(([data]) => [data.epic.projectId]),
  },
  createEpicWithExternalTaskLink: {
    delegate: 'integration',
    scope: projectIds(([data]) => [data.epic.projectId]),
  },
  findExternalTaskLink: { delegate: 'integration', scope: 'read' },
  listExternalTaskLinksByRemoteScope: { delegate: 'integration', scope: 'read' },
  listExternalTaskLinksByRemoteTask: { delegate: 'integration', scope: 'read' },
  listExternalTaskLinksForEpic: { delegate: 'integration', scope: 'read' },
  listExternalTaskLinksForEpics: { delegate: 'integration', scope: 'read' },
  createExternalManagedSubtaskLink: {
    delegate: 'externalManagedSubtask',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
  getExternalManagedSubtaskLink: { delegate: 'externalManagedSubtask', scope: 'read' },
  listExternalManagedSubtaskLinksByProvider: { delegate: 'externalManagedSubtask', scope: 'read' },
  listExternalManagedSubtaskLinksByConnection: {
    delegate: 'externalManagedSubtask',
    scope: 'read',
  },
  listExternalManagedSubtaskLinksForEpicSnapshot: {
    delegate: 'externalManagedSubtask',
    scope: 'read',
  },
  listExternalManagedSubtaskLinksByParentSourceLink: {
    delegate: 'externalManagedSubtask',
    scope: 'read',
  },
  updateExternalManagedSubtaskLink: {
    delegate: 'externalManagedSubtask',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
  transitionExternalManagedSubtaskLink: {
    delegate: 'externalManagedSubtask',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
  findRecognizedManagedSubtask: { delegate: 'externalManagedSubtask', scope: 'read' },
  confirmExternalManagedSubtaskLink: {
    delegate: 'externalManagedSubtask',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
  removeExternalManagedSubtaskLink: {
    delegate: 'externalManagedSubtask',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
  getExternalEstimateLogState: { delegate: 'externalEstimateLog', scope: 'read' },
  getExternalEstimateLogDailyCheckpoint: { delegate: 'externalEstimateLog', scope: 'read' },
  listExternalEstimateLogStatesByRemoteTask: { delegate: 'externalEstimateLog', scope: 'read' },
  findUnassignedExternalEstimateLogCheckpoint: { delegate: 'externalEstimateLog', scope: 'read' },
  assignUnassignedExternalEstimateLogCheckpoint: {
    delegate: 'externalEstimateLog',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
  listExternalEstimateLoggedMinutes: { delegate: 'externalEstimateLog', scope: 'read' },
  setExternalEstimateLoggedMinutes: {
    delegate: 'externalEstimateLog',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
  prepareExternalEstimateLogOperation: {
    delegate: 'externalEstimateLog',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
  markExternalEstimateLogOperationOutcomeUnknown: {
    delegate: 'externalEstimateLog',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
  confirmExternalEstimateLogOperation: {
    delegate: 'externalEstimateLog',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
  clearExternalEstimateLogOperation: {
    delegate: 'externalEstimateLog',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
  storeExternalEstimateLogResolution: {
    delegate: 'externalEstimateLog',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
  applyExternalEstimateLogResolution: {
    delegate: 'externalEstimateLog',
    scope: 'exempt',
    reason: HOME_OWNED_INTEGRATION_REASON,
  },
} as const satisfies Omit<StorageRoutes, SynchronousStorageMethod>;

export const STORAGE_ROUTES = {
  ...STANDARD_STORAGE_ROUTES,
  firstGateEventAt: { delegate: 'gateEvent', synchronous: true, scope: 'read' },
  listGateEvents: { delegate: 'gateEvent', synchronous: true, scope: 'read' },
  listGateEventsByPhase: { delegate: 'gateEvent', synchronous: true, scope: 'read' },
  listGateEventsByEpic: { delegate: 'gateEvent', synchronous: true, scope: 'read' },
  listGateEventsByRequest: { delegate: 'gateEvent', synchronous: true, scope: 'read' },
  getGateRequestByRef: { delegate: 'gateEvent', synchronous: true, scope: 'read' },
  appendGateFindingInTransaction: {
    delegate: 'gateEvent',
    synchronous: true,
    scope: projectIds(([data]) => [data.projectId]),
  },
  appendGateReplyInTransaction: {
    delegate: 'gateEvent',
    synchronous: true,
    scope: projectIds(([data]) => [data.projectId]),
  },
  appendGateDeliveryInTransaction: {
    delegate: 'gateEvent',
    synchronous: true,
    scope: projectIds(([data]) => [data.projectId]),
  },
  appendGateAttemptInTransaction: {
    delegate: 'gateEvent',
    synchronous: true,
    scope: projectIds(([data]) => [data.projectId]),
  },
  appendGateRequestInTransaction: {
    delegate: 'gateEvent',
    synchronous: true,
    scope: projectIds(([data]) => [data.projectId]),
  },
  createProjectShellInTransaction: {
    ...STANDARD_STORAGE_ROUTES.createProjectShell,
    synchronous: true,
  },
  createStatusInTransaction: { ...STANDARD_STORAGE_ROUTES.createStatus, synchronous: true },
  updateStatusInTransaction: { ...STANDARD_STORAGE_ROUTES.updateStatus, synchronous: true },
  deleteStatusInTransaction: { ...STANDARD_STORAGE_ROUTES.deleteStatus, synchronous: true },
  updateEpicsStatusInTransaction: {
    ...STANDARD_STORAGE_ROUTES.updateEpicsStatus,
    synchronous: true,
  },
  createEpicInTransaction: {
    delegate: 'epic',
    scope: projectIds(([data]) => [data.projectId]),
    synchronous: true,
  },
  updateEpicInTransaction: { ...STANDARD_STORAGE_ROUTES.updateEpic, synchronous: true },
  getWorkspaceEpicsByIdPrefixSync: {
    ...STANDARD_STORAGE_ROUTES.getWorkspaceEpicsByIdPrefix,
    synchronous: true,
  },
  setEpicRelationInTransaction: {
    ...STANDARD_STORAGE_ROUTES.setEpicRelation,
    synchronous: true,
  },
  findExternalTaskLinkSync: { ...STANDARD_STORAGE_ROUTES.findExternalTaskLink, synchronous: true },
  createRemoteProjectExternalTaskLinkInTransaction: {
    delegate: 'integration',
    scope: 'exempt',
    reason: 'Home maintains external task links for remote-owned projects.',
    synchronous: true,
  },
  setEpicExternalTaskLinkInTransaction: {
    ...STANDARD_STORAGE_ROUTES.setEpicExternalTaskLink,
    synchronous: true,
  },
  deleteExternalTaskLinkInTransaction: {
    ...STANDARD_STORAGE_ROUTES.deleteExternalTaskLink,
    synchronous: true,
  },
  createPromptInTransaction: { ...STANDARD_STORAGE_ROUTES.createPrompt, synchronous: true },
  createPromptFromSnapshotInTransaction: {
    ...STANDARD_STORAGE_ROUTES.createPromptFromSnapshot,
    synchronous: true,
  },
  deletePromptInTransaction: { ...STANDARD_STORAGE_ROUTES.deletePrompt, synchronous: true },
  createAgentProfileInTransaction: {
    ...STANDARD_STORAGE_ROUTES.createAgentProfile,
    synchronous: true,
  },
  deleteAgentProfileInTransaction: {
    ...STANDARD_STORAGE_ROUTES.deleteAgentProfile,
    synchronous: true,
  },
  parkAgentProfilesInTransaction: {
    delegate: 'agentProfile',
    scope: projectIds(([projectId]) => [projectId]),
    synchronous: true,
  },
  createProfileProviderConfigInTransaction: {
    ...STANDARD_STORAGE_ROUTES.createProfileProviderConfig,
    synchronous: true,
  },
  createAgentInTransaction: { ...STANDARD_STORAGE_ROUTES.createAgent, synchronous: true },
  updateAgentInTransaction: { ...STANDARD_STORAGE_ROUTES.updateAgent, synchronous: true },
  deleteAgentInTransaction: { ...STANDARD_STORAGE_ROUTES.deleteAgent, synchronous: true },
  createWatcherInTransaction: { ...STANDARD_STORAGE_ROUTES.createWatcher, synchronous: true },
  updateWatcherInTransaction: { ...STANDARD_STORAGE_ROUTES.updateWatcher, synchronous: true },
  deleteWatcherInTransaction: { ...STANDARD_STORAGE_ROUTES.deleteWatcher, synchronous: true },
  createSubscriberInTransaction: { ...STANDARD_STORAGE_ROUTES.createSubscriber, synchronous: true },
  deleteSubscriberInTransaction: { ...STANDARD_STORAGE_ROUTES.deleteSubscriber, synchronous: true },
  createScheduledEpicInTransaction: {
    ...STANDARD_STORAGE_ROUTES.createScheduledEpic,
    synchronous: true,
  },
  updateScheduledEpicInTransaction: {
    ...STANDARD_STORAGE_ROUTES.updateScheduledEpic,
    synchronous: true,
  },
  deleteScheduledEpicInTransaction: {
    ...STANDARD_STORAGE_ROUTES.deleteScheduledEpic,
    synchronous: true,
  },
  parkSessionsFromAgentsInTransaction: {
    ...STANDARD_STORAGE_ROUTES.parkSessionsFromAgents,
    synchronous: true,
  },
  applySessionPlanInTransaction: { ...STANDARD_STORAGE_ROUTES.applySessionPlan, synchronous: true },
  getStatusSync: { ...STANDARD_STORAGE_ROUTES.getStatus, synchronous: true },
  listStatusesSync: { ...STANDARD_STORAGE_ROUTES.listStatuses, synchronous: true },
  getEpicSync: { ...STANDARD_STORAGE_ROUTES.getEpic, synchronous: true },
  listEpicsSync: { ...STANDARD_STORAGE_ROUTES.listEpics, synchronous: true },
  listPromptsSync: { ...STANDARD_STORAGE_ROUTES.listPrompts, synchronous: true },
  listProvidersSync: { ...STANDARD_STORAGE_ROUTES.listProviders, synchronous: true },
  listVaultFamilyAccessSync: {
    ...STANDARD_STORAGE_ROUTES.listVaultFamilyAccess,
    synchronous: true,
  },
  setVaultFamilyAccessInTransaction: {
    ...STANDARD_STORAGE_ROUTES.setVaultFamilyAccess,
    synchronous: true,
  },
  getAgentProfileSync: { ...STANDARD_STORAGE_ROUTES.getAgentProfile, synchronous: true },
  listAgentProfilesSync: { ...STANDARD_STORAGE_ROUTES.listAgentProfiles, synchronous: true },
  listProjectProfilePromptLinksSync: { delegate: 'agentProfile', scope: 'read', synchronous: true },
  getProfileProviderConfigSync: {
    ...STANDARD_STORAGE_ROUTES.getProfileProviderConfig,
    synchronous: true,
  },
  listProfileProviderConfigsByProfileSync: {
    ...STANDARD_STORAGE_ROUTES.listProfileProviderConfigsByProfile,
    synchronous: true,
  },
  listProfileProviderConfigsByIdsSync: {
    ...STANDARD_STORAGE_ROUTES.listProfileProviderConfigsByIds,
    synchronous: true,
  },
  getAgentSync: { ...STANDARD_STORAGE_ROUTES.getAgent, synchronous: true },
  getProviderSync: { ...STANDARD_STORAGE_ROUTES.getProvider, synchronous: true },
  assertProjectDeletable: { delegate: 'project', scope: 'read', synchronous: true },
  listAgentsSync: { ...STANDARD_STORAGE_ROUTES.listAgents, synchronous: true },
  listTracksSync: { ...STANDARD_STORAGE_ROUTES.listTracks, synchronous: true },
  updateTrackInTransaction: { ...STANDARD_STORAGE_ROUTES.updateTrack, synchronous: true },
  activateTrackInTransaction: { delegate: 'track', scope: ownedBy('track'), synchronous: true },
  bindTrackForkChildInTransaction: {
    delegate: 'track',
    scope: ownedBy('track'),
    synchronous: true,
  },
  deleteTrackStackInTransaction: { delegate: 'track', scope: ownedBy('track'), synchronous: true },
  getWatcherSync: { ...STANDARD_STORAGE_ROUTES.getWatcher, synchronous: true },
  listWatchersSync: { ...STANDARD_STORAGE_ROUTES.listWatchers, synchronous: true },
  listSubscribersSync: { ...STANDARD_STORAGE_ROUTES.listSubscribers, synchronous: true },
  getScheduledEpicSync: { ...STANDARD_STORAGE_ROUTES.getScheduledEpic, synchronous: true },
  listScheduledEpicsSync: { ...STANDARD_STORAGE_ROUTES.listScheduledEpics, synchronous: true },
  listProjectOpenScheduledEpicRunsSync: {
    delegate: 'scheduledEpic',
    scope: 'read',
    synchronous: true,
  },
} as const satisfies StorageRoutes;
