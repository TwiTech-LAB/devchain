import { MAX_HISTORY_IN_FLIGHT_BYTES, TerminalSession } from './terminal-session';
import type { FrameEvent } from './terminal-frame-stream';
import { HumanPromptStateService } from '../human-prompt-state.service';

function createSession(overrides?: { sessionId?: string; tmuxSessionName?: string }) {
  return new TerminalSession({
    sessionId: overrides?.sessionId ?? 'session-1',
    tmuxSessionName: overrides?.tmuxSessionName ?? 'tmux-session-1',
  });
}

function collectFrames(session: TerminalSession): FrameEvent[] {
  const frames: FrameEvent[] = [];
  session.stream.on('frame', (f) => frames.push(f));
  return frames;
}

describe('TerminalSession', () => {
  it('adds a subscriber and emits subscribed', () => {
    const session = createSession();
    const frames = collectFrames(session);

    session.subscribe('viewer');

    expect(session.hasSubscriber('viewer')).toBe(true);
    expect(frames).toEqual([
      { type: 'subscribed', sessionId: session.sessionId, payload: { clientId: 'viewer' } },
    ]);
  });

  // The session unit tests exercise the owner election and report bookkeeping directly.
  describe('geometry ownership', () => {
    const size = { cols: 120, rows: 40 };
    const ownerSize = { cols: 141, rows: 48 };

    it.each([
      { action: 'first subscriber', next: 'owner', dimensions: ownerSize },
      { action: 'hand-over', next: 'sized', dimensions: size },
      { action: 'hand-over without a sized viewer', next: null, dimensions: undefined },
      { action: 'focus claim', next: 'sized', dimensions: size },
      { action: 'focus claim without a size', next: 'dimensionless', dimensions: undefined },
      { action: 'focus from an unknown viewer', next: 'owner', dimensions: undefined },
      { action: 'latch', next: 'sized', dimensions: size },
    ] as const)('$action returns the new owner size', ({ action, next, dimensions }) => {
      const session = createSession();
      if (action !== 'latch') session.recordSubscribeDimensions('owner', ownerSize);
      const initialSize = session.subscribe('owner');
      session.subscribe('dimensionless');
      if (action !== 'hand-over without a sized viewer') {
        session.recordSubscribeDimensions('sized', size);
        if (action !== 'latch') session.subscribe('sized');
      }
      const frames = collectFrames(session);

      const applied = {
        'first subscriber': () => initialSize,
        'hand-over': () => session.unsubscribe('owner'),
        'hand-over without a sized viewer': () => session.unsubscribe('owner'),
        'focus claim': () => session.claimAuthority('sized'),
        'focus claim without a size': () => session.claimAuthority('dimensionless'),
        'focus from an unknown viewer': () => session.claimAuthority('unknown'),
        latch: () => session.claimInitialAuthority('sized'),
      }[action]();

      expect(applied).toEqual(dimensions);
      expect(session.getAuthority()).toBe(next);
      if (next !== null) expect(session.hasSubscriber(next)).toBe(true);
      if (action === 'latch') expect(frames).toEqual([]);
    });

    it('records a passive viewer resize for hand-over', () => {
      const session = createSession();
      session.recordSubscribeDimensions('owner', size);
      session.subscribe('owner');
      session.subscribe('passive');
      const passiveSize = { cols: 89, rows: 28 };

      expect(session.resize('passive', passiveSize)).toBeUndefined();
      expect(session.getAuthorityDimensions()).toEqual(size);
      expect(session.unsubscribe('owner')).toEqual(passiveSize);
    });

    it.each([
      { cols: 0, rows: 20 },
      { cols: 100, rows: -1 },
      { cols: 100.5, rows: 20 },
      { cols: 100, rows: NaN },
      { cols: Infinity, rows: 20 },
    ])('ignores a report of $cols x $rows', (invalid) => {
      const session = createSession();
      session.recordSubscribeDimensions('owner', size);
      session.subscribe('owner');

      expect(session.resize('owner', invalid)).toBeUndefined();
      expect(session.getReportedDimensions('owner')).toEqual(size);
      session.recordSubscribeDimensions('pending', invalid);
      expect(session.getReportedDimensions('pending')).toBeUndefined();
    });

    it('drops reports for departed viewers and ignores resizes before joining', () => {
      const session = createSession();
      session.recordSubscribeDimensions('pending', size);
      session.unsubscribe('pending');
      expect(session.getReportedDimensions('pending')).toBeUndefined();
      expect(session.resize('pending', size)).toBeUndefined();
      expect(session.getReportedDimensions('pending')).toBeUndefined();

      session.recordSubscribeDimensions('owner', size);
      session.subscribe('owner');
      session.unsubscribe('owner');
      expect(session.getReportedDimensions('owner')).toBeUndefined();
      expect(session.getAuthority()).toBeNull();
      expect(session.hasSubscriber('owner')).toBe(false);
    });
  });

  describe('live-frame buffering during full-history rewrite', () => {
    it('buffers frames during history-in-flight and replays after delivery', () => {
      const session = createSession();
      const frames = collectFrames(session);
      session.subscribe('client-1');
      frames.length = 0;

      session.requestFullHistory();

      session.pushFrame('live-frame-1');
      session.pushFrame('live-frame-2');
      expect(frames.filter((f) => f.type === 'data')).toHaveLength(0);

      session.deliverFullHistory('full-history-content');

      const historyFrame = frames.find((f) => f.type === 'full_history');
      expect(historyFrame).toBeDefined();
      expect((historyFrame!.payload as { ansi: string }).ansi).toBe('full-history-content');

      const dataFrames = frames.filter((f) => f.type === 'data');
      expect(dataFrames).toHaveLength(2);
      expect((dataFrames[0].payload as { data: string }).data).toBe('live-frame-1');
      expect((dataFrames[1].payload as { data: string }).data).toBe('live-frame-2');
    });

    it('resumes normal frame emission after history delivered', () => {
      const session = createSession();
      const frames = collectFrames(session);
      session.subscribe('client-1');
      frames.length = 0;

      session.requestFullHistory();
      session.deliverFullHistory('history');
      frames.length = 0;

      session.pushFrame('post-history-frame');

      expect(frames).toHaveLength(1);
      expect(frames[0].type).toBe('data');
    });

    it('aborts an overflowing history window and refetches without draining stale frames', async () => {
      const captures: Array<(result: { ok: boolean; output: string }) => void> = [];
      const session = createSession();
      const frames = collectFrames(session);
      session.bindIO({
        captureHistory: jest.fn().mockImplementation(
          () =>
            new Promise<{ ok: boolean; output: string }>((resolve) => {
              captures.push(resolve);
            }),
        ),
      });

      const firstRequest = session.requestFullHistory();
      session.pushFrame('x'.repeat(MAX_HISTORY_IN_FLIGHT_BYTES));
      session.pushFrame('overflow');
      expect(captures).toHaveLength(2);

      captures[0]({ ok: true, output: 'stale-history' });
      await firstRequest;
      expect(
        frames.some((frame) => (frame.payload as { ansi?: string }).ansi === 'stale-history'),
      ).toBe(false);

      captures[1]({ ok: true, output: 'fresh-history' });
      await Promise.resolve();
      expect(
        frames.some((frame) => (frame.payload as { ansi?: string }).ansi === 'fresh-history'),
      ).toBe(true);
      expect(frames.some((frame) => (frame.payload as { data?: string }).data === 'overflow')).toBe(
        false,
      );
    });
  });

  describe('pushFrame and activity', () => {
    it('tracks lastDataAt on frame push', () => {
      const session = createSession();
      session.subscribe('client-1');

      expect(session.getActivityState().lastDataAt).toBeNull();

      session.pushFrame('data');

      expect(session.getActivityState().lastDataAt).not.toBeNull();
    });

    it('does not emit after dispose', () => {
      const session = createSession();
      const frames = collectFrames(session);
      session.subscribe('client-1');
      frames.length = 0;

      session.dispose();
      session.pushFrame('should-not-emit');

      expect(frames).toHaveLength(0);
    });

    it('records human input on the gate clock and leaves provider output out of it', () => {
      const promptState = new HumanPromptStateService();
      const session = new TerminalSession({
        sessionId: 'session-1',
        tmuxSessionName: 'tmux-session-1',
        humanPromptState: promptState,
      });

      session.signalInput();
      session.pushFrame('\x1b[31m');
      session.pushFrame('ready');

      expect(promptState.getState('tmux-session-1')).toEqual({
        phase: 'inactive',
        generation: 0,
        executedInputEpoch: 1,
      });
    });

    it('does not advance lastDataAt or busy for particle-only frames', () => {
      jest.useFakeTimers();
      try {
        const session = createSession();
        session.subscribe('client-1');

        session.pushFrame('\x1b[38;5;245m⠁\x1b[0m');
        session.pushFrame('⠂ ⠄');

        expect(session.getActivityState().lastDataAt).toBeNull();
        expect(session.getActivityState().busySince).toBeNull();
      } finally {
        jest.useRealTimers();
      }
    });

    it('expires busy at configured timeout while particle redraws continue', () => {
      jest.useFakeTimers();
      try {
        const session = new TerminalSession({
          sessionId: 'session-1',
          tmuxSessionName: 'tmux-session-1',
          idleAfterMs: 5000,
        });

        session.pushFrame('real output');
        expect(session.getActivityState().busySince).not.toBeNull();

        jest.advanceTimersByTime(2000);
        session.pushFrame('⠁');
        session.pushFrame('⠂');

        jest.advanceTimersByTime(3001);

        expect(session.getActivityState().busySince).toBeNull();
        expect(session.getActivityState().idleSince).not.toBeNull();
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('getActivityState', () => {
    it('reports subscriber count and authority', () => {
      const session = createSession();

      const before = session.getActivityState();
      expect(before.subscriberCount).toBe(0);
      expect(before.hasAuthority).toBe(false);

      session.recordSubscribeDimensions('c1', { cols: 80, rows: 24 });
      session.subscribe('c1');
      session.subscribe('c2');

      const after = session.getActivityState();
      expect(after.subscriberCount).toBe(2);
      expect(after.hasAuthority).toBe(true);
    });
  });

  describe('dispose', () => {
    it('clears all state', () => {
      const session = createSession();
      session.recordSubscribeDimensions('c1', { cols: 80, rows: 24 });
      session.subscribe('c1');
      session.subscribe('c2');

      session.dispose();

      expect(session.hasSubscriber('c1')).toBe(false);
      expect(session.getReportedDimensions('c1')).toBeUndefined();
      expect(session.getAuthority()).toBeNull();
      expect(session.getActivityState().subscriberCount).toBe(0);
    });
  });
});

describe('TerminalFrameStream', () => {
  it('emits frame events to listeners', () => {
    const session = createSession();
    const received: FrameEvent[] = [];
    session.stream.on('frame', (f) => received.push(f));

    session.pushFrame('test-data');

    expect(received).toHaveLength(1);
    expect(received[0].type).toBe('data');
    expect(received[0].sessionId).toBe('session-1');
  });
});
