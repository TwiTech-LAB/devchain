// Tunnel wire protocol — single source of truth shared between the local-app
// (tunnel client) and the devchain-bridge (tunnel server).
//
// The bridge is compiled to CommonJS. On the former Node <22.12 floor it could not
// rely on synchronously `require()`-ing an ESM-only package, so a runtime import was
// unsafe; the supported Node >=24 floor no longer has that compatibility constraint.
// The bridge still consumes this module as **types only** (`import type … from
// '@devchain/shared'`, fully erased at emit), while the local-app and this package's
// tests use the runtime guards/consts. Keeping the *shape* defined exactly once here
// prevents the two sides from drifting.

// The bridge loads the built package, and every Jest config that compiles this source maps
// ESM `.js` specifiers to `.ts`. The runtime envelope shape check below is still inlined
// rather than importing `isE2eeEnvelope`.
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';
import { z } from 'zod';
import { OPERATOR_LINK_MEMBER_LIMIT, type OperatorLinkMember } from './operator-link-members.js';
export { OPERATOR_LINK_MEMBER_LIMIT, type OperatorLinkMember } from './operator-link-members.js';
import {
  OperatorPermissionPolicySchema,
  OperatorPermissionProofSchema,
  OperatorPermissionReceiptSchema,
  type OperatorPermissionPolicy,
  type OperatorPermissionProof,
  type OperatorPermissionReceipt,
} from './operator-permission-policy.js';
import type {
  OperatorProgressPolicy,
  OperatorProgressProof,
  OperatorProgressReceipt,
} from './operator-progress-policy.js';
import { isBase64UrlBytes } from './e2ee/base64.js';
import type { E2eeEnvelope } from './e2ee/envelope.js';
import { X25519_PUBLIC_KEY_BYTES } from './e2ee/keypair.js';

/**
 * Tunnel protocol versions negotiated during the attest handshake.
 * - `'1'` — JSON-RPC relay only (legacy; already deployed in the field).
 * - `'2'` — JSON-RPC relay **plus** server→client push frames.
 *
 * The bridge MUST keep accepting `'1'` during rollout so already-deployed v1
 * local-apps don't lose relay RPC. No lockstep deploy.
 */
export type TunnelProtocolVersion = '1' | '2';

/** Highest protocol version this contract describes (push-capable). */
export const TUNNEL_PROTOCOL_VERSION_PUSH: TunnelProtocolVersion = '2';

/** Every protocol version the bridge must continue to accept during rollout. */
export const SUPPORTED_TUNNEL_PROTOCOL_VERSIONS: readonly TunnelProtocolVersion[] = ['1', '2'];

/**
 * Discriminator for the server→client push frame. Distinct from JSON-RPC response
 * frames, which are correlated by a top-level `id`. A push frame NEVER carries an
 * RPC `id` and must never resolve/reject an inflight RPC entry.
 */
export const TUNNEL_PUSH_FRAME_TYPE = 'push';

/** Schema version of the push frame envelope (the inner `v` field). */
export const TUNNEL_PUSH_FRAME_VERSION = 2;

/**
 * Server→client push frame carried over the EXISTING tunnel WebSocket.
 *
 * The inner broadcast subtype is `eventType` (NOT `type`) on purpose: a second
 * `type` key would collide with the `type:'push'` frame discriminator and produce
 * an ambiguous/duplicate JSON key. The payload follows the projection contract in
 * the local-app `broadcast-registry`.
 *
 * `eventId` is **bridge-assigned**: the local-app sends a {@link TunnelPushEnvelope}
 * (no id), and the bridge stamps a monotonic id during SSE fan-out (sub-epic 4).
 */
export interface TunnelPushFrame<TPayload = unknown> {
  type: typeof TUNNEL_PUSH_FRAME_TYPE;
  v: typeof TUNNEL_PUSH_FRAME_VERSION;
  /** Fan-out topic, e.g. `session/<id>/transcript` (from the broadcast registry). */
  topic: string;
  /** Inner broadcast discriminator (the registry's `type`). */
  eventType: string;
  /** Bridge-assigned monotonic id; absent on the wire from the local-app. */
  eventId?: string | null;
  payload: TPayload;
}

/**
 * The frame the local-app puts on the wire — identical to {@link TunnelPushFrame}
 * but without `eventId`, which the bridge stamps on receipt.
 */
export type TunnelPushEnvelope<TPayload = unknown> = Omit<TunnelPushFrame<TPayload>, 'eventId'>;

/** Runtime check that a negotiated protocol version is one the bridge supports. */
export function isSupportedTunnelProtocolVersion(value: unknown): value is TunnelProtocolVersion {
  return value === '1' || value === '2';
}

/** True when `value` (v2 tunnels) is push-capable. */
export function isPushCapableTunnelProtocolVersion(value: unknown): value is '2' {
  return value === '2';
}

/**
 * Structural guard over untrusted, already-parsed JSON. Validates only the envelope
 * shape (not `eventId`, which the bridge assigns). Returns `false` — never throws —
 * for malformed frames so callers can drop them safely.
 */
export function isTunnelPushFrame(value: unknown): value is TunnelPushFrame {
  if (typeof value !== 'object' || value === null) return false;
  const frame = value as Record<string, unknown>;
  return (
    frame.type === TUNNEL_PUSH_FRAME_TYPE &&
    frame.v === TUNNEL_PUSH_FRAME_VERSION &&
    typeof frame.topic === 'string' &&
    frame.topic.length > 0 &&
    typeof frame.eventType === 'string' &&
    frame.eventType.length > 0 &&
    'payload' in frame
  );
}

/**
 * One topic↔eventType rule in the Phase-2 mobile-chat push allowlist.
 *
 * `segments` is the topic split on `/`, where the literal `:id` marks a variable
 * instance/session/agent id segment (any non-empty value matches). Membership is
 * therefore matched by segment SHAPE, never by raw string equality.
 */
export interface MobilePushTopicRule {
  readonly segments: readonly string[];
  readonly eventTypes: readonly string[];
}

/** Sentinel marking a variable id segment in a {@link MobilePushTopicRule}. */
export const MOBILE_PUSH_TOPIC_ID_SEGMENT = ':id';

/**
 * Canonical allowlist of the Phase-2 mobile-chat push topic↔eventType pairs the
 * bridge receiver accepts onto the per-instance SSE firehose.
 *
 * This MIRRORS the mobile-chat subset of the local-app `broadcast-registry` (the
 * producer / source of truth): `session.transcript.updated`, the two AskUserQuestion
 * hooks, `session.presence.changed`, `session.activity.changed`, plus the Phase-1 /
 * Task-3 additions `agent.created`/`agent.deleted` (RC4 — agent list add/remove). The
 * bridge cannot runtime-import this ESM-only
 * package, so it re-implements {@link isAllowlistedTunnelPushTopic} locally; a sync
 * test in the local-app drives the real registry through this allowlist so the two
 * cannot drift without turning a test red.
 */
