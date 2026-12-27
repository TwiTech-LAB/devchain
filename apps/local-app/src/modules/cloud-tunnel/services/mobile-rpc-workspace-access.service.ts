import { isE2eeVerified } from '@devchain/shared';
import { Inject, Injectable } from '@nestjs/common';
import { AppError, ForbiddenError, NotFoundError } from '../../../common/errors/error-types';
import { E2eeDeviceStoreService } from '../../e2ee/services/e2ee-device-store.service';
import { E2eeKeypairService } from '../../e2ee/services/e2ee-keypair.service';
import {
  PairedDeviceWorkspaceAccessService,
  canAccessWorkspace,
  canApproveOperatorHelpers,
} from '../../e2ee/services/paired-device-workspace-access.service';
import { DEFAULT_PROJECT_WORKSPACE_ID } from '../../storage/db/schema';
import {
  STORAGE_SERVICE,
  type StorageService,
  type ProjectStorage,
  type StatusStorage,
} from '../../storage/interfaces/storage.interface';
import {
  VaultRequestStore,
  vaultRequestNotPending,
} from '../../vault-requests/vault-request.store';
import { isSingleWorkspace } from '../../workspaces/services/workspace-mode-control';
import { WorkspaceModeCoordinatorService } from '../../workspaces/services/workspace-mode-coordinator.service';
import type { MobileRpcMethod } from './mobile-rpc-contract.generated';
import type { RpcCryptoContext } from './tunnel-rpc-crypto.service';
import { ViewportStreamerService } from './viewport-streamer.service';

type WorkspaceBearingMobileRpcMethod = Exclude<
  MobileRpcMethod,
  | 'e2ee.adoptDeviceKey'
  | 'e2ee.revokeDeviceKey'
  | 'e2ee.bindNotificationRoutingIdentity'
  | 'e2ee.listVmKeys'
>;

export type MobileRpcWorkspaceScope =
  | 'authorized-workspaces'
  | 'authorized-projects'
  | 'projectId'
  | 'parentId'
  | 'statusId-or-projectId'
  | 'epicId'
  | 'subscriptionId'
  | 'vaultRequestId'
  | 'operator-helpers';

export const MOBILE_RPC_WORKSPACE_SCOPES = {
  'board.listWorkspaces': 'authorized-workspaces',
  'board.listProjects': 'authorized-projects',
  'board.listTracks': 'projectId',
  'board.getTrackDetails': 'projectId',
  'board.createTrack': 'projectId',
  'board.mergeTrack': 'projectId',
  'board.sendTrackConflictBrief': 'projectId',
  'board.removeTrack': 'projectId',
  'board.getTrackOperation': 'projectId',
  'board.listStatuses': 'projectId',
  'board.listParentEpics': 'projectId',
  'board.listParentChildren': 'parentId',
  'board.listEpicsByStatus': 'statusId-or-projectId',
  'board.listParentEpicsByStatus': 'projectId',
  'board.getEpicDetail': 'epicId',
  'board.updateEpicAssignment': 'projectId',
  'board.listEpicComments': 'projectId',
  'board.addEpicComment': 'projectId',
  'board.deleteEpicComment': 'projectId',
  'chat.listAgents': 'projectId',
  'chat.listTeams': 'projectId',
  'chat.getProviderUsage': 'projectId',
  'chat.listProfiles': 'projectId',
  'chat.listProfileConfigs': 'projectId',
  'chat.createTeamAgent': 'projectId',
  'chat.createIndependentAgent': 'projectId',
  'chat.deleteAgent': 'projectId',
  'chat.setAgentDisabled': 'projectId',
  'chat.getAgentOverrides': 'projectId',
  'chat.setAgentOverrides': 'projectId',
  'chat.getTranscriptSummary': 'projectId',
  'chat.getTranscriptChunks': 'projectId',
  'chat.getTranscriptTail': 'projectId',
  'chat.listCustomPrompts': 'projectId',
  'chat.getCustomPrompt': 'projectId',
  'chat.sendMessage': 'projectId',
  'chat.getPendingMessages': 'projectId',
  'chat.launchAgent': 'projectId',
  'chat.restartAgent': 'projectId',
  'chat.restoreSession': 'projectId',
  'chat.terminateSession': 'projectId',
  'chat.getOperationStatus': 'projectId',
  'chat.getAgentStatus': 'projectId',
  'chat.listPendingAskQuestions': 'projectId',
  'chat.replyToAskQuestion': 'projectId',
  'chat.listLiveQuestions': 'projectId',
  'chat.getLiveQuestion': 'projectId',
  'chat.markQuestionRead': 'projectId',
  'chat.applyQuestionAction': 'projectId',
  'chat.listSessions': 'projectId',
  'chat.deleteSessionRecord': 'projectId',
  'chat.renameSession': 'projectId',
  'terminal.viewport.subscribe': 'projectId',
  'terminal.viewport.unsubscribe': 'subscriptionId',
  'terminal.sendKey': 'projectId',
  'vault.listRequests': 'authorized-workspaces',
  'vault.listRequestCandidates': 'vaultRequestId',
  'vault.fulfillRequest': 'vaultRequestId',
  'vault.denyRequest': 'vaultRequestId',
  'vault.approveUse': 'vaultRequestId',
  'operator.createHelperOffer': 'operator-helpers',
  'operator.listHelperRequests': 'operator-helpers',
  'operator.approveHelper': 'operator-helpers',
  'operator.denyHelper': 'operator-helpers',
  'operator.listHelpers': 'operator-helpers',
  'operator.revokeHelper': 'operator-helpers',
} as const satisfies Record<WorkspaceBearingMobileRpcMethod, MobileRpcWorkspaceScope>;

