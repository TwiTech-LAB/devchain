jest.mock('node-pty', () => ({
  spawn: jest.fn(),
}));

import { PtyService } from './pty.service';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ptyMod = require('node-pty') as { spawn: jest.Mock };

import {
  FakeProcessExecutor,
  UNCLEAR_TMUX_REPLIES,
} from './process-executor/fake-process-executor';
import type { TerminalActivityService } from './terminal-activity.service';
import type { SettingsService } from '../../settings/services/settings.service';
import type { SessionTerminalRuntimeService } from '../../session-terminal-runtime/session-terminal-runtime.service';

const makePtyProcess = () => ({
  onData: jest.fn().mockImplementation(() => {}),
  onExit: jest.fn().mockImplementation(() => {}),
  resize: jest.fn(),
  write: jest.fn(),
  kill: jest.fn(),
});

const createService = (opts?: {
  usesAlternateScreen?: boolean;
  registerOutputHandler?: boolean;
}) => {
  const outputHandler = jest.fn();

  const terminalActivity = {
    watchSession: jest.fn(),
    updateSuppression: jest.fn(),
    clearSession: jest.fn(),
  } as unknown as TerminalActivityService;

  const settingsService = {
    getSetting: jest.fn().mockReturnValue(undefined),
  } as unknown as SettingsService;

  const sessionTerminalRuntime = {
    getDescriptor: jest.fn().mockImplementation((sessionId: string) => ({
      sessionId,
      tmuxSessionName: `tmux_${sessionId}`,
      usesAlternateScreen: opts?.usesAlternateScreen ?? false,
    })),
  } as unknown as SessionTerminalRuntimeService;

  const mockMetricsService = {
    registerCacheStatsProvider: jest.fn(),
    registerStatsProvider: jest.fn(),
  } as never;

  const executor = new FakeProcessExecutor();
  const service = new PtyService(
    terminalActivity,
    settingsService,
    sessionTerminalRuntime,
    mockMetricsService,
    executor,
  );
  if (opts?.registerOutputHandler !== false) {
    service.setOutputHandler(outputHandler);
  }

  return { service, outputHandler, terminalActivity, sessionTerminalRuntime, executor };
};

