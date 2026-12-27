import { TrackQuerySchema, trackScopeFromQuery } from '../../storage/models/track-query';
import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Body,
  Query,
  BadRequestException,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ValidationError } from '../../../common/errors/error-types';
import { ApiContract } from '../../../common/http/api-contract';
import {
  ListResult,
  ListOptions,
  type SubEpicStatusCounts,
} from '../../storage/interfaces/storage.interface';
import {
  EPIC_KINDS,
  type Epic,
  INTEGRATION_PROVIDER_IDS,
  UPDATABLE_EPIC_KINDS,
} from '../../storage/models/domain.models';
import { z } from 'zod';
import { createLogger } from '../../../common/logging/logger';
import { EpicsService, type EpicRead } from '../services/epics.service';
import { SkillsRequiredInputSchema } from '../../skills/dtos/skill.dto';
import { IntegrationAdmissionGuard } from '../../../common/guards/integration-admission.guard';
import { normalizeExternalTaskSourceUrl } from '../../external-integrations/models/external-task-source';
import type {
  ExternalTaskImportResponse,
  ExternalTaskSourceSummary,
} from '../../external-integrations/models/external-provider.models';
import {
  EpicRelationsService,
  type EpicRelationBatchSummaryDto,
  type EpicRelationCandidateDto,
  type EpicRelationDto,
} from '../services/epic-relations.service';
import { RelationConfirmationSchema } from '../models/epic-relations.models';

const logger = createLogger('EpicsController');

const SubEpicCountsBatchSchema = z.object({
  projectId: z.string().min(1),
  parentIds: z
    .array(z.string().min(1))
    .min(1)
    .max(1000)
    .refine((ids) => new Set(ids).size === ids.length, 'Parent IDs must be unique'),
});

const EpicUuidSchema = z.string().uuid();
const EpicRelationTypeSchema = z.enum(['related', 'blocks', 'blocked_by']);

const DeleteEpicQuerySchema = z.object({
  expectedParentId: EpicUuidSchema.optional().describe(
    'Delete only while the epic is a child of this parent. Otherwise the answer is 409.',
  ),
});

const CreateEpicSchema = z.object({
  kind: z.enum(EPIC_KINDS).optional(),
  relation: z
    .object({ relatedEpicId: EpicUuidSchema, relation: EpicRelationTypeSchema })
    .strict()
    .optional(),
  projectId: z.string(),
  trackId: z.string().uuid().optional(),
  title: z.string().min(1),
  description: z.string().nullable().optional(),
  statusId: z.string().optional(),
  data: z.record(z.unknown()).nullable().optional(),
  skillsRequired: SkillsRequiredInputSchema.nullable().optional(),
  tags: z.array(z.string()).optional(),
  parentId: z.string().nullable().optional(),
  agentId: z.string().nullable().optional(),
});

const UpdateEpicSchema = z.object({
  kind: z.enum(UPDATABLE_EPIC_KINDS).optional(),
  title: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
  statusId: z.string().optional(),
  data: z.record(z.unknown()).nullable().optional(),
  skillsRequired: SkillsRequiredInputSchema.nullable().optional(),
  tags: z.array(z.string()).optional(),
  parentId: z.string().nullable().optional(),
  // Promotes before the kind is validated, in the same versioned write.
  clearParent: z.boolean().optional(),
  agentId: z.string().nullable().optional(),
  version: z.number().optional(),
});

const BulkUpdateEntrySchema = z.object({
  id: z.string(),
  statusId: z.string().optional(),
  agentId: z.string().nullable().optional(),
  version: z.number(),
});

const BulkUpdateSchema = z.union([
  z.object({
    parentId: z.string().nullable().optional(),
    // Stripping a malformed destination would turn a transfer into ordinary edits.
    targetTrackId: z.never().optional(),
    updates: z.array(BulkUpdateEntrySchema).min(1),
  }),
  z.object({
    parentId: z.string().min(1),
    targetTrackId: z.string().uuid().nullable(),
    updates: z
      .array(
        BulkUpdateEntrySchema.extend({
          id: z.string().min(1),
          version: z.number().int(),
          agentId: z.string().uuid().nullable(),
        }),
      )
      .min(1),
  }),
]);
export type BulkUpdateEpicsPayload = z.infer<typeof BulkUpdateSchema>;

const ExternalProviderSchema = z.enum(INTEGRATION_PROVIDER_IDS);
const SetEpicRelationSchema = z
  .object({
    type: EpicRelationTypeSchema,
    confirmation: RelationConfirmationSchema.optional(),
  })
  .strict();
