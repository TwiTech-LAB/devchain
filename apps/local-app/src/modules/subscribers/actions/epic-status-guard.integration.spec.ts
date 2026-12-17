import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createTrackInput } from '../../../../test/factories/track';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import type { Status } from '../../storage/models/domain.models';
import type { SingleTrackScope } from '../../storage/models/track-scope';
import { resolveStatusGuard, type BlockingStatus } from './epic-status-guard';

/**
 * The same labels hold epics on Main, track A and track B:
 *   Main: Idle parent → Active child; Review(1) parent → Idle child; Hidden parent → Active child
 *   A:    Active; Hidden parent → Review(2) child
 *   B:    Active ×2; Review(1); Review(2)
 * "Guard Review" names two statuses, so one label can block through either.
 */
describe('resolveStatusGuard track scope (SQLite)', () => {
  const LABELS = 'Guard Active, Guard Review';
  let sqlite: Database.Database;
  let storage: LocalStorageService;
  let projectId: string;
  let active: Status;
  let review1: Status;
  let review2: Status;
  let idle: Status;
  let trackA: SingleTrackScope;
  let trackB: SingleTrackScope;

  function entry(status: Status, label: string, count: number): BlockingStatus {
    return { statusId: status.id, label, count };
  }

  /** The guard orders matches of one label by status id. */
  function reviewEntries(counts: Map<Status, number>): BlockingStatus[] {
    return [...counts]
      .filter(([, count]) => count > 0)
      .map(([status, count]) => entry(status, 'Guard Review', count))
      .sort((left, right) => (left.statusId < right.statusId ? -1 : 1));
  }

  beforeAll(async () => {
    sqlite = createTestDatabase().sqlite;
    storage = new LocalStorageService(drizzle(sqlite));
    const project = await storage.createProject({
      name: 'Guard scope fixture',
      description: null,
      rootPath: '/test/guard-scope',
      isTemplate: false,
    });
    projectId = project.id;

    const status = (label: string, position: number, mcpHidden = false) =>
      storage.createStatus({ projectId, label, color: '#123456', position, mcpHidden });
    active = await status('Guard Active', 100);
    review1 = await status('Guard Review', 101);
    review2 = await status('Guard Review', 102);
    idle = await status('Guard Idle', 103);
    const hidden = await status('Guard Hidden', 104, true);

    const a = await storage.createTrack(createTrackInput(projectId, 'guard-a'));
    const b = await storage.createTrack(createTrackInput(projectId, 'guard-b'));
    trackA = { trackId: a.id };
    trackB = { trackId: b.id };

    const epic = async (
      trackId: string | null,
      statusId: string,
      parentId: string | null = null,
    ): Promise<string> =>
      (
        await storage.createEpicForProject(projectId, {
          title: `epic ${statusId}`,
          trackId,
          statusId,
          parentId,
        })
      ).id;

    await epic(null, active.id, await epic(null, idle.id));
    await epic(null, idle.id, await epic(null, review1.id));
    await epic(null, active.id, await epic(null, hidden.id));

    await epic(a.id, active.id);
    await epic(a.id, review2.id, await epic(a.id, hidden.id));

    await epic(b.id, active.id);
    await epic(b.id, active.id);
    await epic(b.id, review1.id);
    await epic(b.id, review2.id);
  });

  afterAll(() => {
    sqlite.close();
  });

  it('counts a visible child and a visible parent on Main, not hidden descendants or tracks', async () => {
    await expect(resolveStatusGuard(storage, projectId, 'main', LABELS)).resolves.toEqual({
      ok: true,
      blocking: [
        entry(active, 'Guard Active', 1),
        ...reviewEntries(
          new Map([
            [review1, 1],
            [review2, 0],
          ]),
        ),
      ],
    });
  });

  it('counts only track A epics and excludes the descendant of a hidden parent', async () => {
    await expect(resolveStatusGuard(storage, projectId, trackA, LABELS)).resolves.toEqual({
      ok: true,
      blocking: [entry(active, 'Guard Active', 1)],
    });
  });

  it('counts only track B epics across both statuses that share a label', async () => {
    await expect(resolveStatusGuard(storage, projectId, trackB, LABELS)).resolves.toEqual({
      ok: true,
      blocking: [
        entry(active, 'Guard Active', 2),
        ...reviewEntries(
          new Map([
            [review1, 1],
            [review2, 1],
          ]),
        ),
      ],
    });
  });

  it('returns no blockers when every count in the scope is zero', async () => {
    await expect(
      resolveStatusGuard(storage, projectId, trackA, 'Guard Idle, Guard Hidden'),
    ).resolves.toEqual({ ok: true, blocking: [] });
  });
});
