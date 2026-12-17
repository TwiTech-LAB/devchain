const mockWarn = jest.fn();

jest.mock('../../../common/logging/logger', () => ({
  createLogger: () => ({
    info: jest.fn(),
    warn: mockWarn,
    error: jest.fn(),
    debug: jest.fn(),
    child: jest.fn().mockReturnThis(),
  }),
}));

import { TerminalGateway } from './terminal.gateway';
import { HumanPromptInputService } from '../services/human-prompt-input.service';
import { TerminalStreamService } from '../services/terminal-stream.service';
import { SettingsService } from '../../settings/services/settings.service';
import { PtyService } from '../services/pty.service';
import { TerminalSeedService } from '../services/terminal-seed.service';
import { TerminalIOService } from '../services/terminal-io/terminal-io.service';
import { TerminalSessionRegistry } from '../services/terminal-session/terminal-session-registry';
import type { SessionTerminalRuntimeService } from '../../session-terminal-runtime/session-terminal-runtime.service';
import type { Socket } from 'socket.io';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { HumanPromptStateService } from '../services/human-prompt-state.service';

function createMockSocket(id: string): Socket {
  return {
    id,
    emit: jest.fn(),
    join: jest.fn(),
    connected: true,
    conn: { transport: { name: 'websocket' } },
    on: jest.fn().mockReturnThis(),
    off: jest.fn().mockReturnThis(),
  } as unknown as Socket;
}

function createGateway() {
  const streamService: Partial<TerminalStreamService> = {
    initializeBuffer: jest.fn(),
    setClearExpiryHandler: jest.fn(),
    scheduleClear: jest.fn(),
    cancelScheduledClear: jest.fn().mockReturnValue(null),
    clearBuffer: jest.fn(),
    getFramesSince: jest.fn().mockReturnValue({
      status: 'covered',
      frames: [],
      currentSequence: 0,
    }),
    getCurrentSequence: jest.fn().mockReturnValue(0),
    getSequenceEpoch: jest.fn().mockReturnValue('epoch-1'),
    sampleCursor: jest.fn().mockReturnValue({ sequenceEpoch: 'epoch-1', currentSequence: 0 }),
    getReconnectReplay: jest.fn().mockReturnValue({
      status: 'covered',
      frames: [],
      currentSequence: 0,
      sequenceEpoch: 'epoch-1',
    }),
    nextRecoveryCounter: jest.fn().mockReturnValue(1),
    addFrame: jest.fn(),
    markDiscontinuous: jest.fn().mockReturnValue(1),
    resumeRetention: jest.fn(),
  };

  const settingsService: Partial<SettingsService> = {
    getSetting: jest.fn().mockReturnValue(undefined),
    getScrollbackLines: jest.fn().mockReturnValue(10000),
  };

  const ptyService: Partial<PtyService> = {
    setOutputHandler: jest.fn(),
    resize: jest.fn(),
    getDimensions: jest.fn().mockReturnValue({ cols: 80, rows: 24 }),
    cancelRedraw: jest.fn(),
    startStreaming: jest.fn(),
    isStreaming: jest.fn().mockReturnValue(true),
    stopStreaming: jest.fn(),
  };

  const seedService: Partial<TerminalSeedService> = {
    resolveSeedingConfig: jest.fn().mockReturnValue({ maxBytes: 4194304 }),
    emitSeedToClient: jest.fn().mockResolvedValue(undefined),
    invalidateCache: jest.fn(),
    truncateToMaxBytes: jest.fn().mockImplementation((text: string, maxBytes: number) => ({
      truncated: text.slice(0, maxBytes),
      wasTruncated: Buffer.byteLength(text, 'utf-8') > maxBytes,
    })),
  };

  const terminalIO: Partial<TerminalIOService> = {
    captureHistory: jest.fn().mockResolvedValue({ ok: true, output: '' }),
    getCursorPosition: jest.fn().mockResolvedValue(null),
    sendControl: jest.fn().mockResolvedValue(undefined),
    deliverImmediate: jest.fn().mockResolvedValue({ confirmed: true }),
    sessionExists: jest.fn().mockResolvedValue(true),
    ttySessionExists: jest.fn().mockResolvedValue(true),
    sendLiteralText: jest.fn().mockResolvedValue(undefined),
  };

  const sessionTerminalRuntime: Partial<SessionTerminalRuntimeService> = {
    retireConfirmedLoss: jest.fn(),
    getDescriptor: jest.fn().mockImplementation((sessionId: string) => ({
      sessionId,
      tmuxSessionName: `tmux_${sessionId}`,
      normalizeLf: true,
      usesAlternateScreen: false,
    })),
  };

  const humanPromptState = new HumanPromptStateService();
  const registry = new TerminalSessionRegistry(undefined, humanPromptState);
  const originalGet = registry.get.bind(registry);
  registry.get = (sessionId: string) => {
    let session = originalGet(sessionId);
    if (!session) {
      session = registry.create(sessionId, `tmux_${sessionId}`);
    }
    return session;
  };
  const mockRealtimeBroadcast = { setServer: jest.fn(), broadcastEvent: jest.fn() };
  const mockMetricsService = {
    registerCacheStatsProvider: jest.fn(),
    registerStatsProvider: jest.fn(),
  } as never;
  const sendScheduler = {
    registerSocket: jest.fn(),
    removeSocket: jest.fn(),
    removeLane: jest.fn(),
    removeSession: jest.fn(),
    enqueueLive: jest.fn().mockReturnValue(true),
    enqueueRecovery: jest.fn().mockReturnValue(true),
    beginRecovery: jest.fn(),
    markSynchronized: jest.fn(),
    isDesynchronized: jest.fn().mockReturnValue(false),
    getStats: jest.fn().mockReturnValue({}),
    dispose: jest.fn(),
  };

  const gateway = new TerminalGateway(
    streamService as TerminalStreamService,
    settingsService as SettingsService,
    ptyService as PtyService,
    seedService as TerminalSeedService,
    terminalIO as TerminalIOService,
    new HumanPromptInputService(humanPromptState, new EventEmitter2()),
    registry,
    sessionTerminalRuntime as SessionTerminalRuntimeService,
    mockRealtimeBroadcast as never,
    sendScheduler as never,
    mockMetricsService,
    {} as never,
    0,
  );

  gateway.server = {
    to: jest.fn().mockReturnValue({ emit: jest.fn() }),
    sockets: { adapter: { rooms: new Map() }, sockets: new Map() },
    emit: jest.fn(),
  } as unknown as typeof gateway.server;

  return { gateway, registry };
}

