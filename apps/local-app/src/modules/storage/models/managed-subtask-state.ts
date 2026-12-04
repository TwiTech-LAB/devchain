import type { ExternalManagedSubtaskLink, UpdateExternalManagedSubtaskLink } from './domain.models';

export const REMOTE_SCOPE_MISMATCH = 'remote_scope_mismatch';

export const MANAGED_SUBTASK_RETRY_BLOCKED_REASONS = [
  'ownership_marker_missing',
  'ownership_mismatch',
  'parent_mismatch',
  'work_area_mismatch',
  'multiple_owned_children',
  'ownership_scan_incomplete',
  'connection_generation_changed',
  'remote_task_missing',
  'remote_task_missing_after_update',
  'remote_task_missing_after_unknown_update',
] as const;

const blockedRetryReasons = new Set<string>(MANAGED_SUBTASK_RETRY_BLOCKED_REASONS);

type Tombstone = Pick<ExternalManagedSubtaskLink, 'tombstoneState' | 'tombstonedAt'>;
export type RemovalTombstone = Extract<Tombstone['tombstoneState'], 'local_deleted' | 'move_out'>;
export type ManagedSubtaskFence = Pick<
  ExternalManagedSubtaskLink,
  'connectionIdSnapshot' | 'connectionGeneration'
>;

export type ManagedSubtaskState = Tombstone &
  Pick<ExternalManagedSubtaskLink, 'operationPhase' | 'safeErrorCode' | 'retryAt'>;

type TransitionRow = ManagedSubtaskState &
  ManagedSubtaskFence &
  Pick<ExternalManagedSubtaskLink, 'remoteTaskId' | 'desiredFingerprint' | 'confirmedFingerprint'>;

export type ManagedSubtaskPlainUpdate = Pick<
  UpdateExternalManagedSubtaskLink,
  | 'connectionIdSnapshot'
  | 'connectionGeneration'
  | 'syncSettingRevision'
  | 'remoteTaskId'
  | 'remoteKey'
  | 'confirmedVersion'
  | 'confirmedFingerprint'
>;

export type ManagedSubtaskEvent =
  | { type: 'verify_requested' }
  | { type: 'retry_requested' }
  | { type: 'dispatch_recovered' }
  | { type: 'removal_tombstoned'; tombstone: RemovalTombstone }
  | { type: 'desired_changed'; version: number; fingerprint: string }
  | { type: 'dispatch_admitted'; operation: 'create' | 'update' | 'delete' }
  | { type: 'confirmed'; observedFence: ManagedSubtaskFence }
  | {
      type: 'verification_proved_dispatch_safe';
      observedFence: ManagedSubtaskFence;
      tombstone?: RemovalTombstone;
    }
  | { type: 'verification_blocked'; reason: string; observedFence: ManagedSubtaskFence }
  | { type: 'connection_fence_blocked'; reason: string }
  | { type: 'outcome_uncertain'; reason: string; retryAt: string | null }
  | { type: 'verification_failed'; reason: string; retryable: boolean; retryAt: string | null }
  | { type: 'pre_dispatch_deferred'; reason: string; retryable: boolean; retryAt: string | null }
  | { type: 'connection_fence_refreshed' }
  | { type: 'settings_fence_refreshed'; observedFence: ManagedSubtaskFence }
  | {
      type: 'remote_scope_mismatch';
      removal?: {
        before: Tombstone & { tombstoneState: 'active' | RemovalTombstone };
        applied: Tombstone & { tombstoneState: RemovalTombstone };
      };
    }
  | { type: 'connection_disconnected' }
  | { type: 'orphan_risk_acknowledged' };

type TransitionResult = { allowed: true; state: ManagedSubtaskState } | Refusal;
type Refusal = { allowed: false; reason: string };

export function isManagedSubtaskRetryBlockedReason(
  code: string | null,
): code is (typeof MANAGED_SUBTASK_RETRY_BLOCKED_REASONS)[number] {
  return code !== null && blockedRetryReasons.has(code);
}

const STATE_FIELDS = [
  'operationPhase',
  'safeErrorCode',
  'retryAt',
  'tombstoneState',
  'tombstonedAt',
] as const satisfies readonly (keyof ManagedSubtaskState)[];

export function sameManagedSubtaskState(a: ManagedSubtaskState, b: ManagedSubtaskState): boolean {
  return STATE_FIELDS.every((field) => a[field] === b[field]);
}

export function isRemovalTombstone(
  state: ManagedSubtaskState['tombstoneState'],
): state is RemovalTombstone {
  return state === 'local_deleted' || state === 'move_out';
}

