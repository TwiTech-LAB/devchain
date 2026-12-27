import { Injectable } from '@nestjs/common';
import { createLogger } from '../../../common/logging/logger';
import { SettingsService } from '../../settings/services/settings.service';
import { DEFAULT_TERMINAL_SEED_MAX_BYTES } from '../../settings/services/settings.constants';
import { TerminalIOService } from './terminal-io/terminal-io.service';
import { SessionTerminalRuntimeService } from '../../session-terminal-runtime/session-terminal-runtime.service';
import {
  createEnvelope,
  TerminalSeedPayload,
  TerminalSeedEmptyPayload,
} from '../dtos/ws-envelope.dto';
import type { WsEnvelope } from '../dtos/ws-envelope.dto';
import { TerminalSessionRegistry } from './terminal-session/terminal-session-registry';
import { PtyService, type OutputStart } from './pty.service';
import { chunkUtf8 } from '../utils/chunk-utf8';
import { normalizeLineEndings, stripFinalLineEnding } from '../utils/normalize-line-endings';
import type { CursorPosition, SessionTarget } from './terminal-io/types';

const logger = createLogger('TerminalSeedService');

const MAX_CAPTURE_ATTEMPTS = 3;
const MAX_QUIET_CHECKS = 5;

export interface SequencedCapture {
  output: string;
  cursor: CursorPosition;
  /** The sequence of the last output that the capture shows. */
  sequence: number;
}

export interface TerminalRecoverySeedWatermark {
  sequenceEpoch: string;
  recoveryEpoch: number;
  capturedSequence: number;
}

type TerminalInitialSeedResult = 'delivered' | 'capture_failed' | 'no_capture_source' | 'skipped';

interface TerminalSeedRecoveryOptions {
  sequenceEpoch: string;
  recoveryEpoch: number;
  getCurrentSequence: () => number;
  onCapturedSequence?: (capturedSequence: number) => void;
}

interface TerminalSeedOptions {
  deliver: TerminalSeedDeliver;
  sessionId: string;
  maxBytes: number;
  cols?: number;
  rows?: number;
  allowEmpty?: boolean;
  /** Receives the sequence of the last output that the seed shows, before the first chunk. */
  onCapturedSequence?: (capturedSequence: number) => void;
  getCurrentSequence?: () => number;
  recovery?: TerminalSeedRecoveryOptions;
}

export const TerminalSeedDelivery = {
  Continue: 'continue',
  Abort: 'abort',
} as const;

export type TerminalSeedDeliveryDecision =
  (typeof TerminalSeedDelivery)[keyof typeof TerminalSeedDelivery];

export type TerminalSeedDeliver = (envelope: WsEnvelope) => TerminalSeedDeliveryDecision;

/**
 * Service responsible for terminal seeding logic:
 * - Config resolution (maxBytes from settings)
 * - Snapshot preparation (capture, strip newlines, chunk into 64KB pieces)
 * - Seed delivery through the caller-owned socket scheduler
 *
 * Seeding uses tmux ANSI capture exclusively. A successful empty initial capture emits a
 * non-writing `seed_empty` completion; capture failure is reported to the caller; resync may emit one
 * empty `seed_ansi` to clear stale client output.
 */
@Injectable()
export class TerminalSeedService {
  private seedCaptureCount = 0;
  private readonly SEED_CHUNK_SIZE = 64 * 1024; // 64KB chunks

  constructor(
    private readonly settingsService: SettingsService,
    private readonly terminalSessionRegistry: TerminalSessionRegistry,
    private readonly terminalIO: TerminalIOService,
    private readonly sessionTerminalRuntime: SessionTerminalRuntimeService,
    private readonly ptyService: PtyService,
  ) {}

