import { sql } from 'drizzle-orm';
import {
  sqliteTable,
  text,
  integer,
  real,
  unique,
  uniqueIndex,
  index,
  foreignKey,
  primaryKey,
  check,
  type AnySQLiteColumn,
} from 'drizzle-orm/sqlite-core';
import { GATE_DECISIONS, GATE_FINDING_TIERS, GATE_REQUEST_KINDS } from '../models/domain.models';

export const DEFAULT_PROJECT_WORKSPACE_ID = '0defa017-0000-4000-8000-000000000001';

export const projectWorkspaces = sqliteTable(
  'project_workspaces',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
    position: integer('position').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    nameUniqueCi: uniqueIndex('project_workspaces_name_ci_idx').on(sql`lower(${table.name})`),
    positionIdx: index('project_workspaces_position_idx').on(table.position, table.id),
  }),
);

// Projects
export const projects = sqliteTable('projects', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull().default(DEFAULT_PROJECT_WORKSPACE_ID),
  name: text('name').notNull(),
  description: text('description'),
  rootPath: text('root_path').notNull(),
  isTemplate: integer('is_template', { mode: 'boolean' }).notNull().default(false),
  isPrivate: integer('is_private', { mode: 'boolean' }).default(false),
  ownerUserId: text('owner_user_id'), // Optional, for cloud mode
  // Set while a remote handoff freezes project writes on this instance; local-only, never replicated.
  frozenAt: text('frozen_at'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const vmProviderConnections = sqliteTable('vm_provider_connections', {
  id: text('id').primaryKey(),
  kind: text('kind', { enum: ['proxmox'] }).notNull(),
  name: text('name').notNull(),
  apiUrl: text('api_url').notNull(),
  node: text('node').notNull(),
  pool: text('pool').notNull(),
  storage: text('storage').notNull(),
  imageStorage: text('image_storage').notNull(),
  bridge: text('bridge').notNull(),
  vmidMin: integer('vmid_min').notNull(),
  vmidMax: integer('vmid_max').notNull(),
  namePrefix: text('name_prefix').notNull(),
  tag: text('tag').notNull(),
  sslFingerprint: text('ssl_fingerprint').notNull(),
  caPem: text('ca_pem'),
  tokenId: text('token_id').notNull(),
  tokenSecretCiphertext: text('token_secret_ciphertext').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// Remotes (host connection records at home; unused on LAN)
export const remotes = sqliteTable(
  'remotes',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    baseUrl: text('base_url'),
    kind: text('kind', { enum: ['address', 'proxmox'] }).notNull(),
    vmProviderConnectionId: text('vm_provider_connection_id').references(
      () => vmProviderConnections.id,
      { onDelete: 'restrict' },
    ),
    vmIdentity: text('vm_identity'),
    vmSpecJson: text('vm_spec_json'),
    // Encrypted VM API key; read only through the dedicated credential accessor.
    credentialCiphertext: text('credential_ciphertext'),
    // The VM's self-signed certificate (PEM); every call to the VM is pinned to it.
    tlsCertificate: text('tls_certificate'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    nameUniqueCi: uniqueIndex('remotes_name_ci_idx').on(sql`lower(${table.name})`),
    addressRequiresBaseUrl: check(
      'remotes_address_requires_base_url',
      sql`${table.kind} = 'proxmox' OR ${table.baseUrl} IS NOT NULL`,
    ),
  }),
);

// Remote Project Bindings (project<->remote attachment state)
export const remoteProjectBindings = sqliteTable(
  'remote_project_bindings',
  {
    projectId: text('project_id')
      .primaryKey()
      .references(() => projects.id, { onDelete: 'cascade' }),
    remoteId: text('remote_id')
      .notNull()
      .references(() => remotes.id, { onDelete: 'restrict' }),
    state: text('state', { enum: ['attaching', 'remote', 'detaching', 'failed'] }).notNull(),
    hostCursor: text('host_cursor'),
    // Last live-sync apply failure; `state` stays `remote` while the host owns the project.
    syncError: text('sync_error'),
    syncFailedAt: text('sync_failed_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    remoteIdIdx: index('remote_project_bindings_remote_id_idx').on(table.remoteId),
  }),
);

// Remote Operations (saved, resumable step lists for connect/disconnect and remote lifecycle)
export const remoteOperations = sqliteTable(
  'remote_operations',
  {
    id: text('id').primaryKey(),
    kind: text('kind', {
      enum: [
        'attach',
        'detach',
        'force_sync',
        'git_owner',
        'create_vm',
        'destroy_vm',
        'claim',
        'install_host',
        'reset_vm',
        'update_host',
        'update_logins',
      ],
    }).notNull(),
    remoteId: text('remote_id')
      .notNull()
      .references(() => remotes.id, { onDelete: 'cascade' }),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'set null' }),
    state: text('state', { enum: ['running', 'failed', 'done', 'cancelled'] }).notNull(),
    // JSON array of { id, label, state, startedAt, endedAt, error }.
    steps: text('steps').notNull(),
    // JSON object: operation input and values steps hand to later steps (cursor, forced-loss report).
    details: text('details').notNull().default('{}'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    remoteIdIdx: index('remote_operations_remote_id_idx').on(table.remoteId),
    // A failed operation still holds its project until it is retried to completion or cancelled.
    openProjectUnique: uniqueIndex('remote_operations_open_project_idx')
      .on(table.projectId)
      .where(sql`${table.state} IN ('running', 'failed')`),
  }),
);

// Provider auth vault entries (login material for VM claims; home-only, never replicated).
// Deleting a remote releases the families it had checked out.
export const providerAuthEntries = sqliteTable(
  'provider_auth_entries',
  {
    id: text('id').primaryKey(),
    provider: text('provider').notNull(),
    // static = reusable by many VMs at once; family = checked out to one remote at a time.
    kind: text('kind', { enum: ['static', 'family'] }).notNull(),
    label: text('label').notNull(),
    // AES-GCM envelope from IntegrationCredentialCipher; only the claim path decrypts.
    payloadCiphertext: text('payload_ciphertext').notNull(),
    payloadKind: text('payload_kind', {
      enum: ['env', 'files', 'opencode-entry', 'opencode-entries'],
    }).notNull(),
    checkedOutRemoteId: text('checked_out_remote_id').references(() => remotes.id, {
      onDelete: 'set null',
    }),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    lastVerifiedAt: text('last_verified_at'),
    lastWritebackAt: text('last_writeback_at'),
  },
  (table) => ({
    checkedOutIdx: index('provider_auth_entries_remote_id_idx').on(table.checkedOutRemoteId),
    providerIdx: index('provider_auth_entries_provider_idx').on(table.provider),
  }),
);

/**
 * Wrapped copies of the Vault data key, one per unlock method. Home-only: no
 * replica, export or template carries these rows. Keys never appear here in
 * plaintext; see `apps/local-app/src/modules/vault/vault-crypto.ts`.
 */
export const vaultKeySlots = sqliteTable(
  'vault_key_slots',
  {
    id: text('id').primaryKey(),
    vaultId: text('vault_id').notNull(),
    kind: text('kind', { enum: ['keystore', 'recovery', 'file'] }).notNull(),
    dekVersion: integer('dek_version').notNull(),
    wrappedDek: text('wrapped_dek').notNull(),
    // OS credential store account of a `keystore` slot.
    keystoreAccount: text('keystore_account'),
    // JSON scrypt parameters of a `recovery` slot.
    kdfParams: text('kdf_params'),
    // Recovery code sealed under the data key until the user confirms it was saved.
    pendingRecoveryCode: text('pending_recovery_code'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    kindVersionUnique: uniqueIndex('vault_key_slots_kind_version_idx').on(
      table.kind,
      table.dekVersion,
    ),
    kindCheck: check(
      'vault_key_slots_kind_check',
      sql`${table.kind} IN ('keystore', 'recovery', 'file')`,
    ),
  }),
);

/**
 * Agent secrets of the Vault. No replica, export or template carries these rows.
 * At home, `value_ciphertext` is sealed under the Vault data key; no route returns it.
 * On a claimed VM, the rows are home's pushed snapshot and `value_ciphertext` is
 * empty: values live only in the tmpfs cache (`vault-vm-cache.service.ts`).
 * A null `project_id` is a global entry.
 */
export const vaultEntries = sqliteTable(
  'vault_entries',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    kind: text('kind', { enum: ['secret', 'file'] }).notNull(),
    description: text('description').notNull(),
    valueCiphertext: text('value_ciphertext').notNull(),
    // Grows when the delivered name or value changes, so a session can tell it holds an old copy.
    revision: integer('revision').notNull().default(1),
    // Policy, not content: a change never moves `revision`, so a VM's value cache stays valid.
    approvalRequired: integer('approval_required', { mode: 'boolean' }).notNull().default(false),
    lastUsedAt: text('last_used_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    globalNameUnique: uniqueIndex('vault_entries_global_name_idx')
      .on(table.name)
      .where(sql`${table.projectId} IS NULL`),
    projectNameUnique: uniqueIndex('vault_entries_project_name_idx')
      .on(table.projectId, table.name)
      .where(sql`${table.projectId} IS NOT NULL`),
    kindCheck: check('vault_entries_kind_check', sql`${table.kind} IN ('secret', 'file')`),
  }),
);

/**
 * Per-project access to a Vault entry. A null `family_slug` grants every agent of
 * the project; otherwise only agents whose profile has that family (stored lowercase).
 */
