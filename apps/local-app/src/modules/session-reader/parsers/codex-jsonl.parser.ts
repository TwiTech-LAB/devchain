import * as fs from 'node:fs';
import * as readline from 'node:readline';
import { createLogger } from '../../../common/logging/logger';
import type {
  UnifiedMessage,
  UnifiedContentBlock,
  UnifiedToolCall,
  UnifiedToolResult,
  UnifiedMetrics,
  PhaseTokenBreakdown,
  TokenUsage,
} from '../dtos/unified-session.types';
import type { PricingServiceInterface } from '../services/pricing.interface';
import type { TailDescriptor } from '../adapters/session-reader-adapter.interface';
import { estimateMessageTokens } from '../adapters/utils/estimate-content-tokens';
import { applyTurnSteps, normalizeLabel, toolActivityTitle } from '../adapters/utils/turn-steps';
import type { TurnStep } from '../adapters/utils/turn-steps';
import { lastCompleteLineEnd, noLines } from './bounded-line-read';

import {
  addUsage,
  count,
  failedUsage,
  TOKEN_KINDS,
  usageRecords,
  usageTime,
  type Counts,
} from '../usage/jsonl-usage';
import { EXTRACT_LIMITATIONS } from '../usage/usage-extract.types';
import type { ModelUsage, UsageExtract } from '../usage/usage-extract.types';

const logger = createLogger('CodexJsonlParser');

/** Maximum allowed line length in bytes (10 MB) */
const MAX_LINE_BYTES = 10 * 1024 * 1024;

/** Events that end a Codex turn. An interrupted turn (Esc) ends with turn_aborted alone. */
const CODEX_TURN_END_EVENTS: ReadonlySet<string> = new Set([
  'task_complete',
  'turn_complete',
  'turn_aborted',
]);

// ---------------------------------------------------------------------------
// Raw Codex JSONL types (defensive — all fields optional)
// ---------------------------------------------------------------------------

export interface RawRolloutLine {
  timestamp?: string;
  type?: string;
  payload?: Record<string, unknown>;
}

/** Codex token usage within token_count event */
interface RawTokenUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  cache_write_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
}

/** Content item within a response_item message */
interface RawContentItem {
  type?: string;
  text?: string;
}

interface CodexActivity {
  title: string;
  isHeading: boolean;
}

// Only the public, bold status heading is eligible. A summary body, commentary,
// raw reasoning and command arguments must never become presence text.
function activityHeading(summary: unknown): string | undefined {
  if (!Array.isArray(summary)) return;
  for (let i = summary.length - 1; i >= 0; i--) {
    const part = summary[i];
    if (part?.type !== 'summary_text' || typeof part.text !== 'string') continue;
    const match = /^\*\*([^*\r\n]+)\*\*[ \t]*(?:<!-- -->)?(?:\r?\n|$)/u.exec(part.text.trim());
    if (match) {
      const title = normalizeLabel(match[1]);
      if (title) return title;
    }
  }
}

// Run on the normal read and the existing prefix scan. A status-only append
// must be visible even when it adds no message or tool to the transcript.
function nextActivity(
  previous: CodexActivity | undefined,
  entry: RawRolloutLine,
): CodexActivity | undefined {
  const payload = entry.payload;
  if (!payload) return previous;
  const kind = payload.type;
  if (entry.type === 'event_msg') {
    if (
      kind === 'task_started' ||
      kind === 'turn_started' ||
      (typeof kind === 'string' && CODEX_TURN_END_EVENTS.has(kind))
    ) {
      return undefined;
    }
    if (previous?.isHeading || kind !== 'item_completed') return previous;
    const item = payload.item as { type?: string; parsed_cmd?: { type?: string }[] } | undefined;
    switch (item?.type) {
      case 'CommandExecution': {
        const command = Array.isArray(item.parsed_cmd) ? item.parsed_cmd.at(-1)?.type : undefined;
        const name =
          command === 'read' || command === 'search' || command === 'list_files'
            ? command
            : 'shell';
        return { title: toolActivityTitle(name), isHeading: false };
      }
      case 'FileChange':
        return { title: toolActivityTitle('edit'), isHeading: false };
      case 'McpToolCall':
        return { title: 'Using a tool', isHeading: false };
    }
  }
  if (entry.type !== 'response_item') return previous;
  if (kind === 'message' && payload.role === 'user') return undefined;
  if (kind === 'reasoning') {
    const title = activityHeading(payload.summary);
    return title ? { title, isHeading: true } : previous;
  }
  if (previous?.isHeading) return previous;
  if (kind === 'local_shell_call' || kind === 'web_search_call') {
    return { title: toolActivityTitle(kind), isHeading: false };
  }
  if (kind === 'function_call' || kind === 'custom_tool_call') {
    const name = typeof payload.name === 'string' && !payload.namespace ? payload.name : '';
    return { title: toolActivityTitle(name), isHeading: false };
  }
  return previous;
}

/**
 * Cumulative token/turn state at a byte offset. Built by scanning the prefix
 * ({@link readTokenSnapshotBeforeOffset}) OR carried forward as the end state of the previous
 * parse (the cache's opaque Codex continuation state) to skip that rescan on the next append.
 * The two are deep-equal only when the offset is a line boundary (guaranteed by the cache).
 */
export interface TokenSnapshot {
  sessionId?: string;
  childThreadIds?: string[];
  activity?: CodexActivity;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens?: number;
  prevInputTokens: number;
  prevOutputTokens: number;
  prevCacheReadTokens: number;
  tokenCountEvents: number;
  contextWindowTokens: number;
  primaryModel: string;
  modelsUsed: string[];
  lastTurnComplete: boolean;
  openTurns: number;
  basis: CodexBasis;
}

export function collectChildThread(ids: Set<string>, entry: RawRolloutLine): void {
  if (entry.type !== 'event_msg' || entry.payload?.type !== 'item_completed') return;
  const id = (entry.payload.item as { agent_thread_id?: unknown } | undefined)?.agent_thread_id;
  if (typeof id === 'string' && id.trim()) ids.add(id);
}

interface TokenTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens?: number;
}

interface Counter {
  totals: TokenTotals;
  reported: Counts;
  total: number | null;
}

export function readCounter(value: unknown, limitations?: Set<string>): Counter | undefined {
  if (!value || typeof value !== 'object') return;
  const raw = value as RawTokenUsage;
  const input = count(raw.input_tokens);
  const cacheRead = count(raw.cached_input_tokens);
  const cacheWrite = count(raw.cache_write_input_tokens);
  const output = count(raw.output_tokens);
  const total = count(raw.total_tokens);
  if (input === null && output === null && cacheRead === null && cacheWrite === null) return;
  // Codex includes cache hits in input and reasoning in output.
  const uncached = input === null ? null : input - (cacheRead ?? 0);
  const totals = {
    inputTokens: uncached ?? 0,
    outputTokens: output ?? 0,
    cacheReadTokens: cacheRead ?? 0,
    cacheCreationTokens: cacheWrite ?? 0,
  };
  if (total !== null && sumTokenTotals(totals) !== total)
    limitations?.add(EXTRACT_LIMITATIONS.codexTotalMismatch);
  return { totals, reported: { input: uncached, output, cacheRead, cacheWrite }, total };
}

