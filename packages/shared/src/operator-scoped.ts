import { z } from 'zod';
import {
  OPERATOR_CONTROL_SCOPE,
  OperatorScopedContextSchema,
  operatorId,
} from './operator-grant.js';
import { operatorProgressIpAllowed, parseIp } from './operator-ip.js';
import {
  OPERATOR_PERMISSION_CAPABILITY,
  OperatorPermissionProofSchema,
  type OperatorPermissionPolicy,
  type OperatorVmPermission,
  displayName,
  peerId,
  permissionDigest,
} from './operator-permission-policy.js';
import {
  OPERATOR_LINK_MEMBER_LIMIT,
  OPERATOR_PROGRESS_REQUEST_HEADERS,
  isOperatorCallTool,
  readOperatorCallTarget,
} from './tunnel-protocol.js';

export const TUNNEL_OPERATOR_SCOPED_REQUEST = 'operator_scoped_request';
export const TUNNEL_OPERATOR_SCOPED_ANSWER = 'operator_scoped_answer';
export const OPERATOR_SCOPED_REQUEST_HEADERS = OPERATOR_PROGRESS_REQUEST_HEADERS;
export const OPERATOR_SCOPED_ANSWER_HEADERS = ['content-type', 'mcp-protocol-version'] as const;

const header = z
  .string()
  .regex(/^[\t\x20-\x7e]*$/)
  .refine((value) => !/\bbearer\s+/i.test(value));
const peers = z
  .array(z.object({ remoteId: peerId, name: displayName }).strict())
  .min(1)
  .max(OPERATOR_LINK_MEMBER_LIMIT)
  .refine((items) => new Set(items.map((p) => p.remoteId)).size === items.length);
const fallback = z
  .object({
    proof: OperatorPermissionProofSchema,
    peers,
    peerListOnly: z.literal(true).optional(),
  })
  .strict();
// The handler owns tool arguments. Transport credentials cannot be supplied as MCP metadata.
const credentialKey =
  /^(?:authorization|cookie|headers|tokenChecked|(?:access|refresh|bearer)_?token)$/i;
const metadata = z.record(
  z.string().refine((key) => !credentialKey.test(key)),
  z.unknown(),
);
const rpc = z
  .object({
    jsonrpc: z.literal('2.0'),
    id: z.union([z.string(), z.number().safe().int()]).optional(),
    method: operatorId,
    params: z
      .object({ _meta: metadata.optional() })
      .catchall(z.unknown())
      .refine((params) => Object.keys(params).every((key) => !credentialKey.test(key)))
      .optional(),
  })
  .strict()
  .refine((body) => body.method.startsWith('notifications/') === (body.id === undefined));

const envelope = { v: z.literal(OPERATOR_PERMISSION_CAPABILITY.v), id: z.string().uuid() };

export const OperatorScopedRequestSchema = z
  .object({
    ...envelope,
    type: z.literal(TUNNEL_OPERATOR_SCOPED_REQUEST),
    context: OperatorScopedContextSchema,
    baseVersion: permissionDigest,
    permissionRevision: permissionDigest,
    generation: z.number().int().safe().positive(),
    clientIp: z
      .string()
      .ip()
      .refine((ip) => parseIp(ip)?.value === ip),
    expiresAt: z.number().int().safe().positive(),
    headers: z.record(z.enum(OPERATOR_SCOPED_REQUEST_HEADERS), header),
    body: rpc,
    fallback: fallback.optional(),
  })
  .strict()
  .refine((request) => {
    const { context, fallback, body, headers } = request;
    if (context.routineAnswers && (fallback || context.permission !== OPERATOR_CONTROL_SCOPE))
      return false;
    if (!fallback) return true;
    const { proof, peers, peerListOnly } = fallback;
    if (
      proof.accountId !== context.accountId ||
      proof.homeInstanceId !== context.homeInstanceId ||
      proof.baseVersion !== request.baseVersion ||
      proof.revision !== request.permissionRevision ||
      proof.generation !== request.generation ||
      (!proof.controlEnabled && context.permission === OPERATOR_CONTROL_SCOPE) ||
      !peers.some((peer) => peer.remoteId === proof.remoteId)
    )
      return false;

    if (peerListOnly) {
      // Only the method, request ID and tool name survive ambiguous routing.
      return (
        Object.keys(headers).length === 0 &&
        body.method === 'tools/call' &&
        typeof body.params?.name === 'string' &&
        Object.keys(body.params).length === 1
      );
    }
    const { remoteId, resultOwner, malformedTarget, toolName } = readOperatorCallTarget(body);
    return (
      !malformedTarget &&
      (remoteId === undefined || remoteId === proof.remoteId) &&
      (resultOwner === undefined || resultOwner === proof.remoteId) &&
      (peers.length === 1 ||
        remoteId !== undefined ||
        resultOwner !== undefined ||
        !isOperatorCallTool(toolName))
    );
  });
