import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { build } from 'esbuild';
import { freePort } from './relay.fixture.mjs';

// Shared harness for tests that install and run the npm archive, not the workspace build.

export const run = promisify(execFile);
export const packageDir = fileURLToPath(new URL('..', import.meta.url));
export const manifest = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'));
export const packageName = manifest.name;
export const lanVersion = `${manifest.version}-lan.202612170000`;
export const modernVersion = '2026-07-28';
export const eras = [
  { era: 'legacy', mode: 'legacy' },
  { era: 'modern', mode: { pin: modernVersion } },
];
export const testOptions = { timeout: 60_000 };
export const sha256 = (data) => createHash('sha256').update(data).digest('hex');

export async function scratch(t, prefix) {
  const directory = await mkdtemp(join(tmpdir(), `operator-helper-${prefix}-`));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/**
 * Build the package from source into a scratch copy, so the workspace `dist/` stays untouched.
 * The bundle's module path comments are relative to the build directory, so only builds in the
 * same directory are byte-identical.
 */
export async function scratchBuild(t, version, directory) {
  if (!directory) {
    directory = await scratch(t, 'build');
    for (const file of ['package.json', 'README.md', 'install.sh']) {
      await copyFile(join(packageDir, file), join(directory, file));
    }
    await symlink(join(packageDir, 'src'), join(directory, 'src'), 'dir');
    await mkdir(join(directory, 'dist'));
  }
  const env = { ...process.env };
  delete env.DEVCHAIN_OPERATOR_HELPER_VERSION;
  if (version) env.DEVCHAIN_OPERATOR_HELPER_VERSION = version;
  await run(process.execPath, [join(packageDir, 'scripts', 'build.mjs')], {
    cwd: directory,
    env,
  });
  const pins = JSON.parse(await readFile(join(directory, 'dist', 'helper-install-pins.json')));
  const bundle = await readFile(join(directory, 'dist', 'helper.mjs'), 'utf8');
  return { directory, pins, bundle };
}

export const withoutPathComments = (bundle) => bundle.replace(/^\/\/ [^\n]*\n/gm, '');

/** Run `npm pack --ignore-scripts` like the release does and extract the archive. */
export async function pack(t, directory) {
  const out = await scratch(t, 'pack');
  const { stdout } = await run(
    'npm',
    ['pack', '--ignore-scripts', '--json', '--pack-destination', out],
    { cwd: directory, env: { ...process.env, npm_config_cache: join(out, 'npm-cache') } },
  );
  const [{ filename, files }] = JSON.parse(stdout);
  const archive = join(out, filename);
  const extracted = join(out, 'extracted');
  await mkdir(extracted);
  await run('tar', ['-xzf', archive, '-C', extracted]);
  return {
    archive,
    files: files.map(({ path }) => path).sort(),
    root: join(extracted, 'package'),
    helper: join(extracted, 'package', 'dist', 'helper.mjs'),
  };
}

/** Rewrite only the packed manifest version and pack again, as the LAN packaging does. */
export async function repackWithVersion(t, packed, version) {
  const copy = await scratch(t, 'lan');
  await cp(packed.root, copy, { recursive: true });
  const manifestPath = join(copy, 'package.json');
  const packedManifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  await writeFile(manifestPath, JSON.stringify({ ...packedManifest, version }, null, 2) + '\n');
  return pack(t, copy);
}

export function helperEnv(home, extra = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.DEVCHAIN_HELPER_OFFER;
  delete env.DEVCHAIN_HELPER_HTTP_TOKEN;
  return { ...env, ...extra };
}

export async function enrollPacked(t, helper, relay, home) {
  home ??= await scratch(t, 'home');
  const { stdout, stderr } = await run(process.execPath, [helper, 'enroll'], {
    env: helperEnv(home, { DEVCHAIN_HELPER_OFFER: relay.offer }),
    timeout: 10_000,
  });
  assert.equal(stderr, '');
  assert.match(stdout, /^Enrollment pending\nSafety code /);
  assert(!stdout.includes(relay.offer));
  return { home, stdout };
}

export function approveAll(relay) {
  assert.equal(relay.helpers.size, 1);
  for (const helper of relay.helpers.values()) helper.state = 'approved';
}

/**
 * The shared relay answers modern tool calls without `resultType`, which the Home MCP server
 * adds on 2026-07-28. The official client rejects such an answer, so add it here.
 */
export function answerLikeHome({ plaintext, complete }) {
  if (plaintext.headers['mcp-protocol-version'] !== modernVersion) return undefined;
  if (plaintext.body.method !== 'tools/call') return undefined;
  const answer = complete();
  const body = JSON.parse(answer.body);
  return {
    ...answer,
    body: JSON.stringify({ ...body, result: { resultType: 'complete', ...body.result } }),
  };
}

/** Bundle the Local App install block with stubs for its config and pin readers. */
export async function importInstallBlock() {
  const source = fileURLToPath(
    new URL(
      '../../../apps/local-app/src/modules/operator-mcp/operator-helper-install-block.ts',
      import.meta.url,
    ),
  );
  const stubs = {
    'env.config': 'export const getEnvConfig = () => ({});',
    'operator-helper-install-pins':
      "export const readHelperInstallPins = () => { throw new Error('Pass the pins.'); };",
  };
  const { outputFiles } = await build({
    entryPoints: [source],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    plugins: [
      {
        name: 'stub-local-app-config',
        setup(builder) {
          builder.onResolve(
            { filter: /\/(env\.config|operator-helper-install-pins)$/ },
            (args) => ({
              path: args.path.split('/').pop(),
              namespace: 'stub',
            }),
          );
          builder.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
            contents: stubs[args.path],
            loader: 'js',
          }));
        },
      },
    ],
  });
  const bundle = Buffer.from(outputFiles[0].contents).toString('base64');
  const { buildHelperInstallBlock } = await import(`data:text/javascript;base64,${bundle}`);
  return buildHelperInstallBlock;
}

