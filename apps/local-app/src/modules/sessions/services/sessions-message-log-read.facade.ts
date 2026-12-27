import { Injectable } from '@nestjs/common';
import { MessageLogService } from './message-log.service';
import {
  repeatedRefusal,
  type DeliveryFailureCode,
  type MessageLogEntry,
} from './message-pool.types';

/**
 * One pending mobile message projected for `chat.getPendingMessages` — the wire
 * shape mobile reconciles its outbox against. `messageId` is the server log-entry
 * id; `status` is the ledger state (delivered = tmux paste succeeded, NOT
 * transcript presence).
 */
export interface PendingMobileMessage {
  messageId: string;
  clientMessageId: string;
  text: string;
  status: 'queued' | 'delivered' | 'failed' | 'unconfirmed';
  timestamp: number;
  deliveredAt?: number;
  failureCode?: DeliveryFailureCode;
}

@Injectable()
export class SessionsMessageLogReadFacade {
  constructor(private readonly messageLog: MessageLogService) {}

  /** The caller authorizes the agent against the project before looking up its receipt. */
  findSendReceipt(
    clientMessageId: string,
    agentId: string,
    source: string,
  ): { messageId: string; status: MessageLogEntry['status']; error?: string } | null {
    const entry = this.messageLog.findByClientMessageId(clientMessageId, agentId, source);
    return entry ? { messageId: entry.id, status: entry.status, ...repeatedRefusal(entry) } : null;
  }

  /**
   * Pending mobile sends for `agentId`/`projectId` whose `clientMessageId` is in
   * `clientMessageIds`. Scoped to `source==='mobile'` so it can never surface a
   * desktop/agent-origin message. Caller must have already authorized the agent
   * against the project (the RPC does so before delegating here).
   */
  queryPendingMobile(
    agentId: string,
    projectId: string,
    clientMessageIds: string[],
  ): PendingMobileMessage[] {
    const wanted = new Set(clientMessageIds);
    return this.messageLog
      .query({ agentId, projectId, source: 'mobile' })
      .filter((entry) => !!entry.clientMessageId && wanted.has(entry.clientMessageId))
      .map((entry) => ({
        messageId: entry.id,
        clientMessageId: entry.clientMessageId as string,
        text: entry.text,
        status: entry.status,
        timestamp: entry.timestamp,
        ...(entry.deliveredAt !== undefined ? { deliveredAt: entry.deliveredAt } : {}),
        ...(entry.failureCode !== undefined ? { failureCode: entry.failureCode } : {}),
      }));
  }
}
