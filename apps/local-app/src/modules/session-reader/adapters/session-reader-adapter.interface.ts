/**
 * Session Reader Adapter Interface
 *
 * Defines the contract for provider-specific session file reading logic.
 * Each supported provider (claude, codex, opencode, agy, copilot) implements this interface
 * to encapsulate session discovery, parsing, and cost calculation.
 */

import * as fs from 'node:fs/promises';
import type {
  UnifiedSession,
  UnifiedMetrics,
  UnifiedMessage,
  UnifiedToolResult,
} from '../dtos/unified-session.types';
import type {
  TranscriptTurnState,
  TranscriptQuestionResult,
} from '../../events/signals/session-turn-signals';
import type { TurnStep } from './utils/turn-steps';

/**
 * A resolved reference to the source of a session's transcript data.
 *
 * Generalizes the source layer from "a transcript file path" to a source-ref
 * so non-file adapters (e.g. a single shared SQLite DB holding many sessions)
 * can locate the correct session via `providerSessionId`.
 *
 * NOTE: `kind` (source-type routing — does the size/watcher logic treat this as a
 * file on disk or a DB-backed source) is DISTINCT from `getFreshnessToken()`
 * (staleness detection). Do not conflate them.
 */
export interface SessionSourceRef {
  /**
   * Absolute path to the source container on disk. For file sources this is the
   * transcript file; for DB sources this is the `.db` container path (still a
   * real file, so it passes the path validator).
   */
  filePath: string;
  /**
   * Provider-specific session identifier. Required for DB sources to locate the
   * session inside a shared container; absent/ignored for one-file-per-session
   * adapters.
   */
  providerSessionId?: string;
  /** Provider name that owns this source (lowercased). */
  providerName: string;
  /** Source type: a single transcript file, or a row/range inside a DB container. */
  kind: 'file' | 'db';
}

/**
 * Default freshness token for file-backed sources: `{ mtimeMs, size, dev, ino }`.
 *
 * Used by `SessionCacheService` when an adapter does not implement
 * `getFreshnessToken()`. The token is treated as opaque by the cache (compared
 * via deep equality), so the exact shape only matters to whoever produces it.
 */
export async function defaultFileFreshnessToken(
  sourceRef: SessionSourceRef,
): Promise<{ mtimeMs: number; size: number; dev: number; ino: number }> {
  const stat = await fs.stat(sourceRef.filePath);
  return {
    mtimeMs: stat.mtime.getTime(),
    size: stat.size,
    dev: stat.dev,
    ino: stat.ino,
  };
}

/**
 * Context provided to the adapter for discovering session files
 */
export interface SessionDiscoveryContext {
  /** Absolute path to the project root */
  projectRoot: string;
  /** Optional transcript path persisted from hooks metadata */
  transcriptPath?: string;
  /** Optional provider-specific session identifier (e.g., Claude session ID) */
  providerSessionId?: string;
  /**
   * When the devchain session was launched. DB-backed adapters use this to
   * window-match the provider session created around launch time. Ignored by
   * one-file-per-session adapters.
   */
  sessionStartedAt?: Date;
  /** The devchain session id being discovered (diagnostics / disambiguation). */
  sessionId?: string;
}

/**
 * Information about a discovered session file
 */
export interface SessionFileInfo {
  /** Absolute path to the session file */
  filePath: string;
  /** Provider name that owns this file */
  providerName: string;
  /** Provider-specific session identifier extracted from the file */
  providerSessionId?: string;
  /** File size in bytes */
  sizeBytes: number;
  /** Last modification timestamp (ISO 8601 UTC) */
  lastModified: string;
}

/**
 * Options for parsing a session file
 */
