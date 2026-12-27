import {
  STORAGE_SERVICE,
  type ProjectStorage,
  type GateEventStorage,
} from '../../storage/interfaces/storage.interface';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  REALTIME_BROADCASTER,
  type RealtimeBroadcaster,
} from '../../realtime/ports/realtime-broadcaster.port';
import type { MessageLogEntry, PoolDetails } from './message-pool.types';

/**
 * Service for broadcasting message activity events via WebSocket.
 * Follows the EventsStreamService pattern for real-time UI updates.
 *
 * T2 disposition: keep — domain-specific vocabulary (broadcastEnqueued, broadcastDelivered,
 * broadcastFailed) adds semantic clarity; single caller is SessionsMessagePoolService.
 *
 * Topics:
 * - messages/activity: enqueued, delivered, failed
 * - messages/pools: updated
 *
 * It also writes facts: for a message of a review request, `recordOutcome` appends the pool
 * outcome of the recipient (`delivered` or `failed`) to `gate_events`.
 */
@Injectable()
export class MessageActivityStreamService {
  private readonly logger = new Logger(MessageActivityStreamService.name);

  constructor(
    @Inject(REALTIME_BROADCASTER)
    private readonly broadcaster: RealtimeBroadcaster,
    @Optional()
    @Inject(STORAGE_SERVICE)
    private readonly storage?: Pick<ProjectStorage, 'runInSyncTransaction'> &
      Pick<GateEventStorage, 'appendGateDeliveryInTransaction'>,
  ) {}

  /**
   * Broadcast when a message is enqueued to the pool.
   */
  broadcastEnqueued(entry: MessageLogEntry): void {
    this.broadcast('messages/activity', 'enqueued', entry);
  }

  /**
   * Broadcast when messages are successfully delivered as a batch.
   */
  broadcastDelivered(batchId: string, entries: MessageLogEntry[]): void {
    for (const entry of entries) void this.recordOutcome(entry, 'delivered');
    this.broadcast('messages/activity', 'delivered', { batchId, entries });
  }

  /**
   * Broadcast when message delivery is unconfirmed (paste may have worked but can't verify).
   */
  broadcastUnconfirmed(batchId: string, entries: MessageLogEntry[]): void {
    for (const entry of entries) void this.recordOutcome(entry, 'delivered');
    this.broadcast('messages/activity', 'unconfirmed', { batchId, entries });
  }

  /**
   * Broadcast when a message delivery fails.
   */
  broadcastFailed(entry: MessageLogEntry): void {
    void this.recordOutcome(entry, 'failed');
    this.broadcast('messages/activity', 'failed', entry);
  }

  /**
   * Broadcast updated pool state for UI.
   */
  broadcastPoolsUpdated(pools: PoolDetails[]): void {
    this.broadcast('messages/pools', 'updated', pools);
  }

  private async recordOutcome(
    entry: MessageLogEntry,
    outcome: 'failed' | 'delivered',
  ): Promise<void> {
    const { projectId, requestId, attemptId, agentId } = entry;
    const storage = this.storage;
    if (!storage || !requestId || !attemptId) return;
    try {
      await storage.runInSyncTransaction(() =>
        storage.appendGateDeliveryInTransaction({
          projectId,
          requestId,
          attemptId,
          agentId,
          outcome,
        }),
      );
    } catch {
      // Handover can freeze the project while a queued message is flushing.
      this.logger.warn({ requestId, attemptId, agentId }, 'Could not record review delivery');
    }
  }

  private broadcast(topic: string, type: string, payload: unknown): void {
    try {
      this.broadcaster.broadcastEvent(topic, type, payload);
    } catch (error) {
      this.logger.error({ topic, type, error }, 'Failed to broadcast message activity update');
    }
  }
}
