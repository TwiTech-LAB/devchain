import { TOKEN_KINDS } from '../session-reader/usage/jsonl-usage';
import type { ModelUsage } from '../session-reader/usage/usage-extract.types';

const measures = [...TOKEN_KINDS, 'requestCount', 'recordedCostUsd', 'nativeAmount'] as const;

function key(row: ModelUsage): string {
  return JSON.stringify([row.model, row.evidence]);
}

function index(rows: ModelUsage[]): Map<string, ModelUsage> {
  return new Map(rows.map((row) => [key(row), row]));
}

export function sumUsage(rows: ModelUsage[]): ModelUsage[] {
  const totals = new Map<string, ModelUsage>();
  for (const row of rows) {
    const id = key(row);
    const total = totals.get(id);
    if (!total) {
      totals.set(id, { ...row });
      continue;
    }
    for (const field of measures) {
      if (row[field] !== null) total[field] = (total[field] ?? 0) + row[field];
    }
    total.nativeUnit ??= row.nativeUnit;
    if (row.firstSeenAt && (!total.firstSeenAt || row.firstSeenAt < total.firstSeenAt))
      total.firstSeenAt = row.firstSeenAt;
    if (row.lastSeenAt && (!total.lastSeenAt || row.lastSeenAt > total.lastSeenAt))
      total.lastSeenAt = row.lastSeenAt;
  }
  return [...totals.values()];
}

export function decreased(current: ModelUsage[], previous: ModelUsage[]): boolean {
  const next = index(current);
  return previous.some((row) => {
    const value = next.get(key(row));
    return measures.some((field) => (value?.[field] ?? 0) < (row[field] ?? 0));
  });
}

/** Compares each token kind summed over all rows, whatever their model and evidence. */
export function totalsDecreased(current: ModelUsage[], previous: ModelUsage[]): boolean {
  const total = (rows: ModelUsage[], kind: (typeof TOKEN_KINDS)[number]) =>
    rows.reduce((sum, row) => sum + (row[kind] ?? 0), 0);
  return TOKEN_KINDS.some((kind) => total(current, kind) < total(previous, kind));
}

export function effectiveUsage(
  current: ModelUsage[],
  baseline: ModelUsage[],
  carried: ModelUsage[],
): ModelUsage[] {
  const prefix = index(baseline);
  const delta: ModelUsage[] = [];
  for (const row of current) {
    const base = prefix.get(key(row));
    if (!base) {
      delta.push(row);
      continue;
    }
    const change = { ...row };
    for (const field of measures) {
      const value = row[field];
      change[field] = value === null ? null : Math.max(0, value - (base[field] ?? 0));
    }
    if (!measures.some((field) => (change[field] ?? 0) > 0)) continue;
    // The provider's first timestamp may describe a copied request.
    if (change.firstSeenAt === base.firstSeenAt) change.firstSeenAt = null;
    if (change.lastSeenAt === base.lastSeenAt) change.lastSeenAt = null;
    delta.push(change);
  }
  return sumUsage([...carried, ...delta]);
}
