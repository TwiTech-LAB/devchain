import { Injectable, Inject, type OnModuleInit } from '@nestjs/common';
import { generateKeyPairSync, createPrivateKey, sign } from 'crypto';
import { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { DB_CONNECTION } from '../../storage/db/db.provider';
import { getRawSqliteClient } from '../../storage/db/sqlite-raw';
import {
  errorCode,
  MachineBoundSecretRow,
  type SecretRowCodec,
} from '../../storage/local/machine-bound-secret-row';
import { createLogger } from '../../../common/logging/logger';

const logger = createLogger('TunnelKeypair');

const SETTINGS_KEY = 'cloud.tunnel.keypair';
const APP_SALT = Buffer.from('devchain-tunnel-keypair-store-v1-salt', 'utf8');

export interface StoredKeypair {
  publicKey: string;
  privateKey: string;
  instanceId?: string;
}

const codec: SecretRowCodec<StoredKeypair> = {
  create: () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    return {
      publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    };
  },
  serialize: (keypair) => JSON.stringify(keypair),
  parse: (value) => {
    const record = JSON.parse(value) as StoredKeypair;
    return typeof record.publicKey === 'string' && typeof record.privateKey === 'string'
      ? record
      : null;
  },
};

@Injectable()
export class TunnelKeypairService implements OnModuleInit {
  private readonly row: MachineBoundSecretRow;

  constructor(@Inject(DB_CONNECTION) db: BetterSQLite3Database) {
    this.row = new MachineBoundSecretRow(getRawSqliteClient(db), SETTINGS_KEY, APP_SALT);
  }

  onModuleInit(): void {
    this.row.prepare();
  }

  async getOrCreate(): Promise<StoredKeypair> {
    const { record, created } = this.row.getOrCreate(codec);
    if (created) logger.info('Generated new Ed25519 tunnel keypair');
    return record;
  }

  getInstanceId(): string | null {
    try {
      const stored = this.row.read();
      return stored.state === 'value' ? (parse(stored.value)?.instanceId ?? null) : null;
    } catch (error) {
      logger.warn({ code: errorCode(error) }, 'Failed to read the tunnel keypair');
      return null;
    }
  }

  async sign(payload: string, privateKeyBase64: string): Promise<string> {
    const key = createPrivateKey({
      key: Buffer.from(privateKeyBase64, 'base64'),
      format: 'der',
      type: 'pkcs8',
    });
    const sig = sign(null, Buffer.from(payload), key);
    return sig.toString('base64');
  }

  async setInstanceId(instanceId: string): Promise<void> {
    this.row.update((value) => {
      const stored = parse(value);
      return stored && codec.serialize({ ...stored, instanceId });
    });
  }
}

function parse(value: string): StoredKeypair | null {
  try {
    return codec.parse(value);
  } catch {
    return null;
  }
}