const RelationCandidatesQuerySchema = z
  .object({
    q: z.string().trim().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    offset: z.coerce.number().int().min(0).optional(),
  })
  .strict();
const RelationsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    offset: z.coerce.number().int().min(0).optional(),
  })
  .strict();
// Query values arrive as text. The handlers coerce and validate pagination after dispatch.
const relationPaginationWireQuery = {
  limit: z.union([z.string(), RelationsQuerySchema.shape.limit.unwrap()]).optional(),
  offset: z.union([z.string(), RelationsQuerySchema.shape.offset.unwrap()]).optional(),
};
const RelationsWireQuerySchema = RelationsQuerySchema.extend(relationPaginationWireQuery);
const RelationCandidatesWireQuerySchema = RelationCandidatesQuerySchema.extend(
  relationPaginationWireQuery,
);
const RelationBatchSchema = z
  .object({
    epicIds: z.array(z.string().uuid()).min(1).max(1_000),
  })
  .strict();
// 1,000 UUIDs do not belong in a URL; this bounded batch read matches the
// existing project batch-route pattern. The limit stays below SQLite's
// bind-variable ceiling, so one IN query needs no chunking.
const ExternalSourcesBatchSchema = z
  .object({
    epicIds: z.array(z.string().uuid()).min(1).max(1_000),
  })
  .strict();
const ImportExternalTaskSchema = z
  .object({
    projectId: z.string().uuid(),
    statusId: z.string().uuid(),
    agentId: z.null(),
    title: z.string().trim().min(1).max(1_000),
    description: z.string().max(65_536).nullable(),
    remote: z
      .object({
        provider: ExternalProviderSchema,
        scopeKey: z.string().trim().min(1).max(256),
        taskId: z.string().trim().min(1).max(256),
        remoteKey: z.string().trim().min(1).max(256),
        title: z.string().trim().min(1).max(1_000),
        description: z.string().max(65_536).nullable(),
        webUrl: z.string().url().max(2_048),
        workAreaId: z.string().trim().min(1).max(256),
        workAreaName: z.string().trim().min(1).max(1_000),
        statusName: z.string().trim().min(1).max(256),
      })
      .strict(),
  })
  .strict()
  .superRefine((value, context) => {
    if (!normalizeExternalTaskSourceUrl(value.remote.provider, value.remote.webUrl)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['remote', 'webUrl'],
        message: 'Remote task URL is not allowed for this provider.',
      });
    }
  });

@Controller('api/epics')
export class EpicsController {
  constructor(
    private readonly epicsService: EpicsService,
    private readonly epicRelations: EpicRelationsService,
  ) {}

  @Get()
  @ApiContract({
    id: 'epics.list',
    summary: 'List epics by project, parent epic, or status.',
    effect: 'read',
    routing: 'project',
    query: z.object({
      projectId: z.string().optional(),
      statusId: z.string().optional(),
      parentId: z.string().optional(),
      limit: z.string().optional(),
      offset: z.string().optional(),
      type: z.string().optional(),
      q: z.string().optional(),
      track: TrackQuerySchema,
      parentOnly: z
        .enum(['true', 'false'])
        .describe('With projectId: true leaves out sub-epics.')
        .optional(),
    }),
  })
  async listEpics(
    @Query('projectId') projectId?: string,
    @Query('statusId') statusId?: string,
    @Query('parentId') parentId?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('type') type?: string,
    @Query('q') q?: string,
    @Query('track') track?: string,
    @Query('parentOnly') parentOnly?: string,
  ): Promise<ListResult<EpicRead>> {
    const trackFilter = track === undefined ? {} : { trackScope: trackScopeFromQuery(track) };
    logger.info({ projectId, statusId, parentId, limit, offset, type, q }, 'GET /api/epics');

    // parentId and statusId queries use pagination only (no search)
    if (parentId) {
      const options = this.parsePaginationOptions(limit, offset);
      return this.epicsService.listEpics({ parentId, options: { ...options, ...trackFilter } });
    }

    if (statusId) {
      const options = this.parsePaginationOptions(limit, offset);
      return this.epicsService.listEpics({ statusId, options: { ...options, ...trackFilter } });
    }

    if (!projectId) {
      throw new BadRequestException('Provide projectId, statusId, or parentId to list epics.');
    }

    // Project-level listing supports search query
    const options = this.parseEpicSearchOptions(limit, offset, q);
    const normalized = (type || 'active').toLowerCase();
    const allowed = new Set<string>(['active', 'archived', 'all']);
    const listType = (allowed.has(normalized) ? normalized : 'active') as
      | 'active'
      | 'archived'
      | 'all';
    return this.epicsService.listEpics({
      projectId,
      type: listType,
      options: { ...options, ...trackFilter, ...(parentOnly === 'true' && { parentOnly: true }) },
    });
  }

