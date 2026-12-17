export type TrackScope = 'main' | 'all' | { trackId: string };

/** Main or exactly one track. */
export type SingleTrackScope = Exclude<TrackScope, 'all'>;

export function trackScopeFor(trackId: string | null | undefined): SingleTrackScope {
  return trackId == null ? 'main' : { trackId };
}

/** Row-level counterpart of `trackScopePredicate` for a record already loaded. */
export function isInTrackScope(trackId: string | null, scope: SingleTrackScope): boolean {
  return scope === 'main' ? trackId === null : trackId === scope.trackId;
}
