import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { WsEnvelope } from '@/ui/lib/socket';
import { useAppSocket } from '@/ui/hooks/useAppSocket';
import {
  type RealtimeInvalidationRegistry,
  dispatchRealtimeEnvelope,
  exactTopic,
} from '@/ui/lib/realtime-invalidation-registry';
import type { Socket } from 'socket.io-client';
import { Card, CardContent, CardHeader, CardTitle } from '@/ui/components/ui/card';
import { Input } from '@/ui/components/ui/input';
import { Label } from '@/ui/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/ui/components/ui/select';
import { Button } from '@/ui/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/ui/components/ui/table';
import { Badge, OpaqueBadge } from '@/ui/components/ui/badge';
import { TONE_CLASSES } from '@/ui/lib/status-tone';
import { cn } from '@/ui/lib/utils';
import { RefreshCw, Clock } from 'lucide-react';
import type { FetchFn } from '@/ui/lib/api-transport';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import type { EventHandlerStatus as HandlerStatus } from '@/modules/events/dtos/event-log.dto';

interface EventHandlerLog {
  id: string;
  eventId: string;
  handler: string;
  status: HandlerStatus;
  detail: unknown;
  startedAt: string;
  endedAt: string | null;
}

interface EventLog {
  id: string;
  name: string;
  payload: unknown;
  requestId: string | null;
  publishedAt: string;
  handlers: EventHandlerLog[];
}

interface EventsListResult {
  items: EventLog[];
  total: number;
  limit: number;
  offset: number;
}

interface FetchEventsParams {
  name?: string;
  handler?: string;
  status?: HandlerStatus;
  from?: string;
  limit?: number;
  offset?: number;
}

// WsEnvelope now imported from shared lib

const DEFAULT_FILTERS = {
  name: '',
  handler: '',
  status: 'all' as 'all' | HandlerStatus,
  timeRange: '1h' as '1h' | '24h' | '7d' | '30d' | 'all',
};

const TIME_RANGE_OPTIONS = [
  { label: 'Last hour', value: '1h' },
  { label: 'Last 24 hours', value: '24h' },
  { label: 'Last 7 days', value: '7d' },
  { label: 'Last 30 days', value: '30d' },
  { label: 'All time', value: 'all' },
] as const;

async function fetchEvents(fetchFn: FetchFn, params: FetchEventsParams): Promise<EventsListResult> {
  const search = new URLSearchParams();

  if (params.name) search.set('name', params.name);
  if (params.handler) search.set('handler', params.handler);
  if (params.status) search.set('status', params.status);
  if (params.from) search.set('from', params.from);
  if (params.limit !== undefined) search.set('limit', String(params.limit));
  if (params.offset !== undefined) search.set('offset', String(params.offset));

  const res = await fetchFn(`/api/events?${search.toString()}`);
  if (!res.ok) {
    throw new Error('Failed to fetch events');
  }
  return res.json() as Promise<EventsListResult>;
}

const HOUR_MS = 60 * 60 * 1000;

const TIME_RANGE_MS: Record<Exclude<typeof DEFAULT_FILTERS.timeRange, 'all'>, number> = {
  '1h': HOUR_MS,
  '24h': 24 * HOUR_MS,
  '7d': 7 * 24 * HOUR_MS,
  '30d': 30 * 24 * HOUR_MS,
};

/**
 * Call at fetch time, not render time: the query key holds only the range name, so every
 * refetch must re-anchor the window. The upper bound stays open to include new events.
 */
function computeTimeRange(range: typeof DEFAULT_FILTERS.timeRange): { from?: string } {
  if (range === 'all') {
    return {};
  }
  return { from: new Date(Date.now() - TIME_RANGE_MS[range]).toISOString() };
}

const SKIP_REASON_LABELS = new Map<string, string>([
  ['cooldown', 'Subscriber is on cooldown'],
  ['epic_status', 'Epics are still in a blocking status'],
  ['busy', 'A target agent is not idle'],
  ['deleted', 'Subscriber was deleted'],
  ['disabled', 'Subscriber is disabled'],
  ['filter_not_matched', 'Event no longer matches the subscriber filter'],
  ['superseded_runtime', 'A newer runtime superseded this execution'],
]);