// tmux counts bytes that it queued; the PTY gives them in chunks. Only the arithmetic between both is
// tested here. The external redraw test proves it with a real tmux.
describe('PtyService.findCaptureSequence', () => {
  const PID = 4242;
  const at = (written: number, discarded = 0, pid = PID) =>
    new Map([[pid, { written, discarded }]]);
  let service: PtyService;
  let receive: (data: string) => void;
  const now = () => ({ ...service.getReceivedOutput('s1'), sequence });
  let sequence: number;

  beforeEach(async () => {
    sequence = 0;
    const process = Object.assign(makePtyProcess(), { pid: PID });
    ptyMod.spawn.mockReturnValue(process);
    const created = createService();
    service = created.service;
    created.outputHandler.mockImplementation(() => (sequence += 1));
    await service.startStreaming('s1', 'tmux-s1');
    receive = process.onData.mock.calls[0][0];
    receive('12345');
  });

  it('counts the bytes that tmux sent, before any change of the text', () => {
    receive('я\n\x1b[?1049h');
    expect(service.getReceivedOutput('s1')).toEqual({ bytes: 5 + 3 + 8, pid: PID });
    expect(service.getReceivedOutput('other')).toEqual({ bytes: 0, pid: undefined });
  });

  it.each([
    ['the start', 5, 1],
    ['the end of a later chunk', 8, 2],
    ['the end of the last chunk', 12, 3],
    ['inside a chunk', 9, 'not_clear'],
    ['behind all chunks', 13, 'not_clear'],
  ])('finds the place at %s', (_place, written, expected) => {
    const start = now();
    receive('abc');
    receive('defg');
    expect(service.findCaptureSequence('s1', at(written), start)).toBe(expected);
  });

  it.each([
    ['no counters', new Map()],
    ['only a client of another process', at(8, 0, 7)],
  ])('gives the start with %s', (_case, clients) => {
    const start = now();
    receive('abc');
    expect(service.findCaptureSequence('s1', clients, start)).toBe(1);
  });

  it('reads the counter of its own client when a second one is attached', () => {
    const start = now();
    receive('abc');
    receive('d');
    const clients = new Map([...at(9, 3, 7), ...at(8)]);
    expect(service.findCaptureSequence('s1', clients, start)).toBe(2);
  });

  it('does not know the place after a drop until a call without output', () => {
    let start = now();
    receive('abc');
    // tmux dropped 100 bytes of its queue, but still counts them.
    expect(service.findCaptureSequence('s1', at(108, 100), start)).toBe('unknown');
    const quiet = now();
    expect(service.findCaptureSequence('s1', at(108, 100), quiet)).toBe(2);
    // The first capture can be looked up again now.
    expect(service.findCaptureSequence('s1', at(108, 100), start)).toBe(2);
    start = now();
    receive('de');
    expect(service.findCaptureSequence('s1', at(110, 100), start)).toBe(3);
  });

  it('keeps the last 100 chunks', () => {
    const start = now();
    for (let i = 0; i < 101; i += 1) receive('x');
    expect(service.findCaptureSequence('s1', at(6), start)).toBe('not_clear');
    expect(service.findCaptureSequence('s1', at(7), start)).toBe(3);
  });

  it('does not take the counters from before a drop as a new drop', () => {
    const start = now();
    receive('abc');
    expect(service.findCaptureSequence('s1', at(108, 100), now())).toBe(2);
    expect(service.findCaptureSequence('s1', at(6), start)).toBe('not_clear');
    expect(service.findCaptureSequence('s1', at(108, 100), start)).toBe(2);
  });

  it('corrects its count after invalid UTF-8 at the next call without output', () => {
    let start = now();
    // tmux sent one byte, and Node counts three.
    receive('\uFFFD');
    expect(service.findCaptureSequence('s1', at(6), start)).toBe('not_clear');
    expect(service.findCaptureSequence('s1', at(6), now())).toBe(2);
    start = now();
    receive('ab');
    receive('c');
    expect(service.findCaptureSequence('s1', at(8), start)).toBe(3);
  });

  it('gives no place, and learns nothing, when another PTY attached during the call', async () => {
    const beforeAttach = { bytes: 0, sequence, pid: undefined };
    const oldStart = now();
    await service.stopStreaming('s1');
    const process = Object.assign(makePtyProcess(), { pid: 5151 });
    ptyMod.spawn.mockReturnValue(process);
    await service.startStreaming('s1', 'tmux-s1');
    // tmux already sent 7 bytes to the new client, and none of them is here yet.
    for (const start of [beforeAttach, oldStart])
      expect(service.findCaptureSequence('s1', at(7, 0, 5151), start)).toBe('not_clear');

    const start = now();
    expect(start).toMatchObject({ bytes: 0, pid: 5151 });
    process.onData.mock.calls[0][0]('1234567');
    expect(service.findCaptureSequence('s1', at(7, 0, 5151), start)).toBe(2);
  });
});

const makePtyProcessWithDims = (cols: number, rows: number) => {
  const process = Object.assign(makePtyProcess(), { cols, rows });
  process.resize.mockImplementation((nextCols: number, nextRows: number) => {
    process.cols = nextCols;
    process.rows = nextRows;
  });
  return process;
};

