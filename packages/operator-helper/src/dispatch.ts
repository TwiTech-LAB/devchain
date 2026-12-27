import {
  isOperatorRecord,
  OPERATOR_DISCOVERY_METHODS,
  OPERATOR_HELPER_NAME,
} from '@devchain/shared';
import { stderr } from 'node:process';
import {
  isModernProtocolVersion,
  readDiscovery,
  readTools,
  saveDiscovery,
  saveTools,
  type HelperProfile,
} from './profile.js';
import {
  HomeUnavailableError,
  SealedRequestTooLargeError,
  type SealedClient,
} from './sealed-client.js';

export type RequestId = string | number;

export interface McpMessage {
  jsonrpc: '2.0';
  method: string;
  id?: RequestId;
  params?: Record<string, unknown> | unknown[];
}

export type McpRequest = McpMessage & { id: RequestId };

export type JsonRpcAnswer = Record<string, unknown> & { jsonrpc: '2.0'; id: RequestId | null };

export interface DispatchOptions {
  /**
   * Offline initialize agrees only to a revision Home serves, as Home's negotiation does. Without
   * it the offline answer echoes any requested revision.
   */
  negotiateOffline?: boolean;
}

export interface DispatchResult {
  /** Home's HTTP status for its answer, or the status Home would give the helper's own answer. */
  status: number;
  metadata: {
    /** The MCP revision the call was sealed and cached under. */
    protocolVersion: string;
    /** The revision a successful initialize answer agreed on. */
    negotiatedVersion?: string;
  };
  answer: JsonRpcAnswer;
}

export const PROTOCOL_VERSION_META_KEY = 'io.modelcontextprotocol/protocolVersion';
export const DEFAULT_LEGACY_PROTOCOL_VERSION = '2025-11-25';
/** The revisions Home's MCP SDK serves, newest first in each era. */
export const LEGACY_PROTOCOL_VERSIONS: readonly string[] = [
  DEFAULT_LEGACY_PROTOCOL_VERSION,
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
  '2024-10-07',
];
export const MODERN_PROTOCOL_VERSIONS: readonly string[] = ['2026-07-28'];

function isMcpMessage(value: unknown): value is McpMessage {
  return (
    isOperatorRecord(value) &&
    value.jsonrpc === '2.0' &&
    typeof value.method === 'string' &&
    value.method.length > 0 &&
    (!('params' in value) || isOperatorRecord(value.params) || Array.isArray(value.params)) &&
    (!('id' in value) ||
      typeof value.id === 'string' ||
      (typeof value.id === 'number' && Number.isFinite(value.id)))
  );
}

export function errorAnswer(
  id: RequestId | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcAnswer {
  const error = data === undefined ? { code, message } : { code, message, data };
  return { jsonrpc: '2.0', id, error };
}

/** Parses one JSON-RPC message, or returns the JSON-RPC error answer for it. */
export function parseMessage(text: string): { message: McpMessage } | { error: JsonRpcAnswer } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { error: errorAnswer(null, -32700, 'Invalid JSON.') };
  }
  return isMcpMessage(value)
    ? { message: value }
    : { error: errorAnswer(null, -32600, 'Invalid MCP request.') };
}

/**
 * The same message as an immediate read, when it is a change read that asks Home to hold the
 * answer (`waitMs` above 0, as a number or numeric text). Undefined for every other message.
 */
export function immediateRead<T extends McpMessage>(message: T): T | undefined {
  const params = isOperatorRecord(message.params) ? message.params : undefined;
  if (message.method !== 'tools/call' || params?.name !== 'devchain_operations_read') return;
  const args = isOperatorRecord(params.arguments) ? params.arguments : undefined;
  if (args?.operation !== 'projects.get-changes' || !isOperatorRecord(args.query)) return;
  const { waitMs } = args.query;
  if ((typeof waitMs !== 'number' && typeof waitMs !== 'string') || !(Number(waitMs) > 0))
    return;
  const query = { ...args.query, waitMs: typeof waitMs === 'string' ? '0' : 0 };
  return { ...message, params: { ...params, arguments: { ...args, query } } };
}

/**
 * The MCP headers sealed with a message. A protocol version claimed in `_meta` wins over the
 * caller's negotiated version.
 */
export function sealedHeaders(
  message: McpMessage,
  negotiatedVersion?: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-method': message.method,
  };
  const params = isOperatorRecord(message.params) ? message.params : null;
  const meta = isOperatorRecord(params?._meta) ? params._meta : null;
  const claimed = meta?.[PROTOCOL_VERSION_META_KEY];
  const version = typeof claimed === 'string' ? claimed : negotiatedVersion;
  if (version) headers['mcp-protocol-version'] = version;
  if (message.method === 'tools/call' && typeof params?.name === 'string') {
    headers['mcp-name'] = params.name;
  }
  return headers;
}

