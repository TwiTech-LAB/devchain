import { useContext, useLayoutEffect, useMemo, useState } from 'react';
import { type QueryClient, replaceEqualDeep, useQueryClient } from '@tanstack/react-query';
import { TranscriptLifecycle, TranscriptProject } from '@/ui/hooks/transcript-lifecycle';
import { useAppSocket } from '@/ui/hooks/useAppSocket';
import { useAmbientBackend, useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { transcriptQueryKeys, type SerializedChunk } from '@/ui/hooks/useSessionTranscript';
import { HOME_BACKEND, type FetchFn } from '@/ui/lib/api-transport';
import {
  fetchTranscriptIndex,
  type TranscriptIndex,
  type TranscriptIndexPage,
} from '@/ui/lib/sessions';
import type { WsEnvelope } from '@/ui/lib/socket';

export const CHUNK_PAGE_SIZE = 10;
// Reserve six pages for padding, alignment and the live tail within the 200-body API limit.
const MAX_VISIBLE = 200 - 6 * CHUNK_PAGE_SIZE;
const REFRESH_INTERVAL_MS = 1000;
const MAX_RETRY_MS = 5000;

interface Snapshot {
  index: TranscriptIndex;
  chunks: Map<string, SerializedChunk>;
}

interface Reader {
  fetch: FetchFn;
  live: boolean;
  first?: number;
  last?: number;
  snapshot?: Snapshot;
  publish: (value: Snapshot | Error) => void;
  owner?: RefreshOwner;
}

function firstMissing({ index, chunks }: Snapshot, reader: Reader): number | undefined {
  if (!index.chunkIds.length) return undefined;
  const end = index.chunkIds.length - 1;
  const last = Math.min(reader.last ?? 0, end);
  for (let i = Math.min(reader.first ?? 0, end); i <= last; i++) {
    if (!chunks.has(index.chunkIds[i])) return i;
  }
  return undefined;
}

function visibleRange(start?: number, last?: number) {
  if (start === undefined) return {};
  return {
    firstVirtualIndex: start,
    lastVirtualIndex: Math.min(last ?? start, start + MAX_VISIBLE - 1),
  };
}

interface Candidate extends Snapshot {
  pages: Map<string, TranscriptIndexPage>;
}

// A replacement can keep every chunk ID. Only the opaque cursor ties windows together.
function mergeWindow(current: Candidate | undefined, result: TranscriptIndex): Candidate {
  const { pages, ...index } = result;
  if (!pages || !index.cursor) throw new Error('Incomplete transcript window');
  if (current?.index.cursor !== index.cursor) {
    current = { index, chunks: new Map(), pages: new Map() };
  }
  for (const page of pages) {
    current.pages.set(page.cursor, page);
    for (const chunk of page.response.chunks) current.chunks.set(chunk.id, chunk);
  }
  return current;
}

const owners = new WeakMap<QueryClient, Map<string, RefreshOwner>>();

function attach(
  client: QueryClient,
  backend: string,
  projectId: string | null,
  sessionId: string,
  reader: Reader,
) {
  let pool = owners.get(client);
  if (!pool) {
    pool = new Map();
    owners.set(client, pool);
  }
  const key = JSON.stringify([backend, sessionId]);
  let owner = pool.get(key);
  if (!owner) {
    owner = new RefreshOwner(client, backend, projectId, sessionId);
    pool.set(key, owner);
  }
  reader.owner = owner;
  owner.add(reader);
  return () => {
    reader.owner = undefined;
    if (owner.remove(reader)) pool.delete(key);
  };
}

class RefreshOwner {
  private readonly readers = new Set<Reader>();
  private readonly movedDuringRead = new Set<Reader>();
  private active?: Reader;
  private request?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private scheduled = false;
  private pending?: 'probe' | 'windows';
  private readonly lifecycle: TranscriptLifecycle;
  private urgent = false;
  private nextStart = 0;
  private retry = REFRESH_INTERVAL_MS;
  private readonly indexKey;
  private readonly unsubscribe: () => void;

  constructor(
    private client: QueryClient,
    private backend: string,
    projectId: string | null,
    private sessionId: string,
  ) {
    this.lifecycle = new TranscriptLifecycle(client, projectId, sessionId);
    this.indexKey = [...transcriptQueryKeys.index(sessionId), ...this.scope];
    // Rollback invalidates the transcript in place, keeping its session ID.
    this.unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'invalidate') return;
      const [name, id, source = HOME_BACKEND] = event.query.queryKey;
      if (name === this.indexKey[0] && id === sessionId && source === backend)
        this.supersede('windows');
    });
  }

  // Keep the existing session key prefixes for rollback invalidations.
  private get scope() {
    return this.backend === HOME_BACKEND ? [] : [this.backend];
  }

  add(reader: Reader) {
    this.readers.add(reader);
    this.active = reader;
    if (!this.request) this.refresh(true);
  }

  remove(reader: Reader) {
    this.readers.delete(reader);
    this.movedDuringRead.delete(reader);
    if (this.active === reader) this.active = undefined;
    if (this.readers.size) return false;
    this.lifecycle.clear();
    this.unsubscribe();
    clearTimeout(this.timer);
    this.request?.abort();
    return true;
  }

  moved(reader: Reader) {
    this.active = reader;
    if (reader.snapshot && firstMissing(reader.snapshot, reader) !== undefined) {
      if (this.request) this.movedDuringRead.add(reader);
      else this.refresh(true);
    }
  }

  private supersede(mode: 'probe' | 'windows') {
    this.request?.abort();
    this.request = undefined;
    this.retry = REFRESH_INTERVAL_MS;
    this.pending = undefined;
    this.refresh(true, mode);
  }

  reconnect() {
    if (!this.lifecycle.ended) this.supersede('windows');
  }

  private get hasLiveReader() {
    for (const reader of this.readers) {
      if (reader.live) return true;
    }
    return false;
  }

  private get running() {
    return !this.lifecycle.ended && this.hasLiveReader;
  }

  setLive(live: boolean) {
    if (live) {
      if (!this.lifecycle.projectId) this.restore();
      else if (!this.lifecycle.ended && !this.request && !this.scheduled) this.scheduleNext();
    } else if (!this.running) {
      this.finish();
    }
  }

  finish() {
    if (!this.lifecycle.stop(() => this.restore())) return;
    this.supersede([...this.readers].some((reader) => !reader.snapshot) ? 'windows' : 'probe');
  }

  private restore() {
    this.lifecycle.clear();
    this.supersede('probe');
  }

  discover() {
    this.lifecycle.clear();
    this.supersede('windows');
  }

  updated() {
    if (!this.lifecycle.ended) this.refresh();
  }

  refresh(urgent = false, mode: 'probe' | 'windows' = 'windows') {
    if (this.pending !== 'windows') this.pending = mode;
    this.urgent ||= urgent;
    if (this.request || this.scheduled) return;
    clearTimeout(this.timer);
    const delay = this.urgent ? 0 : this.nextStart - Date.now();
    if (delay > 0) {
      this.timer = setTimeout(() => this.refresh(false, this.pending), delay);
      return;
    }
    // Both mounted readers can receive the same socket emission in one turn.
    this.scheduled = true;
    void Promise.resolve().then(() => this.run());
  }

  private async run() {
    this.scheduled = false;
    if (!this.readers.size) return;
    const controller = new AbortController();
    this.request = controller;
    this.movedDuringRead.clear();
    const mode = this.pending;
    this.pending = undefined;
    this.urgent = false;
    this.nextStart = Date.now() + REFRESH_INTERVAL_MS;
    try {
      if (mode === 'probe') {
        const reader = this.active ?? this.readers.values().next().value;
        if (!reader) return;
        const { cursor } = await fetchTranscriptIndex(this.sessionId, reader.fetch, {
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (
          [...this.readers].every(
            (r) =>
              r.snapshot &&
              r.snapshot.index.cursor === cursor &&
              firstMissing(r.snapshot, r) === undefined,
          )
        ) {
          this.retry = REFRESH_INTERVAL_MS;
          return;
        }
      }
      await this.readWindows(controller.signal);
      if (controller.signal.aborted) return;
      this.retry = REFRESH_INTERVAL_MS;
    } catch (error) {
      if (controller.signal.aborted) return;
      const failure = error instanceof Error ? error : new Error(String(error));
      for (const reader of this.readers) {
        if (!reader.snapshot) reader.publish(failure);
      }
      this.nextStart = Date.now() + this.retry;
      this.retry = Math.min(this.retry * 2, MAX_RETRY_MS);
      this.pending ??= mode;
    } finally {
      if (this.request === controller) {
        // A scroll can outlive the window that was requested. Cursor drift alone
        // must still wait for the ordinary refresh deadline.
        for (const reader of this.readers) {
          if (this.pending && !this.movedDuringRead.has(reader)) continue;
          if (!reader.snapshot || firstMissing(reader.snapshot, reader) !== undefined) {
            this.refresh(true);
            break;
          }
        }
        this.request = undefined;
        this.scheduleNext();
      }
    }
  }

  private scheduleNext() {
    if (!this.readers.size) return;
    if (this.pending) this.refresh(false, this.pending);
    else if (this.running) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.refresh(false, 'probe'), 5000);
    }
  }

  private async readWindows(signal: AbortSignal) {
    const pending = new Set<Reader>();
    if (this.active) pending.add(this.active);
    for (const reader of this.readers) pending.add(reader);

    const attempted = new Set<string>();
    let candidate: Candidate | undefined;
    let failure: Error | undefined;
    for (const reader of pending) {
      const { first, last } = reader;
      // On cursor drift a covered prefix disappears. Only a split viewport
      // needs to depend on earlier windows for that prefix.
      const split = first !== undefined && last !== undefined && last - first + 1 > MAX_VISIBLE;
      let start = candidate && split ? firstMissing(candidate, reader) : first;
      while (reader.owner === this && pending.has(reader)) {
        const range = visibleRange(start, last);
        const key = JSON.stringify(range);
        if (attempted.has(key)) break;
        attempted.add(key);

        try {
          const result = await fetchTranscriptIndex(this.sessionId, reader.fetch, {
            pageSize: CHUNK_PAGE_SIZE,
            live: this.hasLiveReader,
            signal,
            ...range,
          });
          if (signal.aborted) return;
          const previous = candidate;
          candidate = mergeWindow(candidate, result);
          const drifted = previous && previous !== candidate;
          if (drifted) this.pending = 'windows';
          this.publishCovered(candidate, pending);
          if (!pending.has(reader) || drifted) break;
          if (first !== reader.first || last !== reader.last) break;
          const missing = firstMissing(candidate, reader);
          if (missing === undefined || missing <= (start ?? 0)) {
            throw new Error('Incomplete transcript pages');
          }
          start = missing;
        } catch (error) {
          if (signal.aborted) return;
          // A failure in one range must not starve a disjoint window.
          failure = error instanceof Error ? error : new Error(String(error));
          break;
        }
      }
    }
    if (failure) throw failure;
  }

  private publishCovered(candidate: Candidate, pending: Set<Reader>) {
    // A reader may join while the first window is in flight.
    for (const current of this.readers) {
      if (!current.snapshot) pending.add(current);
    }
    const covered = [...pending].filter(
      (reader) => reader.owner === this && firstMissing(candidate, reader) === undefined,
    );
    if (!covered.length) return;
    this.commit(candidate, covered);
    for (const current of covered) pending.delete(current);
  }

  private commit({ index, chunks, pages }: Candidate, readers: Reader[]) {
    this.client.removeQueries({
      predicate: ({ queryKey: [name, id, , , source = HOME_BACKEND] }) =>
        name === 'transcript-chunk-page' && id === this.sessionId && source === this.backend,
    });
    for (const page of pages.values()) {
      this.client.setQueryData(
        [...transcriptQueryKeys.chunkPage(this.sessionId, page.cursor, page.size), ...this.scope],
        page.response,
      );
    }
    // Keep the virtualizer's item keys stable when only the tail content changed.
    const sharedIndex = this.client.setQueryData<TranscriptIndex>(this.indexKey, index) ?? index;
    for (const reader of readers) {
      const previous = reader.snapshot?.chunks;
      const next = new Map<string, SerializedChunk>();
      for (const [id, chunk] of chunks) next.set(id, replaceEqualDeep(previous?.get(id), chunk));
      reader.snapshot = { index: sharedIndex, chunks: next };
      reader.publish(reader.snapshot);
    }
  }
}

