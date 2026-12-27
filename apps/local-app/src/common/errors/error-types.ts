export class AppError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly statusCode: number = 500,
    public readonly details?: Record<string, unknown>,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = this.constructor.name;
    Error.captureStackTrace(this, this.constructor);
  }
}

export class NotFoundError extends AppError {
  constructor(
    public readonly resource: string,
    identifier?: string,
  ) {
    super(
      `${resource}${identifier ? ` with identifier ${identifier}` : ''} not found`,
      'not_found',
      404,
    );
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: Record<string, unknown>, code = 'validation_error') {
    super(message, code, 400, details);
  }
}

export class PresetNotFoundError extends ValidationError {
  constructor(projectId: string, presetName: string) {
    super(`Preset "${presetName}" not found`, { projectId, presetName });
  }
}

export class PresetNameConflictError extends ValidationError {
  constructor(projectId: string, presetName: string, hint: string) {
    super(`Preset with name "${presetName}" already exists (case-insensitive)`, {
      projectId,
      presetName,
      hint,
    });
  }
}

export class ConflictError extends AppError {
  constructor(message: string, details?: Record<string, unknown>, options?: ErrorOptions) {
    super(message, 'conflict', 409, details, options);
  }
}

export class ForbiddenError extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 'forbidden', 403, details);
  }
}

export class OptimisticLockError extends AppError {
  constructor(resource: string, identifier: string, details?: Record<string, unknown>) {
    super(
      `${resource} with identifier ${identifier} was modified by another operation. Please refresh and try again.`,
      'optimistic_lock_error',
      409,
      details,
    );
  }
}

export class StorageError extends AppError {
  constructor(message: string, details?: Record<string, unknown>, options?: ErrorOptions) {
    super(message, 'storage_error', 500, details, options);
  }
}

/** The stored value stays. A new key replaces it. */
export class RemoteApiKeyUnreadableError extends StorageError {
  constructor() {
    super('DevChain cannot open the stored API key of this VM. Enter it again.');
  }
}

/** The agent is disabled: it cannot run, receive messages or take a protected role. */
export class AgentDisabledError extends AppError {
  constructor(agent: { id: string; name: string }) {
    super(`Agent ${agent.name} is disabled. Enable it first.`, 'AGENT_DISABLED', 409, {
      agentId: agent.id,
    });
  }
}

/**
 * The Vault cannot encrypt or decrypt now because it is not set up or still
 * locked. Callers treat this as "not available now", never as absent or corrupt.
 */
export class VaultUnavailableError extends AppError {
  constructor(state: string, message = 'The Vault is not available now.') {
    super(message, 'vault_unavailable', 503, { state });
  }
}

/**
 * An agent with Vault grants cannot launch while the Vault is locked or not set up, or,
 * on a claimed VM, while its value cache is not ready.
 */
export class VaultLockedError extends AppError {
  constructor(
    state: string,
    message = 'The Vault is locked. Unlock the Vault to use Vault entries.',
  ) {
    super(message, 'VAULT_LOCKED', 409, { state });
  }
}

/**
 * The agent may not use the Vault: its project has no Vault access (`VAULT_NOT_ENABLED`),
 * or the access does not cover its profile family (`VAULT_ACCESS_DENIED`).
 */
export class VaultAccessRefusedError extends AppError {
  constructor(code: 'VAULT_NOT_ENABLED' | 'VAULT_ACCESS_DENIED') {
    super(
      code === 'VAULT_NOT_ENABLED'
        ? 'The Vault is off for this project. The user can turn it on in the Vault settings of the project.'
        : 'The Vault of this project is not available to agents of this role. The user can add the role in the Vault settings of the project.',
      code,
      403,
      // `details.code` too, as other Vault refusals carry it.
      { code },
    );
  }
}

export class IOError extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 'io_error', 500, details);
  }
}

export class BusyError extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 'busy', 409, details);
  }
}

export class TimeoutError extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 'timeout', 408, details);
  }
}

export class PasteNotConfirmedError extends AppError {
  constructor(
    public readonly sessionName: string,
    details?: Record<string, unknown>,
  ) {
    super(`Paste delivery not confirmed for session ${sessionName}`, 'paste_not_confirmed', 500, {
      sessionName,
      ...details,
    });
  }
}

export class TeamMemberCapReachedError extends AppError {
  constructor(maxMembers: number, currentNonLeadCount: number) {
    super('Team is at member cap', 'team_member_cap_reached', 409, {
      maxMembers,
      currentNonLeadCount,
    });
  }
}

export class WorktreeCapReachedError extends AppError {
  constructor(maxWorktrees: number, currentCount: number) {
    super('Project is at worktree cap', 'worktree_cap_reached', 409, {
      maxWorktrees,
      currentCount,
    });
  }
}

export class UnsupportedProviderError extends AppError {
  constructor(
    public readonly providerName: string,
    supportedProviders: string[],
  ) {
    super(
      `Unsupported provider: ${providerName}. Supported providers: ${supportedProviders.join(', ')}`,
      'unsupported_provider',
      400,
      { providerName, supportedProviders },
    );
  }
}