export const zeroTokens = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
};

export function interval(
  previous: TokenTotals,
  current: TokenTotals,
): { delta: TokenTotals; reset: boolean } {
  const delta = {
    inputTokens: current.inputTokens - previous.inputTokens,
    outputTokens: current.outputTokens - previous.outputTokens,
    cacheReadTokens: current.cacheReadTokens - previous.cacheReadTokens,
    cacheCreationTokens: (current.cacheCreationTokens ?? 0) - (previous.cacheCreationTokens ?? 0),
  };
  // A reset starts a new cumulative series. Keep earlier intervals intact.
  const reset = Object.values(delta).some((n) => n < 0);
  return { delta: reset ? current : delta, reset };
}

/** A point of the cumulative counter: the running sum of all counted intervals. */
export type CodexPosition = Record<'input' | 'output' | 'cacheRead' | 'cacheWrite', number>;

interface CodexRecord {
  id: string;
  model: string;
  reported: Counts;
  totals: TokenTotals;
  /** `total_tokens`, else the sum of the parts. */
  total: number;
  at: string | null;
}

/**
 * One counted interval, with the records and responses written since the previous counted
 * `token_count`. Records after the last one belong to no step until their counter arrives.
 */
export interface CodexStep {
  /** The running sum after this interval. */
  sum: CodexPosition;
  /** The interval under its turn context, or under no model when it is ambiguous. */
  row: ModelUsage;
  records: CodexRecord[];
  responses: string[];
  incomplete: boolean;
  reset: boolean;
  /** `total_tokens` of this counter. */
  total: number | null;
}

export interface CodexUsage extends UsageExtract {
  sessionId?: string;
  childThreadIds?: string[];
  continuity: CodexStep[];
}

export const zeroPosition: CodexPosition = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export function codexEndPosition(steps: CodexStep[]): CodexPosition {
  return steps.at(-1)?.sum ?? zeroPosition;
}

/** The summed token totals of `records`, and the sum of their `total`. */
function sumRecords(records: Iterable<CodexRecord>): { sum: CodexPosition; total: number } {
  const sum = { ...zeroPosition };
  let total = 0;
  for (const record of records) {
    sum.input += record.totals.inputTokens;
    sum.output += record.totals.outputTokens;
    sum.cacheRead += record.totals.cacheReadTokens;
    sum.cacheWrite += record.totals.cacheCreationTokens ?? 0;
    total += record.total;
  }
  return { sum, total };
}

/** The usage record of `entry`, or null when it is incomplete. */
function readRecord(entry: RawRolloutLine, limitations?: Set<string>): CodexRecord | null {
  const payload = entry.payload ?? {};
  const counter = readCounter(payload.usage, limitations);
  const { response_id: id, model } = payload;
  if (
    !counter ||
    typeof id !== 'string' ||
    !id ||
    typeof model !== 'string' ||
    !model ||
    counter.reported.input === null ||
    counter.reported.output === null
  ) {
    return null;
  }
  return {
    id,
    model,
    reported: counter.reported,
    totals: counter.totals,
    total: counter.total ?? sumTokenTotals(counter.totals),
    at: usageTime(entry.timestamp),
  };
}

type RecordedResponse = Pick<CodexRecord, 'model' | 'totals' | 'total'>;

/**
 * The responses of a rollout in file order, null for one with no record yet. It only grows, and
 * the parses of one lineage share it. So an append neither copies nor reads earlier responses.
 */
interface ResponseLog {
  entries: { id: string; record: RecordedResponse | null }[];
  latest: Map<string, RecordedResponse | null>;
}

/**
 * What decides the model split of a rollout up to one point. Each parse carries it to the next
 * one, so all but `responses` has a size that does not depend on the history.
 */
export interface CodexBasis {
  /** The last counter, with its `total_tokens`. */
  counter: Pick<Counter, 'totals' | 'total'> | null;
  /** The selected model; empty until a turn context names one. */
  model: string;
  /** The counted intervals by selected model. */
  intervals: Map<string, TokenTotals>;
  /** The last record of each response, summed by its model. */
  recorded: Map<string, TokenTotals>;
  /** The sum of `total` of the same records. */
  recordedTotal: number;
  recordCount: number;
  /** The number of responses that have no record yet. */
  unrecorded: number;
  responses: ResponseLog;
  /** The entries of `responses` that belong to this point. A later parse can add more. */
  responseCount: number;
  /** After a counter reset or an incomplete record, the records can never reconcile again. */
  ruledOut: boolean;
}

const noRecords = () => ({
  recorded: new Map<string, TokenTotals>(),
  recordedTotal: 0,
  recordCount: 0,
  unrecorded: 0,
  responses: { entries: [], latest: new Map() },
  responseCount: 0,
});

function emptyBasis(): CodexBasis {
  return { counter: null, model: '', intervals: new Map(), ...noRecords(), ruledOut: false };
}

/** An independent state: a stored baseline can start more than one parse. */
function continueBasis(basis: CodexBasis): CodexBasis {
  return { ...basis, intervals: new Map(basis.intervals), recorded: new Map(basis.recorded) };
}

function ruleOutRecords(basis: CodexBasis): void {
  Object.assign(basis, noRecords(), { ruledOut: true });
}

/** Adds a response, or replaces its record. A response without a record changes no known one. */
function addResponse(basis: CodexBasis, id: string, record: RecordedResponse | null): void {
  if (basis.responses.entries.length !== basis.responseCount) {
    // Another parse continued from the same point, so this one needs its own log.
    const entries = basis.responses.entries.slice(0, basis.responseCount);
    basis.responses = { entries, latest: new Map(entries.map((e) => [e.id, e.record])) };
  }
  const { entries, latest } = basis.responses;
  const previous = latest.get(id);
  if (!record && previous !== undefined) return;
  if (previous) {
    addTokens(basis.recorded, previous.model, previous.totals, -1);
    basis.recordedTotal -= previous.total;
    basis.recordCount--;
  } else if (previous === null) {
    basis.unrecorded--;
  }
  if (record) {
    addTokens(basis.recorded, record.model, record.totals);
    basis.recordedTotal += record.total;
    basis.recordCount++;
  } else {
    basis.unrecorded++;
  }
  entries.push({ id, record });
  latest.set(id, record);
  basis.responseCount = entries.length;
}

function addTokens(
  rows: Map<string, TokenTotals>,
  model: string,
  add: TokenTotals,
  sign: 1 | -1 = 1,
): void {
  const row = rows.get(model) ?? zeroTokens;
  rows.set(model, {
    inputTokens: row.inputTokens + sign * add.inputTokens,
    outputTokens: row.outputTokens + sign * add.outputTokens,
    cacheReadTokens: row.cacheReadTokens + sign * add.cacheReadTokens,
    cacheCreationTokens: (row.cacheCreationTokens ?? 0) + sign * (add.cacheCreationTokens ?? 0),
  });
}

