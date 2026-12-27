/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Cross-component matrix for the records that one phone or one app can leave behind.
 *
 * Layer: **backend integration** (real `:memory:` SQLite `E2eeDeviceStoreService` + real
 * `E2eePairingService.completeQrPairing` + real `E2eeTrustService.adoptPeerKeyTofu`). No
 * message from outside removes a saved phone, renames it or lowers its level; only the user
 * does. This holds across both adopt seams (QR complete and the plain delivery).
 *
 * Why not a cheaper layer: the module-unit specs call one method at a time, so they cannot
 * show what the two seams, the page list, the live-event lane and the receiver list make of
 * the same records together.
 *
 * The same-kid continuity section below proves the PC-side policy the mobile logout
 * change relies on: an ordinary logout that PRESERVES the mobile X25519 keypair must keep
 * the device row (verified trust, localAlias, explicit multi-workspace grants) intact on
 * both reconnect seams, while desktop Un-pair remains the one path that resets a device.
 */
import Database from 'better-sqlite3';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  CryptoEnvelopeService,
  isE2eeEnvelope,
  generateX25519KeyPair,
  deriveSharedKey,
  bytesToBase64,
  base64ToBytes,
  buildPairingTranscript,
  computePairingMac,
  type E2eeContext,
  type E2eeKeyProvider,
} from '@devchain/shared';
import { E2eeKeypairService } from '../../e2ee/services/e2ee-keypair.service';
import { E2eeDeviceStoreService } from '../../e2ee/services/e2ee-device-store.service';
import { E2eeTrustService } from '../../e2ee/services/e2ee-trust.service';
import { E2eePairingService } from '../../e2ee/services/e2ee-pairing.service';
import { PairedDeviceWorkspaceAccessService } from '../../e2ee/services/paired-device-workspace-access.service';
import { DEFAULT_PROJECT_WORKSPACE_ID } from '../../storage/db/schema';
import { NotFoundError } from '../../../common/errors/error-types';
import { AllExceptionsFilter } from '../../../common/filters/http-exception.filter';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { E2eePairingController } from '../../e2ee/controllers/e2ee-pairing.controller';
import { E2eeTrustController } from '../../e2ee/controllers/e2ee-trust.controller';
import * as hostApiKey from '../../remotes/host-api-key';
import { NotificationRecipientResolverService } from '../../cloud/services/notification-recipient-resolver.service';
import { TunnelPushCryptoService } from './tunnel-push-crypto.service';
import { TunnelRpcCryptoService } from './tunnel-rpc-crypto.service';

const INSTANCE_ID = 'inst-dedup';

// Canonical UUID v4 (valid against both the mobile `[1-5]` and PC `[1-8]` install-id regex).
// The SAME value identifies one app install across ordinary same-kid reconnects and
// exceptional same-install identity rotation.
const INSTALL_ID = '11111111-1111-4111-8111-111111111111';
// A genuinely different app install (fresh install / another phone → its own kid).
const INSTALL_ID_B = '55555555-5555-4555-8555-555555555555';
const SECOND_WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';

function makeRng(seed: number): (n: number) => Uint8Array {
  let s = seed >>> 0;
  return (n: number) => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      s ^= s << 13;
      s ^= s >>> 17;
      s ^= s << 5;
      out[i] = s & 0xff;
    }
    return out;
  };
}

