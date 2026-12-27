import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query';
import type {
  AnalyticsGatesDto,
  AnalyticsReviewRequestDto,
  AnalyticsReviewRoundDto,
  AnalyticsReviewTimelineItemDto,
  AnalyticsUsageDto,
  AnalyticsAgentTimeDto,
  AnalyticsWorkDetailDto,
  AnalyticsWorkUsageDto,
  AnalyticsSpendDto,
  AnalyticsSpendEpicDto,
  AnalyticsWorkItemDto,
} from '@/modules/analytics/analytics.dto';
import {
  DAY_MS,
  type QuickTab,
  type SpendFilter,
  type SpendMeasure,
} from '@/ui/lib/analytics-quick';
import { fetchJsonOrThrow, type FetchFn } from '@/ui/lib/http-json';
import { ParamKeyMap } from '@/ui/lib/url-filters';

export type {
  AnalyticsGatesDto,
  AnalyticsReviewRequestDto,
  AnalyticsReviewRoundDto,
  AnalyticsReviewTimelineItemDto,
  AnalyticsUsageDto,
  AnalyticsAgentTimeDto,
  AnalyticsWorkUsageDto,
  AnalyticsSpendDto,
  AnalyticsSpendEpicDto,
  AnalyticsWorkDetailDto,
  AnalyticsWorkItemDto,
};

export const ANALYTICS_PERIODS = ['7d', '30d', '90d', 'all'] as const;
export type AnalyticsPeriod = (typeof ANALYTICS_PERIODS)[number];
export const DEFAULT_ANALYTICS_PERIOD: AnalyticsPeriod = '30d';
const PERIOD_DAYS: Record<Exclude<AnalyticsPeriod, 'all'>, number> = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
};

/** `main`, `all` or a track ID. */
export type AnalyticsTrack = string;

/** The page's own URL keys. A project change removes all of them. */
export const ANALYTICS_PARAM_KEYS = {
  track: ParamKeyMap.track,
  period: 'period',
  tab: 'tab',
  measure: 'measure',
  filter: 'filter',
  phase: 'phase',
  state: 'state',
  q: 'q',
  asOf: 'asOf',
} as const;

export interface AnalyticsUrlState {
  track: AnalyticsTrack | null;
  period: AnalyticsPeriod;
  tab: QuickTab;
  measure: SpendMeasure;
  filter: SpendFilter | null;
  phase: string | null;
  state: string | null;
  q: string | null;
  /** The end of the window that the reads of the page use. */
  asOf: string | null;
}

const DEFAULTS = {
  period: DEFAULT_ANALYTICS_PERIOD,
  tab: 'total',
  measure: 'cost',
} as const satisfies Partial<AnalyticsUrlState>;

const NAMED_FILTERS: Record<string, SpendFilter> = {
  'no-remediation': { kind: 'remediation', group: 'none' },
  'needed-remediation': { kind: 'remediation', group: 'needed' },
  open: { kind: 'open' },
  unclassified: { kind: 'unclassified' },
};

function writeFilter(filter: SpendFilter): string {
  switch (filter.kind) {
    case 'finished':
      return `${filter.unit}:${filter.start.slice(0, 10)}`;
    case 'model':
      return `model:${filter.model}`;
    case 'remediation':
      return filter.group === 'none' ? 'no-remediation' : 'needed-remediation';
    default:
      return filter.kind;
  }
}

/** Null for a value that this version does not write, such as a filter of an old link. */
function readFilter(text: string | null): SpendFilter | null {
  if (!text) return null;
  if (Object.hasOwn(NAMED_FILTERS, text)) return NAMED_FILTERS[text];
  const [, kind, value] = /^(day|week|model):(.+)$/.exec(text) ?? [];
  if (kind === 'model') return { kind, model: value };
  const start = `${value}T00:00:00.000Z`;
  if ((kind !== 'day' && kind !== 'week') || Number.isNaN(Date.parse(start))) return null;
  return { kind: 'finished', start, unit: kind };
}