function addToBasis(basis: CodexBasis, entry: RawRolloutLine): void {
  const { type, payload } = entry;
  if (!payload) return;
  if (type === 'turn_context') {
    if (typeof payload.model !== 'string' || !payload.model) return;
    const unnamed = basis.intervals.get('');
    if (unnamed) {
      basis.intervals.delete('');
      addTokens(basis.intervals, payload.model, unnamed);
    }
    basis.model = payload.model;
  } else if (type === 'response_item') {
    const id = payload.response_id;
    if (!basis.ruledOut && typeof id === 'string') addResponse(basis, id, null);
  } else if (type === 'token_usage_record') {
    if (basis.ruledOut) return;
    const record = readRecord(entry);
    if (!record) return ruleOutRecords(basis);
    const { id, model, totals, total } = record;
    addResponse(basis, id, { model, totals, total });
  } else if (type === 'event_msg' && payload.type === 'token_count') {
    const info = payload.info as { total_token_usage?: unknown } | undefined;
    const next = readCounter(info?.total_token_usage);
    if (!next) return;
    const { delta, reset } = interval(basis.counter?.totals ?? zeroTokens, next.totals);
    if (reset) ruleOutRecords(basis);
    addTokens(basis.intervals, basis.model, delta);
    basis.counter = { totals: next.totals, total: next.total };
  }
}

/** Whether the records cover the whole counter of the file up to this point. */
function recordsReconcile(basis: CodexBasis): boolean {
  const { counter, recorded, recordedTotal, recordCount, unrecorded, ruledOut } = basis;
  if (!counter || ruledOut || !recordCount || unrecorded) return false;
  const rows = [...recorded.values()];
  const matches = (kind: keyof TokenTotals) =>
    rows.reduce((sum, row) => sum + (row[kind] ?? 0), 0) === (counter.totals[kind] ?? 0);
  return (
    matches('inputTokens') &&
    matches('outputTokens') &&
    matches('cacheReadTokens') &&
    matches('cacheCreationTokens') &&
    (counter.total === null || counter.total === recordedTotal)
  );
}

/** The tokens of each model: by the records when they reconcile, else by the intervals. */
function tokensByModel(basis: CodexBasis): Map<string, TokenTotals> {
  return recordsReconcile(basis) ? basis.recorded : basis.intervals;
}

/**
 * The cost at `end` minus the cost at `start`, from the token growth of each model. It is
 * negative when tokens move to a cheaper model.
 */
function costBetween(start: CodexBasis, end: CodexBasis, pricing: PricingServiceInterface): number {
  const before = tokensByModel(start);
  const after = tokensByModel(end);
  let costUsd = 0;
  for (const model of new Set([...after.keys(), ...before.keys()])) {
    if (!model) continue;
    const from = before.get(model) ?? zeroTokens;
    const to = after.get(model) ?? zeroTokens;
    const growth = (kind: keyof TokenTotals) =>
      Math.max(0, to[kind] ?? 0) - Math.max(0, from[kind] ?? 0);
    const kinds = [
      growth('inputTokens'),
      growth('outputTokens'),
      growth('cacheReadTokens'),
      growth('cacheCreationTokens'),
    ];
    for (const sign of [1, -1]) {
      const [input, output, cacheRead, cacheWrite] = kinds.map((n) => Math.max(0, n * sign));
      if (!(input || output || cacheRead || cacheWrite)) continue;
      costUsd += sign * pricing.calculateMessageCost(model, input, output, cacheRead, cacheWrite);
    }
  }
  return costUsd;
}

/** The interval rows of `steps`, folded by model. */
function intervalRows(steps: CodexStep[]): ModelUsage[] {
  const rows = new Map<string, ModelUsage>();
  for (const { row } of steps)
    addUsage(rows, row.model, 'turn_context', row, row.lastSeenAt, false);
  return [...rows.values()];
}

/**
 * The usage counted after `position`, or null when no point of the file has that running sum.
 * The suffix starts at the first matching point and takes one basis: per-response records when
 * they reconcile with its counter growth, else the interval rows.
 */
export function codexUsageAfter(
  steps: CodexStep[],
  position: CodexPosition | null,
): { models: ModelUsage[]; unallocated: boolean } | null {
  const at = position ?? zeroPosition;
  const same = (sum: CodexPosition) => TOKEN_KINDS.every((key) => sum[key] === at[key]);
  const zero = same(zeroPosition);
  const boundary = zero ? -1 : steps.findIndex((step) => same(step.sum));
  if (!zero && boundary < 0) return null;
  const suffix = steps.slice(boundary + 1);
  const records = new Map(suffix.flatMap((step) => step.records.map((r) => [r.id, r] as const)));
  const end = codexEndPosition(steps);
  const { sum, total } = sumRecords(records.values());
  const first = boundary < 0 ? 0 : steps[boundary].total;
  const last = suffix.at(-1)?.total ?? null;
  if (
    suffix.length &&
    suffix.every((step) => !step.reset && !step.incomplete) &&
    suffix.every((step) => step.responses.every((id) => records.has(id))) &&
    TOKEN_KINDS.every((key) => sum[key] === end[key] - at[key]) &&
    (last === null || first === null || last - first === total)
  ) {
    const requests = new Map<string, ModelUsage>();
    for (const { model, reported, at: seen } of records.values())
      addUsage(requests, model, 'request', reported, seen, true);
    return { models: [...requests.values()], unallocated: false };
  }
  const models = intervalRows(suffix);
  return { models, unallocated: models.some((row) => !row.model) };
}