export interface MobileRpcWorkspaceAuthorization {
  readonly allowedWorkspaceIds: ReadonlySet<string> | null;
  readonly projectListWorkspaceId?: string;
  readonly projectWorkspaceId?: string;
}

const UNRESTRICTED_AUTHORIZATION: MobileRpcWorkspaceAuthorization = {
  allowedWorkspaceIds: null,
};

@Injectable()
export class MobileRpcWorkspaceAccessService {
  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: ProjectStorage & StatusStorage & Pick<StorageService, 'getEpic'>,
    private readonly workspaceMode: WorkspaceModeCoordinatorService,
    private readonly deviceAccess: PairedDeviceWorkspaceAccessService,
    private readonly keypair: E2eeKeypairService,
    private readonly viewportStreamer: ViewportStreamerService,
    private readonly vaultRequests: VaultRequestStore,
    private readonly devices: E2eeDeviceStoreService,
  ) {}

  async authorize(
    method: MobileRpcMethod,
    params: Record<string, unknown>,
    cryptoCtx?: RpcCryptoContext,
  ): Promise<MobileRpcWorkspaceAuthorization> {
    if (
      method === 'e2ee.adoptDeviceKey' ||
      method === 'e2ee.revokeDeviceKey' ||
      method === 'e2ee.bindNotificationRoutingIdentity' ||
      method === 'e2ee.listVmKeys'
    ) {
      return UNRESTRICTED_AUTHORIZATION;
    }

    const mode = await this.workspaceMode.getSnapshot();
    const scope = MOBILE_RPC_WORKSPACE_SCOPES[method];

    if (scope === 'operator-helpers') {
      const kid = cryptoCtx?.senderKid;
      if (!kid) return this.rejectMissingSender();
      const device = this.devices.get(kid);
      if (!device) throw this.devicePairingRequired();
      if (canApproveOperatorHelpers(device, mode)) return UNRESTRICTED_AUTHORIZATION;
      if (!isE2eeVerified(device)) {
        throw new AppError(
          'Verify this phone on the PC before managing helpers.',
          'OPERATOR_HELPER_VERIFICATION_REQUIRED',
          403,
        );
      }
      throw new AppError(
        'Turn on “Can approve helpers” for this phone in Paired devices on the PC.',
        'OPERATOR_HELPER_PERMISSION_REQUIRED',
        403,
      );
    }

    const projectListWorkspaceId =
      scope === 'authorized-projects'
        ? ((params['workspaceId'] as string | undefined) ?? DEFAULT_PROJECT_WORKSPACE_ID)
        : undefined;

    if (isSingleWorkspace(mode)) {
      return projectListWorkspaceId
        ? { ...UNRESTRICTED_AUTHORIZATION, projectListWorkspaceId }
        : UNRESTRICTED_AUTHORIZATION;
    }

    const allowedWorkspaceIds = await this.resolveAuthenticatedWorkspaceIds(cryptoCtx);
    if (scope === 'authorized-workspaces') return { allowedWorkspaceIds };
    if (scope === 'vaultRequestId') {
      await this.assertVaultRequestAnswerable(params['requestId'] as string, allowedWorkspaceIds);
      return { allowedWorkspaceIds };
    }
    if (scope === 'authorized-projects') {
      this.assertWorkspaceAllowed(projectListWorkspaceId!, allowedWorkspaceIds);
      return { allowedWorkspaceIds, projectListWorkspaceId };
    }

    const projectId = await this.resolveProjectId(scope, params);
    const workspaceId = await this.resolveCurrentProjectWorkspace(projectId);
    this.assertWorkspaceAllowed(workspaceId, allowedWorkspaceIds);
    return { allowedWorkspaceIds, projectWorkspaceId: workspaceId };
  }

  /** Reuse the resolved workspace, but never a grant read before the last await. */
  assertQuestionWrite(kid: string, authorization: MobileRpcWorkspaceAuthorization): void {
    if (authorization.allowedWorkspaceIds === null) return;
    const workspaceId = authorization.projectWorkspaceId;
    if (!workspaceId || !canAccessWorkspace(this.deviceAccess.getAccess(kid), workspaceId))
      throw this.accessDenied();
  }

  private async resolveAuthenticatedWorkspaceIds(
    cryptoCtx?: RpcCryptoContext,
  ): Promise<ReadonlySet<string>> {
    if (!cryptoCtx?.senderKid) return this.rejectMissingSender();

    try {
      return new Set(this.deviceAccess.getAccess(cryptoCtx.senderKid).workspaceIds);
    } catch (error) {
      if (error instanceof NotFoundError) throw this.devicePairingRequired();
      throw error;
    }
  }

  private async rejectMissingSender(): Promise<never> {
    try {
      await this.keypair.exportPublic();
    } catch {
      throw new AppError(
        'Workspace access requires desktop end-to-end encryption, but encryption is unavailable.',
        'WORKSPACE_E2EE_UNAVAILABLE',
        503,
      );
    }
    throw this.devicePairingRequired();
  }

  private devicePairingRequired(): AppError {
    return new AppError(
      'Update and re-pair this phone before using multi-workspace features.',
      'WORKSPACE_DEVICE_PAIRING_REQUIRED',
      409,
    );
  }

  /**
   * An answer to a Vault request that ended, never existed, or waits in a workspace the
   * device may not use gets the store's own 409 `VAULT_REQUEST_NOT_PENDING`: the phone
   * shows "already answered" and never the workspace-revocation pair, and a foreign id
   * cannot be told from an unknown one. Only a pending request of an allowed workspace
   * reaches the handler. Matrix: docs/vault.md#from-the-phone.
   */
  private async assertVaultRequestAnswerable(
    requestId: string,
    allowedWorkspaceIds: ReadonlySet<string>,
  ): Promise<void> {
    const request = this.vaultRequests.get(requestId);
    const workspaceId = request
      ? await this.storage.getProject(request.projectId).then(
          (project) => project.workspaceId,
          (error: unknown) => {
            if (error instanceof NotFoundError) return null;
            throw error;
          },
        )
      : null;
    if (
      !workspaceId ||
      !canAccessWorkspace({ workspaceIds: [...allowedWorkspaceIds] }, workspaceId)
    ) {
      throw vaultRequestNotPending();
    }
  }

  private async resolveProjectId(
    scope: Exclude<
      MobileRpcWorkspaceScope,
      'authorized-workspaces' | 'authorized-projects' | 'vaultRequestId' | 'operator-helpers'
    >,
    params: Record<string, unknown>,
  ): Promise<string> {
    try {
      switch (scope) {
        case 'projectId':
          return params['projectId'] as string;
        case 'parentId':
          return (await this.storage.getEpic(params['parentId'] as string)).projectId;
        case 'statusId-or-projectId':
          return typeof params['projectId'] === 'string'
            ? params['projectId']
            : (await this.storage.getStatus(params['statusId'] as string)).projectId;
        case 'epicId':
          return (await this.storage.getEpic(params['epicId'] as string)).projectId;
        case 'subscriptionId': {
          const projectId = await this.viewportStreamer.resolveSubscriptionProjectId(
            params['subscriptionId'] as string,
          );
          if (!projectId) throw new NotFoundError('Viewport subscription');
          return projectId;
        }
      }
    } catch (error) {
      if (error instanceof NotFoundError) throw this.accessDenied();
      throw error;
    }
  }

  private async resolveCurrentProjectWorkspace(projectId: string): Promise<string> {
    try {
      return (await this.storage.getProject(projectId)).workspaceId;
    } catch (error) {
      if (error instanceof NotFoundError) throw this.accessDenied();
      throw error;
    }
  }

  private assertWorkspaceAllowed(
    workspaceId: string,
    allowedWorkspaceIds: ReadonlySet<string>,
  ): void {
    // Same predicate the notification recipient resolver uses — one access model.
    if (!canAccessWorkspace({ workspaceIds: [...allowedWorkspaceIds] }, workspaceId)) {
      throw this.accessDenied();
    }
  }

  private accessDenied(): ForbiddenError {
    return new ForbiddenError('Workspace access denied');
  }
}
