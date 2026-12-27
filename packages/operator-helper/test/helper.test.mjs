import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  base64UrlToBytes,
  encodeOperatorHelperOffer,
  generateX25519KeyPair,
  OperatorReplayChecker,
  parseOperatorHelperOffer,
} from '@devchain/shared';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import {
  discovery,
  freePort,
  importSource,
  legacyToolList,
  modernToolList,
  startRelay,
} from './relay.fixture.mjs';

const binary = fileURLToPath(new URL('../dist/helper.mjs', import.meta.url));
const testOptions = { timeout: 15_000 };

async function homeDirectory(t) {
  const home = await mkdtemp(join(tmpdir(), 'operator-helper-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

function launch(t, home, args, { offer, executable = binary, nodeArgs = [] } = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.DEVCHAIN_HELPER_OFFER;
  if (offer !== undefined) env.DEVCHAIN_HELPER_OFFER = offer;
  const child = spawn(process.execPath, [...nodeArgs, executable, ...args], {
    env,
    stdio: 'pipe',
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (data) => (stdout += data.toString('utf8')));
  child.stderr.on('data', (data) => (stderr += data.toString('utf8')));
  const closed = once(child, 'close').then(([code, signal]) => ({
    code,
    signal,
    stdout,
    stderr,
  }));
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  return { child, closed };
}

async function run(t, home, args, { offer, input, executable } = {}) {
  const { child, closed } = launch(t, home, args, { offer, executable });
  child.stdin.end(input);
  return closed;
}

async function enroll(t, home, relay, options = { offer: relay.offer }) {
  const result = await run(t, home, ['enroll'], options);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  return result.stdout;
}

function openStdio(t, home, nodeArgs) {
  const { child, closed } = launch(t, home, ['serve'], { nodeArgs });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  t.after(() => lines.close());
  return {
    async send(message, deadline) {
      return this.sendLine(JSON.stringify(message), deadline);
    },
    async sendLine(line, deadline) {
      const signal = typeof deadline === 'number' ? AbortSignal.timeout(deadline) : deadline;
      const read = once(lines, 'line', { signal });
      child.stdin.write(line + '\n');
      return Promise.race([
        read.then(([line]) => JSON.parse(line)),
        closed.then(({ stderr }) => {
          throw new Error(`Helper exited before a reply: ${stderr}`);
        }),
      ]);
    },
    write(message) {
      child.stdin.write(JSON.stringify(message) + '\n');
    },
    async readStderr(timeout) {
      const [chunk] = await once(child.stderr, 'data', {
        signal: AbortSignal.timeout(timeout),
      });
      return chunk.toString('utf8');
    },
    async close() {
      child.stdin.end();
      const result = await closed;
      assert.equal(result.code, 0, result.stderr);
      return result;
    },
  };
}

/** Name and inode of each profile file: an atomic cache write replaces the inode. */
async function profileFiles(directory) {
  const names = (await readdir(directory)).sort();
  return Promise.all(
    names.map(async (name) => [name, (await stat(join(directory, name))).ino]),
  );
}

function rpc(id, method, params = {}) {
  return { jsonrpc: '2.0', id, method, params };
}

function tool(id, name) {
  return rpc(id, 'tools/call', { name, arguments: { operation: 'projects.list' } });
}

function read(id, fields = {}) {
  return rpc(id, 'tools/call', {
    name: 'devchain_operations_read',
    arguments: { operation: 'projects.list', ...fields },
  });
}

function changes(id, query, fields = {}) {
  return read(id, { operation: 'projects.get-changes', query, ...fields });
}

function toolError(reply) {
  assert.equal(reply.result.isError, true);
  return JSON.parse(reply.result.content[0].text);
}

const initialize = rpc(1, 'initialize', { protocolVersion: '2025-11-25' });
const modern = {
  _meta: {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'fixture', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': {},
  },
};

const clients = {
  legacy: { handshake: initialize, list: rpc(2, 'tools/list') },
  modern: { handshake: rpc(1, 'server/discover', modern), list: rpc(2, 'tools/list', modern) },
};

async function modernWireCodec() {
  let server;
  const handler = createMcpHandler(
    () => (server = new Server({ name: 'fixture', version: '1' })),
    { legacy: 'reject', responseMode: 'json' },
  );
  const response = await handler.fetch(
    new Request('http://localhost/operator/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'mcp-method': 'server/discover',
        'mcp-protocol-version': '2026-07-28',
      },
    }),
    { parsedBody: clients.modern.handshake },
  );
  assert.equal(response.status, 200);
  await response.text();
  assert(server);
  const codec = server._wireCodec();
  assert.equal(codec.era, '2026-07-28');
  return codec;
}

function replyIds(stdout) {
  const lines = stdout.split('\n');
  assert.equal(lines.pop(), '');
  return lines.map((line) => {
    const answer = JSON.parse(line);
    assert.equal(answer.jsonrpc, '2.0');
    assert.notEqual('result' in answer, 'error' in answer);
    return answer.id;
  });
}

test(
  'parallel first enrollment preserves one private identity and prints the same approval',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);

    const [first, second] = await Promise.all([enroll(t, home, relay), enroll(t, home, relay)]);
    assert.equal(first, second);
    assert.match(first, /Enrollment pending\nSafety code \d{5}( \d{5}){7}/);
    assert.match(first, /Approve '.+' in DevChain: Settings → System → Operator MCP/);
    assert.match(first, /claude mcp add --transport stdio devchain-operator-helper -- /);
    assert.match(first, /codex mcp add devchain-operator-helper -- /);
    const cursor = JSON.parse(first.split('Cursor (merge into .cursor/mcp.json)\n')[1]);
    assert.deepEqual(cursor.mcpServers['devchain-operator-helper'].args.slice(-3), [
      'serve',
      '--instance',
      relay.instanceId,
    ]);
    assert(first.includes(binary));
    assert(!first.includes(relay.offer));
    assert.equal(relay.helpers.size, 1);
    assert.equal(new Set(relay.received.map(({ frame }) => frame.helperKid)).size, 1);

    const root = join(home, '.devchain-helper');
    const profile = join(root, relay.instanceId);
    const identity = join(profile, 'identity.json');
    if (process.platform !== 'win32') {
      for (const directory of [root, profile]) {
        assert.equal((await stat(directory)).mode & 0o777, 0o700);
      }
      assert.equal((await stat(identity)).mode & 0o777, 0o600);
    }
    const stored = await readFile(identity, 'utf8');
    assert.equal(JSON.parse(stored).instanceId, relay.instanceId);
    assert.equal('secret' in JSON.parse(stored), false);
    assert.deepEqual(await readdir(profile), ['identity.json']);
  },
);

test(
  'reads an offer from stdin and rejects argv without echoing the offer',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    const rejected = await run(t, home, ['enroll', relay.offer]);
    assert.equal(rejected.code, 1);
    assert.match(rejected.stderr, /stdin, never as an argument/);
    assert.equal(rejected.stdout, '');
    assert(!rejected.stderr.includes(relay.offer));
    assert.equal(relay.received.length, 0);

    await enroll(t, home, relay, { input: relay.offer + '\n' });
    const helper = relay.helpers.values().next().value;
    for (const state of ['pending', 'approved', 'denied', 'expired', 'revoked']) {
      helper.state = state;
      const result = await run(t, home, ['status', '--instance', relay.instanceId]);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout, state + '\n');
    }
  },
);

test(
  'registration from an installed bundle uses the separate absolute launcher',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    const root = join(home, '.devchain-helper');
    const library = join(root, 'lib');
    await mkdir(library, { recursive: true, mode: 0o755 });
    const executable = join(library, 'helper.mjs');
    await copyFile(binary, executable);
    const output = await enroll(t, home, relay, { offer: relay.offer, executable });
    const cursor = JSON.parse(output.split('Cursor (merge into .cursor/mcp.json)\n')[1]);
    const entry = cursor.mcpServers['devchain-operator-helper'];
    const launcher = join(root, 'bin', 'devchain-operator-helper');
    if (process.platform === 'win32') {
      assert.equal(entry.command, process.execPath);
      assert.equal(entry.args[0], launcher);
    } else {
      assert.equal(entry.command, launcher);
    }
  },
);

