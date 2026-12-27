import type { PermissionMark } from '../../../hooks/services/pending-ask-user-question.service';
import { replacesDraft } from '../../utils/control-keys';
import { findTerminalKey, isNavigationKey, type TerminalKey } from '../../utils/terminal-keys';
import { BeforeApplicationShutdown, Injectable, Optional } from '@nestjs/common';
import { createLogger } from '../../../../common/logging/logger';
import { waitWithSignal } from '../../../../common/wait-with-signal';
import { SerialQueue } from '../../../../common/serial-queue';
import { EventsService } from '../../../events/services/events.service';
import { isControlSessionName, TmuxControlProcess } from '../process-executor/tmux-control-process';
import { ttyControlKey, TmuxControlClient, TTY_COMMAND_TIMEOUT_MS } from './tmux-control-client';
import type { TtyKey } from './tmux-control-client';
import { ProcessExecutor } from '../process-executor/process-executor.port';
import type {
  SessionTarget,
  PinnedPane,
  CreateSessionOptions,
  CaptureResult,
  ClientOutputs,
  ScreenCapture,
  WindowSize,
  SessionPresence,
  WaitForOutputOptions,
  DeliveryOptions,
  DeliveryResult,
  ExpectedSessionDestroyPolicy,
  ExpectedSessionDestroyResult,
  GuardedDeliveryResult,
  GuardedDeliveryMutationFence,
} from './types';
import * as lifecycle from './lifecycle';
import * as capture from './capture';
import * as monitoring from './monitoring';
import {
  ProviderPromptPort,
  UNKNOWN_PROMPT_STATE,
  type ProviderInputBox,
  type ProviderPromptState,
} from '../provider-prompt/provider-prompt.port';
import * as deliveryMod from './delivery';
import type { DeliveryGuard, SendGap, SubmitGuard } from './delivery';
import { TypeCommandFailedError } from './delivery';
import * as guardedKey from './guarded-key';
import type {
  GuardedKeyRequest,
  GuardedKeyResult,
  GuardedKeySession,
  PaneScreen,
  RefusedKey,
  ScreenTokenParts,
  TokenScreen,
} from './guarded-key';
import { readForegroundState } from './foreground';
import {
  canReadPromptBox,
  isAnyPromptBoxClear,
  isKnownPromptBox,
  isPromptBoxClear,
  showsPromptInput,
} from './prompt-box';
import { quoteShellArg } from './quote-shell-arg';
import {
  HUMAN_DRAFT_IDLE_GRACE_MS,
  HumanPromptStateService,
  type HumanPromptQuietSnapshot,
  type ReleaseOptions,
  type TerminalInputState,
  sanitizeTmuxSessionName,
} from '../human-prompt-state.service';
import { SettingsService } from '../../../settings/services/settings.service';
import type { GuestSessionRef } from '../terminal-delivery.types';

const logger = createLogger('TerminalIOService');

// macOS keeps 1,024 bytes per tty line before the shell's line editor starts and drops the
// rest, Enter included. See docs/risks.md#terminal-io.
const MAX_TYPED_COMMAND_BYTES = 1_000;

// Leave room for the tmux command and target within tmux's command size limit.
const MAX_LITERAL_SEND_KEYS_BYTES = 4_096;
/** After a transient control-client failure, TTY input uses the CLI for this long. */
const CONTROL_RETRY_COOLDOWN_MS = 5_000;

const MIN_GUARDED_KEY_GAP_MS = 150;
/** The wait for a new screen after a guarded key. */
const SCREEN_CHANGE_TIMEOUT_MS = 300;
const SCREEN_CHANGE_INTERVAL_MS = 25;

interface PromptReading {
  readonly state: ProviderPromptState;
  /** The question that was open when the request started. The state says nothing about a later one. */
  readonly questionId?: string;
}

const UNKNOWN_READING: PromptReading = { state: UNKNOWN_PROMPT_STATE };

/** A guarded key that tmux confirmed, with the screen that tmux read directly before it. */
interface WrittenKey {
  readonly outcome: 'written';
  readonly screenAtSend: 'same' | 'changed';
  readonly screen: PaneScreen;
}

/**
 * tmux reads an argv value that ends in ";" as a command separator, also after -l --, and
 * turns a final "\;" into ";". One more backslash keeps the literal bytes. The control client
 * sends octal escapes and needs no such change.
 */
function cliLiteralKeys(text: string): string[] {
  return ['-l', '--', text.endsWith(';') ? text.slice(0, -1) + '\\;' : text];
}

interface HealthMonitorRecord {
  readonly token: number;
  readonly sessionName: string;
  readonly sessionId: string;
  readonly intervalMs: number;
  readonly fence: number;
  readonly interval: NodeJS.Timeout;
  cliSeen: boolean;
  shellTicks: number;
  checking: boolean;
}

interface PaneOperationOptions {
  readonly endsDraft?: () => boolean;
  readonly admissionSignal?: AbortSignal;
  readonly preserveContinuation?: boolean;
  /** The operation calls `recordPossibleWrite` itself, because it can also end without a write. */
  readonly recordsOwnWrites?: boolean;
  /** Each key of a person can answer the prompt of the provider. */
  readonly fromPerson?: boolean;
  /** A person presses Enter. It can clear a prompt that holds messages back. */
  readonly submits?: boolean;
  /** One digit can answer a prompt, and it also starts a draft. */
  readonly isDigit?: boolean;
}

interface SessionLifecycleState {
  fence: number;
  tail: Promise<void>;
  pendingOperations: number;
  observers: number;
}

export class TerminalIOClosingError extends Error {
  constructor() {
    super('Terminal IO is shutting down');
    this.name = 'TerminalIOClosingError';
  }
}

@Injectable()
export class TerminalIOService implements BeforeApplicationShutdown {
  private readonly gap: SendGap;
  private readonly healthMonitors = new Map<string, HealthMonitorRecord>();
  private readonly lifecycleStates = new Map<string, SessionLifecycleState>();
  private readonly paneDeliveryStates = new Map<string, SerialQueue>();
  private readonly controlClients = new Map<string, TmuxControlClient>();
  private readonly controlRetryAfter = new WeakMap<AbortSignal, number>();
  /** One creation at a time: see `lifecycle.createSession`. */
  private readonly sessionCreations = new SerialQueue();
  private readonly ttyShutdown = new AbortController();
  private readonly ttyProcesses = new Set<Promise<unknown>>();
  private readonly answeredPromptTimers = new Map<string, NodeJS.Timeout>();
  private readonly unwatchHolds: () => void;
  private controlUnsupported = false;
  private nextMonitorToken = 0;
  private destroyed = false;
  private closing = false;

