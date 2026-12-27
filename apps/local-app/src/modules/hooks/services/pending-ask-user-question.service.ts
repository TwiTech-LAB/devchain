import type { LiveQuestion, QuestionAction } from '@devchain/shared';
import { randomUUID } from 'node:crypto';
import { EventsService } from '../../events/services/events.service';
import type { EventPayload } from '../../events/catalog';
import { OnCatalogEvent } from '../../events/catalog/on-catalog-event';
import { Injectable, Optional } from '@nestjs/common';
import { createLogger } from '../../../common/logging/logger';
import type { NormalizedAskUserQuestion } from '../../events/catalog/claude.hooks.ask_user_question.pending';
import type { ProjectChangeInput } from '../../project-changes/project-change-entry';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import { SessionRowStore } from '../../storage/sessions/session-row.store';
import type { DevinPromptHookEvent } from '../dtos/hook-event.dto';
import type { DevinCall, DevinHooks, LogPrompt, NativeQuestion, LogPromptEnd } from './log-prompt';

const logger = createLogger('PendingAskUserQuestionService');

/**
 * Without a waiting hook, a pending entry stays visible to the mobile poll for 30 min. Past that it is hidden from
 * {@link PendingAskUserQuestionService.getBySession} but stays in the store, so a turn held
 * open by a long wait still counts it ({@link PendingAskUserQuestionService.hasPendingQuestion}).
 */
export const PENDING_ASK_QUESTION_TTL_MS = 30 * 60 * 1000;

export const QUESTION_HOOK_TTL_MS = 24 * 60 * 60 * 1000;

export const ASK_QUESTION_DISMISS_DELAY_MS = 120;

/** A longer or a negative delay of a hook is not real: the system clock jumped. */
const MAX_HOOK_DELAY_MS = 10_000;
/** No real hook arrives later than this after an end, so an older end needs no memory. */
const END_MEMORY_MS = MAX_HOOK_DELAY_MS;
/** Requests of one agent that come this close together are one entry. */
const PERMISSION_JOIN_MS = 2000;
/** Claude still reports `busy` directly after the hook of a request. */
export const STATE_LAG_MS = 1000;
/** `Date.now()` has whole milliseconds, so two equal hook times can differ by 1 ms after the conversion. */
const CLOCK_DOUBT_MS = 2;

const MAX_SUBAGENT_TYPE_LENGTH = 80;
const MAX_TOOL_LENGTH = 200;

/** Why a pending prompt closed. */
export type NativePromptClearReason = Extract<
  ProjectChangeInput,
  { kind: 'native_prompt'; code: 'cleared' }
>['reason'];

/** Where the changes of a prompt are recorded. Read once, because the rows can go before it does. */
interface PromptScope {
  readonly projectId: string;
  readonly trackId: string | null;
  readonly agentId: string | null;
}

interface NativeIdentity {
  /** The same in the list, `get` and the change feed. Never used again. */
  readonly requestId: string;
  /** Starts with 1 and goes up with each visible change. */
  readonly revision: number;
  readonly provider: 'claude' | 'devin';
}

/** Shared by the open store and the run's request history. Never copy a live claim. */
interface NativeAnswerState {
  readonly requestId: string;
  revision: number;
  expiresAt: number;
  hook?: 'waiting' | 'lost';
  replyState?: 'sending' | 'uncertain' | 'answered' | 'failed';
  delegated: boolean;
  kept?: boolean;
  operatorAnswer?: LiveQuestion['operatorAnswer'];
  endReason?: NativePromptClearReason;
  result: LiveQuestion['result'];
  readonly receipts: Map<
    string,
    {
      actor: 'User' | 'Operator';
      input: QuestionAction;
      caller?: { kind: string; connectionId?: string };
    }
  >;
  readAt: number | null;
}

function answerState(expiresAt: number): NativeAnswerState {
  return {
    requestId: randomUUID(),
    revision: 1,
    expiresAt,
    readAt: null,
    delegated: false,
    result: null,
    receipts: new Map(),
  };
}

export interface PendingAskUserQuestionEntry extends NativeAnswerState {
  readonly kind: 'question';
  readonly provider: 'claude';
  uncertain?: boolean;
  projectId: string;
  agentId: string | null;
  sessionId: string;
  claudeSessionId: string;
  toolUseId: string;
  questions: NormalizedAskUserQuestion[];
  hadAnnotations?: boolean;
  createdAt: number;
  status: 'pending';
  /** Null when DevChain does not know the session. Then the prompt has no project changes. */
  readonly scope: PromptScope | null;
}

export interface PermissionSubagent {
  readonly id: string;
  readonly type: string;
}

/** A permission prompt of one agent, main or sub-agent. It has no detail of the tool call. */
export interface PendingPermissionEntry extends NativeIdentity {
  readonly kind: 'permission';
  readonly projectId: string;
  readonly agentId: string;
  readonly sessionId: string;
  /** Null for the main agent. */
  readonly subagent: PermissionSubagent | null;
  readonly tool: string;
  readonly requests: number;
  /** The prompt may still wait: the provider does not say so clearly. */
  readonly uncertain: boolean;
  /** Epoch ms of the first hook. */
  readonly createdAt: number;
  readonly scope: PromptScope;
}

interface LogIdentity {
  requestId: string;
  revision: number;
  id: string;
  providerSessionId: string;
  uncertain: boolean;
  provider: string;
  sessionId: string;
  projectId: string;
  agentId: string | null;
  scope: PromptScope;
  createdAt: number;
  subagent: PermissionSubagent | null;
}

