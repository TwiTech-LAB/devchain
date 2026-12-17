import { Inject, Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, relative, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { AppError } from '../../../common/errors/error-types';
import { createLogger } from '../../../common/logging/logger';
import { FILE_SYNC_PATHS, type FileSyncPaths } from '../../file-sync/file-sync-paths';
import { gitIgnores, revertibleReceiveOnlyCount } from '../../file-sync/file-sync.dto';
import {
  evaluateSymmetricCompletion,
  FileSyncService,
  projectFolderId,
} from '../../file-sync/file-sync.service';
import { HomeGitGuardService } from '../../file-sync/home-git-guard.service';
import { compileIgnoreList } from '../../file-sync/ignore-pattern-matcher';
import { projectRepository } from '../../file-sync/project-repository';
import { GitService } from '../../git/services/git.service';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import { GitCoordinatorIndexService } from '../git-coordinator/git-coordinator-index.service';
import type { GitCoordinatorRecord, GitFence } from '../git-coordinator/git-coordinator.dto';
import {
  exportIndexSnapshot,
  internalGitEnv,
  missingObjects,
  refsDigest,
  unsupportedRefStorage,
} from '../git-coordinator/git-checkpoint';
import { DEFAULT_GIT_COORDINATOR_TIMINGS } from '../git-coordinator/git-coordinator.service';
import { GitOwnerStore } from '../git-owner.store';
import { RemoteHostClient } from '../operations/remote-host.client';
import { FolderPairs, isMissingFolder, type FolderPair } from '../sync/folder-pair';
import { RemoteFileSyncService } from '../sync/remote-file-sync.service';
import { RemoteLiveSyncService } from '../sync/remote-live-sync.service';
import { hostErrorCode } from '../transport/host-transport';
import { waitForChangeBarrier } from './change-barrier';
import { RECOVERY_MARKER, gitBackupRoot } from './home-git-recovery-refs';
import {
  HomeGitTransitions,
  gitReclaimPending,
  isHomeGitSuperseded,
  type HomeGitStepDownContext,
  type HomeGitTransitionContext,
} from './home-git-transitions';

const logger = createLogger('HomeGitHandover');
export const HOME_GIT_HANDOVER_TIMINGS = Symbol('HOME_GIT_HANDOVER_TIMINGS');
export const DEFAULT_HOME_GIT_HANDOVER_TIMINGS = {
  barrierPollMs: 100,
  /** Waiting for VM Git processes to exit before the VM guard goes in. */
  drainMs: 90_000,
  barrierMs: 120_000,
  renewMs: DEFAULT_GIT_COORDINATOR_TIMINGS.leaseMs / 3,
  settleMs: 10 * 60_000,
  retryMs: 250,
};
export type HomeGitHandoverTimings = typeof DEFAULT_HOME_GIT_HANDOVER_TIMINGS;
/** A lost answer or a lease that moved on shows as a fence refusal; the VM record says where. */
const MAX_REREADS = 5;
const backupIgnore = compileIgnoreList([
  ...gitIgnores(true).filter((pattern) => pattern !== '/index'),
  '/.stfolder',
  '/.stignore',
  '/.stversions',
]);

/**
 * Handover (VM → PC) and step-down (PC gives up after a VM reclaim), run by home under its Git
 * admission queue and the project's live-sync queue, so no home write or upkeep runs between
 * steps. The VM journals each handover phase; home resumes from whatever phase the VM record
 * shows. See docs/git-coordinator.md (Handover and step-down).
 */
@Injectable()
export class HomeGitHandoverService extends HomeGitTransitions {
  constructor(
    private readonly host: RemoteHostClient,
    private readonly files: FileSyncService,
    private readonly guard: HomeGitGuardService,
    private readonly indexes: GitCoordinatorIndexService,
    private readonly owners: GitOwnerStore,
    private readonly git: GitService,
    private readonly executor: ProcessExecutor,
    private readonly live: RemoteLiveSyncService,
    private readonly upkeep: RemoteFileSyncService,
    @Inject(FILE_SYNC_PATHS) private readonly paths: FileSyncPaths,
    @Inject(HOME_GIT_HANDOVER_TIMINGS) private readonly timings: HomeGitHandoverTimings,
    @Inject(FolderPairs) private readonly folderPairs: Pick<FolderPairs, 'for'>,
  ) {
    super();
  }

  async handover(context: HomeGitTransitionContext): Promise<void> {
    await this.live.runExclusive(context.projectId, () => this.runHandover(context));
  }

  async stepDown(context: HomeGitStepDownContext): Promise<void> {
    const settle = () => this.runStepDown(context);
    if (context.runInTarget) await context.runInTarget(settle);
    else await this.live.runExclusive(context.projectId, settle);
  }

  private async runHandover(context: HomeGitTransitionContext): Promise<void> {
    const { projectId, remoteId, signal, writeId } = context;
    if (!writeId) throw new Error('A Git handover needs the home write it is for');
    const steps = new StepTimer('handover', projectId);
    const reclaimed = new AbortController();
    const lease = new LeaseRenewal(this.host, remoteId, projectId, this.timings.renewMs, reclaimed);
    const beforeFlip = AbortSignal.any([signal, reclaimed.signal]);
    let record = context.record;
    let handoverId = record.transition?.id;
    let rereads = 0;
    try {
      for (;;) {
        reclaimed.signal.throwIfAborted();
        if (handoverId && record.supersededHandovers?.includes(handoverId))
          throw homeGitSuperseded();
        const transition = record.transition;
        if (transition?.kind === 'handover') handoverId = transition.id;
        if (transition?.kind === 'handover' && record.homeWrites[writeId] !== undefined)
          context.published?.(record);
        if (transition && transition.kind !== 'handover') throw gitReclaimPending();
        if (!transition) {
          lease.stop();
          if (record.owner === 'home') break;
        }
        const fence: GitFence = {
          expectedGeneration: record.generation,
          transitionId: transition?.id ?? null,
        };
        if (transition) lease.keep(fence);
        try {
          if (!transition) {
            beforeFlip.throwIfAborted();
            const id = randomUUID();
            context.started?.(id);
            handoverId = id;
            record = await steps.run('begin', () =>
              this.host.handoverBegin(remoteId, projectId, {
                ...fence,
                id,
                homeName: hostname(),
              }),
            );
          } else if (transition.phase === 'draining') {
            if (!transition.sequences) {
              record = await steps.run('drain', () =>
                this.drain(remoteId, projectId, fence, beforeFlip),
              );
              continue;
            }
            const sequences = transition.sequences;
            await steps.run('barrier', () =>
              this.barrier(remoteId, projectId, sequences, beforeFlip),
            );
            // The last moment a lost supervisor can still abort: after this, finish forward.
            beforeFlip.throwIfAborted();
            record = await steps.run('vm-receiving', () =>
              this.host.handoverPhase(remoteId, projectId, { ...fence, phase: 'vm-receiving' }),
            );
          } else if (transition.phase === 'vm-receiving') {
            record = await steps.run('home-sending', () =>
              this.host.handoverPhase(remoteId, projectId, { ...fence, phase: 'home-sending' }),
            );
          } else if (transition.phase === 'home-sending') {
            await steps.run('home-sendonly', () =>
              this.folderPairs.for(remoteId).update('home', projectFolderId(projectId, 'git'), {
                type: 'sendonly',
                ignores: gitIgnores(true),
                paused: false,
              }),
            );
            record = await steps.run('publish', () =>
              this.host.handoverPhase(remoteId, projectId, {
                ...fence,
                phase: 'published',
                writeId,
              }),
            );
          } else {
            await steps.run('home-finish', () =>
              this.finish(remoteId, projectId, fence, transition.id),
            );
            record = await steps.run('complete', () =>
              this.host.handoverComplete(remoteId, projectId, fence),
            );
          }
        } catch (error) {
          if (hostErrorCode(error) !== 'GIT_GENERATION_MISMATCH' || ++rereads > MAX_REREADS)
            throw error;
          record = await this.host.gitCoordinatorStatus(remoteId, projectId);
        }
      }
      this.owners.commitSettled(projectId, record);
      steps.done();
    } catch (error) {
      lease.stop();
      const failure: unknown = reclaimed.signal.aborted ? reclaimed.signal.reason : error;
      if (isHomeGitSuperseded(failure)) context.superseded?.();
      else await this.abortBeforeFlip(remoteId, projectId, record);
      throw failure;
    }
  }

  /** Waits for VM Git processes to exit; the VM then installs its guard and records sequences. */
  private async drain(
    remoteId: string,
    projectId: string,
    fence: GitFence,
    signal: AbortSignal,
  ): Promise<GitCoordinatorRecord> {
    const deadline = Date.now() + this.timings.drainMs;
    for (;;) {
      signal.throwIfAborted();
      try {
        return await this.host.handoverPhase(remoteId, projectId, { ...fence, phase: 'draining' });
      } catch (error) {
        if (hostErrorCode(error) !== 'GIT_VM_HELD' || Date.now() >= deadline) throw error;
        await sleep(this.timings.retryMs);
      }
    }
  }

  /**
   * Every VM change up to the recorded sequences is on this PC or failed here. Receive-only
   * changes in this PC's `.git` are reverted so they do not hold the barrier.
   */
  private barrier(
    remoteId: string,
    projectId: string,
    sequences: Record<string, number>,
    signal: AbortSignal,
  ): Promise<void> {
    const self = this.files.device().deviceId;
    return waitForChangeBarrier({
      sequences,
      pair: this.folderPairs.for(remoteId),
      receiver: 'home',
      revertFolderId: projectFolderId(projectId, 'git'),
      signal,
      needed: (folderId, sequence) =>
        this.host.syncRemoteNeedThrough(remoteId, folderId, self, sequence),
      timeoutMs: this.timings.barrierMs,
      pollMs: this.timings.barrierPollMs,
      sleep: (ms) => sleep(ms, undefined, { signal }),
    });
  }

  /**
   * The PC side after the VM published home ownership: guard off, VM worktree branches
   * protected, then the VM's index installed so staged entries move with Git.
   */
  private async finish(
    remoteId: string,
    projectId: string,
    fence: GitFence,
    handoverId: string,
  ): Promise<void> {
    const record = await this.host.gitCoordinatorStatus(remoteId, projectId);
    if (record.supersededHandovers?.includes(handoverId)) throw homeGitSuperseded();
    if (record.generation !== fence.expectedGeneration || record.transition?.id !== handoverId)
      throw gitReclaimPending();
    const removed = await this.guard.remove(projectId, {
      refreshIndex: false,
      failOnReadError: true,
    });
    if (removed.warning) throw new Error(removed.warning);
    const unprotected = await this.guard.protectBranches(
      projectId,
      remoteId,
      record.worktreeBranches,
    );
    if (unprotected) logger.warn({ projectId }, unprotected);
    const root = await this.files.folderPath(projectId);
    await this.indexes.save(
      projectId,
      await this.host.gitCoordinatorIndex(remoteId, projectId),
      async (indexFile) => {
        const missing = await missingObjects(this.executor, root, indexFile);
        if (missing.length)
          throw new Error(`This PC does not have ${missing.length} objects of the VM index yet`);
      },
    );
    await this.indexes.replace(projectId, handoverId);
    // The VM's stat data does not match this checkout; refresh it so status stays fast.
    await this.executor.run({
      argv: ['git', '-c', 'gc.auto=0', 'update-index', '-q', '--refresh'],
      mode: 'pipe',
      cwd: root,
      env: internalGitEnv(),
      timeout: 60_000,
    });
  }

  /**
   * Before the flip, a failed or abandoned handover is aborted: the VM removes its guard before
   * it reopens holds. If that fails, the VM lease aborts it later.
   */
  private async abortBeforeFlip(
    remoteId: string,
    projectId: string,
    record: GitCoordinatorRecord,
  ): Promise<void> {
    const transition = record.transition;
    if (transition?.kind !== 'handover' || transition.phase !== 'draining') return;
    try {
      await this.host.handoverAbort(remoteId, projectId, {
        expectedGeneration: record.generation,
        transitionId: transition.id,
      });
    } catch (error) {
      logger.warn({ error, projectId }, 'Git handover abort failed; the VM lease will end it');
    }
  }

  private async runStepDown({
    projectId,
    remoteId,
    record,
    preserveSuperseded,
    startedAt = Date.now(),
    settled,
    signal,
  }: HomeGitStepDownContext) {
    signal.throwIfAborted();
    const steps = new StepTimer('step-down', projectId);
    const gitId = projectFolderId(projectId, 'git');
    const pair = this.folderPairs.for(remoteId);
    const fence: GitFence = { expectedGeneration: record.generation, transitionId: null };
    const root = await this.files.folderPath(projectId);
    const directory = join(root, '.git');
    const repository = await projectRepository(root, { allowUnbornHeadLink: true });
    if (repository === 'worktree') throw new Error('Git step-down requires a local .git directory');
    const backups = gitBackupRoot(this.paths, projectId);
    const first = join(backups, new Date(startedAt).toISOString().replace(/[:.]/g, '-'));
    let target = first;
    let backup: string | undefined;
    for (let attempt = 2; await exists(join(target, RECOVERY_MARKER)); attempt++) {
      backup = target;
      target = `${first}-${attempt}`;
    }
    const configuration = await pair.configuration('home', gitId).catch((error: unknown) => {
      if (!isMissingFolder(error)) throw error;
    });
    const paused = configuration?.paused === true;
    const previous = backup ? await readBackupState(backup) : undefined;
    const compareSnapshot =
      backup !== undefined &&
      (paused || (previous?.pausedDigest !== undefined && configuration?.type !== 'receiveonly'));
    // An active receive-only share can already have received the VM's files on a retry.
    const readDigest = !backup || compareSnapshot;
    if (repository === 'repository')
      await steps.run('guard', () => this.installStepDownGuard(projectId, remoteId, signal));
    const digest =
      readDigest && repository === 'repository'
        ? await refsDigest(this.executor, root).catch((error: unknown) => {
            logger.warn({ error, projectId }, 'Git refs could not be read before step-down');
          })
        : undefined;
    const raw = repository === 'missing' || (readDigest && digest === undefined);
    let repair = raw || !configuration;
    if (!repair && !paused) {
      const status = await pair.status('home', gitId).catch((error: unknown) => {
        if (!isMissingFolder(error)) throw error;
      });
      repair = !status || !!status.error || status.state === 'error';
    }
    const preserve = async (trackPaused: boolean) => {
      if (!(await exists(directory))) return;
      signal.throwIfAborted();
      const saved = await steps.run('backup', () =>
        this.backup(
          backups,
          target,
          root,
          { raw, trackPaused, signal },
          {
            projectId,
            remoteId,
            pcName: hostname(),
            createdAt: backup ? Math.max(Date.now(), startedAt) : startedAt,
          },
        ),
      );
      if (saved) {
        backup = target;
        logger.warn(
          { projectId, backup },
          'The surviving Git data on this PC was backed up before the VM copy replaces it',
        );
      }
    };
    if (
      !backup &&
      (paused ||
        repair ||
        preserveSuperseded ||
        digest !== record.checkpoint?.refsDigest ||
        (await this.receiverMayReplace(pair, gitId, fence, signal)))
    ) {
      await preserve(paused);
    } else if (
      compareSnapshot &&
      (await exists(directory)) &&
      (!previous?.pausedDigest ||
        previous.pausedDigest !== (await backupContentsDigest(directory, signal)))
    ) {
      await preserve(true);
    }
    signal.throwIfAborted();
    await steps.run('receiveonly', async () => {
      if (repair) {
        const peerDeviceId = (await this.host.syncDevice(remoteId)).deviceId;
        // A replacement uses the same home folder, even when it connects to a different VM.
        signal.throwIfAborted();
        await pair.remove('home', gitId);
        signal.throwIfAborted();
        await this.files.ensureFolder({
          projectId,
          kind: 'git',
          type: 'receiveonly',
          peerDeviceId,
          ignores: gitIgnores(true),
        });
      } else {
        await pair.update('home', gitId, {
          type: 'receiveonly',
          ignores: gitIgnores(true),
          paused: false,
        });
      }
    });
    // The cache follows the VM only after the step-down settles.
    const override = () => {
      signal.throwIfAborted();
      return pair.override('vm', gitId, fence);
    };
    if (backup || repair) {
      // Revert cannot remove changes this PC already advertised while it was send-only.
      await steps.run('override', override);
    }
    signal.throwIfAborted();
    let lastOverrideAt = Date.now();
    await steps.run('settle', () =>
      this.files.waitForComplete(gitId, {
        sender: async () => {
          const status = await pair.status('vm', gitId, { peer: true });
          // The VM may learn about this PC's last send-only files after the first Override.
          if (
            (backup || repair) &&
            status.state === 'idle' &&
            status.needTotalItems > 0 &&
            Date.now() - lastOverrideAt >= this.timings.retryMs
          ) {
            lastOverrideAt = Date.now();
            await override();
          }
          return status;
        },
        receiver: async () => {
          const receiverStatus = await pair.status('home', gitId);
          signal.throwIfAborted();
          if (!backup && revertibleReceiveOnlyCount(receiverStatus)) {
            await preserve(false);
            signal.throwIfAborted();
          }
          await pair.revertReceiver('home', gitId, { receiverStatus, stop: signal });
          return receiverStatus;
        },
        requireNoReceiveOnlyChanges: true,
        timeoutMs: this.timings.settleMs,
        pollIntervalMs: this.timings.barrierPollMs,
        signal,
        sides: { sender: 'the VM', receiver: 'this PC' },
      }),
    );
    signal.throwIfAborted();
    if (repair) {
      if ((await projectRepository(root, { allowUnbornHeadLink: true })) !== 'repository')
        throw new Error('The repaired Git share has no repository yet');
      await steps.run('guard', () => this.installStepDownGuard(projectId, remoteId, signal));
    }
    await steps.run('index', async () => {
      if (backup && (await readBackupState(backup)).rawIndex) {
        // read-tree opens the old index first. Its original bytes are already in the backup.
        signal.throwIfAborted();
        await rm(join(directory, 'index'), { force: true });
      }
      signal.throwIfAborted();
      await this.git.refreshIndexFromHead(projectId, root);
    });
    signal.throwIfAborted();
    this.upkeep.gitReceiverReady(projectId, repair);
    settled?.();
    this.owners.commitSettled(projectId, record);
    steps.done();
  }

  private async receiverMayReplace(
    pair: FolderPair,
    gitId: string,
    fence: GitFence,
    signal: AbortSignal,
  ): Promise<boolean> {
    signal.throwIfAborted();
    await Promise.all([pair.scan('home', gitId, { signal }), pair.scan('vm', gitId, { fence })]);
    const [home, vm] = await Promise.all([
      pair.status('home', gitId, { peer: true }),
      pair.status('vm', gitId, { peer: true }),
    ]);
    // Completion can describe old indexes. Check both sides after scanning and preserve
    // if either side still sees differences or the receiver has changes to revert.
    return (
      !evaluateSymmetricCompletion(home, vm).done ||
      Boolean(home.error || vm.error || home.peer?.needDeletes || vm.peer?.needDeletes) ||
      revertibleReceiveOnlyCount(home) > 0
    );
  }

  private async installStepDownGuard(
    projectId: string,
    remoteId: string,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const warning = await this.guard.install(projectId, remoteId);
    if (warning) logger.warn({ projectId }, warning);
  }

  private async backup(
    backups: string,
    target: string,
    root: string,
    { raw, trackPaused, signal }: { raw: boolean; trackPaused: boolean; signal: AbortSignal },
    recovery: { projectId: string; remoteId: string; pcName: string; createdAt: number },
  ): Promise<boolean> {
    if (!raw) {
      const storage = await unsupportedRefStorage(this.executor, root);
      if (storage !== undefined)
        throw new Error(`Git backup does not support ref storage ${JSON.stringify(storage)}`);
    }
    signal.throwIfAborted();
    await mkdir(backups, { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(backups, '.backup-'));
    try {
      const directory = join(root, '.git');
      let copied = false;
      await cp(directory, staging, {
        recursive: true,
        // Git resolves legacy symbolic-link refs from the repository, even when unborn.
        verbatimSymlinks: true,
        filter: async (source) => {
          if (source === directory) return true;
          if (!isBackupGitPath(relative(directory, source).split(sep).join('/'))) return false;
          const entry = await lstat(source);
          const included = entry.isFile() || entry.isDirectory() || entry.isSymbolicLink();
          copied ||= included;
          return included;
        },
      });
      if (!copied) return false;
      const pausedDigest = trackPaused && (await backupContentsDigest(staging, signal));
      const index = raw
        ? undefined
        : await exportIndexSnapshot(this.executor, root).catch((error: unknown) => {
            logger.warn(
              { error, projectId: recovery.projectId },
              'Git index export failed. Keeping the original index',
            );
          });
      const hasIndex = await exists(join(staging, 'index'));
      if (index) {
        if (hasIndex) await keepOriginalBackupFile(staging, 'index');
        await writeFile(join(staging, 'index'), index, { mode: 0o600 });
      }
      for (const name of ['objects', 'refs']) {
        if (!(await exists(join(staging, name)))) await mkdir(join(staging, name));
      }
      if (!(await readableBackupHead(staging))) {
        if (await exists(join(staging, 'HEAD'))) await keepOriginalBackupFile(staging, 'HEAD');
        await writeFile(join(staging, 'HEAD'), 'ref: refs/devchain/backup-head\n');
      }
      if (await exists(join(staging, RECOVERY_MARKER)))
        await keepOriginalBackupFile(staging, RECOVERY_MARKER);
      await writeFile(
        join(staging, RECOVERY_MARKER),
        JSON.stringify({
          ...recovery,
          state: 'pending',
          ...(pausedDigest && { pausedDigest }),
          ...(raw && { raw: true }),
          ...(!index && hasIndex && { rawIndex: true }),
        }),
        { mode: 0o600 },
      );
      signal.throwIfAborted();
      await rename(staging, target);
      // Local edits are still possible while Syncthing is paused. Retry with another snapshot
      // if the checkout changed during the copy, before the receiver can replace those bytes.
      if (pausedDigest && pausedDigest !== (await backupContentsDigest(directory, signal)))
        throw new Error('Git files changed while the paused receiver was being backed up');
      return true;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
}

function homeGitSuperseded(): AppError {
  return new AppError('The VM took Git back from this PC', 'GIT_HOME_WRITE_SUPERSEDED', 409);
}

/** Debug timings per step and in total. */
class StepTimer {
  private readonly started = Date.now();

  constructor(
    private readonly kind: string,
    private readonly projectId: string,
  ) {}

  async run<T>(step: string, work: () => Promise<T>): Promise<T> {
    const started = Date.now();
    try {
      return await work();
    } finally {
      logger.debug(
        { projectId: this.projectId, kind: this.kind, step, ms: Date.now() - started },
        'Git ownership step',
      );
    }
  }

  done(): void {
    logger.debug(
      { projectId: this.projectId, kind: this.kind, ms: Date.now() - this.started },
      'Git ownership move finished',
    );
  }
}

/** Keeps the VM's handover lease alive until home finishes the move. */
class LeaseRenewal {
  private timer?: NodeJS.Timeout;
  private fence?: GitFence;

  constructor(
    private readonly host: RemoteHostClient,
    private readonly remoteId: string,
    private readonly projectId: string,
    private readonly everyMs: number,
    private readonly reclaimed: AbortController,
  ) {}

  /** Publishing and rereading the VM record can change the fence while the handover runs. */
  keep(fence: GitFence): void {
    if (
      this.timer &&
      this.fence?.transitionId === fence.transitionId &&
      this.fence.expectedGeneration === fence.expectedGeneration
    )
      return;
    this.stop();
    this.fence = fence;
    this.timer = setInterval(() => {
      this.host.handoverRenew(this.remoteId, this.projectId, fence).catch((error: unknown) => {
        if (isHomeGitSuperseded(error)) {
          if (this.fence === fence) this.reclaimed.abort(error);
          return;
        }
        logger.warn({ error, projectId: this.projectId }, 'Git handover lease renewal failed');
      });
    }, this.everyMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.fence = undefined;
  }
}

async function keepOriginalBackupFile(staging: string, name: string): Promise<void> {
  const original = await mkdtemp(join(staging, '.original-'));
  await rename(join(staging, name), join(original, name));
}

function isBackupGitPath(path: string): boolean {
  const match = backupIgnore(path);
  return match.kind !== 'matched' || !match.ignored;
}

async function readBackupState(
  path: string,
): Promise<{ pausedDigest?: string; rawIndex?: boolean }> {
  const marker: unknown = JSON.parse(await readFile(join(path, RECOVERY_MARKER), 'utf8'));
  if (!marker || typeof marker !== 'object') return {};
  return {
    pausedDigest:
      'pausedDigest' in marker && typeof marker.pausedDigest === 'string'
        ? marker.pausedDigest
        : undefined,
    rawIndex: 'rawIndex' in marker && marker.rawIndex === true,
  };
}

async function backupContentsDigest(directory: string, signal: AbortSignal): Promise<string> {
  const digest = createHash('sha256');
  const walk = async (folder: string, parent: string): Promise<void> => {
    const entries = await readdir(folder, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name === b.name ? 0 : 1));
    for (const entry of entries) {
      signal.throwIfAborted();
      const relativePath = parent ? `${parent}/${entry.name}` : entry.name;
      if (!isBackupGitPath(relativePath)) continue;
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        digest.update(JSON.stringify(['dir', relativePath]) + '\n');
        await walk(path, relativePath);
      } else if (entry.isSymbolicLink()) {
        digest.update(JSON.stringify(['link', relativePath, await readlink(path)]) + '\n');
      } else if (entry.isFile()) {
        const contents = createHash('sha256');
        for await (const chunk of createReadStream(path, { signal })) contents.update(chunk);
        digest.update(JSON.stringify(['file', relativePath, contents.digest('hex')]) + '\n');
      }
    }
  };
  await walk(directory, '');
  return digest.digest('hex');
}

async function readableBackupHead(staging: string): Promise<boolean> {
  const head = join(staging, 'HEAD');
  const entry = await lstat(head).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (entry?.isSymbolicLink()) return /^refs\/\S+$/.test(await readlink(head));
  if (!entry?.isFile()) return false;
  return /^(?:ref: refs\/\S+|[a-f0-9]{40}|[a-f0-9]{64})$/.test(
    (await readFile(head, 'utf8')).trim(),
  );
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
