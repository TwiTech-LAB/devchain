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

interface RawRolloutLine {
  timestamp?: string;
  type?: string;
  payload?: Record<string, unknown>;
}

/** Codex token usage within token_count event */
interface RawTokenUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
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
  activity?: CodexActivity;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  prevInputTokens: number;
  prevOutputTokens: number;
  prevCacheReadTokens: number;
  tokenCountEvents: number;
  contextWindowTokens: number;
  primaryModel: string;
  modelsUsed: string[];
  lastTurnComplete: boolean;
  openTurns: number;
}

interface TokenTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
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
        };

  let activity = baselineSnapshot.activity;

  // Session metadata
  let sessionId: string | undefined;

  // Model tracking
  let primaryModel = baselineSnapshot.primaryModel;
  const modelsSet = new Set<string>(baselineSnapshot.modelsUsed);

  // Token accumulators (from cumulative token_count events)
  let totalInput = baselineSnapshot.inputTokens;
  let totalOutput = baselineSnapshot.outputTokens;
  let totalCacheRead = baselineSnapshot.cacheReadTokens;
  let prevTokenSnapshot: TokenTotals = {
    inputTokens: baselineSnapshot.prevInputTokens,
    outputTokens: baselineSnapshot.prevOutputTokens,
    cacheReadTokens: baselineSnapshot.prevCacheReadTokens,
  };
  let currentTokenSnapshot: TokenTotals = {
    inputTokens: baselineSnapshot.inputTokens,
    outputTokens: baselineSnapshot.outputTokens,
    cacheReadTokens: baselineSnapshot.cacheReadTokens,
  };
  let tokenCountEvents = baselineSnapshot.tokenCountEvents;
  let sliceTokenCountEvents = 0;
  const totalCacheCreation = 0; // Codex doesn't report cache creation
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
      const ts = entry.timestamp ? new Date(entry.timestamp) : new Date();
      trackTimestamp(ts);
      const payload = entry.payload ?? {};

      switch (entry.type) {
        // -----------------------------------------------------------------
        // Session metadata (first line)
        // -----------------------------------------------------------------
        case 'session_meta': {
          sessionId = payload.id as string | undefined;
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
                const total = info.total_token_usage as RawTokenUsage | undefined;
                if (total) {
                  // Codex input_tokens INCLUDES cached_input_tokens — subtract to avoid double-counting
                  const rawInput = total.input_tokens ?? 0;
                  const cached = total.cached_input_tokens ?? 0;
                  totalInput = rawInput - cached;
                  totalOutput = (total.output_tokens ?? 0) + (total.reasoning_output_tokens ?? 0);
                  totalCacheRead = cached;
                  prevTokenSnapshot = currentTokenSnapshot;
                  currentTokenSnapshot = {
                    inputTokens: totalInput,
                    outputTokens: totalOutput,
                    cacheReadTokens: totalCacheRead,
                  };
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

  // Codex token_count values are cumulative. For incremental parses, expose
  // additive deltas while preserving latest-state fields separately.
  const deltaInput =
    byteOffset > 0 ? Math.max(0, totalInput - baselineSnapshot.inputTokens) : totalInput;
  const deltaOutput =
    byteOffset > 0 ? Math.max(0, totalOutput - baselineSnapshot.outputTokens) : totalOutput;
  const deltaCacheRead =
    byteOffset > 0
      ? Math.max(0, totalCacheRead - baselineSnapshot.cacheReadTokens)
      : totalCacheRead;

  // Cost calculation
  if (pricing && primaryModel) {
    costUsd = pricing.calculateMessageCost(
      primaryModel,
      deltaInput,
      deltaOutput,
      deltaCacheRead,
      totalCacheCreation,
    );
  }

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
    activity,
    inputTokens: totalInput,
    outputTokens: totalOutput,
    cacheReadTokens: totalCacheRead,
    prevInputTokens: prevTokenSnapshot.inputTokens,
    prevOutputTokens: prevTokenSnapshot.outputTokens,
    prevCacheReadTokens: prevTokenSnapshot.cacheReadTokens,
    tokenCountEvents,
    contextWindowTokens,
    primaryModel,
    modelsUsed: Array.from(modelsSet),
    lastTurnComplete,
    openTurns,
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

async function readTokenSnapshotBeforeOffset(
  filePath: string,
  byteOffset: number,
): Promise<TokenSnapshot> {
  const snapshot: TokenSnapshot = {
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
  };
  const modelsSet = new Set<string>();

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

      snapshot.activity = nextActivity(snapshot.activity, entry);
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

      const total = info.total_token_usage as RawTokenUsage | undefined;
      if (total) {
        snapshot.prevInputTokens = snapshot.inputTokens;
        snapshot.prevOutputTokens = snapshot.outputTokens;
        snapshot.prevCacheReadTokens = snapshot.cacheReadTokens;
        // Codex input_tokens INCLUDES cached_input_tokens — subtract to avoid double-counting
        const rawInput = total.input_tokens ?? 0;
        const cached = total.cached_input_tokens ?? 0;
        snapshot.inputTokens = rawInput - cached;
        snapshot.outputTokens = (total.output_tokens ?? 0) + (total.reasoning_output_tokens ?? 0);
        snapshot.cacheReadTokens = cached;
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

  snapshot.modelsUsed = Array.from(modelsSet);
  return snapshot;
}
