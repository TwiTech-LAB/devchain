import type { OperatorReplayRefusal, OperatorTimestampRefusal } from './operator.js';

const MAX_AGE_MS = 120_000;
const MAX_FUTURE_MS = 5_000;
const DEFAULT_CAPACITY = 10_000;

export interface OperatorReplayCutoffStore {
  /** Read the durable high-water mark in Unix milliseconds. An empty store returns zero. */
  read(): number;
  /** Durably raise the cutoff to at least ts. Resolve only after the write commits. */
  raise(ts: number): void | Promise<void>;
}

export interface OperatorReplayCheckerOptions {
  cutoffStore: OperatorReplayCutoffStore;
  now?: () => number;
  capacity?: number;
}

export type OperatorReplayDecision = { ok: true } | { ok: false; refusal: OperatorReplayRefusal };

/** Use the authenticated server time at receipt, or the offset-adjusted local time later. */
export function computeOperatorRetryTimestamp(
  refusal: OperatorTimestampRefusal,
  adjustedNow = refusal.serverTime,
): number {
  return refusal.code === 'RESTARTED' ? Math.max(adjustedNow, refusal.notBefore + 1) : adjustedNow;
}

export class OperatorReplayChecker {
  private readonly seen = new Map<string, number>();
  private readonly notBefore: number;
  private readonly cutoffStore: OperatorReplayCutoffStore;
  private readonly now: () => number;
  private readonly capacity: number;
  private admittedHigh: number;
  private pendingWrite = Promise.resolve();
  private latestTime = 0;

  constructor({
    cutoffStore,
    now = Date.now,
    capacity = DEFAULT_CAPACITY,
  }: OperatorReplayCheckerOptions) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError('Operator replay capacity must be a positive safe integer');
    }
    const notBefore = cutoffStore.read();
    if (!Number.isSafeInteger(notBefore) || notBefore < 0) {
      throw new RangeError('Operator replay checker requires a valid durable cutoff');
    }
    this.notBefore = notBefore;
    this.admittedHigh = notBefore;
    this.cutoffStore = cutoffStore;
    this.now = now;
    this.capacity = capacity;
  }

  /** Claim before dispatch, after authenticating the sender and verifying any enrollment MAC. */
  async checkAndRecord(rid: string, ts: number): Promise<OperatorReplayDecision> {
    const wallTime = this.now();
    if (!Number.isSafeInteger(wallTime) || wallTime < 0) {
      throw new RangeError('Operator replay clock must return Unix milliseconds');
    }
    // A wall-clock rollback must not make an expired request valid again.
    const serverTime = Math.max(this.latestTime, wallTime);
    this.latestTime = serverTime;
    const oldestAllowed = serverTime - MAX_AGE_MS;
    if (!Number.isSafeInteger(ts) || ts < oldestAllowed || ts - serverTime > MAX_FUTURE_MS) {
      return { ok: false, refusal: { code: 'CLOCK_SKEW', serverTime } };
    }
    if (ts <= this.notBefore) {
      return { ok: false, refusal: { code: 'RESTARTED', serverTime, notBefore: this.notBefore } };
    }
    const seenTs = this.seen.get(rid);
    if (seenTs !== undefined && seenTs >= oldestAllowed) {
      return { ok: false, refusal: { code: 'REPLAY_REFUSED', serverTime } };
    }
    if (this.seen.size === this.capacity) {
      for (const [seenRid, recordedTs] of this.seen) {
        if (recordedTs < oldestAllowed) this.seen.delete(seenRid);
      }
      if (this.seen.size === this.capacity) {
        return { ok: false, refusal: { code: 'CAPACITY', serverTime } };
      }
    }
    this.seen.set(rid, ts);
    if (ts > this.admittedHigh) {
      // Check the committed cutoff again when this request reaches the head of the write queue.
      const write = this.pendingWrite.then(async () => {
        if (ts <= this.admittedHigh) return;
        await this.cutoffStore.raise(ts);
        this.admittedHigh = ts;
      });
      this.pendingWrite = write.catch(() => {});
      try {
        await write;
      } catch {
        return { ok: false, refusal: { code: 'CAPACITY', serverTime } };
      }
    }
    return { ok: true };
  }
}
