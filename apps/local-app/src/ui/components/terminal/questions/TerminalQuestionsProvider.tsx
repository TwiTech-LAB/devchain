import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { hashKey, replaceEqualDeep, useQuery, useQueryClient } from '@tanstack/react-query';
import type { LiveQuestion } from '@devchain/shared';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { useAppSocket } from '@/ui/hooks/useAppSocket';
import { useToast } from '@/ui/hooks/use-toast';
import { fetchJsonOrThrow } from '@/ui/lib/http-json';
import { fetchActiveSessions } from '@/ui/lib/sessions';
import { useTerminalWindowManager, useTerminalWindows } from '@/ui/terminal-windows';
import { TERMINAL_SESSIONS_QUERY_KEY } from '@/ui/components/terminal-dock';
import { retiresTerminalRun, terminalBlockedByDialog } from '../terminal-controls';
import {
  isProviderQuestion,
  questionKey,
  QuestionsContext,
  reopenQuestion,
  sameRequest,
  sameRun,
  terminalQuestionsQueryKey,
  type QuestionSelection,
} from './context';
import { uncovered } from './useVisibleQuestion';
import { useQuestionWrites } from './useQuestionWrites';

// Polls and action replies both replace the list in this cache. A read belongs
// to the request across decision revisions, but cannot restore an absent item.
function preserveReads(previous: unknown, incoming: unknown) {
  const known = new Map((previous as LiveQuestion[] | undefined)?.map((q) => [q.requestId, q]));
  const merged = (incoming as LiveQuestion[]).map((q) => {
    const old = known.get(q.requestId);
    if (!old || !sameRequest(old, q)) return q;
    const current = old.revision > q.revision ? old : q;
    const readAt = old.readAt ?? q.readAt;
    return readAt == null || current.readAt === readAt ? current : { ...current, readAt };
  });
  return replaceEqualDeep(previous, merged);
}

