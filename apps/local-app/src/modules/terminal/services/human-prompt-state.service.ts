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

const INITIAL_STATE: InactiveHumanPromptState = Object.freeze({
  phase: 'inactive',
  generation: 0,
  executedInputEpoch: 0,
});

export function sanitizeTmuxSessionName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_.-]/g, '');
}

type PendingPaste = 'eligible' | 'no-note' | 'interrupted';
interface GuestLifetime {
  readonly sessionIdentity: string;
}

function strongestPaste(a?: PendingPaste, b?: PendingPaste): PendingPaste | undefined {
  if (a === 'interrupted' || b === 'interrupted') return 'interrupted';
  if (a === 'no-note' || b === 'no-note') return 'no-note';
  return a ?? b;
}

// Draft generations can change while a pane write is in flight. Its effect on
// automation belongs to the terminal lifetime captured before FIFO admission.
export class TerminalInputState {
  private readonly lifetime = new AbortController();
  readonly signal = this.lifetime.signal;
  private readonly pendingPastes = new Map<
    string | undefined,
    { managed?: PendingPaste; guest?: PendingPaste }
  >();
  private guest?: GuestLifetime;
  private guestSequence = 0;
  private readonly lastGuestInput = new Map<string, number>();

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

  recordSubmission(paneId: string | undefined, guest?: GuestLifetime): void {
    if (this.signal.aborted || (guest && !this.isCurrentGuest(guest))) return;
    if (paneId !== undefined) this.pendingPastes.delete(paneId);
  }

  dispose(): void {
    this.lifetime.abort();
    this.pendingPastes.clear();
    this.lastGuestInput.clear();
  }
}

@Injectable()
export class HumanPromptStateService {
  private readonly states = new Map<string, HumanPromptState>();
  private readonly draftTracking = new Map<string, DraftTrackingState>();
  private readonly draftTargets = new Map<string, symbol>();
  private readonly terminalInputs = new Map<string, TerminalInputState>();
  private readonly paneContinuations = new Map<string, symbol>();

  captureTerminalInput(name: string): TerminalInputState {
    const key = this.keyFor(name);
    let current = this.terminalInputs.get(key);
    if (!current) {
      current = new TerminalInputState();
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
    boundary: 'draft-replaced' | 'unwritten' = 'draft-replaced',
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
    boundary: 'draft-replaced' | 'unwritten' = 'draft-replaced',
  ): AwaitingStableIdleHumanPromptState {
    if (boundary === 'draft-replaced') this.draftTargets.delete(key);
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
