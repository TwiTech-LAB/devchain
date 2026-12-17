// Backend integration: the real preflight, registration port, CLI adapter, ensure service and child
// process executor are the cheapest layer that shows which home each MCP step reads and writes. Only
// the `codex` binary is a stand-in script, which keeps its registrations under `$CODEX_HOME`.
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostResolver } from '@devchain/shared';
import { getEnvConfig } from '../../../../common/config/env.config';
import { PreflightService, type PreflightResult } from '../../../core/services/preflight.service';
import { AntigravityAdapter } from '../../../providers/adapters/antigravity.adapter';
import { DevinAdapter } from '../../../providers/adapters/devin.adapter';
import { ConfigFileMcpRegistrationAdapter } from '../../../providers/services/mcp-registration/config-file-mcp-registration.adapter';
import { AntigravityMcpRegistrationAdapter } from '../../../providers/services/mcp-registration/antigravity-mcp-registration.adapter';
import { CodexAdapter } from '../../../providers/adapters/codex.adapter';
import { CopilotAdapter } from '../../../providers/adapters/copilot.adapter';
import type { ProviderAdapter } from '../../../providers/adapters/provider-adapter.interface';
import { CliMcpRegistrationAdapter } from '../../../providers/services/mcp-registration/cli-mcp-registration.adapter';
import { McpRegistrationPort } from '../../../providers/services/mcp-registration/mcp-registration.port';
import { McpProviderRegistrationService } from '../../../providers/services/mcp-provider-registration.service';
import { ProviderMcpEnsureService } from '../../../providers/services/provider-mcp-ensure.service';
import { ChildProcessExecutor } from '../../../terminal/services/process-executor/child-process-executor';
import { FakeProcessExecutor } from '../../../terminal/services/process-executor/fake-process-executor';
import { createProjectWriteGateStub } from '../../../storage/write-gate/testing/project-write-gate.stub';
import { createMockProvider } from '../../../../../test/factories/provider';
import { SessionProviderReadinessService } from './session-provider-readiness.service';

jest.mock('node:os', () => ({ ...jest.requireActual('node:os'), homedir: () => process.env.HOME }));

const logCalls: unknown[][] = [];
jest.mock('../../../../common/logging/logger', () => ({
  createLogger: () => {
    const record =
      () =>
      (...args: unknown[]) =>
        logCalls.push(args);
    return { info: record(), warn: record(), error: record(), debug: record() };
  },
}));

// FAKE_CODEX_MODE=fail echoes SENTINEL on both streams and fails; =mismatch lists a devchain
// endpoint that carries SENTINEL until an add. FAKE_CODEX_SLOW names a log that records a command
// that starts while another command of the same home runs.
const FAKE_CODEX = `#!/bin/sh
[ "$1" = "-c" ] && shift 2
home="\${CODEX_HOME:-$HOME/.codex}"
mkdir -p "$home"
file="$home/mcp.txt"
touch "$file"
if [ "$FAKE_CODEX_MODE" = "fail" ]; then echo "denied: $SENTINEL" >&2; echo "$SENTINEL"; exit 1; fi
if [ "$FAKE_CODEX_MODE" = "fail-once" ] && [ ! -f "$home/failed-once" ]; then
  touch "$home/failed-once"
  exit 1
fi
held=
if [ -n "$FAKE_CODEX_SLOW" ]; then
  if mkdir "$home.lock" 2>/dev/null; then held=1; else echo overlap >> "$FAKE_CODEX_SLOW"; fi
  sleep 0.2
fi
case "$1 $2" in
  "mcp list")
    if [ "$FAKE_CODEX_MODE" = "mismatch" ] && [ ! -s "$file" ]; then
      echo "devchain http://127.0.0.1:9/$SENTINEL"
    else cat "$file"; fi ;;
  "mcp add") { grep -v "^$5 " "$file" || true; echo "$5 $4"; } > "$file.tmp" && mv "$file.tmp" "$file" ;;
  "mcp remove") { grep -v "^$3 " "$file" || true; } > "$file.tmp" && mv "$file.tmp" "$file" ;;
  *) exit 2 ;;
esac
status=$?
[ -n "$held" ] && rmdir "$home.lock"
exit $status
`;

const endpoint = () => {
  const env = getEnvConfig();
  return `${HostResolver.buildInternalBaseUrl({ host: env.HOST, port: env.PORT })}/mcp`;
};