export function TerminalQuestionsProvider({
  projectId,
  children,
}: {
  projectId: string | null;
  children: ReactNode;
}) {
  const apiFetch = useFetchFactory();
  const client = useQueryClient();
  const { toast } = useToast();
  const windows = useTerminalWindows();
  const open = useTerminalWindowManager();
  const latest = useRef({ windows, open });

  const activation = useRef<{ key?: string; source: Element | null }>();
  useLayoutEffect(() => {
    latest.current = { windows, open };
  });
  useLayoutEffect(() => {
    return () => {
      activation.current = undefined;
    };
  }, [projectId]);

  const url = `/api/projects/${projectId}/questions`;
  const { data, refetch, dataUpdatedAt } = useQuery({
    queryKey: terminalQuestionsQueryKey(projectId),
    queryFn: async ({ signal }) => {
      const result = await fetchJsonOrThrow<{
        items: LiveQuestion[];
        operatorAnswers?: LiveQuestion[];
      }>(url, { signal }, 'Unable to load questions', apiFetch);
      const open = result.items.filter((q) => q.projectId === projectId && q.state === 'open');
      const receipts = result.operatorAnswers?.filter(
        (q) =>
          q.projectId === projectId &&
          q.state === 'answered' &&
          q.operatorAnswer &&
          q.result?.responder === 'Operator',
      );
      return receipts ? [...open, ...receipts] : open;
    },
    enabled: Boolean(projectId),
    structuralSharing: preserveReads,
    gcTime: 0,
    retry: false,
    refetchInterval: 3000,
    refetchOnWindowFocus: 'always',
    refetchOnReconnect: 'always',
  });
  const { items, writes, refused, submit, refreshProviders, forget, forgetSession } =
    useQuestionWrites(projectId, data, dataUpdatedAt);
  // Capture visibility before React removes the old card. Background receipts
  // and a session being retired must never open a card or request a status.
  useLayoutEffect(() => {
    const key = terminalQuestionsQueryKey(projectId);
    const hash = hashKey(key);
    let previous = client.getQueryData<LiveQuestion[]>(key) ?? [];
    return client.getQueryCache().subscribe((event) => {
      if (
        event.type !== 'updated' ||
        event.query.queryHash !== hash ||
        event.action.type !== 'success'
      )
        return;
      const before = previous;
      previous = event.action.data as LiveQuestion[];
      if (event.action.manual) return;
      const visible: LiveQuestion[] = [];
      const onScreen = (q: LiveQuestion) =>
        document.visibilityState === 'visible' &&
        Array.from(document.querySelectorAll<HTMLElement>('[data-question-key]')).some(
          (card) => card.dataset.questionKey === questionKey(q) && uncovered(card),
        );
      if (document.visibilityState === 'visible') {
        for (const prompt of before) {
          if (
            prompt.state !== 'open' ||
            prompt.source !== 'native' ||
            !prompt.provider ||
            (prompt.provider === 'claude' && !isProviderQuestion(prompt)) ||
            previous.some(
              (q) =>
                sameRequest(prompt, q) ||
                (q.sessionId === prompt.sessionId && q.runId !== prompt.runId),
            )
          )
            continue;
          if (!onScreen(prompt)) continue;
          if (isProviderQuestion(prompt)) visible.push(prompt);
          else
            toast({
              title: 'No longer pending. Answer not confirmed.',
              description: prompt.agentName,
            });
        }
      }
      refreshProviders(previous, visible, onScreen);
    });
  }, [client, projectId, refreshProviders, toast]);

  const [dismissed, setDismissed] = useState(new Set<string>());
  const [selected, setSelected] = useState(new Map<string, QuestionSelection>());
  const focusedTerminal = useRef<string | null>(null);
  const refresh = useCallback(() => {
    if (projectId) void refetch();
  }, [projectId, refetch]);
  useAppSocket(
    {
      connect: refresh,
      message: ({
        topic,
        type,
        payload,
      }: {
        topic: string;
        type: string;
        payload?: { status?: string };
      }) => {
        if (!projectId || !topic?.startsWith('session/') || type !== 'state_change') return;
        if (retiresTerminalRun(payload?.status)) {
          const sessionId = topic.slice('session/'.length);
          forgetSession(sessionId);
          client.setQueryData<LiveQuestion[]>(terminalQuestionsQueryKey(projectId), (old) =>
            old?.filter((q) => q.sessionId !== sessionId),
          );
          const view = latest.current.windows.windows.find((w) => w.sessionId === sessionId);
          if (view?.attention) latest.current.windows.markWindowUsed(view.id);
        }
        refresh();
      },
    },
    [client, forgetSession, projectId, refresh],
  );

  const pendingReads = useRef(new Set<string>());
  const markRead = useCallback(
    async (q: LiveQuestion) => {
      const queryKey = terminalQuestionsQueryKey(projectId);
      const current = client
        .getQueryData<LiveQuestion[]>(queryKey)
        ?.find((item) => sameRequest(q, item));
      const key = JSON.stringify([projectId, q.sessionId, q.runId, q.requestId]);
      if (q.readAt !== null || current?.readAt !== null || pendingReads.current.has(key)) return;
      pendingReads.current.add(key);
      try {
        const { readAt } = await fetchJsonOrThrow<{ readAt: number }>(
          `${url}/${q.requestId}/read`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId: q.sessionId, runId: q.runId }),
            keepalive: true,
            signal: AbortSignal.timeout?.(10000),
          },
          'Could not mark question read',
          apiFetch,
        );
        if (!Number.isFinite(readAt)) return;
        client.setQueryData<LiveQuestion[]>(queryKey, (old) =>
          old?.map((item) =>
            sameRequest(item, q) && item.readAt == null ? { ...item, readAt } : item,
          ),
        );
      } catch {
        // Leave attention in place. A fresh display can retry without replaying a decision.
      } finally {
        pendingReads.current.delete(key);
      }
    },
    [apiFetch, client, projectId, url],
  );

  const remember = (q: LiveQuestion, queue = items) => {
    const knownNative = new Set(
      queue.filter((item) => sameRun(q, item) && item.source === 'native').map(questionKey),
    );
    setSelected((prev) =>
      new Map(prev).set(q.sessionId, {
        runId: q.runId,
        requestId: q.requestId,
        knownNative,
        receiptKey: q.operatorAnswer ? questionKey(q) : undefined,
      }),
    );
    // Discuss hides the refusals too. They return with any card of the session.
    const refusals = items
      .filter((item) => item.sessionId === q.sessionId)
      .map(questionKey)
      .filter((key) => refused.has(key));
    setDismissed((prev) => {
      const next = new Set(prev);
      for (const key of [questionKey(q), ...refusals]) next.delete(key);
      return next;
    });
  };
  // The target may be mounted by the selection itself. Focus after that commit
  // only if the user hasn't moved to a different control during the refresh.
  useLayoutEffect(() => {
    const pending = activation.current;
    if (!pending?.key) return;
    activation.current = undefined;
    if (
      terminalBlockedByDialog() ||
      (document.activeElement !== pending.source && document.activeElement !== document.body)
    )
      return;
    const card = Array.from(document.querySelectorAll<HTMLElement>('[data-question-card]')).find(
      (el) => el.dataset.questionKey === pending.key,
    );
    card?.focus({ preventScroll: true });
  }, [selected]);

  const show = (q: LiveQuestion, source = document.activeElement, queue = items) => {
    activation.current = { key: questionKey(q), source };
    remember(q, queue);
  };
  const discuss = (q: LiveQuestion) => {
    activation.current = undefined;
    void markRead(q);
    const queue = items.filter((item) => sameRun(item, q)).map(questionKey);
    setDismissed((prev) => new Set([...prev, ...queue]));
    latest.current.windows.markWindowUsed(q.sessionId);
  };
  const dismiss = (q: LiveQuestion) => {
    activation.current = undefined;
    setDismissed((prev) => new Set(prev).add(questionKey(q)));
    if (q.state !== 'open') forget(q.requestId);
    latest.current.windows.markWindowUsed(q.sessionId);
  };
  const activate = async (q: LiveQuestion) => {
    const source = document.activeElement;
    const attempt = { source };
    activation.current = attempt;
    const sessionsKey = [...TERMINAL_SESSIONS_QUERY_KEY, projectId];
    try {
      await client.cancelQueries({ queryKey: sessionsKey });
      if (attempt !== activation.current) return;
      const [sessions] = await Promise.all([
        client.fetchQuery({
          queryKey: sessionsKey,
          queryFn: () => fetchActiveSessions(q.projectId, apiFetch),
          staleTime: 0,
          retry: false,
        }),
        refetch({ throwOnError: true }),
      ]);
      if (attempt !== activation.current || terminalBlockedByDialog()) return;
      const session = sessions.find(
        (s) => s.id === q.sessionId && s.agentId === q.agentId && s.status === 'running',
      );
      const queue = client
        .getQueryData<LiveQuestion[]>(terminalQuestionsQueryKey(projectId))
        ?.filter((item) => item.state === 'open' && sameRun(item, q));
      const target = queue && reopenQuestion(queue, selected.get(q.sessionId));
      if (!session || !target) return;
      show(target, source, queue);
      if (!latest.current.windows.activateInline(session.id, 'question')) {
        latest.current.open(session, q.projectId, questionKey(target));
      }
    } catch {
      if (attempt === activation.current)
        toast({ title: 'Could not refresh the question. Try again.', variant: 'destructive' });
    }
  };

  return (
    <QuestionsContext.Provider
      value={{
        items,
        dismissed,
        selected,
        focusedTerminal,
        blocked: windows.lowerWindowLayer,
        writes,
        refused,
        remember,
        markRead,
        discuss,
        show,
        dismiss,
        activate,
        submit,
      }}
    >
      {children}
    </QuestionsContext.Provider>
  );
}
