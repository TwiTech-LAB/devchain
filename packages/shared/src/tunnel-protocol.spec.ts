import {
  ProgressAnswerSchema,
  ProgressReadSchema,
  matchesProgressRead,
} from './operator-progress-read';
import { describe, it, expect } from 'vitest';
import {
  TUNNEL_PROTOCOL_VERSION_PUSH,
  SUPPORTED_TUNNEL_PROTOCOL_VERSIONS,
  TUNNEL_PUSH_FRAME_TYPE,
  TUNNEL_PUSH_FRAME_VERSION,
  isSupportedTunnelProtocolVersion,
  isPushCapableTunnelProtocolVersion,
  isTunnelPushFrame,
  type TunnelPushFrame,
} from './tunnel-protocol';

function validFrame(overrides: Partial<TunnelPushFrame> = {}): unknown {
  return {
    type: TUNNEL_PUSH_FRAME_TYPE,
    v: TUNNEL_PUSH_FRAME_VERSION,
    topic: 'session/abc/transcript',
    eventType: 'updated',
    payload: { newMessageCount: 1 },
    ...overrides,
  };
}

describe('tunnel-protocol constants', () => {
  it('exposes the push protocol version and supported set', () => {
    expect(TUNNEL_PROTOCOL_VERSION_PUSH).toBe('2');
    expect(SUPPORTED_TUNNEL_PROTOCOL_VERSIONS).toEqual(['1', '2']);
    expect(TUNNEL_PUSH_FRAME_TYPE).toBe('push');
    expect(TUNNEL_PUSH_FRAME_VERSION).toBe(2);
  });
});

describe('isSupportedTunnelProtocolVersion', () => {
  it('accepts both rollout versions', () => {
    expect(isSupportedTunnelProtocolVersion('1')).toBe(true);
    expect(isSupportedTunnelProtocolVersion('2')).toBe(true);
  });

  it('rejects unknown versions and non-strings', () => {
    expect(isSupportedTunnelProtocolVersion('3')).toBe(false);
    expect(isSupportedTunnelProtocolVersion(2)).toBe(false);
    expect(isSupportedTunnelProtocolVersion(undefined)).toBe(false);
  });
});

describe('isPushCapableTunnelProtocolVersion', () => {
  it('is true only for v2', () => {
    expect(isPushCapableTunnelProtocolVersion('2')).toBe(true);
    expect(isPushCapableTunnelProtocolVersion('1')).toBe(false);
  });
});

describe('isTunnelPushFrame', () => {
  it('accepts a well-formed envelope (no eventId required)', () => {
    expect(isTunnelPushFrame(validFrame())).toBe(true);
  });

  it('accepts a frame that already carries a bridge-assigned eventId', () => {
    expect(isTunnelPushFrame(validFrame({ eventId: '42' }))).toBe(true);
  });

  it('rejects JSON-RPC responses and other non-push frames', () => {
    expect(isTunnelPushFrame({ id: 'rpc-1', result: { ok: true } })).toBe(false);
    expect(isTunnelPushFrame({ type: 'ready', instanceId: 'i-1' })).toBe(false);
  });

  it('rejects a wrong schema version', () => {
    expect(isTunnelPushFrame(validFrame({ v: 1 as unknown as 2 }))).toBe(false);
  });

  it('rejects malformed / empty topic', () => {
    expect(isTunnelPushFrame(validFrame({ topic: '' }))).toBe(false);
    expect(isTunnelPushFrame(validFrame({ topic: undefined as unknown as string }))).toBe(false);
  });

  it('rejects missing eventType and missing payload', () => {
    const noEventType = validFrame();
    delete (noEventType as Record<string, unknown>).eventType;
    expect(isTunnelPushFrame(noEventType)).toBe(false);

    const noPayload = validFrame();
    delete (noPayload as Record<string, unknown>).payload;
    expect(isTunnelPushFrame(noPayload)).toBe(false);
  });

  it('rejects primitives and null safely', () => {
    expect(isTunnelPushFrame(null)).toBe(false);
    expect(isTunnelPushFrame('push')).toBe(false);
    expect(isTunnelPushFrame(42)).toBe(false);
  });
});

import {
  MOBILE_PUSH_TOPIC_ALLOWLIST,
  MOBILE_PUSH_TOPIC_ID_SEGMENT,
  isAllowlistedTunnelPushTopic,
} from './tunnel-protocol';

describe('mobile push topic allowlist', () => {
  it('accepts every canonical Phase-2 mobile-chat pair', () => {
    expect(isAllowlistedTunnelPushTopic('session/abc/transcript', 'updated')).toBe(true);
    expect(isAllowlistedTunnelPushTopic('session/abc', 'ask_user_question.pending')).toBe(true);
    expect(isAllowlistedTunnelPushTopic('session/abc', 'ask_user_question.resolved')).toBe(true);
    expect(isAllowlistedTunnelPushTopic('session/abc', 'activity')).toBe(true);
    expect(isAllowlistedTunnelPushTopic('agent/xyz', 'presence')).toBe(true);
    expect(isAllowlistedTunnelPushTopic('project/p1/state', 'agent.created')).toBe(true);
    expect(isAllowlistedTunnelPushTopic('project/p1/state', 'agent.deleted')).toBe(true);
    expect(isAllowlistedTunnelPushTopic('project/p1/vault-requests', 'vault_request.pending')).toBe(
      true,
    );
    expect(
      isAllowlistedTunnelPushTopic('project/p1/vault-requests', 'vault_request.resolved'),
    ).toBe(true);
  });

  it('rejects a syntactically-valid but unknown topic', () => {
    expect(isAllowlistedTunnelPushTopic('project/p1/epics', 'created')).toBe(false);
    expect(isAllowlistedTunnelPushTopic('review/r1', 'comment.created')).toBe(false);
    expect(isAllowlistedTunnelPushTopic('worktrees', 'changed')).toBe(false);
  });

  it('rejects a wrong eventType for a known topic shape', () => {
    expect(isAllowlistedTunnelPushTopic('session/abc/transcript', 'presence')).toBe(false);
    expect(isAllowlistedTunnelPushTopic('session/abc', 'updated')).toBe(false);
    expect(isAllowlistedTunnelPushTopic('agent/xyz', 'updated')).toBe(false);
    expect(isAllowlistedTunnelPushTopic('project/p1/state', 'agent.updated')).toBe(false);
    expect(isAllowlistedTunnelPushTopic('project/p1/vault-requests', 'agent.created')).toBe(false);
    expect(isAllowlistedTunnelPushTopic('project/p1/state', 'vault_request.pending')).toBe(false);
  });

  it('rejects an empty id segment or wrong arity', () => {
    expect(isAllowlistedTunnelPushTopic('session//transcript', 'updated')).toBe(false);
    expect(isAllowlistedTunnelPushTopic('session', 'ask_user_question.pending')).toBe(false);
    expect(isAllowlistedTunnelPushTopic('session/abc/transcript/extra', 'updated')).toBe(false);
    expect(isAllowlistedTunnelPushTopic('agent', 'presence')).toBe(false);
  });

  it('rejects non-string inputs safely', () => {
    expect(isAllowlistedTunnelPushTopic(undefined, 'updated')).toBe(false);
    expect(isAllowlistedTunnelPushTopic('agent/xyz', 42)).toBe(false);
    expect(isAllowlistedTunnelPushTopic(null, null)).toBe(false);
  });

  it('defines the exact mobile push topic and event pairs', () => {
    expect(MOBILE_PUSH_TOPIC_ID_SEGMENT).toBe(':id');
    expect(MOBILE_PUSH_TOPIC_ALLOWLIST.length).toBe(5);
    const pairs = MOBILE_PUSH_TOPIC_ALLOWLIST.flatMap((rule) =>
      rule.eventTypes.map((eventType) => `${rule.segments.join('/')} [${eventType}]`),
    );
    expect(pairs.sort()).toEqual(
      [
        'session/:id/transcript [updated]',
        'session/:id [ask_user_question.pending]',
        'session/:id [ask_user_question.resolved]',
        'session/:id [activity]',
        'agent/:id [presence]',
        'project/:id/state [agent.created]',
        'project/:id/state [agent.deleted]',
        'project/:id/vault-requests [vault_request.pending]',
        'project/:id/vault-requests [vault_request.resolved]',
      ].sort(),
    );
  });
});

