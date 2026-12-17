import { createHash } from 'node:crypto';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

const hostPins = await readFile(
  new URL('../../../apps/host-image/versions.env', import.meta.url),
  'utf8',
);
const nodeVersion = /^NODE_VERSION=(\d+\.\d+\.\d+)$/m.exec(hostPins)?.[1];
const installer = await readFile('install.sh');
const platforms = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'];
if (
  !nodeVersion ||
  platforms.some((platform) => !installer.includes(`${nodeVersion}/${platform})`))
) {
  throw new Error(
    'Update the installer checksums to match NODE_VERSION in apps/host-image/versions.env.',
  );
}

const manifest = JSON.parse(await readFile('package.json', 'utf8'));
const version = process.env.DEVCHAIN_OPERATOR_HELPER_VERSION ?? manifest.version;
if (!/^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?$/i.test(version)) {
  throw new Error('Invalid devchain-operator-helper package version.');
}

const outfile = 'dist/helper.mjs';
await build({
  entryPoints: ['src/helper.ts'],
  outfile,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  legalComments: 'inline',
  banner: { js: `// devchain-helper-node-version=${nodeVersion}` },
});
await chmod(outfile, 0o755);
const digest = (data) => createHash('sha256').update(data).digest('hex');
await writeFile(
  'dist/helper-install-pins.json',
  JSON.stringify({
    version,
    helperSha256: digest(await readFile(outfile)),
    installSha256: digest(installer),
  }) + '\n',
);