export const MOBILE_PUSH_TOPIC_ALLOWLIST: readonly MobilePushTopicRule[] = [
  // session.transcript.updated → `session/<id>/transcript` + `updated`
  { segments: ['session', MOBILE_PUSH_TOPIC_ID_SEGMENT, 'transcript'], eventTypes: ['updated'] },
  // claude.hooks.ask_user_question.pending|resolved → `session/<id>` + `ask_user_question.*`;
  // session.activity.changed → `session/<id>` + `activity` (same topic shape, one more eventType).
  {
    segments: ['session', MOBILE_PUSH_TOPIC_ID_SEGMENT],
    eventTypes: ['ask_user_question.pending', 'ask_user_question.resolved', 'activity'],
  },
  // session.presence.changed → `agent/<id>` + `presence`
  { segments: ['agent', MOBILE_PUSH_TOPIC_ID_SEGMENT], eventTypes: ['presence'] },
  // agent.created/deleted (RC4) → `project/<id>/state` + `agent.created`/`agent.deleted`.
  // Drives the mobile chat-list live add/remove (catch-up = reload()).
  {
    segments: ['project', MOBILE_PUSH_TOPIC_ID_SEGMENT, 'state'],
    eventTypes: ['agent.created', 'agent.deleted'],
  },
  // vault.request.pending|resolved → `project/<id>/vault-requests`. Drives the phone's
  // pending Vault request sheet (catch-up = vault.listRequests).
  {
    segments: ['project', MOBILE_PUSH_TOPIC_ID_SEGMENT, 'vault-requests'],
    eventTypes: ['vault_request.pending', 'vault_request.resolved'],
  },
];

/**
 * True when `(topic, eventType)` is a recognized Phase-2 mobile-chat push pair.
 *
 * The bridge receiver MUST reject any `type:'push'` frame for which this returns
 * `false` BEFORE dispatching to the SSE fan-out, so a syntactically-valid but
 * unknown/forged topic can never ride the per-instance firehose. Never throws.
 */
export function isAllowlistedTunnelPushTopic(topic: unknown, eventType: unknown): boolean {
  if (typeof topic !== 'string' || typeof eventType !== 'string') return false;
  const seg = topic.split('/');
  for (const rule of MOBILE_PUSH_TOPIC_ALLOWLIST) {
    if (rule.segments.length !== seg.length) continue;
    const shapeMatches = rule.segments.every((tmpl, i) =>
      tmpl === MOBILE_PUSH_TOPIC_ID_SEGMENT ? seg[i].length > 0 : tmpl === seg[i],
    );
    if (shapeMatches) return rule.eventTypes.includes(eventType);
  }
  return false;
}

/**
 * Discriminator for a tunnel control frame. Control traffic shares the WebSocket
 * with RPC and push and includes exchanges and notifications between the local app and bridge.
 * Their `id` MUST stay isolated from the RPC inflight map on both sides
 * (route by `type:'ctrl'` BEFORE any `id`-based RPC correlation), mirroring how the
 * push frame is discriminated before the RPC `id` check.
 */
export const TUNNEL_CONTROL_FRAME_TYPE = 'ctrl';

/** Schema version of the control frame envelope. */
export const TUNNEL_CONTROL_FRAME_VERSION = 1;

/** Control operations understood by both ends. */
export type TunnelWorkspaceModeOperation = 'prepare' | 'commit' | 'abort';

export type TunnelControlOp =
  | 'sse_liveness_query'
  | 'sse_liveness_result'
  | 'workspace_mode_command'
  | 'workspace_mode_result'
  | 'operator_link_set'
  | 'operator_link_result'
  | 'operator_link_stopped'
  | 'operator_link_status_query'
  | 'operator_link_status_result';

/**
 * local-app→bridge: "is my mobile SSE stream live right now?" The bridge derives
 * `{userId,instanceId}` from the tunnel connection itself — no params needed beyond
 * the correlation `id`.
 */
export interface TunnelLivenessQueryFrame {
  type: typeof TUNNEL_CONTROL_FRAME_TYPE;
  v: typeof TUNNEL_CONTROL_FRAME_VERSION;
  ctrl: 'sse_liveness_query';
  /** Correlation id (local-app-generated) echoed back on the result. */
  id: string;
}

/**
 * bridge→local-app: the liveness answer for the querying tunnel's `{userId,instanceId}`,
 * computed from the SSE liveness map within the bridge's grace window.
 */
export interface TunnelLivenessResultFrame {
  type: typeof TUNNEL_CONTROL_FRAME_TYPE;
  v: typeof TUNNEL_CONTROL_FRAME_VERSION;
  ctrl: 'sse_liveness_result';
  id: string;
  /** True when a mobile SSE connection was seen within the bridge grace window. */
  live: boolean;
  /** Epoch-ms of the last SSE heartbeat/connect, or `null` if not currently live. */
  lastSeenAt: number | null;
}

/** Local App→bridge two-phase workspace-mode command. */
export interface TunnelWorkspaceModeCommandFrame {
  type: typeof TUNNEL_CONTROL_FRAME_TYPE;
  v: typeof TUNNEL_CONTROL_FRAME_VERSION;
  ctrl: 'workspace_mode_command';
  id: string;
  operation: TunnelWorkspaceModeOperation;
  multiWorkspaceMode: boolean;
}

/** Bridge acknowledgement for a workspace-mode command. */
export interface TunnelWorkspaceModeResultFrame {
  type: typeof TUNNEL_CONTROL_FRAME_TYPE;
  v: typeof TUNNEL_CONTROL_FRAME_VERSION;
  ctrl: 'workspace_mode_result';
  id: string;
  operation: TunnelWorkspaceModeOperation;
  ok: boolean;
  error?: string;
}

interface OperatorLinkAnnounceFields {
  publicEnabled: boolean;
  linkHash: string | null;
  tokenSha256: string | null;
  version?: string;
  /** ISO 8601 stop time that home acknowledges when resuming the link. */
  resume?: string;
  /** The authenticated home instance binds its logical VM IDs to tunnel instance IDs. */
  members?: OperatorLinkMember[];
  /** Key IDs of the approved helpers. Absent: an older client that sends no list. */
  helperKids?: string[];
}

export interface TunnelOperatorLinkSetFrame extends OperatorLinkAnnounceFields {
  type: typeof TUNNEL_CONTROL_FRAME_TYPE;
  v: typeof TUNNEL_CONTROL_FRAME_VERSION;
  ctrl: 'operator_link_set';
  id: string;
  permissionPolicy?: OperatorPermissionPolicy;
  permissionProof?: OperatorPermissionProof;
  progressPolicy?: OperatorProgressPolicy;
  progressProof?: OperatorProgressProof;
}

