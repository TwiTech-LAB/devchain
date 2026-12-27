import { SessionUsageCoordinator } from '../session-usage/session-usage-coordinator';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  ValidationError,
} from '../../common/errors/error-types';
import { KeyedSerialQueue } from '../../common/keyed-serial-queue';
import { createLogger } from '../../common/logging/logger';
import { AgentMessageDeliveryService } from '../agent-message-delivery/agent-message-delivery.service';
import type { EventName, EventPayload } from '../events/catalog';
import { CommittedEventStore } from '../events/services/committed-event.store';
import { EventsService } from '../events/services/events.service';
import type { PreparedEvent } from '../events/services/durable-event-registry.service';
import type { EventChangeDetail } from '../events/services/event-project-change';
import { ProjectChangeJournal } from '../project-changes/project-change-journal';
import { ALL_PROJECT_ROWS } from '../projects/helpers/project-list-options';
import { SessionLifecycleFacade } from '../sessions/services/session-lifecycle-facade.service';
import { SessionRemovalService } from '../sessions/services/session-removal.service';
import {
  STORAGE_SERVICE,
  type AgentStorage,
  type EpicStorage,
  type ListResult,
  type ProjectStorage,
  type TrackEpicSummary,
  type TrackStorage,
  type TransactionalStorage,
  type WorktreeStorage,
} from '../storage/interfaces/storage.interface';
import type {
  Agent,
  Track,
  TrackStatus,
  TrackForkSource,
  TrackForkRequest,
  TrackForkState,
} from '../storage/models/domain.models';
import { ProjectWriteGate } from '../storage/write-gate/project-write-gate';
import { TeamsStore } from '../teams/storage/teams.store';
import { quoteShellArg } from '../terminal/services/terminal-io/quote-shell-arg';
import {
  assertNoTrackChanges,
  assertNoTrackMerge,
  assertTrackBranch,
  WorktreeError,
} from '../worktrees/worktrees.errors';
import { savedTrackFolders } from '../worktrees/track-leftover';
import { trackRemovalFiles } from '../worktrees/track-removal';
import { WorktreesService } from '../worktrees/worktrees.service';
import {
  trackCheckoutBranch,
  worktreeSlug,
  type CreatedLane,
  type DirtyFile,
  type MergedLane,
  type TrackCheckoutInspection,
} from '../worktrees/worktrees.types';
import { isWorktreeName } from '../worktrees/worktree-path';

const logger = createLogger('TracksService');

export type TrackLaunch = 'owner' | 'all' | 'none';
export type TrackForkResult = Awaited<ReturnType<TracksService['forkSession']>>;

export interface TrackDetails extends Track {
  checkoutState: TrackCheckoutInspection['status'];
  setupIncomplete: boolean;
  checkoutPath: string;
  savedFolders: string[];
  headSha: string | null;
  ahead: number | null;
  behind: number | null;
  uncommittedFileCount: number | null;
  ownerCopy: { id: string; name: string } | null;
  agentCount: number;
}

type LaunchResult = { agentId: string } & ({ sessionId: string } | { error: string });
type RemovalResult = { outcome: 'removed'; trackId: string };
type MergeRefusal =
  | 'dirty'
  | 'merge_in_progress'
  | 'head_mismatch'
  | 'target_not_checked_out'
  | 'conflicts'
  | 'preview_unavailable'
  | 'update_failed'
  | 'untracked_overwrite'
  | 'root_refused';

export type TrackMergeResult =
  | (MergedLane & {
      outcome: 'merged' | 'nothing_to_merge';
      removal?: RemovalResult | { outcome: 'failed'; error: string; message: string };
    })
  | { outcome: MergeRefusal; files?: (string | DirtyFile)[]; details?: Record<string, unknown> };

const MERGE_REFUSALS: Partial<Record<WorktreeError['code'], MergeRefusal>> = {
  WORKTREE_DIRTY: 'dirty',
  MERGE_IN_PROGRESS: 'merge_in_progress',
  HEAD_MISMATCH: 'head_mismatch',
  TARGET_NOT_CHECKED_OUT: 'target_not_checked_out',
  WORKTREE_MERGE_CONFLICTS: 'conflicts',
  WORKTREE_PREVIEW_UNAVAILABLE: 'preview_unavailable',
  WORKTREE_UPDATE_FAILED: 'update_failed',
  WORKTREE_UNTRACKED_OVERWRITE: 'untracked_overwrite',
  ROOT_REFUSED: 'root_refused',
};

