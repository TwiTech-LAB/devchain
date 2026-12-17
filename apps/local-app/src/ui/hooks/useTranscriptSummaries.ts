import { useContext, useLayoutEffect, useMemo } from 'react';
import {
  type QueryClient,
  queryOptions,
  skipToken,
  useQueries,
  useQueryClient,
} from '@tanstack/react-query';
import { HOME_BACKEND, type FetchFn } from '@/ui/lib/api-transport';
import { fetchTranscriptSummary, type TranscriptSummary } from '@/ui/lib/sessions';
import type { WsEnvelope } from '@/ui/lib/socket';
import { useAmbientBackend, useFetchFactory } from './useFetchFactory';
import { TranscriptLifecycle, TranscriptProject } from './transcript-lifecycle';
import { useAppSocket } from './useAppSocket';

export function summaryKey(sessionId: string | null, backend = HOME_BACKEND) {
  return backend === HOME_BACKEND
    ? (['transcript-summary', sessionId] as const)
    : (['transcript-summary', sessionId, backend] as const);
}

export function computeAdaptiveDebounceMs(messageCount: number | undefined): number {
  return Math.min(250 + Math.floor((messageCount ?? 0) / 200) * 500, 5000);
}

interface Interest {
  sessionId: string;
  running?: boolean;
  debounceMs?: number;
  watchdogMs: number;
  backgroundOffset?: number;
}

interface Subscriber extends Interest {
  apiFetch: FetchFn;
}

const pools = new WeakMap<QueryClient, Map<string, SummarySchedule>>();
export const BACKGROUND_INTERVAL_MS = 1000;

class SummarySchedule {
  private readonly subscribers = new Map<symbol, Subscriber>();
  private readonly key;
  private readonly created = Date.now();
  private timer?: ReturnType<typeof setTimeout>;
  private request?: AbortController;
  private started?: number;
  private settled?: number;
  private notice?: number;
  private noticeOffset?: number;
  private needsStagger = false;
  private immediate = false;
  private readonly lifecycle: TranscriptLifecycle;
  private retryAt?: number;
  private backoff = 1000;

  constructor(
    private client: QueryClient,
    backend: string,
    projectId: string | null,
    private sessionId: string,
  ) {
    this.lifecycle = new TranscriptLifecycle(client, projectId, sessionId);
    this.key = summaryKey(sessionId, backend);
  }

  private get preferred() {
    const subscribers = [...this.subscribers.values()];
    return subscribers.find((entry) => entry.backgroundOffset === undefined) ?? subscribers[0];
  }

  private get lifecycleRunning() {
    const known = [...this.subscribers.values()].filter((entry) => entry.running !== undefined);
    return known.length ? known.some((entry) => entry.running) : undefined;
  }

  private get running() {
    return (
      this.lifecycleRunning ??
      this.client.getQueryData<TranscriptSummary>(this.key)?.isOngoing ??
      true
    );
  }

  update(token: symbol, entry: Subscriber) {
    const previous = this.subscribers.get(token);
    this.subscribers.set(token, entry);
    if (
      previous &&
      previous.running === entry.running &&
      previous.debounceMs === entry.debounceMs &&
      previous.backgroundOffset === entry.backgroundOffset &&
      previous.watchdogMs === entry.watchdogMs
    )
      return;
    if (previous && entry.running === false && !this.running) {
      this.finish();
      return;
    }
    if (previous?.running === false && entry.running === true && !this.lifecycle.projectId) {
      this.restore();
      return;
    }
    this.arm();
  }

  remove(token: symbol) {
    const wasRunning = this.running;
    this.subscribers.delete(token);
    if (this.subscribers.size) {
      if (wasRunning && !this.running) this.finish();
      else this.arm();
      return;
    }
    this.lifecycle.clear();
    clearTimeout(this.timer);
    this.request?.abort();
    pools.get(this.client)?.delete(JSON.stringify(this.key));
  }

  invalidate() {
    this.immediate = true;
    this.arm();
  }

  private supersede() {
    this.request?.abort();
    this.request = undefined;
    this.retryAt = undefined;
    this.backoff = 1000;
    this.invalidate();
  }

  private finish() {
    if (this.lifecycle.stop(() => this.restore())) this.supersede();
  }

  private restore() {
    this.lifecycle.clear();
    this.supersede();
  }

  reconnect() {
    if (!this.lifecycle.ended) this.invalidate();
  }

  receive(type: string) {
    if (type === 'updated') {
      if (this.lifecycle.ended || this.notice !== undefined) return;
      this.notice = Date.now();
      this.arm();
    } else if (type === 'ended') {
      this.finish();
    } else if (type === 'discovered') {
      this.restore();
    } else if (type === 'runtime-context') {
      this.invalidate();
    }
  }

  private noticeDeadline(entry: Subscriber, notice: number, started: number) {
    const summary = this.client.getQueryData<TranscriptSummary>(this.key);
    const delay =
      entry.debounceMs ??
      computeAdaptiveDebounceMs(summary?.metrics?.messageCount ?? summary?.messageCount);
    const target = notice + delay;
    if (entry.backgroundOffset === undefined) return target;

    const quiet = this.settled !== undefined && notice - this.settled >= BACKGROUND_INTERVAL_MS;
    if (this.needsStagger || quiet) {
      // A pending notice keeps its slot across sidebar reorders.
      this.noticeOffset ??= entry.backgroundOffset;
      return Math.max(started + BACKGROUND_INTERVAL_MS, target) + this.noticeOffset;
    }

    // During a burst the actual start already includes the offset. If debounce
    // misses the next slot, keep the same phase on the following second.
    const intervals = Math.ceil((target - started) / BACKGROUND_INTERVAL_MS);
    return started + Math.max(1, intervals) * BACKGROUND_INTERVAL_MS;
  }

