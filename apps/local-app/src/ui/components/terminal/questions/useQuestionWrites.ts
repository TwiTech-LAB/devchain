import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { LiveQuestion, QuestionAction } from '@devchain/shared';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { fetchJsonOrThrow, SessionApiError } from '@/ui/lib/http-json';
import { terminalBlockedByDialog } from '../terminal-controls';
import { questionKey, sameRequest, terminalQuestionsQueryKey, type QuestionWrite } from './context';
import { useTerminalWindows } from '@/ui/terminal-windows';

interface LocalRequest {
  question: LiveQuestion;
  write?: QuestionWrite;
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

function receipt(
  { question, write }: LocalRequest,
  result: LiveQuestion,
): LocalRequest | undefined {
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
  }, [projectId]);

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

  // The list contains only open decisions. A lost POST response and a notice
  // still being delivered both need the closed request, even after reconnect.
  useEffect(() => {
    if (!data || !projectId) return;
    for (const [id, entry] of requests.current) {
      const { question: q, write } = entry;
      const open = data.find((item) => item.requestId === id);
      if (
        data.some((item) => item.sessionId === q.sessionId && item.runId !== q.runId) ||
        (open && questionKey(open) !== questionKey(q))
      ) {
        update(id);
        continue;
      }
      if (write?.sending || open) continue;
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
          if (
            requests.current.get(id) === entry &&
            error instanceof SessionApiError &&
            [403, 404, 409, 410].includes(error.status)
          )
            update(id);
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

  const submit = async (q: LiveQuestion, action: QuestionAction['action'], choiceId?: string) => {
    const key = questionKey(q);
    const id = q.requestId;
    const queryKey = terminalQuestionsQueryKey(projectId);
    const pending = requests.current.get(id);
    const previous = pending?.write;
    const current =
      q.state === 'open'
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
      q.source !== 'agent' ||
      !q.actions.includes(action) ||
      (q.userOnly && action !== 'answer' && action !== 'retryNotice') ||
      (action === 'retryNotice' && q.notice !== 'failed')
    )
      return;
    if (action === 'answer' && (!choiceId || !q.choices.some((c) => c.id === choiceId))) return;
    const base = {
      sessionId: q.sessionId,
      runId: q.runId,
      revision: q.revision,
      actionKey: Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
        b.toString(16).padStart(2, '0'),
      ).join(''),
    };
    const input: QuestionAction =
      previous?.input ??
      (action === 'answer' ? { ...base, action, choiceId: choiceId! } : { ...base, action });
    const popup = latest.current.windows.find((w) => w.sessionId === q.sessionId)?.attention;
    const entry = { question: q, write: { input, sending: true } };
    const active = () => requests.current.get(id) === entry;
    update(id, entry);
    try {
      if (previous || action === 'retryNotice') {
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
      const result = await fetchJsonOrThrow<LiveQuestion>(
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
        !client
          .getQueryData<LiveQuestion[]>(queryKey)
          ?.some((other) => other.sessionId === q.sessionId && questionKey(other) !== key)
      )
        manager.minimizeWindow(view.id);
      update(id, receipt(entry, result));
      await client.cancelQueries({ queryKey });
      client.setQueryData<LiveQuestion[]>(queryKey, (old) =>
        old?.flatMap((item) =>
          questionKey(item) !== key ? [item] : result.state === 'open' ? [result] : [],
        ),
      );
    } catch {
      if (active()) update(id, { question: q, write: { input, sending: false } });
    } finally {
      void client.invalidateQueries({ queryKey });
    }
  };

  const writes = new Map<string, QuestionWrite>();
  const items = [...(data ?? [])];
  for (const { question, write } of local) {
    if (question.projectId !== projectId) continue;
    if (write) writes.set(questionKey(question), write);
    if (
      question.state === 'answered' &&
      !items.some((q) => q.sessionId === question.sessionId && q.runId !== question.runId)
    )
      items.push(question);
  }
  return { items, writes, submit, forget: update, forgetSession };
}
