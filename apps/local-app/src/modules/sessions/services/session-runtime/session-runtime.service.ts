import { Injectable } from '@nestjs/common';
import { SessionLaunchPipeline } from './session-launch-pipeline.service';
import { SessionRestorePipeline } from './session-restore-pipeline.service';
import {
  SessionProviderReadinessService,
  type SessionRestartProof,
} from './session-provider-readiness.service';
import type {
  LaunchSessionDto,
  RestoreSessionDto,
  RollbackSessionDto,
  SessionDetailDto,
  SessionDto,
  StartFromSavePointDto,
} from '../../dtos/sessions.dto';
import type { TrackForkRequest, TrackForkSource } from '../../../storage/models/domain.models';
import { ProjectWriteGate } from '../../../storage/write-gate/project-write-gate';
import { SessionsService } from '../sessions.service';
import { SessionCoordinatorService } from '../session-coordinator.service';
import { ConversationCopyService } from '../conversation-copy/conversation-copy.service';
import { NotFoundError } from '../../../../common/errors/error-types';
import {
  expectedReplacement,
  sessionOwnerChanged,
} from '../conversation-copy/conversation-copy.errors';

export type RestoreOptions = Pick<
  RestoreSessionDto,
  'replaceRunningSessionId' | 'targetAgentId' | 'switchToProviderConfigId'
>;

/** Every launch and restore, including automatic ones, enters here. */
@Injectable()
export class SessionRuntime {
  constructor(
    private readonly launchPipeline: SessionLaunchPipeline,
    private readonly restorePipeline: SessionRestorePipeline,
    private readonly gate: ProjectWriteGate,
    private readonly sessions: SessionsService,
    private readonly coordinator: SessionCoordinatorService,
    private readonly conversationCopy: ConversationCopyService,
    private readonly providerReadiness: SessionProviderReadinessService,
  ) {}

  private assertLaunchAllowed(projectId: string): void {
    this.gate.assertNotDeleting(projectId);
    this.gate.assertWritable(projectId);
  }

  async launch(
    data: LaunchSessionDto,
    restartProof?: SessionRestartProof,
  ): Promise<SessionDetailDto> {
    // Reject immediately even if deletion already holds this agent's lock.
    this.gate.assertNotDeleting(data.projectId);
    const admit = () => this.assertLaunchAllowed(data.projectId);
    return this.launchPipeline.launch(data, admit, restartProof);
  }

  /** Refuses with the launch's own provider error; a restart calls it before it terminates. */
  async verifyAgentProvider(
    agentId: string,
    projectId: string,
  ): Promise<SessionRestartProof | undefined> {
    // Admit before a possible MCP repair.
    this.assertLaunchAllowed(projectId);
    return this.providerReadiness.verifyAgentProvider(agentId, projectId);
  }

  async assertTrackForkSource(source: TrackForkSource): Promise<void> {
    this.assertLaunchAllowed(source.projectId);
    await this.conversationCopy.preflightTrackFork(source);
  }

  /** The caller holds the project track queue. No replacement or stop is part of this launch. */
  launchTrackFork(
    request: TrackForkRequest,
    trackId: string,
    copiedAgentId: string,
    childSessionId: string | null,
  ): Promise<SessionDto> {
    const admit = () => this.assertLaunchAllowed(request.projectId);
    admit();
    return this.coordinator.withAgentLocks([request.expectedAgentId, copiedAgentId], async () => {
      admit();
      const checked = await this.conversationCopy.checkTrackFork(
        request,
        trackId,
        copiedAgentId,
        childSessionId,
      );
      if ('replay' in checked) return this.sessions.reconcileForkChild(checked.replay, admit);
      admit();
      await this.providerReadiness.verifyCopyProvider(checked);
      const prepared = await this.conversationCopy.prepareTrackFork(checked, admit);
      return this.launchPipeline.launchPreparedFork(prepared);
    });
  }

