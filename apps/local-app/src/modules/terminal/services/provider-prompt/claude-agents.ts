import { applyProviderCliNoUpdate } from '../../../providers/adapters/provider-cli-policy';
import { ensurePrivateCwd } from '../../../providers/utils/private-cwd';
import { withoutParentClaudeEnv } from '../../../provider-usage/services/provider-usage-accounts';
import type { ProcessExecutor } from '../process-executor/process-executor.port';
import type { LaunchedProviderCli } from '../../../runtime-context-capture/launched-provider-cli.store';
import {
  PROVIDER_PROMPT_KINDS,
  UNKNOWN_PROMPT_STATE,
  type ProviderPromptState,
} from './provider-prompt.port';

const MAX_OUTPUT_BYTES = 1024 * 1024;

/**
 * Asks `claude agents --json`, which lists the live sessions of one Claude config directory:
 * https://code.claude.com/docs/en/agent-view#list-sessions-as-json
 */
export async function readClaudePromptState(
  executor: ProcessExecutor,
  { binPath, env }: LaunchedProviderCli,
  foregroundGroup: number,
  signal: AbortSignal,
): Promise<ProviderPromptState> {
  const cwd = await ensurePrivateCwd('provider-cli', 'claude-agents');
  const command = applyProviderCliNoUpdate(
    'claude',
    [binPath, 'agents', '--json'],
    withoutParentClaudeEnv(env),
  );
  const result = await executor.run({
    argv: command.argv,
    env: command.env,
    mode: 'pipe',
    cwd,
    signal,
    outputLimits: { maxBytes: MAX_OUTPUT_BYTES },
  });
  if (!result.success || result.truncated) return UNKNOWN_PROMPT_STATE;
  return parseClaudeAgents(result.stdout, foregroundGroup);
}

/**
 * The launch script ends with `exec`, so the process ID of Claude is the foreground group of its
 * terminal. The session ID is no substitute: `/clear`, resume and fork change it.
 */
function parseClaudeAgents(stdout: string, foregroundGroup: number): ProviderPromptState {
  const entries: unknown = JSON.parse(stdout);
  if (!Array.isArray(entries)) return UNKNOWN_PROMPT_STATE;
  const matches = entries.filter(
    (entry: { pid?: unknown } | null) => entry?.pid === foregroundGroup,
  ) as Array<{ status?: unknown; waitingFor?: unknown }>;
  if (matches.length !== 1) return UNKNOWN_PROMPT_STATE;

  const { status, waitingFor } = matches[0];
  if (status === 'idle' || status === 'busy') return { kind: 'clear', activity: status };
  if (status !== 'waiting') return UNKNOWN_PROMPT_STATE;
  return {
    kind: 'waiting',
    prompt: PROVIDER_PROMPT_KINDS.find((kind) => kind === waitingFor) ?? 'other',
  };
}
