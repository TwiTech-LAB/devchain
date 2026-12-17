import {
  buildTracks,
  releaseTracks,
  TrackHandoff,
  type TrackHandoffDetails,
} from './track-handoff';
import { RemoteWorktreeGuard } from './remote-worktree-guard';
import { SharedFoldersLifecycle } from '../shared-folders/shared-folders.lifecycle';
import { TranscriptHandoff } from './transcript-handoff';
import { DockerHandoff, dockerSelection } from '../docker/docker-handoff';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { hostname } from 'node:os';
import { homeIdentity } from '../home-identity';
import { GitOwnerStore } from '../git-owner.store';
import type { ProjectReplicaOfScope } from '@devchain/shared';
import { ConflictError, ReplicaPreflightError } from '../../../common/errors/error-types';
import { createLogger } from '../../../common/logging/logger';
import type { RemoteOperation } from '../../storage/models/domain.models';
import type { ProviderAuthClaimFile } from '../../provider-auth/provider-auth-adapters';
import { ProjectFreezeService } from '../host/project-freeze.service';
import { REMOTE_HEALTH_PORT, type RemoteHealthPort } from '../ports/remote-health.port';
import { FileSyncManagedExclusionsStore } from '../../file-sync/file-sync-managed-exclusions.store';
import { ProjectReplicaBuilder } from '../replica/project-replica.builder';
import { ProjectSessionsStopper } from '../services/project-sessions-stopper.service';
import { RemoteBindingsService } from '../services/remote-bindings.service';
import { RemoteLiveSyncService } from '../sync/remote-live-sync.service';
import {
  ProjectTimeSettler,
  type ProjectTimeSettlement,
} from '../time/project-time-settler.service';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import { FileSyncHandoff } from './file-sync-handoff';
import { assertHostReady } from './host-readiness';
import { buildClaudeUserInstructionsFile } from './claude-user-instructions';
import { buildGlobalGitConfigClaimFile } from './git-global-config';
import { INITIAL_GIT_FENCE, RemoteHostClient } from './remote-host.client';
import { RemoteOperationStepRefusedError } from './remote-operation.errors';
import {
  requireProjectId,
  stepStarted,
  type RemoteOperationDefinition,
  type RemoteOperationStepDefinition,
  type RemoteOperationStepRun,
} from './remote-operation.types';
import { RemoteVaultPushService } from '../services/remote-vault-push.service';
import { RemoteIntegrationPushService } from '../services/remote-integration-push.service';
import { RemoteForcedDetachService } from '../services/remote-forced-detach.service';

const logger = createLogger('AttachOperation');

type HomeFileCopyOutcome = 'sent' | 'not_set_on_pc' | 'failed';

/** Values the attach steps keep in `operation.details`. */
interface AttachDetails extends TrackHandoffDetails {
  /** The `attaching` binding row belongs to this operation. */
  bindingCreated?: boolean;
  /** Set before the host import is sent; the host may hold a copy from then on. */
  pushStarted?: boolean;
  /** Host-side time the imported copy reflects; becomes the binding's `hostCursor`. */
  importCursor?: string;
  /** Why a cancel could not release the host copy. */
  hostReleaseError?: string;
  /** How home's agent time for the project was settled before the copy. */
  timeSettlement?: ProjectTimeSettlement;
  /** Why a cancel could not stop the remote sharing the project's folders. */
  hostFolderRemovalError?: string;
  /** Why a cancel could not remove this attempt's Docker items from the remote. */
  dockerCleanupError?: string;
  /** Home containers this attempt stopped that did not start again after a cancel. */
  dockerNotRestarted?: string[];
  /** The managed exclusions before this attempt changed them; a cancel puts them back. */
  managedExclusionsBefore?: string[];
  /** Outcome of copying this PC's global git config; `sent` shows nothing extra. */
  gitConfig?: HomeFileCopyOutcome;
  /** Why the git config copy failed; the host's message, never the file content. */
  gitConfigError?: string;
  /** Outcome of copying this PC's `~/.claude/CLAUDE.md`; `sent` shows nothing extra. */
  claudeInstructions?: HomeFileCopyOutcome;
  /** Why the Claude instructions copy failed; the caught error's message, never the file content. */
  claudeInstructionsError?: string;
  vmGuardRemoved?: boolean;
  vmGuardWarning?: string | null;
}

