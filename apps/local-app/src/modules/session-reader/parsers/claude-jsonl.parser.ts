import * as fs from 'node:fs';
import * as readline from 'node:readline';
import { withoutFollowNote } from '../../../common/follow-note';
import { createLogger } from '../../../common/logging/logger';
import type {
  UnifiedMessage,
  UnifiedContentBlock,
  UnifiedToolCall,
  UnifiedToolResult,
  TokenUsage,
  UnifiedMetrics,
  PhaseTokenBreakdown,
} from '../dtos/unified-session.types';
import type { PricingServiceInterface } from '../services/pricing.interface';
import type { TailDescriptor } from '../adapters/session-reader-adapter.interface';
import {
  classifyClaudeTurnEntry,
  ClaudeQuestions,
  foldMainThread,
  type ClaudeMainFold,
  type ClaudeRequestUsage,
  type ClaudeTurnEvidence,
} from './claude-turn-evidence';
import { estimateMessageTokens } from '../adapters/utils/estimate-content-tokens';
import { isToolResultOnlyMessage } from '../adapters/utils/tool-result-fold';
import { applyTurnSteps } from '../adapters/utils/turn-steps';
import type { TurnStep } from '../adapters/utils/turn-steps';
import { lastCompleteLineEnd, noLines } from './bounded-line-read';

import { addUsage, count, failedUsage, usageRecords, usageTime } from '../usage/jsonl-usage';
import { EXTRACT_LIMITATIONS } from '../usage/usage-extract.types';
import type { ModelUsage, UsageExtract } from '../usage/usage-extract.types';

const logger = createLogger('ClaudeJsonlParser');

/** Maximum allowed line length in bytes (10 MB) */
const MAX_LINE_BYTES = 10 * 1024 * 1024;

/** Filtered entry types that are not converted to messages */
const FILTERED_TYPES = new Set(['summary', 'file-history-snapshot', 'queue-operation', 'progress']);

// ---------------------------------------------------------------------------
// Raw JSONL types
// ---------------------------------------------------------------------------

interface RawUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

interface RawContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  signature?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: string | unknown[];
  is_error?: boolean;
  source?: { type?: string; media_type?: string; data?: string };
}

interface RawClaudeEntry {
  type: string;
  uuid?: string;
  requestId?: string;
  isApiErrorMessage?: boolean;
  parentUuid?: string | null;
  isSidechain?: boolean;
  agentId?: string;
  timestamp?: string;
  attachment?: {
    type?: string;
    commandMode?: string;
    origin?: { kind?: string };
    prompt?: unknown;
  };
  message?: {
    role?: string;
    content?: string | RawContentBlock[];
    model?: string;
    id?: string;
    usage?: RawUsage;
    stop_reason?: string | null;
  };
  isMeta?: boolean;
  isCompactSummary?: boolean;
  subtype?: string;
  durationMs?: number;
  /** Links subagent's first user entry back to parent's Task tool_use block */
  sourceToolUseID?: string;
}

// ---------------------------------------------------------------------------
// An entry without an ID cannot be matched to another entry.
export function requestUsage(entry: RawClaudeEntry): ClaudeRequestUsage | undefined {
  const msg = entry.message;
  if (
    entry.type !== 'assistant' ||
    !msg?.usage ||
    msg.model === '<synthetic>' ||
    entry.isApiErrorMessage
  )
    return;
  const counts = {
    input: count(msg.usage.input_tokens),
    output: count(msg.usage.output_tokens),
    cacheRead: count(msg.usage.cache_read_input_tokens),
    cacheWrite: count(msg.usage.cache_creation_input_tokens),
  };
  if (Object.values(counts).every((value) => value === null)) return;
  return {
    key: msg.id ? JSON.stringify([msg.id, entry.requestId]) : '',
    counts,
    model: typeof msg.model === 'string' ? msg.model : '',
    at: usageTime(entry.timestamp),
    ...(typeof entry.agentId === 'string' && entry.agentId && { agent: entry.agentId }),
  };
}

