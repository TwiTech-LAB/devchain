import { OnCatalogEvent } from '../../events/catalog/on-catalog-event';
import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createLogger } from '../../../common/logging/logger';
import type { SessionActivityChangedEventPayload } from '../../events/catalog/session.activity.changed';
import type { SessionCrashedEventPayload } from '../../events/catalog/session.crashed';
import type { SessionStoppedEventPayload } from '../../events/catalog/session.stopped';
import { EventsService } from '../../events/services/events.service';
import type { CommittedEvent } from '../../events/services/durable-event-registry.service';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { EpicTimeStore, MAX_SWEEP_INTERVAL_MS } from './epic-time.store';

const logger = createLogger('AgentTimeAccountingService');
const MIN_SWEEP_INTERVAL_MS = 250;
export const EPIC_TIME_DELIVERY_KEY = 'epic-time-accounting';

interface FullSweepOptions {
  forceCloseOpenSegments?: boolean;
}

type SweepTimerUpdate = 'cycle-completed' | 'timeout-changed';

@Injectable()
export class AgentTimeAccountingService implements OnModuleInit, OnModuleDestroy {
  private trackingStartedAt: string | null = null;
  private workTail: Promise<void> = Promise.resolve();
  private sweepTimer: NodeJS.Timeout | null = null;
  /** The next sweep's deadline. The timer is armed for it unless a sweep is running. */
  private sweepDueAtMs: number | null = null;
  private unregisterDurableSubscriber: (() => void) | null = null;
  private destroyed = false;

  constructor(
    private readonly store: EpicTimeStore,
    private readonly events: EventsService,
    private readonly gate: ProjectWriteGate,
  ) {}

  async onModuleInit(): Promise<void> {
    this.destroyed = false;
    const activation = await this.store.activate();
    this.trackingStartedAt = activation.trackingStartedAt;
    this.unregisterDurableSubscriber = this.events.registerDurableSubscriber({
      deliveryKey: EPIC_TIME_DELIVERY_KEY,
      eventNames: ['epic.created', 'epic.updated', 'epic.comment.created'],
      ordered: true,
      handle: (event) => this.handleCommittedTaskTouch(event),
    });
    await this.requestFullSweep(new Date(), { forceCloseOpenSegments: true });
    this.armSweep('cycle-completed');
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    this.clearPendingSweep();
    this.unregisterDurableSubscriber?.();
    this.unregisterDurableSubscriber = null;
  }

  @OnCatalogEvent('session.activity.changed', { async: true })
  handleActivityChanged(payload: SessionActivityChangedEventPayload): Promise<void> {
    return this.requestSessionReconciliation(payload.sessionId);
  }

  @OnCatalogEvent('session.stopped', { async: true })
  handleSessionStopped(payload: SessionStoppedEventPayload): Promise<void> {
    return this.requestSessionReconciliation(payload.sessionId);
  }

  @OnCatalogEvent('session.crashed', { async: true })
  handleSessionCrashed(payload: SessionCrashedEventPayload): Promise<void> {
    return this.requestSessionReconciliation(payload.sessionId);
  }

  @OnCatalogEvent('settings.activity.changed')
  handleActivitySettingsChanged(): void {
    this.armSweep('timeout-changed');
  }

  @OnCatalogEvent('remote.project.synced')
  handleRemoteProjectSynced(): void {
    this.armSweep('timeout-changed');
  }

  handleCommittedTaskTouch(event: CommittedEvent): Promise<void> {
    return this.enqueue(async () => {
      // Subscriber registration gates admission; callbacks accepted before
      // unregistration must drain even if module teardown has since begun.
      await this.recordCommittedTaskTouch(event);
      if (this.trackingStartedAt !== null) {
        await this.store.processTeamBatches(EPIC_TIME_DELIVERY_KEY, new Date(), {
          excludedProjectIds: this.gate.listRemoteOwnedProjectIds(),
        });
      }
    });
  }

