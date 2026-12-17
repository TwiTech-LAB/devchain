import type { ExecutorResult, ProcessExecutor } from '../process-executor/process-executor.port';
import { waitWithSignal } from '../../../../common/wait-with-signal';
import { tmuxPaneTarget, type PinnedPane, type SessionTarget } from './types';

const READ_TIMEOUT_MS = 2000;

export interface ForegroundFailure {
  readonly kind: 'unavailable';
  readonly step: 'tmux' | 'ps';
  readonly reason:
    | 'cancelled'
    | 'timeout'
    | 'failed_start'
    | 'nonzero_exit'
    | 'failed_read'
    | 'target_changed'
    | 'truncated'
    | 'invalid_pid';
  readonly elapsedMs: number;
  readonly exitCode?: number;
}

export type ForegroundState =
  | {
      readonly kind: 'program' | 'shell';
      readonly panePid: number;
      readonly foregroundGroup: number;
    }
  | ForegroundFailure;

export async function readForegroundState(
  executor: ProcessExecutor,
  target: SessionTarget | PinnedPane,
  signal?: AbortSignal,
  acceptPane?: (pid: number, paneId: string) => boolean,
): Promise<ForegroundState> {
  const readProcessId = async (
    step: ForegroundFailure['step'],
    args: readonly string[],
  ): Promise<number | ForegroundFailure> => {
    const start = performance.now();
    let result: ExecutorResult | undefined;
    let cancelled = false;
    try {
      signal?.throwIfAborted();
      const pending = executor.run({
        argv: [step, ...args],
        mode: 'pipe',
        timeout: READ_TIMEOUT_MS,
        signal,
      });
      result = signal && acceptPane ? await waitWithSignal(pending, signal) : await pending;
    } catch (error) {
      cancelled = error instanceof Error && error.name === 'AbortError';
    }
    const elapsedMs = Math.floor(performance.now() - start);
    const exitCode = result?.exitCode;
    const failure = (reason: ForegroundFailure['reason']): ForegroundFailure => ({
      kind: 'unavailable',
      step,
      reason,
      elapsedMs,
      ...(typeof exitCode === 'number' ? { exitCode } : {}),
    });
    if (signal?.aborted || cancelled) return failure('cancelled');
    if (typeof exitCode === 'number' && exitCode !== 0) return failure('nonzero_exit');
    if (result?.truncated) return failure('truncated');
    if (result?.timedOut) return failure('timeout');
    if (!result || exitCode == null) return failure('failed_start');
    if (!result.success) return failure('failed_read');
    const format = step === 'tmux' && acceptPane ? /^(\d+) (%\d+)$/ : /^(\d+)$/;
    const fields = format.exec(result.stdout.trim());
    const pid = Number(fields?.[1]);
    if (!fields || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff)
      return failure('invalid_pid');
    // A delayed event loop can dispatch the exit callback before the overdue timeout.
    if (elapsedMs >= READ_TIMEOUT_MS) return failure('timeout');
    if (step === 'tmux' && acceptPane && !acceptPane(pid, fields[2]))
      return failure('target_changed');
    return pid;
  };

  const panePid = await readProcessId('tmux', [
    'display-message',
    '-p',
    '-t',
    tmuxPaneTarget(target),
    acceptPane ? '#{pane_pid} #{pane_id}' : '#{pane_pid}',
  ]);
  if (typeof panePid !== 'number') return panePid;
  const foregroundGroup = await readProcessId('ps', ['-o', 'tpgid=', '-p', String(panePid)]);
  if (typeof foregroundGroup !== 'number') return foregroundGroup;
  // Agent panes start with the shell; wrappers can remain in the CLI's foreground group.
  return { kind: foregroundGroup === panePid ? 'shell' : 'program', panePid, foregroundGroup };
}
