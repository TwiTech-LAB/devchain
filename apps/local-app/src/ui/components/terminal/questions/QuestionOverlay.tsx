import { useLayoutEffect, useRef, useState } from 'react';
import type { LiveQuestion } from '@devchain/shared';
import { ArrowUpRight, Terminal, X } from 'lucide-react';
import { formatElapsed } from '@/ui/lib/analytics';
import { cn } from '@/ui/lib/utils';
import { isTerminalControl, terminalBlockedByDialog } from '../terminal-controls';
import {
  isProviderQuestion,
  type AnswerParts,
  questionAttention,
  questionKey,
  refusedText,
  refusedTitle,
  reopenQuestion,
  useSessionQuestions,
} from './context';
import { ProviderAnswer } from './ProviderAnswer';
import { useVisibleQuestion } from './useVisibleQuestion';

function OperatorAnswer({ answer }: { answer: NonNullable<LiveQuestion['operatorAnswer']> }) {
  const time = new Date(answer.at);
  return (
    <div role="status" className="mb-2 rounded-lg bg-muted px-2 py-1.5 text-xs">
      <p className="font-semibold">Answered by the operator</p>
      {answer.reference && (
        <p>
          Connection <code>{answer.reference}</code>
        </p>
      )}
      <p>Access from {answer.basis === 'project' ? 'the project' : 'this question'}</p>
      <time dateTime={time.toISOString()} className="text-muted-foreground">
        {time.toLocaleString()}
      </time>
    </div>
  );
}

