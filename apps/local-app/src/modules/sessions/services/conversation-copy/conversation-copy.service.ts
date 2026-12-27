import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  AgentDisabledError,
  ConflictError,
  NotFoundError,
  ValidationError,
} from '../../../../common/errors/error-types';
import { createLogger } from '../../../../common/logging/logger';
import { pickAgentProviderConfig } from '../../../profiles/services/profile-config-ownership';
import { assertTrackMcpVersion, requireTrackLaunch } from '../../../providers/adapters/track-mcp';
import { parseProfileOptions } from '../../../providers/utils/profile-options';
import { assertLaunchEnvAccepted } from '../../../providers/utils/launch-env-rules';
import { ProviderAdapterFactory } from '../../../providers/adapters/provider-adapter.factory';
import { isSessionForkCapable } from '../../../providers/adapters/capabilities/type-guards';
import type {
  CreateSessionSavePointInput,
  ProviderSessionTranscript,
  SessionForkCapability,
  SessionSavePointCopy,
} from '../../../providers/adapters/capabilities/session-fork.capability';
import type { ProviderAdapter } from '../../../providers/adapters/provider-adapter.interface';
import {
  ProviderCliVersionProbe,
  resolveExecutableEntry,
} from '../../../providers/services/provider-cli-version-probe.service';
import {
  getTranscriptSourceKind,
  TranscriptPathValidator,
} from '../../../session-reader/services/transcript-path-validator.service';
import {
  STORAGE_SERVICE,
  type AgentProfileStorage,
  type AgentStorage,
  type EpicStorage,
  type ProfileProviderConfigStorage,
  type ProjectStorage,
  type ProviderStorage,
  type TrackStorage,
  type TransactionalStorage,
} from '../../../storage/interfaces/storage.interface';
import type {
  Agent,
  TrackForkRequest,
  TrackForkSource,
} from '../../../storage/models/domain.models';
import {
  resolveAgentWorkingFolder,
  TrackWorkingFolderError,
  type WorkingFolderStorage,
} from '../../../storage/models/agent-working-folder';
import {
  SessionRowStore,
  type RestoreSourceRow,
  type RollbackRecordCopy,
} from '../../../storage/sessions/session-row.store';
import { ProjectWriteGate } from '../../../storage/write-gate/project-write-gate';
import { TeamsStore } from '../../../teams/storage/teams.store';
import type {
  RollbackSessionDto,
  SavePointAvailabilityDto,
  SessionDto,
  SessionTreeNodeDto,
  StartFromSavePointDto,
} from '../../dtos/sessions.dto';
import { buildTmuxSessionName } from '../../utils/tmux-naming.util';
import { buildForkHelperEnv } from '../provider-launch-config/provider-launch-config.service';
import { ProviderRuntimePreparationService } from '../provider-runtime-preparation/provider-runtime-preparation.service';
import type { ProviderRuntimePlan } from '../provider-runtime-preparation/provider-runtime-preparation.types';
import {
  binaryNotFound,
  getLaunchAgentInProject,
  resolveSessionLaunchTarget,
  type SessionLaunchTarget,
} from '../session-runtime/launch-target';
import type { PreparedForkLaunch } from '../session-runtime/prepared-fork-launch';
import { SessionCoordinatorService } from '../session-coordinator.service';
import { toTreeNode, transcriptSize } from '../session-tree-node';
import { SessionsService } from '../sessions.service';
import {
  agentSessionRunning,
  providerSettingsChanged,
  runningSessionChanged,
  savePointNotOfSession,
  savePointsTeamMember,
  savePointsUnsupportedProvider,
  sessionBusy,
  sessionLineageRunning,
  sessionNotRunning,
  sessionNotRestorable,
  sessionOwnerChanged,
} from './conversation-copy.errors';

const logger = createLogger('ConversationCopyService');

export interface ForkProviderSupport {
  adapter: ProviderAdapter & SessionForkCapability;
  executable?: {
    providerBinPath: string;
    cliVersion: string;
    helperEnv: Readonly<Record<string, string>>;
  };
}

export interface ForkLaunchProvider {
  adapter: ForkProviderSupport['adapter'];
  providerBinPath: string;
  cliVersion?: string;
  helperEnv: Readonly<Record<string, string>>;
}

export interface ForkRequest
  extends Pick<StartFromSavePointDto, 'projectId' | 'replaceRunningSessionId'> {
  sourceId: string;
}

interface ForkSource extends ProviderSessionTranscript {
  id: string;
  providerNameAtLaunch: string | null;
  status: SessionDto['status'];
}

interface CopySettingsSnapshot {
  target: SessionLaunchTarget;
  fork: ForkLaunchProvider;
}

interface ForkSettingsSnapshot extends CopySettingsSnapshot {
  source: ForkSource;
}

interface TrackForkSnapshot extends ForkSettingsSnapshot {
  request: TrackForkRequest;
  trackId: string;
  main: { session: SessionDto; target: SessionLaunchTarget } | null;
}

export interface RollbackRequest extends RollbackSessionDto {
  sessionId: string;
  /** Checked after readiness and again in the commit transaction. */
  admit: () => void;
}

interface RollbackAdmission extends CopySettingsSnapshot {
  session: RestoreSourceRow;
  savePoint: ProviderSessionTranscript;
}

interface RollbackSnapshot extends RollbackAdmission {
  current: ProviderSessionTranscript | null;
}

/** A validated conversation copy that no session row binds yet. */
type CopiedConversation = { record: RollbackRecordCopy } & Pick<
  SessionSavePointCopy,
  'discardUnboundTranscript'
