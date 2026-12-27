import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { MachineNames as MachineNamesType } from './machine-names';

const ID = '0123456789abcdef0123456789abcdef';
const OTHER_ID = 'f'.repeat(32);
const UUID = '564D3C1A-7E0B-4F6E-9A55-1C2D3E4F5061';

/** Path → content of the ID files; an error code instead of a content fails the read. */
let mockIdFiles: Record<string, string | { code: string }>;
jest.mock('node:fs', () => {
  const actual = jest.requireActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    readFileSync: (path: string, ...rest: []) => {
      if (!String(path).endsWith('/machine-id')) return actual.readFileSync(path, ...rest);
      const content = mockIdFiles[path] ?? { code: 'ENOENT' };
      if (typeof content === 'string') return content;
      throw Object.assign(new Error('read failed'), content);
    },
  };
});

let mockIoreg: jest.Mock;
jest.mock('node:child_process', () => ({
  ...jest.requireActual('node:child_process'),
  execFileSync: (...args: unknown[]) => mockIoreg(...args),
}));

const mockLogged: unknown[][] = [];
jest.mock('../../../common/logging/logger', () => {
  const log = (...args: unknown[]) => void mockLogged.push(args);
  return { createLogger: () => ({ info: log, warn: log, error: log, debug: log }) };
});

const markOf = (id: string) =>
  createHmac('sha256', id).update('devchain-machine-names-v1').digest('hex').slice(0, 32);
const platform = process.platform;
const setPlatform = (value: string) => Object.defineProperty(process, 'platform', { value });
const root = process.getuid?.() === 0;

