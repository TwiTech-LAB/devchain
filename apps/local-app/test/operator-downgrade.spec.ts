// pnpm --filter local-app exec jest --config test/operator-downgrade.config.cjs --runInBand
import { execFileSync, fork } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import WebSocket from 'ws';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  generateX25519KeyPair,
  isE2eeEnvelope,
  OPERATOR_PROGRESS_CAPABILITY,
  parseOperatorHelperOffer,
  TUNNEL_OPERATOR_FRAME_TYPE,
  TUNNEL_OPERATOR_SEALED_FRAME_TYPE,
  type TunnelOperatorRequestFrame,
  type TunnelOperatorSealedRequestFrame,
} from '@devchain/shared';
import { SealedClient } from '../../../packages/operator-helper/src/sealed-client';
import { nothingHeld } from '../src/common/test/operator-held.fixture';
import { startTwoInstances } from '../src/common/test/two-instance.fixture';
import { fixtureTls } from '../src/common/test/tls-fixture';
import { certificateFingerprint } from '../src/common/tls/certificate';
import { resetEnvConfig } from '../src/common/config/env.config';
import { SettingsService } from '../src/modules/settings/services/settings.service';
import { E2eeKeypairService } from '../src/modules/e2ee/services/e2ee-keypair.service';
import { TunnelOperatorService } from '../src/modules/cloud-tunnel/services/tunnel-operator.service';
import { OperatorHelperService } from '../src/modules/operator-mcp/operator-helper.service';
import { OperatorMcpAccessService } from '../src/modules/operator-mcp/operator-mcp-access.service';
import { OperatorMcpTunnelStatus } from '../src/modules/operator-mcp/operator-mcp-tunnel-status';
import { OperatorPublicLinkService } from '../src/modules/operator-mcp/operator-public-link.service';
import { operatorPublicSettingsRevision } from '../src/modules/remotes/host/host-operator-public-settings-revision';
import { HostOperatorPublicSettingsService } from '../src/modules/remotes/host/host-operator-public-settings.service';

const previous = '86b0fdd768032eac5c52c49f9131711bab20a47a';
const repo = resolve(__dirname, '../../..');
const bridge = join(repo, 'apps/devchain-bridge');
const native = process.getBuiltinModule('node:module').createRequire(__filename);
const { isolatedPostgres, writeFixtureKeys } = native(
  join(bridge, 'test/isolated-postgres.ts'),
) as typeof import('../../devchain-bridge/test/isolated-postgres');

function buildPrevious(root: string) {
  const archive = execFileSync(
    'git',
    [
      '-C',
      repo,
      'archive',
      previous,
      'apps/devchain-bridge/src',
      'apps/devchain-bridge/tsconfig.json',
      'apps/devchain-bridge/drizzle',
      'packages/shared/src',
      'packages/shared/tsconfig.json',
      'packages/shared/package.json',
    ],
    { maxBuffer: 32 * 1024 * 1024 },
  );
  execFileSync('tar', ['-x', '-C', root], { input: archive });
  symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'));
  const old = join(root, 'apps/devchain-bridge');
  const shared = join(root, 'packages/shared');
  const deps = join(old, 'node_modules/@devchain');
  mkdirSync(deps, { recursive: true });
  symlinkSync(shared, join(deps, 'shared'));
  for (const name of ['auth-common', 'identity-webhook-client'])
    symlinkSync(join(bridge, 'node_modules/@devchain', name), join(deps, name));
  for (const cwd of [shared, old])
    execFileSync(
      process.execPath,
      [native.resolve('typescript/bin/tsc'), '--noCheck', '--incremental', 'false'],
      { cwd, timeout: 60000 },
    );
  return old;
}

