import { eq, isNull, type SQL } from 'drizzle-orm';
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import type { TrackScope } from '../models/track-scope';

export function trackScopePredicate(column: AnySQLiteColumn, scope: TrackScope): SQL | undefined {
  if (scope === 'all') return undefined;
  return scope === 'main' ? isNull(column) : eq(column, scope.trackId);
}
