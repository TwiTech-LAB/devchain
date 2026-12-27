import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { findTerminalKey, type KeyModifiers } from '../../utils/terminal-keys';
import { HumanPromptStateService } from '../human-prompt-state.service';
import { ChildProcessExecutor } from '../process-executor/child-process-executor';
import type {
  ExecutorResult,
  ProcessExecutorOptions,
} from '../process-executor/process-executor.port';
import type { TerminalSession } from '../terminal-session/terminal-session';
import { TerminalSessionRegistry } from '../terminal-session/terminal-session-registry';
import screens from './__fixtures__/prompt-screens.json';
import { isPromptBoxClear } from './prompt-box';
import { dispatchKey, readPaneScreen, type GuardedKeyRequest } from './guarded-key';
import { TerminalIOService } from './terminal-io.service';

const integration = process.env.TMUX_INTEGRATION === '1' ? describe : describe.skip;

/** Runs the hook directly before the one command that can send the key. */
class ObservedTmux extends ChildProcessExecutor {
  commands = 0;
  beforeDispatch?: () => Promise<void>;
  override async run(options: ProcessExecutorOptions): Promise<ExecutorResult> {
    this.commands += 1;
    if (options.argv[1] === 'if-shell') await this.beforeDispatch?.();
    return super.run(options);
  }
}

// Records its input and draws each new content of the screen file. "tick" draws a counter each 100 ms.
const PROGRAM = `
  const fs = require('node:fs');
  const [input, screen] = process.argv.slice(1);
  let shown = '', count = 0;
  process.stdin.setRawMode(true);
  process.stdin.on('data', (data) => fs.appendFileSync(input, data));
  const read = () => { try { return fs.readFileSync(screen, 'utf8'); } catch { return ''; } };
  setInterval(() => {
    const next = read();
    if (next === 'exit') process.exit();
    if (next === shown) return;
    shown = next;
    process.stdout.write(next, () => fs.writeFileSync(screen + '.shown', next));
  }, 5);
  setInterval(() => shown === 'tick' && process.stdout.write('\\x1b[HWorking since ' + ++count), 100);
  fs.writeFileSync(input, '');
`;
const CLEAR = '\x1b[2J\x1b[H';
const menu = (name: string, selected = 1) =>
  CLEAR +
  [1, 2, 3]
    .map((n) => (n === selected ? '\x1b[7m' : '') + `${n}. ${name} option ${n}\x1b[0m`)
    .join('\r\n');

const NAVIGATION: Record<string, [plain: string, application: string, modified: string]> = {
  Up: ['[A', 'OA', '[1;_A'],
  Down: ['[B', 'OB', '[1;_B'],
  Right: ['[C', 'OC', '[1;_C'],
  Left: ['[D', 'OD', '[1;_D'],
  Home: ['[1~', '[1~', '[1;_H'],
  End: ['[4~', '[4~', '[1;_F'],
  PageUp: ['[5~', '[5~', '[5;_~'],
  PageDown: ['[6~', '[6~', '[6;_~'],
};
const FUNCTION_CODES = ['', '', '', '', '15', '17', '18', '19', '20', '21', '23', '24'];
const FUNCTIONS = FUNCTION_CODES.map((code, i) => {
  const letter = 'PQRS'[i];
  return code ? [`[${code}~`, `[${code};_~`] : [`O${letter}`, `[1;_${letter}`];
});
const ALONE: Record<string, string> = {
  Tab: '\t',
  Enter: '\r',
  Escape: '\x1b',
  Backspace: '\x7f',
  Delete: '\x1b[3~',
  Insert: '\x1b[2~',
  Space: ' ',
};
const LETTERS = [...'abcdefghijklmnopqrstuvwxyz'];
const BASE_KEYS = [
  ...Object.keys(NAVIGATION),
  ...FUNCTIONS.map((_, i) => `F${i + 1}`),
  ...Object.keys(ALONE),
  ...'0123456789',
  ...LETTERS,
];
const MODIFIERS = Array.from({ length: 8 }, (_, bits) => ({
  shift: !!(bits & 1),
  alt: !!(bits & 2),
  ctrl: !!(bits & 4),
}));

/** The bytes from the documented rules, or null for a pair that must be refused. */
function expectedBytes(base: string, modifiers: KeyModifiers, application: boolean) {
  const { shift, alt, ctrl } = modifiers;
  const code = 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0);
  const modified = (text: string) => '\x1b' + text.replace('_', String(code));
  if (NAVIGATION[base]) {
    const [plain, app, other] = NAVIGATION[base];
    return code === 1 ? '\x1b' + (application ? app : plain) : modified(other);
  }
  if (/^F\d+$/.test(base)) {
    const [plain, other] = FUNCTIONS[Number(base.slice(1)) - 1];
    return code === 1 ? '\x1b' + plain : modified(other);
  }
  if (base === 'Tab' && code === 2) return '\x1b[Z';
  if (ALONE[base] || /^\d$/.test(base)) return code === 1 ? (ALONE[base] ?? base) : null;
  if (shift || code === 1 || (ctrl && 'cdzsqijmh'.includes(base))) return null;
  return (alt ? '\x1b' : '') + (ctrl ? String.fromCharCode(base.charCodeAt(0) - 96) : base);
}