/** The real MCP check and repair services for one provider, around a stand-in binary. */
function createMcpStack(name: string, adapter: ProviderAdapter, binPath: string, project: string) {
  const provider = createMockProvider({ id: `p-${name}`, name, binPath });
  const factory = {
    getAdapter: () => adapter,
    isSupported: (candidate: string) => candidate === name,
    getSupportedProviders: () => [name],
  };
  const storage = {
    findProjectByPath: async () => ({ id: 'project-1' }),
    listAgents: async () => ({ items: [] }),
    listProfileProviderConfigsByIds: async () => [],
    listProvidersByIds: async () => [provider],
    listProjects: async () => ({ items: [{ id: 'project-1', name: 'P', rootPath: project }] }),
    updateProviderMcpMetadata: async () => provider,
    getProviderEnvForProject: () => null,
  };
  const cli = new CliMcpRegistrationAdapter(factory as never, new ChildProcessExecutor());
  const registration = new McpProviderRegistrationService(
    new McpRegistrationPort(
      cli,
      new ConfigFileMcpRegistrationAdapter(factory as never, new FakeProcessExecutor()),
      new AntigravityMcpRegistrationAdapter(factory as never),
      factory as never,
    ),
    cli,
    factory as never,
    storage as never,
  );
  const tmux = new FakeProcessExecutor();
  tmux.setDefaultResponse({ type: 'success', stdout: 'tmux 3.3a' });
  const preflight = new PreflightService(storage as never, registration, factory as never, tmux);
  const ensure = new ProviderMcpEnsureService(
    storage as never,
    registration,
    factory as never,
    createProjectWriteGateStub() as never,
  );
  const readiness = new SessionProviderReadinessService(
    storage as never,
    preflight,
    ensure,
    factory as never,
    {} as never,
    {} as never,
  );
  return { provider, registration, preflight, ensure, readiness };
}
type McpStack = ReturnType<typeof createMcpStack>;

// UID 0 can write and search directories even when the mode bits deny it.
const testDirectoryPermissions = process.getuid?.() === 0 ? it.skip.each : it.each;
testDirectoryPermissions([
  { access: 'write', mode: 0o555 },
  { access: 'search', mode: 0o600 },
])('rejects an existing .devchain directory without $access access', async ({ mode }) => {
  const project = await mkdtemp(join(tmpdir(), 'preflight-devchain-access-'));
  const devchainDir = join(project, '.devchain');
  const previousEnv = jest.replaceProperty(process, 'env', {
    ...process.env,
    SKIP_PREFLIGHT: '0',
  });
  try {
    await mkdir(devchainDir, { mode });
    const stack = createMcpStack('codex', new CodexAdapter(), '/bin/sh', project);
    const { checks } = await stack.preflight.runChecks(project, {
      session: {
        providerOverride: stack.provider,
        config: { id: 'config', options: null, env: null },
        env: {},
      },
    });
    expect(checks).toContainEqual(
      expect.objectContaining({
        name: '.devchain access',
        status: 'fail',
        message: expect.stringContaining('Cannot create/write'),
      }),
    );
  } finally {
    previousEnv.restore();
    await chmod(devchainDir, 0o755).catch(() => undefined);
    await rm(project, { recursive: true, force: true });
  }
});

const readiness = (stack: McpStack, project: string, configEnv: Record<string, string> | null) =>
  stack.readiness.check(
    {
      provider: stack.provider,
      project: { id: 'project-1', rootPath: project },
      configId: 'config',
      options: null,
      configEnv,
      providerEnv: null,
    },
    { mode: 'restore', switching: true },
  );

/** The stack provider's MCP status in each preflight run, in order. */
const mcpStatuses = async (stack: McpStack, runChecks: jest.SpyInstance) =>
  Promise.all(
    runChecks.mock.results.map(async ({ value }) => {
      const result = (await value) as PreflightResult;
      return result.providers.find((check) => check.id === stack.provider.id)?.mcpStatus;
    }),
  );

