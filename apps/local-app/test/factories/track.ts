import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CreateTrack, Track, Worktree } from '../../src/modules/storage/models/domain.models';

/** The input for `storage.createTrack` in a test that needs a real track row. */
export function createTrackInput(
  projectId: string,
  slug = 'feature',
  overrides: Partial<CreateTrack> = {},
): CreateTrack {
  return {
    projectId,
    name: slug,
    slug,
    branch: `track/${slug}`,
    baseBranch: 'main',
    baseSha: 'deadbeef',
    status: 'active',
    ...overrides,
  };
}

export function createMockTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: 'track-test-1',
    projectId: 'project-test-1',
    name: 'Feature',
    slug: 'feature',
    branch: 'devchain/feature-test',
    baseBranch: 'main',
    baseSha: 'a'.repeat(40),
    status: 'active',
    ownerAgentId: null,
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
    ...overrides,
  };
}

export function createMockTrackWorktree(track: Track, path: string): Worktree {
  return {
    id: 'worktree-test-1',
    projectId: track.projectId,
    trackId: track.id,
    name: track.slug,
    path,
    branch: track.branch,
    baseBranch: track.baseBranch,
    baseSha: track.baseSha,
    epicId: null,
    createdByType: 'user',
    createdByAgentId: null,
    createdAt: track.createdAt,
    updatedAt: track.updatedAt,
  };
}

export function createTrackCheckoutFixture() {
  const directories: string[] = [];
  return {
    async create(): Promise<string> {
      const directory = await mkdtemp(join(tmpdir(), 'devchain-track-test-'));
      directories.push(directory);
      const root = await realpath(directory);
      const checkout = join(root, 'checkout');
      const admin = join(root, 'repository', '.git', 'worktrees', 'checkout');
      await mkdir(checkout);
      await mkdir(admin, { recursive: true });
      const gitFile = join(checkout, '.git');
      await writeFile(gitFile, `gitdir: ${admin}\n`);
      await writeFile(join(admin, 'gitdir'), `${gitFile}\n`);
      return checkout;
    },
    async cleanup(): Promise<void> {
      await Promise.all(
        directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
      );
    },
  };
}