import {
  TUNNEL_CONTROL_FRAME_TYPE,
  TUNNEL_CONTROL_FRAME_VERSION,
  isTunnelControlFrame,
  isTunnelLivenessQueryFrame,
  isTunnelLivenessResultFrame,
  isTunnelWorkspaceModeCommandFrame,
  isTunnelWorkspaceModeResultFrame,
} from './tunnel-protocol';

describe('tunnel control frame', () => {
  const query = {
    type: TUNNEL_CONTROL_FRAME_TYPE,
    v: TUNNEL_CONTROL_FRAME_VERSION,
    ctrl: 'sse_liveness_query',
    id: 'ctrl-1',
  };
  const result = {
    type: TUNNEL_CONTROL_FRAME_TYPE,
    v: TUNNEL_CONTROL_FRAME_VERSION,
    ctrl: 'sse_liveness_result',
    id: 'ctrl-1',
    live: true,
    lastSeenAt: 1000,
  };

  it('exposes the control frame constants', () => {
    expect(TUNNEL_CONTROL_FRAME_TYPE).toBe('ctrl');
    expect(TUNNEL_CONTROL_FRAME_VERSION).toBe(1);
  });

  it('accepts well-formed query and result frames', () => {
    expect(isTunnelControlFrame(query)).toBe(true);
    expect(isTunnelControlFrame(result)).toBe(true);
    expect(isTunnelLivenessQueryFrame(query)).toBe(true);
    expect(isTunnelLivenessResultFrame(result)).toBe(true);
  });

  it('keeps query and result discriminated', () => {
    expect(isTunnelLivenessResultFrame(query)).toBe(false);
    expect(isTunnelLivenessQueryFrame(result)).toBe(false);
  });

  it('rejects wrong type, version, ctrl, or missing/empty id', () => {
    expect(isTunnelControlFrame({ ...query, type: 'push' })).toBe(false);
    expect(isTunnelControlFrame({ ...query, v: 2 })).toBe(false);
    expect(isTunnelControlFrame({ ...query, ctrl: 'bogus' })).toBe(false);
    expect(isTunnelControlFrame({ ...query, id: '' })).toBe(false);
    expect(isTunnelControlFrame({ ...query, id: undefined })).toBe(false);
  });

  it('rejects a result frame without a boolean live flag', () => {
    expect(isTunnelLivenessResultFrame({ ...result, live: 'yes' })).toBe(false);
  });

  it('rejects primitives and null safely', () => {
    expect(isTunnelControlFrame(null)).toBe(false);
    expect(isTunnelControlFrame('ctrl')).toBe(false);
    expect(isTunnelControlFrame(7)).toBe(false);
  });

  it('accepts workspace-mode commands and acknowledgements as distinct control frames', () => {
    const command = {
      type: TUNNEL_CONTROL_FRAME_TYPE,
      v: TUNNEL_CONTROL_FRAME_VERSION,
      ctrl: 'workspace_mode_command',
      id: 'workspace-1',
      operation: 'prepare',
      multiWorkspaceMode: true,
    };
    const acknowledgement = {
      type: TUNNEL_CONTROL_FRAME_TYPE,
      v: TUNNEL_CONTROL_FRAME_VERSION,
      ctrl: 'workspace_mode_result',
      id: 'workspace-1',
      operation: 'prepare',
      ok: true,
    };

    expect(isTunnelControlFrame(command)).toBe(true);
    expect(isTunnelWorkspaceModeCommandFrame(command)).toBe(true);
    expect(isTunnelWorkspaceModeResultFrame(command)).toBe(false);
    expect(isTunnelControlFrame(acknowledgement)).toBe(true);
    expect(isTunnelWorkspaceModeResultFrame(acknowledgement)).toBe(true);
  });

  it('rejects malformed workspace-mode controls', () => {
    const command = {
      type: TUNNEL_CONTROL_FRAME_TYPE,
      v: TUNNEL_CONTROL_FRAME_VERSION,
      ctrl: 'workspace_mode_command',
      id: 'workspace-1',
      operation: 'commit',
      multiWorkspaceMode: false,
    };
    expect(isTunnelWorkspaceModeCommandFrame({ ...command, operation: 'start' })).toBe(false);
    expect(isTunnelWorkspaceModeCommandFrame({ ...command, multiWorkspaceMode: 'false' })).toBe(
      false,
    );
    expect(
      isTunnelWorkspaceModeResultFrame({
        ...command,
        ctrl: 'workspace_mode_result',
        ok: 'yes',
      }),
    ).toBe(false);
  });
});

import {
  OPERATOR_LINK_ID_PATTERN,
  OPERATOR_LINK_PATH_PREFIX,
  operatorLinkPathSuffix,
  formatOperatorResultId,
  readOperatorBearerToken,
  readOperatorResultOwner,
  readOperatorCallTarget,
  isRepeatSafeOperatorMessage,
  redactOperatorCall,
  OPERATOR_CALL_TOOL_NAMES,
  isOperatorCallTool,
  OPERATOR_FORWARDED_REQUEST_HEADERS,
  OPERATOR_RELAY_TIMEOUT_MS,
  OPERATOR_INFLIGHT_CAP,
  TUNNEL_OPERATOR_FRAME_TYPE,
  TUNNEL_OPERATOR_FRAME_VERSION,
  OPERATOR_PROGRESS_CAPABILITY,
  isOperatorProgressCapability,
  isTunnelOperatorProgressRequestFrame,
  isOperatorLinkId,
  isOperatorLinkHash,
  isOperatorLinkAttest,
  isOperatorLinkReady,
  isTunnelOperatorLinkSetFrame,
  isTunnelOperatorLinkResultFrame,
  isTunnelOperatorLinkStoppedFrame,
  isTunnelOperatorLinkStatusQueryFrame,
  isTunnelOperatorLinkStatusResultFrame,
  isTunnelOperatorRequestFrame,
  isTunnelOperatorAnswerFrame,
  isOperatorHomeOfflineAnswer,
  isOperatorHomeOnlineAnswer,
  isOperatorSealedRequest,
  isTunnelOperatorSealedRequestFrame,
  isTunnelOperatorSealedAnswerFrame,
  operatorSealedPath,
  isOperatorForwardedRequestHeader,
  isOperatorForwardedAnswerHeader,
  type OperatorLinkAttest,
  type OperatorLinkReady,
  type TunnelOperatorLinkSetFrame,
  type TunnelOperatorLinkResultFrame,
  type TunnelOperatorLinkStoppedFrame,
  type TunnelOperatorLinkStatusQueryFrame,
  type TunnelOperatorLinkStatusResultFrame,
  type TunnelOperatorRequestFrame,
  type TunnelOperatorAnswerFrame,
} from './index';

