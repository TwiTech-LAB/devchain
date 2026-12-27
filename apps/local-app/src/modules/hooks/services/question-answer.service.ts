import { MAX_ANSWER_PARTS, MAX_PART_CHOICES } from '@devchain/shared';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { SESSION_LOG_SIGNAL } from '../../events/signals/session-turn-signals';
import { Injectable, Optional, type OnModuleDestroy } from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import {
  normalizeAskUserQuestions,
  type OpenCodeHook,
  type ProviderAnswers,
  type QuestionAnswerHook,
  type QuestionAnswerResponse,
  type QuestionAnswers,
} from '../dtos/ask-user-question.dto';
import type { LogPromptEnd } from './log-prompt';
import type { PostToolUseHookEvent } from '../dtos/hook-event.dto';
import {
  QUESTION_HOOK_TTL_MS,
  PendingAskUserQuestionService,
  type OpenCodeQuestionEntry,
  type ProviderQuestionEntry as Question,
} from './pending-ask-user-question.service';

const RECEIPT_WAIT_MS = 5000;
type Evidence =
  | LogPromptEnd
  | { accepted: boolean }
  | { answers: QuestionAnswers; annotated: boolean };
type Receipt = { status: 'answered' | 'terminal' | 'unknown'; answers: ProviderAnswers };
export type QuestionAnswerResult = Receipt | { status: 'uncertain' | 'failed' };

interface WaitingHook {
  sessionId: string;
  signal: AbortSignal;
  opened?: (entry: OpenCodeQuestionEntry) => void;
  finish: (response: QuestionAnswerResponse) => void;
}

interface ReceiptWait {
  entry: Question;
  settle: (receipt: Evidence) => void;
}

function pendingKey(sessionId: string, id: string): string {
  return JSON.stringify([sessionId, id]);
}

/** A tool result can end the question before PostToolUse delivers its answers. */
@Injectable()
export class QuestionAnswerService implements OnModuleDestroy {
  private readonly waiting = new Map<string, WaitingHook>();
  private readonly receipts = new Map<string, ReceiptWait>();
  private readonly terminalAnswers = new Set<
    (data: PostToolUseHookEvent, answers: QuestionAnswers) => void
  >();
  private closing = false;

  constructor(
    private readonly store: PendingAskUserQuestionService,
    @Optional() private readonly events?: EventEmitter2,
  ) {
    store.watchStarts((entry) => {
      if ('receipts' in entry && entry.provider === 'opencode')
        this.waiting.get(pendingKey(entry.sessionId, entry.id))?.opened?.(entry);
    });
    store.watchQuestionEnds((entry, _, end) => {
      this.waiting.get(entry.requestId)?.finish({});
      if (entry.provider === 'opencode') {
        this.receipts.get(entry.requestId)?.settle(end ?? null);
      }
    });
    store.watchSessionEnds((sessionId) => {
      for (const hook of this.waiting.values()) if (hook.sessionId === sessionId) hook.finish({});
      for (const wait of this.receipts.values())
        if (wait.entry.sessionId === sessionId) wait.settle(null);
    });
  }

  onModuleDestroy(): void {
    this.closing = true;
    for (const hook of this.waiting.values()) hook.finish({});
    for (const wait of this.receipts.values()) wait.settle(null);
  }

  wait(
    input: QuestionAnswerHook,
    signal: AbortSignal,
  ): Promise<QuestionAnswerResponse> | QuestionAnswerResponse {
    if (this.closing || signal.aborted) return {};
    if ('accepted' in input) {
      const { sessionId, call, accepted } = input;
      const id = JSON.stringify([call.session, call.message, call.id]);
      for (const wait of this.receipts.values()) {
        const { entry } = wait;
        if (entry.provider === 'opencode' && entry.sessionId === sessionId && entry.id === id) {
          wait.settle({ accepted });
          break;
        }
      }
      return {};
    }
    if ('provider' in input) return this.waitForLog(input, signal);
    const entry = this.store.getOpenQuestion(input.sessionId);
    if (
      !entry ||
      entry.claudeSessionId !== input.claudeSessionId ||
      !this.store.canAttachHook(entry, input.firedAtMs) ||
      !isDeepStrictEqual(entry.questions, normalizeAskUserQuestions(input.toolInput))
    )
      return {};

    return this.attach(entry, signal);
  }

  private waitForLog({ sessionId, call, fields }: OpenCodeHook, signal: AbortSignal) {
    const id = JSON.stringify([call.session, call.message, call.id]);
    const connect = (entry: OpenCodeQuestionEntry) => {
      const parts = entry.question.parts;
      if (
        entry.replyState ||
        entry.hook === 'lost' ||
        !this.store.isCurrent(entry) ||
        !parts.length ||
        parts.length > MAX_ANSWER_PARTS ||
        fields.length !== parts.length ||
        parts.some(
          (part, i) =>
            part.options.length > MAX_PART_CHOICES ||
            part.multiSelect !== (fields[i] === 'multiselect'),
        )
      )
        return {};
      return this.attach(entry, signal);
    };
    const current = this.store
      .getLogEntries(sessionId)
      .find(
        (entry): entry is OpenCodeQuestionEntry =>
          'receipts' in entry && entry.provider === 'opencode' && entry.id === id,
      );
    if (current) return connect(current);

    // Until the first database read there is a provider ID but no request ID.
    const key = pendingKey(sessionId, id);
    this.waiting.get(key)?.finish({});
    return new Promise<QuestionAnswerResponse>((resolve) => {
      const read = () => this.events?.emit(SESSION_LOG_SIGNAL, { sessionId });
      const expire = () => finish({});
      const deadline = setTimeout(expire, 10000);
      const refresh = setInterval(read, 1000);
      const finish = (response: QuestionAnswerResponse | Promise<QuestionAnswerResponse>) => {
        clearTimeout(deadline);
        clearInterval(refresh);
        signal.removeEventListener('abort', expire);
        this.waiting.delete(key);
        resolve(response);
      };
      this.waiting.set(key, {
        sessionId,
        signal,
        finish,
        opened: (entry) => finish(connect(entry)),
      });
      signal.addEventListener('abort', expire, { once: true });
      read();
    });
  }