describe('PtyService.startStreaming', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    ptyMod.spawn.mockReturnValue(makePtyProcess());
  });

  it('spawns PTY with client dimensions when provided', async () => {
    const { service } = createService();

    await service.startStreaming('sid-spawn', 'tmux-spawn', { cols: 120, rows: 40 });

    expect(ptyMod.spawn).toHaveBeenCalledWith(
      'tmux',
      ['attach-session', '-t', '=tmux-spawn'],
      expect.objectContaining({ cols: 120, rows: 40 }),
    );
  });

  it('rejects missing output configuration before spawning a PTY', async () => {
    const { service } = createService({ registerOutputHandler: false });

    await expect(service.startStreaming('sid-unconfigured', 'tmux-unconfigured')).rejects.toThrow(
      'PTY output handler is not registered',
    );
    expect(ptyMod.spawn).not.toHaveBeenCalled();
  });

  it('rejects a second output handler registration', () => {
    const { service } = createService();

    expect(() => service.setOutputHandler(jest.fn())).toThrow(
      'PTY output handler is already registered',
    );
  });

  it('delivers processed frames synchronously and in source order', async () => {
    const { service, outputHandler } = createService();
    const observed: string[] = [];
    outputHandler.mockImplementation((_sessionId: string, data: string) => {
      observed.push(`handler:${data}`);
    });
    await service.startStreaming('sid-order', 'tmux-order');

    const ptyProc = ptyMod.spawn.mock.results[0].value;
    const onData = ptyProc.onData.mock.calls[0][0] as (data: string) => void;
    onData('first');
    observed.push('after:first');
    onData('second');
    observed.push('after:second');

    expect(observed).toEqual(['handler:first', 'after:first', 'handler:second', 'after:second']);
  });

  it('passes a line feed without a carriage return on unchanged', async () => {
    const { service, outputHandler } = createService();
    await service.startStreaming('sid-lf', 'tmux-lf');

    ptyMod.spawn.mock.results[0].value.onData.mock.calls[0][0]('\x1b[5;9Hab\ncd\r\nef');

    expect(outputHandler).toHaveBeenCalledWith('sid-lf', '\x1b[5;9Hab\ncd\r\nef');
  });

  it.each([
    { options: undefined, expected: { cols: 80, rows: 24 } },
    { options: { cols: 0, rows: 40 }, expected: { cols: 80, rows: 40 } },
    { options: { cols: 120, rows: 0 }, expected: { cols: 120, rows: 24 } },
  ])('defaults PTY dimensions for $options', async ({ options, expected }) => {
    const { service } = createService();
    await service.startStreaming('dims-session', 'tmux-dims', options);
    expect(ptyMod.spawn).toHaveBeenCalledWith(
      'tmux',
      expect.any(Array),
      expect.objectContaining(expected),
    );
  });

  it('ignores data and exit from a stopped PTY after the session streams again', async () => {
    const stopped = makePtyProcess();
    const current = makePtyProcess();
    ptyMod.spawn.mockReturnValueOnce(stopped).mockReturnValueOnce(current);
    const { service, outputHandler, terminalActivity } = createService();

    await service.startStreaming('sid-restart', 'tmux-restart');
    service.stopStreaming('sid-restart');
    await service.startStreaming('sid-restart', 'tmux-restart');
    (terminalActivity.clearSession as jest.Mock).mockClear();

    (stopped.onData.mock.calls[0][0] as (data: string) => void)('late');
    (stopped.onExit.mock.calls[0][0] as (event: { exitCode: number }) => void)({ exitCode: 0 });

    expect(outputHandler).not.toHaveBeenCalled();
    expect(terminalActivity.clearSession).not.toHaveBeenCalled();
    expect(service.isStreaming('sid-restart')).toBe(true);

    (current.onData.mock.calls[0][0] as (data: string) => void)('fresh');
    expect(outputHandler).toHaveBeenCalledWith('sid-restart', 'fresh');
  });

  it('reports the end of a PTY that was not stopped, after the stream is free again', async () => {
    const { service } = createService();
    const ended: Array<[string, boolean]> = [];
    service.setExitHandler((id) => ended.push([id, service.isStreaming(id)]));

    await service.startStreaming('sid-exit', 'tmux-exit');
    ptyMod.spawn.mock.results[0].value.onExit.mock.calls[0][0]({ exitCode: 0 });

    expect(ended).toEqual([['sid-exit', false]]);
  });

  it('does not report the end of a stopped or replaced PTY', async () => {
    const stopped = makePtyProcess();
    ptyMod.spawn.mockReturnValueOnce(stopped);
    const { service } = createService();
    const exitHandler = jest.fn();
    service.setExitHandler(exitHandler);
    const endStopped = () => stopped.onExit.mock.calls[0][0]({ exitCode: 0 });

    await service.startStreaming('sid-exit', 'tmux-exit');
    service.stopStreaming('sid-exit');
    endStopped();
    await service.startStreaming('sid-exit', 'tmux-exit');
    endStopped();

    expect(exitHandler).not.toHaveBeenCalled();
  });

  it('is idempotent — second call for same sessionId is a no-op', async () => {
    const { service } = createService();

    await service.startStreaming('sid-idem', 'tmux-idem', { cols: 100, rows: 30 });
    await service.startStreaming('sid-idem', 'tmux-idem', { cols: 200, rows: 50 });

    expect(ptyMod.spawn).toHaveBeenCalledTimes(1);
  });

  it('resolves the alternate-screen policy once per stream', async () => {
    const { service, sessionTerminalRuntime } = createService({
      usesAlternateScreen: true,
    });

    await service.startStreaming('sid-policy', 'tmux-policy');

    expect(sessionTerminalRuntime.getDescriptor).toHaveBeenCalledTimes(1);
    expect(sessionTerminalRuntime.getDescriptor).toHaveBeenCalledWith('sid-policy');
  });
});

