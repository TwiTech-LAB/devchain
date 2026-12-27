import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { Worker } from 'node:worker_threads';

interface Seen {
  home: string;
  xdg: string[];
  path: string;
  tmux: { folder?: string; inherited: string[]; socket?: string; missing?: boolean };
}

const REPORT = `
  const report = {
    home: require('node:os').homedir(),
    xdg: Object.keys(process.env).filter((key) => /^XDG_(CONFIG|DATA|STATE|CACHE)_HOME$/.test(key)),
    path: process.env.PATH,
    tmux: {
      folder: process.env.TMUX_TMPDIR,
      inherited: ['TMUX', 'TMUX_PANE'].filter((key) => key in process.env),
    },
  };
  // Never start tmux outside the folder of the run: it would reach the developer's live server.
  if (report.tmux.folder?.startsWith('/tmp/dc-tmux-') && report.tmux.inherited.length === 0) {
    try {
      report.tmux.socket = require('node:child_process')
        .execFileSync('tmux', ['-f', '/dev/null', 'start-server', ';', 'display-message', '-p', '#{socket_path}'])
        .toString()
        .trim();
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      report.tmux.missing = true;
    }
  }
`;
const SHIM = join('.devchain', 'git-shim', 'bin');

function expectTestHome({ home, xdg, path, tmux }: Seen) {
  expect(home).toBe(process.env.HOME);
  expect(home.startsWith(join(tmpdir(), 'devchain-test-home-'))).toBe(true);
  expect(xdg).toEqual([]);
  expect(path).not.toContain(sep + SHIM);
  expect(tmux.folder).toBe(process.env.TMUX_TMPDIR);
  expect(tmux.inherited).toEqual([]);
  if (!tmux.missing) expect(tmux.socket?.startsWith(`${tmux.folder}${sep}`)).toBe(true);
}

// A worker thread and a child process see the environment of the real process, not the copy that a
// spec file gets. See test/jest-node-environment.cjs.
describe('test home', () => {
  it('is the home of a worker thread', async () => {
    const worker = new Worker(
      `${REPORT} require('node:worker_threads').parentPort.postMessage(report);`,
      { eval: true },
    );
    const seen = await new Promise<Seen>((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
    });
    await worker.terminate();

    expectTestHome(seen);
  });

  it('is the home of a child process that gets no env option', () => {
    const output = execFileSync(process.execPath, [
      '-e',
      `${REPORT} process.stdout.write(JSON.stringify(report));`,
    ]);

    expectTestHome(JSON.parse(output.toString()) as Seen);
  });

  // The environment is built in a process of its own, so this one stays as it is.
  it('leaves the process as it found it after teardown', () => {
    const environment = join(__dirname, '../../../test/jest-node-environment.cjs');
    const before = {
      HOME: '/made-up-home',
      XDG_CONFIG_HOME: '/made-up-config',
      PATH: `/made-up-home/${SHIM}:/usr/bin`,
      NODE_ENV: 'production',
      TMUX_TMPDIR: '/made-up-tmux',
      TMUX: '/made-up-tmux/default,1,0',
      TMUX_PANE: '%0',
    };
    const output = execFileSync(
      process.execPath,
      [
        '-e',
        `const Environment = require(${JSON.stringify(environment)});
         const read = () => Object.fromEntries(
           ${JSON.stringify([...Object.keys(before), 'XDG_DATA_HOME'])}
             .filter((key) => key in process.env)
             .map((key) => [key, process.env[key]]),
         );
         const instance = new Environment(
           { projectConfig: { testEnvironmentOptions: {}, globals: {} }, globalConfig: {} },
           { console, testPath: __filename, docblockPragmas: {} },
         );
         const during = read();
         instance.teardown().then(() =>
           process.stdout.write(JSON.stringify({ during, after: read() })),
         );`,
      ],
      { env: before, cwd: __dirname },
    );
    const { during, after } = JSON.parse(output.toString());

    expect(during).toEqual({
      HOME: expect.stringContaining('devchain-test-home-'),
      PATH: '/usr/bin',
      NODE_ENV: 'test',
      TMUX_TMPDIR: expect.stringMatching(/^\/tmp\/dc-tmux-/),
    });
    expect(existsSync(during.TMUX_TMPDIR)).toBe(false);
    expect(after).toEqual(before);
  });
});
