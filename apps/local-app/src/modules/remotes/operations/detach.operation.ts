import {
  releaseTracks,
  TrackHandoff,
  type TrackHandoffDetails,
  type TrackLoss,
} from './track-handoff';
import { RemoteWorktreeGuard } from './remote-worktree-guard';
import { TranscriptHandoff } from './transcript-handoff';
import { GitOwnerStore } from '../git-owner.store';
import { DockerHandoff } from '../docker/docker-handoff';
import { DockerCopyBack } from '../docker/docker-copy-back';
import type { DockerCopyBackRequest, FILE_SYNC_SKIP_REASON } from '../docker/docker-copy-back.dto';
import { Inject, Injectable } from '@nestjs/common';
import { ConflictError } from '../../../common/errors/error-types';
import type { RemoteOperation } from '../../storage/models/domain.models';
import { ProjectFreezeService } from '../host/project-freeze.service';
import { REMOTE_HEALTH_PORT, type RemoteHealthPort } from '../ports/remote-health.port';
import { ProjectReplicaApplier } from '../replica/project-replica.applier';
import { RemoteBindingsService } from '../services/remote-bindings.service';
import { RemoteLiveSyncService } from '../sync/remote-live-sync.service';
import type { ProjectTimeSettlement } from '../time/project-time-settler.service';
import { FileSyncHandoff, reopenVmGitAdmission, type FileSyncLoss } from './file-sync-handoff';
import { RemoteHostClient } from './remote-host.client';
import { createLogger } from '../../../common/logging/logger';
import { HOST_API_KEY_REJECTED, HOST_API_KEY_REJECTED_MESSAGE } from '../host-api-key';
import { RemoteOperationStepRefusedError } from './remote-operation.errors';
import { RemoteForcedDetachService } from '../services/remote-forced-detach.service';
import {
  requireProjectId,
  stepStarted,
  type RemoteOperationDefinition,
  type RemoteOperationStepDefinition,
  type RemoteOperationStepRun,
} from './remote-operation.types';

/** Values the detach steps keep in `operation.details`. */
export interface DetachDetails extends TrackHandoffDetails {
  /** Keep home's mirror as is; an online host must still close lane admission. */
  force?: boolean;
  lanesFrozen?: boolean;
  laneThawWarning?: string | null;
  /** "Copy Docker data back to this PC" with the user's choices; absent when off. */
  dockerCopyBack?: DockerCopyBackRequest;
  dockerCopyBackSkipped?: Array<{ path: string; reason: typeof FILE_SYNC_SKIP_REASON }>;
  /** Binding cursor when the detach began; restored by a cancel. */
  hostCursor?: string | null;
  /** This operation moved the binding to `detaching`; a cancel moves it back. */
  markedDetaching?: boolean;
  /** `file_sync_final` paused both sides' folders; a cancel unpauses them. */
  fileSyncPaused?: boolean;
  /** This operation is responsible for a closed VM Git admission gate. */
  gitAdmissionClosed?: boolean;
  vmGuardInstalled?: boolean;
  /** How the host settled the project's agent time before the final pull. */
  timeSettlement?: ProjectTimeSettlement;
  /** Host-side time of the final pull. */
  finalCursor?: string;
  laneWarning?: string | null;
  /** What a forced detach may have lost, measured when it began. */
  forcedLoss?: TrackLoss & {
    hostCursor: string | null;
    /** `now - hostCursor` in ms; null when home never pulled. */
    mirrorAgeMs: number | null;
    /** Per shared folder, what home had not yet received when the detach began. */
    fileSync: FileSyncLoss;
    /**
     * The host's open segments and team batch lanes were never settled, and the
     * mirror carries settled segments only: that agent time is not brought back.
     */
    teamLanes: 'unfinalized';
    transcripts?: 'remote-changes';
  };
}

const logger = createLogger('DetachOperation');

/** The Disconnect asked for "Copy Docker data back to this PC". */
const asked = (details: Record<string, unknown>) =>
  (details as DetachDetails).dockerCopyBack !== undefined;

/** The Docker copy steps; they exist only when the Disconnect asked for the copy. */
const DOCKER_COPY_STEPS: readonly string[] = ['docker_exclude_copy_home', 'docker_copy_home'];

