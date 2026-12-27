import { Inject, Injectable, Optional } from '@nestjs/common';
import { SharedFoldersLifecycle } from '../shared-folders/shared-folders.lifecycle';
import { ConflictError, NotFoundError } from '../../../common/errors/error-types';
import { createLogger } from '../../../common/logging/logger';
import { ProviderAuthWritebackService } from '../../provider-auth/provider-auth-writeback.service';
import { STORAGE_SERVICE, type RemoteStorage } from '../../storage/interfaces/storage.interface';
import type { RemoteOperation } from '../../storage/models/domain.models';
import { ProxmoxVmLifecycleService } from '../../vm-providers/proxmox-vm-lifecycle.service';
import { VmProvidersService } from '../../vm-providers/vm-providers.service';
import {
  confirmedVmGone,
  confirmedVmIdle,
  destroyGuardedVm,
  destroyGuardedVmid,
  olderAttemptDetails,
  settleEarlierRequest,
  type VmDestroyRecordDetails,
} from './guarded-vm-destroy';
import {
  assertLoginsSaved,
  assertUnreadVmStopped,
  loginCopies,
  removeSavedLogins,
  vmAnswered,
  type FinalLoginPullDetails,
} from './final-login-pull';
import { RemoteOperationStepRefusedError } from './remote-operation.errors';
import {
  RemoteSharedVmService,
  notifyForcedStep,
  type SharedVmOperationDetails,
} from '../services/remote-shared-vm.service';
import {
  stepRunning,
  stepStarted,
  type RemoteOperationDefinition,
  type RemoteOperationStepDefinition,
  type RemoteOperationStepRun,
} from './remote-operation.types';

const logger = createLogger('DestroyVmOperation');

const NO_ANSWER =
  'The host did not answer the final provider login pull. Retry or force deletion to use the last stored logins.';

export interface DestroyVmDetails
  extends SharedVmOperationDetails,
    FinalLoginPullDetails,
    VmDestroyRecordDetails {
  connectionId: string;
  vmIdentity: string | null;
  expectedRemoteIdentity: string | null;
  /**
   * A superseded create/reset's planned clone. The pool, tag, prefix and range
   * guard matches every managed VM, so only this name plus the operation's clone
   * marker identify the clone.
   */
  targetVmid?: number;
  targetVmName?: string;
  supersededOperationId?: string;
  vmid?: number;
  destroyAttempted?: boolean;
}

@Injectable()
export class DestroyVmOperation implements RemoteOperationDefinition {
  readonly kind = 'destroy_vm' as const;
  readonly steps: readonly RemoteOperationStepDefinition[] = [
    {
      id: 'preflight',
      label: 'Check VM ownership and projects',
      run: (run) => this.preflight(run),
    },
    {
      id: 'pull_families',
      label: 'Save the logins that DevChain manages',
      run: (run) => this.pullFamilies(run),
    },
    notifyForcedStep(() => this.sharedVm),
    {
      id: 'destroy',
      label: 'Destroy the VM',
      detailsBeforeStart: (operation) => olderAttemptDetails(operation) as Record<string, unknown>,
      run: (run) => this.destroy(run),
    },
  ];

  constructor(
    @Inject(STORAGE_SERVICE) private readonly storage: RemoteStorage,
    private readonly providers: VmProvidersService,
    private readonly writeback: ProviderAuthWritebackService,
    private readonly lifecycle: ProxmoxVmLifecycleService,
    private readonly sharedVm: RemoteSharedVmService,
    @Optional() private readonly sharedFolders?: SharedFoldersLifecycle,
  ) {}

  assertCancellable(operation: RemoteOperation): void {
    const details = operation.details as unknown as DestroyVmDetails;
    if (
      details.destroyAttempted === true ||
      stepRunning(operation, 'destroy') ||
      // Only this operation still names the clone, so a Cancel would lose it.
      (details.targetVmid !== undefined && stepStarted(operation, 'destroy'))
    ) {
      throw new ConflictError('VM deletion has started; retry the operation instead.', {
        code: 'REMOTE_OPERATION_NOT_CANCELLABLE',
        operationId: operation.id,
      });
    }
  }

  reconcileRetry(operation: RemoteOperation): Pick<RemoteOperation, 'steps' | 'details'> | null {
    const older = olderAttemptDetails(operation);
    return older ? { steps: operation.steps, details: { ...operation.details, ...older } } : null;
  }

  async rollback(operation: RemoteOperation): Promise<Record<string, unknown> | void> {
    // The delete can start after the Cancel was accepted, and the Cancel then waits for the step.
    this.assertCancellable(operation);
    if (stepStarted(operation, 'destroy')) await this.sharedVm.clearFence(operation);
    return removeSavedLogins(this.writeback, operation);
  }

  async completed(operation: RemoteOperation): Promise<void> {
    const details = operation.details as unknown as DestroyVmDetails;
    logger.info(
      { remoteId: operation.remoteId, vmid: details.vmid, operationId: operation.id },
      'Destroyed managed VM; removing remote registration',
    );
    await this.storage.deleteRemote(operation.remoteId);
    await this.sharedFolders?.forgetRemote(operation.remoteId);
  }