export const vaultEntryGrants = sqliteTable(
  'vault_entry_grants',
  {
    id: text('id').primaryKey(),
    entryId: text('entry_id')
      .notNull()
      .references(() => vaultEntries.id, { onDelete: 'cascade' }),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    familySlug: text('family_slug'),
    createdAt: text('created_at').notNull(),
  },
  (table) => ({
    allAgentsUnique: uniqueIndex('vault_entry_grants_all_idx')
      .on(table.entryId, table.projectId)
      .where(sql`${table.familySlug} IS NULL`),
    familyUnique: uniqueIndex('vault_entry_grants_family_idx')
      .on(table.entryId, table.projectId, table.familySlug)
      .where(sql`${table.familySlug} IS NOT NULL`),
    projectIdx: index('vault_entry_grants_project_idx').on(table.projectId),
  }),
);

/**
 * Which agents of a project may use the Vault at all; entry grants apply only inside it.
 * No row: the Vault is off for the project. A null `family_slug` admits every agent,
 * profiles without a family included; otherwise only that family (stored lowercase).
 * No replica carries these rows. Exports and templates carry the access as `vaultAccess`
 * (mode and current-profile slugs only); see docs/project-export-import.md#vault-access.
 */
export const vaultFamilyAccess = sqliteTable(
  'vault_family_access',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    familySlug: text('family_slug'),
    createdAt: text('created_at').notNull(),
  },
  (table) => ({
    allFamiliesUnique: uniqueIndex('vault_family_access_all_idx')
      .on(table.projectId)
      .where(sql`${table.familySlug} IS NULL`),
    familyUnique: uniqueIndex('vault_family_access_family_idx')
      .on(table.projectId, table.familySlug)
      .where(sql`${table.familySlug} IS NOT NULL`),
  }),
);

/**
 * "Never ask again" for one agent family: agents of that family in the project use a
 * gated entry without an approval prompt. Separate from `vault_entry_grants`, whose
 * "all agents" write replaces the family rows. Home-only: no replica, export or
 * template carries these rows; a claimed VM gets them only in the Vault push.
 */
export const vaultUseFamilyApprovals = sqliteTable(
  'vault_use_family_approvals',
  {
    id: text('id').primaryKey(),
    entryId: text('entry_id')
      .notNull()
      .references(() => vaultEntries.id, { onDelete: 'cascade' }),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    familySlug: text('family_slug').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => ({
    familyUnique: uniqueIndex('vault_use_family_approvals_family_idx').on(
      table.entryId,
      table.projectId,
      table.familySlug,
    ),
    projectIdx: index('vault_use_family_approvals_project_idx').on(table.projectId),
  }),
);

export const pairedDeviceWorkspaceGrants = sqliteTable(
  'paired_device_workspace_grants',
  {
    deviceKid: text('device_kid').notNull(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => projectWorkspaces.id, { onDelete: 'cascade' }),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.deviceKid, table.workspaceId] }),
  }),
);

// Statuses (Kanban columns)
export const statuses = sqliteTable(
  'statuses',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    label: text('label').notNull(),
    color: text('color').notNull(),
    position: integer('position').notNull(),
    mcpHidden: integer('mcp_hidden', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    projectPositionIdx: uniqueIndex('statuses_project_position_idx').on(
      table.projectId,
      table.position,
    ),
  }),
);

// Providers (AI provider configurations)
export const providers = sqliteTable('providers', {
  id: text('id').primaryKey(),
  name: text('name').notNull().unique(), // 'claude', 'codex', etc.
  binPath: text('bin_path'), // path to provider binary, null if not configured
  mcpConfigured: integer('mcp_configured', { mode: 'boolean' }).notNull().default(false),
  mcpEndpoint: text('mcp_endpoint'),
  mcpRegisteredAt: text('mcp_registered_at'),
  autoCompactThreshold: integer('auto_compact_threshold'), // CLAUDE_AUTOCOMPACT_PCT_OVERRIDE value (1-100), null = don't inject
  claudeLaunchSettingsJson: text('claude_launch_settings_json'),
  env: text('env'),
  vmOwned: integer('vm_owned', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// Explicit DevChain-wide plugin policy. Missing rows inherit the provider's native state.
export const providerPluginDefaults = sqliteTable(
  'provider_plugin_defaults',
  {
    providerId: text('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'cascade' }),
    pluginId: text('plugin_id').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    providerPluginUnique: unique('provider_plugin_defaults_provider_plugin_unique').on(
      table.providerId,
      table.pluginId,
    ),
  }),
);

// Explicit project policy. Missing rows inherit the matching DevChain-wide default.
export const projectProviderPluginOverrides = sqliteTable(
  'project_provider_plugin_overrides',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    providerId: text('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'cascade' }),
    pluginId: text('plugin_id').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    projectProviderPluginUnique: unique(
      'project_provider_plugin_overrides_project_provider_plugin_unique',
    ).on(table.projectId, table.providerId, table.pluginId),
  }),
);

// Provider Models (supported model variants per provider)
export const providerModels = sqliteTable(
  'provider_models',
  {
    id: text('id').primaryKey(),
    providerId: text('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    position: integer('position').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    // Case-insensitive uniqueness per provider to prevent duplicate model names.
    providerNameUniqueCi: uniqueIndex('provider_models_provider_name_ci_idx').on(
      table.providerId,
      sql`lower(${table.name})`,
    ),
    // Supports ordered list queries by provider.
    providerPositionIdx: index('provider_models_provider_position_idx').on(
      table.providerId,
      table.position,
    ),
  }),
);

// Provider Efforts (supported reasoning effort levels per provider)
export const providerEfforts = sqliteTable(
  'provider_efforts',
  {
    id: text('id').primaryKey(),
    providerId: text('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    position: integer('position').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    // Case-insensitive uniqueness per provider to prevent duplicate effort names.
    providerEffortNameUniqueCi: uniqueIndex('provider_efforts_provider_name_ci_idx').on(
      table.providerId,
      sql`lower(${table.name})`,
    ),
    // Supports ordered list queries by provider.
    providerEffortPositionIdx: index('provider_efforts_provider_position_idx').on(
      table.providerId,
      table.position,
    ),
  }),
);

// Provider Env Scopes (per-project scoping for provider-level env vars)
export const providerEnvScopes = sqliteTable(
  'provider_env_scopes',
  {
    providerId: text('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'cascade' }),
    envKey: text('env_key').notNull(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    createdAt: text('created_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.providerId, table.envKey, table.projectId] }),
    projectIdIdx: index('provider_env_scopes_project_id_idx').on(table.projectId),
  }),
);

// Agent Profiles
// Note: providerId and options columns removed in migration 0031
// Provider configuration now lives in profile_provider_configs table
export const agentProfiles = sqliteTable(
  'agent_profiles',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }), // null = global (backfill)
    name: text('name').notNull(),
    familySlug: text('family_slug'), // Groups equivalent profiles across providers
    systemPrompt: text('system_prompt'),
    instructions: text('instructions'),
    temperature: integer('temperature'), // stored as integer, divide by 100 when using
    maxTokens: integer('max_tokens'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    projectNameUnique: uniqueIndex('agent_profiles_project_name_unique').on(
      table.projectId,
      table.name,
    ),
    // Ensure unique family_slug per project (profiles are now provider-independent)
    familyUnique: uniqueIndex('agent_profiles_family_unique')
      .on(table.projectId, table.familySlug)
      .where(sql`${table.familySlug} IS NOT NULL`),
  }),
);

// Profile Provider Configs (multiple provider configurations per profile)
export const profileProviderConfigs = sqliteTable(
  'profile_provider_configs',
  {
    id: text('id').primaryKey(),
    profileId: text('profile_id')
      .notNull()
      .references(() => agentProfiles.id, { onDelete: 'cascade' }),
    providerId: text('provider_id')
      .notNull()
      .references(() => providers.id),
    name: text('name').notNull(), // User-friendly name to distinguish configs
    description: text('description'),
    options: text('options'), // JSON string for provider-specific options
    env: text('env'), // JSON string for environment variables
    model: text('model'), // Structured default model selected from provider catalog
    effort: text('effort'), // Structured default effort selected from provider catalog
    position: integer('position').notNull().default(0), // Order within profile
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    profileIdIdx: index('profile_provider_configs_profile_id_idx').on(table.profileId),
    providerIdIdx: index('profile_provider_configs_provider_id_idx').on(table.providerId),
    profileNameUnique: uniqueIndex('profile_provider_configs_profile_name_idx').on(
      table.profileId,
      table.name,
    ),
    profilePositionUnique: uniqueIndex('profile_provider_configs_profile_position_idx').on(
      table.profileId,
      table.position,
    ),
  }),
);

export const tracks = sqliteTable(
  'tracks',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    branch: text('branch').notNull(),
    baseBranch: text('base_branch').notNull(),
    baseSha: text('base_sha').notNull(),
    status: text('status', { enum: ['creating', 'active', 'removing', 'failed'] }).notNull(),
    ownerAgentId: text('owner_agent_id').references((): AnySQLiteColumn => agents.id, {
      onDelete: 'set null',
    }),
    // Historical IDs must survive deletion and replication without session rows.
    forkRequestId: text('fork_request_id'),
    forkSourceSessionId: text('fork_source_session_id'),
    forkSourceAgentId: text('fork_source_agent_id'),
    forkRequestedName: text('fork_requested_name'),
    forkRequestedBaseBranch: text('fork_requested_base_branch'),
    forkCopiedAgentId: text('fork_copied_agent_id'),
    forkChildSessionId: text('fork_child_session_id'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    projectSlugUnique: uniqueIndex('tracks_project_slug_unique').on(
      table.projectId,
      sql`${table.slug} COLLATE NOCASE`,
    ),
    projectForkUnique: uniqueIndex('tracks_project_fork_request_unique').on(
      table.projectId,
      table.forkRequestId,
    ),
    statusCheck: check(
      'tracks_status_check',
      sql`${table.status} IN ('creating', 'active', 'removing', 'failed')`,
    ),
  }),
);

