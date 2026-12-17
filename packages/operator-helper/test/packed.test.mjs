import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import {
  answerLikeHome,
  approveAll,
  connectStdio,
  enrollPacked,
  eras,
  expectFailure,
  helperEnv,
  importInstallBlock,
  lanVersion,
  manifest,
  packageName,
  repackWithVersion,
  run,
  runShell,
  scratch,
  scratchBuild,
  sha256,
  testOptions,
  usePackedHelper,
  waitForExit,
  withoutPathComments,
} from './packed.fixture.mjs';
import { startRelay } from './relay.fixture.mjs';

// These tests install and run the npm archive, not the workspace build, so they catch files
// that the package omits, a bundle that needs workspace modules, and pins that drift.

const standard = usePackedHelper();

test(
  'the packed archive is self-contained and matches the current pins',
  testOptions,
  async (t) => {
    const { pins, packed } = standard;
    assert.deepEqual(packed.files, [
      'README.md',
      'dist/helper.mjs',
      'install.sh',
      'package.json',
    ]);
    const packedManifest = JSON.parse(
      await readFile(join(packed.root, 'package.json'), 'utf8'),
    );
    assert.equal(packedManifest.version, manifest.version);
    assert.equal(packedManifest.dependencies, undefined);
    assert.deepEqual(packedManifest.bin, { [packageName]: './dist/helper.mjs' });
    assert.equal((await stat(packed.helper)).mode & 0o111, 0o111);
    // The Local App embeds these pins and the install block checks the downloaded files against them.
    assert.deepEqual(pins, {
      version: manifest.version,
      helperSha256: sha256(await readFile(packed.helper)),
      installSha256: sha256(await readFile(join(packed.root, 'install.sh'))),
    });
    // A stale dist/ would pack old code under current pins.
    const fresh = await scratchBuild(t);
    assert.equal(
      withoutPathComments(fresh.bundle),
      withoutPathComments(await readFile(packed.helper, 'utf8')),
    );

    // Outside the workspace no node_modules can satisfy a missing bundled module.
    const { stdout } = await run(process.execPath, [packed.helper, '--help'], {
      cwd: packed.root,
      env: helperEnv(packed.root),
    });
    assert.match(stdout, /serve \[--instance <instanceId>\]/);
    assert.match(stdout, /serve-http --instance <instanceId> --port <port>/);
  },
);

test('a LAN version override changes only the pinned version', testOptions, async (t) => {
  // Both builds read the live src/ and @devchain/shared dist/. A concurrent rebuild of either in
  // a shared checkout can change the second bundle, so retry once. A version that leaks into the
  // bundle differs on every attempt.
  let standardBuild;
  let lan;
  for (let attempt = 0; attempt < 2; attempt++) {
    standardBuild = await scratchBuild(t, undefined, standardBuild?.directory);
    lan = await scratchBuild(t, lanVersion, standardBuild.directory);
    if (lan.bundle === standardBuild.bundle) break;
  }
  assert.equal(standardBuild.pins.version, manifest.version);
  assert.deepEqual(lan.pins, { ...standardBuild.pins, version: lanVersion });
  assert.equal(lan.bundle, standardBuild.bundle);
});

test(
  'the packed helper serves both MCP revisions over stdio to the official client',
  testOptions,
  async (t) => {
    const relay = await startRelay(t);
    const { home } = await enrollPacked(t, standard.packed.helper, relay);
    approveAll(relay);
    relay.onCall = answerLikeHome;

    for (const { era, mode } of eras) {
      const first = relay.received.length;
      const { client, transport, stderr } = await connectStdio(
        t,
        standard.packed.helper,
        home,
        relay.instanceId,
        mode,
      );
      assert.equal(client.getProtocolEra(), era);
      const { tools } = await client.listTools();
      assert(tools.some(({ name }) => name === 'devchain_operations_read'));
      const read = await client.callTool({
        name: 'devchain_operations_read',
        arguments: { operation: 'projects.list' },
      });
      assert.deepEqual(read.content, [{ type: 'text', text: 'home result' }]);
      const write = await client.callTool({
        name: 'devchain_operations_write',
        arguments: { operation: 'projects.update', params: { id: 'synthetic' } },
      });
      assert.equal(write.isError, undefined);

      const bodies = relay.received.slice(first).map(({ plaintext }) => plaintext.body);
      const writes = bodies.filter(
        (body) => body.method === 'tools/call' && body.params.name === 'devchain_operations_write',
      );
      assert.equal(writes.length, 1);
      const methods = bodies.map((body) => body.method);
      if (era === 'legacy')
        assert.deepEqual(methods.slice(0, 2), ['initialize', 'notifications/initialized']);
      else assert(!methods.includes('initialize'));

      const { pid } = transport;
      await client.close();
      await waitForExit(pid);
      assert.equal(stderr(), '');
    }
  },
);

