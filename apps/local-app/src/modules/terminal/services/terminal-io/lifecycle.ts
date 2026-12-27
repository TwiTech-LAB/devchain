import { randomUUID } from 'node:crypto';
import { processIdsEnv } from '../../../../common/process-ids-env';
import type { ExecutorResult, ProcessExecutor } from '../process-executor/process-executor.port';
import { TTY_COMMAND_TIMEOUT_MS } from './tmux-control-client';
import type {
  SessionTarget,
  SessionPresence,
  CreateSessionOptions,
  ExpectedSessionDestroyResult,
} from './types';

const STRICT_HEX_RE = /^#[0-9a-fA-F]{6}$/;

function assertHexColor(color: string, field: string): void {
  if (!STRICT_HEX_RE.test(color)) {
    throw new Error(`Invalid ${field}: "${color}" — must be a strict #RRGGBB hex color`);
  }
}

function assertTmuxOptionApplied(
  result: ExecutorResult,
  target: SessionTarget,
  optionName: 'window-style' | 'window-active-style',
): void {
  if (result.success && !result.timedOut) {
    return;
  }

  const reason = result.timedOut
    ? 'timed out'
    : result.stderr || `exit code ${result.exitCode ?? 'unknown'}`;

  throw new Error(`Failed to apply tmux ${optionName} for session "${target.name}": ${reason}`);
}

/**
 * Reads the user's global `history-limit`, or null without a clear answer. When no server runs,
 * a helper session starts one and keeps it alive for the next command: a server without a session
 * ends itself. The helper ends by itself.
 */
async function readGlobalHistoryLimit(
  executor: ProcessExecutor,
  name: string,
  env: CreateSessionOptions['env'],
): Promise<number | null> {
  const read = ['show-options', '-gv', 'history-limit'];
  const run = (argv: string[]) =>
    executor.run({
      argv: ['tmux', ...argv],
      mode: 'pipe',
      env,
      timeout: TTY_COMMAND_TIMEOUT_MS,
    });
  try {
    let result = await run(read);
    if (isAuthoritativeMissingTmuxResponse(result, { name })) {
      const helper = `history-limit-${randomUUID()}`;
      result = await run(['new-session', '-d', '-s', helper, 'sleep', '5', ';', ...read]);
    }
    const value = result.success ? /^\d+$/.exec(result.stdout.trim()) : null;
    return value && Number(value[0]);
  } catch {
    return null;
  }
}

/**
 * With `historyLimit`, only one call may run at a time in this process: the call changes the
 * global `history-limit` for a moment.
 */
export async function createSession(
  executor: ProcessExecutor,
  name: string,
  command: string[],
  options: CreateSessionOptions,
): Promise<SessionTarget> {
  const idsEnv = processIdsEnv();
  // A running tmux server retains its own environment; set these on the new session too.
  const sessionEnvArgs = Object.entries(idsEnv).flatMap(([key, value]) => [
    '-e',
    `${key}=${value}`,
  ]);
  // Without a caller env, tmux inherits this process's env unvalidated, as before the ids existed.
  const env = options.env ? { ...options.env, ...idsEnv } : undefined;
  const { historyLimit } = options;
  const userLimit =
    historyLimit === undefined ? null : await readGlobalHistoryLimit(executor, name, env);
  const raisesLimit = historyLimit !== undefined && userLimit !== null && userLimit < historyLimit;
  const setLimit = (lines: number) => ['set-option', '-g', 'history-limit', String(lines)];
  const newSession = async (envArgs: string[]) => {
    const create = ['new-session', '-d', '-s', name, '-c', options.cwd, ...envArgs, ...command];
    if (!raisesLimit) return executor.run({ argv: ['tmux', ...create], mode: 'pipe', env });

    // tmux reads the global limit only when it makes a pane. The server runs one chain without
    // another command between, so no other client sees the raised value.
    const result = await executor.run({
      argv: ['tmux', ...setLimit(historyLimit), ';', ...create, ';', ...setLimit(userLimit)],
      mode: 'pipe',
      env,
    });
    if (!result.success) {
      // tmux skips the rest of a chain after an error.
      await executor
        .run({ argv: ['tmux', ...setLimit(userLimit)], mode: 'pipe', env })
        .catch(() => undefined);
    }
    return result;
  };
  let createResult = await newSession(sessionEnvArgs);
  // tmux before 3.2 has no `new-session -e`; such a session gets the ids only from a caller env.
  if (
    !createResult.success &&
    sessionEnvArgs.length > 0 &&
    /usage: new-session|unknown (flag|option)/.test(createResult.stderr)
  )
    createResult = await newSession([]);

  if (!createResult.success) {
    throw new Error(`Failed to create tmux session "${name}": ${createResult.stderr}`);
  }

  await executor.run({
    argv: ['tmux', 'set-option', '-t', name, 'status', 'off'],
    mode: 'pipe',
  });

  // Forward inner-program OSC 52 (e.g. Claude clipboard) to the outer client.
  // Default `external` makes tmux drop inner OSC 52 entirely; `on` accepts it
  // and re-emits to the outer terminal (terminal-features default already
  // advertises the clipboard capability for xterm*). Server-scope option.
  await executor.run({
    argv: ['tmux', 'set-option', '-s', 'set-clipboard', 'on'],
    mode: 'pipe',
  });

  return { name };
}

