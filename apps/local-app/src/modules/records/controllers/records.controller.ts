import { Controller, Get, Param, Query, Inject, BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import { ApiContract } from '../../../common/http/api-contract';
import { RecordStorage, STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { EpicRecord } from '../../storage/models/domain.models';
import { createLogger } from '../../../common/logging/logger';

const logger = createLogger('RecordsController');

@Controller('api/records')
export class RecordsController {
  constructor(@Inject(STORAGE_SERVICE) private readonly storage: RecordStorage) {}

  @Get()
  @ApiContract({
    id: 'records.list',
    summary: 'List records for an epic with optional type and tag filters.',
    effect: 'read',
    routing: 'project',
    query: z.object({
      epicId: z.string().min(1),
      type: z.string().optional(),
      tags: z.string().optional(),
      limit: z.string().optional(),
      offset: z.string().optional(),
    }),
  })
  async listRecords(
    @Query('epicId') epicId: string,
    @Query('type') type?: string,
    @Query('tags') tags?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    logger.info({ epicId, type, tags, limit, offset }, 'GET /api/records');
    if (!epicId) {
      throw new BadRequestException('epicId query parameter required');
    }

    const options: {
      limit?: number;
      offset?: number;
    } = {};

    if (limit) {
      options.limit = parseInt(limit, 10);
    }
    if (offset) {
      options.offset = parseInt(offset, 10);
    }

    // Get all records for the epic
    const result = await this.storage.listRecords(epicId, options);

    // Apply filters
    let filtered = result.items;

    if (type) {
      filtered = filtered.filter((r) => r.type === type);
    }

    if (tags) {
      const tagArray = tags.split(',').map((t) => t.trim());
      filtered = filtered.filter((r) => {
        return tagArray.every((tag) => r.tags.includes(tag));
      });
    }

    return {
      items: filtered,
      total: filtered.length,
      limit: result.limit,
      offset: result.offset,
    };
  }

  @Get(':id')
  @ApiContract({
    id: 'records.get',
    summary: 'Get an epic record by ID.',
    effect: 'read',
    routing: 'project',
  })
  async getRecord(@Param('id') id: string): Promise<EpicRecord> {
    logger.info({ id }, 'GET /api/records/:id');
    return this.storage.getRecord(id);
  }
}
