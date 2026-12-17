import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createOperatorPermissionPolicy,
  generateX25519KeyPair,
  operatorProgressProof,
  operatorVmPermission,
} from '@devchain/shared';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { resetEnvConfig } from '../../../common/config/env.config';
import { AllExceptionsFilter } from '../../../common/filters/http-exception.filter';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { TunnelKeypairService } from '../../cloud-tunnel/services/tunnel-keypair.service';
import { CloudSessionManagerService } from '../../cloud/services/cloud-session-manager.service';
import { EncryptedTokenStoreService } from '../../cloud/services/encrypted-token-store.service';
import type { CloudTokens } from '../../cloud/types';
import { E2eeKeypairService } from '../../e2ee/services/e2ee-keypair.service';
import { EventsService } from '../../events/services/events.service';
import { REALTIME_BROADCASTER } from '../../realtime/ports/realtime-broadcaster.port';
import { HOST_OPERATOR_PUBLIC_SETTINGS_CHANGED_EVENT } from '../../settings/local/delegates/operator-public-settings.delegate';
import { SettingsService } from '../../settings/services/settings.service';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import { hostRoutes } from '../contract/host-routes';
import { hashHostApiKey } from '../host-api-key';
import { HostApiKeyModule } from './host-api-key.module';
import { HostHelperService } from './host-helper.service';
import { HostOperatorPublicSettingsController } from './host-operator-public-settings.controller';
import { operatorPublicSettingsRevision } from './host-operator-public-settings-revision';
import { HostOperatorPublicSettingsService } from './host-operator-public-settings.service';

const BASE = '/api/host/operator-public-settings';
const KEY = `dck_${'a'.repeat(43)}`;
const vmKey = generateX25519KeyPair((size) => Buffer.alloc(size, 1));
const helperKey = generateX25519KeyPair((size) => Buffer.alloc(size, 2));
const HELPER = {
  kid: helperKey.kid,
  publicKey: Buffer.from(helperKey.publicKey).toString('base64url'),
};
const PUSHED = {
  publicEnabled: true,
  tokenAccessEnabled: true,
  linkHash: 'a'.repeat(64),
  allowlist: ['192.0.2.0/24', '::ffff:0:192.0.2.1'],
  confirmDestructive: true,
  remoteId: '79f66c07-a1f0-424c-8e42-3ef9345a6bf9',
  name: 'Test VM',
  version: 'b'.repeat(64),
  approvedHelpers: [HELPER],
};
const REVISION = operatorPublicSettingsRevision(PUSHED);
const BODY = { revision: REVISION, settings: PUSHED };
const EMPTY_STATUS = {
  appliedRevision: null,
  version: null,
  cloudInstanceId: null,
  lastConnection: null,
  kid: vmKey.kid,
  publicKey: Buffer.from(vmKey.publicKey).toString('base64url'),
};

