import { RemoteWorktreeGuard } from './remote-worktree-guard';
import { SharedFoldersLifecycle } from '../shared-folders/shared-folders.lifecycle';
import { DockerImportInventoryStore } from './docker-import-inventory.store';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConflictError } from '../../../common/errors/error-types';
import { STORAGE_SERVICE, type RemoteStorage } from '../../storage/interfaces/storage.interface';
import type { RemoteOperation } from '../../storage/models/domain.models';
import {
  ProviderAuthWritebackService,
  type PullFamiliesResult,
} from '../../provider-auth/provider-auth-writeback.service';
import { VmProvidersService } from '../../vm-providers/vm-providers.service';
import { AttachOperation } from './attach.operation';
import { CreateVmOperation, type CreateVmDetails } from './create-vm.operation';
import { DetachOperation, type DetachDetails } from './detach.operation';
import { RemoteOperationStepRefusedError } from './remote-operation.errors';
import { confirmedVmGone, confirmedVmIdle, destroyGuardedVm } from './guarded-vm-destroy';
import { MIN_VM_MEMORY_MIB } from './vm-operations.dto';
import {
  RemoteSharedVmService,
  notifyForcedStep,
  type SharedVmOperationDetails,
} from '../services/remote-shared-vm.service';
import {
  stepStarted,
  type RemoteOperationDefinition,
  type RemoteOperationStepDefinition,
  type RemoteOperationStepRun,
  prefixSteps,
  withStepPrefix,
} from './remote-operation.types';

export interface ResetVmDetails extends CreateVmDetails, SharedVmOperationDetails {
  oldIdentity: string;
  projectIds: string[];
  force: boolean;
  laneWarnings?: Array<{ projectId: string; warning: string }>;
  lanesFrozen?: string[];
  familyPull?: PullFamiliesResult;
  oldVmid?: number;
  oldDestroyAttempted?: boolean;
  detachDetails?: Record<string, DetachDetails>;
  attachDetails?: Record<string, Record<string, unknown>>;
  forcedLoss?: Array<{
    projectId: string;
    detach: DetachDetails['forcedLoss'];
    families: PullFamiliesResult['families'];
  }>;
}

@Injectable()
export class ResetVmOperation implements RemoteOperationDefinition {
  readonly kind = 'reset_vm' as const;
  readonly steps: readonly RemoteOperationStepDefinition[] = [];

  constructor(
    @Inject(STORAGE_SERVICE) private readonly storage: RemoteStorage,
    private readonly providers: VmProvidersService,
    private readonly writeback: ProviderAuthWritebackService,
    private readonly detach: DetachOperation,
    private readonly create: CreateVmOperation,
    private readonly attach: AttachOperation,
    private readonly inventory: DockerImportInventoryStore,
    private readonly worktrees: RemoteWorktreeGuard,
    private readonly sharedVm: RemoteSharedVmService,
    @Optional() private readonly sharedFolders?: SharedFoldersLifecycle,
  ) {}

  stepsFor(raw: Record<string, unknown>): readonly RemoteOperationStepDefinition[] {
    const details = raw as unknown as ResetVmDetails;
    const steps: RemoteOperationStepDefinition[] = [
      { id: 'preflight', label: 'Check the VM', run: (c) => this.preflight(c) },
      {
        id: 'pull_families',
        label: 'Save the logins from the VM',
        run: (c) => this.pullFamilies(c),
      },
      ...details.projectIds.flatMap((projectId) =>
        this.detach
          .stepsFor({ force: details.force })
          .filter((step) => step.id !== 'thaw_lanes')
          .map((step) => this.projectStep('detach', projectId, step, details.force)),
      ),
      {
        id: 'record_loss',
        label: 'Record what the forced reset loses',
        run: (c) => this.recordLoss(c),
      },
      notifyForcedStep(() => this.sharedVm),
      { id: 'destroy', label: 'Destroy the old VM', run: (c) => this.destroy(c) },
      ...prefixSteps(this.create.steps, 'create_'),
      ...details.projectIds.flatMap((projectId) =>
        this.attach.steps.map((step) => this.projectStep('attach', projectId, step, false)),
      ),
    ];
    return steps.map((step) => ({
      ...step,
      run: async (run) => {
        try {
          // Nested Disconnects may already be done when destruction is retried.
          if (step.id === 'destroy' && (run.details as unknown as ResetVmDetails).force)
            await this.protectLanes(run);
          await step.run(run);
        } catch (error) {
          await this.thawLanes({ ...run.operation, details: run.details }, run.progress);
          throw error;
        }
      },
    }));
  }

  assertCancellable(operation: RemoteOperation): void {
    if (
      operation.steps.some(
        (step) =>
          step.id.startsWith('detach:') && step.state !== 'pending' && step.state !== 'skipped',
      ) ||
      stepStarted(operation, 'destroy')
    ) {
      throw new ConflictError(
        'Reset has begun moving projects or destroying the VM; retry it instead.',
        {
          code: 'REMOTE_OPERATION_NOT_CANCELLABLE',
          operationId: operation.id,
        },
      );
    }
  }

