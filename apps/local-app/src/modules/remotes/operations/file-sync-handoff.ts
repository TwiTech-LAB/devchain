import { Inject, Injectable } from '@nestjs/common';
import { GitOwnerStore, type GitOwner } from '../git-owner.store';
import { hostname } from 'node:os';
import { AppError } from '../../../common/errors/error-types';
import { createLogger } from '../../../common/logging/logger';
import {
  codeIgnores,
  gitIgnores,
  isTransientSyncError,
  RemoteNeedSchema,
  ConflictBaselineSchema,
  CONFLICT_BASELINE_MAX,
  RECEIVE_ONLY_SAMPLE_MAX,
  revertibleReceiveOnlyCount,
  shareFolderIdOf,
  type FolderSyncStatus,
  type SyncFolderRequest,
} from '../../file-sync/file-sync.dto';
import {
  FileSyncService,
  FileSyncTimeoutError,
  codeFolderId,
  projectFolderList,
  senderIndexReached,
  evaluateCompletion,
  type FolderNeed,
  type ProjectFolder,
  type SyncedFolder,
  type SyncProgress,
} from '../../file-sync/file-sync.service';
import { FileSyncManagedExclusionsStore } from '../../file-sync/file-sync-managed-exclusions.store';
import { HomeGitGuardService } from '../../file-sync/home-git-guard.service';
import { projectRepository } from '../../file-sync/project-repository';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import { INITIAL_GIT_FENCE, RemoteHostClient } from './remote-host.client';
import { requireProjectId, type RemoteOperationStepRun } from './remote-operation.types';
import type { GitCoordinatorRecord, GitFence } from '../git-coordinator/git-coordinator.dto';
import { HomeGitWriteService } from '../git-writes/home-git-write.service';
import {
  FolderPairs,
  opposite,
  sharedGitStatus,
  type FolderPair,
  type FolderSide,
} from '../sync/folder-pair';
import { RemoteOperationStepRefusedError } from './remote-operation.errors';
import { deleteSyncthingTempFiles } from './syncthing-temp-cleanup';

const logger = createLogger('FileSyncHandoff');

/** How long a sync may run before its step fails; the step can be retried. */
const SYNC_TIMEOUT_MS = 30 * 60_000;
/** A share copy has no size bound, so it fails only after this long without progress. */
export const SHARE_STALL_TIMEOUT_MS = 10 * 60_000;
const CONNECT_TIMEOUT_MS = 60_000;
const POLL_MS = 500;
const GIT_SETTLE_TIMEOUT_MS = 2 * 60_000;
const GIT_RECOVERY_PENDING = 'GIT_RECOVERY_PENDING';
const GIT_RECOVERY_MESSAGE = 'This PC is saving Git work that the VM replaced.';
const DISCONNECT_RETRY_AFTER_RECOVERY = `${GIT_RECOVERY_MESSAGE} Run the Disconnect again after the recovery finishes.`;
const CANCEL_DISCONNECT_FOR_RECOVERY = `${GIT_RECOVERY_MESSAGE} Cancel the Disconnect, then try again after the recovery finishes.`;
const FORCE_SYNC_START_RECOVERY_PENDING = `${GIT_RECOVERY_MESSAGE} Start Force sync again after the recovery finishes. If it never finishes, select Disconnect. If the Disconnect also stops for Git recovery, open it in Activity and select Force disconnect.`;
const FORCE_SYNC_RECOVERY_PENDING = `${GIT_RECOVERY_MESSAGE} Select Retry after the recovery finishes. If it never finishes, select Force disconnect on the project row.`;

/**
 * Refuses a Force sync start while Git recovery is pending. No operation exists yet, so the
 * project row offers only Disconnect. A Disconnect that stops for the same recovery fails, and
 * its failed operation offers Force disconnect.
 */
export function forceSyncStartRecoveryPending(): AppError {
  return new AppError(FORCE_SYNC_START_RECOVERY_PENDING, GIT_RECOVERY_PENDING, 409);
}

/** What the file-sync steps keep in `operation.details.fileSync`. */
export interface FileSyncDetails {
  folders: Record<string, SyncProgress>;
}

/** What a forced disconnect may leave behind: per folder, what home had not received. */
export type FileSyncLoss = { folders: FolderNeed[] } | 'unknown';

export class FileSyncNotConnectedError extends AppError {
  constructor(address: string) {
    super(
      `Syncthing at home could not connect to the remote's Syncthing at ${address}.`,
      'FILE_SYNC_NOT_CONNECTED',
      502,
      { address },
    );
  }
}

type Devices = Record<FolderSide, string>;
/** How a sync error message names each side. */
const SIDE_NAMES: Record<FolderSide, string> = { home: 'this PC', vm: 'the VM' };

/** The receiver's files a copy replaced or deleted. */
export interface ReplacedReport {
  count: number;
  sample: string[];
}

export interface ForceSyncDetails {
  backups: { side: 'home' | 'vm'; kind: ProjectFolder['kind']; path: string }[];
  replaced?: ReplacedReport;
  verified: boolean;
}

/** What the share steps keep in `operation.details.shareFolder`. */
export interface ShareFolderCopyDetails {
  /** The VM folder that keeps the files the first copy replaced or deleted there. */
  backupPath?: string;
  replaced?: ReplacedReport;
  verified?: boolean;
}

/** A shared user folder as the share steps receive it. */
export interface ShareFolderInput {
  shareId: string;
  path: string;
  ignores: string[];
}

/** How long a copy wait may last: from its start, or, with `stall`, from its last progress. */
interface WaitLimit {
  timeoutMs: number;
  stall: boolean;
}

const SYNC_WAIT: WaitLimit = { timeoutMs: SYNC_TIMEOUT_MS, stall: false };

