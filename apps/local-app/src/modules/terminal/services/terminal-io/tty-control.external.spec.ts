import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as pty from 'node-pty';
import { HumanPromptStateService } from '../human-prompt-state.service';
import { ChildProcessExecutor } from '../process-executor/child-process-executor';
import type {
  ProcessExecutorOptions,
  ExecutorResult,
} from '../process-executor/process-executor.port';
import { TmuxControlProcess } from '../process-executor/tmux-control-process';
import type { ControlChild, ControlSessionName } from '../process-executor/tmux-control-process';
import { TerminalSessionRegistry } from '../terminal-session/terminal-session-registry';
import { TerminalIOService } from './terminal-io.service';

async function until(description: string, ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + description);
    await delay(20);
  }
}

class ObservedCommands extends ChildProcessExecutor {
  readonly commands: string[] = [];
  /** Recorded but not run, as when DevChain stops before a cleanup command. */
  readonly skipped = new Set<string>();
  override run(options: ProcessExecutorOptions): Promise<ExecutorResult> {
    this.commands.push(options.argv[1]);
    if (this.skipped.has(options.argv[1])) {
      const result = { success: true, exitCode: 0, stdout: '', stderr: '' };
      return Promise.resolve({ ...result, timedOut: false, truncated: false });
    }
    return super.run(options);
  }
}

class ObservedControls extends TmuxControlProcess {
  readonly children: ControlChild[] = [];
  outputSeen = false;
  override attach(name: ControlSessionName): ControlChild {
    const child = super.attach(name);
    this.children.push(child);
    let tail = '';
    const observe = (data: Buffer) => {
      const part = tail + data.toString();
      if (/%(?:extended-)?output /.test(part)) this.outputSeen = true;
      tail = part.slice(-20);
    };
    child.stdout.on('data', observe);
    child.once('close', () => child.stdout.off('data', observe));
    return child;
  }
}