  /** The new VM shares no folder, so this PC forgets the old VM's shares. */
  async completed(operation: RemoteOperation): Promise<void> {
    await this.sharedFolders?.forgetRemote(operation.remoteId);
  }

  async interrupt(id: string): Promise<void> {
    await this.attach.interrupt(id);
    await this.detach.interrupt(id);
    await this.create.interrupt(id);
  }
  forget(id: string): void {
    this.create.forget(id);
    this.attach.forget(id);
  }
  retryFrom(operation: RemoteOperation): string | null {
    const from = this.create.retryFrom(createOperation(operation));
    return from ? `create_${from}` : null;
  }
  reconcileRetry(operation: RemoteOperation): Pick<RemoteOperation, 'steps' | 'details'> | null {
    const reset = operation.details as unknown as ResetVmDetails;
    if (!reset.force) return null;
    const definitions = new Map(this.stepsFor(operation.details).map((step) => [step.id, step]));
    const detachDetails = { ...reset.detachDetails };
    for (const [projectId, nested] of Object.entries(detachDetails)) {
      const prefix = `detach:${projectId}:`;
      if (
        operation.steps.some(
          (step) => step.id.startsWith(prefix) && step.state !== 'done' && step.state !== 'skipped',
        )
      ) {
        detachDetails[projectId] = { ...nested, force: true };
      }
    }
    return {
      details: { ...operation.details, ...(reset.detachDetails && { detachDetails }) },
      steps: operation.steps.map((step) =>
        (step.state === 'pending' || step.state === 'failed') &&
        definitions.get(step.id)?.skip?.(operation.details)
          ? { ...step, state: 'skipped', error: null }
          : step,
      ),
    };
  }
  async rollback(operation: RemoteOperation): Promise<void> {
    try {
      await this.create.rollbackNewVm(createOperation(operation));
    } finally {
      await this.thawLanes(operation);
    }
  }

  private async preflight(run: RemoteOperationStepRun): Promise<void> {
    const { operation, details } = run;
    const reset = details as unknown as ResetVmDetails;
    const remote = await this.storage.getRemote(operation.remoteId);
    if (
      remote.kind !== 'proxmox' ||
      remote.vmProviderConnectionId !== reset.connectionId ||
      !remote.vmIdentity ||
      remote.vmIdentity !== reset.oldIdentity
    ) {
      throw new RemoteOperationStepRefusedError(
        'RESET_TARGET_CHANGED',
        'The managed VM changed after reset was requested.',
      );
    }
    if (reset.spec.memory < MIN_VM_MEMORY_MIB) {
      throw new RemoteOperationStepRefusedError(
        'VM_MEMORY_TOO_SMALL',
        'Reset needs 4096 MiB of memory for the claim/update install.',
      );
    }
    await this.sharedVm.assertAllowed(operation.remoteId, reset);
    const current = (await this.storage.listRemoteProjectBindings()).filter(
      (binding) => binding.remoteId === operation.remoteId,
    );
    if (
      current.length !== reset.projectIds.length ||
      current.some(
        (binding) => binding.state !== 'remote' || !reset.projectIds.includes(binding.projectId),
      )
    ) {
      throw new RemoteOperationStepRefusedError(
        'RESET_BINDINGS_CHANGED',
        'The connected projects changed after reset was requested.',
      );
    }
    reset.laneWarnings = [];
    for (const projectId of reset.projectIds) {
      const open = await this.storage.listRemoteOperations({
        projectId,
        states: ['running', 'failed'],
        limit: 1,
      });
      if (open.length > 0) {
        throw new RemoteOperationStepRefusedError(
          'RESET_PROJECT_OPERATION_OPEN',
          'A project operation is still open; finish it before reset.',
        );
      }
      if (reset.force) {
        const warning = await this.protectProjectLanes(run, projectId);
        if (warning) reset.laneWarnings.push({ projectId, warning });
      } else {
        await this.worktrees.assertRemoteHandoff(operation.remoteId, projectId);
      }
    }
  }

  private async pullFamilies({ operation, details }: RemoteOperationStepRun): Promise<void> {
    const reset = details as unknown as ResetVmDetails;
    reset.familyPull = await this.writeback.pullFamiliesNow(operation.remoteId);
    if (!reset.familyPull.pulled && !reset.force) {
      throw new RemoteOperationStepRefusedError(
        'REMOTE_OFFLINE',
        'The remote did not answer the final provider login pull; choose forced reset to use the last stored logins.',
      );
    }
  }

