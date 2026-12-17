import { isTerminalControl } from './terminal-controls';

export const FOCUS_INTENT_STALE_MS = 5000;

export interface FocusIntent {
  readonly time: number;
  readonly sessionId?: string;
}

export function createFocusIntentTracker(target?: Pick<EventTarget, 'addEventListener'>) {
  let lastGesture: FocusIntent | null = null;
  const listeners = new Set<() => void>();

  const stamp = (event: Event) => {
    if (!event.isTrusted) return;
    if (isTerminalControl(event.target)) {
      lastGesture = null;
      return;
    }
    // Distinct gestures can arrive in the same clock tick.
    const sessionId =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>('[data-terminal-session]')?.dataset.terminalSession
        : undefined;
    lastGesture = { time: Date.now(), sessionId };
    for (const listener of listeners) listener();
  };

  target?.addEventListener('pointerdown', stamp, true);
  target?.addEventListener('keydown', stamp, true);

  return {
    recent(): FocusIntent | null {
      if (!lastGesture) return null;
      const age = Date.now() - lastGesture.time;
      return age >= 0 && age < FOCUS_INTENT_STALE_MS ? lastGesture : null;
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

// The app imports this before mounting views, including views opened by the gesture itself.
export const terminalFocusIntent = createFocusIntentTracker(
  typeof document === 'undefined' ? undefined : document,
);
