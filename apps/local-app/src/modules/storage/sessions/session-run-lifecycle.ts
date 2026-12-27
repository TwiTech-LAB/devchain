import type { UsageHandoff } from '../write-gate/project-write-gate';
import {
  SessionUsageCoordinator,
  type StopCapture,
} from '../../session-usage/session-usage-coordinator';
import { Inject, Injectable } from '@nestjs/common';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import {
  SessionUsageCaptureService,
  type BaselineResult,
} from '../../session-usage/session-usage-capture.service';
import { usageSourceKey, type UsageSource } from '../../session-usage/usage-extractor.registry';
import { USAGE_LIMITATIONS as L } from '../../session-usage/usage-limitations';
import { getTranscriptSourceKind } from '../../session-reader/services/transcript-path-validator.service';
import { TransactionRunner } from '../db/transaction-runner';
import { SessionUsageDrainService } from '../../session-usage/session-usage-drain.service';
import { ProjectWriteGate } from '../write-gate/project-write-gate';
import { SessionUsageStore, UNFINISHED_RUN_STATES } from './session-usage.store';
import { getRawSqliteClient } from '../db/sqlite-raw';
import { DB_CONNECTION } from '../db/db.provider';
import type { TranscriptBindInput, SessionTranscriptMetadata } from './session-transcript.types';

export interface LaunchUsage {
  configuredModel?: string | null;
  configuredEffort?: string | null;
  prefix?: BaselineResult;
}

/** A transcript binding with the launch usage labels of its run. */
export type UsageBindInput = TranscriptBindInput & LaunchUsage & { clear?: boolean };

export interface ReplacedBinding {
  id: string;
  projectId: string;
  source: UsageSource;
}

interface Snapshot {
  projectId: string;
  agentId: string;
  agentName: string;
  agentRole: string | null;
  trackId: string | null;
  providerName: string;
  providerConfigName: string;
  parentSessionId: string | null;
  transcriptPath: string | null;
  providerSessionId: string | null;
  sessionStartedAt: string;
}

const SNAPSHOT_SQL = `SELECT a.project_id AS projectId,a.id AS agentId,a.name AS agentName,
  p.family_slug AS agentRole,a.track_id AS trackId,
  lower(coalesce(s.provider_name_at_launch,v.name)) AS providerName,c.name AS providerConfigName,
  s.parent_session_id AS parentSessionId,s.transcript_path AS transcriptPath,
  s.provider_session_id AS providerSessionId,s.started_at AS sessionStartedAt
  FROM sessions s JOIN agents a ON a.id=s.agent_id JOIN agent_profiles p ON p.id=a.profile_id
  JOIN profile_provider_configs c ON c.id=a.provider_config_id JOIN providers v ON v.id=c.provider_id`;

function boundSource(row: Snapshot): UsageSource | undefined {
  const { transcriptPath, providerSessionId, providerName } = row;
  if (!transcriptPath) return;
  if (!providerSessionId && getTranscriptSourceKind(providerName) === 'db') return;
  return { providerName, transcriptPath, providerSessionId };
}

function bindingFields(source: UsageSource, labels: LaunchUsage) {
  return {
    sourceKey: usageSourceKey(source),
    baseline: labels.prefix?.baseline,
    checkpoint: labels.prefix?.checkpoint,
    limitations: labels.prefix?.limitations,
    configuredModel: labels.configuredModel,
    configuredEffort: labels.configuredEffort,
  };
}

@Injectable()
export class SessionRunLifecycle {
  constructor(
    @Inject(DB_CONNECTION) private readonly db: BetterSQLite3Database,
    private readonly store: SessionUsageStore,
    private readonly capture: SessionUsageCaptureService,
    private readonly transactions: TransactionRunner,
    readonly coordinator: SessionUsageCoordinator,
    private readonly gate: ProjectWriteGate,
    private readonly drain: SessionUsageDrainService,
  ) {}

