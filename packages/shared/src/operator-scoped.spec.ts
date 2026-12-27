import { describe, expect, it } from 'vitest';
import {
  createOperatorPermissionPolicy,
  isOperatorPermissionCapability,
  matchesOperatorPermissionPolicy,
  matchesOperatorPermissionProof,
  operatorPermissionProof,
  operatorVmPermission,
  OperatorPermissionPolicySchema,
  OperatorVmPermissionSchema,
} from './operator-permission-policy.js';
import {
  OperatorScopedRequestSchema,
  OperatorScopedAnswerSchema,
  matchesOperatorScopedRequest,
  matchesOperatorScopedAnswer,
  operatorScopedOwner,
  OperatorContinuationOwnerSchema,
} from './operator-scoped.js';
import {
  isTunnelOperatorLinkSetFrame,
  isTunnelOperatorLinkResultFrame,
  isTunnelOperatorRequestFrame,
  isTunnelOperatorAnswerFrame,
  isOperatorProgressCapability,
  isTunnelOperatorProgressRequestFrame,
} from './tunnel-protocol.js';

const homeInstanceId = '38c90d02-679c-487c-9e40-ea660f13bf45';
const instanceId = '95f48d4e-4098-4f3d-b4f3-669e3175cde6';
const remoteId = 'c367e143-abaf-4b13-bd33-fbc65649a0e3';
const assignment = { remoteId, instanceId, projectIds: ['p'] };
const baseVersion = 'a'.repeat(64);
const accountId = 'owner';
const directory = {
  v: 1 as const,
  homeInstanceId,
  accountId,
  baseVersion,
  generation: 1,
  controlEnabled: true,
  workspaces: [
    { workspaceId: 'a', name: 'Alpha' },
    { workspaceId: 'b', name: 'Beta' },
  ],
  projects: [
    { projectId: 'p', workspaceId: 'a' },
    { projectId: 'q', workspaceId: 'b' },
  ],
  assignments: [assignment],
  allowlist: ['192.0.2.0/24'],
};
const policy = createOperatorPermissionPolicy(directory);
const vm = OperatorVmPermissionSchema.parse(operatorVmPermission(policy, instanceId));
const proof = operatorPermissionProof(vm);
const peers = [{ remoteId, name: 'VM' }];
const members = [{ ...peers[0], instanceId }];
const binding = { homeInstanceId, accountId, baseVersion, members };
const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

