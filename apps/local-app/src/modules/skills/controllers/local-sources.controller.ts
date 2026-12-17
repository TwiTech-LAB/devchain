import { Body, Controller, Delete, Get, Param, Post } from '@nestjs/common';
import { ApiContract } from '../../../common/http/api-contract';
import { createLogger } from '../../../common/logging/logger';
import type { LocalSkillSource } from '../../storage/models/domain.models';
import {
  CreateLocalSourceSchema,
  LocalSourceDeleteParamsSchema,
  LocalSourceResponseSchema,
  type LocalSourceResponseDto,
} from '../dtos/local-sources.dto';
import { SkillSourceLifecycleService } from '../services/skill-source-lifecycle.service';

const logger = createLogger('LocalSourcesController');

@Controller('api/skills/local-sources')
export class LocalSourcesController {
  constructor(private readonly skillSourceLifecycle: SkillSourceLifecycleService) {}

  @Get()
  @ApiContract({
    id: 'skills.list-local-sources',
    summary: 'List the local folders registered as skill sources on home.',
    effect: 'read',
    routing: 'home',
  })
  async listLocalSources(): Promise<LocalSourceResponseDto[]> {
    logger.info('GET /api/skills/local-sources');
    const sources = await this.skillSourceLifecycle.listLocalSources();
    return sources.map((source) => this.toResponse(source));
  }

  @Post()
  @ApiContract({
    id: 'skills.create-local-source',
    summary:
      'Register a local folder as a skill source and choose which existing projects can use it.',
    effect: 'write',
    routing: 'home',
    body: CreateLocalSourceSchema,
  })
  async createLocalSource(@Body() body: unknown): Promise<LocalSourceResponseDto> {
    logger.info('POST /api/skills/local-sources');
    const parsed = CreateLocalSourceSchema.parse(body);
    const created = await this.skillSourceLifecycle.createLocalSource(parsed);
    return this.toResponse(created);
  }

  @Delete(':id')
  @ApiContract({
    id: 'skills.delete-local-source',
    summary: 'Delete a local skill source registration and its materialized skills.',
    effect: 'destructive',
    routing: 'home',
  })
  async deleteLocalSource(@Param() params: unknown): Promise<{ success: true }> {
    logger.info('DELETE /api/skills/local-sources/:id');
    const parsed = LocalSourceDeleteParamsSchema.parse(params);
    await this.skillSourceLifecycle.deleteLocalSource(parsed.id);
    return { success: true };
  }

  private toResponse(source: LocalSkillSource): LocalSourceResponseDto {
    return LocalSourceResponseSchema.parse(source);
  }
}
