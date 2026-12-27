import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { createLogger } from '../../common/logging/logger';
import { TransactionRunner } from '../storage/db/transaction-runner';
import { SessionUsageStore, type UsageRun } from '../storage/sessions/session-usage.store';
import { ProjectWriteGate } from '../storage/write-gate/project-write-gate';
import { SessionUsageCoordinator } from './session-usage-coordinator';
import { usageSourceKey } from './usage-extractor.registry';
import { USAGE_LIMITATIONS as L } from './usage-limitations';

const logger = createLogger('SessionUsageDrainService');
const INTERVAL_MS = 60_000;
const ATTEMPT_MS = 5_000;
const MAX_FAILED_PASSES = 3;
// Longer than the transcript discovery retries (31.5 s of backoff), which can
// still bind the first source of a run that ended unbound.
const UNBOUND_GRACE_MS = 60_000;

/**
 * Finishes runs that ended with no final capture. It only reads sources once
 * started, so the start-up path never opens a provider file or database.
 */
@Injectable()
export class SessionUsageDrainService implements OnModuleDestroy {
  private readonly bootedAt = new Date().toISOString();
  private readonly failures = new Map<string, number>();
  // Runs seen without their source on an earlier pass of this process, with the time of that pass.
  private readonly orphaned = new Map<string, number>();
  private started = false;
  private destroyed = false;
  private interval?: NodeJS.Timeout;
  private scheduled?: NodeJS.Timeout;
  private running?: Promise<void>;
  private again = false;

  constructor(
    private readonly store: SessionUsageStore,
    private readonly coordinator: SessionUsageCoordinator,
    private readonly transactions: TransactionRunner,
    private readonly gate: ProjectWriteGate,
  ) {}

  /** Call once after the start-up rehydrators have finished. */
  start(): void {
    if (this.started || this.destroyed) return;
    this.started = true;
    this.interval = setInterval(() => this.wake(), INTERVAL_MS);
    this.interval.unref();
    this.wake();
  }

  /** Asks for a pass soon. Safe inside a transaction; ignored before start. */
  wake(): void {
    if (!this.started || this.destroyed || this.scheduled) return;
    this.scheduled = setTimeout(() => {
      this.scheduled = undefined;
      if (this.running) {
        this.again = true;
        return;
      }
      this.running = this.loop().finally(() => {
        this.running = undefined;
      });
    }, 0);
    this.scheduled.unref();
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    clearInterval(this.interval);
    clearTimeout(this.scheduled);
  }

  private async loop(): Promise<void> {
    do {
      this.again = false;
      try {
        await this.pass();
      } catch (error) {
        logger.warn({ error }, 'Usage drain pass failed');
      }
    } while (this.again && !this.destroyed);
  }

  async pass(): Promise<void> {
    await this.transactions.runImmediateQueued(() =>
      this.store.closeAbandonedRunsSync(new Date().toISOString()),
    );
    const pending = this.store.pendingRunsSync().filter((run) => this.writable(run));
    const live = new Set(pending.map((run) => run.id));
    for (const id of this.failures.keys()) if (!live.has(id)) this.failures.delete(id);
    for (const id of this.orphaned.keys()) if (!live.has(id)) this.orphaned.delete(id);
    for (const run of pending) {
      if (this.destroyed) return;
      try {
        await this.drain(run);
      } catch (error) {
        logger.warn({ error, runId: run.id }, 'Usage drain of a run failed');
      }
    }
  }

  private writable(run: UsageRun): boolean {
    return this.gate.isWritable(run.projectId);
  }

  private bound(run: UsageRun): boolean {
    const binding = this.store.boundSourceSync(run.sessionId);
    return (
      !!binding &&
      !!run.providerName &&
      !!run.sourceKey &&
      usageSourceKey({ ...binding, providerName: run.providerName }) === run.sourceKey
    );
  }

  private async drain(run: UsageRun): Promise<void> {
    if (!this.bound(run)) {
      // A rebind in this process still captures its old run from memory, and a
      // discovery can still bind a run that never had a source. Seal only runs
      // from before this start or ones already seen on a pass; an unbound run
      // also waits out the discovery retries.
      const seen = this.orphaned.get(run.id);
      if (
        run.updatedAt >= this.bootedAt &&
        (seen === undefined || (!run.sourceKey && Date.now() - seen < UNBOUND_GRACE_MS))
      ) {
        if (seen === undefined) this.orphaned.set(run.id, Date.now());
        return;
      }
      await this.seal(run, L.sourceGoneAtCleanup);
      return;
    }
    const result = await this.coordinator.attempt(run, Date.now() + ATTEMPT_MS);
    if (result.status !== 'failed') {
      this.failures.delete(run.id);
      return;
    }
    const failed = (this.failures.get(run.id) ?? 0) + 1;
    if (failed < MAX_FAILED_PASSES) {
      this.failures.set(run.id, failed);
      return;
    }
    await this.seal(run, L.finalReadFailed);
  }

  private async seal(run: UsageRun, limitation: string): Promise<void> {
    this.failures.delete(run.id);
    this.orphaned.delete(run.id);
    await this.transactions.runImmediateQueued(() => {
      const current = this.store.getRunSync(run.id);
      if (current?.captureState !== 'final_pending' || current.revision !== run.revision) return;
      if (!this.writable(current)) return;
      this.store.sealPendingSync({ projectId: run.projectId, runId: run.id }, limitation);
    });
  }
}
