import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import * as pty from 'node-pty';
import { createLogger } from '../../../common/logging/logger';
import { TerminalActivityService } from './terminal-activity.service';
import { SettingsService } from '../../settings/services/settings.service';
import { SessionTerminalRuntimeService } from '../../session-terminal-runtime/session-terminal-runtime.service';
import { stripAlternateScreenSequences } from '../utils/ansi-sanitizer';
import { MetricsService } from '../../metrics/services/metrics.service';
import type { PtyStats } from '../../metrics/types/metrics.types';
import { ProcessExecutor } from './process-executor/process-executor.port';
import { keepScrolledLines } from './terminal-io/lifecycle';
import type { ClientOutputs } from './terminal-io/types';
import type { Dimensions } from './terminal-session/terminal-session';

const logger = createLogger('PtyService');

/** Activity suppression window after startStreaming/resize to ignore spurious output (ms) */
const ACTIVITY_SUPPRESSION_MS = 750;

/** More output than this during one capture is no longer in the replay buffer either. */
const MAX_OUTPUT_POSITIONS = 100;

/** Returns the sequence of this output. */
type PtyOutputHandler = (sessionId: string, data: string) => number;
type PtyExitHandler = (sessionId: string) => void;

/** A place in the output stream of one PTY: the bytes up to it, and the sequence of the last frame. */
export interface OutputPosition {
  readonly bytes: number;
  readonly sequence: number;
}

/** The position directly before a tmux command, and the process of the PTY that counted it. */
export interface OutputStart extends OutputPosition {
  readonly pid?: number;
}

/**
 * The sequence of the last output that a capture shows, or why there is none:
 * - `unknown`: tmux dropped output, and nobody knows how much. A tmux call without output during it
 *   shows it again.
 * - `not_clear`: the count is known, but no chunk ends there. Only a new capture helps.
 */
export type CapturePlace = number | 'unknown' | 'not_clear';

interface PtySession {
  sessionId: string;
  tmuxSessionName: string;
  ptyProcess: pty.IPty;
  /** Resolved once at startStreaming: full-screen TUI provider → skip the alt-screen strip. */
  usesAlternateScreen: boolean;
  loggedPath?: boolean;
  redraw?: symbol;
  receivedBytes: number;
  /** The end of each recent output chunk. */
  positions: OutputPosition[];
  discarded: number;
  /**
   * How many of the bytes that tmux counted for this client never came: tmux drops its queue when
   * the client reads too slowly. Undefined: not known since the last drop.
   */
  dropped?: number;
}

/**
 * PTY Service
 * Manages pseudo-terminal processes that attach to tmux sessions
 * and stream output through MarkerParser before broadcasting to clients
 */
@Injectable()
export class PtyService implements OnModuleDestroy, OnModuleInit {
  private activeSessions: Map<string, PtySession> = new Map();
  /** Starts that wait for tmux before they attach. A stop removes its entry. */
  private readonly startingSessions = new Map<string, Promise<void>>();
  private outputHandler?: PtyOutputHandler;
  private exitHandler?: PtyExitHandler;

  constructor(
    private readonly terminalActivity: TerminalActivityService,
    private readonly settingsService: SettingsService,
    private readonly sessionTerminalRuntime: SessionTerminalRuntimeService,
    private readonly metricsService: MetricsService,
    private readonly executor: ProcessExecutor,
  ) {
    let engine = 'xterm';
    try {
      const stored = this.settingsService.getSetting('terminal.engine');
      if (stored && typeof stored === 'string') engine = stored.trim().toLowerCase();
    } catch {}
    logger.info({ engine }, 'PtyService initialized (per-provider alt-screen policy)');
  }

  onModuleInit(): void {
    this.metricsService.registerStatsProvider('pty', () => this.getPtyStats());
  }

  getPtyStats(): PtyStats {
    return { activeSessions: this.activeSessions.size };
  }

  setOutputHandler(handler: PtyOutputHandler): void {
    if (this.outputHandler) {
      throw new Error('PTY output handler is already registered');
    }
    this.outputHandler = handler;
  }

  /** The handler runs only when a current PTY ends by itself, not when it is stopped or replaced. */
  setExitHandler(handler: PtyExitHandler): void {
    if (this.exitHandler) {
      throw new Error('PTY exit handler is already registered');
    }
    this.exitHandler = handler;
  }

  onModuleDestroy() {
    this.startingSessions.clear();
    // Clean up all PTY processes
    for (const session of this.activeSessions.values()) {
      this.stopStreaming(session.sessionId);
    }
  }