/** One copy that rebuilds both indexes of some folders from one side. */
interface FolderCopy<F extends SyncedFolder> {
  folders: F[];
  sender: FolderSide;
  /** Creates both sides paused: the sender `sendonly`, the receiver `receiveonly` with a backup. */
  create(folder: F, devices: Devices): Promise<void>;
  wait: WaitLimit;
  signal?: AbortSignal;
  /** What an earlier attempt recorded, so a Retry keeps its evidence. */
  earlier?: ReplacedReport;
  record(replaced: ReplacedReport): Promise<void>;
  /** Names the copy in its failure message, for example "Force sync". */
  label: string;
}

function forceErrors(status: FolderSyncStatus) {
  const failures = (status.fileErrors ?? []).filter((file) => !isTransientSyncError(file.error));
  return {
    failures,
    failed:
      failures.length > 0 ||
      (status.errors ?? 0) > (status.fileErrors?.length ?? 0) ||
      (!!status.error && !isTransientSyncError(status.error)),
  };
}

/** Handoffs keep code two-way while Git metadata flows from its saved owner. */
@Injectable()
export class FileSyncHandoff {
  /**
   * One controller per cancellable run (Connect, share copy, final sync of a Disconnect), so
   * cancellation ends pairing, Git settlement, scans (see `waitAll`) and completion waits. A
   * controller leaves the map only while it is still the current one, so a superseded run cannot
   * drop a newer one.
   */
  private readonly active = new Map<string, AbortController>();

  constructor(
    private readonly fileSync: FileSyncService,
    private readonly host: RemoteHostClient,
    private readonly managedExclusions: FileSyncManagedExclusionsStore,
    private readonly guard: HomeGitGuardService,
    private readonly processExecutor: ProcessExecutor,
    private readonly gitOwner: GitOwnerStore,
    private readonly homeGit: HomeGitWriteService,
    @Inject(FolderPairs) private readonly folderPairs: Pick<FolderPairs, 'for'>,
  ) {}

  /** Stops a cancellable run at its next cancellation boundary; without one it does nothing. */
  interrupt(operationId: string, reason = 'The Connect was cancelled.'): void {
    this.active.get(operationId)?.abort(new Error(reason));
  }

  /**
   * Connect merges code when both records predate the attempt; otherwise home
   * replaces the VM copy. Git always follows home's copy until the flip.
   */
  async initial(run: RemoteOperationStepRun, projectId: string): Promise<void> {
    const controller = new AbortController();
    this.active.set(run.operation.id, controller);
    try {
      const { remoteId } = run.operation;
      const pair = this.folderPairs.for(remoteId);
      const ignores = this.syncIgnores(projectId);
      // The persisted step-start marker owns cancellation cleanup even when
      // this request changes hooks but loses its response.
      const { removed } = await this.host.removeGitGuard(
        remoteId,
        projectId,
        {},
        this.gitOwner.fence(projectId),
      );
      if (removed) await run.progress({ vmGuardRemoved: true });
      controller.signal.throwIfAborted();
      const codeId = codeFolderId(projectId);
      if (run.details.fileSyncMode !== 'merge' && run.details.fileSyncMode !== 'reset') {
        const [homeFolders, hostExists] = await Promise.all([
          this.fileSync.projectFolders(projectId),
          this.host.syncFolderExists(remoteId, codeId),
        ]);
        await run.progress(
          {
            fileSyncMode:
              hostExists && homeFolders.some((folder) => folder.id === codeId) ? 'merge' : 'reset',
          },
          { durable: true },
        );
      }
      controller.signal.throwIfAborted();
      const merge = run.details.fileSyncMode === 'merge';
      const devices = await this.pair(remoteId, controller.signal);
      const folders = await this.fileSync.initialFolders(projectId);
      if (run.details.hasTracks && !folders.some((folder) => folder.kind === 'git')) {
        throw new RemoteOperationStepRefusedError(
          'TRACKS_NEED_GIT_SYNC',
          'The Git folder is no longer available to sync the track branches.',
        );
      }
      for (const folder of folders) {
        const request = {
          projectId,
          kind: folder.kind,
          ignores: folder.kind === 'code' ? ignores : gitIgnores(false),
          paused: true,
        };
        const mergeCode = merge && folder.kind === 'code';
        if (mergeCode) await pair.update('home', folder.id, { paused: true });
        else
          await this.fileSync.ensureFolder({
            ...request,
            type: 'sendonly',
            peerDeviceId: devices.vm,
          });
        const vmRequest: SyncFolderRequest = {
          ...request,
          type: mergeCode ? 'sendreceive' : 'receiveonly',
          peerDeviceId: devices.home,
        };
        await this.createVmFolder(remoteId, vmRequest, INITIAL_GIT_FENCE);
      }
      if (merge) {
        await pair.update('vm', codeId, { paused: false });
        controller.signal.throwIfAborted();
        await pair.scan('vm', codeId, { waitForSlowScan: true });
        await this.waitVmIdle(pair, codeId, controller.signal);
        if (
          run.details.vmEdits === undefined &&
          run.details.fileSyncConflictBaseline === undefined
        ) {
          const vmEdits = await this.host.syncRemoteNeed(remoteId, codeId, devices.home);
          const homeBaseline = await this.fileSync.conflictBaseline(
            projectId,
            ignores,
            controller.signal,
          );
          const paths = new Set([
            ...vmEdits.conflictPaths,
            ...(homeBaseline.baselineOverCap ? [] : homeBaseline.paths),
          ]);
          const fileSyncConflictBaseline =
            homeBaseline.baselineOverCap ||
            vmEdits.conflictsOverCap ||
            paths.size > CONFLICT_BASELINE_MAX
              ? { baselineOverCap: true }
              : { baselineOverCap: false, paths: [...paths] };
          await run.progress({ vmEdits, fileSyncConflictBaseline }, { durable: true });
        } else {
          RemoteNeedSchema.parse(run.details.vmEdits);
          ConflictBaselineSchema.parse(run.details.fileSyncConflictBaseline);
        }
        controller.signal.throwIfAborted();
        await this.fileSync.ensureFolder({
          projectId,
          kind: 'code',
          ignores,
          paused: true,
          type: 'sendreceive',
          peerDeviceId: devices.vm,
        });
      }
      await this.unpauseAll(pair, folders);
      await this.waitAll(run, pair, folders, {
        sender: 'home',
        devices,
        symmetricCode: merge,
        signal: controller.signal,
      });
      if (merge) {
        const fileSyncConflicts = await this.fileSync.conflicts(
          projectId,
          ConflictBaselineSchema.parse(run.details.fileSyncConflictBaseline),
          ignores,
          controller.signal,
        );
        await run.progress({ fileSyncConflicts });
      }
    } finally {
      if (this.active.get(run.operation.id) === controller) this.active.delete(run.operation.id);
    }
  }