// Agents (project-specific instances)
export const agents = sqliteTable(
  'agents',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    isProjectOwner: integer('is_project_owner', { mode: 'boolean' }).notNull().default(false),
    trackId: text('track_id').references((): AnySQLiteColumn => tracks.id),
    profileId: text('profile_id')
      .notNull()
      .references(() => agentProfiles.id),
    providerConfigId: text('provider_config_id')
      .notNull()
      .references(() => profileProviderConfigs.id, { onDelete: 'restrict' }),
    modelOverride: text('model_override'),
    effortOverride: text('effort_override'),
    name: text('name').notNull(),
    description: text('description'),
    disabled: integer('disabled', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    projectOwnerUnique: uniqueIndex('idx_agents_project_owner')
      .on(table.projectId)
      .where(sql`${table.isProjectOwner} = 1`),
  }),
);

// Epics (work items)
export const epics = sqliteTable(
  'epics',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    trackId: text('track_id').references(() => tracks.id, { onDelete: 'set null' }),
    description: text('description'),
    statusId: text('status_id')
      .notNull()
      .references(() => statuses.id),
    parentId: text('parent_id'),
    agentId: text('agent_id'),
    createdBy: text('created_by'),
    version: integer('version').notNull().default(1),
    data: text('data', { mode: 'json' }), // JSON object
    skillsRequired: text('skills_required'),
    kind: text('kind', { enum: ['phase', 'remediation', 'backlog', 'general'] }),
    // No foreign keys: the recorded source IDs outlive the source epics.
    remediatesEpicId: text('remediates_epic_id'),
    remediatesTaskId: text('remediates_task_id'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    kindCheck: check(
      'epics_kind_check',
      sql`${table.kind} IS NULL OR ${table.kind} IN ('phase', 'remediation', 'backlog', 'general')`,
    ),
    projectIdIdx: index('epics_project_id_idx').on(table.projectId),
    parentIdIdx: index('epics_parent_id_idx').on(table.parentId),
    agentIdIdx: index('epics_agent_id_idx').on(table.agentId),
    parentFk: foreignKey({
      columns: [table.parentId],
      foreignColumns: [table.id],
      name: 'epics_parent_id_fk',
    }).onDelete('set null'),
    agentFk: foreignKey({
      columns: [table.agentId],
      foreignColumns: [agents.id],
      name: 'epics_agent_id_fk',
    }).onDelete('set null'),
  }),
);

export const epicRelations = sqliteTable(
  'epic_relations',
  {
    id: text('id').primaryKey(),
    leftEpicId: text('left_epic_id')
      .notNull()
      .references(() => epics.id, { onDelete: 'cascade' }),
    rightEpicId: text('right_epic_id')
      .notNull()
      .references(() => epics.id, { onDelete: 'cascade' }),
    type: text('type', { enum: ['related', 'blocks'] }).notNull(),
    direction: text('direction', {
      enum: ['none', 'left_to_right', 'right_to_left'],
    }).notNull(),
    createdBy: text('created_by', { enum: ['user', 'agent'] }),
    createdByAgentId: text('created_by_agent_id').references(() => agents.id, {
      onDelete: 'set null',
    }),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    pairUnique: uniqueIndex('epic_relations_pair_idx').on(table.leftEpicId, table.rightEpicId),
    rightEpicIdx: index('epic_relations_right_epic_id_idx').on(table.rightEpicId),
  }),
);

export const integrationConnections = sqliteTable(
  'integration_connections',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    provider: text('provider', { enum: ['clickup', 'jira'] }).notNull(),
    legacySourceConnectionId: text('legacy_source_connection_id'),
    credentialCiphertext: text('credential_ciphertext').notNull(),
    generation: integer('generation').notNull().default(1),
    subtaskSyncEnabled: integer('subtask_sync_enabled', { mode: 'boolean' })
      .notNull()
      .default(false),
    syncSettingRevision: integer('sync_setting_revision').notNull().default(1),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    projectProviderUnique: unique('integration_connections_project_provider_unique').on(
      table.projectId,
      table.provider,
    ),
    legacyProviderUnique: uniqueIndex('integration_connections_legacy_provider_unique')
      .on(table.provider)
      .where(sql`${table.projectId} IS NULL`),
    projectIdIdx: index('integration_connections_project_id_idx').on(table.projectId),
  }),
);

export const externalTaskLinks = sqliteTable(
  'external_task_links',
  {
    id: text('id').primaryKey(),
    epicId: text('epic_id')
      .notNull()
      .references(() => epics.id, { onDelete: 'cascade' }),
    // Owning project derived from the Epic; part of the durable task
    // identity so one remote task links once per project. No FK: the Epic
    // cascade already governs the link's lifetime.
    projectId: text('project_id').notNull(),
    connectionId: text('connection_id').references(() => integrationConnections.id, {
      onDelete: 'set null',
    }),
    provider: text('provider', { enum: ['clickup', 'jira'] }).notNull(),
    remoteScopeKey: text('remote_scope_key').notNull(),
    remoteTaskId: text('remote_task_id').notNull(),
    sourceSnapshot: text('source_snapshot', { mode: 'json' }).notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    projectRemoteIdentityUnique: unique('external_task_links_project_remote_identity_unique').on(
      table.projectId,
      table.provider,
      table.remoteScopeKey,
      table.remoteTaskId,
    ),
    epicIdIdx: index('external_task_links_epic_id_idx').on(table.epicId),
    connectionIdIdx: index('external_task_links_connection_id_idx').on(table.connectionId),
  }),
);

export const externalEstimateLogStates = sqliteTable(
  'external_estimate_log_states',
  {
    // Historical attribution owner. No FK on purpose: deleting the project,
    // Epic, link, or connection must never erase or transfer this history.
    projectId: text('project_id').notNull(),
    provider: text('provider', { enum: ['clickup', 'jira'] }).notNull(),
    remoteScopeKey: text('remote_scope_key').notNull(),
    remoteTaskId: text('remote_task_id').notNull(),
    loggedMinutes: integer('logged_minutes').notNull().default(0),
    revision: integer('revision').notNull().default(1),
    pendingOperationId: text('pending_operation_id'),
    pendingDeltaMinutes: integer('pending_delta_minutes'),
    pendingEstimateTotalMinutes: integer('pending_estimate_total_minutes'),
    pendingStartedAt: text('pending_started_at'),
    pendingConnectionId: text('pending_connection_id'),
    pendingConnectionGeneration: integer('pending_connection_generation'),
    pendingPhase: text('pending_phase', { enum: ['prepared', 'outcome_unknown'] }),
    pendingResolution: text('pending_resolution', { enum: ['logged', 'not_logged'] }),
    // Canonical IANA zone the dated ledger groups under. Null until the
    // first dated baseline binds one; a change is a rebind the service
    // gates for safety. pending_activity_date stays outside the pending
    // all-or-none CHECK: migrated legacy rows keep null while the
    // application requires a date on every new pending row.
    aggregationTimeZone: text('aggregation_time_zone'),
    pendingActivityDate: text('pending_activity_date'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    projectRemoteIdentityUnique: uniqueIndex(
      'external_estimate_log_states_project_remote_identity_idx',
    ).on(table.projectId, table.provider, table.remoteScopeKey, table.remoteTaskId),
    pendingOperationUnique: uniqueIndex('external_estimate_log_states_pending_operation_idx')
      .on(table.pendingOperationId)
      .where(sql`${table.pendingOperationId} IS NOT NULL`),
    nonnegativeLoggedMinutes: check(
      'external_estimate_log_states_logged_minutes_check',
      sql`${table.loggedMinutes} >= 0`,
    ),
    positiveRevision: check(
      'external_estimate_log_states_revision_check',
      sql`${table.revision} >= 1`,
    ),
    pendingComplete: check(
      'external_estimate_log_states_pending_complete_check',
      sql`(
        ${table.pendingOperationId} IS NULL
        AND ${table.pendingDeltaMinutes} IS NULL
        AND ${table.pendingEstimateTotalMinutes} IS NULL
        AND ${table.pendingStartedAt} IS NULL
        AND ${table.pendingConnectionId} IS NULL
        AND ${table.pendingConnectionGeneration} IS NULL
        AND ${table.pendingPhase} IS NULL
        AND ${table.pendingResolution} IS NULL
      ) OR (
        ${table.pendingOperationId} IS NOT NULL
        AND ${table.pendingDeltaMinutes} IS NOT NULL
        AND ${table.pendingDeltaMinutes} > 0
        AND ${table.pendingDeltaMinutes} * 60000 <= 604800000
        AND ${table.pendingEstimateTotalMinutes} IS NOT NULL
        AND ${table.pendingEstimateTotalMinutes} >= 0
        AND ${table.pendingStartedAt} IS NOT NULL
        AND ${table.pendingConnectionId} IS NOT NULL
        AND ${table.pendingConnectionGeneration} IS NOT NULL
        AND ${table.pendingConnectionGeneration} >= 1
        AND ${table.pendingPhase} IS NOT NULL
        AND ${table.pendingPhase} IN ('prepared', 'outcome_unknown')
        AND (
          ${table.pendingResolution} IS NULL
          OR ${table.pendingResolution} IN ('logged', 'not_logged')
        )
      )`,
    ),
  }),
);

