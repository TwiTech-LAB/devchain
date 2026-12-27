import { NativeChildUsageReader } from '../../session-usage/native-child-usage.reader';
import { composeSessionUsage, readChildUsage, type ChildUsage } from './compose-session-usage';
import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { SessionReaderAdapterFactory } from '../adapters/session-reader-adapter.factory';
import { findToolResult } from '../adapters/utils/tool-result-fold';
import { TranscriptPathValidator } from './transcript-path-validator.service';
import { SessionCacheService, type SourceChangeKind } from './session-cache.service';
import { SessionsService } from '../../sessions/services/sessions.service';
import { NotFoundError, ValidationError } from '../../../common/errors/error-types';
import { cooperativeBudget, cooperativeMap } from './cooperative-work';
import { buildChunks, buildChunksCooperatively } from '../builders/chunk-builder';
import {
  decodeCursor,
  encodeParseCursor,
  TRANSCRIPT_PARSER_GENERATION,
  type DecodedTranscriptCursor,
  type TranscriptCursorProof,
} from './transcript-cursor';
import { checkAppendProof, type AppendProofOutcome } from './bounded-anchor-proof';
import { truncateMessages, truncateChunks } from './transcript-truncation';
import type { SessionSourceRef } from '../adapters/session-reader-adapter.interface';
import {
  displayMessageCount,
  type UnifiedSession,
  type UnifiedMetrics,
  type UnifiedMessage,
  type UnifiedToolResult,
} from '../dtos/unified-session.types';
import type { UnifiedChunk } from '../dtos/unified-chunk.types';
import type { CacheStats } from '../../metrics/types/metrics.types';
import { TranscriptWatcherService } from './transcript-watcher.service';
import { PRICING_SERVICE, type PricingServiceInterface } from './pricing.interface';
import { RuntimeContextCaptureService } from '../../runtime-context-capture/runtime-context-capture.service';
import {
  RUNTIME_CONTEXT_CAPTURE_TUPLE_CHANGED_EVENT,
  type RuntimeContextCaptureTupleChangedPayload,
} from '../../runtime-context-capture/runtime-context-capture.service';
import { resolveContextWindow } from '../../runtime-context-capture/context-window-policy';
import { EventsService } from '../../events/services/events.service';

/** Transcript summary (metrics + session-level metadata) */
export interface TranscriptSummary {
  sessionId: string;
  providerName: string;
  metrics: UnifiedMetrics;
  messageCount: number;
  isOngoing: boolean;
}

/**
 * Summary plus the opaque tail cursor, minted from the same parse — lets a
 * client bootstrap cursor-tail polling without a separate full-transcript fetch.
 */
export interface TranscriptSummaryWithCursor extends TranscriptSummary {
  cursor: string;
}

/** Paginated UnifiedChunk response with cursor-stable IDs */
export interface UnifiedChunkedResponse {
  chunks: UnifiedChunk[];
  nextCursor: string | null;
  prevCursor: string | null;
  totalCount: number;
}

/** Lightweight transcript index for initial load */
export interface TranscriptIndex {
  cursor: string;
  totals: {
    messageCount: number;
    chunkCount: number;
  };
  chunkIds: string[];
  latestOutputPreview: string | null;
  providerName: string;
  isOngoing: boolean;
  pages?: { cursor: string; size: number; response: UnifiedChunkedResponse }[];
}

export interface TranscriptIndexWindow {
  pageSize: number;
  firstVirtualIndex?: number;
  lastVirtualIndex?: number;
  live?: boolean;
}

/** @deprecated Use UnifiedChunkedResponse. Retained for backward compatibility during migration. */
export interface ChunkedTranscriptResponse {
  chunks: TranscriptChunk[];
  nextCursor: string | null;
  hasMore: boolean;
  totalChunks: number;
}

/** @deprecated Use UnifiedChunk. Retained for backward compatibility during migration. */
export interface TranscriptChunk {
  chunkId: string;
  index: number;
  messages: UnifiedMessage[];
  messageCount: number;
  startTimestamp: string | null;
  endTimestamp: string | null;
}

export interface GetTranscriptOptions {
  maxToolResultLength?: number;
}

export interface TranscriptTimingData {
  childRevision?: string;
  /** See ParseTimingData.generation. */
  generation: number;
  resolveMs: number;
  parseOrCacheHitMs: number;
  buildChunksMs: number;
  applyToolResultTruncationMs: number;
  cacheHit: boolean;
  sourceChangeKind: SourceChangeKind;
  fileSizeBytes: number;
  fileMtimeMs: number;
  /** Numeric source revision used by transcript cursors and derived-cache keys. */
  sourceVersion: number;
  /** Append proof for cursors minted from this parse (file sources only). */
  cursorProof?: TranscriptCursorProof;
  providerName: string;
}

export interface TranscriptToolResult {
  sessionId: string;
  toolCallId: string;
  content: string | unknown[];
  isError: boolean;
  /** Length of the whole result at its source. */
  fullLength: number;
  /** False when only the capped part of the result could be read: `content` is shorter than `fullLength`. */
  isComplete: boolean;
}

export interface TranscriptTailDeltaResponse {
  kind: 'delta';
  cursor: string;
  /**
   * Window-stable splice anchor: the stable id of the first chunk in
   * `deltaChunks` (the chunk that was last at cursor time). A windowed client
   * locates this id in its own loaded window and replaces from there, which
   * correctly handles the last chunk *growing* in place. `null` on a no-op
   * (empty delta). Authoritative for mobile.
   */
  replaceFromChunkId: string | null;
  /** Absolute index, retained for non-windowed callers; `replaceFromChunkId` is authoritative. */
  replaceFromChunkIndex: number;
  deltaChunks: UnifiedChunk[];
  deltaMessages: UnifiedMessage[];
  metrics: UnifiedMetrics;
  totalChunkCount: number;
  totalMessageCount: number;
}

