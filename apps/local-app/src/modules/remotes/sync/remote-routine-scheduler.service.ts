import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { createLogger } from '../../../common/logging/logger';

const logger = createLogger('RemoteRoutineScheduler');
const MAX_READS = 4;
const MAX_SYNC_READS = MAX_READS - 1;

export interface RoutineTarget {
  readonly projectId: string;
  readonly remoteId: string;
  readonly signal: AbortSignal;
  /** A committed settlement must enter this exact queue even after stop removes the target. */
  readonly runInTarget?: (work: () => Promise<void>) => Promise<void>;
}

export type VmRead = <T>(request: () => Promise<T>) => Promise<T>;
export const directRead: VmRead = (request) => request();

interface Opportunity extends RoutineTarget {
  scheduledAt: number;
  deferred: boolean;
  read: VmRead;
  /** Recheck after asynchronous preparation, before claiming the project queue. */
  check(): void;
}

export interface OwnershipAttempt extends RoutineTarget {
  /** Stop drains a committed check. Only a replacement lifetime cancels its settlement. */
  commit(): AbortSignal;
}

export type OwnershipProbe = Opportunity & OwnershipAttempt;

type Run = (opportunity: Opportunity) => Promise<void>;

interface Job {
  target: RoutineTarget;
  ownership: boolean;
  interval: number;
  due: number;
  running: boolean;
  deferred: boolean;
  run: Run;
}

/** A later read lost admission during local work. Yield the project queue before retrying. */
export class RoutineCapacityBusy extends Error {}

export function rethrowDeferred(error: unknown): void {
  if (error instanceof RoutineCapacityBusy) throw error;
}

export class RoutineProjectBusy extends Error {
  constructor(readonly drained: Promise<void>) {
    super();
  }
}

/** Split the largest gap so attaching or retiring a project never postpones its peers. */
function firstDue(jobs: Set<Job>, interval: number): number {
  const now = Math.floor(performance.now());
  const offsets = [...jobs]
    .filter((job) => job.interval === interval)
    .map((job) => job.due % interval)
    .sort((a, b) => a - b);
  if (!offsets.length) return now + interval;
  let gap = 0;
  let phase = 0;
  for (const [i, offset] of offsets.entries()) {
    const next = offsets[i + 1] ?? offsets[0] + interval;
    if (next - offset > gap) {
      gap = next - offset;
      phase = offset + Math.floor(gap / 2);
    }
  }
  return now + ((phase - (now % interval) + interval) % interval || interval);
}

class RemoteSchedule {
  readonly jobs = new Set<Job>();
  private readonly pending = new Set<Job>();
  private timer?: NodeJS.Timeout;
  private wake?: NodeJS.Immediate;
  private readonly preparing = new Set<Job>();
  private reads = 0;
  private syncReads = 0;

  constructor(private readonly idle: () => void) {}

  add(target: RoutineTarget, intervalMs: number, run: Run, ownership: boolean): void {
    const interval = Math.max(1, intervalMs);
    const due = firstDue(this.jobs, interval);
    this.jobs.add({ target, interval, due, run, ownership, running: false, deferred: false });
    this.arm();
  }

  remove(matches: (job: Job) => boolean): void {
    for (const job of this.jobs) {
      if (!matches(job)) continue;
      this.pending.delete(job);
      this.jobs.delete(job);
      this.preparing.delete(job);
    }
    this.arm();
    if (!this.pending.size && this.wake) {
      clearImmediate(this.wake);
      this.wake = undefined;
    } else this.wakePending();
    // A replacement on the same VM must still count requests that are draining.
    if (!this.jobs.size && !this.reads) this.idle();
  }

  private arm(): void {
    clearTimeout(this.timer);
    if (!this.jobs.size) return;
    const due = Math.min(...[...this.jobs].map((job) => job.due));
    this.timer = setTimeout(
      () => {
        const now = Math.floor(performance.now());
        for (const job of this.jobs) {
          if (job.due > now) continue;
          job.due = now + job.interval - ((now - job.due) % job.interval);
          if (!job.running) this.pending.add(job);
        }
        this.arm();
        this.admit();
      },
      Math.max(1, due - Math.floor(performance.now())),
    );
    this.timer.unref();
  }

  private available(job: Job, total = this.reads, sync = this.syncReads): boolean {
    return total < MAX_READS && (job.ownership || sync < MAX_SYNC_READS);
  }

  // Let a read's continuation request its next read before starting new preparations.
  // Local waits yield to the next event-loop turn without retaining any read capacity.
  private wakePending(): void {
    if (this.wake || !this.pending.size) return;
    this.wake = setImmediate(() => {
      this.wake = undefined;
      this.admit();
    });
    this.wake.unref();
  }

  private admit(): void {
    let total = this.reads + this.preparing.size;
    let sync = this.syncReads + [...this.preparing].filter((job) => !job.ownership).length;
    for (const job of this.pending) {
      if (job.running) continue;
      if (!this.available(job, total, sync)) {
        job.deferred = true;
        continue;
      }
      this.pending.delete(job);
      this.preparing.add(job);
      total++;
      if (!job.ownership) sync++;
      void this.run(job);
    }
  }

