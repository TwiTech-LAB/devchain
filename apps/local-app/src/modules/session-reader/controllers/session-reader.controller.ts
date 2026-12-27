import {
  Controller,
  Get,
  Param,
  Query,
  BadRequestException,
  NotFoundException,
  UnprocessableEntityException,
  OnModuleInit,
  UseInterceptors,
} from '@nestjs/common';
import { ApiContract } from '../../../common/http/api-contract';
import { z } from 'zod';
import { SessionReaderService } from '../services/session-reader.service';
import { encodeParseCursor } from '../services/transcript-cursor';
import { DEFAULT_MAX_TOOL_RESULT_LENGTH } from '../services/transcript-truncation';
import {
  serializeChunk as serializeChunkToWire,
  serializeMessage as serializeMessageToWire,
  serializeChunksCooperatively,
} from '../services/transcript-serialization';
import { NotFoundError, ValidationError } from '../../../common/errors/error-types';
import { createLogger } from '../../../common/logging/logger';
import { MetricsService } from '../../metrics/services/metrics.service';
import type { UnifiedSession } from '../dtos/unified-session.types';
import { SessionCacheService } from '../services/session-cache.service';

import { cooperativeMap } from '../services/cooperative-work';
import { TranscriptJsonInterceptor } from './transcript-json.interceptor';

const logger = createLogger('SessionReaderController');

// ---------------------------------------------------------------------------
// Zod schemas for route/query param validation
// ---------------------------------------------------------------------------

const SessionIdParamSchema = z.string().uuid('Session ID must be a valid UUID');
const ToolCallIdParamSchema = z.string().min(1, 'toolCallId is required');

/** Shared limit schema — reused by both /chunks and /chunks/:chunkId endpoints.
 *  Empty string ("") treated as absent (undefined); non-numeric strings rejected with 400. */
const LimitSchema = z.union([
  z.literal('').transform(() => undefined),
  z
    .string()
    .regex(/^\d+$/, 'limit must be a positive integer')
    .transform((val) => parseInt(val, 10))
    .pipe(
      z.number().int().min(1, 'limit must be at least 1').max(100, 'limit must be at most 100'),
    ),
]);

const ChunksQuerySchema = z.object({
  cursor: z
    .string()
    .regex(/^chunk-\d+$/, 'cursor must match format "chunk-N"')
    .optional(),
  limit: LimitSchema.optional(),
  direction: z.enum(['forward', 'backward']).optional(),
});

const ChunkIdParamSchema = z.string().regex(/^chunk-\d+$/, 'chunkId must match format "chunk-N"');

const IndexIntegerSchema = z
  .string()
  .regex(/^\d+$/, 'Window values must be nonnegative integers')
  .transform(Number)
  .pipe(z.number().int().min(0).max(Number.MAX_SAFE_INTEGER));

const IndexQuerySchema = z
  .object({
    pageSize: IndexIntegerSchema.pipe(z.number().min(1).max(100)).optional(),
    firstVirtualIndex: IndexIntegerSchema.optional(),
    lastVirtualIndex: IndexIntegerSchema.optional(),
    live: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
  })
  .refine(
    (query) =>
      query.pageSize !== undefined ||
      (query.firstVirtualIndex === undefined &&
        query.lastVirtualIndex === undefined &&
        query.live === undefined),
    'pageSize is required for transcript windows',
  )
  .refine(
    (query) =>
      query.lastVirtualIndex === undefined ||
      (query.lastVirtualIndex >= (query.firstVirtualIndex ?? 0) &&
        query.lastVirtualIndex - (query.firstVirtualIndex ?? 0) < 200),
    'Visible window must contain 1 to 200 chunks',
  );

const TranscriptQuerySchema = z.object({
  maxToolResultLength: z
    .union([
      z.literal('').transform(() => undefined),
      z
        .string()
        .regex(/^\d+$/, 'maxToolResultLength must be a positive integer')
        .transform((val) => parseInt(val, 10))
        .pipe(z.number().int().min(1, 'maxToolResultLength must be at least 1')),
    ])
    .optional(),
});

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------

function enrichmentFingerprint(session: UnifiedSession, childRevision?: string): string {
  return `${session.providerName}:${session.metrics.contextWindowTokens ?? 0}${childRevision ? ':' + childRevision : ''}`;
}

