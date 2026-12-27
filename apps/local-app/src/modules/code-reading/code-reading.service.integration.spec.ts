import { createHash } from 'node:crypto';
import { rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectStorage } from '../storage/interfaces/storage.interface';
import type { Track, Worktree } from '../storage/models/domain.models';
import type { WorkingFolderStorage } from '../storage/models/agent-working-folder';
import { ChildProcessExecutor } from '../terminal/services/process-executor/child-process-executor';
import { WorktreeGitRunner } from '../worktrees/worktree-git-runner';
import { git, temporaryRepositories, write } from './code-reading.fixture';
import {
  CODE_CONTENT_MAX_BYTES,
  CodeReadingError,
  CodeReadingService,
  type CodeFileSet,
} from './code-reading.service';

jest.mock('../../common/logging/logger', () => {
  const instance = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
  return { createLogger: () => instance };
});

const logger = jest.requireMock('../../common/logging/logger').createLogger() as Record<
  'warn',
  jest.Mock
>;

// Only real Git and a real filesystem show stages, ignore rules, links and file types.
const { tempDir, repository, remove } = temporaryRepositories('code-reading-');

function service(
  rootPath: string,
  tracks: { track?: Partial<Track>; worktrees?: Partial<Worktree>[] } = {},
) {
  const storage = {
    getProject: async () => ({ id: 'p', rootPath }),
    getTrack: async (id: string) => ({ id, projectId: 'p', status: 'active', ...tracks.track }),
    listWorktrees: async () => tracks.worktrees ?? [],
  } as unknown as ProjectStorage & WorkingFolderStorage;
  return new CodeReadingService(storage, new WorktreeGitRunner(new ChildProcessExecutor()));
}

async function openSet(
  reader: CodeReadingService,
  trackId: string | null = null,
  pattern?: string,
): Promise<CodeFileSet> {
  const result = await reader.open('p', trackId, pattern === undefined ? {} : { pattern });
  if (result.outcome !== 'ok') throw new Error(`Expected a file set, got ${result.outcome}`);
  return result.fileSet;
}

afterAll(remove);