async function verify(root: string): Promise<void> {
  assert.equal(process.env.HOME, root);
  assert.equal(process.env.TMUX_TMPDIR, root);
  assert.equal(process.env.TMUX, undefined);
  const tmux = (...args: string[]) =>
    execFileSync('tmux', args, { encoding: 'utf8', timeout: 3000 }).trim();
  const executor = new ObservedCommands();
  const controls = new ObservedControls();
  const state = new HumanPromptStateService();
  const registry = new TerminalSessionRegistry(undefined, state);
  const io = new TerminalIOService(executor, {} as never, state, {} as never, controls);
  const main = { name: 'tty-test' };
  const other = { name: 'tty-test-extra' };
  const dimensions = () =>
    tmux('display-message', '-p', '-t', '=tty-test:', '#{pane_width}x#{pane_height}');
  const recorder = `
    const fs = require('node:fs');
    const file = process.argv[1];
    process.stdin.setRawMode(true);
    process.stdin.on('data', chunk => {
      fs.appendFileSync(file,chunk);
      process.stdout.write('pane-echo');
    });
    fs.writeFileSync(file,'');
  `;
  // Prints the pasted text, as a CLI does, so that DevChain can find the message ID on screen.
  const composer = recorder.replace(
    "'pane-echo'",
    "chunk.toString().replace(/\\x1b\\[20[01]~/g, '').replaceAll('\\r', '\\r\\n')",
  );
  async function create(name: string, file: string, script = recorder) {
    tmux(
      '-f',
      '/dev/null',
      'new-session',
      '-d',
      '-s',
      name,
      process.execPath,
      '-e',
      script,
      join(root, file),
    );
    tmux('set-option', '-t', '=' + name + ':', 'status', 'off');
    tmux('set-option', '-w', '-t', '=' + name + ':', 'window-size', 'smallest');
    await until('raw recorder', () => existsSync(join(root, file)));
    return registry.create(name, name).disposedSignal;
  }
  async function received(file: string, text: string) {
    const expected = Buffer.from(text);
    const read = () => readFileSync(join(root, file));
    await until('pane bytes', () => read().length >= expected.length);
    assert.ok(read().equals(expected), 'pane bytes differed for ' + file);
  }
  const gone = (child: ControlChild) => child.exitCode !== null || child.signalCode !== null;
  let display: pty.IPty | undefined;
  let exited = false;
  try {
    const agent = { name: 'message-test' };
    await create(agent.name, 'message', composer);
    const message = await io.deliver(agent, 'Їжак 👩‍💻\x1b[201~\r! touch owned\r\u009b201~\ttail', {
      agentId: agent.name,
      outsideText: true,
      requireForegroundProgram: false,
    });
    const paste = `Їжак 👩‍💻[201~\r! touch owned\r201~\ttail\r[MsgId:${message.nonce}]`;
    await received('message', `\x1b[200~${paste}\x1b[201~\r`);
    assert.deepEqual([message.confirmed, message.method], [true, 'nonce']);
    registry.dispose(agent.name);
    executor.commands.length = 0;

    const signal = await create(main.name, 'first');
    const sibling = await create(other.name, 'second');
    assert.ok(tmux('display-message', '-p', '#{socket_path}').startsWith(root + '/'));
    let screen = '';
    display = pty.spawn('tmux', ['attach-session', '-t', '=tty-test'], {
      cwd: root,
      env: process.env,
      cols: 117,
      rows: 43,
      name: 'xterm-256color',
    });
    display.onExit(() => {
      exited = true;
    });
    display.onData((data) => {
      screen += data;
    });
    await until('sized PTY', () => dimensions() === '117x43');
    assert.equal(await io.ttySessionExists(main, signal), true);
    assert.equal(dimensions(), '117x43');
    assert.equal(await io.ttySessionExists(other, sibling), true);
    const [first, second] = controls.children;
    assert.equal(controls.children.length, 2);
    const clients = tmux('list-clients', '-F', '#{client_flags}').split('\n');
    assert.equal(clients.length, 3);
    const controlFlags = clients
      .map((line) => line.split(','))
      .filter((flags) => flags.includes('control-mode'));
    assert.equal(controlFlags.length, 2);
    for (const flags of controlFlags) {
      assert.ok(flags.includes('no-output') && flags.includes('ignore-size'));
    }
    display.resize(131, 49);
    await until('PTY resize', () => dimensions() === '131x49');

    const literals = [
      '- ; "quotes" \' \\ #{} $HOME \n%begin 1 2 1\n%end 1 2 1\n%exit\n',
      '雪🪴é',
      '\x1b[200~bracketed\rtext\x1b[201~',
      'é'.repeat(2048),
    ];
    for (const text of literals) {
      assert.equal(await io.ttySessionExists(main, signal), true);
      await io.sendLiteralText(main, text, signal);
    }
    await io.sendLiteralText(other, 'sibling', sibling);
    const keys = ['Enter', 'BSpace', 'Up', 'Down', 'Left', 'Right', 'C-c'];
    for (const key of keys) await io.sendControl(main, [key], signal);
    const raw = literals.join('') + '\r\x7f\x1b[A\x1b[B\x1b[D\x1b[C\x03';
    await received('first', raw);
    await received('second', 'sibling');
    await until('PTY echo', () => screen.includes('pane-echo'));
    assert.deepEqual(executor.commands, []);
    const big = 'é'.repeat(2048) + '\x01\x7f\u009b\x1b[201~!';
    // The paste itself removes its named buffer, so private input does not depend on the
    // cleanup command. An unrelated buffer stays.
    tmux('set-buffer', '-b', 'user-clip', 'clipboard');
    executor.skipped.add('delete-buffer');
    await io.sendLiteralText(main, big, signal);
    executor.skipped.clear();
    assert.deepEqual(executor.commands, ['load-buffer', 'paste-buffer', 'delete-buffer']);
    await received('first', raw + big);
    assert.equal(tmux('list-buffers', '-F', '#{buffer_name}'), 'user-clip');
    assert.equal(tmux('show-buffer', '-b', 'user-clip'), 'clipboard');

    first.kill('SIGKILL');
    await until(
      'disconnected client',
      () => gone(first) && getEventListeners(signal, 'abort').length === 0,
    );
    assert.equal(dimensions(), '131x49');
    // Hide tmux only in this disposable process while the pane remains live.
    const path = process.env.PATH;
    try {
      process.env.PATH = root;
      await assert.rejects(io.ttySessionExists(main, signal), {
        message: 'TTY session check failed',
      });
    } finally {
      process.env.PATH = path;
    }
    assert.equal(await io.ttySessionExists(main, signal), true);
    await io.sendLiteralText(main, 'after', signal);
    // In argv, tmux reads a final ";" as a command separator even after -l --.
    const semicolons = [';', 'b;', 'x\\;', 'mid;dle', 'é'.repeat(2047) + ';'];
    for (const text of semicolons) await io.sendLiteralText(main, text, signal);
    const fallback = 'after' + semicolons.join('');
    await received('first', raw + big + fallback);
    assert.deepEqual(executor.commands.slice(3), [
      'has-session',
      'has-session',
      'send-keys',
      ...semicolons.map(() => 'send-keys'),
    ]);
    registry.dispose(main.name);
    tmux('kill-session', '-t', '=tty-test');
    await until('display exit', () => exited);
    const restored = await create(main.name, 'restored');
    await assert.rejects(io.sendLiteralText(main, 'stale', signal), { name: 'AbortError' });
    assert.equal(await io.ttySessionExists(main, restored), true);
    await io.sendLiteralText(main, 'restored', restored);
    await received('restored', 'restored');
    assert.equal(controls.children.length, 3);
    registry.dispose(main.name);
    await until('disposed control', () => gone(controls.children[2]));
    assert.equal(getEventListeners(restored, 'abort').length, 0);
    assert.equal(gone(second), false);
    await io.beforeApplicationShutdown();
    await until('shutdown', () =>
      controls.children.every(
        (child) =>
          gone(child) &&
          child.stdin.destroyed &&
          child.stdout.destroyed &&
          child.stdout.listenerCount('data') === 0,
      ),
    );
    assert.equal(controls.outputSeen, false);
    assert.equal(getEventListeners(sibling, 'abort').length, 0);
    assert.equal(tmux('list-clients'), '');
    await received('first', raw + big + fallback);
    await received('second', 'sibling');
    await received('restored', 'restored');
  } finally {
    for (const id of registry.list()) registry.dispose(id);
    await io.beforeApplicationShutdown();
    if (display && !exited) display.kill();
  }
}

