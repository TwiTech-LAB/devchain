import { Body, Controller, ForbiddenException, Post, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { ValidationError } from '../../../common/errors/error-types';
import { ApiExcluded } from '../../../common/http/api-contract';
import { localPeerRefusal } from '../../../common/http/local-peer';
import {
  E2eePairingService,
  type BeginQrPairingResult,
  type CompleteQrPairingResult,
} from '../services/e2ee-pairing.service';
import { normalizeDeviceLabel } from '../services/e2ee-device-label';

interface BeginBody {
  channelId?: string;
}

interface CompleteBody {
  channelId?: string;
  deviceEncPubKey?: string;
  deviceEncKid?: string;
  pairingMac?: string;
  label?: string;
  /** Optional stable per-install id relayed through the QR channel (M2 dedup); opaque here. */
  installId?: string;
}

/**
 * Renderer-facing endpoints for the QR key exchange. The
 * UI calls `begin` after the pairing channel is created to obtain the PC public key +
 * pairing secret to embed in the on-screen QR, then `complete` with the device key + MAC
 * it received via identity-service. Same-machine completion marks the device verified.
 */
@Controller('api/e2ee/pairing')
export class E2eePairingController {
  constructor(private readonly pairing: E2eePairingService) {}

  @Post('begin')
  @ApiExcluded({ reason: 'secret', note: 'Starting QR pairing returns the pairing secret.' })
  async begin(@Body() body: BeginBody): Promise<BeginQrPairingResult> {
    if (!body?.channelId) throw new ValidationError('channelId is required');
    return this.pairing.beginQrPairing(body.channelId);
  }

  @Post('complete')
  @ApiExcluded({
    reason: 'human-only',
    note: 'Completing QR pairing from this machine marks the device verified.',
  })
  async complete(
    @Req() request: FastifyRequest,
    @Body() body: CompleteBody,
  ): Promise<CompleteQrPairingResult> {
    const refusal = localPeerRefusal(request);
    if (refusal && refusal !== 'nonlocal') throw new ForbiddenException(refusal);
    if (!body?.channelId) throw new ValidationError('channelId is required');
    if (!body.deviceEncPubKey || !body.deviceEncKid || !body.pairingMac) {
      throw new ValidationError('deviceEncPubKey, deviceEncKid and pairingMac are required');
    }
    const label = normalizeDeviceLabel(body.label);
    return this.pairing.completeQrPairing(
      {
        channelId: body.channelId,
        deviceEncPubKey: body.deviceEncPubKey,
        deviceEncKid: body.deviceEncKid,
        pairingMac: body.pairingMac,
        ...(label ? { label } : {}),
        ...(body.installId !== undefined ? { installId: body.installId } : {}),
      },
      refusal === null,
    );
  }
}