export function extractCodexUsage(jsonl: string): CodexUsage {
  let sessionId: string | undefined;
  const childThreadIds = new Set<string>();
  const limitations = new Set<string>();
  const records = new Map<string, CodexRecord>();
  const basis = emptyBasis();
  const steps: CodexStep[] = [];
  const running = { ...zeroPosition };
  let pending: Pick<CodexStep, 'records' | 'responses' | 'incomplete'> = {
    records: [],
    responses: [],
    incomplete: false,
  };
  let endpoint: Counter | undefined;
  let context = '';
  let contexts = 0;
  let calls = false;
  let recorded = false;
  let unreadable = false;
  const entries = usageRecords(jsonl) as RawRolloutLine[] | null;
  if (!entries) return { ...failedUsage(), continuity: [] };
  const fork = entries.some(
    ({ type, payload }) =>
      type === 'session_meta' && (payload?.history_base != null || payload?.forked_from_id != null),
  );
  for (const entry of entries) {
    const payload = entry.payload;
    if (!payload) continue;
    addToBasis(basis, entry);
    if (entry.type === 'session_meta' && typeof payload.id === 'string') sessionId ??= payload.id;
    collectChildThread(childThreadIds, entry);
    if (entry.type === 'turn_context') {
      context = typeof payload.model === 'string' ? payload.model : '';
      contexts++;
    }
    calls ||= entry.type === 'turn_context' || entry.type === 'response_item';
    const id = payload.response_id;
    if (entry.type === 'response_item' && typeof id === 'string') pending.responses.push(id);
    if (entry.type === 'token_usage_record') {
      recorded = true;
      const record = readRecord(entry, limitations);
      if (record) {
        records.set(record.id, record);
        pending.records.push(record);
      } else {
        pending.incomplete = true;
      }
    }
    if (entry.type !== 'event_msg' || payload.type !== 'token_count') continue;
    const info = payload.info as { total_token_usage?: unknown } | undefined;
    const next = readCounter(info?.total_token_usage, limitations);
    if (!next) {
      unreadable ||= info?.total_token_usage != null;
      continue;
    }
    const { delta, reset } = interval(endpoint?.totals ?? zeroTokens, next.totals);
    const ambiguous = reset || (!endpoint && fork) || contexts > 1 || !context;
    endpoint = next;
    contexts = 0;
    if (!reset && !Object.values(delta).some(Boolean)) continue;
    if (ambiguous) limitations.add(EXTRACT_LIMITATIONS.codexIntervalUnallocated);
    const { reported } = next;
    const counts = {
      input: reported.input === null ? null : delta.inputTokens,
      output: reported.output === null ? null : delta.outputTokens,
      cacheRead: reported.cacheRead === null ? null : delta.cacheReadTokens,
      cacheWrite: reported.cacheWrite === null ? null : (delta.cacheCreationTokens ?? 0),
    };
    const model = ambiguous ? '' : context;
    const at = usageTime(entry.timestamp);
    const row = new Map<string, ModelUsage>();
    addUsage(row, model, 'turn_context', counts, at, false);
    running.input += delta.inputTokens;
    running.output += delta.outputTokens;
    running.cacheRead += delta.cacheReadTokens;
    running.cacheWrite += delta.cacheCreationTokens ?? 0;
    steps.push({ ...pending, sum: { ...running }, row: row.get(model)!, reset, total: next.total });
    pending = { records: [], responses: [], incomplete: false };
  }
  const links = childThreadIds.size ? { sessionId, childThreadIds: [...childThreadIds] } : {};
  if (!endpoint) {
    // Usage written before its first counter, or a counter that cannot be read, is not verified.
    if (recorded || unreadable) return { ...failedUsage(), continuity: [] };
    return {
      ok: true,
      models: [],
      limitations: calls || childThreadIds.size ? [EXTRACT_LIMITATIONS.ownUsagePending] : [],
      ...links,
      continuity: [],
    };
  }

  // Mixed rollouts must use a single basis, including any prefix without records.
  if (recordsReconcile(basis)) {
    const requests = new Map<string, ModelUsage>();
    for (const { model, reported, at } of records.values())
      addUsage(requests, model, 'request', reported, at, true);
    limitations.delete(EXTRACT_LIMITATIONS.codexIntervalUnallocated);
    return {
      ok: true,
      models: [...requests.values()],
      limitations: [...limitations],
      ...links,
      continuity: steps,
    };
  }
  return {
    ok: true,
    models: intervalRows(steps),
    limitations: [...limitations],
    ...links,
    continuity: steps,
  };
}

interface ActiveTurnState {
  startSnapshot: TokenTotals;
  lastAssistantMsgIndex: number;
}

function sumTokenTotals(snapshot: TokenTotals): number {
  return snapshot.inputTokens + snapshot.outputTokens + snapshot.cacheReadTokens;
}

// ---------------------------------------------------------------------------
// Parse result
// ---------------------------------------------------------------------------

export interface CodexParseResult {
  messages: UnifiedMessage[];
  metrics: UnifiedMetrics;
  bytesRead: number;
  sessionId?: string;
  warnings?: string[];
  /**
   * Cumulative token/turn state at `bytesRead` — the cache carries this back in as
   * {@link CodexParseOptions.baseline} on the next append so the prefix is not rescanned.
   */
  endTokenSnapshot: TokenSnapshot;
  /**
   * Metrics-only lane seed extras (populated regardless of `retainMessages`). `tail` and the
   * timestamps are absent when the parse produced no messages. `visibleContextTokensMerge` is
   * the MERGE-term visible-context sum (content after the last compact-summary message,
   * excluding it), which the incremental merge uses in place of `metrics.visibleContextTokens`.
   */
  tail?: TailDescriptor;
  firstMessageTimestamp?: number;
  lastMessageTimestamp?: number;
  visibleContextTokensMerge: number;
  recentSteps?: TurnStep[];
}

// ---------------------------------------------------------------------------
// Parser options
// ---------------------------------------------------------------------------

export interface CodexParseOptions {
  maxMessages?: number;
  byteOffset?: number;
  /** Exclusive upper byte bound; an unterminated final line inside it is held back. */
  endByteOffset?: number;
  includeToolCalls?: boolean;
  pricingService?: PricingServiceInterface;
  /** Metrics-only scan: preserve turn state without retaining the full message array. */
  retainMessages?: boolean;
  /**
   * Cumulative token/turn state at `byteOffset` from the previous parse. When present with
   * `byteOffset > 0`, the parser uses it directly instead of rescanning the prefix.
   */
  baseline?: TokenSnapshot;
}

// ---------------------------------------------------------------------------
// Internal accumulator for coalescing assistant content
// ---------------------------------------------------------------------------

