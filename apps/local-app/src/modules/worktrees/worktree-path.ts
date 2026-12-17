import { readlink, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { nearestExisting } from '../../common/filesystem/vm-home-path';
import { validatePathWithinRoot } from '../../common/validation/path-validation';

/** Unanchored regex source of a lane name or a track slug. */
export const WORKTREE_NAME_SOURCE = '[a-z0-9-]{1,40}';
const exactWorktreeName = new RegExp(`^${WORKTREE_NAME_SOURCE}$`);
/** Lanes and tracks live under <home>/.devchain/worktrees/<projectId>/<name>. */
export const MANAGED_WORKTREES_DIR = ['.devchain', 'worktrees'] as const;

/** The name of a lane or the slug of a track: the last part of its managed path. */
export function isWorktreeName(name: string): boolean {
  return exactWorktreeName.test(name);
}

function managedRoot(): string {
  return join(homedir(), ...MANAGED_WORKTREES_DIR);
}

export function managedWorktreePath(projectId: string, name: string): string {
  return validatePathWithinRoot(managedRoot(), `${projectId}/${name}`).absolutePath;
}

/** The managed folder that holds a project's lanes and tracks. */
export function managedProjectFolder(projectId: string): string {
  return validatePathWithinRoot(managedRoot(), projectId).absolutePath;
}

export function gitLinkTarget(file: string, value: string): string {
  // Leave '..' intact until the filesystem has resolved any preceding symlink.
  return isAbsolute(value) ? value : dirname(file) + sep + value;
}

// Git records physical paths. Keep resolving aliases after the checkout or
// registration disappears, even when the nearest existing entry is a dangling link.
export async function canonicalGitPath(path: string): Promise<string> {
  const suffix: string[] = [];
  let candidate = path;
  for (let depth = 0; depth < 40; depth++) {
    const ancestor = await nearestExisting(candidate);
    suffix.unshift(candidate.slice(ancestor.length));
    try {
      return join(await realpath(ancestor), ...suffix);
    } catch (error) {
      // The closest existing entry can itself be an alias to the missing directory.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      candidate = gitLinkTarget(ancestor, await readlink(ancestor));
    }
  }
  throw new Error('Too many symbolic links in Git directory path');
}

/** A stale registration can lie below a former directory that is now a file.
 * Only tolerate that on the Git side, after resolving the managed path strictly. */
export async function matchesRegistrationPath(
  path: string,
  canonicalTarget: string,
): Promise<boolean> {
  try {
    return (await canonicalGitPath(path)) === canonicalTarget;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return false;
    throw error;
  }
}
