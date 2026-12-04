import {
  EXTERNAL_MANAGED_SUBTASK_OPERATION_PHASES,
  EXTERNAL_MANAGED_SUBTASK_TOMBSTONE_STATES,
} from './domain.models';
import type {
  ExternalManagedSubtaskOperationPhase,
  ExternalManagedSubtaskTombstoneState,
} from './domain.models';
import { transitionManagedSubtask } from './managed-subtask-state';
import type { ManagedSubtaskEvent } from './managed-subtask-state';

const now = '2026-11-28T00:00:00.000Z';
const tombstonedAt = '2026-11-27T00:00:00.000Z';
const retryAt = '2026-11-28T00:00:30.000Z';
const previouslyScheduledAt = '2026-11-28T00:01:00.000Z';
const fence = { connectionIdSnapshot: 'connection-1', connectionGeneration: 1 };

type Row = Parameters<typeof transitionManagedSubtask>[0];

function row(overrides: Partial<Row> = {}): Row {
  return {
    ...fence,
    remoteTaskId: 'managed-task',
    desiredFingerprint: 'fingerprint',
    confirmedFingerprint: 'fingerprint',
    operationPhase: 'outcome_unknown',
    safeErrorCode: 'provider_timeout',
    retryAt,
    tombstoneState: 'active',
    tombstonedAt: null,
    ...overrides,
  };
}

const preDispatch = 'pre_dispatch';
const admitted = 'dispatch_admitted';
const unknown = 'outcome_unknown';
const confirmed = 'confirmed';
const attention = 'needs_attention';
const refused = null;

type Phase = ExternalManagedSubtaskOperationPhase | null;
type PhaseRow = readonly [Phase, Phase, Phase, Phase, Phase];
type StateFields = Pick<Row, 'safeErrorCode' | 'retryAt' | 'tombstoneState' | 'tombstonedAt'>;
type Effect = Partial<StateFields> | ((current: Row) => Partial<StateFields>);
const samePhase = [preDispatch, admitted, unknown, confirmed, attention] as const;
const allRefused = [refused, refused, refused, refused, refused] as const;
const canVerify = [refused, unknown, unknown, refused, unknown] as const;
const canRetry = [preDispatch, refused, refused, refused, preDispatch] as const;
const canDispatch = [admitted, refused, refused, admitted, refused] as const;
const resetError = { safeErrorCode: null, retryAt: null };