// Dated estimate ledger. One row per owning project, remote identity, and
// local activity date under the state row's canonical zone. The composite
// primary key is the only key: identity prefix probes ride it, so a separate
// identity index would be redundant. No foreign key — the ledger must survive
// link and state deletion like the scalar checkpoint it accompanies.
export const externalEstimateLogDays = sqliteTable(
  'external_estimate_log_days',
  {
    projectId: text('project_id').notNull(),
    provider: text('provider', { enum: ['clickup', 'jira'] }).notNull(),
    remoteScopeKey: text('remote_scope_key').notNull(),
    remoteTaskId: text('remote_task_id').notNull(),
    activityDate: text('activity_date').notNull(),
    loggedMinutes: integer('logged_minutes').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    identityDatePrimary: primaryKey({
      name: 'external_estimate_log_days_project_identity_date_pk',
      columns: [
        table.projectId,
        table.provider,
        table.remoteScopeKey,
        table.remoteTaskId,
        table.activityDate,
      ],
    }),
    nonnegativeLoggedMinutes: check(
      'external_estimate_log_days_logged_minutes_check',
      sql`${table.loggedMinutes} >= 0`,
    ),
  }),
);

export const externalManagedSubtaskLinks = sqliteTable(
  'external_managed_subtask_links',
  {
    id: text('id').primaryKey(),
    epicId: text('epic_id').references(() => epics.id, { onDelete: 'set null' }),
    epicIdSnapshot: text('epic_id_snapshot').notNull(),
    parentEpicIdSnapshot: text('parent_epic_id_snapshot').notNull(),
    parentSourceLinkIdSnapshot: text('parent_source_link_id_snapshot').notNull(),
    connectionIdSnapshot: text('connection_id_snapshot').notNull(),
    provider: text('provider', { enum: ['clickup', 'jira'] }).notNull(),
    remoteScopeKey: text('remote_scope_key').notNull(),
    workAreaRemoteId: text('work_area_remote_id').notNull(),
    parentRemoteTaskId: text('parent_remote_task_id').notNull(),
    connectionGeneration: integer('connection_generation').notNull(),
    syncSettingRevision: integer('sync_setting_revision').notNull(),
    ownershipToken: text('ownership_token').notNull(),
    remoteTaskId: text('remote_task_id'),
    remoteKey: text('remote_key'),
    desiredVersion: integer('desired_version').notNull(),
    confirmedVersion: integer('confirmed_version'),
    desiredFingerprint: text('desired_fingerprint').notNull(),
    confirmedFingerprint: text('confirmed_fingerprint'),
    operationPhase: text('operation_phase', {
      enum: [
        'pre_dispatch',
        'dispatch_admitted',
        'outcome_unknown',
        'confirmed',
        'needs_attention',
      ],
    })
      .notNull()
      .default('pre_dispatch'),
    safeErrorCode: text('safe_error_code'),
    retryAt: text('retry_at'),
    tombstoneState: text('tombstone_state', {
      enum: ['active', 'local_deleted', 'move_out', 'orphan_risk'],
    })
      .notNull()
      .default('active'),
    tombstonedAt: text('tombstoned_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    projectionUnique: unique('external_managed_subtask_projection_unique').on(
      table.epicIdSnapshot,
      table.parentSourceLinkIdSnapshot,
    ),
    epicIdIdx: index('external_managed_subtask_epic_id_idx').on(table.epicId),
    providerPhaseIdx: index('external_managed_subtask_provider_phase_idx').on(
      table.provider,
      table.operationPhase,
    ),
    remoteIdentityIdx: index('external_managed_subtask_remote_identity_idx').on(
      table.provider,
      table.remoteScopeKey,
      table.remoteTaskId,
    ),
    retryAtIdx: index('external_managed_subtask_retry_at_idx').on(table.retryAt),
  }),
);

