import { operatorExecution, operatorProjectFilter } from '../../../common/http/operator-request';
import {
  Controller,
  Post,
  Patch,
  Delete,
  Get,
  Body,
  Param,
  Query,
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { ApiContract, ApiExcluded } from '../../../common/http/api-contract';
import { z } from 'zod';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { SessionsService } from '../services/sessions.service';
import { ConversationCopyService } from '../services/conversation-copy/conversation-copy.service';
import { SessionTreeService } from '../services/session-tree.service';
import { SessionRuntime } from '../services/session-runtime';
import {
  PROMPT_OPEN_REASON,
  SessionsMessagePoolService,
  type ForceDeferredResult,
  type MessageLogEntry,
  type PoolDetails,
} from '../services/sessions-message-pool.service';
import {
  LaunchSessionSchema,
  RestoreSessionSchema,
  RollbackSessionSchema,
  StartFromSavePointSchema,
  CreateSessionSavePointSchema,
  AgentSessionPageQuerySchema,
  TerminateSessionQuerySchema,
  SessionDetailDto,
  SessionDto,
  AgentPresenceResponseDto,
  SessionHistoryResponseDto,
  type SessionTreeNodeDto,
  type SessionTreeResponseDto,
} from '../dtos/sessions.dto';
import { AppError } from '../../../common/errors/error-types';
import { createLogger } from '../../../common/logging/logger';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';

const logger = createLogger('SessionsController');

/** Query params for GET /messages */
const MessagesQuerySchema = z.object({
  projectId: z.string().uuid('projectId must be a valid UUID').optional(),
  agentId: z.string().uuid('agentId must be a valid UUID').optional(),
  status: z.enum(['queued', 'delivered', 'failed', 'unconfirmed']).optional(),
  source: z.string().optional(),
  limit: z
    .string()
    .optional()
    .transform((val) => {
      if (!val) return 100; // Default
      const num = parseInt(val, 10);
      if (isNaN(num) || num < 1) return 100;
      return Math.min(num, 500); // Max 500
    }),
});

const MessagesWireQuerySchema = MessagesQuerySchema.extend({
  status: z
    .string()
    .refine((value) => MessagesQuerySchema.shape.status.safeParse(value.toLowerCase()).success)
    .describe(
      `Case-insensitive status: ${MessagesQuerySchema.shape.status.unwrap().options.join(', ')}`,
    )
    .optional(),
});

/** Query params for GET /pools */
const PoolsQuerySchema = z.object({
  projectId: z.string().uuid('projectId must be a valid UUID').optional(),
});

const ReleaseHumanHoldSchema = z.object({
  projectId: z.string().uuid('projectId must be a valid UUID'),
  /** The page showed the warning about a menu that DevChain sees. */
  menuWarningShown: z.boolean().optional(),
  draftWarningShown: z.boolean().optional(),
  logPromptIds: z.array(z.string().uuid()).optional(),
  permissionWarningShown: z.boolean().optional(),
  permissionMarks: z
    .array(
      z.object({ requestId: z.string().uuid(), requests: z.number().int().positive() }).strict(),
    )
    .optional(),
});

const ForceDeferredSchema = z.object({
  projectId: z.string().uuid('projectId must be a valid UUID'),
  sessionId: z.string().uuid('sessionId must be a valid UUID'),
  messageIds: z.array(z.string().uuid('Each messageId must be a valid UUID')).min(1),
});

/** Query params for GET /sessions and GET /sessions/agents/presence */
const ProjectIdQuerySchema = z.object({
  projectId: z.string().uuid('projectId must be a valid UUID').optional(),
});

/** Body schema for PATCH /sessions/:id (rename) */
const RenameSessionSchema = z.object({
  projectId: z.string().uuid('projectId must be a valid UUID'),
  name: z.string().trim().max(120).nullable(),
});

/** Query params for DELETE /sessions/:id/record */
const DeleteRecordQuerySchema = z.object({
  projectId: z.string().uuid('projectId must be a valid UUID'),
});

/** Preview of a message log entry (omits full text for list performance) */
interface MessageLogPreview {
  id: string;
  timestamp: number;
  projectId: string;
  agentId: string;
  agentName: string;
  /** First 100 characters of message text */
  preview: string;
  source: string;
  senderAgentId?: string;
  status: 'queued' | 'delivered' | 'failed' | 'unconfirmed';
  batchId?: string;
  deliveredAt?: number;
  error?: string;
  immediate: boolean;
  nonce?: string;
  confirmedAt?: number;
  retryCount?: number;
  failureCode?: string;
}

/** Response type for messages list endpoint */
interface MessagesResponse {
  messages: MessageLogPreview[];
  total: number;
}

/** Response type for single message endpoint */
interface MessageDetailResponse {
  message: MessageLogEntry;
}

/** Response type for pools endpoint */
interface PoolsResponse {
  pools: PoolDetails[];
}

function promptOpen(): AppError {
  return new AppError(PROMPT_OPEN_REASON, 'PROMPT_OPEN', 409);
}

@ApiTags('Sessions')
@Controller('api/sessions')
export class SessionsController {
  constructor(
    private readonly sessionsService: SessionsService,
    private readonly messagePoolService: SessionsMessagePoolService,
    private readonly sessionRuntime: SessionRuntime,
    private readonly gate: ProjectWriteGate,
    private readonly conversationCopy: ConversationCopyService,
    private readonly sessionTree: SessionTreeService,
  ) {}

  /**
   * Launch a new session
   */
  @Post('launch')
  @ApiContract({
    id: 'sessions.launch',
    summary: 'Launch a session for an agent in a project.',
    effect: 'write',
    routing: 'project',
    body: LaunchSessionSchema,
  })
  async launchSession(@Body() body: unknown): Promise<SessionDetailDto> {
    logger.info('POST /api/sessions/launch');
    const data = LaunchSessionSchema.parse(body);
    return this.sessionRuntime.launch(data);
  }

  /**
   * Rename a session.
   */
  @Patch(':id')
  @ApiContract({
    id: 'sessions.rename',
    summary: 'Rename a session or clear its custom name.',
    effect: 'write',
    routing: 'project',
    body: RenameSessionSchema,
  })
  async renameSession(@Param('id') id: string, @Body() body: unknown): Promise<SessionDto> {
    logger.info({ sessionId: id }, 'PATCH /api/sessions/:id');

    const parsed = RenameSessionSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.errors.map((e) => e.message).join(', '));
    }

    // Shared ownership guard (NotFound / Forbidden) — same helper the cloud-tunnel
    // chat.renameSession RPC uses, so the two transports cannot drift.
    await this.sessionsService.validateSessionInProject(id, parsed.data.projectId);
    // Admit before renaming raw session SQL records.
    this.gate.assertWritable(parsed.data.projectId);

    return this.sessionsService.updateName(id, parsed.data.name);
  }

  /**
   * Delete a session history record (DB row only — transcript files stay on disk).
   * MUST be declared before DELETE ':id' to avoid route shadowing.
   */
  @Delete(':id/record')
  @ApiContract({
    id: 'sessions.delete-record',
    summary: 'Delete a stopped or failed session history record.',
    effect: 'destructive',
    routing: 'project',
    query: DeleteRecordQuerySchema,
  })
  async deleteSessionRecord(
    @Param('id') id: string,
    @Query('projectId') projectId?: string,
  ): Promise<{ deleted: boolean }> {
    logger.info({ sessionId: id }, 'DELETE /api/sessions/:id/record');

    const query = DeleteRecordQuerySchema.safeParse({ projectId });
    if (!query.success) {
      throw new BadRequestException(query.error.errors.map((e) => e.message).join(', '));
    }

    // Shared ownership guard (NotFound / Forbidden) — same helper the cloud-tunnel
    // chat.deleteSessionRecord RPC uses. Running-status check layered on top.
    const session = await this.sessionsService.validateSessionInProject(id, query.data.projectId);
    // Admit before deleting raw session SQL records.
    this.gate.assertWritable(query.data.projectId);

    if (session.status === 'running') {
      throw new ConflictException('STATUS_RUNNING');
    }

    return await this.sessionsService.hardDeleteRecord(id);
  }

  /**
   * Terminate a session. With `expectedAgentId`, stops nothing when another agent owns the session
   * by then; without it, follows the owner.
   */
  @Delete(':id')
  @ApiContract({
    id: 'sessions.terminate',
    summary: 'Stop an active session.',
    effect: 'destructive',
    routing: 'project',
    query: TerminateSessionQuerySchema,
  })
  async terminateSession(
    @Param('id') id: string,
    @Query('expectedAgentId') expectedAgentId?: string,
  ): Promise<{ message: string }> {
    logger.info({ sessionId: id, expectedAgentId }, 'DELETE /api/sessions/:id');
    const parsed = TerminateSessionQuerySchema.safeParse({ expectedAgentId });
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.errors.map((e) => e.message).join(', '));
    }
    await this.sessionsService.terminateSession(
      id,
      { source: 'web-api', reason: 'user-requested' },
      { expectedAgentId: parsed.data.expectedAgentId },
    );
    return { message: 'Session terminated successfully' };
  }

  /**
   * List all active sessions
   */
  @Get()
  @ApiContract({
    id: 'sessions.list',
    summary: 'List active sessions on an instance, optionally for a single project.',
    effect: 'read',
    routing: 'instance',
    query: ProjectIdQuerySchema,
  })
  async listActiveSessions(@Query('projectId') projectId?: string): Promise<SessionDto[]> {
    logger.info({ projectId }, 'GET /api/sessions');

    try {
      const query = ProjectIdQuerySchema.parse({ projectId });
      const scope = operatorExecution('sessions.list')?.filter;
      if (scope)
        return (
          await Promise.all(
            scope.projectIds.map((id) => this.sessionsService.listActiveSessions(id)),
          )
        ).flat();
      return this.sessionsService.listActiveSessions(query.projectId);
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new BadRequestException(error.errors.map((e) => e.message).join(', '));
      }
      throw error;
    }
  }

  /**
   * Get agent presence (online status and session ID)
   */
  @Get('agents/presence')
  @ApiContract({
    id: 'sessions.get-agent-presence',
    summary: 'Get agent presence and current activity, optionally for a single project.',
    effect: 'read',
    routing: 'instance',
    query: ProjectIdQuerySchema,
  })
  async getAgentPresence(
    @Query('projectId') projectId?: string,
  ): Promise<AgentPresenceResponseDto> {
    logger.info({ projectId }, 'GET /api/sessions/agents/presence');

    try {
      const query = ProjectIdQuerySchema.parse({ projectId });
      const scope = operatorExecution('sessions.get-agent-presence')?.filter;
      const presenceMaps = scope
        ? await Promise.all(scope.projectIds.map((id) => this.sessionsService.getAgentPresence(id)))
        : [await this.sessionsService.getAgentPresence(query.projectId)];
      const response: AgentPresenceResponseDto = {};

      for (const presenceMap of presenceMaps) {
        for (const [agentId, presence] of presenceMap) {
          response[agentId] = presence;
        }
      }

      return response;
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new BadRequestException(error.errors.map((e) => e.message).join(', '));
      }
      throw error;
    }
  }

  /**
   * Get message activity log (previews only)
   * Supports filtering by projectId, agentId, status, source
   * Returns newest messages first with text truncated to 100 chars
   * Use GET /messages/:id for full message content
   */
  @Get('messages')
  @ApiContract({
    id: 'sessions.list-messages',
    summary: 'List recent message delivery log previews with filters.',
    effect: 'read',
    routing: 'instance',
    query: MessagesWireQuerySchema,
  })
  getMessages(
    @Query('projectId') projectId?: string,
    @Query('agentId') agentId?: string,
    @Query('status') status?: string,
    @Query('source') source?: string,
    @Query('limit') limit?: string,
  ): MessagesResponse {
    logger.info({ projectId, agentId, status, source, limit }, 'GET /api/sessions/messages');

    try {
      const query = MessagesQuerySchema.parse({
        projectId,
        agentId,
        status: status?.toLowerCase(),
        source,
        limit,
      });

      // Get all messages matching filters (without limit) to get total count
      const scope = operatorExecution('sessions.list-messages');
      const messagesForQuery = this.messagePoolService.getMessageLog({
        projectId: query.projectId,
        agentId: query.agentId,
        status: query.status,
        source: query.source,
      });

      const allMessages = scope ? messagesForQuery.filter(scope.messageFilter()) : messagesForQuery;
      // Apply limit for response
      const limitedMessages = allMessages.slice(0, query.limit);

      // Convert to previews (truncate text to 100 chars for performance)
      const PREVIEW_LENGTH = 100;
      const messages: MessageLogPreview[] = limitedMessages.map((msg) => ({
        id: msg.id,
        timestamp: msg.timestamp,
        projectId: msg.projectId,
        agentId: msg.agentId,
        agentName: msg.agentName,
        preview:
          msg.text.length > PREVIEW_LENGTH ? msg.text.slice(0, PREVIEW_LENGTH) + '...' : msg.text,
        source: msg.source,
        senderAgentId: msg.senderAgentId,
        status: msg.status,
        batchId: msg.batchId,
        deliveredAt: msg.deliveredAt,
        error: msg.error,
        immediate: msg.immediate,
        nonce: msg.nonce,
        confirmedAt: msg.confirmedAt,
        retryCount: msg.retryCount,
        failureCode: msg.failureCode,
      }));

      return {
        messages,
        total: allMessages.length,
      };
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new BadRequestException(error.errors.map((e) => e.message).join(', '));
      }
      throw error;
    }
  }

  /**
   * Get a single message by ID with full content
   */
  @Get('messages/:id')
  @ApiContract({
    id: 'sessions.get-message',
    summary: 'Get the full log entry for a message by ID.',
    effect: 'read',
    routing: 'project',
  })
  getMessage(@Param('id') id: string): MessageDetailResponse {
    logger.info({ messageId: id }, 'GET /api/sessions/messages/:id');

    // Validate UUID format
    const uuidSchema = z.string().uuid('Message ID must be a valid UUID');
    const parseResult = uuidSchema.safeParse(id);
    if (!parseResult.success) {
      throw new BadRequestException('Message ID must be a valid UUID');
    }

    const message = this.messagePoolService.getMessageById(id);
    if (!message) {
      throw new NotFoundException(`Message with ID ${id} not found`);
    }

    return { message };
  }

  /**
   * Get current message pool details
   * Shows pending messages per agent with previews
   */
  @Get('pools')
  @ApiContract({
    id: 'sessions.list-pools',
    summary: 'List queued-message details on an instance, optionally for a single project.',
    effect: 'read',
    routing: 'instance',
    query: PoolsQuerySchema,
  })
  getPools(@Query('projectId') projectId?: string): PoolsResponse {
    logger.info({ projectId }, 'GET /api/sessions/pools');

    try {
      const query = PoolsQuerySchema.parse({ projectId });
      const allowed = operatorProjectFilter('sessions.list-pools');
      const pools = this.messagePoolService.getPoolDetails(query.projectId);
      return {
        pools: allowed ? pools.filter((item) => allowed.has(item.projectId)) : pools,
      };
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new BadRequestException(error.errors.map((e) => e.message).join(', '));
      }
      throw error;
    }
  }

  @Post('pools/:agentId/release-human-hold')
  @ApiExcluded({
    reason: 'human-only',
    note: 'Releases held messages after a person confirms their terminal draft is clear.',
  })
  async releaseHumanHold(
    @Param('agentId') agentId: string,
    @Body() body: unknown,
  ): Promise<{ released: true }> {
    const parsedAgentId = z.string().uuid('agentId must be a valid UUID').safeParse(agentId);
    const parsedBody = ReleaseHumanHoldSchema.safeParse(body);
    if (!parsedAgentId.success || !parsedBody.success) {
      const errors = [
        ...(parsedAgentId.success ? [] : parsedAgentId.error.errors),
        ...(parsedBody.success ? [] : parsedBody.error.errors),
      ];
      throw new BadRequestException(errors.map((error) => error.message).join(', '));
    }

    const result = await this.messagePoolService.releaseHumanHeldMessages(
      parsedAgentId.data,
      parsedBody.data.projectId,
      {
        menuWarningShown: parsedBody.data.menuWarningShown,
        draftWarningShown: parsedBody.data.draftWarningShown,
        logPromptIds: parsedBody.data.logPromptIds,
        permissionWarningShown: parsedBody.data.permissionWarningShown,
        permissionMarks: parsedBody.data.permissionMarks,
      },
    );
    if (result.status === 'not_found') {
      throw new NotFoundException('No human-held messages exist for this agent and project');
    }
    if (result.status === 'not_ready') {
      throw new ConflictException('Human input must remain idle for 30 seconds before release');
    }
    if (result.status === 'prompt_open') throw promptOpen();
    return { released: true };
  }

  @Post('pools/:agentId/force-deferred')
  @ApiExcluded({
    reason: 'human-only',
    note: 'Forces delivery after a person confirms the exact session and message batch.',
  })
  async forceDeferred(
    @Param('agentId') agentId: string,
    @Body() body: unknown,
  ): Promise<Exclude<ForceDeferredResult, { status: 'not_found' | 'conflict' }>> {
    const parsedAgentId = z.string().uuid('agentId must be a valid UUID').safeParse(agentId);
    const parsedBody = ForceDeferredSchema.safeParse(body);
    if (!parsedAgentId.success || !parsedBody.success) {
      const errors = [
        ...(parsedAgentId.success ? [] : parsedAgentId.error.errors),
        ...(parsedBody.success ? [] : parsedBody.error.errors),
      ];
      throw new BadRequestException(errors.map((error) => error.message).join(', '));
    }

    const result = await this.messagePoolService.forceDeferredDelivery(
      parsedAgentId.data,
      parsedBody.data.projectId,
      parsedBody.data.sessionId,
      parsedBody.data.messageIds,
    );
    if (result.status === 'not_found') {
      throw new NotFoundException('No eligible deferred messages found for this agent and session');
    }
    if (result.status === 'conflict') {
      if (result.promptOpen) throw promptOpen();
      throw new ConflictException(result.reason);
    }
    return result;
  }

  /**
   * Get paginated history of stopped/failed sessions for an agent.
   * MUST remain declared before @Get(':id') — NestJS evaluates routes in declaration order.
   */
  @Get('agents/:agentId/history')
  @ApiContract({
    id: 'sessions.list-agent-history',
    summary: 'List paginated stopped and failed sessions for an agent or its family.',
    effect: 'read',
    routing: 'project',
    query: AgentSessionPageQuerySchema,
  })
  async getAgentSessionHistory(
    @Param('agentId') agentId: string,
    @Query('projectId') projectId?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('scope') scope?: string,
  ): Promise<SessionHistoryResponseDto> {
    logger.info({ agentId }, 'GET /api/sessions/agents/:agentId/history');

    try {
      const query = AgentSessionPageQuerySchema.parse({ projectId, cursor, limit, scope });
      return this.sessionsService.getAgentSessionHistory(
        agentId,
        query.projectId,
        query.cursor,
        query.limit,
        query.scope,
      );
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new BadRequestException(error.errors.map((e) => e.message).join(', '));
      }
      throw error;
    }
  }

  @Get('agents/:agentId/tree')
  @ApiContract({
    id: 'sessions.get-agent-tree',
    summary: 'List session roots, descendants, and save point availability for an agent.',
    effect: 'read',
    routing: 'project',
    query: AgentSessionPageQuerySchema,
  })
  @ApiOperation({ summary: 'List session tree roots and their descendants for an agent' })
  @ApiResponse({
    status: 200,
    description: 'Root page with session nodes and save point availability',
  })
  @ApiResponse({ status: 403, description: 'Agent belongs to a different project' })
  async getAgentSessionTree(
    @Param('agentId') agentId: string,
    @Query() query: unknown,
  ): Promise<SessionTreeResponseDto> {
    const parsed = AgentSessionPageQuerySchema.safeParse(query);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.errors.map((error) => error.message).join(', '));
    }
    const { projectId, cursor, limit, scope } = parsed.data;
    return this.sessionTree.getAgentSessionTree(agentId, projectId, cursor, limit, scope);
  }

  @Post(':id/save-points')
  @ApiContract({
    id: 'sessions.create-save-point',
    summary: 'Save a copy of a live session conversation.',
    effect: 'write',
    routing: 'project',
    body: CreateSessionSavePointSchema,
  })
  @ApiOperation({ summary: 'Save a copy of a live session conversation' })
  @ApiResponse({ status: 201, description: 'New save point tree node' })
  @ApiResponse({ status: 409, description: 'Session or provider does not permit a save point' })
  async createSavePoint(
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<SessionTreeNodeDto> {
    const parsed = CreateSessionSavePointSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.errors.map((error) => error.message).join(', '));
    }
    return this.conversationCopy.createSavePoint(id, parsed.data.projectId);
  }

  @Post(':savePointId/start')
  @ApiContract({
    id: 'sessions.fork',
    summary: 'Start a new session copied from a session or save point.',
    effect: 'write',
    routing: 'project',
    body: StartFromSavePointSchema,
  })
  @ApiOperation({ summary: 'Fork a session or a save point into a new session' })
  @ApiResponse({ status: 201, description: 'The new running session' })
  @ApiResponse({ status: 409, description: 'Fork source, agent, or running session conflict' })
  async startFromSavePoint(
    @Param('savePointId') savePointId: string,
    @Body() body: unknown,
  ): Promise<SessionDetailDto> {
    const parsed = StartFromSavePointSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.errors.map((error) => error.message).join(', '));
    }
    return this.sessionRuntime.startFromSavePoint(savePointId, parsed.data);
  }

  /** MUST remain declared before @Get(':id') — NestJS evaluates routes in declaration order. */
  @Post(':id/rollback')
  @ApiContract({
    id: 'sessions.rollback',
    summary: 'Restart a session at a save point on the same session record.',
    effect: 'destructive',
    routing: 'project',
    body: RollbackSessionSchema,
  })
  @ApiOperation({ summary: 'Restart a session at one of its save points on the same row' })
  @ApiResponse({ status: 201, description: 'The rolled-back running session' })
  @ApiResponse({ status: 409, description: 'Save point, session, or running session conflict' })
  async rollbackSession(@Param('id') id: string, @Body() body: unknown): Promise<SessionDetailDto> {
    const parsed = RollbackSessionSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.errors.map((e) => e.message).join(', '));
    }
    return this.sessionRuntime.rollback(id, parsed.data);
  }

  /**
   * Restore a previously stopped/failed session.
   * MUST remain declared before @Get(':id') — NestJS evaluates routes in declaration order.
   */
  @Post(':id/restore')
  @ApiContract({
    id: 'sessions.restore',
    summary: 'Restore a stopped or failed session.',
    effect: 'write',
    routing: 'project',
    body: RestoreSessionSchema,
  })
  @ApiOperation({ summary: 'Restore a stopped or failed session' })
  @ApiResponse({ status: 201, description: 'The restored running session' })
  @ApiResponse({ status: 409, description: 'Restore target or running session conflict' })
  async restoreSession(@Param('id') id: string, @Body() body: unknown): Promise<SessionDetailDto> {
    logger.info({ sessionId: id }, 'POST /api/sessions/:id/restore');

    const parsed = RestoreSessionSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.errors.map((e) => e.message).join(', '));
    }

    const { projectId, replaceRunningSessionId, targetAgentId, switchToProviderConfigId } =
      parsed.data;
    return this.sessionRuntime.restore(id, projectId, {
      replaceRunningSessionId,
      targetAgentId,
      switchToProviderConfigId,
    });
  }

  /**
   * Get session by ID
   */
  @Get(':id')
  @ApiContract({
    id: 'sessions.get',
    summary: 'Get a session by ID.',
    effect: 'read',
    routing: 'project',
  })
  getSession(@Param('id') id: string): SessionDto | null {
    logger.info({ sessionId: id }, 'GET /api/sessions/:id');
    return this.sessionsService.getSession(id);
  }
}