  /**
   * Resolve terminal payload configuration from settings.
   *
   * Returns the `maxBytes` limit used to cap WebSocket payload sizes for both:
   * - **Terminal seeding**: Initial terminal state sent on client connection
   * - **Full-history requests**: User-initiated scroll-up history loading
   *
   * Both paths share the same `terminal.seeding.maxBytes` setting by design:
   * - Default: 1MB (1,048,576 bytes)
   * - Minimum: 64KB (MIN_TERMINAL_SEED_MAX_BYTES)
   * - Maximum: 4MB (MAX_TERMINAL_SEED_MAX_BYTES)
   *
   * @returns Configuration object with maxBytes limit
   */
  resolveSeedingConfig(): { maxBytes: number } {
    try {
      return { maxBytes: this.settingsService.getTerminalSeedingMaxBytes() };
    } catch (error) {
      logger.warn({ error }, 'Failed to read terminal seed max bytes; using default');
      return { maxBytes: DEFAULT_TERMINAL_SEED_MAX_BYTES };
    }
  }

  /**
   * The one way to capture a screen that live output continues: the seed, the recovery seed and the
   * full history. Send only the output after `sequence`. A program that moves its cursor up and
   * draws again damages the screen when one redraw is missing or comes twice.
   */
  async captureWithSequence(
    sessionId: string,
    tmuxSessionName: string,
    lines: number,
    getCurrentSequence: () => number,
  ): Promise<SequencedCapture | null> {
    const target = { name: tmuxSessionName };
    const getStart = () => ({
      ...this.ptyService.getReceivedOutput(sessionId),
      sequence: getCurrentSequence(),
    });
    for (let attempt = 1; ; attempt += 1) {
      const start = getStart();
      const capture = await this.terminalIO.captureScreen(target, lines);
      if (!capture) return null;
      await this.receivePendingOutput();

      const { output, cursor, clients } = capture;
      let place = this.ptyService.findCaptureSequence(sessionId, clients, start);
      if (place === 'unknown') {
        await this.learnDroppedBytes(sessionId, target, getStart);
        place = this.ptyService.findCaptureSequence(sessionId, clients, start);
      }
      if (typeof place === 'number') return { output, cursor, sequence: place };
      if (place === 'unknown' || attempt === MAX_CAPTURE_ATTEMPTS) {
        logger.warn({ sessionId, attempt }, 'No exact place for a capture; output can show twice');
        return { output, cursor, sequence: start.sequence };
      }
    }
  }

  /** After a drop, one short tmux call without output during it shows the place again. */
  private async learnDroppedBytes(
    sessionId: string,
    target: SessionTarget,
    getStart: () => OutputStart,
  ): Promise<void> {
    for (let check = 0; check < MAX_QUIET_CHECKS; check += 1) {
      const start = getStart();
      const clients = await this.terminalIO.getClientOutputs(target);
      await this.receivePendingOutput();
      if (this.ptyService.findCaptureSequence(sessionId, clients, start) !== 'unknown') return;
    }
  }

  /** Output that tmux sent before its answer can still wait in the PTY. */
  private receivePendingOutput(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
  }

  getCaptureStats(): { terminalSeedCaptures: number } {
    return { terminalSeedCaptures: this.seedCaptureCount };
  }