  private async recordCommittedTaskTouch(event: CommittedEvent): Promise<void> {
    if (
      event.name !== 'epic.created' &&
      event.name !== 'epic.updated' &&
      event.name !== 'epic.comment.created'
    ) {
      return;
    }
    const payload = event.payload as {
      actor?: { type: 'agent' | 'guest'; id: string } | null;
      projectId: string;
      epicId: string;
      title?: string;
      epicTitle?: string;
      parentId?: string | null;
      parentTitle?: string;
    };
    if (payload.actor?.type !== 'agent') {
      return;
    }

    let targetEpicId = payload.epicId;
    let targetEpicTitle = payload.epicTitle;
    if (event.name === 'epic.created') {
      if (payload.parentId) {
        targetEpicId = payload.parentId;
        targetEpicTitle = payload.parentTitle ?? payload.title;
      } else {
        targetEpicTitle = payload.title;
      }
    }

    if (!targetEpicTitle) {
      if (event.name === 'epic.comment.created') {
        logger.warn(
          { eventId: event.id, eventName: event.name },
          'Skipping comment task touch without an Epic title snapshot',
        );
        return;
      }
      throw new Error('Committed Epic task touch is missing its target title snapshot.');
    }

    await this.store.recordTaskTouch({
      committedEventId: event.id,
      eventName: event.name,
      projectId: payload.projectId,
      actorAgentId: payload.actor.id,
      targetEpicId,
      targetEpicTitle,
      publishedAt: event.publishedAt,
    });
  }

  requestSessionReconciliation(sessionId: string, now = new Date()): Promise<void> {
    return this.enqueue(async () => {
      const trackingStartedAt = this.trackingStartedAt;
      if (trackingStartedAt === null || this.destroyed) {
        return;
      }
      const excludedProjectIds = this.gate.listRemoteOwnedProjectIds();
      await this.store.reconcileSession(sessionId, trackingStartedAt, now, {
        excludedProjectIds,
      });
      await this.store.processTeamBatches(EPIC_TIME_DELIVERY_KEY, now, {
        excludedProjectIds,
      });
    });
  }

  requestFullSweep(now = new Date(), options: FullSweepOptions = {}): Promise<void> {
    return this.enqueue(async () => {
      const trackingStartedAt = this.trackingStartedAt;
      if (trackingStartedAt === null || this.destroyed) {
        return;
      }
      // A remote owns these projects' accounting; home only mirrors its settled rows.
      const excludedProjectIds = this.gate.listRemoteOwnedProjectIds();
      const sessionIds = this.store.listReconciliationSessionIds(
        trackingStartedAt,
        excludedProjectIds,
      );
      for (const sessionId of sessionIds) {
        if (this.destroyed) {
          return;
        }
        await this.store.reconcileSession(sessionId, trackingStartedAt, now, {
          forceCloseOpenSegment: options.forceCloseOpenSegments ?? false,
          excludedProjectIds,
        });
      }
      await this.store.processTeamBatches(EPIC_TIME_DELIVERY_KEY, now, {
        excludedProjectIds,
      });
    });
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const run = this.workTail.then(work);
    this.workTail = run.catch((error) => {
      logger.error(
        { errorName: error instanceof Error ? error.name : 'UnknownError' },
        'Epic time reconciliation failed',
      );
    });
    return run;
  }

  private armSweep(update: SweepTimerUpdate): void {
    if (this.destroyed) return;

    const nowMs = performance.now();
    const idleTimeoutMs = this.store.readIdleTimeoutMs();
    if (this.trackingStartedAt === null) return;

    const intervalMs = Math.min(
      MAX_SWEEP_INTERVAL_MS,
      Math.max(MIN_SWEEP_INTERVAL_MS, Math.floor(idleTimeoutMs / 2)),
    );
    // A change only moves the deadline earlier, never later.
    const dueAtMs = Math.min(this.sweepDueAtMs ?? Infinity, nowMs + intervalMs);
    if (update === 'timeout-changed' && (!this.sweepTimer || dueAtMs === this.sweepDueAtMs)) {
      // Without a timer, the running sweep arms this deadline when it finishes.
      this.sweepDueAtMs = dueAtMs;
      return;
    }

    const delayMs = dueAtMs - performance.now();
    if (delayMs <= 0) {
      this.runScheduledSweep();
      return;
    }
    this.clearPendingSweep();
    this.sweepTimer = setTimeout(() => this.runScheduledSweep(), Math.ceil(delayMs));
    this.sweepTimer.unref?.();
    this.sweepDueAtMs = dueAtMs;
  }

  private runScheduledSweep(): void {
    this.clearPendingSweep();
    void this.requestFullSweep()
      .catch(() => undefined)
      .finally(() => this.armSweep('cycle-completed'));
  }

  private clearPendingSweep(): void {
    if (this.sweepTimer) clearTimeout(this.sweepTimer);
    this.sweepTimer = null;
    this.sweepDueAtMs = null;
  }
}