/**
 * Connect: copies a home project to the remote with the same IDs and makes the
 * remote its only writer. Home stays frozen while the remote owns the project.
 */
@Injectable()
export class AttachOperation implements RemoteOperationDefinition {
  readonly kind = 'attach' as const;
  readonly steps: readonly RemoteOperationStepDefinition[];
  /** Built replicas by operation, so a push right after the build skips a second read. */
  private readonly replicas = new Map<string, ProjectReplicaOfScope<'attach'>>();

  constructor(
    @Inject(REMOTE_HEALTH_PORT) private readonly health: RemoteHealthPort,
    private readonly bindings: RemoteBindingsService,
    private readonly builder: ProjectReplicaBuilder,
    private readonly host: RemoteHostClient,
    private readonly freeze: ProjectFreezeService,
    private readonly sessionsStopper: ProjectSessionsStopper,
    private readonly liveSync: RemoteLiveSyncService,
    private readonly timeSettler: ProjectTimeSettler,
    private readonly fileSync: FileSyncHandoff,
    private readonly managedExclusions: FileSyncManagedExclusionsStore,
    private readonly transcripts: TranscriptHandoff,
    private readonly docker: DockerHandoff,
    private readonly processExecutor: ProcessExecutor,
    private readonly gitOwner: GitOwnerStore,
    private readonly worktrees: RemoteWorktreeGuard,
    private readonly vaultPush: RemoteVaultPushService,
    private readonly integrationPush: RemoteIntegrationPushService,
    private readonly forcedDetach: RemoteForcedDetachService,
    private readonly tracks: TrackHandoff,
    @Optional() private readonly sharedFolders?: SharedFoldersLifecycle,
  ) {
    const noDocker = (details: Record<string, unknown>) => !dockerSelection(details);
    this.steps = [
      { id: 'preflight', label: 'Check the VM and the project', run: (c) => this.preflight(c) },
      {
        id: 'git_config',
        label: "Copy this PC's git settings to the VM",
        run: (c) => this.gitConfig(c),
      },
      {
        id: 'claude_instructions',
        label: "Copy this PC's Claude instructions to the VM",
        run: (c) => this.claudeInstructions(c),
      },
      {
        id: 'docker_preflight',
        label: 'Check the Docker items',
        run: (c) => this.docker.preflight(c),
        skip: noDocker,
      },
      {
        id: 'stop_home_sessions',
        label: 'Stop agent sessions on this PC',
        run: (c) => this.stopHomeSessions(c),
      },
      {
        id: 'release_tracks',
        backfillAfter: 'stop_home_sessions',
        label: 'Release tracks on this PC',
        run: (c) => this.releaseHomeTracks(c),
      },
      {
        id: 'docker_stop_home',
        label: 'Stop Docker containers on this PC',
        run: (c) => this.docker.stopHome(c),
        skip: noDocker,
      },
      {
        id: 'wait_time_batches',
        label: 'Save agent time',
        run: (c) => this.waitTimeBatches(c),
      },
      { id: 'freeze_home', label: 'Lock the project on this PC', run: (c) => this.freezeHome(c) },
      { id: 'build_replica', label: 'Build the project copy', run: (c) => this.buildReplica(c) },
      {
        id: 'push_replica',
        label: 'Send the project copy to the VM',
        run: (c) => this.pushReplica(c),
      },
      {
        id: 'transcripts_push',
        label: 'Copy session transcripts',
        run: (c) => this.transcripts.copy(c, requireProjectId(c.operation), 'push'),
      },
      {
        id: 'docker_push',
        label: 'Copy Docker images and volumes to the VM',
        run: (c) => this.docker.push(c),
        skip: noDocker,
      },
      {
        id: 'file_sync_initial',
        label: 'Sync files to the VM',
        run: (c) => this.fileSync.initial(c, requireProjectId(c.operation)),
      },
      {
        id: 'file_sync_flip',
        label: 'Switch the file sync direction',
        run: (c) => this.fileSync.flipToHost(c, requireProjectId(c.operation)),
      },
      {
        id: 'docker_create_host',
        label: 'Create Docker containers on the VM',
        run: (c) => this.docker.createHost(c),
        skip: noDocker,
      },
      { id: 'bind_remote', label: 'Make the VM the project owner', run: (c) => this.bindRemote(c) },
      {
        id: 'vault_push',
        label: 'Send Vault entries to the VM',
        // Before the unlock, so agents that start on the VM have their values. It never
        // fails Connect: a locked Vault sends nothing, and the health poll retries.
        run: ({ operation }) => this.vaultPush.pushNow(operation.remoteId),
      },
      {
        id: 'integrations_push',
        label: 'Send ClickUp and Jira connections to the VM',
        // Never fails Connect: a locked Vault sends metadata only, and the poll retries.
        run: ({ operation }) => this.integrationPush.pushNow(operation.remoteId),
      },
      { id: 'thaw_host', label: 'Unlock the project on the VM', run: (c) => this.thawHost(c) },
      {
        id: 'thaw_lanes',
        label: 'Allow lane operations on the VM',
        run: ({ operation }) =>
          this.host.setLaneAdmission(operation.remoteId, requireProjectId(operation), false),
      },
      {
        id: 'materialize_tracks',
        backfillAfter: 'thaw_lanes',
        label: 'Build tracks on the VM',
        run: async ({ operation, details }) => {
          if (details.hasTracks)
            await buildTracks(details, () =>
              this.host.materializeTrackCheckouts(operation.remoteId, requireProjectId(operation)),
            );
        },
      },
      { id: 'start_live_sync', label: 'Start live sync', run: (c) => this.startLiveSync(c) },
    ];
  }

