import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Terminal } from '@xterm/headless';
import type { Socket } from 'socket.io';
import type {
  FullHistoryPayload,
  TerminalDataPayload,
  TerminalSeedPayload,
  WsEnvelope,
} from '../dtos/ws-envelope.dto';
import { HumanPromptStateService } from '../services/human-prompt-state.service';
import { ChildProcessExecutor } from '../services/process-executor/child-process-executor';
import type {
  ExecutorResult,
  ProcessExecutorOptions,
} from '../services/process-executor/process-executor.port';
import { PtyService } from '../services/pty.service';
import { TerminalIOService } from '../services/terminal-io/terminal-io.service';
import { TerminalSeedService } from '../services/terminal-seed.service';
import { TerminalSendSchedulerService } from '../services/terminal-send-scheduler.service';
import { TerminalSessionRegistry } from '../services/terminal-session/terminal-session-registry';
import { TerminalStreamService } from '../services/terminal-stream.service';
import { TerminalGateway } from './terminal.gateway';

const integration = process.env.TMUX_INTEGRATION === '1' ? describe : describe.skip;
const COLS = 120;
const ROWS = 40;
const VIEWS = 20;

// Draws like Ink: up by the height of the last block, clear, write. The height changes, so a redraw
// that is missing or comes twice starts from a wrong row. The last line break matters: with the cursor
// in column 0, tmux moves it up with relative steps. Without it, tmux uses absolute positions, which
// hide a missing or repeated redraw.
const PROGRAM = `
  const write = (text) => process.stdout.write(text);
  for (let i = 0; i < 10000; i++) write('\\x1b[3' + (i % 7) + 'mold ' + i + '\\x1b[0m ' + '\\x1b[1mword\\x1b[0m '.repeat(8) + '\\r\\n');
  let n = 0, height = 0;
  const timer = setInterval(() => {
    let text = height ? '\\x1b[2K' + '\\x1b[1A\\x1b[2K'.repeat(height - 1) + '\\x1b[G' : '';
    if (n % 3 === 0) text += 'LINE' + n / 3 + '\\r\\n';
    n++;
    const box = ['+-- ' + n, ...Array.from({ length: 3 + (n * 7) % 11 }, (_, r) => '| ' + r + ' ' + n), '> prompt'];
    height = box.length + 1;
    write(text + box.join('\\r\\n') + '\\r\\n');
  }, 60);
  process.on('SIGUSR2', () => clearInterval(timer));
  setInterval(() => {}, 1e6);`;

// Draws like Codex: a box in fixed rows, where only the changed text is written at an absolute position,
// and finished lines through a scroll region above it. tmux then moves its cursor down with bare line feeds.
const FIXED_ROWS_PROGRAM = `
  const top = ${ROWS} - 9;
  let n = 0, shown = [], timer;
  const draw = () => {
    n++;
    let text = '';
    if (n % 4 === 0) text += '\\x1b[1;' + top + 'r\\x1b[' + top + ';1H\\r\\nLINE' + (n / 4 - 1) + '\\x1b[K\\x1b[r';
    const words = (r) => 'word '.repeat(Math.max(0, Math.min(18, n % 40 - r * 13)));
    const box = ['', 'work ' + n, 'text 0 ' + words(0), 'text 1 ' + words(1), 'text 2 ' + words(2), '', '> ask', '', 'model'];
    box.forEach((row, r) => {
      const old = shown[r] ?? '';
      let same = 0;
      while (same < old.length && old[same] === row[same]) same++;
      if (old !== row) text += '\\x1b[' + (top + 1 + r) + ';' + (same + 1) + 'H' + row.slice(same) + '\\x1b[K';
    });
    shown = box;
    process.stdout.write(text + '\\x1b[' + (top + 7) + ';3H');
  };
  process.on('SIGUSR2', () => { timer = timer ? clearInterval(timer) : setInterval(draw, 60); });
  process.stdout.write('READY');
  setInterval(() => {}, 1e6);`;