describe('PtyService tmux option before the attach', () => {
  const option = ['terminal-overrides[900]', 'xterm-256color:indn@'];

  beforeEach(() => {
    jest.clearAllMocks();
    ptyMod.spawn.mockImplementation(() => makePtyProcess());
  });

  it('sets the option in its own call before each attach', async () => {
    const { service, executor } = createService();
    const attachedAfter: number[] = [];
    ptyMod.spawn.mockImplementation(() => {
      attachedAfter.push(executor.calls.length);
      return makePtyProcess();
    });

    await service.startStreaming('s1', 'tmux_1');
    service.stopStreaming('s1');
    await service.startStreaming('s1', 'tmux_1');

    expect(executor.calls.map(({ argv }) => argv)).toEqual([
      ['tmux', 'set-option', '-s', ...option],
      ['tmux', 'set-option', '-s', ...option],
    ]);
    expect(attachedAfter).toEqual([1, 2]);
  });

  it.each([
    ...UNCLEAR_TMUX_REPLIES,
    ['a refused option', { type: 'failure', stderr: 'invalid option: terminal-overrides[900]' }],
  ] as typeof UNCLEAR_TMUX_REPLIES)('attaches as before after %s', async (_case, reply) => {
    const { service, executor } = createService();
    executor.enqueueResponse(reply);

    await service.startStreaming('s1', 'tmux_1', { cols: 100, rows: 30 });

    expect(ptyMod.spawn.mock.calls).toEqual([
      ['tmux', ['attach-session', '-t', '=tmux_1'], expect.objectContaining({ cols: 100 })],
    ]);
    expect(service.isStreaming('s1')).toBe(true);
  });

  /** Holds each option call open until the test releases it. */
  function holdOption() {
    const setup = createService();
    const releases: Array<() => void> = [];
    const run = setup.executor.run.bind(setup.executor);
    jest.spyOn(setup.executor, 'run').mockImplementation(async (options) => {
      await new Promise<void>((resolve) => releases.push(resolve));
      return run(options);
    });
    return { ...setup, releases };
  }

  it('attaches once for two starts at the same time', async () => {
    const { service, releases } = holdOption();
    const first = service.startStreaming('s1', 'tmux_1', { cols: 100, rows: 30 });
    const second = service.startStreaming('s1', 'tmux_1', { cols: 200, rows: 50 });
    expect(service.isStreaming('s1')).toBe(true);
    expect(service.getDimensions('s1')).toBeUndefined();

    releases.forEach((release) => release());
    await Promise.all([first, second]);

    expect(releases).toHaveLength(1);
    expect(ptyMod.spawn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a stop', (service: PtyService) => service.stopStreaming('s1')],
    ['a shutdown', (service: PtyService) => service.onModuleDestroy()],
  ])('does not attach after %s during the wait', async (_case, end) => {
    const { service, releases, terminalActivity } = holdOption();
    const start = service.startStreaming('s1', 'tmux_1');

    end(service);
    expect(service.isStreaming('s1')).toBe(false);
    releases[0]();
    await start;

    expect(ptyMod.spawn).not.toHaveBeenCalled();
    expect(terminalActivity.watchSession).not.toHaveBeenCalled();
  });

  it('attaches only the new start after a stop and a restart during the wait', async () => {
    const { service, releases } = holdOption();
    const stopped = service.startStreaming('s1', 'tmux_old');
    service.stopStreaming('s1');
    const restarted = service.startStreaming('s1', 'tmux_new');

    releases[0]();
    await stopped;
    expect(ptyMod.spawn).not.toHaveBeenCalled();
    releases[1]();
    await restarted;

    expect(ptyMod.spawn.mock.calls.map(([, argv]) => argv.at(-1))).toEqual(['=tmux_new']);
    expect(service.isStreaming('s1')).toBe(true);
  });

  it('reports a failed attach to each caller and can start again', async () => {
    const { service } = createService();
    ptyMod.spawn.mockImplementationOnce(() => {
      throw new Error('spawn failed');
    });

    const starts = [service.startStreaming('s1', 'tmux_1'), service.startStreaming('s1', 'tmux_1')];
    const results = await Promise.allSettled(starts);
    expect(results.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
    expect(service.isStreaming('s1')).toBe(false);

    await service.startStreaming('s1', 'tmux_1');
    expect(service.isStreaming('s1')).toBe(true);
  });
});

describe('PtyService alt-screen strip gate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    ptyMod.spawn.mockReturnValue(makePtyProcess());
  });

  // A combined alt-screen + mouse-tracking enable, exactly what a full-screen TUI emits.
  const COMBINED_DECSET = '\x1b[?1049;1000h';

  it('skips the strip for TUI providers — preserves combined ?1049;1000h (mouse-tracking survives)', async () => {
    const { service, outputHandler } = createService({ usesAlternateScreen: true });
    await service.startStreaming('tui-sid', 'tmux-tui');

    const ptyProc = ptyMod.spawn.mock.results[0].value;
    const onData = ptyProc.onData.mock.calls[0][0] as (d: string) => void;
    onData(COMBINED_DECSET);

    expect(outputHandler).toHaveBeenCalledWith('tui-sid', COMBINED_DECSET);
  });

  it('strips the alt-screen DECSET for non-TUI providers (default — scrollback preserved)', async () => {
    const { service, outputHandler } = createService({ usesAlternateScreen: false });
    await service.startStreaming('cli-sid', 'tmux-cli');

    const ptyProc = ptyMod.spawn.mock.results[0].value;
    const onData = ptyProc.onData.mock.calls[0][0] as (d: string) => void;
    onData(COMBINED_DECSET);

    // The whole DECSET is removed when it contains an alt-screen code.
    expect(outputHandler).toHaveBeenCalledWith('cli-sid', '');
  });
});

