import { readDevinPrompt } from './devin-screen';

// Plain rows from Devin 3000.18.2 and 3000.18.13 suffice to distinguish the menus and box.
describe('Devin screen', () => {
  const cursor = { x: 2, y: 1, visible: true };
  const update = 'Update v3000.18.13 available!';
  const question = '↵ confirm · ? help me out · esc cancel';
  const box = (text: string) => ['── Create file ──', '❭ ' + text, '──────────────'];

  it.each([
    ['question', ['    type your own', '', question], 'input needed'],
    [
      'own words',
      ['┃   └ own words', '', '↵ confirm · ? help me out · esc clear', '', update],
      'input needed',
    ],
    ['command', ['  Deny', '', '←→ 1-4 scope · ↵ confirm · esc cancel'], 'permission prompt'],
    [
      'file',
      [
        '  Accept edits mode',
        '  Bypass mode',
        '  Deny',
        '',
        '↑↓ select · ↵ confirm · esc cancel',
        update,
      ],
      'permission prompt',
    ],
    ['/resume', ['↑↓ select · ↵ resume · esc close · alt+g this directory'], 'other'],
    ['/config', ['↑↓ select · ↵ expand · / search · esc quit'], 'other'],
    ['/shortcuts', ['←→ collapse/expand · ↵␣ expand · esc close'], 'other'],
    [
      '/model',
      ['↑↓ select · alt+p pin · ↵ confirm · alt+↵ this session only · esc cancel'],
      'other',
    ],
    ['/theme', ['↑↓ select · ↵ confirm · esc cancel'], 'other'],
    ['back', ['↵ confirm · esc back'], 'other'],
  ] as const)(
    'recognizes %s without allowing a warned release or leave keys',
    (_, rows, prompt) => {
      expect(readDevinPrompt(rows, cursor)).toEqual({ kind: 'waiting', prompt });
    },
  );

  it('ignores a partial key entry and keys above the last two filled lines', () => {
    expect(readDevinPrompt([question, 'one', '↵ confirm · esc cancel this'], cursor).kind).toBe(
      'unknown',
    );
  });

  it('ignores a stale box above a menu, a hidden cursor and a cursor outside the box', () => {
    const rows = box('draft');
    expect(readDevinPrompt([...rows, question], { ...cursor, y: 3 })).toEqual({
      kind: 'waiting',
      prompt: 'input needed',
    });
    expect(readDevinPrompt(rows, { ...cursor, visible: false }).kind).toBe('unknown');
    expect(readDevinPrompt(rows, { ...cursor, y: 2 }).kind).toBe('unknown');
    expect(
      readDevinPrompt([rows[0], rows[1], 'continued', rows[2]], { ...cursor, y: 2 }).kind,
    ).toBe('clear');
  });

  it('gives the box precedence over keys in a draft, transcript or slash suggestions', () => {
    for (const lines of [
      [question, ...box('Ask Devin to build features…')],
      box(question),
      ['── Draft ──', '❭ first line', '  second line', '  ' + question, '──────────────'],
      ['─'.repeat(44), '❭ ' + 'x'.repeat(42), '  wrapped', '─'.repeat(44)],
      [
        ...box('/model'),
        'tab next · → accept · esc close',
        '┃ /model [adaptive|swe-2.1|swe-2|...]',
      ],
    ])
      expect(
        readDevinPrompt(lines, { ...cursor, y: lines.findIndex((line) => line.startsWith('❭')) }),
      ).toEqual({ kind: 'clear', activity: 'busy' });
  });
});