test(
  'transports legacy and stateless MCP requests and keeps stdout JSON-RPC only',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    await enroll(t, home, relay);
    relay.helpers.values().next().value.state = 'approved';
    const serverTime = Date.now() + 10_000;
    relay.onCall = ({ complete }) => ({ ...complete(), serverTime });
    const stdio = openStdio(t, home);
    assert.equal((await stdio.send(initialize)).result.protocolVersion, '2025-11-25');
    stdio.write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal((await stdio.send(rpc(2, 'tools/list'))).result.tools.length, 5);
    const call = tool(3, 'devchain_operations_read');
    assert.equal((await stdio.send(call)).result.content[0].text, 'home result');
    const { plaintext: legacy } = relay.received.find(
      ({ plaintext }) => plaintext.body?.id === 3,
    );
    assert.deepEqual(legacy.body, call);
    assert(legacy.ts >= serverTime);
    assert.equal(legacy.headers['mcp-protocol-version'], '2025-11-25');
    assert.equal(legacy.headers['mcp-method'], 'tools/call');
    assert.equal(legacy.headers['mcp-name'], 'devchain_operations_read');

    const discovery = rpc(4, 'server/discover', modern);
    assert.deepEqual((await stdio.send(discovery)).result.supportedVersions, ['2026-07-28']);
    const { plaintext: stateless } = relay.received.find(
      ({ plaintext }) => plaintext.body?.id === 4,
    );
    assert.deepEqual(stateless.body, discovery);
    assert.equal(stateless.headers['mcp-protocol-version'], '2026-07-28');
    assert.equal(stateless.headers['mcp-method'], 'server/discover');

    assert.deepEqual((await stdio.send(rpc(5, 'tools/list'))).result, legacyToolList);
    const { plaintext: negotiated } = relay.received.find(
      ({ plaintext }) => plaintext.body?.id === 5,
    );
    assert.equal(negotiated.headers['mcp-protocol-version'], '2025-11-25');
    const { stdout, stderr } = await stdio.close();
    assert.equal(stderr, '');
    assert.deepEqual(replyIds(stdout), [1, 2, 3, 4, 5]);
  },
);

test(
  'pending helpers can discover tools and get the matching approval code on tool calls',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    const enrollment = await enroll(t, home, relay);
    const [, safetyCode] = enrollment.match(/Safety code (.+)\n/);
    const stdio = openStdio(t, home);
    assert((await stdio.send(initialize)).result);
    assert.equal((await stdio.send(rpc(2, 'tools/list'))).result.tools.length, 5);
    assert.equal(
      (await stdio.send(tool(3, 'devchain_operations_read'))).error.message,
      `Waiting for approval in DevChain (code ${safetyCode}).`,
    );
    await stdio.close();
  },
);

test(
  'enrollment distinguishes an unreachable relay from an offline Home',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    relay.offline = true;
    const offline = await run(t, home, ['enroll'], { offer: relay.offer });
    assert.equal(offline.code, 1);
    assert.equal(offline.stderr, 'Home is offline.\n');

    const offer = encodeOperatorHelperOffer({
      ...parseOperatorHelperOffer(relay.offer),
      bridgeUrl: `http://127.0.0.1:${await freePort()}`,
    });
    const unreachable = await run(t, await homeDirectory(t), ['enroll'], { offer });
    assert.equal(unreachable.code, 1);
    assert.equal(
      unreachable.stderr,
      'Cannot reach the relay. Check network, proxy and TLS settings.\n',
    );
  },
);

test(
  'a relay error survives offline discovery without exposing the response body',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    await enroll(t, home, relay);
    relay.onStatus = relay.onCall = () => ({
      httpStatus: 502,
      clear: 'private upstream error',
    });
    const message = 'Relay returned HTTP 502.';
    const status = await run(t, home, ['status']);
    assert.equal(status.code, 1);
    assert.equal(status.stderr, message + '\n');
    const stdio = openStdio(t, home);
    assert.equal((await stdio.send(initialize)).result.serverInfo.version, 'offline');
    assert.equal((await stdio.send(rpc(2, 'tools/list'))).error.message, message);
    await stdio.close();
  },
);

for (const unavailable of ['home-offline', 'HTTP 502', 'home-offline without a VM key']) {
  test(
    `restarts with cached discovery when the bridge returns ${unavailable}`,
    testOptions,
    async (t) => {
      const home = await homeDirectory(t);
      const relay = await startRelay(t);
      if (unavailable === 'home-offline without a VM key') {
        relay.directory = { dirVersion: 1, vms: [] };
        relay.eligible = ['vm-without-key'];
      }
      await enroll(t, home, relay);
      const original = openStdio(t, home);
      await original.send(initialize);
      const legacyList = (await original.send(rpc(2, 'tools/list'))).result;
      const discovered = (await original.send(rpc(3, 'server/discover', modern))).result;
      assert.deepEqual(discovered.supportedVersions, ['2026-07-28']);
      const listed = (await original.send(rpc(4, 'tools/list', modern))).result;
      assert.equal(listed.tools.length, 5);
      await original.close();
      if (unavailable.startsWith('home-offline')) {
        relay.offline = true;
      } else {
        relay.onCall = () => ({ httpStatus: 502 });
      }

      const offline = openStdio(t, home);
      const connected = await offline.send(initialize);
      assert.equal(connected.result.serverInfo.name, 'devchain-operator-helper');
      assert.equal(connected.result.protocolVersion, initialize.params.protocolVersion);
      assert.deepEqual((await offline.send(rpc(2, 'tools/list'))).result, legacyList);
      assert.deepEqual(
        (await offline.send(rpc(3, 'server/discover', modern))).result,
        discovered,
      );
      assert.deepEqual((await offline.send(rpc(4, 'tools/list', modern))).result, listed);
      assert.equal(
        (await offline.send(tool(5, 'devchain_operations_read'))).error.message,
        unavailable === 'HTTP 502' ? 'Relay returned HTTP 502.' : 'Home is offline.',
      );
      assert.deepEqual(replyIds((await offline.close()).stdout), [1, 2, 3, 4, 5]);
    },
  );
}

test(
  'recovers cached discovery when the remembered VM loses eligibility',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    relay.directory = { dirVersion: 1, vms: [relay.addVm('vm-a', 'First VM')] };
    await enroll(t, home, relay);
    const stdio = openStdio(t, home);
    const list = (await stdio.send(rpc(1, 'tools/list'))).result;
    assert.deepEqual(list, legacyToolList);
    relay.offline = true;
    relay.eligible = ['vm-a'];
    assert.equal(
      (await stdio.send({ ...initialize, id: 2 })).result.serverInfo.name,
      'fixture vm-a',
    );

    relay.eligible = [];
    const sent = relay.frames.length;
    const admitted = relay.received.length;
    assert.deepEqual((await stdio.send(rpc(3, 'tools/list'))).result, list);
    const recheck = relay.frames.slice(sent);
    assert.deepEqual(
      recheck.map(({ recipient }) => recipient),
      ['vm-a', 'home'],
    );
    assert.notEqual(recheck[0].rid, recheck[1].rid);
    assert.equal(relay.received.length, admitted);
    assert.deepEqual((await stdio.send(rpc(4, 'tools/list'))).result, list);
    assert.equal(relay.frames.length, sent + 2);
    await stdio.close();
  },
);

test(
  'finishes fresh discovery on a healthy VM after the first VM re-keys',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    const vmA = relay.addVm('vm-a', 'First VM');
    const vmB = relay.addVm('vm-b', 'Second VM');
    relay.directory = { dirVersion: 1, vms: [vmA, vmB] };
    await enroll(t, home, relay);
    relay.helpers.values().next().value.state = 'approved';
    const rekeyed = relay.addVm('vm-a', 'First VM');
    assert.equal(rekeyed.instanceId, vmA.instanceId);
    assert.notEqual(rekeyed.kid, vmA.kid);
    relay.offline = true;
    relay.eligible = ['vm-a', 'vm-b'];

    const stdio = openStdio(t, home);
    const sent = relay.frames.length;
    const admitted = relay.received.length;
    assert.equal((await stdio.send(initialize)).result.serverInfo.name, 'fixture vm-b');
    assert.deepEqual((await stdio.send(rpc(2, 'tools/list'))).result, legacyToolList);
    assert.deepEqual(
      relay.frames.slice(sent).map(({ recipient }) => recipient),
      ['home', 'vm-a', 'vm-b', 'vm-a', 'vm-b'],
    );
    assert.deepEqual(
      relay.received
        .slice(admitted)
        .map(({ frame, plaintext }) => [frame.recipient, plaintext.body.method]),
      [
        ['vm-b', 'initialize'],
        ['vm-b', 'tools/list'],
      ],
    );

    const { promise: notified, resolve: recordNotification } = Promise.withResolvers();
    relay.onCall = ({ frame, complete }) => {
      recordNotification(frame.recipient);
      return complete();
    };
    const notification = relay.frames.length;
    stdio.write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(await notified, 'vm-b');
    assert.deepEqual(
      relay.frames.slice(notification).map(({ recipient }) => recipient),
      ['vm-a', 'vm-b'],
    );
    relay.onCall = null;

    for (const request of [
      rpc(3, 'tools/call', {
        name: 'devchain_operations_write',
        arguments: { target: { remoteId: 'vm-a' } },
      }),
      read(4, { resultId: 'vm-a:read-result', resultOffset: 32 }),
    ]) {
      const before = relay.frames.length;
      assert.equal(
        (await stdio.send(request)).error.message,
        'DevChain refused the request (HTTP 400).',
      );
      assert.deepEqual(
        relay.frames.slice(before).map(({ recipient }) => recipient),
        ['vm-a'],
      );
    }
    await stdio.close();
  },
);