function readDetailObject(detail: unknown): Record<string, unknown> | null {
  let value = detail;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Readable reason for a skipped handler. Other statuses never get one. */
function describeSkip(handler: EventHandlerLog): string | null {
  if (handler.status !== 'skipped') {
    return null;
  }
  const detail = readDetailObject(handler.detail);
  const reason = typeof detail?.skipReason === 'string' ? detail.skipReason : null;
  const message = typeof detail?.message === 'string' ? detail.message.trim() : '';
  const label = reason ? (SKIP_REASON_LABELS.get(reason) ?? reason) : null;
  if (label && message) return `${label}: ${message}`;
  return label ?? (message || 'No reason recorded');
}

const HANDLER_STATUS_BADGES: Record<HandlerStatus, { label: string; className: string }> = {
  success: { label: 'OK', className: TONE_CLASSES.ok },
  skipped: { label: 'Skipped', className: TONE_CLASSES.info },
  failure: { label: 'Fail', className: TONE_CLASSES.error },
};

function HandlerSummaryBadges({
  summary,
  className,
}: {
  summary: Record<HandlerStatus, number>;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-wrap items-center gap-1.5', className)}>
      {(Object.keys(HANDLER_STATUS_BADGES) as HandlerStatus[]).map((status) => (
        <OpaqueBadge
          key={status}
          variant="outline"
          className={cn('whitespace-nowrap', HANDLER_STATUS_BADGES[status].className)}
        >
          {summary[status]} {HANDLER_STATUS_BADGES[status].label}
        </OpaqueBadge>
      ))}
    </div>
  );
}

/** The status badge of one handler in the event details. */
function HandlerStatusBadge({ status }: { status: HandlerStatus }) {
  if (status === 'skipped') {
    return (
      <OpaqueBadge
        variant="outline"
        className={cn('uppercase', HANDLER_STATUS_BADGES.skipped.className)}
      >
        skipped
      </OpaqueBadge>
    );
  }
  return (
    <Badge variant={status === 'success' ? 'secondary' : 'destructive'} className="uppercase">
      {status}
    </Badge>
  );
}

function formatJson(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }

  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return JSON.stringify(parsed, null, 2);
    } catch {
      return value;
    }
  }

  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function summarizeHandlers(handlers: EventHandlerLog[]): Record<HandlerStatus, number> {
  const summary: Record<HandlerStatus, number> = { success: 0, skipped: 0, failure: 0 };
  for (const handler of handlers) {
    // An unknown status is not a success or an intentional skip, so it counts as a failure.
    const status =
      handler.status === 'success' || handler.status === 'skipped' ? handler.status : 'failure';
    summary[status] += 1;
  }
  return summary;
}

