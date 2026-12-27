import type { UsageHandoff } from '../../storage/write-gate/project-write-gate';
import {
  SESSION_RECENCY_SORT,
  isBeforeRollbackRecord,
  ownerNameColumn,
  SessionRowStore,
  type RunningSessionIdentity,
  type SessionListScope,
} from '../../storage/sessions/session-row.store';
import { Injectable, Inject, NotFoundException, Optional } from '@nestjs/common';
import { stat } from 'fs/promises';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../../common/errors/error-types';
import { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import { TerminalCheckFailedError } from '../../terminal/services/terminal-io/terminal-check-failed.error';
import { createLogger } from '../../../common/logging/logger';
import { PtyService } from '../../terminal/services/pty.service';
import { PreflightService } from '../../core/services/preflight.service';
import { ProviderMcpEnsureService } from '../../providers/services/provider-mcp-ensure.service';
import { STORAGE_SERVICE, type AgentStorage } from '../../storage/interfaces/storage.interface';
import { agentProjectMismatch } from '../../storage/models/agent-errors';
import {
  AgentPresenceDto,
  SessionDto,
  SessionHistoryItemDto,
  SessionHistoryResponseDto,
} from '../dtos/sessions.dto';
import { DB_CONNECTION } from '../../storage/db/db.provider';
import { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { getRawSqliteClient } from '../../storage/db/sqlite-raw';
import { TransactionRunner } from '../../storage/db/transaction-runner';
import { TerminalSessionRegistry } from '../../terminal/services/terminal-session/terminal-session-registry';
import { aggregatePresence, isTurnBusy } from './agent-presence-aggregator';
import { sessionProjectMismatch } from './active-session-lookup.service';
import { EventsService } from '../../events/services/events.service';
import { SessionCoordinatorService } from './session-coordinator.service';
import { HooksConfigService } from '../../hooks/services/hooks-config.service';
import { ProviderAdapterFactory } from '../../providers/adapters/provider-adapter.factory';
import { SessionTerminalRuntimeService } from '../../session-terminal-runtime/session-terminal-runtime.service';
import { EpicTimeStore } from '../../epic-time/services/epic-time.store';
import { EPIC_TIME_DELIVERY_KEY } from '../../epic-time/services/agent-time-accounting.service';
import type { SessionTerminationContext } from '../../events/catalog/session.stopped';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { PendingAskUserQuestionService } from '../../hooks/services/pending-ask-user-question.service';
import { SessionStepStore } from './session-step.store';

const logger = createLogger('SessionsService');

/** Owner changes a stop by session id follows before it gives up. */
const MAX_TERMINATE_OWNER_CHANGES = 5;

/** A presence entry as the service builds it: the response fields plus the terminal idle start. */
interface AgentPresenceEntry extends AgentPresenceDto {
  idleSince?: string | null;
}

interface HistorySessionRow {
  id: string;
  agent_id: string | null;
  agent_name: string | null;
  provider_session_id: string | null;
  provider_name_at_launch: string | null;
  status: 'stopped' | 'failed';
  started_at: string;
  ended_at: string | null;
  last_activity_at: string | null;
  size_bytes: number | null;
  transcript_path: string | null;
  name: string | null;
}

/**
 * SessionsService
 * Orchestrates session lifecycle: terminate, query, inject
 *
 * Launch and restore are now handled by SessionLaunchPipeline and
 * SessionRestorePipeline in session-runtime/.
 */
@Injectable()
export class SessionsService {
  private sqlite: ReturnType<typeof getRawSqliteClient>;
  private txRunner: TransactionRunner;

  constructor(
    @Inject(DB_CONNECTION) private readonly db: BetterSQLite3Database,
    @Inject(STORAGE_SERVICE) private readonly storage: AgentStorage,
    private readonly terminalIO: TerminalIOService,
    private readonly ptyService: PtyService,
    private readonly preflightService: PreflightService,
    private readonly mcpEnsureService: ProviderMcpEnsureService,
    private readonly sessionCoordinator: SessionCoordinatorService,
    private readonly hooksConfigService: HooksConfigService,
    private readonly providerAdapterFactory: ProviderAdapterFactory,
    private readonly eventsService: EventsService,
    private readonly terminalSessionRegistry: TerminalSessionRegistry,
    private readonly sessionTerminalRuntime: SessionTerminalRuntimeService,
    private readonly epicTimeStore: EpicTimeStore,
    private readonly gate: ProjectWriteGate,
    private readonly sessionRows: SessionRowStore,
    @Optional() private readonly pendingQuestions?: PendingAskUserQuestionService,
    @Optional() private readonly sessionSteps?: SessionStepStore,
  ) {
    this.sqlite = getRawSqliteClient(this.db);
    this.txRunner = new TransactionRunner(this.sqlite);
    logger.info('SessionsService initialized');
  }

  /**
   * Stops a session. With `expectedAgentId` it runs under that agent's lock and stops nothing when
   * another agent owns the session by then. Without it, it follows the owner: when the owner
   * changes while it waits for the lock, it waits again for the new owner's lock. `admit` runs
   * under the held lock right before the stop; when it throws, nothing is stopped.
   */
  async terminateSession(
    sessionId: string,
    termination: SessionTerminationContext,
    options: { expectedAgentId?: string; admit?: () => void; usageHandoff?: UsageHandoff } = {},
  ): Promise<void> {
    logger.info({ sessionId }, 'Terminating session');
    const { expectedAgentId, admit } = options;
    if (expectedAgentId !== undefined) {
      await this.sessionCoordinator.withAgentLock(expectedAgentId, () =>
        this.terminateSessionUnderLock(sessionId, termination, expectedAgentId, admit),
      );
      return;
    }

    // Resolve the lock key without performing any lifecycle effects. Launch and
    // restore use the same agent key, so their publication windows finish before
    // termination can inspect or dismantle the session they are creating.
    const lockKeyOf = (): string | null => {
      const row = this.sqlite
        .prepare('SELECT id, agent_id FROM sessions WHERE id = ?')
        .get(sessionId) as { id: string; agent_id: string | null } | undefined;
      return row ? (row.agent_id ?? row.id) : null;
    };
    for (let attempt = 1; ; attempt += 1) {
      const lockKey = lockKeyOf();
      if (lockKey === null) {
        logger.warn({ sessionId }, 'Session not found, treating as already terminated');
        return;
      }
      const stopped = await this.sessionCoordinator.withAgentLock(lockKey, async () => {
        const session = this.getSession(sessionId);
        if (!session) {
          logger.warn({ sessionId }, 'Session disappeared while waiting to terminate');
          return true;
        }
        // The owner changed while this stop waited: wait again for the new owner's lock.
        if ((session.agentId ?? session.id) !== lockKey) return false;
        admit?.();
        await this.stopUnderLock(session, termination, options.usageHandoff);
        return true;
      });
      if (stopped) return;
      if (attempt === MAX_TERMINATE_OWNER_CHANGES) {
        throw new ConflictError('The session kept changing owner while it was being stopped', {
          code: 'SESSION_OWNER_CHANGED',
          sessionId,
        });
      }
    }
  }

  /**
   * Stops a session while the caller holds the lock of `lockedAgentId`. Stops nothing when the
   * session is gone or another agent owns it.
   */
  async terminateSessionUnderLock(
    sessionId: string,
    termination: SessionTerminationContext,
    lockedAgentId: string,
    admit?: () => void,
  ): Promise<void> {
    const session = this.getSession(sessionId);
    if (!session) {
      logger.warn({ sessionId }, 'Session disappeared while waiting to terminate');
      return;
    }
    if (session.agentId !== lockedAgentId) {
      logger.info(
        { sessionId, agentId: session.agentId, expectedAgentId: lockedAgentId },
        'Session belongs to another agent; not stopping it',
      );
      return;
    }
    admit?.();
    await this.stopUnderLock(session, termination);
  }

  private async stopUnderLock(
    session: SessionDto,
    termination: SessionTerminationContext,
    handoff?: UsageHandoff,
  ): Promise<void> {
    const sessionId = session.id;
    if (session.status !== 'running') {
      logger.info(
        { sessionId, status: session.status },
        'Session already stopped, treating as success',
      );
      if (session.tmuxSessionId) {
        const destroyResult = await this.terminalIO.destroyExpectedSession(
          { name: session.tmuxSessionId },
          { onUnknownError: 'retire' },
        );
        if (destroyResult.outcome === 'unknown-error') throw destroyResult.error;
      }
      this.ptyService.stopStreaming(sessionId);
      this.terminalSessionRegistry.dispose(sessionId);
      await this.sessionTerminalRuntime.releaseProviderArtifacts(sessionId);
      return;
    }

    // Durable state remains running until tmux destruction is confirmed or
    // tmux authoritatively reports that the exact session is absent.
    if (session.tmuxSessionId) {
      const destroyResult = await this.terminalIO.destroyExpectedSession(
        { name: session.tmuxSessionId },
        { onUnknownError: 'rearm', sessionId },
      );
      if (destroyResult.outcome === 'unknown-error') throw destroyResult.error;
      if (destroyResult.outcome === 'known-absent') {
        logger.warn(
          { sessionId, tmuxSessionId: session.tmuxSessionId },
          'Tmux session already gone, cleaning up database record',
        );
      }
    }

    this.ptyService.stopStreaming(sessionId);
    this.terminalSessionRegistry.dispose(sessionId);
    await this.sessionTerminalRuntime.releaseProviderArtifacts(sessionId);

    // A handoff drains the entire project once after every terminal is gone.
    const final = handoff
      ? undefined
      : await this.sessionRows.usage?.coordinator.finalCapture(sessionId);

    // Best-effort: read transcript file size at stop time to avoid per-request stat on history queries.
    // If transcript_path is NULL or stat fails (deleted file, race with auto-discovery), leave size_bytes NULL.
    let sizeBytes: number | null = null;
    if (session.transcriptPath) {
      try {
        const fileStat = await stat(session.transcriptPath);
        sizeBytes = fileStat.size;
      } catch (error) {
        logger.warn(
          { error, sessionId, transcriptPath: session.transcriptPath },
          'Could not stat transcript file for size_bytes — leaving NULL (best-effort)',
        );
      }
    }

    // The stopped-state write and the unlogged-time reset share one queued
    // transaction: a database failure rolls both back together, so the
    // durable row stays running and an explicit retry (tmux now
    // known-absent) re-runs the whole boundary instead of reporting a
    // termination whose reset silently failed. When tracking never started,
    // this runtime never activated accounting and stops lifecycle-only.
    const stoppedAt = new Date();
    const stoppedAtIso = stoppedAt.toISOString();
    const accounting = await this.txRunner.runImmediateQueued(() => {
      this.sessionRows.stopSession(sessionId, stoppedAtIso, sizeBytes, final, handoff);
      const settings = this.epicTimeStore.readActivationSettings();
      if (!settings.trackingStartedAt) {
        return null;
      }
      return this.epicTimeStore.runTerminationResetSync({
        sessionId,
        agentId: session.agentId,
        trackingStartedAt: settings.trackingStartedAt,
        deliveryKey: EPIC_TIME_DELIVERY_KEY,
        now: stoppedAt,
        excludedProjectIds: this.gate.listRemoteOwnedProjectIds(),
      });
    });

    logger.info({ sessionId }, 'Session terminated');

    // EventsService.publish uses synchronous emission. Keeping publication in
    // the locked branch cannot acquire the coordinator re-entrantly.
    await this.eventsService.publish('session.stopped', { sessionId, ...termination });

    if (session.agentId) {
      try {
        await this.eventsService.publish('session.presence.changed', {
          agentId: session.agentId,
          online: false,
          sessionId: null,
        });
      } catch (error) {
        logger.warn(
          { error, agentId: session.agentId, sessionId },
          'Failed to broadcast presence update',
        );
      }
    }

    if (accounting && accounting.deletedSegments > 0 && accounting.workspaceId) {
      try {
        await this.eventsService.publish('epic.time.scope.invalidated', {
          workspaceId: accounting.workspaceId,
        });
      } catch (error) {
        logger.warn(
          { error, agentId: session.agentId, sessionId },
          'Failed to broadcast Epic-time scope invalidation after termination reset',
        );
      }
    }
  }

  async getAgentSessionHistory(
    agentId: string,
    projectId: string,
    cursor: string | undefined,
    limit: number,
    scope: SessionListScope = 'agent',
  ): Promise<SessionHistoryResponseDto> {
    const agent = await this.storage.getAgent(agentId);
    if (agent.projectId !== projectId) {
      throw agentProjectMismatch(agentId, projectId, 'PROJECT_MISMATCH');
    }

    const clampedLimit = Math.min(Math.max(1, limit), 100);
    const sortExpr = SESSION_RECENCY_SORT;
    const selectCols = `id, agent_id, ${ownerNameColumn('sessions')} AS agent_name,
      provider_session_id, provider_name_at_launch, status, started_at, ended_at, last_activity_at,
      size_bytes, transcript_path, name`;
    const owners = this.sessionRows.ownerFilter(agentId, scope);
    const historyFilter = `${owners.where()} AND kind = 'session' AND status IN ('stopped','failed')`;

    // Total count uses base filters only — no cursor predicate (stable across pages)
    const { cnt: total } = this.sqlite
      .prepare(`SELECT COUNT(*) as cnt FROM sessions WHERE ${historyFilter}`)
      .get(owners.params) as { cnt: number };

    // Decode opaque cursor
    let cursorSortKey: string | null = null;
    let cursorId: string | null = null;
    if (cursor) {
      try {
        const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf-8')) as {
          s: string;
          i: string;
        };
        cursorSortKey = decoded.s;
        cursorId = decoded.i;
      } catch {
        // Malformed cursor — treat as first page
      }
    }

    const afterCursor = cursorSortKey && cursorId;
    const rows = this.sqlite
      .prepare(
        `SELECT ${selectCols} FROM sessions
         WHERE ${historyFilter}
           ${afterCursor ? `AND (${sortExpr} < @sort OR (${sortExpr} = @sort AND id < @id))` : ''}
         ORDER BY ${sortExpr} DESC, id DESC
         LIMIT @take`,
      )
      .all({
        ...owners.params,
        take: clampedLimit + 1,
        ...(afterCursor ? { sort: cursorSortKey, id: cursorId } : {}),
      }) as HistorySessionRow[];

    const hasMore = rows.length > clampedLimit;
    const pageRows = hasMore ? rows.slice(0, clampedLimit) : rows;

    // Lazy size backfill — bounded to current page, best-effort
    const now = new Date().toISOString();
    for (const row of pageRows) {
      if (row.size_bytes === null && row.transcript_path !== null) {
        try {
          const fileStat = await stat(row.transcript_path);
          this.sqlite
            .prepare(`UPDATE sessions SET size_bytes = ?, updated_at = ? WHERE id = ?`)
            .run(fileStat.size, now, row.id);
          row.size_bytes = fileStat.size;
        } catch {
          // best-effort — leave NULL
        }
      }
    }

    let nextCursor: string | null = null;
    if (hasMore && pageRows.length > 0) {
      const last = pageRows[pageRows.length - 1];
      const sortKey = last.last_activity_at ?? last.ended_at ?? last.started_at;
      nextCursor = Buffer.from(JSON.stringify({ s: sortKey, i: last.id })).toString('base64url');
    }

    const items: SessionHistoryItemDto[] = pageRows.map((row) => ({
      id: row.id,
      agentId: row.agent_id,
      agentName: row.agent_name,
      providerSessionId: row.provider_session_id ?? null,
      providerNameAtLaunch: row.provider_name_at_launch,
      status: row.status,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      lastActivityAt: row.last_activity_at,
      sizeBytes: row.size_bytes,
      transcriptAvailable: row.transcript_path !== null,
      name: row.name ?? null,
    }));

    return { items, nextCursor, hasMore, total };
  }

  /**
   * Running sessions that already have a persisted transcript path — the inputs
   * needed to re-attach a transcript watcher after a local-app restart.
   *
   * The transcript watcher only otherwise starts on `session.started` (i.e. when a
   * session is launched), so without rehydration, sessions that were already
   * running before boot lose live `session.transcript.updated` events until they
   * are reopened. See {@link TranscriptWatcherRehydrator}.
   */
  listRunningTranscriptSessions(): Array<{
    sessionId: string;
    transcriptPath: string;
    providerName: string;
    providerSessionId: string | null;
  }> {
    const rows = this.sqlite
      .prepare(
        `SELECT id, transcript_path, provider_name_at_launch, provider_session_id
         FROM sessions
         WHERE status = 'running'
           AND transcript_path IS NOT NULL
           AND provider_name_at_launch IS NOT NULL`,
      )
      .all() as Array<{
      id: string;
      transcript_path: string | null;
      provider_name_at_launch: string | null;
      provider_session_id: string | null;
    }>;
    return rows
      .filter((r) => r.transcript_path && r.provider_name_at_launch)
      .map((r) => ({
        sessionId: r.id,
        transcriptPath: r.transcript_path!,
        providerName: r.provider_name_at_launch!,
        providerSessionId: r.provider_session_id ?? null,
      }));
  }

  /** Throws when tmux gives no clear answer: callers can retire a session on false. */
  async hasLiveTerminal(session: SessionDto): Promise<boolean> {
    if (!session.tmuxSessionId) return false;
    const presence = await this.terminalIO.checkSession({ name: session.tmuxSessionId });
    if (presence === 'unknown') throw new TerminalCheckFailedError();
    return presence === 'alive';
  }

  /** A replay under the agent lock must never restart work whose terminal disappeared. */
  async reconcileForkChild(child: SessionDto, admit: () => void): Promise<SessionDto> {
    if (child.status !== 'running' || (await this.hasLiveTerminal(child))) return child;
    const stopped = await this.txRunner.runImmediateQueued(() => {
      admit();
      const current = this.sessionRows.getSession(child.id);
      if (
        !current ||
        current.agentId !== child.agentId ||
        current.tmuxSessionId !== child.tmuxSessionId
      ) {
        throw new ConflictError('The original child session changed.', {
          code: 'TRACK_FORK_CHILD_MISSING',
        });
      }
      if (current.status !== 'running') return current;
      this.sessionRows.stopOrphan(child.id, new Date().toISOString());
      return this.sessionRows.getSession(child.id)!;
    });
    await this.sessionTerminalRuntime.releaseProviderArtifacts(child.id);
    return stopped;
  }

  /**
   * Get session by ID
   */
  getSession(sessionId: string): SessionDto | null {
    const session = this.sessionRows.getSession(sessionId);
    if (!session) logger.debug({ sessionId }, 'Session not found in database');
    return session;
  }

  /**
   * List all active sessions
   */
  async listActiveSessions(
    projectId?: string,
    allowedAgentIds?: Set<string>,
  ): Promise<SessionDto[]> {
    let sessions = this.sessionRows.listActiveSessions();

    if (projectId) {
      let agentSet = allowedAgentIds;
      if (!agentSet) {
        const agents = await this.storage.listAgents(projectId, 'all');
        agentSet = new Set(agents.items.map((agent) => agent.id));
      }
      sessions = sessions.filter((session) => session.agentId && agentSet!.has(session.agentId));
    }

    return sessions;
  }

  listRunningSessionIdentities(): RunningSessionIdentity[] {
    return this.sessionRows.listRunningSessionIdentities();
  }

  /**
   * Get active session for a specific agent (fast DB-only check, no tmux validation)
   * Returns the session if found, null otherwise
   */
  getActiveSessionForAgent(agentId: string): SessionDto | null {
    return this.sessionRows.getActiveSessionForAgent(agentId);
  }

  /**
   * Fast check for active sessions in a project (no tmux validation)
   * Used by import guard to quickly detect if sessions need to be stopped
   */
  getActiveSessionsForProject(projectId: string): SessionDto[] {
    return this.sessionRows.getActiveSessionsForProject(projectId);
  }

  /**
   * Get agent presence: map agentId to session info
   * Returns map of agentId → { online: boolean, sessionId?: string }
   */
  async getAgentPresence(projectId?: string): Promise<Map<string, AgentPresenceEntry>> {
    let allowedAgentIds: Set<string> | undefined;
    if (projectId) {
      const agents = await this.storage.listAgents(projectId, 'all');
      allowedAgentIds = new Set(agents.items.map((agent) => agent.id));
    }

    const activeSessions = await this.listActiveSessions(projectId, allowedAgentIds);

    const sessionAgentMappings = activeSessions
      .filter((s) => s.agentId)
      .map((s) => ({ sessionId: s.id, agentId: s.agentId! }));

    const aggregated = aggregatePresence(
      this.terminalSessionRegistry,
      sessionAgentMappings,
      allowedAgentIds,
    );

    const presenceMap = new Map<string, AgentPresenceEntry>();

    for (const session of activeSessions) {
      if (session.agentId) {
        const agg = aggregated.get(session.agentId);
        const turnActivityState = session.activityState ?? null;
        const activityState = agg?.activityState ?? turnActivityState;
        const busy = isTurnBusy({ turnActivityState, activityState });
        const recentSteps = busy
          ? (this.sessionSteps?.get(session.id).map((step) => step.label) ?? [])
          : [];
        presenceMap.set(session.agentId, {
          online: true,
          sessionId: session.id,
          activityState,
          lastActivityAt: agg?.lastActivityAt ?? session.lastActivityAt ?? null,
          busySince: agg?.busySince ?? session.busySince ?? null,
          idleSince: agg?.idleSince ?? null,
          currentActivityTitle: busy
            ? (this.sessionSteps?.getActivityTitle(session.id) ?? null)
            : null,
          recentSteps,
          pendingQuestion:
            !!this.pendingQuestions &&
            (this.pendingQuestions.hasPendingQuestion(session.id) ||
              this.pendingQuestions
                .getLogEntries(session.id)
                .some((entry) => entry.kind === 'question')),
          turnActivityState,
          turnBusySince: session.busySince ?? null,
        });
      }
    }

    if (allowedAgentIds) {
      for (const agentId of allowedAgentIds) {
        if (!presenceMap.has(agentId)) {
          presenceMap.set(agentId, { online: false });
        }
      }
    }

    return presenceMap;
  }

  requireSessionWithAgent(sessionId: string): SessionDto & { agentId: string } {
    const session = this.getSession(sessionId);
    if (!session) {
      throw new NotFoundError('Session', sessionId);
    }
    if (!session.agentId) {
      throw new ForbiddenError('PROJECT_MISMATCH', {
        code: 'SESSION_PROJECT_MISMATCH',
        sessionId,
      });
    }
    return { ...session, agentId: session.agentId };
  }

  /**
   * Shared ownership guard for session-id-centric mutations (rename / delete
   * record) over BOTH the REST controllers and the mobile cloud-tunnel RPCs.
   * Centralizing it here prevents the two transports' guards from drifting.
   *
   * Chain (mirrors the original REST controller logic):
   *   (1) session exists                  → NotFoundError ('not_found', 404)
   *   (2) session.agentId present         → ForbiddenError ('forbidden', 403)
   *   (3) agent.projectId === projectId   → ForbiddenError ('forbidden', 403)
   *
   * Throws domain `AppError`s (not NestJS HTTP exceptions) so the tunnel's
   * `toJsonRpcError` preserves the domain code under `error.data.code`; the REST
   * layer's global `AllExceptionsFilter` maps the same errors to 404/403.
   * Returns the loaded session so callers can layer extra checks (e.g. delete's
   * running-status guard).
   */
  async validateSessionInProject(
    sessionId: string,
    projectId: string,
  ): Promise<SessionDto & { agentId: string }> {
    const session = this.requireSessionWithAgent(sessionId);
    const agent = await this.storage.getAgent(session.agentId);
    if (agent.projectId !== projectId) {
      throw sessionProjectMismatch(sessionId, projectId, 'PROJECT_MISMATCH');
    }
    return session;
  }

  updateName(sessionId: string, name: string | null): SessionDto {
    const trimmed = name?.trim() || null;
    const row = this.sessionRows.getSessionTreeRow(sessionId);
    if (row && isBeforeRollbackRecord(row)) {
      throw new ConflictError('A Before rollback record cannot be renamed', {
        code: 'BEFORE_ROLLBACK_NOT_RENAMABLE',
        sessionId,
      });
    }

    if (trimmed !== null && trimmed.length > 120) {
      throw new ValidationError('Session name must be 120 characters or fewer', {
        sessionId,
        length: trimmed.length,
      });
    }

    const now = new Date().toISOString();
    const changes = this.sessionRows.updateName(sessionId, trimmed, now);

    if (changes === 0) {
      throw new NotFoundError('Session', sessionId);
    }

    const updated = this.getSession(sessionId);
    if (!updated) {
      throw new NotFoundError('Session', sessionId);
    }
    return updated;
  }

  async hardDeleteRecord(sessionId: string): Promise<{ deleted: boolean }> {
    const session = this.getSession(sessionId);
    if (session?.status === 'running') {
      throw new ValidationError('Cannot delete a running session', { sessionId });
    }

    await this.sessionRows.usage?.coordinator.drainPending({ sessionIds: [sessionId] });
    return this.txRunner.runImmediateQueued(() => {
      // A restore can win while a pending source is read.
      if (this.getSession(sessionId)?.status === 'running')
        throw new ValidationError('Cannot delete a running session', { sessionId });
      return { deleted: this.sessionRows.deleteRecord(sessionId) };
    });
  }

  /**
   * Inject text into an active session's tmux pane and submit it.
   * Uses bracketed paste + Enter to improve reliability across provider TUIs.
   * Throttles per agent to avoid overlapping pastes.
   */
  async injectTextIntoSession(
    sessionId: string,
    text: string,
  ): Promise<{ confirmed: boolean; method?: string }> {
    const session = this.getSession(sessionId);
    if (!session) {
      throw new NotFoundException(`Session not found: ${sessionId}`);
    }

    if (session.status !== 'running') {
      throw new ValidationError(`Session is not running: ${sessionId}`, {
        sessionId,
        status: session.status,
      });
    }

    if (!session.tmuxSessionId) {
      throw new ValidationError(`Session has no tmux session: ${sessionId}`, {
        sessionId,
      });
    }

    logger.info({ sessionId, tmuxSessionId: session.tmuxSessionId }, 'Injecting text into session');

    const agentId = session.agentId ?? undefined;
    const behavior = agentId
      ? await this.providerAdapterFactory.getRuntimePromptBehaviorForAgent(agentId)
      : undefined;
    const postPasteDelayMs = behavior?.postPasteDelayMs;

    if (!agentId) {
      // deliverImmediate: no agent context, no gap enforcement possible
      const result = await this.terminalIO.deliverImmediate({ name: session.tmuxSessionId }, text, {
        submitKeys: ['Enter'],
        postPasteDelayMs,
      });
      return { confirmed: result.confirmed, method: result.method };
    }

    const result = await this.terminalIO.deliver({ name: session.tmuxSessionId }, text, {
      agentId,
      submitKeys: ['Enter'],
      postPasteDelayMs,
      inputPromptMarker: behavior?.inputPromptMarker,
    });

    return { confirmed: result.confirmed, method: result.method };
  }
}