// Columns follow EXTERNAL_MANAGED_SUBTASK_OPERATION_PHASES. Both delete tombstones share a row.
const cases = [
  [{ type: 'verify_requested' }, canVerify, canVerify, allRefused, { retryAt: null }],
  [{ type: 'retry_requested' }, canRetry, canRetry, allRefused, resetError],
  [
    { type: 'dispatch_recovered' },
    [refused, unknown, refused, refused, refused],
    [refused, unknown, refused, refused, refused],
    allRefused,
    { safeErrorCode: 'recovered_dispatched_operation' },
  ],
  [
    { type: 'removal_tombstoned', tombstone: 'local_deleted' },
    samePhase,
    samePhase,
    allRefused,
    (current) => ({
      tombstoneState: 'local_deleted',
      tombstonedAt: current.tombstoneState === 'active' ? now : tombstonedAt,
    }),
  ],
  [
    { type: 'desired_changed', version: 2, fingerprint: 'new' },
    [preDispatch, admitted, unknown, preDispatch, attention],
    samePhase,
    allRefused,
    resetError,
  ],
  [
    { type: 'dispatch_admitted', operation: 'create' },
    canDispatch,
    allRefused,
    allRefused,
    resetError,
  ],
  [
    { type: 'dispatch_admitted', operation: 'update' },
    canDispatch,
    allRefused,
    allRefused,
    resetError,
  ],
  [
    { type: 'dispatch_admitted', operation: 'delete' },
    canDispatch,
    canDispatch,
    allRefused,
    resetError,
  ],
  [
    { type: 'confirmed', observedFence: fence },
    [refused, confirmed, confirmed, confirmed, refused],
    allRefused,
    allRefused,
    resetError,
  ],
  [
    { type: 'verification_proved_dispatch_safe', observedFence: fence, tombstone: 'move_out' },
    [preDispatch, preDispatch, preDispatch, preDispatch, preDispatch],
    [preDispatch, preDispatch, preDispatch, preDispatch, preDispatch],
    allRefused,
    (current) => ({
      ...resetError,
      tombstoneState: current.tombstoneState === 'local_deleted' ? 'local_deleted' : 'move_out',
      tombstonedAt: current.tombstoneState === 'active' ? now : tombstonedAt,
    }),
  ],
  [
    { type: 'verification_blocked', reason: 'ownership_marker_missing', observedFence: fence },
    [attention, attention, attention, attention, attention],
    [attention, attention, attention, attention, attention],
    allRefused,
    { safeErrorCode: 'ownership_marker_missing', retryAt: null },
  ],
  [
    { type: 'connection_fence_blocked', reason: 'connection_generation_changed' },
    [attention, admitted, unknown, attention, attention],
    [attention, admitted, unknown, attention, attention],
    samePhase,
    (current) =>
      current.tombstoneState === 'orphan_risk'
        ? {}
        : { safeErrorCode: 'connection_generation_changed', retryAt: null },
  ],
  [
    { type: 'outcome_uncertain', reason: 'provider_transport_unavailable', retryAt },
    [unknown, unknown, unknown, unknown, unknown],
    [unknown, unknown, unknown, unknown, unknown],
    allRefused,
    { safeErrorCode: 'provider_transport_unavailable', retryAt },
  ],
  [
    { type: 'verification_failed', reason: 'provider_invalid_response', retryable: true, retryAt },
    [unknown, unknown, unknown, unknown, unknown],
    [unknown, unknown, unknown, unknown, unknown],
    allRefused,
    { safeErrorCode: 'provider_invalid_response', retryAt },
  ],
  [
    { type: 'verification_failed', reason: 'provider_request_rejected', retryable: false, retryAt },
    [attention, unknown, unknown, attention, attention],
    [attention, unknown, unknown, attention, attention],
    allRefused,
    (current) => ({
      safeErrorCode: 'provider_request_rejected',
      retryAt: [admitted, unknown].some((phase) => current.operationPhase === phase)
        ? retryAt
        : null,
    }),
  ],
  [
    { type: 'pre_dispatch_deferred', reason: 'provider_operation_busy', retryable: true, retryAt },
    samePhase,
    samePhase,
    allRefused,
    { safeErrorCode: 'provider_operation_busy', retryAt },
  ],
  [
    {
      type: 'pre_dispatch_deferred',
      reason: 'provider_request_rejected',
      retryable: false,
      retryAt,
    },
    [attention, admitted, unknown, attention, attention],
    [attention, admitted, unknown, attention, attention],
    allRefused,
    { safeErrorCode: 'provider_request_rejected', retryAt: null },
  ],
  [
    { type: 'connection_fence_refreshed' },
    samePhase,
    samePhase,
    samePhase,
    (current) =>
      current.operationPhase === attention || current.tombstoneState === 'orphan_risk'
        ? {}
        : resetError,
  ],
  [
    { type: 'settings_fence_refreshed', observedFence: fence },
    allRefused,
    [refused, admitted, unknown, refused, refused],
    allRefused,
    resetError,
  ],
  [
    { type: 'remote_scope_mismatch' },
    [attention, unknown, unknown, attention, attention],
    [attention, unknown, unknown, attention, attention],
    samePhase,
    (current) =>
      current.tombstoneState === 'orphan_risk'
        ? {}
        : { safeErrorCode: 'remote_scope_mismatch', retryAt: null },
  ],
  [
    { type: 'connection_disconnected' },
    samePhase,
    samePhase,
    samePhase,
    { safeErrorCode: 'connection_missing', retryAt: null },
  ],
  [
    { type: 'orphan_risk_acknowledged' },
    samePhase,
    samePhase,
    samePhase,
    (current) =>
      current.tombstoneState !== 'orphan_risk' &&
      [admitted, unknown].some((phase) => current.operationPhase === phase)
        ? {
            safeErrorCode: 'connection_changed_with_unresolved_outcome',
            tombstoneState: 'orphan_risk',
            tombstonedAt: now,
          }
        : {},
  ],
] satisfies ReadonlyArray<readonly [ManagedSubtaskEvent, PhaseRow, PhaseRow, PhaseRow, Effect]>;