>;

interface PreparedRollback {
  plan: ProviderRuntimePlan;
  binding: ProviderSessionTranscript;
  tmuxSessionName: string;
  committedAt: string;
}

@Injectable()
export class ConversationCopyService {
  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: Pick<AgentProfileStorage, 'getAgentProfile'> &
      Pick<EpicStorage, 'getEpic'> &
      Pick<
        ProfileProviderConfigStorage,
        'getProfileProviderConfig' | 'listProfileProviderConfigsByProfile'
      > &
      Pick<ProjectStorage, 'getProject' | 'runInSyncTransaction'> &
      Pick<
        TransactionalStorage,
        | 'getAgentSync'
        | 'getProviderSync'
        | 'listProfileProviderConfigsByProfileSync'
        | 'bindTrackForkChildInTransaction'
      > &
      Pick<ProviderStorage, 'getProvider'> &
      Pick<AgentStorage, 'getAgent'> &
      WorkingFolderStorage &
      Pick<TrackStorage, 'isForkTrack'> &
      Pick<ProviderStorage, 'listProviderSettingsSources' | 'getProviderEnvForProject'>,
    private readonly sessions: SessionsService,
    private readonly sessionRows: SessionRowStore,
    private readonly coordinator: SessionCoordinatorService,
    private readonly adapters: ProviderAdapterFactory,
    private readonly transcripts: TranscriptPathValidator,
    private readonly teams: TeamsStore,
    private readonly gate: ProjectWriteGate,
    private readonly cliVersionProbe: ProviderCliVersionProbe,
    private readonly providerRuntimePreparation: ProviderRuntimePreparationService,
  ) {}

  async preflightFork(request: ForkRequest, agentId: string): Promise<ForkSettingsSnapshot> {
    const { sourceId, projectId, replaceRunningSessionId } = request;
    const source = this.requireForkSource(sourceId, agentId, replaceRunningSessionId);
    this.assertIdleForkSource(sourceId, source);
    const snapshot = await this.readForkSnapshot(source, agentId, projectId);
    await this.readableForkSource(source, snapshot.fork.adapter, snapshot.target.provider.name);
    return snapshot;
  }

  async beforeForkStop(request: ForkRequest, agentId: string): Promise<void> {
    const { sourceId, projectId, replaceRunningSessionId } = request;
    const source = this.requireForkSource(sourceId, agentId, replaceRunningSessionId);
    await this.readForkSnapshot(source, agentId, projectId);
  }

  /** Activity writes take no agent lock. Run this check synchronously before the stop step. */
  assertForkSourceIdle(request: ForkRequest, agentId: string): void {
    const { sourceId, replaceRunningSessionId } = request;
    const source = this.requireForkSource(sourceId, agentId, replaceRunningSessionId);
    this.assertIdleForkSource(sourceId, source);
  }

  assertNoRunningForkLineage(sourceId: string, replacementId: string | null): void {
    ConversationCopyService.assertNoRunningLineage(
      this.sessionRows,
      sourceId,
      replacementId,
      'fork',
    );
  }

  async afterForkStop(request: ForkRequest, agentId: string): Promise<ForkSettingsSnapshot> {
    if (this.sessionRows.getActiveSessionForAgent(agentId)) throw runningSessionChanged();
    const source = this.requireForkSource(request.sourceId, agentId);
    return this.readForkSnapshot(source, agentId, request.projectId);
  }

  async assertCopySettingsUnchanged({
    target,
  }: Pick<CopySettingsSnapshot, 'target'>): Promise<void> {
    let current: SessionLaunchTarget;
    try {
      const agent = await this.storage.getAgent(target.agent.id);
      if (agent.projectId !== target.project.id) throw providerSettingsChanged();
      current = await resolveSessionLaunchTarget(this.storage, agent);
    } catch (error) {
      if (
        error instanceof NotFoundError ||
        error instanceof ValidationError ||
        error instanceof AgentDisabledError
      ) {
        throw providerSettingsChanged();
      }
      throw error;
    }
    if (!isDeepStrictEqual(copySettings(current), copySettings(target)))
      throw providerSettingsChanged();
  }

  async prepareFork(
    snapshot: ForkSettingsSnapshot,
    admit: () => void,
  ): Promise<PreparedForkLaunch> {
    const { target, fork, source } = snapshot;
    const { agent, project, provider } = target;
    const sessionId = randomUUID();
    const startedAt = new Date().toISOString();
    const tmuxSessionName = buildTmuxSessionName(project.name, null, agent.id, sessionId);
    const { adapter } = fork;
    const inserted = await this.sessionRows.insertForkedSession({
      sessionId,
      parentSessionId: source.id,
      epicId: null,
      agentId: agent.id,
      tmuxSessionName,
      providerName: provider.name,
      now: startedAt,
      admit,
    });
    if (inserted.outcome === 'lineageRunning') throw sessionLineageRunning(inserted.running);

    try {
      // The transcript can change while provider readiness is being checked.
      const savePoint = await this.readableForkSource(
        { providerSessionId: source.providerSessionId, transcriptPath: source.transcriptPath },
        adapter,
        provider.name,
      );
      admit();
      const plan = await this.createForkPlan(snapshot, savePoint, sessionId, tmuxSessionName, () =>
        this.admitProviderCopy(snapshot, admit),
      );
      try {
        if (!plan.fork)
          throw new ValidationError('Provider runtime plan is missing the fork binding');
        const prefix = await this.sessionRows.usage?.readBaseline({
          providerName: provider.name,
          ...plan.fork,
        });
        const bound = await this.sessionRows.bindForkTranscript({
          prefix,
          configuredModel: plan.configuredModel,
          configuredEffort: plan.configuredEffort,
          ...plan.fork,
          sessionId,
          updatedAt: startedAt,
          admit,
        });
        if (!bound) throw new NotFoundError('Session', sessionId);
      } catch (error) {
        await this.discardUnboundTranscript(plan, sessionId);
        throw error;
      }
      await plan.commitBoundTranscript?.();
      return {
        sessionId,
        tmuxSessionName,
        startedAt,
        agent,
        project,
        provider,
        adapter,
        plan: plan as PreparedForkLaunch['plan'],
      };
    } catch (error) {
      this.sessionRows.markLaunchFailed(sessionId, new Date().toISOString());
      throw error;
    }
  }

  async preflightTrackFork({ projectId, sourceSessionId, expectedAgentId }: TrackForkSource) {
    const session = await this.sessions.validateSessionInProject(sourceSessionId, projectId);
    if (session.agentId !== expectedAgentId) throw sessionOwnerChanged();
    this.assertLiveSource(session, expectedAgentId);
    if (this.storage.getAgentSync(expectedAgentId).trackId) throw sessionOwnerChanged();
    const source = this.requireForkSource(sourceSessionId, expectedAgentId, sourceSessionId);
    if (!(await this.sessions.hasLiveTerminal(session))) throw sessionNotRunning();
    const { target, fork } = await this.readForkSnapshot(
      source,
      expectedAgentId,
      projectId,
      'new-track',
    );
    if (target.agent.trackId) throw sessionOwnerChanged();
    this.assertTrackSupport(target, fork);
    if (
      !(await resolveExecutableEntry(
        fork.providerBinPath,
        fork.helperEnv.PATH,
        target.project.rootPath,
      ))
    ) {
      throw binaryNotFound(target.provider, fork.providerBinPath);
    }
    await this.readableForkSource(source, fork.adapter, target.provider.name);
    this.assertLiveSource(session, expectedAgentId);
    return { session, target, source };
  }

  private assertTrackSupport(
    target: SessionLaunchTarget,
    { adapter, cliVersion }: ForkLaunchProvider,
  ): void {
    const policy = requireTrackLaunch(adapter, parseProfileOptions(target.options));
    assertTrackMcpVersion(policy, cliVersion);
    if (!adapter.buildForkResumeArgs) {
      throw new ValidationError(
        'The provider or profile cannot launch an independent track fork.',
        { code: 'TRACK_FORK_UNSUPPORTED' },
      );
    }
    assertLaunchEnvAccepted(adapter, { ...target.providerEnv, ...target.configEnv });
  }

  private assertLiveSource(session: SessionDto, agentId: string): void {
    const current = this.sessionRows.getSession(session.id);
    assertRunningIdle(current, agentId);
    if (current.busySince !== session.busySince) throw sessionBusy();
    if (
      this.sessionRows.getActiveSessionForAgent(agentId)?.id !== session.id ||
      this.sessionRows.getSessionTreeRow(session.id)?.kind !== 'session' ||
      current.tmuxSessionId !== session.tmuxSessionId ||
      current.providerSessionId !== session.providerSessionId ||
      current.transcriptPath !== session.transcriptPath ||
      current.providerNameAtLaunch !== session.providerNameAtLaunch
    )
      throw runningSessionChanged();
  }

  async checkTrackFork(
    request: TrackForkRequest,
    trackId: string,
    copiedAgentId: string,
    childSessionId: string | null,
  ): Promise<TrackForkSnapshot | { replay: SessionDto }> {
    const { projectId } = request;
    const agent = await this.storage.getAgent(copiedAgentId).catch((error) => {
      if (!(error instanceof NotFoundError)) throw error;
      return null;
    });
    if (!agent || agent.projectId !== projectId || agent.trackId !== trackId || agent.disabled)
      throw invalidTrackTarget();
    const child = childSessionId ? this.sessionRows.getSession(childSessionId) : null;
    if (childSessionId && !child)
      throw new ConflictError('The original child session was removed.', {
        code: 'TRACK_FORK_CHILD_MISSING',
      });
    if (child && child.agentId !== agent.id) throw sessionOwnerChanged();
    if (child && child.status !== 'failed') return { replay: child };
    if (this.sessionRows.getActiveSessionForAgent(agent.id)) throw agentSessionRunning(false);
    const main = child ? null : await this.preflightTrackFork(request);
    const source = main ? main.source : this.requireForkSource(child!.id, agent.id);
    const { target, fork } = await this.readForkSnapshot(source, agent.id, projectId);
    if (target.forkTrackId !== trackId) throw invalidTrackTarget();
    if (
      main &&
      !isDeepStrictEqual(
        copySettings({ ...main.target, project: target.project, forkTrackId: trackId }),
        copySettings(target),
      )
    ) {
      throw providerSettingsChanged();
    }
    this.assertTrackSupport(target, fork);
    return { request, trackId, target, fork, source, main };
  }

  /** Settings and team membership can change outside the agent lifecycle locks. */
  private assertTrackSettings(target: SessionLaunchTarget): void {
    const agent = this.storage.getAgentSync(target.agent.id);
    if (
      agent.disabled ||
      agent.trackId !== target.agent.trackId ||
      agent.projectId !== target.project.id
    )
      throw sessionOwnerChanged();
    const config = pickAgentProviderConfig(
      this.storage.listProfileProviderConfigsByProfileSync(agent.profileId),
      agent.providerConfigId,
    );
    if (!config) throw providerSettingsChanged();
    const provider = this.storage.getProviderSync(config.providerId);
    const current = copySettings({
      ...target,
      agent,
      provider,
      configId: config.id,
      options: config.options,
      configEnv: config.env,
      configModel: config.model,
      configEffort: config.effort,
      providerEnv: this.storage.getProviderEnvForProject(provider.id, agent.projectId),
    });
    if (!isDeepStrictEqual(current, copySettings(target))) throw providerSettingsChanged();
    if (isMemberOnly(this.teams.listTeamsByAgentSync(agent.id), agent.id, agent.projectId))
      throw savePointsTeamMember();
  }

  async prepareTrackFork(
    snapshot: TrackForkSnapshot,
    admit: () => void,
  ): Promise<PreparedForkLaunch> {
    const { main, request, trackId, target, fork, source } = snapshot;
    const { agent, project, provider } = target;
    const { adapter } = fork;
    const sessionId = main ? randomUUID() : source.id;
    const tmuxSessionName = buildTmuxSessionName(project.name, null, agent.id, sessionId);
    const check = () => {
      admit();
      if (main) {
        this.assertLiveSource(main.session, request.expectedAgentId);
        this.assertTrackSettings(main.target);
      }
      this.assertTrackSettings(target);
      if (this.sessionRows.getActiveSessionForAgent(agent.id)) throw agentSessionRunning(false);
    };
    const recheck = async () => {
      await this.assertCopySettingsUnchanged(snapshot);
      if (main) {
        await this.assertCopySettingsUnchanged(main);
        if (!(await this.sessions.hasLiveTerminal(main.session))) throw sessionNotRunning();
      }
      check();
    };
    const binding = await this.readableForkSource(
      { providerSessionId: source.providerSessionId, transcriptPath: source.transcriptPath },
      adapter,
      provider.name,
    );
    // A retry resumes the child's own file, so its earlier run ends before the file can grow.
    if (!main) {
      await this.sessionRows.usage?.finishBeforeReuse(source.id, {
        providerName: provider.name,
        transcriptPath: source.transcriptPath,
        providerSessionId: source.providerSessionId,
      });
    }
    const plan = await this.createForkPlan(snapshot, binding, sessionId, tmuxSessionName, recheck, {
      sourceProjectPath: main?.target.project.rootPath,
      resumeBoundFork: !main,
    });
    const startedAt = new Date().toISOString();
    try {
      const copy = plan.fork;
      if (
        !copy?.providerSessionId ||
        !copy.transcriptPath ||
        (main && copy.providerSessionId === binding.providerSessionId)
      ) {
        throw new ValidationError('Provider returned no independent fork binding.');
      }
      const prefix = await this.sessionRows.usage?.readBaseline({
        providerName: provider.name,
        ...copy,
      });
      await recheck();
      await this.storage.runInSyncTransaction(() => {
        check();
        if (
          !this.sessionRows.startTrackForkInTransaction({
            prefix,
            configuredModel: plan.configuredModel,
            configuredEffort: plan.configuredEffort,
            ...request,
            ...copy,
            trackId,
            checkoutPath: project.rootPath,
            agentId: agent.id,
            sessionId,
            providerName: provider.name,
            tmuxSessionName,
            now: startedAt,
            retry: !main,
          })
        )
          throw invalidTrackTarget();
        if (main) this.storage.bindTrackForkChildInTransaction(trackId, sessionId);
      });
    } catch (error) {
      if (main) await this.discardUnboundTranscript(plan, sessionId);
      throw error;
    }
    await plan.commitBoundTranscript?.();
    return {
      sessionId,
      tmuxSessionName,
      startedAt,
      agent,
      project,
      provider,
      adapter,
      plan: plan as PreparedForkLaunch['plan'],
    };
  }

  async preflightRollback(request: RollbackRequest): Promise<RollbackSnapshot> {
    const checked = await this.checkRollback(request);
    return this.readRollbackTranscripts(checked, request.keepCurrent);
  }

  async beforeRollbackStop(request: RollbackRequest, ownerId: string): Promise<void> {
    await this.checkRollback(request, ownerId);
  }

  assertNoRunningRollbackLineage(sessionId: string, replacementId: string | null): void {
    ConversationCopyService.assertNoRunningLineage(
      this.sessionRows,
      sessionId,
      replacementId,
      'rollback',
    );
  }

  async afterRollbackStop(request: RollbackRequest, ownerId: string): Promise<RollbackSnapshot> {
    const checked = await this.checkRollback(request, ownerId, 'afterStop');
    return this.readRollbackTranscripts(checked, request.keepCurrent);
  }

  async prepareRollback(snapshot: RollbackSnapshot, admit: () => void): Promise<PreparedRollback> {
    const { session, target, savePoint, current } = snapshot;
    const { agent, project } = target;
    const tmuxSessionName = buildTmuxSessionName(
      project.name,
      session.epic_id,
      agent.id,
      session.id,
    );
    await this.sessionRows.usage?.finishBeforeReuse(session.id, {
      providerName: target.provider.name,
      transcriptPath: session.transcript_path,
      providerSessionId: session.provider_session_id,
    });
    // A Devin runtime copy replaces the export the record copy reads.
    const recordCopy = current ? await this.copyCurrentConversation(current, snapshot) : null;
    let plan: ProviderRuntimePlan | undefined;
    let binding: ProviderSessionTranscript;
    let committedAt: string;
    try {
      plan = await this.createForkPlan(
        snapshot,
        savePoint,
        session.id,
        tmuxSessionName,
        // Without a record, planning can await before the first provider write.
        recordCopy ? undefined : () => this.admitProviderCopy(snapshot, admit),
      );
      if (!plan.fork)
        throw new ValidationError('Provider runtime plan is missing the fork binding');
      binding = plan.fork;
      const prefix = await this.sessionRows.usage?.readBaseline({
        providerName: target.provider.name,
        ...binding,
      });
      committedAt = new Date().toISOString();
      const commit = await this.sessionRows.commitRollback({
        prefix,
        configuredModel: plan.configuredModel,
        configuredEffort: plan.configuredEffort,
        ...binding,
        sessionId: session.id,
        ownerId: agent.id,
        tmuxSessionName,
        now: committedAt,
        record: recordCopy?.record ?? null,
        admit,
      });
      if (commit.outcome === 'lineageRunning') throw sessionLineageRunning(commit.running);
      if (commit.outcome === 'invalidState') throw sessionNotRestorable();
    } catch (error) {
      if (plan) await this.discardUnboundTranscript(plan, session.id);
      if (recordCopy) await this.discardUnboundTranscript(recordCopy, session.id);
      throw error;
    }
    try {
      await plan.commitBoundTranscript?.();
    } catch (error) {
      logger.warn(
        { error, sessionId: session.id },
        'Failed to finalize the bound rollback transcript',
      );
    }
    return { plan, binding, tmuxSessionName, committedAt };
  }

  private async checkRollback(
    request: RollbackRequest,
    ownerId?: string,
    phase?: 'afterStop',
  ): Promise<RollbackAdmission> {
    const session = this.sessionRows.getRestoreSourceRow(request.sessionId);
    if (!session || session.kind !== 'session')
      throw new NotFoundError('Session', request.sessionId);
    for (const owner of [request.expectedAgentId, ownerId]) {
      if (owner !== undefined && session.agent_id !== owner) throw sessionOwnerChanged();
    }
    const agent = await getLaunchAgentInProject(this.storage, session.agent_id, request.projectId);
    const savePoint = this.sessionRows.getRestoreSourceRow(request.savePointId);
    if (
      savePoint?.kind !== 'save_point' ||
      savePoint.parent_session_id !== session.id ||
      savePoint.agent_id !== session.agent_id
    ) {
      throw savePointNotOfSession();
    }
    if (!savePoint.provider_session_id || !savePoint.transcript_path) {
      throw new ConflictError('Save point has no provider session ID', {
        code: 'NO_PROVIDER_SESSION_ID',
      });
    }
    if (phase === 'afterStop') {
      this.assertRollbackStopped(session, request.replaceRunningSessionId !== undefined);
      this.assertNoRunningRollbackLineage(session.id, null);
    }
    const epicId = session.epic_id;
    const target = await resolveSessionLaunchTarget(this.storage, agent, {
      readEpic: epicId ? () => this.storage.getEpic(epicId).catch(() => null) : undefined,
      checkProvider: ({ name }) => {
        ConversationCopyService.assertProviderMatch(
          session.provider_name_at_launch,
          name,
          'rollback',
        );
        ConversationCopyService.assertProviderMatch(
          savePoint.provider_name_at_launch,
          name,
          'rollback',
        );
      },
    });
    const fork = await this.requireForkSupport(target);
    await this.assertTeamEligibility(agent.id, request.projectId);
    return {
      session,
      target,
      fork,
      savePoint: {
        providerSessionId: savePoint.provider_session_id,
        transcriptPath: savePoint.transcript_path,
      },
    };
  }

  private assertRollbackStopped(session: RestoreSourceRow, replacing: boolean): void {
    if (session.status !== 'stopped' && session.status !== 'failed') {
      if (session.status === 'running' && replacing) throw runningSessionChanged();
      throw sessionNotRestorable();
    }
    if (this.sessionRows.getActiveSessionForAgent(session.agent_id)) {
      throw agentSessionRunning(replacing);
    }
  }

  private async readRollbackTranscripts(
    checked: RollbackAdmission,
    keepCurrent: boolean,
  ): Promise<RollbackSnapshot> {
    const { session, target, fork } = checked;
    const providerName = target.provider.name;
    const savePoint = await this.readableForkSource(checked.savePoint, fork.adapter, providerName);
    const current =
      keepCurrent && session.provider_session_id && session.transcript_path
        ? {
            providerSessionId: session.provider_session_id,
            transcriptPath: await this.readableTranscript(session.transcript_path, providerName),
          }
        : null;
    return { ...checked, savePoint, current };
  }

  private async copyCurrentConversation(
    current: ProviderSessionTranscript,
    { session, target, fork }: RollbackSnapshot,
  ): Promise<CopiedConversation> {
    const { provider, project, providerEnv, configEnv } = target;
    return this.copyConversation(
      fork.adapter,
      {
        ...current,
        projectId: project.id,
        projectPath: project.rootPath,
        providerBinPath: fork.providerBinPath,
        // Replacing the record keeps its old provider files, which are named after the copy ID.
        sessionId: randomUUID(),
        cliVersion: fork.cliVersion,
        env: { ...providerEnv, ...configEnv },
        helperEnv: fork.helperEnv,
      },
      provider.name,
      session.id,
    );
  }

  /**
   * Copies the conversation, then validates and sizes the copied transcript. A failure in those
   * checks discards the copy; a caller whose later step fails discards it too.
   */
  private async copyConversation(
    adapter: ForkProviderSupport['adapter'],
    input: CreateSessionSavePointInput,
    providerName: string,
    sessionId: string,
  ): Promise<CopiedConversation> {
    const copy = await adapter.createSavePoint(input);
    try {
      const transcriptPath = await this.readableTranscript(copy.transcriptPath, providerName);
      const sizeBytes =
        getTranscriptSourceKind(providerName) === 'file'
          ? await transcriptSize(transcriptPath)
          : null;
      return {
        record: { providerSessionId: copy.providerSessionId, transcriptPath, sizeBytes },
        discardUnboundTranscript: copy.discardUnboundTranscript,
      };
    } catch (error) {
      await this.discardUnboundTranscript(copy, sessionId);
      throw error;
    }
  }

  private createForkPlan(
    { target, fork }: CopySettingsSnapshot,
    savePoint: ProviderSessionTranscript,
    sessionId: string,
    tmuxSessionName: string,
    admitCopy?: () => Promise<void>,
    track?: { sourceProjectPath?: string; resumeBoundFork: boolean },
  ): Promise<ProviderRuntimePlan> {
    const { agent, project, provider, providerEnv, configEnv } = target;
    return this.providerRuntimePreparation.createPlan({
      mode: 'fork',
      ...track,
      adapter: fork.adapter,
      savePoint,
      cliVersion: fork.cliVersion,
      helperEnv: fork.helperEnv,
      provider,
      providerBinPath: fork.providerBinPath,
      providerEnv,
      admitCopy,
      projectId: project.id,
      projectName: project.name,
      projectRootPath: project.rootPath,
      ...(target.forkTrackId && { forkTrackId: target.forkTrackId }),
      agentId: agent.id,
      agentModelOverride: agent.modelOverride,
      agentEffortOverride: agent.effortOverride,
      configModel: target.configModel,
      configEffort: target.configEffort,
      profileOptions: target.options,
      configEnv,
      sessionId,
      tmuxSessionName,
    });
  }

  private async admitProviderCopy(
    snapshot: CopySettingsSnapshot,
    admit: () => void,
  ): Promise<void> {
    await this.assertCopySettingsUnchanged(snapshot);
    admit();
  }

  private async readForkSnapshot(
    source: ForkSource,
    agentId: string,
    projectId: string,
    destination: 'local' | 'new-track' = 'local',
  ): Promise<ForkSettingsSnapshot> {
    const agent = await getLaunchAgentInProject(this.storage, agentId, projectId);
    const target = await resolveSessionLaunchTarget(this.storage, agent, {
      checkProvider: ({ name }) => {
        ConversationCopyService.assertProviderMatch(source.providerNameAtLaunch, name, 'fork');
      },
    });
    const fork = await this.requireForkSupport(target, destination);
    await this.assertTeamEligibility(agentId, projectId);
    return { source, target, fork };
  }

  private requireForkSource(sourceId: string, agentId: string, replacementId?: string): ForkSource {
    const source = this.sessionRows.getSessionTreeRow(sourceId);
    if (!source || source.agentId !== agentId) throw new NotFoundError('Session', sourceId);
    const replacedSource = source.status === 'running' && sourceId === replacementId;
    if (!replacedSource && source.status !== 'stopped' && source.status !== 'failed') {
      throw new ConflictError('The source session must be stopped or failed', {
        code: 'INVALID_SESSION_STATE',
      });
    }
    if (!source.providerSessionId || !source.transcriptPath) {
      throw new ConflictError('The source session has no provider session ID or transcript', {
        code: 'NO_PROVIDER_SESSION_ID',
      });
    }
    return {
      id: source.id,
      providerSessionId: source.providerSessionId,
      transcriptPath: source.transcriptPath,
      providerNameAtLaunch: source.providerNameAtLaunch,
      status: source.status,
    };
  }

  private assertIdleForkSource(sourceId: string, source: ForkSource): void {
    if (
      source.status === 'running' &&
      this.sessionRows.getSession(sourceId)?.activityState === 'busy'
    ) {
      throw sessionBusy();
    }
  }

  async createSavePoint(sessionId: string, projectId: string): Promise<SessionTreeNodeDto> {
    const { agentId } = this.sessions.requireSessionWithAgent(sessionId);
    return this.coordinator.withAgentLock(agentId, async () => {
      const source = await this.sessions.validateSessionInProject(sessionId, projectId);
      assertRunningIdle(source, agentId);
      if (!source.providerSessionId || !source.transcriptPath) {
        throw new ConflictError('The session has no provider session ID or transcript', {
          code: 'NO_PROVIDER_SESSION_ID',
        });
      }

      const providerName = source.providerNameAtLaunch?.toLowerCase();
      if (!providerName) throw savePointsUnsupportedProvider();
      const agent = await getLaunchAgentInProject(this.storage, agentId, projectId);
      const project = await this.storage.getProject(projectId);
      const projectPath = await resolveAgentWorkingFolder(this.storage, project, agent.trackId);
      const { providerBinPath: configuredBinPath, env } = await this.resolveSourceProvider(
        agent,
        projectId,
        providerName,
      );
      const support = await this.getForkSupport(providerName, configuredBinPath, env, projectPath);
      if (!support) throw savePointsUnsupportedProvider();
      await this.assertTeamEligibility(agentId, projectId);
      const { adapter, providerBinPath, cliVersion, helperEnv } = this.resolveForkExecutable(
        support,
        configuredBinPath,
        env,
        () => new ValidationError('The session provider binary is unavailable'),
      );
      const transcriptPath = await this.readableTranscript(source.transcriptPath, providerName);
      // Activity can change independently of the lifecycle lock during the transcript check.
      const current = this.sessionRows.getSession(sessionId);
      assertRunningIdle(current, agentId);
      // The provider may write a transcript before the session row is inserted.
      this.gate.assertWritable(projectId);
      const id = randomUUID();
      const copy = await this.copyConversation(
        adapter,
        {
          providerSessionId: source.providerSessionId,
          transcriptPath,
          projectId,
          projectPath,
          providerBinPath,
          sessionId: id,
          cliVersion,
          env,
          helperEnv,
        },
        providerName,
        id,
      );
      try {
        const outcome = await this.sessionRows.insertSavePoint({
          ...copy.record,
          sessionId: id,
          sourceSessionId: sessionId,
          sourceBusySince: current.busySince ?? null,
          now: new Date().toISOString(),
          admit: () => this.gate.assertWritable(projectId),
        });
        if (outcome === 'busy') throw sessionBusy();
        if (outcome === 'notRunning') throw sessionNotRunning();
      } catch (error) {
        await this.discardUnboundTranscript(copy, id);
        throw error;
      }

      const row = this.sessionRows.getSessionTreeRow(id);
      if (!row) throw new NotFoundError('Session', id);
      return toTreeNode(row);
    });
  }

  async discardUnboundTranscript(
    copy: Pick<SessionSavePointCopy, 'discardUnboundTranscript'>,
    sessionId: string,
  ): Promise<void> {
    try {
      await copy.discardUnboundTranscript?.();
    } catch (error) {
      logger.warn({ error, sessionId }, 'Failed to discard an unbound conversation copy');
    }
  }

  async assertTeamEligibility(agentId: string, projectId: string): Promise<void> {
    if (await this.isTeamMember(agentId, projectId)) throw savePointsTeamMember();
  }

  private async isTeamMember(agentId: string, projectId: string): Promise<boolean> {
    return isMemberOnly(await this.teams.listTeamsByAgent(agentId), agentId, projectId);
  }

  async getAvailability(agent: Agent, projectId: string): Promise<SavePointAvailabilityDto> {
    if (await this.isTeamMember(agent.id, projectId)) {
      return { available: false, reason: 'TEAM_MEMBER' };
    }
    const config = await this.getCurrentProviderConfig(agent);
    const provider = config ? await this.storage.getProvider(config.providerId) : null;
    const project = await this.storage.getProject(projectId);
    let projectPath: string;
    try {
      projectPath = await resolveAgentWorkingFolder(this.storage, project, agent.trackId);
    } catch (error) {
      if (error instanceof TrackWorkingFolderError) return { available: false, reason: error.code };
      throw error;
    }
    const support = provider
      ? await this.getForkSupport(
          provider.name,
          provider.binPath,
          { ...this.storage.getProviderEnvForProject(provider.id, projectId), ...config?.env },
          projectPath,
        ).catch(() => null)
      : null;
    if (!support) {
      return { available: false, reason: 'PROVIDER_UNSUPPORTED' };
    }
    return { available: true };
  }

  async getForkSupport(
    providerName: string,
    binPath: string | null,
    env: Readonly<Record<string, string>>,
    projectPath: string,
    trackOptions?: string | null,
  ): Promise<ForkProviderSupport | null> {
    if (!this.adapters.isSupported(providerName)) return null;
    const adapter = this.adapters.getAdapter(providerName);
    if (!isSessionForkCapable(adapter)) return null;
    if (!adapter.requiresCliVersion && !adapter.supportsForkForVersion) return { adapter };
    if (!binPath) return null;

    // Reject a directory selector before even starting the provider version probe.
    if (trackOptions) requireTrackLaunch(adapter, parseProfileOptions(trackOptions));
    const helperEnv = buildForkHelperEnv(adapter, env);
    const executable = await this.cliVersionProbe.probeForFork(
      providerName.toLowerCase(),
      binPath,
      helperEnv,
      projectPath,
    );
    if (!executable || adapter.supportsForkForVersion?.(executable.cliVersion) === false) {
      return null;
    }
    return { adapter, executable: { ...executable, helperEnv } };
  }

  async requireForkSupport(
    {
      provider,
      project,
      configEnv,
      providerEnv,
      options,
      forkTrackId,
    }: Pick<
      SessionLaunchTarget,
      'provider' | 'project' | 'configEnv' | 'providerEnv' | 'forkTrackId'
    > &
      Partial<Pick<SessionLaunchTarget, 'options'>>,
    destination: 'local' | 'new-track' = 'local',
  ): Promise<ForkLaunchProvider> {
    const env = { ...providerEnv, ...configEnv };
    const support = await this.getForkSupport(
      provider.name,
      provider.binPath,
      env,
      project.rootPath,
      forkTrackId || destination === 'new-track' ? options : undefined,
    );
    if (!support) throw savePointsUnsupportedProvider();
    const fork = this.resolveForkExecutable(
      support,
      provider.binPath,
      env,
      () =>
        new ValidationError(
          `Provider ${provider.name} is missing a binary path. Set the path before launching sessions.`,
          { providerId: provider.id, providerName: provider.name },
        ),
    );
    if (isAbsolute(fork.providerBinPath)) return fork;

    // The readiness check, the copy and the resume look a bare name up on different PATHs. They
    // all use the entry that the copy helper runs, so they check, copy and resume one CLI.
    const entry = await resolveExecutableEntry(
      fork.providerBinPath,
      fork.helperEnv.PATH,
      project.rootPath,
    );
    if (!entry) throw binaryNotFound(provider, fork.providerBinPath);
    return { ...fork, providerBinPath: entry };
  }

  private resolveForkExecutable(
    { adapter, executable }: ForkProviderSupport,
    binPath: string | null,
    env: Readonly<Record<string, string>>,
    missingBinary: () => ValidationError,
  ): ForkLaunchProvider {
    const providerBinPath = executable?.providerBinPath ?? binPath;
    if (!providerBinPath) throw missingBinary();
    return {
      adapter,
      providerBinPath,
      cliVersion: executable?.cliVersion,
      helperEnv: executable?.helperEnv ?? buildForkHelperEnv(adapter, env),
    };
  }

  static assertProviderMatch(
    launchProvider: string | null,
    currentProvider: string,
    operation: 'fork' | 'rollback' | 'restore',
  ): void {
    const fork = operation === 'fork';
    if (!launchProvider && !fork) return;
    if (launchProvider?.toLowerCase() !== currentProvider.toLowerCase()) {
      const message = fork
        ? 'Current provider differs from the source session provider'
        : 'Current provider differs from launch-time provider';
      throw new ConflictError(message, { code: 'PROVIDER_MISMATCH' });
    }
  }

  static assertNoRunningLineage(
    sessionRows: Pick<SessionRowStore, 'findRunningForkLineage' | 'findRunningLineage'>,
    sourceId: string,
    replacementId: string | null,
    operation: 'fork' | 'rollback' | 'restore',
  ): void {
    const running =
      operation === 'fork'
        ? sessionRows.findRunningForkLineage(sourceId, replacementId)
        : sessionRows.findRunningLineage(sourceId, replacementId);
    if (running) throw sessionLineageRunning(running);
  }

  private async getCurrentProviderConfig(agent: Agent) {
    const configs = await this.storage.listProfileProviderConfigsByProfile(agent.profileId);
    return pickAgentProviderConfig(configs, agent.providerConfigId);
  }

  private async resolveSourceProvider(agent: Agent, projectId: string, providerName: string) {
    const config = await this.getCurrentProviderConfig(agent);
    let provider = config ? await this.storage.getProvider(config.providerId) : null;
    const matches = provider?.name.toLowerCase() === providerName;
    if (!matches) {
      const historical = this.storage
        .listProviderSettingsSources()
        .find(({ name }) => name.toLowerCase() === providerName);
      provider = historical ? await this.storage.getProvider(historical.id) : null;
    }
    return {
      providerBinPath: provider?.binPath ?? null,
      env: {
        ...(provider && this.storage.getProviderEnvForProject(provider.id, projectId)),
        ...(matches ? config?.env : null),
      },
    };
  }

  /** ID-based forks can read the conversation after its provider store moves. */
  async readableForkSource<T extends { transcriptPath: string }>(
    source: T,
    adapter: Pick<SessionForkCapability, 'forkReadsSavePointTranscript'>,
    providerName: string,
  ): Promise<T> {
    if (!adapter.forkReadsSavePointTranscript) return source;
    const transcriptPath = await this.readableTranscript(source.transcriptPath, providerName);
    return { ...source, transcriptPath };
  }

  /** The validated real path. */
  async readableTranscript(transcriptPath: string, providerName: string): Promise<string> {
    try {
      const file = await this.transcripts.validateForRead(transcriptPath, providerName);
      await access(file, constants.R_OK);
      return file;
    } catch {
      throw new ValidationError(
        'The session transcript is missing, unreadable, or outside provider roots',
      );
    }
  }
}

