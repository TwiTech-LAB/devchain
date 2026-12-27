/**
 * The closed table of keys that a guarded send accepts. Each entry is written into a tmux command,
 * so a name comes only from here and never from the input of a caller.
 */

export interface KeyModifiers {
  readonly ctrl?: boolean;
  readonly alt?: boolean;
  readonly shift?: boolean;
}

/** `control` keys can stop or end the agent. The caller must ask for this group explicitly. */
export type KeyGroup = 'normal' | 'control';

export interface TerminalKey {
  /** The `tmux send-keys` arguments. */
  readonly tmuxKeys: readonly string[];
  /** Moves a cursor or a selection and confirms nothing, so it may go to a changed screen. */
  readonly navigation: boolean;
}

export type TerminalKeyLookup =
  | { readonly key: TerminalKey }
  | { readonly key?: undefined; readonly message: string };

const LETTERS = [...'abcdefghijklmnopqrstuvwxyz'];
const NAVIGATION_KEYS = ['Up', 'Down', 'Left', 'Right', 'Home', 'End', 'PageUp', 'PageDown'];
const FUNCTION_KEYS = Array.from({ length: 12 }, (_, i) => `F${i + 1}`);
const PLAIN_KEYS: Readonly<Record<string, string>> = {
  Tab: 'Tab',
  Enter: 'Enter',
  Escape: 'Escape',
  Backspace: 'BSpace',
  Delete: 'Delete',
  Insert: 'Insert',
  Space: 'Space',
};

const TYPING = 'A letter without Ctrl or Alt is typing, not a key combination.';
const USE_CONTROL = 'This key can end the agent. Use the operation sessions.send-control-key.';
const FREEZES = 'This key can freeze the output of the terminal.';
const CTRL_LETTER_REFUSALS: Readonly<Record<string, string>> = {
  c: USE_CONTROL,
  d: USE_CONTROL,
  z: 'This key suspends the agent, and DevChain cannot continue it.',
  s: FREEZES,
  q: FREEZES,
  i: 'A terminal cannot tell this key from Tab.',
  j: 'A terminal cannot tell this key from a line feed.',
  m: 'A terminal cannot tell this key from Enter.',
  h: 'A terminal cannot tell this key from Backspace.',
};

function combination(base: string, { ctrl, alt, shift }: KeyModifiers): string {
  return `${ctrl ? 'C-' : ''}${alt ? 'M-' : ''}${shift ? 'S-' : ''}${base}`;
}

const MODIFIER_SETS: readonly KeyModifiers[] = [false, true].flatMap((ctrl) =>
  [false, true].flatMap((alt) => [false, true].map((shift) => ({ ctrl, alt, shift }))),
);

function buildNormalKeys(): ReadonlyMap<string, TerminalKey> {
  const keys = new Map<string, TerminalKey>();
  for (const base of [...NAVIGATION_KEYS, ...FUNCTION_KEYS]) {
    const navigation = NAVIGATION_KEYS.includes(base);
    for (const modifiers of MODIFIER_SETS) {
      const name = combination(base, modifiers);
      keys.set(name, { tmuxKeys: [name], navigation });
    }
  }
  for (const [base, name] of Object.entries(PLAIN_KEYS)) {
    keys.set(base, { tmuxKeys: [name], navigation: false });
  }
  // tmux types the name "S-Tab" as text.
  keys.set('S-Tab', { tmuxKeys: ['BTab'], navigation: false });
  for (let digit = 0; digit <= 9; digit++) {
    keys.set(String(digit), { tmuxKeys: ['-l', '--', String(digit)], navigation: false });
  }
  for (const letter of LETTERS) {
    keys.set(`M-${letter}`, { tmuxKeys: [`M-${letter}`], navigation: false });
    // Ctrl+Alt sends the same control byte after an Escape, so the same letters stay out.
    if (letter in CTRL_LETTER_REFUSALS) continue;
    for (const name of [`C-${letter}`, `C-M-${letter}`]) {
      keys.set(name, { tmuxKeys: [name], navigation: false });
    }
  }
  return keys;
}

const KEYS: Readonly<Record<KeyGroup, ReadonlyMap<string, TerminalKey>>> = {
  normal: buildNormalKeys(),
  control: new Map(
    ['C-c', 'C-d'].map((name) => [name, { tmuxKeys: [name], navigation: false }] as const),
  ),
};

/** A key that only moves a cursor or a selection, without a modifier. */
export function isNavigationKey(name: string): boolean {
  return NAVIGATION_KEYS.includes(name);
}

/** True for a key name without modifiers that the table knows. */
export function isBaseKey(base: string): boolean {
  return (
    NAVIGATION_KEYS.includes(base) ||
    FUNCTION_KEYS.includes(base) ||
    Object.hasOwn(PLAIN_KEYS, base) ||
    /^[0-9a-z]$/.test(base)
  );
}

export function findTerminalKey(
  base: string,
  modifiers: KeyModifiers = {},
  group: KeyGroup = 'normal',
): TerminalKeyLookup {
  // A caller sends the base key and the modifiers apart. "C-c" as a base key is not a name.
  if (!isBaseKey(base)) return { message: 'This key is not known.' };

  const key = KEYS[group].get(combination(base, modifiers));
  if (key) return { key };
  if (group === 'control') return { message: 'Only Ctrl+C and Ctrl+D are control keys.' };
  return { message: refusal(base, modifiers) };
}

function refusal(base: string, { ctrl, alt, shift }: KeyModifiers): string {
  if (/^[a-z]$/.test(base)) {
    if (!ctrl && !alt) return TYPING;
    if (shift) return 'Shift together with Ctrl or Alt and a letter is not supported.';
    if (alt) return 'This key sends the same control byte as the letter with Ctrl alone.';
    return CTRL_LETTER_REFUSALS[base];
  }
  return 'This key is not supported with these modifiers.';
}
