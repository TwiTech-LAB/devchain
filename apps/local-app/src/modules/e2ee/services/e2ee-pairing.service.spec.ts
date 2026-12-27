import { Test, TestingModule } from '@nestjs/testing';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  fromX25519PrivateKey,
  bytesToBase64,
  base64ToBytes,
  buildPairingTranscript,
  computePairingMac,
  deriveSharedKey,
  type E2eeKeyPair,
} from '@devchain/shared';
import { DB_CONNECTION } from '../../storage/db/db.provider';
import { ForbiddenError, NotFoundError, ValidationError } from '../../../common/errors/error-types';
import { E2eeDeviceStoreService } from './e2ee-device-store.service';
import { E2eeVmLinksStore } from './e2ee-vm-links.store';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { E2eeKeypairService } from './e2ee-keypair.service';
import { E2eePairingService, type CompleteQrPairingInput } from './e2ee-pairing.service';

// Test layer: module-unit. Real :memory: SQLite proves the VERIFIED peer record is
// actually persisted; the keypair service is faked to a fixed PC key so the test owns
// both sides of the handshake (no machine-binding file side effects). The crypto under
// test (`deriveSharedKey` / transcript / MAC) is the REAL shared implementation.
function bytes(seed: number): Uint8Array {
  let s = seed >>> 0;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    out[i] = s & 0xff;
  }
  return out;
}

const pcKeyPair = fromX25519PrivateKey(bytes(0xa11ce));