type LogQuestion = LogIdentity & { kind: 'question'; question: NativeQuestion };
export type OpenCodeQuestionEntry = LogQuestion & NativeAnswerState & { provider: 'opencode' };
type TerminalQuestionEntry = LogQuestion & NativeAnswerState & { provider: 'codex' | 'devin' };
type LogEntry =
  | LogQuestion
  | OpenCodeQuestionEntry
  | TerminalQuestionEntry
  | (LogIdentity & { kind: 'permission'; tool: string; requests: number });

export type ProviderQuestionEntry =
  | PendingAskUserQuestionEntry
  | OpenCodeQuestionEntry
  | TerminalQuestionEntry;
export type NativePromptEntry = PendingAskUserQuestionEntry | PendingPermissionEntry | LogEntry;
type QuestionEndWatcher = (
  entry: ProviderQuestionEntry,
  reason: NativePromptClearReason,
  result?: LogPromptEnd,
) => void;

interface DevinRun {
  startedAt: string;
  providerSessionId: string;
  calls: Map<string, DevinCall>;
  posts: Map<string, number>;
}

export interface PermissionRequest {
  provider?: PendingPermissionEntry['provider'];
  sessionId: string;
  subagent: PermissionSubagent | null;
  tool: string;
  /** Epoch ms of the hook. Without it, the arrival counts. */
  firedAtMs?: number;
}

/** A candidate or an open prompt of one agent. */
export interface PermissionRequestState {
  readonly requestId: string;
  readonly isOpen: boolean;
  /** `performance.now()` at the last hook. */
  readonly lastRequestAt: number;
}

/** One hook of a request. */
interface RequestHook {
  /** On the monotonic clock. */
  readonly at: number;
  /** Epoch ms. */
  readonly firedAtMs: number;
  readonly tool: string;
}

export interface PermissionMark {
  readonly requestId: string;
  readonly requests: number;
}

interface PermissionState {
  /** Monotonic start of the confirming read. */
  confirmedAt?: number;
  /** A delayed reply cannot undo a person's release. */
  releasedAt?: number;
  entry: PendingPermissionEntry;
  /** False for a candidate, which nobody sees. */
  isOpen: boolean;
  /** The hooks that count for this prompt. A late end can lie between two of them. */
  readonly hooks: RequestHook[];
}

/** Who can answer a native prompt now. */
export function nativeAnswerBy(
  entry: NativePromptEntry,
  now: number = Date.now(),
): 'user' | 'operator' | 'terminal' {
  if (
    !('receipts' in entry) ||
    entry.provider === 'codex' ||
    entry.provider === 'devin' ||
    (entry.provider === 'opencode' && (entry.hook !== 'waiting' || entry.uncertain)) ||
    entry.endReason ||
    entry.expiresAt <= now ||
    entry.hook === 'lost' ||
    entry.replyState
  )
    return 'terminal';
  return entry.delegated ? 'operator' : 'user';
}

/** The delay of a hook, or null when it is not real. */
function hookDelay(firedAtMs: number): number | null {
  const delay = Date.now() - firedAtMs;
  return delay >= 0 && delay <= MAX_HOOK_DELAY_MS ? delay : null;
}

/**
 * DevChain can read a transcript long after its last line, so each long delay is real. Null when the
 * line has no time or a time in the future.
 */
function transcriptDelay(atMs: number | null): number | null {
  return atMs === null || atMs > Date.now() ? null : Date.now() - atMs;
}

/** False for the same time and in doubt. */
function isOlder(requestAt: number, endAt: number): boolean {
  return endAt - requestAt >= CLOCK_DOUBT_MS;
}

function lastRequestAt({ hooks }: PermissionState): number {
  return hooks.reduce((last, { at }) => Math.max(last, at), Number.NEGATIVE_INFINITY);
}

function cleanLabel(text: string, maxLength: number): string {
  return [...text.replace(/\p{Cc}/gu, '')].slice(0, maxLength).join('');
}

const endKey = (sessionId: string, subagentId: string | null) =>
  JSON.stringify([sessionId, subagentId]);

export type PendingAskUserQuestionItem = Pick<
  PendingAskUserQuestionEntry,
  'toolUseId' | 'questions' | 'createdAt' | 'expiresAt'
>;

export function toPendingAskUserQuestionItem({
  toolUseId,
  questions,
  createdAt,
  expiresAt,
}: PendingAskUserQuestionEntry): PendingAskUserQuestionItem {
  return { toolUseId, questions, createdAt, expiresAt };
}

export interface SetPendingAskUserQuestionInput {
  projectId: string;
  agentId: string | null;
  sessionId: string;
  claudeSessionId: string;
  toolUseId: string;
  questions: NormalizedAskUserQuestion[];
  hadAnnotations?: boolean;
  /** Epoch ms of the hook. Without it, the arrival counts. */
  firedAtMs?: number;
  /** Injectable clock for deterministic tests. Defaults to Date.now(). */
  now?: number;
}

/**
 * A missing log entry stays pending until an exact end, a warned release of an uncertain
 * prompt or the end of the session. Claude hooks and mobile replies use separate maps.
 *
 * Claude has one question for the main agent and one permission prompt for each agent.
 * A Claude question ends on replacement, PostToolUse (terminal answer), when the turn of the main agent ends
 * (reported by `TerminalActivityService`, which also covers a lost PostToolUse), when the provider or a person
 * says that no prompt is open (`TerminalIOService`), on delivered user answers, and on
 * `session.stopped` / `session.crashed`. Time never deletes it.
 *
 * A permission prompt starts as a candidate, because many requests end without a person.
 *
 * Hooks and the ends of turns can arrive late, twice or in the wrong order. So each opening and each
 * end has a time on the monotonic clock. An end closes only what is older, and it refuses an older
 * opening that arrives after it. Only this store compares the times: the others report what they saw.
 * In doubt the prompt stays, and a later sign ends it.
 *
 * Every opening and every end records one project change when the prompt has a scope.
 */