export function QuestionButton({ sessionId }: { sessionId: string }) {
  const { questions, items, active, hidden } = useSessionQuestions(sessionId);
  if (!questions || !active || !hidden) return null;
  const open = items.find((item) => item.state === 'open');
  const { waiting, label } = questionAttention(items);
  const closedLabel = active.operatorAnswer
    ? 'Operator answer'
    : questions.refused.has(questionKey(active))
      ? refusedTitle(active)
      : 'Answer delivery';
  const reopen = () => {
    // Retry notification rechecks delivery by ID.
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
      {open ? label : closedLabel}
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
  const { questions, items, queue, notices, active, hidden } = useSessionQuestions(sessionId);
  const card = useRef<HTMLElement>(null);
  const q = hidden ? undefined : active;
  useVisibleQuestion(card, questions?.blocked ? undefined : q, questions?.markRead);
  useLayoutEffect(() => {
    if (!q || !questions || q.state !== 'open') return;
    const last = questions.selected.get(sessionId);
    if (
      last?.requestId !== q.requestId ||
      last.runId !== q.runId ||
      notices.some((notice) => questions.dismissed.has(questionKey(notice)))
    )
      questions.remember(q);
  }, [questions, sessionId, q, notices]);
  // The card remounts with each revision. A delegation changes the revision, not the question.
  const [draft, setDraft] = useState<{ key: string; answers: AnswerParts }>();
  const answerClosed = Boolean(q && !q.actions.includes('answer'));
  useLayoutEffect(() => {
    if (answerClosed) setDraft(undefined);
  }, [answerClosed]);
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
  const index = queue.indexOf(q);
  const waiting =
    q.state === 'open' ? undefined : reopenQuestion(items.filter((item) => item.state === 'open'));
  const next = queue[(index + 1) % queue.length];
  const write = questions.writes.get(key);
  const refused = questions.refused.has(key);
  const picker = isProviderQuestion(q);
  const pendingReceipt = picker && q.state === 'answered' && !q.result;
  let title = attention.label;
  if (refused) title = refusedTitle(q);
  else if (pendingReceipt) title = 'Answer pending';
  else if (q.state === 'answered') title = 'Answer recorded';
  const unattributed = q.result?.responder === 'Unknown';
  const native = q.source === 'native';
  const canAnswer = !native && q.state === 'open' && q.actions.includes('answer');
  const editable =
    picker &&
    q.state === 'open' &&
    q.actions.includes('answer') &&
    !write &&
    Boolean(q.parts?.length);
  const draftKey = JSON.stringify([q.projectId, q.sessionId, q.runId, q.requestId, q.parts]);
  const controls = (!native || editable) && !q.userOnly && q.state === 'open';
  const waitingForReceipt = picker && q.provider === 'opencode' && q.notice === 'sending';
  const keepAction = q.kept ? 'unkeep' : 'keep';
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
  const actions = q.state === 'open' && (
    <div className="mt-2 flex flex-col items-center border-t border-border pt-1">
      {!native && controls && q.escalation !== 'none' && (
        <p role="status" className="text-xs">
          {q.escalation === 'sent' ? 'Sent to Project Owner' : 'Escalation ' + q.escalation}
        </p>
      )}
      {!native &&
        controls &&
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
      {controls && q.actions.includes(keepAction) && (
        <button
          type="button"
          className={link}
          disabled={Boolean(write)}
          onClick={() => void questions.submit(q, keepAction)}
        >
          {q.kept ? 'Use project default' : 'Keep this for me'}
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
      {!waitingForReceipt && (
        <button
          type="button"
          className="flex items-center gap-2 rounded px-2 py-1.5 text-xs text-muted-foreground hover:bg-accent"
          onClick={discuss}
        >
          <Terminal size={14} aria-hidden />
          {native ? 'Answer in terminal' : 'Discuss in terminal'}
        </button>
      )}
    </div>
  );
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
          {title}
        </span>
        {waiting && (
          <button
            type="button"
            className={cn(link, 'shrink-0', attention.waiting && 'font-semibold text-status-warn')}
            key={`waiting:${questionKey(waiting)}`}
            onClick={() => questions.show(waiting)}
          >
            {attention.waiting && <span aria-hidden>◆ </span>}
            {attention.label} →
          </button>
        )}
        {/* With two cards, the button above already leads to the other one. */}
        {queue.length > (waiting ? 2 : 1) && (
          <button
            type="button"
            className={cn(link, 'shrink-0')}
            key={questionKey(next)}
            aria-label="Next question"
            onClick={() => questions.show(next)}
          >
            {index + 1} / {queue.length} →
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
      <div
        className={cn(
          'min-h-0 overflow-y-auto overscroll-contain px-3 pb-3 [overflow-wrap:anywhere]',
          editable && 'scroll-pb-12',
        )}
      >
        {notices.map((notice) => (
          <div
            key={questionKey(notice)}
            className="mb-2 flex items-start gap-2 rounded-lg bg-muted px-2 py-1.5 text-xs"
          >
            <div role="status" className="min-w-0 flex-1">
              <p className="font-semibold">{refusedTitle(notice)}</p>
              {notice.operatorAnswer && <OperatorAnswer answer={notice.operatorAnswer} />}
              <p className="line-clamp-2 text-muted-foreground">{notice.text}</p>
              <p className="line-clamp-3">{refusedText(notice)}</p>
            </div>
            <button
              type="button"
              className="rounded p-1 hover:bg-accent"
              aria-label="Dismiss message"
              onClick={() => {
                card.current?.focus({ preventScroll: true });
                questions.dismiss(notice);
              }}
            >
              <X size={13} />
            </button>
          </div>
        ))}
        {unattributed ? (
          <p role="status" className="mb-2 rounded-lg bg-muted p-2 text-xs">
            Answered. The operator and the terminal chose the same answer. DevChain cannot tell
            which one counted.
          </p>
        ) : (
          q.operatorAnswer && <OperatorAnswer answer={q.operatorAnswer} />
        )}
        {!editable && <h3 className="mb-2 whitespace-pre-wrap font-semibold">{q.text}</h3>}
        {picker && !write && q.notice === 'sending' && <p role="status">Sending…</p>}
        {picker && (q.notice === 'uncertain' || (pendingReceipt && q.notice === 'none')) && (
          <p role="alert">Answer not confirmed. It may have arrived. Check the terminal.</p>
        )}
        {picker && q.notice === 'failed' && (
          <p role="alert">Answer not sent. Answer in the terminal.</p>
        )}
        {native && q.state === 'open' && q.provider && q.provider !== 'claude' && (
          <p className="mb-2 text-xs text-muted-foreground">
            {q.provider}
            {q.subagent && ' · sub-agent'}
            {!waitingForReceipt && !q.actions.includes('answer') && ' · Answer in terminal'}
          </p>
        )}
        {!editable &&
          !unattributed &&
          !q.operatorAnswer &&
          q.parts?.map((part, index) => (
            <div key={index} className="mb-2 whitespace-pre-wrap">
              {part.header && <strong>{part.header}</strong>}
              {part.text !== q.text && part.text !== part.header && <p>{part.text}</p>}
              {part.multiSelect && (
                <p className="text-xs text-muted-foreground">Select all that apply</p>
              )}
              <ul className="list-disc pl-5">
                {part.options.map((option) => (
                  <li key={option.id}>
                    {option.label}
                    {option.description && ' — ' + option.description}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        {(q.kind === 'permission' || q.uncertain) && (
          <p className="mb-2 text-xs text-muted-foreground">
            {q.uncertain && 'May still wait · '}
            {formatElapsed(Date.now() - q.createdAt)} old
          </p>
        )}
        {(q.kept || (!native && q.userOnly)) && q.state === 'open' && (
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
            {picker && write.input.action === 'answer'
              ? 'Answer not confirmed. It may have arrived. Check the terminal.'
              : 'Could not confirm.'}{' '}
            <button type="button" className={link} onClick={retry}>
              {picker ? 'Check status' : 'Retry'}
            </button>
          </div>
        )}
        {refused && <div role="status">{refusedText(q)}</div>}
        {(q.operatorAnswer || unattributed) && !refused && (
          <p className="whitespace-pre-wrap">{q.result?.text}</p>
        )}
        {!picker && !refused && q.state === 'answered' && q.notice !== 'sent' && (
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
        )}
        {editable && q.parts ? (
          <ProviderAnswer
            parts={q.parts}
            answers={draft?.key === draftKey ? draft.answers : undefined}
            change={(answers) => setDraft({ key: draftKey, answers })}
            send={(answers) => void questions.submit(q, 'answer', answers)}
          >
            {actions}
          </ProviderAnswer>
        ) : (
          actions
        )}
      </div>
    </aside>
  );
}
