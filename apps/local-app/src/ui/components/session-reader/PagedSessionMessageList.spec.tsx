// Mounting the real list against a controlled viewport and HTTP boundary exercises
// reader lifetimes, cache writes and row identity together without browser layout.
import React from 'react';
import { render, act, waitFor, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  PagedSessionMessageList,
  type ChunkRendererProps,
  buildRetainedChunkIds,
  createReaderResizeHolds,
  pruneChunkMap,
  shouldAdjustScrollOnRowResize,
} from './PagedSessionMessageList';
import { transcriptQueryKeys } from '@/ui/hooks/useSessionTranscript';
import type { SerializedChunk } from '@/ui/hooks/useSessionTranscript';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useAmbientBackend } from '@/ui/hooks/useFetchFactory';
import { useAppSocket } from '@/ui/hooks/useAppSocket';
import type { WsEnvelope } from '@/ui/lib/socket';
import type { TranscriptIndex, TranscriptIndexRequest } from '@/ui/lib/sessions';
import { fetchTranscriptChunks, fetchTranscriptIndex } from '@/ui/lib/sessions';

let mockVirtualStart = 0;
let mockVirtualEnd = 2;
let mockVirtualizerScrolling = false;

jest.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: jest.fn(
    (options: { count: number; getScrollElement: () => HTMLElement | null }) => ({
      getVirtualItems: () => {
        if (options.count === 0) return [];
        const viewport = options.getScrollElement()?.dataset;
        const offset = Number(viewport?.offset ?? 0);
        const start = Math.min(offset + mockVirtualStart, options.count - 1);
        const end = Math.min(Number(viewport?.last ?? offset + mockVirtualEnd), options.count - 1);
        return Array.from({ length: Math.max(0, end - start + 1) }, (_, offset) => {
          const index = start + offset;
          return { index, start: index * 120, size: 120, key: index, lane: 0, end: 120 };
        });
      },
      getTotalSize: () => options.count * 120,
      measureElement: jest.fn(),
      get isScrolling() {
        return mockVirtualizerScrolling;
      },
    }),
  ),
}));

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

jest.mock('@/ui/hooks/useFetchFactory', () => ({
  ...jest.requireActual('@/ui/hooks/useFetchFactory'),
  useAmbientBackend: jest.fn(() => 'home'),
}));

jest.mock('@/ui/hooks/useAppSocket', () => ({
  useAppSocket: jest.fn(),
}));

jest.mock('@/ui/lib/sessions', () => ({
  ...jest.requireActual('@/ui/lib/sessions'),
  fetchTranscriptIndex: jest.fn(),
  fetchTranscriptChunks: jest.fn(),
}));

jest.mock('@/ui/hooks/useAutoScrollBottom', () => ({
  BOTTOM_THRESHOLD: 48,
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
const fetchTranscriptChunksMock = fetchTranscriptChunks as jest.MockedFunction<
  typeof fetchTranscriptChunks
>;
const fetchTranscriptIndexMock = fetchTranscriptIndex as jest.MockedFunction<
  typeof fetchTranscriptIndex
>;

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

function captureWsHandler(): (envelope: WsEnvelope) => void {
  const lastCall = useAppSocketMock.mock.calls[useAppSocketMock.mock.calls.length - 1];
  const handlers = lastCall?.[0];
  if (!handlers?.message) throw new Error('useAppSocket not called or no message handler');
  return handlers.message as (envelope: WsEnvelope) => void;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity },
    },
  });
}

function makeIndex(overrides: Partial<TranscriptIndex> = {}): TranscriptIndex {
  return {
    cursor: 'index-cursor',
    totals: { messageCount: 3, chunkCount: 3 },
    chunkIds: ['chunk-0', 'chunk-1', 'chunk-2'],
    latestOutputPreview: null,
    providerName: 'claude',
    isOngoing: true,
    ...overrides,
  };
}

function combinedIndex(index = makeIndex(), generation = 'combined'): TranscriptIndex {
  return {
    ...index,
    pages: index.chunkIds.length
      ? [
          {
            cursor: index.chunkIds[0],
            size: index.chunkIds.length,
            response: {
              chunks: index.chunkIds.map((id) => makeChunk(id, generation)),
              nextCursor: null,
              prevCursor: null,
              totalCount: index.chunkIds.length,
            },
          },
        ]
      : [],
  };
}

function windowIndex(cursor: string, start: number, count = 100, end = start + 9): TranscriptIndex {
  const chunkIds = Array.from({ length: count }, (_, i) => `chunk-${i}`);
  const pages = [];
  for (let i = start; i <= end; i += 10) {
    pages.push({
      cursor: chunkIds[i],
      size: 10,
      response: {
        chunks: chunkIds.slice(i, i + 10).map((id) => makeChunk(id, cursor)),
        nextCursor: chunkIds[i + 10] ?? null,
        prevCursor: chunkIds[i - 1] ?? null,
        totalCount: count,
      },
    });
  }
  return makeIndex({ cursor, chunkIds, totals: { messageCount: count, chunkCount: count }, pages });
}