export class DescriptionEditNotFoundError extends AppError {
  constructor(index: number, find: string, matchCount: number) {
    super(
      `Description edit ${index} did not match: the "find" text does not occur in the current description.`,
      'description_edit_not_found',
      409,
      { index, find, matchCount },
    );
  }
}

export class DescriptionEditAmbiguousError extends AppError {
  constructor(index: number, find: string, matchCount: number) {
    super(
      `Description edit ${index} is ambiguous: the "find" text occurs ${matchCount} times. Add surrounding context to make it unique.`,
      'description_edit_ambiguous',
      409,
      { index, find, matchCount },
    );
  }
}

export interface RelationRouteEffectFacts {
  sourceEpicId: string;
  targetEpicId: string;
}

export class RelationConfirmationRequiredError extends AppError {
  constructor(currentEffect: RelationRouteEffectFacts) {
    super(
      'This change displaces an active relation time route. Confirm the current route effect and retry with the accepted facts, or delete the displaced Related pair explicitly and retry.',
      'relation_confirmation_required',
      409,
      { currentEffect },
    );
  }
}

/**
 * A replica apply step failed. The whole apply transaction has rolled back.
 * `message` never includes row content: payloads carry secrets.
 */
export class ReplicaApplyError extends AppError {
  constructor(
    public readonly table: string,
    public readonly rowId: string,
    reason: string,
  ) {
    super(`Replica apply failed at ${table} row ${rowId}: ${reason}`, 'replica_apply_error', 422, {
      table,
      rowId,
    });
  }
}

/**
 * A replica apply would release managed projections whose lock the caller does not
 * hold; the apply has rolled back. Retry while holding `projectionIds` as well.
 */
export class ProjectionLockCoverageError extends Error {
  constructor(public readonly projectionIds: string[]) {
    super('Replica apply releases managed projections that are not locked');
    this.name = 'ProjectionLockCoverageError';
  }
}

/** Built-in DevChain skills are always on; a targeted disable is refused. */
export class SkillSourceAlwaysEnabledError extends AppError {
  constructor(sourceName: string, details?: Record<string, unknown>) {
    super(
      `Skill source ${sourceName} is always enabled and cannot be disabled.`,
      'SKILL_SOURCE_ALWAYS_ENABLED',
      409,
      { sourceName, ...details },
    );
  }
}

/** A remote handoff has frozen the project; writes resume after thaw or release. */
export class ProjectFrozenError extends AppError {
  constructor(public readonly projectId: string) {
    super('Project is frozen for a remote handoff.', 'PROJECT_FROZEN', 423, { projectId });
  }
}

/** A project delete is running; it admits only its own session stops and writes. */
export class ProjectBeingDeletedError extends AppError {
  constructor(public readonly projectId: string) {
    super('Project is being deleted.', 'PROJECT_BEING_DELETED', 409, { projectId });
  }
}

/** The project is bound to a remote, which is its only writer until it is taken back. */
export class ProjectRemoteError extends AppError {
  constructor(
    public readonly projectId: string,
    public readonly remoteId: string,
    public readonly remoteName: string | null,
  ) {
    super(
      remoteName
        ? `Project is connected to remote "${remoteName}"; change it there.`
        : 'Project is connected to a remote; change it there.',
      'PROJECT_REMOTE',
      423,
      { projectId, remoteId, remoteName },
    );
  }
}

/** A replica could not be built; `details.errors` lists the preflight failures. */
export class ReplicaPreflightError extends AppError {
  constructor(errors: readonly Record<string, unknown>[]) {
    super('Project replica preflight failed.', 'REPLICA_PREFLIGHT_FAILED', 422, { errors });
  }
}

/**
 * Wraps a relation error from composite Epic creation so the failing input
 * index travels with it. The wrapped error keeps its own code, status, and
 * details; surfaces should project the cause and merge in `relationIndex`.
 */
export class IndexedRelationError extends AppError {
  constructor(
    public readonly relationIndex: number,
    public readonly cause: AppError,
  ) {
    super(cause.message, cause.code, cause.statusCode, cause.details);
  }
}

/**
 * Two relations in one Epic-creation list would both create an eligible
 * Related time route from the new Epic; one source may hold only one. The
 * whole create rolls back, so the remedy is to fix the list, not to delete
 * any stored pair.
 */
export class RelationRouteConflictError extends AppError {
  constructor(
    relationIndex: number,
    conflictingRelationIndex: number | null,
    currentEffect: RelationRouteEffectFacts,
  ) {
    super(
      conflictingRelationIndex !== null
        ? `Relations ${conflictingRelationIndex} and ${relationIndex} both create an eligible Related time route from the new epic. Remove or change one of them and retry.`
        : `Relation ${relationIndex} conflicts with an existing eligible Related time route from the new epic. Remove or change it and retry.`,
      'relation_route_conflict',
      409,
      { relationIndex, conflictingRelationIndex, currentEffect },
    );
  }
}