// Only real tmux decides what a capture shows and what it sends next to its client.
integration('Views of a program that draws again and again, with a private tmux server', () => {
  const inherited = { TMUX: process.env.TMUX, TMUX_TMPDIR: process.env.TMUX_TMPDIR };
  let root: string;
  let env: Record<string, string>;
  let pty: PtyService;
  let gateway: TerminalGateway;
  let registry: TerminalSessionRegistry;

  const tmux = (...args: string[]) =>
    execFileSync('tmux', args, { env, encoding: 'utf8', timeout: 5000, stdio: 'pipe' });
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  class PrivateTmux extends ChildProcessExecutor {
    override run(options: ProcessExecutorOptions): Promise<ExecutorResult> {
      return super.run({ ...options, env });
    }
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tmux-redraw-'));
    env = {
      ...{ PATH: process.env.PATH!, LANG: 'C.UTF-8', SHELL: '/bin/sh' },
      ...{ HOME: root, XDG_CONFIG_HOME: root, TMUX_TMPDIR: root },
    };
    delete process.env.TMUX;
    process.env.TMUX_TMPDIR = root;
  });

  afterEach(() => {
    pty.onModuleDestroy();
    gateway.onModuleDestroy();
    registry.dispose('s1');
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

  async function setup(program: string, ready: string) {
    const settings = {
      getSetting: () => undefined,
      getScrollbackLines: () => 10_000,
      getTerminalSeedingMaxBytes: () => 1024 * 1024,
    } as never;
    const runtime = {
      getDescriptor: () => ({ tmuxSessionName: 'agent' }),
    } as never;
    const activity = { watchSession: () => undefined, clearSession: () => undefined } as never;
    const metrics = { registerStatsProvider: () => undefined } as never;
    const executor = new PrivateTmux();
    const io = new TerminalIOService(
      executor,
      {} as never,
      new HumanPromptStateService(),
      settings,
    );
    registry = new TerminalSessionRegistry();
    const scheduler = new TerminalSendSchedulerService({
      isWritable: () => true,
      send: (socket: Socket, envelope: WsEnvelope, done: () => void) => {
        socket.emit('message', envelope);
        setImmediate(done);
        return true;
      },
      onWritable: () => () => undefined,
      getBufferedPacketCount: () => 0,
    } as never);
    pty = new PtyService(activity, settings, runtime, metrics, executor);
    gateway = new TerminalGateway(
      new TerminalStreamService(metrics),
      settings,
      pty,
      new TerminalSeedService(settings, registry, io, runtime, pty),
      io,
      {} as never,
      registry,
      runtime,
      {} as never,
      scheduler,
      metrics,
      {} as never,
      0,
    );
    gateway.server = { to: () => ({ emit: () => undefined }) } as never;
    gateway.onModuleInit();

    writeFileSync(join(root, 'program.js'), program);
    await io.createEmptySession('agent', { cwd: root });
    await io.setAlternateScreen({ name: 'agent' }, false);
    registry.create('s1', 'agent');
    await pty.startStreaming('s1', 'agent', { cols: COLS, rows: ROWS });
    tmux('respawn-pane', '-k', '-t', '=agent:', process.execPath, join(root, 'program.js'));
    await until(() => tmux('capture-pane', '-p', '-t', '=agent:').includes(ready));
  }

  async function until(done: () => boolean) {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (done()) return;
      await sleep(25);
    }
    throw new Error('Condition not reached');
  }

  /** Applies the messages like the web client: a picture replaces the screen, live output follows. */
  function openView(id: string) {
    const terminal = new Terminal({
      ...{ cols: COLS, rows: ROWS, scrollback: 10_000, allowProposedApi: true },
    });
    let seed = '';
    let isSeeded = false;
    let waiting: TerminalDataPayload[] | null = null;
    const replace = (picture: string, cursorX = 0, cursorY = 0) => {
      terminal.reset();
      terminal.write(`${picture}\x1b[${cursorY + 1};${cursorX + 1}H`);
    };
    const receive = ({ topic, type, payload }: WsEnvelope) => {
      if (topic !== 'terminal/s1') return;
      if (type === 'seed_ansi') {
        const { data, chunk, totalChunks, cursorX, cursorY } = payload as TerminalSeedPayload;
        seed += data;
        if (chunk < totalChunks - 1) return;
        replace(seed, cursorX, cursorY);
        isSeeded = true;
      } else if (type === 'full_history') {
        const { history, cursorX, cursorY, capturedSequence } = payload as FullHistoryPayload;
        replace(history, cursorX, cursorY);
        for (const { sequence, data } of waiting ?? []) {
          if (sequence! > capturedSequence!) terminal.write(data);
        }
        waiting = null;
      } else if (type === 'data') {
        const frame = payload as TerminalDataPayload;
        if (waiting) waiting.push(frame);
        else terminal.write(frame.data);
      }
    };
    const client = {
      ...{ id, join: () => undefined, leave: () => undefined, conn: { close: () => undefined } },
      emit: (_event: string, envelope: WsEnvelope) => receive(envelope),
    } as unknown as Socket;

    return {
      open: async () => {
        gateway.handleConnection(client);
        await gateway.handleSubscribe(client, { sessionId: 's1', cols: COLS, rows: ROWS });
        await until(() => isSeeded);
      },
      scrollUp: async () => {
        waiting = [];
        await gateway.handleRequestFullHistory(client, { sessionId: 's1', maxLines: 10_000 });
      },
      /** What is on the screen, and the finished lines in the scrollback. */
      read: () => {
        const { active } = terminal.buffer;
        const rows = Array.from({ length: active.length }, (_, row) =>
          active.getLine(row)!.translateToString(true).trimEnd(),
        );
        return {
          screen: rows.slice(-ROWS),
          cursor: `${active.cursorX} ${active.cursorY}`,
          lines: rows.filter((row) => row.startsWith('LINE')),
        };
      },
    };
  }

  function signalProgram() {
    const pid = Number(tmux('display-message', '-p', '-t', '=agent:', '#{pane_pid}'));
    process.kill(pid, 'SIGUSR2');
  }

  /** Stops the program and gives what each view must show. */
  async function stopProgram() {
    signalProgram();
    await sleep(500);
    const cursor = tmux('display-message', '-p', '-t', '=agent:', '#{cursor_x} #{cursor_y}').trim();
    const rows = tmux('capture-pane', '-p', '-S', '-1000', '-t', '=agent:')
      .replace(/\n$/, '')
      .split('\n')
      .map((row) => row.trimEnd());
    const count = rows.filter((row) => row.startsWith('LINE')).length;
    const lines = Array.from({ length: count }, (_, n) => `LINE${n}`);
    return { screen: rows.slice(-ROWS), cursor, lines };
  }

  it('shows the same as tmux in each view that opens while the program draws', async () => {
    await setup(PROGRAM, 'LINE3');
    const views = [];
    for (let n = 0; n < VIEWS; n += 1) {
      const view = openView(`view-${n}`);
      await view.open();
      views.push(view);
      await sleep(Math.random() * 60);
    }

    const expected = await stopProgram();

    expect(views.map((view) => view.read())).toEqual(views.map(() => expected));
  }, 60_000);

  it('shows the same as tmux in each view that loads the history while the program draws', async () => {
    await setup(PROGRAM, 'LINE3');
    const views = [];
    for (let n = 0; n < VIEWS; n += 1) {
      const view = openView(`view-${n}`);
      await view.open();
      await sleep(Math.random() * 60);
      await view.scrollUp();
      views.push(view);
    }

    const expected = await stopProgram();

    expect(views.map((view) => view.read())).toEqual(views.map(() => expected));
  }, 60_000);

  it('shows the same as tmux after live output that positions its text absolutely', async () => {
    await setup(FIXED_ROWS_PROGRAM, 'READY');
    const shown = [];
    const expected = [];
    // Views that are open together get the same output, so each round has its own.
    for (let n = 0; n < VIEWS; n += 1) {
      const view = openView(`view-${n}`);
      await view.open();
      signalProgram();
      await sleep(700);
      expected.push(await stopProgram());
      shown.push(view.read());
    }

    expect(shown).toEqual(expected);
  }, 60_000);
});
