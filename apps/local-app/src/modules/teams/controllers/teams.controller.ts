import { TrackQuerySchema, trackScopeFromQuery } from '../../storage/models/track-query';
import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Body,
  Query,
  Inject,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { ApiContract } from '../../../common/http/api-contract';
import { z } from 'zod';
import { createLogger } from '../../../common/logging/logger';
import { STORAGE_SERVICE, type AgentStorage } from '../../storage/interfaces/storage.interface';
import { TeamsService } from '../services/teams.service';

const logger = createLogger('TeamsController');

const CreateTeamSchema = z.object({
  projectId: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullable().optional(),
  teamLeadAgentId: z.string().min(1).nullable().optional(),
  memberAgentIds: z.array(z.string().min(1)).min(1),
  maxMembers: z.number().int().min(2).max(10).optional(),
  maxConcurrentTasks: z.number().int().min(1).max(10).optional(),
  allowTeamLeadCreateAgents: z.boolean().optional(),
  profileIds: z.array(z.string().min(1)).optional().default([]),
  profileConfigSelections: z
    .array(
      z
        .object({
          profileId: z.string().uuid(),
          configIds: z.array(z.string().uuid()),
        })
        .strict(),
    )
    .optional(),
});

const UpdateTeamSchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
  teamLeadAgentId: z.string().min(1).nullable().optional(),
  memberAgentIds: z.array(z.string().min(1)).min(1).optional(),
  maxMembers: z.number().int().min(2).max(10).optional(),
  maxConcurrentTasks: z.number().int().min(1).max(10).optional(),
  allowTeamLeadCreateAgents: z.boolean().optional(),
  profileIds: z.array(z.string().min(1)).optional(),
  profileConfigSelections: z
    .array(
      z
        .object({
          profileId: z.string().uuid(),
          configIds: z.array(z.string().uuid()),
        })
        .strict(),
    )
    .optional(),
});

const CreateTeamAgentSchema = z
  .object({
    providerConfigId: z.string().uuid(),
    name: z.string().trim().min(1),
    description: z.string().optional(),
  })
  .strict();

/** Member with resolved agent name and lead flag */
export interface TeamMemberResponse {
  agentId: string;
  agentName: string | null;
  isLead: boolean;
  createdAt: string;
}

/** Get team response with enriched members */
export interface TeamDetailResponse {
  id: string;
  projectId: string;
  name: string;
  description: string | null;
  teamLeadAgentId: string | null;
  teamLeadAgentName: string | null;
  maxMembers: number;
  maxConcurrentTasks: number;
  allowTeamLeadCreateAgents: boolean;
  members: TeamMemberResponse[];
  profileIds: string[];
  profileConfigSelections: Array<{ profileId: string; configIds: string[] }>;
  createdAt: string;
  updatedAt: string;
}

@Controller('api/teams')
export class TeamsController {
  constructor(
    private readonly teamsService: TeamsService,
    @Inject(STORAGE_SERVICE) private readonly storage: AgentStorage,
  ) {}

  @Get()
  @ApiContract({
    id: 'teams.list',
    summary: 'List the teams in a project.',
    effect: 'read',
    routing: 'project',
    query: z.object({
      projectId: z.string().min(1),
      limit: z.string().optional(),
      offset: z.string().optional(),
      track: TrackQuerySchema,
    }),
  })
  async listTeams(
    @Query('projectId') projectId: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('track') track?: string,
  ) {
    logger.info({ projectId }, 'GET /api/teams');
    if (!projectId) {
      throw new BadRequestException('projectId query parameter required');
    }

    return this.teamsService.listTeams(projectId, trackScopeFromQuery(track), {
      limit: limit ? parseInt(limit, 10) : undefined,
      offset: offset ? parseInt(offset, 10) : undefined,
    });
  }