export function useTranscriptWindow(sessionId: string, live: boolean) {
  const client = useQueryClient();
  const backend = useAmbientBackend();
  const projectId = useContext(TranscriptProject);
  const apiFetch = useFetchFactory();
  const [state, setState] = useState<{ reader: Reader; value: Snapshot | Error }>();
  const reader = useMemo<Reader>(() => {
    const current: Reader = {
      fetch: apiFetch,
      live,
      publish: (value) => setState({ reader: current, value }),
    };
    return current;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Transport and live status update in place for this reader's lifetime.
  }, [client, backend, projectId, sessionId]);

  useLayoutEffect(() => {
    reader.fetch = apiFetch;
    if (reader.live !== live) {
      reader.live = live;
      reader.owner?.setLive(live);
    }
  }, [reader, apiFetch, live]);
  useLayoutEffect(() => {
    if (sessionId) return attach(client, backend, projectId, sessionId, reader);
  }, [client, backend, projectId, sessionId, reader]);

  const handlers = useMemo(
    () => ({
      connect: () => reader.owner?.reconnect(),
      message: ({ topic, type }: WsEnvelope) => {
        if (topic !== `session/${sessionId}/transcript`) return;
        if (type === 'updated') reader.owner?.updated();
        if (type === 'discovered') reader.owner?.discover();
        if (type === 'ended') reader.owner?.finish();
      },
    }),
    [reader, sessionId],
  );
  useAppSocket(handlers, [handlers]);

  const value = state?.reader === reader ? state.value : undefined;
  return {
    reader,
    snapshot: value instanceof Error ? undefined : value,
    error: value instanceof Error ? value : undefined,
  };
}
