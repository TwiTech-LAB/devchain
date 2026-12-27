import type {
  GateEvent,
  GateRequest,
  GateAttempt,
  GateDelivery,
  GateReply,
  GateFinding,
} from '../models/gate-event';
import type {
  WorkRoot,
  WorkHistoryRow,
  WorkCoverageGroup,
  RemediationCreation,
} from '../models/work-event';
import type {
  ProjectReplicaAttachTables,
  ProjectReplicaIdSets,
  ProjectReplicaRow,
  ProjectReplicaV1,
  ReplicaExternalTaskLinkRow,
  ReplicaInstanceSettings,
} from '@devchain/shared';
import type { FeatureFlagConfig } from '../../../common/config/feature-flags';
import type { IntegrationManagedSubtaskRemovedEventPayload } from '../../events/catalog/integration.managed_subtask.removed';
import type { PreparedEvent } from '../../events/services/durable-event-registry.service';
import type { SynchronousTransactionCallback } from '../db/transaction-runner';
import type { TrackScope } from '../models/track-scope';
import {
  Project,
  CreateProject,
  UpdateProject,
  ProjectWorkspace,
  DeleteProjectWorkspaceResult,
  Remote,
  CreateRemote,
  VmProviderConnection,
  CreateVmProviderConnection,
  VaultStoreMigrationResult,
  RemoteProjectBinding,
  UpdateRemoteProjectBinding,
  RemoteOperation,
  CreateRemoteOperation,
  UpdateRemoteOperation,
  RemoteOperationState,
  RemoteOperationKind,
  Status,
  CreateStatus,
  UpdateStatus,
  Epic,
  CreateEpic,
  UpdateEpic,
  Prompt,
  CreatePrompt,
  UpdatePrompt,
  Tag,
  CreateTag,
  UpdateTag,
  Provider,
  CreateProvider,
  ProviderModel,
  CreateProviderModel,
  ProviderEffort,
  CreateProviderEffort,
  UpdateProvider,
  ProviderMcpMetadata,
  UpdateProviderMcpMetadata,
  ProviderPluginDefault,
  ProjectProviderPluginOverride,
  UpsertProviderPluginDefault,
  UpsertProjectProviderPluginOverride,
  EnvScopesMap,
  AgentProfile,
  CreateAgentProfile,
  UpdateAgentProfile,
  ProfileProviderConfig,
  CreateProfileProviderConfig,
  UpdateProfileProviderConfig,
  Agent,
  CreateAgent,
  UpdateAgent,
  EpicRecord,
  CreateEpicRecord,
  UpdateEpicRecord,
  EpicComment,
  CreateEpicComment,
  Guest,
  CreateGuest,
  Track,
  TrackForkRequest,
  TrackForkCheckout,
  TrackForkState,
  ActivateTrack,
  CreateTrack,
  UpdateTrack,
  Worktree,
  CreateWorktree,
  Watcher,
  CreateWatcher,
  UpdateWatcher,
  Subscriber,
  CreateSubscriber,
  UpdateSubscriber,
  Review,
  CreateReview,
  UpdateReview,
  ReviewComment,
  ReviewCommentEnriched,
  CreateReviewComment,
  UpdateReviewComment,
  ReviewCommentTarget,
  ReviewStatus,
  ReviewCommentStatus,
  CommunitySkillSource,
  CreateCommunitySkillSource,
  LocalSkillSource,
  CreateLocalSkillSource,
  ScheduledEpic,
  CreateScheduledEpic,
  UpdateScheduledEpic,
  UpdateScheduledEpicRuntimeState,
  ScheduledEpicRun,
  CreateScheduledEpicRun,
  UpdateScheduledEpicRun,
  ScheduledEpicRunStatus,
  CreateExternalTaskLink,
  ExternalTaskLink,
  ExternalTaskLinkChangeResult,
  ExternalTaskLinkInput,
  ExternalTaskLinkWriteOptions,
  ImportHostedExternalTask,
  ImportHostedExternalTaskResult,
  DeliveredIntegrationConnection,
  IntegrationConnection,
  IntegrationConnectionLookup,
  IntegrationCredentials,
  IntegrationProvider,
  ReplaceIntegrationConnection,
  CreateEpicWithExternalTaskLink,
  CreateEpicWithExternalTaskLinkResult,
  CreateExternalManagedSubtaskLink,
  UpdateExternalManagedSubtaskLink,
  ExternalManagedSubtaskLink,
  ConfirmExternalManagedSubtaskLink,
  ConfirmExternalManagedSubtaskLinkResult,
  EpicRelationCandidate,
  EpicRelationListItem,
  EpicRelationSummary,
  EpicRelationWriteContext,
  SetEpicRelationResult,
  DeleteEpicRelationResult,
  SetEpicRelation,
  AssignUnassignedExternalEstimateLogCheckpoint,
  ExternalEstimateLoggedMinutesEntry,
  ExternalEstimateLogDailyCheckpoint,
  ExternalEstimateLogIdentity,
  ExternalEstimateLogOperationMutation,
  ExternalEstimateLogState,
  PrepareExternalEstimateLogOperation,
  SetExternalEstimateLoggedMinutes,
  StoreExternalEstimateLogResolution,
  CreateProviderAuthEntry,
  ProviderAuthEntry,
  ProviderAuthLoginRefresh,
  ProviderAuthPayload,
  ProviderAuthRefreshOutcome,
  CreateVaultKeySlot,
  VaultKeySlot,
  CreateVaultEntry,
  UpdateVaultEntry,
  VaultEntry,
  VaultAccessDecision,
  VaultEntryGrant,
  VaultFamilyAccess,
  VaultGrant,
  VaultGrantAccess,
  VaultProjectGrantChange,
  VaultResolvedEntry,
  VaultSnapshot,
  VaultUseFamilyApproval,
  Team,
} from '../models/domain.models';
import type {
  ManagedSubtaskEvent,
  ManagedSubtaskFence,
  ManagedSubtaskPlainUpdate,
} from '../models/managed-subtask-state';

export type VerifyIntegrationCredentials = (credentials: IntegrationCredentials) => Promise<void>;

export type ManagedSubtaskRemovalEventFactory = (
  scope: IntegrationManagedSubtaskRemovedEventPayload,
) => PreparedEvent<'integration.managed_subtask.removed'>;

export interface ListOptions {
  limit?: number;
  offset?: number;
  orderBy?: string;
  orderDirection?: 'asc' | 'desc';
}

export interface ProjectListOptions extends ListOptions {
  projectIds?: readonly string[];
  workspaceId?: string;
}

export type ProgressProjectListOptions = Pick<
  ProjectListOptions,
  'workspaceId' | 'limit' | 'offset'
> & {
  projectIds?: readonly string[];
  countOnly?: boolean;
};

export interface ProgressProjectList extends ListResult<Pick<Project, 'id' | 'name'>> {
  roster: string;
}

export type ProjectStatusSummary = Pick<Status, 'id' | 'label' | 'position'> & {
  hidden: boolean;
};

export interface ProjectStatusProgress extends ProjectStatusSummary {
  projectId: string;
  topLevel: number;
  subEpics: number;
  latestEpicUpdateAt: string | null;
}

export type TrackEpicSummary = Pick<Epic, 'id' | 'trackId' | 'title' | 'statusId' | 'agentId'> & {
  statusLabel: string;
  statusColor: string;
  statusPosition: number;
  doneChildren: number;
  totalChildren: number;
};

export type RecentProjectEpic = Pick<
  Epic,
  'id' | 'trackId' | 'parentId' | 'title' | 'statusId' | 'agentId' | 'updatedAt'
> & {
  statusLabel: string;
  agentName: string | null;
};

export type AgentCurrentEpic = Pick<
  RecentProjectEpic,
  'id' | 'title' | 'statusLabel' | 'updatedAt'
> & {
  agentId: string;
};

export type ProjectAgentRosterEntry = Pick<
  Agent,
  'id' | 'projectId' | 'trackId' | 'name' | 'description' | 'isProjectOwner' | 'disabled'
>;

export interface ListResult<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}

export interface ProfileListOptions extends ListOptions {
  // When provided, filters profiles to a specific project.
  // When null, lists only global profiles (if any).
  // When undefined, lists across all projects (back-compat for admin/provider checks).
  projectId?: string | null;
}

export interface PromptListFilters {
  projectId?: string | null;
  q?: string;
  limit?: number;
  offset?: number;
}

/**
 * Prompt summary with content preview (for list operations).
 * Used in autocomplete and list results where full content is not needed.
 */
