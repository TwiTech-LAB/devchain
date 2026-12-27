import fields from './__fixtures__/codex-fields.json';
import operatorMenus from './__fixtures__/codex-operator-menus.json';
import ownWords from './__fixtures__/codex-own-words.json';
import codexScreens from './__fixtures__/codex-screens.json';
import screens from './__fixtures__/prompt-screens.json';
import { isPromptBoxClear, readCodexPrompt, showsPromptInput } from './prompt-box';

const MARKERS: Record<string, string> = { claude: '❯', codex: '›' };
const BORDER = '─'.repeat(80);

type Screen = Pick<(typeof screens)[number], 'cursor' | 'rows'>;

// Captured from Claude Code 2.1.281 and Codex 0.156.1 with `capture-pane -e`, with synthetic text.
function captured(program: string, name: string): Screen {
  const { rows, cursor } = screens.find((s) => s.program === program && s.screen === name)!;
  return { rows: [...rows], cursor: { ...cursor } };
}

const isClear = (program: string, { rows, cursor }: Screen) =>
  isPromptBoxClear(MARKERS[program], { styled: rows.join('\n'), cursor });

const showsInput = (program: string, { rows, cursor }: Screen) =>
  showsPromptInput(MARKERS[program], { styled: rows.join('\n'), cursor });

/** Running agents show the same boxes with a visible cursor, and Codex shows borders there. */
function inOtherLayout(program: string, screen: Screen): Screen {
  const { rows, cursor } = screen;
  if (program === 'claude') return { rows, cursor: { ...cursor, visible: true } };
  // The input line is the one with the marker, and the blank row of the box follows its text.
  const top = rows.map((row) => row.includes('›')).lastIndexOf(true) - 1;
  const bottom = rows.findIndex((row, i) => i > cursor.y && row.includes('GPT-')) - 1;
  return { rows: rows.map((row, i) => (i === top || i === bottom ? BORDER : row)), cursor };
}

describe.each(['claude', 'codex'])('isPromptBoxClear with a screen of %s', (program) => {
  describe.each([
    ['as captured', (screen: Screen) => screen],
    ['in the other layout', (screen: Screen) => inOtherLayout(program, screen)],
  ])('%s', (_name, layout) => {
    it.each(['empty', 'empty-again'])('is clear: %s', (name) => {
      expect(isClear(program, layout(captured(program, name)))).toBe(true);
    });

    it.each([
      'digit',
      'text',
      'text-cursor-at-start',
      'only-empty-lines',
      'text-in-line-2',
      'text-in-line-3',
      'slash-menu',
      'model-menu',
    ])('is not clear: %s', (name) => {
      expect(isClear(program, layout(captured(program, name)))).toBe(false);
    });

    it('is not clear when the cursor is on another line or in another column', () => {
      const { rows, cursor } = layout(captured(program, 'empty'));
      expect(isClear(program, { rows, cursor: { ...cursor, y: cursor.y + 2 } })).toBe(false);
      expect(isClear(program, { rows, cursor: { ...cursor, x: cursor.x + 1 } })).toBe(false);
    });

    it('is not clear when the marker is only in the transcript above', () => {
      const { rows, cursor } = layout(captured(program, 'empty'));
      const marker = MARKERS[program];
      const answer = rows.map((row, i) => (i === cursor.y ? 'An answer' : row));
      expect(isClear(program, { rows: [`${marker} hello`, '', ...answer], cursor })).toBe(false);
      const below = { ...cursor, y: cursor.y + 2 };
      expect(isClear(program, { rows: [`${marker} hello`, '', ...rows], cursor: below })).toBe(
        true,
      );
    });
  });
});