export interface TunnelOperatorLinkResultFrame {
  type: typeof TUNNEL_CONTROL_FRAME_TYPE;
  v: typeof TUNNEL_CONTROL_FRAME_VERSION;
  ctrl: 'operator_link_result';
  id: string;
  permissionReceipt?: OperatorPermissionReceipt;
  progressReceipt?: OperatorProgressReceipt;
  accepted: boolean;
  /** The bridge has no fresh proof of Identity for this update. The last accepted state stays. */
  waiting?: 'identity';
  acceptedVersion?: string | null;
  stoppedAt?: string;
}

/** Bridge to home notification carrying the ISO 8601 stop time. */
export interface TunnelOperatorLinkStoppedFrame {
  type: typeof TUNNEL_CONTROL_FRAME_TYPE;
  v: typeof TUNNEL_CONTROL_FRAME_VERSION;
  ctrl: 'operator_link_stopped';
  /** Notification ID generated by the bridge. */
  id: string;
  stoppedAt: string;
}

export interface TunnelOperatorLinkStatusQueryFrame {
  type: typeof TUNNEL_CONTROL_FRAME_TYPE;
  v: typeof TUNNEL_CONTROL_FRAME_VERSION;
  ctrl: 'operator_link_status_query';
  id: string;
}

export interface TunnelOperatorLinkStatusResultFrame {
  type: typeof TUNNEL_CONTROL_FRAME_TYPE;
  v: typeof TUNNEL_CONTROL_FRAME_VERSION;
  ctrl: 'operator_link_status_result';
  id: string;
  members: { remoteId: string; eligible: boolean }[];
}

export type TunnelControlFrame =
  | TunnelLivenessQueryFrame
  | TunnelLivenessResultFrame
  | TunnelWorkspaceModeCommandFrame
  | TunnelWorkspaceModeResultFrame
  | TunnelOperatorLinkSetFrame
  | TunnelOperatorLinkResultFrame
  | TunnelOperatorLinkStoppedFrame
  | TunnelOperatorLinkStatusQueryFrame
  | TunnelOperatorLinkStatusResultFrame;

/** True for any structurally-valid `type:'ctrl'` envelope. Never throws. */
export function isTunnelControlFrame(value: unknown): value is TunnelControlFrame {
  if (typeof value !== 'object' || value === null) return false;
  const frame = value as Record<string, unknown>;
  return (
    frame.type === TUNNEL_CONTROL_FRAME_TYPE &&
    frame.v === TUNNEL_CONTROL_FRAME_VERSION &&
    (frame.ctrl === 'sse_liveness_query' ||
      frame.ctrl === 'sse_liveness_result' ||
      frame.ctrl === 'workspace_mode_command' ||
      frame.ctrl === 'workspace_mode_result' ||
      frame.ctrl === 'operator_link_set' ||
      frame.ctrl === 'operator_link_result' ||
      frame.ctrl === 'operator_link_stopped' ||
      frame.ctrl === 'operator_link_status_query' ||
      frame.ctrl === 'operator_link_status_result') &&
    typeof frame.id === 'string' &&
    frame.id.length > 0
  );
}

/** Narrow guard for the local-app→bridge liveness query. */
export function isTunnelLivenessQueryFrame(value: unknown): value is TunnelLivenessQueryFrame {
  return isTunnelControlFrame(value) && value.ctrl === 'sse_liveness_query';
}

/** Narrow guard for the bridge→local-app liveness result. */
export function isTunnelLivenessResultFrame(value: unknown): value is TunnelLivenessResultFrame {
  return (
    isTunnelControlFrame(value) &&
    value.ctrl === 'sse_liveness_result' &&
    typeof (value as TunnelLivenessResultFrame).live === 'boolean'
  );
}

function isWorkspaceModeOperation(value: unknown): value is TunnelWorkspaceModeOperation {
  return value === 'prepare' || value === 'commit' || value === 'abort';
}

export function isTunnelWorkspaceModeCommandFrame(
  value: unknown,
): value is TunnelWorkspaceModeCommandFrame {
  return (
    isTunnelControlFrame(value) &&
    value.ctrl === 'workspace_mode_command' &&
    isWorkspaceModeOperation((value as TunnelWorkspaceModeCommandFrame).operation) &&
    typeof (value as TunnelWorkspaceModeCommandFrame).multiWorkspaceMode === 'boolean'
  );
}

export function isTunnelWorkspaceModeResultFrame(
  value: unknown,
): value is TunnelWorkspaceModeResultFrame {
  return (
    isTunnelControlFrame(value) &&
    value.ctrl === 'workspace_mode_result' &&
    isWorkspaceModeOperation((value as TunnelWorkspaceModeResultFrame).operation) &&
    typeof (value as TunnelWorkspaceModeResultFrame).ok === 'boolean' &&
    ((value as TunnelWorkspaceModeResultFrame).error === undefined ||
      typeof (value as TunnelWorkspaceModeResultFrame).error === 'string')
  );
}

export function isTunnelOperatorLinkSetFrame(value: unknown): value is TunnelOperatorLinkSetFrame {
  if (
    !isTunnelControlFrame(value) ||
    value.ctrl !== 'operator_link_set' ||
    !hasValidOperatorLinkAnnounceFields(value)
  )
    return false;
  if ('permissionPolicy' in value) {
    if (!value.publicEnabled || 'permissionProof' in value) return false;
    const policy = OperatorPermissionPolicySchema.safeParse(value.permissionPolicy);
    return policy.success && policy.data.baseVersion === value.version;
  }
  if ('permissionProof' in value) {
    const proof = OperatorPermissionProofSchema.safeParse(value.permissionProof);
    return value.publicEnabled && proof.success && proof.data.baseVersion === value.version;
  }
  return true;
}

export function isTunnelOperatorLinkResultFrame(
  value: unknown,
): value is TunnelOperatorLinkResultFrame {
  return (
    isTunnelControlFrame(value) &&
    value.ctrl === 'operator_link_result' &&
    (!('permissionReceipt' in value) ||
      (value.accepted === true &&
        OperatorPermissionReceiptSchema.safeParse(value.permissionReceipt).success)) &&
    typeof value.accepted === 'boolean' &&
    hasValidOperatorLinkResponseFields(value)
  );
}

export function isTunnelOperatorLinkStoppedFrame(
  value: unknown,
): value is TunnelOperatorLinkStoppedFrame {
  return (
    isTunnelControlFrame(value) &&
    value.ctrl === 'operator_link_stopped' &&
    isOperatorLinkTimestamp(value.stoppedAt)
  );
}

