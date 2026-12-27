import { SessionRowStore } from '../../../storage/sessions/session-row.store';
import { Injectable, Inject } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PROCESS_BOOT_ID } from '../../../../common/process-identity';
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
  type PromptStorage,
} from '../../../storage/interfaces/storage.interface';
import type {
  Agent,
  Project,
  Epic,
  AgentProfile,
  Provider,
} from '../../../storage/models/domain.models';
import { AgentDisabledError } from '../../../../common/errors/error-types';
import { createLogger } from '../../../../common/logging/logger';
import { SessionCoordinatorService } from '../session-coordinator.service';
import { ProviderAdapterFactory } from '../../../providers/adapters/provider-adapter.factory';
import { isAutoCompactCapable } from '../../../providers/adapters/capabilities';
import type { PreparedForkLaunch } from './prepared-fork-launch';
import { TerminalIOService } from '../../../terminal/services/terminal-io/terminal-io.service';
import { TerminalCheckFailedError } from '../../../terminal/services/terminal-io/terminal-check-failed.error';
import {
  InterruptedPasteError,
  isForegroundRefusal,
  PromptHeldError,
} from '../../../terminal/services/terminal-io/delivery';

import { EventsService } from '../../../events/services/events.service';
import { TeamsStore } from '../../../teams/storage/teams.store';
import { buildTmuxSessionName } from '../../utils/tmux-naming.util';
import { renderTemplate } from '../../../../common/template/handlebars-renderer';
import { buildPromptRenderContext } from '../../../../common/template/prompt-render-context';
import { CleanupStack } from './cleanup-stack';
import { getLaunchAgentInProject, resolveSessionLaunchTarget } from './launch-target';
import {
  resolveAgentWorkingFolder,
  type WorkingFolderStorage,
} from '../../../storage/models/agent-working-folder';
import {
  SessionProviderReadinessService,
  type SessionRestartProof,
} from './session-provider-readiness.service';
import { SessionRuntimeStarter } from './session-runtime-starter.service';
import type { LaunchSessionDto, SessionDetailDto } from '../../dtos/sessions.dto';
import { vaultInstructionBlock } from '../../../vault/vault-instructions';
import { VaultLaunchService } from '../../../vault/vault-launch.service';
import { SessionTerminalRuntimeService } from '../../../session-terminal-runtime/session-terminal-runtime.service';
import {
  ProviderRuntimePreparationService,
  type PreparedProviderRuntime,
  type ProviderRuntimePlan,
} from '../provider-runtime-preparation';

const logger = createLogger('SessionLaunchPipeline');

@Injectable()
export class SessionLaunchPipeline {
  private readonly sqlite: Database.Database;