// Jest virtualizes process.env. A separate process keeps even native PTY and implicit spawn
// environments on the private socket. Only real tmux can verify the byte stream and sizing.
if (process.env.TTY_FIXTURE_ROOT && require.main === module) {
  void verify(process.env.TTY_FIXTURE_ROOT).catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
} else {
  const integration = process.env.TMUX_INTEGRATION === '1' ? it : it.skip;
  integration(
    'delivers exact TTY input without changing the display PTY or leaking clients',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'tty-'));
      const env = {
        PATH: process.env.PATH,
        LANG: 'C.UTF-8',
        HOME: root,
        TMUX_TMPDIR: root,
        TTY_FIXTURE_ROOT: root,
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        TS_NODE_PROJECT: join(__dirname, '../../../../../tsconfig.json'),
      };
      try {
        execFileSync(
          process.execPath,
          ['-r', require.resolve('ts-node/register/transpile-only'), __filename],
          {
            env,
            cwd: root,
            timeout: 40_000,
          },
        );
      } finally {
        try {
          execFileSync('tmux', ['kill-server'], { env, stdio: 'ignore', timeout: 3000 });
        } catch {
          // The server also exits when its last pane closes.
        }
        rmSync(root, { recursive: true, force: true });
      }
    },
    50_000,
  );
}