test(
  'discovers on a newly eligible VM after a remembered VM disconnects',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    const vmA = relay.addVm('vm-a', 'First VM');
    const vmB = relay.addVm('vm-b', 'Second VM');
    relay.directory = { dirVersion: 1, vms: [vmA, vmB] };
    await enroll(t, home, relay);
    relay.offline = true;
    relay.eligible = ['vm-a'];
    const stdio = openStdio(t, home);
    assert.equal((await stdio.send(initialize)).result.serverInfo.name, 'fixture vm-a');

    relay.eligible = ['vm-b'];
    const sent = relay.frames.length;
    const admitted = relay.received.length;
    assert.deepEqual((await stdio.send(rpc(2, 'tools/list'))).result, legacyToolList);
    assert.deepEqual(
      relay.frames.slice(sent).map(({ recipient }) => recipient),
      ['vm-a', 'home', 'vm-b'],
    );
    assert.deepEqual(
      relay.received.slice(admitted).map(({ frame }) => frame.recipient),
      ['vm-b'],
    );

    relay.eligible = ['vm-a'];
    const before = relay.frames.length;
    assert.equal(
      (await stdio.send(tool(3, 'devchain_operations_write'))).error.message,
      'DevChain refused the request (HTTP 404).',
    );
    assert.deepEqual(
      relay.frames.slice(before).map(({ recipient }) => recipient),
      ['vm-b'],
    );
    assert.equal(relay.received.length, admitted + 1);
    await stdio.close();
  },
);

test(
  'shares the discovery deadline across a silent VM and the remaining receivers',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    const vmA = relay.addVm('vm-a', 'First VM');
    const vmB = relay.addVm('vm-b', 'Second VM');
    relay.directory = { dirVersion: 1, vms: [vmA, vmB] };
    await enroll(t, home, relay);
    const stdio = openStdio(t, home);
    const cached = (await stdio.send(rpc(1, 'tools/list'))).result;
    assert.deepEqual(cached, legacyToolList);
    relay.offline = true;
    relay.eligible = ['vm-a', 'vm-b'];
    relay.onCall = ({ frame, complete }) => (frame.recipient === 'vm-a' ? null : complete());

    const sent = relay.frames.length;
    assert.equal(
      (await stdio.send(rpc(2, 'ping'), 6_000)).result.content[0].text,
      'vm-b result',
    );
    assert.deepEqual(
      relay.frames.slice(sent).map(({ recipient }) => recipient),
      ['home', 'vm-a', 'vm-b'],
    );

    relay.onCall = () => null;
    const before = relay.frames.length;
    assert.deepEqual((await stdio.send(rpc(3, 'tools/list'), 6_000)).result, cached);
    assert.deepEqual(
      relay.frames.slice(before).map(({ recipient }) => recipient),
      ['vm-a', 'vm-b', 'home'],
    );
    await stdio.close();
  },
);

test('continues discovery after unsealed VM and bridge failures', testOptions, async (t) => {
  const home = await homeDirectory(t);
  const relay = await startRelay(t);
  relay.directory = {
    dirVersion: 1,
    vms: [relay.addVm('vm-a', 'First VM'), relay.addVm('vm-b', 'Second VM')],
  };
  await enroll(t, home, relay);
  const stdio = openStdio(t, home);
  relay.offline = true;
  relay.eligible = ['vm-a', 'vm-b'];
  assert.equal((await stdio.send(initialize)).result.serverInfo.name, 'fixture vm-a');

  for (const [index, httpStatus] of [404, 502, 504].entries()) {
    relay.onCall = ({ frame, complete }) =>
      frame.recipient === 'vm-a' ? { httpStatus } : complete();
    const sent = relay.frames.length;
    assert.equal(
      (await stdio.send(rpc(index + 2, 'ping'))).result.content[0].text,
      'vm-b result',
    );
    assert.deepEqual(
      relay.frames.slice(sent).map(({ recipient }) => recipient),
      ['vm-a', 'vm-b'],
    );
  }
  await stdio.close();
});

for (const [scenario, prepare, message, expected] of [
  [
    'unknown helper',
    (relay) => relay.helpers.clear(),
    rpc(3, 'tools/list'),
    'Not approved on home. Run the setup again.',
  ],
  [
    'an unauthenticated VM answer',
    (relay) => (relay.onCall = () => ({ httpStatus: 200, clear: {} })),
    rpc(3, 'tools/list'),
    'Could not authenticate the sealed answer from DevChain.',
  ],
  [
    'a VM routing refusal on a write',
    (relay) => (relay.eligible = []),
    rpc(3, 'tools/call', {
      name: 'devchain_operations_write',
      arguments: { target: { remoteId: 'vm-a' } },
    }),
    'DevChain refused the request (HTTP 404).',
  ],
]) {
  test(`keeps ${scenario} on the original route`, testOptions, async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    relay.directory = {
      dirVersion: 1,
      vms: [relay.addVm('vm-a', 'First VM'), relay.addVm('vm-b', 'Second VM')],
    };
    await enroll(t, home, relay);
    const stdio = openStdio(t, home);
    relay.offline = true;
    relay.eligible = ['vm-a', 'vm-b'];
    assert.equal((await stdio.send(initialize)).result.serverInfo.name, 'fixture vm-a');
    prepare(relay);
    const sent = relay.frames.length;
    assert.equal((await stdio.send(message)).error.message, expected);
    assert.deepEqual(
      relay.frames.slice(sent).map(({ recipient }) => recipient),
      ['vm-a'],
    );
    await stdio.close();
  });
}

test(
  'selects eligible VM recipients and keeps ambiguous arguments local',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    const vmA = relay.addVm('vm-a', 'First VM');
    const vmB = relay.addVm('vm-b', 'Second VM');
    relay.directory = { dirVersion: 1, vms: [vmA, vmB] };
    await enroll(t, home, relay);
    relay.helpers.values().next().value.state = 'approved';
    const stdio = openStdio(t, home);
    assert.equal((await stdio.send(initialize)).result.serverInfo.name, 'fixture Home');

    relay.offline = true;
    relay.eligible = ['vm-a', 'vm-b'];
    const firstRead = read(2, { target: { remoteId: 'vm-a' } });
    assert.equal((await stdio.send(firstRead)).result.content[0].text, 'vm-a result');
    const ready = relay.frames.slice(-2);
    assert.deepEqual(
      ready.map(({ recipient }) => recipient),
      ['home', 'vm-a'],
    );
    assert.notEqual(ready[0].rid, ready[1].rid);
    assert.deepEqual(relay.received.at(-1).plaintext.body, firstRead);
    assert.equal(
      (await stdio.send({ ...initialize, id: 3 })).result.serverInfo.name,
      'fixture vm-a',
    );

    const continuation = read(4, { resultId: 'vm-b:read-result', resultOffset: 32 });
    assert.equal((await stdio.send(continuation)).result.content[0].text, 'vm-b result');
    assert.equal(relay.frames.at(-1).recipient, 'vm-b');
    assert.deepEqual(relay.received.at(-1).plaintext.body, continuation);

    const sent = relay.frames.length;
    assert.deepEqual(toolError(await stdio.send(read(5))), {
      status: 400,
      code: 'TARGET_REQUIRED',
      message: 'Set target.remoteId to an available VM ID while home is offline.',
      details: {
        peers: [
          { remoteId: 'vm-a', name: 'First VM' },
          { remoteId: 'vm-b', name: 'Second VM' },
        ],
      },
    });
    assert.equal(relay.frames.length, sent);

    relay.offline = false;
    assert.equal(
      (await stdio.send(tool(6, 'devchain_operations_find'))).result.content[0].text,
      'home result',
    );
    assert.deepEqual(
      relay.frames.slice(-2).map(({ recipient }) => recipient),
      ['vm-a', 'home'],
    );
    assert.notEqual(relay.frames.at(-2).rid, relay.frames.at(-1).rid);
    assert.equal((await stdio.send(read(7))).result.content[0].text, 'home result');
    assert.equal(relay.frames.at(-1).recipient, 'home');
    await stdio.close();
  },
);

