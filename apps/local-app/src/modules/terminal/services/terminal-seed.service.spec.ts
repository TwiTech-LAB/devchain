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
import type { PtyService } from './pty.service';
import type { Socket } from 'socket.io';

describe('TerminalSeedService', () => {
  let seedService: TerminalSeedService;
  let settingsService: jest.Mocked<
    Pick<SettingsService, 'getTerminalSeedingMaxBytes' | 'getScrollbackLines'>
  >;
  let ptyService: jest.Mocked<Pick<PtyService, 'getDimensions'>>;
  let terminalSessionRegistry: jest.Mocked<Partial<TerminalSessionRegistry>>;
  let terminalIO: jest.Mocked<Partial<TerminalIOService>>;
  let sessionTerminalRuntime: jest.Mocked<Partial<SessionTerminalRuntimeService>>;

  beforeEach(() => {
    settingsService = {
      getTerminalSeedingMaxBytes: jest.fn().mockReturnValue(DEFAULT_TERMINAL_SEED_MAX_BYTES),
      getScrollbackLines: jest.fn().mockReturnValue(10000),
    };

    ptyService = { getDimensions: jest.fn().mockReturnValue({ cols: 80, rows: 24 }) };

    terminalSessionRegistry = {
      get: jest.fn().mockReturnValue(undefined),
    };

    terminalIO = {
      captureHistory: jest.fn().mockResolvedValue({ ok: true, output: '' }),
      getCursorPosition: jest.fn().mockResolvedValue(null),
    };

    sessionTerminalRuntime = {
      getDescriptor: jest.fn().mockImplementation((sessionId: string) => ({
        sessionId,
        tmuxSessionName: null,
        normalizeLf: true,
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
        normalizeLf: true,
        usesAlternateScreen: false,
      }) as jest.Mock;

      terminalIO.captureHistory = jest.fn().mockResolvedValue({
        ok: true,
        output: 'captured-output\n',
      });
      terminalIO.getCursorPosition = jest.fn().mockResolvedValue({ x: 10, y: 5 });
    });

    it('pure service unit: stops a multi-chunk seed immediately when delivery aborts', async () => {
      terminalIO.captureHistory = jest.fn().mockResolvedValue({
        ok: true,
        output: `${'x'.repeat(140 * 1024)}\n`,
      });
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

    it('counts fresh seed captures but not cache hits', async () => {
      const options = {
        deliver,
        sessionId: 'session-123',
        maxBytes: 1024 * 1024,
      };

      await seedService.emitSeedToClient(options);
      await seedService.emitSeedToClient(options);

      expect(terminalIO.captureHistory).toHaveBeenCalledTimes(1);
      expect(seedService.getCaptureStats()).toEqual({ terminalSeedCaptures: 1 });
      seedService.invalidateCache('session-123');
      await seedService.emitSeedToClient(options);
      expect(terminalIO.captureHistory).toHaveBeenCalledTimes(2);
      expect(seedService.getCaptureStats()).toEqual({ terminalSeedCaptures: 2 });
    });

    it('preserves real trailing blank rows while removing the capture separator', async () => {
      terminalIO.captureHistory = jest.fn().mockResolvedValue({
        ok: true,
        output: 'line 1\r\nline 2\r\n\r\n',
      });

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
      terminalIO.captureHistory = jest.fn().mockResolvedValue({
        ok: true,
        output: 'oldest-line\nmiddle-line\nnewest-line\n',
      });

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
      terminalIO.captureHistory = jest.fn().mockResolvedValue({
        ok: true,
        output: 'a\na\na\na\na\n',
      });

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
      terminalIO.captureHistory = jest.fn().mockResolvedValue({
        ok: true,
        output: 'oldest-line\nmiddle-line\nnewest-line\n',
      });
      sessionTerminalRuntime.getDescriptor = jest.fn().mockReturnValue({
        sessionId: 'session-123',
        tmuxSessionName: 'tmux-123',
        normalizeLf: true,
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
      terminalIO.captureHistory = jest.fn().mockResolvedValue({ ok: true, output: '' });

      await seedService.emitSeedToClient({
        deliver,
        sessionId: 'session-123',
        maxBytes: 1024 * 1024,
      });

      expect(mockClient.emit).not.toHaveBeenCalled();
    });

    it('emits an empty replacement seed when resync must clear stale client output', async () => {
      terminalIO.captureHistory = jest.fn().mockResolvedValue({ ok: true, output: '' });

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
        normalizeLf: true,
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

      expect(terminalIO.captureHistory).toHaveBeenCalledWith(
        { name: 'devchain-aux_1_login-1' },
        10000,
        true,
        { joinWrappedLines: true },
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
          normalizeLf: true,
          usesAlternateScreen: false,
        });
      }
      terminalIO.captureHistory = jest.fn().mockResolvedValue({ ok, output: '' });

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
      expect(terminalIO.captureHistory).toHaveBeenCalledTimes(hasSource ? 1 : 0);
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
      terminalIO.captureHistory = jest.fn().mockImplementation(async () => {
        sequence = 6;
        return { ok: true, output: '' };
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
      terminalIO.captureHistory = jest.fn().mockResolvedValue({ ok: true, output: '' });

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

    it('samples the recovery watermark after capture and includes it on every seed chunk', async () => {
      let currentSequence = 4;
      terminalIO.captureHistory = jest.fn().mockImplementation(async () => {
        currentSequence = 9;
        return { ok: true, output: `${'x'.repeat(70 * 1024)}\n` };
      });
      terminalIO.getCursorPosition = jest.fn().mockImplementation(async () => {
        currentSequence = 10;
        return { x: 1, y: 1 };
      });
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
      expect(envelopes.every((envelope) => envelope.payload.capturedSequence === 9)).toBe(true);
      expect(captured).toHaveBeenCalledWith(9);
      expect(watermark).toEqual({
        sequenceEpoch: 'epoch-1',
        recoveryEpoch: 7,
        capturedSequence: 9,
      });
    });
  });
});
