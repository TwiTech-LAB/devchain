import {
  BadGatewayException,
  Body,
  Controller,
  HttpCode,
  Post,
  Req,
  ForbiddenException,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { ApiExcluded } from '../../common/http/api-contract';
import { HostApiKeyService } from '../remotes/host/host-api-key.service';
import {
  SCOPED_OPERATOR_HEADER,
  SCOPED_OPERATOR_PATH,
} from '../remotes/services/operator-proxy-context';
import { OperationCatalog } from './operation-catalog';
import { OperatorMcpService } from './operator-mcp.service';
import type { OperatorProjectAccess } from './operator-scoped-caller';
import { scopedProxyRequest } from './operator-scoped-proxy';

@Controller(SCOPED_OPERATOR_PATH)
@ApiExcluded({
  reason: 'machine',
  note: 'Authenticated Home dispatch to the VM that owns the requested operation.',
})
export class OperatorScopedProxyController {
  constructor(
    private readonly keys: HostApiKeyService,
    private readonly catalog: OperationCatalog,
    private readonly service: OperatorMcpService,
  ) {}

  @Post()
  @HttpCode(200)
  async execute(@Req() request: FastifyRequest, @Body() body: unknown) {
    if (this.keys.allows(request.raw, 'http', true)) throw new ForbiddenException();
    const parsed = scopedProxyRequest.safeParse(body);
    if (!parsed.success || request.headers[SCOPED_OPERATOR_HEADER] !== parsed.data.owner.peerId)
      throw new ForbiddenException();
    const { context, owner, id, args, tool, method, path, waitPermit } = parsed.data;
    const operation = this.catalog.get(args.operation);
    if (
      !operation ||
      operation.method !== method ||
      operation.path !== path ||
      operation.routing === 'home'
    )
      throw new ForbiddenException();
    const authority = { context, owner, viaHome: true as const };
    let uncertain = false;
    let projectAccess: OperatorProjectAccess | undefined;
    const result = await this.service.callTool(tool, args, {
      kind: 'oauth',
      authority,
      waitPermit,
      currentAuthority: () => (this.keys.allows(request.raw, 'http', true) ? null : authority),
      reportUnknownOutcome: () => {
        uncertain = true;
      },
      reportAccess: (access) => {
        projectAccess = access;
      },
    });
    if (uncertain) throw new BadGatewayException('Operator write outcome unknown');
    if (result.isError || !projectAccess) throw new ForbiddenException();
    return { v: 1, id, result, projectAccess };
  }
}