function readAnswer(body: string, id: RequestId): JsonRpcAnswer {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new Error('DevChain returned an invalid MCP answer.');
  }
  if (
    !isOperatorRecord(value) ||
    value.jsonrpc !== '2.0' ||
    value.id !== id ||
    'result' in value === 'error' in value
  ) {
    throw new Error('DevChain returned an invalid MCP answer.');
  }
  return value as JsonRpcAnswer;
}

function offlineInitialize(message: McpMessage, negotiate: boolean): Record<string, unknown> {
  const version = isOperatorRecord(message.params) ? message.params.protocolVersion : undefined;
  const accepted =
    typeof version === 'string' &&
    (negotiate ? LEGACY_PROTOCOL_VERSIONS.includes(version) : version.length > 0);
  return {
    protocolVersion: accepted ? version : DEFAULT_LEGACY_PROTOCOL_VERSION,
    capabilities: { tools: {} },
    serverInfo: { name: OPERATOR_HELPER_NAME, version: 'offline' },
  };
}

async function offlineDiscovery(
  profile: HelperProfile,
  message: McpRequest,
  version: string,
  negotiate: boolean,
  reason: string,
): Promise<{ status: number; answer: JsonRpcAnswer }> {
  const envelope = { jsonrpc: '2.0', id: message.id } as const;
  if (message.method === 'initialize') {
    // Home's modern MCP handler has no initialize method and answers it with HTTP 404.
    return isModernProtocolVersion(version)
      ? {
          status: 404,
          answer: errorAnswer(message.id, -32601, 'Method not found'),
        }
      : { status: 200, answer: { ...envelope, result: offlineInitialize(message, negotiate) } };
  }
  const result =
    message.method === 'tools/list'
      ? await readTools(profile, version)
      : await readDiscovery(profile, version);
  return {
    status: 200,
    answer: result ? { ...envelope, result } : errorAnswer(message.id, -32000, reason),
  };
}

async function cacheResult(
  profile: HelperProfile,
  method: string,
  version: string,
  result: unknown,
): Promise<void> {
  if (method === 'tools/list') {
    await saveTools(profile, version, result).catch(() => {
      stderr.write('Could not cache the DevChain tool list.\n');
    });
  } else if (method === 'server/discover') {
    await saveDiscovery(profile, version, result).catch(() => {
      stderr.write('Could not cache the DevChain discovery result.\n');
    });
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'DevChain request failed.';
}

export async function forwardNotification(
  client: SealedClient,
  message: McpMessage,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<void> {
  try {
    const reply = await client.call(message, headers, signal);
    if (reply.status >= 300) {
      throw new Error(`DevChain returned HTTP ${reply.status} for an MCP notification.`);
    }
  } catch (error) {
    if (!signal.aborted) stderr.write(errorText(error) + '\n');
  }
}

/**
 * Sends one request through the sealed client exactly once and returns a checked answer for its
 * ID. Only discovery falls back to the profile's cache, and only when Home is unavailable.
 * Rejects with the abort reason once `signal` aborts.
 */
export async function dispatch(
  client: SealedClient,
  profile: HelperProfile,
  message: McpRequest,
  headers: Record<string, string>,
  signal: AbortSignal,
  options: DispatchOptions = {},
): Promise<DispatchResult> {
  const { id, method } = message;
  const protocolVersion = headers['mcp-protocol-version'] ?? DEFAULT_LEGACY_PROTOCOL_VERSION;
  let status = 200;
  let answer: JsonRpcAnswer;
  // Only a live 2xx answer from Home is cached; an offline answer must never write a file.
  let live = false;
  try {
    const reply = await client.call(message, headers, signal);
    signal.throwIfAborted();
    if (reply.body === null) {
      throw new Error(`DevChain returned HTTP ${reply.status} without an MCP answer.`);
    }
    answer = readAnswer(reply.body, id);
    status = reply.status;
    live = status < 300;
  } catch (error) {
    signal.throwIfAborted();
    if (
      !OPERATOR_DISCOVERY_METHODS.includes(method) ||
      !(error instanceof HomeUnavailableError)
    ) {
      return {
        status: error instanceof SealedRequestTooLargeError ? 413 : 200,
        metadata: { protocolVersion },
        answer: errorAnswer(id, -32000, errorText(error)),
      };
    }
    ({ status, answer } = await offlineDiscovery(
      profile,
      message,
      protocolVersion,
      options.negotiateOffline === true,
      error.message,
    ));
    signal.throwIfAborted();
  }

  if (live && 'result' in answer) {
    await cacheResult(profile, method, protocolVersion, answer.result);
  }
  const result = answer.result;
  const negotiatedVersion =
    method === 'initialize' &&
    isOperatorRecord(result) &&
    typeof result.protocolVersion === 'string'
      ? result.protocolVersion
      : undefined;
  return {
    status,
    metadata: { protocolVersion, ...(negotiatedVersion ? { negotiatedVersion } : {}) },
    answer,
  };
}
