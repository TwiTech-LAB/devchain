import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Terminal } from '@xterm/headless';
import type { MetricsService } from '../../metrics/services/metrics.service';
import type { SessionTerminalRuntimeService } from '../../session-terminal-runtime/session-terminal-runtime.service';
import type { SettingsService } from '../../settings/services/settings.service';
import { ChildProcessExecutor } from './process-executor/child-process-executor';
import {
  failedStart,
  type ExecutorResult,
  type ProcessExecutorOptions,
} from './process-executor/process-executor.port';
import { PtyService } from './pty.service';
import type { TerminalActivityService } from './terminal-activity.service';

const integration = process.env.TMUX_INTEGRATION === '1' ? describe : describe.skip;
const COLS = 120;
const ROWS = 40;

// Only real tmux decides how it scrolls a client, and only the real xterm.js decides which rows
// it keeps.
integration('Scrollback of an open terminal with a private tmux server', () => {
  const inherited = { TMUX: process.env.TMUX, TMUX_TMPDIR: process.env.TMUX_TMPDIR };
  let root: string;
  let env: Record<string, string>;
  let pty: PtyService | undefined;

  const tmux = (...args: string[]) =>
    execFileSync('tmux', args, { env, encoding: 'utf8', timeout: 5000, stdio: 'pipe' });

  /** Jest virtualizes process.env, so the private socket and home go into each command. */
  class PrivateTmux extends ChildProcessExecutor {
    constructor(private readonly refuse: boolean) {
      super();
    }
    override run(options: ProcessExecutorOptions): Promise<ExecutorResult> {
      return this.refuse ? Promise.resolve(failedStart()) : super.run({ ...options, env });
    }
  }

  async function until(done: () => boolean | Promise<boolean>) {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (await done()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('Condition not reached');
  }

  /** Runs a Node program in a pane that a browser terminal shows, until the pane prints READY. */
  async function show(program: string, { refuseOption = false, alternate = false } = {}) {
    const file = join(root, 'program.js');
    writeFileSync(
      file,
      `const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
       const write = (text) => process.stdout.write(text);
       (async () => { await new Promise((r) => process.stdin.once('data', r));
       ${program}
       write('READY'); setInterval(() => {}, 1e6); })();`,
    );
    tmux('new-session', '-d', '-s', 'agent', '-x', `${COLS}`, '-y', `${ROWS}`, 'cat');
    tmux('set-option', '-t', 'agent', 'status', 'off');
    tmux('set-option', '-w', '-t', 'agent', 'alternate-screen', alternate ? 'on' : 'off');
    tmux('respawn-pane', '-k', '-t', '=agent:', process.execPath, file);

    const terminal = new Terminal({
      cols: COLS,
      rows: ROWS,
      scrollback: 10_000,
      allowProposedApi: true,
    });
    let stream = '';
    pty = new PtyService(
      {
        watchSession: () => undefined,
        clearSession: () => undefined,
      } as unknown as TerminalActivityService,
      { getSetting: () => undefined } as unknown as SettingsService,
      {
        getDescriptor: () => ({ usesAlternateScreen: alternate }),
      } as unknown as SessionTerminalRuntimeService,
      {} as MetricsService,
      new PrivateTmux(refuseOption),
    );
    pty.setOutputHandler((_id, data) => {
      stream += data;
      terminal.write(data);
      return 0;
    });
    await pty.startStreaming('s1', 'agent', { cols: COLS, rows: ROWS });
    await until(() => tmux('list-clients', '-t', '=agent').length > 0);
    tmux('send-keys', '-t', '=agent:', 'Enter');
    await until(() => stream.includes('READY'));

    const rows = () => {
      const { buffer } = terminal;
      return Array.from({ length: buffer.active.length }, (_, row) =>
        buffer.active.getLine(row)!.translateToString(true).trimEnd(),
      );
    };
    const screen = () => rows().slice(-ROWS);
    const pane = () =>
      tmux('capture-pane', '-p', '-t', '=agent:')
        .split('\n')
        .slice(0, ROWS)
        .map((line) => line.trimEnd());
    return { rows, screen, pane, scrollCommands: () => stream.match(/\x1b\[\d*S/g) ?? [] };
  }

  const batches = (count: number, lines: number) =>
    `let n = 0;
     for (let b = 0; b < ${count}; b++) {
       let text = '';
       for (let i = 0; i < ${lines}; i++) text += 'LINE' + n++ + '\\r\\n';
       write(text); await sleep(30);
     }`;
  const numbers = (rows: string[]) =>
    rows.flatMap((row) => /^LINE(\d+)$/.exec(row)?.[1] ?? []).map(Number);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tmux-scroll-'));
    env = {
      ...{ PATH: process.env.PATH!, LANG: 'C.UTF-8', SHELL: '/bin/sh' },
      ...{ HOME: root, XDG_CONFIG_HOME: root, TMUX_TMPDIR: root },
    };
    writeFileSync(join(root, '.tmux.conf'), "set -ga terminal-overrides ',xterm-256color:Tc'\n");
    // PtyService gives process.env to its tmux client. TMUX would send it to another server.
    delete process.env.TMUX;
    process.env.TMUX_TMPDIR = root;
  });

  afterEach(() => {
    pty?.onModuleDestroy();
    pty = undefined;
    try {
      tmux('kill-server');
    } finally {
      for (const [key, value] of Object.entries(inherited)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps each line of a program that writes six lines at once', async () => {
    const { rows, scrollCommands } = await show(batches(40, 6));

    expect(numbers(rows())).toEqual(Array.from({ length: 240 }, (_, n) => n));
    expect(scrollCommands()).toEqual([]);
  }, 20_000);

  it('sets the option on a server that runs without it and keeps the overrides of the user', async () => {
    await show('');

    const overrides = tmux('show-options', '-s', 'terminal-overrides');
    expect(overrides).toContain('terminal-overrides[900] xterm-256color:indn@');
    expect(overrides).toContain('xterm-256color:Tc');
  }, 20_000);

  const redraw = `
    write('top\\r\\n'.repeat(45)); let height = 0;
    for (let t = 1; t <= 40; t++) {
      let text = height ? '\\x1b[2K' + '\\x1b[1A\\x1b[2K'.repeat(height - 1) + '\\x1b[G' : '';
      if (t % 5 === 0) text += 'LINE' + t + '\\r\\nLINE' + t + 'b\\r\\nLINE' + t + 'c\\r\\n';
      const box = ['+-- ' + t, ...Array.from({ length: t % 4 + 1 }, (_, r) => '| ' + r + ' ' + t), '> prompt'];
      height = box.length; write(text + box.join('\\r\\n')); await sleep(15);
    }`;
  const region = `
    for (let i = 1; i <= 40; i++) write('\\x1b[' + i + ';1Hrow ' + i);
    write('\\x1b[5;20r\\x1b[20;1H');
    for (let b = 0; b < 20; b++) { write(('\\r\\nregion ' + b).repeat(4)); await sleep(15); }
    write('\\x1b[r\\x1b[40;1H');`;
  const fullScreen = `
    write('\\x1b[?1049h');
    for (let b = 0; b < 20; b++) { write('\\x1b[H\\x1b[2J' + ('line ' + b + '\\r\\n').repeat(60)); await sleep(15); }`;

  it.each([
    ['a part that is drawn again with cursor movement', redraw, false],
    ['a scroll region', region, false],
    ['the alternate screen', fullScreen, true],
    ['more lines in one write than the screen has', batches(40, 60), false],
  ])(
    'shows the same picture as tmux for %s, with the option and without it',
    async (_case, program, alternate) => {
      for (const refuseOption of [false, true]) {
        const { screen, pane } = await show(program, { alternate, refuseOption });
        await until(() => JSON.stringify(screen()) === JSON.stringify(pane())).catch(
          () => undefined,
        );
        expect(screen()).toEqual(pane());
        pty!.onModuleDestroy();
        tmux('kill-server');
        await until(() => {
          try {
            return !tmux('list-sessions');
          } catch {
            return true;
          }
        });
        if (!refuseOption) continue;
        // The clean-up needs a server to stop.
        tmux('new-session', '-d', '-s', 'done', 'cat');
      }
    },
    40_000,
  );
});
