import type { TerminalFrameStream } from './terminal-session/terminal-frame-stream';
import type { PermissionMark } from '../../hooks/services/pending-ask-user-question.service';
import { Injectable } from '@nestjs/common';
import { providerTraits } from '../../providers/adapters/provider-traits';

interface HumanPromptStateBase {
  readonly generation: number;
  readonly executedInputEpoch: number;
}

export interface InactiveHumanPromptState extends HumanPromptStateBase {
  readonly phase: 'inactive';
}

export interface DraftActiveHumanPromptState extends HumanPromptStateBase {
  readonly phase: 'draft_active';
}

export interface AwaitingStableIdleHumanPromptState extends HumanPromptStateBase {
  readonly phase: 'awaiting_stable_idle';
  /** Monotonic deadline, including when there was no queued delivery to arm a timer. */
  readonly quietUntil: number;
}

export type HumanPromptState =
  | InactiveHumanPromptState
  | DraftActiveHumanPromptState
  | AwaitingStableIdleHumanPromptState;

export interface HumanPromptQuietSnapshot {
  readonly expectedGeneration: number;
  readonly executedInputEpoch: number;
}

export interface ForcePromptSnapshot {
  readonly phase: 'awaiting_stable_idle' | 'inactive';
  readonly generation: number;
  readonly executedInputEpoch: number;
}

export type PromptAwaitingTransitionResult =
  | { readonly accepted: true; readonly state: AwaitingStableIdleHumanPromptState }
  | { readonly accepted: false; readonly state: HumanPromptState };

export type PromptControlInputResult =
  | {
      readonly accepted: true;
      readonly cleared: boolean;
      readonly state: DraftActiveHumanPromptState | AwaitingStableIdleHumanPromptState;
    }
  | { readonly accepted: false; readonly state: HumanPromptState };

interface DraftTrackingState {
  readonly exactCharacterCount: number | null;
  readonly inputWritePending: boolean;
  readonly lastHumanInputAt: number;
  readonly lastEscapeAt: number | null;
  readonly lastEscapeGeneration: number | null;
}

export const HUMAN_DRAFT_IDLE_GRACE_MS = 2_000;
export const HUMAN_DRAFT_MANUAL_RELEASE_DELAY_MS = 30_000;
export const DOUBLE_ESCAPE_CLEAR_WINDOW_MS = 1_000;
/** Automatic messages wait this long after a guarded key. */
export const OPERATOR_HOLD_MS = 30_000;
/** The time between two checks of a prompt that was not clear. */
const HOLD_CHECK_INTERVAL_MS = 30_000;
/** A refused delivery starts to wait at once. An older refusal had no delivery that waits. */
const PROMPT_HOLD_CLAIM_MS = 1_000;

const INITIAL_STATE: InactiveHumanPromptState = Object.freeze({
  phase: 'inactive',
  generation: 0,
  executedInputEpoch: 0,
});

export function sanitizeTmuxSessionName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_.-]/g, '');
}

/**
 * Input that DevChain wrote and did not submit. `stopped`: a prompt of the provider stopped the
 * delivery. Later messages wait until the input box is empty. After `interrupted` they fail.
 */
type PendingPaste = 'eligible' | 'no-note' | 'stopped' | 'interrupted';
interface GuestLifetime {
  readonly sessionIdentity: string;
}

function strongestPaste(a?: PendingPaste, b?: PendingPaste): PendingPaste | undefined {
  if (a === 'interrupted' || b === 'interrupted') return 'interrupted';
  if (a === 'stopped' || b === 'stopped') return 'stopped';
  if (a === 'no-note' || b === 'no-note') return 'no-note';
  return a ?? b;
}

export interface GuardedKeyRecord {
  readonly lifetimeId: string;
  /** The tmux name of the key. */
  readonly key: string;
  /** `performance.now()` directly before the send. */
  readonly at: number;
}

/**
 * A guarded key can leave a menu or text in the prompt. From then on no automatic message may be
 * written until the prompt was read as clear. The hold is apart from the prompt phases: it starts
 * and ends no draft. `until` and `nextCheckAt` are `performance.now()` times.
 */
export interface OperatorHold {
  /** The prompt is not checked before this time. */
  readonly until: number;
  /** Waiting messages try again at this time. */
  readonly nextCheckAt: number;
  /** The last check did not find a clear prompt. */
  readonly notClear: boolean;
  /** The provider reported the start of a turn after the last guarded key. */
  readonly turnStarted: boolean;
  /** A person said that the prompt is clear. The hold ends at `until` without a check. */
  readonly released: boolean;
  /** The change feed has the entry of this hold. */
  readonly reported: boolean;
  /** Epoch ms. */
  readonly lastKeyAt: number;
}

/**
 * The provider waits for a person, so an automatic message would answer its prompt. Or the input box
 * may still contain a draft or an earlier message. The hold exists only
 * while a delivery waits for its end.
 */