const HOST_STEPS = new Set([
  'freeze_host',
  'stop_host_sessions',
  'release_tracks',
  'docker_stop_host',
  ...DOCKER_COPY_STEPS,
  'wait_time_batches',
  'final_pull',
  'transcripts_pull',
  'file_sync_final',
  'host_release',
]);

/**
 * Disconnect: pulls the project back from the remote and makes home its writer
 * again. `force` skips the host and keeps home's mirror as it is.
 */
@Injectable()
export class DetachOperation implements RemoteOperationDefinition {
  readonly kind = 'detach' as const;
  readonly steps: readonly RemoteOperationStepDefinition[];

  constructor(
    @Inject(REMOTE_HEALTH_PORT) private readonly health: RemoteHealthPort,
    private readonly bindings: RemoteBindingsService,
    private readonly applier: ProjectReplicaApplier,
    private readonly host: RemoteHostClient,
    private readonly freeze: ProjectFreezeService,
    private readonly liveSync: RemoteLiveSyncService,
    private readonly fileSync: FileSyncHandoff,
    private readonly transcripts: TranscriptHandoff,
    private readonly docker: DockerHandoff,
    private readonly dockerCopyBack: DockerCopyBack,
    private readonly gitOwner: GitOwnerStore,
    private readonly worktrees: RemoteWorktreeGuard,
    private readonly forcedDetach: RemoteForcedDetachService,
    private readonly tracks: TrackHandoff,
  ) {
    const skipOnForce = (details: Record<string, unknown>) =>
      (details as DetachDetails).force === true;
    const steps: RemoteOperationStepDefinition[] = [
      { id: 'preflight', label: 'Check the VM and the project', run: (c) => this.preflight(c) },
      { id: 'freeze_host', label: 'Lock the project on the VM', run: (c) => this.freezeHost(c) },
      {
        id: 'stop_host_sessions',
        label: 'Stop agent sessions on the VM',
        run: (c) => this.stopHostSessions(c),
      },
      {
        id: 'release_tracks',
        backfillAfter: 'stop_host_sessions',
        label: 'Release tracks on the VM',
        run: (c) => this.releaseTracks(c),
      },
      {
        id: 'docker_stop_host',
        label: 'Stop Docker containers on the VM',
        run: (c) => this.docker.stopHost(c),
      },
      {
        id: 'docker_exclude_copy_home',
        label: 'Exclude Docker folders from file sync',
        skip: (details) => !asked(details),
        run: async (c) => {
          if (asked(c.details)) await this.dockerCopyBack.prepareHomeCopy(c);
        },
      },
      {
        // Opt-in whoever composes it: without the request the step skips, and a
        // stored step that still runs without it does nothing.
        id: 'docker_copy_home',
        label: 'Copy Docker data to this PC',
        skip: (details) => !asked(details),
        run: async (c) => {
          if (asked(c.details)) await this.dockerCopyBack.copyHome(c);
        },
      },
      {
        id: 'wait_time_batches',
        label: 'Save agent time',
        run: (c) => this.waitTimeBatches(c),
      },
      {
        id: 'final_pull',
        label: 'Copy the project back to this PC',
        run: (c) => this.finalPull(c),
      },
      {
        id: 'transcripts_pull',
        label: 'Copy session transcripts',
        run: (c) => this.transcripts.copy(c, requireProjectId(c.operation), 'pull'),
      },
      {
        id: 'file_sync_final',
        label: 'Sync files back to this PC',
        run: (c) => this.fileSync.final(c, requireProjectId(c.operation)),
      },
      {
        id: 'file_sync_flip',
        label: 'Switch the file sync direction',
        // Runs on a forced detach too, changing home's folders only.
        run: (c) =>
          this.fileSync.flipToHome(
            c,
            requireProjectId(c.operation),
            (c.details as DetachDetails).force === true,
          ),
      },
      {
        id: 'host_release',
        label: 'Remove the project copy from the VM',
        run: (c) => this.hostRelease(c),
      },
      { id: 'unbind', label: 'Make this PC the project owner', run: (c) => this.unbind(c) },
      { id: 'thaw_home', label: 'Unlock the project on this PC', run: (c) => this.thawHome(c) },
      {
        id: 'materialize_tracks',
        backfillAfter: 'thaw_home',
        label: 'Build tracks on this PC',
        run: (c) => this.tracks.buildHome(requireProjectId(c.operation), c.details),
      },
      { id: 'thaw_lanes', label: 'Allow lane operations on the VM', run: (c) => this.thawLanes(c) },
    ];
    this.steps = steps.map((step) => ({
      ...step,
      ...(HOST_STEPS.has(step.id) && {
        skip: (details: Record<string, unknown>) =>
          skipOnForce(details) || (step.skip?.(details) ?? false),
      }),
      run: async (run) => {
        // A failed final thaw must retain its intent until this step is retried.
        if (step.id === 'thaw_lanes') return step.run(run);
        try {
          // A retry can skip preflight, and a host restart loses its in-memory freeze.
          if (step.id !== 'preflight') {
            await this.protectForcedLanes(run);
            // Forced recovery may retain a completed non-forced preflight.
            await this.recordForcedLoss(run);
          }
          await step.run(run);
        } catch (error) {
          if (step.id === 'preflight' && run.details.force === true) {
            try {
              await reopenVmGitAdmission(this.host, run.operation, run.details);
            } catch (reopenError) {
              logger.warn(
                { reopenError, operationId: run.operation.id },
                'VM Git admission remains pending',
              );
            }
          }
          await this.thawLanes(run);
          throw error;
        }
      },
    }));
  }

