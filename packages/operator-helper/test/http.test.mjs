import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { Agent, createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  discovery,
  freePort,
  legacyToolList,
  modernToolList,
  startRelay,
} from './relay.fixture.mjs';

const binary = fileURLToPath(new URL('../dist/helper.mjs', import.meta.url));
const testOptions = { timeout: 20_000 };
const token = randomBytes(32).toString('hex');
const MiB = 1_048_576;

async function homeDirectory(t) {
  const home = await mkdtemp(join(tmpdir(), 'operator-helper-http-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

function launch(t, home, args, env = {}) {
  const childEnv = { ...process.env, HOME: home, USERPROFILE: home };
  delete childEnv.DEVCHAIN_HELPER_OFFER;
  delete childEnv.DEVCHAIN_HELPER_HTTP_TOKEN;
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete childEnv[name];
    else childEnv[name] = value;
  }
  const child = spawn(process.execPath, [binary, ...args], { env: childEnv, stdio: 'pipe' });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (data) => (stdout += data));
  child.stderr.on('data', (data) => (stderr += data));
  const closed = once(child, 'close').then(([code, signal]) => ({
    code,
    signal,
    stdout,
    stderr,
  }));
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  return { child, closed, output: () => stdout };
}

async function enroll(t, home, relay) {
  const { child, closed } = launch(t, home, ['enroll'], { DEVCHAIN_HELPER_OFFER: relay.offer });
  child.stdin.end();
  const result = await closed;
  assert.equal(result.code, 0, result.stderr);
  relay.helpers.values().next().value.state = 'approved';
}

/** Starts serve-http and waits for its ready line. */
async function serveHttp(t, home, relay) {
  const port = await freePort();
  const args = ['serve-http', '--instance', relay.instanceId, '--port', String(port)];
  const helper = launch(t, home, args, { DEVCHAIN_HELPER_HTTP_TOKEN: token });
  const ready = `Ready at http://127.0.0.1:${port}/mcp\n`;
  await new Promise((resolve, reject) => {
    helper.child.stdout.on('data', () => helper.output() === ready && resolve());
    helper.closed.then(({ stderr }) => reject(new Error(`serve-http exited: ${stderr}`)));
  });
  return { ...helper, port };
}

const baseHeaders = (port) => ({
  host: `127.0.0.1:${port}`,
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
});

/**
 * One HTTP exchange. `headers` is an object merged over the valid defaults, where `undefined`
 * removes a header, or a raw [name, value, …] array sent as is.
 */
function post(
  port,
  { body, headers = {}, method = 'POST', path = '/mcp', agent, signal } = {},
) {
  const merged = Array.isArray(headers)
    ? headers
    : Object.entries({ ...baseHeaders(port), ...headers })
        .filter(([, value]) => value !== undefined)
        .flat();
  const payload =
    typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: '127.0.0.1', port, method, path, headers: merged, agent: agent ?? false, signal },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: response.statusCode,
            headers: response.headers,
            text,
            json: text ? JSON.parse(text) : undefined,
          });
        });
      },
    );
    request.on('error', reject);
    request.end(body === undefined ? undefined : payload);
  });
}

const modernMeta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'fixture', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};
const modernHeaders = (method, name) => ({
  'mcp-protocol-version': '2026-07-28',
  'mcp-method': method,
  ...(name === undefined ? {} : { 'mcp-name': name }),
});
const legacy = { 'mcp-protocol-version': '2025-11-25' };

function rpc(id, method, params = {}) {
  return { jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params };
}

const read = (id, params = {}) =>
  rpc(id, 'tools/call', {
    name: 'devchain_operations_read',
    arguments: { operation: 'projects.list' },
    ...params,
  });
const write = (id) =>
  rpc(id, 'tools/call', {
    name: 'devchain_operations_write',
    arguments: { operation: 'projects.list' },
  });

const callFrames = (relay) => relay.received.filter(({ frame }) => frame.op === 'call');