type TrackLifecycleStorage = TrackStorage &
  Pick<EpicStorage, 'listTrackEpicSummaries'> &
  Pick<ProjectStorage, 'getProject' | 'runInSyncTransaction'> &
  Pick<AgentStorage, 'getAgent' | 'listAgents'> &
  Pick<WorktreeStorage, 'listWorktrees'> &
  Pick<
    TransactionalStorage,
    | 'listAgentsSync'
    | 'createAgentInTransaction'
    | 'activateTrackInTransaction'
    | 'updateTrackInTransaction'
    | 'deleteTrackStackInTransaction'
  >;

@Injectable()
export class TracksService {
  private readonly queue = new KeyedSerialQueue();

  constructor(
    @Inject(STORAGE_SERVICE) private readonly storage: TrackLifecycleStorage,
    private readonly worktrees: WorktreesService,
    private readonly teams: TeamsStore,
    private readonly events: EventsService,
    private readonly committedEvents: CommittedEventStore,
    private readonly sessionLifecycle: SessionLifecycleFacade,
    private readonly sessionRemoval: SessionRemovalService,
    private readonly delivery: AgentMessageDeliveryService,
    private readonly gate: ProjectWriteGate,
    private readonly journal: ProjectChangeJournal,
    @Optional() private readonly usage?: SessionUsageCoordinator,
  ) {}

  async list(projectId: string, limit = 100, offset = 0): Promise<ListResult<TrackDetails>> {
    await this.storage.getProject(projectId);
    const tracks = await this.storage.listTracks(projectId);
    const items = await Promise.all(
      tracks.slice(offset, offset + limit).map((track) => this.details(track)),
    );
    return { items, total: tracks.length, limit, offset };
  }

  async review(track: Track) {
    const [checkout, owner] = await Promise.all([
      this.worktrees.inspectTrackCheckout(track.projectId, track.id, 'review'),
      track.ownerAgentId ? this.storage.getAgent(track.ownerAgentId) : null,
    ]);
    return {
      trackId: track.id,
      name: track.name,
      baseBranch: track.baseBranch,
      headSha: checkout.headSha,
      checkoutReady:
        track.status === 'active' &&
        !checkout.setupIncomplete &&
        checkout.headSha !== null &&
        (checkout.status === 'clean' || checkout.status === 'dirty'),
      ownerAvailable:
        !!owner &&
        !owner.disabled &&
        owner.trackId === track.id &&
        owner.projectId === track.projectId,
    };
  }

  async getMainStatus(projectId: string) {
    const project = await this.storage.getProject(projectId);
    return { status: await this.worktrees.inspectMain(project.rootPath) };
  }

  async listEpicSummary(projectId: string): Promise<{ items: TrackEpicSummary[] }> {
    await this.storage.getProject(projectId);
    return { items: await this.storage.listTrackEpicSummaries(projectId) };
  }

  async create(
    projectId: string,
    input: { name: string; baseBranch?: string; launch?: TrackLaunch },
  ) {
    return this.queue.run(projectId, async () => {
      const name = input.name.trim();
      const checkout = await this.planCheckout(projectId, name, input.baseBranch);
      const track = await this.storage.createTrack({
        ...checkout,
        projectId,
        name,
        status: 'creating',
      });
      return this.finishCreate(track, input.launch ?? 'none');
    });
  }

  private async planCheckout(projectId: string, name: string, baseBranch?: string) {
    const slug = worktreeSlug(name);
    if (!isWorktreeName(slug)) {
      throw new ValidationError('The track slug must contain 1 to 40 letters, digits or hyphens.');
    }
    if (await this.storage.getTrackBySlug(projectId, slug)) {
      throw new ConflictError('A track with that slug already exists.', { slug });
    }
    const base = await this.worktrees.planTrackCheckout(projectId, slug, baseBranch);
    const id = randomUUID();
    return { id, slug, ...base, branch: trackCheckoutBranch(slug, id) };
  }

  async forkAvailability(source: TrackForkSource) {
    try {
      await this.sessionLifecycle.assertTrackForkSource(source);
      return { available: true };
    } catch (error) {
      if (!(error instanceof AppError) || error.statusCode >= 500) throw error;
      return { available: false, reason: forkReason(error) };
    }
  }

