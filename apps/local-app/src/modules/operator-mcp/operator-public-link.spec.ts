import { createHash } from 'node:crypto';
import type { OperatorMcpSettings } from '../settings/local/delegates/operator-mcp-settings.delegate';
import { operatorPublicSettingsVersion } from './operator-public-link.service';

const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// A pure digest: the unit test pins the exact bytes that the bridge compares.
describe('operatorPublicSettingsVersion', () => {
  const settings: OperatorMcpSettings = {
    localEnabled: true,
    remoteEnabled: false,
    confirmDestructive: false,
    codeReadingEnabled: true,
    tokenSha256: 'b'.repeat(64),
    tokenCreatedAt: null,
    publicEnabled: true,
    tokenAccessEnabled: true,
    publicLinkId: `dcl_${'a'.repeat(43)}`,
    publicStoppedAt: null,
    publicResumeOf: null,
    publicAllowlist: ['198.51.100.0/24', '192.0.2.0/24'],
    approvedHelpers: [],
    revokedHelpers: [],
    publicLastConnection: null,
  };
  // The digest input of versions published before code reading existed.
  const previousForm = {
    publicEnabled: true,
    tokenAccessEnabled: true,
    linkHash: createHash('sha256').update(settings.publicLinkId!).digest('hex'),
    tokenSha256: 'b'.repeat(64),
    publicAllowlist: ['192.0.2.0/24', '198.51.100.0/24'],
    confirmDestructive: false,
    members: [],
    approvedHelpers: [],
  };

  it('keeps the version of enabled code reading byte-identical to the previous form', () => {
    expect(operatorPublicSettingsVersion(settings, [])).toBe(sha256(previousForm));
  });

  it('has a salt only after a right was taken away', () => {
    const salt = '7d3c0f5e-3f0b-4d53-9a55-0f0f6c1a2b3c';
    expect(operatorPublicSettingsVersion(settings, [], undefined)).toBe(sha256(previousForm));
    expect(operatorPublicSettingsVersion(settings, [], salt)).toBe(
      sha256({ ...previousForm, salt }),
    );
  });

  it('gives disabled code reading its own version', () => {
    const { members, approvedHelpers, ...head } = previousForm;
    expect(operatorPublicSettingsVersion({ ...settings, codeReadingEnabled: false }, [])).toBe(
      sha256({ ...head, codeReadingEnabled: false, members, approvedHelpers }),
    );
    expect(operatorPublicSettingsVersion({ ...settings, codeReadingEnabled: false }, [])).not.toBe(
      sha256(previousForm),
    );
  });
});
