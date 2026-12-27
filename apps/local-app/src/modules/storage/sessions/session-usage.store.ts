import { NATIVE_CHILD_PROVIDERS } from '../../session-usage/usage-source';
import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gte, inArray, lt, or, sql, type SQL } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { trackScopePredicate } from '../db/track-scope-predicate';
import type { TrackScope } from '../models/track-scope';
import { DB_CONNECTION } from '../db/db.provider';
import { USAGE_LIMITATIONS as L } from '../../session-usage/usage-limitations';
import { agents, sessions, usageRunModels as models, usageRuns as runs } from '../db/schema';
import { getRawSqliteClient } from '../db/sqlite-raw';
import { ProjectWriteGate, type UsageHandoff } from '../write-gate/project-write-gate';

export type UsageRun = typeof runs.$inferSelect;
export type UsageRunModel = typeof models.$inferSelect;
/** The capture states of a run that has not been closed yet. */
export const UNFINISHED_RUN_STATES: readonly UsageRun['captureState'][] = ['open', 'final_pending'];
type ClosedState = Exclude<UsageRun['captureState'], 'open'>;
interface RunEnd {
  endReason: string;
  state?: ClosedState;
  endedAt?: string;
}

export type OpenUsageRun = Omit<
  typeof runs.$inferInsert,
  | 'id'
  | 'ordinal'
  | 'endedAt'
  | 'endReason'
  | 'captureState'
  | 'revision'
  | 'updatedAt'
  | 'lastGood'
  | 'carried'
> & { previousState?: ClosedState };

export interface UsageBinding {
  sourceKey: string;
  baseline?: unknown;
  checkpoint?: unknown;
  configuredModel?: string | null;
  configuredEffort?: string | null;
  limitations?: string[];
}

export interface UsageCapture {
  runId: string;
  sourceKey: string;
  expectedRevision: number;
  handoff?: UsageHandoff;
  models: readonly Omit<UsageRunModel, 'runId'>[];
  lastGood: unknown;
  carried?: unknown;
  baseline?: unknown;
  checkpoint?: unknown;
  state?: ClosedState;
  limitations?: string[];
}

/** A run with the distinct phases that its recorded work and reviews belong to. */
export interface RunLink {
  runId: string;
  phaseIds: string[];
  /** The phases that the run is linked to only through remediation epics. */
  correctionPhaseIds: string[];
}

/** Settled agent time of one run on one phase and UTC start day. Never 0. */
export interface RunTime {
  runId: string;
  /** Null: a backlog epic, an epic with no phase, or no epic. */
  phaseId: string | null;
  /** True when the root of the epic is a remediation epic. */
  correction: boolean;
  day: string;
  ms: number;
}

/** Settled time of one epic. Null `runId`: the time is older than the first run of its session. */
export interface EpicRunTime {
  runId: string | null;
  day: string;
  ms: number;
}

export type CleanupScope = { sessionIds: string[] } | { agentIds: string[] } | { trackId: string };

export interface UsageFilter {
  runId?: string;
  projectId: string;
  sessionIds?: string[];
  agentIds?: string[];
  trackId?: string;
  sourceKey?: string;
}

function revisionChange() {
  return { revision: sql`${runs.revision} + 1`, updatedAt: new Date().toISOString() };
}

function scope(filter: UsageFilter) {
  return and(
    eq(runs.projectId, filter.projectId),
    filter.runId !== undefined ? eq(runs.id, filter.runId) : undefined,
    filter.sessionIds && inArray(runs.sessionId, filter.sessionIds),
    filter.agentIds && inArray(runs.agentId, filter.agentIds),
    filter.trackId !== undefined ? eq(runs.trackId, filter.trackId) : undefined,
    filter.sourceKey !== undefined ? eq(runs.sourceKey, filter.sourceKey) : undefined,
  );
}

