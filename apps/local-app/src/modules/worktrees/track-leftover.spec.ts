import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detachTrackLinks, moveModules, savedTrackFolders } from './track-leftover';

it('lists only real leftover directories for the exact track slug', async () => {
  const parent = await fs.mkdtemp(join(tmpdir(), 'track-saved-'));
  const path = join(parent, 'topic');
  const moved = path + '.leftover-123';
  const folders = [moved, moved + '.modules', moved + '.staged'];
  try {
    for (const dir of [
      ...folders,
      moved + '.partial',
      path + '-other.leftover-123',
      path + '.released-123',
    ]) {
      await fs.mkdir(dir);
    }
    await fs.symlink(moved, path + '.leftover-456');
    await fs.writeFile(path + '.leftover-789', 'file');
    expect(await savedTrackFolders(path)).toEqual(folders);
  } finally {
    await fs.rm(parent, { recursive: true, force: true });
  }
});

it('removes nested project links before the top link and leaves unrelated repositories and symlinks alone', async () => {
  const parent = await fs.mkdtemp(join(tmpdir(), 'track-links-'));
  const worktrees = join(parent, 'project/.git/worktrees');
  const moved = join(parent, 'topic.leftover-123');
  const top = join(moved, '.git');
  const nested = join(moved, 'deps', '.git');
  const unrelated = join(moved, 'other', '.git');
  const outside = join(parent, 'outside', '.git');
  const embedded = join(moved, 'repo', '.git');
  const link = 'gitdir: ' + join(worktrees, 'topic') + '\n';
  const unlink = jest.spyOn(fs, 'unlink');
  try {
    for (const dir of [
      embedded,
      join(moved, 'deps'),
      join(moved, 'linked'),
      join(moved, 'other'),
      join(parent, 'outside'),
    ])
      await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(top, link);
    await fs.writeFile(nested, 'gitdir: ../../project/.git/worktrees/pruned/modules/deps\n');
    await fs.mkdir(worktrees, { recursive: true });
    await fs.symlink(join(parent, 'outside'), join(worktrees, 'external'));
    const external = 'gitdir: ' + join(worktrees, 'external/repo') + '\n';
    await fs.writeFile(unrelated, external);
    await fs.writeFile(outside, link);
    await fs.writeFile(join(embedded, 'HEAD'), 'other repository');
    await fs.symlink(join(parent, 'outside'), join(moved, 'shortcut'));
    await fs.symlink(outside, join(moved, 'linked', '.git'));
    await detachTrackLinks(moved, worktrees, 'moved');
    expect(unlink.mock.calls).toEqual([[nested], [top]]);
    expect(await fs.readFile(unrelated, 'utf8')).toBe(external);
    expect(await fs.readFile(join(embedded, 'HEAD'), 'utf8')).toBe('other repository');
    expect(await fs.readFile(outside, 'utf8')).toBe(link);
    expect((await fs.lstat(join(moved, 'shortcut'))).isSymbolicLink()).toBe(true);
    expect((await fs.lstat(join(moved, 'linked', '.git'))).isSymbolicLink()).toBe(true);
  } finally {
    unlink.mockRestore();
    await fs.rm(parent, { recursive: true, force: true });
  }
});

// Only the cross-device boundary is simulated. Copy and cleanup use real files.
describe('moveModules', () => {
  it('keeps the original and the existing destination if a cross-device copy fails', async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'track-modules-'));
    const source = join(dir, 'modules');
    const target = join(dir, 'topic.leftover-123.modules');
    const rename = jest
      .spyOn(fs, 'rename')
      .mockRejectedValueOnce(Object.assign(new Error('cross-device rename'), { code: 'EXDEV' }));
    try {
      await fs.mkdir(source);
      await fs.mkdir(target);
      await fs.writeFile(join(source, 'HEAD'), 'original');
      await fs.writeFile(join(target, 'HEAD'), 'previous');
      await expect(moveModules(source, target)).rejects.toMatchObject({
        code: expect.stringMatching(/EXIST/),
      });
      expect(await fs.readFile(join(source, 'HEAD'), 'utf8')).toBe('original');
      expect(await fs.readFile(join(target, 'HEAD'), 'utf8')).toBe('previous');
    } finally {
      rename.mockRestore();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('copies across devices before deleting the original submodule repository', async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'track-modules-'));
    const source = join(dir, 'modules');
    const target = join(dir, 'topic.leftover-123.modules');
    const rename = jest
      .spyOn(fs, 'rename')
      .mockRejectedValueOnce(Object.assign(new Error('cross-device rename'), { code: 'EXDEV' }));
    try {
      await fs.mkdir(join(source, 'lib'), { recursive: true });
      await fs.writeFile(join(source, 'lib', 'HEAD'), 'original');
      await moveModules(source, target);
      expect(await fs.readFile(join(target, 'lib', 'HEAD'), 'utf8')).toBe('original');
      await expect(fs.lstat(source)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      rename.mockRestore();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
