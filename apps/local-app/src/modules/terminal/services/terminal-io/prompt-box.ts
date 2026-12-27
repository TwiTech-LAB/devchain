import type { ProviderPromptState } from '../provider-prompt/provider-prompt.port';
import type { PaneScreen } from './guarded-key';

/**
 * The input boxes that DevChain can read, by their marker. A marker alone
 * says nothing about the box of another provider, so do not add one without its layout.
 */
const PROMPT_BOXES: Readonly<
  Record<string, { hiddenCursor: boolean; blankEdges: boolean; showsHint: boolean }>
> = {
  '❭': { hiddenCursor: false, blankEdges: false, showsHint: true },
  '❯': { hiddenCursor: true, blankEdges: false, showsHint: false },
  // Codex shows its hint only in an empty prompt. Without borders around the box, nothing else
  // tells an empty prompt from one with empty lines above its text.
  '›': { hiddenCursor: false, blankEdges: true, showsHint: true },
};

export function isKnownPromptBox(marker: string | undefined): marker is string {
  return marker !== undefined && Object.hasOwn(PROMPT_BOXES, marker);
}

/**
 * The input box is at the last line that starts with the marker. Transcript lines can start with
 * the marker too, but they always sit above the input box.
 */
export function findInputRow(lines: readonly string[], marker: string): number {
  for (let row = lines.length - 1; row >= 0; row -= 1) {
    if (lines[row].trim().startsWith(marker)) return row;
  }
  return -1;
}

function readPrompt(marker: string, styled: string) {
  const rows = readCells(styled);
  const lines = rows.map((cells) => cells.map(({ char }) => char).join(''));
  return { rows, lines, row: findInputRow(lines, marker) };
}

/** False also when the screen has another layout, so that nobody can tell. */
export function isPromptBoxClear(
  marker: string,
  { styled, cursor }: Pick<PaneScreen, 'styled' | 'cursor'>,
): boolean {
  if (!isKnownPromptBox(marker)) return false;
  const box = PROMPT_BOXES[marker];
  const { rows, lines, row } = readPrompt(marker, styled);
  if (row < 1 || row + 1 >= lines.length || rows[row][0]?.char !== marker) return false;
  if (cursor.y !== row || cursor.x !== marker.length + 1) return false;

  const edges = [lines[row - 1], lines[row + 1]];
  const hasBorders = isTopBorder(marker, edges[0]) && isBorder(edges[1]);
  const hasBlankEdges = box.blankEdges && edges.every(isBlank);
  if (!hasBorders && !hasBlankEdges) return false;

  // Claude Code can hide the cursor of the terminal and draw its own as one reversed cell.
  const drawn = rows[row][cursor.x];
  if (!cursor.visible && !(box.hiddenCursor && drawn?.reversed && drawn.char === ' ')) return false;

  const rest = rows[row].slice(marker.length);
  if (!rest.every((cell) => isHint(marker, cell) || isBlank(cell.char))) return false;
  return !box.showsHint || rest.some(({ char }) => !isBlank(char));
}

/** For a caller that does not know the marker of the provider. */
export function isAnyPromptBoxClear(screen: Pick<PaneScreen, 'styled' | 'cursor'>): boolean {
  return Object.keys(PROMPT_BOXES).some((marker) => isPromptBoxClear(marker, screen));
}

/**
 * False when a prompt of the provider can hide the input box and the text in it. Codex marks the
 * entries of its menus like its box, so its marker proves no box. For a layout that DevChain does
 * not know, nobody can tell, and it is true.
 */
export function showsInputBox(
  marker: string,
  lines: readonly string[],
  cursorRow?: number,
): boolean {
  if (!isKnownPromptBox(marker)) return true;
  if (PROMPT_BOXES[marker].blankEdges) return false;
  if (marker === '❭') {
    // Old boxes can remain above a menu. Only the box containing the cursor can end a wait.
    let top = -1;
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].startsWith(marker) && isTopBorder(marker, lines[i - 1])) top = i;
      if (top < 0 || !isBorder(lines[i])) continue;
      if (cursorRow === undefined || (cursorRow >= top && cursorRow < i)) return true;
      top = -1;
    }
    return false;
  }
  const row = findInputRow(lines, marker);
  return row > 0 && lines[row].startsWith(marker) && isBorder(lines[row - 1]);
}

/** Devin can quote its marker in the transcript even on an unsupported layout. */
export function canReadPromptBox(
  marker: string | undefined,
  lines: readonly string[],
): marker is string {
  return isKnownPromptBox(marker) && (marker !== '❭' || showsInputBox(marker, lines));
}

/**
 * True only when the screen clearly shows text or a menu. False is no proof of an empty prompt: the
 * screen can also have a layout that DevChain does not know.
 */
