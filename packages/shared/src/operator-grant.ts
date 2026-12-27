import { z } from 'zod';

export const OPERATOR_READ_SCOPE = 'operator.read';
export const OPERATOR_CONTROL_SCOPE = 'operator.control';
export const OperatorPermissionSchema = z.enum([OPERATOR_READ_SCOPE, OPERATOR_CONTROL_SCOPE]);
export type OperatorPermission = z.infer<typeof OperatorPermissionSchema>;

export function isOperatorPermission(value: unknown): value is OperatorPermission {
  return OperatorPermissionSchema.safeParse(value).success;
}

export const operatorId = z.string().regex(/^[^\s\p{Cc}]+$/u);
const effectiveSelector = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('entire') }).strict(),
  z
    .object({
      kind: z.literal('selected'),
      workspaceIds: z.array(operatorId).refine((ids) => new Set(ids).size === ids.length),
    })
    .strict(),
]);

export const OperatorWorkspaceSelectorSchema = effectiveSelector.refine(
  (selection) => selection.kind === 'entire' || selection.workspaceIds.length > 0,
);
export type OperatorWorkspaceSelector = z.infer<typeof OperatorWorkspaceSelectorSchema>;

export function isOperatorWorkspaceApproval(
  value: unknown,
  knownWorkspaceIds: ReadonlySet<string>,
): value is OperatorWorkspaceSelector {
  const parsed = OperatorWorkspaceSelectorSchema.safeParse(value);
  return (
    parsed.success &&
    (parsed.data.kind === 'entire' ||
      parsed.data.workspaceIds.every((id) => knownWorkspaceIds.has(id)))
  );
}

function within(selection: OperatorWorkspaceSelector, ceiling: OperatorWorkspaceSelector): boolean {
  if (ceiling.kind === 'entire') return true;
  const allowed = new Set(ceiling.workspaceIds);
  return selection.kind === 'selected' && selection.workspaceIds.every((id) => allowed.has(id));
}

export const OperatorGrantPolicySchema = z
  .object({
    v: z.literal(1),
    approved: OperatorWorkspaceSelectorSchema,
    effective: effectiveSelector,
    revision: z.number().int().safe().positive(),
  })
  .strict()
  .refine(({ approved, effective }) => within(effective, approved));
export type OperatorGrantPolicy = z.infer<typeof OperatorGrantPolicySchema>;

export function isOperatorGrantSuspended({ effective }: OperatorGrantPolicy): boolean {
  return effective.kind === 'selected' && effective.workspaceIds.length === 0;
}

export function isOperatorGrantNarrowing(
  previous: OperatorGrantPolicy,
  next: OperatorGrantPolicy,
): boolean {
  return (
    OperatorGrantPolicySchema.safeParse(previous).success &&
    OperatorGrantPolicySchema.safeParse(next).success &&
    next.revision > previous.revision &&
    within(previous.approved, next.approved) &&
    within(next.approved, previous.approved) &&
    within(next.effective, previous.effective)
  );
}

export const OperatorScopedContextSchema = z
  .object({
    accountId: operatorId,
    homeInstanceId: operatorId,
    connectionTag: operatorId,
    permission: OperatorPermissionSchema,
    routineAnswers: z.literal(true).optional(),
    policy: OperatorGrantPolicySchema.refine((policy) => !isOperatorGrantSuspended(policy)),
  })
  .strict();
export type OperatorScopedContext = z.infer<typeof OperatorScopedContextSchema>;
