import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { ValidationError } from '../../../common/errors/error-types';
import { ApiContract, ApiExcluded } from '../../../common/http/api-contract';
import { IntegrationAdmissionGuard } from '../../../common/guards/integration-admission.guard';
import { INTEGRATION_PROVIDER_IDS } from '../../storage/models/domain.models';
import {
  parseOrThrow as parseWithFallback,
  projectIdSchema,
  projectQuerySchema,
} from '../request-validation';
import {
  IntegrationConnectionsService,
  type IntegrationConnectionDirectory,
  type IntegrationConnectionState,
  type ReplaceConnectionInput,
} from './integration-connections.service';

const connectionIdSchema = z.string().uuid('connectionId must be a valid UUID.');
const tokenSchema = z.string().trim().min(1, 'API token is required.').max(4096);
const replaceConnectionSchema = z.discriminatedUnion('provider', [
  z
    .object({
      projectId: projectIdSchema,
      provider: z.literal('clickup'),
      token: tokenSchema,
      subtaskSyncEnabled: z.boolean().optional(),
      acknowledgeOrphanRisk: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      projectId: projectIdSchema,
      provider: z.literal('jira'),
      token: tokenSchema,
      siteUrl: z.string().trim().url('Enter a valid Jira site URL.').max(2048).optional(),
      email: z.string().trim().email('Enter a valid account email.').max(320).optional(),
      subtaskSyncEnabled: z.boolean().optional(),
      acknowledgeOrphanRisk: z.boolean().optional(),
    })
    .strict(),
]);
const providerSchema = z.enum(INTEGRATION_PROVIDER_IDS);
const syncSettingsSchema = z
  .object({ projectId: projectIdSchema, subtaskSyncEnabled: z.boolean() })
  .strict();
const disconnectQuerySchema = z
  .object({
    projectId: projectIdSchema,
    acknowledgeOrphanRisk: z
      .union([z.literal('true'), z.undefined()])
      .transform((value) => value === 'true'),
  })
  .strict();
const legacyAssignmentSchema = z.object({ projectId: projectIdSchema }).strict();
const legacyDisconnectQuerySchema = z
  .object({
    acknowledgeOrphanRisk: z
      .union([z.literal('true'), z.undefined()])
      .transform((value) => value === 'true'),
  })
  .strict();
function parseOrThrow<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, value: unknown): T {
  return parseWithFallback(schema, value, 'Invalid integration connection request.');
}

function parseReplacement(value: unknown): ReplaceConnectionInput {
  const parsed = parseOrThrow(replaceConnectionSchema, value);
  if (parsed.provider === 'jira') {
    if (parsed.siteUrl && !parsed.email) {
      throw new ValidationError('Account email is required when changing the Jira site URL.', {
        field: 'email',
      });
    }
    if (parsed.email && !parsed.siteUrl) {
      throw new ValidationError('Jira site URL is required when changing the account email.', {
        field: 'siteUrl',
      });
    }
  }
  return parsed;
}

@Controller('api/integrations/connections')
@UseGuards(IntegrationAdmissionGuard)
export class IntegrationConnectionsController {
  constructor(private readonly connections: IntegrationConnectionsService) {}

  @Get('directory')
  @ApiContract({
    id: 'integrations.get-connection-directory',
    summary:
      'List project connections and unassigned legacy connections with their current generation and sync state.',
    effect: 'read',
    routing: 'home',
  })
  listDirectory(): Promise<IntegrationConnectionDirectory> {
    return this.connections.listDirectory();
  }

  @Get()
  @ApiContract({
    id: 'integrations.list-connections',
    summary: "List a project's ClickUp and Jira connection states and current generations.",
    effect: 'read',
    routing: 'home',
    query: projectQuerySchema,
  })
  listConnections(@Query('projectId') projectId?: string): Promise<{
    items: IntegrationConnectionState[];
  }> {
    return this.connections.listConnections(parseOrThrow(projectIdSchema, projectId));
  }

  @Put()
  @ApiExcluded({
    reason: 'secret',
    note: 'Replaces a connection using a vendor API token supplied by a person.',
  })
  async replaceConnection(@Body() body: unknown): Promise<IntegrationConnectionState> {
    return this.connections.replaceConnection(parseReplacement(body));
  }

  @Post('legacy/:connectionId/assign')
  @ApiExcluded({
    reason: 'human-only',
    note: 'Assigning a legacy connection grants the selected project access to stored vendor credentials.',
  })
  async assignLegacyConnection(
    @Param('connectionId') connectionId: string,
    @Body() body: unknown,
  ): Promise<IntegrationConnectionState> {
    const parsed = parseOrThrow(legacyAssignmentSchema, body);
    return this.connections.assignLegacyConnection(
      parseOrThrow(connectionIdSchema, connectionId),
      parsed.projectId,
    );
  }

  @Delete('legacy/:connectionId')
  @ApiContract({
    id: 'integrations.disconnect-legacy',
    summary: 'Disconnect an unassigned legacy provider connection.',
    effect: 'destructive',
    routing: 'home',
    localOnly: true,
    query: legacyDisconnectQuerySchema,
  })
  async disconnectLegacyConnection(
    @Param('connectionId') connectionId: string,
    @Query() query: unknown,
  ): Promise<IntegrationConnectionState> {
    const parsed = parseOrThrow(legacyDisconnectQuerySchema, query);
    return this.connections.disconnectLegacyConnection(
      parseOrThrow(connectionIdSchema, connectionId),
      parsed.acknowledgeOrphanRisk,
    );
  }

  @Delete(':provider')
  @ApiContract({
    id: 'integrations.disconnect',
    summary: "Disconnect a project's ClickUp or Jira account.",
    effect: 'destructive',
    routing: 'home',
    localOnly: true,
    query: disconnectQuerySchema,
  })
  async disconnectConnection(
    @Param('provider') provider: string,
    @Query() query: unknown,
  ): Promise<IntegrationConnectionState> {
    const parsedQuery = parseOrThrow(disconnectQuerySchema, query);
    return this.connections.disconnectConnection(
      parsedQuery.projectId,
      parseOrThrow(providerSchema, provider),
      parsedQuery.acknowledgeOrphanRisk,
    );
  }

  @Patch(':provider/settings')
  @ApiContract({
    id: 'integrations.update-sync-settings',
    summary: 'Pause or resume managed subtask sync for the project connection.',
    effect: ({ body }) =>
      body !== null &&
      typeof body === 'object' &&
      'subtaskSyncEnabled' in body &&
      body.subtaskSyncEnabled === true
        ? 'destructive'
        : 'write',
    routing: 'home',
    body: syncSettingsSchema,
    description:
      'Resuming can reconcile pending removals and delete remote subtasks. Pausing uses the write tool.',
  })
  async updateSyncSettings(
    @Param('provider') provider: string,
    @Body() body: unknown,
  ): Promise<IntegrationConnectionState> {
    const parsed = parseOrThrow(syncSettingsSchema, body);
    return this.connections.updateSyncSettings(
      parsed.projectId,
      parseOrThrow(providerSchema, provider),
      { subtaskSyncEnabled: parsed.subtaskSyncEnabled },
    );
  }
}
