import { randomUUID } from 'node:crypto';
import { createReviewInput } from '../../../../test/factories/review';
import { createTrackInput } from '../../../../test/factories/track';
import { createApiTestApp, type ApiTestApp } from '../../../common/test/api-test-app';
import { seedRemoteProject } from '../../../common/test/remote-project.fixture';
import { EventsService } from '../../events/services/events.service';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';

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

  describe('comment author', () => {
    /** A project with agents. The fixture reuses one workspace name, which must be unique. */
    function seedAgents() {
      const seed = seedRemoteProject(api.sqlite);
      api.sqlite
        .prepare('UPDATE project_workspaces SET name = id WHERE id = ?')
        .run(seed.workspaceId);
      return seed;
    }
    async function comment(authorOf: (own: string, foreign: string) => object) {
      const [own, foreign] = [seedAgents(), seedAgents()];
      const review = await api.storage.createReview(createReviewInput(own.projectId));
      const response = await api.app.inject({
        method: 'POST',
        url: `/api/reviews/${review.id}/comments`,
        payload: { content: 'Comment', ...authorOf(own.leadAgentId, foreign.leadAgentId) },
      });
      return { response, stored: (await api.storage.listReviewComments(review.id)).items };
    }

    it('refuses an agent of another project and writes nothing', async () => {
      const { response, stored } = await comment((_own, authorAgentId) => ({
        authorType: 'agent',
        authorAgentId,
      }));
      expect(response.statusCode).toBe(400);
      expect(stored).toEqual([]);
    });

    it.each<[string, (own: string) => object, number]>([
      ['the user', () => ({}), 201],
      ['an own agent', (authorAgentId) => ({ authorType: 'agent', authorAgentId }), 201],
      ['an unknown ID', () => ({ authorType: 'agent', authorAgentId: randomUUID() }), 500],
    ])('answers as before for %s', async (_name, author, status) => {
      const { response, stored } = await comment(author);
      expect([response.statusCode, stored.length]).toEqual([status, status === 201 ? 1 : 0]);
    });
  });

  describe('changes in the project journal', () => {
    const PRIVATE = 'PRIVATE-MARKER';
    let publish: jest.SpiedFunction<EventsService['publish']>;

    beforeEach(() => {
      // Every publication fails: the journal must not depend on an event.
      publish = jest
        .spyOn(api.app.get(EventsService), 'publish')
        .mockRejectedValue(new Error('publish failed'));
    });
    afterEach(() => publish.mockRestore());

    async function send(
      method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
      path: string,
      payload?: object,
    ) {
      const response = await api.app.inject({ method, url: `/api/reviews${path}`, payload });
      expect(response.statusCode).toBeLessThan(300);
      return response.body ? response.json() : undefined;
    }
    const open = (input: object = {}): Promise<{ id: string }> =>
      send('POST', '', {
        projectId,
        title: `${PRIVATE} title`,
        description: `${PRIVATE} description`,
        baseRef: 'HEAD',
        headRef: 'WORKING_TREE',
        ...input,
      });
    const comment = (reviewId: string, input: object = {}): Promise<{ id: string }> =>
      send('POST', `/${reviewId}/comments`, { content: `${PRIVATE} comment`, ...input });

    /** The review entries, without their position. */
    function recorded(ofProject = projectId) {
      const journal = api.app.get(ProjectChangeJournal);
      const { generation } = journal.readAfter(ofProject, null, 0);
      const { entries } = journal.readAfter(ofProject, generation, 0);
      expect(JSON.stringify(entries)).not.toContain(PRIVATE);
      return entries
        .filter(({ kind }) => kind === 'review')
        .map(({ seq: _seq, at: _at, kind: _kind, ...entry }) => entry);
    }
    const status = (before: string | null, after: string) => ({ status: { before, after } });

    it('records each real status of a review once, with its track and epic', async () => {
      const track = await api.storage.createTrack(createTrackInput(projectId));
      const epic = await api.storage.createEpicForProject(projectId, {
        title: 'Epic',
        trackId: track.id,
      });
      const { id } = await open({ trackId: track.id, epicId: epic.id });
      await send('PUT', `/${id}`, { status: 'changes_requested', version: 1 });
      await send('PUT', `/${id}`, { status: 'approved', title: `${PRIVATE} new`, version: 2 });
      await send('PUT', `/${id}`, { status: 'approved', title: `${PRIVATE} newer`, version: 3 });
      await send('POST', `/${id}/close`, { version: 4 });
      await Promise.allSettled([send('DELETE', `/${id}`), send('DELETE', `/${id}`)]);

      const entry = { ref: id, trackId: track.id, related: { epicId: epic.id } };
      expect(recorded()).toEqual([
        { ...entry, code: 'created', changes: status(null, 'draft') },
        { ...entry, code: 'status_changed', changes: status('draft', 'changes_requested') },
        { ...entry, code: 'status_changed', changes: status('changes_requested', 'approved') },
        { ...entry, code: 'status_changed', changes: status('approved', 'closed') },
        { ...entry, code: 'deleted' },
      ]);
    });

    it('records comments, replies and their real status changes, and the ones a close removes', async () => {
      const { id } = await open();
      const first = await comment(id);
      const reply = await comment(id, { parentId: first.id });
      const third = await comment(id);
      const at = (commentId: string) => `/${id}/comments/${commentId}`;
      await send('PATCH', `${at(first.id)}/resolve`, { status: 'resolved', version: 1 });
      await send('PATCH', `${at(first.id)}/resolve`, { status: 'wont_fix', version: 2 });
      await send('PUT', at(first.id), { status: 'open', version: 3 });
      await send('PUT', at(first.id), { content: `${PRIVATE} edit`, version: 4 });
      await send('PUT', at(third.id), { status: 'resolved', version: 1 });
      await send('POST', `/${id}/close`, { version: 1 });

      const entry = { ref: id, trackId: null };
      const ofComment = (code: string, commentId: string) => ({
        ...entry,
        code,
        related: { commentId },
      });
      expect(recorded().slice(1)).toEqual([
        ofComment('comment_added', first.id),
        ofComment('comment_added', reply.id),
        ofComment('comment_added', third.id),
        ofComment('comment_resolved', first.id),
        ofComment('comment_reopened', first.id),
        ofComment('comment_resolved', third.id),
        { ...entry, code: 'status_changed', changes: status('draft', 'closed') },
        { ...entry, code: 'comments_removed', counters: { removed: 2 } },
      ]);
    });

    it('leaves out an epic of another project', async () => {
      const other = await project(randomUUID());
      const foreign = await api.storage.createEpicForProject(other.id, { title: 'E' });
      const { id } = await open({ epicId: foreign.id });
      expect(recorded()).toEqual([
        { ref: id, trackId: null, code: 'created', changes: status(null, 'draft') },
      ]);
      expect(recorded(other.id)).toEqual([]);
    });
  });
});
