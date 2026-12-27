import { EventEmitter2 } from '@nestjs/event-emitter';
import { HumanPromptInputService } from '../human-prompt-input.service';
import { HumanPromptStateService } from '../human-prompt-state.service';
import {
  ProcessExecutor,
  type ExecutorResult,
  type ProcessExecutorOptions,
} from '../process-executor/process-executor.port';
import { TerminalKeyInputFacade } from '../terminal-key-input/terminal-key-input.facade';
import type { TerminalSession } from '../terminal-session/terminal-session';
import { TerminalSessionRegistry } from '../terminal-session/terminal-session-registry';
import { PromptHeldError } from './delivery';
import type { GuardedKeyRequest, GuardedKeyResult } from './guarded-key';
import { TerminalIOService } from './terminal-io.service';

const NAME = 'agent-pane';
const IDENTITY = `4321 $7 1700000000 %42 1234 ${NAME}`;
const MENU = '\x1b[7m1. Continue the work\x1b[0m\n2. Stop the work now\n\n';

const success = (stdout = ''): ExecutorResult => ({
  success: true,
  exitCode: 0,
  stdout,
  stderr: '',
  timedOut: false,
  truncated: false,
});

/** Answers like one tmux pane with a CLI in front, and lists each write that reached the pane. */
class FakeTmux extends ProcessExecutor {
  screen = MENU;
  searchResult = '0';
  foregroundGroups = ['2345'];
  readonly writes: string[] = [];
  /** Changes the answer to the guarded command. The key has already reached the pane. */
  answer = (result: ExecutorResult): ExecutorResult | Promise<ExecutorResult> => result;
  before?: (options: ProcessExecutorOptions) => void | Promise<void>;