  @Get(':id')
  @ApiContract({
    id: 'teams.get',
    summary: 'Get team membership and the allowed profiles and provider configs.',
    effect: 'read',
    routing: 'project',
  })
  async getTeam(@Param('id') id: string): Promise<TeamDetailResponse> {
    logger.info({ id }, 'GET /api/teams/:id');

    const team = await this.teamsService.getTeam(id);
    if (!team) {
      throw new NotFoundException(`Team with identifier ${id} not found`);
    }

    // Batch-load agent names for all members + lead
    const allAgentIds = [
      ...new Set([
        ...team.members.map((m) => m.agentId),
        ...(team.teamLeadAgentId ? [team.teamLeadAgentId] : []),
      ]),
    ];
    const agentNameMap = await this.resolveAgentNames(allAgentIds);

    return {
      id: team.id,
      projectId: team.projectId,
      name: team.name,
      description: team.description,
      teamLeadAgentId: team.teamLeadAgentId,
      teamLeadAgentName: team.teamLeadAgentId ? (agentNameMap[team.teamLeadAgentId] ?? null) : null,
      maxMembers: team.maxMembers,
      maxConcurrentTasks: team.maxConcurrentTasks,
      allowTeamLeadCreateAgents: team.allowTeamLeadCreateAgents,
      members: team.members.map((m) => ({
        agentId: m.agentId,
        agentName: agentNameMap[m.agentId] ?? null,
        isLead: m.agentId === team.teamLeadAgentId,
        createdAt: m.createdAt,
      })),
      profileIds: team.profileIds,
      profileConfigSelections: team.profileConfigSelections ?? [],
      createdAt: team.createdAt,
      updatedAt: team.updatedAt,
    };
  }

  @Post()
  @ApiContract({
    id: 'teams.create',
    summary: 'Create a project team and set its membership and permissions.',
    effect: 'write',
    routing: 'project',
    body: CreateTeamSchema,
  })
  async createTeam(@Body() body: unknown) {
    logger.info('POST /api/teams');
    const data = CreateTeamSchema.parse(body);
    return this.teamsService.createTeam(data);
  }

  @Put(':id')
  @ApiContract({
    id: 'teams.update',
    summary: 'Update a team, its membership, or its permissions.',
    effect: 'write',
    routing: 'project',
    body: UpdateTeamSchema,
  })
  async updateTeam(@Param('id') id: string, @Body() body: unknown) {
    logger.info({ id }, 'PUT /api/teams/:id');
    const data = UpdateTeamSchema.parse(body);
    return this.teamsService.updateTeam(id, data);
  }

  @Post(':teamId/agents')
  @ApiContract({
    id: 'teams.create-agent',
    summary: 'Create a team agent using an allowed provider config.',
    effect: 'write',
    routing: 'project',
    body: CreateTeamAgentSchema,
  })
  async createTeamAgent(@Param('teamId') teamId: string, @Body() body: unknown) {
    logger.info({ teamId }, 'POST /api/teams/:teamId/agents');
    const data = CreateTeamAgentSchema.parse(body);

    const team = await this.teamsService.getTeam(teamId);
    if (!team) {
      throw new NotFoundException('Team not found');
    }
    if (team.teamLeadAgentId === null) {
      throw new BadRequestException('Team has no lead');
    }

    return this.teamsService.createTeamAgentForRest({
      actorLeadAgentId: team.teamLeadAgentId,
      projectId: team.projectId,
      teamId,
      providerConfigId: data.providerConfigId,
      name: data.name,
      description: data.description,
    });
  }

  @Delete(':id')
  @ApiContract({
    id: 'teams.delete',
    summary: 'Disband a team.',
    effect: 'destructive',
    routing: 'project',
  })
  async deleteTeam(@Param('id') id: string): Promise<void> {
    logger.info({ id }, 'DELETE /api/teams/:id');
    await this.teamsService.disbandTeam(id);
  }

  private async resolveAgentNames(agentIds: string[]): Promise<Record<string, string>> {
    const nameMap: Record<string, string> = {};
    for (const agentId of agentIds) {
      try {
        const agent = await this.storage.getAgent(agentId);
        nameMap[agentId] = agent.name;
      } catch {
        // Agent may have been deleted; leave out of map
      }
    }
    return nameMap;
  }
}