  private async run(job: Job): Promise<void> {
    job.running = true;
    const due = job.due;
    const deferred = job.deferred;
    job.deferred = false;
    try {
      await job.run({
        ...job.target,
        scheduledAt: job.due - job.interval,
        deferred,
        read: (request) => this.read(job, request),
        check: () => this.check(job),
      });
    } catch (error) {
      this.preparing.delete(job);
      if (error instanceof RoutineProjectBusy) {
        this.wakePending();
        await error.drained;
      }
      if (!this.jobs.has(job)) return;
      if (error instanceof RoutineCapacityBusy || error instanceof RoutineProjectBusy) {
        job.deferred = true;
        this.pending.add(job);
      } else {
        logger.warn(
          { projectId: job.target.projectId, ownership: job.ownership },
          'Routine check failed',
        );
      }
    } finally {
      this.preparing.delete(job);
      job.running = false;
      // A file-only retry can cross the next replica deadline.
      if (deferred && !job.ownership && job.due !== due && this.jobs.has(job))
        this.pending.add(job);
      this.wakePending();
    }
  }

  private check(job: Job): void {
    if (this.preparing.delete(job)) this.wakePending();
    job.target.signal.throwIfAborted();
    if (!this.jobs.has(job) || !this.available(job)) throw new RoutineCapacityBusy();
  }

  private async read<T>(job: Job, request: () => Promise<T>): Promise<T> {
    this.check(job);
    this.reads++;
    if (!job.ownership) this.syncReads++;
    try {
      const result = await request();
      job.target.signal.throwIfAborted();
      if (!this.jobs.has(job)) throw new RoutineCapacityBusy();
      return result;
    } finally {
      this.reads--;
      if (!job.ownership) this.syncReads--;
      if (!this.jobs.size && !this.reads) this.idle();
      else this.wakePending();
    }
  }
}

@Injectable()
export class RemoteRoutineScheduler implements OnApplicationShutdown {
  private readonly remotes = new Map<string, RemoteSchedule>();
  private readonly settlements = new Map<
    AbortSignal,
    { projectId: string; replacement: AbortController; done: Promise<void> }
  >();
  private ownership?: { interval: number; run: Run };

  track(target: RoutineTarget, interval: number, pull: Run): void {
    const { remoteId, signal } = target;
    if (signal.aborted) return;
    for (const settlement of this.settlements.values()) {
      if (settlement.projectId === target.projectId) settlement.replacement.abort();
    }
    let schedule = this.remotes.get(remoteId);
    if (!schedule) {
      schedule = new RemoteSchedule(() => this.remotes.delete(remoteId));
      this.remotes.set(remoteId, schedule);
    }
    schedule.add(target, interval, pull, false);
    if (this.ownership) schedule.add(target, this.ownership.interval, this.ownership.run, true);
    signal.addEventListener('abort', () => schedule.remove((job) => job.target === target), {
      once: true,
    });
  }

  ownershipTarget(projectId: string, remoteId: string): RoutineTarget | undefined {
    const schedule = this.remotes.get(remoteId);
    if (!schedule) return;
    for (const job of schedule.jobs) {
      if (!job.ownership && job.target.projectId === projectId) return job.target;
    }
  }

  async withOwnership(
    target: RoutineTarget,
    work: (attempt: OwnershipAttempt) => Promise<void>,
  ): Promise<void> {
    const { signal, projectId } = target;
    let release: (() => void) | undefined;
    try {
      await work({
        ...target,
        commit: () => {
          signal.throwIfAborted();
          const replacement = new AbortController();
          const done = new Promise<void>((resolve) => {
            release = resolve;
          });
          this.settlements.set(signal, { projectId, replacement, done });
          return replacement.signal;
        },
      });
    } finally {
      // A routine probe may skip a project while a protected retry is draining.
      if (release) {
        release();
        this.settlements.delete(signal);
      }
    }
  }

  /** Both bootstrap orders share live sync's lifetime, including later attaches. */
  registerOwnership(interval: number, probe: (opportunity: OwnershipProbe) => Promise<void>): void {
    const run: Run = (opportunity) =>
      this.withOwnership(opportunity, (attempt) => probe({ ...opportunity, ...attempt }));
    this.ownership = { interval, run };
    for (const schedule of this.remotes.values()) {
      for (const job of schedule.jobs) {
        if (!job.ownership) schedule.add(job.target, interval, run, true);
      }
    }
  }

  stopOwnership(): void {
    this.ownership = undefined;
    for (const schedule of this.remotes.values()) schedule.remove((job) => job.ownership);
  }

  drainOwnership(signal: AbortSignal): Promise<void> | undefined {
    return this.settlements.get(signal)?.done;
  }

  onApplicationShutdown(): void {
    for (const schedule of this.remotes.values()) schedule.remove(() => true);
  }
}
