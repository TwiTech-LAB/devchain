import { Controller, Get, UnauthorizedException } from '@nestjs/common';
import { ApiContract } from '../../../common/http/api-contract';
import { CloudSessionManagerService } from '../services/cloud-session-manager.service';
import { callCloudUpstream } from '../services/cloud-upstream';
import { RefreshGateService } from '../services/refresh-gate.service';

@Controller('api/cloud/devices')
export class DevicesProxyController {
  constructor(
    private readonly cloudSession: CloudSessionManagerService,
    private readonly refreshGate: RefreshGateService,
  ) {}

  @Get()
  @ApiContract({
    id: 'cloud.list-devices',
    summary: 'List registered notification devices for the selected cloud account.',
    effect: 'read',
    routing: 'instance',
    secrets: { response: ['devices[].token'] },
  })
  async list() {
    const status = this.cloudSession.getStatus();
    if (!status.connected) {
      throw new UnauthorizedException('Cloud is not connected');
    }
    return callCloudUpstream(this.cloudSession, this.refreshGate, {
      service: 'notifications',
      method: 'GET',
      path: '/api/v1/devices',
    });
  }
}
