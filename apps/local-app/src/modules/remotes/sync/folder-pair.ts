import { Injectable } from '@nestjs/common';
import {
  revertibleReceiveOnlyCount,
  type FolderSyncStatus,
  type ReceiveOnlyChanges,
  type SyncFolderConfiguration,
  type SyncFolderPatch,
  type SyncStatusOptions,
} from '../../file-sync/file-sync.dto';
import {
  FileSyncService,
  gitFolderProjectId,
  projectFolderId,
  senderIndexReached,
} from '../../file-sync/file-sync.service';
import { SyncthingRestError } from '../../file-sync/syncthing-rest.client';
import type { GitCoordinatorStatus, GitFence } from '../git-coordinator/git-coordinator.dto';
import { GitOwnerStore } from '../git-owner.store';
import { RemoteHostClient } from '../operations/remote-host.client';
import { RemoteHostRequestError } from '../transport/host-transport';
import { directRead, type VmRead } from './remote-routine-scheduler.service';

export type FolderSide = 'home' | 'vm';

/** The VM Git record when either side shares the project's Git folder. */
export async function sharedGitStatus(
  files: Pick<FileSyncService, 'projectFolders'>,
  host: Pick<RemoteHostClient, 'syncFolderExists' | 'gitCoordinatorStatus'>,
  projectId: string,
  remoteId: string,
  read: VmRead = directRead,
): Promise<GitCoordinatorStatus | undefined> {
  const folders = await files.projectFolders(projectId);
  const shared =
    folders.some(({ kind }) => kind === 'git') ||
    (await read(() => host.syncFolderExists(remoteId, projectFolderId(projectId, 'git'))));
  if (shared) return read(() => host.gitCoordinatorStatus(remoteId, projectId));
}

export interface FolderPairSideAdapter {
  deviceId(): string | Promise<string>;
  status(
    folderId: string,
    peerDeviceId?: string,
    options?: SyncStatusOptions,
  ): Promise<FolderSyncStatus>;
  configuration(folderId: string): Promise<SyncFolderConfiguration>;
  localChanges(folderId: string): Promise<ReceiveOnlyChanges>;
  scan(
    folderId: string,
    fence?: GitFence,
    signal?: AbortSignal,
    waitForSlowScan?: boolean,
  ): Promise<void>;
  override(folderId: string, fence?: GitFence): Promise<void>;
  update(folderId: string, patch: SyncFolderPatch, fence?: GitFence): Promise<void>;
  remove(folderId: string, fence?: GitFence): Promise<void>;
  revert(folderId: string, fence: GitFence | undefined, beforeSend: () => void): Promise<void>;
}

interface StatusOptions extends SyncStatusOptions {
  peer?: true | string;
}

interface ScanOptions {
  signal?: AbortSignal;
  fence?: GitFence;
  /**
   * Waits for a VM scan until the time limit of its route, not only 300 s. Only a step of an
   * operation sets it: a forced Disconnect and a stop of the app wait for a running upkeep scan.
   */
  waitForSlowScan?: boolean;
}

interface UpdateOptions {
  missingOk?: boolean;
  /** Skip VM updates during a forced disconnect or its cancellation. */
  force?: boolean;
  fence?: GitFence;
}

interface RevertOptions {
  receiverStatus: FolderSyncStatus;
  stop: AbortSignal | (() => boolean);
  fence?: GitFence;
  /** Called when the request is dispatched, before its outcome is known. */
  onDispatch?: () => void;
}

const REVERT_DEFERRED = new Error('Revert deferred by caller');

export class FolderPair {
  constructor(
    private readonly sides: Record<FolderSide, FolderPairSideAdapter>,
    private readonly gitOwner: Pick<GitOwnerStore, 'fence'>,
  ) {}

  async status(
    side: FolderSide,
    folderId: string,
    { peer, ...options }: StatusOptions = {},
  ): Promise<FolderSyncStatus> {
    const peerDeviceId = peer === true ? await this.sides[opposite(side)].deviceId() : peer;
    return this.sides[side].status(folderId, peerDeviceId, options);
  }

  configuration(side: FolderSide, folderId: string): Promise<SyncFolderConfiguration> {
    return this.sides[side].configuration(folderId);
  }

  localChanges(side: FolderSide, folderId: string): Promise<ReceiveOnlyChanges> {
    return this.sides[side].localChanges(folderId);
  }

  scan(
    side: FolderSide,
    folderId: string,
    { signal, fence, waitForSlowScan }: ScanOptions = {},
  ): Promise<void> {
    return this.sides[side].scan(
      folderId,
      this.mutationFence(side, folderId, fence),
      side === 'home' ? signal : undefined,
      waitForSlowScan,
    );
  }

  override(side: FolderSide, folderId: string, fence?: GitFence): Promise<void> {
    return this.sides[side].override(folderId, this.mutationFence(side, folderId, fence));
  }