describe('isRepeatSafeOperatorMessage', () => {
  const rpc = { jsonrpc: '2.0', id: 1 };
  const toolCall = { ...rpc, method: 'tools/call' };
  const safeTool = { ...toolCall, params: { name: 'devchain_operations_read' } };

  it.each(['initialize', 'ping', 'tools/list', 'server/discover'])(
    'allows the %s request to be repeated',
    (method) => {
      expect(isRepeatSafeOperatorMessage({ ...rpc, method })).toBe(true);
    },
  );

  it.each(['devchain_operations_find', 'devchain_operations_describe', 'devchain_operations_read'])(
    'allows the %s tool call to be repeated',
    (name) => {
      expect(isRepeatSafeOperatorMessage({ ...toolCall, params: { name, arguments: {} } })).toBe(
        true,
      );
    },
  );

  it('allows an MCP notification with an absent ID', () => {
    expect(
      isRepeatSafeOperatorMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    ).toBe(true);
  });

  it.each([
    ['write tool', { ...toolCall, params: { name: 'devchain_operations_write' } }],
    ['destroy tool', { ...toolCall, params: { name: 'devchain_operations_destroy' } }],
    ['unknown tool', { ...toolCall, params: { name: 'unknown' } }],
    ['unknown method', { ...rpc, method: 'unknown' }],
    ['unknown method with absent ID', { jsonrpc: '2.0', method: 'unknown' }],
    ['batch', [safeTool]],
    ['tool call with absent ID', { jsonrpc: '2.0', method: 'tools/call', params: safeTool.params }],
    ['tool call with null ID', { ...safeTool, id: null }],
    [
      'tool call with malformed arguments',
      { ...safeTool, params: { ...safeTool.params, arguments: [] } },
    ],
    ['tool call with absent name', { ...toolCall, params: {} }],
    ['tool call with malformed params', { ...toolCall, params: [] }],
    ['notification with ID', { ...rpc, method: 'notifications/initialized' }],
    ['unsupported protocol version', { ...safeTool, jsonrpc: '1.0' }],
  ])('refuses automatic retry for a %s', (_name, message) => {
    expect(isRepeatSafeOperatorMessage(message)).toBe(false);
  });
});

// Test the relay boundary with wire objects so ciphertext contents stay opaque.
describe('sealed operator relay frames', () => {
  const call = {
    v: 1,
    op: 'call',
    rid: 'A'.repeat(22),
    helperKid: 'a'.repeat(32),
    recipient: 'home',
    envelope: { opaque: true },
  };
  const enroll = { ...call, op: 'enroll', helperPublicKey: 'A'.repeat(43) };
  const request = {
    type: 'operator_sealed',
    v: 1,
    id: 'relay-id',
    clientIp: null,
    frame: call,
  };
  const answer = {
    type: 'operator_sealed',
    v: 1,
    id: 'relay-id',
    status: 200,
    body: call.envelope,
  };
  const fallback = {
    version: 'a'.repeat(64),
    peers: [{ remoteId: 'remote-1', name: 'VM 1' }],
  };

  it('builds the sealed route by instance ID', () => {
    expect(operatorSealedPath('87e28e51-2459-456d-a015-0f20f76cc9bd')).toBe(
      '/v1/operator-links/87e28e51-2459-456d-a015-0f20f76cc9bd/sealed',
    );
  });

  it('accepts each operation with an opaque envelope and permits a remote recipient', () => {
    expect(isOperatorSealedRequest(enroll)).toBe(true);
    expect(isOperatorSealedRequest({ ...call, op: 'status' })).toBe(true);
    expect(isOperatorSealedRequest({ ...call, recipient: 'remote-1' })).toBe(true);
  });

  it.each([
    { ...call, v: 2 },
    { ...call, op: 'unknown' },
    { ...call, rid: 'A'.repeat(21) },
    { ...call, rid: 'A'.repeat(21) + 'B' },
    { ...call, helperKid: 'A'.repeat(32) },
    { ...call, recipient: '' },
    { ...call, recipient: 'remote|1' },
    { ...call, envelope: null },
    { ...call, envelope: [] },
    { ...call, op: 'enroll' },
    { ...enroll, helperPublicKey: 'A'.repeat(42) },
    { ...enroll, helperPublicKey: 'A'.repeat(42) + 'B' },
    { ...enroll, op: 'status' },
  ])('refuses a malformed outer request %#', (value) => {
    expect(isOperatorSealedRequest(value)).toBe(false);
  });

  it('accepts a request and an answer only in their respective directions', () => {
    expect(isTunnelOperatorSealedRequestFrame(request)).toBe(true);
    expect(isTunnelOperatorSealedAnswerFrame(answer)).toBe(true);
    expect(isTunnelOperatorSealedRequestFrame(answer)).toBe(false);
    expect(isTunnelOperatorSealedAnswerFrame(request)).toBe(false);
  });

  it('accepts fallback metadata on a VM request frame', () => {
    expect(
      isTunnelOperatorSealedRequestFrame({
        ...request,
        frame: { ...call, recipient: 'remote-1' },
        fallback,
      }),
    ).toBe(true);
  });

  it('accepts the mark of a call whose helper is not in the list', () => {
    expect(isTunnelOperatorSealedRequestFrame({ ...request, helperPending: true })).toBe(true);
  });

  it('accepts a refusal with an empty HTTP body', () => {
    expect(isTunnelOperatorSealedAnswerFrame({ ...answer, status: 404, body: null })).toBe(true);
  });

  it.each([
    { v: 2 },
    { type: 'operator' },
    { id: '' },
    { clientIp: false },
    { frame: { ...call, v: 2 } },
    { body: {} },
    { helperPending: false },
    { fallback: null },
    { fallback: { ...fallback, version: 1 } },
    { fallback: { ...fallback, peers: [{ remoteId: 'remote-1' }] } },
  ])('refuses malformed request frame fields %o', (change) => {
    expect(isTunnelOperatorSealedRequestFrame({ ...request, ...change })).toBe(false);
  });

  it.each([
    { v: 2 },
    { id: '' },
    { status: 200.5 },
    { status: 600 },
    { body: [] },
    { frame: call },
  ])('refuses malformed answer frame fields %o', (change) => {
    expect(isTunnelOperatorSealedAnswerFrame({ ...answer, ...change })).toBe(false);
  });

  it('distinguishes home-online and home-offline route answers', () => {
    const online = { v: 1, rid: call.rid, route: 'home-online' };
    const offline = { ...online, route: 'home-offline', eligible: ['remote-1', 'remote-2'] };
    expect(isOperatorHomeOnlineAnswer(online)).toBe(true);
    expect(isOperatorHomeOnlineAnswer(offline)).toBe(false);
    expect(isOperatorHomeOnlineAnswer({ ...online, v: 2 })).toBe(false);
    expect(isOperatorHomeOnlineAnswer({ ...online, rid: null })).toBe(false);
    expect(isOperatorHomeOfflineAnswer(online)).toBe(false);
    expect(isOperatorHomeOfflineAnswer(offline)).toBe(true);
    expect(isOperatorHomeOfflineAnswer({ ...offline, eligible: [] })).toBe(true);
    expect(isOperatorHomeOfflineAnswer({ ...offline, eligible: ['remote-1', 42] })).toBe(false);
  });
});