@Controller('api/sessions')
export class SessionReaderController implements OnModuleInit {
  constructor(
    private readonly sessionReaderService: SessionReaderService,
    private readonly metricsService: MetricsService,
    private readonly sessionCacheService: SessionCacheService,
  ) {}

  onModuleInit(): void {
    this.metricsService.registerCacheStatsProvider(
      'dto',
      () => this.sessionCacheService.getDtoCacheStats(),
      () => this.sessionCacheService.getDtoRetainedRoots(),
    );
  }

  /**
   * GET /api/sessions/:id/transcript
   * Returns full parsed session (messages + metrics).
   */
  @Get(':id/transcript')
  @ApiContract({
    id: 'sessions.get-transcript',
    summary: 'Read a session transcript with an optional tool result length limit.',
    effect: 'read',
    routing: 'project',
    query: TranscriptQuerySchema,
  })
  async getTranscript(@Param('id') id: string, @Query('maxToolResultLength') maxLen?: string) {
    logger.info({ sessionId: id, maxToolResultLength: maxLen }, 'GET /api/sessions/:id/transcript');

    const sessionId = this.validateSessionId(id);

    try {
      const query = TranscriptQuerySchema.parse({ maxToolResultLength: maxLen });
      const maxToolResultLength = query.maxToolResultLength ?? DEFAULT_MAX_TOOL_RESULT_LENGTH;
      const tTotal = performance.now();

      const { session, timing } = await this.sessionReaderService.getTranscriptWithTimings(
        sessionId,
        { maxToolResultLength },
      );

      const fingerprint = enrichmentFingerprint(session, timing.childRevision);
      const dtoCached = this.sessionCacheService.getDto(
        sessionId,
        timing.generation,
        maxToolResultLength,
        fingerprint,
      );
      if (dtoCached) {
        const totalMs = performance.now() - tTotal;
        logger.info(
          {
            sessionId,
            provider: timing.providerName,
            durationMs: {
              resolve: round2(timing.resolveMs),
              parseOrCacheHit: round2(timing.parseOrCacheHitMs),
              buildChunks: round2(timing.buildChunksMs),
              applyToolResultTruncation: round2(timing.applyToolResultTruncationMs),
              serializeTranscript: 0,
              total: round2(totalMs),
            },
            cacheHit: timing.cacheHit,
            dtoCacheHit: true,
            fileSizeBytes: timing.fileSizeBytes,
            responseBytes: dtoCached.responseBytes,
            messageCount: session.messages.length,
            chunkCount: (session.chunks ?? []).length,
            semanticStepCount: 0,
            truncationApplied: false,
          },
          'transcript.timing',
        );
        return dtoCached.result;
      }

      const tSerialize = performance.now();
      const chunks = session.chunks ?? [];
      const cursor = encodeParseCursor(timing, session.messages.length, chunks.length);
      const result = { ...this.serializeTranscript(session), cursor };
      const serializeTranscriptMs = performance.now() - tSerialize;

      const serializedJson = JSON.stringify(result);
      const responseBytes = Buffer.byteLength(serializedJson, 'utf8');
      const totalMs = performance.now() - tTotal;

      this.sessionCacheService.setDto(sessionId, timing.generation, {
        result: result as Record<string, unknown>,
        responseBytes,
        maxToolResultLength,
        enrichmentFingerprint: fingerprint,
      });

      const semanticStepCount = chunks.reduce((sum, chunk) => {
        if (chunk.type === 'ai' && 'semanticSteps' in chunk) {
          return sum + chunk.semanticSteps.length;
        }
        return sum;
      }, 0);

      const truncationApplied = session.messages.some((m) =>
        m.toolResults.some((tr) => tr.isTruncated),
      );

      logger.info(
        {
          sessionId,
          provider: timing.providerName,
          durationMs: {
            resolve: round2(timing.resolveMs),
            parseOrCacheHit: round2(timing.parseOrCacheHitMs),
            buildChunks: round2(timing.buildChunksMs),
            applyToolResultTruncation: round2(timing.applyToolResultTruncationMs),
            serializeTranscript: round2(serializeTranscriptMs),
            total: round2(totalMs),
          },
          cacheHit: timing.cacheHit,
          dtoCacheHit: false,
          fileSizeBytes: timing.fileSizeBytes,
          responseBytes,
          messageCount: session.messages.length,
          chunkCount: chunks.length,
          semanticStepCount,
          truncationApplied,
        },
        'transcript.timing',
      );

      return result;
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new BadRequestException(error.errors.map((e) => e.message).join(', '));
      }
      this.handleServiceError(error);
    }
  }

  /**
   * GET /api/sessions/:id/transcript/summary
   * Returns metrics only.
   */
  @Get(':id/transcript/summary')
  @ApiContract({
    id: 'sessions.get-transcript-summary',
    summary: 'Get the summary and metrics for a session transcript.',
    effect: 'read',
    routing: 'project',
  })
  async getTranscriptSummary(@Param('id') id: string) {
    logger.info({ sessionId: id }, 'GET /api/sessions/:id/transcript/summary');

    const sessionId = this.validateSessionId(id);

    try {
      return await this.sessionReaderService.getTranscriptSummary(sessionId);
    } catch (error) {
      this.handleServiceError(error);
    }
  }

  /**
   * GET /api/sessions/:id/transcript/index
   * Returns metadata and optional pages from one parsed session.
   */
  @Get(':id/transcript/index')
  @ApiContract({
    id: 'sessions.get-transcript-index',
    summary: 'Get the transcript index or a window of chunk references.',
    effect: 'read',
    routing: 'project',
    query: IndexQuerySchema,
  })
  @UseInterceptors(TranscriptJsonInterceptor)
  async getTranscriptIndex(
    @Param('id') id: string,
    @Query('pageSize') pageSize?: string,
    @Query('firstVirtualIndex') firstVirtualIndex?: string,
    @Query('lastVirtualIndex') lastVirtualIndex?: string,
    @Query('live') live?: string,
  ) {
    logger.info({ sessionId: id }, 'GET /api/sessions/:id/transcript/index');

    const sessionId = this.validateSessionId(id);

    try {
      const query = IndexQuerySchema.parse({ pageSize, firstVirtualIndex, lastVirtualIndex, live });
      if (query.pageSize === undefined) {
        return await this.sessionReaderService.getTranscriptIndex(sessionId);
      }
      const index = await this.sessionReaderService.getTranscriptIndex(sessionId, {
        ...query,
        pageSize: query.pageSize,
      });
      const pages = [];
      for (const page of index.pages ?? []) {
        pages.push({
          ...page,
          response: {
            ...page.response,
            chunks: await serializeChunksCooperatively(page.response.chunks),
          },
        });
      }
      return { ...index, pages: index.pages ? pages : undefined };
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new BadRequestException(error.errors.map((e) => e.message).join(', '));
      }
      this.handleServiceError(error);
    }
  }

  /**
   * GET /api/sessions/:id/transcript/chunks
   * Returns paginated UnifiedChunk[] with cursor-stable chunk IDs.
   */
  @Get(':id/transcript/chunks')
  @ApiContract({
    id: 'sessions.list-transcript-chunks',
    summary: 'Read a page of transcript chunks from an optional cursor.',
    effect: 'read',
    routing: 'project',
    query: ChunksQuerySchema,
  })
  @UseInterceptors(TranscriptJsonInterceptor)
  async getTranscriptChunks(
    @Param('id') id: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('direction') direction?: string,
  ) {
    logger.info(
      { sessionId: id, cursor, limit, direction },
      'GET /api/sessions/:id/transcript/chunks',
    );

    const sessionId = this.validateSessionId(id);

    try {
      const query = ChunksQuerySchema.parse({ cursor, limit, direction });
      const response = await this.sessionReaderService.getUnifiedTranscriptChunks(
        sessionId,
        query.cursor,
        query.limit,
        (query.direction as 'forward' | 'backward') ?? 'forward',
      );

      return {
        ...response,
        chunks: await serializeChunksCooperatively(response.chunks),
      };
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new BadRequestException(error.errors.map((e) => e.message).join(', '));
      }
      this.handleServiceError(error);
    }
  }

  /**
   * GET /api/sessions/:id/transcript/chunks/:chunkId
   * Returns a single UnifiedChunk by chunk ID.
   */
  @Get(':id/transcript/chunks/:chunkId')
  @ApiContract({
    id: 'sessions.get-transcript-chunk',
    summary: 'Read one transcript chunk by ID.',
    effect: 'read',
    routing: 'project',
  })
  async getTranscriptChunk(@Param('id') id: string, @Param('chunkId') chunkId: string) {
    logger.info({ sessionId: id, chunkId }, 'GET /api/sessions/:id/transcript/chunks/:chunkId');

    const sessionId = this.validateSessionId(id);

    try {
      ChunkIdParamSchema.parse(chunkId);
      const chunk = await this.sessionReaderService.getUnifiedTranscriptChunk(sessionId, chunkId);
      return serializeChunkToWire(chunk);
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new BadRequestException(error.errors.map((e) => e.message).join(', '));
      }
      this.handleServiceError(error);
    }
  }

  /**
   * GET /api/sessions/:id/transcript/tail?since=<cursor>
   * Returns chunks and messages after the cursor position.
   * Used for cursor-mismatch recovery in the WS push-delta protocol.
   */
  @Get(':id/transcript/tail')
  @ApiContract({
    id: 'sessions.get-transcript-tail',
    summary: 'Read transcript changes after a cursor.',
    effect: 'read',
    routing: 'project',
    query: z.object({ since: z.string().min(1) }),
  })
  @UseInterceptors(TranscriptJsonInterceptor)
  async getTranscriptTail(@Param('id') id: string, @Query('since') since?: string) {
    logger.info({ sessionId: id, since }, 'GET /api/sessions/:id/transcript/tail');

    const sessionId = this.validateSessionId(id);

    if (!since) {
      throw new BadRequestException('Query parameter "since" is required');
    }

    try {
      const result = await this.sessionReaderService.getTranscriptTail(sessionId, since);

      if (result === null) {
        throw new NotFoundException('Cursor expired — full transcript fetch required');
      }

      if (result.kind === 'full-refetch-required') {
        return result;
      }

      return {
        ...result,
        deltaChunks: await serializeChunksCooperatively(result.deltaChunks),
        deltaMessages: await cooperativeMap(result.deltaMessages, serializeMessageToWire),
      };
    } catch (error) {
      this.handleServiceError(error);
    }
  }

  /**
   * GET /api/sessions/:id/transcript/tool-result/:toolCallId
   * Returns the full, untruncated tool result for a specific tool call.
   */
  @Get(':id/transcript/tool-result/:toolCallId')
  @ApiContract({
    id: 'sessions.get-transcript-tool-result',
    summary: 'Read the full result of a transcript tool call.',
    effect: 'read',
    routing: 'project',
  })
  async getTranscriptToolResult(@Param('id') id: string, @Param('toolCallId') toolCallId: string) {
    logger.info(
      { sessionId: id, toolCallId },
      'GET /api/sessions/:id/transcript/tool-result/:toolCallId',
    );

    const sessionId = this.validateSessionId(id);

    try {
      const parsedToolCallId = ToolCallIdParamSchema.parse(toolCallId);
      return await this.sessionReaderService.getToolResult(sessionId, parsedToolCallId);
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new BadRequestException(error.errors.map((e) => e.message).join(', '));
      }
      this.handleServiceError(error);
    }
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private validateSessionId(id: string): string {
    const result = SessionIdParamSchema.safeParse(id);
    if (!result.success) {
      throw new BadRequestException('Session ID must be a valid UUID');
    }
    return result.data;
  }

  /**
   * Map domain exceptions to HTTP exceptions.
   */
  private handleServiceError(error: unknown): never {
    if (error instanceof NotFoundException) {
      throw error;
    }
    if (error instanceof NotFoundError) {
      throw new NotFoundException(error.message);
    }
    if (error instanceof ValidationError) {
      if (error.details?.category === 'file-access') {
        throw new UnprocessableEntityException(error.message);
      }
      throw new BadRequestException(error.message);
    }
    throw error;
  }

  private serializeTranscript(session: UnifiedSession) {
    return {
      ...session,
      messages: session.messages.map(serializeMessageToWire),
      chunks: session.chunks?.map(serializeChunkToWire),
    };
  }
}

function round2(ms: number): number {
  return Math.round(ms * 100) / 100;
}