  /**
   * Start streaming terminal output from a tmux session. A second call while the first one still
   * waits joins it. A stop during the wait cancels the start, and the call resolves without a stream.
   */
  async startStreaming(
    sessionId: string,
    tmuxSessionName: string,
    options?: { cols?: number; rows?: number },
  ): Promise<void> {
    const outputHandler = this.outputHandler;
    if (!outputHandler) {
      throw new Error('PTY output handler is not registered');
    }

    if (this.activeSessions.has(sessionId)) {
      logger.warn({ sessionId }, 'PTY session already active');
      return;
    }
    const pending = this.startingSessions.get(sessionId);
    if (pending) return pending;

    const start: Promise<void> = keepScrolledLines(this.executor)
      .catch((error: unknown) => {
        logger.warn({ sessionId, error }, 'tmux option not set; the scrollback can miss lines');
      })
      .then(() => {
        // Stopped, or stopped and started again.
        if (this.startingSessions.get(sessionId) !== start) return;
        this.startingSessions.delete(sessionId);
        this.attach(sessionId, tmuxSessionName, outputHandler, options);
      });
    this.startingSessions.set(sessionId, start);
    return start;
  }

  /** Attaches to the tmux session and pipes its output to the handler. */
  private attach(
    sessionId: string,
    tmuxSessionName: string,
    outputHandler: PtyOutputHandler,
    options?: { cols?: number; rows?: number },
  ): void {
    const { cols, rows } = options ?? {};
    const initialCols = cols && Number.isInteger(cols) && cols > 0 ? cols : 80;
    const initialRows = rows && Number.isInteger(rows) && rows > 0 ? rows : 24;

    try {
      logger.info(
        { sessionId, tmuxSessionName, cols: initialCols, rows: initialRows },
        'Starting PTY streaming',
      );

      // Spawn a process that attaches to the tmux session in interactive mode
      // Use = prefix for exact match to avoid colon interpretation
      const ptyProcess = pty.spawn('tmux', ['attach-session', '-t', `=${tmuxSessionName}`], {
        name: 'xterm-256color',
        cols: initialCols,
        rows: initialRows,
        cwd: process.cwd(),
        env: process.env as { [key: string]: string },
      });

      // Resolved once per stream, not for each frame.
      const runtimeDescriptor = this.sessionTerminalRuntime.getDescriptor(sessionId);
      const sess: PtySession = {
        sessionId,
        tmuxSessionName,
        ptyProcess,
        usesAlternateScreen: runtimeDescriptor.usesAlternateScreen,
        loggedPath: false,
        receivedBytes: 0,
        positions: [],
        discarded: 0,
        dropped: 0,
      };
      this.activeSessions.set(sessionId, sess);

      // Alt-screen policy is PER-PROVIDER (set on the tmux window by the session starter
      // via setAlternateScreen). For non-TUI providers (the default) we ALSO
      // strip the `?1049/?1047/?47` DECSET toggles from the stream below so output stays
      // on the primary buffer and accumulates scrollback. For TUI providers
      // (usesAlternateScreen=true, e.g. OpenCode) we keep alt-screen on AND skip that
      // strip, preserving the combined `?1049;1000h` so mouse-tracking survives.

      // Subscribe to FrameStream for activity detection (data frames drive busy/idle state)
      this.terminalActivity.watchSession(sessionId, Date.now() + ACTIVITY_SUPPRESSION_MS);

      // Listen to data from the PTY
      ptyProcess.onData((data: string) => {
        // This PTY was stopped. A session that restarts on the same ID has a new stream by then,
        // and late data from this PTY must not go into it.
        if (this.activeSessions.get(sessionId) !== sess) return;
        if (!sess.loggedPath) {
          logger.info(
            {
              sessionId,
              usesAlternateScreen: sess.usesAlternateScreen,
            },
            sess.usesAlternateScreen
              ? 'PTY data flowing (alt-screen preserved — strip skipped for TUI provider)'
              : 'PTY data flowing (alt-screen strip active)',
          );
          sess.loggedPath = true;
        }
        // Skip the strip for full-screen TUI providers so the combined `?1049;1000h`
        // (alt-screen + mouse-tracking) is preserved; strip for everyone else.
        // A line feed stays as it is: tmux uses it to move the cursor down in the same column.
        const processed = sess.usesAlternateScreen ? data : stripAlternateScreenSequences(data);
        // Broadcast so client xterm also preserves scrollback
        const sequence = outputHandler(sessionId, processed);
        sess.receivedBytes += Buffer.byteLength(data);
        sess.positions.push({ bytes: sess.receivedBytes, sequence });
        if (sess.positions.length > MAX_OUTPUT_POSITIONS) sess.positions.shift();
      });

      // Handle PTY exit
      ptyProcess.onExit(({ exitCode, signal }) => {
        logger.info({ sessionId, exitCode, signal }, 'PTY process exited');
        // The exit of a stopped PTY can arrive after a new stream started for the same session.
        if (this.activeSessions.get(sessionId) !== sess) return;
        this.activeSessions.delete(sessionId);
        this.terminalActivity.clearSession(sessionId);
        this.exitHandler?.(sessionId);
      });

      logger.info({ sessionId, tmuxSessionName }, 'PTY streaming started successfully');
    } catch (error) {
      logger.error({ sessionId, tmuxSessionName, error }, 'Failed to start PTY streaming');
      throw error;
    }
  }

