import { isE2eeVerified } from '@devchain/shared';
import { isCanonicalUuid, type E2eePeerDevice } from './e2ee-device-store.service';

/**
 * Records that the Paired devices page shows apart, because a newer record of the same app
 * replaces them. Nothing is removed. Only a scan on this machine can put a verified phone
 * here: the installId of a plain delivery is not authenticated.
 */
export function findOlderEntryKids(devices: readonly E2eePeerDevice[]): Set<string> {
  const older = devices.filter(
    (entry) =>
      isCanonicalUuid(entry.installId) &&
      devices.some(
        (newer) =>
          newer.installId === entry.installId &&
          newer.addedAt > entry.addedAt &&
          replaces(newer, entry),
      ),
  );
  return new Set(older.map((entry) => entry.kid));
}

function replaces(newer: E2eePeerDevice, entry: E2eePeerDevice): boolean {
  if (isE2eeVerified(newer) && newer.verifiedVia === 'qr') return true;
  if (isE2eeVerified(entry)) return false;
  return entry.enrollment !== 'signed' || newer.enrollment === 'signed';
}