describe('Host Operator public settings API', () => {
  let app: NestFastifyApplication;
  let db: ReturnType<typeof createTestDatabase>;
  let settings: SettingsService;
  let root: string;
  let claimPath: string;
  let previousHostDir: string | undefined;
  let changed: jest.Mock;
  let cloudInstanceId: string | null;
  let storedCloudTokens: CloudTokens | null;

  beforeEach(async () => {
    cloudInstanceId = null;
    storedCloudTokens = null;
    root = mkdtempSync(join(tmpdir(), 'operator-public-settings-'));
    claimPath = join(root, 'claim.json');
    previousHostDir = process.env.DEVCHAIN_HOST_ETC_DIR;
    process.env.DEVCHAIN_HOST_ETC_DIR = root;
    const keyDir = join(root, '.devchain');
    mkdirSync(keyDir);
    writeFileSync(claimPath, JSON.stringify({ userName: 'vm', port: 3000, homePath: root }));
    writeFileSync(join(keyDir, 'host-api-key'), `${hashHostApiKey(KEY)}\n`);
    resetEnvConfig();

    db = createTestDatabase();
    const events = new EventEmitter2();
    changed = jest.fn(() => db.sqlite.inTransaction);
    events.on(HOST_OPERATOR_PUBLIC_SETTINGS_CHANGED_EVENT, changed);
    settings = new SettingsService(db.db, events);
    const moduleRef = await Test.createTestingModule({
      imports: [HostApiKeyModule],
      controllers: [HostOperatorPublicSettingsController],
      providers: [
        HostOperatorPublicSettingsService,
        HostHelperService,
        CloudSessionManagerService,
        {
          provide: EncryptedTokenStoreService,
          useValue: {
            retrieve: () => storedCloudTokens,
            clear: () => {
              storedCloudTokens = null;
            },
          },
        },
        { provide: EventsService, useValue: { publish: jest.fn() } },
        { provide: REALTIME_BROADCASTER, useValue: { broadcastEvent: jest.fn() } },
        { provide: TunnelKeypairService, useValue: { getInstanceId: () => cloudInstanceId } },
        {
          provide: E2eeKeypairService,
          useValue: {
            exportPublic: async () => ({
              kid: vmKey.kid,
              publicKeyB64: Buffer.from(vmKey.publicKey).toString('base64'),
            }),
          },
        },
        { provide: SettingsService, useValue: settings },
        { provide: ProcessExecutor, useValue: { run: jest.fn() } },
      ],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), {
      logger: false,
    });
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterEach(async () => {
    await app.close();
    db.sqlite.close();
    rmSync(root, { force: true, recursive: true });
    if (previousHostDir === undefined) delete process.env.DEVCHAIN_HOST_ETC_DIR;
    else process.env.DEVCHAIN_HOST_ETC_DIR = previousHostDir;
    resetEnvConfig();
  });

  const put = (payload: Record<string, unknown> = BODY) =>
    app.inject({ method: 'PUT', url: BASE, payload });
  const status = () => app.inject({ method: 'GET', url: `${BASE}/status` });

  it('stores the snapshot separately and reports it from fresh settings storage', async () => {
    const originalLocal = settings.getOperatorMcpSettings();
    expect((await status()).json()).toEqual(EMPTY_STATUS);
    const response = await put();
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ revision: REVISION });
    expect((await status()).json()).toEqual({
      ...EMPTY_STATUS,
      appliedRevision: REVISION,
      version: PUSHED.version,
    });
    const restartedSettings = new SettingsService(db.db, new EventEmitter2());
    expect(restartedSettings.getHostOperatorPublicSettings()).toEqual({
      revision: REVISION,
      settings: PUSHED,
      lastConnection: null,
    });
    expect(restartedSettings.getOperatorMcpSettings()).toEqual(originalLocal);
    const hostSettings = app.get(HostOperatorPublicSettingsService);
    expect(hostSettings.getApprovedHelper(HELPER.kid)).toEqual(HELPER);
    expect(hostSettings.getApprovedHelper(vmKey.kid)).toBeNull();
  });

  it('binds permissions to the signed-in VM and remembers withdrawal across restart', async () => {
    const instanceId = 'c347e143-abaf-4b13-bd33-fbc65649a0e3';
    cloudInstanceId = instanceId;
    storedCloudTokens = {
      accessToken: 'test-access-token',
      refreshToken: 'test-refresh-token',
      userId: 'test-user',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    };
    await app.get(CloudSessionManagerService).onModuleInit();
    const proof = (generation: number, accountId = 'test-user') =>
      operatorVmPermission(
        createOperatorPermissionPolicy({
          v: 1,
          generation,
          accountId,
          controlEnabled: true,
          homeInstanceId: 'c367e143-abaf-4b13-bd33-fbc65649a0e3',
          baseVersion: PUSHED.version,
          allowlist: PUSHED.allowlist,
          workspaces: [{ workspaceId: 'a', name: 'A' }],
          projects: [],
          assignments: [{ remoteId: PUSHED.remoteId, instanceId, projectIds: [] }],
        }),
        instanceId,
      )!;
    const permission = proof(1);
    expect((await put({ ...BODY, permission: proof(1, 'other') })).statusCode).toBe(400);
    expect(settings.getHostOperatorPublicSettings()).toBeNull();
    expect((await put({ ...BODY, permission })).statusCode).toBe(202);
    expect((await status()).json()).not.toHaveProperty('permissions');
    const current = await app.inject({ method: 'GET', url: BASE + '/status?permissions=1' });
    expect(current.json().permissions).toEqual({ v: 1, digest: permission.digest });
    const restarted = new SettingsService(db.db, new EventEmitter2());
    const base = { ...BODY, lastConnection: null };
    expect(restarted.getHostOperatorPublicSettings()).toEqual(base);
    expect(restarted.getHostOperatorPermission()).toEqual(permission);
    const withdraw = {
      revision: REVISION,
      permission: null,
      expectedPermissionDigest: permission.digest,
    };
    expect((await put({ ...withdraw, expectedPermissionDigest: null })).statusCode).toBe(409);
    expect((await put(withdraw)).statusCode).toBe(202);
    expect(restarted.getHostOperatorPermission()).toBeNull();
    expect((await put({ ...BODY, permission })).statusCode).toBe(409);
    expect(restarted.getHostOperatorPermission()).toBeNull();
    expect(
      (await put({ ...withdraw, permission: proof(2), expectedPermissionDigest: null })).statusCode,
    ).toBe(202);
    expect(restarted.getHostOperatorPermission()).toEqual(proof(2));
    expect(restarted.getHostOperatorPublicSettings()).toEqual(base);
    expect(changed).toHaveBeenCalledTimes(3);
    expect(changed).toHaveLastReturnedWith(false);
  });

  it('keeps progress outside the strict v1 snapshot and invalidates stale VM assignments', async () => {
    const instanceId = 'c347e143-abaf-4b13-bd33-fbc65649a0e3';
    const projectId = '63b706f4-5c8f-4451-b06f-cfcd3068248d';
    cloudInstanceId = instanceId;
    storedCloudTokens = {
      accessToken: 'test-access-token',
      refreshToken: 'test-refresh-token',
      userId: 'test-user',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    };
    await app.get(CloudSessionManagerService).onModuleInit();
    const policy = {
      homeInstanceId: 'c367e143-abaf-4b13-bd33-fbc65649a0e3',
      baseVersion: PUSHED.version,
      revision: 'e'.repeat(64),
      allowlist: PUSHED.allowlist,
    };
    const assignment = { remoteId: PUSHED.remoteId, instanceId, projectIds: [projectId] };
    const proof = operatorProgressProof(policy, assignment);
    const progress = {
      ...proof,
      ...assignment,
      baseVersion: PUSHED.version,
      baseRevision: REVISION,
      confirmedAt: new Date().toISOString(),
    };
    const host = app.get(HostOperatorPublicSettingsService);
    const check = () => host.checkProgress('::ffff:192.0.2.1', proof.revision, proof.digest);
    await put();
    expect(check().kind).toBe('disabled');
    const before = settings.getHostOperatorPublicSettings();
    expect((await put({ ...BODY, progress })).statusCode).toBe(202);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(check()).toEqual({ kind: 'admitted', progress });
    expect(host.checkProgress('203.0.113.1', proof.revision, proof.digest).kind).toBe('forbidden');
    expect(host.checkProgress('192.0.2.1', proof.revision, 'b'.repeat(64)).kind).toBe('disabled');
    expect((await status()).json()).not.toHaveProperty('progress');
    const current = await app.inject({ method: 'GET', url: BASE + '/status?progress=2' });
    expect(current.json().progress).toEqual({
      v: 2,
      digest: proof.digest,
      homeInstanceId: policy.homeInstanceId,
    });
    const restarted = new SettingsService(db.db, new EventEmitter2());
    expect(restarted.getHostOperatorPublicSettings()).toEqual(before);
    expect(restarted.getHostOperatorProgress()).toEqual(progress);
    const withdrawal = { revision: REVISION, progress: null, expectedProgressDigest: proof.digest };
    expect((await put({ ...withdrawal, expectedProgressDigest: 'a'.repeat(64) })).statusCode).toBe(
      409,
    );
    expect((await put({ ...withdrawal, revision: '0'.repeat(64) })).statusCode).toBe(409);
    expect(check().kind).toBe('admitted');
    expect((await put(withdrawal)).statusCode).toBe(202);
    expect(check().kind).toBe('disabled');
    expect(restarted.getHostOperatorProgress()).toBeNull();
    expect(restarted.getHostOperatorPublicSettings()).toEqual(before);
    expect(host.getApprovedHelper(HELPER.kid)).toEqual(HELPER);
    expect(changed).toHaveBeenCalledTimes(3);
    expect((await put({ ...BODY, progress })).statusCode).toBe(202);
    for (const mismatch of [
      { baseRevision: '0'.repeat(64) },
      { projectIds: [] },
      { remoteId: instanceId },
      { instanceId: projectId },
    ]) {
      expect((await put({ ...BODY, progress: { ...progress, ...mismatch } })).statusCode).toBe(400);
    }
    cloudInstanceId = projectId;
    expect(check().kind).toBe('disabled');
    cloudInstanceId = instanceId;
    db.sqlite
      .prepare(
        "INSERT INTO settings (id,key,value,created_at,updated_at) VALUES ('abandoned','host.abandonedProjects',?,datetime('now'),datetime('now'))",
      )
      .run(JSON.stringify([projectId]));
    expect(check().kind).toBe('disabled');
    await put();
    expect(
      db.sqlite.prepare("SELECT value FROM settings WHERE key='hostOperatorProgress'").get(),
    ).toBeUndefined();
    expect(restarted.getHostOperatorPublicSettings()).toEqual(before);
  });

  it('stores concurrent duplicate pushes once and emits once', async () => {
    const writes = db.sqlite.prepare('SELECT total_changes() AS count').pluck();
    const before = Number(writes.get());
    const responses = await Promise.all([put(), put()]);
    expect(responses.map((response) => response.statusCode)).toEqual([202, 202]);
    expect(Number(writes.get()) - before).toBe(1);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed).toHaveLastReturnedWith(false);
  });

  it('reports the stored instance ID with a Cloud session and clears it after sign-out', async () => {
    const instanceId = 'c347e143-abaf-4b13-bd33-fbc65649a0e3';
    cloudInstanceId = instanceId;
    storedCloudTokens = {
      accessToken: 'test-access-token',
      refreshToken: 'test-refresh-token',
      userId: 'test-user',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    };
    const cloudSession = app.get(CloudSessionManagerService);
    await cloudSession.onModuleInit();

    const response = await status();
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toEqual({ ...EMPTY_STATUS, cloudInstanceId: instanceId });
    expect(hostRoutes.getOperatorPublicSettingsStatus.statuses[200].parse(body)).toEqual(body);

    await cloudSession.disconnect();

    const signedOut = await status();
    expect(signedOut.statusCode).toBe(200);
    expect(signedOut.json()).toEqual(EMPTY_STATUS);
    expect(app.get(TunnelKeypairService).getInstanceId()).toBe(instanceId);
  });

  it('preserves the last connection when saving a new snapshot', async () => {
    await put();
    const lastConnection = { at: '2026-01-01T10:00:00.000Z', ip: '192.0.2.1' };
    const next = { ...PUSHED, version: 'c'.repeat(64) };
    const nextRevision = operatorPublicSettingsRevision(next);
    const [, response] = await Promise.all([
      settings.updateHostOperatorPublicSettings((current) =>
        current ? { ...current, lastConnection } : current,
      ),
      put({ revision: nextRevision, settings: next }),
    ]);

    expect(response.statusCode).toBe(202);
    expect((await status()).json()).toEqual({
      ...EMPTY_STATUS,
      appliedRevision: nextRevision,
      version: next.version,
      lastConnection,
    });
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('keeps the approved helper and version until a new snapshot is accepted', async () => {
    await put();
    const hostSettings = app.get(HostOperatorPublicSettingsService);
    const settings = { ...PUSHED, version: 'c'.repeat(64), approvedHelpers: [] };
    const response = await put({ revision: REVISION, settings });
    expect(response.statusCode).toBe(400);
    expect((await status()).json()).toMatchObject({ version: PUSHED.version });
    expect(hostSettings.getApprovedHelper(HELPER.kid)).toEqual(HELPER);

    const accepted = await put({ revision: operatorPublicSettingsRevision(settings), settings });
    expect(accepted.statusCode).toBe(202);
    expect((await status()).json()).toMatchObject({ version: settings.version });
    expect(hostSettings.getApprovedHelper(HELPER.kid)).toBeNull();
  });

  it.each([
    ['mismatched revision', { ...BODY, revision: 'f'.repeat(64) }],
    ['malformed remote ID', { ...BODY, settings: { ...PUSHED, remoteId: 'bad-id' } }],
    ['unexpected token digest', { ...BODY, settings: { ...PUSHED, tokenSha256: 'a'.repeat(64) } }],
    [
      'invalid allowlist entry',
      {
        settings: { ...PUSHED, allowlist: ['192.0.2.0/33'] },
        revision: operatorPublicSettingsRevision({ ...PUSHED, allowlist: ['192.0.2.0/33'] }),
      },
    ],
  ] as const)('rejects a %s without changing stored settings', async (_label, payload) => {
    await put();
    const response = await put(payload);
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain('192.0.2.0/33');
    expect(settings.getHostOperatorPublicSettings()?.revision).toBe(REVISION);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('refuses both routes without a VM claim', async () => {
    rmSync(claimPath);
    const responses = await Promise.all([put(), status()]);
    expect(responses.map((response) => response.statusCode)).toEqual([409, 409]);
    for (const response of responses) {
      expect(response.json()).toMatchObject({ details: { code: 'NOT_A_HOST' } });
    }
    expect(settings.getHostOperatorPublicSettings()).toBeNull();
    expect(changed).not.toHaveBeenCalled();
  });

  it('requires the VM key for non-loopback PUT and status requests', async () => {
    const peer = { remoteAddress: '192.0.2.10' };
    const requests = [
      { ...peer, method: 'PUT', url: BASE, payload: BODY },
      { ...peer, method: 'GET', url: `${BASE}/status` },
    ] as const;
    for (const request of requests) {
      const rejected = await app.inject(request);
      expect(rejected.statusCode).toBe(401);
      expect(rejected.json()).toMatchObject({ code: 'HOST_API_KEY_REJECTED' });
    }
    expect(settings.getHostOperatorPublicSettings()).toBeNull();
    const headers = { authorization: `Bearer ${KEY}` };
    const [write, read] = requests;
    expect((await app.inject({ ...write, headers })).statusCode).toBe(202);
    expect((await app.inject({ ...read, headers })).statusCode).toBe(200);
  });
});