  /** The Docker copy steps exist only when the Disconnect asked for them; composers use this list. */
  stepsFor(details: Record<string, unknown>): readonly RemoteOperationStepDefinition[] {
    return this.steps.filter((step) => asked(details) || !DOCKER_COPY_STEPS.includes(step.id));
  }

  async interrupt(operationId: string): Promise<void> {
    this.transcripts.interrupt(operationId);
    this.docker.interrupt(operationId);
    this.dockerCopyBack.interrupt(operationId);
    this.fileSync.interrupt(operationId, 'The Disconnect was cancelled.');
  }

  async completed(operation: RemoteOperation): Promise<void> {
    try {
      await this.dockerCopyBack.finish(operation.id);
    } finally {
      if (operation.details.force === true) {
        const health = this.health.getState(operation.remoteId);
        if (health.online && !health.apiKeyRejected)
          await this.forcedDetach.flush(operation.remoteId);
      }
    }
  }

  assertCancellable(operation: RemoteOperation): void {
    if (stepStarted(operation, 'host_release') || stepStarted(operation, 'unbind')) {
      throw new ConflictError('The remote copy is already being removed; the detach must finish.', {
        code: 'REMOTE_OPERATION_NOT_CANCELLABLE',
        operationId: operation.id,
      });
    }
  }

  /**
   * Gives the project back to the remote: binding `remote`, host thawed, mirror
   * running. Home data groups the Docker copy emptied but never verified are
   * named, from its durable record.
   */
  async rollback(operation: RemoteOperation): Promise<Record<string, unknown>> {
    try {
      const projectId = requireProjectId(operation);
      const details: DetachDetails & Record<string, unknown> = { ...operation.details };
      const partial = await this.dockerCopyBack.partialGroups(operation.id);
      // DevChain 0.28 wrote the binding before the flag, so a Disconnect that stopped between
      // the two has no flag. The binding of this remote shows the same thing.
      const binding = await this.bindings.get(projectId);
      const state = binding?.remoteId === operation.remoteId ? binding.state : null;
      const detaching = details.markedDetaching === true || state === 'detaching';
      if (detaching) await this.restoreShares(operation, projectId, details);
      await reopenVmGitAdmission(this.host, operation, details);
      if (detaching || state === 'remote')
        await this.giveBack(operation, projectId, details, detaching);
      // Kept until here, so a rollback that failed can name the groups when it runs again.
      await this.dockerCopyBack.finish(operation.id);
      return {
        ...(operation.details.gitAdmissionClosed === true && { gitAdmissionClosed: false }),
        ...(details.trackWarnings && { trackWarnings: details.trackWarnings }),
        ...(partial.length ? { dockerCopyBackPartial: partial } : {}),
      };
    } finally {
      await this.thawLanes({ operation, details: operation.details });
    }
  }

  private async restoreShares(
    operation: RemoteOperation,
    projectId: string,
    details: DetachDetails,
  ): Promise<void> {
    // final() re-creates both sides paused; a failure before its unpause leaves them so.
    if (stepStarted(operation, 'file_sync_flip') || details.fileSyncPaused) {
      if (details.vmGuardInstalled && this.gitOwner.get(projectId) === 'vm') {
        await this.host.removeGitGuard(
          operation.remoteId,
          projectId,
          {},
          this.gitOwner.fence(projectId),
        );
      }
      await this.fileSync.flipBackToHost(operation.remoteId, projectId, details.force === true);
    }
  }

