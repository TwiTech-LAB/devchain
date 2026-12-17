// Exercise the real SQLite uniqueness checks, transaction rollback and replica reads.
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ConflictError, NotFoundError } from '../../../common/errors/error-types';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { CoreSettingsDelegate } from '../../settings/local/delegates/core-settings.delegate';
import type { CreateGuest } from '../models/domain.models';
import { LocalStorageService } from './local-storage.service';

describe('local guest session associations', () => {
  const identity = '123 $0 1700000000';
  const replacement = '456 $0 1700000000';
  let database: ReturnType<typeof createTestDatabase>;
  let storage: LocalStorageService;
  let data: CreateGuest;
  const key = (id: string) => '__local.guest-session:' + id;
  const setting = (id: string) =>
    (
      database.sqlite.prepare('SELECT value FROM settings WHERE key=?').get(key(id)) as
        | { value: string }
        | undefined
    )?.value;
  beforeEach(async () => {
    database = createTestDatabase();
    storage = new LocalStorageService(database.db);
    const project = await storage.createProject({
      name: 'Guest test',
      rootPath: '/synthetic',
      description: null,
      isTemplate: false,
    });
    data = {
      projectId: project.id,
      name: 'Visitor',
      tmuxSessionId: 'visitor',
      description: null,
      lastSeenAt: new Date().toISOString(),
    };
  });
  afterEach(() => database.sqlite.close());

  it('settles overlapping health writes only against the observed registration', async () => {
    const original = await storage.createGuest(data, identity);
    const before = (await storage.getGuestRegistration(original.id))!;
    expect(await storage.applyGuestHealth(before, 'refresh')).toBe(true);
    const current = (await storage.getGuestRegistration(original.id))!;
    expect(current.sessionIdentity).toBe(identity);
    const next = await storage.createGuest(data, replacement, current);
    expect(await storage.applyGuestHealth(current, 'retire')).toBe(false);
    expect(await storage.applyGuestHealth(current, 'refresh')).toBe(false);
    const fresh = (await storage.getGuestRegistration(next.id))!;
    expect(fresh.guest).toEqual(next);
    await expect(
      Promise.all([
        storage.applyGuestHealth(fresh, 'retire'),
        storage.applyGuestHealth(fresh, 'retire'),
      ]),
    ).resolves.toEqual([true, false]);
    expect(await storage.getGuestRegistration(next.id)).toBeNull();
    expect(setting(next.id)).toBeUndefined();
  });

  it('stores only session identity in a private versioned setting and deletes the exact pair', async () => {
    const settings = new CoreSettingsDelegate({
      sqlite: database.sqlite,
      eventEmitter: new EventEmitter2(),
    });
    const before = settings.getSettings();
    const guest = await storage.createGuest(data, identity);
    expect(await storage.getGuest(guest.id)).toEqual(guest);
    expect(guest).not.toHaveProperty('sessionIdentity');
    expect(JSON.parse(setting(guest.id)!)).toEqual({
      version: 1,
      guestId: guest.id,
      projectId: data.projectId,
      tmuxSessionId: data.tmuxSessionId,
      sessionIdentity: identity,
    });
    expect(await storage.getGuestRegistration(guest.id)).toMatchObject({
      guest,
      sessionIdentity: identity,
    });
    expect(settings.getSettings()).toEqual(before);
    expect(settings.getSetting(key(guest.id))).toBeUndefined();
    const replica = await storage.readProjectReplicaSource([data.projectId], {
      includeConfiguration: true,
      includeSessions: true,
    });
    expect(JSON.stringify(replica)).not.toContain(guest.id);
    expect(JSON.stringify(replica)).not.toContain(identity);
    const other = await storage.createGuest(
      { ...data, name: 'Other', tmuxSessionId: 'other' },
      replacement,
    );
    await storage.deleteGuest(guest.id);
    expect(setting(guest.id)).toBeUndefined();
    expect(await storage.getGuestRegistration(guest.id)).toBeNull();
    await expect(storage.deleteGuest(guest.id)).rejects.toBeInstanceOf(NotFoundError);
    expect((await storage.getGuestRegistration(other.id))?.sessionIdentity).toBe(replacement);
  });

  it('rolls back both creation and replacement when the binding insert fails', async () => {
    const old = await storage.createGuest(data, identity);
    const expected = await storage.getGuestRegistration(old.id);
    database.sqlite.exec(
      "CREATE TRIGGER reject_binding BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT,'forced second write'); END",
    );
    await expect(
      storage.createGuest({ ...data, name: 'Other', tmuxSessionId: 'other' }, replacement),
    ).rejects.toThrow();
    await expect(storage.createGuest(data, replacement, expected!)).rejects.toThrow();
    expect(await storage.listAllGuests()).toEqual([old]);
    expect(await storage.getGuestRegistration(old.id)).toEqual(expected);
  });

  it('rolls back the private deletion if removing the guest fails', async () => {
    const guest = await storage.createGuest(data, identity);
    const expected = await storage.getGuestRegistration(guest.id);
    database.sqlite.exec(
      "CREATE TRIGGER reject_guest BEFORE DELETE ON guests BEGIN SELECT RAISE(ABORT,'forced delete'); END",
    );
    await expect(storage.deleteGuest(guest.id)).rejects.toThrow();
    expect(await storage.getGuestRegistration(guest.id)).toEqual(expected);
  });

  it('allows one winner across competing registrations and protects both duplicate constraints', async () => {
    const results = await Promise.allSettled([
      storage.createGuest(data, identity),
      storage.createGuest({ ...data, name: 'Other' }, replacement),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    await expect(
      storage.createGuest({ ...data, name: 'VISITOR', tmuxSessionId: 'next' }, replacement),
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      storage.createGuest({ ...data, name: 'Else' }, replacement),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await storage.listAllGuests()).toHaveLength(1);
    expect(
      database.sqlite
        .prepare("SELECT count(*) n FROM settings WHERE key GLOB '__local.guest-session:*'")
        .get(),
    ).toEqual({ n: 1 });
  });

  it('replaces only the observed stale pair and never a successor or another name', async () => {
    const old = await storage.createGuest(data, identity);
    const expected = (await storage.getGuestRegistration(old.id))!;
    await expect(storage.createGuest(data, identity, expected)).rejects.toBeInstanceOf(
      ConflictError,
    );
    await expect(
      storage.createGuest({ ...data, tmuxSessionId: 'other' }, replacement, expected),
    ).rejects.toBeInstanceOf(ConflictError);
    const next = await storage.createGuest(data, replacement, expected);
    expect(next.id).not.toBe(old.id);
    expect(setting(old.id)).toBeUndefined();
    await expect(storage.createGuest(data, identity, expected)).rejects.toBeInstanceOf(
      ConflictError,
    );
    expect(await storage.listAllGuests()).toEqual([next]);
  });

  it('refuses replacement if the old guest row changed or another display name is taken', async () => {
    const old = await storage.createGuest(data, identity);
    const snapshot = (await storage.getGuestRegistration(old.id))!;
    await storage.updateGuestLastSeen(old.id, '2030-01-01T00:00:00.000Z');
    await expect(storage.createGuest(data, replacement, snapshot)).rejects.toBeInstanceOf(
      ConflictError,
    );
    const current = (await storage.getGuestRegistration(old.id))!;
    await storage.createGuest(
      { ...data, name: 'Taken', tmuxSessionId: 'separate' },
      '123 $1 1700000000',
    );
    await expect(
      storage.createGuest({ ...data, name: 'taken' }, replacement, current),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await storage.getGuestRegistration(old.id)).toEqual(current);
  });

  it('rejects unusable identity and never reconstructs missing, inconsistent or corrupt history', async () => {
    await expect(storage.createGuest(data, '123 $0 1700000000 %0 456')).rejects.toThrow();
    const old = await storage.createGuest(data, identity);
    const observed = (await storage.getGuestRegistration(old.id))!;
    const valid = JSON.parse(setting(old.id)!);
    for (const raw of [
      '{',
      'null',
      ...[
        { version: 2 },
        { guestId: 'other' },
        { projectId: 'other' },
        { tmuxSessionId: 'other' },
        { paneId: '%2' },
        { sessionIdentity: 'bogus' },
      ].map((change) => JSON.stringify({ ...valid, ...change })),
    ]) {
      database.sqlite.prepare('UPDATE settings SET value=? WHERE key=?').run(raw, key(old.id));
      expect((await storage.getGuestRegistration(old.id))?.sessionIdentity).toBeNull();
      await expect(storage.createGuest(data, replacement, observed)).rejects.toBeInstanceOf(
        ConflictError,
      );
      expect(setting(old.id)).toBe(raw);
    }
    const corrupt = (await storage.getGuestRegistration(old.id))!;
    database.sqlite.prepare('DELETE FROM settings WHERE key=?').run(key(old.id));
    const missing = (await storage.getGuestRegistration(old.id))!;
    expect(missing.sessionIdentity).toBeNull();
    await expect(storage.createGuest(data, replacement, corrupt)).rejects.toBeInstanceOf(
      ConflictError,
    );
    expect(setting(old.id)).toBeUndefined();
    const next = await storage.createGuest(data, replacement, missing);
    expect(next.id).not.toBe(old.id);
    expect((await storage.getGuestRegistration(next.id))?.sessionIdentity).toBe(replacement);
  });
});
