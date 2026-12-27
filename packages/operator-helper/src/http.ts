import { isOperatorRecord, OPERATOR_INFLIGHT_CAP } from '@devchain/shared';
import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { stdout } from 'node:process';
import {
  dispatch,
  errorAnswer,
  errorText,
  forwardNotification,
  immediateRead,
  LEGACY_PROTOCOL_VERSIONS,
  MODERN_PROTOCOL_VERSIONS,
  parseMessage,
  PROTOCOL_VERSION_META_KEY,
  sealedHeaders,
  type JsonRpcAnswer,
  type McpMessage,
} from './dispatch.js';
import { isModernProtocolVersion, type HelperProfile } from './profile.js';
import { SEALED_FRAME_LIMIT_BYTES, SealedClient } from './sealed-client.js';

export const HTTP_TOKEN_VARIABLE = 'DEVCHAIN_HELPER_HTTP_TOKEN';

const LISTEN_HOST = '127.0.0.1';
const MCP_PATH = '/mcp';
// Sealing only grows a body, so a larger one can never fit the bridge limit.
const MAX_BODY_BYTES = SEALED_FRAME_LIMIT_BYTES;
const MAX_CONNECTIONS = 32;
const HEADERS_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 30_000;
const KEEP_ALIVE_TIMEOUT_MS = 5_000;
// Held reads stay below OPERATOR_INFLIGHT_CAP, so that commands still find a free place.
const MAX_OPEN_WAITS = 3;

const HEADER_MISMATCH = -32020;
const UNSUPPORTED_PROTOCOL_VERSION = -32022;
const INVALID_PARAMS = -32602;
const INVALID_REQUEST = -32600;
const CLIENT_INFO_META_KEY = 'io.modelcontextprotocol/clientInfo';
const CLIENT_CAPABILITIES_META_KEY = 'io.modelcontextprotocol/clientCapabilities';

/** Headers that decide admission or routing: a repeated one is ambiguous. */
const SINGLE_HEADERS = new Set([
  'host',
  'authorization',
  'origin',
  'content-type',
  'content-length',
  'transfer-encoding',
  'accept',
  'mcp-protocol-version',
  'mcp-method',
  'mcp-name',
]);

/** The body field each method's `Mcp-Name` header mirrors. */
const MCP_NAME_SOURCES: Readonly<Record<string, string>> = {
  'tools/call': 'name',
  'prompts/get': 'name',
  'resources/read': 'uri',
  'tasks/get': 'taskId',
  'tasks/update': 'taskId',
  'tasks/cancel': 'taskId',
};

const BASE64_SENTINEL_PREFIX = '=?base64?';
const BASE64_SENTINEL_SUFFIX = '?=';
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

interface Refusal {
  status: number;
  answer: JsonRpcAnswer;
  headers?: Record<string, string>;
}

/** Decodes the 32-byte listener token from 64 hex characters. */
export function parseHttpToken(value: string | undefined): Buffer {
  if (value === undefined || !/^[0-9a-f]{64}$/i.test(value)) {
    throw new Error(
      `Set ${HTTP_TOKEN_VARIABLE} to 64 hex characters (32 random bytes) before serve-http.`,
    );
  }
  return Buffer.from(value, 'hex');
}

export function parsePort(value: string | undefined): number {
  const port = value !== undefined && /^[1-9][0-9]{0,4}$/.test(value) ? Number(value) : NaN;
  if (!(port <= 65_535)) throw new Error('Choose a port from 1 to 65535 with --port <port>.');
  return port;
}

function refusal(
  status: number,
  code: number,
  message: string,
  id: JsonRpcAnswer['id'] = null,
  data?: unknown,
): Refusal {
  return { status, answer: errorAnswer(id, code, message, data) };
}

function send(response: ServerResponse, status: number, answer?: object, headers = {}): void {
  if (response.headersSent) return;
  const body = answer === undefined ? undefined : JSON.stringify(answer);
  response.writeHead(status, {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(body === undefined
      ? {}
      : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }),
    ...headers,
  });
  response.end(body);
}

function mediaType(value: string): { essence: string; parameters: string[] } {
  const [essence = '', ...parameters] = value
    .split(';')
    .map((part) => part.trim().toLowerCase());
  return { essence, parameters };
}

