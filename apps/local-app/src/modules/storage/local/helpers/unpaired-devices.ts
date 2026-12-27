import type Database from 'better-sqlite3';
import { createLogger } from '../../../../common/logging/logger';
import {
  readSettingValue,
  writeSettingValue,
} from '../../../settings/local/project-settings-slices';

const logger = createLogger('UnpairedDevices');

export const UNPAIRED_DEVICES_KEY = 'cloud.e2ee.unpairedDevices';
/** The user un-paired the phone on the Paired devices page of this machine. */
export const UNPAIRED_ON_PAGE = 'page';

/** For the scan times. */
const SCANNED_LIMIT = 200;

export const DEVICE_KID_RE = /^[0-9a-f]{32}$/;

export function isDeviceKid(value: unknown): value is string {
  return typeof value === 'string' && DEVICE_KID_RE.test(value);
}

export interface UnpairedDevice {
  /** ISO time of the un-pair, for each source: this page, or the `homeId` of a Home. */
  by: Record<string, string>;
  name?: string;
}

/** The fields of a saved phone that show an action of the user. */
export interface PairingEvidence {
  trust?: string;
  verifiedAt?: string;
  adoptedVia?: string;
  addedAt?: string;
}

/**
 * The phones that the user un-paired, by kid. They have no access until a new scan. This is not
 * the history in `device-revocation-history.ts`: messages from outside can write that one.
 *
 * A damaged row or entry refuses nobody.
 */
export function readUnpairedDevices(sqlite: Database.Database): Map<string, UnpairedDevice> {
  const row = readRow(sqlite);
  if (!row) return new Map();
  const devices = row.v === 1 ? row.devices : undefined;
  if (!isRecord(devices)) {
    logger.warn('The list of un-paired phones is damaged and is not used');
    return new Map();
  }
  const entries = Object.entries(devices).filter(
    (entry): entry is [string, UnpairedDevice] => isDeviceKid(entry[0]) && isEntry(entry[1]),
  );
  if (entries.length !== Object.keys(devices).length) {
    logger.warn('The list of un-paired phones has damaged entries, which are not used');
  }
  return new Map(entries);
}

/**
 * When the user last scanned each phone on this VM, by kid. The record alone does not always show
 * it: a scan from another machine keeps the old dates of a verified record.
 */
export function readScanTimes(sqlite: Database.Database): Map<string, string> {
  const scannedAt = readRow(sqlite)?.scannedAt;
  if (!isRecord(scannedAt)) return new Map();
  return new Map(
    Object.entries(scannedAt).filter(
      (entry): entry is [string, string] => isDeviceKid(entry[0]) && isTime(entry[1]),
    ),
  );
}

/** The caller owns the transaction. */
export function noteScan(sqlite: Database.Database, kid: string, at: string): void {
  const times = readScanTimes(sqlite).set(kid, at);
  const newest = [...times]
    .sort(([, a], [, b]) => Date.parse(b) - Date.parse(a))
    .slice(0, SCANNED_LIMIT);
  writeRow(sqlite, readUnpairedDevices(sqlite), new Map(newest));
}

/** An empty object for a text that is not a JSON object. */
function readRow(sqlite: Database.Database): Record<string, unknown> | undefined {
  const row = readSettingValue(sqlite, UNPAIRED_DEVICES_KEY);
  if (row === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(row);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTime(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

function isEntry(value: unknown): value is UnpairedDevice {
  const { by, name } = (value ?? {}) as Partial<UnpairedDevice>;
  if (!isRecord(by)) return false;
  const times = Object.values(by);
  return (
    times.length > 0 && times.every(isTime) && (name === undefined || typeof name === 'string')
  );
}

/** The caller owns the transaction, so the list and the phone record change together. */
export function writeUnpairedDevices(
  sqlite: Database.Database,
  devices: ReadonlyMap<string, UnpairedDevice>,
): void {
  writeRow(sqlite, devices, readScanTimes(sqlite));
}

function writeRow(
  sqlite: Database.Database,
  devices: ReadonlyMap<string, UnpairedDevice>,
  scannedAt: ReadonlyMap<string, string>,
): void {
  writeSettingValue(sqlite, UNPAIRED_DEVICES_KEY, {
    v: 1,
    devices: Object.fromEntries(devices),
    ...(scannedAt.size > 0 && { scannedAt: Object.fromEntries(scannedAt) }),
  });
}

/** The latest un-pair of all sources. */
export function unpairedAt(entry: UnpairedDevice): string {
  return Object.values(entry.by).reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
}

/**
 * Whether the user paired this phone again after the un-pair. Only an older version of DevChain
 * can leave such a record beside its entry, because it does not know the list. A plain delivery
 * there is no action of the user, a scan or a number comparison is.
 */
export function pairedAgain(entry: UnpairedDevice, record: PairingEvidence | undefined): boolean {
  if (!record) return false;
  const at = Date.parse(unpairedAt(entry));
  const isLater = (time: string | undefined) => time !== undefined && Date.parse(time) > at;
  return (
    (record.trust === 'verified' && isLater(record.verifiedAt)) ||
    (record.adoptedVia !== 'email-tofu' && isLater(record.addedAt))
  );
}
