import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { AgentDisabledError } from '../../common/errors/error-types';
import { SessionLaunchError } from '../session-terminal-runtime/dtos/active-session-info.dto';
import { ProjectChangeJournal } from '../project-changes/project-change-journal';
import {
  STORAGE_SERVICE,
  type AgentStorage,
  type TransactionalStorage,
} from '../storage/interfaces/storage.interface';
import { MessageEnqueueService } from '../sessions/services/message-enqueue.service';
import { SessionLauncherFacade } from '../sessions/services/session-launcher-facade.service';
import { ActiveSessionLookup } from '../sessions/services/active-session-lookup.service';
import { GuestDeliveryService } from '../terminal/services/guest-delivery.service';
import { DeliveryRecipientResolver } from './ports/delivery-recipient-resolver';
import { DeliveryFormatter } from './ports/delivery-formatter';
import type {
  AgentDescriptor,
  AgentMessageDeliveryMessage,
  AgentMessageRouting,
  DeliveryMessage,
  DeliveryPolicy,
  DeliveryOutcome,
  RecipientResult,
} from './dtos/delivery.types';
import type {
  GuestRegistration,
  TerminalDeliveryResult,
} from '../terminal/services/terminal-delivery.types';
import { EventsService } from '../events/services/events.service';
import { aggregateDeliveryStatus } from './delivery-outcome';
import {
  AGENT_DISABLED_DELIVERY_ERROR,
  reviewDelivery,
  assignmentForRecipient,
  type MessageOrigin,
} from '../sessions/services/message-pool.types';
import {
  recordMessageFailure,
  type MessageFailureCode,
} from '../sessions/services/message-failure-change';

/** A launch that started after the first check can still find the agent disabled. */
function isAgentDisabledFailure(error: unknown): boolean {
  return (
    error instanceof AgentDisabledError ||
    (error instanceof SessionLaunchError && error.details.cause instanceof AgentDisabledError)
  );
}

function originOf(message: DeliveryMessage): MessageOrigin {
  const { senderAgentId, senderType, sourceProjectId, projectId } = message;
  return {
    projectId: sourceProjectId ?? projectId,
    sender: senderAgentId ?? (senderType === 'user' ? 'operator' : 'system'),
  };
}

@Injectable()
export class AgentMessageDeliveryService {
  private readonly logger = new Logger(AgentMessageDeliveryService.name);

  constructor(
    private readonly recipientResolver: DeliveryRecipientResolver,
    private readonly sessionLauncher: SessionLauncherFacade,
    private readonly formatter: DeliveryFormatter,
    private readonly messageEnqueue: MessageEnqueueService,
    private readonly guestDelivery: GuestDeliveryService,
    private readonly activeSessionLookup: ActiveSessionLookup,
    private readonly eventsService: EventsService,
    @Inject(STORAGE_SERVICE)
    private readonly storage: Pick<AgentStorage, 'isAgentDisabled'> &
      Pick<TransactionalStorage, 'getAgentSync'>,
    @Optional() private readonly journal: ProjectChangeJournal = new ProjectChangeJournal(),
  ) {}

  formatMessage(message: DeliveryMessage): string {
    return this.formatter.format(message);
  }

  async deliver(
    recipients: string[],
    message: DeliveryMessage,
    policy: DeliveryPolicy = {},
  ): Promise<DeliveryOutcome> {
    const { agentIds } = await this.recipientResolver.resolve(recipients);

    if (agentIds.length === 0) {
      this.logger.debug('No recipients resolved, nothing to deliver');
      return { status: 'delivered', results: [] };
    }

    const results: RecipientResult[] = [];

    for (const agentId of agentIds) {
      const result = await this.deliverToAgent(agentId, message, policy);
      results.push(result);
    }

    const status = aggregateDeliveryStatus(results);
    return { status, results };
  }

  async deliverAgentMessage(
    agentDescriptors: readonly AgentDescriptor[],
    routing: AgentMessageRouting,
    message: AgentMessageDeliveryMessage,
    policy: DeliveryPolicy = {},
  ): Promise<DeliveryOutcome> {
    const outcome = await this.deliver(
      agentDescriptors.map((descriptor) => descriptor.agentId),
      message,
      policy,
    );

    if (agentDescriptors.length === 0) {
      return outcome;
    }

    try {
      const recipients = this.reconcileAgentRecipients(agentDescriptors, outcome.results);
      const projectId =
        routing.routingKind === 'project' ? routing.sourceProjectId : message.projectId;
      await this.eventsService.publish('agent.message.sent', {
        projectId,
        senderAgentId: message.senderAgentId,
        senderAgentName: message.senderName,
        ...routing,
        recipients,
        recipientCount: recipients.length,
        deliveryStatus: outcome.status,
      });
    } catch (error) {
      this.logger.error({
        senderAgentId: message.senderAgentId,
        descriptorAgentIds: agentDescriptors.map((descriptor) => descriptor.agentId),
        resultAgentIds: outcome.results.map((result) => result.agentId),
        error:
          routing.routingKind === 'project'
            ? 'EVENT_PUBLISH_FAILED'
            : error instanceof Error
              ? error.message
              : String(error),
      });
    }

    return outcome;
  }

