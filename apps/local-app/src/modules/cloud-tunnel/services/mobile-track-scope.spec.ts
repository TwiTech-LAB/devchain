import { NotFoundError } from '../../../common/errors/error-types';
import type { Track } from '../../storage/models/domain.models';
import { resolveMobileTrackScope } from './mobile-track-scope';

describe('resolveMobileTrackScope', () => {
  const track: Track = {
    id: 'track',
    projectId: 'project',
    name: 'Fix',
    slug: 'fix',
    branch: 'devchain/fix',
    baseBranch: 'main',
    baseSha: 'abc',
    status: 'failed',
    ownerAgentId: 'owner',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };
  const storage = {
    async getTrack(id: string) {
      if (id !== track.id) throw new NotFoundError('Track', id);
      return track;
    },
  };

  it('defaults to Main when no track is requested', async () => {
    await expect(resolveMobileTrackScope(storage, track.projectId)).resolves.toEqual({
      trackScope: 'main',
      track: null,
    });
  });

  it('returns the scoped record even when the checkout is inactive', async () => {
    await expect(resolveMobileTrackScope(storage, track.projectId, track.id)).resolves.toEqual({
      trackScope: { trackId: track.id },
      track,
    });
  });

  it.each([
    [track.projectId, 'missing'],
    ['another-project', track.id],
  ])('refuses %s/%s with the same track error', async (projectId, trackId) => {
    await expect(resolveMobileTrackScope(storage, projectId, trackId)).rejects.toMatchObject({
      details: { code: 'TRACK_NOT_FOUND' },
    });
  });

  it('propagates storage failures', async () => {
    const failure = new Error('Database unavailable');
    const unavailable = {
      getTrack: async () => {
        throw failure;
      },
    };
    await expect(resolveMobileTrackScope(unavailable, track.projectId, track.id)).rejects.toBe(
      failure,
    );
  });
});
