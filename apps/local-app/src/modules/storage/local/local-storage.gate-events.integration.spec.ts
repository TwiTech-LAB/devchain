import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { ProjectFrozenError } from '../../../common/errors/error-types';
import { replicaSeeder, ensureProvider, T } from '../../remotes/replica/__fixtures__/replica-seed';
import { ProjectWriteGate } from '../write-gate/project-write-gate';
import type { GateRequest } from '../models/gate-event';
import { LocalStorageService } from './local-storage.service';

// Only migrated SQLite exercises partial uniqueness, synchronous ownership and rollback together.
describe('gate event storage', () => {
  let sqlite: Database.Database;
  let storage: LocalStorageService;
  let gate: ProjectWriteGate;
  const actor = { projectId: 'A', agentId: 'sender', sessionId: 'session' };
  const root = { epicId: 'remediation', phaseRootId: 'phase' };
  const request: GateRequest = {
    ...actor,
    attemptId: 'dispatch',
    epics: [root],
    recipientIds: ['recipient'],
  };
  const append = (input = request) =>
    storage.runInSyncTransaction(() => storage.appendGateRequestInTransaction(input));
  beforeEach(() => {
    const db = createTestDatabase();
    sqlite = db.sqlite;
    gate = new ProjectWriteGate();
    storage = new LocalStorageService(db.db, undefined, undefined, gate);
    const seed = replicaSeeder(sqlite);
    seed.seedProject('A');
    seed.seedProject('B');
    seed.seedProfile('profile', 'A', ensureProvider(sqlite, 'provider', 'claude', null));
    seed.seedAgent('sender', 'A', 'profile');
  });
  afterEach(() => {
    jest.restoreAllMocks();
    sqlite.close();
  });

  it('links the retry attempts and the reply to the request and reads them by epic and phase', async () => {
    const first = await append();
    expect(first).toMatchObject({
      agentName: 'Agent sender',
      trackId: null,
      tier: null,
      requestId: first.id,
      kind: 'code_review',
      ref: expect.stringMatching(/^rv-[0-9a-f]{8}$/),
    });
    expect(storage.getGateRequestByRef('A', first.ref!)).toEqual(first);
    expect(storage.getGateRequestByRef('B', first.ref!)).toBeUndefined();
    await storage.runInSyncTransaction(() => {
      const attempt = {
        projectId: 'A',
        requestId: first.id,
        attemptId: 'retry',
        recipientIds: ['recipient'],
      };
      storage.appendGateAttemptInTransaction(attempt);
      const delivery = { ...attempt, agentId: 'recipient', outcome: 'delivered' as const };
      storage.appendGateDeliveryInTransaction(delivery);
      storage.appendGateDeliveryInTransaction(delivery);
      storage.appendGateReplyInTransaction({
        ...actor,
        agentId: 'recipient',
        requestId: first.id,
        decision: 'approved',
      });
    });
    const rows = storage.listGateEventsByRequest('A', first.id);
    expect(rows.map((r) => r.fact).sort()).toEqual([
      'delivery',
      'delivery',
      'delivery',
      'reply',
      'request',
      'request_epic',
    ]);
    expect(
      rows
        .filter((r) => r.outcome === 'pending')
        .map((r) => r.attemptId)
        .sort(),
    ).toEqual(['dispatch', 'retry']);
    const other = { epicId: 'other', phaseRootId: 'other' };
    const second = await append({ ...request, epics: [other] });
    expect(storage.listGateEvents('A')).toHaveLength(rows.length + 3);
    for (const [read, id] of [
      ['listGateEventsByEpic', 'remediation'],
      ['listGateEventsByPhase', 'phase'],
    ] as const) {
      expect(storage[read]('A', id)).toEqual(rows);
      expect(storage[read]('A', 'other').every((r) => r.requestId === second.id)).toBe(true);
      expect(storage[read]('B', id)).toEqual([]);
    }
    sqlite.exec("DELETE FROM projects WHERE id='A'");
    expect(storage.listGateEvents('A')).toEqual([]);
  });
  it('keeps each short ref once per request', async () => {
    const [first, second] = [await append(), await append()];
    const add = (requestId: string) =>
      storage.runInSyncTransaction(() =>
        storage.appendGateFindingInTransaction({ ...actor, requestId, ref: 'D1', tier: 'defect' }),
      );
    await add(first.id);
    await expect(add(first.id)).rejects.toThrow(/UNIQUE/);
    await add(second.id);
    const found = storage.listGateEventsByPhase('A', 'phase').filter((r) => r.fact === 'finding');
    expect(found.map((r) => r.requestId).sort()).toEqual([first.id, second.id].sort());
    expect(found[0]).toMatchObject({ ref: 'D1', tier: 'defect', agentName: 'Agent sender' });
  });
  it('retries a ref collision within the project and allows the same ref in another', async () => {
    const first = await append();
    const bytes = Buffer.from(first.ref!.slice(3), 'hex');
    const collision = () => jest.spyOn(crypto, 'randomBytes').mockImplementationOnce(() => bytes);
    collision();
    const second = await append();
    expect(second.ref).not.toBe(first.ref);
    collision();
    expect((await append({ ...request, projectId: 'B' })).ref).toBe(first.ref);
  });
  it('rolls back the request and its links when a pending delivery fails', async () => {
    sqlite.exec(
      "CREATE TRIGGER reject_delivery BEFORE INSERT ON gate_events WHEN NEW.fact='delivery' BEGIN SELECT RAISE(ABORT,'delivery rejected'); END",
    );
    await expect(append()).rejects.toThrow(/delivery rejected/);
    expect(storage.listGateEvents('A')).toEqual([]);
  });
  it('participates in caller rollback and refuses unowned or frozen writes', async () => {
    expect(() => storage.appendGateRequestInTransaction(request)).toThrow(/ownership/);
    await expect(
      storage.runInSyncTransaction(() => {
        const { id: requestId } = storage.appendGateRequestInTransaction(request);
        storage.appendGateFindingInTransaction({ ...actor, requestId, ref: 'D1', tier: 'defect' });
        throw new Error('cancel');
      }),
    ).rejects.toThrow('cancel');
    gate.markFrozen('A', T);
    await expect(append()).rejects.toBeInstanceOf(ProjectFrozenError);
    expect(storage.listGateEvents('A')).toEqual([]);
  });
  it('keeps essential facts when snapshot and usage lookups fail', async () => {
    sqlite.exec(
      'ALTER TABLE agents RENAME TO unavailable_agents; ALTER TABLE usage_runs RENAME TO unavailable_runs',
    );
    expect(await append()).toMatchObject({
      ...actor,
      agentName: null,
      agentRole: null,
      trackId: null,
      runId: null,
    });
  });
});