export interface PromptHold {
  readonly reason: 'provider_prompt' | 'unsent_text';
  /** Epoch ms. */
  readonly since: number;
  /**
   * A reported wait without an attributable prompt survives an unknown reading.
   * A wait tied to permission IDs also ends once all those permissions have ended.
   */
  readonly isReported: boolean;
  /** Absent when a reported permission had no matching hook. Only clear or release can end that hold. */
  readonly permissionIds?: readonly string[];
  /** A visible menu can outlive every log entry and vice versa. */
  readonly screenMenu?: boolean;
  readonly logPromptIds?: readonly string[];
  readonly fromScreen: boolean;
  /** Waiting messages try again at this time, in `performance.now()`. */
  readonly nextCheckAt: number;
  /** A person released it. A known log that became unreadable still stops the write. */
  readonly released: boolean;
  /**
   * A person released it although the screen shows a menu, after the warning about it. The next
   * automatic delivery goes out over that menu, and until then the menu does not hold again.
   */
  readonly releasedOverMenu: boolean;
  /** The change feed has the entry of this hold with this reason. */
  readonly reported: boolean;
  readonly inputPromptMarker?: string;
}

export type HoldReason = 'operator_input' | PromptHold['reason'];

export interface ReleaseOptions {
  readonly permissionWarningShown?: boolean;
  readonly permissionMarks?: readonly PermissionMark[];
  /** Keep checking for unsent text after Send now. */
  readonly keepsStoppedText?: boolean;
  /** The person was warned that a message can choose an entry of a menu that DevChain sees. */
  readonly menuWarningShown?: boolean;
  readonly draftWarningShown?: boolean;
  readonly logPromptIds?: readonly string[];
}

/** A delivery outside the message pool that waits for the end of a hold. */
export interface WaitingNotice {
  /** Epoch ms. */
  readonly since: number;
  end(): void;
}

/** The messages of the pool that wait for this terminal. */
export interface WaitingQueue {
  /** Epoch ms of the oldest message. `Infinity` when all of them wait for an idle provider. */
  readonly since: number;
  /** They waited for the end of a hold, so later deliveries must not overtake them. */
  readonly keepsOrder: boolean;
}

// Draft generations can change while a pane write is in flight. Its effect on
// automation belongs to the terminal lifetime captured before FIFO admission.
export class TerminalInputState {
  /** Set when a managed terminal is registered. A restore can reuse its name and session ID. */
  lifetimeId?: string;
  stream?: TerminalFrameStream;
  private readonly lifetime = new AbortController();
  readonly signal = this.lifetime.signal;
  private readonly pendingPastes = new Map<
    string | undefined,
    { managed?: PendingPaste; guest?: PendingPaste }
  >();
  private guest?: GuestLifetime;
  private guestSequence = 0;
  private readonly lastGuestInput = new Map<string, number>();
  private static lastWriteSequence = 0;
  private currentWriteSequence = ++TerminalInputState.lastWriteSequence;
  private guardedKey?: GuardedKeyRecord;
  private operator?: OperatorHold;
  private prompt?: PromptHold & { readonly recordedAt: number };
  private readonly notices = new Set<WaitingNotice>();
  private queue?: WaitingQueue;
  private emptyBoxCheckAt?: number;
  private quietUntil = 0;
  /**
   * Since the last draft ended, a person pressed a key that can have answered a prompt: a digit, or
   * Enter while a prompt was known. So nobody knows if their draft is still in the input box.
   */
  keyCanHaveAnswered = false;
  // A key can end draft tracking while a picker consumes the key and leaves the text.
  // This flag alone schedules no screen reads.
  draftEndUnproven = false;
  private readonly answeredLogIds = new Set<string>();
  private logDraft?: {
    enterOnly?: boolean;
    id?: string;
    startGeneration?: number;
    ended: boolean;
    answer?: HumanPromptStateBase;
  };
  /** The ID of the last question whose picker the provider reported as open. */
  seenQuestionId?: string;
  /** A draft or idle lane can outlive the hold that the person released. */
  recheckPermissionOnDelivery = false;
  /**
   * A person released on a readable log. Then each write of the next delivery needs a new complete
   * reading: a log that fails after the release can hide a new prompt. Not a part of the hold,
   * because a draft or a key of the operator can be the only thing that held.
   */
  releasedOnReadableLog = false;

  constructor(private readonly onHoldChange: () => void = () => undefined) {}

  /** Unique in this process, so a replaced state never repeats a value of the state before it. */
  get writeSequence(): number {
    return this.currentWriteSequence;
  }

  /** Ends every screen token that was made before this call. */
  recordPossibleWrite(): void {
    this.currentWriteSequence = ++TerminalInputState.lastWriteSequence;
  }

  get lastGuardedKey(): GuardedKeyRecord | undefined {
    return this.guardedKey;
  }

  /** Call once for each guarded key that was possibly sent, before the pane queue goes on. */
  recordGuardedKey(record: GuardedKeyRecord): void {
    this.guardedKey = record;
    const until =
      record.at + (record.key === 'Enter' ? HUMAN_DRAFT_IDLE_GRACE_MS : OPERATOR_HOLD_MS);
    this.changeOperatorHold({
      until,
      nextCheckAt: until,
      notClear: false,
      turnStarted: false,
      released: false,
      reported: this.operatorHold?.reported ?? false,
      lastKeyAt: Date.now() - (performance.now() - record.at),
    });
  }

  get operatorHold(): OperatorHold | undefined {
    const { operator: hold } = this;
    return hold?.released && performance.now() >= hold.until ? undefined : hold;
  }

  get promptHold(): PromptHold | undefined {
    return this.hasWaiting ? this.prompt : undefined;
  }

  /** Why automatic messages wait. Both holds can exist, and each one ends alone. */
  get holdReason(): HoldReason | undefined {
    return this.promptHold?.reason ?? (this.operatorHold && 'operator_input');
  }

