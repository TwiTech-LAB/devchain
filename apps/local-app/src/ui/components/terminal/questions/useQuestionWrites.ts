import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { LiveQuestion, QuestionAction } from '@devchain/shared';
import { useToast } from '@/ui/hooks/use-toast';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { fetchJsonOrThrow, SessionApiError } from '@/ui/lib/http-json';
import { terminalBlockedByDialog } from '../terminal-controls';
import {
  isProviderQuestion,
  type AnswerParts,
  questionKey,
  sameRequest,
  terminalQuestionsQueryKey,
  type QuestionWrite,
} from './context';
import { useTerminalWindows } from '@/ui/terminal-windows';

const PROVIDER_STATUS_WINDOW_MS = 60_000;

/** The question no longer belongs to a run of this project. */
function isGone(error: unknown) {
  return error instanceof SessionApiError && [403, 404, 409, 410].includes(error.status);
}

interface LocalRequest {
  question: LiveQuestion;
  write?: QuestionWrite;
  /** A submitted provider answer outlives the write controls of its original revision. */
  follow?: { sentKey?: string; missingSince?: number; reading?: boolean };
  /** The server closed the question without the user's answer. `question` is the closed one. */
  refused?: boolean;
  /**
   * A provider question ends once. The record stays until the next run, so an older list, a late
   * read or another revision cannot start it again.
   */
  over?: boolean;
}

function localAnswer(q: LiveQuestion, input: QuestionAction, result: LiveQuestion) {
  return (
    input.action === 'answer' &&
    'choiceId' in input &&
    sameRequest(q, result) &&
    result.state === 'answered' &&
    result.revision === q.revision + 1 &&
    result.result?.responder === 'User' &&
    result.result.actionKey === input.actionKey &&
    result.result.choiceId === input.choiceId
  );
}

function refusal(
  { question, write }: LocalRequest,
  result: LiveQuestion,
): LocalRequest | undefined {
  if (write?.input.action !== 'answer' || !sameRequest(question, result)) return;
  const closed = result.state === 'withdrawn' || result.state === 'resolved';
  const decidedElsewhere =
    result.state === 'answered' &&
    result.result &&
    result.result.actionKey !== write.input.actionKey;
  if (closed || decidedElsewhere) return { question: result, refused: true };
}

function receipt(entry: LocalRequest, result: LiveQuestion): LocalRequest | undefined {
  const refused = refusal(entry, result);
  if (refused) return refused;
  const { question, write } = entry;
  if (!sameRequest(question, result) || result.state !== 'answered' || result.notice === 'sent')
    return;
  if (
    question.state === 'answered'
      ? question.result?.actionKey === result.result?.actionKey
      : write && localAnswer(question, write.input, result)
  )
    return { question: result };
}

