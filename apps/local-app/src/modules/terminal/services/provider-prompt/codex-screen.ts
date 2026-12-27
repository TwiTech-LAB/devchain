import type { ProcessExecutor } from '../process-executor/process-executor.port';
import { readPaneScreen } from '../terminal-io/guarded-key';
import { readCodexPrompt } from '../terminal-io/prompt-box';
import type { SessionTarget } from '../terminal-io/types';
import { UNKNOWN_SCREEN_STATE, type ProviderPromptState } from './provider-prompt.port';

/** Menus such as command approvals have no entry in the rollout. */
export async function readCodexPromptState(
  executor: ProcessExecutor,
  target: SessionTarget,
  signal: AbortSignal,
): Promise<ProviderPromptState> {
  const screen = await readPaneScreen(executor, target, signal);
  return screen ? { ...readCodexPrompt(screen), fromScreen: true } : UNKNOWN_SCREEN_STATE;
}
