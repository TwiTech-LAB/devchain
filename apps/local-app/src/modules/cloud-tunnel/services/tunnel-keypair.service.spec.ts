import { createPublicKey, verify } from 'crypto';
import type Database from 'better-sqlite3';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { TunnelKeypairService } from './tunnel-keypair.service';

describe('TunnelKeypairService', () => {
  let service: TunnelKeypairService;
  let sqlite: Database.Database;
  let db: BetterSQLite3Database;

  beforeEach(() => {
    ({ sqlite, db } = createTestDatabase());
    service = new TunnelKeypairService(db);
  });

  afterEach(() => sqlite.close());

  it('should generate a valid Ed25519 keypair', async () => {
    const kp = await service.getOrCreate();
    expect(kp.publicKey).toBeDefined();
    expect(kp.privateKey).toBeDefined();

    const pubKeyDer = Buffer.from(kp.publicKey, 'base64');
    const pubKey = createPublicKey({ key: pubKeyDer, format: 'der', type: 'spki' });
    expect(pubKey.asymmetricKeyType).toBe('ed25519');
  });

  it('reloads the persisted keypair in a fresh service', async () => {
    const generated = await service.getOrCreate();
    const reloaded = new TunnelKeypairService(db);
    expect(await reloaded.getOrCreate()).toEqual(generated);
  });

  it('reads the persisted instance ID without creating a keypair', async () => {
    expect(service.getInstanceId()).toBeNull();
    expect(
      sqlite.prepare("SELECT key FROM settings WHERE key LIKE 'cloud.tunnel.%'").all(),
    ).toEqual([]);

    await service.getOrCreate();
    expect(service.getInstanceId()).toBeNull();
    const instanceId = 'c347e143-abaf-4b13-bd33-fbc65649a0e3';
    await service.setInstanceId(instanceId);

    const reloaded = new TunnelKeypairService(db);
    expect(reloaded.getInstanceId()).toBe(instanceId);
  });

  it('should return existing keypair on getOrCreate second call', async () => {
    const first = await service.getOrCreate();
    const second = await service.getOrCreate();
    expect(first.publicKey).toBe(second.publicKey);
    expect(first.privateKey).toBe(second.privateKey);
  });

  it('should produce a verifiable Ed25519 signature', async () => {
    const kp = await service.getOrCreate();
    const payload = 'test-nonce-12345' + '' + '2026-01-01T00:00:00Z';
    const signature = await service.sign(payload, kp.privateKey);

    const pubKeyDer = Buffer.from(kp.publicKey, 'base64');
    const pubKey = createPublicKey({ key: pubKeyDer, format: 'der', type: 'spki' });

    const isValid = verify(null, Buffer.from(payload), pubKey, Buffer.from(signature, 'base64'));
    expect(isValid).toBe(true);
  });
});
