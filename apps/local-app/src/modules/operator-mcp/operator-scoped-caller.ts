import {
  OPERATOR_BRIEFING,
  OPERATOR_READ_SCOPE,
  OperatorScopedContextSchema,
} from '@devchain/shared';
import {
  denyWorkspace,
  requireSameOperatorCaller,
  type OperatorWorkspaceAuthority,
} from './operator-workspace-resources';
import type { OperatorFallbackTarget } from './operator-target-resolver';

export interface OperatorProjectAccess {
  targetProjectIds: string[];
  returnedProjectIds: string[];
}

export interface ScopedOperatorCaller {
  kind: 'oauth';
  authority: OperatorWorkspaceAuthority;
  currentAuthority(): OperatorWorkspaceAuthority | null;
  fallback?: OperatorFallbackTarget & {
    confirmDestructive: boolean;
    codeReadingEnabled: boolean;
    peerListOnly?: true;
  };
  /** An app has this in the owner of its authority. */
  held?: never;
  /** When the authority of the call ends, in epoch milliseconds. Unknown: the call may not wait. */
  expiresAt?: number;
  /** On a VM: home already decided that this proxied call may wait. */
  waitPermit?: boolean;
  reportAccess?(access: OperatorProjectAccess): void;
  reportUnknownOutcome?(): void;
}

export function currentOperatorAuthority(caller: ScopedOperatorCaller) {
  const current = caller.currentAuthority();
  if (!current || !OperatorScopedContextSchema.safeParse(current.context).success) denyWorkspace();
  requireSameOperatorCaller(caller.authority, current);
  if (
    caller.fallback &&
    (current.owner.kind !== 'vm' || caller.fallback.remoteId !== current.owner.remoteId)
  )
    denyWorkspace();
  return current;
}

export function operatorBriefing(caller: { kind: string } | ScopedOperatorCaller) {
  if (!('authority' in caller)) return OPERATOR_BRIEFING;
  const { permission, policy } = caller.authority.context;
  const selected = policy.effective.kind === 'selected';
  if (permission !== OPERATOR_READ_SCOPE && !selected) return OPERATOR_BRIEFING;
  const scope = selected
    ? 'This connection covers selected Home workspaces and their assigned VM projects only.'
    : 'This connection covers Home and its eligible VMs.';
  if (permission !== OPERATOR_READ_SCOPE)
    return { ...OPERATOR_BRIEFING, role: scope + '\n\n' + OPERATOR_BRIEFING.role };
  return {
    rules: OPERATOR_BRIEFING.rules,
    role: scope + ' You have read-only access. Report progress and pending decisions to the user.',
    changes: OPERATOR_BRIEFING.changes,
    workflow:
      'Use devchain_operations_read with projects.list-progress. Use projects.get-context and projects.get-progress with params.id for one authorized project.',
    questions:
      'Use questions.list with params.projectId and questions.get with params.projectId and params.requestId. Leave decisions to the user.',
    followUp: OPERATOR_BRIEFING.followUp,
    mechanics:
      'Use devchain_operations_find for discovery and devchain_operations_describe for inputs and routing. For dynamic operations, use only read variants. Continue a large read with operation, resultId and resultOffset.',
  };
}