  constructor(
    @Inject(DB_CONNECTION) db: BetterSQLite3Database,
    @Inject(STORAGE_SERVICE)
    private readonly storage: AgentProfileStorage &
      AgentStorage &
      ProfileProviderConfigStorage &
      ProjectStorage &
      PromptStorage &
      WorkingFolderStorage &
      Pick<StorageService, 'getEpic' | 'getProvider' | 'getProviderEnvForProject' | 'isForkTrack'>,
    private readonly sessionCoordinator: SessionCoordinatorService,
    private readonly providerAdapterFactory: ProviderAdapterFactory,
    private readonly terminalIO: TerminalIOService,
    private readonly runtimeStarter: SessionRuntimeStarter,
    private readonly providerReadiness: SessionProviderReadinessService,
    private readonly eventsService: EventsService,
    private readonly teamsStore: TeamsStore,
    private readonly sessionTerminalRuntime: SessionTerminalRuntimeService,
    private readonly providerRuntimePreparation: ProviderRuntimePreparationService,
    private readonly sessionRows: SessionRowStore,
    private readonly vaultLaunch: VaultLaunchService,
  ) {
    this.sqlite = getRawSqliteClient(db);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Public API
  // ─────────────────────────────────────────────────────────────────────────

  async launch(
    data: LaunchSessionDto,
    admit: () => void,
    restartProof?: SessionRestartProof,
  ): Promise<SessionDetailDto> {
    return this.sessionCoordinator.withAgentLock(data.agentId, () =>
      this.launchUnderLock(data, admit, restartProof),
    );
  }

  /** A launch while the caller holds the lock of `data.agentId`. */
  async launchUnderLock(
    data: LaunchSessionDto,
    admit: () => void,
    restartProof?: SessionRestartProof,
  ): Promise<SessionDetailDto> {
    const { epicId, agentId, projectId, options: launchOptions } = data;
    const silent = launchOptions?.silent === true;
    const cleanup = new CleanupStack();
    let sessionId: string | undefined;
    let unclaimed: Agent | undefined;

    try {
      admit();
      const existing = await this.checkExistingSession(agentId, projectId, admit);
      if (existing) {
        // Disable sets the flag before it stops the session, so a disabled agent can
        // still have a live one. That session is never a successful launch result.
        const existingAgent = await this.storage.getAgent(agentId);
        if (existingAgent.disabled) throw new AgentDisabledError(existingAgent);
        return existing;
      }

      const launchAgent = await getLaunchAgentInProject(this.storage, agentId, projectId);
      // A disabled agent is refused. Any later failure before the claim is a failed launch.
      if (!launchAgent.disabled) unclaimed = launchAgent;
      const target = await resolveSessionLaunchTarget(this.storage, launchAgent, {
        readEpic: epicId ? () => this.storage.getEpic(epicId) : undefined,
      });
      const { agent, project, epic, profile, options, configEnv, providerEnv } = target;
      // Grants come from the agent's project and profile family. Null means no Vault access.
      const familySlug = profile.familySlug ?? null;
      const vaultEntryCount = (await this.vaultLaunch.hasAccess(project.id, familySlug))
        ? await this.vaultLaunch.grantedEntryCount(project.id, familySlug)
        : null;
      this.emitAutoCompactRecommendation(target.provider, agent, agentId, silent);
      const {
        provider,
        adapter,
        providerBinPath,
        paneProof: verifiedPane,
        restartVersion,
      } = await this.providerReadiness.check(target, {
        mode: 'launch',
        restartProof,
      });
      sessionId = randomUUID();
      const now = new Date().toISOString();
      const tmuxSessionName = buildTmuxSessionName(
        project.name,
        epicId ?? null,
        agentId,
        sessionId,
      );

      // Opt-in adapters render before planning so the prompt can be embedded in the launch args.
      const seedMode = adapter.initialPromptSeedMode;
      const seededPrompt = seedMode
        ? await this.renderInitialPromptText({
            sessionId,
            project: { id: project.id, name: project.name },
            agent,
            epic,
            profile,
            provider,
            vaultEntryCount,
          })
        : null;
      const plan = await this.providerRuntimePreparation.createPlan({
        mode: 'new',
        adapter,
        provider,
        providerBinPath,
        launchPaths: verifiedPane?.launchPaths,
        panePath: verifiedPane?.path,
        restartVersion,
        projectId: project.id,
        projectName: project.name,
        projectRootPath: project.rootPath,
        ...(target.forkTrackId && { forkTrackId: target.forkTrackId }),
        agentId: agent.id,
        agentModelOverride: agent.modelOverride,
        agentEffortOverride: agent.effortOverride,
        configModel: target.configModel,
        configEffort: target.configEffort,
        profileOptions: options,
        configEnv,
        providerEnv,
        sessionId,
        tmuxSessionName,
        initialPrompt: seededPrompt ?? undefined,
      });

      await this.sessionRows.insertSession({
        configuredModel: plan.configuredModel,
        configuredEffort: plan.configuredEffort,
        sessionId,
        epicId: epicId ?? null,
        agentId,
        tmuxSessionName,
        providerName: provider.name,
        now,
        admit,
      });
      unclaimed = undefined;
      cleanup.push('markLaunchFailed', async () => {
        this.sessionRows.markLaunchFailed(sessionId!, new Date().toISOString());
      });
      const providerRuntime = await this.runtimeStarter.startLaunch(
        { sessionId, tmuxSessionName, agent, project, adapter, plan },
        cleanup,
      );
      await this.pasteInitialPrompt(sessionId, tmuxSessionName, providerRuntime, {
        agent,
        project,
        epic,
        profile,
        provider,
        seedMode,
        seededPrompt,
        vaultEntryCount,
      });
      await this.publishStarted(sessionId, project.id, epicId ?? null, agentId, tmuxSessionName);
      await this.publishPresence(sessionId, agentId);
      this.sessionRows.recordStarted(sessionId, 'started');
      return this.buildSessionDetail(
        sessionId,
        epicId ?? null,
        agentId,
        tmuxSessionName,
        now,
        agent,
        project,
        epic,
        null,
      );
    } catch (error) {
      if (unclaimed) this.sessionRows.recordUnclaimedLaunchFailure(unclaimed);
      await cleanup.rollback({ sessionId });
      throw error;
    }
  }

  async launchPreparedFork(prepared: PreparedForkLaunch): Promise<SessionDetailDto> {
    const { sessionId, tmuxSessionName, startedAt, agent, project, provider, plan } = prepared;
    const cleanup = new CleanupStack();
    cleanup.push('markLaunchFailed', async () => {
      this.sessionRows.markLaunchFailed(sessionId, new Date().toISOString());
    });
    try {
      this.emitAutoCompactRecommendation(provider, agent, agent.id, false);
      await this.runtimeStarter.startLaunch(prepared, cleanup);
      await this.publishStarted(sessionId, project.id, null, agent.id, tmuxSessionName);
      await this.eventsService.publish('session.transcript.discovered', {
        ...plan.fork,
        sessionId,
        agentId: agent.id,
        projectId: project.id,
        providerName: provider.name.toLowerCase(),
      });
      await this.publishPresence(sessionId, agent.id);
      this.sessionRows.recordStarted(sessionId, 'started');
      return this.buildSessionDetail(
        sessionId,
        null,
        agent.id,
        tmuxSessionName,
        startedAt,
        agent,
        project,
        null,
        plan.fork,
      );
    } catch (error) {
      await cleanup.rollback({ sessionId });
      throw error;
    }
  }

  private async publishStarted(
    sessionId: string,
    projectId: string,
    epicId: string | null,
    agentId: string,
    tmuxSessionName: string,
  ): Promise<void> {
    await this.eventsService.publish('session.started', {
      sessionId,
      projectId,
      epicId,
      agentId,
      tmuxSessionName,
    });
  }

  private async publishPresence(sessionId: string, agentId: string): Promise<void> {
    try {
      await this.eventsService.publish('session.presence.changed', {
        agentId,
        online: true,
        sessionId,
      });
    } catch {
      // Non-fatal
    }
  }

  private async checkExistingSession(
    agentId: string,
    projectId: string,
    admit: () => void,
  ): Promise<SessionDetailDto | null> {
    const rows = this.sqlite
      .prepare(
        `SELECT id, epic_id, agent_id, tmux_session_id, status, started_at, ended_at,
                transcript_path, created_at, updated_at
         FROM sessions WHERE agent_id = ? AND status = 'running'
           AND EXISTS (SELECT 1 FROM agents WHERE id = sessions.agent_id AND project_id = ?)`,
      )
      .all(agentId, projectId) as Array<Record<string, unknown>>;

    if (rows.length === 0) return null;

    const row = rows[0];
    const presence = row.tmux_session_id
      ? await this.terminalIO.checkSession({ name: row.tmux_session_id as string })
      : 'gone';
    // The agent can still run out of sight. A second CLI would work in the same folder.
    if (presence === 'unknown') throw new TerminalCheckFailedError();

    if (presence === 'alive') {
      const agent = await this.storage.getAgent(agentId);
      const project = await this.storage.getProject(agent.projectId);
      const rootPath = await resolveAgentWorkingFolder(this.storage, project, agent.trackId);
      const epic = row.epic_id
        ? await this.storage.getEpic(row.epic_id as string).catch(() => null)
        : null;

      return {
        id: row.id as string,
        epicId: (row.epic_id as string) ?? null,
        agentId: row.agent_id as string,
        tmuxSessionId: row.tmux_session_id as string,
        status: row.status as 'running' | 'stopped' | 'failed',
        startedAt: row.started_at as string,
        endedAt: (row.ended_at as string) ?? null,
        transcriptPath: (row.transcript_path as string) ?? null,
        createdAt: row.created_at as string,
        updatedAt: row.updated_at as string,
        epic: epic ? { id: epic.id, title: epic.title, projectId: epic.projectId } : null,
        agent: { id: agent.id, name: agent.name, profileId: agent.profileId },
        project: { id: project.id, name: project.name, rootPath },
      };
    }

    admit();
    this.sessionRows.stopOrphan(row.id as string, new Date().toISOString());
    await this.sessionTerminalRuntime.releaseProviderArtifacts(row.id as string);

    return null;
  }

  private emitAutoCompactRecommendation(
    provider: Provider,
    agent: Agent,
    agentId: string,
    silent: boolean,
  ): void {
    try {
      const adapter = this.providerAdapterFactory.getAdapter(provider.name);
      if (isAutoCompactCapable(adapter)) {
        adapter.evaluateAutoCompactConfig().then(({ enabled, reason }) => {
          if (!enabled && reason) {
            this.eventsService.publish('session.recommendation', {
              reason,
              agentId,
              agentName: agent.name,
              providerId: provider.id,
              providerName: provider.name,
              silent,
              bootId: PROCESS_BOOT_ID,
            });
          }
        });
      }
    } catch {
      // Non-blocking
    }
  }

  private async pasteInitialPrompt(
    sessionId: string,
    tmuxSessionName: string,
    providerRuntime: PreparedProviderRuntime,
    context: {
      agent: Agent;
      project: Project;
      epic: Epic | null;
      profile: AgentProfile;
      provider: Provider;
      seedMode?: 'argv' | 'stdin';
      seededPrompt: string | null;
      vaultEntryCount: number | null;
    },
  ): Promise<void> {
    const launchTimestamp = Date.now();
    await this.terminalIO.waitForOutput(
      { name: tmuxSessionName },
      (output) => output.trim().length > 0,
      { pollIntervalMs: 500, timeoutMs: 30_000, settleMs: 1_000 },
    );

    const MIN_LAUNCH_DELAY_MS = 7_000;
    const elapsed = Date.now() - launchTimestamp;
    if (elapsed < MIN_LAUNCH_DELAY_MS) {
      await new Promise((resolve) => setTimeout(resolve, MIN_LAUNCH_DELAY_MS - elapsed));
    }

    // Opt-in seeding adapters: the prompt was already rendered before launch.
    // `argv` adapters embedded it in the launch command (nothing to do here);
    // `stdin` adapters get it piped to the process as literal input (no
    // bracketed paste). Either way the fragile post-launch paste is skipped.
    if (context.seedMode) {
      if (context.seedMode === 'stdin' && context.seededPrompt) {
        const seededPrompt = context.seededPrompt;
        await this.keepSessionOnForegroundRefusal(sessionId, tmuxSessionName, () =>
          this.terminalIO.deliverImmediate({ name: tmuxSessionName }, seededPrompt, {
            bracketed: false,
            confirm: false,
          }),
        );
      }
      return;
    }

    await this.renderAndPasteInitialPrompt({
      sessionId,
      tmuxSessionName,
      agentId: context.agent.id,
      project: { id: context.project.id, name: context.project.name },
      agent: context.agent,
      epic: context.epic,
      profile: context.profile,
      provider: context.provider,
      vaultEntryCount: context.vaultEntryCount,
      launchHandshake: providerRuntime.config.promptHandshake,
    });
  }

  /**
   * Resolve and render the project's initial prompt to its final text, or null
   * when none is configured / it renders empty. Shared by both seeding paths:
   * pre-launch (opt-in `initialPromptSeedMode` adapters render before provider
   * runtime planning) and the default post-launch paste.
   */
  private async renderInitialPromptText(params: {
    sessionId: string;
    project: { id: string; name: string };
    agent: Agent;
    epic: Epic | null;
    profile: AgentProfile;
    provider: Provider;
    /** null = no Vault access; a number appends the block to a non-empty prompt. */
    vaultEntryCount: number | null;
  }): Promise<string | null> {
    const initialPrompt = await this.storage.getInitialSessionPrompt(params.project.id);
    if (!initialPrompt) return null;

    const extras = {
      agent_name: params.agent.name,
      project_name: params.project.name,
      epic_title: params.epic?.title ?? '',
      provider_name: params.provider.name,
      profile_name: params.profile.name,
      session_id: params.sessionId,
      session_id_short: params.sessionId.slice(0, 8),
      has_vault_entries: (params.vaultEntryCount ?? 0) > 0,
      vault_entry_count: params.vaultEntryCount ?? 0,
    };
    let renderResult: {
      vars: Record<string, unknown>;
      recipientLegacyVariables: readonly string[];
    };
    try {
      renderResult = await buildPromptRenderContext({
        recipientAgentId: params.agent.id,
        teams: this.teamsStore,
        extras,
      });
    } catch (err) {
      logger.warn(
        { err, agentId: params.agent.id },
        'Team lookup failed during initial-prompt render; continuing with empty team context',
      );
      renderResult = {
        vars: {
          team_name: '',
          team_names: '',
          is_team_lead: false,
          ...extras,
        },
        recipientLegacyVariables: ['team_name', 'team_names', 'is_team_lead'],
      };
    }

    const rendered = renderTemplate(
      initialPrompt.content,
      renderResult.vars,
      Object.keys(renderResult.vars),
    );
    if (!rendered.trim()) return null;
    return params.vaultEntryCount === null
      ? rendered
      : `${rendered.trimEnd()}\n\n${vaultInstructionBlock(params.vaultEntryCount)}`;
  }

  private async renderAndPasteInitialPrompt(params: {
    sessionId: string;
    tmuxSessionName: string;
    agentId: string;
    project: { id: string; name: string };
    agent: Agent;
    epic: Epic | null;
    profile: AgentProfile;
    provider: Provider;
    vaultEntryCount: number | null;
    launchHandshake?: { preKeys?: string[]; preDelayMs?: number };
  }): Promise<void> {
    const rendered = await this.renderInitialPromptText(params);
    if (!rendered) return;

    const behavior = this.providerAdapterFactory.getAdapter(
      params.provider.name,
    ).runtimePromptBehavior;
    await this.keepSessionOnForegroundRefusal(params.sessionId, params.tmuxSessionName, () =>
      this.terminalIO.deliver({ name: params.tmuxSessionName }, rendered, {
        agentId: params.agentId,
        preKeys: params.launchHandshake?.preKeys,
        preDelayMs: params.launchHandshake?.preDelayMs,
        followNote: behavior?.followNote === true,
        inputPromptMarker: behavior?.inputPromptMarker,
      }),
    );
  }

  /**
   * A refused initial prompt leaves the session running, so the pane keeps the
   * CLI's own startup output instead of a launch rollback destroying it.
   */
  private async keepSessionOnForegroundRefusal(
    sessionId: string,
    tmuxSessionName: string,
    deliverPrompt: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await deliverPrompt();
    } catch (error) {
      if (error instanceof PromptHeldError) {
        // The prompt can stay open for any time. The launch must not wait for it.
        void this.terminalIO
          .deliverAfterHold({ name: tmuxSessionName }, deliverPrompt)
          .catch((error: unknown) =>
            logger.warn(
              { sessionId, error: error instanceof Error ? error.message : String(error) },
              'Initial prompt was not sent after it waited for a clear prompt',
            ),
          );
        return;
      }
      if (!isForegroundRefusal(error) && !(error instanceof InterruptedPasteError)) throw error;
      logger.warn(
        {
          sessionId,
          error: error.message,
          ...(error instanceof InterruptedPasteError
            ? {}
            : { stage: error.stage, attempt: error.attempt }),
        },
        'Initial prompt refused; keeping session running and terminal pane available',
      );
    }
  }

  private buildSessionDetail(
    sessionId: string,
    epicId: string | null,
    agentId: string,
    tmuxSessionName: string,
    now: string,
    agent: Agent,
    project: Project,
    epic: Epic | null,
    binding: ProviderRuntimePlan['fork'],
  ): SessionDetailDto {
    return {
      id: sessionId,
      epicId,
      agentId,
      tmuxSessionId: tmuxSessionName,
      status: 'running',
      startedAt: now,
      endedAt: null,
      transcriptPath: binding?.transcriptPath ?? null,
      ...(binding && { providerSessionId: binding.providerSessionId }),
      createdAt: now,
      updatedAt: now,
      epic: epic ? { id: epic.id, title: epic.title, projectId: epic.projectId } : null,
      agent: { id: agent.id, name: agent.name, profileId: agent.profileId },
      project: { id: project.id, name: project.name, rootPath: project.rootPath },
    };
  }
}
