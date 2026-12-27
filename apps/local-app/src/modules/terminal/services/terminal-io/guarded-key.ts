import { createHash, randomUUID } from 'node:crypto';
import type { KeyGroup, KeyModifiers } from '../../utils/terminal-keys';
import type { ExecutorResult, ProcessExecutor } from '../process-executor/process-executor.port';
import type { TerminalSession } from '../terminal-session/terminal-session';
import { GUEST_IDENTITY, MAX_OUTPUT_BYTES, parseGuestPane } from './capture';
import { isAuthoritativeMissingTmuxResponse } from './lifecycle';
import { tmuxPaneTarget, type CursorPosition, type PinnedPane, type SessionTarget } from './types';

/** The part of a `TerminalSession` that a guarded key needs. One object is one terminal lifetime. */
export type GuardedKeySession = Pick<
  TerminalSession,
  'tmuxSessionName' | 'lifetimeId' | 'disposedSignal' | 'signalInput'
>;

export interface GuardedKeyRequest {
  readonly key: string;
  readonly modifiers?: KeyModifiers;
  readonly group?: KeyGroup;
  readonly screenToken: string;
  /** Only for navigation keys: send the key also when the program drew something new. */
  readonly allowScreenChange?: boolean;
}

export type GuardedKeyRefusal =
  | 'terminal_changed'
  | 'screen_changed'
  | 'key_not_supported'
  | 'unsent_input'
  | 'copy_mode'
  | 'input_blocked'
  | 'prompt_open'
  | 'no_agent_in_foreground'
  | 'too_fast'
  | 'not_running'
  | 'tmux_too_old';

/** The plain text and the token of one reading. */
export interface TokenScreen {
  readonly screenToken: string;
  readonly text: string;
}

export type RefusedKey = {
  readonly outcome: 'refused';
  readonly reason: GuardedKeyRefusal;
  readonly message: string;
} & Partial<TokenScreen>;

export type GuardedKeyResult =
  | ({
      readonly outcome: 'written';
      /** `changed`: the program drew something between the check and the key. */
      readonly screenAtSend: 'same' | 'changed';
      /** False also when the new screen could not be read. Then the text and the token are absent. */
      readonly screenChanged: boolean;
    } & Partial<TokenScreen>)
  | RefusedKey
  /** The key was perhaps sent. */
  | { readonly outcome: 'unconfirmed' };

/** For the operator. It names no question and no command. */
export const PROMPT_OPEN_MESSAGE =
  'The agent waits for an answer of the user. Nothing was sent. Tell the user: only they can answer.';

const REFUSAL_MESSAGES: Readonly<Record<GuardedKeyRefusal, string>> = {
  terminal_changed: 'The screen token does not belong to the terminal that runs now.',
  screen_changed: 'The screen changed after it was read.',
  key_not_supported: 'This key is not supported.',
  unsent_input: 'The prompt can contain text that was not sent.',
  copy_mode: 'The terminal is in copy mode, so a key does not reach the program.',
  input_blocked: 'The terminal is closed, does not accept input, or copies it to other panes.',
  prompt_open: PROMPT_OPEN_MESSAGE,
  no_agent_in_foreground: 'DevChain cannot confirm that the agent has the terminal.',
  too_fast: 'The last key was sent less than 150 ms ago.',
  not_running: 'The terminal is not running or could not be read.',
  tmux_too_old: 'This version of tmux cannot check the screen. Install tmux 3.0 or later.',
};

export function refuseKey(
  reason: GuardedKeyRefusal,
  { message = REFUSAL_MESSAGES[reason], screen }: { message?: string; screen?: TokenScreen } = {},
): RefusedKey {
  return { outcome: 'refused', reason, message, ...screen };
}

const INPUT_FLAGS =
  '#{?pane_in_mode,1,0}#{?pane_synchronized,1,0}#{?pane_input_off,1,0}#{?pane_dead,1,0}';
