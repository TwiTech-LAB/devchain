import { createHash } from 'node:crypto';
import { zeroPosition, type CodexPosition } from '../session-reader/parsers/codex-jsonl.parser';
import { TOKEN_KINDS } from '../session-reader/usage/jsonl-usage';
import type { ModelUsage, UsageExtract } from '../session-reader/usage/usage-extract.types';
import type { UsageRun } from '../storage/sessions/session-usage.store';
import type { ChildRequest } from './native-child-jsonl';
import type { ChildLedger } from './native-child-usage.reader';
import { USAGE_LIMITATIONS as L } from './usage-limitations';
import { sumUsage, totalsDecreased } from './usage-totals';

/**
 * The start of a part: its first `n` entries in source order belong to the prefix. Only the last
 * one can still grow (a Claude message whose last block wins), so its measure stays with it.
 */
interface Boundary {
  n: number;
  /** Digest of the n-th entry's identity. */
  last: string | null;
  row: ModelUsage | null;
  /** Codex: the running sum through the n-th entry, and whether entries are counter intervals. */
  sum?: CodexPosition;
  counter?: true;
}

/**
 * Each capture derives the whole contribution of a part again from its fixed start and replaces
 * `lastGood`, so the stored rows do not depend on when the captures ran. See provider-standards.md.
 */
interface ChildPart {
  /**
   * The start, fixed for the run unless the source is rewritten. Null waits for the first good
   * read as its start: a located but unreadable prefix, a link whose child is not local, or a
   * child found under either of them.
   */
  at: Boundary | null;
  /** The run's whole contribution of the part at its last good read. */
  lastGood: ModelUsage[];
  /** Credit from before a start that a rewrite or an upgrade set; `lastGood` includes it. */
  carried?: ModelUsage[];
  /** Codex: `lastGood` comes from counter intervals, not records. */
  counter?: true;
  /** The last line of the gap evidence at the start: those gaps belong to the prefix. */
  gaps?: number;
  /** The link of the part was unlocated at the start. */
  unlocated?: true;
  /** Claude inline copies of one agent: a request copied with the prefix is in `copies`. */
  inline?: true;
  /** An inline group: the credit of each request by its digest. `lastGood` sums it. */
  credit?: Record<string, ModelUsage>;
  /**
   * A Claude file: the requests with an inline copy whose credit its derived rows include, by
   * digest, with the tokens credited through. A rewrite moves them into `copies`.
   */
  holds?: Record<string, Tokens>;
  /** Codex: credited usage that no model's evidence holds, so the part stays partial. */
  unallocated?: true;
}

type Tokens = [number, number, number, number];

export interface ChildCheckpoint {
  v: 2;
  children: Record<string, ChildPart>;
  /**
   * A Claude request with an inline copy can move between that copy and its file in any order,
   * so each one that is already accounted for keeps its digest and the tokens accounted through
   * here: copied with the prefix, or credited before a rewrite of its file and carried.
   */
  copies?: Record<string, Tokens>;
}

/** Written before identity boundaries: its parts have measures only. */
interface LegacyCheckpoint {
  v: 1;
  children: Record<string, { lastGood: ModelUsage[] }>;
}

type Measure = ModelUsage[] | null;

/** One child or inline group of a capture read; identities are digests. */
export interface ChildRead {
  /** Null: located but unreadable. */
  requests: ChildRequest[] | null;
  counter?: true;
  inline?: true;
  /** The line ordinals of the evidence that makes the child partial. */
  gaps?: number[];
}

export interface CaptureExtract extends UsageExtract {
  /** The per-model rows of each child or inline group, by its key. */
  children?: Map<string, Measure>;
  childReads?: Map<string, ChildRead>;
  /** Codes of the gaps that one child or link explains, by its key. */
  childGaps?: Map<string, string[]>;
  /** The key of the child whose rollout links a Codex child or link, by its key. */
  childParents?: Map<string, string>;
}

const hash = (id: string) => createHash('sha256').update(id).digest('hex');
const tag = (id: string) => hash(id).slice(0, 32);
// The inline copies of an agent's requests are a part of their own, next to the agent's file.
const INLINE = '.inline';
const inlineKey = (agent: string) => hash(agent) + INLINE;
const ANONYMOUS = inlineKey('');

