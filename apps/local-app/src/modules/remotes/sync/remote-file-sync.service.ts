import { Inject, Injectable } from '@nestjs/common';
import { hostname } from 'node:os';
import { GitOwnerStore, followsVm, isTransitionVerdict, type GitOwner } from '../git-owner.store';
import { createLogger } from '../../../common/logging/logger';
import { AppError, ConflictError } from '../../../common/errors/error-types';
import { HomeGitGuardService } from '../../file-sync/home-git-guard.service';
import { FileSyncManagedExclusionsStore } from '../../file-sync/file-sync-managed-exclusions.store';
import { FileSyncAutoFixStore } from '../../file-sync/file-sync-auto-fix.store';
import type { FileSyncAutoFix } from '../../file-sync/file-sync-auto-fix.dto';
import {
  isSelectableExclusion,
  type ExclusionSuggestion,
} from '../../file-sync/sync-path-inspection.dto';
import { FileSyncFailuresService } from './file-sync-failures.service';
import { FileSyncSuggestionsService, type VmScanProgress } from './file-sync-suggestions.service';
import { ManagedExclusionsCheckService } from './managed-exclusions-check.service';
import { ManagedExclusionsRemovalStore } from './managed-exclusions-removal.store';
import {
  codeIgnores,
  IgnorePatternsSchema,
  gitIgnores,
  isTransientSyncError,
  type FolderSyncStatus,
} from '../../file-sync/file-sync.dto';
import { SyncthingRestError } from '../../file-sync/syncthing-rest.client';
import {
  FileSyncService,
  evaluateCompletion,
  projectFolderId,
  receiverIdle,
} from '../../file-sync/file-sync.service';
import { GitService } from '../../git/services/git.service';
import type { GitCoordinatorRecord } from '../git-coordinator/git-coordinator.dto';
import {
  STORAGE_SERVICE,
  type RemoteStorage,
  type ProjectStorage,
} from '../../storage/interfaces/storage.interface';
import {
  directRead,
  RoutineCapacityBusy,
  rethrowDeferred,
  type VmRead,
} from './remote-routine-scheduler.service';
import { RemoteHostClient } from '../operations/remote-host.client';
import { REMOTE_HEALTH_PORT, type RemoteHealthPort } from '../ports/remote-health.port';
import { RemoteBindingsService } from '../services/remote-bindings.service';
import {
  FolderPairs,
  isMissingFolder,
  opposite,
  sharedGitStatus,
  type FolderPair,
  type FolderSide,
} from './folder-pair';
import {
  isStuckFileSyncProblem,
  type SaveProjectIgnoresResult,
  type FileSyncFailedCounts,
  type FileSyncProblem,
  type FileSyncUpkeepState,
  type ForceSyncOffer,
} from './remote-file-sync.dto';

const logger = createLogger('RemoteFileSyncService');
const CHECK_INTERVAL_MS = 30_000;
const OWNERSHIP_SCAN_INTERVAL_MS = 2 * 60_000;
const PROBLEM_GRACE_MS = 2 * 60_000;
const STALLED_MS = 10 * 60_000;
const FILE_SYNC_VM_DEVICE_COUNT = 'FILE_SYNC_VM_DEVICE_COUNT';
const FILE_SYNC_GIT_NOT_RECEIVING = 'FILE_SYNC_GIT_NOT_RECEIVING';
/** The errors whose message this service wrote as fixed text. Only these messages are shown. */
const FIXED_MESSAGE_CODES: ReadonlySet<string> = new Set([
  FILE_SYNC_VM_DEVICE_COUNT,
  FILE_SYNC_GIT_NOT_RECEIVING,
]);
interface SyncObservation {
  since: number;
  count: number;
  bytes?: number;
}
const MOVE_STEPS = ['create', 'settle', 'ignores', 'directions', 'guard', 'done'] as const;
type MoveStep = (typeof MOVE_STEPS)[number];
const stepIndex = (step: MoveStep) => MOVE_STEPS.indexOf(step);
interface ProjectState {
  remoteId: string;
  lifetime?: AbortSignal;
  step: MoveStep;
  hasGit: boolean;
  initialFoldersChecked?: boolean;
  paired?: { homeId: string; vmId: string };
  pendingIgnores?: {
    revision: number;
    installed: string[];
    next: 'vm' | 'vm-status' | 'home';
    sequence?: number;
  };
  pendingScan?: { sequence: number; inputs: string; progress: VmScanProgress };
  pendingDocker?: { candidates: ReadonlySet<string>; deferredAt: number };
  /** The PC's HEAD after its last receiver index rebuild. */
  homeHead?: string;
  /** The owner-cache revision that `homeHead` belongs to. */
  homeHeadRevision?: number;
  warning: string | null;
  retryWarning?: string;
  checkProblem?: FileSyncProblem;
  guardWarning?: string | null;
  laneBranchesWarning?: string | null;
  checkWarning?: string | null;
  lastCheck?: number;
  /** Last successful git-ignore repair; drift from outside DevChain is rare. */
  ignoresRepairedAt?: number;
  observations?: Map<string, SyncObservation>;
  failed?: FileSyncFailedCounts;
  /** The VM's failed count for the measured status; `checkSync` sets it. */
  vmFailedReport?: number;
  autoFixAttempt?: { at: number; home: number; vm: number };
  ownershipScan?: { attemptedAt: number; inspectedSequence?: number };
  dockerExclusionsChecked?: boolean;
  /** Sides whose code folder a restart paused and has not yet resumed. */
  resume?: Set<FolderSide>;
  /** The HEAD reflog signature read by the previous tick. */
  reflog?: string;
  /** The last HEAD reflog signature that made both code folders due for a restart. */
  healedReflog?: string;
  /** Sides whose code folder must restart so that Syncthing watches re-created folders again. */
  heal?: Set<FolderSide>;
}

/** File upkeep shares live sync's queue; persisted operations can hold it across restarts. */
@Injectable()
export class RemoteFileSyncService {
  private readonly projects = new Map<string, ProjectState>();

