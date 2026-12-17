import { lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { detachTrackLinks, siblingFolders } from './track-leftover';
import { optional, projectWorktreesDir } from './track-removal';
import type { WorktreeGitRunner } from './worktree-git-runner';

const RELEASED = '.released-';

// Only a missing checkout can use a sibling as evidence of a checked rename.
export async function releasedCheckouts(path: string): Promise<string[]> {
  return siblingFolders(path, RELEASED, /^\d+$/);
}

/** The first free `<path>.released-<time>` name, for the rename that starts a release. */
export async function releasedDestination(path: string): Promise<string> {
  for (let time = Date.now(); ; time++) {
    const target = path + RELEASED + time;
    if (!(await optional(lstat(target)))) return target;
  }
}

export async function unlinkReleasedCheckouts(paths: string[]): Promise<void> {
  for (const path of paths) await rm(join(path, '.git'), { force: true });
}

export async function cleanReleasedCheckouts(
  git: WorktreeGitRunner,
  root: string,
  paths: string[],
): Promise<void> {
  let worktrees: string | undefined;
  for (const path of paths) {
    try {
      await rm(path, { recursive: true, force: true });
    } catch {
      // Root-owned files can prevent deletion. Disconnect any readable links
      // without failing the handoff. The next handoff retries deletion.
      worktrees ??= await projectWorktreesDir(git, root).catch(() => undefined);
      if (worktrees) await detachTrackLinks(path, worktrees, 'released');
    }
  }
}
