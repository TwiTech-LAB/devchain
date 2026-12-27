import type { UsageHandoff } from '../storage/write-gate/project-write-gate';
import { createLogger } from '../../common/logging/logger';
import { Injectable } from '@nestjs/common';
import { KeyedSerialQueue } from '../../common/keyed-serial-queue';
import { TransactionRunner } from '../storage/db/transaction-runner';
import { SessionUsageStore, UNFINISHED_RUN_STATES } from '../storage/sessions/session-usage.store';
import { deriveUsage, usagePrefix } from './usage-derivation';
import {
  UsageExtractorRegistry,
  usageSourceKey,
  type UsageSource,
  type UsageReadOptions,
} from './usage-extractor.registry';
import {
  BASELINE_TRANSIENT_CODES,
  NON_REFUSING_CODES,
  USAGE_LIMITATIONS as L,
} from './usage-limitations';
import type { CopilotUsage } from '../session-reader/parsers/copilot-jsonl.parser';
import type { CaptureExtract } from './native-child-checkpoint';

const logger = createLogger('SessionUsageCaptureService');

/**
 * A read cannot be stored when it fails, or when it finds no usage and reports a limitation.
 * `measured` says that the run already has measured totals. A valid Copilot read that seals a
 * shutdown is a boundary even without rows: derivation compares it with the stored ids and
 * refuses a reduced read. On the last chance a child's measured rows are usage too, even when a
 * sibling failed; a live read keeps waiting for a clean read instead. `NON_REFUSING_CODES` alone
 * never refuse a read.
 */
function unusableRead(
  extract: CaptureExtract,
  measured: boolean,
  provider: string,
  lastChance = false,
): boolean {
  if (!extract.ok) return true;
  if (extract.models.length) return false;
  if (provider === 'copilot' && (extract as CopilotUsage).continuity.shutdownIds.length)
    return false;
  if (lastChance && [...(extract.children?.values() ?? [])].some((rows) => rows?.length))
    return false;
  return extract.limitations.some((code) => !NON_REFUSING_CODES.includes(code)) || measured;
}

function stale(runId: string): CaptureResult {
  logger.debug({ runId, reason: 'stale_capture' }, 'Discarded usage capture');
  return { status: 'stale' };
}

export type BaselineResult = (
  | ({ ok: true } & ReturnType<typeof usagePrefix>)
  | { ok: false; baseline: null; checkpoint: null }
) & { limitations: string[] };

export type CaptureResult =
  | { status: 'failed' | 'stale' }
  | { status: 'stored'; state: 'partial' | 'complete'; limitations: string[] };

@Injectable()
export class SessionUsageCaptureService {
  private readonly queue = new KeyedSerialQueue();
  constructor(
    private readonly store: SessionUsageStore,
    private readonly transactions: TransactionRunner,
    private readonly registry: UsageExtractorRegistry,
  ) {}

  async readBaseline(source: UsageSource, options: UsageReadOptions = {}): Promise<BaselineResult> {
    const extract = await this.registry.read(source, { ...options, baseline: true });
    if (unusableRead(extract, false, source.providerName.toLowerCase())) {
      return { ok: false, baseline: null, checkpoint: null, limitations: [L.baselineUnknown] };
    }
    return {
      ok: true,
      ...usagePrefix(source.providerName.toLowerCase(), extract),
      limitations: extract.limitations.filter((code) => !BASELINE_TRANSIENT_CODES.includes(code)),
    };
  }

  captureRun(
    runId: string,
    source: UsageSource,
    options: UsageReadOptions & {
      lastChance?: boolean;
      openOnly?: boolean;
      handoff?: UsageHandoff;
    } = {},
  ): Promise<CaptureResult> {
    const binding = { ...source };
    const expired = () => options.deadline !== undefined && Date.now() >= options.deadline;
    return this.queue.run<CaptureResult>(runId, async () => {
      if (expired()) return { status: 'failed' };
      const run = this.store.getRunSync(runId);
      const sourceKey = usageSourceKey(binding);
      if (
        !run ||
        !this.store.canCapture(run.projectId, options.handoff) ||
        run.sourceKey !== sourceKey ||
        (options.openOnly && run.captureState !== 'open') ||
        !UNFINISHED_RUN_STATES.includes(run.captureState)
      )
        return stale(runId);
      const extract = await this.registry.read(binding, options);
      if (expired()) return { status: 'failed' };
      // An empty read cannot replace measured totals. An empty read after an empty one is valid.
      const measured = Array.isArray(run.lastGood) && run.lastGood.length > 0;
      const provider = binding.providerName.toLowerCase();
      if (unusableRead(extract, measured, provider, options.lastChance))
        return { status: 'failed' };
      const derived = deriveUsage(run, provider, extract);
      if (!derived) return { status: 'failed' };
      // Quality can improve while the source is live. Only a drain seals a
      // pending run here. The caller closes a live run with the stop write.
      const state = derived.limitations.length ? 'partial' : 'complete';
      const stored = await this.transactions.runImmediateQueued(
        () =>
          !expired() &&
          this.store.writeCaptureSync({
            ...derived,
            runId,
            sourceKey,
            expectedRevision: run.revision,
            handoff: options.handoff,
            lastGood: derived.ownModels ?? derived.models,
            state: run.captureState === 'final_pending' ? state : undefined,
          }),
      );
      return stored ? { status: 'stored', state, limitations: derived.limitations } : stale(runId);
    });
  }
}