  /** In `performance.now()`. A delivery needs the end of both holds. */
  get nextCheckAt(): number | undefined {
    const times = [this.operatorHold, this.promptHold].flatMap((hold) => hold?.nextCheckAt ?? []);
    return times.length ? Math.max(...times) : undefined;
  }

  /** Epoch ms from when a person may release the holds. Absent when nothing needs a release. */
  get releaseEligibleAt(): number | undefined {
    const { operatorHold: operator, promptHold: prompt } = this;
    const starts = [
      ...(operator && !operator.released ? [Math.ceil(operator.lastKeyAt)] : []),
      ...(prompt && !prompt.released ? [prompt.since] : []),
    ];
    return starts.length ? Math.max(...starts) + HUMAN_DRAFT_MANUAL_RELEASE_DELAY_MS : undefined;
  }

  private get hasWaiting(): boolean {
    return this.notices.size > 0 || this.queue !== undefined;
  }

  /** Automatic deliveries outside the message pool that wait for the end of the hold. */
  get waitingNotices(): number {
    return this.notices.size;
  }

  /** Epoch ms of the oldest waiting notice. */
  get noticesWaitSince(): number | undefined {
    const [oldest] = this.notices;
    return oldest?.since;
  }

  addWaitingNotice(): WaitingNotice {
    const notice: WaitingNotice = {
      since: Date.now(),
      end: () => {
        if (!this.notices.delete(notice)) return;
        this.dropUnusedPromptHold();
        this.onHoldChange();
      },
    };
    if (!this.hasWaiting) this.dropUnclaimedPromptHold();
    this.notices.add(notice);
    this.onHoldChange();
    return notice;
  }

  /** The pool calls this after each change of the messages that wait for this terminal. */
  setWaitingQueue(queue: WaitingQueue | undefined): void {
    const before = this.queue;
    if (before?.since === queue?.since && before?.keepsOrder === queue?.keepsOrder) return;
    if (!this.hasWaiting) this.dropUnclaimedPromptHold();
    this.queue = queue;
    const hadPromptHold = this.prompt !== undefined;
    this.dropUnusedPromptHold();
    if (hadPromptHold || this.notices.size > 0) this.onHoldChange();
  }

  /** Deliveries go out in the order in which they started to wait. */
  isNoticeNext(notice: WaitingNotice): boolean {
    const [oldest] = this.notices;
    return oldest === notice && !(this.queue?.keepsOrder && this.queue.since <= notice.since);
  }

  isQueueNext(): boolean {
    const [oldest] = this.notices;
    return !oldest || !this.queue || this.queue.since <= oldest.since;
  }

  /** A new automatic delivery must line up behind the ones that wait. */
  get hasLine(): boolean {
    return this.notices.size > 0 || this.queue?.keepsOrder === true;
  }

  private dropUnusedPromptHold(): void {
    if (this.hasWaiting) return;
    this.prompt = undefined;
    this.releasedOnReadableLog = false;
  }

  private dropUnclaimedPromptHold(): void {
    if (this.prompt && performance.now() - this.prompt.recordedAt > PROMPT_HOLD_CLAIM_MS)
      this.prompt = undefined;
  }

  /** Call when a check did not let a delivery through. */
  recordOpenPrompt(hold: {
    isReported: boolean;
    fromScreen?: boolean;
    screenMenu?: boolean;
    logPromptIds?: readonly string[];
    permissionIds?: readonly string[];
    inputPromptMarker?: string;
  }): void {
    this.holdForPrompt('provider_prompt', hold);
  }

  /** Only the marker may be retained, never the text or the screen. */
  recordUnsentText(inputPromptMarker?: string, checkNow = false): void {
    this.holdForPrompt('unsent_text', { inputPromptMarker, checkNow });
  }

  private holdForPrompt(
    reason: PromptHold['reason'],
    {
      isReported = false,
      fromScreen = false,
      screenMenu,
      logPromptIds,
      permissionIds,
      inputPromptMarker = this.promptHold?.inputPromptMarker,
      checkNow = false,
    }: {
      isReported?: boolean;
      fromScreen?: boolean;
      screenMenu?: boolean;
      logPromptIds?: readonly string[];
      permissionIds?: readonly string[];
      inputPromptMarker?: string;
      checkNow?: boolean;
    },
  ): void {
    const now = performance.now();
    const before = this.promptHold;
    // Claude does not identify the agent that is waiting. A later hook can belong
    // to another agent and cannot supply a missing identity for the original wait.
    if (
      before?.isReported &&
      !before.fromScreen &&
      !before.released &&
      (!before.permissionIds || reason === 'unsent_text')
    ) {
      isReported = true;
      permissionIds = before.permissionIds;
    }
    this.changePromptHold({
      reason,
      since: before?.since ?? Date.now(),
      isReported,
      fromScreen,
      screenMenu,
      logPromptIds,
      permissionIds,
      nextCheckAt: checkNow ? now : now + HOLD_CHECK_INTERVAL_MS,
      released: false,
      releasedOverMenu: false,
      reported: before?.reason === reason && before.reported,
      inputPromptMarker,
      recordedAt: now,
    });
  }

  /** The provider has no open prompt. The hold stays until the first waiting delivery starts. */
  recordPromptOver(): void {
    if (this.prompt?.isReported)
      this.prompt = {
        ...this.prompt,
        isReported: false,
        screenMenu: false,
        releasedOverMenu: false,
      };
  }

