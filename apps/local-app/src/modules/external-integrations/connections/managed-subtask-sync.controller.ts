import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { ApiContract } from '../../../common/http/api-contract';
import { IntegrationAdmissionGuard } from '../../../common/guards/integration-admission.guard';
import { INTEGRATION_PROVIDER_IDS } from '../../storage/models/domain.models';
import { parseOrThrow, projectIdSchema, projectQuerySchema } from '../request-validation';
import {
  ManagedSubtaskSyncHealthService,
  type ManagedSubtaskSyncHealth,
} from '../subscribers/managed-subtask-sync-health.service';

const providerSchema = z.enum(INTEGRATION_PROVIDER_IDS);
const idSchema = z.string().uuid();
const emptyBodySchema = z.object({}).strict();

@Controller('api/integrations/connections')
@UseGuards(IntegrationAdmissionGuard)
export class ManagedSubtaskSyncController {
  constructor(private readonly sync: ManagedSubtaskSyncHealthService) {}

  @Get(':provider/sync-health')
  @ApiContract({
    id: 'integrations.get-sync-health',
    summary: 'Show sync health and actionable managed subtasks for a project connection.',
    effect: 'read',
    routing: 'home',
    query: projectQuerySchema,
  })
  getHealth(
    @Param('provider') provider: string,
    @Query('projectId') projectId: unknown,
  ): Promise<ManagedSubtaskSyncHealth> {
    return this.sync.getHealth(
      parseOrThrow(projectIdSchema, projectId, 'Invalid project id.'),
      parseOrThrow(providerSchema, provider, 'Invalid provider.'),
    );
  }

  @Get('legacy/:connectionId/sync-health')
  @ApiContract({
    id: 'integrations.get-legacy-sync-health',
    summary:
      'Show sync health and actionable managed subtasks for an unassigned legacy connection.',
    effect: 'read',
    routing: 'home',
  })
  getLegacyHealth(@Param('connectionId') connectionId: string): Promise<ManagedSubtaskSyncHealth> {
    return this.sync.getLegacyHealth(
      parseOrThrow(idSchema, connectionId, 'Invalid connection id.'),
    );
  }

  @Post('legacy/:connectionId/managed-subtasks/:id/verification')
  @ApiContract({
    id: 'integrations.verify-legacy-subtask',
    summary: 'Verify and reconcile a managed subtask on an unassigned legacy connection.',
    effect: 'destructive',
    routing: 'home',
    body: emptyBodySchema,
    description: 'Send an empty JSON object. Verification can complete a pending remote removal.',
  })
  verifyLegacy(
    @Param('connectionId') connectionId: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    parseOrThrow(emptyBodySchema, body, 'Verification request must be empty.');
    return this.sync.verifyLegacy(
      parseOrThrow(idSchema, connectionId, 'Invalid connection id.'),
      parseOrThrow(idSchema, id, 'Invalid managed subtask id.'),
    );
  }

  @Post('legacy/:connectionId/managed-subtasks/:id/retry')
  @ApiContract({
    id: 'integrations.retry-legacy-subtask',
    summary: 'Retry a managed subtask operation on an unassigned legacy connection.',
    effect: 'destructive',
    routing: 'home',
    body: emptyBodySchema,
    description: 'Send an empty JSON object. A retry can dispatch a pending remote removal.',
  })
  retryLegacy(
    @Param('connectionId') connectionId: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    parseOrThrow(emptyBodySchema, body, 'Retry request must be empty.');
    return this.sync.retryLegacy(
      parseOrThrow(idSchema, connectionId, 'Invalid connection id.'),
      parseOrThrow(idSchema, id, 'Invalid managed subtask id.'),
    );
  }

  @Post(':provider/managed-subtasks/:id/verification')
  @ApiContract({
    id: 'integrations.verify-subtask',
    summary: 'Verify and reconcile a managed subtask on a project connection.',
    effect: 'destructive',
    routing: 'home',
    query: projectQuerySchema,
    body: emptyBodySchema,
    description: 'Send an empty JSON object. Verification can complete a pending remote removal.',
  })
  verify(
    @Param('provider') provider: string,
    @Param('id') id: string,
    @Query('projectId') projectId: unknown,
    @Body() body: unknown,
  ) {
    parseOrThrow(emptyBodySchema, body, 'Verification request must be empty.');
    return this.sync.verify(
      parseOrThrow(projectIdSchema, projectId, 'Invalid project id.'),
      parseOrThrow(providerSchema, provider, 'Invalid provider.'),
      parseOrThrow(idSchema, id, 'Invalid managed subtask id.'),
    );
  }

  @Post(':provider/managed-subtasks/:id/retry')
  @ApiContract({
    id: 'integrations.retry-subtask',
    summary: 'Retry a managed subtask operation on a project connection.',
    effect: 'destructive',
    routing: 'home',
    query: projectQuerySchema,
    body: emptyBodySchema,
    description: 'Send an empty JSON object. A retry can dispatch a pending remote removal.',
  })
  retry(
    @Param('provider') provider: string,
    @Param('id') id: string,
    @Query('projectId') projectId: unknown,
    @Body() body: unknown,
  ) {
    parseOrThrow(emptyBodySchema, body, 'Retry request must be empty.');
    return this.sync.retry(
      parseOrThrow(projectIdSchema, projectId, 'Invalid project id.'),
      parseOrThrow(providerSchema, provider, 'Invalid provider.'),
      parseOrThrow(idSchema, id, 'Invalid managed subtask id.'),
    );
  }
}
