import { createContext, useContext } from 'react';
import type { LiveQuestion, QuestionAction } from '@devchain/shared';

export function terminalQuestionsQueryKey(projectId: string | null) {
  return ['terminal-questions', projectId] as const;
}

export function questionKey(q: LiveQuestion) {
  return JSON.stringify([q.projectId, q.sessionId, q.runId, q.requestId, q.revision]);
}

export interface QuestionWrite {
  input: QuestionAction;
  sending: boolean;
}

export interface QuestionSelection {
  runId: string;
  requestId: string;
  knownNative: ReadonlySet<string>;
}

interface Questions {
  blocked: boolean;
  focusedTerminal: { current: string | null };
  items: LiveQuestion[];
  dismissed: ReadonlySet<string>;
  selected: ReadonlyMap<string, QuestionSelection>;
  writes: ReadonlyMap<string, QuestionWrite>;
  remember: (question: LiveQuestion) => void;
  markRead: (question: LiveQuestion) => void;
  discuss: (question: LiveQuestion) => void;
  show: (question: LiveQuestion) => void;
  dismiss: (question: LiveQuestion) => void;
  activate: (question: LiveQuestion) => Promise<void>;
  submit: (
    question: LiveQuestion,
    action: QuestionAction['action'],
    choiceId?: string,
  ) => Promise<void>;
}

export const QuestionsContext = createContext<Questions | null>(null);
export function useTerminalQuestions() {
  return useContext(QuestionsContext);
}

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
  const items = questions?.items.filter((q) => q.sessionId === sessionId) ?? [];
  const selected = questions?.selected.get(sessionId);
  const visible = items.filter((q) => !questions?.dismissed.has(questionKey(q)));
  // A new native wait takes priority once. Next can then explicitly select any
  // request without polling the same native wait pulling focus back to it.
  const active =
    visible
      .filter((q) => q.source === 'native' && !selected?.knownNative.has(questionKey(q)))
      .at(-1) ??
    // Keep the selected request through permission and escalation updates.
    // Dismissals and in-flight gestures still belong to an exact revision.
    lastViewed(visible, selected) ??
    visible.find(unread) ??
    visible[0];
  return {
    items,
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
