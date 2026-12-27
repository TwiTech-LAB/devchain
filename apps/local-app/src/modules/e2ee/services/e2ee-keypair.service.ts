import { Injectable, Inject, type OnModuleInit } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import {
  generateX25519KeyPair,
  fromX25519PrivateKey,
  X25519_PRIVATE_KEY_BYTES,
  type E2eeKeyPair,
} from '@devchain/shared';
import { DB_CONNECTION } from '../../storage/db/db.provider';
import { getRawSqliteClient } from '../../storage/db/sqlite-raw';
import {
  MachineBoundSecretRow,
  type SecretRowCodec,
} from '../../storage/local/machine-bound-secret-row';
import { createLogger } from '../../../common/logging/logger';

const logger = createLogger('E2eeKeypair');

// DEDICATED E2EE key namespace — NEVER the Ed25519 tunnel/attestation key
// (separate blast radius). Distinct settings key + salt from
// tunnel-keypair.service.ts and encrypted-token-store.service.ts.
const SETTINGS_KEY = 'cloud.e2ee.keypair';
const APP_SALT = Buffer.from('devchain-e2ee-keypair-store-v1-salt', 'utf8');
const STORE_VERSION = 1;

interface StoredE2eeKeypair {
  v: number;
  priv: string;
}

const codec: SecretRowCodec<E2eeKeyPair> = {
  create: () => generateX25519KeyPair((n) => randomBytes(n)),
  serialize: ({ privateKey }) =>
    JSON.stringify({
      v: STORE_VERSION,
      priv: Buffer.from(privateKey).toString('base64'),
    } satisfies StoredE2eeKeypair),
  parse: (value) => {
    const record = JSON.parse(value) as StoredE2eeKeypair;
    if (record.v !== STORE_VERSION || typeof record.priv !== 'string') return null;
    const privateKey = Buffer.from(record.priv, 'base64');
    if (privateKey.length !== X25519_PRIVATE_KEY_BYTES) return null;
    return fromX25519PrivateKey(new Uint8Array(privateKey));
  },
};

export interface E2eePublicKeyExport {
  kid: string;
  /** base64 of the raw 32-byte X25519 public key. */
  publicKeyB64: string;
}

/**
 * Owns the PC-side DEDICATED X25519 E2EE keypair lifecycle: generate on first need, persist the
 * PRIVATE key in a {@link MachineBoundSecretRow} under `cloud.e2ee.keypair`, and reload it across
 * restarts. The public key + `kid` are derived on load (never stored), so the at-rest record
 * cannot drift from the private key. It never touches the Ed25519 tunnel identity.
 */
@Injectable()
export class E2eeKeypairService implements OnModuleInit {
  private readonly row: MachineBoundSecretRow;
  private cache: E2eeKeyPair | null = null;

  constructor(@Inject(DB_CONNECTION) db: BetterSQLite3Database) {
    this.row = new MachineBoundSecretRow(getRawSqliteClient(db), SETTINGS_KEY, APP_SALT);
  }

  onModuleInit(): void {
    this.row.prepare();
  }

  /**
   * Return the persisted X25519 keypair, generating + persisting it on first call.
   * Subsequent calls return the in-memory cached keypair. Never logs key material.
   */
  async getOrCreate(): Promise<E2eeKeyPair> {
    if (this.cache) return this.cache;
    const { record, created } = this.row.getOrCreate(codec);
    this.cache = record;
    if (created) logger.info('Generated new X25519 E2EE keypair');
    return record;
  }

  /** Read the key loaded by local setup or tunnel attestation without initializing key material. */
  getCached(): E2eeKeyPair | null {
    return this.cache;
  }

  /** Export the public key + kid for the pairing exchange (never the private key). */
  async exportPublic(): Promise<E2eePublicKeyExport> {
    const kp = await this.getOrCreate();
    return {
      kid: kp.kid,
      publicKeyB64: Buffer.from(kp.publicKey).toString('base64'),
    };
  }
}
