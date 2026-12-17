import { Controller, Post, Param, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiContract } from '../../../common/http/api-contract';
import { ProjectActivityReporterService } from '../services/project-activity-reporter.service';

@Controller('api/cloud/activity')
export class ActivityProxyController {
  constructor(private readonly activityReporter: ProjectActivityReporterService) {}

  @Post('projects/:projectId/touch')
  @ApiContract({
    id: 'cloud.record-project-activity',
    summary: 'Report recent project activity to cloud notification suppression.',
    effect: 'write',
    routing: 'home',
  })
  @HttpCode(HttpStatus.NO_CONTENT)
  async touchProject(@Param('projectId') projectId: string) {
    return this.activityReporter.touchProject(projectId);
  }
}
