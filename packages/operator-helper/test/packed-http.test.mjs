import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  approveAll,
  connectHttp,
  enrollPacked,
  eras,
  expectFailure,
  helperEnv,
  modernVersion,
  run,
  scratch,
  startHttp,
  testOptions,
  usePackedHelper,
} from './packed.fixture.mjs';
import { freePort, legacyToolList, startRelay } from './relay.fixture.mjs';

// The official MCP client drives `serve-http` from the npm archive against the synthetic relay.
// Raw protocol edge cases are covered in http.test.mjs against the same bundle bytes.

const standard = usePackedHelper();
const newToken = () => randomBytes(32).toString('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Answer tool calls like Home: the call's `marker` argument, plus `resultType` on 2026-07-28. */
function homeAnswer({ frame, plaintext }, text) {
  const { id, params } = plaintext.body;
  const modern = plaintext.headers['mcp-protocol-version'] === modernVersion;
  const result = {
    ...(modern && { resultType: 'complete' }),
    content: [
      { type: 'text', text: text ?? params.arguments?.marker ?? `${frame.recipient} result` },
    ],
  };
  return { status: 200, headers: {}, body: JSON.stringify({ jsonrpc: '2.0', id, result }) };
}

function answerToolCalls(relay, handler = (call) => homeAnswer(call)) {
  relay.onCall = (call) =>
    call.plaintext.body.method === 'tools/call' ? handler(call) : undefined;
}

const toolCalls = (relay, name) =>
  relay.received.filter(
    ({ frame, plaintext }) =>
      frame.op === 'call' &&
      plaintext.body.method === 'tools/call' &&
      (name === undefined || plaintext.body.params.name === name),
  );

const readCall = (marker) => ({
  name: 'devchain_operations_read',
  arguments: { operation: 'projects.list', ...(marker && { marker }) },
});
const writeCall = (marker) => ({
  name: 'devchain_operations_write',
  arguments: { operation: 'projects.update', params: { id: 'synthetic' }, marker },
});

async function enrolledHttp(t, relay, home) {
  const enrolled = await enrollPacked(t, standard.packed.helper, relay, home);
  approveAll(relay);
  const token = newToken();
  const http = await startHttp(
    t,
    standard.packed.helper,
    enrolled.home,
    relay.instanceId,
    token,
  );
  return { ...http, home: enrolled.home, token };
}

test(
  'the packed helper serves both MCP revisions over HTTP to the official client',
  testOptions,
  async (t) => {
    const relay = await startRelay(t);
    answerToolCalls(relay, (call) =>
      call.plaintext.body.params.arguments.operation === 'synthetic.rpc-error'
        ? {
            status: 200,
            headers: {},
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: call.plaintext.body.id,
              error: { code: -32602, message: 'Synthetic invalid params' },
            }),
          }
        : homeAnswer(call),
    );
    const http = await enrolledHttp(t, relay);

    for (const { era, mode } of eras) {
      const first = relay.received.length;
      const client = await connectHttp(t, http.url, http.token, mode);
      assert.equal(client.getProtocolEra(), era);
      assert.deepEqual(
        (await client.listTools()).tools.map(({ name }) => name),
        legacyToolList.tools.map(({ name }) => name),
      );
      assert.deepEqual((await client.callTool(readCall('read ok'))).content, [
        { type: 'text', text: 'read ok' },
      ]);
      const writesBefore = toolCalls(relay, 'devchain_operations_write').length;
      const written = await client.callTool(writeCall(`${era} write`));
      assert.equal(written.isError, undefined);
      assert.equal(toolCalls(relay, 'devchain_operations_write').length, writesBefore + 1);
      await expectFailure(
        () =>
          client.callTool({
            name: 'devchain_operations_read',
            arguments: { operation: 'synthetic.rpc-error' },
          }),
        /Synthetic invalid params/,
      );

      const methods = relay.received.slice(first).map(({ plaintext }) => plaintext.body.method);
      if (era === 'legacy') {
        assert.deepEqual(methods.slice(0, 2), ['initialize', 'notifications/initialized']);
      } else {
        assert(!methods.includes('initialize'), methods.join());
      }
      await client.close();
    }

    // The local bearer token stays on this computer: no frame, header or plaintext carries it.
    assert(!JSON.stringify(relay.frames).includes(http.token));
    for (const { plaintext } of relay.received) {
      assert(!JSON.stringify(plaintext).includes(http.token));
      assert.equal(plaintext.headers?.authorization, undefined);
    }
    assert.equal(http.stdout(), `Ready at ${http.url}\n`);
    assert.equal(http.stderr(), '');

    http.child.kill('SIGTERM');
    assert.deepEqual(await http.closed, { code: 0, signal: null });
    await freePort(http.port);
  },
);

test(
  'concurrent official clients with distinct revisions and overlapping IDs get their own answers',
  testOptions,
  async (t) => {
    const relay = await startRelay(t);
    // Four clients with two calls each fill the helper's eight active calls. Later calls answer
    // first, so answers cross on the wire.
    answerToolCalls(relay, async (call) => {
      const index = Number(call.plaintext.body.params.arguments.marker.split('-').at(-1));
      await sleep(200 - index * 100);
      return homeAnswer(call);
    });
    const http = await enrolledHttp(t, relay);
    const clients = await Promise.all(
      [...eras, ...eras].map(({ mode }) => connectHttp(t, http.url, http.token, mode)),
    );
    const first = relay.received.length;

    const results = await Promise.all(
      clients.flatMap((client, c) =>
        [0, 1].map(async (i) => {
          const marker = `client${c}-${client.getProtocolEra()}-${i}`;
          const { content } = await client.callTool(readCall(marker));
          return { marker, text: content[0].text };
        }),
      ),
    );
    for (const { marker, text } of results) assert.equal(text, marker);

    const calls = relay.received
      .slice(first)
      .filter(({ plaintext }) => plaintext.body.id !== undefined);
    const byId = new Map();
    for (const { plaintext } of calls) {
      const markers = byId.get(plaintext.body.id) ?? new Set();
      markers.add(plaintext.headers['mcp-protocol-version']);
      byId.set(plaintext.body.id, markers);
    }
    assert(
      [...byId.values()].some((revisions) => revisions.size === 2),
      'clients of both revisions reused the same JSON-RPC IDs',
    );
  },
);

