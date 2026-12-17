import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import {
  base64UrlToBytes,
  buildOperatorEnrollTranscript,
  bytesToBase64Url,
  createOperatorEnvelopeService,
  deriveSafetyNumber,
  E2eeError,
  encodeOperatorHelperOffer,
  generateX25519KeyPair,
  isOperatorSealedRequest,
  operatorAnswerContext,
  operatorRequestContext,
  operatorSealedPath,
  readOperatorEnrollPublicKey,
  verifyPairingMac,
} from '@devchain/shared';
import { build } from 'esbuild';

// Home serves the same tool definitions with different result envelopes on each revision.
export const legacyToolList = JSON.parse(
  readFileSync(new URL('./fixtures/home-tools.json', import.meta.url), 'utf8'),
);
export const discovery = JSON.parse(
  readFileSync(new URL('./fixtures/home-discovery.json', import.meta.url), 'utf8'),
);
const { resultType, ttlMs, cacheScope, _meta } = discovery;
export const modernToolList = { ...legacyToolList, resultType, ttlMs, cacheScope, _meta };

/**
 * Bundle helper source modules, such as `vm-routing.ts`, and import their exports. Modules bundled
 * together share one copy of their dependencies, so `instanceof` works across them.
 */
export async function importSource(...names) {
  const { outputFiles } = await build({
    stdin: {
      contents: names.map((name) => `export * from './${name}';`).join('\n'),
      resolveDir: fileURLToPath(new URL('../src', import.meta.url)),
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
  });
  const bundle = Buffer.from(outputFiles[0].contents).toString('base64');
  return import(`data:text/javascript;base64,${bundle}`);
}

export async function freePort(requestedPort = 0) {
  const server = createServer();
  server.listen(requestedPort, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return port;
}

export async function startRelay(t) {
  const instanceId = randomUUID();
  const offerId = randomUUID();
  const secret = randomBytes(32);
  const homeKey = generateX25519KeyPair(randomBytes);
  const helpers = new Map();
  const vms = new Map();
  const received = [];
  const failures = [];
  const relay = {
    instanceId,
    received,
    frames: [],
    helpers,
    offline: false,
    eligible: [],
    directory: undefined,
    onCall: null,
    onStatus: null,
    sendCallAnswer: null,
    addVm(remoteId, name) {
      const key = generateX25519KeyPair(randomBytes);
      const instanceId = vms.get(remoteId)?.instanceId ?? randomUUID();
      vms.set(remoteId, { instanceId, key });
      return {
        remoteId,
        name,
        instanceId,
        publicKey: bytesToBase64Url(key.publicKey),
        kid: key.kid,
      };
    },
  };
  const server = createServer(async (request, response) => {
    function send(body, status = 200) {
      if (response.destroyed) return;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    }

    try {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, operatorSealedPath(instanceId));
      assert.equal(request.headers.authorization, undefined);
      assert.equal(request.headers['mcp-method'], undefined);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const frame = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert(isOperatorSealedRequest(frame));
      assert.equal('body' in frame, false);
      relay.frames.push(frame);
      const toHome = frame.recipient === 'home';
      if (toHome && relay.offline) {
        return send({ v: 1, rid: frame.rid, route: 'home-offline', eligible: relay.eligible });
      }
      if (!toHome) {
        assert.equal(frame.op, 'call');
        if (!relay.offline) return send({ v: 1, rid: frame.rid, route: 'home-online' });
        if (!relay.eligible.includes(frame.recipient)) {
          return send({ statusCode: 404, message: 'Operator link not found' }, 404);
        }
      }
      const recipient = toHome ? { instanceId, key: homeKey } : vms.get(frame.recipient);
      assert(recipient);

      const helper = helpers.get(frame.helperKid);
      const publicKey =
        frame.op === 'enroll' ? readOperatorEnrollPublicKey(frame) : helper?.publicKey;
      if (!publicKey) return send({ code: 'UNKNOWN_HELPER' }, 404);
      const crypto = createOperatorEnvelopeService(
        recipient.key,
        publicKey,
        frame.helperKid,
        randomBytes,
      );
      const open = () =>
        crypto.open(frame.envelope, operatorRequestContext(recipient.instanceId, frame));
      let plaintext;
      try {
        plaintext = await open();
      } catch (error) {
        if (!(error instanceof E2eeError)) throw error;
        return send(null, 400);
      }
      received.push({ frame, plaintext });
      const directory = relay.directory;

      let inner;
      if (frame.op === 'enroll') {
        assert.equal(plaintext.offerId, offerId);
        assert.match(plaintext.label, /.+@.+ \(.+\/.+\)$/);
        assert(
          verifyPairingMac(
            secret,
            buildOperatorEnrollTranscript({
              homePublicKey: homeKey.publicKey,
              helperPublicKey: publicKey,
              instanceId,
              offerId,
            }),
            base64UrlToBytes(plaintext.mac),
          ),
        );
        const enrolled = helper ?? { publicKey, state: 'pending' };
        helpers.set(frame.helperKid, enrolled);
        inner = {
          state: enrolled.state,
          safetyCode: deriveSafetyNumber(homeKey.publicKey, publicKey),
        };
      } else if (frame.op === 'status') {
        const outcome = await relay.onStatus?.();
        if (outcome) return send(outcome.clear ?? null, outcome.httpStatus);
        inner = { state: helper.state };
      } else {
        const { method, id } = plaintext.body;
        const result = () => {
          switch (method) {
            case 'initialize':
              return {
                protocolVersion: plaintext.body.params?.protocolVersion ?? '2025-11-25',
                capabilities: { tools: {} },
                serverInfo: {
                  name: toHome ? 'fixture Home' : `fixture ${frame.recipient}`,
                  version: 'test',
                },
              };
            case 'server/discover':
              return discovery;
            case 'tools/list':
              return plaintext.headers['mcp-protocol-version'] === '2026-07-28'
                ? modernToolList
                : legacyToolList;
            default:
              return { content: [{ type: 'text', text: `${frame.recipient} result` }] };
          }
        };
        const complete = () => ({
          status: id === undefined ? 202 : 200,
          headers: {},
          body:
            id === undefined ? null : JSON.stringify({ jsonrpc: '2.0', id, result: result() }),
        });
        if (relay.onCall) {
          const outcome = await relay.onCall({ frame, plaintext, open, complete });
          if (outcome && 'httpStatus' in outcome)
            return send(outcome.clear ?? null, outcome.httpStatus);
          if (outcome === null) return;
          inner = outcome;
        }
        inner ??=
          helper.state === 'pending' && method === 'tools/call'
            ? { code: 'HELPER_PENDING_APPROVAL' }
            : complete();
      }

      if (toHome && directory) {
        if (frame.op === 'call') inner = { dirVersion: directory.dirVersion, ...inner };
        else if ('state' in inner) inner = { ...inner, directory };
      }
      const answer = await crypto.seal(
        { serverTime: Date.now(), ...inner },
        operatorAnswerContext(recipient.instanceId, frame),
      );
      if (frame.op === 'call' && relay.sendCallAnswer) {
        return relay.sendCallAnswer(response, answer);
      }
      send(answer);
    } catch (error) {
      failures.push(error);
      send(null, 500);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
    assert.deepEqual(failures, []);
  });
  const { port } = server.address();
  relay.offer = encodeOperatorHelperOffer({
    v: 1,
    bridgeUrl: `http://127.0.0.1:${port}`,
    instanceId,
    homePublicKey: bytesToBase64Url(homeKey.publicKey),
    offerId,
    secret: bytesToBase64Url(secret),
  });
  return relay;
}
