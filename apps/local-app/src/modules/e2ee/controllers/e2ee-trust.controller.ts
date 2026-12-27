import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getEnvConfig } from '../../../common/config/env.config';
import { ApiContract, ApiExcluded } from '../../../common/http/api-contract';
import { assertLocalPeer } from '../../../common/http/local-peer';
import { isClaimedHost } from '../../remotes/host-api-key';
import {
  E2eeTrustService,
  type DeviceSafetyNumberResult,
  type DeviceTrustResult,
  type PairedDeviceSummary,
} from '../services/e2ee-trust.service';
import {
  PairedDeviceWorkspaceAccessService,
  type PairedDeviceWorkspaceAccess,
} from '../services/paired-device-workspace-access.service';
import { E2eePairingService } from '../services/e2ee-pairing.service';
import type { UnpairedDeviceSummary } from '../services/e2ee-device-store.service';

const WorkspaceAccessBodySchema = z
  .object({
    workspaceIds: z
      .array(z.string().uuid())
      .min(1)
      .refine((ids) => new Set(ids).size === ids.length, 'workspaceIds must be unique'),
  })
  .strict();

const LocalAliasBodySchema = z
  .object({
    localAlias: z
      .union([z.string().trim().max(120), z.null()])
      .transform((value) => (value === '' ? null : value)),
  })
  .strict();

/** `remoteIds`: the VMs of this Home that must un-pair the phone too. */
const UnpairBodySchema = z.object({ remoteIds: z.array(z.string().uuid()).optional() }).strict();

const HelperApprovalBodySchema = z.object({ canApproveHelpers: z.boolean() }).strict();

/**
 * Renderer-facing endpoints for the shared E2EE trust surface (Phase-1 Task:8):
 *   GET    /api/e2ee/devices                     → paired devices (metadata only) for the UI list
 *   GET    /api/e2ee/devices/unpaired            → phones that a person un-paired here
 *   GET    /api/e2ee/devices/:kid/safety-number  → the compare fingerprint (QrDisplayPanel)
 *   POST   /api/e2ee/devices/:kid/verify         → mark VERIFIED after a matching compare
 *   PATCH  /api/e2ee/devices/:kid                → set or clear a PC-local alias
 *   POST   /api/e2ee/devices/:kid/unpair         → un-pair by a person, final until a new scan
 *   DELETE /api/e2ee/devices/:kid                → remove the record; the phone can come back
 * QR pairing (Task:4) already verifies on the visual channel; these add the email-TOFU +
 * on-demand-verify legs so both login paths converge on one trust model.
 */
@Controller('api/e2ee/devices')
export class E2eeTrustController {
  constructor(
    private readonly trust: E2eeTrustService,
    private readonly workspaceAccess: PairedDeviceWorkspaceAccessService,
    private readonly pairing: E2eePairingService,
  ) {}

  @Get()
  @ApiContract({
    id: 'e2ee.list-devices',
    summary: 'List paired devices and their verification status for the selected instance.',
    effect: 'read',
    routing: 'instance',
  })
  listDevices(): PairedDeviceSummary[] {
    return this.trust.listDevices();
  }

  @Get('unpaired')
  @ApiExcluded({
    reason: 'human-only',
    note: 'A person sees which phones they un-paired and must scan again.',
  })
  listUnpairedDevices(): UnpairedDeviceSummary[] {
    return this.trust.listUnpairedDevices();
  }

  @Get(':kid/safety-number')
  @ApiContract({
    id: 'e2ee.get-safety-number',
    summary: 'Read the safety number for a person to compare with the paired device.',
    effect: 'read',
    routing: 'instance',
  })
  async safetyNumber(@Param('kid') kid: string): Promise<DeviceSafetyNumberResult> {
    return this.trust.getSafetyNumber(kid);
  }

  @Get(':kid/workspaces')
  @ApiContract({
    id: 'e2ee.get-device-workspaces',
    summary: 'Read which workspaces a paired device can access on the selected instance.',
    effect: 'read',
    routing: 'instance',
  })
  getWorkspaceAccess(@Param('kid') kid: string): PairedDeviceWorkspaceAccess {
    return this.workspaceAccess.getAccess(kid);
  }

  @Put(':kid/workspaces')
  @ApiExcluded({
    reason: 'human-only',
    note: 'A person chooses which workspaces a paired device can access.',
  })
  updateWorkspaceAccess(
    @Param('kid') kid: string,
    @Body() body: unknown,
  ): Promise<PairedDeviceWorkspaceAccess> {
    const { workspaceIds } = WorkspaceAccessBodySchema.parse(body);
    return this.workspaceAccess.updateAccess(kid, workspaceIds);
  }

  @Put(':kid/helper-approval')
  @ApiExcluded({
    reason: 'human-only',
    note: 'A person grants a verified phone permission to manage helpers for this instance.',
  })
  setHelperApproval(
    @Req() request: FastifyRequest,
    @Param('kid') kid: string,
    @Body() body: unknown,
  ): { canApproveHelpers: boolean } {
    assertLocalPeer(request);
    if (isClaimedHost(getEnvConfig().DEVCHAIN_HOST_ETC_DIR)) {
      throw new ForbiddenException('Manage operator helpers on home.');
    }
    const { canApproveHelpers } = HelperApprovalBodySchema.parse(body);
    return this.trust.setHelperApproval(kid, canApproveHelpers);
  }

  @Post(':kid/verify')
  @ApiExcluded({
    reason: 'human-only',
    note: 'A person compares safety numbers before marking a device as verified.',
  })
  verify(@Req() request: FastifyRequest, @Param('kid') kid: string): DeviceTrustResult {
    assertLocalPeer(request);
    return this.trust.verifyDevice(kid);
  }

  @Patch(':kid')
  @ApiExcluded({ reason: 'human-only', note: 'A person sets the local alias of a paired device.' })
  setLocalAlias(@Param('kid') kid: string, @Body() body: unknown): PairedDeviceSummary {
    const { localAlias } = LocalAliasBodySchema.parse(body);
    return this.trust.setLocalAlias(kid, localAlias);
  }

  @Post(':kid/unpair')
  @HttpCode(200)
  @ApiExcluded({
    reason: 'human-only',
    note: 'A person un-pairs a phone. It stays un-paired until a new scan.',
  })
  unpair(@Param('kid') kid: string, @Body() body: unknown): { kid: string; removed: boolean } {
    const { remoteIds } = UnpairBodySchema.parse(body);
    return this.pairing.unpairByUser(kid, remoteIds);
  }

  @Delete(':kid')
  @ApiContract({
    id: 'e2ee.revoke-device',
    summary:
      'Remove a paired device from the selected instance. The phone can connect again by itself. A person can un-pair it for good on the Paired devices page.',
    effect: 'destructive',
    routing: 'instance',
  })
  revokeDevice(@Param('kid') kid: string): { kid: string; removed: boolean } {
    return this.trust.revokeDevice(kid);
  }
}