function strip(rows: Array<ModelUsage & { costUsd?: number }>): ModelUsage[] {
  return rows.map(({ costUsd: _estimate, ...row }) => row);
}

export function childMeasures(
  ledger: ChildLedger,
): Required<Pick<CaptureExtract, 'children' | 'childReads' | 'childGaps' | 'childParents'>> {
  const children = new Map<string, Measure>();
  const childReads = new Map<string, ChildRead>();
  const childParents = new Map<string, string>();
  for (const child of ledger.children) {
    const key = child.inline ? inlineKey(child.key) : hash(child.key);
    children.set(key, child.ok ? strip(child.models) : null);
    childReads.set(key, {
      requests:
        child.ok && child.requests
          ? child.requests.map(({ id, ...entry }) => ({ ...entry, id: tag(id) }))
          : null,
      ...(child.counter && { counter: true }),
      ...(child.inline && { inline: true }),
      ...(child.evidence?.length && { gaps: child.evidence }),
    });
    if (child.parent) childParents.set(key, hash(child.parent));
  }
  const childGaps = new Map<string, string[]>();
  for (const gap of ledger.gaps) {
    const key = hash(gap.key);
    childGaps.set(key, [...(childGaps.get(key) ?? []), gap.code]);
    if (gap.parent) childParents.set(key, hash(gap.parent));
  }
  return { children, childReads, childGaps, childParents };
}

const tokens = (row: ModelUsage): Tokens => TOKEN_KINDS.map((kind) => row[kind] ?? 0) as Tokens;

const START: Boundary = { n: 0, last: null, row: null };

function boundary(read: ChildRead): Boundary {
  const last = read.requests?.at(-1);
  return {
    n: read.requests?.length ?? 0,
    last: last?.id ?? null,
    row: last?.row ?? null,
    ...(last?.sum && { sum: last.sum }),
    ...(read.counter && { counter: true }),
  };
}

/** Records the inline copies of a read as credited without crediting them. */
function copied(read: ChildRead, copies: Record<string, Tokens>) {
  for (const entry of read.requests ?? [])
    if (entry.copy || read.inline) copies[entry.id] ??= tokens(entry.row);
}

function prefixPart(read: ChildRead | undefined, codes: string[] = []): ChildPart {
  return {
    at: read?.requests ? boundary(read) : null,
    lastGood: [],
    ...(read?.gaps?.length && { gaps: read.gaps.reduce((a, b) => Math.max(a, b)) }),
    ...(codes.includes(L.childUnlocated) && { unlocated: true }),
  };
}

export function childPrefix(extract: CaptureExtract): ChildCheckpoint {
  const children: ChildCheckpoint['children'] = {};
  const copies: Record<string, Tokens> = {};
  for (const [key, read] of extract.childReads ?? []) {
    copied(read, copies);
    if (!read.inline) children[key] = prefixPart(read, extract.childGaps?.get(key));
  }
  // A link present at the boundary belongs to the prefix even while its child is not local.
  for (const [key, codes] of extract.childGaps ?? [])
    children[key] ??= prefixPart(undefined, codes);
  return { v: 2, children, ...(Object.keys(copies).length && { copies }) };
}

/** Bounds the walk up the links; the reader stops at its own depth limit first. */
const MAX_PARENTS = 8;

const FIELDS = [...TOKEN_KINDS, 'recordedCostUsd', 'nativeAmount'] as const;

/** The growth of one entry beyond its credited measure, or null when the measure shrank. */
function grown(row: ModelUsage, before: ModelUsage | Tokens): ModelUsage[] | null {
  const tokensOnly = Array.isArray(before);
  const change: ModelUsage = { ...row, requestCount: null, firstSeenAt: null };
  if (tokensOnly) change.recordedCostUsd = change.nativeAmount = null;
  let positive = false;
  for (const [i, field] of (tokensOnly ? TOKEN_KINDS : FIELDS).entries()) {
    const value = row[field];
    if (value === null) continue;
    const delta = value - (tokensOnly ? before[i] : (before[field] ?? 0));
    if (delta < 0) return null;
    change[field] = delta;
    positive ||= delta > 0;
  }
  if (!tokensOnly && row.lastSeenAt === before.lastSeenAt) change.lastSeenAt = null;
  return positive ? [change] : [];
}

