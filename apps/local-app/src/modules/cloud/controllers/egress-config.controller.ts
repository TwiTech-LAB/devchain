import { operatorProjectFilter } from '../../../common/http/operator-request';
import {
  Controller,
  Get,
  Put,
  Param,
  Body,
  HttpCode,
  HttpStatus,
  BadRequestException,
} from '@nestjs/common';
import { z } from 'zod';
import { ApiContract } from '../../../common/http/api-contract';
import { ProjectEgressConfigService } from '../services/project-egress-config.service';

@Controller('api/cloud/egress')
export class EgressConfigController {
  constructor(private readonly configService: ProjectEgressConfigService) {}

  @Get('projects')
  @ApiContract({
    id: 'cloud.list-egress-overrides',
    summary: 'List explicit cloud event forwarding settings by project ID.',
    effect: 'read',
    routing: 'home',
  })
  getAll(): Record<string, boolean> {
    const projects = operatorProjectFilter('cloud.list-egress-overrides');
    const all = this.configService.getAll();
    return projects
      ? Object.fromEntries(Object.entries(all).filter(([id]) => projects.has(id)))
      : all;
  }

  @Get('projects/:projectId')
  @ApiContract({
    id: 'cloud.get-project-egress',
    summary: 'Read whether cloud event forwarding is enabled for a project.',
    effect: 'read',
    routing: 'home',
  })
  getProject(@Param('projectId') projectId: string): { enabled: boolean } {
    return { enabled: this.configService.isEnabled(projectId) };
  }

  @Put('projects/:projectId')
  @ApiContract({
    id: 'cloud.set-project-egress',
    summary: 'Enable or disable cloud event forwarding for a project.',
    effect: 'write',
    routing: 'home',
    body: z.object({ enabled: z.boolean() }),
  })
  @HttpCode(HttpStatus.OK)
  setProject(@Param('projectId') projectId: string, @Body() body: unknown): { enabled: boolean } {
    if (
      !body ||
      typeof body !== 'object' ||
      typeof (body as Record<string, unknown>).enabled !== 'boolean'
    ) {
      throw new BadRequestException('Body must contain { enabled: boolean }');
    }

    const enabled = (body as { enabled: boolean }).enabled;
    this.configService.setEnabled(projectId, enabled);
    return { enabled };
  }
}
