import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { Socket } from 'socket.io-client';
import { useChatSocket, type UseChatSocketOptions } from './useChatSocket';
import { useAppSocket } from '@/ui/hooks/useAppSocket';
import { useRealtimeDispatch } from '@/ui/hooks/useRealtimeDispatch';
import type { WsEnvelope } from '@/ui/lib/socket';
import { agentQueryKeys } from '@/ui/lib/agents';
import { chatQueryKeys } from '@/ui/hooks/useChatQueries';
import { teamsQueryKeys } from '@/ui/lib/teams';
import { dispatchRealtimeEnvelope } from '@/ui/lib/realtime-invalidation-registry';
import { trackQueries, tracksQueryKeys } from '@/ui/lib/tracks';

jest.mock('@/ui/hooks/useAppSocket', () => ({
  useAppSocket: jest.fn(),
}));

jest.mock('@/ui/hooks/useRealtimeDispatch', () => ({
  useRealtimeDispatch: jest.fn(),
}));

function createMockSocket(): Socket {
  return {
    connected: true,
    emit: jest.fn(),
    on: jest.fn(),
    off: jest.fn(),
  } as unknown as Socket;
}

function buildOptions(overrides: Partial<UseChatSocketOptions> = {}): UseChatSocketOptions {
  return {
    projectId: 'project-1',
    ...overrides,
  };
}

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  };
}

