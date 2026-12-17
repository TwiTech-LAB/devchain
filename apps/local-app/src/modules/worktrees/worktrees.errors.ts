import { AppError } from '../../common/errors/error-types';
import type { DirtyFile, ProjectCheckoutInspection, UnsavedTrackWork } from './worktrees.types';

export type WorktreeErrorCode =
  | 'TRACKS_DIRTY'
  | 'PROJECT_CHECKOUTS_NOT_CLEAN'
  | 'LANES_FROZEN'
  | 'GIT_NOT_OWNED'
  | 'GIT_OWNERSHIP_UNKNOWN'
  | 'GIT_SYNC_IGNORES_PENDING'
  | 'FORBIDDEN_NOT_TEAM_LEAD'
  | 'TRACK_LANES_UNSUPPORTED'
  | 'WORKTREE_IS_TRACK'
  | 'WORKTREE_WRONG_BRANCH'
  | 'WORKTREE_STATE_UNKNOWN'
  | 'WORKTREE_PREVIEW_UNAVAILABLE'
  | 'WORKTREE_MERGE_CONFLICTS'
  | 'WORKTREE_UPDATE_FAILED'
  | 'WORKTREE_INVALID_NAME'
  | 'WORKTREE_INVALID_EPIC'
  | 'WORKTREE_NAME_EXISTS'
  | 'WORKTREE_PATH_EXISTS'
  | 'WORKTREE_LIMIT_REACHED'
  | 'WORKTREE_NOT_FOUND'
  | 'WORKTREE_DIRTY'
  | 'WORKTREE_LOCAL_ENV'
  | 'WORKTREE_RELEASE_FAILED'
  | 'WORKTREE_GIT_FAILED'
  | 'WORKTREE_SETUP_FAILED'
  | 'UNMERGED_PATHS'
  | 'CONFLICT_MARKERS'
  | 'NOTHING_TO_COMMIT'
  | 'COMMIT_FAILED'
  | 'MERGE_IN_PROGRESS'
  | 'HEAD_MISMATCH'
  | 'TARGET_NOT_CHECKED_OUT'
  | 'BEHIND'
  | 'WORKTREE_UNTRACKED_OVERWRITE'
  | 'ROOT_REFUSED'
  | 'BASE_REF_REQUIRED'
  | 'BASE_MUST_BE_BRANCH';

export class WorktreeError extends AppError {
  constructor(
    code: WorktreeErrorCode,
    message: string,
    statusCode = 409,
    details?: Record<string, unknown>,
  ) {
    super(message, code, statusCode, details);
  }
}

export function assertNoTrackChanges(
  details: { files: DirtyFile[]; differingEnvFiles: string[] },
  unsaved: UnsavedTrackWork[],
): void {
  if (!details.files.length) return;
  const message = unsaved.length
    ? 'The track has unsaved work. ' + unsaved.map(({ reason }) => reason).join('. ')
    : 'The track has uncommitted files.';
  throw new WorktreeError('WORKTREE_DIRTY', message, 409, details);
}

export function assertNoTrackMerge(
  mergeInProgress: boolean | null,
  details?: { files: DirtyFile[]; differingEnvFiles: string[] },
): void {
  if (mergeInProgress) {
    throw new WorktreeError(
      'MERGE_IN_PROGRESS',
      'The track has an unfinished merge.',
      409,
      details,
    );
  }
}

export function assertTrackBranch(currentBranch: string | null, expectedBranch: string): void {
  if (currentBranch !== expectedBranch) {
    throw new WorktreeError(
      'WORKTREE_WRONG_BRANCH',
      currentBranch === null
        ? 'Track has a detached HEAD. Save the commit on a branch and switch back to the track branch before retrying.'
        : 'Track is on a different branch. Switch back to the track branch before retrying.',
      409,
      { currentBranch, expectedBranch },
    );
  }
}

export function projectCheckoutsNotClean(result: ProjectCheckoutInspection): WorktreeError {
  return new WorktreeError(
    'PROJECT_CHECKOUTS_NOT_CLEAN',
    'Review the project checkouts before deleting this project.',
    409,
    { ...result },
  );
}

export function assertProjectCheckoutsRemovable(
  result: ProjectCheckoutInspection,
  discardToken?: string,
): void {
  if (
    result.checkouts.some(({ state }) => state === 'blocked') ||
    (result.checkouts.length && discardToken !== result.discardToken)
  ) {
    throw projectCheckoutsNotClean(result);
  }
}
