import type { ProjectChangeEntry, ProjectFactEntry } from './project-change-entry';
import { shortHash, type ChangeTrackFilter } from './project-change-tokens';

const MIN_BULK_MOVES = 5;
export const MAX_STEP_BYTES = 512;

type ChangeKind = ProjectChangeEntry['kind'];
type ChangedField = keyof NonNullable<ProjectChangeEntry['changes']>;
type StepDetail = Partial<Record<ChangedField, { from: string | null; to: string | null }>> &
  Partial<Record<keyof NonNullable<ProjectChangeEntry['related']>, string>> &
  NonNullable<ProjectChangeEntry['details']> &
  Pick<ProjectChangeEntry, 'phaseIds'> &
  Partial<
    Record<Exclude<keyof NonNullable<ProjectChangeEntry['counters']>, 'edits' | 'comments'>, number>
  >;

/** One recorded change. `seq` identifies the fact: it is the same in every read. */
export type ProjectChangeStep = StepDetail & {
  seq: number;
  code: string;
  reason?: string;
  /** Number of identical observations in a row. `seq` is the latest one. */
  count?: number;
};

export interface ProjectChangeEntityGroup {
  kind: Exclude<ChangeKind, 'activity' | 'quiet'>;
  ref: string;
  /** `main` or the track ID, after the last step. */
  track: string;
  title?: string;
  steps: ProjectChangeStep[];
  edits?: number;
  comments?: number;
  membersAdded?: number;
  membersRemoved?: number;
  /** Counters of a diff review. `comments` counts the comments of an epic. */
  commentsAdded?: number;
  commentsResolved?: number;
  commentsReopened?: number;
  commentsRemoved?: number;
  /** Changes of the relations of an epic that do not block. */
  relations?: number;
}

type FoldedCounter = Exclude<
  keyof ProjectChangeEntityGroup,
  'kind' | 'ref' | 'track' | 'title' | 'steps' | 'edits' | 'comments'
>;

export interface ProjectChangeBulkGroup {
  kind: 'epic_bulk';
  track: string;
  moves: Array<{ from: string | null; to: string | null; count: number }>;
  handle: string;
}

/** Only the latest state counts, so the edges of one agent in a page fold to it. */
export interface ProjectChangeActivityGroup {
  kind: 'activity';
  /** The agent ID. */
  ref: string;
  track: string;
  /** The latest edge. It shows whether an action edge of the page came before or after it. */
  seq: number;
  state: 'busy' | 'idle';
  since: string;
  sessionId?: string;
  /** The session gave no output for a long time. Nothing confirmed that its turn ended. */
  fallback?: true;
  background?: { subagents: number; shells: number; other: number; oldestSince: string };
  /** Number of edges in the page. */
  transitions: number;
}

/** A long silence of the project. The notices of a page fold to the latest one. */
export interface ProjectChangeQuietGroup {
  kind: 'quiet';
  seq: number;
  code: 'no_changes';
  sinceAt: string;
  minutes: number;
  /** Number of notices in the page, when there is more than one. */
  count?: number;
}

export type ProjectChangeGroup =
  | ProjectChangeQuietGroup
  | ProjectChangeEntityGroup
  | ProjectChangeActivityGroup
  | ProjectChangeBulkGroup;

export interface ArchiveBlock {
  first: number;
  last: number;
  block: string;
}

export const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

const trackName = (trackId: string | null): string => trackId ?? 'main';

export function matchesTrack(entry: ProjectChangeEntry, filter: ChangeTrackFilter): boolean {
  // The silence is of the whole project, so every track hears of it.
  if (entry.kind === 'quiet') return true;
  if (filter === 'all' || trackName(entry.trackId) === filter) return true;
  const move = entry.changes?.track;
  if (move && trackName(move.before) === filter) return true;
  const { otherTrackIds } = entry;
  if (otherTrackIds === 'all' || otherTrackIds?.some((id) => trackName(id) === filter)) return true;
  if (entry.kind === 'track' && 'reason' in entry && entry.reason === 'replaced') return true;
  // A freeze or a change of the owning instance stops the writes of every track.
  if (entry.kind === 'ownership') return true;
  // The rows of a removed track arrive in Main.
  return filter === 'main' && entry.kind === 'track' && entry.code === 'removed';
}

/**
 * A change that can need an action. It is always its own step and ends a bulk block. It also
 * gets its own group, except that a review request keeps all its steps in one group.
 */
