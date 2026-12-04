import { renderHook } from '@testing-library/react';
import { useTerminalFocus } from './useTerminalFocus';
import { FOCUS_INTENT_STALE_MS } from '../focus-intent';

jest.mock('../focus-intent', () => {
  const actual = jest.requireActual<typeof import('../focus-intent')>('../focus-intent');
  const handlers = new Map<string, EventListener>();
  const terminalFocusIntent = actual.createFocusIntentTracker({
    addEventListener: (type, handler) => handlers.set(type, handler as EventListener),
  });
  return {
    ...actual,
    terminalFocusIntent,
    deliverGesture: (type: 'pointerdown' | 'keydown') =>
      handlers.get(type)?.({ isTrusted: true } as Event),
  };
});

const { deliverGesture } = jest.requireMock('../focus-intent') as {
  deliverGesture(type: 'pointerdown' | 'keydown'): void;
};

let now = 0;
beforeEach(() => {
  now += FOCUS_INTENT_STALE_MS;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
});

afterEach(() => jest.restoreAllMocks());

function setup(options?: {
  connected?: boolean;
  subscribed?: boolean;
  visible?: boolean;
  owner?: boolean;
}) {
  const host = document.createElement('div');
  let visible = options?.visible ?? true;
  Object.defineProperty(host, 'offsetParent', { get: () => (visible ? document.body : null) });
  const socket = { emit: jest.fn(), connected: options?.connected ?? true, id: 'socket-id' };
  const terminalRef = { current: host };
  const isSubscribedRef = { current: options?.subscribed ?? true };
  const isAuthorityRef = { current: options?.owner ?? false };
  const rendered = renderHook(() =>
    useTerminalFocus(terminalRef, 'session-1', isSubscribedRef, isAuthorityRef, socket as never),
  );
  return {
    ...rendered,
    socket,
    isSubscribedRef,
    show: () => {
      visible = true;
    },
  };
}

// The hook owns the claim gate and deduplication shared by every lifecycle callback.
it.each(['pointerdown', 'keydown', 'subscribed', 'seed complete', 'shown'] as const)(
  'claims once for a recent gesture at %s',
  (moment) => {
    if (moment === 'seed complete') deliverGesture('pointerdown');
    const view = setup({ subscribed: moment !== 'subscribed', visible: moment !== 'shown' });

    if (moment === 'subscribed') {
      deliverGesture('pointerdown');
      expect(view.socket.emit).not.toHaveBeenCalled();
      view.isSubscribedRef.current = true;
    } else if (moment === 'shown') {
      deliverGesture('pointerdown');
      expect(view.socket.emit).not.toHaveBeenCalled();
      view.show();
    } else if (moment !== 'seed complete') {
      deliverGesture(moment);
      expect(view.socket.emit).toHaveBeenCalledTimes(1);
    }

    view.result.current.claimFromGesture();
    view.result.current.claimFromGesture();
    view.result.current.claimForInput();
    expect(view.socket.emit.mock.calls).toEqual([['terminal:focus', { sessionId: 'session-1' }]]);
  },
);

it.each([{ connected: false }, { subscribed: false }, { visible: false }, { owner: true }])(
  'blocks claims for %p',
  (options) => {
    const { socket, result } = setup(options);
    deliverGesture('keydown');
    result.current.claimFromGesture();
    expect(socket.emit).not.toHaveBeenCalled();
  },
);

it('checks with no recent user gesture leave the current ownership alone', () => {
  deliverGesture('pointerdown');
  now += FOCUS_INTENT_STALE_MS;
  const { socket, result } = setup();

  result.current.claimFromGesture();
  expect(socket.emit).not.toHaveBeenCalled();
});

it('stops listening to document gestures on unmount', () => {
  const { socket, unmount } = setup();
  unmount();
  deliverGesture('pointerdown');
  expect(socket.emit).not.toHaveBeenCalled();
});