  constructor(
    private readonly files: FileSyncService,
    private readonly host: RemoteHostClient,
    private readonly bindings: RemoteBindingsService,
    @Inject(REMOTE_HEALTH_PORT) private readonly health: RemoteHealthPort,
    private readonly exclusions: FileSyncManagedExclusionsStore,
    private readonly git: GitService,
    private readonly guard: HomeGitGuardService,
    @Inject(STORAGE_SERVICE) private readonly storage: RemoteStorage & ProjectStorage,
    private readonly autoFix: FileSyncAutoFixStore,
    private readonly failures: FileSyncFailuresService,
    private readonly gitOwner: GitOwnerStore,
    private readonly suggestions: FileSyncSuggestionsService,
    private readonly dockerChecks: ManagedExclusionsCheckService,
    private readonly dockerRemovals: ManagedExclusionsRemovalStore,
    @Inject(FolderPairs) private readonly folderPairs: Pick<FolderPairs, 'for'>,
  ) {}

  getIgnores(projectId: string): { ignores: string[]; revision: number } {
    return {
      ignores: this.files.getIgnores(projectId),
      revision: this.files.getIgnoresRevision(projectId),
    };
  }

  getAutoFix(projectId: string): FileSyncAutoFix {
    return this.autoFix.get(projectId);
  }

  setAutoFix(projectId: string, enabled: boolean): FileSyncAutoFix {
    return this.autoFix.setEnabled(projectId, enabled);
  }

  warning(projectId: string): string | null {
    const state = this.projects.get(projectId);
    return (
      state?.checkWarning ?? state?.retryWarning ?? state?.warning ?? state?.guardWarning ?? null
    );
  }

  problem(projectId: string): FileSyncProblem | null {
    const state = this.projects.get(projectId);
    if (state?.checkWarning) return state.checkProblem ?? null;
    if (state?.retryWarning || state?.warning) return 'setup';
    return null;
  }

  /** With the VM record, Git activity or closed admission also holds upkeep. */
  async hasOpenHold(projectId: string, vm?: GitCoordinatorRecord): Promise<boolean> {
    if (
      vm &&
      (vm.transition ||
        vm.closed ||
        Object.keys(vm.homeWrites).length ||
        Object.keys(vm.vmHolds).length)
    )
      return true;
    const operations = await this.storage.listRemoteOperations({
      projectId,
      kinds: ['force_sync'],
      states: ['running', 'failed'],
      limit: 1,
    });
    return operations.some(
      (operation) =>
        operation.kind === 'force_sync' &&
        (operation.state === 'running' || operation.state === 'failed'),
    );
  }

  async assertNoHold(projectId: string): Promise<void> {
    if (await this.hasOpenHold(projectId))
      throw new ConflictError(
        'Force sync is running for this project. Save the list after it finishes.',
      );
  }

  async forceSyncOffer(projectId: string, excludeOperationId?: string): Promise<ForceSyncOffer> {
    const pending: ForceSyncOffer['pending'] = { fromVm: null, fromHome: null };
    const refuse = (reason: string): ForceSyncOffer => ({ offered: false, reason, pending });
    const binding = await this.bindings.get(projectId);
    if (binding?.state !== 'remote') return refuse('The project must be connected to Force sync.');
    const pair = this.folderPairs.for(binding.remoteId);
    const device = await this.host.syncDevice(binding.remoteId).catch(() => null);
    const ids = (['code', 'git'] as const).map((kind) => projectFolderId(projectId, kind));
    const reads = await Promise.allSettled([
      ...ids.map((id, index) =>
        pair.status('home', id, {
          peer: index === 0 ? device?.deviceId : undefined,
          allErrors: true,
        }),
      ),
      ...ids.map((id) => pair.status('vm', id, { allErrors: true })),
    ]);
    const homeCode = reads[0];
    if (homeCode.status === 'fulfilled') {
      pending.fromVm = homeCode.value.needTotalItems ?? null;
      pending.fromHome = homeCode.value.peer?.needItems ?? null;
    }
    const errors: string[] = [];
    for (const [index, read] of reads.entries()) {
      if (read.status === 'rejected') {
        if (isMissingFolder(read.reason)) continue;
        return refuse(
          index < 2
            ? "DevChain could not read this PC's file sync status."
            : "DevChain could not read the VM's file sync status.",
        );
      }
      const status = read.value;
      errors.push(...(status.fileErrors ?? []).map((entry) => entry.error));
      if (status.error) errors.push(status.error);
    }
    const persistent = errors.filter((error) => !isTransientSyncError(error));
    if (persistent.some((error) => /permission denied|operation not permitted/i.test(error)))
      return refuse('Repair file permissions before using Force sync.');
    const health = this.health.getState(binding.remoteId);
    if (health.apiKeyRejected) return refuse("The VM rejected this PC's API key.");
    if (!health.online) return refuse('The VM is offline.');
    if (!health.versionMatches) return refuse('The VM runs a different DevChain version.');
    if (!device) return refuse("DevChain could not read the VM's file sync status.");
    const connected = await this.files.isConnected(device.deviceId).catch(() => false);
    if (!connected) return refuse('There is no file sync connection to the VM.');
    const operations = await this.storage.listRemoteOperations({
      projectId,
      states: ['running', 'failed'],
    });
    if (operations.some((operation) => operation.id !== excludeOperationId))
      return refuse('Another operation is open for this project.');
    const problem = this.problem(projectId);
    const failedFiles = reads.some(
      (read) =>
        read.status === 'fulfilled' &&
        (read.value.fileErrors ?? []).some((entry) => !isTransientSyncError(entry.error)),
    );
    if (!isStuckFileSyncProblem(problem) && !failedFiles)
      return refuse('File sync has no stuck problem to repair.');
    return { offered: true, reason: null, pending };
  }

  failedCounts(projectId: string): FileSyncFailedCounts | null {
    return this.projects.get(projectId)?.failed ?? null;
  }

  /** What upkeep last knew about a project; null when it holds no state for it. */
  upkeepState(projectId: string): FileSyncUpkeepState | null {
    const state = this.projects.get(projectId);
    if (!state) return null;
    return {
      remoteId: state.remoteId,
      done: state.step === 'done',
      problem: this.problem(projectId),
      warning: this.warning(projectId),
      vmFailed: state.vmFailedReport ?? null,
    };
  }

  forget(projectId: string): void {
    this.projects.delete(projectId);
  }

  gitReceiverReady(projectId: string, reset: boolean): void {
    if (reset || this.projects.get(projectId)?.hasGit === false) this.forget(projectId);
  }