// mouseTrackingMode survival — the user-reported symptom: wheel events scroll
// our scrollback instead of the OpenCode TUI because xterm's mouseTrackingMode
// stays 'none' when the `?1000h` (mouse-tracking enable) is lost.
//
// On BOTH restoration paths (seeded reconnect + no-seed reconnect) the TUI
// repaints via triggerRedraw and re-emits a combined `ESC[?1049;1000h`. The PTY
// strip gate is path-independent (one onData handler), so these tests lock the
// survival for both paths at the cheapest layer. The redraw gating itself is
// covered in terminal.gateway.spec.ts (Task 2); the client wheel-forwarding
// logic is covered in useXterm.spec.ts.
describe('PtyService — OpenCode mouseTrackingMode survival (user-reported symptom)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    ptyMod.spawn.mockReturnValue(makePtyProcess());
  });

  it('preserves a standalone ?1000h mouse enable for BOTH provider types (no alt-screen code to strip)', async () => {
    // ?1000h alone contains no 47/1047/1049, so the sanitizer leaves it intact
    // regardless of provider policy — defensive assertion that the strip only
    // fires on alt-screen codes.
    const tui = createService({ usesAlternateScreen: true });
    await tui.service.startStreaming('tui-standalone', 'tmux-tui-standalone');
    let ptyProc = ptyMod.spawn.mock.results[0].value;
    let onData = ptyProc.onData.mock.calls[0][0] as (d: string) => void;
    onData('\x1b[?1000h');
    expect(tui.outputHandler).toHaveBeenLastCalledWith('tui-standalone', '\x1b[?1000h');

    jest.clearAllMocks();
    const cli = createService({ usesAlternateScreen: false });
    await cli.service.startStreaming('cli-standalone', 'tmux-cli-standalone');
    ptyProc = ptyMod.spawn.mock.results[0].value;
    onData = ptyProc.onData.mock.calls[0][0] as (d: string) => void;
    onData('\x1b[?1000h');
    expect(cli.outputHandler).toHaveBeenLastCalledWith('cli-standalone', '\x1b[?1000h');
  });
});