function acceptsBoth(accept: string | undefined): boolean {
  const ranges = (accept ?? '').split(',').map((range) => mediaType(range));
  const accepted = (type: string) =>
    ranges.some(
      ({ essence, parameters }) =>
        essence === type &&
        !parameters.some((parameter) => /^q=0(?:\.0{0,3})?$/.test(parameter)),
    );
  return accepted('application/json') && accepted('text/event-stream');
}

function isJsonContentType(value: string | undefined): boolean {
  if (value === undefined) return false;
  const { essence, parameters } = mediaType(value);
  return (
    essence === 'application/json' &&
    parameters.every((parameter) => /^charset="?utf-8"?$/.test(parameter))
  );
}

/** Every check that needs only the request line and headers. Runs before the body is read. */
function admit(request: IncomingMessage, port: number, token: Buffer): Refusal | undefined {
  // The socket is bound to 127.0.0.1, so another peer address means something is wrong.
  if (request.socket.remoteAddress !== LISTEN_HOST) {
    return refusal(403, -32000, 'Forbidden: only loopback clients may connect.');
  }
  const seen = new Set<string>();
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    const name = request.rawHeaders[index]?.toLowerCase() ?? '';
    if (!SINGLE_HEADERS.has(name)) continue;
    if (seen.has(name)) return refusal(400, -32000, `Bad Request: repeated ${name} header.`);
    seen.add(name);
  }
  if (request.headers.host !== `${LISTEN_HOST}:${port}`) {
    return refusal(403, -32000, `Forbidden: use http://${LISTEN_HOST}:${port}${MCP_PATH}.`);
  }
  if (request.headers.origin !== undefined) {
    return refusal(403, -32000, 'Forbidden: browser requests are not accepted.');
  }
  const credential = /^Bearer ([0-9a-f]{64})$/i.exec(request.headers.authorization ?? '')?.[1];
  if (credential === undefined || !timingSafeEqual(Buffer.from(credential, 'hex'), token)) {
    return {
      ...refusal(401, -32000, 'Unauthorized: send Authorization: Bearer <token>.'),
      headers: { 'www-authenticate': 'Bearer' },
    };
  }
  if (request.url !== MCP_PATH) return refusal(404, -32000, `Not Found: use ${MCP_PATH}.`);
  if (request.method !== 'POST') {
    return {
      ...refusal(405, -32000, 'Method Not Allowed: send each MCP message as a POST.'),
      headers: { allow: 'POST' },
    };
  }
  if (!isJsonContentType(request.headers['content-type'])) {
    return refusal(415, -32000, 'Unsupported Media Type: send application/json.');
  }
  if (!acceptsBoth(request.headers.accept)) {
    return refusal(
      406,
      -32000,
      'Not Acceptable: accept both application/json and text/event-stream.',
    );
  }
  const length = request.headers['content-length'];
  if (length !== undefined && Number(length) > MAX_BODY_BYTES) {
    return refusal(413, -32000, 'Content Too Large: the MCP message is too large.');
  }
  return undefined;
}

/**
 * Reads the whole body, or returns undefined once it exceeds the limit. It then stops reading
 * without destroying the socket, so the client still gets the 413 answer.
 */
function readBody(request: IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) {
        chunks.push(chunk);
        return;
      }
      request.off('data', onData);
      request.pause();
      resolve(undefined);
    };
    request.on('data', onData);
    request.once('end', () => resolve(Buffer.concat(chunks)));
    request.once('error', reject);
    request.once('close', () => {
      if (!request.complete) reject(new Error('The client closed the request.'));
    });
  });
}

/** One JSON-RPC request or notification, as MCP over HTTP allows. */
function readMessage(body: Buffer): McpMessage | Refusal {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    return refusal(400, -32700, 'Parse error: the body is not valid UTF-8.');
  }
  const parsed = parseMessage(text);
  if ('error' in parsed) return { status: 400, answer: parsed.error };
  const { message } = parsed;
  const id = message.id ?? null;
  if ('result' in message || 'error' in message || Array.isArray(message.params)) {
    return refusal(400, INVALID_REQUEST, 'Invalid Request: send one MCP request.', id);
  }
  if (
    message.id === undefined &&
    !(message.method.startsWith('notifications/') && message.method.length > 14)
  ) {
    return refusal(400, INVALID_REQUEST, 'Invalid Request: an MCP request needs an id.');
  }
  return message;
}

