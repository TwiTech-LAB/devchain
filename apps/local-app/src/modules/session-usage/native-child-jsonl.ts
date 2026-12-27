import { createReadStream } from 'node:fs';
import { requestUsage } from '../session-reader/parsers/claude-jsonl.parser';
import {
  collectChildThread,
  interval,
  readCounter,
  zeroPosition,
  zeroTokens,
  type CodexPosition,
  type RawRolloutLine,
} from '../session-reader/parsers/codex-jsonl.parser';
import type { ClaudeRequestUsage } from '../session-reader/parsers/claude-turn-evidence';
import type { PricingServiceInterface } from '../session-reader/services/pricing.interface';
import {
  usageRecords,
  usageTime,
  TOKEN_KINDS,
  type Counts,
} from '../session-reader/usage/jsonl-usage';
import type { ModelUsage } from '../session-reader/usage/usage-extract.types';
import { ChildTotals, usageRow, type ChildModelUsage } from './native-child-models';

/** One counted request (or Codex counter interval) of a child, in source order. */
export interface ChildRequest {
  /** The provider's identity of the request; a capture stores only its digest. */
  id: string;
  row: ModelUsage;
  /** Codex: the running sum through this entry, which maps a boundary across evidence bases. */
  sum?: CodexPosition;
  /** A Claude request that the parent transcript also holds as an inline copy. */
  copy?: true;
}

export interface ChildSummary {
  torn?: boolean;
  models: ChildModelUsage[];
  /** The entries that `models` sums. */
  requests?: ChildRequest[];
  /** Codex: the entries are counter intervals, not records. */
  counter?: true;
  /**
   * Codex: the line ordinals of the evidence that makes a partial child partial. The file only
   * grows, so evidence after a line is new since that line.
   */
  evidence?: number[];
  links?: string[];
  partial?: boolean;
  ignored?: boolean;
  matchedInline?: string[];
}

function running(sum: CodexPosition, counts: Counts): CodexPosition {
  const next = { ...sum };
  for (const kind of TOKEN_KINDS) next[kind] += counts[kind] ?? 0;
  return next;
}

async function* records(
  path: string,
  size: number,
  signal: AbortSignal,
  tailState: { torn?: boolean },
): AsyncGenerator<Record<string, unknown>> {
  if (!size) return;
  const stream = createReadStream(path, { end: size - 1, encoding: 'utf8', signal });
  const pending: string[] = [];
  for await (const chunk of stream) {
    const lines: string[] = chunk.split('\n');
    const tail = lines.pop()!;
    if (lines.length && pending.length) {
      lines[0] = pending.join('') + lines[0];
      pending.length = 0;
    }
    if (tail) pending.push(tail);
    for (const line of lines) {
      signal.throwIfAborted();
      if (!line.trim()) continue;
      const row: unknown = JSON.parse(line);
      if (!row || typeof row !== 'object' || Array.isArray(row))
        throw new Error('Invalid child record');
      yield row as Record<string, unknown>;
    }
  }
  // The writer can still be appending the final, unterminated line.
  const final = usageRecords(pending.join(''));
  if (!final) tailState.torn = true;
  else if (final.length) yield final[0] as Record<string, unknown>;
  if (stream.bytesRead !== size) throw new Error('Child truncated during read');
}

export async function claudeChild(
  path: string,
  size: number,
  signal: AbortSignal,
  pricing: PricingServiceInterface,
  session: string,
  agent: string,
  inline?: ReadonlySet<string>,
): Promise<ChildSummary> {
  const requests = new Map<string | number, ClaudeRequestUsage>();
  let foreign = false;
  const tailState = {};
  for await (const row of records(path, size, signal, tailState)) {
    if (typeof row.type !== 'string') continue;
    const request = requestUsage({ ...row, type: row.type });
    if (!request) continue;
    if (row.sessionId !== session || row.agentId !== agent) {
      foreign = true;
      continue;
    }
    requests.set(request.key || requests.size, request);
  }
  if (!requests.size && foreign) return { ignored: true, models: [] };
  const totals = new ChildTotals(pricing);
  const matchedInline: string[] = [];
  const list: ChildRequest[] = [];
  for (const [key, request] of requests) {
    const copy = !!request.key && !!inline?.has(request.key);
    if (copy) matchedInline.push(request.key);
    totals.add(request.model, request.counts, request.at);
    list.push({
      id: request.key || '#' + key,
      row: usageRow(request.model, request.counts, request.at),
      ...(copy && { copy: true as const }),
    });
  }
  return { ...tailState, models: totals.models(), requests: list, matchedInline };
}

