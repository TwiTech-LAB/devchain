import { Controller, Get, UnauthorizedException } from '@nestjs/common';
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