export function isActionEdge({ kind, code, details }: ProjectChangeEntry): boolean {
  switch (kind) {
    case 'question':
    case 'report':
    case 'agent':
    case 'owner':
    case 'native_prompt':
    case 'vault_request':
    case 'message':
    case 'ownership':
    case 'automation':
    case 'quiet':
    case 'provider_limit':
      return true;
    case 'session':
      return code === 'ended';
    case 'track':
      return code === 'removed' || code === 'board_and_roster_invalidated';
    case 'team':
      return code === 'created' || code === 'deleted';
    case 'review':
      return code === 'created' || code === 'status_changed' || code === 'deleted';
    case 'relation':
      return details?.blocks === true;
    case 'review_request':
      return code === 'requested' || code === 'decided';
    case 'epic':
    case 'activity':
      return false;
  }
}

/** Only the archived label is housekeeping. A move into any other status can need attention. */
export function isArchivedLabel(label: string | undefined): boolean {
  return label !== undefined && label.toLowerCase().includes('archiv');
}

function isArchiveMove(
  entry: ProjectChangeEntry,
  archived: ReadonlySet<string>,
): entry is ProjectFactEntry {
  if (entry.kind !== 'epic') return false;
  const { status, ...otherChanges } = entry.changes ?? {};
  return (
    entry.code === 'updated' &&
    !!status?.after &&
    archived.has(status.after) &&
    Object.keys(otherChanges).length === 0 &&
    entry.counters === undefined
  );
}

