import type { UnifiedMessage, UnifiedToolCall } from '../../dtos/unified-message.types';
import { applyTurnSteps, readTurnSteps, toStepLabel } from './turn-steps';

function message(fields: Partial<UnifiedMessage> = {}): UnifiedMessage {
  return {
    id: 'message',
    parentId: null,
    role: 'assistant',
    timestamp: new Date(0),
    content: [],
    toolCalls: [],
    toolResults: [],
    isMeta: false,
    isSidechain: false,
    ...fields,
  };
}

function call(id: string, name = 'Read'): UnifiedToolCall {
  return { id, name, input: {}, isTask: false };
}

// Pure unit tests cover label inputs and turn ordering without a provider parser.
describe('toStepLabel', () => {
  it.each<{ scenario: string; tool: Partial<UnifiedToolCall>; expected: string }>([
    {
      scenario: 'an MCP tool with arguments and multiple name segments',
      tool: {
        name: 'mcp__devchain__devchain_update_epic',
        input: { description: 'cat /private/note.txt', file_path: '/private/note.txt' },
      },
      expected: 'devchain_update_epic',
    },
    {
      scenario: 'a Task description with mixed whitespace',
      tool: {
        name: 'Task',
        taskDescription: '  Check\n the\t parser  ',
        input: { description: 'Other description' },
      },
      expected: 'Task: Check the parser',
    },
    {
      scenario: 'an Agent with a description in its input',
      tool: { name: 'Agent', input: { description: 'Read the docs' } },
      expected: 'Agent: Read the docs',
    },
    {
      scenario: 'a provider-specific task tool',
      tool: {
        name: 'Delegate',
        isTask: true,
        taskDescription: ' ',
        input: { description: 'Check' },
      },
      expected: 'Delegate: Check',
    },
    {
      scenario: 'a Bash call with a description',
      tool: { name: 'Bash', input: { description: 'Run tests', command: 'pnpm test' } },
      expected: 'Bash: Run tests',
    },
    {
      scenario: 'a Bash call without a description',
      tool: { name: 'Bash', input: { command: 'cat /private/note.txt' } },
      expected: 'Bash',
    },
    {
      scenario: 'an empty description',
      tool: { name: 'Task', input: { description: ' \t ' } },
      expected: 'Task',
    },
    {
      scenario: 'an overlong description',
      tool: { name: 'Bash', input: { description: 'x'.repeat(100) } },
      expected: `Bash: ${'x'.repeat(74)}`,
    },
    {
      scenario: 'a file_path',
      tool: { name: 'Write', input: { file_path: '/private/file.ts', content: 'full file' } },
      expected: 'Write: file.ts',
    },
    {
      scenario: 'a Windows path',
      tool: { name: 'Read', input: { path: 'C:\\private\\file.ts' } },
      expected: 'Read: file.ts',
    },
    {
      scenario: 'a notebook path',
      tool: { name: 'NotebookEdit', input: { file_path: ' ', notebook_path: '/work/notes.ipynb' } },
      expected: 'NotebookEdit: notes.ipynb',
    },
    {
      scenario: 'a path ending with a slash',
      tool: { name: 'Read', input: { path: '/private/ ' } },
      expected: 'Read',
    },
    {
      scenario: 'a tool with only a pattern or query',
      tool: { name: 'Grep', input: { pattern: 'secret', query: 'secret' } },
      expected: 'Grep',
    },
    {
      scenario: 'a file name whose 80th character is a supplementary character',
      tool: { name: 'Read', input: { file_path: `/work/${'a'.repeat(73)}📄.md` } },
      expected: `Read: ${'a'.repeat(73)}📄`,
    },
  ])('labels $scenario', ({ tool, expected }) => {
    expect(toStepLabel({ ...call('id'), ...tool })).toBe(expected);
  });

  it.each([
    ['claude', 'Read', { file_path: '/private/file.ts' }],
    ['codex', 'read_file', { path: '/private/file.ts' }],
    ['opencode', 'read', { filePath: '/private/file.ts' }],
    ['copilot', 'view', { path: '/private/file.ts' }],
    ['devin', 'read', { file_path: '/private/file.ts' }],
    ['agy', 'view_file', { AbsolutePath: '/private/file.ts' }],
    ['agy', 'read_file', { Path: '/private/file.ts' }],
    ['claude', 'Grep', { path: '/private/file.ts', pattern: 'secret' }],
    ['claude', 'Glob', { path: '/private/file.ts', pattern: '*.ts' }],
    ['opencode', 'grep', { path: '/private/file.ts', pattern: 'secret' }],
    ['opencode', 'glob', { path: '/private/file.ts', pattern: '*.ts' }],
  ])('labels a %s built-in %s with its basename', (providerName, name, input) => {
    expect(toStepLabel({ ...call('id', name), input }, providerName)).toBe(`${name}: file.ts`);
  });

  it('gives a Claude MCP tool named Grep its name only', () => {
    const tool = { ...call('id', 'mcp__search__Grep'), input: { path: '/private/file.ts' } };
    expect(toStepLabel(tool, 'claude')).toBe('Grep');
  });

  it.each(['Bash', 'Task', 'Read', 'Grep'])('gives a namespaced %s call its name only', (name) => {
    const tool = {
      ...call('id', name),
      namespace: 'mcp__tools',
      input: { path: '/private/file.ts', description: 'Private description' },
      isTask: name === 'Task',
    };
    expect(toStepLabel(tool, 'claude')).toBe(name);
  });
});

