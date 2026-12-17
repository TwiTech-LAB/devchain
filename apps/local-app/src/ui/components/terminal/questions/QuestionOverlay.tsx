import { useLayoutEffect, useRef } from 'react';
import { ArrowUpRight, Terminal, X } from 'lucide-react';
import { cn } from '@/ui/lib/utils';
import { isTerminalControl, terminalBlockedByDialog } from '../terminal-controls';
import { questionAttention, questionKey, useSessionQuestions } from './context';
import { useVisibleQuestion } from './useVisibleQuestion';

export function QuestionButton({ sessionId }: { sessionId: string }) {
  const { questions, items, active, hidden } = useSessionQuestions(sessionId);
  if (!questions || !active || !hidden) return null;
  const open = items.find((item) => item.state === 'open');
  const { waiting, label } = questionAttention(items);
  const reopen = () => {
    // The open list excludes answer receipts. Retry notification rechecks delivery by ID.
    if (open) void questions.activate(open);
    else questions.show(active);
  };
  return (
    <button
      type="button"
      data-terminal-control
      key={questionKey(open ?? active)}
      data-question-button
      className={cn(
        'shrink-0 rounded px-2 py-1 text-xs font-medium',
        waiting
          ? 'text-status-warn hover:bg-status-warn/10'
          : 'text-muted-foreground hover:bg-accent',
      )}
      onClick={reopen}
    >
      {open && <span aria-hidden>◆ </span>}
      {open ? label : 'Answer delivery'}
    </button>
  );
}