  constructor(
    private readonly executor: ProcessExecutor,
    private readonly eventsService: EventsService,
    private readonly humanPromptState: HumanPromptStateService,
    private readonly settingsService: SettingsService,
    @Optional() private readonly controlProcess?: TmuxControlProcess,
    @Optional() private readonly providerPrompt?: ProviderPromptPort,
  ) {
    this.gap = new InMemorySendGap();
    this.providerPrompt?.watchQuestionEnds((name, logIds) => {
      const terminal = this.humanPromptState.findTerminalInput(name);
      if (logIds) terminal?.syncLogPrompts(logIds);
      terminal?.requestPromptCheck();
    });
    this.unwatchHolds = this.humanPromptState.watchHolds((name) => this.followAnsweredPrompt(name));
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.closing = true;
    this.ttyShutdown.abort(new TerminalIOClosingError());
    this.destroyed = true;
    this.unwatchHolds();
    for (const timer of this.answeredPromptTimers.values()) clearTimeout(timer);
    this.answeredPromptTimers.clear();
    for (const monitor of this.healthMonitors.values()) {
      clearInterval(monitor.interval);
    }
    this.healthMonitors.clear();

    const deliveryTails = [...this.paneDeliveryStates.values()].map((queue) =>
      queue.run(() => undefined),
    );
    const stopClients = () => {
      for (const client of this.controlClients.values()) client.stop();
    };
    if (deliveryTails.length || this.ttyProcesses.size) {
      // Cancellation can settle the caller before Node closes the pipes. Bound those closes and
      // all admitted control writes by one window without shortening non-TTY pane operations.
      const drain = new AbortController();
      const timer = setTimeout(() => {
        drain.abort();
        stopClients();
      }, TTY_COMMAND_TIMEOUT_MS);
      try {
        const closed = Promise.allSettled(this.ttyProcesses);
        await Promise.all([
          ...deliveryTails,
          waitWithSignal(closed, drain.signal).catch(() => undefined),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }

    stopClients();
    this.ttyProcesses.clear();
    this.paneDeliveryStates.clear();
    this.lifecycleStates.clear();
    this.gap.clear();
    this.humanPromptState.clear();
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────

  async createSession(
    name: string,
    command: string[],
    options: CreateSessionOptions,
  ): Promise<SessionTarget> {
    return lifecycle.createSession(this.executor, name, command, options);
  }

  async destroySession(target: SessionTarget): Promise<void> {
    await lifecycle.destroySession(this.executor, target);
    this.humanPromptState.clearSession(target.name);
  }

  async destroyExpectedSession(
    target: SessionTarget,
    policy: ExpectedSessionDestroyPolicy,
  ): Promise<ExpectedSessionDestroyResult> {
    return this.runSerializedLifecycle(target.name, async (state) => {
      const retiredMonitor = this.healthMonitors.get(target.name);
      state.fence += 1;
      if (retiredMonitor) this.retireMonitor(retiredMonitor);

      const result = await lifecycle.destroyExpectedSession(this.executor, target);
      if (
        result.outcome === 'unknown-error' &&
        policy.onUnknownError === 'rearm' &&
        !this.destroyed &&
        !this.healthMonitors.has(target.name)
      ) {
        this.armHealthCheck(
          target.name,
          policy.sessionId,
          policy.intervalMs ?? retiredMonitor?.intervalMs ?? 5000,
          state,
          retiredMonitor?.cliSeen,
        );
      }
      if (result.outcome !== 'unknown-error' || policy.onUnknownError === 'retire') {
        this.humanPromptState.clearSession(target.name);
      }
      return result;
    });
  }

  async listSessions(): Promise<SessionTarget[]> {
    return lifecycle.listSessions(this.executor);
  }

  async checkSession(target: SessionTarget, signal?: AbortSignal): Promise<SessionPresence> {
    return lifecycle.checkSession(this.executor, target, signal);
  }

  async ttySessionExists(target: SessionTarget, lifetime: AbortSignal): Promise<boolean> {
    if (this.closing) throw new TerminalIOClosingError();
    lifetime.throwIfAborted();
    const client = this.controlClient(target.name, lifetime);
    if (client) {
      const alive = await client.probe();
      lifetime.throwIfAborted();
      if (this.closing) throw new TerminalIOClosingError();
      if (alive) return true;
    }
    const alive = await this.ttyCommand(lifetime, (signal) =>
      lifecycle.ttySessionExists(this.executor, target, signal),
    );
    this.ttyShutdown.signal.throwIfAborted();
    lifetime.throwIfAborted();
    return alive;
  }

  private async ttyCommand<T>(
    lifetime: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const shutdown = this.ttyShutdown.signal;
    shutdown.throwIfAborted();
    const deadline = new AbortController();
    const signal = AbortSignal.any([shutdown, deadline.signal, ...(lifetime ? [lifetime] : [])]);
    const timer = setTimeout(
      () => deadline.abort(new Error('TTY command timed out')),
      TTY_COMMAND_TIMEOUT_MS,
    );
    timer.unref();
    try {
      signal.throwIfAborted();
      const pending = run(signal);
      this.ttyProcesses.add(pending);
      const release = () => this.ttyProcesses.delete(pending);
      void pending.then(release, release);
      const result = await waitWithSignal(pending, signal);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      shutdown.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private controlClient(name: string, lifetime: AbortSignal): TmuxControlClient | undefined {
    const current = this.controlClients.get(name);
    if (current?.lifetime === lifetime) return current;
    current?.stop();
    if (
      !this.controlProcess ||
      this.controlUnsupported ||
      !isControlSessionName(name) ||
      (this.controlRetryAfter.get(lifetime) ?? 0) > Date.now()
    )
      return;

    const coolDown = () =>
      this.controlRetryAfter.set(lifetime, Date.now() + CONTROL_RETRY_COOLDOWN_MS);
    try {
      const client = new TmuxControlClient(
        this.controlProcess.attach(name),
        name,
        lifetime,
        (retired, reason) => {
          if (this.controlClients.get(name) !== retired) return;
          this.controlClients.delete(name);
          if (reason === 'unsupported') this.controlUnsupported = true;
          if (reason === 'transient') coolDown();
        },
      );
      this.controlClients.set(name, client);
      return client;
    } catch {
      coolDown();
      return;
    }
  }

  async createEmptySession(
    name: string,
    options?: { cwd?: string; env?: Record<string, string> },
  ): Promise<SessionTarget> {
    return this.sessionCreations.run(() =>
      lifecycle.createSession(this.executor, name, [], {
        cwd: options?.cwd ?? process.cwd(),
        env: options?.env,
        historyLimit: this.readScrollbackLines(),
      }),
    );
  }

  private readScrollbackLines(): number | undefined {
    try {
      return this.settingsService.getScrollbackLines();
    } catch (error) {
      logger.warn({ error }, 'No scrollback setting; new session keeps the tmux history limit');
      return undefined;
    }
  }

  /**
   * Explicitly set tmux's per-window alternate-screen option. `enabled=true` keeps
   * alt-screen on (full-screen TUI providers); `false` suppresses it (the default,
   * preserving scrollback for line-streaming CLIs). Setting it explicitly is
   * deterministic even when a global ~/.tmux.conf flips the option the other way.
   */
  async setAlternateScreen(target: SessionTarget, enabled: boolean): Promise<void> {
    await this.executor.run({
      argv: [
        'tmux',
        'set-window-option',
        '-t',
        `=${target.name}`,
        'alternate-screen',
        enabled ? 'on' : 'off',
      ],
      mode: 'pipe',
    });
  }

  async applyWindowTheme(
    target: SessionTarget,
    foreground: string,
    background: string,
  ): Promise<void> {
    return lifecycle.applyWindowTheme(this.executor, target, foreground, background);
  }

  async typeCommand(target: SessionTarget, argv: readonly string[]): Promise<void> {
    if (!argv.length) throw new Error('Attempted to send empty argv command');

    const commandString = argv.map(quoteShellArg).join(' ');
    const commandBytes = Buffer.byteLength(commandString, 'utf8');
    if (commandBytes > MAX_TYPED_COMMAND_BYTES) {
      throw new TypeCommandFailedError(
        target.name,
        'length',
        `${commandBytes} bytes exceeds the ${MAX_TYPED_COMMAND_BYTES}-byte limit`,
      );
    }

    await this.gap.ensureGap(target.name);
    this.humanPromptState.takePaneContinuation(target.name);

    const literalResult = await this.executor.run({
      argv: ['tmux', 'send-keys', '-t', `=${target.name}:`, '-l', '--', commandString],
      mode: 'pipe',
    });
    if (!literalResult.success || literalResult.timedOut) {
      throw new TypeCommandFailedError(
        target.name,
        'literal',
        literalResult.timedOut
          ? 'timed out'
          : literalResult.stderr || `exit code ${literalResult.exitCode}`,
      );
    }

    const enterResult = await this.executor
      .run({
        argv: ['tmux', 'send-keys', '-t', `=${target.name}:`, 'Enter'],
        mode: 'pipe',
      })
      .finally(() => this.humanPromptState.invalidateDraftTarget(target.name));
    if (!enterResult.success || enterResult.timedOut) {
      throw new TypeCommandFailedError(
        target.name,
        'enter',
        enterResult.timedOut
          ? 'timed out'
          : enterResult.stderr || `exit code ${enterResult.exitCode}`,
      );
    }
  }

  async listAllSessionNames(): Promise<Set<string>> {
    const result = await this.executor.run({
      argv: ['tmux', 'list-sessions', '-F', '#{session_name}'],
      mode: 'pipe',
    });
    if (!result.success) return new Set();
    return new Set(result.stdout.split('\n').filter(Boolean));
  }

  // ── Capture ─────────────────────────────────────────────────────────────

  async captureHistory(
    target: SessionTarget,
    lines = 2000,
    includeEscapes = true,
    options: capture.CaptureHistoryOptions = {},
  ): Promise<CaptureResult> {
    return capture.captureHistory(this.executor, target, lines, includeEscapes, options);
  }

  async captureStrict(target: SessionTarget, tailLines = 10): Promise<CaptureResult> {
    return capture.captureStrict(this.executor, target, tailLines);
  }

  async captureScreen(target: SessionTarget, lines: number): Promise<ScreenCapture | null> {
    return capture.captureScreen(this.executor, target, lines);
  }

  async getClientOutputs(target: SessionTarget): Promise<ClientOutputs> {
    return capture.getClientOutputs(this.executor, target);
  }

  async getWindowSize(target: SessionTarget): Promise<WindowSize | null> {
    return capture.getWindowSize(this.executor, target);
  }

  async getGuestSessionIdentity(target: SessionTarget, lifetime?: AbortSignal): Promise<string> {
    const pane = await this.ttyCommand(lifetime, (signal) =>
      deliveryMod.resolveGuestPane(this.executor, { name: target.name }, signal),
    );
    return pane.sessionIdentity;
  }

  async probeGuestSession(
    target: SessionTarget,
  ): Promise<
    { kind: 'present'; sessionIdentity: string } | { kind: 'absent' } | { kind: 'unavailable' }
  > {
    const exact = { name: target.name };
    try {
      return await this.ttyCommand(undefined, async (signal) => {
        const started = performance.now();
        const pane = await deliveryMod.observeGuestPane(this.executor, exact, signal);
        if (pane) return { kind: 'present' as const, sessionIdentity: pane.sessionIdentity };
        signal.throwIfAborted();
        const exists = await lifecycle.ttySessionExists(this.executor, exact, signal);
        if (exists || performance.now() - started >= TTY_COMMAND_TIMEOUT_MS)
          return { kind: 'unavailable' as const };
        return { kind: 'absent' as const };
      });
    } catch {
      return { kind: 'unavailable' };
    }
  }

  async getSessionCwd(
    target: SessionTarget,
    sessionIdentity: string,
    lifetime?: AbortSignal,
  ): Promise<string | null> {
    return this.ttyCommand(lifetime, (signal) =>
      capture.getSessionCwd(this.executor, { name: target.name }, sessionIdentity, signal),
    );
  }

  // ── Monitoring ──────────────────────────────────────────────────────────

  async waitForOutput(
    target: SessionTarget,
    predicate: (output: string) => boolean,
    options?: WaitForOutputOptions,
  ): Promise<boolean> {
    return monitoring.waitForOutput(this.executor, target, predicate, options);
  }

  startHealthCheck(sessionName: string, sessionId: string, intervalMs = 5000): void {
    const existing = this.healthMonitors.get(sessionName);
    if (existing) this.retireMonitor(existing);
    this.armHealthCheck(sessionName, sessionId, intervalMs, this.getLifecycleState(sessionName));
  }

  stopHealthCheck(sessionName: string): void {
    const monitor = this.healthMonitors.get(sessionName);
    if (monitor) this.retireMonitor(monitor);
    const state = this.lifecycleStates.get(sessionName);
    if (state) this.maybeDeleteLifecycleState(sessionName, state);
  }

  private armHealthCheck(
    sessionName: string,
    sessionId: string,
    intervalMs: number,
    state: SessionLifecycleState,
    cliSeen = false,
  ): void {
    const token = ++this.nextMonitorToken;
    const monitor: HealthMonitorRecord = {
      token,
      sessionName,
      sessionId,
      intervalMs,
      fence: state.fence,
      cliSeen,
      shellTicks: 0,
      checking: false,
      interval: setInterval(() => {
        void this.runHealthCheck(monitor).catch((error) => {
          logger.error(
            { sessionName, sessionId, token, fence: monitor.fence, error: String(error) },
            'Health check or crash publication failed',
          );
        });
      }, intervalMs),
    };
    monitor.interval.unref?.();
    this.healthMonitors.set(sessionName, monitor);
    logger.info(
      { sessionName, sessionId, token, fence: state.fence, intervalMs },
      'Started health check',
    );
  }

  private async runHealthCheck(monitor: HealthMonitorRecord): Promise<void> {
    const state = this.lifecycleStates.get(monitor.sessionName);
    if (!state || !this.isActiveMonitor(monitor, state)) return;
    if (monitor.checking) {
      monitor.shellTicks = 0;
      return;
    }

    monitor.checking = true;
    state.observers += 1;
    try {
      const presence = await this.checkSession({ name: monitor.sessionName });
      if (!this.isActiveMonitor(monitor, state)) return;
      if (presence === 'unknown') {
        monitor.shellTicks = 0;
        return;
      }
      if (presence === 'alive') {
        const cliState = await monitoring.readCliState(
          this.executor,
          { name: monitor.sessionName },
          { checkSuspended: monitor.cliSeen },
        );
        if (!this.isActiveMonitor(monitor, state)) return;
        if (cliState === 'program') monitor.cliSeen = true;
        monitor.shellTicks = monitor.cliSeen && cliState === 'shell' ? monitor.shellTicks + 1 : 0;
        if (monitor.shellTicks < 3) return;
      }
      // A live session reaches this point only after the shell stayed in front: the CLI exited.
      const cliExited = presence === 'alive';

      await this.runSerializedLifecycle(monitor.sessionName, async (serializedState) => {
        if (!this.isActiveMonitor(monitor, serializedState)) return;

        this.retireMonitor(monitor);
        if (cliExited) {
          const destroy = await lifecycle.destroyExpectedSession(this.executor, {
            name: monitor.sessionName,
          });
          if (!this.isRetiredMonitorCurrent(monitor, serializedState)) return;
          if (destroy.outcome === 'unknown-error') {
            this.rearm(monitor, serializedState);
            return;
          }
        }
        this.humanPromptState.clearSession(monitor.sessionName);
        logger.warn(
          {
            sessionName: monitor.sessionName,
            sessionId: monitor.sessionId,
            token: monitor.token,
            fence: monitor.fence,
          },
          cliExited
            ? 'CLI exited - publishing crashed event'
            : 'Tmux session lost - publishing crashed event',
        );
        try {
          await this.eventsService.publish('session.crashed', {
            sessionId: monitor.sessionId,
            sessionName: monitor.sessionName,
          });
        } catch (error) {
          if (this.isRetiredMonitorCurrent(monitor, serializedState)) {
            this.rearm(monitor, serializedState);
          }
          throw error;
        }
      });
    } catch (error) {
      monitor.shellTicks = 0;
      throw error;
    } finally {
      monitor.checking = false;
      state.observers -= 1;
      this.maybeDeleteLifecycleState(monitor.sessionName, state);
    }
  }

  /** A retired monitor may re-arm only while no shutdown, destroy or replacement has happened. */
  private isRetiredMonitorCurrent(
    monitor: HealthMonitorRecord,
    state: SessionLifecycleState,
  ): boolean {
    return (
      !this.destroyed &&
      state.fence === monitor.fence &&
      !this.healthMonitors.has(monitor.sessionName)
    );
  }

  private rearm(monitor: HealthMonitorRecord, state: SessionLifecycleState): void {
    this.armHealthCheck(
      monitor.sessionName,
      monitor.sessionId,
      monitor.intervalMs,
      state,
      monitor.cliSeen,
    );
  }

  private isActiveMonitor(monitor: HealthMonitorRecord, state: SessionLifecycleState): boolean {
    return (
      this.healthMonitors.get(monitor.sessionName) === monitor && state.fence === monitor.fence
    );
  }

  private retireMonitor(monitor: HealthMonitorRecord): void {
    clearInterval(monitor.interval);
    if (this.healthMonitors.get(monitor.sessionName) !== monitor) return;
    this.healthMonitors.delete(monitor.sessionName);
    logger.info(
      {
        sessionName: monitor.sessionName,
        sessionId: monitor.sessionId,
        token: monitor.token,
        fence: monitor.fence,
      },
      'Stopped health check',
    );
  }

  private getLifecycleState(sessionName: string): SessionLifecycleState {
    const existing = this.lifecycleStates.get(sessionName);
    if (existing) return existing;
    const state: SessionLifecycleState = {
      fence: 0,
      tail: Promise.resolve(),
      pendingOperations: 0,
      observers: 0,
    };
    this.lifecycleStates.set(sessionName, state);
    return state;
  }

  private async runSerializedLifecycle<T>(
    sessionName: string,
    operation: (state: SessionLifecycleState) => Promise<T>,
  ): Promise<T> {
    const state = this.getLifecycleState(sessionName);
    state.pendingOperations += 1;
    const result = state.tail.then(() => operation(state));
    state.tail = result.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await result;
    } finally {
      state.pendingOperations -= 1;
      this.maybeDeleteLifecycleState(sessionName, state);
    }
  }

  private maybeDeleteLifecycleState(sessionName: string, state: SessionLifecycleState): void {
    if (
      this.lifecycleStates.get(sessionName) === state &&
      state.pendingOperations === 0 &&
      state.observers === 0 &&
      !this.healthMonitors.has(sessionName)
    ) {
      this.lifecycleStates.delete(sessionName);
    }
  }

  // ── Delivery ────────────────────────────────────────────────────────────

  withComposer<T>(
    target: SessionTarget,
    operation: (pane: {
      previousContinuation?: symbol;
      checkpoint(): symbol;
      snapshot(paneId: string): Promise<string | null>;
      /** Rejects with `PromptNotClearError` while the provider waits for an answer. */
      refuseOpenPrompt(): Promise<void>;
      pasteText(
        text: string,
        assertCurrent: deliveryMod.ComposerGuard,
      ): Promise<'delivered' | 'uncertain'>;
      submit(assertCurrent: deliveryMod.ComposerGuard): Promise<'submitted' | 'uncertain'>;
      pasteImage(
        path: string,
        provider: string,
        assertCurrent: deliveryMod.ComposerGuard,
      ): Promise<deliveryMod.ImageWriteResult>;
    }) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.runPaneOperation(
      target,
      (terminal, previousContinuation) => {
        const commandBudget = () => {
          terminal.signal.throwIfAborted();
          return AbortSignal.any([
            terminal.signal,
            AbortSignal.timeout(TTY_COMMAND_TIMEOUT_MS),
            ...(signal ? [signal] : []),
          ]);
        };
        const isPromptOpen = this.personalPromptReader(terminal, target);
        return operation({
          previousContinuation,
          checkpoint: () => {
            terminal.signal.throwIfAborted();
            return this.humanPromptState.rememberPaneContinuation(target.name);
          },
          snapshot: (paneId) =>
            capture.composerSnapshot(this.executor, paneId, commandBudget()).catch(() => null),
          refuseOpenPrompt: async () => {
            if (await isPromptOpen()) throw new deliveryMod.PromptNotClearError('provider_prompt');
          },
          pasteText: (text, assertCurrent) =>
            deliveryMod.pasteDraftText(this.executor, target, text, assertCurrent, commandBudget()),
          submit: async (assertCurrent) => {
            let submittedPane: string | undefined;
            const result = await deliveryMod.submitDraft(
              this.executor,
              target,
              (paneId) => {
                terminal.signal.throwIfAborted();
                assertCurrent(paneId);
                submittedPane = paneId;
              },
              () => {
                if (!terminal.signal.aborted)
                  this.humanPromptState.invalidateDraftTarget(target.name);
              },
              commandBudget(),
            );
            if (result === 'submitted') terminal.recordSubmission(submittedPane);
            terminal.requestHoldCheck(HUMAN_DRAFT_IDLE_GRACE_MS);
            return result;
          },
          pasteImage: (path, provider, assertCurrent) =>
            deliveryMod.pasteDraftImage(
              this.executor,
              target,
              path,
              provider,
              assertCurrent,
              commandBudget(),
            ),
        });
      },
      { admissionSignal: signal },
    );
  }

  async deliver(
    target: SessionTarget,
    text: string,
    options: DeliveryOptions,
  ): Promise<DeliveryResult> {
    return this.runDelivery(target, text, options, (guard, effective) =>
      deliveryMod.deliver(
        this.executor,
        this.gap,
        guard.destination,
        text,
        effective,
        guard,
        this.submitGuard(target),
      ),
    );
  }

  async deliverImmediate(
    target: GuestSessionRef,
    text: string,
    options: Omit<DeliveryOptions, 'agentId'>,
  ): Promise<DeliveryResult> {
    return this.runDelivery(target, text, options, (guard, effective) =>
      deliveryMod.deliverImmediate(
        this.executor,
        guard.destination,
        text,
        effective,
        guard,
        this.submitGuard(target),
      ),
    );
  }

  private ttyAdmission(lifetime?: AbortSignal): AbortSignal | undefined {
    return lifetime && AbortSignal.any([lifetime, this.ttyShutdown.signal]);
  }

  private async sendTtyKey(
    target: SessionTarget,
    input: TtyKey,
    lifetime: AbortSignal,
  ): Promise<void> {
    const shutdown = this.ttyShutdown.signal;
    shutdown.throwIfAborted();
    lifetime.throwIfAborted();
    try {
      const client = this.controlClients.get(target.name);
      const sent = client?.lifetime === lifetime && (await client.write(input)) === 'sent';
      if (!sent) {
        const keys = input.kind === 'control' ? [input.key] : cliLiteralKeys(input.text);
        await this.ttyCommand(lifetime, (signal) =>
          deliveryMod.sendControl(this.executor, target, keys, signal),
        );
      }
    } catch {
      shutdown.throwIfAborted();
      lifetime.throwIfAborted();
      throw new Error('TTY key delivery was not confirmed');
    }
    shutdown.throwIfAborted();
    lifetime.throwIfAborted();
  }

  private async pasteTtyText(
    target: SessionTarget,
    data: string,
    lifetime: AbortSignal,
  ): Promise<void> {
    const commands = deliveryMod.ttyPasteCommands(this.executor, target, data);
    // A discarded draft still owns its uniquely named buffer. Cleanup can outlive that draft,
    // but remains bounded by the command deadline and service shutdown.
    const remove = () => this.ttyCommand(lifetime.aborted ? undefined : lifetime, commands.remove);
    try {
      await this.ttyCommand(lifetime, commands.load);
      await this.ttyCommand(lifetime, commands.paste);
    } catch (error) {
      this.ttyShutdown.signal.throwIfAborted();
      void remove().catch(() => undefined);
      throw error;
    }
    await remove();
    this.ttyShutdown.signal.throwIfAborted();
    lifetime.throwIfAborted();
  }

  private async bindGuestPane(target: GuestSessionRef, terminal: TerminalInputState) {
    const { registration } = target;
    const resolve = (destination: SessionTarget) =>
      this.ttyCommand(terminal.signal, async (signal) => {
        const started = performance.now();
        const pane = await deliveryMod.resolveGuestPane(this.executor, destination, signal);
        if (registration) {
          // A stale caller must never adopt the replacement's physical lifetime.
          signal.throwIfAborted();
          if (
            !registration.guestId ||
            !registration.projectId ||
            registration.tmuxSessionId !== pane.name ||
            registration.sessionIdentity !== pane.sessionIdentity ||
            (await waitWithSignal(registration.isCurrent(), signal)) !== true ||
            performance.now() - started >= TTY_COMMAND_TIMEOUT_MS
          ) {
            throw new Error('Guest registration is no longer current');
          }
          signal.throwIfAborted();
        }
        return pane;
      });
    const pane = await resolve({ name: target.name });
    this.ttyShutdown.signal.throwIfAborted();
    const lifetime = terminal.bindGuest(pane.sessionIdentity);
    const verify = async () => {
      // A window switch must not redirect an in-flight write. A restarted
      // server can give the same pane number to an unrelated terminal.
      const current = await resolve(pane);
      if (
        !terminal.isCurrentGuest(lifetime) ||
        current.sessionIdentity !== pane.sessionIdentity ||
        current.panePid !== pane.panePid
      )
        throw new Error('Guest pane changed during delivery');
    };
    return { pane, lifetime, verify };
  }

  // The pane can change between a read and a name-targeted Enter. A failed
  // lookup still allows human input, but provides no evidence of submission.
  private async tryPinPane(target: SessionTarget, lifetime: AbortSignal) {
    const pane = await this.ttyCommand(lifetime, (signal) =>
      deliveryMod.resolveInputPane(this.executor, target, signal),
    ).catch(() => undefined);
    lifetime.throwIfAborted();
    this.ttyShutdown.signal.throwIfAborted();
    return pane;
  }

  async sendControl(
    target: SessionTarget,
    keys: readonly string[],
    lifetime?: AbortSignal,
    { fromOperator = false }: { fromOperator?: boolean } = {},
  ): Promise<void> {
    const input = lifetime && ttyControlKey(keys);
    // A closed or disposed TTY operation must not invalidate a restored draft.
    const admission = this.ttyAdmission(lifetime);
    let isRefused = false;
    return this.runPaneOperation(
      target,
      async (terminal) => {
        if (fromOperator && (await this.isPromptForUser(terminal, target, keys))) {
          isRefused = true;
          throw new deliveryMod.PromptNotClearError('provider_prompt');
        }
        if (deliveryMod.isSubmission(keys) && terminal.pendingPaste()) {
          const signal = admission
            ? AbortSignal.any([terminal.signal, admission])
            : terminal.signal;
          const pane = await this.tryPinPane(target, signal);
          signal.throwIfAborted();
          this.ttyShutdown.signal.throwIfAborted();
          if (pane) {
            if (lifetime) {
              await this.ttyCommand(signal, (budget) =>
                deliveryMod.sendControl(this.executor, pane, keys, budget),
              );
            } else {
              await deliveryMod.sendControl(this.executor, pane, keys);
            }
            if (!signal.aborted) terminal.recordSubmission(pane.paneId);
            return;
          }
        }
        if (input && lifetime) return this.sendTtyKey(target, input, lifetime);
        await deliveryMod.sendControl(this.executor, target, keys);
      },
      {
        endsDraft: () => !isRefused && !admission?.aborted && replacesDraft(keys),
        admissionSignal: admission,
        fromPerson: true,
        submits: deliveryMod.isSubmission(keys),
        isDigit: isSingleDigit(keys),
      },
    );
  }

  async sendLiteralText(
    target: SessionTarget,
    data: string,
    lifetime?: AbortSignal,
  ): Promise<void> {
    if (lifetime && data.includes('\0')) throw new Error('Invalid TTY input');
    const keys = ['-l', '--', data];
    const admission = this.ttyAdmission(lifetime);
    return this.runPaneOperation(
      target,
      async () => {
        if (Buffer.byteLength(data, 'utf8') <= MAX_LITERAL_SEND_KEYS_BYTES) {
          if (lifetime) return this.sendTtyKey(target, { kind: 'literal', text: data }, lifetime);
          await deliveryMod.sendControl(this.executor, target, cliLiteralKeys(data));
        } else if (lifetime) {
          await this.pasteTtyText(target, data, lifetime);
        } else {
          await deliveryMod.deliverImmediate(this.executor, target, data, {
            bracketed: false,
            submitKeys: [],
            requireForegroundProgram: false,
            postPasteDelayMs: 0,
          });
        }
      },
      {
        endsDraft: () => !admission?.aborted && replacesDraft(keys),
        admissionSignal: admission,
        fromPerson: true,
        submits: /[\r\n]/.test(data),
        isDigit: isSingleDigit(keys),
      },
    );
  }

  // ── Guarded keys ────────────────────────────────────────────────────────

  /** The visible screen and its token, or null when tmux gave no clear answer. */
  async readTokenScreen(session: GuardedKeySession): Promise<TokenScreen | null> {
    const target = { name: session.tmuxSessionName };
    const terminal = this.humanPromptState.captureTerminalInput(target.name);
    return (await this.readScreen(session, terminal, target))?.token ?? null;
  }

  /**
   * Sends one key if the terminal, its input and its screen are still the ones of the token.
   * `docs/risks.md#terminal-io` describes the gap that stays. Never send the key again after
   * `unconfirmed`.
   */
  async sendGuardedKey(
    session: GuardedKeySession,
    request: GuardedKeyRequest,
  ): Promise<GuardedKeyResult> {
    const lookup = findTerminalKey(request.key, request.modifiers, request.group);
    if (!lookup.key) return guardedKey.refuseKey('key_not_supported', { message: lookup.message });
    const { key } = lookup;
    if (request.allowScreenChange && !key.navigation) {
      return guardedKey.refuseKey('key_not_supported', {
        message: 'Only arrows, Home, End, PageUp and PageDown may go to a changed screen.',
      });
    }
    const token = guardedKey.parseScreenToken(request.screenToken);
    if (!token) return guardedKey.refuseKey('terminal_changed');

    const target = { name: session.tmuxSessionName };
    const terminal = this.humanPromptState.captureTerminalInput(target.name);
    let sent: WrittenKey | RefusedKey | { outcome: 'unconfirmed' };
    let possiblySent = false;
    try {
      sent = await this.runPaneOperation(
        target,
        async () => {
          const result = await this.sendKeyToScreen(session, terminal, key, token, {
            allowScreenChange: request.allowScreenChange === true,
          });
          possiblySent = result.outcome !== 'refused';
          return result;
        },
        {
          endsDraft: () => possiblySent && replacesDraft(key.tmuxKeys),
          admissionSignal: this.ttyAdmission(session.disposedSignal),
          preserveContinuation: true,
          recordsOwnWrites: true,
        },
      );
    } catch (error) {
      if (!session.disposedSignal.aborted && !terminal.signal.aborted) throw error;
      return guardedKey.refuseKey('not_running');
    }
    if (sent.outcome !== 'written') return sent;
    const { outcome, screenAtSend, screen } = sent;
    const after = await this.waitForScreenChange(session, terminal, screen);
    return {
      outcome,
      screenAtSend,
      screenChanged: !!after && after.screen.frame !== screen.frame,
      ...after?.token,
    };
  }

  /** Runs inside the pane queue. It throws only before the key can be sent. */
  private async sendKeyToScreen(
    session: GuardedKeySession,
    terminal: TerminalInputState,
    key: TerminalKey,
    token: ScreenTokenParts,
    { allowScreenChange }: { allowScreenChange: boolean },
  ): Promise<WrittenKey | RefusedKey | { outcome: 'unconfirmed' }> {
    const target = { name: session.tmuxSessionName };
    const lifetime = AbortSignal.any([session.disposedSignal, terminal.signal]);
    const last = terminal.lastGuardedKey;
    if (last && performance.now() - last.at < MIN_GUARDED_KEY_GAP_MS)
      return guardedKey.refuseKey('too_fast');

    const noPersonActed = this.submitGuard(target);
    const hasDraft = () => this.humanPromptState.getState(target.name).phase === 'draft_active';
    if (hasDraft()) return guardedKey.refuseKey('unsent_input');

    const reading = await this.readScreen(session, terminal, target);
    lifetime.throwIfAborted();
    if (!reading) return guardedKey.refuseKey('not_running');
    const { screen, parts, token: current } = reading;
    const refuse = (reason: guardedKey.GuardedKeyRefusal, message?: string) =>
      guardedKey.refuseKey(reason, { message, screen: current });

    if (terminal.pendingPaste(screen.pane.paneId)) return refuse('unsent_input');
    if (parts.terminal !== token.terminal) return refuse('terminal_changed');
    if (screen.blocked) return refuse(screen.blocked);
    const otherInput = 'Other input reached the terminal after the screen was read.';
    if (parts.input !== token.input) return refuse('screen_changed', otherInput);
    if (!allowScreenChange && parts.screen !== token.screen) return refuse('screen_changed');
    if (!screen.canSearchScreen) return refuse('tmux_too_old');

    const readForeground = async () => {
      const state = await readForegroundState(
        this.executor,
        screen.pane,
        AbortSignal.any([lifetime, this.ttyShutdown.signal]),
        (pid, paneId) => pid === screen.panePid && paneId === screen.pane.paneId,
      );
      lifetime.throwIfAborted();
      this.ttyShutdown.signal.throwIfAborted();
      return state.kind === 'program' ? state.foregroundGroup : null;
    };
    const foreground = await readForeground();
    if (foreground === null || (await readForeground()) !== foreground)
      return refuse('no_agent_in_foreground');
    // Without the screen, because it can show the question or the command.
    if (await this.isPromptForUser(terminal, target, key.tmuxKeys, foreground))
      return guardedKey.refuseKey('prompt_open');
    lifetime.throwIfAborted();

    // No await from here to the dispatch.
    if (hasDraft() || terminal.pendingPaste(screen.pane.paneId)) return refuse('unsent_input');
    if (!noPersonActed()) return refuse('screen_changed', otherInput);
    const at = performance.now();
    terminal.recordPossibleWrite();
    session.signalInput();
    const textParts = allowScreenChange ? [] : guardedKey.findTextParts(screen);
    const sent = await this.ttyCommand(undefined, (signal) =>
      guardedKey.dispatchKey(this.executor, screen, key.tmuxKeys, textParts, signal),
    ).catch(() => ({ outcome: 'unconfirmed' as const }));
    // A token that was made during the dispatch can show the screen before the key.
    terminal.recordPossibleWrite();

    if (sent.outcome === 'refused') {
      const now = await this.readScreen(session, terminal, target).catch(() => null);
      if (!now) return guardedKey.refuseKey('not_running');
      const reason =
        now.parts.terminal !== token.terminal
          ? 'terminal_changed'
          : (now.screen.blocked ?? 'screen_changed');
      return guardedKey.refuseKey(reason, { screen: now.token });
    }
    this.humanPromptState.takePaneContinuation(target.name);
    terminal.recordGuardedKey({
      lifetimeId: session.lifetimeId,
      key: key.tmuxKeys.at(-1)!,
      at,
    });
    if (sent.outcome !== 'written') {
      logger.warn({ sessionName: target.name }, 'Guarded key was not confirmed');
      return { outcome: 'unconfirmed' };
    }
    const screenAtSend = sent.screen.frame === screen.frame ? 'same' : 'changed';
    return { outcome: 'written', screenAtSend, screen: sent.screen };
  }

  /** Null when tmux gave no clear answer. The token holds the input state from before the reading. */
  private async readScreen(
    session: GuardedKeySession,
    terminal: TerminalInputState,
    target: SessionTarget | PinnedPane,
  ): Promise<{ screen: PaneScreen; parts: ScreenTokenParts; token: TokenScreen } | null> {
    const { writeSequence } = terminal;
    const screen = await this.ttyCommand(session.disposedSignal, (signal) =>
      guardedKey.readPaneScreen(this.executor, target, signal),
    ).catch(() => null);
    this.ttyShutdown.signal.throwIfAborted();
    if (!screen || session.disposedSignal.aborted || terminal.signal.aborted) return null;
    const parts = guardedKey.screenTokenParts(session.lifetimeId, writeSequence, screen);
    const screenToken = guardedKey.formatScreenToken(parts);
    return { screen, parts, token: { screenToken, text: screen.text } };
  }

  /** Outside the pane queue, so that a person can type during this time. */
  private async waitForScreenChange(
    session: GuardedKeySession,
    terminal: TerminalInputState,
    before: PaneScreen,
  ) {
    const deadline = performance.now() + SCREEN_CHANGE_TIMEOUT_MS;
    while (true) {
      const now = await this.readScreen(session, terminal, before.pane).catch(() => null);
      if (!now || now.screen.identity !== before.identity) return null;
      if (now.screen.frame !== before.frame || performance.now() >= deadline) return now;
      await new Promise((resolve) => setTimeout(resolve, SCREEN_CHANGE_INTERVAL_MS));
    }
  }

  async deliverGuarded(
    target: SessionTarget,
    text: string,
    options: DeliveryOptions,
    quietSnapshot: HumanPromptQuietSnapshot | undefined,
    mutationFence?: GuardedDeliveryMutationFence,
  ): Promise<GuardedDeliveryResult> {
    const firstMutationGuard = () => {
      // Cancellation, prompt release, and claim mutation form one synchronous commit boundary.
      if (mutationFence && !mutationFence.canStartMutation()) return false;
      if (quietSnapshot && !this.humanPromptState.releaseIfQuiet(target.name, quietSnapshot))
        return false;
      mutationFence?.markMutationStarted();
      return true;
    };
    return this.runDelivery(target, text, { ...options, firstMutationGuard }, (guard, effective) =>
      deliveryMod.deliverGuarded(
        this.executor,
        this.gap,
        guard.destination,
        text,
        effective,
        guard,
        this.submitGuard(target),
      ),
    );
  }

  private runDelivery<T, O extends Omit<DeliveryOptions, 'agentId'>>(
    target: GuestSessionRef,
    text: string,
    options: O,
    send: (guard: DeliveryGuard, effective: O) => Promise<T>,
  ): Promise<T> {
    const guest = !options.humanPrompt && options.requireForegroundProgram === false;
    const protection =
      options.requireForegroundProgram === false ? undefined : options.protectedDelivery;
    let guard: DeliveryGuard | undefined;
    let draft: symbol | undefined;
    const sameDraft = () =>
      !draft || this.humanPromptState.isCurrentDraftTarget(target.name, draft);
    const protectedDelivery = protection && {
      signal: AbortSignal.any([protection.signal, this.ttyShutdown.signal]),
      allowRecovery: options.failureNotice ? false : protection.allowRecovery,
      isCurrent: (started: boolean) => protection.isCurrent(started) && sameDraft(),
    };
    const pending = this.runPaneOperation(
      target,
      async (terminal) => {
        const pasteOnly = options.submitKeys?.length === 0;
        const humanSubmit = options.humanPrompt && !pasteOnly;
        const binding = guest ? await this.bindGuestPane(target, terminal) : undefined;
        const pinned =
          binding?.pane ??
          (humanSubmit && terminal.pendingPaste()
            ? await this.tryPinPane(target, terminal.signal)
            : undefined);
        if (protection) draft = this.humanPromptState.captureDraftTarget(target.name);
        const personal = options.humanPrompt || options.directReply;
        const destination = () => guard?.destination ?? target;
        const operatorCheck = personal
          ? undefined
          : this.checkOperatorHold(terminal, options, destination);
        const choosePromptCheck = () => {
          if (options.directReply) return this.checkReply(terminal, target, options);
          if (options.humanPrompt)
            return this.checkPersonalMessage(terminal, target, options, destination);
          if (guest) return operatorCheck;
          return this.checkPromptHold(terminal, target, options, operatorCheck, destination);
        };
        const assertPaneAvailable = (paneId?: string) => {
          const pending = terminal.pendingPaste(paneId);
          if (
            pending === 'interrupted' ||
            (pending === 'stopped' && (guest || options.directReply))
          )
            throw new deliveryMod.InterruptedPasteError();
          // `checkPromptHold` decides on it.
          if (pending === 'stopped') return;
          if (options.failureNotice && pending)
            throw new Error('Failure notice would submit pending paste-only input');
        };
        guard = new deliveryMod.DeliveryGuard(
          this.executor,
          pinned ?? target,
          { ...options, protectedDelivery },
          protection ? () => this.humanPromptState.takePaneContinuation(target.name) : undefined,
          options.humanPrompt || guest
            ? AbortSignal.any([terminal.signal, this.ttyShutdown.signal])
            : terminal.signal,
          options.humanPrompt ? undefined : assertPaneAvailable,
          binding?.verify,
          choosePromptCheck(),
        );
        try {
          await guard.check('entry');
          const pending = terminal.pendingPaste(guard.paneId);
          return await send(guard, this.applyFollowNoteGate(options, pending));
        } catch (error) {
          if (guard.writePossible) throw error;
          if (error instanceof deliveryMod.PromptHeldError && error.reason !== 'operator_input')
            throw error;
          if (operatorCheck && deliveryMod.canWaitForClearPrompt(error)) {
            terminal.recordPromptNotClear();
            throw new deliveryMod.PromptHeldError();
          }
          if (personal || !deliveryMod.isUnreadableTerminal(error)) throw error;
          if (this.isPromptUnresolved(terminal, target)) {
            terminal.postponePromptCheck();
            throw new deliveryMod.PromptHeldError('provider_prompt');
          }
          const draftBox = this.draftBox(terminal, target);
          if (terminal.pendingPaste(guard.paneId) === 'stopped' || draftBox !== undefined) {
            terminal.recordUnsentText(draftBox?.marker ?? options.inputPromptMarker);
            throw new deliveryMod.PromptHeldError('unsent_text');
          }
          throw error;
        } finally {
          if (binding?.pane.inputPossible)
            terminal.recordGuestInput(binding.pane.paneId, binding.lifetime);
          // A failed paste can still leave text for the next operation in the pane FIFO.
          if (
            !options.humanPrompt &&
            guard.pastePossible &&
            !guard.submitKeysSucceeded &&
            !guard.stopped
          ) {
            const kind = pendingPasteKind(pasteOnly, options.outsideText, text);
            terminal.recordPaste(guard.paneId, kind, binding?.lifetime);
          }
          if (guard.submitted) terminal.recordSubmission(guard.paneId, binding?.lifetime);
          if (guard.stopped && guard.pastePossible) terminal.recordPaste(guard.paneId, 'stopped');
          if (guard.submitted && personal) terminal.requestHoldCheck(HUMAN_DRAFT_IDLE_GRACE_MS);
        }
      },
      {
        endsDraft: () =>
          Boolean(
            !guest &&
              guard?.writePossible &&
              sameDraft() &&
              (protection || changesComposer(options)),
          ),
        admissionSignal: protectedDelivery?.signal,
        preserveContinuation: guest || Boolean(protection),
      },
    );
    if (!protectedDelivery) return pending;
    const { signal } = protectedDelivery;
    return pending.catch((error: unknown) => {
      if (!guard && signal.aborted && error === signal.reason) {
        throw new deliveryMod.ForegroundUnavailableError({
          kind: 'unavailable',
          step: 'tmux',
          reason: 'cancelled',
          elapsedMs: 0,
        });
      }
      throw error;
    });
  }

  /**
   * The one place that lets an automatic message into a terminal while the provider can wait for a
   * person. It runs inside the pane queue directly before each write. A prompt can still open
   * between the answer of the provider and the write.
   */
  private checkPromptHold(
    terminal: TerminalInputState,
    target: SessionTarget,
    options: Omit<DeliveryOptions, 'agentId'>,
    operatorCheck: deliveryMod.PromptHoldCheck | undefined,
    destination: () => SessionTarget | PinnedPane,
  ): deliveryMod.PromptHoldCheck | undefined {
    if (!this.providerPrompt) return operatorCheck;
    // The queue of the recipient keeps the order with the messages that wait already.
    if (options.refuseDuringHold && (terminal.promptHold || terminal.hasLine))
      throw new deliveryMod.PromptHeldError('provider_prompt');
    const { inputPromptMarker } = options;
    const read = this.promptReader(terminal, target, options);
    const isOpen = (reading: PromptReading) =>
      this.recordPromptState(terminal, target, reading, inputPromptMarker);
    // This delivery is the one that a person released over a menu.
    let passesMenu = false;
    // The first write consumes the hold. Keep its IDs through the final Enter.
    let releasedIds: readonly string[] | undefined;
    const requireReadable = terminal.releasedOnReadableLog;
    const mayContinue = (reading: PromptReading) => {
      // The watcher may already have retired the last ID. An unreadable log could
      // now hide its successor even though there is no cached prompt to return.
      if (requireReadable && !reading.state.logComplete) {
        if (reading.state.kind === 'waiting') {
          isOpen(reading);
          return false;
        }
        terminal.recordOpenPrompt({
          isReported: true,
          fromScreen: true,
          logPromptIds: [],
          screenMenu: reading.state.kind !== 'clear' && terminal.promptHold?.screenMenu,
          inputPromptMarker,
        });
        return false;
      }
      return (
        (passesMenu && coversPrompt(releasedIds, reading.state, requireReadable)) ||
        !isOpen(reading)
      );
    };
    const verifyPrompt = async (foregroundGroup: number) => {
      const isTyping =
        terminal.promptHold && this.humanPromptState.getState(target.name).phase === 'draft_active';
      if (isTyping) {
        terminal.postponePromptCheck();
        throw new deliveryMod.PromptHeldError('provider_prompt');
      }
      const reading = await read(foregroundGroup);
      const hold = terminal.promptHold;
      if (
        hold?.releasedOverMenu &&
        coversPrompt(hold.logPromptIds, reading.state, requireReadable)
      ) {
        passesMenu = true;
        releasedIds = hold.logPromptIds;
      }
      if (!mayContinue(reading)) throw new deliveryMod.PromptHeldError('provider_prompt');
      return reading.state;
    };
    let draftVerified = false;
    const verifyNoTextLeft = async (foregroundGroup: number) => {
      await verifyPrompt(foregroundGroup);
      const screen = await this.readPromptScreen(terminal, destination());
      if (screen && isInputBoxEmpty(terminal, inputPromptMarker, screen))
        return terminal.endStoppedPaste(screen.pane.paneId);
      terminal.recordUnsentText(inputPromptMarker);
      throw new deliveryMod.PromptHeldError('unsent_text');
    };
    return {
      get passesMenu() {
        return passesMenu;
      },
      end: () => {
        operatorCheck?.end();
        if (draftVerified) terminal.draftEndUnproven = false;
        terminal.recheckPermissionOnDelivery = false;
        terminal.releasedOnReadableLog = false;
        terminal.endPromptHold();
      },
      verify: async (stage, foregroundGroup) => {
        const pane = destination();
        const paneId = 'paneId' in pane ? pane.paneId : undefined;
        if (foregroundGroup !== undefined && terminal.pendingPaste(paneId) === 'stopped')
          await verifyNoTextLeft(foregroundGroup);
        await operatorCheck?.verify(stage);
        // The next check comes directly before the first write.
        if (stage === 'entry' || foregroundGroup === undefined) return;
        const before = this.humanPromptState.getState(target.name);
        // Not every writer waits in the queue, so an open draft counts here too. It needs no reading.
        const isDrafting = before.phase === 'draft_active';
        const box = isDrafting
          ? this.providerPrompt?.inputBox?.(target)
          : this.draftBox(terminal, target);
        const state = await verifyPrompt(foregroundGroup);
        if (!isDrafting && state.kind === 'unknown' && state.allowUnknownDraft) return;
        // A provider can take the key and leave the draft. Consume the proof only when
        // the first write is authorized, so a cancelled delivery cannot waive the next check.
        if (box === undefined) return;
        const screen = box && !isDrafting && (await this.readPromptScreen(terminal, pane));
        if (
          !box ||
          !screen ||
          !('paneId' in pane) ||
          ('pid' in pane && pane.pid !== screen.panePid) ||
          !this.humanPromptState.sameInput(target.name, before) ||
          !this.sameInputBox(target, box) ||
          !isInputBoxEmpty(terminal, box.marker, screen)
        ) {
          // The draft can be over already, for example a digit that answered a prompt.
          terminal.recordUnsentText(box?.marker, isDrafting && !terminal.promptHold);
          throw new deliveryMod.PromptHeldError('unsent_text');
        }
        draftVerified = true;
      },
      canGoOn: async (foregroundGroup) => mayContinue(await read(foregroundGroup)),
      verifyBeforeRefusal: async (foregroundGroup) => {
        await verifyPrompt(foregroundGroup);
      },
    };
  }

  private draftBox(terminal: TerminalInputState, target: SessionTarget) {
    return terminal.draftEndUnproven ? this.providerPrompt?.inputBox?.(target) : undefined;
  }

  hasUnprovenDraft(name: string): boolean {
    const terminal = this.humanPromptState.findTerminalInput(name);
    return !!terminal && this.draftBox(terminal, { name }) !== undefined;
  }

  private sameInputBox(target: SessionTarget, box: ProviderInputBox): boolean {
    const current = this.providerPrompt?.inputBox?.(target);
    return current?.sessionId === box.sessionId && current.marker === box.marker;
  }

  /** For one delivery. */
  private promptReader(
    terminal: TerminalInputState,
    target: SessionTarget,
    { protectedDelivery }: Pick<DeliveryOptions, 'protectedDelivery'>,
  ): (foregroundGroup: number | undefined) => Promise<PromptReading> {
    // The first write consumes the hold. A release must never exempt the later Enter.
    const recheck = terminal.recheckPermissionOnDelivery || terminal.promptHold?.released === true;
    let isReadable = true;
    return async (foregroundGroup) => {
      if (!isReadable) return UNKNOWN_READING;
      const signal = protectedDelivery?.signal;
      const reading = await this.readPromptState(terminal, target, foregroundGroup, signal);
      isReadable = recheck || canAskAgain(reading.state);
      return reading;
    };
  }

  /** For one delivery of a person. True while a prompt can be open. */
  private personalPromptReader(
    terminal: TerminalInputState,
    target: SessionTarget,
  ): (foregroundGroup?: number) => Promise<boolean> {
    let isReadable = true;
    return async (foregroundGroup) => {
      if (!this.providerPrompt) return false;
      const reading = isReadable
        ? await this.readPromptOfProgram(terminal, target, foregroundGroup)
        : UNKNOWN_READING;
      if (!reading) return false;
      isReadable = canAskAgain(reading.state);
      return this.recordPromptState(terminal, target, reading);
    };
  }

  /** A message of a person is never the answer to a prompt. */
  private checkPersonalMessage(
    terminal: TerminalInputState,
    target: SessionTarget,
    options: Omit<DeliveryOptions, 'agentId'>,
    destination: () => SessionTarget | PinnedPane,
  ): deliveryMod.PromptHoldCheck {
    const inputCheck = options.refuseVisibleInput
      ? this.checkVisibleInput(terminal, options, destination)
      : undefined;
    const isPromptOpen = options.refuseOpenPrompt && this.personalPromptReader(terminal, target);
    return {
      end: () => undefined,
      verify: async (stage, foregroundGroup) => {
        // The next check comes directly before the first write.
        if (stage === 'entry') return;
        if (isPromptOpen && (await isPromptOpen(foregroundGroup)))
          throw new deliveryMod.PromptNotClearError('provider_prompt');
        await inputCheck?.verify(stage);
      },
      canGoOn: async (foregroundGroup) => !isPromptOpen || !(await isPromptOpen(foregroundGroup)),
    };
  }

  /**
   * True when the operator must not send these keys. A menu that a person opened needs no answer of
   * the user. In a menu of a screen that can confirm something, the operator can still move, and
   * leave it with the keys that the screen offers for that.
   */
  private async isPromptForUser(
    terminal: TerminalInputState,
    target: SessionTarget,
    keys: readonly string[],
    foregroundGroup?: number,
  ): Promise<boolean> {
    if (!this.providerPrompt) return false;
    const reading = await this.readPromptOfProgram(terminal, target, foregroundGroup);
    if (!reading) return false;
    // It can close a question that is over.
    this.recordPromptState(terminal, target, reading);
    const { state } = reading;
    if (state.kind === 'waiting' && state.prompt !== 'dialog open') {
      const onlyMoves =
        state.fromScreen &&
        state.prompt === 'other' &&
        keys.every((key) => isNavigationKey(key) || state.leaveKeys?.includes(key));
      if (!onlyMoves) return true;
    }
    return (
      this.providerPrompt.findOpenQuestion(target) !== undefined ||
      (state.kind === 'unknown' && this.permissionMarks(target).length > 0)
    );
  }

  /** Undefined when the shell has the terminal: then no prompt of the provider can be open. */
  private async readPromptOfProgram(
    terminal: TerminalInputState,
    target: SessionTarget,
    foregroundGroup?: number,
  ): Promise<PromptReading | undefined> {
    if (foregroundGroup !== undefined)
      return this.readPromptState(terminal, target, foregroundGroup);
    const signal = AbortSignal.any([terminal.signal, this.ttyShutdown.signal]);
    const foreground = await readForegroundState(this.executor, target, signal);
    if (foreground.kind === 'shell') return undefined;
    return this.readPromptState(
      terminal,
      target,
      foreground.kind === 'program' ? foreground.foregroundGroup : undefined,
    );
  }

  /**
   * The reply to a question closes its picker with Escape and then sends text. It may answer only
   * this question, so another prompt refuses it or stops it. So does an unknown state: the Escape can
   * bring the permission prompt of a sub-agent to the front, and an Enter would approve it.
   */
  private checkReply(
    terminal: TerminalInputState,
    target: SessionTarget,
    options: Omit<DeliveryOptions, 'agentId'>,
  ): deliveryMod.PromptHoldCheck | undefined {
    const { providerPrompt } = this;
    if (!providerPrompt) return undefined;
    const read = this.promptReader(terminal, target, options);
    let answeredId: string | undefined;
    return {
      end: () => undefined,
      verify: async (stage, foregroundGroup) => {
        // The next check comes directly before the first write.
        if (stage === 'entry') return;
        const { state, questionId } = await read(foregroundGroup);
        if (!isQuestion(state)) throw new deliveryMod.PromptNotClearError('provider_prompt');
        answeredId = questionId;
      },
      canGoOn: async (foregroundGroup) => {
        const { state } = await read(foregroundGroup);
        // The provider can still report the picker that the Escape just closed.
        if (state.kind !== 'clear' && !isQuestion(state)) return false;
        const question = providerPrompt.findOpenQuestion(target);
        return !question || question.id === answeredId;
      },
    };
  }

  private async readPromptState(
    terminal: TerminalInputState,
    target: SessionTarget,
    foregroundGroup: number | undefined,
    signal?: AbortSignal,
  ): Promise<PromptReading> {
    if (!this.providerPrompt) return UNKNOWN_READING;
    const questionId = this.providerPrompt.findOpenQuestion(target)?.id;
    const signals = [terminal.signal, this.ttyShutdown.signal, ...(signal ? [signal] : [])];
    const askedAt = performance.now();
    const state = await this.providerPrompt.read(target, foregroundGroup, AbortSignal.any(signals));
    this.ttyShutdown.signal.throwIfAborted();
    terminal.signal.throwIfAborted();
    this.providerPrompt.observePermissions?.(target, state, askedAt);
    // Another prompt can be open while the hook of the question still runs.
    if (isQuestion(state) && questionId !== undefined) terminal.seenQuestionId = questionId;
    return { state, questionId };
  }

  logPromptIds(sessionId: string): string[] {
    return this.providerPrompt?.logPrompts?.(sessionId).map((entry) => entry.requestId) ?? [];
  }

  permissionMarks(target: SessionTarget): readonly PermissionMark[] {
    return this.providerPrompt?.permissionMarks?.(target) ?? [];
  }

  /** Records the answer of the provider. Returns true while a prompt can be open. */
  private recordPromptState(
    terminal: TerminalInputState,
    target: SessionTarget,
    { state, questionId }: PromptReading,
    inputPromptMarker?: string,
  ): boolean {
    const { providerPrompt } = this;
    if (!providerPrompt) return false;
    // Read after the request, because a question can open or end during it.
    const question = providerPrompt.findOpenQuestion(target);
    const hold = terminal.promptHold;
    if (state.kind === 'waiting') {
      const { fromScreen } = state;
      const marks =
        !fromScreen && (state.prompt === 'permission prompt' || (isQuestion(state) && question))
          ? this.permissionMarks(target)
          : [];
      // A refused chat or key must not take back the release over this menu.
      if (
        !(
          fromScreen &&
          hold?.releasedOverMenu &&
          coversPrompt(hold.logPromptIds, state, terminal.releasedOnReadableLog)
        )
      )
        terminal.recordOpenPrompt({
          isReported: true,
          fromScreen,
          screenMenu:
            state.screen === 'unknown'
              ? hold?.screenMenu
              : state.screen === 'waiting' || (fromScreen && !state.logPromptIds),
          logPromptIds: state.logPromptIds,
          permissionIds: marks.length ? marks.map((mark) => mark.requestId) : undefined,
          inputPromptMarker,
        });
      return true;
    }
    if (state.kind === 'clear') {
      terminal.recordPromptOver();
      if (!question) return false;
      // `busy` can also mean that the picker did not open yet. No elapsed time proves the opposite.
      const isOver = state.activity === 'idle' || terminal.seenQuestionId === question.id;
      if (question.id === questionId && isOver) {
        providerPrompt.closeQuestion(target, question);
        return false;
      }
      terminal.recordOpenPrompt({ isReported: false, inputPromptMarker });
      return true;
    }
    const marks = this.permissionMarks(target);
    if (
      (state.logComplete && hold?.logPromptIds && !hold.screenMenu) ||
      (hold?.permissionIds && !marks.some((mark) => hold.permissionIds?.includes(mark.requestId)))
    )
      terminal.recordPromptOver();
    const reported = terminal.promptHold?.isReported ?? false;
    if (!question && !marks.length && (!reported || hold?.released)) return false;
    terminal.recordOpenPrompt({
      isReported: reported,
      permissionIds: reported
        ? hold?.permissionIds
        : marks.length
          ? marks.map((mark) => mark.requestId)
          : undefined,
      fromScreen: hold?.fromScreen,
      screenMenu: hold?.screenMenu,
      logPromptIds: hold?.logPromptIds,
      inputPromptMarker,
    });
    return true;
  }

  /** The last known state still holds messages. */
  private isPromptUnresolved(terminal: TerminalInputState, target: SessionTarget): boolean {
    const hold = terminal.promptHold;
    if (!hold || hold.released) return false;
    return (
      hold.isReported ||
      !!this.providerPrompt?.findOpenQuestion(target) ||
      this.permissionMarks(target).length > 0
    );
  }

  /**
   * A person wants to send the waiting messages now. Returns false while the provider reports an open
   * prompt, or while a recent question has no known end. A menu that only the screen shows does not
   * refuse a person who was warned about it. Otherwise the holds are released.
   */
  async releaseHolds(target: SessionTarget, options?: ReleaseOptions): Promise<boolean> {
    const before = this.humanPromptState.getState(target.name);
    return this.runPaneOperation(
      target,
      async (terminal) => {
        const { providerPrompt } = this;
        let logComplete: boolean | undefined;
        if (providerPrompt) {
          const reading = (await this.readPromptOfProgram(terminal, target)) ?? UNKNOWN_READING;
          if (!this.humanPromptState.sameInput(target.name, before)) return false;
          const { state, questionId } = reading;
          if (
            options?.logPromptIds?.length &&
            !options.draftWarningShown &&
            (before.phase === 'draft_active' || this.draftBox(terminal, target) !== undefined)
          )
            return false;
          logComplete = state.logComplete;
          if (state.kind === 'waiting') {
            if (!state.fromScreen) return false;
            // Also when refused, so that the page shows the menu and can warn about it.
            this.recordPromptState(terminal, target, reading);
            if (!options?.menuWarningShown || !coversPrompt(options.logPromptIds, state))
              return false;
          }
          const question = providerPrompt.findOpenQuestion(target);
          const isClear = state.kind === 'clear' && question?.id === questionId;
          if (question && !isClear && question.expiresAt > Date.now()) return false;
          if (
            state.kind === 'unknown' &&
            (this.permissionMarks(target).length || options?.permissionMarks?.length)
          ) {
            if (
              !options?.permissionWarningShown ||
              !options.permissionMarks?.length ||
              !providerPrompt.releasePermissions?.(target, options.permissionMarks)
            )
              return false;
            terminal.recheckPermissionOnDelivery = true;
          }
          if (question) providerPrompt.closeQuestion(target, question);
          if (state.kind === 'waiting' && state.logPromptIds)
            providerPrompt.releaseUncertain?.(target, state.logPromptIds);
        }
        if (!this.humanPromptState.sameInput(target.name, before)) return false;
        terminal.releaseHolds(options, logComplete);
        return true;
      },
      { preserveContinuation: true, recordsOwnWrites: true },
    );
  }

  /**
   * Call when the time for the next check came, but nothing that waits may go out. Without a delivery
   * nobody else would end a released hold, or see that the prompt is over or that the text of a
   * draft or a stopped delivery is gone.
   */
  settleHoldWithoutDelivery({ name }: SessionTarget): void {
    const terminal = this.humanPromptState.findTerminalInput(name);
    terminal?.endReleasedHolds();
    if (!terminal?.promptHold) return;
    if (terminal.pendingPaste() === 'stopped' || this.draftBox(terminal, { name }) !== undefined)
      this.checkInputBox(name);
    else if (terminal.promptHold.reason === 'unsent_text' && !terminal.hasReportedPrompt)
      terminal.endPromptHold();
    else this.runCheck(this.endAnsweredPromptHold({ name }));
  }

  /** `unknown` never ends the hold. The next event or the 30 s timer asks again. */
  private endAnsweredPromptHold(target: SessionTarget): Promise<void> {
    return this.runPaneOperation(
      target,
      async (terminal) => {
        const reading = (await this.readPromptOfProgram(terminal, target)) ?? UNKNOWN_READING;
        if (this.recordPromptState(terminal, target, reading)) return;
        // A waiting notice still needs the hold if typing began during the read.
        if (
          terminal.promptHold?.logPromptIds &&
          this.humanPromptState.getState(target.name).phase === 'draft_active'
        )
          return;
        if (
          reading.state.kind === 'clear' ||
          (reading.state.kind === 'unknown' &&
            ((reading.state.logComplete && terminal.promptHold?.logPromptIds) ||
              terminal.promptHold?.permissionIds))
        )
          terminal.endPromptHold();
        else terminal.postponePromptCheck();
      },
      { preserveContinuation: true, recordsOwnWrites: true },
    );
  }

  /**
   * A key that answers the prompt of the provider can look like the start of a draft. When the
   * provider then has no open prompt, an empty input box proves that no draft is left. It also
   * proves that the text of a stopped delivery is gone. Both must end although nothing waits.
   */
  private followAnsweredPrompt(name: string): void {
    clearTimeout(this.answeredPromptTimers.get(name));
    this.answeredPromptTimers.delete(name);
    const terminal = this.humanPromptState.findTerminalInput(name);
    if (this.closing || !terminal) return;
    const checkAt =
      terminal.promptHold && this.canEndDraft(terminal, name)
        ? terminal.nextCheckAt
        : terminal.boxCheckAt;
    if (checkAt === undefined) return;
    const delayMs = Math.max(
      0,
      Math.ceil(Math.max(checkAt, terminal.keyQuietUntil) - performance.now()),
    );
    const timer = setTimeout(() => {
      this.answeredPromptTimers.delete(name);
      this.checkInputBox(name);
    }, delayMs);
    timer.unref?.();
    this.answeredPromptTimers.set(name, timer);
  }

  private checkInputBox(name: string): void {
    this.runCheck(this.readBoxAfterPrompt({ name }));
  }

  private runCheck(check: Promise<void>): void {
    void check.catch((error: unknown) =>
      logger.debug(
        { error: error instanceof Error ? error.name : typeof error },
        'Could not check the terminal after a prompt',
      ),
    );
  }

  private canEndDraft(terminal: TerminalInputState, name: string): boolean {
    return (
      (terminal.keyCanHaveAnswered || isKnownPromptBox(terminal.promptHold?.inputPromptMarker)) &&
      this.humanPromptState.getState(name).phase === 'draft_active'
    );
  }

  private readBoxAfterPrompt(target: SessionTarget): Promise<void> {
    return this.runPaneOperation(
      target,
      async (terminal) => {
        // A key came in between, or the timer was a fraction of a millisecond early.
        const quietMs = terminal.keyQuietUntil - performance.now();
        if (quietMs > 0) return terminal.requestPromptCheck(quietMs);
        terminal.takeBoxCheck();
        const hasDraft = this.canEndDraft(terminal, target.name);
        if (!hasDraft) terminal.keyCanHaveAnswered = false;
        const hasStoppedText = terminal.pendingPaste() === 'stopped';
        const box = terminal.promptHold ? this.draftBox(terminal, target) : undefined;
        if (!hasDraft && !hasStoppedText && box === undefined) return;
        const launch =
          hasDraft && box === undefined ? this.providerPrompt?.inputBox?.(target) : box;
        const marker = launch?.marker ?? terminal.promptHold?.inputPromptMarker;
        const before = this.humanPromptState.getState(target.name);
        const { generation } = before;
        const reading = (await this.readPromptOfProgram(terminal, target)) ?? UNKNOWN_READING;
        if (
          hasDraft &&
          terminal.logAnswerEnded(this.humanPromptState.getState(target.name)) &&
          this.humanPromptState.endDraft(target.name, generation)
        ) {
          // A picker ending says nothing about text left by a stopped paste.
          terminal.recordEmptyBox(false);
          return;
        }
        if (this.recordPromptState(terminal, target, reading)) return;
        const isClear = reading.state.kind === 'clear';
        if (!isClear && !hasStoppedText && box === undefined) return terminal.postponePromptCheck();
        const screen = await this.readPromptScreen(terminal, target);
        if (
          !screen ||
          launch === null ||
          (launch && !this.sameInputBox(target, launch)) ||
          !this.humanPromptState.sameInput(target.name, before) ||
          !isInputBoxEmpty(terminal, marker, screen)
        ) {
          if (terminal.promptHold && (terminal.pendingPaste() === 'stopped' || box !== undefined))
            terminal.recordUnsentText(marker);
          else terminal.postponePromptCheck();
          return;
        }
        terminal.endStoppedPaste(screen.pane.paneId);
        if (!hasDraft || (isClear && this.humanPromptState.endDraft(target.name, generation)))
          terminal.recordEmptyBox(hasStoppedText || box !== undefined);
        else terminal.postponePromptCheck();
      },
      { preserveContinuation: true, recordsOwnWrites: true },
    );
  }

  /** Runs inside the pane queue, where no other key can come between the check and the write. */
  private checkOperatorHold(
    terminal: TerminalInputState,
    options: Omit<DeliveryOptions, 'agentId'>,
    destination: () => SessionTarget | PinnedPane,
  ): deliveryMod.PromptHoldCheck | undefined {
    const hold = terminal.operatorHold;
    if (!hold) return undefined;
    if (options.refuseDuringHold || performance.now() < hold.until)
      throw new deliveryMod.PromptHeldError();
    const pending = terminal.pendingPaste();
    if (pending && pending !== 'stopped') {
      terminal.recordPromptNotClear();
      throw new deliveryMod.PromptHeldError();
    }
    const marker = options.inputPromptMarker;
    return {
      end: () => terminal.endOperatorHold(),
      verify: async () => {
        // A person can release the hold during the checks.
        const current = terminal.operatorHold;
        if (!current) return;
        const target = destination();
        const screen = await this.readPromptScreen(terminal, target);
        const clear =
          screen &&
          !screen.blocked &&
          !terminal.pendingPaste() &&
          this.humanPromptState.getState(target.name).phase !== 'draft_active' &&
          (canReadPromptBox(marker, screen.text.split('\n'))
            ? isPromptBoxClear(marker, screen)
            : current.turnStarted);
        if (!clear) throw new deliveryMod.PromptHeldError();
      },
    };
  }

  /**
   * For a message that a person sends now. It never waits, and it goes out when nobody can tell what
   * the prompt shows. The hold stays as it is.
   */
  private checkVisibleInput(
    terminal: TerminalInputState,
    { inputPromptMarker: marker }: Omit<DeliveryOptions, 'agentId'>,
    destination: () => SessionTarget | PinnedPane,
  ): deliveryMod.PromptHoldCheck {
    return {
      end: () => undefined,
      verify: async (stage) => {
        // The next check comes directly before the first write.
        const hasUnsentText = terminal.pendingPaste() === 'stopped';
        if (stage === 'entry' || !isKnownPromptBox(marker)) return;
        if (!hasUnsentText && !terminal.operatorHold) return;
        const target = destination();
        // A key that answered the prompt can look like a draft, so a draft does not excuse the text.
        const hasDraft = () =>
          !hasUnsentText && this.humanPromptState.getState(target.name).phase === 'draft_active';
        if (hasDraft()) return;
        const screen = await this.readPromptScreen(terminal, target);
        if (screen && !screen.blocked && !hasDraft() && showsPromptInput(marker, screen))
          throw new deliveryMod.PromptNotClearError(
            hasUnsentText ? 'unsent_text' : 'operator_input',
          );
      },
    };
  }

  private async readPromptScreen(terminal: TerminalInputState, target: SessionTarget | PinnedPane) {
    const screen = await this.ttyCommand(terminal.signal, (signal) =>
      guardedKey.readPaneScreen(this.executor, target, signal),
    ).catch(() => null);
    this.ttyShutdown.signal.throwIfAborted();
    terminal.signal.throwIfAborted();
    return screen;
  }

  /**
   * Repeats an automatic delivery that `PromptHeldError` refused, until it ran, failed in another
   * way or the terminal ended.
   */
  async deliverAfterHold<T>(target: SessionTarget, attempt: () => Promise<T>): Promise<T> {
    const terminal = this.humanPromptState.captureTerminalInput(target.name);
    const notice = terminal.addWaitingNotice();
    try {
      while (true) {
        await this.humanPromptState.waitForTurn(target.name, notice, terminal.signal);
        terminal.signal.throwIfAborted();
        try {
          return await attempt();
        } catch (error) {
          if (!(error instanceof deliveryMod.PromptHeldError)) throw error;
        }
      }
    } finally {
      notice.end();
    }
  }

  // Must be created inside the pane operation: human input bumps these counters before its
  // keys queue behind the pane lock, so a change means a human acted during this delivery.
  private submitGuard(target: SessionTarget): SubmitGuard {
    const before = this.humanPromptState.getState(target.name);
    return () => this.humanPromptState.sameInput(target.name, before);
  }

  // The typed note applies to the whole line, including pastes from earlier receipts.
  private applyFollowNoteGate<T extends Omit<DeliveryOptions, 'agentId'>>(
    options: T,
    pending: ReturnType<TerminalInputState['pendingPaste']>,
  ): T {
    if (
      options.followNote === true &&
      (options.outsideText === true ||
        (pending && pending !== 'eligible') ||
        !this.settingsService.getFollowNoteEnabled())
    ) {
      return { ...options, followNote: false };
    }
    return options;
  }

  private runPaneOperation<T>(
    target: SessionTarget,
    operation: (terminal: TerminalInputState, previousContinuation?: symbol) => Promise<T> | T,
    {
      endsDraft,
      admissionSignal,
      preserveContinuation = false,
      recordsOwnWrites = false,
      fromPerson = false,
      submits = false,
      isDigit = false,
    }: PaneOperationOptions = {},
  ): Promise<T> {
    if (this.closing) return Promise.reject(new TerminalIOClosingError());

    const key = sanitizeTmuxSessionName(target.name);
    if (!key) return Promise.reject(new Error('Tmux session name must contain a safe character'));

    const terminal = this.humanPromptState.captureTerminalInput(key);
    const queue = this.paneDeliveryStates.get(key) ?? new SerialQueue();
    this.paneDeliveryStates.set(key, queue);
    return queue
      .run(async () => {
        terminal.signal.throwIfAborted();
        if (!recordsOwnWrites) terminal.recordPossibleWrite();
        try {
          return await operation(
            terminal,
            preserveContinuation ? undefined : this.humanPromptState.takePaneContinuation(key),
          );
        } finally {
          // A token that was made during the operation can show a screen before its last write.
          if (!recordsOwnWrites) terminal.recordPossibleWrite();
          if (fromPerson)
            terminal.recordPersonKey(
              isDigit && this.providerPrompt !== undefined,
              this.humanPromptState.getState(key),
            );
          if (submits) terminal.requestHoldCheck(HUMAN_DRAFT_IDLE_GRACE_MS);
          else if (fromPerson) terminal.requestPromptCheck(HUMAN_DRAFT_IDLE_GRACE_MS);
          if (!terminal.signal.aborted && endsDraft?.())
            this.humanPromptState.invalidateDraftTarget(key);
        }
      }, admissionSignal)
      .finally(() => {
        if (queue.idle && this.paneDeliveryStates.get(key) === queue)
          this.paneDeliveryStates.delete(key);
      });
  }
}

class InMemorySendGap implements SendGap {
  private lastByAgent = new Map<string, number>();
  private tailByAgent = new Map<string, Promise<void>>();
  private expiryByAgent = new Map<string, NodeJS.Timeout>();
  private destroyed = false;

  async ensureGap(agentId: string, minMs = 500): Promise<void> {
    const prev = this.tailByAgent.get(agentId) ?? Promise.resolve();

    const next = prev.then(async () => {
      const now = Date.now();
      const last = this.lastByAgent.get(agentId) ?? 0;
      const delta = now - last;
      if (delta < minMs) {
        await new Promise((r) => setTimeout(r, minMs - delta));
      }
      this.lastByAgent.set(agentId, Date.now());
    });

    const tail = next.catch(() => {});
    this.tailByAgent.set(agentId, tail);
    void tail.finally(() => {
      if (this.tailByAgent.get(agentId) === tail) this.tailByAgent.delete(agentId);
      if (this.destroyed) return;
      const existingExpiry = this.expiryByAgent.get(agentId);
      if (existingExpiry) clearTimeout(existingExpiry);
      const expiry = setTimeout(
        () => {
          this.lastByAgent.delete(agentId);
          this.expiryByAgent.delete(agentId);
        },
        5 * 60 * 1000,
      );
      expiry.unref();
      this.expiryByAgent.set(agentId, expiry);
    });
    return next;
  }

  clear(): void {
    this.destroyed = true;
    for (const expiry of this.expiryByAgent.values()) clearTimeout(expiry);
    this.expiryByAgent.clear();
    this.lastByAgent.clear();
    this.tailByAgent.clear();
  }
}

function pendingPasteKind(pasteOnly: boolean, outsideText: boolean | undefined, text: string) {
  if (!pasteOnly) return 'interrupted';
  if (outsideText !== false || deliveryMod.startsWithCommand(text)) return 'no-note';
  return 'eligible';
}

function coversPrompt(
  ids: readonly string[] | undefined,
  state: ProviderPromptState,
  requireReadable = false,
): boolean {
  if (requireReadable && !state.logComplete) return false;
  if (state.kind === 'clear') return false;
  if (state.kind === 'unknown') return !state.logComplete || !ids?.length;
  return state.logPromptIds ? state.logPromptIds.every((id) => ids?.includes(id)) : !ids?.length;
}

function isQuestion(state: ProviderPromptState): boolean {
  return state.kind === 'waiting' && state.prompt === 'input needed';
}

/**
 * After a request to a provider without an answer, ask no second time in this delivery: it can cost
 * the whole time limit. A reading of the screen is cheap, and it often fails while a program starts.
 */
function canAskAgain(state: ProviderPromptState): boolean {
  return state.kind !== 'unknown' || state.fromScreen === true;
}

/** Such a key can choose an entry of a prompt without Enter. */
function isSingleDigit(keys: readonly string[]): boolean {
  return /^\d$/.test(keys.at(-1) ?? '');
}

/** Also true for a box where a stopped delivery left text before. */
function isInputBoxEmpty(
  terminal: TerminalInputState,
  marker: string | undefined,
  screen: PaneScreen,
): boolean {
  const pending = terminal.pendingPaste(screen.pane.paneId);
  if (screen.blocked || (pending && pending !== 'stopped')) return false;
  return marker === undefined ? isAnyPromptBoxClear(screen) : isPromptBoxClear(marker, screen);
}

function changesComposer(options: Pick<DeliveryOptions, 'submitKeys' | 'preKeys'>): boolean {
  return (options.submitKeys ?? ['Enter']).length > 0 || replacesDraft(options.preKeys ?? []);
}
