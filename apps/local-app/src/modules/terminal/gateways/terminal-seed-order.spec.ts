jest.mock('node-pty', () => ({ spawn: jest.fn() }));

import { spawn } from 'node-pty';
import type { Socket } from 'socket.io';
import {
  createEnvelope,
  type FullHistoryPayload,
  type TerminalDataPayload,
  type TerminalSeedPayload,
  type WsEnvelope,
} from '../dtos/ws-envelope.dto';
import { FakeProcessExecutor } from '../services/process-executor/fake-process-executor';
import { PtyService } from '../services/pty.service';
import { TerminalSeedService } from '../services/terminal-seed.service';
import { TerminalSendSchedulerService } from '../services/terminal-send-scheduler.service';
import type { ScreenCapture } from '../services/terminal-io/types';
import { TerminalSessionRegistry } from '../services/terminal-session/terminal-session-registry';
import { TerminalStreamService } from '../services/terminal-stream.service';
import { TerminalGateway } from './terminal.gateway';

// The order of one lane is a contract between the gateway, the replay buffer, the seed service, the
// PTY service and the send scheduler, so all are real. Only tmux, its PTY and the socket are replaced.
describe('Terminal seed and live output order', () => {
  const sessionId = 's1';
  let registry: TerminalSessionRegistry;

  async function setup() {
    const metrics = { registerStatsProvider: () => undefined } as never;
    const settings = {
      getSetting: () => undefined,
      getScrollbackLines: () => 10_000,
      getTerminalSeedingMaxBytes: () => 1024 * 1024,
    } as never;
    const runtime = {
      getDescriptor: () => ({
        sessionId,
        tmuxSessionName: 'tmux_s1',
        usesAlternateScreen: false,
      }),
    } as never;
    let receive: (data: string) => void = () => undefined;
    const process = {
      ...{ pid: 4242, cols: 80, rows: 24 },
      onData: (listener: typeof receive) => (receive = listener),
      onExit: () => undefined,
      resize: () => undefined,
      kill: () => undefined,
    };
    jest.mocked(spawn).mockReturnValue(process as never);
    const activity = { watchSession: () => undefined, clearSession: () => undefined } as never;
    const executor = new FakeProcessExecutor();
    const pty = new PtyService(activity, settings, runtime, metrics, executor);
    /** Bytes that tmux counted for its client. */
    let written = 0;
    /** tmux queues output. The returned function gives it to the PTY. */
    const queue = (data: string) => {
      written += Buffer.byteLength(data);
      return () => receive(data);
    };
    const output = (data: string) => queue(data)();
    /** What tmux answers now: the picture, with the count of the output that it shows. */
    const picture = (text = 'captured\n'): ScreenCapture => ({
      output: text,
      cursor: { x: 0, y: 1 },
      clients: new Map([[process.pid, { written, discarded: 0 }]]),
    });
    const tmux = {
      checkSession: async () => 'alive',
      captureScreen: jest.fn(async (): Promise<ScreenCapture | null> => picture()),
      getClientOutputs: jest.fn(async () => picture().clients),
    };
    registry = new TerminalSessionRegistry();
    registry.create(sessionId, 'tmux_s1');
    const stream = new TerminalStreamService(metrics);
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
    const seeds = new TerminalSeedService(settings, registry, tmux as never, runtime, pty);
    const gateway = new TerminalGateway(
      stream,
      settings,
      pty,
      seeds,
      tmux as never,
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
    await pty.startStreaming(sessionId, 'tmux_s1', { cols: 80, rows: 24 });

    /** Each `setImmediate` completes one send of the lane. */
    async function settle() {
      for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    }
    /** Opens a view and gives what its browser received for this terminal, in order. */
    async function open(id: string) {
      const received: WsEnvelope[] = [];
      const client = {
        id,
        join: () => undefined,
        leave: () => undefined,
        conn: { close: () => undefined },
        emit: (_event: string, envelope: WsEnvelope) => {
          if (envelope.topic === `terminal/${sessionId}`) received.push(envelope);
        },
      } as unknown as Socket;
      gateway.handleConnection(client);
      await gateway.handleSubscribe(client, { sessionId, cols: 80, rows: 24 });
      await settle();
      const steps = received.map(({ type, payload }) => {
        const { data, chunk, recoveryEpoch } = payload as Record<string, unknown>;
        if (type === 'data') return `data ${data}`;
        if (type !== 'seed_ansi') return type;
        return `${recoveryEpoch === undefined ? 'seed' : 'recovery'} ${chunk}`;
      });
      return { client, received, steps };
    }

    /** Runs after tmux took the picture, before the first chunk. */
    const afterCapture = (action: () => void, text?: string) =>
      tmux.captureScreen.mockImplementationOnce(async () => {
        const result = picture(text);
        action();
        return result;
      });
    return { gateway, tmux, seeds, open, output, queue, picture, afterCapture, settle };
  }

  afterEach(() => {
    jest.restoreAllMocks();
    // Live output starts the idle timer of the session.
    registry.dispose(sessionId);
  });

  it('sends output that is newer than the capture again after the seed', async () => {
    const { open, output, afterCapture } = await setup();
    afterCapture(() => output('newer'));

    const { steps } = await open('view');

    expect(steps.slice(steps.indexOf('seed 0'))).toEqual(['seed 0', 'data newer']);
  });

  it('sends the newer output after the last chunk, and before later output', async () => {
    const { open, output, afterCapture } = await setup();
    afterCapture(
      () => {
        output('newer');
        // Runs after the seed is queued and while its chunks are still on their way.
        setImmediate(() => setImmediate(() => output('later')));
      },
      `${'x'.repeat(140 * 1024)}\n`,
    );

    const { steps } = await open('view');
    const text = steps.join(' ').replaceAll(' data later', 'later');

    expect(text.slice(text.indexOf('seed 0'))).toBe('seed 0 seed 1 seed 2 data newerlater');
  });

  it('does not send output again that the picture shows', async () => {
    const { tmux, open, output, queue, picture } = await setup();
    tmux.captureScreen.mockImplementation(async () => {
      output('in the picture');
      // tmux counted it, and it reaches the PTY after the answer.
      setImmediate(queue('also in the picture'));
      const result = picture();
      setImmediate(queue('newer'));
      return result;
    });

    const { steps } = await open('view');

    expect(steps).toEqual([
      ...['subscribed', 'data in the picture', 'data also in the picture', 'data newer'],
      ...['seed 0', 'data newer'],
    ]);
  });

  it('does not send output again that is older than the capture', async () => {
    const { open, output } = await setup();
    await open('first');
    output('older');

    const { steps } = await open('second');

    expect(steps).toEqual(['subscribed', 'seed 0']);
  });

  it('gives a recovery only the output that is newer than its picture', async () => {
    const { gateway, tmux, open, output, picture, settle } = await setup();
    const { client, received } = await open('view');
    tmux.captureScreen.mockImplementation(async () => {
      output('in the picture');
      const result = picture();
      output('newer');
      return result;
    });
    received.length = 0;

    await gateway.handleResyncRequest(client, { sessionId, reason: 'client_write_overflow' });
    await settle();
    expect(received.map(({ type }) => type)).toEqual(['seed_ansi']);
    const { sequenceEpoch, recoveryEpoch, capturedSequence } = received[0]
      .payload as TerminalSeedPayload;
    gateway.handleResyncComplete(client, {
      sessionId,
      sequenceEpoch,
      recoveryEpoch,
      capturedSequence,
    });
    await settle();

    expect(received.slice(1).map(({ payload }) => payload)).toEqual([
      expect.objectContaining({ data: 'newer' }),
    ]);
  });

  it('gives a loaded history the number of the last output that it shows', async () => {
    const { gateway, tmux, open, output, picture } = await setup();
    const { client, received } = await open('view');
    received.length = 0;
    tmux.captureScreen.mockImplementation(async () => {
      output('in the picture');
      const result = picture();
      output('newer');
      return result;
    });

    await gateway.handleRequestFullHistory(client, { sessionId, maxLines: 1000 });

    const last = received.at(-1)!;
    expect(last).toMatchObject({ type: 'full_history', payload: { cursorX: 0, cursorY: 1 } });
    const { capturedSequence } = last.payload as FullHistoryPayload;
    const isShown = Object.fromEntries(
      received
        .filter(({ type }) => type === 'data')
        .map(({ payload }) => payload as TerminalDataPayload)
        .map(({ data, sequence }) => [data, sequence! <= capturedSequence!]),
    );
    expect(isShown).toEqual({ 'in the picture': true, newer: false });
  });

  it('gives a second view its own capture', async () => {
    const { open, picture, tmux } = await setup();
    await open('first');
    tmux.captureScreen.mockResolvedValue(picture('captured\nnewer\n'));

    const { received } = await open('second');

    const seed = received.find(({ type }) => type === 'seed_ansi');
    expect(seed?.payload).toMatchObject({ data: 'captured\r\nnewer' });
  });

  it('sends nothing again after an empty capture, which resets no screen', async () => {
    const { seeds, open, output } = await setup();
    jest.spyOn(seeds, 'emitSeedToClient').mockImplementationOnce(async (seed) => {
      const capturedSequence = seed.getCurrentSequence!();
      output('newer');
      seed.deliver(createEnvelope(`terminal/${sessionId}`, 'seed_empty', { capturedSequence }));
      return 'delivered';
    });

    const { steps } = await open('view');

    expect(steps).toEqual(['subscribed', 'data newer', 'seed_empty']);
  });

  it('sends no seed and no output to a view that unsubscribed during its seed', async () => {
    const { gateway, open, output, afterCapture } = await setup();
    const spy = jest.spyOn(gateway, 'handleConnection');
    afterCapture(() => {
      gateway.handleUnsubscribe(spy.mock.calls[0][0], { sessionId });
      output('newer');
    });

    const { steps } = await open('view');

    expect(steps).toEqual(['subscribed']);
  });

  it('sends the newer output one time when a second subscribe supersedes the first', async () => {
    const { gateway, open, output, afterCapture } = await setup();
    const spy = jest.spyOn(gateway, 'handleConnection');
    let second: Promise<void> | undefined;
    afterCapture(() => {
      output('newer');
      second = gateway.handleSubscribe(spy.mock.calls[0][0], { sessionId, cols: 80, rows: 24 });
    });

    const { steps } = await open('view');
    await second;

    // The one live delivery. The capture of the second subscribe already holds this output.
    expect(steps.filter((step) => step === 'data newer')).toHaveLength(1);
    expect(steps.filter((step) => step === 'seed 0')).toHaveLength(1);
  });

  it('starts one recovery when the newer output is no longer buffered', async () => {
    const { open, output, afterCapture } = await setup();
    afterCapture(() => {
      for (let i = 0; i < 101; i += 1) output(`line ${i}`);
    });

    const { steps } = await open('view');

    expect(steps.filter((step) => step === 'recovery 0')).toHaveLength(1);
    expect(steps.at(-1)).toBe('recovery 0');
  });
});
