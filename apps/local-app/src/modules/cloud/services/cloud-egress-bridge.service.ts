import { OnCatalogEvent } from '../../events/catalog/on-catalog-event';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { Inject, Injectable } from '@nestjs/common';
import { NotFoundError } from '../../../common/errors/error-types';
import { STORAGE_SERVICE, type TrackStorage } from '../../storage/interfaces/storage.interface';
import { createLogger } from '../../../common/logging/logger';
import { getEventMetadata } from '../../events/services/events.service';
import { CloudSessionManagerService } from './cloud-session-manager.service';
import { EgressQueueService } from './egress-queue.service';
import { EventMapperService } from './event-mapper.service';
import { ProjectEgressConfigService } from './project-egress-config.service';
import { NotificationRecipientResolverService } from './notification-recipient-resolver.service';
import type { EpicCreatedEventPayload } from '../../events/catalog/epic.created';
import type { EpicDeletedEventPayload } from '../../events/catalog/epic.deleted';
import type { EpicUpdatedEventPayload } from '../../events/catalog/epic.updated';
import type { EpicCommentCreatedEventPayload } from '../../events/catalog/epic.comment.created';
import type { SessionCrashedEventPayload } from '../../events/catalog/session.crashed';
import type { SessionStoppedEventPayload } from '../../events/catalog/session.stopped';
import { WorkspaceModeCoordinatorService } from '../../workspaces/services/workspace-mode-coordinator.service';
import { SessionRowStore } from '../../storage/sessions/session-row.store';

const logger = createLogger('CloudEgressBridge');

@Injectable()
export class CloudEgressBridgeService {
  private readInstanceId?: () => string | null;

  constructor(
    private readonly cloudSession: CloudSessionManagerService,
    private readonly egressQueue: EgressQueueService,
    private readonly eventMapper: EventMapperService,
    private readonly projectConfig: ProjectEgressConfigService,
    private readonly workspaceMode: WorkspaceModeCoordinatorService,
    private readonly recipientResolver: NotificationRecipientResolverService,
    private readonly sessionRows: SessionRowStore,
    private readonly gate: ProjectWriteGate,
    @Inject(STORAGE_SERVICE) private readonly storage: TrackStorage,
  ) {}

  setInstanceIdReader(readInstanceId: () => string | null): void {
    this.readInstanceId = readInstanceId;
  }

  @OnCatalogEvent('epic.created', { async: true })
  async onEpicCreated(payload: EpicCreatedEventPayload): Promise<void> {
    await this.forward({ name: 'epic.created', payload });
  }

  @OnCatalogEvent('epic.updated', { async: true })
  async onEpicUpdated(payload: EpicUpdatedEventPayload): Promise<void> {
    await this.forward({ name: 'epic.updated', payload });
  }

  @OnCatalogEvent('epic.deleted', { async: true })
  async onEpicDeleted(payload: EpicDeletedEventPayload): Promise<void> {
    await this.forward({ name: 'epic.deleted', payload });
  }

  @OnCatalogEvent('epic.comment.created', { async: true })
  async onEpicCommentCreated(payload: EpicCommentCreatedEventPayload): Promise<void> {
    await this.forward({ name: 'epic.comment.created', payload });
  }

  @OnCatalogEvent('session.crashed')
  async onSessionCrashed(payload: SessionCrashedEventPayload): Promise<void> {
    await this.forwardSession({ name: 'session.crashed', payload });
  }

  @OnCatalogEvent('session.stopped')
  async onSessionStopped(payload: SessionStoppedEventPayload): Promise<void> {
    await this.forwardSession({ name: 'session.stopped', payload });
  }

  /**
   * Resolves the session's project and track during the publish, before the first await. The
   * session listeners are synchronous for this reason: an agent deletion right after the
   * stop can remove the session and agent rows before an async listener runs.
   */
  private async forwardSession(
    event: Extract<
      Parameters<EventMapperService['mapToIngestPayload']>[0],
      { name: 'session.crashed' | 'session.stopped' }
    >,
  ): Promise<void> {
    const scope = this.sessionRows.getSessionProjectScope(event.payload.sessionId);
    if (event.name === 'session.stopped' && scope && this.gate.isDeleting(scope.projectId)) return;
    if (event.name === 'session.stopped' && scope?.trackId != null) {
      // Removing a track stops every running agent in it.
      try {
        const track = await this.storage.getTrack(scope.trackId);
        if (track.status === 'removing') return;
      } catch (error) {
        if (error instanceof NotFoundError) return;
        throw error;
      }
    }
    return this.forward(event, scope);
  }

  private async forward(
    event: Parameters<EventMapperService['mapToIngestPayload']>[0],
    sessionScope: { projectId: string; trackId: string | null } | null = null,
  ): Promise<void> {
    const status = this.cloudSession.getStatus();
    if (!status.connected || !status.userId) return;

    const mode = await this.workspaceMode.getSnapshot().catch(() => null);
    if (!mode || mode.failClosedPending) return;

    const metadata = getEventMetadata(event.payload);
    if (!metadata) {
      logger.debug({ eventName: event.name }, 'Skipping event without metadata');
      return;
    }

    const ingestPayload = this.eventMapper.mapToIngestPayload(event, metadata.id, status.userId, {
      projectId: sessionScope?.projectId,
      trackId: sessionScope?.trackId,
      instanceId: this.readInstanceId?.(),
    });

    if (ingestPayload.projectId && !this.projectConfig.isEnabled(ingestPayload.projectId)) {
      return;
    }

    if (!ingestPayload.projectId && !this.projectConfig.hasAnyEnabled()) {
      return;
    }

    // Multi-workspace mode: project notifications target exactly the paired devices with
    // event-time workspace access. Projectless session events stay suppressed (their
    // workspace cannot be established). Single-workspace mode keeps account-wide
    // delivery — no target set on the payload.
    if (mode.multiWorkspaceMode) {
      if (!ingestPayload.projectId) return;

      const recipientDeviceKids = await this.recipientResolver
        .resolveProjectRecipientRoutingKids(ingestPayload.projectId)
        .catch(() => [] as string[]);
      if (recipientDeviceKids.length === 0) {
        logger.debug(
          { eventName: event.name, sourceEventId: metadata.id },
          'Skipping event with no authorized workspace recipient',
        );
        return;
      }
      ingestPayload.recipientDeviceKids = recipientDeviceKids;
    }

    this.egressQueue.enqueue(ingestPayload);
    logger.debug(
      { eventName: event.name, sourceEventId: metadata.id },
      'Event enqueued for cloud egress',
    );
  }
}
