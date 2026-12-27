import { createHash } from 'node:crypto';
import type { OperatorPublicSettings } from '../../settings/operator-public-settings';
import { operatorPublicSettingsRevision } from './host-operator-public-settings-revision';

// A pure digest: the unit test pins the revision that a VM already stored.
describe('operatorPublicSettingsRevision', () => {
  const stored: OperatorPublicSettings = {
    publicEnabled: true,
    tokenAccessEnabled: true,
    linkHash: 'a'.repeat(64),
    allowlist: ['192.0.2.0/24'],
    confirmDestructive: true,
    remoteId: '79f66c07-a1f0-424c-8e42-3ef9345a6bf9',
    name: 'Test VM',
    version: 'b'.repeat(64),
    approvedHelpers: [],
  };
  const digest = (value: object) =>
    createHash('sha256').update(JSON.stringify(value)).digest('hex');

  it('keeps the revision of a snapshot stored before code reading existed', () => {
    expect(operatorPublicSettingsRevision(stored)).toBe(digest(stored));
  });

  it('covers disabled code reading in the revision', () => {
    const disabled = { ...stored, codeReadingEnabled: false as const };
    expect(operatorPublicSettingsRevision(disabled)).toBe(digest(disabled));
    expect(operatorPublicSettingsRevision(disabled)).not.toBe(digest(stored));
  });
});
