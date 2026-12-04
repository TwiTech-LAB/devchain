import { DEFAULT_EPIC_ASSIGNED_TEMPLATE } from '../services/settings.constants';
import { decodeStoredString, settingsCodecs } from './settings-codecs';

// Raw values exercise the full codec, including the encodings from older installations.
describe('settings codecs', () => {
  it.each([
    ['activity.idleTimeoutMs', 30_000, 1000, 86_400_000, 10_000],
    ['terminal.scrollback.lines', 10_000, 100, 50_000, 1200],
    ['terminal.seeding.maxBytes', 1024 * 1024, 64 * 1024, 4 * 1024 * 1024, 128 * 1024],
    ['messagePool.delayMs', 10_000, 1000, 60_000, 3000],
    ['messagePool.maxWaitMs', 30_000, 5000, 120_000, 9000],
    ['messagePool.maxMessages', 10, 1, 100, 15],
  ] as const)('normalizes integer setting %s', (key, fallback, min, max, example) => {
    const codec = settingsCodecs[key];
    const terminalSize = key === 'terminal.scrollback.lines' || key === 'terminal.seeding.maxBytes';

    for (const blankOrInvalid of [undefined, '', '"  "', 'garbage', '"not-a-number"', 'Infinity']) {
      expect(codec.decode(blankOrInvalid)).toBe(fallback);
    }
    expect(codec.decode('0')).toBe(terminalSize ? min : fallback);
    expect(codec.decode('-123')).toBe(terminalSize ? min : fallback);
    expect(codec.decode('0.75')).toBe(min);
    expect(codec.decode(String(max + 100))).toBe(max);
    expect(codec.decode(String(example + 0.75))).toBe(example);
    expect(codec.decode(JSON.stringify(String(example + 0.75)))).toBe(example);
    expect(codec.encode(example + 0.75)).toBe(String(example));
    expect(codec.encode(0)).toBe(String(min));
    expect(codec.encode(max + 1)).toBe(String(max));
  });

  it.each([
    ['messaging.followNote', true, true, true],
    ['skills.syncOnStartup', true, true, false],
    ['messagePool.enabled', true, false, false],
    ['terminal.suppressCtrlCWithSelection', true, false, false],
  ] as const)('resolves legacy booleans for %s', (key, fallback, blank, upper) => {
    const codec = settingsCodecs[key];
    expect(codec.decode(undefined)).toBe(fallback);
    expect(codec.decode('')).toBe(blank);
    expect(codec.decode('"   "')).toBe(blank);
    expect(codec.decode('TRUE')).toBe(upper);
    expect(codec.decode('"true"')).toBe(true);
    expect(codec.decode('"false"')).toBe(false);
    expect(codec.encode(true)).toBe('true');
    expect(codec.encode(false)).toBe('false');
  });

  it('resolves the terminal input mode from raw and quoted storage', () => {
    const codec = settingsCodecs['terminal.inputMode'];
    expect(codec.decode(undefined)).toBe('tty');
    expect(codec.decode('')).toBe('tty');
    expect(codec.decode('legacy')).toBe('tty');
    expect(codec.decode(' form ')).toBe('form');
    expect(codec.decode('"form"')).toBe('form');
    expect(codec.encode('form')).toBe('form');
  });

  it('preserves an explicitly blank or quoted message separator', () => {
    const codec = settingsCodecs['messagePool.separator'];
    expect(codec.decode(undefined)).toBe('\n---\n');
    expect(codec.decode('')).toBe('');
    expect(codec.decode('  |  ')).toBe('|');
    expect(codec.decode(codec.encode('\n | \n'))).toBe('\n | \n');
  });

  it('keeps template quotes in the stored and effective views', () => {
    const codec = settingsCodecs['events.epicAssigned.template'];
    const template = '  "{epic_title}"  ';
    expect(codec.decode(undefined)).toBeUndefined();
    expect(codec.effective(undefined)).toBe(DEFAULT_EPIC_ASSIGNED_TEMPLATE);
    expect(codec.effective(codec.encode('   '))).toBe(DEFAULT_EPIC_ASSIGNED_TEMPLATE);
    expect(codec.effective(codec.encode(null))).toBe(DEFAULT_EPIC_ASSIGNED_TEMPLATE);
    expect(codec.decode(codec.encode(template))).toBe(template);
    expect(codec.effective(codec.encode(template))).toBe('"{epic_title}"');
    expect(codec.decode('  {epic_title}  ')).toBe('  {epic_title}  ');
  });

  it('normalizes raw and double-encoded skill switches for both reader views', () => {
    const codec = settingsCodecs['skills.sources'];
    const raw = JSON.stringify({
      ' GitHub ': true,
      NPM: false,
      ' DevChain ': false,
      'devchain-local': false,
      '': true,
      '   ': false,
      invalid: 'yes',
      alsoInvalid: 1,
    });
    const effective = { github: true, npm: false, 'devchain-local': false };
    const stored = { ...effective, devchain: false };

    for (const encoding of [raw, JSON.stringify(raw)]) {
      expect(codec.decode(encoding)).toEqual(effective);
      expect(codec.decode(encoding, true)).toEqual(stored);
    }
    for (const invalid of [undefined, '', '""', '{', '[]', 'null']) {
      expect(codec.decode(invalid)).toBeUndefined();
    }
    expect(codec.decode('{}')).toEqual({});
    expect(codec.decode(codec.encode(stored), true)).toEqual(effective);
    expect(codec.decode(codec.encode(stored, true), true)).toEqual(stored);
  });

  it('unwraps one layer of quoted text', () => {
    expect(decodeStoredString(undefined)).toBeUndefined();
    expect(decodeStoredString('  raw  ')).toBe('raw');
    expect(decodeStoredString('  raw  ', false)).toBe('  raw  ');
    expect(decodeStoredString(JSON.stringify('"value"'))).toBe('"value"');
  });
});