// Match projectIndexPages padding, page alignment and the separate live tail.
function alignedIndex(cursor: string, request: TranscriptIndexRequest, count = 180) {
  const { firstVirtualIndex = 0, lastVirtualIndex = 19, live } = request;
  const start = Math.max(0, Math.floor(firstVirtualIndex / 10) * 10 - 10);
  const end = Math.min(count - 1, lastVirtualIndex + 10);
  const index = windowIndex(cursor, start, count, end);
  if (live && end < count - 10) {
    index.pages!.push(...windowIndex(cursor, count - 10, count).pages!);
  }
  return index;
}

function requireCanonicalRefresh(sessionId = 'session-1') {
  captureWsHandler()({
    topic: `session/${sessionId}/transcript`,
    type: 'updated',
    ts: new Date().toISOString(),
    payload: { kind: 'full-refetch-required', sessionId, sourceChangeKind: 'file-replacement' },
  });
}

function makeChunk(id: string, generation = id): SerializedChunk {
  return {
    id,
    type: 'user',
    startTime: '2026-01-01T10:00:00.000Z',
    endTime: '2026-01-01T10:00:00.000Z',
    messages: [],
    metrics: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 0,
      messageCount: 0,
      durationMs: 0,
      costUsd: 0,
    },
    generation,
  } as SerializedChunk & { generation: string };
}

const DummyChunkRenderer = ({ chunk }: { chunk: SerializedChunk }) => (
  <div
    data-testid="chunk"
    data-chunk-id={chunk.id}
    data-generation={(chunk as SerializedChunk & { generation?: string }).generation}
  />
);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function pagedListElement(client: QueryClient, sessionId: string, isLive: boolean) {
  return (
    <QueryClientProvider client={client}>
      <PagedSessionMessageList
        sessionId={sessionId}
        isLive={isLive}
        ChunkRenderer={DummyChunkRenderer}
      />
    </QueryClientProvider>
  );
}