// Shared wire fixtures exercise both peers' contract without a database or live tunnel.
describe('independent Operator permissions', () => {
  const ctrl = { type: 'ctrl', v: 1, id: 'set' };
  const set = {
    ...ctrl,
    ctrl: 'operator_link_set',
    publicEnabled: true,
    linkHash: null,
    tokenSha256: null,
    version: baseVersion,
    members,
  };
  const receipt = { v: 1, revision: policy.revision, confirmedAt: '2026-01-01T10:00:00Z' };

  it('negotiates independently of progress and accepts links without either extension', () => {
    expect(isOperatorPermissionCapability({ v: 1 })).toBe(true);
    for (const unsupported of [undefined, { v: 2 }, { v: 1, control: true }])
      expect(isOperatorPermissionCapability(unsupported)).toBe(false);
    expect(isOperatorProgressCapability({ v: 1 })).toBe(false);
    expect(isTunnelOperatorLinkSetFrame(set)).toBe(true);
    expect(isTunnelOperatorLinkSetFrame({ ...set, permissionPolicy: policy })).toBe(true);
    expect(isTunnelOperatorLinkSetFrame({ ...set, permissionProof: proof })).toBe(true);
    expect(
      isTunnelOperatorLinkSetFrame({ ...set, permissionProof: proof, permissionPolicy: policy }),
    ).toBe(false);
    for (const patch of [{ publicEnabled: false }, { version: 'b'.repeat(64) }]) {
      expect(isTunnelOperatorLinkSetFrame({ ...set, ...patch, permissionPolicy: policy })).toBe(
        false,
      );
      expect(isTunnelOperatorLinkSetFrame({ ...set, ...patch, permissionProof: proof })).toBe(
        false,
      );
    }
    const result = {
      ...ctrl,
      ctrl: 'operator_link_result',
      accepted: true,
      permissionReceipt: receipt,
    };
    expect(isTunnelOperatorLinkResultFrame(result)).toBe(true);
    expect(isTunnelOperatorLinkResultFrame({ ...result, accepted: false })).toBe(false);
    expect(
      isTunnelOperatorLinkResultFrame({
        ...result,
        permissionReceipt: { ...receipt, revision: 1 },
      }),
    ).toBe(false);
  });

  it('binds a JSONB publication to authenticated Home, version and registered members', () => {
    const reordered = {
      ...policy,
      projects: policy.projects.map(({ projectId, workspaceId }) => ({ workspaceId, projectId })),
    };
    expect(OperatorPermissionPolicySchema.parse(wire(reordered))).toEqual(policy);
    expect(matchesOperatorPermissionPolicy(policy, binding)).toBe(true);
    for (const patch of [
      { accountId: 'other' },
      { homeInstanceId: instanceId },
      { baseVersion: 'b'.repeat(64) },
      { members: [] },
    ])
      expect(matchesOperatorPermissionPolicy(policy, { ...binding, ...patch })).toBe(false);
    for (const patch of [
      { controlEnabled: false },
      { generation: 2 },
      { projects: [] },
      { revision: undefined },
      { tokenChecked: true },
    ])
      expect(
        isTunnelOperatorLinkSetFrame({ ...set, permissionPolicy: { ...policy, ...patch } }),
      ).toBe(false);
  });

  it('refuses ambiguous, missing or invalid workspace, project and VM assignments even with a new hash', () => {
    for (const patch of [
      { workspaces: [directory.workspaces[0]] },
      { workspaces: [...directory.workspaces, directory.workspaces[0]] },
      { projects: [...directory.projects, directory.projects[0]] },
      { assignments: [{ ...assignment, projectIds: ['q', 'q'] }] },
      { assignments: [{ ...assignment, projectIds: ['missing'] }] },
      { assignments: [{ ...assignment, instanceId: homeInstanceId }] },
      { assignments: [assignment, assignment] },
      { allowlist: ['invalid'] },
    ])
      expect(() => createOperatorPermissionPolicy({ ...directory, ...patch })).toThrow();
  });

  it('discloses only assigned mappings and invalidates proof on moves, opt-in and assignment changes', () => {
    expect(vm.projects).toEqual([directory.projects[0]]);
    expect(
      OperatorVmPermissionSchema.safeParse({ ...vm, projects: directory.projects }).success,
    ).toBe(false);
    expect(matchesOperatorPermissionProof(proof, policy, instanceId)).toBe(true);
    expect(matchesOperatorPermissionProof(proof, policy, homeInstanceId)).toBe(false);
    expect(
      matchesOperatorPermissionProof({ ...proof, remoteId: instanceId }, policy, instanceId),
    ).toBe(false);
    for (const patch of [
      { controlEnabled: false },
      { generation: 2 },
      { projects: [{ projectId: 'p', workspaceId: 'b' }] },
      { assignments: [{ ...assignment, projectIds: [] }] },
      { accountId: 'other' },
    ]) {
      const current = createOperatorPermissionPolicy({ ...directory, ...patch });
      expect(current.baseVersion).toBe(baseVersion);
      expect(matchesOperatorPermissionProof(proof, current, instanceId)).toBe(false);
    }
  });
});

const selection = { kind: 'selected', workspaceIds: ['a'] };
const context = {
  accountId,
  homeInstanceId,
  connectionTag: 'connection',
  permission: 'operator.control',
  policy: { v: 1, approved: selection, effective: selection, revision: 3 },
};
const call = {
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name: 'devchain_operations_read' },
};
const headers = {
  'content-type': 'application/json',
  'mcp-method': 'tools/call',
  'mcp-name': call.params.name,
  accept: 'application/json',
  'mcp-protocol-version': '2026-07-28',
};
const request = {
  type: 'operator_scoped_request',
  v: 1,
  id: '6446e78a-bc09-4898-88e4-7f6b88d7a254',
  context,
  permissionRevision: policy.revision,
  generation: 1,
  baseVersion,
  expiresAt: 100,
  clientIp: '192.0.2.1',
  headers,
  body: { ...call, params: { ...call.params, arguments: { target: { remoteId } } } },
};
const fallback = { proof, peers };
const response = {
  op: 'response',
  status: 200,
  headers: { 'content-type': 'application/json' },
  body: '{"jsonrpc":"2.0","id":1,"result":{}}',
};
const answer = {
  type: 'operator_scoped_answer',
  v: 1,
  id: request.id,
  ...operatorScopedOwner(OperatorScopedRequestSchema.parse(request)),
  result: response,
};

