import type { UnifiedMessage, UnifiedToolCall } from '../../dtos/unified-message.types';
import { isToolResultOnlyMessage } from './tool-result-fold';

const MAX_STEPS = 3;
const MAX_LABEL_LENGTH = 80;

// An MCP name in one provider can match a built-in in another (for example OpenCode's read_file).
const FILE_TOOLS = new Map<string, ReadonlySet<string>>([
  [
    'claude',
    new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookRead', 'NotebookEdit', 'Grep', 'Glob']),
  ],
  ['codex', new Set(['read_file', 'write_file'])],
  ['opencode', new Set(['read', 'write', 'edit', 'grep', 'glob'])],
  ['copilot', new Set(['view', 'create', 'edit', 'str_replace_editor', 'str_replace'])],
  ['devin', new Set(['read', 'write', 'edit'])],
  [
    'agy',
    new Set([
      'view_file',
      'write_to_file',
      'replace_file_content',
      'multi_replace_file_content',
      'read_file',
      'write_file',
      'edit_file',
    ]),
  ],
]);

/** Input keys that hold a file tool's target path, in lookup order. */
const PATH_KEYS = [
  'file_path',
  'path',
  'notebook_path',
  'filePath',
  'Path',
  'AbsolutePath',
  'TargetFile',
] as const;

export interface TurnStep {
  toolCallId: string;
  label: string;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

/** Caps at whole code points, so a cut never leaves half of a surrogate pair. */
export function normalizeLabel(label: string): string {
  const codePoints = Array.from(label.replace(/\s+/g, ' ').trim());
  return codePoints.slice(0, MAX_LABEL_LENGTH).join('').trimEnd();
}

// Presence is a short activity, while the operator's recentSteps retain their detail.
// Only known tool names select a phrase. Never echo an input, command or unknown name.
const ACTIVITY_BY_TOOL = new Map<string, string>();
for (const [title, names] of [
  ['Reading files', ['read', 'read_file', 'notebookread', 'view', 'view_file']],
  [
    'Editing files',
    [
      'write',
      'edit',
      'multiedit',
      'notebookedit',
      'apply_patch',
      'create',
      'write_file',
      'edit_file',
      'write_to_file',
      'replace_file_content',
      'multi_replace_file_content',
      'str_replace_editor',
      'str_replace',
    ],
  ],
  [
    'Searching files',
    [
      'grep',
      'glob',
      'grep_search',
      'find_by_name',
      'search',
      'search_files',
      'list_files',
      'list_dir',
      'listfiles',
      'ls',
    ],
  ],
  [
    'Running a command',
    [
      'bash',
      'shell',
      'powershell',
      'exec',
      'exec_command',
      'shell_command',
      'run_command',
      'execute_command',
      'local_shell_call',
      'write_stdin',
    ],
  ],
  [
    'Searching the web',
    ['web_search_call', 'web_search', 'websearch', 'search_web', 'webfetch', 'web_fetch'],
  ],
  ['Delegating work', ['task', 'agent', 'spawn_agent', 'delegate']],
  ['Updating the plan', ['todowrite', 'update_plan']],
] as const) {
  for (const name of names) ACTIVITY_BY_TOOL.set(name, title);
}

export function toolActivityTitle(nameOrLabel: string): string {
  // toStepLabel appends ": detail" for some built-ins. Only the name selects the title.
  const [name] = nameOrLabel.split(':', 1);
  return ACTIVITY_BY_TOOL.get(name.toLowerCase()) ?? 'Using a tool';
}

export function toStepLabel(call: UnifiedToolCall, providerName = 'claude'): string {
  const { name, input } = call;
  if (typeof name !== 'string') return '';
  if (name.startsWith('mcp__')) {
    return normalizeLabel(nonEmptyString(name.split('__').at(-1)) ?? name);
  }
  if (call.namespace !== undefined) return normalizeLabel(name);

  let detail: string | undefined;
  if (name === 'Agent' || name === 'Task' || call.isTask) {
    detail = nonEmptyString(call.taskDescription) ?? nonEmptyString(input?.description);
  } else if (providerName === 'claude' && name === 'Bash') {
    detail = nonEmptyString(input?.description);
  } else if (FILE_TOOLS.get(providerName)?.has(name)) {
    const filePath = PATH_KEYS.map((key) => nonEmptyString(input?.[key])).find(Boolean);
    if (filePath) {
      const lastSeparator = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
      detail = nonEmptyString(filePath.slice(lastSeparator + 1));
    }
  }

  return normalizeLabel(detail ? `${name}: ${detail}` : name);
}

function toTurnStep(call: UnifiedToolCall, providerName: string): TurnStep {
  return { toolCallId: call.id, label: toStepLabel(call, providerName) };
}

function isRealUserPrompt(message: UnifiedMessage): boolean {
  return (
    message.role === 'user' &&
    !message.isMeta &&
    !message.isCompactSummary &&
    !message.isSidechain &&
    !isToolResultOnlyMessage(message)
  );
}

/** Apply a chronological slice to the newest-first steps from before that slice. */
export function applyTurnSteps(
  priorSteps: readonly TurnStep[],
  messages: readonly UnifiedMessage[],
  providerName: string,
): TurnStep[] {
  const steps: TurnStep[] = [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (isRealUserPrompt(message)) return steps;
    if (message.isSidechain) continue;

    for (let callIndex = message.toolCalls.length - 1; callIndex >= 0; callIndex--) {
      const call = message.toolCalls[callIndex];
      if (steps.some((step) => step.toolCallId === call.id)) continue;
      steps.push(toTurnStep(call, providerName));
      if (steps.length === MAX_STEPS) return steps;
    }
  }

  for (const priorStep of priorSteps) {
    if (steps.some((step) => step.toolCallId === priorStep.toolCallId)) continue;
    steps.push(priorStep);
    if (steps.length === MAX_STEPS) break;
  }
  return steps;
}

export function readTurnSteps(
  messages: readonly UnifiedMessage[],
  providerName: string,
): TurnStep[] {
  return applyTurnSteps([], messages, providerName);
}