  async forkSession(request: TrackForkRequest) {
    const { projectId } = request;
    return this.queue.run(projectId, async () => {
      this.gate.assertNotDeleting(projectId);
      this.gate.assertWritable(projectId);
      const existing = await this.storage.findTrackFork(request);
      let state = existing;
      if (!state) {
        await this.sessionLifecycle.assertTrackForkSource(request);
        const checkout = await this.planCheckout(projectId, request.name, request.baseBranch);
        this.gate.assertNotDeleting(projectId);
        this.gate.assertWritable(projectId);
        state = await this.storage.reserveTrackFork(request, checkout);
      }
      try {
        if (state.track.status === 'removing')
          throw new ConflictError('Track removal in progress.', { code: 'TRACK_REMOVING' });
        if (state.track.status !== 'active') {
          if (existing) await this.sessionLifecycle.assertTrackForkSource(request);
          await this.activate(await this.setStatus(state.track, 'creating'));
          state = await this.storage.findTrackFork(request);
        }
        if (!state?.copiedAgentId || state.track.status !== 'active') {
          throw new ConflictError('The copied agent is unavailable.', {
            code: 'TRACK_FORK_TARGET_INVALID',
          });
        }
        const { track, copiedAgentId, childSessionId } = state;
        const details = await this.details(track);
        if (!['clean', 'dirty'].includes(details.checkoutState) || details.setupIncomplete) {
          throw new ConflictError('The track checkout is unavailable.', {
            code: 'TRACK_CHECKOUT_MISSING',
          });
        }
        const session = await this.sessionLifecycle.launchTrackFork(
          request,
          track.id,
          copiedAgentId,
          childSessionId,
        );
        return { track: details, copiedAgentId, session };
      } catch (error) {
        const retained = await this.storage.findTrackFork(request);
        if (!retained) throw error;
        throw incompleteFork(error, retained);
      }
    });
  }

  async retry(projectId: string, trackId: string, launch: TrackLaunch = 'none') {
    return this.queue.run(projectId, async () => {
      const track = await this.requireTrack(projectId, trackId);
      if (track.status === 'removing') return this.removeUnderLock(track, false);
      if (track.status === 'active') return { ...(await this.details(track)), launches: [] };
      const requested = (await this.storage.isForkTrack(track.id)) ? 'none' : launch;
      return this.finishCreate(await this.setStatus(track, 'creating'), requested);
    });
  }

  async restore(projectId: string, trackId: string): Promise<TrackDetails> {
    return this.queue.run(projectId, async () => {
      const track = await this.requireActiveTrack(projectId, trackId);
      await this.worktrees.createTrackCheckout(projectId, trackId, {
        existingBranch: track.branch,
      });
      this.recordUpdate(projectId, trackId, 'restored');
      await this.events.publish('track.updated', { projectId, trackId });
      return this.details(track);
    });
  }

  async merge(
    projectId: string,
    trackId: string,
    expectedHead: string,
    removeAfterMerge = false,
  ): Promise<TrackMergeResult> {
    return this.queue.run(projectId, async () => {
      const track = await this.requireActiveTrack(projectId, trackId);
      let merge: MergedLane;
      try {
        merge = await this.worktrees.mergeTrackCheckout(projectId, trackId, expectedHead, {
          updateFromBase: true,
        });
      } catch (error) {
        if (!(error instanceof WorktreeError)) throw error;
        const outcome = MERGE_REFUSALS[error.code];
        if (!outcome) throw error;
        const files = error.details?.files as (string | DirtyFile)[] | undefined;
        return { outcome, files, details: error.details };
      }
      const result: TrackMergeResult = {
        ...merge,
        outcome: merge.oldSha === merge.newSha ? 'nothing_to_merge' : 'merged',
      };
      if (result.outcome === 'merged') {
        this.recordUpdate(projectId, trackId, 'merged');
        await this.events.publish('track.updated', { projectId, trackId });
      }
      if (removeAfterMerge) {
        try {
          result.removal = await this.removeUnderLock(track, false);
        } catch (error) {
          result.removal = {
            outcome: 'failed',
            error: error instanceof AppError ? error.code : 'TRACK_REMOVE_FAILED',
            message:
              error instanceof AppError ? error.message : 'The merged track could not be removed.',
          };
        }
      }
      return result;
    });
  }

