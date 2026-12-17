import { Body, Controller, Delete, Get, Param, Post } from '@nestjs/common';
import { ApiContract } from '../../../common/http/api-contract';
import { createLogger } from '../../../common/logging/logger';
import type { CommunitySkillSource } from '../../storage/models/domain.models';
import {
  CommunitySourceDeleteParamsSchema,
  CommunitySourceResponseSchema,
  CreateCommunitySourceSchema,
  type CommunitySourceResponseDto,
} from '../dtos/community-sources.dto';
import { SkillSourceLifecycleService } from '../services/skill-source-lifecycle.service';

const logger = createLogger('CommunitySourcesController');

@Controller('api/skills/community-sources')
export class CommunitySourcesController {
  constructor(private readonly skillSourceLifecycle: SkillSourceLifecycleService) {}

  @Get()
  @ApiContract({
    id: 'skills.list-community-sources',
    summary: 'List GitHub repositories registered as skill sources on home.',
    effect: 'read',
    routing: 'home',
  })
  async listCommunitySources(): Promise<CommunitySourceResponseDto[]> {
    logger.info('GET /api/skills/community-sources');
    const sources = await this.skillSourceLifecycle.listCommunitySources();
    return sources.map((source) => this.toResponse(source));
  }

  @Post()
  @ApiContract({
    id: 'skills.create-community-source',
    summary:
      'Register a GitHub repository as a skill source and choose which existing projects can use it.',
    effect: 'write',
    routing: 'home',
    body: CreateCommunitySourceSchema,
  })
  async createCommunitySource(@Body() body: unknown): Promise<CommunitySourceResponseDto> {
    logger.info('POST /api/skills/community-sources');
    const parsed = CreateCommunitySourceSchema.parse(body);
    const created = await this.skillSourceLifecycle.createCommunitySource(parsed);
    return this.toResponse(created);
  }

  @Delete(':id')
  @ApiContract({
    id: 'skills.delete-community-source',
    summary: 'Delete a community skill source registration and its materialized skills.',
    effect: 'destructive',
    routing: 'home',
  })
  async deleteCommunitySource(@Param() params: unknown): Promise<{ success: true }> {
    logger.info('DELETE /api/skills/community-sources/:id');
    const parsed = CommunitySourceDeleteParamsSchema.parse(params);
    await this.skillSourceLifecycle.deleteCommunitySource(parsed.id);
    return { success: true };
  }

  private toResponse(source: CommunitySkillSource): CommunitySourceResponseDto {
    return CommunitySourceResponseSchema.parse(source);
  }
}
