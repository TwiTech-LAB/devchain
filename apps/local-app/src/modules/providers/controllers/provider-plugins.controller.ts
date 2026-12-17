import { Body, Controller, Get, Post } from '@nestjs/common';
import { ApiContract } from '../../../common/http/api-contract';
import { z } from 'zod';
import { createLogger } from '../../../common/logging/logger';
import { ProviderPluginsService } from '../services/provider-plugins.service';

const logger = createLogger('ProviderPluginsController');
const ASCII_CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;

const InstallProviderPluginSchema = z
  .object({
    providerId: z.string().trim().min(1).max(100),
    pluginId: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .refine((value) => !ASCII_CONTROL_PATTERN.test(value), {
        message: 'pluginId must not contain ASCII control characters',
      }),
  })
  .strict();

@Controller('api/provider-plugins')
export class ProviderPluginsController {
  constructor(private readonly providerPlugins: ProviderPluginsService) {}

  @Get()
  @ApiContract({
    id: 'provider-plugins.list',
    summary: 'List available and installed plugins for providers on the selected instance.',
    effect: 'read',
    routing: 'instance',
  })
  listCatalog() {
    logger.info('GET /api/provider-plugins');
    return this.providerPlugins.listCatalog();
  }

  @Post('refresh')
  @ApiContract({
    id: 'provider-plugins.refresh',
    summary: 'Refresh the plugin catalog from provider CLIs on the selected instance.',
    effect: 'write',
    routing: 'instance',
  })
  refreshCatalog() {
    logger.info('POST /api/provider-plugins/refresh');
    return this.providerPlugins.refreshCatalog();
  }

  @Post('install')
  @ApiContract({
    id: 'provider-plugins.install',
    summary: 'Install a plugin for the selected provider on this instance.',
    effect: 'write',
    routing: 'instance',
    body: InstallProviderPluginSchema,
  })
  install(@Body() body: unknown) {
    logger.info('POST /api/provider-plugins/install');
    const request = InstallProviderPluginSchema.parse(body);
    return this.providerPlugins.install(request.providerId, request.pluginId);
  }
}
