import { Inject, Injectable } from '@nestjs/common';
import { STORAGE_SERVICE, type TrackStorage } from '../../storage/interfaces/storage.interface';
import { FileSyncService, projectFolderId } from '../../file-sync/file-sync.service';
import { WorktreesService } from '../../worktrees/worktrees.service';
import {
  REMOTE_HEALTH_PORT,
  type RemoteHealthPort,
  type RemoteHealthState,
} from '../ports/remote-health.port';
import { RemoteHostClient } from './remote-host.client';
import { RemoteOperationStepRefusedError } from './remote-operation.errors';

export const UNKNOWN_VM_LANES_WARNING = 'Lanes on the VM are unknown and may be lost.';

/** Offline, or online with an API key that this PC does not have: no lane call can succeed. */
const cannotReach = (health: RemoteHealthState): boolean =>
  !health.online || health.apiKeyRejected === true;

type WorktreeListing = Awaited<ReturnType<RemoteHostClient['listWorktrees']>>;

@Injectable()
export class RemoteWorktreeGuard {
  constructor(
    @Inject(STORAGE_SERVICE) private readonly storage: TrackStorage,
    private readonly host: RemoteHostClient,
    @Inject(REMOTE_HEALTH_PORT) private readonly health: RemoteHealthPort,
    private readonly files: FileSyncService,
    private readonly worktrees: WorktreesService,
  ) {}

  async assertLocalHandoff(projectId: string, released = false): Promise<boolean> {
    const listing = await this.worktrees.listOnHost(projectId);
    if (!this.checkLanes(projectId, listing)) return false;
    if (!(await this.files.initialFolders(projectId)).some((folder) => folder.kind === 'git')) {
      throw new RemoteOperationStepRefusedError(
        'TRACKS_NEED_GIT_SYNC',
        'Track branches need Git folder sync. Connect requires a shareable .git directory in the project root.',
        { projectId },
      );
    }
    this.assertCleanTracks(projectId, listing, 'this PC', released);
    return true;
  }

  async assertRemoteEmpty(
    remoteId: string,
    projectId: string,
    messages?: { existing: (names: string[]) => string; unknown: string },
  ): Promise<void> {
    const { lanes } = await this.remoteWorktrees(remoteId, projectId, messages?.unknown);
    this.assertEmpty(projectId, lanes, messages?.existing);
  }

  async assertRemoteHandoff(remoteId: string, projectId: string): Promise<boolean> {
    const listing = await this.remoteWorktrees(remoteId, projectId);
    if (!this.checkLanes(projectId, listing)) return false;
    this.assertCleanTracks(projectId, listing, 'the VM');
    await this.requireGitShare(projectId, remoteId);
    return true;
  }

  private checkLanes(projectId: string, { lanes, hasTracks }: WorktreeListing): boolean {
    this.assertEmpty(
      projectId,
      lanes.filter((row) => row.trackId == null),
    );
    return hasTracks === true || lanes.length > 0;
  }

  private assertCleanTracks(
    projectId: string,
    { lanes }: WorktreeListing,
    source: string,
    released = false,
  ): void {
    const tracks = lanes
      .filter(
        ({ inspection }) =>
          released || inspection?.status !== 'clean' || inspection.reason !== null,
      )
      .map(({ name, inspection }) => ({
        name: inspection?.name ?? name,
        reason:
          inspection?.reason ??
          (inspection?.status === 'clean'
            ? 'checkout created after release. Cancel and restart Connect'
            : 'unknown checkout state'),
      }));
    if (tracks.length) {
      throw new RemoteOperationStepRefusedError(
        'TRACKS_DIRTY',
        `Cannot move tracks from ${source}. ${tracks.map(({ name, reason }) => `${name}: ${reason}`).join(', ')}.`,
        { projectId, tracks },
      );
    }
  }

  private async requireGitShare(projectId: string, remoteId?: string): Promise<void> {
    const folders = await this.files.projectFolders(projectId);
    if (
      !folders.some((folder) => folder.kind === 'git') ||
      (remoteId && !(await this.host.syncFolderExists(remoteId, projectFolderId(projectId, 'git'))))
    ) {
      throw new RemoteOperationStepRefusedError(
        'TRACKS_NEED_GIT_SYNC',
        'Track branches need Git folder sync. Restore the Git share before moving these tracks.',
        { projectId },
      );
    }
  }

  private async remoteWorktrees(remoteId: string, projectId: string, unknownMessage?: string) {
    if (!this.health.getState(remoteId).online) {
      throw new RemoteOperationStepRefusedError(
        'REMOTE_OFFLINE',
        'The remote is offline; use a forced Disconnect or reset to keep the last mirrored state.',
        { remoteId },
      );
    }
    try {
      return await this.host.listWorktrees(remoteId, projectId);
    } catch {
      throw new RemoteOperationStepRefusedError(
        'LANES_UNKNOWN',
        unknownMessage ??
          'The VM lanes and tracks could not be checked. Restore the VM connection and try again.',
        { remoteId, projectId },
      );
    }
  }

  async freezeRemoteEmpty(
    remoteId: string,
    projectId: string,
    recordFreeze: () => Promise<void>,
  ): Promise<string | null> {
    if (cannotReach(this.health.getState(remoteId))) return this.offlineWarning(projectId);
    await recordFreeze();
    try {
      await this.host.setLaneAdmission(remoteId, projectId, true);
      await this.assertRemoteHandoff(remoteId, projectId);
      return null;
    } catch (error) {
      if (error instanceof RemoteOperationStepRefusedError && error.code !== 'LANES_UNKNOWN')
        throw error;
      if (await this.unreachable(remoteId)) return this.offlineWarning(projectId);
      if (error instanceof RemoteOperationStepRefusedError) throw error;
      throw new RemoteOperationStepRefusedError(
        'LANES_UNKNOWN',
        'The VM lane admission could not be closed. Restore the VM connection and try again.',
        { remoteId, projectId },
      );
    }
  }

  private async offlineWarning(projectId: string): Promise<string> {
    if ((await this.storage.listTracks(projectId)).length) await this.requireGitShare(projectId);
    return UNKNOWN_VM_LANES_WARNING;
  }

  async thawRemoteAdmission(remoteId: string, projectId: string): Promise<boolean> {
    try {
      await this.host.setLaneAdmission(remoteId, projectId, false);
      return true;
    } catch (error) {
      // Keep the durable freeze record when an unreachable host cannot acknowledge cleanup.
      if (await this.unreachable(remoteId)) return false;
      throw error;
    }
  }

  private async unreachable(remoteId: string): Promise<boolean> {
    try {
      return cannotReach(await this.health.refresh(remoteId));
    } catch {
      return false;
    }
  }

  private assertEmpty(
    projectId: string,
    lanes: { name: string }[],
    message = (names: string[]) =>
      `Remove the project lanes before handing off: ${names.join(', ')}.`,
  ): void {
    if (lanes.length > 0) {
      const names = lanes.map((lane) => lane.name);
      throw new RemoteOperationStepRefusedError('LANES_EXIST', message(names), {
        projectId,
        names,
      });
    }
  }
}
