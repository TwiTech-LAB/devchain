import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { ApiContract } from '../../../common/http/api-contract';
import { createLogger } from '../../../common/logging/logger';
import { Skill } from '../../storage/models/domain.models';
import {
  SkillByIdParamsSchema,
  SkillBySlugParamsSchema,
  SkillBulkActionSchema,
  SkillDisableBodySchema,
  SkillDisableParamsSchema,
  SkillDisabledQuerySchema,
  SkillEnableBodySchema,
  SkillEnableParamsSchema,
  SkillResolveSlugsBodySchema,
  SkillSourceParamsSchema,
  SkillSourceProjectBodySchema,
  SkillSourcesQuerySchema,
  SkillSyncRequestSchema,
  SkillUsageLogQuerySchema,
  SkillUsageStatsQuerySchema,
  SkillsListQuerySchema,
  type ResolvedSkillSummary,
} from '../dtos/skill.dto';
import { SkillSourceLifecycleService } from '../services/skill-source-lifecycle.service';
import type { SyncResult } from '../services/skill-sync.types';
import {
  SkillSourceMetadata,
  ProjectSkill,
  SkillUsageLogListResult,
  SkillUsageStat,
  SkillsService,
} from '../services/skills.service';

const logger = createLogger('SkillsController');

// Query values arrive as text. The handlers coerce and validate pagination after dispatch.
const skillUsagePaginationWireFields = {
  limit: z.union([z.string(), SkillUsageStatsQuerySchema.shape.limit.unwrap()]).optional(),
  offset: z.union([z.string(), SkillUsageStatsQuerySchema.shape.offset.unwrap()]).optional(),
};

const SkillUsageStatsWireQuerySchema = SkillUsageStatsQuerySchema.extend(
  skillUsagePaginationWireFields,
);
const SkillUsageLogWireQuerySchema = SkillUsageLogQuerySchema.extend(
  skillUsagePaginationWireFields,
);

@Controller('api/skills')
export class SkillsController {
  constructor(
    private readonly skillsService: SkillsService,
    private readonly skillSourceLifecycle: SkillSourceLifecycleService,
  ) {}

  @Post('sync')
  @ApiContract({
    id: 'skills.sync',
    summary: 'Sync one skill source or all enabled sources on the selected instance.',
    effect: 'write',
    routing: 'instance',
    body: SkillSyncRequestSchema.nullable(),
  })
  @HttpCode(200)
  async syncSkills(@Body() body: unknown): Promise<SyncResult> {
    logger.info('POST /api/skills/sync');
    const parsed = SkillSyncRequestSchema.parse(body ?? {});
    if (parsed.sourceName) {
      return this.skillSourceLifecycle.syncSource(parsed.sourceName, { force: true });
    }
    return this.skillSourceLifecycle.syncAll({ force: true });
  }

  @Get('sources')
  @ApiContract({
    id: 'skills.list-sources',
    summary: 'List skill sources and their enablement, optionally for a project.',
    effect: 'read',
    routing: 'instance',
    query: SkillSourcesQuerySchema,
  })
  async listSources(@Query() query: unknown): Promise<SkillSourceMetadata[]> {
    logger.info('GET /api/skills/sources');
    const parsed = SkillSourcesQuerySchema.parse(query ?? {});
    return this.skillsService.listSources(parsed.projectId);
  }

  @Post('sources/:name/enable')
  @ApiContract({
    id: 'skills.enable-source',
    summary: 'Enable a skill source globally on home.',
    effect: 'write',
    routing: 'home',
  })
  @HttpCode(200)
  async enableSource(@Param() params: unknown): Promise<{ name: string; enabled: boolean }> {
    logger.info('POST /api/skills/sources/:name/enable');
    const parsed = SkillSourceParamsSchema.parse(params);
    return this.skillsService.setSourceEnabled(parsed.name, true);
  }

  @Post('sources/:name/disable')
  @ApiContract({
    id: 'skills.disable-source',
    summary: 'Disable a skill source globally on home.',
    effect: 'write',
    routing: 'home',
  })
  @HttpCode(200)
  async disableSource(@Param() params: unknown): Promise<{ name: string; enabled: boolean }> {
    logger.info('POST /api/skills/sources/:name/disable');
    const parsed = SkillSourceParamsSchema.parse(params);
    return this.skillsService.setSourceEnabled(parsed.name, false);
  }