  /** Connect's preflight: home's Syncthing must run before Connect changes anything. */
  async ensureAvailable(): Promise<void> {
    await this.fileSync.ensureAvailable();
  }

  /**
   * Runs `git init` at home when the root has no usable repository; a partial `.git`
   * from a failed attempt counts as missing (`projectRepository`). Returns whether it ran.
   */
  async ensureRepository(projectId: string): Promise<boolean> {
    const root = await this.fileSync.folderPath(projectId);
    if ((await projectRepository(root)) !== 'missing') return false;
    const result = await this.processExecutor.run({
      argv: ['git', 'init'],
      mode: 'pipe',
      cwd: root,
      timeout: 30_000,
    });
    if (!result.success) {
      throw new AppError(
        result.stderr.trim() ||
          result.stdout.trim() ||
          'Could not create a Git repository on this PC.',
        'GIT_INIT_FAILED',
        500,
      );
    }
    return true;
  }

  /** Connect: keep code two-way, then switch git to remote ownership, receiver first. */
  async flipToHost(run: RemoteOperationStepRun, projectId: string): Promise<void> {
    const { remoteId } = run.operation;
    const folders = await this.fileSync.projectFolders(projectId);
    await this.hostDirections(this.folderPairs.for(remoteId), folders, 'vm', false);
    if (folders.some((folder) => folder.kind === 'git')) {
      const guardWarning = await this.guard.install(projectId, remoteId);
      if (guardWarning) await run.progress({ guardWarning });
    }
  }

  /** Rebuilds both indexes from the selected source; Retry repeats the whole copy. */
  async forceCopy(
    run: RemoteOperationStepRun,
    projectId: string,
    sender: FolderSide,
    kinds: readonly ProjectFolder['kind'][],
  ): Promise<void> {
    const { remoteId, id: operationId } = run.operation;
    const folders = projectFolderList(projectId, kinds);
    const receiver = opposite(sender);
    const backups: ForceSyncDetails['backups'] = [];
    for (const folder of folders) {
      const request = { projectId, kind: folder.kind, forceCopy: { operationId } };
      const { path } =
        receiver === 'home'
          ? await this.fileSync.forceCopyBackup(request)
          : await this.host.syncForceCopyBackup(remoteId, request);
      backups.push({ side: receiver, kind: folder.kind, path });
    }
    await this.forceProgress(run, { backups, verified: false });
    await this.followVmGit(remoteId, projectId, { forceSync: true });
    await this.guard.remove(projectId, { refreshIndex: false });
    await this.host.removeGitGuard(remoteId, projectId, {}, this.gitOwner.fence(projectId));
    const ignores = this.syncIgnores(projectId);
    await run.progress({ forceSyncSharesMayBeRemoved: true }, { durable: true });
    await this.copyFolders(run, {
      folders,
      sender,
      create: async (folder, devices) => {
        const request = {
          projectId,
          kind: folder.kind,
          ignores: folder.kind === 'code' ? ignores : gitIgnores(false),
          paused: true,
        };
        await this.fileSync.ensureFolder({
          ...request,
          type: sender === 'home' ? 'sendonly' : 'receiveonly',
          peerDeviceId: devices.vm,
          ...(receiver === 'home' && { forceCopy: { operationId } }),
        });
        const vmRequest: SyncFolderRequest = {
          ...request,
          type: sender === 'vm' ? 'sendonly' : 'receiveonly',
          peerDeviceId: devices.home,
          ...(receiver === 'vm' && { forceCopy: { operationId } }),
        };
        await this.createVmFolder(remoteId, vmRequest);
      },
      wait: SYNC_WAIT,
      earlier: this.forceDetails(run).replaced as ForceSyncDetails['replaced'],
      record: (replaced) => this.forceProgress(run, { replaced }),
      label: 'Force sync',
    });
    await this.forceProgress(run, { verified: true });
  }

  /**
   * Share step "copy": this PC's files replace the VM folder, whose replaced and deleted files go
   * to a backup on the VM. Removing both folders first drops any old index, so VM-only and
   * VM-newer files cannot survive. A cancel stops the waits.
   */
  async copyShare(run: RemoteOperationStepRun, share: ShareFolderInput): Promise<void> {
    const controller = new AbortController();
    this.active.set(run.operation.id, controller);
    try {
      const { remoteId, id: operationId } = run.operation;
      const backup = { operationId };
      const folderId = shareFolderIdOf(share.shareId);
      const backupPath =
        this.shareDetails(run).backupPath ??
        (await this.host.syncShareBackup(remoteId, { shareId: share.shareId, backup })).path;
      await this.shareProgress(run, { backupPath, verified: false });
      const request = { path: share.path, ignores: share.ignores, paused: true };
      await this.copyFolders(run, {
        folders: [{ id: folderId, kind: 'share' }],
        sender: 'home',
        create: async (_folder, devices) => {
          await this.fileSync.ensureShareFolder(
            { ...request, type: 'sendonly', peerDeviceId: devices.vm },
            { createMissing: false },
          );
          const created = await this.host.syncShareFolder(remoteId, {
            ...request,
            type: 'receiveonly',
            peerDeviceId: devices.home,
            backup,
          });
          assertSameShare(created.id, folderId);
        },
        wait: { timeoutMs: SHARE_STALL_TIMEOUT_MS, stall: true },
        signal: controller.signal,
        earlier: this.shareDetails(run).replaced,
        record: (replaced) => this.shareProgress(run, { replaced }),
        label: 'Sharing the folder',
      });
      await this.shareProgress(run, { verified: true });
    } finally {
      if (this.active.get(run.operation.id) === controller) this.active.delete(run.operation.id);
    }
  }