describe('isPromptBoxClear', () => {
  it('needs the borders of Claude Code', () => {
    const { rows, cursor } = captured('claude', 'empty');
    const blank = rows.map((row) => (row.includes('─') ? '' : row));
    expect(isClear('claude', { rows: blank, cursor })).toBe(false);
  });

  it('needs the visible cursor of Codex and two equal edges', () => {
    const { rows, cursor } = captured('codex', 'empty');
    expect(isClear('codex', { rows, cursor: { ...cursor, visible: false } })).toBe(false);
    const mixed = rows.map((row, i) => (i === cursor.y - 1 ? BORDER : row));
    expect(isClear('codex', { rows: mixed, cursor })).toBe(false);
  });

  it('accepts no letter under the drawn cursor of Claude Code, also before dim text', () => {
    const { rows, cursor } = captured('claude', 'empty');
    const suggestion = (line: string) => ({
      rows: rows.map((row, i) => (i === cursor.y ? line : row)),
      cursor,
    });
    expect(isClear('claude', suggestion('❯\u00a0\x1b[7mf\x1b[0;2mix the tests\x1b[0m'))).toBe(
      false,
    );
    expect(isClear('claude', suggestion('❯\u00a0\x1b[7m \x1b[0;2mfix the tests\x1b[0m'))).toBe(
      true,
    );
  });

  it('does not read the numbers of a color as dim text', () => {
    const { rows, cursor } = captured('codex', 'empty');
    const colored = (sgr: string) =>
      rows.map((row, i) => (i === cursor.y ? `› \x1b[${sgr}mtyped text\x1b[0m` : row));
    for (const sgr of ['38;2;2;2;2', '48;5;2', '2;22', '38;5;2;1']) {
      expect(isClear('codex', { rows: colored(sgr), cursor })).toBe(false);
    }
    expect(isClear('codex', { rows: colored('38;2;9;9;9;2'), cursor })).toBe(true);
  });

  it('cannot tell for the box of another provider', () => {
    const { rows, cursor } = captured('claude', 'empty');
    const other = rows.map((row) => row.replace('❯', '»'));
    expect(isPromptBoxClear('»', { styled: other.join('\n'), cursor })).toBe(false);
  });
});

describe('showsPromptInput', () => {
  describe.each(['claude', 'codex'])('with a screen of %s', (program) => {
    const names = screens.filter((s) => s.program === program).map((s) => s.screen);

    it.each(names)('tells an empty prompt from text and menus: %s', (name) => {
      const screen = captured(program, name);
      const expected = !name.startsWith('empty');
      expect(showsInput(program, screen)).toBe(expected);
      expect(showsInput(program, inOtherLayout(program, screen))).toBe(expected);
    });

    it('sees nothing without a marker, and the text behind the last marker of a transcript', () => {
      const { rows, cursor } = captured(program, 'empty');
      const answer = rows.map((row) => (row.includes(MARKERS[program]) ? 'An answer' : row));
      expect(showsInput(program, { rows: answer, cursor })).toBe(false);
      const question = `${MARKERS[program]} hello`;
      expect(showsInput(program, { rows: [question, ...answer], cursor })).toBe(true);
      expect(showsInput(program, { rows: [question, ...rows], cursor })).toBe(false);
    });
  });

  it.each([
    ['a suggestion under the drawn cursor', '❯\u00a0\x1b[7mf\x1b[0;2mix the tests\x1b[0m', false],
    ['a suggestion behind the drawn cursor', '❯\u00a0\x1b[7m \x1b[0;2mfix the tests\x1b[0m', false],
    ['one letter without a suggestion', '❯\u00a0\x1b[7mf\x1b[0m', true],
    ['a letter before a suggestion', '❯\u00a0f\x1b[2mix the tests\x1b[0m', true],
    ['two letters before dim text', '❯\u00a0f\x1b[7mi\x1b[0;2mx the tests\x1b[0m', true],
  ])('reads %s', (_name, line, expected) => {
    const { rows, cursor } = captured('claude', 'empty');
    const screen = rows.map((row, i) => (i === cursor.y ? line : row));
    expect(showsInput('claude', { rows: screen, cursor })).toBe(expected);
  });

  it('takes a reversed letter for text when the cursor of the terminal is visible', () => {
    const { rows, cursor } = captured('claude', 'empty');
    const line = '❯\u00a0\x1b[7mf\x1b[0;2mix the tests\x1b[0m';
    const screen = rows.map((row, i) => (i === cursor.y ? line : row));
    expect(showsInput('claude', { rows: screen, cursor: { ...cursor, visible: true } })).toBe(true);
  });

  it('cannot tell for an unknown layout or another provider', () => {
    const cursor = { x: 2, y: 1, visible: true };
    expect(showsInput('claude', { rows: ['', '❯ ', '', 'text'], cursor })).toBe(false);
    expect(showsInput('claude', { rows: [BORDER, '❯ ', '', 'text'], cursor })).toBe(false);
    expect(showsInput('codex', { rows: ['', '  › ', ''], cursor })).toBe(false);
    expect(showsPromptInput('»', { styled: `${BORDER}\n» text\n${BORDER}`, cursor })).toBe(false);
  });
});