  private async giveBack(
    operation: RemoteOperation,
    projectId: string,
    details: DetachDetails,
    restoreBinding: boolean,
  ): Promise<void> {
    const frozen = stepStarted(operation, 'freeze_host');
    if (frozen) await this.host.thaw(operation.remoteId, projectId);
    const warnings = await this.tracks.recover(projectId, {
      hasActiveTracks: async () =>
        this.health.getState(operation.remoteId).online &&
        (await this.host.listWorktrees(operation.remoteId, projectId)).hasActiveTracks === true,
      build: async () => {
        // A superseded Connect may have left the VM frozen before this Disconnect began.
        if (!frozen) await this.host.thaw(operation.remoteId, projectId);
        if (!(await this.worktrees.thawRemoteAdmission(operation.remoteId, projectId)))
          throw new Error('Lane admission on the VM may still be closed.');
        operation.details.lanesFrozen = false;
        return this.host.materializeTrackCheckouts(operation.remoteId, projectId, true);
      },
    });
    if (warnings.length) details.trackWarnings = warnings;
    if (!restoreBinding) return;
    const binding = await this.bindings.get(projectId);
    if (binding && binding.remoteId === operation.remoteId) {
      await this.bindings.update(projectId, { state: 'remote' });
      // The pull may have been stopped for a while; start with a full reconcile.
      this.liveSync.start(projectId, operation.remoteId, { full: true });
    }
  }

  private async preflight(run: RemoteOperationStepRun): Promise<void> {
    const { operation, details } = run;
    const projectId = requireProjectId(operation);
    const { remoteId } = operation;
    const force = (details as DetachDetails).force === true;
    const binding = await this.bindings.get(projectId);
    if (
      !binding ||
      binding.remoteId !== remoteId ||
      (binding.state !== 'remote' && binding.state !== 'detaching')
    ) {
      throw new RemoteOperationStepRefusedError(
        'REMOTE_BINDING_MISSING',
        'The project is not connected to this remote.',
        { projectId, remoteId, state: binding?.state ?? null },
      );
    }
    if (!force) {
      const health = this.health.getState(remoteId);
      if (!health.online) {
        throw new RemoteOperationStepRefusedError(
          'REMOTE_OFFLINE',
          'The remote is offline; a forced disconnect keeps the last mirrored state.',
          { remoteId },
        );
      }
      if (health.apiKeyRejected) {
        throw new RemoteOperationStepRefusedError(
          HOST_API_KEY_REJECTED,
          `${HOST_API_KEY_REJECTED_MESSAGE} A forced disconnect keeps the last mirrored state.`,
          { remoteId },
        );
      }
      if (!health.versionMatches) {
        throw new RemoteOperationStepRefusedError(
          'REMOTE_VERSION_MISMATCH',
          `The remote runs version ${health.version ?? 'unknown'}, which differs from this instance.`,
          { remoteId, version: health.version },
        );
      }
    }

    const target = details as DetachDetails;
    if (force) await this.protectForcedLanes(run);
    else {
      await this.worktrees.assertRemoteHandoff(remoteId, projectId);
      await this.fileSync.prepareGitDisconnect(projectId, remoteId, binding.state === 'detaching');
      target.laneWarning = null;
    }
    if (binding.state === 'remote') {
      target.hostCursor = binding.hostCursor;
    }
    await this.recordForcedLoss(run, binding.hostCursor);
    await this.liveSync.stop(projectId);
    if (binding.state !== 'detaching') {
      // Saved before the binding write: the step's outcome is not saved if DevChain stops here,
      // and a cancel must still give the project back.
      await run.progress({ markedDetaching: true }, { durable: true });
      await this.bindings.update(projectId, { state: 'detaching' });
    }
    target.markedDetaching = true;
  }