export function isTunnelOperatorLinkStatusQueryFrame(
  value: unknown,
): value is TunnelOperatorLinkStatusQueryFrame {
  return isTunnelControlFrame(value) && value.ctrl === 'operator_link_status_query';
}

export function isTunnelOperatorLinkStatusResultFrame(
  value: unknown,
): value is TunnelOperatorLinkStatusResultFrame {
  if (
    !isTunnelControlFrame(value) ||
    value.ctrl !== 'operator_link_status_result' ||
    !Array.isArray(value.members)
  ) {
    return false;
  }
  for (const member of value.members) {
    if (
      !isOperatorRecord(member) ||
      !isOperatorLinkRemoteId(member.remoteId) ||
      typeof member.eligible !== 'boolean'
    ) {
      return false;
    }
  }
  return true;
}

export const OPERATOR_TOKEN_PREFIX = 'dco_';
export const OPERATOR_TOKEN_PATTERN = new RegExp(
  `^Bearer (${OPERATOR_TOKEN_PREFIX}[A-Za-z0-9_-]{43})$`,
  'i',
);
export const OPERATOR_TOKEN_REFUSAL = {
  status: 401,
  headers: { 'www-authenticate': 'Bearer' },
  body: { message: 'A valid bearer token is required.' },
} as const;

export function readOperatorBearerToken(authorization: string | null | undefined): string | null {
  return OPERATOR_TOKEN_PATTERN.exec(authorization ?? '')?.[1] ?? null;
}

export const OPERATOR_LINK_ID_PATTERN = /^dcl_[A-Za-z0-9_-]{43}$/;
export const OPERATOR_LINK_PATH_PREFIX = '/v1/operator-links/';

const OPERATOR_LINK_HASH_PATTERN = /^[0-9a-f]{64}$/;
const OPERATOR_LINK_INSTANCE_ID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export function operatorLinkPathSuffix(linkId: string): string {
  return `/${encodeURIComponent(linkId)}/mcp`;
}

export function isOperatorLinkId(value: unknown): value is string {
  return typeof value === 'string' && OPERATOR_LINK_ID_PATTERN.test(value);
}

export function isOperatorLinkHash(value: unknown): value is string {
  return typeof value === 'string' && OPERATOR_LINK_HASH_PATTERN.test(value);
}

export function isOperatorLinkInstanceId(value: unknown): value is string {
  return typeof value === 'string' && OPERATOR_LINK_INSTANCE_ID_PATTERN.test(value);
}

// Display only. The short code identifies the registration across renames and never authorizes a request.
export function operatorHomeReference(instanceId: string): string {
  const digest = sha256('devchain:operator-home:' + instanceId);
  return bytesToHex(digest.subarray(0, 8))
    .toUpperCase()
    .replace(/(.{4})(?=.)/g, '$1-');
}

export interface OperatorLinkAttest extends OperatorLinkAnnounceFields {
  v: 1;
}

export interface OperatorLinkReady {
  v: 1;
  accepted: boolean;
  acceptedVersion?: string | null;
  stoppedAt?: string;
  /** The bridge checks and strips the bearer token for VM fallback calls. */
  fallback?: true;
  /** The bridge relays end-to-end encrypted operator requests. */
  sealed?: true;
}

function isOperatorLinkRemoteId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isOperatorLinkMembers(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > OPERATOR_LINK_MEMBER_LIMIT) return false;
  const remoteIds = new Set<string>();
  const instanceIds = new Set<string>();
  for (const member of value) {
    if (
      !isOperatorRecord(member) ||
      !isOperatorLinkRemoteId(member.remoteId) ||
      typeof member.name !== 'string' ||
      member.name.length > 128 ||
      !isOperatorLinkInstanceId(member.instanceId) ||
      remoteIds.has(member.remoteId) ||
      instanceIds.has(member.instanceId)
    ) {
      return false;
    }
    remoteIds.add(member.remoteId);
    instanceIds.add(member.instanceId);
  }
  return true;
}

const operatorLinkTimestampSchema = z.string().datetime({ offset: true });

function isOperatorLinkTimestamp(value: unknown): boolean {
  // The datetime schema checks the calendar date, but permits out-of-range UTC offsets.
  const timestamp = operatorLinkTimestampSchema.safeParse(value);
  return timestamp.success && Number.isFinite(Date.parse(timestamp.data));
}

function hasValidOperatorLinkAnnounceFields(value: unknown): boolean {
  return (
    isOperatorRecord(value) &&
    !('remoteId' in value || 'name' in value) &&
    typeof value.publicEnabled === 'boolean' &&
    (value.linkHash === null || (value.publicEnabled && isOperatorLinkHash(value.linkHash))) &&
    (value.tokenSha256 === null ||
      (typeof value.linkHash === 'string' && isOperatorLinkHash(value.tokenSha256))) &&
    (isOperatorLinkHash(value.version) || (!value.publicEnabled && !('version' in value))) &&
    (!('resume' in value) || isOperatorLinkTimestamp(value.resume)) &&
    (!('members' in value) || isOperatorLinkMembers(value.members)) &&
    (!('helperKids' in value) ||
      (Array.isArray(value.helperKids) && value.helperKids.every(isOperatorHelperKid)))
  );
}

function hasValidOperatorLinkResponseFields(value: object): boolean {
  return (
    (!('acceptedVersion' in value) ||
      value.acceptedVersion === null ||
      typeof value.acceptedVersion === 'string') &&
    (!('stoppedAt' in value) || isOperatorLinkTimestamp(value.stoppedAt))
  );
}

export function isOperatorLinkAttest(value: unknown): value is OperatorLinkAttest {
  return isOperatorRecord(value) && value.v === 1 && hasValidOperatorLinkAnnounceFields(value);
}

export function isOperatorLinkReady(value: unknown): value is OperatorLinkReady {
  return (
    isOperatorRecord(value) &&
    value.v === 1 &&
    typeof value.accepted === 'boolean' &&
    hasValidOperatorLinkResponseFields(value) &&
    (!('fallback' in value) || value.fallback === true) &&
    (!('sealed' in value) || value.sealed === true)
  );
}

export const TUNNEL_OPERATOR_FRAME_TYPE = 'operator';
export const TUNNEL_OPERATOR_FRAME_VERSION = 1;
export const OPERATOR_RELAY_TIMEOUT_MS = 60_000;
export const OPERATOR_INFLIGHT_CAP = 8;

export const OPERATOR_PROGRESS_MCP_PATH = '/v1/operator/mcp';
export const OPERATOR_PROGRESS_SCOPE = 'operator.progress.read';

