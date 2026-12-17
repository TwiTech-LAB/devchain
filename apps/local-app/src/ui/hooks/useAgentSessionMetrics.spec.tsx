import React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  useAgentSessionMetrics,
  getMetricsWatchdogInterval,
  METRICS_WATCHDOG_MIN_MS,
} from './useAgentSessionMetrics';
import type { AgentSessionEntry } from './useAgentSessionMetrics';
import { fetchTranscriptSummary, type TranscriptSummary } from '@/ui/lib/sessions';
import { useAppSocket } from './useAppSocket';
import { useSessionTranscript } from './useSessionTranscript';

jest.mock('@/ui/lib/sessions', () => ({
  ...jest.requireActual('@/ui/lib/sessions'),
  fetchTranscriptSummary: jest.fn(),
}));
jest.mock('./useAppSocket', () => ({
  useAppSocket: jest.fn(),
}));

const fetchMock = fetchTranscriptSummary as jest.MockedFunction<typeof fetchTranscriptSummary>;
const socket = jest.mocked(useAppSocket);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

function makeSummary(overrides?: {
  totalContextTokens?: number;
  contextWindowTokens?: number;
  isOngoing?: boolean;
  sessionId?: string;
}): TranscriptSummary {
  return {
    sessionId: overrides?.sessionId ?? 'test-session',
    providerName: 'claude',
    metrics: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 0,
      totalContextConsumption: 0,
      compactionCount: 0,
      phaseBreakdowns: [],
      visibleContextTokens: 0,
      totalContextTokens: overrides?.totalContextTokens ?? 50_000,
      contextWindowTokens: overrides?.contextWindowTokens ?? 200_000,
      costUsd: 0,
      primaryModel: 'claude-sonnet-4',
      durationMs: 0,
      messageCount: 5,
      isOngoing: overrides?.isOngoing ?? true,
    },
    messageCount: 5,
    isOngoing: overrides?.isOngoing ?? true,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('useAgentSessionMetrics', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    socket.mockReset();
  });

  it('module-unit: creates no summary request when no context bar is visible', () => {
    const { result } = renderHook(() => useAgentSessionMetrics([]), {
      wrapper: createWrapper(),
    });
    expect(result.current.size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Real hook registrations and a fake clock expose start times even when React batches renders.
  describe('shared session schedule', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
    });
    async function advance(ms: number) {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(ms);
      });
    }
    const entries = Array.from({ length: 4 }, (_, i) => ({
      agentId: 'agent-' + i,
      sessionId: 'session-' + i,
    }));
    function notify(sessionId: string, topic = 'transcript') {
      socket.mock.calls[0][0].message({
        topic: 'session/' + sessionId + '/' + topic,
        type: 'updated',
        payload: { sessionId },
      });
    }

    it.each([false, true])(
      'restores sidebar spacing after a shared reconnect (selected session: %s)',
      async (selected) => {
        const roster = Array.from({ length: 16 }, (_, i) => ({
          agentId: 'agent-' + i,
          sessionId: 'session-' + i,
        }));
        const wrapper = createWrapper();
        const starts = new Map<string, number[]>();
        let revision = 0;
        let origin = Date.now();
        fetchMock.mockImplementation(async (id) => {
          const times = starts.get(id) ?? [];
          times.push(Date.now() - origin);
          starts.set(id, times);
          const version = revision;
          await new Promise((resolve) => setTimeout(resolve, 40));
          return makeSummary({ sessionId: id, totalContextTokens: 10000 + version });
        });
        const sidebar = renderHook(() => useAgentSessionMetrics(roster), { wrapper });
        const handlers = socket.mock.calls[0][0];
        if (selected) {
          renderHook(() => useSessionTranscript('session-0', { isSessionRunning: true }), {
            wrapper,
          });
        }
        await advance(1200);
        const offsets = roster.map((_, i) => Math.floor((i * 1000) / roster.length));
        expect(roster.map(({ sessionId }) => starts.get(sessionId))).toEqual(
          offsets.map((offset) => [offset]),
        );

        starts.clear();
        origin = Date.now();
        handlers.connect();
        if (selected) socket.mock.calls.at(-1)![0].connect();
        await advance(125);
        expect(roster.map(({ sessionId }) => starts.get(sessionId))).toEqual(roster.map(() => [0]));
        for (let round = 1; round <= 4; round++) {
          revision = round;
          for (const { sessionId } of roster) notify(sessionId);
          await advance(1000);
        }
        await advance(900);
        if (selected) expect(starts.get('session-0')).toEqual([0, 375, 1375, 2375, 3375]);
        const background = roster.slice(selected ? 1 : 0);
        const expected = offsets.slice(selected ? 1 : 0);
        const ordinary = background.map(({ sessionId }) => starts.get(sessionId)!.slice(1));
        // Requests after 125 ms into a round already include the next edit. A notice
        // inside the last 250 ms before a slot cannot clear the debounce in time.
        for (const [round, slots] of [
          [1, expected],
          [2, expected.filter((offset) => offset <= 125 || offset >= 375)],
          [3, expected],
          [4, expected.filter((offset) => offset <= 125)],
        ] as const) {
          const times = ordinary
            .flat()
            .filter((at) => Math.floor(at / 1000) === round)
            .sort((a, b) => a - b);
          expect(times).toEqual(slots.map((offset) => round * 1000 + offset));
        }
        ordinary.forEach((times, index) => {
          expect(
            times.every(
              (at, i) => at % 1000 === expected[index] && (i === 0 || at - times[i - 1] >= 1000),
            ),
          ).toBe(true);
        });
        for (const { agentId } of roster) {
          expect(sidebar.result.current.get(agentId)?.totalContextTokens).toBe(10004);
        }
      },
    );

    it('keeps the assigned slot for a notice one second after a read started but still within a second of completion', async () => {
      const starts: number[] = [];
      const origin = Date.now();
      fetchMock.mockImplementation(async (id) => {
        if (id === 'session-1') starts.push(Date.now() - origin);
        await new Promise((resolve) => setTimeout(resolve, 40));
        return makeSummary({ sessionId: id });
      });
      renderHook(() => useAgentSessionMetrics(entries), { wrapper: createWrapper() });
      await advance(1251);
      notify('session-1');
      await advance(998);
      expect(starts).toEqual([250]);
      await advance(1);
      expect(starts).toEqual([250, 2250]);
    });

    it('coalesces repeated immediate reads before the first slot and restores only one offset', async () => {
      const starts: number[] = [];
      const origin = Date.now();
      fetchMock.mockImplementation(async (id) => {
        if (id === 'session-3') starts.push(Date.now() - origin);
        return makeSummary({ sessionId: id });
      });
      const sidebar = renderHook((rows: AgentSessionEntry[]) => useAgentSessionMetrics(rows), {
        initialProps: entries,
        wrapper: createWrapper(),
      });
      await advance(100);
      const handlers = socket.mock.calls[0][0];
      handlers.connect();
      handlers.connect();
      notify('session-3', 'runtime-context');
      await advance(125);
      notify('session-3');
      await advance(600);
      expect(starts).toEqual([100]);
      sidebar.rerender([...entries].reverse());
      await advance(500);
      sidebar.rerender(entries);
      await advance(524);
      expect(starts).toEqual([100]);
      await advance(1);
      expect(starts).toEqual([100, 1850]);
      for (let i = 0; i < 32; i++) {
        notify('session-3');
        await advance(125);
      }
      expect(starts).toEqual([100, 1850, 2850, 3850, 4850, 5850]);
      await advance(2000);
      notify('session-3');
      await advance(999);
      expect(starts).toHaveLength(6);
      await advance(1);
      expect(starts.at(-1)).toBe(8850);
    });

    it('bypasses the reconnect offset on promotion and restores it on demotion', async () => {
      const starts: number[] = [];
      const origin = Date.now();
      fetchMock.mockImplementation(async (id) => {
        if (id === 'session-3') starts.push(Date.now() - origin);
        return makeSummary({ sessionId: id });
      });
      const wrapper = createWrapper();
      renderHook(() => useAgentSessionMetrics(entries), { wrapper });
      socket.mock.calls[0][0].connect();
      await advance(125);
      notify('session-3');
      const active = renderHook(
        () => useSessionTranscript('session-3', { isSessionRunning: true }),
        { wrapper },
      );
      await advance(249);
      expect(starts).toEqual([0]);
      await advance(1);
      expect(starts).toEqual([0, 375]);
      await advance(125);
      notify('session-3');
      active.unmount();
      await advance(1624);
      expect(starts).toEqual([0, 375]);
      await advance(1);
      expect(starts).toEqual([0, 375, 2125]);
    });

    it('keeps only one pending notice during a slow reconnect read and cancels the last timer', async () => {
      const starts: number[] = [];
      const origin = Date.now();
      let release!: (value: TranscriptSummary) => void;
      const slow = new Promise<TranscriptSummary>((resolve) => {
        release = resolve;
      });
      fetchMock.mockImplementation(async (id) => {
        if (id !== 'session-3') return makeSummary();
        starts.push(Date.now() - origin);
        return starts.length === 1 ? slow : makeSummary();
      });
      const sidebar = renderHook(() => useAgentSessionMetrics(entries), {
        wrapper: createWrapper(),
      });
      socket.mock.calls[0][0].connect();
      await advance(125);
      for (let i = 0; i < 16; i++) {
        notify('session-3');
        await advance(125);
      }
      expect(starts).toEqual([0]);
      await act(async () => release(makeSummary()));
      await advance(0);
      expect(starts).toEqual([0, 2125]);
      notify('session-3');
      sidebar.unmount();
      await advance(2000);
      expect(starts).toEqual([0, 2125]);
    });

    it('spreads ordinary starts, coalesces bursts and keeps the staggered watchdog active after a turn', async () => {
      const starts: [string, number][] = [];
      const time = Date.now();
      fetchMock.mockImplementation(async (id) => {
        starts.push([id, Date.now() - time]);
        return makeSummary({ sessionId: id, isOngoing: false });
      });
      renderHook(() => useAgentSessionMetrics(entries), { wrapper: createWrapper() });
      await advance(750);
      expect(starts.map(([, at]) => at)).toEqual([0, 250, 500, 750]);
      for (let i = 0; i < 8; i++) {
        for (const entry of entries) notify(entry.sessionId);
        await advance(150);
      }
      await advance(2000);
      for (const entry of entries) {
        const times = starts.filter(([id]) => id === entry.sessionId).map(([, at]) => at);
        expect(times.length).toBeGreaterThanOrEqual(2);
        expect(times.every((at, i) => !i || at - times[i - 1] >= 1000)).toBe(true);
      }
      const before = starts.length;
      await advance(METRICS_WATCHDOG_MIN_MS - 4000);
      expect(starts).toHaveLength(before);
      await advance(35000);
      expect(starts).toHaveLength(before + entries.length);
      expect(new Set(entries.map(getMetricsWatchdogInterval)).size).toBe(entries.length);
    });

    it('shares sidebar, selected and slide-over requests, promotes an active session and preserves pending work after departure', async () => {
      const wrapper = createWrapper();
      fetchMock.mockResolvedValue(makeSummary());
      const sidebar = renderHook(() => useAgentSessionMetrics(entries), { wrapper });
      const selected = renderHook(
        () => useSessionTranscript('session-3', { isSessionRunning: true }),
        { wrapper },
      );
      const slide = renderHook(
        () => useSessionTranscript('session-3', { isSessionRunning: true }),
        { wrapper },
      );
      const count = () => fetchMock.mock.calls.filter(([id]) => id === 'session-3').length;
      await advance(5);
      expect(count()).toBe(1);
      expect(sidebar.result.current.get('agent-3')?.contextPercent).toBe(25);
      for (const [handlers] of socket.mock.calls)
        handlers.message({ topic: 'session/session-3/transcript', type: 'updated' });
      slide.unmount();
      await advance(249);
      expect(count()).toBe(1);
      await advance(1);
      expect(count()).toBe(2);
      selected.unmount();
      await advance(1000);
      notify('session-3');
      sidebar.unmount();
      await advance(10000);
      expect(count()).toBe(2);
    });

    it('refreshes only the addressed runtime metrics and reconciles on reconnect', async () => {
      fetchMock.mockResolvedValue(makeSummary());
      renderHook(() => useAgentSessionMetrics(entries), { wrapper: createWrapper() });
      await advance(1000);
      fetchMock.mockClear();
      notify('session-1', 'runtime-context');
      notify('hidden', 'runtime-context');
      await advance(0);
      expect(fetchMock.mock.calls.map(([id]) => id)).toEqual(['session-1']);
      socket.mock.calls[0][0].connect();
      await advance(1000);
      expect(
        fetchMock.mock.calls
          .slice(1)
          .map(([id]) => id)
          .sort(),
      ).toEqual(entries.map((e) => e.sessionId));
    });
  });

  it('returns correct metrics for local agents with sessions', async () => {
    fetchMock.mockResolvedValue(
      makeSummary({ totalContextTokens: 100_000, contextWindowTokens: 200_000 }),
    );

    const entries: AgentSessionEntry[] = [{ agentId: 'agent-1', sessionId: 'session-1' }];

    const { result } = renderHook(() => useAgentSessionMetrics(entries), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.size).toBe(1);
    });

    const metrics = result.current.get('agent-1');
    expect(metrics).toBeDefined();
    expect(metrics!.contextPercent).toBe(50);
    expect(metrics!.totalContextTokens).toBe(100_000);
    expect(metrics!.contextWindowTokens).toBe(200_000);
  });

  it('gracefully omits entries when summary fetch returns 404', async () => {
    fetchMock.mockRejectedValue(new Error('Not found'));

    const entries: AgentSessionEntry[] = [{ agentId: 'agent-1', sessionId: 'session-1' }];

    const { result } = renderHook(() => useAgentSessionMetrics(entries), {
      wrapper: createWrapper(),
    });

    // Query fails → no metrics in the map
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    expect(result.current.size).toBe(0);
  });

  it('skips entries where contextWindowTokens is 0', async () => {
    fetchMock.mockResolvedValue(makeSummary({ totalContextTokens: 100, contextWindowTokens: 0 }));

    const entries: AgentSessionEntry[] = [{ agentId: 'agent-1', sessionId: 'session-1' }];

    const { result } = renderHook(() => useAgentSessionMetrics(entries), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    expect(result.current.size).toBe(0);
  });

  describe('dedup', () => {
    // Suppress Duplicate Queries warning — this test intentionally passes duplicate
    // query keys to verify React Query's dedup. The warning is expected behavior.
    let warnSpy: jest.SpyInstance;
    beforeAll(() => {
      warnSpy = jest.spyOn(console, 'warn').mockImplementation();
    });
    afterAll(() => {
      warnSpy.mockRestore();
    });

    it('same sessionId does not create duplicate queries', async () => {
      fetchMock.mockResolvedValue(
        makeSummary({ totalContextTokens: 100_000, contextWindowTokens: 200_000 }),
      );

      const entries: AgentSessionEntry[] = [
        { agentId: 'agent-1', sessionId: 'session-1' },
        { agentId: 'agent-2', sessionId: 'session-1' }, // same sessionId → same query key
      ];

      const { result } = renderHook(() => useAgentSessionMetrics(entries), {
        wrapper: createWrapper(),
      });

      await waitFor(() => {
        expect(result.current.size).toBe(2);
      });

      // React Query dedupes by query key — only one fetch for same sessionId
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  it('excludes zero-percent entries from map (spacer leak regression)', async () => {
    fetchMock.mockImplementation(async (sessionId: string) => {
      if (sessionId === 'session-zero') {
        return makeSummary({ totalContextTokens: 0, contextWindowTokens: 200_000 });
      }
      return makeSummary({ totalContextTokens: 100_000, contextWindowTokens: 200_000 });
    });

    const entries: AgentSessionEntry[] = [
      { agentId: 'agent-zero', sessionId: 'session-zero' },
      { agentId: 'agent-active', sessionId: 'session-active' },
    ];

    const { result } = renderHook(() => useAgentSessionMetrics(entries), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.size).toBe(1);
    });

    // Zero-usage agent excluded — prevents empty wrapper div in ChatSidebar
    expect(result.current.has('agent-zero')).toBe(false);
    expect(result.current.has('agent-active')).toBe(true);
    expect(result.current.get('agent-active')!.contextPercent).toBe(50);
  });
});