test(
  'the packed helper reports a Home refusal and a revoked approval as errors',
  testOptions,
  async (t) => {
    const relay = await startRelay(t);
    const { home } = await enrollPacked(t, standard.packed.helper, relay);
    approveAll(relay);
    const { client } = await connectStdio(
      t,
      standard.packed.helper,
      home,
      relay.instanceId,
      'legacy',
    );
    const call = () =>
      client.callTool({
        name: 'devchain_operations_read',
        arguments: { operation: 'projects.list' },
      });

    relay.onCall = ({ plaintext }) =>
      plaintext.body.method === 'tools/call'
        ? {
            status: 200,
            headers: {},
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: plaintext.body.id,
              error: { code: -32602, message: 'Synthetic invalid params' },
            }),
          }
        : undefined;
    await expectFailure(call, /Synthetic invalid params/);

    // Home answers a call from a revoked helper with a clear 404 UNKNOWN_HELPER body.
    relay.onCall = ({ plaintext }) =>
      plaintext.body.method === 'tools/call'
        ? { httpStatus: 404, clear: { code: 'UNKNOWN_HELPER' } }
        : undefined;
    await expectFailure(call, /Not approved on home/);
  },
);

test(
  'the public and LAN install blocks install the packed helper offline',
  testOptions,
  async (t) => {
    const buildHelperInstallBlock = await importInstallBlock();
    const lanPacked = await repackWithVersion(t, standard.packed, lanVersion);
    const lanPins = { ...standard.pins, version: lanVersion };
    const archivePath = (version) => `/registry/${packageName}/-/${packageName}-${version}.tgz`;

    const requests = [];
    const registry = createServer(async (request, response) => {
      requests.push(`${request.method} ${request.url}`);
      if (request.method === 'GET' && request.url === archivePath(lanVersion)) {
        response.writeHead(200, { 'content-type': 'application/octet-stream' });
        response.end(await readFile(lanPacked.archive));
      } else {
        response.writeHead(404).end();
      }
    });
    registry.listen(0, '127.0.0.1');
    await once(registry, 'listening');
    t.after(() => registry.close());
    const registryUrl = `http://127.0.0.1:${registry.address().port}/registry/`;

    // The public URL cannot be reached offline, so a curl stand-in records it and serves the archive.
    const bin = await scratch(t, 'bin');
    const curlLog = join(bin, 'curl.log');
    await writeFile(
      join(bin, 'curl'),
      '#!/bin/sh\nfor last; do :; done\nprintf "%s\\n" "$last" >> "$CURL_LOG"\ncp "$PUBLIC_ARCHIVE" helper.tgz\n',
      { mode: 0o700 },
    );

    const cases = [
      {
        name: 'public',
        pins: standard.pins,
        url: `https://registry.npmjs.org/${packageName}/-/${packageName}-${manifest.version}.tgz`,
        path: `${bin}:${process.env.PATH}`,
      },
      {
        name: 'LAN',
        pins: lanPins,
        url: `${registryUrl}${packageName}/-/${packageName}-${lanVersion}.tgz`,
        path: process.env.PATH,
      },
    ];
    for (const { name, pins, url, path } of cases) {
      const relay = await startRelay(t);
      const home = await scratch(t, `install-${name}`);
      const block = buildHelperInstallBlock(relay.offer, pins, registryUrl);
      assert(block.includes(`'${url}'`), `${name} block downloads ${url}`);
      const result = await runShell(`if ${block}; then exit 0; else exit 1; fi`, {
        ...helperEnv(home),
        PATH: path,
        CURL_LOG: curlLog,
        PUBLIC_ARCHIVE: standard.packed.archive,
      });
      assert.equal(result.code, 0, `${name}: ${result.stderr}`);
      assert.match(result.stdout, /Enrollment pending\nSafety code /);
      assert(!result.stdout.includes(relay.offer) && !result.stderr.includes(relay.offer));
      const installed = join(home, '.devchain-helper', 'lib', 'helper.mjs');
      assert.equal(sha256(await readFile(installed)), pins.helperSha256);
      assert.equal(relay.helpers.size, 1);
    }
    assert.deepEqual((await readFile(curlLog, 'utf8')).trim().split('\n'), [cases[0].url]);
    assert.deepEqual(requests, [`GET ${archivePath(lanVersion)}`]);
  },
);
