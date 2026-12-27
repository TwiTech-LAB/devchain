import type { UsageHandoff } from '../storage/write-gate/project-write-gate';
import { TransactionRunner } from '../storage/db/transaction-runner';
import { USAGE_LIMITATIONS as L } from './usage-limitations';
import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { createLogger } from '../../common/logging/logger';
import {
  SessionUsageStore,
  type CleanupScope,
  type UsageRun,
} from '../storage/sessions/session-usage.store';
import { SessionUsageCaptureService, type CaptureResult } from './session-usage-capture.service';
import { usageSourceKey, type UsageSource } from './usage-extractor.registry';

const logger = createLogger('SessionUsageCoordinator');
const INTERVAL_MS = 60_000;
const BUDGET_MS = 5_000;

interface CaptureWindow {
  next: number;
  timer?: NodeJS.Timeout;
}

export interface StopCapture {
  runId: string;
  state: 'complete' | 'partial' | 'final_pending';
}

@Injectable()
export class SessionUsageCoordinator implements OnModuleDestroy {
  private readonly windows = new Map<string, CaptureWindow>();
  private readonly unsubscribe: () => void;
  private destroyed = false;

  constructor(
    private readonly store: SessionUsageStore,
    private readonly capture: SessionUsageCaptureService,
    private readonly transactions: TransactionRunner,
  ) {
    this.unsubscribe = store.onRunClosed((id) => this.cancel(id));
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    this.unsubscribe();
    for (const id of this.windows.keys()) this.cancel(id);
  }

  private cancel(runId: string): void {
    clearTimeout(this.windows.get(runId)?.timer);
    this.windows.delete(runId);
  }

  changed(sessionId: string, source: UsageSource): void {
    if (this.destroyed) return;
    const run = this.store.currentRunSync(sessionId);
    if (
      run?.captureState !== 'open' ||
      !this.store.canCapture(run.projectId) ||
      run.sourceKey !== usageSourceKey(source)
    )
      return;
    if (source.providerName.toLowerCase() === 'devin') {
      this.progress(run.id, source);
      return;
    }
    const now = Date.now();
    const window = this.windows.get(run.id) ?? { next: 0 };
    this.windows.set(run.id, window);
    if (now >= window.next) {
      clearTimeout(window.timer);
      window.timer = undefined;
      window.next = now + INTERVAL_MS;
      this.progress(run.id, source);
    } else if (!window.timer) {
      window.timer = setTimeout(() => {
        window.timer = undefined;
        if (this.store.getRunSync(run.id)?.captureState !== 'open') {
          this.cancel(run.id);
          return;
        }
        window.next = Date.now() + INTERVAL_MS;
        this.progress(run.id, source);
      }, window.next - now);
      window.timer.unref();
    }
  }

  private progress(runId: string, source: UsageSource): void {
    void this.capture.captureRun(runId, source, { openOnly: true }).catch(() => {
      logger.warn({ runId }, 'Progressive usage capture failed');
    });
  }

  /** One bounded capture of a run from its session's current binding. */
  async attempt(run: UsageRun, deadline: number, handoff?: UsageHandoff): Promise<CaptureResult> {
    if (!this.store.canCapture(run.projectId, handoff)) return { status: 'stale' };
    const binding = this.store.boundSourceSync(run.sessionId);
    const remaining = deadline - Date.now();
    if (!binding || !run.providerName || !run.sourceKey || remaining <= 0)
      return { status: 'failed' };
    const source = { ...binding, providerName: run.providerName };
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<CaptureResult>((resolve) => {
      timer = setTimeout(() => resolve({ status: 'failed' }), remaining);
      timer.unref();
    });
    try {
      return await Promise.race([
        this.capture.captureRun(run.id, source, {
          deadline,
          lastChance: true,
          handoff,
          openOnly: run.captureState === 'open',
        }),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async finalCapture(sessionId: string): Promise<StopCapture | undefined> {
    const run = this.store.currentRunSync(sessionId);
    if (run?.captureState !== 'open') return;
    const result = await this.attempt(run, Date.now() + BUDGET_MS);
    return { runId: run.id, state: result.status === 'stored' ? result.state : 'final_pending' };
  }

  async drainHandoff(handoff: UsageHandoff, deadline: number): Promise<void> {
    const { projectId } = handoff;
    for (const run of this.store.unfinishedRunsSync(projectId)) {
      if (Date.now() >= deadline) break;
      const result = await this.attempt(run, Math.min(deadline, Date.now() + BUDGET_MS), handoff);
      if (run.captureState === 'open' && result.status === 'stored') {
        await this.transactions.runImmediateQueued(() => {
          this.store.closeRunSync(run.id, { endReason: 'handoff', state: result.state }, handoff);
        });
      }
    }
    await this.transactions.runImmediateQueued(() => {
      this.store.sealPendingSync({ projectId }, L.handoffBudgetExceeded, handoff);
    });
  }

  async drainPending(scope: CleanupScope): Promise<void> {
    const deadline = Date.now() + BUDGET_MS;
    for (const run of this.store.pendingForCleanupSync(scope)) {
      if (Date.now() >= deadline) break;
      await this.attempt(run, deadline);
    }
  }
}
