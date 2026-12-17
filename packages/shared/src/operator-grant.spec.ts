import { describe, expect, it } from 'vitest';
import {
  isOperatorGrantNarrowing,
  isOperatorGrantSuspended,
  isOperatorWorkspaceApproval,
  OperatorGrantPolicySchema,
  OperatorScopedContextSchema,
} from './operator-grant.js';

// Approval and dispatch share this boundary even when the grant is loaded from JSONB.
describe('Operator connection policy', () => {
  const selected = (...workspaceIds: string[]) => ({ kind: 'selected' as const, workspaceIds });
  const entire = { kind: 'entire' as const };
  const approved = selected('a', 'b');
  const policy = { v: 1 as const, approved, effective: selected('a'), revision: 1 };
  const context = {
    accountId: 'owner',
    homeInstanceId: 'home',
    connectionTag: 'connection',
    permission: 'operator.control',
    policy,
  };

  it('keeps explicit Entire distinct from approval of every current workspace', () => {
    const known = new Set(approved.workspaceIds);
    expect(isOperatorWorkspaceApproval(entire, known)).toBe(true);
    expect(isOperatorWorkspaceApproval(approved, known)).toBe(true);
    for (const invalid of [
      selected(),
      selected('a', 'a'),
      selected('a', 'gone'),
      { ...entire, workspaceIds: [] },
    ])
      expect(isOperatorWorkspaceApproval(invalid, known)).toBe(false);
    expect(OperatorGrantPolicySchema.safeParse({ ...policy, effective: entire }).success).toBe(
      false,
    );
    expect(OperatorGrantPolicySchema.safeParse({ ...policy, approved: selected() }).success).toBe(
      false,
    );
  });

  it('requires an unchanged ceiling, increasing revision and no expansion from current access', () => {
    const next = { ...policy, revision: 2 };
    expect(isOperatorGrantNarrowing({ ...policy, effective: approved }, next)).toBe(true);
    expect(
      isOperatorGrantNarrowing(
        { ...policy, approved: entire, effective: entire },
        { ...next, approved: entire },
      ),
    ).toBe(true);
    for (const invalid of [
      policy,
      { ...next, approved: entire },
      { ...next, effective: approved },
      { ...next, effective: selected('other') },
    ])
      expect(isOperatorGrantNarrowing(policy, invalid)).toBe(false);
  });

  it('persists suspension but never dispatches it', () => {
    const paused = { ...policy, effective: selected(), revision: 2 };
    expect(isOperatorGrantNarrowing(policy, paused)).toBe(true);
    expect(isOperatorGrantSuspended(paused)).toBe(true);
    expect(OperatorScopedContextSchema.safeParse({ ...context, policy: paused }).success).toBe(
      false,
    );
  });

  it('requires exactly one scoped mode and a versioned connection identity', () => {
    for (const permission of ['operator.read', 'operator.control'])
      expect(OperatorScopedContextSchema.parse({ ...context, permission }).permission).toBe(
        permission,
      );
    for (const invalid of [
      { permission: 'operator.progress.read' },
      { permission: 'operator.admin' },
      { connectionTag: ' ' },
      { policy: { ...policy, revision: undefined } },
      { policy: { ...policy, revision: 0 } },
      { policy: { ...policy, v: 2 } },
      { tokenChecked: true },
    ])
      expect(OperatorScopedContextSchema.safeParse({ ...context, ...invalid }).success).toBe(false);
  });
});