export async function codexChild(
  path: string,
  size: number,
  signal: AbortSignal,
  pricing: PricingServiceInterface,
  parent: string,
  id: string,
): Promise<ChildSummary> {
  let verified = false,
    fork = false,
    incomplete = false;
  const links = new Set<string>();
  /** The line where each response first appears. */
  const responses = new Map<string, number>();
  type Entry = { model: string; counts: Counts; at: string | null };
  const requests = new Map<string, Entry>();
  const intervals: Entry[] = [];
  // Lines of the own records and counters that broke the series, and of the last own growth.
  const breaks: number[] = [];
  let grew = -1;
  let line = -1;
  let previous: ReturnType<typeof readCounter>;
  let context = '',
    contexts = 0;
  const tailState = {};
  for await (const raw of records(path, size, signal, tailState)) {
    const entry: RawRolloutLine = raw;
    const p = entry.payload ?? {};
    line++;
    if (entry.type === 'session_meta') {
      if (!verified) {
        const source = p.source as
          | { subagent?: { thread_spawn?: { parent_thread_id?: unknown } } }
          | undefined;
        const owner = source?.subagent?.thread_spawn?.parent_thread_id;
        if (p.id !== id || typeof owner !== 'string' || !owner)
          throw new Error('Invalid child identity');
        if (owner !== parent) return { ignored: true, models: [] };
        verified = true;
      }
      fork ||= p.history_base != null || p.forked_from_id != null;
    }
    collectChildThread(links, entry);
    if (entry.type === 'turn_context') {
      context = typeof p.model === 'string' ? p.model : '';
      contexts++;
    }
    if (
      entry.type === 'response_item' &&
      typeof p.response_id === 'string' &&
      !responses.has(p.response_id)
    )
      responses.set(p.response_id, line);
    if (entry.type === 'token_usage_record' && p.thread_id === id) {
      const usage = readCounter(p.usage);
      if (
        !usage ||
        usage.reported.input === null ||
        usage.reported.output === null ||
        typeof p.response_id !== 'string' ||
        !p.response_id ||
        typeof p.model !== 'string' ||
        !p.model
      ) {
        incomplete = true;
        breaks.push(line);
        continue;
      }
      grew = line;
      requests.set(p.response_id, {
        model: p.model,
        counts: usage.reported,
        at: usageTime(entry.timestamp),
      });
    }
    if (entry.type !== 'event_msg' || p.type !== 'token_count') continue;
    const next = readCounter(
      (p.info as { total_token_usage?: unknown } | undefined)?.total_token_usage,
    );
    if (!next) continue;
    const { delta, reset } = interval(previous?.totals ?? zeroTokens, next.totals);
    previous = next;
    incomplete ||= reset;
    if (reset) breaks.push(line);
    const model = reset || contexts > 1 ? '' : context;
    contexts = 0;
    if (!Object.values(delta).some(Boolean)) continue;
    grew = line;
    const { reported } = next;
    intervals.push({
      model,
      counts: {
        input: reported.input === null ? null : delta.inputTokens,
        output: reported.output === null ? null : delta.outputTokens,
        cacheRead: reported.cacheRead === null ? null : delta.cacheReadTokens,
        cacheWrite: reported.cacheWrite === null ? null : (delta.cacheCreationTokens ?? 0),
      },
      at: usageTime(entry.timestamp),
    });
  }
  if (!verified) throw new Error('Missing child header');
  const totals = new ChildTotals(pricing);
  const rows = [...requests.values()];
  const complete =
    requests.size > 0 &&
    !incomplete &&
    [...responses.keys()].every((response) => requests.has(response)) &&
    (!previous ||
      TOKEN_KINDS.every(
        (k) =>
          rows.reduce((sum, r) => sum + (r.counts[k] ?? 0), 0) ===
          intervals.reduce((sum, r) => sum + (r.counts[k] ?? 0), 0),
      ));
  // A fork can start with an inherited counter. Its own records remain usable even without a
  // matching endpoint. Without any counter there is no interval basis either: a gap then keeps
  // the verified records and is reported, never replaced by an empty interval list.
  const counted = previous !== undefined;
  const useRecords = fork || complete || !counted;
  const evidence = useRecords ? 'request' : 'turn_context';
  let sum = zeroPosition;
  const list: ChildRequest[] = [];
  for (const [index, row] of (useRecords ? [...requests] : intervals.entries()) as Array<
    [string | number, Entry]
  >) {
    totals.add(row.model, row.counts, row.at, evidence);
    sum = running(sum, row.counts);
    list.push({
      id: useRecords ? String(index) : JSON.stringify([index, sum]),
      row: usageRow(row.model, row.counts, row.at, evidence),
      sum,
    });
  }
  const gap = requests.size > 0 || responses.size > 0 || incomplete;
  const partial = !complete && (fork || (!counted && gap));
  return {
    ...tailState,
    models: totals.models(),
    requests: list,
    ...(!useRecords && { counter: true as const }),
    ...(partial && {
      evidence: [
        ...[...responses].filter(([r]) => !requests.has(r)).map(([, at]) => at),
        ...breaks,
        // A fork's own records never reconcile with its inherited counter, so any growth of
        // either one is unverified work.
        ...(fork && grew >= 0 ? [grew] : []),
      ],
    }),
    links: [...links],
    partial,
  };
}