  private arm() {
    if (this.request) return;
    clearTimeout(this.timer);
    const entry = this.preferred;
    let due = Infinity;
    if (this.immediate) due = Date.now();
    else if (this.retryAt !== undefined) due = this.retryAt;
    else if (this.started === undefined) due = this.created + (entry.backgroundOffset ?? 0);
    else {
      if (!this.lifecycle.ended && this.running && this.settled !== undefined) {
        due = this.settled + entry.watchdogMs;
      }
      if (this.notice !== undefined) {
        due = Math.min(due, this.noticeDeadline(entry, this.notice, this.started));
      }
    }
    if (Number.isFinite(due)) {
      this.timer = setTimeout(() => void this.read(), Math.max(0, due - Date.now()));
    }
  }

  private async read() {
    const controller = new AbortController();
    this.request = controller;
    this.started = Date.now();
    // Immediate and active reads bypassed the slot. Restore it once on return to background.
    const entry = this.preferred;
    this.needsStagger = this.immediate || entry.backgroundOffset === undefined;
    this.notice = undefined;
    this.noticeOffset = undefined;
    this.retryAt = undefined;
    this.immediate = false;
    const { apiFetch } = entry;
    try {
      const summary = await fetchTranscriptSummary(this.sessionId, (input, init) =>
        apiFetch(input, { ...init, signal: controller.signal }),
      );
      if (controller.signal.aborted) return;
      this.client.setQueryData(this.key, summary);
      this.backoff = 1000;
    } catch {
      // A reader opening a stopped session never saw its end event.
      if (!controller.signal.aborted && (this.lifecycle.ended || this.lifecycleRunning === false)) {
        this.retryAt = Date.now() + this.backoff;
        this.backoff = Math.min(5000, this.backoff * 2);
      }
    } finally {
      if (this.request === controller && !controller.signal.aborted) {
        this.settled = Date.now();
        this.request = undefined;
        this.arm();
      }
    }
  }
}

function scheduleFor(
  client: QueryClient,
  backend: string,
  projectId: string | null,
  sessionId: string,
) {
  let pool = pools.get(client);
  if (!pool) {
    pool = new Map();
    pools.set(client, pool);
  }
  const key = JSON.stringify(summaryKey(sessionId, backend));
  let schedule = pool.get(key);
  if (!schedule) {
    schedule = new SummarySchedule(client, backend, projectId, sessionId);
    pool.set(key, schedule);
  }
  return schedule;
}

export function useTranscriptSummaries(entries: Interest[]) {
  const client = useQueryClient();
  const backend = useAmbientBackend();
  const projectId = useContext(TranscriptProject);
  const apiFetch = useFetchFactory();
  const scope = useMemo(
    () => ({
      client,
      backend,
      projectId,
      token: Symbol(),
      sessions: new Map<string, SummarySchedule>(),
    }),
    [client, backend, projectId],
  );
  const { sessions, token } = scope;

  useLayoutEffect(() => {
    // Rollback invalidates a summary without changing the session ID.
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'invalidate') return;
      const [name, id, source = HOME_BACKEND] = event.query.queryKey;
      if (name === 'transcript-summary' && source === backend && typeof id === 'string') {
        sessions.get(id)?.invalidate();
      }
    });
    return () => {
      unsubscribe();
      for (const schedule of sessions.values()) schedule.remove(token);
      sessions.clear();
    };
  }, [client, backend, sessions, token]);

  useLayoutEffect(() => {
    const visible = new Set(entries.map((entry) => entry.sessionId));
    for (const [id, schedule] of sessions) {
      if (visible.has(id)) continue;
      schedule.remove(token);
      sessions.delete(id);
    }
    for (const entry of entries) {
      const id = entry.sessionId;
      const schedule = sessions.get(id) ?? scheduleFor(client, backend, projectId, id);
      sessions.set(id, schedule);
      schedule.update(token, { ...entry, apiFetch });
    }
  }, [entries, client, backend, projectId, sessions, token, apiFetch]);

  const handlers = useMemo(
    () => ({
      connect: () => {
        for (const schedule of sessions.values()) schedule.reconnect();
      },
      message: ({ topic, type }: WsEnvelope) => {
        const match = /^session\/([^/]+)\/(transcript|runtime-context)$/.exec(topic);
        if (!match) return;
        const schedule = sessions.get(match[1]);
        if (match[2] === 'transcript') schedule?.receive(type);
        else if (type === 'updated') schedule?.receive('runtime-context');
      },
    }),
    [sessions],
  );
  useAppSocket(handlers, [handlers]);

  // Observers render the same cache entry without starting independent polling timers.
  const queries = useQueries({
    queries: entries.map((entry) =>
      queryOptions<TranscriptSummary>({
        queryKey: summaryKey(entry.sessionId, backend),
        queryFn: skipToken,
      }),
    ),
  });
  return queries.map((query) => query.data);
}
