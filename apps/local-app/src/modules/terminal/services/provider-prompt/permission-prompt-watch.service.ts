import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type { EventPayload } from '../../../events/catalog';
import { OnCatalogEvent } from '../../../events/catalog/on-catalog-event';
import {
  SESSION_HOOK_SIGNAL,
  type SessionHookSignal,
} from '../../../events/signals/session-turn-signals';
import {
  PendingAskUserQuestionService,
  STATE_LAG_MS,
  type PermissionRequestState,
  type PendingAskUserQuestionEntry,
} from '../../../hooks/services/pending-ask-user-question.service';
import { ProcessExecutor } from '../process-executor/process-executor.port';
import { readForegroundState } from '../terminal-io/foreground';
import type { FrameEvent } from '../terminal-session/terminal-frame-stream';
import type { TerminalSession } from '../terminal-session/terminal-session';
import { TerminalSessionRegistry } from '../terminal-session/terminal-session-registry';
import {
  ProviderPromptPort,
  UNKNOWN_PROMPT_STATE,
  type ProviderPromptState,
} from './provider-prompt.port';

/** After the last hook of a candidate. The last one decides. */
const CONFIRM_AFTER_MS = [STATE_LAG_MS, 3000, 6000] as const;
const DECIDE_AFTER_MS = CONFIRM_AFTER_MS[2];
/** Claude has drawn its screen by then. */
const SETTLE_MS = 1000;
const MIN_EVENT_INTERVAL_MS = 5000;
/** After an answer that says nothing. */
const RECHECK_UNKNOWN_AFTER_MS = [5000, 15_000] as const;

/** All times are on the clock of `performance.now()`. */
interface Watch {
  readonly sessionId: string;
  /** One run of the session. A restored session has the same ID and another terminal. */
  readonly terminal: TerminalSession;
  readonly stop: AbortController;
  isReading: boolean;
  timer?: NodeJS.Timeout;
  lastAskedAt: number;
  /** Present while a prompt is open. */
  open?: OpenWatch;
}

interface OpenWatch {
  readonly stopListening: () => void;
  /** The events that no request covers yet. */
  events: { first: number; last: number } | null;
  /** For an `idle` or `busy` that came too early after a hook. */
  recheckAt: number | null;
  recheckUnknownAt: number[];
}

/**
 * Asks Claude for the state of a session while the store has a permission request of it, and
 * reports the answer to the store. The provider names no agent, so the time of the hooks decides
 * for which requests an answer counts.
 *
 * It reads outside the pane queue, so it delays no key and no message. It never repeats on a timer:
 * each request belongs to a hook, an output, a change of activity, the opening of a prompt, or an
 * answer that did not count.
 * With no request in the store, a session has no timer and no listener here.
 */
@Injectable()
export class PermissionPromptWatchService implements OnModuleDestroy {
  private readonly lost = new Map<PendingAskUserQuestionEntry, AbortController>();
  private readonly watches = new Map<string, Watch>();
  /** The limit counts for one run of a terminal, also over several prompts. */
  private readonly lastEventRequestAt = new WeakMap<TerminalSession, number>();

  constructor(
    private readonly executor: ProcessExecutor,
    private readonly prompts: ProviderPromptPort,
    private readonly store: PendingAskUserQuestionService,
    private readonly terminals: TerminalSessionRegistry,
  ) {
    this.store.watchLostHooks((entry) => void this.checkLostHook(entry));
    this.store.watchQuestionEnds((entry) => {
      if (entry.provider === 'claude') this.lost.get(entry)?.abort();
    });
    this.store.watchPermissions((sessionId) => this.refresh(sessionId));
  }

  onModuleDestroy(): void {
    for (const stop of this.lost.values()) stop.abort();
    for (const watch of [...this.watches.values()]) this.end(watch);
  }

