import { createHash } from 'node:crypto';
import { ValidationError } from '../../common/errors/error-types';

/** The sort key of a list that is read newest first: a time, then an ID, both descending. */
type SortKey = readonly [time: string, id: string];

export interface PageQuery {
  limit?: number;
  offset?: number;
  cursor?: string;
}

function decodeCursor(cursor: string): SortKey {
  let key: unknown = null;
  try {
    key = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    // Reported below with every other malformed cursor.
  }
  if (!Array.isArray(key) || key.length !== 2 || !key.every((part) => typeof part === 'string'))
    throw new ValidationError('The cursor is not valid.');
  return [key[0] as string, key[1] as string];
}

/**
 * One page of `rows`, which are sorted by `key` descending. A cursor page holds the rows strictly
 * after the cursor key, so rows that enter or leave the set earlier in the order never repeat or
 * skip a later row. With a cursor, `offset` is ignored. `setKey` hashes the ordered IDs of all
 * `rows`: two pages with the same `setKey` were cut from the same set.
 */
export function pageRows<T>(rows: readonly T[], key: (row: T) => SortKey, query: PageQuery) {
  const limit = Math.min(200, Math.max(1, query.limit ?? 50));
  let offset = Math.max(0, query.offset ?? 0);
  if (query.cursor) {
    const [time, id] = decodeCursor(query.cursor);
    const index = rows.findIndex((row) => {
      const [t, i] = key(row);
      return t < time || (t === time && i < id);
    });
    offset = index < 0 ? rows.length : index;
  }
  const items = rows.slice(offset, offset + limit);
  const nextCursor =
    offset + limit < rows.length
      ? Buffer.from(JSON.stringify(key(items[items.length - 1]))).toString('base64url')
      : null;
  const setKey = createHash('sha256')
    .update(rows.map((row) => key(row)[1]).join('\n'))
    .digest('hex')
    .slice(0, 16);
  return { items, limit, offset, nextCursor, setKey };
}