  /** The store already contains any successor. Keep the queue position even after the last end. */
  syncLogPrompts(ids: readonly string[]): void {
    for (const id of this.answeredLogIds) if (!ids.includes(id)) this.answeredLogIds.delete(id);
    const hold = this.prompt;
    if (!hold?.logPromptIds) return;
    const reported = ids.length > 0 || !!hold.screenMenu;
    const replaced = ids.some((id) => !hold.logPromptIds?.includes(id));
    this.prompt = {
      ...hold,
      logPromptIds: ids,
      isReported: reported,
      released: hold.released && !replaced,
      releasedOverMenu: hold.releasedOverMenu && !replaced && reported,
    };
  }

  /** The prompt could not be checked. */
  postponePromptCheck(): void {
    this.patchPromptHold({ nextCheckAt: performance.now() + HOLD_CHECK_INTERVAL_MS });
  }

  /** Something happened that can have ended the prompt of the provider or emptied the input box. */
  requestPromptCheck(delayMs = 0): void {
    const nextCheckAt = performance.now() + delayMs;
    if (this.promptHold) return this.patchPromptHold({ nextCheckAt });
    if (!this.hasBoxQuestion) return;
    this.emptyBoxCheckAt = nextCheckAt;
    this.onHoldChange();
  }

  private get hasBoxQuestion(): boolean {
    return this.keyCanHaveAnswered || this.pendingPaste() === 'stopped';
  }

  /**
   * When to read the input box once although nothing waits, in `performance.now()`. Without this
   * reading, a false draft or the mark of a stopped delivery would outlive its cause.
   */
  get boxCheckAt(): number | undefined {
    return this.promptHold || !this.hasBoxQuestion ? undefined : this.emptyBoxCheckAt;
  }

  takeBoxCheck(): void {
    this.emptyBoxCheckAt = undefined;
  }

  /** Until then, in `performance.now()`, the screen can miss the last key of a person. */
  get keyQuietUntil(): number {
    return this.quietUntil;
  }

  /** The provider said that it waits for a person, and nothing ended this hold yet. */
  get hasReportedPrompt(): boolean {
    const hold = this.promptHold;
    return hold !== undefined && hold.isReported && !hold.released;
  }

  /** A draft already in the input box when a picker opens belongs to the person. */
  beginLogDraft(
    generation: number,
    prompts: readonly { requestId: string; uncertain: boolean }[],
  ): void {
    const id = prompts.length === 1 && !prompts[0].uncertain ? prompts[0].requestId : undefined;
    this.logDraft = prompts.length ? { id, startGeneration: generation, ended: false } : undefined;
  }

  noteLogKeys(prompts: readonly { requestId: string }[]): void {
    for (const prompt of prompts) this.answeredLogIds.add(prompt.requestId);
  }

  noteLogText(): void {
    // A warning cannot authorize sending text typed after the person accepted it.
    if (this.promptHold?.released && this.promptHold.logPromptIds)
      this.patchPromptHold({
        released: false,
        releasedOverMenu: false,
      });
    this.releasedOnReadableLog = false;
    const draft = this.logDraft;
    if (draft && (draft.id ? this.answeredLogIds.has(draft.id) : this.answeredLogIds.size > 0))
      draft.enterOnly = true;
  }

  get needsEnter(): boolean {
    return this.logDraft?.enterOnly === true;
  }

  get hasLogDraft(): boolean {
    return !!this.logDraft;
  }

  forgetLogDraft(): void {
    this.logDraft = undefined;
  }

  recordLogAnswer(id: string | undefined, state: DraftActiveHumanPromptState, key: string): void {
    // Pre-existing and ambiguous drafts also block a message, but have no proven owner.
    this.logDraft ??= { ended: false };
    if (!id || this.logDraft.id !== id || (this.needsEnter && key !== 'Enter')) return;
    this.logDraft.answer = state;
    this.requestPromptCheck();
  }

  /** An end may arrive while tmux is still acknowledging the key. A release supplies no evidence. */
  recordLogEnds(ended: ReadonlySet<string>): void {
    if (!this.logDraft?.id || !ended.has(this.logDraft.id)) return;
    this.logDraft.ended = true;
    if (this.logDraft.answer) this.requestPromptCheck();
  }

  logAnswerEnded(state: HumanPromptState): boolean {
    const answer = this.logDraft?.ended && this.logDraft.answer;
    return (
      !!answer &&
      state.phase === 'draft_active' &&
      answer.generation === state.generation &&
      answer.executedInputEpoch === state.executedInputEpoch
    );
  }

  recordPersonKey(isDigit: boolean, state?: HumanPromptState): void {
    this.quietUntil = performance.now() + HUMAN_DRAFT_IDLE_GRACE_MS;
    this.keyCanHaveAnswered ||= isDigit;
    if (
      isDigit &&
      state?.phase === 'draft_active' &&
      this.logDraft?.id &&
      !this.needsEnter &&
      this.logDraft.startGeneration === state.generation
    ) {
      this.answeredLogIds.add(this.logDraft.id);
      this.logDraft.answer = state;
    }
  }

  /**
   * No draft and no text of a stopped delivery is left. What waits may try again. A hold because of
   * such text ends here, because perhaps no delivery can start now that would end it.
   */
  recordEmptyBox(hadStoppedText: boolean): void {
    this.keyCanHaveAnswered = false;
    this.logDraft = undefined;
    if (hadStoppedText && this.promptHold && !this.hasReportedPrompt) this.endPromptHold();
    else if (this.promptHold) this.patchPromptHold({ nextCheckAt: performance.now() });
    else this.onHoldChange();
  }

