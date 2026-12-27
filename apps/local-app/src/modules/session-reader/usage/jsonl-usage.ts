import type { ModelUsage, UsageExtract } from './usage-extract.types';

export type Counts = Pick<ModelUsage, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>;

/** The four token kinds of a usage row, in their stored order. */
export const TOKEN_KINDS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;

export function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function usageTime(timestamp: unknown): string | null {
  return typeof timestamp === 'string' && Number.isFinite(Date.parse(timestamp))
    ? new Date(timestamp).toISOString()
    : null;
}

export function addUsage(
  models: Map<string, ModelUsage>,
  model: string,
  evidence: ModelUsage['evidence'],
  counts: Counts,
  at: string | null,
  request: boolean,
): void {
  let row = models.get(model);
  if (!row) {
    row = {
      model,
      evidence: model ? evidence : 'none',
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      requestCount: null,
      firstSeenAt: null,
      lastSeenAt: null,
      recordedCostUsd: null,
      nativeAmount: null,
      nativeUnit: null,
    };
    models.set(model, row);
  }
  for (const key of TOKEN_KINDS) {
    if (counts[key] !== null) row[key] = (row[key] ?? 0) + counts[key];
  }
  if (request) row.requestCount = (row.requestCount ?? 0) + 1;
  if (at && (!row.firstSeenAt || at < row.firstSeenAt)) row.firstSeenAt = at;
  if (at && (!row.lastSeenAt || at > row.lastSeenAt)) row.lastSeenAt = at;
}

/**
 * The records of a JSONL usage source, or null when one is malformed. A usage read never skips
 * a record, whatever its size: a torn one makes the source look smaller. The display parsers
 * skip a line above their size limit; this reader has no such limit. A final line without a
 * line end counts only when it parses as a whole record, because no cut JSON object is itself
 * a valid object.
 */
export function usageRecords(jsonl: string): object[] | null {
  const records: object[] = [];
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      return null;
    }
    if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
    records.push(record);
  }
  return records;
}

export function failedUsage(): UsageExtract {
  return { ok: false, models: [], limitations: [], continuity: null };
}