// Ordinary link sets and unlinks made on a claimed VM, in commit order, until
// home acknowledges them; home keeps the receipts it applied so each replays
// once. `epic_id` has no FK: a release must outlive the deleted epic.
export const externalLinkReceipts = sqliteTable(
  'external_link_receipts',
  {
    id: text('id').primaryKey(),
    seq: integer('seq').notNull(),
    kind: text('kind', { enum: ['set', 'release'] }).notNull(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    epicId: text('epic_id').notNull(),
    linkId: text('link_id').notNull(),
    provider: text('provider', { enum: ['clickup', 'jira'] }).notNull(),
    remoteScopeKey: text('remote_scope_key').notNull(),
    remoteTaskId: text('remote_task_id').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => ({
    projectSeqIdx: index('external_link_receipts_project_seq_idx').on(table.projectId, table.seq),
    kindCheck: check('external_link_receipts_kind_check', sql`${table.kind} IN ('set', 'release')`),
  }),
);

// Scheduled Epic templates.
// Nullable template references use `on delete set null` because schedules should survive
// deletion of optional defaults. Generated epics still require epics.statusId to be
// non-null, so services must validate/choose a concrete status when materializing a run.
export const scheduledEpics = sqliteTable(
  'scheduled_epics',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    cronExpression: text('cron_expression').notNull(),
    timezone: text('timezone').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    titleTemplate: text('title_template').notNull(),
    descriptionTemplate: text('description_template'),
    templateStatusId: text('template_status_id').references(() => statuses.id, {
      onDelete: 'set null',
    }),
    templateParentEpicId: text('template_parent_epic_id').references(() => epics.id, {
      onDelete: 'set null',
    }),
    templateAgentId: text('template_agent_id').references(() => agents.id, {
      onDelete: 'set null',
    }),
    templateTags: text('template_tags', { mode: 'json' })
      .$type<string[]>()
      .default(sql`'[]'`),
    allowOverlap: integer('allow_overlap', { mode: 'boolean' }).notNull().default(false),
    missedRunPolicy: text('missed_run_policy').notNull().default('skip'),
    configVersion: integer('config_version').notNull().default(1),
    nextRunAt: text('next_run_at'),
    lastRunAt: text('last_run_at'),
    lastRunStatus: text('last_run_status'),
    lastError: text('last_error'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    projectIdIdx: index('scheduled_epics_project_id_idx').on(table.projectId),
    projectEnabledNextRunIdx: index('scheduled_epics_project_enabled_next_run_idx').on(
      table.projectId,
      table.enabled,
      table.nextRunAt,
    ),
    templateStatusIdIdx: index('scheduled_epics_template_status_id_idx').on(table.templateStatusId),
    templateParentEpicIdIdx: index('scheduled_epics_template_parent_epic_id_idx').on(
      table.templateParentEpicId,
    ),
    templateAgentIdIdx: index('scheduled_epics_template_agent_id_idx').on(table.templateAgentId),
  }),
);

export const scheduledEpicRuns = sqliteTable(
  'scheduled_epic_runs',
  {
    id: text('id').primaryKey(),
    scheduleId: text('schedule_id')
      .notNull()
      .references(() => scheduledEpics.id, { onDelete: 'cascade' }),
    plannedFor: text('planned_for').notNull(),
    source: text('source').notNull().default('scheduler'),
    status: text('status').notNull().default('pending'),
    createdEpicId: text('created_epic_id').references(() => epics.id, {
      onDelete: 'set null',
    }),
    startedAt: text('started_at'),
    finishedAt: text('finished_at'),
    errorMessage: text('error_message'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    schedulePlannedForUnique: uniqueIndex('scheduled_epic_runs_schedule_planned_for_idx').on(
      table.scheduleId,
      table.plannedFor,
    ),
    scheduleStatusPlannedForIdx: index('scheduled_epic_runs_schedule_status_planned_for_idx').on(
      table.scheduleId,
      table.status,
      table.plannedFor,
    ),
    createdEpicIdIdx: index('scheduled_epic_runs_created_epic_id_idx').on(table.createdEpicId),
  }),
);

// Skills (catalog of installed/available skills)
export const skills = sqliteTable(
  'skills',
  {
    id: text('id').primaryKey(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    displayName: text('display_name').notNull(),
    description: text('description'),
    shortDescription: text('short_description'),
    source: text('source').notNull(),
    sourceUrl: text('source_url'),
    sourceCommit: text('source_commit'),
    category: text('category'),
    license: text('license'),
    compatibility: text('compatibility'),
    frontmatter: text('frontmatter'), // JSON string
    instructionContent: text('instruction_content'),
    contentPath: text('content_path'),
    resources: text('resources'), // JSON string
    status: text('status').notNull().default('available'), // available | outdated | sync_error
    lastSyncedAt: text('last_synced_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    slugUnique: uniqueIndex('skills_slug_unique').on(table.slug),
    sourceIdx: index('skills_source_idx').on(table.source),
    categoryIdx: index('skills_category_idx').on(table.category),
    statusIdx: index('skills_status_idx').on(table.status),
  }),
);

// Community skill sources (user-defined GitHub repositories)
export const communitySkillSources = sqliteTable(
  'community_skill_sources',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull().unique(),
    repoOwner: text('repo_owner').notNull(),
    repoName: text('repo_name').notNull(),
    branch: text('branch').notNull().default('main'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    uniqueRepo: unique().on(table.repoOwner, table.repoName),
  }),
);

// Local skill sources (user-defined local folder paths)
export const localSkillSources = sqliteTable('local_skill_sources', {
  id: text('id').primaryKey(),
  name: text('name').notNull().unique(),
  folderPath: text('folder_path').notNull().unique(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// Skill-Project disabled mapping (exclude specific skills per project)
export const skillProjectDisabled = sqliteTable(
  'skill_project_disabled',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    skillId: text('skill_id')
      .notNull()
      .references(() => skills.id, { onDelete: 'cascade' }),
    createdAt: text('created_at').notNull(),
  },
  (table) => ({
    projectSkillUnique: uniqueIndex('skill_project_disabled_project_skill_unique').on(
      table.projectId,
      table.skillId,
    ),
  }),
);

// Source-Project enablement mapping (per-project source visibility overrides)
export const sourceProjectEnabled = sqliteTable(
  'source_project_enabled',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    sourceName: text('source_name').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
  },
  (table) => ({
    projectSourceUnique: uniqueIndex('source_project_enabled_project_source_unique').on(
      table.projectId,
      table.sourceName,
    ),
  }),
);

// Skill usage logs (tracking by project/agent and time)
export const skillUsageLog = sqliteTable(
  'skill_usage_log',
  {
    id: text('id').primaryKey(),
    skillId: text('skill_id')
      .notNull()
      .references(() => skills.id, { onDelete: 'cascade' }),
    skillSlug: text('skill_slug').notNull(),
    projectId: text('project_id'),
    agentId: text('agent_id'),
    agentNameSnapshot: text('agent_name_snapshot'),
    accessedAt: text('accessed_at').notNull(),
  },
  (table) => ({
    skillIdIdx: index('skill_usage_log_skill_id_idx').on(table.skillId),
    projectIdIdx: index('skill_usage_log_project_id_idx').on(table.projectId),
    accessedAtIdx: index('skill_usage_log_accessed_at_idx').on(table.accessedAt),
  }),
);

// Tags
export const tags = sqliteTable('tags', {
  id: text('id').primaryKey(),
  projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }), // null = global
  name: text('name').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// Epic-Tag junction
export const epicTags = sqliteTable('epic_tags', {
  epicId: text('epic_id')
    .notNull()
    .references(() => epics.id, { onDelete: 'cascade' }),
  tagId: text('tag_id')
    .notNull()
    .references(() => tags.id, { onDelete: 'cascade' }),
  createdAt: text('created_at').notNull(),
});

// Prompts
export const prompts = sqliteTable('prompts', {
  id: text('id').primaryKey(),
  projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }), // null = global
  title: text('title').notNull(),
  content: text('content').notNull(),
  version: integer('version').notNull().default(1),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// Prompt-Tag junction
export const promptTags = sqliteTable('prompt_tags', {
  promptId: text('prompt_id')
    .notNull()
    .references(() => prompts.id, { onDelete: 'cascade' }),
  tagId: text('tag_id')
    .notNull()
    .references(() => tags.id, { onDelete: 'cascade' }),
  createdAt: text('created_at').notNull(),
});

// Agent Profile-Prompt junction
export const agentProfilePrompts = sqliteTable('agent_profile_prompts', {
  profileId: text('profile_id')
    .notNull()
    .references(() => agentProfiles.id, { onDelete: 'cascade' }),
  promptId: text('prompt_id')
    .notNull()
    .references(() => prompts.id, { onDelete: 'cascade' }),
  createdAt: text('created_at').notNull(),
});

// Records (typed JSON data for epics, with tags)
export const records = sqliteTable('records', {
  id: text('id').primaryKey(),
  epicId: text('epic_id')
    .notNull()
    .references(() => epics.id, { onDelete: 'cascade' }),
  type: text('type').notNull(), // record type (e.g., 'note', 'decision', 'task')
  data: text('data', { mode: 'json' }).notNull(), // JSON object
  version: integer('version').notNull().default(1),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// Record-Tag junction
export const recordTags = sqliteTable('record_tags', {
  recordId: text('record_id')
    .notNull()
    .references(() => records.id, { onDelete: 'cascade' }),
  tagId: text('tag_id')
    .notNull()
    .references(() => tags.id, { onDelete: 'cascade' }),
  createdAt: text('created_at').notNull(),
});

export const epicComments = sqliteTable(
  'epic_comments',
  {
    id: text('id').primaryKey(),
    epicId: text('epic_id')
      .notNull()
      .references(() => epics.id, { onDelete: 'cascade' }),
    authorName: text('author_name').notNull(),
    content: text('content').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    epicIdCreatedAtIdx: index('epic_comments_epic_id_created_at_idx').on(
      table.epicId,
      table.createdAt,
    ),
  }),
);

export const epicTimeTeamBatches = sqliteTable(
  'epic_time_team_batches',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    teamIdSnapshot: text('team_id_snapshot').notNull(),
    teamNameSnapshot: text('team_name_snapshot').notNull(),
    leadAgentIdSnapshot: text('lead_agent_id_snapshot').notNull(),
    leadAgentNameSnapshot: text('lead_agent_name_snapshot').notNull(),
    startedAt: text('started_at').notNull(),
    sealedAt: text('sealed_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    openUnique: uniqueIndex('epic_time_team_batches_open_unique')
      .on(table.projectId, table.teamIdSnapshot)
      .where(sql`${table.sealedAt} IS NULL`),
    projectSealedIdx: index('epic_time_team_batches_project_sealed_idx').on(
      table.projectId,
      table.sealedAt,
      table.startedAt,
    ),
  }),
);

// Sessions (terminal/agent sessions)
export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    parentSessionId: text('parent_session_id').references((): AnySQLiteColumn => sessions.id, {
      onDelete: 'set null',
    }),
    kind: text('kind', { enum: ['session', 'save_point'] })
      .notNull()
      .default('session'),
    epicId: text('epic_id').references(() => epics.id, { onDelete: 'set null' }),
    agentId: text('agent_id').references(() => agents.id, { onDelete: 'restrict' }),
    tmuxSessionId: text('tmux_session_id'),
    status: text('status').notNull(), // 'running' | 'stopped' | 'failed'
    startedAt: text('started_at').notNull(),
    endedAt: text('ended_at'),
    lastActivityAt: text('last_activity_at'),
    activityState: text('activity_state'), // 'idle' | 'busy'
    busySince: text('busy_since'),
    transcriptPath: text('transcript_path'),
    name: text('name'),
    providerSessionId: text('provider_session_id'),
    providerNameAtLaunch: text('provider_name_at_launch'),
    sizeBytes: integer('size_bytes'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    inheritedSessionIds: text('inherited_session_ids'),
  },
  (table) => ({
    // Partial unique index: ensures only one running session per agent
    // This is a safety net for the application-level lock (withAgentLock)
    // to catch any edge cases where concurrent requests might create duplicates
    agentRunningUnique: uniqueIndex('idx_sessions_agent_running')
      .on(table.agentId)
      .where(sql`status = 'running' AND agent_id IS NOT NULL`),
    agentHistoryIdx: index('idx_sessions_agent_history').on(
      table.agentId,
      table.status,
      table.lastActivityAt,
    ),
  }),
);

export const epicTimeSegments = sqliteTable(
  'epic_time_segments',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    epicId: text('epic_id').references(() => epics.id, { onDelete: 'cascade' }),
    teamBatchId: text('team_batch_id').references(() => epicTimeTeamBatches.id, {
      onDelete: 'set null',
    }),
    attributionSource: text('attribution_source', { enum: ['direct', 'team'] })
      .notNull()
      .default('direct'),
    teamIdSnapshot: text('team_id_snapshot'),
    teamNameSnapshot: text('team_name_snapshot'),
    sessionIdSnapshot: text('session_id_snapshot').notNull(),
    agentIdSnapshot: text('agent_id_snapshot').notNull(),
    agentNameSnapshot: text('agent_name_snapshot').notNull(),
    startedAt: text('started_at').notNull(),
    lastActivityAt: text('last_activity_at').notNull(),
    closedAt: text('closed_at'),
    durationMs: integer('duration_ms').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    openSessionUnique: uniqueIndex('epic_time_segments_open_session_unique')
      .on(table.sessionIdSnapshot)
      .where(sql`${table.closedAt} IS NULL`),
    projectEpicClosedIdx: index('epic_time_segments_project_epic_closed_idx').on(
      table.projectId,
      table.epicId,
      table.closedAt,
      table.lastActivityAt,
    ),
    projectAgentIdx: index('epic_time_segments_project_agent_idx').on(
      table.projectId,
      table.agentIdSnapshot,
      table.lastActivityAt,
    ),
    teamBatchIdx: index('epic_time_segments_team_batch_idx').on(table.teamBatchId),
    attributionSourceValid: check(
      'epic_time_segments_attribution_source_check',
      sql`${table.attributionSource} IN ('direct', 'team')`,
    ),
  }),
);

export const epicTimeSessionWatermarks = sqliteTable(
  'epic_time_session_watermarks',
  {
    sessionId: text('session_id')
      .primaryKey()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    lastActivityAt: text('last_activity_at').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    projectActivityIdx: index('epic_time_watermarks_project_activity_idx').on(
      table.projectId,
      table.lastActivityAt,
    ),
  }),
);

