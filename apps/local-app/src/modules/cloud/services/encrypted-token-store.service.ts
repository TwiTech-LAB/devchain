import { Injectable, Inject, type OnModuleInit } from '@nestjs/common';
import { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { DB_CONNECTION } from '../../storage/db/db.provider';
import { getRawSqliteClient } from '../../storage/db/sqlite-raw';
import { errorCode, MachineBoundSecretRow } from '../../storage/local/machine-bound-secret-row';
import { createLogger } from '../../../common/logging/logger';
import type { CloudTokens } from '../types';

const logger = createLogger('EncryptedTokenStore');

const APP_SALT = Buffer.from('devchain-cloud-token-store-v1-salt', 'utf8');
const SETTINGS_KEY = 'cloud.tokens.encrypted';

@Injectable()
export class EncryptedTokenStoreService implements OnModuleInit {
  private readonly row: MachineBoundSecretRow;

  constructor(@Inject(DB_CONNECTION) db: BetterSQLite3Database) {
    this.row = new MachineBoundSecretRow(getRawSqliteClient(db), SETTINGS_KEY, APP_SALT);
  }

  onModuleInit(): void {
    this.row.prepare();
  }

  store(tokens: CloudTokens): void {
    this.row.write(JSON.stringify(tokens));
    logger.info({ userId: tokens.userId }, 'Cloud tokens stored');
  }

  /** Returns null for tokens that cannot be read now. Their row stays, so they can open later. */
  retrieve(): CloudTokens | null {
    try {
      const stored = this.row.read();
      if (stored.state === 'absent') return null;
      if (stored.state === 'value') return JSON.parse(stored.value) as CloudTokens;
      logger.warn('Cloud tokens do not open on this machine; starting signed out');
    } catch (error) {
      logger.warn({ code: errorCode(error) }, 'Failed to read cloud tokens; starting signed out');
    }
    return null;
  }

  clear(): void {
    this.row.delete();
    logger.info('Cloud tokens cleared');
  }
}