  private async recordLoss({ details }: RemoteOperationStepRun): Promise<void> {
    const reset = details as unknown as ResetVmDetails;
    reset.forcedLoss = reset.projectIds.flatMap((projectId) => {
      const loss = reset.detachDetails?.[projectId]?.forcedLoss;
      return loss ? [{ projectId, detach: loss, families: reset.familyPull?.families ?? [] }] : [];
    });
  }

  private async destroy({ operation, details }: RemoteOperationStepRun): Promise<void> {
    const reset = details as unknown as ResetVmDetails;
    await this.sharedVm.fencedDestroy({
      operation,
      details: reset,
      previouslyAttempted: reset.oldDestroyAttempted,
      confirmedGone: () => confirmedVmGone(this.providers, reset.connectionId, reset.oldIdentity),
      confirmedIdle: () => confirmedVmIdle(this.providers, reset.connectionId, reset.oldVmid),
      destroy: () =>
        destroyGuardedVm({
          storage: this.storage,
          providers: this.providers,
          operation,
          details,
          connectionId: reset.connectionId,
          vmIdentity: reset.oldIdentity,
          vmidKey: 'oldVmid',
          attemptKey: 'oldDestroyAttempted',
        }),
    });
    // The protected process no longer exists; never thaw a replacement VM at the same address.
    reset.lanesFrozen = [];
    for (const nested of Object.values(reset.detachDetails ?? {})) nested.lanesFrozen = false;
    this.inventory.deleteRemote(operation.remoteId);
    await this.storage.updateRemoteBaseUrl(operation.remoteId, null);
    await this.storage.updateRemoteVmIdentity(operation.remoteId, null);
    await this.storage.updateRemoteTlsCertificate(operation.remoteId, null);
  }

  private projectStep(
    phase: 'detach' | 'attach',
    projectId: string,
    step: RemoteOperationStepDefinition,
    force: boolean,
  ): RemoteOperationStepDefinition {
    const prefix = `${phase}:${projectId}:`;
    return {
      id: prefix + step.id,
      backfillAfter: step.backfillAfter && prefix + step.backfillAfter,
      label: `${phase === 'detach' ? 'Disconnect' : 'Reconnect'} ${projectId}: ${step.label}`,
      skip: step.skip ? () => step.skip!({ force }) : undefined,
      run: async (run) => {
        const reset = run.details as unknown as ResetVmDetails;
        const group =
          phase === 'detach' ? (reset.detachDetails ??= {}) : (reset.attachDetails ??= {});
        const nested = (group[projectId] ??
          (group[projectId] = phase === 'detach' ? { force } : {})) as Record<string, unknown>;
        const synthetic: RemoteOperation = {
          ...withStepPrefix(run.operation, prefix),
          projectId,
          details: nested,
        };
        await step.run({
          operation: synthetic,
          details: nested,
          progress: (patch, options) => {
            Object.assign(nested, patch);
            return run.progress(
              {
                [phase === 'detach' ? 'detachDetails' : 'attachDetails']: {
                  ...group,
                  [projectId]: nested,
                },
              },
              options,
            );
          },
        });
      },
    };
  }

  private async protectProjectLanes(
    run: RemoteOperationStepRun,
    projectId: string,
  ): Promise<string | null> {
    const reset = run.details as unknown as ResetVmDetails;
    return this.worktrees.freezeRemoteEmpty(run.operation.remoteId, projectId, () =>
      run.progress(
        { lanesFrozen: [...new Set([...(reset.lanesFrozen ?? []), projectId])] },
        { durable: true },
      ),
    );
  }

  private async protectLanes(run: RemoteOperationStepRun): Promise<void> {
    const reset = run.details as unknown as ResetVmDetails;
    for (const projectId of reset.projectIds) {
      const warning = await this.protectProjectLanes(run, projectId);
      if (warning && !reset.laneWarnings?.some((item) => item.projectId === projectId))
        (reset.laneWarnings ??= []).push({ projectId, warning });
    }
  }

  private async thawLanes(
    operation: RemoteOperation,
    progress?: RemoteOperationStepRun['progress'],
  ): Promise<void> {
    const reset = operation.details as unknown as ResetVmDetails;
    const projects = new Set([
      ...(reset.lanesFrozen ?? []),
      ...Object.entries(reset.detachDetails ?? {})
        .filter(([, nested]) => nested.lanesFrozen)
        .map(([projectId]) => projectId),
    ]);
    for (const projectId of projects) {
      if (await this.worktrees.thawRemoteAdmission(operation.remoteId, projectId)) {
        reset.lanesFrozen = reset.lanesFrozen?.filter((id) => id !== projectId);
        const nested = reset.detachDetails?.[projectId];
        if (nested) nested.lanesFrozen = false;
        await progress?.(
          { lanesFrozen: reset.lanesFrozen, detachDetails: reset.detachDetails },
          { durable: true },
        );
      }
    }
  }
}

function createOperation(operation: RemoteOperation): RemoteOperation {
  return withStepPrefix(operation, 'create_');
}
