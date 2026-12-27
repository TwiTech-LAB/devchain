import {
  Inject,
  Injectable,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  Optional,
} from '@nestjs/common';
import { AppError, ConflictError } from '../../../common/errors/error-types';
import { createLogger } from '../../../common/logging/logger';
import {
  REALTIME_BROADCASTER,
  type RealtimeBroadcaster,
} from '../../realtime/ports/realtime-broadcaster.port';
import { STORAGE_SERVICE, type RemoteStorage } from '../../storage/interfaces/storage.interface';
import type {
  CreateRemoteOperation,
  RemoteOperation,
  RemoteOperationKind,
  RemoteOperationStep,
  RemoteOperationStepError,
  UpdateRemoteOperation,
} from '../../storage/models/domain.models';
import { claimIdentityMismatch } from '../home-identity';
import { AttachOperation } from './attach.operation';
import { ClaimOperation } from './claim.operation';
import { DetachOperation } from './detach.operation';
import { UpdateHostOperation } from './update-host.operation';
import { CreateVmOperation } from './create-vm.operation';
import { ResetVmOperation } from './reset-vm.operation';
import { DestroyVmOperation } from './destroy-vm.operation';
import {
  hasStarted,
  isSupersedableVmKind,
  VM_LIFECYCLE_KINDS,
  type RemoteOperationDefinition,
  type RemoteOperationStepDefinition,
  type RemoteOperationView,
} from './remote-operation.types';
import { UpdateLoginsOperation } from './update-logins.operation';
import { InstallHostOperation } from './install-host.operation';
import { MAX_ERROR_MESSAGE_LENGTH } from './remote-operation.errors';
import { ForceSyncOperation } from './force-sync.operation';
import { ShareFolderOperation } from './share-folder.operation';
import { DisconnectAllOperation } from './disconnect-all.operation';

const logger = createLogger('RemoteOperationRunner');

export const REMOTE_OPERATIONS_TOPIC = 'remote-operations';

/** Minimum time between two publishes of one operation caused by step progress. */
export const PROGRESS_PUBLISH_INTERVAL_MS = 1_000;

/**
 * Executes saved step lists one step at a time. The row is written before and
 * after every step, so a restart resumes a `running` operation at the step
 * that was in flight, and a `failed` one waits for `retry` or `cancel`.
 */
