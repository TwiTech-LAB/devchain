import {
  base64UrlToBytes,
  bytesToBase64Url,
  CryptoEnvelopeService,
  deriveKid,
  deriveOperatorSharedKey,
  generateX25519KeyPair,
  isE2eeEnvelope,
  isOperatorSealedRequest,
  OPERATOR_HOME_RECIPIENT,
  operatorAnswerContext,
  operatorSealedPath,
  parseOperatorHelperOffer,
  TUNNEL_OPERATOR_FRAME_TYPE,
  TUNNEL_OPERATOR_FRAME_VERSION,
  TUNNEL_OPERATOR_SEALED_FRAME_TYPE,
  TUNNEL_OPERATOR_SEALED_FRAME_VERSION,
  type OperatorSealedRequest,
  type TunnelOperatorSealedRequestFrame,
} from '@devchain/shared';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { readVmDirectory } from '../../../../../packages/operator-helper/src/profile';
import { SealedClient } from '../../../../../packages/operator-helper/src/sealed-client';
import { nothingHeld } from '../../common/test/operator-held.fixture';
import { fixtureTls } from '../../common/test/tls-fixture';
import { startTwoInstances, type TestInstance } from '../../common/test/two-instance.fixture';
import { certificateFingerprint } from '../../common/tls/certificate';
import { TunnelOperatorService } from '../cloud-tunnel/services/tunnel-operator.service';
import { E2eeKeypairService } from '../e2ee/services/e2ee-keypair.service';
import { operatorPublicSettingsRevision } from '../remotes/host/host-operator-public-settings-revision';
import { HostOperatorPublicSettingsService } from '../remotes/host/host-operator-public-settings.service';
import { SettingsService } from '../settings/services/settings.service';
import { OperatorHelperService } from './operator-helper.service';
import { OperatorMcpTunnelStatus } from './operator-mcp-tunnel-status';
import { OperatorPublicLinkService } from './operator-public-link.service';

const run = promisify(execFile);
const helperPackage = resolve(__dirname, '../../../../../packages/operator-helper');
const binary = join(helperPackage, 'dist/helper.mjs');
const config = '/api/operator-mcp';
const pendingPath = `${config}/helpers/pending`;
const mcpHeaders = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};
const clientInfo = { name: 'operator-helper-fixture', version: '1' };
const legacyVersion = '2025-06-18';
const modernVersion = '2026-07-28';
const modernMeta = {
  'io.modelcontextprotocol/protocolVersion': modernVersion,
  'io.modelcontextprotocol/clientInfo': clientInfo,
  'io.modelcontextprotocol/clientCapabilities': {},
};
const readTool = 'devchain_operations_read';
const partMarker = '\n===== result part =====\n';

type ToolResult = { isError?: boolean; content: [{ type: 'text'; text: string }] };

type RpcResult = {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: { code: number; message: string };
};

type Fallback = NonNullable<TunnelOperatorSealedRequestFrame['fallback']>;
type RelayVm = { remoteId: string; instanceId: string; tunnel: TunnelOperatorService };

function rpc(id: number, method: string, params: object = {}) {
  return { jsonrpc: '2.0', id, method, params };
}

