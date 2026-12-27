import { NotFoundError } from '../../../common/errors/error-types';
import { OTHER_PROJECT } from '../../project-changes/project-change-entry';
import type { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import type { TransactionalStorage } from '../../storage/interfaces/storage.interface';
import type { HoldReason } from '../../terminal/services/human-prompt-state.service';
import type { CommandGuardError, DeliveryFailureCode, MessageOrigin } from './message-pool.types';

export type MessageFailureCode =
  | DeliveryFailureCode
  | Lowercase<CommandGuardError>
  | 'agent_disabled'
  | 'prompt_not_clear'
  | 'launch_failed'
  | 'delivery_failed';

export interface MessageFailure {
  readonly outcome: 'failed' | 'unconfirmed';
  readonly failure: MessageFailureCode;
  readonly origin: MessageOrigin;
  readonly recipient: { readonly agentId: string; readonly projectId: string };
  /** Absent when the message was refused before it got a log entry. */
  readonly messageId?: string;
  readonly reviewRequestId?: string;
}

/**
 * Records that a message did not reach its recipient, or that nobody can tell. The delivery
 * service calls this for a message that never reaches the pool, and the pool for all others.
 * No other caller may record an outcome, because each one would then appear twice.
 */
export function recordMessageFailure(
  journal: ProjectChangeJournal,
  agents: Pick<TransactionalStorage, 'getAgentSync'>,
  { outcome, failure, origin, recipient, messageId, reviewRequestId }: MessageFailure,
): void {
  const { projectId } = origin;
  const from = partyIn(projectId, agents, origin.sender);
  const to =
    recipient.projectId === projectId ? partyIn(projectId, agents, recipient.agentId) : HIDDEN;
  // The log entry of a message belongs to both projects, so its ID stays out too.
  const ownMessageId = from === HIDDEN || to === HIDDEN ? undefined : messageId;
  journal.append(projectId, {
    kind: 'message',
    code: outcome,
    ref: to.id,
    trackId: (to === HIDDEN ? from : to).trackId,
    related: {
      sender: from.id,
      recipient: to.id,
      messageId: ownMessageId,
      reviewRequestId,
    },
    details: { failure },
    ...(ownMessageId && { key: `message:${ownMessageId}` }),
  });
}

/** Records once for each hold that automatic messages to an agent wait. */
export function recordMessagesHeld(
  journal: ProjectChangeJournal,
  agent: { readonly id: string; readonly projectId: string; readonly trackId: string | null },
  waiting: number,
  holdReason: HoldReason,
): void {
  const { id: ref, projectId, trackId } = agent;
  journal.append(projectId, {
    kind: 'message',
    code: 'held',
    ...(holdReason !== 'operator_input' && { reason: holdReason }),
    ref,
    trackId,
    counters: { waiting },
  });
}

interface Party {
  readonly id: string;
  readonly trackId: string | null;
}

const HIDDEN: Party = { id: OTHER_PROJECT, trackId: null };

/** The sender or the recipient as the readers of the project may see it. */
function partyIn(
  projectId: string,
  agents: Pick<TransactionalStorage, 'getAgentSync'>,
  id: string,
): Party {
  if (id === 'operator' || id === 'system') return { id, trackId: null };
  try {
    const agent = agents.getAgentSync(id);
    return agent.projectId === projectId ? { id, trackId: agent.trackId } : HIDDEN;
  } catch (error) {
    // A guest has no agent row, and an agent can be deleted while its message waits. After any
    // other error nobody knows the project of the ID. The outcome is recorded in each case.
    return error instanceof NotFoundError ? { id, trackId: null } : HIDDEN;
  }
}
