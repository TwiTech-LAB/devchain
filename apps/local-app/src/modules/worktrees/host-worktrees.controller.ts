import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiNoContentResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiContract, ApiExcluded } from '../../common/http/api-contract';
import { hostRoutes, type HostHandlerResponse } from '../remotes/contract/host-routes';
import { HostProjectIdSchema } from '../remotes/host/host.dto';
import { WorktreeAdmissionService } from './worktree-admission.service';
import { WorktreesService } from './worktrees.service';

@ApiTags('Host worktrees')
@ApiExcluded({
  reason: 'machine',
  note: 'Worktree admission coordinates project handoff between DevChain instances.',
})
@Controller('api/host/projects/:id/worktrees')
export class HostWorktreesController {
  constructor(
    private readonly worktrees: WorktreesService,
    private readonly admission: WorktreeAdmissionService,
  ) {}

  @Get()
  @ApiContract({
    id: 'worktrees.list-on-instance',
    summary: 'List the project worktrees and whether each has local changes on the selected VM.',
    effect: 'read',
    routing: 'instance',
    description: 'Set target.remoteId to the VM and pass the project ID as params.id.',
  })
  async list(
    @Param('id') id: string,
  ): Promise<HostHandlerResponse<typeof hostRoutes.worktrees, 200>> {
    return this.worktrees.listOnHost(HostProjectIdSchema.parse(id));
  }

  @Post('release-tracks')
  @HttpCode(204)
  @ApiOperation({ summary: 'Release clean track checkouts before project handoff' })
  @ApiNoContentResponse({ description: 'Track branches and records retained' })
  async releaseTracks(
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<HostHandlerResponse<typeof hostRoutes.releaseTrackCheckouts, 204>> {
    return this.worktrees.releaseTrackCheckouts(
      HostProjectIdSchema.parse(id),
      hostRoutes.releaseTrackCheckouts.body.parse(body),
    );
  }

  @Post('materialize-tracks')
  @HttpCode(200)
  @ApiOperation({ summary: 'Build active track checkouts from local branches' })
  @ApiOkResponse({ description: 'Built checkouts and recovery warnings' })
  async materializeTracks(
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<HostHandlerResponse<typeof hostRoutes.materializeTrackCheckouts, 200>> {
    const { recover, ...fence } = hostRoutes.materializeTrackCheckouts.body.parse(body);
    return this.worktrees.materializeTrackCheckouts(HostProjectIdSchema.parse(id), fence, recover);
  }

  @Post('admission')
  @HttpCode(200)
  async setAdmission(
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<HostHandlerResponse<typeof hostRoutes.laneAdmission, 200>> {
    const request = hostRoutes.laneAdmission.body.parse(body);
    await this.admission.setFrozen(HostProjectIdSchema.parse(id), request.frozen);
    return request;
  }
}
