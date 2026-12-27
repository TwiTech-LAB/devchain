import {
  isOperatorSealedRequest,
  operatorSealedPath,
  TUNNEL_OPERATOR_SEALED_FRAME_TYPE,
  TUNNEL_OPERATOR_SEALED_FRAME_VERSION,
} from '@devchain/shared';
import {
  Client,
  StreamableHTTPClientTransport,
  type Transport,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { nothingHeld } from '../../common/test/operator-held.fixture';
import { startTwoInstances, waitForValue } from '../../common/test/two-instance.fixture';
import { TunnelOperatorService } from '../cloud-tunnel/services/tunnel-operator.service';
import { ProjectChangeJournal } from '../project-changes/project-change-journal';
import { ProjectChangesWaitService } from '../projects/services/project-changes-wait.service';
import { OperatorHelperService } from './operator-helper.service';
import { OperatorMcpTunnelStatus } from './operator-mcp-tunnel-status';

const run = promisify(execFile);
const helperPackage = resolve(__dirname, '../../../../../packages/operator-helper');
const modernVersion = '2026-07-28';
const eras = [
  { era: 'legacy', mode: 'legacy' },
  { era: 'modern', mode: { pin: modernVersion } },
] as const;

type ToolResult = { isError?: boolean; content: Array<{ type: string; text?: string }> };

/** Pack the workspace helper as the release does and extract it outside the workspace. */
async function packHelper(directory: string): Promise<string> {
  await run('pnpm', ['--filter', 'devchain-operator-helper', 'build'], {
    cwd: helperPackage,
    timeout: 60_000,
  });
  const { stdout } = await run(
    'npm',
    ['pack', '--ignore-scripts', '--json', '--pack-destination', directory],
    { cwd: helperPackage, env: { ...process.env, npm_config_cache: join(directory, 'npm-cache') } },
  );
  const [{ filename }] = JSON.parse(stdout) as [{ filename: string }];
  await run('tar', ['-xzf', join(directory, filename), '-C', directory]);
  return join(directory, 'package', 'dist', 'helper.mjs');
}

/** Forward sealed frames to the Home tunnel service. The relay sees only ciphertext. */
async function startRelay(tunnel: TunnelOperatorService) {
  const instanceId = randomUUID();
  const path = operatorSealedPath(instanceId);
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST' || request.url !== path) {
        response.writeHead(404).end();
        return;
      }
      let body = '';
      for await (const chunk of request.setEncoding('utf8')) body += chunk;
      const frame: unknown = JSON.parse(body);
      if (!isOperatorSealedRequest(frame)) throw new Error('Invalid sealed relay frame');
      const answer = await tunnel.handleSealed(
        {
          type: TUNNEL_OPERATOR_SEALED_FRAME_TYPE,
          v: TUNNEL_OPERATOR_SEALED_FRAME_VERSION,
          id: randomUUID(),
          clientIp: '127.0.0.1',
          frame,
        },
        instanceId,
        () => false,
        nothingHeld,
      );
      response.writeHead(answer.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(answer.body));
    } catch (error) {
      response.writeHead(500).end(JSON.stringify({ error: String(error) }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    endpoint: {
      instanceId,
      bridgeUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    },
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

function helperEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('DEVCHAIN_HELPER_')) env[key] = value;
  }
  return { ...env, HOME: home, USERPROFILE: home };
}

/** Start `serve-http` from the archive and wait for its ready line. */
async function startHttp(helper: string, home: string, instanceId: string, token: string) {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, 'close');
  const child = spawn(
    process.execPath,
    [helper, 'serve-http', '--instance', instanceId, '--port', String(port)],
    {
      env: { ...helperEnv(home), DEVCHAIN_HELPER_HTTP_TOKEN: token },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const url = `http://127.0.0.1:${port}/mcp`;
  let stdout = '';
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (text: string) => (stderr += text));
  await new Promise<void>((resolve, reject) => {
    child.stdout.setEncoding('utf8').on('data', (text: string) => {
      stdout += text;
      if (stdout === `Ready at ${url}\n`) resolve();
    });
    child.once('close', () => reject(new Error(`serve-http exited: ${stderr}`)));
  });
  return { child, url, stderr: () => stderr };
}