export interface TranscriptTailFullRefetchRequiredResponse {
  kind: 'full-refetch-required';
  sourceChangeKind: SourceChangeKind;
}

export type TranscriptTailResponse =
  | TranscriptTailDeltaResponse
  | TranscriptTailFullRefetchRequiredResponse;

const DEFAULT_CHUNK_SIZE = 20;
const MAX_CHUNK_SIZE = 100;
const MAX_INDEX_CHUNK_BODIES = 200;

/** DB sources only: file cursors are decided by their append proof instead. */
function requiresFullRefetch(
  sourceChangeKind: SourceChangeKind,
  revisionChanged: boolean,
): boolean {
  switch (sourceChangeKind) {
    case 'same-file-append':
    case 'db-update':
      return false;
    case 'file-replacement':
    case 'file-truncation':
    case 'same-file-rewrite':
      return true;
    case 'cache-hit':
    case 'unknown-full-parse':
      return revisionChanged;
    default:
      return assertNever(sourceChangeKind);
  }
}

const UNPROVEN_APPEND_KIND: Record<Exclude<AppendProofOutcome, 'appended'>, SourceChangeKind> = {
  replaced: 'file-replacement',
  truncated: 'file-truncation',
  rewritten: 'same-file-rewrite',
  unavailable: 'unknown-full-parse',
};

function assertNever(value: never): never {
  throw new Error(`Unhandled source change kind: ${String(value)}`);
}

interface ParseTimingData {
  /** Generation of the cache entry this parse produced; derived responses are bound to it. */
  generation: number;
  resolveMs: number;
  parseOrCacheHitMs: number;
  buildChunksMs: number;
  cacheHit: boolean;
  sourceChangeKind: SourceChangeKind;
  fileSizeBytes: number;
  fileMtimeMs: number;
  /** Numeric source revision compared by equality — cursor first component. */
  sourceVersion: number;
  /** See {@link TranscriptTimingData.cursorProof}. */
  cursorProof?: TranscriptCursorProof;
  providerName: string;
}

/** The source snapshot a parse describes, for proving a cursor against it. */
interface ParsedSource {
  kind: 'file' | 'db';
  filePath: string;
  /** `dev:ino` of the parsed file; absent for DB sources and a pending file. */
  fileIdentity?: string;
  /** Byte offset the parse consumed. */
  lastOffset: number;
}

interface ParsedSessionResult {
  sourceRef?: SessionSourceRef;
  continuationState?: unknown;
  session: UnifiedSession;
  parseTiming: ParseTimingData;
  source: ParsedSource;
}

interface ReadyAdapterResolution {
  pending?: false;
  adapter: ReturnType<SessionReaderAdapterFactory['getAdapter']> & object;
  transcriptPath: string;
  sourceRef: SessionSourceRef;
  providerName: string;
}

interface PendingAdapterResolution {
  pending: true;
  transcriptPath: string;
  providerName: string;
}

type AdapterResolution = ReadyAdapterResolution | PendingAdapterResolution;

/**
 * A reread completes the capped result only when it is the same result: it extends the
 * parsed prefix to the recorded original length. A positional id (Antigravity) can name
 * other content after the source was rewritten.
 */
function completesCappedResult(capped: UnifiedToolResult, full: UnifiedToolResult): boolean {
  return (
    !full.isTruncated &&
    full.isError === capped.isError &&
    typeof capped.content === 'string' &&
    typeof full.content === 'string' &&
    full.content.length === capped.fullLength &&
    full.content.startsWith(capped.content)
  );
}