describe('Paired-device-dedup convergence matrix (Phase 1 Task:5) — real store + real pairing/trust', () => {
  let sqlite: Database.Database;
  let keypair: E2eeKeypairService;
  let deviceStore: E2eeDeviceStoreService;
  let trust: E2eeTrustService;
  let pairing: E2eePairingService;
  let access: PairedDeviceWorkspaceAccessService;

  const reqCtx = (method: string): E2eeContext => ({
    lane: 'rpc',
    direction: 'mobile-to-pc',
    instanceId: INSTANCE_ID,
    routeKey: method,
  });

  /** A real "phone" keypair + envelope sealing under the pairwise shared key with the PC. */
  async function mobileEnvelopeFor(seed: number) {
    const pc = await keypair.getOrCreate();
    const mob = generateX25519KeyPair(makeRng(seed));
    const sharedKey = deriveSharedKey(mob.privateKey, pc.publicKey);
    const provider: E2eeKeyProvider = {
      resolveSealKey: () => ({ kid: mob.kid, key: sharedKey }),
      getKeyById: (kid) => (kid === pc.kid || kid === mob.kid ? sharedKey : undefined),
    };
    const envelope = new CryptoEnvelopeService(provider, makeRng(0x3333));
    return { kid: mob.kid, publicKeyB64: bytesToBase64(mob.publicKey), envelope };
  }

  /** Another base64 text of the same 32 bytes: the last character carries two unused bits. */
  function otherText(publicKeyB64: string): string {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const last = alphabet[alphabet.indexOf(publicKeyB64[42]) ^ 1];
    return `${publicKeyB64.slice(0, 42)}${last}=`;
  }

  /** Records are ordered by `addedAt`, which has millisecond steps. */
  const nextMillisecond = () => new Promise((resolve) => setTimeout(resolve, 2));

  const mainEntries = () =>
    trust
      .listDevices()
      .filter((d) => !d.olderEntry)
      .map((d) => d.kid);

  async function qrCompletionInput(
    channelId: string,
    phoneKid: string,
    phonePublicKeyB64: string,
    installId?: string,
  ) {
    const pc = await keypair.getOrCreate();
    const begun = await pairing.beginQrPairing(channelId);
    expect(begun.pcEncKid).toBe(pc.kid);
    const transcript = buildPairingTranscript({
      pcPublicKey: pc.publicKey,
      pcKid: pc.kid,
      mobilePublicKey: base64ToBytes(phonePublicKeyB64),
      mobileKid: phoneKid,
      channelId,
    });
    const mac = computePairingMac(base64ToBytes(begun.pairingSecret), transcript);
    return {
      channelId,
      deviceEncPubKey: phonePublicKeyB64,
      deviceEncKid: phoneKid,
      pairingMac: bytesToBase64(mac),
      ...(installId !== undefined ? { installId } : {}),
    };
  }

  /** The renderer QR `complete` write: real `beginQrPairing` → valid MAC → `completeQrPairing`. */
  async function qrComplete(
    channelId: string,
    phoneKid: string,
    phonePublicKeyB64: string,
    installId?: string,
  ): Promise<void> {
    await pairing.completeQrPairing(
      await qrCompletionInput(channelId, phoneKid, phonePublicKeyB64, installId),
      true,
    );
  }

  it('preserves signed enrollment when QR completion follows a signed adopt', async () => {
    const phone = await mobileEnvelopeFor(0xe11011);
    trust.adoptPeerKeyTofu(phone, INSTALL_ID, { enrollment: 'signed' });

    await qrComplete('signed-enrollment-qr', phone.kid, phone.publicKeyB64, INSTALL_ID);

    expect(deviceStore.get(phone.kid)).toMatchObject({
      enrollment: 'signed',
      trust: 'verified',
      verifiedVia: 'qr',
    });
  });

  it('returns enrollment in GET /api/e2ee/devices without key material', async () => {
    const phone = await mobileEnvelopeFor(0xe11012);
    trust.adoptPeerKeyTofu(phone, INSTALL_ID, { enrollment: 'signed' });
    const module = await Test.createTestingModule({
      controllers: [E2eeTrustController],
      providers: [
        { provide: E2eeTrustService, useValue: trust },
        { provide: E2eePairingService, useValue: pairing },
        { provide: PairedDeviceWorkspaceAccessService, useValue: access },
      ],
    }).compile();
    const app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), {
      logger: false,
    });
    try {
      await app.init();
      const response = await app.inject({ method: 'GET', url: '/api/e2ee/devices' });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual([
        expect.objectContaining({ kid: phone.kid, enrollment: 'signed' }),
      ]);
      expect(response.json()[0]).not.toHaveProperty('publicKeyB64');
    } finally {
      await app.close();
    }
  });

  beforeEach(() => {
    sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, value TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE paired_device_workspace_grants (
        device_kid TEXT NOT NULL, workspace_id TEXT NOT NULL,
        PRIMARY KEY (device_kid, workspace_id)
      );
      CREATE TABLE project_workspaces (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, is_default INTEGER NOT NULL,
        position INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      )
    `);
    const insertWorkspace = sqlite.prepare(
      `INSERT INTO project_workspaces
       (id, name, is_default, position, created_at, updated_at)
       VALUES (?, ?, ?, ?, '2026-01-01', '2026-01-01')`,
    );
    insertWorkspace.run(DEFAULT_PROJECT_WORKSPACE_ID, 'Default', 1, 0);
    insertWorkspace.run(SECOND_WORKSPACE_ID, 'W2', 0, 1);
    const db = drizzle(sqlite);
    keypair = new E2eeKeypairService(db);
    deviceStore = new E2eeDeviceStoreService(db);
    trust = new E2eeTrustService(keypair, deviceStore);
    pairing = new E2eePairingService(keypair, deviceStore);
    access = new PairedDeviceWorkspaceAccessService(db, deviceStore, new EventEmitter2());
  });

  afterEach(() => sqlite.close());

  // HTTP with a real device directory verifies admission and persisted trust together.
  describe('helper authority on the receiving machine', () => {
    const nic = '192.0.2.10';
    const lanPeer = '192.0.2.11';
    const loopback = '127.0.0.1';
    const host = `${nic}:3000`;
    const origin = `http://${host}`;
    const devicesUrl = '/api/e2ee/devices';
    const completeUrl = '/api/e2ee/pairing/complete';
    let app: NestFastifyApplication;

    beforeEach(async () => {
      const module = await Test.createTestingModule({
        controllers: [E2eePairingController, E2eeTrustController],
        providers: [
          { provide: E2eePairingService, useValue: pairing },
          { provide: E2eeTrustService, useValue: trust },
          { provide: PairedDeviceWorkspaceAccessService, useValue: access },
        ],
      }).compile();
      const adapter = new FastifyAdapter();
      adapter.getInstance().addHook('onRequest', (request, _reply, done) => {
        // Fastify's injection supplies the remote socket address but no local NIC address.
        Object.defineProperty(request.raw.socket, 'localAddress', { value: nic });
        done();
      });
      app = module.createNestApplication<NestFastifyApplication>(adapter, { logger: false });
      app.useGlobalFilters(new AllExceptionsFilter());
      await app.init();
    });

    afterEach(async () => {
      await app.close();
      jest.restoreAllMocks();
    });

    it('has no route that adds a phone without a scan', async () => {
      const phone = await mobileEnvelopeFor(99);
      const response = await app.inject({
        method: 'POST',
        url: `${devicesUrl}/adopt`,
        headers: { host, origin },
        remoteAddress: loopback,
        payload: { kid: phone.kid, publicKeyB64: phone.publicKeyB64 },
      });

      expect(response.statusCode).toBe(404);
      expect(deviceStore.list()).toEqual([]);
    });

    it.each([
      ['loopback', loopback, origin, false, 200],
      ['same-machine NIC', nic, origin, false, 200],
      ['another machine', lanPeer, origin, false, 403],
      ['cross-origin browser', nic, 'https://other.invalid', false, 403],
      ['claimed host', nic, origin, true, 403],
    ])(
      'enforces access to helper grants from %s',
      async (_label, remoteAddress, requestOrigin, claimed, status) => {
        jest.spyOn(hostApiKey, 'isClaimedHost').mockReturnValue(claimed);
        const phone = await mobileEnvelopeFor(100);
        deviceStore.add({ ...phone, trust: 'verified' });
        const grant = await app.inject({
          method: 'PUT',
          url: `${devicesUrl}/${phone.kid}/helper-approval`,
          headers: { host, origin: requestOrigin },
          remoteAddress,
          payload: { canApproveHelpers: true },
        });

        expect(grant.statusCode).toBe(status);
        expect(deviceStore.get(phone.kid)?.canApproveHelpers).toBe(
          status === 200 ? true : undefined,
        );
      },
    );

    it.each([
      ['another machine', lanPeer, origin, 403, 'unverified'],
      ['cross-origin browser', nic, 'https://other.invalid', 403, 'unverified'],
      ['same-machine NIC', nic, origin, 201, 'verified'],
    ])(
      'enforces access to safety-number verification from %s',
      async (_label, remoteAddress, requestOrigin, status, expectedTrust) => {
        const phone = await mobileEnvelopeFor(101);
        deviceStore.add(phone);
        const response = await app.inject({
          method: 'POST',
          url: `${devicesUrl}/${phone.kid}/verify`,
          headers: { host, origin: requestOrigin },
          remoteAddress,
        });

        expect(response.statusCode).toBe(status);
        expect(deviceStore.get(phone.kid)?.trust).toBe(expectedTrust);
      },
    );

    it.each([
      ['loopback', loopback, origin, 201, 'verified'],
      ['same-machine NIC', nic, origin, 201, 'verified'],
      ['another machine', lanPeer, origin, 201, 'unverified'],
      ['cross-origin browser', nic, 'https://other.invalid', 403, undefined],
    ])(
      'assigns the expected trust to a QR pairing completed from %s',
      async (_label, remoteAddress, requestOrigin, status, expectedTrust) => {
        const phone = await mobileEnvelopeFor(102);
        const payload = await qrCompletionInput('pairing', phone.kid, phone.publicKeyB64);
        const response = await app.inject({
          method: 'POST',
          url: completeUrl,
          headers: { host, origin: requestOrigin },
          remoteAddress,
          payload,
        });

        expect(response.statusCode).toBe(status);
        if (status === 201)
          expect(response.json()).toEqual({ kid: phone.kid, trust: expectedTrust });
        expect(deviceStore.get(phone.kid)?.trust).toBe(expectedTrust);
      },
    );

    it('preserves verified pairings when QR completion arrives from another machine', async () => {
      const verified = await mobileEnvelopeFor(103);
      await qrComplete('local', verified.kid, verified.publicKeyB64, INSTALL_ID);
      deviceStore.setHelperApproval(verified.kid, true);
      const replacement = await mobileEnvelopeFor(104);

      for (const phone of [verified, replacement]) {
        const response = await app.inject({
          method: 'POST',
          url: completeUrl,
          headers: { host, origin },
          remoteAddress: lanPeer,
          payload: await qrCompletionInput('remote', phone.kid, phone.publicKeyB64, INSTALL_ID),
        });
        expect(response.statusCode).toBe(201);
      }

      expect(deviceStore.get(replacement.kid)?.trust).toBe('unverified');
      expect(deviceStore.get(verified.kid)).toMatchObject({
        trust: 'verified',
        canApproveHelpers: true,
      });
    });
  });

  // ── 1. Old phone (no installId) + new PC: append behavior preserved (QR + email) ──────
  describe('old phone (no installId) + new PC — append preserved (backward compat)', () => {
    it.each(['email-TOFU', 'QR'])('%s keeps legacy peers without installId', async (seam) => {
      const phone1 = await mobileEnvelopeFor(0x0101);
      const phone2 = await mobileEnvelopeFor(0x0202);
      if (seam === 'email-TOFU') {
        trust.adoptPeerKeyTofu({ kid: phone1.kid, publicKeyB64: phone1.publicKeyB64 });
        trust.adoptPeerKeyTofu({ kid: phone2.kid, publicKeyB64: phone2.publicKeyB64 });
      } else {
        await qrComplete('chan-old-a', phone1.kid, phone1.publicKeyB64);
        await qrComplete('chan-old-b', phone2.kid, phone2.publicKeyB64);
      }
      const devices = deviceStore.list();
      expect(devices).toHaveLength(2);
      expect(devices.every((d) => d.installId === undefined)).toBe(true);
    });
  });

  // ── 2. Mixed fleet: verified-with-installId + a TOFU-without-installId entry ─────────
  describe('mixed fleet — a new install record does not interact with a no-installId entry', () => {
    it('a TOFU adopt WITH installId leaves a separate no-installId entry untouched', async () => {
      // Phone A: QR-verified, carries installId.
      const phoneA = await mobileEnvelopeFor(0xa1a1);
      await qrComplete('chan-a', phoneA.kid, phoneA.publicKeyB64, INSTALL_ID);

      // A stale same-phone row from a pre-installId client build (NO installId).
      const phoneStale = await mobileEnvelopeFor(0xa2a2);
      trust.adoptPeerKeyTofu({ kid: phoneStale.kid, publicKeyB64: phoneStale.publicKeyB64 });
      expect(deviceStore.list()).toHaveLength(2);

      // Re-login via email-TOFU with installId.
      const phoneNew = await mobileEnvelopeFor(0xa3a3);
      trust.adoptPeerKeyTofu(
        { kid: phoneNew.kid, publicKeyB64: phoneNew.publicKeyB64 },
        INSTALL_ID,
      );

      const devices = deviceStore.list();
      // The no-installId stale entry is NOT matched (installId !== undefined) → untouched.
      expect(devices.find((d) => d.kid === phoneStale.kid)).toBeDefined();
      expect(devices.find((d) => d.kid === phoneStale.kid)?.installId).toBeUndefined();
      // The verified same-install entry is preserved.
      expect(devices.find((d) => d.kid === phoneA.kid)?.trust).toBe('verified');
      // The new entry is stored.
      expect(devices.find((d) => d.kid === phoneNew.kid)?.installId).toBe(INSTALL_ID);
    });
  });

  // ── 3. Both QR completion arrival orders preserve installId ─────────────────────────
  describe('QR arrival orders preserve installId on the verified record', () => {
    it('Order A (complete-first → adopt): installId is on the verified record and survives the adopt', async () => {
      const phone = await mobileEnvelopeFor(0xb1b1);
      await qrComplete('chan-ord-a', phone.kid, phone.publicKeyB64, INSTALL_ID);
      expect(deviceStore.get(phone.kid)).toMatchObject({
        trust: 'verified',
        verifiedVia: 'qr',
        installId: INSTALL_ID,
      });

      // The awaited adopt lands second → reconcile MUST preserve installId + verified label.
      trust.adoptPeerKeyTofu({ kid: phone.kid, publicKeyB64: phone.publicKeyB64 }, INSTALL_ID);
      expect(deviceStore.get(phone.kid)).toMatchObject({
        trust: 'verified',
        verifiedVia: 'qr',
        installId: INSTALL_ID,
      });
    });

    it('Order B (adopt-first → complete): installId lands via adopt, then complete overwrites to verified keeping installId', async () => {
      const phone = await mobileEnvelopeFor(0xb2b2);
      trust.adoptPeerKeyTofu({ kid: phone.kid, publicKeyB64: phone.publicKeyB64 }, INSTALL_ID);
      expect(deviceStore.get(phone.kid)).toMatchObject({
        trust: 'unverified',
        installId: INSTALL_ID,
      });

      await qrComplete('chan-ord-b', phone.kid, phone.publicKeyB64, INSTALL_ID);
      expect(deviceStore.get(phone.kid)).toMatchObject({
        trust: 'verified',
        verifiedVia: 'qr',
        installId: INSTALL_ID,
      });
    });

    it('a prior same-install verified row stays as an older entry when complete re-pairs', async () => {
      const phone1 = await mobileEnvelopeFor(0xb3b3);
      await qrComplete('chan-ord-c1', phone1.kid, phone1.publicKeyB64, INSTALL_ID);
      await nextMillisecond();

      // A re-pair arrives via the adopt lane first (new kid, same installId, unverified).
      const phone2 = await mobileEnvelopeFor(0xb4b4);
      trust.adoptPeerKeyTofu({ kid: phone2.kid, publicKeyB64: phone2.publicKeyB64 }, INSTALL_ID);
      // A delivery never puts a verified phone into the older entries.
      expect(mainEntries()).toEqual([phone2.kid, phone1.kid]);

      await qrComplete('chan-ord-c2', phone2.kid, phone2.publicKeyB64, INSTALL_ID);

      expect(deviceStore.get(phone1.kid)).toMatchObject({ trust: 'verified' });
      expect(mainEntries()).toEqual([phone2.kid]);
      expect(trust.listDevices()).toHaveLength(2);
    });
  });

  // ── 4. Exceptional identity-rotation convergence ────────────────────────────────────
  describe('same-install identity rotation (older entry + explicit revoke)', () => {
    it('QR → QR: an identity reset keeps both records, their grants and ONE main entry', async () => {
      const phone1 = await mobileEnvelopeFor(0xc1c1);
      await qrComplete('chan-qr-1', phone1.kid, phone1.publicKeyB64, INSTALL_ID);
      trust.setLocalAlias(phone1.kid, 'Old local alias');
      await access.updateAccess(phone1.kid, [DEFAULT_PROJECT_WORKSPACE_ID, SECOND_WORKSPACE_ID]);
      await nextMillisecond();

      const phone2 = await mobileEnvelopeFor(0xc2c2);
      await qrComplete('chan-qr-2', phone2.kid, phone2.publicKeyB64, INSTALL_ID);

      expect(deviceStore.get(phone1.kid)).toMatchObject({
        trust: 'verified',
        localAlias: 'Old local alias',
      });
      expect(access.getAccess(phone1.kid).workspaceIds).toHaveLength(2);
      expect(deviceStore.get(phone2.kid)).toMatchObject({
        trust: 'verified',
        installId: INSTALL_ID,
      });
      expect(deviceStore.get(phone2.kid)?.localAlias).toBeUndefined();
      expect(access.getAccess(phone2.kid).explicit).toBe(false);
      expect(mainEntries()).toEqual([phone2.kid]);
    });

    it('QR → email, explicit revoke removed the prior kid → converges to ONE', async () => {
      // Initial QR pair (verified, installId).
      const phone1 = await mobileEnvelopeFor(0xd1d1);
      await qrComplete('chan-em-1', phone1.kid, phone1.publicKeyB64, INSTALL_ID);

      // An explicit sealed revoke removes phone1 using the verified envelope kid.
      expect(trust.revokeDevice(phone1.kid)).toEqual({ kid: phone1.kid, removed: true });

      // The reset identity returns via email TOFU with the same installId.
      const phone2 = await mobileEnvelopeFor(0xd2d2);
      trust.adoptPeerKeyTofu({ kid: phone2.kid, publicKeyB64: phone2.publicKeyB64 }, INSTALL_ID);

      const devices = deviceStore.list();
      expect(devices).toHaveLength(1); // the prior record was already revoked
      expect(devices[0].kid).toBe(phone2.kid);
      expect(devices[0].installId).toBe(INSTALL_ID);
    });

    it('QR → email, no explicit revoke: verified RESIDUE remains until QR re-pair / manual unpair', async () => {
      // Initial QR pair (verified, installId).
      const phone1 = await mobileEnvelopeFor(0xe1e1);
      await qrComplete('chan-off-1', phone1.kid, phone1.publicKeyB64, INSTALL_ID);

      // A same-install identity reset occurs without an explicit revoke; phone1 remains.
      // The reset identity returns via email TOFU with the same installId.
      const phone2 = await mobileEnvelopeFor(0xe2e2);
      trust.adoptPeerKeyTofu({ kid: phone2.kid, publicKeyB64: phone2.publicKeyB64 }, INSTALL_ID);

      // The stale verified row AND the fresh unverified row are both main entries.
      const devices = deviceStore.list();
      expect(devices).toHaveLength(2);
      const old = devices.find((d) => d.kid === phone1.kid);
      const fresh = devices.find((d) => d.kid === phone2.kid);
      expect(old?.trust).toBe('verified'); // a delivery changes no level
      expect(old?.installId).toBe(INSTALL_ID);
      expect(fresh?.trust).toBe('unverified'); // the new email-TOFU entry
      expect(fresh?.installId).toBe(INSTALL_ID);

      // Manual Un-pair (or a future QR re-pair) removes the stale verified row.
      expect(trust.revokeDevice(phone1.kid)).toEqual({ kid: phone1.kid, removed: true });
      expect(deviceStore.list()).toHaveLength(1);
    });
  });

  // ── 5. Same-kid reconnect continuity (paired-kid-continuity) ────────────────────────
  describe('same-kid reconnect continuity — ordinary logout preserves the mobile keypair', () => {
    const aliasAndGrantBothWorkspaces = async (kid: string): Promise<void> => {
      trust.setLocalAlias(kid, 'My Pixel');
      await access.updateAccess(kid, [DEFAULT_PROJECT_WORKSPACE_ID, SECOND_WORKSPACE_ID]);
    };

    it('same-kid email reconnect preserves verified trust, localAlias, and explicit multi-workspace grants', async () => {
      const phone = await mobileEnvelopeFor(0xf1f1);
      await qrComplete('chan-same-email', phone.kid, phone.publicKeyB64, INSTALL_ID);
      await aliasAndGrantBothWorkspaces(phone.kid);
      expect(deviceStore.list()).toHaveLength(1);

      // Ordinary logout now keeps the phone's X25519 keypair: re-login carries the SAME
      // kid + key through the email-TOFU bootstrap lane.
      const result = trust.adoptPeerKeyTofu(
        { kid: phone.kid, publicKeyB64: phone.publicKeyB64 },
        INSTALL_ID,
      );

      expect(result).toEqual({ kid: phone.kid, trust: 'verified', verifiedVia: 'qr' });
      expect(deviceStore.get(phone.kid)).toMatchObject({
        trust: 'verified',
        verifiedVia: 'qr',
        localAlias: 'My Pixel',
        installId: INSTALL_ID,
      });
      expect(deviceStore.list()).toHaveLength(1);
      expect(access.getAccess(phone.kid)).toEqual({
        kid: phone.kid,
        explicit: true,
        workspaceIds: [DEFAULT_PROJECT_WORKSPACE_ID, SECOND_WORKSPACE_ID],
      });
    });

    it('same-kid QR reconnect remains verified and preserves localAlias and explicit multi-workspace grants', async () => {
      const phone = await mobileEnvelopeFor(0xf2f2);
      await qrComplete('chan-same-qr-1', phone.kid, phone.publicKeyB64, INSTALL_ID);
      await aliasAndGrantBothWorkspaces(phone.kid);

      // Same phone, same key: a re-pair over QR after an ordinary logout.
      await qrComplete('chan-same-qr-2', phone.kid, phone.publicKeyB64, INSTALL_ID);

      expect(deviceStore.get(phone.kid)).toMatchObject({
        trust: 'verified',
        verifiedVia: 'qr',
        localAlias: 'My Pixel',
        installId: INSTALL_ID,
      });
      expect(deviceStore.list()).toHaveLength(1);
      expect(access.getAccess(phone.kid)).toEqual({
        kid: phone.kid,
        explicit: true,
        workspaceIds: [DEFAULT_PROJECT_WORKSPACE_ID, SECOND_WORKSPACE_ID],
      });
    });

    it('desktop un-pair followed by same-kid adoption restores neither alias nor grants — effective Default-only', async () => {
      const phone = await mobileEnvelopeFor(0xf3f3);
      await qrComplete('chan-unpair-1', phone.kid, phone.publicKeyB64, INSTALL_ID);
      await aliasAndGrantBothWorkspaces(phone.kid);

      // Desktop Un-pair (Paired devices → remove) is the one path that resets the device.
      expect(trust.revokeDevice(phone.kid)).toEqual({ kid: phone.kid, removed: true });
      expect(deviceStore.get(phone.kid)).toBeNull();
      expect(() => access.getAccess(phone.kid)).toThrow(NotFoundError);

      // The phone re-adopts with the SAME kid over the email-TOFU lane.
      const result = trust.adoptPeerKeyTofu(
        { kid: phone.kid, publicKeyB64: phone.publicKeyB64 },
        INSTALL_ID,
      );

      expect(result).toEqual({ kid: phone.kid, trust: 'unverified' });
      expect(deviceStore.get(phone.kid)).toMatchObject({ installId: INSTALL_ID });
      expect(deviceStore.get(phone.kid)?.localAlias).toBeUndefined();
      expect(
        sqlite
          .prepare('SELECT workspace_id FROM paired_device_workspace_grants WHERE device_kid = ?')
          .all(phone.kid),
      ).toEqual([]);
      expect(access.getAccess(phone.kid)).toEqual({
        kid: phone.kid,
        explicit: false,
        workspaceIds: [DEFAULT_PROJECT_WORKSPACE_ID],
      });
    });

    it('a genuinely new kid remains a new Default-only device', async () => {
      const other = await mobileEnvelopeFor(0xf4f4);
      const result = trust.adoptPeerKeyTofu(
        { kid: other.kid, publicKeyB64: other.publicKeyB64 },
        INSTALL_ID_B,
      );

      expect(result).toEqual({ kid: other.kid, trust: 'unverified' });
      expect(deviceStore.get(other.kid)?.localAlias).toBeUndefined();
      expect(access.getAccess(other.kid)).toEqual({
        kid: other.kid,
        explicit: false,
        workspaceIds: [DEFAULT_PROJECT_WORKSPACE_ID],
      });
    });
  });

  // ── 6. What a repeated or changed message from the relay can do ──────────────────────
  describe('messages from outside neither remove, rename nor lower a saved phone', () => {
    const sealedCall = async (phone: Awaited<ReturnType<typeof mobileEnvelopeFor>>) => {
      const dispatch = jest.fn(async (plain) => ({
        jsonrpc: '2.0' as const,
        id: plain.id,
        result: {},
      }));
      const method = 'board.listStatuses';
      await new TunnelRpcCryptoService(keypair, deviceStore, false).handle(
        {
          jsonrpc: '2.0',
          id: 'call',
          method,
          params: await phone.envelope.seal({}, reqCtx(method)),
        },
        INSTANCE_ID,
        dispatch,
      );
      return dispatch.mock.calls.length === 1;
    };

    it('the same key in another text changes nothing in a verified record', async () => {
      const phone = await mobileEnvelopeFor(0x6001);
      await qrComplete('chan-text', phone.kid, phone.publicKeyB64, INSTALL_ID);
      deviceStore.setHelperApproval(phone.kid, true);
      const saved = deviceStore.get(phone.kid);

      trust.adoptPeerKeyTofu(
        { kid: phone.kid, publicKeyB64: otherText(phone.publicKeyB64), label: 'Relay name' },
        INSTALL_ID_B,
      );

      expect(deviceStore.get(phone.kid)).toEqual({ ...saved, label: 'Relay name' });
    });

    it.each(['delivery', 'scan'] as const)(
      'a new key with the installId of a saved phone by %s leaves the phone, its grants and access',
      async (path) => {
        const phoneA = await mobileEnvelopeFor(0x6002);
        trust.adoptPeerKeyTofu(phoneA, INSTALL_ID);
        await access.updateAccess(phoneA.kid, [DEFAULT_PROJECT_WORKSPACE_ID, SECOND_WORKSPACE_ID]);
        deviceStore.setNotificationRoutingKid(phoneA.kid, 'r'.repeat(43));
        const saved = deviceStore.get(phoneA.kid);
        await nextMillisecond();
        const keyB = await mobileEnvelopeFor(0x6003);

        if (path === 'delivery') trust.adoptPeerKeyTofu(keyB, INSTALL_ID);
        else await qrComplete('chan-b', keyB.kid, keyB.publicKeyB64, INSTALL_ID);

        expect(deviceStore.get(phoneA.kid)).toEqual(saved);
        expect(access.getAccess(phoneA.kid).workspaceIds).toHaveLength(2);
        await expect(sealedCall(phoneA)).resolves.toBe(true);
        expect(mainEntries()).toEqual([keyB.kid]);

        // Live events open only with the newest key.
        const channel = await new TunnelPushCryptoService(keypair, deviceStore).resolvePushChannel(
          INSTANCE_ID,
        );
        const event = await channel.seal!('cloud', 'event', { text: 'hi' });
        expect(isE2eeEnvelope(event)).toBe(true);
        const open = (phone: typeof keyB) =>
          phone.envelope.open(event, {
            lane: 'push',
            direction: 'pc-to-mobile',
            instanceId: INSTANCE_ID,
            routeKey: 'cloud|event',
          });
        await expect(open(keyB)).resolves.toEqual({ text: 'hi' });
        await expect(open(phoneA)).rejects.toThrow();

        // One app with two records gets one notification.
        deviceStore.setNotificationRoutingKid(keyB.kid, 'r'.repeat(43));
        const resolver = new NotificationRecipientResolverService(
          {
            getProject: async () => ({ workspaceId: DEFAULT_PROJECT_WORKSPACE_ID }),
          } as any,
          deviceStore,
          access,
        );
        await expect(resolver.resolveProjectRecipientRoutingKids('p')).resolves.toEqual([
          'r'.repeat(43),
        ]);
      },
    );

    it('a delivery of one verified phone with the installId of another hides neither', async () => {
      const older = await mobileEnvelopeFor(0x6004);
      await qrComplete('chan-older', older.kid, older.publicKeyB64, INSTALL_ID);
      await nextMillisecond();
      const newer = await mobileEnvelopeFor(0x6005);
      await qrComplete('chan-newer', newer.kid, newer.publicKeyB64, INSTALL_ID_B);

      trust.adoptPeerKeyTofu(newer, INSTALL_ID);

      expect(mainEntries()).toEqual([newer.kid, older.kid]);
      expect(deviceStore.get(older.kid)?.installId).toBe(INSTALL_ID);
      expect(deviceStore.get(newer.kid)?.installId).toBe(INSTALL_ID_B);
    });

    it('a delivered name does not replace a saved one; a scan on this machine does', async () => {
      const phone = await mobileEnvelopeFor(0x6006);
      trust.adoptPeerKeyTofu({ ...phone, label: 'First name' });
      trust.adoptPeerKeyTofu({ ...phone, label: 'Relay name' });
      expect(deviceStore.get(phone.kid)?.label).toBe('First name');

      await pairing.completeQrPairing(
        {
          ...(await qrCompletionInput('chan-name', phone.kid, phone.publicKeyB64)),
          label: 'Scanned name',
        },
        true,
      );

      expect(deviceStore.get(phone.kid)?.label).toBe('Scanned name');
    });

    it.each([
      ['this machine', true, 'verified'],
      ['another machine', false, 'unverified'],
    ])('a scan from %s is marked as a scan', async (_label, onThisMachine, expectedTrust) => {
      const phone = await mobileEnvelopeFor(0x6007);
      await pairing.completeQrPairing(
        await qrCompletionInput('chan-mark', phone.kid, phone.publicKeyB64),
        onThisMachine,
      );

      expect(deviceStore.get(phone.kid)).toMatchObject({
        adoptedVia: 'qr',
        trust: expectedTrust,
      });
    });
  });
});