  private attach(entry: Question, signal: AbortSignal): Promise<QuestionAnswerResponse> {
    this.waiting.get(entry.requestId)?.finish({});
    return new Promise((resolve) => {
      const lost = () => {
        if (this.waiting.get(entry.requestId) !== hook) return;
        hook.finish({});
        this.store.setHook(entry, 'lost');
      };
      const deadline =
        entry.provider === 'claude'
          ? setTimeout(lost, entry.createdAt + QUESTION_HOOK_TTL_MS - Date.now())
          : undefined;
      deadline?.unref();
      const hook: WaitingHook = {
        sessionId: entry.sessionId,
        signal,
        finish: (response) => {
          clearTimeout(deadline);
          signal.removeEventListener('abort', lost);
          this.waiting.delete(entry.requestId);
          resolve(response);
        },
      };
      this.waiting.set(entry.requestId, hook);
      signal.addEventListener('abort', lost, { once: true });
      this.store.setHook(entry, 'waiting');
    });
  }

  /** Called synchronously with the caller's ownership check. A late receipt still calls onReceipt. */
  async answer(
    entry: Question,
    answers: ProviderAnswers,
    onReceipt?: (result: Receipt) => void,
    actor: 'User' | 'Operator' = 'User',
  ): Promise<QuestionAnswerResult> {
    const hook = this.waiting.get(entry.requestId);
    if (!hook || hook.signal.aborted || entry.replyState || !this.store.isCurrent(entry))
      return { status: 'failed' };
    entry.replyState = 'sending';
    const key = entry.requestId;
    return new Promise((resolve) => {
      let rejected = false;
      let matchingEnd = false;
      const finish = (status: Receipt['status'], actual = answers) => {
        clearTimeout(timeout);
        // Only an ambiguous OpenCode operator result can still be corrected by the plugin.
        if (status !== 'unknown' || entry.provider !== 'opencode') this.receipts.delete(key);
        entry.replyState = 'answered';
        const result = { status, answers: actual };
        resolve(result);
        onReceipt?.(result);
      };
      const expire = () => {
        if (matchingEnd) return finish('unknown');
        entry.replyState = 'uncertain';
        resolve({ status: 'uncertain' });
      };
      const settle = (evidence: Evidence) => {
        if (evidence === null || evidence === 'error') {
          clearTimeout(timeout);
          this.receipts.delete(key);
          if (entry.replyState === 'answered') return;
          entry.replyState = evidence === 'error' ? 'failed' : 'uncertain';
          resolve({ status: entry.replyState });
          return;
        }
        if (Array.isArray(evidence)) {
          if (rejected || !isDeepStrictEqual(evidence, answers))
            return finish('terminal', evidence);
          if (actor === 'User') return finish('answered');
          // Equal values prove the answer, not who submitted it. Keep the original deadline.
          matchingEnd = true;
          if (entry.replyState === 'uncertain') finish('unknown');
          return;
        }
        if ('accepted' in evidence) {
          if (rejected) return;
          if (evidence.accepted) return finish('answered');
          rejected = true;
          if (matchingEnd) finish('terminal');
          return;
        }
        if (!isDeepStrictEqual(evidence.answers, answers))
          return finish('terminal', evidence.answers);
        if (entry.provider !== 'claude' || entry.hadAnnotations) return finish('unknown');
        finish(evidence.annotated ? 'terminal' : 'answered');
      };
      const timeout = setTimeout(expire, RECEIPT_WAIT_MS);
      this.receipts.set(key, { entry, settle });
      hook.finish(Array.isArray(answers) ? { parts: answers } : { answers });
      this.store.setHook(entry, 'lost');
    });
  }

  /** A terminal answer can arrive after the transcript has removed the picker from the store. */
  watchTerminalAnswers(
    watcher: (data: PostToolUseHookEvent, answers: QuestionAnswers) => void,
  ): void {
    this.terminalAnswers.add(watcher);
  }

  receive(data: PostToolUseHookEvent): void {
    if (!data.sessionId) return;
    const wait = Array.from(this.receipts.values()).find(
      ({ entry }) =>
        entry.provider === 'claude' &&
        entry.sessionId === data.sessionId &&
        entry.toolUseId === data.toolUseId,
    );
    const answers = typeof data.toolResponse === 'object' && data.toolResponse.answers;
    if (
      !answers ||
      typeof answers !== 'object' ||
      Array.isArray(answers) ||
      !Object.keys(answers).length ||
      !Object.values(answers).every((answer) => typeof answer === 'string')
    )
      return;
    if (!wait) {
      for (const watcher of this.terminalAnswers) watcher(data, answers as QuestionAnswers);
      return;
    }
    if (
      wait.entry.provider !== 'claude' ||
      wait.entry.claudeSessionId !== data.claudeSessionId ||
      wait.entry.projectId !== data.projectId
    )
      return;
    if (wait.entry.questions.every(({ question }) => Object.hasOwn(answers, question)))
      wait.settle({
        answers: answers as QuestionAnswers,
        annotated: Object.hasOwn(data.toolInput, 'annotations'),
      });
  }
}