  /**
   * Wraps the writability check of the project write gate for start-up and
   * recovery work on sessions and runs: that work skips a mirror or a frozen
   * project, never fails it.
   */
  isWritable(projectId: string): boolean {
    return this.gate.isWritable(projectId);
  }

  wakeDrain(): void {
    this.drain.wake();
  }

  /**
   * Gives each running session with no run an `adopted` run, from its rows
   * only: start-up reads no provider source. A session with a parent copied a
   * prefix that cannot be measured now, so its first good read is the baseline.
   */
  adoptRunning(projectId?: string): number {
    return this.transactions.runImmediate(() => {
      const rows = getRawSqliteClient(this.db)
        .prepare<string[], Snapshot & { sessionId: string }>(
          `${SNAPSHOT_SQL.replace('SELECT ', 'SELECT s.id AS sessionId,')}
           WHERE s.kind='session' AND s.status='running'
             AND NOT EXISTS (SELECT 1 FROM usage_runs r WHERE r.session_id=s.id)
             ${projectId === undefined ? '' : 'AND a.project_id=?'}`,
        )
        .all(...(projectId === undefined ? [] : [projectId]));
      let adopted = 0;
      for (const row of rows) {
        if (!this.isWritable(row.projectId)) continue;
        const { sessionId, transcriptPath, providerSessionId, sessionStartedAt, ...snapshot } = row;
        const source = boundSource(row);
        this.store.openRunSync({
          ...snapshot,
          sessionId,
          kind: 'adopted',
          startedAt: sessionStartedAt,
          sourceKey: source ? usageSourceKey(source) : null,
          configuredModel: null,
          configuredEffort: null,
          baseline: null,
          limitations: [row.parentSessionId ? L.prefixNotCaptured : L.adoptedRunning],
        });
        adopted += 1;
      }
      return adopted;
    });
  }

  readBaseline(source: UsageSource): Promise<BaselineResult> {
    return this.capture.readBaseline(source);
  }

  open(
    sessionId: string,
    kind: 'launch' | 'fork' | 'restore' | 'rollback',
    startedAt: string,
    labels: LaunchUsage = {},
  ): void {
    const row = getRawSqliteClient(this.db)
      .prepare<[string], Snapshot>(`${SNAPSHOT_SQL} WHERE s.id=? AND s.kind='session'`)
      .get(sessionId);
    if (!row) throw new Error('Missing launch snapshot');
    const { transcriptPath, providerSessionId, sessionStartedAt, ...snapshot } = row;
    const source = boundSource(row);
    // Restore, rollback and a track fork retry reuse the session's binding. An
    // earlier run that `finishBeforeReuse` could not finish must not be drained
    // against the file that the new run grows.
    this.store.sealPendingSync(
      { projectId: row.projectId, sessionIds: [sessionId] },
      L.sourceGoneAtCleanup,
    );
    this.store.openRunSync({
      ...snapshot,
      sessionId,
      kind,
      startedAt,
      ...(source
        ? bindingFields(source, labels)
        : {
            configuredModel: labels.configuredModel,
            configuredEffort: labels.configuredEffort,
            limitations: labels.prefix?.limitations,
          }),
    });
  }

  end(sessionId: string, endedAt: string, endReason: string): void {
    if (endReason === 'failed_launch') return this.store.failLaunchSync(sessionId, endedAt);
    const run = this.store.currentRunSync(sessionId);
    if (run?.captureState !== 'open') return;
    this.store.closeRunSync(run.id, { endedAt, endReason, state: 'final_pending' });
    this.drain.wake();
  }

  stop(sessionId: string, endedAt: string, final?: StopCapture, handoff?: UsageHandoff): void {
    const run = this.store.currentRunSync(sessionId);
    if (run?.captureState !== 'open') return;
    const state = run.id === final?.runId ? final.state : 'final_pending';
    this.store.closeRunSync(run.id, { endedAt, endReason: 'stopped', state }, handoff);
    if (!handoff && state === 'final_pending') this.drain.wake();
  }

