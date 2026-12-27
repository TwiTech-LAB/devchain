import { tmuxPaneTarget } from './types';
import { TTY_COMMAND_TIMEOUT_MS } from './tmux-control-client';
import { isAuthoritativeMissingTmuxResponse } from './lifecycle';
import type { ProcessExecutor } from '../process-executor/process-executor.port';
import type {
  SessionTarget,
  PinnedPane,
  DeliveryOptions,
  DeliveryResult,
  GuardedDeliveryResult,
} from './types';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { HoldReason } from '../human-prompt-state.service';
import { providerTraits } from '../../../providers/adapters/provider-traits';
import type { ProviderTraits } from '../../../providers/provider-traits.types';
import { findInputRow, showsInputBox } from './prompt-box';
import { captureHistory, captureStrict, GUEST_IDENTITY, parseGuestPane } from './capture';
import { readForegroundState, type ForegroundFailure, type ForegroundState } from './foreground';
import { generateDeliveryNonce } from '../../../../common/delivery-nonce';
import { FOLLOW_NOTE } from '../../../../common/follow-note';
import { createLogger } from '../../../../common/logging/logger';

const logger = createLogger('TerminalIODelivery');

const DEFAULT_POST_PASTE_DELAY_MS = 250;
const MAX_POST_PASTE_DELAY_MS = 5000;
const DEFAULT_MAX_ATTEMPTS = 2;
const DEFAULT_CONFIRM_TIMEOUT_MS = 2000;
const CONFIRM_POLL_INTERVAL_MS = 150;
const CONFIRM_TAIL_LINES = 10;
const MIN_FOLLOW_NOTE_DELAY_MS = 100;
const SUBMIT_CHECK_INTERVAL_MS = 150;
const SUBMIT_CHECK_TIMEOUT_MS = 2000;

interface ConfirmationBaseline {
  readonly output: string | undefined;
}

interface PreparedBuffer {
  readonly name: string;
}

export type ForegroundStage =
  | 'entry'
  | 'pre_keys'
  | 'paste'
  | 'follow_note'
  | 'submit'
  | 'submit_retry'
  | 'resubmit'
  | 'escape'
  | 'fallback_submit'
  | 'composer_paste'
  | 'composer_submit';
// False when a human gave DevChain input to the pane after the delivery took the pane lock.
export type SubmitGuard = () => boolean;

function clampDelay(raw: number | undefined, fallback: number): number {
  const v = raw ?? fallback;
  return Number.isFinite(v) ? Math.min(MAX_POST_PASTE_DELAY_MS, Math.max(0, v)) : 0;
}

function extractPasteIndicatorLines(text: string): Set<string> {
  return new Set(
    text
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => /pasted/i.test(l)),
  );
}

async function confirmPasteDelivery(
  executor: ProcessExecutor,
  target: SessionTarget,
  nonce: string,
  baseline: string | undefined,
  timeoutMs: number,
): Promise<{
  confirmed: boolean;
  method?: 'nonce' | 'paste_indicator' | 'paste_changed';
  captureError?: boolean;
}> {
  const baselinePasteLines = baseline != null ? extractPasteIndicatorLines(baseline) : null;
  const startedAt = Date.now();

  while (true) {
    const result = await captureStrict(executor, target, CONFIRM_TAIL_LINES);

    if (!result.ok) {
      return { confirmed: false, captureError: true };
    }

    if (result.output.includes(nonce)) {
      return { confirmed: true, method: 'nonce' };
    }

    if (baselinePasteLines != null) {
      const currentPasteLines = extractPasteIndicatorLines(result.output);
      const hasNewLine = [...currentPasteLines].some((l) => !baselinePasteLines.has(l));
      if (hasNewLine) {
        return { confirmed: true, method: 'paste_indicator' };
      }
      if (result.output !== baseline && currentPasteLines.size > 0) {
        return { confirmed: true, method: 'paste_changed' };
      }
    }

    if (Date.now() - startedAt >= timeoutMs) {
      return { confirmed: false };
    }

    await new Promise<void>((r) => setTimeout(r, CONFIRM_POLL_INTERVAL_MS));
  }
}

async function loadBuffer(
  executor: ProcessExecutor,
  bufferName: string,
  content: string,
  signal?: AbortSignal,
): Promise<void> {
  const result = await executor.run({
    argv: ['tmux', 'load-buffer', '-b', bufferName, '-'],
    mode: 'pipe',
    input: content,
    signal,
  });
  if (!result.success) {
    throw new BufferLoadError(`Failed to load tmux buffer "${bufferName}": ${result.stderr}`);
  }
}

class BufferLoadError extends Error {}

class GuestPane implements PinnedPane {
  inputPossible = false;

  constructor(
    readonly name: string,
    readonly paneId: string,
    readonly sessionIdentity: string,
    readonly panePid: string,
  ) {}
}

class GuestWriteRefused extends Error {}

