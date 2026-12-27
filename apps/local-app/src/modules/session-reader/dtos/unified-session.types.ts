/**
 * Unified Session Model Types
 *
 * Provider-agnostic types that define the contract between session reader
 * adapters and the rest of the system. All adapters must produce these types
 * so the service layer and UI can consume data uniformly.
 */

import type {
  TextContentBlock,
  ThinkingContentBlock,
  ToolCallContentBlock,
  ToolResultContentBlock,
  ImageContentBlock,
  UnifiedContentBlock,
  UnifiedMessage,
} from './unified-message.types';

export type {
  TokenUsage,
  TextContentBlock,
  ThinkingContentBlock,
  ToolCallContentBlock,
  ToolResultContentBlock,
  ImageContentBlock,
  UnifiedContentBlock,
  UnifiedToolCall,
  UnifiedToolResult,
  UnifiedMessageRole,
  UnifiedMessage,
} from './unified-message.types';

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

export interface PhaseTokenBreakdown {
  phaseNumber: number;
  /** Tokens added in this phase */
  contribution: number;
  /** Pre-compaction peak token count */
  peakTokens: number;
  /** Post-compaction token count (undefined for last active phase) */
  postCompaction?: number;
  /** Links to compaction event for deterministic debugging */
  compactionMessageId?: string;
}

export interface NativeChildrenUsage {
  count: number;
  state: 'complete' | 'partial';
  limitations: string[];
  models: Array<{
    model: string;
    input: number | null;
    output: number | null;
    cacheRead: number | null;
    cacheWrite: number | null;
    costUsd: number;
  }>;
}

export interface UnifiedMetrics {
  nativeChildren?: NativeChildrenUsage;
  // Per-category token totals (aggregated across all messages)
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;

  // Cross-compaction context consumption
  totalContextConsumption: number;
  compactionCount: number;
  phaseBreakdowns: PhaseTokenBreakdown[];

  // Context snapshot
  /**
   * Estimated tokens from identifiable content injections in the current context
   * window (post-last-compaction). Recomputed from all messages on cache merge.
   */
  visibleContextTokens: number;
  /**
   * Total tokens from the last API call (input + output + cacheRead +
   * cacheCreation). Latest-state field: updated from incremental deltas when
   * assistant message observed (>0 guard in cache merge).
   */
  totalContextTokens: number;
  contextWindowTokens: number;
  /**
   * Optional breakdown of the context-window occupancy at the authoritative
   * snapshot (e.g. Copilot `session.shutdown` `systemTokens` /
   * `conversationTokens` / `toolDefinitionsTokens`). Undefined for providers
   * that do not report it. The parts sum to ~`totalContextTokens`.
   */
  contextBreakdown?: {
    system: number;
    conversation: number;
    toolDefinitions: number;
  };

  // Cost
  costUsd: number;
  /**
   * Provider-native cost figure alongside USD `costUsd` (e.g. Copilot AI Credits
   * from `session.shutdown` `modelMetrics[*].requests.cost`). Undefined when the
   * provider has no native cost metric. Not USD — do not conflate with `costUsd`.
   */
  nativeCost?: number;

  // Model identification
  primaryModel: string;
  modelsUsed?: string[];

  // Session metadata
  durationMs: number;
  messageCount: number;
  /** Display count when structural messages include inline sidechains. */
  mainThreadMessageCount?: number;
  isOngoing: boolean;
}

export function displayMessageCount(
  metrics: Pick<UnifiedMetrics, 'messageCount' | 'mainThreadMessageCount'>,
): number {
  return metrics.mainThreadMessageCount ?? metrics.messageCount;
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

export interface UnifiedSession {
  id: string;
  /** Internal presence title at this revision. Null clears it, absent uses the latest tool. */
  activityTitle?: string | null;
  providerName: string;
  filePath: string;
  messages: UnifiedMessage[];
  metrics: UnifiedMetrics;
  isOngoing: boolean;
  /** Semantic chunks (populated by chunk builder in Phase 2+) */
  chunks?: import('./unified-chunk.types').UnifiedChunk[];
  /** Degradation warnings when session data may be incomplete (e.g., oversized lines skipped) */
  warnings?: string[];
}

// ---------------------------------------------------------------------------
// Process (subagent resolution)
// ---------------------------------------------------------------------------

/** How a subagent file was matched to a parent Task tool call */
export type SubagentMatchMethod = 'result' | 'description' | 'positional';

/** A resolved subagent process linked to a parent session's Task tool call */
export interface UnifiedProcess {
  /** Unique identifier (e.g., "process-0") */
  id: string;
  /** The Task tool_use ID from the parent session */
  toolCallId: string;
  /** Task description from the parent's tool call input */
  description?: string;
  /** Subagent type from the parent's tool call input */
  subagentType?: string;
  /** Absolute path to the subagent JSONL file */
  filePath: string;
  /** Parsed subagent session */
  session: UnifiedSession;
  /** How this process was matched to the tool call */
  matchMethod: SubagentMatchMethod;
  /** Whether this process ran in parallel with another (100ms overlap) */
  isParallel: boolean;
}

// ---------------------------------------------------------------------------
// Type Guards
// ---------------------------------------------------------------------------

export function isTextContent(block: UnifiedContentBlock): block is TextContentBlock {
  return block.type === 'text';
}

export function isThinkingContent(block: UnifiedContentBlock): block is ThinkingContentBlock {
  return block.type === 'thinking';
}

export function isToolCallContent(block: UnifiedContentBlock): block is ToolCallContentBlock {
  return block.type === 'tool_call';
}

export function isToolResultContent(block: UnifiedContentBlock): block is ToolResultContentBlock {
  return block.type === 'tool_result';
}

export function isImageContent(block: UnifiedContentBlock): block is ImageContentBlock {
  return block.type === 'image';
}
