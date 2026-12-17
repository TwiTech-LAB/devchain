import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { VirtualItem, Virtualizer } from '@tanstack/react-virtual';
import type { SerializedChunk } from '@/ui/hooks/useSessionTranscript';
import { CHUNK_PAGE_SIZE, useTranscriptWindow } from './useTranscriptWindow';
import { BOTTOM_THRESHOLD, useAutoScrollBottom } from '@/ui/hooks/useAutoScrollBottom';
import {
  TranscriptDisclosureProvider,
  TranscriptRowContext,
} from '@/ui/hooks/useTranscriptDisclosure';
import { SessionNavigationToolbar } from './SessionNavigationToolbar';
import { TRANSCRIPT_SCROLL_CONTAINER_ATTR } from './ClampedContent';
import type { UnifiedMetrics } from '@/modules/session-reader/dtos/unified-session.types';

const CHUNK_RETENTION_HYSTERESIS = CHUNK_PAGE_SIZE;
const LIVE_TAIL_RETENTION = CHUNK_PAGE_SIZE;
const ESTIMATED_CHUNK_HEIGHT = 120;
const EMPTY_CHUNKS = new Map<string, SerializedChunk>();

export function buildRetainedChunkIds(
  chunkIds: string[],
  firstVirtualIndex: number | undefined,
  lastVirtualIndex: number | undefined,
  isLive: boolean,
): Set<string> | null {
  if (firstVirtualIndex === undefined || lastVirtualIndex === undefined) return null;

  const retained = new Set<string>();
  const windowStart = Math.max(0, firstVirtualIndex - CHUNK_RETENTION_HYSTERESIS);
  const windowEnd = Math.min(chunkIds.length, lastVirtualIndex + CHUNK_RETENTION_HYSTERESIS + 1);
  for (let index = windowStart; index < windowEnd; index += 1) {
    retained.add(chunkIds[index]);
  }

  if (isLive) {
    const tailStart = Math.max(0, chunkIds.length - LIVE_TAIL_RETENTION);
    for (let index = tailStart; index < chunkIds.length; index += 1) {
      retained.add(chunkIds[index]);
    }
  }
  return retained;
}

export function pruneChunkMap(
  chunks: Map<string, SerializedChunk>,
  retainedChunkIds: ReadonlySet<string>,
): boolean {
  let changed = false;
  for (const chunkId of chunks.keys()) {
    if (retainedChunkIds.has(chunkId)) continue;
    chunks.delete(chunkId);
    changed = true;
  }
  return changed;
}

export interface RowResizeViewport {
  scrollOffset: number | null;
  viewportHeight: number;
  totalSize: number;
  /** False when the size change comes from a block the reader opened or closed in this row. */
  followEnd: boolean;
}

/**
 * A row that changes size moves the content below it. Shift the scroll position
 * with it only when the reader cannot see the row (it ends at or above the
 * viewport top), or when the reader follows the end of the list. A row the
 * reader sees, even partly, keeps its top in place and grows downward.
 * A block the reader opens is read from where it is, so its growth does not follow the end.
 */
export function shouldAdjustScrollOnRowResize(
  rowEnd: number,
  { scrollOffset, viewportHeight, totalSize, followEnd }: RowResizeViewport,
): boolean {
  const offset = scrollOffset ?? 0;
  if (rowEnd <= offset) return true;
  return followEnd && totalSize - offset - viewportHeight < BOTTOM_THRESHOLD;
}

/**
 * Chunks whose row a change the reader asked for resizes: a block opens or closes, or a
 * requested full result replaces its preview. A held row keeps the reading position for
 * every later measurement, however late. A live update stores a new chunk object, which
 * is not held, so new content follows the end again. Weak: a chunk the list drops is freed.
 */
export function createReaderResizeHolds() {
  let held = new WeakSet<SerializedChunk>();
  return {
    hold(chunk: SerializedChunk | undefined) {
      if (chunk) held.add(chunk);
    },
    isHeld(chunk: SerializedChunk | undefined) {
      return chunk !== undefined && held.has(chunk);
    },
    clear() {
      held = new WeakSet();
    },
  };
}

export interface ChunkRendererProps {
  sessionId?: string | null;
  chunk: SerializedChunk;
  isLive: boolean;
  isAiGroupExpanded?: boolean;
  onAiGroupToggle?: (chunkId: string) => void;
}

interface PagedSessionMessageListProps {
  sessionId: string;
  isLive: boolean;
  metrics?: UnifiedMetrics;
  ChunkRenderer: React.ComponentType<ChunkRendererProps>;
}