const INPUT_OPEN = '0000';
// A tmux that does not know `C:` leaves the brackets empty.
const SCREEN_HEADER =
  '#{cursor_x} #{cursor_y} #{pane_width} #{pane_height} #{?alternate_on,1,0} ' +
  `${INPUT_FLAGS} #{?cursor_flag,1,0} [#{C:devchain}] ${GUEST_IDENTITY}`;
const HEADER_LINE = /^((\d+) (\d+) \d+ \d+ [01]) ([01]{4}) ([01]) \[(\d*)\] (.+)$/;

/** One tmux reading of the visible screen. It holds process IDs: never give it to a caller. */
export interface PaneScreen {
  readonly pane: PinnedPane;
  readonly panePid: number;
  readonly identity: string;
  /** Cursor, size, alternate screen and the styled text. */
  readonly frame: string;
  readonly styled: string;
  readonly text: string;
  readonly cursor: CursorPosition & { readonly visible: boolean };
  readonly blocked?: 'copy_mode' | 'input_blocked';
  readonly canSearchScreen: boolean;
}

function parseScreen(output: string, target: SessionTarget | PinnedPane): PaneScreen | null {
  const end = output.indexOf('\n');
  const header = HEADER_LINE.exec(output.slice(0, end));
  const guest = header && parseGuestPane(header[7], target);
  if (!guest) return null;
  const styled = output.slice(end + 1);
  const [, position, cursorColumn, cursorRow, flags, visible, found, identity] = header;
  return {
    pane: { name: target.name, paneId: guest.paneId },
    panePid: Number(guest.panePid),
    identity,
    frame: `${position}\n${styled}`,
    styled,
    text: plainText(styled),
    cursor: { x: Number(cursorColumn), y: Number(cursorRow), visible: visible === '1' },
    blocked: flags[0] === '1' ? 'copy_mode' : flags === INPUT_OPEN ? undefined : 'input_blocked',
    canSearchScreen: found !== '',
  };
}

// `capture-pane -e` writes only colors, links and character set shifts.
function plainText(styled: string): string {
  return styled.replace(/\x1b\[[\d;:]*m|\x1b\]8;.*?\x1b\\|[\x0e\x0f]/g, '');
}

function isComplete(result: ExecutorResult): boolean {
  return result.success && result.exitCode === 0 && !result.timedOut && !result.truncated;
}

function isMissingPane(result: ExecutorResult, { paneId }: PinnedPane): boolean {
  const { success, exitCode, stdout, stderr, timedOut, truncated } = result;
  return (
    !success &&
    exitCode === 1 &&
    !timedOut &&
    !truncated &&
    stdout === '' &&
    [`can't find pane: ${paneId}\n`, `can't find pane ${paneId}\n`].includes(stderr)
  );
}

export async function readPaneScreen(
  executor: ProcessExecutor,
  target: SessionTarget | PinnedPane,
  signal: AbortSignal,
): Promise<PaneScreen | null> {
  const pane = tmuxPaneTarget(target);
  const header = ['display-message', '-p', '-t', pane, SCREEN_HEADER];
  const result = await executor.run({
    argv: ['tmux', ...header, ';', 'capture-pane', '-e', '-p', '-t', pane],
    mode: 'pipe',
    signal,
    outputLimits: { maxBytes: MAX_OUTPUT_BYTES },
  });
  return isComplete(result) ? parseScreen(result.stdout, target) : null;
}

const TOKEN_PATTERN = /^([\w-]{22})\.([\w-]{22})\.([\w-]{22})$/;

export interface ScreenTokenParts {
  readonly terminal: string;
  readonly input: string;
  readonly screen: string;
}

function hash(...parts: string[]): string {
  const digest = createHash('sha256').update(JSON.stringify(parts)).digest();
  return digest.subarray(0, 16).toString('base64url');
}

