import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';
import { z } from 'zod';
import { operatorId } from './operator-grant.js';
import { buildAllowlist } from './operator-ip.js';
import { OPERATOR_LINK_MEMBER_LIMIT, type OperatorLinkMember } from './operator-link-members.js';

// Optional operatorPermissions on attest and ready, independent of operatorProgress.
export const OPERATOR_PERMISSION_CAPABILITY = { v: 1 } as const;
const version = z.literal(OPERATOR_PERMISSION_CAPABILITY.v);
const capability = z.object({ v: version }).strict();
export function isOperatorPermissionCapability(
  value: unknown,
): value is typeof OPERATOR_PERMISSION_CAPABILITY {
  return capability.safeParse(value).success;
}

// Negotiated separately so older peers still accept operatorPermissions.
export const OPERATOR_ROUTINE_ANSWERS_CAPABILITY = { v: 1 } as const;
const routineAnswers = z.object({ v: z.literal(OPERATOR_ROUTINE_ANSWERS_CAPABILITY.v) }).strict();
export function isOperatorRoutineAnswersCapability(
  value: unknown,
): value is typeof OPERATOR_ROUTINE_ANSWERS_CAPABILITY {
  return routineAnswers.safeParse(value).success;
}

export const permissionDigest = z.string().regex(/^[a-f0-9]{64}$/);
export const peerId = z
  .string()
  .uuid()
  .refine((id) => id === id.toLowerCase());
export const displayName = z
  .string()
  .min(1)
  .max(128)
  .refine((name) => name.trim().length > 0 && !/\p{Cc}/u.test(name));
const allowlist = z.array(z.string()).refine((entries) => {
  try {
    buildAllowlist(entries);
    return true;
  } catch {
    return false;
  }
});
const project = z.object({ projectId: operatorId, workspaceId: operatorId }).strict();
const assignment = z
  .object({
    remoteId: peerId,
    instanceId: peerId,
    projectIds: z.array(operatorId),
  })
  .strict();
export type OperatorPermissionAssignment = z.infer<typeof assignment>;

const publication = {
  v: version,
  accountId: operatorId,
  homeInstanceId: peerId,
  baseVersion: permissionDigest,
  controlEnabled: z.boolean(),
  generation: z.number().int().safe().positive(),
};
const directory = z
  .object({
    ...publication,
    allowlist,
    workspaces: z.array(z.object({ workspaceId: operatorId, name: displayName }).strict()).min(1),
    projects: z.array(project),
    assignments: z.array(assignment).max(OPERATOR_LINK_MEMBER_LIMIT),
  })
  .strict();
type Directory = z.infer<typeof directory>;

function hash(fields: unknown[]): string {
  return bytesToHex(sha256(JSON.stringify(fields)));
}

// Hash tuples so JSONB key ordering cannot change either revision or proof.
function publicationFields(data: Directory | VmData) {
  return [
    data.v,
    data.accountId,
    data.homeInstanceId,
    data.baseVersion,
    data.controlEnabled,
    data.generation,
    data.allowlist,
  ];
}

function projectFields(projects: Directory['projects']) {
  return projects.map(({ projectId, workspaceId }) => [projectId, workspaceId]);
}

function revision(data: Directory): string {
  return hash([
    ...publicationFields(data),
    data.workspaces.map(({ workspaceId, name }) => [workspaceId, name]),
    projectFields(data.projects),
    data.assignments.map(({ remoteId, instanceId, projectIds }) => [
      remoteId,
      instanceId,
      projectIds,
    ]),
  ]);
}

export const OperatorPermissionPolicySchema = directory
  .extend({ revision: permissionDigest })
  .refine((data) => {
    const workspaces = new Set(data.workspaces.map((w) => w.workspaceId));
    const projects = new Set(data.projects.map((p) => p.projectId));
    const { assignments } = data;
    return (
      workspaces.size === data.workspaces.length &&
      projects.size === data.projects.length &&
      data.projects.every((p) => workspaces.has(p.workspaceId)) &&
      new Set(assignments.map((a) => a.remoteId)).size === assignments.length &&
      new Set(assignments.map((a) => a.instanceId)).size === assignments.length &&
      assignments.every(
        (a) =>
          a.instanceId !== data.homeInstanceId && a.projectIds.every((id) => projects.delete(id)),
      ) &&
      data.revision === revision(data)
    );
  });