describe('readOperatorBearerToken', () => {
  const suffix = 'aB0_-'.repeat(8) + 'Xy9';

  it.each([
    ['Bearer', 'dco_'],
    ['bearer', 'dco_'],
    ['BEARER', 'dco_'],
    ['Bearer', 'DCO_'],
  ])('preserves the token case for %s %s', (scheme, prefix) => {
    const token = `${prefix}${suffix}`;
    expect(readOperatorBearerToken(`${scheme} ${token}`)).toBe(token);
  });

  it.each([
    [`Bearer dco_${suffix.slice(1)}`],
    [`Bearer dco_${suffix}A`],
    [`Bearer dcl_${suffix}`],
    [`Bearer  dco_${suffix}`],
    [`dco_${suffix}`],
    [null],
    [undefined],
  ])('rejects invalid authorization %s', (authorization) => {
    expect(readOperatorBearerToken(authorization)).toBeNull();
  });
});

// Testing the public shared exports directly catches missing exports and wire validation
// regressions in one unit suite without starting either tunnel endpoint.
describe('operator link protocol', () => {
  const linkId = `dcl_${'Aa0-'.repeat(10)}_Z0`;
  const linkHash = 'ab0123456789cdef'.repeat(4);
  const announce = {
    publicEnabled: true,
    linkHash,
    tokenSha256: 'b'.repeat(64),
    version: linkHash,
  };
  const attest: OperatorLinkAttest = { v: 1, ...announce };
  const ready: OperatorLinkReady = { v: 1, accepted: true };
  const control = {
    type: TUNNEL_CONTROL_FRAME_TYPE,
    v: TUNNEL_CONTROL_FRAME_VERSION,
    id: 'operator-link-1',
  } as const;
  const set: TunnelOperatorLinkSetFrame = { ...control, ctrl: 'operator_link_set', ...announce };
  const result: TunnelOperatorLinkResultFrame = {
    ...control,
    ctrl: 'operator_link_result',
    accepted: false,
  };
  const stoppedAt = '2026-12-09T14:00:00.123Z';
  const stopped: TunnelOperatorLinkStoppedFrame = {
    ...control,
    ctrl: 'operator_link_stopped',
    stoppedAt,
  };
  const call = {
    type: TUNNEL_OPERATOR_FRAME_TYPE,
    v: TUNNEL_OPERATOR_FRAME_VERSION,
    id: 'operator-call-1',
  } as const;
  const request: TunnelOperatorRequestFrame = {
    ...call,
    linkHash,
    clientIp: '192.0.2.1',
    headers: { 'content-type': 'application/json' },
    body: { jsonrpc: '2.0', method: 'tools/list', id: 1 },
  };
  const answer: TunnelOperatorAnswerFrame = {
    ...call,
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: '{}',
  };

  // Parse the wire objects here so both peers enforce the same closed frame shape.
  it('only recognizes the exact progress capability in attest and ready', () => {
    expect(isOperatorProgressCapability(OPERATOR_PROGRESS_CAPABILITY)).toBe(true);
    for (const value of [undefined, true, { v: 1 }, { v: 2, fallback: true }]) {
      expect(isOperatorProgressCapability(value)).toBe(false);
    }
  });

  const progress = {
    type: 'operator_progress',
    v: 1,
    id: call.id,
    clientIp: request.clientIp,
    headers: { ...request.headers, accept: 'application/json' },
    body: request.body,
  };
  it('keeps progress separate from token requests and reuses operator answers', () => {
    expect(isTunnelOperatorProgressRequestFrame(progress)).toBe(true);
    expect(isTunnelOperatorRequestFrame(progress)).toBe(false);
    expect(isTunnelOperatorProgressRequestFrame(request)).toBe(false);
    expect(isTunnelOperatorAnswerFrame(answer)).toBe(true);
  });

  it.each([
    { v: 2 },
    { id: '' },
    { clientIp: null },
    { clientIp: 'unknown' },
    { body: undefined },
    { body: [] },
    { linkHash },
    { tokenChecked: true },
    { fallback: { tokenChecked: true } },
    { target: {} },
    { status: 200 },
    ...['authorization', 'Authorization', 'cookie', 'x-forwarded-for', 'mcp-secret'].map((key) => ({
      headers: { ...progress.headers, [key]: 'unexpected' },
    })),
    { headers: { ...progress.headers, accept: 'value\r\nInjected: value' } },
  ])('refuses an unexpected progress frame variant %j', (patch) => {
    expect(isTunnelOperatorProgressRequestFrame({ ...progress, ...patch })).toBe(false);
  });

  it('exports the wire and relay constants', () => {
    expect(TUNNEL_OPERATOR_FRAME_TYPE).toBe('operator');
    expect(TUNNEL_OPERATOR_FRAME_VERSION).toBe(1);
    expect(OPERATOR_RELAY_TIMEOUT_MS).toBe(60_000);
    expect(OPERATOR_INFLIGHT_CAP).toBe(8);
  });

  it('requires an exact link ID and lowercase hex hash format', () => {
    expect(OPERATOR_LINK_ID_PATTERN.test(linkId)).toBe(true);
    expect(isOperatorLinkId(linkId)).toBe(true);
    expect(isOperatorLinkHash(linkHash)).toBe(true);
    for (const invalid of [
      undefined,
      1,
      linkId.slice(1),
      linkId.slice(0, -1),
      `${linkId}=`,
      `${linkId}\n`,
    ]) {
      expect(isOperatorLinkId(invalid)).toBe(false);
    }
    for (const invalid of [
      undefined,
      1,
      linkHash.slice(1),
      linkHash.toUpperCase(),
      `z${linkHash.slice(1)}`,
      `${linkHash}\n`,
    ]) {
      expect(isOperatorLinkHash(invalid)).toBe(false);
    }
  });

  it.each([
    {
      name: 'attest',
      value: attest,
      guard: isOperatorLinkAttest,
      invalidFields: { linkHash: true },
    },
    {
      name: 'ready',
      value: ready,
      guard: isOperatorLinkReady,
      invalidFields: { accepted: 'true' },
    },
    {
      name: 'link set',
      value: set,
      guard: isTunnelOperatorLinkSetFrame,
      invalidFields: { linkHash: 1, id: 1, type: 'operator', ctrl: 'operator_link_result' },
    },
    {
      name: 'link result',
      value: result,
      guard: isTunnelOperatorLinkResultFrame,
      invalidFields: { accepted: 0, id: 1, type: 'operator', ctrl: 'operator_link_set' },
    },
    {
      name: 'link stopped',
      value: stopped,
      guard: isTunnelOperatorLinkStoppedFrame,
      invalidFields: { id: '', type: 'operator', ctrl: 'operator_link_result' },
    },
    {
      name: 'request',
      value: request,
      guard: isTunnelOperatorRequestFrame,
      invalidFields: {
        linkHash: null,
        id: 1,
        type: 'ctrl',
        clientIp: 1,
        headers: { accept: ['application/json'] },
      },
    },
    {
      name: 'answer',
      value: answer,
      guard: isTunnelOperatorAnswerFrame,
      invalidFields: { status: '200', id: 1, type: 'ctrl', headers: [], body: {} },
    },
  ])('validates the $name shape and version', ({ value, guard, invalidFields }) => {
    expect(guard(value)).toBe(true);
    expect(guard({ ...value, v: 2 })).toBe(false);
    expect(guard({ ...value, v: '1' })).toBe(false);

    const entries = Object.entries(value);
    for (const [field] of entries) {
      expect(guard(Object.fromEntries(entries.filter(([key]) => key !== field)))).toBe(false);
    }
    for (const [field, invalid] of Object.entries(invalidFields)) {
      expect(guard({ ...value, [field]: invalid })).toBe(false);
    }
  });

  it('uses the hash format for attest, link set and requests', () => {
    expect(isOperatorLinkAttest({ ...attest, linkHash: linkId })).toBe(false);
    expect(isTunnelOperatorLinkSetFrame({ ...set, linkHash: linkId })).toBe(false);
    expect(isTunnelOperatorRequestFrame({ ...request, linkHash: linkId })).toBe(false);
  });

  it.each([
    { name: 'attest', value: attest, guard: isOperatorLinkAttest },
    { name: 'link set', value: set, guard: isTunnelOperatorLinkSetFrame },
  ])('validates credentials and the public flag on $name', ({ value, guard }) => {
    const fields = {
      version: linkHash,
      tokenSha256: 'b'.repeat(64),
    };
    expect(guard({ ...value, ...fields })).toBe(true);
    const invalidValues = {
      version: [null, undefined, 1, linkHash.slice(1), linkHash.toUpperCase()],
      tokenSha256: [undefined, 1, 'z'.repeat(64)],
      publicEnabled: [undefined, false, 'true'],
    };
    for (const [field, values] of Object.entries(invalidValues)) {
      for (const invalid of values) {
        expect(guard({ ...value, ...fields, [field]: invalid }), field).toBe(false);
      }
    }
  });

  it.each([
    { name: 'attest', value: attest, guard: isOperatorLinkAttest },
    { name: 'link set', value: set, guard: isTunnelOperatorLinkSetFrame },
  ])('validates the home member bindings on $name', ({ value, guard }) => {
    const makeMember = (index: number) => ({
      remoteId: `vm-${index}`,
      name: 'a'.repeat(128),
      instanceId: `ad001234-0000-4000-8000-${index.toString(16).padStart(12, '0')}`,
    });
    const member = makeMember(1);
    const home = { ...value, version: linkHash, tokenSha256: 'b'.repeat(64) };
    expect(guard(value)).toBe(true);
    expect(guard({ ...value, version: linkHash })).toBe(true);
    expect(guard({ ...home, members: [] })).toBe(true);
    expect(guard({ ...home, members: [{ ...member, name: '' }] })).toBe(true);
    const maxMembers = Array.from({ length: 64 }, (_, index) => makeMember(index));
    expect(guard({ ...home, members: maxMembers })).toBe(true);

    for (const members of [
      null,
      undefined,
      {},
      [null],
      [{ ...member, remoteId: '' }],
      [{ ...member, remoteId: 1 }],
      [{ ...member, name: null }],
      [{ ...member, name: 'a'.repeat(129) }],
      [{ ...member, instanceId: 1 }],
      [{ ...member, instanceId: 'invalid' }],
      [{ ...member, instanceId: member.instanceId.toUpperCase() }],
      [member, { ...makeMember(2), remoteId: member.remoteId }],
      [member, { ...makeMember(2), instanceId: member.instanceId }],
      [...maxMembers, makeMember(64)],
    ]) {
      expect(guard({ ...home, members })).toBe(false);
    }

    const kid = '0123456789abcdef'.repeat(2);
    for (const helperKids of [[], [kid], [kid, 'f'.repeat(32)]])
      expect(guard({ ...home, helperKids })).toBe(true);
    for (const helperKids of [null, undefined, kid, [1], [''], [kid.toUpperCase()], [`${kid}0`]])
      expect(guard({ ...home, helperKids })).toBe(false);

    expect(guard({ ...value, version: linkHash, remoteId: member.remoteId })).toBe(false);
    expect(guard({ ...value, version: linkHash, name: member.name })).toBe(false);
  });

  it.each(['fallback', 'sealed'])(
    'accepts only true as an advertised %s capability',
    (capability) => {
      expect(isOperatorLinkReady(ready)).toBe(true);
      expect(isOperatorLinkReady({ ...ready, [capability]: true })).toBe(true);
      for (const value of [false, null, undefined, 1, 'true', {}]) {
        expect(isOperatorLinkReady({ ...ready, [capability]: value })).toBe(false);
      }
    },
  );

  // The shared guards validate timestamps at the wire boundary, so raw frames
  // exercise the same validation here as they do in either app.
  it.each([
    { name: 'attest', value: attest, guard: isOperatorLinkAttest, field: 'resume' },
    { name: 'link set', value: set, guard: isTunnelOperatorLinkSetFrame, field: 'resume' },
    { name: 'ready', value: ready, guard: isOperatorLinkReady, field: 'stoppedAt' },
    {
      name: 'link result',
      value: result,
      guard: isTunnelOperatorLinkResultFrame,
      field: 'stoppedAt',
    },
    {
      name: 'link stopped',
      value: stopped,
      guard: isTunnelOperatorLinkStoppedFrame,
      field: 'stoppedAt',
    },
  ])('validates the $field timestamp on $name', ({ value, guard, field }) => {
    expect(guard({ ...value, [field]: stoppedAt })).toBe(true);
    expect(guard({ ...value, [field]: '2026-12-09T15:00:00.123+01:00' })).toBe(true);
    for (const invalid of [
      undefined,
      null,
      42,
      '2026-12-09',
      '2026-12-09T14:00:00',
      '2026-02-30T14:00:00Z',
      '2026-12-09T14:00:00+99:99',
    ]) {
      expect(guard({ ...value, [field]: invalid })).toBe(false);
    }
  });

  // Clients dispatch by these shared operation guards. Calling them directly
  // verifies the stop frame cannot enter an older control handler.
  it('recognizes the stop notification without matching any older control operation', () => {
    expect(isTunnelControlFrame(stopped)).toBe(true);
    expect(isTunnelLivenessQueryFrame(stopped)).toBe(false);
    expect(isTunnelLivenessResultFrame(stopped)).toBe(false);
    expect(isTunnelWorkspaceModeCommandFrame(stopped)).toBe(false);
    expect(isTunnelWorkspaceModeResultFrame(stopped)).toBe(false);
    expect(isTunnelOperatorLinkSetFrame(stopped)).toBe(false);
    expect(isTunnelOperatorLinkResultFrame(stopped)).toBe(false);
    expect(isTunnelOperatorLinkStatusQueryFrame(stopped)).toBe(false);
    expect(isTunnelOperatorLinkStatusResultFrame(stopped)).toBe(false);
  });

  it('recognizes a member status query by its operation and correlation ID', () => {
    const query: TunnelOperatorLinkStatusQueryFrame = {
      ...control,
      ctrl: 'operator_link_status_query',
    };
    expect(isTunnelControlFrame(query)).toBe(true);
    expect(isTunnelOperatorLinkStatusQueryFrame(query)).toBe(true);
    expect(isTunnelOperatorLinkStatusQueryFrame({ ...query, ctrl: 'sse_liveness_query' })).toBe(
      false,
    );
    expect(
      isTunnelOperatorLinkStatusQueryFrame({ type: query.type, v: query.v, ctrl: query.ctrl }),
    ).toBe(false);
  });

  it('validates the members in a correlated status result', () => {
    const status: TunnelOperatorLinkStatusResultFrame = {
      ...control,
      ctrl: 'operator_link_status_result',
      members: [
        { remoteId: 'vm-1', eligible: true },
        { remoteId: 'vm-2', eligible: false },
      ],
    };
    expect(isTunnelControlFrame(status)).toBe(true);
    expect(isTunnelOperatorLinkStatusResultFrame(status)).toBe(true);
    expect(isTunnelOperatorLinkStatusResultFrame({ ...status, members: [] })).toBe(true);
    expect(
      isTunnelOperatorLinkStatusResultFrame({ ...status, ctrl: 'operator_link_status_query' }),
    ).toBe(false);
    expect(
      isTunnelOperatorLinkStatusResultFrame({
        type: status.type,
        v: status.v,
        ctrl: status.ctrl,
        members: status.members,
      }),
    ).toBe(false);
    for (const members of [
      null,
      undefined,
      {},
      [{ remoteId: 1, eligible: true }],
      [{ remoteId: '', eligible: false }],
      [{ remoteId: 'vm-1', eligible: 'true' }],
      [{ remoteId: 'vm-1' }],
      [null],
    ]) {
      expect(isTunnelOperatorLinkStatusResultFrame({ ...status, members })).toBe(false);
    }
  });

  it.each([
    { name: 'ready', value: ready, guard: isOperatorLinkReady },
    { name: 'link result', value: result, guard: isTunnelOperatorLinkResultFrame },
  ])('validates optional acceptedVersion on $name', ({ value, guard }) => {
    expect(guard({ ...value, acceptedVersion: linkHash })).toBe(true);
    expect(guard({ ...value, acceptedVersion: null })).toBe(true);
    expect(guard({ ...value, acceptedVersion: true })).toBe(false);
    expect(guard({ ...value, acceptedVersion: undefined })).toBe(false);
  });

  it('validates the optional fallback envelope and each peer', () => {
    const fallback = {
      version: linkHash,
      tokenChecked: true,
      peers: [{ remoteId: 'vm-1', name: 'VM 1' }],
    } as const;
    expect(isTunnelOperatorRequestFrame({ ...request, fallback })).toBe(true);
    expect(
      isTunnelOperatorRequestFrame({ ...request, fallback: { ...fallback, peerListOnly: true } }),
    ).toBe(true);
    for (const invalid of [
      null,
      undefined,
      [],
      { ...fallback, version: 1 },
      { ...fallback, tokenChecked: false },
      { ...fallback, peerListOnly: false },
      { ...fallback, peerListOnly: 'true' },
      { ...fallback, peerListOnly: null },
      { ...fallback, peerListOnly: undefined },
      { ...fallback, peers: {} },
      { ...fallback, peers: [{ remoteId: 'vm-1' }] },
      { ...fallback, peers: [{ name: 'VM 1' }] },
      { ...fallback, peers: [...fallback.peers, { remoteId: 1, name: 'VM 2' }] },
      { ...fallback, peers: [{ remoteId: 'vm-1', name: 1 }] },
      { ...fallback, peers: [null] },
    ]) {
      expect(isTunnelOperatorRequestFrame({ ...request, fallback: invalid })).toBe(false);
    }
  });

  it('formats a result ID and reads the owner before the first separator', () => {
    const remoteId = 'ada87043-b63b-441c-a5fb-7f6cc0e2740b';
    const id = '160b70ed-b951-4730-9db0-79219554ee6c';
    const formatted = formatOperatorResultId(remoteId, id);
    expect(formatted).toBe(`${remoteId}:${id}`);
    expect(readOperatorResultOwner(formatted)).toBe(remoteId);
    expect(readOperatorResultOwner(`${formatted}:extra`)).toBe(remoteId);
    expect(readOperatorResultOwner(id)).toBeUndefined();
  });

  it('reads the remote ID and result owner independently from tools/call', () => {
    const callBody = (args: unknown) => ({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { arguments: args },
    });
    const target = { remoteId: 'vm-1' };
    const resultId = 'vm-2:result-id';
    expect(readOperatorCallTarget(callBody({ target, resultId }))).toEqual({
      remoteId: 'vm-1',
      resultOwner: 'vm-2',
    });
    expect(readOperatorCallTarget(callBody({ resultId }))).toEqual({ resultOwner: 'vm-2' });
    expect(readOperatorCallTarget(callBody({ target, resultId: 'local' }))).toEqual({
      remoteId: 'vm-1',
    });
    expect(readOperatorCallTarget(callBody({ target: { projectId: 'project-1' } }))).toEqual({});
    for (const malformedTarget of [
      'vm-1',
      [],
      null,
      { remoteId: 1 },
      { projectId: '' },
      { remoteId: 'vm-1', unexpected: true },
    ]) {
      expect(readOperatorCallTarget(callBody({ target: malformedTarget, resultId }))).toEqual({
        malformedTarget: true,
        resultOwner: 'vm-2',
      });
      expect(readOperatorCallTarget(callBody({ target: malformedTarget }))).toEqual({
        malformedTarget: true,
      });
    }
    for (const invalid of [
      { ...callBody({ target, resultId }), method: 'tools/list' },
      { ...callBody({ target, resultId }), jsonrpc: '1.0' },
      [callBody({ target, resultId })],
      null,
      callBody(null),
      {
        get jsonrpc() {
          throw new Error('unreadable');
        },
      },
    ]) {
      expect(readOperatorCallTarget(invalid)).toEqual({});
    }
  });

  it('reads the tool name regardless of whether a call carries usable arguments', () => {
    const name = 'devchain_operations_read';
    const body = { jsonrpc: '2.0', method: 'tools/call', params: { name } };
    expect(readOperatorCallTarget(body)).toEqual({ toolName: name });
    expect(
      readOperatorCallTarget({
        ...body,
        params: {
          name,
          arguments: { target: { remoteId: 'vm-1' }, resultId: 'vm-2:result-id' },
        },
      }),
    ).toEqual({ toolName: name, remoteId: 'vm-1', resultOwner: 'vm-2' });
    expect(
      readOperatorCallTarget({ ...body, params: { name, arguments: { target: [] } } }),
    ).toEqual({ toolName: name, malformedTarget: true });
    for (const nonCall of [{ ...body, method: 'tools/list' }, [body], null]) {
      expect(readOperatorCallTarget(nonCall)).toEqual({});
    }
  });

  it('identifies only the three tools that run an operation', () => {
    expect(OPERATOR_CALL_TOOL_NAMES).toEqual([
      'devchain_operations_read',
      'devchain_operations_write',
      'devchain_operations_destroy',
    ]);
    for (const name of OPERATOR_CALL_TOOL_NAMES) expect(isOperatorCallTool(name)).toBe(true);
    expect(isOperatorCallTool('devchain_operations_find')).toBe(false);
    expect(isOperatorCallTool('devchain_operations_describe')).toBe(false);
    expect(isOperatorCallTool(undefined)).toBe(false);
  });

  it('redacts every argument and extra field from a peer-list-only call body', () => {
    const marker = 'private-call-marker';
    const name = 'devchain_operations_write';
    const body = {
      jsonrpc: '2.0',
      id: 17,
      method: 'tools/call',
      params: {
        name,
        arguments: {
          operation: marker,
          target: { remoteId: marker },
          params: { projectId: marker },
          query: { filter: marker },
          body: { payload: marker },
          headers: { authorization: marker },
          resultId: marker,
        },
        extra: marker,
      },
      extra: marker,
    };
    const redacted = redactOperatorCall(body);
    expect(redacted).toStrictEqual({
      jsonrpc: '2.0',
      id: 17,
      method: 'tools/call',
      params: { name },
    });
    expect(JSON.stringify(redacted)).not.toContain(marker);
    for (const invalid of [
      [body],
      { ...body, method: 'tools/list' },
      { ...body, id: body.params.arguments },
      { ...body, params: { name: body.params.arguments } },
      { ...body, id: undefined },
      null,
    ]) {
      expect(redactOperatorCall(invalid)).toBeNull();
    }
  });

  it('builds the public URL parts with an encoded link ID', () => {
    expect(OPERATOR_LINK_PATH_PREFIX).toBe('/v1/operator-links/');
    expect(operatorLinkPathSuffix('link?#')).toBe('/link%3F%23/mcp');
  });

  it('supports nullable fields and dispatches control frames by operation', () => {
    const tokenOff = { publicEnabled: true, linkHash: null, tokenSha256: null };
    expect(isOperatorLinkAttest({ ...attest, ...tokenOff })).toBe(true);
    expect(isTunnelControlFrame(set)).toBe(true);
    expect(isTunnelControlFrame(result)).toBe(true);
    expect(isTunnelOperatorLinkSetFrame({ ...set, ...tokenOff })).toBe(true);
    expect(isTunnelOperatorRequestFrame({ ...request, clientIp: null, body: null })).toBe(true);
    expect(isTunnelOperatorAnswerFrame({ ...answer, body: null })).toBe(true);
    expect(isTunnelOperatorRequestFrame(answer)).toBe(false);
    expect(isTunnelOperatorAnswerFrame(request)).toBe(false);
  });

  it('applies the request and answer header rules case-insensitively', () => {
    expect(OPERATOR_FORWARDED_REQUEST_HEADERS).toEqual(['authorization', 'accept', 'content-type']);
    for (const name of ['Authorization', 'Accept', 'Content-Type', 'MCP-Protocol-Version']) {
      expect(isOperatorForwardedRequestHeader(name)).toBe(true);
    }
    for (const name of ['Content-Type', 'WWW-Authenticate', 'MCP-Protocol-Version']) {
      expect(isOperatorForwardedAnswerHeader(name)).toBe(true);
    }
    for (const name of ['cookie', 'origin', 'host', 'set-cookie', 'x-mcp-protocol-version']) {
      expect(isOperatorForwardedRequestHeader(name)).toBe(false);
      expect(isOperatorForwardedAnswerHeader(name)).toBe(false);
    }
    expect(isOperatorForwardedRequestHeader('www-authenticate')).toBe(false);
    expect(isOperatorForwardedAnswerHeader('authorization')).toBe(false);
    expect(isOperatorForwardedAnswerHeader('accept')).toBe(false);
  });
});

