import { z } from 'zod';
import type { TrackScope } from './track-scope';

export const TrackQuerySchema = z
  .union([z.literal('main'), z.literal('all'), z.string().uuid()])
  .optional();

export function trackScopeFromQuery(query: unknown): TrackScope {
  const track = TrackQuerySchema.parse(query);
  if (track === undefined || track === 'main') return 'main';
  return track === 'all' ? 'all' : { trackId: track };
}
