import { Body, Controller, Post, UnauthorizedException } from '@nestjs/common';
import { CloudSessionManagerService } from '../services/cloud-session-manager.service';
import { callCloudUpstream } from '../services/cloud-upstream';
import { RefreshGateService } from '../services/refresh-gate.service';

@Controller('api/cloud/qr')
export class QrInitiateProxyController {
  constructor(
    private readonly cloudSession: CloudSessionManagerService,
    private readonly refreshGate: RefreshGateService,
  ) {}

  @Post('initiate')
  async initiate(@Body() body: { machineLabel?: string }) {
    const status = this.cloudSession.getStatus();
    if (!status.connected) {
      throw new UnauthorizedException('Cloud is not connected');
    }
    return callCloudUpstream(this.cloudSession, this.refreshGate, {
      service: 'identity',
      method: 'POST',
      path: '/auth/qr/initiate',
      body: body ?? {},
    });
  }
}