function renderPagedList(queryClient: QueryClient, sessionId = 'session-1') {
  return render(pagedListElement(queryClient, sessionId, true));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

async function advance(ms: number) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

describe('shared transcript windows', () => {
  let queryClient: QueryClient;
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    jest.mocked(useAmbientBackend).mockReturnValue('home');
    mockVirtualStart = 0;
    mockVirtualEnd = 2;
    mockVirtualizerScrolling = false;
    fetchTranscriptIndexMock.mockReset().mockResolvedValue(combinedIndex());
    queryClient = createQueryClient();
  });

  afterEach(() => queryClient.clear());

  it('uses the remaining interval for legacy deltas and shows the last notice within two seconds of quiet', async () => {
    let revision = 0;
    const starts: number[] = [];
    const start = Date.now();
    fetchTranscriptIndexMock.mockImplementation(async () => {
      starts.push(Date.now() - start);
      const response = combinedIndex(makeIndex({ cursor: String(revision) }), String(revision));
      await new Promise((resolve) => setTimeout(resolve, 40));
      return response;
    });
    const view = renderPagedList(queryClient);
    await advance(40);
    const handler = captureWsHandler();
    for (let i = 1; i <= 25; i++) {
      await advance(65);
      revision = i;
      act(() =>
        handler({
          topic: 'session/session-1/transcript',
          type: 'updated',
          ts: '',
          payload: {
            kind: 'delta',
            sessionId: 'session-1',
            newChunkIds: ['chunk-0'],
            replaceFromChunkIndex: 0,
            totalChunkCount: 1,
            metrics: { messageCount: 1 },
            deltaChunks: [makeChunk('chunk-0', 'untrusted')],
          },
        }),
      );
      expect(view.container.querySelector('[data-generation="untrusted"]')).toBeNull();
    }
    await advance(1999 - (Date.now() - start));
    expect(starts).toEqual([0, 1000]);
    await advance(41);
    expect(starts).toEqual([0, 1000, 2000]);
    expect(view.container.querySelectorAll('[data-generation="25"]')).toHaveLength(3);
    await advance(2000);
    expect(starts).toHaveLength(3);
  });

  it('loads index and initial bodies with one combined request and keeps the index cache body-free', async () => {
    const view = renderPagedList(queryClient);
    await waitFor(() =>
      expect(view.container.querySelectorAll('[data-generation="combined"]')).toHaveLength(3),
    );
    expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(1);
    expect(fetchTranscriptIndexMock).toHaveBeenCalledWith('session-1', expect.any(Function), {
      pageSize: 10,
      live: true,
      signal: expect.any(AbortSignal),
    });
    expect(fetchTranscriptChunksMock).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(transcriptQueryKeys.index('session-1'))).not.toHaveProperty(
      'pages',
    );
    expect(
      queryClient.getQueryData(transcriptQueryKeys.chunkPage('session-1', 'chunk-0', 3)),
    ).toMatchObject({ totalCount: 3 });
  });

  it('coalesces events during initial loading without cancelling the coherent response', async () => {
    const initial = deferred<TranscriptIndex>();
    const followup = deferred<TranscriptIndex>();
    fetchTranscriptIndexMock
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(followup.promise);
    const view = renderPagedList(queryClient);
    await advance(0);
    act(() => {
      requireCanonicalRefresh();
      requireCanonicalRefresh();
    });
    await advance(1500);
    expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      initial.resolve(combinedIndex(makeIndex(), 'initial'));
    });
    expect(view.container.querySelectorAll('[data-generation="initial"]')).toHaveLength(3);
    expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(2);
    await act(async () => followup.resolve(combinedIndex(makeIndex(), 'updated')));
    await advance(1000);
    expect(view.container.querySelectorAll('[data-generation="updated"]')).toHaveLength(3);
    expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(2);
    expect(fetchTranscriptChunksMock).not.toHaveBeenCalled();
    view.unmount();
  });

  it('aborts a disposed request and ignores its late response', async () => {
    const response = deferred<TranscriptIndex>();
    fetchTranscriptIndexMock.mockReturnValueOnce(response.promise);
    const view = renderPagedList(queryClient);
    await waitFor(() => expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(1));
    const signal = fetchTranscriptIndexMock.mock.calls[0][2]!.signal!;
    view.unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => {
      response.resolve(combinedIndex());
    });
    expect(
      queryClient.getQueryData(transcriptQueryKeys.chunkPage('session-1', 'chunk-0', 3)),
    ).toBeUndefined();
    expect(queryClient.getQueryData(transcriptQueryKeys.index('session-1'))).toBeUndefined();
  });

  it('ignores an old-session response after switching sessions', async () => {
    const old = deferred<TranscriptIndex>();
    fetchTranscriptIndexMock
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(combinedIndex(makeIndex(), 'new-session'));
    const view = renderPagedList(queryClient);
    await waitFor(() => expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(1));
    const signal = fetchTranscriptIndexMock.mock.calls[0][2]!.signal!;
    view.rerender(pagedListElement(queryClient, 'session-2', true));
    await waitFor(() =>
      expect(view.container.querySelectorAll('[data-generation="new-session"]')).toHaveLength(3),
    );
    await act(async () => {
      old.resolve(combinedIndex(makeIndex(), 'old-session'));
    });
    expect(signal.aborted).toBe(true);
    expect(view.container.querySelectorAll('[data-generation="old-session"]')).toHaveLength(0);
    expect(queryClient.getQueryData(transcriptQueryKeys.index('session-1'))).toBeUndefined();
    expect(queryClient.getQueryData(transcriptQueryKeys.index('session-2'))).not.toHaveProperty(
      'pages',
    );
  });
  it('ignores a late unversioned page and replaces the index and growing viewport together', async () => {
    const view = renderPagedList(queryClient);
    await advance(0);
    const late = deferred<import('@/ui/lib/sessions').SerializedChunkedResponse>();
    const key = transcriptQueryKeys.chunkPage('session-1', 'chunk-0', 3);
    const obsolete = queryClient
      .fetchQuery({ queryKey: key, queryFn: () => late.promise })
      .catch(() => undefined);
    mockVirtualEnd = 3;
    const updated = makeIndex({
      cursor: 'next',
      totals: { messageCount: 4, chunkCount: 4 },
      chunkIds: ['chunk-0', 'chunk-1', 'chunk-2', 'chunk-3'],
    });
    fetchTranscriptIndexMock.mockResolvedValueOnce(combinedIndex(updated, 'next'));
    act(() => requireCanonicalRefresh());
    await advance(1000);
    await act(async () => {
      late.resolve(combinedIndex(makeIndex(), 'obsolete').pages![0].response);
      await obsolete;
    });
    expect(queryClient.getQueryData(key)).toBeUndefined();
    expect(queryClient.getQueryData(transcriptQueryKeys.index('session-1'))).toEqual(updated);
    expect(view.container.querySelectorAll('[data-generation="next"]')).toHaveLength(4);
  });

  it('refreshes for discovery, end and rollback while ignoring other sessions and runtime metrics', async () => {
    renderPagedList(queryClient);
    await advance(0);
    const handler = captureWsHandler();
    const send = (type: string, topic = 'session/session-1/transcript') =>
      handler({ type, topic, ts: '', payload: {} });
    act(() => {
      send('updated', 'session/session-1/runtime-context');
      send('updated', 'session/another/transcript');
    });
    await advance(1100);
    expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(1);
    act(() => send('discovered'));
    await advance(0);
    await act(async () =>
      queryClient.invalidateQueries({ queryKey: transcriptQueryKeys.index('session-1') }),
    );
    expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(3);
    fetchTranscriptIndexMock.mockResolvedValueOnce(combinedIndex(makeIndex({ isOngoing: false })));
    act(() => send('ended'));
    await advance(6000);
    expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(4);
  });

  it('shares a quiet metadata probe across readers and recovers a missed edit between turns', async () => {
    const idle = makeIndex({ isOngoing: false });
    const changed = makeIndex({ isOngoing: false, cursor: 'missed' });
    fetchTranscriptIndexMock
      .mockResolvedValueOnce(combinedIndex(idle))
      .mockResolvedValueOnce(idle)
      .mockResolvedValueOnce(changed)
      .mockResolvedValueOnce(combinedIndex(changed, 'latest'));
    const first = renderPagedList(queryClient);
    const second = renderPagedList(queryClient);
    await advance(0);
    await advance(4999);
    expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchTranscriptIndexMock.mock.calls[1][2]).toEqual({ signal: expect.any(AbortSignal) });
    await advance(4999);
    expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(fetchTranscriptIndexMock.mock.calls.map((c) => c[2]?.pageSize)).toEqual([
      10,
      undefined,
      undefined,
      10,
    ]);
    for (const view of [first, second]) {
      expect(view.container.querySelectorAll('[data-generation="latest"]')).toHaveLength(3);
    }
  });

  it.each(['lifecycle', 'ended'])(
    'retries final reconciliation after %s and then stops even with ongoing turn metadata',
    async (stop) => {
      const last = makeIndex({ cursor: 'final', isOngoing: true });
      fetchTranscriptIndexMock
        .mockResolvedValueOnce(combinedIndex())
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce(last)
        .mockResolvedValueOnce(combinedIndex(last, 'final'));
      const view = renderPagedList(queryClient);
      await advance(0);
      if (stop === 'ended') {
        act(() =>
          captureWsHandler()({
            topic: 'session/session-1/transcript',
            type: 'ended',
            ts: '',
            payload: {},
          }),
        );
      } else {
        view.rerender(pagedListElement(queryClient, 'session-1', false));
      }
      await advance(0);
      await advance(999);
      expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(2);
      expect(view.container.querySelectorAll('[data-generation="combined"]')).toHaveLength(3);
      await advance(1);
      expect(view.container.querySelectorAll('[data-generation="final"]')).toHaveLength(3);
      await advance(15000);
      expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(4);
    },
  );

  it('prunes only after scrolling settles and reloads an evicted window through the index', async () => {
    fetchTranscriptIndexMock.mockImplementation(async (_id, _fetch, options) => {
      const first = options?.firstVirtualIndex ?? 0;
      return windowIndex('same', first, 100, first + 29);
    });
    mockVirtualizerScrolling = true;
    const view = renderPagedList(queryClient);
    await advance(0);
    await advance(50);
    expect(view.getByRole('region')).toHaveAttribute('data-retained-chunks', '30');
    mockVirtualizerScrolling = false;
    await advance(50);
    expect(view.getByRole('region')).toHaveAttribute('data-retained-chunks', '13');
    for (const offset of [40, 0]) {
      mockVirtualStart = offset;
      mockVirtualEnd = offset + 2;
      view.rerender(pagedListElement(queryClient, 'session-1', offset === 0));
      expect(view.getAllByTestId('chunk-skeleton')[0].parentElement?.style.minHeight).toBe('120px');
      await advance(0);
      expect(view.container.querySelector('[data-chunk-id="chunk-' + offset + '"]')).not.toBeNull();
      await advance(50);
    }
    expect(fetchTranscriptIndexMock.mock.calls.map((call) => call[2]?.firstVirtualIndex)).toEqual([
      undefined,
      40,
      0,
    ]);
    expect(fetchTranscriptChunksMock).not.toHaveBeenCalled();
  });

  function move(view: ReturnType<typeof renderPagedList>, first: number, last: number) {
    const scroll = view.container.querySelector<HTMLElement>(
      '[data-testid="paged-session-viewer-scroll"]',
    )!;
    scroll.dataset.offset = String(first);
    scroll.dataset.last = String(last);
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <PagedSessionMessageList
          sessionId="session-1"
          isLive
          ChunkRenderer={(props) => <DummyChunkRenderer {...props} />}
        />
      </QueryClientProvider>,
    );
  }

  it.each(['inline', 'slide'] as const)(
    'advances both partially overlapping snapshots during same-ID edits with %s active',
    async (active) => {
      fetchTranscriptIndexMock.mockImplementation(async (_id, _fetch, options) =>
        alignedIndex('0', options!),
      );
      const inline = renderPagedList(queryClient);
      const slide = renderPagedList(queryClient);
      await advance(0);
      const middle = [103, 144] as const;
      const tail = [147, 179] as const;
      const order = active === 'inline' ? [middle, tail] : [tail, middle];
      if (active === 'inline') {
        move(slide, ...tail);
        move(inline, ...middle);
      } else {
        move(inline, ...middle);
        move(slide, ...tail);
      }
      await advance(0);

      let revision = 0;
      const requests: number[][] = [];
      fetchTranscriptIndexMock.mockImplementation(async (_id, _fetch, options) => {
        const response = alignedIndex(String(revision), options!);
        requests.push([options!.firstVirtualIndex!, options!.lastVirtualIndex!]);
        await new Promise((resolve) => setTimeout(resolve, 160));
        return response;
      });
      function generation(view: typeof inline, count: number) {
        const rows = [...view.container.querySelectorAll<HTMLElement>('[data-generation]')];
        expect(rows).toHaveLength(count);
        const versions = new Set(rows.map((row) => row.dataset.generation));
        expect(versions.size).toBe(1);
        return Number(rows.at(-1)!.dataset.generation);
      }

      const seen = new Set<number>();
      for (let i = 1; i <= 40; i++) {
        await advance(150);
        revision = i;
        act(() => requireCanonicalRefresh());
        seen.add(generation(slide, 33));
        generation(inline, 42);
      }
      expect(seen.size).toBeGreaterThan(3);
      expect(generation(inline, 42)).toBeGreaterThan(25);
      await advance(3000);
      expect(generation(inline, 42)).toBe(40);
      expect(generation(slide, 33)).toBe(40);
      expect(requests).toEqual(Array(7).fill(order).flat());
    },
  );

  it.each([
    { last: 135, expected: [[103, 144]] },
    {
      last: 239,
      expected: [
        [103, 144],
        [100, 239],
      ],
    },
    {
      last: 240,
      expected: [
        [103, 144],
        [160, 240],
      ],
    },
  ])('plans only the necessary bounded reads for rows 100–$last', async ({ last, expected }) => {
    fetchTranscriptIndexMock.mockImplementation(async (_id, _fetch, options) =>
      alignedIndex('stable', options!, 300),
    );
    const first = renderPagedList(queryClient);
    const second = renderPagedList(queryClient);
    await advance(0);
    move(second, 100, last);
    move(first, 103, 144);
    await advance(0);
    expect(second.container.querySelectorAll('[data-generation="stable"]')).toHaveLength(last - 99);
    for (const result of fetchTranscriptIndexMock.mock.results) {
      const response: TranscriptIndex = await result.value;
      expect(response.pages!.flatMap((page) => page.response.chunks).length).toBeLessThanOrEqual(
        200,
      );
    }
    expect(
      fetchTranscriptIndexMock.mock.calls
        .slice(1)
        .map(([, , request]) => [request?.firstVirtualIndex, request?.lastVirtualIndex]),
    ).toEqual(expected);
  });

  it('uses the default window for an unmeasured reader joining a delayed read', async () => {
    fetchTranscriptIndexMock.mockResolvedValueOnce(alignedIndex('initial', { live: true }));
    const first = renderPagedList(queryClient);
    await advance(0);
    const delayed = deferred<TranscriptIndex>();
    fetchTranscriptIndexMock
      .mockReturnValueOnce(delayed.promise)
      .mockResolvedValueOnce(alignedIndex('B', { live: true }));
    move(first, 103, 144);
    await advance(0);
    const second = renderPagedList(queryClient);
    await act(async () =>
      delayed.resolve(alignedIndex('A', fetchTranscriptIndexMock.mock.calls[1][2]!)),
    );
    expect(second.container.querySelectorAll('[data-generation="B"]')).toHaveLength(3);
    const request = fetchTranscriptIndexMock.mock.calls[2][2];
    expect(request?.firstVirtualIndex).toBeUndefined();
    expect(request?.lastVirtualIndex).toBeUndefined();
    expect(request?.pageSize).toBe(10);
  });

  async function disjointReaders() {
    fetchTranscriptIndexMock.mockImplementation(async (_id, _fetch, options) =>
      windowIndex('initial', options?.firstVirtualIndex ?? 0),
    );
    const inline = renderPagedList(queryClient);
    const slide = renderPagedList(queryClient);
    await advance(0);
    expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(1);
    move(slide, 40, 42);
    await advance(0);
    expect(slide.container.querySelector('[data-chunk-id="chunk-40"]')).toHaveAttribute(
      'data-generation',
      'initial',
    );
    expect(inline.container.querySelector('[data-chunk-id="chunk-0"]')).toHaveAttribute(
      'data-generation',
      'initial',
    );
    fetchTranscriptIndexMock.mockClear();
    return { inline, slide };
  }

  it.each(['inline', 'slide'] as const)(
    'keeps a delayed disjoint read alive when %s closes first',
    async (closing) => {
      const views = await disjointReaders();
      const response = deferred<TranscriptIndex>();
      fetchTranscriptIndexMock
        .mockReturnValueOnce(response.promise)
        .mockResolvedValueOnce(windowIndex('new', 0));
      act(() => requireCanonicalRefresh());
      await advance(1000);
      const request = fetchTranscriptIndexMock.mock.calls[0][2]!;
      expect(request.firstVirtualIndex).toBe(40);
      act(() => {
        for (let i = 0; i < 10; i++) requireCanonicalRefresh();
      });
      views[closing].unmount();
      expect(request.signal!.aborted).toBe(false);
      await act(async () => response.resolve(windowIndex('new', 40)));
      const remaining = closing === 'inline' ? views.slide : views.inline;
      expect(remaining.container.querySelectorAll('[data-generation="new"]')).toHaveLength(3);
      const calls = closing === 'inline' ? 1 : 2;
      expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(calls);
      remaining.unmount();
      await advance(10000);
      expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(calls);
    },
  );

  it.each(['inline', 'slide'] as const)(
    'coalesces uncovered %s scrolls ahead of drift retry when the second read completes',
    async (moving) => {
      const views = await disjointReaders();
      const delayed = deferred<TranscriptIndex>();
      fetchTranscriptIndexMock
        .mockResolvedValueOnce(windowIndex('A', 40))
        .mockReturnValueOnce(delayed.promise)
        .mockImplementation(async (_id, _fetch, options) =>
          windowIndex('B', options!.firstVirtualIndex!),
        );
      act(() => requireCanonicalRefresh());
      await advance(1000);
      move(views[moving], 60, 62);
      move(views[moving], 80, 82);
      await advance(160);
      expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(2);
      await act(async () => delayed.resolve(windowIndex('B', 0)));
      expect(views[moving].container.querySelector('[data-chunk-id="chunk-80"]')).toHaveAttribute(
        'data-generation',
        'B',
      );
      await advance(1500);
      expect(fetchTranscriptIndexMock.mock.calls.map((c) => c[2]?.firstVirtualIndex)).toEqual([
        40,
        0,
        80,
        moving === 'inline' ? 40 : 0,
      ]);
    },
  );

  it('keeps each window coherent across cursor drift and catches up without a further notice', async () => {
    const { inline, slide } = await disjointReaders();
    const lagging = deferred<TranscriptIndex>();
    fetchTranscriptIndexMock
      .mockResolvedValueOnce(windowIndex('A', 40))
      .mockReturnValueOnce(lagging.promise)
      .mockImplementation(async (_id, _fetch, options) =>
        windowIndex('B', options?.firstVirtualIndex ?? 0),
      );
    act(() => requireCanonicalRefresh());
    await advance(1000);
    expect(slide.container.querySelectorAll('[data-generation="A"]')).toHaveLength(3);
    expect(inline.container.querySelectorAll('[data-generation="initial"]')).toHaveLength(3);
    await act(async () => lagging.resolve(windowIndex('B', 0)));
    expect(inline.container.querySelectorAll('[data-generation="B"]')).toHaveLength(3);
    const middle = transcriptQueryKeys.chunkPage('session-1', 'chunk-40', 10);
    expect(queryClient.getQueryData(middle)).toBeUndefined();
    await advance(1000);
    expect(slide.container.querySelectorAll('[data-generation="B"]')).toHaveLength(3);
    expect(queryClient.getQueryData(middle)).toMatchObject({
      chunks: expect.arrayContaining([
        expect.objectContaining({ id: 'chunk-40', generation: 'B' }),
      ]),
    });
    expect(
      queryClient.getQueryData(transcriptQueryKeys.chunkPage('session-1', 'chunk-0', 10)),
    ).toMatchObject({ totalCount: 100 });
    expect(fetchTranscriptIndexMock.mock.calls.map((call) => call[2]!.firstVirtualIndex)).toEqual([
      40, 0, 40, 0,
    ]);
  });

  it('keeps drift retries at the ordinary cadence while a split viewport stays uncovered', async () => {
    fetchTranscriptIndexMock
      .mockResolvedValueOnce(windowIndex('initial', 0, 300))
      .mockResolvedValueOnce(windowIndex('A', 40, 300, 179))
      .mockResolvedValueOnce(windowIndex('B', 180, 300, 199))
      .mockImplementation(async (_id, _fetch, options) =>
        windowIndex('B', options!.firstVirtualIndex!, 300, options!.lastVirtualIndex!),
      );
    const view = renderPagedList(queryClient);
    await advance(0);
    move(view, 40, 199);
    await advance(999);
    expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(3);
    expect(view.container.querySelector('[data-generation="B"]')).toBeNull();
    await advance(1);
    expect(view.container.querySelectorAll('[data-generation="B"]')).toHaveLength(160);
    await advance(2000);
    expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(5);
  });

  it('fills an oversized viewport with bounded windows and rejects a mixed-cursor replacement', async () => {
    mockVirtualEnd = 179;
    fetchTranscriptIndexMock.mockImplementation(async (_id, _fetch, options) =>
      windowIndex('initial', options?.firstVirtualIndex ?? 0, 300, options?.lastVirtualIndex ?? 19),
    );
    const view = renderPagedList(queryClient);
    await advance(0);
    await advance(0);
    expect(view.container.querySelectorAll('[data-generation="initial"]')).toHaveLength(180);
    fetchTranscriptIndexMock
      .mockClear()
      .mockResolvedValueOnce(windowIndex('A', 0, 300, 139))
      .mockResolvedValueOnce(windowIndex('B', 140, 300, 179))
      .mockImplementation(async (_id, _fetch, options) =>
        windowIndex('B', options!.firstVirtualIndex!, 300, options!.lastVirtualIndex!),
      );
    act(() => requireCanonicalRefresh());
    await advance(1000);
    expect(
      fetchTranscriptIndexMock.mock.calls.map((c) => [
        c[2]?.firstVirtualIndex,
        c[2]?.lastVirtualIndex,
      ]),
    ).toEqual([
      [0, 139],
      [140, 179],
    ]);
    expect(view.container.querySelectorAll('[data-generation="initial"]')).toHaveLength(180);
    await advance(1000);
    expect(view.container.querySelectorAll('[data-generation="B"]')).toHaveLength(180);
    expect(fetchTranscriptChunksMock).not.toHaveBeenCalled();
  });

  it('uses the latest live flag on reconnect, fencing the outstanding response and old socket handlers', async () => {
    const delayed = deferred<TranscriptIndex>();
    fetchTranscriptIndexMock
      .mockReturnValueOnce(delayed.promise)
      .mockResolvedValueOnce(combinedIndex(makeIndex({ cursor: 'authoritative' }), 'fresh'));
    const view = renderPagedList(queryClient);
    await advance(0);
    const handlers = useAppSocketMock.mock.calls.at(-1)![0];
    view.rerender(pagedListElement(queryClient, 'session-1', false));
    act(() => handlers.connect());
    await advance(0);
    expect(fetchTranscriptIndexMock.mock.calls[1][2]?.live).toBe(false);
    expect(view.container.querySelectorAll('[data-generation="fresh"]')).toHaveLength(3);
    await act(async () => delayed.resolve(combinedIndex(makeIndex(), 'expired')));
    expect(view.container.querySelectorAll('[data-generation="fresh"]')).toHaveLength(3);
    view.unmount();
    const reopened = renderPagedList(queryClient);
    await advance(0);
    act(() => handlers.connect());
    await advance(0);
    expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(3);
    expect(reopened.container.querySelectorAll('[data-generation="combined"]')).toHaveLength(3);
  });

  it('isolates the same session on another backend and query client', async () => {
    const home = deferred<TranscriptIndex>();
    fetchTranscriptIndexMock
      .mockReturnValueOnce(home.promise)
      .mockResolvedValueOnce(combinedIndex(makeIndex({ cursor: 'remote' }), 'remote'))
      .mockResolvedValueOnce(combinedIndex(makeIndex({ cursor: 'separate' }), 'separate'));
    const view = renderPagedList(queryClient);
    await advance(0);
    jest.mocked(useAmbientBackend).mockReturnValue('remote');
    view.rerender(pagedListElement(queryClient, 'session-1', false));
    const other = createQueryClient();
    const independent = renderPagedList(other);
    await advance(0);
    await act(async () => home.resolve(combinedIndex()));
    expect(queryClient.getQueryData(transcriptQueryKeys.index('session-1'))).toBeUndefined();
    expect(view.container.querySelectorAll('[data-generation="remote"]')).toHaveLength(3);
    expect(independent.container.querySelectorAll('[data-generation="separate"]')).toHaveLength(3);
    independent.unmount();
    other.clear();
  });

  it('shares retry backoff, preserves both views on errors and cancels the last retry on unmount', async () => {
    const first = renderPagedList(queryClient);
    const second = renderPagedList(queryClient);
    await advance(0);
    fetchTranscriptIndexMock.mockRejectedValue(new Error('offline'));
    act(() => requireCanonicalRefresh());
    let requests = 1;
    for (const delay of [1000, 1000, 2000, 4000, 5000, 5000]) {
      await advance(delay - 1);
      expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(requests);
      await advance(1);
      expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(++requests);
      for (const view of [first, second])
        expect(view.container.querySelectorAll('[data-generation="combined"]')).toHaveLength(3);
    }
    second.unmount();
    fetchTranscriptIndexMock.mockResolvedValueOnce(combinedIndex(makeIndex(), 'recovered'));
    await advance(5000);
    expect(first.container.querySelectorAll('[data-generation="recovered"]')).toHaveLength(3);
    await advance(5000);
    first.unmount();
    await advance(10000);
    expect(fetchTranscriptIndexMock).toHaveBeenCalledTimes(requests + 2);
  });

  it.each(['first', 'second'])(
    'preserves equal rows and resize holds when the %s reader leaves mid-read, until a same-ID edit',
    async (closing) => {
      const seen: SerializedChunk[] = [];
      function Renderer({ chunk, onAiGroupToggle, isAiGroupExpanded }: ChunkRendererProps) {
        if (chunk.id !== 'chunk-2') return null;
        seen.push(chunk);
        return (
          <button aria-expanded={isAiGroupExpanded} onClick={() => onAiGroupToggle?.(chunk.id)}>
            {chunk.id}
          </button>
        );
      }
      const earlier = closing === 'first' ? renderPagedList(queryClient) : undefined;
      const view = render(
        <QueryClientProvider client={queryClient}>
          <PagedSessionMessageList sessionId="session-1" isLive ChunkRenderer={Renderer} />
        </QueryClientProvider>,
      );
      const departing = earlier ?? renderPagedList(queryClient);
      await advance(0);
      const button = view.getByRole('button');
      fireEvent.click(button);
      const scroll = view.container.querySelector<HTMLElement>(
        '[data-testid="paged-session-viewer-scroll"]',
      )!;
      scroll.scrollTop = 90;
      const follows = () => {
        const virtualizer = jest.mocked(useVirtualizer).mock.results.at(-1)!.value;
        return virtualizer.shouldAdjustScrollPositionOnItemSizeChange(
          { key: 'chunk-2', end: 360 },
          20,
          { scrollOffset: 90, scrollRect: { height: 270 }, getTotalSize: () => 360 },
        );
      };
      expect(follows()).toBe(false);
      const delayed = deferred<TranscriptIndex>();
      fetchTranscriptIndexMock
        .mockReturnValueOnce(delayed.promise)
        .mockResolvedValueOnce(combinedIndex(makeIndex({ cursor: 'changed' }), 'changed'));
      act(() => requireCanonicalRefresh());
      await advance(1000);
      departing.unmount();
      await act(async () => delayed.resolve(combinedIndex(makeIndex({ cursor: 'equal' }))));
      expect(queryClient.getQueryData(transcriptQueryKeys.index('session-1'))).toMatchObject({
        cursor: 'equal',
      });
      expect(seen.at(-1)).toBe(seen[0]);
      expect(follows()).toBe(false);
      expect(button).toHaveAttribute('aria-expanded', 'true');
      expect(scroll.scrollTop).toBe(90);
      act(() => requireCanonicalRefresh());
      await advance(1000);
      expect(seen.at(-1)).not.toBe(seen[0]);
      expect(follows()).toBe(true);
    },
  );
});

