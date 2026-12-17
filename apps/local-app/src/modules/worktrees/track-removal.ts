import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { hasGitDirectoryLayout, projectRepository } from '../file-sync/project-repository';
import { canonicalGitPath, gitLinkTarget, matchesRegistrationPath } from './worktree-path';
import { quoteShellArg } from '../terminal/services/terminal-io/quote-shell-arg';
import { parsePorcelain } from './git-output';
import type { WorktreeGitRunner } from './worktree-git-runner';
import { WorktreeError } from './worktrees.errors';
import type { DirtyFile, ProjectCheckoutWork, UnsavedTrackWork } from './worktrees.types';

export const readOnly = { env: { GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' } };
const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export async function optional<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function trackRemovalFiles(files: DirtyFile[], unsaved: UnsavedTrackWork[]): DirtyFile[] {
  if (!unsaved.length) return files;
  const paths = new Map(files.map((file) => [file.path, file]));
  for (const { path } of unsaved) {
    if (!paths.has(path)) paths.set(path, { path, status: ' M' });
  }
  return [...paths.values()];
}

async function hiddenEdits(git: WorktreeGitRunner, root: string, admin: string): Promise<string[]> {
  // A writer can set skip-worktree (S) or assume-unchanged (lowercase)
  // during the env scan. Read the flags and entries together after status.
  const entries = new Map<string, string>();
  const listing = await git.require(root, ['ls-files', '-v', '--stage', '-z'], readOnly);
  for (const record of listing.split('\0')) {
    if (!/^[Sa-z]/.test(record)) continue;
    const tab = record.indexOf('\t');
    const [, mode, sha, stage] = record.slice(0, tab).split(' ');
    if (stage !== '0') continue;
    const name = record.slice(tab + 1);
    if (name.includes('\ufffd')) throw new Error('Unreadable track path');
    if (await optional(lstat(join(root, name)))) entries.set(name, [mode, sha, name].join(','));
  }
  if (!entries.size) return [];

  // Reinsert the same mode and object into a private index. This clears both flags and
  // cached stat data, even when the working file has the same size as its index entry.
  const temp = await mkdtemp(join(tmpdir(), 'devchain-track-index-'));
  const index = join(temp, 'index');
  const options = { env: { ...readOnly.env, GIT_INDEX_FILE: index } };
  const config = [
    '-c',
    'core.sparseCheckout=false',
    '-c',
    'core.ignoreStat=false',
    '-c',
    'core.fsmonitor=false',
  ];
  try {
    await copyFile(join(admin, 'index'), index);
    const records = [...entries.values()];
    for (let i = 0; i < records.length; i += 32) {
      await git.require(
        root,
        [
          ...config,
          'update-index',
          ...records.slice(i, i + 32).flatMap((entry) => ['--cacheinfo', entry]),
        ],
        options,
      );
    }
    const status = await git.require(
      root,
      [
        ...config,
        'status',
        '--porcelain=v1',
        '-z',
        '--no-renames',
        '--untracked-files=all',
        '--ignore-submodules=none',
      ],
      options,
    );
    return parsePorcelain(status)
      .filter((file) => entries.has(file.path) && file.status[1] !== ' ')
      .map((file) => file.path);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export function workIdentity(metadata: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(metadata)).digest('hex');
}

async function submoduleRisk(
  git: WorktreeGitRunner,
  root: string,
  dir: string,
  path: string,
  projectDelete: boolean,
): Promise<{ reason: string; localWork: ProjectCheckoutWork[] } | null> {
  // A deinitialized submodule can still hold the only copy of a commit. Override
  // core.worktree so Git can inspect its refs even if its working folder is gone.
  const read = (...args: string[]) =>
    git.require(
      root,
      ['--no-replace-objects', '--git-dir=' + dir, '--work-tree=' + root, ...args],
      readOnly,
    );
  const shallow =
    (await optional(readFile(join(dir, 'shallow'), 'utf8')))?.trim().split(/\s+/).filter(Boolean) ??
    [];
  if (shallow.some((sha) => !OBJECT_ID.test(sha))) throw new Error('Invalid shallow boundary');
  const remotes = (await read('remote')).split('\n').filter(Boolean).sort();
  // A commit made on a detached HEAD stays needed by a retained parent branch whose gitlink names
  // it, even after the submodule moves on. Its HEAD reflog can be the only local record of it.
  // The stash has its own check. A pruned reflog entry is skipped.
  const visited = projectDelete
    ? [...new Set((await read('rev-list', '--walk-reflogs', 'HEAD')).split('\n').filter(Boolean))]
    : [];
  // A local tag can be the only ref left for a private commit. Only project
  // deletion treats tags as roots to inspect instead of evidence of publication.
  const range = projectDelete
    ? ['--ignore-missing', ...visited, 'HEAD', '--branches', '--tags', '--not', '--remotes']
    : ['--max-count=1', 'HEAD', '--branches', '--not', '--remotes', '--tags', ...shallow];
  const commits = (await read('rev-list', ...range)).split('\n').filter(Boolean);
  const localWork: ProjectCheckoutWork[] = [];
  const reasons: string[] = [];
  const advice: string[] = [];
  const addRisk = (reason: string, ids: string[], tip?: string) => {
    reasons.push(reason);
    if (tip) advice.push(tip);
    if (!projectDelete) return;
    localWork.push({
      path,
      reason: `Submodule ${path} ${reason}.` + (tip ? ' ' + tip : ''),
      identity: workIdentity([reason, remotes, ids]),
    });
  };
  if (!remotes.length) addRisk('has no remote', [], 'Configure a remote.');
  if (projectDelete) {
    // Even a published commit can carry a private tag or annotation.
    const tags = await read('for-each-ref', '--format=%(refname) %(objectname)', 'refs/tags');
    if (tags)
      addRisk(
        'has local tags whose publication cannot be verified',
        tags.split('\n').filter(Boolean).sort(),
      );
  }
  const stash = (await read('for-each-ref', '--format=%(objectname)', 'refs/stash')).trim();
  if (stash) {
    // Older stashes can change while refs/stash still names the same commit.
    const history = projectDelete ? await read('reflog', 'show', '--format=%H', 'refs/stash') : '';
    addRisk('has a stash', [stash, history], 'Save and clear the stash.');
  }
  if (commits.length) addRisk('has unpublished commits', commits.sort());
  if (!reasons.length) return null;
  if (shallow.length) advice.push('Run git fetch --unshallow.');
  advice.push('Push the submodule commits and try again');
  return { reason: `Submodule ${path} ${reasons.join(' and ')}. ${advice.join(' ')}`, localWork };
}

export interface WorktreeRepository {
  commonDir: string;
  worktrees: string;
}

export async function resolveWorktreeRepository(
  git: WorktreeGitRunner,
  root: string,
): Promise<WorktreeRepository | undefined> {
  let directory = await optional(realpath(root));
  if (!directory) return;
  // Avoid starting Git for ordinary non-repository projects. Git itself chooses
  // the repository from the original working directory, just as on checkout creation.
  const options = { allowUnbornHeadLink: true };
  while (
    (await projectRepository(directory, options)) === 'missing' &&
    !(await hasGitDirectoryLayout(directory, options))
  ) {
    const parent = dirname(directory);
    if (parent === directory) return;
    directory = parent;
  }

  try {
    const common = await git.require(
      root,
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      {
        env: { ...readOnly.env, LC_ALL: 'C' },
      },
    );
    const commonDir = await realpath(common.replace(/\r?\n$/, ''));
    return { commonDir, worktrees: await canonicalGitPath(join(commonDir, 'worktrees')) };
  } catch (error) {
    if (
      error instanceof WorktreeError &&
      /^fatal: not a git repository/i.test(String(error.details?.stderr))
    )
      return;
    throw error;
  }
}

export async function projectWorktreesDir(git: WorktreeGitRunner, root: string): Promise<string> {
  const repository = await resolveWorktreeRepository(git, root);
  if (!repository)
    throw new WorktreeError('WORKTREE_GIT_FAILED', 'Cannot locate project repository.', 500);
  return repository.worktrees;
}

// Git may suffix the admin name to avoid a collision. Only its backlink
// identifies the checkout, including when the working directory is gone.
export async function trackRegistrationAdmin(
  git: WorktreeGitRunner,
  root: string,
  path: string,
  repository?: WorktreeRepository,
): Promise<string> {
  const worktrees = repository?.worktrees ?? (await projectWorktreesDir(git, root));
  const target = join(await canonicalGitPath(path), '.git');
  let match: string | undefined;
  for (const entry of await readdir(worktrees, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const admin = join(worktrees, entry.name);
    const file = join(admin, 'gitdir');
    if (!(await optional(lstat(file)))?.isFile()) continue;
    const link = (await readFile(file, 'utf8')).replace(/\r?\n$/, '');
    if (!link || !(await matchesRegistrationPath(gitLinkTarget(file, link), target))) continue;
    if (match) throw new Error('Ambiguous checkout registration');
    match = admin;
  }
  if (!match) throw new Error('Cannot locate the checkout registration');
  return match;
}

export interface RegistrationIndex {
  admin: string;
  entries: Map<string, { identity: string; stages: string[] }>;
}

// A receiving repository may have advanced the branch independently of this checkout.
export async function readRegistrationIndex(
  git: WorktreeGitRunner,
  root: string,
  admin: string,
  kind: 'checkout' | 'submodule' = 'checkout',
): Promise<RegistrationIndex> {
  const entries: RegistrationIndex['entries'] = new Map();
  if (!(await optional(lstat(join(admin, 'index'))))) return { admin, entries };
  const log = await optional(readFile(join(admin, 'logs', 'HEAD'), 'utf8'));
  const last = log?.trimEnd().split('\n').pop();
  const base = last ? last.split(' ')[1] : 'HEAD';
  if (last && !OBJECT_ID.test(base)) throw new Error('Invalid checkout HEAD log');
  const changes = await git.require(
    root,
    [
      '--no-replace-objects',
      '--git-dir=' + admin,
      '--work-tree=' + root,
      'diff-index',
      '--cached',
      '--raw',
      '--no-abbrev',
      '--no-renames',
      '--ignore-submodules=none',
      // A recursive reset can empty a removed submodule's index. Deletions hold no blob.
      ...(kind === 'submodule' ? ['--diff-filter=d'] : []),
      '-z',
      base,
      '--',
    ],
    readOnly,
  );
  if (changes.includes('\ufffd')) throw new Error('Unreadable staged path');
  // Raw records contain both modes and object IDs. An unmerged record has
  // a zero destination ID, so bind every surviving conflict stage as well.
  const records = changes.split('\0');
  if (records.pop() !== '' || records.length % 2 !== 0)
    throw new Error('Incomplete staged changes');
  let conflicts: Awaited<ReturnType<typeof unmergedStages>> | undefined;
  for (let i = 0; i < records.length; i += 2) {
    const header = records[i];
    const path = records[i + 1];
    if (!header.startsWith(':') || !path) throw new Error('Invalid staged change');
    const unmerged = header.endsWith(' U');
    if (unmerged) conflicts ??= await unmergedStages(git, root, admin);
    const versions = conflicts?.get(path) ?? [];
    if (unmerged && !versions.length) throw new Error('Missing conflict stages');
    entries.set(path, {
      identity: workIdentity([header, versions]),
      stages: versions.map(({ stage }) => stage),
    });
  }
  return { admin, entries };
}

export function stagedChanges(index: RegistrationIndex): ProjectCheckoutWork[] {
  return Array.from(index.entries, ([path, { identity }]) => ({
    identity,
    path,
    reason:
      'staged change in the index of the missing checkout: ' +
      path +
      '. Use Restore in Chat to save it.',
  }));
}

async function unmergedStages(git: WorktreeGitRunner, root: string, admin: string) {
  const listing = await git.require(
    root,
    ['--git-dir=' + admin, '--work-tree=' + root, 'ls-files', '--unmerged', '-z'],
    readOnly,
  );
  const stages = new Map<string, Array<{ stage: string; mode: string; oid: string }>>();
  for (const record of listing.split('\0')) {
    if (!record) continue;
    const match = /^(\d+) ([a-f0-9]+) ([123])\t(.+)$/s.exec(record);
    if (!match) throw new Error('Invalid unmerged index entry');
    const [, mode, oid, stage, file] = match;
    const versions = stages.get(file) ?? [];
    versions.push({ stage, mode, oid });
    stages.set(file, versions);
  }
  return stages;
}

function shellPath(path: string): string {
  return /^[a-zA-Z0-9._/+-]+$/.test(path) ? path : quoteShellArg(path);
}

type TrackInventory = {
  issues: UnsavedTrackWork[];
  localWork: ProjectCheckoutWork[];
  checkouts: Map<
    string,
    {
      folder: string;
      prefix: string;
      links: Set<string>;
    }
  >;
};

export async function inspectTrackRepositories(
  git: WorktreeGitRunner,
  root: string,
  { missingAdmin, projectDelete = false }: { missingAdmin?: string; projectDelete?: boolean } = {},
): Promise<TrackInventory> {
  const issues: UnsavedTrackWork[] = [];
  const localWork: ProjectCheckoutWork[] = [];
  const repositories = new Map<string, string>();
  const checkouts: TrackInventory['checkouts'] = new Map();

  async function collectCheckout(folder: string, prefix: string): Promise<void> {
    const dir = await realpath(
      (await git.require(folder, ['rev-parse', '--absolute-git-dir'], readOnly)).replace(
        /\r?\n$/,
        '',
      ),
    );
    if (checkouts.has(dir)) throw new Error('Repeated submodule Git directory');
    const embedded = prefix && dir.startsWith((await realpath(root)) + sep);
    if (embedded) repositories.set(dir, prefix);
    const links = new Set<string>();
    checkouts.set(dir, { folder, prefix, links });
    const listing = await git.require(folder, ['ls-files', '--stage', '-z'], readOnly);
    for (const record of listing.split('\0')) {
      if (!/^160000 [a-f0-9]+ 0\t/.test(record)) continue;
      const name = record.slice(record.indexOf('\t') + 1);
      if (name.includes('\ufffd')) throw new Error('Unreadable track path');
      links.add(name);
    }
    for (const link of links) {
      const child = join(folder, link);
      if (!(await optional(lstat(join(child, '.git'))))) continue;
      await collectCheckout(child, join(prefix, link));
    }
    if (!prefix || embedded) await collectModules(join(dir, 'modules'), prefix);
  }

  // Module names can contain slashes. Stop at each repository and descend only
  // into its own modules directory, never its object store.
  async function collectModules(folder: string, prefix: string): Promise<void> {
    for (const entry of (await optional(readdir(folder, { withFileTypes: true }))) ?? []) {
      if (!entry.isDirectory()) continue;
      const child = join(folder, entry.name);
      const path = checkouts.get(child)?.prefix ?? join(prefix, entry.name);
      if (await optional(lstat(join(child, 'HEAD')))) {
        repositories.set(child, path);
        await collectModules(join(child, 'modules'), path);
      } else {
        if (await optional(lstat(join(child, 'objects'))))
          throw new Error('Missing submodule HEAD');
        await collectModules(child, path);
      }
    }
  }

  try {
    if (missingAdmin) {
      await collectModules(join(missingAdmin, 'modules'), '');
    } else await collectCheckout(root, '');
    for (const [dir, path] of repositories) {
      const risk = await submoduleRisk(git, root, dir, path, projectDelete);
      if (risk) {
        issues.push({ path, reason: risk.reason });
        localWork.push(...risk.localWork);
      }
      if (checkouts.has(dir)) continue;
      const index = await readRegistrationIndex(git, root, dir, 'submodule');
      if (!index.entries.size) continue;
      // The configured core.worktree may no longer exist.
      const show = `GIT_WORK_TREE=. git --git-dir=${shellPath(dir)} show`;
      for (const [file, { identity, stages }] of index.entries) {
        const name = join(path, file);
        const commands = stages.length
          ? stages.map((stage) => `\`${show} :${stage}:${shellPath(file)}\``).join(', ')
          : `\`${show} :${shellPath(file)}\``;
        const issue = {
          path: name,
          reason:
            `Staged change to ${name} in the index of submodule ${path}, which has no working folder. ` +
            'Running git submodule update resets this index. ' +
            (stages.length
              ? `First save each conflict stage separately using ${commands}.`
              : `First save the output of ${commands}.`),
        };
        issues.push(issue);
        if (projectDelete) localWork.push({ ...issue, identity });
      }
    }
    return { issues, localWork, checkouts };
  } catch (error) {
    throw inspectionError(error);
  }
}

export async function inspectTrackFiles(
  git: WorktreeGitRunner,
  { checkouts, issues }: TrackInventory,
  ordinaryStatus?: DirtyFile[],
): Promise<{
  dirtyFiles: DirtyFile[];
  unsavedWork: UnsavedTrackWork[];
  fileChanges: UnsavedTrackWork[];
}> {
  const fileChanges: UnsavedTrackWork[] = [];
  let dirtyFiles: DirtyFile[] = ordinaryStatus ?? [];
  try {
    for (const { folder, prefix, links } of checkouts.values()) {
      // Early inspection keeps the user's ordinary status separate from hidden submodule work.
      if (ordinaryStatus && !prefix && !links.size) continue;
      const status = await git.require(
        folder,
        [
          'status',
          '--porcelain=v1',
          '-z',
          '--no-renames',
          '--ignore-submodules=none',
          '--untracked-files=all',
        ],
        readOnly,
      );
      const files = parsePorcelain(status);
      if (!prefix && !ordinaryStatus) dirtyFiles = files;
      for (const file of files) {
        if (!prefix && !links.has(file.path)) continue;
        const path = join(prefix, file.path);
        fileChanges.push({ path, reason: 'uncommitted submodule changes in ' + path });
      }
    }
    for (const [dir, { folder, prefix }] of checkouts) {
      for (const file of await hiddenEdits(git, folder, dir)) {
        const path = join(prefix, file);
        fileChanges.push({ path, reason: 'hidden tracked change in ' + path });
      }
    }
    return { dirtyFiles, fileChanges, unsavedWork: [...issues, ...fileChanges] };
  } catch (error) {
    throw inspectionError(error);
  }
}

function inspectionError(error: unknown): WorktreeError {
  return new WorktreeError(
    'WORKTREE_STATE_UNKNOWN',
    'Could not verify hidden changes and submodule work.',
    409,
    {
      stderr: error instanceof Error ? error.message : String(error),
    },
  );
}