export interface ParseOptions {
  /** Maximum number of messages to return (undefined = all) */
  maxMessages?: number;
  /** Byte offset to start reading from (for pagination) */
  byteOffset?: number;
  /**
   * Exclusive upper byte bound for the read (undefined = read to EOF). Delta adapters
   * pass the proven snapshot size so a file that grows mid-parse yields no bytes beyond
   * it, and an unterminated final line inside the bound is held back rather than consumed
   * (`nextByteOffset` then lands on that line's start). `byteOffset` must be a line
   * boundary; the bound need not be.
   */
  endByteOffset?: number;
  /** Whether to include tool call/result messages */
  includeToolCalls?: boolean;
  /**
   * Opaque per-adapter continuation state carried from the previous incremental result so the
   * adapter can resume without rescanning earlier bytes (Codex token baseline). Adapters that
   * do not use it ignore it.
   */
  continuationState?: unknown;
}

/**
 * Result of incremental parsing
 */
export interface IncrementalResult {
  /** Whether there are more messages beyond this batch */
  hasMore: boolean;
  /** Byte offset for the next read (pass back to ParseOptions.byteOffset) */
  nextByteOffset: number;
  /** Number of messages returned in this batch */
  messageCount: number;
  /** Raw parsed entries (adapter-specific, normalized by the service layer) */
  entries: unknown[];
  /** Metrics computed from the parsed entries (used by cache for incremental merge) */
  metrics?: UnifiedMetrics;
  /** Degradation warnings from the incremental parse (merged by cache service) */
  warnings?: string[];
  /** Current provider title after the slice, including activity-only events. */
  activityTitle?: string | null;
  /**
   * Opaque per-adapter continuation state to carry into the next incremental parse (see
   * {@link ParseOptions.continuationState}). The cache stores it on the entry and threads it
   * back; a full parse clears it. Absent for adapters that do not use it.
   */
  continuationState?: unknown;
}

/**
 * Provider-agnostic metadata extracted from a candidate transcript file's content.
 *
 * Populated by adapters that implement the optional
 * {@link SessionReaderAdapter.extractCandidateMetadata} method. The discovery
 * pipeline uses these fields for candidate matching (provider session id,
 * workspace path, timestamp) without any provider-specific knowledge. Each field
 * is optional — the adapter surfaces only what its native format carries.
 */
export interface TranscriptCandidateMetadata {
  isSubagent?: boolean;
  /** Provider-specific session identifier parsed from the file content. */
  providerSessionId?: string;
  /** Absolute workspace path the session was launched from. */
  workspacePath?: string;
  /** Session start timestamp as encoded in the file (ISO 8601 or provider-native). */
  timestamp?: string;
}

/**
 * Minimal projection of the merged TAIL message that the incremental boundary fold reads.
 * The watcher's metrics-only lane keeps this instead of the whole tail message so it can
 * decide folds without retaining bodies.
 */
export interface TailDescriptor {
  role: UnifiedMessage['role'];
  isSidechain: boolean;
  /** Persisted turn-completion signal; `end_turn` blocks a further assistant fold. */
  stopReason: string | null;
  isCompactSummary: boolean;
}

/**
 * O(1) state a metrics-only scan yields so the watcher lane can resume incremental merges
 * from a line boundary without retaining messages. Timestamps are epoch ms of the POSITIONAL
 * first/last message (what `mergeMetrics` uses for `durationMs`), not min/max entry times.
 */
export interface LaneSeed {
  /** Exclusive end byte offset of the scanned prefix (a line boundary). */
  endOffset: number;
  /** Descriptor of the last merged message; absent when the scan produced no messages. */
  tail?: TailDescriptor;
  /** Epoch ms of the first message; absent when there are none. */
  firstMessageTimestamp?: number;
  /** Epoch ms of the last message; absent when there are none. */
  lastMessageTimestamp?: number;
  /**
   * Visible-context tokens in MERGE terms: content after the last compact summary, which is
   * itself excluded (mirrors `estimateVisibleFromMessages`, not the parser's own counter).
   */
  visibleContextTokens: number;
  messageCount: number;
  /** Latest tool steps in the current turn, newest first. */
  recentSteps?: TurnStep[];
  activityTitle?: string | null;
  /** Opaque continuation state to carry into the next incremental parse (Codex token baseline). */
  continuationState?: unknown;
}