import {
  TUNNEL_VIEWPORT_FRAME_TYPE,
  TUNNEL_VIEWPORT_FRAME_VERSION,
  MOBILE_VIEWPORT_SSE_EVENT,
  MOBILE_VIEWPORT_SSE_PATH_TEMPLATE,
  mobileViewportSsePath,
  isTunnelViewportFrame,
  isViewportBody,
  isViewportCursor,
  isMobileViewportSseEvent,
  type TunnelViewportFrame,
  type ViewportBody,
} from './tunnel-protocol';

const fullBody: ViewportBody = {
  kind: 'full',
  screen: {
    lines: ['[31mhello[0m', 'world'],
    cursor: { x: 5, y: 1 },
    cols: 80,
    rows: 24,
  },
};

const diffBody: ViewportBody = {
  kind: 'diff',
  changedLines: [{ row: 1, text: '[32mworld![0m' }],
};

function validViewportFrame(overrides: Partial<TunnelViewportFrame> = {}): unknown {
  return {
    type: TUNNEL_VIEWPORT_FRAME_TYPE,
    v: TUNNEL_VIEWPORT_FRAME_VERSION,
    subscriptionId: 'sub-1',
    sessionId: 'sess-1',
    seq: 0,
    body: fullBody,
    ...overrides,
  };
}

