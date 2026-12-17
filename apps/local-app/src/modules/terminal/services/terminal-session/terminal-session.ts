import { randomUUID } from 'node:crypto';
import { TerminalFrameStream } from './terminal-frame-stream';
import { normalizeLineEndings, stripFinalLineEnding } from '../../utils/normalize-line-endings';
import { createMeaningfulOutputPredicate } from '../../utils/terminal-activity';
import type { HumanPromptStateService } from '../human-prompt-state.service';
import { DEFAULT_ACTIVITY_IDLE_TIMEOUT_MS } from '../../../settings/services/settings.constants';

export interface Dimensions {
  readonly cols: number;
  readonly rows: number;
}

export interface ActivityState {
  readonly lastDataAt: number | null;
  readonly lastInputAt: number | null;
  readonly busySince: number | null;
  readonly idleSince: number | null;
  readonly subscriberCount: number;
  readonly hasAuthority: boolean;
}

export interface TerminalIORef {
  captureHistory(
    target: { name: string },
    lines?: number,
    includeEscapes?: boolean,
  ): Promise<{ ok: boolean; output: string }>;
}

export interface TerminalSessionOptions {
  readonly sessionId: string;
  readonly tmuxSessionName: string;
  readonly idleAfterMs?: number;
  readonly normalizeCapturedLineEndings?: boolean;
  readonly humanPromptState?: HumanPromptStateService;
}

const ACTIVITY_SUPPRESSION_MS = 750;
export const MAX_HISTORY_IN_FLIGHT_BYTES = 1024 * 1024;

export class TerminalSession {
  // A restore can retain both the session ID and the replay epoch.
  readonly lifetimeId = randomUUID();
  readonly sessionId: string;
  readonly tmuxSessionName: string;
  readonly stream: TerminalFrameStream;

  private readonly subscribers = new Set<string>();
  private readonly reportedDimensions = new Map<string, Dimensions>();
  private authority: string | null = null;
  private writer = new AbortController();

  get writerToken(): AbortSignal {
    return this.writer.signal;
  }
  private lastDataAt: number | null = null;
  private lastInputAt: number | null = null;
  private busySince: number | null = null;
  private idleSince: number | null = null;
  private suppressActivityUntil = 0;
  private historyInFlight = false;
  private bufferedFrames: string[] = [];
  private bufferedFrameBytes = 0;
  private historyRequestGeneration = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly lifetime = new AbortController();
  readonly disposedSignal = this.lifetime.signal;
  private idleAfterMs: number;
  private readonly normalizeCapturedLineEndings: boolean;
  private io?: TerminalIORef;
  private readonly humanPromptState?: HumanPromptStateService;
  private readonly hasMeaningfulOutput = createMeaningfulOutputPredicate();

  constructor(options: TerminalSessionOptions) {
    this.sessionId = options.sessionId;
    this.tmuxSessionName = options.tmuxSessionName;
    this.idleAfterMs = this.resolveIdleTimeout(options.idleAfterMs);
    this.normalizeCapturedLineEndings = options.normalizeCapturedLineEndings === true;
    this.humanPromptState = options.humanPromptState;
    this.stream = new TerminalFrameStream();
  }

  subscribe(clientId: string): Dimensions | undefined {
    if (this.disposedSignal.aborted) return;

    this.subscribers.add(clientId);

    const dimensions =
      this.subscribers.size === 1 ? this.claimInitialAuthority(clientId) : undefined;
    if (dimensions) this.notifyInitialAuthority(clientId);

    this.stream.emit('frame', {
      type: 'subscribed',
      sessionId: this.sessionId,
      payload: { clientId },
    });
    return dimensions;
  }

  unsubscribe(clientId: string): Dimensions | undefined {
    this.subscribers.delete(clientId);
    this.reportedDimensions.delete(clientId);

    if (this.authority !== clientId) return;

    this.writer.abort();
    this.writer = new AbortController();
    this.authority = null;
    for (const next of this.subscribers) {
      const dimensions = this.reportedDimensions.get(next);
      if (!dimensions) continue;
      this.authority = next;
      this.notifyInitialAuthority(next);
      return dimensions;
    }
  }

  /**
   * Admit the latch winner before the seed settle so authority always belongs to a subscriber.
   * The gateway forwards the grant after wiring the listener and joining the terminal room.
   */
  claimInitialAuthority(clientId: string): Dimensions | undefined {
    if (this.disposedSignal.aborted || this.authority !== null) return;
    const dimensions = this.reportedDimensions.get(clientId);
    if (!dimensions) return;
    this.subscribers.add(clientId);
    this.authority = clientId;
    return dimensions;
  }

  /**
   * Announce an authority grant that was made without a steal, as a focus_changed frame. It has
   * three callers: the gateway forwards a latched grant AFTER wiring the frame listener and
   * joining the room ({@link claimInitialAuthority} grants silently because the frame would
   * otherwise be lost pre-wiring), {@link subscribe} announces a first-subscriber grant, and
   * {@link unsubscribe} announces a handover. No-ops unless `clientId` still holds authority — a
   * mid-subscribe steal or disconnect voids a latched grant.
   */
  notifyInitialAuthority(clientId: string): void {
    if (this.authority !== clientId) return;
    this.stream.emit('frame', {
      type: 'focus_changed',
      sessionId: this.sessionId,
      payload: { clientId, granted: true },
    });
  }

  claimAuthority(clientId: string): Dimensions | undefined {
    if (!this.subscribers.has(clientId)) return;

    const previous = this.authority;
    this.authority = clientId;

    if (previous !== clientId) {
      this.writer.abort();
      this.writer = new AbortController();
      this.stream.emit('frame', {
        type: 'focus_changed',
        sessionId: this.sessionId,
        payload: { clientId, granted: true, previousHolder: previous },
      });
    }

    return this.getAuthorityDimensions();
  }

