import { OPERATOR_TOKEN_REFUSAL } from '@devchain/shared';
import {
  All,
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { toNodeHandler } from '@modelcontextprotocol/node';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ApiExcluded } from '../../common/http/api-contract';
import { assertLocalPeer, browserRefusal, isLocalPeer } from '../../common/http/local-peer';
import { RoutineAnswersChangeSchema } from '../settings/local/delegates/operator-routine-answers.delegate';
import { OperatorHelperApprovalSchema } from '../settings/operator-helper-settings';
import { OperatorHelperService } from './operator-helper.service';
import {
  OperatorEnablePublicSchema,
  OperatorPermissionsRequestSchema,
  OperatorMcpAccessService,
  OperatorMcpConfigPatchSchema,
  OperatorTokenRequestSchema,
} from './operator-mcp-access.service';
import { OperatorMcpRequestHandler } from './operator-mcp-request-handler';
import type { OperatorCaller } from './operator-mcp.service';

const LOCAL_SETTINGS_MESSAGE = 'Operator MCP settings require a caller on this machine.';

@ApiExcluded({ reason: 'machine', note: 'Serves the operator MCP protocol.' })
@Controller()
export class OperatorMcpController {
  private readonly nodeHandlers = {
    local: this.createNodeHandler({ kind: 'local' }),
    token: this.createNodeHandler({ kind: 'token' }),
  };

  constructor(
    private readonly requestHandler: OperatorMcpRequestHandler,
    private readonly access: OperatorMcpAccessService,
  ) {}

  private createNodeHandler(caller: OperatorCaller) {
    // The SDK adapts through toWebRequest and propagates reply disconnects to its signal.
    return toNodeHandler({
      fetch: (request, options) => this.requestHandler.handle(request, options?.parsedBody, caller),
    });
  }

  @All('operator/mcp')
  async local(@Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    if (!this.access.isLocalEnabled()) {
      reply.code(404).send();
      return;
    }
    if (!isLocalPeer(request.raw.socket)) {
      reply.code(403).send({
        statusCode: 403,
        code: 'OPERATOR_LOCAL_ONLY',
        message: 'Operator MCP requires a caller on this machine.',
      });
      return;
    }
    await this.handleRequest(request, reply, 'local');
  }

  @All('operator-remote/mcp')
  async remote(@Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const admission = this.access.checkRemote(request.headers.authorization);
    if (admission === 'disabled') {
      reply.code(404).send();
      return;
    }
    if (admission === 'unauthorized') {
      reply
        .headers(OPERATOR_TOKEN_REFUSAL.headers)
        .code(OPERATOR_TOKEN_REFUSAL.status)
        .send(OPERATOR_TOKEN_REFUSAL.body);
      return;
    }
    await this.handleRequest(request, reply, 'token');
  }

  private async handleRequest(
    request: FastifyRequest,
    reply: FastifyReply,
    kind: 'local' | 'token',
  ): Promise<void> {
    if (request.method !== 'POST') {
      reply.header('allow', 'POST').code(405).send({
        statusCode: 405,
        message: 'Use POST for operator MCP requests.',
      });
      return;
    }
    const refusal = browserRefusal(request);
    if (refusal) {
      reply.code(refusal.statusCode).send(refusal);
      return;
    }

    reply.hijack();
    await this.nodeHandlers[kind](request.raw, reply.raw, request.body);
  }
}

@ApiExcluded({
  reason: 'human-only',
  note: 'Manages access credentials and switches for Operator MCP.',
})
@Controller('api/operator-mcp')
export class OperatorMcpConfigController {
  constructor(
    private readonly access: OperatorMcpAccessService,
    private readonly helpers: OperatorHelperService,
  ) {}

  @Get('config')
  config(@Req() request: FastifyRequest) {
    assertLocalPeer(request, LOCAL_SETTINGS_MESSAGE);
    return this.access.getConfig();
  }

  @Put('config')
  update(@Req() request: FastifyRequest, @Body() body: unknown) {
    assertLocalPeer(request, LOCAL_SETTINGS_MESSAGE);
    const parsed = OperatorMcpConfigPatchSchema.safeParse(body);
    if (!parsed.success)
      throw new BadRequestException(
        'Use booleans for access and confirmation switches and an array of strings for publicAllowlist.',
      );
    return this.access.updateConfig(parsed.data);
  }

  @Get('routine-answers')
  @Header('Cache-Control', 'no-store')
  routineAnswers(@Req() request: FastifyRequest) {
    assertLocalPeer(request, LOCAL_SETTINGS_MESSAGE);
    return this.access.getRoutineAnswers();
  }

