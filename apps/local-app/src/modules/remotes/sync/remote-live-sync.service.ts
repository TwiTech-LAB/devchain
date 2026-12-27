import {
  RemoteRoutineScheduler,
  RoutineCapacityBusy,
  RoutineProjectBusy,
  rethrowDeferred,
  directRead,
  type VmRead,
} from './remote-routine-scheduler.service';
import { RemoteFileSyncService } from './remote-file-sync.service';
import { createHash } from 'node:crypto';
import { Inject, Injectable, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import type { ProjectReplicaChanges, ProjectReplicaIdSets } from '@devchain/shared';
import { getEnvConfig } from '../../../common/config/env.config';
import { ReplicaApplyError } from '../../../common/errors/error-types';
import { createLogger } from '../../../common/logging/logger';
import type { RemoteProjectBinding } from '../../storage/models/domain.models';
import { RemoteHostClient, RemoteHostRequestError } from '../operations/remote-host.client';
import { REMOTE_HEALTH_PORT, type RemoteHealthPort } from '../ports/remote-health.port';
import type { RemoteMirrorSyncPort } from '../ports/remote-mirror-sync.port';
import { ProjectReplicaApplier } from '../replica/project-replica.applier';
import { ProjectReplicaBuilder } from '../replica/project-replica.builder';
import { RemoteBindingsService } from '../services/remote-bindings.service';

const logger = createLogger('RemoteLiveSyncService');

/** A `changedSince` no row can match: the build then carries small tables and ID sets only. */
const NO_ROWS_SINCE = '9999-12-31T00:00:00.000Z';

/** Live tables the changes feed sends partially; every other live table arrives whole. */
const PARTIAL_TABLES = [
  'epics',
  'epic_tags',
  'epic_comments',
  'epic_time_segments',
  'work_events',
  'gate_events',
  'usage_runs',
  'usage_run_models',
] as const;

const ID_SET_TABLES = ['epics', 'epic_comments', 'epic_time_segments'] as const;

interface RoutineTurn {
  scheduledAt: number;
  files: boolean;
  replica: boolean;
  replicaFirst: boolean;
  joined: boolean;
}

interface SyncTarget {
  readonly projectId: string;
  readonly remoteId: string;
  readonly controller: AbortController;
  /** Only a reconciliation dispatched with this request can retire it. */
  fullRequest: symbol | null;
  lastFullAt: number;
  /** An apply failed and the re-snapshot has not succeeded yet; no earlier than `resnapshotAt`. */
  resnapshotDue: boolean;
  resnapshotAt: number;
  /** Hash of the whole-arriving tables as last applied, to skip pulls that change nothing. */
  appliedHash: string | null;
  inFlight: Promise<void> | null;
  pulling?: boolean;
  routinePull?: RoutineTurn;
  pending?: RoutineTurn;
  lastExplicit?: number;
  /** A queued pull that has not started; `pullNow` callers join it. */
  queuedPull: Promise<void> | null;
}

/**
 * Mirrors each connected project from its host by polling the host's changes
 * feed; there is no socket client, so this loop is the only path by which host
 * database writes reach home. Every tick pulls rows changed since the binding's
 * `hostCursor`; a periodic full pull adds the host's complete ID sets so host
 * deletes reach home. The cursor is a host timestamp and advances only after a
 * successful apply. A failed apply records `syncError` on the binding (its
 * state stays `remote`) and heals with a full re-snapshot.
 */
@Injectable()
export class RemoteLiveSyncService
  implements OnApplicationBootstrap, OnApplicationShutdown, RemoteMirrorSyncPort
{
  private readonly targets = new Map<string, SyncTarget>();
  private stopped = false;
  private readonly unregisterHealth: () => void;
  private readonly syncIntervalMs: number;
  private readonly reconcileIntervalMs: number;

  constructor(
    @Inject(REMOTE_HEALTH_PORT) private readonly health: RemoteHealthPort,
    private readonly bindings: RemoteBindingsService,
    private readonly host: RemoteHostClient,
    private readonly applier: ProjectReplicaApplier,
    private readonly builder: ProjectReplicaBuilder,
    private readonly files: RemoteFileSyncService,
    private readonly scheduler: RemoteRoutineScheduler,
  ) {
    const config = getEnvConfig();
    this.syncIntervalMs = config.REMOTES_SYNC_INTERVAL_MS;
    this.reconcileIntervalMs = config.REMOTES_RECONCILE_INTERVAL_MS;
    this.unregisterHealth = health.registerPollListener({
      polled: () => undefined,
      lost: (remoteId) => {
        // A version mismatch alone still permits replica pulls.
        if (this.canPull(remoteId)) return;
        for (const target of this.targets.values()) {
          if (target.remoteId === remoteId) target.fullRequest = Symbol();
        }
      },
    });
  }

  async onApplicationBootstrap(): Promise<void> {
    for (const binding of await this.bindings.list()) {
      // Home may have been off for a while: begin with a full reconcile.
      if (binding.state === 'remote')
        this.start(binding.projectId, binding.remoteId, { full: true });
    }
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.unregisterHealth();
    const targets = [...this.targets.values()];
    this.targets.clear();
    for (const target of targets) target.controller.abort();
    await Promise.all(targets.map((target) => this.drain(target)));
    for (const target of targets) this.files.forget(target.projectId);
  }

  /** Idempotent; restarting a running project keeps its state. */
  start(projectId: string, remoteId: string, options: { full?: boolean } = {}): void {
    if (this.stopped) return;
    const existing = this.targets.get(projectId);
    if (existing?.remoteId === remoteId) {
      if (options.full) existing.fullRequest = Symbol();
      return;
    }
    existing?.controller.abort();
    const target: SyncTarget = {
      projectId,
      remoteId,
      controller: new AbortController(),
      fullRequest: options.full || !this.canPull(remoteId) ? Symbol() : null,
      lastFullAt: Date.now(),
      resnapshotDue: false,
      resnapshotAt: 0,
      appliedHash: null,
      inFlight: null,
      queuedPull: null,
    };
    this.targets.set(projectId, target);
    this.scheduler.track(
      {
        projectId,
        remoteId,
        signal: target.controller.signal,
        runInTarget: (work) => this.enqueue(target, work),
      },
      this.syncIntervalMs,
      async ({ read, check, scheduledAt, deferred }) => {
        const ready = () => {
          if (!this.isCurrent(target)) return false;
          if (target.lastExplicit !== undefined && target.lastExplicit >= scheduledAt) return false;
          if (target.inFlight && (deferred || target.pending))
            throw new RoutineProjectBusy(target.inFlight);
          return !target.inFlight;
        };
        if (!ready()) return;
        const binding = await this.bindings.get(projectId);
        if (!ready() || binding?.state !== 'remote' || binding.remoteId !== remoteId) return;
        check();
        const turn = target.pending ?? {
          scheduledAt,
          files: true,
          replica: true,
          replicaFirst: false,
          joined: false,
        };
        if (turn.scheduledAt !== scheduledAt) {
          turn.scheduledAt = scheduledAt;
          turn.replica = true;
        }
        target.routinePull = turn;
        target.pending = undefined;
        try {
          await this.launch(target, read, turn);
        } catch (error) {
          if (error instanceof RoutineCapacityBusy) target.pending = turn;
          throw error;
        } finally {
          turn.joined = false;
          target.routinePull = undefined;
        }
      },
    );
    logger.info({ projectId, remoteId }, 'Live sync started');
  }

  /** Resolves once a pull in flight has finished; nothing it does after that is written. */
  async stop(projectId: string): Promise<void> {
    const target = this.targets.get(projectId);
    if (!target) return;
    this.targets.delete(projectId);
    target.controller.abort();
    logger.info({ projectId }, 'Live sync stopped');
    await this.drain(target);
    if (!this.targets.has(projectId)) this.files.forget(projectId);
  }

  private async drain(target: SyncTarget): Promise<void> {
    // A committed step-down may itself need the live queue.
    await Promise.all([target.inFlight, this.scheduler.drainOwnership(target.controller.signal)]);
  }

  isRunning(projectId: string): boolean {
    return this.targets.has(projectId);
  }

  runExclusive<T>(projectId: string, work: (active: () => boolean) => Promise<T>): Promise<T> {
    const target = this.targets.get(projectId);
    if (!target) return work(() => false);
    return this.enqueue(target, () => work(() => this.isCurrent(target)));
  }

  /** Runs one pull for the project now, unless one is in flight (then waits for it). */
  async syncNow(projectId: string): Promise<void> {
    const target = this.targets.get(projectId);
    if (!target) return;
    if (target.routinePull) target.routinePull.joined = true;
    if (target.routinePull || target.pulling || target.queuedPull) await target.inFlight;
    else await this.launch(target);
  }

  /** Unlike `syncNow`, never settles for a pull that began before this call. */
  async pullNow(projectId: string): Promise<void> {
    const target = this.targets.get(projectId);
    if (!target) return;
    await (target.queuedPull ?? this.launch(target));
  }

  private launch(target: SyncTarget, read: VmRead = directRead, turn?: RoutineTurn): Promise<void> {
    const readReplica: VmRead = async (request) => {
      try {
        return await read(request);
      } catch (error) {
        // A joined caller needs the replica before this queue entry drains.
        if (!(error instanceof RoutineCapacityBusy) || !turn?.joined || !this.isCurrent(target))
          throw error;
        return request();
      }
    };
    const refresh = async () => {
      if (!this.isCurrent(target)) return;
      try {
        await this.pull(target, readReplica);
      } catch (error) {
        rethrowDeferred(error);
        if (this.isCurrent(target))
          logger.warn({ err: error, projectId: target.projectId }, 'Live sync pull failed');
      }
      if (turn) turn.replica = false;
    };
    const run = this.enqueue(target, async () => {
      if (target.queuedPull === run) target.queuedPull = null;
      if (!this.isCurrent(target)) return;
      target.pulling = true;
      try {
        // If both operations lost admission, give the replica the next first read.
        const pulledFirst = turn?.replicaFirst && turn.replica;
        if (pulledFirst) await refresh();
        if ((!turn || turn.files) && this.isCurrent(target)) {
          try {
            await this.files.tick(
              target.projectId,
              target.remoteId,
              () => this.isCurrent(target),
              target.controller.signal,
              read,
              turn?.scheduledAt ?? null,
            );
            if (turn) turn.files = false;
          } catch (error) {
            if (error instanceof RoutineCapacityBusy && turn) turn.replicaFirst = true;
            else {
              if (this.isCurrent(target))
                logger.warn({ err: error, projectId: target.projectId }, 'Live sync upkeep failed');
              if (turn) turn.files = false;
            }
          }
        }
        if (!turn || turn.replica || (turn.joined && !pulledFirst)) await refresh();
        if (turn?.files) throw new RoutineCapacityBusy();
        if (!turn) {
          target.lastExplicit = performance.now();
          target.pending = undefined;
        }
      } finally {
        target.pulling = false;
      }
    });
    if (!turn) target.queuedPull = run;
    return run;
  }

  private enqueue<T>(target: SyncTarget, work: () => Promise<T>): Promise<T> {
    const run = (target.inFlight ?? Promise.resolve()).then(work).finally(() => {
      if (target.inFlight === drained) target.inFlight = null;
    });
    const drained = run.then(
      () => undefined,
      () => undefined,
    );
    target.inFlight = drained;
    return run;
  }

  private canPull(remoteId: string): boolean {
    try {
      const state = this.health.getState(remoteId);
      return !!state?.online && !state.apiKeyRejected;
    } catch {
      // Unknown health must not interrupt the poll's other listeners or its broadcast.
      return false;
    }
  }

  private dispatch<T>(target: SyncTarget, read: VmRead, request: (full: boolean) => Promise<T>) {
    return read(async () => {
      if (!this.isCurrent(target)) return null;
      if (!this.canPull(target.remoteId)) {
        target.fullRequest = Symbol();
        return null;
      }
      const { fullRequest } = target;
      const at = Date.now();
      const full = fullRequest !== null || at - target.lastFullAt >= this.reconcileIntervalMs;
      const value = await request(full);
      return { value, full, fullRequest, at };
    });
  }

  private reconciled(
    target: SyncTarget,
    request: { fullRequest: symbol | null; at: number },
  ): void {
    if (target.fullRequest === request.fullRequest) target.fullRequest = null;
    target.lastFullAt = request.at;
  }

  private async pull(target: SyncTarget, read: VmRead): Promise<void> {
    const { projectId, remoteId } = target;
    const binding = await this.bindings.get(projectId);
    if (!this.isCurrent(target) || binding?.state !== 'remote' || binding.remoteId !== remoteId)
      return;

    // A persisted failure outlives this target (restart, detach cancel): the
    // mirror is only known good again after a re-snapshot, so an incremental
    // pull must not clear or silently carry it.
    if (binding.syncError !== null && !target.resnapshotDue) {
      target.resnapshotDue = true;
      target.resnapshotAt = 0;
    }

    if (target.resnapshotDue) {
      if (Date.now() >= target.resnapshotAt) await this.resnapshot(target, binding, read);
      return;
    }

    const response = await this.dispatch(target, read, (full) =>
      this.host.changes(remoteId, projectId, { since: binding.hostCursor, full }),
    ).catch((error: unknown) => {
      if (error instanceof RemoteHostRequestError && error.status === null) return null;
      throw error;
    });
    if (!response || !this.isCurrent(target)) return;
    const changes = response.value;
    const hash = wholeTablesHash(changes);
    const hasChanges = this.needsApply(target, changes, hash);
    const home =
      changes.idSets && !hasChanges ? await this.homeReconciliation(projectId) : undefined;
    const apply =
      hasChanges || (changes.idSets && !this.homeIdSetsMatch(home?.idSets, changes.idSets));
    if (!this.isCurrent(target)) return;
    if (apply) {
      try {
        await this.applier.apply(changes.replica, {
          mode: 'live',
          remoteId,
          cursor: changes.cursor,
          idSets: changes.idSets,
          createMissingProviders: true,
        });
      } catch (error) {
        if (!(error instanceof ReplicaApplyError)) throw error;
        if (!this.isCurrent(target)) return;
        logger.warn({ err: error, projectId, table: error.table }, 'Live sync apply failed');
        await this.bindings.update(projectId, { syncError: error.message });
        await this.resnapshot(target, binding, read);
        return;
      }
      if (!this.isCurrent(target)) return;
      await this.advanceCursor(binding, changes.cursor);
    }
    if (!this.isCurrent(target)) return;
    if (
      changes.workEventCount !== undefined ||
      changes.gateEventCount !== undefined ||
      changes.usageRunDigest !== undefined ||
      changes.usageRunCount !== undefined
    ) {
      // A pull with rows may have repaired the gap itself. Only the ID-set
      // comparison above needs a replica build.
      const current =
        !apply && home
          ? home
          : await this.builder.readReconciliation(
              projectId,
              changes.workEventCount !== undefined || changes.gateEventCount !== undefined,
            );
      if (!this.isCurrent(target)) return;
      if (
        (changes.workEventCount !== undefined &&
          current.workEventCount !== changes.workEventCount) ||
        (changes.gateEventCount !== undefined &&
          current.gateEventCount !== changes.gateEventCount) ||
        (changes.usageRunCount !== undefined && current.usageRunCount !== changes.usageRunCount) ||
        (changes.usageRunDigest !== undefined && current.usageRunDigest !== changes.usageRunDigest)
      ) {
        await this.resnapshot(target, binding, read);
        return;
      }
    }
    target.appliedHash = hash;
    if (response.full && changes.idSets) this.reconciled(target, response);
  }

  private needsApply(target: SyncTarget, changes: ProjectReplicaChanges, hash: string): boolean {
    const tables = changes.replica.tables;
    return (
      hash !== target.appliedHash ||
      PARTIAL_TABLES.some((table) => (tables[table]?.length ?? 0) > 0)
    );
  }

  private async homeReconciliation(projectId: string) {
    const home = await this.builder.build({
      projectIds: [projectId],
      scope: 'live',
      changedSince: NO_ROWS_SINCE,
      includeIdSets: true,
    });
    return home.ok ? home : undefined;
  }

  private homeIdSetsMatch(
    homeIdSets: ProjectReplicaIdSets | undefined,
    hostIdSets: ProjectReplicaIdSets,
  ): boolean {
    if (!homeIdSets) return false;
    return ID_SET_TABLES.every((table) => sameIds(homeIdSets[table], hostIdSets[table]));
  }

  /**
   * Replaces the mirror with a full attach-scope copy. Home-only tables,
   * home's provider env values and home's instance-level provider config
   * stay as they are.
   */
  private async resnapshot(
    target: SyncTarget,
    binding: RemoteProjectBinding,
    read: VmRead,
  ): Promise<void> {
    const { projectId, remoteId } = target;
    try {
      const response = await this.dispatch(target, read, () =>
        this.host.exportReplica(remoteId, projectId, 'attach'),
      );
      if (!response || !this.isCurrent(target)) return;
      const snapshot = response.value;
      await this.applier.apply(snapshot, {
        mode: 'full',
        remoteId,
        cursor: snapshot.generatedAt,
        keepInstanceConfig: true,
        createMissingProviders: true,
      });
      if (!this.isCurrent(target)) return;
      await this.bindings.update(projectId, {
        syncError: null,
        ...(isLater(snapshot.generatedAt, binding.hostCursor) && {
          hostCursor: snapshot.generatedAt,
        }),
      });
      if (!this.isCurrent(target)) return;
      target.resnapshotDue = false;
      target.appliedHash = null;
      this.reconciled(target, response);
      logger.info({ projectId }, 'Live sync re-snapshot applied');
    } catch (error) {
      if (!this.isCurrent(target)) return;
      rethrowDeferred(error);
      target.resnapshotDue = true;
      target.resnapshotAt = Date.now() + this.reconcileIntervalMs;
      logger.error({ err: error, projectId }, 'Live sync re-snapshot failed; retrying later');
      if (error instanceof ReplicaApplyError) {
        await this.bindings.update(projectId, { syncError: error.message });
      }
    }
  }

  private async advanceCursor(binding: RemoteProjectBinding, cursor: string): Promise<void> {
    if (!isLater(cursor, binding.hostCursor)) return;
    await this.bindings.update(binding.projectId, { hostCursor: cursor });
  }

  private isCurrent(target: SyncTarget): boolean {
    return !this.stopped && this.targets.get(target.projectId) === target;
  }
}

export function wholeTablesHash(changes: ProjectReplicaChanges): string {
  const tables: Record<string, unknown> = { ...changes.replica.tables };
  for (const table of PARTIAL_TABLES) delete tables[table];
  return createHash('sha256')
    .update(JSON.stringify({ workspace: changes.replica.workspace, tables }))
    .digest('hex');
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const sortedRight = [...right].sort();
  return [...left].sort().every((id, index) => id === sortedRight[index]);
}

/** The cursor never moves backwards. */
function isLater(candidate: string, current: string | null): boolean {
  return current === null || Date.parse(candidate) > Date.parse(current);
}
