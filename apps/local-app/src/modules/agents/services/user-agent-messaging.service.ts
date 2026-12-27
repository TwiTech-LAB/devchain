import { Inject, Injectable } from '@nestjs/common';
import { AppError } from '../../../common/errors/error-types';
import { AgentMessageDeliveryService } from '../../agent-message-delivery/agent-message-delivery.service';
import type { RecipientResult } from '../../agent-message-delivery/dtos/delivery.types';
import { ActiveSessionLookup } from '../../sessions/services/active-session-lookup.service';
import { isPromptRefusal, type PromptRefusal } from '../../sessions/services/message-pool.types';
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
  /** `unconfirmed`: the text can be in the terminal, and it is not sent again. */
  status: 'queued' | 'delivered' | 'unconfirmed';
  messageId?: string;
  clientMessageId?: string;
}

const PROMPT_REFUSAL_MESSAGES: Readonly<Record<PromptRefusal, string>> = {
  PROMPT_NOT_CLEAR:
    'A key of the operator left text or a menu in the prompt of this agent. ' +
    'Nothing was sent. Clear the prompt, then send the message again.',
  PROMPT_OPEN:
    'The agent waits for an answer of the user, and a message is not an answer. ' +
    'Nothing was sent. Only the user can answer. Then send the message again.',
  PROMPT_HAS_UNSENT_TEXT:
    'Text of an earlier message is still in the input box of this agent. ' +
    'Nothing was sent. Only the user can send or clear this text. Then send the message again.',
};

@Injectable()
export class UserAgentMessagingService {
  constructor(
    @Inject(STORAGE_SERVICE) private readonly storage: Pick<AgentStorage, 'getAgent'>,
    private readonly activeSessions: ActiveSessionLookup,
    private readonly delivery: AgentMessageDeliveryService,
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
      { immediate: true, requireActiveSession: true },
    );
    return this.toReceipt(results[0], message);
  }

  private toReceipt(
    result: Pick<RecipientResult, 'status' | 'messageId' | 'error'> | undefined,
    { agentId, projectId, clientMessageId }: UserAgentMessage,
  ): SendUserMessageResult {
    if (!result || result.status === 'failed') {
      if (result?.error === 'SESSION_NOT_RUNNING') {
        throw this.sessionNotRunning(agentId, projectId);
      }
      const error = result?.error;
      if (isPromptRefusal(error)) {
        throw new AppError(PROMPT_REFUSAL_MESSAGES[error], 'PROMPT_NOT_CLEAR', 409, {
          agentId,
          projectId,
        });
      }
      throw new AppError(result?.error ?? 'Message delivery failed', 'SEND_FAILED', 502);
    }

    return {
      status:
        result.status === 'delivered' || result.status === 'unconfirmed' ? result.status : 'queued',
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
