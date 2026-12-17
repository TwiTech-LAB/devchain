import {
  Controller,
  Get,
  Put,
  Delete,
  Param,
  Body,
  Inject,
  BadRequestException,
} from '@nestjs/common';
import { ApiContract } from '../../../common/http/api-contract';
import {
  ProfileProviderConfigStorage,
  STORAGE_SERVICE,
} from '../../storage/interfaces/storage.interface';
import { ProfileProviderConfig } from '../../storage/models/domain.models';
import { createLogger } from '../../../common/logging/logger';
import { UpdateProviderConfigSchema, ProfileProviderConfigSchema } from '../dto';
import { ValidationError } from '../../../common/errors/error-types';
import { ProviderConfigsService } from '../services/provider-configs.service';

const logger = createLogger('ProviderConfigsController');

@Controller('api/provider-configs')
export class ProviderConfigsController {
  constructor(
    @Inject(STORAGE_SERVICE) private readonly storage: ProfileProviderConfigStorage,
    private readonly providerConfigsService: ProviderConfigsService,
  ) {}

  @Get(':id')
  @ApiContract({
    id: 'provider-configs.get',
    summary: 'Get a provider config by ID.',
    effect: 'read',
    routing: 'project',
    secrets: { response: ['env', 'options', 'description'] },
  })
  async getProviderConfig(@Param('id') id: string): Promise<ProfileProviderConfig> {
    logger.info({ id }, 'GET /api/provider-configs/:id');
    const config = await this.storage.getProfileProviderConfig(id);
    return ProfileProviderConfigSchema.parse(config);
  }

  @Put(':id')
  @ApiContract({
    id: 'provider-configs.update',
    summary: 'Update selected fields of a provider config.',
    effect: 'write',
    routing: 'project',
    body: UpdateProviderConfigSchema,
    secrets: {
      request: ['env', 'options', 'description'],
      response: ['env', 'options', 'description'],
    },
  })
  async updateProviderConfig(
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<ProfileProviderConfig> {
    logger.info({ id }, 'PUT /api/provider-configs/:id');

    const data = UpdateProviderConfigSchema.parse(body);

    // Build update object, only including fields that were provided
    const updateData: {
      providerId?: string;
      name?: string;
      description?: string | null;
      options?: string | null;
      env?: Record<string, string> | null;
      model?: string | null;
      effort?: string | null;
    } = {};

    if (data.providerId !== undefined) {
      updateData.providerId = data.providerId;
    }
    if (data.name !== undefined) {
      updateData.name = data.name;
    }
    if (data.description !== undefined) {
      updateData.description = data.description;
    }
    if (data.options !== undefined) {
      updateData.options = data.options;
    }
    if (data.env !== undefined) {
      updateData.env = data.env;
    }
    if (data.model !== undefined) {
      updateData.model = data.model;
    }
    if (data.effort !== undefined) {
      updateData.effort = data.effort;
    }

    const config = await this.providerConfigsService.updateProviderConfig(id, updateData);
    return ProfileProviderConfigSchema.parse(config);
  }

  @Delete(':id')
  @ApiContract({
    id: 'provider-configs.delete',
    summary: 'Delete an unused provider config.',
    effect: 'destructive',
    routing: 'project',
  })
  async deleteProviderConfig(@Param('id') id: string): Promise<void> {
    logger.info({ id }, 'DELETE /api/provider-configs/:id');
    try {
      await this.providerConfigsService.deleteProviderConfig(id);
    } catch (error) {
      if (error instanceof ValidationError) {
        throw new BadRequestException({
          message: error.message,
          code: 'CONFIG_IN_USE',
        });
      }
      throw error;
    }
  }
}