export const PagedSessionMessageList = memo(function PagedSessionMessageList({
  sessionId,
  isLive,
  metrics: _metrics,
  ChunkRenderer,
}: PagedSessionMessageListProps) {
  const { reader, snapshot, error: indexError } = useTranscriptWindow(sessionId, isLive);
  const index = snapshot?.index;
  const chunksMap = snapshot?.chunks ?? EMPTY_CHUNKS;
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);
  const [expandedAiGroups, setExpandedAiGroups] = useState<Map<string, boolean>>(() => new Map());
  const retentionFrameRef = useRef<number | null>(null);
  const chunksMapRef = useRef(chunksMap);
  chunksMapRef.current = chunksMap;
  const readerResizeHoldsRef = useRef(createReaderResizeHolds());
  const holdRow = useCallback((rowId: string | null) => {
    if (rowId) readerResizeHoldsRef.current.hold(chunksMapRef.current.get(rowId));
  }, []);
  const [, setRetentionRevision] = useState(0);
  const autoExpandedRef = useRef<Set<string>>(new Set());
  useLayoutEffect(() => {
    readerResizeHoldsRef.current.clear();
    autoExpandedRef.current.clear();
    setExpandedAiGroups(new Map());
  }, [reader]);

  const {
    scrollContainerRef: scrollRef,
    bottomRef,
    handleScroll,
  } = useAutoScrollBottom({
    enabled: isLive,
    triggerDep: 0,
  });

  const chunkCount = index?.totals.chunkCount ?? 0;
  // The index intentionally contains every chunk ID: these small routing entries let the
  // virtualizer seek anywhere without another index protocol. Only chunk bodies are windowed.
  const chunkIds = useMemo(() => index?.chunkIds ?? [], [index]);

  const getItemKey = useCallback((i: number) => chunkIds[i] ?? `placeholder-${i}`, [chunkIds]);

  const rowVirtualizer = useVirtualizer({
    count: chunkCount,
    getScrollElement: () => scrollElement,
    estimateSize: () => ESTIMATED_CHUNK_HEIGHT,
    getItemKey,
    overscan: 5,
    initialRect: { width: 0, height: 600 },
    measureElement: (element) => {
      const height = element.getBoundingClientRect().height;
      return height > 0 ? height : ESTIMATED_CHUNK_HEIGHT;
    },
  });
  rowVirtualizer.shouldAdjustScrollPositionOnItemSizeChange = (
    item: VirtualItem,
    _delta: number,
    instance: Virtualizer<HTMLDivElement, Element>,
  ) =>
    shouldAdjustScrollOnRowResize(item.end, {
      scrollOffset: instance.scrollOffset,
      viewportHeight: instance.scrollRect?.height ?? 0,
      totalSize: instance.getTotalSize(),
      followEnd: !readerResizeHoldsRef.current.isHeld(chunksMapRef.current.get(String(item.key))),
    });

  const virtualItems = rowVirtualizer.getVirtualItems();
  const firstVirtualIndex = virtualItems.at(0)?.index;
  const lastVirtualIndex = virtualItems.at(-1)?.index;
  useLayoutEffect(() => {
    reader.first = firstVirtualIndex;
    reader.last = lastVirtualIndex;
    reader.owner?.moved(reader);
  }, [reader, firstVirtualIndex, lastVirtualIndex]);
  const retainedChunkIds = useMemo(
    () => buildRetainedChunkIds(chunkIds, firstVirtualIndex, lastVirtualIndex, isLive),
    [chunkIds, firstVirtualIndex, lastVirtualIndex, isLive],
  );

  useEffect(() => {
    if (!retainedChunkIds) return;
    let cancelled = false;

    const pruneAfterScrollSettles = () => {
      retentionFrameRef.current = requestAnimationFrame(() => {
        retentionFrameRef.current = null;
        if (cancelled) return;
        if (rowVirtualizer.isScrolling) {
          pruneAfterScrollSettles();
          return;
        }
        if (pruneChunkMap(chunksMapRef.current, retainedChunkIds)) {
          setRetentionRevision((sequence) => sequence + 1);
        }
      });
    };

    pruneAfterScrollSettles();
    return () => {
      cancelled = true;
      if (retentionFrameRef.current !== null) {
        cancelAnimationFrame(retentionFrameRef.current);
        retentionFrameRef.current = null;
      }
    };
  }, [retainedChunkIds, rowVirtualizer, chunksMap]);

  const handleAiGroupToggle = useCallback(
    (chunkId: string) => {
      holdRow(chunkId);
      setExpandedAiGroups((prev) => {
        const next = new Map(prev);
        next.set(chunkId, !(prev.get(chunkId) ?? false));
        return next;
      });
    },
    [holdRow],
  );

  // Auto-expand latest AI chunk for live sessions
  useEffect(() => {
    if (!isLive || chunkIds.length === 0) return;
    const lastId = chunkIds[chunkIds.length - 1];
    const lastChunk = chunksMap.get(lastId);
    if (!lastChunk || lastChunk.type !== 'ai') return;
    if (autoExpandedRef.current.has(lastId)) return;
    autoExpandedRef.current.add(lastId);
    setExpandedAiGroups((prev) => {
      const next = new Map(prev);
      next.set(lastId, true);
      return next;
    });
  }, [isLive, chunkIds, chunksMap]);

  const handleNavTop = useCallback(() => {
    scrollElement?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [scrollElement]);

  const handleNavEnd = useCallback(() => {
    scrollElement?.scrollTo({ top: scrollElement.scrollHeight, behavior: 'smooth' });
  }, [scrollElement]);

  const handleScrollContainerRef = useCallback(
    (node: HTMLDivElement | null) => {
      (scrollRef as { current: HTMLDivElement | null }).current = node;
      setScrollElement(node);
    },
    [scrollRef],
  );

  if (!index && !indexError) {
    return (
      <div className="flex-1 space-y-3 p-4" data-testid="paged-session-loading">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="h-16 animate-pulse rounded-lg bg-muted" />
        ))}
      </div>
    );
  }

  if (indexError && !index) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-sm text-destructive">
        <p>Failed to load session index: {indexError.message}</p>
      </div>
    );
  }

  if (chunkCount === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
        <p>No messages in this session yet.</p>
      </div>
    );
  }

  const itemsToRender =
    virtualItems.length > 0
      ? virtualItems
      : Array.from({ length: Math.min(chunkCount, 20) }, (_, i) => ({
          index: i,
          start: i * ESTIMATED_CHUNK_HEIGHT,
          size: ESTIMATED_CHUNK_HEIGHT,
        }));

  return (
    <TranscriptDisclosureProvider scope={sessionId} onReaderResize={holdRow}>
      <div
        className="relative flex-1 min-h-0"
        role="region"
        aria-label="Session viewer (paged)"
        data-retained-chunks={chunksMap.size}
      >
        <div
          ref={handleScrollContainerRef}
          onScroll={handleScroll}
          className="h-full overflow-auto"
          data-testid="paged-session-viewer-scroll"
          {...{ [TRANSCRIPT_SCROLL_CONTAINER_ATTR]: '' }}
        >
          <div className="relative p-3" style={{ height: `${rowVirtualizer.getTotalSize()}px` }}>
            {itemsToRender.map((virtualItem) => {
              const idx = virtualItem.index;
              const chunkId = chunkIds[idx];
              const chunk = chunkId ? chunksMap.get(chunkId) : undefined;

              return (
                <div
                  key={getItemKey(idx)}
                  ref={rowVirtualizer.measureElement}
                  data-index={idx}
                  className="absolute left-0 top-0 w-full pb-3"
                  style={{
                    transform: `translateY(${virtualItem.start}px)`,
                    // A skeleton holds the last measured height; a loaded row must be free to shrink.
                    minHeight: chunk ? undefined : `${virtualItem.size}px`,
                  }}
                >
                  {chunk ? (
                    <TranscriptRowContext.Provider value={chunkId}>
                      <ChunkRenderer
                        sessionId={sessionId}
                        chunk={chunk}
                        isLive={isLive}
                        isAiGroupExpanded={expandedAiGroups.get(chunkId) ?? false}
                        onAiGroupToggle={handleAiGroupToggle}
                      />
                    </TranscriptRowContext.Provider>
                  ) : (
                    <div
                      className="h-full min-h-16 animate-pulse rounded-lg bg-muted/40"
                      data-testid="chunk-skeleton"
                    />
                  )}
                </div>
              );
            })}
            <div
              ref={bottomRef}
              className="pointer-events-none absolute left-0"
              style={{
                top: `${rowVirtualizer.getTotalSize()}px`,
                width: 1,
                height: 1,
              }}
            />
          </div>
        </div>
        <SessionNavigationToolbar
          onTop={handleNavTop}
          onEnd={handleNavEnd}
          onPrevThinking={null}
          onNextThinking={null}
          onNextResponse={null}
          onPrevHotspot={null}
          onNextHotspot={null}
          onToggleHotspotFilter={null}
          hotspotFilterActive={false}
          hotspotCount={0}
          hasChunks={true}
        />
      </div>
    </TranscriptDisclosureProvider>
  );
});
