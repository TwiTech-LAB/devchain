import type {
  FolderSyncStatus,
  SyncFolderPatch,
  SyncStatusOptions,
} from '../../../file-sync/file-sync.dto';
import { FakeFileSyncService } from '../../../file-sync/testing/fake-file-sync.service';
import type { GitFence } from '../../git-coordinator/git-coordinator.dto';
import type { FolderPairSideAdapter } from '../folder-pair';

type StatusStep = (status: FolderSyncStatus) => FolderSyncStatus | Promise<FolderSyncStatus>;

type Mutation = { folderId: string; fence?: GitFence } & (
  | { kind: 'scan'; signal?: AbortSignal }
  | { kind: 'update'; patch: SyncFolderPatch }
  | { kind: 'override' | 'remove' | 'revert' }
);

export class FakeFolderPairSide implements FolderPairSideAdapter {
  readonly statusReads: { folderId: string; peerDeviceId?: string; options?: SyncStatusOptions }[] =
    [];
  readonly mutations: Mutation[] = [];
  private readonly statusSteps = new Map<string, StatusStep[]>();

  constructor(readonly files = new FakeFileSyncService()) {}

  scriptStatus(folderId: string, ...steps: StatusStep[]): void {
    this.statusSteps.set(folderId, steps);
  }

  deviceId(): string {
    return this.files.device().deviceId;
  }

  async status(folderId: string, peerDeviceId?: string, options?: SyncStatusOptions) {
    this.statusReads.push({ folderId, peerDeviceId, options });
    const step = this.statusSteps.get(folderId)?.shift();
    const status = await this.files.status(folderId, peerDeviceId, options);
    return step ? step(status) : status;
  }

  configuration(folderId: string) {
    return this.files.folderConfiguration(folderId);
  }

  localChanges(folderId: string) {
    return this.files.localChanges(folderId);
  }

  scan(folderId: string, fence?: GitFence, signal?: AbortSignal): Promise<void> {
    this.mutations.push({ kind: 'scan', folderId, fence, signal });
    return this.files.rescan(folderId, signal);
  }

  override(folderId: string, fence?: GitFence): Promise<void> {
    this.mutations.push({ kind: 'override', folderId, fence });
    return this.files.override(folderId);
  }

  update(folderId: string, patch: SyncFolderPatch, fence?: GitFence): Promise<void> {
    this.mutations.push({ kind: 'update', folderId, fence, patch });
    return this.files.updateFolder(folderId, patch);
  }

  remove(folderId: string, fence?: GitFence): Promise<void> {
    this.mutations.push({ kind: 'remove', folderId, fence });
    return this.files.removeFolder(folderId);
  }

  async revert(
    folderId: string,
    fence: GitFence | undefined,
    beforeSend: () => void,
  ): Promise<void> {
    beforeSend();
    this.mutations.push({ kind: 'revert', folderId, fence });
    await this.files.revertLocalChanges(folderId);
  }
}
