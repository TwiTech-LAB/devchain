import { NotFoundError, ValidationError } from '../../../common/errors/error-types';
import type { TrackStorage } from '../../storage/interfaces/storage.interface';
import type { Track } from '../../storage/models/domain.models';
import type { TrackScope } from '../../storage/models/track-scope';

export async function resolveMobileTrackScope(
  storage: Pick<TrackStorage, 'getTrack'>,
  projectId: string,
  trackId?: string,
): Promise<{ trackScope: Exclude<TrackScope, 'all'>; track: Track | null }> {
  if (trackId === undefined) return { trackScope: 'main', track: null };

  const track = await storage.getTrack(trackId).catch((error: unknown) => {
    if (error instanceof NotFoundError) return null;
    throw error;
  });
  if (!track || track.projectId !== projectId) {
    throw new ValidationError('Track not found', { code: 'TRACK_NOT_FOUND' });
  }
  return { trackScope: { trackId }, track };
}
