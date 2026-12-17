import { ApiContract } from '../../../common/http/api-contract';
import {
  Controller,
  Get,
  Put,
  Post,
  Body,
  Param,
  Inject,
  BadRequestException,
} from '@nestjs/common';
import { z } from 'zod';
import { SettingsService } from '../services/settings.service';
import { SettingsDto, SettingsSchema } from '../dtos/settings.dto';
import { createLogger } from '../../../common/logging/logger';
import { STORAGE_SERVICE, PromptStorage } from '../../storage/interfaces/storage.interface';
import { NotFoundError } from '../../../common/errors/error-types';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';

// Schema for per-project auto-clean status update
const AutoCleanStatusIdsSchema = z.object({
  statusIds: z.array(z.string().uuid()),
});

const logger = createLogger('SettingsController');

@Controller('api/settings')
export class SettingsController {
  constructor(
    private readonly settingsService: SettingsService,
    @Inject(STORAGE_SERVICE) private readonly storage: PromptStorage,
    private readonly gate: ProjectWriteGate,
  ) {}

  @Get()
  @ApiContract({
    id: 'settings.get',
    summary: "Read the selected DevChain instance's settings.",
    effect: 'read',
    routing: 'instance',
    description:
      "Use target.projectId to read initial session prompt settings on the project's owner. Omit the target to read provider usage settings at home.",
    secrets: { response: ['registry.url'] },
  })
  getSettings(): SettingsDto {
    logger.info('GET /api/settings');
    return this.settingsService.getSettings();
  }

  @Put()
  @ApiContract({
    id: 'settings.update',
    summary: 'Update settings on the selected DevChain instance.',
    effect: 'write',
    routing: 'instance',
    description:
      "Include the project's projectId in the body to set its initial session prompt on the owning instance. Omit the target and projectId to update provider usage settings at home. A human administrator sets registry.url with a direct PUT /api/settings request to the selected instance. Template operations maintain registryTemplates.",
    body: SettingsSchema,
    secrets: {
      request: ['registry.url', 'registryTemplates'],
      // The UI has no control for these two fields.
      requestGuidance: {
        'registry.url':
          'A human administrator sets "registry.url" with a direct PUT /api/settings request to the selected instance.',
        registryTemplates: 'Template operations maintain "registryTemplates". Omit it.',
      },
      response: ['registry.url'],
    },
  })
  async updateSettings(@Body() body: unknown): Promise<SettingsDto> {
    logger.info('PUT /api/settings');
    const settings = SettingsSchema.parse(body);

    if (settings.initialSessionPromptId) {
      // Admit before reporting selected-prompt lookup errors.
      this.gate.assertWritable(settings.projectId);
      if (!settings.projectId && !settings.initialSessionPromptIds) {
        throw new BadRequestException({
          message: 'projectId is required when setting initialSessionPromptId',
          field: 'projectId',
        });
      }
      try {
        await this.storage.getPrompt(settings.initialSessionPromptId);
      } catch (error) {
        if (error instanceof NotFoundError) {
          throw new BadRequestException({
            message: 'Selected initial session prompt does not exist.',
            field: 'initialSessionPromptId',
          });
        }
        throw error;
      }
    }

    return this.settingsService.updateSettings(settings);
  }

  /**
   * Update auto-clean status IDs for a specific project.
   * Merges with existing autoClean.statusIds mapping.
   */
  @Post('autoclean/:projectId')
  @ApiContract({
    id: 'settings.update-autoclean',
    summary: 'Set the project statuses that trigger automatic agent unassignment.',
    effect: 'write',
    routing: 'project',
    projectParam: 'projectId',
    body: AutoCleanStatusIdsSchema,
  })
  async updateAutoCleanStatusIds(
    @Param('projectId') projectId: string,
    @Body() body: unknown,
  ): Promise<{ statusIds: string[] }> {
    logger.info({ projectId }, 'POST /api/settings/autoclean/:projectId');

    const parsed = AutoCleanStatusIdsSchema.parse(body);

    await this.settingsService.setAutoCleanStatusIds(projectId, parsed.statusIds);

    return { statusIds: parsed.statusIds };
  }
}