/** Optional top-level operatorProgress field on both attest and ready. */
export const OPERATOR_PROGRESS_CAPABILITY = { v: 2 } as const;
export function isOperatorProgressCapability(
  value: unknown,
): value is typeof OPERATOR_PROGRESS_CAPABILITY {
  return isOperatorRecord(value) && value.v === 2 && Object.keys(value).length === 1;
}

export const TUNNEL_OPERATOR_PROGRESS_FRAME_TYPE = 'operator_progress';
export const OPERATOR_PROGRESS_REQUEST_HEADERS = [
  'accept',
  'content-type',
  'mcp-protocol-version',
  'mcp-method',
  'mcp-name',
] as const;

const progressRequest = z
  .object({
    type: z.literal(TUNNEL_OPERATOR_PROGRESS_FRAME_TYPE),
    v: z.literal(TUNNEL_OPERATOR_FRAME_VERSION),
    id: z.string().min(1),
    clientIp: z.string().ip(),
    headers: z.record(
      z.enum(OPERATOR_PROGRESS_REQUEST_HEADERS),
      z.string().regex(/^[\t\x20-\x7e]*$/),
    ),
    body: z
      .object({
        jsonrpc: z.literal('2.0'),
        id: z.union([z.string(), z.number().int().safe()]).optional(),
        method: z.string().min(1),
        params: z.record(z.unknown()).optional(),
      })
      .strict(),
  })
  .strict();

export type TunnelOperatorProgressRequestFrame = z.infer<typeof progressRequest>;

export function isTunnelOperatorProgressRequestFrame(
  value: unknown,
): value is TunnelOperatorProgressRequestFrame {
  return progressRequest.safeParse(value).success;
}

export const OPERATOR_CALL_TOOL_NAMES = [
  'devchain_operations_read',
  'devchain_operations_write',
  'devchain_operations_destroy',
] as const;

export function isOperatorCallTool(
  name: unknown,
): name is (typeof OPERATOR_CALL_TOOL_NAMES)[number] {
  return OPERATOR_CALL_TOOL_NAMES.some((toolName) => toolName === name);
}

export interface OperatorFallbackContext {
  version: string;
  peers: { remoteId: string; name: string }[];
}

/** Bridge to Local App. */
export interface TunnelOperatorRequestFrame {
  type: typeof TUNNEL_OPERATOR_FRAME_TYPE;
  v: typeof TUNNEL_OPERATOR_FRAME_VERSION;
  id: string;
  linkHash: string;
  clientIp: string | null;
  headers: Record<string, string>;
  body: unknown;
  fallback?: OperatorFallbackContext & {
    tokenChecked: true;
    /** The VM should return the eligible peers without running the call. */
    peerListOnly?: true;
  };
}

/** Local App to bridge. */
export interface TunnelOperatorAnswerFrame {
  type: typeof TUNNEL_OPERATOR_FRAME_TYPE;
  v: typeof TUNNEL_OPERATOR_FRAME_VERSION;
  id: string;
  status: number;
  headers: Record<string, string>;
  /** Null represents an empty HTTP body. */
  body: string | null;
}

function isOperatorFrameEnvelope(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const frame = value as Record<string, unknown>;
  return (
    frame.type === TUNNEL_OPERATOR_FRAME_TYPE &&
    frame.v === TUNNEL_OPERATOR_FRAME_VERSION &&
    typeof frame.id === 'string' &&
    frame.id.length > 0
  );
}

export function isOperatorHeaderRecord(value: unknown): value is Record<string, string> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((header) => typeof header === 'string')
  );
}

export function isOperatorRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOperatorFallbackContext(
  value: unknown,
): value is OperatorFallbackContext & Record<string, unknown> {
  if (
    !isOperatorRecord(value) ||
    typeof value.version !== 'string' ||
    !Array.isArray(value.peers)
  ) {
    return false;
  }
  for (const peer of value.peers) {
    if (
      !isOperatorRecord(peer) ||
      typeof peer.remoteId !== 'string' ||
      typeof peer.name !== 'string'
    ) {
      return false;
    }
  }
  return true;
}

function isOperatorFallback(value: unknown): boolean {
  return (
    isOperatorFallbackContext(value) &&
    value.tokenChecked === true &&
    (!('peerListOnly' in value) || value.peerListOnly === true)
  );
}

export function isTunnelOperatorRequestFrame(value: unknown): value is TunnelOperatorRequestFrame {
  return (
    isOperatorFrameEnvelope(value) &&
    isOperatorLinkHash(value.linkHash) &&
    (value.clientIp === null || typeof value.clientIp === 'string') &&
    isOperatorHeaderRecord(value.headers) &&
    Object.prototype.hasOwnProperty.call(value, 'body') &&
    (!('fallback' in value) || isOperatorFallback(value.fallback))
  );
}

export function formatOperatorResultId(remoteId: string, id: string): string {
  return `${remoteId}:${id}`;
}

export function readOperatorResultOwner(resultId: string): string | undefined {
  const separator = resultId.indexOf(':');
  return separator === -1 ? undefined : resultId.slice(0, separator);
}

function isOperatorCallRequest(
  value: unknown,
): value is Record<string, unknown> & { jsonrpc: '2.0'; method: 'tools/call' } {
  return isOperatorRecord(value) && value.jsonrpc === '2.0' && value.method === 'tools/call';
}

export const OPERATOR_DISCOVERY_METHODS: readonly string[] = [
  'initialize',
  'server/discover',
  'tools/list',
];
const REPEAT_SAFE_OPERATOR_METHODS: readonly string[] = [...OPERATOR_DISCOVERY_METHODS, 'ping'];
const REPEAT_SAFE_OPERATOR_TOOLS: readonly string[] = [
  'devchain_operations_find',
  'devchain_operations_describe',
  'devchain_operations_read',
];

export function isRepeatSafeOperatorMessage(
  body: unknown,
): body is Record<string, unknown> & { jsonrpc: '2.0'; method: string } {
  if (
    !isOperatorRecord(body) ||
    body.jsonrpc !== '2.0' ||
    typeof body.method !== 'string' ||
    ('params' in body && !isOperatorRecord(body.params))
  ) {
    return false;
  }

  const { method, id, params } = body;
  if (method.startsWith('notifications/')) {
    return method.length > 'notifications/'.length && !('id' in body);
  }
  if (typeof id !== 'string' && !(typeof id === 'number' && Number.isFinite(id))) return false;
  if (method === 'tools/call') {
    return (
      isOperatorRecord(params) &&
      typeof params.name === 'string' &&
      REPEAT_SAFE_OPERATOR_TOOLS.includes(params.name) &&
      (!('arguments' in params) || isOperatorRecord(params.arguments))
    );
  }
  return REPEAT_SAFE_OPERATOR_METHODS.includes(method);
}