test(
  'remembers both route changes without resending writes or destroys',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    relay.directory = { dirVersion: 1, vms: [relay.addVm('vm-a', 'First VM')] };
    await enroll(t, home, relay);
    relay.helpers.values().next().value.state = 'approved';
    const stdio = openStdio(t, home);
    const sent = relay.frames.length;
    const admitted = relay.received.length;
    relay.offline = true;
    relay.eligible = ['vm-a'];

    const retry = {
      status: 503,
      code: 'HOME_OFFLINE_RETRY',
      message: 'Home went offline. Read the state, then retry.',
      details: null,
    };
    assert.deepEqual(toolError(await stdio.send(tool(1, 'devchain_operations_write'))), retry);
    assert.equal(relay.frames.length, sent + 1);
    assert.equal(relay.received.length, admitted);
    assert.equal((await stdio.send(read(2))).result.content[0].text, 'vm-a result');
    assert.equal(
      (await stdio.send(tool(3, 'devchain_operations_write'))).result.content[0].text,
      'vm-a result',
    );

    relay.offline = false;
    assert.deepEqual(
      toolError(await stdio.send(tool(4, 'devchain_operations_destroy'))),
      retry,
    );
    assert.equal(relay.frames.length, sent + 4);
    assert.equal(relay.received.length, admitted + 2);
    assert.equal((await stdio.send(read(5))).result.content[0].text, 'home result');
    assert.deepEqual(
      relay.frames.slice(sent).map(({ recipient }) => recipient),
      ['home', 'vm-a', 'vm-a', 'vm-a', 'home'],
    );
    assert.equal(new Set(relay.frames.slice(sent).map(({ rid }) => rid)).size, 5);
    assert.deepEqual(
      relay.received.slice(admitted).map(({ plaintext }) => plaintext.body.id),
      [2, 3, 5],
    );
    await stdio.close();
  },
);

for (const name of ['legacy', 'modern']) {
  test(
    `keeps the ${name} MCP result shape for local routing errors`,
    testOptions,
    async (t) => {
      const home = await homeDirectory(t);
      const relay = await startRelay(t);
      const vms = [relay.addVm('vm-a', 'First VM'), relay.addVm('vm-b', 'Second VM')];
      relay.directory = { dirVersion: 1, vms };
      await enroll(t, home, relay);
      relay.helpers.values().next().value.state = 'approved';
      const stdio = openStdio(t, home);
      assert((await stdio.send(clients[name].handshake)).result);
      const codec = name === 'modern' ? await modernWireCodec() : null;
      const withRevision = (message) =>
        codec ? { ...message, params: { ...message.params, ...modern } } : message;

      relay.offline = true;
      relay.eligible = ['vm-a', 'vm-b'];
      for (const [message, code] of [
        [withRevision(tool(2, 'devchain_operations_write')), 'HOME_OFFLINE_RETRY'],
        [withRevision(read(3)), 'TARGET_REQUIRED'],
      ]) {
        const reply = await stdio.send(message);
        assert.equal(toolError(reply).code, code);
        if (codec) {
          const decoded = codec.decodeResult('tools/call', reply.result);
          assert.equal(decoded.kind, 'complete', decoded.error?.message);
          assert.equal(decoded.result.isError, true);
        } else {
          assert(!('resultType' in reply.result));
        }
      }
      await stdio.close();
    },
  );
}

test(
  'refreshes the directory through Home status after a key rotation',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    const old = relay.addVm('vm-a', 'First VM');
    relay.directory = { dirVersion: 1, vms: [old] };
    await enroll(t, home, relay);
    const rekeyed = relay.addVm('vm-a', 'First VM');
    assert.equal(rekeyed.instanceId, old.instanceId);
    assert.notEqual(rekeyed.kid, old.kid);
    relay.directory = { dirVersion: 2, vms: [rekeyed] };
    const stdio = openStdio(t, home);
    assert.equal((await stdio.send(initialize)).result.serverInfo.name, 'fixture Home');
    assert.deepEqual(
      relay.frames.slice(-2).map(({ op, recipient }) => [op, recipient]),
      [
        ['call', 'home'],
        ['status', 'home'],
      ],
    );
    relay.directory = { dirVersion: 1, vms: [old] };
    const sent = relay.frames.length;
    const stale = await stdio.send({ ...initialize, id: 2 });
    assert.match(stale.error.message, /older VM directory version/);
    assert.equal(relay.frames.length, sent + 1);
    await stdio.close();

    relay.offline = true;
    relay.eligible = ['vm-a'];
    const restarted = openStdio(t, home);
    assert.equal((await restarted.send(initialize)).result.serverInfo.name, 'fixture vm-a');
    assert.deepEqual(
      relay.frames.slice(-2).map(({ recipient }) => recipient),
      ['home', 'vm-a'],
    );
    await restarted.close();
  },
);

test('parallel status writers leave the newer directory readable', testOptions, async (t) => {
  const home = await homeDirectory(t);
  const relay = await startRelay(t);
  relay.directory = { dirVersion: 1, vms: [] };
  await enroll(t, home, relay);
  const vm = relay.addVm('vm-a', 'New VM');
  relay.directory = { dirVersion: 2, vms: [] };

  // Hold the real rename after the older process has checked the directory and written its temp file.
  const pauseRename = `import fs from 'node:fs/promises';
    import { once } from 'node:events';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.rename;
    fs.rename = async (temporary, destination) => {
      if (destination.endsWith('directory-2.json')) {
        const resume = once(process.stdin, 'data');
        process.stderr.write('ready\\n');
        await resume;
        process.stdin.pause();
      }
      return rename(temporary, destination);
    };
    syncBuiltinESMExports();`;
  const older = launch(t, home, ['status'], {
    nodeArgs: ['--import', `data:text/javascript,${encodeURIComponent(pauseRename)}`],
  });
  assert.equal((await once(older.child.stderr, 'data'))[0].toString().trim(), 'ready');
  const newer = { dirVersion: 3, vms: [vm] };
  relay.directory = newer;
  const winner = await run(t, home, ['status']);
  assert.equal(winner.code, 0, winner.stderr);
  older.child.stdin.end('publish\n');
  const refused = await older.closed;
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /older VM directory version/);

  const profile = join(home, '.devchain-helper', relay.instanceId);
  assert.deepEqual((await readdir(profile)).sort(), ['directory-3.json', 'identity.json']);
  const latest = join(profile, 'directory-3.json');
  assert.deepEqual(JSON.parse(await readFile(latest, 'utf8')), newer);
  if (process.platform !== 'win32') assert.equal((await stat(latest)).mode & 0o777, 0o600);
  relay.directory = { dirVersion: 2, vms: [] };
  const rollback = await run(t, home, ['status']);
  assert.equal(rollback.code, 1);
  assert.match(rollback.stderr, /older VM directory version/);
  assert.deepEqual(JSON.parse(await readFile(latest, 'utf8')), newer);
});

test(
  'keeps an authenticated write result when its directory refresh loses a version race',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    relay.directory = { dirVersion: 1, vms: [] };
    await enroll(t, home, relay);
    relay.helpers.values().next().value.state = 'approved';
    relay.directory = { dirVersion: 2, vms: [] };
    const stdio = openStdio(t, home);
    const { promise: refreshing, resolve: startRefresh } = Promise.withResolvers();
    const { promise: resume, resolve: finishRefresh } = Promise.withResolvers();
    relay.onStatus = async () => {
      relay.onStatus = null;
      startRefresh();
      await resume;
    };

    const sent = relay.received.length;
    const outcome = stdio.send(tool(1, 'devchain_operations_write'));
    await Promise.race([
      refreshing,
      outcome.then(() => assert.fail('Expected a directory refresh')),
    ]);
    const newer = { dirVersion: 3, vms: [relay.addVm('vm-a', 'New VM')] };
    relay.directory = newer;
    try {
      const status = await run(t, home, ['status']);
      assert.equal(status.code, 0, status.stderr);
    } finally {
      finishRefresh();
    }

    assert.deepEqual(await outcome, {
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: 'home result' }] },
    });
    assert.deepEqual(
      relay.received.slice(sent).map(({ frame }) => frame.op),
      ['call', 'status', 'status'],
    );
    const profile = join(home, '.devchain-helper', relay.instanceId);
    assert.deepEqual((await readdir(profile)).sort(), ['directory-3.json', 'identity.json']);
    assert.deepEqual(
      JSON.parse(await readFile(join(profile, 'directory-3.json'), 'utf8')),
      newer,
    );
    await stdio.close();
  },
);

