import { Inject, Injectable } from '@nestjs/common';
import { AppError } from '../../../common/errors/error-types';
import { AgentMessageDeliveryService } from '../../agent-message-delivery/agent-message-delivery.service';
import type { RecipientResult } from '../../agent-message-delivery/dtos/delivery.types';
import {
  ASK_QUESTION_DISMISS_DELAY_MS,
  PendingAskUserQuestionService,
} from '../../hooks/services/pending-ask-user-question.service';
import { ActiveSessionLookup } from '../../sessions/services/active-session-lookup.service';
import { SessionsMessageLogReadFacade } from '../../sessions/services/sessions-message-log-read.facade';
import { STORAGE_SERVICE, type AgentStorage } from '../../storage/interfaces/storage.interface';
import { agentProjectMismatch } from '../../storage/models/agent-errors';

interface UserAgentMessage {
  agentId: string;
  projectId: string;
  text: string;
  clientMessageId?: string;
  source: string;
}

interface UserMessageSender {
  senderName: string;
  framing: 'plain' | 'sender-footer';
}

export interface SendUserMessageResult {
  status: 'queued' | 'delivered';
  messageId?: string;
  clientMessageId?: string;
}

@Injectable()
export class UserAgentMessagingService {
  constructor(
    @Inject(STORAGE_SERVICE) private readonly storage: Pick<AgentStorage, 'getAgent'>,
    private readonly activeSessions: ActiveSessionLookup,
    private readonly delivery: AgentMessageDeliveryService,
    private readonly pendingQuestions: PendingAskUserQuestionService,
    private readonly messageLogRead: SessionsMessageLogReadFacade,
  ) {}

  async sendMessage(
    message: UserAgentMessage,
    resolveSender: () => UserMessageSender,
  ): Promise<SendUserMessageResult> {
    const { agentId, projectId, text, clientMessageId, source } = message;
    const agent = await this.storage.getAgent(agentId);
    if (agent.projectId !== projectId) {
      throw agentProjectMismatch(agentId, projectId);
    }

    // The pool claims fresh sends, including concurrent callers that both miss this lookup.
    if (clientMessageId) {
      const previous = this.messageLogRead.findSendReceipt(clientMessageId, agentId, source);
      if (previous) return this.toReceipt(previous, message);
    }

    const active = await this.activeSessions.getActiveSession(agentId, projectId);
    if (!active) {
      throw this.sessionNotRunning(agentId, projectId);
    }

    const sender = resolveSender();
    const { sessionId } = active;
    const pendingToolUseIds = this.pendingQuestions
      .getBySession(sessionId)
      .map(({ toolUseId }) => toolUseId);
    const { results } = await this.delivery.deliver(
      [agentId],
      {
        kind: 'mcp.direct',
        body: text,
        source,
        projectId,
        senderType: 'user',
        clientMessageId,
        ...sender,
      },
      {
        immediate: true,
        requireActiveSession: true,
        // Enter selects an option while the picker is open. Give Escape time to restore the prompt.
        ...(pendingToolUseIds.length > 0
          ? { preKeys: ['Escape'], preDelayMs: ASK_QUESTION_DISMISS_DELAY_MS }
          : {}),
      },
    );

    const result = results[0];
    const receipt = this.toReceipt(result, message);

    // Delivery can settle after the provider opens its next question.
    if (!result.duplicate) {
      try {
        for (const toolUseId of pendingToolUseIds) {
          this.pendingQuestions.clearByToolUseId(sessionId, toolUseId);
        }
      } catch {
        // The terminal write already happened. A cleanup error must not prompt a resend.
      }
    }

    return receipt;
  }

  private toReceipt(
    result: Pick<RecipientResult, 'status' | 'messageId' | 'error'> | undefined,
    { agentId, projectId, clientMessageId }: UserAgentMessage,
  ): SendUserMessageResult {
    if (!result || result.status === 'failed') {
      if (result?.error === 'SESSION_NOT_RUNNING') {
        throw this.sessionNotRunning(agentId, projectId);
      }
      throw new AppError(result?.error ?? 'Message delivery failed', 'SEND_FAILED', 502);
    }

    return {
      status: result.status === 'delivered' ? 'delivered' : 'queued',
      ...(result.messageId ? { messageId: result.messageId } : {}),
      ...(clientMessageId ? { clientMessageId } : {}),
    };
  }

  private sessionNotRunning(agentId: string, projectId: string): AppError {
    return new AppError(
      'No running session for this agent. Launch the agent first.',
      'SESSION_NOT_RUNNING',
      409,
      { agentId, projectId },
    );
  }
}