export function readOperatorCallTarget(body: unknown): {
  remoteId?: string;
  resultOwner?: string;
  toolName?: string;
  malformedTarget?: true;
} {
  try {
    if (!isOperatorCallRequest(body)) return {};
    const { params } = body;
    if (!isOperatorRecord(params)) return {};

    const { name } = params;
    const tool = typeof name === 'string' ? { toolName: name } : {};
    const args = params.arguments;
    if (!isOperatorRecord(args)) return tool;

    const { resultId } = args;
    const resultOwner =
      typeof resultId === 'string' ? readOperatorResultOwner(resultId) : undefined;
    const metadata = resultOwner === undefined ? tool : { ...tool, resultOwner };
    if (!Object.prototype.hasOwnProperty.call(args, 'target')) return metadata;

    const { target } = args;
    if (
      !isOperatorRecord(target) ||
      Object.entries(target).some(
        ([key, id]) =>
          (key !== 'projectId' && key !== 'remoteId') ||
          (id !== undefined && (typeof id !== 'string' || id.length === 0)),
      )
    ) {
      return { ...metadata, malformedTarget: true };
    }
    const { remoteId } = target;
    return typeof remoteId === 'string' ? { ...metadata, remoteId } : metadata;
  } catch {
    return {};
  }
}

export function redactOperatorCall(body: unknown) {
  try {
    if (!isOperatorCallRequest(body)) return null;
    const { id, params } = body;
    if (
      !isOperatorRecord(params) ||
      (id !== null && typeof id !== 'string' && !(typeof id === 'number' && Number.isFinite(id)))
    ) {
      return null;
    }

    const { name } = params;
    if (typeof name !== 'string') return null;
    return { jsonrpc: '2.0', id, method: 'tools/call', params: { name } } as const;
  } catch {
    return null;
  }
}

export function isTunnelOperatorAnswerFrame(value: unknown): value is TunnelOperatorAnswerFrame {
  return (
    isOperatorFrameEnvelope(value) &&
    typeof value.status === 'number' &&
    Number.isFinite(value.status) &&
    isOperatorHeaderRecord(value.headers) &&
    (value.body === null || typeof value.body === 'string')
  );
}

export const OPERATOR_SEALED_VERSION = 1;
export const OPERATOR_SEALED_PATH_SUFFIX = '/sealed';
export const OPERATOR_RID_BYTES = 16;
export const TUNNEL_OPERATOR_SEALED_FRAME_TYPE = 'operator_sealed';
export const TUNNEL_OPERATOR_SEALED_FRAME_VERSION = 1;

export function operatorSealedPath(instanceId: string): string {
  return `${OPERATOR_LINK_PATH_PREFIX}${encodeURIComponent(instanceId)}${OPERATOR_SEALED_PATH_SUFFIX}`;
}

export const OPERATOR_HOME_RECIPIENT = 'home';

interface OperatorSealedRequestFields {
  v: typeof OPERATOR_SEALED_VERSION;
  rid: string;
  helperKid: string;
  /** {@link OPERATOR_HOME_RECIPIENT} or a remote ID. */
  recipient: string;
  /** The relay treats the envelope as opaque. The receiver opens it. */
  envelope: object;
}

export interface OperatorSealedEnrollRequest extends OperatorSealedRequestFields {
  op: 'enroll';
  /** Unpadded base64url of the helper's raw X25519 public key. */
  helperPublicKey: string;
}

export type OperatorSealedRequest =
  | OperatorSealedEnrollRequest
  | (OperatorSealedRequestFields & { op: 'status' | 'call'; helperPublicKey?: never });

function isOperatorRequestId(value: unknown): value is string {
  return typeof value === 'string' && isBase64UrlBytes(value, OPERATOR_RID_BYTES);
}

/** A helper key ID is 32 lowercase hexadecimal characters. */
export function isOperatorHelperKid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
}

/** A sealed recipient is non-empty and has no whitespace or `|`, the route key separator. */
export function isOperatorRecipient(value: unknown): value is string {
  return isOperatorLinkRemoteId(value) && !/[|\s]/.test(value);
}

export function isOperatorSealedRequest(value: unknown): value is OperatorSealedRequest {
  if (
    !isOperatorRecord(value) ||
    value.v !== OPERATOR_SEALED_VERSION ||
    !isOperatorRequestId(value.rid) ||
    !isOperatorHelperKid(value.helperKid) ||
    !isOperatorRecipient(value.recipient) ||
    !isOperatorRecord(value.envelope)
  ) {
    return false;
  }

  if (value.op === 'enroll') {
    const key = value.helperPublicKey;
    return typeof key === 'string' && isBase64UrlBytes(key, X25519_PUBLIC_KEY_BYTES);
  }
  return (value.op === 'status' || value.op === 'call') && !('helperPublicKey' in value);
}

export interface OperatorHomeOfflineAnswer {
  v: typeof OPERATOR_SEALED_VERSION;
  rid: string;
  route: 'home-offline';
  eligible: string[];
}

export function isOperatorHomeOfflineAnswer(value: unknown): value is OperatorHomeOfflineAnswer {
  return (
    isOperatorRecord(value) &&
    value.v === OPERATOR_SEALED_VERSION &&
    typeof value.rid === 'string' &&
    value.route === 'home-offline' &&
    Array.isArray(value.eligible) &&
    value.eligible.every(isOperatorLinkRemoteId)
  );
}

export interface OperatorHomeOnlineAnswer {
  v: typeof OPERATOR_SEALED_VERSION;
  rid: string;
  route: 'home-online';
}

export function isOperatorHomeOnlineAnswer(value: unknown): value is OperatorHomeOnlineAnswer {
  return (
    isOperatorRecord(value) &&
    value.v === OPERATOR_SEALED_VERSION &&
    typeof value.rid === 'string' &&
    value.route === 'home-online'
  );
}

export const OPERATOR_UNKNOWN_HELPER = { code: 'UNKNOWN_HELPER' } as const;

/** The bridge's HTTP 404 body when it cannot route an operator link request. */
export const OPERATOR_LINK_NOT_FOUND = {
  statusCode: 404,
  message: 'Operator link not found',
} as const;

/** The refusal for a call without an available VM target while home is offline. */
export function operatorTargetRequiredRefusal(
  peers: readonly { remoteId: string; name: string }[],
) {
  return {
    status: 400,
    code: 'TARGET_REQUIRED',
    message: 'Set target.remoteId to an available VM ID while home is offline.',
    details: { peers },
  } as const;
}

interface TunnelOperatorSealedFrame {
  type: typeof TUNNEL_OPERATOR_SEALED_FRAME_TYPE;
  v: typeof TUNNEL_OPERATOR_SEALED_FRAME_VERSION;
  id: string;
}