function tmuxKeyArgument(value: string): string {
  // The legacy tmux command parser treats a trailing semicolon as a
  // command separator even in a quoted argument.
  if (value.endsWith(';') || value.includes('\0')) throw new Error('Invalid guest key');
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

async function writeGuestPane(
  executor: ProcessExecutor,
  pane: GuestPane,
  command: string,
): Promise<void> {
  // The comparison and the write run on one server connection. A new
  // server at the same socket may already have recycled the pane number.
  const identity = [pane.sessionIdentity, pane.paneId, pane.panePid, pane.name].join(' ');
  const earlierInput = pane.inputPossible;
  pane.inputPossible = true;
  const result = await executor.run({
    argv: [
      'tmux',
      'if-shell',
      '-F',
      '-t',
      pane.paneId,
      '#{==:' + GUEST_IDENTITY + ',' + identity + '}',
      command + ' ; display-message -p guest-written',
      'display-message -p guest-refused',
    ],
    mode: 'pipe',
  });
  if (result.success && result.exitCode === 0 && !result.timedOut && !result.truncated) {
    if (result.stdout === 'guest-written\n') return;
    if (result.stdout === 'guest-refused\n') {
      // The refusal excludes only this write. A prior paste or pre-key can still be present.
      pane.inputPossible = earlierInput;
      throw new GuestWriteRefused('Guest pane changed during delivery');
    }
  }
  throw new Error('Guest pane write was not confirmed');
}

async function pasteBuffer(
  executor: ProcessExecutor,
  bufferName: string,
  target: SessionTarget | PinnedPane,
  signal?: AbortSignal,
  { deleteAfter = false } = {},
): Promise<void> {
  if (target instanceof GuestPane)
    return writeGuestPane(executor, target, `paste-buffer -b ${bufferName} -t ${target.paneId}`);
  const result = await executor.run({
    argv: [
      'tmux',
      'paste-buffer',
      ...(deleteAfter ? ['-d'] : []),
      '-b',
      bufferName,
      '-t',
      tmuxPaneTarget(target),
    ],
    mode: 'pipe',
    signal,
  });
  if (!result.success) {
    throw new Error(`Failed to paste tmux buffer: ${result.stderr}`);
  }
}

async function deleteBuffer(
  executor: ProcessExecutor,
  bufferName: string,
  signal?: AbortSignal,
): Promise<void> {
  await executor.run({
    argv: ['tmux', 'delete-buffer', '-b', bufferName],
    mode: 'pipe',
    signal,
  });
}

async function sendKeys(
  executor: ProcessExecutor,
  target: SessionTarget,
  keys: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  if (!keys.length) return;
  if (target instanceof GuestPane)
    return writeGuestPane(
      executor,
      target,
      `send-keys -t ${target.paneId} ${keys.map(tmuxKeyArgument).join(' ')}`,
    );
  const result = await executor.run({
    argv: ['tmux', 'send-keys', '-t', tmuxPaneTarget(target), ...keys],
    mode: 'pipe',
    signal,
  });
  if (!result.success) {
    throw new Error(`Failed to send keys to "${target.name}": ${result.stderr}`);
  }
}

// An ESC[201~ in the text would end the bracketed paste, and the CLI would read the rest as
// typed keys. Tab, LF and CR stay.
function withoutPasteControls(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '');
}

// Provider (`/compact`) and shell (`!git status`) commands would absorb the note. The check
// reads the text as the CLI receives it: a removed character can hide a leading command.
export function startsWithCommand(text: string): boolean {
  return /^\s*[/!]/.test(withoutPasteControls(text));
}

export function isSubmission(keys: readonly string[]): boolean {
  return keys.length === 1 && (keys[0] === 'Enter' || keys[0] === 'C-m');
}

function shouldTypeFollowNote(
  text: string,
  options: { followNote?: boolean; bracketed: boolean; submitKeys: readonly string[] },
): boolean {
  return (
    options.followNote === true &&
    options.bracketed &&
    options.submitKeys.length > 0 &&
    !startsWithCommand(text)
  );
}

async function typeFollowNote(
  executor: ProcessExecutor,
  target: SessionTarget,
  postPasteDelayMs: number,
  guard?: DeliveryGuard,
): Promise<void> {
  await guard?.check('follow_note');
  guard?.authorize('follow_note');
  try {
    await sendKeys(executor, target, ['-l', '--', FOLLOW_NOTE]);
  } catch {
    return;
  }
  await new Promise((r) => setTimeout(r, Math.max(postPasteDelayMs, MIN_FOLLOW_NOTE_DELAY_MS)));
}

async function sendSubmitKeysWithRetry(
  executor: ProcessExecutor,
  target: SessionTarget,
  keys: readonly string[],
  guard?: DeliveryGuard,
  firstWriteChecked = false,
): Promise<void> {
  if (keys.length === 0) return;
  if (!firstWriteChecked) await guard?.check('submit');
  guard?.authorize(firstWriteChecked ? 'resubmit' : 'submit');
  try {
    await sendKeys(executor, target, keys);
  } catch (error) {
    if (guard?.humanPrompt || guard?.guest || guard?.nonReplayable || guard?.passesMenu)
      throw error;
    await new Promise((r) => setTimeout(r, 150));
    await guard?.check('submit_retry');
    guard?.authorize('submit_retry');
    await sendKeys(executor, target, keys);
  }
  guard?.recordSubmission(keys);
}