test('serve-http fails before it listens', testOptions, async (t) => {
  const home = await homeDirectory(t);
  const relay = await startRelay(t);
  await enroll(t, home, relay);
  const port = await freePort();
  const busy = createServer();
  busy.listen(port, '127.0.0.1');
  await once(busy, 'listening');
  t.after(() => busy.close());
  const missingProfile = '00000000-0000-4000-8000-000000000000';
  const valid = ['--instance', relay.instanceId, '--port', String(port + 1)];
  const usage = /^Usage/;
  const portError = /Choose a port from 1 to 65535/;
  const tokenError = /Set DEVCHAIN_HELPER_HTTP_TOKEN to 64 hex characters/;

  const cases = [
    [['--instance', relay.instanceId], {}, usage],
    [['--port', String(port)], {}, usage],
    [[...valid, '--port', String(port)], {}, usage],
    [[...valid, '--token', token], {}, usage],
    [['--instance', '--port', String(port)], {}, usage],
    ...['0', '65536', '080', '1.5', ' 80', 'http'].map((value) => [
      ['--instance', relay.instanceId, '--port', value],
      {},
      portError,
    ]),
    [valid, { DEVCHAIN_HELPER_HTTP_TOKEN: undefined }, tokenError],
    [valid, { DEVCHAIN_HELPER_HTTP_TOKEN: token.slice(1) }, tokenError],
    [valid, { DEVCHAIN_HELPER_HTTP_TOKEN: `${token.slice(1)}g` }, tokenError],
    [['--instance', 'home', '--port', String(port + 1)], {}, /Invalid Home instance ID/],
    [
      ['--instance', missingProfile, '--port', String(port + 1)],
      {},
      /No DevChain helper profile/,
    ],
    [['--instance', relay.instanceId, '--port', String(port)], {}, /Port \d+ is in use/],
  ];
  for (const [args, env, error] of cases) {
    const { child, closed } = launch(t, home, ['serve-http', ...args], {
      DEVCHAIN_HELPER_HTTP_TOKEN: token,
      ...env,
    });
    child.stdin.end();
    const result = await closed;
    assert.equal(result.code, 1, args.join(' '));
    assert.equal(result.stdout, '', args.join(' '));
    assert.match(result.stderr, error, args.join(' '));
    assert(!result.stderr.includes(token));
  }

  const profile = join(home, '.devchain-helper', relay.instanceId);
  await writeFile(join(profile, 'identity.json'), '{', { mode: 0o600 });
  const { child, closed } = launch(t, home, ['serve-http', ...valid], {
    DEVCHAIN_HELPER_HTTP_TOKEN: token,
  });
  child.stdin.end();
  const broken = await closed;
  assert.equal(broken.code, 1);
  assert.match(broken.stderr, /identity file is invalid/);
  assert.equal(relay.received.length, 1);
});