  /**
   * Truncate snapshot from the start (oldest lines) to fit within maxBytes.
   * Returns the truncated snapshot and whether truncation occurred.
   *
   * **SHARED USAGE:** This function is used by both:
   * - Terminal seeding (TerminalSeedService.generateSeed)
   * - Full-history responses (TerminalGateway.handleRequestFullHistory)
   *
   * **Performance Characteristics:**
   * - Uses `split(/\r?\n/)` which allocates O(n) where n = content byte length
   * - Then walks lines from end O(lines) to find byte boundary
   * - Acceptable under current maxBytes limits (64KB-4MB)
   * - At 1MB content, truncation completes in <10ms on typical hardware
   *
   * **If limits need to increase significantly (>4MB):**
   * - Consider streaming/chunked approach instead of full split
   * - Or use byte-offset search without full line parsing
   *
   * @see MAX_TERMINAL_SEED_MAX_BYTES for configured maximum (4MB)
   * @see Performance test: terminal-seed.service.spec.ts "truncation performance"
   */
  truncateToMaxBytes(
    snapshot: string,
    maxBytes: number,
  ): { truncated: string; wasTruncated: boolean } {
    const byteLength = Buffer.byteLength(snapshot, 'utf-8');
    if (byteLength <= maxBytes) {
      return { truncated: snapshot, wasTruncated: false };
    }

    // Find line boundary to truncate from start (preserve newest lines at bottom)
    const separator = snapshot.includes('\r\n') ? '\r\n' : '\n';
    const separatorBytes = Buffer.byteLength(separator, 'utf-8');
    const lines = snapshot.split(/\r?\n/);
    let currentBytes = 0;
    let startLineIndex = 0;

    // Walk from end (newest) to find how many lines fit
    for (let i = lines.length - 1; i >= 0; i--) {
      const lineBytes =
        Buffer.byteLength(lines[i], 'utf-8') + (i < lines.length - 1 ? separatorBytes : 0);
      if (currentBytes + lineBytes > maxBytes) {
        startLineIndex = i + 1;
        break;
      }
      currentBytes += lineBytes;
    }

    let truncated = lines.slice(startLineIndex).join(separator);

    // Fallback: if no complete lines fit (single very long line), use byte-based truncation
    // This preserves the newest content (from the end) even when line-based fails
    if (truncated === '' && lines.length > 0) {
      // Find the last non-empty line (trailing newlines create empty elements)
      let targetLine = '';
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].length > 0) {
          targetLine = lines[i];
          break;
        }
      }

      if (targetLine === '') {
        // All lines are empty - shouldn't happen but handle gracefully
        return { truncated: '', wasTruncated: true };
      }

      const characters = Array.from(targetLine);
      let suffixBytes = 0;
      let startCharacter = characters.length;
      for (let i = characters.length - 1; i >= 0; i -= 1) {
        const characterBytes = Buffer.byteLength(characters[i], 'utf-8');
        if (suffixBytes + characterBytes > maxBytes) break;
        suffixBytes += characterBytes;
        startCharacter = i;
      }
      truncated = characters.slice(startCharacter).join('');

      logger.info(
        {
          originalBytes: byteLength,
          truncatedBytes: Buffer.byteLength(truncated, 'utf-8'),
          maxBytes,
          fallback: 'byte-based',
        },
        'Used byte-based fallback truncation (single long line)',
      );

      return { truncated, wasTruncated: true };
    }

    logger.info(
      {
        originalBytes: byteLength,
        truncatedBytes: Buffer.byteLength(truncated, 'utf-8'),
        maxBytes,
        linesRemoved: startLineIndex,
      },
      'Truncated snapshot to fit maxBytes',
    );

    return { truncated, wasTruncated: true };
  }

  /**
   * Emit seed to client with snapshot generation
   */
  async emitSeedToClient(
    options: TerminalSeedOptions & { recovery: TerminalSeedRecoveryOptions },
  ): Promise<TerminalRecoverySeedWatermark | undefined>;
  async emitSeedToClient(
    options: TerminalSeedOptions,
  ): Promise<TerminalInitialSeedResult | TerminalRecoverySeedWatermark | undefined>;
  async emitSeedToClient(
    options: TerminalSeedOptions,
  ): Promise<TerminalInitialSeedResult | TerminalRecoverySeedWatermark | undefined> {
    const { deliver, sessionId, maxBytes, allowEmpty = false } = options;
    return this.emitSeed(
      deliver,
      sessionId,
      maxBytes,
      allowEmpty,
      options.recovery,
      options.recovery?.getCurrentSequence ?? options.getCurrentSequence,
      options.recovery?.onCapturedSequence ?? options.onCapturedSequence,
    );
  }

  /**
   * True when the terminal has a tmux session to capture. A retired terminal (for example an
   * ended standalone login) has none, so each capture for it fails.
   */
  hasCaptureSource(sessionId: string): boolean {
    return this.resolveTmuxSessionName(sessionId) !== null;
  }

  // A standalone terminal (an isolated provider login) has no session row; the registry
  // that streams it knows its tmux session.
  private resolveTmuxSessionName(
    sessionId: string,
    runtimeDescriptor = this.sessionTerminalRuntime.getDescriptor(sessionId),
  ): string | null {
    return (
      runtimeDescriptor.tmuxSessionName ??
      this.terminalSessionRegistry.get(sessionId)?.tmuxSessionName ??
      null
    );
  }

  /**
   * Capture tmux snapshot and emit seed to client. A successful empty capture emits a
   * non-writing `seed_empty` completion (initial attach) or an empty `seed_ansi` replacement
   * (recovery, to clear stale client output).
   */
  private async emitSeed(
    deliver: TerminalSeedDeliver,
    sessionId: string,
    maxBytes: number,
    allowEmpty: boolean,
    recovery: TerminalSeedRecoveryOptions | undefined,
    getCurrentSequence: () => number = () => 0,
    onCapturedSequence?: (capturedSequence: number) => void,
  ): Promise<TerminalInitialSeedResult | TerminalRecoverySeedWatermark | undefined> {
    let snapshot: string | null = null;
    let captureSucceeded = false;
    let tmuxCursorX: number | undefined;
    let tmuxCursorY: number | undefined;
    let wasTruncated = false;
    let recoveryWatermark: TerminalRecoverySeedWatermark | undefined;
    let emptyCompletionSequence: number | undefined;
    const runtimeDescriptor = this.sessionTerminalRuntime.getDescriptor(sessionId);
    const tmuxSessionName = this.resolveTmuxSessionName(sessionId, runtimeDescriptor);
    if (!tmuxSessionName) return recovery ? undefined : 'no_capture_source';

    try {
      const scrollbackLines = this.settingsService.getScrollbackLines();
      logger.info(
        {
          sessionId,
          tmuxSessionId: tmuxSessionName,
          scrollbackLines,
          source: 'tmux-ansi',
        },
        'Capturing tmux ANSI scrollback for seed',
      );

      this.seedCaptureCount += 1;
      const capture = await this.captureWithSequence(
        sessionId,
        tmuxSessionName,
        scrollbackLines,
        getCurrentSequence,
      );
      snapshot = capture?.output ?? null;
      captureSucceeded = capture !== null;
      if (capture) {
        if (recovery) {
          const { sequenceEpoch, recoveryEpoch } = recovery;
          recoveryWatermark = { sequenceEpoch, recoveryEpoch, capturedSequence: capture.sequence };
        }
        onCapturedSequence?.(capture.sequence);
        // The browser keeps its screen for an empty capture, so nothing is sent again.
        emptyCompletionSequence = getCurrentSequence();
        tmuxCursorX = capture.cursor.x;
        tmuxCursorY = capture.cursor.y;
      }

      // Strip tmux capture-pane's final separator.
      if (snapshot && snapshot.length > 0) {
        snapshot = normalizeLineEndings(stripFinalLineEnding(snapshot));

        const truncateResult = this.truncateToMaxBytes(snapshot, maxBytes);
        snapshot = truncateResult.truncated;
        wasTruncated = truncateResult.wasTruncated;

        logger.info(
          { sessionId, snapshotBytes: snapshot.length, source: 'tmux-ansi', wasTruncated },
          'Got tmux ANSI scrollback',
        );
      }
    } catch (error) {
      logger.warn({ sessionId, error }, 'Failed to capture tmux scrollback');
    }

    if ((!snapshot || snapshot.length === 0) && !(allowEmpty && captureSucceeded)) {
      logger.info({ sessionId }, 'No tmux content yet, skipping seed');
      if (recovery) return undefined;
      return captureSucceeded ? 'skipped' : 'capture_failed';
    }

    const dimensions = this.ptyService.getDimensions(sessionId);
    const usesAlternateScreen = runtimeDescriptor.usesAlternateScreen;
    // Successful empty capture, no recovery: complete the client's seed attempt without
    // writing. Recovery instead emits an empty `seed_ansi` (below) to clear stale output.
    if ((!snapshot || snapshot.length === 0) && !recovery) {
      const delivery = this.emitEmptyCompletion(
        deliver,
        sessionId,
        emptyCompletionSequence ?? 0,
        dimensions?.cols,
        dimensions?.rows,
      );
      return delivery === TerminalSeedDelivery.Continue ? 'delivered' : 'skipped';
    }

    const delivery = this.emitSeedSnapshot(
      deliver,
      sessionId,
      snapshot ?? '',
      maxBytes,
      dimensions?.cols,
      dimensions?.rows,
      tmuxCursorX,
      tmuxCursorY,
      wasTruncated,
      usesAlternateScreen,
      allowEmpty,
      recoveryWatermark,
    );
    if (recovery) return recoveryWatermark;
    return delivery === TerminalSeedDelivery.Continue ? 'delivered' : 'skipped';
  }

  /**
   * Emit a non-writing completion for a successful empty initial capture through the
   * caller-owned delivery guard. Distinct from `seed_ansi`: it carries no data, so the
   * client completes its seed attempt without resetting xterm or dropping live rows.
   */
  private emitEmptyCompletion(
    deliver: TerminalSeedDeliver,
    sessionId: string,
    capturedSequence: number,
    cols?: number,
    rows?: number,
  ): TerminalSeedDeliveryDecision {
    const payload: TerminalSeedEmptyPayload = {
      capturedSequence,
      ...(cols !== undefined && { cols }),
      ...(rows !== undefined && { rows }),
    };
    logger.info({ sessionId, capturedSequence }, 'Emitting empty seed completion');
    return deliver(createEnvelope(`terminal/${sessionId}`, 'seed_empty', payload));
  }

  /**
   * Emit seed snapshot in chunks to client
   *
   * @param wasTruncated - True when oldest content was removed to satisfy maxBytes.
   */
  private emitSeedSnapshot(
    deliver: TerminalSeedDeliver,
    sessionId: string,
    snapshot: string,
    _maxBytes: number,
    cols?: number,
    rows?: number,
    cursorX?: number,
    cursorY?: number,
    wasTruncated: boolean = false,
    usesAlternateScreen: boolean = false,
    allowEmpty: boolean = false,
    recoveryWatermark?: TerminalRecoverySeedWatermark,
  ): TerminalSeedDeliveryDecision {
    if (snapshot.length === 0 && !allowEmpty) {
      logger.debug({ sessionId }, 'Seed snapshot empty; skipping emit');
      return TerminalSeedDelivery.Abort;
    }

    const chunks = chunkUtf8(snapshot, this.SEED_CHUNK_SIZE);
    const totalChunks = chunks.length;

    // Calculate metadata from the actual snapshot content
    // Count lines by splitting on newlines (both \n and \r\n)
    const lines = snapshot.split(/\r?\n/);
    const totalLines = lines.length;

    // Alternate-screen captures have no loadable primary-buffer history, even when truncated.
    const hasHistory = wasTruncated && !usesAlternateScreen;

    logger.info(
      {
        sessionId,
        bytes: Buffer.byteLength(snapshot, 'utf8'),
        totalChunks,
        totalLines,
        hasHistory,
        wasTruncated,
        cols,
        rows,
      },
      'Sending seed snapshot',
    );

    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
      const payload: TerminalSeedPayload = {
        data: chunks[chunkIndex],
        chunk: chunkIndex,
        totalChunks,
        ...recoveryWatermark,
        // Include metadata only in the LAST chunk
        ...(chunkIndex === totalChunks - 1 && {
          totalLines,
          hasHistory,
          cols,
          rows,
          cursorX,
          cursorY,
        }),
      };
      const envelope = createEnvelope(`terminal/${sessionId}`, 'seed_ansi', payload);
      if (deliver(envelope) === TerminalSeedDelivery.Abort) return TerminalSeedDelivery.Abort;
    }
    return TerminalSeedDelivery.Continue;
  }
}