// The input box goes from its marker through the end of the capture.
function isMessageInInputBox(output: string, marker: string, nonce: string | undefined): boolean {
  const lines = output.split('\n');
  const inputStart = findInputRow(lines, marker);
  if (inputStart === -1) return false;
  const inputBox = lines.slice(inputStart).join('\n');
  return (nonce != null && inputBox.includes(`[MsgId:${nonce}]`)) || /\[Pasted/i.test(inputBox);
}

// Presses the submit keys once more when the message is still in the input box 2 s after
// the first submit. A prompt of the provider can hide the box with the message in it, so a
// screen without the box proves nothing. The first Enter can already have chosen an entry of such
// a prompt: the check after it only keeps later writes back. Throws only when a prompt stops the
// delivery: the delivery has already happened, and a failed delivery is resent, which would
// duplicate the message. Logs never include pane text.
async function resubmitIfStillInInputBox(
  executor: ProcessExecutor,
  target: SessionTarget,
  options: { marker: string; nonce?: string; submitKeys: readonly string[] },
  guard?: DeliveryGuard,
  submitGuard?: SubmitGuard,
): Promise<void> {
  const startedAt = Date.now();
  let polls = 0;
  while (true) {
    await new Promise((r) => setTimeout(r, SUBMIT_CHECK_INTERVAL_MS));
    const result = await captureStrict(executor, target, CONFIRM_TAIL_LINES).catch(() => undefined);
    if (!result?.ok) return;
    polls += 1;
    if (!isMessageInInputBox(result.output, options.marker, options.nonce)) {
      if (guard?.checksLaterWrites && !showsInputBox(options.marker, result.output.split('\n')))
        await guard.check('resubmit').catch((error: unknown) => {
          if (error instanceof DeliveryStoppedError) throw error;
        });
      return;
    }
    if (Date.now() - startedAt + SUBMIT_CHECK_INTERVAL_MS > SUBMIT_CHECK_TIMEOUT_MS) break;
  }

  try {
    await guard?.check('resubmit');
    if (submitGuard && !submitGuard()) return;
  } catch (error) {
    if (error instanceof DeliveryStoppedError) throw error;
    return;
  }

  const logContext = {
    sessionName: target.name,
    nonce: options.nonce,
    polls,
    elapsedMs: Date.now() - startedAt,
  };
  logger.warn(logContext, 'Message still in the input box after submit; submitting once more');
  try {
    await sendSubmitKeysWithRetry(executor, target, options.submitKeys, guard, true);
  } catch (error) {
    if (error instanceof DeliveryStoppedError) throw error;
    logger.warn(
      { ...logContext, error: error instanceof Error ? error.message : String(error) },
      'Extra submit failed',
    );
  }
}

async function pasteAndSubmit(
  executor: ProcessExecutor,
  target: SessionTarget | PinnedPane,
  text: string,
  options: {
    bracketed: boolean;
    submitKeys: readonly string[];
    preKeys?: readonly string[];
    preDelayMs?: number;
    postPasteDelayMs: number;
    confirm: boolean;
    nonce?: string;
    confirmTimeoutMs: number;
    followNote?: boolean;
    baselineAfterPreKeys?: boolean;
    inputPromptMarker?: string;
  },
  guard?: DeliveryGuard,
  submitGuard?: SubmitGuard,
): Promise<{ method?: 'nonce' | 'paste_indicator' | 'paste_changed' }> {
  // Set while a tmux buffer exists that this call must delete on failure.
  let pendingBuffer: PreparedBuffer | undefined;
  let baseline: ConfirmationBaseline | undefined;
  try {
    if (options.preKeys?.length) {
      if (guard?.prepareBeforeKeys) {
        if (options.confirm && options.nonce && !options.baselineAfterPreKeys)
          baseline = await captureConfirmationBaseline(executor, target);
        pendingBuffer = await prepareBuffer(executor, target, text, options.bracketed);
      }
      await guard?.check('pre_keys');
      if (!guard?.passesMenu) {
        guard?.authorize('pre_keys');
        await sendKeys(executor, target, options.preKeys);
        if (options.preDelayMs && options.preDelayMs > 0) {
          await new Promise((r) => setTimeout(r, options.preDelayMs));
        }
      }
    }

    if (options.confirm && options.nonce)
      baseline ??= await captureConfirmationBaseline(executor, target);
    pendingBuffer ??= await prepareBuffer(executor, target, text, options.bracketed);

    await guard?.check('paste');
    const priorPaste = guard?.pastePossible;
    guard?.authorize('paste');
    try {
      await pasteBuffer(executor, pendingBuffer.name, target);
    } catch (error) {
      // Only a definitive refusal proves this attempt could not have pasted.
      if (guard && !priorPaste && error instanceof GuestWriteRefused) guard.pastePossible = false;
      throw error;
    }
    await deleteBuffer(executor, pendingBuffer.name);
    pendingBuffer = undefined;

    let method: 'nonce' | 'paste_indicator' | 'paste_changed' | undefined;
    if (options.confirm && options.nonce) {
      const confirmation = await confirmPasteDelivery(
        executor,
        target,
        options.nonce,
        baseline?.output,
        options.confirmTimeoutMs,
      );

      if (confirmation.confirmed) {
        if (options.postPasteDelayMs > 0) {
          await new Promise((r) => setTimeout(r, options.postPasteDelayMs));
        }
      } else if (confirmation.captureError) {
        await new Promise((r) => setTimeout(r, options.postPasteDelayMs));
      } else {
        throw new PasteNotConfirmedError(target.name, options.nonce);
      }
      method = confirmation.method;
    } else if (options.postPasteDelayMs > 0) {
      await new Promise((r) => setTimeout(r, options.postPasteDelayMs));
    }

    if (!guard?.passesMenu && shouldTypeFollowNote(text, options)) {
      await typeFollowNote(executor, target, options.postPasteDelayMs, guard);
    }
    await sendSubmitKeysWithRetry(executor, target, options.submitKeys, guard);
    const mayResubmit = !guard?.humanPrompt && !guard?.passesMenu;
    if (mayResubmit && options.inputPromptMarker && options.submitKeys.length > 0) {
      await resubmitIfStillInInputBox(
        executor,
        target,
        { marker: options.inputPromptMarker, nonce: options.nonce, submitKeys: options.submitKeys },
        guard,
        submitGuard,
      );
    }

    return { method };
  } catch (error) {
    if (pendingBuffer) {
      await deleteBuffer(executor, pendingBuffer.name).catch(() => undefined);
    }
    throw error;
  }
}

function bufferContent(target: SessionTarget, text: string, bracketed: boolean) {
  const prepared = (bracketed ? withoutPasteControls(text) : text).replace(/\r?\n/g, '\r');
  const payload = bracketed ? `\x1b[200~${prepared}\x1b[201~` : prepared;
  const safeSession = target.name.replace(/[^a-zA-Z0-9_.-]/g, '');
  const name = `devchain-${safeSession}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

  return { name, payload };
}

export function ttyPasteCommands(
  executor: ProcessExecutor,
  target: SessionTarget,
  text: string,
): Record<'load' | 'paste' | 'remove', (signal: AbortSignal) => Promise<void>> {
  const { name, payload } = bufferContent(target, text, false);
  return {
    load: (signal) => loadBuffer(executor, name, payload, signal),
    // tmux deletes the buffer when it runs the paste, also if DevChain stops before cleanup.
    paste: (signal) => pasteBuffer(executor, name, target, signal, { deleteAfter: true }),
    remove: (signal) => deleteBuffer(executor, name, signal).catch(() => undefined),
  };
}

async function prepareBuffer(
  executor: ProcessExecutor,
  target: SessionTarget,
  text: string,
  bracketed: boolean,
  signal?: AbortSignal,
): Promise<PreparedBuffer> {
  const { name, payload } = bufferContent(target, text, bracketed);
  try {
    await loadBuffer(executor, name, payload, signal);
  } catch (error) {
    if (signal) discardComposerBuffer(executor, name);
    throw error;
  }
  return { name };
}

// Each buffer has a unique name. Its cleanup can finish outside the pane queue after cancellation.
function discardComposerBuffer(executor: ProcessExecutor, name: string): void {
  void deleteBuffer(executor, name, AbortSignal.timeout(2000)).catch(() => undefined);
}

export type ImageWriteResult = 'delivered' | 'recognized' | 'unconfirmed' | 'uncertain';

export function draftChipCount(
  screen: string,
  filename: string,
  chip: NonNullable<ProviderTraits['imagePasteChip']>,
): number {
  const lines = screen.split('\n');
  const rules = lines.flatMap((line, i) => (/^\s*[─━]{3}/.test(line) ? [i] : []));
  if (rules.length < 2) return 0;
  let editor = '';
  for (const row of lines.slice(rules[rules.length - 2] + 1, rules[rules.length - 1])) {
    // Copilot indents continuations by two columns and can consume the space after a chip label.
    const indented = row.startsWith('  ');
    const text = indented ? row.slice(2) : row;
    if (
      indented &&
      !text.startsWith(' ') &&
      chip.prefixes.some((prefix) => editor.endsWith(prefix.trimEnd()))
    ) {
      editor += ' ';
    }
    editor += text;
  }
  if (!editor.trimStart().startsWith(chip.prompt)) return 0;
  return chip.prefixes.reduce(
    (count, prefix) => count + editor.split(prefix + filename + ']').length - 1,
    0,
  );
}

export type ComposerGuard = (paneId?: string) => void;

// tmux may return a successful but empty display for an absent exact target.
// The server PID distinguishes immediate restarts with recycled session and pane IDs.
export async function resolveGuestPane(
  executor: ProcessExecutor,
  target: SessionTarget | PinnedPane,
  signal: AbortSignal,
): Promise<GuestPane> {
  const pane = await observeGuestPane(executor, target, signal);
  if (!pane) throw new Error('Guest pane is unavailable');
  return pane;
}

// Only health checks may follow an apparent absence with an exact has-session.
export async function observeGuestPane(
  executor: ProcessExecutor,
  target: SessionTarget | PinnedPane,
  signal: AbortSignal,
): Promise<GuestPane | null> {
  const started = performance.now();
  const result = await executor.run({
    argv: ['tmux', 'display-message', '-p', '-t', tmuxPaneTarget(target), GUEST_IDENTITY],
    mode: 'pipe',
    signal,
  });
  signal.throwIfAborted();
  if (performance.now() - started >= TTY_COMMAND_TIMEOUT_MS || result.timedOut || result.truncated)
    throw new Error('Guest pane is unavailable');
  // tmux 3.4 can return only the server PID and five empty fields. Older
  // versions report a missing session on stderr instead.
  if (
    isAuthoritativeMissingTmuxResponse(result, target) ||
    (result.success &&
      result.exitCode === 0 &&
      !result.stderr &&
      /^[1-9]\d* {5}\n?$/.test(result.stdout))
  )
    return null;
  const pane = parseGuestPane(result.stdout.replace(/\n$/, ''), target);
  if (!result.success || result.exitCode !== 0 || !pane) {
    throw new Error('Guest pane is unavailable');
  }
  return new GuestPane(target.name, pane.paneId, pane.sessionIdentity, pane.panePid);
}

export async function resolveInputPane(
  executor: ProcessExecutor,
  target: SessionTarget,
  signal: AbortSignal,
): Promise<PinnedPane> {
  const pane = await executor.run({
    argv: ['tmux', 'display-message', '-p', '-t', `=${target.name}:`, '#{pane_id}'],
    mode: 'pipe',
    signal,
  });
  const id = pane.stdout.trim();
  if (!pane.success || pane.timedOut || pane.truncated || !/^%\d+$/.test(id)) {
    throw new Error('Agent pane is unavailable');
  }
  return { name: target.name, paneId: id };
}

async function pasteComposerBuffer(
  executor: ProcessExecutor,
  pane: PinnedPane,
  text: string,
  assertCurrent: ComposerGuard,
  signal: AbortSignal,
): Promise<'delivered' | 'uncertain'> {
  const buffer = await prepareBuffer(executor, pane, text, true, signal);
  try {
    await requireForegroundProgram(executor, pane, signal, 'composer_paste');
    signal.throwIfAborted();
    assertCurrent(pane.paneId);
    try {
      await pasteBuffer(executor, buffer.name, pane, signal);
      return 'delivered';
    } catch {
      return 'uncertain';
    }
  } finally {
    discardComposerBuffer(executor, buffer.name);
  }
}

export async function pasteDraftText(
  executor: ProcessExecutor,
  target: SessionTarget,
  text: string,
  assertCurrent: ComposerGuard,
  signal: AbortSignal,
): Promise<'delivered' | 'uncertain'> {
  const pane = await resolveInputPane(executor, target, signal);
  const result = await pasteComposerBuffer(executor, pane, text, assertCurrent, signal);
  if (result === 'delivered')
    await delay(DEFAULT_POST_PASTE_DELAY_MS, undefined, { signal }).catch(() => undefined);
  return result;
}

export async function submitDraft(
  executor: ProcessExecutor,
  target: SessionTarget,
  assertCurrent: ComposerGuard,
  invalidate: () => void,
  signal: AbortSignal,
): Promise<'submitted' | 'uncertain'> {
  const pane = await resolveInputPane(executor, target, signal);
  await requireForegroundProgram(executor, pane, signal, 'composer_submit');
  signal.throwIfAborted();
  assertCurrent(pane.paneId);
  try {
    const result = await executor.run({
      argv: ['tmux', 'send-keys', '-t', pane.paneId, 'Enter'],
      mode: 'pipe',
      signal,
    });
    return result.success && !result.timedOut ? 'submitted' : 'uncertain';
  } catch {
    return 'uncertain';
  } finally {
    invalidate();
  }
}

/** Called under the pane FIFO. The final guard and paste-buffer invocation must stay adjacent. */
export async function pasteDraftImage(
  executor: ProcessExecutor,
  target: SessionTarget,
  path: string,
  provider: string,
  assertCurrent: ComposerGuard,
  signal: AbortSignal,
): Promise<ImageWriteResult> {
  if (/[\u0000-\u001f\u007f]/u.test(path))
    throw new Error('Image path contains terminal control bytes');
  const traits = providerTraits(provider);
  const encoded =
    traits.fileUrlForEscapedImagePath && /["\\]/.test(path)
      ? pathToFileURL(path).href.replace(/'/g, '%27')
      : path.replace(/["\\]/g, '\\$&');
  const pane = await resolveInputPane(executor, target, signal);
  const capture = (signal: AbortSignal) =>
    captureHistory(executor, pane, 0, false, { joinWrappedLines: true, signal });
  const filename = basename(path);
  const chip = traits.imagePasteChip;
  const before = chip ? await capture(signal) : null;
  if (before && !before.ok) throw new Error('Cannot inspect the active composer');
  const count = before && chip ? draftChipCount(before.output, filename, chip) : 0;
  const result = await pasteComposerBuffer(executor, pane, `"${encoded}"`, assertCurrent, signal);
  if (result === 'uncertain' || !chip) return result;
  const recognition = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
  try {
    while (!recognition.aborted) {
      assertCurrent(pane.paneId);
      const frame = await capture(recognition);
      if (!frame.ok) return 'unconfirmed';
      if (draftChipCount(frame.output, filename, chip) > count) return 'recognized';
      await delay(50, undefined, { signal: recognition });
    }
  } catch {
    return 'unconfirmed';
  }
  return 'unconfirmed';
}

/** `DeliveryOptions.firstMutationGuard` refused the first write; the pane is unchanged. */
export class DeliveryRefusedError extends Error {
  constructor(readonly sessionName: string) {
    super(`Delivery refused before the first write to session "${sessionName}"`);
    this.name = 'DeliveryRefusedError';
  }
}

export class PasteNotConfirmedError extends Error {
  constructor(
    readonly sessionName: string,
    readonly nonce: string,
  ) {
    super(`Paste not confirmed for session "${sessionName}" (nonce: ${nonce})`);
    this.name = 'PasteNotConfirmedError';
  }
}

export class InterruptedPasteError extends Error {
  constructor() {
    super('No input was sent for this message. Inspect earlier input in the pane before retrying.');
    this.name = 'InterruptedPasteError';
  }
}

export class ShellForegroundError extends Error {
  constructor(
    readonly sessionName: string,
    readonly stage: ForegroundStage = 'entry',
    readonly attempt = 1,
    readonly writePossible = false,
  ) {
    super('The CLI is not running in the foreground. The original shell is active.');
    this.name = 'ShellForegroundError';
  }
}

export class ForegroundUnavailableError extends Error {
  constructor(
    readonly failure: ForegroundFailure,
    readonly stage: ForegroundStage = 'entry',
    readonly attempt = 1,
    readonly writePossible = false,
  ) {
    super('Cannot verify the foreground program. Automated delivery refused.');
    this.name = 'ForegroundUnavailableError';
  }
}

/**
 * A guarded key was sent, and the prompt was not read as clear since. Or the provider waits for a
 * person. No text was written, only perhaps the first keys of a start, so the caller can wait with
 * `HumanPromptStateService.waitForTurn` and try again.
 */
export class PromptHeldError extends Error {
  constructor(readonly reason: HoldReason = 'operator_input') {
    super('The prompt of the agent may contain text or a menu. Nothing was sent.');
    this.name = 'PromptHeldError';
  }
}

/**
 * The provider started to wait for a person after the first write of this delivery. `deliver` and
 * `deliverImmediate` turn it into an unconfirmed result: a refusal would let the caller send again.
 */
class DeliveryStoppedError extends Error {
  constructor() {
    super('The delivery stopped, because the agent waits for an answer.');
    this.name = 'DeliveryStoppedError';
  }
}

/** The prompt of the agent is not free for this input. Nothing was written, and nothing waits. */
export class PromptNotClearError extends Error {
  constructor(readonly reason: HoldReason = 'operator_input') {
    super('The prompt of the agent is not clear. Nothing was sent.');
    this.name = 'PromptNotClearError';
  }
}

/** Failures before the first write that say nothing against a later attempt. */
export function canWaitForClearPrompt(error: unknown): boolean {
  if (error instanceof ForegroundUnavailableError) return error.failure.reason !== 'cancelled';
  return (
    error instanceof ShellForegroundError ||
    error instanceof InterruptedPasteError ||
    error instanceof BufferLoadError ||
    error instanceof PromptHeldError
  );
}

/** Like an unknown state of the provider: it says nothing about the prompt that holds. */
export function isUnreadableTerminal(error: unknown): boolean {
  return (
    (error instanceof ForegroundUnavailableError && error.failure.reason !== 'cancelled') ||
    error instanceof BufferLoadError
  );
}

export function isForegroundRefusal(
  error: unknown,
): error is ShellForegroundError | ForegroundUnavailableError {
  return error instanceof ShellForegroundError || error instanceof ForegroundUnavailableError;
}

export async function requireForegroundProgram(
  executor: ProcessExecutor,
  target: SessionTarget | PinnedPane,
  signal?: AbortSignal,
  stage: ForegroundStage = 'entry',
  attempt = 1,
): Promise<void> {
  const foreground = await readForegroundState(executor, target, signal);
  verifyForeground(target, foreground, stage, attempt, false);
}

function verifyForeground(
  target: SessionTarget,
  foreground: ForegroundState,
  stage: ForegroundStage,
  attempt: number,
  writePossible: boolean,
): void {
  if (foreground.kind === 'unavailable') {
    logger.warn({ ...foreground, stage, attempt, writePossible }, 'Foreground check unavailable');
    throw new ForegroundUnavailableError(foreground, stage, attempt, writePossible);
  }
  if (foreground.kind === 'shell') {
    logger.warn({ stage, attempt, writePossible }, 'Original shell in foreground');
    throw new ShellForegroundError(target.name, stage, attempt, writePossible);
  }
}

function waitForRecovery(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, 150);
    signal.addEventListener('abort', finish, { once: true });
    if (signal.aborted) finish();
  });
}

export interface PromptHoldCheck {
  /**
   * Rejects when the message must not be written now. `foregroundGroup` is absent for a delivery
   * without a foreground check.
   */
  verify(stage: ForegroundStage, foregroundGroup?: number): Promise<void>;
  /** Runs before each write after the first one. False ends or postpones the delivery. */
  canGoOn?(foregroundGroup?: number): Promise<boolean>;
  /** The pane has unsent input that refuses the delivery. An open prompt comes first: it can wait. */
  verifyBeforeRefusal?(foregroundGroup: number): Promise<void>;
  /**
   * A person released this delivery over a menu. It has one attempt: a menu shows no pasted text,
   * and each further key can choose or cancel an entry of it.
   */
  readonly passesMenu?: boolean;
  end(): void;
}

/** One instance spans FIFO entry, paste attempts and any later submit checks. */
export class DeliveryGuard {
  private observed?: PinnedPane & { pid: number };
  private retried = false;
  private attempt = 1;
  writePossible = false;
  pastePossible = false;
  submitted = false;
  submitKeysSucceeded = false;
  /** A prompt opened after the first write, so the rest was not written. */
  stopped = false;

  recordSubmission(keys: readonly string[]): void {
    if (keys.length) this.submitKeysSucceeded = true;
    if (isSubmission(keys)) this.submitted = true;
  }

  constructor(
    private readonly executor: ProcessExecutor,
    private readonly target: SessionTarget | PinnedPane,
    private readonly options: Omit<DeliveryOptions, 'agentId'>,
    private readonly onStart?: () => void,
    private readonly lifetime?: AbortSignal,
    private readonly assertPaneAvailable?: (paneId?: string) => void,
    private readonly verifyGuest?: () => Promise<void>,
    private readonly promptHold?: PromptHoldCheck,
  ) {}

  get guest(): boolean {
    return this.verifyGuest !== undefined;
  }

  get checksLaterWrites(): boolean {
    return this.promptHold?.canGoOn !== undefined;
  }

  get passesMenu(): boolean {
    return this.promptHold?.passesMenu === true;
  }

  get nonReplayable(): boolean {
    return !!this.options.authorizeNonReplayableWrite;
  }

  get humanPrompt(): boolean {
    return this.options.humanPrompt === true;
  }

  get prepareBeforeKeys(): boolean {
    return Boolean(this.options.firstMutationGuard || this.options.protectedDelivery);
  }

  // Keep checking the session's active pane, but never let tmux resolve the
  // session name again when executing an already authorized write.
  get destination(): SessionTarget | PinnedPane {
    return this.observed ?? this.target;
  }

  get paneId(): string | undefined {
    const pane = this.destination;
    return 'paneId' in pane ? pane.paneId : undefined;
  }

  private assertCurrent(stage: ForegroundStage): void {
    const protection = this.options.protectedDelivery;
    if (!protection) {
      this.lifetime?.throwIfAborted();
      return;
    }
    const cancelled = protection.signal.aborted;
    if (!cancelled && protection.isCurrent(this.writePossible)) return;
    verifyForeground(
      this.target,
      {
        kind: 'unavailable',
        step: 'tmux',
        reason: cancelled ? 'cancelled' : 'target_changed',
        elapsedMs: 0,
      },
      stage,
      this.attempt,
      this.writePossible,
    );
  }

  async check(stage: ForegroundStage): Promise<void> {
    if (this.options.requireForegroundProgram === false) {
      this.assertCurrent(stage);
      if (stage === 'entry') this.assertPaneAvailable?.(this.paneId);
      else if (this.verifyGuest) await this.verifyGuest();
      await this.checkPrompt(stage);
      return;
    }
    const protection = this.options.protectedDelivery;
    let paneRefusal: { readonly error: unknown } | undefined;
    const assertPaneAvailable = (paneId: string) => {
      try {
        this.assertPaneAvailable?.(paneId);
      } catch (error) {
        if (!this.promptHold?.verifyBeforeRefusal) throw error;
        paneRefusal = { error };
      }
    };
    const read = () =>
      readForegroundState(
        this.executor,
        this.target,
        protection?.signal,
        this.humanPrompt
          ? undefined
          : (pid, paneId) => {
              // Keep the first tmux identity even when the following ps read fails.
              this.observed ??= { name: this.target.name, paneId, pid };
              if (this.observed.pid !== pid || this.observed.paneId !== paneId) return false;
              if (protection && !protection.isCurrent(this.writePossible)) return false;
              if (stage === 'entry') assertPaneAvailable(paneId);
              return true;
            },
      );
    this.attempt = 1;
    this.assertCurrent(stage);
    let state = await read();
    if (paneRefusal) {
      if (state.kind === 'program')
        await this.promptHold?.verifyBeforeRefusal?.(state.foregroundGroup);
      throw paneRefusal.error;
    }
    if (
      protection &&
      protection.allowRecovery !== false &&
      !this.retried &&
      !this.writePossible &&
      state.kind === 'unavailable' &&
      (state.reason === 'timeout' || state.reason === 'failed_start')
    ) {
      this.assertCurrent(stage);
      this.retried = true;
      logger.warn(
        { ...state, stage, attempt: this.attempt, writePossible: false },
        'Retrying foreground check',
      );
      await waitForRecovery(protection.signal);
      this.assertCurrent(stage);
      this.attempt = 2;
      state = await read();
    }
    if (state.kind !== 'unavailable' || state.reason !== 'cancelled') this.assertCurrent(stage);
    verifyForeground(this.target, state, stage, this.attempt, this.writePossible);
    if (state.kind === 'program') await this.checkPrompt(stage, state.foregroundGroup);
    if (this.options.authorizeNonReplayableWrite) await this.options.authorizeNonReplayableWrite();
  }

  private async checkPrompt(stage: ForegroundStage, foregroundGroup?: number): Promise<void> {
    if (!this.writePossible) return this.promptHold?.verify(stage, foregroundGroup);
    if ((await this.promptHold?.canGoOn?.(foregroundGroup)) !== false) return;
    // Only the first keys of a start were sent and no text, so the whole delivery can start again.
    if (!this.pastePossible && !this.nonReplayable && !this.humanPrompt)
      throw new PromptHeldError('provider_prompt');
    this.stopped = true;
    logger.warn({ stage }, 'Delivery stopped, because the agent waits for an answer');
    throw new DeliveryStoppedError();
  }

  /** Call in the same synchronous turn as dispatch, even if the command may fail. */
  authorize(stage: ForegroundStage): void {
    this.assertCurrent(stage);
    if (!this.writePossible) {
      if (this.options.firstMutationGuard && !this.options.firstMutationGuard()) {
        throw new DeliveryRefusedError(this.target.name);
      }
      this.writePossible = true;
      this.promptHold?.end();
      this.onStart?.();
    }
    if (stage === 'paste') this.pastePossible = true;
  }
}

export class TypeCommandFailedError extends Error {
  constructor(
    readonly sessionName: string,
    readonly phase: 'length' | 'literal' | 'enter',
    readonly cause?: string,
  ) {
    super(
      `typeCommand failed for session "${sessionName}" at phase "${phase}"${cause ? `: ${cause}` : ''}`,
    );
    this.name = 'TypeCommandFailedError';
  }
}

export interface SendGap {
  ensureGap(agentId: string, minMs?: number): Promise<void>;
  clear(): void;
}

async function captureConfirmationBaseline(
  executor: ProcessExecutor,
  target: SessionTarget,
): Promise<ConfirmationBaseline> {
  const result = await captureStrict(executor, target, CONFIRM_TAIL_LINES);
  return { output: result.ok ? result.output : undefined };
}

export async function deliver(
  executor: ProcessExecutor,
  gap: SendGap,
  target: SessionTarget,
  text: string,
  options: DeliveryOptions,
  guard: DeliveryGuard,
  submitGuard?: SubmitGuard,
  baselineAfterPreKeys = true,
): Promise<DeliveryResult> {
  const maxAttempts = options.failureNotice ? 1 : (options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const submitKeys = options.submitKeys ?? ['Enter'];
  const bracketed = options.bracketed ?? true;
  const postPasteDelayMs = clampDelay(options.postPasteDelayMs, DEFAULT_POST_PASTE_DELAY_MS);
  const confirmTimeoutMs = options.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS;
  const confirm = options.confirm ?? true;

  let lastNonce = '';
  let attempt = 0;

  try {
    for (; attempt < maxAttempts; attempt++) {
      lastNonce = generateDeliveryNonce();
      const textWithNonce = `${text}\n[MsgId:${lastNonce}]`;

      await gap.ensureGap(options.agentId);

      try {
        const result = await pasteAndSubmit(
          executor,
          target,
          textWithNonce,
          {
            bracketed,
            submitKeys,
            preKeys: attempt === 0 ? options.preKeys : undefined,
            preDelayMs: options.preDelayMs,
            postPasteDelayMs,
            confirm,
            nonce: lastNonce,
            confirmTimeoutMs,
            baselineAfterPreKeys,
            followNote: options.followNote,
            inputPromptMarker: options.inputPromptMarker,
          },
          guard,
          submitGuard,
        );

        const confirmed = !options.failureNotice || !confirm || result.method !== undefined;
        return { confirmed, nonce: lastNonce, retryCount: attempt, method: result.method };
      } catch (error) {
        if (options.authorizeNonReplayableWrite || !(error instanceof PasteNotConfirmedError))
          throw error;
        if (attempt < maxAttempts - 1 && !guard.passesMenu) {
          await guard.check('escape');
          guard.authorize('escape');
          try {
            await sendKeys(executor, target, ['Escape']);
          } catch {}
          await new Promise((r) => setTimeout(r, 200));
          continue;
        }

        if (submitKeys.length > 0) {
          await guard.check('fallback_submit');
          guard.authorize('fallback_submit');
        }
        try {
          await sendKeys(executor, target, submitKeys);
          guard.recordSubmission(submitKeys);
        } catch (submitError) {
          if (options.failureNotice) throw submitError;
        }
        return { confirmed: false, nonce: lastNonce, retryCount: attempt };
      }
    }
  } catch (error) {
    if (!(error instanceof DeliveryStoppedError)) throw error;
    return { confirmed: false, nonce: lastNonce, retryCount: attempt };
  }

  return { confirmed: false, nonce: lastNonce, retryCount: maxAttempts - 1 };
}

export async function deliverGuarded(
  executor: ProcessExecutor,
  gap: SendGap,
  target: SessionTarget,
  text: string,
  options: DeliveryOptions,
  guard: DeliveryGuard,
  submitGuard?: SubmitGuard,
): Promise<GuardedDeliveryResult> {
  try {
    return await deliver(executor, gap, target, text, options, guard, submitGuard, false);
  } catch (error) {
    if (error instanceof DeliveryRefusedError) return { deferred: 'human_draft' };
    throw error;
  }
}

export async function deliverImmediate(
  executor: ProcessExecutor,
  target: SessionTarget,
  text: string,
  options: Omit<DeliveryOptions, 'agentId'>,
  guard?: DeliveryGuard,
  submitGuard?: SubmitGuard,
): Promise<DeliveryResult> {
  const submitKeys = options.submitKeys ?? ['Enter'];
  const bracketed = options.bracketed ?? true;
  const postPasteDelayMs = clampDelay(options.postPasteDelayMs, DEFAULT_POST_PASTE_DELAY_MS);
  const confirmTimeoutMs = options.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS;
  const confirm = options.confirm ?? false;

  const nonce = generateDeliveryNonce();
  const textWithNonce = confirm ? `${text}\n[MsgId:${nonce}]` : text;

  try {
    const result = await pasteAndSubmit(
      executor,
      target,
      textWithNonce,
      {
        bracketed,
        submitKeys,
        preKeys: options.preKeys,
        preDelayMs: options.preDelayMs,
        postPasteDelayMs,
        confirm,
        nonce: confirm ? nonce : undefined,
        confirmTimeoutMs,
        followNote: options.followNote,
        inputPromptMarker: options.inputPromptMarker,
        baselineAfterPreKeys: true,
      },
      guard,
      submitGuard,
    );

    return { confirmed: true, nonce, retryCount: 0, method: result.method };
  } catch (error) {
    if (!(error instanceof DeliveryStoppedError)) throw error;
    return { confirmed: false, nonce, retryCount: 0 };
  }
}

export async function sendControl(
  executor: ProcessExecutor,
  target: SessionTarget,
  keys: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  await sendKeys(executor, target, keys, signal);
}
