import { renderHook } from '@testing-library/react';
import { act } from 'react';
import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import { useTerminalResize } from './useTerminalResize';

jest.mock('@/ui/lib/debug');

// Mock socket
const mockSocket = {
  emit: jest.fn(),
  connected: true,
};

jest.mock('@/ui/lib/socket', () => ({
  getAppSocket: () => mockSocket,
}));

describe('useTerminalResize', () => {
  let mockTerminal: Terminal;
  let mockFitAddon: FitAddon;
  let mockContainerElement: HTMLDivElement;
  let mockResizeObserver: jest.Mock;

  beforeEach(() => {
    mockTerminal = {
      cols: 80,
      rows: 24,
      scrollToBottom: jest.fn(),
    } as unknown as Terminal;

    mockFitAddon = {
      fit: jest.fn(),
    } as unknown as FitAddon;

    mockContainerElement = document.createElement('div');
    // jsdom reports offsetParent === null for every element (no layout engine). Default the
    // mock container to "visible" so the existing resize path runs; the hidden-container test
    // overrides this per-case.
    Object.defineProperty(mockContainerElement, 'offsetParent', {
      configurable: true,
      get: () => document.body,
    });

    // Mock ResizeObserver
    mockResizeObserver = jest.fn().mockImplementation((callback) => ({
      observe: jest.fn((element) => {
        // Store callback for manual triggering
        (element as HTMLElement & { _resizeCallback?: ResizeObserverCallback })._resizeCallback =
          callback;
      }),
      disconnect: jest.fn(),
      unobserve: jest.fn(),
    }));

    (global as unknown as { ResizeObserver: unknown }).ResizeObserver = mockResizeObserver;

    mockSocket.connected = true;
    jest.clearAllMocks();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function mountResize(overrides?: Partial<Parameters<typeof useTerminalResize>[0]>) {
    const options = {
      terminalRef: { current: mockContainerElement },
      xtermRef: { current: mockTerminal },
      fitAddonRef: { current: mockFitAddon },
      sessionId: 'test-session',
      isSubscribedRef: { current: true },
      reportedDimensionsRef: { current: null },
      ...overrides,
    };
    return renderHook(() => useTerminalResize(options));
  }

  function observeResize() {
    const host = mockContainerElement as HTMLElement & { _resizeCallback?: ResizeObserverCallback };
    host._resizeCallback?.([], {} as ResizeObserver);
  }

  it('should debounce resize events (250ms)', () => {
    const sessionId = 'test-session';

    mountResize();

    // Trigger resize callback multiple times
    const callback = (
      mockContainerElement as HTMLElement & { _resizeCallback?: ResizeObserverCallback }
    )._resizeCallback;
    act(() => {
      callback?.([] as ResizeObserverEntry[], {} as ResizeObserver);
      callback?.([] as ResizeObserverEntry[], {} as ResizeObserver);
      callback?.([] as ResizeObserverEntry[], {} as ResizeObserver);
    });

    // Should not emit yet (debounced)
    expect(mockSocket.emit).not.toHaveBeenCalled();

    // Fast-forward 250ms
    act(() => {
      jest.advanceTimersByTime(250);
    });

    // Should emit once after debounce
    expect(mockFitAddon.fit).toHaveBeenCalledTimes(1);
    expect(mockSocket.emit).toHaveBeenCalledTimes(1);
    expect(mockSocket.emit).toHaveBeenCalledWith('terminal:resize', {
      sessionId,
      cols: 80,
      rows: 24,
    });
  });

  it('should only emit when dimensions actually change', () => {
    const sessionId = 'test-session';

    mountResize();

    const callback = (
      mockContainerElement as HTMLElement & { _resizeCallback?: ResizeObserverCallback }
    )._resizeCallback;

    // First resize
    act(() => {
      callback?.([] as ResizeObserverEntry[], {} as ResizeObserver);
      jest.advanceTimersByTime(250);
    });

    expect(mockSocket.emit).toHaveBeenCalledTimes(1);
    jest.clearAllMocks();

    // Second resize with same dimensions
    act(() => {
      callback?.([] as ResizeObserverEntry[], {} as ResizeObserver);
      jest.advanceTimersByTime(250);
    });

    // Should not emit (dimensions unchanged)
    expect(mockSocket.emit).not.toHaveBeenCalled();

    // Change dimensions
    (mockTerminal as Terminal & { cols: number; rows: number }).cols = 100;
    (mockTerminal as Terminal & { rows: number }).rows = 30;

    // Third resize with new dimensions
    act(() => {
      callback?.([] as ResizeObserverEntry[], {} as ResizeObserver);
      jest.advanceTimersByTime(250);
    });

    // Should emit with new dimensions
    expect(mockSocket.emit).toHaveBeenCalledTimes(1);
    expect(mockSocket.emit).toHaveBeenCalledWith('terminal:resize', {
      sessionId,
      cols: 100,
      rows: 30,
    });
  });

  it('does not observe an absent terminal container', () => {
    mountResize({ terminalRef: { current: null }, xtermRef: { current: null } });

    expect(mockResizeObserver).not.toHaveBeenCalled();
  });

  it('should disconnect observer on unmount', () => {
    const { unmount } = mountResize();

    const observerInstance = mockResizeObserver.mock.results[0].value;

    unmount();

    expect(observerInstance.disconnect).toHaveBeenCalled();
  });

  it('scrolls to bottom on a non-initial resize without force-setting hasHistory', () => {
    mountResize();

    const callback = (
      mockContainerElement as HTMLElement & { _resizeCallback?: ResizeObserverCallback }
    )._resizeCallback;

    // First (initial) resize establishes the dimension baseline.
    act(() => {
      callback?.([] as ResizeObserverEntry[], {} as ResizeObserver);
      jest.advanceTimersByTime(250);
    });
    expect(mockTerminal.scrollToBottom).not.toHaveBeenCalled();

    // Change dimensions and resize again (non-initial).
    (mockTerminal as Terminal & { cols: number; rows: number }).cols = 100;
    (mockTerminal as Terminal & { rows: number }).rows = 30;
    act(() => {
      callback?.([] as ResizeObserverEntry[], {} as ResizeObserver);
      jest.advanceTimersByTime(250);
    });

    // scrollToBottom is scheduled 300ms after the resize settles.
    expect(mockTerminal.scrollToBottom).not.toHaveBeenCalled();
    act(() => {
      jest.advanceTimersByTime(300);
    });
    expect(mockTerminal.scrollToBottom).toHaveBeenCalledTimes(1);

    // The log no longer carries hasHistoryReset: this hook is no longer the hasHistory owner.
  });

  it('should skip fit and resize emission while the container is hidden', () => {
    // Hidden container: offsetParent === null (a display:none ancestor).
    Object.defineProperty(mockContainerElement, 'offsetParent', {
      configurable: true,
      get: () => null,
    });

    mountResize();

    const callback = (
      mockContainerElement as HTMLElement & { _resizeCallback?: ResizeObserverCallback }
    )._resizeCallback;
    act(() => {
      callback?.([] as ResizeObserverEntry[], {} as ResizeObserver);
      jest.advanceTimersByTime(250);
    });

    expect(mockFitAddon.fit).not.toHaveBeenCalled();
    expect(mockSocket.emit).not.toHaveBeenCalled();
  });

  it('reports the first visible fit after a subscribe that omitted the grid', () => {
    let visible = false;
    Object.defineProperty(mockContainerElement, 'offsetParent', {
      configurable: true,
      get: () => (visible ? document.body : null),
    });
    const onShow = jest.fn();
    mountResize({ onShow });
    act(() => observeResize());
    expect(mockSocket.emit).not.toHaveBeenCalled();

    visible = true;
    act(() => observeResize());
    expect(mockSocket.emit.mock.calls).toEqual([
      ['terminal:resize', { sessionId: 'test-session', cols: 80, rows: 24 }],
    ]);
    expect(onShow).toHaveBeenCalledTimes(1);
  });

  it('reports the current fit after dimensions changed during a seed', () => {
    const expectingSeedRef = { current: true };
    const seedStateRef: { current: object | null } = { current: null };
    const { result } = mountResize({
      expectingSeedRef,
      seedStateRef,
      reportedDimensionsRef: { current: { cols: 80, rows: 24 } },
    });

    Object.assign(mockTerminal, { cols: 100, rows: 30 });
    act(() => {
      observeResize();
      jest.advanceTimersByTime(250);
    });
    expectingSeedRef.current = false;
    seedStateRef.current = {};
    act(() => {
      observeResize();
      jest.advanceTimersByTime(250);
    });
    expect(mockSocket.emit).not.toHaveBeenCalled();

    seedStateRef.current = null;
    act(() => {
      result.current();
      result.current();
    });
    expect(mockSocket.emit.mock.calls).toEqual([
      ['terminal:resize', { sessionId: 'test-session', cols: 100, rows: 30 }],
    ]);
  });

  it('should emit resize via provided socket when supplied', () => {
    const sessionId = 'test-session';
    const providedSocket = {
      emit: jest.fn(),
      connected: true,
    };
    mockSocket.connected = false;

    mountResize({ socket: providedSocket as never });

    const callback = (
      mockContainerElement as HTMLElement & { _resizeCallback?: ResizeObserverCallback }
    )._resizeCallback;
    act(() => {
      callback?.([] as ResizeObserverEntry[], {} as ResizeObserver);
      jest.advanceTimersByTime(250);
    });

    expect(providedSocket.emit).toHaveBeenCalledWith('terminal:resize', {
      sessionId,
      cols: 80,
      rows: 24,
    });
    expect(mockSocket.emit).not.toHaveBeenCalled();
  });
});