  forget(operationId: string): void {
    this.replicas.delete(operationId);
    this.docker.finish(operationId).catch(() => {
      logger.warn({ operationId }, 'Docker settings of a superseded operation were not removed');
    });
  }

  async completed(operation: RemoteOperation): Promise<void> {
    await this.docker.finish(operation.id);
  }

  async interrupt(operationId: string): Promise<void> {
    this.transcripts.interrupt(operationId);
    this.docker.interrupt(operationId);
    this.fileSync.interrupt(operationId);
  }

  assertCancellable(operation: RemoteOperation): void {
    const bind = operation.steps.find((step) => step.id === 'bind_remote');
    if (bind && bind.state !== 'pending') {
      throw new ConflictError('The remote already owns the project; disconnect it instead.', {
        code: 'REMOTE_OPERATION_NOT_CANCELLABLE',
        operationId: operation.id,
      });
    }
  }

  /**
   * Undoes only what this operation did, leaving home unbound and writable.
   * When the host copy cannot be released, the binding stays as `failed`
   * (home-owned) and the reason is kept.
   */
  async rollback(operation: RemoteOperation): Promise<Partial<AttachDetails>> {
    const projectId = requireProjectId(operation);
    const details = operation.details as AttachDetails;
    this.replicas.delete(operation.id);
    // Before the host copy is released: the VM Docker items belong to this attempt.
    // Nothing here may keep the rest of the cancel from giving the project back.
    const docker = await this.docker.rollback(operation).catch((error: unknown) => {
      logger.warn({ operationId: operation.id }, 'Docker cancel cleanup failed');
      return { dockerCleanupError: error instanceof Error ? error.message : String(error) };
    });
    // Home keeps its files and stays the only writer; neither side shares the folders any more.
    const initialStarted = stepStarted(operation, 'file_sync_initial');
    const folderError = initialStarted
      ? await this.fileSync.removeFolders(operation.remoteId, projectId)
      : null;
    let vmGuardWarning: string | null = null;
    if (initialStarted || details.vmGuardRemoved) {
      try {
        const result = await this.host.installGitGuard(
          operation.remoteId,
          projectId,
          { homeName: hostname(), reason: 'cancelled-connect' },
          INITIAL_GIT_FENCE,
        );
        vmGuardWarning = result.warning;
      } catch (error) {
        vmGuardWarning = `VM git guard could not be restored after the cancelled Connect: ${error instanceof Error ? error.message : String(error)}`;
        logger.warn({ operationId: operation.id, projectId }, 'VM git guard was not restored');
      }
    }
    // The set this attempt replaced: a live connection or an earlier import may own it.
    if (details.managedExclusionsBefore)
      this.managedExclusions.set(projectId, details.managedExclusionsBefore);
    let releaseError: string | null = null;
    if (details.pushStarted) {
      try {
        if (await this.host.projectExists(operation.remoteId, projectId)) {
          // The host only releases a frozen project; the push may have stopped before freezing it.
          await this.host.freeze(operation.remoteId, projectId);
          await this.host.release(operation.remoteId, projectId);
        }
      } catch (error) {
        releaseError = error instanceof Error ? error.message : String(error);
        logger.warn({ operationId: operation.id, projectId }, 'Host copy was not released');
      }
    }
    const binding = details.bindingCreated ? await this.bindings.get(projectId) : null;
    if (binding && binding.remoteId === operation.remoteId) {
      if (releaseError) {
        await this.bindings.update(projectId, { state: 'failed' });
      } else {
        await this.bindings.delete(projectId);
      }
    }
    if (stepStarted(operation, 'freeze_home')) {
      await this.freeze.thaw(projectId);
    }
    const trackWarnings = await this.tracks.recover(projectId);
    return {
      ...docker,
      ...(trackWarnings.length && { trackWarnings }),
      ...(releaseError && { hostReleaseError: releaseError }),
      ...(folderError && { hostFolderRemovalError: folderError }),
      ...(vmGuardWarning && { vmGuardWarning }),
    };
  }