export const epicTimeBufferClaims = sqliteTable(
  'epic_time_buffer_claims',
  {
    claimSequence: integer('claim_sequence').primaryKey({ autoIncrement: true }),
    committedEventId: text('committed_event_id').notNull().unique(),
    eventName: text('event_name').notNull(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    agentIdSnapshot: text('agent_id_snapshot').notNull(),
    agentNameSnapshot: text('agent_name_snapshot').notNull(),
    targetEpicIdSnapshot: text('target_epic_id_snapshot').notNull(),
    targetEpicTitleSnapshot: text('target_epic_title_snapshot').notNull(),
    publishedAt: text('published_at').notNull(),
    sourceEventRowId: integer('source_event_row_id'),
    createdAt: text('created_at').notNull(),
  },
  (table) => ({
    projectAgentPublishedIdx: index('epic_time_claims_project_agent_published_idx').on(
      table.projectId,
      table.agentIdSnapshot,
      table.publishedAt,
      table.claimSequence,
    ),
  }),
);

// Transcripts (session logs)
export const transcripts = sqliteTable('transcripts', {
  id: text('id').primaryKey(),
  sessionId: text('session_id')
    .notNull()
    .references(() => sessions.id, { onDelete: 'cascade' }),
  content: text('content').notNull(),
  archivedAt: text('archived_at'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const events = sqliteTable(
  'events',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    payloadJson: text('payload_json').notNull(),
    requestId: text('request_id'),
    publishedAt: text('published_at').notNull(),
  },
  (table) => ({
    nameIdx: index('events_name_idx').on(table.name),
    publishedAtIdx: index('events_published_at_idx').on(table.publishedAt),
  }),
);

export const gateEvents = sqliteTable(
  'gate_events',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    recordedAt: text('recorded_at').notNull(),
    fact: text('fact', {
      enum: ['request', 'request_epic', 'delivery', 'reply', 'triage', 'finding', 'finding_event'],
    }).notNull(),
    requestId: text('request_id'),
    ref: text('ref'),
    kind: text('kind', { enum: GATE_REQUEST_KINDS }),
    trackId: text('track_id'),
    epicId: text('epic_id'),
    phaseRootId: text('phase_root_id'),
    agentId: text('agent_id'),
    agentName: text('agent_name'),
    agentRole: text('agent_role'),
    sessionId: text('session_id'),
    runId: text('run_id'),
    attemptId: text('attempt_id'),
    outcome: text('outcome', { enum: ['pending', 'queued', 'delivered', 'failed'] }),
    decision: text('decision', { enum: GATE_DECISIONS }),
    tier: text('tier', { enum: GATE_FINDING_TIERS }),
  },
  (t) => ({
    factCheck: check(
      'gate_events_fact_check',
      sql`${t.fact} IN ('request','request_epic','delivery','reply','triage','finding','finding_event')`,
    ),
    refIdx: uniqueIndex('gate_events_project_ref_idx')
      .on(t.projectId, t.ref)
      .where(sql`${t.fact} = 'request'`),
    membershipIdx: uniqueIndex('gate_events_project_membership_idx')
      .on(t.projectId, t.requestId, t.epicId)
      .where(sql`${t.fact} = 'request_epic'`),
    replyIdx: uniqueIndex('gate_events_project_reply_idx')
      .on(t.projectId, t.requestId, t.agentId)
      .where(sql`${t.fact} = 'reply'`),
    findingIdx: uniqueIndex('gate_events_project_finding_idx')
      .on(t.projectId, t.requestId, t.ref)
      .where(sql`${t.fact} = 'finding'`),
    recordedIdx: index('gate_events_project_recorded_idx').on(t.projectId, t.recordedAt),
    phaseIdx: index('gate_events_project_phase_idx').on(t.projectId, t.phaseRootId),
    epicIdx: index('gate_events_project_epic_idx').on(t.projectId, t.epicId),
    requestIdx: index('gate_events_project_request_idx').on(t.projectId, t.requestId),
  }),
);

// Append-only epic history. Only the project is a foreign key: rows outlive the
// epics, agents, tracks and sessions they name, and go only with the project.
export const workEvents = sqliteTable(
  'work_events',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    sourceEventId: text('source_event_id').notNull().unique(),
    recordedAt: text('recorded_at').notNull(),
    occurredAt: text('occurred_at').notNull(),
    fact: text('fact', { enum: ['epic_created', 'epic_updated', 'epic_deleted'] }).notNull(),
    epicId: text('epic_id').notNull(),
    parentEpicId: text('parent_epic_id'),
    rootEpicId: text('root_epic_id').notNull(),
    rootKind: text('root_kind'),
    remediatesEpicId: text('remediates_epic_id'),
    remediatesTaskId: text('remediates_task_id'),
    trackId: text('track_id'),
    actorType: text('actor_type', { enum: ['agent', 'guest'] }),
    actorAgentId: text('actor_agent_id'),
    actorSessionId: text('actor_session_id'),
    actorRunId: text('actor_run_id'),
    actorName: text('actor_name'),
    actorRole: text('actor_role'),
    actorProvider: text('actor_provider'),
    actorModel: text('actor_model'),
    fromStatusId: text('from_status_id'),
    fromStatusLabel: text('from_status_label'),
    toStatusId: text('to_status_id'),
    toStatusLabel: text('to_status_label'),
    fromAgentId: text('from_agent_id'),
    fromAgentName: text('from_agent_name'),
    fromAgentRole: text('from_agent_role'),
    fromAgentProvider: text('from_agent_provider'),
    fromAgentModel: text('from_agent_model'),
    toAgentId: text('to_agent_id'),
    toAgentName: text('to_agent_name'),
    toAgentRole: text('to_agent_role'),
    toAgentProvider: text('to_agent_provider'),
    toAgentModel: text('to_agent_model'),
    detailJson: text('detail_json'),
  },
  (table) => ({
    projectRecordedIdx: index('work_events_project_recorded_idx').on(
      table.projectId,
      table.recordedAt,
    ),
    projectRootIdx: index('work_events_project_root_idx').on(table.projectId, table.rootEpicId),
    projectActorRunIdx: index('work_events_project_actor_run_idx').on(
      table.projectId,
      table.actorRunId,
    ),
    projectEpicIdx: index('work_events_project_epic_idx').on(table.projectId, table.epicId),
    projectRemediatesIdx: index('work_events_project_remediates_idx').on(
      table.projectId,
      table.remediatesEpicId,
    ),
  }),
);

export const epicTimeTeamBatchEventBarriers = sqliteTable(
  'epic_time_team_batch_event_barriers',
  {
    teamBatchId: text('team_batch_id')
      .notNull()
      .references(() => epicTimeTeamBatches.id, { onDelete: 'cascade' }),
    committedEventId: text('committed_event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    createdAt: text('created_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.teamBatchId, table.committedEventId] }),
    eventIdx: index('epic_time_team_barriers_event_idx').on(table.committedEventId),
  }),
);