/**
 * For several waiting lines, tmux sends one "scroll by n lines" command (`ESC[<n>S`, terminfo
 * `indn`), and xterm.js deletes the rows that leave the screen with it. Without this capability
 * tmux sends line breaks, and xterm.js keeps the rows in its scrollback. The fixed index makes a
 * repeat harmless and leaves the overrides of the user as they are.
 */
const KEEP_SCROLLED_LINES = ['terminal-overrides[900]', 'xterm-256color:indn@'];

/**
 * tmux reads this server option when a client attaches, so run it before each attach. Never chain
 * it with the attach: after an error, tmux skips the rest of a chain.
 */
export async function keepScrolledLines(executor: ProcessExecutor): Promise<void> {
  const result = await executor.run({
    argv: ['tmux', 'set-option', '-s', ...KEEP_SCROLLED_LINES],
    mode: 'pipe',
    timeout: TTY_COMMAND_TIMEOUT_MS,
  });
  if (!result.success) {
    throw new Error(result.timedOut ? 'tmux timed out' : result.stderr || 'tmux failed');
  }
}

export async function destroySession(
  executor: ProcessExecutor,
  target: SessionTarget,
): Promise<void> {
  const result = await executor.run({
    argv: ['tmux', 'kill-session', '-t', `=${target.name}`],
    mode: 'pipe',
  });

  if (!result.success) {
    throw new Error(`Failed to destroy tmux session "${target.name}": ${result.stderr}`);
  }
}

export async function destroyExpectedSession(
  executor: ProcessExecutor,
  target: SessionTarget,
): Promise<ExpectedSessionDestroyResult> {
  let result: ExecutorResult;
  try {
    result = await executor.run({
      argv: ['tmux', 'kill-session', '-t', `=${target.name}`],
      mode: 'pipe',
    });
  } catch (error) {
    return { outcome: 'unknown-error', error: normalizeDestroyError(target, error) };
  }

  if (result.success && !result.timedOut) {
    return { outcome: 'destroyed' };
  }

  if (isAuthoritativeMissingTmuxResponse(result, target)) {
    return { outcome: 'known-absent' };
  }

  const detail = result.timedOut
    ? 'timed out'
    : result.truncated
      ? 'response was truncated'
      : result.stderr.trim() || `exit code ${result.exitCode ?? 'unknown'}`;
  return {
    outcome: 'unknown-error',
    error: new Error(`Failed to destroy tmux session "${target.name}": ${detail}`),
  };
}