function decodeName(value: string): string | undefined {
  if (!(value.startsWith(BASE64_SENTINEL_PREFIX) && value.endsWith(BASE64_SENTINEL_SUFFIX))) {
    return value;
  }
  const encoded = value.slice(BASE64_SENTINEL_PREFIX.length, -BASE64_SENTINEL_SUFFIX.length);
  if (!CANONICAL_BASE64.test(encoded)) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(encoded, 'base64'));
  } catch {
    return undefined;
  }
}

/**
 * Checks the MCP headers against the body for both protocol eras, and returns the revision to
 * seal and cache the message under. A request Home would refuse never reaches the offline cache.
 */
function checkProtocol(
  message: McpMessage,
  headers: IncomingMessage['headers'],
): { version: string | undefined } | Refusal {
  const id = message.id ?? null;
  // Admission refused repeated MCP headers, so each one is a single string here.
  const header = (name: string) => {
    const value = headers[name];
    return typeof value === 'string' ? value : undefined;
  };
  const headerVersion = header('mcp-protocol-version');
  const methodHeader = header('mcp-method');
  const nameHeader = header('mcp-name');
  const mismatch = (detail: string) =>
    refusal(
      400,
      HEADER_MISMATCH,
      `Bad Request: the request headers and body disagree: ${detail}`,
      id,
    );

  const params = isOperatorRecord(message.params) ? message.params : undefined;
  if (methodHeader !== undefined && methodHeader !== message.method) {
    return mismatch('Mcp-Method does not match the method.');
  }
  const nameField = MCP_NAME_SOURCES[message.method];
  const bodyName = nameField !== undefined ? params?.[nameField] : undefined;
  if (nameField !== undefined && nameHeader !== undefined) {
    const decoded = decodeName(nameHeader);
    if (decoded === undefined) return mismatch('Mcp-Name has an invalid Base64 value.');
    if (typeof bodyName === 'string' && decoded !== bodyName) {
      return mismatch(`Mcp-Name does not match params.${nameField}.`);
    }
  }

  const meta = isOperatorRecord(params?._meta) ? params._meta : undefined;
  if (meta !== undefined && PROTOCOL_VERSION_META_KEY in meta) {
    const claimed = meta[PROTOCOL_VERSION_META_KEY];
    if (typeof claimed !== 'string' || !MODERN_PROTOCOL_VERSIONS.includes(claimed)) {
      return refusal(
        400,
        UNSUPPORTED_PROTOCOL_VERSION,
        'Unsupported protocol version.',
        id,
        typeof claimed === 'string'
          ? { supported: MODERN_PROTOCOL_VERSIONS, requested: claimed }
          : { supported: MODERN_PROTOCOL_VERSIONS },
      );
    }
    const clientInfo = meta[CLIENT_INFO_META_KEY];
    const validClientInfo =
      clientInfo === undefined ||
      (isOperatorRecord(clientInfo) &&
        typeof clientInfo.name === 'string' &&
        typeof clientInfo.version === 'string');
    if (!isOperatorRecord(meta[CLIENT_CAPABILITIES_META_KEY]) || !validClientInfo) {
      return refusal(
        400,
        INVALID_PARAMS,
        'Invalid _meta envelope for this protocol version.',
        id,
      );
    }
    if (message.id !== undefined) {
      if (headerVersion === undefined) return mismatch('MCP-Protocol-Version is missing.');
      if (methodHeader === undefined) return mismatch('Mcp-Method is missing.');
      if (typeof bodyName === 'string' && nameHeader === undefined) {
        return mismatch('Mcp-Name is missing.');
      }
    }
    if (headerVersion !== undefined && headerVersion !== claimed) {
      return mismatch('MCP-Protocol-Version does not match the _meta protocol version.');
    }
    return { version: claimed };
  }

  if (headerVersion !== undefined && isModernProtocolVersion(headerVersion)) {
    return message.method === 'initialize'
      ? mismatch('initialize cannot use a modern MCP-Protocol-Version.')
      : refusal(400, INVALID_PARAMS, 'Invalid params: the request has no _meta envelope.', id);
  }
  if (headerVersion !== undefined && !LEGACY_PROTOCOL_VERSIONS.includes(headerVersion)) {
    return refusal(400, UNSUPPORTED_PROTOCOL_VERSION, 'Unsupported protocol version.', id, {
      supported: [...LEGACY_PROTOCOL_VERSIONS, ...MODERN_PROTOCOL_VERSIONS],
      requested: headerVersion,
    });
  }
  return { version: headerVersion };
}

