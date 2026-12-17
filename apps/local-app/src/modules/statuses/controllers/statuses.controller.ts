import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Body,
  Query,
  Inject,
  BadRequestException,
} from '@nestjs/common';
import { ApiContract } from '../../../common/http/api-contract';
import { StatusStorage, STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { CreateStatus, UpdateStatus, Status } from '../../storage/models/domain.models';
import { z } from 'zod';
import { createLogger } from '../../../common/logging/logger';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';

const logger = createLogger('StatusesController');

const CreateStatusSchema = z.object({
  projectId: z.string().uuid(),
  label: z.string().min(1),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  position: z.number().int().min(0),
  mcpHidden: z.boolean().optional().default(false),
});

const UpdateStatusSchema = z.object({
  label: z.string().min(1).optional(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  position: z.number().int().min(0).optional(),
  mcpHidden: z.boolean().optional(),
});

@Controller('api/statuses')
export class StatusesController {
  constructor(
    @Inject(STORAGE_SERVICE) private readonly storage: StatusStorage,
    private readonly gate: ProjectWriteGate,
  ) {}

  @Get()
  @ApiContract({
    id: 'statuses.list',
    summary: 'List the statuses for a project.',
    effect: 'read',
    routing: 'project',
    query: z.object({ projectId: z.string().min(1) }),
  })
  async listStatuses(@Query('projectId') projectId: string) {
    logger.info({ projectId }, 'GET /api/statuses');
    if (!projectId) {
      throw new BadRequestException('projectId query parameter is required');
    }
    return this.storage.listStatuses(projectId);
  }

  @Get(':id')
  @ApiContract({
    id: 'statuses.get',
    summary: 'Get a status by ID.',
    effect: 'read',
    routing: 'project',
  })
  async getStatus(@Param('id') id: string): Promise<Status> {
    logger.info({ id }, 'GET /api/statuses/:id');
    return this.storage.getStatus(id);
  }

  @Post()
  @ApiContract({
    id: 'statuses.create',
    summary: 'Create a status for a project.',
    effect: 'write',
    routing: 'project',
    body: CreateStatusSchema,
  })
  async createStatus(@Body() body: unknown): Promise<Status> {
    logger.info('POST /api/statuses');
    const data = CreateStatusSchema.parse(body) as CreateStatus;
    return this.storage.createStatus(data);
  }

  @Put(':id')
  @ApiContract({
    id: 'statuses.update',
    summary: 'Update the label, color, position, or visibility of a status.',
    effect: 'write',
    routing: 'project',
    body: UpdateStatusSchema,
  })
  async updateStatus(@Param('id') id: string, @Body() body: unknown): Promise<Status> {
    logger.info({ id }, 'PUT /api/statuses/:id');
    const data = UpdateStatusSchema.parse(body) as UpdateStatus;
    return this.storage.updateStatus(id, data);
  }

  @Delete(':id')
  @ApiContract({
    id: 'statuses.delete',
    summary: 'Delete a status from a project.',
    effect: 'destructive',
    routing: 'project',
  })
  async deleteStatus(@Param('id') id: string): Promise<void> {
    logger.info({ id }, 'DELETE /api/statuses/:id');
    // The delete is a no-op for an unknown id; this read answers 404.
    await this.storage.getStatus(id);
    await this.storage.deleteStatus(id);
  }

  @Post('reorder')
  @ApiContract({
    id: 'statuses.reorder',
    summary: 'Set the project status order from a list of status IDs.',
    effect: 'write',
    routing: 'project',
    body: z.object({ projectId: z.string(), statusIds: z.array(z.string()) }),
  })
  async reorderStatuses(@Body() body: { projectId: string; statusIds: string[] }) {
    logger.info({ projectId: body.projectId }, 'POST /api/statuses/reorder');
    // Admit the project and every status owner before the first status-position write.
    this.gate.assertWritable(body.projectId);
    for (const statusId of body.statusIds) {
      await this.assertStatusWritable(statusId);
    }

    // Update positions sequentially to avoid unique constraint conflicts
    // First pass: set all to temporary high positions
    for (let i = 0; i < body.statusIds.length; i++) {
      await this.storage.updateStatus(body.statusIds[i], { position: 1000 + i });
    }

    // Second pass: set them to their final positions
    for (let i = 0; i < body.statusIds.length; i++) {
      await this.storage.updateStatus(body.statusIds[i], { position: i });
    }

    return { success: true };
  }

  private async assertStatusWritable(id: string): Promise<void> {
    this.gate.assertWritable((await this.storage.getStatus(id)).projectId);
  }
}
