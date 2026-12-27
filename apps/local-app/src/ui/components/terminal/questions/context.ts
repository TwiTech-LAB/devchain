import { createContext, useContext } from 'react';
import type { LiveQuestion, QuestionAction } from '@devchain/shared';

export function terminalQuestionsQueryKey(projectId: string | null) {
  return ['terminal-questions', projectId] as const;
}

export function questionKey(q: LiveQuestion) {
  return JSON.stringify([
    q.projectId,
    q.sessionId,
    q.runId,
    q.requestId,
    q.revision,
    // A late confirmation can replace an uncertain or Unknown card at the same revision.
    ...(isProviderQuestion(q) && q.result ? [q.result.responder] : []),
  ]);
}

export type AnswerParts = Extract<QuestionAction, { parts: unknown }>['parts'];

export function isProviderQuestion(q: LiveQuestion) {
  return q.source === 'native' && q.kind === 'question';
}

export interface QuestionWrite {
  input: QuestionAction;
  sending: boolean;
}

export interface QuestionSelection {
  runId: string;
  requestId: string;
  knownNative: ReadonlySet<string>;
  receiptKey?: string;
}

interface Questions {
  blocked: boolean;
  focusedTerminal: { current: string | null };
  items: LiveQuestion[];
  dismissed: ReadonlySet<string>;
  selected: ReadonlyMap<string, QuestionSelection>;
  writes: ReadonlyMap<string, QuestionWrite>;
  /** Keys of closed questions that did not take the answer the user sent. */
  refused: ReadonlySet<string>;
  remember: (question: LiveQuestion) => void;
  markRead: (question: LiveQuestion) => void;
  discuss: (question: LiveQuestion) => void;
  show: (question: LiveQuestion) => void;
  dismiss: (question: LiveQuestion) => void;
  activate: (question: LiveQuestion) => Promise<void>;
  submit: (
    question: LiveQuestion,
    action: QuestionAction['action'],
    answer?: string | AnswerParts,
  ) => Promise<void>;
}

export const QuestionsContext = createContext<Questions | null>(null);
export function useTerminalQuestions() {
  return useContext(QuestionsContext);
}

export const refusedTitle = (q: LiveQuestion) =>
  q.state !== 'answered'
    ? 'Question closed'
    : isProviderQuestion(q) && q.result?.actionKey === 'terminal'
      ? 'Answered in the terminal'
      : 'Already answered';

export const refusedText = (q: LiveQuestion) =>
  q.state === 'answered' ? `Recorded answer: ${q.result?.text}` : 'Your answer was not used.';

export const unread = (q: LiveQuestion) => q.state === 'open' && q.readAt == null;

export function questionAttention(items: LiveQuestion[]) {
  const count = items.filter(unread).length;
  return {
    waiting: count > 0,
    label: count
      ? `Needs you (${count})`
      : `Questions (${items.filter((q) => q.state === 'open').length})`,
  };
}

function lastViewed(items: LiveQuestion[], selected?: QuestionSelection) {
  return items.find((q) => q.runId === selected?.runId && q.requestId === selected.requestId);
}

export function reopenQuestion(open: LiveQuestion[], selected?: QuestionSelection) {
  return open.find(unread) ?? lastViewed(open, selected) ?? open[0];
}

export function selectSessionQuestions(questions: Questions | null, sessionId: string) {
  const session = questions?.items.filter((q) => q.sessionId === sessionId) ?? [];
  // The user's rejected submission needs a notice until dismissal, even when the
  // winning answer also appears in operator history.
  const items = session.filter((q) => !q.operatorAnswer || questions?.refused.has(questionKey(q)));
  const selected = questions?.selected.get(sessionId);
  const isVisible = (q: LiveQuestion) => !questions?.dismissed.has(questionKey(q));
  // Selecting an open question must not also select its eventual receipt.
  // Only an explicit selection is visible, so closing it hides the entire history.
  if (!items.length && session.length) {
    const queue = session.sort((a, b) => b.operatorAnswer!.at - a.operatorAnswer!.at);
    const chosen = queue.find((q) => questionKey(q) === selected?.receiptKey && isVisible(q));
    return { items: session, queue, notices: [], active: chosen ?? queue[0], hidden: !chosen };
  }
  // A finished card never hides a question that waits. Its message moves to that question's card.
  const hasOpen = items.some((q) => q.state === 'open' && isVisible(q));
  const notices = hasOpen ? items.filter((q) => questions?.refused.has(questionKey(q))) : [];
  const queue = items.filter(
    (q) => !notices.includes(q) && !(hasOpen && q.result?.responder === 'Unknown'),
  );
  const visible = queue.filter(isVisible);
  // A new native wait takes priority once. Next can then explicitly select any
  // request without polling the same native wait pulling focus back to it.
  const active =
    visible
      .filter(
        (q) =>
          q.state === 'open' && q.source === 'native' && !selected?.knownNative.has(questionKey(q)),
      )
      .at(-1) ??
    // Keep the selected request through permission and escalation updates.
    // Dismissals and in-flight gestures still belong to an exact revision.
    lastViewed(visible, selected) ??
    visible.find(unread) ??
    visible[0];
  return {
    items,
    queue,
    notices,
    active: active ?? lastViewed(items, selected) ?? items[0],
    hidden: !active && items.length > 0,
  };
}

export function useSessionQuestions(sessionId: string) {
  const questions = useTerminalQuestions();
  return { questions, ...selectSessionQuestions(questions, sessionId) };
}

export const sameRun = (q: LiveQuestion, other: LiveQuestion) =>
  q.projectId === other.projectId &&
  q.runId === other.runId &&
  q.sessionId === other.sessionId &&
  q.agentId === other.agentId &&
  q.trackId === other.trackId;

export const sameRequest = (q: LiveQuestion, other: LiveQuestion) =>
  sameRun(q, other) && q.requestId === other.requestId;