export function isAuthoritativeMissingTmuxResponse(
  result: ExecutorResult,
  target: SessionTarget,
): boolean {
  if (
    result.success ||
    result.timedOut ||
    result.truncated ||
    result.exitCode !== 1 ||
    result.stdout !== ''
  )
    return false;

  // A stopped server may leave its socket behind or remove it completely.
  // Accept one exact diagnostic, without swallowing extra output.
  const stderr = result.stderr.replace(/\n$/, '');
  return (
    // The server runs but holds no session at all (`exit-empty off`).
    stderr === 'no current target' ||
    stderr === `can't find session: ${target.name}` ||
    stderr === `can't find session ${target.name}` ||
    /^no server running on \S+$/.test(stderr) ||
    /^error connecting to \/[^\r\n()]*[^\s/()] \(No such file or directory\)$/.test(stderr)
  );
}

function normalizeDestroyError(target: SessionTarget, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(`Failed to destroy tmux session "${target.name}": ${detail}`);
}

export async function listSessions(executor: ProcessExecutor): Promise<SessionTarget[]> {
  const result = await executor.run({
    argv: ['tmux', 'list-sessions', '-F', '#{session_name}'],
    mode: 'pipe',
  });

  if (!result.success) {
    return [];
  }

  return result.stdout
    .trim()
    .split('\n')
    .filter((name) => name.startsWith('devchain_'))
    .map((name) => ({ name }));
}

export async function checkSession(
  executor: ProcessExecutor,
  target: SessionTarget,
  signal?: AbortSignal,
): Promise<SessionPresence> {
  let result: ExecutorResult | undefined;
  try {
    result = await executor.run({
      argv: ['tmux', 'has-session', '-t', `=${target.name}`],
      mode: 'pipe',
      timeout: TTY_COMMAND_TIMEOUT_MS,
      signal,
    });
  } catch {
    // A check that did not run says nothing about the session.
  }

  signal?.throwIfAborted();
  if (!result) return 'unknown';
  if (result.success && result.exitCode === 0 && !result.timedOut && !result.truncated)
    return 'alive';
  return isAuthoritativeMissingTmuxResponse(result, target) ? 'gone' : 'unknown';
}

// A false TTY result authorizes durable retirement and provider cleanup.
export async function ttySessionExists(
  executor: ProcessExecutor,
  target: SessionTarget,
  signal: AbortSignal,
): Promise<boolean> {
  let result: ExecutorResult | undefined;
  try {
    result = await executor.run({
      argv: ['tmux', 'has-session', '-t', `=${target.name}`],
      mode: 'pipe',
      signal,
    });
  } catch {
    // Executor errors can contain private paths. Treat them like a missing reply.
  }

  signal.throwIfAborted();
  if (result?.success && !result.timedOut && !result.truncated && result.exitCode === 0)
    return true;
  if (result && !result.success && isAuthoritativeMissingTmuxResponse(result, target)) return false;
  throw new Error('TTY session check failed');
}

/**
 * Applies tmux window-style and window-active-style to the target session's
 * current window using strict per-window options (no global/server options).
 * Both colors must be strict #RRGGBB hex — rejected before any executor call.
 * The target `=<name>:` uses exact-match session + current window.
 */
export async function applyWindowTheme(
  executor: ProcessExecutor,
  target: SessionTarget,
  foreground: string,
  background: string,
): Promise<void> {
  assertHexColor(foreground, 'foreground');
  assertHexColor(background, 'background');

  const style = `fg=${foreground},bg=${background}`;

  const windowStyleResult = await executor.run({
    argv: ['tmux', 'set-window-option', '-t', `=${target.name}:`, 'window-style', style],
    mode: 'pipe',
  });
  assertTmuxOptionApplied(windowStyleResult, target, 'window-style');

  const activeStyleResult = await executor.run({
    argv: ['tmux', 'set-window-option', '-t', `=${target.name}:`, 'window-active-style', style],
    mode: 'pipe',
  });
  assertTmuxOptionApplied(activeStyleResult, target, 'window-active-style');
}
