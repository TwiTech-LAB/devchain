import { Inject, Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { constants } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import {
  inspectTrackRepositories,
  inspectTrackFiles,
  trackRemovalFiles,
  readRegistrationIndex,
  stagedChanges,
  trackRegistrationAdmin,
  resolveWorktreeRepository,
  type WorktreeRepository,
} from './track-removal';
import {
  cleanReleasedCheckouts,
  releasedCheckouts,
  releasedDestination,
  unlinkReleasedCheckouts,
} from './released-checkout';
import {
  finishInterruptedMoves,
  moveTrackAside,
  saveDetachedHead,
  saveRegistrationIndex,
} from './track-leftover';
import { checkoutLink, compareText, projectCheckoutReport } from './project-checkouts';
import {
  canonicalGitPath,
  isWorktreeName,
  managedProjectFolder,
  managedWorktreePath,
  matchesRegistrationPath,
} from './worktree-path';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { addToGitExclude } from '../../common/git-exclude';
import {
  ConflictError,
  NotFoundError,
  ValidationError,
  WorktreeCapReachedError,
} from '../../common/errors/error-types';
import {
  validatePathWithinRoot,
  validateResolvedPathWithinRoot,
} from '../../common/validation/path-validation';
import {
  STORAGE_SERVICE,
  type AgentStorage,
  type EpicStorage,
  type ProjectStorage,
  type TrackStorage,
  type WorktreeStorage,
} from '../storage/interfaces/storage.interface';
import type {
  CreateWorktree,
  Epic,
  Project,
  Track,
  Worktree,
} from '../storage/models/domain.models';
import type { GitFence } from '../remotes/git-coordinator/git-coordinator.dto';
import type { HandoffInspection, MaterializedTrackCheckouts } from './host-worktrees.dto';
import { ProjectWriteGate } from '../storage/write-gate/project-write-gate';
import { TeamsStore } from '../teams/storage/teams.store';
import {
  ProcessExecutor,
  type ExecutorResult,
} from '../terminal/services/process-executor/process-executor.port';
import { quoteShellArg } from '../terminal/services/terminal-io/quote-shell-arg';
import {
  conflictMarkerFiles,
  parseMergeTreeConflicts,
  parsePorcelain,
  parseUnmergedFiles,
} from './git-output';
import { ProjectGitMutex } from './project-git-mutex';
import { mainComparison, mainReadOnly } from './main-comparison';
import { gitFailed, type GitRunOptions, WorktreeGitRunner } from './worktree-git-runner';
import { WorktreeAdmissionService } from './worktree-admission.service';
import {
  assertProjectCheckoutsRemovable,
  projectCheckoutsNotClean,
  assertNoTrackChanges,
  assertNoTrackMerge,
  assertTrackBranch,
  WorktreeError,
  type WorktreeErrorCode,
} from './worktrees.errors';
import { trackCheckoutBranch, worktreeSlug } from './worktrees.types';
import type {
  ConflictPreview,
  CreateLaneOptions,
  CreatedLane,
  CreateTrackCheckoutOptions,
  ProjectCheckoutInspection,
  ProjectCheckoutIssue,
  ProjectCheckoutWork,
  TrackCheckoutInspection,
  MainGitStatus,
  DirtyFile,
  LaneList,
  LaneState,
  RemovedLane,
  CommittedLane,
  MergedLane,
} from './worktrees.types';

const LANE_LIMIT = 5;
const TRACK_SETUP_MARKER = 'devchain-setup-complete';
const IGNORED_PATH_LIMIT = 50;
const MERGE_PATHSPEC_BATCH_SIZE = 32;
// Launch writes these in full. The settings files in DEVCHAIN_TRACK_FILES also hold user entries.
const DEVCHAIN_GENERATED_FILES = [
  '.claude/hooks/devchain-relay.sh',
  '.claude/hooks/devchain-statusline.sh',
];
const DEVCHAIN_TRACK_FILES = [
  '.claude/settings.local.json',
  ...DEVCHAIN_GENERATED_FILES,
  'opencode.json',
];

type RegistrationAction = 'refuse' | 'discard' | 'moved' | 'save';

/** A release refusal names each track, its reason and its folder (TrackReleaseRefusalSchema). */
function trackRefusal(
  code: WorktreeErrorCode,
  tracks: Array<{ name: string; reason: string; path: string }>,
): WorktreeError {
  const message = tracks.map(({ name, reason, path }) => `${name}: ${reason} (${path})`).join('; ');
  return new WorktreeError(code, message, 409, { tracks });
}
type SavedIndex = Awaited<ReturnType<typeof saveRegistrationIndex>>;

type Checkout = Pick<
  Worktree,
  'projectId' | 'name' | 'path' | 'branch' | 'baseBranch' | 'trackId'
> & {
  id: string | null;
};
type CheckoutRegistration = {
  path: string;
  admin: string;
  branch: string | null;
  locked: boolean;
  head?: string;
};
type ProjectCandidate = Pick<Checkout, 'id' | 'projectId' | 'trackId' | 'name' | 'path'> & {
  displayName: string;
  branch: string | null;
};
type WorktreeMutation = 'create' | 'change' | { release: true; connectingRemoteId?: string };
type WorktreeActor = { type: 'agent'; id: string } | { type: 'user' };
type MergeTreePreview =
  | { preview: Exclude<ConflictPreview, { status: 'unavailable' }>; treeOid: string }
  | { preview: Extract<ConflictPreview, { status: 'unavailable' }>; treeOid: null };

@Injectable()
export class WorktreesService {
  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: WorktreeStorage &
      TrackStorage &
      ProjectStorage &
      EpicStorage &
      AgentStorage,
    private readonly teams: TeamsStore,
    private readonly gate: ProjectWriteGate,
    private readonly git: WorktreeGitRunner,
    private readonly executor: ProcessExecutor,
    private readonly mutex: ProjectGitMutex,
    private readonly admission: WorktreeAdmissionService,
  ) {}

  async create(
    projectId: string,
    leadAgentId: string,
    options: CreateLaneOptions = {},
  ): Promise<CreatedLane> {
    return this.mutate(projectId, { type: 'agent', id: leadAgentId }, 'create', async (project) => {
      const epic = options.epicId ? await this.storage.getEpic(options.epicId) : null;
      if (epic && epic.projectId !== projectId) {
        throw new WorktreeError('WORKTREE_INVALID_EPIC', 'Epic must belong to this project.', 400);
      }
      // Only Main agents create lanes, so a lane can link only an epic of Main.
      if (epic && epic.trackId !== null) {
        throw new WorktreeError('WORKTREE_INVALID_EPIC', 'Epic must belong to Main.', 400);
      }
      const rows = await this.storage.listWorktrees(projectId);
      const name = options.name ?? this.defaultName(rows, epic);
      this.assertValidName(name);
      if (rows.some((row) => row.name.toLowerCase() === name.toLowerCase())) {
        throw new WorktreeError('WORKTREE_NAME_EXISTS', 'Lane name already exists.', 409, { name });
      }
      const { baseBranch, baseSha } = await this.resolveBase(project.rootPath, options.baseRef);
      const id = randomUUID();
      const row = await this.reserveCheckout(project, {
        id,
        projectId,
        name,
        path: managedWorktreePath(projectId, name),
        branch: `devchain/${name}-${id.slice(0, 6)}`,
        baseBranch,
        baseSha,
        epicId: epic?.id ?? null,
        createdByType: 'agent',
        createdByAgentId: leadAgentId,
      });
      await this.addCheckout(project.rootPath, row, false, true);
      return { ...row, projectRootPath: project.rootPath };
    });
  }

  async createTrackCheckout(
    projectId: string,
    trackId: string,
    options: CreateTrackCheckoutOptions = {},
  ): Promise<CreatedLane> {
    return this.mutate(projectId, { type: 'user' }, 'create', async (project) => {
      const track = await this.requireTrack(projectId, trackId);
      const existing = await this.findTrackCheckout(track);
      const branch = options.existingBranch ?? trackCheckoutBranch(track.slug, track.id);
      if (existing) assertTrackBranch(existing.branch, branch);
      if (options.existingBranch !== undefined) {
        const ref = `refs/heads/${branch}`;
        await this.git.require(project.rootPath, ['check-ref-format', ref]);
        await this.git.require(project.rootPath, ['show-ref', '--verify', '--', ref]);
      }
      if (!existing) {
        const { baseBranch, baseSha } =
          options.existingBranch &&
          options.baseRef === undefined &&
          track.baseBranch &&
          track.baseSha
            ? track
            : await this.resolveBase(
                project.rootPath,
                options.baseRef ?? (track.baseBranch || undefined),
              );
        const path = managedWorktreePath(projectId, track.slug);
        const registration = await this.findRegistration(project.rootPath, path);
        if (registration) {
          if (
            !options.existingBranch ||
            (await this.pathExists(path)) ||
            (await this.storage.getWorktreeByName(projectId, track.slug))
          ) {
            throw new WorktreeError(
              'WORKTREE_PATH_EXISTS',
              'Worktree path is already registered.',
              409,
              { path },
            );
          }
          assertTrackBranch(registration.branch, branch);
          await finishInterruptedMoves(this.git, project.rootPath, path);
          await this.removeMissingTrackRegistration(project.rootPath, path, branch, 'save');
        }
        const row = await this.reserveCheckout(project, {
          projectId,
          trackId,
          name: track.slug,
          path,
          branch,
          baseBranch,
          baseSha,
          createdByType: 'user',
        });
        await this.addCheckout(project.rootPath, row, options.existingBranch !== undefined, true);
        await this.prepareTrackCheckout(project.rootPath, row);
        return { ...row, projectRootPath: project.rootPath };
      }

      this.assertLanePath(existing);
      if (await this.directoryExists(existing.path)) {
        await this.assertRegisteredTrackBranch(project.rootPath, existing);
      } else {
        const registration = await this.findRegistration(project.rootPath, existing.path);
        const branchExists =
          options.existingBranch !== undefined ||
          (await this.hasLocalBranch(project.rootPath, existing.branch));
        if (registration) {
          assertTrackBranch(registration.branch, existing.branch);
          await finishInterruptedMoves(this.git, project.rootPath, existing.path);
          await this.removeMissingTrackRegistration(
            project.rootPath,
            existing.path,
            existing.branch,
            'save',
          );
        }
        await this.addCheckout(project.rootPath, existing, branchExists, false);
      }
      await this.prepareTrackCheckout(project.rootPath, existing);
      return { ...existing, projectRootPath: project.rootPath };
    });
  }

  async inspectMain(root: string): Promise<MainGitStatus | null> {
    // Main is polled independently of checkout operations. Validate the sample
    // around the reads instead of holding the project mutex during status.
    try {
      if (!(await this.pathExists(join(root, '.git')))) return null;
      // An incomplete .git can make Git discover an enclosing repository.
      const prefix = await this.git.require(root, ['rev-parse', '--show-prefix'], mainReadOnly);
      if (prefix.trim()) return null;
      const { branch, sha } = await this.mainHead(root);
      const [uncommittedFileCount, comparison] = await Promise.all([
        this.dirtyFiles(root, mainReadOnly).then(
          (files) => files.length,
          () => null,
        ),
        branch && sha ? this.mainDivergence(root, branch, sha) : null,
      ]);
      if (uncommittedFileCount === null && !comparison?.counts) return null;
      const end = await this.mainHead(root);
      if (end.branch !== branch || end.sha !== sha) return null;
      return {
        branch,
        comparisonBranch: comparison?.branch ?? null,
        ahead: comparison?.counts?.ahead ?? null,
        behind: comparison?.counts?.behind ?? null,
        uncommittedFileCount,
      };
    } catch {
      return null;
    }
  }

  private async mainDivergence(root: string, branch: string, sha: string) {
    const base = await mainComparison(this.git, root, branch).catch(() => null);
    if (!base) return null;
    const counts = await this.aheadBehind(root, base.sha, sha, mainReadOnly).catch(() => null);
    return { branch: base.branch, counts };
  }

  private async mainHead(root: string) {
    const branch = await this.currentBranch(root, mainReadOnly);
    const head = await this.git.run(
      root,
      ['rev-parse', '--verify', '--quiet', 'HEAD'],
      mainReadOnly,
    );
    if (gitFailed(head, branch ? [0, 1] : [0])) throw new Error('Cannot read HEAD');
    return { branch, sha: head.exitCode === 0 ? head.stdout.trim() : null };
  }

  async inspectTrackCheckout(
    projectId: string,
    trackId: string,
    mode: 'full' | 'review' = 'full',
  ): Promise<TrackCheckoutInspection> {
    const project = await this.storage.getProject(projectId);
    return this.mutex.runExclusive(projectId, async () => {
      const track = await this.requireTrack(projectId, trackId);
      const row = await this.findTrackCheckout(track);
      if (row) this.assertLanePath(row);
      return this.inspectCheckout(
        project.rootPath,
        row ?? {
          path: managedWorktreePath(projectId, track.slug),
          branch: track.branch,
          baseBranch: track.baseBranch,
        },
        mode,
      );
    });
  }

  async planTrackCheckout(projectId: string, slug: string, baseRef?: string) {
    const project = await this.storage.getProject(projectId);
    return this.mutex.runExclusive(projectId, async () => {
      this.gate.assertWritable(projectId);
      this.assertValidName(slug);
      const rows = await this.storage.listWorktrees(projectId);
      if (rows.some((row) => row.name.toLowerCase() === slug.toLowerCase())) {
        throw new WorktreeError('WORKTREE_NAME_EXISTS', 'Worktree name already exists.', 409, {
          name: slug,
        });
      }
      if (rows.length >= LANE_LIMIT) {
        throw new WorktreeError(
          'WORKTREE_LIMIT_REACHED',
          'The project has reached its worktree limit.',
        );
      }
      return this.resolveBase(project.rootPath, baseRef);
    });
  }

  async previewTrackMerge(projectId: string, trackId: string) {
    return this.mutate(projectId, { type: 'user' }, 'change', async (project) => {
      const row = await this.requireTrackCheckout(projectId, trackId);
      await this.assertRegisteredTrackBranch(project.rootPath, row);
      const head = await this.headSha(row.path);
      const { preview } = await this.previewMerge(project.rootPath, head, row.baseBranch);
      return { row, preview };
    });
  }

  async updateTrackFromBase(projectId: string, trackId: string): Promise<{ headSha: string }> {
    return this.mutate(projectId, { type: 'user' }, 'change', async (project) => {
      const row = await this.requireTrackCheckout(projectId, trackId);
      return { headSha: await this.updateCheckoutFromBase(project.rootPath, row) };
    });
  }

  async mergeTrackCheckout(
    projectId: string,
    trackId: string,
    expectedHead: string,
    options: { updateFromBase?: boolean } = {},
  ): Promise<MergedLane> {
    return this.mutate(projectId, { type: 'user' }, 'change', async (project) => {
      const row = await this.requireTrackCheckout(projectId, trackId);
      await this.assertRegisteredTrackBranch(project.rootPath, row);
      return this.landCheckout(project.rootPath, row, expectedHead, options.updateFromBase);
    });
  }

  async removeTrackCheckout(
    projectId: string,
    trackId: string,
    options: { discard?: boolean; retainRecord?: boolean } = {},
  ): Promise<RemovedLane> {
    return this.mutate(projectId, { type: 'user' }, 'change', async (project) => {
      const row = await this.requireTrackCheckout(projectId, trackId);
      return this.removeCheckout(
        project.rootPath,
        row,
        options.discard ?? false,
        options.retainRecord,
      );
    });
  }

  async inspectProjectCheckouts(projectId: string): Promise<ProjectCheckoutInspection> {
    const project = await this.storage.getProject(projectId);
    return this.mutex.runExclusive(
      projectId,
      async () => (await this.readProjectCheckouts(project)).report,
    );
  }

  async removeProjectCheckouts(projectId: string, discardToken?: string): Promise<void> {
    return this.mutate(projectId, { type: 'user' }, 'change', async (project) => {
      const { candidates, report } = await this.readProjectCheckouts(project);
      assertProjectCheckoutsRemovable(report, discardToken);
      const root = project.rootPath;
      for (const { row, snapshot } of candidates) {
        const current = await this.readProjectCheckout(root, row, true);
        if (!isDeepStrictEqual(snapshot, current)) {
          throw projectCheckoutsNotClean((await this.readProjectCheckouts(project)).report);
        }

        const { path } = row;
        const { registration, present, issue } = current;
        if (issue?.state === 'detached') {
          this.assertLanePath(row);
          await rm(path, { recursive: true });
        }
        if (registration) {
          try {
            if (!present || issue?.state === 'detached') {
              await this.removeMissingTrackRegistration(root, path, registration, 'discard');
            } else {
              await this.git.require(root, [
                'worktree',
                'remove',
                '--force',
                '--',
                registration.path,
              ]);
            }
          } catch (error) {
            // An outside writer can lock a checkout even after the last branch read.
            const fresh = await this.readProjectCheckouts(project);
            const remaining = fresh.candidates.find((item) => item.row.path === path);
            if (!isDeepStrictEqual(snapshot, remaining?.snapshot))
              throw projectCheckoutsNotClean(fresh.report);
            throw error;
          }
        }
        if (row.id !== null) await this.storage.deleteWorktree(row.id);
      }
    });
  }

  async removeEmptyProjectWorktreesFolder(projectId: string): Promise<void> {
    try {
      await rmdir(managedProjectFolder(projectId));
    } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? ''))
        throw error;
    }
  }

  private async readProjectCheckouts(project: Project) {
    const { rows, tracks } = await this.checkoutRows(project);
    const candidates: ProjectCandidate[] = rows.map((row) => {
      const track = row.trackId === null ? undefined : tracks.get(row.trackId);
      return {
        ...row,
        displayName: track?.name ?? row.name,
        branch: row.branch || (track ? trackCheckoutBranch(track.slug, track.id) : null),
      };
    });
    const folder = managedProjectFolder(project.id);
    if (await this.directoryExists(folder)) {
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        if (!entry.isDirectory() || !isWorktreeName(entry.name)) continue;
        const path = managedWorktreePath(project.id, entry.name);
        if (rows.some((row) => row.path === path)) continue;
        candidates.push({
          id: null,
          projectId: project.id,
          trackId: null,
          name: entry.name,
          displayName: entry.name,
          path,
          branch: null,
        });
      }
    }

    const inspected = [];
    const issues = [];
    for (const row of candidates) {
      const snapshot = await this.readProjectCheckout(project.rootPath, row);
      inspected.push({ row, snapshot });
      if (snapshot.issue) issues.push(snapshot.issue);
    }
    return { candidates: inspected, report: projectCheckoutReport(issues) };
  }

  private async readProjectCheckout(root: string, row: ProjectCandidate, finalRead = false) {
    const { path } = row;
    let present = false;
    let registration: CheckoutRegistration | undefined;
    let canonicalPath: string | undefined;
    const result = (
      state: ProjectCheckoutIssue['state'] | 'clean' | 'absent',
      reason = '',
      {
        files = [],
        differingEnvFiles = [],
        localWork = [],
      }: Partial<Pick<ProjectCheckoutIssue, 'files' | 'differingEnvFiles' | 'localWork'>> = {},
    ) => {
      const issue: ProjectCheckoutIssue | null =
        state === 'clean' || state === 'absent'
          ? null
          : {
              kind: row.trackId === null ? 'lane' : 'track',
              name: row.displayName,
              path,
              state,
              reason,
              files: files.sort((a, b) => compareText(a.path, b.path)),
              differingEnvFiles: differingEnvFiles.sort(),
              localWork: localWork.sort(
                (a, b) =>
                  compareText(a.path, b.path) ||
                  compareText(a.reason, b.reason) ||
                  compareText(a.identity, b.identity),
              ),
            };
      return { present, canonicalPath, registration, issue };
    };

    try {
      this.assertValidName(row.name);
      this.assertLanePath(row);
      await this.directoryExists(dirname(path));
      present = await this.directoryExists(path);
      canonicalPath = await canonicalGitPath(path);
      const repository = await resolveWorktreeRepository(this.git, root);
      if (repository) registration = await this.findRegistration(root, canonicalPath, repository);
      const link = present
        ? await checkoutLink(repository, canonicalPath, registration?.admin)
        : undefined;
      if (link === 'foreign') return result('blocked', 'belongs to another repository');
      if (registration?.locked) return result('blocked', 'locked checkout');
      if (registration?.branch === null) return result('blocked', 'detached HEAD');
      if (registration && row.branch && registration.branch !== row.branch)
        return result('blocked', 'wrong branch');
      if (!registration)
        return present ? result('detached', 'cannot check folder contents') : result('absent');
      if (!present || link !== 'linked') {
        // A broken .git link can point at a different index. Read the project's registration by path.
        const localWork = await this.registrationWork(root, registration.admin);
        if (
          finalRead &&
          !isDeepStrictEqual(localWork, await this.registrationWork(root, registration.admin))
        )
          return result('blocked', 'checkout registration work changed');
        if (present) return result('detached', 'cannot check folder contents', { localWork });
        return localWork.length
          ? result('work', 'work in missing checkout', { localWork })
          : result('clean');
      }

      await this.assertCheckoutRepository(root, path, repository?.commonDir);
      const { fileChanges, differingEnvFiles, localWork } = await this.readRemovalWork(root, path, {
        projectDelete: true,
      });
      // A stash or commit made during the environment and hidden-file scans
      // can leave ordinary status unchanged. Verify the Git metadata again.
      if (finalRead) {
        const latest = await inspectTrackRepositories(this.git, path, { projectDelete: true });
        if (!isDeepStrictEqual(localWork, latest.localWork))
          return result('blocked', 'submodule work changed');
      }
      const merge = await this.mergeInProgress(path);
      const branch = await this.currentBranch(path);
      if (branch === null) return result('blocked', 'detached HEAD');
      if (branch !== registration.branch) return result('blocked', 'wrong branch');
      // Outside writers can add ordinary files during the hidden-edit and submodule scans.
      const files = trackRemovalFiles(await this.dirtyFiles(path), fileChanges);
      if (!files.length && !differingEnvFiles.length && !localWork.length && !merge)
        return result('clean');
      const reason = merge ? 'unfinished merge' : 'unsaved work';
      return result('work', reason, { files, differingEnvFiles, localWork });
    } catch (error) {
      return result(
        'blocked',
        error instanceof WorktreeError ? error.message : 'cannot verify checkout',
      );
    }
  }

  async releaseTrackCheckouts(
    projectId: string,
    fence?: GitFence,
    connectingRemoteId?: string,
  ): Promise<void> {
    return this.mutate(
      projectId,
      { type: 'user' },
      { release: true, connectingRemoteId },
      async (project) => {
        const { checkouts } = await this.handoffCheckouts(project, true);
        const tracks = [];
        for (const { row, inspection } of checkouts) {
          if (!inspection) continue;
          const { name, reason } = inspection;
          if (reason !== null) tracks.push({ name, reason, path: row.path });
        }
        if (tracks.length) {
          throw trackRefusal('TRACKS_DIRTY', tracks);
        }
        for (const { row, name } of checkouts) {
          if (row.trackId !== null)
            await this.releaseCheckout(project.rootPath, row, name, connectingRemoteId);
        }
      },
      fence,
    );
  }

  private async releaseCheckout(
    root: string,
    row: Checkout,
    name: string,
    connectingRemoteId?: string,
  ): Promise<void> {
    const { path } = row;
    let siblings: string[];
    let destination: string | undefined;
    try {
      const registration = await this.findRegistration(root, path);
      if (registration?.locked) throw new Error('locked checkout');
      if (await this.directoryExists(path)) {
        siblings = [];
        if (!registration) throw new Error('unregistered checkout');
        assertTrackBranch(registration.branch, row.branch);
        await this.assertCheckoutRepository(root, path);
        destination = await releasedDestination(path);
        await this.assertTrackRemovable(root, path, row.branch);
      } else {
        siblings = await releasedCheckouts(path);
        if (!siblings.length && row.id !== null) throw new Error('missing checkout');
        if (!registration && !siblings.length) return;
        if (registration) assertTrackBranch(registration.branch, row.branch);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw trackRefusal('TRACKS_DIRTY', [{ name, reason, path }]);
    }
    try {
      if (destination) {
        await rename(path, destination);
        siblings.push(destination);
      }
      await unlinkReleasedCheckouts(siblings);
      // A checked rename leaves an index that equals its commit, so a resumed release passes.
      await this.removeMissingTrackRegistration(root, path, row.branch, 'refuse');
      if (row.id !== null)
        await this.storage.deleteReleasedTrackWorktree(row.projectId, row.id, connectingRemoteId);
      await cleanReleasedCheckouts(this.git, root, siblings);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const code =
        error instanceof WorktreeError && error.code === 'WORKTREE_DIRTY'
          ? 'TRACKS_DIRTY'
          : 'WORKTREE_RELEASE_FAILED';
      throw trackRefusal(code, [{ name, reason, path }]);
    }
  }

  async materializeTrackCheckouts(
    projectId: string,
    fence?: GitFence,
    recover = false,
  ): Promise<MaterializedTrackCheckouts> {
    return this.mutate(
      projectId,
      { type: 'user' },
      'create',
      async (project) => {
        const result: MaterializedTrackCheckouts = { built: [], warnings: [] };
        for (const track of await this.storage.listTracks(projectId)) {
          if (track.status !== 'active') continue;
          try {
            await this.materializeTrack(project, track, result, recover);
          } catch (error) {
            if (
              !(error instanceof WorktreeError) &&
              !(error instanceof Error && 'errno' in error)
            ) {
              throw error;
            }
            result.warnings.push({ trackId: track.id, name: track.name, reason: error.message });
          }
        }
        return result;
      },
      fence,
    );
  }

  private async materializeTrack(
    project: Project,
    track: Track,
    result: MaterializedTrackCheckouts,
    recover: boolean,
  ): Promise<void> {
    const { projectId, slug, branch, baseBranch, baseSha } = track;
    this.assertValidName(slug);
    const path = managedWorktreePath(projectId, slug);
    const identity = { trackId: track.id, name: track.name };
    const existing = await this.storage.getWorktreeByName(projectId, slug);
    if (existing && existing.trackId !== track.id) {
      throw new WorktreeError('WORKTREE_NAME_EXISTS', 'Another worktree uses this track path.');
    }
    const state = await this.inspectCheckout(
      project.rootPath,
      { path, branch, baseBranch },
      'update',
    );
    const data: CreateWorktree = {
      projectId,
      trackId: track.id,
      name: slug,
      path,
      branch,
      baseBranch,
      baseSha,
      createdByType: 'user',
    };
    const siblings = recover ? await releasedCheckouts(path) : [];
    if (recover) {
      if (state.directoryPresent === false) await unlinkReleasedCheckouts(siblings);
      if (state.status !== 'missing' || state.locked)
        await cleanReleasedCheckouts(this.git, project.rootPath, siblings);
      if (state.status === 'clean' || state.status === 'dirty') {
        if (!existing) await this.recordCheckout(data);
        return;
      }
      if (state.status !== 'missing' || state.locked) {
        result.warnings.push({
          ...identity,
          reason: `Cannot recover ${state.locked ? 'locked' : state.status} checkout at ${path}.`,
        });
        return;
      }
    } else if (state.status === 'clean') {
      let row = existing;
      if (!row || row.path !== path || row.branch !== branch) {
        if (row) await this.storage.deleteWorktree(row.id);
        row = await this.recordCheckout(data);
      }
      await this.prepareTrackCheckout(project.rootPath, row);
      return;
    }
    let warning: MaterializedTrackCheckouts['warnings'][number] | undefined;
    if (!recover) {
      const recoveryRef = state.detachedHead
        ? await saveDetachedHead(this.git, project.rootPath, slug, state.detachedHead)
        : undefined;
      const moved =
        state.directoryPresent !== false && (await this.pathExists(path))
          ? await moveTrackAside(this.git, project.rootPath, state)
          : undefined;
      if (moved || recoveryRef) {
        const reason = [moved?.reason, recoveryRef && `Saved detached HEAD at ${recoveryRef}.`]
          .filter(Boolean)
          .join(' ');
        warning = { ...identity, ...moved, recoveryRef, reason };
        result.warnings.push(warning);
      }
    }
    const warn = (reason: string) => {
      if (
        !result.warnings.some((item) => item.trackId === track.id && item.reason.includes(reason))
      ) {
        result.warnings.push({ ...identity, reason });
      }
    };
    // Disconnect a previous interrupted move before exporting its still-live index.
    if (state.registered && state.directoryPresent === false)
      await finishInterruptedMoves(this.git, project.rootPath, path, warn);
    // A readable checkout already exported its staged versions before the rename.
    const saved = await this.removeMissingTrackRegistration(
      project.rootPath,
      path,
      recover ? branch : { savedDetachedHead: state.detachedHead },
      warning?.leftoverPath && state.registered && state.status !== 'unknown' ? 'moved' : 'save',
      warning?.leftoverPath,
    );
    if (saved) {
      if (warning) {
        warning.stagedPath = saved.stagedPath;
        warning.reason += ' ' + saved.reason;
      } else result.warnings.push({ ...identity, ...saved });
    }
    if (existing) await this.storage.deleteWorktree(existing.id);
    await cleanReleasedCheckouts(this.git, project.rootPath, siblings);
    if (!(await this.hasLocalBranch(project.rootPath, branch))) {
      result.warnings.push({ ...identity, reason: `Track branch ${branch} is missing.` });
      return;
    }
    const row = await this.reserveCheckout(project, data);
    await this.addCheckout(project.rootPath, row, true, true, warn);
    await this.prepareTrackCheckout(project.rootPath, row);
    result.built.push({ ...identity, path, branch });
  }

  private async checkoutRows(project: Project) {
    const rows: Checkout[] = [...(await this.storage.listWorktrees(project.id))];
    const tracks = new Map(
      (await this.storage.listTracks(project.id)).map((track) => [track.id, track]),
    );
    // Git registrations and folders can outlive their machine-local database rows.
    for (const track of tracks.values()) {
      if (rows.some((row) => row.trackId === track.id)) continue;
      this.assertValidName(track.slug);
      const path = managedWorktreePath(project.id, track.slug);
      // A plain lane occupying the same location must never be released as a track.
      if (rows.some((row) => row.path === path && row.trackId === null)) continue;
      rows.push({
        id: null,
        projectId: project.id,
        trackId: track.id,
        name: track.slug,
        path,
        branch: track.branch,
        baseBranch: track.baseBranch,
      });
    }
    return { rows, tracks };
  }

  private async handoffCheckouts(project: Project, releasing = false) {
    const { rows, tracks } = await this.checkoutRows(project);
    const checkouts = [];
    for (const row of rows) {
      if (row.trackId === null) {
        checkouts.push({ row, name: row.name, inspection: null });
        continue;
      }
      const track = tracks.get(row.trackId);
      const inspection = await this.inspectForHandoff(project.rootPath, row, track, releasing);
      if (inspection || releasing)
        checkouts.push({ row, name: track?.name ?? row.name, inspection });
    }
    return {
      checkouts,
      hasTracks: tracks.size > 0,
      hasActiveTracks: [...tracks.values()].some((track) => track.status === 'active'),
    };
  }

  private async inspectForHandoff(
    root: string,
    row: Checkout,
    track: Track | undefined,
    releasing: boolean,
  ): Promise<HandoffInspection | null> {
    const name = track?.name ?? row.name;
    try {
      this.assertLanePath(row);
      if (track && row.name === track.slug && row.branch === track.branch) {
        this.assertValidName(track.slug);
        const state = await this.inspectCheckout(root, row);
        const { status } = state;
        if (releasing && state.directoryPresent)
          await cleanReleasedCheckouts(this.git, root, await releasedCheckouts(row.path));
        if (state.locked) return { name, status, reason: 'locked checkout' };
        if (status === 'missing') {
          if (
            !state.unsavedWork.length &&
            (row.id === null || (await releasedCheckouts(row.path)).length)
          )
            return null;
          return {
            name,
            status: 'missing',
            reason: ['missing checkout', ...state.unsavedWork.map((work) => work.reason)].join(
              ', ',
            ),
          };
        }
        switch (status) {
          case 'clean':
          case 'dirty': {
            const reasons = state.unsavedWork.map((work) => work.reason);
            if (state.dirtyFiles.length) reasons.push('uncommitted files');
            if (state.mergeInProgress) reasons.push('unfinished merge');
            if (state.differingEnvFiles.length)
              reasons.push('differing .env files: ' + state.differingEnvFiles.join(', '));
            return { name, status, reason: reasons.join(', ') || null };
          }
          case 'wrong_branch':
            return { name, status, reason: 'wrong branch or detached HEAD' };
          case 'unregistered':
            return { name, status, reason: 'unregistered checkout' };
        }
      }
    } catch {
      // A broken row or inaccessible track must remain visible to the handoff guard.
    }
    return { name, status: 'unknown', reason: 'unknown checkout state' };
  }

  async listOnHost(projectId: string) {
    const project = await this.storage.getProject(projectId);
    return this.mutex.runExclusive(projectId, async () => {
      const lanes = [];
      const { checkouts, hasTracks, hasActiveTracks } = await this.handoffCheckouts(project);
      for (const { row, inspection } of checkouts) {
        const { name, path, branch, trackId } = row;
        if (inspection) {
          const dirty = inspection.reason !== null;
          lanes.push({ name, path, branch, trackId, dirty, inspection });
          continue;
        }
        // A failed Git/path inspection must not hide a tracked lane from handoff guards.
        let dirty = true;
        try {
          this.assertLanePath(row);
          dirty =
            (await this.directoryExists(row.path)) && (await this.dirtyFiles(row.path)).length > 0;
        } catch {
          // Unknown working-tree state is conservatively dirty; the lane is still present.
        }
        lanes.push({ name, path, branch, trackId, dirty, inspection: null });
      }
      return { lanes, ...(hasTracks && { hasTracks, hasActiveTracks }) };
    });
  }

  async list(projectId: string, leadAgentId: string, name?: string): Promise<LaneList> {
    const project = await this.authorize(projectId, { type: 'agent', id: leadAgentId });
    return this.mutex.runExclusive(projectId, async () => {
      this.gate.assertWritable(projectId);
      const rows =
        name === undefined
          ? await this.storage.listWorktrees(projectId)
          : [await this.requireLane(projectId, name)];
      const lanes: LaneState[] = [];
      for (const row of rows) lanes.push(await this.readLane(project.rootPath, row));
      const result: LaneList = {
        projectRootPath: project.rootPath,
        lanes,
        rootDirtyFiles: await this.dirtyFiles(project.rootPath),
      };
      if (name !== undefined && lanes[0].trackId === null) {
        result.preview = await this.preview(project.rootPath, lanes[0]);
      }
      return result;
    });
  }

  async remove(projectId: string, leadAgentId: string, name: string): Promise<RemovedLane> {
    return this.mutate(projectId, { type: 'agent', id: leadAgentId }, 'change', async (project) => {
      const row = await this.requireMutableLane(projectId, name);
      return this.removeCheckout(project.rootPath, row, false);
    });
  }

  async commit(
    projectId: string,
    leadAgentId: string,
    name: string,
    message: string,
  ): Promise<CommittedLane> {
    return this.mutate(projectId, { type: 'agent', id: leadAgentId }, 'change', async () => {
      const row = await this.requireMutableLane(projectId, name);
      await this.requireLaneDirectory(row);
      const unmerged = await this.unmergedFiles(row.path);
      if (unmerged.length > 0) {
        throw new WorktreeError('UNMERGED_PATHS', 'Lane has unresolved merge paths.', 409, {
          files: unmerged,
        });
      }
      const gitDir = await this.gitDirectory(row.path);
      const hasChanges = await this.checkCommitIndex(row.path, gitDir);
      if (!hasChanges && !(await this.pathExists(join(gitDir, 'MERGE_HEAD')))) {
        throw new WorktreeError('NOTHING_TO_COMMIT', 'Lane has nothing to commit.');
      }
      const staged = await this.git.run(row.path, ['add', '-A']);
      this.assertCommitSucceeded(staged);
      const committed = await this.git.run(row.path, ['commit', '-m', message]);
      this.assertCommitSucceeded(committed);
      const sha = await this.headSha(row.path);
      const files = (
        await this.git.require(row.path, [
          'diff-tree',
          '--no-commit-id',
          '--name-only',
          '-r',
          '-z',
          `${sha}^1`,
          sha,
        ])
      )
        .split('\0')
        .filter(Boolean);
      return { sha, files };
    });
  }

  async merge(
    projectId: string,
    leadAgentId: string,
    name: string,
    expectedHead: string,
  ): Promise<MergedLane> {
    return this.mutate(projectId, { type: 'agent', id: leadAgentId }, 'change', async (project) => {
      const row = await this.requireMutableLane(projectId, name);
      return this.landCheckout(project.rootPath, row, expectedHead);
    });
  }

  private async landCheckout(
    root: string,
    row: Worktree,
    expectedHead: string,
    updateFromBase = false,
  ): Promise<MergedLane> {
    await this.requireLaneDirectory(row);
    if (updateFromBase) assertNoTrackMerge(await this.mergeInProgress(row.path));
    await this.assertClean(row.path);
    const unmerged = await this.unmergedFiles(row.path);
    if ((await this.mergeInProgress(row.path)) || unmerged.length > 0) {
      throw new WorktreeError(
        'MERGE_IN_PROGRESS',
        'Finish the lane merge before landing it.',
        409,
        { files: unmerged },
      );
    }
    const head = await this.headSha(row.path);
    this.assertExpectedHead(head, expectedHead);
    await this.assertBaseCheckedOut(root, row.baseBranch);
    const oldSha = await this.headSha(root);
    if (updateFromBase && (await this.isAncestor(root, expectedHead, oldSha))) {
      // The track holds nothing that the base lacks. A track that is strictly behind takes the
      // base advance. Equal heads change nothing, so a repeated merge stays idempotent.
      if (expectedHead !== oldSha) await this.updateCheckoutFromBase(root, row, expectedHead);
      return { baseBranch: row.baseBranch, oldSha, newSha: oldSha };
    }
    let headToLand = expectedHead;
    if (!(await this.isAncestor(root, oldSha, expectedHead))) {
      if (updateFromBase) {
        headToLand = await this.updateCheckoutFromBase(root, row, expectedHead);
        await this.assertBaseCheckedOut(root, row.baseBranch);
      } else {
        const state = await this.readLane(root, row);
        const preview = await this.preview(root, state);
        const recovery =
          row.trackId !== null
            ? 'Update the track from its base and retry with the new head.'
            : `Ask the lane's agent to run git -C ${quoteShellArg(row.path)} merge ${quoteShellArg(row.baseBranch)}, resolve any conflicts, and run the tests. Then commit with devchain_worktrees_commit and merge with the new head.`;
        throw new WorktreeError('BEHIND', recovery, 409, {
          ahead: state.ahead,
          behind: state.behind,
          preview,
          recovery,
        });
      }
    }
    // merge.autostash would stash an overlapping root edit and reapply it as a root conflict.
    await this.assertNoUntrackedOverwrite(root, headToLand);
    const merged = await this.git.run(root, ['merge', '--ff-only', '--no-autostash', headToLand]);
    if (gitFailed(merged)) {
      throw new WorktreeError('ROOT_REFUSED', 'Root refused the fast-forward.', 409, {
        stderr: merged.stderr,
        exitCode: merged.exitCode,
      });
    }
    const newSha = await this.headSha(root);
    return { baseBranch: row.baseBranch, oldSha, newSha };
  }

  private async assertNoUntrackedOverwrite(
    destination: string,
    incomingTree: string,
  ): Promise<void> {
    // Merge changes the whole working tree even if the project starts in a subdirectory.
    const root = (await this.git.require(destination, ['rev-parse', '--show-toplevel'])).replace(
      /\r?\n$/,
      '',
    );
    const changes = await this.git.require(root, [
      'diff',
      '--raw',
      '--no-abbrev',
      '--no-renames',
      '--diff-filter=A',
      '-z',
      'HEAD',
      incomingTree,
      '--',
    ]);
    if (!changes) return;

    const ignoreCase =
      (
        await this.git.require(root, [
          'config',
          '--type=bool',
          '--default=false',
          '--get',
          'core.ignorecase',
        ])
      ).trim() === 'true';
    const pathKey = (path: string) => (ignoreCase ? path.toLowerCase() : path);
    const pathspecPrefix = ignoreCase ? ':(icase,literal)' : ':(literal)';
    const records = changes.split('\0');
    const addedPaths: string[] = [];
    const additions = new Map<string, { mode: string; oid: string } | null>();
    const parentPaths = new Set<string>();
    for (let i = 0; i < records.length - 1; i += 2) {
      const [, mode, , oid] = records[i].split(' ');
      const path = records[i + 1];
      const key = pathKey(path);
      additions.set(key, additions.has(key) ? null : { mode, oid });
      addedPaths.push(path);
      // Git can replace an ignored file with a directory to reach a new path.
      for (let slash = path.lastIndexOf('/'); slash > 0; slash = path.lastIndexOf('/', slash - 1)) {
        const parent = path.slice(0, slash);
        if (parentPaths.has(parent)) break;
        parentPaths.add(parent);
      }
    }

    // Git output arrives decoded as UTF-8. A name that is not valid UTF-8 loses its bytes there,
    // so Git would find no local file for it. The check cannot protect such a path: refuse.
    const undecodable = addedPaths.filter((path) => path.includes('\uFFFD')).sort();
    if (undecodable.length > 0) {
      const recovery =
        'Rename the listed files to UTF-8 names in the branch that adds them. Then merge again.';
      throw new WorktreeError(
        'WORKTREE_UNTRACKED_OVERWRITE',
        `The merge adds file names that are not valid UTF-8. DevChain cannot check them for local files that the merge would overwrite. ${recovery}`,
        409,
        { path: root, files: undecodable, devchainFiles: [], recovery },
      );
    }

    const untracked = new Set<string>();
    const parentKeys = new Set([...parentPaths].map(pathKey));
    for (const [paths, parentsOnly] of [
      [addedPaths, false],
      [[...parentPaths], true],
    ] as const) {
      for (let start = 0; start < paths.length; start += MERGE_PATHSPEC_BATCH_SIZE) {
        const batch = paths.slice(start, start + MERGE_PATHSPEC_BATCH_SIZE);
        const output = await this.git.require(root, [
          'ls-files',
          '--others',
          '-z',
          ...(parentsOnly ? ['--directory'] : []),
          '--',
          ...batch.map((path) => `${pathspecPrefix}${path}`),
        ]);
        for (const path of output.split('\0')) {
          if (path && (!parentsOnly || parentKeys.has(pathKey(path)))) untracked.add(path);
        }
      }
    }

    const files: string[] = [];
    for (const path of untracked) {
      const entry = additions.get(pathKey(path));
      if (!entry || !(await this.matchesIncomingFile(root, path, entry))) files.push(path);
    }
    if (files.length === 0) return;

    files.sort();
    // Only a file that launch writes in full is safe to delete. A settings file can hold the
    // user's own entries, so it gets the same guidance as any other local file.
    const devchainFiles = files.filter((path) => DEVCHAIN_GENERATED_FILES.includes(pathKey(path)));
    const nextAction =
      'Move the listed files out of this folder to keep their content. Then merge again, and copy your local settings back into the merged files.';
    const generated =
      devchainFiles.length > 0
        ? ' DevChain writes the marked files in full at each agent launch. You can delete them.'
        : '';
    const recovery = `${nextAction}${generated}`;
    throw new WorktreeError(
      'WORKTREE_UNTRACKED_OVERWRITE',
      `The merge would overwrite untracked files. ${recovery}`,
      409,
      { path: root, files, devchainFiles, recovery },
    );
  }

  private async matchesIncomingFile(
    destination: string,
    path: string,
    entry: { mode: string; oid: string },
  ): Promise<boolean> {
    const localPath = join(destination, path);
    const stat = await lstat(localPath);
    if (stat.isFile() && entry.mode.startsWith('100')) {
      const oid = await this.git.require(destination, ['hash-object', '--no-filters', '--', path]);
      return oid.trim() === entry.oid;
    }
    if (stat.isSymbolicLink() && entry.mode === '120000') {
      // Git stores the target path as a blob. hash-object on the link would follow it.
      const target = await readlink(localPath, { encoding: 'buffer' });
      const oid = createHash(entry.oid.length === 64 ? 'sha256' : 'sha1')
        .update(`blob ${target.length}\0`)
        .update(target)
        .digest('hex');
      return oid === entry.oid;
    }
    return false;
  }

  private assertExpectedHead(currentHead: string, expectedHead: string): void {
    if (currentHead !== expectedHead) {
      throw new WorktreeError('HEAD_MISMATCH', 'Lane head differs from the reviewed commit.', 409, {
        currentHead,
        expectedHead,
      });
    }
  }

  private async assertBaseCheckedOut(root: string, baseBranch: string): Promise<void> {
    const rootBranch = await this.currentBranch(root);
    if (rootBranch !== baseBranch) {
      throw new WorktreeError(
        'TARGET_NOT_CHECKED_OUT',
        'The base branch must be checked out in the project root.',
        409,
        { baseBranch, rootBranch },
      );
    }
  }

  private async isAncestor(root: string, ancestor: string, descendant: string): Promise<boolean> {
    const result = await this.git.run(root, ['merge-base', '--is-ancestor', ancestor, descendant]);
    if (gitFailed(result, [0, 1])) {
      throw new WorktreeError('WORKTREE_GIT_FAILED', 'Cannot check worktree ancestry.', 500, {
        stderr: result.stderr,
      });
    }
    return result.exitCode === 0;
  }

  // Admission order: the freeze check precedes authorization; one coordinator permit then covers
  // the whole operation, and ownership is checked under the Git lock taken inside it.
  private async mutate<T>(
    projectId: string,
    actor: WorktreeActor,
    admission: WorktreeMutation,
    work: (project: Project) => Promise<T>,
    fence?: GitFence,
  ): Promise<T> {
    this.admission.assertUnfrozen(projectId);
    const project = await this.authorize(projectId, actor, admission);
    return this.admission.withPermit(
      projectId,
      () =>
        this.mutex.runExclusive(projectId, async () => {
          this.assertWriteAdmission(projectId, admission);
          await this.admission.assertOwned(projectId, admission === 'create');
          return work(project);
        }),
      fence,
    );
  }

  private async requireLaneDirectory(row: Worktree): Promise<void> {
    this.assertLanePath(row);
    if (!(await this.directoryExists(row.path))) {
      throw new WorktreeError('WORKTREE_NOT_FOUND', 'Lane directory is missing.', 404, {
        path: row.path,
      });
    }
  }

  private async unmergedFiles(path: string): Promise<string[]> {
    return parseUnmergedFiles(await this.git.require(path, ['ls-files', '-u', '-z']));
  }

  private assertCommitSucceeded(result: ExecutorResult): void {
    if (gitFailed(result)) {
      throw new WorktreeError('COMMIT_FAILED', 'Lane commit failed.', 500, {
        stderr: result.stderr,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        truncated: result.truncated,
      });
    }
  }

  private async checkCommitIndex(path: string, gitDir: string): Promise<boolean> {
    const folder = await mkdtemp(join(tmpdir(), 'devchain-worktree-index-'));
    const index = join(folder, 'index');
    const options = { env: { GIT_INDEX_FILE: index, LC_ALL: 'C' } };
    try {
      // A reset would remove MERGE_HEAD; stage only into the copied index.
      await copyFile(join(gitDir, 'index'), index);
      await this.git.require(path, ['add', '-A'], options);
      const files = (
        await this.git.require(path, ['diff', '--cached', '--name-only', '-z'], options)
      )
        .split('\0')
        .filter(Boolean);
      const check = await this.git.run(
        path,
        ['diff', '--cached', '--check', '--no-color', '--no-ext-diff'],
        options,
      );
      if (gitFailed(check, [0, 2])) {
        throw new WorktreeError('WORKTREE_GIT_FAILED', 'Cannot check the lane index.', 500, {
          stderr: check.stderr,
        });
      }
      const markers = conflictMarkerFiles(check.stdout, files);
      if (markers.length > 0) {
        throw new WorktreeError('CONFLICT_MARKERS', 'Lane has leftover conflict markers.', 409, {
          files: markers,
        });
      }
      return files.length > 0;
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }

  private assertWriteAdmission(projectId: string, admission: WorktreeMutation): void {
    if (typeof admission === 'object')
      this.gate.assertTrackReleaseAllowed(projectId, admission.connectingRemoteId);
    else this.gate.assertWritable(projectId);
  }

  private async authorize(
    projectId: string,
    actor: WorktreeActor,
    admission: WorktreeMutation = 'change',
  ): Promise<Project> {
    // Admission precedes Git and filesystem effects.
    this.assertWriteAdmission(projectId, admission);
    if (actor.type === 'user') return this.storage.getProject(projectId);
    const ledTeams = await this.teams.getTeamLeadTeams(actor.id);
    if (!ledTeams.some((team) => team.projectId === projectId && team.trackId == null)) {
      throw new WorktreeError(
        'FORBIDDEN_NOT_TEAM_LEAD',
        'You do not lead any teams in this project.',
        403,
      );
    }
    return this.storage.getProject(projectId);
  }

  private assertValidName(name: string): void {
    if (!isWorktreeName(name)) {
      throw new WorktreeError(
        'WORKTREE_INVALID_NAME',
        'Worktree name must be a lowercase slug of at most 40 characters.',
        400,
      );
    }
  }

  private async reserveCheckout(project: Project, data: CreateWorktree): Promise<Worktree> {
    await this.git.require(project.rootPath, ['check-ref-format', '--branch', data.branch]);
    if (await this.pathExists(data.path)) {
      throw new WorktreeError('WORKTREE_PATH_EXISTS', 'Worktree path already exists.', 409, {
        path: data.path,
      });
    }
    return this.recordCheckout(data);
  }

  private async recordCheckout(data: CreateWorktree): Promise<Worktree> {
    try {
      return await this.storage.createWorktreeAtomicCapped(data, LANE_LIMIT);
    } catch (error) {
      if (error instanceof WorktreeCapReachedError) {
        throw new WorktreeError(
          'WORKTREE_LIMIT_REACHED',
          'Project has reached its limit of five worktrees.',
          409,
          error.details,
        );
      }
      if (error instanceof ConflictError) {
        throw new WorktreeError('WORKTREE_NAME_EXISTS', 'Worktree name already exists.', 409, {
          name: data.name,
        });
      }
      throw error;
    }
  }

  private async addCheckout(
    root: string,
    row: Worktree,
    existingBranch: boolean,
    newReservation: boolean,
    warn?: (reason: string) => void,
  ): Promise<void> {
    try {
      await mkdir(dirname(row.path), { recursive: true });
      if (row.trackId !== null) await finishInterruptedMoves(this.git, root, row.path, warn);
      const args = existingBranch
        ? ['worktree', 'add', '--', row.path, row.branch]
        : ['worktree', 'add', '-b', row.branch, '--', row.path, row.baseSha];
      await this.git.require(root, args);
    } catch (error) {
      // post-checkout can fail after Git has registered and populated the checkout.
      if (await this.findRegistration(root, row.path)) throw this.setupError(row, error);
      if (newReservation) await this.storage.deleteWorktree(row.id);
      throw error;
    }
  }

  private setupError(row: Worktree, error: unknown): WorktreeError {
    return new WorktreeError(
      'WORKTREE_SETUP_FAILED',
      row.trackId === null
        ? 'Git created the lane, but a checkout hook failed. Inspect the lane, or remove it with devchain_worktrees_remove.'
        : 'Git registered the track checkout, but setup failed. Inspect it before retrying.',
      409,
      {
        name: row.name,
        path: row.path,
        branch: row.branch,
        stderr: error instanceof WorktreeError ? error.details?.stderr : String(error),
      },
    );
  }

  private async prepareTrackCheckout(root: string, row: Worktree): Promise<void> {
    try {
      // The per-worktree Git directory stays local and disappears with the registration.
      // The marker describes the latest attempt: a repeated setup that fails must offer Restore.
      const marker = join(await this.gitDirectory(row.path), TRACK_SETUP_MARKER);
      await rm(marker, { force: true });
      await addToGitExclude(this.executor, row.path, DEVCHAIN_TRACK_FILES, {
        requireRepository: true,
      });
      const rootPath = await realpath(root);
      const checkoutPath = await realpath(row.path);
      for (const file of await this.ignoredFiles(root, ['--directory'])) {
        if (file.endsWith('/') || !basename(file).startsWith('.env')) continue;
        const source = validatePathWithinRoot(rootPath, file).absolutePath;
        const safeSource = await validateResolvedPathWithinRoot(source, rootPath);
        if (!(await lstat(safeSource)).isFile()) continue;
        const destination = validatePathWithinRoot(checkoutPath, file).absolutePath;
        const parent = await validateResolvedPathWithinRoot(dirname(destination), checkoutPath, {
          allowNonExistent: true,
        });
        const target = join(parent, basename(destination));
        if (await this.pathExists(target)) continue;
        const targetPath = relative(checkoutPath, target).split(sep).join('/');
        const tracked = await this.git.require(checkoutPath, [
          'ls-files',
          '--cached',
          '-z',
          '--',
          `:(top,literal)${targetPath}`,
        ]);
        if (tracked) continue;
        await this.ensureTrackEnvIgnored(checkoutPath, targetPath);
        await mkdir(parent, { recursive: true });
        try {
          await copyFile(safeSource, target, constants.COPYFILE_EXCL);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }
      await writeFile(marker, '');
    } catch (error) {
      throw this.setupError(row, error);
    }
  }

  private async ensureTrackEnvIgnored(checkout: string, file: string): Promise<void> {
    if (await this.isIgnored(checkout, file)) return;
    if (!/[\r\n]/.test(file)) {
      const pattern = `/${file.replace(/[\\*?[\] ]/g, '\\$&')}`;
      await addToGitExclude(this.executor, checkout, [pattern], { requireRepository: true });
      // A checkout's .gitignore can override the shared exclude.
      if (await this.isIgnored(checkout, file)) return;
    }
    throw new Error(`Git does not ignore ${file} in the track checkout.`);
  }

  private async isIgnored(checkout: string, file: string): Promise<boolean> {
    const result = await this.git.run(checkout, ['check-ignore', '--quiet', '--', `./${file}`]);
    if (gitFailed(result, [0, 1])) {
      throw new Error(result.stderr || `Could not check the Git ignore rules for ${file}.`);
    }
    return result.exitCode === 0;
  }

  private async findRegistration(
    root: string,
    path: string,
    repository?: WorktreeRepository,
  ): Promise<CheckoutRegistration | undefined> {
    const listing = await this.git.require(root, ['worktree', 'list', '--porcelain', '-z']);
    const canonicalPath = await canonicalGitPath(path);
    const branchPrefix = 'branch refs/heads/';
    for (const record of listing.split('\0\0')) {
      const [worktree, ...fields] = record.split('\0');
      if (!worktree.startsWith('worktree ')) continue;
      const listed = worktree.slice('worktree '.length);
      if (listed !== canonicalPath && !(await matchesRegistrationPath(listed, canonicalPath)))
        continue;
      const admin = await trackRegistrationAdmin(this.git, root, canonicalPath, repository);
      return {
        path: canonicalPath,
        admin,
        head: fields.find((field) => field.startsWith('HEAD '))?.slice(5),
        locked: fields.some((field) => field === 'locked' || field.startsWith('locked ')),
        branch:
          fields.find((field) => field.startsWith(branchPrefix))?.slice(branchPrefix.length) ??
          null,
      };
    }
    return undefined;
  }

  private async removeMissingTrackRegistration(
    root: string,
    path: string,
    expected: string | { savedDetachedHead?: string } | CheckoutRegistration,
    action: RegistrationAction,
    leftoverPath?: string,
  ): Promise<SavedIndex | undefined> {
    let saved: SavedIndex | undefined;
    const registration = await this.findRegistration(root, path);
    if (typeof expected !== 'string' && 'admin' in expected) {
      if (!isDeepStrictEqual(expected, registration))
        throw new WorktreeError('WORKTREE_STATE_UNKNOWN', 'Checkout registration changed.');
      if (expected.branch === null)
        throw new WorktreeError('WORKTREE_STATE_UNKNOWN', 'Detached checkout.');
      expected = expected.branch;
    }
    if (registration) {
      if (registration.locked)
        throw new WorktreeError('WORKTREE_STATE_UNKNOWN', 'Locked checkout.');
      if (typeof expected === 'string') assertTrackBranch(registration.branch, expected);
      else if (
        registration.branch === null &&
        (!registration.head || registration.head !== expected.savedDetachedHead)
      )
        throw new WorktreeError(
          'WORKTREE_STATE_UNKNOWN',
          'Detached HEAD was not saved. Retry the checkout build.',
        );
      if (action !== 'discard') {
        saved = await this.assertRegistrationRemovable(
          root,
          path,
          registration.admin,
          action,
          leftoverPath,
        );
      }
    }
    // Prune would also delete other missing worktrees' indexes and submodule repositories.
    // A forced removal must never target a folder recreated since inspection.
    if (await this.pathExists(registration?.path ?? path))
      throw new WorktreeError(
        'WORKTREE_PATH_EXISTS',
        'The checkout path reappeared during cleanup.',
      );
    if (!registration) return;
    await this.git.require(root, ['worktree', 'remove', '--force', '--', registration.path]);
    if (await this.findRegistration(root, path))
      throw new WorktreeError(
        'WORKTREE_GIT_FAILED',
        'Git did not remove the checkout registration.',
      );
    return saved;
  }

  private async registrationWork(root: string, admin: string): Promise<ProjectCheckoutWork[]> {
    const { index, localWork } = await this.inspectRegistration(root, admin, true, {
      projectDelete: true,
    });
    if (index) localWork.push(...stagedChanges(index));
    return localWork;
  }

  private async inspectRegistration(
    root: string,
    admin: string,
    checkIndex: boolean,
    { projectDelete = false } = {},
  ) {
    const { issues, localWork } = await inspectTrackRepositories(this.git, root, {
      missingAdmin: admin,
      projectDelete,
    });
    const index = checkIndex ? await readRegistrationIndex(this.git, root, admin) : undefined;
    return { issues, index, localWork };
  }

  private async assertRegistrationRemovable(
    root: string,
    path: string,
    admin: string,
    action: Exclude<RegistrationAction, 'discard'>,
    leftoverPath?: string,
  ): Promise<SavedIndex | undefined> {
    try {
      const { issues, index } = await this.inspectRegistration(
        root,
        admin,
        action === 'save' || action === 'refuse',
      );
      if (index && action === 'refuse') issues.push(...stagedChanges(index));
      assertNoTrackChanges({ files: trackRemovalFiles([], issues), differingEnvFiles: [] }, issues);
      if (index?.entries.size)
        return await saveRegistrationIndex(this.git, root, path, index, leftoverPath);
    } catch (error) {
      if (error instanceof WorktreeError && error.code === 'WORKTREE_DIRTY') throw error;
      throw new WorktreeError(
        'WORKTREE_STATE_UNKNOWN',
        'Could not verify or save the index at ' +
          path +
          '. The checkout registration was kept. ' +
          (error instanceof Error ? error.message : String(error)),
      );
    }
  }

  private async readRemovalWork(root: string, path: string, { projectDelete = false } = {}) {
    // Writers outside the Git mutex can still save files. Finish the slow repository
    // inventory first and keep the branch read immediately before removal.
    const inventory = await inspectTrackRepositories(this.git, path, { projectDelete });
    const differingEnvFiles = await this.differingEnvFiles(
      path,
      root,
      await this.ignoredEnvFiles(path, inventory.checkouts.values()),
      true,
    );
    // Project deletion reads the ordinary status again right before removal, so skip it here.
    return {
      ...(await inspectTrackFiles(this.git, inventory, projectDelete ? [] : undefined)),
      differingEnvFiles,
      localWork: inventory.localWork,
    };
  }

  private async assertTrackRemovable(root: string, path: string, branch: string): Promise<void> {
    const { dirtyFiles, unsavedWork, differingEnvFiles } = await this.readRemovalWork(root, path);
    const details = { files: trackRemovalFiles(dirtyFiles, unsavedWork), differingEnvFiles };
    assertNoTrackChanges(details, unsavedWork);
    assertNoTrackMerge(await this.mergeInProgress(path), details);
    if (differingEnvFiles.length > 0) {
      throw new WorktreeError(
        'WORKTREE_LOCAL_ENV',
        'Track has differing .env files: ' + differingEnvFiles.join(', '),
        409,
        details,
      );
    }
    assertTrackBranch(await this.currentBranch(path), branch);
  }

  private async removeCheckout(
    root: string,
    row: Checkout,
    discard: boolean,
    retainRecord = false,
  ): Promise<RemovedLane> {
    this.assertLanePath(row);
    const isTrack = row.trackId !== null;
    if (!(await this.directoryExists(row.path))) {
      if (isTrack) {
        await this.removeMissingTrackRegistration(
          root,
          row.path,
          row.branch,
          discard ? 'discard' : 'refuse',
        );
      } else {
        await this.git.require(root, ['worktree', 'prune', '--expire=now']);
      }
      if (!retainRecord && row.id !== null) await this.storage.deleteWorktree(row.id);
      return this.removed(row, 'pruned', []);
    }
    if (isTrack) {
      const registration = await this.findRegistration(root, row.path);
      if (!registration) {
        throw new WorktreeError(
          'WORKTREE_NOT_FOUND',
          'Track directory is not registered with Git.',
          404,
        );
      }
      assertTrackBranch(registration.branch, row.branch);
      await this.assertCheckoutRepository(root, row.path);
    }
    if (!discard && !isTrack) await this.assertClean(row.path);
    const ignored = await this.ignoredFiles(row.path, isTrack ? ['--directory'] : []).catch(
      (error: unknown) => {
        if (!discard) throw error;
        return [];
      },
    );
    if (!discard && !isTrack) {
      const localEnv = await this.differingEnvFiles(row.path, root, ignored, false);
      if (localEnv.length > 0) {
        throw new WorktreeError(
          'WORKTREE_LOCAL_ENV',
          'Lane has environment files without identical root copies.',
          409,
          { files: localEnv },
        );
      }
    }
    if (isTrack) {
      if (discard) assertTrackBranch(await this.currentBranch(row.path), row.branch);
      else await this.assertTrackRemovable(root, row.path, row.branch);
    }
    await this.git.require(root, ['worktree', 'remove', '--force', '--', row.path]);
    if (!retainRecord && row.id !== null) await this.storage.deleteWorktree(row.id);
    return this.removed(row, 'removed', ignored);
  }

  private defaultName(rows: Worktree[], epic: Epic | null): string {
    const slug = epic && worktreeSlug(epic.title).slice(0, 40).replace(/-+$/g, '');
    if (slug) return slug;
    const names = new Set(rows.map((row) => row.name.toLowerCase()));
    let n = 1;
    while (names.has(`lane-${n}`)) n++;
    return `lane-${n}`;
  }

  private assertLanePath(row: Pick<Checkout, 'projectId' | 'name' | 'path'>): void {
    if (resolve(row.path) !== managedWorktreePath(row.projectId, row.name)) {
      throw new ValidationError('Lane path does not match its managed location.');
    }
  }

  private async requireLane(projectId: string, name: string): Promise<Worktree> {
    const row = await this.storage.getWorktreeByName(projectId, name);
    if (!row) throw new WorktreeError('WORKTREE_NOT_FOUND', 'Lane does not exist.', 404, { name });
    return row;
  }

  private async requireMutableLane(projectId: string, name: string): Promise<Worktree> {
    const row = await this.requireLane(projectId, name);
    if (row.trackId !== null) {
      throw new WorktreeError('WORKTREE_IS_TRACK', 'Use track controls to change this checkout.');
    }
    return row;
  }

  private async requireTrack(projectId: string, trackId: string): Promise<Track> {
    const track = await this.storage.getTrack(trackId);
    if (track.projectId !== projectId) throw new NotFoundError('Track', trackId);
    this.assertValidName(track.slug);
    return track;
  }

  private async findTrackCheckout(track: Track): Promise<Worktree | null> {
    const row = await this.storage.getWorktreeByName(track.projectId, track.slug);
    return row?.trackId === track.id ? row : null;
  }

  private async requireTrackCheckout(projectId: string, trackId: string): Promise<Worktree> {
    const row = await this.findTrackCheckout(await this.requireTrack(projectId, trackId));
    if (!row) {
      throw new WorktreeError('WORKTREE_NOT_FOUND', 'Track checkout does not exist.', 404, {
        trackId,
      });
    }
    this.assertLanePath(row);
    return row;
  }

  private async hasLocalBranch(root: string, branch: string): Promise<boolean> {
    const result = await this.git.run(root, [
      'show-ref',
      '--verify',
      '--quiet',
      '--',
      `refs/heads/${branch}`,
    ]);
    if (gitFailed(result, [0, 1])) {
      throw new WorktreeError('WORKTREE_GIT_FAILED', 'Could not check the track branch.', 500, {
        stderr: result.stderr,
      });
    }
    return result.exitCode === 0;
  }

  private async assertCheckoutRepository(
    root: string,
    path: string,
    resolvedCommonDir?: string,
  ): Promise<void> {
    const commonDir = ['--path-format=absolute', '--git-common-dir'];
    // One process answers both questions about the checkout, one line each.
    const [actualRoot, actualGitDir] = (
      await this.git.require(path, ['rev-parse', '--show-toplevel', ...commonDir])
    )
      .trim()
      .split('\n');
    const expectedGitDir =
      resolvedCommonDir ?? (await resolveWorktreeRepository(this.git, root))?.commonDir;
    if (
      !expectedGitDir ||
      (await realpath(actualRoot)) !== (await canonicalGitPath(path)) ||
      (await realpath(actualGitDir)) !== expectedGitDir
    ) {
      throw new WorktreeError(
        'WORKTREE_STATE_UNKNOWN',
        'Track directory does not match the registered checkout.',
      );
    }
  }

  private async assertRegisteredTrackBranch(root: string, row: Worktree): Promise<void> {
    await this.requireLaneDirectory(row);
    if (!(await this.findRegistration(root, row.path))) {
      throw new WorktreeError(
        'WORKTREE_NOT_FOUND',
        'Track directory is not registered with Git.',
        404,
      );
    }
    await this.assertCheckoutRepository(root, row.path);
    assertTrackBranch(await this.currentBranch(row.path), row.branch);
  }

  private async inspectCheckout(
    root: string,
    checkout: Pick<Worktree, 'path' | 'branch' | 'baseBranch'>,
    mode: 'full' | 'update' | 'review' = 'full',
  ): Promise<TrackCheckoutInspection> {
    const checkRemoval = mode === 'full';
    const { path, branch, baseBranch } = checkout;
    const state: TrackCheckoutInspection = {
      status: 'unknown',
      path,
      expectedBranch: branch,
      registered: null,
      setupIncomplete: false,
      directoryPresent: null,
      currentBranch: null,
      headSha: null,
      ahead: null,
      behind: null,
      dirtyFiles: [],
      mergeInProgress: null,
      differingEnvFiles: [],
      unsavedWork: [],
    };
    try {
      state.directoryPresent = await this.directoryExists(path);
      const registration = await this.findRegistration(root, path);
      state.registered = registration !== undefined;
      if (registration?.locked) state.locked = true;
      if (registration?.branch === null) state.detachedHead = registration.head;
      if (!state.directoryPresent) {
        if (registration && checkRemoval) {
          // A release folder can be older than this registration, so it never excuses the index.
          const { issues, index } = await this.inspectRegistration(root, registration.admin, true);
          state.unsavedWork = issues;
          if (index) {
            for (const { path, reason } of stagedChanges(index))
              state.unsavedWork.push({ path, reason });
          }
        }
        state.currentBranch = registration?.branch ?? null;
        return {
          ...state,
          status: registration && registration.branch !== branch ? 'wrong_branch' : 'missing',
        };
      }
      if (!state.registered) return { ...state, status: 'unregistered' };
      await this.assertCheckoutRepository(root, path);
      const gitDir = await this.gitDirectory(path);
      state.setupIncomplete = !(await this.pathExists(join(gitDir, TRACK_SETUP_MARKER)));
      state.currentBranch = await this.currentBranch(path);
      state.headSha = await this.headSha(path);
      state.dirtyFiles = await this.dirtyFiles(path);
      const inventory = checkRemoval ? await inspectTrackRepositories(this.git, path) : undefined;
      if (inventory) {
        state.unsavedWork = (
          await inspectTrackFiles(this.git, inventory, state.dirtyFiles)
        ).unsavedWork;
      }
      state.mergeInProgress = await this.pathExists(join(gitDir, 'MERGE_HEAD'));
      if (mode !== 'review') {
        state.differingEnvFiles = await this.differingEnvFiles(
          path,
          root,
          await this.ignoredEnvFiles(path, inventory?.checkouts.values()),
          true,
        );
        // A missing base must not hide the checkout state needed for removal.
        const counts = await this.aheadBehind(root, baseBranch, state.headSha).catch(() => null);
        if (counts) Object.assign(state, counts);
      }
      if (registration?.branch !== branch || state.currentBranch !== branch)
        return { ...state, status: 'wrong_branch' };
      const dirty =
        state.dirtyFiles.length || state.mergeInProgress || state.differingEnvFiles.length;
      return { ...state, status: dirty ? 'dirty' : 'clean' };
    } catch (error) {
      state.stateError =
        error instanceof WorktreeError
          ? String(error.details?.stderr || error.message)
          : String(error);
      return state;
    }
  }

  private async updateCheckoutFromBase(
    root: string,
    row: Worktree,
    expectedHead?: string,
  ): Promise<string> {
    const state = await this.inspectCheckout(root, row, 'update');
    if (state.status === 'missing' || state.status === 'unregistered') {
      throw new WorktreeError(
        'WORKTREE_NOT_FOUND',
        'Track checkout is missing or unregistered.',
        404,
      );
    }
    if (state.status === 'unknown' || !state.headSha) {
      throw new WorktreeError(
        'WORKTREE_STATE_UNKNOWN',
        'Could not inspect the track checkout.',
        409,
        {
          stderr: state.stateError,
        },
      );
    }
    assertTrackBranch(state.currentBranch, state.expectedBranch);
    assertNoTrackMerge(state.mergeInProgress);
    if (state.status === 'dirty') {
      throw new WorktreeError('WORKTREE_DIRTY', 'Track checkout must be clean to update it.', 409, {
        files: state.dirtyFiles,
        differingEnvFiles: state.differingEnvFiles,
      });
    }
    if (expectedHead) this.assertExpectedHead(state.headSha, expectedHead);
    const baseSha = (
      await this.git.require(root, [
        'rev-parse',
        '--verify',
        '--end-of-options',
        `${row.baseBranch}^{commit}`,
      ])
    ).trim();
    const { preview, treeOid } = await this.previewMerge(root, state.headSha, baseSha);
    if (expectedHead) this.assertExpectedHead(await this.headSha(row.path), expectedHead);
    if (treeOid === null) {
      throw new WorktreeError(
        'WORKTREE_PREVIEW_UNAVAILABLE',
        'Could not preview the track update.',
        409,
        { stderr: preview.stderr },
      );
    }
    if (preview.status === 'conflicts') {
      throw new WorktreeError(
        'WORKTREE_MERGE_CONFLICTS',
        'The base branch conflicts with the track.',
        409,
        {
          files: preview.files,
        },
      );
    }
    await this.assertNoUntrackedOverwrite(row.path, treeOid);
    try {
      await this.git.require(row.path, [
        'merge',
        '--ff',
        '--no-edit',
        '--no-autostash',
        '--',
        baseSha,
      ]);
    } catch (error) {
      const abort = await this.git.run(row.path, ['merge', '--abort']).catch(() => null);
      throw new WorktreeError(
        'WORKTREE_UPDATE_FAILED',
        'Git could not merge the base into the track.',
        409,
        {
          stderr: error instanceof WorktreeError ? error.details?.stderr : String(error),
          ...(abort && gitFailed(abort) && { abortStderr: abort.stderr }),
        },
      );
    }
    return this.headSha(row.path);
  }

  private async resolveBase(
    root: string,
    baseRef?: string,
  ): Promise<{ baseBranch: string; baseSha: string }> {
    let ref: string;
    if (baseRef === undefined) {
      const rootRef = await this.rootBranchRef(root);
      if (rootRef === null) {
        throw new WorktreeError(
          'BASE_REF_REQUIRED',
          'Detached HEAD requires an explicit base branch.',
          400,
        );
      }
      ref = rootRef;
    } else {
      const result = await this.git.run(root, [
        'rev-parse',
        '--verify',
        '--symbolic-full-name',
        '--end-of-options',
        baseRef,
      ]);
      if (gitFailed(result)) {
        throw new WorktreeError('BASE_MUST_BE_BRANCH', 'Base must resolve to a branch.', 400, {
          stderr: result.stderr,
        });
      }
      ref = result.stdout.trim();
    }
    if (!ref.startsWith('refs/heads/') && !ref.startsWith('refs/remotes/')) {
      throw new WorktreeError(
        'BASE_MUST_BE_BRANCH',
        'Base must be a branch rather than a tag or commit.',
        400,
      );
    }
    const baseSha = (
      await this.git.require(root, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])
    ).trim();
    return { baseBranch: ref.replace(/^refs\/(?:heads|remotes)\//, ''), baseSha };
  }

  private async headSha(path: string): Promise<string> {
    return (await this.git.require(path, ['rev-parse', '--verify', 'HEAD'])).trim();
  }

  private async gitDirectory(path: string): Promise<string> {
    return (await this.git.require(path, ['rev-parse', '--absolute-git-dir'])).trim();
  }

  private async mergeInProgress(path: string): Promise<boolean> {
    return this.pathExists(join(await this.gitDirectory(path), 'MERGE_HEAD'));
  }

  private async aheadBehind(
    root: string,
    base: string,
    head: string,
    options?: GitRunOptions,
  ): Promise<{ ahead: number; behind: number }> {
    const counts = await this.git.require(
      root,
      ['rev-list', '--left-right', '--count', '--end-of-options', `${base}...${head}`],
      options,
    );
    const [behind, ahead] = counts.trim().split(/\s+/).map(Number);
    if (!Number.isSafeInteger(behind) || !Number.isSafeInteger(ahead))
      throw new ValidationError('Invalid Git ahead/behind result.');
    return { ahead, behind };
  }

  private async assertClean(path: string): Promise<void> {
    const dirtyFiles = await this.dirtyFiles(path);
    if (dirtyFiles.length > 0) {
      throw new WorktreeError('WORKTREE_DIRTY', 'Lane has uncommitted files.', 409, {
        files: dirtyFiles,
      });
    }
  }

  /** The root's symbolic HEAD (`refs/heads/...`), or null when HEAD is detached. */
  private async rootBranchRef(root: string, options?: GitRunOptions): Promise<string | null> {
    const result = await this.git.run(root, ['symbolic-ref', '--quiet', 'HEAD'], options);
    if (gitFailed(result, [0, 1])) {
      throw new WorktreeError('WORKTREE_GIT_FAILED', 'Cannot read the root branch.', 500, {
        stderr: result.stderr,
      });
    }
    return result.exitCode === 0 ? result.stdout.trim() : null;
  }

  /** The branch that a working tree has checked out, or null when HEAD is detached. */
  private async currentBranch(path: string, options?: GitRunOptions): Promise<string | null> {
    return (await this.rootBranchRef(path, options))?.replace(/^refs\/heads\//, '') ?? null;
  }

  private async dirtyFiles(
    path: string,
    options: GitRunOptions = { env: { GIT_OPTIONAL_LOCKS: '0' } },
  ): Promise<DirtyFile[]> {
    return parsePorcelain(
      await this.git.require(
        path,
        ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
        options,
      ),
    );
  }

  private async readLane(root: string, row: Worktree): Promise<LaneState> {
    this.assertLanePath(row);
    let epic: LaneState['epic'] = null;
    if (row.epicId) {
      try {
        const linked = await this.storage.getEpic(row.epicId);
        const assignee = linked.agentId ? await this.storage.getAgent(linked.agentId) : null;
        epic = { id: linked.id, title: linked.title, agentName: assignee?.name ?? null };
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error;
      }
    }
    const state: LaneState = {
      ...row,
      status: 'missing',
      headSha: null,
      ahead: null,
      behind: null,
      dirtyFiles: [],
      epic,
    };
    if (!(await this.directoryExists(row.path))) return state;
    state.status = 'present';
    try {
      state.headSha = await this.headSha(row.path);
      state.dirtyFiles = await this.dirtyFiles(row.path);
      Object.assign(state, await this.aheadBehind(root, row.baseBranch, state.headSha));
    } catch (error) {
      if (!(error instanceof WorktreeError)) throw error;
      state.status = 'unavailable';
      state.stateError = String(error.details?.stderr ?? error.message);
    }
    return state;
  }

  private async preview(root: string, lane: LaneState): Promise<ConflictPreview> {
    if (!lane.headSha)
      return {
        status: 'unavailable',
        files: [],
        stderr: lane.stateError ?? 'Lane directory is missing.',
      };
    const { preview } = await this.previewMerge(root, lane.baseBranch, lane.headSha);
    return preview;
  }

  private async previewMerge(
    root: string,
    ours: string,
    theirs: string,
  ): Promise<MergeTreePreview> {
    const result = await this.git.run(root, [
      'merge-tree',
      '--write-tree',
      '--name-only',
      '-z',
      '--',
      ours,
      theirs,
    ]);
    // Some Git versions also use exit 1 for invalid refs, without a tree result.
    const treeOid = result.stdout.split('\0', 1)[0];
    if (
      result.timedOut ||
      result.truncated ||
      (result.exitCode !== 0 && result.exitCode !== 1) ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(treeOid)
    ) {
      return {
        treeOid: null,
        preview: {
          status: 'unavailable',
          files: [],
          stderr: result.stderr || 'Git preview did not complete.',
        },
      };
    }
    return {
      treeOid,
      preview: {
        status: result.exitCode === 0 ? 'clean' : 'conflicts',
        files: result.exitCode === 1 ? parseMergeTreeConflicts(result.stdout) : [],
      },
    };
  }

  private async pathExists(path: string): Promise<boolean> {
    try {
      await lstat(path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  private async directoryExists(path: string): Promise<boolean> {
    try {
      const stat = await lstat(path);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new ValidationError('Lane path must be a directory, not a symlink.');
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  private async ignoredFiles(path: string, args: readonly string[] = []): Promise<string[]> {
    const result = await this.git.require(path, [
      'ls-files',
      '--others',
      '--ignored',
      '--exclude-standard',
      '-z',
      ...args,
    ]);
    return result.split('\0').filter(Boolean);
  }

  private async ignoredEnvFiles(
    path: string,
    checkouts: Iterable<{ folder: string; prefix: string }> = [{ folder: path, prefix: '' }],
  ): Promise<string[]> {
    const files: string[] = [];
    // Git's ignored-file listing stops at gitlinks, even in initialized submodules.
    for (const { folder, prefix } of checkouts) {
      for (const file of await this.ignoredFiles(folder, ['--', ':(top,glob)**/.env*'])) {
        files.push(join(prefix, file));
      }
    }
    return files;
  }

  private async differingEnvFiles(
    lane: string,
    root: string,
    ignored: string[],
    strict: boolean,
  ): Promise<string[]> {
    const differing: string[] = [];
    for (const file of ignored) {
      if (
        basename(file).startsWith('.env') &&
        !(await this.envMatchesRoot(lane, root, file, strict))
      ) {
        differing.push(file);
      }
    }
    return differing;
  }

  private async envMatchesRoot(
    lane: string,
    root: string,
    file: string,
    strict: boolean,
  ): Promise<boolean> {
    try {
      const laneRoot = await realpath(lane);
      const projectRoot = await realpath(root);
      const safeLane = validatePathWithinRoot(laneRoot, file).absolutePath;
      const safeRoot = validatePathWithinRoot(projectRoot, file).absolutePath;
      const laneFile = await validateResolvedPathWithinRoot(safeLane, laneRoot);
      const rootFile = await validateResolvedPathWithinRoot(safeRoot, projectRoot);
      const [laneBytes, rootBytes] = await Promise.all([readFile(laneFile), readFile(rootFile)]);
      return laneBytes.equals(rootBytes);
    } catch (error) {
      if (
        !strict ||
        error instanceof ValidationError ||
        ['ENOENT', 'EISDIR', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')
      )
        return false;
      throw error;
    }
  }

  private removed(row: Checkout, status: RemovedLane['status'], ignored: string[]): RemovedLane {
    const paths = [...new Set(ignored.map((file) => file.split('/')[0]))].sort();
    return {
      status,
      path: row.path,
      branch: row.branch,
      deletedIgnoredPaths: paths.slice(0, IGNORED_PATH_LIMIT),
      deletedIgnoredPathCount: paths.length,
      ignoredPathsTruncated: paths.length > IGNORED_PATH_LIMIT,
    };
  }
}