  async sendConflictBrief(projectId: string, trackId: string) {
    return this.queue.run(projectId, async () => {
      const track = await this.requireActiveTrack(projectId, trackId);
      if (!track.ownerAgentId) {
        throw new AppError('The track has no Project Owner copy.', 'TRACK_OWNER_MISSING', 409);
      }
      const { row, preview } = await this.worktrees.previewTrackMerge(projectId, trackId);
      if (preview.status === 'unavailable') {
        throw new WorktreeError(
          'WORKTREE_PREVIEW_UNAVAILABLE',
          'Could not preview the track merge.',
          409,
          {
            stderr: preview.stderr,
          },
        );
      }
      if (preview.status !== 'conflicts') {
        throw new AppError(
          'The merge preview found no conflicts. No brief was sent.',
          'TRACK_NO_CONFLICTS',
          409,
        );
      }
      const git = `git -C ${quoteShellArg(row.path)}`;
      const body = [
        `Merge conflicts in track "${track.name}".`,
        `Checkout: ${row.path}`,
        `Branch: ${row.branch}`,
        `Base branch: ${row.baseBranch}`,
        '',
        'The merge preview flagged these files. Some may already be resolved in the checkout.',
        ...preview.files.map((file) => `- ${file}`),
        '',
        `First run ${git} status. Verify the track branch and check MERGE_HEAD for a merge in progress.`,
        'If the branch or merge target differs or is unclear, stop and report it.',
        'If the base branch is already being merged into this track, continue the existing merge and preserve any resolutions.',
        `Only if no merge is in progress and the checkout is clean, run ${git} merge -- ${quoteShellArg(row.baseBranch)}.`,
        'Use the current checkout to resolve the conflicts that remain. Run the tests and commit the merge in the checkout if still pending.',
      ].join('\n');
      return this.delivery.deliver([track.ownerAgentId], {
        kind: 'pooled',
        projectId,
        body,
        source: 'track.conflict-brief',
        senderName: 'DevChain',
      });
    });
  }

  async removeActive(projectId: string, trackId: string): Promise<RemovalResult> {
    return this.queue.run(projectId, async () =>
      this.removeUnderLock(await this.requireActiveTrack(projectId, trackId), false),
    );
  }

  async remove(projectId: string, trackId: string, discard = false): Promise<RemovalResult> {
    return this.queue.run(projectId, async () =>
      this.removeUnderLock(await this.requireTrack(projectId, trackId), discard),
    );
  }

  private async activate(track: Track) {
    let activated: { track: Track; agents: Agent[]; events: PreparedEvent[] };
    try {
      const checkout = await this.worktrees.createTrackCheckout(track.projectId, track.id);
      activated = await this.storage.runInSyncTransaction(() => this.cloneMain(track, checkout));
    } catch (error) {
      await this.restoreStatus(track, 'failed');
      throw error;
    }

    for (const event of activated.events) this.events.emitCommitted(event);
    return activated;
  }

  private async finishCreate(track: Track, launch: TrackLaunch) {
    const activated = await this.activate(track);
    const requested = activated.agents.filter(
      (agent) =>
        !agent.disabled &&
        (launch === 'all' || (launch === 'owner' && agent.id === activated.track.ownerAgentId)),
    );
    const launches = await Promise.all(
      requested.map(async (agent): Promise<LaunchResult> => {
        try {
          const session = await this.sessionLifecycle.launch(agent.id, track.projectId);
          return { agentId: agent.id, sessionId: session.id };
        } catch (error) {
          return {
            agentId: agent.id,
            error: error instanceof AppError ? error.code : 'TRACK_LAUNCH_FAILED',
          };
        }
      }),
    );
    return { ...(await this.details(activated.track)), launches };
  }