describe('PtyService.triggerRedraw', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    ptyMod.spawn.mockReturnValue(makePtyProcess());
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('skips jiggle when pty dimensions are unavailable', async () => {
    const { service } = createService();
    // makePtyProcess() has no cols/rows — dimensions are undefined
    await service.startStreaming('no-dims', 'tmux-no-dims');

    const jigglePromise = service.triggerRedraw('no-dims');
    jest.runAllTimers();
    await jigglePromise;

    const pty = ptyMod.spawn.mock.results[0].value;
    expect(pty.resize).not.toHaveBeenCalled();
  });

  it('performs shrink-then-restore resize jiggle and updates activity suppression', async () => {
    const { service, terminalActivity } = createService();
    ptyMod.spawn.mockReturnValue(makePtyProcessWithDims(120, 40));

    await service.startStreaming('jiggle-sid', 'jiggle-tmux', { cols: 120, rows: 40 });

    const jigglePromise = service.triggerRedraw('jiggle-sid');

    const pty = ptyMod.spawn.mock.results[0].value;
    // First resize fires synchronously before the await
    expect(pty.resize).toHaveBeenCalledWith(120, 39);

    jest.runAllTimers();
    await jigglePromise;

    expect(pty.resize).toHaveBeenCalledWith(120, 40);
    expect(terminalActivity.updateSuppression).toHaveBeenCalled();
  });

  // The native boundary supplies current dimensions, so the service owns the redraw race.
  it.each(['resize', 'keep the shrunk size'] as const)(
    'preserves an owner decision to %s during the redraw wait',
    async (operation) => {
      const { service } = createService();
      const pty = makePtyProcessWithDims(120, 40);
      ptyMod.spawn.mockReturnValue(pty);
      await service.startStreaming('jiggle', 'tmux-jiggle');

      const redraw = service.triggerRedraw('jiggle');
      const dimensions = operation === 'resize' ? { cols: 89, rows: 28 } : { cols: 120, rows: 39 };
      if (operation === 'resize') service.resize('jiggle', dimensions.cols, dimensions.rows);
      else service.cancelRedraw('jiggle');

      await jest.advanceTimersByTimeAsync(50);
      await redraw;

      expect(service.getDimensions('jiggle')).toEqual(dimensions);
    },
  );

  it('keeps the native dimensions when a resize fails and reads the next successful size', async () => {
    const { service } = createService();
    const pty = makePtyProcessWithDims(80, 24);
    pty.resize.mockImplementationOnce(() => {
      throw new Error('native resize failed');
    });
    ptyMod.spawn.mockReturnValue(pty);
    await service.startStreaming('resize', 'tmux-resize');

    service.resize('resize', 120, 40);
    expect(service.getDimensions('resize')).toEqual({ cols: 80, rows: 24 });
    service.resize('resize', 120, 40);
    expect(service.getDimensions('resize')).toEqual({ cols: 120, rows: 40 });
  });

  it('does not throw when pty resize fails (non-fatal)', async () => {
    const { service } = createService();
    const ptyWithError = makePtyProcessWithDims(80, 24);
    (ptyWithError.resize as jest.Mock).mockImplementation(() => {
      throw new Error('SIGWINCH failed');
    });
    ptyMod.spawn.mockReturnValue(ptyWithError);

    await service.startStreaming('fail-sid', 'fail-tmux', { cols: 80, rows: 24 });

    await expect(service.triggerRedraw('fail-sid')).resolves.toBeUndefined();
  });
});