describe('useChatSocket', () => {
  const useAppSocketMock = useAppSocket as jest.MockedFunction<typeof useAppSocket>;
  const useRealtimeDispatchMock = useRealtimeDispatch as jest.MockedFunction<
    typeof useRealtimeDispatch
  >;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('delegates socket selection to useAppSocket without override', () => {
    const socket = createMockSocket();
    useAppSocketMock.mockReturnValue(socket);

    const { result } = renderHook(() => useChatSocket(buildOptions()), {
      wrapper: createWrapper(),
    });

    expect(useAppSocketMock).toHaveBeenCalled();
    expect(result.current.socketRef.current).toBe(socket);
  });

  it('binds the project-state message handler and a connect handler that emits nothing', () => {
    const socket = createMockSocket();
    useAppSocketMock.mockReturnValue(socket);

    renderHook(() => useChatSocket(buildOptions()), {
      wrapper: createWrapper(),
    });

    const lastCall = useAppSocketMock.mock.calls[useAppSocketMock.mock.calls.length - 1];
    const handlers = lastCall[0];
    expect(typeof handlers.message).toBe('function');
    expect(typeof handlers.connect).toBe('function');
    expect(handlers.disconnect).toBeUndefined();
    handlers.connect?.();
    expect(socket.emit).not.toHaveBeenCalled();
  });

  it('retains agent, team, presence, and session invalidations without thread entries', () => {
    useAppSocketMock.mockReturnValue(createMockSocket());

    renderHook(() => useChatSocket(buildOptions()), { wrapper: createWrapper() });

    const registry = useRealtimeDispatchMock.mock.calls.at(-1)?.[0] ?? [];
    expect(registry.map((entry) => entry.type)).toEqual(
      expect.arrayContaining([
        'agent.created',
        'agent.deleted',
        'team.member.added',
        'team.member.removed',
        'team.config.updated',
        'presence',
        'activity',
      ]),
    );
    expect(
      registry
        .flatMap((entry) => entry.entries)
        .some((entry) =>
          entry.kind === 'invalidate' && Array.isArray(entry.queryKey)
            ? entry.queryKey.some((segment) => String(segment).includes('thread'))
            : false,
        ),
    ).toBe(false);
  });

  // A real query observer exposes duplicate HTTP starts and whether the trailing result wins.
  it('merges presence and activity during a read and drops stale project work', async () => {
    jest.useFakeTimers();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const starts: string[] = [];
    const advance = async (ms: number) =>
      act(async () => {
        await jest.advanceTimersByTimeAsync(ms);
      });
    try {
      const hook = renderHook(
        (projectId: string) => {
          useChatSocket({ projectId });
          return useQuery({
            queryKey: chatQueryKeys.agentPresence(projectId),
            queryFn: async () => {
              starts.push(projectId);
              const version = starts.length;
              await new Promise((resolve) => setTimeout(resolve, 40));
              return version;
            },
          }).data;
        },
        { initialProps: 'one', wrapper },
      );
      await advance(50);
      const registry = useRealtimeDispatchMock.mock.calls.at(-1)![0];
      const emit = (type: 'presence' | 'activity') =>
        dispatchRealtimeEnvelope(
          {
            topic: type === 'presence' ? 'agent/a' : 'session/s',
            type,
            ts: '',
            payload:
              type === 'presence'
                ? { online: true, sessionId: 's', agentId: 'a' }
                : { state: 'idle', lastActivityAt: null, busySince: null },
          },
          registry,
          client,
        );
      // Only explicitly scoped payloads can be filtered by project. The
      // presence and activity projections used below have no project ID.
      dispatchRealtimeEnvelope(
        { topic: 'agent/a', type: 'presence', ts: '', payload: { projectId: 'two' } },
        registry,
        client,
      );
      expect(starts).toEqual(['one']);
      emit('presence');
      for (let i = 0; i < 12; i++) emit('activity');
      await advance(249);
      expect(starts).toEqual(['one', 'one']);
      await advance(42);
      expect(hook.result.current).toBe(3);
      emit('activity');
      hook.rerender('two');
      emit('presence');
      await advance(500);
      expect(starts).toEqual(['one', 'one', 'one', 'two']);
    } finally {
      client.clear();
      jest.useRealTimers();
    }
  });

  it('agent.updated on the project state topic invalidates the agent list', () => {
    useAppSocketMock.mockReturnValue(createMockSocket());

    renderHook(() => useChatSocket(buildOptions({ projectId: 'project-1' })), {
      wrapper: createWrapper(),
    });

    const registry = useRealtimeDispatchMock.mock.calls.at(-1)?.[0] ?? [];
    const entry = registry.find((e) => e.type === 'agent.updated');
    expect(entry?.match('project/project-1/state')).toBe(true);
    expect(entry?.match('project/project-other/state')).toBe(false);
    expect(entry?.entries).toEqual([
      { kind: 'invalidate', queryKey: ['agents', 'project-1'] },
      { kind: 'invalidate', queryKey: ['agentSessionTree'] },
    ]);
  });

  it('agent.deleted invalidates the family session trees', () => {
    useAppSocketMock.mockReturnValue(createMockSocket());

    renderHook(() => useChatSocket(buildOptions({ projectId: 'project-1' })), {
      wrapper: createWrapper(),
    });

    const registry = useRealtimeDispatchMock.mock.calls.at(-1)?.[0] ?? [];
    const entry = registry.find((e) => e.type === 'agent.deleted');
    expect(entry?.entries).toContainEqual({ kind: 'invalidate', queryKey: ['agentSessionTree'] });
  });

  describe('project-state topic', () => {
    let queryClient: QueryClient;
    let messageHandler: (envelope: WsEnvelope) => void;

    function setup(projectId = 'project-1') {
      const socket = createMockSocket();
      useAppSocketMock.mockReturnValue(socket);
      queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      jest.spyOn(queryClient, 'invalidateQueries');

      renderHook(() => useChatSocket(buildOptions({ projectId })), {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        ),
      });

      const lastCall = useAppSocketMock.mock.calls[useAppSocketMock.mock.calls.length - 1];
      messageHandler = lastCall[0].message;
    }

    it.each([
      {
        type: 'team.member.added',
        payload: { teamId: 't1', teamName: 'Backend', addedAgentId: 'a2', addedAgentName: 'W' },
      },
      {
        type: 'team.member.removed',
        payload: { teamId: 't1', teamName: 'Backend', removedAgentId: 'a2', removedAgentName: 'W' },
      },
      {
        type: 'team.config.updated',
        payload: { teamId: 't1', teamName: 'Backend', previous: {}, current: {} },
      },
    ] as const)('$type invalidates team detail', ({ type, payload }) => {
      setup();
      messageHandler({
        topic: 'project/project-1/state',
        type,
        payload,
        ts: '2026-01-01T00:00:00.000Z',
      });
      expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
        queryKey: ['teams', 'detail', 't1'],
      });
    });

    function publish(topic: string, type: string) {
      dispatchRealtimeEnvelope(
        { topic, type, payload: {}, ts: '2026-01-01T00:00:00.000Z' },
        useRealtimeDispatchMock.mock.calls.at(-1)![0],
        queryClient,
      );
    }

    function signal(type: string) {
      if (type === 'connect') useAppSocketMock.mock.calls.at(-1)![0].connect?.();
      else publish('project/project-1/state', type);
    }

    // Only a live observer exercises Query's first-read deduplication. Let aborted
    // fetches resolve too, so a late reply can expose an incorrect cache update.
    function observeMain(projectId = 'project-1') {
      const reads: { signal: AbortSignal; finish: (files: number | null) => void }[] = [];
      const options = trackQueries.mainStatus(
        (_url, init) =>
          new Promise<Response>((resolve) => {
            reads.push({
              signal: init!.signal!,
              finish(files) {
                const status =
                  files === null
                    ? null
                    : {
                        branch: 'main',
                        comparisonBranch: null,
                        ahead: null,
                        behind: null,
                        uncommittedFileCount: files,
                      };
                resolve({ ok: true, json: async () => ({ status }) } as Response);
              },
            });
          }),
        projectId,
      );
      const { result, unmount } = renderHook(() => useQuery(options, queryClient));
      return { result, unmount, reads };
    }

    it.each([
      { signals: ['track.created'] },
      { signals: ['track.updated'] },
      { signals: ['track.removed'] },
      { signals: ['connect'] },
      { signals: ['track.updated', 'track.removed'] },
    ])('accepts only a new Main read after $signals', async ({ signals }) => {
      setup();
      const { result, reads } = observeMain();
      expect(reads).toHaveLength(1);
      for (const [index, type] of signals.entries()) {
        expect(reads[index].signal.aborted).toBe(false);
        await act(async () => signal(type));
        expect(reads[index].signal.aborted).toBe(true);
        expect(reads).toHaveLength(index + 2);
      }

      await act(async () => reads[signals.length].finish(3));
      await waitFor(() => expect(result.current.data?.uncommittedFileCount).toBe(3));
      await act(async () => {
        if (signals.length > 1) reads[1].finish(1);
        reads[0].finish(null);
      });
      expect(queryClient.getQueryData(tracksQueryKeys.mainStatus('project-1'))).toMatchObject({
        uncommittedFileCount: 3,
      });
    });

    it('leaves Main closed after child selection and preserves another project’s read', async () => {
      setup();
      const main = observeMain();
      const other = observeMain('project-2');
      main.unmount();
      await act(async () => {
        signal('track.updated');
        signal('connect');
      });
      expect(main.reads).toHaveLength(1);
      expect(other.reads).toHaveLength(1);
      expect(other.reads[0].signal.aborted).toBe(false);
    });

    // Dispatching through the registry checks the topic filters and actual cache isolation.
    it.each([
      ['epics', 'created'],
      ['epics', 'updated'],
      ['epics', 'deleted'],
      ['epics', 'remote-synced'],
      ['state', 'track.created'],
      ['state', 'track.updated'],
      ['state', 'track.removed'],
      ['state', 'agent.deleted'],
    ])('refreshes only this project’s epic summary on %s/%s', async (suffix, type) => {
      setup();
      const key = tracksQueryKeys.epicSummary('project-1');
      const other = tracksQueryKeys.epicSummary('project-2');
      const list = tracksQueryKeys.list('project-1');
      const main = tracksQueryKeys.mainStatus('project-1');
      const otherMain = tracksQueryKeys.mainStatus('project-2');
      for (const queryKey of [key, other, list, main, otherMain])
        queryClient.setQueryData(queryKey, []);
      publish('project/project-2/' + suffix, type);
      publish('project/project-1/epics', 'comment.created');
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
      await act(async () => publish('project/project-1/' + suffix, type));
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(other)?.isInvalidated).toBe(false);
      expect(queryClient.getQueryState(otherMain)?.isInvalidated).toBe(false);
      expect(queryClient.getQueryState(main)?.isInvalidated).toBe(type.startsWith('track.'));
      expect(queryClient.getQueryState(list)?.isInvalidated).toBe(type.startsWith('track.'));
    });

    it('reloads the track list and the lists of the track on each socket connect', async () => {
      setup();
      // A track that was removed while the socket was down sends no event after the reconnect.
      await act(async () => signal('connect'));

      const invalidated = jest
        .mocked(queryClient.invalidateQueries)
        .mock.calls.map(([filters]) => filters?.queryKey);
      expect(invalidated).toEqual([
        [...tracksQueryKeys.list('project-1')],
        [...agentQueryKeys.project('project-1')],
        [...tracksQueryKeys.epicSummary('project-1')],
        [...teamsQueryKeys.teams('project-1')],
        [...chatQueryKeys.agentPresence('project-1')],
        [...chatQueryKeys.activeSessions('project-1')],
        [...tracksQueryKeys.mainStatus('project-1')],
      ]);
    });

    it('ignores project-state events from a different project', () => {
      setup('project-1');
      messageHandler({
        topic: 'project/project-other/state',
        type: 'agent.created',
        payload: { agentId: 'a1', agentName: 'Coder' },
        ts: '2026-01-01T00:00:00.000Z',
      });

      expect(queryClient.invalidateQueries).not.toHaveBeenCalled();
    });

    it('ignores removed chat message topics', () => {
      setup();
      messageHandler({
        topic: 'chat/thread-1',
        type: 'message.created',
        payload: { authorType: 'user', authorAgentId: null, content: 'hi' },
        ts: '2026-01-01T00:00:00.000Z',
      });

      expect(queryClient.invalidateQueries).not.toHaveBeenCalled();
    });
  });
});