describe('session provider readiness in the destination config environment (Codex homes)', () => {
  const saved = { ...process.env };
  const secret = 'sk-test-not-a-real-key';
  let root: string;
  let defaultHome: string;
  let configHome: string;
  let project: string;
  let stack: McpStack;
  let runChecks: jest.SpyInstance;
  let ensureMcp: jest.SpyInstance;

  beforeEach(async () => {
    logCalls.length = 0;
    root = await mkdtemp(join(tmpdir(), 'mcp-codex-homes-'));
    defaultHome = join(root, 'default-codex');
    configHome = join(root, 'config-codex');
    project = join(root, 'project');
    await Promise.all([
      mkdir(defaultHome),
      mkdir(configHome),
      mkdir(project),
      mkdir(join(root, 'home')),
    ]);
    // Every home the stand-in or the trust writer could fall back to is inside `root`.
    process.env.HOME = join(root, 'home');
    process.env.CODEX_HOME = defaultHome;
    const codexBin = join(root, 'codex');
    await writeFile(codexBin, FAKE_CODEX);
    await chmod(codexBin, 0o755);
    await writeFile(join(defaultHome, 'mcp.txt'), `devchain ${endpoint()}\n`);

    stack = createMcpStack('codex', new CodexAdapter(), codexBin, project);
    runChecks = jest.spyOn(stack.preflight, 'runChecks');
    ensureMcp = jest.spyOn(stack.ensure, 'ensureMcp');
  });

  afterEach(async () => {
    process.env = { ...saved };
    await rm(root, { recursive: true, force: true });
  });

  const snapshot = async (dir: string) =>
    Promise.all(
      (await readdir(dir))
        .sort()
        .map(async (name) => [name, await readFile(join(dir, name), 'utf-8')]),
    );

  it('uses the per-launch override instead of repairing an unbound Codex registration on restore', async () => {
    await stack.readiness.check(
      {
        provider: stack.provider,
        project: { id: 'project-1', rootPath: project },
        configId: 'config',
        options: null,
        configEnv: { CODEX_HOME: configHome },
        providerEnv: null,
        forkTrackId: 'fork',
      },
      { mode: 'restore', switching: true },
    );
    expect(await mcpStatuses(stack, runChecks)).toEqual(['pass']);
    expect(await snapshot(configHome)).toEqual([]);
  });

  it.each([
    ['agy', new AntigravityAdapter(undefined as never)],
    ['devin', new DevinAdapter()],
  ] as const)(
    'repairs stale %s HTTP and damaged relay registrations and keeps ordinary launches usable',
    async (name, adapter) => {
      const current = createMcpStack(name, adapter, '/bin/sh', project);
      const dir =
        name === 'agy' ? join(root, 'home', '.gemini', 'config') : join(project, '.devin');
      const config = join(dir, name === 'agy' ? 'mcp_config.json' : 'mcp_config.local.json');
      await mkdir(dir, { recursive: true });
      const user = { command: 'other', args: ['--keep'] };
      const old =
        name === 'agy' ? { serverUrl: endpoint() } : { url: endpoint(), transport: 'http' };
      await writeFile(config, JSON.stringify({ mcpServers: { devchain: old, user } }));
      const target = {
        provider: current.provider,
        project: { id: 'project-1', rootPath: project },
        configId: 'config',
        options: null,
        configEnv: { HOME: join(root, 'home') },
        providerEnv: null,
        forkTrackId: 'fork',
      };
      const checks = jest.spyOn(current.preflight, 'runChecks');
      const restore = () => current.readiness.check(target, { mode: 'restore', switching: true });
      await restore();
      expect(await mcpStatuses(current, checks)).toEqual(['warn', 'pass']);
      const installed = join(root, 'home', '.devchain', 'mcp', 'session-mcp-relay.js');
      expect(JSON.parse(await readFile(config, 'utf8'))).toEqual({
        mcpServers: {
          user,
          devchain: {
            command: process.execPath,
            args: [installed, endpoint()],
          },
        },
      });
      await rm(installed);
      await restore();
      await readiness(current, project, target.configEnv);
      expect(await mcpStatuses(current, checks)).toEqual(['warn', 'pass', 'warn', 'pass', 'pass']);
      expect(
        await current.registration.listRegistrations(current.provider, {
          cwd: project,
          env: target.configEnv,
        }),
      ).toMatchObject({
        entries: [{ alias: 'devchain', endpoint: endpoint(), transport: 'stdio' }],
      });
    },
  );

  it("checks, repairs and rechecks in the config's CODEX_HOME and leaves the default home", async () => {
    const defaultBefore = await snapshot(defaultHome);

    await readiness(stack, project, { CODEX_HOME: configHome, OPENAI_API_KEY: secret });

    expect(await mcpStatuses(stack, runChecks)).toEqual(['warn', 'pass']);
    expect(ensureMcp).toHaveBeenCalledTimes(1);
    expect(await readFile(join(configHome, 'mcp.txt'), 'utf-8')).toMatch(/^devchain http/);
    expect(await snapshot(defaultHome)).toEqual(defaultBefore);
    const logged = JSON.stringify(logCalls);
    expect(logged).not.toContain(configHome);
    expect(logged).not.toContain(secret);
  });

  it('allows startup when the first CLI list fails and the repair makes the recheck pass', async () => {
    await readiness(stack, project, { CODEX_HOME: configHome, FAKE_CODEX_MODE: 'fail-once' });

    expect(await mcpStatuses(stack, runChecks)).toEqual(['fail', 'pass']);
    expect(ensureMcp).toHaveBeenCalledTimes(1);
    expect(await readFile(join(configHome, 'mcp.txt'), 'utf8')).toContain('devchain ' + endpoint());
  });

  it('checks only the provider env keys that this project gets', async () => {
    const value = 'invalid\u0000value';
    const check = (providerEnv: Record<string, string>) =>
      stack.readiness.check(
        {
          provider: { ...stack.provider, env: { OTHER_PROJECT_KEY: value } },
          project: { id: 'project-1', rootPath: project },
          configId: 'config',
          options: null,
          configEnv: { CODEX_HOME: configHome },
          providerEnv,
        },
        { mode: 'restore', switching: true },
      );

    await expect(check({})).resolves.toMatchObject({ provider: { id: stack.provider.id } });
    await expect(check({ OTHER_PROJECT_KEY: value })).rejects.toMatchObject({
      statusCode: 400,
      details: { failedChecks: expect.stringContaining('Invalid provider env vars') },
    });
  });

  it('reports invalid config env without starting the CLI or repairing MCP', async () => {
    const list = jest.spyOn(stack.registration, 'listRegistrations');

    await expect(
      readiness(stack, project, { CODEX_HOME: 'invalid\u0000home' }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: 'Preflight checks failed',
      details: { failedChecks: expect.stringContaining('Invalid env vars') },
    });
    expect(list).not.toHaveBeenCalled();
    expect(ensureMcp).not.toHaveBeenCalled();
  });

  it.each(['fail', 'mismatch'])(
    'keeps child output of a session environment out of logs and errors (%s)',
    async (mode) => {
      const sentinel = 'sentinel-7f3a91';

      const error = await readiness(stack, project, {
        CODEX_HOME: configHome,
        FAKE_CODEX_MODE: mode,
        SENTINEL: sentinel,
      }).then(
        () => null,
        (failure: unknown) => failure,
      );

      if (mode === 'fail') {
        expect(error).toMatchObject({ message: 'Preflight checks failed' });
      } else {
        expect(error).toBeNull();
      }
      const checks = await Promise.all(runChecks.mock.results.map(({ value }) => value));
      const surfaced = JSON.stringify([logCalls, checks, error, (error as Error | null)?.message]);
      expect(surfaced).not.toContain(sentinel);
      expect(ensureMcp).toHaveBeenCalledTimes(1);
    },
  );

  it('runs overlapping repairs of one home one at a time, and gives two homes their own', async () => {
    const overlaps = join(root, 'overlaps.log');
    const otherHome = join(root, 'other-codex');
    await mkdir(otherHome);
    const repair = (env: Record<string, string>) =>
      stack.ensure.ensureMcp(stack.provider, project, {
        env: { FAKE_CODEX_SLOW: overlaps, ...env },
      });

    const results = await Promise.all([
      repair({ CODEX_HOME: configHome, UNRELATED: 'a' }),
      repair({ CODEX_HOME: configHome, UNRELATED: 'b' }),
      repair({ CODEX_HOME: otherHome }),
    ]);

    expect(results.map((result) => result.success)).toEqual([true, true, true]);
    await expect(readFile(overlaps, 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' });
    for (const home of [configHome, otherHome]) {
      expect(await readFile(join(home, 'mcp.txt'), 'utf-8')).toMatch(/^devchain http/);
    }
  });

  it('checks in process.env when the caller gives no environment', async () => {
    await readiness(stack, project, null);

    expect(await mcpStatuses(stack, runChecks)).toEqual(['pass']);
    expect(ensureMcp).not.toHaveBeenCalled();
    expect(await readdir(configHome)).toEqual([]);
  });
});

// Keeps registrations under `${COPILOT_HOME:-$HOME/.copilot}/mcp.txt` and lists them as JSON.
const FAKE_COPILOT = `#!/bin/sh
home="\${COPILOT_HOME:-$HOME/.copilot}"
mkdir -p "$home"
file="$home/mcp.txt"
touch "$file"
case "$1 $2" in
  "mcp list") awk 'BEGIN { printf "{\\"mcpServers\\":{" }
    { if (NR > 1) printf ","; printf "\\"%s\\":{\\"type\\":\\"http\\",\\"url\\":\\"%s\\"}", $1, $2 }
    END { print "}}" }' "$file" ;;
  "mcp add") { grep -v "^$5 " "$file" || true; echo "$5 $6"; } > "$file.tmp" && mv "$file.tmp" "$file" ;;
  "mcp remove") { grep -v "^$3 " "$file" || true; } > "$file.tmp" && mv "$file.tmp" "$file" ;;
  *) exit 2 ;;
esac
`;

describe('session provider readiness in the session launch environment (Copilot homes)', () => {
  const saved = { ...process.env };
  let root: string;
  let ambientHome: string;
  let launchHome: string;
  let project: string;
  let stack: McpStack;
  let runChecks: jest.SpyInstance;
  let ensureMcp: jest.SpyInstance;

  beforeEach(async () => {
    logCalls.length = 0;
    root = await mkdtemp(join(tmpdir(), 'mcp-copilot-homes-'));
    ambientHome = join(root, 'ambient-copilot');
    launchHome = join(root, 'home', '.copilot');
    project = join(root, 'project');
    await Promise.all([mkdir(ambientHome), mkdir(launchHome, { recursive: true }), mkdir(project)]);
    // DevChain itself runs with COPILOT_HOME set; a launched session clears it and uses
    // `$HOME/.copilot`. Both homes are inside `root`.
    process.env.HOME = join(root, 'home');
    process.env.COPILOT_HOME = ambientHome;
    await writeFile(join(ambientHome, 'mcp.txt'), `devchain ${endpoint()}\n`);
    const copilotBin = join(root, 'copilot');
    await writeFile(copilotBin, FAKE_COPILOT);
    await chmod(copilotBin, 0o755);
    const adapter = new CopilotAdapter(
      { ensure: async () => ({ warnings: [] }) } as never,
      { isAuthenticated: async () => true } as never,
    );
    stack = createMcpStack('copilot', adapter, copilotBin, project);
    runChecks = jest.spyOn(stack.preflight, 'runChecks');
    ensureMcp = jest.spyOn(stack.ensure, 'ensureMcp');
  });

  afterEach(async () => {
    process.env = { ...saved };
    await rm(root, { recursive: true, force: true });
  });

  it('checks and repairs the launch account, not an inherited COPILOT_HOME', async () => {
    const ambientBefore = await readFile(join(ambientHome, 'mcp.txt'), 'utf-8');

    await readiness(stack, project, null);

    expect(await mcpStatuses(stack, runChecks)).toEqual(['warn', 'pass']);
    expect(ensureMcp).toHaveBeenCalledTimes(1);
    expect(await readFile(join(launchHome, 'mcp.txt'), 'utf-8')).toMatch(/^devchain http/);
    expect(await readFile(join(ambientHome, 'mcp.txt'), 'utf-8')).toBe(ambientBefore);
  });

  it('lists in the inherited COPILOT_HOME without a session environment, as the Providers page does', async () => {
    const result = await stack.registration.listRegistrations(stack.provider, { cwd: project });

    expect(result.entries).toEqual([
      expect.objectContaining({ alias: 'devchain', endpoint: endpoint() }),
    ]);
  });

  it.each(['COPILOT_HOME', 'HOME'])(
    'refuses a config %s before any check or write, and names no value',
    async (key) => {
      const secretHome = join(root, 'secret-copilot-home');

      const refused = readiness(stack, project, { [key]: secretHome });

      await expect(refused).rejects.toMatchObject({
        message: expect.stringMatching(
          new RegExp(`^${key} is not supported for the copilot provider`),
        ),
      });
      const error = await refused.catch((failure: unknown) => failure);
      expect(JSON.stringify([error, (error as Error).message, logCalls])).not.toContain(secretHome);
      expect(runChecks).not.toHaveBeenCalled();
      expect(ensureMcp).not.toHaveBeenCalled();
      expect(await readdir(launchHome)).toEqual([]);
    },
  );
});
