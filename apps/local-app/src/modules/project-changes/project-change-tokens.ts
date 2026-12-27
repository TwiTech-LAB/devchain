import { createHash } from 'node:crypto';
import { ValidationError } from '../../common/errors/error-types';

const PROJECT = '([\\w-]{16})';
const GENERATION = '([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})';
const SEQ = '(0|[1-9]\\d{0,14})';
const TRACK = '(all|main|[\\w-]{16})';
const CURSOR = new RegExp(`^c\\.${PROJECT}\\.${GENERATION}\\.${SEQ}\\.${TRACK}$`);
const HANDLE = new RegExp(
  `^r\\.${PROJECT}\\.${GENERATION}\\.${SEQ}\\.${SEQ}\\.${SEQ}\\.([\\w-]{16})$`,
);

/** The scope of a reader: `all`, `main` or a track ID. */
export type ChangeTrackFilter = string;

export interface ChangeCursor {
  generation: string;
  seq: number;
  track: ChangeTrackFilter;
}

/** Names the archive moves of one bulk group, so that their epic IDs can be read later. */
export interface ChangeRangeHandle {
  generation: string;
  first: number;
  last: number;
  /** The seq where the next page of IDs starts. */
  from: number;
  /** Tells which of the blocks between `first` and `last` it is. */
  block: string;
}

export function shortHash(...parts: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('base64url').slice(0, 16);
}

/** A cursor never repeats the track ID of its reader, which can belong to another project. */
function trackKey(track: ChangeTrackFilter): string {
  return track === 'all' || track === 'main' ? track : shortHash(track);
}

export function encodeCursor(projectId: string, { generation, seq, track }: ChangeCursor): string {
  return ['c', shortHash(projectId), generation, seq, trackKey(track)].join('.');
}

export function decodeCursor(
  projectId: string,
  track: ChangeTrackFilter,
  value: string,
): ChangeCursor {
  const match = CURSOR.exec(value);
  if (!match || match[1] !== shortHash(projectId)) {
    throw new ValidationError('Invalid after cursor.');
  }
  if (match[4] !== trackKey(track)) {
    throw new ValidationError('The after cursor belongs to a read with another track filter.');
  }
  return { generation: match[2], seq: Number(match[3]), track };
}

export function encodeHandle(projectId: string, handle: ChangeRangeHandle): string {
  const { generation, first, last, from, block } = handle;
  return ['r', shortHash(projectId), generation, first, last, from, block].join('.');
}

export function decodeHandle(projectId: string, value: string): ChangeRangeHandle {
  const match = HANDLE.exec(value);
  const [first, last, from] = match ? [match[3], match[4], match[5]].map(Number) : [];
  if (!match || match[1] !== shortHash(projectId) || first < 1 || from < first || last < from) {
    throw new ValidationError('Invalid range handle.');
  }
  return { generation: match[2], first, last, from, block: match[6] };
}