  /**
   * Stop streaming for a session
   */
  stopStreaming(sessionId: string): void {
    if (this.startingSessions.delete(sessionId)) return;
    const session = this.activeSessions.get(sessionId);
    if (!session) {
      logger.warn({ sessionId }, 'No active PTY session to stop');
      return;
    }

    try {
      logger.info({ sessionId }, 'Stopping PTY streaming');

      // Kill the PTY process
      session.ptyProcess.kill();

      // Clean up
      this.activeSessions.delete(sessionId);
      this.terminalActivity.clearSession(sessionId);

      logger.info({ sessionId }, 'PTY streaming stopped');
    } catch (error) {
      logger.error({ sessionId, error }, 'Error stopping PTY streaming');
    }
  }

  /**
   * Resize the PTY terminal
   */
  resize(sessionId: string, cols: number, rows: number): void {
    const session = this.activeSessions.get(sessionId);
    if (!session) {
      logger.warn({ sessionId }, 'Cannot resize: no active PTY session');
      return;
    }

    try {
      session.ptyProcess.resize(cols, rows);
      this.cancelRedraw(sessionId);
      // Suppress activity after resize to ignore tmux redraw burst
      this.terminalActivity.updateSuppression(sessionId, Date.now() + ACTIVITY_SUPPRESSION_MS);
      logger.info({ sessionId, cols, rows }, 'PTY resized');
    } catch (error) {
      logger.error({ sessionId, cols, rows, error }, 'Error resizing PTY');
    }
  }

  /**
   * Check if a session is actively streaming, or about to: a start that waits for tmux counts, so
   * that a stop also reaches it. It has no dimensions yet.
   */
  isStreaming(sessionId: string): boolean {
    return this.activeSessions.has(sessionId) || this.startingSessions.has(sessionId);
  }

  getDimensions(sessionId: string): Dimensions | undefined {
    const process = this.activeSessions.get(sessionId)?.ptyProcess;
    if (!process) return;
    return { cols: process.cols, rows: process.rows };
  }

  /** Bytes received from tmux since this PTY attached, and its process. */
  getReceivedOutput(sessionId: string): { bytes: number; pid?: number } {
    const session = this.activeSessions.get(sessionId);
    return { bytes: session?.receivedBytes ?? 0, pid: session?.ptyProcess.pid };
  }

  /**
   * tmux counts the bytes that it queues for each client, so the count from the capture call is the
   * exact place in this stream. A place inside a chunk means that tmux was in the middle of its
   * output, and the cursor of its client was not at the cursor of the pane.
   */
  findCaptureSequence(sessionId: string, clients: ClientOutputs, start: OutputStart): CapturePlace {
    const session = this.activeSessions.get(sessionId);
    const client = session && clients.get(session.ptyProcess.pid);
    // Without the counters, repeat the output since the start: it can show twice, but none is lost.
    if (!client) return start.sequence;
    // A new PTY counts from zero, so its bytes say nothing about the start.
    if (session.ptyProcess.pid !== start.pid) return 'not_clear';

    // Counters from before the last drop, read by an earlier call.
    if (client.discarded < session.discarded) return 'not_clear';
    if (client.discarded > session.discarded) {
      session.discarded = client.discarded;
      session.dropped = undefined;
    }
    // No output came during the command, so both counts are for the same place. This also corrects a
    // known number: Node makes three bytes from one byte of invalid UTF-8.
    if (session.receivedBytes === start.bytes) session.dropped = client.written - start.bytes;
    if (session.dropped === undefined) return 'unknown';

    const place = client.written - session.dropped;
    const later = session.positions.filter(({ bytes }) => bytes > start.bytes);
    return [start, ...later].find(({ bytes }) => bytes === place)?.sequence ?? 'not_clear';
  }

  cancelRedraw(sessionId: string): void {
    const session = this.activeSessions.get(sessionId);
    if (session) session.redraw = undefined;
  }

  /**
   * Send a brief resize jiggle (shrink then restore) to prompt the TUI to repaint with
   * the new theme colors. Best-effort: skipped when dimensions are unavailable, errors
   * are logged and swallowed. Note: some TUIs that do not honor SIGWINCH may still require
   * a manual redraw or restart to adopt the new theme.
   */
  async triggerRedraw(sessionId: string): Promise<void> {
    const session = this.activeSessions.get(sessionId);
    if (!session || session.redraw) return;

    const { ptyProcess } = session;
    const { cols, rows } = ptyProcess;
    if (!cols || cols <= 0 || !rows || rows <= 1) return;

    const shrunkRows = rows - 1;
    const redraw = Symbol();
    session.redraw = redraw;
    try {
      ptyProcess.resize(cols, shrunkRows);
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      if (
        this.activeSessions.get(sessionId) !== session ||
        session.redraw !== redraw ||
        ptyProcess.cols !== cols ||
        ptyProcess.rows !== shrunkRows
      )
        return;
      ptyProcess.resize(cols, rows);
      this.terminalActivity.updateSuppression(sessionId, Date.now() + ACTIVITY_SUPPRESSION_MS);
      logger.debug({ sessionId, cols, rows }, 'terminal_theme_redraw_triggered');
    } catch (error) {
      logger.debug({ sessionId, error: String(error) }, 'terminal_theme_redraw_failed');
    } finally {
      if (session.redraw === redraw) session.redraw = undefined;
    }
  }
}