describe('turn steps', () => {
  it('clears prior steps at the latest real user prompt, including a prompt with tool results', () => {
    const priorSteps = [{ toolCallId: 'earlier-slice', label: 'Read' }];
    const messages = [
      message({ toolCalls: [call('before-prompt')] }),
      message({
        role: 'user',
        content: [{ type: 'text', text: 'Next task' }],
        toolResults: [{ toolCallId: 'before-prompt', content: '', isError: false }],
      }),
      message({ toolCalls: [call('after-prompt')] }),
    ];
    const expected = [{ toolCallId: 'after-prompt', label: 'Read' }];

    expect(applyTurnSteps(priorSteps, messages, 'claude')).toEqual(expected);
    expect(readTurnSteps(messages, 'claude')).toEqual(expected);
  });

  it.each([
    ['metadata', message({ role: 'user', isMeta: true })],
    ['a compact summary', message({ role: 'user', isCompactSummary: true })],
    ['a sidechain prompt', message({ role: 'user', isSidechain: true })],
    ['a sidechain call', message({ isSidechain: true, toolCalls: [call('sidechain')] })],
    [
      'a user entry with only tool results',
      message({
        role: 'user',
        toolResults: [{ toolCallId: 'prior', content: '', isError: false }],
      }),
    ],
  ] as const)('preserves the previous steps across %s', (_scenario, entry) => {
    const priorSteps = [{ toolCallId: 'prior', label: 'Read' }];
    expect(applyTurnSteps(priorSteps, [entry], 'claude')).toEqual(priorSteps);
  });

  it('keeps the newest three unique calls in transcript order across folded messages and slices', () => {
    const messages = [
      message({ timestamp: new Date(2), toolCalls: [call('oldest'), call('duplicate')] }),
      message({ timestamp: new Date(1), toolCalls: [call('middle')] }),
      message({ timestamp: new Date(0), toolCalls: [call('duplicate', 'Write'), call('latest')] }),
    ];
    const expected = [
      { toolCallId: 'latest', label: 'Read' },
      { toolCallId: 'duplicate', label: 'Write' },
      { toolCallId: 'middle', label: 'Read' },
    ];

    expect(readTurnSteps(messages, 'claude')).toEqual(expected);
    expect(
      applyTurnSteps(readTurnSteps(messages.slice(0, 2), 'claude'), messages.slice(2), 'claude'),
    ).toEqual(expected);
  });
});