const cells = cases.flatMap(([event, active, removal, orphanRisk, expectedEffect]) => {
  const expected: Record<ExternalManagedSubtaskTombstoneState, PhaseRow> = {
    active,
    local_deleted: removal,
    move_out: removal,
    orphan_risk: orphanRisk,
  };
  return EXTERNAL_MANAGED_SUBTASK_TOMBSTONE_STATES.flatMap((tombstoneState) =>
    EXTERNAL_MANAGED_SUBTASK_OPERATION_PHASES.map((operationPhase, index) => ({
      event,
      operationPhase,
      tombstoneState,
      expectedPhase: expected[tombstoneState][index],
      expectedEffect,
    })),
  );
});

// The transition has no I/O, so a unit spec can exercise every cell directly.
describe('managed subtask state', () => {
  it.each(cells)(
    '$event.type from $operationPhase / $tombstoneState gives $expectedPhase',
    ({ event, operationPhase, tombstoneState, expectedPhase, expectedEffect }) => {
      const current = row({
        operationPhase,
        tombstoneState,
        retryAt: previouslyScheduledAt,
        tombstonedAt: tombstoneState === 'active' ? null : tombstonedAt,
      });
      const result = transitionManagedSubtask(current, event, now);
      if (expectedPhase === null) {
        expect(result).toMatchObject({ allowed: false });
        return;
      }
      const effect =
        typeof expectedEffect === 'function' ? expectedEffect(current) : expectedEffect;
      expect(result).toEqual({
        allowed: true,
        state: {
          operationPhase: expectedPhase,
          safeErrorCode: current.safeErrorCode,
          retryAt: current.retryAt,
          tombstoneState,
          tombstonedAt: current.tombstonedAt,
          ...effect,
        },
      });
    },
  );

  it('preserves blocking reasons, unresolved outcomes and durable tombstones across the table', () => {
    const blockingReason = 'ownership_scan_incomplete';
    for (const { event, operationPhase, tombstoneState } of cells) {
      const current = row({ operationPhase, tombstoneState, safeErrorCode: blockingReason });
      const result = transitionManagedSubtask(current, event, now);
      if (!result.allowed) {
        continue;
      }

      const { state } = result;
      const context = { event: event.type, operationPhase, tombstoneState };
      const proof =
        event.type === 'confirmed' ||
        event.type === 'verification_proved_dispatch_safe' ||
        event.type === 'verification_blocked';
      if (!proof) {
        expect({ ...context, safeErrorCode: state.safeErrorCode }).toEqual({
          ...context,
          safeErrorCode: blockingReason,
        });
        if (operationPhase === admitted || operationPhase === unknown) {
          expect([admitted, unknown]).toContain(state.operationPhase);
        }
      } else {
        expect(state.safeErrorCode).toBe(
          event.type === 'verification_blocked' ? event.reason : null,
        );
      }
      if (tombstoneState === 'local_deleted' || tombstoneState === 'move_out') {
        expect(state.tombstoneState).not.toBe('active');
      }
      if (tombstoneState === 'orphan_risk') {
        expect(state).toMatchObject({
          operationPhase,
          tombstoneState,
          tombstonedAt: current.tombstonedAt,
        });
      }
    }
  });

  it.each([
    'confirmed',
    'verification_proved_dispatch_safe',
    'verification_blocked',
    'settings_fence_refreshed',
  ] as const)('refuses %s on either part of a stale connection fence', (type) => {
    for (const observedFence of [
      { ...fence, connectionIdSnapshot: 'old-connection' },
      { ...fence, connectionGeneration: 0 },
    ]) {
      const event =
        type === 'verification_blocked'
          ? { type, observedFence, reason: 'ownership_marker_missing' }
          : { type, observedFence };
      const current =
        type === 'settings_fence_refreshed' ? row({ tombstoneState: 'move_out' }) : row();
      expect(transitionManagedSubtask(current, event, now)).toEqual({
        allowed: false,
        reason: 'connection_generation_changed',
      });
    }
  });

  it.each([
    { type: 'verification_blocked', observedFence: fence, reason: 'provider_timeout' },
    { type: 'connection_fence_blocked', reason: 'provider_timeout' },
  ] satisfies ManagedSubtaskEvent[])('requires a blocking reason for $type', (event) => {
    expect(transitionManagedSubtask(row(), event, now)).toEqual({
      allowed: false,
      reason: 'blocking_reason_required',
    });
  });

  it.each([
    { type: 'retry_requested' },
    { type: 'dispatch_admitted', operation: 'update' },
  ] satisfies ManagedSubtaskEvent[])(
    'refuses $type while the row has a blocking reason',
    (event) => {
      const blockingReason = 'ownership_scan_incomplete';
      expect(
        transitionManagedSubtask(
          row({ operationPhase: preDispatch, safeErrorCode: blockingReason }),
          event,
          now,
        ),
      ).toEqual({
        allowed: false,
        reason: blockingReason,
      });
    },
  );

  it('preserves confirmation when only the desired version changes', () => {
    expect(
      transitionManagedSubtask(
        row({ operationPhase: confirmed }),
        {
          type: 'desired_changed',
          version: 2,
          fingerprint: 'fingerprint',
        },
        now,
      ),
    ).toMatchObject({
      allowed: true,
      state: { operationPhase: confirmed, safeErrorCode: null, retryAt: null },
    });
  });

  it('keeps local deletion ahead of move-out and preserves the original removal time', () => {
    expect(
      transitionManagedSubtask(
        row({ tombstoneState: 'local_deleted', tombstonedAt }),
        {
          type: 'removal_tombstoned',
          tombstone: 'move_out',
        },
        now,
      ),
    ).toMatchObject({ allowed: true, state: { tombstoneState: 'local_deleted', tombstonedAt } });
    expect(
      transitionManagedSubtask(
        row(),
        {
          type: 'verification_proved_dispatch_safe',
          observedFence: fence,
          tombstone: 'move_out',
        },
        now,
      ),
    ).toMatchObject({ allowed: true, state: { tombstoneState: 'move_out', tombstonedAt: now } });
  });

  it('restores only the matching provisional tombstone when scope changes', () => {
    const event = {
      type: 'remote_scope_mismatch',
      removal: {
        before: { tombstoneState: 'active', tombstonedAt: null },
        applied: { tombstoneState: 'move_out', tombstonedAt: now },
      },
    } satisfies ManagedSubtaskEvent;
    expect(
      transitionManagedSubtask(row({ tombstoneState: 'move_out', tombstonedAt: now }), event, now),
    ).toMatchObject({
      allowed: true,
      state: {
        tombstoneState: 'active',
        tombstonedAt: null,
        safeErrorCode: 'remote_scope_mismatch',
        retryAt: null,
      },
    });
    expect(
      transitionManagedSubtask(row({ tombstoneState: 'move_out', tombstonedAt }), event, now),
    ).toMatchObject({
      allowed: true,
      state: { tombstoneState: 'move_out', tombstonedAt },
    });
    expect(
      transitionManagedSubtask(
        row({ tombstoneState: 'local_deleted', tombstonedAt: now }),
        event,
        now,
      ),
    ).toMatchObject({
      allowed: true,
      state: { tombstoneState: 'local_deleted', tombstonedAt: now },
    });
  });

  it('records orphan risk once and leaves its state intact across fence checks', () => {
    const mark = { type: 'orphan_risk_acknowledged' } as const;
    const current = row();
    const state = {
      operationPhase: unknown,
      tombstoneState: 'orphan_risk',
      tombstonedAt: now,
      safeErrorCode: 'connection_changed_with_unresolved_outcome',
      retryAt,
    } as const;
    expect(transitionManagedSubtask(current, mark, now)).toEqual({ allowed: true, state });
    const orphan = { ...current, ...state };
    for (const event of [
      mark,
      { type: 'connection_fence_refreshed' },
      { type: 'connection_fence_blocked', reason: 'connection_generation_changed' },
      { type: 'remote_scope_mismatch' },
    ] satisfies ManagedSubtaskEvent[]) {
      expect(transitionManagedSubtask(orphan, event, retryAt)).toEqual({ allowed: true, state });
    }
  });
});