@Injectable()
export class PendingAskUserQuestionService {
  // PostToolUse can end a question before Devin appends the answer to its log.
  private readonly devinReceipts = new Map<string, Map<string, TerminalQuestionEntry>>();
  private readonly devinRuns = new Map<string, DevinRun>();
  private readonly logs = new Map<string, Map<string, LogEntry>>();
  private readonly entries = new Map<string, PendingAskUserQuestionEntry>();
  /** When the hook of a question ran, on the monotonic clock. */
  private readonly openedAt = new WeakMap<PendingAskUserQuestionEntry, number>();

  /** Questions that ended with their turn, or because the provider showed no prompt any more. */
  private readonly dismissed = new WeakSet<PendingAskUserQuestionEntry>();

  /** By session, and then by the ID of the sub-agent. Null is the main agent. */
  private readonly permissions = new Map<string, Map<string | null, PermissionState>>();

  /** The last end of a session (by its ID) or of an agent (by `endKey`), on the monotonic clock. */
  private readonly ends = new Map<string, number>();
  /** By session, on the monotonic clock. See `doubtPermissions`. */
  private readonly doubtedAt = new Map<string, number>();

  private readonly questionEnds = new Set<QuestionEndWatcher>();
  private readonly lostHooks = new Set<(entry: PendingAskUserQuestionEntry) => void>();
  private readonly sessionEnds = new Set<(sessionId: string) => void>();
  private readonly endWatchers = new Set<(sessionId: string) => void>();
  private readonly startWatchers = new Set<(entry: NativePromptEntry) => void>();
  private readonly permissionEnds = new Set<(sessionId: string) => void>();
  private readonly permissionWatchers = new Set<(sessionId: string) => void>();

  // Only one picker can be open in a session. Remember IDs, not the contents of
  // superseded or closed pickers, so a delayed hook cannot displace their successor.
  private readonly seen = new Map<string, Set<string>>();

  constructor(
    @Optional() private readonly sessionRows?: SessionRowStore,
    @Optional() private readonly journal: ProjectChangeJournal = new ProjectChangeJournal(),
    @Optional() private readonly events?: EventsService,
  ) {}

  /** A restore can reuse the same session ID. Discard cursors even if no prompt was open. */
  watchSessionEnds(watcher: (sessionId: string) => void): () => void {
    this.sessionEnds.add(watcher);
    return () => this.sessionEnds.delete(watcher);
  }

  watchQuestionEnds(watcher: QuestionEndWatcher): void {
    this.questionEnds.add(watcher);
  }

  watchLostHooks(watcher: (entry: PendingAskUserQuestionEntry) => void): void {
    this.lostHooks.add(watcher);
  }

  canAttachHook(entry: PendingAskUserQuestionEntry, firedAtMs: number): boolean {
    return (
      this.entries.get(entry.sessionId) === entry &&
      !entry.replyState &&
      entry.hook !== 'lost' &&
      firedAtMs >= entry.createdAt &&
      hookDelay(firedAtMs) !== null
    );
  }

  setHook(entry: ProviderQuestionEntry, hook: 'waiting' | 'lost'): void {
    if (!this.isOpen(entry) || entry.hook === hook) return;
    entry.hook = hook;
    if (hook === 'lost') entry.delegated = false;
    const lost = hook === 'lost' && !entry.replyState;
    if (entry.provider === 'claude') {
      // After a claim the phone still shows the state of the answer.
      if (hook === 'waiting') entry.expiresAt = entry.createdAt + QUESTION_HOOK_TTL_MS;
      else if (lost) entry.expiresAt = entry.createdAt + PENDING_ASK_QUESTION_TTL_MS;
      if (lost) entry.uncertain = true;
    }
    this.changed(entry);
    if (entry.provider === 'claude') {
      this.hint(entry);
      if (lost) for (const watcher of this.lostHooks) watcher(entry);
    }
  }

  confirmQuestion(entry: PendingAskUserQuestionEntry): void {
    if (this.entries.get(entry.sessionId) !== entry || !entry.uncertain) return;
    entry.uncertain = false;
    this.changed(entry);
  }

  setDelegated(entry: ProviderQuestionEntry, delegated: boolean, kept = false): void {
    entry.kept = kept;
    entry.delegated = delegated;
    this.changed(entry);
  }

  private changed(entry: ProviderQuestionEntry): void {
    entry.revision++;
    this.record(entry, { kind: 'native_prompt', code: 'pending' });
  }

  private hint({ sessionId, projectId, toolUseId }: PendingAskUserQuestionEntry): void {
    this.events?.publishHint('claude.hooks.ask_user_question.resolved', {
      sessionId,
      projectId,
      toolUseId,
    });
  }

  /** Calls `watcher` after a question of the session ended. */
  watchEnds(watcher: (sessionId: string) => void): void {
    this.endWatchers.add(watcher);
  }

  /**
   * Calls `watcher` in the same step in which a question opens or a permission candidate starts.
   * It must not throw.
   */
  watchStarts(watcher: (entry: NativePromptEntry) => void): void {
    this.startWatchers.add(watcher);
  }

  /**
   * Calls `watcher` after a request, an opening or an end changed what
   * {@link PendingAskUserQuestionService.listPermissionRequests} gives for the session.
   */
  watchPermissions(watcher: (sessionId: string) => void): void {
    this.permissionWatchers.add(watcher);
  }

  watchPermissionEnds(watcher: (sessionId: string) => void): void {
    this.permissionEnds.add(watcher);
  }

  private isOpen(entry: ProviderQuestionEntry): boolean {
    return entry.provider === 'claude'
      ? this.entries.get(entry.sessionId) === entry
      : this.getLogEntries(entry.sessionId).includes(entry);
  }

  isCurrent(entry: ProviderQuestionEntry): boolean {
    return this.isOpen(entry) && !entry.uncertain && entry.expiresAt > Date.now();
  }