export function useQuestionWrites(
  projectId: string | null,
  data: LiveQuestion[] | undefined,
  refreshedAt: number,
) {
  const apiFetch = useFetchFactory();
  const { toast } = useToast();
  const client = useQueryClient();
  const windows = useTerminalWindows();
  const latest = useRef(windows);
  useLayoutEffect(() => {
    latest.current = windows;
  });
  const requests = useRef(new Map<string, LocalRequest>());
  const [local, setLocal] = useState<LocalRequest[]>([]);
  const update = useCallback((id: string, value?: LocalRequest) => {
    if (value) requests.current.set(id, value);
    else requests.current.delete(id);
    setLocal([...requests.current.values()]);
  }, []);
  useLayoutEffect(() => {
    const active = requests.current;
    return () => active.clear();
  }, []);

  const status = useCallback(
    (q: LiveQuestion) =>
      fetchJsonOrThrow<LiveQuestion>(
        `/api/projects/${q.projectId}/questions/${q.requestId}`,
        { signal: AbortSignal.timeout?.(10000) },
        'Question status unavailable',
        apiFetch,
      ),
    [apiFetch],
  );

  const endProvider = useCallback(
    (question: LiveQuestion) => update(question.requestId, { question, over: true }),
    [update],
  );

  // The POST, the list and the detail read can arrive in any order. Only a final
  // result consumes the sent key. A passive card never turns into a refusal.
  const reconcileProvider = useCallback(
    (entry: LocalRequest, result: LiveQuestion, fromRead = false) => {
      const { question: q, follow } = entry;
      const id = q.requestId;
      if (!follow || requests.current.get(id)?.follow !== follow || !sameRequest(q, result)) return;
      const { sentKey } = follow;
      const decision = result.result;
      if (decision && decision.responder !== 'Unknown') {
        // A detail read can see an operator receipt before the next list does.
        if (fromRead && result.operatorAnswer) {
          client.setQueryData<LiveQuestion[]>(terminalQuestionsQueryKey(q.projectId), (list) =>
            list && !list.some((item) => sameRequest(q, item)) ? [...list, result] : list,
          );
        }
        if (sentKey && decision.actionKey !== sentKey) {
          update(id, { question: result, refused: true });
        } else {
          endProvider(q);
          if (!sentKey && decision.actionKey === 'terminal')
            toast({ title: 'Answered in the terminal', description: q.agentName });
        }
        return;
      }
      const closed = result.state === 'resolved' || result.state === 'withdrawn';
      if (!closed && q.result?.responder === 'Unknown' && !decision) return;
      if (closed || (!sentKey && decision?.responder !== 'Unknown')) {
        endProvider(q);
        toast({
          title:
            result.notice === 'uncertain' || result.notice === 'sending'
              ? 'Answer not confirmed. It may have arrived. Check the terminal.'
              : 'No longer pending. Answer not confirmed.',
          description: q.agentName,
        });
        return;
      }
      // A provisional read must leave a pending POST free to deliver its own result.
      if (fromRead && requests.current.get(id)?.write?.sending) return;
      update(id, { question: result, follow });
    },
    [client, endProvider, toast, update],
  );

  // Only an actual list refresh triggers a follow-up read. A new list entry
  // replaces the tracking record so an older read cannot change the new view.
  const refreshProviders = useCallback(
    (list: LiveQuestion[], visible: LiveQuestion[], onScreen: (q: LiveQuestion) => boolean) => {
      for (const q of visible) {
        if (!requests.current.has(q.requestId))
          requests.current.set(q.requestId, { question: q, follow: {} });
      }
      for (const [id, entry] of requests.current) {
        const { question: q, follow } = entry;
        if (q.projectId !== projectId || !follow) continue;
        if (list.some((item) => item.sessionId === q.sessionId && item.runId !== q.runId)) {
          update(id);
          continue;
        }
        const listed = list.find((item) => sameRequest(q, item));
        if (listed) {
          if (listed.operatorAnswer) reconcileProvider(entry, listed);
          else if (
            follow.missingSince !== undefined ||
            (!entry.write?.sending &&
              (listed.revision !== q.revision || listed.notice !== q.notice))
          ) {
            update(
              id,
              follow.sentKey
                ? { question: listed, follow: { sentKey: follow.sentKey } }
                : undefined,
            );
          }
          continue;
        }
        if (
          !follow.sentKey &&
          !visible.some((item) => sameRequest(item, q)) &&
          !(q.result?.responder === 'Unknown' && onScreen(q))
        )
          continue;
        follow.missingSince ??= Date.now();
        if (follow.reading || Date.now() - follow.missingSince >= PROVIDER_STATUS_WINDOW_MS)
          continue;
        follow.reading = true;
        void status(q)
          .then((result) => {
            if (result) reconcileProvider(entry, result, true);
          })
          .catch((error) => {
            if (requests.current.get(id)?.follow !== follow) return;
            // A restored terminal can have an empty list, which does not name its new run.
            const gone = isGone(error);
            if (!gone && (follow.sentKey || q.result?.responder === 'Unknown')) return;
            endProvider(q);
            if (!gone)
              toast({
                title: 'No longer pending. Answer not confirmed.',
                description: q.agentName,
              });
          })
          .finally(() => {
            follow.reading = false;
          });
      }
    },
    [endProvider, projectId, reconcileProvider, status, toast, update],
  );

  // The list omits user decisions. A lost POST response and a notice
  // still being delivered both need the closed request, even after reconnect.
  useEffect(() => {
    if (!data || !projectId) return;
    for (const [id, entry] of requests.current) {
      const { question: q, write } = entry;
      const listed = data.find((item) => sameRequest(q, item));
      const open = listed?.state === 'open' ? listed : undefined;
      if (entry.follow) continue;
      if (
        data.some((item) => item.sessionId === q.sessionId && item.runId !== q.runId) ||
        (open && !entry.refused && !entry.over && questionKey(open) !== questionKey(q))
      ) {
        update(id);
        continue;
      }
      if (isProviderQuestion(q)) {
        if (!open && !entry.refused && !entry.over && !write?.sending) update(id);
        continue;
      }
      if (write?.sending || open || entry.refused) continue;
      void status(q)
        .then((result) => {
          if (
            requests.current.get(id) !== entry ||
            (result.state === 'open' && questionKey(result) === questionKey(q))
          )
            return;
          update(id, receipt(entry, result));
        })
        .catch((error) => {
          if (requests.current.get(id) === entry && isGone(error)) update(id);
        });
    }
  }, [data, refreshedAt, projectId, status, update]);

  const forgetSession = useCallback(
    (sessionId: string) => {
      for (const [id, entry] of requests.current) {
        if (entry.question.sessionId === sessionId) update(id);
      }
    },
    [update],
  );

  const submit = async (
    q: LiveQuestion,
    action: QuestionAction['action'],
    answer?: string | AnswerParts,
  ) => {
    const picker = isProviderQuestion(q);
    const choiceId = typeof answer === 'string' ? answer : undefined;
    const key = questionKey(q);
    const id = q.requestId;
    const queryKey = terminalQuestionsQueryKey(projectId);
    const pending = requests.current.get(id);
    const previous = pending?.write;
    const current =
      q.state === 'open' || q.operatorAnswer
        ? client.getQueryData<LiveQuestion[]>(queryKey)?.find((item) => item.requestId === id)
        : pending?.question;
    if (
      !current ||
      current.revision !== q.revision ||
      !sameRequest(q, current) ||
      !current.actions.includes(action) ||
      (pending &&
        previous &&
        (previous.sending ||
          questionKey(pending.question) !== key ||
          previous.input.action !== action ||
          ('choiceId' in previous.input && previous.input.choiceId !== choiceId))) ||
      projectId !== q.projectId ||
      (q.source !== 'agent' && !picker) ||
      !q.actions.includes(action) ||
      (q.userOnly && action !== 'answer' && action !== 'retryNotice') ||
      (action === 'retryNotice' && q.notice !== 'failed')
    )
      return;
    if (action === 'answer' && !previous) {
      if (picker ? !Array.isArray(answer) : !choiceId || !q.choices.some((c) => c.id === choiceId))
        return;
    }
    const base = {
      sessionId: q.sessionId,
      runId: q.runId,
      revision: q.revision,
      actionKey:
        previous?.input.actionKey ??
        Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
          b.toString(16).padStart(2, '0'),
        ).join(''),
    };
    const input: QuestionAction =
      previous?.input ??
      (action !== 'answer'
        ? { ...base, action }
        : Array.isArray(answer)
          ? { ...base, action, parts: answer }
          : { ...base, action, choiceId: choiceId! });
    const popup = latest.current.windows.find((w) => w.sessionId === q.sessionId)?.attention;
    const entry: LocalRequest = {
      question: q,
      write: { input, sending: true },
      follow: picker && action === 'answer' ? { sentKey: input.actionKey } : undefined,
    };
    const active = () => requests.current.get(id) === entry;
    const checkPicker = async () => {
      if (entry.follow) entry.follow.reading = true;
      try {
        return await status(q);
      } finally {
        if (entry.follow) entry.follow.reading = false;
      }
    };
    update(id, entry);
    try {
      if (!picker && (previous || action === 'retryNotice')) {
        const checked = await status(q);
        if (!active()) return;
        if (
          !sameRequest(q, checked) ||
          checked.revision !== input.revision ||
          !checked.actions.includes(input.action)
        ) {
          update(id, receipt(entry, checked));
          return;
        }
      }
      // Provider answers are single-use. A lost response permits only a status read.
      const result =
        picker && previous
          ? await checkPicker()
          : await fetchJsonOrThrow<LiveQuestion>(
              `/api/projects/${projectId}/questions/${id}/action`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(input),
                signal: AbortSignal.timeout?.(15000),
              },
              'Question action failed',
              apiFetch,
            );
      if (!active()) return;
      if (!sameRequest(q, result)) {
        update(id);
        return;
      }
      if (
        picker &&
        previous &&
        result.state === 'open' &&
        result.revision === q.revision &&
        result.actions.includes(action)
      ) {
        // Only an answer can still arrive and count. A delegation is safe to choose again: its
        // revision admits it once.
        update(
          id,
          action === 'answer' ? { ...entry, write: { input, sending: false } } : undefined,
        );
        return;
      }
      const manager = latest.current;
      const view = manager.windows.find((w) => w.sessionId === q.sessionId);
      if (
        localAnswer(q, input, result) &&
        result.notice === 'sent' &&
        popup?.questionKey === key &&
        view?.attention === popup &&
        !view.minimized &&
        !view.handle?.hasDraft?.() &&
        manager.focusedWindowId === view.id &&
        !terminalBlockedByDialog() &&
        // No list while the project is not available, so another question can wait unseen.
        client
          .getQueryData<LiveQuestion[]>(queryKey)
          ?.every(
            (other) =>
              other.state !== 'open' ||
              other.sessionId !== q.sessionId ||
              questionKey(other) === key,
          )
      )
        manager.minimizeWindow(view.id);
      if (!picker) update(id, receipt(entry, result));
      await client.cancelQueries({ queryKey });
      if (picker && !active()) return;
      client.setQueryData<LiveQuestion[]>(queryKey, (old) =>
        old?.flatMap((item) =>
          questionKey(item) !== key
            ? [item]
            : result.state === 'open' || result.operatorAnswer
              ? [result]
              : [],
        ),
      );
      if (entry.follow) reconcileProvider(entry, result);
      else if (picker) update(id);
    } catch (error) {
      if (!active()) return;
      const conflict =
        action === 'answer' && error instanceof SessionApiError && error.status === 409;
      const checked = !picker && conflict ? await status(q).catch(() => undefined) : undefined;
      if (active())
        update(
          id,
          (checked && refusal(entry, checked)) ?? {
            ...entry,
            write: { input, sending: false },
          },
        );
    } finally {
      void client.invalidateQueries({ queryKey });
    }
  };

  const writes = new Map<string, QuestionWrite>();
  const refused = new Set<string>();
  const items = (data ?? []).filter(
    (q) =>
      q.state !== 'open' || !local.some((entry) => entry.over && sameRequest(entry.question, q)),
  );
  for (const { question, write, refused: isRefused, follow, over } of local) {
    if (
      over ||
      question.projectId !== projectId ||
      items.some((q) => q.sessionId === question.sessionId && q.runId !== question.runId)
    )
      continue;
    if (write) writes.set(questionKey(question), write);
    if (isRefused) refused.add(questionKey(question));
    const pending =
      follow?.sentKey &&
      follow.missingSince !== undefined &&
      (question.notice === 'sending' || question.notice === 'uncertain');
    if (question.state === 'open' && !pending) continue;
    const listed = items.findIndex((q) => sameRequest(q, question));
    if (listed !== -1) {
      // A provisional provider view must never hide a newer list entry.
      if (isProviderQuestion(question) && !isRefused) continue;
      items.splice(listed, 1);
    }
    items.push(question);
  }
  return {
    items,
    writes,
    refused,
    submit,
    refreshProviders,
    // Closing a card does not end a sent answer. Its winner still gets a message.
    forget: (id: string) => {
      const entry = requests.current.get(id);
      if (!entry || entry.follow?.sentKey) return;
      if (isProviderQuestion(entry.question)) endProvider(entry.question);
      else update(id);
    },
    forgetSession,
  };
}
