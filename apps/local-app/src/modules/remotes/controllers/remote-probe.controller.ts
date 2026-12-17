import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiContract } from '../../../common/http/api-contract';
import { createLogger } from '../../../common/logging/logger';
import {
  ProbeAddressSchema,
  type ProbeResultDto,
  type RemoteReadinessDto,
} from '../dtos/remote-probe.dto';
import { RemoteProbeService } from '../services/remote-probe.service';

const logger = createLogger('RemoteProbeController');

/** Checks the Remote VMs page runs before it starts anything; neither route writes. */
@Controller('api/remotes')
export class RemoteProbeController {
  constructor(private readonly probeService: RemoteProbeService) {}

  /** What answers at an address: DevChain, the installer, or nothing. */
  @Post('probe')
  @ApiContract({
    id: 'remotes.probe',
    summary:
      'Check whether DevChain or the installer answers at a VM address, with an optional SSH reachability check.',
    effect: 'read',
    routing: 'home',
    body: ProbeAddressSchema,
  })
  @HttpCode(200)
  probe(@Body() body: unknown): Promise<ProbeResultDto> {
    const input = ProbeAddressSchema.parse(body);
    logger.info({ address: input.address, checkSsh: input.checkSsh }, 'POST /api/remotes/probe');
    return this.probeService.probe(input);
  }

  /** Whether this PC can set up a VM: Syncthing, identity and Docker. */
  @Get('readiness')
  @ApiContract({
    id: 'remotes.check-readiness',
    summary:
      'Check whether home has the identity, Syncthing, and Docker setup needed for VM operations.',
    description:
      'This check starts Syncthing when it is installed and not running, and saves its settings.',
    effect: 'write',
    routing: 'home',
  })
  readiness(): Promise<RemoteReadinessDto> {
    logger.info('GET /api/remotes/readiness');
    return this.probeService.readiness();
  }
}