for (const [scenario, toolName, failRefresh, ops] of [
  [
    'a refused status probe',
    'devchain_operations_destroy',
    (relay) => (relay.onStatus = () => ({ httpStatus: 429 })),
    ['call', 'status'],
  ],
  [
    'an unreadable directory cache',
    'devchain_operations_write',
    (_relay, profile) => mkdir(join(profile, 'directory-2.json')),
    ['call'],
  ],
]) {
  test(`keeps the authenticated result after ${scenario}`, testOptions, async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    const original = { dirVersion: 1, vms: [] };
    relay.directory = original;
    await enroll(t, home, relay);
    relay.helpers.values().next().value.state = 'approved';
    relay.directory = { dirVersion: 2, vms: [] };
    const profile = join(home, '.devchain-helper', relay.instanceId);
    await failRefresh(relay, profile);

    const stdio = openStdio(t, home);
    const sent = relay.received.length;
    assert.deepEqual(await stdio.send(tool(1, toolName)), {
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: 'home result' }] },
    });
    assert.deepEqual(
      relay.received.slice(sent).map(({ frame }) => frame.op),
      ops,
    );
    assert.deepEqual(
      JSON.parse(await readFile(join(profile, 'directory-1.json'), 'utf8')),
      original,
    );
    await stdio.close();
  });
}

for (const [name, { handshake, list }] of Object.entries(clients)) {
  test(
    `offline ${name} startup completes within one six-second window`,
    testOptions,
    async (t) => {
      const home = await homeDirectory(t);
      const relay = await startRelay(t);
      await enroll(t, home, relay);
      const original = openStdio(t, home);
      assert((await original.send(handshake)).result);
      const listed = (await original.send(list)).result;
      assert(listed);
      await original.close();

      relay.onCall = () => null;
      const attempts = relay.received.length;
      const offline = openStdio(t, home);
      const deadline = AbortSignal.timeout(6_000);
      const connected = (await offline.send(handshake, deadline)).result;
      if (name === 'legacy') {
        assert.equal(connected.protocolVersion, '2025-11-25');
        offline.write({ jsonrpc: '2.0', method: 'notifications/initialized' });
      } else {
        assert.deepEqual(connected, discovery);
      }
      assert.deepEqual((await offline.send(list, deadline)).result, listed);
      assert(
        !relay.received
          .slice(attempts)
          .some(({ plaintext }) => plaintext.body.method === 'tools/list'),
      );
      assert.deepEqual(replyIds((await offline.close()).stdout), [1, 2]);
    },
  );

  test(
    `offline ${name} startup waits once for a silent eligible VM`,
    testOptions,
    async (t) => {
      const home = await homeDirectory(t);
      const relay = await startRelay(t);
      relay.directory = { dirVersion: 1, vms: [relay.addVm('vm-a', 'First VM')] };
      await enroll(t, home, relay);
      const original = openStdio(t, home);
      assert((await original.send(handshake)).result);
      const listed = (await original.send(list)).result;
      assert(listed);
      await original.close();

      relay.offline = true;
      relay.eligible = ['vm-a'];
      relay.onCall = ({ frame, complete }) => (frame.recipient === 'vm-a' ? null : complete());
      const sent = relay.frames.length;
      const offline = openStdio(t, home);
      const deadline = AbortSignal.timeout(6_000);
      const connected = (await offline.send(handshake, deadline)).result;
      if (name === 'legacy') {
        assert.equal(connected.protocolVersion, '2025-11-25');
        offline.write({ jsonrpc: '2.0', method: 'notifications/initialized' });
      } else {
        assert.deepEqual(connected, discovery);
      }
      assert.deepEqual((await offline.send(list, deadline)).result, listed);
      assert.deepEqual(
        relay.frames.slice(sent).map(({ recipient }) => recipient),
        ['home', 'vm-a'],
      );
      assert.deepEqual(replyIds((await offline.close()).stdout), [1, 2]);
    },
  );
}

for (const reset of [
  'the 30-second expiration',
  'a successful tool call',
  'a sealed refusal',
]) {
  test(`discovery contacts Home again after ${reset}`, testOptions, async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    await enroll(t, home, relay);
    const original = openStdio(t, home);
    await original.send(initialize);
    await original.send(clients.legacy.list);
    await original.close();

    const clockFile = join(home, 'clock');
    const useClock = reset === 'the 30-second expiration';
    const nodeArgs = [];
    if (useClock) {
      await writeFile(clockFile, '0');
      const preloader = `import { readFileSync } from 'node:fs';
        Object.defineProperty(performance, 'now', {
          value: () => Number(readFileSync(${JSON.stringify(clockFile)}, 'utf8')),
        });`;
      nodeArgs.push('--import', `data:text/javascript,${encodeURIComponent(preloader)}`);
    }
    relay.offline = true;
    const stdio = openStdio(t, home, nodeArgs);
    assert.equal(
      (await stdio.send(initialize)).result.serverInfo.name,
      'devchain-operator-helper',
    );

    relay.offline = false;
    const attempts = relay.received.length;
    if (useClock) await writeFile(clockFile, '29999');
    assert.deepEqual((await stdio.send(clients.legacy.list)).result, legacyToolList);
    assert.equal(relay.received.length, attempts);

    if (useClock) {
      await writeFile(clockFile, '30000');
    } else {
      if (reset === 'a successful tool call')
        relay.helpers.values().next().value.state = 'approved';
      const reply = await stdio.send(tool(3, 'devchain_operations_read'));
      if (reset === 'a sealed refusal')
        assert.match(reply.error.message, /Waiting for approval/);
      else assert.equal(reply.result.content[0].text, 'home result');
      assert.equal(relay.received.at(-1).plaintext.body.id, 3);
    }
    assert.deepEqual((await stdio.send(rpc(4, 'tools/list'))).result, legacyToolList);
    assert.equal(relay.received.at(-1).plaintext.body.id, 4);
    assert.deepEqual(
      replyIds((await stdio.close()).stdout),
      useClock ? [1, 2, 4] : [1, 2, 3, 4],
    );
  });
}

for (const order of [
  ['modern', 'legacy'],
  ['legacy', 'modern'],
]) {
  test(
    `keeps both tool lists after ${order.join(' then ')} discovery`,
    testOptions,
    async (t) => {
      const home = await homeDirectory(t);
      const relay = await startRelay(t);
      await enroll(t, home, relay);
      const lists = new Map();
      for (const name of order) {
        const client = openStdio(t, home);
        assert((await client.send(clients[name].handshake)).result);
        lists.set(name, (await client.send(clients[name].list)).result);
        await client.close();
      }
      assert.deepEqual(lists.get('legacy'), legacyToolList);
      assert.deepEqual(lists.get('modern'), modernToolList);

      relay.offline = true;
      const codec = await modernWireCodec();
      for (const name of order) {
        const client = openStdio(t, home);
        assert((await client.send(clients[name].handshake)).result);
        const result = (await client.send(clients[name].list)).result;
        if (name === 'modern') {
          const decoded = codec.decodeResult('tools/list', result);
          assert.equal(decoded.kind, 'complete', decoded.error?.message);
          assert.deepEqual(decoded.result.tools, result.tools);
        }
        assert.deepEqual(result, lists.get(name));
        assert.deepEqual(replyIds((await client.close()).stdout), [1, 2]);
      }
    },
  );
}

for (const oldList of [legacyToolList, modernToolList]) {
  const legacyShape = !('resultType' in oldList);
  test(
    `uses an unkeyed ${legacyShape ? 'legacy' : 'modern'} cache only when compatible`,
    testOptions,
    async (t) => {
      const home = await homeDirectory(t);
      const relay = await startRelay(t);
      await enroll(t, home, relay);
      const profile = join(home, '.devchain-helper', relay.instanceId);
      await writeFile(join(profile, 'tools.json'), JSON.stringify(oldList), { mode: 0o600 });
      await writeFile(join(profile, 'discovery.json'), JSON.stringify(discovery), {
        mode: 0o600,
      });
      relay.offline = true;
      const files = await profileFiles(profile);
      const client = openStdio(t, home);
      assert((await client.send(initialize)).result);
      const legacy = await client.send(clients.legacy.list);
      if (legacyShape) assert.deepEqual(legacy.result, oldList);
      else assert.equal(legacy.error.code, -32000);
      assert.equal((await client.send(rpc(3, 'server/discover', modern))).error.code, -32000);
      assert.equal((await client.send(rpc(4, 'tools/list', modern))).error.code, -32000);
      assert.deepEqual(replyIds((await client.close()).stdout), [1, 2, 3, 4]);
      assert.deepEqual(await profileFiles(profile), files);
    },
  );
}

