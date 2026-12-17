import {
  cp,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { canonicalGitPath, gitLinkTarget } from './worktree-path';
import { createLogger } from '../../common/logging/logger';
import { validatePathWithinRoot } from '../../common/validation/path-validation';
import type { MaterializedTrackCheckouts } from './host-worktrees.dto';
import { optional, projectWorktreesDir, readOnly, type RegistrationIndex } from './track-removal';
import type { WorktreeGitRunner } from './worktree-git-runner';
import { WorktreeError } from './worktrees.errors';
import type { DirtyFile, TrackCheckoutInspection } from './worktrees.types';

const logger = createLogger('TrackLeftover');

type SavedCheckout = Omit<MaterializedTrackCheckouts['warnings'][number], 'trackId' | 'name'> & {
  leftoverPath: string;
};

function hasCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

// The track list shows each `.staged` folder as a saved copy. An export is written
// under this name and gets the listed name only after every file is verified.
const STAGED_PARTIAL = '.staged.partial';

async function destination(path: string): Promise<string> {
  for (let time = Date.now(); ; time++) {
    const target = path + '.leftover-' + time;
    if (
      !(await optional(lstat(target))) &&
      !(await optional(lstat(target + '.staged'))) &&
      !(await optional(lstat(target + STAGED_PARTIAL))) &&
      !(await optional(lstat(target + '.modules')))
    )
      return target;
  }
}

export async function moveModules(source: string, target: string): Promise<void> {
  try {
    await rename(source, target);
  } catch (error) {
    if (!hasCode(error, 'EXDEV')) throw error;
    await cp(source, target, {
      recursive: true,
      force: false,
      errorOnExist: true,
      verbatimSymlinks: true,
    });
    await rm(source, { recursive: true });
  }
}

interface StagedBlob {
  name: string;
  sha: string;
  mode: string;
}

async function fileMatchesBlob(git: WorktreeGitRunner, root: string, file: string, sha: string) {
  const oid = await git.require(root, ['hash-object', '--no-filters', '--', file], readOnly);
  return oid.trim() === sha;
}

async function saveBlob(
  git: WorktreeGitRunner,
  root: string,
  prefix: string,
  { name, sha, mode }: StagedBlob,
): Promise<void> {
  const { absolutePath } = validatePathWithinRoot(prefix, name);
  await mkdir(dirname(absolutePath), { recursive: true });
  // Checkout conversions can replace the staged bytes. Stream the object directly,
  // including symlink targets as regular files, and verify it before unregistering.
  const file = await open(absolutePath, 'wx', mode === '100755' ? 0o700 : 0o600);
  try {
    await git.require(root, ['--no-replace-objects', 'cat-file', 'blob', sha], {
      ...readOnly,
      stdoutFd: file.fd,
    });
  } finally {
    await file.close();
  }
  if (!(await fileMatchesBlob(git, root, absolutePath, sha))) {
    throw new Error('Saved bytes do not match the staged blob.');
  }
}

async function saveIndex(
  git: WorktreeGitRunner,
  root: string,
  source: { dirtyFiles: DirtyFile[] } | RegistrationIndex,
  saved: SavedCheckout,
): Promise<void> {
  const missing = 'admin' in source;
  const changes = new Map<string, string | null>();
  if (missing) {
    for (const path of source.entries.keys()) changes.set(path, null);
  } else {
    for (const file of source.dirtyFiles)
      if (file.status !== '??') changes.set(file.path, file.status);
  }
  if (!changes.size) return;
  const args = missing
    ? ['--no-replace-objects', '--git-dir=' + source.admin, '--work-tree=' + root]
    : [];
  const listing = await git.require(root, [...args, 'ls-files', '-v', '--stage', '-z'], readOnly);
  const deleted = new Set(missing ? changes.keys() : []);
  const gitlinks: Array<{ name: string; stage: string; commit: string }> = [];
  const conflicts = new Set<string>();
  const stages = new Map<string, StagedBlob[]>();
  for (const entry of listing.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    const [tag, mode, sha, stage] = entry.slice(0, tab).split(' ');
    const name = entry.slice(tab + 1);
    const status = changes.get(name);
    if (status === undefined) continue;
    deleted.delete(name);
    if (mode === '160000') {
      if (missing) gitlinks.push({ name, stage, commit: sha });
      continue;
    }
    // A clean filtered working file can differ from its indexed bytes.
    if (
      status &&
      stage === '0' &&
      status[1] === ' ' &&
      tag === 'H' &&
      (await optional(lstat(join(root, name))))?.isFile() &&
      (await fileMatchesBlob(git, root, name, sha))
    )
      continue;
    if (stage !== '0') conflicts.add(name);
    const blobs = stages.get(stage) ?? [];
    blobs.push({ name, sha, mode });
    stages.set(stage, blobs);
  }
  if (!stages.size && !deleted.size && !gitlinks.length) return;
  const target = saved.leftoverPath + '.staged';
  const partial = saved.leftoverPath + STAGED_PARTIAL;
  await mkdir(dirname(target), { recursive: true });
  await mkdir(partial);
  try {
    const roots = new Set(stages.get('0')?.map(({ name }) => name.split('/')[0]));
    // Deletions and submodule references have no blob to export.
    if (deleted.size || gitlinks.length) {
      let name = 'index-changes.json';
      while (roots.has(name)) name = '_' + name;
      await writeFile(
        join(partial, name),
        JSON.stringify({ deleted: [...deleted], gitlinks }, null, 2),
        { flag: 'wx' },
      );
    }
    for (const [stage, blobs] of stages) {
      let dir = 'stage-' + stage;
      while (roots.has(dir)) dir += '-';
      const prefix = stage === '0' ? partial : join(partial, dir);
      for (const blob of blobs) {
        try {
          await saveBlob(git, root, prefix, blob);
        } catch (error) {
          throw new WorktreeError(
            'WORKTREE_SETUP_FAILED',
            'Could not save index contents for ' +
              blob.name +
              '. ' +
              (error instanceof Error ? error.message : String(error)),
          );
        }
      }
    }
    await rename(partial, target);
  } catch (error) {
    await rm(partial, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  saved.stagedPath = target;
  if (conflicts.size)
    saved.reason +=
      ' Saved the index stages for ' +
      [...conflicts].join(', ') +
      ' separately because the merge is unresolved.';
}

export async function saveRegistrationIndex(
  git: WorktreeGitRunner,
  root: string,
  path: string,
  index: RegistrationIndex,
  leftoverPath?: string,
): Promise<{ stagedPath: string; reason: string }> {
  const saved: SavedCheckout = {
    leftoverPath: leftoverPath ?? (await destination(path)),
    reason: '',
  };
  await saveIndex(git, root, index, saved);
  if (!saved.stagedPath) throw new Error('No staged files were saved.');
  return {
    stagedPath: saved.stagedPath,
    reason: 'Saved index files in ' + saved.stagedPath + '.' + saved.reason,
  };
}

export async function detachTrackLinks(
  folder: string,
  worktrees: string,
  kind: 'moved' | 'interrupted' | 'released',
): Promise<string[]> {
  const skipped: string[] = [];

  async function read<T>(path: string, operation: () => Promise<T>): Promise<T | undefined> {
    try {
      return await operation();
    } catch (error) {
      if (hasCode(error, 'ENOENT') || kind === 'released') return;
      if (!hasCode(error, 'EACCES') && !hasCode(error, 'EPERM')) throw error;
      skipped.push(path);
    }
  }

  const registrations = await read(worktrees, () => canonicalGitPath(worktrees));
  if (!registrations) return skipped;

  async function pointsIntoProject(path: string): Promise<boolean> {
    const link = await read(path, () => readFile(path, 'utf8'));
    if (!link?.startsWith('gitdir: ')) return false;
    const target = gitLinkTarget(path, link.slice(8).replace(/[\r\n]+$/, ''));
    const resolved = await read(path, async () => {
      try {
        return await canonicalGitPath(target);
      } catch (error) {
        if (hasCode(error, 'ENOTDIR') || hasCode(error, 'ELOOP')) return;
        throw error;
      }
    });
    return resolved?.startsWith(registrations + sep) ?? false;
  }

  async function removeLink(path: string): Promise<void> {
    try {
      await unlink(path);
    } catch (error) {
      if (!hasCode(error, 'ENOENT') && kind !== 'released') throw error;
    }
  }

  async function walk(dir: string): Promise<void> {
    const entries = await read(dir, () => readdir(dir, { withFileTypes: true }));
    for (const entry of entries ?? []) {
      const child = join(dir, entry.name);
      if (entry.name === '.git') {
        if (dir !== folder && entry.isFile() && (await pointsIntoProject(child)))
          await removeLink(child);
      } else if (entry.isDirectory()) await walk(child);
    }
  }

  if (!(await read(folder, () => lstat(folder)))?.isDirectory()) return skipped;
  const top = join(folder, '.git');
  const linked = (await read(top, () => lstat(top)))?.isFile() && (await pointsIntoProject(top));
  // A restored backup can have just a nested link, even under an independent repository.
  await walk(folder);
  if (linked) await removeLink(top);
  return skipped;
}

// Folders that DevChain puts next to a track checkout: `<path><marker><time><ending>`.
export async function siblingFolders(
  path: string,
  marker: string,
  suffix: RegExp,
): Promise<string[]> {
  const parent = dirname(path);
  const prefix = basename(path) + marker;
  const entries = (await optional(readdir(parent, { withFileTypes: true }))) ?? [];
  return entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        entry.name.startsWith(prefix) &&
        suffix.test(entry.name.slice(prefix.length)),
    )
    .map((entry) => join(parent, entry.name));
}

export async function savedTrackFolders(path: string): Promise<string[]> {
  return (await siblingFolders(path, '.leftover-', /^\d+(?:\.(?:staged|modules))?$/)).sort();
}

export async function finishInterruptedMoves(
  git: WorktreeGitRunner,
  root: string,
  path: string,
  warn: (reason: string) => void = (reason) => logger.warn(reason),
): Promise<void> {
  const folders = (await savedTrackFolders(path)).filter(
    (folder) => !folder.endsWith('.staged') && !folder.endsWith('.modules'),
  );
  if (!folders.length) return;
  const worktrees = await projectWorktreesDir(git, root);
  for (const folder of folders) {
    const skipped = await detachTrackLinks(folder, worktrees, 'interrupted');
    if (skipped.length) warn('Skipped unreadable paths: ' + skipped.join(', ') + '.');
  }
}

export async function saveDetachedHead(
  git: WorktreeGitRunner,
  root: string,
  slug: string,
  head: string,
): Promise<string> {
  const ref = `refs/devchain/recovery/${slug}/${head}`;
  try {
    // A retry can reuse a previous save. Never replace a different or symbolic ref.
    const existing = await git.require(root, [
      'for-each-ref',
      '--format=%(refname) %(objectname)%(symref)',
      ref,
    ]);
    if (existing.trimEnd() !== `${ref} ${head}`)
      await git.require(root, ['update-ref', '--no-deref', ref, head, '']);
    return ref;
  } catch {
    throw new WorktreeError(
      'WORKTREE_SETUP_FAILED',
      `Could not save detached HEAD ${head} at ${ref}. The old checkout registration was kept. Resolve the Git ref error and retry.`,
    );
  }
}

export async function moveTrackAside(
  git: WorktreeGitRunner,
  root: string,
  state: TrackCheckoutInspection,
): Promise<SavedCheckout> {
  const { path, status } = state;
  const leftoverPath = await destination(path);
  const saved: SavedCheckout = {
    leftoverPath,
    reason: `Moved ${status} checkout to ${leftoverPath}.`,
  };
  const worktrees = await projectWorktreesDir(git, root);
  async function disconnect(): Promise<void> {
    const skipped = await detachTrackLinks(leftoverPath, worktrees, 'moved');
    if (skipped.length) saved.reason += ' Skipped unreadable paths: ' + skipped.join(', ') + '.';
  }
  if (!state.registered || status === 'unknown') {
    await rename(path, leftoverPath);
    await disconnect();
    return saved;
  }
  const admin = (await git.require(path, ['rev-parse', '--absolute-git-dir'])).trimEnd();
  const backlink = join(admin, 'gitdir');
  const link = (await readFile(backlink, 'utf8')).trimEnd();
  if (
    (await canonicalGitPath(gitLinkTarget(backlink, link))) !==
    join(await canonicalGitPath(path), '.git')
  )
    throw new WorktreeError(
      'WORKTREE_STATE_UNKNOWN',
      'Checkout registration does not match the track.',
    );
  const modules = join(admin, 'modules');
  let moved = false;
  try {
    await saveIndex(git, path, state, saved);
    if (await optional(lstat(modules))) {
      saved.modulesPath = leftoverPath + '.modules';
      await moveModules(modules, saved.modulesPath);
    }
    try {
      await rename(path, leftoverPath);
      moved = true;
    } catch (error) {
      if (saved.modulesPath) {
        await moveModules(saved.modulesPath, modules);
        delete saved.modulesPath;
      }
      throw error;
    }
    await disconnect();
    if (saved.stagedPath) saved.reason += ' Saved index files in ' + saved.stagedPath + '.';
    if (saved.modulesPath)
      saved.reason += ' Saved submodule repositories in ' + saved.modulesPath + '.';
    return saved;
  } catch (error) {
    const files = [moved ? leftoverPath : path, saved.stagedPath, saved.modulesPath]
      .filter(Boolean)
      .join(', ');
    throw new WorktreeError(
      'WORKTREE_SETUP_FAILED',
      `${error instanceof Error ? error.message : String(error)} Check ${files}.`,
    );
  }
}