export function extractClaudeUsage(
  jsonl: string,
): UsageExtract & Pick<ClaudeParseResult, 'inlineRequests'> {
  const inlineRequests = new Map<string | number, ClaudeRequestUsage>();
  const requests = new Map<string | number, ClaudeRequestUsage>();
  let subagents = false;
  let unreported = false;
  let unreadable = false;
  const entries = usageRecords(jsonl) as RawClaudeEntry[] | null;
  if (!entries) return failedUsage();
  for (const entry of entries) {
    if (entry.type !== 'assistant') continue;
    const blocks = entry.message?.content;
    if (
      Array.isArray(blocks) &&
      blocks.some(
        (block) => block?.type === 'tool_use' && (block.name === 'Task' || block.name === 'Agent'),
      )
    )
      subagents = true;
    const request = requestUsage(entry);
    if (request) {
      const target = entry.isSidechain ? inlineRequests : requests;
      target.set(request.key || target.size, request);
    } else if (
      !entry.isSidechain &&
      entry.message?.model !== '<synthetic>' &&
      !entry.isApiErrorMessage
    ) {
      unreported = true;
      unreadable ||= !!entry.message?.usage;
    }
  }
  const inline = inlineRequests.size ? { inlineRequests } : {};
  // With no measured request, a usage block without one readable count is a malformed record.
  if (!requests.size && unreadable) return { ...failedUsage(), ...inline };
  const models = new Map<string, ModelUsage>();
  for (const { model, counts, at } of requests.values())
    addUsage(models, model, 'request', counts, at, true);
  const limitations: string[] = [];
  if (subagents) limitations.push(EXTRACT_LIMITATIONS.subagentsNotIncluded);
  if (!requests.size && unreported) limitations.push(EXTRACT_LIMITATIONS.ownUsagePending);
  return { ...inline, ok: true, models: [...models.values()], limitations, continuity: null };
}

// Compaction tracking state
// ---------------------------------------------------------------------------

interface CompactionState {
  lastMainAssistantInputTokens: number;
  awaitingPostCompaction: boolean;
  phases: PhaseTokenBreakdown[];
  compactionCount: number;
  currentPhaseNumber: number;
  lastCompactionMessageId?: string;
}

// ---------------------------------------------------------------------------
// Parse result
// ---------------------------------------------------------------------------

export interface ClaudeParseResult {
  messages: UnifiedMessage[];
  metrics: UnifiedMetrics;
  bytesRead: number;
  warnings?: string[];
  /**
   * Metrics-only lane seed extras (populated regardless of `retainMessages`). `tail` and the
   * timestamps are absent when the parse produced no messages. `visibleContextTokensMerge` is
   * the MERGE-term visible-context sum (content after the last compact summary, excluding it),
   * which differs from `metrics.visibleContextTokens` (the parser counts the compact summary).
   */
  tail?: TailDescriptor;
  firstMessageTimestamp?: number;
  lastMessageTimestamp?: number;
  visibleContextTokensMerge: number;
  recentSteps?: TurnStep[];
  /** Latest main-thread turn evidence, including the baseline; null when there is none. */
  turn: ClaudeTurnEvidence | null;
  questions: ClaudeQuestions;
  lastUsage?: ClaudeRequestUsage;
  inlineRequests?: ReadonlyMap<string | number, ClaudeRequestUsage>;
  mainFold?: ClaudeMainFold;
}

// ---------------------------------------------------------------------------
// Parser options
// ---------------------------------------------------------------------------

