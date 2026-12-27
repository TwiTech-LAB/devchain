import { addUsage, count, usageRecords, type Counts } from '../usage/jsonl-usage';
import { EXTRACT_LIMITATIONS } from '../usage/usage-extract.types';
import type { ModelUsage, UsageExtract } from '../usage/usage-extract.types';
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
} from '../dtos/unified-session.types';
import type { PricingServiceInterface } from '../services/pricing.interface';
import { estimateMessageTokens } from '../adapters/utils/estimate-content-tokens';
import { calculateCopilotMessageCost } from '../readers/copilot-model-pricing';

const logger = createLogger('CopilotJsonlParser');

/** Maximum allowed line length in bytes (10 MB) */
const MAX_LINE_BYTES = 10 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Raw Copilot events.jsonl types (defensive — all fields optional)
// ---------------------------------------------------------------------------
// Each line: { type, data, id, timestamp, parentId }. `data` is type-specific.

interface RawCopilotEvent {
  type?: string;
  data?: Record<string, unknown>;
  id?: string;
  timestamp?: string;
  parentId?: string | null;
}

/** toolRequests entry on an assistant.message */
interface RawToolRequest {
  toolCallId?: string;
  name?: string;
  mcpServerName?: string;
  arguments?: Record<string, unknown>;
  type?: string;
  intentionSummary?: string;
}

/** session.shutdown.data.modelMetrics[model] */
interface RawModelMetric {
  tokenDetails?: { input?: { tokenCount?: number } };
  requests?: { count?: number; cost?: number };
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    reasoningTokens?: number;
  };
}

interface RawShutdownData {
  modelMetrics?: Record<string, RawModelMetric>;
  currentModel?: string;
  currentTokens?: number;
  systemTokens?: number;
  conversationTokens?: number;
  toolDefinitionsTokens?: number;
}