@Injectable()
export class RemoteOperationRunner implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly definitions: ReadonlyMap<RemoteOperationKind, RemoteOperationDefinition>;
  /** Operations with a run, a retry write or a rollback in progress in this process. */
  private readonly active = new Map<string, Promise<void>>();
  /** Rollbacks of failed operations that a cancel started; a second cancel joins them. */
  private readonly rollbacks = new Map<string, Promise<RemoteOperation>>();
  private readonly cancelRequested = new Set<string>();
  private readonly lastPublishedAt = new Map<string, number>();
  private stopped = false;

  constructor(
    @Inject(STORAGE_SERVICE) private readonly storage: RemoteStorage,
    @Inject(REALTIME_BROADCASTER) private readonly broadcaster: RealtimeBroadcaster,
    attach: AttachOperation,
    detach: DetachOperation,
    claim: ClaimOperation,
    updateHost: UpdateHostOperation,
    @Optional() createVm?: CreateVmOperation,
    @Optional() resetVm?: ResetVmOperation,
    @Optional() destroyVm?: DestroyVmOperation,
    @Optional() installHost?: InstallHostOperation,
    @Optional() updateLogins?: UpdateLoginsOperation,
    @Optional() forceSync?: ForceSyncOperation,
    @Optional() disconnectAll?: DisconnectAllOperation,
    @Optional() shareFolder?: ShareFolderOperation,
  ) {
    this.definitions = new Map<RemoteOperationKind, RemoteOperationDefinition>([
      [attach.kind, attach],
      ...(updateLogins ? [[updateLogins.kind, updateLogins] as const] : []),
      [detach.kind, detach],
      ...(disconnectAll ? [[disconnectAll.kind, disconnectAll] as const] : []),
      ...(forceSync ? [[forceSync.kind, forceSync] as const] : []),
      ...(shareFolder ? [[shareFolder.kind, shareFolder] as const] : []),
      [claim.kind, claim],
      [updateHost.kind, updateHost],
      ...(installHost ? [[installHost.kind, installHost] as const] : []),
      ...(createVm ? [[createVm.kind, createVm] as const] : []),
      ...(resetVm ? [[resetVm.kind, resetVm] as const] : []),
      ...(destroyVm ? [[destroyVm.kind, destroyVm] as const] : []),
    ]);
    disconnectAll?.useRunner(this);
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.retireGitOwnerOperations();
    const unfinished = await this.storage.listRemoteOperations({ states: ['running'] });
    for (const operation of unfinished) {
      if (this.active.has(operation.id)) continue;
      logger.info({ operationId: operation.id, kind: operation.kind }, 'Resuming remote operation');
      try {
        const from = this.definitions.get(operation.kind)?.resumeFrom?.(operation) ?? null;
        if (from !== null)
          await this.persist(operation, { steps: stepsFrom(operation.steps, from, false) });
      } catch (error) {
        // One row that cannot be prepared must not stop startup; the run itself reports it.
        logger.warn(
          { error, operationId: operation.id },
          'Remote operation resume step reset failed',
        );
      }
      if (!this.active.has(operation.id)) this.launch(operation.id);
    }
  }

  /** No definition runs `git_owner` any more: an unfinished row would stay open and block its project. */
  private async retireGitOwnerOperations(): Promise<void> {
    const open = await this.storage.listRemoteOperations({
      kinds: ['git_owner'],
      states: ['running', 'failed'],
    });
    for (const operation of open.filter((row) => row.kind === 'git_owner')) {
      try {
        await this.persist(operation, {
          state: 'cancelled',
          expectedState: operation.state,
          details: { ...operation.details, retiredAt: new Date().toISOString() },
        });
        logger.info({ operationId: operation.id }, 'Closed an unfinished manual Git switch');
      } catch (error) {
        logger.warn({ error, operationId: operation.id }, 'Manual Git switch could not be closed');
      }
    }
  }

  onApplicationShutdown(): void {
    this.stopped = true;
  }

  /**
   * The one place that states `cancellable`, for replies and live updates. It only controls the
   * button: `cancel` checks the stored operation again for each request.
   */
  view(operation: RemoteOperation): RemoteOperationView {
    return { ...operation, cancellable: this.cancellable(operation) };
  }

  private cancellable(operation: RemoteOperation): boolean {
    if (operation.state !== 'running' && operation.state !== 'failed') return false;
    // A batch leaves a child open only while the batch itself is open, and then it owns the child.
    if (typeof operation.details.parentOperationId === 'string') return false;
    const definition = this.definitions.get(operation.kind);
    if (!definition) return false;
    try {
      definition.assertCancellable(operation);
      return true;
    } catch {
      return false;
    }
  }

  /** Persists the operation, then runs it in the background. */
  async start(input: Omit<CreateRemoteOperation, 'steps'>): Promise<RemoteOperationView> {
    if (input.supersedes) this.assertIdle(input.supersedes.id);
    const definition = this.definition(input.kind);
    const steps = definition.stepsFor?.(input.details) ?? definition.steps;
    const operation = await this.storage.createRemoteOperation({
      ...input,
      steps: steps.map((step) => initialStep(step, input.details)),
    });
    if (input.supersedes) {
      const prior = await this.storage.getRemoteOperation(input.supersedes.id);
      this.definition(prior.kind).forget?.(prior.id);
      this.publish(prior);
    }
    logger.info(
      { operationId: operation.id, kind: operation.kind, projectId: operation.projectId },
      'Started remote operation',
    );
    this.publish(operation);
    this.launch(operation.id);
    return this.view(operation);
  }

  /** Re-runs a failed operation from its failed step. */
  async retry(id: string): Promise<RemoteOperationView> {
    const current = await this.storage.getRemoteOperation(id);
    if (current.state !== 'failed' || this.active.has(id)) {
      throw new ConflictError('Only a failed operation can be retried.', {
        code: 'REMOTE_OPERATION_NOT_FAILED',
        operationId: id,
        state: current.state,
      });
    }
    const definition = this.definition(current.kind);
    const reconciled = definition.reconcileRetry?.(current);
    const prepared = reconciled ? { ...current, ...reconciled } : current;
    const from = (await definition.retryFrom?.(prepared)) ?? null;
    const reopened = this.persist(current, {
      ...reconciled,
      state: 'running',
      // A takeover may have cancelled it since the read.
      expectedState: 'failed',
      steps: stepsFrom(prepared.steps, from, true),
    });
    // Active before the write, so a cancel during it stops the run instead of
    // rolling back beside it.
    this.launch(id, reopened);
    return this.view(await reopened);
  }

  /**
   * Rolls the operation back and marks it `cancelled`. A running operation is
   * stopped after its current step, and this call waits for the rollback.
   */
  async cancel(id: string): Promise<RemoteOperationView> {
    const current = await this.storage.getRemoteOperation(id);
    const rollingBack = this.rollbacks.get(id);
    if (rollingBack) return this.view(await rollingBack);
    if (current.state !== 'running' && current.state !== 'failed') {
      throw new ConflictError(`Operation is already ${current.state}.`, {
        code: 'REMOTE_OPERATION_FINISHED',
        operationId: id,
        state: current.state,
      });
    }
    const definition = this.definition(current.kind);
    definition.assertCancellable(current);

    const running = this.active.get(id);
    if (running) {
      this.cancelRequested.add(id);
      await definition.interrupt?.(id);
      await running;
      const after = await this.storage.getRemoteOperation(id);
      if (after.state === 'failed' && after.details.cancelError) {
        throw new ConflictError(cancelFailedMessage(definition, after), {
          code: 'REMOTE_OPERATION_CANCEL_FAILED',
          operationId: id,
          error: after.details.cancelError,
        });
      }
      return this.view(after);
    }
    return this.view(await this.rollbackFailed(current, definition));
  }

  /**
   * Ends a failed operation as `cancelled` without its rollback, because
   * another operation takes over from its current state. The write applies
   * only if the operation is still failed, so a concurrent retry and a
   * takeover cannot both proceed.
   */
  async supersede(
    operation: RemoteOperation,
    details: Record<string, unknown>,
  ): Promise<RemoteOperation> {
    this.assertIdle(operation.id);
    const cancelled = await this.persist(operation, {
      state: 'cancelled',
      expectedState: 'failed',
      details: { ...operation.details, ...details },
    });
    this.definition(operation.kind).forget?.(operation.id);
    return cancelled;
  }

  /** Refuses while a run or a rollback of the operation is active; its row can still say `failed`. */
  assertIdle(id: string): void {
    if (this.active.has(id)) {
      throw new ConflictError('The operation is running.', {
        code: 'REMOTE_OPERATION_IN_PROGRESS',
        operationId: id,
      });
    }
  }

  /** Takes over only a failed VM create/reset; a running or failed destroy remains exclusive. */
  async supersedeFailedVmOperation(remoteId: string): Promise<RemoteOperation | null> {
    const [open] = await this.storage.listRemoteOperations({
      remoteId,
      states: ['running', 'failed'],
      kinds: VM_LIFECYCLE_KINDS,
      limit: 1,
    });
    if (!open) return null;
    if (open.state === 'running' || !isSupersedableVmKind(open.kind)) {
      throw new ConflictError('A VM lifecycle operation is open for this remote.', {
        code: 'REMOTE_OPERATION_IN_PROGRESS',
        operationId: open.id,
      });
    }
    await this.whenIdle(open.id);
    const current = await this.storage.getRemoteOperation(open.id);
    if (current.state === 'running') {
      throw new ConflictError('A VM lifecycle operation is open for this remote.', {
        code: 'REMOTE_OPERATION_IN_PROGRESS',
        operationId: current.id,
      });
    }
    if (current.state !== 'failed') return null;
    return this.supersede(current, { supersededAt: new Date().toISOString() });
  }

  /** Resolves once the operation has no step executing in this process. */
  async whenIdle(id: string): Promise<void> {
    await this.active.get(id);
  }

  /** Joins a saved child on startup, even before the bootstrap scan reaches it. */
  async resumeChild(id: string): Promise<void> {
    if (this.active.has(id)) return;
    const operation = await this.storage.getRemoteOperation(id);
    if (operation.state !== 'running' || this.active.has(id)) return;
    const from = this.definition(operation.kind).resumeFrom?.(operation) ?? null;
    if (from !== null)
      await this.persist(operation, { steps: stepsFrom(operation.steps, from, false) });
    if (!this.active.has(id)) this.launch(id);
  }

  private definition(kind: RemoteOperationKind): RemoteOperationDefinition {
    const definition = this.definitions.get(kind);
    if (!definition) {
      throw new ConflictError(`Remote operation kind "${kind}" is not available.`, {
        code: 'REMOTE_OPERATION_KIND_UNAVAILABLE',
        kind,
      });
    }
    return definition;
  }

  /**
   * Rolls back a failed operation that has no run. The rollback counts as
   * active, so a retry or a takeover cannot start beside it.
   */
  private rollbackFailed(
    operation: RemoteOperation,
    definition: RemoteOperationDefinition,
  ): Promise<RemoteOperation> {
    const rollback = this.rollback(operation, definition).finally(() => {
      this.rollbacks.delete(operation.id);
      this.active.delete(operation.id);
    });
    this.rollbacks.set(operation.id, rollback);
    this.active.set(
      operation.id,
      rollback.then(
        () => undefined,
        () => undefined,
      ),
    );
    return rollback;
  }

  /** Runs the operation in the background; with `reopened`, only after that write succeeds. */
  private launch(id: string, reopened?: Promise<unknown>): void {
    const started = reopened
      ? reopened.then(
          () => this.execute(id),
          // The retry's caller receives the write's rejection.
          () => undefined,
        )
      : this.execute(id);
    const run = started
      .catch((error: unknown) => {
        if (!this.stopped) {
          logger.error({ error, operationId: id }, 'Remote operation runner crashed');
        }
      })
      .finally(() => {
        this.active.delete(id);
        this.cancelRequested.delete(id);
        this.lastPublishedAt.delete(id);
      });
    this.active.set(id, run);
  }

  private async execute(id: string): Promise<void> {
    let operation = await this.storage.getRemoteOperation(id);
    const definition = this.definition(operation.kind);

    // A claim-capable operation persisted under another PC identity must not
    // continue on this one; fail it instead of re-targeting a partly applied claim.
    const message = claimIdentityMismatch(operation.kind, operation.details);
    if (message) {
      logger.warn({ operationId: id, kind: operation.kind }, message);
      const runningIndex = operation.steps.findIndex((step) => step.state === 'running');
      const index =
        runningIndex >= 0
          ? runningIndex
          : operation.steps.findIndex((step) => step.state !== 'done' && step.state !== 'skipped');
      operation = await this.persist(operation, {
        state: 'failed',
        ...(index >= 0 && {
          steps: withStep(operation.steps, index, {
            state: 'failed',
            endedAt: new Date().toISOString(),
            error: { message, code: 'CLAIM_IDENTITY_MISMATCH' },
          }),
        }),
      });
      return;
    }

    const definitions = definition.stepsFor?.(operation.details) ?? definition.steps;
    const steps = backfillSteps(operation, definitions);
    if (steps !== operation.steps) operation = await this.persist(operation, { steps });

    for (const stepDefinition of definitions) {
      if (this.stopped) return;
      if (this.cancelRequested.has(id) || definition.cancellationRequested?.(operation)) {
        await this.rollback(operation, definition);
        return;
      }
      const index = operation.steps.findIndex((step) => step.id === stepDefinition.id);
      const step = operation.steps[index];
      if (!step || step.state === 'done' || step.state === 'skipped') continue;

      const detailsBeforeStart = stepDefinition.detailsBeforeStart?.(operation);
      operation = await this.persist(operation, {
        ...(detailsBeforeStart && { details: { ...operation.details, ...detailsBeforeStart } }),
        steps: withStep(operation.steps, index, {
          state: 'running',
          startedAt: new Date().toISOString(),
          endedAt: null,
          error: null,
        }),
      });
      // A cancel accepted during that write found no step to interrupt, so the
      // step must not start: it would run with a signal nobody aborts.
      if (this.cancelRequested.has(id)) {
        operation = await this.persist(operation, {
          steps: withStep(operation.steps, index, step),
        });
        await this.rollback(operation, definition);
        return;
      }

      const details = { ...operation.details };
      const progress = this.progressReporter(id, details);
      let outcome: void | 'skipped';
      try {
        outcome = await stepDefinition.run({ operation, details, progress: progress.report });
      } catch (error) {
        await progress.close();
        if (this.stopped) return;
        const stepError = toStepError(error);
        logger.warn(
          { operationId: id, stepId: step.id, code: stepError.code, message: stepError.message },
          'Remote operation step failed',
        );
        operation = await this.persist(operation, {
          state: 'failed',
          details,
          steps: withStep(operation.steps, index, {
            state: 'failed',
            endedAt: new Date().toISOString(),
            error: stepError,
          }),
        });
        if (this.cancelRequested.has(id)) {
          await this.rollback(operation, definition);
        }
        return;
      }
      await progress.close();
      if (this.stopped) return;
      operation = await this.persist(operation, {
        details,
        steps: withStep(operation.steps, index, {
          state: outcome ?? 'done',
          endedAt: new Date().toISOString(),
        }),
      });
    }

    if (this.cancelRequested.has(id) || definition.cancellationRequested?.(operation)) {
      await this.rollback(operation, definition);
      return;
    }
    operation = await this.persist(operation, { state: 'done' });
    logger.info({ operationId: id, kind: operation.kind }, 'Remote operation completed');
    try {
      await definition.completed?.(operation);
    } catch (error) {
      logger.error(
        { err: error, operationId: id, kind: operation.kind },
        'Remote operation completion hook failed',
      );
    }
  }

  private async rollback(
    operation: RemoteOperation,
    definition: RemoteOperationDefinition,
  ): Promise<RemoteOperation> {
    let rollbackDetails: Record<string, unknown> | void;
    try {
      rollbackDetails = await definition.rollback(operation);
    } catch (error) {
      const cancelError = toStepError(error);
      logger.warn({ operationId: operation.id, ...cancelError }, 'Remote operation cancel failed');
      await this.persist(operation, {
        state: 'failed',
        details: { ...operation.details, cancelError },
      });
      throw error;
    }
    const { cancelError: _discarded, ...details } = operation.details;
    const cancelled = await this.persist(operation, {
      state: 'cancelled',
      details: { ...details, ...rollbackDetails },
    });
    logger.info({ operationId: operation.id }, 'Remote operation cancelled');
    return cancelled;
  }

  private async persist(
    operation: RemoteOperation,
    data: UpdateRemoteOperation,
  ): Promise<RemoteOperation> {
    const updated = await this.storage.updateRemoteOperation(operation.id, data);
    this.publish(updated);
    return updated;
  }

  private publish(operation: RemoteOperation): void {
    this.lastPublishedAt.set(operation.id, Date.now());
    this.broadcaster.broadcastEvent(REMOTE_OPERATIONS_TOPIC, 'progress', this.view(operation));
  }

  /**
   * Progress writes for one step run. A patch is written once the interval
   * since the operation's last publish has passed; patches arriving before
   * then merge into that one write. `close` drops a pending write, since the
   * step's outcome persists the same details, and waits for one in flight.
   */
  private progressReporter(
    id: string,
    details: Record<string, unknown>,
  ): {
    report: (patch: Record<string, unknown>, options?: { durable?: boolean }) => Promise<void>;
    close: () => Promise<void>;
  } {
    let timer: NodeJS.Timeout | null = null;
    let writing: Promise<void> = Promise.resolve();
    let closed = false;
    const write = (durable = false) => {
      const snapshot = { ...details };
      const saved = writing.then(async () => {
        // An awaited checkpoint must finish even if close or cancel arrives.
        if (!durable && (closed || this.stopped)) return;
        const updated = await this.storage.updateRemoteOperation(id, { details: snapshot });
        this.publish(updated);
      });
      writing = saved.catch((error) => {
        logger.warn({ error, operationId: id }, 'Remote operation progress was not saved');
      });
      return saved;
    };
    return {
      report: async (patch, options) => {
        if (closed) {
          if (options?.durable) throw new Error('The operation step has ended.');
          return;
        }
        Object.assign(details, patch);
        if (options?.durable) {
          if (timer) clearTimeout(timer);
          timer = null;
          await write(true);
          return;
        }
        if (timer) return;
        const since = Date.now() - (this.lastPublishedAt.get(id) ?? 0);
        timer = setTimeout(
          () => {
            timer = null;
            void write().catch(() => undefined);
          },
          Math.max(0, PROGRESS_PUBLISH_INTERVAL_MS - since),
        );
        timer.unref?.();
      },
      close: async () => {
        closed = true;
        if (timer) clearTimeout(timer);
        timer = null;
        await writing;
      },
    };
  }
}