export const eventHandlers = sqliteTable(
  'event_handlers',
  {
    id: text('id').primaryKey(),
    eventId: text('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    handler: text('handler').notNull(),
    status: text('status').notNull(),
    deliveryKey: text('delivery_key'),
    attempts: integer('attempts').notNull().default(0),
    retryAt: text('retry_at'),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: text('lease_expires_at'),
    detail: text('detail'),
    startedAt: text('started_at').notNull(),
    endedAt: text('ended_at'),
  },
  (table) => ({
    eventIdIdx: index('event_handlers_event_id_idx').on(table.eventId),
    handlerIdx: index('event_handlers_handler_idx').on(table.handler),
    statusIdx: index('event_handlers_status_idx').on(table.status),
    retryAtIdx: index('event_handlers_retry_at_idx').on(table.retryAt),
    deliveryUnique: uniqueIndex('event_handlers_event_delivery_unique')
      .on(table.eventId, table.deliveryKey)
      .where(sql`${table.deliveryKey} IS NOT NULL`),
  }),
);

// Settings (app configuration)
export const settings = sqliteTable('settings', {
  id: text('id').primaryKey(),
  key: text('key').notNull().unique(),
  value: text('value', { mode: 'json' }).notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// Project Paths (recently accessed projects)
export const projectPaths = sqliteTable('project_paths', {
  id: text('id').primaryKey(),
  path: text('path').notNull().unique(),
  lastAccessedAt: text('last_accessed_at').notNull(),
  createdAt: text('created_at').notNull(),
});

// Optional placeholders for cloud mode (not fully implemented yet)
export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  name: text('name'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const companies = sqliteTable('companies', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const memberships = sqliteTable('memberships', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  companyId: text('company_id')
    .notNull()
    .references(() => companies.id, { onDelete: 'cascade' }),
  role: text('role').notNull(), // 'owner' | 'admin' | 'member'
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const apiKeys = sqliteTable('api_keys', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  keyHash: text('key_hash').notNull(),
  name: text('name').notNull(),
  lastUsedAt: text('last_used_at'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// Chat Threads
export const chatThreads = sqliteTable('chat_threads', {
  id: text('id').primaryKey(),
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'cascade' }),
  title: text('title'), // null for direct messages, custom name for groups
  isGroup: integer('is_group', { mode: 'boolean' }).notNull().default(false),
  createdByType: text('created_by_type').notNull(), // 'user' | 'agent' | 'system'
  createdByUserId: text('created_by_user_id'),
  createdByAgentId: text('created_by_agent_id'),
  lastUserClearedAt: text('last_user_cleared_at'), // timestamp when user cleared history (UI filter)
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// Chat Members (thread participants)
export const chatMembers = sqliteTable('chat_members', {
  threadId: text('thread_id')
    .notNull()
    .references(() => chatThreads.id, { onDelete: 'cascade' }),
  agentId: text('agent_id')
    .notNull()
    .references(() => agents.id, { onDelete: 'cascade' }),
  createdAt: text('created_at').notNull(),
});

// Chat Messages
export const chatMessages = sqliteTable(
  'chat_messages',
  {
    id: text('id').primaryKey(),
    threadId: text('thread_id')
      .notNull()
      .references(() => chatThreads.id, { onDelete: 'cascade' }),
    authorType: text('author_type').notNull(), // 'user' | 'agent' | 'system'
    authorAgentId: text('author_agent_id').references(() => agents.id, { onDelete: 'set null' }),
    content: text('content').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => ({
    threadIdIdx: index('chat_messages_thread_id_idx').on(table.threadId),
    createdAtIdx: index('chat_messages_created_at_idx').on(table.createdAt),
  }),
);

// Chat Message Targets (for mentions)
export const chatMessageTargets = sqliteTable('chat_message_targets', {
  id: text('id').primaryKey(),
  messageId: text('message_id')
    .notNull()
    .references(() => chatMessages.id, { onDelete: 'cascade' }),
  agentId: text('agent_id')
    .notNull()
    .references(() => agents.id, { onDelete: 'cascade' }),
  createdAt: text('created_at').notNull(),
});

// Chat Message Reads (track which agents have read which messages)
export const chatMessageReads = sqliteTable(
  'chat_message_reads',
  {
    messageId: text('message_id')
      .notNull()
      .references(() => chatMessages.id, { onDelete: 'cascade' }),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    readAt: text('read_at').notNull(),
  },
  (table) => ({
    // Composite primary key
    pk: uniqueIndex('chat_message_reads_pk').on(table.messageId, table.agentId),
    messageIdIdx: index('chat_message_reads_message_id_idx').on(table.messageId),
    agentIdIdx: index('chat_message_reads_agent_id_idx').on(table.agentId),
  }),
);

// Chat Thread Session Invites (track per-session invite delivery and acknowledgment)
export const chatThreadSessionInvites = sqliteTable(
  'chat_thread_session_invites',
  {
    id: text('id').primaryKey(),
    threadId: text('thread_id')
      .notNull()
      .references(() => chatThreads.id, { onDelete: 'cascade' }),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(), // tmux session identifier
    inviteMessageId: text('invite_message_id')
      .notNull()
      .references(() => chatMessages.id, { onDelete: 'cascade' }),
    sentAt: text('sent_at').notNull(),
    acknowledgedAt: text('acknowledged_at'),
  },
  (table) => ({
    // Unique constraint to prevent duplicate invites for same thread/agent/session
    uniqueThreadAgentSession: uniqueIndex('chat_thread_session_invites_unique').on(
      table.threadId,
      table.agentId,
      table.sessionId,
    ),
    // Index for lookups by thread and agent
    threadAgentIdx: index('chat_thread_session_invites_thread_agent_idx').on(
      table.threadId,
      table.agentId,
    ),
  }),
);

// Chat Activities (explicit activity start/finish via MCP tools)
export const chatActivities = sqliteTable(
  'chat_activities',
  {
    id: text('id').primaryKey(),
    threadId: text('thread_id')
      .notNull()
      .references(() => chatThreads.id, { onDelete: 'cascade' }),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    status: text('status').notNull(), // 'running' | 'success' | 'failed' | 'canceled' | 'auto_finished'
    startedAt: text('started_at').notNull(),
    finishedAt: text('finished_at'),
    startMessageId: text('start_message_id').references(() => chatMessages.id, {
      onDelete: 'set null',
    }),
    finishMessageId: text('finish_message_id').references(() => chatMessages.id, {
      onDelete: 'set null',
    }),
  },
  (table) => ({
    threadAgentIdx: index('chat_activities_thread_agent_idx').on(table.threadId, table.agentId),
    startedAtIdx: index('chat_activities_started_at_idx').on(table.startedAt),
  }),
);

// ============================================
// GUESTS - External agents registered via MCP
// ============================================
// NOTE: SQLite COLLATE NOCASE Pattern
// ------------------------------------
// For case-insensitive unique constraints in SQLite, use:
//   sql`${table.column} COLLATE NOCASE`
// This generates: `column_name` COLLATE NOCASE in the index.
// drizzle-kit may show minor quoting differences ("col" vs `col`) but they're
// functionally equivalent for SQLite.
export const guests = sqliteTable(
  'guests',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'), // Optional description for guest purpose
    tmuxSessionId: text('tmux_session_id').notNull(),
    lastSeenAt: text('last_seen_at').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    // Case-insensitive unique index on (project_id, name)
    // Uses COLLATE NOCASE for SQLite case-insensitive comparison
    projectNameUnique: uniqueIndex('guests_project_name_unique').on(
      table.projectId,
      sql`${table.name} COLLATE NOCASE`,
    ),
    // Unique index on tmux_session_id
    tmuxSessionIdUnique: uniqueIndex('guests_tmux_session_id_unique').on(table.tmuxSessionId),
    // Index for listing by project
    projectIdIdx: index('guests_project_id_idx').on(table.projectId),
  }),
);

export const worktrees = sqliteTable(
  'worktrees',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    path: text('path').notNull(),
    branch: text('branch').notNull(),
    baseBranch: text('base_branch').notNull(),
    baseSha: text('base_sha').notNull(),
    epicId: text('epic_id').references(() => epics.id, { onDelete: 'set null' }),
    trackId: text('track_id').references(() => tracks.id, { onDelete: 'set null' }),
    createdByType: text('created_by_type', { enum: ['agent', 'user'] }).notNull(),
    createdByAgentId: text('created_by_agent_id').references(() => agents.id, {
      onDelete: 'set null',
    }),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    projectNameUnique: uniqueIndex('worktrees_project_name_unique').on(
      table.projectId,
      sql`${table.name} COLLATE NOCASE`,
    ),
    trackUnique: uniqueIndex('worktrees_track_unique')
      .on(table.trackId)
      .where(sql`${table.trackId} IS NOT NULL`),
    createdByTypeCheck: check(
      'worktrees_created_by_type_check',
      sql`${table.createdByType} IN ('agent', 'user')`,
    ),
  }),
);

// ============================================
// TEAMS - Agent team organization
// ============================================

export const teams = sqliteTable(
  'teams',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    trackId: text('track_id').references(() => tracks.id, { onDelete: 'cascade' }),
    description: text('description'),
    teamLeadAgentId: text('team_lead_agent_id').references(() => agents.id, {
      onDelete: 'set null',
    }),
    maxMembers: integer('max_members').notNull().default(5),
    maxConcurrentTasks: integer('max_concurrent_tasks').notNull().default(5),
    allowTeamLeadCreateAgents: integer('allow_team_lead_create_agents', { mode: 'boolean' })
      .notNull()
      .default(false),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    mainNameUnique: uniqueIndex('teams_main_name_unique')
      .on(table.projectId, sql`${table.name} COLLATE NOCASE`)
      .where(sql`${table.trackId} IS NULL`),
    trackNameUnique: uniqueIndex('teams_track_name_unique')
      .on(table.projectId, table.trackId, sql`${table.name} COLLATE NOCASE`)
      .where(sql`${table.trackId} IS NOT NULL`),
    projectIdIdx: index('teams_project_id_idx').on(table.projectId),
  }),
);

export const teamMembers = sqliteTable(
  'team_members',
  {
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    createdAt: text('created_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.teamId, table.agentId] }),
    agentIdIdx: index('team_members_agent_id_idx').on(table.agentId),
  }),
);

export const teamProfiles = sqliteTable(
  'team_profiles',
  {
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    profileId: text('profile_id')
      .notNull()
      .references(() => agentProfiles.id, { onDelete: 'cascade' }),
    createdAt: text('created_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.teamId, table.profileId] }),
    profileIdIdx: index('team_profiles_profile_id_idx').on(table.profileId),
  }),
);

export const teamProfileConfigs = sqliteTable(
  'team_profile_configs',
  {
    teamId: text('team_id').notNull(),
    profileId: text('profile_id').notNull(),
    providerConfigId: text('provider_config_id')
      .notNull()
      .references(() => profileProviderConfigs.id, { onDelete: 'cascade' }),
    createdAt: text('created_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.teamId, table.profileId, table.providerConfigId] }),
    teamProfileFk: foreignKey({
      columns: [table.teamId, table.profileId],
      foreignColumns: [teamProfiles.teamId, teamProfiles.profileId],
      name: 'team_profile_configs_team_profile_fk',
    }).onDelete('cascade'),
    providerConfigIdIdx: index('team_profile_configs_provider_config_id_idx').on(
      table.providerConfigId,
    ),
  }),
);

// ============================================
// CODE REVIEWS - Review metadata and comments
// ============================================

// Reviews (code review metadata with SHA-pinned refs)
export const reviews = sqliteTable(
  'reviews',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    trackId: text('track_id').references(() => tracks.id, { onDelete: 'cascade' }),
    epicId: text('epic_id').references(() => epics.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    description: text('description'),
    status: text('status').notNull(), // 'draft' | 'pending' | 'changes_requested' | 'approved' | 'closed'
    mode: text('mode').notNull().default('commit'), // 'working_tree' | 'commit'
    baseRef: text('base_ref').notNull(), // e.g., 'main', 'develop', 'HEAD'
    headRef: text('head_ref').notNull(), // e.g., 'feature/my-branch', 'HEAD'
    baseSha: text('base_sha'), // SHA at time of review creation (null for working_tree mode)
    headSha: text('head_sha'), // SHA at time of review creation (null for working_tree mode)
    createdBy: text('created_by').notNull(), // 'user' | 'agent'
    createdByAgentId: text('created_by_agent_id').references(() => agents.id, {
      onDelete: 'set null',
    }),
    version: integer('version').notNull().default(1),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    mainActiveUnique: uniqueIndex('reviews_main_active_unique')
      .on(table.projectId)
      .where(sql`${table.status} != 'closed' AND ${table.trackId} IS NULL`),
    trackActiveUnique: uniqueIndex('reviews_track_active_unique')
      .on(table.projectId, table.trackId)
      .where(sql`${table.status} != 'closed' AND ${table.trackId} IS NOT NULL`),
    projectIdIdx: index('reviews_project_id_idx').on(table.projectId),
    epicIdIdx: index('reviews_epic_id_idx').on(table.epicId),
    statusIdx: index('reviews_status_idx').on(table.status),
  }),
);

// Review Comments (comments with threading, line references, and status)
export const reviewComments = sqliteTable(
  'review_comments',
  {
    id: text('id').primaryKey(),
    reviewId: text('review_id')
      .notNull()
      .references(() => reviews.id, { onDelete: 'cascade' }),
    filePath: text('file_path'), // null for general review comments
    parentId: text('parent_id'), // null for top-level comments, references reviewComments.id for threads
    lineStart: integer('line_start'), // starting line number (null for file-level or general comments)
    lineEnd: integer('line_end'), // ending line number (null for single-line or general comments)
    side: text('side'), // 'left' | 'right' | null (for diff context: left=base, right=head)
    content: text('content').notNull(),
    commentType: text('comment_type').notNull(), // 'comment' | 'suggestion' | 'issue' | 'approval'
    status: text('status').notNull(), // 'open' | 'resolved' | 'wont_fix'
    authorType: text('author_type').notNull(), // 'user' | 'agent'
    authorAgentId: text('author_agent_id').references(() => agents.id, { onDelete: 'set null' }),
    version: integer('version').notNull().default(1),
    editedAt: text('edited_at'), // timestamp of last edit, null if never edited
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    reviewIdIdx: index('review_comments_review_id_idx').on(table.reviewId),
    parentIdIdx: index('review_comments_parent_id_idx').on(table.parentId),
    filePathIdx: index('review_comments_file_path_idx').on(table.filePath),
    statusIdx: index('review_comments_status_idx').on(table.status),
    parentFk: foreignKey(() => ({
      columns: [table.parentId],
      foreignColumns: [table.id],
      onDelete: 'cascade',
      name: 'review_comments_parent_id_fk',
    })),
  }),
);

// Review Comment Targets (agent assignment join table)
export const reviewCommentTargets = sqliteTable(
  'review_comment_targets',
  {
    id: text('id').primaryKey(),
    commentId: text('comment_id')
      .notNull()
      .references(() => reviewComments.id, { onDelete: 'cascade' }),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    createdAt: text('created_at').notNull(),
  },
  (table) => ({
    commentIdIdx: index('review_comment_targets_comment_id_idx').on(table.commentId),
    agentIdIdx: index('review_comment_targets_agent_id_idx').on(table.agentId),
  }),
);

// ============================================
// TERMINAL WATCHERS - Monitor sessions for patterns
// ============================================
export const terminalWatchers = sqliteTable(
  'terminal_watchers',
  {
    id: text('id').primaryKey(), // UUID
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),

    // Scope: which sessions to watch
    scope: text('scope').notNull().default('all'), // 'all' | 'agent' | 'profile' | 'provider'
    scopeFilterId: text('scope_filter_id'), // agentId, profileId, or providerId when scope != 'all'

    // Polling configuration
    pollIntervalMs: integer('poll_interval_ms').notNull().default(5000), // 1000-60000
    viewportLines: integer('viewport_lines').notNull().default(50), // Lines to capture (10-200)

    // Trigger condition (JSON)
    // Schema: { type: 'contains' | 'regex' | 'not_contains', pattern: string, flags?: string }
    condition: text('condition', { mode: 'json' }).notNull(),
    // Optional idle gate (seconds). 0 disables idle gating.
    idleAfterSeconds: integer('idle_after_seconds').notNull().default(0),

    // Cooldown configuration
    cooldownMs: integer('cooldown_ms').notNull().default(60000), // Min time between triggers
    cooldownMode: text('cooldown_mode').notNull().default('time'), // 'time' | 'until_clear'

    // Output event
    eventName: text('event_name').notNull(), // User-defined event name, e.g., 'claude.context_full'

    // Timestamps
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    // Index for listing watchers by project
    projectIdIdx: index('terminal_watchers_project_id_idx').on(table.projectId),
    // Index for enabled watchers (runtime queries)
    enabledIdx: index('terminal_watchers_enabled_idx').on(table.enabled),
  }),
);