export function showsPromptInput(
  marker: string,
  { styled, cursor }: Pick<PaneScreen, 'styled' | 'cursor'>,
): boolean {
  if (!isKnownPromptBox(marker)) return false;
  const { rows, lines, row } = readPrompt(marker, styled);
  if (row < 0 || !canReadPromptBox(marker, lines)) return false;

  const column = rows[row].findIndex(({ char }) => char === marker);
  const rest = rows[row].slice(column + 1).filter(({ char }) => !isBlank(char));
  const text = rest.filter((cell) => !isHint(marker, cell));
  const hasHint = text.length < rest.length;
  // Claude Code draws its own cursor over the first letter of a suggestion.
  const isSuggestion = hasHint && !cursor.visible && text.length === 1 && text[0].reversed;
  if (text.length > 0) return !isSuggestion;
  if (column !== 0) return false;

  if (row > 0 && isTopBorder(marker, lines[row - 1])) {
    const below = lines.slice(row + 1).findIndex(isBorder);
    return below > 0;
  }
  return PROMPT_BOXES[marker].showsHint && !hasHint;
}

/**
 * Tells an open menu, question, list or text field of Codex from its input box. The marker tells a
 * menu with numbered options. For the other screens only the line with the keys below them does.
 */
export function readCodexPrompt({
  styled,
  cursor,
}: Pick<PaneScreen, 'styled' | 'cursor'>): ProviderPromptState {
  const { lines, row } = readPrompt('›', styled);
  const state = readMarkedPrompt(lines, row, cursor);
  if (state.kind === 'waiting') return state;
  return readKeyLine(lines, cursor) ?? state;
}

/**
 * Codex hides the cursor in a menu, but shows it in the field for own words below the options of a
 * question.
 */
function readMarkedPrompt(
  lines: readonly string[],
  row: number,
  cursor: PaneScreen['cursor'],
): ProviderPromptState {
  if (row < 0) return { kind: 'unknown' };
  const column = lines[row].indexOf('›');
  if (cursor.visible && column === 0)
    return cursor.y >= row ? { kind: 'clear', activity: 'busy' } : { kind: 'unknown' };

  // A menu can mark an entry without a number, so every line of its block counts.
  const isOpen = cursor.visible
    ? hasMarkedOptionAbove(lines, row, column)
    : hasNumberedOption(lines, row);
  if (!isOpen) return { kind: 'unknown' };
  if (column > 0) return { kind: 'waiting', prompt: 'input needed' };
  return { kind: 'waiting', prompt: isRoutineMenu(lines, row) ? 'dialog open' : 'other' };
}

/** Below the text field of a question, and of the own instructions for `/review`. */
const QUESTION_KEYS = /^\s*(tab or esc to clear notes \| )?enter to submit\b/;
const INSTRUCTION_KEYS = 'enter submit · esc back';
/** A list hides the cursor, and there one of these keys is enough. */
const LIST_KEYS = /(^|[\s·|])esc\b|^\s*q close$/;
/**
 * The keys that only leave a screen. A view with `q close` alone has none: its other key is Ctrl+C,
 * and a second one, sent before Codex draws again, stops the turn or the prompt below the view.
 */
const LEAVE_KEYS: ReadonlyArray<readonly [keys: RegExp, leaves: string]> = [
  // Not `esc save/close`: it keeps what the operator changed.
  [/(^|[\s·|])esc (back|close|cancel|exit|browse prompts|dismiss & close)\b/, 'Escape'],
  // The transcript has two views. A narrow screen cuts the last word of this one.
  [/^\s*Browsing .* esc$/, 'Escape'],
  // Escape only changes to the other view and back. Ctrl+T closes this one.
  [/^\s*q close · f3 find · esc browse prompts$/, 'C-t'],
];

/**
 * Codex writes its keys at the end of the screen. They can only make the state `waiting`. A text of
 * an agent does not stand there.
 */
function readKeyLine(
  lines: readonly string[],
  cursor: PaneScreen['cursor'],
): ProviderPromptState | undefined {
  const filled = lines
    .map((line, row) => ({ text: line.trimEnd(), row }))
    .filter(({ text }) => text);
  // A narrow terminal breaks the keys of a field into up to four lines, all below its cursor. A
  // draft that copies them normally has its cursor in or below them.
  const last = cursor.visible ? filled.filter(({ row }) => row > cursor.y) : filled.slice(-2);
  const isOpen = last.some(({ text }) =>
    cursor.visible
      ? QUESTION_KEYS.test(text) || text.trim() === INSTRUCTION_KEYS
      : LIST_KEYS.test(text),
  );
  if (!isOpen) return undefined;
  if (last.some(({ text }) => QUESTION_KEYS.test(text)))
    return { kind: 'waiting', prompt: 'input needed' };
  if (isReviewStep(lines, last[last.length - 1])) return { kind: 'waiting', prompt: 'dialog open' };
  const leaveKeys = LEAVE_KEYS.filter(([keys]) => last.some(({ text }) => keys.test(text)));
  return {
    kind: 'waiting',
    prompt: 'other',
    ...(leaveKeys.length > 0 && { leaveKeys: leaveKeys.map(([, key]) => key) }),
  };
}

/** The title that Codex writes and the last line of the screen, for the steps of `/review`. */
const REVIEW_STEPS: ReadonlyArray<readonly [title: string, footer: string]> = [
  ['  Custom review instructions', INSTRUCTION_KEYS],
  ['  Select a base branch', 'enter select · esc back'],
  ['  Select a commit to review', 'enter select · esc back'],
];

