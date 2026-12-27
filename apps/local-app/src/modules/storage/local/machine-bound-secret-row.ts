import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { createLogger } from '../../../common/logging/logger';
import { TransactionRunner } from '../db/transaction-runner';
import { currentMachineName, MachineNameKeys, MachineNames } from './machine-names';

const logger = createLogger('MachineBoundSecretRow');

const SECRET_LENGTH = 32;
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

/** `unreadable`: the row exists, but no known name of this computer opens it. */
export type SecretRowState =
  | { readonly state: 'absent' }
  | { readonly state: 'value'; readonly value: string }
  | { readonly state: 'unreadable' };

export interface SecretRowCodec<T> {
  create(): T;
  serialize(record: T): string;
  /** Returns null or throws for a record of the wrong shape. */
  parse(value: string): T | null;
}

/**
 * One encrypted `settings` row of the cloud stores. The key comes from
 * `~/.devchain/cloud/secret.key` and the name `hostname:username`. A row is always sealed under the
 * current name; it also opens under an earlier one ({@link MachineNames}).
 *
 * This protects against casual disk exposure only. A user with shell access to this machine can
 * recover the key.
 *
 * A row that does not open is never overwritten or deleted here, except by an explicit `write` or
 * `delete`. Logs hold setting keys and error codes only: a parse error can quote the secret.
 */
export class MachineBoundSecretRow {
  private readonly transactions: TransactionRunner;
  private readonly names: MachineNames;
  private readonly keys: MachineNameKeys;

  constructor(
    private readonly sqlite: Database.Database,
    private readonly settingsKey: string,
    salt: Buffer,
    namesFile?: string,
  ) {
    this.transactions = new TransactionRunner(sqlite);
    this.names = new MachineNames(namesFile);
    this.keys = new MachineNameKeys(salt, this.names);
  }

  /**
   * Never changes the row and never creates `secret.key`. Throws when `secret.key` fails to read,
   * and when the row does not open while the earlier names are unknown: it can be a good row then.
   */
  read(): SecretRowState {
    const sealed = this.setting(this.settingsKey);
    if (sealed === undefined) return { state: 'absent' };
    const value = this.keys.open(readSecret, currentMachineName(), (key) => unseal(sealed, key));
    return value === null ? { state: 'unreadable' } : { state: 'value', value };
  }

  /** Runs at start, before the computer can get another name. Never throws. */
  prepare(): void {
    try {
      if (existsSync(secretFile())) this.names.remember(currentMachineName());
      this.moveSavedName();
      if (this.read().state === 'unreadable') {
        logger.warn({ settingsKey: this.settingsKey }, 'Stored secret does not open; row kept');
      }
    } catch (error) {
      this.warn(error, 'Stored secret could not be checked at start');
    }
  }

  write(value: string): void {
    this.transactions.runImmediate(() => this.put(value));
  }

  /** Rewrites a value that opens. Does nothing when the row is absent or cannot be read. */
  update(edit: (value: string) => string | null): void {
    this.transactions.runImmediate(() => {
      let current: SecretRowState;
      try {
        current = this.read();
      } catch (error) {
        return this.warn(error, 'Stored secret could not be read; row kept');
      }
      const next = current.state === 'value' ? edit(current.value) : null;
      if (next !== null) this.put(next);
    });
  }

  /** Sets a row that does not open aside under `<settings key>.unreadable.<uuid>`. */
  getOrCreate<T>(codec: SecretRowCodec<T>): { record: T; created: boolean } {
    const stored = this.readRecord(codec);
    if (stored.record !== null) return { record: stored.record, created: false };
    return this.transactions.runImmediate((): { record: T; created: boolean } => {
      const current = this.readRecord(codec);
      if (current.record !== null) return { record: current.record, created: false };
      if (current.present) this.setAside();
      const record = codec.create();
      this.put(codec.serialize(record));
      return { record, created: true };
    });
  }

  delete(): void {
    this.sqlite.prepare('DELETE FROM settings WHERE key = ?').run(this.settingsKey);
  }

  private readRecord<T>(codec: SecretRowCodec<T>): { record: T | null; present: boolean } {
    const stored = this.read();
    if (stored.state !== 'value') return { record: null, present: stored.state !== 'absent' };
    try {
      return { record: codec.parse(stored.value), present: true };
    } catch {
      return { record: null, present: true };
    }
  }

  private setting(key: string): string | undefined {
    const row = this.sqlite.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  }

  /**
   * Development builds saved a name in the database. The row does not say which computer it names,
   * so a person must confirm another name than the current one.
   */
  private moveSavedName(): void {
    const key = `${this.settingsKey}.machineIdentity`;
    const name = this.setting(key);
    if (name === undefined) return;
    if (name !== currentMachineName() && !this.names.keepForReview(name)) return;
    this.sqlite.prepare('DELETE FROM settings WHERE key = ? AND value = ?').run(key, name);
  }

  private setAside(): void {
    const key = `${this.settingsKey}.unreadable.${randomUUID()}`;
    this.sqlite.prepare('UPDATE settings SET key = ? WHERE key = ?').run(key, this.settingsKey);
    logger.warn({ settingsKey: this.settingsKey, keptAs: key }, 'Stored secret set aside');
  }

  private put(value: string): void {
    const name = currentMachineName();
    const key = this.keys.derive(readOrCreateSecret(), name);
    this.names.remember(name);
    const sealed = seal(value, key);
    const now = new Date().toISOString();
    this.sqlite
      .prepare(
        `INSERT INTO settings (id, key, value, created_at, updated_at)
         VALUES (lower(hex(randomblob(16))), ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(this.settingsKey, sealed, now, now);
  }

  private warn(error: unknown, message: string): void {
    logger.warn({ settingsKey: this.settingsKey, code: errorCode(error) }, message);
  }
}

export function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? 'UNKNOWN';
}

function secretFile(): string {
  return join(homedir(), '.devchain', 'cloud', 'secret.key');
}

function readSecret(): Buffer | null {
  try {
    return readFileSync(secretFile());
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

function readOrCreateSecret(): Buffer {
  const existing = readSecret();
  if (existing) return existing;
  mkdirSync(join(secretFile(), '..'), { recursive: true, mode: 0o700 });
  const secret = randomBytes(SECRET_LENGTH);
  try {
    writeFileSync(secretFile(), secret, { flag: 'wx', mode: 0o600 });
    return secret;
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
  }
  const other = readFileSync(secretFile());
  // The other process has created the file but not filled it yet. A key from it would be lost.
  if (other.length === 0) throw new Error('The cloud secret key is not ready yet.');
  return other;
}

function seal(plaintext: string, key: Buffer): string {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: AUTH_TAG_LENGTH });
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

function unseal(sealed: string, key: Buffer): string | null {
  const data = Buffer.from(sealed, 'base64');
  const tagEnd = IV_LENGTH + AUTH_TAG_LENGTH;
  if (data.length < tagEnd) return null;
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, IV_LENGTH), {
    authTagLength: AUTH_TAG_LENGTH,
  });
  decipher.setAuthTag(data.subarray(IV_LENGTH, tagEnd));
  try {
    return Buffer.concat([decipher.update(data.subarray(tagEnd)), decipher.final()]).toString(
      'utf8',
    );
  } catch {
    return null;
  }
}
