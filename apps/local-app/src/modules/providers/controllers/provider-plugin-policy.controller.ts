import { Body, Controller, Delete, Get, Inject, Put, Query } from '@nestjs/common';
import { ApiContract } from '../../../common/http/api-contract';
import { z } from 'zod';
import { createLogger } from '../../../common/logging/logger';
import {
  STORAGE_SERVICE,
  type StorageService,
  type ProjectStorage,
} from '../../storage/interfaces/storage.interface';
import { ProviderPluginPolicyService } from '../services/provider-plugin-policy.service';

const logger = createLogger('ProviderPluginPolicyController');
const ASCII_CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;

const PolicyQuerySchema = z
  .object({
    projectId: z.string().trim().min(1).max(100),
    providerId: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

const ProviderPluginKeyQuerySchema = z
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

const ProjectProviderPluginKeyQuerySchema = ProviderPluginKeyQuerySchema.extend({
  projectId: z.string().trim().min(1).max(100),
}).strict();

const PolicyBodySchema = z
  .object({
    projectId: z.string().trim().min(1).max(100).optional(),
    providerId: z.string().trim().min(1).max(100),
    pluginId: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .refine((value) => !ASCII_CONTROL_PATTERN.test(value), {
        message: 'pluginId must not contain ASCII control characters',
      }),
    enabled: z.boolean(),
  })
  .strict();

const DefaultPolicyBodySchema = PolicyBodySchema.omit({ projectId: true });
const ProjectPolicyBodySchema = PolicyBodySchema.required({ projectId: true });

@Controller('api/provider-plugins/policy')
export class ProviderPluginPolicyController {
  constructor(
    private readonly policy: ProviderPluginPolicyService,
    @Inject(STORAGE_SERVICE)
    private readonly storage: ProjectStorage &
      Pick<StorageService, 'getProvider' | 'listProviders'>,
  ) {}

  @Get()
  @ApiContract({
    id: 'provider-plugins.list-policies',
    summary: 'List default and project-specific plugin policies for a project.',
    effect: 'read',
    routing: 'project',
    query: PolicyQuerySchema,
  })
  async list(@Query() query: unknown) {
    const parsed = PolicyQuerySchema.parse(query);
    logger.info(
      { projectId: parsed.projectId, providerId: parsed.providerId },
      'GET plugin policy',
    );
    await this.storage.getProject(parsed.projectId);

    if (parsed.providerId) {
      await this.storage.getProvider(parsed.providerId);
      return { items: await this.policy.listConfigured(parsed.projectId, parsed.providerId) };
    }

    const providers = await this.storage.listProviders({ limit: 1_000, offset: 0 });
    const items = await Promise.all(
      providers.items.map((provider) => this.policy.listConfigured(parsed.projectId, provider.id)),
    );
    return { items: items.flat() };
  }

  @Put('default')
  @ApiContract({
    id: 'provider-plugins.set-default-policy',
    summary: 'Set the default plugin policy for a provider on this instance.',
    effect: 'write',
    routing: 'instance',
    body: DefaultPolicyBodySchema,
  })
  async setDefault(@Body() body: unknown) {
    logger.info('PUT default plugin policy');
    const parsed = DefaultPolicyBodySchema.parse(body);
    await this.storage.getProvider(parsed.providerId);
    return this.policy.setDefault(parsed.providerId, parsed.pluginId, parsed.enabled);
  }

  @Delete('default')
  @ApiContract({
    id: 'provider-plugins.reset-default-policy',
    summary: 'Clear the DevChain default policy for a plugin on this instance.',
    effect: 'destructive',
    routing: 'instance',
    query: ProviderPluginKeyQuerySchema,
  })
  async resetDefault(@Query() query: unknown) {
    logger.info('DELETE default plugin policy');
    const parsed = ProviderPluginKeyQuerySchema.parse(query);
    await this.storage.getProvider(parsed.providerId);
    const deleted = await this.policy.resetDefault(parsed.providerId, parsed.pluginId);
    return { deleted };
  }

  @Put('project')
  @ApiContract({
    id: 'provider-plugins.set-project-policy',
    summary: 'Set a project-specific plugin policy for a provider.',
    effect: 'write',
    routing: 'project',
    body: ProjectPolicyBodySchema,
  })
  async setProject(@Body() body: unknown) {
    logger.info('PUT project plugin policy');
    const parsed = ProjectPolicyBodySchema.parse(body);
    await this.storage.getProject(parsed.projectId);
    await this.storage.getProvider(parsed.providerId);
    return this.policy.setProjectOverride(
      parsed.projectId,
      parsed.providerId,
      parsed.pluginId,
      parsed.enabled,
    );
  }

  @Delete('project')
  @ApiContract({
    id: 'provider-plugins.reset-project-policy',
    summary: 'Clear a project-specific policy so the plugin inherits the default.',
    effect: 'destructive',
    routing: 'project',
    query: ProjectProviderPluginKeyQuerySchema,
  })
  async resetProject(@Query() query: unknown) {
    logger.info('DELETE project plugin policy');
    const parsed = ProjectProviderPluginKeyQuerySchema.parse(query);
    await this.storage.getProject(parsed.projectId);
    await this.storage.getProvider(parsed.providerId);
    const deleted = await this.policy.resetProjectOverride(
      parsed.projectId,
      parsed.providerId,
      parsed.pluginId,
    );
    return { deleted };
  }
}
