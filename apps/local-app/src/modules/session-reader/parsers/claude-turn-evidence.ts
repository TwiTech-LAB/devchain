/**
 * Claude turn state from ordered main-thread transcript evidence: whether the latest turn is
 * still open (busy) or ended (idle), and when that evidence was written. Busy/idle activity and
 * `metrics.isOngoing` both read it.
 */
import type { TranscriptQuestionResult } from '../../events/signals/session-turn-signals';
import type { Counts } from '../usage/jsonl-usage';
import type { UnifiedMessage } from '../dtos/unified-session.types';
import { isToolResultOnlyMessage } from '../adapters/utils/tool-result-fold';

export interface ClaudeTurnEvidence {
  open: boolean;
  /** Epoch ms of the transcript entry that set the state. */
  atMs: number;
}

export interface ClaudeRequestUsage {
  key: string;
  counts: Counts;
  model: string;
  at: string | null;
  /** The sub-agent that made the request (`agentId`); absent on main-thread requests. */
  agent?: string;
}

/** Present while the last main-thread message is an assistant turn that later entries can continue. */
export interface ClaudeMainFold {
  stopReason: string | null;
}

/** Results name only the call ID. The next slice can start between any call and its result. */
export class ClaudeQuestions {
  readonly open: Set<string>;
  last?: TranscriptQuestionResult;

  constructor(previous?: ClaudeQuestions) {
    this.open = new Set(previous?.open);
    this.last = previous?.last;
  }

  observe(message: UnifiedMessage): void {
    if (message.isSidechain) return;
    for (const call of message.toolCalls) {
      if (call.name === 'AskUserQuestion') this.open.add(call.id);
    }
    for (const result of message.toolResults) {
      if (this.open.delete(result.toolCallId))
        this.last = { toolUseId: result.toolCallId, rejected: result.isError === true };
    }
  }
}

/** The Claude adapter's continuation state between incremental parses. */
export interface ClaudeContinuationState {
  questions?: ClaudeQuestions;
  turn: ClaudeTurnEvidence | null;
  lastUsage?: ClaudeRequestUsage;
  inlineRequests?: ReadonlyMap<string | number, ClaudeRequestUsage>;
  mainFold?: ClaudeMainFold;
}

/**
 * The displayed-count fold of one main-thread message: the parser's turn fold with sidechain
 * messages left out, so an inline child between a Task call and its result cannot split the turn.
 */
export function foldMainThread(
  fold: ClaudeMainFold | undefined,
  message: UnifiedMessage,
): { folds: boolean; next: ClaudeMainFold | undefined } {
  const folds =
    fold !== undefined &&
    fold.stopReason !== 'end_turn' &&
    (message.role === 'assistant' || isToolResultOnlyMessage(message));
  if (message.role === 'assistant')
    return { folds, next: { stopReason: message.stopReason ?? null } };
  return { folds, next: folds ? fold : undefined };
}

/** The main-thread fold after a parsed message list (a folded message keeps its last stop reason). */
export function claudeMainFoldFromMessages(
  messages: readonly UnifiedMessage[],
): ClaudeMainFold | undefined {
  let fold: ClaudeMainFold | undefined;
  for (const message of messages)
    if (!message.isSidechain) fold = foldMainThread(fold, message).next;
  return fold;
}

const INTERRUPTION = /\[Request interrupted by user(?: for tool use)?\]/;
/** A built-in slash command (`/model`, `/compact`, ...) finished without an assistant turn. */
const LOCAL_COMMAND_RESULT = /<local-command-(?:stdout|stderr)>/;
/** Slash-command echo and caveat entries that open nothing by themselves. */
const COMMAND_METADATA = /^\s*<(?:command-name|command-message|command-args|local-command-caveat)>/;

/**
 * The turn evidence of one transcript entry, before any fold: `true` opens a turn, `false` ends
 * it, `null` says nothing (sidechain, metadata, tool-result plumbing).
 */
export function classifyClaudeTurnEntry(message: UnifiedMessage): boolean | null {
  if (message.isSidechain) return null;
  if (message.role === 'assistant') {
    return message.stopReason === null || message.stopReason === undefined
      ? true
      : message.stopReason === 'tool_use';
  }
  if (message.role !== 'user' || message.isMeta || message.isCompactSummary) return null;

  const text = message.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
  if (INTERRUPTION.test(text) || LOCAL_COMMAND_RESULT.test(text)) return false;
  if (COMMAND_METADATA.test(text)) return null;
  const opensTurn = message.content.some(
    (block) => (block.type === 'text' && block.text.trim().length > 0) || block.type === 'image',
  );
  return opensTurn ? true : null;
}

/**
 * The latest turn evidence in a parsed message list, scanning back from the end. A folded
 * assistant message carries the stop reason of its last entry, so it is dated by that entry
 * too: the same time an incremental parse stamps on it.
 */
export function claudeTurnFromMessages(messages: UnifiedMessage[]): ClaudeTurnEvidence | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const open = classifyClaudeTurnEntry(message);
    if (open !== null) {
      return { open, atMs: message.lastEntryAtMs ?? message.timestamp.getTime() };
    }
  }
  return null;
}

export function readClaudeContinuation(state: unknown): ClaudeContinuationState | undefined {
  if (typeof state !== 'object' || state === null || !('turn' in state)) return undefined;
  const { turn, lastUsage, inlineRequests, mainFold, questions } = state as ClaudeContinuationState;
  if (
    turn !== null &&
    (typeof turn !== 'object' || typeof turn.open !== 'boolean' || typeof turn.atMs !== 'number')
  )
    return undefined;
  const stateFields: ClaudeContinuationState =
    inlineRequests instanceof Map ? { turn, inlineRequests } : { turn };
  if (questions?.open instanceof Set) stateFields.questions = questions;
  if (mainFold && (mainFold.stopReason === null || typeof mainFold.stopReason === 'string'))
    stateFields.mainFold = { stopReason: mainFold.stopReason };
  if (lastUsage && typeof lastUsage.key === 'string' && lastUsage.counts)
    return { ...stateFields, lastUsage };
  return stateFields;
}