export function EventsPage() {
  const fetchFn = useFetchFactory();
  const queryClient = useQueryClient();
  const [filters, setFilters] = useState(DEFAULT_FILTERS);
  const [pagination, setPagination] = useState({ limit: 50, offset: 0 });
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);

  useEffect(() => {
    setPagination((prev) => (prev.offset === 0 ? prev : { ...prev, offset: 0 }));
  }, [filters.name, filters.handler, filters.status, filters.timeRange]);

  const eventsRegistry: RealtimeInvalidationRegistry = useMemo(
    () => [
      {
        match: exactTopic('events/logs'),
        type: 'event_created',
        entries: [{ kind: 'invalidate' as const, queryKey: ['eventLogs'] }],
      },
      {
        match: exactTopic('events/logs'),
        type: 'handler_recorded',
        entries: [{ kind: 'invalidate' as const, queryKey: ['eventLogs'] }],
      },
    ],
    [],
  );

  const handleEnvelope = useCallback(
    (envelope: WsEnvelope) => {
      dispatchRealtimeEnvelope(envelope, eventsRegistry, queryClient);
    },
    [eventsRegistry, queryClient],
  );

  const eventsSocketRef = useRef<Socket | null>(null);
  const eventsSocket = useAppSocket(
    {
      connect: () => {
        eventsSocketRef.current?.emit('events:subscribe');
      },
      message: handleEnvelope,
    },
    [handleEnvelope],
  );
  eventsSocketRef.current = eventsSocket;

  const { data, isLoading, refetch, error } = useQuery<EventsListResult, Error>({
    queryKey: ['eventLogs', filters, pagination],
    queryFn: () =>
      fetchEvents(fetchFn, {
        name: filters.name.trim() || undefined,
        handler: filters.handler.trim() || undefined,
        status: filters.status === 'all' ? undefined : filters.status,
        ...computeTimeRange(filters.timeRange),
        limit: pagination.limit,
        offset: pagination.offset,
      }),
  });

  const events: EventLog[] = useMemo(() => data?.items ?? [], [data]);
  const total = data?.total ?? 0;
  const startIndex = total === 0 ? 0 : pagination.offset + 1;
  const endIndex = pagination.offset + events.length;
  const canPrevious = pagination.offset > 0;
  const canNext = pagination.offset + pagination.limit < total;

  // A refetch re-anchors the rolling range, so old events can leave the result. Move a page that
  // is now past the end to the last page; a page that still has events stays.
  useEffect(() => {
    if (!data || pagination.offset === 0 || pagination.offset < data.total) return;
    const lastPage = Math.max(0, Math.ceil(data.total / pagination.limit) - 1);
    setPagination((prev) => ({ ...prev, offset: lastPage * prev.limit }));
  }, [data, pagination.offset, pagination.limit]);

  useEffect(() => {
    if (events.length === 0) {
      setSelectedEventId(null);
      return;
    }

    if (!selectedEventId || !events.some((event) => event.id === selectedEventId)) {
      setSelectedEventId(events[0].id);
    }
  }, [events, selectedEventId]);

  const selectedEvent = events.find((event) => event.id === selectedEventId) ?? null;
  const selectedHandlers: EventHandlerLog[] = selectedEvent?.handlers ?? [];
  const handlerSummary = selectedEvent ? summarizeHandlers(selectedEvent.handlers) : null;

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex shrink-0 flex-wrap items-end gap-2">
        <div className="flex min-w-0 flex-[1_1_10rem] flex-col gap-1.5">
          <Label htmlFor="filter-name">Event name</Label>
          <Input
            id="filter-name"
            value={filters.name}
            onChange={(event) => setFilters((prev) => ({ ...prev, name: event.target.value }))}
            placeholder="e.g. epic.updated"
          />
        </div>
        <div className="flex min-w-0 flex-[1_1_14rem] flex-col gap-1.5">
          <Label htmlFor="filter-handler">Handler</Label>
          <Input
            id="filter-handler"
            value={filters.handler}
            onChange={(event) => setFilters((prev) => ({ ...prev, handler: event.target.value }))}
            placeholder="e.g. EpicAssignmentNotifier"
          />
        </div>
        <div className="flex min-w-0 flex-[1_1_7rem] flex-col gap-1.5">
          <Label htmlFor="filter-status">Status</Label>
          <Select
            value={filters.status}
            onValueChange={(value: typeof filters.status) =>
              setFilters((prev) => ({ ...prev, status: value }))
            }
          >
            <SelectTrigger id="filter-status">
              <SelectValue placeholder="All statuses" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All</SelectItem>
              <SelectItem value="success">Success</SelectItem>
              <SelectItem value="skipped">Skipped</SelectItem>
              <SelectItem value="failure">Failure</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="flex min-w-0 flex-[1_1_10rem] flex-col gap-1.5">
          <Label htmlFor="filter-time-range">Time range</Label>
          <Select
            value={filters.timeRange}
            onValueChange={(value: typeof filters.timeRange) =>
              setFilters((prev) => ({ ...prev, timeRange: value }))
            }
          >
            <SelectTrigger id="filter-time-range">
              <SelectValue placeholder="Select range" />
            </SelectTrigger>
            <SelectContent>
              {TIME_RANGE_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Button
            onClick={() => refetch()}
            variant="outline"
            size="sm"
            disabled={isLoading}
            className="flex items-center gap-2"
          >
            <RefreshCw className="h-4 w-4" />
            Refresh
          </Button>
          <Button
            onClick={() => setFilters(DEFAULT_FILTERS)}
            variant="ghost"
            size="sm"
            disabled={
              filters.name === DEFAULT_FILTERS.name &&
              filters.handler === DEFAULT_FILTERS.handler &&
              filters.status === DEFAULT_FILTERS.status &&
              filters.timeRange === DEFAULT_FILTERS.timeRange
            }
          >
            Clear filters
          </Button>
        </div>
      </div>
      {error instanceof Error && (
        <p role="alert" className="text-sm text-destructive">
          Failed to load events: {error.message}
        </p>
      )}

      <div className="grid min-h-0 flex-1 auto-rows-[minmax(16rem,1fr)] grid-cols-[repeat(auto-fit,minmax(min(100%,26rem),1fr))] gap-3">
        <Card className="flex min-h-0 min-w-0 flex-col">
          <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0 p-3">
            <CardTitle className="text-base">Event Log</CardTitle>
            {data ? (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Clock className="h-4 w-4" />
                <span>
                  Showing {total === 0 ? 0 : `${startIndex}–${endIndex}`} of {total} events
                </span>
              </div>
            ) : null}
          </CardHeader>
          <CardContent className="flex min-h-0 flex-1 flex-col px-3 pb-3">
            <div className="flex min-h-0 flex-1 overflow-hidden rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-[200px]">Published</TableHead>
                    <TableHead>Event</TableHead>
                    <TableHead className="w-[200px] text-center">Handlers</TableHead>
                    <TableHead className="w-[180px]">Request ID</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {events.length === 0 ? (
                    <TableRow>
                      <TableCell
                        colSpan={4}
                        className={cn(
                          'text-center text-muted-foreground',
                          isLoading ? 'py-8' : 'py-12',
                        )}
                      >
                        {isLoading
                          ? 'Loading events...'
                          : 'No events found. Adjust filters or wait for new activity.'}
                      </TableCell>
                    </TableRow>
                  ) : (
                    events.map((event) => {
                      const summary = summarizeHandlers(event.handlers);
                      const isSelected = event.id === selectedEventId;
                      return (
                        <TableRow
                          key={event.id}
                          className={cn(
                            'cursor-pointer',
                            isSelected && 'bg-muted/60 hover:bg-muted/60',
                          )}
                          onClick={() => setSelectedEventId(event.id)}
                          aria-selected={isSelected}
                        >
                          <TableCell className="font-mono text-xs">
                            {new Date(event.publishedAt).toLocaleString()}
                          </TableCell>
                          <TableCell>
                            <div className="font-medium">{event.name}</div>
                          </TableCell>
                          <TableCell className="text-center">
                            <HandlerSummaryBadges summary={summary} className="justify-center" />
                          </TableCell>
                          <TableCell className="font-mono text-xs">
                            {event.requestId ?? '--'}
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </div>

            <div className="mt-2 flex shrink-0 flex-wrap items-center justify-between gap-2 border-t pt-2">
              <div className="text-xs text-muted-foreground">
                Page {Math.floor(pagination.offset / pagination.limit) + 1} of{' '}
                {Math.max(1, Math.ceil(total / pagination.limit))}
              </div>
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    setPagination((prev) => ({
                      ...prev,
                      offset: Math.max(0, prev.offset - prev.limit),
                    }))
                  }
                  disabled={!canPrevious || isLoading}
                >
                  Previous
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    setPagination((prev) => ({
                      ...prev,
                      offset: prev.offset + prev.limit,
                    }))
                  }
                  disabled={!canNext || isLoading}
                >
                  Next
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="flex min-h-0 min-w-0 flex-col">
          <CardHeader className="p-3">
            <CardTitle className="text-base">Event Details</CardTitle>
          </CardHeader>
          <CardContent className="min-h-0 flex-1 overflow-auto px-3 pb-3 [overflow-wrap:anywhere]">
            {!selectedEvent ? (
              <p className="text-sm text-muted-foreground">Select an event to view details.</p>
            ) : (
              <div className="space-y-4">
                <div>
                  <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">
                    Overview
                  </h3>
                  <div className="mt-2 grid gap-3 sm:grid-cols-2">
                    <div>
                      <div className="text-xs text-muted-foreground">Event</div>
                      <div className="font-semibold">{selectedEvent.name}</div>
                    </div>
                    <div>
                      <div className="text-xs text-muted-foreground">Published</div>
                      <div className="font-mono text-xs">
                        {new Date(selectedEvent.publishedAt).toLocaleString()}
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-muted-foreground">Request ID</div>
                      <div className="font-mono text-xs">{selectedEvent.requestId ?? '--'}</div>
                    </div>
                    {handlerSummary && (
                      <div>
                        <div className="text-xs text-muted-foreground">Handlers</div>
                        <HandlerSummaryBadges summary={handlerSummary} />
                      </div>
                    )}
                  </div>
                </div>

                <div>
                  <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">
                    Payload
                  </h3>
                  <pre className="mt-2 h-48 overflow-auto rounded-lg border bg-muted/50 p-4 text-xs whitespace-pre-wrap break-all">
                    {formatJson(selectedEvent.payload)}
                  </pre>
                </div>

                <div>
                  <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">
                    Handlers
                  </h3>
                  {selectedHandlers.length === 0 ? (
                    <p className="mt-2 text-sm text-muted-foreground">No handlers recorded yet.</p>
                  ) : (
                    <div className="mt-2 space-y-3">
                      {selectedHandlers.map((handler) => {
                        const skipReason = describeSkip(handler);
                        return (
                          <div key={handler.id} className="rounded-lg border p-3">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div>
                                <div className="text-sm font-semibold">{handler.handler}</div>
                                <div className="text-xs text-muted-foreground">
                                  Started {new Date(handler.startedAt).toLocaleString()}
                                  {handler.endedAt && (
                                    <>
                                      {' - '}Ended {new Date(handler.endedAt).toLocaleString()}
                                    </>
                                  )}
                                </div>
                              </div>
                              <HandlerStatusBadge status={handler.status} />
                            </div>
                            {skipReason && (
                              <p className="mt-2 text-sm text-muted-foreground">
                                <span className="font-medium text-foreground">Reason:</span>{' '}
                                {skipReason}
                              </p>
                            )}
                            {handler.detail !== undefined && handler.detail !== null && (
                              <pre className="mt-2 h-40 overflow-auto rounded bg-muted/50 p-3 text-xs whitespace-pre-wrap break-all">
                                {formatJson(handler.detail)}
                              </pre>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