  endPromptHold(): void {
    if (this.prompt) this.changePromptHold(undefined);
  }

  recordPromptNotClear(): void {
    const nextCheckAt = performance.now() + HOLD_CHECK_INTERVAL_MS;
    this.patchOperatorHold({ notClear: true, nextCheckAt });
  }

  /** Something happened that can have cleared the prompt. It never shortens a hold itself. */
  requestHoldCheck(delayMs = 0): void {
    this.requestOperatorCheck(delayMs);
    this.requestPromptCheck(delayMs);
  }

  private requestOperatorCheck(delayMs = 0): void {
    const hold = this.operatorHold;
    if (hold)
      this.patchOperatorHold({ nextCheckAt: Math.max(hold.until, performance.now() + delayMs) });
  }

  /** `startedAt` is in epoch ms. A turn from before the last guarded key proves nothing. */
  recordTurnStart(startedAt: number): void {
    const hold = this.operatorHold;
    if (!hold) return;
    if (startedAt > hold.lastKeyAt) this.patchOperatorHold({ turnStarted: true });
    this.requestOperatorCheck();
  }

  /** Call when no delivery can start that would end a released hold. */
  endReleasedHolds(): void {
    if (this.prompt?.released) this.endPromptHold();
    if (this.operator?.released) this.endOperatorHold();
  }

  /** DevChain saw a menu on the screen and did not see it end. */
  get seesMenu(): boolean {
    const hold = this.promptHold;
    return (
      hold !== undefined &&
      hold.fromScreen &&
      hold.isReported &&
      (hold.screenMenu || hold.logPromptIds?.length !== 0)
    );
  }

  /** A person says that the prompt is clear. `keepsStoppedText`: this says nothing about the box. */
  releaseHolds(
    { keepsStoppedText = false, menuWarningShown = false, logPromptIds }: ReleaseOptions = {},
    isLogReadable = false,
  ): void {
    if (!keepsStoppedText) {
      this.draftEndUnproven = false;
      if (!logPromptIds?.length) this.endStoppedPaste();
    }
    this.releasedOnReadableLog = isLogReadable;
    const until = performance.now() + HUMAN_DRAFT_IDLE_GRACE_MS;
    this.patchOperatorHold({ released: true, notClear: false, until, nextCheckAt: until });
    const releasedOverMenu = menuWarningShown && this.seesMenu;
    this.patchPromptHold({ released: true, releasedOverMenu, nextCheckAt: until });
  }

  markHoldReported(reason: HoldReason): void {
    if (reason === 'operator_input') {
      if (this.operator) this.operator = { ...this.operator, reported: true };
    } else if (this.prompt) this.prompt = { ...this.prompt, reported: true };
  }

  endOperatorHold(): void {
    if (this.operator) this.changeOperatorHold(undefined);
  }

  private patchOperatorHold(patch: Partial<OperatorHold>): void {
    if (this.operatorHold) this.changeOperatorHold({ ...this.operatorHold, ...patch });
  }

  private changeOperatorHold(hold: OperatorHold | undefined): void {
    this.operator = hold;
    this.onHoldChange();
  }

  private patchPromptHold(patch: Partial<PromptHold>): void {
    if (this.promptHold && this.prompt) this.changePromptHold({ ...this.prompt, ...patch });
  }

  private changePromptHold(hold: TerminalInputState['prompt']): void {
    this.prompt = hold;
    this.onHoldChange();
  }

  // The actual pane is resolved only at the write. Keep one sequence per
  // pane so a gesture can reserve its place synchronously without tmux I/O.
  captureComposer(): (paneId?: string) => boolean {
    const sequence = this.guestSequence;
    return (paneId) =>
      !this.signal.aborted &&
      (paneId === undefined || (this.lastGuestInput.get(paneId) ?? 0) <= sequence);
  }

  recordGuestInput(paneId: string, lifetime: GuestLifetime): void {
    if (!this.isCurrentGuest(lifetime)) return;
    this.guestSequence = nextEpoch(this.guestSequence);
    this.lastGuestInput.set(paneId, this.guestSequence);
  }

  // Only an exact observation at the FIFO head can retire a guest. Health
  // failures and registration changes say nothing about the live terminal.
  bindGuest(sessionIdentity: string): GuestLifetime {
    this.signal.throwIfAborted();
    if (this.guest?.sessionIdentity !== sessionIdentity) {
      for (const [pane, input] of this.pendingPastes) {
        if (!input.managed) this.pendingPastes.delete(pane);
        else delete input.guest;
      }
      this.guest = { sessionIdentity };
    }
    return this.guest;
  }

  isCurrentGuest(lifetime: GuestLifetime): boolean {
    return !this.signal.aborted && this.guest === lifetime;
  }

  pendingPaste(paneId?: string): PendingPaste | undefined {
    // When either destination is unknown, it may be the pane with unsent input.
    let pending: PendingPaste | undefined;
    for (const [id, input] of this.pendingPastes) {
      if (paneId !== undefined && id !== undefined && id !== paneId) continue;
      pending = strongestPaste(pending, strongestPaste(input.managed, input.guest));
      if (pending === 'interrupted') return pending;
    }
    return pending;
  }

  recordPaste(paneId: string | undefined, kind: PendingPaste, guest?: GuestLifetime): void {
    if (this.signal.aborted || (guest && !this.isCurrentGuest(guest))) return;
    const input = this.pendingPastes.get(paneId) ?? {};
    const owner = guest ? 'guest' : 'managed';
    input[owner] = strongestPaste(input[owner], kind);
    this.pendingPastes.set(paneId, input);
  }

