import { Injectable } from '@nestjs/common';
import { createLogger } from '../../../common/logging/logger';
import { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import { ProviderAdapterFactory } from '../../providers/adapters/provider-adapter.factory';
import { SessionsService } from './sessions.service';
import {
  FAILURE_NOTICE_SOURCE,
  type FailureDisclosurePolicy,
  type PooledMessage,
} from './message-pool.types';
import {
  discloseFailureReason,
  getStrictestFailureDisclosure,
} from './delivery-failure-disclosure';

const logger = createLogger('DeliveryFailureNotifier');

@Injectable()
export class DeliveryFailureNotifierService {
  constructor(
    private readonly terminalIO: TerminalIOService,
    private readonly sessions: SessionsService,
    private readonly providerAdapterFactory: ProviderAdapterFactory,
  ) {}

  async notifySendersOfFailure(
    messages: PooledMessage[],
    recipientAgentId: string,
    reason: string,
    options: { failureDisclosure?: FailureDisclosurePolicy; signal?: AbortSignal } = {},
  ): Promise<void> {
    const { signal } = options;
    // The pool may have filtered out the only project-safe entry.
    const failureDisclosure =
      options.failureDisclosure === 'project-safe'
        ? 'project-safe'
        : getStrictestFailureDisclosure(messages);
    const disclosedReason = discloseFailureReason(failureDisclosure, reason);
    const senderAgentIds = new Set<string>();
    for (const msg of messages) {
      if (msg.senderAgentId && msg.source !== FAILURE_NOTICE_SOURCE) {
        senderAgentIds.add(msg.senderAgentId);
      }
    }

    if (senderAgentIds.size === 0) {
      logger.debug({ recipientAgentId }, 'No senders to notify of failure');
      return;
    }

    logger.info(
      { recipientAgentId, senderCount: senderAgentIds.size, reason: disclosedReason },
      'Notifying senders of delivery failure',
    );

    for (const senderAgentId of senderAgentIds) {
      if (signal?.aborted) return;
      try {
        const activeSessions = await this.sessions.listActiveSessions();
        if (signal?.aborted) return;
        const session = activeSessions.find((s) => s.agentId === senderAgentId);

        if (!session || !session.tmuxSessionId) {
          logger.debug(
            { senderAgentId, recipientAgentId },
            'No active session for sender, skipping failure notification',
          );
          continue;
        }

        const failureMessage = `[Delivery Failed] Message to agent ${recipientAgentId} could not be delivered: ${disclosedReason}`;
        const { followNote } =
          await this.providerAdapterFactory.getRuntimePromptBehaviorForAgent(senderAgentId);

        if (signal?.aborted) return;
        await this.terminalIO.deliverImmediate({ name: session.tmuxSessionId }, failureMessage, {
          failureNotice: true,
          protectedDelivery: signal && {
            signal,
            allowRecovery: false,
            isCurrent: () => !signal.aborted,
          },
          submitKeys: ['Enter'],
          confirm: false,
          followNote: followNote === true,
        });

        logger.debug({ senderAgentId, recipientAgentId }, 'Failure notification sent to sender');
      } catch (error) {
        if (signal?.aborted) return;
        const errorMsg = error instanceof Error ? error.message : String(error);
        const disclosedError = discloseFailureReason(failureDisclosure, errorMsg);
        logger.warn(
          { senderAgentId, recipientAgentId, error: disclosedError },
          'Failed to notify sender of delivery failure (best-effort, ignored)',
        );
      }
    }
  }
}
