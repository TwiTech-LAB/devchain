import { UpdateHostSchema } from './remote-operation.dto';
import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  ApiContract,
  ApiExcluded,
  type ApiContractInput,
  type ApiEffect,
} from '../../../common/http/api-contract';
import { z } from 'zod';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { createLogger } from '../../../common/logging/logger';
import type { RemoteOperation } from '../../storage/models/domain.models';
import {
  UpdateLoginsSchema,
  AttachProjectSchema,
  ClaimRemoteSchema,
  DetachProjectSchema,
  DisconnectAllSchema,
  CancelRemoteOperationSchema,
  RetryRemoteOperationSchema,
  ListRemoteOperationsQuerySchema,
  RemoteOperationIdSchema,
  ForceSyncProjectSchema,
} from './remote-operation.dto';
import { RemoteOperationsService } from './remote-operations.service';
import { GitOwnerStatusQuerySchema, type GitOwnerStatus } from './git-owner.dto';
import {
  remoteOperationSecretPaths,
  sshCredentialRequestPaths,
  vmAccessRequestPaths,
} from './remote-operation-api-contract';

const logger = createLogger('RemoteOperationsController');

const RemoteIdSchema = z.string().uuid();
const ListRemoteOperationsWireQuerySchema = ListRemoteOperationsQuerySchema.extend({
  limit: z.union([z.string(), ListRemoteOperationsQuerySchema.shape.limit.unwrap()]).optional(),
});

function disconnectEffect({ body }: ApiContractInput): ApiEffect {
  return body !== null && typeof body === 'object' && 'force' in body && body.force === true
    ? 'destructive'
    : 'write';
}

/**
 * Project and VM operations run in the background; progress
 * arrives on `remote-operations`.
 */
@Controller('api/remotes')
@ApiTags('Remote operations')
export class RemoteOperationsController {
  constructor(private readonly operations: RemoteOperationsService) {}

  /** Claims an unclaimed host VM, by its address or as an existing remote. */
  @Post('claim')
  @ApiContract({
    id: 'remotes.claim',
    summary: 'Start claiming a VM for home and return an operation ID.',
    effect: 'write',
    routing: 'home',
    description:
      'Poll remotes.get-operation with the returned operation ID. Choose provider logins and SSH access in the UI.',
    body: ClaimRemoteSchema,
    secrets: { request: vmAccessRequestPaths },
  })
  @HttpCode(202)
  claim(@Body() body: unknown): Promise<RemoteOperation> {
    const data = ClaimRemoteSchema.parse(body);
    logger.info(
      { remoteId: data.remoteId, providers: Object.keys(data.providerAuth) },
      'POST /api/remotes/claim',
    );
    return this.operations.claim(data);
  }

  @Post(':id/update')
  @ApiContract({
    id: 'remotes.update-host',
    summary: 'Start updating a VM to the DevChain version on home and return an operation ID.',
    effect: 'write',
    routing: 'home',
    description: 'Poll remotes.get-operation with the returned operation ID.',
    body: UpdateHostSchema.nullable(),
  })
  @HttpCode(202)
  updateHost(@Param('id') id: string, @Body() body?: unknown): Promise<RemoteOperation> {
    const remoteId = RemoteIdSchema.parse(id);
    logger.info({ remoteId }, 'POST /api/remotes/:id/update');
    return this.operations.updateHost(remoteId, UpdateHostSchema.parse(body ?? {}).installDocker);
  }

  @Post(':id/logins')
  @ApiExcluded({
    reason: 'human-only',
    note: 'A person chooses which stored provider credentials the VM receives.',
  })
  @HttpCode(202)
  updateLogins(@Param('id') id: string, @Body() body: unknown): Promise<RemoteOperation> {
    return this.operations.updateLogins(RemoteIdSchema.parse(id), UpdateLoginsSchema.parse(body));
  }