  private cloneMain(track: Track, checkout: CreatedLane) {
    const projectId = track.projectId;
    // First: the change journal keeps the order of these writes, and a reader of the copies
    // must know their track.
    const trackCreated = this.appendEvent('track.created', { projectId, trackId: track.id });
    const sourceAgents = this.storage.listAgentsSync(projectId, 'main', ALL_PROJECT_ROWS).items;
    const clones = new Map<string, Agent>();
    let ownerAgentId: string | null = null;
    const disabledAgentIds: string[] = [];
    for (const source of sourceAgents) {
      const copy = this.storage.createAgentInTransaction({
        projectId,
        trackId: track.id,
        name: source.name,
        profileId: source.profileId,
        providerConfigId: source.providerConfigId,
        modelOverride: source.modelOverride,
        effortOverride: source.effortOverride,
        description: source.description,
        isProjectOwner: false,
      });
      clones.set(source.id, { ...copy, disabled: source.disabled });
      if (source.isProjectOwner) ownerAgentId = copy.id;
      if (source.disabled) disabledAgentIds.push(copy.id);
    }
    const copiedId = (id: string) => {
      const copy = clones.get(id);
      if (!copy) throw new ValidationError('A Main team refers to an agent outside Main.');
      return copy.id;
    };
    for (const team of this.teams.listTeamsSync(projectId, 'main', ALL_PROJECT_ROWS).items) {
      const details = this.teams.getTeamSync(team.id);
      if (!details) throw new ValidationError('A Main team disappeared during track creation.');
      const { members, profileIds, profileConfigSelections } = details;
      this.teams.createTeamInTransaction({
        ...team,
        trackId: track.id,
        teamLeadAgentId: team.teamLeadAgentId ? copiedId(team.teamLeadAgentId) : null,
        memberAgentIds: members.map((member) => copiedId(member.agentId)),
        profileIds,
        profileConfigSelections,
      });
    }

    // The team writer requires enabled leads. Restore their original flags before commit.
    const active = this.storage.activateTrackInTransaction(track.id, {
      branch: checkout.branch,
      baseBranch: checkout.baseBranch,
      baseSha: checkout.baseSha,
      ownerAgentId,
      disabledAgentIds,
      agentCopies: clones,
    });
    const agents = [...clones.values()];
    const events = agents.map((agent) =>
      this.appendEvent('agent.created', {
        agentId: agent.id,
        agentName: agent.name,
        projectId,
        profileId: agent.profileId,
        providerConfigId: agent.providerConfigId,
      }),
    );
    events.push(trackCreated);
    return { track: active, agents, events };
  }

  private async removeUnderLock(track: Track, discard: boolean): Promise<RemovalResult> {
    const { id: trackId, projectId } = track;
    const checkout = (await this.storage.listWorktrees(projectId)).find(
      (tree) => tree.trackId === trackId,
    );
    if (checkout) await this.assertRemovable(projectId, trackId, discard);
    await this.setStatus(track, 'removing');

    let checkoutRemoved = false;
    try {
      await this.sessionRemoval.stopForRemoval(projectId, { trackId });
      await this.usage?.drainPending({ trackId });
      if (checkout)
        await this.worktrees.removeTrackCheckout(projectId, trackId, {
          discard,
          // Keep the reservation until the stack deletion commits so retry can verify Git state.
          retainRecord: true,
        });
      checkoutRemoved = true;
      const event = await this.storage.runInSyncTransaction(() => {
        this.storage.deleteTrackStackInTransaction(trackId);
        return this.appendEvent('track.removed', { projectId, trackId });
      });
      this.events.emitCommitted(event);
      return { outcome: 'removed', trackId };
    } catch (error) {
      if (!checkoutRemoved) await this.restoreStatus(track, track.status);
      throw error;
    }
  }

  private async assertRemovable(projectId: string, trackId: string, discard: boolean) {
    const checkout = await this.worktrees.inspectTrackCheckout(projectId, trackId);
    // Git refuses to remove a locked checkout, also with discard.
    if (checkout.locked) {
      throw new WorktreeError(
        'WORKTREE_STATE_UNKNOWN',
        `The track checkout at ${checkout.path} is locked in Git. Find out why, then unlock it with "git worktree unlock" and retry.`,
        409,
        { path: checkout.path },
      );
    }
    if (checkout.status === 'wrong_branch') {
      assertTrackBranch(checkout.currentBranch, checkout.expectedBranch);
    }
    if (checkout.status === 'unknown' || checkout.status === 'unregistered') {
      throw new WorktreeError(
        'WORKTREE_STATE_UNKNOWN',
        'Could not verify the track checkout.',
        409,
        {
          stderr: checkout.stateError,
        },
      );
    }
    if (discard) return;
    const files = trackRemovalFiles(checkout.dirtyFiles, checkout.unsavedWork);
    const details = { files, differingEnvFiles: checkout.differingEnvFiles };
    assertNoTrackMerge(checkout.mergeInProgress, details);
    assertNoTrackChanges(details, checkout.unsavedWork);
    if (checkout.differingEnvFiles.length > 0) {
      throw new WorktreeError(
        'WORKTREE_LOCAL_ENV',
        'The track has env files without identical root copies.',
        409,
        details,
      );
    }
  }

