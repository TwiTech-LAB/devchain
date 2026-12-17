import { spawnSync } from 'child_process';

// A replicated branch ref can arrive before the commit object it names.
export function hasHeadCommit(root: string, expected: string): boolean {
  const result = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], {
    cwd: root,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`git rev-parse in ${root} terminated by ${result.signal}`);
  if (result.status === 1) return false;
  if (result.status !== 0) {
    throw new Error(`git rev-parse in ${root} exited ${result.status}: ${result.stderr.trim()}`);
  }
  return result.stdout.trim() === expected;
}
