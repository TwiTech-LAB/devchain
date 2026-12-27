/**
 * Integration harness for the summary-only session transcript flow.
 *
 * Real `useSessionTranscript` (summary + WS invalidation) wired to the summary
 * chip and the paged session panel, with the network boundary mocked. The paged
 * body pipeline itself (windowed index refreshes) is covered by
 * PagedSessionMessageList.spec.tsx; this file proves the live-metrics contract.
 */
import React, { useState } from 'react';
import { render, screen, waitFor, act, fireEvent, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Socket } from 'socket.io-client';
import { useSessionTranscript, type TranscriptSummary } from '@/ui/hooks/useSessionTranscript';
import { BackendBoundary } from '@/ui/components/BackendBoundary';
import { BackendContext } from '@/ui/lib/backend-context';
import { buildApiUrl } from '@/ui/lib/api-transport';
import { TranscriptProject } from '@/ui/hooks/transcript-lifecycle';
import { useChatQueries, chatQueryKeys } from '@/ui/hooks/useChatQueries';
import { useChatSocket } from '@/ui/hooks/useChatSocket';
import { useAgentSessionMetrics } from '@/ui/hooks/useAgentSessionMetrics';
import { SessionReadSlideOver } from '@/ui/components/chat/SessionReadSlideOver';
import { useAppSocket } from '@/ui/hooks/useAppSocket';
import { fetchTranscriptIndex } from '@/ui/lib/sessions';
import type { TranscriptIndex } from '@/ui/lib/sessions';
import type { WsEnvelope } from '@/ui/lib/socket';
import type { UnifiedMetrics } from '@/modules/session-reader/dtos/unified-session.types';
import { InlineSessionSummaryChip, DEFAULT_CHIP_VISIBLE_ITEMS } from './InlineSessionSummaryChip';
import { SessionViewerPanel } from './SessionViewerPanel';
import { installLayoutMock } from './__tests__/layout-mock';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

jest.mock('@/ui/hooks/useAppSocket', () => ({
  useAppSocket: jest.fn(),
}));

jest.mock('@/ui/lib/sessions', () => ({
  ...jest.requireActual('@/ui/lib/sessions'),
  fetchTranscriptIndex: jest.fn(),
  fetchTranscriptChunks: jest.fn(),
}));

jest.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: jest.fn((options: { count: number }) => ({
    getVirtualItems: () => {
      if (options.count === 0) return [];
      return Array.from({ length: options.count }, (_, index) => ({
        index,
        start: index * 120,
        size: 120,
        key: index,
        lane: 0,
        end: 120,
      }));
    },
    getTotalSize: () => options.count * 120,
    measureElement: jest.fn(),
    isScrolling: false,
  })),
}));

jest.mock('@/ui/hooks/useAutoScrollBottom', () => ({
  useAutoScrollBottom: () => ({
    scrollContainerRef: { current: null },
    bottomRef: { current: null },
    handleScroll: jest.fn(),
  }),
}));

jest.mock('./SessionNavigationToolbar', () => ({
  SessionNavigationToolbar: () => null,
}));

const useAppSocketMock = useAppSocket as jest.MockedFunction<typeof useAppSocket>;
const fetchTranscriptIndexMock = fetchTranscriptIndex as jest.MockedFunction<
  typeof fetchTranscriptIndex
>;

const fetchMock = jest.fn<Promise<Response>, [string | URL | Request, RequestInit?]>();

function hold() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { gate, release };
}

function mockResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(JSON.stringify(body)),
    json: () => Promise.resolve(body),
    headers: new Headers(),
  } as unknown as Response;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createMockSocket(): Socket {
  return {
    connected: true,
    on: jest.fn(),
    off: jest.fn(),
    emit: jest.fn(),
  } as unknown as Socket;
}

function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
    },
  });
}