describe('E2eePairingService (Task:4 — QR auto-verified key exchange)', () => {
  let service: E2eePairingService;
  let deviceStore: E2eeDeviceStoreService;
  let sqlite: Database.Database;

  const fakeKeypair: Pick<E2eeKeypairService, 'getOrCreate' | 'exportPublic'> = {
    getOrCreate: async (): Promise<E2eeKeyPair> => pcKeyPair,
    exportPublic: async () => ({
      kid: pcKeyPair.kid,
      publicKeyB64: bytesToBase64(pcKeyPair.publicKey),
    }),
  };

  beforeEach(async () => {
    sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, value TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE paired_device_workspace_grants (
        device_kid TEXT NOT NULL, workspace_id TEXT NOT NULL,
        PRIMARY KEY (device_kid, workspace_id)
      )
    `);
    const db = drizzle(sqlite);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        E2eePairingService,
        E2eeDeviceStoreService,
        E2eeVmLinksStore,
        { provide: STORAGE_SERVICE, useValue: { listRemoteOperatorLinkRegistrations: () => [] } },
        { provide: DB_CONNECTION, useValue: db },
        { provide: E2eeKeypairService, useValue: fakeKeypair },
      ],
    }).compile();

    service = module.get(E2eePairingService);
    deviceStore = module.get(E2eeDeviceStoreService);
  });

  afterEach(() => sqlite.close());

  const completeLocally = (input: CompleteQrPairingInput) => service.completeQrPairing(input, true);

  /** Simulate the phone: read the QR, build the transcript, return key + honest MAC. */
  function mobileResponds(
    channelId: string,
    pairingSecretB64: string,
    mobile: E2eeKeyPair,
    overridePcPub?: Uint8Array,
  ) {
    const transcript = buildPairingTranscript({
      pcPublicKey: overridePcPub ?? pcKeyPair.publicKey,
      pcKid: pcKeyPair.kid,
      mobilePublicKey: mobile.publicKey,
      mobileKid: mobile.kid,
      channelId,
    });
    const mac = computePairingMac(base64ToBytes(pairingSecretB64), transcript);
    return {
      channelId,
      deviceEncPubKey: bytesToBase64(mobile.publicKey),
      deviceEncKid: mobile.kid,
      pairingMac: bytesToBase64(mac),
    };
  }

  it('begin returns the PC public key + a fresh base64 pairing secret', async () => {
    expect(service.hasPendingPairing()).toBe(false);
    const res = await service.beginQrPairing('chan-1');
    expect(service.hasPendingPairing()).toBe(true);
    expect(res.pcEncPubKey).toBe(bytesToBase64(pcKeyPair.publicKey));
    expect(res.pcEncKid).toBe(pcKeyPair.kid);
    expect(base64ToBytes(res.pairingSecret).length).toBe(32);
  });

  it('does not report expired QR sessions as pending', async () => {
    jest.useFakeTimers();
    try {
      await service.beginQrPairing('expires');
      expect(service.hasPendingPairing()).toBe(true);
      jest.advanceTimersByTime(5 * 60 * 1000 + 1);
      expect(service.hasPendingPairing()).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('begin mints a distinct secret per channel', async () => {
    const a = await service.beginQrPairing('chan-a');
    const b = await service.beginQrPairing('chan-b');
    expect(a.pairingSecret).not.toBe(b.pairingSecret);
  });

  it('completes the handshake on a valid MAC and marks the device VERIFIED', async () => {
    const mobile = fromX25519PrivateKey(bytes(0xb0b));
    const begin = await service.beginQrPairing('chan-2');
    const reply = mobileResponds('chan-2', begin.pairingSecret, mobile);

    const result = await completeLocally(reply);

    expect(result.kid).toBe(mobile.kid);
    expect(result.trust).toBe('verified');
    const stored = deviceStore.get(mobile.kid);
    expect(stored?.trust).toBe('verified');
    expect(stored?.verifiedVia).toBe('qr');
    expect(stored?.verifiedAt).toBeTruthy();
    expect(stored?.publicKeyB64).toBe(bytesToBase64(mobile.publicKey));
  });

  it('trims the reported label and rejects labels over 120 characters', async () => {
    const mobile = fromX25519PrivateKey(bytes(0xb0c));
    const begin = await service.beginQrPairing('chan-label');
    await completeLocally({
      ...mobileResponds('chan-label', begin.pairingSecret, mobile),
      label: '  Pixel  ',
    });
    expect(deviceStore.get(mobile.kid)?.label).toBe('Pixel');

    const next = fromX25519PrivateKey(bytes(0xb0d));
    const nextBegin = await service.beginQrPairing('chan-long-label');
    await expect(
      completeLocally({
        ...mobileResponds('chan-long-label', nextBegin.pairingSecret, next),
        label: 'x'.repeat(121),
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(deviceStore.get(next.kid)).toBeNull();
  });

  it('QR complete keeps the phone’s prior rows for the same installId (verified + unverified)', async () => {
    const INSTALL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const prior = [
      deviceStore.add({
        kid: 'oldverified'.padEnd(32, '0'),
        publicKeyB64: bytesToBase64(new Uint8Array(32).fill(7)),
        trust: 'verified',
        verifiedVia: 'qr',
        installId: INSTALL,
      }),
      deviceStore.add({
        kid: 'oldunverified'.padEnd(32, '0'),
        publicKeyB64: bytesToBase64(new Uint8Array(32).fill(8)),
        installId: INSTALL,
      }),
    ];

    const mobile = fromX25519PrivateKey(bytes(0xbeef));
    const begin = await service.beginQrPairing('chan-repair');
    const reply = {
      ...mobileResponds('chan-repair', begin.pairingSecret, mobile),
      installId: INSTALL,
    };

    const result = await completeLocally(reply);

    expect(deviceStore.list()).toHaveLength(3);
    for (const record of prior) expect(deviceStore.get(record.kid)).toEqual(record);
    expect(deviceStore.get(result.kid)).toMatchObject({ trust: 'verified', adoptedVia: 'qr' });
  });

  it('saves the normal base64 text when the scan result carries another text of the key', async () => {
    const mobile = fromX25519PrivateKey(bytes(0xbeef));
    const begin = await service.beginQrPairing('chan-text');
    const reply = mobileResponds('chan-text', begin.pairingSecret, mobile);
    const text = reply.deviceEncPubKey;
    const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const otherText = `${text.slice(0, 42)}${ALPHABET[ALPHABET.indexOf(text[42]) ^ 1]}=`;

    const result = await completeLocally({ ...reply, deviceEncPubKey: otherText });

    expect(otherText).not.toBe(text);
    expect(deviceStore.get(result.kid)?.publicKeyB64).toBe(text);
  });

  it('both ends derive the identical shared key (HKDF works)', async () => {
    const mobile = fromX25519PrivateKey(bytes(0xb0b));
    const pcShared = deriveSharedKey(pcKeyPair.privateKey, mobile.publicKey);
    const mobileShared = deriveSharedKey(mobile.privateKey, pcKeyPair.publicKey);
    expect(Buffer.from(pcShared).toString('hex')).toBe(Buffer.from(mobileShared).toString('hex'));
  });

  it('FAILS CLOSED when a relay substitutes the device key (MAC mismatch)', async () => {
    const mobile = fromX25519PrivateKey(bytes(0xb0b));
    const attacker = fromX25519PrivateKey(bytes(0xbad));
    const begin = await service.beginQrPairing('chan-3');
    // Honest phone computes the MAC over ITS key; the relay forwards the MAC but swaps
    // the public key for the attacker's (it cannot recompute the MAC without the secret).
    const honest = mobileResponds('chan-3', begin.pairingSecret, mobile);
    const tampered = {
      ...honest,
      deviceEncPubKey: bytesToBase64(attacker.publicKey),
      deviceEncKid: attacker.kid,
    };

    await expect(completeLocally(tampered)).rejects.toBeInstanceOf(ForbiddenError);
    // Nothing trusted — neither the real nor the substituted key was stored.
    expect(deviceStore.get(mobile.kid)).toBeNull();
    expect(deviceStore.get(attacker.kid)).toBeNull();
    expect(deviceStore.list()).toHaveLength(0);
  });

  it('FAILS CLOSED when deviceEncKid does not match deviceEncPubKey (RE2E2 identity binding)', async () => {
    const mobile = fromX25519PrivateKey(bytes(0xb0b));
    const begin = await service.beginQrPairing('chan-kid');
    // A reply with a real 32-byte key but a kid that is NOT its deriveKid — even with an
    // internally-consistent MAC over the lied kid, the derive-and-compare rejects it.
    const honest = mobileResponds('chan-kid', begin.pairingSecret, mobile);
    const forgedKid = { ...honest, deviceEncKid: 'f'.repeat(32) };

    await expect(completeLocally(forgedKid)).rejects.toBeInstanceOf(ForbiddenError);
    expect(deviceStore.list()).toHaveLength(0);
  });

  it('FAILS CLOSED when the MAC was computed under the wrong secret', async () => {
    const mobile = fromX25519PrivateKey(bytes(0xb0b));
    await service.beginQrPairing('chan-4');
    // Attacker guesses a secret instead of reading it off the screen.
    const forged = mobileResponds('chan-4', bytesToBase64(bytes(0x9999)), mobile);

    await expect(completeLocally(forged)).rejects.toBeInstanceOf(ForbiddenError);
    expect(deviceStore.list()).toHaveLength(0);
  });

  it('burns the pairing secret on failure (no retry even with a correct MAC)', async () => {
    const mobile = fromX25519PrivateKey(bytes(0xb0b));
    const begin = await service.beginQrPairing('chan-5');
    const bad = mobileResponds('chan-5', bytesToBase64(bytes(0x1234)), mobile);
    await expect(completeLocally(bad)).rejects.toBeInstanceOf(ForbiddenError);

    // A subsequent correct attempt on the same channel is rejected — secret is gone.
    const good = mobileResponds('chan-5', begin.pairingSecret, mobile);
    await expect(completeLocally(good)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('rejects completion for an unknown / never-started channel', async () => {
    const mobile = fromX25519PrivateKey(bytes(0xb0b));
    const reply = mobileResponds('never', 'AAAA', mobile);
    await expect(completeLocally(reply)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('rejects a device public key that is not 32 bytes', async () => {
    await service.beginQrPairing('chan-6');
    await expect(
      completeLocally({
        channelId: 'chan-6',
        deviceEncPubKey: bytesToBase64(new Uint8Array(16)),
        deviceEncKid: 'short',
        pairingMac: bytesToBase64(new Uint8Array(32)),
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('does not retain the secret after a successful completion (single-use)', async () => {
    const mobile = fromX25519PrivateKey(bytes(0xb0b));
    const begin = await service.beginQrPairing('chan-7');
    await completeLocally(mobileResponds('chan-7', begin.pairingSecret, mobile));
    expect(service.hasPendingPairing()).toBe(false);
    // Re-completing the same channel fails — the pending secret was consumed.
    await expect(
      completeLocally(mobileResponds('chan-7', begin.pairingSecret, mobile)),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  describe('a phone that the user un-paired', () => {
    const phones = [1, 2, 3, 4, 5, 6].map((seed) => fromX25519PrivateKey(bytes(seed)));
    const [phone, other] = phones;

    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    async function scan(channelId: string, mobile = phone) {
      const { pairingSecret } = await service.beginQrPairing(channelId);
      return mobileResponds(channelId, pairingSecret, mobile);
    }
    /** Starts all these waits together. Milliseconds until each one ended. */
    async function waitTimes(...kids: string[]): Promise<number[]> {
      const start = Date.now();
      const ends = Promise.all(
        kids.map((kid) => service.waitForScan(kid).then(() => Date.now() - start)),
      );
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(9_000);
      return ends;
    }

    it('is refused by a code that was open before, and paired by a new one', async () => {
      const early = await scan('early');
      const forOther = await scan('for-other', other);
      service.unpairByUser(phone.kid);

      await expect(completeLocally(early)).rejects.toMatchObject({
        code: 'E2EE_CODE_BEFORE_UNPAIR',
        statusCode: 409,
        message:
          'You un-paired this phone after this code was opened. Open a new code and scan it.',
      });
      expect(deviceStore.isUnpaired(phone.kid)).toBe(true);
      await expect(completeLocally(early)).rejects.toThrow(NotFoundError);
      await expect(completeLocally(forOther)).resolves.toMatchObject({ kid: other.kid });

      await completeLocally(await scan('new'));
      expect(deviceStore.get(phone.kid)).toMatchObject({ trust: 'verified' });
    });

    it('is refused also if the un-pair comes while the result is checked', async () => {
      const early = await scan('early');
      const completion = completeLocally(early);
      service.unpairByUser(phone.kid);

      await expect(completion).rejects.toMatchObject({ code: 'E2EE_CODE_BEFORE_UNPAIR' });
      expect(deviceStore.list()).toEqual([]);
    });

    it('can still use the open code if the un-pair failed', async () => {
      const early = await scan('early');
      jest.spyOn(deviceStore, 'unpairByUser').mockImplementationOnce(() => {
        throw new Error('disk full');
      });

      expect(() => service.unpairByUser(phone.kid)).toThrow('disk full');
      expect(() => service.unpairByUser(phone.kid.toUpperCase())).toThrow(ValidationError);

      await expect(completeLocally(early)).resolves.toMatchObject({ kid: phone.kid });
    });

    it('waits for the scan result of an open code, and only then', async () => {
      expect(await waitTimes(phone.kid)).toEqual([0]);
      service.unpairByUser(phone.kid);
      expect(await waitTimes(phone.kid)).toEqual([0]);

      const input = await scan('open');
      setTimeout(() => void completeLocally(input), 2_500);
      const [arrived, paired] = await waitTimes(phone.kid, other.kid);
      expect(arrived).toBeGreaterThanOrEqual(2_500);
      expect(arrived).toBeLessThanOrEqual(2_750);
      expect(paired).toBe(0);
      expect(deviceStore.isUnpaired(phone.kid)).toBe(false);
    });

    it('waits at most 8 s, once for each phone and for at most 5 phones', async () => {
      for (const { kid } of phones) service.unpairByUser(kid);
      await service.beginQrPairing('open');

      const kids = phones.map(({ kid }) => kid);
      expect(await waitTimes(...kids, kids[0])).toEqual([
        8_000, 8_000, 8_000, 8_000, 8_000, 0, 8_000,
      ]);
      expect(await waitTimes(kids[5])).toEqual([8_000]);
    });
  });
});