  async startFromSavePoint(
    savePointId: string,
    request: StartFromSavePointDto,
  ): Promise<SessionDetailDto> {
    const { projectId, replaceRunningSessionId, expectedAgentId } = request;
    const admit = () => this.assertLaunchAllowed(projectId);
    // Admit before provider and MCP preflight.
    admit();
    const { agentId } = await this.sessions.validateSessionInProject(savePointId, projectId);
    if (expectedAgentId !== undefined && agentId !== expectedAgentId) throw sessionOwnerChanged();
    const forkRequest = { ...request, sourceId: savePointId };
    const preflight = await this.conversationCopy.preflightFork(forkRequest, agentId);
    this.getReplacement(agentId, replaceRunningSessionId);
    await this.providerReadiness.verifyCopyProvider(preflight);

    // One hold of the lock covers the owner check, the stop and the fork: the source cannot move
    // to another agent in between, and a source that moved before stops nothing.
    return this.coordinator.withAgentLock(agentId, async () => {
      this.assertOwner(savePointId, agentId);
      await this.conversationCopy.beforeForkStop(forkRequest, agentId);
      this.conversationCopy.assertForkSourceIdle(forkRequest, agentId);
      await this.stopReplacementUnderLock(agentId, projectId, replaceRunningSessionId, (replaced) =>
        this.conversationCopy.assertNoRunningForkLineage(savePointId, replaced),
      );
      admit();
      const snapshot = await this.conversationCopy.afterForkStop(forkRequest, agentId);
      await this.providerReadiness.verifyCopyProvider(snapshot);
      await this.conversationCopy.assertCopySettingsUnchanged(snapshot);
      const prepared = await this.conversationCopy.prepareFork(snapshot, admit);
      return this.launchPipeline.launchPreparedFork(prepared);
    });
  }

  async restore(
    sessionId: string,
    projectId: string,
    options: RestoreOptions = {},
  ): Promise<SessionDetailDto> {
    const admit = () => this.assertLaunchAllowed(projectId);
    // Admit before restoring tmux and provider processes.
    admit();
    return this.restorePipeline.restore({
      sessionId,
      projectId,
      ...options,
      admit,
      stopReplacement: (replacementId, agentId) => this.stopReplacement(replacementId, agentId),
    });
  }

  /** Restarts a session at one of its save points on the same row. */
  async rollback(sessionId: string, input: RollbackSessionDto): Promise<SessionDetailDto> {
    const admit = () => this.assertLaunchAllowed(input.projectId);
    // Admit before provider and MCP preflight.
    admit();
    const request = { ...input, sessionId, admit };
    const preflight = await this.conversationCopy.preflightRollback(request);
    const agentId = preflight.target.agent.id;
    this.getReplacement(agentId, input.replaceRunningSessionId);
    await this.providerReadiness.verifyCopyProvider(preflight);

    // As for a fork, one hold of the lock covers the owner check, the stop and the rollback.
    return this.coordinator.withAgentLock(agentId, async () => {
      this.assertOwner(sessionId, agentId);
      await this.conversationCopy.beforeRollbackStop(request, agentId);
      await this.stopReplacementUnderLock(
        agentId,
        input.projectId,
        input.replaceRunningSessionId,
        (replaced) => this.conversationCopy.assertNoRunningRollbackLineage(sessionId, replaced),
      );
      // Recheck after termination, before the rollback calls the provider.
      admit();
      return this.restorePipeline.rollbackUnderLock(request, agentId);
    });
  }

  assertRestorableKind(sessionId: string): void {
    this.restorePipeline.assertRestorableKind(sessionId);
  }

  private getReplacement(agentId: string, expectedSessionId: string | undefined): string | null {
    return expectedReplacement(this.sessions, agentId, expectedSessionId);
  }

  /** Stops a confirmed replacement while the caller holds the lock of `agentId`. */
  private stopReplacement(sessionId: string, agentId: string): Promise<void> {
    return this.sessions.terminateSessionUnderLock(
      sessionId,
      { source: 'web-api', reason: 'restart' },
      agentId,
    );
  }

  private assertOwner(sessionId: string, agentId: string): void {
    const session = this.sessions.getSession(sessionId);
    if (!session) throw new NotFoundError('Session', sessionId);
    if (session.agentId !== agentId) throw sessionOwnerChanged();
  }

  /**
   * Stops the confirmed replacement after `assertMayRun` accepts it as the one running row the
   * request may share an identity with; a refused request stops nothing.
   */
  private async stopReplacementUnderLock(
    agentId: string,
    projectId: string,
    expectedSessionId: string | undefined,
    assertMayRun: (replacementId: string | null) => void,
  ): Promise<void> {
    this.assertLaunchAllowed(projectId);
    const sessionId = this.getReplacement(agentId, expectedSessionId);
    assertMayRun(sessionId);
    if (sessionId) await this.stopReplacement(sessionId, agentId);
  }
}
