import { Inject, Injectable } from '@nestjs/common';
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { dirname, resolve } from 'node:path';
import { AppError } from '../../../common/errors/error-types';
import { createLogger } from '../../../common/logging/logger';
import { FileSyncService } from '../../file-sync/file-sync.service';
import {
  STORAGE_SERVICE,
  type ProjectStorage,
  type RemoteStorage,
} from '../../storage/interfaces/storage.interface';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import { ProjectGitMutex } from '../../worktrees/project-git-mutex';
import { exportIndexSnapshot, refsDigest } from '../git-coordinator/git-checkpoint';
import {
  HOME_GIT_COMMAND_RUNNING,
  type GitCoordinatorRecord,
} from '../git-coordinator/git-coordinator.dto';
import { GitProcessIdentity } from '../git-coordinator/git-process-identity';
import { RemoteHostClient, RemoteHostRequestError } from '../operations/remote-host.client';
import { hostErrorCode } from '../transport/host-transport';
import { GitOwnerStore, isTransitionVerdict, type GitOwnerVerdict } from '../git-owner.store';
import { RemoteBindingsService } from '../services/remote-bindings.service';
import {
  RemoteRoutineScheduler,
  type OwnershipProbe,
  type OwnershipAttempt,
} from '../sync/remote-routine-scheduler.service';
import { FolderPairs } from '../sync/folder-pair';
import { ChangeBarrierTimeoutError, scanSequences, waitForChangeBarrier } from './change-barrier';
import {
  HomeGitTransitions,
  gitReclaimPending,
  isHomeGitSuperseded,
  type HomeGitTransitionContext,
} from './home-git-transitions';
import { HomeGitWriteStore, type HomeGitWrite } from './home-git-write.store';
import { HomeGitRecoveryService } from './home-git-recovery.service';

const logger = createLogger('HomeGitWrites');
export const HOME_GIT_WRITE_TIMINGS = Symbol('HOME_GIT_WRITE_TIMINGS');
export const DEFAULT_HOME_GIT_WRITE_TIMINGS = {
  /** How often an in-flight write checks whether its git process is gone. */
  pidPollMs: 100,
  /** A batch starts once no git of the project's tracked writes has run for this long. */
  batchQuietMs: 300,
  /** The longest a batch waits for that quiet before it checks which writes can confirm. */
  batchWaitMs: 3_000,
  barrierPollMs: 100,
  /** One barrier attempt; the next attempt scans again and records new sequences. */
  barrierMs: 30_000,
  retryMinMs: 1_000,
  retryMaxMs: 10_000,
  /** How often home checks whether the VM took back Git this PC owns. */
  stepDownPollMs: 5_000,
  homeRenewMs: 30_000,
};
export type HomeGitWriteTimings = typeof DEFAULT_HOME_GIT_WRITE_TIMINGS;

export interface HomeGitProject {
  projectId: string;
  /** Null when the project is not connected, so Git runs without the coordinator. */
  remoteName: string | null;
}

/** The start identity of a write home learned only from the VM: its git is treated as gone. */
const UNKNOWN_START = 'unknown';

class HomeGitCommandRunningError extends Error {}

interface Recovery {
  remoteId: string;
  running: boolean;
  journal?: {
    generation: number;
    startedAt: number;
    requiresLive: boolean;
    failedAt: number;
  };
}

/**
 * The home write path: `acquire` registers a write on the VM before git runs, and write-through
 * confirms it on the VM after the registered git process is gone. Write-through runs in the
 * background and retries without a limit. After a short settle wait, one sync check confirms
 * every finished write of a project. See docs/git-coordinator.md.
 */
