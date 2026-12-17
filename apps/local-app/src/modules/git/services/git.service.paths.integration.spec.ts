import { Test } from '@nestjs/testing';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { ChildProcessExecutor } from '../../terminal/services/process-executor/child-process-executor';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import { GitService } from './git.service';

// Only Git itself exercises path quoting, header separators and the user's prefix configuration.
describe('GitService patch paths', () => {
  let root: string;
  let service: GitService;
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const write = (name: string, content: string) => writeFileSync(join(root, name), content + '\n');

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'review-paths-'));
    git('init', '-q');
    git('config', 'user.name', 'Reviewer');
    git('config', 'user.email', 'reviewer@example.test');
    git('config', 'commit.gpgsign', 'false');
    git('config', 'core.hooksPath', join(root, '.git', 'disabled-hooks'));
    git('config', 'core.quotePath', 'true');
    const module = await Test.createTestingModule({
      providers: [
        GitService,
        {
          provide: STORAGE_SERVICE,
          useValue: { getProject: async () => ({ id: 'p', rootPath: root }) },
        },
        { provide: ProcessExecutor, useValue: new ChildProcessExecutor() },
      ],
    }).compile();
    service = module.get(GitService);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('uses the same UTF-8 paths in all file lists and patches', async () => {
    write('shared.txt', 'base');
    write('niño.txt', 'base');
    git('add', '.');
    git('commit', '-qm', 'base');
    write('shared.txt', 'shared');
    write('niño.txt', 'unstaged');
    write('été.txt', 'staged');
    git('add', 'été.txt');
    write('café.txt', 'untracked');

    const data = await service.getWorkingTreeData('p');
    expect(data.changes).toEqual({
      staged: [expect.objectContaining({ path: 'été.txt', additions: 1 })],
      unstaged: expect.arrayContaining([
        expect.objectContaining({ path: 'niño.txt', additions: 1 }),
      ]),
      untracked: ['café.txt'],
    });
    for (const name of ['été.txt', 'niño.txt', 'café.txt', 'shared.txt']) {
      expect(data.diff).toContain(`+++ b/${name}\n`);
    }
    await expect(service.getWorkingTreeChanges('p')).resolves.toEqual(data.changes);
    await expect(service.getWorkingTreeDiff('p')).resolves.toMatchObject({ diff: data.diff });
    git('add', '.');
    git('commit', '-qm', 'changes');
    const sha = git('rev-parse', 'HEAD');
    const files = await service.getChangedFiles('p', 'HEAD^', 'HEAD');
    expect(files.map(({ path }) => path).sort()).toEqual([
      'café.txt',
      'niño.txt',
      'shared.txt',
      'été.txt',
    ]);
    await expect(service.getCommitChangedFiles('p', sha)).resolves.toEqual(files);
    for (const diff of [
      await service.getCommitDiff('p', sha),
      await service.getDiff('p', 'HEAD^', 'HEAD'),
    ]) {
      for (const { path } of files) expect(diff).toContain(`+++ b/${path}\n`);
    }
  });

  it.each([
    ['My File.txt', 'diff.noprefix'],
    ['file.txt', 'diff.noprefix'],
    ['My File.txt', 'diff.mnemonicPrefix'],
  ])('keeps standard prefixes on every patch for %s with %s set', async (name, setting) => {
    git('config', setting, 'true');
    git('commit', '--allow-empty', '-qm', 'base');
    const header = name.includes(' ') ? name + '\t' : name;
    write(name, 'added');
    const untracked = await service.getWorkingTreeData('p');
    expect(untracked.changes.untracked).toEqual([name]);
    expect(untracked.diff).toContain(`--- /dev/null\n+++ b/${header}\n`);

    git('add', '--', name);
    git('commit', '-qm', 'add file');
    write(name, 'edited');
    const unstaged = await service.getWorkingTreeData('p', 'unstaged');
    git('add', '--', name);
    const staged = await service.getWorkingTreeData('p', 'staged');
    git('commit', '-qm', 'edit file');
    const sha = git('rev-parse', 'HEAD');
    for (const diff of [
      unstaged.diff,
      staged.diff,
      await service.getCommitDiff('p', sha),
      await service.getDiff('p', 'HEAD^', 'HEAD'),
    ]) {
      expect(diff).toContain(`--- a/${header}\n+++ b/${header}\n`);
      expect(diff).toContain('+edited');
    }
    expect(git('config', '--get', setting)).toBe('true');
  });

  it('preserves spaces at the edges of a path when enumerating files', async () => {
    const name = ' padded.txt ';
    write(name, 'added');
    expect((await service.getWorkingTreeData('p')).changes.untracked).toEqual([name]);
    git('add', '--', name);
    expect((await service.getWorkingTreeChanges('p')).staged).toEqual([
      expect.objectContaining({ path: name, additions: 1 }),
    ]);
  });

  it('lists all 51 untracked files but generates only the first 50 patches', async () => {
    const names = Array.from(
      { length: 51 },
      (_, i) => `file-${String(i + 1).padStart(2, '0')}.txt`,
    );
    for (const name of names) write(name, name);
    const data = await service.getWorkingTreeData('p');
    expect(data.changes.untracked).toEqual(names);
    expect(data).toMatchObject({
      untrackedDiffsCapped: true,
      untrackedTotal: 51,
      untrackedProcessed: 50,
    });
    expect(data.diff.match(/^\+\+\+ b\/.+$/gm)).toEqual(
      names.slice(0, 50).map((name) => '+++ b/' + name),
    );
  });
});
