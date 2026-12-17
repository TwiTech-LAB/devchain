import { SessionStepStore } from './session-step.store';

// Exercise the shared presentation boundary without a running terminal or database.
it.each([
  ['Read: /private/long-file.ts', 'Reading files'],
  ['view_file: long-file.ts', 'Reading files'],
  ['view: long-file.ts', 'Reading files'],
  ['read_file: long-file.ts', 'Reading files'],
  ['read: long-file.ts', 'Reading files'],
  ['Bash: Run a private command', 'Running a command'],
  ['run_command', 'Running a command'],
  ['powershell', 'Running a command'],
  ['grep_search', 'Searching files'],
  ['Grep: private', 'Searching files'],
  ['write_to_file: private', 'Editing files'],
  ['Edit: private', 'Editing files'],
  ['mcp__tools__unknown', 'Using a tool'],
])('shows a compact activity for %s without changing step history', (label, title) => {
  const store = new SessionStepStore();
  const step = { toolCallId: 'call', label };
  store.replace('one', [step]);
  expect(store.getActivityTitle('one')).toBe(title);
  expect(store.get('one')).toEqual([step]);
});

it('replaces and clears steps independently for each session', () => {
  const store = new SessionStepStore();
  const first = { toolCallId: 'read', label: 'Read' };
  const second = { toolCallId: 'write', label: 'Write' };

  expect(store.get('one')).toEqual([]);
  store.replace('one', [first, second]);
  store.replace('two', [first]);
  expect(store.get('one')).toEqual([first, second]);

  store.replace('one', [second]);
  expect(store.get('one')).toEqual([second]);
  store.clear('one');
  expect(store.get('one')).toEqual([]);
  expect(store.getActivityTitle('one')).toBeNull();
  expect(store.getActivityTitle('two')).toBe('Reading files');
  expect(store.get('two')).toEqual([first]);
});