  @Post('sources/:name/enable-project')
  @ApiContract({
    id: 'skills.enable-project-source',
    summary: 'Enable a skill source for a project.',
    effect: 'write',
    routing: 'project',
    body: SkillSourceProjectBodySchema,
  })
  @HttpCode(200)
  async enableSourceForProject(
    @Param() params: unknown,
    @Body() body: unknown,
  ): Promise<{ name: string; projectId: string; projectEnabled: boolean }> {
    logger.info('POST /api/skills/sources/:name/enable-project');
    const parsedParams = SkillSourceParamsSchema.parse(params);
    const parsedBody = SkillSourceProjectBodySchema.parse(body);
    return this.skillsService.setSourceProjectEnabled(
      parsedParams.name,
      parsedBody.projectId,
      true,
    );
  }

  @Post('sources/:name/disable-project')
  @ApiContract({
    id: 'skills.disable-project-source',
    summary: 'Disable a skill source for a project.',
    effect: 'write',
    routing: 'project',
    body: SkillSourceProjectBodySchema,
  })
  @HttpCode(200)
  async disableSourceForProject(
    @Param() params: unknown,
    @Body() body: unknown,
  ): Promise<{ name: string; projectId: string; projectEnabled: boolean }> {
    logger.info('POST /api/skills/sources/:name/disable-project');
    const parsedParams = SkillSourceParamsSchema.parse(params);
    const parsedBody = SkillSourceProjectBodySchema.parse(body);
    return this.skillsService.setSourceProjectEnabled(
      parsedParams.name,
      parsedBody.projectId,
      false,
    );
  }

  @Get('disabled')
  @ApiContract({
    id: 'skills.list-disabled',
    summary: 'List skill IDs individually disabled for a project.',
    effect: 'read',
    routing: 'project',
    query: SkillDisabledQuerySchema,
  })
  async listDisabled(@Query() query: unknown): Promise<string[]> {
    logger.info('GET /api/skills/disabled');
    const parsed = SkillDisabledQuerySchema.parse(query);
    return this.skillsService.listDisabled(parsed.projectId);
  }

  @Post('disable-all')
  @ApiContract({
    id: 'skills.disable-all',
    summary: 'Disable all eligible skills for a project.',
    effect: 'write',
    routing: 'project',
    body: SkillBulkActionSchema,
  })
  @HttpCode(200)
  async disableAll(@Body() body: unknown): Promise<{ projectId: string; disabledCount: number }> {
    logger.info('POST /api/skills/disable-all');
    const parsed = SkillBulkActionSchema.parse(body);
    const disabledCount = await this.skillsService.disableAll(parsed.projectId);
    return { projectId: parsed.projectId, disabledCount };
  }

  @Post('enable-all')
  @ApiContract({
    id: 'skills.enable-all',
    summary: 'Enable all eligible skills for a project.',
    effect: 'write',
    routing: 'project',
    body: SkillBulkActionSchema,
  })
  @HttpCode(200)
  async enableAll(@Body() body: unknown): Promise<{ projectId: string; enabledCount: number }> {
    logger.info('POST /api/skills/enable-all');
    const parsed = SkillBulkActionSchema.parse(body);
    const enabledCount = await this.skillsService.enableAll(parsed.projectId);
    return { projectId: parsed.projectId, enabledCount };
  }

  @Get('usage/stats')
  @ApiContract({
    id: 'skills.get-usage-stats',
    summary: 'Get skill usage counts with optional project, date, and pagination filters.',
    effect: 'read',
    routing: 'instance',
    query: SkillUsageStatsWireQuerySchema,
  })
  async getUsageStats(@Query() query: unknown): Promise<SkillUsageStat[]> {
    logger.info('GET /api/skills/usage/stats');
    const parsed = SkillUsageStatsQuerySchema.parse(query);
    return this.skillsService.getUsageStats({
      projectId: parsed.projectId,
      from: parsed.from,
      to: parsed.to,
      limit: parsed.limit,
      offset: parsed.offset,
    });
  }

