import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { createLogger } from '../../../common/logging/logger';
import { CloudSessionManagerService } from '../../cloud/services/cloud-session-manager.service';
import { EgressQueueService } from '../../cloud/services/egress-queue.service';
import { EventMapperService } from '../../cloud/services/event-mapper.service';
import { NotificationRecipientResolverService } from '../../cloud/services/notification-recipient-resolver.service';
import { OnCatalogEvent } from '../../events/catalog/on-catalog-event';
import type { PendingOperatorHelper } from '../../events/catalog/operator.helper';
import { OperatorHelperService } from '../../operator-mcp/operator-helper.service';
import { HostHelperService } from '../../remotes/host/host-helper.service';
import { WorkspaceModeCoordinatorService } from '../../workspaces/services/workspace-mode-coordinator.service';
import { NATIVE_PUSH_GRACE_MS } from './native-push-gate';
import { TunnelClientService } from './tunnel-client.service';

const logger = createLogger('OperatorHelperPush');

@Injectable()
export class OperatorHelperPushService implements OnModuleDestroy {
  private readonly pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  private destroyed = false;

  constructor(
    private readonly cloudSession: CloudSessionManagerService,
    private readonly egressQueue: EgressQueueService,
    private readonly eventMapper: EventMapperService,
    private readonly recipients: NotificationRecipientResolverService,
    private readonly helpers: OperatorHelperService,
    private readonly hostHelper: HostHelperService,
    private readonly workspaceMode: WorkspaceModeCoordinatorService,
    private readonly tunnelClient: TunnelClientService,
  ) {}

  @OnCatalogEvent('operator.helper.pending', { async: true })
  onPending({ pendingId }: PendingOperatorHelper): void {
    const { connected, userId } = this.cloudSession.getStatus();
    if (this.destroyed || !connected || !userId || this.hostHelper.isClaimedHost()) return;

    const timer = setTimeout(() => {
      this.pendingTimers.delete(timer);
      void this.enqueueIfPending(pendingId, userId).catch(() => {
        logger.warn('Failed to enqueue helper request notification');
      });
    }, NATIVE_PUSH_GRACE_MS);
    timer.unref();
    this.pendingTimers.add(timer);
  }

  private async enqueueIfPending(pendingId: string, userId: string): Promise<void> {
    if (!this.isPending(pendingId)) return;
    const mode = await this.workspaceMode.getSnapshot();

    const current = this.cloudSession.getStatus();
    if (this.destroyed || !current.connected || current.userId !== userId) return;
    if (this.hostHelper.isClaimedHost() || !this.isPending(pendingId)) return;

    const recipientDeviceKids = this.recipients.resolveHelperApproverRoutingKids(mode);
    if (recipientDeviceKids.length === 0) return;

    this.egressQueue.enqueue(
      this.eventMapper.mapToOperatorHelperNotice(
        `operator.helper:${randomUUID()}`,
        userId,
        this.tunnelClient.getInstanceId(),
        recipientDeviceKids,
      ),
    );
  }

  private isPending(pendingId: string): boolean {
    return this.helpers.listPending().some((request) => request.pendingId === pendingId);
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    for (const timer of this.pendingTimers) clearTimeout(timer);
    this.pendingTimers.clear();
  }
}