interface AssistantBuffer {
  timestamp: Date;
  content: UnifiedContentBlock[];
  toolCalls: UnifiedToolCall[];
  /**
   * Tool results folded into the OPEN turn while it is still accumulating across rounds.
   * A sequential N-round tool turn coalesces into ONE assistant message, so results land
   * here (not on a per-round flushed message) and are emitted with the buffer at flush.
   */
  toolResults: UnifiedToolResult[];
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

export async function parseCodexJsonl(
  filePath: string,
  options?: CodexParseOptions,
): Promise<CodexParseResult> {
  const byteOffset = options?.byteOffset ?? 0;
  const endByteOffset = options?.endByteOffset;
  const maxMessages = options?.maxMessages;
  const includeToolCalls = options?.includeToolCalls ?? true;
  const pricing = options?.pricingService;
  const retainMessages = options?.retainMessages ?? true;
  const baseline = options?.baseline;

  const messages: UnifiedMessage[] = [];
  let messageIndex = 0;
  let messageCount = 0;
  let lastMessageId: string | null = null;

  // For incremental parses, establish baseline cumulative totals before byteOffset. A carried
  // baseline (the previous parse's end state) is used verbatim, skipping the prefix rescan;
  // otherwise the prefix is scanned once (the first append after each full parse).
  const baselineSnapshot: TokenSnapshot =
    byteOffset > 0
      ? (baseline ?? (await readTokenSnapshotBeforeOffset(filePath, byteOffset)))
      : {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          prevInputTokens: 0,
          prevOutputTokens: 0,
          prevCacheReadTokens: 0,
          tokenCountEvents: 0,
          contextWindowTokens: 200_000,
          primaryModel: '',
          modelsUsed: [],
          lastTurnComplete: true,
          openTurns: 0,
          basis: emptyBasis(),
        };
  const basis = continueBasis(baselineSnapshot.basis);

  let activity = baselineSnapshot.activity;

  // Session metadata
  let sessionId = baselineSnapshot.sessionId;
  const childThreadIds = new Set(baselineSnapshot.childThreadIds);

  // Model tracking
  let primaryModel = baselineSnapshot.primaryModel;
  const modelsSet = new Set<string>(baselineSnapshot.modelsUsed);

  // Token accumulators (from cumulative token_count events)
  let deltaInput = 0;
  let deltaOutput = 0;
  let deltaCacheRead = 0;
  let totalCacheCreation = 0;
  let prevTokenSnapshot: TokenTotals = {
    inputTokens: baselineSnapshot.prevInputTokens,
    outputTokens: baselineSnapshot.prevOutputTokens,
    cacheReadTokens: baselineSnapshot.prevCacheReadTokens,
  };
  let currentTokenSnapshot: TokenTotals = {
    inputTokens: baselineSnapshot.inputTokens,
    outputTokens: baselineSnapshot.outputTokens,
    cacheReadTokens: baselineSnapshot.cacheReadTokens,
    cacheCreationTokens: baselineSnapshot.cacheCreationTokens ?? 0,
  };
  let tokenCountEvents = baselineSnapshot.tokenCountEvents;
  let sliceTokenCountEvents = 0;
  let contextWindowTokens = baselineSnapshot.contextWindowTokens;

  // Timestamp tracking
  let firstTimestamp: Date | undefined;
  let lastTimestamp: Date | undefined;

  // Ongoing detection
  let lastTurnComplete = baselineSnapshot.lastTurnComplete;
  let openTurns = baselineSnapshot.openTurns;
  // Incremental split-turn limitation: if assistant content is before byteOffset and only
  // token_count/turn_complete lands in the delta slice, per-group usage may show 0 until
  // the next full reparse. Session-level metrics remain correct.
  const turnStack: ActiveTurnState[] = [];
  // Seed turn state for incremental parses where a turn started before byteOffset.
  // Without this, assistant messages in the slice have no turn context and receive
  // no usage attribution until the next full reparse.
  if (byteOffset > 0 && baselineSnapshot.openTurns > 0) {
    for (let i = 0; i < baselineSnapshot.openTurns; i++) {
      turnStack.push({
        startSnapshot: { ...currentTokenSnapshot },
        lastAssistantMsgIndex: -1,
      });
    }
  }

  // Compaction tracking
  let compactionCount = 0;
  const phases: PhaseTokenBreakdown[] = [];

  // Assistant buffer for coalescing consecutive assistant items
  let assistantBuffer: AssistantBuffer | null = null;

  // Reference to the most recently flushed assistant message. Tool results are
  // folded INTO this message (matching Claude/OpenCode turn semantics) so that
  // metrics.messageCount counts conversational turns, not per-result messages.
  let lastAssistantMessage: UnifiedMessage | null = null;

  // Pending tool results (function_call_output items to fold into the assistant turn)
  let pendingToolResults: UnifiedToolResult[] = [];
  let pendingToolResultContent: UnifiedContentBlock[] = [];

  // Byte tracking
  let bytesRead = byteOffset;

  // Cost
  let costUsd = 0;
  let visibleContextTokens = 0;
  // MERGE-term visible sum (mirrors estimateVisibleFromMessages): mirrors every add to
  // `visibleContextTokens` EXCEPT the compact-summary message's own tokens, and resets only at
  // a `compacted` summary message — NOT at a `context_compacted` event, which pushes no message
  // and so is invisible to estimateVisibleFromMessages. This is the value the lane carries.
  let visibleContextTokensMerge = 0;

  // Metrics-only lane seed: the POSITIONAL first message timestamp and the last pushed message
  // (its descriptor + timestamp), tracked in pushMessage even when messages are not retained.
  let firstMessageTimestamp: Date | undefined;
  let lastMessage: UnifiedMessage | undefined;
  let recentSteps: TurnStep[] | undefined = retainMessages ? undefined : [];

  // Warning accumulation
  let oversizedLineCount = 0;

  // Bounded read: stream only whole lines within [byteOffset, endByteOffset). streamEnd is
  // the last newline boundary in that window; an unterminated final line is excluded and
  // bytesRead stays on its start. When the window has no complete line, skip the stream
  // entirely (an empty range would make createReadStream throw).
  const streamEnd =
    endByteOffset === undefined
      ? undefined
      : await lastCompleteLineEnd(filePath, byteOffset, endByteOffset);
  const stream =
    streamEnd !== undefined && streamEnd <= byteOffset
      ? null
      : fs.createReadStream(filePath, {
          start: byteOffset,
          ...(streamEnd === undefined ? {} : { end: streamEnd - 1 }),
          encoding: 'utf8',
        });

  const rl =
    stream === null ? null : readline.createInterface({ input: stream, crlfDelay: Infinity });

  function pushMessage(message: UnifiedMessage): void {
    messageCount++;
    lastMessageId = message.id;
    if (retainMessages) messages.push(message);
    // Every assistant buffer reaches here when it flushes, so this sees each tool call once.
    if (recentSteps) recentSteps = applyTurnSteps(recentSteps, [message], 'codex');
    // Lane seed: first/last POSITIONAL message. Later tool-result folds mutate this object in
    // place (content grows) but never change its timestamp, so the descriptor stays valid.
    if (!firstMessageTimestamp) firstMessageTimestamp = message.timestamp;
    lastMessage = message;
  }

  /** Count ordinary content in BOTH visible sums (the compact-summary message is handled apart). */
  function addVisibleContent(content: UnifiedMessage['content']): void {
    const tokens = estimateMessageTokens(content);
    visibleContextTokens += tokens;
    visibleContextTokensMerge += tokens;
  }

  function flushAssistantBuffer(): void {
    if (!assistantBuffer) return;
    if (
      assistantBuffer.content.length === 0 &&
      assistantBuffer.toolCalls.length === 0 &&
      assistantBuffer.toolResults.length === 0
    ) {
      assistantBuffer = null;
      return;
    }

    const msg: UnifiedMessage = {
      id: `codex-msg-${messageIndex++}`,
      parentId: lastMessageId,
      role: 'assistant',
      timestamp: assistantBuffer.timestamp,
      content: assistantBuffer.content,
      model: primaryModel || undefined,
      toolCalls: assistantBuffer.toolCalls,
      toolResults: assistantBuffer.toolResults,
      isMeta: false,
      isSidechain: false,
    };

    pushMessage(msg);
    lastAssistantMessage = msg;
    if (turnStack.length > 0) {
      turnStack[turnStack.length - 1].lastAssistantMsgIndex = retainMessages
        ? messages.length - 1
        : -1;
    }
    addVisibleContent(msg.content);
    assistantBuffer = null;
  }

  function flushPendingToolResults(ts: Date): void {
    if (pendingToolResults.length === 0) return;

    // Fold tool results into the assistant turn so metrics.messageCount counts
    // conversational turns (cross-provider invariant — Claude/OpenCode do the same).
    // PREFER the still-OPEN assistant buffer: a sequential tool turn coalesces across
    // rounds into ONE assistant, and the results must land on that buffer (the next item's
    // flushPendingToolResults fires mid-turn while the buffer is still open — folding into
    // a null lastAssistantMessage here would synthesize a phantom user message and lose
    // ordering). Fall back to the last flushed assistant for a trailing result at a turn
    // boundary; only synthesize a user-role message when neither exists.
    if (assistantBuffer) {
      assistantBuffer.content.push(...pendingToolResultContent);
      assistantBuffer.toolResults.push(...pendingToolResults);
      // No token accounting here: the buffer is still OPEN, so flushAssistantBuffer will
      // count the WHOLE coalesced content (estimateMessageTokens(msg.content)) — which now
      // includes these tool-result blocks — when it flushes. Counting here too would
      // double-count the tool-result tokens in visibleContextTokens.
    } else if (lastAssistantMessage) {
      lastAssistantMessage.content.push(...pendingToolResultContent);
      lastAssistantMessage.toolResults.push(...pendingToolResults);
      // The fold target was ALREADY flushed (its content counted at flush time), so the
      // newly-appended tool-result blocks must be counted now or they go untracked.
      addVisibleContent(pendingToolResultContent);
    } else {
      // Edge case: tool results with no preceding assistant (malformed transcript or an
      // incremental slice that started mid-turn). Preserve the data in a fallback
      // user-role message so it still renders.
      const msg: UnifiedMessage = {
        id: `codex-msg-${messageIndex++}`,
        parentId: lastMessageId,
        role: 'user',
        timestamp: ts,
        content: pendingToolResultContent,
        toolCalls: [],
        toolResults: pendingToolResults,
        isMeta: true,
        isSidechain: false,
      };

      pushMessage(msg);
      addVisibleContent(msg.content);
    }

    pendingToolResults = [];
    pendingToolResultContent = [];
  }

  function ensureAssistantBuffer(ts: Date): AssistantBuffer {
    if (!assistantBuffer) {
      assistantBuffer = { timestamp: ts, content: [], toolCalls: [], toolResults: [] };
    }
    return assistantBuffer;
  }

  function addToolCall(buffer: AssistantBuffer, call: UnifiedToolCall): void {
    buffer.content.push({
      type: 'tool_call',
      toolCallId: call.id,
      toolName: call.name,
      input: call.input,
    });
    buffer.toolCalls.push(call);
  }

  function trackTimestamp(ts: Date): void {
    if (!firstTimestamp || ts < firstTimestamp) firstTimestamp = ts;
    if (!lastTimestamp || ts > lastTimestamp) lastTimestamp = ts;
  }

  function attachTurnUsage(turnState: ActiveTurnState): void {
    if (turnState.lastAssistantMsgIndex < 0) return;
    // Use prevTokenSnapshot (previous token_count event) instead of turn start snapshot.
    // Codex token_count values are cumulative across all API calls. Using the turn start
    // would give total tokens consumed across ALL API calls in the turn (e.g. 50 tool calls
    // × 50k context = 2.5M). Using the previous token_count event gives the LAST API call's
    // input tokens, which approximates the actual context size at that point.
    const usage: TokenUsage = {
      input: Math.max(0, currentTokenSnapshot.inputTokens - prevTokenSnapshot.inputTokens),
      output: Math.max(0, currentTokenSnapshot.outputTokens - prevTokenSnapshot.outputTokens),
      cacheRead: Math.max(
        0,
        currentTokenSnapshot.cacheReadTokens - prevTokenSnapshot.cacheReadTokens,
      ),
      cacheCreation: 0,
    };
    messages[turnState.lastAssistantMsgIndex].usage = usage;
  }

  try {
    for await (const line of rl ?? noLines()) {
      const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
      bytesRead += lineBytes;

      if (!line.trim()) continue;

      if (lineBytes > MAX_LINE_BYTES) {
        logger.warn(
          { filePath, lineBytes, byteOffset: bytesRead - lineBytes },
          'Skipping oversized JSONL line (>10MB)',
        );
        oversizedLineCount++;
        continue;
      }

      let entry: RawRolloutLine;
      try {
        entry = JSON.parse(line);
      } catch {
        logger.warn({ filePath }, 'Skipping malformed JSONL line');
        continue;
      }

      if (!entry.type) continue;

      activity = nextActivity(activity, entry);
      addToBasis(basis, entry);
      const ts = entry.timestamp ? new Date(entry.timestamp) : new Date();
      trackTimestamp(ts);
      const payload = entry.payload ?? {};

      switch (entry.type) {
        // -----------------------------------------------------------------
        // Session metadata (first line)
        // -----------------------------------------------------------------
        case 'session_meta': {
          if (typeof payload.id === 'string') sessionId ??= payload.id;
          break;
        }

        // -----------------------------------------------------------------
        // Turn context — model and settings
        // -----------------------------------------------------------------
        case 'turn_context': {
          const model = payload.model as string | undefined;
          if (model) {
            primaryModel = model;
            modelsSet.add(model);
          }
          break;
        }

        // -----------------------------------------------------------------
        // Response items — actual conversation data
        // -----------------------------------------------------------------
        case 'response_item': {
          const itemType = payload.type as string | undefined;
          if (!itemType) break;

          switch (itemType) {
            case 'message': {
              const role = payload.role as string | undefined;
              const contentItems = (payload.content as RawContentItem[] | undefined) ?? [];

              if (role === 'user') {
                // Flush any pending assistant buffer first
                flushAssistantBuffer();
                // Flush pending tool results before user message
                flushPendingToolResults(ts);
                // Turn boundary: a real user prompt ends the assistant turn, so a later
                // stray tool_result must not fold back into the pre-prompt assistant.
                lastAssistantMessage = null;

                const textParts = contentItems
                  .filter((c) => c.type === 'input_text' && c.text)
                  .map((c) => c.text!);

                if (textParts.length > 0) {
                  const msg: UnifiedMessage = {
                    id: `codex-msg-${messageIndex++}`,
                    parentId: lastMessageId,
                    role: 'user',
                    timestamp: ts,
                    content: [{ type: 'text', text: textParts.join('\n') }],
                    toolCalls: [],
                    toolResults: [],
                    isMeta: false,
                    isSidechain: false,
                  };
                  pushMessage(msg);
                  addVisibleContent(msg.content);
                }
              } else if (role === 'assistant') {
                // Flush pending tool results before assistant message
                flushPendingToolResults(ts);

                const buf = ensureAssistantBuffer(ts);
                const textParts = contentItems
                  .filter((c) => c.type === 'output_text' && c.text)
                  .map((c) => c.text!);

                if (textParts.length > 0) {
                  buf.content.push({ type: 'text', text: textParts.join('\n') });
                }
              }
              // Skip developer/system role messages
              break;
            }

            case 'reasoning': {
              flushPendingToolResults(ts);
              const buf = ensureAssistantBuffer(ts);
              const summaryItems: RawContentItem[] = Array.isArray(payload.summary)
                ? payload.summary
                : [];
              const thinkingText = summaryItems
                .filter((s) => s?.type === 'summary_text' && typeof s.text === 'string' && s.text)
                .map((s) => s.text!)
                .join('\n');

              if (thinkingText) {
                buf.content.push({ type: 'thinking', thinking: thinkingText });
              }
              break;
            }

            case 'function_call': {
              if (!includeToolCalls) break;
              flushPendingToolResults(ts);
              const buf = ensureAssistantBuffer(ts);
              const callId = payload.call_id as string | undefined;
              const name = payload.name as string | undefined;
              let input: Record<string, unknown> = {};
              try {
                const args = payload.arguments as string | undefined;
                if (args) input = JSON.parse(args);
              } catch {
                input = { raw: payload.arguments };
              }

              if (callId && name) {
                const namespace = payload.namespace;
                addToolCall(buf, {
                  id: callId,
                  name,
                  ...(typeof namespace === 'string' ? { namespace } : {}),
                  input,
                  isTask: false,
                });
              }
              break;
            }

            case 'local_shell_call': {
              if (!includeToolCalls) break;
              flushPendingToolResults(ts);
              const buf = ensureAssistantBuffer(ts);
              const callId = payload.call_id as string | undefined;
              const action = payload.action as Record<string, unknown> | undefined;
              const command = action?.command;
              const cmdStr = Array.isArray(command) ? command.join(' ') : String(command ?? '');
              const name = 'shell';
              const input = { command: cmdStr };

              if (callId) {
                addToolCall(buf, { id: callId, name, input, isTask: false });
              }
              break;
            }

            case 'function_call_output': {
              if (!includeToolCalls) break;

              // Do NOT flush here — the assistant buffer must keep accumulating so a
              // sequential N-round tool turn coalesces into ONE assistant message. The
              // result is queued in `pending` and folded onto the OPEN buffer (after its
              // tool_call) by the next item's flushPendingToolResults / at the turn boundary.
              const callId = payload.call_id as string | undefined;
              const output = (payload.output as string) ?? '';

              if (callId) {
                pendingToolResultContent.push({
                  type: 'tool_result',
                  toolCallId: callId,
                  content: output,
                  isError: false,
                });
                pendingToolResults.push({
                  toolCallId: callId,
                  content: output,
                  isError: false,
                });
              }
              break;
            }

            // Custom and web tools affect presence only. Keep their inputs out of messages.
            default:
              break;
          }
          break;
        }

        // -----------------------------------------------------------------
        // Event messages
        // -----------------------------------------------------------------
        case 'event_msg': {
          collectChildThread(childThreadIds, entry);
          const eventType = payload.type as string | undefined;
          if (!eventType) break;

          switch (eventType) {
            case 'task_started':
            case 'turn_started': {
              openTurns++;
              lastTurnComplete = false;
              turnStack.push({
                startSnapshot: { ...currentTokenSnapshot },
                lastAssistantMsgIndex: -1,
              });
              break;
            }

            // The cases are CODEX_TURN_END_EVENTS; the prefix scan reads the same set.
            case 'task_complete':
            case 'turn_complete':
            case 'turn_aborted': {
              // Flush remaining assistant buffer at turn end (the trailing tool_result, if
              // any, folds onto the just-flushed assistant via lastAssistantMessage).
              flushAssistantBuffer();
              flushPendingToolResults(ts);
              if (turnStack.length > 0) {
                attachTurnUsage(turnStack.pop()!);
              }
              // Turn boundary: end the assistant turn so the next turn's content starts a
              // fresh coalesced message.
              lastAssistantMessage = null;
              openTurns = Math.max(0, openTurns - 1);
              if (openTurns === 0) lastTurnComplete = true;
              break;
            }

            case 'token_count': {
              const info = payload.info as Record<string, unknown> | undefined;
              if (info) {
                const next = readCounter(info.total_token_usage);
                if (next) {
                  const { delta, reset } = interval(currentTokenSnapshot, next.totals);
                  deltaInput += delta.inputTokens;
                  deltaOutput += delta.outputTokens;
                  deltaCacheRead += delta.cacheReadTokens;
                  totalCacheCreation += delta.cacheCreationTokens ?? 0;
                  prevTokenSnapshot = reset ? zeroTokens : currentTokenSnapshot;
                  currentTokenSnapshot = next.totals;
                  tokenCountEvents++;
                  sliceTokenCountEvents++;
                }
                const ctxWindow = info.model_context_window as number | undefined;
                if (ctxWindow) contextWindowTokens = ctxWindow;
              }
              break;
            }

            case 'context_compacted': {
              flushAssistantBuffer();
              flushPendingToolResults(ts);
              lastAssistantMessage = null; // compaction is a turn boundary
              compactionCount++;
              visibleContextTokens = 0;
              break;
            }

            // Other events — skip
            default:
              break;
          }
          break;
        }

        // -----------------------------------------------------------------
        // Compacted — context compression marker
        // -----------------------------------------------------------------
        case 'compacted': {
          flushAssistantBuffer();
          flushPendingToolResults(ts);
          lastAssistantMessage = null; // compaction is a turn boundary
          compactionCount++;
          visibleContextTokens = 0;
          // A `compacted` marker pushes an isCompactSummary message, so the merge meaning resets
          // here too (and, unlike `context_compacted`, this is visible to estimateVisibleFromMessages).
          visibleContextTokensMerge = 0;

          const compactionText = (payload.message as string) ?? 'Context compacted';
          const msg: UnifiedMessage = {
            id: `codex-msg-${messageIndex++}`,
            parentId: lastMessageId,
            role: 'user',
            timestamp: ts,
            content: [{ type: 'text', text: compactionText }],
            toolCalls: [],
            toolResults: [],
            isMeta: true,
            isSidechain: false,
            isCompactSummary: true,
          };
          pushMessage(msg);
          visibleContextTokens += estimateMessageTokens(msg.content);
          break;
        }

        // Skip unknown types gracefully
        default:
          logger.debug({ type: entry.type }, 'Skipping unknown Codex rollout line type');
          break;
      }

      // Check max messages limit
      if (maxMessages && messageCount >= maxMessages) break;
    }
  } finally {
    rl?.close();
    stream?.destroy();
  }

  // Flush any remaining buffers
  flushAssistantBuffer();
  flushPendingToolResults(lastTimestamp ?? new Date());
  while (turnStack.length > 0) {
    attachTurnUsage(turnStack.pop()!);
  }

  // Cost calculation
  if (pricing) costUsd = costBetween(baselineSnapshot.basis, basis, pricing);

  // Duration
  const durationMs =
    firstTimestamp && lastTimestamp ? lastTimestamp.getTime() - firstTimestamp.getTime() : 0;

  // Ongoing detection
  const isOngoing = !lastTurnComplete;

  // Phase breakdowns (simplified — Codex doesn't provide per-phase data like Claude)
  if (phases.length === 0) {
    phases.push({
      phaseNumber: 1,
      contribution: deltaInput + deltaCacheRead,
      peakTokens: deltaInput + deltaCacheRead,
    });
  }

  const totalTokens = deltaInput + deltaOutput + deltaCacheRead + totalCacheCreation;
  let totalContextTokens = 0;
  if (sliceTokenCountEvents >= 1 && tokenCountEvents > 0) {
    totalContextTokens = Math.max(
      0,
      sumTokenTotals(currentTokenSnapshot) - sumTokenTotals(prevTokenSnapshot),
    );
  }
  const totalContextConsumption = phases.reduce((sum, p) => sum + p.contribution, 0);
  const modelsUsed = modelsSet.size > 1 ? Array.from(modelsSet) : undefined;

  const metrics: UnifiedMetrics = {
    inputTokens: deltaInput,
    outputTokens: deltaOutput,
    cacheReadTokens: deltaCacheRead,
    cacheCreationTokens: totalCacheCreation,
    totalTokens,
    totalContextConsumption,
    compactionCount,
    phaseBreakdowns: phases,
    visibleContextTokens,
    totalContextTokens,
    contextWindowTokens,
    costUsd,
    primaryModel,
    modelsUsed,
    durationMs,
    messageCount,
    isOngoing,
  };

  const warnings: string[] = [];
  if (oversizedLineCount > 0) {
    warnings.push(
      `Skipped ${oversizedLineCount} oversized line${oversizedLineCount > 1 ? 's' : ''} (>10MB each)`,
    );
  }

  // End-of-parse cumulative state, deep-equal to readTokenSnapshotBeforeOffset(bytesRead) for a
  // line-boundary offset. Carried forward as the next append's baseline.
  const endTokenSnapshot: TokenSnapshot = {
    sessionId,
    childThreadIds: [...childThreadIds],
    activity,
    ...currentTokenSnapshot,
    prevInputTokens: prevTokenSnapshot.inputTokens,
    prevOutputTokens: prevTokenSnapshot.outputTokens,
    prevCacheReadTokens: prevTokenSnapshot.cacheReadTokens,
    tokenCountEvents,
    contextWindowTokens,
    primaryModel,
    modelsUsed: Array.from(modelsSet),
    lastTurnComplete,
    openTurns,
    basis,
  };

  const tail: TailDescriptor | undefined = lastMessage
    ? {
        role: lastMessage.role,
        isSidechain: lastMessage.isSidechain,
        stopReason: lastMessage.stopReason ?? null,
        isCompactSummary: lastMessage.isCompactSummary ?? false,
      }
    : undefined;

  return {
    messages,
    metrics,
    bytesRead,
    sessionId,
    warnings: warnings.length > 0 ? warnings : undefined,
    endTokenSnapshot,
    tail,
    firstMessageTimestamp: firstMessageTimestamp?.getTime(),
    lastMessageTimestamp: lastMessage?.timestamp.getTime(),
    visibleContextTokensMerge,
    recentSteps,
  };
}

export async function readTokenSnapshotBeforeOffset(
  filePath: string,
  byteOffset: number,
): Promise<TokenSnapshot> {
  const snapshot: TokenSnapshot = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    prevInputTokens: 0,
    prevOutputTokens: 0,
    prevCacheReadTokens: 0,
    tokenCountEvents: 0,
    contextWindowTokens: 200_000,
    primaryModel: '',
    modelsUsed: [],
    lastTurnComplete: true,
    openTurns: 0,
    basis: emptyBasis(),
  };
  const modelsSet = new Set<string>();