// ============================================
// AUTOMATION SUBSCRIBERS - Listen for events, execute actions
// ============================================
export const automationSubscribers = sqliteTable(
  'automation_subscribers',
  {
    id: text('id').primaryKey(), // UUID
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),

    // Event to listen for
    eventName: text('event_name').notNull(), // Must match a watcher's eventName

    // Optional filter (JSON)
    // Schema: EventFilterCondition | { combinator: 'and' | 'or', filters: [EventFilterCondition, ...EventFilterCondition[]] } | null
    eventFilter: text('event_filter', { mode: 'json' }),

    // Action configuration
    actionType: text('action_type').notNull(), // 'send_agent_message' (MVP), future actions TBD

    // Action inputs (JSON)
    // Schema: Record<string, { source: 'event_field' | 'custom', eventField?: string, customValue?: string }>
    actionInputs: text('action_inputs', { mode: 'json' }).notNull(),

    // Execution options
    delayMs: integer('delay_ms').notNull().default(0), // Delay before executing action (0-120000 ms, inclusive)
    cooldownMs: integer('cooldown_ms').notNull().default(5000), // Subscriber-level cooldown (0-60000)
    retryOnError: integer('retry_on_error', { mode: 'boolean' }).notNull().default(false),

    // Grouping & ordering (for deterministic execution order)
    groupName: text('group_name'), // Nullable - null means implicit group "event:<eventName>"
    position: integer('position').notNull().default(0), // Order within group (lower first)
    priority: integer('priority').notNull().default(0), // Tie-break across groups (higher first)

    // Timestamps
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    // Index for listing subscribers by project
    projectIdIdx: index('automation_subscribers_project_id_idx').on(table.projectId),
    // Index for finding subscribers by event name (runtime queries)
    eventNameIdx: index('automation_subscribers_event_name_idx').on(table.eventName),
    // Index for enabled subscribers
    enabledIdx: index('automation_subscribers_enabled_idx').on(table.enabled),
  }),
);

// Session and agent identities are snapshots that survive cleanup and reassignment.
export const usageRuns = sqliteTable(
  'usage_runs',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    kind: text('kind', {
      enum: ['launch', 'restore', 'fork', 'rollback', 'rebind', 'adopted'],
    }).notNull(),
    parentSessionId: text('parent_session_id'),
    agentId: text('agent_id'),
    agentName: text('agent_name'),
    agentRole: text('agent_role'),
    trackId: text('track_id'),
    providerName: text('provider_name'),
    providerConfigName: text('provider_config_name'),
    configuredModel: text('configured_model'),
    configuredEffort: text('configured_effort'),
    startedAt: text('started_at').notNull(),
    endedAt: text('ended_at'),
    endReason: text('end_reason'),
    captureState: text('capture_state', {
      enum: ['open', 'final_pending', 'complete', 'partial', 'unavailable'],
    })
      .notNull()
      .default('open'),
    limitations: text('limitations', { mode: 'json' }).$type<string[]>().notNull().default([]),
    sourceKey: text('source_key'),
    baseline: text('baseline_json', { mode: 'json' }),
    carried: text('carried_json', { mode: 'json' }),
    lastGood: text('last_good_json', { mode: 'json' }),
    checkpoint: text('checkpoint_json', { mode: 'json' }),
    revision: integer('revision').notNull().default(1),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => ({
    sessionOrdinal: unique('usage_runs_session_ordinal').on(t.sessionId, t.ordinal),
    kindCheck: check(
      'usage_runs_kind',
      sql`${t.kind} IN ('launch','restore','fork','rollback','rebind','adopted')`,
    ),
    stateCheck: check(
      'usage_runs_state',
      sql`${t.captureState} IN ('open','final_pending','complete','partial','unavailable')`,
    ),
    projectUpdated: index('usage_runs_project_updated_idx').on(t.projectId, t.updatedAt),
    projectStarted: index('usage_runs_project_started_idx').on(t.projectId, t.startedAt),
    projectSession: index('usage_runs_project_session_idx').on(t.projectId, t.sessionId),
  }),
);

export const usageRunModels = sqliteTable(
  'usage_run_models',
  {
    runId: text('run_id')
      .notNull()
      .references(() => usageRuns.id, { onDelete: 'cascade' }),
    model: text('observed_model').notNull(),
    evidence: text('model_evidence', {
      enum: ['request', 'turn_context', 'run_summary', 'none'],
    }).notNull(),
    input: integer('input'),
    output: integer('output'),
    cacheRead: integer('cache_read'),
    cacheWrite: integer('cache_write'),
    requestCount: integer('request_count'),
    firstSeenAt: text('first_seen_at'),
    lastSeenAt: text('last_seen_at'),
    recordedCostUsd: real('recorded_cost_usd'),
    nativeAmount: real('native_amount'),
    nativeUnit: text('native_unit'),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.runId, t.model, t.evidence] }),
    evidenceCheck: check(
      'usage_run_models_evidence',
      sql`${t.evidence} IN ('request','turn_context','run_summary','none')`,
    ),
  }),
);