describe('tunnel viewport frame', () => {
  it('exposes the viewport frame constants and is a distinct lane from push/ctrl', () => {
    expect(TUNNEL_VIEWPORT_FRAME_TYPE).toBe('viewport');
    expect(TUNNEL_VIEWPORT_FRAME_VERSION).toBe(1);
    expect(TUNNEL_VIEWPORT_FRAME_TYPE).not.toBe(TUNNEL_PUSH_FRAME_TYPE);
  });

  it('accepts a well-formed full-screen frame', () => {
    expect(isTunnelViewportFrame(validViewportFrame())).toBe(true);
  });

  it('accepts a well-formed diff frame (optional cursor/cols/rows absent)', () => {
    expect(isTunnelViewportFrame(validViewportFrame({ seq: 7, body: diffBody }))).toBe(true);
  });

  it('accepts a diff frame carrying optional cursor/cols/rows', () => {
    const body: ViewportBody = {
      kind: 'diff',
      changedLines: [{ row: 0, text: 'x' }],
      cursor: { x: 1, y: 0 },
      cols: 80,
      rows: 24,
    };
    expect(isTunnelViewportFrame(validViewportFrame({ body }))).toBe(true);
  });

  it('rejects wrong type or schema version', () => {
    expect(isTunnelViewportFrame(validViewportFrame({ type: 'push' as never }))).toBe(false);
    expect(isTunnelViewportFrame(validViewportFrame({ v: 2 as never }))).toBe(false);
  });

  it('rejects missing/empty subscriptionId or sessionId', () => {
    expect(isTunnelViewportFrame(validViewportFrame({ subscriptionId: '' }))).toBe(false);
    expect(isTunnelViewportFrame(validViewportFrame({ sessionId: '' }))).toBe(false);
  });

  it('rejects a non-monotonic-shaped seq (negative, fractional, non-number)', () => {
    expect(isTunnelViewportFrame(validViewportFrame({ seq: -1 }))).toBe(false);
    expect(isTunnelViewportFrame(validViewportFrame({ seq: 1.5 }))).toBe(false);
    expect(isTunnelViewportFrame(validViewportFrame({ seq: '0' as never }))).toBe(false);
  });

  it('rejects a malformed body', () => {
    expect(isTunnelViewportFrame(validViewportFrame({ body: { kind: 'bogus' } as never }))).toBe(
      false,
    );
    expect(isTunnelViewportFrame(validViewportFrame({ body: undefined as never }))).toBe(false);
  });

  it('rejects primitives and null safely', () => {
    expect(isTunnelViewportFrame(null)).toBe(false);
    expect(isTunnelViewportFrame('viewport')).toBe(false);
    expect(isTunnelViewportFrame(42)).toBe(false);
  });

  it('is NOT a push topic (separate lane — never on the firehose allowlist)', () => {
    expect(isAllowlistedTunnelPushTopic('viewport', 'full')).toBe(false);
    expect(isAllowlistedTunnelPushTopic(TUNNEL_VIEWPORT_FRAME_TYPE, 'diff')).toBe(false);
  });
});

