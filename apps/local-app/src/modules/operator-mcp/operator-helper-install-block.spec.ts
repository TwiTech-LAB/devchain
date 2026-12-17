import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildHelperInstallBlock } from './operator-helper-install-block';

const installer = '#!/bin/sh\nprintf "%s" "$DEVCHAIN_HELPER_OFFER" > "$MARKER"\n';
const bundle = '// fixture helper\n';
const sha256 = (file: string) => createHash('sha256').update(file).digest('hex');
const pins = {
  version: '0.1.0-lan.202612090000',
  helperSha256: sha256(bundle),
  installSha256: sha256(installer),
};

// A real shell and tar catch extraction and checksum mistakes without contacting a registry.
describe('buildHelperInstallBlock', () => {
  let scratch: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'operator-helper-block-'));
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it('uses the public helper archive even when Home installs VMs from a LAN registry', () => {
    const block = buildHelperInstallBlock(
      'test-offer',
      { ...pins, version: '0.1.0' },
      'http://localhost:4873/registry/',
    );
    expect(block).toContain(
      'https://registry.npmjs.org/devchain-operator-helper/-/devchain-operator-helper-0.1.0.tgz',
    );
    expect(block).not.toContain('localhost:4873');
  });

  it.each([
    ['matches both pins', installer, bundle, true],
    ['has a changed installer', installer + '# replaced\n', bundle, false],
    ['has a changed helper', installer, bundle + '// replaced\n', false],
  ] as const)('handles an archive that %s', (_name, archivedInstaller, archivedBundle, valid) => {
    mkdirSync(join(scratch, 'package', 'dist'), { recursive: true });
    writeFileSync(join(scratch, 'package', 'dist', 'helper.mjs'), archivedBundle);
    writeFileSync(join(scratch, 'package', 'install.sh'), archivedInstaller);
    const archive = join(scratch, 'download.tgz');
    execFileSync('tar', ['-czf', archive, '-C', scratch, 'package']);

    const bin = join(scratch, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'curl'), '#!/bin/sh\ncp "$ARCHIVE" helper.tgz\n', { mode: 0o700 });
    const marker = join(scratch, 'enrolled');
    const offer = "quoted'offer";
    const block = buildHelperInstallBlock(offer, pins, 'http://localhost:4873/registry/');
    expect(block).toContain(
      'http://localhost:4873/registry/devchain-operator-helper/-/devchain-operator-helper-0.1.0-lan.202612090000.tgz',
    );
    const result = spawnSync('/bin/sh', ['-c', `if ${block}; then exit 0; else exit 1; fi`], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: bin + ':' + process.env.PATH,
        ARCHIVE: archive,
        MARKER: marker,
      },
    });
    if (valid) {
      expect(result.status).toBe(0);
      expect(readFileSync(marker, 'utf8')).toBe(offer);
    } else {
      expect(result.status).toBe(1);
      expect(() => readFileSync(marker)).toThrow('ENOENT');
    }
  });
});
