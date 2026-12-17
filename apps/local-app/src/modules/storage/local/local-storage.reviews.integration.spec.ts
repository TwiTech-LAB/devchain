import { createReviewInput } from '../../../../test/factories/review';
import { createTrackInput } from '../../../../test/factories/track';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { LocalStorageService } from './local-storage.service';

describe('Review storage by track', () => {
  let database: ReturnType<typeof createTestDatabase>;
  let storage: LocalStorageService;
  let projectId: string;
  let trackId: string;

  beforeEach(async () => {
    database = createTestDatabase();
    storage = new LocalStorageService(database.db);
    const project = await storage.createProject({
      name: 'Reviews',
      rootPath: '/tmp/reviews',
      description: null,
      isTemplate: false,
    });
    projectId = project.id;
    trackId = (await storage.createTrack(createTrackInput(projectId))).id;
  });

  afterEach(() => database.sqlite.close());

  it('allows one non-closed review in Main and one per track', async () => {
    const other = await storage.createTrack(createTrackInput(projectId, 'other'));
    for (const scope of [null, trackId, other.id]) {
      const input = createReviewInput(projectId, { trackId: scope });
      await storage.createReview({ ...input, status: 'closed' });
      await storage.createReview(input);
      await expect(storage.createReview({ ...input, status: 'approved' })).rejects.toThrow(
        'UNIQUE constraint failed',
      );
    }
  });

  it('looks up the active review only in the requested project and scope', async () => {
    const main = await storage.createReview(createReviewInput(projectId));
    await storage.createReview(createReviewInput(projectId, { trackId, status: 'closed' }));
    expect(await storage.getActiveReview(projectId, trackId)).toBeNull();
    const active = await storage.createReview(
      createReviewInput(projectId, { trackId, status: 'changes_requested' }),
    );
    expect(await storage.getActiveReview(projectId, trackId)).toMatchObject({
      id: active.id,
      trackId,
    });
    expect(await storage.getActiveReview(projectId, null)).toMatchObject({
      id: main.id,
      trackId: null,
    });
    expect(await storage.getActiveReview(projectId, 'missing-track')).toBeNull();
    expect(await storage.getActiveReview('other-project', trackId)).toBeNull();
    expect(await storage.getActiveReview('other-project', null)).toBeNull();
  });

  it('keeps the review on direct track deletion', async () => {
    const review = await storage.createReview(createReviewInput(projectId, { trackId }));
    await storage.deleteTrack(trackId);
    expect(await storage.getReview(review.id)).toMatchObject({ status: 'closed', trackId: null });
  });

  it('never reopens a closed review, also after its track was removed', async () => {
    const review = await storage.createReview(createReviewInput(projectId, { trackId }));
    await storage.deleteTrack(trackId);
    const detached = await storage.getReview(review.id);
    for (const status of ['draft', 'pending', 'changes_requested', 'approved'] as const) {
      await expect(storage.updateReview(review.id, { status }, detached.version)).rejects.toThrow(
        'closed',
      );
    }
    expect(await storage.getReview(review.id)).toEqual(detached);

    // Closing again and editing other fields stay possible.
    const renamed = await storage.updateReview(
      review.id,
      { title: 'Kept history', status: 'closed' },
      detached.version,
    );
    expect(renamed).toMatchObject({ title: 'Kept history', status: 'closed', trackId: null });
  });

  it('cascades project deletion to Main and track reviews', async () => {
    await storage.createReview(createReviewInput(projectId));
    await storage.createReview(createReviewInput(projectId, { trackId }));
    await storage.deleteProject(projectId);
    expect((await storage.listReviews(projectId)).items).toEqual([]);
    expect(database.sqlite.pragma('foreign_key_check')).toEqual([]);
  });
});
