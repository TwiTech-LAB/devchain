import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const installer = fileURLToPath(new URL('../install.sh', import.meta.url));
const bundle = await readFile(new URL('../dist/helper.mjs', import.meta.url), 'utf8');
const nodeVersion = bundle.split('\n')[1].split('=')[1];
const platform = `${process.platform}-${process.arch}`;
const supported =
  ['x64', 'arm64'].includes(process.arch) &&
  (process.platform === 'darwin' ||
    (process.platform === 'linux' && process.report.getReport().header.glibcVersionRuntime));

async function fixture(t, systemNode = true) {
  const home = await mkdtemp(join(tmpdir(), 'operator-helper-install-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, '.devchain-helper');
  const tools = join(home, 'tools');
  const calls = join(home, 'calls');
  await mkdir(tools);
  await writeFile(
    join(tools, 'node'),
    systemNode
      ? '#!/bin/sh\nif [ "$1" = -p ]; then echo 22; else echo "$2" >> "$CALLS"; fi\n'
      : '#!/bin/sh\nexit 1\n',
    { mode: 0o700 },
  );
  await writeFile(join(tools, 'curl'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  return {
    home,
    root,
    calls,
    run() {
      return spawnSync('/bin/sh', [installer], {
        encoding: 'utf8',
        timeout: 5000,
        env: {
          ...process.env,
          HOME: home,
          PATH: tools + delimiter + process.env.PATH,
          DEVCHAIN_HELPER_OFFER: 'fixture-offer',
          CALLS: calls,
        },
      });
    },
  };
}

function assertRefused({ root, calls, run }, path) {
  const result = run();
  assert.equal(result.status, 1, result.stderr);
  assert(result.stderr.includes(`Unsafe install path: ${path}.`), result.stderr);
  assert(!existsSync(join(root, 'bin', 'devchain-operator-helper')));
  assert(!existsSync(join(root, 'lib', 'helper.mjs')));
  assert(!existsSync(calls));
}

for (const directory of ['', 'bin', 'lib', 'node']) {
  test(
    `refuses a symlinked ${directory || 'install root'}`,
    { skip: !supported },
    async (t) => {
      const setup = await fixture(t);
      const external = join(setup.home, 'external');
      await mkdir(external);
      if (directory) await mkdir(setup.root, { mode: 0o700 });
      const path = join(setup.root, directory);
      await symlink(external, path);
      assertRefused(setup, path);
      assert.deepEqual(await readdir(external), []);
    },
  );
}

for (const [directory, mode] of [
  ['', 0o770],
  ['bin', 0o702],
  ['lib', 0o720],
  ['node', 0o702],
]) {
  test(`refuses a writable ${directory || 'install root'}`, { skip: !supported }, async (t) => {
    const setup = await fixture(t);
    const path = join(setup.root, directory);
    await mkdir(path, { mode: 0o700, recursive: true });
    await chmod(path, mode);
    assertRefused(setup, path);
  });
}

for (const kind of ['symlink', 'writable file', 'directory', 'safe file']) {
  test(`handles a cached runtime that is a ${kind}`, { skip: !supported }, async (t) => {
    const setup = await fixture(t, false);
    const directory = join(setup.root, 'node');
    const path = join(directory, `node-v${nodeVersion}-${platform}`);
    const runtime = `#!/bin/sh\necho "$1" >> "$CALLS"\nif [ "$1" = --version ]; then echo v${nodeVersion}; fi\n`;
    await mkdir(directory, { mode: 0o700, recursive: true });
    if (kind === 'symlink') {
      const target = join(setup.home, 'runtime');
      await writeFile(target, runtime, { mode: 0o700 });
      await symlink(target, path);
    } else if (kind === 'directory') {
      await mkdir(path, { mode: 0o700 });
    } else {
      await writeFile(path, runtime, { mode: 0o700 });
      if (kind === 'writable file') await chmod(path, 0o720);
    }
    if (kind === 'safe file') {
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = setup.run();
        assert.equal(result.status, 0, result.stderr);
      }
      const invocation = `--version\n${join(setup.root, 'lib', 'helper.mjs')}\n`;
      assert.equal(await readFile(setup.calls, 'utf8'), invocation.repeat(2));
    } else {
      assertRefused(setup, path);
    }
  });
}