// Captured from the real Codex with synthetic text. `expected` was set by hand for each screen.
describe('readCodexPrompt', () => {
  const read = ({ rows, cursor }: Screen) => readCodexPrompt({ styled: rows.join('\n'), cursor });
  const recorded = (name: string, version = '0.180.0'): Screen => {
    const { rows, cursor } = codexScreens.find((s) => s.version === version && s.screen === name)!;
    return { rows: [...rows], cursor: { ...cursor } };
  };
  const CLEAR = { kind: 'clear', activity: 'busy' };
  const UNKNOWN = { kind: 'unknown' };
  const ROUTINE = { kind: 'waiting', prompt: 'dialog open' };
  const MENU = { kind: 'waiting', prompt: 'other' };
  const QUESTION = { kind: 'waiting', prompt: 'input needed' };

  it.each(codexScreens.map((s) => [s.version, s.screen, s] as const))(
    'reads the recorded screen of %s: %s',
    (_version, name, screen) => {
      const views: Record<string, object> = {
        'transcript browser': { ...MENU, leaveKeys: ['Escape'] },
        'transcript overlay': { ...MENU, leaveKeys: ['Escape', 'C-t'] },
      };
      const menu = name.startsWith('/model') ? ROUTINE : (views[name] ?? MENU);
      const waiting = name.startsWith('question') ? QUESTION : menu;
      const states: Record<string, object> = { waiting, clear: CLEAR, unknown: UNKNOWN };
      expect(read(screen)).toEqual(states[screen.expected]);
    },
  );

  const fieldState = ({ version, name, expected, operatorKeys }: (typeof fields)[number]) => {
    if (expected !== 'waiting') return CLEAR;
    // This version asks for the number in a menu with numbered options.
    if (version === '0.156.1' && name === 'MCP question, number') return MENU;
    if (operatorKeys === 'usual') return ROUTINE;
    if (name.startsWith('MCP question') || name === 'question, own words') return QUESTION;
    return expect.objectContaining(MENU);
  };

  it.each(fields.map((s) => [s.version, s.name, s.size, s] as const))(
    'reads the recorded field or list of %s: %s, %s',
    (_version, _name, _size, screen) => {
      expect(readCodexPrompt(screen)).toEqual(fieldState(screen));
    },
  );

  it.each<[string, string[] | undefined]>([
    ['enter select · esc back', ['Escape']],
    ['t trust all · enter review · esc close', ['Escape']],
    ['space toggle · enter save · esc cancel', ['Escape']],
    ['enter resume   esc exit', ['Escape']],
    ['q close · f3 find · esc browse prompts', ['Escape', 'C-t']],
    ['k keep & next · esc dismiss & close · ^o copy', ['Escape']],
    ['q close', undefined],
    ['space toggle · esc save/close', undefined],
    ['Browsing · ↑↓/jk ←→/hl · ↵ rewind · esc', ['Escape']],
    ['space toggle · esc', undefined],
  ])('knows which keys leave a list with the line "%s"', (keys, leaveKeys) => {
    const screen = { styled: `  A list\n\n  ${keys}`, cursor: { x: 0, y: 0, visible: false } };
    expect(readCodexPrompt(screen)).toEqual({ ...MENU, ...(leaveKeys && { leaveKeys }) });
  });

  it.each<[string, string, object]>([
    ['its own title', '  Select a base branch', ROUTINE],
    ['a title that is not one of Codex', '  Select a branch', { ...MENU, leaveKeys: ['Escape'] }],
  ])('takes a list of /review with %s', (_name, title, expected) => {
    const styled = [title, '', '› main', '', '  enter select · esc back'].join('\n');
    const cursor = { x: 0, y: 0, visible: false };
    expect(readCodexPrompt({ styled, cursor })).toEqual(expected);
  });

  // Only one status line follows the input box of 0.156.1, so the copied line is near the end.
  it.each(['0.156.1', '0.180.0'])(
    'reads a copied key line in a later line of a draft of %s as no field',
    (version) => {
      const draft = withDraft(['Codex shows:', 'enter to submit | esc to cancel'], version);
      expect(read(draft)).toEqual(CLEAR);
    },
  );

  /** The draft is in the input box of the idle screen, with the cursor behind its last letter. */
  function withDraft([first, ...rest]: string[], version?: string): Screen {
    const { rows, cursor } = recorded('idle', version);
    const draft = [`› ${first}`, ...rest.map((line) => `  ${line}`)];
    const y = cursor.y + rest.length;
    rows.splice(cursor.y, 1, ...draft);
    return { rows, cursor: { x: draft[rest.length].length, y, visible: true } };
  }

  it.each<[string, string[], object]>([
    ['a pasted image', ['[Image #1] what is this?'], CLEAR],
    ['a pasted text', ['[Pasted Content 2048 chars]'], CLEAR],
    ['a quoted menu', ['Codex asks:', '› 1. Yes, proceed (y)', '  2. No'], UNKNOWN],
    ['a quoted menu in its first line', ['› 1. Yes', '  2. No'], CLEAR],
    ['a quoted menu after an empty line', ['', '', '› 1. Yes', '  2. No'], UNKNOWN],
  ])('sees no menu in a draft: %s', (_name, draft, expected) => {
    expect(read(withDraft(draft))).toEqual(expected);
  });

  /** Without its keys, only the marker and the options can tell. */
  function withoutKeys({ rows, cursor }: Screen): Screen {
    const plain = rows.map((row) => row.replace(/\x1b\[[\d;:]*m/g, ''));
    return { rows: rows.filter((_row, i) => !/\besc\b|^\s*enter /.test(plain[i])), cursor };
  }

  it.each<[string, (screen: Screen) => Screen]>([
    ['a blank screen', ({ cursor }) => ({ rows: ['', '', ''], cursor })],
    ['no screen', ({ cursor }) => ({ rows: [''], cursor })],
    [
      'another marker',
      ({ rows, cursor }) => ({ rows: rows.map((row) => row.replace('›', '>')), cursor }),
    ],
    [
      'options without a number',
      ({ rows, cursor }) => ({ rows: rows.map((row) => row.replace(/\d\. /, '')), cursor }),
    ],
    [
      'an empty line between the marked line and the options',
      ({ rows, cursor }) => ({ rows: [...rows, '', '› Next'], cursor }),
    ],
    [
      'a visible cursor above the marker',
      ({ rows }) => ({ rows, cursor: { x: 0, y: 0, visible: true } }),
    ],
  ])('cannot tell for %s', (_name, change) => {
    expect(read(change(withoutKeys(recorded('plan approval'))))).toEqual(UNKNOWN);
  });

  // A popup of these versions covers the screen with an indented marker, which reads as a question.
  const isPopup = ({ version, screen, step }: (typeof operatorMenus)[number]) =>
    screen === '/permissions' && step === 'next' && version !== '0.156.1';

  it.each(operatorMenus.map((s) => [s.version, s.screen, s.step, s] as const))(
    'sorts the recorded menu of %s: %s, step %s',
    (_version, _name, _step, screen) => {
      const other = isPopup(screen) ? QUESTION : MENU;
      expect(read(screen)).toEqual(screen.operatorMayConfirm ? ROUTINE : other);
    },
  );

  it.each(ownWords.map((s) => [s.version, s.screen, s.step, s] as const))(
    'sees the question in the recorded field for own words of %s: %s, %s',
    (_version, _name, _step, screen) => {
      expect(read(screen)).toEqual(QUESTION);
    },
  );

  it.each<[string, (row: string) => string]>([
    ['an unknown title', (row) => row.replace('Select Model and Effort', 'Select a Plan')],
    ['another last line', (row) => row.replace('select', 'confirm')],
  ])('takes a model menu with %s as not routine', (_name, change) => {
    const { rows, cursor } = recorded('/model');
    expect(read({ rows: rows.map(change), cursor })).toEqual(MENU);
  });

  it('needs the marked option in the column of the field for own words', () => {
    const { rows, cursor } = withoutKeys(recorded('question, own words'));
    const move = (row: string) =>
      /› \d\./.test(row.replace(/\x1b\[[\d;]*m/g, '')) ? ` ${row}` : row;
    expect(read({ rows: rows.map(move), cursor })).toEqual(UNKNOWN);
  });

  it('sees no question in a draft with a list and an indented marker below it', () => {
    const draft = withDraft(['1. one', '2. two', '', '› three']);
    expect(read(draft)).toEqual(UNKNOWN);
  });
});

// Raw SGR distinguishes the real placeholder from a draft with exactly the same words.
describe('Devin input box', () => {
  const hint = '\x1b[38;5;244mAsk Devin to build features…\x1b[39m';
  const box = (text: string, x = 2) => ({
    styled: `\x1b[38;5;238m── Create file ──\n\x1b[39m❭ ${text}\n${BORDER}`,
    cursor: { x, y: 1, visible: true },
  });

  it.each([
    [hint, true],
    ['Ask Devin to build features…', false],
    ['\x1b[38;5;244mAsk\x1b[39m Devin', false],
    ['\x1b[48;5;244mdraft', false],
    ['\x1b[2mdraft', false],
    ['\x1b[38;5;75m/model', false],
    ['\n  draft', false],
    ['x'.repeat(42) + '\n  wrapped', false],
  ] as const)('checks the color and the borders of %s', (text, empty) => {
    expect(isPromptBoxClear('❭', box(text))).toBe(empty);
    expect(showsPromptInput('❭', box(text))).toBe(!empty);
  });

  it('requires the cursor after the marker and a space', () => {
    expect(isPromptBoxClear('❭', box(hint, 3))).toBe(false);
  });
});