async function startRelay(tunnel: TunnelOperatorService) {
  const instanceId = randomUUID();
  let lastFrame: OperatorSealedRequest | undefined;
  const requests: Array<Pick<OperatorSealedRequest, 'op' | 'recipient'>> = [];
  const delivered: string[] = [];
  let offline: { fallback: Fallback; vms: RelayVm[] } | null = null;
  const path = operatorSealedPath(instanceId);
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST' || request.url !== path) {
        response.writeHead(404).end();
        return;
      }
      request.setEncoding('utf8');
      let body = '';
      for await (const chunk of request) body += chunk;
      const frame: unknown = JSON.parse(body);
      if (!isOperatorSealedRequest(frame)) throw new Error('Invalid sealed relay frame');
      lastFrame = frame;
      requests.push({ op: frame.op, recipient: frame.recipient });
      if (offline && frame.recipient === OPERATOR_HOME_RECIPIENT) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            v: 1,
            rid: frame.rid,
            route: 'home-offline',
            eligible: offline.fallback.peers.map(({ remoteId }) => remoteId),
          }),
        );
        return;
      }
      if (!offline && frame.recipient !== OPERATOR_HOME_RECIPIENT) {
        response
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ v: 1, rid: frame.rid, route: 'home-online' }));
        return;
      }
      const vm = offline?.vms.find(({ remoteId }) => remoteId === frame.recipient);
      if (offline && !vm) {
        response.writeHead(404).end();
        return;
      }
      delivered.push(frame.recipient);
      const answer = await (vm?.tunnel ?? tunnel).handleSealed(
        {
          type: TUNNEL_OPERATOR_SEALED_FRAME_TYPE,
          v: TUNNEL_OPERATOR_SEALED_FRAME_VERSION,
          id: randomUUID(),
          clientIp: '127.0.0.1',
          frame,
          ...(vm && offline && { fallback: offline.fallback }),
        },
        vm?.instanceId ?? instanceId,
        () => false,
        nothingHeld,
      );
      response.writeHead(answer.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(answer.body));
    } catch (error) {
      response.writeHead(500).end(JSON.stringify({ error: String(error) }));
    }
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const bridgeUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    endpoint: { instanceId, bridgeUrl },
    requests,
    delivered,
    goOffline(fallback: Fallback, vms: RelayVm[]) {
      offline = { fallback, vms };
    },
    goOnline() {
      offline = null;
    },
    async replayLastCall() {
      const frame = lastFrame;
      if (frame?.op !== 'call') throw new Error('Expected to capture a sealed call');
      const response = await fetch(bridgeUrl + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(frame),
      });
      expect(response.status).toBe(200);
      return { frame, answer: (await response.json()) as unknown };
    },
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

function helperEnv(home: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.DEVCHAIN_HELPER_OFFER;
  return env;
}

function startStdio(home: string) {
  const child = spawn(process.execPath, [binary, 'serve'], { env: helperEnv(home), stdio: 'pipe' });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (text: string) => (stderr += text));
  const closed = once(child, 'close');
  let id = 0;
  return {
    async send(method: string, params?: object) {
      const message = rpc(++id, method, params);
      const read = once(lines, 'line', { signal: AbortSignal.timeout(8_000) });
      child.stdin.write(JSON.stringify(message) + '\n');
      const reply = await Promise.race([
        read.then(([line]) => JSON.parse(line) as RpcResult),
        closed.then(([code]) => {
          throw new Error(`Helper exited with ${code}: ${stderr}`);
        }),
      ]);
      expect(reply).toMatchObject({ jsonrpc: '2.0', id: message.id });
      return reply;
    },
    /** Writes every request before it reads an answer, as a client with queued calls does. */
    async sendTogether(method: string, requests: object[]) {
      const messages = requests.map((params) => rpc(++id, method, params));
      const answers = on(lines, 'line', { signal: AbortSignal.timeout(8_000) });
      child.stdin.write(messages.map((message) => JSON.stringify(message) + '\n').join(''));
      const replies: RpcResult[] = [];
      for await (const [line] of answers) {
        replies.push(JSON.parse(line) as RpcResult);
        if (replies.length === messages.length) break;
      }
      expect(replies.map((reply) => reply.id)).toEqual(messages.map((message) => message.id));
      return replies;
    },
    async close() {
      child.stdin.end();
      const [code] = await closed;
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    },
    async dispose() {
      lines.close();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    },
  };
}

