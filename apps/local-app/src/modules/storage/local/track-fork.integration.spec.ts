// Migrated SQLite exercises the request key, transactional rollback and session deletion rules.
import { randomUUID } from 'node:crypto';
import { ConflictError } from '../../../common/errors/error-types';
import { seedRemoteProject } from '../../../common/test/remote-project.fixture';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import type { TrackForkRequest } from '../models/domain.models';
import { LocalStorageService } from './local-storage.service';

describe('Track fork storage', () => {
  let database: ReturnType<typeof createTestDatabase>;
  let storage: LocalStorageService;
  let seed: ReturnType<typeof seedRemoteProject>;
  let request: TrackForkRequest;
  const checkout = {
    id: 'destination',
    slug: 'feature',
    branch: 'track/feature',
    baseBranch: 'main',
    baseSha: 'deadbeef',
  };

  beforeEach(() => {
    database = createTestDatabase();
    storage = new LocalStorageService(database.db);
    seed = seedRemoteProject(database.sqlite);
    request = {
      projectId: seed.projectId,
      requestId: randomUUID(),
      sourceSessionId: seed.sessionId,
      expectedAgentId: seed.leadAgentId,
      name: 'Feature',
    };
  });

  afterEach(() => {
    database.sqlite.close();
  });

  it('reserves once per project and matches the original inputs after checkout changes', async () => {
    const [first, duplicate] = await Promise.all([
      storage.reserveTrackFork(request, checkout),
      storage.reserveTrackFork(request, { ...checkout, id: 'other' }),
    ]);
    expect(duplicate).toEqual(first);
    const { projectId } = request;
    const track = await storage.updateTrack(first.track.id, {
      name: 'Renamed',
      baseBranch: 'next',
    });
    expect(Object.keys(track).sort()).toEqual([
      'baseBranch',
      'baseSha',
      'branch',
      'createdAt',
      'id',
      'name',
      'ownerAgentId',
      'projectId',
      'slug',
      'status',
      'updatedAt',
    ]);
    expect(await storage.getTrack(track.id)).toEqual(track);
    expect(await storage.getTrackBySlug(projectId, checkout.slug)).toEqual(track);
    expect(await storage.listTracks(projectId)).toEqual([track]);
    expect(await storage.findTrackFork(request)).toEqual({
      track,
      copiedAgentId: null,
      childSessionId: null,
    });
    const other = await storage.createProject({
      name: 'Other',
      rootPath: '/tmp/other',
      description: null,
      isTemplate: false,
    });
    const scoped = {
      ...request,
      projectId: other.id,
      sourceSessionId: randomUUID(),
      expectedAgentId: randomUUID(),
    };
    expect(await storage.findTrackFork(scoped)).toBeNull();
    expect((await storage.reserveTrackFork(scoped, { ...checkout, id: 'other' })).track.id).toBe(
      'other',
    );
  });

  it.each([
    { name: 'feature' },
    { baseBranch: 'main' },
    { sourceSessionId: 'other' },
    { expectedAgentId: 'other' },
  ])('refuses reuse with changed input %j', async (change) => {
    const first = await storage.reserveTrackFork(request, checkout);
    const conflict = { ...request, ...change };
    await expect(storage.findTrackFork(conflict)).rejects.toBeInstanceOf(ConflictError);
    await expect(storage.reserveTrackFork(conflict, checkout)).rejects.toBeInstanceOf(
      ConflictError,
    );
    expect(await storage.findTrackFork(request)).toEqual(first);
  });

  function activate(sourceId = request.expectedAgentId) {
    const copy = storage.createAgentInTransaction({
      projectId: seed.projectId,
      trackId: checkout.id,
      profileId: seed.profileId,
      providerConfigId: seed.configId,
      name: 'Different display name',
    });
    storage.activateTrackInTransaction(checkout.id, {
      branch: checkout.branch,
      baseBranch: checkout.baseBranch,
      baseSha: checkout.baseSha,
      ownerAgentId: null,
      disabledAgentIds: [],
      agentCopies: new Map([[sourceId, copy]]),
    });
    return copy.id;
  }

  function bind(childId: string, agentId: string) {
    database.sqlite
      .prepare(
        `INSERT INTO sessions
          (id, parent_session_id, agent_id, status, started_at, created_at, updated_at)
         VALUES (?, ?, ?, 'stopped', 'now', 'now', 'now')`,
      )
      .run(childId, seed.sessionId, agentId);
    storage.bindTrackForkChildInTransaction(checkout.id, childId);
  }

  it('preserves the reservation when the requested Main agent is missing from the copy map', async () => {
    const reserved = await storage.reserveTrackFork(request, checkout);
    await expect(
      storage.runInSyncTransaction(() => activate(seed.memberAgentId)),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await storage.findTrackFork(request)).toEqual(reserved);
    const copiedAgentId = await storage.runInSyncTransaction(activate);
    expect(await storage.findTrackFork(request)).toMatchObject({
      track: { status: 'active' },
      copiedAgentId,
      childSessionId: null,
    });
  });

  it('rolls the child and binding back together and refuses a different agent or second child', async () => {
    await storage.reserveTrackFork(request, checkout);
    const copy = await storage.runInSyncTransaction(activate);
    const active = await storage.findTrackFork(request);
    await expect(
      storage.runInSyncTransaction(() => bind('child', seed.memberAgentId)),
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      storage.runInSyncTransaction(() => {
        bind('child', copy);
        throw new Error('bind failed');
      }),
    ).rejects.toThrow('bind failed');
    expect(await storage.findTrackFork(request)).toEqual(active);
    await storage.runInSyncTransaction(() => bind('child', copy));
    await expect(
      storage.runInSyncTransaction(() => bind('replacement', copy)),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await storage.findTrackFork(request)).toMatchObject({ childSessionId: 'child' });
  });

  it('retains the exact copy and child through parent deletion until track removal', async () => {
    const {
      track: { id },
    } = await storage.reserveTrackFork(request, checkout);
    const { sqlite } = database;
    const copiedAgentId = await storage.runInSyncTransaction(activate);
    await storage.runInSyncTransaction(() => bind('child', copiedAgentId));
    sqlite.prepare('DELETE FROM sessions WHERE id = ?').run(seed.sessionId);
    expect(await storage.findTrackFork(request)).toMatchObject({
      copiedAgentId,
      childSessionId: 'child',
    });
    await storage.updateTrack(id, { status: 'removing' });
    await storage.runInSyncTransaction(() => storage.deleteTrackStackInTransaction(id));
    expect(await storage.findTrackFork(request)).toBeNull();
    expect(sqlite.prepare("SELECT id FROM sessions WHERE id = 'child'").all()).toEqual([]);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
  });
});
