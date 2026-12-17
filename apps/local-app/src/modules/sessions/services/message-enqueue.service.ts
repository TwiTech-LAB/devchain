import type { AssignmentIdentity } from './message-pool.types';
import { Injectable } from '@nestjs/common';
import {
  SessionsMessagePoolService,
  type EnqueueResult,
  type FailureDisclosurePolicy,
  type MessageDeliveryMode,
} from './sessions-message-pool.service';

export interface PoolMessage {
  readonly assignment?: AssignmentIdentity;
  readonly agentId: string;
  readonly text: string;
  readonly source: string;
  readonly submitKeys?: readonly string[];
  /** Keys sent before the paste (e.g. `['Escape']`). Immediate path only. */
  readonly preKeys?: readonly string[];
  /** Delay (ms) after `preKeys`, before the paste. Ignored without `preKeys`. */
  readonly preDelayMs?: number;
  readonly senderAgentId?: string;
  readonly deliveryMode?: MessageDeliveryMode;
  readonly immediate?: boolean;
  /** Raw command delivery; see `EnqueueOptions.commandGuard`. */
  readonly commandGuard?: { sessionId: string };
  readonly projectId?: string;
  readonly agentName?: string;
  readonly failureDisclosure?: FailureDisclosurePolicy;
  /** Caller-supplied idempotency key (mobile sends); threaded into the pool for dedup. */
  readonly clientMessageId?: string;
  /** Internal delivery safety policy derived from structured sender identity. */
  readonly deferWhileHumanTyping?: boolean;
  /** Internal marker for an explicit human submit that completes prompt ownership. */
  readonly humanPromptSubmit?: boolean;
  /** Text from outside this DevChain; see `EnqueueOptions.outsideText`. */
  readonly outsideText?: boolean;
  /** See `EnqueueOptions.admissionFence`. */
  readonly admissionFence?: number;
}

export interface MessageEnqueueResult extends EnqueueResult {
  readonly agentId: string;
}

export interface PoolStatus {
  readonly agentCount: number;
  readonly totalMessages: number;
  readonly pools: readonly {
    readonly agentId: string;
    readonly messageCount: number;
    readonly waitingMs: number;
  }[];
}

@Injectable()
export class MessageEnqueueService {
  constructor(private readonly pool: SessionsMessagePoolService) {}

  /** Read before resolving a session; pass back as `PoolMessage.admissionFence`. */
  getAdmissionFence(agentId: string): number {
    return this.pool.getAdmissionFence(agentId);
  }

  async enqueue(messages: readonly PoolMessage[]): Promise<MessageEnqueueResult[]> {
    const results: MessageEnqueueResult[] = [];

    for (const message of messages) {
      const result = await this.pool.enqueue(message.agentId, message.text, {
        source: message.source,
        submitKeys: message.submitKeys ? [...message.submitKeys] : undefined,
        preKeys: message.preKeys ? [...message.preKeys] : undefined,
        preDelayMs: message.preDelayMs,
        senderAgentId: message.senderAgentId,
        assignment: message.assignment,
        deliveryMode: message.deliveryMode,
        immediate: message.immediate,
        commandGuard: message.commandGuard,
        projectId: message.projectId,
        agentName: message.agentName,
        failureDisclosure: message.failureDisclosure,
        clientMessageId: message.clientMessageId,
        deferWhileHumanTyping: message.deferWhileHumanTyping,
        humanPromptSubmit: message.humanPromptSubmit,
        outsideText: message.outsideText,
        admissionFence: message.admissionFence,
      });

      results.push({ agentId: message.agentId, ...result });
    }

    return results;
  }

  async flush(agentId: string): Promise<void> {
    await this.pool.flushNow(agentId);
  }

  getPoolStatus(): PoolStatus {
    const pools = this.pool.getPoolStats().map((pool) => ({
      agentId: pool.agentId,
      messageCount: pool.messageCount,
      waitingMs: pool.waitingMs,
    }));

    return {
      agentCount: pools.length,
      totalMessages: pools.reduce((sum, pool) => sum + pool.messageCount, 0),
      pools,
    };
  }
}
