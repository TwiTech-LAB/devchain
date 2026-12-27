import childProcess, { ChildProcess } from 'child_process';
import { getEventListeners } from 'events';
import { PassThrough } from 'stream';
import { Test } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { HumanPromptInputService } from '../human-prompt-input.service';
import type { TestingModule } from '@nestjs/testing';
import { EventsService } from '../../../events/services/events.service';
import { SettingsService } from '../../../settings/services/settings.service';
import { HumanPromptStateService } from '../human-prompt-state.service';
import { FakeProcessExecutor } from '../process-executor/fake-process-executor';
import { ProcessExecutorModule } from '../process-executor/process-executor.module';
import { isControlSessionName, TmuxControlProcess } from '../process-executor/tmux-control-process';
import { ProcessExecutor } from '../process-executor/process-executor.port';
import { TerminalIOClosingError, TerminalIOService } from './terminal-io.service';

const target = { name: 'tty_A-1' };
const flags = 'attached,control-mode,no-output,ignore-size';
const tick = () => jest.advanceTimersByTimeAsync(0);

function fakeChild() {
  const commands: string[] = [];
  const stdin = new PassThrough();
  stdin.on('data', (data: Buffer) => commands.push(data.toString()));
  const stdout = new PassThrough();
  const child = Object.assign(new ChildProcess(), {
    stdin,
    stdout,
    commands,
    kill: jest.fn(() => true),
  });
  let number = 0;
  return Object.assign(child, {
    async reply(body = '', flag = 1, end = 'end') {
      const marker = ['123', ++number, flag].join(' ');
      stdout.write('%begin ' + marker + '\n' + body + '%' + end + ' ' + marker + '\n');
      await tick();
    },
  });
}

