import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../../common/errors/error-types';
import { ApiExcluded } from '../../../common/http/api-contract';
import { createLogger } from '../../../common/logging/logger';
import { TunnelKeypairService } from '../../cloud-tunnel/services/tunnel-keypair.service';
import { CloudSessionManagerService } from '../../cloud/services/cloud-session-manager.service';
import { E2eeDeviceStoreService } from '../../e2ee/services/e2ee-device-store.service';
import { E2eeKeypairService } from '../../e2ee/services/e2ee-keypair.service';
import { E2eePairingService } from '../../e2ee/services/e2ee-pairing.service';
import type { VmPublicKey } from '../../e2ee/services/home-phone-list';
import { hostRoutes, type HostHandlerResponse } from '../contract/host-routes';
import { HostApiKeyService } from './host-api-key.service';
import { HostHelperService } from './host-helper.service';

const logger = createLogger('HostPhonesController');

/** Only home may read or send the lists, so loopback callers need the host API key too. */
@ApiTags('host')
@ApiExcluded({
  reason: 'machine',
  note: 'Home and a VM exchange which phones the user un-paired, and the key of the VM.',
})
@Controller('api/host/phones')
export class HostPhonesController {
  constructor(
    private readonly helper: HostHelperService,
    private readonly keys: HostApiKeyService,
    private readonly deviceStore: E2eeDeviceStoreService,
    private readonly pairing: E2eePairingService,
    private readonly keypair: E2eeKeypairService,
    private readonly tunnelKeypair: TunnelKeypairService,
    private readonly cloudSession: CloudSessionManagerService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List the phones of a claimed VM and the list of home that it holds' })
  @ApiResponse({ status: 200 })
  async read(
    @Req() request: FastifyRequest,
    @Query('homeId') homeId: unknown,
  ): Promise<HostHandlerResponse<typeof hostRoutes.getPhones, 200>> {
    this.assertHome(request);
    const parsed = z.string().uuid().safeParse(homeId);
    if (!parsed.success) throw new BadRequestException('Invalid homeId');
    const key = await this.readKey();
    return {
      v: 1,
      ...this.deviceStore.phonesForHome(parsed.data),
      instanceId: this.cloudSession.getStatus().connected
        ? this.tunnelKeypair.getInstanceId()
        : null,
      ...(key && { key }),
    };
  }

  @Put()
  @HttpCode(200)
  @ApiOperation({ summary: 'Take the list of phones of home on a claimed VM' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 409, description: 'The VM already holds this or a later revision' })
  accept(
    @Req() request: FastifyRequest,
    @Body() body: unknown,
  ): HostHandlerResponse<typeof hostRoutes.putPhones, 200> {
    this.assertHome(request);
    const parsed = hostRoutes.putPhones.body.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid list of phones');
    this.pairing.applyHomeList(parsed.data);
    return { revision: parsed.data.revision };
  }

  private assertHome(request: FastifyRequest): void {
    const refusal = this.keys.allows(request.raw, 'http', true);
    if (refusal) throw new AppError(refusal.message, refusal.code, refusal.statusCode);
    this.helper.assertClaimedHost();
  }

  private async readKey(): Promise<VmPublicKey | undefined> {
    try {
      const { kid, publicKeyB64 } = await this.keypair.exportPublic();
      return { kid, publicKeyB64 };
    } catch {
      logger.warn('Failed to read the encryption key of this VM');
      return undefined;
    }
  }
}
