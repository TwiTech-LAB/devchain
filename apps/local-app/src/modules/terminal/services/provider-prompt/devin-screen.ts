import type { ProcessExecutor } from '../process-executor/process-executor.port';
import { readPaneScreen, type PaneScreen } from '../terminal-io/guarded-key';
import { showsInputBox } from '../terminal-io/prompt-box';
import type { SessionTarget } from '../terminal-io/types';
import { UNKNOWN_SCREEN_STATE, type ProviderPromptState } from './provider-prompt.port';

export async function readDevinPromptState(
  executor: ProcessExecutor,
  target: SessionTarget,
  signal: AbortSignal,
): Promise<ProviderPromptState> {
  const screen = await readPaneScreen(executor, target, signal);
  return screen ? readDevinPrompt(screen.text.split('\n'), screen.cursor) : UNKNOWN_SCREEN_STATE;
}

export function readDevinPrompt(
  lines: readonly string[],
  cursor: PaneScreen['cursor'],
): ProviderPromptState {
  // Slash suggestions can show the same keys as a menu below the input box.
  if (cursor.visible && showsInputBox('❭', lines, cursor.y))
    return { kind: 'clear', activity: 'busy' };
  const filled = lines.map((line) => line.trim()).filter(Boolean);
  for (let i = filled.length - 1; i >= Math.max(0, filled.length - 2); i--) {
    const keys = filled[i].split(' · ');
    if (!keys.some((key) => /^esc (cancel|clear|close|quit|back)$/.test(key))) continue;
    if (keys.includes('? help me out')) return { kind: 'waiting', prompt: 'input needed' };
    return { kind: 'waiting', prompt: filled[i - 1] === 'Deny' ? 'permission prompt' : 'other' };
  }
  return UNKNOWN_SCREEN_STATE;
}
