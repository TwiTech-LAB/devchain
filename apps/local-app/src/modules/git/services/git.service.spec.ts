import { Test, TestingModule } from '@nestjs/testing';
import { GitService } from './git.service';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { ValidationError, IOError } from '../../../common/errors/error-types';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  createMockTrack,
  createMockTrackWorktree,
  createTrackCheckoutFixture,
} from '../../../../test/factories/track';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import { FakeProcessExecutor } from '../../terminal/services/process-executor/fake-process-executor';

// Mock fs module
jest.mock('fs', () => ({
  ...jest.requireActual('fs'),
  existsSync: jest.fn(),
  statSync: jest.fn(),
}));

const mockExistsSync = existsSync as jest.MockedFunction<typeof existsSync>;
const mockStatSync = statSync as jest.MockedFunction<typeof statSync>;

const gitCommand = [
  'git',
  '-c',
  'core.quotePath=false',
  '-c',
  'diff.noprefix=false',
  '-c',
  'diff.mnemonicPrefix=false',
];

describe('GitService', () => {
  let service: GitService;
  let fakeExecutor: FakeProcessExecutor;
  let mockStorage: {
    getProject: jest.Mock;
    getTrack: jest.Mock;
    listWorktrees: jest.Mock;
  };

  const mockProject = {
    id: 'project-1',
    rootPath: '/home/user/my-project',
    name: 'Test Project',
  };

  beforeEach(async () => {
    mockStorage = {
      getProject: jest.fn().mockResolvedValue(mockProject),
      getTrack: jest.fn(),
      listWorktrees: jest.fn(),
    };

    fakeExecutor = new FakeProcessExecutor();
    fakeExecutor.setDefaultResponse({ type: 'success', stdout: '' });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GitService,
        {
          provide: STORAGE_SERVICE,
          useValue: mockStorage,
        },
        {
          provide: ProcessExecutor,
          useValue: fakeExecutor,
        },
      ],
    }).compile();

    service = module.get<GitService>(GitService);
  });

  afterEach(() => {
    fakeExecutor.reset();
    jest.resetAllMocks();
  });

  describe('validation', () => {
    it('should throw ValidationError if project is not a git repository', async () => {
      mockExistsSync.mockReturnValue(false);

      await expect(service.resolveRef('project-1', 'main')).rejects.toThrow(ValidationError);
      await expect(service.resolveRef('project-1', 'main')).rejects.toThrow(
        'Project is not a git repository',
      );
    });

    it('should throw ValidationError for paths outside project root', async () => {
      await expect(
        service.getFileContent('project-1', 'main', '../../../etc/passwd'),
      ).rejects.toThrow(ValidationError);
      await expect(
        service.getFileContent('project-1', 'main', '../../../etc/passwd'),
      ).rejects.toThrow('File path is outside project root');
    });

    it('should accept paths within project root', async () => {
      mockExistsSync.mockReturnValue(true);
      fakeExecutor.enqueueResponse({ type: 'success', stdout: 'file content' });

      // This should not throw ValidationError for a valid path within project
      const result = await service.getFileContent('project-1', 'main', 'src/index.ts');
      expect(result).toBe('file content');
    });

    it('should reject paths that share prefix but are outside project root', async () => {
      await expect(
        service.getFileContent('project-1', 'main', '/home/user/my-project2/evil.ts'),
      ).rejects.toThrow(ValidationError);
      await expect(
        service.getFileContent('project-1', 'main', '/home/user/my-project2/evil.ts'),
      ).rejects.toThrow('File path is outside project root');
    });
  });

  // The fake process boundary verifies ref admission and exact argv without running git.
  describe.each([
    {
      name: 'resolveRef',
      invoke: (ref: string) => service.resolveRef('project-1', ref),
      argv: (ref: string) => [[...gitCommand, 'rev-parse', ref]],
    },
    {
      name: 'listCommits',
      invoke: (ref: string) => service.listCommits('project-1', { ref }),
      argv: (ref: string) => [
        [...gitCommand, 'log', '--format=%H%x00%s%x00%an%x00%ae%x00%aI', '-n50', ref],
      ],
    },
    {
      name: 'getDiff base',
      invoke: (ref: string) => service.getDiff('project-1', ref, 'HEAD'),
      argv: (ref: string) => [[...gitCommand, 'diff', ref, 'HEAD']],
    },
    {
      name: 'getDiff head',
      invoke: (ref: string) => service.getDiff('project-1', 'HEAD', ref),
      argv: (ref: string) => [[...gitCommand, 'diff', 'HEAD', ref]],
    },
    {
      name: 'getChangedFiles base',
      invoke: (ref: string) => service.getChangedFiles('project-1', ref, 'HEAD'),
      argv: (ref: string) => [
        [...gitCommand, 'diff', '--numstat', ref, 'HEAD'],
        [...gitCommand, 'diff', '--name-status', ref, 'HEAD'],
      ],
    },
    {
      name: 'getChangedFiles head',
      invoke: (ref: string) => service.getChangedFiles('project-1', 'HEAD', ref),
      argv: (ref: string) => [
        [...gitCommand, 'diff', '--numstat', 'HEAD', ref],
        [...gitCommand, 'diff', '--name-status', 'HEAD', ref],
      ],
    },
    {
      name: 'getFileContent',
      invoke: (ref: string) => service.getFileContent('project-1', ref, 'src/index.ts'),
      argv: (ref: string) => [[...gitCommand, 'show', `${ref}:src/index.ts`]],
    },
  ])('$name ref admission', ({ invoke, argv }) => {
    beforeEach(() => mockExistsSync.mockReturnValue(true));

    it.each(['--output=/tmp/x', '-n1', '-'])(
      'rejects %s before any git preparation or execution',
      async (ref) => {
        await expect(invoke(ref)).rejects.toThrow(ValidationError);
        expect(mockStorage.getProject).not.toHaveBeenCalled();
        expect(fakeExecutor.calls).toEqual([]);
      },
    );

    it.each(['HEAD', 'main', 'feature/x', 'HEAD~1', `${'a'.repeat(40)}^`, 'a'.repeat(40)])(
      'preserves argv for %s',
      async (ref) => {
        await invoke(ref);
        expect(fakeExecutor.calls.map((call) => call.argv)).toEqual(argv(ref));
      },
    );
  });

  it('defaults listCommits to HEAD without changing git arguments', async () => {
    mockExistsSync.mockReturnValue(true);
    await service.listCommits('project-1');
    expect(fakeExecutor.calls.map((call) => call.argv)).toEqual([
      [...gitCommand, 'log', '--format=%H%x00%s%x00%an%x00%ae%x00%aI', '-n50', 'HEAD'],
    ]);
  });

  describe('isGitRepository', () => {
    it('should return true if .git directory exists', async () => {
      mockExistsSync.mockReturnValue(true);

      const result = await service.isGitRepository('project-1');

      expect(result).toBe(true);
      expect(mockExistsSync).toHaveBeenCalledWith('/home/user/my-project/.git');
    });

    it('should return false if .git directory does not exist', async () => {
      mockExistsSync.mockReturnValue(false);

      const result = await service.isGitRepository('project-1');

      expect(result).toBe(false);
    });

    it('should return false if project does not exist', async () => {
      mockStorage.getProject.mockRejectedValue(new Error('Project not found'));

      const result = await service.isGitRepository('project-1');

      expect(result).toBe(false);
    });
  });

  describe('getWorkingTreeChanges', () => {
    beforeEach(() => {
      mockExistsSync.mockReturnValue(true);
    });

    it('should return staged, unstaged, and untracked files', async () => {
      fakeExecutor.enqueueResponse(
        { type: 'success', stdout: '10\t5\tsrc/file1.ts\n' }, // staged numstat
        { type: 'success', stdout: 'M\tsrc/file1.ts\n' }, // staged name-status
        { type: 'success', stdout: '3\t2\tsrc/file2.ts\n' }, // unstaged numstat
        { type: 'success', stdout: 'M\tsrc/file2.ts\n' }, // unstaged name-status
        { type: 'success', stdout: 'new-file.ts\nanother-file.ts\n' }, // untracked
      );

      const result = await service.getWorkingTreeChanges('project-1');

      expect(result.staged).toHaveLength(1);
      expect(result.staged[0]).toEqual({
        path: 'src/file1.ts',
        status: 'modified',
        additions: 10,
        deletions: 5,
      });
      expect(result.unstaged).toHaveLength(1);
      expect(result.unstaged[0]).toEqual({
        path: 'src/file2.ts',
        status: 'modified',
        additions: 3,
        deletions: 2,
      });
      expect(result.untracked).toEqual(['new-file.ts', 'another-file.ts']);
    });

    it('should return empty arrays when working tree is clean', async () => {
      // default response is { type: 'success', stdout: '' }

      const result = await service.getWorkingTreeChanges('project-1');

      expect(result.staged).toEqual([]);
      expect(result.unstaged).toEqual([]);
      expect(result.untracked).toEqual([]);
    });

    it.each([
      { filter: 'staged', file: 'src/file1.ts', stat: '10\t5\tsrc/file1.ts\n' },
      { filter: 'unstaged', file: 'src/file2.ts', stat: '3\t2\tsrc/file2.ts\n' },
    ] as const)('filters working tree changes to $filter', async ({ filter, file, stat }) => {
      fakeExecutor.enqueueResponse(
        { type: 'success', stdout: stat },
        { type: 'success', stdout: 'M\t' + file + '\n' },
      );
      const result = await service.getWorkingTreeChanges('project-1', filter);
      expect(result[filter]).toHaveLength(1);
      expect(result[filter === 'staged' ? 'unstaged' : 'staged']).toEqual([]);
      expect(result.untracked).toEqual([]);
    });
  });

  describe('getWorkingTreeData', () => {
    const checkout = createTrackCheckoutFixture();
    const track = createMockTrack({ projectId: mockProject.id });
    async function registerCheckout() {
      const path = await checkout.create();
      mockStorage.getTrack.mockResolvedValue(track);
      mockStorage.listWorktrees.mockResolvedValue([createMockTrackWorktree(track, path)]);
      return path;
    }

    afterEach(() => checkout.cleanup());

    beforeEach(() => {
      mockExistsSync.mockReturnValue(true);
      mockStatSync.mockReturnValue({ size: 1000 } as ReturnType<typeof statSync>);
    });

    it.each(['Main', 'track'])(
      'reads %s with one ls-files call and no optional locks',
      async (scope) => {
        const cwd = scope === 'track' ? await registerCheckout() : mockProject.rootPath;
        fakeExecutor.enqueueResponse(
          { type: 'success', stdout: '10\t5\tsrc/file1.ts\n' }, // staged numstat
          { type: 'success', stdout: 'M\tsrc/file1.ts\n' }, // staged name-status
          { type: 'success', stdout: 'diff --git a/staged.ts b/staged.ts\n...\n' }, // staged diff
          { type: 'success', stdout: '3\t2\tsrc/file2.ts\n' }, // unstaged numstat
          { type: 'success', stdout: 'M\tsrc/file2.ts\n' }, // unstaged name-status
          { type: 'success', stdout: 'diff --git a/unstaged.ts b/unstaged.ts\n...\n' }, // unstaged diff
          { type: 'success', stdout: 'new-file.ts\n' }, // ls-files --others
          { type: 'success', stdout: '10\t0\tnew-file.ts\n' }, // binary check
          { type: 'failure', exitCode: 1, stdout: 'diff --git a/new-file.ts b/new-file.ts\n...\n' }, // diff --no-index (exit 1)
        );

        const result = await service.getWorkingTreeData(
          'project-1',
          'all',
          scope === 'track' ? track.id : undefined,
        );

        // Verify changes
        expect(result.changes.staged).toHaveLength(1);
        expect(result.changes.staged[0].path).toBe('src/file1.ts');
        expect(result.changes.unstaged).toHaveLength(1);
        expect(result.changes.unstaged[0].path).toBe('src/file2.ts');
        expect(result.changes.untracked).toEqual(['new-file.ts']);

        // Verify diff contains all parts
        expect(result.diff).toContain('staged.ts');
        expect(result.diff).toContain('unstaged.ts');
        expect(result.diff).toContain('new-file.ts');
        expect(fakeExecutor.calls).toHaveLength(9);
        for (const call of fakeExecutor.calls) {
          expect(call.cwd).toBe(cwd);
          expect(call.env?.GIT_OPTIONAL_LOCKS).toBe('0');
          expect(call.env?.PATH).toBe(process.env.PATH);
          expect(call.env?.HOME).toBe(process.env.HOME);
        }

        // Verify ls-files was called only ONCE
        const lsFilesCalls = fakeExecutor.calls.filter((call) => call.argv.includes('ls-files'));
        expect(lsFilesCalls).toHaveLength(1);
      },
    );

    it.each([
      ['unstaged diff', 3],
      ['untracked list', 6],
      ['binary check', 7],
      ['untracked diff', 8],
    ] as const)('propagates a track Git error during the %s', async (_, failedCall) => {
      await registerCheckout();
      for (let i = 0; i < failedCall; i++) {
        fakeExecutor.enqueueResponse({ type: 'success', stdout: i === 6 ? 'new-file.ts\n' : '' });
      }
      fakeExecutor.enqueueResponse({ type: 'failure', exitCode: 128 });
      await expect(service.getWorkingTreeData(mockProject.id, 'all', track.id)).rejects.toThrow(
        IOError,
      );
    });

    it('should handle filter=staged without calling ls-files', async () => {
      fakeExecutor.enqueueResponse(
        { type: 'success', stdout: '10\t5\tsrc/file1.ts\n' },
        { type: 'success', stdout: 'M\tsrc/file1.ts\n' },
        { type: 'success', stdout: 'diff --git a/staged.ts\n' },
      );

      const result = await service.getWorkingTreeData('project-1', 'staged');

      expect(result.changes.staged).toHaveLength(1);
      expect(result.changes.unstaged).toEqual([]);
      expect(result.changes.untracked).toEqual([]);

      // ls-files should NOT be called for staged filter
      const lsFilesCalls = fakeExecutor.calls.filter((call) => call.argv.includes('ls-files'));
      expect(lsFilesCalls).toHaveLength(0);
    });
  });

  describe('getWorkingTreeDiff', () => {
    beforeEach(() => {
      mockExistsSync.mockReturnValue(true);
      mockStatSync.mockReturnValue({ size: 1000 } as ReturnType<typeof statSync>);
    });

    it('should return combined staged and unstaged diff', async () => {
      fakeExecutor.enqueueResponse(
        { type: 'success', stdout: 'diff --git a/staged.ts b/staged.ts\n...\n' },
        { type: 'success', stdout: 'diff --git a/unstaged.ts b/unstaged.ts\n...\n' },
        { type: 'success', stdout: '' }, // ls-files --others
      );

      const result = await service.getWorkingTreeDiff('project-1');

      expect(result.diff).toContain('staged.ts');
      expect(result.diff).toContain('unstaged.ts');
      expect(result.untrackedDiffsCapped).toBe(false);
    });

    it('should include untracked file diffs when filter is all', async () => {
      fakeExecutor.enqueueResponse(
        { type: 'success', stdout: '' }, // staged diff
        { type: 'success', stdout: '' }, // unstaged diff
        { type: 'success', stdout: 'new-file.ts\n' }, // ls-files --others
        { type: 'success', stdout: '10\t0\tnew-file.ts\n' }, // binary check
        {
          type: 'failure',
          exitCode: 1,
          stdout:
            'diff --git a/new-file.ts b/new-file.ts\nnew file mode 100644\n--- /dev/null\n+++ b/new-file.ts\n@@ -0,0 +1 @@\n+content\n',
        },
      );

      const result = await service.getWorkingTreeDiff('project-1');

      expect(result.diff).toContain('new-file.ts');
      expect(result.diff).toContain('new file mode');
      expect(result.untrackedTotal).toBe(1);
      expect(result.untrackedProcessed).toBe(1);
      expect(result.untrackedDiffsCapped).toBe(false);
    });

    it('should generate placeholder diff for binary untracked files', async () => {
      fakeExecutor.enqueueResponse(
        { type: 'success', stdout: '' }, // staged
        { type: 'success', stdout: '' }, // unstaged
        { type: 'success', stdout: 'image.png\n' }, // ls-files --others
        { type: 'success', stdout: '-\t-\timage.png\n' }, // binary detection
      );

      const result = await service.getWorkingTreeDiff('project-1');

      expect(result.diff).toContain('image.png');
      expect(result.diff).toContain('Binary file');
    });

    it('should generate placeholder diff for large untracked files', async () => {
      // Mock large file (2MB)
      mockStatSync.mockReturnValue({ size: 2 * 1024 * 1024 } as ReturnType<typeof statSync>);

      fakeExecutor.enqueueResponse(
        { type: 'success', stdout: '' }, // staged
        { type: 'success', stdout: '' }, // unstaged
        { type: 'success', stdout: 'large-file.ts\n' }, // ls-files --others
      );

      const result = await service.getWorkingTreeDiff('project-1');

      expect(result.diff).toContain('large-file.ts');
      expect(result.diff).toContain('File too large');
      expect(result.diff).toContain('2.00MB');
    });

    it.each(['staged', 'unstaged'] as const)(
      'omits untracked diff reads for %s',
      async (filter) => {
        fakeExecutor.enqueueResponse({
          type: 'success',
          stdout: 'diff --git a/' + filter + '.ts b/' + filter + '.ts\n...\n',
        });
        const result = await service.getWorkingTreeDiff('project-1', filter);
        expect(fakeExecutor.calls).toHaveLength(1);
        expect(result.diff).toContain(filter + '.ts');
      },
    );

    it('should skip untracked files that no longer exist', async () => {
      fakeExecutor.enqueueResponse(
        { type: 'success', stdout: '' }, // staged
        { type: 'success', stdout: '' }, // unstaged
        { type: 'success', stdout: 'deleted-file.ts\n' }, // ls-files --others
      );

      // File no longer exists (deleted after ls-files ran)
      mockExistsSync.mockImplementation((path) => {
        if (typeof path === 'string' && path.includes('deleted-file.ts')) {
          return false;
        }
        return true; // .git exists
      });

      const result = await service.getWorkingTreeDiff('project-1');

      // Should not contain the deleted file
      expect(result.diff).not.toContain('deleted-file.ts');
    });

    it('should skip file gracefully when exit code 2 occurs (IOError caught per-file)', async () => {
      fakeExecutor.enqueueResponse(
        { type: 'success', stdout: '' }, // staged diff
        { type: 'success', stdout: '' }, // unstaged diff
        { type: 'success', stdout: 'problem-file.ts\n' }, // ls-files
        { type: 'success', stdout: '10\t0\tproblem-file.ts\n' }, // binary check
        { type: 'failure', exitCode: 2, stderr: 'fatal: unable to read file' }, // diff --no-index exit 2
      );

      // Method completes without throwing (per-file errors are caught)
      const result = await service.getWorkingTreeDiff('project-1');

      // File was counted but its diff was not included (skipped due to error)
      expect(result.untrackedTotal).toBe(1);
      expect(result.untrackedProcessed).toBe(1);
      expect(result.diff).toBe(''); // No diff because the file errored
    });
  });

  describe('getCommitDiff', () => {
    beforeEach(() => {
      mockExistsSync.mockReturnValue(true);
    });

    it('should return diff for a valid commit', async () => {
      fakeExecutor.enqueueResponse({
        type: 'success',
        stdout: 'diff --git a/file.ts b/file.ts\n+++ added line\n',
      });

      const result = await service.getCommitDiff('project-1', 'abc1234');

      expect(result).toContain('diff --git');
      expect(fakeExecutor.calls[0].argv).toEqual([...gitCommand, 'show', 'abc1234', '--format=']);
    });

    it('should throw ValidationError for invalid SHA format', async () => {
      await expect(service.getCommitDiff('project-1', 'invalid!sha')).rejects.toThrow(
        ValidationError,
      );
      await expect(service.getCommitDiff('project-1', 'invalid!sha')).rejects.toThrow(
        'Invalid commit SHA',
      );
    });

    it('should accept full 40-char SHA', async () => {
      fakeExecutor.enqueueResponse({ type: 'success', stdout: 'diff content' });

      const sha = 'a'.repeat(40);
      await expect(service.getCommitDiff('project-1', sha)).resolves.toBeDefined();
    });
  });

  describe('getCommitChangedFiles', () => {
    beforeEach(() => {
      mockExistsSync.mockReturnValue(true);
    });

    it('should return changed files for a commit', async () => {
      fakeExecutor.enqueueResponse(
        { type: 'success', stdout: '15\t3\tsrc/component.tsx\n' }, // numstat
        { type: 'success', stdout: 'A\tsrc/component.tsx\n' }, // name-status
      );

      const result = await service.getCommitChangedFiles('project-1', 'abc1234');

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        path: 'src/component.tsx',
        status: 'added',
        additions: 15,
        deletions: 3,
      });
    });

    it('should throw ValidationError for invalid SHA', async () => {
      await expect(service.getCommitChangedFiles('project-1', '../../../')).rejects.toThrow(
        ValidationError,
      );
    });
  });

  describe('line parsing edge cases (CRLF handling)', () => {
    beforeEach(() => {
      mockExistsSync.mockReturnValue(true);
      mockStatSync.mockReturnValue({ size: 1000 } as ReturnType<typeof statSync>);
    });

    it.each([
      {
        name: 'CRLF',
        list: 'file1.ts\r\nfile2.ts\r\nfile3.ts\r\n',
        files: ['file1.ts', 'file2.ts', 'file3.ts'],
      },
      { name: 'empty lines', list: 'file1.ts\n\nfile2.ts\n\n', files: ['file1.ts', 'file2.ts'] },
    ])('normalizes $name in the untracked list', async ({ list, files }) => {
      fakeExecutor.enqueueResponse(
        { type: 'success', stdout: '' },
        { type: 'success', stdout: '' },
        { type: 'success', stdout: list },
        ...files.flatMap((file) => [
          { type: 'success' as const, stdout: '10\t0\t' + file + '\n' },
          {
            type: 'failure' as const,
            exitCode: 1,
            stdout: 'diff --git a/' + file + ' b/' + file + '\n+content\n',
          },
        ]),
      );
      const result = await service.getWorkingTreeDiff('project-1');
      expect(result.untrackedTotal).toBe(files.length);
      expect(result.diff).not.toContain('\r');
    });

    it('should handle CRLF in getWorkingTreeChanges untracked files', async () => {
      fakeExecutor.enqueueResponse(
        { type: 'success', stdout: '' }, // staged numstat
        { type: 'success', stdout: '' }, // staged name-status
        { type: 'success', stdout: '' }, // unstaged numstat
        { type: 'success', stdout: '' }, // unstaged name-status
        { type: 'success', stdout: 'new-file.ts\r\nanother-file.ts\r\n' }, // untracked
      );

      const result = await service.getWorkingTreeChanges('project-1');

      expect(result.untracked).toEqual(['new-file.ts', 'another-file.ts']);
      expect(result.untracked).not.toContain('');
    });

    it('should handle CRLF in changed files parsing', async () => {
      fakeExecutor.enqueueResponse(
        { type: 'success', stdout: '10\t5\tsrc/file1.ts\r\n3\t2\tsrc/file2.ts\r\n' }, // numstat
        { type: 'success', stdout: 'M\tsrc/file1.ts\r\nA\tsrc/file2.ts\r\n' }, // name-status
      );

      const result = await service.getCommitChangedFiles('project-1', 'abc1234');

      expect(result).toHaveLength(2);
      expect(result[0].path).toBe('src/file1.ts');
      expect(result[1].path).toBe('src/file2.ts');
    });
  });

  describe('execGit exit code handling', () => {
    // Git exit codes: 0 = success, 1 = diff found (not an error), 2+ = real error
    // allowNonZero option should only tolerate exit code 1, not 2+

    it('should throw IOError for exit code 2 even with allowNonZero and stdout present', async () => {
      mockExistsSync.mockReturnValue(true);
      mockStorage.getProject.mockResolvedValueOnce({ rootPath: '/project' });

      fakeExecutor.enqueueResponse({
        type: 'failure',
        exitCode: 2,
        stdout: 'some output that should be ignored',
        stderr: 'fatal: some error',
      });

      await expect(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- accessing private method for testing
        (service as any).execGit(
          'project-id',
          ['diff', '--no-index', '--', '/dev/null', 'file.txt'],
          { allowNonZero: true },
        ),
      ).rejects.toThrow(IOError);
    });

    it('should NOT throw for exit code 1 when allowNonZero is true', async () => {
      mockExistsSync.mockReturnValue(true);
      mockStorage.getProject.mockResolvedValueOnce({ rootPath: '/project' });

      fakeExecutor.enqueueResponse({
        type: 'failure',
        exitCode: 1,
        stdout: 'diff --git a/file.txt b/file.txt\n-old\n+new',
        stderr: '',
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- accessing private method for testing
      const result = await (service as any).execGit('project-id', ['diff'], {
        allowNonZero: true,
      });
      expect(result).toContain('diff --git');
    });

    it('should throw IOError for exit code 128 (fatal git error)', async () => {
      mockExistsSync.mockReturnValue(true);
      mockStorage.getProject.mockResolvedValueOnce({ rootPath: '/project' });

      fakeExecutor.enqueueResponse({
        type: 'failure',
        exitCode: 128,
        stdout: '',
        stderr: 'fatal: not a git repository',
      });

      await expect(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- accessing private method for testing
        (service as any).execGit('project-id', ['status'], { allowNonZero: true }),
      ).rejects.toThrow(IOError);

      mockExistsSync.mockReturnValue(true);
      mockStorage.getProject.mockResolvedValueOnce({ rootPath: '/project' });

      fakeExecutor.enqueueResponse({
        type: 'failure',
        exitCode: 128,
        stdout: '',
        stderr: 'fatal: not a git repository',
      });

      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- accessing private method for testing
        await (service as any).execGit('project-id', ['status'], { allowNonZero: true });
      } catch (err) {
        expect((err as IOError).details).toMatchObject({ code: 128 });
      }
    });
  });

  describe('ownership guard helpers', () => {
    beforeEach(() => {
      mockExistsSync.mockReturnValue(true);
    });

    it('parses the installed git version', async () => {
      fakeExecutor.enqueueResponse({ type: 'success', stdout: 'git version 2.43.0\n' });

      await expect(service.getVersion('project-1')).resolves.toEqual({
        major: 2,
        minor: 43,
        patch: 0,
      });
      expect(fakeExecutor.calls[0].argv).toEqual([...gitCommand, '--version']);
    });

    it('throws IOError when the version output cannot be parsed', async () => {
      fakeExecutor.enqueueResponse({ type: 'success', stdout: 'some other tool 1.0\n' });

      await expect(service.getVersion('project-1')).rejects.toThrow(IOError);
    });

    it('reads a config value and returns null when the key is unset', async () => {
      fakeExecutor.enqueueResponse({ type: 'success', stdout: '/custom/hooks\n' });

      await expect(service.getConfigValue('project-1', 'core.hooksPath')).resolves.toBe(
        '/custom/hooks',
      );

      // `git config --get <unset>` exits 1 with empty output.
      fakeExecutor.enqueueResponse({ type: 'failure', exitCode: 1, stdout: '' });

      await expect(service.getConfigValue('project-1', 'core.hooksPath')).resolves.toBeNull();
    });

    it('rejects config keys that are not dotted section.name pairs', async () => {
      await expect(service.getConfigValue('project-1', '--upload-pack')).rejects.toThrow(
        ValidationError,
      );
      expect(fakeExecutor.calls).toHaveLength(0);
    });

    it('resolves HEAD to its commit and to null when unborn', async () => {
      fakeExecutor.enqueueResponse({ type: 'success', stdout: 'a1b2c3d4e5f6\n' });

      await expect(service.mirroredHead('project-1')).resolves.toBe('a1b2c3d4e5f6');

      // An unborn HEAD makes `rev-parse --verify --quiet` exit 1 with no output.
      fakeExecutor.enqueueResponse({ type: 'failure', exitCode: 1, stdout: '' });

      await expect(service.mirroredHead('project-1')).resolves.toBeNull();
    });

    it('propagates hard rev-parse failures from mirroredHead', async () => {
      fakeExecutor.enqueueResponse({
        type: 'failure',
        exitCode: 128,
        stderr: 'fatal: not a git repository',
      });

      await expect(service.mirroredHead('project-1')).rejects.toThrow(IOError);
    });

    it('signs the HEAD reflog by size and mtime, and returns null without one', async () => {
      const root = mkdtempSync(join(tmpdir(), 'git-reflog-'));
      try {
        await expect(service.headReflogSignature(root)).resolves.toBeNull();
        mkdirSync(join(root, '.git', 'logs'), { recursive: true });
        appendFileSync(join(root, '.git', 'logs', 'HEAD'), 'checkout\n');
        const first = await service.headReflogSignature(root);
        expect(first).toEqual({ size: 9, mtimeMs: expect.any(Number) });
        appendFileSync(join(root, '.git', 'logs', 'HEAD'), 'commit\n');
        await expect(service.headReflogSignature(root)).resolves.toMatchObject({ size: 16 });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('rebuilds the index from HEAD and tolerates a dirty worktree refresh', async () => {
      fakeExecutor.enqueueResponse({ type: 'success', stdout: 'a1b2c3d4e5f6\n' });
      fakeExecutor.enqueueResponse({ type: 'success', stdout: '' });
      // update-index --refresh exits 1 when files differ from the index.
      fakeExecutor.enqueueResponse({ type: 'failure', exitCode: 1, stdout: '' });

      await expect(service.refreshIndexFromHead('project-1')).resolves.toBeUndefined();

      expect(fakeExecutor.calls.map((call) => call.argv)).toEqual([
        [...gitCommand, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
        [...gitCommand, 'read-tree', 'HEAD'],
        [...gitCommand, 'update-index', '--refresh'],
      ]);
    });

    it('skips the index rebuild on an unborn HEAD', async () => {
      fakeExecutor.enqueueResponse({ type: 'failure', exitCode: 1, stdout: '' });

      await expect(service.refreshIndexFromHead('project-1')).resolves.toBeUndefined();

      expect(fakeExecutor.calls).toHaveLength(1);
    });
  });
});
