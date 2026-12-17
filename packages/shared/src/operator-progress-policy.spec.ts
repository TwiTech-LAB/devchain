import { describe, expect, it } from 'vitest';
import {
  createOperatorProgressPolicy,
  operatorProgressProof,
  readOperatorProgressPolicy,
} from './operator-progress-policy.js';
import { operatorProgressIpAllowed } from './operator-ip.js';

// Both Node peers and the bridge use this wire representation, including after JSONB reorders keys.
describe('operator progress publication', () => {
  const home = '38c90d02-679c-487c-9e40-ea660f13bf45';
  const baseVersion = 'a'.repeat(64);
  const assignment = {
    remoteId: 'c367e143-abaf-4b13-bd33-fbc65649a0e3',
    instanceId: '95f48d4e-4098-4f3d-b4f3-669e3175cde6',
    projectIds: ['0d31cd03-27d7-4a81-ac31-ecb2da80f7cf'],
  };
  const members = [{ ...assignment, name: 'VM' }];
  const policy = createOperatorProgressPolicy({
    v: 2,
    homeInstanceId: home,
    baseVersion,
    allowlist: [],
    assignments: [assignment],
  });
  it('distinguishes empty IP policy from missing policy and rejects mismatched assignments', () => {
    const read = (input: unknown) => readOperatorProgressPolicy(input, home, baseVersion, members);
    expect(read(JSON.parse(JSON.stringify(policy)))).toEqual(policy);
    for (const input of [
      undefined,
      { ...policy, allowlist: undefined },
      { ...policy, allowlist: ['203.0.113.1'] },
      { ...policy, assignments: [{ ...assignment, name: 'not routing data' }] },
      { ...policy, assignments: [{ ...assignment, projectIds: [] }] },
      { ...policy, v: 1 },
      { ...policy, extra: true },
    ])
      expect(read(input)).toBeUndefined();
    expect(readOperatorProgressPolicy(policy, home, baseVersion, [])).toBeUndefined();
    expect(
      readOperatorProgressPolicy(policy, assignment.instanceId, baseVersion, members),
    ).toBeUndefined();
    expect(readOperatorProgressPolicy(policy, home, 'b'.repeat(64), members)).toBeUndefined();
    expect(operatorProgressProof(policy, assignment).digest).not.toBe(
      operatorProgressProof(policy, { ...assignment, projectIds: [] }).digest,
    );
  });
  it('checks caller addresses identically for both roles and denies malformed ranges', () => {
    expect(operatorProgressIpAllowed('203.0.113.1', [])).toBe(true);
    expect(operatorProgressIpAllowed('::ffff:192.0.2.1', ['192.0.2.0/24'])).toBe(true);
    expect(operatorProgressIpAllowed('203.0.113.1', ['192.0.2.0/24'])).toBe(false);
    expect(operatorProgressIpAllowed('::1', ['::/129'])).toBe(false);
    expect(operatorProgressIpAllowed('', [])).toBe(false);
  });
});
