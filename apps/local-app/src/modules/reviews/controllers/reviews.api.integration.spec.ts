import { randomUUID } from 'node:crypto';
import { createReviewInput } from '../../../../test/factories/review';
import { createTrackInput } from '../../../../test/factories/track';
import { createApiTestApp, type ApiTestApp } from '../../../common/test/api-test-app';

describe('Review scopes over HTTP', () => {
  let api: ApiTestApp;
  let projectId: string;

  beforeAll(async () => {
    api = await createApiTestApp();
  });

  afterAll(async () => api?.close());

  const project = (name: string) =>
    api.storage.createProject({
      name,
      rootPath: `${api.rootDir}/${name}`,
      description: null,
      isTemplate: false,
    });

  beforeEach(async () => {
    projectId = (await project(randomUUID())).id;
  });

  const create = (trackId?: string | null) =>
    api.app.inject({
      method: 'POST',
      url: '/api/reviews',
      payload: { projectId, trackId, title: 'Review', baseRef: 'HEAD', headRef: 'WORKING_TREE' },
    });

  async function active(trackId?: string) {
    const response = await api.app.inject({
      method: 'GET',
      url: '/api/reviews/active',
      query: { projectId, ...(trackId && { trackId }) },
    });
    expect(response.statusCode).toBe(200);
    return response.json();
  }

  it('finds Main and track reviews past newer closed reviews and returns null after removal', async () => {
    const { id } = await api.storage.createTrack(createTrackInput(projectId));
    const main = await create();
    const track = await create(id);
    expect(main.statusCode).toBe(201);
    expect(main.json()).toMatchObject({ trackId: null });
    expect(track.statusCode).toBe(201);
    expect(track.json()).toMatchObject({ trackId: id });

    for (let i = 0; i < 101; i++) {
      await api.storage.createReview(createReviewInput(projectId, { status: 'closed' }));
    }
    expect(await active()).toMatchObject({ review: main.json() });
    expect(await active(id)).toMatchObject({ review: track.json() });
    await api.storage.deleteTrack(id);
    expect(await active(id)).toEqual({ review: null });
  });

  it('reports the track for unknown and cross-project IDs without inserting a review', async () => {
    const other = await project('other');
    const foreign = await api.storage.createTrack(createTrackInput(other.id));
    for (const id of [randomUUID(), foreign.id]) {
      const response = await create(id);
      expect(response.statusCode).toBe(404);
      expect(response.json().message).toContain('Track');
      expect(response.json().message).toContain(id);
    }
    expect((await api.storage.listReviews(projectId)).total).toBe(0);
  });

  it('refuses an inactive track before inserting a review', async () => {
    const track = await api.storage.createTrack(
      createTrackInput(projectId, 'old', { status: 'removing' }),
    );
    const response = await create(track.id);
    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('TRACK_NOT_ACTIVE');
    expect((await api.storage.listReviews(projectId)).total).toBe(0);
  });
});