function makeMetrics(overrides: Partial<UnifiedMetrics> = {}): UnifiedMetrics {
  return {
    inputTokens: 1200,
    outputTokens: 800,
    cacheReadTokens: 300,
    cacheCreationTokens: 100,
    totalTokens: 2400,
    totalContextConsumption: 500,
    compactionCount: 0,
    phaseBreakdowns: [],
    visibleContextTokens: 50_000,
    totalContextTokens: 0,
    contextWindowTokens: 200_000,
    costUsd: 0.035,
    primaryModel: 'claude-sonnet-4-6',
    durationMs: 15_000,
    messageCount: 2,
    isOngoing: true,
    ...overrides,
  };
}

function makeSummary(overrides: Partial<TranscriptSummary> = {}): TranscriptSummary {
  return {
    sessionId: 'session-1',
    providerName: 'claude-code',
    metrics: makeMetrics(),
    messageCount: 2,
    isOngoing: true,
    ...overrides,
  };
}

function makePagedIndex(): TranscriptIndex {
  const messages = [
    {
      id: 'msg-1',
      parentId: null,
      role: 'user' as const,
      timestamp: '2026-02-24T10:00:00.000Z',
      content: [{ type: 'text' as const, text: 'Hello agent' }],
      toolCalls: [],
      toolResults: [],
      isMeta: false,
      isSidechain: false,
    },
    {
      id: 'msg-2',
      parentId: 'msg-1',
      role: 'assistant' as const,
      timestamp: '2026-02-24T10:00:05.000Z',
      content: [{ type: 'text' as const, text: 'Hello! How can I help?' }],
      model: 'claude-sonnet-4-6',
      toolCalls: [],
      toolResults: [],
      isMeta: false,
      isSidechain: false,
    },
  ];
  const chunks = [
    {
      id: 'chunk-user',
      type: 'user' as const,
      startTime: '2026-02-24T10:00:00.000Z',
      endTime: '2026-02-24T10:00:00.000Z',
      messages: [messages[0]],
      metrics: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 0,
        messageCount: 1,
        durationMs: 0,
        costUsd: 0,
      },
    },
    {
      id: 'chunk-ai',
      type: 'ai' as const,
      startTime: '2026-02-24T10:00:05.000Z',
      endTime: '2026-02-24T10:00:05.000Z',
      messages: [messages[1]],
      metrics: {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 150,
        messageCount: 1,
        durationMs: 1000,
        costUsd: 0.001,
      },
    },
  ];
  return {
    cursor: 'index-cursor',
    totals: { messageCount: messages.length, chunkCount: chunks.length },
    chunkIds: chunks.map((chunk) => chunk.id),
    latestOutputPreview: null,
    providerName: 'claude-code',
    isOngoing: true,
    pages: [
      {
        cursor: chunks[0].id,
        size: chunks.length,
        response: {
          chunks,
          nextCursor: null,
          prevCursor: null,
          totalCount: chunks.length,
        },
      },
    ],
  };
}

/** The paged index with a fallback-rendered assistant message that holds long blocks. */
function makeFallbackIndex(): TranscriptIndex {
  const index = makePagedIndex();
  const [userChunk, aiChunk] = index.pages![0].response.chunks;
  userChunk.messages[0] = {
    ...userChunk.messages[0],
    content: [{ type: 'text' as const, text: 'U'.repeat(500) + ' USER-END' }],
  };
  aiChunk.messages[0] = {
    ...aiChunk.messages[0],
    content: [
      { type: 'thinking' as const, thinking: 'T'.repeat(400) + ' THINKING-END' },
      { type: 'text' as const, text: 'Done.' },
    ],
    toolCalls: [
      {
        id: 'tc-fallback',
        name: 'Write',
        input: { data: 'I'.repeat(300), tail: 'INPUT-END' },
        isTask: false,
      },
    ],
    toolResults: [
      {
        toolCallId: 'tc-fallback',
        content: 'R'.repeat(200),
        isError: false,
        isTruncated: true,
        fullLength: 4096,
      },
    ],
  } as (typeof aiChunk.messages)[number];
  return index;
}

/** Extract the WS message handler passed to useAppSocket */
function captureWsHandler(): (envelope: WsEnvelope) => void {
  const handlers = useAppSocketMock.mock.calls[0]?.[0];
  if (!handlers?.message) throw new Error('useAppSocket not called or no message handler');
  return handlers.message as (envelope: WsEnvelope) => void;
}

