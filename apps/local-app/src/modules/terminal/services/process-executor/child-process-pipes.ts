import type { ChildProcess } from 'child_process';

export type PipeStdio = ['pipe' | 'ignore', 'pipe' | number, 'pipe' | 'ignore'];

// On EMFILE Node can return a child with no PID or streams and emit its error on the next tick.
// Keep the guard until spawn succeeds or the failed child reports its error or closes.
export function guardSpawnPipes(child: ChildProcess, stdio: PipeStdio): boolean {
  const cleanup = () => {
    child.off('error', cleanup);
    child.off('spawn', cleanup);
    child.off('close', cleanup);
  };
  child.once('error', cleanup);
  child.once('spawn', cleanup);
  child.once('close', cleanup);

  if (
    (stdio[0] !== 'pipe' || child.stdin) &&
    (stdio[1] !== 'pipe' || child.stdout) &&
    (stdio[2] !== 'pipe' || child.stderr)
  )
    return true;

  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
  if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
  }
  return false;
}