describe('isViewportBody', () => {
  it('accepts full and diff bodies', () => {
    expect(isViewportBody(fullBody)).toBe(true);
    expect(isViewportBody(diffBody)).toBe(true);
  });

  it('rejects a full body with a non-string line or missing geometry', () => {
    expect(
      isViewportBody({
        kind: 'full',
        screen: { lines: [1], cursor: { x: 0, y: 0 }, cols: 80, rows: 24 },
      }),
    ).toBe(false);
    expect(
      isViewportBody({ kind: 'full', screen: { lines: [], cursor: { x: 0, y: 0 }, rows: 24 } }),
    ).toBe(false);
  });

  it('rejects a diff body with malformed changedLines', () => {
    expect(isViewportBody({ kind: 'diff', changedLines: [{ row: '0', text: 'x' }] })).toBe(false);
    expect(isViewportBody({ kind: 'diff', changedLines: [{ row: 0 }] })).toBe(false);
    expect(isViewportBody({ kind: 'diff' })).toBe(false);
  });

  it('rejects unknown kinds, primitives, and null', () => {
    expect(isViewportBody({ kind: 'full-screen' })).toBe(false);
    expect(isViewportBody(null)).toBe(false);
    expect(isViewportBody('full')).toBe(false);
  });

  it('accepts an enc-full body carrying a well-formed E2eeEnvelope (shape only)', () => {
    expect(
      isViewportBody({
        kind: 'enc-full',
        enc: { v: 1, kid: 'pc-kid', alg: 'XC20P', nonce: 'bm9uY2U=', ct: 'Y2lwaGVy' },
      }),
    ).toBe(true);
  });

  it('rejects an enc-full body whose envelope is malformed or missing', () => {
    // Missing ct.
    expect(
      isViewportBody({ kind: 'enc-full', enc: { v: 1, kid: 'k', alg: 'XC20P', nonce: 'n' } }),
    ).toBe(false);
    // Empty kid.
    expect(
      isViewportBody({
        kind: 'enc-full',
        enc: { v: 1, kid: '', alg: 'XC20P', nonce: 'n', ct: 'c' },
      }),
    ).toBe(false);
    // No envelope at all.
    expect(isViewportBody({ kind: 'enc-full' })).toBe(false);
  });
});