  /**
   * For a reply that has already sent its Escape. The Escape closes the picker and ends the turn, so
   * this end of the question is expected. An answer from elsewhere or another question is not.
   */
  canFinishReply(entry: PendingAskUserQuestionEntry): boolean {
    const present = this.entries.get(entry.sessionId);
    return present === entry || (!present && this.dismissed.has(entry));
  }

  find(sessionId: string, toolUseId: string): PendingAskUserQuestionEntry | undefined {
    const current = this.entries.get(sessionId);
    return current?.toolUseId === toolUseId ? current : undefined;
  }

  set(input: SetPendingAskUserQuestionInput): PendingAskUserQuestionEntry | undefined {
    // A redelivered hook must not renew an expired picker.
    const existing = this.find(input.sessionId, input.toolUseId);
    if (existing) return existing;
    const seen = this.seen.get(input.sessionId) ?? new Set<string>();
    if (seen.has(input.toolUseId)) return undefined;
    const firedAt = performance.now() - this.delayOf(input.firedAtMs);
    const present = this.entries.get(input.sessionId);
    if (
      this.endedAfter(input.sessionId, firedAt) ||
      this.endedAfter(endKey(input.sessionId, null), firedAt) ||
      (present && isOlder(firedAt, this.openedAt.get(present)!))
    )
      return undefined;
    const now = input.now ?? Date.now();
    const entry: PendingAskUserQuestionEntry = {
      ...answerState(now + PENDING_ASK_QUESTION_TTL_MS),
      kind: 'question',
      provider: 'claude',
      projectId: input.projectId,
      agentId: input.agentId,
      sessionId: input.sessionId,
      claudeSessionId: input.claudeSessionId,
      toolUseId: input.toolUseId,
      questions: input.questions,
      hadAnnotations: input.hadAnnotations,
      createdAt: now,
      status: 'pending',
      // Never from the hook input: its project and its agent do not have to belong together.
      scope: this.sessionRows?.getSessionProjectScope(input.sessionId) ?? null,
    };
    seen.add(entry.toolUseId);
    this.seen.set(entry.sessionId, seen);
    this.openedAt.set(entry, firedAt);
    this.doubtPermissions(entry.sessionId, performance.now());
    // First of all, so that no reader sees a certain prompt beside the question.
    for (const state of this.openPermissionStates(entry.sessionId)) {
      const isReplaced =
        state.entry.subagent === null &&
        state.confirmedAt === undefined &&
        state.hooks.some(({ at }) => isOlder(at, firedAt));
      if (!isReplaced && !state.entry.uncertain) this.changePermission(state, { uncertain: true });
    }
    this.close(entry.sessionId, 'replaced');
    // A question can hide a permission that Claude has already confirmed.
    if (this.permissions.get(entry.sessionId)?.get(null)?.confirmedAt === undefined)
      this.endAgent(entry.sessionId, null, firedAt, 'replaced');
    this.open(entry);
    return entry;
  }

  private open(entry: PendingAskUserQuestionEntry): void {
    this.entries.set(entry.sessionId, entry);
    this.record(entry, { kind: 'native_prompt', code: 'pending' });
    for (const watcher of this.startWatchers) watcher(entry);
  }

  private close(sessionId: string, reason: NativePromptClearReason): boolean {
    const entry = this.entries.get(sessionId);
    if (!entry) return false;
    this.entries.delete(sessionId);
    entry.delegated = false;
    entry.endReason = reason;
    if (reason === 'turn_ended' || reason === 'not_open') this.dismissed.add(entry);
    this.record(entry, { kind: 'native_prompt', code: 'cleared', reason });
    for (const watcher of this.questionEnds) watcher(entry, reason);
    this.hint(entry);
    for (const watcher of this.endWatchers) watcher(sessionId);
    return true;
  }

  /**
   * The tool use ID, the tool and the sub-agent come from the provider with no limit on their
   * content, so they stay out of the change.
   */
  private record(
    entry: NativePromptEntry,
    fact:
      | { kind: 'native_prompt'; code: 'pending' }
      | { kind: 'native_prompt'; code: 'cleared'; reason: NativePromptClearReason },
  ): void {
    const { scope, sessionId, requestId, revision, provider, kind } = entry;
    if (!scope) return;
    const { projectId, trackId, agentId } = scope;
    this.journal.append(projectId, {
      ...fact,
      ref: sessionId,
      trackId,
      counters: { revision },
      related: { ...(agentId && { agentId }), requestId },
      details: {
        provider,
        promptKind: kind,
        subagent: 'subagent' in entry && entry.subagent !== null,
        ...('uncertain' in entry && entry.uncertain && { uncertain: true }),
        // After its end, nobody can answer a prompt.
        ...(fact.code === 'pending' && { answerBy: nativeAnswerBy(entry) }),
      },
    });
  }