  @Post(':id/attach')
  @ApiContract({
    id: 'remotes.attach',
    summary: 'Start connecting a project to a VM and return an operation ID.',
    effect: 'write',
    routing: 'home',
    description: 'Poll remotes.get-operation with the returned operation ID.',
    body: AttachProjectSchema,
  })
  @HttpCode(202)
  attach(@Param('id') id: string, @Body() body: unknown): Promise<RemoteOperation> {
    const remoteId = RemoteIdSchema.parse(id);
    const { projectId, docker } = AttachProjectSchema.parse(body);
    logger.info(
      { remoteId, projectId, dockerItems: docker?.items.length ?? 0 },
      'POST /api/remotes/:id/attach',
    );
    return this.operations.attach(remoteId, projectId, docker);
  }

  @Post(':id/detach')
  @ApiContract({
    id: 'remotes.detach',
    summary: 'Start disconnecting a project from its VM and return an operation ID.',
    effect: disconnectEffect,
    routing: 'home',
    description:
      'Poll remotes.get-operation with the returned operation ID. A forced disconnect can lose VM changes and uses the destructive tool.',
    body: DetachProjectSchema,
  })
  @HttpCode(202)
  detach(@Param('id') id: string, @Body() body: unknown): Promise<RemoteOperation> {
    const remoteId = RemoteIdSchema.parse(id);
    const { projectId, force, dockerCopyBack } = DetachProjectSchema.parse(body);
    logger.info(
      { remoteId, projectId, force, dockerCopyBack: dockerCopyBack !== undefined },
      'POST /api/remotes/:id/detach',
    );
    return this.operations.detach(remoteId, projectId, force, dockerCopyBack);
  }

  @Post(':id/disconnect-all')
  @ApiContract({
    id: 'remotes.disconnect-all',
    summary: 'Start disconnecting the selected projects from a VM and return a batch operation ID.',
    effect: disconnectEffect,
    routing: 'home',
    description:
      'Poll remotes.get-operation with the returned batch operation ID. A forced disconnect can lose VM changes and uses the destructive tool.',
    body: DisconnectAllSchema,
  })
  @HttpCode(202)
  @ApiOperation({ summary: "Disconnect all of this PC's projects from one VM" })
  @ApiResponse({ status: 202, description: 'Persisted batch with separate Disconnect children' })
  @ApiResponse({ status: 400, description: 'Invalid remote or project choices' })
  @ApiResponse({ status: 409, description: 'A VM or host operation is already open' })
  disconnectAll(@Param('id') id: string, @Body() body: unknown): Promise<RemoteOperation> {
    return this.operations.disconnectAll(RemoteIdSchema.parse(id), DisconnectAllSchema.parse(body));
  }

  @Post(':id/force-sync')
  @ApiContract({
    id: 'remotes.force-sync',
    summary: 'Start rebuilding file sync from the selected side and return an operation ID.',
    effect: 'destructive',
    routing: 'home',
    description:
      'The other side can have files replaced or deleted. Poll remotes.get-operation with the returned operation ID.',
    body: ForceSyncProjectSchema,
  })
  @HttpCode(202)
  @ApiOperation({ summary: "Rebuild project file sync from this PC's or the VM's files" })
  @ApiResponse({ status: 202, description: 'Persisted force sync operation' })
  @ApiResponse({ status: 400, description: 'Invalid remote, project or source' })
  @ApiResponse({
    status: 409,
    description: 'Force sync is unavailable or another operation is open',
  })
  forceSync(@Param('id') id: string, @Body() body: unknown): Promise<RemoteOperation> {
    const { projectId, source } = ForceSyncProjectSchema.parse(body);
    return this.operations.forceSync(RemoteIdSchema.parse(id), projectId, source);
  }