  /** The caller holds live sync's per-project queue until both pushes finish. */
  async saveIgnores(
    projectId: string,
    list: string[] | null,
    active: () => boolean,
    expectedRevision?: number,
    read: VmRead = directRead,
  ): Promise<SaveProjectIgnoresResult> {
    const ignores = this.files.setIgnores(projectId, list, expectedRevision);
    return this.applyIgnores(projectId, active, read, ignores);
  }

  private async applyIgnores(
    projectId: string,
    active: () => boolean,
    read: VmRead,
    ignores = this.files.getIgnores(projectId),
  ): Promise<SaveProjectIgnoresResult> {
    const revision = this.files.getIgnoresRevision(projectId);
    const state = this.projects.get(projectId);
    const current = () => active() && this.projects.get(projectId) === state;
    const notApplied = (reason: string): SaveProjectIgnoresResult => ({
      ignores,
      revision,
      applied: false,
      message: `Saved, not applied yet: ${reason}; DevChain applies it automatically while the project stays connected.`,
    });
    const deferred = (reason: string): SaveProjectIgnoresResult => {
      if (state && stepIndex(state.step) > stepIndex('ignores')) state.step = 'ignores';
      return notApplied(reason);
    };
    let reason = 'the connection could not be checked';
    try {
      const binding = await this.bindings.get(projectId);
      if (binding?.state === 'attaching') return notApplied('the project is connecting');
      if (binding?.state !== 'remote') {
        return {
          ignores,
          revision,
          applied: false,
          message: 'Saved. The list applies at the next Connect.',
        };
      }
      if (!current()) return deferred('live sync is not running');
      const health = this.health.getState(binding.remoteId);
      if (health.apiKeyRejected) return deferred("the VM rejected this PC's API key");
      if (!health.online) return deferred('the VM is offline');
      if (!health.versionMatches) return deferred('the VM runs a different DevChain version');
      // Removing .git from the code share must wait for the separate git share to settle.
      if (
        !state ||
        state.remoteId !== binding.remoteId ||
        stepIndex(state.step) < stepIndex('ignores')
      ) {
        return deferred('file sync setup is still running');
      }
      reason = 'the ignore list could not be prepared';
      const installed = codeIgnores(this.exclusions.get(projectId), ignores);
      const codeId = projectFolderId(projectId, 'code');
      const pair = this.folderPairs.for(binding.remoteId, read);
      let pending = state.pendingIgnores;
      if (
        pending &&
        (pending.revision !== revision || pending.installed.join('\0') !== installed.join('\0'))
      ) {
        pending = state.pendingIgnores = { revision, installed, next: 'vm' };
      }
      reason = 'the VM could not apply the list';
      if (!pending || pending.next === 'vm') {
        await pair.update('vm', codeId, { ignores: installed });
        if (!current()) return deferred('the connection is changing');
        if (pending) pending.next = 'vm-status';
      }
      if (!pending || pending.next === 'vm-status') {
        try {
          await this.retryPullErrors(projectId, 'vm', pair, current, state);
        } catch (error) {
          if (error instanceof RoutineCapacityBusy) {
            state.pendingIgnores ??= { revision, installed, next: 'vm-status' };
            state.step = 'ignores';
          }
          throw error;
        }
        if (!current()) return deferred('the connection is changing');
        if (pending) pending.next = 'home';
      }
      reason = 'this PC could not apply the list';
      try {
        await pair.update('home', codeId, { ignores: installed });
        await this.retryPullErrors(projectId, 'home', pair, current, state);
      } catch (error) {
        if (error instanceof SyncthingRestError && error.status === 404)
          reason = 'the folder is not shared on this PC';
        throw error;
      }
      if (pending && current()) {
        if (pending.sequence !== undefined)
          state.ownershipScan = { inspectedSequence: pending.sequence, attemptedAt: Date.now() };
        state.pendingIgnores = undefined;
        state.step = 'done';
      }
      return { ignores, revision, applied: true, message: 'Applied to the VM and this PC.' };
    } catch (error) {
      rethrowDeferred(error);
      logger.warn(failureFields(error, { projectId }), 'Saved file sync ignores will retry');
      return deferred(reason);
    }
  }

  private async retryPullErrors(
    projectId: string,
    side: FolderSide,
    pair: FolderPair,
    active: () => boolean,
    state: ProjectState,
  ): Promise<void> {
    const codeId = projectFolderId(projectId, 'code');
    try {
      if (!active()) return;
      const status = await pair.status(side, codeId);
      if (!active() || (status.pullErrors ?? 0) <= 0) return;
      // Retrying publication does not own a pause set independently of the ignore change.
      if (state.pendingIgnores && (await pair.configuration(side, codeId)).paused) return;
      if (active()) await this.restartCode(projectId, side, pair, state);
    } catch (error) {
      rethrowDeferred(error);
      logger.warn(
        failureFields(error, { projectId, side }),
        'File sync folder restart failed after applying ignores',
      );
    }
  }

  private async restartCode(
    projectId: string,
    side: FolderSide,
    pair: FolderPair,
    state: ProjectState,
  ): Promise<void> {
    const codeId = projectFolderId(projectId, 'code');
    if (this.projects.get(projectId) !== state) return;
    // Owed until a resume succeeds; `tick` retries it, so a lost resume never strands a pause.
    (state.resume ??= new Set()).add(side);
    // Resume even if pausing reports an error: the remote response may have been lost.
    try {
      await pair.update(side, codeId, { paused: true });
    } finally {
      await pair.update(side, codeId, { paused: false });
      state.resume?.delete(side);
    }
  }