export interface PromptSummary {
  id: string;
  projectId: string | null;
  title: string;
  contentPreview: string;
  version: number;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export type EpicListType = 'active' | 'archived' | 'all';

export interface EpicListOptions extends ListOptions {
  trackScope?: TrackScope;
}

export interface ListProjectEpicsOptions extends EpicListOptions {
  statusId?: string;
  q?: string;
  // When provided, filters by archived type:
  //  - 'active' (default): exclude items in the 'Archived' status (case-insensitive)
  //  - 'archived': include only items in the 'Archived' status
  //  - 'all': include both active and archived
  type?: EpicListType;
  /**
   * When true, excludes epics whose status has mcpHidden=true, as well as
   * all descendants of such epics (regardless of their own status).
   * Default: false (no filtering) to maintain backward compatibility with Board UI.
   * Used by MCP tools to hide epics from agent visibility.
   */
  excludeMcpHidden?: boolean;
  /**
   * When true, returns only top-level epics (where parentId IS NULL).
   * Used for hierarchical list responses where sub-epics are nested.
   * Default: false (returns all epics regardless of parent).
   */
  parentOnly?: boolean;
}

export interface ListAssignedEpicsOptions {
  agentName: string;
  agentScope: TrackScope;
  limit?: number;
  offset?: number;
  /**
   * When true, excludes epics whose status has mcpHidden=true, as well as
   * all descendants of such epics (regardless of their own status).
   * Default: false (no filtering) to maintain backward compatibility.
   */
  excludeMcpHidden?: boolean;
  /** A disabled agent's name resolves as not found. */
  excludeDisabledAgent?: boolean;
}

export interface ListSubEpicsForParentsOptions {
  trackScope?: TrackScope;
  /**
   * When true, excludes sub-epics whose status has mcpHidden=true.
   * Default: false (no filtering).
   */
  excludeMcpHidden?: boolean;
  /**
   * Archived filter type: 'active' (default), 'archived', or 'all'.
   */
  type?: EpicListType;
  /**
   * Maximum sub-epics to return per parent. Default: 50.
   */
  limitPerParent?: number;
}

export interface ListParentChildrenOptions extends EpicListOptions {
  statusId?: string;
}

export interface ListEpicRelationCandidatesOptions extends EpicRelationReadOptions, ListOptions {
  q?: string;
}

export interface EpicRelationReadOptions {
  excludeMcpHidden?: boolean;
  workspaceId?: string;
  trackScope?: Exclude<TrackScope, 'all'>;
}

export interface ListEpicRelationsOptions extends EpicRelationReadOptions, ListOptions {
  relatedEpicId?: string;
}

export type RemediationState = 'linked' | 'detached' | 'retargeted' | 'source_deleted';
/** The recorded source of a remediation and the state of its live Related route. */
export type RemediationSource = { epicId: string; taskId: string | null; state: RemediationState };
/** Project and track of one epic. */
export type EpicScope = { projectId: string; trackId: string | null };

export interface CreateEpicForProjectInput {
  kind?: Epic['kind'];
  data?: Epic['data'];
  title: string;
  trackId?: string | null;
  description?: string | null;
  tags?: string[];
  statusId?: string;
  agentId?: string | null;
  agentName?: string;
  createdBy?: string | null;
  parentId?: string | null;
  skillsRequired?: string[] | null;
}

export interface ListReviewsOptions extends ListOptions {
  status?: ReviewStatus;
  epicId?: string;
}

export interface ListReviewCommentsOptions extends ListOptions {
  status?: ReviewCommentStatus;
  filePath?: string;
  parentId?: string | null; // null for top-level only, undefined for all
}

/**
 * StorageService interface
 * Provides CRUD operations for all domain entities
 * Implementation: LocalStorage (SQLite)
 */
export interface CreateProjectWithTemplateOptions {
  projectId?: string;
}

export type ExistingProjectsEnablement =
  | { mode: 'none' }
  | { mode: 'all' }
  | { mode: 'selected'; projectIds: string[] };

export interface CreateSkillSourceOptions {
  existingProjects?: ExistingProjectsEnablement;
}

export type FactualEventFactory<TCurrent, TPrevious = never> = (
  current: TCurrent,
  previous: TPrevious,
) => PreparedEvent | null;

export interface ProjectStorage {
  createProject(data: CreateProject): Promise<Project>;
  /** Run a synchronous callback in a queued IMMEDIATE transaction or join its exact owner. */
  runInSyncTransaction<T>(fn: SynchronousTransactionCallback<T>): Promise<T>;
  runInTransactionSavepoint<T>(fn: SynchronousTransactionCallback<T>): T;
  /**
   * Insert a project row and seed enabled skill sources without default statuses.
   * Join the exact synchronous owner if one exists. Otherwise, open a queued transaction.
   * The template supplies statuses through the statuses codec.
   */
  createProjectShell(
    data: CreateProject,
    options?: CreateProjectWithTemplateOptions,
  ): Promise<Project>;
  getProject(id: string): Promise<Project>;
  findProjectByPath(path: string): Promise<Project | null>;
  listProjects(options?: ProjectListOptions): Promise<ListResult<Project>>;
  listProgressProjects(options: ProgressProjectListOptions): Promise<ProgressProjectList>;
  /**
   * True when this claimed VM recorded the project as abandoned after a forced disconnect.
   * The VM keeps the project's rows but no longer owns that copy.
   */
  isProjectAbandoned(projectId: string): Promise<boolean>;
  /**
   * Which of the IDs belong to an existing agent, epic, status, team, track, review, session or
   * guest of another project. An ID without such a row is left out.
   */
  listForeignIds(projectId: string, ids: readonly string[]): Promise<string[]>;
  /**
   * Return every project whose stored ID starts with `prefix`, matching the
   * address case-insensitively. A full UUID can be supplied and is therefore
   * treated as an exact address match. Invalid or wildcard-bearing prefixes
   * return an empty array rather than being interpreted as a pattern.
   */
  getProjectsByIdPrefix(prefix: string): Promise<Project[]>;
  updateProject(id: string, data: UpdateProject): Promise<Project>;
  deleteProject(id: string): Promise<void>;
  getProjectByRootPath(rootPath: string): Promise<Project | null>;
  findProjectContainingPath(absolutePath: string): Promise<Project | null>;
  /**
   * Return the project and its same-workspace peers in project-ID order from one SQL snapshot.
   * The caller derives the owning project from the returned rows.
   */
  getProjectWorkspaceSnapshot(projectId: string): Promise<Project[]>;
  getFeatureFlags(): FeatureFlagConfig;
}

export interface ProjectWorkspaceStorage {
  listProjectWorkspaces(): Promise<ProjectWorkspace[]>;
  getProjectWorkspace(id: string): Promise<ProjectWorkspace>;
  createProjectWorkspace(name: string): Promise<ProjectWorkspace>;
  renameProjectWorkspace(id: string, name: string): Promise<ProjectWorkspace>;
  reorderProjectWorkspaces(workspaceIds: string[]): Promise<ProjectWorkspace[]>;
  deleteProjectWorkspace(id: string, replacementId: string): Promise<DeleteProjectWorkspaceResult>;
}

/** Link state a push carries to a claimed VM besides its connections. */
export interface DeliveredLinkSync {
  /** Home's ordinary links per project; applied only to a project not seeded yet. */
  seed?: ReadonlyArray<{ projectId: string; links: readonly ReplicaExternalTaskLinkRow[] }>;
  /** Receipts home applied: deleted here. */
  ackedReceiptIds?: readonly string[];
}

export interface DeliveredIntegrationsResult {
  connections: DeliveredIntegrationConnection[];
  /** Every project this VM holds that home has seeded, after the push. */
  seededProjectIds: string[];
}

export interface ReadProjectReplicaSourceOptions {
  /** Prompts, teams, watchers, subscribers, schedules, settings, reviews, skill switches and env scopes. */
  includeConfiguration: boolean;
  /** Sessions and epic-time watermarks. */
  includeSessions: boolean;
  /** Workspace grant snapshot for a one-way attach. */
  includeWorkspaceGrants?: boolean;
  /**
   * Limits epics (with their tags and comments) to those whose row or any
   * comment changed after this ISO time, and segments to those updated after it.
   */
  changedSince?: string;
  /** Adds the complete epic, comment and segment ID sets of the projects. */
  includeIdSets?: boolean;
  /**
   * A claimed VM's ordinary links and unacknowledged link receipts, whole; read only
   * when home has seeded every requested project.
   */
  includeExternalLinks?: boolean;
}

/** A stored `provider_models` or `provider_efforts` row. */
export interface ProviderCatalogSourceRow {
  id: string;
  provider_id: string;
  name: string;
  position: number;
  created_at: string;
  updated_at: string;
}

/**
 * Raw storage rows for a replica, read in one transaction. Referenced profiles,
 * provider configs, prompts and tags are fetched by ID even when they belong to
 * another project, so the caller can decide whether they may travel.
 */
export interface ProjectReplicaSource {
  /** Host time read inside the same transaction as the rows. */
  readAt: string;
  projects: ProjectReplicaRow<'projects'>[];
  workspaces: Array<{ id: string; name: string }>;
  paired_device_workspace_grants: ProjectReplicaRow<'paired_device_workspace_grants'>[];
  authorityKids: string[];
  statuses: ProjectReplicaRow<'statuses'>[];
  tags: ProjectReplicaRow<'tags'>[];
  providers: Array<{ id: string; name: string; env: string | null; vm_owned: number }>;
  agent_profiles: ProjectReplicaRow<'agent_profiles'>[];
  profile_provider_configs: ProjectReplicaRow<'profile_provider_configs'>[];
  tracks: ProjectReplicaRow<'tracks'>[];
  agents: ProjectReplicaRow<'agents'>[];
  epics: ProjectReplicaRow<'epics'>[];
  work_events: ProjectReplicaRow<'work_events'>[];
  gate_events: ProjectReplicaRow<'gate_events'>[];
  workEventCount?: number;
  gateEventCount?: number;
  usage_runs: ProjectReplicaRow<'usage_runs'>[];
  usage_run_models: ProjectReplicaRow<'usage_run_models'>[];
  usageRunCount?: number;
  usageRunDigest?: string;
  epic_tags: ProjectReplicaRow<'epic_tags'>[];
  epic_comments: ProjectReplicaRow<'epic_comments'>[];
  /** Every relation touching a requested project's epic, with each end's project. */
  epic_relations: Array<
    ProjectReplicaRow<'epic_relations'> & { left_project_id: string; right_project_id: string }
  >;
  epic_time_segments: ProjectReplicaRow<'epic_time_segments'>[];
  prompts: ProjectReplicaRow<'prompts'>[];
  prompt_tags: ProjectReplicaRow<'prompt_tags'>[];
  agent_profile_prompts: ProjectReplicaRow<'agent_profile_prompts'>[];
  teams: ProjectReplicaRow<'teams'>[];
  team_members: ProjectReplicaRow<'team_members'>[];
  team_profiles: ProjectReplicaRow<'team_profiles'>[];
  team_profile_configs: ProjectReplicaRow<'team_profile_configs'>[];
  terminal_watchers: ProjectReplicaRow<'terminal_watchers'>[];
  automation_subscribers: ProjectReplicaRow<'automation_subscribers'>[];
  scheduled_epics: ProjectReplicaRow<'scheduled_epics'>[];
  reviews: ProjectReplicaRow<'reviews'>[];
  review_comments: ProjectReplicaRow<'review_comments'>[];
  /** All scope rows of the referenced providers, including projects outside the replica. */
  provider_env_scopes: Array<{ provider_id: string; env_key: string; project_id: string }>;
  /**
   * Instance-level provider rows of the read closure's providers: scalars,
   * catalogs and plugin defaults. They travel on attach replicas only, with
   * the provider keyed by name in the builder.
   */
  provider_settings: Array<{
    provider_id: string;
    auto_compact_threshold: number | null;
    claude_launch_settings_json: string | null;
  }>;
  provider_models: ProviderCatalogSourceRow[];
  provider_efforts: ProviderCatalogSourceRow[];
  provider_plugin_defaults: Array<{
    provider_id: string;
    plugin_id: string;
    enabled: 0 | 1;
    created_at: string;
    updated_at: string;
  }>;
  project_provider_plugin_overrides: ProjectReplicaAttachTables['project_provider_plugin_overrides'];
  sender_skill_slugs: string[];
  skill_project_disabled: ProjectReplicaAttachTables['skill_project_disabled'];
  source_project_enabled: ProjectReplicaAttachTables['source_project_enabled'];
  /**
   * Stored `settings` rows for `PROJECT_REPLICA_SETTING_KEYS`, or only for
   * `PROJECT_REPLICA_LIVE_SETTING_KEYS` without the configuration tier;
   * `value` is the raw JSON text.
   */
  settings: Array<{ key: string; value: string }>;
  /**
   * This instance's effective global agent settings (message pool, epic
   * template, skill sources, idle timeout), resolved with defaults. Read with
   * the configuration tier; only the builder's attach scope carries them.
   */
  instanceSettings: ReplicaInstanceSettings;
  sessions: ProjectReplicaRow<'sessions'>[];
  epic_time_session_watermarks: ProjectReplicaRow<'epic_time_session_watermarks'>[];
  idSets?: { epics: string[]; epic_comments: string[]; epic_time_segments: string[] };
  external_task_links?: ProjectReplicaRow<'external_task_links'>[];
  external_link_receipts?: ProjectReplicaRow<'external_link_receipts'>[];
}

/**
 * Work events are insert-only in both modes. For other tables,
 * `full` reconciles every table the payload carries: rows of the payload's
 * projects that the payload omits are deleted. `live` deletes only from the
 * tables that arrive whole on every pull (statuses, tags, profiles, provider
 * configs, agents, relations); epics, comments and segments are upsert-only.
 */
export type ProjectReplicaApplyMode = 'full' | 'live';

export interface ProjectReplicaApplySummary {
  projectId: string;
  /** Epics inserted or updated, including epics whose tags or comments changed. */
  changedEpicIds: string[];
  deletedEpicIds: string[];
  /** Existing epics whose ordinary link the apply added, removed or replaced. */
  linkChangedEpicIds: string[];
  /** Per-project rows skipped because their skill slug is not installed here. */
  skippedUnknownSkillCount: number;
}

export interface ReplicaReconciliation {
  workEventCount?: number;
  gateEventCount?: number;
  usageRunCount: number;
  usageRunDigest: string;
}

export interface ProjectReplicaStorage {
  readReplicaReconciliation(
    projectId: string,
    includeEventCounts: boolean,
  ): Promise<ReplicaReconciliation>;
  readProjectReplicaSource(
    projectIds: readonly string[],
    options: ReadProjectReplicaSourceOptions,
  ): Promise<ProjectReplicaSource>;
  /**
   * Applies a replica with its IDs in one transaction and appends the factory's
   * event for each payload project inside it. Throws `ReplicaApplyError` after
   * rolling back.
   */
  applyProjectReplica(
    replica: ProjectReplicaV1,
    mode: ProjectReplicaApplyMode,
    eventFactory: (summary: ProjectReplicaApplySummary) => PreparedEvent,
    options?: ApplyProjectReplicaStorageOptions,
  ): Promise<ProjectReplicaApplySummary[]>;
}

export interface ApplyProjectReplicaStorageOptions {
  /** Throw `ConflictError` (`PROJECT_EXISTS`) inside the transaction if a payload project exists. */
  requireNewProjects?: boolean;
  /**
   * The host's complete ID sets. In `live` mode, epics, comments and settled
   * segments of the payload projects that are not in them are deleted.
   */
  idSets?: ProjectReplicaIdSets;
  /**
   * Leave this instance's provider env values, provider catalogs, provider
   * scalars and plugin policy untouched: this instance is authoritative for
   * them (home re-snapshots and live pulls).
   */
  keepInstanceConfig?: boolean;
  /** Create missing provider rows as VM-owned while applying a pull at home. */
  createMissingProviders?: boolean;
  /**
   * Written to `projects.frozen_at` of the payload projects in the apply
   * transaction, so a project created by the apply is never committed writable.
   */
  frozenAt?: string;
  /**
   * Managed projections whose lock the caller holds. When set, an apply that would
   * release any other projection rolls back with `ProjectionLockCoverageError`.
   */
  lockedProjectionIds?: readonly string[];
}

export interface FrozenProject {
  projectId: string;
  frozenAt: string;
}

export interface ProjectHostStorage {
  /** Returns the effective freeze timestamp. Null thaws. Unknown projects throw `NotFoundError`. */
  setProjectFrozen(projectId: string, frozenAt: string): Promise<string>;
  setProjectFrozen(projectId: string, frozenAt: string | null): Promise<string | null>;
  listFrozenProjects(): Promise<FrozenProject[]>;
  /**
   * Throws `ConflictError` (`PROJECT_NOT_FROZEN`) unless the project is frozen, and
   * (`PROJECT_HAS_INTEGRATION_CONNECTIONS`) when it has a connection, unless
   * `deleteIntegrationConnections` (a claimed VM, whose rows home delivered) is set.
   */
  releaseProject(
    projectId: string,
    options?: { deleteIntegrationConnections?: boolean },
  ): Promise<void>;
  findEpicIdByIdempotencyKey(projectId: string, key: string): Promise<string | null>;
}

export interface RemoteStorage {
  readRemoteApiKey(id: string): Promise<string | null>;
  /** When it stores the key, it also deletes the pending one. */
  saveRemoteApiKey(id: string, key: string, onlyIfAbsent?: boolean): Promise<void>;
  /** The key of a reset that the VM did not confirm yet; null also when it cannot be decrypted. */
  readPendingRemoteApiKey(id: string): Promise<string | null>;
  savePendingRemoteApiKey(id: string, key: string): Promise<void>;
  createRemote(data: CreateRemote): Promise<Remote>;
  listRemoteRegistrationIdentities(): Pick<Remote, 'id' | 'name'>[];
  getOperatorPermissionDirectory(): {
    workspaces: { workspaceId: string; name: string }[];
    projects: { projectId: string; workspaceId: string; remoteId: string | null }[];
  };
  listOperatorProgressBindings(): { remoteId: string; projectId: string }[];
  listRemoteOperatorLinkRegistrations(): Pick<Remote, 'id' | 'name' | 'tlsFingerprint'>[];
  getRemote(id: string): Promise<Remote>;
  listRemotes(options?: ListOptions): Promise<ListResult<Remote>>;
  updateRemoteName(id: string, name: string): Promise<Remote>;
  updateRemoteBaseUrl(id: string, baseUrl: string | null): Promise<Remote>;
  updateRemoteVmIdentity(id: string, vmIdentity: string | null): Promise<Remote>;
  /** Stores the VM certificate (PEM), or clears it with null; refuses one that does not parse. */
  updateRemoteTlsCertificate(id: string, certificate: string | null): Promise<Remote>;
  createVmProviderConnection(data: CreateVmProviderConnection): Promise<VmProviderConnection>;
  listVmProviderConnections(): Promise<VmProviderConnection[]>;
  getVmProviderConnection(id: string): Promise<VmProviderConnection>;
  readVmProviderTokenSecret(id: string): Promise<string>;
  /** Moves legacy Proxmox token rows to the Vault key; see `migrateStoredSecrets`. */
  migrateVmProviderTokensToVault(): Promise<VaultStoreMigrationResult>;
  deleteVmProviderConnection(id: string): Promise<void>;
  /** Refuses (409) while any binding still references the remote. */
  deleteRemote(id: string): Promise<void>;
  listRemoteProjectBindings(): Promise<RemoteProjectBinding[]>;
  getRemoteProjectBinding(projectId: string): Promise<RemoteProjectBinding | null>;
  /** Creates the binding in state `attaching`; 409 `REMOTE_BINDING_EXISTS` if the project has one. */
  createRemoteProjectBinding(data: {
    projectId: string;
    remoteId: string;
  }): Promise<RemoteProjectBinding>;
  updateRemoteProjectBinding(
    projectId: string,
    data: UpdateRemoteProjectBinding,
  ): Promise<RemoteProjectBinding>;
  /**
   * Returns the deleted row, or null when the project had no binding. The project's VM
   * link owner record goes with it.
   */
  deleteRemoteProjectBinding(
    projectId: string,
    options?: { ownerLost: boolean },
  ): Promise<RemoteProjectBinding | null>;
  /**
   * Records that the VM of each given binding owns the project's ordinary links, only
   * while that binding (same remote and creation time) is the project's current `remote`
   * one; an earlier record stays. Returns the projects recorded or already recorded.
   */
  markVmLinkOwners(
    bindings: readonly Pick<RemoteProjectBinding, 'projectId' | 'remoteId' | 'createdAt'>[],
  ): Promise<string[]>;
  /** When the VM of the project's current binding came to own its links, or null. */
  getVmLinkOwnerSince(projectId: string): Promise<string | null>;
  /** 409 `REMOTE_OPERATION_IN_PROGRESS` while the project has a `running` or `failed` operation. */
  createRemoteOperation(data: CreateRemoteOperation): Promise<RemoteOperation>;
  getRemoteOperation(id: string): Promise<RemoteOperation>;
  /** Newest first. */
  listRemoteOperations(filter?: {
    states?: readonly RemoteOperationState[];
    projectId?: string;
    remoteId?: string;
    kinds?: readonly RemoteOperationKind[];
    limit?: number;
  }): Promise<RemoteOperation[]>;
  updateRemoteOperation(id: string, data: UpdateRemoteOperation): Promise<RemoteOperation>;
}

export interface ProviderAuthStorage {
  listProviderAuthEntries(): Promise<ProviderAuthEntry[]>;
  getProviderAuthEntry(id: string): Promise<ProviderAuthEntry>;
  /** Decrypts one entry's payload; only the claim/compose path may call this. */
  readProviderAuthPayload(id: string): Promise<ProviderAuthPayload>;
  createProviderAuthEntry(data: CreateProviderAuthEntry): Promise<ProviderAuthEntry>;
  deleteProviderAuthEntry(id: string): Promise<void>;
  /**
   * Deletes an entry only while no VM holds it and `updated_at` is still `updatedAt`, checked with
   * the delete. True when the entry is gone afterwards.
   */
  deleteUnchangedProviderAuthEntry(id: string, updatedAt: string): Promise<boolean>;
  /**
   * The only way to replace a stored login. In one transaction it checks that the entry still has
   * the given holder and that the reported login is a refresh of the stored one (`sameLogin`).
   */
  refreshProviderAuthLogin(
    id: string,
    refresh: ProviderAuthLoginRefresh,
  ): Promise<ProviderAuthRefreshOutcome>;
  /** Renames one entry; `label` and `updated_at` change, the payload and checkout state stay. */
  renameProviderAuthEntry(id: string, label: string): Promise<ProviderAuthEntry>;
  /** 409 `PROVIDER_AUTH_ALREADY_CHECKED_OUT` for a family held by another remote; static never checks out. */
  checkoutProviderAuthEntry(id: string, remoteId: string): Promise<ProviderAuthEntry>;
  releaseProviderAuthEntry(id: string): Promise<ProviderAuthEntry>;
  /** Moves legacy payload rows to the Vault key; see `migrateStoredSecrets`. */
  migrateProviderAuthPayloadsToVault(): Promise<VaultStoreMigrationResult>;
}

export interface VaultKeySlotStorage {
  listVaultKeySlots(): Promise<VaultKeySlot[]>;
  /** Inserts the first slots of a Vault; 409 `VAULT_ALREADY_SET_UP` when any slot exists. */
  initializeVaultKeySlots(slots: CreateVaultKeySlot[]): Promise<VaultKeySlot[]>;
  /** Replaces the slots of `slot.kind` for the same data-key version with `slot`. */
  replaceVaultKeySlot(slot: CreateVaultKeySlot): Promise<VaultKeySlot>;
  /** Drops every pending sealed recovery code. */
  clearVaultPendingRecoveryCode(): Promise<void>;
}

/** Vault entries and their per-project grants. No method returns a value or ciphertext. */
export interface VaultEntryStorage {
  /** With `projectId`, the global entries and that project's entries. */
  listVaultEntries(filter?: { projectId?: string }): Promise<VaultEntry[]>;
  getVaultEntry(id: string): Promise<VaultEntry>;
  /**
   * Creates the entry and its grants in one transaction. 409 `VAULT_ENTRY_NAME_TAKEN`
   * names the owner that already has the name.
   */
  createVaultEntry(data: CreateVaultEntry): Promise<VaultEntry>;
  /**
   * Name, owner, grants and the approval flag change together or not at all; the owner
   * never goes back. The flag never changes the entry revision.
   */
  updateVaultEntry(id: string, data: UpdateVaultEntry): Promise<VaultEntry>;
  replaceVaultEntryValue(id: string, valueCiphertext: string): Promise<VaultEntry>;
  deleteVaultEntry(id: string): Promise<void>;
  listVaultEntryGrants(entryId: string): Promise<VaultEntryGrant[]>;
  /** Every grant row, or with `projectId` the rows of that project only. */
  listVaultGrants(filter?: { projectId?: string }): Promise<VaultGrant[]>;
  /**
   * Replaces the grants of the listed entries in one project in one transaction and
   * returns the project's grants. With `access`, the project's Vault access is replaced
   * in the same transaction, as `setVaultFamilyAccess` does. Never changes an owner;
   * 400 `VAULT_GRANT_OTHER_PROJECT` for an entry of another project.
   */
  setVaultProjectGrants(
    projectId: string,
    entries: VaultProjectGrantChange[],
    access?: VaultGrantAccess,
  ): Promise<VaultGrant[]>;
  /** Replaces the grants of one entry in one project. */
  setVaultEntryProjectGrants(
    entryId: string,
    projectId: string,
    access: VaultGrantAccess,
  ): Promise<VaultEntryGrant[]>;
  /**
   * Adds one grant and keeps the entry's other grants in the project: null adds "all
   * agents", which replaces family rows; a family already covered by "all agents"
   * changes nothing. Same refusals as `setVaultEntryProjectGrants`.
   */
  addVaultEntryGrant(
    entryId: string,
    projectId: string,
    familySlug: string | null,
  ): Promise<VaultEntryGrant[]>;
  /**
   * Gives an existing entry to a requester in one transaction. An entry of another
   * project becomes shared first: the id, value, revision and grants stay, and 409
   * `VAULT_ENTRY_NAME_TAKEN` refuses a name that a shared entry has. Then the grant is
   * added as `addVaultEntryGrant` adds it. A step whose result exists writes nothing.
   */
  grantVaultEntryToRequester(
    entryId: string,
    projectId: string,
    familySlug: string | null,
  ): Promise<VaultEntry>;
  /** Family approvals, narrowed by entry and/or project. */
  listVaultUseFamilyApprovals(filter?: {
    entryId?: string;
    projectId?: string;
  }): Promise<VaultUseFamilyApproval[]>;
  /**
   * Adds the approval of one family (normalized to lowercase); an existing row changes
   * nothing. Returns the entry's approvals. 400 `VAULT_APPROVAL_FAMILY_INVALID` for an
   * empty family, 400 `VAULT_GRANT_OTHER_PROJECT` for an entry of another project.
   */
  addVaultUseFamilyApproval(
    entryId: string,
    projectId: string,
    familySlug: string,
  ): Promise<VaultUseFamilyApproval[]>;
  /** Removes one family approval; a missing row changes nothing. Returns the entry's approvals. */
  removeVaultUseFamilyApproval(
    entryId: string,
    projectId: string,
    familySlug: string,
  ): Promise<VaultUseFamilyApproval[]>;
  /** Every Vault access row, or with `projectId` the rows of that project only. */
  listVaultFamilyAccess(filter?: { projectId?: string }): Promise<VaultFamilyAccess[]>;
  /**
   * Replaces the Vault access of one project and returns its rows: `none` turns the
   * Vault off. 400 `VAULT_ACCESS_UNKNOWN_FAMILY` for a family no profile of the
   * project has, unless the project already holds that row.
   */
  setVaultFamilyAccess(projectId: string, access: VaultGrantAccess): Promise<VaultFamilyAccess[]>;
  getVaultAccessDecision(
    projectId: string,
    familySlug: string | null,
  ): Promise<VaultAccessDecision>;
  /**
   * Entries an agent of `projectId` with `familySlug` may receive, one per name:
   * a project-owned entry wins over a global entry of the same name. Empty unless
   * the project's Vault access admits the family.
   */
  resolveVaultGrantsForAgent(
    projectId: string,
    familySlug: string | null,
  ): Promise<VaultResolvedEntry[]>;
  /** Sealed values of `ids`; only the launch path may call this. */
  readVaultEntryCiphertexts(
    ids: readonly string[],
  ): Promise<Array<{ id: string; valueCiphertext: string }>>;
  markVaultEntriesUsed(ids: readonly string[], at: string): Promise<void>;
  /** A claimed VM's copy of home's entries, grants, access rows and family approvals. */
  readVaultSnapshot(): Promise<VaultSnapshot>;
  /**
   * What home sends to a VM that holds `projectIds`: their grants and family approvals,
   * without family rows no profile of the project matches, and the entries the grants name.
   */
  readVaultPushSnapshot(projectIds: readonly string[]): Promise<VaultSnapshot>;
  /**
   * Makes the VM's rows equal to `snapshot` in one transaction. Kept entry ids keep
   * their delivery records. 409 `VAULT_SNAPSHOT_PROJECT_MISSING` when a project is absent.
   */
  replaceVaultSnapshot(snapshot: VaultSnapshot): Promise<void>;
}

export interface StatusStorage {
  createStatus(data: CreateStatus): Promise<Status>;
  getStatus(id: string): Promise<Status>;
  listStatuses(projectId: string, options?: ListOptions): Promise<ListResult<Status>>;
  listProjectStatusSummaries(projectId: string): Promise<ProjectStatusSummary[]>;
  listProjectStatusProgress(projectIds: string[]): Promise<ProjectStatusProgress[]>;
  findStatusByName(projectId: string, name: string): Promise<Status | null>;
  updateStatus(id: string, data: UpdateStatus): Promise<Status>;
  deleteStatus(id: string): Promise<void>;
}

export interface EpicAgentCascadeUpdateResult {
  epic: Epic;
  clearedSubEpics: Array<{ epic: Epic; previousAgentId: string; previousVersion: number }>;
}

/** Sets the ordinary link or clears it, selecting the exact link when an ID is supplied. */
export type EpicExternalTaskChange =
  | { set: ExternalTaskLinkInput }
  | { clear: true; linkId?: string };

export interface EpicExternalTaskOutcome extends ExternalTaskLinkChangeResult {
  change: 'set' | 'clear';
}

export interface LinkedEpicUpdateInput {
  epicId: string;
  data: UpdateEpic;
  expectedVersion: number;
  change: EpicExternalTaskChange;
  lockedProjectionIds: readonly string[];
  clearSubEpicAgents: boolean;
  linkOptions: ExternalTaskLinkWriteOptions;
}

export interface LinkedEpicUpdateEventFactories {
  link: (link: ExternalTaskLink) => PreparedEvent | null;
  epic: (
    current: Epic,
    previous: Epic,
    externalTask: EpicExternalTaskOutcome,
  ) => PreparedEvent | null;
}

// A void callback would also accept an async function.
export type EpicBeforeEventAppend = (epic: Epic) => undefined;

export interface EpicGroupTransfer {
  parentId: string;
  targetTrackId: string | null;
  updates: Array<{ id: string; version: number; agentId: string | null; statusId?: string }>;
}

export type EpicTransferEventFactory = (
  current: Epic,
  previous: Epic,
  names: {
    projectName: string;
    statusId: { previousName: string; currentName: string };
    agentId: { previousName?: string; currentName?: string };
  },
) => PreparedEvent<'epic.updated'>;

/** One entry per requested project root. Empty roots have an empty status-ID map. */
export interface SubEpicStatusCounts {
  parentId: string;
  counts: Record<string, number>;
  /** The part of `counts` in statuses that the epic list calls archived. */
  archivedCount: number;
}

export interface GateEventStorage {
  appendGateRequestInTransaction(input: GateRequest): GateEvent;
  appendGateAttemptInTransaction(input: GateAttempt): void;
  appendGateDeliveryInTransaction(input: GateDelivery): void;
  appendGateReplyInTransaction(input: GateReply): GateEvent;
  appendGateFindingInTransaction(input: GateFinding): void;
  getGateRequestByRef(projectId: string, ref: string): GateEvent | undefined;
  listGateEventsByRequest(projectId: string, requestId: string): GateEvent[];
  listGateEventsByEpic(projectId: string, epicId: string): GateEvent[];
  /** All facts of each request that covers the phase. */
  listGateEventsByPhase(projectId: string, phaseRootId: string): GateEvent[];
  firstGateEventAt(projectId: string): string | null;
  listGateEvents(projectId: string): GateEvent[];
}

export interface WorkEventStorage {
  ensureAnalyticsTrackingStartedAt(collection?: 'work' | 'gates'): Promise<string>;
  listWorkRoots(
    projectId: string,
    range: { from?: string; to?: string; epicIds?: readonly string[] },
  ): Promise<WorkRoot[]>;
  /** Resolves each epic by its current state, or its latest row after deletion, without cohort rules. */
  listGatePhases(projectId: string, epicIds: readonly string[]): Promise<WorkRoot[]>;
  listRemediationCreations(
    projectId: string,
    phaseIds: readonly string[],
  ): Promise<Array<RemediationCreation>>;
  listWorkHistory(projectId: string, rootIds: readonly string[]): Promise<WorkHistoryRow[]>;
  getWorkCoverage(projectId: string): Promise<WorkCoverageGroup[]>;
}

export interface EpicStorage {
  createEpic(data: CreateEpic, eventFactory?: (epic: Epic) => PreparedEvent | null): Promise<Epic>;
  getEpic(id: string): Promise<Epic>;
  listEpics(projectId: string, options?: ListOptions): Promise<ListResult<Epic>>;
  listEpicsByStatus(statusId: string, options?: EpicListOptions): Promise<ListResult<Epic>>;
  listProjectEpics(projectId: string, options?: ListProjectEpicsOptions): Promise<ListResult<Epic>>;
  listTrackEpicSummaries(projectId: string): Promise<TrackEpicSummary[]>;
  /** The titles of the given epics. An ID that is not in the project is left out. */
  listEpicTitles(
    projectId: string,
    epicIds: readonly string[],
  ): Promise<Array<{ id: string; title: string }>>;
  listRecentProjectEpics(
    projectId: string,
    limit?: number,
  ): Promise<{ items: RecentProjectEpic[]; total: number }>;
  listAgentCurrentEpics(projectId: string): Promise<AgentCurrentEpic[]>;
  listAssignedEpics(
    projectId: string,
    options: ListAssignedEpicsOptions,
  ): Promise<ListResult<Epic>>;
  createEpicForProject(
    projectId: string,
    input: CreateEpicForProjectInput,
    eventFactory?: (epic: Epic) => PreparedEvent | null,
  ): Promise<Epic>;
  updateEpic(
    id: string,
    data: UpdateEpic,
    expectedVersion: number,
    eventFactory?: FactualEventFactory<Epic, Epic>,
  ): Promise<Epic>;
  updateEpicAndClearSubEpicAgents(
    id: string,
    data: UpdateEpic,
    expectedVersion: number,
    eventFactory?: FactualEventFactory<Epic, Epic>,
  ): Promise<EpicAgentCascadeUpdateResult>;
  transferEpicGroup(
    transfer: EpicGroupTransfer,
    getAutoCleanStatusIds: (projectId: string) => readonly string[],
    eventFactory: EpicTransferEventFactory,
  ): Promise<Epic[]>;
  deleteEpic(
    id: string,
    eventFactory?: (epic: Epic, workspaceId: string) => PreparedEvent | null,
    /** Refuses the delete when the epic no longer has this parent. */
    expectedParentId?: string,
  ): Promise<void>;
  listSubEpics(parentId: string, options?: EpicListOptions): Promise<ListResult<Epic>>;
  listDirectChildEpicIds(parentId: string): Promise<string[]>;
  listParentChildren(
    parentId: string,
    options?: ListParentChildrenOptions,
  ): Promise<ListResult<Epic>>;
  listSubEpicsForParents(
    projectId: string,
    parentIds: string[],
    options?: ListSubEpicsForParentsOptions,
  ): Promise<Map<string, Epic[]>>;
  countSubEpicsByStatus(parentId: string): Promise<Record<string, number>>;
  countSubEpicsByStatusBatch(
    projectId: string,
    parentIds: string[],
  ): Promise<SubEpicStatusCounts[]>;
  countEpicsByStatus(statusId: string): Promise<number>;
  updateEpicsStatus(oldStatusId: string, newStatusId: string): Promise<number>;
  listEpicComments(epicId: string, options?: ListOptions): Promise<ListResult<EpicComment>>;
  /**
   * Create a comment. When `eventFactory` is provided, the comment insert and the
   * factual event append (with its delivery rows) commit in one transaction; the
   * factory receives the stored comment and the transaction-loaded Epic. A factory
   * or append failure rolls back the comment.
   */
  createEpicComment(
    data: CreateEpicComment,
    eventFactory?: FactualEventFactory<EpicComment, Epic>,
  ): Promise<EpicComment>;
  deleteEpicComment(id: string): Promise<void>;
  /**
   * Delete a comment scoped to its owning epic (`WHERE id = ? AND epic_id = ?`).
   * Returns true when a row was deleted, false when none matched (comment from a
   * different epic, or already gone) so callers can surface a clean not-found.
   */
  deleteEpicCommentScoped(epicId: string, commentId: string): Promise<boolean>;
  getEpicsByIdPrefix(
    projectId: string,
    prefix: string,
    trackScope?: TrackScope,
  ): Promise<Array<{ id: string; title: string }>>;
  setEpicRelation(
    data: SetEpicRelation,
    context?: EpicRelationWriteContext,
  ): Promise<SetEpicRelationResult>;
  deleteEpicRelation(
    epicId: string,
    relatedEpicId: string,
    context?: EpicRelationWriteContext,
  ): Promise<DeleteEpicRelationResult>;
  listEpicRelations(
    epicId: string,
    options?: ListEpicRelationsOptions,
  ): Promise<ListResult<EpicRelationListItem>>;
  summarizeEpicRelationsBatch(
    epicIds: string[],
    options?: EpicRelationReadOptions,
  ): Promise<Map<string, EpicRelationSummary>>;
  listEpicRelationCandidates(
    epicId: string,
    options?: ListEpicRelationCandidatesOptions,
  ): Promise<ListResult<EpicRelationCandidate>>;
  getRemediationStates(epicIds: readonly string[]): Promise<Map<string, RemediationState>>;
  /** Project and track of each epic that exists; a missing ID has no entry. */
  getEpicScopes(epicIds: readonly string[]): Promise<Map<string, EpicScope>>;
  getWorkspaceEpicsByIdPrefix(
    epicId: string,
    prefix: string,
    options?: EpicRelationReadOptions,
  ): Promise<EpicRelationCandidate[]>;
}

export interface PromptStorage {
  createPrompt(data: CreatePrompt): Promise<Prompt>;
  getPrompt(id: string): Promise<Prompt>;
  listPrompts(filters?: PromptListFilters): Promise<ListResult<PromptSummary>>;
  findFirstTaggedProjectPrompt(
    projectId: string,
    tag: string,
  ): Promise<Pick<Prompt, 'id' | 'title' | 'content'> | null>;
  updatePrompt(id: string, data: UpdatePrompt, expectedVersion: number): Promise<Prompt>;
  deletePrompt(id: string): Promise<void>;
  getInitialSessionPrompt(projectId: string | null): Promise<Prompt | null>;
}

export interface TagStorage {
  createTag(data: CreateTag): Promise<Tag>;
  getTag(id: string): Promise<Tag>;
  listTags(projectId: string | null, options?: ListOptions): Promise<ListResult<Tag>>;
  updateTag(id: string, data: UpdateTag): Promise<Tag>;
  deleteTag(id: string): Promise<void>;
}

/** One provider's home-owned settings, keyed by name. Carries env values in clear text: never log it. */
export type ReplicaProviderSettingsRow = ProjectReplicaAttachTables['provider_settings'][number];

export interface HomeProviderSettingsApplyResult {
  /** Fingerprint of the provider settings state, computed in the same transaction as the writes. */
  fingerprint: string;
  skippedProviderNames: string[];
}

/** Local provider settings and ownership. `env` is the raw JSON text, which may not parse. */
export interface ProviderSettingsSource {
  id: string;
  name: string;
  env: string | null;
  vmOwned: boolean;
  autoCompactThreshold: number | null;
  claudeLaunchSettingsJson: string | null;
}

export interface ProviderStorage {
  createProvider(data: CreateProvider): Promise<Provider>;
  createProviderModel(data: CreateProviderModel): Promise<ProviderModel>;
  listProviderModelsByProvider(providerId: string): Promise<ProviderModel[]>;
  listProviderModelsByProviderIds(providerIds: string[]): Promise<ProviderModel[]>;
  deleteProviderModel(id: string): Promise<void>;
  bulkCreateProviderModels(
    providerId: string,
    names: string[],
  ): Promise<{ added: string[]; existing: string[] }>;
  createProviderEffort(data: CreateProviderEffort): Promise<ProviderEffort>;
  listProviderEffortsByProvider(providerId: string): Promise<ProviderEffort[]>;
  listProviderEffortsByProviderIds(providerIds: string[]): Promise<ProviderEffort[]>;
  deleteProviderEffort(id: string): Promise<void>;
  bulkCreateProviderEfforts(
    providerId: string,
    names: string[],
  ): Promise<{ added: string[]; existing: string[] }>;
  getProvider(id: string): Promise<Provider>;
  listProviders(options?: ListOptions): Promise<ListResult<Provider>>;
  listProvidersByIds(ids: string[]): Promise<Provider[]>;
  updateProvider(id: string, data: UpdateProvider): Promise<Provider>;
  /** Fills absent provider settings from a template. Returns whether any settings changed. */
  mergeProviderSettings(
    id: string,
    settings: Pick<UpdateProvider, 'autoCompactThreshold' | 'env'>,
  ): Promise<boolean>;
  deleteProvider(id: string): Promise<void>;
  getProviderEnvForProject(providerId: string, projectId: string): Record<string, string> | null;
  listEnvScopesByProviderIds(providerIds: string[]): Map<string, EnvScopesMap>;
  updateProviderWithScopes(
    id: string,
    data: UpdateProvider,
    envScopes: EnvScopesMap | undefined,
    currentEnvKeys: string[],
  ): Promise<Provider>;
  /** Home owns provider env, scopes and the two scalars; an unknown provider name is skipped. */
  applyHomeProviderSettings(
    rows: ReplicaProviderSettingsRow[],
  ): Promise<HomeProviderSettingsApplyResult>;
  /** Every provider, sorted by name; unlike `listProviders`, a bad env does not fail the read. */
  listProviderSettingsSources(): ProviderSettingsSource[];
  /** The value `applyHomeProviderSettings` returns, read without a write. */
  readProviderSettingsFingerprint(): string;
  getProviderMcpMetadata(id: string): Promise<ProviderMcpMetadata>;
  updateProviderMcpMetadata(id: string, metadata: UpdateProviderMcpMetadata): Promise<Provider>;
}

export interface ProviderPluginPolicyStorage {
  upsertProviderPluginDefault(data: UpsertProviderPluginDefault): Promise<ProviderPluginDefault>;
  getProviderPluginDefault(
    providerId: string,
    pluginId: string,
  ): Promise<ProviderPluginDefault | null>;
  listProviderPluginDefaults(providerId: string): Promise<ProviderPluginDefault[]>;
  deleteProviderPluginDefault(providerId: string, pluginId: string): Promise<boolean>;
  upsertProjectProviderPluginOverride(
    data: UpsertProjectProviderPluginOverride,
  ): Promise<ProjectProviderPluginOverride>;
  getProjectProviderPluginOverride(
    projectId: string,
    providerId: string,
    pluginId: string,
  ): Promise<ProjectProviderPluginOverride | null>;
  listProjectProviderPluginOverrides(
    projectId: string,
    providerId: string,
  ): Promise<ProjectProviderPluginOverride[]>;
  deleteProjectProviderPluginOverride(
    projectId: string,
    providerId: string,
    pluginId: string,
  ): Promise<boolean>;
}

export interface SkillSourceStorage {
  listCommunitySkillSources(): Promise<CommunitySkillSource[]>;
  getCommunitySkillSource(id: string): Promise<CommunitySkillSource>;
  getCommunitySkillSourceByName(name: string): Promise<CommunitySkillSource | null>;
  createCommunitySkillSource(
    data: CreateCommunitySkillSource,
    options?: CreateSkillSourceOptions,
  ): Promise<CommunitySkillSource>;
  deleteCommunitySkillSource(id: string): Promise<void>;
  listLocalSkillSources(): Promise<LocalSkillSource[]>;
  getLocalSkillSource(id: string): Promise<LocalSkillSource | null>;
  getLocalSkillSourceByName(name: string): Promise<LocalSkillSource | null>;
  createLocalSkillSource(
    data: CreateLocalSkillSource,
    options?: CreateSkillSourceOptions,
  ): Promise<LocalSkillSource>;
  deleteLocalSkillSource(id: string): Promise<void>;
  getSourceProjectEnabled(projectId: string, sourceName: string): Promise<boolean | null>;
  setSourceProjectEnabled(
    projectId: string,
    sourceName: string,
    enabled: boolean,
    options?: { onlyIfMissing?: boolean },
  ): Promise<void>;
  listSourceProjectEnabled(
    projectId: string,
  ): Promise<Array<{ sourceName: string; enabled: boolean }>>;
}

export interface AgentProfileStorage {
  createAgentProfile(data: CreateAgentProfile): Promise<AgentProfile>;
  getAgentProfile(id: string): Promise<AgentProfile>;
  listAgentProfiles(options?: ProfileListOptions): Promise<ListResult<AgentProfile>>;
  updateAgentProfile(id: string, data: UpdateAgentProfile): Promise<AgentProfile>;
  deleteAgentProfile(id: string): Promise<void>;
  setAgentProfilePrompts(profileId: string, promptIdsOrdered: string[]): Promise<void>;
  getAgentProfilePrompts(
    profileId: string,
  ): Promise<Array<{ promptId: string; createdAt: string }>>;
  getAgentProfileWithPrompts(
    id: string,
  ): Promise<AgentProfile & { prompts: Array<{ promptId: string; title: string; order: number }> }>;
  listAgentProfilesWithPrompts(
    options?: ProfileListOptions,
  ): Promise<
    ListResult<
      AgentProfile & { prompts: Array<{ promptId: string; title: string; order: number }> }
    >
  >;
}

export interface CreateIfMissingInput {
  profileId: string;
  providerId: string;
  name: string;
  description?: string | null;
  options?: string | null;
  env?: Record<string, string>;
  model?: string | null;
  effort?: string | null;
}

export interface CreateIfMissingResult {
  inserted: boolean;
  reason?:
    | 'name_exists_same_provider'
    | 'name_exists_other_provider'
    | 'position_conflict'
    | 'unknown_constraint';
  existingRow?: ProfileProviderConfig;
}

export interface ProfileProviderConfigStorage {
  createProfileProviderConfig(data: CreateProfileProviderConfig): Promise<ProfileProviderConfig>;
  createIfMissing(input: CreateIfMissingInput): Promise<CreateIfMissingResult>;
  getProfileProviderConfig(id: string): Promise<ProfileProviderConfig>;
  listProfileProviderConfigsByProfile(profileId: string): Promise<ProfileProviderConfig[]>;
  listProfileProviderConfigsByIds(ids: string[]): Promise<ProfileProviderConfig[]>;
  listAllProfileProviderConfigs(): Promise<ProfileProviderConfig[]>;
  updateProfileProviderConfig(
    id: string,
    data: UpdateProfileProviderConfig,
  ): Promise<ProfileProviderConfig>;
  deleteProfileProviderConfig(id: string): Promise<void>;
  reorderProfileProviderConfigs(profileId: string, configIds: string[]): Promise<void>;
}

/** An agent update and the id of every agent row that it wrote. */
export interface AgentUpdateResult {
  agent: Agent;
  /** The updated agent first, then a former project owner whose flag the update cleared. */
  writtenAgentIds: string[];
}

export interface DeleteAgentOptions {
  presets: 'remove' | 'keep';
  protectProjectOwner?: boolean;
  protectTeamLead?: boolean;
  /** Reject a disabled agent with AGENT_DISABLED. */
  protectDisabled?: boolean;
}

/** Agent and team facts captured by the delete transaction. */
export interface AgentDeleteResult {
  agent: Pick<Agent, 'id' | 'name' | 'projectId'> & { trackId?: string };
  memberTeams: Array<Pick<Team, 'id' | 'name' | 'teamLeadAgentId'> & { survived: boolean }>;
}

/** Reads include disabled agents unless `excludeDisabled` is set. */
export interface AgentReadOptions {
  excludeDisabled?: boolean;
}

export interface AgentStorage {
  createAgent(data: CreateAgent): Promise<Agent>;
  getAgent(id: string): Promise<Agent>;
  listAgents(
    projectId: string,
    scope: TrackScope,
    options?: ListOptions & AgentReadOptions,
  ): Promise<ListResult<Agent>>;
  listProjectAgentRoster(
    projectIds: string[],
    scope: TrackScope,
  ): Promise<ProjectAgentRosterEntry[]>;
  listProjectOwners(projectIds: string[], scope: TrackScope): Promise<Agent[]>;
  hasAgentName(projectId: string, name: string, scope: TrackScope): Promise<boolean>;
  getAgentByName(
    projectId: string,
    name: string,
    scope: TrackScope,
    options?: AgentReadOptions,
  ): Promise<Agent & { profile?: AgentProfile }>;
  updateAgent(id: string, data: UpdateAgent): Promise<Agent>;
  /** `updateAgent` that also reports every agent row the update wrote. */
  updateAgentReportingWrites(id: string, data: UpdateAgent): Promise<AgentUpdateResult>;
  deleteAgent(id: string, options: DeleteAgentOptions): Promise<AgentDeleteResult>;
  /**
   * Set the disabled flag. An enabled agent must be in a team, lead no team and not be the
   * Project Owner (ConflictError codes AGENT_NOT_IN_TEAM, AGENT_IS_TEAM_LEAD,
   * AGENT_IS_PROJECT_OWNER). `changed` is false when the agent was already disabled.
   */
  disableAgent(id: string): Promise<{ agent: Agent; changed: boolean }>;
  /** Clear the disabled flag. No eligibility rules. */
  enableAgent(id: string): Promise<Agent>;
  /** Synchronous, for admission checks that must not yield. False for an unknown agent. */
  isAgentDisabled(id: string): boolean;
}

export interface RecordStorage {
  createRecord(data: CreateEpicRecord): Promise<EpicRecord>;
  getRecord(id: string): Promise<EpicRecord>;
  listRecords(epicId: string, options?: ListOptions): Promise<ListResult<EpicRecord>>;
  updateRecord(id: string, data: UpdateEpicRecord, expectedVersion: number): Promise<EpicRecord>;
  deleteRecord(id: string): Promise<void>;
}

export interface TrackStorage {
  createTrack(data: CreateTrack): Promise<Track>;
  reserveTrackFork(request: TrackForkRequest, checkout: TrackForkCheckout): Promise<TrackForkState>;
  findTrackFork(request: TrackForkRequest): Promise<TrackForkState | null>;
  isForkTrack(id: string): Promise<boolean>;
  getTrack(id: string): Promise<Track>;
  getTrackBySlug(projectId: string, slug: string): Promise<Track | null>;
  listTracks(projectId: string): Promise<Track[]>;
  updateTrack(id: string, data: UpdateTrack): Promise<Track>;
  deleteTrack(id: string): Promise<void>;
  listTrackSessions(trackId: string | null, agentId: string): Promise<Array<{ id: string }>>;
}

export interface WorktreeStorage {
  createWorktree(data: CreateWorktree): Promise<Worktree>;
  createWorktreeAtomicCapped(data: CreateWorktree, maxWorktrees: number): Promise<Worktree>;
  getWorktree(id: string): Promise<Worktree>;
  getWorktreeByName(projectId: string, name: string): Promise<Worktree | null>;
  findTrackWorktreeByPath(path: string): Promise<Worktree | null>;
  listWorktrees(projectId: string): Promise<Worktree[]>;
  deleteWorktree(id: string): Promise<void>;
  deleteReleasedTrackWorktree(
    projectId: string,
    id: string,
    connectingRemoteId?: string,
  ): Promise<void>;
}

export interface GuestRegistrationSnapshot {
  readonly guest: Readonly<Guest>;
  /** Null for unbound or unreadable history. Never infer it from the current terminal. */
  readonly sessionIdentity: string | null;
  readonly revision: string;
}

export interface GuestStorage {
  createGuest(
    data: CreateGuest,
    sessionIdentity: string,
    replace?: GuestRegistrationSnapshot,
  ): Promise<Guest>;
  getGuestRegistration(id: string): Promise<GuestRegistrationSnapshot | null>;
  applyGuestHealth(
    expected: GuestRegistrationSnapshot,
    change: 'refresh' | 'retire',
  ): Promise<boolean>;
  getGuest(id: string): Promise<Guest>;
  getGuestByName(projectId: string, name: string): Promise<Guest | null>;
  getGuestByTmuxSessionId(tmuxSessionId: string): Promise<Guest | null>;
  getGuestsByIdPrefix(prefix: string): Promise<Guest[]>;
  listGuests(projectId: string): Promise<Guest[]>;
  listAllGuests(): Promise<Guest[]>;
  deleteGuest(id: string): Promise<void>;
  updateGuestLastSeen(id: string, lastSeenAt: string): Promise<Guest>;
}

export interface WatcherStorage {
  listWatchers(projectId: string): Promise<Watcher[]>;
  getWatcher(id: string): Promise<Watcher | null>;
  createWatcher(data: CreateWatcher): Promise<Watcher>;
  updateWatcher(id: string, data: UpdateWatcher): Promise<Watcher>;
  deleteWatcher(id: string): Promise<void>;
  listEnabledWatchers(): Promise<Watcher[]>;
}

export interface SubscriberStorage {
  listSubscribers(projectId: string): Promise<Subscriber[]>;
  getSubscriber(id: string): Promise<Subscriber | null>;
  createSubscriber(data: CreateSubscriber): Promise<Subscriber>;
  updateSubscriber(id: string, data: UpdateSubscriber): Promise<Subscriber>;
  deleteSubscriber(id: string): Promise<void>;
  findSubscribersByEventName(projectId: string, eventName: string): Promise<Subscriber[]>;
}

export interface ListScheduledEpicsOptions extends ListOptions {
  enabled?: boolean;
}

export interface ListScheduledEpicRunsOptions extends ListOptions {
  status?: ScheduledEpicRunStatus;
}

export interface ClaimRunResult {
  claimed: boolean;
  run: ScheduledEpicRun;
}

export interface UpdateScheduledEpicOptions {
  derivedRuntimeState?: {
    nextRunAt: string | null;
  };
}

export interface ScheduledEpicStorage {
  createScheduledEpic(data: CreateScheduledEpic): Promise<ScheduledEpic>;
  getScheduledEpic(id: string): Promise<ScheduledEpic>;
  listScheduledEpics(
    projectId: string,
    options?: ListScheduledEpicsOptions,
  ): Promise<ListResult<ScheduledEpic>>;
  updateScheduledEpic(
    id: string,
    data: UpdateScheduledEpic,
    expectedVersion: number,
    options?: UpdateScheduledEpicOptions,
  ): Promise<ScheduledEpic>;
  deleteScheduledEpic(id: string): Promise<void>;
  updateScheduledEpicRuntimeState(
    id: string,
    data: UpdateScheduledEpicRuntimeState,
  ): Promise<ScheduledEpic>;
  advanceScheduledEpicCursor(
    id: string,
    observed: Pick<ScheduledEpic, 'cronExpression' | 'timezone' | 'nextRunAt'>,
    nextRunAt: string | null,
  ): Promise<boolean>;
  listDueScheduledEpics(projectId: string, before: string): Promise<ScheduledEpic[]>;
  createScheduledEpicRun(data: CreateScheduledEpicRun): Promise<ClaimRunResult>;
  getScheduledEpicRun(id: string): Promise<ScheduledEpicRun>;
  listScheduledEpicRuns(
    scheduleId: string,
    options?: ListScheduledEpicRunsOptions,
  ): Promise<ListResult<ScheduledEpicRun>>;
  updateScheduledEpicRun(id: string, data: UpdateScheduledEpicRun): Promise<ScheduledEpicRun>;
  claimScheduledEpicRun(runId: string): Promise<ClaimRunResult>;
}

export interface ReviewStorage {
  createReview(data: CreateReview): Promise<Review>;
  getReview(id: string): Promise<Review>;
  getActiveReview(projectId: string, trackId: string | null): Promise<Review | null>;
  updateReview(id: string, data: UpdateReview, expectedVersion: number): Promise<Review>;
  /** False when no review has this ID. */
  deleteReview(id: string): Promise<boolean>;
  listReviews(projectId: string, options?: ListReviewsOptions): Promise<ListResult<Review>>;
  createReviewComment(data: CreateReviewComment, targetAgentIds?: string[]): Promise<ReviewComment>;
  getReviewComment(id: string): Promise<ReviewComment>;
  updateReviewComment(
    id: string,
    data: UpdateReviewComment,
    expectedVersion: number,
  ): Promise<ReviewComment>;
  deleteReviewComment(id: string): Promise<void>;
  listReviewComments(
    reviewId: string,
    options?: ListReviewCommentsOptions,
  ): Promise<ListResult<ReviewCommentEnriched>>;
  addReviewCommentTargets(commentId: string, agentIds: string[]): Promise<ReviewCommentTarget[]>;
  getReviewCommentTargets(commentId: string): Promise<ReviewCommentTarget[]>;
  deleteNonResolvedComments(reviewId: string): Promise<number>;
}

export interface SessionFamilyGroup {
  projectId: string;
  familySlug: string | null;
  sessionIds: string[];
}

export interface SessionPlanCounts {
  byName: number;
  byFamily: number;
  deleted: number;
}

export interface RunningForkTrackSession {
  session: { id: string; agentId: string; status: string; startedAt: string };
  agent: Pick<Agent, 'id' | 'name' | 'projectId' | 'trackId'>;
  project: Pick<Project, 'id' | 'name' | 'rootPath'>;
}

export interface SessionStorage {
  getRunningForkTrackSession(
    trackId: string,
    sessionId: string,
  ): Promise<RunningForkTrackSession | null>;
  parkSessionsFromAgents(agentIds: string[]): Promise<Map<string, string[]>>;
  applySessionPlan(
    toReassign: Array<{ sessionId: string; newAgentId: string }>,
    toDelete: string[],
    familyGroups?: SessionFamilyGroup[],
  ): Promise<SessionPlanCounts>;
}

export interface IntegrationStorage {
  replaceIntegrationConnection(
    data: ReplaceIntegrationConnection,
    verify: VerifyIntegrationCredentials,
    eventFactory?: FactualEventFactory<IntegrationConnection, IntegrationConnection | null>,
  ): Promise<IntegrationConnection>;
  getIntegrationConnection(
    identity: IntegrationConnectionLookup,
  ): Promise<IntegrationConnection | null>;
  getIntegrationConnectionById(connectionId: string): Promise<IntegrationConnection | null>;
  assignUnassignedIntegrationConnection(
    connectionId: string,
    projectId: string,
    eventFactory?: FactualEventFactory<IntegrationConnection, IntegrationConnection>,
  ): Promise<IntegrationConnection>;
  listIntegrationConnectionsByLegacySourceConnectionId(
    legacySourceConnectionId: string,
  ): Promise<IntegrationConnection[]>;
  listIntegrationConnections(projectId?: string): Promise<IntegrationConnection[]>;
  /**
   * Claimed VM only: makes the rows exactly `connections` (skipping projects this VM
   * does not hold), with empty credentials and subtask sync off, and applies `links` in
   * the same transaction. Emits no event.
   */
  replaceDeliveredIntegrationConnections(
    connections: readonly DeliveredIntegrationConnection[],
    links?: DeliveredLinkSync,
  ): Promise<DeliveredIntegrationsResult>;
  /** Claimed VM: the projects home seeded and the receipts it has not acknowledged. */
  readExternalLinkSyncState(): Promise<{ seededProjectIds: string[]; pendingReceipts: number }>;
  /** The project's ordinary links in replica row shape, for a VM seed. */
  listOrdinaryExternalTaskLinkRows(projectId: string): Promise<ReplicaExternalTaskLinkRow[]>;
  /** Ids of the VM link receipts this instance applied for these projects. */
  listExternalLinkReceiptIds(projectIds: readonly string[]): Promise<string[]>;
  getIntegrationConnectionCredentials(
    identity: IntegrationConnectionLookup,
  ): Promise<IntegrationCredentials | null>;
  getIntegrationConnectionCredentialsById(
    connectionId: string,
  ): Promise<IntegrationCredentials | null>;
  /** Moves legacy credential rows to the Vault key; see `migrateStoredSecrets`. */
  migrateIntegrationCredentialsToVault(): Promise<VaultStoreMigrationResult>;
  disconnectIntegrationConnection(
    identity: IntegrationConnectionLookup,
    eventFactory?: (connection: IntegrationConnection) => PreparedEvent | null,
    options?: { acknowledgeOrphanRisk?: boolean },
  ): Promise<boolean>;
  disconnectIntegrationConnectionById(
    connectionId: string,
    eventFactory?: (connection: IntegrationConnection) => PreparedEvent | null,
    options?: { acknowledgeOrphanRisk?: boolean },
  ): Promise<boolean>;
  disconnectUnassignedIntegrationConnection(
    connectionId: string,
    eventFactory?: (connection: IntegrationConnection) => PreparedEvent | null,
    options?: { acknowledgeOrphanRisk?: boolean },
  ): Promise<boolean>;
  updateIntegrationConnectionSyncSetting(
    identity: IntegrationConnectionLookup,
    subtaskSyncEnabled: boolean,
    eventFactory?: FactualEventFactory<IntegrationConnection, IntegrationConnection>,
  ): Promise<IntegrationConnection>;
  updateIntegrationConnectionSyncSettingById(
    connectionId: string,
    subtaskSyncEnabled: boolean,
    eventFactory?: FactualEventFactory<IntegrationConnection, IntegrationConnection>,
  ): Promise<IntegrationConnection>;
  createExternalTaskLink(data: CreateExternalTaskLink): Promise<ExternalTaskLink>;
  listProjectionIdsReleasedByEpicLinkChange(
    epicId: string,
    change: EpicExternalTaskChange,
  ): Promise<string[]>;
  updateLinkedEpic(
    input: LinkedEpicUpdateInput,
    events: LinkedEpicUpdateEventFactories,
  ): Promise<EpicAgentCascadeUpdateResult & { externalTask: EpicExternalTaskOutcome }>;
  /**
   * Gives the epic its one ordinary link, joining the caller's transaction
   * when there is one. Rechecks the connection epoch, then refuses with
   * `EPIC_ALREADY_LINKED` or `EXTERNAL_TASK_ALREADY_LINKED` (`details.epicId`).
   * Releases the epic's own managed-subtask projections and their
   * recognition links first: the explicit link wins. When the epic's link is
   * to the same task and its connection is gone, it is rebound in place to
   * the input connection instead (same id, `rebound: true`).
   */
  setEpicExternalTaskLink(
    epicId: string,
    link: ExternalTaskLinkInput,
    eventFactory?: (link: ExternalTaskLink) => PreparedEvent | null,
    options?: ExternalTaskLinkWriteOptions,
  ): Promise<ExternalTaskLinkChangeResult>;
  /**
   * Deletes the epic's ordinary link (the exact `linkId` when given), joining
   * the caller's transaction when there is one. Also deletes every managed
   * projection whose parent source is that link, and their recognition
   * links, and removes the epic's import idempotency key of that task. Remote subtasks stay;
   * nothing here calls a vendor.
   */
  deleteExternalTaskLink(
    epicId: string,
    linkId: string | null,
    eventFactory?: (link: ExternalTaskLink) => PreparedEvent | null,
    options?: ExternalTaskLinkWriteOptions,
  ): Promise<ExternalTaskLinkChangeResult>;
  /**
   * Refuses with `EXTERNAL_TASK_ESTIMATE_PENDING` when deleting the epic's ordinary link
   * `linkId` would leave a remote task with a pending estimate and no link in its project:
   * that link or a recognition link of a managed projection it parents. Changes nothing.
   * Refuses a managed `linkId` with `EXTERNAL_TASK_LINK_MANAGED`.
   * Returns the tasks of the links the deletion would remove.
   */
  assertExternalLinkReleaseAllowed(
    epicId: string,
    linkId: string,
  ): Promise<ExternalEstimateLogIdentity[]>;
  /**
   * Home, one transaction, before each dispatch of an unlink to the VM:
   * `assertExternalLinkReleaseAllowed`, then records the dispatch as an open attempt and
   * returns its id (null when the epic no longer has the link). While an attempt of
   * `linkId` is open and home's copy has the link, `prepareExternalEstimateLogOperation`
   * refuses the tasks it removes with reason `external_task_unlink_pending`.
   */
  beginExternalLinkRelease(epicId: string, linkId: string): Promise<string | null>;
  /**
   * Closes `attempt` (when given: the VM answered it and changed nothing), and every
   * attempt of `linkId` once home's copy has dropped the link. Other attempts stay open.
   */
  closeExternalLinkReleaseAttempt(linkId: string, attempt: string | null): Promise<void>;
  /**
   * Claimed VM, one transaction: the task's current link in the project wins
   * (`created: false`); else an epic of an earlier import that never got its link (found
   * by idempotency key), or a new epic, gets the link and its `set` receipt. An unlink
   * clears the key, so it never brings back a deliberately unlinked epic.
   */
  importHostedExternalTask(
    data: ImportHostedExternalTask,
    epicCreatedEvent?: (epic: Epic) => PreparedEvent | null,
  ): Promise<ImportHostedExternalTaskResult>;
  createEpicWithExternalTaskLink(
    data: CreateEpicWithExternalTaskLink,
    eventFactory?: (result: CreateEpicWithExternalTaskLinkResult) => PreparedEvent | null,
  ): Promise<CreateEpicWithExternalTaskLinkResult>;
  /** Single-link lookup scoped to one project's durable task identity. */
  findExternalTaskLink(
    projectId: string,
    provider: IntegrationProvider,
    remoteScopeKey: string,
    remoteTaskId: string,
  ): Promise<ExternalTaskLink | null>;
  listExternalTaskLinksByRemoteScope(
    provider: IntegrationProvider,
    remoteScopeKey: string,
  ): Promise<ExternalTaskLink[]>;
  listExternalTaskLinksByRemoteTask(
    provider: IntegrationProvider,
    remoteTaskId: string,
  ): Promise<ExternalTaskLink[]>;
  listExternalTaskLinksForEpic(epicId: string): Promise<ExternalTaskLink[]>;
  listExternalTaskLinksForEpics(epicIds: string[]): Promise<ExternalTaskLink[]>;
  createExternalManagedSubtaskLink(
    data: CreateExternalManagedSubtaskLink,
  ): Promise<ExternalManagedSubtaskLink>;
  getExternalManagedSubtaskLink(id: string): Promise<ExternalManagedSubtaskLink>;
  listExternalManagedSubtaskLinksByProvider(
    provider: IntegrationProvider,
  ): Promise<ExternalManagedSubtaskLink[]>;
  listExternalManagedSubtaskLinksByConnection(
    connectionId: string,
  ): Promise<ExternalManagedSubtaskLink[]>;
  listExternalManagedSubtaskLinksForEpicSnapshot(
    epicIdSnapshot: string,
  ): Promise<ExternalManagedSubtaskLink[]>;
  listExternalManagedSubtaskLinksByParentSourceLink(
    parentSourceLinkId: string,
  ): Promise<ExternalManagedSubtaskLink[]>;
  /**
   * Updates projection metadata. Moving a confirmed row to another connection also moves its recognition
   * link, in the same transaction.
   */
  updateExternalManagedSubtaskLink(
    id: string,
    data: UpdateExternalManagedSubtaskLink,
  ): Promise<ExternalManagedSubtaskLink>;
  transitionExternalManagedSubtaskLink(
    id: string,
    event: ManagedSubtaskEvent,
    plainFields?: ManagedSubtaskPlainUpdate,
  ): Promise<ExternalManagedSubtaskLink>;
  findRecognizedManagedSubtask(
    epicId: string,
    provider: IntegrationProvider,
    remoteScopeKey: string,
    remoteTaskId: string,
  ): Promise<ExternalManagedSubtaskLink | null>;
  confirmExternalManagedSubtaskLink(
    data: ConfirmExternalManagedSubtaskLink,
  ): Promise<ConfirmExternalManagedSubtaskLinkResult>;
  removeExternalManagedSubtaskLink(
    id: string,
    observedFence?: ManagedSubtaskFence,
    eventFactory?: ManagedSubtaskRemovalEventFactory,
  ): Promise<boolean>;
}

export interface ExternalEstimateLogStorage {
  getExternalEstimateLogState(
    identity: ExternalEstimateLogIdentity,
  ): Promise<ExternalEstimateLogState | null>;
  getExternalEstimateLogDailyCheckpoint(
    identity: ExternalEstimateLogIdentity,
  ): Promise<ExternalEstimateLogDailyCheckpoint | null>;
  /**
   * Explicitly remote-global internal probe for pending protection and
   * attribution inspection; never a public listing. Callers apply
   * project-aware predicates to the results.
   */
  listExternalEstimateLogStatesByRemoteTask(
    provider: IntegrationProvider,
    remoteTaskId: string,
  ): Promise<ExternalEstimateLogState[]>;
  /**
   * Exact-identity read of history still owned by the reserved legacy
   * identity. Deliberately ignores the requesting project's id; services
   * authorize project, connection, and link before exposing the result.
   */
  findUnassignedExternalEstimateLogCheckpoint(
    provider: IntegrationProvider,
    remoteScopeKey: string,
    remoteTaskId: string,
  ): Promise<ExternalEstimateLogState | null>;
  /**
   * Atomic one-time ownership recovery: moves the complete legacy scalar
   * state and every dated row to the claiming project under link,
   * connection-epoch, and revision revalidation. Concurrent claims produce
   * exactly one winner.
   */
  assignUnassignedExternalEstimateLogCheckpoint(
    data: AssignUnassignedExternalEstimateLogCheckpoint,
  ): Promise<ExternalEstimateLogDailyCheckpoint>;
  listExternalEstimateLoggedMinutes(
    provider: IntegrationProvider,
    identities: ReadonlyArray<{
      projectId: string;
      remoteScopeKey: string;
      remoteTaskId: string;
    }>,
  ): Promise<ExternalEstimateLoggedMinutesEntry[]>;
  setExternalEstimateLoggedMinutes(
    data: SetExternalEstimateLoggedMinutes,
  ): Promise<ExternalEstimateLogState>;
  prepareExternalEstimateLogOperation(
    data: PrepareExternalEstimateLogOperation,
  ): Promise<ExternalEstimateLogState>;
  markExternalEstimateLogOperationOutcomeUnknown(
    data: ExternalEstimateLogOperationMutation,
  ): Promise<ExternalEstimateLogState>;
  confirmExternalEstimateLogOperation(
    data: ExternalEstimateLogOperationMutation,
  ): Promise<ExternalEstimateLogState>;
  clearExternalEstimateLogOperation(
    data: ExternalEstimateLogOperationMutation,
  ): Promise<ExternalEstimateLogState>;
  storeExternalEstimateLogResolution(
    data: StoreExternalEstimateLogResolution,
  ): Promise<ExternalEstimateLogState>;
  applyExternalEstimateLogResolution(
    data: ExternalEstimateLogOperationMutation,
  ): Promise<ExternalEstimateLogState>;
}

/** Synchronous reads and writes for compound project mutations. Writes require an exact owner. */
export interface TransactionalStorage {
  assertProjectDeletable(id: string): void;
  listTracksSync(projectId: string): Track[];
  updateTrackInTransaction(id: string, data: UpdateTrack): Track;
  activateTrackInTransaction(id: string, data: ActivateTrack): Track;
  bindTrackForkChildInTransaction(id: string, childSessionId: string): void;
  deleteTrackStackInTransaction(id: string): void;
  listVaultFamilyAccessSync(filter?: { projectId?: string }): VaultFamilyAccess[];
  setVaultFamilyAccessInTransaction(
    projectId: string,
    access: VaultGrantAccess,
  ): VaultFamilyAccess[];
  createProjectShellInTransaction(
    data: CreateProject,
    options?: CreateProjectWithTemplateOptions,
  ): Project;
  createStatusInTransaction(data: CreateStatus): Status;
  updateStatusInTransaction(id: string, data: UpdateStatus): Status;
  deleteStatusInTransaction(id: string): void;
  getStatusSync(id: string): Status;
  listStatusesSync(projectId: string, options?: ListOptions): ListResult<Status>;
  updateEpicsStatusInTransaction(oldStatusId: string, newStatusId: string): number;
  /**
   * The optional hook runs after the Epic and tags exist but before the durable event is
   * appended. It runs inside the caller-owned transaction; throwing rolls back all three.
   */
  createEpicInTransaction(
    data: CreateEpic,
    eventFactory?: (epic: Epic) => PreparedEvent | null,
    beforeEventAppend?: EpicBeforeEventAppend,
  ): Epic;
  updateEpicInTransaction(
    id: string,
    data: UpdateEpic,
    expectedVersion: number,
    eventFactory?: FactualEventFactory<Epic, Epic>,
  ): Epic;
  getEpicSync(id: string): Epic;
  listEpicsSync(projectId: string, options?: ListOptions): ListResult<Epic>;
  getWorkspaceEpicsByIdPrefixSync(
    focal: string | { projectId: string },
    prefix: string,
    options?: EpicRelationReadOptions,
  ): EpicRelationCandidate[];
  setEpicRelationInTransaction(
    data: SetEpicRelation,
    context?: EpicRelationWriteContext,
  ): SetEpicRelationResult;
  findExternalTaskLinkSync(
    projectId: string,
    provider: IntegrationProvider,
    remoteScopeKey: string,
    remoteTaskId: string,
  ): ExternalTaskLink | null;
  /**
   * Writes the link row for an epic of a remote-owned project after the host
   * created that epic. Home owns link rows, so this write skips the project
   * write gate; use `createExternalTaskLink` for every other link.
   */
  createRemoteProjectExternalTaskLinkInTransaction(data: CreateExternalTaskLink): ExternalTaskLink;
  setEpicExternalTaskLinkInTransaction(
    epicId: string,
    link: ExternalTaskLinkInput,
    eventFactory?: (link: ExternalTaskLink) => PreparedEvent | null,
    options?: ExternalTaskLinkWriteOptions,
  ): ExternalTaskLinkChangeResult;
  deleteExternalTaskLinkInTransaction(
    epicId: string,
    linkId: string | null,
    eventFactory?: (link: ExternalTaskLink) => PreparedEvent | null,
    options?: ExternalTaskLinkWriteOptions,
  ): ExternalTaskLinkChangeResult;
  createPromptInTransaction(data: CreatePrompt): Prompt;
  deletePromptInTransaction(id: string): void;
  listPromptsSync(filters?: PromptListFilters): ListResult<PromptSummary>;
  listProvidersSync(options?: ListOptions): ListResult<Provider>;
  createAgentProfileInTransaction(data: CreateAgentProfile): AgentProfile;
  deleteAgentProfileInTransaction(id: string): void;
  /**
   * Renames each listed profile of the project to a unique temporary name and clears its family,
   * so new profiles can take the names. Saved presets are not rewritten.
   */
  parkAgentProfilesInTransaction(projectId: string, profileIds: string[]): void;
  getAgentProfileSync(id: string): AgentProfile;
  listAgentProfilesSync(options?: ProfileListOptions): ListResult<AgentProfile>;
  listProjectProfilePromptLinksSync(
    projectId: string,
  ): Array<{ profileId: string; promptId: string }>;
  createProfileProviderConfigInTransaction(
    data: CreateProfileProviderConfig,
  ): ProfileProviderConfig;
  getProfileProviderConfigSync(id: string): ProfileProviderConfig;
  listProfileProviderConfigsByProfileSync(profileId: string): ProfileProviderConfig[];
  listProfileProviderConfigsByIdsSync(ids: string[]): ProfileProviderConfig[];
  createAgentInTransaction(data: CreateAgent): Agent;
  updateAgentInTransaction(id: string, data: UpdateAgent): Agent;
  deleteAgentInTransaction(id: string, options: DeleteAgentOptions): AgentDeleteResult;
  getAgentSync(id: string): Agent;
  getProviderSync(id: string): Provider;
  listAgentsSync(
    projectId: string,
    scope: TrackScope,
    options?: ListOptions & AgentReadOptions,
  ): ListResult<Agent>;
  createWatcherInTransaction(data: CreateWatcher): Watcher;
  updateWatcherInTransaction(id: string, data: UpdateWatcher): Watcher;
  deleteWatcherInTransaction(id: string): void;
  getWatcherSync(id: string): Watcher | null;
  listWatchersSync(projectId: string): Watcher[];
  createSubscriberInTransaction(data: CreateSubscriber): Subscriber;
  deleteSubscriberInTransaction(id: string): void;
  listSubscribersSync(projectId: string): Subscriber[];
  createScheduledEpicInTransaction(data: CreateScheduledEpic): ScheduledEpic;
  updateScheduledEpicInTransaction(
    id: string,
    data: UpdateScheduledEpic,
    expectedVersion: number,
    options?: UpdateScheduledEpicOptions,
  ): ScheduledEpic;
  deleteScheduledEpicInTransaction(id: string): void;
  getScheduledEpicSync(id: string): ScheduledEpic;
  listScheduledEpicsSync(
    projectId: string,
    options?: ListScheduledEpicsOptions,
  ): ListResult<ScheduledEpic>;
  listProjectOpenScheduledEpicRunsSync(
    projectId: string,
  ): Array<Pick<ScheduledEpicRun, 'id' | 'scheduleId'>>;
  parkSessionsFromAgentsInTransaction(agentIds: string[]): Map<string, string[]>;
  applySessionPlanInTransaction(
    toReassign: Array<{ sessionId: string; newAgentId: string }>,
    toDelete: string[],
    familyGroups?: SessionFamilyGroup[],
  ): SessionPlanCounts;
}

export interface StorageService
  extends ProjectStorage,
    ProjectWorkspaceStorage,
    RemoteStorage,
    ProviderAuthStorage,
    VaultKeySlotStorage,
    VaultEntryStorage,
    ProjectReplicaStorage,
    ProjectHostStorage,
    StatusStorage,
    EpicStorage,
    GateEventStorage,
    WorkEventStorage,
    PromptStorage,
    TagStorage,
    ProviderStorage,
    ProviderPluginPolicyStorage,
    SkillSourceStorage,
    AgentProfileStorage,
    ProfileProviderConfigStorage,
    AgentStorage,
    RecordStorage,
    TrackStorage,
    WorktreeStorage,
    GuestStorage,
    WatcherStorage,
    SubscriberStorage,
    ReviewStorage,
    ScheduledEpicStorage,
    SessionStorage,
    IntegrationStorage,
    ExternalEstimateLogStorage,
    TransactionalStorage {}

export const STORAGE_SERVICE = 'STORAGE_SERVICE';