/** Entries of `entries` whose running sum the position already covers. */
function covered(entries: ChildRequest[], sum: CodexPosition) {
  let n = 0;
  while (n < entries.length && TOKEN_KINDS.every((kind) => entries[n].sum![kind] <= sum[kind])) n++;
  return n;
}

/**
 * The part of a Codex entry beyond the credited running sum, after a change of basis. An entry
 * that the sum covers in part may have started its request in the credited basis, so that
 * remainder carries no request count.
 */
function beyond(entry: ChildRequest, before: CodexPosition, sum: CodexPosition) {
  const row: ModelUsage = { ...entry.row };
  let split = false;
  for (const kind of TOKEN_KINDS) {
    const from = Math.max(before[kind], sum[kind]);
    split ||= from > before[kind];
    if (row[kind] !== null) row[kind] = Math.max(0, entry.sum![kind] - from);
  }
  if (!split) return { row };
  return TOKEN_KINDS.some((kind) => (row[kind] ?? 0) > 0)
    ? { row: { ...row, requestCount: null, firstSeenAt: null }, split }
    : {};
}

/**
 * The run's contribution of a part since its start: each entry after it with its own model,
 * evidence and request count, plus the growth of the entry that the start ends with. A request
 * already accounted for counts only beyond that measure, wherever it is now. A request with an
 * inline copy is the file's (`owned`) only when these rows account for it; one in the start that
 * is not in `copies` stays with its inline group. Null: the start no longer matches.
 */
function derive(at: Boundary, read: ChildRead, copies: Record<string, Tokens>) {
  const entries = read.requests!;
  // A Codex child switches between its counter and its records as they reconcile; the running
  // sum through the start locates it in the other basis.
  const same = !at.sum || !at.counter === !read.counter;
  const start = same ? at.n : covered(entries, at.sum!);
  if (same && at.n && (entries.length < at.n || entries[at.n - 1].id !== at.last)) return null;
  let rewritten = false;
  let unallocated = false;
  const rows: ModelUsage[] = [];
  const owned: Record<string, Tokens> = {};
  for (const [i, entry] of entries.entries()) {
    const copy = copies[entry.id];
    if (entry.copy && (copy || i >= start)) owned[entry.id] = tokens(entry.row);
    if (copy) {
      const more = grown(entry.row, copy);
      rewritten ||= !more;
      rows.push(...(more ?? []));
    } else if (entry.copy && i < start) continue;
    else if (i >= start && same) rows.push(entry.row);
    else if (i >= start) {
      const { row, split } = beyond(entry, entries[i - 1]?.sum ?? zeroPosition, at.sum!);
      if (row) rows.push(row);
      unallocated ||= !!split && !!row && !row.model;
    } else if (same && i === at.n - 1 && at.row) {
      const more = grown(entry.row, at.row);
      if (!more) return null;
      rows.push(...more);
    }
  }
  return { rows, rewritten, unallocated, owned };
}

/** A part's credit that a new start carries. */
const carry = (lastGood: ModelUsage[]) => ({
  lastGood,
  ...(lastGood.length && { carried: lastGood }),
});

function upgrade(stored: LegacyCheckpoint, extract: CaptureExtract): ChildCheckpoint {
  const prefix = childPrefix(extract);
  for (const [key, part] of Object.entries(stored.children)) {
    prefix.children[key] = {
      ...(prefix.children[key] ?? { at: null }),
      ...(key.endsWith(INLINE) && { inline: true }),
      ...carry(part.lastGood ?? []),
    };
  }
  return prefix;
}

