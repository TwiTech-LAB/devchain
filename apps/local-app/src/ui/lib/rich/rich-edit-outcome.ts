import type {
  ExternalEditSessionView,
  ExternalSessionVerifyResult,
  ExternalSessionWriteOutcome,
} from '@/modules/external-integrations/models/external-edit-session.models';
import type { ExternalRichDocumentV1 } from '@/modules/external-integrations/models/external-rich-document';
import type { RichDraft, RichDraftRefusal } from './tiptap-json';

export type RichEditKind = 'description' | 'comment';

/**
 * - `unknown`: the server accepts Verify, or a retry of the same document.
 * - `unverified`: the server accepts Verify only and refuses every save.
 * - `diverged`, `expired`, `gone`: this session cannot save again as it is.
 */
export type RichEditPhase =
  | 'idle'
  | 'opening'
  | 'editing'
  | 'saving'
  | 'saved'
  | 'unknown'
  | 'unverified'
  | 'diverged'
  | 'expired'
  | 'gone';

export interface RichEditResolution {
  phase: RichEditPhase;
  message: string | null;
  /** `patch`: the submitted document is confirmed. `refetch`: loaded content may be stale. */
  cache: 'none' | 'patch' | 'refetch';
}

export const NEWER_DRAFT_MESSAGE =
  'Your earlier version was saved. The newer changes in the editor are not saved yet.';

const REFUSAL_MESSAGES: Record<RichDraftRefusal, string> = {
  empty: 'The content is empty. Enter some text before you save.',
  too_long: 'The content is too long to save. Shorten it, or split long paragraphs.',
  unsupported_link: 'Only http and https links can be saved. Change or remove the other links.',
  unsupported_nesting:
    'List items and quotes can hold only plain paragraphs, one for each list item. Move the nested content out before you save.',
  unsupported_content: 'The editor holds content that cannot be saved. Remove it before you save.',
};

export function draftRefusalMessage(refusal: RichDraftRefusal): string {
  return REFUSAL_MESSAGES[refusal];
}

/** True when the editor changed after `submitted` was sent, so the draft must outlive the save. */
export function hasNewerDraft(
  draft: RichDraft | null,
  submitted: ExternalRichDocumentV1 | null,
): boolean {
  return draft !== null && !(draft.conversion.ok && draft.conversion.document === submitted);
}

/** The remote content is not what the edit started from: nothing may be saved. */
export function divergedResolution(kind: RichEditKind): RichEditResolution {
  return {
    phase: 'diverged',
    message:
      kind === 'description'
        ? 'The description changed at the provider. Save is blocked until you reload it.'
        : 'The comment changed at the provider. Copy your draft, then cancel and edit it again.',
    cache: 'refetch',
  };
}

function expiredResolution(kind: RichEditKind, cause: string): RichEditResolution {
  const recovery =
    kind === 'description'
      ? 'Refresh the session to continue with your draft.'
      : 'Copy your draft, then cancel and edit the comment again.';
  return { phase: 'expired', message: `${cause} ${recovery}`, cache: 'refetch' };
}

function goneResolution(kind: RichEditKind): RichEditResolution {
  // No refetch: it could remove the row that still shows the draft.
  return {
    phase: 'gone',
    message: `The ${kind === 'description' ? 'task' : 'comment'} no longer exists at the provider. Copy your draft to keep it.`,
    cache: 'none',
  };
}

/** The phase that the server-side session state allows, with a message for the usable phases. */
function resolveBySession(
  kind: RichEditKind,
  session: ExternalEditSessionView | null,
  messages: { editing: string; unconfirmed: string },
): RichEditResolution {
  switch (session?.state) {
    case 'editable':
      return { phase: 'editing', message: messages.editing, cache: 'none' };
    case 'outcome_unknown':
      return { phase: 'unknown', message: messages.unconfirmed, cache: 'none' };
    case 'saved_unverified':
      return { phase: 'unverified', message: messages.unconfirmed, cache: 'none' };
    case 'diverged':
      return divergedResolution(kind);
    case 'invalidated':
      return expiredResolution(kind, 'The provider connection changed.');
    case 'expired':
    case undefined:
      return expiredResolution(kind, 'The editing session expired.');
  }
}

function resolveSave(kind: RichEditKind, outcome: ExternalSessionWriteOutcome): RichEditResolution {
  if (outcome.outcome === 'saved') {
    return { phase: 'saved', message: null, cache: 'patch' };
  }
  if (outcome.outcome !== 'pre_dispatch_rejected') {
    const unconfirmed =
      outcome.outcome === 'saved_unverified'
        ? 'The change was sent, but the provider does not show it yet. Verify it.'
        : 'The save result could not be confirmed. Verify it, or retry the same content.';
    return resolveBySession(kind, outcome.session, { editing: unconfirmed, unconfirmed });
  }
  switch (outcome.reason) {
    case 'session_not_found':
    case 'session_expired':
      return expiredResolution(kind, 'The editing session expired.');
    case 'connection_superseded':
      return expiredResolution(kind, 'The provider connection changed.');
    case 'diverged':
    case 'revision_conflict':
      return divergedResolution(kind);
    case 'target_gone':
      return goneResolution(kind);
    case 'operation_busy': {
      const busy = 'Another operation is in progress. Try again shortly.';
      return resolveBySession(kind, outcome.session, { editing: busy, unconfirmed: busy });
    }
    case 'unsupported_content': {
      const unsupported =
        kind === 'comment' && outcome.session?.provider === 'clickup'
          ? 'A ClickUp comment can hold only one paragraph. Remove line breaks, lists, headings and quotes, then save again.'
          : 'The provider cannot store this formatting. Simplify it and save again.';
      return resolveBySession(kind, outcome.session, {
        editing: unsupported,
        unconfirmed: unsupported,
      });
    }
    case 'session_not_editable': {
      const resolution = resolveBySession(kind, outcome.session, {
        editing: 'The save was refused. Try again.',
        unconfirmed: 'An earlier save is not confirmed yet. Verify it before you save again.',
      });
      // The refused document is not the pending one, so a retry would fail too.
      return resolution.phase === 'unknown' ? { ...resolution, phase: 'unverified' } : resolution;
    }
  }
}

function resolveVerify(
  kind: RichEditKind,
  result: ExternalSessionVerifyResult,
): RichEditResolution {
  if (result.reason !== null) {
    return expiredResolution(kind, 'The editing session expired.');
  }
  switch (result.remoteState) {
    case 'new_payload':
      return { phase: 'saved', message: null, cache: 'refetch' };
    case 'gone':
      return goneResolution(kind);
    case 'diverged':
      return result.session?.state === 'invalidated'
        ? expiredResolution(kind, 'The provider connection changed.')
        : divergedResolution(kind);
    case 'old_baseline':
      return resolveBySession(kind, result.session, {
        editing: 'The provider still has the old content. Save again.',
        unconfirmed: 'The provider still has the old content. Retry the same content.',
      });
    case null: {
      const inconclusive = 'The provider content could not be checked. Verify again.';
      return resolveBySession(kind, result.session, {
        editing: inconclusive,
        unconfirmed: inconclusive,
      });
    }
  }
}

/** Maps every save outcome and verify result to what the edit surfaces show and refresh. */
export function resolveRichEditResult(
  kind: RichEditKind,
  result: ExternalSessionWriteOutcome | ExternalSessionVerifyResult,
): RichEditResolution {
  return 'outcome' in result ? resolveSave(kind, result) : resolveVerify(kind, result);
}