  private async preflight({ operation, details }: RemoteOperationStepRun): Promise<void> {
    const destroy = details as unknown as DestroyVmDetails;
    const remote = await this.storage.getRemote(operation.remoteId);
    if (
      remote.kind !== 'proxmox' ||
      remote.vmProviderConnectionId !== destroy.connectionId ||
      remote.vmIdentity !== destroy.expectedRemoteIdentity
    ) {
      throw new RemoteOperationStepRefusedError(
        'DESTROY_TARGET_CHANGED',
        'The managed VM changed after deletion was requested.',
      );
    }
    if (
      (await this.storage.listRemoteProjectBindings()).some(
        (binding) => binding.remoteId === operation.remoteId,
      )
    ) {
      throw new ConflictError('Disconnect every project before destroying its VM.', {
        code: 'REMOTE_HAS_PROJECT_BINDINGS',
        remoteId: operation.remoteId,
      });
    }
    if (!destroy.vmIdentity && destroy.targetVmid === undefined) return;
    await this.sharedVm.assertAllowed(operation.remoteId, destroy);
    try {
      const provider = await this.providers.forConnection(destroy.connectionId);
      if (destroy.vmIdentity) {
        destroy.vmid = await provider.assertOwnedVmIdentity(destroy.vmIdentity);
      } else if (destroy.targetVmid !== undefined) {
        if (!(await this.isSupersededClone(destroy))) {
          // The clone was never made or is gone, and the VMID may now belong to
          // another VM: remove the registration only.
          logger.warn(
            { remoteId: operation.remoteId, operationId: operation.id, vmid: destroy.targetVmid },
            'Planned VMID holds no clone of the failed operation; leaving it untouched',
          );
          destroy.targetVmid = undefined;
          return;
        }
        await provider.assertOwnedVmid(destroy.targetVmid);
        destroy.vmid = destroy.targetVmid;
      }
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
      throw new RemoteOperationStepRefusedError(
        'VM_NOT_FOUND',
        'The VM no longer exists. Delete the registration only.',
      );
    }
  }

  private async pullFamilies(run: RemoteOperationStepRun): Promise<void> {
    const { operation, details } = run;
    const destroy = details as unknown as DestroyVmDetails;
    const attempted = destroy.destroyAttempted === true;
    const pull = await this.writeback.pullFamiliesNow(
      operation.remoteId,
      operation.id,
      loginCopies(run),
    );
    const { pulled, families } = pull;
    // A clone without a registered identity or address was never set up, so it has no logins.
    const canHoldLogins =
      families.length > 0 ||
      (destroy.vmIdentity !== null &&
        (await this.storage.getRemote(operation.remoteId)).baseUrl !== null);
    if (attempted && !vmAnswered(pull)) {
      if (canHoldLogins)
        await assertUnreadVmStopped(destroy, NO_ANSWER, async () =>
          (await this.providers.forConnection(destroy.connectionId)).getPowerState(
            destroy.vmIdentity!,
          ),
        );
      return;
    }
    destroy.familyPull = pull;
    delete destroy.loginsNotReadAgain;
    if (!destroy.force && (pulled || canHoldLogins)) {
      assertLoginsSaved(pull, destroy.confirmedUnsavedLogins, !attempted, NO_ANSWER);
    }
    if (!pulled) {
      for (const family of families) {
        logger.warn(
          {
            remoteId: operation.remoteId,
            operationId: operation.id,
            provider: family.provider,
            entryId: family.entryId,
            lastWritebackAt: family.lastWritebackAt,
          },
          'Forced VM deletion used the last stored provider login',
        );
      }
    }
  }

  private async destroy(run: RemoteOperationStepRun): Promise<void> {
    const { operation, details } = run;
    const target = details as unknown as DestroyVmDetails;
    const attempt = {
      storage: this.storage,
      providers: this.providers,
      operation,
      details,
      connectionId: target.connectionId,
      attemptKey: 'destroyAttempted',
      currentVmid: async () =>
        target.vmid ??
        target.targetVmid ??
        (await this.providers.forConnection(target.connectionId)).assertOwnedVmIdentity(
          target.vmIdentity!,
        ),
    };
    if (target.vmIdentity || target.targetVmid !== undefined)
      await this.sharedVm.fencedDestroy({
        operation,
        details: target,
        previouslyAttempted: target.destroyAttempted,
        attempted: () => target.destroyAttempted === true,
        confirmedGone: async () =>
          target.vmIdentity
            ? confirmedVmGone(this.providers, target.connectionId, target.vmIdentity, target.vmid)
            : this.isSupersededClone(target).then(
                (present) => !present,
                () => false,
              ),
        confirmedIdle: () => confirmedVmIdle(this.providers, target.connectionId, target.vmid),
        settleEarlier: () => settleEarlierRequest(attempt),
        destroy: async (vmGone) => {
          if (target.vmIdentity) {
            await destroyGuardedVm({
              ...attempt,
              vmIdentity: target.vmIdentity,
              vmidKey: 'vmid',
              vmGone,
              // The VM can get a new login until here.
              beforeRequest: () => this.pullFamilies(run),
            });
          } else if (target.targetVmid !== undefined && (await this.isSupersededClone(target))) {
            await destroyGuardedVmid({
              ...attempt,
              vmid: target.targetVmid,
              assertVm: async () => {
                if (!(await this.isSupersededClone(target)))
                  throw new NotFoundError('VM', String(target.targetVmid));
              },
            });
          }
        },
      });
    await this.storage.updateRemoteBaseUrl(operation.remoteId, null);
    await this.storage.updateRemoteVmIdentity(operation.remoteId, null);
  }

  /** Checked again right before each request, so a VMID taken over meanwhile is never destroyed. */
  private async isSupersededClone(target: DestroyVmDetails): Promise<boolean> {
    if (target.targetVmid === undefined || !target.targetVmName || !target.supersededOperationId) {
      return false;
    }
    return this.lifecycle.isOperationClone(
      target.connectionId,
      target.targetVmid,
      target.targetVmName,
      target.supersededOperationId,
    );
  }
}