  @Get('usage/log')
  @ApiContract({
    id: 'skills.list-usage-events',
    summary:
      'List skill usage events with optional project, skill, agent, date, and pagination filters.',
    effect: 'read',
    routing: 'instance',
    query: SkillUsageLogWireQuerySchema,
  })
  async getUsageLog(@Query() query: unknown): Promise<SkillUsageLogListResult> {
    logger.info('GET /api/skills/usage/log');
    const parsed = SkillUsageLogQuerySchema.parse(query);
    return this.skillsService.listUsageLog({
      projectId: parsed.projectId,
      skillId: parsed.skillId,
      agentId: parsed.agentId,
      from: parsed.from,
      to: parsed.to,
      limit: parsed.limit,
      offset: parsed.offset,
    });
  }

  @Get('by-slug/:source/:name')
  @ApiContract({
    id: 'skills.get-by-slug',
    summary: 'Get a skill by the source and name that make up its slug.',
    effect: 'read',
    routing: 'instance',
  })
  async getBySlug(@Param() params: unknown): Promise<Skill> {
    logger.info('GET /api/skills/by-slug/:source/:name');
    const parsed = SkillBySlugParamsSchema.parse(params);
    const slug = `${parsed.source.trim().toLowerCase()}/${parsed.name.trim().toLowerCase()}`;
    return this.skillsService.getSkillBySlug(slug);
  }

  @Get()
  @ApiContract({
    id: 'skills.list',
    summary: 'List skills on the selected instance, with enablement when a project is specified.',
    effect: 'read',
    routing: 'instance',
    query: SkillsListQuerySchema,
  })
  async listSkills(@Query() query: unknown): Promise<Array<Skill | ProjectSkill>> {
    logger.info('GET /api/skills');
    const parsed = SkillsListQuerySchema.parse(query);

    if (parsed.projectId) {
      return this.skillsService.listAllForProject(parsed.projectId, {
        q: parsed.q,
        source: parsed.source,
        category: parsed.category,
      });
    }

    return this.skillsService.listSkills({
      q: parsed.q,
      source: parsed.source,
      category: parsed.category,
    });
  }

  @Post('resolve')
  @ApiContract({
    id: 'skills.resolve',
    summary: 'Resolve skill summaries for up to 50 source/name slugs.',
    effect: 'read',
    routing: 'instance',
    body: SkillResolveSlugsBodySchema,
  })
  @HttpCode(200)
  async resolveSkills(@Body() body: unknown): Promise<Record<string, ResolvedSkillSummary>> {
    logger.info('POST /api/skills/resolve');
    const parsed = SkillResolveSlugsBodySchema.parse(body);
    return this.skillsService.resolveSkillSummariesBySlugs(parsed.slugs);
  }

  @Post(':id/disable')
  @ApiContract({
    id: 'skills.disable',
    summary: 'Disable a skill for a project.',
    effect: 'write',
    routing: 'project',
    body: SkillDisableBodySchema,
  })
  @HttpCode(200)
  async disableSkill(
    @Param() params: unknown,
    @Body() body: unknown,
  ): Promise<{ projectId: string; skillId: string }> {
    logger.info('POST /api/skills/:id/disable');
    const parsedParams = SkillDisableParamsSchema.parse(params);
    const parsedBody = SkillDisableBodySchema.parse(body);
    await this.skillsService.disableSkill(parsedBody.projectId, parsedParams.id);
    return { projectId: parsedBody.projectId, skillId: parsedParams.id };
  }

  @Post(':id/enable')
  @ApiContract({
    id: 'skills.enable',
    summary: 'Enable a skill for a project.',
    effect: 'write',
    routing: 'project',
    body: SkillEnableBodySchema,
  })
  @HttpCode(200)
  async enableSkill(
    @Param() params: unknown,
    @Body() body: unknown,
  ): Promise<{ projectId: string; skillId: string }> {
    logger.info('POST /api/skills/:id/enable');
    const parsedParams = SkillEnableParamsSchema.parse(params);
    const parsedBody = SkillEnableBodySchema.parse(body);
    await this.skillsService.enableSkill(parsedBody.projectId, parsedParams.id);
    return { projectId: parsedBody.projectId, skillId: parsedParams.id };
  }

  @Get(':id')
  @ApiContract({
    id: 'skills.get',
    summary: 'Get a skill by ID on the selected instance.',
    effect: 'read',
    routing: 'instance',
  })
  async getSkillById(@Param() params: unknown): Promise<Skill> {
    logger.info('GET /api/skills/:id');
    const parsed = SkillByIdParamsSchema.parse(params);
    return this.skillsService.getSkill(parsed.id);
  }
}
