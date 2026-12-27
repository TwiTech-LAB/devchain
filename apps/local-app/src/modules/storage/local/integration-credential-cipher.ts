import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StorageError } from '../../../common/errors/error-types';
import type { IntegrationCredentials } from '../models/domain.models';
import { currentMachineName, MachineNameKeys, MachineNames } from './machine-names';

const APP_SALT = Buffer.from('devchain-integration-credential-store-v1-salt', 'utf8');
/** AAD context of integration connection credentials; `encrypt` and `decrypt` use it. */
export const INTEGRATION_CREDENTIALS_CONTEXT = 'devchain-integration-credentials-v1';
const CIPHER_CONTEXT = Buffer.from(INTEGRATION_CREDENTIALS_CONTEXT, 'utf8');
const SECRET_LENGTH = 32;
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

export const DEFAULT_INTEGRATION_SECRET_FILE = join(
  homedir(),
  '.devchain',
  'integrations',
  'secret.key',
);

export interface IntegrationCredentialCipherOptions {
  secretDirectory?: string;
  machineIdentity?: string;
  /** The file with the earlier names of this computer. */
  namesFile?: string;
}

/**
 * The key comes from `~/.devchain/integrations/secret.key` and the name `hostname:username`. A
 * value is always sealed under the current name; it also opens under an earlier one.
 */
export class IntegrationCredentialCipher {
  private readonly secretDirectory: string;
  private readonly secretFile: string;
  private readonly machineIdentity: string;
  private readonly names: MachineNames;
  private readonly keys: MachineNameKeys;
  private secret: Buffer | null = null;

  constructor(options: IntegrationCredentialCipherOptions = {}) {
    this.secretDirectory = options.secretDirectory ?? join(homedir(), '.devchain', 'integrations');
    this.secretFile = join(this.secretDirectory, 'secret.key');
    this.machineIdentity = options.machineIdentity ?? currentMachineName();
    this.names = new MachineNames(options.namesFile);
    this.keys = new MachineNameKeys(APP_SALT, this.names);
    // Values of an older version: keep their name before the computer gets another one.
    if (existsSync(this.secretFile)) this.names.remember(this.machineIdentity);
  }

  encrypt(credentials: IntegrationCredentials): string {
    try {
      return this.encryptValue(JSON.stringify(credentials));
    } catch {
      throw new StorageError('Unable to encrypt integration credentials.');
    }
  }

  decrypt(ciphertext: string): IntegrationCredentials {
    let plaintext: string;
    try {
      plaintext = this.decryptValue(ciphertext);
    } catch {
      throw new StorageError('Unable to decrypt integration credentials.');
    }
    try {
      return parseIntegrationCredentials(plaintext);
    } catch {
      throw new StorageError('Unable to decrypt integration credentials.');
    }
  }

  /**
   * Seals one arbitrary text payload (a provider-auth vault entry). The
   * caller-chosen AAD context keeps ciphertexts from one protection domain
   * from being replayed into another column that shares this key file.
   */
  encryptValue(value: string, context: string | Buffer = CIPHER_CONTEXT): string {
    try {
      const key = this.keys.derive(this.getSecret(), this.machineIdentity);
      this.names.remember(this.machineIdentity);
      const aad = Buffer.isBuffer(context) ? context : Buffer.from(context, 'utf8');
      const iv = randomBytes(IV_LENGTH);
      const cipher = createCipheriv('aes-256-gcm', key, iv, {
        authTagLength: AUTH_TAG_LENGTH,
      });
      cipher.setAAD(aad);
      const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return `v1:${Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64')}`;
    } catch (error) {
      if (error instanceof StorageError) {
        throw error;
      }
      throw new StorageError('Unable to encrypt the stored value.');
    }
  }

  decryptValue(ciphertext: string, context: string | Buffer = CIPHER_CONTEXT): string {
    try {
      if (!ciphertext.startsWith('v1:')) {
        throw new Error('Unsupported ciphertext version');
      }
      const data = Buffer.from(ciphertext.slice(3), 'base64');
      if (data.length <= IV_LENGTH + AUTH_TAG_LENGTH) {
        throw new Error('Ciphertext is incomplete');
      }

      const aad = Buffer.isBuffer(context) ? context : Buffer.from(context, 'utf8');
      const value = this.keys.open(
        () => this.getSecret(),
        this.machineIdentity,
        (key) => unseal(data, key, aad),
      );
      if (value === null) throw new Error('No known key opens the value');
      return value;
    } catch {
      throw new StorageError('Unable to decrypt the stored value.');
    }
  }

  private getSecret(): Buffer {
    this.secret ??= this.getOrCreateSecret();
    return this.secret;
  }

  private getOrCreateSecret(): Buffer {
    mkdirSync(this.secretDirectory, { recursive: true, mode: 0o700 });
    chmodSync(this.secretDirectory, 0o700);

    if (!existsSync(this.secretFile)) {
      try {
        writeFileSync(this.secretFile, randomBytes(SECRET_LENGTH), {
          flag: 'wx',
          mode: 0o600,
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new StorageError('Unable to create the integration credential key.');
        }
      }
    }

    const file = lstatSync(this.secretFile);
    if (!file.isFile() || file.isSymbolicLink()) {
      throw new StorageError('The integration credential key is not a regular file.');
    }
    chmodSync(this.secretFile, 0o600);
    const secret = readFileSync(this.secretFile);
    if (secret.length !== SECRET_LENGTH) {
      throw new StorageError('The integration credential key has an invalid length.');
    }
    return secret;
  }
}

function unseal(data: Buffer, key: Buffer, aad: Buffer): string | null {
  const tagEnd = IV_LENGTH + AUTH_TAG_LENGTH;
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, IV_LENGTH), {
    authTagLength: AUTH_TAG_LENGTH,
  });
  decipher.setAAD(aad);
  decipher.setAuthTag(data.subarray(IV_LENGTH, tagEnd));
  try {
    return Buffer.concat([decipher.update(data.subarray(tagEnd)), decipher.final()]).toString(
      'utf8',
    );
  } catch {
    return null;
  }
}

/** Throws when `plaintext` is not a credential payload of a known provider. */
export function parseIntegrationCredentials(plaintext: string): IntegrationCredentials {
  const value = JSON.parse(plaintext) as unknown;
  if (!value || typeof value !== 'object') {
    throw new Error('Credential payload is invalid');
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.provider === 'clickup' && typeof candidate.token === 'string') {
    return { provider: 'clickup', token: candidate.token };
  }
  if (
    candidate.provider === 'jira' &&
    typeof candidate.siteUrl === 'string' &&
    typeof candidate.email === 'string' &&
    typeof candidate.token === 'string'
  ) {
    return {
      provider: 'jira',
      siteUrl: candidate.siteUrl,
      email: candidate.email,
      token: candidate.token,
    };
  }
  throw new Error('Credential payload is invalid');
}