@Injectable()
export class HomeGitWriteService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly admission = new ProjectGitMutex();
  private readonly capture = new ProjectGitMutex();
  private readonly jobs = new Map<
    string,
    { projectId: string; remoteId: string; controller: AbortController; done: Promise<void> }
  >();
  private readonly steppingDown = new Map<string, string>();
  private readonly recovering = new Map<string, Recovery>();
  private readonly recoveredThrough = new WeakMap<AbortSignal, number>();
  /** Why write-through last failed, per project; cleared once the writes confirm or are gone. */
  private readonly lastErrors = new Map<string, string>();
  private readonly stop = new AbortController();
  private recoveryTimer?: NodeJS.Timeout;
  private homeRenewTimer?: NodeJS.Timeout;

  constructor(
    @Inject(STORAGE_SERVICE) private readonly storage: ProjectStorage & RemoteStorage,
    private readonly bindings: RemoteBindingsService,
    private readonly host: RemoteHostClient,
    private readonly files: FileSyncService,
    private readonly processes: GitProcessIdentity,
    private readonly executor: ProcessExecutor,
    private readonly store: HomeGitWriteStore,
    private readonly transitions: HomeGitTransitions,
    private readonly owners: GitOwnerStore,
    private readonly backupRecovery: HomeGitRecoveryService,
    @Inject(HOME_GIT_WRITE_TIMINGS) private readonly timings: HomeGitWriteTimings,
    @Inject(FolderPairs) private readonly folderPairs: Pick<FolderPairs, 'for'>,
    private readonly scheduler: RemoteRoutineScheduler,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const connected = new Map(
      (await this.bindings.list())
        .filter((binding) => binding.state === 'remote')
        .map((binding) => [binding.projectId, binding.remoteId]),
    );
    for (const write of this.store.list()) if (!connected.has(write.projectId)) this.track(write);
    // A handover the last run left past its flip, or a write only the VM knows, settles first.
    for (const [projectId, remoteId] of connected) this.recoverLater(projectId, remoteId);
    this.scheduler.registerOwnership(this.timings.stepDownPollMs, (probe) =>
      this.probeOwnership(probe),
    );
    this.recoveryTimer = setInterval(() => this.retryRecoveries(), this.timings.stepDownPollMs);
    this.recoveryTimer.unref();
    this.homeRenewTimer = setInterval(() => {
      void this.renewHomeLeases().catch((error: unknown) =>
        logger.warn({ error }, 'Home Git lease renewal poll failed'),
      );
    }, this.timings.homeRenewMs);
    this.homeRenewTimer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.recoveryTimer);
    clearInterval(this.homeRenewTimer);
    this.stop.abort();
    this.scheduler.stopOwnership();
    await Promise.allSettled([...this.jobs.values()].map(({ done }) => done));
  }

  /** One line on why the project's home writes are still unconfirmed, if write-through failed. */
  lastError(projectId: string): string | null {
    return this.lastErrors.get(projectId) ?? null;
  }

  recoveryWarning(
    projectId: string,
    remoteId: string,
    vm: { name: string; forcedReclaim?: GitCoordinatorRecord['forcedReclaim'] },
  ): Promise<string | undefined> {
    return this.backupRecovery.warning(projectId, remoteId, vm);
  }

  /** The registered project containing `path`, with its VM when Git writes need the VM. */
  async project(path: string): Promise<HomeGitProject | null> {
    for (let candidate = resolve(path); ; candidate = dirname(candidate)) {
      const project = await this.storage.findProjectByPath(candidate);
      if (project) {
        const binding = await this.bindings.get(project.id);
        if (!binding || binding.state === 'failed')
          return { projectId: project.id, remoteName: null };
        return { projectId: project.id, remoteName: await this.remoteName(binding.remoteId) };
      }
      if (dirname(candidate) === candidate) return null;
    }
  }

  /**
   * Registers the gated git child `pid` as a home write, after moving Git to this PC if needed.
   * The write id follows from the pid and its start identity, so a retry reuses it.
   */
  async acquire(
    projectId: string,
    pid: number,
    signal: AbortSignal,
    expectedRemoteId?: string,
  ): Promise<{ writeId: string }> {
    const remoteId = expectedRemoteId ?? (await this.connectedRemote(projectId));
    const identity = await this.processes.read(pid);
    if (typeof identity !== 'string')
      throw new AppError(
        'The git process is gone or cannot be identified',
        'GIT_PROCESS_IDENTITY',
        409,
      );
    const writeId = `hw-${pid}-${createHash('sha256').update(identity).digest('hex').slice(0, 16)}`;
    return this.admission.runExclusive(projectId, async () => {
      if (expectedRemoteId && (await this.connectedRemote(projectId)) !== expectedRemoteId)
        throw new AppError('The recovery project changed VMs', 'GIT_RECOVERY_REMOTE_CHANGED', 409);
      const saved = this.store.get(writeId);
      const createdAt = saved?.createdAt ?? Date.now();
      const writeAt = (generation: number): HomeGitWrite => ({
        writeId,
        projectId,
        remoteId,
        pid,
        processStartTime: identity,
        generation,
        createdAt,
      });
      let generation = saved?.generation ?? this.ownedGeneration(projectId);
      for (let attempt = 0; ; attempt += 1) {
        if (generation !== null) {
          const write = writeAt(generation);
          // Saved before the VM hears of it, so a write the VM may know is always ended later.
          this.store.put(write);
          this.track(write);
          try {
            await this.reachVm(remoteId, () =>
              this.host.homeWriteBegin(remoteId, projectId, {
                expectedGeneration: write.generation,
                transitionId: null,
                writeId,
                homeName: hostname(),
              }),
            );
            return { writeId };
          } catch (error) {
            if (isHomeGitSuperseded(error)) this.handleSuperseded(projectId, remoteId);
            if (attempt >= 2 || !GIT_MOVED.includes(hostErrorCode(error) ?? '')) throw error;
            // This child is still gated. Only keep writes the VM could already have admitted.
            if (attempt === 0 && !saved) this.store.delete(writeId);
          }
        }
        try {
          generation = await this.moveGitHere(projectId, remoteId, writeId, signal, (record) =>
            this.store.put(writeAt(record.generation)),
          );
          signal.throwIfAborted();
        } catch (error) {
          // The VM may know the write already; it is tracked once its handover has finished.
          if (this.store.get(writeId)) this.recoverLater(projectId, remoteId);
          throw error;
        }
      }
    });
  }

  private track(write: HomeGitWrite): void {
    if (
      this.stop.signal.aborted ||
      this.jobs.has(write.writeId) ||
      this.steppingDown.get(write.projectId) === write.remoteId
    )
      return;
    const controller = new AbortController();
    const signal = AbortSignal.any([this.stop.signal, controller.signal]);
    const done = this.writeThrough(write, signal).finally(() => this.jobs.delete(write.writeId));
    this.jobs.set(write.writeId, {
      projectId: write.projectId,
      remoteId: write.remoteId,
      controller,
      done,
    });
  }

  /** Ends once a batch confirmed the write or the VM no longer knows it. */
  private async writeThrough(
    { writeId, projectId, remoteId }: HomeGitWrite,
    signal: AbortSignal,
  ): Promise<void> {
    let delay = this.timings.retryMinMs;
    try {
      for (;;) {
        signal.throwIfAborted();
        // Acquire may re-register the write under a newer generation after a move.
        const write = this.store.get(writeId);
        if (!write) {
          this.forgetErrorWithoutWrites(projectId);
          return;
        }
        if (!(await this.gitGone(write))) {
          await this.sleep(this.timings.pidPollMs, signal);
          continue;
        }
        try {
          await this.capture.runExclusive(write.projectId, () =>
            this.confirmBatch(writeId, signal),
          );
          this.lastErrors.delete(write.projectId);
          delay = this.timings.retryMinMs;
        } catch (error) {
          if (isHomeGitSuperseded(error)) {
            this.handleSuperseded(projectId, remoteId);
            return;
          }
          if (signal.aborted) return;
          this.lastErrors.set(write.projectId, failureReason(error));
          logger.warn(
            { error, projectId: write.projectId, writeId: write.writeId },
            'Home Git write is not confirmed on the VM yet; retrying',
          );
          await this.sleep(delay, signal);
          delay = Math.min(delay * 2, this.timings.retryMaxMs);
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      throw error;
    }
  }

  /**
   * Unknown liveness keeps the write in flight: git or a hook may still be writing. Git never
   * starts before `acquire` answers, so a write home did not save there has no git to wait for.
   */
  private async gitGone(write: HomeGitWrite): Promise<boolean> {
    if (write.processStartTime === UNKNOWN_START) return true;
    const identity = await this.processes.read(write.pid);
    return identity !== null && identity !== write.processStartTime;
  }

  /**
   * Confirms every finished write of the project with one sync check. Members are fixed before
   * the rescan, so each member's git exited before the snapshot; the VM still checks the refs and
   * objects for each write. Every member carries the full index: the VM installs what it gets.
   */
  private async confirmBatch(writeId: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    // A batch run while this job waited for the capture queue may have confirmed it.
    const write = this.store.get(writeId);
    if (!write) return;
    await this.settle(write.projectId, signal);
    const tracked = this.tracked(write.projectId).filter(
      (candidate) => candidate.remoteId === write.remoteId,
    );
    const members: HomeGitWrite[] = [];
    for (const candidate of tracked) if (await this.gitGone(candidate)) members.push(candidate);
    if (members.length === 0) return;
    members.sort((a, b) => a.createdAt - b.createdAt);
    const batch = members.map((member) => member.writeId);
    const binding = await this.bindings.get(write.projectId);
    signal.throwIfAborted();
    if (!binding || binding.remoteId !== write.remoteId) {
      logger.warn(
        { projectId: write.projectId, writeIds: batch },
        'Dropping home Git writes for a project that is no longer connected to its VM',
      );
      for (const member of members) this.store.delete(member.writeId);
      this.forgetErrorWithoutWrites(write.projectId);
      return;
    }
    if (members.length !== tracked.length)
      throw new HomeGitCommandRunningError(HOME_GIT_COMMAND_RUNNING);
    await this.changeBarrier(write.projectId, write.remoteId, signal);
    signal.throwIfAborted();
    const root = await this.files.folderPath(write.projectId);
    const [digest, index] = await Promise.all([
      refsDigest(this.executor, root),
      exportIndexSnapshot(this.executor, root),
    ]);
    const indexBase64 = index.toString('base64');
    for (const member of members) {
      signal.throwIfAborted();
      try {
        await this.host.homeWriteEnd(member.remoteId, member.projectId, {
          expectedGeneration: member.generation,
          transitionId: null,
          writeId: member.writeId,
          batch,
          refsDigest: digest,
          indexBase64,
        });
        this.store.delete(member.writeId);
      } catch (error) {
        if (!WRITE_NOT_REGISTERED.includes(hostErrorCode(error) ?? '')) throw error;
        logger.warn(
          { projectId: member.projectId, writeId: member.writeId },
          'The VM does not know this home Git write; dropping it',
        );
        // A write registered again under a newer generation stays for the next batch.
        if (this.store.get(member.writeId)?.generation === member.generation)
          this.store.delete(member.writeId);
        this.forgetErrorWithoutWrites(member.projectId);
      }
    }
  }

  private forgetErrorWithoutWrites(projectId: string): void {
    if (!this.store.list().some((write) => write.projectId === projectId))
      this.lastErrors.delete(projectId);
  }

  /**
   * Waits until no git of the project's tracked writes has run for `batchQuietMs`, at most
   * `batchWaitMs`: in `git commit && git push`, the push registers shortly after the commit's
   * git exits, and its write then joins the batch.
   */
  private async settle(projectId: string, signal: AbortSignal): Promise<void> {
    const started = Date.now();
    let quietSince = started;
    for (;;) {
      if (await this.anyGitRunning(projectId)) quietSince = Date.now();
      const now = Date.now();
      if (
        now - quietSince >= this.timings.batchQuietMs ||
        now - started >= this.timings.batchWaitMs
      )
        return;
      await this.sleep(this.timings.pidPollMs, signal);
    }
  }

  /** True while the git of any tracked write of the project may still run. */
  private async anyGitRunning(projectId: string): Promise<boolean> {
    for (const write of this.tracked(projectId)) if (!(await this.gitGone(write))) return true;
    return false;
  }

  /** Saved writes with a write-through job; recovery tracks a write only once its project settled. */
  private tracked(projectId: string): HomeGitWrite[] {
    return this.store
      .list()
      .filter((write) => write.projectId === projectId && this.jobs.has(write.writeId));
  }

  /**
   * Scans both folders, records each one's local sequence, then waits until every item changed
   * up to that sequence is at the VM or in the VM's failed items. Failed items already show in
   * the file sync warning; for `.git`, the VM's refs and object checks still decide. While the
   * PC owns Git, receive-only changes in the VM's `.git` are stray writes, so the barrier reverts
   * them.
   */
  private async changeBarrier(
    projectId: string,
    remoteId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const folders = await this.files.projectFolders(projectId);
    const self = this.files.device().deviceId;
    const code = folders.find((folder) => folder.kind === 'code');
    const git = folders.find((folder) => folder.kind === 'git');
    const vmDevice = code
      ? (await this.files.folderConfiguration(code.id)).devices.find(
          (device) => device.deviceID !== self,
        )?.deviceID
      : undefined;
    if (!vmDevice) throw new Error('The project has no VM device in its code folder');
    const sequences: Record<string, number> = {};
    signal.throwIfAborted();
    const scanned = await scanSequences(
      this.files,
      folders.map((folder) => folder.id),
    );
    for (const [folderId, sequence] of Object.entries(scanned))
      sequences[folderId] = sequence ?? Number.MAX_SAFE_INTEGER;
    await waitForChangeBarrier({
      sequences,
      pair: this.folderPairs.for(remoteId),
      receiver: 'vm',
      revertFolderId: git?.id,
      signal,
      needed: (folderId, sequence) => this.files.remoteNeedThrough(folderId, vmDevice, sequence),
      timeoutMs: this.timings.barrierMs,
      pollMs: this.timings.barrierPollMs,
      sleep: (ms) => this.sleep(ms, signal),
    });
  }

  /**
   * Brings Git to this PC after the VM refused a write: resumes a handover, steps down first
   * when the VM took back Git this PC owned, then hands over. Returns the generation now owned.
   */
  private async moveGitHere(
    projectId: string,
    remoteId: string,
    writeId: string,
    signal: AbortSignal,
    published: (record: GitCoordinatorRecord) => void,
  ): Promise<number> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const record = await this.reachVm(remoteId, () =>
        this.host.gitCoordinatorStatus(remoteId, projectId),
      );
      const context = {
        projectId,
        remoteId,
        remoteName: await this.remoteName(remoteId),
        record,
        writeId,
        signal,
        published,
      };
      const verdict = this.owners.verdict(projectId, record);
      if (isTransitionVerdict(verdict)) {
        if (verdict.kind === 'reclaim') {
          this.handleSuperseded(projectId, remoteId);
          throw gitReclaimPending();
        }
        await this.handover(context);
      } else if (record.owner === 'home') {
        // Only this PC hands Git over, so a home-owned record is ours, even if the cache lags.
        this.owners.commitSettled(projectId, record);
        return record.generation;
      } else if (await this.stepDown(context, verdict)) {
        await this.resumeConfirmations(projectId, remoteId);
      } else {
        await this.handover(context);
      }
      signal.throwIfAborted();
    }
    throw new AppError('Git did not move to this PC', 'GIT_HANDOVER_REQUIRED', 409);
  }

  /** The generation this PC owns Git under, or null while the VM owns it. */
  private ownedGeneration(projectId: string): number | null {
    return this.owners.get(projectId) === 'home' ? this.owners.generation(projectId) : null;
  }

  private async renewHomeLeases(): Promise<void> {
    const projects = new Map(
      this.store.list().map(({ projectId, remoteId }) => [projectId, remoteId]),
    );
    await Promise.all(
      [...projects].map(async ([projectId, remoteId]) => {
        if (this.steppingDown.get(projectId) === remoteId) return;
        try {
          await this.host.homeRenew(remoteId, projectId, this.owners.fence(projectId));
        } catch (error) {
          if (isHomeGitSuperseded(error)) {
            this.handleSuperseded(projectId, remoteId);
            return;
          }
          logger.warn({ error, projectId }, 'Home Git lease renewal failed');
        }
      }),
    );
  }

  private retryRecoveries(): void {
    for (const [projectId, recovery] of this.recovering) {
      if (this.stop.signal.aborted) return;
      if (recovery.running) continue;
      const { journal } = recovery;
      if (journal && journal.failedAt >= Math.floor(performance.now())) continue;
      this.startRecovery(projectId, recovery);
    }
  }

  private startRecovery(projectId: string, recovery: Recovery): void {
    const target = this.scheduler.ownershipTarget(projectId, recovery.remoteId);
    if (target) {
      void this.scheduler.withOwnership(target, (attempt) =>
        this.recover(projectId, recovery, attempt),
      );
    } else if (!recovery.journal?.requiresLive) {
      void this.recover(projectId, recovery);
    }
  }

  private async probeOwnership(probe: OwnershipProbe): Promise<void> {
    const { projectId, remoteId } = probe;
    // The timer and an already-due probe may run in either order on the same turn.
    if ((this.recoveredThrough.get(probe.signal) ?? -1) >= probe.scheduledAt) return;
    if (this.recovering.get(projectId)?.remoteId === remoteId) return;
    if (!(await this.hasCurrentBinding(projectId, remoteId))) return;
    probe.check();
    try {
      const settled = await this.admission.tryRunExclusive(projectId, () =>
        this.checkOwnership(projectId, remoteId, {
          ...probe,
          signal: AbortSignal.any([probe.signal, this.stop.signal]),
        }),
      );
      if (settled) this.backupRecovery.schedule(projectId, remoteId);
    } catch (error) {
      const pending = this.recovering.get(projectId);
      if (pending?.remoteId !== remoteId || !pending.journal) throw error;
    }
  }

  private async hasCurrentBinding(projectId: string, remoteId: string): Promise<boolean> {
    const binding = await this.bindings.get(projectId);
    return binding?.state === 'remote' && binding.remoteId === remoteId;
  }

  async stepDownIfReclaimed(projectId: string, remoteId: string): Promise<void> {
    const settled = await this.admission.runExclusive(projectId, () =>
      this.checkOwnership(projectId, remoteId),
    );
    if (settled) this.backupRecovery.schedule(projectId, remoteId);
  }

  private async checkOwnership(
    projectId: string,
    remoteId: string,
    probe?: OwnershipProbe,
  ): Promise<boolean> {
    if (probe && (probe.signal.aborted || this.recovering.get(projectId)?.remoteId === remoteId))
      return false;
    const decide = async () => {
      const record = await this.host.gitCoordinatorStatus(remoteId, projectId);
      probe?.signal.throwIfAborted();
      return { record, verdict: this.owners.verdict(projectId, record) };
    };
    const { record, verdict } = probe ? await probe.read(decide) : await decide();
    if (probe && (!(await this.hasCurrentBinding(projectId, remoteId)) || probe.signal.aborted))
      return false;
    const pending = this.recovering.get(projectId);
    if (pending?.remoteId === remoteId && (probe || !pending.journal)) return false;
    if (isTransitionVerdict(verdict)) {
      if (verdict.kind === 'reclaim') await this.stopConfirmations(projectId, remoteId);
      return false;
    }
    if (record.owner === 'home') {
      if (verdict === 'home_ahead') this.owners.commitSettled(projectId, record);
      this.adopt(projectId, remoteId, record);
    } else {
      const remoteName = await this.remoteName(remoteId);
      if (probe?.signal.aborted) return false;
      await this.stepDown(
        { projectId, remoteId, remoteName, record, signal: this.stop.signal },
        verdict,
        probe,
      );
    }
    await this.resumeConfirmations(projectId, remoteId);
    return true;
  }

  async hasPendingRecovery(
    projectId: string,
    remoteId: string,
    record: GitCoordinatorRecord,
  ): Promise<boolean> {
    const verdict = this.owners.verdict(projectId, record);
    const { superseded, handover } = this.supersededWork(projectId, remoteId, record);
    return (
      superseded.length > 0 ||
      handover ||
      this.steppingDown.get(projectId) === remoteId ||
      this.store.stepDownStartedAt(projectId, remoteId, record.generation) !== null ||
      verdict === 'vm_reclaimed' ||
      (isTransitionVerdict(verdict) && verdict.kind === 'reclaim') ||
      (await this.backupRecovery.list(projectId)).some(
        (backup) =>
          backup.remoteId === remoteId &&
          (backup.state === 'pending' || backup.state === 'fetched'),
      )
    );
  }

  private projectWrites(projectId: string, remoteId: string): HomeGitWrite[] {
    return this.store
      .list()
      .filter((write) => write.projectId === projectId && write.remoteId === remoteId);
  }

  private supersededWork(projectId: string, remoteId: string, record: GitCoordinatorRecord) {
    const writes = this.projectWrites(projectId, remoteId);
    const handover = this.store.handover(projectId);
    return {
      writes,
      superseded: writes.filter(
        (write) => record.supersededWrites?.[write.writeId]?.generation === write.generation,
      ),
      handover:
        handover?.remoteId === remoteId &&
        record.supersededHandovers?.includes(handover.id) === true,
    };
  }

  private async stepDown(
    context: HomeGitTransitionContext,
    verdict: Extract<GitOwnerVerdict, string>,
    attempt?: OwnershipAttempt,
  ): Promise<boolean> {
    const { projectId, remoteId, record } = context;
    if (record.owner !== 'vm') return false;

    const startedAt = this.store.stepDownStartedAt(projectId, remoteId, record.generation);
    const { writes, superseded, handover } = this.supersededWork(projectId, remoteId, record);
    const preserveSuperseded = superseded.length > 0 || handover;
    if (startedAt === null && !preserveSuperseded) {
      if (verdict !== 'vm_reclaimed' && verdict !== 'vm_moved') return false;
      if (this.owners.get(projectId) !== 'home') {
        const git = (await this.files.projectFolders(projectId)).find(({ kind }) => kind === 'git');
        if (!git || (await this.files.folderConfiguration(git.id)).type === 'receiveonly') {
          attempt?.signal.throwIfAborted();
          this.owners.commitSettled(projectId, record);
          return false;
        }
      }
    }

    attempt?.signal.throwIfAborted();
    await this.stopConfirmations(projectId, remoteId);
    for (const write of writes) if (!(await this.gitGone(write))) throw gitReclaimPending();
    this.stop.signal.throwIfAborted();
    if (
      startedAt !== null &&
      this.store.stepDownStartedAt(projectId, remoteId, record.generation) !== startedAt
    )
      throw gitReclaimPending();
    const signal = attempt
      ? AbortSignal.any([this.stop.signal, attempt.commit()])
      : this.stop.signal;
    const stepDownAt = startedAt ?? Date.now();
    if (startedAt === null)
      this.store.rememberStepDown(projectId, remoteId, record.generation, stepDownAt);
    try {
      await this.transitions.stepDown({
        ...context,
        preserveSuperseded,
        startedAt: stepDownAt,
        signal,
        runInTarget: attempt?.runInTarget,
        settled: () => {
          signal.throwIfAborted();
          for (const write of superseded) this.store.delete(write.writeId);
          this.store.clearHandover(projectId, remoteId);
        },
      });
      this.store.clearStepDown(projectId, remoteId);
      const pending = this.recovering.get(projectId);
      if (pending?.remoteId === remoteId && pending.journal) this.recovering.delete(projectId);
      return true;
    } catch (error) {
      // Publish the obligation under Git admission. Only the next poll may start it.
      if (this.store.stepDownStartedAt(projectId, remoteId, record.generation) === stepDownAt) {
        const previous = this.recovering.get(projectId);
        const requiresLive =
          previous?.remoteId === remoteId ? (previous.journal?.requiresLive ?? false) : !!attempt;
        this.recovering.set(projectId, {
          remoteId,
          running: false,
          journal: {
            generation: record.generation,
            startedAt: stepDownAt,
            requiresLive,
            failedAt: performance.now(),
          },
        });
        logger.warn(
          { projectId, operation: 'step-down', generation: record.generation },
          'Home Git step-down settlement failed',
        );
      }
      throw error;
    }
  }

  private async handover(context: HomeGitTransitionContext): Promise<void> {
    const { projectId, remoteId } = context;
    await this.transitions.handover({
      ...context,
      started: (id) => this.store.rememberHandover(projectId, remoteId, id),
      superseded: () => this.handleSuperseded(projectId, remoteId),
    });
    this.store.clearHandover(projectId, remoteId);
  }

  private handleSuperseded(projectId: string, remoteId: string): void {
    void this.stopConfirmations(projectId, remoteId);
    this.recoverLater(projectId, remoteId);
  }

  private async stopConfirmations(projectId: string, remoteId: string): Promise<void> {
    this.steppingDown.set(projectId, remoteId);
    const jobs = [...this.jobs.values()].filter(
      (job) => job.projectId === projectId && job.remoteId === remoteId,
    );
    for (const job of jobs) job.controller.abort();
    await Promise.allSettled(jobs.map(({ done }) => done));
  }

  private async resumeConfirmations(projectId: string, remoteId: string): Promise<void> {
    if (this.steppingDown.get(projectId) === remoteId) {
      await this.stopConfirmations(projectId, remoteId);
      this.steppingDown.delete(projectId);
    }
    for (const write of this.projectWrites(projectId, remoteId)) this.track(write);
  }

  private recoverLater(projectId: string, remoteId: string): void {
    if (this.recovering.get(projectId)?.remoteId === remoteId || this.stop.signal.aborted) return;
    const recovery = { remoteId, running: false };
    this.recovering.set(projectId, recovery);
    this.startRecovery(projectId, recovery);
  }

  /**
   * Settles the VM record, then tracks the project's writes: write-through can only confirm
   * once no handover is pending. Past its flip, only this PC can finish a handover; it then
   * publishes a write without a git process. Retried independently of routine probes until it succeeds.
   */
  private async recover(
    projectId: string,
    recovery: Recovery,
    attempt?: OwnershipAttempt,
  ): Promise<void> {
    recovery.running = true;
    const { remoteId, journal } = recovery;
    const current = async () => {
      if (!(await this.hasCurrentBinding(projectId, remoteId))) return false;
      if (
        this.stop.signal.aborted ||
        attempt?.signal.aborted ||
        this.recovering.get(projectId) !== recovery
      )
        return false;
      if (
        journal &&
        this.store.stepDownStartedAt(projectId, remoteId, journal.generation) !== journal.startedAt
      ) {
        this.recovering.delete(projectId);
        return false;
      }
      return true;
    };
    try {
      const settled = await this.admission.runExclusive(projectId, async () => {
        if (!(await current())) return;
        let record = await this.host.gitCoordinatorStatus(remoteId, projectId);
        if (!(await current())) return;
        if (journal && record.transition) return;
        if (journal && (record.generation !== journal.generation || record.owner !== 'vm')) {
          this.recovering.delete(projectId);
          return;
        }
        const transition = record.transition;
        if (transition?.kind === 'reclaim') {
          await this.stopConfirmations(projectId, remoteId);
          return;
        }
        const context = {
          projectId,
          remoteId,
          remoteName: await this.remoteName(remoteId),
          record,
          signal: this.stop.signal,
        };
        if (attempt?.signal.aborted || this.stop.signal.aborted) return;
        if (transition?.kind === 'handover') {
          // Before the flip the VM lease ends it; the next poll looks again.
          if (transition.phase === 'draining')
            throw new Error('A Git handover is still draining on the VM');
          await this.handover({
            ...context,
            writeId: `hw-${process.pid}-recovered-${transition.id}`,
            published: (published) => this.adopt(projectId, remoteId, published),
          });
          record = await this.host.gitCoordinatorStatus(remoteId, projectId);
        }
        const verdict = this.owners.verdict(projectId, record);
        if (isTransitionVerdict(verdict)) return;
        if (record.owner === 'home') {
          this.owners.commitSettled(projectId, record);
          this.adopt(projectId, remoteId, record);
        } else {
          await this.stepDown({ ...context, record }, verdict, attempt);
        }
        await this.resumeConfirmations(projectId, remoteId);
        if (this.recovering.get(projectId) === recovery) this.recovering.delete(projectId);
        return true;
      });
      if (settled) this.backupRecovery.schedule(projectId, remoteId);
    } catch {
      if (this.recovering.get(projectId) === recovery)
        logger.warn({ projectId }, 'Home Git write recovery will retry');
    } finally {
      if (attempt) this.recoveredThrough.set(attempt.signal, performance.now());
      recovery.running = false;
    }
  }

  /**
   * Saves each write the VM lists that home does not have, under the record's generation; a
   * write `acquire` saved keeps its real process identity. Callers hold the admission queue.
   */
  private adopt(projectId: string, remoteId: string, record: GitCoordinatorRecord): void {
    for (const [writeId, createdAt] of Object.entries(record.homeWrites)) {
      const pid = Number(/^hw-(\d+)-/.exec(writeId)?.[1]);
      if (this.store.get(writeId) || !Number.isSafeInteger(pid) || pid <= 0) continue;
      logger.warn({ projectId, writeId }, 'Adopting a home Git write that only the VM knows');
      this.store.put({
        writeId,
        projectId,
        remoteId,
        pid,
        processStartTime: UNKNOWN_START,
        generation: record.generation,
        createdAt,
      });
    }
  }

  private async connectedRemote(projectId: string): Promise<string> {
    const binding = await this.bindings.get(projectId);
    if (!binding || binding.state === 'failed')
      throw new AppError('This project is not connected to a VM', 'GIT_PROJECT_NOT_CONNECTED', 409);
    if (binding.state !== 'remote')
      throw new AppError(
        `This project is ${binding.state === 'attaching' ? 'connecting to' : 'disconnecting from'} its VM; run Git again when that finishes.`,
        'GIT_PROJECT_MOVING',
        409,
      );
    return binding.remoteId;
  }

  /** A VM that does not answer is one 503, so the supervisor can wait and ask again. */
  private async reachVm<T>(remoteId: string, request: () => Promise<T>): Promise<T> {
    try {
      return await request();
    } catch (error) {
      if (error instanceof RemoteHostRequestError && error.status === null)
        throw new AppError(
          `The VM '${await this.remoteName(remoteId)}' does not respond`,
          'GIT_VM_UNREACHABLE',
          503,
        );
      throw error;
    }
  }

  private async remoteName(remoteId: string): Promise<string> {
    return (await this.storage.getRemote(remoteId)).name;
  }

  private async sleep(ms: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    await new Promise<void>((done, fail) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        done();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        fail(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}

/** VM refusals of `homeWriteBegin` that a move of Git to this PC resolves. */
const GIT_MOVED = ['GIT_GENERATION_MISMATCH', 'GIT_HANDOVER_REQUIRED'];
/**
 * VM refusals of `homeWriteEnd` for a write the VM never registered: it keeps the generation
 * while a home write is pending, so a changed generation means the same.
 */
const WRITE_NOT_REGISTERED = ['GIT_HOME_WRITE_UNKNOWN', 'GIT_GENERATION_MISMATCH'];

/** A single line without request bodies or URLs. */
function failureReason(error: unknown): string {
  if (error instanceof RemoteHostRequestError) {
    const code = error.hostCode;
    const status = error.status === null ? null : `HTTP ${error.status}`;
    return code && status
      ? `${code} (${status})`
      : (code ?? status ?? 'the VM could not be reached');
  }
  if (error instanceof ChangeBarrierTimeoutError || error instanceof HomeGitCommandRunningError)
    return error.message;
  return error instanceof AppError ? error.code : 'unexpected error';
}
