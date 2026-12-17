import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiContract, ApiExcluded } from '../../common/http/api-contract';
import { z } from 'zod';
import { ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CreateVmProviderConnectionSchema } from './vm-provider.dto';
import { VmProvidersService, type PublicVmProviderConnection } from './vm-providers.service';
import { ConnectProxmoxRequestSchema } from './proxmox/connection-string';
import { generateProxmoxSetupBlock, ProxmoxSetupBlockQuerySchema } from './proxmox/setup-block';

const IdSchema = z.string().uuid();

@ApiTags('vm-providers')
@Controller('api/vm-providers')
export class VmProvidersController {
  constructor(private readonly providers: VmProvidersService) {}

  @Get('proxmox/setup-block')
  @ApiContract({
    id: 'vm-providers.get-proxmox-setup-block',
    summary: 'Generate a setup script for a Proxmox administrator to run on the node.',
    effect: 'read',
    routing: 'home',
    query: ProxmoxSetupBlockQuerySchema,
  })
  @ApiOperation({ summary: 'Generate the Proxmox root-shell onboarding block' })
  @ApiQuery({
    name: 'address',
    required: false,
    description: 'Proxmox host name or IP used as the setup block default for PVE_HOST.',
  })
  @ApiResponse({ status: 200, description: 'One copy-paste shell block' })
  @ApiResponse({ status: 400, description: 'Invalid setup-block input' })
  setupBlock(@Query() query: unknown): { block: string } {
    return { block: generateProxmoxSetupBlock(ProxmoxSetupBlockQuerySchema.parse(query)) };
  }

  @Post('proxmox/connect')
  @ApiExcluded({
    reason: 'secret',
    note: 'The Proxmox connection string carries the token secret.',
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Preview or confirm a Proxmox connection string' })
  @ApiResponse({
    status: 200,
    description: 'Fingerprint confirmation or saved connection and permission check',
  })
  connect(@Body() body: unknown) {
    const request = ConnectProxmoxRequestSchema.parse(body);
    return this.providers.connectFromString(
      request.connectionString,
      request.confirmFingerprint === true,
    );
  }

  @Get()
  @ApiContract({
    id: 'vm-providers.list',
    summary: 'List configured VM providers and the capabilities of address-only remotes.',
    effect: 'read',
    routing: 'home',
  })
  @ApiOperation({ summary: 'List VM provider connections and address capabilities' })
  @ApiResponse({ status: 200, description: 'Connections without token secrets' })
  async list(): Promise<{
    items: PublicVmProviderConnection[];
    address: {
      kind: 'address';
      capabilities: { create: false; destroy: false; powerState: false };
    };
  }> {
    return {
      items: await this.providers.listConnections(),
      address: {
        kind: 'address',
        capabilities: { create: false, destroy: false, powerState: false },
      },
    };
  }

  @Post()
  @ApiExcluded({
    reason: 'secret',
    note: 'Saving a VM provider connection requires a Proxmox token secret.',
  })
  @ApiOperation({ summary: 'Save an encrypted Proxmox connection' })
  @ApiResponse({ status: 201, description: 'Connection without token secret' })
  create(@Body() body: unknown): Promise<PublicVmProviderConnection> {
    return this.providers.createConnection(CreateVmProviderConnectionSchema.parse(body));
  }

  @Delete(':id')
  @ApiContract({
    id: 'vm-providers.delete',
    summary: 'Delete an unused VM provider connection.',
    effect: 'destructive',
    routing: 'home',
  })
  @ApiOperation({ summary: 'Delete an unused VM provider connection' })
  @ApiResponse({ status: 200, description: 'Connection deleted' })
  delete(@Param('id') id: string): Promise<void> {
    return this.providers.deleteConnection(IdSchema.parse(id));
  }

  @Post(':id/check')
  @ApiContract({
    id: 'vm-providers.check-permissions',
    summary: 'Check a saved Proxmox connection and list its missing privileges.',
    effect: 'read',
    routing: 'home',
  })
  @ApiOperation({ summary: 'Check Proxmox connection permissions' })
  @ApiResponse({ status: 201, description: 'Missing privileges by name' })
  check(@Param('id') id: string): Promise<{ ok: boolean; missing: string[] }> {
    return this.providers.checkPermissions(IdSchema.parse(id));
  }
}