type State = {
  homeOnline: boolean;
  vmOnline: boolean;
  row?: {
    members: { instanceId: string; remoteId: string }[];
    revision: string;
    version: string;
    published: string;
  };
};
async function launch(directory: string, root: string, url: string, owner: string, port = 0) {
  const enabled = directory === bridge;
  const child = fork(
    join(bridge, 'test/operator-downgrade.mjs'),
    [directory, String(port), owner],
    {
      cwd: root,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      execArgv: [],
      timeout: 60000,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        NODE_ENV: 'production',
        LOG_LEVEL: 'silent',
        DATABASE_URL: url,
        BRIDGE_PUBLIC_URL: 'https://127.0.0.1',
        IDENTITY_SERVICE_URL: 'https://identity.example.test',
        IDENTITY_WEBHOOK_HMAC_SECRET: randomBytes(32).toString('hex'),
        DEVCHAIN_OPERATOR_PROGRESS_ENABLED: String(enabled),
        ...(enabled ? { DEVCHAIN_OPERATOR_OAUTH_KEYS_FILE: join(root, 'keys.json') } : {}),
      },
    },
  );
  const exit = once(child, 'exit');
  const receive = async () => {
    const [message] = await once(child, 'message', { signal: AbortSignal.timeout(12000) });
    if (message.failure) throw new Error('Bridge failed at ' + message.failure);
    return message;
  };
  const info = await receive();
  expect(info.enabled).toBe(enabled);
  return {
    url: 'http://127.0.0.1:' + info.port,
    port: info.port as number,
    jwt: info.jwt as string,
    async state(home: string, vm: string): Promise<State> {
      child.send({ home, vm });
      return receive();
    },
    async close() {
      if (child.connected) child.send({ stop: true });
      const [code] = await exit;
      expect(code).toBe(0);
    },
  };
}

type Running = Awaited<ReturnType<typeof launch>>;
function peer(tunnel: TunnelOperatorService, role: 'home' | 'host') {
  const keys = generateKeyPairSync('ed25519');
  let socket: WebSocket | undefined;
  let instanceId: string | undefined;
  const delivered: string[] = [];
  const close = async () => {
    if (!socket || socket.readyState === WebSocket.CLOSED) return;
    const closed = once(socket, 'close', { signal: AbortSignal.timeout(5000) });
    socket.close();
    await closed;
  };
  return {
    close,
    delivered,
    async connect(active: Running, operatorLink?: object) {
      const ws = new WebSocket(active.url.replace('http:', 'ws:') + '/v1/tunnel', {
        headers: { authorization: 'Bearer ' + active.jwt },
      });
      socket = ws;
      const frame = async () =>
        JSON.parse(String((await once(ws, 'message', { signal: AbortSignal.timeout(5000) }))[0]));
      const challenge = await frame();
      const signature = sign(
        null,
        Buffer.from(challenge.nonce + (instanceId ?? '') + challenge.ts),
        keys.privateKey,
      );
      ws.send(
        JSON.stringify({
          type: 'attest',
          protocolVersion: '2',
          operatorProgress: OPERATOR_PROGRESS_CAPABILITY,
          label: role,
          role: role === 'host' ? 'host' : undefined,
          instanceId,
          operatorLink,
          publicKey: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
          signature: signature.toString('base64'),
        }),
      );
      const ready = await frame();
      expect(ready.type).toBe('ready');
      if (instanceId) expect(ready.instanceId).toBe(instanceId);
      instanceId = ready.instanceId;
      ws.on('message', async (bytes) => {
        const request = JSON.parse(String(bytes)) as
          | TunnelOperatorRequestFrame
          | TunnelOperatorSealedRequestFrame;
        if (request.type === TUNNEL_OPERATOR_FRAME_TYPE) {
          const answer = await tunnel.handle(request, () => true, nothingHeld);
          if (request.fallback?.tokenChecked && answer.status === 200) delivered.push('token');
          ws.send(JSON.stringify(answer));
        } else if (request.type === TUNNEL_OPERATOR_SEALED_FRAME_TYPE) {
          const answer = await tunnel.handleSealed(
            request,
            ready.instanceId,
            () => false,
            nothingHeld,
          );
          if (
            request.fallback &&
            isE2eeEnvelope(request.frame.envelope) &&
            isE2eeEnvelope(answer.body)
          )
            delivered.push('encrypted');
          ws.send(JSON.stringify(answer));
        }
      });
      return ready.instanceId as string;
    },
    async publish(links: OperatorPublicLinkService) {
      const { publicEnabled, linkHash, tokenSha256, version, members } = links.read();
      const progressPolicy = links.progressPolicy(instanceId!);
      const id = randomUUID();
      const result = once(socket!, 'message', { signal: AbortSignal.timeout(5000) });
      socket!.send(
        JSON.stringify({
          type: 'ctrl',
          ctrl: 'operator_link_set',
          v: 1,
          id,
          publicEnabled,
          linkHash,
          tokenSha256,
          version,
          members,
          progressPolicy,
        }),
      );
      const reply = JSON.parse(String((await result)[0]));
      expect(reply).toMatchObject({
        id,
        accepted: true,
        acceptedVersion: version,
        progressReceipt: { revision: progressPolicy.revision },
      });
    },
  };
}