test(
  'the admission guard refuses requests before any relay traffic',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    await enroll(t, home, relay);
    const { port, closed } = await serveHttp(t, home, relay);
    const sent = relay.received.length;
    const list = rpc(1, 'tools/list');
    const raw = (...extra) => [...Object.entries(baseHeaders(port)).flat(), ...extra];

    const cases = [
      ['no credentials', { headers: { authorization: undefined } }, 401],
      ['another token', { headers: { authorization: `Bearer ${'0'.repeat(64)}` } }, 401],
      ['a short token', { headers: { authorization: `Bearer ${token.slice(2)}` } }, 401],
      ['a Basic scheme', { headers: { authorization: `Basic ${token}` } }, 401],
      ['an Origin header', { headers: { origin: `http://127.0.0.1:${port}` } }, 403],
      ['a host name', { headers: { host: `localhost:${port}` } }, 403],
      ['another port', { headers: { host: `127.0.0.1:${port + 1}` } }, 403],
      ['a repeated Authorization', { headers: raw('Authorization', `Bearer ${token}`) }, 400],
      ['a repeated Host', { headers: raw('Host', `127.0.0.1:${port}`) }, 400],
      ['a repeated Mcp-Method', { headers: raw('Mcp-Method', 'a', 'mcp-method', 'a') }, 400],
      ['a query', { path: '/mcp?session=1' }, 404],
      ['another path', { path: '/mcp/' }, 404],
      ['GET', { method: 'GET', body: undefined }, 405],
      ['DELETE', { method: 'DELETE', body: undefined }, 405],
      ['OPTIONS', { method: 'OPTIONS', body: undefined }, 405],
      ['a text body', { headers: { 'content-type': 'text/plain' } }, 415],
      [
        'a Latin-1 body',
        { headers: { 'content-type': 'application/json; charset=latin1' } },
        415,
      ],
      ['JSON only', { headers: { accept: 'application/json' } }, 406],
      ['refused SSE', { headers: { accept: 'application/json, text/event-stream;q=0' } }, 406],
      ['a large declared body', { headers: { 'content-length': String(MiB + 1) } }, 413],
      [
        'a large streamed body',
        { body: `[${' '.repeat(MiB)}]`, headers: { 'transfer-encoding': 'chunked' } },
        413,
      ],
      ['invalid UTF-8', { body: Buffer.from([0x7b, 0xff, 0x7d]) }, 400, -32700],
      ['invalid JSON', { body: '{' }, 400, -32700],
      ['a batch', { body: [list] }, 400, -32600],
      ['a response', { body: { jsonrpc: '2.0', id: 1, result: {} } }, 400, -32600],
      ['a request with a result', { body: { ...list, result: {} } }, 400, -32600],
      ['array params', { body: { ...list, params: [] } }, 400, -32600],
      ['a request without an ID', { body: rpc(undefined, 'tools/list') }, 400, -32600],
      ['a null ID', { body: { ...list, id: null } }, 400, -32600],
      [
        'a modern request without a version header',
        {
          body: rpc(1, 'tools/list', { _meta: modernMeta }),
          headers: { 'mcp-method': 'tools/list' },
        },
        400,
        -32020,
      ],
      [
        'a modern request without Mcp-Method',
        {
          body: rpc(1, 'tools/list', { _meta: modernMeta }),
          headers: { 'mcp-protocol-version': '2026-07-28' },
        },
        400,
        -32020,
      ],
      [
        'a modern call without Mcp-Name',
        { body: read(1, { _meta: modernMeta }), headers: modernHeaders('tools/call') },
        400,
        -32020,
      ],
      [
        'another Mcp-Name',
        {
          body: read(1, { _meta: modernMeta }),
          headers: modernHeaders('tools/call', 'devchain_operations_write'),
        },
        400,
        -32020,
      ],
      [
        'an invalid Base64 Mcp-Name',
        {
          body: read(1, { _meta: modernMeta }),
          headers: modernHeaders('tools/call', '=?base64?a?='),
        },
        400,
        -32020,
      ],
      [
        'a legacy call with another Mcp-Name',
        { body: read(1), headers: { ...legacy, 'mcp-name': 'devchain_operations_write' } },
        400,
        -32020,
      ],
      [
        'another Mcp-Method',
        { body: list, headers: { ...legacy, 'mcp-method': 'tools/call' } },
        400,
        -32020,
      ],
      [
        'a header and _meta version mismatch',
        {
          body: rpc(1, 'tools/list', { _meta: modernMeta }),
          headers: { ...modernHeaders('tools/list'), 'mcp-protocol-version': '2025-11-25' },
        },
        400,
        -32020,
      ],
      [
        'a modern header without _meta',
        { body: list, headers: modernHeaders('tools/list') },
        400,
        -32602,
      ],
      [
        'initialize with a modern header',
        {
          body: rpc(1, 'initialize', { protocolVersion: '2025-11-25' }),
          headers: modernHeaders('initialize'),
        },
        400,
        -32020,
      ],
      [
        'a missing client capability envelope',
        {
          body: rpc(1, 'tools/list', {
            _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
          }),
          headers: modernHeaders('tools/list'),
        },
        400,
        -32602,
      ],
      [
        'an unknown modern version',
        {
          body: rpc(1, 'tools/list', {
            _meta: { ...modernMeta, 'io.modelcontextprotocol/protocolVersion': '2027-01-01' },
          }),
          headers: { ...modernHeaders('tools/list'), 'mcp-protocol-version': '2027-01-01' },
        },
        400,
        -32022,
      ],
      [
        'an unknown legacy version',
        { body: list, headers: { 'mcp-protocol-version': '2025-01-01' } },
        400,
        -32022,
      ],
    ];
    for (const [name, options, status, code] of cases) {
      const response = await post(port, { body: list, ...options });
      assert.equal(response.status, status, name);
      assert.equal(response.headers['access-control-allow-origin'], undefined, name);
      if (status === 401) assert.equal(response.headers['www-authenticate'], 'Bearer', name);
      if (status === 405) assert.equal(response.headers.allow, 'POST', name);
      if (code !== undefined) assert.equal(response.json.error.code, code, name);
      assert(!response.text.includes(token), name);
    }
    assert.equal(relay.received.length, sent);

    // The documented readiness probe: a POST without credentials.
    const probe = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST' });
    assert.equal(probe.status, 401);
    await probe.body?.cancel();
    assert.equal(relay.received.length, sent);
    assert.equal(closed.constructor, Promise);
  },
);

