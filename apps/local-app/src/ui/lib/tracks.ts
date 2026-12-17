import { queryOptions } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import type { TrackDetails, TrackForkResult, TracksService } from '@/modules/tracks/tracks.service';
import { agentQueryKeys } from './agents';
import type { FetchFn } from './api-transport';
import { fetchJsonOrThrow } from './http-json';
import { fetchBranches } from './reviews';

export type {
  TrackDetails,
  TrackForkResult,
  TrackMergeResult,
} from '@/modules/tracks/tracks.service';

type MainStatusResult = Awaited<ReturnType<TracksService['getMainStatus']>>;
export type MainGitStatus = NonNullable<MainStatusResult['status']>;
type TrackPage = Awaited<ReturnType<TracksService['list']>>;
type EpicSummaryResult = Awaited<ReturnType<TracksService['listEpicSummary']>>;
export type TrackEpicSummary = EpicSummaryResult['items'][number];
type TrackCreateResult = Awaited<ReturnType<TracksService['create']>>;
type CreateTrackInput = Parameters<TracksService['create']>[1];

// Keep the existing per-tab Chat key so both pages also restore earlier selections.
function selectionKey(projectId: string): string {
  return `chat-track:${projectId}`;
}

export function readTrackSelection(projectId: string): string | undefined {
  try {
    return sessionStorage.getItem(selectionKey(projectId)) ?? undefined;
  } catch {
    return undefined;
  }
}

export function saveTrackSelection(projectId: string, track: string): void {
  if (track === 'all') return;
  try {
    sessionStorage.setItem(selectionKey(projectId), track);
  } catch {
    // Both pages still support local selection when browser storage is disabled.
  }
}

/** Tracks with a usable checkout. Creating, failed and removing tracks are left out. */
export function activeTracks(tracks: TrackDetails[]): TrackDetails[] {
  return tracks.filter(({ status }) => status === 'active');
}

export const tracksQueryKeys = {
  project: <T extends string | null>(projectId: T) => ['tracks', projectId] as const,
  list: <T extends string | null>(projectId: T) =>
    [...tracksQueryKeys.project(projectId), 'list'] as const,
  mainStatus: (projectId: string) =>
    [...tracksQueryKeys.project(projectId), 'main-status'] as const,
  epicSummary: (projectId: string) =>
    [...tracksQueryKeys.project(projectId), 'epic-summary'] as const,
  baseBranches: (projectId: string) => [...tracksQueryKeys.project(projectId), 'branches'] as const,
};

export function cacheCreatedTrack(
  queryClient: QueryClient,
  projectId: string,
  track: TrackDetails,
) {
  queryClient.setQueryData<TrackDetails[]>(tracksQueryKeys.list(projectId), (previous) => [
    ...(previous ?? []).filter((item) => item.id !== track.id),
    track,
  ]);
}

/** The reads of every page that a track change, or a missed track event, can alter. */
export function trackRosterQueryKeys(projectId: string) {
  return [[...tracksQueryKeys.list(projectId)], [...agentQueryKeys.project(projectId)]];
}

export async function refreshTrackRoster(
  queryClient: QueryClient,
  projectId: string,
): Promise<void> {
  // Invalidation alone joins a pending first read, which may predate the track change.
  await Promise.all(
    trackRosterQueryKeys(projectId).map(async (queryKey) => {
      await queryClient.cancelQueries({ queryKey });
      await queryClient.invalidateQueries({ queryKey });
    }),
  );
}

async function fetchTracks(fetchFn: FetchFn, projectId: string): Promise<TrackPage['items']> {
  const params = new URLSearchParams({ projectId });
  const items: TrackPage['items'] = [];
  let total: number;
  do {
    params.set('offset', String(items.length));
    const page = await fetchJsonOrThrow<TrackPage>(
      `/api/tracks?${params}`,
      {},
      'Failed to load tracks',
      fetchFn,
    );
    items.push(...page.items);
    total = page.total;
    if (page.items.length === 0) break;
  } while (items.length < total);
  return items;
}