export function runShell(script, env) {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', script], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data) => (stdout += data));
    child.stderr.on('data', (data) => (stderr += data));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

export async function waitForExit(pid) {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`The helper process ${pid} did not exit after the client closed.`);
}

async function connectClient(t, transport, mode) {
  const client = new Client(
    { name: 'operator-helper-packed-test', version: '1' },
    { versionNegotiation: { mode } },
  );
  t.after(() => client.close().catch(() => {}));
  await client.connect(transport);
  return client;
}

export async function connectStdio(t, helper, home, instanceId, mode) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [helper, 'serve', '--instance', instanceId],
    env: helperEnv(home),
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (data) => (stderr += data));
  const client = await connectClient(t, transport, mode);
  return { client, transport, stderr: () => stderr };
}

/** The helper may report a failure as a JSON-RPC error or as a tool error result. */
export async function expectFailure(call, pattern) {
  let message;
  try {
    const result = await call();
    assert.equal(result.isError, true, JSON.stringify(result));
    message = result.content.map(({ text }) => text).join('\n');
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error;
    message = error.message;
  }
  assert.match(message, pattern);
}

/**
 * Pack the workspace once for the calling test file, as docs/releasing.md does. The package test
 * script builds `dist/` first.
 */
export function usePackedHelper() {
  const cleanups = [];
  const standard = {};
  test.before(async () => {
    const t = { after: (cleanup) => cleanups.push(cleanup) };
    standard.pins = JSON.parse(
      await readFile(join(packageDir, 'dist', 'helper-install-pins.json'), 'utf8'),
    );
    standard.packed = await pack(t, packageDir);
  });
  test.after(() => Promise.all(cleanups.map((cleanup) => cleanup())));
  return standard;
}

/** Start `serve-http` from the archive and wait for its ready line. */
export async function startHttp(t, helper, home, instanceId, token) {
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [helper, 'serve-http', '--instance', instanceId, '--port', String(port)],
    {
      env: helperEnv(home, { DEVCHAIN_HELPER_HTTP_TOKEN: token }),
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (data) => (stdout += data));
  child.stderr.on('data', (data) => (stderr += data));
  const closed = once(child, 'close').then(([code, signal]) => ({ code, signal }));
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  const url = `http://127.0.0.1:${port}/mcp`;
  await new Promise((resolve, reject) => {
    child.stdout.on('data', () => stdout === `Ready at ${url}\n` && resolve());
    closed.then(() => reject(new Error(`serve-http exited: ${stderr}`)));
  });
  return { child, closed, port, url, stdout: () => stdout, stderr: () => stderr };
}

export async function connectHttp(t, url, token, mode) {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  return connectClient(t, transport, mode);
}
