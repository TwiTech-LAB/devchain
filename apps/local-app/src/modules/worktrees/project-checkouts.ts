import { lstat, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { optional, workIdentity, type WorktreeRepository } from './track-removal';
import { canonicalGitPath, gitLinkTarget } from './worktree-path';
import type { ProjectCheckoutInspection, ProjectCheckoutIssue } from './worktrees.types';

async function readLink(file: string): Promise<string | undefined> {
  if (!(await optional(lstat(file)))?.isFile()) return;
  return (await readFile(file, 'utf8')).replace(/[\r\n]+$/, '') || undefined;
}

export async function checkoutLink(
  repository: WorktreeRepository | undefined,
  path: string,
  verifiedAdmin: string | undefined,
): Promise<'linked' | 'foreign' | 'broken'> {
  const file = join(path, '.git');
  const link = await readLink(file);
  if (!link?.startsWith('gitdir: ') || !link.slice(8)) return 'broken';
  const admin = await canonicalGitPath(gitLinkTarget(file, link.slice(8)));
  if (!(await optional(lstat(admin)))?.isDirectory()) return 'broken';
  if (dirname(admin) !== repository?.worktrees) {
    return (await readLink(join(admin, 'gitdir'))) ||
      (await optional(lstat(join(admin, 'commondir'))))
      ? 'foreign'
      : 'broken';
  }
  return admin === verifiedAdmin ? 'linked' : 'broken';
}

/** Code-unit order, independent of locale. The discard token hashes lists in this order. */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function projectCheckoutReport(
  checkouts: ProjectCheckoutIssue[],
): ProjectCheckoutInspection {
  checkouts.sort((a, b) => compareText(a.path, b.path));
  const discardable = checkouts.filter(({ state }) => state !== 'blocked');
  return { checkouts, discardToken: workIdentity(discardable) };
}