export function readAnalyticsParams(params: URLSearchParams): AnalyticsUrlState {
  const period = params.get(ANALYTICS_PARAM_KEYS.period);
  const tab = params.get(ANALYTICS_PARAM_KEYS.tab);
  const asOf = Date.parse(params.get(ANALYTICS_PARAM_KEYS.asOf) ?? '');
  return {
    track: params.get(ANALYTICS_PARAM_KEYS.track) || null,
    period: (ANALYTICS_PERIODS as readonly string[]).includes(period ?? '')
      ? (period as AnalyticsPeriod)
      : DEFAULT_ANALYTICS_PERIOD,
    tab: tab === 'remediation' || tab === 'models' ? tab : DEFAULTS.tab,
    measure: params.get(ANALYTICS_PARAM_KEYS.measure) === 'tokens' ? 'tokens' : DEFAULTS.measure,
    filter: readFilter(params.get(ANALYTICS_PARAM_KEYS.filter)),
    phase: params.get(ANALYTICS_PARAM_KEYS.phase) || null,
    state: params.get(ANALYTICS_PARAM_KEYS.state) || null,
    q: params.get(ANALYTICS_PARAM_KEYS.q) || null,
    asOf: Number.isFinite(asOf) ? new Date(asOf).toISOString() : null,
  };
}

/** Returns new params. A null value removes the key; a default value is written as absent. */
export function writeAnalyticsParams(
  params: URLSearchParams,
  changes: Partial<AnalyticsUrlState>,
): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const [field, value] of Object.entries(changes) as [keyof AnalyticsUrlState, unknown][]) {
    const key = ANALYTICS_PARAM_KEYS[field];
    const text = field === 'filter' && changes.filter ? writeFilter(changes.filter) : value;
    if (text === null || text === undefined || text === DEFAULTS[field as keyof typeof DEFAULTS])
      next.delete(key);
    else next.set(key, String(text));
  }
  return next;
}

/** A new window end. It is always later than `previous`, so a refresh always starts a new set. */
export function nextAsOf(previous?: string | null): string {
  const now = Date.now();
  return new Date(previous ? Math.max(now, Date.parse(previous) + 1) : now).toISOString();
}

/** Midnight UTC of the day of `at`, moved by whole days. */
const utcDay = (at: number, days = 0) =>
  new Date((Math.floor(at / DAY_MS) + days) * DAY_MS).toISOString();

/** The start of a period of whole UTC days that ends with the day of `now`. */
export function periodRange(period: AnalyticsPeriod, now = Date.now()): { from?: string } {
  if (period === 'all') return {};
  return { from: utcDay(now, 1 - PERIOD_DAYS[period]) };
}

const dayFormat = new Intl.DateTimeFormat(undefined, {
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
});
const fullDayFormat = new Intl.DateTimeFormat(undefined, {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});

export function formatUtcDay(iso: string | number): string {
  return dayFormat.format(new Date(iso));
}

export function formatUtcDate(iso: string | number): string {
  return fullDayFormat.format(new Date(iso));
}

export function periodLabel(period: AnalyticsPeriod, now = Date.now()): string {
  const { from } = periodRange(period, now);
  if (!from) return 'All time';
  return `${formatUtcDay(from)} – ${formatUtcDate(now)}`;
}

export function formatElapsed(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  if (days) return hours ? `${days}d ${hours}h` : `${days}d`;
  if (hours) return rest ? `${hours}h ${rest}m` : `${hours}h`;
  return `${rest}m`;
}

export interface AnalyticsScope {
  projectId: string;
  track: AnalyticsTrack;
  period: AnalyticsPeriod;
  /** The reviews and the sessions end at this time; the spend, at the end of its UTC day. */
  asOf: string;
}

const USAGE_PAGE_SIZE = 50;

/** The number of rows loaded into one list, for the query key that it was loaded with. */
export interface ListExtent {
  key: string;
  rows: number;
}
export interface AnalyticsExtent {
  usage?: ListExtent;
}
/** Writes URL changes of the page; `replace` replaces the history entry. */
export type AnalyticsUpdate = (changes: Partial<AnalyticsUrlState>, replace?: boolean) => void;
/** Remembers the loaded rows of one list in the history entry. */
export type SetAnalyticsExtent = (list: keyof AnalyticsExtent, value: ListExtent) => void;