  private async deliverToAgent(
    agentId: string,
    message: DeliveryMessage,
    policy: DeliveryPolicy,
  ): Promise<RecipientResult> {
    let failure: MessageFailureCode = 'delivery_failed';
    try {
      // Read before any session is resolved: the pool refuses the message if Disable advances
      // the fence meanwhile, so it never reaches a session started after Enable.
      const admissionFence = this.messageEnqueue.getAdmissionFence(agentId);
      if (this.storage.isAgentDisabled(agentId)) {
        return this.refuse(agentId, message, AGENT_DISABLED_DELIVERY_ERROR, 'agent_disabled');
      }
      if (policy.requireActiveSession) {
        // Deliver-only: validate an active session exists but never launch one.
        // Eliminates the pre-check→deliver race where ensureActiveSession would
        // otherwise auto-launch behind the caller's back.
        const active = await this.activeSessionLookup.getActiveSession(agentId, message.projectId);
        if (!active) {
          return this.refuse(agentId, message, 'SESSION_NOT_RUNNING', 'no_active_session');
        }
      } else {
        failure = 'launch_failed';
        await this.sessionLauncher.ensureActiveSession(agentId, message.projectId);
        failure = 'delivery_failed';
      }
      const formattedText = this.formatter.format(message);
      const [poolResult] = await this.messageEnqueue.enqueue([
        {
          agentId,
          text: formattedText,
          source: message.source,
          submitKeys: policy.submitKeys ? [...policy.submitKeys] : ['Enter'],
          senderAgentId: message.senderAgentId,
          ...reviewDelivery(message),
          origin: originOf(message),
          assignment:
            message.kind === 'pooled'
              ? assignmentForRecipient(message.assignment, message.projectId, agentId)
              : undefined,
          deliveryMode: policy.deliveryMode,
          immediate: policy.immediate,
          projectId: message.projectId,
          agentName: undefined,
          clientMessageId: message.clientMessageId,
          deferWhileHumanTyping:
            message.kind === 'pooled' ||
            message.senderType === 'agent' ||
            message.senderType === 'guest',
          humanPromptSubmit: message.senderType === 'user',
          outsideText: message.outsideText === true || message.senderType === 'guest',
          admissionFence,
          ...(message.kind === 'mcp.project' ? { failureDisclosure: 'project-safe' as const } : {}),
        },
      ]);
      if (!poolResult) {
        return this.deliveryFailure(
          agentId,
          message,
          'Message enqueue returned no result',
          failure,
        );
      }
      // The pool has recorded this outcome when it is a failure.
      return {
        agentId,
        status: poolResult.status,
        ...(poolResult.status === 'failed' && poolResult.error ? { error: poolResult.error } : {}),
        ...(poolResult.logEntryId ? { messageId: poolResult.logEntryId } : {}),
        ...(poolResult.duplicate ? { duplicate: poolResult.duplicate } : {}),
      };
    } catch (error) {
      if (isAgentDisabledFailure(error)) {
        return this.refuse(agentId, message, AGENT_DISABLED_DELIVERY_ERROR, 'agent_disabled');
      }
      const msg = error instanceof Error ? error.message : String(error);
      return this.deliveryFailure(agentId, message, msg, failure);
    }
  }

  private deliveryFailure(
    agentId: string,
    message: DeliveryMessage,
    error: string,
    failure: MessageFailureCode,
  ): RecipientResult {
    if (message.kind !== 'mcp.project') return this.refuse(agentId, message, error, failure);

    const code = 'DELIVERY_FAILED';
    this.logger.error({ code, agentId, projectId: message.projectId });
    return this.refuse(agentId, message, code, 'project_delivery_failed');
  }

  /** Every failure of a message that the pool did not take ends here. */
  private refuse(
    agentId: string,
    message: DeliveryMessage,
    error: string,
    failure: MessageFailureCode,
  ): RecipientResult {
    recordMessageFailure(this.journal, this.storage, {
      outcome: 'failed',
      failure,
      origin: originOf(message),
      recipient: { agentId, projectId: message.projectId },
      reviewRequestId: message.requestId,
    });
    return { agentId, status: 'failed', error };
  }

  async deliverToGuest(
    registration: GuestRegistration,
    text: string,
    submitKeys?: readonly string[],
  ): Promise<TerminalDeliveryResult> {
    return this.guestDelivery.deliverToGuest(
      { name: registration.tmuxSessionId, registration },
      text,
      submitKeys ? { submitKeys: [...submitKeys] } : undefined,
    );
  }

  private reconcileAgentRecipients(
    descriptors: readonly AgentDescriptor[],
    results: readonly RecipientResult[],
  ): Array<AgentDescriptor & Pick<RecipientResult, 'status'>> {
    const descriptorsById = new Map(
      descriptors.map((descriptor) => [descriptor.agentId, descriptor]),
    );
    const resultsById = new Map(results.map((result) => [result.agentId, result]));

    if (
      descriptorsById.size !== descriptors.length ||
      resultsById.size !== results.length ||
      descriptorsById.size !== resultsById.size ||
      [...descriptorsById.keys()].some((agentId) => !resultsById.has(agentId))
    ) {
      throw new Error('Agent descriptor and delivery result IDs do not reconcile');
    }

    return descriptors.map((descriptor) => ({
      ...descriptor,
      status: resultsById.get(descriptor.agentId)!.status,
    }));
  }
}