  async update(
    side: FolderSide,
    folderId: string,
    patch: SyncFolderPatch,
    { missingOk, force, fence }: UpdateOptions = {},
  ): Promise<void> {
    if (force && side === 'vm') return;
    const mutationFence = this.mutationFence(side, folderId, fence);
    try {
      await this.sides[side].update(folderId, patch, mutationFence);
    } catch (error) {
      if (missingOk && isMissingFolder(error)) return;
      throw error;
    }
  }

  remove(side: FolderSide, folderId: string, fence?: GitFence): Promise<void> {
    return this.sides[side].remove(folderId, this.mutationFence(side, folderId, fence));
  }

  async revertReceiver(
    receiver: FolderSide,
    folderId: string,
    { receiverStatus, stop, fence, onDispatch }: RevertOptions,
  ): Promise<'clean' | 'reverted' | 'deferred'> {
    if (revertibleReceiveOnlyCount(receiverStatus) === 0) return 'clean';

    const sender = await this.status(opposite(receiver), folderId, { peer: true });
    if (!canContinue(stop)) return 'deferred';

    const ready =
      senderIndexReached(sender, receiverStatus) &&
      sender.needTotalItems === 0 &&
      sender.peer?.remoteState === 'valid' &&
      receiverStatus.needTotalItems <= (receiverStatus.pullErrors ?? 0);
    if (!ready) return 'deferred';

    const mutationFence = this.mutationFence(receiver, folderId, fence);
    try {
      await this.sides[receiver].revert(folderId, mutationFence, () => {
        if (!canContinue(stop)) throw REVERT_DEFERRED;
        onDispatch?.();
      });
    } catch (error) {
      if (error === REVERT_DEFERRED) return 'deferred';
      throw error;
    }
    return 'reverted';
  }

  private mutationFence(
    side: FolderSide,
    folderId: string,
    fence?: GitFence,
  ): GitFence | undefined {
    const projectId = side === 'vm' ? gitFolderProjectId(folderId) : null;
    return projectId === null ? undefined : (fence ?? this.gitOwner.fence(projectId));
  }
}

export function opposite(side: FolderSide): FolderSide {
  return side === 'home' ? 'vm' : 'home';
}

/** A side answered 404: Syncthing has no such folder, or the VM route found none. */
export function isMissingFolder(error: unknown): boolean {
  return (
    (error instanceof SyncthingRestError || error instanceof RemoteHostRequestError) &&
    error.status === 404
  );
}

function canContinue(stop: RevertOptions['stop']): boolean {
  if (typeof stop === 'function') return stop();
  stop.throwIfAborted();
  return true;
}

@Injectable()
export class FolderPairs {
  constructor(
    private readonly files: FileSyncService,
    private readonly host: RemoteHostClient,
    private readonly gitOwner: GitOwnerStore,
  ) {}

  /** Use a new pair for each tick or operation step because resetting a VM changes its device ID. */
  for(remoteId: string, read: VmRead = directRead): FolderPair {
    return new FolderPair(
      { home: homeSide(this.files), vm: vmSide(this.host, remoteId, read) },
      this.gitOwner,
    );
  }
}

function homeSide(files: FileSyncService): FolderPairSideAdapter {
  return {
    deviceId: () => files.device().deviceId,
    status: (folderId, peerDeviceId, options) => files.status(folderId, peerDeviceId, options),
    configuration: (folderId) => files.folderConfiguration(folderId),
    localChanges: (folderId) => files.localChanges(folderId),
    scan: (folderId, _fence, signal) => files.rescan(folderId, signal),
    override: (folderId) => files.override(folderId),
    update: (folderId, patch) => files.updateFolder(folderId, patch),
    remove: (folderId) => files.removeFolder(folderId),
    revert: (folderId, _fence, beforeSend) => files.revertLocalChanges(folderId, beforeSend),
  };
}

function vmSide(host: RemoteHostClient, remoteId: string, read: VmRead): FolderPairSideAdapter {
  let deviceLookup: Promise<string> | undefined;
  return {
    deviceId: () =>
      (deviceLookup ??= read(() => host.syncDevice(remoteId))
        .then((device) => device.deviceId)
        .catch((error: unknown) => {
          deviceLookup = undefined;
          throw error;
        })),
    status: (folderId, peerDeviceId, options) =>
      read(() => host.syncStatus(remoteId, folderId, peerDeviceId, options)),
    configuration: (folderId) => read(() => host.syncFolderConfiguration(remoteId, folderId)),
    localChanges: (folderId) => read(() => host.syncLocalChanges(remoteId, folderId)),
    scan: (folderId, fence, _signal, waitForSlowScan) =>
      host.syncScan(remoteId, folderId, fence, waitForSlowScan),
    override: (folderId, fence) => host.syncOverride(remoteId, folderId, fence),
    update: (folderId, patch, fence) => host.syncFolderType(remoteId, folderId, patch, fence),
    remove: (folderId, fence) => host.syncRemoveFolder(remoteId, folderId, fence),
    revert: (folderId, fence, beforeSend) => host.syncRevert(remoteId, folderId, fence, beforeSend),
  };
}