  async run(options: ProcessExecutorOptions): Promise<ExecutorResult> {
    await this.before?.(options);
    options.signal?.throwIfAborted();
    const { argv } = options;
    if (argv[0] === 'ps') {
      const [group, ...rest] = this.foregroundGroups;
      if (rest.length) this.foregroundGroups = rest;
      return success(group);
    }
    const header = `0 2 80 24 0 0000 1 [${this.searchResult}] ${IDENTITY}\n`;
    switch (argv[1]) {
      case 'if-shell': {
        const key = /send-keys -t %42 (?:-l -- )?(\S+)/.exec(argv[6]);
        if (!key || argv[6].endsWith('guest-written')) {
          this.writes.push(argv[6].split(' ')[0]);
          return success('guest-written\n');
        }
        const parts = [...argv[5].matchAll(/#\{C:([^}]*)\}/g)].map(([, part]) => part);
        const nonce = /(\S+)-written$/.exec(argv[6])![1];
        if (!parts.every((part) => this.screen.includes(part)))
          return success(`${nonce}-refused\n`);
        this.writes.push(key[1]);
        return this.answer(success(`${header}${this.screen}${nonce}-written\n`));
      }
      case 'display-message':
        if (argv.includes('capture-pane')) return success(header + this.screen);
        if (argv.at(-1) === '#{pane_pid} #{pane_id}') return success('1234 %42');
        if (argv.at(-1) === '#{pane_id}') return success('%42');
        return success(argv.at(-1) === '#{pane_pid}' ? '1234' : IDENTITY);
      case 'capture-pane':
        return success(this.screen);
      case 'send-keys':
        this.writes.push(argv.at(-1)!);
        return success();
      case 'paste-buffer':
        this.writes.push('paste');
        return success();
      default:
        return success();
    }
  }

  async spawnDaemon(): Promise<{ pid: number }> {
    return { pid: 1 };
  }
}

// The fake holds or loses single tmux answers. A real tmux cannot do this at an exact step.
describe('TerminalIOService.sendGuardedKey', () => {
  const target = { name: NAME };
  let tmux: FakeTmux;
  let state: HumanPromptStateService;
  let registry: TerminalSessionRegistry;
  let io: TerminalIOService;
  let prompt: HumanPromptInputService;
  let phone: TerminalKeyInputFacade;
  let session: TerminalSession;

  beforeEach(() => {
    jest.useFakeTimers();
    tmux = new FakeTmux();
    state = new HumanPromptStateService();
    registry = new TerminalSessionRegistry(undefined, state);
    io = new TerminalIOService(tmux, {} as never, state, {
      getFollowNoteEnabled: () => false,
    } as never);
    prompt = new HumanPromptInputService(state, new EventEmitter2());
    phone = new TerminalKeyInputFacade(registry, io, prompt);
    session = registry.create('session-1', NAME);
  });

  afterEach(async () => {
    registry.dispose('session-1');
    const closed = io.beforeApplicationShutdown();
    await jest.advanceTimersByTimeAsync(5000);
    await closed;
    jest.useRealTimers();
  });

  async function finish<T>(pending: Promise<T>): Promise<T> {
    pending.catch(() => undefined);
    await jest.advanceTimersByTimeAsync(3000);
    return pending;
  }
  const readToken = async () => (await io.readTokenScreen(session))!.screenToken;
  const send = (screenToken: string, request: Partial<GuardedKeyRequest> = {}) =>
    io.sendGuardedKey(session, { key: 'Down', screenToken, ...request });
  const refused = (reason: string) => expect.objectContaining({ outcome: 'refused', reason });
  const lastKey = () => state.captureTerminalInput(NAME).lastGuardedKey;

  /** Holds the first command that matches, until `release`. */
  function hold(matches: (argv: readonly string[]) => boolean) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let held = false;
    tmux.before = async ({ argv }) => {
      if (held || !matches(argv)) return;
      held = true;
      await released;
    };
    return { release, isHeld: () => held };
  }

  it.each([false, true])(
    'sends one key for one token, also when the key changes nothing (allowScreenChange: %s)',
    async (allowScreenChange) => {
      const token = await readToken();
      const both = await finish(
        Promise.all([send(token, { allowScreenChange }), send(token, { allowScreenChange })]),
      );
      expect(both.map(({ outcome }) => outcome)).toEqual(['written', 'refused']);
      const later = await finish(send(token, { allowScreenChange }));
      expect(later).toEqual(refused('screen_changed'));
      expect(tmux.writes).toEqual(['Down']);
    },
  );

  it('waits 150 ms between two keys', async () => {
    tmux.answer = (result) => {
      tmux.screen += 'x\n';
      return result;
    };
    const pending = send(await readToken());
    await jest.advanceTimersByTimeAsync(10);
    const first = await pending;
    const token = 'screenToken' in first ? first.screenToken! : '';
    await expect(finish(send(token))).resolves.toEqual(refused('too_fast'));
    await expect(finish(send(token))).resolves.toMatchObject({ outcome: 'written' });
  });

  it.each<[string, (result: ExecutorResult) => ExecutorResult | Promise<ExecutorResult>]>([
    ['a timeout', (r) => ({ ...r, success: false, exitCode: null, timedOut: true })],
    ['a command that never ends', () => new Promise(() => undefined)],
    ['an error', () => Promise.reject(new Error('spawn failed'))],
    ['cut output', (r) => ({ ...r, truncated: true })],
    ['no nonce', (r) => ({ ...r, stdout: r.stdout.replace(/\S+-written\n$/, '') })],
    ['a nonce in the middle', (r) => ({ ...r, stdout: r.stdout + 'more\n' })],
    ['no screen', (r) => ({ ...r, stdout: r.stdout.split('\n').slice(-2).join('\n') })],
    ['another exit code', (r) => ({ ...r, success: false, exitCode: 1 })],
  ])('reports %s as unconfirmed and never sends again', async (_name, answer) => {
    const token = await readToken();
    tmux.answer = answer;
    const pending = send(token, { key: 'Enter' });
    await jest.advanceTimersByTimeAsync(5000);
    await expect(pending).resolves.toEqual({ outcome: 'unconfirmed' });
    await expect(finish(send(token))).resolves.toEqual(refused('screen_changed'));
    expect(tmux.writes).toEqual(['Enter']);
    expect(lastKey()).toMatchObject({ lifetimeId: session.lifetimeId, key: 'Enter' });
  });

  it.each<[string, () => Promise<unknown>]>([
    ['input of the page', () => io.sendLiteralText(target, 'x', session.disposedSignal)],
    ['a key of the phone', () => phone.sendKey('session-1', 'Down')],
    [
      'a chat message of the phone',
      () => io.deliver(target, 'hello', { agentId: 'a', confirm: false, humanPrompt: true }),
    ],
    [
      'a message of another agent',
      () => io.deliver(target, 'hello', { agentId: 'a', confirm: false }),
    ],
    [
      'a guest message',
      () => io.deliverImmediate(target, 'hello', { requireForegroundProgram: false }),
    ],
  ])('refuses a key after %s, also with allowScreenChange', async (_name, write) => {
    const token = await readToken();
    await finish(write());
    const before = [...tmux.writes];
    expect(before).not.toEqual([]);
    const result = await finish(send(token, { allowScreenChange: true }));
    expect(result).toEqual(refused('screen_changed'));
    expect(tmux.writes).toEqual(before);
    expect(lastKey()).toBeUndefined();
  });

  it('refuses a key over the draft of a person and keeps the draft', async () => {
    await finish(prompt.run(session, { kind: 'text', characterCount: 2 }, async () => undefined));
    const draft = state.getState(NAME);
    const drafted = state.captureDraftTarget(NAME);
    await expect(finish(send(await readToken()))).resolves.toEqual(refused('unsent_input'));
    expect(state.getState(NAME)).toEqual(draft);
    expect(state.isCurrentDraftTarget(NAME, drafted)).toBe(true);
    expect(tmux.writes).toEqual([]);
  });

  it('refuses a key over an unfinished paste and keeps its mark', async () => {
    await finish(io.deliver(target, 'text', { agentId: 'a', confirm: false, submitKeys: [] }));
    const paste = state.captureTerminalInput(NAME).pendingPaste('%42');
    await expect(finish(send(await readToken(), { key: 'Enter' }))).resolves.toEqual(
      refused('unsent_input'),
    );
    expect(paste).toBeDefined();
    expect(state.captureTerminalInput(NAME).pendingPaste('%42')).toBe(paste);
    expect(tmux.writes).toEqual(['paste']);
  });

  it('refuses a key when a person starts a draft during the checks', async () => {
    const token = await readToken();
    const check = hold((argv) => argv[0] === 'ps');
    const pending = send(token);
    await jest.advanceTimersByTimeAsync(0);
    expect(check.isHeld()).toBe(true);
    state.recordPromptText(NAME, 1);
    check.release();
    await expect(finish(pending)).resolves.toEqual(refused('unsent_input'));
    expect(tmux.writes).toEqual([]);
  });

  it.each([
    ['the shell', ['1234']],
    ['an unknown program', ['']],
    ['another program at the second check', ['2345', '3456']],
  ])('refuses a key with %s in the foreground', async (_name, groups) => {
    const token = await readToken();
    tmux.foregroundGroups = groups;
    await expect(finish(send(token))).resolves.toEqual(refused('no_agent_in_foreground'));
    expect(tmux.writes).toEqual([]);
  });

  it.each([
    ['at the start', 0],
    ['during the check for a second Enter', 1000],
  ])('makes a key wait for a delivery %s, and then refuses it', async (_name, elapsed) => {
    const early = await readToken();
    tmux.screen = '❯ [Pasted text #1]\n';
    const delivery = io.deliverImmediate(target, 'hello', { inputPromptMarker: '❯' });
    await jest.advanceTimersByTimeAsync(elapsed);
    const during = await readToken();
    const keys = [early, during].map((token) => send(token, { allowScreenChange: true }));
    await jest.advanceTimersByTimeAsync(100);
    expect(tmux.writes).not.toContain('Down');
    await finish(delivery);
    await expect(finish(Promise.all(keys))).resolves.toEqual([
      refused('screen_changed'),
      refused('screen_changed'),
    ]);
    expect(tmux.writes).toEqual(['paste', 'Enter', 'Enter']);
  });

  it('holds back a message with a quiet snapshot from before the key', async () => {
    const draft = state.recordPromptText(NAME, 1);
    state.transitionToAwaiting(NAME, draft.generation);
    const snapshot = state.getQuietSnapshot(NAME)!;
    const token = await readToken();
    const dispatch = hold((argv) => argv[1] === 'if-shell');
    const key = send(token);
    await jest.advanceTimersByTimeAsync(0);
    expect(dispatch.isHeld()).toBe(true);
    const message = io.deliverGuarded(target, 'hello', { agentId: 'a', confirm: false }, snapshot);
    dispatch.release();
    await expect(finish(key)).resolves.toMatchObject({ outcome: 'written' });
    await expect(finish(message)).rejects.toThrow(PromptHeldError);
    expect(tmux.writes).toEqual(['Down']);
    expect(state.getState(NAME).phase).toBe('awaiting_stable_idle');
  });

  it('lets a person type while it waits for the new screen', async () => {
    let result: GuardedKeyResult | undefined;
    const pending = send(await readToken()).then((value) => (result = value));
    await jest.advanceTimersByTimeAsync(50);
    await io.sendLiteralText(target, 'x', session.disposedSignal);
    expect(result).toBeUndefined();
    expect(tmux.writes).toEqual(['Down', 'x']);
    await expect(finish(pending)).resolves.toMatchObject({ outcome: 'written' });
  });

  it('gives the text and a token of the new screen, and no process or pane', async () => {
    const token = await readToken();
    const pending = send(token);
    await jest.advanceTimersByTimeAsync(50);
    tmux.screen = MENU.replace('Continue the work', 'Another question');
    const result = await finish(pending);
    expect(result).toEqual({
      outcome: 'written',
      screenAtSend: 'same',
      screenChanged: true,
      screenToken: await readToken(),
      text: '1. Another question\n2. Stop the work now\n\n',
    });
    const refusal = await finish(send(token));
    expect(JSON.stringify([result, refusal])).not.toMatch(/4321|1234|%42|agent-pane/);
  });

  it('stays written without a text when the new screen cannot be read', async () => {
    const token = await readToken();
    tmux.answer = (result) => {
      tmux.before = () => Promise.reject(new Error('tmux failed'));
      return result;
    };
    await expect(finish(send(token))).resolves.toEqual({
      outcome: 'written',
      screenAtSend: 'same',
      screenChanged: false,
    });
  });

  it('records a key only when it was possibly sent', async () => {
    const token = await readToken();
    tmux.before = ({ argv }) => {
      if (argv[1] === 'if-shell') tmux.screen = 'Another menu\n';
    };
    await expect(finish(send(token))).resolves.toEqual(refused('screen_changed'));
    expect(lastKey()).toBeUndefined();
    tmux.before = undefined;
    const at = performance.now();
    await expect(finish(send(await readToken()))).resolves.toMatchObject({ outcome: 'written' });
    expect(lastKey()).toEqual({ lifetimeId: session.lifetimeId, key: 'Down', at });
  });

  it('refuses a key when the session ends while the key waits or is checked', async () => {
    const token = await readToken();
    const reading = hold((argv) => argv.includes('capture-pane'));
    const keys = [send(token), send(token)];
    await jest.advanceTimersByTimeAsync(0);
    expect(reading.isHeld()).toBe(true);
    registry.dispose('session-1');
    reading.release();
    await expect(finish(Promise.all(keys))).resolves.toEqual([
      refused('not_running'),
      refused('not_running'),
    ]);
    expect(tmux.writes).toEqual([]);
  });

  it('refuses a key when tmux cannot search the screen', async () => {
    tmux.searchResult = '';
    await expect(finish(send(await readToken()))).resolves.toEqual(refused('tmux_too_old'));
    expect(tmux.writes).toEqual([]);
  });
});
