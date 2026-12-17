import { replacesDraft } from '../../utils/control-keys';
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
  CreateSessionOptions,
  CaptureResult,
  CursorPosition,
  HealthResult,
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
import * as deliveryMod from './delivery';
import type { DeliveryGuard, SendGap, SubmitGuard } from './delivery';
import { TypeCommandFailedError } from './delivery';
import { quoteShellArg } from './quote-shell-arg';
import {
  HumanPromptStateService,
  type HumanPromptQuietSnapshot,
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
  private readonly ttyShutdown = new AbortController();
  private readonly ttyProcesses = new Set<Promise<unknown>>();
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
  ) {
    this.gap = new InMemorySendGap();
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.closing = true;
    this.ttyShutdown.abort(new TerminalIOClosingError());
    this.destroyed = true;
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

  async sessionExists(target: SessionTarget, signal?: AbortSignal): Promise<boolean> {
    return lifecycle.sessionExists(this.executor, target, signal);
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
    return lifecycle.createSession(this.executor, name, [], {
      cwd: options?.cwd ?? process.cwd(),
      env: options?.env,
    });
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

  async getCursorPosition(target: SessionTarget): Promise<CursorPosition | null> {
    return capture.getCursorPosition(this.executor, target);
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

  async healthCheck(target: SessionTarget): Promise<HealthResult> {
    return monitoring.healthCheck(this.executor, target);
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
      const result = await this.healthCheck({ name: monitor.sessionName });
      if (!this.isActiveMonitor(monitor, state)) return;
      if (result.alive) {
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
      const cliExited = result.alive;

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
        return operation({
          previousContinuation,
          checkpoint: () => {
            terminal.signal.throwIfAborted();
            return this.humanPromptState.rememberPaneContinuation(target.name);
          },
          snapshot: (paneId) =>
            capture.composerSnapshot(this.executor, paneId, commandBudget()).catch(() => null),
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
      undefined,
      signal,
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
  ): Promise<void> {
    const input = lifetime && ttyControlKey(keys);
    // A closed or disposed TTY operation must not invalidate a restored draft.
    const admission = this.ttyAdmission(lifetime);
    return this.runPaneOperation(
      target,
      async (terminal) => {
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
      () => !admission?.aborted && replacesDraft(keys),
      admission,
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
      () => !admission?.aborted && replacesDraft(keys),
      admission,
    );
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
        const assertPaneAvailable = (paneId?: string) => {
          const pending = terminal.pendingPaste(paneId);
          if (pending === 'interrupted') throw new deliveryMod.InterruptedPasteError();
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
        );
        await guard.check('entry');
        try {
          const pending = terminal.pendingPaste(guard.paneId);
          return await send(guard, this.applyFollowNoteGate(options, pending));
        } finally {
          if (binding?.pane.inputPossible)
            terminal.recordGuestInput(binding.pane.paneId, binding.lifetime);
          // A failed paste can still leave text for the next operation in the pane FIFO.
          if (!options.humanPrompt && guard.pastePossible && !guard.submitKeysSucceeded) {
            const kind = pendingPasteKind(pasteOnly, options.outsideText, text);
            terminal.recordPaste(guard.paneId, kind, binding?.lifetime);
          }
          if (guard.submitted) terminal.recordSubmission(guard.paneId, binding?.lifetime);
        }
      },
      () =>
        Boolean(
          !guest && guard?.writePossible && sameDraft() && (protection || changesComposer(options)),
        ),
      protectedDelivery?.signal,
      guest || Boolean(protection),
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

  // Must be created inside the pane operation: human input bumps these counters before its
  // keys queue behind the pane lock, so a change means a human acted during this delivery.
  private submitGuard(target: SessionTarget): SubmitGuard {
    const before = this.humanPromptState.getState(target.name);
    return () => {
      const now = this.humanPromptState.getState(target.name);
      return (
        now.generation === before.generation && now.executedInputEpoch === before.executedInputEpoch
      );
    };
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
    endsDraft?: () => boolean,
    admissionSignal?: AbortSignal,
    preserveContinuation = false,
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
        try {
          return await operation(
            terminal,
            preserveContinuation ? undefined : this.humanPromptState.takePaneContinuation(key),
          );
        } finally {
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

function changesComposer(options: Pick<DeliveryOptions, 'submitKeys' | 'preKeys'>): boolean {
  return (options.submitKeys ?? ['Enter']).length > 0 || replacesDraft(options.preKeys ?? []);
}
