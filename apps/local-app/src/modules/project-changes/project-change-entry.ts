/** Stands in place of an ID of another project, which a reader of this project may not see. */
export const OTHER_PROJECT = 'other_project';

/** `reason` qualifies a code. Both are closed sets. */
type ProjectChangeFact =
  | { kind: 'epic'; code: 'created' | 'updated' | 'edited' | 'deleted' | 'comment_added' }
  | { kind: 'track'; code: 'created' | 'removed' | 'board_and_roster_invalidated' }
  | { kind: 'track'; code: 'updated'; reason: 'status' | 'merged' | 'restored' }
  | { kind: 'session'; code: 'starting' | 'started' | 'restored' }
  | {
      kind: 'session';
      code: 'ended';
      reason: 'stopped' | 'crashed' | 'launch_failed' | 'retired' | 'restore_rolled_back';
    }
  | { kind: 'report'; code: 'captured' }
  | {
      kind: 'question';
      code:
        | 'opened'
        | 'delegated'
        | 'revoked'
        | 'unkept'
        | 'escalated'
        | 'answered'
        | 'resolved'
        | 'withdrawn'
        | 'gone';
    }
  | { kind: 'question'; code: 'delivery'; reason: 'sent' | 'uncertain' | 'failed' }
  // A template replace also moves epics of tracks, so its invalidation belongs to every track.
  // The one of a track removal has no reason and belongs to Main.
  | { kind: 'track'; code: 'board_and_roster_invalidated'; reason: 'replaced' }
  | { kind: 'agent'; code: 'created' | 'deleted' | 'disabled_changed' }
  | { kind: 'owner'; code: 'changed' }
  | { kind: 'team'; code: 'created' | 'deleted' | 'member_added' | 'member_removed' }
  | { kind: 'activity'; code: 'busy' | 'idle' }
  | { kind: 'native_prompt'; code: 'pending' }
  | {
      kind: 'native_prompt';
      code: 'cleared';
      reason:
        | 'answered'
        | 'replied_by_message'
        | 'replaced'
        | 'turn_ended'
        | 'session_ended'
        // Its end was not reported, and the provider or a person said that no prompt is open.
        | 'not_open';
    }
  | { kind: 'vault_request'; code: 'pending' }
  | { kind: 'vault_request'; code: 'resolved'; reason: 'fulfilled' | 'denied' | 'expired' }
  | { kind: 'message'; code: 'failed' | 'unconfirmed' }
  // Automatic messages wait after a key of the operator, because the prompt was not read as clear.
  | { kind: 'message'; code: 'held' }
  // The provider waits for a person, or the input box may still contain a draft or an earlier message.
  | { kind: 'message'; code: 'held'; reason: 'provider_prompt' | 'unsent_text' }
  | {
      kind: 'review';
      code:
        | 'created'
        | 'status_changed'
        | 'deleted'
        | 'comment_added'
        | 'comment_resolved'
        | 'comment_reopened'
        | 'comments_removed';
    }
  | { kind: 'relation'; code: 'relation_changed'; reason: 'set' | 'removed' }
  | { kind: 'ownership'; code: 'binding_changed' | 'frozen' | 'thawed' }
  | { kind: 'automation'; code: 'scheduled_run_failed' | 'watcher_matched' }
  | { kind: 'review_request'; code: 'requested' }
  | { kind: 'review_request'; code: 'decided'; reason: 'approved' | 'changes_requested' }
  | { kind: 'provider_limit'; code: 'near_limit' | 'exhausted' }
  // About the quota only: an agent that stopped at the limit can still be idle.
  | { kind: 'provider_limit'; code: 'cleared'; reason: 'window_reset' | 'usage_dropped' };

const CHANGED_FIELDS = [
  'status',
  'assignee',
  'parent',
  'track',
  'kind',
  'disabled',
  'owner',
  'state',
] as const;
const COUNTERS = [
  'subagents',
  'shells',
  'other',
  'edits',
  'comments',
  'epics',
  'agents',
  'reviews',
  'revision',
  'teams',
  'removed',
  'recipients',
  'phases',
  'waiting',
] as const;
const RELATED_IDS = [
  'agentId',
  'sessionId',
  'turnId',
  'runId',
  'commentId',
  'epicId',
  'peer',
  'sender',
  'recipient',
  'messageId',
  'reviewRequestId',
  'requestId',
  'requestRef',
  'remoteId',
] as const;
const DETAILS = [
  'backgroundOnly',
  'oldestSince',
  'fallback',
  'blocks',
  'relation',
  'failure',
  'provider',
  'window',
  'windowRef',
  'scope',
  'remainingPercent',
  'resetsAt',
  'promptKind',
  'subagent',
  'uncertain',
  'answerBy',
] as const;
export const MAX_PHASE_IDS = 5;
export const MAX_OTHER_TRACKS = 8;

/** Flags, codes and values that are not IDs. Never free text. */
export interface ProjectChangeDetails {
  readonly backgroundOnly?: true;
  readonly oldestSince?: string;
  readonly fallback?: true;
  readonly blocks?: true;
  readonly relation?: 'related' | 'blocks' | 'blocked_by';
  readonly failure?: string;
  readonly provider?: string;
  /** The kind of a usage window. */
  readonly window?: '5h' | 'weekly' | 'other';
  readonly windowRef?: string;
  /** The usage window counts the whole account or one model. */
  readonly scope?: 'account' | 'model';
  readonly remainingPercent?: number;
  readonly resetsAt?: string | null;
  /** What a native prompt asks for. */
  readonly promptKind?: 'question' | 'permission';
  /** The native prompt belongs to a sub-agent. */
  readonly subagent?: boolean;
  /** The permission prompt may still wait: the provider does not say so clearly. */
  readonly uncertain?: true;
  /** Who can answer the open native prompt. `terminal`: nobody through DevChain. */
  readonly answerBy?: 'user' | 'operator' | 'terminal';
}