test(
  'legacy and modern clients get Home answers through sealed headers derived from the body',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    await enroll(t, home, relay);
    const { port, closed, child } = await serveHttp(t, home, relay);
    const initialized = await post(port, {
      body: rpc(1, 'initialize', { protocolVersion: '2025-11-25' }),
    });
    assert.equal(initialized.status, 200);
    assert.equal(initialized.headers['content-type'], 'application/json');
    assert.equal(initialized.headers['mcp-session-id'], undefined);
    assert.equal(initialized.json.result.serverInfo.name, 'fixture Home');
    const notified = await post(port, {
      body: rpc(undefined, 'notifications/initialized'),
      headers: { ...legacy, 'mcp-session-id': 'ignored' },
    });
    assert.deepEqual([notified.status, notified.text], [202, '']);
    assert.deepEqual((await post(port, { body: rpc(2, 'ping'), headers: legacy })).json, {
      jsonrpc: '2.0',
      id: 2,
      result: { content: [{ type: 'text', text: 'home result' }] },
    });
    assert.deepEqual(
      (await post(port, { body: rpc('three', 'tools/list'), headers: legacy })).json,
      { jsonrpc: '2.0', id: 'three', result: legacyToolList },
    );
    const legacyCall = read(4);
    assert.equal(
      (await post(port, { body: legacyCall, headers: legacy })).json.result.content[0].text,
      'home result',
    );

    const modernDiscover = rpc(5, 'server/discover', { _meta: modernMeta });
    assert.deepEqual(
      (await post(port, { body: modernDiscover, headers: modernHeaders('server/discover') }))
        .json.result,
      discovery,
    );
    assert.deepEqual(
      (
        await post(port, {
          body: rpc(6, 'tools/list', { _meta: modernMeta }),
          headers: modernHeaders('tools/list'),
        })
      ).json.result,
      modernToolList,
    );
    const encodedName = `=?base64?${Buffer.from('devchain_operations_read').toString('base64')}?=`;
    const modernCall = read(7, { _meta: modernMeta });
    const called = await post(port, {
      body: modernCall,
      headers: { ...modernHeaders('tools/call', encodedName), 'x-forwarded-for': '10.0.0.1' },
    });
    assert.equal(called.json.result.content[0].text, 'home result');

    relay.helpers.values().next().value.state = 'pending';
    const pending = await post(port, { body: write(8), headers: legacy });
    assert.equal(pending.status, 200);
    assert.match(pending.json.error.message, /Waiting for approval in DevChain/);

    const sealed = Object.fromEntries(
      callFrames(relay).map(({ plaintext }) => [
        plaintext.body.id ?? 'notification',
        plaintext,
      ]),
    );
    assert.deepEqual(sealed[4].body, legacyCall);
    assert.deepEqual(sealed[4].headers, {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-method': 'tools/call',
      'mcp-protocol-version': '2025-11-25',
      'mcp-name': 'devchain_operations_read',
    });
    assert.deepEqual(sealed[1].headers, {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-method': 'initialize',
    });
    assert.deepEqual(sealed[7].body, modernCall);
    assert.deepEqual(sealed[7].headers, {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-method': 'tools/call',
      'mcp-protocol-version': '2026-07-28',
      'mcp-name': 'devchain_operations_read',
    });
    assert.equal(sealed.notification.body.method, 'notifications/initialized');
    const forwarded = callFrames(relay).map(({ plaintext }) => String(plaintext.body.id));
    assert.deepEqual(
      forwarded.sort(),
      ['1', 'undefined', '2', 'three', '4', '5', '6', '7', '8'].sort(),
    );
    assert(!JSON.stringify(relay.received).includes(token));

    child.kill('SIGTERM');
    const result = await closed;
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, '');
  },
);