export function deriveChildren(
  run: UsageRun,
  extract: CaptureExtract,
  limitations: Set<string>,
): ChildCheckpoint {
  const stored = run.checkpoint as ChildCheckpoint | LegacyCheckpoint | null;
  if (!stored && run.kind !== 'launch') {
    limitations.add(L.childrenBaselineUnknown);
    return childPrefix(extract);
  }
  // Parts written before identity boundaries keep their credit; their boundaries are unknown.
  if (stored?.v === 1 && Object.keys(stored.children).length) {
    limitations.add(L.childrenBaselineUnknown);
    return upgrade(stored, extract);
  }
  // Adoption is row-only at startup. The first capture is the earliest child boundary.
  if (
    (run.kind === 'adopted' && run.lastGood === null) ||
    (run.baseline === null &&
      (limitations.has(L.baselineUnknown) || limitations.has(L.prefixNotCaptured)))
  )
    return childPrefix(extract);
  const previous = stored?.v === 2 ? stored : null;
  // If discovery itself failed at open, only the first capture can establish
  // boundaries for missing keys. Keep any known prefixes and parent growth.
  const unknown = run.lastGood === null && limitations.has(L.childrenBaselineUnknown);
  const children = { ...previous?.children };
  const copies = { ...previous?.copies };
  const reads = extract.childReads ?? new Map<string, ChildRead>();
  // A child that the open could not read hid its own links, so a child first found under it may
  // be prefix work too. A boundary set after open cannot separate the work done in between.
  const waiting = (key: string, depth = 0): boolean => {
    const before = previous?.children[key];
    if (before) return before.at === null;
    const parent = extract.childParents?.get(key);
    return unknown || (!!parent && depth < MAX_PARENTS && waiting(parent, depth + 1));
  };
  const late = (key: string, read: ChildRead | undefined) => {
    if (read) copied(read, copies);
    children[key] = { ...prefixPart(read), ...carry(children[key]?.lastGood ?? []) };
    limitations.add(L.childrenBaselineUnknown);
  };
  // Only usage credited to this run makes a missing child a gap, never a copied prefix alone.
  // An inline group that is gone moved into a file. An unlocated link already names the gap.
  const missing = Object.entries(children).some(
    ([key, part]) =>
      !part.inline &&
      part.lastGood.length &&
      !reads.has(key) &&
      !extract.childGaps?.get(key)?.includes(L.childUnlocated),
  );
  if (missing) limitations.add(L.childUnreadable);
  // A file that this run knows and cannot read now keeps its last good, and with it the inline
  // copies that it credited (`holds`).
  const lost = (key: string) => {
    const part = previous?.children[key];
    return !!part && !part.inline && !reads.get(key)?.requests;
  };
  const lostFiles = Object.keys(previous?.children ?? {}).filter(lost);
  // The requests that an inline group credits stay its own when a rewrite puts them in a start.
  const inlineCredit = new Set(
    Object.values(children).flatMap((part) => (part.inline ? Object.keys(part.credit ?? {}) : [])),
  );
  for (const [key, read] of reads) {
    if (read.inline) continue;
    const part = children[key];
    if (!part && waiting(key)) {
      late(key, read);
      continue;
    }
    if (!read.requests) continue;
    if (part?.at === null) {
      late(key, read);
      continue;
    }
    const at = part?.at ?? START;
    const credit = derive(at, read, copies);
    const lastGood = credit && sumUsage([...(part?.carried ?? []), ...credit.rows]);
    if (part && (!lastGood || totalsDecreased(lastGood, part.lastGood))) {
      // A Codex counter can lag the records read before it, or the reverse: the last good stays
      // until the other basis catches up.
      if (lastGood && !part.counter !== !read.counter) continue;
      // A rewrite starts the part again at this read and carries what it credited. The
      // inline-copied requests in the carried credit are accounted for through their measure.
      limitations.add(L.sourceRewritten);
      Object.assign(copies, part.holds);
      for (const entry of read.requests)
        if (entry.copy && !inlineCredit.has(entry.id)) copies[entry.id] ??= tokens(entry.row);
      const { holds: _carried, ...rest } = part;
      children[key] = { ...rest, at: boundary(read), carried: part.lastGood };
      continue;
    }
    if (credit!.rewritten) limitations.add(L.sourceRewritten);
    const { counter: _basis, unallocated, holds: _held, ...kept } = part ?? { at };
    const holds = credit!.owned;
    children[key] = {
      ...kept,
      at,
      lastGood: lastGood!,
      ...(read.counter && { counter: true }),
      ...(Object.keys(holds).length && { holds }),
      // Carried credit keeps its gap; derived rows say it again on each read.
      ...((credit!.unallocated || (part?.carried && unallocated)) && { unallocated: true }),
    };
  }
  // An inline group has no order against the files, and its requests move into them, so it has
  // no start of its own: each request is credited once by its identity. A readable file that
  // holds it has its credit, else its inline copy, else it keeps its last good measure.
  const groups = new Set(
    [...reads.keys(), ...Object.keys(children)].filter((k) => k.endsWith(INLINE)),
  );
  // A file part, lost or rewritten too, keeps the credit of the inline-copied requests it holds.
  const keptByFile = new Set(
    Object.values(children).flatMap((part) => (part.inline ? [] : Object.keys(part.holds ?? {}))),
  );
  // A usable file hides the inline copies that it shows, also those in a start that it does
  // not credit; the inline group then measures them there.
  const inFiles = new Map<string, ModelUsage>();
  if (groups.size)
    for (const read of reads.values())
      if (!read.inline) for (const entry of read.requests ?? []) inFiles.set(entry.id, entry.row);
  for (const key of groups) {
    const read = reads.get(key);
    const part = children[key];
    const before = part?.credit ?? {};
    // A lost file may hold a request that it credited before the request had an inline copy, so
    // a copy that this run never credited waits for it: its agent's file, or any file.
    const waits = key === ANONYMOUS ? lostFiles.length > 0 : lost(key.slice(0, -INLINE.length));
    const credit: Record<string, ModelUsage> = {};
    const present = new Set<string>();
    for (const entry of read?.requests ?? []) {
      present.add(entry.id);
      if (keptByFile.has(entry.id)) continue;
      if (waits && !before[entry.id]) {
        if (!copies[entry.id]) limitations.add(L.childUnreadable);
        continue;
      }
      const copy = copies[entry.id];
      const more = copy ? grown(entry.row, copy) : [entry.row];
      if (!more) limitations.add(L.sourceRewritten);
      if (more?.length) credit[entry.id] = more[0];
    }
    for (const [id, row] of Object.entries(before)) {
      // A file accounts for a request only through its credit, never by holding it in a start.
      if (present.has(id) || keptByFile.has(id)) continue;
      const shown = inFiles.get(id);
      const copy = copies[id];
      const more = shown && (copy ? grown(shown, copy) : [shown]);
      if (more) {
        if (more.length) credit[id] = more[0];
        continue;
      }
      credit[id] = row;
      limitations.add(shown ? L.sourceRewritten : L.childUnreadable);
    }
    children[key] = {
      at: null,
      inline: true,
      lastGood: sumUsage([...(part?.carried ?? []), ...Object.values(credit)]),
      ...(part?.carried && { carried: part.carried }),
      ...(Object.keys(credit).length && { credit }),
    };
  }
  if (Object.values(children).some((part) => part.unallocated)) limitations.add(L.childrenPartial);
  for (const [key, codes] of extract.childGaps ?? []) {
    const before = previous?.children[key];
    if (!before && waiting(key)) {
      if (!children[key]) late(key, undefined);
      continue;
    }
    // A gap is this run's only when its evidence is newer than the start. A known child that
    // becomes unlocated is a missing child: a gap only if this run credited it.
    const part = children[key];
    const evidence = reads.get(key)?.gaps ?? [];
    const owned = part?.gaps ?? -1;
    const fresh = (code: string) => {
      if (code === L.childUnlocated) return !part?.unlocated;
      if (evidence.length) return evidence.some((line) => line > owned);
      return !before;
    };
    for (const code of codes) {
      if (fresh(code) && (code !== L.childUnlocated || !before || part?.lastGood.length))
        limitations.add(code);
    }
  }
  return { v: 2, children, ...(Object.keys(copies).length && { copies }) };
}
