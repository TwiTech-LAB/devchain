import type { gateEvents } from '../db/schema';

export type GateEvent = typeof gateEvents.$inferSelect;
export type DeliveryOutcome = NonNullable<GateEvent['outcome']>;

interface Actor {
  projectId: string;
  agentId: string;
  sessionId?: string | null;
}

export interface GateAttempt {
  projectId: string;
  requestId: string;
  attemptId: string;
  recipientIds: readonly string[];
}

/** A request for a code review. */
export interface GateRequest extends Actor {
  epics: readonly { epicId: string; phaseRootId: string }[];
  attemptId: string;
  recipientIds: readonly string[];
}

export interface GateDelivery {
  projectId: string;
  requestId: string;
  attemptId: string;
  agentId: string;
  outcome: Exclude<DeliveryOutcome, 'pending'>;
}

export interface GateReply extends Actor {
  requestId: string;
  decision: NonNullable<GateEvent['decision']>;
}

/** A finding that a decision lists as not fixed yet. */
export interface GateFinding extends Actor {
  requestId: string;
  /** The reviewer's short ref, unique in the request. */
  ref: string;
  tier: NonNullable<GateEvent['tier']>;
}