export type OperatorPermissionPolicy = z.infer<typeof OperatorPermissionPolicySchema>;

export function createOperatorPermissionPolicy(data: Directory): OperatorPermissionPolicy {
  return OperatorPermissionPolicySchema.parse({ ...data, revision: revision(data) });
}

export function matchesOperatorPermissionPolicy(
  policy: OperatorPermissionPolicy,
  binding: {
    accountId: string;
    homeInstanceId: string;
    baseVersion: string;
    members: readonly OperatorLinkMember[];
  },
): boolean {
  return (
    policy.accountId === binding.accountId &&
    policy.homeInstanceId === binding.homeInstanceId &&
    policy.baseVersion === binding.baseVersion &&
    policy.assignments.length === binding.members.length &&
    binding.members.every(
      ({ remoteId, instanceId }, index) =>
        policy.assignments[index].remoteId === remoteId &&
        policy.assignments[index].instanceId === instanceId,
    )
  );
}

export const OperatorPermissionReceiptSchema = z
  .object({
    v: version,
    revision: permissionDigest,
    confirmedAt: z.string().datetime(),
  })
  .strict();
export type OperatorPermissionReceipt = z.infer<typeof OperatorPermissionReceiptSchema>;

const proofData = z
  .object({
    ...publication,
    revision: permissionDigest,
    remoteId: peerId,
    instanceId: peerId,
    digest: permissionDigest,
  })
  .strict();
export const OperatorPermissionProofSchema = proofData.refine(
  (p) => p.instanceId !== p.homeInstanceId,
);
export type OperatorPermissionProof = z.infer<typeof OperatorPermissionProofSchema>;

type VmData = Omit<OperatorPermissionProof, 'digest'> & Pick<Directory, 'projects' | 'allowlist'>;

function vmDigest(data: VmData): string {
  return hash([
    ...publicationFields(data),
    data.revision,
    data.remoteId,
    data.instanceId,
    projectFields(data.projects),
  ]);
}

export const OperatorVmPermissionSchema = proofData
  .extend({ allowlist, projects: z.array(project) })
  .refine(
    (vm) =>
      vm.instanceId !== vm.homeInstanceId &&
      new Set(vm.projects.map((p) => p.projectId)).size === vm.projects.length &&
      vm.digest === vmDigest(vm),
  );
export type OperatorVmPermission = z.infer<typeof OperatorVmPermissionSchema>;

function publicationIdentity(data: OperatorPermissionPolicy | OperatorVmPermission) {
  return {
    v: data.v,
    accountId: data.accountId,
    homeInstanceId: data.homeInstanceId,
    baseVersion: data.baseVersion,
    controlEnabled: data.controlEnabled,
    generation: data.generation,
    revision: data.revision,
  };
}

// A VM receives only the Home workspace mapping for its own assignments.
export function operatorVmPermission(
  policy: OperatorPermissionPolicy,
  instanceId: string,
): OperatorVmPermission | undefined {
  const owner = policy.assignments.find((a) => a.instanceId === instanceId);
  if (!owner) return;
  const ids = new Set(owner.projectIds);
  const data = {
    ...publicationIdentity(policy),
    allowlist: policy.allowlist,
    instanceId,
    remoteId: owner.remoteId,
    projects: policy.projects.filter((p) => ids.has(p.projectId)),
  };
  return { ...data, digest: vmDigest(data) };
}

export function operatorPermissionProof(vm: OperatorVmPermission): OperatorPermissionProof {
  return {
    ...publicationIdentity(vm),
    instanceId: vm.instanceId,
    remoteId: vm.remoteId,
    digest: vm.digest,
  };
}

export function matchesOperatorPermissionProof(
  proof: OperatorPermissionProof,
  policy: OperatorPermissionPolicy,
  instanceId: string,
): boolean {
  const vm = operatorVmPermission(policy, instanceId);
  if (!vm) return false;
  return Object.entries(operatorPermissionProof(vm)).every(
    ([key, value]) => proof[key as keyof OperatorPermissionProof] === value,
  );
}
