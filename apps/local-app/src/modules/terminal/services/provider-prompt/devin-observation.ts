import {
  DEVIN_CLOCK_SKEW_MS,
  type DevinCall,
  type DevinHooks,
  type LogPrompt,
  type LogPromptEnd,
} from '../../../hooks/services/log-prompt';
import type { PendingAskUserQuestionService } from '../../../hooks/services/pending-ask-user-question.service';
import type { PromptSnapshot } from '../../../session-reader/open-prompts/types';
import type { ProviderPromptState } from './provider-prompt.port';

type Waiting = Extract<ProviderPromptState, { kind: 'waiting' }>;

/** Anonymous permission hooks have distinct timestamps and no result can name them. */
function key(call: DevinCall): string | number {
  return call.id ?? call.firedAtMs;
}

/** One terminal run. The same hook or log record can be read again after its menu closed. */
export class DevinObservation {
  private readonly calls = new Map<string | number, DevinCall>();
  private readonly closedThrough = new Map<string | number, number>();
  private readonly seen = new Map<DevinCall['kind'], DevinCall>();
  private menu?: Waiting;
  private revision = 0;
  private lastEnd = 0;
  private providerSessionId?: string;
  private readonly questions = new Map<string, LogPrompt>();
  private readonly results = new Map<string, LogPromptEnd>();
  private resumed?: LogPrompt;
  needsEmptyBox = false;

  constructor(
    readonly sessionId: string,
    readonly lifetimeId?: string,
  ) {}

  observeCall(call: DevinCall): void {
    const id = key(call);
    const previous = this.calls.get(id);
    const latest = previous?.firedAtMs ?? this.closedThrough.get(id);
    if (latest !== undefined && call.firedAtMs <= latest) return;
    if (previous && this.seen.get(previous.kind) === previous) this.seen.delete(previous.kind);
    this.calls.set(id, call);
    this.revision++;
  }

  /** The time of a result in the log needs `skewMs`. Hooks share one clock, so they are exact. */
  endCall(id: string, atMs: number, skewMs = DEVIN_CLOCK_SKEW_MS): void {
    const call = this.calls.get(id);
    if (!call || atMs + skewMs < call.firedAtMs) return;
    if (this.seen.get(call.kind) === call) this.seen.delete(call.kind);
    // A capture already in flight can still show this call's menu, never its successor.
    this.lastEnd++;
    this.calls.delete(id);
    this.closedThrough.set(id, atMs + skewMs);
  }

  observeHooks(hooks?: DevinHooks): void {
    if (!hooks) return;
    for (const call of hooks.calls) this.observeCall(call);
    for (const post of hooks.posts) this.endCall(post.id, post.firedAtMs, 0);
  }

  get sawQuestion(): boolean {
    return this.menu?.prompt === 'input needed' || this.seen.has('question');
  }

  get unmatchedQuestion(): boolean {
    return (
      !this.seen.has('question') &&
      [...this.calls.values()].some((call) => call.kind === 'question')
    );
  }

  get watchesQuestion(): boolean {
    return !!this.resumed || this.sawQuestion || this.unmatchedQuestion;
  }

  observeLog(providerSessionId: string, snapshot: PromptSnapshot, createdAt: number): void {
    this.providerSessionId = providerSessionId;
    this.resumed = undefined;
    for (const prompt of snapshot.open) {
      const [id] = JSON.parse(prompt.id);
      if (prompt.createdAt < createdAt && !this.calls.has(id)) {
        if (!this.closedThrough.has(id)) this.resumed = prompt;
        continue;
      }
      this.observeCall({ kind: 'question', id, firedAtMs: prompt.createdAt });
      if (this.calls.has(id)) this.questions.set(id, prompt);
    }
    for (const [id, at] of snapshot.devinResults ?? []) this.endCall(id, at);
    for (const [requestId, result] of snapshot.ended) this.results.set(requestId, result);
  }

  publish(store: PendingAskUserQuestionService): void {
    if (!this.providerSessionId) return;
    for (const [id] of this.questions) if (!this.calls.has(id)) this.questions.delete(id);
    const open = [...this.questions.values()];
    for (const entry of store.getLogEntries(this.sessionId)) {
      if (!this.results.has(entry.requestId) && !open.some((prompt) => prompt.id === entry.id))
        this.results.set(entry.requestId, null);
    }
    store.reconcileLog(this.sessionId, 'devin', this.providerSessionId, open, this.results);
    this.results.clear();
  }

  get waiting(): Waiting | undefined {
    if (this.menu) return this.menu;
    // A hook alone cannot confirm a permission menu to the permission watcher.
    if (this.calls.size) return { kind: 'waiting', prompt: 'other' };
    return undefined;
  }

  /** A screen has no call ID. Repeated readings of one menu can account for only one call. */
  private matchMenu(prompt: Waiting['prompt']): void {
    const kind =
      prompt === 'permission prompt'
        ? 'permission'
        : prompt === 'input needed'
          ? 'question'
          : undefined;
    if (!kind || this.seen.has(kind)) return;
    let oldest: DevinCall | undefined;
    for (const call of this.calls.values()) {
      if (call.kind === kind && (!oldest || call.firedAtMs < oldest.firedAtMs)) oldest = call;
    }
    if (oldest) this.seen.set(kind, oldest);
  }

  /** A watcher outside the pane queue can observe another call or menu during a capture. */
  begin() {
    const revision = this.revision;
    const lastEnd = this.lastEnd;
    return (screen: ProviderPromptState): ProviderPromptState => {
      if (screen.kind === 'waiting') {
        if (revision === this.revision && lastEnd === this.lastEnd) {
          if (screen.prompt === 'input needed' && this.resumed) {
            const [id] = JSON.parse(this.resumed.id);
            this.observeCall({ kind: 'question', id, firedAtMs: this.resumed.createdAt });
            if (this.calls.has(id)) this.questions.set(id, this.resumed);
            this.resumed = undefined;
          }
          this.matchMenu(screen.prompt);
        }
        this.menu = screen;
        this.revision++;
      } else if (screen.kind === 'clear' && revision === this.revision) {
        this.menu = undefined;
        for (const call of this.seen.values()) {
          const id = key(call);
          if (this.calls.get(id) !== call) continue;
          this.calls.delete(id);
          this.closedThrough.set(id, call.firedAtMs);
        }
        this.seen.clear();
      }
      const waiting = this.waiting;
      // The list follows the visible permission, even when another call still blocks writes.
      if (waiting && screen.kind !== 'waiting')
        return {
          ...waiting,
          screen: screen.kind === 'clear' && revision === this.revision ? 'clear' : 'unknown',
        };
      return waiting ?? screen;
    };
  }
}