// ---------------------------------------------------------------------------
// Integration harness — uses real useSessionTranscript + real components
// ---------------------------------------------------------------------------

function IntegrationHarness({ sessionId }: { sessionId: string | null }) {
  const { metrics, isLive } = useSessionTranscript(sessionId);
  const [activeTab, setActiveTab] = useState<'terminal' | 'session'>('session');

  return (
    <div>
      {/* Chip */}
      {metrics && (
        <InlineSessionSummaryChip
          metrics={metrics}
          visibleItems={DEFAULT_CHIP_VISIBLE_ITEMS}
          activeTab={activeTab}
          onSwitchToSession={() => setActiveTab('session')}
        />
      )}

      {/* Tab switch controls */}
      <button data-testid="switch-terminal" onClick={() => setActiveTab('terminal')}>
        Terminal
      </button>
      <button data-testid="switch-session" onClick={() => setActiveTab('session')}>
        Session
      </button>
      <span data-testid="active-tab">{activeTab}</span>

      {/* Panel (only visible on session tab) */}
      {activeTab === 'session' && (
        <SessionViewerPanel sessionId={sessionId} metrics={metrics} isLive={isLive} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Session Reader Integration', () => {
  let queryClient: QueryClient;

  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    queryClient = createQueryClient();
    useAppSocketMock.mockReturnValue(createMockSocket());
    fetchTranscriptIndexMock.mockResolvedValue(makePagedIndex());
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    queryClient.clear();
    global.fetch = originalFetch;
  });

  function setupSummary(summary: TranscriptSummary) {
    fetchMock.mockImplementation((url) => {
      const urlStr = String(url);
      if (urlStr.includes('/transcript/summary')) {
        return Promise.resolve(mockResponse(summary));
      }
      return Promise.reject(new Error(`Unexpected fetch URL: ${urlStr}`));
    });
  }

  function renderHarness(sessionId: string | null = 'session-1') {
    return render(
      <QueryClientProvider client={queryClient}>
        <IntegrationHarness sessionId={sessionId} />
      </QueryClientProvider>,
    );
  }

  // Only the mounted hooks exercise identical Query data, pooled socket callbacks and both owners together.
  describe('same-session restoration', () => {
    const projectId = 'project';
    const id = 'session-1';
    const background = 'session-2';
    const entries = [
      { agentId: 'first', sessionId: id },
      { agentId: 'second', sessionId: background },
    ];
    const presence = chatQueryKeys.agentPresence(projectId);
    const sessions = chatQueryKeys.activeSessions(projectId);
    const subscriptions = new Set<Parameters<typeof useAppSocket>[0]>();
    let revision: number;
    let active: boolean;
    let online: boolean;
    let summaries: string[];
    let windows: number;
    let probes: number;

    function LiveViews() {
      const lifecycle = useChatQueries({ projectId });
      useChatSocket({ projectId });
      const running = lifecycle.isSessionRunning(id);
      const selected = useSessionTranscript(id, { isSessionRunning: running });
      const metrics = useAgentSessionMetrics(
        entries.filter((entry) => lifecycle.agentPresence[entry.agentId]?.online),
      );
      return (
        <>
          <output data-testid="sidebar">{metrics.get('second')?.totalContextTokens}</output>
          <SessionViewerPanel sessionId={id} metrics={selected.metrics} isLive={selected.isLive} />
          <SessionReadSlideOver
            sessionId={id}
            isSessionRunning={running}
            onClose={() => undefined}
          />
        </>
      );
    }
    function mount() {
      return render(
        <QueryClientProvider client={queryClient}>
          <TranscriptProject.Provider value={projectId}>
            <LiveViews />
          </TranscriptProject.Provider>
        </QueryClientProvider>,
      );
    }
    function emit(type: string, session = id) {
      for (const handlers of subscriptions)
        handlers.message?.({
          topic: 'session/' + session + '/transcript',
          type,
          ts: '',
          payload: { sessionId: session },
        });
    }
    async function advance(ms: number) {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(ms);
      });
    }
    async function poll(key: readonly string[]) {
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: key, exact: true });
      });
      await advance(5);
    }
    function checkViews(version: number) {
      expect(screen.getAllByText('revision ' + version)).toHaveLength(2);
      const headers = screen.getAllByTestId('metrics-total-tokens');
      expect(headers).toHaveLength(2);
      for (const header of headers) expect(header).toHaveTextContent(version + '.0k');
    }
    beforeEach(() => {
      jest.useFakeTimers();
      revision = 1;
      active = online = true;
      summaries = [];
      windows = probes = 0;
      const socket = createMockSocket();
      useAppSocketMock.mockImplementation(function useTestSocket(handlers) {
        React.useEffect(() => {
          subscriptions.add(handlers);
          return () => {
            subscriptions.delete(handlers);
          };
        }, [handlers]);
        return socket;
      });
      fetchMock.mockImplementation(async (url) => {
        const path = String(url).split('?')[0];
        if (path === '/api/agents')
          return mockResponse({
            items: entries.map(({ agentId }) => ({ id: agentId, name: agentId })),
          });
        if (path === '/api/sessions/agents/presence')
          return mockResponse(
            online
              ? {
                  first: { online: true, sessionId: id },
                  second: { online: true, sessionId: background },
                }
              : {},
          );
        if (path === '/api/sessions')
          return mockResponse(
            active
              ? [
                  { id, status: 'running' },
                  { id: background, status: 'running' },
                ]
              : [],
          );
        if (path.endsWith('/transcript/summary')) {
          const sessionId = path.split('/')[3];
          summaries.push(sessionId);
          const version = revision;
          await new Promise((resolve) => setTimeout(resolve, 40));
          return mockResponse(
            makeSummary({
              sessionId,
              isOngoing: false,
              metrics: makeMetrics({
                totalTokens: version * 1000,
                totalContextTokens: version * 10000,
              }),
            }),
          );
        }
        return mockResponse({ items: [] });
      });
      fetchTranscriptIndexMock.mockImplementation(async (_id, _fetch, options) => {
        const index = makePagedIndex();
        index.cursor = String(revision);
        index.isOngoing = false;
        if (options?.pageSize) {
          windows++;
          index.pages![0].response.chunks[0].messages[0].content = [
            { type: 'text', text: 'revision ' + revision },
          ];
        } else {
          probes++;
          delete index.pages;
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
        return index;
      });
    });
    afterEach(() => {
      subscriptions.clear();
      jest.useRealTimers();
    });

    it('rearms both panels and sidebar-only metrics after reconnect without discovery or a running edge', async () => {
      mount();
      await advance(5);
      await advance(600);
      checkViews(1);
      const prior = queryClient.getQueryData(sessions);
      revision = 2;
      emit('ended');
      emit('ended', background);
      await advance(125);
      checkViews(2);
      summaries = [];
      revision = 3;
      await act(async () => {
        for (const handlers of subscriptions) handlers.connect?.();
      });
      await advance(150);
      expect(queryClient.getQueryData(sessions)).toBe(prior);
      checkViews(3);
      expect(summaries.sort()).toEqual([id, background]);
      expect(windows).toBe(3);
      revision = 4;
      emit('updated');
      emit('updated', background);
      await advance(1900);
      checkViews(4);
      expect(screen.getByTestId('sidebar')).toHaveTextContent('40000');
      revision = 5;
      await advance(4200);
      checkViews(5);
      const current = windows;
      const checks = probes;
      await advance(5000);
      expect(probes).toBe(checks + 1);
      expect(windows).toBe(current);
      await advance(90000);
      expect(screen.getByTestId('sidebar')).toHaveTextContent('50000');
    });

    it('does not wake a stopped session for a reconnect, cached data, another project or a late update', async () => {
      const view = mount();
      await advance(5);
      await advance(600);
      revision = 2;
      for (const entry of entries) emit('ended', entry.sessionId);
      await advance(125);
      checkViews(2);
      const finalReads = fetchTranscriptIndexMock.mock.calls.length;
      summaries = [];
      active = online = false;
      await act(async () => {
        for (const handlers of subscriptions) handlers.connect?.();
      });
      await advance(50);
      emit('updated');
      await act(async () => {
        queryClient.setQueryData(sessions, [{ id, status: 'running' }]);
        await queryClient.fetchQuery({
          queryKey: chatQueryKeys.activeSessions('elsewhere'),
          queryFn: async () => [{ id, status: 'running' }],
        });
        await queryClient.fetchQuery({
          queryKey: sessions,
          queryFn: async () => [{ id: 'other', status: 'running' }],
        });
        await queryClient.fetchQuery({
          queryKey: presence,
          queryFn: async () => ({ first: { sessionId: id, online: false } }),
        });
      });
      await advance(91000);
      expect(summaries).toEqual([]);
      expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(finalReads);
      view.unmount();
      await queryClient.fetchQuery({
        queryKey: sessions,
        queryFn: async () => [{ id, status: 'running' }],
      });
      await advance(12000);
      expect(summaries).toEqual([]);
      expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(finalReads);
    });

    it('supersedes stalled final reads and ignores their completion during the restored reads', async () => {
      mount();
      await advance(5);
      await advance(600);
      const { gate, release } = hold();
      let oldSignal: AbortSignal | null | undefined;
      fetchMock.mockImplementationOnce(async (_url, init) => {
        oldSignal = init?.signal;
        await gate;
        return mockResponse(makeSummary({ metrics: makeMetrics({ totalTokens: 2000 }) }));
      });
      fetchTranscriptIndexMock.mockImplementationOnce(async () => {
        await gate;
        return { ...makePagedIndex(), cursor: '2' };
      });
      emit('ended');
      await advance(5);
      const finalSignal = fetchTranscriptIndexMock.mock.calls.at(-1)![2]!.signal!;
      expect(oldSignal?.aborted).toBe(false);
      revision = 3;
      await poll(sessions);
      expect(finalSignal.aborted).toBe(true);
      expect(oldSignal?.aborted).toBe(true);
      const currentSignal = fetchTranscriptIndexMock.mock.calls.at(-1)![2]!.signal!;
      await act(async () => release());
      expect(currentSignal.aborted).toBe(false);
      await advance(100);
      checkViews(3);
      revision = 4;
      emit('updated');
      await advance(1300);
      checkViews(4);
      expect(windows).toBe(3);
    });

    it('clears stopped retries on a silent restore, restarts the watchdog and resets the next backoff', async () => {
      mount();
      await advance(5);
      await advance(600);
      const fail = () => {
        fetchTranscriptIndexMock.mockRejectedValueOnce(new Error('offline'));
        fetchMock.mockResolvedValueOnce(mockResponse({}, 503));
      };
      fail();
      emit('ended');
      await advance(5);
      fail();
      await advance(1000);
      checkViews(1);
      const attempts = fetchTranscriptIndexMock.mock.calls.length;
      revision = 3;
      summaries = [];
      await poll(presence);
      await advance(2000);
      checkViews(3);
      expect(summaries).toEqual([id]);
      expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(attempts + 2);
      revision = 4;
      await advance(3200);
      checkViews(4);
      revision = 5;
      fail();
      emit('ended');
      await advance(999);
      checkViews(4);
      await advance(100);
      checkViews(5);
    });
    it('restarts a sidebar-only session on a fresh lifecycle result without waking unrelated sessions or loading bodies', async () => {
      function Sidebar() {
        useChatQueries({ projectId });
        const metrics = useAgentSessionMetrics(entries);
        return <output>{metrics.get('second')?.totalContextTokens}</output>;
      }
      render(
        <QueryClientProvider client={queryClient}>
          <TranscriptProject.Provider value={projectId}>
            <Sidebar />
          </TranscriptProject.Provider>
        </QueryClientProvider>,
      );
      await advance(5);
      await advance(600);
      revision = 2;
      emit('ended', background);
      await advance(50);
      expect(screen.getByRole('status')).toHaveTextContent('20000');
      revision = 3;
      summaries = [];
      await poll(presence);
      await poll(sessions);
      await advance(115);
      expect(summaries).toEqual([background]);
      expect(screen.getByRole('status')).toHaveTextContent('30000');
      revision = 4;
      emit('updated', background);
      await advance(1374);
      expect(summaries).toHaveLength(1);
      await advance(50);
      expect(summaries).toEqual([background, background]);
      expect(screen.getByRole('status')).toHaveTextContent('40000');
      expect(fetchTranscriptIndexMock).not.toHaveBeenCalled();
    });

    it('ignores a retired backend’s late lifecycle result and cleans up ended owners', async () => {
      function tree(backend: string) {
        return (
          <BackendContext.Provider
            value={{
              activeBackend: backend,
              apiFetch: global.fetch,
              ready: true,
              activeRemote: null,
              bindings: new Map(),
              bindingsError: null,
              retry: jest.fn(),
              buildApiUrl,
            }}
          >
            <QueryClientProvider client={queryClient}>
              <BackendBoundary>
                <TranscriptProject.Provider value={projectId}>
                  <LiveViews />
                </TranscriptProject.Provider>
              </BackendBoundary>
            </QueryClientProvider>
          </BackendContext.Provider>
        );
      }
      const view = render(tree('home'));
      await advance(5);
      await advance(600);
      emit('ended');
      await advance(125);
      const { gate, release } = hold();
      const previous = queryClient.fetchQuery({
        queryKey: sessions,
        queryFn: async () => {
          await gate;
          return [{ id, status: 'running' }];
        },
      });
      revision = 3;
      view.rerender(tree('remote'));
      await advance(5);
      await advance(600);
      checkViews(3);
      emit('ended');
      await advance(125);
      const reads = fetchTranscriptIndexMock.mock.calls.length;
      summaries = [];
      await act(async () => {
        release();
        await previous;
      });
      emit('updated');
      await advance(5500);
      expect(summaries).toEqual([]);
      expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(reads);
      view.unmount();
    });

    it('allows discovery after end and reconciles a later explicit stop and restart', async () => {
      mount();
      await advance(5);
      await advance(600);
      emit('ended');
      await advance(100);
      revision = 2;
      emit('discovered');
      await advance(100);
      checkViews(2);
      active = online = false;
      await poll(sessions);
      await poll(presence);
      await advance(150);
      revision = 3;
      active = true;
      await poll(sessions);
      await advance(100);
      checkViews(3);
      revision = 4;
      emit('updated');
      await advance(1200);
      checkViews(4);
    });

    it.each(['presence', 'sessions'])(
      'rejects pre-end %s and a fresh negative then recovers from that source alone',
      async (source) => {
        const view = mount();
        await advance(5);
        await advance(600);
        const oldKey = source === 'presence' ? presence : sessions;
        const other = source === 'presence' ? sessions : presence;
        const { gate, release } = hold();
        const original = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementationOnce(async (...args) => {
          const result = await original(...args);
          await gate;
          return result;
        });
        const stale = queryClient.invalidateQueries({ queryKey: oldKey });
        revision = 2;
        emit('ended');
        await advance(125);
        checkViews(2);
        active = online = false;
        await poll(other);
        await act(async () => {
          release();
          await stale;
        });
        const finalReads = fetchTranscriptIndexMock.mock.calls.length;
        summaries = [];
        emit('updated');
        await advance(5500);
        expect(summaries).toEqual([]);
        expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(finalReads);
        revision = 3;
        active = source === 'sessions';
        online = !active;
        await poll(oldKey);
        await advance(150);
        checkViews(3);
        await poll(oldKey);
        await advance(100);
        expect(summaries).toEqual([id]);
        expect(windows).toBe(3);
        revision = 4;
        await advance(5100);
        checkViews(4);
        view.unmount();
        const last = fetchTranscriptIndexMock.mock.calls.length;
        await advance(10000);
        expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(last);
      },
    );
  });
  // -------------------------------------------------------------------------
  // Full data flow: hook → chip + panel
  // -------------------------------------------------------------------------

  it('loads summary metrics and renders chip + paged panel', async () => {
    setupSummary(makeSummary());

    renderHarness();

    // Panel shows messages through the paged pipeline
    await waitFor(() => {
      expect(screen.getByText('Hello agent')).toBeInTheDocument();
    });
    expect(screen.getByText('Hello! How can I help?')).toBeInTheDocument();
    expect(screen.getByTestId('session-viewer-panel-paged')).toBeInTheDocument();

    // Metrics header in panel
    expect(screen.getByTestId('session-metrics-header')).toBeInTheDocument();

    // Chip shows metrics
    const chip = screen.getByRole('button', { name: /tokens/i });
    expect(chip).toHaveTextContent('2.4k');
    expect(chip).toHaveTextContent('$0.04');
  });

  it('shows sub-agent totals and the partial label in the chip and the Session view', async () => {
    setupSummary(
      makeSummary({
        metrics: makeMetrics({
          totalTokens: 3400,
          nativeChildren: {
            count: 3,
            state: 'partial',
            limitations: ['child_unreadable'],
            models: [
              {
                model: 'claude-haiku-4-5',
                input: 900,
                output: 100,
                cacheRead: 0,
                cacheWrite: 0,
                costUsd: 0.002,
              },
            ],
          },
        }),
      }),
    );
    renderHarness();
    const header = await screen.findByTestId('session-metrics-header');
    expect(within(header).getByTestId('metrics-total-tokens')).toHaveTextContent('3.4k');
    expect(within(header).getByTestId('native-children-hint')).toHaveTextContent(
      'incl. 3 sub-agentspartial',
    );
    expect(within(header).getByTestId('metrics-model')).toHaveTextContent('claude-sonnet-4-6');
    const chip = screen.getByRole('button', { name: /incl\. 3 sub-agents, partial/ });
    expect(chip).toHaveTextContent('3.4k');
  });

  it('fallback renderer: each long block has one toggle that reveals the full text', async () => {
    const layout = installLayoutMock();
    try {
      fetchTranscriptIndexMock.mockResolvedValue(makeFallbackIndex());
      fetchMock.mockImplementation((url) => {
        const urlStr = String(url);
        if (urlStr.includes('/transcript/summary')) {
          return Promise.resolve(mockResponse(makeSummary()));
        }
        if (urlStr.includes('/transcript/tool-result/tc-fallback')) {
          return Promise.resolve(
            mockResponse({
              sessionId: 'session-1',
              toolCallId: 'tc-fallback',
              content: 'R'.repeat(200) + ' RESULT-SENTINEL-PAST-PREFIX',
              isError: false,
              fullLength: 4096,
            }),
          );
        }
        return Promise.reject(new Error(`Unexpected fetch URL: ${urlStr}`));
      });

      renderHarness();

      const userCard = await screen.findByTestId('user-message-card');
      fireEvent.click(within(userCard).getByRole('button', { name: 'Show full' }));
      expect(within(userCard).getByRole('button', { name: 'Show less' })).toBeInTheDocument();

      fireEvent.click(screen.getByText('Thinking'));
      const thinking = screen.getByTestId('fallback-thinking');
      fireEvent.click(within(thinking).getByRole('button', { name: 'Show full' }));
      expect(within(thinking).getByRole('button', { name: 'Show less' })).toBeInTheDocument();

      fireEvent.click(screen.getByText('Write'));
      const input = screen.getByTestId('fallback-tool-input');
      expect(input).not.toHaveTextContent('INPUT-END');
      fireEvent.click(within(input).getByRole('button', { name: 'Show full' }));
      expect(input).toHaveTextContent('INPUT-END');

      const result = screen.getByTestId('fallback-tool-result');
      expect(within(result).getAllByRole('button')).toHaveLength(1);
      fireEvent.click(within(result).getByRole('button', { name: /^Show full result/ }));
      expect(await within(result).findByText(/RESULT-SENTINEL-PAST-PREFIX/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Show full result/ })).not.toBeInTheDocument();
    } finally {
      layout.restore();
    }
  });

  // -------------------------------------------------------------------------
  // Live update via WebSocket
  // -------------------------------------------------------------------------

  it('updates the summary chip when a WS "updated" event triggers a summary re-fetch', async () => {
    setupSummary(makeSummary());

    renderHarness();

    await waitFor(() => {
      expect(screen.getByText('Hello agent')).toBeInTheDocument();
    });

    const updatedSummary = makeSummary({
      metrics: makeMetrics({ totalTokens: 5000, costUsd: 0.07, messageCount: 3 }),
      messageCount: 3,
    });
    setupSummary(updatedSummary);

    // Simulate WS event
    const handler = captureWsHandler();
    act(() => {
      handler({
        topic: 'session/session-1/transcript',
        type: 'updated',
        payload: { sessionId: 'session-1', newMessageCount: 3, metrics: {} },
        ts: new Date().toISOString(),
      });
    });

    // Chip should reflect updated metrics
    await waitFor(() => {
      const chip = screen.getByRole('button', { name: /tokens/i });
      expect(chip).toHaveTextContent('5.0k');
      expect(chip).toHaveTextContent('$0.07');
    });
  });

  // -------------------------------------------------------------------------
  // Live indicator
  // -------------------------------------------------------------------------

  it('shows live indicator for ongoing sessions', async () => {
    setupSummary(makeSummary({ isOngoing: true }));

    renderHarness();

    // Live indicator visible
    await waitFor(() => {
      expect(screen.getByTestId('metrics-live')).toHaveTextContent('Live');
    });

    // Chip should have pulsing dot
    const chip = screen.getByRole('button', { name: /ongoing/i });
    expect(chip.querySelector('span.animate-activity-pulse')).toBeTruthy();
  });

  // -------------------------------------------------------------------------
  // Tab switching
  // -------------------------------------------------------------------------

  it('hides panel when switching to terminal tab and restores on session tab', async () => {
    setupSummary(makeSummary());

    renderHarness();

    await waitFor(() => {
      expect(screen.getByText('Hello agent')).toBeInTheDocument();
    });

    // Panel visible on session tab
    expect(screen.getByTestId('session-viewer-panel-paged')).toBeInTheDocument();

    // Switch to terminal tab
    fireEvent.click(screen.getByTestId('switch-terminal'));
    expect(screen.getByTestId('active-tab')).toHaveTextContent('terminal');

    // Panel should be hidden (not rendered)
    expect(screen.queryByTestId('session-viewer-panel-paged')).not.toBeInTheDocument();

    const mountedReads = fetchTranscriptIndexMock.mock.calls.length;
    await act(async () => {
      captureWsHandler()({
        topic: 'session/session-1/transcript',
        type: 'ended',
        ts: '',
        payload: {},
      });
    });
    expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(mountedReads);

    // Switch back to session tab
    fireEvent.click(screen.getByTestId('switch-session'));
    expect(screen.getByTestId('active-tab')).toHaveTextContent('session');

    expect(await screen.findByText('Hello agent')).toBeInTheDocument();
    expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(mountedReads + 1);
  });

  it('chip click switches from terminal to session tab', async () => {
    setupSummary(makeSummary());

    renderHarness();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /tokens/i })).toBeInTheDocument();
    });

    // Switch to terminal tab first
    fireEvent.click(screen.getByTestId('switch-terminal'));
    expect(screen.getByTestId('active-tab')).toHaveTextContent('terminal');

    // Click chip to switch back to session
    fireEvent.click(screen.getByRole('button', { name: /tokens/i }));
    expect(screen.getByTestId('active-tab')).toHaveTextContent('session');
  });

  // -------------------------------------------------------------------------
  // Summary failure (non-fatal — panel keeps its own paged data)
  // -------------------------------------------------------------------------

  it('hides the chip but keeps the paged panel working when the summary fetch fails', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(mockResponse({ message: 'Server error' }, 500)),
    );

    renderHarness();

    await waitFor(() => {
      expect(screen.getByText('Hello agent')).toBeInTheDocument();
    });

    expect(screen.queryByRole('button', { name: /tokens/i })).not.toBeInTheDocument();
    expect(screen.getByTestId('session-viewer-panel-paged')).toBeInTheDocument();
  });

  // -------------------------------------------------------------------------
  // Null session (disabled)
  // -------------------------------------------------------------------------

  it('shows empty state when sessionId is null', () => {
    renderHarness(null);

    expect(screen.getByTestId('session-viewer-empty')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /tokens/i })).not.toBeInTheDocument();
  });
});