export function screenTokenParts(
  lifetimeId: string,
  writeSequence: number,
  screen: PaneScreen,
): ScreenTokenParts {
  return {
    terminal: hash(lifetimeId, screen.identity),
    input: hash(lifetimeId, String(writeSequence)),
    screen: hash(lifetimeId, screen.frame),
  };
}

export function formatScreenToken({ terminal, input, screen }: ScreenTokenParts): string {
  return `${terminal}.${input}.${screen}`;
}

export function parseScreenToken(token: string): ScreenTokenParts | null {
  const parts = TOKEN_PATTERN.exec(token);
  return parts && { terminal: parts[1], input: parts[2], screen: parts[3] };
}

const MAX_TEXT_PARTS = 3;

/**
 * Text that tmux can look for on the screen: the longest part of up to three rows. A menu is
 * usually at the cursor or at the end of the screen, below a transcript that stays the same.
 * Letters, digits and spaces have no meaning in a tmux format or pattern.
 */
export function findTextParts({ text, cursor }: PaneScreen): string[] {
  const rows = text.split('\n').flatMap((line, row) => {
    const parts = (line.match(/[A-Za-z0-9 ]+/g) ?? [])
      .map((part) => part.trim().slice(0, 60).trim())
      .filter((part) => part.length >= 8)
      .sort((a, b) => b.length - a.length);
    return parts.length ? [{ row, part: parts[0] }] : [];
  });
  const distance = ({ row }: { row: number }) => Math.abs(row - cursor.y);
  const atCursor = [...rows].sort((a, b) => distance(a) - distance(b)).slice(0, 1);
  const lowest = rows.filter((row) => row !== atCursor[0]).slice(1 - MAX_TEXT_PARTS);
  return [...atCursor, ...lowest].map(({ part }) => part);
}

export type KeyDispatch =
  | { readonly outcome: 'written'; readonly screen: PaneScreen }
  | { readonly outcome: 'refused' | 'unconfirmed' };

/**
 * One tmux command that checks the pane, reads the screen and sends the key. The server runs it
 * without another command or pane output between. Call it once: every unclear answer means that the
 * key was perhaps sent.
 */
export async function dispatchKey(
  executor: ProcessExecutor,
  expected: PaneScreen,
  tmuxKeys: readonly string[],
  textParts: readonly string[],
  signal: AbortSignal,
): Promise<KeyDispatch> {
  const { pane, identity } = expected;
  const nonce = randomUUID();
  const condition = textParts.reduce(
    (all, part) => `#{&&:${all},#{C:${part}}}`,
    `#{==:${INPUT_FLAGS} ${GUEST_IDENTITY},${INPUT_OPEN} ${identity}}`,
  );
  const commands = [
    `display-message -p -t ${pane.paneId} '${SCREEN_HEADER}'`,
    `capture-pane -e -p -t ${pane.paneId}`,
    `send-keys -t ${pane.paneId} ${tmuxKeys.join(' ')}`,
    `display-message -p ${nonce}-written`,
  ].join(' ; ');
  const refuse = `display-message -p ${nonce}-refused`;
  const result = await executor.run({
    argv: ['tmux', 'if-shell', '-F', '-t', pane.paneId, condition, commands, refuse],
    mode: 'pipe',
    signal,
    outputLimits: { maxBytes: MAX_OUTPUT_BYTES },
  });
  if (isAuthoritativeMissingTmuxResponse(result, pane) || isMissingPane(result, pane))
    return { outcome: 'refused' };
  if (isComplete(result)) {
    if (result.stdout === `${nonce}-refused\n`) return { outcome: 'refused' };
    const written = `\n${nonce}-written\n`;
    if (result.stdout.endsWith(written)) {
      const screen = parseScreen(result.stdout.slice(0, 1 - written.length), pane);
      if (screen) return { outcome: 'written', screen };
    }
  }
  return { outcome: 'unconfirmed' };
}