function isMemberOnly(
  teams: ReturnType<TeamsStore['listTeamsByAgentSync']>,
  agentId: string,
  projectId: string,
): boolean {
  const projectTeams = teams.filter((team) => team.projectId === projectId);
  return projectTeams.length > 0 && !projectTeams.some((team) => team.teamLeadAgentId === agentId);
}

function invalidTrackTarget() {
  return new ConflictError('The original copied agent is unavailable.', {
    code: 'TRACK_FORK_TARGET_INVALID',
  });
}

function copySettings(target: SessionLaunchTarget) {
  const {
    agent,
    project,
    provider,
    configId,
    configEnv,
    providerEnv,
    options,
    configModel,
    configEffort,
  } = target;
  // Readiness can update the provider's MCP status and timestamps during its own check.
  return {
    agent: {
      projectId: agent.projectId,
      profileId: agent.profileId,
      providerConfigId: agent.providerConfigId,
      modelOverride: agent.modelOverride,
      effortOverride: agent.effortOverride,
    },
    forkTrackId: target.forkTrackId,
    project: { name: project.name, rootPath: project.rootPath },
    provider: {
      id: provider.id,
      name: provider.name,
      binPath: provider.binPath,
      env: provider.env,
      autoCompactThreshold: provider.autoCompactThreshold,
      claudeLaunchSettingsJson: provider.claudeLaunchSettingsJson,
    },
    configId,
    configEnv,
    providerEnv,
    options,
    configModel,
    configEffort,
  };
}

function assertRunningIdle(
  session: SessionDto | null,
  agentId: string,
): asserts session is SessionDto {
  if (session?.agentId !== agentId || session.status !== 'running') throw sessionNotRunning();
  if (session.activityState === 'busy') throw sessionBusy();
}
