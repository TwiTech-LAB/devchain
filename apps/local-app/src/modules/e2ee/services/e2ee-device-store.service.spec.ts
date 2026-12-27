import { Test, TestingModule } from '@nestjs/testing';
import { DB_CONNECTION } from '../../storage/db/db.provider';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { E2eeDeviceStoreService, type E2eePeerDevice } from './e2ee-device-store.service';
import { E2eeVmLinksStore } from './e2ee-vm-links.store';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import {
  readRevokedDeviceKids,
  REVOKED_DEVICE_KIDS_KEY,
  MAX_REVOKED_DEVICE_KIDS,
} from '../../storage/local/helpers/device-revocation-history';
import { UNPAIRED_DEVICES_KEY } from '../../storage/local/helpers/unpaired-devices';
import { PAIRED_DEVICE_WORKSPACE_ACCESS_REVOKED_EVENT } from '../events/paired-device-workspace-access.events';

// Test layer: module-unit with REAL :memory: SQLite. The directory is JSON-serialized
// to the settings table; a real DB proves the add/get/revoke persistence + reset paths.
describe('E2eeDeviceStoreService', () => {
  let service: E2eeDeviceStoreService;
  let sqlite: Database.Database;
  let eventEmitter: { emit: jest.Mock };

  beforeEach(async () => {
    sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        id TEXT PRIMARY KEY,
        key TEXT NOT NULL UNIQUE,
        value TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE project_workspaces (id TEXT PRIMARY KEY);
      CREATE TABLE paired_device_workspace_grants (
        device_kid TEXT NOT NULL, workspace_id TEXT NOT NULL,
        PRIMARY KEY (device_kid, workspace_id)
      )
    `);
    const db = drizzle(sqlite);
    eventEmitter = { emit: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        E2eeDeviceStoreService,
        E2eeVmLinksStore,
        { provide: STORAGE_SERVICE, useValue: { listRemoteOperatorLinkRegistrations: () => [] } },
        { provide: DB_CONNECTION, useValue: db },
        { provide: EventEmitter2, useValue: eventEmitter },
      ],
    }).compile();

    service = module.get<E2eeDeviceStoreService>(E2eeDeviceStoreService);
  });

  afterEach(() => {
    sqlite.close();
  });

  const sample = (kid = 'a'.repeat(32)): Omit<E2eePeerDevice, 'addedAt' | 'trust'> => ({
    kid,
    publicKeyB64: Buffer.from(new Uint8Array(32).fill(1)).toString('base64'),
    label: 'Pixel 8',
  });

  it('returns an empty list when nothing is stored', () => {
    expect(service.list()).toEqual([]);
    expect(service.get('unknown')).toBeNull();
  });

  describe('enrollment persistence', () => {
    it('upgrades unsigned enrollment on a signed re-adopt', () => {
      const incoming = sample();
      service.reconcile(incoming, undefined, { enrollment: 'unsigned' });
      const upgraded = service.reconcile(incoming, undefined, { enrollment: 'signed' });

      expect(upgraded.enrollment).toBe('signed');
      expect(new E2eeDeviceStoreService(drizzle(sqlite)).get(incoming.kid)?.enrollment).toBe(
        'signed',
      );
    });

    it.each(['reconcile', 'markVerified'] as const)(
      'preserves signed enrollment through %s',
      (writer) => {
        const incoming = sample();
        service.add({ ...incoming, enrollment: 'signed' });
        if (writer === 'reconcile')
          service.reconcile(incoming, undefined, { enrollment: 'unsigned' });
        else service.markVerified(incoming.kid);

        expect(service.get(incoming.kid)?.enrollment).toBe('signed');
      },
    );

    it.each(['add', 'reconcile'] as const)(
      'keeps a signed record beside an unsigned %s of the same install',
      (writer) => {
        const installId = '11111111-1111-4111-8111-111111111111';
        const existing = service.add({ ...sample(), installId, enrollment: 'signed' });
        const incoming = {
          ...sample('b'.repeat(32)),
          publicKeyB64: Buffer.alloc(32, 2).toString('base64'),
        };
        if (writer === 'add') service.add({ ...incoming, installId, enrollment: 'unsigned' });
        else service.reconcile(incoming, undefined, { installId, enrollment: 'unsigned' });

        expect(service.get(existing.kid)).toEqual(existing);
        expect(service.get(incoming.kid)?.enrollment).toBe('unsigned');
      },
    );
  });

  it('adds a peer device and retrieves it by kid', () => {
    const rec = service.add(sample());
    expect(rec.kid).toBe('a'.repeat(32));
    expect(rec.addedAt).toBeDefined();
    expect(rec.label).toBe('Pixel 8');

    const got = service.get('a'.repeat(32));
    expect(got).toEqual(rec);
  });

  it('persists across a new service instance (restart)', () => {
    service.add(sample('b'.repeat(32)));
    const restarted = new E2eeDeviceStoreService(drizzle(sqlite));
    expect(restarted.get('b'.repeat(32))?.publicKeyB64).toBeDefined();
    expect(restarted.list()).toHaveLength(1);
  });

  it('updates (overwrites) a device on re-add with the same kid', () => {
    service.add(sample('c'.repeat(32)));
    const updated = service.add({
      kid: 'c'.repeat(32),
      publicKeyB64: Buffer.from(new Uint8Array(32).fill(9)).toString('base64'),
    });
    expect(updated.label).toBeUndefined();
    expect(service.list()).toHaveLength(1);
    expect(service.get('c'.repeat(32))?.publicKeyB64).toBe(
      Buffer.from(new Uint8Array(32).fill(9)).toString('base64'),
    );
  });

  it('revokes a device by kid and returns true; false when unknown', () => {
    service.add(sample('d'.repeat(32)));
    expect(service.revoke('d'.repeat(32))).toBe(true);
    expect(service.get('d'.repeat(32))).toBeNull();
    expect(service.revoke('never')).toBe(false);
    expect(eventEmitter.emit).toHaveBeenCalledWith(PAIRED_DEVICE_WORKSPACE_ACCESS_REVOKED_EVENT, {
      deviceKid: 'd'.repeat(32),
      reason: 'device-revoked',
    });
  });

  it.each(['add', 'reconcile'] as const)(
    'preserves pre-delivery grants on first %s and repeated adoption',
    (method) => {
      const kid = 'g'.repeat(32);
      sqlite.prepare('INSERT INTO project_workspaces (id) VALUES (?)').run('w1');
      sqlite
        .prepare(
          'INSERT INTO paired_device_workspace_grants (device_kid, workspace_id) VALUES (?, ?)',
        )
        .run(kid, 'w1');
      service[method](sample(kid));
      service[method](sample(kid));
      expect(
        sqlite
          .prepare('SELECT workspace_id FROM paired_device_workspace_grants WHERE device_kid = ?')
          .all(kid),
      ).toEqual([{ workspace_id: 'w1' }]);
    },
  );

  it.each(['add', 'reconcile'] as const)(
    'retains revoked authority and clears its tombstone on %s re-pair',
    (method) => {
      const kid = 'r'.repeat(32);
      service.add(sample(kid));
      service.revoke(kid);
      expect(readRevokedDeviceKids(sqlite)).toEqual([kid]);
      sqlite
        .prepare('INSERT INTO paired_device_workspace_grants VALUES (?, ?)')
        .run(kid, 'workspace');
      service[method](sample(kid));
      expect(readRevokedDeviceKids(sqlite)).toEqual([]);
      expect(sqlite.prepare('SELECT * FROM paired_device_workspace_grants').all()).toEqual([]);
    },
  );

  it('bounds retained revocations by dropping the oldest kid', () => {
    const old = Array.from({ length: MAX_REVOKED_DEVICE_KIDS }, (_, i) => `old-${i}`);
    sqlite
      .prepare('INSERT INTO settings VALUES (?, ?, ?, ?, ?)')
      .run('history', REVOKED_DEVICE_KIDS_KEY, JSON.stringify(old), 'now', 'now');
    service.add(sample('new'));
    service.revoke('new');
    expect(readRevokedDeviceKids(sqlite)).toEqual([...old.slice(1), 'new']);
  });

  it('deletes grants only on revoke and never moves them to a record of the same install', () => {
    const oldKid = 'h'.repeat(32);
    const newKid = 'i'.repeat(32);
    const installId = '11111111-1111-4111-8111-111111111111';
    const insertGrant = sqlite.prepare(
      'INSERT INTO paired_device_workspace_grants (device_kid, workspace_id) VALUES (?, ?)',
    );
    const grantedKids = () =>
      sqlite.prepare('SELECT device_kid FROM paired_device_workspace_grants').pluck().all();
    service.add({ ...sample(oldKid), installId });
    insertGrant.run(oldKid, 'w1');

    service.add({ ...sample(newKid), installId });

    expect(service.get(oldKid)).not.toBeNull();
    expect(grantedKids()).toEqual([oldKid]);
    expect(eventEmitter.emit).not.toHaveBeenCalledWith(
      PAIRED_DEVICE_WORKSPACE_ACCESS_REVOKED_EVENT,
      expect.anything(),
    );

    insertGrant.run(newKid, 'w1');
    expect(service.revoke(newKid)).toBe(true);
    expect(grantedKids()).toEqual([oldKid]);
    expect(eventEmitter.emit).toHaveBeenCalledWith(PAIRED_DEVICE_WORKSPACE_ACCESS_REVOKED_EVENT, {
      deviceKid: newKid,
      reason: 'device-revoked',
    });
  });

  it('does not share a namespace with the keypair record', () => {
    service.add(sample());
    const keypairRow = sqlite
      .prepare("SELECT value FROM settings WHERE key = 'cloud.e2ee.keypair'")
      .get() as { value: string } | undefined;
    expect(keypairRow).toBeUndefined();
    const devicesRow = sqlite
      .prepare("SELECT value FROM settings WHERE key = 'cloud.e2ee.devices'")
      .get() as { value: string } | undefined;
    expect(devicesRow).toBeDefined();
  });

  it('resets gracefully if the stored directory is corrupt JSON', () => {
    service.add(sample());
    sqlite
      .prepare("UPDATE settings SET value = ? WHERE key = 'cloud.e2ee.devices'")
      .run('not-json');
    expect(service.list()).toEqual([]);
    // and is usable afterwards
    service.add(sample('e'.repeat(32)));
    expect(service.list()).toHaveLength(1);
  });

  describe('local aliases', () => {
    const INSTALL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const pub = (fill: number) => Buffer.from(new Uint8Array(32).fill(fill)).toString('base64');

    it('persists an alias across restart and clears it without changing the reported label', () => {
      const kid = 'j'.repeat(32);
      service.add({ ...sample(kid), label: 'Reported phone' });
      expect(service.setLocalAlias(kid, 'My phone')).toMatchObject({
        label: 'Reported phone',
        localAlias: 'My phone',
      });
      expect(new E2eeDeviceStoreService(drizzle(sqlite)).get(kid)?.localAlias).toBe('My phone');

      expect(service.setLocalAlias(kid, null)).toMatchObject({ label: 'Reported phone' });
      expect(service.get(kid)).not.toHaveProperty('localAlias');
      expect(service.setLocalAlias('missing', 'Alias')).toBeNull();
    });

    it('keeps the alias and the saved name on a delivery; a scan sets the name', () => {
      const kid = 'k'.repeat(32);
      service.add({ kid, publicKeyB64: pub(1), label: 'Old label' });
      service.setLocalAlias(kid, 'Desk phone');

      const readded = service.add({ kid, publicKeyB64: pub(1), label: 'Fresh label' });
      expect(readded).toMatchObject({ label: 'Fresh label', localAlias: 'Desk phone' });

      const reconciled = service.reconcile({ kid, publicKeyB64: pub(1), label: 'Newest label' });
      expect(reconciled).toMatchObject({ label: 'Fresh label', localAlias: 'Desk phone' });
    });

    it('takes the delivered name when no name is saved', () => {
      const kid = 'k'.repeat(32);
      service.reconcile({ kid, publicKeyB64: pub(1) });

      service.reconcile({ kid, publicKeyB64: pub(1), label: 'First name' });
      service.reconcile({ kid, publicKeyB64: pub(1), label: 'Other name' });

      expect(service.get(kid)?.label).toBe('First name');
    });

    it('keeps the alias when trust is verified', () => {
      const kid = 'l'.repeat(32);
      service.reconcile({ kid, publicKeyB64: pub(2), label: 'Phone' });
      service.setLocalAlias(kid, 'Personal');

      expect(service.markVerified(kid)).toMatchObject({
        trust: 'verified',
        label: 'Phone',
        localAlias: 'Personal',
      });
    });

    it('removes the alias only with its record', () => {
      const revokedKid = 'm'.repeat(32);
      service.add({ kid: revokedKid, publicKeyB64: pub(3) });
      service.setLocalAlias(revokedKid, 'Revoked alias');
      service.revoke(revokedKid);
      service.add({ kid: revokedKid, publicKeyB64: pub(3) });
      expect(service.get(revokedKid)?.localAlias).toBeUndefined();

      const oldKid = 'n'.repeat(32);
      service.add({ kid: oldKid, publicKeyB64: pub(4), installId: INSTALL });
      service.setLocalAlias(oldKid, 'Old alias');
      service.add({ kid: 'o'.repeat(32), publicKeyB64: pub(5), installId: INSTALL });
      expect(service.get(oldKid)?.localAlias).toBe('Old alias');
    });
  });

  describe('notification routing kid binding', () => {
    const pub = (fill: number) => Buffer.from(new Uint8Array(32).fill(fill)).toString('base64');
    const ROUTING_KID = 'kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k';
    const OTHER_ROUTING_KID = '7yNmI0TBXyYpXOZcaxXw8f3VvKdQmZLpR1sEgHtJbAo';

    it('binds a routing kid to a known device and persists it across restart', () => {
      const kid = 'p'.repeat(32);
      service.add({ kid, publicKeyB64: pub(6) });

      expect(service.setNotificationRoutingKid(kid, ROUTING_KID)).toMatchObject({
        kid,
        notificationRoutingKid: ROUTING_KID,
      });
      expect(new E2eeDeviceStoreService(drizzle(sqlite)).get(kid)?.notificationRoutingKid).toBe(
        ROUTING_KID,
      );
    });

    it('rebinding is deterministic and rebinding a new kid overwrites the old one', () => {
      const kid = 'q'.repeat(32);
      service.add({ kid, publicKeyB64: pub(7) });

      service.setNotificationRoutingKid(kid, ROUTING_KID);
      const rebound = service.setNotificationRoutingKid(kid, ROUTING_KID);
      expect(rebound?.notificationRoutingKid).toBe(ROUTING_KID);

      service.setNotificationRoutingKid(kid, OTHER_ROUTING_KID);
      expect(service.get(kid)?.notificationRoutingKid).toBe(OTHER_ROUTING_KID);
    });

    it('returns null for an unknown device or a malformed routing kid', () => {
      const kid = 'r'.repeat(32);
      service.add({ kid, publicKeyB64: pub(8) });

      expect(service.setNotificationRoutingKid('missing', ROUTING_KID)).toBeNull();
      expect(service.setNotificationRoutingKid(kid, 'short')).toBeNull();
      expect(service.setNotificationRoutingKid(kid, `+/${'x'.repeat(41)}=`)).toBeNull();
      expect(service.get(kid)?.notificationRoutingKid).toBeUndefined();
    });

    it('keeps the routing kid while same-kid add/reconcile refresh trust state', () => {
      const kid = 's'.repeat(32);
      service.add({ kid, publicKeyB64: pub(9) });
      service.setNotificationRoutingKid(kid, ROUTING_KID, true);

      const readded = service.add({ kid, publicKeyB64: pub(9) });
      expect(readded.notificationRoutingKid).toBe(ROUTING_KID);

      const reconciled = service.reconcile({ kid, publicKeyB64: pub(9) });
      expect(reconciled.notificationRoutingKid).toBe(ROUTING_KID);

      expect(service.markVerified(kid)?.notificationRoutingKid).toBe(ROUTING_KID);
      const restored = new E2eeDeviceStoreService(drizzle(sqlite));
      expect(restored.get(kid)?.native).toBe(true);
      restored.setNotificationRoutingKid(kid, ROUTING_KID);
      expect(service.get(kid)?.native).toBeUndefined();
    });

    it('drops the routing kid with the row on revoke', () => {
      const kid = 't'.repeat(32);
      service.add({ kid, publicKeyB64: pub(10) });
      service.setNotificationRoutingKid(kid, ROUTING_KID, true);

      service.revoke(kid);
      service.add({ kid, publicKeyB64: pub(10) });
      expect(service.get(kid)?.native).toBeUndefined();
      expect(service.get(kid)?.notificationRoutingKid).toBeUndefined();
    });
  });

  describe('idempotent re-pair (Task:7)', () => {
    it('overwrites a same-kid record in place on explicit re-pair — no duplicate', () => {
      const kid = 'p'.repeat(32);
      service.add({
        kid,
        publicKeyB64: Buffer.from(new Uint8Array(32).fill(1)).toString('base64'),
        trust: 'verified',
        verifiedVia: 'qr',
        verifiedAt: '2026-06-01T00:00:00.000Z',
      });
      // Store-level replacement for an explicitly re-paired record with the same lookup key.
      const repaired = service.add({
        kid,
        publicKeyB64: Buffer.from(new Uint8Array(32).fill(2)).toString('base64'),
        trust: 'verified',
        verifiedVia: 'qr',
        verifiedAt: '2026-06-22T00:00:00.000Z',
      });

      expect(service.list()).toHaveLength(1); // retired the old, no duplicate
      expect(repaired.publicKeyB64).toBe(
        Buffer.from(new Uint8Array(32).fill(2)).toString('base64'),
      );
      const restarted = new E2eeDeviceStoreService(drizzle(sqlite));
      expect(restarted.get(kid)?.verifiedAt).toBe('2026-06-22T00:00:00.000Z');
    });

    it('reconcile re-pair with the same key is a no-op overwrite (idempotent)', () => {
      const pub = Buffer.from(new Uint8Array(32).fill(3)).toString('base64');
      const first = service.reconcile({ kid: 'q'.repeat(32), publicKeyB64: pub });
      const second = service.reconcile({ kid: 'q'.repeat(32), publicKeyB64: pub });
      expect(service.list()).toHaveLength(1);
      expect(second.addedAt).toBe(first.addedAt); // unchanged record preserved
    });
  });

  describe('trust state (Task:4)', () => {
    it('defaults trust to unverified when not specified', () => {
      const rec = service.add(sample('f'.repeat(32)));
      expect(rec.trust).toBe('unverified');
      expect(rec.verifiedVia).toBeUndefined();
      expect(rec.verifiedAt).toBeUndefined();
    });

    it('persists a verified record with method + verifiedAt', () => {
      const rec = service.add({
        kid: 'g'.repeat(32),
        publicKeyB64: Buffer.from(new Uint8Array(32).fill(7)).toString('base64'),
        trust: 'verified',
        verifiedVia: 'qr',
        verifiedAt: '2026-06-22T00:00:00.000Z',
      });
      expect(rec.trust).toBe('verified');
      expect(rec.verifiedVia).toBe('qr');
      const restarted = new E2eeDeviceStoreService(drizzle(sqlite));
      expect(restarted.get('g'.repeat(32))?.trust).toBe('verified');
      expect(restarted.get('g'.repeat(32))?.verifiedVia).toBe('qr');
    });

    it('reconciles a brand-new key as unverified email-tofu (TOFU adopt)', () => {
      const rec = service.reconcile({
        kid: 'r'.repeat(32),
        publicKeyB64: Buffer.from(new Uint8Array(32).fill(3)).toString('base64'),
      });
      expect(rec.trust).toBe('unverified');
      expect(rec.adoptedVia).toBe('email-tofu');
      expect(service.get('r'.repeat(32))?.trust).toBe('unverified');
    });

    it('preserves a verified record when reconciling an unchanged key', () => {
      const pub = Buffer.from(new Uint8Array(32).fill(4)).toString('base64');
      service.add({ kid: 's'.repeat(32), publicKeyB64: pub, trust: 'verified', verifiedVia: 'qr' });
      const rec = service.reconcile({ kid: 's'.repeat(32), publicKeyB64: pub });
      expect(rec.trust).toBe('verified');
      expect(rec.verifiedVia).toBe('qr');
    });

    it('reverts to unverified when an existing device key changes (rotation)', () => {
      const kid = 't'.repeat(32);
      service.add({
        kid,
        publicKeyB64: Buffer.from(new Uint8Array(32).fill(5)).toString('base64'),
        trust: 'verified',
        verifiedVia: 'safety-number',
        verifiedAt: '2026-02-01T00:00:00.000Z',
      });
      const rotated = service.reconcile({
        kid,
        publicKeyB64: Buffer.from(new Uint8Array(32).fill(6)).toString('base64'),
      });
      expect(rotated.trust).toBe('unverified');
      expect(rotated.verifiedVia).toBeUndefined();
      expect(rotated.verifiedAt).toBeUndefined();
    });

    it('markVerified upgrades a TOFU record to verified via safety-number', () => {
      service.reconcile({
        kid: 'u'.repeat(32),
        publicKeyB64: Buffer.from(new Uint8Array(32).fill(8)).toString('base64'),
      });
      const verified = service.markVerified('u'.repeat(32), '2026-06-23T00:00:00.000Z');
      expect(verified?.trust).toBe('verified');
      expect(verified?.verifiedVia).toBe('safety-number');
      expect(verified?.verifiedAt).toBe('2026-06-23T00:00:00.000Z');
      // persisted
      expect(new E2eeDeviceStoreService(drizzle(sqlite)).get('u'.repeat(32))?.trust).toBe(
        'verified',
      );
    });

    it('markVerified returns null for an unknown device', () => {
      expect(service.markVerified('missing')).toBeNull();
    });

    it('normalizes a legacy record (no trust field) to unverified, never verified', () => {
      // Simulate a Task:3-era record persisted before the trust field existed.
      const legacy = {
        v: 1,
        devices: {
          ['h'.repeat(32)]: {
            kid: 'h'.repeat(32),
            publicKeyB64: Buffer.from(new Uint8Array(32).fill(2)).toString('base64'),
            addedAt: '2026-01-01T00:00:00.000Z',
          },
        },
      };
      const now = new Date().toISOString();
      sqlite
        .prepare(
          `INSERT INTO settings (id, key, value, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
        )
        .run('row-1', 'cloud.e2ee.devices', JSON.stringify(legacy), now, now);

      expect(service.get('h'.repeat(32))?.trust).toBe('unverified');
    });
  });

  describe('the same key in another base64 text', () => {
    const kid = 'z'.repeat(32);
    const text = Buffer.alloc(32, 9).toString('base64');
    // The last character before "=" carries two unused bits.
    const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const otherText = `${text.slice(0, 42)}${ALPHABET[ALPHABET.indexOf(text[42]) ^ 1]}=`;

    const saveVerified = (publicKeyB64: string): E2eePeerDevice => {
      service.add({
        kid,
        publicKeyB64,
        label: 'Own name',
        trust: 'verified',
        verifiedVia: 'qr',
        addedAt: '2026-01-01T00:00:00.000Z',
      });
      service.setHelperApproval(kid, true);
      return service.get(kid)!;
    };

    it('is a different text of equal bytes', () => {
      expect(otherText).not.toBe(text);
      expect(Buffer.from(otherText, 'base64')).toEqual(Buffer.from(text, 'base64'));
    });

    it('keeps level, name, age and helper right on a delivery and writes the delivered text', () => {
      const saved = saveVerified(otherText);

      service.reconcile({ kid, publicKeyB64: text, label: 'Relay name' });

      expect(service.get(kid)).toEqual({ ...saved, publicKeyB64: text });
    });

    it('writes only the text when a scan from another machine keeps the old record', () => {
      const saved = saveVerified(otherText);

      service.add({ kid, publicKeyB64: text, label: 'Remote name' }, { preserveVerified: true });

      expect(service.get(kid)).toEqual({ ...saved, publicKeyB64: text });
    });

    it('keeps the helper right over a scan on this machine', () => {
      saveVerified(otherText);

      service.add({ kid, publicKeyB64: text, trust: 'verified', verifiedVia: 'qr' });

      expect(service.get(kid)?.canApproveHelpers).toBe(true);
    });

    it('compares the texts, without an error, when the saved one cannot be decoded', () => {
      saveVerified('not base64');

      expect(service.reconcile({ kid, publicKeyB64: text }).trust).toBe('unverified');
    });
  });

  describe('records that share an installId', () => {
    // Canonical UUIDs (lowercase, hyphenated, v4/variant 8|9) — the shape the mobile mints.
    // Chosen with hex LETTERS so `.toUpperCase()` yields a genuinely non-canonical value.
    const INSTALL_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const INSTALL_B = 'bbbbbbbb-bbbb-4bbb-9bbb-bbbbbbbbbbbb';
    const pub = (fill: number) => Buffer.from(new Uint8Array(32).fill(fill)).toString('base64');
    const verified = { trust: 'verified', verifiedVia: 'qr' } as const;

    it.each(['scan', 'delivery'] as const)(
      'keeps every saved record when a new key arrives by %s',
      (path) => {
        const records = [
          service.add({
            kid: 'v'.repeat(32),
            publicKeyB64: pub(1),
            ...verified,
            installId: INSTALL_A,
          }),
          service.add({ kid: 'u'.repeat(32), publicKeyB64: pub(2), installId: INSTALL_A }),
          service.add({
            kid: 's'.repeat(32),
            publicKeyB64: pub(3),
            installId: INSTALL_A,
            enrollment: 'signed',
          }),
        ];
        const next = { kid: 'n'.repeat(32), publicKeyB64: pub(4) };

        if (path === 'scan') service.add({ ...next, ...verified, installId: INSTALL_A });
        else service.reconcile(next, undefined, { installId: INSTALL_A, enrollment: 'signed' });

        expect(service.list()).toHaveLength(4);
        for (const record of records) expect(service.get(record.kid)).toEqual(record);
      },
    );

    it('stores no installId that is not a canonical UUID', () => {
      service.add({
        kid: 'b'.repeat(32),
        publicKeyB64: pub(1),
        installId: INSTALL_A.toUpperCase(),
      });
      service.reconcile({ kid: 'c'.repeat(32), publicKeyB64: pub(2) }, undefined, {
        installId: 'not-a-uuid',
      });

      expect(service.list().map((d) => d.installId)).toEqual([undefined, undefined]);
    });

    it('lets a delivery set the installId only on a record without one that is not verified', () => {
      const [open, grouped, trusted] = ['a', 'b', 'c'].map((c) => c.repeat(32));
      service.add({ kid: open, publicKeyB64: pub(1) });
      service.add({ kid: grouped, publicKeyB64: pub(2), installId: INSTALL_A });
      service.add({ kid: trusted, publicKeyB64: pub(3), ...verified });

      [open, grouped, trusted].forEach((kid, i) =>
        service.reconcile({ kid, publicKeyB64: pub(i + 1) }, undefined, { installId: INSTALL_B }),
      );

      expect(service.get(open)?.installId).toBe(INSTALL_B);
      expect(service.get(grouped)?.installId).toBe(INSTALL_A);
      expect(service.get(trusted)?.installId).toBeUndefined();
    });
  });

  describe('same-kid reconnect policy continuity (paired-kid-continuity)', () => {
    const INSTALL = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const pub = (fill: number) => Buffer.from(new Uint8Array(32).fill(fill)).toString('base64');

    const seedMultiWorkspaceGrants = (kid: string): void => {
      sqlite.exec("INSERT INTO project_workspaces (id) VALUES ('w1'), ('w2')");
      const insertGrant = sqlite.prepare(
        'INSERT INTO paired_device_workspace_grants (device_kid, workspace_id) VALUES (?, ?)',
      );
      insertGrant.run(kid, 'w1');
      insertGrant.run(kid, 'w2');
    };

    const grantsFor = (kid: string): string[] =>
      (
        sqlite
          .prepare(
            'SELECT workspace_id FROM paired_device_workspace_grants WHERE device_kid = ? ORDER BY workspace_id',
          )
          .all(kid) as Array<{ workspace_id: string }>
      ).map((row) => row.workspace_id);

    it('same-kid reconcile (email seam, unchanged key) preserves verified trust, alias, and multi-workspace grants', () => {
      const kid = 'same'.repeat(8);
      service.add({
        kid,
        publicKeyB64: pub(1),
        trust: 'verified',
        verifiedVia: 'qr',
        verifiedAt: '2026-06-01T00:00:00.000Z',
        installId: INSTALL,
      });
      service.setLocalAlias(kid, 'My Pixel');
      seedMultiWorkspaceGrants(kid);

      const reconnected = service.reconcile({ kid, publicKeyB64: pub(1) }, undefined, {
        installId: INSTALL,
      });

      expect(reconnected).toMatchObject({
        kid,
        trust: 'verified',
        verifiedVia: 'qr',
        localAlias: 'My Pixel',
        installId: INSTALL,
      });
      expect(grantsFor(kid)).toEqual(['w1', 'w2']);
      expect(service.list()).toHaveLength(1);
    });

    it('same-kid add (QR seam) stays verified and preserves alias and multi-workspace grants', () => {
      const kid = 'qrsm'.repeat(8);
      service.add({
        kid,
        publicKeyB64: pub(2),
        trust: 'verified',
        verifiedVia: 'qr',
        verifiedAt: '2026-06-01T00:00:00.000Z',
        installId: INSTALL,
      });
      service.setLocalAlias(kid, 'Desk phone');
      seedMultiWorkspaceGrants(kid);

      const rePaired = service.add({
        kid,
        publicKeyB64: pub(2),
        trust: 'verified',
        verifiedVia: 'qr',
        verifiedAt: '2026-08-01T00:00:00.000Z',
        installId: INSTALL,
      });

      expect(rePaired).toMatchObject({
        kid,
        trust: 'verified',
        verifiedVia: 'qr',
        localAlias: 'Desk phone',
        installId: INSTALL,
      });
      expect(grantsFor(kid)).toEqual(['w1', 'w2']);
      expect(service.list()).toHaveLength(1);
    });

    it('un-pair deletes the row, alias, and grants; a same-kid re-adoption starts with neither', () => {
      const kid = 'unpr'.repeat(8);
      service.add({
        kid,
        publicKeyB64: pub(3),
        trust: 'verified',
        verifiedVia: 'qr',
        installId: INSTALL,
      });
      service.setLocalAlias(kid, 'Gone alias');
      seedMultiWorkspaceGrants(kid);

      expect(service.revoke(kid)).toBe(true);
      expect(service.get(kid)).toBeNull();
      expect(grantsFor(kid)).toEqual([]);

      const reAdopted = service.reconcile({ kid, publicKeyB64: pub(3) }, undefined, {
        installId: INSTALL,
      });

      expect(reAdopted).toMatchObject({ kid, trust: 'unverified', adoptedVia: 'email-tofu' });
      expect(reAdopted.localAlias).toBeUndefined();
      expect(grantsFor(kid)).toEqual([]);
      expect(service.list()).toHaveLength(1);
    });
  });

  describe('un-pair by the user', () => {
    const KID = '1'.repeat(32);
    const OTHER = '2'.repeat(32);
    const BEFORE = '2026-01-01T00:00:00.000Z';
    const UNPAIRED_AT = '2026-02-01T00:00:00.000Z';
    const AFTER = '2026-03-01T00:00:00.000Z';
    const key = (kid: string) => ({
      kid,
      publicKeyB64: Buffer.alloc(32, Number(kid[0])).toString('base64'),
    });
    const phone = (kid: string) => ({ ...key(kid), label: 'Pixel 8' });
    const refusal = expect.objectContaining({
      code: 'WORKSPACE_DEVICE_PAIRING_REQUIRED',
      details: { reason: 'device-unpaired' },
    });

    const row = (name: string): string | undefined =>
      (
        sqlite.prepare('SELECT value FROM settings WHERE key = ?').get(name) as
          | { value: string }
          | undefined
      )?.value;
    function writeRow(name: string, value: string) {
      sqlite
        .prepare(
          `INSERT INTO settings (id, key, value, created_at, updated_at) VALUES (?, ?, ?, '', '')
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(name, name, value);
    }
    /** An older version ran on this database and saved this record. It does not know the list. */
    function savedByOlderVersion(record: Record<string, unknown> | undefined) {
      const directory = JSON.parse(row('cloud.e2ee.devices')!);
      directory.devices[KID] = record && { ...key(KID), trust: 'unverified', ...record };
      writeRow('cloud.e2ee.devices', JSON.stringify(directory));
    }
    /** The present version starts on the same database. */
    function restart(): E2eeDeviceStoreService {
      const restarted = new E2eeDeviceStoreService(drizzle(sqlite));
      restarted.onModuleInit();
      return restarted;
    }
    const listed = () => Object.keys(JSON.parse(row(UNPAIRED_DEVICES_KEY)!).devices);
    const grant = (kid: string) =>
      sqlite.prepare('INSERT INTO paired_device_workspace_grants VALUES (?, ?)').run(kid, 'ws');
    const granted = () =>
      sqlite.prepare('SELECT device_kid FROM paired_device_workspace_grants').pluck().all();

    beforeEach(() => {
      service.add({ ...phone(KID), addedAt: BEFORE });
      service.add({ ...phone(OTHER), addedAt: BEFORE, trust: 'verified', verifiedVia: 'qr' });
    });

    it('removes record, alias and grants, refuses the key and changes no other phone', () => {
      service.setLocalAlias(KID, 'My phone');
      grant(KID);
      grant(OTHER);
      const other = service.get(OTHER);
      eventEmitter.emit.mockClear();

      expect(service.unpairByUser(KID, UNPAIRED_AT)).toBe(true);

      expect(eventEmitter.emit).toHaveBeenCalledWith(PAIRED_DEVICE_WORKSPACE_ACCESS_REVOKED_EVENT, {
        deviceKid: KID,
        reason: 'device-revoked',
      });
      expect(JSON.parse(row(UNPAIRED_DEVICES_KEY)!)).toEqual({
        v: 1,
        devices: { [KID]: { by: { page: UNPAIRED_AT }, name: 'My phone' } },
      });
      for (const store of [service, restart()]) {
        expect(() => store.reconcile(key(KID))).toThrow(refusal);
        expect(store.list()).toEqual([other]);
        expect(store.isUnpaired(KID)).toBe(true);
        expect(store.listUnpaired()).toEqual([{ kid: KID, name: 'My phone', at: UNPAIRED_AT }]);
        expect(store.reconcile(key(OTHER))).toEqual(other);
      }
      expect(granted()).toEqual([OTHER]);
      expect(readRevokedDeviceKids(sqlite)).toContain(KID);
    });

    it('writes the entry also if the record is already gone', () => {
      service.revoke(KID);

      expect(service.unpairByUser(KID)).toBe(false);

      expect(service.listUnpaired()).toEqual([{ kid: KID, at: expect.any(String) }]);
      expect(() => service.reconcile(key(KID))).toThrow(refusal);
    });

    it('keeps the time of each source, and the latest one counts', () => {
      writeRow(
        UNPAIRED_DEVICES_KEY,
        JSON.stringify({ v: 1, devices: { [KID]: { by: { 'home-1': AFTER }, name: 'Pixel' } } }),
      );
      service.unpairByUser(KID, UNPAIRED_AT);

      expect(JSON.parse(row(UNPAIRED_DEVICES_KEY)!).devices[KID].by).toEqual({
        'home-1': AFTER,
        page: UNPAIRED_AT,
      });
      expect(service.listUnpaired()).toEqual([{ kid: KID, name: 'Pixel', at: AFTER }]);
    });

    it.each([
      ['on this machine', { trust: 'verified', verifiedVia: 'qr' }, false],
      ['from another machine', { trust: 'unverified' }, true],
    ] as const)('ends with a scan %s, without the old grants', (_name, level, preserveVerified) => {
      service.unpairByUser(KID, UNPAIRED_AT);
      grant(KID);

      service.add({ ...phone(KID), adoptedVia: 'qr', ...level }, { preserveVerified });

      expect(service.get(KID)).toMatchObject(level);
      expect(service.listUnpaired()).toEqual([]);
      expect(listed()).toEqual([]);
      expect(granted()).toEqual([]);
      expect(service.reconcile(key(KID))).toMatchObject(level);
    });

    describe('after a rollback', () => {
      beforeEach(() => void service.unpairByUser(KID, UNPAIRED_AT));

      it('still refuses a phone that the older version took by a plain delivery', () => {
        savedByOlderVersion({ adoptedVia: 'email-tofu', addedAt: AFTER });
        const updated = restart();

        expect(updated.get(KID)).toBeNull();
        expect(updated.isUnpaired(KID)).toBe(true);
        expect(updated.markVerified(KID)).toBeNull();
        expect(() => updated.reconcile(key(KID))).toThrow(refusal);
      });

      const again = [
        [
          'a scan there',
          { trust: 'verified', verifiedVia: 'qr', verifiedAt: AFTER, addedAt: AFTER },
        ],
        ['a scan from another machine', { adoptedVia: 'qr', addedAt: AFTER }],
        [
          'a number comparison',
          {
            trust: 'verified',
            adoptedVia: 'email-tofu',
            verifiedVia: 'safety-number',
            verifiedAt: AFTER,
            addedAt: AFTER,
          },
        ],
      ] as const;

      it.each(again)('accepts the phone after %s, and forgets the un-pair', (_name, record) => {
        savedByOlderVersion(record);
        grant(KID);
        const updated = restart();

        expect(updated.get(KID)).toMatchObject(record);
        expect(updated.isUnpaired(KID)).toBe(false);
        expect(listed()).toEqual([]);
        // A later normal scan keeps the grants that the user set in the older version.
        updated.add({ ...phone(KID), adoptedVia: 'qr' });
        expect(granted()).toEqual([KID]);
        // The entry is gone, so a repeated old sign-out cannot make it active again.
        updated.revoke(KID);
        expect(updated.reconcile(key(KID))).toMatchObject({ kid: KID });
      });

      it.each([
        ['add', (store: E2eeDeviceStoreService) => store.add(phone('3'.repeat(32)))],
        ['reconcile', (store: E2eeDeviceStoreService) => store.reconcile(key('3'.repeat(32)))],
        ['revoke', (store: E2eeDeviceStoreService) => store.revoke(KID)],
        ['markVerified', (store: E2eeDeviceStoreService) => store.markVerified(OTHER)],
        ['unpairByUser', (store: E2eeDeviceStoreService) => store.unpairByUser('3'.repeat(32))],
      ])('forgets a finished un-pair also at the first %s', (_name, write) => {
        savedByOlderVersion(again[0][1]);
        const updated = new E2eeDeviceStoreService(drizzle(sqlite));

        write(updated);

        expect(listed()).not.toContain(KID);
      });
    });

    it.each([
      ['no JSON', 'broken'],
      ['null', 'null'],
      ['another version', JSON.stringify({ v: 2, devices: { [KID]: { by: { page: AFTER } } } })],
      ['no map', JSON.stringify({ v: 1, devices: [] })],
      [
        'bad entries',
        JSON.stringify({
          v: 1,
          devices: {
            [KID]: { by: {} },
            [OTHER]: { by: { page: 'no time' } },
            x: { by: { page: AFTER } },
          },
        }),
      ],
    ])('refuses nobody because of a damaged list: %s', (_name, value) => {
      const devices = row('cloud.e2ee.devices');
      writeRow(UNPAIRED_DEVICES_KEY, value);
      const restarted = restart();

      expect(row('cloud.e2ee.devices')).toBe(devices);
      expect(restarted.list()).toHaveLength(2);
      for (const kid of [KID, OTHER]) expect(() => restarted.reconcile(key(kid))).not.toThrow();
      restarted.unpairByUser(KID);
      expect(() => restarted.reconcile(key(KID))).toThrow(refusal);
      expect(() => restarted.reconcile(key(OTHER))).not.toThrow();
    });
  });
});