async function connect(transport: Transport, mode: (typeof eras)[number]['mode']) {
  const client = new Client(
    { name: 'operator-helper-parity', version: '1' },
    { versionNegotiation: { mode } },
  );
  await client.connect(transport);
  return client;
}

/** Calls made through every client, compared with the answers of the local Home handler. */
function scenario(projectId: string) {
  return [
    { name: 'devchain_operations_find', arguments: { domain: 'projects', query: 'projects.get' } },
    { name: 'devchain_operations_describe', arguments: { ids: ['projects.get'] } },
    {
      name: 'devchain_operations_read',
      arguments: { operation: 'projects.get', params: { id: projectId } },
    },
    {
      name: 'devchain_operations_read',
      arguments: { operation: 'projects.not-an-operation' },
    },
    {
      name: 'devchain_operations_write',
      arguments: { operation: 'projects.get', params: { id: projectId } },
    },
    { name: 'devchain_not_a_tool', arguments: {} },
  ];
}

// Home's local MCP route and the packed helper reach the same handlers, so the official client
// must see the same tools, results and errors through both, on both protocol revisions.
describe('Packed operator helper parity with the local Home handler', () => {
  let scratch: string;
  let helper: string;
  let instances: Awaited<ReturnType<typeof startTwoInstances>>;
  let relay: Awaited<ReturnType<typeof startRelay>>;
  const clients: Client[] = [];
  const processes: ChildProcess[] = [];

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'operator-helper-packed-'));
    helper = await packHelper(scratch);
  }, 90_000);

  afterAll(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  beforeEach(async () => {
    instances = await startTwoInstances({
      healthIntervalMs: 600_000,
      syncIntervalMs: 600_000,
      reconcileIntervalMs: 600_000,
    });
    const { app } = instances.home;
    relay = await startRelay(app.get(TunnelOperatorService));
    app.get(OperatorMcpTunnelStatus).bind(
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
    const enabled = await app.inject({
      method: 'PUT',
      url: '/api/operator-mcp/config',
      payload: { publicEnabled: true },
    });
    expect(enabled.statusCode).toBe(200);
  }, 30_000);

  afterEach(async () => {
    try {
      await Promise.all(clients.splice(0).map((client) => client.close()));
      for (const child of processes.splice(0)) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
      await relay?.close();
    } finally {
      await instances?.close();
    }
  });

  async function enrollAndApprove(): Promise<string> {
    const home = join(instances.rootDir, 'helper-home');
    await mkdir(home, { mode: 0o700 });
    const helpers = instances.home.app.get(OperatorHelperService);
    const { offer } = await helpers.createOffer();
    const { stdout, stderr } = await run(process.execPath, [helper, 'enroll'], {
      env: { ...helperEnv(home), DEVCHAIN_HELPER_OFFER: offer },
      timeout: 10_000,
    });
    expect(stderr).toBe('');
    expect(stdout).toContain('Enrollment pending');
    expect(stdout).not.toContain(offer);
    const [request] = helpers.listPending();
    expect(stdout).toContain(`Safety code ${request.safetyCode}`);
    await helpers.decide(request.pendingId, 'approved');
    return home;
  }

  /** The HTTP mode serves several calls at a time, so it passes a wait on to Home. */
  async function proveHttpWaits(client: Client, projectId: string) {
    clients.push(client);
    const { app } = instances.home;
    const parked = () => app.get(ProjectChangesWaitService).stats.parked;
    const read = async (query: object) => {
      const startedAt = Date.now();
      const { content } = (await client.callTool({
        name: 'devchain_operations_read',
        arguments: { operation: 'projects.get-changes', params: { id: projectId }, query },
      })) as ToolResult;
      const data = JSON.parse(content[0].text ?? '') as { outcome: string; cursor: string };
      return { data, ms: Date.now() - startedAt };
    };
    const { cursor: after } = (await read({})).data;
    const idle = await read({ after, waitMs: 700 });
    expect(idle.data).toEqual({ outcome: 'unchanged' });
    expect(idle.ms).toBeGreaterThanOrEqual(695);
    expect(idle.ms).toBeLessThan(3_000);

    const waits = [0, 1, 2].map(() => read({ after, waitMs: 20_000 }));
    await waitForValue(async () => parked() === 3 || null, 5_000);
    // The helper itself holds at most 3 and sends a further one as an immediate read.
    const further = await read({ after, waitMs: 20_000 });
    expect(further.data).toEqual({ outcome: 'unchanged' });
    expect(further.ms).toBeLessThan(2_000);
    expect(parked()).toBe(3);
    const change = { kind: 'epic', code: 'edited', trackId: null, ref: randomUUID() } as const;
    app.get(ProjectChangeJournal).append(projectId, change);
    for (const { data } of await Promise.all(waits)) {
      expect(data).toMatchObject({ outcome: 'changes', groups: [{ ref: change.ref }] });
    }
    expect(parked()).toBe(0);
  }

  it('gives the official client the same answers over stdio and HTTP in both MCP revisions, then refuses a revoked helper', async () => {
    const { storage, dataDir, url } = instances.home;
    const project = await storage.createProject({
      rootPath: await mkdtemp(join(dataDir, 'project-')),
      name: 'Parity fixture',
      description: 'Synthetic project for helper parity',
      isTemplate: false,
    });
    const home = await enrollAndApprove();
    const token = randomBytes(32).toString('hex');
    const http = await startHttp(helper, home, relay.endpoint.instanceId, token);
    processes.push(http.child);
    const helperTransports = () => [
      new StdioClientTransport({
        command: process.execPath,
        args: [helper, 'serve', '--instance', relay.endpoint.instanceId],
        env: helperEnv(home),
        stderr: 'ignore',
      }),
      new StreamableHTTPClientTransport(new URL(http.url), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    ];

    for (const { era, mode } of eras) {
      const local = await connect(
        new StreamableHTTPClientTransport(new URL('/operator/mcp', url)),
        mode,
      );
      clients.push(local);
      const expectedTools = (await local.listTools()).tools;
      const calls = scenario(project.id);
      for (const transport of helperTransports()) {
        const client = await connect(transport, mode);
        clients.push(client);
        expect(client.getProtocolEra()).toBe(era);
        expect(client.getServerVersion()).toEqual(local.getServerVersion());
        expect(client.getInstructions()).toBe(local.getInstructions());
        expect((await client.listTools()).tools).toEqual(expectedTools);
        // Each transport writes a new name, so read Home's current answers before comparing.
        const expected: ToolResult[] = [];
        for (const call of calls) expected.push((await local.callTool(call)) as ToolResult);
        const [found, , read, unknown, mismatch, unknownTool] = expected;
        expect(found.isError).toBeUndefined();
        expect(JSON.parse(read.content[0].text ?? '')).toMatchObject({ id: project.id });
        expect(unknown.isError).toBe(true);
        expect(mismatch.content[0].text).toContain('EFFECT_MISMATCH');
        expect(unknownTool.content[0].text).toContain('UNKNOWN_TOOL');

        const answers = await Promise.all(calls.map((call) => client.callTool(call)));
        expect(answers).toEqual(expected);

        const name = `${era} ${transport.constructor.name}`;
        const written = (await client.callTool({
          name: 'devchain_operations_write',
          arguments: { operation: 'projects.update', params: { id: project.id }, body: { name } },
        })) as ToolResult;
        expect(written.isError).toBeUndefined();
        expect(JSON.parse(written.content[0].text ?? '')).toMatchObject({
          project: { id: project.id, name },
        });
        expect((await storage.getProject(project.id)).name).toBe(name);
      }
      await Promise.all(clients.splice(0).map((client) => client.close()));
    }

    await proveHttpWaits(await connect(helperTransports()[1], 'legacy'), project.id);

    const helpers = instances.home.app.get(OperatorHelperService);
    const [approved] = helpers.listApproved();
    await helpers.revoke(approved);
    const revoked = await connect(helperTransports()[1], 'legacy').catch((error: Error) => error);
    const refusal =
      revoked instanceof Error
        ? revoked.message
        : await revoked.callTool(scenario(project.id)[2]).then(
            (result) => JSON.stringify(result),
            (error: Error) => error.message,
          );
    expect(refusal).toContain('Not approved on home');
    expect(http.stderr()).toBe('');
    http.child.kill('SIGTERM');
    const [code, signal] = (await once(http.child, 'close')) as [number | null, string | null];
    expect({ code, signal }).toEqual({ code: 0, signal: null });
  }, 90_000);
});
