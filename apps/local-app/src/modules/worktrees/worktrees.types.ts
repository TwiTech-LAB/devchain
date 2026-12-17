import type { Worktree } from '../storage/models/domain.models';

export interface CreateLaneOptions {
  name?: string;
  baseRef?: string;
  epicId?: string;
}

export type CreatedLane = Worktree & { projectRootPath: string };

export interface CreateTrackCheckoutOptions {
  baseRef?: string;
  existingBranch?: string;
}

/** The slug form of a title or name. Lane names and track slugs share one worktree namespace. */
export function worktreeSlug(text: string): string {
  return text
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function trackCheckoutBranch(slug: string, id: string): string {
  return `devchain/${slug}-${id.slice(0, 6)}`;
}

export interface UnsavedTrackWork {
  path: string;
  reason: string;
}

export const TRACK_CHECKOUT_STATUSES = [
  'clean',
  'dirty',
  'missing',
  'unregistered',
  'wrong_branch',
  'unknown',
] as const;

export interface MainGitStatus {
  branch: string | null;
  comparisonBranch: string | null;
  ahead: number | null;
  behind: number | null;
  uncommittedFileCount: number | null;
}

export interface TrackCheckoutInspection {
  status: (typeof TRACK_CHECKOUT_STATUSES)[number];
  path: string;
  expectedBranch: string;
  registered: boolean | null;
  setupIncomplete: boolean;
  locked?: boolean;
  detachedHead?: string;
  directoryPresent: boolean | null;
  currentBranch: string | null;
  headSha: string | null;
  ahead: number | null;
  behind: number | null;
  dirtyFiles: DirtyFile[];
  mergeInProgress: boolean | null;
  differingEnvFiles: string[];
  unsavedWork: UnsavedTrackWork[];
  stateError?: string;
}

export interface DirtyFile {
  path: string;
  status: string;
  originalPath?: string;
}

export type ConflictPreview =
  | { status: 'clean' | 'conflicts'; files: string[] }
  | { status: 'unavailable'; files: string[]; stderr: string };

export interface LaneState extends Worktree {
  status: 'present' | 'missing' | 'unavailable';
  headSha: string | null;
  ahead: number | null;
  behind: number | null;
  dirtyFiles: DirtyFile[];
  epic: { id: string; title: string; agentName: string | null } | null;
  stateError?: string;
}

export interface LaneList {
  projectRootPath: string;
  lanes: LaneState[];
  rootDirtyFiles: DirtyFile[];
  preview?: ConflictPreview;
}

export interface RemovedLane {
  status: 'removed' | 'pruned';
  path: string;
  branch: string;
  deletedIgnoredPaths: string[];
  deletedIgnoredPathCount: number;
  ignoredPathsTruncated: boolean;
}

export interface CommittedLane {
  sha: string;
  files: string[];
}

export interface MergedLane {
  baseBranch: string;
  oldSha: string;
  newSha: string;
}

export interface ProjectCheckoutWork extends UnsavedTrackWork {
  identity: string;
}

export interface ProjectCheckoutIssue {
  kind: 'track' | 'lane';
  name: string;
  path: string;
  state: 'work' | 'detached' | 'blocked';
  localWork: ProjectCheckoutWork[];
  files: DirtyFile[];
  differingEnvFiles: string[];
  reason: string;
}

export interface ProjectCheckoutInspection {
  checkouts: ProjectCheckoutIssue[];
  discardToken: string;
}