it('routes the same token link and paired encrypted helper to the same VM before and after a paused bridge downgrade with Home offline', async () => {
  const root = mkdtempSync(join(tmpdir(), 'operator-downgrade-'));
  const owner = randomUUID();
  let database: ReturnType<typeof isolatedPostgres> | undefined;
  let running: Running | undefined;
  let apps: Awaited<ReturnType<typeof startTwoInstances>> | undefined;
  const peers: ReturnType<typeof peer>[] = [];
  try {
    const old = buildPrevious(root);
    database = isolatedPostgres();
    writeFixtureKeys(join(root, 'keys.json'));
    running = await launch(bridge, root, database.url, owner);
    const { url, port } = running;
    apps = await startTwoInstances({
      healthIntervalMs: 600000,
      syncIntervalMs: 600000,
      reconcileIntervalMs: 600000,
    });
    const { home, host } = apps;
    const pc = peer(home.app.get(TunnelOperatorService), 'home');
    const vm = peer(host.app.get(TunnelOperatorService), 'host');
    peers.push(pc, vm);
    const homeId = await pc.connect(running);
    const vmId = await vm.connect(running);
    const status = home.app.get(OperatorMcpTunnelStatus);
    status.bind(
      () => ({
        publicStatus: 'active',
        publicUrlBase: url,
        publicVersion: null,
        publicProgressSupported: true,
        publicFallbackSupported: true,
        publicPublishState: 'accepted',
      }),
      () => true,
      () => ({ instanceId: homeId, bridgeUrl: url }),
    );
    const access = home.app.get(OperatorMcpAccessService);
    const { token } = await access.replaceToken({ createOnly: true });
    await access.updateConfig({
      publicEnabled: true,
      tokenAccessEnabled: true,
      publicAllowlist: ['127.0.0.1/32'],
    });
    const { id: remoteId, name } = await apps.registerRemote('Downgrade VM');
    const project = await host.storage.createProject({
      name: 'Existing VM project',
      rootPath: await mkdtemp(join(host.dataDir, 'project-')),
      description: null,
      isTemplate: false,
    });
    await apps.bindProject(project.id, remoteId);
    const links = home.app.get(OperatorPublicLinkService);
    const key = await host.app.get(E2eeKeypairService).getOrCreate();
    await links.confirmVmBinding(
      remoteId,
      certificateFingerprint(fixtureTls.cert),
      { cloudInstanceId: vmId, kid: key.kid, publicKey: bytesToBase64Url(key.publicKey) },
      () => true,
    );
    await pc.publish(links);
    const helpers = home.app.get(OperatorHelperService);
    const offer = parseOperatorHelperOffer((await helpers.createOffer()).offer)!;
    const helper = new SealedClient({
      ...offer,
      homePublicKey: base64UrlToBytes(offer.homePublicKey),
      keypair: generateX25519KeyPair(randomBytes),
      directory: await mkdtemp(join(root, 'helper-')),
    });
    const enrolled = await helper.enroll(
      offer.offerId,
      base64UrlToBytes(offer.secret),
      'Existing helper',
    );
    expect(enrolled.state).toBe('pending');
    expect(enrolled.directory?.vms.map((v) => v.instanceId)).toEqual([vmId]);
    const [request] = helpers.listPending();
    expect(request.safetyCode === helper.safetyCode).toBe(true);
    await helpers.decide(request.pendingId, 'approved');
    expect((await helper.status()).state).toBe('approved');
    await pc.publish(links);
    const {
      version,
      publicEnabled,
      tokenAccessEnabled,
      linkHash,
      allowlist,
      confirmDestructive,
      approvedHelpers,
    } = links.read();
    const settings = {
      version,
      publicEnabled,
      tokenAccessEnabled,
      linkHash,
      allowlist,
      confirmDestructive,
      approvedHelpers,
      remoteId,
      name,
    };
    const vmSettings = host.app.get(HostOperatorPublicSettingsService);
    await vmSettings.accept({ revision: operatorPublicSettingsRevision(settings), settings });
    const linkId = home.app.get(SettingsService).getOperatorMcpSettings().publicLinkId;
    const endpoint = url + '/v1/operator-links/' + homeId + '/' + linkId + '/mcp';
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    const announce = { v: 1, version, publicEnabled, linkHash, tokenSha256: null };
    await pc.close();
    await home.close();
    // Only the remaining app is a claimed VM. The two-instance harness shares process.env.
    const claim = join(root, 'claim');
    mkdirSync(claim);
    writeFileSync(
      join(claim, 'claim.json'),
      JSON.stringify({ homePath: host.dataDir, userName: 'vm' }),
    );
    process.env.DEVCHAIN_HOST_ETC_DIR = claim;
    resetEnvConfig();
    expect(host.app.get(OperatorMcpAccessService).isClaimed()).toBe(true);
    await vm.close();
    let seq = 0;
    async function readBoth(active: Running, expectedName: string) {
      expect(active.url).toBe(url);
      await vm.connect(active, announce);
      const state = await active.state(homeId, vmId);
      expect(state.homeOnline).toBe(false);
      expect(state.vmOnline).toBe(true);
      expect(state.row?.members).toEqual([{ name, remoteId, instanceId: vmId }]);
      expect(state.row?.version).toBe(version);
      expect(state.row?.revision).toBeTruthy();
      const read = () => ({
        jsonrpc: '2.0',
        id: ++seq,
        method: 'tools/call',
        params: {
          name: 'devchain_operations_read',
          arguments: {
            operation: 'projects.get',
            params: { id: project.id },
            target: { remoteId },
          },
        },
      });
      const before = vm.delivered.length;
      const denied = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(read()),
      });
      expect(denied.status).toBe(401);
      expect(vm.delivered).toHaveLength(before);
      const manual = await fetch(endpoint, {
        method: 'POST',
        headers: { ...headers, authorization: 'Bearer ' + token },
        body: JSON.stringify(read()),
      });
      expect(manual.status).toBe(200);
      const sealed = await helper.call(read(), headers, AbortSignal.timeout(8000));
      expect(sealed.status).toBe(200);
      for (const text of [await manual.text(), sealed.body]) {
        const response = JSON.parse(text ?? '');
        expect(response.result?.isError).toBeUndefined();
        const data = JSON.parse(response.result.content[0].text);
        expect(data.id).toBe(project.id);
        expect(data.name).toBe(expectedName);
      }
      expect(vm.delivered.slice(before)).toEqual(['token', 'encrypted']);
      expect((await active.state(homeId, vmId)).homeOnline).toBe(false);
      await vm.close();
      return state.row;
    }
    const before = await readBoth(running, project.name);
    console.info(
      'Current bridge through 0007, Home offline, one persisted VM. Token and sealed projects.get each returned 200. No-token request refused with 401.',
    );
    await running.close();
    const changed = await host.storage.updateProject(project.id, {
      name: 'Fresh VM value after shutdown',
    });
    expect(changed.name).not.toBe(project.name);
    running = await launch(old, root, database.url, owner, port);
    const unavailable = async () => {
      expect((await fetch(url + '/v1/operator/mcp', { method: 'POST' })).status).toBe(404);
      expect((await fetch(url + '/.well-known/oauth-authorization-server')).status).toBe(404);
      expect((await fetch(url + '/oauth/token', { method: 'POST' })).status).toBe(404);
    };
    await unavailable();
    const after = await readBoth(running, changed.name);
    expect(JSON.stringify(before) === JSON.stringify(after)).toBe(true);
    await unavailable();
    console.info(
      'Previous bridge ' +
        previous +
        ', Home still offline. Both routes returned the updated VM project with 200. Same origin, link, helper, VM and publication. Missing bearer refused with 401. Discovery, token and OAuth MCP each returned 404.',
    );
  } finally {
    for (const p of peers) await p.close();
    await running?.close();
    await apps?.close();
    database?.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 120000);