  /**
   * Restarts both code folders once the HEAD reflog stops changing, so that Syncthing watches
   * folders a HEAD move re-created (see `RESCAN_INTERVAL_S` in file-sync.dto.ts). The
   * receiver waits until it has pulled the re-created folders; a failed restart stays due.
   */
  private async healWatches(
    projectId: string,
    pair: FolderPair,
    state: ProjectState,
    owner: GitOwner,
    active: () => boolean,
  ): Promise<void> {
    const receiver = opposite(owner);
    try {
      const read = await this.git.headReflogSignature(await this.files.folderPath(projectId));
      const signature = read ? `${read.size}:${read.mtimeMs}` : undefined;
      const previous = state.reflog;
      state.reflog = signature;
      if (!signature) return;
      if (signature === previous && signature !== state.healedReflog) {
        (state.heal ??= new Set()).add(owner).add(receiver);
        state.healedReflog = signature;
      }
      if (!state.heal?.size || !active()) return;
      const heal = state.heal;
      const codeId = projectFolderId(projectId, 'code');
      // A paused folder watches everything again when it resumes, and the pause is someone
      // else's to undo, so it leaves the due set without a restart.
      if (heal.has(owner)) {
        const { paused } = await pair.configuration(owner, codeId);
        if (!active()) return;
        if (!paused) await this.restartCode(projectId, owner, pair, state);
        heal.delete(owner);
      }
      if (!heal.has(receiver) || !active()) return;
      if ((await pair.configuration(receiver, codeId)).paused) {
        heal.delete(receiver);
        return;
      }
      const [ownerStatus, receiverStatus] = await Promise.all([
        pair.status(owner, codeId),
        pair.status(receiver, codeId),
      ]);
      if (!active() || ownerStatus.state !== 'idle' || !receiverIdle(receiverStatus)) return;
      await this.restartCode(projectId, receiver, pair, state);
      heal.delete(receiver);
    } catch (error) {
      rethrowDeferred(error);
      logger.warn(failureFields(error, { projectId }), 'File sync code folder restart will retry');
    }
  }

  /** Completes resumes that a failed request left owed; each side stays owed until one succeeds. */
  private async resumeOwed(
    projectId: string,
    state: ProjectState,
    pair: FolderPair,
  ): Promise<void> {
    const codeId = projectFolderId(projectId, 'code');
    for (const side of [...(state.resume ?? [])]) {
      try {
        await pair.update(side, codeId, { paused: false });
        state.resume!.delete(side);
      } catch (error) {
        logger.warn(
          failureFields(error, { projectId, side }),
          'File sync folder resume will retry',
        );
      }
    }
  }

  private async repairGitIgnores(
    projectId: string,
    remoteId: string,
    pair: FolderPair,
    read: VmRead,
  ): Promise<void> {
    const id = projectFolderId(projectId, 'git');
    const ignores = gitIgnores(true);
    const [home, vm] = await Promise.all([
      this.files.installedIgnores(id),
      read(() => this.host.syncFolderIgnores(remoteId, id)),
    ]);
    if (home.ignore.join('\0') !== ignores.join('\0')) await pair.update('home', id, { ignores });
    if (vm.ignore.join('\0') !== ignores.join('\0')) await pair.update('vm', id, { ignores });
  }

  async tick(
    projectId: string,
    remoteId: string,
    active: () => boolean,
    signal?: AbortSignal,
    read: VmRead = directRead,
    scheduledAt: number | null = performance.now(),
  ): Promise<void> {
    const health = this.health.getState(remoteId);
    if (!active() || !health.online || health.apiKeyRejected || !health.versionMatches) return;
    if (await this.hasOpenHold(projectId)) return;
    const binding = await this.bindings.get(projectId);
    if (!active() || binding?.state !== 'remote' || binding.remoteId !== remoteId) return;
    let state = this.projects.get(projectId);
    if (!state || state.remoteId !== remoteId || state.lifetime?.aborted) {
      state = { remoteId, step: 'create', hasGit: false, warning: null };
      this.projects.set(projectId, state);
    }
    state.lifetime ??= signal;
    // A capacity wake or an explicit replica pull must not repeat a long tree inspection.
    if (
      state.pendingDocker &&
      (scheduledAt === null || scheduledAt <= state.pendingDocker.deferredAt)
    )
      return;
    try {
      await this.runUpkeep(
        projectId,
        state,
        () => active() && this.projects.get(projectId) === state,
        read,
        signal,
      );
      state.retryWarning = undefined;
    } catch (error) {
      if (!active() || this.projects.get(projectId) !== state) return;
      rethrowDeferred(error);
      state.initialFoldersChecked = false;
      state.paired = undefined;
      const diagnostic = fileSyncFailureDiagnostic(error);
      const warning = retryWarningMessage(diagnostic.cause);
      const level = warning === state.retryWarning ? 'warn' : 'error';
      state.retryWarning = warning;
      logger[level]({ ...diagnostic, projectId, step: state.step }, 'Remote file sync will retry');
    }
  }