/** Bridge to Local App. */
export interface TunnelOperatorSealedRequestFrame extends TunnelOperatorSealedFrame {
  clientIp: string | null;
  frame: OperatorSealedRequest;
  /** The key ID is not in the accepted list. Answer it like a helper that waits for approval. */
  helperPending?: true;
  fallback?: OperatorFallbackContext;
}

/** Local App to bridge. The relay forwards the body unchanged. */
export interface TunnelOperatorSealedAnswerFrame extends TunnelOperatorSealedFrame {
  status: number;
  /** Null represents an empty HTTP body. */
  body: object | null;
}

function isTunnelOperatorSealedFrame(
  value: unknown,
): value is TunnelOperatorSealedFrame & Record<string, unknown> {
  return (
    isOperatorRecord(value) &&
    value.type === TUNNEL_OPERATOR_SEALED_FRAME_TYPE &&
    value.v === TUNNEL_OPERATOR_SEALED_FRAME_VERSION &&
    typeof value.id === 'string' &&
    value.id.length > 0
  );
}

export function isTunnelOperatorSealedRequestFrame(
  value: unknown,
): value is TunnelOperatorSealedRequestFrame {
  return (
    isTunnelOperatorSealedFrame(value) &&
    !('body' in value) &&
    (value.clientIp === null ||
      (typeof value.clientIp === 'string' && value.clientIp.length > 0)) &&
    isOperatorSealedRequest(value.frame) &&
    (!('helperPending' in value) || value.helperPending === true) &&
    (!('fallback' in value) || isOperatorFallbackContext(value.fallback))
  );
}

export function isTunnelOperatorSealedAnswerFrame(
  value: unknown,
): value is TunnelOperatorSealedAnswerFrame {
  return (
    isTunnelOperatorSealedFrame(value) &&
    !('frame' in value) &&
    typeof value.status === 'number' &&
    Number.isInteger(value.status) &&
    value.status >= 200 &&
    value.status <= 599 &&
    (value.body === null || isOperatorRecord(value.body))
  );
}

export const OPERATOR_FORWARDED_REQUEST_HEADERS: readonly string[] = [
  'authorization',
  'accept',
  'content-type',
];

export function isOperatorForwardedRequestHeader(name: string): boolean {
  const lowerName = name.toLowerCase();
  return OPERATOR_FORWARDED_REQUEST_HEADERS.includes(lowerName) || lowerName.startsWith('mcp-');
}

export function isOperatorForwardedAnswerHeader(name: string): boolean {
  const lowerName = name.toLowerCase();
  return (
    lowerName === 'content-type' || lowerName === 'www-authenticate' || lowerName.startsWith('mcp-')
  );
}

// ───────────────────────────────────────────────────────────────────────────
// Live viewport (MobileLiveViewport) — single source of truth for the read-only
// tmux screen stream: local-app→bridge tunnel frame + the session-scoped mobile
// SSE event the bridge re-emits. Consumed by local-app (streamer), bridge (relay
// + SSE endpoint), and mobile (viewport sheet).
//
// Rendering model is SERVER-RENDERED SCREEN STATE: `lines` are ALREADY-RENDERED
// rows carrying ANSI/SGR markup (from tmux `capture-pane -e`); there is no
// terminal emulator on the wire and no raw-byte forwarding. The full-screen body
// is the recovery anchor — there is no diff-replay: on a `seq` gap the consumer
// resubscribes/reconnects and the next `full` re-anchors it.
//
// IMPORTANT: a viewport frame is a SEPARATE LANE from the push firehose. It is its
// own `type:'viewport'` discriminator (sibling to `'push'`/`'ctrl'`) and is NOT a
// push topic — it must never be added to MOBILE_PUSH_TOPIC_ALLOWLIST nor ride the
// per-instance SSE firehose. It travels only over a push-capable (v2) tunnel; see
// {@link isPushCapableTunnelProtocolVersion}.
// ───────────────────────────────────────────────────────────────────────────

/**
 * Discriminator for the local-app→bridge live-viewport frame. A THIRD sibling to
 * `type:'push'` and `type:'ctrl'`; route by `type` BEFORE any `id`-based RPC
 * correlation, exactly like push/ctrl. A viewport frame NEVER carries an RPC `id`.
 */
export const TUNNEL_VIEWPORT_FRAME_TYPE = 'viewport';

/** Schema version of the viewport frame envelope (the inner `v` field). */
export const TUNNEL_VIEWPORT_FRAME_VERSION = 1;

/** Cursor position within the rendered screen grid (0-based column/row). */
export interface ViewportCursor {
  x: number;
  y: number;
}

/**
 * A full rendered screen snapshot — the recovery anchor sent on every (re)connect.
 * `lines` are already-rendered rows bearing ANSI/SGR markup (NOT raw bytes, NOT an
 * emulator model). `cols`/`rows` are the pane geometry that produced them.
 */
export interface ViewportScreen {
  lines: string[];
  cursor: ViewportCursor;
  cols: number;
  rows: number;
}

/** A single changed row in a diff body — full SGR-bearing replacement text for `row`. */
export interface ViewportChangedLine {
  row: number;
  text: string;
}

/** Full-screen body: the recovery anchor. Carries the entire screen state. */
export interface ViewportFullBody {
  kind: 'full';
  screen: ViewportScreen;
}

/**
 * Incremental body: only the rows that changed since the previous `seq`. `cursor`/
 * `cols`/`rows` are present only when they changed (typically absent in v1, which has
 * no mobile resize). There is no diff-replay — a `full` always re-anchors state.
 */
export interface ViewportDiffBody {
  kind: 'diff';
  changedLines: ViewportChangedLine[];
  cursor?: ViewportCursor;
  cols?: number;
  rows?: number;
}

/**
 * Encrypted full-frame body (Phase 4 — E2EE viewport lane). The full {@link ViewportScreen}
 * (the sensitive terminal content) is SEALED into an {@link E2eeEnvelope}; only the `kind`
 * discriminator stays cleartext so the bridge can route/buffer each subscription's latest
 * opaque full frame WITHOUT reading screen content.
 *
 * v1 is FULL-FRAME-ONLY for encrypted viewport — there is no encrypted `diff` (the existing
 * "fresh full on every (re)connect, next full re-anchors" model makes dropping bridge-side
 * diff folding low-cost). The mobile opens `enc` back into a {@link ViewportScreen} and the
 * AAD binds `lane:'viewport'` + `routeKey:sessionId` + the frame `seq`.
 */
export interface ViewportEncryptedFullBody {
  kind: 'enc-full';
  /** The sealed {@link ViewportScreen}. */
  enc: E2eeEnvelope;
}

/**
 * Discriminated viewport payload: a plaintext `full` recovery anchor, an incremental `diff`,
 * or an `enc-full` (the whole screen sealed; v1 encrypted viewport is full-frame-only).
 */
