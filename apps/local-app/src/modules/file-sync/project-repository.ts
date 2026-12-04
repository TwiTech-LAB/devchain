import { lstat, stat } from 'node:fs/promises';
import { join } from 'node:path';

export type ProjectRepository = 'repository' | 'missing' | 'worktree';

/**
 * A `.git` folder is a repository only when Git can use it: it has HEAD, `objects/` and
 * `refs/`, the same test Git applies (it follows symbolic links inside `.git`). A failed
 * `git init` can leave HEAD without `objects/`; that counts as missing, so the next attempt
 * runs `git init` again, which completes a partial or existing repository without
 * overwriting it. A `.git` file or symbolic link keeps the Git directory elsewhere, like a
 * worktree: DevChain neither creates nor shares it.
 */
export async function projectRepository(
  root: string,
  { allowUnbornHeadLink = false } = {},
): Promise<ProjectRepository> {
  try {
    const directory = join(root, '.git');
    const git = await lstat(directory);
    if (!git.isDirectory()) return 'worktree';
    const head = join(directory, 'HEAD');
    const [, objects, refs] = await Promise.all([
      // A legacy HEAD symlink can point to an unborn branch that has no ref file yet.
      allowUnbornHeadLink ? lstat(head) : stat(head),
      stat(join(directory, 'objects')),
      stat(join(directory, 'refs')),
    ]);
    return objects.isDirectory() && refs.isDirectory() ? 'repository' : 'missing';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}