  private async runUpkeep(
    projectId: string,
    state: ProjectState,
    active: () => boolean,
    read: VmRead,
    signal?: AbortSignal,
  ): Promise<void> {
    const { remoteId } = state;
    const pair = this.folderPairs.for(remoteId, read);
    if (state.step === 'create' && !state.initialFoldersChecked) {
      state.hasGit = (await this.files.initialFolders(projectId)).some(
        (folder) => folder.kind === 'git',
      );
      state.initialFoldersChecked = true;
    }
    if (!active()) return;
    const vmBeforeUpkeep = await sharedGitStatus(this.files, this.host, projectId, remoteId, read);
    if (!active()) return;
    const expectsGitShare = state.hasGit || vmBeforeUpkeep !== undefined;
    if (vmBeforeUpkeep && (await this.hasOpenHold(projectId, vmBeforeUpkeep))) {
      await this.checkSync(projectId, state, pair, active, read, 'observe', expectsGitShare);
      return;
    }
    if (!active()) return;
    if (state.resume?.size) await this.resumeOwed(projectId, state, pair);
    if (!active()) return;
    if (state.step !== 'done') {
      await this.move(
        projectId,
        state,
        pair,
        active,
        read,
        state.hasGit ? vmBeforeUpkeep : undefined,
      );
      // Migration's revert and ordinary upkeep must never run in the same tick.
      return;
    }
    if (!state.dockerExclusionsChecked) {
      const proceed = await this.removePassedDockerExclusions(
        projectId,
        state,
        active,
        read,
        vmBeforeUpkeep,
        signal,
      );
      if (!proceed || !active()) return;
    }
    const now = Date.now();
    if (
      state.hasGit &&
      (state.ignoresRepairedAt === undefined || now - state.ignoresRepairedAt >= CHECK_INTERVAL_MS)
    ) {
      await this.repairGitIgnores(projectId, remoteId, pair, read);
      state.ignoresRepairedAt = now;
    }
    if (!active()) return;
    await this.checkSync(projectId, state, pair, active, read, 'maintain', expectsGitShare);
    if (!state.hasGit || !vmBeforeUpkeep || !active()) return;
    const vm = await read(() => this.host.gitCoordinatorStatus(remoteId, projectId));
    if (!active() || (await this.hasOpenHold(projectId, vm))) return;
    if (!active()) return;
    const owner = this.followVmRecord(projectId, vm, state);
    if (owner === null || !active()) return;
    if (owner === 'home') {
      await this.protectLaneBranches(projectId, remoteId, state, vm.worktreeBranches);
      if (!active()) return;
    }
    await this.healWatches(projectId, pair, state, owner, active);
    if (!active()) return;
    // Receiver maintenance only: it never changes the owner's side or the VM index.
    const id = projectFolderId(projectId, 'git');
    const receiver = opposite(owner);
    const config = await pair.configuration(receiver, id);
    if (!active() || config.type !== 'receiveonly' || config.paused) return;
    const receiverStatus = await pair.status(receiver, id);
    if (!active()) return;
    const result = await pair.revertReceiver(receiver, id, { receiverStatus, stop: active });
    if (!active() || result === 'deferred' || (result === 'clean' && !receiverIdle(receiverStatus)))
      return;
    state.warning = null;
    // While the PC owns Git, the VM index changes only through confirmed checkpoints.
    if (result !== 'clean' || owner === 'home') return;
    // Each change of Git control starts a new receiver lifetime, even when Git left and came
    // back between two ticks, so an earlier rebuild no longer applies.
    const revision = this.gitOwner.revision(projectId);
    if (state.homeHeadRevision !== revision) {
      state.homeHead = undefined;
      state.homeHeadRevision = revision;
    }
    const root = await this.files.folderPath(projectId);
    const head = await this.git.mirroredHead(projectId, root);
    if (!active() || head === null || head === state.homeHead) return;
    await this.git.refreshIndexFromHead(projectId, root);
    state.homeHead = head;
  }

  /** While this PC owns Git, its hooks refuse changes to branches that VM worktrees check out. */
  private async protectLaneBranches(
    projectId: string,
    remoteId: string,
    state: ProjectState,
    worktreeBranches: string[],
  ): Promise<void> {
    try {
      const warning = await this.guard.protectBranches(projectId, remoteId, worktreeBranches);
      if (warning && warning !== state.laneBranchesWarning) logger.warn({ projectId }, warning);
      state.laneBranchesWarning = warning;
    } catch (error) {
      // The previous protection stays installed until a refresh succeeds.
      logger.warn(
        failureFields(error, { projectId }),
        'VM worktree branch protection was not refreshed',
      );
    }
  }

  /**
   * The owner upkeep may act for, or null when this PC's cache disagrees with the VM record in a
   * way only a handover or step-down may settle.
   */
  private followVmRecord(
    projectId: string,
    vm: GitCoordinatorRecord,
    state: ProjectState,
  ): GitOwner | null {
    const verdict = this.gitOwner.verdict(projectId, vm);
    if (isTransitionVerdict(verdict)) return null;
    const cachedOwner = this.gitOwner.get(projectId);
    if (verdict === 'in_sync' || verdict === 'legacy_home') return cachedOwner;
    if (followsVm(verdict, cachedOwner)) {
      this.gitOwner.followVm(projectId, vm);
      return 'vm';
    }
    state.warning =
      verdict === 'home_ahead'
        ? 'Git is moving to this PC. File sync continues after the move finishes.'
        : 'The VM took Git back while this PC was away. File sync continues after this PC gives up Git.';
    return null;
  }

