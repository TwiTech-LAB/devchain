import { PROJECT_REPLICA_SETTING_KEYS, type ProjectReplicaSettingKey } from '@devchain/shared';
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ValidationError } from '../../../common/errors/error-types';
import { createLogger } from '../../../common/logging/logger';

const logger = createLogger('ProjectSettingsSlices');

function unreadableMap(key: ProjectReplicaSettingKey, message: string): ValidationError {
  const code = key === 'projectPresets' ? 'PRESETS_UNREADABLE' : 'SETTINGS_UNREADABLE';
  return new ValidationError(message, { key }, code);
}

export function isUnreadableProjectMapError(error: unknown): error is ValidationError {
  return (
    error instanceof ValidationError &&
    (error.code === 'SETTINGS_UNREADABLE' || error.code === 'PRESETS_UNREADABLE')
  );
}

export function readSettingValue(sqlite: Database.Database, key: string): string | undefined {
  const row = sqlite.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

/** The caller owns write admission and the transaction. */
export function writeSettingValue(sqlite: Database.Database, key: string, value: unknown): void {
  writeRawSettingValue(sqlite, key, JSON.stringify(value));
}

export function writeRawSettingValue(sqlite: Database.Database, key: string, value: string): void {
  const now = new Date().toISOString();
  sqlite
    .prepare(
      `INSERT INTO settings (id, key, value, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(randomUUID(), key, value, now, now);
}

export function decodeProjectMapValue<T = unknown>(
  value: string,
  key: ProjectReplicaSettingKey,
): Record<string, T> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw unreadableMap(key, `Invalid JSON in ${key}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw unreadableMap(key, `Expected an object in ${key}`);
  }
  return parsed as Record<string, T>;
}

export function decodeProjectMap<T = unknown>(
  sqlite: Database.Database,
  key: ProjectReplicaSettingKey,
): Record<string, T> {
  const value = readSettingValue(sqlite, key);
  return value === undefined ? {} : decodeProjectMapValue<T>(value, key);
}

export function readProjectMap<T = unknown>(
  sqlite: Database.Database,
  key: ProjectReplicaSettingKey,
  value = readSettingValue(sqlite, key),
): Record<string, T> | undefined {
  if (value === undefined) return undefined;
  try {
    return decodeProjectMapValue<T>(value, key);
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    logger.warn({ key }, error.message);
    return undefined;
  }
}

/** Returning undefined removes the entry. The caller owns write admission and the transaction. */
export function mutateProjectSlice<T = unknown>(
  sqlite: Database.Database,
  key: ProjectReplicaSettingKey,
  projectId: string,
  transform: (entry: T | undefined) => T | undefined,
): void {
  const map = decodeProjectMap<T>(sqlite, key);
  const current = Object.hasOwn(map, projectId) ? map[projectId] : undefined;
  const entry = current === undefined ? undefined : (JSON.parse(JSON.stringify(current)) as T);
  const next = transform(entry);
  if (isDeepStrictEqual(current, next)) return;

  if (next === undefined) {
    delete map[projectId];
    writeSettingValue(sqlite, key, map);
  } else {
    writeSettingValue(sqlite, key, { ...map, [projectId]: next });
  }
}

export function assertProjectMapsReadable(
  sqlite: Database.Database,
  keys: readonly ProjectReplicaSettingKey[],
): void {
  for (const key of keys) decodeProjectMap(sqlite, key);
}

/** The caller owns the teardown transaction. */
export function removeProjectSlices(sqlite: Database.Database, projectId: string): void {
  for (const key of PROJECT_REPLICA_SETTING_KEYS) {
    const map = readProjectMap(sqlite, key);
    if (!map || !Object.hasOwn(map, projectId)) continue;
    delete map[projectId];
    writeSettingValue(sqlite, key, map);
  }
}
