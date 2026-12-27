import { useLayoutEffect, useRef, type RefObject } from 'react';
import type { LiveQuestion } from '@devchain/shared';
import { terminalBlockedByDialog } from '../terminal-controls';
import { questionKey } from './context';

export function uncovered(card: HTMLElement) {
  if (card.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false)
    return false;
  const { left, top, width, height } = card.getBoundingClientRect();
  if (width <= 0 || height <= 0) return false;
  // Hit-test inside the rounded corners as well as the centre. Intersection
  // alone misses an overlapping terminal or a temporary overlay.
  const hit = (x: number, y: number) =>
    card.contains(document.elementFromPoint(left + width * x, top + height * y));
  return (
    hit(0.5, 0.5) &&
    !terminalBlockedByDialog() &&
    !document.querySelector('dialog[open], [aria-modal="true"]:not([data-state="closed"])') &&
    hit(0.1, 0.1) &&
    hit(0.9, 0.1) &&
    hit(0.1, 0.9) &&
    hit(0.9, 0.9)
  );
}

export function useVisibleQuestion(
  card: RefObject<HTMLElement>,
  question: LiveQuestion | undefined,
  markRead: ((q: LiveQuestion) => void) | undefined,
) {
  const key = question?.state === 'open' && question.readAt === null ? questionKey(question) : null;
  const latest = useRef({ question, markRead });
  useLayoutEffect(() => {
    latest.current = { question, markRead };
  });
  useLayoutEffect(() => {
    const node = card.current;
    const surface = node?.closest('[data-floating-terminal], [data-inline-terminal-input]');
    if (!node || !surface || !key) return;
    let since: number | undefined;
    let frame: number | undefined;
    let attempted = false;
    const reset = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = since = undefined;
    };
    // A card interaction can move DOM focus without changing the window stack.
    const focused = () =>
      document.visibilityState === 'visible' &&
      document.hasFocus() &&
      surface.contains(document.activeElement);
    const check = () => {
      frame = undefined;
      if (!focused()) return reset();
      const now = performance.now();
      if (!uncovered(node)) since = undefined;
      else if (since === undefined) since = now;
      else if (now - since >= 1000) {
        attempted = true;
        const { question, markRead } = latest.current;
        if (question) markRead?.(question);
        return;
      }
      frame = requestAnimationFrame(check);
    };
    const sync = () => {
      if (!focused()) reset();
      else if (!attempted && frame === undefined) frame = requestAnimationFrame(check);
    };
    const onFocusOut = (event: FocusEvent) => {
      if (!(event.relatedTarget instanceof Node && surface.contains(event.relatedTarget))) reset();
    };
    sync();
    document.addEventListener('focusin', sync);
    document.addEventListener('focusout', onFocusOut);
    document.addEventListener('visibilitychange', sync);
    window.addEventListener('blur', reset);
    window.addEventListener('focus', sync);
    return () => {
      reset();
      document.removeEventListener('focusin', sync);
      document.removeEventListener('focusout', onFocusOut);
      document.removeEventListener('visibilitychange', sync);
      window.removeEventListener('blur', reset);
      window.removeEventListener('focus', sync);
    };
  }, [card, key]);
}