// Only a real tmux proves the bytes, the checks inside the server and that no text is evaluated.
integration('guarded keys with a private tmux server', () => {
  const tmux = (...args: string[]) =>
    execFileSync('tmux', ['-f', '/dev/null', ...args], { encoding: 'utf8', timeout: 3000 }).trim();
  let root: string;
  let count = 0;
  let executor: ObservedTmux;
  let io: TerminalIOService;
  let registry: TerminalSessionRegistry;

  async function until(description: string, ready: () => boolean): Promise<void> {
    const deadline = Date.now() + 5000;
    while (!ready()) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for ' + description);
      await delay(10);
    }
  }

  async function start(name = `agent-${++count}`) {
    const input = join(root, `${name}-${++count}`);
    const screen = `${input}.screen`;
    // With job control the program gets its own process group, like a CLI in the agent's shell.
    const script = `"$@"; read -r _`;
    const program = [process.execPath, '-e', PROGRAM, input, screen];
    const size = ['-x', '70', '-y', '12'];
    tmux('new-session', '-d', '-s', name, ...size, 'bash', '-mc', script, 'bash', ...program);
    await until('program', () => existsSync(input));
    const session = registry.create(name, name);
    const target = `=${name}:`;
    return {
      name,
      session,
      target,
      received: () => readFileSync(input, 'latin1'),
      async draw(content: string) {
        writeFileSync(`${screen}.new`, content);
        renameSync(`${screen}.new`, screen);
        await until(
          'new screen',
          () =>
            existsSync(`${screen}.shown`) && readFileSync(`${screen}.shown`, 'utf8') === content,
        );
        // tmux reads the output a moment after the program wrote it.
        await delay(60);
      },
      exit: () => writeFileSync(screen, 'exit'),
    };
  }

  async function read(session: TerminalSession) {
    const screen = await io.readTokenScreen(session);
    if (!screen) throw new Error('The screen could not be read');
    return screen;
  }

  const send = (session: TerminalSession, request: GuardedKeyRequest) =>
    io.sendGuardedKey(session, request);

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'keys-'));
    tmux('new-session', '-d', '-s', 'keeps-the-server', 'sleep', '600');
  });

  beforeEach(() => {
    const state = new HumanPromptStateService();
    executor = new ObservedTmux();
    registry = new TerminalSessionRegistry(undefined, state);
    io = new TerminalIOService(executor, {} as never, state, {} as never);
  });

  afterEach(async () => {
    for (const id of registry.list()) registry.dispose(id);
    await io.beforeApplicationShutdown();
    tmux('kill-session', '-a', '-t', '=keeps-the-server');
  });

  afterAll(() => {
    tmux('kill-server');
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['normal mode', '', false],
    ['application cursor keys', '\x1b[?1h', true],
  ])(
    'sends the exact bytes of each allowed pair in %s',
    async (_name, mode, application) => {
      const agent = await start();
      await agent.draw(mode + 'Ready for keys');
      const pane = { name: agent.name };
      const { signal } = new AbortController();
      let expected = '';
      for (const base of BASE_KEYS) {
        for (const modifiers of MODIFIERS) {
          const bytes = expectedBytes(base, modifiers, application);
          const { key } = findTerminalKey(base, modifiers);
          expect([base, modifiers, !!key]).toEqual([base, modifiers, bytes !== null]);
          if (!key) continue;
          const screen = await readPaneScreen(executor, pane, signal);
          const sent = await dispatchKey(executor, screen!, key.tmuxKeys, [], signal);
          expect(sent.outcome).toBe('written');
          expected += bytes;
        }
      }
      await until('all keys', () => agent.received().length >= expected.length);
      expect(agent.received()).toBe(expected);
    },
    60_000,
  );

  it('sends Ctrl+C and Ctrl+D as control keys', async () => {
    const agent = await start();
    await agent.draw('Ready for keys');
    for (const key of ['c', 'd']) {
      const { screenToken } = await read(agent.session);
      const request = { key, modifiers: { ctrl: true }, group: 'control' as const, screenToken };
      await expect(send(agent.session, request)).resolves.toMatchObject({ outcome: 'written' });
    }
    await until('keys', () => agent.received().length >= 2);
    expect(agent.received()).toBe('\x03\x04');
  });

  it('refuses each other pair and each foreign text without a tmux command', async () => {
    const agent = await start();
    await agent.draw(menu('First'));
    const { screenToken } = await read(agent.session);
    executor.commands = 0;
    for (const key of BASE_KEYS) {
      for (const modifiers of MODIFIERS) {
        if (expectedBytes(key, modifiers, false) !== null) continue;
        const result = await send(agent.session, { key, modifiers, screenToken });
        expect(result).toMatchObject({ outcome: 'refused', reason: 'key_not_supported' });
      }
    }
    const texts = ['Shift+Up', 'S-Enter', '; kill-server', '#{pane_id}', '$(id)', '\0', '\n'];
    for (const text of [...texts, '\x1b[A', 'a'.repeat(10_000)]) {
      const asKey = await send(agent.session, { key: text, screenToken });
      expect(asKey).toMatchObject({ outcome: 'refused', reason: 'key_not_supported' });
      const asToken = await send(agent.session, { key: 'Up', screenToken: text });
      expect(asToken).toMatchObject({ outcome: 'refused', reason: 'terminal_changed' });
    }
    expect(executor.commands).toBe(0);
    expect(tmux('display-message', '-p', '-t', agent.target, 'alive')).toBe('alive');
    expect(agent.received()).toBe('');
  });

  it('sends a key to a screen full of tmux syntax and gives the next token', async () => {
    const agent = await start();
    await agent.draw(
      CLEAR +
        [
          '#{pane_id} #{C:x} #(id) %H , } {',
          `"quotes" 'single' * [a-z] ? \\ ;`,
          'written',
          '0-written refused',
          'words of a normal sentence, with #{more}',
        ].join('\r\n'),
    );
    const { screenToken, text } = await read(agent.session);
    expect(text).toContain('#{pane_id} #{C:x} #(id) %H , } {');
    const first = await send(agent.session, { key: 'Down', screenToken });
    expect(first).toEqual({
      outcome: 'written',
      screenAtSend: 'same',
      screenChanged: false,
      screenToken: expect.any(String),
      text,
    });
    const next = 'screenToken' in first ? first.screenToken! : '';
    expect(await send(agent.session, { key: 'Enter', screenToken })).toMatchObject({
      outcome: 'refused',
      reason: 'screen_changed',
    });
    expect(await send(agent.session, { key: 'Enter', screenToken: next })).toMatchObject({
      outcome: 'written',
    });
    await until('keys', () => agent.received().length >= 4);
    expect(agent.received()).toBe('\x1b[B\r');
  });

  type Agent = Awaited<ReturnType<typeof start>>;
  it.each<[string, string, (agent: Agent) => void]>([
    [
      'a replaced pane',
      'terminal_changed',
      ({ target }) => tmux('respawn-pane', '-k', '-t', target),
    ],
    [
      'synchronized panes',
      'input_blocked',
      ({ target }) => {
        tmux('split-window', '-d', '-t', target, 'sleep', '60');
        tmux('set-option', '-w', '-t', target, 'synchronize-panes', 'on');
      },
    ],
    ['input off', 'input_blocked', ({ target }) => tmux('select-pane', '-d', '-t', target)],
    [
      'a dead pane',
      'input_blocked',
      ({ target }) => {
        tmux('set-option', '-w', '-t', target, 'remain-on-exit', 'on');
        process.kill(Number(tmux('display-message', '-p', '-t', target, '#{pane_pid}')), 'SIGKILL');
      },
    ],
    ['copy mode', 'copy_mode', ({ target }) => tmux('copy-mode', '-t', target)],
  ])('refuses a key with %s, before and at the send', async (_name, reason, change) => {
    for (const atSend of [false, true]) {
      const agent = await start();
      await agent.draw(menu('First'));
      const { screenToken } = await read(agent.session);
      const apply = async () => {
        change(agent);
        await delay(100);
      };
      if (atSend) executor.beforeDispatch = apply;
      else await apply();
      const result = await send(agent.session, { key: 'Down', screenToken });
      expect(result).toMatchObject({ outcome: 'refused', reason });
      expect(agent.received()).toBe('');
    }
  });

  it('refuses the token of a pane that is not the active one', async () => {
    const agent = await start();
    await agent.draw(menu('First'));
    const { screenToken } = await read(agent.session);
    tmux('split-window', '-t', agent.target, 'sleep', '60');
    const result = await send(agent.session, { key: 'Down', screenToken });
    expect(result).toMatchObject({ outcome: 'refused', reason: 'terminal_changed' });
    expect(agent.received()).toBe('');
  });

  it('refuses the token of an ended session after a restart with the same ID and name', async () => {
    const other = await start();
    const old = await start('same-name');
    await old.draw(menu('First'));
    const { screenToken } = await read(old.session);
    registry.dispose(old.name);
    tmux('kill-session', '-t', '=same-name');
    await expect(send(old.session, { key: 'Down', screenToken })).resolves.toMatchObject({
      outcome: 'refused',
      reason: 'not_running',
    });
    const now = await start('same-name');
    await now.draw(menu('First'));
    await expect(send(now.session, { key: 'Down', screenToken })).resolves.toMatchObject({
      outcome: 'refused',
      reason: 'terminal_changed',
    });
    expect(old.received() + now.received() + other.received()).toBe('');
  });

  it('refuses a key when the shell has the terminal', async () => {
    const agent = await start();
    await agent.draw(menu('First'));
    agent.exit();
    await delay(200);
    const { screenToken, text } = await read(agent.session);
    await expect(send(agent.session, { key: 'Enter', screenToken })).resolves.toMatchObject({
      outcome: 'refused',
      reason: 'no_agent_in_foreground',
    });
    expect(tmux('has-session', '-t', agent.target)).toBe('');
    expect((await read(agent.session)).text).toBe(text);
  });

  it.each([
    ['another menu', menu('Second')],
    ['another highlight', menu('First', 2)],
    ['another cursor position', menu('First') + '\x1b[1;1H'],
    ['the old menu in the scrollback', '\r\n'.repeat(12) + menu('Second').slice(CLEAR.length)],
  ])('refuses a key after the token when the screen shows %s', async (_name, content) => {
    const agent = await start();
    await agent.draw(menu('First'));
    const { screenToken } = await read(agent.session);
    await agent.draw(content);
    const result = await send(agent.session, { key: 'Enter', screenToken });
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'screen_changed',
      message: expect.any(String),
      ...(await read(agent.session)),
    });
    expect(agent.received()).toBe('');
  });

  it.each([
    ['another menu', menu('Second')],
    ['the old menu in the scrollback', '\r\n'.repeat(12) + menu('Second').slice(CLEAR.length)],
  ])('refuses a key when %s appears after the last check', async (_name, content) => {
    const agent = await start();
    await agent.draw(menu('First'));
    const { screenToken } = await read(agent.session);
    executor.beforeDispatch = () => agent.draw(content);
    const result = await send(agent.session, { key: 'Enter', screenToken });
    expect(result).toMatchObject({ outcome: 'refused', reason: 'screen_changed' });
    expect(agent.received()).toBe('');
  });

  it('reports a highlight that moved after the last check', async () => {
    const agent = await start();
    await agent.draw(menu('First'));
    const { screenToken } = await read(agent.session);
    executor.beforeDispatch = () => agent.draw(menu('First', 2));
    const result = await send(agent.session, { key: 'Enter', screenToken });
    expect(result).toMatchObject({ outcome: 'written', screenAtSend: 'changed' });
    await until('key', () => agent.received() !== '');
    expect(agent.received()).toBe('\r');
  });

  it.each([
    ['claude', '❯', 'empty', true],
    ['claude', '❯', 'text-in-line-2', false],
    ['codex', '›', 'empty', true],
    ['codex', '›', 'text-in-line-3', false],
  ])(
    'reads the prompt of %s (%s) with styles and cursor: %s',
    async (program, marker, name, clear) => {
      const agent = await start();
      const { rows, cursor } = screens.find((s) => s.program === program && s.screen === name)!;
      const { x, y, visible } = cursor;
      const place = `\x1b[${y + 1};${x + 1}H\x1b[?25${visible ? 'h' : 'l'}`;
      tmux('resize-window', '-t', agent.target, '-x', '80', '-y', '30');
      await agent.draw(CLEAR + rows.join('\r\n') + place);
      const { signal } = new AbortController();
      const screen = await readPaneScreen(executor, { name: agent.name }, signal);
      expect(screen!.cursor).toEqual(cursor);
      expect(isPromptBoxClear(marker, screen!)).toBe(clear);
    },
  );

  it('sends only navigation keys to a screen that changes all the time', async () => {
    const agent = await start();
    await agent.draw('tick');
    const attempt = async (key: string, modifiers: KeyModifiers, allowScreenChange?: boolean) => {
      const { screenToken } = await read(agent.session);
      await delay(250);
      return send(agent.session, { key, modifiers, screenToken, allowScreenChange });
    };
    for (const key of ['Escape', 'Enter']) {
      expect(await attempt(key, {})).toMatchObject({ reason: 'screen_changed' });
    }
    for (const key of ['Escape', 'Enter', 'Tab', '1']) {
      expect(await attempt(key, {}, true)).toMatchObject({ reason: 'key_not_supported' });
    }
    expect(await attempt('b', { alt: true }, true)).toMatchObject({ reason: 'key_not_supported' });
    expect(agent.received()).toBe('');
    expect(await attempt('Up', { shift: true }, true)).toMatchObject({ outcome: 'written' });
    await until('key', () => agent.received().length >= 6);
    expect(agent.received()).toBe('\x1b[1;2A');
  });
});