export interface ClaudeParseOptions {
  maxMessages?: number;
  byteOffset?: number;
  /** Exclusive upper byte bound; an unterminated final line inside it is held back. */
  endByteOffset?: number;
  includeToolCalls?: boolean;
  pricingService?: PricingServiceInterface;
  /** Metrics-only scan: preserve coalescing state without retaining the full message array. */
  retainMessages?: boolean;
  /** Turn evidence of the bytes before `byteOffset`, from the previous parse. */
  turnBaseline?: ClaudeTurnEvidence | null;
  questionsBaseline?: ClaudeQuestions;
  usageBaseline?: ClaudeRequestUsage;
  inlineBaseline?: ClaudeParseResult['inlineRequests'];
  /** Main-thread fold of the bytes before `byteOffset`, from the previous parse. */
  mainFoldBaseline?: ClaudeMainFold;
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

export async function parseClaudeJsonl(
  filePath: string,
  options?: ClaudeParseOptions,
): Promise<ClaudeParseResult> {
  const byteOffset = options?.byteOffset ?? 0;
  const endByteOffset = options?.endByteOffset;
  const maxMessages = options?.maxMessages;
  const includeToolCalls = options?.includeToolCalls ?? true;
  const pricing = options?.pricingService;
  const retainMessages = options?.retainMessages ?? true;

  const messages: UnifiedMessage[] = [];
  let messageCount = 0;
  // Displayed count: main-thread messages after the main-thread fold, continuing the baseline.
  let mainThreadMessageCount = 0;
  let mainFold = options?.mainFoldBaseline;
  const inlineRequests = new Map(options?.inlineBaseline);

  // Token accumulators
  let lastUsage = options?.usageBaseline;
  const requests = new Map<string, ClaudeRequestUsage>();
  if (lastUsage?.key) requests.set(lastUsage.key, lastUsage);
  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let totalCacheCreation = 0;
  let costUsd = 0;

  // Timestamp tracking
  let firstTimestamp: Date | undefined;
  let lastTimestamp: Date | undefined;

  // Model tracking
  let primaryModel = '';
  const modelsSet = new Set<string>();

  // Compaction tracking
  const compaction: CompactionState = {
    lastMainAssistantInputTokens: 0,
    awaitingPostCompaction: false,
    phases: [],
    compactionCount: 0,
    currentPhaseNumber: 1,
  };

  // Visible context. `visibleContextTokens` is the parser meaning (counts the compact summary
  // itself); `visibleContextTokensMerge` mirrors `estimateVisibleFromMessages` (excludes it), the
  // value the incremental merge uses — tracked here so the lane seed matches the merged path.
  let visibleContextTokens = 0;
  let visibleContextTokensMerge = 0;
  let totalContextTokens = 0;

  // The lane folds against the structural tail but dates only main-thread messages.
  let firstMessageTimestamp: Date | undefined;
  let lastMessageTimestamp: Date | undefined;
  let lastMessage: UnifiedMessage | undefined;
  let recentSteps: TurnStep[] | undefined = retainMessages ? undefined : [];

  // Ongoing detection: track last assistant stop_reason
  let lastAssistantStopReason: string | null = null;
  const questions = new ClaudeQuestions(options?.questionsBaseline);
  let turn: ClaudeTurnEvidence | null = options?.turnBaseline ?? null;

  // Tool-result folding: the last assistant message pushed (per stream), so a standalone
  // user(tool_result) entry folds onto it instead of being counted as its own message.
  let lastAssistantMessage: UnifiedMessage | null = null;

  // Stop reason of `lastAssistantMessage` (or of the most-recently-merged continuation
  // entry). A continuation assistant only coalesces when this is NOT 'end_turn': a completed
  // turn followed by another assistant with no user between is a genuinely separate turn
  // (retry/continuation), not a tool continuation, so it must start a new message.
  let lastAssistantMessageStopReason: string | null = null;

  // Warning accumulation
  let oversizedLineCount = 0;

  // Byte tracking
  let bytesRead = byteOffset;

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

  try {
    for await (const line of rl ?? noLines()) {
      const lineBytes = Buffer.byteLength(line, 'utf8') + 1; // +1 for newline
      bytesRead += lineBytes;

      // Skip empty lines
      if (!line.trim()) continue;

      // Max line length guard
      if (lineBytes > MAX_LINE_BYTES) {
        logger.warn(
          { filePath, lineBytes, byteOffset: bytesRead - lineBytes, snippet: line.slice(0, 200) },
          'Skipping oversized JSONL line (>10MB)',
        );
        oversizedLineCount++;
        continue;
      }

      // Parse JSON
      let entry: RawClaudeEntry;
      try {
        entry = JSON.parse(line);
      } catch {
        logger.warn({ filePath }, 'Skipping malformed JSONL line');
        continue;
      }

      // Skip filtered types
      if (!entry.type || FILTERED_TYPES.has(entry.type)) continue;

      // Skip system entries (extract nothing for now)
      if (entry.type === 'system') continue;

      const attachment = entry.attachment;
      if (
        entry.type === 'attachment' &&
        attachment?.type === 'queued_command' &&
        attachment.commandMode === 'prompt' &&
        attachment.origin?.kind === 'human' &&
        typeof attachment.prompt === 'string'
      ) {
        // Human input queued during a tool turn must break the assistant fold just
        // like ordinary user input; task notifications must never enter this path.
        entry = {
          type: 'user',
          uuid: entry.uuid,
          parentUuid: entry.parentUuid,
          isSidechain: entry.isSidechain,
          timestamp: entry.timestamp,
          message: { role: 'user', content: attachment.prompt },
        };
      }

      // Only process user and assistant
      if (entry.type !== 'user' && entry.type !== 'assistant') continue;

      // Track timestamps
      const ts = entry.timestamp ? new Date(entry.timestamp) : new Date();
      if (!entry.isSidechain) {
        if (!firstTimestamp || ts < firstTimestamp) firstTimestamp = ts;
        if (!lastTimestamp || ts > lastTimestamp) lastTimestamp = ts;
      }

      const msg = entry.message;
      if (!msg) continue;

      // Build unified message
      const unified = buildUnifiedMessage(entry, ts, includeToolCalls);
      if (!unified) continue;

      questions.observe(unified);
      const turnOpen = classifyClaudeTurnEntry(unified);
      if (turnOpen !== null) turn = { open: turnOpen, atMs: ts.getTime() };

      if (!entry.isSidechain) {
        const contentTokens = estimateMessageTokens(unified.content);
        visibleContextTokens += contentTokens;
        visibleContextTokensMerge += contentTokens;
      }

      // Process assistant-specific metrics
      const request = requestUsage(entry);
      if (request && entry.isSidechain) {
        inlineRequests.set(request.key || inlineRequests.size, request);
      } else if (request) {
        const previous = request.key ? requests.get(request.key) : undefined;
        if (request.key) requests.set(request.key, request);
        lastUsage = request;
        const input = request.counts.input ?? 0;
        const output = request.counts.output ?? 0;
        const cacheRead = request.counts.cacheRead ?? 0;
        const cacheCreation = request.counts.cacheWrite ?? 0;

        // Both the cache and the turn fold add slice usage. Context still needs the absolute value.
        unified.usage = {
          input: input - (previous?.counts.input ?? 0),
          output: output - (previous?.counts.output ?? 0),
          cacheRead: cacheRead - (previous?.counts.cacheRead ?? 0),
          cacheCreation: cacheCreation - (previous?.counts.cacheWrite ?? 0),
        };
        totalInput += unified.usage.input;
        totalOutput += unified.usage.output;
        totalCacheRead += unified.usage.cacheRead;
        totalCacheCreation += unified.usage.cacheCreation;

        if (pricing && request.model) {
          costUsd += pricing.calculateMessageCost(
            request.model,
            input,
            output,
            cacheRead,
            cacheCreation,
          );
        }
        if (pricing && previous?.model) {
          const old = previous.counts;
          costUsd -= pricing.calculateMessageCost(
            previous.model,
            old.input ?? 0,
            old.output ?? 0,
            old.cacheRead ?? 0,
            old.cacheWrite ?? 0,
          );
        }

        // Model tracking
        if (msg.model && msg.model !== '<synthetic>') {
          primaryModel = msg.model;
          modelsSet.add(msg.model);
        }

        // Last assistant stop_reason for ongoing detection
        lastAssistantStopReason = msg.stop_reason ?? null;

        // Compaction tracking
        const inputTokens = input + cacheRead + cacheCreation;

        if (compaction.awaitingPostCompaction) {
          // Record post-compaction on current phase
          const currentPhase = compaction.phases[compaction.phases.length - 1];
          if (currentPhase) {
            currentPhase.postCompaction = inputTokens;
            currentPhase.contribution =
              currentPhase.peakTokens -
              (compaction.phases.length > 1
                ? (compaction.phases[compaction.phases.length - 2]?.postCompaction ?? 0)
                : 0);
          }
          // Start new phase
          compaction.currentPhaseNumber++;
          compaction.awaitingPostCompaction = false;
        }

        compaction.lastMainAssistantInputTokens = inputTokens;
        totalContextTokens = input + output + cacheRead + cacheCreation;
      }

      // Compaction detection (user compact summary)
      if (entry.type === 'user' && entry.isCompactSummary && !entry.isSidechain) {
        // Record pre-compaction peak
        compaction.phases.push({
          phaseNumber: compaction.currentPhaseNumber,
          contribution: 0, // computed when post-compaction arrives
          peakTokens: compaction.lastMainAssistantInputTokens,
          compactionMessageId: entry.uuid,
        });
        compaction.compactionCount++;
        compaction.awaitingPostCompaction = true;
      }

      // Continuation calls still count when their entry folds into an earlier assistant message.
      if (recentSteps) recentSteps = applyTurnSteps(recentSteps, [unified], 'claude');

      if (!entry.isSidechain) {
        const main = foldMainThread(mainFold, unified);
        if (!main.folds) mainThreadMessageCount++;
        mainFold = main.next;
      }

      // Fold a standalone user(tool_result) entry onto the preceding assistant turn
      // instead of pushing it as its own message. Tool plumbing is not a conversational
      // message the user reads, and counting it inflates metrics.messageCount → the mobile
      // unread badge (transcript-watcher.service.ts getLastKnownMessageCount). This mirrors
      // the Codex flushPendingToolResults fold (codex-jsonl.parser.ts) and matches
      // OpenCode/Gemini, which already fold tool results into the owning turn. A user entry
      // with REAL text is left alone. The count is reduced by NOT pushing — so the hard
      // invariant messageCount === messages.length is preserved (never decoupled).
      if (
        isToolResultOnlyMessage(unified) &&
        lastAssistantMessage &&
        lastAssistantMessage.isSidechain === unified.isSidechain &&
        lastAssistantMessageStopReason !== 'end_turn'
      ) {
        lastAssistantMessage.content.push(...unified.content);
        lastAssistantMessage.toolResults.push(...unified.toolResults);
        // No extra token accounting: visibleContextTokens already counted unified.content
        // above (non-sidechain); the fold only MOVES those blocks onto the assistant.
        continue;
      }
      // The end_turn guard above mirrors the continuation fold (over-merge boundary): a
      // tool_result that follows a COMPLETED turn (stop_reason === 'end_turn') cannot belong
      // to it — well-formed transcripts only emit tool_results after a 'tool_use' assistant —
      // so it is left to push as its own message rather than glued onto an unrelated turn.

      // Coalesce a continuation assistant entry — the assistant turn that RESUMES after a
      // tool_result — onto the preceding assistant message instead of counting it as a new
      // turn. Claude emits N+1 assistant entries for an N-round tool turn; folding the
      // continuations collapses them into ONE assistant message so messageCount tracks
      // conversational turns, not tool rounds (cross-provider parity). Mirrors the tool_result
      // fold above; messageCount === messages.length stays intact (reduced by NOT pushing).
      // Over-merge guards: a preceding stop_reason === 'end_turn' is a completed turn (a
      // retry/new continuation, NOT a tool continuation) and starts a new message; a sidechain
      // mismatch — and a real user / compact-summary between, which both null out
      // lastAssistantMessage — also break the chain. Usage MUST be summed or the per-chunk
      // token metrics (chunk-builder.ts computeChunkMetrics) undercount the merged turn.
      if (
        entry.type === 'assistant' &&
        lastAssistantMessage &&
        lastAssistantMessage.isSidechain === unified.isSidechain &&
        lastAssistantMessageStopReason !== 'end_turn'
      ) {
        lastAssistantMessage.content.push(...unified.content);
        lastAssistantMessage.toolCalls.push(...unified.toolCalls);
        lastAssistantMessage.toolResults.push(...unified.toolResults);
        mergeUsage(lastAssistantMessage, unified.usage);
        lastAssistantMessageStopReason = msg.stop_reason ?? null;
        // Keep the persisted signal in sync with the merged turn (read at the cache boundary).
        lastAssistantMessage.stopReason = lastAssistantMessageStopReason;
        lastAssistantMessage.lastEntryAtMs = ts.getTime();
        continue;
      }

      messageCount++;
      if (retainMessages) messages.push(unified);
      // Positional first/last message for the lane seed (kept even without retained messages);
      // a later continuation coalesces into `lastMessage` in place, so its timestamp is stable.
      if (!entry.isSidechain) {
        firstMessageTimestamp ??= ts;
        lastMessageTimestamp = ts;
      }
      lastMessage = unified;

      // Track the fold target + its stop_reason. A real user / compact-summary message (or a
      // tool_result with no preceding assistant, pushed as a fallback above) ends the
      // assistant turn, so a later continuation / tool_result must not fold across it.
      if (entry.type === 'assistant') {
        lastAssistantMessage = unified;
        lastAssistantMessageStopReason = msg.stop_reason ?? null;
      } else {
        lastAssistantMessage = null;
        lastAssistantMessageStopReason = null;
      }

      if (entry.type === 'user' && entry.isCompactSummary && !entry.isSidechain) {
        // Reset visible context to compact summary tokens only (parser meaning); the merge
        // meaning drops the compact summary itself, so its running sum resets to zero.
        visibleContextTokens = estimateMessageTokens(unified.content);
        visibleContextTokensMerge = 0;
      }

      // Check max messages limit
      if (maxMessages && messageCount >= maxMessages) break;
    }
  } finally {
    rl?.close();
    stream?.destroy();
  }

  // Finalize phases: add final phase only when last postCompaction > 0
  const lastPhase = compaction.phases[compaction.phases.length - 1];
  if (
    compaction.phases.length > 0 &&
    lastPhase?.postCompaction !== undefined &&
    lastPhase.postCompaction > 0
  ) {
    const finalContribution = compaction.lastMainAssistantInputTokens - lastPhase.postCompaction;
    compaction.phases.push({
      phaseNumber: compaction.currentPhaseNumber,
      contribution: finalContribution,
      peakTokens: compaction.lastMainAssistantInputTokens,
    });
  } else if (compaction.phases.length === 0) {
    // No compactions: single phase = total input
    compaction.phases.push({
      phaseNumber: 1,
      contribution: compaction.lastMainAssistantInputTokens,
      peakTokens: compaction.lastMainAssistantInputTokens,
    });
  }

  // Fix first phase contribution (no predecessor)
  if (compaction.phases.length > 0 && compaction.compactionCount > 0) {
    compaction.phases[0].contribution = compaction.phases[0].peakTokens;
  }

  // Total context consumption
  const totalContextConsumption = compaction.phases.reduce((sum, p) => sum + p.contribution, 0);

  // Duration
  const durationMs =
    firstTimestamp && lastTimestamp ? lastTimestamp.getTime() - firstTimestamp.getTime() : 0;

  // Ongoing detection: the turn evidence when there is any.
  const isOngoing = turn
    ? turn.open
    : lastAssistantStopReason === null || lastAssistantStopReason === 'tool_use';

  // Context window from pricing
  const contextWindowTokens = pricing ? pricing.getContextWindowSize(primaryModel) : 200_000;

  // Models used (only populated if >1)
  const modelsUsed = modelsSet.size > 1 ? Array.from(modelsSet) : undefined;

  const totalTokens = totalInput + totalOutput + totalCacheRead + totalCacheCreation;

  const metrics: UnifiedMetrics = {
    inputTokens: totalInput,
    outputTokens: totalOutput,
    cacheReadTokens: totalCacheRead,
    cacheCreationTokens: totalCacheCreation,
    totalTokens,
    totalContextConsumption,
    compactionCount: compaction.compactionCount,
    phaseBreakdowns: compaction.phases,
    visibleContextTokens,
    totalContextTokens,
    contextWindowTokens,
    costUsd,
    primaryModel,
    modelsUsed,
    durationMs,
    messageCount,
    ...(mainThreadMessageCount !== messageCount && { mainThreadMessageCount }),
    isOngoing,
  };

  const warnings: string[] = [];
  if (oversizedLineCount > 0) {
    warnings.push(
      `Skipped ${oversizedLineCount} oversized line${oversizedLineCount > 1 ? 's' : ''} (>10MB each)`,
    );
  }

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
    warnings: warnings.length > 0 ? warnings : undefined,
    tail,
    firstMessageTimestamp: firstMessageTimestamp?.getTime(),
    lastMessageTimestamp: lastMessageTimestamp?.getTime(),
    visibleContextTokensMerge,
    recentSteps,
    turn,
    questions,
    lastUsage,
    ...(inlineRequests.size && { inlineRequests }),
    ...(mainFold && { mainFold }),
  };
}