  recordDevinPrompt(data: DevinPromptHookEvent): boolean {
    const { sessionId, providerSessionId, event, toolUseId: id, toolName, firedAtMs } = data;
    const row = this.sessionRows?.getSession(sessionId);
    if (
      row?.status !== 'running' ||
      row.providerNameAtLaunch?.toLowerCase() !== 'devin' ||
      (row.providerSessionId && row.providerSessionId !== providerSessionId) ||
      firedAtMs < Date.parse(row.startedAt) ||
      this.endedAfter(sessionId, performance.now() - this.delayOf(firedAtMs))
    )
      return false;
    const permission = event === 'PermissionRequest';
    if (permission && toolName === 'ask_user_question') return false;
    if (!permission && toolName !== 'ask_user_question') return false;
    let run = this.devinRuns.get(sessionId);
    if (!run || run.startedAt !== row.startedAt || run.providerSessionId !== providerSessionId) {
      run = { startedAt: row.startedAt, providerSessionId, calls: new Map(), posts: new Map() };
      this.devinRuns.set(sessionId, run);
    }
    let call: DevinCall;
    if (permission) {
      call = { kind: 'permission', id: id ?? null, firedAtMs };
    } else {
      if (!id) return false;
      if (event === 'PostToolUse') {
        run.posts.set(id, Math.max(run.posts.get(id) ?? -1, firedAtMs));
        return true;
      }
      call = { kind: 'question', id, firedAtMs };
    }
    // The list candidate can expire before its menu appears. An anonymous request has only its time.
    const key = JSON.stringify([call.kind, call.id ?? firedAtMs]);
    if ((run.calls.get(key)?.firedAtMs ?? -1) >= firedAtMs) return false;
    run.calls.set(key, call);
    if (permission) {
      this.requestPermission({
        provider: 'devin',
        sessionId,
        subagent: null,
        tool: toolName,
        firedAtMs,
      });
    }
    return true;
  }

  getDevinHooks(sessionId: string): DevinHooks | undefined {
    const run = this.devinRuns.get(sessionId);
    if (!run) return;
    let isCurrent = true;
    try {
      const row = this.sessionRows?.getSession(sessionId);
      isCurrent =
        row?.status === 'running' &&
        row.providerNameAtLaunch?.toLowerCase() === 'devin' &&
        row.startedAt === run.startedAt &&
        (!row.providerSessionId || row.providerSessionId === run.providerSessionId);
    } catch {
      // The hooks were checked on arrival. A failed lookup must not hide a prompt that they opened.
    }
    if (!isCurrent) {
      this.devinRuns.delete(sessionId);
      return;
    }
    return {
      calls: [...run.calls.values()].sort((a, b) => a.firedAtMs - b.firedAtMs),
      posts: Array.from(run.posts, ([id, firedAtMs]) => ({ id, firedAtMs })),
    };
  }

  /**
   * A request of an agent for a permission. It starts a candidate, or it counts for the present
   * prompt of this agent. Undefined when it changes nothing, because it is late or DevChain does
   * not know the session.
   */
  requestPermission(
    request: PermissionRequest,
  ): { requestId: string; isOpen: boolean } | undefined {
    const { sessionId, subagent } = request;
    const subagentId = subagent?.id ?? null;
    const delay = this.delayOf(request.firedAtMs);
    const at = performance.now() - delay;
    if (
      this.endedAfter(sessionId, at) ||
      (request.provider !== 'devin' && this.endedAfter(endKey(sessionId, subagentId), at))
    )
      return undefined;
    const current = this.permissions.get(sessionId)?.get(subagentId);
    const scope = current?.entry.scope ?? this.sessionRows?.getSessionProjectScope(sessionId);
    if (!scope) return undefined;
    const hook: RequestHook = {
      at,
      firedAtMs: Date.now() - delay,
      tool: cleanLabel(request.tool, MAX_TOOL_LENGTH),
    };
    if (current) {
      const distance = at - lastRequestAt(current);
      // A late request from before the present prompt.
      if (distance < -PERMISSION_JOIN_MS) return undefined;
      if (request.provider !== 'devin' && distance <= PERMISSION_JOIN_MS) {
        current.hooks.push(hook);
        this.changePermission(current, { requests: current.hooks.length });
        this.notifyPermissions(sessionId);
        return { requestId: current.entry.requestId, isOpen: current.isOpen };
      }
      this.closePermission(current, 'replaced');
    }
    const cleaned = subagent && {
      id: subagent.id,
      type: cleanLabel(subagent.type, MAX_SUBAGENT_TYPE_LENGTH),
    };
    const requestId = this.startCandidate(
      sessionId,
      scope,
      cleaned,
      [hook],
      request.provider ?? 'claude',
    );
    return requestId === undefined ? undefined : { requestId, isOpen: false };
  }

  private startCandidate(
    sessionId: string,
    scope: PromptScope,
    subagent: PermissionSubagent | null,
    hooks: RequestHook[],
    provider: PendingPermissionEntry['provider'],
    previous?: PermissionState,
  ): string | undefined {
    if (!scope.agentId) return undefined;
    const first = hooks.reduce((a, b) => (b.at < a.at ? b : a));
    const entry: PendingPermissionEntry = {
      kind: 'permission',
      requestId: randomUUID(),
      revision: 1,
      provider,
      projectId: scope.projectId,
      agentId: scope.agentId,
      sessionId,
      subagent,
      tool: first.tool,
      requests: hooks.length,
      uncertain: false,
      createdAt: first.firedAtMs,
      scope,
    };
    const agents = this.permissions.get(sessionId) ?? new Map<string | null, PermissionState>();
    this.permissions.set(sessionId, agents);
    const confirmedAt = previous?.confirmedAt;
    agents.set(subagent?.id ?? null, {
      entry,
      isOpen: false,
      hooks,
      releasedAt: previous?.releasedAt,
      confirmedAt: confirmedAt !== undefined && first.at < confirmedAt ? confirmedAt : undefined,
    });
    for (const watcher of this.startWatchers) watcher(entry);
    this.notifyPermissions(sessionId);
    return entry.requestId;
  }

  /** Shows a candidate. False when it is over or already open. */
  openPermission(sessionId: string, requestId: string, uncertain = false): boolean {
    const candidate = this.findPermission(sessionId, requestId);
    if (!candidate || candidate.isOpen) return false;
    for (const state of this.openPermissionStates(sessionId))
      if (!state.entry.uncertain) this.changePermission(state, { uncertain: true });
    candidate.isOpen = true;
    if (!uncertain && candidate.confirmedAt === undefined && candidate.releasedAt === undefined)
      candidate.confirmedAt = performance.now();
    candidate.entry = {
      ...candidate.entry,
      uncertain: uncertain || candidate.confirmedAt === undefined || !this.canBeCertain(sessionId),
    };
    this.record(candidate.entry, { kind: 'native_prompt', code: 'pending' });
    this.notifyPermissions(sessionId);
    return true;
  }

