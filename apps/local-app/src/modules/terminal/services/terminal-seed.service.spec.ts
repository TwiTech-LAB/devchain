import {
  TerminalSeedDelivery,
  TerminalSeedService,
  type TerminalSeedDeliveryDecision,
} from './terminal-seed.service';
import {
  SettingsService,
  DEFAULT_TERMINAL_SEED_MAX_BYTES,
} from '../../settings/services/settings.service';
import { TerminalSessionRegistry } from './terminal-session/terminal-session-registry';
import { TerminalIOService } from './terminal-io/terminal-io.service';
import { SessionTerminalRuntimeService } from '../../session-terminal-runtime/session-terminal-runtime.service';
import type { CapturePlace, PtyService } from './pty.service';
import type { Socket } from 'socket.io';

const screen = (output: string) => ({ output, cursor: { x: 10, y: 5 }, clients: new Map() });

describe('TerminalSeedService', () => {
  let seedService: TerminalSeedService;
  let settingsService: jest.Mocked<
    Pick<SettingsService, 'getTerminalSeedingMaxBytes' | 'getScrollbackLines'>
  >;
  let ptyService: jest.Mocked<
    Pick<PtyService, 'getDimensions' | 'getReceivedOutput' | 'findCaptureSequence'>
  >;
  let terminalSessionRegistry: jest.Mocked<Partial<TerminalSessionRegistry>>;
  let terminalIO: jest.Mocked<Partial<TerminalIOService>>;
  let sessionTerminalRuntime: jest.Mocked<Partial<SessionTerminalRuntimeService>>;

  beforeEach(() => {
    settingsService = {
      getTerminalSeedingMaxBytes: jest.fn().mockReturnValue(DEFAULT_TERMINAL_SEED_MAX_BYTES),
      getScrollbackLines: jest.fn().mockReturnValue(10000),
    };

    ptyService = {
      getDimensions: jest.fn().mockReturnValue({ cols: 80, rows: 24 }),
      getReceivedOutput: jest.fn().mockReturnValue({ bytes: 0, pid: 1 }),
      findCaptureSequence: jest.fn((_sessionId, _clients, start) => start.sequence),
    };

    terminalSessionRegistry = {
      get: jest.fn().mockReturnValue(undefined),
    };

    terminalIO = {
      captureScreen: jest.fn().mockResolvedValue(screen('')),
      getClientOutputs: jest.fn().mockResolvedValue(new Map()),
    };

    sessionTerminalRuntime = {
      getDescriptor: jest.fn().mockImplementation((sessionId: string) => ({
        sessionId,
        tmuxSessionName: null,
        usesAlternateScreen: false,
      })),
    };

    seedService = new TerminalSeedService(
      settingsService as unknown as SettingsService,
      terminalSessionRegistry as unknown as TerminalSessionRegistry,
      terminalIO as TerminalIOService,
      sessionTerminalRuntime as SessionTerminalRuntimeService,
      ptyService as unknown as PtyService,
    );
  });

  describe('resolveSeedingConfig', () => {
    it('uses the resolved seed size from settings', () => {
      settingsService.getTerminalSeedingMaxBytes.mockReturnValue(512 * 1024);
      expect(seedService.resolveSeedingConfig()).toEqual({ maxBytes: 512 * 1024 });
    });

    it('uses the default when settings cannot be read', () => {
      settingsService.getTerminalSeedingMaxBytes.mockImplementation(() => {
        throw new Error('settings unavailable');
      });
      expect(seedService.resolveSeedingConfig()).toEqual({
        maxBytes: DEFAULT_TERMINAL_SEED_MAX_BYTES,
      });
    });
  });

  describe('truncateToMaxBytes', () => {
    it('should return content unchanged when within maxBytes', () => {
      const content = 'short content';
      const result = seedService.truncateToMaxBytes(content, 1000);
      expect(result.truncated).toBe(content);
      expect(result.wasTruncated).toBe(false);
    });

    it('should truncate multi-line content preserving newest lines', () => {
      const content = 'line1\nline2\nline3\nline4\nline5';
      // Set maxBytes to fit only 2 lines (line4\nline5 = ~12 bytes)
      const result = seedService.truncateToMaxBytes(content, 15);
      expect(result.truncated).toContain('line5');
      expect(result.wasTruncated).toBe(true);
    });

    it('should handle single long line exceeding maxBytes with byte-based fallback', () => {
      // Single line with 100 characters (no newlines)
      const longLine = 'x'.repeat(100);
      const result = seedService.truncateToMaxBytes(longLine, 50);

      // At least one complete suffix fits within this budget.
      expect(result.truncated).not.toBe('');
      // Should be truncated
      expect(result.wasTruncated).toBe(true);
      // Should contain approximately maxBytes (50 bytes)
      expect(Buffer.byteLength(result.truncated, 'utf-8')).toBeLessThanOrEqual(50);
      // Should preserve content from the end (newest)
      expect(result.truncated).toBe('x'.repeat(50));
    });

    it('should handle UTF-8 characters in byte-based fallback', () => {
      // UTF-8 chars: emoji (4 bytes each), Japanese (3 bytes each)
      const utf8Content = '日本語テスト文字列'; // 9 Japanese chars, ~27 bytes
      const result = seedService.truncateToMaxBytes(utf8Content, 15);

      // Should NOT return empty string
      expect(result.truncated).not.toBe('');
      expect(result.wasTruncated).toBe(true);
      // Result remains valid UTF-8 and never exceeds the wire budget.
      expect(typeof result.truncated).toBe('string');
      expect(Buffer.byteLength(result.truncated, 'utf-8')).toBeLessThanOrEqual(15);
      expect(result.truncated).not.toContain('�');
    });

    it('should handle content with only one very long line and trailing newline', () => {
      const longLineWithNewline = 'x'.repeat(100) + '\n';
      const result = seedService.truncateToMaxBytes(longLineWithNewline, 50);

      // Should NOT return empty string
      expect(result.truncated).not.toBe('');
      expect(result.wasTruncated).toBe(true);
    });

    describe('truncation performance', () => {
      it('should truncate 1MB content in under 100ms', () => {
        // Generate ~1MB of content (1,000,000 bytes) with realistic line structure
        // Terminal output typically has ~80-120 chars per line
        const lineLength = 100;
        const linesNeeded = Math.ceil(1_000_000 / (lineLength + 1)); // +1 for newline
        const lines: string[] = [];
        for (let i = 0; i < linesNeeded; i++) {
          lines.push('x'.repeat(lineLength));
        }
        const largeContent = lines.join('\n');

        // Verify we have approximately 1MB
        expect(Buffer.byteLength(largeContent, 'utf-8')).toBeGreaterThan(900_000);

        // Time the truncation
        const start = performance.now();
        const result = seedService.truncateToMaxBytes(largeContent, 256 * 1024); // 256KB target
        const elapsed = performance.now() - start;

        // Should complete in under 100ms
        expect(elapsed).toBeLessThan(100);

        // Should have truncated
        expect(result.wasTruncated).toBe(true);
        expect(Buffer.byteLength(result.truncated, 'utf-8')).toBeLessThanOrEqual(256 * 1024);
      });
    });
  });

  describe('emitSeedToClient', () => {
    let mockClient: jest.Mocked<Partial<Socket>>;
    let deliver: (envelope: unknown) => TerminalSeedDeliveryDecision;

    beforeEach(() => {
      mockClient = {
        emit: jest.fn(),
      };
      deliver = (envelope) => {
        mockClient.emit!('message', envelope);
        return TerminalSeedDelivery.Continue;
      };

      sessionTerminalRuntime.getDescriptor = jest.fn().mockReturnValue({
        sessionId: 'session-123',
        tmuxSessionName: 'tmux-123',
        usesAlternateScreen: false,
      }) as jest.Mock;

      terminalIO.captureScreen = jest.fn().mockResolvedValue(screen('captured-output\n'));
    });

    it('pure service unit: stops a multi-chunk seed immediately when delivery aborts', async () => {
      terminalIO.captureScreen = jest.fn().mockResolvedValue(screen(`${'x'.repeat(140 * 1024)}\n`));
      const abortingDeliver = jest.fn().mockReturnValue(TerminalSeedDelivery.Abort);

      await seedService.emitSeedToClient({
        deliver: abortingDeliver,
        sessionId: 'session-123',
        maxBytes: 256 * 1024,
      });

      expect(abortingDeliver).toHaveBeenCalledTimes(1);
      expect(
        (abortingDeliver.mock.calls[0][0] as { payload: { chunk: number; totalChunks: number } })
          .payload,
      ).toMatchObject({ chunk: 0, totalChunks: 3 });
    });

    it('runs and counts a new capture for each seed', async () => {
      const options = { deliver, sessionId: 'session-123', maxBytes: 1024 * 1024 };

      await seedService.emitSeedToClient(options);
      jest.mocked(terminalIO.captureScreen!).mockResolvedValue(screen('newer\n'));
      await seedService.emitSeedToClient(options);

      const seeds = (mockClient.emit as jest.Mock).mock.calls.map(([, seed]) => seed.payload.data);
      expect(seeds).toEqual(['captured-output', 'newer']);
      expect(seedService.getCaptureStats()).toEqual({ terminalSeedCaptures: 2 });
    });

    it.each([
      ['2-byte', 'я', 1],
      ['3-byte', '─', 1],
      ['3-byte', '─', 2],
      ['4-byte', '😀', 1],
      ['4-byte', '😀', 2],
      ['4-byte', '😀', 3],
    ])('keeps a %s character whole across the chunk limits: %s, cut after %i', async (...args) => {
      const [, character, offset] = args;
      const limit = 64 * 1024;
      const size = Buffer.byteLength(character);
      // Each limit of the byte positions falls `offset` bytes into a character.
      const part = 'x'.repeat(limit - size) + character;
      const snapshot = 'x'.repeat(size - offset) + part.repeat(2) + 'end';
      for (const cut of [limit, 2 * limit]) {
        expect(Buffer.from(snapshot).subarray(0, cut).toString()).toContain('\uFFFD');
      }
      terminalIO.captureScreen = jest.fn().mockResolvedValue(screen(snapshot));

      await seedService.emitSeedToClient({
        deliver,
        sessionId: 'session-123',
        maxBytes: 1024 * 1024,
      });

      const payloads = (mockClient.emit as jest.Mock).mock.calls.map(([, seed]) => seed.payload);
      const joined = payloads.map(({ data }) => data).join('');
      expect(joined === snapshot).toBe(true);
      expect(joined).not.toContain('\uFFFD');
      expect(Math.max(...payloads.map(({ data }) => Buffer.byteLength(data)))).toBeLessThanOrEqual(
        limit,
      );
      expect(payloads.map(({ chunk, totalChunks }) => [chunk, totalChunks])).toEqual(
        payloads.map((_, index) => [index, payloads.length]),
      );
    });

    it('preserves real trailing blank rows while removing the capture separator', async () => {
      terminalIO.captureScreen = jest.fn().mockResolvedValue(screen('line 1\r\nline 2\r\n\r\n'));

      await seedService.emitSeedToClient({
        deliver,
        sessionId: 'session-123',
        maxBytes: 1024 * 1024,
      });

      const seedCall = (mockClient.emit as jest.Mock).mock.calls.find(
        ([event]) => event === 'message',
      );
      expect((seedCall![1] as { payload: { data: string } }).payload.data).toBe(
        'line 1\r\nline 2\r\n',
      );
    });

    it('caps a line-provider seed by dropping oldest lines and advertises remaining history', async () => {
      terminalIO.captureScreen = jest
        .fn()
        .mockResolvedValue(screen('oldest-line\nmiddle-line\nnewest-line\n'));

      await seedService.emitSeedToClient({
        deliver,
        sessionId: 'session-123',
        maxBytes: 20,
      });

      const envelopes = (mockClient.emit as jest.Mock).mock.calls.map(([, envelope]) => envelope);
      const seedData = envelopes.map((envelope) => envelope.payload.data).join('');
      expect(Buffer.byteLength(seedData, 'utf8')).toBeLessThanOrEqual(20);
      expect(seedData).toBe('newest-line');
      expect(envelopes.at(-1).payload.hasHistory).toBe(true);
    });

    it('applies the byte cap after line-ending normalization', async () => {
      terminalIO.captureScreen = jest.fn().mockResolvedValue(screen('a\na\na\na\na\n'));

      await seedService.emitSeedToClient({
        deliver,
        sessionId: 'session-123',
        maxBytes: 8,
      });

      const seedData = (mockClient.emit as jest.Mock).mock.calls
        .map(([, envelope]) => envelope.payload.data)
        .join('');
      expect(Buffer.byteLength(seedData, 'utf8')).toBeLessThanOrEqual(8);
      expect(seedData).toContain('\r\n');
    });

    it('never advertises loadable history for an alternate-screen seed', async () => {
      terminalIO.captureScreen = jest
        .fn()
        .mockResolvedValue(screen('oldest-line\nmiddle-line\nnewest-line\n'));
      sessionTerminalRuntime.getDescriptor = jest.fn().mockReturnValue({
        sessionId: 'session-123',
        tmuxSessionName: 'tmux-123',
        usesAlternateScreen: true,
      }) as jest.Mock;

      await seedService.emitSeedToClient({
        deliver,
        sessionId: 'session-123',
        maxBytes: 20,
      });

      const finalEnvelope = (mockClient.emit as jest.Mock).mock.calls.at(-1)?.[1] as {
        payload: { hasHistory?: boolean };
      };
      expect(finalEnvelope.payload.hasHistory).toBe(false);
    });

    it('should handle empty snapshot gracefully', async () => {
      terminalIO.captureScreen = jest.fn().mockResolvedValue(screen(''));

      await seedService.emitSeedToClient({
        deliver,
        sessionId: 'session-123',
        maxBytes: 1024 * 1024,
      });

      expect(mockClient.emit).not.toHaveBeenCalled();
    });

    it('emits an empty replacement seed when resync must clear stale client output', async () => {
      terminalIO.captureScreen = jest.fn().mockResolvedValue(screen(''));

      await seedService.emitSeedToClient({
        deliver,
        sessionId: 'session-123',
        maxBytes: 1024 * 1024,
        allowEmpty: true,
        recovery: {
          sequenceEpoch: 'epoch-1',
          recoveryEpoch: 3,
          getCurrentSequence: () => 5,
        },
      });

      expect(mockClient.emit).toHaveBeenCalledWith(
        'message',
        expect.objectContaining({
          type: 'seed_ansi',
          payload: expect.objectContaining({ data: '', chunk: 0, totalChunks: 1 }),
        }),
      );
    });

    it('seeds a standalone terminal, which has no session row, from its registry tmux session', async () => {
      sessionTerminalRuntime.getDescriptor = jest.fn().mockReturnValue({
        sessionId: 'login-1',
        tmuxSessionName: null,
        usesAlternateScreen: false,
      }) as jest.Mock;
      terminalSessionRegistry.get = jest.fn().mockReturnValue({
        tmuxSessionName: 'devchain-aux_1_login-1',
      });

      await seedService.emitSeedToClient({
        deliver,
        sessionId: 'login-1',
        maxBytes: 1024 * 1024,
        allowEmpty: true,
        getCurrentSequence: () => 4,
      });

      expect(terminalIO.captureScreen).toHaveBeenCalledWith(
        { name: 'devchain-aux_1_login-1' },
        10000,
      );
      expect(mockClient.emit).toHaveBeenCalledWith(
        'message',
        expect.objectContaining({
          topic: 'terminal/login-1',
          type: 'seed_ansi',
          payload: expect.objectContaining({ data: 'captured-output' }),
        }),
      );
    });

    // Exercise the service with a controlled tmux capture and observe its result and envelope.
    it.each([
      { scenario: 'failed capture', hasSource: true, ok: false, expected: 'capture_failed' },
      { scenario: 'empty capture', hasSource: true, ok: true, expected: 'delivered' },
      { scenario: 'no capture source', hasSource: false, ok: false, expected: 'no_capture_source' },
    ])('reports $expected for a $scenario', async ({ hasSource, ok, expected }) => {
      if (!hasSource) {
        jest.mocked(sessionTerminalRuntime.getDescriptor!).mockReturnValue({
          sessionId: 'session-123',
          tmuxSessionName: null,
          usesAlternateScreen: false,
        });
      }
      terminalIO.captureScreen = jest.fn().mockResolvedValue(ok ? screen('') : null);

      const result = await seedService.emitSeedToClient({
        deliver,
        sessionId: 'session-123',
        maxBytes: 1024 * 1024,
        cols: 80,
        rows: 24,
        allowEmpty: true,
        getCurrentSequence: () => 0,
      });

      expect(result).toBe(expected);
      expect(terminalIO.captureScreen).toHaveBeenCalledTimes(hasSource ? 1 : 0);
      if (ok) {
        const envelopes = (mockClient.emit as jest.Mock).mock.calls.map(([, envelope]) => envelope);
        expect(envelopes).toHaveLength(1);
        expect(envelopes[0]).toMatchObject({
          type: 'seed_empty',
          payload: { capturedSequence: 0, cols: 80, rows: 24 },
        });
        expect(envelopes[0].payload).not.toHaveProperty('data');
      } else {
        expect(mockClient.emit).not.toHaveBeenCalled();
      }
    });

    it('samples the empty-completion sequence after capture', async () => {
      let sequence = 2;
      terminalIO.captureScreen = jest.fn().mockImplementation(async () => {
        sequence = 6;
        return screen('');
      });

      await seedService.emitSeedToClient({
        deliver,
        sessionId: 'session-123',
        maxBytes: 1024 * 1024,
        allowEmpty: true,
        getCurrentSequence: () => sequence,
      });

      const envelope = (mockClient.emit as jest.Mock).mock.calls.at(-1)?.[1] as {
        type: string;
        payload: { capturedSequence: number };
      };
      expect(envelope.type).toBe('seed_empty');
      expect(envelope.payload.capturedSequence).toBe(6);
    });

    it('falls back to a 0 baseline completion when no sequence sampler is provided', async () => {
      terminalIO.captureScreen = jest.fn().mockResolvedValue(screen(''));

      await seedService.emitSeedToClient({
        deliver,
        sessionId: 'session-123',
        maxBytes: 1024 * 1024,
        allowEmpty: true,
      });

      const completion = (mockClient.emit as jest.Mock).mock.calls.find(
        ([, envelope]) => (envelope as { type?: string }).type === 'seed_empty',
      );
      expect(completion).toBeTruthy();
      expect(
        (completion![1] as { payload: { capturedSequence: number } }).payload.capturedSequence,
      ).toBe(0);
    });

    it('gives a recovery the place of its capture as the watermark on every seed chunk', async () => {
      let currentSequence = 4;
      terminalIO.captureScreen = jest.fn().mockImplementation(async () => {
        currentSequence = 9;
        return screen(`${'x'.repeat(70 * 1024)}\n`);
      });
      ptyService.findCaptureSequence.mockReturnValue(6);
      const captured = jest.fn();

      const watermark = await seedService.emitSeedToClient({
        deliver,
        sessionId: 'session-123',
        maxBytes: 1024 * 1024,
        allowEmpty: true,
        recovery: {
          sequenceEpoch: 'epoch-1',
          recoveryEpoch: 7,
          getCurrentSequence: () => currentSequence,
          onCapturedSequence: captured,
        },
      });

      const envelopes = (mockClient.emit as jest.Mock).mock.calls.map(([, envelope]) => envelope);
      expect(envelopes.length).toBeGreaterThan(1);
      expect(envelopes.every((envelope) => envelope.payload.recoveryEpoch === 7)).toBe(true);
      expect(envelopes.every((envelope) => envelope.payload.capturedSequence === 6)).toBe(true);
      expect(captured).toHaveBeenCalledWith(6);
      expect(watermark).toEqual({
        sequenceEpoch: 'epoch-1',
        recoveryEpoch: 7,
        capturedSequence: 6,
      });
    });
  });

  // The real place in the stream comes from PtyService, which has its own tests. Here it only
  // decides how often tmux is asked.
  describe('captureWithSequence', () => {
    let sequence: number;
    /** The answers of `findCaptureSequence`, in order. */
    const places = (...answers: CapturePlace[]) => {
      ptyService.findCaptureSequence.mockReset();
      for (const answer of answers) ptyService.findCaptureSequence.mockReturnValueOnce(answer);
    };
    const capture = async () => {
      const result = await seedService.captureWithSequence('s1', 'tmux-1', 500, () => sequence);
      return {
        result,
        captures: jest.mocked(terminalIO.captureScreen!).mock.calls.length,
        shortCalls: jest.mocked(terminalIO.getClientOutputs!).mock.calls.length,
      };
    };

    beforeEach(() => {
      sequence = 0;
      jest.mocked(terminalIO.captureScreen!).mockImplementation(async () => {
        sequence += 10;
        return screen(`capture ${sequence}`);
      });
    });

    it('gives the text, the cursor and the place of one capture', async () => {
      places(4);
      expect(await capture()).toEqual({
        result: { output: 'capture 10', cursor: { x: 10, y: 5 }, sequence: 4 },
        captures: 1,
        shortCalls: 0,
      });
      expect(terminalIO.captureScreen).toHaveBeenCalledWith({ name: 'tmux-1' }, 500);
    });

    it('waits for output that is still in the PTY before it looks for the place', async () => {
      const order: string[] = [];
      jest.mocked(terminalIO.captureScreen!).mockImplementation(async () => {
        setImmediate(() => order.push('output'));
        return screen('');
      });
      ptyService.findCaptureSequence.mockImplementation(() => order.push('look'));
      await capture();
      expect(order).toEqual(['output', 'look']);
    });

    it('makes short calls only for an unknown count, and then does not capture again', async () => {
      places('unknown', 'unknown', 8, 7);
      expect(await capture()).toMatchObject({
        result: { output: 'capture 10', sequence: 7 },
        captures: 1,
        shortCalls: 2,
      });
    });

    it('captures again at once when the place is not clear', async () => {
      places('not_clear', 15);
      expect(await capture()).toMatchObject({
        result: { output: 'capture 20', sequence: 15 },
        captures: 2,
        shortCalls: 0,
      });
    });

    it('captures again when the count is learned and the place is still not clear', async () => {
      places('unknown', 8, 'not_clear', 15);
      expect(await capture()).toMatchObject({
        result: { output: 'capture 20', sequence: 15 },
        captures: 2,
        shortCalls: 1,
      });
    });

    it('stops after 5 short calls and gives the sequence from before the capture', async () => {
      sequence = 3;
      places(...Array<CapturePlace>(7).fill('unknown'));
      expect(await capture()).toMatchObject({
        result: { output: 'capture 13', sequence: 3 },
        captures: 1,
        shortCalls: 5,
      });
    });

    it('captures 3 times at most and gives the sequence from before the last one', async () => {
      places('not_clear', 'not_clear', 'not_clear');
      expect(await capture()).toMatchObject({
        result: { output: 'capture 30', sequence: 20 },
        captures: 3,
        shortCalls: 0,
      });
    });

    it('gives null for a failed capture', async () => {
      jest.mocked(terminalIO.captureScreen!).mockResolvedValue(null);
      expect(await capture()).toEqual({ result: null, captures: 1, shortCalls: 0 });
    });
  });
});