/** What the user can do after a failed Cancel: cancel again, or what the operation says instead. */
function cancelFailedMessage(
  definition: RemoteOperationDefinition,
  operation: RemoteOperation,
): string {
  try {
    definition.assertCancellable(operation);
  } catch (error) {
    return `Cancelling the operation failed. ${toStepError(error).message}`;
  }
  return 'Cancelling the operation failed; it can be cancelled again.';
}

function initialStep(
  step: RemoteOperationStepDefinition,
  details: Record<string, unknown>,
): RemoteOperationStep {
  return {
    id: step.id,
    label: step.label,
    state: step.skip?.(details) ? 'skipped' : 'pending',
    startedAt: null,
    endedAt: null,
    error: null,
  };
}

function backfillSteps(
  operation: RemoteOperation,
  definitions: readonly RemoteOperationStepDefinition[],
): RemoteOperationStep[] {
  let steps = operation.steps;
  for (const step of definitions) {
    if (!step.backfillAfter || steps.some(({ id }) => id === step.id)) continue;
    const after = steps.findIndex(({ id }) => id === step.backfillAfter);
    if (after < 0) continue;
    // Never replay an effect behind a later step that may already have changed ownership.
    const rest = steps.slice(after + 1);
    if (rest.some(hasStarted)) continue;
    steps = [...steps.slice(0, after + 1), initialStep(step, operation.details), ...rest];
  }
  return steps;
}

function withStep(
  steps: RemoteOperationStep[],
  index: number,
  patch: Partial<RemoteOperationStep>,
): RemoteOperationStep[] {
  return steps.map((step, i) => (i === index ? { ...step, ...patch } : step));
}

/** Resets `from` and every later step that is not skipped, and with `failed` also any failed step. */
function stepsFrom(
  steps: RemoteOperationStep[],
  from: string | null,
  failed: boolean,
): RemoteOperationStep[] {
  const fromIndex = from === null ? -1 : steps.findIndex((step) => step.id === from);
  return steps.map((step, index) =>
    (failed && step.state === 'failed') ||
    (fromIndex >= 0 && index >= fromIndex && step.state !== 'skipped')
      ? { ...step, state: 'pending', error: null }
      : step,
  );
}

function toStepError(error: unknown): RemoteOperationStepError {
  const message = error instanceof Error ? error.message : String(error);
  return {
    message: message.slice(0, MAX_ERROR_MESSAGE_LENGTH),
    code: error instanceof AppError ? error.code : null,
  };
}
