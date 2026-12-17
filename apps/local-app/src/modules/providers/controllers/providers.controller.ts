import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Body,
  Inject,
  BadRequestException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { ApiContract } from '../../../common/http/api-contract';
import { StorageService, STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { Provider, UpdateProviderMcpMetadata } from '../../storage/models/domain.models';
import { z } from 'zod';
import { EnvVarsSchema } from '@devchain/shared';
import { createLogger } from '../../../common/logging/logger';
import { McpProviderRegistrationService } from '../services/mcp-provider-registration.service';
import { ProviderMcpEnsureService } from '../services/provider-mcp-ensure.service';
import { ProviderAdapterFactory } from '../adapters';
import {
  ProviderStateManager,
  type UpdateProviderRequest,
  type CreateProviderInput,
} from '../services/provider-state-manager.service';
import {
  ProviderProjectSyncService,
  type SyncResult,
} from '../services/provider-project-sync.service';
import { ProviderDiscoveryService } from '../services/provider-discovery.service';
import { ProviderEffortSeedingService } from '../services/provider-effort-seeding.service';

const logger = createLogger('ProvidersController');
const providerSecretPaths = ['env', 'claudeLaunchSettingsJson'];

const CreateProviderSchema = z.object({
  name: z.string().min(1).max(100),
  binPath: z.string().nullable().optional(),
  mcpConfigured: z.boolean().optional(),
  mcpEndpoint: z.string().nullable().optional(),
  mcpRegisteredAt: z.string().nullable().optional(),
  autoCompactThreshold: z.number().int().min(1).max(100).nullable().optional(),
  claudeLaunchSettingsJson: z.string().nullable().optional(),
  env: EnvVarsSchema.transform((v) => (v === undefined ? null : v)),
});

const UpdateProviderSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  vmOwned: z.literal(false).optional(),
  binPath: z.string().nullable().optional(),
  mcpConfigured: z.boolean().optional(),
  mcpEndpoint: z.string().nullable().optional(),
  mcpRegisteredAt: z.string().nullable().optional(),
  autoCompactThreshold: z.number().int().min(1).max(100).nullable().optional(),
  claudeLaunchSettingsJson: z.string().nullable().optional(),
  env: EnvVarsSchema,
  envScopes: z.record(z.array(z.string())).optional(),
});

const ConfigureMcpSchema = z.object({
  endpoint: z.string().min(1).optional(),
  alias: z.string().min(1).max(100).optional(),
  extraArgs: z.array(z.string()).optional(),
  projectPath: z.string().min(1).optional(),
  addCommand: z.string().min(1).optional(),
});

const EnsureMcpSchema = z.object({
  projectPath: z.string().min(1).optional(),
});

