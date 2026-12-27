import { readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isSyncthingMarker } from '../../common/constants/syncthing-markers';

export async function filesIn(folder: string) {
  try {
    if ((await realpath(folder)) !== folder)
      throw new Error('Unexpected transcript directory alias');
    return (await readdir(folder))
      .filter((n) => !isSyncthingMarker(n) && !n.includes('.sync-conflict-'))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function remember<T>(map: Map<string, T>, key: string, value: T) {
  map.delete(key);
  map.set(key, value);
  if (map.size > 512) map.delete(map.keys().next().value!);
}

export interface CachedRollout {
  path: string;
  /** Shared by all hits from the same search, including folders with no matches. */
  searched: ReadonlyMap<string, bigint | undefined>;
}

/** A full search for one id list that left an id unlocated or ambiguous. */
export interface CachedMiss {
  found: ReadonlyMap<string, string | null>;
  /** The folders the search read, in order, with their stamps. */
  searched: ReadonlyMap<string, bigint | undefined>;
  /** An id stayed unlocated, so the search read every date folder. */
  exhausted: boolean;
}

/**
 * A folder change gets a coarse clock tick as its ctime, so a change made in the same tick as an
 * earlier one can keep the stamp. A miss is kept only when every stamp is older than this.
 */
const SETTLED_MS = 1000;

const DAY = 86400000;
function* dateFolders(parent: string, modified: number) {
  const first = dirname(parent);
  yield first;
  const month = dirname(first),
    year = dirname(month),
    root = dirname(year);
  if (
    !/^\d{4}$/.test(basename(year)) ||
    ![month, first].every((dir) => /^\d{2}$/.test(basename(dir)))
  )
    return;
  const start = Date.parse(
    [basename(year), basename(month), basename(first)].join('-') + 'T00:00:00Z',
  );
  if (!Number.isFinite(start)) return;
  for (let time = start - DAY; time <= Math.max(start, modified) + DAY; time += DAY) {
    if (time !== start) yield join(root, ...new Date(time).toISOString().slice(0, 10).split('-'));
  }
}

export async function locateCodex(
  parent: string,
  modified: number,
  ids: string[],
  paths: Map<string, CachedRollout>,
  misses: Map<string, CachedMiss>,
  signal: AbortSignal,
) {
  const missKey = parent + '\0' + ids.join('\0');
  const miss = misses.get(missKey);
  if (miss && (await sameSearch(parent, modified, miss, signal))) {
    remember(misses, missKey, miss);
    return new Map(miss.found);
  }
  const found = new Map<string, string | null>();
  const pending = new Set(ids);
  const key = (id: string) => parent + '\0' + id;
  const searched = paths.get(key(ids[0]))?.searched;
  if (searched && ids.every((id) => paths.get(key(id))?.searched === searched)) {
    // Even an empty folder can acquire a competing match before the last hit.
    for (const folder of dateFolders(parent, modified)) {
      signal.throwIfAborted();
      if (!searched.has(folder) || (await directoryStamp(folder)) !== searched.get(folder)) break;
      for (const id of pending) {
        const hit = paths.get(key(id));
        if (hit?.searched !== searched) break;
        if (dirname(hit.path) !== folder) continue;
        found.set(id, hit.path);
        pending.delete(id);
        remember(paths, key(id), hit);
      }
      if (!pending.size) return found;
    }
    found.clear();
    for (const id of ids) pending.add(id);
  }

  const started = Date.now();
  const stamps = new Map<string, bigint | undefined>();
  for (const folder of dateFolders(parent, modified)) {
    if (!pending.size) break;
    signal.throwIfAborted();
    stamps.set(folder, await directoryStamp(folder));
    for (const name of await filesIn(folder)) {
      if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
      for (const id of ids) {
        if (name.endsWith('-' + id + '.jsonl'))
          found.set(id, found.has(id) ? null : join(folder, name));
      }
    }
    for (const id of pending) if (found.has(id)) pending.delete(id);
  }
  const ambiguous = [...found.values()].includes(null);
  for (const id of ids) {
    const path = found.get(id);
    if (!ambiguous && path) remember(paths, key(id), { path, searched: stamps });
    else paths.delete(key(id));
  }
  if ((ambiguous || pending.size) && settled(stamps, started))
    remember(misses, missKey, {
      found: new Map(found),
      searched: stamps,
      exhausted: !!pending.size,
    });
  else misses.delete(missKey);
  return found;
}

function settled(stamps: ReadonlyMap<string, bigint | undefined>, started: number) {
  const limit = BigInt(started - SETTLED_MS) * 1_000_000n;
  return [...stamps.values()].every((stamp) => stamp === undefined || stamp < limit);
}

/** A full search now would read the same folders in the same state and return the same result. */
async function sameSearch(parent: string, modified: number, miss: CachedMiss, signal: AbortSignal) {
  const searched = [...miss.searched];
  let index = 0;
  for (const folder of dateFolders(parent, modified)) {
    if (index === searched.length) return !miss.exhausted;
    signal.throwIfAborted();
    const [name, stamp] = searched[index++];
    if (folder !== name || (await directoryStamp(folder)) !== stamp) return false;
  }
  return index === searched.length;
}

async function directoryStamp(folder: string) {
  try {
    return (await stat(folder, { bigint: true })).ctimeNs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