  private async checkSync(
    projectId: string,
    state: ProjectState,
    pair: FolderPair,
    active: () => boolean,
    read: VmRead,
    mode: 'observe' | 'maintain',
    expectsGitShare: boolean,
  ): Promise<void> {
    const now = Date.now();
    if (!active() || (state.lastCheck !== undefined && now - state.lastCheck < CHECK_INTERVAL_MS))
      return;
    state.lastCheck = now;
    try {
      const folders = await this.files.projectFolders(projectId);
      const configurations = await Promise.all(
        folders.map(async (folder) => ({
          ...folder,
          config: await pair.configuration('home', folder.id),
        })),
      );
      const code = configurations.find((folder) => folder.kind === 'code');
      const homeId = this.files.device().deviceId;
      const peers = code?.config.devices.filter((device) => device.deviceID !== homeId);
      if (peers && peers.length !== 1)
        throw new AppError('Expected one VM device in the code folder', FILE_SYNC_VM_DEVICE_COUNT);
      const peerId = peers?.[0]?.deviceID;
      const [connected, statuses, vmStatus] = await Promise.all([
        peerId ? this.files.isConnected(peerId) : null,
        Promise.all(
          configurations.map(async (folder) => ({
            ...folder,
            status: await pair.status('home', folder.id, {
              // Syncthing's completion endpoint responds 404 while the folder is paused.
              peer: folder.kind === 'code' && !folder.config.paused ? peerId : undefined,
            }),
          })),
        ),
        code
          ? pair.status('vm', code.id).catch((error: unknown) => {
              rethrowDeferred(error);
              logger.warn(
                failureFields(error, { projectId }),
                'VM file sync status could not be read',
              );
              return null;
            })
          : null,
      ]);
      if (!active()) return;
      const observations = new Map<string, SyncObservation>();
      const warnings: { message: string; problem: FileSyncProblem }[] = [];
      /** Returns the count once it has lasted `limit`, otherwise 0. */
      const observe = (
        key: string,
        count: number,
        limit: number,
        message: (since: string) => string,
        problem: FileSyncProblem,
        bytes?: number,
      ): number => {
        if (count <= 0) return 0;
        const previous = state.observations?.get(key);
        const since =
          !previous ||
          count < previous.count ||
          (bytes !== undefined && previous.bytes !== undefined && bytes < previous.bytes)
            ? now
            : previous.since;
        observations.set(key, { since, count, bytes });
        if (now - since < limit) return 0;
        warnings.push({ message: message(new Date(since).toTimeString().slice(0, 5)), problem });
        return count;
      };
      for (const kind of expectsGitShare ? (['code', 'git'] as const) : (['code'] as const)) {
        const label = kind === 'code' ? 'Project files' : 'Git history';
        observe(
          `missing:${kind}`,
          folders.some((folder) => folder.kind === kind) ? 0 : 1,
          PROBLEM_GRACE_MS,
          (since) => `This PC has not shared the ${label} folder since ${since}.`,
          'setup',
        );
      }
      observe(
        'connection',
        connected === false ? 1 : 0,
        PROBLEM_GRACE_MS,
        (since) =>
          `No file sync connection to the VM since ${since}; changes do not move between this PC and the VM.`,
        'connection',
      );
      const homeCode = statuses.find((folder) => folder.kind === 'code');
      const vmCount = vmStatus
        ? (vmStatus.errors ?? 0)
        : (state.observations?.get('vm-failed')?.count ?? 0);
      const vmFailed = observe(
        'vm-failed',
        vmCount,
        PROBLEM_GRACE_MS,
        (since) => `${vmCount} files on the VM fail to sync since ${since}.`,
        'failed-files',
      );
      const homeCount = homeCode?.status.errors ?? 0;
      const homeFailed = observe(
        'home-failed',
        homeCount,
        PROBLEM_GRACE_MS,
        (since) => `${homeCount} files on this PC fail to sync since ${since}.`,
        'failed-files',
      );
      for (const { id, kind, config, status } of statuses) {
        const error = folderError(config, status, kind !== 'code');
        observe(
          `error:${id}`,
          error ? 1 : 0,
          PROBLEM_GRACE_MS,
          (since) => `File sync at home has an error since ${since}: ${error}.`,
          !config.paused && !status.error?.trim() && (status.errors ?? 0) > 0
            ? 'failed-files'
            : 'error',
        );
      }
      const stalled = `no progress for ${STALLED_MS / 60_000} minutes`;
      for (const { id, status } of statuses) {
        observe(
          `home:${id}`,
          status.needTotalItems,
          STALLED_MS,
          (since) =>
            `This PC has not received ${status.needTotalItems} pending file sync items since ${since} (${stalled}).`,
          'stalled',
          status.needBytes,
        );
        const { peer } = status;
        if (peer) {
          observe(
            `peer:${id}`,
            peer.needItems,
            STALLED_MS,
            (since) =>
              `The VM has not received ${peer.needItems} pending file sync items from this PC since ${since} (${stalled}).`,
            'stalled',
            peer.needBytes,
          );
        }
      }
      state.observations = observations;
      // For the measured status only. A count of the VM sets it. A rejected read sets it only
      // to a retained count that is past the grace time: a zero from a rejected read, or an
      // answer without a count, is no evidence of recovery and leaves it as it is.
      if (typeof vmStatus?.errors === 'number' || (!vmStatus && vmFailed > 0))
        state.vmFailedReport = vmFailed;
      state.checkWarning = warnings[0]?.message ?? null;
      state.checkProblem = warnings[0]?.problem;
      state.failed = homeFailed || vmFailed ? { home: homeFailed, vm: vmFailed } : undefined;
      if (mode === 'observe') return;
      if (homeCount === 0 && vmCount === 0) state.autoFixAttempt = undefined;
      if (state.failed && active())
        await this.fixAutomatically(
          projectId,
          state,
          { home: homeCount, vm: vmCount },
          now,
          active,
          read,
        );
      if (vmStatus?.sequence !== undefined && active())
        await this.scanVmOwnership(projectId, state, vmStatus.sequence, now, active, read);
    } catch (error) {
      if (!active()) return;
      if (error instanceof RoutineCapacityBusy) {
        state.lastCheck = undefined;
        throw error;
      }
      const diagnostic = fileSyncFailureDiagnostic(error);
      if (error instanceof AppError && error.code === FILE_SYNC_VM_DEVICE_COUNT) {
        state.checkProblem = 'setup';
        state.checkWarning = retryWarningMessage(diagnostic.cause);
      } else {
        state.checkProblem = 'error';
        state.checkWarning = 'DevChain could not read the file sync status. It will try again.';
      }
      logger.warn({ ...diagnostic, projectId }, 'Remote file sync check failed');
    }
  }

  private async fixAutomatically(
    projectId: string,
    state: ProjectState,
    counts: FileSyncFailedCounts,
    now: number,
    active: () => boolean,
    read: VmRead,
  ): Promise<void> {
    if (!this.autoFix.get(projectId).enabled) return;
    const previous = state.autoFixAttempt;
    if (
      previous &&
      previous.home === counts.home &&
      previous.vm === counts.vm &&
      now - previous.at < STALLED_MS
    )
      return;
    state.autoFixAttempt = { ...counts, at: now };
    try {
      const revision = this.files.getIgnoresRevision(projectId);
      const failed = await this.failures.failed(projectId, read);
      if (!active() || !this.autoFix.get(projectId).enabled) return;
      await this.applyAutomaticExclusions(projectId, failed.groups, revision, now, active, read);
    } catch (error) {
      if (error instanceof RoutineCapacityBusy) {
        state.autoFixAttempt = previous;
        throw error;
      }
      logger.warn(failureFields(error, { projectId }), 'Automatic file sync exclusions will retry');
    }
  }

  private scanInputs(
    projectId: string,
    revision = this.files.getIgnoresRevision(projectId),
  ): string {
    return JSON.stringify([
      revision,
      this.exclusions.get(projectId),
      this.gitOwner.get(projectId),
      this.gitOwner.fence(projectId),
    ]);
  }

  private finishDockerCheck(state: ProjectState): void {
    state.pendingDocker = undefined;
    state.dockerExclusionsChecked = true;
  }

