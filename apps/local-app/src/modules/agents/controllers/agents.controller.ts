import { TrackQuerySchema, trackScopeFromQuery } from '../../storage/models/track-query';
import { ALL_PROJECT_ROWS } from '../../projects/helpers/project-list-options';
import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  Inject,
  BadRequestException,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { ApiContract } from '../../../common/http/api-contract';
import {
  StorageService,
  STORAGE_SERVICE,
  type AgentStorage,
  type GuestStorage,
  type ProfileProviderConfigStorage,
} from '../../storage/interfaces/storage.interface';
import type { Agent } from '../../storage/models/domain.models';
import { SessionsService } from '../../sessions/services/sessions.service';
import { SessionCoordinatorService } from '../../sessions/services/session-coordinator.service';
import { SessionRuntime } from '../../sessions/services/session-runtime';
import { SessionDto } from '../../sessions/dtos/sessions.dto';
import { AgentLifecycleService } from '../../teams/services/agent-lifecycle.service';
import { TeamsService } from '../../teams/services/teams.service';
import { AgentDisabledError } from '../../../common/errors/error-types';
import { agentProjectMismatch } from '../../storage/models/agent-errors';
import { z } from 'zod';
import { createLogger } from '../../../common/logging/logger';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import {
  UserAgentMessagingService,
  type SendUserMessageResult,
} from '../services/user-agent-messaging.service';

const logger = createLogger('AgentsController');

/** Extended agent response with optional provider information (backward compatible) */
export interface AgentWithProvider extends Agent {
  providerName?: string;
  providerId?: string;
  /** Resolved config details when providerConfigId is set */
  providerConfig?: {
    id: string;
    providerId: string;
    providerName: string;
    options: string | null;
    hasEnv: boolean;
  };
}

/** Agent or guest item with type marker */
export interface AgentOrGuestItem {
  id: string;
  name: string;
  isProjectOwner: boolean;
  profileId: string | null;
  description?: string | null;
  type: 'agent' | 'guest';
  /** Always false for guests */
  disabled: boolean;
  /** Model override for agents; null for guests */
  modelOverride: string | null;
  /** Effort override for agents; null for guests (mirrors modelOverride) */
  effortOverride: string | null;
  /** For guests, their tmux session ID */
  tmuxSessionId?: string;
  /** Provider config ID for agents (Phase 4+) */
  providerConfigId?: string | null;
  /** Resolved provider config details for agents */
  providerConfig?: {
    id: string;
    name: string;
    providerId: string;
    providerName: string;
    /** Structured default model/effort from the selected config (chat dialog effective defaults) */
    model: string | null;
    effort: string | null;
  } | null;
}

/** Response shape for the restart endpoint */
export interface RestartAgentResponse {
  session: SessionDto;
  terminateStatus: 'success' | 'not_found' | 'error';
  terminateWarning?: string;
}

const RestartAgentSchema = z.object({
  projectId: z.string().min(1, 'projectId is required'),
});

const SendUserMessageSchema = z.object({
  projectId: z.string().min(1),
  text: z.string().regex(/\S/, 'Message text must contain a non-whitespace character'),
  clientMessageId: z.string().min(1).optional(),
});

const CreateAgentSchema = z.object({
  projectId: z.string().min(1, 'projectId is required'),
  profileId: z.string().min(1, 'profileId is required'),
  name: z.string().trim().min(1, 'name is required'),
  description: z.string().nullable().optional(),
  providerConfigId: z.string().min(1, 'providerConfigId is required'),
  modelOverride: z.string().trim().min(1).nullable().optional(),
  effortOverride: z.string().trim().min(1).nullable().optional(),
});

const UpdateAgentSchema = z.object({
  name: z.string().trim().min(1).optional(),
  isProjectOwner: z.boolean().optional(),
  profileId: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
  // providerConfigId can be updated but NOT set to null (DB column is NOT NULL)
  providerConfigId: z.string().min(1).optional(),
  modelOverride: z.string().min(1).nullable().optional(),
  // effortOverride mirrors modelOverride: verbatim storage, nullable (null = clear),
  // omitted = preserve. Online agents require a restart to apply (same as modelOverride).
  effortOverride: z.string().min(1).nullable().optional(),
});

const PROVIDER_CHANGE_NOTE =
  'A config of another provider needs modelOverride and effortOverride in the same request, each a value or null, when the agent stores it. Otherwise the reply is 409 and nothing changes.';

