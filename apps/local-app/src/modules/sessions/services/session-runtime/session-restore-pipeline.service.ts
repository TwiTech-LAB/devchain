import {
  SessionRowStore,
  type RestoreSourceRow,
} from '../../../storage/sessions/session-row.store';
import { Injectable, Inject } from '@nestjs/common';
import type Database from 'better-sqlite3';
import { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { DB_CONNECTION } from '../../../storage/db/db.provider';
import { getRawSqliteClient } from '../../../storage/db/sqlite-raw';
import {
  STORAGE_SERVICE,
  type StorageService,
  type AgentProfileStorage,
  type AgentStorage,
  type ProfileProviderConfigStorage,
  type ProjectStorage,
} from '../../../storage/interfaces/storage.interface';
import {
  AgentDisabledError,
  AppError,
  NotFoundError,
  ConflictError,
  ForbiddenError,
} from '../../../../common/errors/error-types';
import { SessionCoordinatorService } from '../session-coordinator.service';
import { TerminalStreamService } from '../../../terminal/services/terminal-stream.service';
import { EventsService } from '../../../events/services/events.service';
import { buildTmuxSessionName } from '../../utils/tmux-naming.util';
import { CleanupStack } from './cleanup-stack';
import { SessionProviderReadinessService } from './session-provider-readiness.service';
import { SessionRuntimeStarter } from './session-runtime-starter.service';
import type { SessionDetailDto } from '../../dtos/sessions.dto';
import { ProviderRuntimePreparationService } from '../provider-runtime-preparation';
import {
  agentSessionRunning,
  expectedReplacement,
  sessionLineageRunning,
  sessionNotRestorable,
  sessionOwnerChanged,
  sessionRunningOnOtherAgent,
} from '../conversation-copy/conversation-copy.errors';
import {
  ConversationCopyService,
  type RollbackRequest,
} from '../conversation-copy/conversation-copy.service';
import type {
  RestoreClaim,
  SwitchConfigRefusal,
} from '../../../storage/sessions/session-row.store';
import { HooksService } from '../../../hooks/services/hooks.service';
import { publishAgentsUpdated } from '../../../events/catalog/agent.updated';
import {
  configNotFound,
  configProfileMismatch,
} from '../../../storage/models/profile-config-errors';
import { getLaunchAgentInProject, resolveSessionLaunchTarget } from './launch-target';
import type { WorkingFolderStorage } from '../../../storage/models/agent-working-folder';

export interface RestoreRequest {
  sessionId: string;
  projectId: string;
  /** The agent that runs the restored session; omitted, the session's owner. */
  targetAgentId?: string;
  replaceRunningSessionId?: string;
  /**
   * A config of the target agent's profile whose provider is the session's launch provider. The
   * restore switches the agent to it, with no model or effort override, in the claim.
   */
  switchToProviderConfigId?: string;
  /** Project write admission, checked again after the replacement stops and inside the claim. */
  admit: () => void;
  /** Stops a running session of `agentId` while the caller holds that agent's lock. */
  stopReplacement: (sessionId: string, agentId: string) => Promise<void>;
}

/** The switch config and the profile it must belong to. */
interface SwitchConfigRef {
  configId: string;
  profileId: string;
}

function sameProviderName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function switchConfigProviderMismatch(details: Record<string, unknown> = {}): ConflictError {
  return new ConflictError("The switch config's provider is not the session's launch provider", {
    code: 'SWITCH_CONFIG_PROVIDER_MISMATCH',
    ...details,
  });
}

function restoreClaimLost(
  claim: Exclude<RestoreClaim, { outcome: 'claimed' }>,
  switchConfig: SwitchConfigRef,
): AppError {
  switch (claim.outcome) {
    case 'lineageRunning':
      return sessionLineageRunning(claim.running);
    case 'runningOnOtherAgent':
      return sessionRunningOnOtherAgent(claim.agentId);
    case 'invalidState':
      return sessionNotRestorable();
    case 'switchConfigRefused':
      return switchConfigRefused(claim.reason, switchConfig);
  }
}

function switchConfigRefused(
  reason: SwitchConfigRefusal,
  { configId, profileId }: SwitchConfigRef,
): AppError {
  switch (reason) {
    case 'configNotFound':
      return configNotFound(configId);
    case 'configProfileMismatch':
      return configProfileMismatch(configId, profileId);
    case 'providerMismatch':
      return switchConfigProviderMismatch();
  }
}

function rollbackStartFailed(error: unknown): AppError {
  const message = error instanceof Error ? error.message : String(error);
  return new AppError(
    `The session rolled back but did not start: ${message}`,
    'rollback_start_failed',
    error instanceof AppError ? error.statusCode : 500,
    { code: 'ROLLBACK_START_FAILED' },
  );
}

@Injectable()
export class SessionRestorePipeline {
  private readonly sqlite: Database.Database;

  constructor(
    @Inject(DB_CONNECTION) db: BetterSQLite3Database,
    @Inject(STORAGE_SERVICE)
    private readonly storage: AgentProfileStorage &
      AgentStorage &
      ProfileProviderConfigStorage &
      ProjectStorage &
      WorkingFolderStorage &
      Pick<StorageService, 'getEpic' | 'getProvider' | 'getProviderEnvForProject' | 'isForkTrack'>,
    private readonly sessionCoordinator: SessionCoordinatorService,
    private readonly runtimeStarter: SessionRuntimeStarter,
    private readonly eventsService: EventsService,
    private readonly streamService: TerminalStreamService,
    private readonly providerRuntimePreparation: ProviderRuntimePreparationService,
    private readonly providerReadiness: SessionProviderReadinessService,
    private readonly sessionRows: SessionRowStore,
    private readonly conversationCopy: ConversationCopyService,
    private readonly hooks: HooksService,
  ) {
    this.sqlite = getRawSqliteClient(db);
  }

  /**
   * Checks a restore of the session into `targetAgentId` (omitted: the owner), on
   * `switchConfigId` when given. With `observedOwnerId`, the session must still belong to that agent.
   */
  private async checkRestore(
    sessionId: string,
    projectId: string,
    targetAgentId: string | undefined,
    switchConfigId: string | undefined,
    observedOwnerId?: string,
  ) {
    const source = this.readSessionRow(sessionId);
    if (!source) throw new NotFoundError('Session', sessionId);
    const targetId = targetAgentId ?? source.agent_id;
    if (observedOwnerId !== undefined && source.agent_id !== observedOwnerId) {
      this.validateRestorableKind(source.kind);
      this.checkNotRunningElsewhere(source, targetId);
      throw sessionOwnerChanged();
    }

    let agent = await getLaunchAgentInProject(this.storage, source.agent_id, projectId);
    if (targetId !== source.agent_id) {
      agent = await getLaunchAgentInProject(this.storage, targetId, projectId);
      if (!this.sessionRows.listFamilyAgentIds(targetId).includes(source.agent_id)) {
        throw new ForbiddenError('The session belongs to an agent outside the target family', {
          code: 'SESSION_FAMILY_MISMATCH',
          agentId: source.agent_id,
          targetAgentId: targetId,
        });
      }
    }

    this.validateRestorableKind(source.kind);
    this.checkNotRunningElsewhere(source, targetId);
    this.validateRestorable(source);

    const epicId = source.epic_id;
    const target = await resolveSessionLaunchTarget(this.storage, agent, {
      switchConfigId,
      readEpic: epicId ? () => this.storage.getEpic(epicId).catch(() => null) : undefined,
      includeProviderEnv: observedOwnerId !== undefined,
      checkProvider: (provider) => {
        if (switchConfigId === undefined) {
          ConversationCopyService.assertProviderMatch(
            source.provider_name_at_launch,
            provider.name,
            'restore',
          );
        } else {
          this.checkSwitchProvider(source, provider.name);
        }
      },
    });
    return { source, targetId, target };
  }

  /**
   * Restores a stopped or failed session in place, under its owner or under another agent of the
   * owner's family. The owner's and the target's locks are held from the checks to the end, so
   * the destination checks, the replacement stop, the claim (with any agent switch), the runtime
   * start and any cleanup run as one operation. A failure after the claim puts the session row
   * and the agent back.
   */
  async restore(request: RestoreRequest): Promise<SessionDetailDto> {
    const { sessionId, projectId, replaceRunningSessionId } = request;
    const switchConfigId = request.switchToProviderConfigId;
    const replacing = replaceRunningSessionId !== undefined;
    const first = await this.checkRestore(
      sessionId,
      projectId,
      request.targetAgentId,
      switchConfigId,
    );
    const ownerId = first.source.agent_id;
    const targetId = first.targetId;
    if (replacing) expectedReplacement(this.sessionRows, targetId, replaceRunningSessionId);

    return this.sessionCoordinator.withAgentLocks([ownerId, targetId], async () => {
      const cleanup = new CleanupStack();

      try {
        const { source: locked, target } = await this.checkRestore(
          sessionId,
          projectId,
          targetId,
          switchConfigId,
          ownerId,
        );
        const { agent, project, epic, options, configEnv, providerEnv } = target;
        const switching = switchConfigId !== undefined;

        // Synchronous: the second call must run with no await before the stop.
        const checkEligible = (): string | null => {
          const replacementId = replacing
            ? expectedReplacement(this.sessionRows, targetId, replaceRunningSessionId)
            : null;
          if (!replacing) this.checkNoRunningSession(targetId, false);
          ConversationCopyService.assertNoRunningLineage(
            this.sessionRows,
            sessionId,
            replacementId,
            'restore',
          );
          return replacementId;
        };
        // Before any provider write: a refused restore must not repair MCP or provision trust.
        checkEligible();

        // Destination checks: a running replacement must not stop for a restore that cannot start.
        const { provider, adapter, providerBinPath, paneProof } =
          await this.providerReadiness.check(target, {
            mode: 'restore',
            switching,
          });

        // Phase 5: create the read-only restore runtime plan
        const tmuxSessionName = buildTmuxSessionName(
          project.name,
          locked.epic_id,
          agent.id,
          locked.id,
        );

        const providerRuntimePlan = await this.providerRuntimePreparation.createPlan({
          mode: 'restore',
          providerSessionId: locked.provider_session_id!,
          adapter,
          provider,
          providerBinPath,
          launchPaths: paneProof?.launchPaths,
          panePath: paneProof?.path,
          projectId: project.id,
          projectName: project.name,
          projectRootPath: project.rootPath,
          ...(target.forkTrackId && { forkTrackId: target.forkTrackId }),
          agentId: agent.id,
          // The switch clears the agent's overrides, so the plan must not apply them.
          agentModelOverride: switching ? null : agent.modelOverride,
          agentEffortOverride: switching ? null : agent.effortOverride,
          configModel: target.configModel,
          configEffort: target.configEffort,
          profileOptions: options,
          configEnv,
          providerEnv,
          sessionId: locked.id,
          tmuxSessionName,
        });

        // Again: the state can change during the preflight, the repair and the plan.
        const replacementId = checkEligible();
        if (replacementId) {
          // Checked under the held locks with no await before the stop starts: a freeze that
          // lands during the stop itself is caught by the admit after it, once the stop is done.
          request.admit();
          await request.stopReplacement(replacementId, targetId);
          request.admit();
          this.checkNoRunningSession(targetId, replacing);
        }
        const lockedAgent = await this.storage.getAgent(targetId);
        if (lockedAgent.disabled) {
          throw new AgentDisabledError(lockedAgent);
        }

        // Re-arms a replay clear only after this restore cancelled it, so it runs last on
        // rollback, after the row is put back. A lost claim never touches the winner's buffer.
        let cancelledRetentionMs: number | null = null;
        cleanup.push('rearmReplayRetention', async () => {
          if (cancelledRetentionMs !== null) {
            this.streamService.scheduleClear(locked.id, cancelledRetentionMs);
          }
        });

        const source = {
          providerName: provider.name,
          transcriptPath: locked.transcript_path,
          providerSessionId: locked.provider_session_id,
        };
        await this.sessionRows.usage?.finishBeforeReuse(locked.id, source);
        const prefix = await this.sessionRows.usage?.readBaseline(source);
        // Phase 6: claim the row (BEFORE createTmuxSession)
        const now = new Date().toISOString();
        const claim = await this.sessionRows.claimRestore({
          configuredModel: providerRuntimePlan.configuredModel,
          configuredEffort: providerRuntimePlan.configuredEffort,
          prefix,
          sessionId: locked.id,
          ownerId,
          targetId,
          tmuxSessionName,
          now,
          admit: request.admit,
          agentSwitch: switching
            ? { providerConfigId: target.configId, providerId: provider.id }
            : undefined,
        });
        if (claim.outcome !== 'claimed') {
          throw restoreClaimLost(claim, {
            configId: target.configId,
            profileId: target.profile.id,
          });
        }
        const { agentRevert } = claim;
        cleanup.push('flipToRunning', async () => {
          const { agentReverted } = await this.sessionRows.rollbackRestore(
            locked,
            new Date().toISOString(),
            claim.movedSavePointIds,
            agentRevert ?? undefined,
          );
          if (agentReverted) await publishAgentsUpdated(this.eventsService, projectId, [targetId]);
        });
        // Synchronously after the claim and before the first buffer-producing await: a
        // retention deadline that passes during the start would clear the restored session.
        cancelledRetentionMs = this.streamService.cancelScheduledClear(locked.id);

        await this.startRestored(
          locked,
          provider.name,
          { sessionId: locked.id, adapter, plan: providerRuntimePlan, tmuxSessionName, project },
          cleanup,
        );
        if (agentRevert) await publishAgentsUpdated(this.eventsService, projectId, [targetId]);
        await this.publishRestored({
          sessionId: locked.id,
          epicId: locked.epic_id,
          agentId: agent.id,
          projectId,
          tmuxSessionName,
          providerName: provider.name,
          transcriptPath: locked.transcript_path,
          providerSessionId: locked.provider_session_id,
        });

        return {
          id: locked.id,
          epicId: locked.epic_id,
          agentId: agent.id,
          tmuxSessionId: tmuxSessionName,
          status: 'running' as const,
          startedAt: locked.started_at,
          endedAt: null,
          transcriptPath: locked.transcript_path,
          createdAt: locked.created_at,
          updatedAt: now,
          epic: epic ? { id: epic.id, title: epic.title, projectId: epic.projectId } : null,
          agent: { id: agent.id, name: agent.name, profileId: agent.profileId },
          project: { id: project.id, name: project.name, rootPath: project.rootPath },
        };
      } catch (error) {
        await cleanup.rollback({ sessionId });
        throw error;
      }
    });
  }

  /** Starts a restored runtime, then binds the provider of a row that has none yet. */
  private async startRestored(
    locked: { id: string; provider_name_at_launch: string | null },
    providerName: string,
    input: Parameters<SessionRuntimeStarter['startRestore']>[0],
    cleanup: CleanupStack,
  ): Promise<void> {
    await this.runtimeStarter.startRestore(input, cleanup);
    if (locked.provider_name_at_launch === null) {
      this.sessionRows.bindRestoredProvider(locked.id, providerName);
    }
  }

  /** A rollback while the caller holds the lock of `ownerId`, the session's expected owner. */
  async rollbackUnderLock(request: RollbackRequest, ownerId: string): Promise<SessionDetailDto> {
    const cleanup = new CleanupStack();
    let committed = false;

    try {
      const checked = await this.conversationCopy.afterRollbackStop(request, ownerId);
      const { session: locked, target, fork } = checked;
      // The check passed, so the old runtime is stopped. From here its hooks are dropped at the
      // hook entry and again at the transcript bind (see `HooksService.firedBeforeFence`), so
      // none of them rebinds the row after the commit below.
      this.hooks.fenceRuntime(locked.id);
      const cancelledRetentionMs = this.streamService.cancelScheduledClear(locked.id);
      if (cancelledRetentionMs !== null) {
        cleanup.push('rearmReplayRetention', async () => {
          if (!committed) this.streamService.scheduleClear(locked.id, cancelledRetentionMs);
        });
      }
      const { agent, project, epic, provider } = target;
      await this.providerReadiness.verifyCopyProvider(checked);
      await this.conversationCopy.assertCopySettingsUnchanged(checked);
      request.admit();
      const { plan, binding, tmuxSessionName, committedAt } =
        await this.conversationCopy.prepareRollback(checked, request.admit);
      committed = true;
      cleanup.push('flipToRunning', async () => {
        await this.sessionRows.rollbackRestore(locked, new Date().toISOString());
      });

      // The old conversation's frames must not replay into the restarted session.
      this.streamService.retireReplay(locked.id);
      await this.startRestored(
        locked,
        provider.name,
        { sessionId: locked.id, adapter: fork.adapter, plan, tmuxSessionName, project },
        cleanup,
      );
      await this.publishRestored({
        sessionId: locked.id,
        epicId: locked.epic_id,
        agentId: agent.id,
        projectId: project.id,
        tmuxSessionName,
        providerName: provider.name,
        ...binding,
      });

      return {
        id: locked.id,
        epicId: locked.epic_id,
        agentId: agent.id,
        tmuxSessionId: tmuxSessionName,
        status: 'running' as const,
        startedAt: locked.started_at,
        endedAt: null,
        transcriptPath: binding.transcriptPath,
        createdAt: locked.created_at,
        updatedAt: committedAt,
        epic: epic ? { id: epic.id, title: epic.title, projectId: epic.projectId } : null,
        agent: { id: agent.id, name: agent.name, profileId: agent.profileId },
        project: { id: project.id, name: project.name, rootPath: project.rootPath },
      };
    } catch (error) {
      await cleanup.rollback({ sessionId: request.sessionId });
      throw committed ? rollbackStartFailed(error) : error;
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Helpers
  // ─────────────────────────────────────────────────────────────────────────

  /** Announces and records a restore that succeeded. It emits session.restored, not session.started. */
  private async publishRestored(input: {
    sessionId: string;
    epicId: string | null;
    agentId: string;
    projectId: string;
    tmuxSessionName: string;
    providerName: string;
    transcriptPath: string | null;
    providerSessionId: string | null;
  }): Promise<void> {
    const providerName = input.providerName.toLowerCase();
    await this.eventsService.publish('session.restored', {
      sessionId: input.sessionId,
      epicId: input.epicId,
      agentId: input.agentId,
      tmuxSessionName: input.tmuxSessionName,
      providerName,
    });

    if (input.transcriptPath) {
      await this.eventsService.publish('session.transcript.discovered', {
        restored: true,
        sessionId: input.sessionId,
        agentId: input.agentId,
        projectId: input.projectId,
        transcriptPath: input.transcriptPath,
        providerName,
        // Re-emit the provider session id so DB-source watchers (agy/opencode) start.
        // Without it the watcher skips (`transcript-watcher.service.ts` DB branch) and a
        // restored DB conversation never receives live updates. Mirrors the launch path.
        providerSessionId: input.providerSessionId ?? undefined,
      });
    }

    try {
      await this.eventsService.publish('session.presence.changed', {
        agentId: input.agentId,
        online: true,
        sessionId: input.sessionId,
      });
    } catch {
      // Non-fatal
    }
    this.sessionRows.recordStarted(input.sessionId, 'restored');
  }

  private readSessionRow(sessionId: string): RestoreSourceRow | undefined {
    return this.sessionRows.getRestoreSourceRow(sessionId);
  }

  assertRestorableKind(sessionId: string): void {
    const row = this.readSessionRow(sessionId);
    if (!row) throw new NotFoundError('Session', sessionId);
    this.validateRestorableKind(row.kind);
  }

  private validateRestorableKind(kind: RestoreSourceRow['kind']): void {
    if (kind === 'save_point') {
      throw new ConflictError('Save points cannot be restored', {
        code: 'SAVE_POINT_NOT_RESTORABLE',
      });
    }
  }

  /** A row that runs on another agent than the restore target is that agent's lease. */
  private checkNotRunningElsewhere(row: RestoreSourceRow, targetId: string): void {
    if (row.status === 'running' && row.agent_id !== targetId) {
      throw sessionRunningOnOtherAgent(row.agent_id);
    }
  }

  private validateRestorable(row: RestoreSourceRow): void {
    this.validateRestorableKind(row.kind);
    if (row.status !== 'stopped' && row.status !== 'failed') {
      throw sessionNotRestorable();
    }
    if (!row.provider_session_id) {
      throw new ConflictError('Session has no provider session ID', {
        code: 'NO_PROVIDER_SESSION_ID',
      });
    }
  }

  private checkSwitchProvider(row: RestoreSourceRow, switchProviderName: string): void {
    if (
      !row.provider_name_at_launch ||
      !sameProviderName(switchProviderName, row.provider_name_at_launch)
    ) {
      throw switchConfigProviderMismatch({
        launchProvider: row.provider_name_at_launch,
        switchProvider: switchProviderName,
      });
    }
  }

  private checkNoRunningSession(agentId: string, replacing: boolean): void {
    const running = this.sqlite
      .prepare(`SELECT id FROM sessions WHERE agent_id = ? AND status = 'running' LIMIT 1`)
      .get(agentId);
    if (running) throw agentSessionRunning(replacing);
  }
}
