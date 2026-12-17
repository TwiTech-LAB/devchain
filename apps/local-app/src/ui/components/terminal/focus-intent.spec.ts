import { createFocusIntentTracker, FOCUS_INTENT_STALE_MS } from './focus-intent';

it('keeps the document gesture available after it occurs and expires it after five seconds', () => {
  jest.useFakeTimers();
  try {
    const target = { addEventListener: jest.fn() };
    const tracker = createFocusIntentTracker(target);
    expect(tracker.recent()).toBeNull();

    const [pointerdown, keydown] = target.addEventListener.mock.calls;
    expect(pointerdown).toEqual(['pointerdown', expect.any(Function), true]);
    expect(keydown).toEqual(['keydown', expect.any(Function), true]);
    pointerdown[1](new Event('pointerdown'));
    expect(tracker.recent()).toBeNull();

    pointerdown[1]({ isTrusted: true });
    const first = tracker.recent();
    expect(first).not.toBeNull();
    keydown[1]({ isTrusted: true });
    expect(tracker.recent()).not.toBe(first);

    jest.advanceTimersByTime(FOCUS_INTENT_STALE_MS - 1);
    expect(tracker.recent()).not.toBeNull();
    jest.advanceTimersByTime(1);
    expect(tracker.recent()).toBeNull();
  } finally {
    jest.useRealTimers();
  }
});

// Capture runs before React can stop propagation on a nested button or icon.
it('excludes question gestures from current and delayed authority claims', () => {
  const handlers = new Map<string, EventListener>();
  const tracker = createFocusIntentTracker({
    addEventListener: (type, listener) => handlers.set(type, listener as EventListener),
  });
  const control = document.createElement('button');
  control.dataset.terminalControl = '';
  const target = control.appendChild(document.createElement('span'));
  handlers.get('pointerdown')!({ isTrusted: true } as Event);
  const claim = jest.fn();
  tracker.subscribe(claim);
  for (const listener of handlers.values())
    listener({ isTrusted: true, target } as unknown as Event);
  expect(claim).not.toHaveBeenCalled();
  expect(tracker.recent()).toBeNull();
});
