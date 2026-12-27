import { operatorExecution } from '../../../common/http/operator-request';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import {
  ConflictError,
  NotFoundError,
  ProjectBeingDeletedError,
  ProjectFrozenError,
  ProjectRemoteError,
} from '../../../common/errors/error-types';
import { createLogger } from '../../../common/logging/logger';
import type { ProjectHostStorage, RemoteStorage } from '../interfaces/storage.interface';
import type { RemoteBindingState } from '../models/domain.models';

const logger = createLogger('ProjectWriteGate');

const REMOTE_OWNED_STATES: ReadonlySet<RemoteBindingState> = new Set([
  'attaching',
  'remote',
  'detaching',
]);

export interface UsageHandoff {
  readonly projectId: string;
}

export interface RemoteOwnedProject {
  projectId: string;
  remoteId: string;
  remoteName: string | null;
  state: RemoteBindingState;
}

type ProjectWriteGateStorage = Pick<RemoteStorage, 'listRemoteProjectBindings' | 'getRemote'> &
  Pick<ProjectHostStorage, 'listFrozenProjects'>;

@Injectable()
export class ProjectWriteGate implements OnModuleInit {
  private storage: ProjectWriteGateStorage | null = null;
  private remoteOwned = new Map<string, RemoteOwnedProject>();
  private readonly deleting = new Set<string>();
  private readonly frozen = new Map<string, string>();

  private readonly usageAdmissions = new WeakSet<UsageHandoff>();

  // Only the outgoing owner can finish usage during the stop step. Pass
  // admission explicitly so listeners and background tasks never inherit it.
  async withUsageHandoff<T>(
    projectId: string,
    stop: (admission: UsageHandoff) => Promise<T>,
  ): Promise<T> {
    const remote = this.getRemoteOwner(projectId);
    if (remote && remote.state !== 'attaching') this.assertLocallyOwned(projectId);
    const admission = Object.freeze({ projectId });
    this.usageAdmissions.add(admission);
    try {
      return await stop(admission);
    } finally {
      this.usageAdmissions.delete(admission);
    }
  }

  canWriteUsage(projectId: string, admission?: UsageHandoff): boolean {
    if (!admission) return this.isWritable(projectId);
    const remote = this.getRemoteOwner(projectId);
    return (
      this.usageAdmissions.has(admission) &&
      admission.projectId === projectId &&
      (!remote || remote.state === 'attaching')
    );
  }

  assertUsageWritable(projectId: string, admission?: UsageHandoff): void {
    if (!admission) return this.assertWritable(projectId);
    if (!this.canWriteUsage(projectId, admission))
      throw new ConflictError('Usage handoff admission expired');
    operatorExecution()?.assertWrite(projectId);
  }

  // StorageModule binds this before lifecycle hooks. Constructor injection here
  // would form a cycle when storage injects the gate to guard its writes.
  bindStorage(storage: ProjectWriteGateStorage): void {
    this.storage = storage;
  }

  async onModuleInit(): Promise<void> {
    await this.refresh();
    for (const { projectId, frozenAt } of await this.getStorage().listFrozenProjects()) {
      this.markFrozen(projectId, frozenAt);
    }
    if (this.frozen.size > 0) {
      logger.info({ projectIds: this.frozenProjectIds() }, 'Restored frozen projects');
    }
  }

  async refresh(): Promise<void> {
    const storage = this.getStorage();
    const bindings = (await storage.listRemoteProjectBindings()).filter((binding) =>
      REMOTE_OWNED_STATES.has(binding.state),
    );
    const names = new Map<string, string | null>();
    for (const remoteId of new Set(bindings.map((binding) => binding.remoteId))) {
      names.set(remoteId, await this.readRemoteName(remoteId));
    }
    const next = new Map<string, RemoteOwnedProject>();
    for (const binding of bindings) {
      next.set(binding.projectId, {
        projectId: binding.projectId,
        remoteId: binding.remoteId,
        remoteName: names.get(binding.remoteId) ?? null,
        state: binding.state,
      });
    }
    this.remoteOwned = next;
  }