/** Return the value when it is a finite number, else undefined. */
function numOr(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/**
 * Fallback {@link PricingServiceInterface} for standalone parser use (e.g. unit tests) where no
 * pricing service is injected. Returns $0 / 200k window — same fail-loud posture as
 * `calculateCopilotMessageCost` on an unknown model. Real adapter use always injects a real service.
 */
const stubPricing: PricingServiceInterface = {
  calculateMessageCost: () => 0,
  getCatalogContextWindowSize: () => null,
  getContextWindowSize: () => 200_000,
};

// ---------------------------------------------------------------------------
// Parse result / options
// ---------------------------------------------------------------------------

/**
 * One model call. A `session.usage_record` and the `assistant.message` with the same `apiCallId`
 * are the same call: the record gives its full usage, a message alone only its output.
 */
type CopilotTailEntry = { messageId?: string; apiCallId?: string; usage: ModelUsage };

export interface CopilotInterval {
  shutdownId: string;
  /** The `run_summary` rows as the shutdown reports them, then the sum of `sealed`. */
  models: ModelUsage[];
  /** The rows count every call since the session began, not only those of this interval. */
  cumulative?: true;
  /**
   * Calls the shutdown does not cover, kept with their own evidence: calls of models it did not
   * report, and calls of a killed process before the resume that began the shutdown's process.
   */
  sealed?: CopilotTailEntry[];
  /** Calls the shutdown rows count, so a run can leave out those that precede its baseline. */
  replaced: CopilotTailEntry[];
  /** Resume and turn-start ids that began the run, so a run that wrote no reply keeps its gap. */
  opening?: string[];
  /** Models the shutdown gives no token counts for, though it names them or they have calls. */
  unreported?: string[];
}

export interface CopilotUsage extends UsageExtract {
  intervals: CopilotInterval[];
  tail: CopilotTailEntry[];
  /** `openEventIds`: resumes and turn starts after the last shutdown, even with no reply yet. */
  continuity: {
    shutdownIds: string[];
    tailMessageIds: string[];
    openEventIds: string[];
    /** Absent in continuity stored before usage records were read. */
    tailApiCallIds?: string[];
  };
}

// A resume or a new turn after a shutdown starts a process run that only a later shutdown covers.
const OPENING_EVENTS: ReadonlySet<string> = new Set(['session.resume', 'assistant.turn_start']);
const IDENTIFIED_EVENTS: ReadonlySet<string> = new Set([
  'session.shutdown',
  'assistant.message',
  'session.usage_record',
  ...OPENING_EVENTS,
]);

function reportsTokens(metric: RawModelMetric | undefined): boolean {
  const usage = metric?.usage;
  return [
    usage?.inputTokens,
    usage?.outputTokens,
    usage?.cacheReadTokens,
    usage?.cacheWriteTokens,
    metric?.tokenDetails?.input?.tokenCount,
  ].some((value) => count(value) !== null);
}

/** Inclusive input less both cache counts, not below 0. */
function freshInput(total: number | null, cacheRead: number | null, cacheWrite: number | null) {
  return total === null ? null : Math.max(0, total - (cacheRead ?? 0) - (cacheWrite ?? 0));
}

function shutdownRows(data: RawShutdownData): ModelUsage[] {
  const rows = new Map<string, ModelUsage>();
  for (const [model, metric] of Object.entries(data.modelMetrics ?? {})) {
    // A row without token counts is unreported, not zero.
    if (!reportsTokens(metric)) continue;
    const usage = metric?.usage;
    const cacheRead = count(usage?.cacheReadTokens);
    const cacheWrite = count(usage?.cacheWriteTokens);
    const input =
      count(metric?.tokenDetails?.input?.tokenCount) ??
      freshInput(count(usage?.inputTokens), cacheRead, cacheWrite);
    addUsage(
      rows,
      model,
      'run_summary',
      { input, output: count(usage?.outputTokens), cacheRead, cacheWrite },
      null,
      false,
    );
    const row = rows.get(model)!;
    row.requestCount = count(metric?.requests?.count);
    // The unit names the field, so a shutdown that omits it still counts as a row without value.
    row.nativeUnit = 'copilot_requests_cost';
    row.nativeAmount = numOr(metric?.requests?.cost) ?? null;
  }
  return [...rows.values()];
}

function sumTail(tail: CopilotTailEntry[]): ModelUsage[] {
  const rows = new Map<string, ModelUsage>();
  for (const { usage } of tail) {
    addUsage(rows, usage.model, usage.evidence, usage, usage.firstSeenAt, false);
    if (usage.requestCount !== null) {
      const row = rows.get(usage.model)!;
      row.requestCount = (row.requestCount ?? 0) + usage.requestCount;
    }
  }
  return [...rows.values()];
}

interface CallParts {
  entry: CopilotTailEntry;
  messageModel?: string;
  output?: number | null;
  record?: { model: string; counts: Counts };
}

function callUsage(parts: Omit<CallParts, 'entry'>): ModelUsage {
  const rows = new Map<string, ModelUsage>();
  const model = parts.record?.model || parts.messageModel || '';
  const output = parts.output ?? null;
  const counts = parts.record
    ? { ...parts.record.counts }
    : { input: null, output, cacheRead: null, cacheWrite: null };
  // A record must not shrink a call that an earlier capture counted from its message alone.
  if (parts.record && output !== null && output > (counts.output ?? 0)) counts.output = output;
  addUsage(rows, model, 'request', counts, null, !!parts.record);
  return rows.get(model)!;
}

function callId(data: Record<string, unknown>): string | undefined {
  const usage = data.usage as Record<string, unknown> | undefined;
  const id = typeof data.apiCallId === 'string' ? data.apiCallId : usage?.apiCallId;
  return typeof id === 'string' && id ? id : undefined;
}

/** The counts of a `session.usage_record`, or null when it carries no usage object. */
function recordUsage(data: Record<string, unknown>): CallParts['record'] | null {
  const usage = data.usage;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const raw = usage as Record<string, unknown>;
  const cacheRead = count(raw.cacheReadTokens);
  const cacheWrite = count(raw.cacheWriteTokens);
  return {
    model: typeof raw.model === 'string' ? raw.model : '',
    counts: {
      input: freshInput(count(raw.inputTokens), cacheRead, cacheWrite),
      output: count(raw.outputTokens),
      cacheRead,
      cacheWrite,
    },
  };
}

function summaryRows(interval: CopilotInterval): ModelUsage[] {
  return interval.models.filter((row) => row.evidence === 'run_summary');
}

const MEASURES = [
  'input',
  'output',
  'cacheRead',
  'cacheWrite',
  'requestCount',
  'nativeAmount',
] as const;
/** Per model, the earlier work that a summary row also counts. NULL: some of it has no value. */
type Earlier = Map<string, Record<(typeof MEASURES)[number], number | null>>;

/** A measure that one of the rows has no value for stays unknown, never zero. */
function addEarlier(earlier: Earlier, rows: ModelUsage[]): void {
  for (const row of rows) {
    const total = earlier.get(row.model);
    const next = {} as Record<(typeof MEASURES)[number], number | null>;
    for (const field of MEASURES) {
      const sum = total ? total[field] : 0;
      next[field] = sum === null || row[field] === null ? null : sum + row[field]!;
    }
    earlier.set(row.model, next);
  }
}

/** Calls as earlier work: one request each, and no native amount. */
function asEarlier(calls: CopilotTailEntry[]): ModelUsage[] {
  return calls.map(({ usage }) => ({ ...usage, requestCount: 1, nativeAmount: null }));
}

/**
 * Summary rows as earlier work. A row without `requests.count` counts the calls it replaced, as
 * `close` does when it decides that a later shutdown is cumulative; a row with no such call stays
 * unknown.
 */
function rowsAsEarlier(rows: ModelUsage[], replaced: CopilotTailEntry[]): ModelUsage[] {
  return rows.map((row) => {
    const calls = replaced.filter((call) => call.usage.model === row.model).length;
    return row.requestCount === null && calls ? { ...row, requestCount: calls } : row;
  });
}

/**
 * The part of each summary row that `earlier` does not cover; `own` are the row's other calls.
 * A row below a known measure of earlier work does not count that work, so nothing is taken out.
 * A measure of earlier work without a value cannot be taken out. The row then takes the sum of
 * `own` when the request count shows they are all the rest, else NULL with `inseparable`. A row
 * that earlier work covers wholly, with no own call, is left out: its model was not used again.
 */
function laterShare(
  rows: ModelUsage[],
  earlier: Earlier,
  own: CopilotTailEntry[],
): { rows: ModelUsage[]; inseparable: boolean } {
  let inseparable = false;
  const share = rows.flatMap((row) => {
    const before = earlier.get(row.model);
    if (
      !before ||
      MEASURES.some((f) => row[f] !== null && before[f] !== null && row[f]! < before[f]!)
    )
      return [row];
    const calls = own.filter((call) => call.usage.model === row.model).map((call) => call.usage);
    const rest =
      row.requestCount !== null &&
      before.requestCount !== null &&
      row.requestCount === before.requestCount + calls.length;
    const next = { ...row };
    let lost = false;
    for (const field of MEASURES) {
      const value = row[field];
      const known = before[field];
      if (value === null) continue;
      if (known !== null) {
        next[field] = value - known;
      } else if (rest && calls.every((call) => call[field] !== null)) {
        next[field] = calls.reduce((sum, call) => sum + call[field]!, 0);
      } else {
        next[field] = null;
        lost = true;
      }
    }
    if (!calls.length && MEASURES.every((field) => !next[field])) return [];
    inseparable ||= lost;
    return [next];
  });
  return { rows: share, inseparable };
}

/** Work a run copied from its source: whole intervals by shutdown ID, and single calls. */
export interface CopiedWork {
  shutdownIds: ReadonlySet<string>;
  call: (call: CopilotTailEntry) => boolean;
}

const NOTHING_COPIED: CopiedWork = { shutdownIds: new Set(), call: () => false };

/**
 * The summary rows and sealed calls the intervals give a run. A cumulative shutdown replaces the
 * run's earlier rows and sealed calls of each model it reports, less the work the run copied.
 * The session view copies nothing, so a fresh run and the session read the same.
 */
export function reconcileIntervals(
  intervals: CopilotInterval[],
  copied: CopiedWork = NOTHING_COPIED,
): { rows: ModelUsage[]; sealed: CopilotTailEntry[]; inseparable: boolean } {
  const earlier: Earlier = new Map();
  let rows: ModelUsage[] = [];
  let sealed: CopilotTailEntry[] = [];
  const ownCalls: CopilotTailEntry[] = [];
  let inseparable = false;
  for (const interval of intervals) {
    const reported = summaryRows(interval);
    if (copied.shutdownIds.has(interval.shutdownId)) {
      if (interval.cumulative) for (const row of reported) earlier.delete(row.model);
      addEarlier(earlier, [
        ...rowsAsEarlier(reported, interval.replaced),
        ...asEarlier(interval.sealed ?? []),
      ]);
      continue;
    }
    const covered = interval.replaced.filter(copied.call);
    const own = interval.replaced.filter((call) => !copied.call(call));
    addEarlier(earlier, asEarlier([...covered, ...(interval.sealed ?? []).filter(copied.call)]));
    ownCalls.push(...own);
    let share = { rows: reported, inseparable: false };
    if (interval.cumulative) {
      const models = new Set(reported.map((row) => row.model));
      rows = rows.filter((row) => !models.has(row.model));
      sealed = sealed.filter((call) => !models.has(call.usage.model));
      share = laterShare(reported, earlier, ownCalls);
    } else if (covered.length) {
      const before: Earlier = new Map();
      addEarlier(before, asEarlier(covered));
      share = laterShare(reported, before, own);
    }
    inseparable ||= share.inseparable;
    rows.push(...share.rows);
    const ownSealed = (interval.sealed ?? []).filter((call) => !copied.call(call));
    sealed.push(...ownSealed);
    ownCalls.push(...ownSealed);
  }
  return { rows, sealed, inseparable };
}

// A shutdown supersedes only the calls since the preceding shutdown. A newer CLI writes the
// total since the session began after a resume, not one per process run: its `requests.count`
// then equals all calls so far. A process killed before its shutdown writes none: when the next
// shutdown's `requests.count` equals only the calls since the last resume, or it has none, it
// does not cover the calls before that resume.
class CopilotIntervals {
  private readonly intervals: CopilotInterval[] = [];
  private tail: CopilotTailEntry[] = [];
  private calls = new Map<string, CallParts>();
  private opened: string[] = [];
  /** Calls and opening events of this interval before its last `session.resume`. */
  private resumedAt = { calls: 0, opened: 0 };
  private readonly seen = new Set<string>();
  private earlierCalls = 0;

  accept(event: RawCopilotEvent): void {
    if (!event.type || !IDENTIFIED_EVENTS.has(event.type)) return;
    if (event.id && this.seen.has(event.id)) return;
    if (event.id) this.seen.add(event.id);
    const data = event.data ?? {};
    if (OPENING_EVENTS.has(event.type)) {
      if (event.type === 'session.resume')
        this.resumedAt = { calls: this.tail.length, opened: this.opened.length };
      this.opened.push(event.id ?? '');
      return;
    }
    if (event.type === 'session.shutdown') return this.close(event.id ?? '', data);
    const apiCallId = callId(data);
    const joined = apiCallId ? this.calls.get(apiCallId) : undefined;
    if (event.type === 'session.usage_record') {
      const record = recordUsage(data);
      if (!record || joined?.record) return;
      const parts = joined ?? this.open(apiCallId);
      parts.record = record;
      parts.entry.usage = callUsage(parts);
      return;
    }
    // A second message naming the same call is a call of its own.
    const parts =
      joined && !joined.entry.messageId ? joined : this.open(joined ? undefined : apiCallId);
    parts.messageModel = typeof data.model === 'string' ? data.model : '';
    parts.output = count(data.outputTokens);
    parts.entry.messageId = event.id;
    parts.entry.usage = callUsage(parts);
  }

  private open(apiCallId: string | undefined): CallParts {
    const parts: CallParts = { entry: { apiCallId, usage: callUsage({}) } };
    this.tail.push(parts.entry);
    if (apiCallId) this.calls.set(apiCallId, parts);
    return parts;
  }

  /** The sum of the shutdown's `requests.count`, or null when a row has none. */
  private static requests(data: RawShutdownData): number | null {
    const counts = Object.values(data.modelMetrics ?? {}).map((m) => count(m?.requests?.count));
    if (!counts.length || counts.some((n) => n === null)) return null;
    return counts.reduce<number>((sum, n) => sum + n!, 0);
  }

  private close(shutdownId: string, data: RawShutdownData): void {
    const reported = shutdownRows(data);
    const requests = CopilotIntervals.requests(data);
    // Calls a shutdown reports without writing their events count as earlier calls too.
    const cumulative = this.earlierCalls > 0 && requests === this.earlierCalls + this.tail.length;
    const resumed = this.resumedAt.calls;
    const interrupted =
      !cumulative && resumed > 0 && (requests === null || requests === this.tail.length - resumed);
    const left = interrupted ? this.tail.slice(0, resumed) : [];
    const calls = interrupted ? this.tail.slice(resumed) : this.tail;
    const covered = new Set(reported.map((row) => row.model));
    const named = Object.keys(data.modelMetrics ?? {});
    const unreported = [
      ...new Set([
        ...named,
        ...(reported.length ? calls.map((call) => call.usage.model).filter(Boolean) : []),
      ]),
    ].filter((m) => !covered.has(m));
    const interval: CopilotInterval = {
      shutdownId,
      models: reported,
      replaced: calls.filter((call) => covered.has(call.usage.model)),
    };
    if (cumulative) interval.cumulative = true;
    // A shutdown cannot replace the calls of a model it reports no counts for, nor the calls it
    // does not cover, so they stay.
    if (!reported.length || unreported.length || left.length) {
      const sealed = [...left, ...calls.filter((call) => !covered.has(call.usage.model))];
      interval.models = [...reported, ...sumTail(sealed)];
      interval.sealed = sealed;
      interval.opening =
        !reported.length || unreported.length
          ? this.opened
          : this.opened.slice(0, this.resumedAt.opened);
      if (unreported.length) interval.unreported = unreported;
    }
    this.intervals.push(interval);
    this.earlierCalls = cumulative
      ? requests!
      : this.earlierCalls + Math.max(this.tail.length, requests ?? 0);
    this.tail = [];
    this.calls = new Map();
    this.opened = [];
    this.resumedAt = { calls: 0, opened: 0 };
  }

  result(): CopilotUsage {
    const { intervals, tail, opened } = this;
    const { rows, sealed } = reconcileIntervals(intervals);
    const summary = new Map<string, ModelUsage>();
    // Sealed calls keep their own evidence; one map per evidence keeps the kinds apart.
    for (const row of rows) {
      addUsage(summary, row.model, row.evidence, row, null, false);
      const total = summary.get(row.model)!;
      if (row.requestCount !== null)
        total.requestCount = (total.requestCount ?? 0) + row.requestCount;
      total.nativeUnit ??= row.nativeUnit;
      if (row.nativeAmount !== null)
        total.nativeAmount = (total.nativeAmount ?? 0) + row.nativeAmount;
    }
    const limitations: string[] = [];
    if (tail.length || opened.length || !intervals.length)
      limitations.push(EXTRACT_LIMITATIONS.copilotNoShutdown);
    if (sealed.length || intervals.some((i) => i.opening?.length || i.unreported?.length))
      limitations.push(EXTRACT_LIMITATIONS.copilotSummaryEmpty);
    return {
      ok: true,
      intervals,
      tail,
      models: [...summary.values(), ...sumTail([...sealed, ...tail])],
      limitations,
      continuity: {
        shutdownIds: intervals.map((i) => i.shutdownId),
        tailMessageIds: tail.flatMap((t) => (t.messageId ? [t.messageId] : [])),
        openEventIds: [...opened],
        tailApiCallIds: tail.flatMap((t) => (t.apiCallId ? [t.apiCallId] : [])),
      },
    };
  }
}

export function extractCopilotUsage(jsonl: string): CopilotUsage {
  const usage = new CopilotIntervals();
  const failed = { ...new CopilotIntervals().result(), ok: false, limitations: [] };
  const events = usageRecords(jsonl) as RawCopilotEvent[] | null;
  if (!events) return failed;
  for (const event of events) {
    if (
      event.type &&
      IDENTIFIED_EVENTS.has(event.type) &&
      (typeof event.id !== 'string' || !event.id)
    )
      return failed;
    usage.accept(event);
  }
  return usage.result();
}

export interface CopilotParseResult {
  messages: UnifiedMessage[];
  metrics: UnifiedMetrics;
  bytesRead: number;
  sessionId?: string;
  warnings?: string[];
}

export interface CopilotParseOptions {
  maxMessages?: number;
  byteOffset?: number;
  includeToolCalls?: boolean;
  pricingService?: PricingServiceInterface;
  /** Metrics-only scan: preserve current-turn state without retaining all messages. */
  retainMessages?: boolean;
}

// ---------------------------------------------------------------------------
// Internal accumulator for coalescing assistant turns
// ---------------------------------------------------------------------------
// Copilot emits one assistant.message per API call. A tool-using turn emits:
// assistant.message(toolRequests) -> tool.execution_complete -> assistant.message(final text),
// all sharing the same `interactionId` and wrapped by assistant.turn_start/end (turnId increments
// per round). These coalesce into ONE conversational assistant message (cross-provider invariant:
// a tool turn = 1 user + 1 assistant). A new user.message (new interactionId) flushes the buffer.

interface AssistantBuffer {
  timestamp: Date;
  model: string;
  content: UnifiedContentBlock[];
  toolCalls: UnifiedToolCall[];
  toolResults: UnifiedToolResult[];
  /** Sum of per-call outputTokens across coalesced assistant.messages (the only per-turn metric). */
  outputTokens: number;
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

export async function parseCopilotJsonl(
  filePath: string,
  options?: CopilotParseOptions,
): Promise<CopilotParseResult> {
  const byteOffset = options?.byteOffset ?? 0;
  const maxMessages = options?.maxMessages;
  const includeToolCalls = options?.includeToolCalls ?? true;
  const pricing = options?.pricingService;
  const retainMessages = options?.retainMessages ?? true;

  const messages: UnifiedMessage[] = [];
  let messageIndex = 0;
  let messageCount = 0;
  let lastMessage: UnifiedMessage | null = null;

  // Session metadata
  let sessionId: string | undefined;

  // Model tracking
  let primaryModel = '';
  const modelsSet = new Set<string>();
  const usage = new CopilotIntervals();
  // Context-window breakdown from the LAST shutdown (a session-state snapshot, not additive).
  let lastContextTokens = 0;
  let lastContextBreakdown:
    | { system: number; conversation: number; toolDefinitions: number }
    | undefined;

  // Timestamp tracking
  let firstTimestamp: Date | undefined;
  let lastTimestamp: Date | undefined;

  // Visible context estimate
  let visibleContextTokens = 0;

  // Assistant coalescing buffer
  let assistantBuffer: AssistantBuffer | null = null;

  // Warning accumulation
  let oversizedLineCount = 0;

  // Byte tracking
  let bytesRead = byteOffset;

  const stream = fs.createReadStream(filePath, {
    start: byteOffset,
    encoding: 'utf8',
  });

  const rl = readline.createInterface({
    input: stream,
    crlfDelay: Infinity,
  });

  function trackTimestamp(ts: Date): void {
    if (!firstTimestamp || ts < firstTimestamp) firstTimestamp = ts;
    if (!lastTimestamp || ts > lastTimestamp) lastTimestamp = ts;
  }

  function pushMessage(message: UnifiedMessage): void {
    messageCount++;
    lastMessage = message;
    if (retainMessages) messages.push(message);
  }

  function getLastMessageId(): string | null {
    return lastMessage?.id ?? null;
  }

  function flushAssistantBuffer(): void {
    if (!assistantBuffer) return;
    const buf = assistantBuffer;
    assistantBuffer = null;
    // An empty buffer (no text, no tools, no results) carries no user-facing content — skip it
    // rather than emit a phantom assistant turn (keeps messageCount === conversational turns).
    if (buf.content.length === 0 && buf.toolCalls.length === 0 && buf.toolResults.length === 0) {
      return;
    }
    const msg: UnifiedMessage = {
      id: `copilot-asst-${messageIndex++}`,
      parentId: lastMessage?.id ?? null,
      role: 'assistant',
      timestamp: buf.timestamp,
      content: buf.content,
      model: buf.model || undefined,
      toolCalls: buf.toolCalls,
      toolResults: buf.toolResults,
      // Per-turn only outputTokens is known (input/cache/reasoning arrive at session.shutdown).
      usage: { input: 0, output: buf.outputTokens, cacheRead: 0, cacheCreation: 0 },
      isMeta: false,
      isSidechain: false,
      // Pre-coalesced in-parser; mark complete so the central coalesce pass treats a following
      // assistant (always a new interaction) as a new turn, never a continuation.
      stopReason: 'end_turn',
    };
    pushMessage(msg);
    visibleContextTokens += estimateMessageTokens(msg.content);
  }

  function ensureAssistantBuffer(ts: Date, model: string): AssistantBuffer {
    if (!assistantBuffer) {
      assistantBuffer = {
        timestamp: ts,
        model,
        content: [],
        toolCalls: [],
        toolResults: [],
        outputTokens: 0,
      };
    } else if (model) {
      assistantBuffer.model = model;
    }
    return assistantBuffer;
  }

  /**
   * Fold a tool result onto the open assistant buffer (preferred), the last flushed assistant
   * message, or — if neither exists — a fallback user-role message. Defined as a closure (like
   * flush/ensure) so the shared `assistantBuffer` narrows correctly under TS control-flow analysis.
   */
  function attachToolResult(
    block: UnifiedContentBlock,
    resultEntry: UnifiedToolResult,
    ts: Date,
  ): void {
    if (assistantBuffer) {
      assistantBuffer.content.push(block);
      assistantBuffer.toolResults.push(resultEntry);
      return;
    }
    const last = lastMessage;
    if (last && last.role === 'assistant') {
      last.content.push(block);
      last.toolResults.push(resultEntry);
      return;
    }
    const msg: UnifiedMessage = {
      id: `copilot-toolresult-${messageIndex++}`,
      parentId: lastMessage?.id ?? null,
      role: 'user',
      timestamp: ts,
      content: [block],
      toolCalls: [],
      toolResults: [resultEntry],
      isMeta: true,
      isSidechain: false,
    };
    pushMessage(msg);
  }

  try {
    for await (const line of rl) {
      const lineBytes = Buffer.byteLength(line, 'utf8') + 1; // +1 for newline
      bytesRead += lineBytes;

      if (!line.trim()) continue;

      if (lineBytes > MAX_LINE_BYTES) {
        logger.warn(
          { lineBytes, byteOffset: bytesRead - lineBytes },
          'Skipping oversized JSONL line (>10MB)',
        );
        oversizedLineCount++;
        continue;
      }

      let entry: RawCopilotEvent;
      try {
        entry = JSON.parse(line) as RawCopilotEvent;
      } catch {
        logger.warn('Skipping malformed JSONL line');
        continue;
      }

      if (!entry?.type) continue;
      usage.accept(entry);
      const data = entry.data ?? {};
      const ts = entry.timestamp ? new Date(entry.timestamp) : new Date();
      trackTimestamp(ts);

      switch (entry.type) {
        // --- Session lifecycle -------------------------------------------------
        case 'session.start': {
          const sid = data.sessionId;
          if (typeof sid === 'string') sessionId = sid;
          break;
        }

        case 'session.resume': {
          // Continuation of a prior session (copilot --resume). The events that follow belong to
          // the same conversation; no message-boundary action — the next user.message flushes.
          break;
        }

        case 'session.model_change': {
          const newModel = data.newModel;
          // `newModel` is frequently the selector "auto"; only a concrete id updates tracking.
          if (typeof newModel === 'string' && newModel !== 'auto') {
            primaryModel = newModel;
            modelsSet.add(newModel);
          }
          break;
        }

        case 'session.info': {
          // Informational (e.g. notice/banner); not a conversational message.
          break;
        }

        case 'session.shutdown': {
          flushAssistantBuffer();
          const shutdown = data as RawShutdownData;
          for (const model of Object.keys(shutdown.modelMetrics ?? {})) modelsSet.add(model);
          if (typeof shutdown.currentModel === 'string' && shutdown.currentModel !== 'auto') {
            primaryModel = shutdown.currentModel;
            modelsSet.add(shutdown.currentModel);
          }
          // Context-window snapshot (last shutdown wins — it is a state snapshot, not additive).
          if (typeof shutdown.currentTokens === 'number')
            lastContextTokens = shutdown.currentTokens;
          const sys = numOr(shutdown.systemTokens);
          const conv = numOr(shutdown.conversationTokens);
          const tools = numOr(shutdown.toolDefinitionsTokens);
          if (sys !== undefined || conv !== undefined || tools !== undefined) {
            lastContextBreakdown = {
              system: sys ?? 0,
              conversation: conv ?? 0,
              toolDefinitions: tools ?? 0,
            };
          }
          break;
        }

        // --- Roles -------------------------------------------------------------
        case 'system.message': {
          // The static system prompt (re-sent before each non-interactive run). Skipped from the
          // message stream — consistent with Claude (`system` entries) and Codex (developer/system
          // role), so messageCount tracks conversational turns, not prompt re-emissions.
          break;
        }

        case 'user.message': {
          // A new user prompt starts a fresh interaction → flush any open assistant turn.
          flushAssistantBuffer();
          const content = typeof data.content === 'string' ? data.content : '';
          if (!content) break;
          const msg: UnifiedMessage = {
            id: `copilot-user-${messageIndex++}`,
            parentId: getLastMessageId(),
            role: 'user',
            timestamp: ts,
            content: [{ type: 'text', text: content }],
            toolCalls: [],
            toolResults: [],
            isMeta: false,
            isSidechain: false,
          };
          pushMessage(msg);
          visibleContextTokens += estimateMessageTokens(msg.content);
          break;
        }

        // --- Assistant turn ----------------------------------------------------
        case 'assistant.turn_start': {
          // Round boundary within an interaction (turnId increments per tool round). The buffer
          // stays open across rounds so the whole interaction coalesces into one assistant turn.
          break;
        }

        case 'assistant.message': {
          const model = typeof data.model === 'string' ? data.model : '';
          if (model) {
            primaryModel = model;
            modelsSet.add(model);
          }
          const buf = ensureAssistantBuffer(ts, model);

          // Reasoning summary (plaintext) — emitted as a thinking block before the answer text.
          const reasoningText = data.reasoningText;
          if (typeof reasoningText === 'string' && reasoningText) {
            buf.content.push({ type: 'thinking', thinking: reasoningText });
          }

          // Answer text.
          const text = data.content;
          if (typeof text === 'string' && text) {
            buf.content.push({ type: 'text', text });
          }

          // Tool calls requested by the model.
          if (includeToolCalls && Array.isArray(data.toolRequests)) {
            for (const tr of data.toolRequests as RawToolRequest[]) {
              const callId = tr.toolCallId;
              const name = tr.name;
              if (!callId || !name) continue;
              const input = tr.arguments ?? {};
              buf.content.push({ type: 'tool_call', toolCallId: callId, toolName: name, input });
              buf.toolCalls.push({
                id: callId,
                name,
                ...(typeof tr.mcpServerName === 'string' ? { namespace: tr.mcpServerName } : {}),
                input,
                isTask: name === 'Task',
              });
            }
          }

          // Per-turn only outputTokens is available mid-session.
          const out = typeof data.outputTokens === 'number' ? data.outputTokens : 0;
          buf.outputTokens += out;

          break;
        }

        case 'assistant.turn_end': {
          // End of a round; do NOT flush — the interaction may continue with another round
          // (the assistant.message that resumes after a tool result). Flushing happens at the
          // next user.message / session.shutdown / EOF.
          break;
        }

        // --- Tools -------------------------------------------------------------
        case 'tool.execution_start': {
          // Redundant: the call is already captured from assistant.message.toolRequests. Skipping
          // avoids duplicating the tool_call block. (Parsed defensively if ever needed.)
          break;
        }

        case 'tool.execution_complete': {
          if (!includeToolCalls) break;
          const callId = typeof data.toolCallId === 'string' ? data.toolCallId : '';
          if (!callId) break;
          const result = (data.result as { content?: unknown } | undefined) ?? {};
          const rawContent = result.content;
          const resultContent: string | unknown[] =
            typeof rawContent === 'string' ? rawContent : JSON.stringify(rawContent ?? '');
          const isError = data.success === false;
          // Fold the result onto the open assistant buffer (the turn is still accumulating). If the
          // buffer was already flushed (edge case), attach to the last assistant message; otherwise
          // preserve the data on a fallback user message so it still renders.
          const block: UnifiedContentBlock = {
            type: 'tool_result',
            toolCallId: callId,
            content: resultContent,
            isError,
          };
          const resultEntry: UnifiedToolResult = {
            toolCallId: callId,
            content: resultContent,
            isError,
          };
          attachToolResult(block, resultEntry, ts);
          break;
        }

        case 'hook.start':
        case 'hook.end': {
          // Hook lifecycle metadata (e.g. postToolUse). Not conversational content.
          break;
        }

        default:
          logger.debug({ type: entry.type }, 'Skipping unknown Copilot event type');
          break;
      }

      if (maxMessages && messageCount >= maxMessages) break;
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  // Flush any assistant turn still open at EOF.
  flushAssistantBuffer();

  // --- Metrics -------------------------------------------------------------
  const extracted = usage.result();
  const warnings: string[] = [];
  const isOngoing = extracted.limitations.includes(EXTRACT_LIMITATIONS.copilotNoShutdown);
  if (isOngoing) warnings.push('Partial metrics — session.shutdown pending for the latest run.');
  if (extracted.limitations.includes(EXTRACT_LIMITATIONS.copilotSummaryEmpty))
    warnings.push(
      'Partial metrics — a session.shutdown reported no model metrics for part of its run.',
    );
  let inputTokens = 0,
    outputTokens = 0,
    cacheReadTokens = 0,
    cacheCreationTokens = 0,
    costUsd = 0;
  let nativeCost: number | undefined;
  for (const row of extracted.models) {
    const tokens = {
      inputTokens: row.input ?? 0,
      outputTokens: row.output ?? 0,
      cacheReadTokens: row.cacheRead ?? 0,
      cacheCreationTokens: row.cacheWrite ?? 0,
    };
    inputTokens += tokens.inputTokens;
    outputTokens += tokens.outputTokens;
    cacheReadTokens += tokens.cacheReadTokens;
    cacheCreationTokens += tokens.cacheCreationTokens;
    if (row.nativeAmount !== null) nativeCost = (nativeCost ?? 0) + row.nativeAmount;
    if (row.model)
      costUsd += calculateCopilotMessageCost(row.model, tokens, pricing ?? stubPricing);
  }

  const durationMs =
    firstTimestamp && lastTimestamp ? lastTimestamp.getTime() - firstTimestamp.getTime() : 0;

  const contextWindowTokens =
    pricing && primaryModel ? pricing.getContextWindowSize(primaryModel) : 200_000;

  const modelsUsed = modelsSet.size > 1 ? Array.from(modelsSet) : undefined;

  // Copilot does not expose per-phase compaction data; single-phase contribution placeholder.
  const phases: PhaseTokenBreakdown[] = [
    {
      phaseNumber: 1,
      contribution: inputTokens + cacheReadTokens,
      peakTokens: inputTokens + cacheReadTokens,
    },
  ];
  const totalContextConsumption = phases.reduce((sum, p) => sum + p.contribution, 0);
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens;

  const metrics: UnifiedMetrics = {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    totalTokens,
    totalContextConsumption,
    compactionCount: 0,
    phaseBreakdowns: phases,
    visibleContextTokens,
    totalContextTokens: lastContextTokens,
    contextWindowTokens,
    contextBreakdown: lastContextBreakdown,
    costUsd,
    nativeCost,
    primaryModel,
    modelsUsed,
    durationMs,
    messageCount,
    isOngoing,
  };

  if (oversizedLineCount > 0) {
    warnings.push(
      `Skipped ${oversizedLineCount} oversized line${oversizedLineCount > 1 ? 's' : ''} (>10MB each)`,
    );
  }

  return {
    messages,
    metrics,
    bytesRead,
    sessionId,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}
