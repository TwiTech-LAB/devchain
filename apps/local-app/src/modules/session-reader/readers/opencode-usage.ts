import type Database from 'better-sqlite3';
import {
  inspectOpencodeConnection,
  withOpencodeDb,
  type OpencodeConnectionOptions,
  type OpencodeLayout,
  type OpencodeRecordedCost,
} from './opencode-sqlite.db';
import { addUsage, count, failedUsage } from '../usage/jsonl-usage';
import type { ModelUsage, UsageExtract } from '../usage/usage-extract.types';

export interface OpencodeStep {
  /** The step-finish part (v1) or assistant message (v2) that reports the usage. */
  id?: string;
  model: unknown;
  time: number;
  tokens: unknown;
  cost: unknown;
}

export function extractOpencodeUsage(steps: readonly OpencodeStep[]): UsageExtract {
  const models = new Map<string, ModelUsage>();
  for (const step of steps) {
    const tokens =
      step.tokens && typeof step.tokens === 'object'
        ? (step.tokens as {
            input?: number;
            output?: number;
            reasoning?: number;
            cache?: { read?: number; write?: number };
          })
        : null;
    const cost =
      typeof step.cost === 'number' && Number.isFinite(step.cost) && step.cost > 0
        ? step.cost
        : null;
    if (!tokens && cost === null) continue;
    const model = typeof step.model === 'string' ? step.model : '';
    const output = count(tokens?.output);
    const reasoning = count(tokens?.reasoning);
    const date = new Date(step.time);
    addUsage(
      models,
      model,
      'request',
      {
        input: count(tokens?.input),
        output: output === null && reasoning === null ? null : (output ?? 0) + (reasoning ?? 0),
        cacheRead: count(tokens?.cache?.read),
        cacheWrite: count(tokens?.cache?.write),
      },
      Number.isFinite(date.getTime()) ? date.toISOString() : null,
      true,
    );
    if (cost !== null) {
      const row = models.get(model)!;
      row.recordedCostUsd = (row.recordedCostUsd ?? 0) + cost;
    }
  }
  return { ok: true, models: [...models.values()], limitations: [], continuity: null };
}

export function opencodeTotals(usage: UsageExtract) {
  let inputTokens = 0,
    outputTokens = 0,
    cacheReadTokens = 0,
    cacheCreationTokens = 0;
  for (const row of usage.models) {
    inputTokens += row.input ?? 0;
    outputTokens += row.output ?? 0;
    cacheReadTokens += row.cacheRead ?? 0;
    cacheCreationTokens += row.cacheWrite ?? 0;
  }
  return { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens };
}

export function readOpencodeUsage(
  dbPath: string,
  sessionId: string,
  options: OpencodeConnectionOptions = {},
): UsageExtract {
  try {
    return withOpencodeDb(dbPath, options, (db) => {
      const { holder } = inspectOpencodeConnection(db, sessionId);
      if (!holder) return failedUsage();
      return readOpencodeSteps(db, sessionId, holder, 'capture');
    });
  } catch {
    return failedUsage();
  }
}

const STEP_QUERY = {
  v1: `SELECT m.id, p.id AS step, m.time_created AS time, json_extract(m.data,'$.modelID') AS model,
             json_extract(p.data,'$.tokens') AS tokens, json_extract(p.data,'$.cost') AS cost,
             json_extract(m.data,'$.cost') AS messageCost
      FROM part p JOIN message m ON m.id=p.message_id AND p.session_id=m.session_id
      WHERE p.session_id=? AND `,
  v2: `SELECT id, id AS step, time_created AS time, json_extract(data,'$.model.id') AS model,
             json_extract(data,'$.tokens') AS tokens, json_extract(data,'$.cost') AS cost
      FROM session_message WHERE session_id=? AND type='assistant'`,
};

const STEP_FILTER: Record<OpencodeLayout, Record<'summary' | 'capture', string>> = {
  v1: {
    summary:
      "CASE WHEN json_valid(p.data) THEN json_extract(p.data,'$.type') END='step-finish'" +
      ' AND json_valid(m.data)',
    capture: "json_extract(p.data,'$.type')='step-finish'",
  },
  v2: {
    summary: ' AND json_valid(data)',
    capture: '',
  },
};

interface StepRow extends OpencodeStep {
  id: string;
  step: string;
  tokens: string | null;
  messageCost?: number;
}

export function readOpencodeSteps(
  db: Database.Database,
  sessionId: string,
  layout: OpencodeLayout,
  mode: 'summary' | 'capture' = 'summary',
): UsageExtract {
  return extractOpencodeUsage(readOpencodeStepRows(db, sessionId, layout, mode));
}

export function readOpencodeStepRows(
  db: Database.Database,
  sessionId: string,
  layout: OpencodeLayout,
  mode: 'summary' | 'capture',
): OpencodeStep[] {
  // A transcript summary can skip malformed JSON. A capture must fail to preserve prior totals.
  // SQLite can test WHERE terms in any order, so the summary reads the part type
  // only inside the validity check. One malformed part must not fail the summary.
  const filter = STEP_FILTER[layout][mode];
  const order = layout === 'v1' ? 'm.time_created,m.id,p.id' : 'seq';
  const query = STEP_QUERY[layout] + filter + ' ORDER BY ' + order;
  const rows = db.prepare<[string], StepRow>(query).all(sessionId);
  const costs = layout === 'v1' ? opencodeV1RowCosts(rows) : rows.map((row) => row.cost);
  return rows.map((row, i) => ({
    id: row.step,
    model: row.model,
    time: row.time,
    cost: costs[i],
    tokens: row.tokens ? JSON.parse(row.tokens) : null,
  }));
}

/** One step-finish part of a v1 message, or the message itself when it has none. */
export interface OpencodeV1CostRow {
  /** The message id. */
  id: string;
  model?: string | null;
  cost: unknown;
  messageCost?: unknown;
}

/**
 * The recorded cost of a v1 message is the sum of its step costs when at least one step reports a
 * cost, else its message cost, once. Returns the share of each row.
 */
function opencodeV1RowCosts(rows: readonly Omit<OpencodeV1CostRow, 'model'>[]): unknown[] {
  const priced = new Set(rows.filter((row) => row.cost != null).map((row) => row.id));
  return rows.map((row) => {
    if (priced.has(row.id)) return row.cost;
    priced.add(row.id);
    return row.messageCost;
  });
}

/** The recorded costs of the v1 session views, by the same rule as the usage extraction. */
export function opencodeV1RecordedCosts(
  rows: readonly OpencodeV1CostRow[],
): OpencodeRecordedCost[] {
  return opencodeV1RowCosts(rows).flatMap((costUsd, i) =>
    typeof costUsd === 'number' && Number.isFinite(costUsd)
      ? [{ model: rows[i].model, costUsd }]
      : [],
  );
}
