import { addUsage, type Counts } from '../session-reader/usage/jsonl-usage';
import type { ModelUsage } from '../session-reader/usage/usage-extract.types';
import type { PricingServiceInterface } from '../session-reader/services/pricing.interface';
import { resolveCostUsd } from '../session-reader/readers/opencode-sqlite.db';

export type ChildModelUsage = ModelUsage & { costUsd: number };

/** The usage of one request or counter interval, for its identity boundary. */
export function usageRow(
  model: string,
  counts: Counts,
  at: string | null,
  evidence: ModelUsage['evidence'] = 'request',
  recorded: number | null = null,
): ModelUsage {
  const rows = new Map<string, ModelUsage>();
  addUsage(rows, model, evidence, counts, at, evidence === 'request');
  return { ...rows.get(model)!, recordedCostUsd: recorded };
}

export class ChildTotals {
  private readonly rows = new Map<string, ChildModelUsage>();
  constructor(private readonly pricing: PricingServiceInterface) {}

  add(
    model: string,
    counts: Counts,
    at: string | null,
    evidence: ModelUsage['evidence'] = 'request',
    recorded: number | null = null,
  ) {
    const tokens = {
      input: counts.input ?? 0,
      output: counts.output ?? 0,
      cacheRead: counts.cacheRead ?? 0,
      cacheWrite: counts.cacheWrite ?? 0,
    };
    const cost = this.cost(model, tokens, recorded);
    addUsage(this.rows, model, evidence, counts, at, evidence === 'request');
    const row = this.rows.get(model)!;
    row.costUsd = (row.costUsd ?? 0) + cost;
    if (recorded !== null) row.recordedCostUsd = (row.recordedCostUsd ?? 0) + recorded;
  }

  private cost(
    model: string,
    tokens: { input: number; output: number; cacheRead: number; cacheWrite: number },
    recorded: number | null,
  ) {
    if (recorded !== null) {
      return resolveCostUsd({
        pricing: this.pricing,
        primaryModel: model,
        tokens,
        recordedCostUsd: () => recorded,
      });
    }
    if (!model) return 0;
    const { input, output, cacheRead, cacheWrite } = tokens;
    return this.pricing.calculateMessageCost(model, input, output, cacheRead, cacheWrite);
  }

  merge(source: ChildModelUsage) {
    const { model, evidence, firstSeenAt, lastSeenAt } = source;
    addUsage(this.rows, model, evidence, source, firstSeenAt, false);
    const row = this.rows.get(model)!;
    if (lastSeenAt && (!row.lastSeenAt || lastSeenAt > row.lastSeenAt)) row.lastSeenAt = lastSeenAt;
    for (const key of ['costUsd', 'requestCount', 'recordedCostUsd'] as const) {
      const value = source[key];
      if (value !== null) row[key] = (row[key] ?? 0) + value;
    }
  }

  models() {
    return [...this.rows.values()];
  }
}