  @Put('routine-answers')
  @Header('Cache-Control', 'no-store')
  updateRoutineAnswers(@Req() request: FastifyRequest, @Body() body: unknown) {
    assertLocalPeer(request, LOCAL_SETTINGS_MESSAGE);
    const parsed = RoutineAnswersChangeSchema.safeParse(body);
    if (!parsed.success)
      throw new BadRequestException('Provide a project switch or confirm repair.');
    return this.access.updateRoutineAnswers(parsed.data);
  }

  @Put('permissions')
  @Header('Cache-Control', 'no-store')
  permissions(@Req() request: FastifyRequest, @Body() body: unknown) {
    assertLocalPeer(request, LOCAL_SETTINGS_MESSAGE);
    const parsed = OperatorPermissionsRequestSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Provide the current app access settings.');
    return this.access.updatePermissions(parsed.data);
  }

  @Post('enable-public')
  @Header('Cache-Control', 'no-store')
  enablePublic(@Req() request: FastifyRequest, @Body() body: unknown) {
    assertLocalPeer(request, LOCAL_SETTINGS_MESSAGE);
    const parsed = OperatorEnablePublicSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(
        'Provide a valid method, expectedStoppedAt and expectedPublicVersion.',
      );
    }
    return this.access.enablePublic(parsed.data);
  }

  @Post('token')
  @Header('Cache-Control', 'no-store')
  replaceToken(@Req() request: FastifyRequest, @Body() body: unknown) {
    assertLocalPeer(request, LOCAL_SETTINGS_MESSAGE);
    const parsed = OperatorTokenRequestSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Use an optional boolean createOnly field.');
    return this.access.replaceToken(parsed.data);
  }

  @Delete('token')
  removeToken(@Req() request: FastifyRequest) {
    assertLocalPeer(request, LOCAL_SETTINGS_MESSAGE);
    return this.access.removeToken();
  }

  @Get('public-link')
  @Header('Cache-Control', 'no-store')
  publicLink(@Req() request: FastifyRequest) {
    assertLocalPeer(request, LOCAL_SETTINGS_MESSAGE);
    return this.access.getPublicLink();
  }

  @Post('public-link')
  @Header('Cache-Control', 'no-store')
  replacePublicLink(@Req() request: FastifyRequest) {
    assertLocalPeer(request, LOCAL_SETTINGS_MESSAGE);
    return this.access.replacePublicLink();
  }

  @Delete('public-link')
  @Header('Cache-Control', 'no-store')
  removePublicLink(@Req() request: FastifyRequest) {
    assertLocalPeer(request, LOCAL_SETTINGS_MESSAGE);
    return this.access.removePublicLink();
  }

  @Post('helpers/offer')
  @Header('Cache-Control', 'no-store')
  async createHelperOffer(@Req() request: FastifyRequest) {
    this.assertLocalHome(request);
    return this.helpers.createSetup();
  }

  @Get('helpers')
  listHelpers(@Req() request: FastifyRequest) {
    this.assertLocalHome(request);
    return this.helpers.listApproved();
  }

  @Get('helpers/pending')
  listPendingHelpers(@Req() request: FastifyRequest) {
    this.assertLocalHome(request);
    return this.helpers.listPending();
  }

  @Post('helpers/pending/:pendingId/approve')
  @HttpCode(204)
  approveHelper(
    @Req() request: FastifyRequest,
    @Param('pendingId', ParseUUIDPipe) pendingId: string,
  ) {
    this.assertLocalHome(request);
    return this.helpers.decide(pendingId, 'approved');
  }

  @Post('helpers/pending/:pendingId/deny')
  @HttpCode(204)
  denyHelper(@Req() request: FastifyRequest, @Param('pendingId', ParseUUIDPipe) pendingId: string) {
    this.assertLocalHome(request);
    return this.helpers.decide(pendingId, 'denied');
  }

  @Delete('helpers/:kid')
  @HttpCode(204)
  revokeHelper(
    @Req() request: FastifyRequest,
    @Param('kid') kid: string,
    @Query('approvedAt') approvedAt: unknown,
  ) {
    this.assertLocalHome(request);
    const approval = OperatorHelperApprovalSchema.safeParse({ kid, approvedAt });
    if (!approval.success)
      throw new BadRequestException('Use a valid helper key ID and approval timestamp.');
    return this.helpers.revoke(approval.data);
  }

  private assertLocalHome(request: FastifyRequest): void {
    assertLocalPeer(request, LOCAL_SETTINGS_MESSAGE);
    if (this.access.isClaimed()) throw new ForbiddenException('Manage operator helpers on home.');
  }
}