@ApiTags('Agents')
@Controller('api/agents')
export class AgentsController {
  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: Pick<AgentStorage, 'getAgent' | 'listAgents'> &
      GuestStorage &
      ProfileProviderConfigStorage &
      Pick<StorageService, 'getProvider' | 'listProvidersByIds'>,
    private readonly sessionsService: SessionsService,
    private readonly sessionCoordinator: SessionCoordinatorService,
    private readonly sessionRuntime: SessionRuntime,
    private readonly gate: ProjectWriteGate,
    private readonly teamsService: TeamsService,
    private readonly agentLifecycle: AgentLifecycleService,
    private readonly userMessaging: UserAgentMessagingService,
  ) {}

  @Post(':id/messages')
  @ApiContract({
    id: 'agents.send-message',
    summary: 'Send a user message to a running agent session.',
    description:
      'The message is never an answer to an open prompt: DevChain refuses it with PROMPT_NOT_CLEAR. ' +
      'The status unconfirmed means that a prompt opened while DevChain wrote the message, so it did ' +
      'not press Enter, and the text can still be in the input box. Do not send it again. Read the ' +
      'screen and tell the user.',
    effect: 'write',
    routing: 'project',
    body: SendUserMessageSchema,
  })
  @ApiOperation({ summary: 'Send a user message to a running agent session' })
  @ApiResponse({ status: 201, description: 'Message delivery receipt' })
  async sendMessage(
    @Param('id') agentId: string,
    @Body() body: unknown,
  ): Promise<SendUserMessageResult> {
    const message = SendUserMessageSchema.parse(body);
    return this.userMessaging.sendMessage({ ...message, agentId, source: 'rest' }, () => ({
      senderName: 'REST User',
      framing: 'plain',
    }));
  }

  @Get()
  @ApiContract({
    id: 'agents.list',
    summary: 'List the agents in a project and optionally include guests.',
    effect: 'read',
    routing: 'project',
    query: z.object({
      projectId: z.string().min(1),
      includeGuests: z.string().optional(),
      completeRoster: z.string().optional(),
      track: TrackQuerySchema,
    }),
  })
  async listAgents(
    @Query('projectId') projectId: string,
    @Query('includeGuests') includeGuests?: string,
    @Query('track') track?: string,
    @Query('completeRoster') completeRoster?: string,
  ) {
    logger.info({ projectId, includeGuests }, 'GET /api/agents');
    if (!projectId) {
      throw new BadRequestException('projectId query parameter required');
    }

    const scope = trackScopeFromQuery(track);
    // Track reads and the Chat roster (completeRoster) are not paged: their pickers and rosters need
    // every agent. The default Main read keeps its 100-row page.
    const completeMain = scope === 'main' && includeGuests === 'true' && completeRoster === 'true';
    const agentsResult = await (typeof scope === 'object' || completeMain
      ? this.storage.listAgents(projectId, scope, ALL_PROJECT_ROWS)
      : this.storage.listAgents(projectId, scope));

    // If includeGuests is not 'true', return just agents (backward compatible)
    if (includeGuests !== 'true') {
      return agentsResult;
    }

    // Track agents still need provider config details, while guests belong to Main.
    const guests = typeof scope === 'object' ? [] : await this.storage.listGuests(projectId);

    // Batch-load provider configs for all agents to avoid N+1 queries
    const configIds = agentsResult.items
      .map((a) => a.providerConfigId)
      .filter((id): id is string => id !== null && id !== undefined);

    const configs =
      configIds.length > 0 ? await this.storage.listProfileProviderConfigsByIds(configIds) : [];

    // Batch-load providers referenced by configs
    const providerIds = [...new Set(configs.map((c) => c.providerId))];
    const providers =
      providerIds.length > 0 ? await this.storage.listProvidersByIds(providerIds) : [];

    // Build lookup maps
    const configMap = new Map(configs.map((c) => [c.id, c]));
    const providerMap = new Map(providers.map((p) => [p.id, p]));

    const agentItems: AgentOrGuestItem[] = agentsResult.items.map((agent) => {
      const config = agent.providerConfigId ? configMap.get(agent.providerConfigId) : null;
      const provider = config ? providerMap.get(config.providerId) : null;

      return {
        ...(typeof scope === 'object' ? agent : {}),
        id: agent.id,
        name: agent.name,
        isProjectOwner: agent.isProjectOwner,
        profileId: agent.profileId,
        description: agent.description,
        type: 'agent' as const,
        disabled: agent.disabled,
        modelOverride: agent.modelOverride,
        effortOverride: agent.effortOverride,
        providerConfigId: agent.providerConfigId,
        providerConfig:
          config && provider
            ? {
                id: config.id,
                name: config.name,
                providerId: config.providerId,
                providerName: provider.name,
                model: config.model,
                effort: config.effort,
              }
            : null,
      };
    });

    const guestItems: AgentOrGuestItem[] = guests.map((guest) => ({
      id: guest.id,
      name: guest.name,
      isProjectOwner: false,
      profileId: null,
      description: null,
      type: 'guest' as const,
      disabled: false,
      modelOverride: null,
      effortOverride: null,
      tmuxSessionId: guest.tmuxSessionId,
      providerConfigId: null,
      providerConfig: null,
    }));

    return {
      items: [...agentItems, ...guestItems],
      total: agentsResult.total + guests.length,
      limit: agentsResult.limit,
      offset: agentsResult.offset,
    };
  }

  @Get(':id')
  @ApiContract({
    id: 'agents.get',
    summary: 'Get an agent with information about its selected provider config.',
    effect: 'read',
    routing: 'project',
    secrets: { response: ['providerConfig.options'] },
  })
  async getAgent(@Param('id') id: string): Promise<AgentWithProvider> {
    logger.info({ id }, 'GET /api/agents/:id');
    const agent = await this.storage.getAgent(id);

    // Build enriched response
    const result: AgentWithProvider = { ...agent };

    // If agent has providerConfigId, resolve config details
    if (agent.providerConfigId) {
      try {
        const config = await this.storage.getProfileProviderConfig(agent.providerConfigId);
        const provider = await this.storage.getProvider(config.providerId);
        result.providerId = provider.id;
        result.providerName = provider.name;
        result.providerConfig = {
          id: config.id,
          providerId: config.providerId,
          providerName: provider.name,
          options: config.options,
          hasEnv: config.env !== null && Object.keys(config.env).length > 0,
        };
      } catch (error) {
        logger.warn(
          { id, providerConfigId: agent.providerConfigId, error },
          'Failed to resolve provider config',
        );
      }
    }

    // Note: Legacy fallback to profile.providerId removed in Phase 4
    // Provider info is now always resolved via providerConfig

    return result;
  }

  @Post()
  @ApiContract({
    id: 'agents.create',
    summary: 'Create an agent with a profile and provider config.',
    effect: 'write',
    routing: 'project',
    body: CreateAgentSchema,
  })
  async createAgent(@Body() body: unknown): Promise<Agent> {
    logger.info('POST /api/agents');
    const data = CreateAgentSchema.parse(body);

    return this.agentLifecycle.create(data, { actor: null });
  }

  @Put(':id')
  @ApiContract({
    id: 'agents.update',
    summary: 'Update an agent and its provider or model selection.',
    effect: 'write',
    routing: 'project',
    description: PROVIDER_CHANGE_NOTE,
    body: UpdateAgentSchema,
  })
  async updateAgent(@Param('id') id: string, @Body() body: unknown): Promise<Agent> {
    logger.info({ id }, 'PUT /api/agents/:id');
    return this.applyAgentUpdate(id, body);
  }

  @Patch(':id')
  @ApiContract({
    id: 'agents.patch',
    summary: 'Update selected fields of an agent.',
    effect: 'write',
    routing: 'project',
    description: PROVIDER_CHANGE_NOTE,
    body: UpdateAgentSchema,
  })
  async patchAgent(@Param('id') id: string, @Body() body: unknown): Promise<Agent> {
    logger.info({ id }, 'PATCH /api/agents/:id');
    return this.applyAgentUpdate(id, body);
  }

  private async applyAgentUpdate(id: string, body: unknown): Promise<Agent> {
    const data = UpdateAgentSchema.parse(body);
    return this.agentLifecycle.update(id, data);
  }

  @Delete(':id')
  @ApiContract({
    id: 'agents.delete',
    summary: 'Delete an agent from a project.',
    effect: 'destructive',
    routing: 'project',
  })
  async deleteAgent(@Param('id') id: string): Promise<void> {
    logger.info({ id }, 'DELETE /api/agents/:id');
    await this.agentLifecycle.delete(id, { actor: null });
  }

  /** Disable a team agent and stop its running session. Repeating it is allowed. */
  @Post(':id/disable')
  @ApiContract({
    id: 'agents.disable',
    summary: 'Disable a team agent and stop its running session.',
    effect: 'write',
    routing: 'project',
  })
  async disableAgent(@Param('id') agentId: string): Promise<Agent> {
    logger.info({ agentId }, 'POST /api/agents/:id/disable');
    return this.teamsService.disableAgent(agentId, 'web-api');
  }

  /** Clear the disabled flag. Starts no session. */
  @Post(':id/enable')
  @ApiContract({
    id: 'agents.enable',
    summary: 'Enable a disabled agent.',
    effect: 'write',
    routing: 'project',
  })
  async enableAgent(@Param('id') agentId: string): Promise<Agent> {
    logger.info({ agentId }, 'POST /api/agents/:id/enable');
    return this.teamsService.enableAgent(agentId);
  }

  /**
   * Restart an agent session through sequential terminate and launch operations.
   * Each operation owns its per-agent lock acquisition.
   */
  @Post(':id/restart')
  @ApiContract({
    id: 'agents.restart',
    summary: 'Restart an agent in a new session and report the prior stop outcome.',
    effect: 'write',
    routing: 'project',
    body: RestartAgentSchema,
  })
  async restartAgent(
    @Param('id') agentId: string,
    @Body() body: unknown,
  ): Promise<RestartAgentResponse> {
    logger.info({ agentId }, 'POST /api/agents/:id/restart');

    // Validate request body
    const parseResult = RestartAgentSchema.safeParse(body);
    if (!parseResult.success) {
      throw new BadRequestException(parseResult.error.errors.map((e) => e.message).join(', '));
    }
    const { projectId } = parseResult.data;

    // Verify agent exists and belongs to the project
    const agent = await this.storage.getAgent(agentId);
    if (agent.projectId !== projectId) {
      throw agentProjectMismatch(agentId, projectId);
    }
    // Refuse before the terminate so a refused launch never leaves the agent stopped.
    if (agent.disabled) {
      throw new AgentDisabledError(agent);
    }
    // Also checks write admission first.
    const restartProof = await this.sessionRuntime.verifyAgentProvider(agentId, projectId);

    // Terminate and launch each acquire the per-agent lock internally and in
    // sequence. Never wrap this restart in an outer/composite lock: the
    // coordinator is non-reentrant.
    let terminateStatus: 'success' | 'not_found' | 'error' = 'not_found';
    let terminateWarning: string | undefined;

    // Find and terminate existing session for this agent
    const activeSessions = await this.sessionsService.listActiveSessions(projectId);
    const existingSession = activeSessions.find((s) => s.agentId === agentId);

    if (existingSession) {
      try {
        logger.info(
          { sessionId: existingSession.id, agentId },
          'Terminating existing session before restart',
        );
        await this.sessionsService.terminateSession(
          existingSession.id,
          { source: 'web-api', reason: 'restart' },
          // A project frozen since the check above refuses the stop, and the launch refuses too.
          { expectedAgentId: agentId, admit: () => this.gate.assertWritable(projectId) },
        );
        terminateStatus = 'success';
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(
          { sessionId: existingSession.id, error: message },
          'Failed to terminate session',
        );
        terminateStatus = 'error';
        terminateWarning = `Previous session may still be running: ${message}`;
      }
    }

    // Launch new independent session (no epicId)
    // launchSession() is idempotent and handles its own locking internally
    logger.info({ agentId, projectId }, 'Launching new session');
    const newSession = await this.sessionRuntime.launch({ agentId, projectId }, restartProof);

    // Convert SessionDetailDto to SessionDto (strip nested objects)
    const sessionDto: SessionDto = {
      id: newSession.id,
      epicId: newSession.epicId,
      agentId: newSession.agentId,
      tmuxSessionId: newSession.tmuxSessionId,
      status: newSession.status,
      startedAt: newSession.startedAt,
      endedAt: newSession.endedAt,
      createdAt: newSession.createdAt,
      updatedAt: newSession.updatedAt,
    };

    const result = { session: sessionDto, terminateStatus, terminateWarning };

    logger.info(
      { agentId, sessionId: result.session.id, terminateStatus: result.terminateStatus },
      'Agent restart completed',
    );

    return result;
  }
}