  const childThreadIds = new Set<string>();
  if (byteOffset <= 0) return snapshot;

  const stream = fs.createReadStream(filePath, {
    start: 0,
    end: Math.max(0, byteOffset - 1),
    encoding: 'utf8',
  });

  const rl = readline.createInterface({
    input: stream,
    crlfDelay: Infinity,
  });

  try {
    for await (const line of rl) {
      if (!line.trim()) continue;

      const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
      if (lineBytes > MAX_LINE_BYTES) {
        logger.warn(
          { filePath, lineBytes },
          'Skipping oversized JSONL line in snapshot read (>10MB)',
        );
        continue;
      }

      let entry: RawRolloutLine;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }

      if (entry.type === 'session_meta' && typeof entry.payload?.id === 'string')
        snapshot.sessionId ??= entry.payload.id;
      collectChildThread(childThreadIds, entry);
      snapshot.activity = nextActivity(snapshot.activity, entry);
      addToBasis(snapshot.basis, entry);
      if (entry.type === 'turn_context') {
        const model = (entry.payload?.model as string | undefined) ?? '';
        if (model) {
          snapshot.primaryModel = model;
          modelsSet.add(model);
        }
        continue;
      }

      if (entry.type !== 'event_msg') continue;
      const payload = entry.payload ?? {};
      const eventType = payload.type as string | undefined;
      if (!eventType) continue;

      if (eventType === 'task_started' || eventType === 'turn_started') {
        snapshot.openTurns++;
        snapshot.lastTurnComplete = false;
        continue;
      }

      if (CODEX_TURN_END_EVENTS.has(eventType)) {
        snapshot.openTurns = Math.max(0, snapshot.openTurns - 1);
        if (snapshot.openTurns === 0) snapshot.lastTurnComplete = true;
        continue;
      }

      if (eventType !== 'token_count') continue;

      const info = payload.info as Record<string, unknown> | undefined;
      if (!info) continue;

      const next = readCounter(info.total_token_usage);
      if (next) {
        const previous = interval(snapshot, next.totals).reset ? zeroTokens : snapshot;
        snapshot.prevInputTokens = previous.inputTokens;
        snapshot.prevOutputTokens = previous.outputTokens;
        snapshot.prevCacheReadTokens = previous.cacheReadTokens;
        Object.assign(snapshot, next.totals);
        snapshot.tokenCountEvents++;
      }

      const ctxWindow = info.model_context_window as number | undefined;
      if (ctxWindow) snapshot.contextWindowTokens = ctxWindow;
    }
  } catch (error) {
    logger.warn(
      { error, filePath, byteOffset },
      'Failed to pre-scan Codex token baseline; defaulting to zero baseline',
    );
  } finally {
    rl.close();
    stream.destroy();
  }

  snapshot.childThreadIds = [...childThreadIds];
  snapshot.modelsUsed = Array.from(modelsSet);
  return snapshot;
}
