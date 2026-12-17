import {
  InterruptedPasteError,
  isForegroundRefusal,
  ShellForegroundError,
} from '../../terminal/services/terminal-io/delivery';
import {
  FAILURE_NOTICE_SOURCE,
  type AssignmentIdentity,
  type PooledMessage,
} from './message-pool.types';

export interface AssignmentFailureNotice {
  readonly assignment: AssignmentIdentity;
  readonly recipientAgentId: string;
  readonly receiptId: string;
  readonly batchId?: string;
  readonly text: string;
}

/** Never forward a terminal error, rendered assignment or provider output to another pane. */
export function assignmentFailureNotice(
  message: Pick<PooledMessage, 'assignment' | 'source' | 'logEntryId'>,
  recipientAgentId: string,
  error: unknown,
  batchId?: string,
): AssignmentFailureNotice | undefined {
  const { assignment, logEntryId: receiptId } = message;
  if (
    !assignment ||
    assignment.assignerAgentId === recipientAgentId ||
    message.source === FAILURE_NOTICE_SOURCE
  )
    return;
  let detail: string;
  if (error instanceof InterruptedPasteError) {
    detail =
      'No input was sent for this assignment. Inspect earlier input in the pane before retrying.';
  } else if (isForegroundRefusal(error)) {
    const reason =
      error instanceof ShellForegroundError
        ? 'The original shell is in the foreground.'
        : 'DevChain could not verify the foreground program.';
    const action = error.writePossible
      ? 'Input may have reached the terminal. Inspect the recipient’s pane before retrying.'
      : 'No input was sent.';
    detail = `${reason} ${action}`;
  } else {
    return;
  }

  return {
    assignment,
    recipientAgentId,
    receiptId,
    batchId,
    text: `[Assignment delivery failed] Epic ${assignment.epicId}, recipient ${recipientAgentId}. ${detail} Receipt ${receiptId}.`,
  };
}
