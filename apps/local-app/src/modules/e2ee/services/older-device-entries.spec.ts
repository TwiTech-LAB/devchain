import type { E2eePeerDevice } from './e2ee-device-store.service';
import { findOlderEntryKids } from './older-device-entries';

// Test layer: pure function.
describe('findOlderEntryKids', () => {
  const INSTALL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const scanned = { trust: 'verified', verifiedVia: 'qr' } as const;
  const compared = { trust: 'verified', verifiedVia: 'safety-number' } as const;
  const signed = { enrollment: 'signed' } as const;

  const record = (kid: string, day: number, extra: Partial<E2eePeerDevice> = {}) => ({
    kid,
    publicKeyB64: '',
    addedAt: `2026-01-0${day}T00:00:00.000Z`,
    trust: 'unverified' as const,
    installId: INSTALL,
    ...extra,
  });

  it.each([
    ['not verified, newer not verified', {}, {}, true],
    ['verified by scan, newer by scan', scanned, scanned, true],
    ['verified by number, newer by scan', compared, scanned, true],
    ['signed, newer by scan', signed, scanned, true],
    ['verified, newer not verified', scanned, {}, false],
    ['verified, newer verified by number', scanned, compared, false],
    ['signed, newer unsigned', signed, {}, false],
    ['signed, newer signed', signed, signed, true],
  ])('older record %s', (_case, older, newer, expected) => {
    const kids = findOlderEntryKids([record('old', 1, older), record('new', 2, newer)]);

    expect([...kids]).toEqual(expected ? ['old'] : []);
  });

  it.each([
    ['no installId', undefined],
    ['an installId that is not a UUID', 'same-text'],
  ])('groups nothing with %s', (_case, installId) => {
    const devices = [record('old', 1, { installId }), record('new', 2, { installId })];

    expect(findOlderEntryKids(devices).size).toBe(0);
  });
});
