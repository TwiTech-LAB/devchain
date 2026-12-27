import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import {
  ProjectChangesReadService,
  type ProjectChangesQuery,
  type ProjectChangesResult,
} from '../../project-changes/project-changes-read.service';
import { ProjectChangesService } from './project-changes.service';

export const MAX_PARKED_READS = 8;
/** Every operator relay ends a call after 60 seconds. This leaves room for the rest of it. */
export const MAX_WAIT_MS = 25_000;
const MIN_RETRY_MS = 5_000;
const MAX_RETRY_MS = 15_000;
/** A read answers when no entry arrived for this time, so that one answer holds a burst. */
export const FOLD_MS = 250;
export const MAX_FOLD_MS = 1_000;

/** `waited: false` tells a caller that asked for a wait that the read was not held open. */
export type ProjectChangesWaitResult =
  | ProjectChangesResult
  | { outcome: 'unchanged'; waited: false; retryAfterMs: number };

/** Holds a read of project changes open until something arrives for its reader. */
@Injectable()
export class ProjectChangesWaitService implements OnModuleDestroy {
  /** Ends the wait of each parked read. */
  private readonly parked = new Set<() => void>();
  private readonly counts = { parkedPeak: 0, wakes: 0, deadlineReleases: 0 };
  private closing = false;

  constructor(
    private readonly changes: ProjectChangesService,
    private readonly feed: ProjectChangesReadService,
    private readonly journal: ProjectChangeJournal,
  ) {}

  /** For the specs and load measurements. */
  get stats() {
    return { parked: this.parked.size, ...this.counts };
  }

  onModuleDestroy(): void {
    this.closing = true;
    for (const release of this.parked) release();
  }

  /** Reads at once with `waitMs` 0. The caller limits `waitMs` and says if the read may park. */
  async readOrWait(
    projectId: string,
    query: ProjectChangesQuery,
    waitMs: number,
    hasPermit: boolean,
  ): Promise<ProjectChangesWaitResult> {
    const { after, track } = query;
    const first = await this.changes.read(projectId, query);
    if (first.outcome !== 'unchanged' || after === undefined || waitMs <= 0) return first;
    if (!hasPermit || this.closing || this.parked.size >= MAX_PARKED_READS) {
      // The spread keeps refused callers from returning together.
      return { ...first, waited: false, retryAfterMs: randomInt(MIN_RETRY_MS, MAX_RETRY_MS + 1) };
    }

    await this.park(projectId, this.feed.arrivals(projectId, { after, track }), waitMs);
    // The full read again: the project can be deleted or have another owner by now.
    return this.changes.read(projectId, query);
  }

  /** Resolves when the reader has an answer to fetch, at the deadline or at shutdown. */
  private async park(projectId: string, hasArrivals: () => boolean, waitMs: number): Promise<void> {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let fold: NodeJS.Timeout | undefined;
    let foldEnd = 0;
    let lastChange = 0;

    // Appends only move `lastChange`. The timer checks it when it fires, so a burst of any size
    // costs a few timers.
    const foldOn = () => {
      const left = Math.min(lastChange + FOLD_MS, foldEnd) - performance.now();
      if (left <= 0) release();
      else fold = setTimeout(foldOn, left);
    };
    const onChange = () => {
      lastChange = performance.now();
      if (fold || !hasArrivals()) return;
      this.counts.wakes++;
      foldEnd = lastChange + MAX_FOLD_MS;
      foldOn();
    };
    const deadline = setTimeout(() => {
      if (!fold) this.counts.deadlineReleases++;
      release();
    }, waitMs);

    try {
      this.parked.add(release);
      this.counts.parkedPeak = Math.max(this.counts.parkedPeak, this.parked.size);
      this.journal.subscribe(projectId, onChange);
      // Looks at the cursor again now that the listener is there. Without this, a change since
      // the first read would stay unseen until the next change or the deadline.
      if (hasArrivals()) return;
      await released;
    } finally {
      this.journal.unsubscribe(projectId, onChange);
      clearTimeout(deadline);
      clearTimeout(fold);
      this.parked.delete(release);
    }
  }
}