test(
  'serve-http reaches only the selected Home and refuses a revoked helper',
  testOptions,
  async (t) => {
    const selected = await startRelay(t);
    const other = await startRelay(t);
    answerToolCalls(selected);
    answerToolCalls(other);
    const home = await scratch(t, 'two-homes');
    await enrollPacked(t, standard.packed.helper, other, home);
    approveAll(other);
    const http = await enrolledHttp(t, selected, home);
    const otherFrames = other.frames.length;

    const unknown = await run(
      process.execPath,
      [
        standard.packed.helper,
        'serve-http',
        '--instance',
        randomUUID(),
        '--port',
        String(http.port + 1),
      ],
      { env: helperEnv(home, { DEVCHAIN_HELPER_HTTP_TOKEN: newToken() }) },
    ).catch((error) => error);
    assert.equal(unknown.code, 1);
    assert.equal(unknown.stdout, '');

    const client = await connectHttp(t, http.url, http.token, 'legacy');
    assert.equal((await client.callTool(readCall('selected'))).content[0].text, 'selected');
    assert.equal(other.frames.length, otherFrames);
    assert(selected.frames.length > 0);

    // Home answers every call from a revoked helper with a clear 404 UNKNOWN_HELPER body.
    selected.onCall = () => ({ httpStatus: 404, clear: { code: 'UNKNOWN_HELPER' } });
    const writes = selected.frames.filter(({ op }) => op === 'call').length;
    await expectFailure(() => client.callTool(writeCall('revoked')), /Not approved on home/);
    assert.equal(selected.frames.filter(({ op }) => op === 'call').length, writes + 1);
    assert.equal(other.frames.length, otherFrames);
  },
);

test(
  'while Home is offline calls go to an eligible VM and the cache serves only discovery',
  testOptions,
  async (t) => {
    const relay = await startRelay(t);
    relay.directory = { dirVersion: 1, vms: [relay.addVm('vm-a', 'First VM')] };
    answerToolCalls(relay);
    const http = await enrolledHttp(t, relay);
    const online = await connectHttp(t, http.url, http.token, 'legacy');
    const tools = (await online.listTools()).tools;

    relay.offline = true;
    relay.eligible = ['vm-a'];
    const vmWrites = () =>
      toolCalls(relay, 'devchain_operations_write').filter(
        ({ frame }) => frame.recipient === 'vm-a',
      ).length;
    // The write was sent for Home. It is not safe to resend on the new route.
    await expectFailure(() => online.callTool(writeCall('route change')), /HOME_OFFLINE_RETRY/);
    assert.equal(vmWrites(), 0);
    assert.equal((await online.callTool(readCall())).content[0].text, 'vm-a result');
    assert.equal(relay.frames.at(-1).recipient, 'vm-a');
    // Once the helper routes to the VM, a write goes to the VM once.
    assert.equal((await online.callTool(writeCall('on vm'))).content[0].text, 'on vm');
    assert.equal(vmWrites(), 1);

    relay.eligible = [];
    const admitted = relay.received.length;
    const cached = await connectHttp(t, http.url, http.token, 'legacy');
    assert.deepEqual((await cached.listTools()).tools, tools);
    await expectFailure(() => cached.callTool(readCall()), /offline/i);
    assert.equal(relay.received.length, admitted);
    assert.deepEqual(cached.getServerVersion(), {
      name: 'devchain-operator-helper',
      version: 'offline',
    });
    // Only a legacy client gets the local answer. Modern discovery needs Home or a VM.
    await assert.rejects(
      connectHttp(t, http.url, http.token, { pin: modernVersion }),
      /did not offer pinned protocol version/,
    );
  },
);

test('a lost or abandoned write reaches Home once', testOptions, async (t) => {
  const relay = await startRelay(t);
  answerToolCalls(relay);
  const http = await enrolledHttp(t, relay);
  const client = await connectHttp(t, http.url, http.token, 'legacy');
  const writes = () => toolCalls(relay, 'devchain_operations_write').length;

  // The bridge drops the answer after Home ran the write.
  relay.sendCallAnswer = (response, answer) => {
    const text = JSON.stringify(answer);
    response.writeHead(200, {
      'content-type': 'application/json',
      'content-length': text.length,
    });
    response.end(text.slice(0, text.length >> 1));
    response.destroy();
  };
  await expectFailure(() => client.callTool(writeCall('lost')), /Outcome unknown|state/i);
  await sleep(500);
  assert.equal(writes(), 1);
  relay.sendCallAnswer = null;

  // The client gives up while Home still works on the write.
  let release;
  const held = new Promise((resolve) => (release = resolve));
  answerToolCalls(relay, async (call) => {
    if (call.plaintext.body.params.name === 'devchain_operations_write') await held;
    return homeAnswer(call);
  });
  const abandon = new AbortController();
  const abandoned = client.callTool(writeCall('abandoned'), { signal: abandon.signal });
  while (writes() < 2) await sleep(20);
  abandon.abort();
  await assert.rejects(abandoned);
  release();
  await sleep(500);
  assert.equal(writes(), 2);
  assert.equal(
    (await client.callTool(readCall('still serving'))).content[0].text,
    'still serving',
  );
});