// ---------------------------------------------------------------------------
// Usage merge
// ---------------------------------------------------------------------------

/**
 * Sum a coalesced continuation entry's token usage onto the assistant message it folds
 * into. Without this, chunk-builder.ts computeChunkMetrics (which sums per-message usage)
 * would undercount the merged turn — only the first entry's usage would survive on the
 * single coalesced message. Session-level totals accumulate independently per entry, so
 * they are unaffected.
 */
function mergeUsage(target: UnifiedMessage, addition: TokenUsage | undefined): void {
  if (!addition) return;
  if (!target.usage) {
    target.usage = { ...addition };
    return;
  }
  target.usage = {
    input: target.usage.input + addition.input,
    output: target.usage.output + addition.output,
    cacheRead: target.usage.cacheRead + addition.cacheRead,
    cacheCreation: target.usage.cacheCreation + addition.cacheCreation,
  };
}

// ---------------------------------------------------------------------------
// Message builder
// ---------------------------------------------------------------------------

function buildUnifiedMessage(
  entry: RawClaudeEntry,
  timestamp: Date,
  includeToolCalls: boolean,
): UnifiedMessage | null {
  const msg = entry.message;
  if (!msg) return null;

  const role = entry.type === 'assistant' ? 'assistant' : 'user';
  const id = entry.uuid ?? '';
  const parentId = entry.parentUuid ?? null;
  const isMeta = entry.isMeta ?? false;
  const isSidechain = entry.isSidechain ?? false;
  const isCompactSummary = entry.isCompactSummary ?? false;
  const model = msg.model;

  let content: UnifiedContentBlock[] = [];
  let toolCalls: UnifiedToolCall[] = [];
  let toolResults: UnifiedToolResult[] = [];
  if (entry.type === 'assistant') {
    // Extract content blocks from assistant message
    if (Array.isArray(msg.content)) {
      const extracted = extractAssistantContent(msg.content as RawContentBlock[], includeToolCalls);
      content = extracted.content;
      toolCalls = extracted.toolCalls;
    }
  } else if (entry.type === 'user') {
    if (typeof msg.content === 'string') {
      // Plain text user message
      content = [{ type: 'text', text: withoutFollowNote(msg.content) }];
    } else if (Array.isArray(msg.content)) {
      // Tool results or structured content
      const extracted = extractUserContent(msg.content as RawContentBlock[]);
      content = extracted.content;
      toolResults = extracted.toolResults;
    }
  }

  return {
    id,
    parentId,
    role,
    timestamp,
    content,
    model,
    toolCalls,
    toolResults,
    isMeta,
    isSidechain,
    isCompactSummary: isCompactSummary || undefined,
    sourceToolUseId: entry.sourceToolUseID || undefined,
    // Persist the turn-completion signal so the incremental cache-boundary fold can apply the
    // end_turn over-merge guard (a continuation in a later slice never folds onto a completed
    // tail). Only meaningful for assistant entries.
    stopReason: entry.type === 'assistant' ? (msg.stop_reason ?? null) : undefined,
  };
}