/**
 * Serves stateless Streamable HTTP for one profile at http://127.0.0.1:<port>/mcp until SIGINT or
 * SIGTERM. Fails before it listens if the port is in use.
 */
export async function serveHttp(
  profile: HelperProfile,
  port: number,
  token: Buffer,
): Promise<void> {
  const client = new SealedClient(profile, { frameLimitBytes: SEALED_FRAME_LIMIT_BYTES });
  const lifetime = new AbortController();
  let active = 0;
  let openWaits = 0;

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const refused = admit(request, port, token);
    if (refused) {
      response.setHeader('connection', 'close');
      send(response, refused.status, refused.answer, refused.headers);
      return;
    }
    if (active >= OPERATOR_INFLIGHT_CAP) {
      send(response, 503, errorAnswer(null, -32000, 'The helper is busy. Retry the request.'), {
        'retry-after': '1',
      });
      return;
    }
    active += 1;
    const exchange = new AbortController();
    response.once('close', () => {
      // The client gave up before the answer: stop waiting for it.
      if (!response.writableFinished)
        exchange.abort(new Error('The client closed the request.'));
    });
    const signal = AbortSignal.any([lifetime.signal, exchange.signal]);

    try {
      const body = await readBody(request);
      if (body === undefined) {
        response.setHeader('connection', 'close');
        send(
          response,
          413,
          errorAnswer(null, -32000, 'Content Too Large: the MCP message is too large.'),
        );
        return;
      }
      const message = readMessage(body);
      if ('status' in message) {
        send(response, message.status, message.answer);
        return;
      }
      const checked = checkProtocol(message, request.headers);
      if ('status' in checked) {
        send(response, checked.status, checked.answer);
        return;
      }
      const headers = sealedHeaders(message, checked.version);
      if (message.id === undefined) {
        send(response, 202);
        // Keep the slot until forwarding finishes, even though the HTTP response is complete.
        await forwardNotification(client, message, headers, lifetime.signal);
        return;
      }
      const immediate = immediateRead(message);
      const holdsWait = immediate !== undefined && openWaits < MAX_OPEN_WAITS;
      const forwarded = holdsWait ? message : (immediate ?? message);
      if (holdsWait) openWaits += 1;
      try {
        const result = await dispatch(
          client,
          profile,
          { ...forwarded, id: message.id },
          headers,
          signal,
          { negotiateOffline: true },
        );
        send(response, result.status, result.answer);
      } finally {
        if (holdsWait) openWaits -= 1;
      }
    } catch (error) {
      if (!signal.aborted) {
        send(response, 500, errorAnswer(null, -32000, errorText(error)));
      }
    } finally {
      active -= 1;
    }
  }

  const server = createServer({
    headersTimeout: HEADERS_TIMEOUT_MS,
    requestTimeout: REQUEST_TIMEOUT_MS,
    keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
    connectionsCheckingInterval: 1_000,
    requireHostHeader: true,
  });
  server.maxConnections = MAX_CONNECTIONS;
  server.on('request', (request: IncomingMessage, response: ServerResponse) => {
    handle(request, response).catch(() => response.destroy());
  });

  server.listen({ host: LISTEN_HOST, port, exclusive: true });
  try {
    await once(server, 'listening');
  } catch (error) {
    const code = isOperatorRecord(error) ? error.code : undefined;
    throw new Error(
      code === 'EADDRINUSE'
        ? `Port ${port} is in use. Choose another port.`
        : `Could not listen on ${LISTEN_HOST}:${port} (${typeof code === 'string' ? code : 'error'}).`,
    );
  }

  const closed = once(server, 'close');
  const stop = () => {
    lifetime.abort(new Error('The helper is stopping.'));
    server.close();
    server.closeAllConnections();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  stdout.write(`Ready at http://${LISTEN_HOST}:${port}${MCP_PATH}\n`);
  try {
    await closed;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