export type ViewportBody = ViewportFullBody | ViewportDiffBody | ViewportEncryptedFullBody;

/**
 * local-app→bridge live-viewport frame carried over the EXISTING (v2) tunnel WebSocket.
 *
 * `subscriptionId` correlates the frame to a `terminal.viewport.subscribe` lease so a
 * single tunnel can multiplex several viewport subscriptions. `seq` is a per-subscription
 * MONOTONIC counter assigned at the source (local-app) for gap detection; the bridge
 * forwards it unchanged. `sessionId` scopes the frame to one tmux session — the bridge's
 * session-scoped SSE endpoint fans it out (see {@link MobileViewportSseEvent}).
 */
export interface TunnelViewportFrame {
  type: typeof TUNNEL_VIEWPORT_FRAME_TYPE;
  v: typeof TUNNEL_VIEWPORT_FRAME_VERSION;
  subscriptionId: string;
  sessionId: string;
  seq: number;
  body: ViewportBody;
}

/**
 * Structural guard over untrusted, already-parsed JSON. Validates the envelope and the
 * discriminated body shape; returns `false` — never throws — for malformed frames.
 */
export function isTunnelViewportFrame(value: unknown): value is TunnelViewportFrame {
  if (typeof value !== 'object' || value === null) return false;
  const frame = value as Record<string, unknown>;
  return (
    frame.type === TUNNEL_VIEWPORT_FRAME_TYPE &&
    frame.v === TUNNEL_VIEWPORT_FRAME_VERSION &&
    typeof frame.subscriptionId === 'string' &&
    frame.subscriptionId.length > 0 &&
    typeof frame.sessionId === 'string' &&
    frame.sessionId.length > 0 &&
    typeof frame.seq === 'number' &&
    Number.isInteger(frame.seq) &&
    frame.seq >= 0 &&
    isViewportBody(frame.body)
  );
}

/** True for a structurally-valid `full` or `diff` viewport body. Never throws. */
export function isViewportBody(value: unknown): value is ViewportBody {
  if (typeof value !== 'object' || value === null) return false;
  const body = value as Record<string, unknown>;
  if (body.kind === 'full') {
    const screen = body.screen as Record<string, unknown> | undefined;
    return (
      typeof screen === 'object' &&
      screen !== null &&
      Array.isArray(screen.lines) &&
      screen.lines.every((l) => typeof l === 'string') &&
      isViewportCursor(screen.cursor) &&
      typeof screen.cols === 'number' &&
      typeof screen.rows === 'number'
    );
  }
  if (body.kind === 'diff') {
    return (
      Array.isArray(body.changedLines) &&
      body.changedLines.every(
        (l) =>
          typeof l === 'object' &&
          l !== null &&
          typeof (l as Record<string, unknown>).row === 'number' &&
          typeof (l as Record<string, unknown>).text === 'string',
      ) &&
      (body.cursor === undefined || isViewportCursor(body.cursor)) &&
      (body.cols === undefined || typeof body.cols === 'number') &&
      (body.rows === undefined || typeof body.rows === 'number')
    );
  }
  // Encrypted full frame: validate ONLY the envelope shape — the screen content is opaque
  // ciphertext and is never inspected/folded (that is the whole point of the encrypted lane).
  // Inlined (not `isE2eeEnvelope` from ./e2ee) to keep this module free of runtime cross-file
  // imports; the checked shape MUST stay in sync with `isE2eeEnvelope` in ./e2ee/envelope.ts.
  if (body.kind === 'enc-full') {
    const enc = body.enc as Record<string, unknown> | undefined;
    return (
      typeof enc === 'object' &&
      enc !== null &&
      typeof enc.v === 'number' &&
      typeof enc.kid === 'string' &&
      enc.kid.length > 0 &&
      typeof enc.alg === 'string' &&
      typeof enc.nonce === 'string' &&
      enc.nonce.length > 0 &&
      typeof enc.ct === 'string' &&
      enc.ct.length > 0
    );
  }
  return false;
}

/** True for a `{ x:number, y:number }` cursor. Never throws. */
export function isViewportCursor(value: unknown): value is ViewportCursor {
  if (typeof value !== 'object' || value === null) return false;
  const c = value as Record<string, unknown>;
  return typeof c.x === 'number' && typeof c.y === 'number';
}

/**
 * SSE event NAME the bridge's session-scoped viewport endpoint emits (the `event:` line).
 * The mobile client subscribes to this single event name; its `data:` is a JSON-encoded
 * {@link MobileViewportSseEvent}.
 */
export const MOBILE_VIEWPORT_SSE_EVENT = 'viewport';

/** Express-style route template for the session-scoped mobile viewport SSE endpoint. */
export const MOBILE_VIEWPORT_SSE_PATH_TEMPLATE =
  '/v1/instances/:instanceId/sessions/:sessionId/viewport';

/**
 * Build the concrete session-scoped viewport SSE path the mobile client connects to.
 * Mirrors {@link MOBILE_VIEWPORT_SSE_PATH_TEMPLATE}; segments are URL-encoded.
 */
export function mobileViewportSsePath(instanceId: string, sessionId: string): string {
  return `/v1/instances/${encodeURIComponent(instanceId)}/sessions/${encodeURIComponent(
    sessionId,
  )}/viewport`;
}

/**
 * The session-scoped mobile SSE event payload (the SSE `data:` body), re-emitted by the
 * bridge from a {@link TunnelViewportFrame}. The stream is already session-scoped by URL;
 * `subscriptionId` is an opaque recovery-correlation key that lets a recipient select its
 * lease's anchor. It is not an authorization principal.
 *
 * Contract: the bridge sends every subscription's latest `full` body on (re)connect, then
 * fans live bodies out at session scope. `seq` is the source-assigned per-subscription
 * monotonic counter for client-side gap detection. On a gap the client reconnects and its
 * next matching `full` re-anchors — there is no diff-replay.
 */
export interface MobileViewportSseEvent {
  subscriptionId: string;
  sessionId: string;
  seq: number;
  body: ViewportBody;
}

/** Structural guard for an untrusted, already-parsed mobile viewport SSE event. Never throws. */
export function isMobileViewportSseEvent(value: unknown): value is MobileViewportSseEvent {
  if (typeof value !== 'object' || value === null) return false;
  const ev = value as Record<string, unknown>;
  return (
    typeof ev.subscriptionId === 'string' &&
    ev.subscriptionId.length > 0 &&
    typeof ev.sessionId === 'string' &&
    ev.sessionId.length > 0 &&
    typeof ev.seq === 'number' &&
    Number.isInteger(ev.seq) &&
    ev.seq >= 0 &&
    isViewportBody(ev.body)
  );
}