  private async preflight({ operation, details, progress }: RemoteOperationStepRun): Promise<void> {
    const projectId = requireProjectId(operation);
    details.hasTracks = await this.worktrees.assertLocalHandoff(projectId);
    const { remoteId } = operation;
    assertHostReady(remoteId, this.health.getState(remoteId));
    await this.forcedDetach.prepareConnect(remoteId, projectId);
    await this.sharedFolders?.assertProjectOutsideShares(projectId);
    // Only Connect needs home's Syncthing; its error carries the install guidance.
    await this.fileSync.ensureAvailable();

    const existing = await this.bindings.get(projectId);
    // An `attaching` row for this remote is this operation's own, from an earlier run of this step.
    const ours = existing?.state === 'attaching' && existing.remoteId === remoteId;
    if (existing && !ours && existing.state !== 'failed') {
      throw new RemoteOperationStepRefusedError(
        'REMOTE_BINDING_EXISTS',
        'The project is already connected to a remote.',
        { projectId, remoteId: existing.remoteId, state: existing.state },
      );
    }

    if (await this.fileSync.ensureRepository(projectId)) {
      await progress({ gitInit: 'created' }, { durable: true });
    }

    const build = await this.builder.build({ projectIds: [projectId], scope: 'attach' });
    if (!build.ok) {
      throw new ReplicaPreflightError(build.errors);
    }
    if (!ours && (await this.host.projectExists(remoteId, projectId))) {
      // Only a cancel that could not release its copy leaves a failed binding;
      // finish that release. Any other copy may hold work, so it stays.
      if (existing?.state !== 'failed' || existing.remoteId !== remoteId) {
        throw new RemoteOperationStepRefusedError(
          'HOST_PROJECT_EXISTS',
          'The remote already has a project with this ID.',
          { projectId, remoteId },
        );
      }
      try {
        await this.host.freeze(remoteId, projectId);
        await this.host.release(remoteId, projectId);
      } catch (error) {
        throw new RemoteOperationStepRefusedError(
          'HOST_PROJECT_EXISTS',
          'The remote still has the copy from the cancelled connect, and removing it failed: ' +
            (error instanceof Error ? error.message : String(error)),
          { projectId, remoteId },
        );
      }
    }

    if (existing?.state === 'failed') {
      await this.bindings.delete(projectId);
    }
    if (!ours) {
      await this.bindings.create(projectId, remoteId);
    }
    (details as AttachDetails).bindingCreated = true;
  }

  private async stopHomeSessions({ operation }: RemoteOperationStepRun): Promise<void> {
    await this.sessionsStopper.stop(requireProjectId(operation));
  }

  /** Makes the VM's `~/.gitconfig` this PC's effective global config. */
  private async gitConfig({ operation, details }: RemoteOperationStepRun): Promise<void> {
    const copy = await this.copyHomeFile(operation, 'git settings', () =>
      buildGlobalGitConfigClaimFile(this.processExecutor, homeIdentity().homePath),
    );
    const attachDetails = details as AttachDetails;
    attachDetails.gitConfig = copy.outcome;
    if (copy.error !== undefined) attachDetails.gitConfigError = copy.error;
  }