export type OperatorScopedRequest = z.infer<typeof OperatorScopedRequestSchema>;

// Match the decoded request against the receiver's current, independently verified snapshot.
export function matchesOperatorScopedRequest(
  request: OperatorScopedRequest,
  current: OperatorPermissionPolicy | OperatorVmPermission,
  now: number,
): boolean {
  const { context, fallback } = request;
  if (
    !(now < request.expiresAt) ||
    context.accountId !== current.accountId ||
    context.homeInstanceId !== current.homeInstanceId ||
    request.baseVersion !== current.baseVersion ||
    request.permissionRevision !== current.revision ||
    request.generation !== current.generation ||
    (context.permission === OPERATOR_CONTROL_SCOPE && !current.controlEnabled) ||
    !operatorProgressIpAllowed(request.clientIp, current.allowlist)
  )
    return false;

  const selection = context.policy.effective;
  if ('instanceId' in current) {
    return (
      fallback?.proof.instanceId === current.instanceId &&
      fallback.proof.remoteId === current.remoteId &&
      fallback.proof.digest === current.digest &&
      fallback.proof.controlEnabled === current.controlEnabled &&
      (selection.kind === 'entire' ||
        current.projects.some((p) => selection.workspaceIds.includes(p.workspaceId)))
    );
  }
  const known = new Set(current.workspaces.map((w) => w.workspaceId));
  return (
    !fallback &&
    (selection.kind === 'entire' || selection.workspaceIds.every((id) => known.has(id)))
  );
}

const owner = {
  ...OperatorScopedContextSchema.omit({ policy: true, routineAnswers: true }).shape,
  revision: z.number().int().safe().positive(),
  permissionRevision: permissionDigest,
  instanceId: peerId,
};
export const OperatorContinuationOwnerSchema = z
  .object({ ...owner, operationId: operatorId })
  .strict();
export type OperatorContinuationOwner = z.infer<typeof OperatorContinuationOwnerSchema>;

export function operatorScopedOwner(request: OperatorScopedRequest) {
  const { accountId, homeInstanceId, connectionTag, permission, policy } = request.context;
  return {
    accountId,
    homeInstanceId,
    connectionTag,
    permission,
    revision: policy.revision,
    permissionRevision: request.permissionRevision,
    instanceId: request.fallback?.proof.instanceId ?? homeInstanceId,
  };
}

const projectIds = z.array(operatorId).refine((ids) => new Set(ids).size === ids.length);
const projectAccess = z
  .object({ targetProjectIds: projectIds, returnedProjectIds: projectIds })
  .strict();

export const OperatorScopedAnswerSchema = z
  .object({
    ...envelope,
    ...owner,
    type: z.literal(TUNNEL_OPERATOR_SCOPED_ANSWER),
    result: z.discriminatedUnion('op', [
      z
        .object({
          op: z.literal('response'),
          status: z
            .number()
            .int()
            .min(200)
            .max(599)
            .refine((status) => status !== 401),
          headers: z.record(z.enum(OPERATOR_SCOPED_ANSWER_HEADERS), header),
          body: z.string().nullable(),
          projectAccess: projectAccess.optional(),
        })
        .strict(),
      z.object({ op: z.literal('peers'), peers }).strict(),
      z
        .object({
          op: z.literal('error'),
          code: z.enum(['forbidden', 'expired', 'stale', 'unavailable', 'outcome_unknown']),
        })
        .strict(),
    ]),
  })
  .strict();
export type OperatorScopedAnswer = z.infer<typeof OperatorScopedAnswerSchema>;

export function matchesOperatorScopedAnswer(
  request: OperatorScopedRequest,
  answer: OperatorScopedAnswer,
  now: number,
): boolean {
  const expected = operatorScopedOwner(request);
  if (
    !(now < request.expiresAt) ||
    request.id !== answer.id ||
    !Object.entries(expected).every(
      ([key, value]) => answer[key as keyof typeof expected] === value,
    )
  )
    return false;
  const { result } = answer;
  if (result.op === 'error') return true;
  if (result.op === 'response') {
    return (
      !request.fallback || (!request.fallback.peerListOnly && result.projectAccess !== undefined)
    );
  }
  const fallback = request.fallback;
  return (
    !!fallback?.peerListOnly &&
    result.peers.length === fallback.peers.length &&
    result.peers.every(
      ({ remoteId, name }, index) =>
        fallback.peers[index].remoteId === remoteId && fallback.peers[index].name === name,
    )
  );
}
