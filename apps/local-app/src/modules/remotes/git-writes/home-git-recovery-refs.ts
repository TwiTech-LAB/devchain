import { copyFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { FileSyncPaths } from '../../file-sync/file-sync-paths';
import type { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import { internalGitEnv } from '../git-coordinator/git-checkpoint';

const HEADS = 'refs/heads/';
const TAGS = 'refs/tags/';
const RECOVERED = 'devchain-recovered/';
const STAGED = 'refs/devchain/staged';
const OBJECT_TYPE = '--batch-check=%(objectname) %(objecttype)';

type StagedRecoverySkip = 'conflicts' | 'unreadable';

/** The file in each Git backup folder that records its recovery state. */
export const RECOVERY_MARKER = 'recovery.json';

/** The folder that holds a project's Git backups, one subfolder for each step-down. */
export function gitBackupRoot(paths: FileSyncPaths, projectId: string): string {
  return join(dirname(paths.syncthingHome()), 'backups', 'git', projectId);
}

type Git = (
  args: string[],
  allowed?: number[],
  extraEnv?: Record<string, string>,
  input?: string,
) => Promise<{ stdout: string; stderr: string; success: boolean }>;

/** Git accepts a C-quoted alternate path, including paths that contain the list separator. */
export function recoveryObjectAlternates(root: string): string {
  return JSON.stringify(join(root, '.git', 'objects'));
}

export interface RecoveryRef {
  source: string;
  destination: string;
  oid: string;
}

/** Compare the saved refs to the mirrored project and give each recovered ref its stable name. */
export async function prepareRecoveryRefs(
  executor: ProcessExecutor,
  options: RecoveryOptions,
  signal?: AbortSignal,
): Promise<{
  refs: RecoveryRef[];
  unrecoveredRefs: string[];
  stagedSkipped?: StagedRecoverySkip;
  unreadable?: true;
}> {
  const { root, backup, pcName, time, createdAt, raw, rawIndex, plan } = options;
  const source = gitAt(executor, backup, signal, {
    GIT_DIR: backup,
    GIT_INDEX_FILE: join(backup, 'index'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: recoveryObjectAlternates(root),
    GIT_NO_LAZY_FETCH: '1',
  });
  const project = gitAt(executor, root, signal, { GIT_NO_LAZY_FETCH: '1' });
  const live = await readRefs(project);
  if (plan) return admitRefs(source, live, plan);
  const prefix = recoveryPrefix(pcName, time);
  const [saved, { stdout: head }, { success: symbolic }] = await Promise.all([
    source(['for-each-ref', '--format=%(refname) %(objectname)'], [128]),
    source(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], [1, 128]),
    source(['symbolic-ref', '--quiet', 'HEAD'], [1, 128]),
  ]);
  const refs: RecoveryRef[] = [];
  const recover = (source: string, destination: string, oid: string) =>
    refs.push({ source, destination, oid });
  const savedRefs = parseRefs(saved.stdout);
  for (const [ref, oid] of savedRefs) {
    if (ref.startsWith(HEADS)) {
      const name = ref.slice(HEADS.length);
      if (!name.startsWith(RECOVERED) && !(await contains(project, oid, live.get(ref))))
        recover(ref, HEADS + prefix + name, oid);
    } else if (ref.startsWith(TAGS)) {
      const name = ref.slice(TAGS.length);
      if (!name.startsWith(RECOVERED) && oid !== live.get(ref))
        recover(ref, TAGS + prefix + name, oid);
    }
  }
  const generated = (source: string, name: string, oid: string) => {
    const preferred = HEADS + prefix + name;
    let destination = preferred;
    for (let suffix = 2; refs.some((ref) => conflicts(ref.destination, destination)); suffix++)
      destination = `${preferred}-${suffix}`;
    recover(source, destination, oid);
  };
  if (head && !symbolic && !(await contains(project, head, 'HEAD')))
    generated('HEAD', 'detached-head', head);
  const stash = savedRefs.get('refs/stash');
  // A rollback can leave the stash commit in the project with no ref that names it, so only a
  // live stash ref at the same commit keeps the saved stash.
  if (stash && live.get('refs/stash') !== stash) generated('refs/stash', 'stash', stash);
  const staged =
    raw || rawIndex || !saved.success
      ? null
      : await buildStaged(source, backup, head, pcName, time, createdAt);
  const stagedSkipped = staged === 'conflicts' || staged === 'unreadable' ? staged : undefined;
  if (staged && !stagedSkipped) generated(STAGED, 'staged', staged);
  const admitted = await admitRefs(source, live, refs);
  return {
    ...admitted,
    ...(stagedSkipped && { stagedSkipped }),
    ...(!saved.success && { unreadable: true }),
  };
}

type RecoveryOptions = {
  root: string;
  backup: string;
  pcName: string;
  time: string;
  createdAt: number;
  raw?: true;
  rawIndex?: true;
  plan?: readonly RecoveryRef[];
};

async function admitRefs(
  backup: Git,
  live: ReadonlyMap<string, string>,
  candidates: readonly RecoveryRef[],
): Promise<{ refs: RecoveryRef[]; unrecoveredRefs: string[]; stagedSkipped?: StagedRecoverySkip }> {
  const refs: RecoveryRef[] = [];
  const unrecoveredRefs: string[] = [];
  if (candidates.length === 0) return { refs, unrecoveredRefs };
  const liveTips = [...new Set(live.values())].map((oid) => `${oid}^{}`);
  const boundaries = (await objectTypes(backup, liveTips))
    .flatMap(([oid, type]) => (type === 'commit' ? [`^${oid}\n`] : []))
    .join('');
  const tips = new Map(await objectTypes(backup, [...new Set(candidates.map(({ oid }) => oid))]));
  for (const ref of candidates) {
    if (live.get(ref.destination) === ref.oid) {
      refs.push(ref);
      continue;
    }
    if (tips.get(ref.oid) === 'missing' || (await missingHistory(backup, ref.oid, boundaries)))
      unrecoveredRefs.push(ref.source);
    else refs.push(ref);
  }
  return {
    refs,
    unrecoveredRefs,
    ...(unrecoveredRefs.includes(STAGED) && { stagedSkipped: 'unreadable' }),
  };
}

async function objectTypes(git: Git, specs: string[]): Promise<[string, string][]> {
  if (!specs.length) return [];
  const { stdout, stderr } = await git(['cat-file', OBJECT_TYPE], [], {}, `${specs.join('\n')}\n`);
  if (stderr) throw new Error(`Git could not inspect recovery objects: ${stderr}`);
  const lines = stdout.split('\n');
  if (lines.length !== specs.length || lines.some((line) => !line.includes(' ')))
    throw new Error('Git returned an incomplete recovery object check');
  return lines.map((line) => {
    const [oid, type] = line.split(' ');
    return [oid, type];
  });
}

async function missingHistory(git: Git, oid: string, boundaries: string): Promise<boolean> {
  const { stdout, stderr } = await git(
    ['rev-list', '--objects', '--quiet', '--missing=print', '--stdin'],
    [],
    {},
    `${oid}\n${boundaries}`,
  );
  if (
    stderr ||
    (stdout && !stdout.split('\n').every((line) => /^\?(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(line)))
  )
    throw new Error(`Git could not traverse recovery objects${stderr ? `: ${stderr}` : ''}`);
  if (!stdout) return false;
  // rev-list also prints an object that it cannot read as missing. The batch check tells a
  // read failure (its diagnostic makes objectTypes throw, so the job retries) from absence.
  const reported = stdout.split('\n').map((line) => line.slice(1));
  if ((await objectTypes(git, reported)).some(([, type]) => type !== 'missing'))
    throw new Error('Git could not confirm the missing recovery objects');
  return true;
}

function recoveryPrefix(pcName: string, time: string): string {
  const pc = pcName
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/\.\./g, '--')
    .replace(/^\./, '-');
  return `${RECOVERED}${pc}-${time}/`;
}

function conflicts(first: string, second: string): boolean {
  return first === second || first.startsWith(`${second}/`) || second.startsWith(`${first}/`);
}

export async function hasRecoveryRefs(
  executor: ProcessExecutor,
  root: string,
  plan: readonly RecoveryRef[],
  signal?: AbortSignal,
): Promise<boolean> {
  const live = await readRefs(gitAt(executor, root, signal));
  return plan.every(({ destination, oid }) => live.get(destination) === oid);
}

export async function listRecoveredRefs(
  executor: ProcessExecutor,
  root: string,
): Promise<string[]> {
  const git = gitAt(executor, root);
  const { stdout } = await git([
    'for-each-ref',
    '--format=%(refname)',
    HEADS + RECOVERED,
    TAGS + RECOVERED,
  ]);
  return stdout ? stdout.split('\n') : [];
}

async function buildStaged(
  git: Git,
  backup: string,
  head: string,
  pcName: string,
  time: string,
  createdAt: number,
): Promise<string | null> {
  const index = join(backup, 'index');
  const size = await stat(index)
    .then(({ size }) => size)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return 0;
      throw error;
    });
  if (!size) return null;
  const unmerged = await git(['ls-files', '--unmerged'], [128]);
  if (!unmerged.success) {
    if (
      /index file (smaller than expected|corrupt)|bad (index )?signature|unknown index entry format/.test(
        unmerged.stderr,
      )
    )
      return 'unreadable';
    throw new Error(`Git could not read the recovery index: ${unmerged.stderr}`);
  }
  if (unmerged.stdout) return 'conflicts';
  let headTree: string | undefined;
  if (head) {
    const { stdout: commit } = await git(['cat-file', 'commit', head]);
    headTree = /^tree ([a-f0-9]{40}|[a-f0-9]{64})\n/.exec(commit)?.[1];
    if (!headTree) return 'unreadable';
    const [[, type]] = await objectTypes(git, [headTree]);
    if (type !== 'tree') return 'unreadable';
  }
  // write-tree writes its cache back to the index. Keep the saved index bytes intact.
  const staging = await mkdtemp(join(tmpdir(), 'devchain-recovery-index-'));
  let tree: string;
  try {
    const copy = join(staging, 'index');
    await copyFile(index, copy);
    tree = (await git(['write-tree', '--missing-ok'], [], { GIT_INDEX_FILE: copy })).stdout;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  if (tree === headTree) return null;
  // The same backup should produce the same commit even if the process died before fetch.
  const date = `@${Math.floor(createdAt / 1000)} +0000`;
  const { stdout: commit } = await git(
    [
      '-c',
      'user.name=DevChain',
      '-c',
      'user.email=devchain@localhost',
      'commit-tree',
      tree,
      '--no-gpg-sign',
      ...(head ? ['-p', head] : []),
      '-m',
      `Staged changes on ${pcName} at ${time}`,
    ],
    [],
    { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  );
  await git(['update-ref', STAGED, commit]);
  return commit;
}

async function readRefs(git: Git): Promise<Map<string, string>> {
  const { stdout } = await git(['for-each-ref', '--format=%(refname) %(objectname)']);
  return parseRefs(stdout);
}

function parseRefs(listing: string): Map<string, string> {
  return new Map(
    listing
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [ref, oid] = line.split(' ');
        return [ref, oid] as const;
      }),
  );
}