@Controller('api/providers')
export class ProvidersController {
  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: Pick<
      StorageService,
      | 'createProvider'
      | 'getProvider'
      | 'listEnvScopesByProviderIds'
      | 'listProviders'
      | 'updateProviderMcpMetadata'
    >,
    private readonly mcpRegistration: McpProviderRegistrationService,
    private readonly adapterFactory: ProviderAdapterFactory,
    private readonly mcpEnsureService: ProviderMcpEnsureService,
    private readonly providerStateManager: ProviderStateManager,
    private readonly providerProjectSync: ProviderProjectSyncService,
    private readonly providerDiscovery: ProviderDiscoveryService,
    private readonly effortSeeding: ProviderEffortSeedingService,
  ) {}

  @Get()
  @ApiContract({
    id: 'providers.list',
    summary: 'List providers and their environment scopes on the selected instance.',
    effect: 'read',
    routing: 'instance',
    secrets: { response: providerSecretPaths.map((path) => `items[].${path}`) },
  })
  async listProviders() {
    logger.info('GET /api/providers');
    const result = await this.storage.listProviders();
    const scopesMap = this.storage.listEnvScopesByProviderIds(result.items.map((p) => p.id));
    return {
      ...result,
      items: result.items.map((p) => ({ ...p, envScopes: scopesMap.get(p.id) ?? {} })),
    };
  }

  @Post('rescan')
  @ApiContract({
    id: 'providers.rescan',
    summary: 'Discover installed provider binaries and add them to the selected instance.',
    effect: 'write',
    routing: 'instance',
  })
  async rescanProviders() {
    logger.info('POST /api/providers/rescan');
    const discovery = await this.providerDiscovery.discoverInstalledBinaries();
    const syncResults: SyncResult[] = [];

    for (const binary of discovery.discovered) {
      const provider = await this.storage.createProvider({
        name: binary.name,
        binPath: binary.binPath,
        mcpConfigured: false,
        mcpEndpoint: null,
        mcpRegisteredAt: null,
      });

      // Seed the effort catalog from adapter defaults (idempotent, additive-only).
      // Non-fatal: rescan must not fail on a seeding hiccup; the startup backfill
      // seeder re-covers anything missed.
      try {
        await this.effortSeeding.seedForProvider(provider);
      } catch (error) {
        logger.warn(
          { providerId: provider.id, providerName: provider.name, error },
          'Failed to seed provider effort defaults during rescan (non-fatal)',
        );
      }

      try {
        const sync = await this.providerProjectSync.syncProviderToAllProjects(provider.id);
        syncResults.push(sync);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown sync error';
        logger.warn({ providerId: provider.id, error: message }, 'Sync failed during rescan');
      }
    }

    return {
      discovered: discovery.discovered,
      alreadyPresent: discovery.alreadyPresent,
      notFound: discovery.notFound,
      syncResults,
    };
  }

  @Get(':id')
  @ApiContract({
    id: 'providers.get',
    summary: 'Get a provider and its environment scopes by ID.',
    effect: 'read',
    routing: 'instance',
    secrets: { response: providerSecretPaths },
  })
  async getProvider(@Param('id') id: string) {
    logger.info({ id }, 'GET /api/providers/:id');
    const provider = await this.storage.getProvider(id);
    const scopesMap = this.storage.listEnvScopesByProviderIds([id]);
    return { ...provider, envScopes: scopesMap.get(id) ?? {} };
  }

  @Post()
  @ApiContract({
    id: 'providers.create',
    summary: 'Register a provider and sync its configuration to projects on the selected instance.',
    effect: 'write',
    routing: 'instance',
    body: CreateProviderSchema,
    secrets: {
      request: providerSecretPaths,
      response: providerSecretPaths.map((path) => `provider.${path}`),
    },
  })
  async createProvider(
    @Body() body: unknown,
  ): Promise<{ provider: Provider; sync: SyncResult | null; syncError?: string }> {
    logger.info('POST /api/providers');
    const parsed = CreateProviderSchema.parse(body) as CreateProviderInput;
    return this.providerStateManager.create(parsed);
  }

  @Post(':id/sync-to-projects')
  @ApiContract({
    id: 'providers.sync-to-projects',
    summary: 'Sync a provider to all eligible projects on the selected instance.',
    effect: 'write',
    routing: 'instance',
  })
  async syncToProjects(@Param('id') id: string): Promise<SyncResult> {
    logger.info({ id }, 'POST /api/providers/:id/sync-to-projects');
    try {
      await this.storage.getProvider(id);
    } catch {
      throw new NotFoundException(`Provider ${id} not found`);
    }
    return this.providerProjectSync.syncProviderToAllProjects(id);
  }

  @Put(':id')
  @ApiContract({
    id: 'providers.update',
    summary:
      'Update a provider by ID and keep stored environment values and launch settings when omitted.',
    effect: 'write',
    routing: 'instance',
    description:
      "For a VM project, the Providers page saves binPath to the VM provider and saves autoCompactThreshold, env, envScopes and claudeLaunchSettingsJson to home's provider row of the same name in a separate call. Target the VM for the binary path and use the home provider ID with no target for the threshold. Use the home Providers page to change environment values, scopes and launch settings.",
    body: UpdateProviderSchema,
    secrets: { response: providerSecretPaths, request: [...providerSecretPaths, 'envScopes'] },
  })
  async updateProvider(@Param('id') id: string, @Body() body: unknown) {
    logger.info({ id }, 'PUT /api/providers/:id');
    const parsed = UpdateProviderSchema.parse(body);

    const request: UpdateProviderRequest = {
      ...parsed,
      binPath:
        parsed.binPath !== undefined
          ? await this.providerStateManager.normalizeBinPath(parsed.binPath)
          : undefined,
    };

    const { provider } = await this.providerStateManager.update(id, request);

    const scopesMap = this.storage.listEnvScopesByProviderIds([id]);
    return { ...provider, envScopes: scopesMap.get(id) ?? {} };
  }

  @Delete(':id')
  @ApiContract({
    id: 'providers.delete',
    summary: 'Delete a provider and its dependent configuration on the selected instance.',
    effect: 'destructive',
    routing: 'instance',
  })
  async deleteProvider(@Param('id') id: string): Promise<void> {
    logger.info({ id }, 'DELETE /api/providers/:id');
    await this.providerStateManager.deleteProvider(id);
  }

  @Post(':id/mcp/ensure')
  @ApiContract({
    id: 'providers.ensure-mcp',
    summary:
      'Ensure the provider has a DevChain MCP registration for an optional project directory.',
    effect: 'write',
    routing: 'instance',
    body: EnsureMcpSchema,
  })
  async ensureMcp(@Param('id') id: string, @Body() body: unknown) {
    logger.info({ id }, 'POST /api/providers/:id/mcp/ensure');
    const parsed = EnsureMcpSchema.parse(body);
    const provider = await this.storage.getProvider(id);

    // Delegate to shared service
    const result = await this.mcpEnsureService.ensureMcp(provider, parsed.projectPath);

    if (!result.success) {
      throw new BadRequestException({
        message: result.message ?? 'MCP ensure failed',
        field: 'provider',
      });
    }

    return {
      success: result.success,
      action: result.action,
      endpoint: result.endpoint,
      alias: result.alias,
      warnings: result.warnings,
    };
  }

  @Post(':id/auto-compact/disable')
  @ApiContract({
    id: 'providers.disable-auto-compact',
    summary: 'Disable the provider CLI auto-compact setting on the selected instance.',
    effect: 'write',
    routing: 'instance',
  })
  async disableAutoCompact(@Param('id') id: string) {
    logger.info({ id }, 'POST /api/providers/:id/auto-compact/disable');
    const result = await this.providerStateManager.disableAutoCompact(id);
    if (!result.success) {
      if (result.errorType === 'invalid_config') {
        throw new BadRequestException(
          '~/.claude.json contains invalid JSON. Please fix the file manually.',
        );
      }
      throw new InternalServerErrorException('Failed to write ~/.claude.json');
    }
    return { success: true };
  }

  @Post(':id/auto-compact/enable')
  @ApiContract({
    id: 'providers.enable-auto-compact',
    summary: 'Enable the provider CLI auto-compact setting on the selected instance.',
    effect: 'write',
    routing: 'instance',
  })
  async enableAutoCompact(@Param('id') id: string) {
    logger.info({ id }, 'POST /api/providers/:id/auto-compact/enable');
    const result = await this.providerStateManager.enableAutoCompact(id);
    if (!result.success) {
      if (result.errorType === 'invalid_config') {
        throw new BadRequestException(
          '~/.claude.json contains invalid JSON. Please fix the file manually.',
        );
      }
      throw new InternalServerErrorException('Failed to write ~/.claude.json');
    }
    return { success: true };
  }

  @Post(':id/mcp')
  @ApiContract({
    id: 'providers.configure-mcp',
    summary: 'Register an MCP endpoint with a provider and save the connection metadata.',
    effect: 'write',
    routing: 'instance',
    body: ConfigureMcpSchema,
  })
  async configureMcp(@Param('id') id: string, @Body() body: unknown) {
    logger.info({ id }, 'POST /api/providers/:id/mcp');
    const parsed = ConfigureMcpSchema.parse(body);
    const provider = await this.storage.getProvider(id);
    const endpoint = parsed.endpoint ?? provider.mcpEndpoint ?? null;

    if (!endpoint) {
      throw new BadRequestException({
        message: 'Endpoint is required for MCP configuration',
        field: 'endpoint',
      });
    }

    // Use adapters for registration
    if (!this.adapterFactory.isSupported(provider.name)) {
      throw new BadRequestException({
        message: `MCP configuration not supported for provider: ${provider.name}`,
        field: 'provider',
      });
    }

    const alias = parsed.alias ?? 'devchain';

    // A remote-owned project's config files sync to the VM with home's URL.
    if (parsed.projectPath) {
      await this.mcpEnsureService.assertPathNotRemoteOwned(parsed.projectPath);
    }

    const result = await this.mcpRegistration.registerProvider(
      provider,
      {
        endpoint,
        alias,
        extraArgs: parsed.extraArgs,
      },
      {
        cwd: parsed.projectPath,
        timeoutMs: 10_000,
      },
    );

    if (!result.success) {
      throw new BadRequestException({
        message: result.message,
        field: 'mcpEndpoint',
        details: (result.stderr || result.stdout || '').trim(),
      });
    }

    const metadata: UpdateProviderMcpMetadata = {
      mcpConfigured: true,
      mcpEndpoint: endpoint,
      mcpRegisteredAt: new Date().toISOString(),
    };
    await this.storage.updateProviderMcpMetadata(id, metadata);

    return {
      success: true,
      message: result.message,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }
}