test(
  'a stalled cancellation expires on stderr without delaying the next request',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    await enroll(t, home, relay);
    const { promise: received, resolve: requestReceived } = Promise.withResolvers();
    const { promise: release, resolve: releaseRequest } = Promise.withResolvers();
    t.after(releaseRequest);
    let cancellationStarted;
    relay.onCall = async ({ plaintext, complete }) => {
      const { method, id } = plaintext.body;
      if (method === 'notifications/cancelled') {
        cancellationStarted = performance.now();
        return null;
      }
      if (id === 1) {
        requestReceived();
        await release;
      }
      return complete();
    };

    const stdio = openStdio(t, home);
    const first = stdio.send(rpc(1, 'ping'));
    await received;
    stdio.write({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 1 },
    });
    releaseRequest();
    assert.equal((await first).id, 1);
    assert.equal((await stdio.send(rpc(2, 'ping'), 4_000)).id, 2);
    assert.equal(await stdio.readStderr(6_000), 'Relay request timed out.\n');
    assert(
      cancellationStarted !== undefined && performance.now() - cancellationStarted >= 4_500,
    );
    assert.deepEqual(replyIds((await stdio.close()).stdout), [1, 2]);
  },
);

test(
  'offline initialize mirrors the modern method error and preserves the legacy handshake',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    await enroll(t, home, relay);
    relay.offline = true;
    const offline = openStdio(t, home);
    assert.deepEqual(await offline.send(rpc(2, 'initialize', modern)), {
      jsonrpc: '2.0',
      id: 2,
      error: { code: -32601, message: 'Method not found' },
    });
    assert.equal((await offline.send(initialize)).result.protocolVersion, '2025-11-25');
    for (const [id, method] of [
      [3, 'server/discover'],
      [4, 'tools/list'],
    ]) {
      assert.deepEqual((await offline.send(rpc(id, method, modern))).error, {
        code: -32000,
        message: 'Home is offline.',
      });
    }
    assert.deepEqual(replyIds((await offline.close()).stdout), [2, 1, 3, 4]);
  },
);

function writePartialAnswer(response, answer) {
  const body = JSON.stringify(answer);
  response.writeHead(200, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    connection: 'close',
  });
  response.write(body.slice(0, Math.floor(body.length / 2)));
}

test(
  'a dropped sealed body triggers offline initialize and never resends a write',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    await enroll(t, home, relay);
    relay.helpers.values().next().value.state = 'approved';
    relay.sendCallAnswer = (response, answer) => {
      writePartialAnswer(response, answer);
      response.end();
    };

    const stdio = openStdio(t, home);
    const initialized = await stdio.send(initialize);
    const write = tool(2, 'devchain_operations_write');
    const written = await stdio.send(write);
    await stdio.close();
    assert.deepEqual(
      initialized.result?.serverInfo,
      {
        name: 'devchain-operator-helper',
        version: 'offline',
      },
      initialized.error?.message,
    );
    assert.deepEqual(written.error, {
      code: -32000,
      message: 'Outcome unknown. Read the state before you repeat the call.',
    });
    assert.deepEqual(
      relay.received
        .filter(({ frame }) => frame.op === 'call')
        .map(({ plaintext }) => plaintext.body),
      [initialize, write],
    );
  },
);

for (const [description, answerBody] of [
  [
    'a modified ciphertext',
    (answer) => {
      const ciphertext = Buffer.from(answer.ct, 'base64');
      ciphertext[0] ^= 1;
      return JSON.stringify({ ...answer, ct: ciphertext.toString('base64') });
    },
  ],
  ['invalid JSON', () => '{'],
]) {
  test(`a complete answer with ${description} fails authentication`, testOptions, async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    await enroll(t, home, relay);
    relay.sendCallAnswer = (response, answer) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(answerBody(answer));
    };

    const stdio = openStdio(t, home);
    assert.deepEqual((await stdio.send(initialize)).error, {
      code: -32000,
      message: 'Could not authenticate the sealed answer from DevChain.',
    });
    await stdio.close();
    assert.equal(relay.received.filter(({ frame }) => frame.op === 'call').length, 1);
  });
}

async function sealedProfile(t, relay) {
  const offer = parseOperatorHelperOffer(relay.offer);
  assert(offer);
  return {
    ...offer,
    directory: await homeDirectory(t),
    keypair: generateX25519KeyPair(randomBytes),
    homePublicKey: base64UrlToBytes(offer.homePublicKey),
  };
}

async function enrollSealedClient(t, relay, { SealedClient, profile } = {}) {
  SealedClient ??= (await importSource('sealed-client.ts')).SealedClient;
  const offer = parseOperatorHelperOffer(relay.offer);
  const client = new SealedClient(profile ?? (await sealedProfile(t, relay)));
  await client.enroll(
    offer.offerId,
    base64UrlToBytes(offer.secret),
    'test@fixture (linux/x64)',
  );
  return client;
}

let dispatcherModule;

/** One approved profile served by the shared dispatcher, as either transport uses it. */
async function openDispatcher(t, relay) {
  dispatcherModule ??= importSource('sealed-client.ts', 'dispatch.ts');
  const { SealedClient, dispatch, sealedHeaders } = await dispatcherModule;
  const profile = await sealedProfile(t, relay);
  const client = await enrollSealedClient(t, relay, { SealedClient, profile });
  relay.helpers.values().next().value.state = 'approved';
  const call = (message, negotiatedVersion) =>
    dispatch(
      client,
      profile,
      message,
      sealedHeaders(message, negotiatedVersion),
      AbortSignal.timeout(10_000),
    );
  call.directory = profile.directory;
  return call;
}

const legacyVersion = { protocolVersion: '2025-11-25' };

for (const [answer, body, status = 200] of [
  ['another ID', (id) => JSON.stringify({ jsonrpc: '2.0', id: id + 1, result: {} })],
  [
    'a string for a numeric ID',
    (id) => JSON.stringify({ jsonrpc: '2.0', id: String(id), result: {} }),
  ],
  [
    'both a result and an error',
    (id) =>
      JSON.stringify({ jsonrpc: '2.0', id, result: {}, error: { code: 1, message: 'x' } }),
  ],
  ['invalid JSON', () => '{'],
  ['no MCP body', () => null, 500],
]) {
  test(`the dispatcher refuses ${answer} once and never falls back`, testOptions, async (t) => {
    const relay = await startRelay(t);
    const call = await openDispatcher(t, relay);
    const list = rpc(1, 'tools/list');
    assert.deepEqual((await call(list, '2025-11-25')).answer.result, legacyToolList);

    relay.onCall = ({ plaintext }) => ({ status, headers: {}, body: body(plaintext.body.id) });
    const message =
      status === 500
        ? `DevChain returned HTTP 500 without an MCP answer.`
        : 'DevChain returned an invalid MCP answer.';
    for (const request of [tool(2, 'devchain_operations_write'), rpc(3, 'tools/list')]) {
      assert.deepEqual(await call(request, '2025-11-25'), {
        status: 200,
        metadata: legacyVersion,
        answer: { jsonrpc: '2.0', id: request.id, error: { code: -32000, message } },
      });
    }
    assert.deepEqual(
      relay.received
        .filter(({ frame }) => frame.op === 'call')
        .map(({ plaintext }) => plaintext.body.id),
      [1, 2, 3],
    );
  });
}

test(
  'the dispatcher returns Home status and caches by the revision of each request',
  testOptions,
  async (t) => {
    const relay = await startRelay(t);
    const call = await openDispatcher(t, relay);
    assert.deepEqual(await call(initialize), {
      status: 200,
      metadata: { ...legacyVersion, negotiatedVersion: '2025-11-25' },
      answer: {
        jsonrpc: '2.0',
        id: 1,
        result: {
          ...legacyVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'fixture Home', version: 'test' },
        },
      },
    });
    const modernList = await call(rpc(2, 'tools/list', modern));
    assert.deepEqual(modernList.metadata, { protocolVersion: '2026-07-28' });
    assert.deepEqual(modernList.answer.result, modernToolList);
    const legacyList = await call(rpc(3, 'tools/list'), '2025-11-25');
    assert.deepEqual(legacyList.answer.result, legacyToolList);
    assert.deepEqual(
      relay.received
        .slice(-2)
        .map(({ plaintext }) => plaintext.headers['mcp-protocol-version']),
      ['2026-07-28', '2025-11-25'],
    );

    const refused = { jsonrpc: '2.0', id: 4, error: { code: -32602, message: 'Refused' } };
    relay.onCall = ({ plaintext }) => ({
      status: plaintext.body.id === 4 ? 404 : 500,
      headers: {},
      body: JSON.stringify(
        plaintext.body.id === 4 ? refused : { jsonrpc: '2.0', id: 5, result: legacyToolList },
      ),
    });
    assert.deepEqual(
      (await call(tool(4, 'devchain_operations_read'), '2025-11-25')).status,
      404,
    );
    assert.deepEqual(await call(rpc(5, 'tools/list'), '2025-06-18'), {
      status: 500,
      metadata: { protocolVersion: '2025-06-18' },
      answer: { jsonrpc: '2.0', id: 5, result: legacyToolList },
    });

    relay.onCall = null;
    relay.offline = true;
    const files = await profileFiles(call.directory);
    const offline = { jsonrpc: '2.0', error: { code: -32000, message: 'Home is offline.' } };
    for (const [request, version, answer] of [
      [rpc(6, 'tools/list', modern), undefined, { result: modernToolList }],
      [rpc(7, 'tools/list'), '2025-11-25', { result: legacyToolList }],
      [rpc(8, 'tools/list'), '2025-06-18', offline],
      [tool(9, 'devchain_operations_read'), '2025-11-25', offline],
    ]) {
      const dispatched = await call(request, version);
      assert.equal(dispatched.status, 200);
      assert.deepEqual(dispatched.answer, { jsonrpc: '2.0', id: request.id, ...answer });
    }
    assert.deepEqual(await profileFiles(call.directory), files);
  },
);