  /** Removes a candidate that no person has to answer. An open prompt needs a sign. */
  dropPermissionCandidate(
    sessionId: string,
    requestId: string,
    askedAt = performance.now(),
  ): boolean {
    const candidate = this.findPermission(sessionId, requestId);
    if (!candidate || candidate.isOpen || (candidate.confirmedAt ?? -Infinity) > askedAt)
      return false;
    this.closePermission(candidate, 'not_open');
    this.notifyPermissions(sessionId);
    return true;
  }

  /** Claude names no agent. Only hooks older than this read can share its confirmation. */
  confirmPermissions(sessionId: string, askedAt: number): void {
    for (const state of this.permissionStates(sessionId)) {
      if (askedAt <= (state.releasedAt ?? -Infinity) || askedAt <= (state.confirmedAt ?? -Infinity))
        continue;
      if (state.hooks.some((hook) => hook.at < askedAt)) state.confirmedAt = askedAt;
    }
  }

  /**
   * From `at` on, the confirmations so far no longer prove that a permission prompt is in front.
   * Only the alerts use this. The start of a reading counts, because replies can end in any order.
   */
  doubtPermissions(sessionId: string, at: number): void {
    this.doubtedAt.set(sessionId, Math.max(at, this.doubtedAt.get(sessionId) ?? at));
  }

  /**
   * The open prompts that warrant an alert. Prompts that share a reading all count: they stay
   * `uncertain`, because Claude names no agent, but one of them waits for the user.
   */
  confirmedPermissions(sessionId: string): string[] {
    const doubtedAt = this.doubtedAt.get(sessionId) ?? -Infinity;
    return this.openPermissionStates(sessionId)
      .filter(
        ({ confirmedAt = -Infinity, releasedAt }) =>
          confirmedAt > doubtedAt && releasedAt === undefined,
      )
      .map(({ entry }) => entry.requestId);
  }

  private markedPermissions(sessionId: string) {
    return this.permissionStates(sessionId).filter(
      (state) => state.entry.provider === 'claude' && state.confirmedAt !== undefined,
    );
  }

  permissionMarks(sessionId: string): PermissionMark[] {
    return this.markedPermissions(sessionId).map(({ entry: { requestId, requests } }) => ({
      requestId,
      requests,
    }));
  }

  releasePermissions(sessionId: string, shown: readonly PermissionMark[]): boolean {
    const marked = this.markedPermissions(sessionId);
    if (
      !marked.length ||
      marked.length !== shown.length ||
      !marked.every(({ entry }) =>
        shown.some(
          (mark) => mark.requestId === entry.requestId && mark.requests === entry.requests,
        ),
      )
    )
      return false;
    const now = performance.now();
    for (const state of marked) {
      state.confirmedAt = undefined;
      state.releasedAt = now;
      if (!state.entry.uncertain) this.changePermission(state, { uncertain: true });
    }
    return true;
  }

  /** The provider named the state of the session. `askedAt` is the start of the reading. */
  markPermissions(sessionId: string, uncertain: boolean, askedAt = performance.now()): void {
    if (uncertain) this.doubtPermissions(sessionId, askedAt);
    if (!uncertain && !this.canBeCertain(sessionId)) return;
    for (const state of this.openPermissionStates(sessionId)) {
      if (!uncertain && state.confirmedAt === undefined) continue;
      if (state.entry.uncertain !== uncertain) this.changePermission(state, { uncertain });
    }
  }

  /** The hook `SubagentStop`. The same sub-agent can go on and ask again. */
  endSubagentPermission(sessionId: string, subagentId: string, firedAtMs?: number): boolean {
    const at = performance.now() - this.delayOf(firedAtMs);
    return this.endAgent(sessionId, subagentId, at, 'turn_ended');
  }

  /**
   * The turn of the main agent ended at `atMs` (epoch ms). It ends its question and its permission
   * prompt, each only when it is older. Every report counts, also a late or a repeated one.
   */
  endMainTurn(sessionId: string, by: 'hook' | 'transcript', atMs: number | null): void {
    const delay = by === 'hook' ? this.delayOf(atMs ?? undefined) : transcriptDelay(atMs);
    if (delay === null) return;
    const at = performance.now() - delay;
    const question = this.entries.get(sessionId);
    if (question && isOlder(this.openedAt.get(question)!, at)) this.close(sessionId, 'turn_ended');
    this.endAgent(sessionId, null, at, 'turn_ended');
  }

  /**
   * The provider said that no prompt is open. `askedAt` is `performance.now()` from before the
   * request. It is not remembered as an end: the hook of a real request can still be on its way.
   */
  endPermissionsByState(sessionId: string, askedAt: number): void {
    for (const state of this.permissionStates(sessionId)) {
      if (!state.isOpen && state.confirmedAt === undefined) continue;
      if (state.confirmedAt !== undefined && state.confirmedAt > askedAt) continue;
      if (askedAt - lastRequestAt(state) >= STATE_LAG_MS) this.closePermission(state, 'not_open');
    }
    this.notifyPermissions(sessionId);
  }

  /** The candidates and the open prompts of the session. */
  listPermissionRequests(sessionId: string): PermissionRequestState[] {
    return this.permissionStates(sessionId).map((state) => ({
      requestId: state.entry.requestId,
      isOpen: state.isOpen,
      lastRequestAt: lastRequestAt(state),
    }));
  }

  getOpenPermissions(sessionId: string): PendingPermissionEntry[] {
    return this.openPermissionStates(sessionId).map(({ entry }) => entry);
  }

