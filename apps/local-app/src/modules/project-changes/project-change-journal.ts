import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { createLogger } from '../../common/logging/logger';
import {
  toProjectChange,
  type ProjectChangeEntry,
  type ProjectChangeInput,
  type QuietNotice,
} from './project-change-entry';

const logger = createLogger('ProjectChangeJournal');

export const MAX_PROJECT_ENTRIES = 2_000;
export const MAX_PROJECT_BYTES = 1024 * 1024;
export const MAX_JOURNAL_BYTES = 16 * 1024 * 1024;
export const MAX_SCAN = 512;
export const EMPTY_JOURNAL_IDLE_MS = 30 * 60_000;
/** Silence before a quiet notice, and between two notices. */
export const QUIET_AFTER_MS = 60 * 60_000;
/** A project gets quiet notices only while a reader read it this recently. */
export const QUIET_READER_WINDOW_MS = 2 * 60 * 60_000;
export const QUIET_TICK_MS = 60_000;
const MIN_SLOTS = 16;
const ENTRY_OVERHEAD_BYTES = 256;

export type GenerationChangeReason = 'owner_changed' | 'continuity_lost';
export type GenerationReason = 'restart' | GenerationChangeReason;

export interface ProjectChangeScan {
  /**
   * `ok`: `entries` follow the requested seq. `other_generation`, `evicted` (the seq is under
   * the floor) and `future` (the seq is above the head) return no entries.
   */
  position: 'ok' | 'other_generation' | 'evicted' | 'future';
  generation: string;
  /** Why the current generation started. */
  reason: GenerationReason;
  head: number;
  /** The highest evicted seq. Entries above it are retained. */
  floor: number;
  entries: ProjectChangeEntry[];
}

/** Heap estimate of one retained entry: its JSON size plus a fixed object cost. */
export function estimateEntryBytes(entry: ProjectChangeInput | QuietNotice): number {
  return ENTRY_OVERHEAD_BYTES + Buffer.byteLength(JSON.stringify(entry));
}

/** It moves to the next generation of the project, and ends when the owner changes. */
interface QuietClock {
  /** The silence starts here while no change is recorded. */
  readonly since: number;
  /** `since` is the time of a change of the owner, not the default start. */
  readonly ownerChanged?: true;
  lastChangeAt?: number;
  lastQuietAt?: number;
}

class ProjectJournal {
  readonly generation = randomUUID();
  /** Holds every seq from `floor + 1` to `head`. */
  readonly entries = new Map<number, { entry: ProjectChangeEntry; bytes: number }>();
  /** The keys of the retained entries, so the entry bounds also bound this set. */
  readonly keys = new Set<string>();
  head = 0;
  floor = 0;
  bytes = 0;
  /** Kept up to date only while the journal is empty: only then can it expire. */
  usedAt = 0;

  constructor(
    readonly projectId: string,
    readonly reason: GenerationReason,
    readonly clock: QuietClock,
  ) {}
}

/**
 * The recent changes of each project, in append order.
 *
 * Writers call `append` right after they change state. Every method must stay synchronous:
 * one event loop turn per call is what keeps seq order equal to call order without a lock.
 */
@Injectable()
export class ProjectChangeJournal {
  /** The journals with entries. Each project is in `holders`, in `empties` or in neither. */
  private readonly holders = new Map<string, ProjectJournal>();
  /** The journals without entries, least recently used first. */
  private readonly empties = new Map<string, ProjectJournal>();
  /**
   * The budget is split into this many equal shares. There are never more holders than slots
   * and no holder is over its share, so the total stays inside the budget.
   */
  private slots = MIN_SLOTS;
  /** Reason for a journal with no known predecessor. A removed journal makes it uncertain. */
  private firstReason: GenerationReason = 'restart';
  /** The parked readers of each project. The caller bounds their number. */
  private readonly listeners = new Map<string, Set<() => void>>();
  /**
   * Only the specs read this: the trim passes, the journals that passes and expiry visit, and
   * the passes over the listeners of a project.
   */
  readonly visits = { trimPasses: 0, journals: 0, notifyPasses: 0 };

  /** Only the specs read this: the tracked bytes of all projects. */
  get bytes(): number {
    let total = 0;
    for (const holder of this.holders.values()) total += holder.bytes;
    return total;
  }

  private readonly muted = new Set<string>();

  /**
   * Where the silence of a project without a clock starts: the process start, or later once an
   * expired journal took a clock with it that knew of something newer.
   */
  private defaultSince = Date.now();
  /** The time of the last read of each project that was read inside the reader window. */
  private readonly readers = new Map<string, number>();
  private ownsProject: (projectId: string) => boolean = () => true;

