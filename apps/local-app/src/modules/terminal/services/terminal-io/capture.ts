import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { isGuestSessionIdentity } from '../../../../common/guest-session-identity';
import { TTY_COMMAND_TIMEOUT_MS } from './tmux-control-client';
import type { ProcessExecutor } from '../process-executor/process-executor.port';
import {
  tmuxPaneTarget,
  type SessionTarget,
  type PinnedPane,
  type CaptureResult,
  type CursorPosition,
} from './types';

const MAX_OUTPUT_BYTES = 5 * 1024 * 1024;
const MAX_STRICT_OUTPUT_BYTES = 256 * 1024;

export interface CaptureHistoryOptions {
  signal?: AbortSignal;
  /**
   * Join rows that tmux soft-wrapped into one line (`capture-pane -J`). Use it when the
   * capture is replayed into xterm: xterm wraps the line again and marks the rows as wrapped,
   * so a copied selection stays one line. Without it, each wrapped row is a hard line.
   */
  joinWrappedLines?: boolean;
}

export async function captureHistory(
  executor: ProcessExecutor,
  target: SessionTarget | PinnedPane,
  lines: number,
  includeEscapes = true,
  options: CaptureHistoryOptions = {},
): Promise<CaptureResult> {
  const start = `-${Math.max(0, Math.floor(lines))}`;
  const baseArgv = ['tmux', 'capture-pane', '-p', '-S', start, '-t', tmuxPaneTarget(target)];
  if (options.joinWrappedLines) baseArgv.push('-J');
  const preferredArgv = includeEscapes ? [...baseArgv, '-e'] : baseArgv;

  const result = await executor.run({
    argv: preferredArgv,
    mode: 'pipe',
    signal: options.signal,
    outputLimits: { maxBytes: MAX_OUTPUT_BYTES },
  });

  if (result.success) {
    return { ok: !options.signal?.aborted, output: result.stdout ?? '' };
  }

  if (includeEscapes && /unknown option|invalid option/i.test(result.stderr)) {
    const fallback = await executor.run({
      argv: baseArgv,
      mode: 'pipe',
      signal: options.signal,
      outputLimits: { maxBytes: MAX_OUTPUT_BYTES },
    });

    return { ok: fallback.success, output: fallback.stdout ?? '', error: fallback.stderr };
  }

  return { ok: false, output: '', error: result.stderr };
}

export async function captureStrict(
  executor: ProcessExecutor,
  target: SessionTarget | PinnedPane,
  tailLines: number,
): Promise<CaptureResult> {
  const start = `-${Math.max(0, Math.floor(tailLines))}`;

  const result = await executor.run({
    argv: ['tmux', 'capture-pane', '-p', '-S', start, '-t', tmuxPaneTarget(target)],
    mode: 'pipe',
    outputLimits: { maxBytes: MAX_STRICT_OUTPUT_BYTES },
  });

  if (result.success) {
    return { ok: true, output: result.stdout ?? '' };
  }

  return { ok: false, output: '', error: result.stderr };
}

export async function getCursorPosition(
  executor: ProcessExecutor,
  target: SessionTarget,
): Promise<CursorPosition | null> {
  const result = await executor.run({
    argv: ['tmux', 'display-message', '-p', '-t', `=${target.name}:`, '#{cursor_x} #{cursor_y}'],
    mode: 'pipe',
  });

  if (!result.success) return null;

  const parts = (result.stdout ?? '').trim().split(/\s+/);
  if (parts.length >= 2) {
    const x = parseInt(parts[0], 10);
    const y = parseInt(parts[1], 10);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      return { x, y };
    }
  }

  return null;
}

export async function composerSnapshot(
  executor: ProcessExecutor,
  paneId: string,
  signal: AbortSignal,
): Promise<string | null> {
  const result = await executor.run({
    argv: [
      'tmux',
      'display-message',
      '-p',
      '-t',
      paneId,
      '#{pane_id} #{pane_pid} #{cursor_x} #{cursor_y}',
      ';',
      'capture-pane',
      '-p',
      '-t',
      paneId,
    ],
    mode: 'pipe',
    outputLimits: { maxBytes: MAX_STRICT_OUTPUT_BYTES },
    signal,
  });
  if (
    signal.aborted ||
    !result.success ||
    result.timedOut ||
    result.truncated ||
    !result.stdout.startsWith(paneId + ' ')
  )
    return null;
  return createHash('sha256').update(result.stdout).digest('hex');
}

export const GUEST_IDENTITY =
  '#{pid} #{session_id} #{session_created} #{pane_id} #{pane_pid} #{session_name}';

export function parseGuestPane(line: string, target: SessionTarget | PinnedPane) {
  const fields = /^(\d+ \$\d+ \d+) (%\d+) ([1-9]\d*) ([a-zA-Z0-9_.-]+)$/.exec(line);
  if (
    !fields ||
    !isGuestSessionIdentity(fields[1]) ||
    fields[4] !== target.name ||
    ('paneId' in target && fields[2] !== target.paneId)
  )
    return null;
  return { sessionIdentity: fields[1], paneId: fields[2], panePid: fields[3] };
}

export async function getSessionCwd(
  executor: ProcessExecutor,
  target: SessionTarget,
  sessionIdentity: string,
  signal: AbortSignal,
): Promise<string | null> {
  // Use the first pane in the current window as before. Read its directory
  // and identity together so a recycled pane number cannot change projects.
  const started = performance.now();
  const result = await executor.run({
    argv: [
      'tmux',
      'list-panes',
      '-t',
      tmuxPaneTarget(target),
      '-F',
      GUEST_IDENTITY + '\t#{pane_current_path}',
    ],
    mode: 'pipe',
    signal,
    outputLimits: { maxBytes: MAX_STRICT_OUTPUT_BYTES },
  });
  signal.throwIfAborted();
  if (
    !result.success ||
    result.exitCode !== 0 ||
    result.timedOut ||
    result.truncated ||
    performance.now() - started >= TTY_COMMAND_TIMEOUT_MS
  )
    return null;
  let cwd: string | undefined;
  for (const line of result.stdout.replace(/\n$/, '').split('\n')) {
    const split = line.indexOf('\t');
    if (
      split < 0 ||
      parseGuestPane(line.slice(0, split), target)?.sessionIdentity !== sessionIdentity
    )
      return null;
    cwd ??= line.slice(split + 1);
  }
  return cwd && isAbsolute(cwd) && !/[\r\0]/.test(cwd) ? cwd : null;
}