  private async details(track: Track): Promise<TrackDetails> {
    const [checkout, agents, owner] = await Promise.all([
      this.worktrees.inspectTrackCheckout(track.projectId, track.id),
      this.storage.listAgents(track.projectId, { trackId: track.id }, { limit: 1 }),
      track.ownerAgentId ? this.storage.getAgent(track.ownerAgentId) : null,
    ]);
    return {
      ...track,
      checkoutState: checkout.status,
      setupIncomplete: checkout.setupIncomplete,
      checkoutPath: checkout.path,
      savedFolders: await savedTrackFolders(checkout.path),
      headSha: checkout.headSha,
      ahead: checkout.ahead,
      behind: checkout.behind,
      uncommittedFileCount: checkout.status === 'unknown' ? null : checkout.dirtyFiles.length,
      agentCount: agents.total,
      ownerCopy: owner ? { id: owner.id, name: owner.name } : null,
    };
  }

  private async requireTrack(projectId: string, id: string): Promise<Track> {
    const track = await this.storage.getTrack(id);
    if (track.projectId !== projectId) {
      throw new ForbiddenError('Track belongs to a different project.', {
        code: 'PROJECT_MISMATCH',
        trackId: id,
        projectId,
      });
    }
    return track;
  }

  private async requireActiveTrack(projectId: string, id: string): Promise<Track> {
    const track = await this.requireTrack(projectId, id);
    if (track.status !== 'active')
      throw new AppError('The track is not active.', 'TRACK_NOT_ACTIVE', 409);
    return track;
  }

  private async setStatus(track: Track, status: TrackStatus): Promise<Track> {
    if (track.status === status) return track;
    const { current, event } = await this.storage.runInSyncTransaction(() => ({
      current: this.storage.updateTrackInTransaction(track.id, { status }),
      event: this.appendEvent(
        'track.updated',
        { projectId: track.projectId, trackId: track.id },
        { trackStatus: { before: track.status, after: status } },
      ),
    }));
    this.events.emitCommitted(event);
    return current;
  }

  private async restoreStatus(track: Track, status: TrackStatus): Promise<void> {
    try {
      await this.setStatus(await this.requireTrack(track.projectId, track.id), status);
    } catch (error) {
      logger.warn({ trackId: track.id, error }, 'Could not persist the track recovery status');
    }
  }

  private appendEvent<T extends EventName>(
    name: T,
    payload: EventPayload<T>,
    detail?: EventChangeDetail,
  ): PreparedEvent {
    const event = this.events.prepareCommitted(name, payload);
    this.committedEvents.appendInCurrentTransaction(event, detail);
    return event;
  }

  /** For a Git change of the checkout, which has no storage transaction to record it. */
  private recordUpdate(projectId: string, trackId: string, reason: 'merged' | 'restored'): void {
    this.journal.append(projectId, {
      kind: 'track',
      code: 'updated',
      reason,
      ref: trackId,
      trackId,
    });
  }
}

function forkReason(error: unknown): string {
  if (!(error instanceof AppError)) return 'TRACK_FORK_FAILED';
  const code = error.details?.code ?? error.details?.reason ?? error.code;
  return typeof code === 'string' && /^[a-z0-9_]+$/i.test(code) ? code : 'TRACK_FORK_FAILED';
}

function incompleteFork(
  error: unknown,
  { track, copiedAgentId, childSessionId }: TrackForkState,
): AppError {
  const reason = forkReason(error);
  const retryable = ![
    'TRACK_REMOVING',
    'TRACK_FORK_TARGET_INVALID',
    'TRACK_FORK_CHILD_MISSING',
    'SESSION_OWNER_CHANGED',
  ].includes(reason);
  return new AppError(
    retryable
      ? 'The track was kept. Retry the same fork request to continue.'
      : 'The track was kept, but the original fork can no longer be started.',
    'track_fork_incomplete',
    error instanceof AppError ? error.statusCode : 500,
    {
      code: 'TRACK_FORK_INCOMPLETE',
      reason,
      trackId: track.id,
      trackStatus: track.status,
      copiedAgentId,
      childSessionId,
      retryable,
    },
  );
}