export const analyticsQueryKeys = {
  all: ['analytics'] as const,
  project: (projectId: string) => [...analyticsQueryKeys.all, projectId] as const,
  /** One key for each UTC day, so a refresh within the day keeps the last numbers. */
  spend: ({ projectId, track, period, asOf }: AnalyticsScope) =>
    [
      ...analyticsQueryKeys.project(projectId),
      'spend',
      track,
      period,
      utcDay(Date.parse(asOf)),
    ] as const,
  gates: ({ projectId, track, period, asOf }: AnalyticsScope) =>
    [...analyticsQueryKeys.project(projectId), 'gates', track, period, asOf] as const,
  detail: (projectId: string, track: AnalyticsTrack, epicId: string) =>
    [...analyticsQueryKeys.project(projectId), 'detail', track, epicId] as const,
  usage: ({ projectId, track, period, asOf }: AnalyticsScope, backend: string) =>
    [...analyticsQueryKeys.project(projectId), 'usage', backend, track, period, asOf] as const,
  workUsage: (projectId: string, backend: string, track: AnalyticsTrack, epicId: string) =>
    [...analyticsQueryKeys.project(projectId), 'work-usage', backend, track, epicId] as const,
};

const live = { refetchInterval: 60_000, refetchOnWindowFocus: true } as const;

function scopeParams({ projectId, track, period, asOf }: AnalyticsScope, to = asOf) {
  return new URLSearchParams({
    projectId,
    track,
    ...periodRange(period, Date.parse(asOf)),
    to,
  });
}

// Keyset pages: a refetch reads each later page after the fresh end of the page before it.
function pageParams(params: URLSearchParams, cursor: string | null) {
  params.set('limit', String(USAGE_PAGE_SIZE));
  if (cursor) params.set('cursor', cursor);
  return params;
}

export const analyticsQueries = {
  spend: (fetchFn: FetchFn, scope: AnalyticsScope) =>
    queryOptions({
      queryKey: analyticsQueryKeys.spend(scope),
      queryFn: ({ signal }) =>
        fetchJsonOrThrow<AnalyticsSpendDto>(
          `/api/analytics/spend?${scopeParams(scope, utcDay(Date.parse(scope.asOf), 1))}`,
          { signal },
          'Failed to load analytics',
          fetchFn,
        ),
      ...live,
    }),
  gates: (fetchFn: FetchFn, scope: AnalyticsScope) =>
    queryOptions({
      queryKey: analyticsQueryKeys.gates(scope),
      queryFn: ({ signal }) =>
        fetchJsonOrThrow<AnalyticsGatesDto>(
          `/api/analytics/gates?${scopeParams(scope)}`,
          { signal },
          'Failed to load reviews',
          fetchFn,
        ),
      ...live,
    }),
  detail: (fetchFn: FetchFn, projectId: string, track: AnalyticsTrack, epicId: string) =>
    queryOptions({
      queryKey: analyticsQueryKeys.detail(projectId, track, epicId),
      queryFn: ({ signal }) =>
        fetchJsonOrThrow<AnalyticsWorkDetailDto>(
          `/api/analytics/work/${encodeURIComponent(epicId)}?${new URLSearchParams({ projectId, track })}`,
          { signal },
          'Failed to load the phase history',
          fetchFn,
        ),
      ...live,
    }),
  usage: (fetchFn: FetchFn, scope: AnalyticsScope, backend: string) =>
    infiniteQueryOptions({
      queryKey: analyticsQueryKeys.usage(scope, backend),
      initialPageParam: null as string | null,
      queryFn: ({ signal, pageParam }) =>
        fetchJsonOrThrow<AnalyticsUsageDto>(
          `/api/analytics/usage?${pageParams(scopeParams(scope), pageParam)}`,
          { signal },
          'Failed to load usage',
          fetchFn,
        ),
      getNextPageParam: (page) => page.nextCursor ?? undefined,
      ...live,
    }),
  workUsage: (
    fetchFn: FetchFn,
    projectId: string,
    backend: string,
    track: AnalyticsTrack,
    epicId: string,
  ) =>
    queryOptions({
      queryKey: analyticsQueryKeys.workUsage(projectId, backend, track, epicId),
      queryFn: ({ signal }) =>
        fetchJsonOrThrow<AnalyticsWorkUsageDto>(
          `/api/analytics/work/${encodeURIComponent(epicId)}/usage?${new URLSearchParams({ projectId, track })}`,
          { signal },
          'Failed to load usage',
          fetchFn,
        ),
      ...live,
    }),
};

const timeFormat = new Intl.DateTimeFormat(undefined, {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'UTC',
});

/** Day and 24-hour time in UTC. */
export function formatUtcTime(iso: string): string {
  return timeFormat.format(new Date(iso));
}

export const shortEpicId = (id: string) => id.slice(0, 8);

/** A count and its noun: `1 task`, `2 tasks`. */
export const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;