@Injectable()
export class SessionReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(SessionReaderService.name);
  private readonly parsedSessionFlights = new Map<string, Promise<ParsedSessionResult>>();
  private readonly runtimeContextPublications = new Set<Promise<unknown>>();

  constructor(
    private readonly adapterFactory: SessionReaderAdapterFactory,
    private readonly pathValidator: TranscriptPathValidator,
    private readonly sessionCacheService: SessionCacheService,
    private readonly sessionsService: SessionsService,
    private readonly transcriptWatcherService?: TranscriptWatcherService,
    @Optional()
    @Inject(PRICING_SERVICE)
    private readonly pricingService?: PricingServiceInterface,
    @Optional()
    private readonly runtimeContextCapture?: RuntimeContextCaptureService,
    @Optional()
    private readonly events?: EventsService,
    @Optional() private readonly childReader?: NativeChildUsageReader,
  ) {}

  async onModuleDestroy(): Promise<void> {
    await Promise.allSettled(this.runtimeContextPublications);
  }

  @OnEvent(RUNTIME_CONTEXT_CAPTURE_TUPLE_CHANGED_EVENT)
  handleRuntimeContextTupleChanged(payload: RuntimeContextCaptureTupleChangedPayload): void {
    this.sessionCacheService.invalidateDto(payload.sessionId);
    // Do NOT clear the watcher's last summary metrics: a lane session (no cache entry) has
    // nothing to fall back to, so every sidebar read would trigger an O(file) getSummary. The
    // context window is resolved at read time (resolveMetricsContextWindow), so the retained
    // metrics stay correct without re-parsing.

    if (!this.events) return;
    const publication = this.events
      .publish('session.runtime-context.updated', { sessionId: payload.sessionId })
      .catch((error: unknown) => {
        this.logger.error(
          { error, sessionId: payload.sessionId },
          'Failed to publish runtime context update',
        );
      })
      .finally(() => {
        this.runtimeContextPublications.delete(publication);
      });
    this.runtimeContextPublications.add(publication);
  }

  getChunksCacheStats(): CacheStats {
    return this.sessionCacheService.getChunksCacheStats();
  }

  /**
   * Get full parsed transcript for a session.
   *
   * Resolution chain: session's historical provider → adapter → parse
   */
  async getTranscript(sessionId: string, options?: GetTranscriptOptions): Promise<UnifiedSession> {
    const { session } = await this.getDisplayedSession(sessionId);
    const maxToolResultLength = options?.maxToolResultLength;
    if (maxToolResultLength === undefined) {
      return session;
    }
    return this.applyToolResultTruncation(session, maxToolResultLength);
  }

  async getTranscriptWithTimings(
    sessionId: string,
    options?: GetTranscriptOptions,
  ): Promise<{ session: UnifiedSession; timing: TranscriptTimingData }> {
    const {
      session: parsedSession,
      parseTiming,
      childRevision,
    } = await this.getDisplayedSession(sessionId);

    const maxToolResultLength = options?.maxToolResultLength;
    const tTrunc = performance.now();
    const session =
      maxToolResultLength !== undefined
        ? this.applyToolResultTruncation(parsedSession, maxToolResultLength)
        : parsedSession;
    const applyToolResultTruncationMs = performance.now() - tTrunc;

    return {
      session,
      timing: {
        ...parseTiming,
        ...(childRevision && { childRevision }),
        applyToolResultTruncationMs,
      },
    };
  }

  /**
   * Get summary metrics for a session transcript.
   */
  async getTranscriptSummary(sessionId: string): Promise<TranscriptSummary> {
    const resolution = await this.resolveAdapter(sessionId);
    if (resolution.pending) {
      return this.toTranscriptSummary(
        sessionId,
        this.createPendingTranscriptResult(sessionId, resolution, 0).session,
      );
    }
    const { adapter, sourceRef, providerName } = resolution;
    const entry = this.sessionCacheService.getEntry(sessionId);
    if (entry) {
      const cachedSession = await this.sessionCacheService.getFreshSession(
        sessionId,
        sourceRef,
        adapter,
      );
      if (cachedSession) {
        const watched = this.transcriptWatcherService?.getLastKnownSummaryMetrics(
          sessionId,
          sourceRef,
          entry,
        );
        if (watched) return this.toTranscriptSummary(sessionId, { providerName, metrics: watched });
        return this.toTranscriptSummary(
          sessionId,
          cachedSession,
          await readChildUsage(this.childReader, sourceRef, entry.continuationState),
        );
      }
    }

    const watcherMetrics = this.transcriptWatcherService?.getLastKnownSummaryMetrics(
      sessionId,
      sourceRef,
    );
    if (watcherMetrics)
      return this.toTranscriptSummary(sessionId, { providerName, metrics: watcherMetrics });

    if (adapter.getSummary) {
      try {
        const summary = await adapter.getSummary(sourceRef);
        if (summary) {
          const children = await readChildUsage(
            this.childReader,
            sourceRef,
            summary.laneSeed?.continuationState,
          );
          return this.toTranscriptSummary(
            sessionId,
            { providerName, metrics: summary.metrics },
            children,
          );
        }
      } catch (error) {
        this.logger.warn(
          { error, sessionId, providerName },
          'Lightweight transcript summary unavailable — falling back to full parse',
        );
      }
    }

    const parsed = await this.getParsedSession(sessionId);
    const children = await readChildUsage(
      this.childReader,
      parsed.sourceRef,
      parsed.continuationState,
    );
    return this.toTranscriptSummary(sessionId, parsed.session, children);
  }

  /**
   * Get summary metrics PLUS the opaque tail cursor for the session, computed
   * from a single parse (no extra full-transcript fetch). The cursor is the
   * same opaque format `getTranscriptTail(since)` consumes, so a client can load
   * the summary on session-open and immediately begin cursor-tail polling.
   */
  async getTranscriptSummaryWithCursor(sessionId: string): Promise<TranscriptSummaryWithCursor> {
    const { session, parseTiming } = await this.getDisplayedSession(sessionId);
    const metrics = session.metrics;
    const chunks = session.chunks ?? buildChunks(session.messages);
    const cursor = encodeParseCursor(parseTiming, session.messages.length, chunks.length);

    return {
      sessionId,
      providerName: session.providerName,
      metrics,
      messageCount: displayMessageCount(metrics),
      isOngoing: metrics.isOngoing,
      cursor,
    };
  }

  /**
   * Get paginated transcript chunks.
   */
  async getTranscriptChunks(
    sessionId: string,
    cursor?: string,
    limit?: number,
  ): Promise<ChunkedTranscriptResponse> {
    const chunkSize = Math.min(Math.max(limit ?? DEFAULT_CHUNK_SIZE, 1), MAX_CHUNK_SIZE);
    const startIndex = cursor ? parseInt(cursor, 10) : 0;

    if (isNaN(startIndex) || startIndex < 0) {
      throw new ValidationError('Invalid cursor: must be a non-negative integer');
    }

    const session = await this.getTranscript(sessionId);
    const messages = session.messages;

    // Build chunks
    const totalChunks = Math.ceil(messages.length / chunkSize);
    const chunks: TranscriptChunk[] = [];

    // Calculate which chunks to return based on cursor
    // cursor = chunk index to start from
    const chunkStartIndex = startIndex;

    // Return one "page" of chunks (just the requested chunk range)
    // For simplicity, each API call returns one chunk at the cursor position
    if (chunkStartIndex < totalChunks) {
      const msgStart = chunkStartIndex * chunkSize;
      const msgEnd = Math.min(msgStart + chunkSize, messages.length);
      const chunkMessages = messages.slice(msgStart, msgEnd);

      chunks.push({
        chunkId: `chunk-${chunkStartIndex}`,
        index: chunkStartIndex,
        messages: chunkMessages,
        messageCount: chunkMessages.length,
        startTimestamp: chunkMessages.length > 0 ? chunkMessages[0].timestamp.toISOString() : null,
        endTimestamp:
          chunkMessages.length > 0
            ? chunkMessages[chunkMessages.length - 1].timestamp.toISOString()
            : null,
      });
    }

    const hasMore = chunkStartIndex + 1 < totalChunks;
    const nextCursor = hasMore ? String(chunkStartIndex + 1) : null;

    return {
      chunks,
      nextCursor,
      hasMore,
      totalChunks,
    };
  }

  /**
   * Get a single chunk by ID.
   */
  async getTranscriptChunk(
    sessionId: string,
    chunkId: string,
    chunkSize?: number,
  ): Promise<TranscriptChunk> {
    const size = Math.min(Math.max(chunkSize ?? DEFAULT_CHUNK_SIZE, 1), MAX_CHUNK_SIZE);

    // Parse chunk index from chunkId (format: "chunk-N")
    const match = chunkId.match(/^chunk-(\d+)$/);
    if (!match) {
      throw new ValidationError(`Invalid chunkId format: ${chunkId}. Expected "chunk-N".`);
    }

    const chunkIndex = parseInt(match[1], 10);
    const session = await this.getTranscript(sessionId);
    const messages = session.messages;

    const totalChunks = Math.ceil(messages.length / size);
    if (chunkIndex < 0 || chunkIndex >= totalChunks) {
      throw new NotFoundError('TranscriptChunk', chunkId);
    }

    const msgStart = chunkIndex * size;
    const msgEnd = Math.min(msgStart + size, messages.length);
    const chunkMessages = messages.slice(msgStart, msgEnd);

    return {
      chunkId,
      index: chunkIndex,
      messages: chunkMessages,
      messageCount: chunkMessages.length,
      startTimestamp: chunkMessages.length > 0 ? chunkMessages[0].timestamp.toISOString() : null,
      endTimestamp:
        chunkMessages.length > 0
          ? chunkMessages[chunkMessages.length - 1].timestamp.toISOString()
          : null,
    };
  }

  /**
   * Get paginated UnifiedChunk[] with cursor-stable chunk IDs.
   * Does NOT call getTranscript() — uses getParsedSession() directly.
   */
  async getUnifiedTranscriptChunks(
    sessionId: string,
    cursor?: string,
    limit?: number,
    direction: 'forward' | 'backward' = 'forward',
  ): Promise<UnifiedChunkedResponse> {
    const chunkSize = Math.min(Math.max(limit ?? DEFAULT_CHUNK_SIZE, 1), MAX_CHUNK_SIZE);

    const { session } = await this.getParsedSession(sessionId);
    const allChunks = session.chunks ?? buildChunks(session.messages);

    let startIndex: number;

    if (!cursor) {
      startIndex = direction === 'forward' ? 0 : Math.max(0, allChunks.length - chunkSize);
    } else {
      const cursorIndex = allChunks.findIndex((c) => c.id === cursor);
      if (cursorIndex === -1) {
        throw new ValidationError(`Invalid cursor: chunk "${cursor}" not found`);
      }
      if (direction === 'forward') {
        startIndex = cursorIndex;
      } else {
        startIndex = Math.max(0, cursorIndex - chunkSize + 1);
      }
    }

    return this.projectChunkPage(allChunks, startIndex, chunkSize);
  }

  private projectChunkPage(
    allChunks: UnifiedChunk[],
    startIndex: number,
    chunkSize: number,
  ): UnifiedChunkedResponse {
    const endIndex = Math.min(startIndex + chunkSize, allChunks.length);
    const windowChunks = allChunks.slice(startIndex, endIndex);

    const nextCursor = endIndex < allChunks.length ? allChunks[endIndex].id : null;
    const prevCursor = startIndex > 0 ? allChunks[startIndex - 1].id : null;

    return {
      chunks: truncateChunks(windowChunks),
      nextCursor,
      prevCursor,
      totalCount: allChunks.length,
    };
  }

  /**
   * Get a single UnifiedChunk by chunk ID.
   * Does NOT call getTranscript() — uses getParsedSession() directly.
   */
  async getUnifiedTranscriptChunk(sessionId: string, chunkId: string): Promise<UnifiedChunk> {
    const { session } = await this.getParsedSession(sessionId);
    const allChunks = session.chunks ?? buildChunks(session.messages);

    const chunk = allChunks.find((c) => c.id === chunkId);
    if (!chunk) {
      throw new NotFoundError('TranscriptChunk', chunkId);
    }

    return truncateChunks([chunk])[0];
  }

  /**
   * Get transcript metadata and optional bounded pages from the same parsed session.
   */
  async getTranscriptIndex(
    sessionId: string,
    window?: TranscriptIndexWindow,
  ): Promise<TranscriptIndex> {
    if (window) this.validateIndexWindow(window);
    const { session, parseTiming } = await this.getParsedSession(sessionId);
    const chunks = session.chunks ?? buildChunks(session.messages);
    const pages = window ? this.projectIndexPages(chunks, window) : undefined;

    let latestOutputPreview: string | null = null;
    const checkpoint = cooperativeBudget();
    for (let i = chunks.length - 1; i >= 0; i--) {
      const pause = checkpoint();
      if (pause) await pause;
      const chunk = chunks[i];
      if (chunk.type === 'ai' && 'semanticSteps' in chunk) {
        for (let stepIndex = chunk.semanticSteps.length - 1; stepIndex >= 0; stepIndex--) {
          const stepPause = checkpoint();
          if (stepPause) await stepPause;
          const step = chunk.semanticSteps[stepIndex];
          if (step.type !== 'output') continue;
          if (step.content.outputText) latestOutputPreview = step.content.outputText.slice(0, 200);
          break;
        }
        if (latestOutputPreview !== null) break;
      }
    }

    return {
      cursor: encodeParseCursor(parseTiming, session.messages.length, chunks.length),
      totals: {
        messageCount: session.messages.length,
        chunkCount: chunks.length,
      },
      chunkIds: await cooperativeMap(chunks, (chunk) => chunk.id),
      latestOutputPreview,
      providerName: session.providerName,
      isOngoing: session.metrics.isOngoing,
      ...(pages ? { pages } : {}),
    };
  }

  private validateIndexWindow(window: TranscriptIndexWindow): void {
    const { pageSize, firstVirtualIndex, lastVirtualIndex, live } = window;
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MAX_CHUNK_SIZE) {
      throw new ValidationError(`pageSize must be an integer between 1 and ${MAX_CHUNK_SIZE}`);
    }
    for (const value of [firstVirtualIndex, lastVirtualIndex]) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        throw new ValidationError('Virtual indices must be nonnegative safe integers');
      }
    }
    if (live !== undefined && typeof live !== 'boolean') {
      throw new ValidationError('live must be a boolean');
    }
    if (lastVirtualIndex !== undefined) {
      const width = lastVirtualIndex - (firstVirtualIndex ?? 0) + 1;
      if (width < 1 || width > MAX_INDEX_CHUNK_BODIES) {
        throw new ValidationError(
          `Visible window must contain 1 to ${MAX_INDEX_CHUNK_BODIES} chunks`,
        );
      }
    }
  }

  private projectIndexPages(
    chunks: UnifiedChunk[],
    window: TranscriptIndexWindow,
  ): NonNullable<TranscriptIndex['pages']> {
    if (chunks.length === 0) return [];
    const { pageSize } = window;
    const lastIndex = chunks.length - 1;
    const visibleStart = Math.min(window.firstVirtualIndex ?? 0, lastIndex);
    const visibleEnd = Math.max(
      visibleStart,
      Math.min(window.lastVirtualIndex ?? pageSize * 2 - 1, lastIndex),
    );
    const retainedStart = Math.max(0, visibleStart - pageSize);
    const retainedEnd = Math.min(lastIndex, visibleEnd + pageSize);
    const alignPageStart = (index: number) => Math.floor(index / pageSize) * pageSize;
    const viewportRange = {
      start: alignPageStart(retainedStart),
      end: Math.min(chunks.length, alignPageStart(retainedEnd) + pageSize),
    };
    const ranges = [viewportRange];
    if (window.live) {
      const tailStart = alignPageStart(Math.max(0, chunks.length - pageSize));
      if (tailStart <= viewportRange.end) {
        viewportRange.end = chunks.length;
      } else {
        ranges.push({ start: tailStart, end: chunks.length });
      }
    }

    // Count aligned bodies before enumerating pages; alignment can exceed the visible window.
    const bodyCount = ranges.reduce((count, range) => count + range.end - range.start, 0);
    if (bodyCount > MAX_INDEX_CHUNK_BODIES) {
      throw new ValidationError(`Transcript window exceeds ${MAX_INDEX_CHUNK_BODIES} chunk bodies`);
    }
    const pages: NonNullable<TranscriptIndex['pages']> = [];
    for (const range of ranges) {
      for (let offset = range.start; offset < range.end; offset += pageSize) {
        const size = Math.min(pageSize, chunks.length - offset);
        pages.push({
          cursor: chunks[offset].id,
          size,
          response: this.projectChunkPage(chunks, offset, size),
        });
      }
    }
    return pages;
  }

  /**
   * Get transcript tail since a cursor position.
   * Returns a delta only when overlap is safe, otherwise requires a canonical refetch.
   * Returns null if the cursor is expired (message count exceeds current total).
   *
   * A file cursor is safe when its append proof still holds on the current file, whichever
   * reader advanced or evicted the cache entry since. DB sources keep the classified-change rule.
   */
  async getTranscriptTail(
    sessionId: string,
    sinceCursor: string,
  ): Promise<TranscriptTailResponse | null> {
    const cursorData = decodeCursor(sinceCursor);
    if (!cursorData) {
      throw new ValidationError('Invalid cursor format');
    }

    const { session, parseTiming, source } = await this.getDisplayedSession(sessionId);

    const revisionChanged = cursorData.fileSize !== parseTiming.sourceVersion;
    const unsafeChangeKind = await this.unsafeCursorChange(
      cursorData,
      parseTiming,
      source,
      revisionChanged,
    );
    if (unsafeChangeKind !== null) {
      return {
        kind: 'full-refetch-required',
        sourceChangeKind: unsafeChangeKind,
      };
    }

    const chunks = session.chunks ?? buildChunks(session.messages);
    const replaceFromChunkIndex = Math.max(0, cursorData.chunkCount - 1);
    const messageCountUnchanged = cursorData.messageCount === session.messages.length;

    if (cursorData.messageCount > session.messages.length) {
      return null;
    }

    // True no-op only when BOTH the count AND the source revision are unchanged →
    // return a TRUE-empty delta with the cursor untouched (preserves the client's
    // adaptive backoff). Otherwise fall through to emit a delta.
    if (messageCountUnchanged && !revisionChanged) {
      const metrics = session.metrics;
      return {
        kind: 'delta',
        cursor: sinceCursor,
        replaceFromChunkId: null,
        replaceFromChunkIndex,
        deltaChunks: [],
        deltaMessages: [],
        metrics,
        totalChunkCount: chunks.length,
        totalMessageCount: session.messages.length,
      };
    }

    const deltaMessages = truncateMessages(session.messages.slice(cursorData.messageCount));
    const deltaChunks = truncateChunks(chunks.slice(replaceFromChunkIndex));
    // Window-stable anchor: the stable id of the first delta chunk (the chunk
    // that was last at cursor time). Lets a windowed client splice regardless of
    // absolute position and handles the last chunk growing in place.
    const replaceFromChunkId = deltaChunks[0]?.id ?? null;

    // The cursor describes the same parse as the delta: its revision, counts and proof.
    const cursor = encodeParseCursor(parseTiming, session.messages.length, chunks.length);
    const metrics = session.metrics;

    return {
      kind: 'delta',
      cursor,
      replaceFromChunkId,
      replaceFromChunkIndex,
      deltaChunks,
      deltaMessages,
      metrics,
      totalChunkCount: chunks.length,
      totalMessageCount: session.messages.length,
    };
  }

  /**
   * `null` when the parse extends the cursor's snapshot: the current file still starts with the
   * proven prefix, and the parse read that same file at least up to it. Otherwise the change kind
   * to report. A parse that does not cover the prefix (an older shared flight) fails closed too.
   */
  /** Why the cursor's delta is unsafe on the current source, or null when it is safe. */
  private async unsafeCursorChange(
    cursor: DecodedTranscriptCursor,
    parseTiming: ParseTimingData,
    source: ParsedSource,
    revisionChanged: boolean,
  ): Promise<SourceChangeKind | null> {
    if (cursor.parserGeneration !== TRANSCRIPT_PARSER_GENERATION) {
      return parseTiming.sourceChangeKind;
    }
    if (source.kind === 'db') {
      // DB-backed sources can mutate parts without growing the message count, so
      // their classified updates retain the in-place last-chunk replacement path.
      return requiresFullRefetch(parseTiming.sourceChangeKind, revisionChanged)
        ? parseTiming.sourceChangeKind
        : null;
    }
    return revisionChanged ? this.disproveCursorAppend(cursor.proof, source) : null;
  }

  private async disproveCursorAppend(
    proof: TranscriptCursorProof | undefined,
    source: ParsedSource,
  ): Promise<SourceChangeKind | null> {
    if (!proof) return 'unknown-full-parse';
    const outcome = await checkAppendProof(
      source.filePath,
      proof.fileIdentity,
      proof.offset,
      proof.anchors,
    );
    if (outcome !== 'appended') return UNPROVEN_APPEND_KIND[outcome];
    if (source.fileIdentity !== proof.fileIdentity || source.lastOffset < proof.offset) {
      return 'unknown-full-parse';
    }
    return null;
  }

  /**
   * Get full (untruncated) tool result content by tool call id. The parsed session keeps a
   * result that its parser capped; that one result is read again from its source.
   */
  async getToolResult(sessionId: string, toolCallId: string): Promise<TranscriptToolResult> {
    const { session } = await this.getParsedSession(sessionId);
    const match = findToolResult(session.messages, toolCallId);
    if (!match) throw new NotFoundError('ToolResult', toolCallId);

    const full = match.isTruncated ? await this.readFullToolResult(sessionId, toolCallId) : match;
    if (full && (full === match || completesCappedResult(match, full))) {
      return {
        sessionId,
        toolCallId,
        content: full.content,
        isError: full.isError,
        fullLength: this.getToolResultContentLength(full.content),
        isComplete: true,
      };
    }
    return {
      sessionId,
      toolCallId,
      content: match.content,
      isError: match.isError,
      fullLength: match.fullLength ?? this.getToolResultContentLength(match.content),
      isComplete: false,
    };
  }

  /** Null when the adapter cannot read the result again or its source no longer holds it. */
  private async readFullToolResult(
    sessionId: string,
    toolCallId: string,
  ): Promise<UnifiedToolResult | null> {
    try {
      const resolution = await this.resolveAdapter(sessionId);
      if (resolution.pending || !resolution.adapter.readFullToolResult) return null;
      return await resolution.adapter.readFullToolResult(resolution.sourceRef, toolCallId);
    } catch (error) {
      this.logger.warn(
        { error, sessionId, toolCallId },
        'Full tool result unavailable from its source — returning the capped content',
      );
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Private: Caching & Resolution
  // ---------------------------------------------------------------------------

  private getParsedSession(sessionId: string): Promise<ParsedSessionResult> {
    // A rollback binds the same row (or its `Before rollback` record) to another conversation,
    // so a request joins only a parse of the conversation that the row names now.
    // `loadParsedSession` reads the row in this tick, so key and parse name the same conversation.
    const row = this.sessionsService.getSession(sessionId);
    const key = JSON.stringify([
      sessionId,
      row?.transcriptPath ?? null,
      row?.providerSessionId ?? null,
    ]);
    const existing = this.parsedSessionFlights.get(key);
    if (existing) return existing;

    // One flight owns the complete cache freshness check. Removing it at settlement
    // ensures the next request rechecks the source instead of pinning a stale result.
    const flight = this.loadParsedSession(sessionId).finally(() => {
      if (this.parsedSessionFlights.get(key) === flight) {
        this.parsedSessionFlights.delete(key);
      }
    });
    this.parsedSessionFlights.set(key, flight);
    return flight;
  }

  private async loadParsedSession(sessionId: string): Promise<ParsedSessionResult> {
    const tResolve = performance.now();
    const resolution = await this.resolveAdapter(sessionId);
    const resolveMs = performance.now() - tResolve;
    if (resolution.pending) {
      return this.createPendingTranscriptResult(sessionId, resolution, resolveMs);
    }
    const { adapter, sourceRef, providerName } = resolution;

    const tParse = performance.now();
    const {
      session,
      generation,
      continuationState,
      cacheHit,
      sourceChangeKind,
      lastOffset,
      lastSize,
      lastMtime,
      sourceVersion,
      cursorProof,
      fileIdentity,
    } = await this.sessionCacheService.getOrParseWithMeta(sessionId, sourceRef, adapter);
    const parseOrCacheHitMs = performance.now() - tParse;

    const cachedChunks = this.sessionCacheService.getChunks(sessionId, generation);
    let buildChunksMs = 0;
    let chunks: UnifiedChunk[];
    if (cachedChunks) {
      chunks = cachedChunks;
    } else {
      const tBuild = performance.now();
      chunks = await buildChunksCooperatively(session.messages);
      buildChunksMs = performance.now() - tBuild;
      this.sessionCacheService.setChunks(sessionId, generation, chunks);
    }

    // The parsed cache owns the unadorned UnifiedSession. Consumers receive a sibling
    // wrapper so derived chunks never create a back-reference from the parsed entry.
    // The presence title belongs to the watcher, outside the transcript response.
    const { activityTitle, ...transcript } = session;
    const sessionWithChunks: UnifiedSession = { ...transcript, chunks };

    return {
      session: sessionWithChunks,
      sourceRef,
      continuationState,
      parseTiming: {
        generation,
        resolveMs,
        parseOrCacheHitMs,
        buildChunksMs,
        cacheHit,
        sourceChangeKind,
        fileSizeBytes: lastSize,
        fileMtimeMs: lastMtime,
        sourceVersion,
        cursorProof,
        providerName,
      },
      source: { kind: sourceRef.kind, filePath: sourceRef.filePath, fileIdentity, lastOffset },
    };
  }

  /**
   * Claude and other file-backed providers can announce a session id/path before
   * writing the first transcript entry. Keep that live pre-file window readable
   * as an empty generation. The result is deliberately NOT cached: every later
   * request re-runs path validation and naturally transitions to the real source
   * as soon as the provider materializes it.
   */
  private createPendingTranscriptResult(
    sessionId: string,
    resolution: PendingAdapterResolution,
    resolveMs: number,
  ): ParsedSessionResult {
    const metrics: UnifiedMetrics = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 0,
      totalContextConsumption: 0,
      compactionCount: 0,
      phaseBreakdowns: [],
      visibleContextTokens: 0,
      totalContextTokens: 0,
      contextWindowTokens: 0,
      costUsd: 0,
      primaryModel: '',
      durationMs: 0,
      messageCount: 0,
      isOngoing: true,
    };
    return {
      session: {
        id: sessionId,
        providerName: resolution.providerName,
        filePath: resolution.transcriptPath,
        messages: [],
        chunks: [],
        metrics,
        isOngoing: true,
        warnings: ['Transcript is waiting for the provider to write its first entry'],
      },
      parseTiming: {
        // Never cached, so no derived response can be stored for it.
        generation: 0,
        resolveMs,
        parseOrCacheHitMs: 0,
        buildChunksMs: 0,
        cacheHit: false,
        sourceChangeKind: 'unknown-full-parse',
        fileSizeBytes: 0,
        fileMtimeMs: 0,
        sourceVersion: 0,
        providerName: resolution.providerName,
      },
      source: { kind: 'file', filePath: resolution.transcriptPath, lastOffset: 0 },
    };
  }

  private toTranscriptSummary(
    sessionId: string,
    session: Pick<UnifiedSession, 'providerName' | 'metrics'>,
    children?: ChildUsage,
  ): TranscriptSummary {
    const metrics = composeSessionUsage(
      this.resolveMetricsContextWindow(sessionId, session.metrics),
      children,
    );
    return {
      sessionId,
      providerName: session.providerName,
      metrics,
      messageCount: displayMessageCount(metrics),
      isOngoing: metrics.isOngoing,
    };
  }

  private async getDisplayedSession(sessionId: string) {
    const parsed = await this.getParsedSession(sessionId);
    const { session, sourceRef, continuationState } = parsed;
    const children = await readChildUsage(this.childReader, sourceRef, continuationState);
    const metrics = composeSessionUsage(
      this.resolveMetricsContextWindow(sessionId, session.metrics),
      children,
    );
    return {
      ...parsed,
      session: metrics === session.metrics ? session : { ...session, metrics },
      childRevision: children?.revision,
    };
  }

  private resolveMetricsContextWindow(sessionId: string, metrics: UnifiedMetrics): UnifiedMetrics {
    if (!this.pricingService) return metrics;

    const liveContext = this.runtimeContextCapture?.getLiveContext(sessionId);
    const catalogContextWindowTokens = this.pricingService.getCatalogContextWindowSize(
      metrics.primaryModel,
    );
    const session = this.sessionsService.getSession(sessionId);
    const providerNameAtLaunch = session?.providerNameAtLaunch?.toLowerCase() ?? null;
    const providerAdapter = providerNameAtLaunch
      ? this.adapterFactory.getAdapter(providerNameAtLaunch)
      : undefined;
    const capture = liveContext?.claudeCapture;
    const eligibleCapture =
      capture &&
      providerNameAtLaunch === 'claude' &&
      session?.providerSessionId === capture.claudeSessionId &&
      capture.modelId === metrics.primaryModel &&
      metrics.primaryModel.startsWith('claude-')
        ? capture
        : null;
    const resolution = resolveContextWindow({
      primaryModel: metrics.primaryModel,
      configuredOverride: liveContext?.configuredOverride ?? null,
      claudeCapture: eligibleCapture,
      // Codex records the effective runtime window in token_count events, and OpenCode reads its
      // own model catalog. Both are more precise than the pricing catalog's API maximum.
      providerReportedContextWindowTokens: providerAdapter?.reportsContextWindow
        ? metrics.contextWindowTokens
        : null,
      catalogContextWindowTokens,
    });

    if (metrics.contextWindowTokens === resolution.contextWindowTokens) return metrics;
    return {
      ...metrics,
      contextWindowTokens: resolution.contextWindowTokens,
    };
  }

  private applyToolResultTruncation(session: UnifiedSession, maxLength: number): UnifiedSession {
    if (!Number.isInteger(maxLength) || maxLength < 1) {
      throw new ValidationError('maxToolResultLength must be a positive integer');
    }

    const messages = truncateMessages(session.messages, maxLength);
    const chunks = session.chunks ? truncateChunks(session.chunks, maxLength, messages) : undefined;

    if (messages === session.messages && chunks === session.chunks) return session;

    return { ...session, messages, chunks };
  }

  private getToolResultContentLength(content: string | unknown[]): number {
    if (typeof content === 'string') {
      return content.length;
    }
    try {
      return JSON.stringify(content).length;
    } catch {
      return String(content).length;
    }
  }

  /**
   * Resolve the adapter from the provider recorded at launch, then validate the transcript path.
   */
  private async resolveAdapter(sessionId: string): Promise<AdapterResolution> {
    // 1. Look up session
    const session = this.sessionsService.getSession(sessionId);
    if (!session) {
      throw new NotFoundError('Session', sessionId);
    }

    // Historical sessions remain readable after their live provider/config/agent rows are removed.
    const adapter = session.providerNameAtLaunch
      ? this.adapterFactory.getAdapter(session.providerNameAtLaunch)
      : session.transcriptPath
        ? this.adapterFactory.getAdapterForPath(session.transcriptPath)
        : undefined;
    if (!adapter) {
      const providerLabel = session.providerNameAtLaunch ?? 'unknown';
      throw new ValidationError(
        `Provider "${providerLabel}" does not support session reading. Supported: ${this.adapterFactory.getSupportedProviders().join(', ')}`,
        { providerName: session.providerNameAtLaunch },
      );
    }
    const providerName = adapter.providerName.toLowerCase();

    // A live provider may not have emitted its path hook yet. This is a normal
    // startup state, not malformed RPC input. Historical sessions retain the
    // existing validation error because no future provider write can repair them.
    if (!session.transcriptPath) {
      if (session.status === 'running') {
        return { pending: true, transcriptPath: '', providerName };
      }
      throw new ValidationError('Session does not have a transcript path', { sessionId });
    }

    // 3. Validate transcript path
    let validatedPath: string;
    try {
      validatedPath = await this.pathValidator.validateForRead(
        session.transcriptPath,
        providerName,
      );
    } catch (error) {
      if (
        session.status === 'running' &&
        (adapter.sourceKind ?? 'file') === 'file' &&
        this.isMissingTranscriptFileError(error)
      ) {
        return {
          pending: true,
          transcriptPath: session.transcriptPath,
          providerName,
        };
      }
      throw error;
    }

    // Generalized source reference threaded through the cache into the adapter so
    // DB-backed adapters can locate the session via `providerSessionId`. `kind`
    // is adapter-declared (defaults to 'file'); existing file adapters resolve to
    // a file source with identical behavior. `providerSessionId` is populated from
    // the persisted session row for DB sources (the OpenCode adapter requires it
    // to locate the session inside the shared container); it stays undefined for
    // file sources, so their behavior is byte-identical.
    const sourceRef: SessionSourceRef = {
      filePath: validatedPath,
      providerName,
      providerSessionId:
        adapter.sourceKind === 'db' ? (session.providerSessionId ?? undefined) : undefined,
      kind: adapter.sourceKind ?? 'file',
    };

    this.logger.debug(
      { sessionId, providerName, transcriptPath: validatedPath, sourceKind: sourceRef.kind },
      'Resolved adapter for session transcript',
    );

    return {
      pending: false,
      adapter,
      transcriptPath: validatedPath,
      sourceRef,
      providerName,
    };
  }

  private isMissingTranscriptFileError(error: unknown): boolean {
    return (
      error instanceof ValidationError &&
      error.details?.['category'] === 'file-access' &&
      error.details?.['reason'] === 'missing'
    );
  }
}