  @Get(':id/sub-epics')
  @ApiContract({
    id: 'epics.list-children',
    summary: 'List the immediate children of an epic.',
    effect: 'read',
    routing: 'project',
    query: z.object({ limit: z.string().optional(), offset: z.string().optional() }),
  })
  async listSubEpicsForEpic(
    @Param('id') id: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ): Promise<ListResult<Epic>> {
    logger.info({ id, limit, offset }, 'GET /api/epics/:id/sub-epics');
    const options = this.parsePaginationOptions(limit, offset);
    return this.epicsService.listSubEpics(id, options);
  }

  @Post('sub-epics/counts/batch')
  @HttpCode(HttpStatus.OK)
  @ApiContract({
    id: 'epics.count-children-by-status-batch',
    summary: 'Count direct children by status for each existing root in the project.',
    effect: 'read',
    routing: 'project',
    body: SubEpicCountsBatchSchema,
  })
  async countSubEpicsByStatusBatch(
    @Body() body: unknown,
  ): Promise<{ items: SubEpicStatusCounts[] }> {
    const { projectId, parentIds } = SubEpicCountsBatchSchema.parse(body);
    return { items: await this.epicsService.countSubEpicsByStatusBatch(projectId, parentIds) };
  }

  @Get(':id/sub-epics/counts')
  @ApiContract({
    id: 'epics.count-children-by-status',
    summary: 'Count the immediate children of an epic by status.',
    effect: 'read',
    routing: 'project',
  })
  async countSubEpicsByStatus(@Param('id') id: string): Promise<Record<string, number>> {
    logger.info({ id }, 'GET /api/epics/:id/sub-epics/counts');
    return this.epicsService.countSubEpicsByStatus(id);
  }

  @Get(':epicId/relations')
  @ApiContract({
    id: 'epics.list-relations',
    summary: 'List the relationships of an epic.',
    effect: 'read',
    routing: 'project',
    query: RelationsWireQuerySchema,
  })
  async listEpicRelations(
    @Param('epicId') epicId: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ): Promise<ListResult<EpicRelationDto>> {
    const resolvedEpicId = EpicUuidSchema.parse(epicId);
    const options = RelationsQuerySchema.parse({ limit, offset });
    logger.info({ epicId: resolvedEpicId, ...options }, 'GET /api/epics/:epicId/relations');
    return this.epicRelations.listRelations(resolvedEpicId, options);
  }

  @Get(':epicId/relation-candidates')
  @ApiContract({
    id: 'epics.list-relation-candidates',
    summary: 'Search for epics eligible for a new relation.',
    effect: 'read',
    routing: 'project',
    query: RelationCandidatesWireQuerySchema,
  })
  async listEpicRelationCandidates(
    @Param('epicId') epicId: string,
    @Query('q') q?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ): Promise<ListResult<EpicRelationCandidateDto>> {
    const resolvedEpicId = EpicUuidSchema.parse(epicId);
    const options = RelationCandidatesQuerySchema.parse({ q, limit, offset });
    logger.info({ epicId: resolvedEpicId }, 'GET /api/epics/:epicId/relation-candidates');
    return this.epicRelations.listCandidates(resolvedEpicId, options);
  }

  @Post('relations/batch')
  @ApiContract({
    id: 'epics.summarize-relations',
    summary: 'Get relation counts for a batch of epics.',
    effect: 'read',
    routing: 'project',
    body: RelationBatchSchema,
  })
  async summarizeEpicRelationsBatch(
    @Body() body: unknown,
  ): Promise<{ items: EpicRelationBatchSummaryDto[] }> {
    const { epicIds } = RelationBatchSchema.parse(body);
    logger.info({ epicCount: epicIds.length }, 'POST /api/epics/relations/batch');
    return { items: await this.epicRelations.summarizeBatch(epicIds) };
  }

