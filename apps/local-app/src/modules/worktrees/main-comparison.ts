import { readOnly } from './track-removal';
import { gitFailed, type WorktreeGitRunner } from './worktree-git-runner';

const heads = 'refs/heads/';
const remotes = 'refs/remotes/';
const origin = remotes + 'origin/';

// Also forbid transports on Git versions that ignore GIT_NO_LAZY_FETCH.
export const mainReadOnly = { env: { ...readOnly.env, GIT_ALLOW_PROTOCOL: '' } };

export async function mainComparison(git: WorktreeGitRunner, root: string, branch: string) {
  const current = heads + branch;
  const [tracking, alias] = await Promise.all([
    git.require(
      root,
      ['for-each-ref', '--format=%(upstream)%00%(upstream:remoteref)', current],
      mainReadOnly,
    ),
    git.run(root, ['symbolic-ref', '--quiet', origin + 'HEAD'], mainReadOnly),
  ]);
  if (gitFailed(alias, [0, 1])) return null;
  const defaultRef = alias.stdout.trim();
  const defaultName = defaultRef.startsWith(origin) ? defaultRef.slice(origin.length) : null;
  const [upstream, remoteBranch] = tracking.trim().split('\0');
  if (branch === 'main' || branch === 'master' || branch === defaultName) {
    // for-each-ref also leaves the upstream empty when the fetch refspec
    // excludes the configured merge branch. Only a missing key permits fallback.
    if (!upstream) {
      const merge = await git.run(
        root,
        ['config', '--get', `branch.${branch}.merge`],
        mainReadOnly,
      );
      if (gitFailed(merge, [1])) return null;
    }
    const target = upstream.startsWith(remotes) ? upstream : origin + branch;
    const tips = await branchTips(git, root, [target]);
    return tips.get(target) ?? null;
  }

  // A feature's remote copy tracks publication, not its base. Compare the full
  // source ref so a slash in either the remote or the branch is unambiguous.
  const explicit =
    upstream !== current &&
    remoteBranch !== current &&
    (upstream.startsWith(heads) || upstream.startsWith(remotes));
  const defaults = defaultName
    ? [heads + defaultName, defaultRef]
    : [heads + 'main', heads + 'master'];
  const tips = await branchTips(git, root, explicit ? [upstream, ...defaults] : defaults);
  const parent = explicit && tips.get(upstream);
  if (parent) return parent;
  if (!defaultName && tips.size !== 1) return null;
  return tips.get(defaults[0]) ?? tips.get(defaults[1]) ?? null;
}

async function branchTips(git: WorktreeGitRunner, root: string, candidates: string[]) {
  // for-each-ref also matches descendants. Only accept exact branch refs and
  // pin the selected tip so rev-list never has to resolve a short name.
  const refs = await git.require(
    root,
    ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', ...candidates],
    mainReadOnly,
  );
  const tips = new Map<string, { branch: string; sha: string }>();
  for (const line of refs.trim().split('\n')) {
    const [ref, sha, symbolic] = line.split('\0');
    if (sha && !symbolic && candidates.includes(ref)) {
      tips.set(ref, { branch: ref.replace(/^refs\/(?:heads|remotes)\//, ''), sha });
    }
  }
  return tips;
}