async function setupAuthorizedClient(
  gateway: TerminalGateway,
  clientId: string,
  sessionId: string,
) {
  const client = createMockSocket(clientId);
  gateway.handleConnection(client);
  const subscribed = gateway.handleSubscribe(client, { sessionId, rows: 24, cols: 80 });
  await jest.advanceTimersByTimeAsync(0);
  await subscribed;
  gateway.handleFocus(client, { sessionId });
  return client;
}

describe('TerminalGateway input-rate telemetry', () => {
  beforeEach(() => {
    mockWarn.mockClear();
    jest.useFakeTimers({ now: 1000 });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('does NOT log warn for input under threshold', async () => {
    const { gateway } = createGateway();
    const client = await setupAuthorizedClient(gateway, 'client-slow', 'session-slow');

    // Send 50 messages over 5 seconds (10/sec — well under 100/sec threshold)
    for (let i = 0; i < 50; i++) {
      await gateway.handleInput(client, { sessionId: 'session-slow', data: 'x' });
      jest.advanceTimersByTime(100);
    }

    // Advance past window
    jest.advanceTimersByTime(5000);

    // Trigger window check
    await gateway.handleInput(client, { sessionId: 'session-slow', data: 'x' });

    const rateWarns = mockWarn.mock.calls.filter(
      (args) => typeof args[1] === 'string' && args[1].includes('Input rate threshold'),
    );
    expect(rateWarns).toHaveLength(0);
  });

  it('logs warn when the web TTY message rate exceeds threshold over 5s window', async () => {
    const { gateway } = createGateway();
    const client = await setupAuthorizedClient(gateway, 'client-fast', 'session-fast');

    // Send 600 messages at same timestamp (simulates burst)
    for (let i = 0; i < 600; i++) {
      await gateway.handleInput(client, { sessionId: 'session-fast', data: 'x', ttyMode: true });
    }

    // Advance past the 5-second window
    jest.advanceTimersByTime(5100);

    // Next message triggers the window check
    await gateway.handleInput(client, { sessionId: 'session-fast', data: 'x', ttyMode: true });

    const rateWarns = mockWarn.mock.calls.filter(
      (args) => typeof args[1] === 'string' && args[1].includes('Input rate threshold'),
    );
    expect(rateWarns).toHaveLength(1);

    const logData = rateWarns[0][0];
    expect(logData.clientId).toBe('client-fast');
    expect(logData.sessionId).toBe('session-fast');
    expect(logData.msgRate).toBeGreaterThan(100);
    expect(logData.byteRate).toBeDefined();
    expect(logData.messages).toBeGreaterThan(500);
  });

  it('does NOT log warn for bracketed paste (single large frame)', async () => {
    const { gateway } = createGateway();
    const client = await setupAuthorizedClient(gateway, 'client-paste', 'session-paste');

    // Single large paste: 200KB in one frame (1 message, under msg threshold)
    const largePaste = 'x'.repeat(200 * 1024);
    await gateway.handleInput(client, { sessionId: 'session-paste', data: largePaste });

    // Advance past window
    jest.advanceTimersByTime(5100);

    // Trigger window check
    await gateway.handleInput(client, { sessionId: 'session-paste', data: 'y' });

    const rateWarns = mockWarn.mock.calls.filter(
      (args) => typeof args[1] === 'string' && args[1].includes('Input rate threshold'),
    );
    expect(rateWarns).toHaveLength(0);
  });

  it('does NOT log input content in any warn output', async () => {
    const { gateway } = createGateway();
    const client = await setupAuthorizedClient(gateway, 'client-content', 'session-content');

    const secretInput = 'super-secret-password-12345';

    // Send enough to trigger threshold
    for (let i = 0; i < 600; i++) {
      await gateway.handleInput(client, { sessionId: 'session-content', data: secretInput });
    }

    jest.advanceTimersByTime(5100);
    await gateway.handleInput(client, { sessionId: 'session-content', data: secretInput });

    // Check ALL warn calls for content leakage
    for (const call of mockWarn.mock.calls) {
      const serialized = JSON.stringify(call);
      expect(serialized).not.toContain(secretInput);
    }
  });

  it('prunes all client tracker entries on disconnect', async () => {
    const { gateway } = createGateway();
    const client = await setupAuthorizedClient(gateway, 'client-prune', 'session-a');
    await gateway.handleInput(client, { sessionId: 'session-a', data: 'x' });
    const tracker = (gateway as unknown as { inputRateTracker: Map<string, unknown> })
      .inputRateTracker;
    tracker.set('client-prune:session-b', {});

    gateway.handleDisconnect(client);

    expect([...tracker.keys()].filter((key) => key.startsWith('client-prune:'))).toEqual([]);
  });

  it('prunes all session tracker entries on lifecycle cleanup and clears maps on destroy', () => {
    const { gateway } = createGateway();
    const internals = gateway as unknown as {
      inputRateTracker: Map<string, unknown>;
      clientSessions: Map<string, unknown>;
    };
    internals.inputRateTracker.set('client-a:session-ended', {});
    internals.inputRateTracker.set('client-b:session-ended', {});
    internals.inputRateTracker.set('client-b:session-live', {});
    internals.clientSessions.set('client-b', {});

    gateway.handleSessionStopped({
      sessionId: 'session-ended',
      source: 'web-api',
      reason: 'user-requested',
    });
    expect([...internals.inputRateTracker.keys()]).toEqual(['client-b:session-live']);

    gateway.onModuleDestroy();
    expect(internals.inputRateTracker.size).toBe(0);
    expect(internals.clientSessions.size).toBe(0);
  });
});