  /** The text of a stopped delivery is gone, or a person accepts it. Other input stays. */
  endStoppedPaste(paneId?: string): void {
    for (const [id, input] of this.pendingPastes) {
      if (paneId !== undefined && id !== undefined && id !== paneId) continue;
      if (input.managed !== 'stopped') continue;
      if (input.guest) delete input.managed;
      else this.pendingPastes.delete(id);
    }
  }

  recordSubmission(paneId: string | undefined, guest?: GuestLifetime): void {
    if (this.signal.aborted || (guest && !this.isCurrentGuest(guest))) return;
    if (paneId === undefined) return;
    // The Enter can have answered a prompt and left the text of a stopped delivery in the box.
    if (this.pendingPastes.get(paneId)?.managed === 'stopped')
      this.pendingPastes.set(paneId, { managed: 'stopped' });
    else this.pendingPastes.delete(paneId);
  }

  dispose(): void {
    this.lifetime.abort();
    this.pendingPastes.clear();
    this.lastGuestInput.clear();
    this.queue = undefined;
    this.endPromptHold();
    this.endOperatorHold();
  }
}

@Injectable()
export class HumanPromptStateService {
  private readonly states = new Map<string, HumanPromptState>();
  private readonly draftTracking = new Map<string, DraftTrackingState>();
  private readonly draftTargets = new Map<string, symbol>();
  private readonly terminalInputs = new Map<string, TerminalInputState>();
  private readonly paneContinuations = new Map<string, symbol>();
  private readonly holdWatchers = new Set<(sanitizedName: string) => void>();

  /**
   * Calls `watcher` after each change of a hold or of what waits for it, also from inside a pane
   * operation. So it must not wait for the pane.
   */
  watchHolds(watcher: (sanitizedName: string) => void): () => void {
    this.holdWatchers.add(watcher);
    return () => this.holdWatchers.delete(watcher);
  }

  /** The state of a terminal that had input, without making one. */
  findTerminalInput(name: string): TerminalInputState | undefined {
    return this.terminalInputs.get(this.keyFor(name));
  }

  getOperatorHold(name: string): OperatorHold | undefined {
    return this.findTerminalInput(name)?.operatorHold;
  }

  getHoldReason(name: string): HoldReason | undefined {
    return this.findTerminalInput(name)?.holdReason;
  }

  /** Whether a new automatic delivery can need a place behind earlier input. */
  hasAnyLine(): boolean {
    for (const terminal of this.terminalInputs.values())
      if (terminal.promptHold || terminal.hasLine || terminal.hasLogDraft) return true;
    return false;
  }

  /** The time in ms until a waiting message may try again. Zero without a hold. */
  getHoldDelay(name: string): number {
    const nextCheckAt = this.findTerminalInput(name)?.nextCheckAt;
    return nextCheckAt === undefined ? 0 : Math.max(0, Math.ceil(nextCheckAt - performance.now()));
  }