export interface ProjectChangePair {
  readonly before: string | null;
  readonly after: string | null;
}

type ProjectChangeData = {
  /** The track after the change. Null is Main. `changes.track` holds the previous one. */
  trackId: string | null;
  /** ID of the entity that changed. */
  ref: string;
  /**
   * IDs or enum values, never labels. Omit it when the code alone states the change.
   * When it is present and every pair is equal, the entry needs a positive counter to count
   * as a change.
   */
  changes?: Readonly<Partial<Record<(typeof CHANGED_FIELDS)[number], ProjectChangePair>>>;
  counters?: Readonly<Partial<Record<(typeof COUNTERS)[number], number>>>;
  related?: Readonly<Partial<Record<(typeof RELATED_IDS)[number], string>>>;
  details?: ProjectChangeDetails;
  /** At most `MAX_PHASE_IDS` are kept. `counters.phases` holds the total. */
  phaseIds?: readonly string[];
  /**
   * Further tracks that the entry belongs to, besides `trackId`. Null is Main. A list above
   * `MAX_OTHER_TRACKS` becomes `all`, so that no reader of a left-out track misses the entry.
   */
  otherTrackIds?: readonly (string | null)[] | 'all';
  /** An entry is dropped while the journal still retains an entry with the same key. */
  key?: string;
};

/**
 * The journal writes this itself: no change of the project was recorded for `minutes`. It states only that: it names no entity
 * and judges nothing. The absent fields are declared so that any entry can be asked for them.
 */
export type QuietNotice = Readonly<{
  kind: 'quiet';
  code: 'no_changes';
  /** ISO time of the last recorded change, or of the start of the clock when none is known. */
  sinceAt: string;
  minutes: number;
}> &
  Readonly<Partial<Record<keyof ProjectChangeData, never>>>;

export type ProjectChangeInput = Readonly<ProjectChangeFact & ProjectChangeData>;
/** `at` is in epoch milliseconds. */
type Recorded = { readonly seq: number; readonly at: number };
/** An entry that a writer stated. */
export type ProjectFactEntry = ProjectChangeInput & Recorded;
export type ProjectChangeEntry = ProjectFactEntry | (QuietNotice & Recorded);

function pick<K extends string, V>(
  source: Readonly<Partial<Record<K, V>>> | undefined,
  names: readonly K[],
): Partial<Record<K, V>> | undefined {
  if (!source) return undefined;
  const picked: Partial<Record<K, V>> = {};
  for (const name of names) {
    if (source[name] !== undefined) picked[name] = source[name];
  }
  return Object.keys(picked).length > 0 ? picked : undefined;
}

function boundedTracks(
  tracks: NonNullable<ProjectChangeInput['otherTrackIds']>,
): ProjectChangeInput['otherTrackIds'] {
  return tracks === 'all' || tracks.length > MAX_OTHER_TRACKS ? 'all' : [...tracks];
}

/**
 * Copies the known fields only, so that a wider object cannot carry text into the journal.
 * Returns null when the input states no real change.
 */
export function toProjectChange(input: ProjectChangeInput): ProjectChangeInput | null;
export function toProjectChange(
  input: ProjectChangeInput | QuietNotice,
): ProjectChangeInput | QuietNotice | null;
export function toProjectChange(
  input: ProjectChangeInput | QuietNotice,
): ProjectChangeInput | QuietNotice | null {
  if (input.kind === 'quiet') {
    const { kind, code, sinceAt, minutes } = input;
    return { kind, code, sinceAt, minutes };
  }
  const changes: Partial<Record<(typeof CHANGED_FIELDS)[number], ProjectChangePair>> = {};
  for (const field of CHANGED_FIELDS) {
    const pair = input.changes?.[field];
    if (pair && pair.before !== pair.after) {
      changes[field] = { before: pair.before, after: pair.after };
    }
  }
  const changed = Object.keys(changes).length > 0;
  const counters = pick(input.counters, COUNTERS);
  if (input.changes && !changed && !Object.values(counters ?? {}).some((count) => count > 0)) {
    return null;
  }
  const related = pick(input.related, RELATED_IDS);
  const details = pick<(typeof DETAILS)[number], string | number | boolean | null>(
    input.details,
    DETAILS,
  );
  return {
    kind: input.kind,
    code: input.code,
    ...('reason' in input && { reason: input.reason }),
    trackId: input.trackId,
    ref: input.ref,
    ...(changed && { changes }),
    ...(counters && { counters }),
    ...(related && { related }),
    ...(details && { details }),
    ...(input.phaseIds?.length && { phaseIds: input.phaseIds.slice(0, MAX_PHASE_IDS) }),
    ...(input.otherTrackIds?.length && { otherTrackIds: boundedTracks(input.otherTrackIds) }),
    ...(input.key !== undefined && { key: input.key }),
  } as ProjectChangeInput;
}