  /** Makes the VM's `~/.claude/CLAUDE.md` this PC's file. */
  private async claudeInstructions({ operation, details }: RemoteOperationStepRun): Promise<void> {
    const copy = await this.copyHomeFile(operation, 'Claude instructions', () =>
      buildClaudeUserInstructionsFile(homeIdentity().homePath),
    );
    const attachDetails = details as AttachDetails;
    attachDetails.claudeInstructions = copy.outcome;
    if (copy.error !== undefined) attachDetails.claudeInstructionsError = copy.error;
  }

  /**
   * Replaces one VM file with this PC's file. Each file goes in a request of
   * its own, because the VM checks every file of a request before writing
   * any. The copy never runs partially: any failure leaves the VM's own file
   * untouched and Connect continues.
   */
  private async copyHomeFile(
    operation: RemoteOperation,
    what: string,
    build: () => Promise<ProviderAuthClaimFile | null>,
  ): Promise<{ outcome: HomeFileCopyOutcome; error?: string }> {
    try {
      const file = await build();
      if (file === null) return { outcome: 'not_set_on_pc' };
      await this.host.applyProviderAuth(operation.remoteId, { env: {}, files: [file] });
      return { outcome: 'sent' };
    } catch (error) {
      // The file can hold secrets; only the error's message is kept, never content.
      const message = error instanceof Error ? error.message : String(error);
      logger.warn({ operationId: operation.id }, `The VM kept its own ${what}: ${message}`);
      return { outcome: 'failed', error: message };
    }
  }

  /** Home's sweeps skip the project from `attaching` on, so this settles it explicitly. */
  private async waitTimeBatches({ operation, details }: RemoteOperationStepRun): Promise<void> {
    (details as AttachDetails).timeSettlement = await this.timeSettler.settle(
      requireProjectId(operation),
    );
  }

  private async releaseHomeTracks(run: RemoteOperationStepRun): Promise<void> {
    const { operation, details } = run;
    const projectId = requireProjectId(operation);
    details.hasTracks ??= await this.worktrees.assertLocalHandoff(projectId);
    if (details.hasTracks)
      await releaseTracks(run, () => this.tracks.releaseHome(projectId, operation.remoteId));
  }

  private async freezeHome({ operation, details }: RemoteOperationStepRun): Promise<void> {
    const projectId = requireProjectId(operation);
    await this.freeze.freeze(projectId);
    details.hasTracks = await this.worktrees.assertLocalHandoff(projectId, true);
  }

  private async buildReplica({ operation }: RemoteOperationStepRun): Promise<void> {
    this.replicas.set(operation.id, await this.buildAttachReplica(operation));
  }

  private async pushReplica({ operation, details }: RemoteOperationStepRun): Promise<void> {
    const projectId = requireProjectId(operation);
    // Home is frozen, so a rebuild after a restart yields the same rows.
    const replica = this.replicas.get(operation.id) ?? (await this.buildAttachReplica(operation));
    details.pushStarted = true;
    await this.host.importProject(operation.remoteId, replica);
    // The freeze answer carries the host-issued cursor: the copy is frozen from
    // creation with `frozenAt` equal to the import cursor, and a re-freeze keeps
    // that original value. On a first push and on a replay after a lost answer
    // alike, this cursor precedes every host write — home's clock never stands
    // in for it.
    const { frozenAt } = await this.host.freeze(operation.remoteId, projectId);
    details.importCursor = frozenAt;
    this.replicas.delete(operation.id);
  }

  private async bindRemote({ operation, details }: RemoteOperationStepRun): Promise<void> {
    const cursor = (details as AttachDetails).importCursor;
    if (!cursor) {
      throw new Error('The import cursor is missing; retry the push step.');
    }
    await this.bindings.update(requireProjectId(operation), {
      state: 'remote',
      hostCursor: cursor,
    });
    this.gitOwner.clear(requireProjectId(operation));
  }

  private async thawHost({ operation }: RemoteOperationStepRun): Promise<void> {
    await this.host.thaw(operation.remoteId, requireProjectId(operation));
  }

  private async startLiveSync({ operation }: RemoteOperationStepRun): Promise<void> {
    this.liveSync.start(requireProjectId(operation), operation.remoteId);
  }

  private async buildAttachReplica(
    operation: RemoteOperation,
  ): Promise<ProjectReplicaOfScope<'attach'>> {
    const build = await this.builder.build({
      projectIds: [requireProjectId(operation)],
      scope: 'attach',
    });
    if (!build.ok) {
      throw new ReplicaPreflightError(build.errors);
    }
    return build.replica;
  }
}