  /** Resolves when it is the turn of `notice` to try again, or when `signal` aborts. */
  async waitForTurn(name: string, notice: WaitingNotice, signal: AbortSignal): Promise<void> {
    const key = this.keyFor(name);
    const getDelay = () => {
      const terminal = this.findTerminalInput(key);
      // A key that answers the prompt can also start a draft, and its end changes no hold.
      const blocked =
        terminal &&
        (!terminal.isNoticeNext(notice) ||
          (terminal.promptHold && this.getState(key).phase === 'draft_active'));
      return this.getHoldDelay(key) || (blocked ? HOLD_CHECK_INTERVAL_MS : 0);
    };
    for (let ms = getDelay(); ms > 0; ms = getDelay()) {
      if (signal.aborted) return;
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          unwatch();
          signal.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(finish, ms);
        const unwatch = this.watchHolds((changed) => {
          if (changed === key) finish();
        });
        signal.addEventListener('abort', finish, { once: true });
      });
    }
  }

  captureTerminalInput(name: string): TerminalInputState {
    const key = this.keyFor(name);
    let current = this.terminalInputs.get(key);
    if (!current) {
      current = new TerminalInputState(() => {
        for (const watcher of [...this.holdWatchers]) watcher(key);
      });
      this.terminalInputs.set(key, current);
    }
    return current;
  }

  rememberPaneContinuation(name: string): symbol {
    const token = Symbol();
    this.paneContinuations.set(this.keyFor(name), token);
    return token;
  }

  takePaneContinuation(name: string): symbol | undefined {
    const key = this.keyFor(name);
    const token = this.paneContinuations.get(key);
    this.paneContinuations.delete(key);
    return token;
  }

  captureDraftTarget(name: string): symbol {
    const key = this.keyFor(name);
    const target = this.draftTargets.get(key) ?? Symbol();
    this.draftTargets.set(key, target);
    return target;
  }

  isCurrentDraftTarget(name: string, target: symbol): boolean {
    return this.draftTargets.get(this.keyFor(name)) === target;
  }

  invalidateDraftTarget(name: string): void {
    this.draftTargets.delete(this.keyFor(name));
  }

  sameInput(name: string, before: HumanPromptState): boolean {
    const current = this.getState(name);
    return (
      before.generation === current.generation &&
      before.executedInputEpoch === current.executedInputEpoch
    );
  }

  getState(tmuxSessionName: string): HumanPromptState {
    return this.states.get(this.keyFor(tmuxSessionName)) ?? INITIAL_STATE;
  }

  recordPromptText(
    tmuxSessionName: string,
    plainTextCharacterCount?: number,
    inputWritePending = false,
  ): DraftActiveHumanPromptState {
    const key = this.keyFor(tmuxSessionName);
    const current = this.getState(tmuxSessionName);
    const currentTracking = this.draftTracking.get(key);
    const exactCharacterCount = nextExactCharacterCount(
      current,
      currentTracking,
      plainTextCharacterCount,
    );
    const next: DraftActiveHumanPromptState = {
      executedInputEpoch: current.executedInputEpoch,
      phase: 'draft_active',
      generation: nextEpoch(current.generation),
    };
    this.states.set(key, next);
    this.draftTracking.set(key, {
      exactCharacterCount,
      inputWritePending,
      lastHumanInputAt: Date.now(),
      lastEscapeAt: null,
      lastEscapeGeneration: null,
    });
    return next;
  }

  forgetDraftClearEvidence(tmuxSessionName: string, expectedGeneration: number): void {
    this.patchLiveDraftTracking(this.keyFor(tmuxSessionName), expectedGeneration, {
      exactCharacterCount: null,
      lastEscapeAt: null,
      lastEscapeGeneration: null,
    });
  }

  /** Changes the tracking of a live draft only; a replaced or ended draft keeps its state. */
  private patchLiveDraftTracking(
    key: string,
    expectedGeneration: number,
    patch: Partial<DraftTrackingState>,
  ): void {
    const current = this.states.get(key);
    const tracking = this.draftTracking.get(key);
    if (
      current?.phase !== 'draft_active' ||
      current.generation !== expectedGeneration ||
      !tracking
    ) {
      return;
    }
    this.draftTracking.set(key, { ...tracking, ...patch });
  }

  recordControlInput(
    tmuxSessionName: string,
    expectedGeneration: number,
    tmuxKey: string,
    providerName?: string | null,
  ): PromptControlInputResult {
    const key = this.keyFor(tmuxSessionName);
    const current = this.states.get(key) ?? INITIAL_STATE;
    if (current.phase !== 'draft_active' || current.generation !== expectedGeneration) {
      return { accepted: false, state: current };
    }

    const now = Date.now();
    const tracking = this.draftTracking.get(key) ?? {
      exactCharacterCount: null,
      inputWritePending: false,
      lastHumanInputAt: now,
      lastEscapeAt: null,
      lastEscapeGeneration: null,
    };
    const isDoubleEscape =
      tmuxKey === 'Escape' &&
      tracking.lastEscapeGeneration === current.generation &&
      tracking.lastEscapeAt !== null &&
      now - tracking.lastEscapeAt <= DOUBLE_ESCAPE_CLEAR_WINDOW_MS;
    const isProviderClear = providerTraits(providerName).draftClearKeys.includes(tmuxKey);

    if (
      !tracking.inputWritePending &&
      !this.terminalInputs.get(key)?.needsEnter &&
      (isDoubleEscape ||
        isProviderClear ||
        (tmuxKey === 'BSpace' && tracking.exactCharacterCount === 1))
    ) {
      const next = this.moveToAwaiting(key, current);
      return { accepted: true, cleared: true, state: next };
    }

    const next: DraftActiveHumanPromptState = {
      ...current,
      generation: nextEpoch(current.generation),
    };
    this.states.set(key, next);
    this.draftTracking.set(key, {
      exactCharacterCount:
        tmuxKey === 'BSpace' && tracking.exactCharacterCount !== null
          ? Math.max(0, tracking.exactCharacterCount - 1)
          : null,
      inputWritePending: tracking.inputWritePending,
      lastHumanInputAt: now,
      lastEscapeAt: tmuxKey === 'Escape' ? now : null,
      lastEscapeGeneration: tmuxKey === 'Escape' ? next.generation : null,
    });
    return { accepted: true, cleared: false, state: next };
  }

  transitionToAwaiting(
    tmuxSessionName: string,
    expectedGeneration: number,
    allowPendingWrite = false,
    boundary: 'draft-replaced' | 'unwritten' | 'verified' = 'draft-replaced',
  ): PromptAwaitingTransitionResult {
    const key = this.keyFor(tmuxSessionName);
    const current = this.states.get(key) ?? INITIAL_STATE;
    const tracking = this.draftTracking.get(key);
    if (
      current.phase !== 'draft_active' ||
      current.generation !== expectedGeneration ||
      (!allowPendingWrite && tracking?.inputWritePending === true)
    ) {
      return { accepted: false, state: current };
    }

    const next = this.moveToAwaiting(key, current, boundary);
    return { accepted: true, state: next };
  }

  /**
   * Ends a draft that is proven to be empty, without a further quiet time. False when input came in
   * between.
   */
  endDraft(tmuxSessionName: string, expectedGeneration: number): boolean {
    const { accepted, state } = this.transitionToAwaiting(
      tmuxSessionName,
      expectedGeneration,
      false,
      'verified',
    );
    if (!accepted || state.phase !== 'awaiting_stable_idle') return false;
    this.moveToInactive(this.keyFor(tmuxSessionName), state);
    return true;
  }

  confirmPromptTextWritten(tmuxSessionName: string, expectedGeneration: number): HumanPromptState {
    const key = this.keyFor(tmuxSessionName);
    this.patchLiveDraftTracking(key, expectedGeneration, { inputWritePending: false });
    return this.states.get(key) ?? INITIAL_STATE;
  }

  getManualReleaseEligibleAt(
    tmuxSessionName: string,
    delayMs = HUMAN_DRAFT_MANUAL_RELEASE_DELAY_MS,
  ): number | null {
    const key = this.keyFor(tmuxSessionName);
    const current = this.states.get(key) ?? INITIAL_STATE;
    const tracking = this.draftTracking.get(key);
    if (current.phase !== 'draft_active' || !tracking) return null;
    return tracking.lastHumanInputAt + delayMs;
  }

  recordExecutedInput(tmuxSessionName: string): HumanPromptState {
    const key = this.keyFor(tmuxSessionName);
    const current = this.states.get(key) ?? INITIAL_STATE;
    const next = {
      ...current,
      ...(current.phase === 'awaiting_stable_idle' && {
        quietUntil: performance.now() + HUMAN_DRAFT_IDLE_GRACE_MS,
      }),
      executedInputEpoch: nextEpoch(current.executedInputEpoch),
    } satisfies HumanPromptState;
    this.states.set(key, next);
    return next;
  }

  getQuietSnapshot(tmuxSessionName: string): HumanPromptQuietSnapshot | null {
    const current = this.getState(tmuxSessionName);
    if (current.phase !== 'awaiting_stable_idle') return null;
    return {
      expectedGeneration: current.generation,
      executedInputEpoch: current.executedInputEpoch,
    };
  }

  releaseIfQuiet(tmuxSessionName: string, snapshot: HumanPromptQuietSnapshot): boolean {
    const key = this.keyFor(tmuxSessionName);
    const current = this.states.get(key) ?? INITIAL_STATE;
    if (
      current.phase !== 'awaiting_stable_idle' ||
      current.generation !== snapshot.expectedGeneration ||
      current.executedInputEpoch !== snapshot.executedInputEpoch
    ) {
      return false;
    }

    this.moveToInactive(key, current);
    return true;
  }

  getForceSnapshot(tmuxSessionName: string): ForcePromptSnapshot | null {
    const current = this.getState(tmuxSessionName);
    if (current.phase === 'draft_active') return null;
    return {
      phase: current.phase,
      generation: current.generation,
      executedInputEpoch: current.executedInputEpoch,
    };
  }

  applyForceDelivery(tmuxSessionName: string, snapshot: ForcePromptSnapshot): boolean {
    const key = this.keyFor(tmuxSessionName);
    const current = this.states.get(key) ?? INITIAL_STATE;
    if (
      current.phase === 'draft_active' ||
      current.phase !== snapshot.phase ||
      current.generation !== snapshot.generation ||
      current.executedInputEpoch !== snapshot.executedInputEpoch
    ) {
      return false;
    }

    if (current.phase === 'awaiting_stable_idle') this.moveToInactive(key, current);
    return true;
  }

  clearSession(tmuxSessionName: string): void {
    const key = this.keyFor(tmuxSessionName);
    this.terminalInputs.get(key)?.dispose();
    this.terminalInputs.delete(key);
    this.paneContinuations.delete(key);
    this.draftTargets.delete(key);
    this.states.delete(key);
    this.draftTracking.delete(key);
  }

  clear(): void {
    for (const input of this.terminalInputs.values()) input.dispose();
    this.terminalInputs.clear();
    this.paneContinuations.clear();
    this.draftTargets.clear();
    this.states.clear();
    this.draftTracking.clear();
  }

  private moveToInactive(
    key: string,
    { generation, executedInputEpoch }: AwaitingStableIdleHumanPromptState,
  ): void {
    this.states.set(key, { phase: 'inactive', generation, executedInputEpoch });
    this.draftTracking.delete(key);
  }

  private moveToAwaiting(
    key: string,
    current: DraftActiveHumanPromptState,
    boundary: 'draft-replaced' | 'unwritten' | 'verified' = 'draft-replaced',
  ): AwaitingStableIdleHumanPromptState {
    const terminal = this.captureTerminalInput(key);
    if (boundary !== 'unwritten') {
      this.draftTargets.delete(key);
      terminal.draftEndUnproven = boundary === 'draft-replaced';
    }
    terminal.forgetLogDraft();
    const next: AwaitingStableIdleHumanPromptState = {
      ...current,
      phase: 'awaiting_stable_idle',
      quietUntil: performance.now() + HUMAN_DRAFT_IDLE_GRACE_MS,
      generation: nextEpoch(current.generation),
    };
    this.states.set(key, next);
    this.draftTracking.delete(key);
    return next;
  }

  private keyFor(tmuxSessionName: string): string {
    const key = sanitizeTmuxSessionName(tmuxSessionName);
    if (!key) throw new Error('Tmux session name must contain at least one safe character');
    return key;
  }
}

function nextEpoch(current: number): number {
  if (!Number.isSafeInteger(current) || current === Number.MAX_SAFE_INTEGER) {
    throw new Error('Human prompt epoch exhausted');
  }
  return current + 1;
}

function nextExactCharacterCount(
  current: HumanPromptState,
  tracking: DraftTrackingState | undefined,
  addedCharacters: number | undefined,
): number | null {
  if (addedCharacters === undefined) return null;
  if (current.phase !== 'draft_active') return addedCharacters;
  if (tracking?.exactCharacterCount === null || tracking?.exactCharacterCount === undefined) {
    return null;
  }
  return tracking.exactCharacterCount + addedCharacters;
}