describe('isViewportCursor', () => {
  it('accepts numeric x/y and rejects everything else', () => {
    expect(isViewportCursor({ x: 0, y: 0 })).toBe(true);
    expect(isViewportCursor({ x: 0 })).toBe(false);
    expect(isViewportCursor({ x: '0', y: 0 })).toBe(false);
    expect(isViewportCursor(null)).toBe(false);
  });
});

describe('mobile viewport SSE contract', () => {
  it('exposes the SSE event name and route template', () => {
    expect(MOBILE_VIEWPORT_SSE_EVENT).toBe('viewport');
    expect(MOBILE_VIEWPORT_SSE_PATH_TEMPLATE).toBe(
      '/v1/instances/:instanceId/sessions/:sessionId/viewport',
    );
  });

  it('builds a session-scoped path with URL-encoded segments', () => {
    expect(mobileViewportSsePath('i-1', 's-1')).toBe('/v1/instances/i-1/sessions/s-1/viewport');
    expect(mobileViewportSsePath('a/b', 'c d')).toBe('/v1/instances/a%2Fb/sessions/c%20d/viewport');
  });

  it('accepts a well-formed SSE event (full and diff)', () => {
    expect(
      isMobileViewportSseEvent({
        subscriptionId: 'sub-1',
        sessionId: 's-1',
        seq: 0,
        body: fullBody,
      }),
    ).toBe(true);
    expect(
      isMobileViewportSseEvent({
        subscriptionId: 'sub-1',
        sessionId: 's-1',
        seq: 3,
        body: diffBody,
      }),
    ).toBe(true);
  });

  it('rejects malformed SSE events', () => {
    expect(
      isMobileViewportSseEvent({ subscriptionId: 'sub-1', sessionId: '', seq: 0, body: fullBody }),
    ).toBe(false);
    expect(isMobileViewportSseEvent({ sessionId: 's-1', seq: 0, body: fullBody })).toBe(false);
    expect(
      isMobileViewportSseEvent({ subscriptionId: '', sessionId: 's-1', seq: 0, body: fullBody }),
    ).toBe(false);
    expect(
      isMobileViewportSseEvent({
        subscriptionId: 'sub-1',
        sessionId: 's-1',
        seq: -1,
        body: fullBody,
      }),
    ).toBe(false);
    expect(
      isMobileViewportSseEvent({
        subscriptionId: 'sub-1',
        sessionId: 's-1',
        seq: 0,
        body: { kind: 'bogus' },
      }),
    ).toBe(false);
    expect(isMobileViewportSseEvent(null)).toBe(false);
  });
});

// Raw wire objects catch fields that a bridge or peer must refuse instead of silently ignoring.
describe('typed progress peer reads', () => {
  const request = {
    type: 'operator_progress_read',
    v: 2,
    id: 'eaa1cd59-a00a-469b-91b5-b39f968c11f0',
    clientIp: '192.0.2.3',
    expiresAt: 1700000000000,
    revision: 'a'.repeat(64),
    baseVersion: 'b'.repeat(64),
    homeInstanceId: 'c367e143-abaf-4b13-bd33-fbc65649a0e3',
    instanceId: '95f48d4e-4098-4f3d-b4f3-669e3175cde6',
    remoteId: '38c90d02-679c-487c-9e40-ea660f13bf45',
    digest: 'e'.repeat(64),
    op: 'vm-counts',
    projectIds: ['one', 'two'],
  };
  it.each([
    { v: 1 },
    { clientIp: 'invalid' },
    { revision: undefined },
    { expiresAt: undefined },
    { tokenChecked: true },
    { authorization: 'test' },
    { target: {} },
    { operation: 'projects.list-progress' },
    { workspaceId: 'workspace' },
    { projectIds: [] },
    { projectIds: ['one', 'one'] },
    { projectIds: Array.from({ length: 101 }, (_, i) => String(i)) },
    { op: 'vm-total' },
    { op: 'vm-page', projectIds: undefined, limit: 0, offset: 0 },
  ])('refuses an invalid or mixed request %j', (extra) => {
    expect(ProgressReadSchema.safeParse({ ...request, ...extra }).success).toBe(false);
  });
  it.each(['home-page', 'vm-total', 'vm-page'])(
    'requires a lowercase roster digest on %s',
    (op) => {
      const result = {
        op,
        total: 0,
        ...(op === 'vm-total' ? {} : { asOf: '2026-01-01T00:00:00.000Z', items: [] }),
      };
      const answer = { type: 'operator_progress_answer', v: 2, id: request.id, result };
      expect(ProgressAnswerSchema.safeParse(answer).success).toBe(false);
      for (const roster of ['a'.repeat(63), 'F'.repeat(64), 'x'.repeat(64), 'a'.repeat(65)]) {
        expect(
          ProgressAnswerSchema.safeParse({ ...answer, result: { ...result, roster } }).success,
        ).toBe(false);
      }
      expect(
        ProgressAnswerSchema.safeParse({
          ...answer,
          result: { ...result, roster: 'a'.repeat(64) },
        }).success,
      ).toBe(true);
    },
  );
  it('only correlates the requested IDs and rejects private response fields', () => {
    const read = ProgressReadSchema.parse(request);
    const item = { projectId: 'two', waitingQuestions: 0 };
    const result = { op: read.op, asOf: '2026-01-01T00:00:00.000Z', items: [item] };
    const answer = ProgressAnswerSchema.parse({
      type: 'operator_progress_answer',
      v: 2,
      id: read.id,
      result,
    });
    expect(matchesProgressRead(read, answer)).toBe(true);
    for (const items of [
      [item, item],
      [{ ...item, name: 'private' }],
      [{ ...item, waitingQuestions: null }],
    ]) {
      expect(
        ProgressAnswerSchema.safeParse({ ...answer, result: { ...result, items } }).success,
      ).toBe(false);
    }
    const unrelated = ProgressAnswerSchema.parse({
      ...answer,
      result: { ...result, items: [{ ...item, projectId: 'other' }] },
    });
    expect(matchesProgressRead(read, unrelated)).toBe(false);
  });
});