  awaitingDevinResults(sessionId: string): TerminalQuestionEntry[] {
    return [...(this.devinReceipts.get(sessionId)?.values() ?? [])];
  }

  /** Replace the whole set before notifying listeners so a successor never leaves a gap. */
  reconcileLog(
    sessionId: string,
    provider: string,
    providerSessionId: string,
    prompts: readonly LogPrompt[],
    ends: ReadonlyMap<string, LogPromptEnd>,
  ): void {
    if (provider === 'devin') {
      const receipts = this.devinReceipts.get(sessionId);
      for (const [requestId, result] of ends) {
        const entry = receipts?.get(requestId);
        if (!entry || entry.providerSessionId !== providerSessionId) continue;
        receipts?.delete(requestId);
        if (Array.isArray(result)) this.closeLog(entry, result);
      }
    }
    const previous = this.logs.get(sessionId);
    if (!previous && !prompts.length) return;
    const scope = this.sessionRows?.getSessionProjectScope(sessionId);
    if (!scope) return;
    const next = new Map<string, LogEntry>();
    const changed = new Set<LogEntry>();
    for (const prompt of prompts) {
      const { kind, id, createdAt, subagent } = prompt;
      const key = JSON.stringify([provider, providerSessionId, kind, subagent?.id, id]);
      const existing = previous?.get(key);
      if (existing) {
        if (existing.uncertain) {
          existing.uncertain = false;
          changed.add(existing);
        }
        next.set(key, existing);
        continue;
      }
      const base = {
        id,
        providerSessionId,
        uncertain: false,
        sessionId,
        provider,
        createdAt,
        subagent,
        scope,
        projectId: scope.projectId,
        agentId: scope.agentId,
      };
      if (
        (provider === 'opencode' || provider === 'codex' || provider === 'devin') &&
        prompt.kind === 'question'
      ) {
        // Log questions live until a proven end or the terminal closes.
        next.set(key, {
          ...base,
          ...answerState(Infinity),
          provider,
          kind: prompt.kind,
          question: prompt.question,
        });
        continue;
      }
      next.set(key, {
        ...base,
        requestId: randomUUID(),
        revision: 1,
        ...(prompt.kind === 'question'
          ? { kind: prompt.kind, question: prompt.question }
          : {
              kind: prompt.kind,
              tool: cleanLabel(prompt.tool, MAX_TOOL_LENGTH),
              requests: 1,
            }),
      });
    }
    for (const [key, entry] of previous ?? []) {
      if (next.has(key) || ends.has(entry.requestId)) continue;
      if (!entry.uncertain) {
        entry.uncertain = true;
        changed.add(entry);
      }
      next.set(key, entry);
    }
    if (next.size) this.logs.set(sessionId, next);
    else this.logs.delete(sessionId);
    let ended = false;
    for (const [key, entry] of previous ?? []) {
      if (next.has(key)) continue;
      if ('receipts' in entry && entry.provider === 'devin' && !ends.get(entry.requestId)) {
        const receipts =
          this.devinReceipts.get(sessionId) ?? new Map<string, TerminalQuestionEntry>();
        receipts.set(entry.requestId, entry);
        this.devinReceipts.set(sessionId, receipts);
      }
      this.closeLog(entry, ends.get(entry.requestId) ?? null);
      ended = true;
    }
    for (const [key, entry] of next) {
      const before = previous?.get(key);
      if (before && !changed.has(entry)) continue;
      if (before) entry.revision++;
      this.record(entry, { kind: 'native_prompt', code: 'pending' });
      if (!before) for (const watcher of this.startWatchers) watcher(entry);
    }
    if (ended) for (const watcher of this.endWatchers) watcher(sessionId);
  }

  private closeLog(
    entry: LogEntry,
    end: LogPromptEnd,
    reason: NativePromptClearReason = 'not_open',
  ): void {
    if ('receipts' in entry) {
      const parts = entry.question.parts;
      if (Array.isArray(end)) {
        if (
          parts.length === end.length &&
          end.every((values, i) => parts[i].multiSelect || values.length <= 1)
        )
          reason = 'answered';
        else end = null;
      }
      entry.endReason = reason;
      entry.delegated = false;
      for (const watcher of this.questionEnds) watcher(entry, reason, end);
    }
    this.record(entry, { kind: 'native_prompt', code: 'cleared', reason });
  }

  releaseUncertain(sessionId: string, ids: readonly string[]): void {
    const entries = this.logs.get(sessionId);
    if (!entries) return;
    let ended = false;
    for (const [key, entry] of entries) {
      if (!entry.uncertain || !ids.includes(entry.requestId)) continue;
      entries.delete(key);
      this.closeLog(entry, null);
      ended = true;
    }
    if (!entries.size) this.logs.delete(sessionId);
    if (ended) for (const watcher of this.endWatchers) watcher(sessionId);
  }

  getLogEntries(sessionId: string): LogEntry[] {
    return [...(this.logs.get(sessionId)?.values() ?? [])];
  }

  /** The question and the open permission prompts of the session. */
  getOpenEntries(sessionId: string): NativePromptEntry[] {
    const question = this.entries.get(sessionId);
    return [
      ...(question ? [question] : []),
      ...this.getOpenPermissions(sessionId),
      ...this.getLogEntries(sessionId),
    ];
  }

  /** True also for a candidate. */
  hasEntry(sessionId: string, requestId: string): boolean {
    return (
      this.entries.get(sessionId)?.requestId === requestId ||
      this.findPermission(sessionId, requestId) !== undefined ||
      this.getLogEntries(sessionId).some((entry) => entry.requestId === requestId)
    );
  }

  /** The provider names no agent. So its state is about this prompt only if no other one is open. */
  private canBeCertain(sessionId: string): boolean {
    return this.openPermissionStates(sessionId).length === 1 && !this.entries.has(sessionId);
  }