  private async removePassedDockerExclusions(
    projectId: string,
    state: ProjectState,
    active: () => boolean,
    read: VmRead,
    before: GitCoordinatorRecord | undefined,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const { remoteId } = state;
    if (!this.exclusions.get(projectId).length) {
      this.finishDockerCheck(state);
      return true;
    }
    const { rootPath } = await this.storage.getProject(projectId);
    if (!active()) return false;
    const inputs = this.scanInputs(projectId);
    const rows = await this.dockerChecks.evaluate(projectId, remoteId, signal, {
      rootPath,
      candidates: state.pendingDocker?.candidates,
    });
    if (!active()) return false;
    const passed = rows.filter((row) => row.status === 'will-remove').map((row) => row.pattern);
    if (!passed.length) {
      this.finishDockerCheck(state);
      return true;
    }

    // Only the candidate paths survive a wait. Even an unchanged Git fence and ignore
    // revision say nothing about new binds or foreign-owned files.
    state.pendingDocker = { candidates: new Set(passed), deferredAt: performance.now() };
    const vm = await sharedGitStatus(this.files, this.host, projectId, remoteId, read);
    if (!active()) return false;
    const [root, binding, held] = await Promise.all([
      this.files.folderPath(projectId),
      this.bindings.get(projectId),
      this.hasOpenHold(projectId, vm),
    ]);
    if (!active() || held || binding?.state !== 'remote' || binding.remoteId !== remoteId)
      return false;
    if (
      root !== rootPath ||
      (state.hasGit && !vm) ||
      this.scanInputs(projectId) !== inputs ||
      vm?.owner !== before?.owner ||
      vm?.generation !== before?.generation
    )
      return false;
    if (vm && this.gitOwner.verdict(projectId, vm) !== 'in_sync') return true;

    const removed = this.dockerRemovals.remove(projectId, remoteId, root, passed);
    this.finishDockerCheck(state);
    if (!removed) return true;
    state.step = 'ignores';
    state.pendingIgnores = {
      revision: this.files.getIgnoresRevision(projectId),
      installed: codeIgnores(this.exclusions.get(projectId), this.files.getIgnores(projectId)),
      next: 'vm',
    };
    return (await this.applyIgnores(projectId, active, read)).applied;
  }

  private async scanVmOwnership(
    projectId: string,
    state: ProjectState,
    sequence: number,
    now: number,
    active: () => boolean,
    read: VmRead,
  ): Promise<void> {
    if (!this.autoFix.get(projectId).enabled) return;
    const previous = state.ownershipScan;
    if (
      previous &&
      (sequence === previous.inspectedSequence ||
        now - previous.attemptedAt < OWNERSHIP_SCAN_INTERVAL_MS)
    )
      return;
    const scan = { ...previous, attemptedAt: now };
    state.ownershipScan = scan;
    const revision = this.files.getIgnoresRevision(projectId);
    const inputs = this.scanInputs(projectId, revision);
    const progress =
      state.pendingScan?.inputs === inputs && state.pendingScan.sequence === sequence
        ? state.pendingScan.progress
        : {};
    state.pendingScan = undefined;
    try {
      const result = await this.suggestions.vmSuggestions(projectId, state.remoteId, [], {
        read,
        progress,
      });
      if (this.scanInputs(projectId) !== inputs) return;
      if (!active() || !this.autoFix.get(projectId).enabled) return;
      if (
        await this.applyAutomaticExclusions(
          projectId,
          result.groups,
          revision,
          now,
          active,
          read,
          'vm',
        )
      )
        scan.inspectedSequence = sequence;
    } catch (error) {
      if (error instanceof RoutineCapacityBusy) {
        state.ownershipScan = previous;
        if (state.pendingIgnores) state.pendingIgnores.sequence = sequence;
        else state.pendingScan = { inputs, sequence, progress };
        throw error;
      }
      logger.warn(failureFields(error, { projectId }), 'VM ownership exclusions will retry');
    }
  }

  private async applyAutomaticExclusions(
    projectId: string,
    suggestions: ExclusionSuggestion[],
    revision: number,
    now: number,
    active: () => boolean,
    read: VmRead,
    sourceSide?: 'vm',
  ): Promise<boolean> {
    const groups = suggestions.filter(
      (group) =>
        isSelectableExclusion(group) &&
        group.selected &&
        group.reasonKind === 'foreignOwner' &&
        !group.home?.tracked &&
        !group.vm?.tracked &&
        group.patternChecksPassed === true,
    );
    const current = this.files.getIgnores(projectId);
    const additions = groups
      .flatMap((group) => group.patterns)
      .filter((pattern) => !current.includes(pattern));
    const list = [...new Set([...current, ...additions])];
    if (additions.length === 0) return true;
    if (!IgnorePatternsSchema.safeParse(list).success) return false;
    if (await this.hasOpenHold(projectId)) return false;
    if (!active()) return false;
    // Record the saved revision once, even if its second push must wait for another turn.
    const ignores = this.files.setIgnores(projectId, list, revision);
    for (const side of ['home', 'vm'] as const) {
      const patterns = [
        ...new Set(
          groups
            .filter((group) => (sourceSide ?? group.side) === side)
            .flatMap((group) => group.patterns)
            .filter((pattern) => additions.includes(pattern)),
        ),
      ];
      if (patterns.length)
        this.autoFix.record(projectId, {
          at: new Date(now).toISOString(),
          kind: 'exclude',
          side,
          patterns,
        });
    }
    return (await this.applyIgnores(projectId, active, read, ignores)).applied;
  }

  private async hasActiveGitPair(
    projectId: string,
    pair: FolderPair,
    homeId: string,
    vmId: string,
  ): Promise<boolean> {
    const id = projectFolderId(projectId, 'git');
    const expectedDevices = (devices: { deviceID: string }[]) =>
      devices.length === 2 &&
      devices.some((d) => d.deviceID === homeId) &&
      devices.some((d) => d.deviceID === vmId);
    try {
      const home = await this.files.localGitConfiguration(projectId);
      if (
        home.paused ||
        home.type !== 'receiveonly' ||
        !expectedDevices(home.devices) ||
        home.versioning.type ||
        home.path !== (await this.files.folderPath(projectId, 'git'))
      )
        return false;
      const vm = await pair.configuration('vm', id);
      return !vm.paused && vm.type === 'sendonly' && expectedDevices(vm.devices);
    } catch (error) {
      if (isMissingFolder(error)) return false;
      throw error;
    }
  }