  private async checkLostHook(entry: PendingAskUserQuestionEntry): Promise<void> {
    const { sessionId } = entry;
    const terminal = this.terminals.get(sessionId);
    if (!terminal || terminal.disposedSignal.aborted) return;
    const stop = new AbortController();
    this.lost.set(entry, stop);
    terminal.disposedSignal.addEventListener('abort', () => stop.abort(), { signal: stop.signal });
    try {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, STATE_LAG_MS);
        timer.unref?.();
        stop.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      if (stop.signal.aborted) return;
      const state = await this.read({ terminal, stop });
      if (stop.signal.aborted || this.store.getOpenQuestion(sessionId) !== entry) return;
      if (state.kind === 'clear' && state.activity === 'idle')
        this.store.clearByToolUseId(sessionId, entry.toolUseId, 'not_open');
      if (state.kind === 'waiting' && state.prompt === 'input needed')
        this.store.confirmQuestion(entry);
    } finally {
      this.lost.delete(entry);
      stop.abort();
    }
  }

  @OnEvent(SESSION_HOOK_SIGNAL)
  onHook({ sessionId }: SessionHookSignal): void {
    this.noteEvent(this.watches.get(sessionId));
  }

  @OnCatalogEvent('session.activity.changed', { async: true })
  onActivity({ sessionId }: EventPayload<'session.activity.changed'>): void {
    this.noteEvent(this.watches.get(sessionId));
  }

  private noteEvent(watch: Watch | undefined): void {
    if (!watch?.open) return;
    const now = performance.now();
    watch.open.events = { first: watch.open.events?.first ?? now, last: now };
    this.schedule(watch);
  }

  /** Starts, adjusts or ends the watch after the requests in the store changed. */
  private refresh(sessionId: string): void {
    const requests = this.store.listPermissionRequests(sessionId);
    const known = this.watches.get(sessionId);
    if (requests.length === 0) {
      if (known) this.end(known);
      return;
    }
    const watch = known ?? this.start(sessionId);
    if (!watch) {
      // Nobody can see or confirm it.
      this.store.dropPermissionCandidate(sessionId, requests[0].requestId);
      return;
    }
    const isOpen = requests.some((request) => request.isOpen);
    if (isOpen) watch.open ??= this.listen(watch);
    else this.closeOpen(watch);
    this.schedule(watch);
  }

  private start(sessionId: string): Watch | undefined {
    const terminal = this.terminals.get(sessionId);
    if (!terminal || terminal.disposedSignal.aborted) return undefined;
    const watch: Watch = {
      sessionId,
      terminal,
      stop: new AbortController(),
      isReading: false,
      lastAskedAt: Number.NEGATIVE_INFINITY,
    };
    this.watches.set(sessionId, watch);
    const { signal } = watch.stop;
    terminal.disposedSignal.addEventListener('abort', () => this.end(watch), {
      once: true,
      signal,
    });
    return watch;
  }

  private end(watch: Watch): void {
    if (this.watches.get(watch.sessionId) === watch) this.watches.delete(watch.sessionId);
    clearTimeout(watch.timer);
    this.closeOpen(watch);
    watch.stop.abort();
  }

  private listen(watch: Watch): OpenWatch {
    const { stream } = watch.terminal;
    const onFrame = ({ type }: FrameEvent) => {
      if (type === 'data') this.noteEvent(watch);
    };
    stream.on('frame', onFrame);
    // Nobody listened while the request ran that opened the prompt. So its answer can be out of date,
    // and the opening asks for one more.
    const now = performance.now();
    return {
      stopListening: () => stream.off('frame', onFrame),
      events: { first: now, last: now },
      recheckAt: null,
      recheckUnknownAt: [],
    };
  }

  private closeOpen(watch: Watch): void {
    watch.open?.stopListening();
    watch.open = undefined;
  }

  private schedule(watch: Watch): void {
    clearTimeout(watch.timer);
    // The end of the reading calls this again.
    if (watch.isReading || watch.stop.signal.aborted) return;
    const dueAt = Math.min(...this.dueTimes(watch));
    if (dueAt === Number.POSITIVE_INFINITY) return;
    watch.timer = setTimeout(
      () => {
        // A timer can fire a moment before its time.
        if (performance.now() < dueAt) this.schedule(watch);
        else void this.ask(watch);
      },
      Math.max(0, Math.ceil(dueAt - performance.now())),
    );
    watch.timer.unref?.();
  }

  /** When the events that no request covers yet are due. */
  private eventDueAt({ terminal, open }: Watch): number | null {
    if (!open?.events) return null;
    const { first, last } = open.events;
    // Events that go on without a pause get a request in each interval.
    const settledAt = Math.min(last + SETTLE_MS, first + MIN_EVENT_INTERVAL_MS);
    const lastRequestAt = this.lastEventRequestAt.get(terminal);
    if (lastRequestAt === undefined) return settledAt;
    return Math.max(settledAt, lastRequestAt + MIN_EVENT_INTERVAL_MS);
  }

  private dueTimes(watch: Watch): number[] {
    const { sessionId, lastAskedAt, open } = watch;
    const times = this.store
      .listPermissionRequests(sessionId)
      .filter((request) => !request.isOpen)
      .flatMap(({ lastRequestAt }) => confirmTimes(lastRequestAt, lastAskedAt));
    if (open) {
      const eventDueAt = this.eventDueAt(watch);
      if (eventDueAt !== null) times.push(eventDueAt);
      if (open.recheckAt !== null) times.push(open.recheckAt);
      times.push(...open.recheckUnknownAt);
    }
    return times;
  }

  private async ask(watch: Watch): Promise<void> {
    const askedAt = performance.now();
    const repeatsUnknown = this.takeDue(watch, askedAt);
    watch.lastAskedAt = askedAt;
    watch.isReading = true;
    const state = await this.read(watch);
    watch.isReading = false;
    // The run ended, or nothing is left to ask for.
    if (watch.stop.signal.aborted) return;
    this.report(watch, state, askedAt, repeatsUnknown);
    this.schedule(watch);
  }

  /** Marks what this request covers. True when only an earlier `unknown` asked for it. */
  private takeDue(watch: Watch, now: number): boolean {
    const { open } = watch;
    if (!open) return false;
    const eventDueAt = this.eventDueAt(watch);
    const isForEvent = eventDueAt !== null && eventDueAt <= now;
    if (isForEvent) this.lastEventRequestAt.set(watch.terminal, now);
    if (open.events) {
      // The screen can still change after an event that is too new.
      if (now - open.events.last >= SETTLE_MS) open.events = null;
      else if (isForEvent) open.events = { first: now, last: open.events.last };
    }
    if (open.recheckAt !== null && open.recheckAt <= now) open.recheckAt = null;
    const later = open.recheckUnknownAt.filter((at) => at > now);
    const isRepeat = later.length < open.recheckUnknownAt.length;
    open.recheckUnknownAt = later;
    return isRepeat && !isForEvent;
  }

  private async read({
    terminal,
    stop,
  }: Pick<Watch, 'terminal' | 'stop'>): Promise<ProviderPromptState> {
    try {
      const target = { name: terminal.tmuxSessionName };
      const foreground = await readForegroundState(this.executor, target, stop.signal);
      if (foreground.kind !== 'program') return UNKNOWN_PROMPT_STATE;
      const state = await this.prompts.read(target, foreground.foregroundGroup, stop.signal);
      if (state.kind === 'waiting' && !state.fromScreen) {
        if (state.screen === 'clear') return { kind: 'clear', activity: 'busy' };
        if (state.screen === 'unknown') return UNKNOWN_PROMPT_STATE;
      }
      return state;
    } catch {
      return UNKNOWN_PROMPT_STATE;
    }
  }

  private report(
    watch: Watch,
    state: ProviderPromptState,
    askedAt: number,
    repeatsUnknown: boolean,
  ): void {
    const { sessionId } = watch;
    const isPermission = state.kind === 'waiting' && state.prompt === 'permission prompt';
    if (isPermission) this.store.confirmPermissions(sessionId, askedAt);
    for (const { requestId, isOpen, lastRequestAt } of this.store.listPermissionRequests(
      sessionId,
    )) {
      const age = askedAt - lastRequestAt;
      if (isOpen || age < STATE_LAG_MS) continue;
      if (isPermission) this.store.openPermission(sessionId, requestId);
      else if (age < DECIDE_AFTER_MS) continue;
      else if (state.kind === 'clear')
        this.store.dropPermissionCandidate(sessionId, requestId, askedAt);
      else this.store.openPermission(sessionId, requestId, true);
    }

    if (state.kind === 'clear') this.store.endPermissionsByState(sessionId, askedAt);
    else this.store.markPermissions(sessionId, !isPermission, askedAt);

    const { open } = watch;
    if (!open) return;
    if (state.kind !== 'unknown') open.recheckUnknownAt = [];
    else if (!repeatsUnknown) {
      const now = performance.now();
      open.recheckUnknownAt = RECHECK_UNKNOWN_AFTER_MS.map((after) => now + after);
    }
    open.recheckAt =
      state.kind === 'clear'
        ? lastHookAt(this.store.listPermissionRequests(sessionId)) + STATE_LAG_MS
        : null;
  }
}

/**
 * When to ask for a candidate. The request after the last of these times decides it. So when none is
 * left and the candidate is still there, it came after that request, and it needs an own one now.
 */
function confirmTimes(lastRequestAt: number, lastAskedAt: number): number[] {
  const times = CONFIRM_AFTER_MS.map((after) => lastRequestAt + after);
  const left = times.filter((at) => at > lastAskedAt);
  return left.length > 0 ? left : [lastAskedAt];
}

function lastHookAt(requests: readonly PermissionRequestState[]): number {
  return Math.max(
    ...requests.filter(({ isOpen }) => isOpen).map(({ lastRequestAt }) => lastRequestAt),
  );
}