export interface AdapterSummaryResult {
  /** Complete wire-compatible metrics; fields named in approximateFields are best-effort. */
  metrics: UnifiedMetrics;
  /** Parser degradation warnings, when the lightweight read could not be fully exact. */
  warnings?: string[];
  /** Fields guaranteed to match parseFullSession for the same source revision. */
  exactFields: readonly (keyof UnifiedMetrics)[];
  /** Fields that may lag or use a documented proxy until the next full parse. */
  approximateFields?: readonly (keyof UnifiedMetrics)[];
  /**
   * O(1) seed state for the watcher's metrics-only lane (file+delta adapters only). Absent for
   * adapters that do not support the lane (snapshot/db); the watcher then keeps its body path.
   */
  laneSeed?: LaneSeed;
}

export const EXACT_SUMMARY_FIELDS = [
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheCreationTokens',
  'totalTokens',
  'totalContextConsumption',
  'compactionCount',
  'phaseBreakdowns',
  'visibleContextTokens',
  'totalContextTokens',
  'contextWindowTokens',
  'contextBreakdown',
  'costUsd',
  'nativeCost',
  'primaryModel',
  'modelsUsed',
  'durationMs',
  'messageCount',
  'isOngoing',
] as const satisfies readonly (keyof UnifiedMetrics)[];

/**
 * Provider-agnostic adapter interface for reading session files.
 *
 * Each provider (claude, codex, opencode, agy, copilot) implements this to encapsulate
 * discovery, parsing, cost calculation, and watch-path resolution.
 */
export interface SessionReaderAdapter {
  /** Provider name (e.g., 'claude', 'codex', 'agy') */
  readonly providerName: string;

  /**
   * How parseIncremental results should be merged by the cache service.
   *
   * - `delta`: parseIncremental returns only new entries since last offset.
   * - `snapshot`: parseIncremental returns a full session snapshot.
   */
  readonly incrementalMode: 'delta' | 'snapshot';

  /**
   * Source type this adapter reads from. Drives `SessionSourceRef.kind`
   * (size_bytes / watcher routing). Defaults to `'file'` when omitted, so
   * existing file adapters need no change.
   */
  readonly sourceKind?: 'file' | 'db';

  /**
   * Opt-in: the adapter's `metrics.contextWindowTokens` is the provider's own window (a runtime
   * report or the provider's model catalog), so the service ranks it above the pricing catalog.
   */
  readonly reportsContextWindow?: true;

  /** Allowed root directories for session file access (security boundary) */
  readonly allowedRoots: string[];

  /**
   * Discover session files for the given context
   *
   * @param context - Discovery context with project root and optional hints
   * @returns Array of discovered session file info
   */
  discoverSessionFile(context: SessionDiscoveryContext): Promise<SessionFileInfo[]>;

  /**
   * Parse an entire session file and return raw entries
   *
   * @param filePath - Absolute path to the session file
   * @param options - Parse options (max messages, include tool calls, etc.)
   * @returns Incremental result with parsed entries
   */
  parseSessionFile(filePath: string, options?: ParseOptions): Promise<IncrementalResult>;

  /**
   * Parse a session file incrementally from a byte offset
   *
   * @param filePath - Absolute path to the session file
   * @param options - Parse options with byteOffset for incremental reads
   * @param sourceRef - Resolved source reference (carries `providerSessionId`
   *   for DB-backed adapters). Optional for backward compatibility: file
   *   adapters that key solely on `filePath` may ignore it.
   * @returns Incremental result with new entries since the offset
   */
  parseIncremental(
    filePath: string,
    options: ParseOptions,
    sourceRef?: SessionSourceRef,
  ): Promise<IncrementalResult>;

  /**
   * Continuation state that a full parse of `session` ends with, for adapters that can derive it
   * from the parsed messages (Claude turn evidence). Without it, a full parse clears the state.
   */
  continuationFromSession?(session: UnifiedSession): unknown;

  questionResult?(continuationState: unknown): TranscriptQuestionResult | undefined;
  /** Presence opts into transcript turn signals, including passes with no new message. */
  turnState?(metrics: UnifiedMetrics, continuationState: unknown): TranscriptTurnState | null;