  private async move(
    projectId: string,
    state: ProjectState,
    pair: FolderPair,
    active: () => boolean,
    read: VmRead,
    vm?: GitCoordinatorRecord,
  ): Promise<void> {
    const { remoteId } = state;
    const codeId = projectFolderId(projectId, 'code');
    const gitId = projectFolderId(projectId, 'git');
    if (state.step === 'create') {
      const folders = await this.files.projectFolders(projectId);
      if (!active() || !folders.some((folder) => folder.kind === 'code')) return;
    }
    // Directions follow the VM record: a stale cache after a VM reclaim must not undo it.
    let owner: GitOwner = this.gitOwner.get(projectId);
    if (vm) {
      const followed = this.followVmRecord(projectId, vm, state);
      if (followed === null) return;
      owner = followed;
    }
    const fence = this.gitOwner.fence(projectId);
    if (state.step === 'create') {
      if (state.hasGit) {
        const home = this.files.device();
        const host = await read(() => this.host.syncDevice(remoteId));
        if (!active()) return;
        if (state.paired?.homeId !== home.deviceId || state.paired.vmId !== host.deviceId) {
          await this.files.addPeer(host);
          if (!active()) return;
          await this.host.syncPeer(remoteId, home);
          state.paired = { homeId: home.deviceId, vmId: host.deviceId };
        }
        const resumeReceiver =
          owner === 'vm' &&
          vm?.owner === 'vm' &&
          (await this.hasActiveGitPair(projectId, pair, home.deviceId, host.deviceId));
        if (!active()) return;
        const ensureVm = () =>
          this.host.syncFolders(
            remoteId,
            {
              projectId,
              kind: 'git',
              type: owner === 'vm' ? 'sendonly' : 'receiveonly',
              peerDeviceId: home.deviceId,
              ignores: gitIgnores(true),
            },
            fence,
          );
        const ensureHome = () =>
          this.files.ensureFolder({
            projectId,
            kind: 'git',
            type: owner === 'home' ? 'sendonly' : 'receiveonly',
            peerDeviceId: host.deviceId,
            ignores: gitIgnores(true),
            paused: !resumeReceiver,
          });
        if (owner === 'vm') {
          // A hold can block the sender call, so restore an established receiver within ensure.
          await ensureHome();
          await ensureVm();
        } else {
          await ensureVm();
          await ensureHome();
          // A VM reclaim during home configuration can turn the VM back into a sender.
          await pair.update('vm', gitId, { paused: false }, { fence });
        }
        if (!resumeReceiver) await pair.update('home', gitId, { paused: false });
        await Promise.all([pair.scan('vm', gitId), pair.scan('home', gitId)]);
      }
      state.paired = undefined;
      state.step = state.hasGit ? 'settle' : 'ignores';
    }
    if (!active()) return;
    if (state.step === 'settle') {
      const receiver = opposite(owner);
      const config = await pair.configuration(receiver, gitId);
      if (config.type !== 'receiveonly' || config.paused)
        throw new AppError('Git share is not receiving', FILE_SYNC_GIT_NOT_RECEIVING);
      const receiverStatus = await pair.status(receiver, gitId);
      if (!active()) return;
      const result = await pair.revertReceiver(receiver, gitId, { receiverStatus, stop: active });
      if (!active() || result === 'reverted') return;
      const sender = result === 'clean' ? await pair.status(owner, gitId, { peer: true }) : null;
      if (!active()) return;
      if (!sender || !evaluateCompletion(sender, receiverStatus).done) {
        state.warning =
          'Git sync is still settling. The file sync update will retry automatically.';
        return;
      }
      state.step = 'ignores';
    }
    if (!active()) return;
    if (state.step === 'ignores') {
      if (state.pendingIgnores) {
        await this.applyIgnores(projectId, active, read);
        return;
      }
      const ignores = codeIgnores(this.exclusions.get(projectId), this.files.getIgnores(projectId));
      await pair.update('vm', codeId, { ignores });
      if (!active()) return;
      await pair.update('home', codeId, { ignores });
      state.step = 'directions';
    }
    if (!active()) return;
    if (state.step === 'directions') {
      // Unpausing here also recovers a restart pause that a home restart forgot to resume.
      await pair.update('vm', codeId, { type: 'sendreceive', paused: false });
      await pair.update('home', codeId, { type: 'sendreceive', paused: false });
      state.step = 'guard';
    }
    if (!active()) return;
    if (state.step === 'guard') {
      if (state.hasGit) {
        state.guardWarning =
          owner === 'vm'
            ? await this.guard.install(projectId, remoteId)
            : (
                await this.host.installGitGuard(
                  remoteId,
                  projectId,
                  { homeName: hostname(), reason: 'pc-git' },
                  fence,
                )
              ).warning;
      }
      state.step = 'done';
      state.warning = null;
    }
  }
}

function retryWarningMessage(cause: string): string {
  return `File sync could not finish updating this project: ${cause}. It will retry automatically.`;
}

const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && IDENTIFIER.test(value) ? value : undefined;
}

/** The log fields of a failure: its path-safe diagnostic and the caller's ids. */
function failureFields(error: unknown, ids: Record<string, unknown>): Record<string, unknown> {
  return { ...fileSyncFailureDiagnostic(error), ...ids };
}

/**
 * What a file sync failure shows to the user and writes to the log. A runtime
 * message, a stack and Node's error properties can hold an absolute path
 * (docs/risks.md — Secrets and PII), also in an `AppError` that wraps such a
 * message. So only a fixed message of this service or an identifier (an error
 * code, an error name, a system call) leaves this function.
 */
export function fileSyncFailureDiagnostic(error: unknown): { cause: string; syscall?: string } {
  if (error instanceof AppError) {
    if (FIXED_MESSAGE_CODES.has(error.code)) return { cause: error.message };
    return { cause: identifier(error.code) ?? 'AppError' };
  }
  if (typeof error !== 'object' || error === null) return { cause: 'Unknown error' };
  const { code, name, syscall } = error as { code?: unknown; name?: unknown; syscall?: unknown };
  const cause = identifier(code) ?? identifier(name) ?? 'Unknown error';
  const call = identifier(syscall);
  return call ? { cause, syscall: call } : { cause };
}

/** What is wrong with a home folder, in the order a user should fix it; null when nothing is. */
function folderError(
  config: { paused: boolean },
  status: FolderSyncStatus,
  includeFailedFiles = true,
): string | null {
  if (config.paused) return 'folder is paused';
  const message = status.error?.trim();
  if (message) return message;
  if (includeFailedFiles && (status.errors ?? 0) > 0) return `${status.errors} files failed`;
  if (status.state === 'error') return 'folder is in an error state';
  return null;
}