// The full Home fixture verifies that authenticated tunnel calls reach the actual MCP
// and storage graph. Only the relay transport is replaced, and it sees ciphertext.
describe('Operator helper through the Home tunnel', () => {
  let instances: Awaited<ReturnType<typeof startTwoInstances>>;
  let relay: Awaited<ReturnType<typeof startRelay>>;

  beforeEach(async () => {
    instances = await startTwoInstances({
      healthIntervalMs: 600_000,
      syncIntervalMs: 600_000,
      reconcileIntervalMs: 600_000,
    });
    const { app } = instances.home;
    relay = await startRelay(app.get(TunnelOperatorService));
    const status = app.get(OperatorMcpTunnelStatus);
    status.bind(
      () => ({
        publicStatus: 'active',
        publicUrlBase: relay.endpoint.bridgeUrl,
        publicVersion: null,
        publicProgressSupported: false,
        publicFallbackSupported: false,
        publicPublishState: 'accepted',
      }),
      () => true,
      () => relay.endpoint,
    );
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `${config}/config`,
          payload: { publicEnabled: true },
        })
      ).statusCode,
    ).toBe(200);
  }, 30_000);

  afterEach(async () => {
    try {
      await relay?.close();
    } finally {
      await instances?.close();
    }
  });

  async function mintOffer() {
    const { offer } = await instances.home.app.get(OperatorHelperService).createOffer();
    return offer;
  }

  async function approve(kid?: string) {
    const { app } = instances.home;
    const response = await app.inject(pendingPath);
    expect(response.statusCode).toBe(200);
    const pending = response.json<Array<{ pendingId: string; kid: string; safetyCode: string }>>();
    expect(pending).toHaveLength(1);
    const [request] = pending;
    if (kid) expect(request.kid).toBe(kid);
    expect(
      (await app.inject({ method: 'POST', url: `${pendingPath}/${request.pendingId}/approve` }))
        .statusCode,
    ).toBe(204);
    return request;
  }

  it('enrolls and revokes an imported helper, refuses replay and gates the token lane separately', async () => {
    const { app } = instances.home;
    const offer = parseOperatorHelperOffer(await mintOffer());
    if (!offer) throw new Error('Home returned an invalid setup offer');
    const keypair = generateX25519KeyPair(randomBytes);
    const homePublicKey = base64UrlToBytes(offer.homePublicKey);
    const helper = new SealedClient({
      ...offer,
      homePublicKey,
      keypair,
      directory: instances.rootDir,
    });
    const request = rpc(1, 'tools/call', {
      name: readTool,
      arguments: { operation: 'health.check' },
    });
    const call = () => helper.call(request, mcpHeaders, AbortSignal.timeout(5_000));

    expect(
      await helper.enroll(offer.offerId, base64UrlToBytes(offer.secret), 'Imported helper'),
    ).toMatchObject({ state: 'pending' });
    expect(await helper.status()).toMatchObject({ state: 'pending' });
    await expect(call()).rejects.toThrow('Waiting for approval');
    expect(await approve(keypair.kid)).toMatchObject({ safetyCode: helper.safetyCode });
    expect(await helper.status()).toMatchObject({ state: 'approved' });

    const tokenReply = await app.inject({ method: 'POST', url: `${config}/token` });
    expect(tokenReply.statusCode).toBe(201);
    const { token } = tokenReply.json<{ token: string }>();
    const tokenAccess = (tokenAccessEnabled: boolean) =>
      app.inject({
        method: 'PUT',
        url: `${config}/config`,
        payload: { tokenAccessEnabled },
      });
    expect((await tokenAccess(true)).statusCode).toBe(200);
    const { publicLinkId } = app.get(SettingsService).getOperatorMcpSettings();
    if (!publicLinkId) throw new Error('Home did not create an Operator link');
    const tokenCall = () =>
      app.get(TunnelOperatorService).handle(
        {
          type: TUNNEL_OPERATOR_FRAME_TYPE,
          v: TUNNEL_OPERATOR_FRAME_VERSION,
          id: randomUUID(),
          linkHash: createHash('sha256').update(publicLinkId).digest('hex'),
          clientIp: '127.0.0.1',
          headers: { ...mcpHeaders, authorization: `Bearer ${token}` },
          body: request,
        },
        () => true,
        nothingHeld,
      );
    expect(await tokenCall()).toMatchObject({ status: 200 });
    expect((await tokenAccess(false)).json()).toMatchObject({
      publicEnabled: true,
      tokenAccessEnabled: false,
    });
    expect(await tokenCall()).toMatchObject({ status: 404, body: null });
    const answer = await call();
    expect(answer.status).toBe(200);
    const reply = JSON.parse(answer.body ?? '') as { id: number; result: ToolResult };
    expect(reply.id).toBe(request.id);
    expect(reply.result.isError).toBeUndefined();
    expect(JSON.parse(reply.result.content[0].text)).toMatchObject({ status: 'ok' });

    const replay = await relay.replayLastCall();
    if (!isE2eeEnvelope(replay.answer)) throw new Error('Expected an encrypted replay refusal');
    const homeKid = deriveKid(homePublicKey);
    const sharedKey = deriveOperatorSharedKey(keypair.privateKey, homePublicKey);
    const crypto = new CryptoEnvelopeService(
      {
        resolveSealKey: () => ({ kid: keypair.kid, key: sharedKey }),
        getKeyById: (kid) => (kid === homeKid ? sharedKey : undefined),
      },
      randomBytes,
    );
    expect(
      await crypto.open(replay.answer, operatorAnswerContext(offer.instanceId, replay.frame)),
    ).toMatchObject({ code: 'REPLAY_REFUSED' });

    const link = app.get(OperatorPublicLinkService);
    const approvedVersion = link.read().version;
    const { kid, approvedAt } = app.get(SettingsService).getOperatorMcpSettings()
      .approvedHelpers[0];
    const query = new URLSearchParams({ approvedAt });
    expect(
      (await app.inject({ method: 'DELETE', url: `${config}/helpers/${kid}?${query}` })).statusCode,
    ).toBe(204);
    expect(link.read().version).not.toBe(approvedVersion);
    expect(await helper.status()).toMatchObject({ state: 'revoked' });
    await expect(call()).rejects.toThrow('Not approved on home');
  });

  it('routes sealed calls with two VMs, preserves result ownership, and refreshes a rotated key', async () => {
    const { home, host } = instances;
    const secondHost = await instances.startAdditionalHost();
    const link = home.app.get(OperatorPublicLinkService);
    const fingerprint = certificateFingerprint(fixtureTls.cert);

    async function addVm(instance: TestInstance, name: string) {
      const { id: remoteId } = await instances.registerRemote(name, instance);
      return { instance, instanceId: randomUUID(), remoteId, name };
    }

    const primary = await addVm(host, 'Primary VM');
    const secondary = await addVm(secondHost, 'Secondary VM');
    const vms = [primary, secondary].sort((a, b) => a.remoteId.localeCompare(b.remoteId));

    async function confirmKey({ instance, instanceId, remoteId }: typeof primary) {
      const { publicKey, kid } = await instance.app.get(E2eeKeypairService).getOrCreate();
      expect(
        await link.confirmVmBinding(
          remoteId,
          fingerprint,
          { cloudInstanceId: instanceId, publicKey: bytesToBase64Url(publicKey), kid },
          () => true,
        ),
      ).toBe(true);
      return kid;
    }

    const originalKid = await confirmKey(primary);
    expect(await confirmKey(secondary)).not.toBe(originalKid);
    const offer = parseOperatorHelperOffer(await mintOffer());
    if (!offer) throw new Error('Home returned an invalid setup offer');
    const profile = {
      ...offer,
      homePublicKey: base64UrlToBytes(offer.homePublicKey),
      keypair: generateX25519KeyPair(randomBytes),
      directory: await mkdtemp(join(instances.rootDir, 'helper-')),
    };
    const helper = new SealedClient(profile);
    const enrolled = await helper.enroll(offer.offerId, base64UrlToBytes(offer.secret), 'Two VMs');
    expect(enrolled).toMatchObject({
      state: 'pending',
      directory: { vms: vms.map(({ remoteId, instanceId }) => ({ remoteId, instanceId })) },
    });
    const initialVersion = enrolled.directory?.dirVersion ?? 0;
    expect(initialVersion).toBeGreaterThan(0);
    await approve(profile.keypair.kid);

    const peers = vms.map(({ remoteId, name }) => ({ remoteId, name }));
    async function goOffline() {
      const {
        publicEnabled,
        tokenAccessEnabled,
        linkHash,
        allowlist,
        confirmDestructive,
        approvedHelpers,
        version,
      } = link.read();
      for (const { instance, remoteId, name } of vms) {
        const snapshot = {
          publicEnabled,
          tokenAccessEnabled,
          linkHash,
          allowlist,
          confirmDestructive,
          approvedHelpers,
          version,
          remoteId,
          name,
        };
        await instance.app.get(HostOperatorPublicSettingsService).accept({
          revision: operatorPublicSettingsRevision(snapshot),
          settings: snapshot,
        });
      }
      relay.goOffline(
        { version, peers },
        vms.map(({ instance, remoteId, instanceId }) => ({
          remoteId,
          instanceId,
          tunnel: instance.app.get(TunnelOperatorService),
        })),
      );
    }

    async function projectOn(instance: TestInstance, name: string, description = '') {
      return instance.storage.createProject({
        rootPath: await mkdtemp(join(instance.dataDir, 'project-')),
        name,
        description,
        isTemplate: false,
      });
    }

    let id = 0;
    async function call(method: string, params?: object) {
      const request = rpc(++id, method, params);
      const answer = await helper.call(request, mcpHeaders, AbortSignal.timeout(5_000));
      expect(answer.status).toBe(200);
      const result = JSON.parse(answer.body ?? '') as RpcResult;
      expect(result).toMatchObject({ jsonrpc: '2.0', id: request.id });
      expect(result.error).toBeUndefined();
      return result.result;
    }

    const tool = async (name: string, args: object) =>
      (await call('tools/call', { name, arguments: args })) as ToolResult;
    const readProject = (args: object) => tool(readTool, { operation: 'projects.get', ...args });
    const homeProject = await projectOn(home, 'Home project');
    const homeRead = await readProject({ params: { id: homeProject.id } });
    expect(homeRead.isError).toBeUndefined();
    expect(JSON.parse(homeRead.content[0].text)).toMatchObject({ id: homeProject.id });
    expect(relay.delivered.at(-1)).toBe(OPERATOR_HOME_RECIPIENT);

    await goOffline();
    const requestCount = relay.requests.length;
    const deliveredCount = relay.delivered.length;
    const write = await tool('devchain_operations_write', {
      operation: 'projects.update',
      params: { id: homeProject.id },
      body: { name: 'Must not be written' },
    });
    expect(write.isError).toBe(true);
    expect(JSON.parse(write.content[0].text)).toMatchObject({ code: 'HOME_OFFLINE_RETRY' });
    expect(relay.requests.slice(requestCount)).toEqual([
      { op: 'call', recipient: OPERATOR_HOME_RECIPIENT },
    ]);
    expect(relay.delivered).toHaveLength(deliveredCount);
    expect((await home.storage.getProject(homeProject.id)).name).toBe(homeProject.name);

    expect(await call('tools/list')).toMatchObject({
      tools: expect.arrayContaining([expect.objectContaining({ name: readTool })]),
    });
    expect(relay.delivered.slice(deliveredCount)).toEqual([vms[0].remoteId]);

    const target = vms[1];
    const description = 'VM paged payload '.repeat(5_000) + 'End of VM result';
    const project = await projectOn(target.instance, 'VM project', description);
    const params = { id: project.id };
    const beforeAmbiguous = relay.requests.length;
    const ambiguous = await readProject({ params });
    expect(ambiguous.isError).toBe(true);
    expect(JSON.parse(ambiguous.content[0].text)).toMatchObject({
      code: 'TARGET_REQUIRED',
      details: { peers },
    });
    expect(relay.requests).toHaveLength(beforeAmbiguous);

    const first = await readProject({ params, target: { remoteId: target.remoteId } });
    expect(first.isError).toBeUndefined();
    const [head, trailer] = first.content[0].text.split(partMarker);
    const { resultId, nextOffset } = JSON.parse(trailer) as {
      resultId: string;
      nextOffset: number;
    };
    expect(nextOffset).toBeGreaterThan(0);
    expect(relay.delivered.at(-1)).toBe(target.remoteId);
    let text = head;
    let offset: number | null = nextOffset;
    while (offset !== null) {
      const continuation = await readProject({ resultId, resultOffset: offset });
      expect(continuation.isError).toBeUndefined();
      expect(relay.delivered.at(-1)).toBe(target.remoteId);
      const [part, next] = continuation.content[0].text.split(partMarker);
      const page = JSON.parse(next) as { resultId: string; nextOffset: number | null };
      expect(page.resultId).toBe(resultId);
      if (page.nextOffset !== null) expect(page.nextOffset).toBeGreaterThan(offset);
      offset = page.nextOffset;
      text += part;
    }
    expect(text).toContain(`"id": "${project.id}"`);
    expect(text).toContain(description);

    const primaryProject = await projectOn(host, 'Project on the re-keyed VM');
    relay.goOnline();
    host.sqlite.prepare("DELETE FROM settings WHERE key = 'cloud.e2ee.keypair'").run();
    primary.instance = await instances.restartHost();
    const newKid = await confirmKey(primary);
    expect(newKid).not.toBe(originalKid);
    const beforeRefresh = relay.requests.length;
    await call('tools/list');
    expect(relay.requests.slice(beforeRefresh)).toEqual([
      { op: 'call', recipient: vms[0].remoteId },
      { op: 'call', recipient: OPERATOR_HOME_RECIPIENT },
      { op: 'status', recipient: OPERATOR_HOME_RECIPIENT },
    ]);
    const updated = await readVmDirectory(profile);
    expect(updated?.dirVersion).toBeGreaterThan(initialVersion);
    expect(updated?.vms).toContainEqual(
      expect.objectContaining({ remoteId: primary.remoteId, kid: newKid }),
    );

    await goOffline();
    const afterRotation = await readProject({
      params: { id: primaryProject.id },
      target: { remoteId: primary.remoteId },
    });
    expect(afterRotation.isError).toBeUndefined();
    expect(JSON.parse(afterRotation.content[0].text)).toMatchObject({ id: primaryProject.id });
    expect(relay.delivered.at(-1)).toBe(primary.remoteId);
  }, 30_000);

  // A subprocess exercises the packaged entry point, newline framing and the real
  // MCP negotiation. A paged Home read exercises the identity on the continuation.
  it('runs both MCP revisions over stdio and keeps result continuations bound to the helper', async () => {
    await run('pnpm', ['--filter', 'devchain-operator-helper', 'build'], {
      cwd: helperPackage,
      timeout: 45_000,
    });
    const { storage, dataDir } = instances.home;
    const marker = 'Helper-owned result end';
    const description = 'Paged payload '.repeat(7_000) + marker;
    const rootPath = await mkdtemp(join(dataDir, 'project-'));
    const project = await storage.createProject({
      rootPath,
      name: 'Helper result fixture',
      description,
      isTemplate: false,
    });
    const clients: ReturnType<typeof startStdio>[] = [];
    try {
      const kids = [];
      for (const name of ['helper-one', 'helper-two']) {
        const home = join(instances.rootDir, name);
        await mkdir(home, { mode: 0o700 });
        const { stdout, stderr } = await run(process.execPath, [binary, 'enroll'], {
          env: { ...helperEnv(home), DEVCHAIN_HELPER_OFFER: await mintOffer() },
          timeout: 8_000,
        });
        expect(stderr).toBe('');
        expect(stdout).toContain('Enrollment pending');
        const { kid, safetyCode } = await approve();
        expect(stdout).toContain(`Safety code ${safetyCode}`);
        kids.push(kid);
        clients.push(startStdio(home));
      }
      expect(new Set(kids).size).toBe(2);
      const [owner, other] = clients;
      for (const client of clients) {
        expect(
          await client.send('initialize', {
            protocolVersion: legacyVersion,
            capabilities: {},
            clientInfo,
          }),
        ).toMatchObject({
          result: { protocolVersion: legacyVersion, serverInfo: { name: 'devchain-operator-mcp' } },
        });
        expect(await client.send('initialize', { _meta: modernMeta })).toMatchObject({
          error: { code: -32601 },
        });
        expect(await client.send('server/discover', { _meta: modernMeta })).toMatchObject({
          result: { supportedVersions: [modernVersion] },
        });
      }
      const operation = 'projects.get';
      for (const metadata of [{}, { _meta: modernMeta }]) {
        expect(await owner.send('tools/list', metadata)).toMatchObject({
          result: { tools: expect.arrayContaining([expect.objectContaining({ name: readTool })]) },
        });
        const request = (args: object) => ({
          ...metadata,
          name: readTool,
          arguments: { operation, ...args },
        });
        const initial = await owner.send('tools/call', request({ params: { id: project.id } }));
        expect(initial.error).toBeUndefined();
        const first = initial.result as ToolResult;
        expect(first.isError).toBeUndefined();
        const [firstPart, trailer] = first.content[0].text.split(partMarker);
        const { resultId, nextOffset } = JSON.parse(trailer) as {
          resultId: string;
          nextOffset: number;
        };
        expect(nextOffset).toBeGreaterThan(0);
        const rejected = await other.send(
          'tools/call',
          request({ resultId, resultOffset: nextOffset }),
        );
        expect(rejected.result).toMatchObject({ isError: true });
        const error = (rejected.result as ToolResult).content[0].text;
        expect(JSON.parse(error)).toMatchObject({ status: 410, code: 'RESULT_EXPIRED' });
        expect(error).not.toContain(marker);

        let text = firstPart;
        let offset: number | null = nextOffset;
        while (offset !== null) {
          const accepted = await owner.send(
            'tools/call',
            request({ resultId, resultOffset: offset }),
          );
          expect(accepted.error).toBeUndefined();
          const page = accepted.result as ToolResult;
          expect(page.isError).toBeUndefined();
          const [part, next] = page.content[0].text.split(partMarker);
          const continuation = JSON.parse(next) as { resultId: string; nextOffset: number | null };
          expect(continuation.resultId).toBe(resultId);
          if (continuation.nextOffset !== null)
            expect(continuation.nextOffset).toBeGreaterThan(offset);
          text += part;
          offset = continuation.nextOffset;
        }
        expect(text.includes(description)).toBe(true);
      }
      // A held change read must not delay the next command of a serial client.
      const changes = { operation: 'projects.get-changes', params: { id: project.id } };
      const bootstrap = await owner.send('tools/call', { name: readTool, arguments: changes });
      const { cursor } = JSON.parse((bootstrap.result as ToolResult).content[0].text) as {
        cursor: string;
      };
      const idle = async (id: string) =>
        (
          await owner.send('tools/call', {
            name: readTool,
            arguments: { ...changes, query: { after: id } },
          })
        ).result as ToolResult;
      const immediate = await idle(cursor);
      const [waited, written] = await owner.sendTogether('tools/call', [
        { name: readTool, arguments: { ...changes, query: { after: cursor, waitMs: 20_000 } } },
        {
          name: 'devchain_operations_write',
          arguments: {
            operation: 'projects.update',
            params: { id: project.id },
            body: { name: 'Written after a waiting read' },
          },
        },
      ]);
      expect((written.result as ToolResult).isError).toBeUndefined();
      // The helper asked for no wait, so the answer is the plain read without `waited`.
      expect(waited.result).toEqual(immediate);
      expect(JSON.parse(immediate.content[0].text)).toEqual({ outcome: 'unchanged' });

      await Promise.all(clients.map((client) => client.close()));
    } finally {
      await Promise.all(clients.map((client) => client.dispose()));
    }
  }, 65_000);
});