function blockKey(track: string, moves: readonly ProjectFactEntry[]): string {
  const targets = new Set(moves.map(({ changes }) => changes!.status!.after!));
  return shortHash(track, ...[...targets].sort());
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/** The epic IDs of a bulk block with the seq of their first move, or null when none matches. */
export function archiveBlockEpics(
  range: readonly ProjectChangeEntry[],
  block: string,
  archived: ReadonlySet<string>,
): Map<string, number> | null {
  const byTrack = groupBy(
    range.filter((entry) => isArchiveMove(entry, archived)),
    (entry) => trackName(entry.trackId),
  );
  for (const [track, moves] of byTrack) {
    if (blockKey(track, moves) !== block) continue;
    const epics = new Map<string, number>();
    for (const { ref, seq } of moves) if (!epics.has(ref)) epics.set(ref, seq);
    return epics;
  }
  return null;
}

export function toStep(entry: ProjectFactEntry): ProjectChangeStep {
  const { edits: _edits, comments: _comments, ...counters } = entry.counters ?? {};
  const changes = Object.entries(entry.changes ?? {}).map(([field, { before, after }]) => [
    field,
    field === 'track'
      ? { from: trackName(before), to: trackName(after) }
      : { from: before, to: after },
  ]);
  const step: ProjectChangeStep = {
    seq: entry.seq,
    code: entry.code,
    ...('reason' in entry && { reason: entry.reason }),
    ...(Object.fromEntries(changes) as StepDetail),
    ...counters,
    ...entry.related,
    ...entry.details,
    ...(entry.phaseIds && { phaseIds: entry.phaseIds }),
  };
  // A provider picks the turn ID and can make it long. The other IDs still find the record.
  if (step.turnId && jsonBytes(step) > MAX_STEP_BYTES) delete step.turnId;
  return step;
}

/** True when two entries of one entity state the same thing, so the later one adds only a count. */
function isRepeat(previous: ProjectChangeEntry | undefined, entry: ProjectChangeEntry): boolean {
  if (!previous || previous.changes || entry.changes) return false;
  const fact = ({ seq: _seq, at: _at, key: _key, ...rest }: ProjectChangeEntry) =>
    JSON.stringify(rest);
  return fact(previous) === fact(entry);
}

/** The group counter that an entry adds to in place of a step, and the amount. */
function foldedCounter(entry: ProjectChangeEntry): [FoldedCounter, number] | null {
  switch (`${entry.kind}.${entry.code}`) {
    case 'team.member_added':
      return ['membersAdded', 1];
    case 'team.member_removed':
      return ['membersRemoved', 1];
    case 'review.comment_added':
      return ['commentsAdded', 1];
    case 'review.comment_resolved':
      return ['commentsResolved', 1];
    case 'review.comment_reopened':
      return ['commentsReopened', 1];
    case 'review.comments_removed':
      return ['commentsRemoved', entry.counters?.removed ?? 0];
    case 'relation.relation_changed':
      return ['relations', 1];
    default:
      return null;
  }
}

/**
 * Folds entries into groups, in the order of their first entry. Every entry is a step, a
 * counted repeat, a counter or a counted move of a bulk block.
 */
export function groupChanges(
  entries: readonly ProjectChangeEntry[],
  archived: ReadonlySet<string>,
  handleOf: (block: ArchiveBlock) => string,
): ProjectChangeGroup[] {
  let segment = 0;
  const segments = new Map<number, number>();
  for (const entry of entries) {
    if (isActionEdge(entry)) segment++;
    segments.set(entry.seq, segment);
  }
  const blocks = groupBy(
    entries.filter((entry) => isArchiveMove(entry, archived)),
    (entry) => `${segments.get(entry.seq)}.${trackName(entry.trackId)}`,
  );
  const blockOf = new Map<ProjectChangeEntry, ProjectFactEntry[]>();
  for (const moves of blocks.values()) {
    if (moves.length >= MIN_BULK_MOVES) for (const move of moves) blockOf.set(move, moves);
  }

  const groups: ProjectChangeGroup[] = [];
  const activities = new Map<string, ProjectChangeActivityGroup>();
  let quiet: ProjectChangeQuietGroup | undefined;
  const entities = new Map<
    string,
    { group: ProjectChangeEntityGroup; last?: ProjectChangeEntry }
  >();
  for (const entry of entries) {
    if (entry.kind === 'quiet') {
      const { kind, seq, code, sinceAt, minutes } = entry;
      const latest = { kind, seq, code, sinceAt, minutes };
      if (quiet) Object.assign(quiet, latest, { count: (quiet.count ?? 1) + 1 });
      else groups.push((quiet = latest));
      continue;
    }
    const track = trackName(entry.trackId);
    const moves = blockOf.get(entry);
    if (moves) {
      if (moves[0] === entry) groups.push(bulkGroup(track, moves, handleOf));
      continue;
    }
    if (entry.kind === 'activity') {
      const known = activities.get(entry.ref);
      const latest = activityGroup(
        entry,
        (known?.transitions ?? 0) + (entry.details?.backgroundOnly ? 0 : 1),
      );
      if (known) {
        // An idle after the fallback must not mark the edges that follow it.
        delete known.fallback;
        delete known.background;
        Object.assign(known, latest);
      } else {
        activities.set(entry.ref, latest);
        groups.push(latest);
      }
      continue;
    }
    if (isActionEdge(entry) && entry.kind !== 'review_request') {
      groups.push({ kind: entry.kind, ref: entry.ref, track, steps: [toStep(entry)] });
      continue;
    }
    // A relation that blocks is an action edge. The others only count on their epic.
    const kind = entry.kind === 'relation' ? 'epic' : entry.kind;
    const key = `${kind}.${entry.ref}`;
    let entity = entities.get(key);
    if (!entity) {
      entity = { group: { kind, ref: entry.ref, track, steps: [] } };
      entities.set(key, entity);
      groups.push(entity.group);
    }
    const { group, last } = entity;
    group.track = track;
    const folded = foldedCounter(entry);
    if (folded) {
      const [counter, amount] = folded;
      group[counter] = (group[counter] ?? 0) + amount;
      continue;
    }
    const isCounter = entry.code === 'edited' || entry.code === 'comment_added';
    const edits = entry.counters?.edits ?? (entry.code === 'edited' ? 1 : 0);
    const comments = entry.counters?.comments ?? (entry.code === 'comment_added' ? 1 : 0);
    if (edits > 0) group.edits = (group.edits ?? 0) + edits;
    if (comments > 0) group.comments = (group.comments ?? 0) + comments;
    if (isCounter && !entry.changes) continue;
    if (isRepeat(last, entry) && segments.get(last!.seq) === segments.get(entry.seq)) {
      const step = group.steps[group.steps.length - 1];
      step.seq = entry.seq;
      step.count = (step.count ?? 1) + 1;
    } else {
      group.steps.push(toStep(entry));
    }
    entity.last = entry;
  }
  return groups;
}

function activityGroup(
  entry: ProjectChangeEntry & { kind: 'activity' },
  transitions: number,
): ProjectChangeActivityGroup {
  const sessionId = entry.related?.sessionId;
  return {
    kind: 'activity',
    ref: entry.ref,
    track: trackName(entry.trackId),
    seq: entry.seq,
    state: entry.code,
    since: new Date(entry.at).toISOString(),
    ...(sessionId && { sessionId }),
    ...(entry.details?.fallback && { fallback: true }),
    ...(entry.details?.oldestSince && {
      background: {
        subagents: entry.counters?.subagents ?? 0,
        shells: entry.counters?.shells ?? 0,
        other: entry.counters?.other ?? 0,
        oldestSince: entry.details.oldestSince,
      },
    }),
    transitions,
  };
}

function bulkGroup(
  track: string,
  entries: readonly ProjectFactEntry[],
  handleOf: (block: ArchiveBlock) => string,
): ProjectChangeBulkGroup {
  const moves = groupBy(entries, ({ changes }) =>
    JSON.stringify([changes!.status!.before, changes!.status!.after]),
  );
  return {
    kind: 'epic_bulk',
    track,
    moves: [...moves.values()].map((same) => {
      const { before, after } = same[0].changes!.status!;
      return { from: before, to: after, count: same.length };
    }),
    handle: handleOf({
      first: entries[0].seq,
      last: entries[entries.length - 1].seq,
      block: blockKey(track, entries),
    }),
  };
}