// ---------------------------------------------------------------------------
// Content extractors
// ---------------------------------------------------------------------------

function extractAssistantContent(
  rawContent: RawContentBlock[],
  includeToolCalls: boolean,
): { content: UnifiedContentBlock[]; toolCalls: UnifiedToolCall[] } {
  const content: UnifiedContentBlock[] = [];
  const toolCalls: UnifiedToolCall[] = [];

  for (const block of rawContent) {
    switch (block.type) {
      case 'text':
        if (block.text !== undefined) {
          content.push({ type: 'text', text: block.text });
        }
        break;

      case 'thinking':
        if (block.thinking !== undefined) {
          content.push({
            type: 'thinking',
            thinking: block.thinking,
            signature: block.signature,
          });
        }
        break;

      case 'tool_use':
        if (block.id && block.name) {
          if (includeToolCalls) {
            content.push({
              type: 'tool_call',
              toolCallId: block.id,
              toolName: block.name,
              input: (block.input as Record<string, unknown>) ?? {},
            });
          }
          toolCalls.push({
            id: block.id,
            name: block.name,
            input: (block.input as Record<string, unknown>) ?? {},
            isTask: block.name === 'Task',
            taskDescription:
              block.name === 'Task' ? (block.input?.description as string | undefined) : undefined,
            taskSubagentType:
              block.name === 'Task'
                ? (block.input?.subagent_type as string | undefined)
                : undefined,
          });
        }
        break;

      case 'image':
        if (block.source) {
          content.push({
            type: 'image',
            mediaType: block.source.media_type ?? 'image/png',
            data: block.source.data ?? '',
          });
        }
        break;
    }
  }

  return { content, toolCalls };
}

function extractUserContent(rawContent: RawContentBlock[]): {
  content: UnifiedContentBlock[];
  toolResults: UnifiedToolResult[];
} {
  const content: UnifiedContentBlock[] = [];
  const toolResults: UnifiedToolResult[] = [];

  for (const block of rawContent) {
    if (block.type === 'tool_result' && block.tool_use_id) {
      const resultContent = block.content ?? '';
      content.push({
        type: 'tool_result',
        toolCallId: block.tool_use_id,
        content: resultContent as string | unknown[],
        isError: block.is_error ?? false,
      });
      toolResults.push({
        toolCallId: block.tool_use_id,
        content: resultContent as string | unknown[],
        isError: block.is_error ?? false,
      });
    } else if (block.type === 'text' && block.text !== undefined) {
      content.push({ type: 'text', text: withoutFollowNote(block.text) });
    }
  }

  return { content, toolResults };
}
