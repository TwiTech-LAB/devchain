import { Body, Controller, Post, UnauthorizedException } from '@nestjs/common';
import { ApiExcluded } from '../../../common/http/api-contract';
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
  @ApiExcluded({ reason: 'secret', note: 'Starting cloud QR sign-in returns a polling token.' })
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