async function hasCommit(git: Git, oid: string): Promise<boolean> {
  return (await git(['rev-parse', '--verify', '--quiet', `${oid}^{commit}`], [1])).success;
}

async function contains(git: Git, oid: string, tip: string | undefined): Promise<boolean> {
  if (oid === tip) return true;
  if (!tip || !(await hasCommit(git, oid))) return false;
  if (tip === 'HEAD' && !(await hasCommit(git, tip))) return false;
  return (await git(['merge-base', '--is-ancestor', oid, tip], [1])).success;
}

function gitAt(
  executor: ProcessExecutor,
  cwd: string,
  signal?: AbortSignal,
  env: Record<string, string> = {},
): Git {
  return async (args, allowed = [], extraEnv = {}, input) => {
    const result = await executor.run({
      argv: ['git', '-c', 'gc.auto=0', '-c', 'core.hooksPath=/dev/null', ...args],
      mode: 'pipe',
      cwd,
      env: internalGitEnv({ GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', ...env, ...extraEnv }),
      signal,
      timeout: 60_000,
      ...(input !== undefined && { input }),
    });
    signal?.throwIfAborted();
    if (
      !result.timedOut &&
      !result.truncated &&
      (result.success || (result.exitCode !== null && allowed.includes(result.exitCode)))
    )
      return {
        stdout: result.stdout.trim(),
        stderr: result.stderr.trim(),
        success: result.success,
      };
    throw new Error(`Git recovery could not run ${args[0]} (exit ${result.exitCode})`);
  };
}