  @Put(':epicId/relations/:relatedEpicId')
  @ApiContract({
    id: 'epics.set-relation',
    summary: 'Create or replace the relation between two epics.',
    effect: 'write',
    routing: 'project',
    body: SetEpicRelationSchema,
  })
  async setEpicRelation(
    @Param('epicId') epicId: string,
    @Param('relatedEpicId') relatedEpicId: string,
    @Body() body: unknown,
  ): Promise<EpicRelationDto> {
    const resolvedEpicId = EpicUuidSchema.parse(epicId);
    const resolvedRelatedEpicId = EpicUuidSchema.parse(relatedEpicId);
    const { type, confirmation } = SetEpicRelationSchema.parse(body);
    logger.info(
      { epicId: resolvedEpicId, relatedEpicId: resolvedRelatedEpicId },
      'PUT /api/epics/:epicId/relations/:relatedEpicId',
    );
    return this.epicRelations.setRelation(resolvedEpicId, resolvedRelatedEpicId, type, undefined, {
      confirmation,
    });
  }

  @Delete(':epicId/relations/:relatedEpicId')
  @ApiContract({
    id: 'epics.delete-relation',
    summary: 'Delete the relation between two epics.',
    effect: 'destructive',
    routing: 'project',
  })
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteEpicRelation(
    @Param('epicId') epicId: string,
    @Param('relatedEpicId') relatedEpicId: string,
  ): Promise<void> {
    const resolvedEpicId = EpicUuidSchema.parse(epicId);
    const resolvedRelatedEpicId = EpicUuidSchema.parse(relatedEpicId);
    logger.info(
      { epicId: resolvedEpicId, relatedEpicId: resolvedRelatedEpicId },
      'DELETE /api/epics/:epicId/relations/:relatedEpicId',
    );
    // Explicit pair deletion is intentionally unconfirmed: it is the remedy
    // for a blocked replacement on both the human and agent surfaces.
    await this.epicRelations.deleteRelation(resolvedEpicId, resolvedRelatedEpicId);
  }

  @Get(':id')
  @ApiContract({
    id: 'epics.get',
    summary: 'Get an epic by ID.',
    effect: 'read',
    routing: 'project',
  })
  async getEpic(@Param('id') id: string): Promise<EpicRead> {
    logger.info({ id }, 'GET /api/epics/:id');
    return this.epicsService.getEpicById(id);
  }

  @Post()
  @ApiContract({
    id: 'epics.create',
    summary: 'Create an epic in a project.',
    description:
      'Only root epics accept kind. A remediation requires a related link to a phase or general epic or one of its tasks.',
    effect: 'write',
    routing: 'project',
    body: CreateEpicSchema,
  })
  async createEpic(@Body() body: unknown): Promise<Epic> {
    logger.info('POST /api/epics');
    const { projectId, ...input } = CreateEpicSchema.parse(body);
    return this.epicsService.createEpicForProject(projectId, input);
  }

  @Post('import-external-task')
  @ApiContract({
    id: 'epics.import-external-task',
    summary: 'Create an epic linked to a remote task or return its existing epic.',
    effect: 'write',
    routing: 'home',
    body: ImportExternalTaskSchema,
  })
  @UseGuards(IntegrationAdmissionGuard)
  async importExternalTask(@Body() body: unknown): Promise<ExternalTaskImportResponse> {
    const input = ImportExternalTaskSchema.parse(body);
    const result = await this.epicsService.importExternalTask({
      projectId: input.projectId,
      statusId: input.statusId,
      title: input.title,
      description: input.description,
      remote: {
        ...input.remote,
        webUrl: normalizeExternalTaskSourceUrl(input.remote.provider, input.remote.webUrl)!,
      },
    });
    return {
      epic: { id: result.epic.id, projectId: result.epic.projectId },
      created: result.created,
    };
  }

  @Get(':id/external-sources')
  @ApiContract({
    id: 'epics.list-external-sources',
    summary: 'List the external task links for an epic.',
    effect: 'read',
    routing: 'home',
  })
  @UseGuards(IntegrationAdmissionGuard)
  async getExternalSources(
    @Param('id') id: string,
  ): Promise<{ items: ExternalTaskSourceSummary[] }> {
    await this.epicsService.getEpicById(id);
    const links = await this.epicsService.listExternalTaskSources(id);
    return { items: links };
  }