describe('credential-free Operator transport', () => {
  it('round-trips through the scoped boundary only, including VM and continuation ownership', () => {
    for (const input of [request, { ...request, fallback }]) {
      const read = OperatorScopedRequestSchema.parse(wire(input));
      expect(isTunnelOperatorRequestFrame(read)).toBe(false);
      expect(isTunnelOperatorProgressRequestFrame(read)).toBe(false);
      expect(matchesOperatorScopedRequest(read, read.fallback ? vm : policy, 99)).toBe(true);
      expect(matchesOperatorScopedRequest(read, read.fallback ? policy : vm, 99)).toBe(false);
      const owner = operatorScopedOwner(read);
      expect(
        OperatorContinuationOwnerSchema.parse({ ...owner, operationId: 'projects.list' }),
      ).toMatchObject({
        connectionTag: context.connectionTag,
        revision: 3,
        instanceId: read.fallback ? instanceId : homeInstanceId,
      });
      const projectAccess = { targetProjectIds: ['p'], returnedProjectIds: ['p'] };
      const result = read.fallback ? { ...response, projectAccess } : response;
      const reply = OperatorScopedAnswerSchema.parse(wire({ ...answer, ...owner, result }));
      expect(isTunnelOperatorAnswerFrame(reply)).toBe(false);
      expect(matchesOperatorScopedAnswer(read, reply, 99)).toBe(true);
    }
  });

  // Only the wire schemas decide what can cross a strict receiver boundary.
  it('carries routine answers only to Home with Full and keeps ownership unchanged', () => {
    const enabled = { ...request, context: { ...context, routineAnswers: true } };
    const read = OperatorScopedRequestSchema.parse(wire(enabled));
    expect(read.context.routineAnswers).toBe(true);
    const owner = operatorScopedOwner(read);
    expect(owner).toStrictEqual(operatorScopedOwner(OperatorScopedRequestSchema.parse(request)));
    expect(matchesOperatorScopedAnswer(read, OperatorScopedAnswerSchema.parse(answer), 99)).toBe(
      true,
    );
    expect(OperatorScopedAnswerSchema.safeParse({ ...answer, routineAnswers: true }).success).toBe(
      false,
    );
    expect(
      OperatorContinuationOwnerSchema.safeParse({
        ...owner,
        operationId: 'projects.list',
        routineAnswers: true,
      }).success,
    ).toBe(false);
    for (const invalid of [
      { ...enabled, fallback },
      { ...enabled, context: { ...enabled.context, permission: 'operator.read' } },
      { ...enabled, context: { ...context, routineAnswers: false } },
    ])
      expect(OperatorScopedRequestSchema.safeParse(wire(invalid)).success).toBe(false);
  });

  it('rejects credentials, unsafe metadata, invalid IPs and requests outside the scoped contract', () => {
    for (const patch of [
      { tokenChecked: true },
      { accessToken: 'invalid' },
      { linkHash: baseVersion },
      { body: [call] },
      { body: { ...call, authorization: 'invalid' } },
      { body: { ...call, params: { tokenChecked: true } } },
      { body: { ...call, params: { _meta: { authorization: 'invalid' } } } },
      { headers: { 'mcp-name': 'Bearer invalid' } },
      { clientIp: 'unknown' },
      { clientIp: '192.0.2.1, 192.0.2.2' },
      { clientIp: '::ffff:192.0.2.1' },
      { headers: { accept: 'json\r\nInjected: true' } },
      { fallback: { ...fallback, tokenChecked: true } },
      ...['cookie', 'authorization', 'Authorization', 'mcp-secret', 'x-forwarded-for'].map(
        (key) => ({ headers: { [key]: 'invalid' } }),
      ),
    ])
      expect(OperatorScopedRequestSchema.safeParse(wire({ ...request, ...patch })).success).toBe(
        false,
      );
  });

  it('refuses invalid peers, incompatible targets and mismatched proofs', () => {
    for (const patch of [
      { peers: [] },
      { peers: [...peers, ...peers] },
      { peers: [{ remoteId, name: 'bad\nname' }] },
      { peers: [{ remoteId: instanceId, name: 'VM' }] },
      { peers: [{ ...peers[0], instanceId }] },
      { proof: { ...proof, generation: 2 } },
      { proof: { ...proof, homeInstanceId: remoteId } },
      { proof: { ...proof, controlEnabled: false } },
      { proof: { ...proof, accountId: 'other' } },
    ])
      expect(
        OperatorScopedRequestSchema.safeParse({ ...request, fallback: { ...fallback, ...patch } })
          .success,
      ).toBe(false);
    for (const args of [
      { target: { remoteId: instanceId } },
      { target: { remoteId }, resultId: instanceId + ':result' },
    ])
      expect(
        OperatorScopedRequestSchema.safeParse({
          ...request,
          fallback,
          body: { ...call, params: { ...call.params, arguments: args } },
        }).success,
      ).toBe(false);
  });

  it('checks deadline, opt-in, current digest, caller IP and ownership at admission', () => {
    const read = OperatorScopedRequestSchema.parse({ ...request, fallback });
    expect(matchesOperatorScopedRequest(read, vm, 100)).toBe(false);
    for (const patch of [
      { clientIp: '203.0.113.1' },
      { fallback: { ...fallback, proof: { ...proof, digest: baseVersion } } },
    ])
      expect(
        matchesOperatorScopedRequest(
          OperatorScopedRequestSchema.parse({ ...read, ...patch }),
          vm,
          99,
        ),
      ).toBe(false);
    const disabled = createOperatorPermissionPolicy({ ...directory, controlEnabled: false });
    const updated = { ...request, permissionRevision: disabled.revision };
    expect(
      matchesOperatorScopedRequest(OperatorScopedRequestSchema.parse(updated), disabled, 99),
    ).toBe(false);
    const readOnly = OperatorScopedRequestSchema.parse({
      ...updated,
      context: { ...context, permission: 'operator.read' },
    });
    expect(matchesOperatorScopedRequest(readOnly, disabled, 99)).toBe(true);
    expect(matchesOperatorScopedRequest(readOnly, policy, 99)).toBe(false);
  });

  it('only accepts redacted calls and matching peer responses when the route is ambiguous', () => {
    const input = {
      ...request,
      fallback: { ...fallback, peerListOnly: true },
      headers: {},
      body: call,
    };
    const read = OperatorScopedRequestSchema.parse(input);
    for (const patch of [{ headers }, { body: request.body }])
      expect(OperatorScopedRequestSchema.safeParse({ ...input, ...patch }).success).toBe(false);
    for (const [result, accepted] of [
      [{ op: 'peers', peers }, true],
      [{ op: 'peers', peers: [{ remoteId, name: 'unknown' }] }, false],
      [response, false],
      [{ op: 'error', code: 'stale' }, true],
    ] as const) {
      const reply = OperatorScopedAnswerSchema.parse({
        ...answer,
        ...operatorScopedOwner(read),
        result,
      });
      expect(matchesOperatorScopedAnswer(read, reply, 99)).toBe(accepted);
    }
  });

  it('requires explicit project evidence from VM responses, even for an empty query', () => {
    const read = OperatorScopedRequestSchema.parse({ ...request, fallback });
    const envelope = { ...answer, ...operatorScopedOwner(read) };
    expect(matchesOperatorScopedAnswer(read, OperatorScopedAnswerSchema.parse(envelope), 99)).toBe(
      false,
    );
    const empty = { targetProjectIds: [], returnedProjectIds: [] };
    const valid = { ...envelope, result: { ...response, projectAccess: empty } };
    expect(matchesOperatorScopedAnswer(read, OperatorScopedAnswerSchema.parse(valid), 99)).toBe(
      true,
    );
    for (const projectAccess of [
      { targetProjectIds: [] },
      { ...empty, extra: true },
      { ...empty, targetProjectIds: ['p', 'p'] },
      { ...empty, returnedProjectIds: [' '] },
    ]) {
      expect(
        OperatorScopedAnswerSchema.safeParse({
          ...envelope,
          result: { ...response, projectAccess },
        }).success,
      ).toBe(false);
    }
    const error = { op: 'error', code: 'forbidden', projectAccess: empty };
    expect(OperatorScopedAnswerSchema.safeParse({ ...envelope, result: error }).success).toBe(
      false,
    );
  });

  it('rejects late or cross-connection replies and keeps challenges at the Bridge', () => {
    const read = OperatorScopedRequestSchema.parse(request);
    expect(matchesOperatorScopedAnswer(read, OperatorScopedAnswerSchema.parse(answer), 100)).toBe(
      false,
    );
    for (const patch of [
      { id: instanceId },
      { instanceId },
      { accountId: 'other' },
      { homeInstanceId: remoteId },
      { connectionTag: 'other' },
      { revision: 4 },
      { permissionRevision: baseVersion },
      { permission: 'operator.read' },
    ])
      expect(
        matchesOperatorScopedAnswer(
          read,
          OperatorScopedAnswerSchema.parse({ ...answer, ...patch }),
          99,
        ),
      ).toBe(false);
    for (const result of [
      { ...response, status: 401 },
      { op: 'error', code: 'stale', body: 'extra' },
      ...['www-authenticate', 'set-cookie', 'mcp-secret'].map((key) => ({
        ...response,
        headers: { [key]: 'invalid' },
      })),
    ])
      expect(OperatorScopedAnswerSchema.safeParse({ ...answer, result }).success).toBe(false);
  });
});