  sealRecord(sessionId: string): void {
    this.store.sealSessionsSync([sessionId]);
  }

  async finishBeforeReuse(sessionId: string, source: UsageSource): Promise<void> {
    const run = this.store.currentRunSync(sessionId);
    if (!run || !UNFINISHED_RUN_STATES.includes(run.captureState)) return;
    const stopped = getRawSqliteClient(this.db).prepare(
      "SELECT 1 FROM sessions WHERE id=? AND status IN ('stopped','failed')",
    );
    if (!stopped.get(sessionId)) return;
    const result = await this.capture.captureRun(run.id, source, { lastChance: true });
    if (result.status === 'stored' && run.captureState === 'final_pending') return;
    await this.transactions.runImmediateQueued(() => {
      if (!stopped.get(sessionId)) return;
      if (result.status === 'stored') {
        this.store.closeRunSync(run.id, { endReason: 'stopped', state: result.state });
      } else {
        this.store.sealPendingSync(
          { projectId: run.projectId, runId: run.id },
          L.sourceGoneAtCleanup,
        );
      }
    });
  }

  /** The session's current run: the launch attempt that a transcript discovery belongs to. */
  currentRunId(sessionId: string): string | null {
    return this.store.currentRunSync(sessionId)?.id ?? null;
  }

  bind(input: UsageBindInput, previous: SessionTranscriptMetadata): ReplacedBinding | undefined {
    const run = this.store.currentRunSync(input.sessionId);
    if (!run?.providerName) return;
    // A session can stop before its first source is found. That source still
    // belongs to the ended run; any later binding of a closed run is refused.
    const first = !run.sourceKey;
    if (run.captureState !== 'open' && !(first && run.captureState === 'final_pending')) return;
    const source = {
      providerName: run.providerName,
      transcriptPath: input.transcriptPath,
      providerSessionId: input.providerSessionId,
    };
    if (getTranscriptSourceKind(run.providerName) === 'db' && !input.providerSessionId) return;
    const fields = bindingFields(source, input);
    if (run.sourceKey === fields.sourceKey) return;
    if (first) {
      if (!this.store.completeBindingSync(run.id, fields)) throw new Error('Usage binding lost');
      if (run.captureState === 'final_pending') this.drain.wake();
      return;
    }

    // A rebind back to an earlier source must not leave that source's run drainable.
    this.store.sealPendingSync(
      { projectId: run.projectId, sessionIds: [run.sessionId], sourceKey: fields.sourceKey },
      L.sourceGoneAtCleanup,
    );
    const limitations = input.clear
      ? []
      : [L.rebindOverlapUnverified, ...(fields.limitations ?? [L.baselineUnknown])];
    this.store.openRunSync({
      sessionId: run.sessionId,
      projectId: run.projectId,
      kind: 'rebind',
      startedAt: input.updatedAt,
      parentSessionId: run.parentSessionId,
      agentId: run.agentId,
      agentName: run.agentName,
      agentRole: run.agentRole,
      trackId: run.trackId,
      providerName: run.providerName,
      providerConfigName: run.providerConfigName,
      configuredModel: run.configuredModel,
      configuredEffort: run.configuredEffort,
      sourceKey: fields.sourceKey,
      baseline: input.clear ? null : fields.baseline,
      checkpoint: input.clear ? null : fields.checkpoint,
      limitations,
    });
    return {
      id: run.id,
      projectId: run.projectId,
      source: {
        providerName: run.providerName,
        transcriptPath: previous.transcript_path,
        providerSessionId: previous.provider_session_id,
      },
    };
  }

  async finalizeRebind(old: ReplacedBinding): Promise<void> {
    const result = await this.capture.captureRun(old.id, old.source, { lastChance: true });
    if (result.status === 'failed') {
      await this.transactions.runImmediateQueued(() => {
        this.store.sealPendingSync(
          { projectId: old.projectId, runId: old.id },
          L.sourceGoneAtCleanup,
        );
      });
    }
  }
}
