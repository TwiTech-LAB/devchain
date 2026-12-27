import { existsSync, readFileSync, statSync } from 'node:fs';
import Database from 'better-sqlite3';
import {
  DEVCHAIN_OPENCODE_CREDENTIAL_ID_PREFIX,
  fromOpencodeV2Credential,
  toOpencodeV2Credential,
  type OpencodeV1Entry,
} from './opencode-credentials';

/** An `auth.json` on an OpenCode 2 host. DevChain has not imported its logins yet. */
export interface WaitingOpencodeAuthFile {
  /** The entries of the file, each with the newest tokens that OpenCode 2 has for it. */
  entries: Record<string, OpencodeV1Entry>;
  /** OpenCode 2 renewed a login, so the text of the file is out of date. */
  renewed: boolean;
  /** The credentials that OpenCode 2's own one-time import made from this file. */
  copies: Array<{ id: string; integrationID: string }>;
  mtimeMs: number;
  /** The newest change of the file or of a credential that belongs to it. */
  changedAtMs: number;
}

const CREDENTIAL_COLUMNS = [
  'id',
  'integration_id',
  'label',
  'value',
  'time_created',
  'time_updated',
];

/** The name that OpenCode 2 gives to a provider of an `auth.json`: a URL loses its last slashes. */
export function opencodeIntegrationId(providerId: string): string {
  return providerId.replace(/\/+$/, '');
}

/**
 * OpenCode 2 imports an `auth.json` one time and keeps the file. A credential of that import is
 * newer than the file and has one of two fixed labels. `API key` is also the label of a sign-in
 * for some providers, so there the key must be the one of the file; OpenCode never renews a key.
 * A login that cannot be told from the user's counts as the user's. Null without a file that
 * holds a JSON object.
 */
export function readWaitingOpencodeAuthFile(
  authFilePath: string,
  dbPath: string,
): WaitingOpencodeAuthFile | null {
  let mtimeMs: number;
  let entries: unknown;
  try {
    ({ mtimeMs } = statSync(authFilePath));
    entries = JSON.parse(readFileSync(authFilePath, 'utf8'));
  } catch {
    return null;
  }
  if (!isRecord(entries)) return null;
  const waiting: WaitingOpencodeAuthFile = {
    entries: entries as WaitingOpencodeAuthFile['entries'],
    renewed: false,
    copies: [],
    mtimeMs,
    changedAtMs: mtimeMs,
  };
  if (!existsSync(dbPath)) return waiting;
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const columns = db.prepare("SELECT name FROM pragma_table_info('credential')").pluck().all();
    if (!CREDENTIAL_COLUMNS.every((column) => columns.includes(column))) return waiting;
    const rows = db
      .prepare(
        `SELECT id, integration_id, label, value, time_updated FROM credential
         WHERE time_created >= ? AND integration_id IS NOT NULL
         ORDER BY time_updated`,
      )
      .all(Math.floor(mtimeMs)) as CredentialRow[];
    for (const row of rows) matchCredential(waiting, row);
    return waiting;
  } finally {
    db.close();
  }
}

interface CredentialRow {
  id: string;
  integration_id: string;
  label: string;
  value: string;
  time_updated: number;
}

function matchCredential(waiting: WaitingOpencodeAuthFile, row: CredentialRow): void {
  const { id, integration_id: integrationID } = row;
  // After a stop, DevChain's own import of this file can already hold a renewed login too.
  const imported = id === `${DEVCHAIN_OPENCODE_CREDENTIAL_ID_PREFIX}${integrationID}`;
  if (!imported && !['OAuth', 'API key'].includes(row.label)) return;
  const value = parseRecord(row.value);
  for (const [providerId, entry] of Object.entries(waiting.entries)) {
    if (opencodeIntegrationId(providerId) !== integrationID || !isRecord(entry)) continue;
    const oauth = value.type === 'oauth';
    if ((entry.type === 'oauth') !== oauth) continue;
    if (!oauth && !imported && value.key !== expectedKey(providerId, entry)) continue;
    if (!imported) waiting.copies.push({ id, integrationID });
    waiting.changedAtMs = Math.max(waiting.changedAtMs, row.time_updated);
    const { refresh, access, expires } = value;
    if (oauth && (refresh !== entry.refresh || access !== entry.access)) {
      waiting.entries[providerId] = { ...entry, refresh, access, expires };
      waiting.renewed = true;
    }
    return;
  }
}

/** The key that OpenCode 2 stores for an entry that is not OAuth; null when it cannot hold it. */
function expectedKey(providerId: string, entry: OpencodeV1Entry): string | null {
  try {
    const credential = toOpencodeV2Credential(providerId, entry);
    return credential.type === 'key' ? credential.key : null;
  } catch {
    return null;
  }
}

function parseRecord(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * DevChain's OpenCode 2 credentials as the v1 `auth.json` content home writes back,
 * and the newest `time_updated` among them. Null when the DB or its `credential`
 * table is missing, or there are no DevChain credentials.
 */
export function readOpencodeCredentialFamilyV2(
  dbPath: string,
): { content: string; maxTimeUpdated: number } | null {
  let db: Database.Database;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
  } catch {
    return null;
  }
  try {
    const rows = db
      .prepare(
        `SELECT integration_id, value, time_updated FROM credential
         WHERE id LIKE ? ESCAPE '\\' AND integration_id IS NOT NULL
         ORDER BY integration_id`,
      )
      .all(`${DEVCHAIN_OPENCODE_CREDENTIAL_ID_PREFIX.replace(/_/g, '\\_')}%`) as Array<{
      integration_id: string;
      value: string;
      time_updated: number;
    }>;
    if (rows.length === 0) return null;
    const entries: Record<string, OpencodeV1Entry> = {};
    for (const row of rows) {
      entries[row.integration_id] = fromOpencodeV2Credential(
        row.integration_id,
        JSON.parse(row.value) as Record<string, unknown>,
      );
    }
    return {
      content: JSON.stringify(entries),
      maxTimeUpdated: Math.max(...rows.map((row) => row.time_updated)),
    };
  } catch {
    return null;
  } finally {
    db.close();
  }
}