describe('CodeReadingService file set', () => {
  let root: string;
  let fileSet: CodeFileSet;
  const big = 'a'.repeat(CODE_CONTENT_MAX_BYTES + 1);

  beforeAll(async () => {
    root = repository({
      '.gitignore': '*.log\nbuild/\n',
      '.gitattributes': 'notes.txt -diff\n',
      'src/tracked.ts': 'export const a = 1;\n',
      'notes.txt': 'plain text\n',
      'moved/file.ts': 'moved\n',
      'gone.ts': 'gone\n',
      'conflict.txt': 'base\n',
    });
    write(root, 'kept.log', 'tracked before the ignore rule\n');
    git(root, 'add', '-f', 'kept.log');
    git(root, 'commit', '-qm', 'kept');
    git(root, 'checkout', '-qb', 'other');
    write(root, 'conflict.txt', 'other\n');
    git(root, 'commit', '-qam', 'other');
    git(root, 'checkout', '-q', 'main');
    write(root, 'conflict.txt', 'main\n');
    git(root, 'commit', '-qam', 'main');
    expect(() => git(root, 'merge', 'other')).toThrow();

    const outside = tempDir('code-outside-');
    write(outside, 'file.ts', 'outside\n');
    unlinkSync(join(root, 'gone.ts'));
    rmSync(join(root, 'moved'), { recursive: true });
    symlinkSync(outside, join(root, 'moved'));
    symlinkSync(join(root, 'src/tracked.ts'), join(root, 'inside-link'));
    symlinkSync(join(outside, 'file.ts'), join(root, 'outside-link'));

    write(root, 'src/untracked.ts', 'password = "hunter2"\nline two\n');
    write(root, 'ignored.log', 'ignored\n');
    write(root, 'build/out.js', 'ignored\n');
    for (const path of [
      '.env',
      'config/.env.local',
      'config/.env.example',
      '.ssh/config',
      'keys/id_rsa',
      'keys/id_rsa.pub',
      '.stignore',
      '.stversions/old.ts',
      'src/.syncthing.untracked.ts.tmp',
      'src/tracked.sync-conflict-20240101-120000-ABCDEFG.ts',
      'ghp_A1b2C3d4E5f6G7h8.txt',
    ]) {
      write(root, path, 'x\n');
    }
    write(root, 'image.bin', Buffer.from([0x89, 0x50, 0x00, 0x01]));
    write(root, 'latin1.txt', Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    write(root, 'big.txt', big);
    writeFileSync(Buffer.concat([Buffer.from(join(root, 'bad-')), Buffer.from([0xff, 0x2e])]), 'x');

    fileSet = await openSet(service(root));
  });

  it.each([
    ['tracked', 'src/tracked.ts', true],
    ['untracked', 'src/untracked.ts', true],
    ['untracked and ignored', 'ignored.log', false],
    ['untracked in an ignored folder', 'build/out.js', false],
    ['tracked and later ignored', 'kept.log', true],
    ['text marked -diff', 'notes.txt', true],
    ['denied name at the root', '.env', false],
    ['denied name in a subfolder', 'config/.env.local', false],
    ['env template', 'config/.env.example', true],
    ['file in a denied folder', '.ssh/config', false],
    ['private SSH key', 'keys/id_rsa', false],
    ['public SSH key', 'keys/id_rsa.pub', true],
    ['link to a file inside the root', 'inside-link', false],
    ['link to a file outside the root', 'outside-link', false],
    ['file under a parent that became a link', 'moved/file.ts', false],
    ['the parent link itself', 'moved', false],
    ['deleted tracked file', 'gone.ts', false],
    ['Syncthing marker', '.stignore', false],
    ['file in a Syncthing folder', '.stversions/old.ts', false],
    ['Syncthing temporary file', 'src/.syncthing.untracked.ts.tmp', false],
    ['conflict copy', 'src/tracked.sync-conflict-20240101-120000-ABCDEFG.ts', false],
    ['name the masker changes', 'ghp_A1b2C3d4E5f6G7h8.txt', false],
    ['name that is not UTF-8', 'bad-\ufffd.', false],
    ['path with three merge stages', 'conflict.txt', true],
    ['binary file', 'image.bin', true],
    ['file over 1 MiB', 'big.txt', true],
  ])('%s: %s is in the set %s', (_case, path, present) => {
    expect(fileSet.files.filter((file) => file.path === path)).toHaveLength(present ? 1 : 0);
  });

  it('sorts the files by path with their sizes and derives folders from them', () => {
    const paths = fileSet.files.map((file) => file.path);

    expect(paths).toEqual([...paths].sort());
    expect(fileSet.files.find((file) => file.path === 'big.txt')?.size).toBe(big.length);
    expect(fileSet.directories()).toEqual(['config', 'keys', 'src']);
  });

  it('serves the masked text with its line count, size and version', async () => {
    const text = 'password = "[secret]"\nline two\n';

    await expect(fileSet.read('src/untracked.ts')).resolves.toEqual({
      outcome: 'ok',
      path: 'src/untracked.ts',
      text,
      lineCount: 2,
      size: Buffer.byteLength('password = "hunter2"\nline two\n'),
      version: createHash('sha256').update(text).digest('hex').slice(0, 16),
    });
  });

  it.each([
    ['image.bin', 'binary', 4],
    ['latin1.txt', 'binary', 4],
    ['big.txt', 'too_large', CODE_CONTENT_MAX_BYTES + 1],
  ])('gives %s no content: %s', async (path, reason, size) => {
    await expect(fileSet.read(path)).resolves.toEqual({
      outcome: 'no_content',
      path,
      reason,
      size,
    });
  });

  it.each(['.env', 'outside-link', 'moved/file.ts', 'missing.ts', '../etc/passwd'])(
    'gives %s, a path outside the set, no content',
    async (path) => {
      await expect(fileSet.read(path)).resolves.toEqual({ outcome: 'unavailable', path });
    },
  );

  it('holds no absolute path in its answers', async () => {
    const answers = [fileSet, fileSet.directories(), await fileSet.read('src/tracked.ts')];

    expect(JSON.stringify(answers)).not.toContain(root);
  });
});

describe('CodeReadingService root and inventory', () => {
  it('refuses a project folder inside a parent repository', async () => {
    const parent = repository({ 'top.ts': 'top\n', 'sub/inner.ts': 'inner\n' });

    await expect(service(join(parent, 'sub')).open('p', null)).resolves.toEqual({
      outcome: 'not_a_git_repository',
    });
  });

  it('resolves a root under a linked path', async () => {
    const real = repository({ 'a.ts': 'a\n' });
    const link = join(tempDir('code-link-'), 'project');
    symlinkSync(real, link);

    expect((await openSet(service(link))).files).toEqual([{ path: 'a.ts', size: 2 }]);
  });

  it('reads a track checkout instead of Main', async () => {
    const main = repository({ 'a.ts': 'a\n' });
    const checkout = join(tempDir('code-track-'), 'track');
    git(main, 'worktree', 'add', '-q', '-b', 'track', checkout);
    write(checkout, 'track-only.ts', 'track\n');
    write(main, 'main-only.ts', 'main\n');

    const fileSet = await openSet(
      service(main, { worktrees: [{ trackId: 't', path: checkout }] }),
      't',
    );

    expect(fileSet.files.map((file) => file.path)).toEqual(['a.ts', 'track-only.ts']);
  });

  it('gives an inactive track track_unavailable', async () => {
    const main = repository({ 'a.ts': 'a\n' });

    await expect(service(main, { track: { status: 'removing' } }).open('p', 't')).resolves.toEqual({
      outcome: 'track_unavailable',
    });
  });

  it('limits the inventory to a glob pattern', async () => {
    const root = repository({ 'src/a.ts': 'a\n', 'src/deep/b.ts': 'b\n', 'c.ts': 'c\n' });

    const fileSet = await openSet(service(root), null, 'src/**/*.ts');

    expect(fileSet.files.map((file) => file.path)).toEqual(['src/a.ts', 'src/deep/b.ts']);
  });

  it.each(['', '../x', '/etc/*', ':(top)*', 'a\nb'])(
    'refuses the pattern %j before Git runs',
    async (pattern) => {
      const root = repository({ 'a.ts': 'a\n' });

      await expect(service(root).open('p', null, { pattern })).resolves.toEqual({
        outcome: 'invalid_pattern',
      });
    },
  );

  it('fails the call without paths or Git output when the inventory fails', async () => {
    const root = repository({ 'a.ts': 'a\n' });
    writeFileSync(join(root, '.git', 'index'), 'not an index');
    logger.warn.mockClear();

    const failure = await service(root)
      .open('p', null)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CodeReadingError);
    const visible = JSON.stringify([
      (failure as CodeReadingError).message,
      (failure as CodeReadingError).details,
      logger.warn.mock.calls,
    ]);
    expect(visible).not.toContain(root);
    expect(visible).not.toMatch(/index file|fatal|signature/i);
    expect(logger.warn).toHaveBeenCalled();
  });

  it('gives a file swapped for a link after the set was built no content', async () => {
    const root = repository({ 'a.ts': 'a\n', 'b.ts': 'b\n' });
    const fileSet = await openSet(service(root));
    unlinkSync(join(root, 'a.ts'));
    symlinkSync(join(root, 'b.ts'), join(root, 'a.ts'));

    await expect(fileSet.read('a.ts')).resolves.toEqual({ outcome: 'unavailable', path: 'a.ts' });
  });
});