export const trackQueries = {
  list: (fetchFn: FetchFn, projectId: string | null) =>
    queryOptions({
      queryKey: tracksQueryKeys.list(projectId),
      queryFn: () => fetchTracks(fetchFn, projectId!),
      enabled: Boolean(projectId),
    }),
  mainStatus: (fetchFn: FetchFn, projectId: string) =>
    queryOptions({
      queryKey: tracksQueryKeys.mainStatus(projectId),
      queryFn: async ({ signal }) => {
        const { status } = await fetchJsonOrThrow<MainStatusResult>(
          `/api/tracks/main-status?${new URLSearchParams({ projectId })}`,
          { signal },
          'Failed to load Main status',
          fetchFn,
        );
        return status;
      },
      retry: false,
      gcTime: 0,
      refetchInterval: 60_000,
      refetchOnWindowFocus: 'always',
    }),
  epicSummary: (fetchFn: FetchFn, projectId: string) =>
    queryOptions({
      queryKey: tracksQueryKeys.epicSummary(projectId),
      queryFn: async ({ signal }) => {
        const { items } = await fetchJsonOrThrow<EpicSummaryResult>(
          `/api/tracks/epic-summary?${new URLSearchParams({ projectId })}`,
          { signal },
          'Failed to load parent epics',
          fetchFn,
        );
        return items;
      },
      refetchInterval: 60_000,
      // OtherTrackAgents pairs visibility changes with native window focus.
      refetchOnWindowFocus: false,
    }),
  baseBranches: (fetchFn: FetchFn, projectId: string) =>
    queryOptions({
      queryKey: tracksQueryKeys.baseBranches(projectId),
      queryFn: () => fetchBranches(fetchFn, projectId),
    }),
};

export function createTrack(
  fetchFn: FetchFn,
  projectId: string,
  input: CreateTrackInput,
): Promise<TrackCreateResult> {
  return fetchJsonOrThrow(
    '/api/tracks',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...input, projectId }),
    },
    'Failed to create track',
    fetchFn,
  );
}

function trackActionUrl(trackId: string): string {
  return `/api/tracks/${encodeURIComponent(trackId)}`;
}

function postTrackAction<T>(
  fetchFn: FetchFn,
  action: 'merge' | 'conflict-brief' | 'restore' | 'retry',
  trackId: string,
  projectId: string,
  input?: { expectedHead: string; removeAfterMerge: boolean },
): Promise<T> {
  return fetchJsonOrThrow(
    `${trackActionUrl(trackId)}/${action}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, ...input }),
    },
    'Track request failed',
    fetchFn,
  );
}

export function mergeTrack(
  fetchFn: FetchFn,
  projectId: string,
  trackId: string,
  expectedHead: string,
  removeAfterMerge: boolean,
): ReturnType<TracksService['merge']> {
  return postTrackAction(fetchFn, 'merge', trackId, projectId, { expectedHead, removeAfterMerge });
}

export function sendTrackConflictBrief(
  fetchFn: FetchFn,
  projectId: string,
  trackId: string,
): ReturnType<TracksService['sendConflictBrief']> {
  return postTrackAction(fetchFn, 'conflict-brief', trackId, projectId);
}

export function restoreTrack(
  fetchFn: FetchFn,
  projectId: string,
  trackId: string,
): ReturnType<TracksService['restore']> {
  return postTrackAction(fetchFn, 'restore', trackId, projectId);
}

export function retryTrack(
  fetchFn: FetchFn,
  projectId: string,
  trackId: string,
): ReturnType<TracksService['retry']> {
  return postTrackAction(fetchFn, 'retry', trackId, projectId);
}

export function removeTrack(
  fetchFn: FetchFn,
  projectId: string,
  trackId: string,
  discard: boolean,
): ReturnType<TracksService['remove']> {
  const params = new URLSearchParams({ projectId });
  if (discard) params.set('discard', 'true');
  return fetchJsonOrThrow(
    `${trackActionUrl(trackId)}?${params}`,
    { method: 'DELETE' },
    'Could not remove track',
    fetchFn,
  );
}

export type TrackForkSource = Parameters<TracksService['forkAvailability']>[0];
export type TrackForkRequest = Parameters<TracksService['forkSession']>[0];

export function trackForkAvailability(fetchFn: FetchFn, source: TrackForkSource) {
  return queryOptions({
    queryKey: [...tracksQueryKeys.project(source.projectId), 'fork-availability', source],
    queryFn: ({ signal }) =>
      fetchJsonOrThrow<Awaited<ReturnType<TracksService['forkAvailability']>>>(
        `/api/tracks/fork-session/availability?${new URLSearchParams({ ...source })}`,
        { signal },
        'Unable to check fork availability',
        fetchFn,
      ),
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
}

export function forkIntoTrack(
  fetchFn: FetchFn,
  request: TrackForkRequest,
): Promise<TrackForkResult> {
  return fetchJsonOrThrow(
    '/api/tracks/fork-session',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    },
    'Unable to fork into a new track',
    fetchFn,
  );
}