// Layer: the module over real files. File kinds, rights and two real processes are the behavior.
describe('MachineNames', () => {
  let home: string;
  let file: string;
  let names: MachineNamesType;

  /** A new module, so that the ID and the warnings of an earlier test are forgotten. */
  const load = (): typeof import('./machine-names') => {
    jest.resetModules();
    return jest.requireActual('./machine-names');
  };
  const restart = () => (names = new (load().MachineNames)(file));
  const text = () => readFileSync(file, 'utf8');
  const lines = () => text().split('\n').filter(Boolean);

  beforeEach(() => {
    setPlatform('linux');
    mockIdFiles = { '/etc/machine-id': `${ID}\n` };
    mockIoreg = jest.fn();
    mockLogged.length = 0;
    home = mkdtempSync(join(tmpdir(), 'machine-names-'));
    file = join(home, '.local', 'state', 'devchain', 'machine-names');
    restart();
  });
  afterEach(() => {
    setPlatform(platform);
    rmSync(home, { recursive: true, force: true });
    expect(JSON.stringify(mockLogged)).not.toMatch(/host-|user|0123456789abcdef|564D3C1A/i);
  });

  const write = (content: string | Buffer) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };

  it('adds each name of this computer once and gives them newest first', () => {
    for (const name of ['host-1:user', 'host-2:user', 'host-1:user']) names.remember(name);
    expect(lines()).toEqual([`${markOf(ID)} host-1:user`, `${markOf(ID)} host-2:user`]);
    expect(names.earlier()).toEqual({ names: ['host-2:user', 'host-1:user'], known: true });
    expect(text()).not.toContain(ID);
    expect(mockLogged).toEqual([]);
  });

  it('creates the folder and the file for this user only, also with a loose umask', () => {
    const umask = process.umask(0);
    try {
      names.remember('host-1:user');
    } finally {
      process.umask(umask);
    }
    expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('uses the lines of this computer and those without a mark, and no line of another form', () => {
    write(
      [
        `${markOf(OTHER_ID)} host-other:user`,
        `${markOf(ID)} host-1:user`,
        'host-hand:user',
        '# host-comment:user',
        '#host-comment:user',
        'no name',
        `${markOf(ID)} `,
        `${markOf(ID)} ${'h'.repeat(500)}:user`,
        '  host-indented:some user\r',
      ].join('\n'),
    );
    expect(names.earlier()).toEqual({
      names: ['host-indented:some user', 'host-hand:user', 'host-1:user'],
      known: true,
    });
    // A line by hand or of another computer does not replace the own line.
    names.remember('host-hand:user');
    names.remember('host-other:user');
    expect(lines().slice(-2)).toEqual([
      `${markOf(ID)} host-hand:user`,
      `${markOf(ID)} host-other:user`,
    ]);
  });

  it('gives the first name and the 49 newest ones', () => {
    for (let index = 0; index < 60; index += 1) names.remember(`host-${index}:user`);
    const newest = Array.from({ length: 49 }, (_, index) => `host-${59 - index}:user`);
    expect(names.earlier().names).toEqual([...newest, 'host-0:user']);
  });

  it('goes on after a half line, also one that ends inside a character', () => {
    names.remember('host-1:user');
    appendFileSync(file, Buffer.from(`\n${markOf(ID)} host-ü:us`).subarray(0, -5));
    names.remember('host-2:user');
    expect(names.earlier()).toEqual({ names: ['host-2:user', 'host-1:user'], known: true });
  });

  it('follows a link of a folder above the file', () => {
    const disk = join(home, 'disk');
    mkdirSync(disk);
    mkdirSync(join(home, '.local'));
    symlinkSync(disk, join(home, '.local', 'state'));
    names.remember('host-1:user');
    expect(existsSync(join(disk, 'devchain', 'machine-names'))).toBe(true);
    expect(names.earlier().known).toBe(true);

    rmSync(disk, { recursive: true });
    expect(names.earlier()).toEqual({ names: [], known: false });
  });

  const target = () => join(home, 'target');
  const unreadable: Array<[string, () => void]> = [
    ['a folder', () => mkdirSync(file, { recursive: true })],
    [
      'a link',
      () => {
        writeFileSync(target(), 'host-1:user\n');
        mkdirSync(dirname(file), { recursive: true });
        symlinkSync(target(), file);
      },
    ],
    ['no text', () => write(Buffer.from([0x80, 0xff, 0x41, 0x0a]))],
    ['text with a zero byte', () => write('host-1:user\n\0\0\n')],
    ['larger than 1 MB', () => write('host-1:user\n'.repeat(100_000))],
    ...(root
      ? []
      : ([
          [
            'without read rights',
            () => {
              write('host-1:user\n');
              chmodSync(file, 0o200);
            },
          ],
        ] as Array<[string, () => void]>)),
  ];
  it.each(unreadable)('knows no names and changes nothing when the file is %s', (_what, make) => {
    make();
    const before = statSync(file);
    names.remember('host-2:user');
    names.remember('host-3:user');
    expect(names.keepForReview('host-4:user')).toBe(false);
    expect(names.earlier()).toEqual({ names: [], known: false });
    const { mtimeMs, size, mode } = statSync(file);
    expect({ mtimeMs, size, mode }).toEqual({
      mtimeMs: before.mtimeMs,
      size: before.size,
      mode: before.mode,
    });
    expect(mockLogged).toHaveLength(1);
    expect(mockLogged[0][1]).toMatch(/Repair the rights or the content/);
  });

  (root ? it.skip : it).each([
    ['the file', () => (write('host-1:user\n'), chmodSync(file, 0o400))],
    [
      'the folder',
      () => (mkdirSync(dirname(file), { recursive: true }), chmodSync(dirname(file), 0o500)),
    ],
    ['the home folder', () => chmodSync(home, 0o500)],
  ])('warns once and goes on when %s is read-only', (what, make) => {
    make();
    names.remember('host-2:user');
    names.remember('host-3:user');
    const expected = what === 'the file' ? ['host-1:user'] : [];
    expect(names.earlier()).toEqual({ names: expected, known: true });
    expect(mockLogged).toHaveLength(1);
    chmodSync(home, 0o700);
    if (existsSync(dirname(file))) chmodSync(dirname(file), 0o700);
  });

  describe('keepForReview', () => {
    it('adds a name that counts only after a person removes the "#"', () => {
      expect(names.keepForReview('host-old:user')).toBe(true);
      expect(names.keepForReview('host-old:user')).toBe(true);
      expect(lines().filter((line) => line.includes('host-old'))).toEqual(['# host-old:user']);
      expect(names.earlier()).toEqual({ names: [], known: true });
      expect(mockLogged).toHaveLength(1);

      writeFileSync(file, text().replace('# host-old', ' host-old'));
      expect(names.earlier().names).toEqual(['host-old:user']);
      expect(names.keepForReview('host-old:user')).toBe(true);
    });

    it('refuses a text that is no name', () => {
      expect(names.keepForReview('host-1:user\nhost-2:user')).toBe(false);
      expect(existsSync(file)).toBe(false);
    });
  });

  describe('the ID of the installation', () => {
    it.each<[string, Record<string, string>]>([
      ['is missing', {}],
      ['is empty', { '/etc/machine-id': '' }],
      ['has another form', { '/etc/machine-id': 'uninitialized\n' }],
    ])('saves nothing and uses only lines without a mark when it %s', (_what, files) => {
      write(`${markOf(ID)} host-1:user\nhost-hand:user\n`);
      const before = text();
      mockIdFiles = files;
      names.remember('host-2:user');
      expect(text()).toBe(before);
      expect(names.earlier()).toEqual({ names: ['host-hand:user'], known: true });
      expect(mockLogged).toEqual([]);
    });

    it('comes from the second file when the first one has none', () => {
      mockIdFiles = { '/etc/machine-id': '\n', '/var/lib/dbus/machine-id': ID };
      names.remember('host-1:user');
      expect(lines()).toEqual([`${markOf(ID)} host-1:user`]);
    });

    it('makes the names unknown when it cannot be read', () => {
      mockIdFiles = { '/etc/machine-id': { code: 'EACCES' }, '/var/lib/dbus/machine-id': ID };
      names.remember('host-1:user');
      expect(existsSync(file)).toBe(false);
      expect(names.earlier()).toEqual({ names: [], known: false });
      expect(mockLogged).toHaveLength(1);
    });

    it('comes from ioreg on a Mac, asked once', () => {
      setPlatform('darwin');
      mockIoreg.mockReturnValue(`  "model" = <"Mac">\n    "IOPlatformUUID" = "${UUID}"\n`);
      restart();
      names.remember('host-1:user');
      names.remember('host-2:user');
      expect(names.earlier().names).toEqual(['host-2:user', 'host-1:user']);
      expect(text()).not.toMatch(new RegExp(UUID, 'i'));
      expect(mockIoreg.mock.calls).toEqual([
        [
          '/usr/sbin/ioreg',
          ['-rd1', '-c', 'IOPlatformExpertDevice'],
          expect.objectContaining({ timeout: 2000 }),
        ],
      ]);
    });

    it.each([
      [
        'fails',
        () => {
          throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
        },
      ],
      ['gives another form', () => '"IOPlatformUUID" = "none"'],
    ])('is none on a Mac when ioreg %s', (_what, ioreg) => {
      setPlatform('darwin');
      mockIoreg.mockImplementation(ioreg);
      restart();
      names.remember('host-1:user');
      expect(existsSync(file)).toBe(false);
      expect(names.earlier()).toEqual({ names: [], known: true });
      expect(mockIoreg).toHaveBeenCalledTimes(1);
    });

    it('is none on another system', () => {
      setPlatform('freebsd');
      names.remember('host-1:user');
      expect(existsSync(file)).toBe(false);
    });
  });

  it('is never in a folder of XDG_STATE_HOME', () => {
    const { machineNamesFile } = load();
    process.env.XDG_STATE_HOME = '/other';
    try {
      expect(machineNamesFile('/h')).toBe('/h/.local/state/devchain/machine-names');
      setPlatform('darwin');
      expect(machineNamesFile('/h')).toBe('/h/Library/Application Support/devchain/machine-names');
    } finally {
      delete process.env.XDG_STATE_HOME;
    }
  });

  it('loses no line when two processes add names at the same time', async () => {
    // Without an ID the children would write nothing, so each one gets a made-up ID file.
    const script = `
      const fs = require('node:fs');
      const read = fs.readFileSync;
      fs.readFileSync = (path, ...rest) => (path === '/etc/machine-id' ? '${ID}' : read(path, ...rest));
      Object.defineProperty(process, 'platform', { value: 'linux' });
      const { MachineNames } = require(${JSON.stringify(join(__dirname, 'machine-names.ts'))});
      const names = new MachineNames(${JSON.stringify(file)});
      const ready = (id) => ${JSON.stringify(home)} + '/ready-' + id;
      fs.writeFileSync(ready(process.argv[1]), '');
      while (!fs.existsSync(ready('a')) || !fs.existsSync(ready('b')));
      for (let i = 0; i < 200; i += 1) names.remember('host-' + process.argv[1] + '-' + i + ':user');
    `;
    const child = (id: string) =>
      promisify(execFile)(
        process.execPath,
        ['-r', require.resolve('ts-node/register/transpile-only'), '-e', script, id],
        {
          cwd: join(__dirname, '../../../..'),
          env: { ...process.env, HOME: home, LOG_LEVEL: 'silent' },
        },
      );
    await Promise.all([child('a'), child('b')]);
    const expected = ['a', 'b'].flatMap((id) =>
      Array.from({ length: 200 }, (_, index) => `${markOf(ID)} host-${id}-${index}:user`),
    );
    expect(lines().sort()).toEqual(expected.sort());
  }, 60_000);
});