test(
  'stdio answers malformed lines with JSON-RPC errors and keeps serving',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    await enroll(t, home, relay);
    const sent = relay.received.length;
    const stdio = openStdio(t, home);
    assert.deepEqual(await stdio.sendLine('{'), {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Invalid JSON.' },
    });
    for (const invalid of [
      { jsonrpc: '2.0', id: 1 },
      { jsonrpc: '1.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', id: true, method: 'ping' },
      { jsonrpc: '2.0', id: 1, method: 'ping', params: 'x' },
    ]) {
      assert.deepEqual((await stdio.send(invalid)).error, {
        code: -32600,
        message: 'Invalid MCP request.',
      });
    }
    assert.equal(relay.received.length, sent);
    assert.equal((await stdio.send(initialize)).id, 1);
    await stdio.close();
  },
);

test(
  'the sealed client propagates the caller abort during a body read',
  testOptions,
  async (t) => {
    const relay = await startRelay(t);
    const client = await enrollSealedClient(t, relay);
    relay.sendCallAnswer = writePartialAnswer;

    const { promise: reading, resolve: confirmRead } = Promise.withResolvers();
    const fetchResponse = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (...args) => {
      const response = await fetchResponse(...args);
      setImmediate(() => confirmRead(response));
      return response;
    });
    const controller = new AbortController();
    const reason = new Error('Cancel this request');
    const call = client.call(initialize, {}, controller.signal);
    const rejected = assert.rejects(call, (error) => error === reason);
    const response = await reading;
    assert.equal(response.status, 200);
    assert.equal(response.bodyUsed, true);
    controller.abort(reason);
    await rejected;
  },
);

test(
  'stdin close aborts a sealed request whose response is outstanding',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    await enroll(t, home, relay);
    let started;
    const received = new Promise((resolve) => (started = resolve));
    relay.onCall = () => {
      started();
      return null;
    };
    const stdio = openStdio(t, home);
    stdio.write(tool(1, 'devchain_operations_read'));
    await received;
    assert.equal((await stdio.close()).stdout, '');
  },
);

for (const receiver of ['home', 'vm-a']) {
  test(
    `corrects discovery timestamps on ${receiver} within the same visit`,
    testOptions,
    async (t) => {
      const home = await homeDirectory(t);
      const relay = await startRelay(t);
      if (receiver !== 'home') {
        relay.directory = {
          dirVersion: 1,
          vms: [relay.addVm('vm-a', 'First VM'), relay.addVm('vm-b', 'Second VM')],
        };
        relay.eligible = ['vm-a', 'vm-b'];
      }
      await enroll(t, home, relay);
      relay.offline = receiver !== 'home';

      const clock = () => Date.now() + 180_000;
      let cutoff = 0;
      const cutoffStore = {
        read: () => cutoff,
        raise: (ts) => (cutoff = Math.max(cutoff, ts)),
      };
      let checker = new OperatorReplayChecker({ cutoffStore, now: clock });
      const attempts = [];
      const refusals = [];
      relay.onCall = async ({ frame, plaintext, complete }) => {
        if (plaintext.body.method === 'tools/list' && attempts.length === 2) {
          cutoff = Math.max(clock(), plaintext.ts) + 40;
          checker = new OperatorReplayChecker({ cutoffStore, now: clock });
        }
        attempts.push({ frame, plaintext });
        const admission = await checker.checkAndRecord(frame.rid, plaintext.ts);
        if (!admission.ok) {
          refusals.push(admission.refusal);
          return admission.refusal;
        }
        return { ...complete(), serverTime: clock() };
      };

      const stdio = openStdio(t, home);
      const handshake = await stdio.send(initialize, 6_000);
      assert.equal(
        handshake.result.serverInfo.name,
        receiver === 'home' ? 'fixture Home' : `fixture ${receiver}`,
      );
      const list = rpc(2, 'tools/list');
      assert.deepEqual((await stdio.send(list, 6_000)).result, legacyToolList);
      await stdio.close();

      assert.deepEqual(
        refusals.map(({ code }) => code),
        ['CLOCK_SKEW', 'RESTARTED'],
      );
      assert.deepEqual(
        attempts.map(({ frame }) => frame.recipient),
        Array(4).fill(receiver),
      );
      assert.equal(new Set(attempts.map(({ frame }) => frame.rid)).size, 4);
      assert.deepEqual(
        attempts.map(({ plaintext }) => plaintext.body),
        [initialize, initialize, list, list],
      );
      assert(attempts[1].plaintext.ts >= refusals[0].serverTime);
      assert(attempts[3].plaintext.ts > refusals[1].notBefore);
    },
  );
}

for (const unavailable of [false, true]) {
  const scenario = unavailable
    ? 'discovery advances to another VM if the correction loses its receiver'
    : 'a second authenticated discovery timestamp refusal stops the visit';
  test(scenario, testOptions, async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    relay.directory = {
      dirVersion: 1,
      vms: [relay.addVm('vm-a', 'First VM'), relay.addVm('vm-b', 'Second VM')],
    };
    await enroll(t, home, relay);
    relay.offline = true;
    relay.eligible = ['vm-a', 'vm-b'];
    const attempts = [];
    relay.onCall = ({ frame, complete }) => {
      const firstForReceiver = !attempts.some(({ recipient }) => recipient === frame.recipient);
      attempts.push(frame);
      const serverTime = Date.now() + 60_000;
      if (firstForReceiver) return { code: 'CLOCK_SKEW', serverTime };
      if (frame.recipient === 'vm-b') return complete();
      return unavailable
        ? { httpStatus: 502 }
        : { code: 'RESTARTED', serverTime, notBefore: serverTime + 40 };
    };

    const stdio = openStdio(t, home);
    const sent = relay.frames.length;
    const reply = await stdio.send(initialize);
    if (unavailable) {
      assert.equal(reply.result.serverInfo.name, 'fixture vm-b');
    } else {
      assert.equal(
        reply.error.message,
        'DevChain refused this attempt (RESTARTED). The call may have run before. Read the state, then retry.',
      );
    }
    assert.deepEqual(
      relay.frames.slice(sent).map(({ recipient }) => recipient),
      unavailable ? ['home', 'vm-a', 'vm-a', 'vm-b', 'vm-b'] : ['home', 'vm-a', 'vm-a'],
    );
    assert.equal(new Set(attempts.map(({ rid }) => rid)).size, attempts.length);
    await stdio.close();
  });
}

test('the discovery deadline aborts a pending timestamp correction', testOptions, async (t) => {
  const relay = await startRelay(t);
  const client = await enrollSealedClient(t, relay);
  const { promise: correcting, resolve: correctionReceived } = Promise.withResolvers();
  const attempts = [];
  relay.onCall = ({ frame }) => {
    attempts.push(frame);
    if (attempts.length === 1) return { code: 'CLOCK_SKEW', serverTime: Date.now() + 60_000 };
    correctionReceived();
    return null;
  };

  const deadline = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  let deadlines = 0;
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    if (ms === 5_000 && ++deadlines === 1) return deadline.signal;
    return timeout(ms);
  });

  const caller = new AbortController();
  t.after(() => caller.abort());
  const rejected = assert.rejects(client.call(initialize, {}, caller.signal), {
    message: 'Relay request timed out.',
  });
  await Promise.race([
    correcting,
    rejected.then(() => assert.fail('Expected a timestamp correction')),
  ]);
  deadline.abort();
  await rejected;
  assert.equal(deadlines, 1);
  assert.deepEqual(
    attempts.map(({ recipient }) => recipient),
    ['home', 'home'],
  );
  assert.notEqual(attempts[0].rid, attempts[1].rid);
});

