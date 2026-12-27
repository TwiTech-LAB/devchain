import { findTerminalKey, type KeyModifiers } from './terminal-keys';

const ctrl = { ctrl: true };
const alt = { alt: true };
const shift = { shift: true };

// Pure lookup rules. The external spec proves the bytes of each pair with a real tmux.
describe('findTerminalKey', () => {
  it.each<[string, KeyModifiers, readonly string[]]>([
    ['Up', shift, ['S-Up']],
    ['PageDown', { ctrl: true, alt: true, shift: true }, ['C-M-S-PageDown']],
    ['Up', { ctrl: false, shift: true }, ['S-Up']],
    ['Tab', shift, ['BTab']],
    ['Backspace', {}, ['BSpace']],
    ['7', {}, ['-l', '--', '7']],
    ['o', ctrl, ['C-o']],
    ['c', alt, ['M-c']],
  ])('%s with %j is a normal key', (base, modifiers, tmuxKeys) => {
    expect(findTerminalKey(base, modifiers).key?.tmuxKeys).toEqual(tmuxKeys);
  });

  it.each<[string, KeyModifiers, RegExp]>([
    ['a', {}, /typing/],
    ['a', shift, /typing/],
    ['c', ctrl, /sessions\.send-control-key/],
    ['d', ctrl, /sessions\.send-control-key/],
    ['z', ctrl, /suspends/],
    ['s', ctrl, /freeze/],
    ['m', ctrl, /Enter/],
    ['c', { ctrl: true, alt: true }, /same control byte/],
    ['a', { ctrl: true, shift: true }, /Shift/],
    ['Enter', shift, /not supported/],
    ['1', ctrl, /not supported/],
    ['A', ctrl, /not known/],
    ['C-c', {}, /not known/],
    ['S-Up', {}, /not known/],
    ['__proto__', {}, /not known/],
    ['', {}, /not known/],
  ])('refuses %s with %j', (base, modifiers, message) => {
    expect(findTerminalKey(base, modifiers)).toEqual({
      message: expect.stringMatching(message),
    });
  });

  it('gives Ctrl+C and Ctrl+D only as control keys, and no other key in that group', () => {
    expect(findTerminalKey('c', ctrl, 'control').key?.tmuxKeys).toEqual(['C-c']);
    expect(findTerminalKey('d', ctrl, 'control').key?.tmuxKeys).toEqual(['C-d']);
    expect(findTerminalKey('Up', {}, 'control').key).toBeUndefined();
    expect(findTerminalKey('c', { ctrl: true, shift: true }, 'control').key).toBeUndefined();
  });
});
