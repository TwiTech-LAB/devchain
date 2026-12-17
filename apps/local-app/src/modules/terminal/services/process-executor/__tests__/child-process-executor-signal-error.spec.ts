import { EventEmitter, getEventListeners } from 'events';
import { PassThrough } from 'stream';
import { ChildProcess, spawn } from 'child_process';
import { ChildProcessExecutor } from '../child-process-executor';
import type { ExecutorResult } from '../process-executor.port';

jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  spawn: jest.fn(),
}));

const TIMEOUT_MS = 50;
const GRACE_MS = 100;

class ShortGraceExecutor extends ChildProcessExecutor {
  protected readonly killGraceMs = GRACE_MS;
}

/**
 * A child whose `kill` fails like Node's on EPERM: it emits `error` synchronously and returns
 * false. Like Node, it emits `close` after `exit` once both output streams are closed.
 */
class StubChild extends EventEmitter {
  readonly stdin = null;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly kill = jest.fn((_signal?: NodeJS.Signals) => {
    this.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM' }));
    return false;
  });

  exit(code: number): void {
    this.exitCode = code;
    this.emit('exit', code, null);
    let open = 2;
    for (const stream of [this.stdout, this.stderr]) {
      const closed = () => {
        open -= 1;
        if (open === 0) this.emit('close', code, null);
      };
      if (stream.destroyed) closed();
      else stream.once('close', closed);
    }
  }
}

describe('ChildProcessExecutor process errors', () => {
  const executor = new ShortGraceExecutor();
  let child: StubChild;

  beforeEach(() => {
    // Stream `close` events run on nextTick, so only the timers are fake.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    child = new StubChild();
    jest.mocked(spawn).mockReturnValue(child as never);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  /** Starts a run and records when it settles. */
  function start(timeout = TIMEOUT_MS) {
    const outcome: { result?: ExecutorResult } = {};
    void executor
      .run({ argv: ['agy', '--version'], mode: 'pipe', timeout })
      .then((result) => (outcome.result = result));
    return outcome;
  }

  /** Lets pending stream events and promise callbacks run. */
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  const timedOutResult = expect.objectContaining({
    success: false,
    exitCode: null,
    timedOut: true,
  });
  const streamsDestroyed = () => child.stdout.destroyed && child.stderr.destroyed;

  it('keeps the timeout result and settles at the grace end when SIGTERM and SIGKILL fail', async () => {
    const run = start();
    child.stdout.write('partial');

    await jest.advanceTimersByTimeAsync(TIMEOUT_MS);
    await flush();
    expect(child.kill.mock.calls).toEqual([['SIGTERM']]);
    expect(run.result).toBeUndefined();

    await jest.advanceTimersByTimeAsync(GRACE_MS - 1);
    await flush();
    expect(run.result).toBeUndefined();
    expect(streamsDestroyed()).toBe(false);

    await jest.advanceTimersByTimeAsync(1);
    await flush();
    expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    expect(run.result).toEqual(timedOutResult);
    expect(run.result?.stdout).toBe('partial');
    expect(streamsDestroyed()).toBe(true);
  });

  it('keeps the timeout result when SIGTERM fails and the child exits before the grace end', async () => {
    const run = start();

    await jest.advanceTimersByTimeAsync(TIMEOUT_MS);
    child.exit(0);
    await flush();

    expect(run.result).toEqual(timedOutResult);
    expect(streamsDestroyed()).toBe(true);
    await jest.advanceTimersByTimeAsync(GRACE_MS);
    expect(child.kill.mock.calls).toEqual([['SIGTERM']]);
  });

  it('returns the same failure when spawn throws synchronously', async () => {
    jest.mocked(spawn).mockImplementationOnce(() => {
      throw new Error('spawn failed');
    });
    await expect(executor.run({ argv: ['tmux', 'has-session'], mode: 'pipe' })).resolves.toEqual({
      success: false,
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      truncated: false,
    });
  });

  // Node can return a child with no PID or streams, then report EMFILE on the next tick.
  it.each(['all', 'stdin', 'stdout', 'stderr'])(
    'settles a failed start without %s pipes',
    async (missing) => {
      const failed = new ChildProcess();
      const pipes = {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      };
      for (const [name, stream] of Object.entries(pipes)) {
        if (missing !== 'all' && missing !== name) Object.assign(failed, { [name]: stream });
      }
      jest.mocked(spawn).mockReturnValueOnce(failed);
      const { signal } = new AbortController();
      const result = executor.run({
        argv: ['tmux', 'load-buffer', '-'],
        mode: 'pipe',
        input: 'test',
        signal,
        timeout: TIMEOUT_MS,
      });
      const check = expect(result).resolves.toEqual({
        success: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        truncated: false,
      });
      try {
        failed.emit('error', new Error('spawn tmux EMFILE'));
        failed.emit('close', -24);
      } finally {
        await check;
      }
      expect(failed.listenerCount('error')).toBe(0);
      expect(failed.listenerCount('close')).toBe(0);
      expect(getEventListeners(signal, 'abort')).toHaveLength(0);
      expect(jest.getTimerCount()).toBe(0);
      for (const pipe of [failed.stdin, failed.stdout, failed.stderr])
        if (pipe) expect(pipe.destroyed).toBe(true);
    },
  );

  it('settles a spawn error before the timeout as a failure that did not time out', async () => {
    const run = start();

    child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
    await flush();

    expect(run.result).toEqual(
      expect.objectContaining({ success: false, exitCode: null, timedOut: false }),
    );
    await jest.advanceTimersByTimeAsync(TIMEOUT_MS + GRACE_MS);
    expect(child.kill).not.toHaveBeenCalled();
  });
});