test(
  'offline answers come from the cache only for checked supported revisions',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    await enroll(t, home, relay);
    const { port } = await serveHttp(t, home, relay);
    await post(port, { body: rpc(1, 'tools/list'), headers: legacy });
    await post(port, {
      body: rpc(2, 'tools/list', { _meta: modernMeta }),
      headers: modernHeaders('tools/list'),
    });

    relay.offline = true;
    const initialized = await post(port, {
      body: rpc(3, 'initialize', { protocolVersion: '2024-01-01' }),
    });
    assert.equal(initialized.status, 200);
    assert.deepEqual(initialized.json.result.serverInfo, {
      name: 'devchain-operator-helper',
      version: 'offline',
    });
    assert.equal(initialized.json.result.protocolVersion, '2025-11-25');
    const notified = await post(port, {
      body: rpc(undefined, 'notifications/initialized'),
      headers: legacy,
    });
    assert.deepEqual([notified.status, notified.text], [202, '']);
    assert.deepEqual(
      (await post(port, { body: rpc(4, 'tools/list'), headers: legacy })).json.result,
      legacyToolList,
    );
    assert.deepEqual(
      (
        await post(port, {
          body: rpc(5, 'tools/list', { _meta: modernMeta }),
          headers: modernHeaders('tools/list'),
        })
      ).json.result,
      modernToolList,
    );
    const modernInitialize = await post(port, {
      body: rpc(6, 'initialize', { _meta: modernMeta }),
      headers: modernHeaders('initialize'),
    });
    assert.deepEqual(
      [modernInitialize.status, modernInitialize.json.error.code],
      [404, -32601],
    );

    const sent = relay.received.length;
    for (const headers of [
      modernHeaders('tools/list'),
      { 'mcp-protocol-version': '2025-01-01' },
    ]) {
      const bypass = await post(port, { body: rpc(7, 'tools/list'), headers });
      assert.equal(bypass.status, 400);
      assert.equal(bypass.json.result, undefined);
    }
    assert.equal(relay.received.length, sent);
    const offline = await post(port, { body: read(8), headers: legacy });
    assert.deepEqual(offline.json.error, { code: -32000, message: 'Home is offline.' });
  },
);

test(
  'a sealed frame over the bridge limit is refused without relay traffic',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    await enroll(t, home, relay);
    const { port } = await serveHttp(t, home, relay);
    const sent = relay.received.length;
    // 900 KB of body grows past 1 MiB once encrypted and Base64-encoded.
    const large = read(1, {
      arguments: { operation: 'projects.list', padding: 'x'.repeat(900_000) },
    });
    const response = await post(port, { body: large, headers: legacy });
    assert.equal(response.status, 413);
    assert.deepEqual(response.json, {
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32000, message: 'The MCP request is too large for DevChain.' },
    });
    assert.equal(relay.received.length, sent);
  },
);