  @Delete(':id/external-sources/:linkId')
  @ApiContract({
    id: 'epics.unlink-external-source',
    summary: 'Remove an external task link from an epic.',
    effect: 'destructive',
    routing: 'home',
  })
  @UseGuards(IntegrationAdmissionGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async unlinkExternalSource(
    @Param('id') id: string,
    @Param('linkId') linkId: string,
  ): Promise<void> {
    logger.info({ id, linkId }, 'DELETE /api/epics/:id/external-sources/:linkId');
    await this.epicsService.unlinkExternalTaskSource(id, linkId);
  }

  @Post('external-sources/batch')
  @ApiContract({
    id: 'epics.list-external-sources-batch',
    summary: 'List external task links for a batch of epics.',
    effect: 'read',
    routing: 'home',
    body: ExternalSourcesBatchSchema,
  })
  @UseGuards(IntegrationAdmissionGuard)
  async getExternalSourcesBatch(
    @Body() body: unknown,
  ): Promise<{ items: Array<{ epicId: string } & ExternalTaskSourceSummary> }> {
    const parsed = ExternalSourcesBatchSchema.parse(body);
    // Missing and unlinked Epics are omitted; the batch itself never 404s.
    const items = await this.epicsService.listExternalTaskSourcesBatch(parsed.epicIds);
    return { items };
  }

  @Post('bulk-update')
  @ApiContract({
    id: 'epics.update-batch',
    summary: 'Update epic statuses and assignments or move a complete parent group.',
    description:
      'Omit targetTrackId for ordinary edits. To move a root and all direct children together, ' +
      'set targetTrackId to an active project track UUID or null for Main. Supply parentId and ' +
      'one update per epic including the root, with id, version, destination agentId or null, ' +
      'and optional statusId. On a 409 conflict, reload the group before retrying.',
    effect: 'write',
    routing: 'project',
    body: BulkUpdateSchema,
  })
  async bulkUpdateEpics(@Body() body: unknown): Promise<Epic[]> {
    logger.info('POST /api/epics/bulk-update');
    const parsed = BulkUpdateSchema.parse(body);
    if (parsed.targetTrackId !== undefined) {
      return this.epicsService.transferEpicGroup(parsed);
    }
    return this.epicsService.bulkUpdateEpics(parsed.updates, parsed.parentId ?? null);
  }

  @Put(':id')
  @ApiContract({
    id: 'epics.update',
    summary: 'Update an epic with optional version checking.',
    description:
      'A root epic can change between phase, backlog and general. Remediation kind is fixed at creation.',
    effect: 'write',
    routing: 'project',
    body: UpdateEpicSchema,
  })
  async updateEpic(@Param('id') id: string, @Body() body: unknown): Promise<Epic> {
    logger.info({ id }, 'PUT /api/epics/:id');
    const { version = 1, clearParent, ...rest } = UpdateEpicSchema.parse(body);
    if (clearParent && typeof rest.parentId === 'string') {
      throw new ValidationError('Specify either parentId or clearParent.');
    }
    return this.epicsService.updateEpic(
      id,
      clearParent ? { ...rest, parentId: null } : rest,
      version,
    );
  }

  @Delete(':id')
  @ApiContract({
    id: 'epics.delete',
    summary: 'Delete an epic and its descendants.',
    effect: 'destructive',
    routing: 'project',
    query: DeleteEpicQuerySchema,
  })
  async deleteEpic(@Param('id') id: string, @Query() query?: unknown): Promise<void> {
    logger.info({ id }, 'DELETE /api/epics/:id');
    const { expectedParentId } = DeleteEpicQuerySchema.parse(query ?? {});
    await this.epicsService.deleteEpic(id, undefined, expectedParentId);
  }

  /**
   * Parse pagination options (limit/offset) for basic list queries.
   * Used for sub-epic listing and status-filtered queries.
   */
  private parsePaginationOptions(limit?: string, offset?: string): ListOptions {
    const options: ListOptions = {};

    if (limit !== undefined) {
      const parsed = parseInt(limit, 10);
      if (!Number.isNaN(parsed)) {
        options.limit = parsed;
      }
    }

    if (offset !== undefined) {
      const parsed = parseInt(offset, 10);
      if (!Number.isNaN(parsed)) {
        options.offset = parsed;
      }
    }

    return options;
  }

  /**
   * Parse search options (limit/offset/q) for project-level epic listing.
   * Includes optional search query parameter for filtering by title or UUID prefix.
   */
  private parseEpicSearchOptions(
    limit?: string,
    offset?: string,
    q?: string,
  ): ListOptions & { q?: string } {
    const options: ListOptions & { q?: string } = this.parsePaginationOptions(limit, offset);

    if (q !== undefined && q.trim().length > 0) {
      options.q = q;
    }

    return options;
  }
}