  /**
   * Drops what `write` records for this project: the caller states the whole write with one
   * entry of its own. `write` must be synchronous, so that no other writer runs inside it.
   */
  muteDuring<T>(projectId: string, write: () => T): T {
    this.muted.add(projectId);
    try {
      return write();
    } finally {
      this.muted.delete(projectId);
    }
  }

  isMuted(projectId: string): boolean {
    return this.muted.has(projectId);
  }

  /** Lets the ownership state of this instance be asked without a dependency on it. */
  bindOwnership(ownsProject: (projectId: string) => boolean): void {
    this.ownsProject = ownsProject;
  }

  /** A reader asked for the changes of this project. */
  markRead(projectId: string): void {
    this.journal(projectId);
    this.readers.set(projectId, Date.now());
  }

  /** The time of the last recorded change, or null when none is known. */
  lastChangeAt(projectId: string): number | null {
    return this.find(projectId)?.clock.lastChangeAt ?? null;
  }

  /**
   * Appends one quiet notice to each read project of this instance that had no change, and no
   * notice, for `QUIET_AFTER_MS`. It visits only the projects with a recent reader.
   */
  appendQuietNotices(): void {
    const now = Date.now();
    for (const [projectId, readAt] of this.readers) {
      if (now - readAt > QUIET_READER_WINDOW_MS) {
        this.readers.delete(projectId);
        continue;
      }
      const clock = this.find(projectId)?.clock;
      if (!clock || !this.ownsProject(projectId)) continue;
      const since = clock.lastChangeAt ?? clock.since;
      if (now - Math.max(since, clock.lastQuietAt ?? 0) < QUIET_AFTER_MS) continue;
      const appended = this.append(projectId, {
        kind: 'quiet',
        code: 'no_changes',
        sinceAt: new Date(since).toISOString(),
        minutes: Math.floor((now - since) / 60_000),
      });
      if (appended !== null) clock.lastQuietAt = now;
    }
  }

  /**
   * Calls `listener` in the same event loop turn as each new entry, new generation or removal
   * of the project. The listener must be fast and synchronous: it runs inside the writer.
   */
  subscribe(projectId: string, listener: () => void): void {
    const listeners = this.listeners.get(projectId) ?? new Set();
    this.listeners.set(projectId, listeners.add(listener));
  }

  unsubscribe(projectId: string, listener: () => void): void {
    const listeners = this.listeners.get(projectId);
    listeners?.delete(listener);
    if (listeners?.size === 0) this.listeners.delete(projectId);
  }

  /** Only the specs read this. */
  listenerCount(projectId: string): number {
    return this.listeners.get(projectId)?.size ?? 0;
  }

  /** Returns the assigned seq, or null when the entry got none. Never throws. */
  append(projectId: string, input: ProjectChangeInput | QuietNotice): number | null {
    if (this.muted.has(projectId)) return null;
    try {
      const change = toProjectChange(input);
      if (!change) return null;
      const journal = this.journal(projectId);
      if (change.key !== undefined && journal.keys.has(change.key)) return null;
      const entry: ProjectChangeEntry = { ...change, seq: journal.head + 1, at: Date.now() };
      const bytes = estimateEntryBytes(entry);
      if (!this.makeRoom(journal, bytes)) {
        this.loseContinuity(projectId, 'PROJECT_CHANGE_REFUSED');
        return null;
      }
      if (journal.entries.size === 0) {
        this.empties.delete(projectId);
        this.holders.set(projectId, journal);
      }
      journal.entries.set(entry.seq, { entry, bytes });
      if (entry.key !== undefined) journal.keys.add(entry.key);
      journal.head = entry.seq;
      if (entry.kind !== 'quiet') journal.clock.lastChangeAt = entry.at;
      journal.bytes += bytes;
      this.notify(projectId);
      return entry.seq;
    } catch {
      this.loseContinuity(projectId, 'PROJECT_CHANGE_FAILED');
      return null;
    }
  }

  /** Unlike `readAfter`, this starts no journal for a project that has none. */
  hasGeneration(projectId: string, generation: string): boolean {
    return this.find(projectId)?.generation === generation;
  }

  /** Pass a null generation to read the head without a position. */
  readAfter(
    projectId: string,
    generation: string | null,
    seq: number,
    maxScan = MAX_SCAN,
  ): ProjectChangeScan {
    const journal = this.journal(projectId);
    const { head, floor, reason } = journal;
    const position =
      generation !== journal.generation
        ? 'other_generation'
        : seq < floor
          ? 'evicted'
          : seq > head
            ? 'future'
            : 'ok';
    const entries: ProjectChangeEntry[] = [];
    if (position === 'ok') {
      const last = Math.min(head, seq + Math.min(maxScan, MAX_SCAN));
      for (let next = seq + 1; next <= last; next++) {
        entries.push(journal.entries.get(next)!.entry);
      }
    }
    return { position, generation: journal.generation, reason, head, floor, entries };
  }