export function QuestionOverlay({
  sessionId,
  focusInput,
}: {
  sessionId: string;
  focusInput: () => void;
}) {
  const { questions, items, active, hidden } = useSessionQuestions(sessionId);
  const card = useRef<HTMLElement>(null);
  const q = hidden ? undefined : active;
  useVisibleQuestion(card, questions?.blocked ? undefined : q, questions?.markRead);
  useLayoutEffect(() => {
    if (!q || !questions || q.state !== 'open') return;
    const last = questions.selected.get(sessionId);
    if (last?.requestId !== q.requestId || last.runId !== q.runId) questions.remember(q);
  }, [questions, sessionId, q]);
  const owner = questions?.focusedTerminal;
  const showing = Boolean(q);
  // A replaced or disabled button can blur to BODY. Keep ownership through
  // revision changes, but release it when this surface stops displaying a card.
  useLayoutEffect(() => {
    if (!showing) return;
    return () => {
      if (owner?.current === sessionId) owner.current = null;
    };
  }, [owner, sessionId, showing]);
  useLayoutEffect(() => {
    const node = card.current;
    if (!node || !questions || !q) return;
    const ownsUnfocusedGesture = () => {
      const remembered = questions.focusedTerminal.current;
      if (remembered) return remembered === sessionId;
      const foreground =
        document.querySelector('[data-window-focused="true"]') ??
        document.querySelector('[data-inline-terminal-input]');
      return foreground?.contains(node);
    };
    const onOutside = (event: PointerEvent) => {
      if (
        !(event.target instanceof Node) ||
        node.contains(event.target) ||
        terminalBlockedByDialog()
      )
        return;
      if (!(event.target instanceof Element) || isTerminalControl(event.target)) return;
      const target = event.target.closest('[data-terminal-session], [data-floating-terminal]');
      if (target && !target.contains(node)) return;
      if (!target && !ownsUnfocusedGesture()) return;
      questions.dismiss(q);
    };
    // Escape must be consumed before Chat's document capture and xterm's key listener.
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || terminalBlockedByDialog()) return;
      const target = event.target;
      const inCard = target instanceof Node && node.contains(target);
      const unfocused = target === document.body || target === document;
      if (!inCard) {
        if (isTerminalControl(target)) return;
        if (unfocused) {
          if (!ownsUnfocusedGesture()) return;
        } else if (
          !(target instanceof Element && target.closest('[data-terminal-session]')?.contains(node))
        )
          return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      questions.dismiss(q);
      if (inCard || unfocused) focusInput();
    };
    document.addEventListener('pointerdown', onOutside, true);
    window.addEventListener('keydown', onEscape, true);
    return () => {
      document.removeEventListener('pointerdown', onOutside, true);
      window.removeEventListener('keydown', onEscape, true);
    };
  }, [q, questions, focusInput, sessionId]);
  if (!questions || !q) return null;
  const key = questionKey(q);
  const attention = questionAttention(items);
  const index = items.indexOf(q);
  const next = items[(index + 1) % items.length];
  const write = questions.writes.get(key);
  const native = q.source === 'native';
  const canAnswer = !native && q.state === 'open' && q.actions.includes('answer');
  const controls = !native && !q.userOnly && q.state === 'open';
  const close = () => {
    if (card.current?.contains(document.activeElement)) focusInput();
    questions.dismiss(q);
  };
  const discuss = () => {
    questions.discuss(q);
    focusInput();
  };
  const retry = () => {
    if (write)
      void questions.submit(
        q,
        write.input.action,
        'choiceId' in write.input ? write.input.choiceId : undefined,
      );
  };
  const link = 'rounded px-2 py-1.5 text-xs text-primary hover:bg-accent disabled:opacity-60';
  return (
    <aside
      key={key}
      ref={card}
      data-question-key={key}
      onFocusCapture={() => {
        questions.focusedTerminal.current = sessionId;
      }}
      onBlurCapture={(event) => {
        if (
          event.relatedTarget instanceof Element &&
          event.relatedTarget !== document.body &&
          !event.currentTarget.contains(event.relatedTarget)
        ) {
          questions.focusedTerminal.current = null;
        }
      }}
      data-terminal-control
      tabIndex={-1}
      data-question-card={q.requestId}
      aria-label="Agent question"
      className="absolute right-4 top-3 z-20 flex max-h-[calc(100%-1.5rem)] w-[min(21rem,calc(100%-2rem))] flex-col overflow-hidden rounded-xl border border-border bg-popover text-sm text-popover-foreground shadow-2xl [@container(max-width:540px)]:max-h-[50%]"
    >
      <div className="flex shrink-0 items-center gap-2 px-3 py-1.5 text-xs">
        <span
          className={cn(
            'font-semibold',
            q.state === 'open' && attention.waiting ? 'text-status-warn' : 'text-muted-foreground',
          )}
          role="status"
        >
          <span aria-hidden>◆ </span>
          {q.state === 'answered' ? 'Answer recorded' : attention.label}
        </span>
        {items.length > 1 && (
          <button
            type="button"
            className={link}
            key={questionKey(next)}
            aria-label="Next question"
            onClick={() => questions.show(next)}
          >
            {index + 1} / {items.length} →
          </button>
        )}
        <button
          type="button"
          className="ml-auto rounded p-1 hover:bg-accent"
          aria-label="Dismiss question"
          onClick={close}
        >
          <X size={15} />
        </button>
      </div>
      <div className="min-h-0 overflow-y-auto overscroll-contain px-3 pb-3 [overflow-wrap:anywhere]">
        <h3 className="mb-2 whitespace-pre-wrap font-semibold">{q.text}</h3>
        {!native && q.userOnly && q.state === 'open' && (
          <p className="mb-2 text-xs text-muted-foreground">Only you can answer</p>
        )}
        {canAnswer &&
          q.choices.map((choice) => {
            const recommended = q.recommendedChoiceId === choice.id;
            return (
              <button
                key={choice.id}
                type="button"
                disabled={Boolean(write)}
                onClick={() => void questions.submit(q, 'answer', choice.id)}
                className={cn(
                  'mb-1.5 flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-xs font-semibold hover:bg-accent disabled:opacity-60',
                  recommended ? 'border-primary/70 bg-primary/10' : 'border-border bg-muted',
                )}
              >
                <span>
                  {choice.label}
                  {recommended && (
                    <span className="block font-normal text-primary">Recommended</span>
                  )}
                </span>
                <ArrowUpRight className="shrink-0" size={14} aria-hidden />
              </button>
            );
          })}
        {write?.sending && <p role="status">Sending…</p>}
        {write && !write.sending && (
          <div role="alert">
            Could not confirm.{' '}
            <button type="button" className={link} onClick={retry}>
              Retry
            </button>
          </div>
        )}
        {q.state === 'answered' ? (
          <div role="status">
            {q.notice === 'failed'
              ? 'The agent was not notified.'
              : 'Delivery has not been confirmed. Check with the agent.'}
            {q.notice === 'failed' && q.actions.includes('retryNotice') && !write && (
              <button
                type="button"
                className={link}
                onClick={() => void questions.submit(q, 'retryNotice')}
              >
                Retry notification
              </button>
            )}
          </div>
        ) : (
          <div className="mt-2 flex flex-col items-center border-t border-border pt-1">
            {controls && q.escalation !== 'none' && (
              <p role="status" className="text-xs">
                {q.escalation === 'sent' ? 'Sent to Project Owner' : 'Escalation ' + q.escalation}
              </p>
            )}
            {controls &&
              q.actions.includes('escalate') &&
              (q.escalation === 'none' || q.escalation === 'failed') && (
                <button
                  type="button"
                  className={link}
                  disabled={Boolean(write)}
                  onClick={() => void questions.submit(q, 'escalate')}
                >
                  Escalate to Project Owner
                </button>
              )}
            {controls && q.actions.includes('delegate') && (
              <button
                type="button"
                className={cn(link, 'text-muted-foreground')}
                disabled={Boolean(write)}
                onClick={() => void questions.submit(q, 'delegate')}
              >
                Allow Operator to answer this question
              </button>
            )}
            {controls && q.actions.includes('revoke') && (
              <button
                type="button"
                className={cn(link, 'text-muted-foreground')}
                disabled={Boolean(write)}
                onClick={() => void questions.submit(q, 'revoke')}
              >
                Revoke Operator access to this question
              </button>
            )}
            <button
              type="button"
              className="flex items-center gap-2 rounded px-2 py-1.5 text-xs text-muted-foreground hover:bg-accent"
              onClick={discuss}
            >
              <Terminal size={14} aria-hidden />
              {native ? 'Answer in terminal' : 'Discuss in terminal'}
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