  private notifyPermissions(sessionId: string): void {
    for (const watcher of this.permissionWatchers) watcher(sessionId);
  }

  private openPermissionStates(sessionId: string): PermissionState[] {
    return this.permissionStates(sessionId).filter(({ isOpen }) => isOpen);
  }

  private permissionStates(sessionId: string): PermissionState[] {
    return [...(this.permissions.get(sessionId)?.values() ?? [])];
  }

  private findPermission(sessionId: string, requestId: string): PermissionState | undefined {
    return this.permissionStates(sessionId).find(({ entry }) => entry.requestId === requestId);
  }

  private changePermission(
    state: PermissionState,
    change: Partial<Pick<PendingPermissionEntry, 'requests' | 'uncertain'>>,
  ): void {
    const revision = state.entry.revision + (state.isOpen ? 1 : 0);
    state.entry = { ...state.entry, ...change, revision };
  }

  private closePermission(
    { entry, isOpen, confirmedAt }: PermissionState,
    reason: NativePromptClearReason,
  ) {
    const agents = this.permissions.get(entry.sessionId);
    agents?.delete(entry.subagent?.id ?? null);
    if (agents?.size === 0) this.permissions.delete(entry.sessionId);
    if (isOpen) this.record(entry, { kind: 'native_prompt', code: 'cleared', reason });
    if (confirmedAt !== undefined)
      for (const watcher of this.permissionEnds) watcher(entry.sessionId);
  }

  private endAgent(
    sessionId: string,
    subagentId: string | null,
    at: number,
    reason: 'turn_ended' | 'replaced',
  ): boolean {
    this.rememberEnd(endKey(sessionId, subagentId), at);
    const state = this.permissions.get(sessionId)?.get(subagentId);
    // A turn boundary says nothing about a Devin permission menu.
    if (!state || state.entry.provider === 'devin') return false;
    const newer = state.hooks.filter((hook) => !isOlder(hook.at, at));
    if (newer.length === state.hooks.length) return false;
    // A sub-agent can ask again directly after its stop. Its prompt then stays under the same ID.
    if (newer.length > 0 && subagentId !== null) return false;
    this.closePermission(state, reason);
    if (newer.length > 0)
      this.startCandidate(sessionId, state.entry.scope, null, newer, state.entry.provider, state);
    else this.notifyPermissions(sessionId);
    return true;
  }

  private rememberEnd(key: string, at: number): void {
    const oldest = performance.now() - END_MEMORY_MS;
    for (const [known, endedAt] of this.ends) if (endedAt < oldest) this.ends.delete(known);
    this.ends.set(key, Math.max(at, this.ends.get(key) ?? at));
  }

  private endedAfter(key: string, requestAt: number): boolean {
    const endedAt = this.ends.get(key);
    return endedAt !== undefined && isOlder(requestAt, endedAt);
  }

  private delayOf(firedAtMs: number | undefined): number {
    return (firedAtMs === undefined ? null : hookDelay(firedAtMs)) ?? 0;
  }

  getBySession(sessionId: string, now: number = Date.now()): PendingAskUserQuestionEntry[] {
    const entry = this.entries.get(sessionId);
    return entry && entry.expiresAt > now ? [entry] : [];
  }

  /** The provider still waits after mobile details expire. */
  hasPendingQuestion(sessionId: string): boolean {
    return this.entries.has(sessionId);
  }

  /** The question without a known end, also after its mobile details expired. */
  getOpenQuestion(sessionId: string): PendingAskUserQuestionEntry | undefined {
    return this.entries.get(sessionId);
  }

  clearByToolUseId(
    sessionId: string,
    toolUseId: string,
    reason: Exclude<NativePromptClearReason, 'replaced'>,
  ): boolean {
    return !!this.find(sessionId, toolUseId) && this.close(sessionId, reason);
  }

  /**
   * The session ended. That ends its question and its permission prompts, whatever their time: a
   * restored session has the same ID, but it is a new run. Gives the number of ended questions.
   */
  clearBySession(sessionId: string): number {
    this.devinRuns.delete(sessionId);
    this.devinReceipts.delete(sessionId);
    for (const watcher of this.sessionEnds) watcher(sessionId);
    const log = this.logs.get(sessionId);
    this.logs.delete(sessionId);
    if (log) {
      for (const entry of log.values()) this.closeLog(entry, null, 'session_ended');
      for (const watcher of this.endWatchers) watcher(sessionId);
    }
    this.seen.delete(sessionId);
    this.doubtedAt.delete(sessionId);
    this.rememberEnd(sessionId, performance.now());
    const permissions = this.permissionStates(sessionId);
    for (const state of permissions) this.closePermission(state, 'session_ended');
    if (permissions.length > 0) this.notifyPermissions(sessionId);
    return this.close(sessionId, 'session_ended') ? 1 : 0;
  }

  /** Test/observability helper — total stored questions, expired ones included. */
  size(): number {
    return this.entries.size;
  }

  @OnCatalogEvent('session.stopped', { async: true })
  onSessionStopped(payload: EventPayload<'session.stopped'>): void {
    const cleared = this.clearBySession(payload.sessionId);
    if (cleared > 0) {
      logger.info(
        { sessionId: payload.sessionId, cleared },
        'Cleared pending AskUserQuestion entries on session stop',
      );
    }
  }

  @OnCatalogEvent('session.crashed', { async: true })
  onSessionCrashed(payload: EventPayload<'session.crashed'>): void {
    const cleared = this.clearBySession(payload.sessionId);
    if (cleared > 0) {
      logger.info(
        { sessionId: payload.sessionId, cleared },
        'Cleared pending AskUserQuestion entries on session crash',
      );
    }
  }
}