// Fake pipes let this module test split replies and lose acknowledgments at the actual write boundary.
describe('TerminalIOService TTY control connection', () => {
  let moduleRef: TestingModule;
  let service: TerminalIOService;
  let executor: FakeProcessExecutor;
  let lifetime: AbortController;
  let children: ReturnType<typeof fakeChild>[];

  beforeEach(async () => {
    jest.useFakeTimers();
    children = [];
    lifetime = new AbortController();
    jest.spyOn(childProcess, 'spawn').mockImplementation(() => {
      const child = fakeChild();
      children.push(child);
      return child;
    });
    executor = new FakeProcessExecutor();
    moduleRef = await Test.createTestingModule({
      imports: [ProcessExecutorModule],
      providers: [
        TerminalIOService,
        HumanPromptStateService,
        EventEmitter2,
        HumanPromptInputService,
        { provide: EventsService, useValue: {} },
        { provide: SettingsService, useValue: {} },
      ],
    })
      .overrideProvider(ProcessExecutor)
      .useValue(executor)
      .compile();
    service = moduleRef.get(TerminalIOService);
  });

  afterEach(async () => {
    await moduleRef.close();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  async function connect() {
    const probe = service.ttySessionExists(target, lifetime.signal);
    const child = children.at(-1)!;
    await child.reply('', 0);
    await child.reply(flags + '\n');
    await child.reply();
    await expect(probe).resolves.toBe(true);
    return child;
  }

  it('refuses a child without control pipes before constructing a client and absorbs its deferred error', () => {
    const child = new ChildProcess();
    jest.mocked(childProcess.spawn).mockReturnValueOnce(child);
    const process = moduleRef.get(TmuxControlProcess);
    const { name } = target;
    if (!isControlSessionName(name)) throw new Error('Invalid test name');
    expect(() => process.attach(name)).toThrow('control pipes');
    child.emit('error', new Error('spawn tmux EMFILE'));
    expect(child.listenerCount('error')).toBe(0);
    expect(child.listenerCount('close')).toBe(0);
  });

  it('falls back after a pipe-less attach, leaving no partial client to retire or block recovery', async () => {
    const child = new ChildProcess();
    jest.mocked(childProcess.spawn).mockReturnValueOnce(child);
    const probe = service.ttySessionExists(target, lifetime.signal);
    await tick();
    child.emit('error', new Error('spawn tmux EMFILE'));
    child.emit('close', -24);
    await expect(probe).resolves.toBe(true);
    expect(getEventListeners(lifetime.signal, 'abort')).toHaveLength(0);
    expect(child.eventNames()).toEqual([]);
    await service.sendControl(target, ['Enter'], lifetime.signal);
    await service.ttySessionExists(target, lifetime.signal);
    expect(executor.calls.map(({ argv }) => argv[1])).toEqual([
      'has-session',
      'send-keys',
      'has-session',
    ]);
    expect(childProcess.spawn).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(5000);
    await connect();
    expect(childProcess.spawn).toHaveBeenCalledTimes(2);
  });

  it('attaches lazily, verifies the flags and reuses the same connection for exact probes and keys', async () => {
    expect(children).toHaveLength(0);
    const child = await connect();
    expect(childProcess.spawn).toHaveBeenCalledWith(
      'tmux',
      ['-C', 'attach-session', '-E', '-f', 'ignore-size,no-output', '-t', '=tty_A-1'],
      { shell: false, stdio: ['pipe', 'pipe', 'ignore'] },
    );
    const write = service.sendLiteralText(target, 'é"\\\n;#{}$😀', lifetime.signal);
    await tick();
    await child.reply();
    await write;
    const probe = service.ttySessionExists(target, lifetime.signal);
    await child.reply();
    await probe;
    const enter = service.sendControl(target, ['Enter'], lifetime.signal);
    await tick();
    await child.reply();
    await enter;
    expect(child.commands).toEqual([
      "display-message -p '#{client_flags}'\n",
      'has-session -t =tty_A-1\n',
      'send-keys -t =tty_A-1: -l -- "\\303\\251\\042\\134\\012\\073\\043\\173\\175\\044\\360\\237\\230\\200"\n',
      'has-session -t =tty_A-1\n',
      'send-keys -t =tty_A-1: Enter\n',
    ]);
    expect(children).toHaveLength(1);
    expect(executor.calls).toEqual([]);
  });

  it('switches from a warm literal command to an exact unbracketed paste above 4096 UTF-8 bytes', async () => {
    const child = await connect();
    const text = 'é'.repeat(2048);
    const literal = service.sendLiteralText(target, text, lifetime.signal);
    await tick();
    await child.reply();
    await literal;
    expect(child.commands.at(-1)).toEqual(
      'send-keys -t =tty_A-1: -l -- "' + '\\303\\251'.repeat(2048) + '"\n',
    );
    const run = jest.spyOn(executor, 'run');
    const typed = text + '\x01\x7f\u009b\x1b[201~!';
    await service.sendLiteralText(target, typed, lifetime.signal);
    expect(run.mock.calls[0][0].input).toBe(typed);
    const buffer = executor.calls[0].argv[3];
    expect(executor.calls.map(({ argv }) => argv)).toEqual([
      ['tmux', 'load-buffer', '-b', buffer, '-'],
      ['tmux', 'paste-buffer', '-d', '-b', buffer, '-t', '=tty_A-1:'],
      ['tmux', 'delete-buffer', '-b', buffer],
    ]);
    expect(child.commands).toHaveLength(3);
  });

  it('drains fragmented notifications and ignores blocks belonging to other commands', async () => {
    const probe = service.ttySessionExists(target, lifetime.signal);
    const child = children[0];
    const { stdout } = child;
    stdout.write('%begin 123 0 1\n%end 123 0 1\n%beg');
    await tick();
    expect(child.commands).toEqual([]);
    stdout.write('in 123 1 0\n%end 123 1 0\n%session-changed $1 tty_A-1\n');
    await tick();
    stdout.write('%begin 123 2 1\nattached,ignore-');
    stdout.write('size,no-output\n%end 123 2 ');
    stdout.write('1\n%begin 123 3 0\n');
    await tick();
    stdout.write('%end 123 3 0\n%layout-cha');
    stdout.write('nge ' + 'x'.repeat(100_000));
    stdout.write('%exit\n%begin 123 4 1\n%end 123 4 1\n');
    await expect(probe).resolves.toBe(true);
    stdout.write('%message ' + 'y'.repeat(100_000) + '\n%sessions-changed\n');
    const next = service.ttySessionExists(target, lifetime.signal);
    stdout.write('%begin 123 5 1\n%error 123 5 1\n');
    await expect(next).resolves.toBe(true);
    expect(child.commands.slice(1)).toEqual([
      'has-session -t =tty_A-1\n',
      'has-session -t =tty_A-1\n',
    ]);
    expect(executor.calls.map((call) => call.argv)).toEqual([
      ['tmux', 'has-session', '-t', '=tty_A-1'],
    ]);
  });

  it.each(['ignore-size,not-no-output', 'no-output,ignore-size-extra', '', 'unknown flag -f'])(
    'remembers unsupported attach capabilities (%s) and uses the one-shot path',
    async (response) => {
      const probe = service.ttySessionExists(target, lifetime.signal);
      const child = children[0];
      if (response.startsWith('unknown')) {
        await child.reply(response + '\n', 0, 'error');
      } else {
        await child.reply('', 0);
        await child.reply(response + '\n');
      }
      await expect(probe).resolves.toBe(true);
      await jest.advanceTimersByTimeAsync(60_000);
      await service.ttySessionExists(target, lifetime.signal);
      await service.sendControl(target, ['C-c'], lifetime.signal);
      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(children).toHaveLength(1);
      expect(executor.calls.map((call) => call.argv)).toEqual([
        ['tmux', 'has-session', '-t', '=tty_A-1'],
        ['tmux', 'has-session', '-t', '=tty_A-1'],
        ['tmux', 'send-keys', '-t', '=tty_A-1:', 'C-c'],
      ]);
    },
  );

  it('bounds cold setup and permits retries after a lifetime-local cooldown', async () => {
    const probe = service.ttySessionExists(target, lifetime.signal);
    const child = children[0];
    await jest.advanceTimersByTimeAsync(4_999);
    await child.reply('', 0);
    expect(child.kill).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await expect(probe).resolves.toBe(true);
    await service.ttySessionExists(target, lifetime.signal);
    expect(children).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(5_000);
    const retry = service.ttySessionExists(target, lifetime.signal);
    await children[1].reply("can't find session\n", 0, 'error');
    await retry;
    lifetime.abort();
    lifetime = new AbortController();
    await connect();
    expect(children).toHaveLength(3);
  });

  it.each(['other:name', 'unsafe\nname', 'with.dot', ''])(
    'keeps %j out of control commands',
    async (name) => {
      await service.ttySessionExists({ name }, lifetime.signal);
      expect(children).toHaveLength(0);
      expect(executor.calls[0].argv).toEqual(['tmux', 'has-session', '-t', '=' + name]);
    },
  );

  it('refuses NUL and non-mapped keys before dispatch and never sends an empty line', async () => {
    const child = await connect();
    await expect(
      service.sendLiteralText(target, 'prefix\0suffix', lifetime.signal),
    ).rejects.toThrow('Invalid TTY input');
    await expect(
      service.sendControl(target, ['Enter\nlist-sessions'], lifetime.signal),
    ).rejects.toThrow('Invalid TTY control key');
    await service.sendLiteralText(target, '', lifetime.signal);
    expect(child.commands).toHaveLength(2);
    expect(executor.calls).toEqual([]);
  });

  it.each([
    '%exit detached\n',
    '%output %1 secret\n',
    '%extended-output %1 0 : secret\n',
    '%begin bad\n',
    '%begin 123 1 1\n%begin 123 2 1\n',
    '%begin 123 4 1\n%end 124 4 1\n',
    '%begin 123 4 1\n%end 123 5 1\n',
    '%begin 123 4 1\n%error 123 4 0\n',
    '%end 123 4 1\n',
    'unexpected\n',
    'x'.repeat(1025),
  ])('retires a corrupt idle connection (case %#)', async (line) => {
    const child = await connect();
    child.stdout.write(line);
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.stdout.destroyed).toBe(true);
    expect(child.stdin.destroyed).toBe(true);
    expect(getEventListeners(lifetime.signal, 'abort')).toHaveLength(0);
    await service.sendLiteralText(target, 'z', lifetime.signal);
    expect(executor.calls[0].argv).toEqual([
      'tmux',
      'send-keys',
      '-t',
      '=tty_A-1:',
      '-l',
      '--',
      'z',
    ]);
  });

  it.each(['timeout', 'error', 'exit', 'stdout', 'stdin', 'throw', 'backpressure'])(
    'does not replay a dispatched key on %s and lets the next key proceed',
    async (failure) => {
      const child = await connect();
      const error = new Error('private command');
      if (failure === 'throw')
        jest.spyOn(child.stdin, 'write').mockImplementationOnce(() => {
          throw error;
        });
      if (failure === 'backpressure') jest.spyOn(child.stdin, 'write').mockReturnValueOnce(false);
      const write = service.sendLiteralText(target, 'private', lifetime.signal);
      const failed = expect(write).rejects.toThrow(/^TTY key delivery was not confirmed$/);
      await tick();
      if (failure === 'timeout' || failure === 'backpressure') {
        await jest.advanceTimersByTimeAsync(5000);
      } else if (failure === 'error') {
        await child.reply('private command\n', 1, 'error');
      } else if (failure === 'exit') {
        child.emit('exit', 1);
      } else if (failure === 'stdout' || failure === 'stdin') {
        child[failure].emit('error', error);
      }
      await failed;
      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(executor.calls).toEqual([]);
      if (failure === 'timeout') expect(child.commands).toHaveLength(3);
      await service.sendControl(target, ['Tab'], lifetime.signal);
      expect(executor.calls.map((call) => call.argv)).toEqual([
        ['tmux', 'send-keys', '-t', '=tty_A-1:', 'Tab'],
      ]);
    },
  );

  it('bounds cooldown send-keys without replaying the interrupted key', async () => {
    const child = await connect();
    child.emit('exit', 1);
    let commandSignal: AbortSignal | undefined;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = executor.run.bind(executor);
    const calls = jest.spyOn(executor, 'run').mockImplementationOnce(async (options) => {
      commandSignal = options.signal;
      await pending;
      return run(options);
    });
    const key = service.sendControl(target, ['Enter'], lifetime.signal);
    const outcome = key.then(
      () => null,
      (error: unknown) => error,
    );
    await tick();
    await jest.advanceTimersByTimeAsync(5000);
    release();
    expect(await outcome).toBeInstanceOf(Error);
    expect(commandSignal?.aborted).toBe(true);
    expect(calls).toHaveBeenCalledTimes(1);
    expect(calls.mock.calls[0][0].argv[1]).toBe('send-keys');
    await connect();
  });

  it('only closes idle clients between operations', async () => {
    const child = await connect();
    await jest.advanceTimersByTimeAsync(59_999);
    const probe = service.ttySessionExists(target, lifetime.signal);
    await jest.advanceTimersByTimeAsync(1);
    expect(child.kill).not.toHaveBeenCalled();
    await child.reply();
    await probe;
    await jest.advanceTimersByTimeAsync(60_000);
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(getEventListeners(lifetime.signal, 'abort')).toHaveLength(0);
    await connect();
    expect(children).toHaveLength(2);
  });

  it('cancels a probe on disposal and isolates late events from a replacement with the same name', async () => {
    const old = await connect();
    const probe = service.ttySessionExists(target, lifetime.signal);
    lifetime.abort();
    await expect(probe).rejects.toMatchObject({ name: 'AbortError' });
    expect(old.kill).toHaveBeenCalledTimes(1);
    expect(getEventListeners(lifetime.signal, 'abort')).toHaveLength(0);
    lifetime = new AbortController();
    const current = await connect();
    const write = service.sendControl(target, ['Escape'], lifetime.signal);
    await tick();
    old.emit('exit', 0);
    old.stdout.emit('data', Buffer.from('%exit\n'));
    old.stdin.emit('error', new Error('EPIPE'));
    await current.reply();
    await write;
    expect(current.commands.at(-1)).toEqual('send-keys -t =tty_A-1: Escape\n');
    expect(current.kill).not.toHaveBeenCalled();
    expect(executor.calls).toEqual([]);
  });

  it.each(['text', 'Enter'] as const)(
    'drains an in-flight %s reply without confirming or transitioning the draft after shutdown',
    async (kind) => {
      const child = await connect();
      const state = moduleRef.get(HumanPromptStateService);
      const prompt = moduleRef.get(HumanPromptInputService);
      const session = {
        sessionId: 'tty',
        tmuxSessionName: target.name,
        signalInput: () => state.recordExecutedInput(target.name),
      };
      const { signal } = lifetime;
      const confirm = jest.spyOn(state, 'confirmPromptTextWritten');
      const transition = jest.spyOn(state, 'transitionToAwaiting');
      const pending =
        kind === 'text'
          ? prompt.run(session, { kind: 'text', signal }, () =>
              service.sendLiteralText(target, 'x', signal),
            )
          : prompt.run(
              session,
              {
                kind: 'control',
                tmuxKey: 'Enter',
                expectedGeneration: state.recordPromptText(target.name).generation,
                signal,
              },
              () => service.sendControl(target, ['Enter'], signal),
            );
      const outcome = pending.then(
        () => null,
        (error: unknown) => error,
      );
      await tick();
      expect(child.commands).toHaveLength(3);
      const shutdown = service.beforeApplicationShutdown();
      await jest.advanceTimersByTimeAsync(4999);
      expect(child.kill).not.toHaveBeenCalled();
      await child.reply();
      await shutdown;
      expect(await outcome).toBeInstanceOf(TerminalIOClosingError);
      expect(confirm).not.toHaveBeenCalled();
      expect(transition).not.toHaveBeenCalled();
      expect(child.commands).toHaveLength(3);
      expect(executor.calls).toEqual([]);
    },
  );

  it('cancels queued TTY work before taking the continuation and closes probes after draining', async () => {
    const child = await connect();
    const first = service.sendLiteralText(target, 'x', lifetime.signal);
    const outcome = first.then(
      () => null,
      (error: unknown) => error,
    );
    await tick();
    const state = moduleRef.get(HumanPromptStateService);
    const continuation = state.rememberPaneContinuation(target.name);
    const queued: unknown[] = [];
    for (const key of [
      service.sendControl(target, ['Enter'], lifetime.signal),
      service.sendLiteralText(target, 'y', lifetime.signal),
    ]) {
      void key.catch((error: unknown) => queued.push(error));
    }
    const otherLifetime = new AbortController();
    const probe = service.ttySessionExists({ name: 'other' }, otherLifetime.signal);
    const cancelled = expect(probe).rejects.toBeInstanceOf(TerminalIOClosingError);
    const shutdown = service.beforeApplicationShutdown();
    await expect(
      service.ttySessionExists({ name: 'third' }, new AbortController().signal),
    ).rejects.toBeInstanceOf(TerminalIOClosingError);
    await tick();
    expect(children).toHaveLength(2);
    expect(children[1].kill).not.toHaveBeenCalled();
    const queuedResult = [...queued];
    const remaining = state.takePaneContinuation(target.name);
    await jest.advanceTimersByTimeAsync(5000);
    await Promise.all([shutdown, cancelled]);
    expect(remaining).toBe(continuation);
    expect(queuedResult).toEqual([
      expect.any(TerminalIOClosingError),
      expect.any(TerminalIOClosingError),
    ]);
    expect(await outcome).toBeInstanceOf(TerminalIOClosingError);
    expect(child.commands).toHaveLength(3);
    for (const process of children) expect(process.kill).toHaveBeenCalledTimes(1);
    expect(executor.calls).toEqual([]);
    expect(getEventListeners(otherLifetime.signal, 'abort')).toHaveLength(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('reserves the pending reply for its writer despite overlapping probes and unrelated blocks', async () => {
    const child = await connect();
    child.stdout.write('%begin 123 4 1\n');
    const write = service.sendControl(target, ['Enter'], lifetime.signal);
    await tick();
    child.stdout.write('%end 123 4 1\n%begin 123 5 0\n%end 123 5 0\n');
    await tick();
    executor.enqueueResponse({ type: 'failure' });
    await expect(service.ttySessionExists(target, lifetime.signal)).rejects.toThrow(
      'TTY session check failed',
    );
    expect(child.commands).toHaveLength(3);
    child.stdout.write('%begin 123 6 1\n%error 123 6 1\n');
    await expect(write).rejects.toThrow('TTY key delivery was not confirmed');
  });

  // In argv, tmux reads a final ";" as a separator and a final "\;" as ";".
  it.each([
    ['x;y', 'x;y'],
    [';', '\\;'],
    ['b;', 'b\\;'],
    ['x\\;', 'x\\\\;'],
  ])(
    'uses the exact one-shot literal command for %j when stdin cannot start a write',
    async (text, arg) => {
      const child = await connect();
      child.stdin.end();
      await service.sendLiteralText(target, text, lifetime.signal);
      expect(child.commands).toHaveLength(2);
      expect(executor.calls.map((call) => call.argv)).toEqual([
        ['tmux', 'send-keys', '-t', '=tty_A-1:', '-l', '--', arg],
      ]);
    },
  );
});
