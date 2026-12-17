import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ApiContract, ApiExcluded } from '../../../common/http/api-contract';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { requestAbortSignal } from '../../../common/http/request-abort-signal';
import { DockerCopyBack } from './docker-copy-back';
import { DockerSyncStateRequestSchema, type DockerSyncState } from './docker-copy-back.dto';
import { DockerPlanService } from './docker-plan.service';
import {
  DockerPlanRequestSchema,
  DockerUserFixVerifySchema,
  type DockerPlan,
  type DockerPresence,
  type DockerUserFixApplyResult,
} from './docker-plan.dto';

@ApiTags('docker-plan')
@Controller('api/projects/:id/docker')
export class DockerPlanController {
  constructor(
    private readonly plans: DockerPlanService,
    private readonly copyBack: DockerCopyBack,
  ) {}

  @Get('presence')
  @ApiContract({
    id: 'projects.get-docker-presence',
    summary: 'Check whether a project has Docker work on the home instance.',
    effect: 'read',
    routing: 'home',
  })
  @ApiOperation({ summary: 'Check whether this project has Docker work on this PC' })
  @ApiResponse({ status: 200, description: 'Docker work is present, absent, or unknown' })
  presence(
    @Param('id', ParseUUIDPipe) projectId: string,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<DockerPresence> {
    return this.plans.presence(projectId, requestAbortSignal(req, reply));
  }

  @Post('plan')
  @ApiContract({
    id: 'projects.plan-docker-import',
    summary: 'Preview how to import project Docker resources to a selected VM.',
    effect: 'read',
    routing: 'home',
    body: DockerPlanRequestSchema,
  })
  @HttpCode(200)
  @ApiOperation({ summary: 'Scan home Docker and plan an import to the selected VM' })
  @ApiResponse({
    status: 200,
    description: 'Secret-free Docker availability, selections, fit and reconnect plan',
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid selection; only item IDs and modes are accepted',
  })
  @ApiResponse({ status: 422, description: 'An unsupported Docker setting prevents a safe scan' })
  plan(
    @Param('id', ParseUUIDPipe) projectId: string,
    @Body() body: unknown,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<DockerPlan> {
    // An abandoned plan (the dialog re-planned or closed) stops scanning.
    return this.plans.plan(projectId, body, requestAbortSignal(req, reply), { reuse: true });
  }

  @Post('user-fix/apply')
  @ApiExcluded({
    reason: 'human-only',
    note: 'Applies a Docker Compose edit after a person confirms the proposed change.',
  })
  @HttpCode(200)
  @ApiOperation({ summary: 'Apply a confirmed Compose user scalar proposal from the plan' })
  @ApiResponse({ status: 200, description: 'The scalar was edited; Verify returns a fresh plan' })
  @ApiResponse({
    status: 409,
    description: 'The proposal or expected scalar is stale; get a fresh plan',
  })
  @ApiResponse({ status: 422, description: 'The proposal requires a manual edit' })
  applyUserFix(
    @Param('id', ParseUUIDPipe) projectId: string,
    @Body() body: unknown,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<DockerUserFixApplyResult> {
    return this.plans.applyUserFix(projectId, body, requestAbortSignal(req, reply));
  }

  @Post('user-fix/verify')
  @ApiContract({
    id: 'projects.verify-docker-user-fix',
    summary: 'Check the resolved Compose users and refresh the Docker import plan.',
    effect: 'read',
    routing: 'home',
    body: DockerUserFixVerifySchema,
  })
  @HttpCode(200)
  @ApiOperation({
    summary: 'Freshly resolve Compose with home and VM ids and return the Docker plan',
  })
  @ApiResponse({ status: 200, description: 'Fresh plan, including the resolved VM target user' })
  verifyUserFix(
    @Param('id', ParseUUIDPipe) projectId: string,
    @Body() body: unknown,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<DockerPlan> {
    return this.plans.verifyUserFix(projectId, body, requestAbortSignal(req, reply));
  }

  @Post('sync-state')
  @ApiContract({
    id: 'projects.get-docker-sync-state',
    summary: 'Report which imported Docker data groups changed on home or the VM.',
    effect: 'read',
    routing: 'home',
    body: DockerSyncStateRequestSchema,
  })
  @HttpCode(200)
  @ApiOperation({ summary: "Check which of the project's imported Docker data changed where" })
  @ApiResponse({
    status: 200,
    description: 'Docker availability and the state of each imported data group; metadata only',
  })
  @ApiResponse({ status: 400, description: 'Invalid remote id' })
  syncState(
    @Param('id', ParseUUIDPipe) projectId: string,
    @Body() body: unknown,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<DockerSyncState> {
    return this.copyBack.syncState(projectId, body, requestAbortSignal(req, reply));
  }
}