  recordSubscribeDimensions(
    clientId: string,
    { cols, rows }: Partial<Dimensions>,
  ): Dimensions | undefined {
    if (this.disposedSignal.aborted) return;
    if (
      cols === undefined ||
      rows === undefined ||
      !Number.isInteger(cols) ||
      !Number.isInteger(rows) ||
      cols <= 0 ||
      rows <= 0
    )
      return;
    const dimensions = { cols, rows };
    this.reportedDimensions.set(clientId, dimensions);
    return this.authority === clientId ? dimensions : undefined;
  }

  resize(clientId: string, dimensions: Dimensions): Dimensions | undefined {
    if (!this.subscribers.has(clientId)) return;
    return this.recordSubscribeDimensions(clientId, dimensions);
  }

  suppressResizeActivity(): void {
    this.suppressActivityUntil = Date.now() + ACTIVITY_SUPPRESSION_MS;
  }

  bindIO(io: TerminalIORef): void {
    this.io = io;
  }

  async requestFullHistory(): Promise<void> {
    const generation = ++this.historyRequestGeneration;
    this.historyInFlight = true;

    if (this.io) {
      const result = await this.io.captureHistory({ name: this.tmuxSessionName });
      if (generation !== this.historyRequestGeneration) return;
      if (result.ok) {
        this.deliverFullHistory(this.normalizeCapturedOutput(result.output));
      } else {
        this.historyInFlight = false;
      }
    }
  }

  private normalizeCapturedOutput(output: string): string {
    const withoutTrailingLineEnding = stripFinalLineEnding(output);
    return this.normalizeCapturedLineEndings
      ? normalizeLineEndings(withoutTrailingLineEnding)
      : withoutTrailingLineEnding;
  }

  deliverFullHistory(ansi: string): void {
    this.stream.emit('frame', {
      type: 'full_history',
      sessionId: this.sessionId,
      payload: { ansi },
    });

    for (const frame of this.bufferedFrames) {
      this.stream.emit('frame', {
        type: 'data',
        sessionId: this.sessionId,
        payload: { data: frame },
      });
    }
    this.bufferedFrames = [];
    this.bufferedFrameBytes = 0;
    this.historyInFlight = false;
  }

  signalInput(): void {
    if (this.disposedSignal.aborted) return;
    this.humanPromptState?.recordExecutedInput(this.tmuxSessionName);
    this.lastInputAt = Date.now();
    this.markBusy();
  }

  pushFrame(data: string): void {
    if (this.disposedSignal.aborted) return;

    if (this.hasMeaningfulOutput(data) && Date.now() >= this.suppressActivityUntil) {
      this.lastDataAt = Date.now();
      this.markBusy();
    }

    if (this.historyInFlight) {
      const dataBytes = Buffer.byteLength(data, 'utf8');
      if (this.bufferedFrameBytes + dataBytes > MAX_HISTORY_IN_FLIGHT_BYTES) {
        this.bufferedFrames = [];
        this.bufferedFrameBytes = 0;
        void this.requestFullHistory();
        return;
      }
      this.bufferedFrames.push(data);
      this.bufferedFrameBytes += dataBytes;
      return;
    }

    this.stream.emit('frame', {
      type: 'data',
      sessionId: this.sessionId,
      payload: { data },
    });
  }

  markIdle(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.busySince !== null) {
      this.busySince = null;
      this.idleSince = Date.now();
    }
  }

  updateIdleTimeout(idleAfterMs?: number): void {
    const resolved = this.resolveIdleTimeout(idleAfterMs);
    if (resolved === this.idleAfterMs) return;
    this.idleAfterMs = resolved;
    if (this.idleTimer) {
      const lastActivityAt = Math.max(this.lastInputAt ?? -Infinity, this.lastDataAt ?? -Infinity);
      this.scheduleIdle(Math.max(0, lastActivityAt + this.idleAfterMs - Date.now()));
    }
  }

  private resolveIdleTimeout(idleAfterMs?: number): number {
    return idleAfterMs && idleAfterMs > 0 ? idleAfterMs : DEFAULT_ACTIVITY_IDLE_TIMEOUT_MS;
  }

  private markBusy(): void {
    if (this.busySince === null) {
      this.busySince = Date.now();
      this.idleSince = null;
    }
    this.scheduleIdle(this.idleAfterMs);
  }

  private scheduleIdle(delayMs: number): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.disposedSignal.aborted) this.markIdle();
    }, delayMs);
  }

  getActivityState(): ActivityState {
    return {
      lastDataAt: this.lastDataAt,
      lastInputAt: this.lastInputAt,
      busySince: this.busySince,
      idleSince: this.idleSince,
      subscriberCount: this.subscribers.size,
      hasAuthority: this.authority !== null,
    };
  }

  getReportedDimensions(clientId: string): Dimensions | undefined {
    return this.reportedDimensions.get(clientId);
  }

  getAuthorityDimensions(): Dimensions | undefined {
    return this.authority === null ? undefined : this.getReportedDimensions(this.authority);
  }

  getAuthority(): string | null {
    return this.authority;
  }

  hasSubscriber(clientId: string): boolean {
    return this.subscribers.has(clientId);
  }

  getSubscriberCount(): number {
    return this.subscribers.size;
  }

  dispose(): void {
    this.lifetime.abort();
    this.writer.abort();
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.subscribers.clear();
    this.reportedDimensions.clear();
    this.authority = null;
    this.bufferedFrames = [];
    this.bufferedFrameBytes = 0;
    this.stream.removeAllListeners();
  }
}