  /**
   * Share step "sync": both folders again without a backup, two-way, the VM first. Only a new
   * folder configuration drops the trashcan versioning; a type change keeps it.
   */
  async syncShareBothWays(run: RemoteOperationStepRun, share: ShareFolderInput): Promise<void> {
    if (this.shareDetails(run).verified !== true)
      throw new AppError(
        'The first copy of the folder has not been verified.',
        'SHARE_COPY_NOT_VERIFIED',
        409,
      );
    const { remoteId } = run.operation;
    const folderId = shareFolderIdOf(share.shareId);
    const devices = await this.pair(remoteId);
    const request = {
      path: share.path,
      ignores: share.ignores,
      type: 'sendreceive' as const,
      paused: true,
    };
    const created = await this.host.syncShareFolder(remoteId, {
      ...request,
      peerDeviceId: devices.home,
    });
    assertSameShare(created.id, folderId);
    await this.fileSync.ensureShareFolder(
      { ...request, peerDeviceId: devices.vm },
      { createMissing: false },
    );
    await this.unpauseAll(this.folderPairs.for(remoteId), [{ id: folderId, kind: 'share' }]);
  }

  /**
   * Stops sharing the folder on both sides; files stay. Returns why the VM folder was not
   * removed; the next share of the path removes it first.
   */
  async removeShare(remoteId: string, shareId: string): Promise<string | null> {
    const pair = this.folderPairs.for(remoteId);
    const folderId = shareFolderIdOf(shareId);
    await pair.remove('home', folderId);
    try {
      await pair.remove('vm', folderId);
      return null;
    } catch (error) {
      logger.warn({ remoteId, folderId }, 'Remote share folder was not removed');
      return error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * Removing both folders first drops the old Syncthing indexes. The fresh source index must
   * reach the receiver before Override.
   */
  private async copyFolders<F extends SyncedFolder>(
    run: RemoteOperationStepRun,
    copy: FolderCopy<F>,
  ): Promise<void> {
    const { remoteId } = run.operation;
    const { folders, sender, signal } = copy;
    const pair = this.folderPairs.for(remoteId);
    const receiver = opposite(sender);
    for (const folder of folders) {
      await pair.remove('home', folder.id);
      await pair.remove('vm', folder.id);
    }
    const devices = await this.pair(remoteId, signal);
    for (const folder of folders) await copy.create(folder, devices);
    await this.unpauseAll(pair, folders);
    for (const folder of folders) {
      signal?.throwIfAborted();
      await Promise.all([
        pair.scan(sender, folder.id, { signal, waitForSlowScan: true }),
        pair.scan(receiver, folder.id, { signal, waitForSlowScan: true }),
      ]);
    }
    for (const folder of folders) {
      await this.waitBarrier(pair, folder.id, sender, copy.wait, signal);
      await pair.override(sender, folder.id);
    }
    const replaced: ReplacedReport = { count: 0, sample: [] };
    for (const folder of folders) {
      const changed = await pair.localChanges(receiver, folder.id);
      replaced.count += changed.count;
      replaced.sample.push(
        ...changed.sample
          .slice(0, RECEIVE_ONLY_SAMPLE_MAX - replaced.sample.length)
          .map((name) => (folder.kind === 'git' ? `.git/${name}` : name)),
      );
    }
    // A Retry sees only what earlier attempts did not revert, and a replay sees the same
    // files again: keep the larger count, so earlier evidence stays and nothing counts twice.
    if (copy.earlier) {
      replaced.count = Math.max(replaced.count, copy.earlier.count);
      replaced.sample = [...new Set([...copy.earlier.sample, ...replaced.sample])].slice(
        0,
        RECEIVE_ONLY_SAMPLE_MAX,
      );
    }
    await copy.record(replaced);
    let waitError: unknown;
    try {
      await this.waitAll(run, pair, folders, {
        sender,
        devices,
        wait: copy.wait,
        signal,
      });
    } catch (error) {
      waitError = error;
    }
    signal?.throwIfAborted();
    // After a failed wait, one read is enough to report what is wrong.
    await this.verifyCopy(
      pair,
      folders,
      sender,
      devices,
      copy.label,
      waitError ? undefined : { timeoutMs: copy.wait.timeoutMs, signal },
    );
    if (waitError) throw waitError;
  }

  /** Restores complete connected records, including any missing after a restart. */
  async restoreConnected(
    run: RemoteOperationStepRun,
    projectId: string,
    kinds: readonly ProjectFolder['kind'][],
  ): Promise<void> {
    if (this.forceDetails(run).verified !== true)
      throw new AppError('Force sync has not verified the copy.', 'FORCE_SYNC_NOT_VERIFIED', 409);
    const { remoteId } = run.operation;
    const owner = await this.followVmGit(remoteId, projectId, { forceSync: true });
    const devices = await this.pair(remoteId);
    const folders = projectFolderList(projectId, kinds);
    const ignores = this.syncIgnores(projectId);
    for (const folder of folders) {
      const request = {
        projectId,
        kind: folder.kind,
        ignores: folder.kind === 'code' ? ignores : gitIgnores(true),
        paused: true,
      };
      const ensureHome = () =>
        this.fileSync.ensureFolder({
          ...request,
          type:
            folder.kind === 'code' ? 'sendreceive' : owner === 'home' ? 'sendonly' : 'receiveonly',
          peerDeviceId: devices.vm,
        });
      const ensureHost = () =>
        this.createVmFolder(remoteId, {
          ...request,
          type:
            folder.kind === 'code' ? 'sendreceive' : owner === 'vm' ? 'sendonly' : 'receiveonly',
          peerDeviceId: devices.home,
        });
      if (folder.kind === 'git' && owner === 'home') {
        await ensureHost();
        await ensureHome();
      } else {
        await ensureHome();
        await ensureHost();
      }
    }
    await this.unpauseAll(this.folderPairs.for(remoteId), folders);
    if (kinds.includes('git')) {
      if (owner === 'vm') {
        const guardWarning = await this.guard.install(projectId, remoteId);
        if (guardWarning) await run.progress({ guardWarning });
      } else {
        const { warning } = await this.host.installGitGuard(
          remoteId,
          projectId,
          { homeName: hostname(), reason: 'pc-git' },
          this.gitOwner.fence(projectId),
        );
        await run.progress({ vmGuardWarning: warning });
      }
    }
  }

  private forceDetails(run: RemoteOperationStepRun): Record<string, unknown> {
    const value = run.details.forceSync;
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  }

  private forceProgress(
    run: RemoteOperationStepRun,
    patch: Partial<ForceSyncDetails>,
  ): Promise<void> {
    return run.progress({ forceSync: { ...this.forceDetails(run), ...patch } }, { durable: true });
  }

  private shareDetails(run: RemoteOperationStepRun): ShareFolderCopyDetails {
    const value = run.details.shareFolder;
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as ShareFolderCopyDetails)
      : {};
  }

  private shareProgress(run: RemoteOperationStepRun, patch: ShareFolderCopyDetails): Promise<void> {
    return run.progress(
      { shareFolder: { ...this.shareDetails(run), ...patch } },
      { durable: true },
    );
  }

  private async waitBarrier(
    pair: FolderPair,
    folderId: string,
    sender: FolderSide,
    wait: WaitLimit,
    signal?: AbortSignal,
  ): Promise<void> {
    const receiver = opposite(sender);
    let deadline = Date.now() + wait.timeoutMs;
    let seen: string | null = null;
    for (;;) {
      signal?.throwIfAborted();
      const [source, target] = await Promise.all([
        pair.status(sender, folderId),
        pair.status(receiver, folderId),
      ]);
      if (senderIndexReached(source, target)) return;
      const position = [
        source.localFiles,
        source.localDirectories,
        target.globalFiles,
        target.globalDirectories,
      ].join('/');
      if (wait.stall && position !== seen) deadline = Date.now() + wait.timeoutMs;
      seen = position;
      if (Date.now() >= deadline)
        throw new FileSyncTimeoutError(
          folderId,
          null,
          'The source index did not reach the receiver.',
        );
      await sleep(POLL_MS);
    }
  }

  /**
   * Checks each folder once both sides are idle. A scan or pull that starts after the wait (Git
   * folders rescan every 10 s) is read again until `settle` runs out; then the last read decides.
   */
  private async verifyCopy(
    pair: FolderPair,
    folders: SyncedFolder[],
    sender: FolderSide,
    devices: Devices,
    label: string,
    settle?: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<void> {
    const receiver = opposite(sender);
    const deadline = settle ? Date.now() + settle.timeoutMs : 0;
    const problems: string[] = [];
    const failedFiles: string[] = [];
    for (const folder of folders) {
      const read = () =>
        Promise.all([
          pair.status(sender, folder.id, { peer: devices[receiver], allErrors: true }),
          pair.status(receiver, folder.id, { allErrors: true }),
        ]);
      let [source, target] = await read();
      while (
        settle &&
        (source.state !== 'idle' || target.state !== 'idle') &&
        Date.now() < deadline
      ) {
        await sleep(POLL_MS);
        settle.signal?.throwIfAborted();
        [source, target] = await read();
      }
      const targetErrors = forceErrors(target);
      failedFiles.push(
        ...targetErrors.failures
          .slice(0, 3 - failedFiles.length)
          .map((file) => `${folder.id}/${file.path}: ${file.error}`),
      );
      if (
        !evaluateCompletion(source, target).done ||
        revertibleReceiveOnlyCount(target) !== 0 ||
        forceErrors(source).failed ||
        targetErrors.failed
      ) {
        const reason =
          target.error ||
          source.error ||
          'The copies are not in sync or still have receive-only changes.';
        problems.push(`${folder.id}: ${reason}`);
      }
    }
    if (problems.length)
      throw new AppError(
        `${label} failed: ${[...problems, ...failedFiles].join('; ')}`,
        'FORCE_SYNC_INCOMPLETE',
        500,
      );
  }

  /** Reconciliation needs a connected binding so its backup can be recovered through the shim. */
  async prepareGitDisconnect(
    projectId: string,
    remoteId: string,
    detaching: boolean,
  ): Promise<void> {
    const record = await sharedGitStatus(this.fileSync, this.host, projectId, remoteId);
    if (!record) return;
    if (!detaching) {
      try {
        await this.homeGit.stepDownIfReclaimed(projectId, remoteId);
      } catch (error) {
        if (await this.homeGit.hasPendingRecovery(projectId, remoteId, record))
          throw new RemoteOperationStepRefusedError(
            GIT_RECOVERY_PENDING,
            DISCONNECT_RETRY_AFTER_RECOVERY,
          );
        throw error;
      }
    }
    if (await this.homeGit.hasPendingRecovery(projectId, remoteId, record))
      throw new RemoteOperationStepRefusedError(
        GIT_RECOVERY_PENDING,
        detaching ? CANCEL_DISCONNECT_FOR_RECOVERY : DISCONNECT_RETRY_AFTER_RECOVERY,
      );
  }

  /**
   * Disconnect preserves both code copies; only receive-only git changes may be reverted.
   * A cancel ends the waits, but each started folder change finishes first: one that lands
   * after the rollback could pause a folder again. A started scan of the VM Git folder also
   * finishes first (see `waitAll`). No scan starts after a cancel.
   */
  async final(run: RemoteOperationStepRun, projectId: string): Promise<void> {
    const controller = new AbortController();
    this.active.set(run.operation.id, controller);
    try {
      await this.syncFinal(run, projectId, controller.signal);
    } finally {
      if (this.active.get(run.operation.id) === controller) this.active.delete(run.operation.id);
    }
  }

  private async syncFinal(
    run: RemoteOperationStepRun,
    projectId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const { remoteId } = run.operation;
    const folders = await this.fileSync.projectFolders(projectId);
    const gitFolder = folders.find((folder) => folder.kind === 'git');
    if (
      run.details.hasTracks &&
      (!gitFolder || !(await this.host.syncFolderExists(remoteId, gitFolder.id)))
    ) {
      throw new RemoteOperationStepRefusedError(
        'TRACKS_NEED_GIT_SYNC',
        'Track branches need Git folder sync. Restore the Git share on this PC and the VM, then retry.',
        { projectId },
      );
    }
    const pair = this.folderPairs.for(remoteId);
    const owner = gitFolder
      ? await this.settleVmGit(run, projectId, signal)
      : this.gitOwner.get(projectId);
    const ignores = this.syncIgnores(projectId);
    const devices = await this.pair(remoteId, signal);
    signal.throwIfAborted();
    // Recorded before any folder is paused, so a cancel knows to unpause them.
    await run.progress({ fileSyncPaused: true });
    for (const folder of folders) {
      signal.throwIfAborted();
      const request = {
        projectId,
        kind: folder.kind,
        ignores: folder.kind === 'code' ? ignores : gitIgnores(true),
        paused: true,
      };
      const ensureHost = () =>
        this.createVmFolder(remoteId, {
          ...request,
          type:
            folder.kind === 'code' ? 'sendreceive' : owner === 'vm' ? 'sendonly' : 'receiveonly',
          peerDeviceId: devices.home,
        });
      const ensureHome = () =>
        this.fileSync.ensureFolder({
          ...request,
          type:
            folder.kind === 'code' ? 'sendreceive' : owner === 'home' ? 'sendonly' : 'receiveonly',
          peerDeviceId: devices.vm,
        });
      if (folder.kind === 'git' && owner === 'vm') {
        await ensureHome();
        await ensureHost();
      } else {
        await ensureHost();
        await ensureHome();
      }
    }
    signal.throwIfAborted();
    await this.unpauseAll(pair, folders);
    await this.waitAll(run, pair, folders, {
      sender: (folder) => (folder.kind === 'git' ? owner : 'vm'),
      devices,
      symmetricCode: true,
      signal,
      leaveCodeScansOnAbort: true,
    });
  }

  /**
   * Disconnect: home becomes the writer, then both sides pause. A forced
   * disconnect cannot reach the remote and changes home only; the next
   * connect replaces the remote's folder configuration.
   */
  async flipToHome(run: RemoteOperationStepRun, projectId: string, force: boolean): Promise<void> {
    const { remoteId } = run.operation;
    const pair = this.folderPairs.for(remoteId);
    const folders = await this.fileSync.projectFolders(projectId);
    if (!force && folders.some((folder) => folder.kind === 'git'))
      await this.followVmGit(remoteId, projectId);
    const options = { force, missingOk: true };
    for (const folder of folders) {
      await pair.update('vm', folder.id, { type: 'receiveonly', paused: true }, options);
      await pair.update('home', folder.id, { type: 'sendonly', paused: true }, options);
    }
    if (force) {
      await run.progress({
        vmGuardSkipped: 'VM guard skipped: the forced Disconnect cannot reach the VM.',
      });
    } else {
      // A lost answer, a partial hook write or a restart before the step ends still requires cleanup on cancel.
      await run.progress({ vmGuardInstalled: true }, { durable: true });
      const { warning } = await this.host.installGitGuard(
        remoteId,
        projectId,
        { homeName: hostname(), reason: 'disconnect' },
        this.gitOwner.fence(projectId),
      );
      await run.progress({ vmGuardWarning: warning, vmGuardInstalled: warning === null });
    }
    await this.deleteHomeTempFiles(projectId);
    const { warning } = await this.guard.remove(projectId, {
      refreshIndex: this.gitOwner.get(projectId) === 'vm',
    });
    if (warning) await run.progress({ guardWarning: warning });
  }

  /**
   * Cancelled connect: stops sharing every folder on both sides; files stay.
   * Returns why the remote's folders could not be removed, if they could not.
   */
  async removeFolders(remoteId: string, projectId: string): Promise<string | null> {
    const pair = this.folderPairs.for(remoteId);
    const folders = projectFolderList(projectId);
    // The VM never owned git before bind_remote, so home's index is still its own.
    await this.guard.remove(projectId, { refreshIndex: false });
    for (const folder of folders) {
      await pair.remove('home', folder.id);
    }
    try {
      for (const folder of folders) {
        await pair.remove('vm', folder.id);
      }
      return null;
    } catch (error) {
      logger.warn({ remoteId, projectId }, 'Remote file sync folders were not removed');
      return error instanceof Error ? error.message : String(error);
    }
  }

  /** Cancelled disconnect restores the connected layout and its ownership guard. */
  async flipBackToHost(remoteId: string, projectId: string, force: boolean): Promise<void> {
    const folders = await this.fileSync.projectFolders(projectId);
    const owner =
      force || !folders.some((folder) => folder.kind === 'git')
        ? this.gitOwner.get(projectId)
        : await this.followVmGit(remoteId, projectId);
    await this.hostDirections(this.folderPairs.for(remoteId), folders, owner, force, false);
    if (folders.some((folder) => folder.kind === 'git')) {
      let guardWarning: string | null = null;
      if (owner === 'vm') guardWarning = await this.guard.reinstall(projectId, remoteId);
      else if (!force)
        guardWarning = (
          await this.host.installGitGuard(
            remoteId,
            projectId,
            { homeName: hostname(), reason: 'pc-git' },
            this.gitOwner.fence(projectId),
          )
        ).warning;
      if (guardWarning) {
        logger.warn({ projectId, remoteId, guardWarning }, 'Remote git guard not reinstalled');
      }
    }
  }

  private async hostDirections(
    pair: FolderPair,
    folders: ProjectFolder[],
    owner: GitOwner,
    force: boolean,
    paused?: boolean,
  ): Promise<void> {
    const options = { force, missingOk: true };
    const pause = paused === undefined ? {} : { paused };
    for (const folder of folders) {
      if (folder.kind === 'git') {
        const ignores = gitIgnores(true);
        const receiver = opposite(owner);
        await pair.update(receiver, folder.id, { type: 'receiveonly', ignores, ...pause }, options);
        await pair.update(owner, folder.id, { type: 'sendonly', ignores, ...pause }, options);
      } else {
        const patch = { type: 'sendreceive' as const, ...pause };
        await pair.update('vm', folder.id, patch, options);
        await pair.update('home', folder.id, patch, options);
      }
    }
  }

  async forcedLoss(projectId: string): Promise<FileSyncLoss> {
    const folders = await this.fileSync.projectNeed(projectId);
    return folders ? { folders } : 'unknown';
  }

  private createVmFolder(remoteId: string, request: SyncFolderRequest, gitFence?: GitFence) {
    return request.kind === 'git'
      ? this.host.syncFolders(
          remoteId,
          { ...request, kind: 'git' },
          gitFence ?? this.gitOwner.fence(request.projectId),
        )
      : this.host.syncFolders(remoteId, { ...request, kind: 'code' });
  }

  private syncIgnores(projectId: string): string[] {
    return codeIgnores(this.managedExclusions.get(projectId), this.fileSync.getIgnores(projectId));
  }

  /** Deletes leftover Syncthing temp files at home. Best effort; never blocks the flip. */
  private async deleteHomeTempFiles(projectId: string): Promise<void> {
    try {
      await deleteSyncthingTempFiles(
        await this.fileSync.folderPath(projectId),
        this.syncIgnores(projectId),
      );
    } catch (error) {
      logger.warn(
        { projectId, error: error instanceof Error ? error.message : String(error) },
        'Syncthing temp-file cleanup skipped',
      );
    }
  }

  /** Makes each side trust the other and waits until they are connected. */
  async pair(remoteId: string, signal?: AbortSignal): Promise<Devices> {
    const home = this.fileSync.device();
    const host = await this.host.syncDevice(remoteId);
    await this.fileSync.addPeer(host);
    await this.host.syncPeer(remoteId, home);
    const deadline = Date.now() + CONNECT_TIMEOUT_MS;
    while (!(await this.fileSync.isConnected(host.deviceId))) {
      signal?.throwIfAborted();
      if (Date.now() >= deadline) throw new FileSyncNotConnectedError(host.address);
      await sleep(POLL_MS);
    }
    return { home: home.deviceId, vm: host.deviceId };
  }

  /** Starts both sides of every folder; each side already has its type. */
  private async unpauseAll(pair: FolderPair, folders: SyncedFolder[]): Promise<void> {
    for (const folder of folders) {
      await pair.update('vm', folder.id, { paused: false }, { missingOk: true });
      await pair.update('home', folder.id, { paused: false }, { missingOk: true });
    }
  }

  private async waitVmIdle(pair: FolderPair, folderId: string, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + SYNC_TIMEOUT_MS;
    for (;;) {
      signal.throwIfAborted();
      const status = await pair.status('vm', folderId);
      signal.throwIfAborted();
      if (status.error || status.errors)
        throw new FileSyncTimeoutError(folderId, null, status.error ?? 'VM scan failed');
      if (status.state === 'idle') return;
      if (Date.now() >= deadline)
        throw new FileSyncTimeoutError(folderId, null, 'The VM scan did not become idle.');
      await sleep(POLL_MS);
    }
  }

  private async waitAll(
    run: RemoteOperationStepRun,
    pair: FolderPair,
    folders: SyncedFolder[],
    options: {
      sender: FolderSide | ((folder: SyncedFolder) => FolderSide);
      devices: Devices;
      symmetricCode?: boolean;
      wait?: WaitLimit;
      signal?: AbortSignal;
      /**
       * Ends the wait for the code folder scans on abort. A VM scan can take as long as the sync
       * limit and cannot be stopped from here, so without this an abort waits for its answer.
       * An abort always waits for a VM Git folder scan: it holds the project's Git queue on the
       * VM, and a rollback needs that queue.
       */
      leaveCodeScansOnAbort?: boolean;
    },
  ): Promise<void> {
    const progress: Record<string, SyncProgress> = {};
    const report = () => run.progress({ fileSync: { folders: { ...progress } } });
    for (const folder of folders) {
      progress[folder.id] = { completion: 0, needItems: 0, needBytes: 0 };
    }
    await report();
    // A cancel can come while the caller unpauses the folders. A VM scan that starts after it
    // would keep the cancel waiting.
    options.signal?.throwIfAborted();
    // One failed folder stops the others, and the wait returns only after every folder
    // stopped: a Revert must never run after the caller has failed the step.
    const stop = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
    await Promise.allSettled(
      folders.map(async (folder) => {
        try {
          const sender =
            typeof options.sender === 'function' ? options.sender(folder) : options.sender;
          const receiver = opposite(sender);
          const receiverDevice = options.devices[receiver];
          const symmetric = options.symmetricCode === true && folder.kind === 'code';
          const leaveScans =
            options.leaveCodeScansOnAbort && folder.kind === 'code' ? options.signal : undefined;
          const scans = () =>
            Promise.all([
              pair.scan(sender, folder.id, { signal: options.signal, waitForSlowScan: true }),
              ...(symmetric
                ? [pair.scan(receiver, folder.id, { signal: leaveScans, waitForSlowScan: true })]
                : []),
            ]);
          await (leaveScans ? untilAborted(scans, leaveScans) : scans());
          progress[folder.id] = await this.fileSync.waitForComplete(folder.id, {
            symmetric,
            requireNoReceiveOnlyChanges: !symmetric,
            sender: () => pair.status(sender, folder.id, { peer: receiverDevice }),
            receiver: async () => {
              const receiverStatus = await pair.status(receiver, folder.id, {
                peer: symmetric ? options.devices[sender] : undefined,
              });
              if (!symmetric) {
                signal.throwIfAborted();
                await pair.revertReceiver(receiver, folder.id, { receiverStatus, stop: signal });
              }
              return receiverStatus;
            },
            timeoutMs: (options.wait ?? SYNC_WAIT).timeoutMs,
            stallTimeout: (options.wait ?? SYNC_WAIT).stall,
            sides: { sender: SIDE_NAMES[sender], receiver: SIDE_NAMES[receiver] },
            onProgress: (current) => {
              progress[folder.id] = current;
              void report();
            },
            signal,
          });
        } catch (error) {
          stop.abort(error);
          throw error;
        }
      }),
    );
    if (stop.signal.aborted) throw stop.signal.reason;
    await report();
  }

  /**
   * Refuses a started Force sync while Git recovery is pending. A failed Force sync shows Force
   * disconnect on the project row. The start refuses with `forceSyncStartRecoveryPending`.
   */
  async assertForceSyncRecoveryComplete(
    remoteId: string,
    projectId: string,
    record: GitCoordinatorRecord,
  ): Promise<void> {
    if (await this.homeGit.hasPendingRecovery(projectId, remoteId, record))
      throw new AppError(FORCE_SYNC_RECOVERY_PENDING, GIT_RECOVERY_PENDING, 409);
  }

  async prepareForceSyncGit(run: RemoteOperationStepRun): Promise<void> {
    const { remoteId } = run.operation;
    const projectId = requireProjectId(run.operation);
    let record =
      run.details.gitAdmissionClosed === true
        ? await this.host.gitCoordinatorRecord(remoteId, projectId)
        : null;
    if (!record?.closed) {
      await this.closeVmGitAdmission(run, projectId);
      record = await this.host.gitCoordinatorRecord(remoteId, projectId);
    }
    const deadline = Date.now() + GIT_SETTLE_TIMEOUT_MS;
    while (
      (Object.keys(record.vmHolds).length || record.transition?.kind === 'reclaim') &&
      Date.now() < deadline
    ) {
      await sleep(POLL_MS);
      record = await this.host.gitCoordinatorRecord(remoteId, projectId);
    }
    if (Object.keys(record.vmHolds).length)
      throw new AppError(
        'Git commands are still running on the VM. Retry Force sync after they finish.',
        'GIT_STILL_BUSY',
        409,
      );
    this.assertVmGitSettled(record);
    await this.assertForceSyncRecoveryComplete(remoteId, projectId, record);
  }

  /** Takes the owner from the VM record, which must not be mid-transition. */
  private async followVmGit(
    remoteId: string,
    projectId: string,
    { forceSync = false } = {},
  ): Promise<GitOwner> {
    const record = await (forceSync
      ? this.host.gitCoordinatorRecord(remoteId, projectId)
      : this.host.gitCoordinatorStatus(remoteId, projectId));
    this.assertVmGitSettled(record);
    if (forceSync) await this.assertForceSyncRecoveryComplete(remoteId, projectId, record);
    this.gitOwner.commitSettled(projectId, record);
    return record.owner;
  }

  private assertVmGitSettled(record: GitCoordinatorRecord): void {
    if (record.transition)
      throw new AppError(
        'Git is moving between this PC and the VM. Retry after the move finishes.',
        'GIT_TRANSITION_PENDING',
        409,
      );
  }

  private async closeVmGitAdmission(
    run: RemoteOperationStepRun,
    projectId: string,
  ): Promise<GitCoordinatorRecord> {
    await run.progress({ gitAdmissionClosed: true }, { durable: true });
    return this.host.gitCoordinatorClose(run.operation.remoteId, projectId);
  }

  /**
   * Disconnect closes VM Git admission, then waits until no home write, transition or VM Git
   * process remains, so the owner it reads can no longer change.
   */
  private async settleVmGit(
    run: RemoteOperationStepRun,
    projectId: string,
    signal: AbortSignal,
  ): Promise<GitOwner> {
    const { remoteId } = run.operation;
    signal.throwIfAborted();
    let record = await this.closeVmGitAdmission(run, projectId);
    const deadline = Date.now() + GIT_SETTLE_TIMEOUT_MS;
    for (;;) {
      signal.throwIfAborted();
      const busy = [
        Object.keys(record.homeWrites).length && 'a Git write on this PC is not confirmed',
        record.transition && 'Git is moving between this PC and the VM',
        Object.keys(record.vmHolds).length && 'Git commands are running on the VM',
      ].filter(Boolean);
      if (busy.length === 0) break;
      if (Date.now() >= deadline)
        throw new AppError(
          `Git is still busy: ${busy.join('; ')}. Retry the Disconnect after it finishes.`,
          'GIT_STILL_BUSY',
          409,
        );
      await sleep(POLL_MS);
      record = await this.host.gitCoordinatorStatus(remoteId, projectId);
    }
    if (await this.homeGit.hasPendingRecovery(projectId, remoteId, record))
      throw new AppError(CANCEL_DISCONNECT_FOR_RECOVERY, GIT_RECOVERY_PENDING, 409);
    signal.throwIfAborted();
    this.gitOwner.commitSettled(projectId, record);
    return record.owner;
  }
}

/** Both sides compute the share id from the same path; another id means another path. */
function assertSameShare(created: string, expected: string): void {
  if (created !== expected)
    throw new AppError(
      `The VM shared the folder as ${created}, not ${expected}: the paths differ.`,
      'SHARE_FOLDER_ID_MISMATCH',
      409,
    );
}

/** Ends the reopen obligation that `closeVmGitAdmission` records: reopens VM Git, then clears it. */
export async function reopenVmGitAdmission(
  host: Pick<RemoteHostClient, 'gitCoordinatorReopen'>,
  operation: RemoteOperationStepRun['operation'],
  details: Record<string, unknown>,
): Promise<void> {
  if (details.gitAdmissionClosed !== true) return;
  await host.gitCoordinatorReopen(operation.remoteId, requireProjectId(operation));
  details.gitAdmissionClosed = false;
}

/**
 * Runs `work`, but stops waiting for it when `signal` aborts. The work itself may still finish
 * later, so use this only for work that changes nothing and holds nothing that the caller's
 * rollback needs, such as a code folder scan.
 */
async function untilAborted<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([work(), aborted]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