  @Get('git-owner')
  @ApiContract({
    id: 'remotes.get-git-owner',
    summary: 'Read the project Git owner, generation, checkpoint, and in-flight writes.',
    effect: 'read',
    routing: 'home',
    query: GitOwnerStatusQuerySchema,
  })
  @ApiOperation({ summary: 'Read the Git owner, generation, in-flight writes and checkpoint' })
  @ApiResponse({ status: 200, description: 'Git coordinator status for the project' })
  gitOwnerStatus(@Query() query: unknown): Promise<GitOwnerStatus> {
    return this.operations.gitOwnerStatus(GitOwnerStatusQuerySchema.parse(query).projectId);
  }

  @Get('operations')
  @ApiContract({
    id: 'remotes.list-operations',
    summary:
      'List remote operations and batch children with optional project, state, and limit filters.',
    effect: 'read',
    routing: 'home',
    query: ListRemoteOperationsWireQuerySchema,
    secrets: {
      response: [
        ...remoteOperationSecretPaths.map((path) => `items[].${path}`),
        ...remoteOperationSecretPaths.map((path) => `items[].children[].${path}`),
      ],
    },
  })
  async list(@Query() query: unknown): Promise<{ items: RemoteOperation[] }> {
    const filter = ListRemoteOperationsQuerySchema.parse(query);
    return { items: await this.operations.list(filter) };
  }

  @Get('operations/:operationId')
  @ApiContract({
    id: 'remotes.get-operation',
    summary: 'Read a remote operation by ID, including its state and step progress.',
    effect: 'read',
    routing: 'home',
    secrets: { response: remoteOperationSecretPaths },
  })
  get(@Param('operationId') operationId: string): Promise<RemoteOperation> {
    return this.operations.get(RemoteOperationIdSchema.parse(operationId));
  }

  @Post('operations/:operationId/retry')
  @ApiContract({
    id: 'remotes.retry-operation',
    summary: 'Resume a failed remote operation and return its operation ID.',
    effect: 'destructive',
    routing: 'home',
    description:
      'Inspect the operation with remotes.get-operation before retrying. A retry can resume a reset, destroy, forced disconnect, or file overwrite. If the operation asks for credentials again, a person must supply them in the DevChain UI. Poll remotes.get-operation with the returned operation ID.',
    body: RetryRemoteOperationSchema.nullable(),
    secrets: {
      // `saveAsNewLogins` can store the login of another person, so a person must read the warning.
      request: [...sshCredentialRequestPaths, 'ssh.keyName', 'providerAuth', 'vm.saveAsNewLogins'],
      response: remoteOperationSecretPaths,
    },
  })
  @HttpCode(202)
  retry(
    @Param('operationId') operationId: string,
    @Body() body: unknown,
  ): Promise<RemoteOperation> {
    const id = RemoteOperationIdSchema.parse(operationId);
    const { providerAuth, ssh, vm } = RetryRemoteOperationSchema.parse(body ?? {});
    logger.info({ operationId: id }, 'POST /api/remotes/operations/:id/retry');
    return this.operations.retry(id, providerAuth, ssh, vm);
  }

  @Post('operations/:operationId/cancel')
  @ApiContract({
    id: 'remotes.cancel-operation',
    summary: 'Cancel and roll back a running or failed remote operation by ID.',
    effect: 'destructive',
    routing: 'home',
    description:
      'If Cancel of a failed host installation asks for SSH credentials, a person must supply them in the DevChain UI.',
    body: CancelRemoteOperationSchema.nullable(),
    secrets: {
      request: [...sshCredentialRequestPaths, 'ssh.keyName'],
      // Cancelling an already-failed operation can surface the original rollback error at the root.
      response: [...remoteOperationSecretPaths, 'details.error.message', 'message'],
    },
  })
  @HttpCode(200)
  cancel(
    @Param('operationId') operationId: string,
    @Body() body?: unknown,
  ): Promise<RemoteOperation> {
    const id = RemoteOperationIdSchema.parse(operationId);
    const { ssh } = CancelRemoteOperationSchema.parse(body ?? {});
    logger.info({ operationId: id }, 'POST /api/remotes/operations/:id/cancel');
    return this.operations.cancel(id, ssh);
  }
}