test(
  'active calls are bounded, abandoned calls abort once, and SIGTERM closes open sockets',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    await enroll(t, home, relay);
    const { port, child, closed } = await serveHttp(t, home, relay);

    const held = [];
    const holding = new Set();
    let heldAll;
    const allHeld = new Promise((resolve) => (heldAll = resolve));
    relay.onCall = async ({ plaintext, complete }) => {
      const { promise, resolve } = Promise.withResolvers();
      held.push(resolve);
      holding.add(plaintext.body.id ?? plaintext.body.method);
      if (holding.size === 8) heldAll();
      await promise;
      return complete();
    };

    // An abandoned write is sent once and frees its slot when the client closes the request.
    const abandoned = new AbortController();
    const writeSent = post(port, { body: write(0), headers: legacy, signal: abandoned.signal });
    await new Promise((resolve) => {
      const poll = () => (callFrames(relay).length === 1 ? resolve() : setTimeout(poll, 10));
      poll();
    });
    abandoned.abort();
    await assert.rejects(writeSent);
    holding.clear();
    held.length = 0;

    const notification = post(port, {
      body: rpc(undefined, 'notifications/cancelled', { requestId: 0 }),
      headers: legacy,
    });
    const calls = Array.from({ length: 7 }, (_, index) =>
      post(port, { body: read(index + 1), headers: legacy }),
    );
    assert.equal((await notification).status, 202);
    await allHeld;
    const busy = await post(port, { body: read(8), headers: legacy });
    assert.equal(busy.status, 503);
    assert.equal(busy.headers['retry-after'], '1');

    for (const release of held) release();
    for (const [index, reply] of (await Promise.all(calls)).entries()) {
      assert.equal(reply.json.id, index + 1);
    }
    const ids = callFrames(relay).map(({ plaintext }) => plaintext.body.id ?? 'notification');
    assert.deepEqual(ids.slice().sort(), [0, 1, 2, 3, 4, 5, 6, 7, 'notification'].sort());

    // A keep-alive socket and a call waiting on the relay do not delay a clean stop.
    relay.onCall = null;
    const agent = new Agent({ keepAlive: true });
    t.after(() => agent.destroy());
    assert.equal(
      (await post(port, { body: rpc(9, 'ping'), headers: legacy, agent })).status,
      200,
    );
    relay.onCall = () => null;
    const waiting = post(port, { body: read(10), headers: legacy }).catch((error) => error);
    await new Promise((resolve) => {
      const poll = () =>
        callFrames(relay).some(({ plaintext }) => plaintext.body.id === 10)
          ? resolve()
          : setTimeout(poll, 10);
      poll();
    });
    const stopping = performance.now();
    child.kill('SIGTERM');
    const result = await closed;
    assert.equal(result.code, 0, result.stderr);
    assert(performance.now() - stopping < 2_000);
    assert((await waiting) instanceof Error);
    assert.equal(
      callFrames(relay).filter(({ plaintext }) => plaintext.body.id === 10).length,
      1,
    );
  },
);

test('serve-http holds at most three waiting change reads', testOptions, async (t) => {
  const home = await homeDirectory(t);
  const relay = await startRelay(t);
  await enroll(t, home, relay);
  const { port } = await serveHttp(t, home, relay);
  const held = new Map();
  const forwarded = new Map();
  let arrived;
  relay.onCall = async ({ plaintext, complete }) => {
    const { id, params } = plaintext.body;
    const waitMs = params.arguments.query?.waitMs;
    forwarded.set(id, waitMs);
    if (waitMs) {
      const { promise, resolve } = Promise.withResolvers();
      held.set(id, resolve);
      arrived();
      await promise;
    }
    return complete();
  };
  const changes = (id) =>
    post(port, {
      headers: legacy,
      body: read(id, {
        arguments: { operation: 'projects.get-changes', query: { waitMs: 20_000 } },
      }),
    });
  /** Resolves once the relay holds the read; the answer stays wrapped so it is not awaited. */
  const hold = async (id) => {
    const reached = new Promise((resolve) => (arrived = resolve));
    const reply = changes(id);
    await reached;
    return { reply };
  };

  const waiting = [await hold(1), await hold(2), await hold(3)];
  assert.equal((await changes(4)).status, 200);
  assert.equal((await post(port, { headers: legacy, body: write(5) })).status, 200);
  assert.deepEqual(
    [1, 2, 3, 4].map((id) => forwarded.get(id)),
    [20_000, 20_000, 20_000, 0],
  );

  // An answered wait gives its place to the next one.
  held.get(1)();
  assert.equal((await waiting[0].reply).status, 200);
  waiting.push(await hold(6));
  assert.equal(forwarded.get(6), 20_000);
  for (const release of held.values()) release();
  await Promise.all(waiting.map(({ reply }) => reply));
});