  /** Drops the history and makes every earlier position of the project invalid. */
  replaceGeneration(projectId: string, reason: GenerationChangeReason): void {
    let clock = this.find(projectId)?.clock;
    // The changes of the project were recorded elsewhere in between, so this clock says nothing.
    // A reader on this instance has to read again before it gets a notice.
    if (reason === 'owner_changed') {
      clock = { since: Date.now(), ownerChanged: true };
      this.readers.delete(projectId);
    }
    this.remove(projectId);
    this.add(projectId, reason, clock);
    this.notify(projectId);
  }

  /** Drops everything about a project that no longer exists here. */
  forget(projectId: string): void {
    this.readers.delete(projectId);
    if (this.remove(projectId)) this.firstReason = 'continuity_lost';
    this.notify(projectId);
  }

  private notify(projectId: string): void {
    const listeners = this.listeners.get(projectId);
    if (!listeners) return;
    this.visits.notifyPasses++;
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        this.unsubscribe(projectId, listener);
        logger.error({ projectId, error }, 'Removed a failing listener of project changes');
      }
    }
  }

  private find(projectId: string): ProjectJournal | undefined {
    return this.holders.get(projectId) ?? this.empties.get(projectId);
  }

  private journal(projectId: string): ProjectJournal {
    const holder = this.holders.get(projectId);
    if (holder) return holder;
    const empty = this.empties.get(projectId);
    if (!empty) return this.add(projectId);
    this.useEmpty(empty);
    return empty;
  }

  /** Journals expire only here, because their number grows only here. */
  private add(projectId: string, reason?: GenerationReason, clock?: QuietClock): ProjectJournal {
    const idleSince = Date.now() - EMPTY_JOURNAL_IDLE_MS;
    for (const [id, empty] of this.empties) {
      this.visits.journals++;
      if (empty.usedAt > idleSince) break;
      if (this.listeners.has(id)) {
        this.useEmpty(empty);
        continue;
      }
      const { lastChangeAt, ownerChanged } = empty.clock;
      // Without this, its next journal would claim a silence from before what is dropped here.
      if (lastChangeAt !== undefined || ownerChanged) this.defaultSince = Date.now();
      this.forget(id);
    }
    // Read after the expiry, which can change the first reason and the default start.
    const journal = new ProjectJournal(
      projectId,
      reason ?? this.firstReason,
      clock ?? { since: this.defaultSince },
    );
    this.useEmpty(journal);
    return journal;
  }

  /** Puts an empty journal at the end of the expiry order. */
  private useEmpty(journal: ProjectJournal): void {
    journal.usedAt = Date.now();
    this.empties.delete(journal.projectId);
    this.empties.set(journal.projectId, journal);
  }

  private makeRoom(journal: ProjectJournal, bytes: number): boolean {
    let slots = this.slots;
    // Slots double at the 17th holder but halve only at the 8th, and so on for more slots.
    // Without this gap, one project that leaves and returns would start a trim pass each time.
    while (slots > MIN_SLOTS && this.holders.size <= slots / 4) slots /= 2;
    if (journal.entries.size === 0 && this.holders.size === slots) slots *= 2;
    const cap = Math.min(MAX_PROJECT_BYTES, MAX_JOURNAL_BYTES / slots);
    if (bytes > cap) return false;
    if (slots > this.slots) this.trimHolders(cap);
    this.slots = slots;
    while (journal.entries.size >= MAX_PROJECT_ENTRIES || journal.bytes + bytes > cap) {
      this.evictOldest(journal);
    }
    return true;
  }

  private trimHolders(cap: number): void {
    this.visits.trimPasses++;
    for (const holder of this.holders.values()) {
      this.visits.journals++;
      while (holder.bytes > cap) this.evictOldest(holder);
    }
  }

  private evictOldest(journal: ProjectJournal): void {
    const seq = journal.floor + 1;
    const { entry, bytes } = journal.entries.get(seq)!;
    journal.entries.delete(seq);
    if (entry.key !== undefined) journal.keys.delete(entry.key);
    journal.floor = seq;
    journal.bytes -= bytes;
    if (journal.entries.size === 0) {
      this.holders.delete(journal.projectId);
      this.useEmpty(journal);
    }
  }

  private remove(projectId: string): boolean {
    return this.holders.delete(projectId) || this.empties.delete(projectId);
  }

  private loseContinuity(projectId: string, code: string): void {
    this.replaceGeneration(projectId, 'continuity_lost');
    logger.error({ projectId, code }, 'Project change journal started a new generation');
  }
}
