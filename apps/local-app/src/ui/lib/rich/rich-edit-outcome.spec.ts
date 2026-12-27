import type {
  ExternalEditSessionState,
  ExternalEditSessionView,
  ExternalSessionVerifyResult,
  ExternalSessionWriteOutcome,
  ExternalSessionWriteRejectionReason,
} from '@/modules/external-integrations/models/external-edit-session.models';
import {
  resolveRichEditResult,
  type RichEditPhase,
  type RichEditResolution,
} from './rich-edit-outcome';

// Pure decision table: every server answer, for both kinds, without React.

type Cache = RichEditResolution['cache'];
type State = ExternalEditSessionState | null;

function view(state: ExternalEditSessionState): ExternalEditSessionView {
  return {
    sessionId: 'session-1',
    kind: 'comment_edit',
    provider: 'jira',
    remoteTaskId: 'KAN-1',
    remoteCommentId: 'c1',
    state,
    revision: 0,
    baselineFingerprint: 'fp',
    createdAt: '',
    lastActivityAt: '',
    idleExpiresAt: '',
    absoluteExpiresAt: '',
  };
}

const session = (state: State) => (state === null ? null : view(state));

const KINDS = ['description', 'comment'] as const;

// Record keys make the compiler reject a table that misses a new reason.
const REJECTIONS: Record<
  ExternalSessionWriteRejectionReason,
  Array<[State, RichEditPhase, Cache]>
> = {
  session_not_found: [[null, 'expired', 'refetch']],
  session_expired: [[null, 'expired', 'refetch']],
  session_not_editable: [
    ['outcome_unknown', 'unverified', 'none'],
    ['saved_unverified', 'unverified', 'none'],
    ['diverged', 'diverged', 'refetch'],
    ['invalidated', 'expired', 'refetch'],
    ['editable', 'editing', 'none'],
    [null, 'expired', 'refetch'],
  ],
  revision_conflict: [['editable', 'diverged', 'refetch']],
  operation_busy: [
    ['editable', 'editing', 'none'],
    ['outcome_unknown', 'unknown', 'none'],
    [null, 'expired', 'refetch'],
  ],
  connection_superseded: [['invalidated', 'expired', 'refetch']],
  unsupported_content: [['editable', 'editing', 'none']],
  diverged: [['diverged', 'diverged', 'refetch']],
  target_gone: [['invalidated', 'gone', 'none']],
};

const VERIFIED: Record<
  NonNullable<ExternalSessionVerifyResult['remoteState']>,
  Array<[ExternalEditSessionState, RichEditPhase, Cache]>
> = {
  new_payload: [['editable', 'saved', 'refetch']],
  old_baseline: [
    ['outcome_unknown', 'unknown', 'none'],
    ['editable', 'editing', 'none'],
  ],
  diverged: [
    ['diverged', 'diverged', 'refetch'],
    ['invalidated', 'expired', 'refetch'],
  ],
  gone: [['invalidated', 'gone', 'none']],
};

describe.each(KINDS)('resolveRichEditResult for a %s', (kind) => {
  it.each(
    Object.entries(REJECTIONS).flatMap(([reason, rows]) =>
      rows.map(([state, phase, cache]) => [reason, state, phase, cache] as const),
    ),
  )('save refused with %s, session %s: %s', (reason, state, phase, cache) => {
    const result = resolveRichEditResult(kind, {
      outcome: 'pre_dispatch_rejected',
      reason: reason as ExternalSessionWriteRejectionReason,
      session: session(state),
    });
    expect(result).toEqual({ phase, cache, message: expect.stringMatching(/\S/) });
  });

  it.each<[ExternalSessionWriteOutcome, RichEditPhase, Cache]>([
    [{ outcome: 'saved', revision: 1, session: view('editable') }, 'saved', 'patch'],
    [{ outcome: 'saved_unverified', session: view('saved_unverified') }, 'unverified', 'none'],
    [{ outcome: 'saved_unverified', session: view('diverged') }, 'diverged', 'refetch'],
    [{ outcome: 'saved_unverified', session: view('invalidated') }, 'expired', 'refetch'],
    [{ outcome: 'outcome_unknown', session: view('outcome_unknown') }, 'unknown', 'none'],
  ])('save outcome %o: %s', (outcome, phase, cache) => {
    const result = resolveRichEditResult(kind, outcome);
    expect(result).toMatchObject({ phase, cache });
    expect(result.message === null).toBe(phase === 'saved');
  });

  it.each(
    Object.entries(VERIFIED).flatMap(([remoteState, rows]) =>
      rows.map(([state, phase, cache]) => [remoteState, state, phase, cache] as const),
    ),
  )('verify found %s, session %s: %s', (remoteState, state, phase, cache) => {
    const result = resolveRichEditResult(kind, {
      session: view(state),
      remoteState: remoteState as ExternalSessionVerifyResult['remoteState'],
      reason: null,
    });
    expect(result).toMatchObject({ phase, cache });
    expect(result.message === null).toBe(phase === 'saved');
  });

  it.each<[ExternalSessionVerifyResult, RichEditPhase]>([
    [{ session: view('outcome_unknown'), remoteState: null, reason: null }, 'unknown'],
    [{ session: view('saved_unverified'), remoteState: null, reason: null }, 'unverified'],
    [{ session: null, remoteState: null, reason: 'session_not_found' }, 'expired'],
    [{ session: null, remoteState: null, reason: 'session_expired' }, 'expired'],
  ])('verify without an answer %o: %s', (result, phase) => {
    expect(resolveRichEditResult(kind, result)).toMatchObject({
      phase,
      message: expect.stringMatching(/\S/),
    });
  });
});

it.each([
  ['comment', 'clickup', /only one paragraph.*line breaks, lists/i],
  ['comment', 'jira', /cannot store this formatting/i],
  ['description', 'clickup', /cannot store this formatting/i],
] as const)('unsupported content of a %s at %s says what to change', (kind, provider, message) => {
  const result = resolveRichEditResult(kind, {
    outcome: 'pre_dispatch_rejected',
    reason: 'unsupported_content',
    session: { ...view('editable'), provider },
  });
  expect(result.message).toMatch(message);
});