@Injectable()
export class SessionUsageStore {
  constructor(
    @Inject(DB_CONNECTION) private readonly db: BetterSQLite3Database,
    private readonly gate: ProjectWriteGate,
  ) {}

  private readonly closeListeners = new Set<(runId: string) => void>();

  onRunClosed(listener: (runId: string) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  private notifyClosed(runId: string): void {
    if (!this.closeListeners.size) return;
    // Immediate and queued callers both finish their synchronous transaction
    // before this microtask. A rolled-back close must keep its trailing timer.
    queueMicrotask(() => {
      if (!this.closeListeners.size || !getRawSqliteClient(this.db).open) return;
      if (this.getRunSync(runId)?.captureState === 'open') return;
      for (const listener of this.closeListeners) listener(runId);
    });
  }

  // Both immediate and queued callers own the transaction, including replacement of model rows.
  private requireTransaction(): void {
    if (!getRawSqliteClient(this.db).inTransaction) {
      throw new Error('Usage writes require a caller transaction');
    }
  }

  private owner(runId: string): string | undefined {
    return this.db.select({ projectId: runs.projectId }).from(runs).where(eq(runs.id, runId)).get()
      ?.projectId;
  }

  openRunSync({ previousState, ...input }: OpenUsageRun): UsageRun {
    this.requireTransaction();
    this.gate.assertWritable(input.projectId);
    const previous = this.currentRunSync(input.sessionId);
    if (previous && previous.projectId !== input.projectId)
      throw new Error('Usage session belongs to another project');
    if (previous?.captureState === 'open') {
      this.closeRunSync(previous.id, {
        endReason: input.kind,
        state: previousState,
        endedAt: input.startedAt,
      });
    }
    return this.db
      .insert(runs)
      .values({
        ...input,
        checkpoint:
          input.checkpoint ??
          (NATIVE_CHILD_PROVIDERS.includes(input.providerName?.toLowerCase() ?? '')
            ? { v: 2, children: {} }
            : null),
        id: randomUUID(),
        ordinal: (previous?.ordinal ?? -1) + 1,
        updatedAt: new Date().toISOString(),
      })
      .returning()
      .get();
  }

  /**
   * Gives a run its first source. An ended run still takes it while it is
   * pending and no later run of its session exists.
   */
  completeBindingSync(runId: string, binding: UsageBinding): boolean {
    this.requireTransaction();
    this.gate.assertWritable(this.owner(runId));
    const latest = sql`NOT EXISTS (SELECT 1 FROM usage_runs later
      WHERE later.session_id = usage_runs.session_id AND later.ordinal > usage_runs.ordinal)`;
    return (
      this.db
        .update(runs)
        .set({
          sourceKey: binding.sourceKey,
          baseline: binding.baseline,
          checkpoint: binding.checkpoint ?? undefined,
          configuredModel: binding.configuredModel,
          configuredEffort: binding.configuredEffort,
          limitations: binding.limitations,
          ...revisionChange(),
        })
        .where(
          and(
            eq(runs.id, runId),
            sql`${runs.sourceKey} IS NULL`,
            or(eq(runs.captureState, 'open'), and(eq(runs.captureState, 'final_pending'), latest)),
          ),
        )
        .run().changes === 1
    );
  }

  failLaunchSync(sessionId: string, endedAt: string): void {
    this.requireTransaction();
    const run = this.db
      .select({ id: runs.id, projectId: runs.projectId, lastGood: runs.lastGood })
      .from(runs)
      .innerJoin(sessions, eq(sessions.id, runs.sessionId))
      .where(
        and(
          eq(runs.sessionId, sessionId),
          eq(runs.captureState, 'open'),
          inArray(sessions.status, ['failed', 'stopped']),
          eq(sessions.updatedAt, endedAt),
        ),
      )
      .get();
    if (!run) return;
    this.gate.assertLaunchCompensationAllowed(run.projectId);
    this.closeOpenRun(run.id, {
      endedAt,
      endReason: 'failed_launch',
      state: run.lastGood === null ? 'unavailable' : 'partial',
    });
  }

  closeRunSync(runId: string, end: RunEnd, handoff?: UsageHandoff): boolean {
    this.requireTransaction();
    const owner = this.owner(runId);
    if (!owner) return false;
    this.gate.assertUsageWritable(owner, handoff);
    return this.closeOpenRun(runId, end);
  }

  private closeOpenRun(runId: string, end: RunEnd): boolean {
    const change = revisionChange();
    const closed =
      this.db
        .update(runs)
        .set({
          ...change,
          endedAt: end.endedAt ?? change.updatedAt,
          endReason: end.endReason,
          captureState: end.state ?? 'final_pending',
        })
        .where(and(eq(runs.id, runId), eq(runs.captureState, 'open')))
        .run().changes === 1;
    if (closed) this.notifyClosed(runId);
    return closed;
  }

  canCapture(projectId: string, handoff?: UsageHandoff): boolean {
    return this.gate.canWriteUsage(projectId, handoff);
  }

  writeCaptureSync(input: UsageCapture): boolean {
    this.requireTransaction();
    const projectId = this.owner(input.runId);
    if (!projectId || !this.canCapture(projectId, input.handoff)) return false;
    this.gate.assertUsageWritable(projectId, input.handoff);
    const changed = this.db
      .update(runs)
      .set({
        ...revisionChange(),
        lastGood: input.lastGood,
        carried: input.carried,
        baseline: input.baseline,
        checkpoint: input.checkpoint,
        captureState: input.state,
        limitations: input.limitations,
      })
      .where(
        and(
          eq(runs.id, input.runId),
          eq(runs.sourceKey, input.sourceKey),
          inArray(runs.captureState, UNFINISHED_RUN_STATES),
          eq(runs.revision, input.expectedRevision),
        ),
      )
      .run().changes;
    if (!changed) return false;
    this.db.delete(models).where(eq(models.runId, input.runId)).run();
    if (input.models.length) {
      this.db
        .insert(models)
        .values(input.models.map((row) => ({ ...row, runId: input.runId })))
        .run();
    }
    return true;
  }

  sealPendingSync(filter: UsageFilter, limitation: string, handoff?: UsageHandoff): number {
    this.requireTransaction();
    this.gate.assertUsageWritable(filter.projectId, handoff);
    return this.seal(filter, limitation);
  }

  // The binding has just been deleted in this transaction. The gate refresh
  // happens after commit, so its in-memory map still names the former owner.
  sealOwnerLostSync(projectId: string): void {
    this.requireTransaction();
    if (this.gate.getRemoteOwner(projectId)?.state !== 'detaching')
      throw new Error('Owner loss requires a detaching project');
    if (
      getRawSqliteClient(this.db)
        .prepare('SELECT 1 FROM remote_project_bindings WHERE project_id=?')
        .get(projectId)
    )
      throw new Error('Project is still remote-owned');
    this.seal({ projectId }, L.ownerLost);
  }

  private seal(filter: UsageFilter, limitation: string): number {
    const change = revisionChange();
    const sealed = this.db
      .update(runs)
      .set({
        ...change,
        captureState: 'partial',
        endedAt: sql`coalesce(${runs.endedAt}, ${change.updatedAt})`,
        limitations: sql`CASE WHEN EXISTS (SELECT 1 FROM json_each(${runs.limitations}) WHERE value = ${limitation})
        THEN ${runs.limitations} ELSE json_insert(${runs.limitations}, '$[#]', ${limitation}) END`,
      })
      .where(and(scope(filter), inArray(runs.captureState, UNFINISHED_RUN_STATES)))
      .returning({ id: runs.id })
      .all();
    for (const { id } of sealed) this.notifyClosed(id);
    return sealed.length;
  }

  sealSessionsSync(sessionIds: string[]): void {
    if (!sessionIds.length) return;
    this.requireTransaction();
    const projects = this.db
      .selectDistinct({ id: runs.projectId })
      .from(runs)
      .where(
        and(inArray(runs.sessionId, sessionIds), inArray(runs.captureState, UNFINISHED_RUN_STATES)),
      )
      .all();
    for (const project of projects)
      this.sealPendingSync({ projectId: project.id, sessionIds }, L.sourceGoneAtCleanup);
  }

  /**
   * Closes open runs whose session row is no longer running. The stop write
   * closes its run in the same transaction, so only rows from an older version
   * or a forced recovery remain here.
   */
  closeAbandonedRunsSync(now: string): number {
    this.requireTransaction();
    const abandoned = this.db
      .select({ id: runs.id, projectId: runs.projectId, endedAt: sessions.endedAt })
      .from(runs)
      .leftJoin(sessions, eq(sessions.id, runs.sessionId))
      .where(
        and(
          eq(runs.captureState, 'open'),
          sql`(${sessions.id} IS NULL OR ${sessions.status} IN ('stopped','failed'))`,
        ),
      )
      .all()
      .filter((run) => this.gate.isWritable(run.projectId));
    let closed = 0;
    for (const run of abandoned) {
      if (this.closeRunSync(run.id, { endReason: 'session_ended', endedAt: run.endedAt ?? now }))
        closed += 1;
    }
    return closed;
  }

  boundTranscriptPathsSync(paths: string[]): Set<string> {
    const rows = this.db
      .select({ path: sessions.transcriptPath })
      .from(sessions)
      .where(inArray(sessions.transcriptPath, paths))
      .all();
    return new Set(rows.flatMap(({ path }) => (path ? [path] : [])));
  }

  boundSourceSync(sessionId: string) {
    return this.db
      .select({
        transcriptPath: sessions.transcriptPath,
        providerSessionId: sessions.providerSessionId,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get();
  }

  pendingForCleanupSync(target: CleanupScope): UsageRun[] {
    // Scope through current session ownership: historical launch snapshots may
    // name a different agent after a family restore or template replacement.
    const ids =
      'sessionIds' in target
        ? target.sessionIds
        : this.db
            .select({ id: sessions.id })
            .from(sessions)
            .innerJoin(agents, eq(sessions.agentId, agents.id))
            .where(
              'trackId' in target
                ? eq(agents.trackId, target.trackId)
                : inArray(agents.id, target.agentIds),
            );
    return this.db
      .select()
      .from(runs)
      .where(and(eq(runs.captureState, 'final_pending'), inArray(runs.sessionId, ids)))
      .all()
      .filter((run) => this.gate.isWritable(run.projectId));
  }

  getRunSync(runId: string): UsageRun | undefined {
    return this.db.select().from(runs).where(eq(runs.id, runId)).get();
  }

  currentRunSync(sessionId: string): UsageRun | undefined {
    return this.db
      .select()
      .from(runs)
      .where(eq(runs.sessionId, sessionId))
      .orderBy(desc(runs.ordinal))
      .limit(1)
      .get();
  }

  unfinishedRunsSync(projectId: string): UsageRun[] {
    return this.db
      .select()
      .from(runs)
      .where(and(eq(runs.projectId, projectId), inArray(runs.captureState, UNFINISHED_RUN_STATES)))
      .orderBy(runs.updatedAt, runs.id)
      .all();
  }

  /** The open run of a session in this project, or null. */
  openRunIdSync(sessionId: string, projectId: string): string | null {
    const run = this.db
      .select({ id: runs.id, projectId: runs.projectId, endedAt: runs.endedAt })
      .from(runs)
      .where(eq(runs.sessionId, sessionId))
      .orderBy(desc(runs.ordinal))
      .limit(1)
      .get();
    return run && run.endedAt === null && run.projectId === projectId ? run.id : null;
  }

  /**
   * The runs with at least one phase, each with all of its phases: of the given runs, or every run
   * linked to one phase. The link rules are in docs/project-analytics.md, "Usage runs and work".
   */
  listRunLinks(
    projectId: string,
    filter: { runIds: readonly string[] } | { phaseId: string },
  ): RunLink[] {
    if ('runIds' in filter && !filter.runIds.length) return [];
    const selected =
      'runIds' in filter
        ? sql`SELECT value FROM json_each(${JSON.stringify(filter.runIds)})`
        : this.runsUnderPhase(projectId, filter.phaseId);
    // No index covers gate_events.run_id. The set of selected runs is built once, so the gate
    // branch reads the project's gate rows once and not once per run.
    const rows = this.db.all<{ runId: string; phaseId: string; correction: number }>(sql`
      WITH selected(run_id) AS MATERIALIZED (${selected}),
      -- root_id gives the phase. work_root_id is the root of the changed or reviewed epic: a review
      -- row names the phase, also when the review covers only a remediation epic or its task.
      links(run_id, root_id, work_root_id) AS MATERIALIZED (
        SELECT actor_run_id, root_epic_id, root_epic_id
        FROM work_events INDEXED BY work_events_project_actor_run_idx
        WHERE project_id=${projectId} AND actor_run_id IN (SELECT run_id FROM selected)
        UNION
        SELECT g.run_id, covered.phase_root_id, coalesce((
          SELECT h.root_epic_id FROM work_events h INDEXED BY work_events_project_epic_idx
          WHERE h.project_id=${projectId} AND h.epic_id=covered.epic_id
          ORDER BY h.occurred_at DESC, h.recorded_at DESC, h.id DESC LIMIT 1), covered.epic_id)
        FROM gate_events g CROSS JOIN gate_events covered
          ON covered.project_id=g.project_id AND covered.request_id=g.request_id
          AND covered.fact='request_epic'
        WHERE g.project_id=${projectId} AND g.fact IN ('request','reply')
          AND g.run_id IN (SELECT run_id FROM selected)
      ),
      ${this.rootPhases(
        projectId,
        sql`SELECT root_id FROM links UNION ALL SELECT work_root_id FROM links`,
      )}
      SELECT links.run_id AS runId, phases.phase_id AS phaseId,
        MIN(phases.correction OR work.kind IS 'remediation') AS correction
      FROM links JOIN phases ON phases.root_id=links.root_id
      LEFT JOIN roots work ON work.id=links.work_root_id
      WHERE phases.phase_id IS NOT NULL
      GROUP BY links.run_id, phases.phase_id
      ORDER BY runId, phaseId
    `);
    const links = new Map<string, RunLink>();
    for (const { runId, phaseId, correction } of rows) {
      const link = links.get(runId) ?? { runId, phaseIds: [], correctionPhaseIds: [] };
      link.phaseIds.push(phaseId);
      if (correction) link.correctionPhaseIds.push(phaseId);
      links.set(runId, link);
    }
    const found = [...links.values()];
    return 'phaseId' in filter
      ? found.filter((link) => link.phaseIds.includes(filter.phaseId))
      : found;
  }

  /**
   * The settled time of every run in the project, by phase and day, with the time of deleted epics.
   * The rules are in docs/project-analytics.md, "Run time".
   */
  listRunTimes(projectId: string): RunTime[] {
    const rows = this.db.all<Omit<RunTime, 'correction'> & { correction: number }>(sql`
      WITH RECURSIVE tree(epic_id, root_id) AS (
        SELECT id, id FROM epics WHERE project_id=${projectId} AND parent_id IS NULL
        UNION ALL
        SELECT e.id, tree.root_id FROM epics e JOIN tree ON e.parent_id=tree.epic_id
      ),
      times(run_id, root_id, day, ms) AS MATERIALIZED (
        SELECT live.run_id, tree.root_id, live.day, live.ms
        FROM (${this.settledRunTime(projectId)}) live
        LEFT JOIN tree ON tree.epic_id=live.epic_id
        WHERE live.run_id IS NOT NULL
        UNION ALL
        SELECT entry.value->>'runId', w.root_epic_id, entry.value->>'day', entry.value->>'ms'
        FROM work_events w CROSS JOIN json_each(
          CASE WHEN json_valid(w.detail_json) THEN w.detail_json END, '$.runs') entry
        WHERE w.project_id=${projectId} AND w.fact='epic_deleted'
          AND entry.value->>'runId' IS NOT NULL
      ),
      ${this.rootPhases(projectId, sql`SELECT root_id FROM times`)}
      SELECT times.run_id AS runId, phases.phase_id AS phaseId,
        coalesce(phases.correction, 0) AS correction, times.day AS day, SUM(times.ms) AS ms
      FROM times LEFT JOIN phases ON phases.root_id=times.root_id
      GROUP BY 1, 2, 3, 4
      ORDER BY 1, 4, 2, 3
    `);
    return rows.map((row) => ({ ...row, correction: row.correction === 1 }));
  }

  /** The settled time of exactly this live epic, without its children. */
  epicRunTimesSync(projectId: string, epicId: string): EpicRunTime[] {
    return this.db.all<EpicRunTime>(sql`
      SELECT run_id AS runId, day, ms FROM (${this.settledRunTime(projectId, epicId)})
      ORDER BY day, runId`);
  }

  /** The filter must stay equal to the one of `EpicTimeStore.sumSettledDurations`. */
  private settledRunTime(projectId: string, epicId?: string) {
    return sql`
      SELECT s.epic_id, (
          SELECT r.id FROM usage_runs r
          WHERE r.project_id=s.project_id AND r.session_id=s.session_id_snapshot
            AND r.started_at<=s.started_at
          ORDER BY r.started_at DESC, r.ordinal DESC LIMIT 1) AS run_id,
        substr(s.started_at, 1, 10) AS day, SUM(s.duration_ms) AS ms
      FROM epic_time_segments s
      WHERE s.project_id=${projectId} AND s.closed_at IS NOT NULL AND s.team_batch_id IS NULL
        ${epicId === undefined ? sql`` : sql`AND s.epic_id=${epicId}`}
      GROUP BY s.epic_id, run_id, day
      HAVING SUM(s.duration_ms) > 0`;
  }

  /**
   * The CTEs `roots` and `phases` for the given root IDs. A backlog root has no row in `phases`. A
   * remediation root with no recorded source has a NULL `phase_id`.
   */
  private rootPhases(projectId: string, rootIds: SQL) {
    return sql`
      -- A live root has its current kind. Any other root has the kind of its latest row as a root.
      roots(id, kind) AS MATERIALIZED (
        SELECT r.root_id, CASE WHEN e.id IS NOT NULL THEN e.kind ELSE (
          SELECT h.root_kind FROM work_events h INDEXED BY work_events_project_epic_idx
          WHERE h.project_id=${projectId} AND h.epic_id=r.root_id AND h.root_epic_id=r.root_id
          ORDER BY h.occurred_at DESC, h.recorded_at DESC, h.id DESC LIMIT 1) END
        FROM (SELECT DISTINCT root_id FROM (${rootIds}) WHERE root_id IS NOT NULL) r
        LEFT JOIN epics e ON e.id=r.root_id AND e.project_id=${projectId} AND e.parent_id IS NULL
      ),
      phases(root_id, phase_id, correction) AS MATERIALIZED (
        SELECT id, CASE WHEN kind='remediation' THEN (
          SELECT c.remediates_epic_id FROM work_events c INDEXED BY work_events_project_epic_idx
          WHERE c.project_id=${projectId} AND c.epic_id=roots.id AND c.fact='epic_created') ELSE id END,
          kind IS 'remediation'
        FROM roots WHERE kind IS NOT 'backlog'
      )`;
  }

  /** Every run that can be linked to the phase. The link rules then decide which ones are. */
  private runsUnderPhase(projectId: string, phaseId: string) {
    const roots = sql`(SELECT ${phaseId} UNION ALL
      SELECT epic_id FROM work_events INDEXED BY work_events_project_remediates_idx
      WHERE project_id=${projectId} AND remediates_epic_id=${phaseId}
        AND fact='epic_created' AND epic_id=root_epic_id)`;
    return sql`
      SELECT actor_run_id FROM work_events INDEXED BY work_events_project_root_idx
      WHERE project_id=${projectId} AND root_epic_id IN ${roots} AND actor_run_id IS NOT NULL
      UNION
      SELECT g.run_id
      FROM gate_events covered INDEXED BY gate_events_project_phase_idx
      CROSS JOIN gate_events g INDEXED BY gate_events_project_request_idx
        ON g.project_id=covered.project_id AND g.request_id=covered.request_id
      WHERE covered.project_id=${projectId} AND covered.phase_root_id IN ${roots}
        AND covered.fact='request_epic' AND g.fact IN ('request','reply') AND g.run_id IS NOT NULL`;
  }

  pendingRunsSync(filter?: UsageFilter): UsageRun[] {
    return this.db
      .select()
      .from(runs)
      .where(and(filter && scope(filter), eq(runs.captureState, 'final_pending')))
      .all();
  }

  earliestRunAt(projectId: string): string | null {
    return (
      this.db
        .select({ startedAt: runs.startedAt })
        .from(runs)
        .where(eq(runs.projectId, projectId))
        .orderBy(runs.startedAt)
        .limit(1)
        .get()?.startedAt ?? null
    );
  }

  analyticsRuns(
    projectId: string,
    filter: { track: TrackScope; from?: string; to: string } | { runIds: string[] },
  ) {
    if ('runIds' in filter && !filter.runIds.length) return [];
    const {
      kind,
      agentName,
      agentRole,
      providerName,
      configuredModel,
      configuredEffort,
      startedAt,
      endedAt,
      captureState,
      limitations,
    } = runs;
    const where =
      'runIds' in filter
        ? sql`${runs.id} in (select value from json_each(${JSON.stringify(filter.runIds)}))`
        : and(
            trackScopePredicate(runs.trackId, filter.track),
            filter.from ? gte(startedAt, filter.from) : undefined,
            lt(startedAt, filter.to),
          );
    return this.db
      .select({
        runId: runs.id,
        kind,
        agentName,
        agentRole,
        providerName,
        configuredModel,
        configuredEffort,
        startedAt,
        endedAt,
        captureState,
        limitations,
      })
      .from(runs)
      .where(and(eq(runs.projectId, projectId), where))
      .orderBy(desc(startedAt), desc(runs.id))
      .all();
  }

  /** Every run of the project, without its stored capture data. */
  listPlacementRuns(projectId: string) {
    const { agentRole, providerName, trackId, startedAt, captureState } = runs;
    return this.db
      .select({ runId: runs.id, agentRole, providerName, trackId, startedAt, captureState })
      .from(runs)
      .where(eq(runs.projectId, projectId))
      .orderBy(startedAt, runs.id)
      .all();
  }

  projectRunsSync(projectId: string, range: { from?: string; to?: string } = {}): UsageRun[] {
    return this.db
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.projectId, projectId),
          range.from ? gte(runs.startedAt, range.from) : undefined,
          range.to ? lt(runs.startedAt, range.to) : undefined,
        ),
      )
      .orderBy(runs.startedAt, runs.id)
      .all();
  }

  modelRowsSync(runIds: string[]): UsageRunModel[] {
    if (!runIds.length) return [];
    return this.db
      .select()
      .from(models)
      .where(sql`${models.runId} in (select value from json_each(${JSON.stringify(runIds)}))`)
      .orderBy(models.runId, models.model, models.evidence)
      .all();
  }
}