export function isOutcomeUnknownPhase(phase: ManagedSubtaskState['operationPhase']): boolean {
  return phase === 'dispatch_admitted' || phase === 'outcome_unknown';
}

/** The desired content is already confirmed: only the epic version changed. */
export function isManagedSubtaskVersionOnlyChange(
  row: Pick<TransitionRow, 'remoteTaskId' | 'confirmedFingerprint' | 'desiredFingerprint'>,
  fingerprint: string,
): boolean {
  return (
    row.remoteTaskId !== null &&
    row.confirmedFingerprint === fingerprint &&
    row.desiredFingerprint === fingerprint
  );
}

export function managedSubtaskFenceMatches(
  stored: ManagedSubtaskFence,
  observed: ManagedSubtaskFence,
): boolean {
  return (
    stored.connectionIdSnapshot === observed.connectionIdSnapshot &&
    stored.connectionGeneration === observed.connectionGeneration
  );
}

export function managedSubtaskVerifyDecision(
  row: Pick<ManagedSubtaskState, 'operationPhase' | 'tombstoneState'>,
): { allowed: true; reason: null } | Refusal {
  if (row.tombstoneState === 'orphan_risk') {
    return refuse('orphan_risk');
  }
  if (!isOutcomeUnknownPhase(row.operationPhase) && row.operationPhase !== 'needs_attention') {
    return refuse('verify_not_available');
  }
  return { allowed: true, reason: null };
}

export function canVerifyManagedSubtask(
  row: Pick<ManagedSubtaskState, 'operationPhase' | 'tombstoneState'>,
): boolean {
  return managedSubtaskVerifyDecision(row).allowed;
}

export function managedSubtaskRetryDecision(
  row: Pick<ManagedSubtaskState, 'operationPhase' | 'safeErrorCode' | 'tombstoneState'>,
): { allowed: true; reason: null } | Refusal {
  if (row.tombstoneState === 'orphan_risk') {
    return refuse('orphan_risk');
  }
  if (isOutcomeUnknownPhase(row.operationPhase)) {
    return refuse('verification_required');
  }
  if (isManagedSubtaskRetryBlockedReason(row.safeErrorCode)) {
    return refuse(row.safeErrorCode);
  }
  if (row.operationPhase !== 'pre_dispatch' && row.operationPhase !== 'needs_attention') {
    return refuse('retry_not_available');
  }
  return { allowed: true, reason: null };
}

function refuse(reason: string): Refusal {
  return { allowed: false, reason };
}

function removalTombstone(row: Tombstone, tombstone: RemovalTombstone, now: string): Tombstone {
  return {
    tombstoneState: row.tombstoneState === 'local_deleted' ? 'local_deleted' : tombstone,
    tombstonedAt: row.tombstonedAt ?? now,
  };
}

