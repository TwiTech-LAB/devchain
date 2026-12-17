import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';
import { z } from 'zod';
import { OPERATOR_LINK_MEMBER_LIMIT, type OperatorLinkMember } from './operator-link-members.js';
import { buildAllowlist } from './operator-ip.js';

export const OPERATOR_PROGRESS_POLICY_VERSION = 2 as const;

const id = z.string().uuid();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const ids = z
  .array(z.string().min(1))
  .refine((values) => values.every((v, i) => !i || values[i - 1] < v));
const assignmentSchema = z.object({ remoteId: id, instanceId: id, projectIds: ids }).strict();
export type OperatorProgressAssignment = z.infer<typeof assignmentSchema>;

const policyData = z
  .object({
    v: z.literal(OPERATOR_PROGRESS_POLICY_VERSION),
    homeInstanceId: id,
    baseVersion: digest,
    allowlist: z.array(z.string()),
    assignments: z.array(assignmentSchema).max(OPERATOR_LINK_MEMBER_LIMIT),
  })
  .strict();

type PolicyData = z.infer<typeof policyData>;

function hash(fields: unknown[]): string {
  return bytesToHex(sha256(JSON.stringify(fields)));
}

// PostgreSQL JSONB does not preserve the order of object keys.
function policyRevision(policy: PolicyData): string {
  return hash([
    policy.v,
    policy.homeInstanceId,
    policy.baseVersion,
    policy.allowlist,
    policy.assignments.map(({ remoteId, instanceId, projectIds }) => [
      remoteId,
      instanceId,
      projectIds,
    ]),
  ]);
}

export const OperatorProgressPolicySchema = policyData.extend({ revision: digest }).refine((p) => {
  const projects = p.assignments.flatMap((a) => a.projectIds);
  return (
    new Set(projects).size === projects.length &&
    new Set(p.assignments.map((a) => a.instanceId)).size === p.assignments.length &&
    new Set(p.assignments.map((a) => a.remoteId)).size === p.assignments.length &&
    !p.assignments.some((a) => a.instanceId === p.homeInstanceId) &&
    policyRevision(p) === p.revision
  );
});
export type OperatorProgressPolicy = z.infer<typeof OperatorProgressPolicySchema>;

export function createOperatorProgressPolicy(data: PolicyData): OperatorProgressPolicy {
  return OperatorProgressPolicySchema.parse({ ...data, revision: policyRevision(data) });
}

export function readOperatorProgressPolicy(
  input: unknown,
  homeInstanceId: string,
  version: string,
  members: readonly OperatorLinkMember[],
): OperatorProgressPolicy | undefined {
  const parsed = OperatorProgressPolicySchema.safeParse(input);
  if (!parsed.success) return;
  const policy = parsed.data;
  try {
    buildAllowlist(policy.allowlist);
  } catch {
    return;
  }
  if (
    policy.homeInstanceId !== homeInstanceId ||
    policy.baseVersion !== version ||
    policy.assignments.length !== members.length ||
    !members.every(
      ({ remoteId, instanceId }, index) =>
        policy.assignments[index].remoteId === remoteId &&
        policy.assignments[index].instanceId === instanceId,
    )
  )
    return;
  return policy;
}

export const OperatorProgressReceiptSchema = z
  .object({
    revision: digest,
    confirmedAt: z.string().datetime(),
  })
  .strict();
export type OperatorProgressReceipt = z.infer<typeof OperatorProgressReceiptSchema>;
export type AcceptedOperatorProgress = { policy: OperatorProgressPolicy; confirmedAt: string };

export const OperatorProgressProofSchema = z
  .object({
    v: z.literal(OPERATOR_PROGRESS_POLICY_VERSION),
    homeInstanceId: id,
    remoteId: id,
    revision: digest,
    digest,
  })
  .strict();
export type OperatorProgressProof = z.infer<typeof OperatorProgressProofSchema>;

export const OperatorVmProgressSchema = OperatorProgressProofSchema.extend({
  instanceId: id,
  baseVersion: digest,
  baseRevision: digest,
  projectIds: ids,
  confirmedAt: z.string().datetime(),
});
export type OperatorVmProgress = z.infer<typeof OperatorVmProgressSchema>;

export function operatorProgressProof(
  {
    homeInstanceId,
    baseVersion,
    revision,
    allowlist,
  }: Pick<OperatorProgressPolicy, 'homeInstanceId' | 'baseVersion' | 'revision' | 'allowlist'>,
  { remoteId, instanceId, projectIds }: OperatorProgressAssignment,
): OperatorProgressProof {
  return {
    v: OPERATOR_PROGRESS_POLICY_VERSION,
    homeInstanceId,
    remoteId,
    revision,
    digest: hash([
      OPERATOR_PROGRESS_POLICY_VERSION,
      homeInstanceId,
      baseVersion,
      revision,
      remoteId,
      instanceId,
      projectIds,
      allowlist,
    ]),
  };
}