/** The title starts one of the three blocks above the keys: entries, search field and title. */
function isReviewStep(lines: readonly string[], footer: { text: string; row: number }): boolean {
  let at = footer.row - 1;
  for (let block = 0; block < 3; block += 1) {
    while (at >= 0 && !lines[at].trim()) at -= 1;
    if (at < 0) return false;
    at = findBlockStart(lines, at);
    const title = lines[at].trimEnd();
    if (REVIEW_STEPS.some(([name, keys]) => title === name && footer.text.trim() === keys))
      return true;
    at -= 1;
  }
  return false;
}

/**
 * The field for own words stands below the options, after empty lines or its border. The marked
 * option has the column of the field, which a draft with a list and a `›` below it has not.
 */
function hasMarkedOptionAbove(lines: readonly string[], row: number, column: number): boolean {
  let at = row - 1;
  while (at >= 0 && (!lines[at].trim() || isBorder(lines[at].trimStart()))) at -= 1;
  for (; at >= 0 && lines[at].trim(); at -= 1) {
    if (lines[at].indexOf('›') === column && /^\s*› \d+\. \S/.test(lines[at])) return true;
  }
  return false;
}

/** The line above the options and the last line of the screen. */
const ROUTINE_MENUS: ReadonlyArray<readonly [title: RegExp, footer: string]> = [
  [/^ {2}Select Model and Effort$/, 'enter select · esc back'],
  [/^ {2}Select Reasoning Level for \S.*$/, 'enter default · s session · esc back'],
  [/^ {2}Select a review preset$/, 'enter select · esc back'],
];

/**
 * Menus that only choose a setting of this session. Both texts are needed, because the text above a
 * command approval holds the command, which an agent writes.
 */
function isRoutineMenu(lines: readonly string[], row: number): boolean {
  let at = findBlockStart(lines, row) - 1;
  while (at > 0 && !lines[at].trim()) at -= 1;
  const title = lines[at]?.trimEnd() ?? '';
  const footer = [...lines]
    .reverse()
    .find((line) => line.trim())
    ?.trim();
  return ROUTINE_MENUS.some(([pattern, last]) => pattern.test(title) && footer === last);
}

/** Looks at the lines around `row` up to the next empty line on both sides. */
function hasNumberedOption(lines: readonly string[], row: number): boolean {
  for (let at = findBlockStart(lines, row); lines[at]?.trim(); at += 1) {
    if (/^\s*(›\s+)?\d+\. \S/.test(lines[at])) return true;
  }
  return false;
}

function findBlockStart(lines: readonly string[], row: number): number {
  let start = row;
  while (start > 0 && lines[start - 1].trim()) start -= 1;
  return start;
}

function isTopBorder(marker: string, line: string): boolean {
  // Devin can put the title of the conversation in the top border.
  return marker === '❭' ? /^─.*─$/.test(line.trimEnd()) : isBorder(line);
}

function isHint(marker: string, cell: Cell): boolean {
  return marker === '❭' ? cell.foreground === 244 : cell.dim;
}

function isBorder(line: string): boolean {
  return /^─+$/.test(line.trimEnd());
}

/** Claude Code writes U+00A0 after its marker. `trim` removes it too. */
function isBlank(text: string): boolean {
  return text.trim() === '';
}

interface Style {
  readonly dim: boolean;
  readonly reversed: boolean;
  readonly foreground: number | undefined;
}

interface Cell extends Style {
  readonly char: string;
}

/** Reads `capture-pane -e`. A style goes on in the next lines until tmux changes it. */
function readCells(styled: string): Cell[][] {
  const rows: Cell[][] = [[]];
  let style: Style = { dim: false, reversed: false, foreground: undefined };
  for (const [token, sgr] of styled.matchAll(
    /\x1b\[([\d;:]*)m|\x1b\]8;.*?\x1b\\|[\x0e\x0f]|[^]/gu,
  )) {
    if (sgr !== undefined) style = applySgr(sgr, style);
    else if (token === '\n') rows.push([]);
    else if (!/^[\x0e\x0f\x1b]/.test(token)) rows[rows.length - 1].push({ char: token, ...style });
  }
  return rows;
}

function applySgr(sgr: string, before: Style): Style {
  let { dim, reversed, foreground } = before;
  const codes = sgr.split(';');
  for (let i = 0; i < codes.length; i += 1) {
    const code = codes[i];
    // The numbers of a color are not styles: "38;2;…" does not mean dim.
    if (code === '38' || code === '48' || code === '58') {
      if (code === '38') foreground = codes[i + 1] === '5' ? Number(codes[i + 2]) : undefined;
      i += codes[i + 1] === '2' ? 4 : 2;
    } else if (code === '' || code === '0') {
      dim = reversed = false;
      foreground = undefined;
    } else if (/^(3[0-79]|9[0-7]|38:)/.test(code)) foreground = undefined;
    else if (code === '2') dim = true;
    else if (code === '22') dim = false;
    else if (code === '7') reversed = true;
    else if (code === '27') reversed = false;
  }
  return { dim, reversed, foreground };
}