  /**
   * Get filesystem paths to watch for changes (new sessions, file updates)
   *
   * @param projectRoot - Absolute path to the project root
   * @returns Array of absolute paths or glob patterns to watch
   */
  getWatchPaths(projectRoot: string): string[];

  /**
   * Calculate cost for the given entries
   *
   * @param entries - Raw parsed entries from parseSessionFile or parseIncremental
   * @param model - Model identifier for pricing lookup
   * @returns Total cost in USD
   */
  calculateCost(entries: unknown[], model: string): number;

  /**
   * Parse a full session file into a UnifiedSession.
   *
   * @param filePath - Absolute path to the session file
   * @param sourceRef - Resolved source reference (carries `providerSessionId`
   *   for DB-backed adapters). Optional for backward compatibility: file
   *   adapters that key solely on `filePath` may ignore it.
   * @returns Fully parsed session with messages, metrics, and metadata
   */
  parseFullSession(filePath: string, sourceRef?: SessionSourceRef): Promise<UnifiedSession>;

  /**
   * Read complete summary metrics without constructing a UnifiedSession message graph.
   *
   * Optional capability: absence, a `null` result, or an exception means the source is
   * unavailable for a lightweight read and callers must fall back to parseFullSession.
   * Implementations must declare any non-parity fields in `approximateFields`; every other
   * metric is required to match a full parse at the same source revision.
   */
  getSummary?(sourceRef: SessionSourceRef): Promise<AdapterSummaryResult | null>;

  /**
   * Compute an opaque freshness token for the source. The cache compares tokens
   * by deep equality to decide whether cached data is stale — the token is never
   * introspected, so its shape is adapter-defined (file: `{ mtimeMs, size, dev, ino }`,
   * DB: e.g. `{ count, maxUpdated }`).
   *
   * Optional: when omitted, the cache falls back to {@link defaultFileFreshnessToken}.
   *
   * @param sourceRef - Resolved source reference
   */
  getFreshnessToken?(sourceRef: SessionSourceRef): Promise<unknown>;

  /**
   * Read one tool result from the source without the parse-time output cap.
   *
   * Required for adapters whose parse caps tool output (`isTruncated` with the original
   * `fullLength`); the parsed session keeps the capped value. Returns null when the source
   * no longer holds the result.
   */
  readFullToolResult?(
    sourceRef: SessionSourceRef,
    toolCallId: string,
  ): Promise<UnifiedToolResult | null>;

  /**
   * Extract candidate-discovery metadata from raw transcript content (file head).
   *
   * Optional: when implemented, the transcript discovery pipeline uses the
   * returned metadata to match candidates by provider session id, workspace
   * path, and timestamp — with zero provider-specific knowledge in the pipeline.
   * When omitted, the pipeline skips metadata-based matching for this provider.
   *
   * @param content - Raw file content (typically the first few KB)
   * @returns Extracted metadata, or `undefined` when no metadata is present
   *   (malformed content, missing session header, etc.)
   */
  extractCandidateMetadata?(content: string): TranscriptCandidateMetadata | undefined;

  /**
   * Classify a candidate whose file head ended before its first line did.
   *
   * Optional companion of {@link extractCandidateMetadata}: discovery calls it only when the
   * head read has no complete first line. Returns `undefined` while the first line is unflushed
   * or longer than the adapter's bound; discovery keeps such a file ineligible.
   */
  extractCandidateMetadataFromFile?(
    filePath: string,
  ): Promise<TranscriptCandidateMetadata | undefined>;

  /**
   * Extract a timestamp from raw transcript content for candidate matching.
   *
   * Optional: when omitted, the discovery pipeline falls back to its generic
   * default extractor (a regex matching any `"timestamp": "..."` JSON field).
   * Override only when the provider's timestamp encoding differs from that
   * generic format.
   *
   * @param content - Raw file content
   * @returns Parsed timestamp, or `null` when none is found
   */
  extractContentTimestamp?(content: string): Date | null;
}
