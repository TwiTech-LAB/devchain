import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import * as pty from 'node-pty';
import { createLogger } from '../../../common/logging/logger';
import { TerminalActivityService } from './terminal-activity.service';
import { SettingsService } from '../../settings/services/settings.service';
import { SessionTerminalRuntimeService } from '../../session-terminal-runtime/session-terminal-runtime.service';
import { stripAlternateScreenSequences } from '../utils/ansi-sanitizer';
import { normalizeLineEndings } from '../utils/normalize-line-endings';
import { MetricsService } from '../../metrics/services/metrics.service';
import type { PtyStats } from '../../metrics/types/metrics.types';
import type { Dimensions } from './terminal-session/terminal-session';

const logger = createLogger('PtyService');

/** Activity suppression window after startStreaming/resize to ignore spurious output (ms) */
const ACTIVITY_SUPPRESSION_MS = 750;

type PtyOutputHandler = (sessionId: string, data: string) => void;

interface PtySession {
  sessionId: string;
  tmuxSessionName: string;
  ptyProcess: pty.IPty;
  needsLfNormalize: boolean;
  /** Resolved once at startStreaming: full-screen TUI provider → skip the alt-screen strip. */
  usesAlternateScreen: boolean;
  loggedPath?: boolean;
  redraw?: symbol;
}

/**
 * PTY Service
 * Manages pseudo-terminal processes that attach to tmux sessions
 * and stream output through MarkerParser before broadcasting to clients
 */
@Injectable()
export class PtyService implements OnModuleDestroy, OnModuleInit {
  private activeSessions: Map<string, PtySession> = new Map();
  private outputHandler?: PtyOutputHandler;

  constructor(
    private readonly terminalActivity: TerminalActivityService,
    private readonly settingsService: SettingsService,
    private readonly sessionTerminalRuntime: SessionTerminalRuntimeService,
    private readonly metricsService: MetricsService,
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

  onModuleDestroy() {
    // Clean up all PTY processes
    for (const session of this.activeSessions.values()) {
      this.stopStreaming(session.sessionId);
    }
  }

  /**
   * Start streaming terminal output from a tmux session
   * Attaches to the tmux session and pipes output through MarkerParser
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

      // Store the session. Both per-provider terminal policies are resolved ONCE here
      // (never per-frame in the onData hot path): LF normalization, and whether this
      // provider is a full-screen TUI that keeps the alternate screen.
      const runtimeDescriptor = this.sessionTerminalRuntime.getDescriptor(sessionId);
      const sess: PtySession = {
        sessionId,
        tmuxSessionName,
        ptyProcess,
        needsLfNormalize: runtimeDescriptor.normalizeLf,
        usesAlternateScreen: runtimeDescriptor.usesAlternateScreen,
        loggedPath: false,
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
              lfNormalize: sess.needsLfNormalize,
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
        let processed = sess.usesAlternateScreen ? data : stripAlternateScreenSequences(data);
        if (sess.needsLfNormalize) {
          processed = normalizeLineEndings(processed);
        }
        // Broadcast so client xterm also preserves scrollback
        outputHandler(sessionId, processed);
      });

      // Handle PTY exit
      ptyProcess.onExit(({ exitCode, signal }) => {
        logger.info({ sessionId, exitCode, signal }, 'PTY process exited');
        // The exit of a stopped PTY can arrive after a new stream started for the same session.
        if (this.activeSessions.get(sessionId) !== sess) return;
        this.activeSessions.delete(sessionId);
        this.terminalActivity.clearSession(sessionId);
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
   * Check if a session is actively streaming
   */
  isStreaming(sessionId: string): boolean {
    return this.activeSessions.has(sessionId);
  }

  getDimensions(sessionId: string): Dimensions | undefined {
    const process = this.activeSessions.get(sessionId)?.ptyProcess;
    if (!process) return;
    return { cols: process.cols, rows: process.rows };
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