export function transitionManagedSubtask(
  row: TransitionRow,
  event: ManagedSubtaskEvent,
  now: string,
): TransitionResult {
  const { operationPhase, safeErrorCode, retryAt, tombstoneState, tombstonedAt } = row;
  const unknown = isOutcomeUnknownPhase(operationPhase);
  const orphanRisk = tombstoneState === 'orphan_risk';
  const blocked = isManagedSubtaskRetryBlockedReason(safeErrorCode);

  if (
    orphanRisk &&
    event.type !== 'connection_fence_blocked' &&
    event.type !== 'connection_fence_refreshed' &&
    event.type !== 'remote_scope_mismatch' &&
    event.type !== 'connection_disconnected' &&
    event.type !== 'orphan_risk_acknowledged'
  ) {
    return refuse('orphan_risk');
  }

  if ('observedFence' in event && !managedSubtaskFenceMatches(row, event.observedFence)) {
    return refuse('connection_generation_changed');
  }

  const apply = (patch: Partial<ManagedSubtaskState> = {}): TransitionResult => {
    const state = {
      operationPhase,
      safeErrorCode,
      retryAt,
      tombstoneState,
      tombstonedAt,
      ...patch,
    };
    if (
      blocked &&
      event.type !== 'confirmed' &&
      event.type !== 'verification_proved_dispatch_safe' &&
      event.type !== 'verification_blocked'
    ) {
      state.safeErrorCode = safeErrorCode;
    }
    return { allowed: true, state };
  };

  switch (event.type) {
    case 'verify_requested': {
      const decision = managedSubtaskVerifyDecision(row);
      return decision.allowed
        ? apply({ operationPhase: 'outcome_unknown', retryAt: null })
        : decision;
    }
    case 'retry_requested': {
      const decision = managedSubtaskRetryDecision(row);
      return decision.allowed
        ? apply({ operationPhase: 'pre_dispatch', safeErrorCode: null, retryAt: null })
        : decision;
    }
    case 'dispatch_recovered':
      return operationPhase === 'dispatch_admitted'
        ? apply({
            operationPhase: 'outcome_unknown',
            safeErrorCode: 'recovered_dispatched_operation',
          })
        : refuse('dispatch_not_admitted');
    case 'removal_tombstoned':
      return apply(removalTombstone(row, event.tombstone, now));
    case 'desired_changed': {
      const versionOnlyChange = isManagedSubtaskVersionOnlyChange(row, event.fingerprint.trim());
      return apply({
        operationPhase:
          operationPhase === 'confirmed' && tombstoneState === 'active' && !versionOnlyChange
            ? 'pre_dispatch'
            : operationPhase,
        safeErrorCode: null,
        retryAt: null,
      });
    }
    case 'dispatch_admitted':
      if (blocked) {
        return refuse(safeErrorCode);
      }
      if (operationPhase !== 'pre_dispatch' && operationPhase !== 'confirmed') {
        return refuse('dispatch_not_available');
      }
      if (tombstoneState !== 'active' && event.operation !== 'delete') {
        return refuse('removal_requires_delete');
      }
      return apply({ operationPhase: 'dispatch_admitted', safeErrorCode: null, retryAt: null });
    case 'confirmed':
      if (tombstoneState !== 'active') {
        return refuse('removal_requires_delete');
      }
      return unknown || operationPhase === 'confirmed'
        ? apply({ operationPhase: 'confirmed', safeErrorCode: null, retryAt: null })
        : refuse('confirmation_not_available');
    case 'verification_proved_dispatch_safe':
      return apply({
        operationPhase: 'pre_dispatch',
        safeErrorCode: null,
        retryAt: null,
        ...(event.tombstone ? removalTombstone(row, event.tombstone, now) : {}),
      });
    case 'verification_blocked':
    case 'connection_fence_blocked':
      if (!isManagedSubtaskRetryBlockedReason(event.reason)) {
        return refuse('blocking_reason_required');
      }
      if (orphanRisk) {
        return apply();
      }
      return apply({
        operationPhase:
          event.type === 'connection_fence_blocked' && unknown ? operationPhase : 'needs_attention',
        safeErrorCode: event.reason,
        retryAt: null,
      });
    case 'outcome_uncertain':
      return apply({
        operationPhase: 'outcome_unknown',
        safeErrorCode: event.reason,
        retryAt: event.retryAt,
      });
    case 'verification_failed':
      if (unknown || event.retryable) {
        return apply({
          operationPhase: 'outcome_unknown',
          safeErrorCode: event.reason,
          retryAt: event.retryAt,
        });
      }
      if (isManagedSubtaskRetryBlockedReason(event.reason.trim())) {
        return refuse('non_blocking_reason_required');
      }
      return apply({
        operationPhase: 'needs_attention',
        safeErrorCode: event.reason,
        retryAt: null,
      });
    case 'pre_dispatch_deferred':
      return apply({
        operationPhase: event.retryable || unknown ? operationPhase : 'needs_attention',
        safeErrorCode: event.reason,
        retryAt: event.retryable ? event.retryAt : null,
      });
    case 'connection_fence_refreshed':
      return operationPhase === 'needs_attention' || orphanRisk
        ? apply()
        : apply({ safeErrorCode: null, retryAt: null });
    case 'settings_fence_refreshed':
      return unknown && isRemovalTombstone(tombstoneState)
        ? apply({ safeErrorCode: null, retryAt: null })
        : refuse('settings_fence_refresh_not_available');
    case 'remote_scope_mismatch': {
      if (orphanRisk) {
        return apply();
      }
      const removal = event.removal;
      // A failed scope check can roll back only the provisional removal from this pass.
      const restore =
        removal?.applied.tombstoneState === tombstoneState &&
        removal.applied.tombstonedAt === tombstonedAt;
      return apply({
        operationPhase: unknown ? 'outcome_unknown' : 'needs_attention',
        safeErrorCode: REMOTE_SCOPE_MISMATCH,
        retryAt: null,
        ...(restore
          ? {
              tombstoneState: removal.before.tombstoneState,
              tombstonedAt: removal.before.tombstonedAt,
            }
          : {}),
      });
    }
    case 'connection_disconnected':
      return apply({ safeErrorCode: 'connection_missing', retryAt: null });
    case 'orphan_risk_acknowledged':
      return unknown && !orphanRisk
        ? apply({
            tombstoneState: 'orphan_risk',
            tombstonedAt: now,
            safeErrorCode: 'connection_changed_with_unresolved_outcome',
          })
        : apply();
  }
}
