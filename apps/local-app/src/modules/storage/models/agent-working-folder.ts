import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { AppError, NotFoundError } from '../../../common/errors/error-types';
import type { StorageService } from '../interfaces/storage.interface';
import type { Project } from './domain.models';

export type WorkingFolderStorage = Pick<StorageService, 'getTrack' | 'listWorktrees'>;
export type TrackWorkingFolderErrorCode = 'TRACK_CHECKOUT_MISSING' | 'TRACK_NOT_ACTIVE';

export class TrackWorkingFolderError extends AppError {
  declare readonly code: TrackWorkingFolderErrorCode;

  constructor(code: TrackWorkingFolderErrorCode, projectId: string, trackId: string) {
    super(
      code === 'TRACK_NOT_ACTIVE' ? 'The track is not active.' : 'The track has no local checkout.',
      code,
      409,
      { projectId, trackId },
    );
  }
}

async function readRegistrationLink(path: string): Promise<string | null> {
  if (!(await lstat(path)).isFile()) return null;
  return (await readFile(path, 'utf8')).replace(/[\r\n]+$/, '') || null;
}

async function hasWorktreeRegistration(path: string): Promise<boolean> {
  try {
    if (!(await lstat(path)).isDirectory()) return false;
    const gitFile = join(path, '.git');
    const link = await readRegistrationLink(gitFile);
    const prefix = 'gitdir: ';
    if (!link?.startsWith(prefix)) return false;
    const adminPath = link.slice(prefix.length);
    if (!adminPath) return false;

    // Git can write relative links in both directions. Each starts at its own file's directory.
    const canonicalGitFile = await realpath(gitFile);
    const admin = await realpath(resolve(dirname(canonicalGitFile), adminPath));
    const backlink = await readRegistrationLink(join(admin, 'gitdir'));
    return backlink !== null && (await realpath(resolve(admin, backlink))) === canonicalGitFile;
  } catch {
    return false;
  }
}

export async function resolveAgentWorkingFolder(
  storage: WorkingFolderStorage,
  project: Pick<Project, 'id' | 'rootPath'>,
  trackId: string | null | undefined,
): Promise<string> {
  if (trackId == null) return project.rootPath;

  const track = await storage.getTrack(trackId);
  if (track.projectId !== project.id) throw new NotFoundError('Track', trackId);
  if (track.status !== 'active') {
    throw new TrackWorkingFolderError('TRACK_NOT_ACTIVE', project.id, trackId);
  }

  const checkout = (await storage.listWorktrees(project.id)).find(
    (tree) => tree.trackId === trackId,
  );
  if (checkout && (await hasWorktreeRegistration(checkout.path))) return checkout.path;
  throw new TrackWorkingFolderError('TRACK_CHECKOUT_MISSING', project.id, trackId);
}