  private assertLocallyOwned(projectId: string): void {
    const owned = this.remoteOwned.get(projectId);
    if (owned) {
      throw new ProjectRemoteError(projectId, owned.remoteId, owned.remoteName);
    }
  }

  assertTrackReleaseAllowed(projectId: string, connectingRemoteId?: string): void {
    // Connect locks ordinary writes at preflight. Only its own release may run
    // under that binding, and only before the project freeze.
    const owner = this.remoteOwned.get(projectId);
    if (connectingRemoteId !== undefined) {
      if (!owner)
        throw new ConflictError('The Connect binding is missing. Cancel and restart Connect.', {
          projectId,
        });
      if (
        owner.state === 'attaching' &&
        owner.remoteId === connectingRemoteId &&
        !this.isFrozen(projectId)
      )
        return;
    }
    this.assertLocallyOwned(projectId);
  }

  // A launch admitted before a freeze must still undo its own running
  // row. A transfer of ownership, however, forbids changing the mirror.
  assertLaunchCompensationAllowed(projectId: string): void {
    operatorExecution()?.assertWrite(projectId);
    this.assertLocallyOwned(projectId);
  }

  assertWritable(projectId: string | null | undefined): void {
    if (!projectId) return;
    operatorExecution()?.assertWrite(projectId);
    // A home project may also be frozen; the ownership error must name its remote.
    this.assertLocallyOwned(projectId);
    if (this.isFrozen(projectId)) {
      throw new ProjectFrozenError(projectId);
    }
  }

  // Deletion must still admit its own session stops, Git mutations and storage writes.
  isDeleting(projectId: string): boolean {
    return this.deleting.has(projectId);
  }

  assertNotDeleting(projectId: string): void {
    if (this.isDeleting(projectId)) {
      throw new ProjectBeingDeletedError(projectId);
    }
  }

  async withProjectDeletion(projectId: string, remove: () => Promise<void>): Promise<void> {
    this.assertNotDeleting(projectId);
    this.deleting.add(projectId);
    try {
      await remove();
    } finally {
      this.deleting.delete(projectId);
    }
  }

  isWritable(projectId: string): boolean {
    return !this.isFrozen(projectId) && !this.remoteOwned.has(projectId);
  }

  getRemoteOwner(projectId: string): RemoteOwnedProject | null {
    return this.remoteOwned.get(projectId) ?? null;
  }

  hasBlockedProjects(): boolean {
    return this.remoteOwned.size > 0 || this.frozen.size > 0;
  }

  listNonWritableProjectIds(): string[] {
    return [...new Set([...this.frozen.keys(), ...this.remoteOwned.keys()])];
  }

  listRemoteOwnedProjectIds(): string[] {
    return [...this.remoteOwned.keys()];
  }

  isFrozen(projectId: string): boolean {
    return this.frozen.has(projectId);
  }

  frozenProjectIds(): string[] {
    return [...this.frozen.keys()];
  }

  getFrozenAt(projectId: string): string | null {
    return this.frozen.get(projectId) ?? null;
  }

  markFrozen(projectId: string, frozenAt: string): void {
    this.frozen.set(projectId, frozenAt);
  }

  markThawed(projectId: string): void {
    this.frozen.delete(projectId);
  }

  private getStorage(): ProjectWriteGateStorage {
    if (!this.storage) {
      throw new Error('ProjectWriteGate storage is not bound.');
    }
    return this.storage;
  }

  private async readRemoteName(remoteId: string): Promise<string | null> {
    try {
      return (await this.getStorage().getRemote(remoteId)).name;
    } catch (error) {
      if (error instanceof NotFoundError) {
        logger.warn({ remoteId }, 'Binding references a missing remote');
        return null;
      }
      throw error;
    }
  }
}