test('a read rerouted to a VM gets its own timestamp correction', testOptions, async (t) => {
  const home = await homeDirectory(t);
  const relay = await startRelay(t);
  relay.directory = { dirVersion: 1, vms: [relay.addVm('vm-a', 'First VM')] };
  await enroll(t, home, relay);
  relay.helpers.values().next().value.state = 'approved';
  const stdio = openStdio(t, home);
  assert((await stdio.send(initialize)).result);

  const attempts = [];
  relay.onCall = ({ frame, complete }) => {
    const firstForReceiver = !attempts.some(({ recipient }) => recipient === frame.recipient);
    attempts.push(frame);
    if (!firstForReceiver) return complete();
    if (frame.recipient === 'home') {
      // Home goes offline before the corrected attempt arrives.
      relay.offline = true;
      relay.eligible = ['vm-a'];
    }
    return { code: 'CLOCK_SKEW', serverTime: Date.now() + 60_000 };
  };

  const sent = relay.frames.length;
  assert.equal((await stdio.send(read(2))).result.content[0].text, 'vm-a result');
  const frames = relay.frames.slice(sent);
  assert.deepEqual(
    frames.map(({ recipient }) => recipient),
    ['home', 'home', 'vm-a', 'vm-a'],
  );
  assert.equal(new Set(frames.map(({ rid }) => rid)).size, 4);
  await stdio.close();
});

for (const reason of ['RESTARTED', 'CLOCK_SKEW']) {
  test(
    `retries a read once after authenticated ${reason} with a new rid and adjusted timestamp`,
    testOptions,
    async (t) => {
      const home = await homeDirectory(t);
      const relay = await startRelay(t);
      await enroll(t, home, relay);
      const serverTime = Date.now() + 10_000;
      const notBefore = serverTime + 40;
      const attempts = [];
      relay.onCall = ({ frame, plaintext, complete }) => {
        attempts.push({ frame, plaintext });
        if (attempts.length === 1) {
          return { code: reason, serverTime, ...(reason === 'RESTARTED' ? { notBefore } : {}) };
        }
        return complete();
      };
      const stdio = openStdio(t, home);
      const reply = await stdio.send(tool(1, 'devchain_operations_read'));
      assert.equal(reply.result.content[0].text, 'home result');
      await stdio.close();
      assert.equal(attempts.length, 2);
      const [first, retry] = attempts;
      assert.notEqual(first.frame.rid, retry.frame.rid);
      assert.deepEqual(first.plaintext.body, retry.plaintext.body);
      assert(retry.plaintext.ts >= (reason === 'RESTARTED' ? notBefore + 1 : serverTime));
    },
  );

  test(
    `a write replayed at a restarted receiver cannot dispatch again after ${reason}`,
    testOptions,
    async (t) => {
      const home = await homeDirectory(t);
      const relay = await startRelay(t);
      await enroll(t, home, relay);
      let cutoff = 0;
      let dispatches = 0;
      const cutoffStore = {
        read: () => cutoff,
        raise: (ts) => (cutoff = Math.max(ts, cutoff)),
      };
      relay.onCall = async ({ frame, plaintext, open, complete }) => {
        async function receive(checker) {
          const replay = await open();
          const admitted = await checker.checkAndRecord(frame.rid, replay.ts);
          if (!admitted.ok) return admitted.refusal;
          dispatches++;
          return complete();
        }

        // The relay withholds the first answer and delivers the original ciphertext to a new receiver.
        const firstReceiver = new OperatorReplayChecker({
          now: () => plaintext.ts,
          cutoffStore,
        });
        assert.equal((await receive(firstReceiver)).status, 200);
        const restarted = new OperatorReplayChecker({
          now: () => plaintext.ts - (reason === 'CLOCK_SKEW' ? 60_000 : 0),
          cutoffStore,
        });
        const refusal = await receive(restarted);
        assert.equal(refusal.code, reason);
        return refusal;
      };
      const stdio = openStdio(t, home);
      const reply = await stdio.send(tool(1, 'devchain_operations_write'));
      assert.equal(
        reply.error.message,
        `DevChain refused this attempt (${reason}). The call may have run before. Read the state, then retry.`,
      );
      await stdio.close();
      assert.equal(dispatches, 1);
      assert.equal(relay.received.filter(({ frame }) => frame.op === 'call').length, 1);
    },
  );
}

for (const [mode, outcome, count, message, toolName = 'devchain_operations_read'] of [
  [
    'initial 504',
    { httpStatus: 504 },
    1,
    'Outcome unknown. Read the state before you repeat the call.',
  ],
  [
    'HTTP 502 on a write',
    { httpStatus: 502 },
    1,
    'Outcome unknown. Read the state before you repeat the call.',
    'devchain_operations_write',
  ],
  [
    'HTTP 500 on a write',
    { httpStatus: 500 },
    1,
    'Outcome unknown. Read the state before you repeat the call.',
    'devchain_operations_write',
  ],
  ['HTTP 500 on a read', { httpStatus: 500 }, 1, 'DevChain refused the request (HTTP 500).'],
  ['429', { httpStatus: 429 }, 1, 'DevChain is busy. Try again later.'],
  [
    'an unauthenticated clock refusal',
    { httpStatus: 200, clear: { code: 'CLOCK_SKEW', serverTime: 123456 } },
    1,
    'Could not authenticate the sealed answer from DevChain.',
  ],
  [
    'second refusal',
    { code: 'CLOCK_SKEW' },
    2,
    'DevChain refused this attempt (CLOCK_SKEW). The call may have run before. Read the state, then retry.',
  ],
]) {
  test(`does not resend after ${mode}`, testOptions, async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    await enroll(t, home, relay);
    relay.onCall = () => outcome;
    const stdio = openStdio(t, home);
    assert.equal((await stdio.send(tool(1, toolName))).error.message, message);
    await stdio.close();
    assert.equal(relay.received.filter(({ frame }) => frame.op === 'call').length, count);
  });
}

test(
  'maps an unknown helper to setup instructions without using the offline cache',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const relay = await startRelay(t);
    await enroll(t, home, relay);
    const stdio = openStdio(t, home);
    assert((await stdio.send(rpc(1, 'tools/list'))).result);
    relay.helpers.clear();
    assert.equal(
      (await stdio.send(rpc(2, 'tools/list'))).error.message,
      'Not approved on home. Run the setup again.',
    );
    await stdio.close();
  },
);

test(
  'the build emits verifiable pins and a version-independent executable',
  testOptions,
  async (t) => {
    const home = await homeDirectory(t);
    const manifest = JSON.parse(
      await readFile(new URL('../package.json', import.meta.url), 'utf8'),
    );
    assert.deepEqual((await readdir(new URL('../dist/', import.meta.url))).sort(), [
      'helper-install-pins.json',
      'helper.mjs',
    ]);
    const code = await readFile(binary, 'utf8');
    assert(code.startsWith('#!/usr/bin/env node\n'));
    assert(!code.includes(manifest.version));
    const pins = JSON.parse(
      await readFile(new URL('../dist/helper-install-pins.json', import.meta.url), 'utf8'),
    );
    const installer = await readFile(new URL('../install.sh', import.meta.url));
    assert.deepEqual(pins, {
      version: process.env.DEVCHAIN_OPERATOR_HELPER_VERSION ?? manifest.version,
      helperSha256: createHash('sha256').update(code).digest('hex'),
      installSha256: createHash('sha256').update(installer).digest('hex'),
    });
    const result = await run(t, home, ['--help']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /devchain-operator-helper serve/);
  },
);

test('stdio sends a waiting change read as an immediate one', testOptions, async (t) => {
  const home = await homeDirectory(t);
  const relay = await startRelay(t);
  await enroll(t, home, relay);
  relay.helpers.values().next().value.state = 'approved';
  const client = openStdio(t, home);
  const after = { after: 'c1' };
  const rewritten = [
    [changes(1, { ...after, waitMs: 20_000 }), changes(1, { ...after, waitMs: 0 })],
    [changes(2, { ...after, waitMs: '20000' }), changes(2, { ...after, waitMs: '0' })],
  ];
  const untouched = [
    changes(3, after),
    read(4, { query: { waitMs: 20_000 } }),
    rpc(5, 'tools/call', {
      name: 'devchain_operations_write',
      arguments: { operation: 'projects.get-changes', query: { waitMs: 20_000 } },
    }),
  ];
  for (const [sent, expected] of [
    ...rewritten,
    ...untouched.map((message) => [message, message]),
  ]) {
    await client.send(sent, 5_000);
    assert.deepEqual(relay.received.at(-1).plaintext.body, expected);
  }

  // The rewrite stays inside the sealed part: the cleartext frame gains no field.
  const shape = ({ frame }) => [Object.keys(frame), Object.keys(frame.envelope)];
  const [waited, , plain] = relay.received.filter(({ frame }) => frame.op === 'call');
  assert.deepEqual(shape(waited), shape(plain));
  await client.close();
});