  private async recordForcedLoss(
    { operation, details }: RemoteOperationStepRun,
    bindingCursor?: string | null,
  ): Promise<void> {
    const target = details as DetachDetails;
    if (!target.force || target.forcedLoss) return;
    const projectId = requireProjectId(operation);
    const fallback =
      bindingCursor === undefined
        ? ((await this.bindings.get(projectId))?.hostCursor ?? null)
        : bindingCursor;
    const cursor = target.hostCursor ?? fallback;
    target.forcedLoss = {
      hostCursor: cursor,
      mirrorAgeMs: cursor ? Math.max(0, Date.now() - Date.parse(cursor)) : null,
      fileSync: await this.fileSync.forcedLoss(projectId),
      teamLanes: 'unfinalized',
      transcripts: 'remote-changes',
    };
  }

  private async freezeHost({ operation, details }: RemoteOperationStepRun): Promise<void> {
    await this.host.freeze(operation.remoteId, requireProjectId(operation));
    // The host lane query drains its Git lock after project admission closes.
    details.hasTracks = await this.worktrees.assertRemoteHandoff(
      operation.remoteId,
      requireProjectId(operation),
    );
  }

  private async releaseTracks(run: RemoteOperationStepRun): Promise<void> {
    const { operation, details } = run;
    const projectId = requireProjectId(operation);
    // A saved freeze may predate the track inspection.
    details.hasTracks ??= await this.worktrees.assertRemoteHandoff(operation.remoteId, projectId);
    if (details.hasTracks)
      await releaseTracks(run, () =>
        this.host.releaseTrackCheckouts(operation.remoteId, projectId),
      );
  }

  private async protectForcedLanes(run: RemoteOperationStepRun): Promise<void> {
    if ((run.details as DetachDetails).force !== true) return;
    (run.details as DetachDetails).laneWarning = await this.worktrees.freezeRemoteEmpty(
      run.operation.remoteId,
      requireProjectId(run.operation),
      () => run.progress({ lanesFrozen: true }, { durable: true }),
    );
  }

  private async thawLanes(run: {
    operation: RemoteOperation;
    details: Record<string, unknown>;
    progress?: RemoteOperationStepRun['progress'];
  }): Promise<void> {
    if (!run.details.lanesFrozen) return;
    if (
      await this.worktrees.thawRemoteAdmission(
        run.operation.remoteId,
        requireProjectId(run.operation),
      )
    ) {
      run.details.lanesFrozen = false;
      run.details.laneThawWarning = null;
      await run.progress?.({ lanesFrozen: false, laneThawWarning: null }, { durable: true });
    } else {
      const warning = 'Lane admission on the VM may stay closed. Connect clears it.';
      run.details.laneThawWarning = warning;
      await run.progress?.({ laneThawWarning: warning }, { durable: true });
    }
  }

  private async stopHostSessions({ operation }: RemoteOperationStepRun): Promise<void> {
    await this.host.stopSessions(operation.remoteId, requireProjectId(operation));
  }

  private async waitTimeBatches({ operation, details }: RemoteOperationStepRun): Promise<void> {
    (details as DetachDetails).timeSettlement = await this.host.settleTime(
      operation.remoteId,
      requireProjectId(operation),
    );
  }

  private async finalPull({ operation, details }: RemoteOperationStepRun): Promise<void> {
    const replica = await this.host.exportReplica(
      operation.remoteId,
      requireProjectId(operation),
      'detach',
    );
    await this.applier.apply(replica, {
      mode: 'full',
      remoteId: operation.remoteId,
      cursor: replica.generatedAt,
      createMissingProviders: true,
    });
    (details as DetachDetails).finalCursor = replica.generatedAt;
  }

  private async hostRelease({ operation }: RemoteOperationStepRun): Promise<void> {
    await this.host.release(operation.remoteId, requireProjectId(operation));
  }

  private async unbind({ operation, details }: RemoteOperationStepRun): Promise<void> {
    const projectId = requireProjectId(operation);
    await this.liveSync.stop(projectId);
    // Persist before losing the binding; a restart must still be able to exclude
    // the retained VM row once unbind has crossed its cancellation boundary.
    if (operation.kind === 'detach' && details.force === true) {
      await this.forcedDetach.record(
        operation.remoteId,
        projectId,
        details.gitAdmissionClosed === true,
      );
      if (details.gitAdmissionClosed === true) details.gitAdmissionClosed = false;
    }
    await this.bindings.delete(projectId, {
      ownerLost: operation.kind === 'detach' && details.force === true,
    });
    this.gitOwner.clear(projectId);
  }

  private async thawHome({ operation }: RemoteOperationStepRun): Promise<void> {
    await this.freeze.thaw(requireProjectId(operation));
  }
}