it('keeps retained bodies bounded across long-running scroll-window cycles', () => {
  const chunkIds: string[] = [];
  const chunks = new Map<string, SerializedChunk>();

  for (let delta = 0; delta < 500; delta += 1) {
    const chunkId = `chunk-${delta}`;
    chunkIds.push(chunkId);
    chunks.set(chunkId, makeChunk(chunkId));
    const first = Math.max(0, delta - ((delta * 7) % 40));
    const retained = buildRetainedChunkIds(chunkIds, first, first + 5, true)!;
    pruneChunkMap(chunks, retained);

    expect(chunks.size).toBeLessThanOrEqual(36);
    expect(chunks.has(chunkId)).toBe(true);
  }
});

// The first real measurement of a large result can come long after the response.
describe('createReaderResizeHolds', () => {
  afterEach(() => jest.useRealTimers());

  it('holds a row until a live update replaces its chunk, however late the measurement', () => {
    jest.useFakeTimers();
    const holds = createReaderResizeHolds();
    const shown = { id: 'chunk-1' } as SerializedChunk;
    holds.hold(shown);

    jest.advanceTimersByTime(10 * 60 * 1000);
    expect(holds.isHeld(shown)).toBe(true);

    const liveUpdate = { ...shown } as SerializedChunk;
    expect(holds.isHeld(liveUpdate)).toBe(false);
    holds.hold(liveUpdate);
    expect(holds.isHeld(liveUpdate)).toBe(true);
    holds.clear();
    expect(holds.isHeld(liveUpdate)).toBe(false);
  });
});

describe('shouldAdjustScrollOnRowResize', () => {
  const viewport = { scrollOffset: 1000, viewportHeight: 600, totalSize: 5000, followEnd: true };

  it.each([
    ['row fully above the viewport', 1000, viewport, true],
    ['row across the viewport top', 1001, viewport, false],
    ['row below the viewport top', 1800, viewport, false],
    ['reader at the bottom', 4900, { ...viewport, scrollOffset: 4400 }, true],
    [
      'reader at the bottom who opened a block',
      4900,
      { ...viewport, scrollOffset: 4400, followEnd: false },
      false,
    ],
    [
      'row above the viewport after the reader opened a block',
      1000,
      { ...viewport, followEnd: false },
      true,
    ],
    ['unknown scroll offset', 120, { ...viewport, scrollOffset: null }, false],
  ])('%s', (_case, rowEnd, view, expected) => {
    expect(shouldAdjustScrollOnRowResize(rowEnd, view)).toBe(expected);
  });
});
