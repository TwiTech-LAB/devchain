import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { McpHttpController } from '../mcp/controllers/mcp-http.controller';
import { McpService } from '../mcp/services/mcp.service';
import { McpToolBindingRegistry } from '../mcp/services/mcp-tool-binding.registry';
import { createMcpToolBindingRegistryFixture } from '../mcp/services/testing/mcp-tool-binding-registry.fixture';
import type { StorageService } from '../storage/interfaces/storage.interface';
import type { SessionsService } from '../sessions/services/sessions.service';
import type {
  CreatedLane,
  ProjectCheckoutInspection,
  CommittedLane,
  MergedLane,
  LaneList,
  RemovedLane,
} from './worktrees.types';
import { FileSyncService } from '../file-sync/file-sync.service';
import { FakeFileSyncService } from '../file-sync/testing/fake-file-sync.service';
// Disposable real repositories are needed to prove worktree, commit, merge and ignore behavior;
// SQLite plus the actual Nest module also proves reservation rollback and provider wiring.
import { Test, type TestingModule } from '@nestjs/testing';
import crypto from 'node:crypto';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { createApiTestApp } from '../../common/test/api-test-app';
import { seedRemoteProject } from '../../common/test/remote-project.fixture';
import { TracksService } from '../tracks/tracks.service';
import { RemoteWorktreeGuard } from '../remotes/operations/remote-worktree-guard';
import { createTestDatabase } from '../../common/test/test-database.helper';
import { DB_CONNECTION } from '../storage/db/db.provider';
import { STORAGE_SERVICE } from '../storage/interfaces/storage.interface';
import { LocalStorageService } from '../storage/local/local-storage.service';
import { ProjectWriteGate } from '../storage/write-gate/project-write-gate';
import { resolveAgentWorkingFolder } from '../storage/models/agent-working-folder';
import { TeamsStore } from '../teams/storage/teams.store';
import { HooksConfigService } from '../hooks/services/hooks-config.service';
import { ChildProcessExecutor } from '../terminal/services/process-executor/child-process-executor';
import { ProcessExecutor } from '../terminal/services/process-executor/process-executor.port';
import { GitCoordinatorService } from '../remotes/git-coordinator/git-coordinator.service';
import { GitCoordinatorIndexService } from '../remotes/git-coordinator/git-coordinator-index.service';
import { GitCoordinatorStore } from '../remotes/git-coordinator/git-coordinator.store';
import * as hostApiKey from '../remotes/host-api-key';
import { projectWorktreesDir } from './track-removal';
import { ProjectGitMutex } from './project-git-mutex';
import { WorktreeGitRunner } from './worktree-git-runner';
import { WorktreesModule } from './worktrees.module';
import { WorktreesService } from './worktrees.service';

describe('WorktreesService real Git lanes', () => {
  let module: TestingModule;
  let mcpApp: NestFastifyApplication | undefined;
  let database: ReturnType<typeof createTestDatabase>;
  let service: WorktreesService;
  let files: FakeFileSyncService;
  let storage: LocalStorageService;
  let directory: string;
  let root: string;
  let projectId: string;
  let leadId: string;

  function git(path: string, ...args: string[]): string {
    return execFileSync('git', ['-C', path, '-c', 'commit.gpgsign=false', ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  }

  async function file(path: string, relative: string, contents: string): Promise<void> {
    const target = join(path, relative);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, contents);
  }

  async function epic(title: string) {
    return storage.createEpic({
      projectId,
      title,
      description: null,
      data: null,
      tags: [],
      statusId: (await storage.listStatuses(projectId)).items[0].id,
      agentId: leadId,
    });
  }

  async function track(slug = 'feature', branch = '', baseBranch = 'main') {
    return storage.createTrack({
      projectId,
      name: slug,
      slug,
      branch,
      baseBranch,
      baseSha: git(root, 'rev-parse', baseBranch),
      status: 'creating',
    });
  }

  async function trackCheckout(slug?: string) {
    const record = await track(slug);
    return service.createTrackCheckout(projectId, record.id);
  }

  async function commitFile(
    path: string,
    name: string,
    contents: string,
    forceAdd = false,
  ): Promise<string> {
    await file(path, name, contents);
    git(path, 'add', ...(forceAdd ? ['-f'] : []), '--', name);
    git(path, 'commit', '-m', name);
    return git(path, 'rev-parse', 'HEAD');
  }

  beforeEach(async () => {
    directory = await mkdtemp(join(os.tmpdir(), 'devchain-lanes-'));
    jest.spyOn(os, 'homedir').mockReturnValue(directory);
    jest.spyOn(hostApiKey, 'isClaimedHost').mockReturnValue(false);
    root = join(directory, 'root');
    await mkdir(root);
    git(root, 'init', '-b', 'main');
    git(root, 'config', 'user.name', 'Lane Tests');
    git(root, 'config', 'user.email', 'lanes@example.test');
    git(root, 'config', 'commit.gpgsign', 'false');
    git(root, 'config', 'core.hooksPath', join(directory, 'hooks'));
    await file(root, 'file.txt', 'base\n');
    await file(root, '.gitignore', 'node_modules/\n*.tsbuildinfo\n.env*\n');
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'base');
    database = createTestDatabase();
    files = new FakeFileSyncService();
    module = await Test.createTestingModule({ imports: [WorktreesModule] })
      .overrideProvider(FileSyncService)
      .useValue(files)
      .overrideProvider(DB_CONNECTION)
      .useValue(database.db)
      .overrideProvider(ProcessExecutor)
      .useClass(ChildProcessExecutor)
      .compile();
    service = module.get(WorktreesService);
    storage = module.get(STORAGE_SERVICE);
    projectId = (
      await storage.createProject({
        name: 'lane-test',
        rootPath: root,
        description: null,
        isTemplate: false,
      })
    ).id;
    const profile = await storage.createAgentProfile({ projectId, name: 'lead' });
    const provider = await storage.createProvider({ name: 'fixture' });
    const config = await storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId: provider.id,
      name: 'default',
      options: null,
      env: null,
    });
    leadId = (
      await storage.createAgent({
        projectId,
        profileId: profile.id,
        providerConfigId: config.id,
        name: 'Lead',
      })
    ).id;
    await module
      .get(TeamsStore)
      .createTeam({ projectId, name: 'Builders', teamLeadAgentId: leadId, memberAgentIds: [] });
  });

  afterEach(async () => {
    await mcpApp?.close();
    mcpApp = undefined;
    jest.restoreAllMocks();
    await module?.close();
    database?.sqlite.close();
    await rm(directory, { recursive: true, force: true });
  });

  // Real repositories exercise Git's upstream mapping, porcelain records and
  // checkout changes that canned command output would have to assume.
  describe('Main Git status', () => {
    const filesOnly = {
      comparisonBranch: null,
      ahead: null,
      behind: null,
      uncommittedFileCount: 1,
    };

    function remote(name: string) {
      git(root, 'config', `remote.${name}.fetch`, `+refs/heads/*:refs/remotes/${name}/*`);
    }

    it.each(['main', 'master', 'release/stable'])(
      'compares %s with its configured remote and counts dirty paths once',
      async (branch) => {
        if (branch !== 'main') git(root, 'branch', '-m', branch);
        remote('team');
        git(root, 'update-ref', `refs/remotes/team/${branch}`, 'HEAD');
        git(root, 'branch', '-u', `team/${branch}`);
        git(root, 'symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${branch}`);
        await commitFile(root, 'before', 'rename');
        git(root, 'update-ref', `refs/remotes/origin/${branch}`, 'HEAD');
        git(root, 'mv', 'before', 'after');
        await file(root, 'file.txt', 'staged');
        git(root, 'add', 'file.txt');
        await file(root, 'file.txt', 'unstaged');
        await file(root, 'new/a', 'one');
        await file(root, 'new/b', 'two');
        const run = jest.spyOn(module.get(WorktreeGitRunner), 'run');
        expect(await service.inspectMain(root)).toEqual({
          branch,
          comparisonBranch: `team/${branch}`,
          ahead: 1,
          behind: 0,
          uncommittedFileCount: 4,
        });
        for (const [, , options] of run.mock.calls) {
          expect(options?.env).toMatchObject({
            GIT_OPTIONAL_LOCKS: '0',
            GIT_NO_LAZY_FETCH: '1',
            GIT_ALLOW_PROTOCOL: '',
          });
        }
      },
    );

    it('uses a cached same-name origin for main and accepts equal tips', async () => {
      git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      expect(await service.inspectMain(root)).toEqual({
        branch: 'main',
        comparisonBranch: 'origin/main',
        ahead: 0,
        behind: 0,
        uncommittedFileCount: 0,
      });
    });

    it('keeps edits without falling back to origin when the configured upstream is unmapped', async () => {
      git(root, 'config', 'branch.main.remote', 'team');
      git(root, 'config', 'branch.main.merge', 'refs/heads/release');
      git(root, 'config', 'remote.team.fetch', '+refs/heads/main:refs/remotes/team/main');
      git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      await file(root, 'file.txt', 'edit');
      expect(await service.inspectMain(root)).toEqual({
        branch: 'main',
        ...filesOnly,
      });
    });

    it('prefers an explicit feature base and ignores same-name upstreams in a linked worktree', async () => {
      const checkout = join(directory, 'linked');
      git(root, 'worktree', 'add', '-b', 'topic/one', checkout);
      remote('origin');
      git(root, 'branch', 'release/base');
      git(root, 'update-ref', 'refs/remotes/origin/topic/one', 'HEAD');
      git(root, 'update-ref', 'refs/remotes/origin/release/base', 'HEAD');
      git(root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/release/base');
      await commitFile(root, 'first', 'one');
      git(root, 'update-ref', 'refs/heads/release/base', 'HEAD');
      await commitFile(root, 'second', 'two');
      await commitFile(checkout, 'feature', 'change');
      git(checkout, 'branch', '-u', 'main');
      expect(await service.inspectMain(checkout)).toMatchObject({
        branch: 'topic/one',
        comparisonBranch: 'main',
        ahead: 1,
        behind: 2,
      });
      git(root, 'update-ref', 'refs/remotes/origin/other/base', 'HEAD');
      git(checkout, 'branch', '-u', 'origin/other/base');
      expect(await service.inspectMain(checkout)).toMatchObject({
        comparisonBranch: 'origin/other/base',
        ahead: 1,
        behind: 2,
      });
      git(checkout, 'branch', '-u', 'origin/topic/one');
      expect(await service.inspectMain(checkout)).toMatchObject({
        comparisonBranch: 'release/base',
        ahead: 1,
        behind: 1,
      });
      git(root, 'branch', '-D', 'release/base');
      expect(await service.inspectMain(checkout)).toMatchObject({
        comparisonBranch: 'origin/release/base',
        ahead: 1,
        behind: 0,
      });
    });

    it('requires a unique local main or master without origin/HEAD and ignores tags', async () => {
      git(root, 'switch', '-c', 'topic');
      git(root, 'tag', 'master');
      git(root, 'branch', 'master/nested');
      expect(await service.inspectMain(root)).toMatchObject({ comparisonBranch: 'main' });
      git(root, 'branch', '-m', 'master/nested', 'master');
      await file(root, 'new', 'edit');
      expect(await service.inspectMain(root)).toEqual({
        branch: 'topic',
        ...filesOnly,
      });
    });

    it.each([null, 'unborn'])('keeps edits on a detached or unborn HEAD (%s)', async (branch) => {
      if (branch) git(root, 'switch', '--orphan', branch);
      else git(root, 'switch', '--detach');
      await file(root, 'new', 'edit');
      expect(await service.inspectMain(root)).toEqual({
        branch,
        ...filesOnly,
      });
    });

    it.each(['missing', 'incomplete'])(
      'ignores the enclosing repository when the project’s .git directory is %s',
      async (layout) => {
        await file(root, 'file.txt', 'parent edit');
        const nested = join(root, 'nested');
        await mkdir(nested);
        if (layout === 'incomplete') {
          await mkdir(join(nested, '.git', 'refs'), { recursive: true });
          await file(nested, '.git/HEAD', 'ref: refs/heads/nested\n');
        }
        expect(await service.inspectMain(nested)).toBeNull();
      },
    );

    // The real executor validates the inherited environment before Git starts.
    it('reads Main when the shell exports functions and multiline variables', async () => {
      await file(root, 'file.txt', 'edited');
      jest.replaceProperty(process, 'env', {
        ...process.env,
        'BASH_FUNC_example%%': '() { :; }',
        MULTILINE_EXAMPLE: 'first\nsecond',
      });
      expect(await service.inspectMain(root)).toMatchObject({
        branch: 'main',
        uncommittedFileCount: 1,
      });
    });

    it('still rejects invalid explicit Git environment overrides', async () => {
      const runner = module.get(WorktreeGitRunner);
      await expect(
        runner.run(root, ['status'], { env: { EXAMPLE: 'first\nsecond' } }),
      ).rejects.toThrow('Invalid env value for "EXAMPLE"');
    });

    it.each(['status', 'rev-list'])('preserves independent counts if %s fails', async (command) => {
      git(root, 'switch', '-c', 'topic');
      await file(root, 'new', 'edit');
      const runner = module.get(WorktreeGitRunner);
      const run = runner.run.bind(runner);
      jest.spyOn(runner, 'run').mockImplementation(async (cwd, args, options) => {
        if (args[0] === command) throw new Error(`unavailable at ${root}`);
        return run(cwd, args, options);
      });
      expect(await service.inspectMain(root)).toEqual({
        branch: 'topic',
        comparisonBranch: 'main',
        ahead: command === 'status' ? 0 : null,
        behind: command === 'status' ? 0 : null,
        uncommittedFileCount: command === 'status' ? null : 1,
      });
    });

    it.each(['branch', 'commit'])(
      'lets checkout reads proceed and discards a changed %s',
      async (change) => {
        const checkout = await trackCheckout();
        const runner = module.get(WorktreeGitRunner);
        const run = runner.run.bind(runner);
        let resume!: () => void;
        const paused = new Promise<void>((resolve) => {
          resume = resolve;
        });
        let started!: () => void;
        const reading = new Promise<void>((resolve) => {
          started = resolve;
        });
        jest.spyOn(runner, 'run').mockImplementation(async (cwd, args, options) => {
          if (cwd === root && args[0] === 'status') {
            started();
            await paused;
          }
          return run(cwd, args, options);
        });
        const sample = service.inspectMain(root);
        await reading;
        try {
          expect((await service.inspectTrackCheckout(projectId, checkout.trackId!)).status).toBe(
            'clean',
          );
          if (change === 'branch') git(root, 'switch', '-c', 'another');
          else await commitFile(root, 'extra', 'new tip');
        } finally {
          resume();
        }
        expect(await sample).toBeNull();
      },
    );
  });

  it('creates a real lane only after the local sender has the worktree metadata ignore', async () => {
    jest.mocked(hostApiKey.isClaimedHost).mockReturnValue(true);
    await files.ensureFolder({
      projectId,
      kind: 'git',
      type: 'sendonly',
      peerDeviceId: 'home',
      ignores: ['*.lock'],
    });
    await expect(service.create(projectId, leadId, { name: 'guarded' })).rejects.toMatchObject({
      code: 'GIT_SYNC_IGNORES_PENDING',
    });
    expect(await storage.listWorktrees(projectId)).toHaveLength(0);
    await files.updateFolder(`git:${projectId}`, {
      ignores: ['*.lock', '/hooks', '/index', '/worktrees'],
    });
    const lane = await service.create(projectId, leadId, { name: 'guarded' });
    expect(git(lane.path, 'rev-parse', 'HEAD')).toBe(git(root, 'rev-parse', 'HEAD'));
    expect((await service.listOnHost(projectId)).lanes[0].dirty).toBe(false);
    await file(lane.path, 'new.txt', 'dirty');
    expect((await service.listOnHost(projectId)).lanes[0].dirty).toBe(true);
  });

  it('creates a lane on home with a paused Git folder left by Disconnect', async () => {
    await files.ensureFolder({
      projectId,
      kind: 'git',
      type: 'sendreceive',
      paused: true,
      peerDeviceId: 'vm',
      ignores: [],
    });
    const lane = await service.create(projectId, leadId, { name: 'after-disconnect' });
    expect(git(lane.path, 'rev-parse', 'HEAD')).toBe(git(root, 'rev-parse', 'main'));
  });

  it('creates a user track and restores a branch with shared excludes and copies of root env files', async () => {
    const fresh = await track();
    const env = ['.env', 'nested/.env.local'];
    for (const path of env) await file(root, path, path);
    await file(root, 'node_modules/.env.fixture', 'ignore the directory');
    const first = await service.createTrackCheckout(projectId, fresh.id);
    expect(first).toMatchObject({
      trackId: fresh.id,
      createdByType: 'user',
      createdByAgentId: null,
      path: join(directory, '.devchain', 'worktrees', projectId, fresh.slug),
      branch: `devchain/${fresh.slug}-${fresh.id.slice(0, 6)}`,
    });
    expect(git(first.path, 'branch', '--show-current')).toBe(first.branch);
    expect(git(first.path, 'rev-parse', 'HEAD')).toBe(fresh.baseSha);

    git(root, 'branch', 'devchain/existing');
    const existing = await track('restore', 'devchain/existing');
    const restored = await service.createTrackCheckout(projectId, existing.id, {
      existingBranch: existing.branch,
    });
    expect(git(restored.path, 'branch', '--show-current')).toBe(existing.branch);
    expect(await storage.listWorktrees(projectId)).toEqual([
      expect.objectContaining({ trackId: fresh.id, branch: first.branch, createdByType: 'user' }),
      expect.objectContaining({
        trackId: existing.id,
        branch: restored.branch,
        createdByType: 'user',
      }),
    ]);

    for (const checkout of [first, restored]) {
      for (const path of env) {
        expect(await readFile(join(checkout.path, path))).toEqual(await readFile(join(root, path)));
      }
      expect(existsSync(join(checkout.path, 'node_modules'))).toBe(false);
      for (const path of [
        '.claude/settings.local.json',
        '.claude/hooks/devchain-relay.sh',
        '.claude/hooks/devchain-statusline.sh',
        'opencode.json',
      ])
        await file(checkout.path, path, 'DevChain data');
      expect(git(checkout.path, 'status', '--porcelain')).toBe('');
    }

    await rename(restored.path, join(directory, 'restored-away'));
    await expect(service.inspectTrackCheckout(projectId, existing.id)).resolves.toMatchObject({
      status: 'missing',
      registered: true,
      directoryPresent: false,
    });
    await expect(
      service.createTrackCheckout(projectId, existing.id, {
        existingBranch: existing.branch,
      }),
    ).resolves.toMatchObject({ id: restored.id, path: restored.path });
    expect(git(restored.path, 'branch', '--show-current')).toBe(existing.branch);
  });

  async function symlinkWorktrees() {
    const physical = join(directory, 'physical');
    await mkdir(physical);
    await mkdir(join(directory, '.devchain'), { recursive: true });
    await symlink(physical, join(directory, '.devchain', 'worktrees'));
  }

  describe('project checkout removal', () => {
    const lane = (name: string) => service.create(projectId, leadId, { name });
    const refusal = (details: unknown) => ({
      code: 'PROJECT_CHECKOUTS_NOT_CLEAN',
      statusCode: 409,
      details,
    });

    it('removes clean lanes and tracks with and without rows, keeping every branch', async () => {
      const recorded = [await lane('lane'), await trackCheckout('track')];
      const unrecorded = [await lane('other-lane'), await trackCheckout('other-track')];
      for (const row of unrecorded) await storage.deleteWorktree(row.id);
      const branches = git(root, 'branch', '--format=%(refname)');
      expect((await service.inspectProjectCheckouts(projectId)).checkouts).toEqual([]);
      await service.removeProjectCheckouts(projectId);
      for (const { path } of [...recorded, ...unrecorded]) expect(existsSync(path)).toBe(false);
      expect(git(root, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
      expect(git(root, 'branch', '--format=%(refname)')).toBe(branches);
      expect(await storage.listWorktrees(projectId)).toEqual([]);
      await service.removeProjectCheckouts(projectId);
      await service.removeEmptyProjectWorktreesFolder(projectId);
      expect(existsSync(dirname(recorded[0].path))).toBe(false);
    }, 30_000);

    it('requires confirmation of the complete current list, including hidden and staged work', async () => {
      const dirty = await trackCheckout('dirty');
      const env = await lane('env');
      const hidden = await lane('hidden');
      const merge = await lane('merge');
      const staged = await lane('staged');
      await file(dirty.path, 'new', 'work');
      await file(env.path, '.env.local', 'private');
      git(hidden.path, 'update-index', '--skip-worktree', 'file.txt');
      await file(hidden.path, 'file.txt', 'hidden edit');
      await commitFile(root, 'extra', 'upstream');
      git(merge.path, 'merge', '--no-ff', '--no-commit', 'main');
      await file(staged.path, 'saved', 'index only');
      git(staged.path, 'add', 'saved');
      await rm(staged.path, { recursive: true });

      const first = await service.inspectProjectCheckouts(projectId);
      expect(first.checkouts).toMatchObject([
        { kind: 'track', name: 'dirty', state: 'work', files: [{ path: 'new' }] },
        { kind: 'lane', name: 'env', state: 'work', differingEnvFiles: ['.env.local'] },
        { name: 'hidden', state: 'work', files: [{ path: 'file.txt' }] },
        {
          name: 'merge',
          state: 'work',
          reason: expect.stringMatching(/merge/),
          files: [{ path: 'extra' }],
        },
        {
          name: 'staged',
          state: 'work',
          files: [],
          localWork: [{ path: 'saved', reason: expect.stringMatching(/staged/i) }],
        },
      ]);
      await expect(service.removeProjectCheckouts(projectId)).rejects.toMatchObject(refusal(first));
      await file(dirty.path, 'later', 'late');
      const fresh = await service.inspectProjectCheckouts(projectId);
      expect(fresh.checkouts[0].files.map(({ path }) => path)).toEqual(['later', 'new']);
      expect(fresh.discardToken).not.toEqual(first.discardToken);
      await expect(
        service.removeProjectCheckouts(projectId, first.discardToken),
      ).rejects.toMatchObject(refusal(fresh));
      expect(await storage.listWorktrees(projectId)).toHaveLength(5);
      await service.removeProjectCheckouts(projectId, fresh.discardToken);
      for (const { path } of fresh.checkouts) expect(existsSync(path)).toBe(false);
      expect(await storage.listWorktrees(projectId)).toEqual([]);
      expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain(staged.path);
    }, 30_000);

    it('blocks the whole operation for locks, wrong branches and detached heads even with confirmation', async () => {
      const clean = await lane('clean');
      const detached = await lane('detached');
      const locked = await lane('locked');
      const wrong = await trackCheckout('wrong');
      git(detached.path, 'switch', '--detach');
      git(root, 'worktree', 'lock', locked.path);
      git(wrong.path, 'switch', '-c', 'elsewhere');
      const result = await service.inspectProjectCheckouts(projectId);
      expect(result.checkouts).toMatchObject([
        { name: 'detached', state: 'blocked', reason: expect.stringMatching(/detached HEAD/) },
        { name: 'locked', state: 'blocked', reason: expect.stringMatching(/locked/i) },
        { name: 'wrong', state: 'blocked', reason: expect.stringMatching(/branch/) },
      ]);
      await expect(
        service.removeProjectCheckouts(projectId, result.discardToken),
      ).rejects.toMatchObject(refusal(result));
      for (const { path } of [clean, detached, locked, wrong]) expect(existsSync(path)).toBe(true);
    });

    it('reports a lock taken at removal and can resume after the earlier lane is gone', async () => {
      const first = await lane('first');
      const second = await lane('second');
      const runner = module.get(WorktreeGitRunner);
      const run = runner.run.bind(runner);
      const spy = jest.spyOn(runner, 'run').mockImplementation((cwd, args, options) => {
        if (args[0] === 'worktree' && args[1] === 'remove' && args.includes(second.path)) {
          git(root, 'worktree', 'lock', second.path);
        }
        return run(cwd, args, options);
      });
      await expect(service.removeProjectCheckouts(projectId)).rejects.toMatchObject(
        refusal({
          checkouts: [{ path: second.path, state: 'blocked', reason: 'locked checkout' }],
        }),
      );
      expect(existsSync(first.path)).toBe(false);
      expect(await storage.listWorktrees(projectId)).toMatchObject([{ id: second.id }]);
      spy.mockRestore();
      git(root, 'worktree', 'unlock', second.path);
      await service.removeProjectCheckouts(projectId);
      expect(existsSync(second.path)).toBe(false);
    });

    it.each(['missing', 'non-repository', 'partly initialized'])(
      'requires confirmation without running Git for a %s project root',
      async (kind) => {
        const { path } = await lane('lost');
        await rm(root, { recursive: true });
        if (kind === 'non-repository') await mkdir(root);
        if (kind === 'partly initialized') await file(root, '.git/HEAD', 'ref: refs/heads/main\n');
        const run = jest.spyOn(module.get(WorktreeGitRunner), 'run');
        const result = await service.inspectProjectCheckouts(projectId);
        expect(result.checkouts).toMatchObject([{ path, state: 'detached' }]);
        await expect(service.removeProjectCheckouts(projectId)).rejects.toMatchObject(
          refusal(result),
        );
        expect(existsSync(path)).toBe(true);
        await service.removeProjectCheckouts(projectId, result.discardToken);
        expect(existsSync(path)).toBe(false);
        expect(run).not.toHaveBeenCalled();
      },
    );

    it('discovers each row, track and lane once through a symlinked worktrees folder', async () => {
      await symlinkWorktrees();
      const recorded = await lane('recorded');
      const topic = await trackCheckout('topic');
      const orphan = await lane('orphan');
      await storage.deleteWorktree(topic.id);
      await storage.deleteWorktree(orphan.id);
      for (const row of [recorded, topic, orphan]) await file(row.path, 'new', 'work');
      const report = await service.inspectProjectCheckouts(projectId);
      expect(report.checkouts).toMatchObject([
        { kind: 'lane', path: orphan.path, state: 'work' },
        { kind: 'lane', path: recorded.path, state: 'work' },
        { kind: 'track', path: topic.path, state: 'work' },
      ]);
      await service.removeProjectCheckouts(projectId, report.discardToken);
      expect(git(root, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
    }, 30_000);

    it('does not claim an unrelated ancestor registration with the same folder name', async () => {
      const row = await lane('topic');
      await rm(root, { recursive: true });
      const ancestor = join(directory, 'ancestor');
      const nested = join(ancestor, 'apps', 'web');
      await mkdir(nested, { recursive: true });
      git(ancestor, 'init', '-b', 'main');
      git(
        ancestor,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.test',
        'commit',
        '--allow-empty',
        '-m',
        'base',
      );
      const outside = join(directory, 'outside', 'topic');
      git(ancestor, 'worktree', 'add', '-b', 'outside', outside);
      const admin = git(outside, 'rev-parse', '--absolute-git-dir');
      await file(outside, 'saved', 'other');
      git(outside, 'add', 'saved');
      await rm(outside, { recursive: true });
      await storage.updateProject(projectId, { rootPath: nested });
      await expect(projectWorktreesDir(module.get(WorktreeGitRunner), nested)).resolves.toBe(
        dirname(admin),
      );
      const report = await service.inspectProjectCheckouts(projectId);
      expect(report.checkouts).toMatchObject([{ path: row.path, state: 'detached', files: [] }]);
      await service.removeProjectCheckouts(projectId, report.discardToken);
      expect(git(ancestor, 'worktree', 'list', '--porcelain')).toContain(outside);
      expect(git(ancestor, '--git-dir=' + admin, 'show', ':saved')).toBe('other');
    });

    it('refuses a replacement registration even when its branch and staged paths match', async () => {
      const row = await lane('moved');
      const admin = git(row.path, 'rev-parse', '--absolute-git-dir');
      const replacement = admin + '-other';
      await file(row.path, 'only', 'staged');
      git(row.path, 'add', 'only');
      await rm(row.path, { recursive: true });
      const report = await service.inspectProjectCheckouts(projectId);
      const runner = module.get(WorktreeGitRunner);
      const run = runner.run.bind(runner);
      jest.spyOn(runner, 'run').mockImplementation(async (cwd, args, options) => {
        const response = await run(cwd, args, options);
        if (args.includes('diff-index') && args.includes('--git-dir=' + admin))
          await rename(admin, replacement);
        return response;
      });
      await expect(
        service.removeProjectCheckouts(projectId, report.discardToken),
      ).rejects.toMatchObject(refusal(report));
      expect(git(root, '--git-dir=' + replacement, 'show', ':only')).toBe('staged');
      expect(await storage.listWorktrees(projectId)).toMatchObject([{ id: row.id }]);
    });

    it('refuses a Git listing whose backlink names the folder instead of its .git file', async () => {
      const row = await lane('unverified');
      const admin = git(row.path, 'rev-parse', '--absolute-git-dir');
      await writeFile(join(admin, 'gitdir'), row.path + '\n');
      expect(git(root, 'worktree', 'list', '--porcelain')).toContain('worktree ' + row.path);
      const report = await service.inspectProjectCheckouts(projectId);
      expect(report.checkouts).toMatchObject([{ path: row.path, state: 'blocked' }]);
      await expect(
        service.removeProjectCheckouts(projectId, report.discardToken),
      ).rejects.toMatchObject(refusal(report));
      expect(existsSync(admin)).toBe(true);
      expect(existsSync(row.path)).toBe(true);
    });

    it('keeps a checkout registered in a different clone', async () => {
      const { path } = await lane('foreign');
      const clone = join(directory, 'clone');
      git(directory, 'clone', root, clone);
      await storage.updateProject(projectId, { rootPath: clone });
      const result = await service.inspectProjectCheckouts(projectId);
      expect(result.checkouts).toMatchObject([
        { path, state: 'blocked', reason: 'belongs to another repository' },
      ]);
      await expect(
        service.removeProjectCheckouts(projectId, result.discardToken),
      ).rejects.toMatchObject(refusal(result));
      expect(existsSync(path)).toBe(true);
    });

    it('removes a broken link and its registration only with confirmation, leaving saved folders intact', async () => {
      await symlinkWorktrees();
      const { path } = await lane('broken');
      const other = await lane('other');
      const saved = ['.leftover-1', '.leftover-1.staged', '.leftover-1.modules', '.released-2'];
      for (const suffix of saved) await mkdir(path + suffix);
      const admin = git(path, 'rev-parse', '--absolute-git-dir');
      await writeFile(join(path, '.git'), await readFile(join(other.path, '.git')));
      const before = await service.inspectProjectCheckouts(projectId);
      expect(before.checkouts).toMatchObject([{ path, state: 'detached', files: [] }]);

      await file(path, 'index-only', 'staged work');
      git(path, '--git-dir=' + admin, '--work-tree=' + path, 'add', 'index-only');
      await rm(join(path, 'index-only'));
      const result = await service.inspectProjectCheckouts(projectId);
      expect(result.checkouts).toMatchObject([
        {
          path,
          state: 'detached',
          files: [],
          localWork: [{ path: 'index-only', reason: expect.stringMatching(/staged/i) }],
        },
      ]);
      expect(result.discardToken).not.toBe(before.discardToken);
      await expect(
        service.removeProjectCheckouts(projectId, before.discardToken),
      ).rejects.toMatchObject(refusal(result));
      expect(git(root, '--git-dir=' + admin, 'show', ':index-only')).toBe('staged work');
      await service.removeProjectCheckouts(projectId, result.discardToken);
      await service.removeEmptyProjectWorktreesFolder(projectId);
      expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain(path);
      expect(existsSync(admin)).toBe(false);
      expect((await readdir(dirname(path))).sort()).toEqual(
        saved.map((suffix) => 'broken' + suffix).sort(),
      );
    });

    it('protects the staged index of a missing lane created from a bare repository', async () => {
      const bare = join(directory, 'bare');
      git(directory, 'clone', '--bare', root, bare);
      await storage.updateProject(projectId, { rootPath: bare });
      const { path } = await lane('topic');
      const admin = git(path, 'rev-parse', '--absolute-git-dir');
      await file(path, 'saved', 'index only');
      git(path, 'add', 'saved');
      await rm(path, { recursive: true });

      const report = await service.inspectProjectCheckouts(projectId);
      expect(report.checkouts).toMatchObject([
        {
          kind: 'lane',
          path,
          state: 'work',
          files: [],
          localWork: [{ path: 'saved', reason: expect.stringMatching(/staged/i) }],
        },
      ]);
      await expect(service.removeProjectCheckouts(projectId)).rejects.toMatchObject(
        refusal(report),
      );
      expect(git(bare, '--git-dir=' + admin, 'show', ':saved')).toBe('index only');
      await service.removeProjectCheckouts(projectId, report.discardToken);
      expect(git(bare, 'worktree', 'list', '--porcelain')).not.toContain(path);
      expect(existsSync(admin)).toBe(false);
      expect(await storage.listWorktrees(projectId)).toEqual([]);
    });

    it.each(['missing lane', 'unmanaged parent replaced by a file'])(
      'removes only the managed lane and preserves an unmanaged staged index (%s)',
      async (kind) => {
        const { path } = await lane('managed');
        // Sort the stale entry before .devchain so both the listing and backlink scans see it.
        const parent = join(directory, '!outside');
        const other = join(parent, 'unmanaged');
        git(root, 'worktree', 'add', '-b', 'outside', other);
        await file(other, 'private', 'index only');
        git(other, 'add', 'private');
        const admin = git(other, 'rev-parse', '--absolute-git-dir');
        await rm(parent, { recursive: true });
        if (kind === 'missing lane') await rm(path, { recursive: true });
        else await writeFile(parent, 'no longer a directory');

        expect((await service.inspectProjectCheckouts(projectId)).checkouts).toEqual([]);
        await service.removeProjectCheckouts(projectId);
        const listing = git(root, 'worktree', 'list', '--porcelain');
        expect(listing).not.toContain(path);
        expect(existsSync(path)).toBe(false);
        expect(listing).toContain(other);
        expect(git(root, '--git-dir=' + admin, 'show', ':private')).toBe('index only');
      },
    );
  });

  describe('track working folder registration', () => {
    async function activeCheckout() {
      const checkout = await trackCheckout();
      const trackId = checkout.trackId!;
      await storage.updateTrack(trackId, { status: 'active' });
      const project = await storage.getProject(projectId);
      return {
        path: checkout.path,
        workingFolder: () => resolveAgentWorkingFolder(storage, project, trackId),
      };
    }

    it.each(['repository root', 'project subfolder', 'different branch'])(
      'accepts a registered track checkout with a %s',
      async (kind) => {
        if (kind === 'project subfolder') {
          const subfolder = join(root, 'subfolder');
          await mkdir(subfolder);
          await storage.updateProject(projectId, { rootPath: subfolder });
        }
        const checkout = await activeCheckout();
        if (kind === 'different branch') git(checkout.path, 'switch', '-c', 'repair');

        await expect(checkout.workingFolder()).resolves.toBe(checkout.path);
      },
    );

    it.each(['empty directory', 'stray clone'])(
      'rejects the replacement at the reserved path after Git removes the checkout (%s)',
      async (kind) => {
        const checkout = await activeCheckout();
        git(root, 'worktree', 'remove', '--', checkout.path);
        await mkdir(checkout.path);
        if (kind === 'stray clone') git(checkout.path, 'init', '-b', 'main');

        await expect(checkout.workingFolder()).rejects.toMatchObject({
          code: 'TRACK_CHECKOUT_MISSING',
          statusCode: 409,
        });
      },
    );

    it('rejects a link copied from another checkout', async () => {
      const checkout = await activeCheckout();
      const other = await trackCheckout('other');
      const link = await readFile(join(other.path, '.git'));
      await writeFile(join(checkout.path, '.git'), link);

      await expect(checkout.workingFolder()).rejects.toMatchObject({
        code: 'TRACK_CHECKOUT_MISSING',
      });
    });

    it('resolves relative Git registration links from their own directories', async () => {
      const checkout = await activeCheckout();
      const gitFile = join(checkout.path, '.git');
      const originalLink = await readFile(gitFile, 'utf8');
      const admin = resolve(checkout.path, originalLink.slice('gitdir: '.length).trimEnd());
      await writeFile(gitFile, `gitdir: ${relative(checkout.path, admin)}\n`);
      await writeFile(join(admin, 'gitdir'), `${relative(admin, gitFile)}\n`);

      expect(process.cwd()).not.toBe(checkout.path);
      await expect(checkout.workingFolder()).resolves.toBe(checkout.path);
    });
  });

  it.each(['new branch', 'saved branch'] as const)(
    'retries setup for a %s after a hook fails without overwriting local env files',
    async (source) => {
      const existingBranch = source === 'saved branch' ? 'devchain/restore' : undefined;
      if (existingBranch) git(root, 'branch', existingBranch);
      const record = await track('feature', existingBranch);
      const hook = 'hooks/post-checkout';
      await file(directory, hook, '#!/bin/sh\nprintf "local" > .env\nexit 1\n');
      await chmod(join(directory, hook), 0o755);
      await file(root, '.env', 'root');
      await file(root, '.env.other', 'other');
      const setup = () => service.createTrackCheckout(projectId, record.id, { existingBranch });

      await expect(setup()).rejects.toMatchObject({ code: 'WORKTREE_SETUP_FAILED' });
      const [row] = await storage.listWorktrees(projectId);
      expect(row.trackId).toBe(record.id);
      expect(git(root, 'worktree', 'list', '--porcelain')).toContain(`worktree ${row.path}`);
      expect(existsSync(join(row.path, '.env.other'))).toBe(false);

      await expect(setup()).resolves.toMatchObject({ id: row.id, branch: row.branch });
      expect(await readFile(join(row.path, '.env'), 'utf8')).toBe('local');
      expect(await readFile(join(row.path, '.env.other'), 'utf8')).toBe('other');
    },
  );

  it('keeps copied env files ignored when the selected base lacks the root ignore rules', async () => {
    const baseRef = 'different-ignore-rules';
    const envFiles = ['.env', 'nested[local]/.env.development'];
    git(root, 'checkout', '-b', baseRef);
    await commitFile(root, '.gitignore', 'node_modules/\n');
    await commitFile(root, '.env.tracked', 'tracked fixture');
    git(root, 'checkout', 'main');
    for (const path of [...envFiles, '.env.tracked']) await file(root, path, 'root fixture');

    const record = await track();
    const checkout = await service.createTrackCheckout(projectId, record.id, { baseRef });

    for (const path of envFiles) {
      expect(await readFile(join(checkout.path, path), 'utf8')).toBe('root fixture');
    }
    expect(await readFile(join(checkout.path, '.env.tracked'), 'utf8')).toBe('tracked fixture');
    expect(git(checkout.path, 'status', '--porcelain')).toBe('');
    git(checkout.path, 'add', '-A');
    expect(git(checkout.path, 'diff', '--cached', '--name-only')).toBe('');
  });

  it('refuses to copy env data when checkout ignore rules override the shared exclude', async () => {
    const baseRef = 'unignored-env';
    git(root, 'checkout', '-b', baseRef);
    await commitFile(root, '.gitignore', '!.env\n');
    git(root, 'checkout', 'main');
    await file(root, '.env', 'root fixture');
    const record = await track();

    await expect(
      service.createTrackCheckout(projectId, record.id, { baseRef }),
    ).rejects.toMatchObject({
      code: 'WORKTREE_SETUP_FAILED',
      details: { stderr: expect.stringContaining('Git does not ignore .env') },
    });

    const [checkout] = await storage.listWorktrees(projectId);
    expect(checkout.trackId).toBe(record.id);
    expect(existsSync(join(checkout.path, '.env'))).toBe(false);
    expect(git(checkout.path, 'status', '--porcelain')).toBe('');
    git(checkout.path, 'add', '-A');
    expect(git(checkout.path, 'diff', '--cached', '--name-only')).toBe('');
  });

  it('counts track checkouts toward the shared cap and protects them from lane mutations', async () => {
    const checkout = await trackCheckout();
    await expect(service.list(projectId, leadId, checkout.name)).resolves.toMatchObject({
      lanes: [{ name: checkout.name, trackId: checkout.trackId }],
    });
    for (const change of [
      () => service.commit(projectId, leadId, checkout.name, 'lane commit'),
      () => service.merge(projectId, leadId, checkout.name, checkout.baseSha),
      () => service.remove(projectId, leadId, checkout.name),
    ])
      await expect(change()).rejects.toMatchObject({ code: 'WORKTREE_IS_TRACK' });
    await Promise.all(
      ['one', 'two', 'three', 'four'].map((name) => service.create(projectId, leadId, { name })),
    );
    await expect(trackCheckout('six')).rejects.toMatchObject({ code: 'WORKTREE_LIMIT_REACHED' });
    expect(await storage.listWorktrees(projectId)).toHaveLength(5);
  });

  it('inspects worktree state, including wrong branch, content changes, and an unfinished merge', async () => {
    const record = await track();
    const checkout = await service.createTrackCheckout(projectId, record.id);
    const inspect = () => service.inspectTrackCheckout(projectId, record.id);
    await expect(inspect()).resolves.toMatchObject({
      status: 'clean',
      registered: true,
      directoryPresent: true,
      headSha: record.baseSha,
      currentBranch: checkout.branch,
      ahead: 0,
      behind: 0,
      mergeInProgress: false,
    });
    git(checkout.path, 'checkout', '-b', 'wrong');
    await expect(inspect()).resolves.toMatchObject({
      status: 'wrong_branch',
      currentBranch: 'wrong',
    });
    git(checkout.path, 'checkout', checkout.branch);
    await file(checkout.path, 'untracked.txt', 'x');
    await file(checkout.path, '.env.local', 'no root copy');
    await expect(inspect()).resolves.toMatchObject({
      status: 'dirty',
      dirtyFiles: [{ path: 'untracked.txt', status: '??' }],
      differingEnvFiles: ['.env.local'],
    });
    await rm(join(checkout.path, 'untracked.txt'));
    git(root, 'commit', '--allow-empty', '-m', 'base advance');
    git(checkout.path, 'merge', '--no-ff', '--no-commit', 'main');
    await expect(inspect()).resolves.toMatchObject({
      status: 'dirty',
      mergeInProgress: true,
      dirtyFiles: [],
    });
    await expect(service.removeTrackCheckout(projectId, record.id)).rejects.toMatchObject({
      code: 'MERGE_IN_PROGRESS',
      details: { files: [], differingEnvFiles: ['.env.local'] },
    });
    await rm(join(checkout.path, '.git'));
    await expect(inspect()).resolves.toMatchObject({
      status: 'unknown',
      directoryPresent: true,
      registered: true,
    });
  });

  describe('track handoff', () => {
    async function activeCheckout(slug: string) {
      const row = await trackCheckout(slug);
      await storage.updateTrack(row.trackId!, {
        branch: row.branch,
        status: 'active',
        name: slug.toUpperCase(),
      });
      return row;
    }

    function seedGitProject(api: Awaited<ReturnType<typeof createApiTestApp>>) {
      const seed = seedRemoteProject(api.sqlite);
      const id = seed.projectId;
      api.sqlite.prepare('UPDATE projects SET root_path = ? WHERE id = ?').run(root, id);
      const sync = api.app.get(FileSyncService) as unknown as FakeFileSyncService;
      sync.gitProjects.add(id);
      const run = jest.mocked(api.app.get(ProcessExecutor).run);
      const fallback = run.getMockImplementation()!;
      const child = new ChildProcessExecutor();
      run.mockImplementation((request) =>
        request.argv[0] === 'git' ? child.run(request) : fallback(request),
      );
      return seed;
    }

    it('offers Restore after a handoff hook fails and completes setup without replacing local files', async () => {
      const api = await createApiTestApp();
      try {
        const { projectId: id } = seedGitProject(api);
        const tracks = api.app.get(TracksService);
        const worktrees = api.app.get(WorktreesService);
        const created = await tracks.create(id, { name: 'Topic' });
        const path = created.checkoutPath;
        const list = async () => (await api.app.inject(`/api/tracks?projectId=${id}`)).json();
        expect(created.setupIncomplete).toBe(false);
        await worktrees.releaseTrackCheckouts(id);
        expect(await list()).toMatchObject({
          items: [{ checkoutState: 'missing', setupIncomplete: false }],
        });
        await file(root, '.env.local', 'from root');
        const hook = 'hooks/post-checkout';
        await file(directory, hook, '#!/bin/sh\nexit 1\n');
        await chmod(join(directory, hook), 0o755);

        const result = await worktrees.materializeTrackCheckouts(id);
        expect(result.warnings).toMatchObject([{ trackId: created.id }]);
        expect(existsSync(join(path, '.env.local'))).toBe(false);
        expect(await list()).toMatchObject({
          items: [{ checkoutState: 'clean', setupIncomplete: true }],
        });

        await rm(join(directory, hook));
        await file(root, '.env', 'root');
        await file(path, '.env', 'local');
        const restored = await tracks.restore(id, created.id);
        expect(restored.setupIncomplete).toBe(false);
        expect(await readFile(join(path, '.env.local'), 'utf8')).toBe('from root');
        expect(await readFile(join(path, '.env'), 'utf8')).toBe('local');
        expect(git(path, 'status', '--porcelain')).toBe('');
      } finally {
        await api.close();
      }
    });

    it('offers Restore again when a repeated setup fails on a checkout that was set up before', async () => {
      const api = await createApiTestApp();
      try {
        const { projectId: id } = seedGitProject(api);
        const tracks = api.app.get(TracksService);
        const worktrees = api.app.get(WorktreesService);
        const created = await tracks.create(id, { name: 'Topic' });
        const path = created.checkoutPath;
        const list = async () => (await api.app.inject(`/api/tracks?projectId=${id}`)).json();
        expect(created.setupIncomplete).toBe(false);
        // The root gets an ignored file after the first setup, and the track branch tracks that name.
        await file(root, '.env.local', 'from root');
        await file(path, '.gitignore', '!.env.local\n');
        git(path, 'add', '.gitignore');
        git(path, 'commit', '-m', 'track env file');

        const result = await worktrees.materializeTrackCheckouts(id);
        expect(result.warnings).toMatchObject([{ trackId: created.id }]);
        expect(existsSync(join(path, '.env.local'))).toBe(false);
        expect(await list()).toMatchObject({
          items: [{ checkoutState: 'clean', setupIncomplete: true }],
        });

        await file(path, '.gitignore', '');
        git(path, 'commit', '-am', 'ignore env file again');
        await file(path, 'notes.txt', 'local');
        git(path, 'add', 'notes.txt');
        git(path, 'commit', '-m', 'notes');
        const restored = await tracks.restore(id, created.id);
        expect(restored.setupIncomplete).toBe(false);
        expect(await readFile(join(path, '.env.local'), 'utf8')).toBe('from root');
        expect(await readFile(join(path, 'notes.txt'), 'utf8')).toBe('local');
      } finally {
        await api.close();
      }
    });

    describe('staged work in a missing checkout', () => {
      const name = 'nested/only staged.txt';
      async function stageAndMove(path: string) {
        const admin = git(path, 'rev-parse', '--absolute-git-dir');
        await file(path, name, 'staged');
        git(path, 'add', name);
        await file(path, name, 'working');
        await rename(path, join(directory, 'elsewhere'));
        return admin;
      }

      it.each(['Restore', 'no row', 'failed hook'])(
        'reports the saved folder after %s',
        async (kind) => {
          const api = await createApiTestApp();
          try {
            const { projectId: id } = seedGitProject(api);
            const tracks = api.app.get(TracksService);
            const created = await tracks.create(id, { name: 'Topic' });
            const path = created.checkoutPath;
            await stageAndMove(path);
            const list = async () =>
              (await api.app.inject('/api/tracks?projectId=' + id)).json().items[0];
            if (kind === 'no row')
              api.sqlite.prepare('DELETE FROM worktrees WHERE track_id = ?').run(created.id);
            if (kind === 'failed hook') {
              const hook = 'hooks/post-checkout';
              await file(directory, hook, '#!/bin/sh\nexit 1\n');
              await chmod(join(directory, hook), 0o755);
              await expect(tracks.restore(id, created.id)).rejects.toMatchObject({
                code: 'WORKTREE_SETUP_FAILED',
              });
              expect((await list()).savedFolders).toEqual([expect.stringMatching(/\.staged$/)]);
              await rm(join(directory, hook));
            }
            await expect(tracks.restore(id, created.id)).resolves.toMatchObject({
              checkoutState: 'clean',
            });
            const { savedFolders } = await list();
            expect(savedFolders).toEqual([expect.stringMatching(/\.leftover-\d+\.staged$/)]);
            expect(await readFile(join(savedFolders[0], name), 'utf8')).toBe('staged');
            expect(existsSync(join(path, name))).toBe(false);
            await rm(savedFolders[0], { recursive: true });
            expect((await list()).savedFolders).toEqual([]);
          } finally {
            await api.close();
          }
        },
        30000,
      );

      it.each(['registered', 'no row'])(
        'refuses preflight and release with staged paths (%s)',
        async (kind) => {
          const row = await activeCheckout('topic');
          const admin = await stageAndMove(row.path);
          if (kind === 'no row') await storage.deleteWorktree(row.id);
          const reason = expect.stringContaining(
            'staged change in the index of the missing checkout: ' + name,
          );
          await expect(service.listOnHost(projectId)).resolves.toMatchObject({
            lanes: [{ inspection: { name: 'TOPIC', reason } }],
          });
          await expect(service.releaseTrackCheckouts(projectId)).rejects.toMatchObject({
            code: 'TRACKS_DIRTY',
            message: expect.stringContaining('Restore'),
            details: { tracks: [{ name: 'TOPIC', reason }] },
          });
          expect(git(root, '--git-dir', admin, 'show', ':' + name)).toBe('staged');
        },
      );

      it.each(['track without HEAD log', 'submodule'])(
        'refuses Remove before stopping a session with staged work in a %s',
        async (kind) => {
          const api = await createApiTestApp();
          try {
            const seed = seedGitProject(api);
            const tracks = api.app.get(TracksService);
            const created = await tracks.create(seed.projectId, { name: 'Topic' });
            const submodule = kind === 'submodule';
            const admin = submodule
              ? await stageSubmodule(await addSubmodule(created.checkoutPath))
              : await stageAndMove(created.checkoutPath);
            if (submodule) await rename(created.checkoutPath, join(directory, 'elsewhere'));
            else await rm(join(admin, 'logs', 'HEAD'));
            api.sqlite
              .prepare(
                "UPDATE sessions SET agent_id = ?, status = 'running', ended_at = NULL WHERE id = ?",
              )
              .run(created.ownerAgentId, seed.sessionId);
            await expect(tracks.remove(seed.projectId, created.id)).rejects.toMatchObject({
              code: 'WORKTREE_DIRTY',
              details: { files: [{ path: submodule ? 'lib/part' : name }] },
            });
            expect(
              api.sqlite.prepare('SELECT status FROM sessions WHERE id = ?').get(seed.sessionId),
            ).toEqual({ status: 'running' });
            if (submodule) {
              expectStaged(admin);
              await tracks.remove(seed.projectId, created.id, true);
              expect(existsSync(admin)).toBe(false);
            } else expect(git(root, '--git-dir', admin, 'show', ':' + name)).toBe('staged');
          } finally {
            await api.close();
          }
        },
        30000,
      );

      it('records deletions and gitlinks without overwriting an identically named staged file', async () => {
        const { path, trackId } = await activeCheckout('topic');
        git(path, 'rm', 'file.txt');
        await file(path, 'index-changes.json', 'my file');
        git(path, 'add', 'index-changes.json');
        const commit = git(path, 'rev-parse', 'HEAD');
        git(path, 'update-index', '--add', '--cacheinfo', '160000,' + commit + ',lib');
        await rename(path, join(directory, 'elsewhere'));
        const inspection = await service.inspectTrackCheckout(projectId, trackId!);
        expect(inspection.unsavedWork).toContainEqual(
          expect.objectContaining({ path: 'file.txt' }),
        );
        const { warnings } = await service.materializeTrackCheckouts(projectId);
        const saved = warnings[0].stagedPath!;
        expect(await readFile(join(saved, 'index-changes.json'), 'utf8')).toBe('my file');
        expect(JSON.parse(await readFile(join(saved, '_index-changes.json'), 'utf8'))).toEqual({
          deleted: ['file.txt'],
          gitlinks: [{ name: 'lib', stage: '0', commit }],
        });
      });

      it('keeps the registration until explicit discard', async () => {
        const row = await activeCheckout('topic');
        const admin = await stageAndMove(row.path);
        const before = await readFile(join(admin, 'index'));
        await expect(service.removeTrackCheckout(projectId, row.trackId!)).rejects.toMatchObject({
          code: 'WORKTREE_DIRTY',
          details: { files: [{ path: name }] },
        });
        expect(await readFile(join(admin, 'index'))).toEqual(before);
        await service.removeTrackCheckout(projectId, row.trackId!, { discard: true });
        expect(existsSync(admin)).toBe(false);
      });

      it.each(['missing', 'unknown', 'root directory'])(
        'saves the staged version on a receiving build (%s)',
        async (kind) => {
          const { path } = await activeCheckout('topic');
          await stageAndMove(path);
          if (kind !== 'missing') {
            await rename(join(directory, 'elsewhere'), path);
            await file(path, '.env.local', 'private');
            await mkdir(join(root, '.env.local'));
            if (kind === 'unknown') await rm(join(path, '.git'));
          }
          const { built, warnings } = await service.materializeTrackCheckouts(projectId);
          expect(built).toMatchObject([{ path }]);
          expect(warnings).toHaveLength(1);
          const [warning] = warnings;
          expect(warning.stagedPath).toMatch(/\.leftover-\d+\.staged$/);
          expect(warning.reason).toContain(warning.stagedPath);
          expect(await readFile(join(warning.stagedPath!, name), 'utf8')).toBe('staged');
          if (kind !== 'missing') {
            expect(warning.stagedPath).toBe(warning.leftoverPath + '.staged');
            expect(await readFile(join(warning.leftoverPath!, name), 'utf8')).toBe('working');
          }
        },
      );

      it.each(['failed export', 'hash mismatch'])(
        'keeps the registration after a %s and publishes no saved folder until a retry succeeds',
        async (failure) => {
          const { path } = await activeCheckout('topic');
          const admin = await stageAndMove(path);
          const runner = module.get(WorktreeGitRunner);
          const run = runner.run.bind(runner);
          const fail = jest.spyOn(runner, 'run').mockImplementation(async (cwd, args, options) => {
            if (failure === 'failed export' && args.includes('cat-file'))
              throw new Error('export interrupted');
            if (failure === 'hash mismatch' && args[0] === 'hash-object') {
              await writeFile(args[args.length - 1], 'damaged');
            }
            return run(cwd, args, options);
          });
          const first = await service.materializeTrackCheckouts(projectId);
          fail.mockRestore();
          expect(first.warnings).toMatchObject([
            { reason: expect.stringMatching(/registration.*kept/i) },
          ]);
          expect(git(root, '--git-dir', admin, 'show', ':' + name)).toBe('staged');
          const exports = async () =>
            (await readdir(dirname(path))).filter((entry) => entry.includes('.staged'));
          expect(await exports()).toEqual([]);
          const retry = await service.materializeTrackCheckouts(projectId);
          expect(await exports()).toEqual([basename(retry.warnings[0].stagedPath!)]);
          expect(await readFile(join(retry.warnings[0].stagedPath!, name), 'utf8')).toBe('staged');
        },
      );

      it.each(['failed export', 'hash mismatch'])(
        'lists no saved folder in the track list after a %s, and one verified folder after the retry',
        async (failure) => {
          const api = await createApiTestApp();
          try {
            const { projectId: id } = seedGitProject(api);
            const tracks = api.app.get(TracksService);
            const created = await tracks.create(id, { name: 'Topic' });
            const admin = await stageAndMove(created.checkoutPath);
            const list = async () =>
              (await api.app.inject('/api/tracks?projectId=' + id)).json().items[0];
            const runner = api.app.get(WorktreeGitRunner);
            const run = runner.run.bind(runner);
            const fail = jest
              .spyOn(runner, 'run')
              .mockImplementation(async (cwd, args, options) => {
                // The destination file is already open when the blob is streamed.
                if (failure === 'failed export' && args.includes('cat-file'))
                  throw new Error('export interrupted');
                if (failure === 'hash mismatch' && args[0] === 'hash-object')
                  await writeFile(args[args.length - 1], 'damaged');
                return run(cwd, args, options);
              });
            await expect(tracks.restore(id, created.id)).rejects.toMatchObject({
              code: 'WORKTREE_STATE_UNKNOWN',
            });
            fail.mockRestore();
            expect(git(root, '--git-dir', admin, 'show', ':' + name)).toBe('staged');
            expect((await list()).savedFolders).toEqual([]);
            expect((await list()).savedFolders).toEqual([]);
            await expect(tracks.restore(id, created.id)).resolves.toMatchObject({
              checkoutState: 'clean',
            });
            const { savedFolders } = await list();
            expect(savedFolders).toEqual([expect.stringMatching(/\.leftover-\d+\.staged$/)]);
            expect(await readFile(join(savedFolders[0], name), 'utf8')).toBe('staged');
          } finally {
            await api.close();
          }
        },
        30000,
      );

      it('compares the missing index to the last checkout commit even if the branch has advanced', async () => {
        const { path, branch } = await activeCheckout('topic');
        await rename(path, join(directory, 'elsewhere'));
        const head = await commitFile(root, 'file.txt', 'advanced');
        git(root, 'update-ref', 'refs/heads/' + branch, head);
        await expect(service.materializeTrackCheckouts(projectId)).resolves.toMatchObject({
          built: [{ path }],
          warnings: [],
        });
        expect(await readFile(join(path, 'file.txt'), 'utf8')).toBe('advanced');
      });
    });

    async function released(path: string) {
      return (await readdir(dirname(path))).filter((name) => name.includes('.released-'));
    }

    describe.each([false, true])('release retry (submodule=%s)', (submodule) => {
      it.each(['rename', 'unlink', 'unregister', 'delete'])(
        'resumes a release interrupted after %s',
        async (step) => {
          const row = await activeCheckout('topic');
          if (submodule) await addSubmodule(row.path);
          const proof = row.path + '.released-123';
          await rename(row.path, proof);
          if (step !== 'rename') await rm(join(proof, '.git'));
          if (step === 'unregister' || step === 'delete')
            git(root, 'worktree', 'remove', '--force', '--', row.path);
          if (step === 'delete') await storage.deleteWorktree(row.id);
          expect((await service.listOnHost(projectId)).lanes).toEqual([]);
          expect(existsSync(proof)).toBe(true);
          await service.releaseTrackCheckouts(projectId);
          expect(await storage.listWorktrees(projectId)).toEqual([]);
          expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain(row.path);
          expect(await released(row.path)).toEqual([]);
          expect(
            (await readdir(dirname(row.path))).some((entry) => entry.endsWith('.staged')),
          ).toBe(false);
        },
      );
    });

    it('releases the track without removing an unrelated missing worktree registration', async () => {
      const row = await activeCheckout('topic');
      const other = join(directory, 'unmanaged');
      git(root, 'worktree', 'add', '-b', 'unmanaged', other);
      const admin = git(other, 'rev-parse', '--absolute-git-dir');
      await file(other, 'part', 'staged only');
      git(other, 'add', 'part');
      await rename(other, join(directory, 'moved'));

      await service.releaseTrackCheckouts(projectId);
      const listing = git(root, 'worktree', 'list', '--porcelain');
      expect(listing).not.toContain(row.path);
      expect(listing).toContain(other);
      expect(git(root, '--git-dir', admin, 'show', ':part')).toBe('staged only');
    });

    it('refuses to remove a folder recreated before registration cleanup', async () => {
      const { path } = await activeCheckout('topic');
      const remove = rm;
      const race = jest.spyOn(fsPromises, 'rm').mockImplementation(async (target, options) => {
        await remove(target, options);
        if (String(target).startsWith(path + '.released-') && !options?.recursive)
          await file(path, 'work', 'new work');
      });
      try {
        await expect(service.releaseTrackCheckouts(projectId)).rejects.toMatchObject({
          code: 'WORKTREE_RELEASE_FAILED',
          message: expect.stringContaining('checkout path reappeared'),
        });
      } finally {
        race.mockRestore();
      }
      expect(await readFile(join(path, 'work'), 'utf8')).toBe('new work');
      expect(git(root, 'worktree', 'list', '--porcelain')).toContain(path);
    });

    it('retains proof until the database delete succeeds on retry', async () => {
      const { path } = await activeCheckout('topic');
      database.sqlite.exec(`CREATE TEMP TRIGGER stop_release BEFORE DELETE ON worktrees
        BEGIN SELECT RAISE(ABORT, 'interrupted delete'); END`);
      await expect(service.releaseTrackCheckouts(projectId)).rejects.toThrow('interrupted delete');
      database.sqlite.exec('DROP TRIGGER stop_release');
      const siblings = await released(path);
      expect(siblings).toHaveLength(1);
      expect(existsSync(join(dirname(path), siblings[0], '.git'))).toBe(false);
      expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain(path);
      await service.releaseTrackCheckouts(projectId);
      expect(await storage.listWorktrees(projectId)).toEqual([]);
      expect(await released(path)).toEqual([]);
    });

    it.each(['missing checkout', 'locked checkout'])(
      'refuses a %s before releasing any track',
      async (reason) => {
        const first = await activeCheckout('first');
        const { path } = await activeCheckout('second');
        if (reason === 'missing checkout') await rm(path, { recursive: true });
        else git(root, 'worktree', 'lock', '--reason', 'busy', path);
        await expect(service.releaseTrackCheckouts(projectId)).rejects.toMatchObject({
          code: 'TRACKS_DIRTY',
          details: { tracks: [{ name: 'SECOND', reason, path }] },
        });
        expect(existsSync(first.path)).toBe(true);
      },
    );

    it('ignores old release evidence once a checkout has been rebuilt', async () => {
      const { path } = await activeCheckout('topic');
      const remove = rm;
      const cleanup = jest.spyOn(fsPromises, 'rm').mockImplementation(async (target, options) => {
        if (String(target).startsWith(path + '.released-') && options?.recursive)
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        await remove(target, options);
      });
      try {
        await service.releaseTrackCheckouts(projectId);
      } finally {
        cleanup.mockRestore();
      }
      await service.materializeTrackCheckouts(projectId);
      expect(await released(path)).toHaveLength(1);
      await file(path, 'work', 'edited');
      await expect(service.releaseTrackCheckouts(projectId)).rejects.toMatchObject({
        code: 'TRACKS_DIRTY',
      });
      expect(await released(path)).toEqual([]);
      expect(await readFile(join(path, 'work'), 'utf8')).toBe('edited');
      await rm(join(path, 'work'));
      await mkdir(path + '.released-456');
      await service.releaseTrackCheckouts(projectId);
      expect(await released(path)).toEqual([]);
      expect(existsSync(path)).toBe(false);
    });

    it('reads the index of a rebuilt checkout although an old release folder remains', async () => {
      const { path } = await activeCheckout('topic');
      const remove = rm;
      const cleanup = jest.spyOn(fsPromises, 'rm').mockImplementation(async (target, options) => {
        if (String(target).startsWith(path + '.released-') && options?.recursive)
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        await remove(target, options);
      });
      try {
        await service.releaseTrackCheckouts(projectId);
      } finally {
        cleanup.mockRestore();
      }
      await service.materializeTrackCheckouts(projectId);
      expect(await released(path)).toHaveLength(1);
      const admin = git(path, 'rev-parse', '--absolute-git-dir');
      await file(path, 'file.txt', 'staged');
      git(path, 'add', 'file.txt');
      await file(path, 'file.txt', 'working');
      await rename(path, join(directory, 'elsewhere'));
      const reason = expect.stringContaining(
        'staged change in the index of the missing checkout: file.txt',
      );
      await expect(service.listOnHost(projectId)).resolves.toMatchObject({
        lanes: [{ inspection: { name: 'TOPIC', reason } }],
      });
      await expect(service.releaseTrackCheckouts(projectId)).rejects.toMatchObject({
        code: 'TRACKS_DIRTY',
        details: { tracks: [{ name: 'TOPIC', reason }] },
      });
      expect(git(root, '--git-dir', admin, 'show', ':file.txt')).toBe('staged');
    });

    it('recovers the row of a dirty checkout and warns without moving an unregistered or wrong branch folder', async () => {
      const dirty = await activeCheckout('dirty');
      const plain = await activeCheckout('plain');
      const wrong = await activeCheckout('wrong');
      await storage.deleteWorktree(dirty.id);
      await file(dirty.path, 'work', 'staged');
      git(dirty.path, 'add', 'work');
      await file(dirty.path, 'work', 'edited');
      git(root, 'worktree', 'remove', '--', plain.path);
      await file(plain.path, 'keep', 'mine');
      git(wrong.path, 'switch', '-c', 'another');
      const result = await service.materializeTrackCheckouts(projectId, undefined, true);
      expect(result.built).toEqual([]);
      expect(result.warnings.map((w) => w.name).sort()).toEqual(['PLAIN', 'WRONG']);
      expect(await storage.getWorktreeByName(projectId, 'dirty')).toMatchObject({
        trackId: dirty.trackId,
      });
      expect(git(dirty.path, 'show', ':work')).toBe('staged');
      expect(await readFile(join(dirty.path, 'work'), 'utf8')).toBe('edited');
      expect(await readFile(join(plain.path, 'keep'), 'utf8')).toBe('mine');
      expect(git(wrong.path, 'branch', '--show-current')).toBe('another');
    });

    async function addSubmodule(path: string, variant = 'normal') {
      const origin = join(directory, 'origin-' + crypto.randomUUID());
      await mkdir(origin);
      git(origin, 'init', '-b', 'main');
      function configure(repo: string) {
        git(repo, 'config', 'user.name', 'Fixture');
        git(repo, 'config', 'user.email', 'fixture@example.test');
        git(repo, 'config', 'core.hooksPath', join(directory, 'hooks'));
      }
      configure(origin);
      const first = await commitFile(origin, 'part', 'first');
      await commitFile(origin, 'part', 'second');
      if (variant === 'env') await commitFile(origin, '.gitignore', '.env*\n');
      if (variant === 'tag') {
        git(origin, 'switch', '--detach', first);
        await commitFile(origin, 'part', 'tagged');
        git(origin, 'tag', 'pin');
        git(origin, 'switch', 'main');
      }
      const sub = join(path, 'lib');
      const url = 'file://' + origin;
      if (variant === 'embedded') {
        git(path, 'clone', url, 'lib');
      } else {
        git(
          path,
          '-c',
          'protocol.file.allow=always',
          'submodule',
          'add',
          ...(variant === 'shallow' ? ['--depth', '1'] : []),
          url,
          'lib',
        );
        git(path, 'config', '-f', '.gitmodules', 'submodule.lib.ignore', 'dirty');
        git(path, 'add', '.gitmodules');
      }
      configure(sub);
      if (variant === 'shallow') {
        git(sub, 'fetch', '--depth', '1', 'origin', first);
        git(sub, 'switch', '--detach', first);
        expect(git(sub, 'rev-parse', '--is-shallow-repository')).toBe('true');
      }
      if (variant === 'tag') git(sub, 'switch', '--detach', 'pin');
      if (variant === 'shallow' || variant === 'tag')
        expect(git(sub, 'branch', '-r', '--contains', 'HEAD')).toBe('');
      git(path, 'add', 'lib');
      git(path, 'commit', '-m', 'pin library');
      return sub;
    }

    async function stageSubmodule(sub: string, name = 'part') {
      await file(sub, name, 'staged only');
      git(sub, 'add', name);
      await file(sub, name, 'edited again');
      return git(sub, 'rev-parse', '--absolute-git-dir');
    }

    function expectStaged(admin: string, spec = ':part', expected = 'staged only') {
      expect(
        execFileSync('git', ['--git-dir=' + admin, 'show', spec], {
          cwd: root,
          env: { ...process.env, GIT_WORK_TREE: '.' },
          encoding: 'utf8',
        }),
      ).toBe(expected);
    }

    describe('project discard confirmation', () => {
      it('requires a new HTTP confirmation when a changed submodule gains stashes or unpublished commits', async () => {
        const api = await createApiTestApp();
        try {
          const { projectId: id, leadAgentId } = seedGitProject(api);
          const { path: lane } = await api.app
            .get(WorktreesService)
            .create(id, leadAgentId, { name: 'lane' });
          const lib = await addSubmodule(lane);
          const admin = git(lib, 'rev-parse', '--absolute-git-dir');
          git(lib, 'switch', '--detach', 'HEAD~1');
          const remove = (discardToken?: string) =>
            api.app.inject({
              method: 'DELETE',
              url: '/api/projects/' + id,
              query: discardToken ? { discardToken } : {},
            });

          async function report(token?: string) {
            const response = await remove(token);
            expect(response.statusCode).toBe(409);
            expect(response.json()).toMatchObject({ code: 'PROJECT_CHECKOUTS_NOT_CLEAN' });
            const { details } = response.json<{ details: ProjectCheckoutInspection }>();
            expect(details.checkouts).toMatchObject([{ path: lane, files: [{ path: 'lib' }] }]);
            expect(response.body).not.toContain('private content');
            expect(existsSync(admin)).toBe(true);
            expect(existsSync(lane)).toBe(true);
            return details;
          }

          let current = await report();
          for (const version of ['first', 'second']) {
            await writeFile(join(lib, 'private.txt'), 'private content ' + version);
            git(lib, 'stash', 'push', '-u');
            const fresh = await report();
            expect(fresh.discardToken).not.toBe(current.discardToken);
            if (version === 'first') expect(current.checkouts[0].localWork).toEqual([]);
            expect(fresh.checkouts[0].localWork).toMatchObject([
              {
                path: 'lib',
                reason: expect.stringMatching(/stash/i),
                identity: expect.any(String),
              },
            ]);
            expect(await report(current.discardToken)).toEqual(fresh);
            current = fresh;
          }
          const tip = git(lib, 'rev-parse', 'refs/stash');
          git(lib, 'stash', 'drop', 'stash@{1}');
          expect(git(lib, 'rev-parse', 'refs/stash')).toBe(tip);
          const reduced = await report(current.discardToken);
          expect(reduced.discardToken).not.toBe(current.discardToken);
          current = reduced;
          for (const message of ['private commit', 'another private commit']) {
            await commitFile(lib, 'part', message);
            const fresh = await report(current.discardToken);
            expect(fresh.checkouts[0].localWork).toContainEqual(
              expect.objectContaining({
                path: 'lib',
                reason: expect.stringMatching(/unpublished commits/),
              }),
            );
            expect(fresh.discardToken).not.toBe(current.discardToken);
            current = fresh;
          }
          git(lib, 'remote', 'remove', 'origin');
          const noRemote = await report(current.discardToken);
          expect(noRemote.checkouts[0].localWork).toContainEqual(
            expect.objectContaining({ path: 'lib', reason: expect.stringMatching(/no remote/) }),
          );
          expect((await remove(noRemote.discardToken)).statusCode).toBe(200);
          expect(existsSync(admin)).toBe(false);
        } finally {
          await api.close();
        }
      }, 30_000);

      it.each(['missing', 'broken link'])(
        'binds each staged checkout and submodule version to the token (%s)',
        async (kind) => {
          const { path } = await activeCheckout('topic');
          const sub = await addSubmodule(path);
          const moduleAdmin = await stageSubmodule(sub);
          const admin = git(path, 'rev-parse', '--absolute-git-dir');
          await file(path, 'saved', 'first staged bytes');
          git(path, 'add', 'saved');
          await rm(path, { recursive: true });
          if (kind === 'broken link') await file(path, '.git', 'gitdir: missing\n');

          let report = await service.inspectProjectCheckouts(projectId);
          expect(report.checkouts).toMatchObject([
            {
              path,
              state: kind === 'missing' ? 'work' : 'detached',
              files: [],
              localWork: [
                { path: 'lib/part', reason: expect.stringMatching(/staged change.*submodule/i) },
                { path: 'saved', reason: expect.stringMatching(/staged change.*checkout/i) },
              ],
            },
          ]);
          for (const [dir, name, changed] of [
            [moduleAdmin, 'part', 0],
            [admin, 'saved', 1],
          ] as const) {
            const args = ['--git-dir=' + dir, '--work-tree=' + root];
            await file(root, 'replacement', 'updated private bytes');
            const blob = git(root, ...args, 'hash-object', '-w', 'replacement');
            git(root, ...args, 'update-index', '--cacheinfo', '100644,' + blob + ',' + name);
            const fresh = await service.inspectProjectCheckouts(projectId);
            expect(fresh.checkouts[0].localWork[changed].identity).not.toBe(
              report.checkouts[0].localWork[changed].identity,
            );
            expect(fresh.discardToken).not.toBe(report.discardToken);
            expect(JSON.stringify(fresh)).not.toContain('updated private bytes');
            await expect(
              service.removeProjectCheckouts(projectId, report.discardToken),
            ).rejects.toMatchObject({
              code: 'PROJECT_CHECKOUTS_NOT_CLEAN',
              statusCode: 409,
              details: fresh,
            });
            expect(git(root, ...args, 'show', ':' + name)).toBe('updated private bytes');
            report = fresh;
          }
          await service.removeProjectCheckouts(projectId, report.discardToken);
          expect(existsSync(admin)).toBe(false);
        },
        30_000,
      );

      it('protects a private tagged commit on detached HEAD and when only its tag remains', async () => {
        const { path } = await service.create(projectId, leadId, { name: 'tagged' });
        const sub = await addSubmodule(path);
        git(sub, 'switch', '--detach', 'HEAD~1');
        const published = git(sub, 'rev-parse', 'HEAD');
        const before = await service.inspectProjectCheckouts(projectId);
        expect(before.checkouts).toMatchObject([{ path, files: [{ path: 'lib' }], localWork: [] }]);

        const commit = await commitFile(sub, 'part', 'private tagged work');
        const untagged = await service.inspectProjectCheckouts(projectId);
        git(sub, 'tag', 'private', commit);
        for (const state of ['detached HEAD', 'tag only']) {
          if (state === 'tag only') git(sub, 'switch', '--detach', published);
          const fresh = await service.inspectProjectCheckouts(projectId);
          expect(fresh.checkouts[0].localWork).toContainEqual(
            expect.objectContaining({
              path: 'lib',
              reason: expect.stringMatching(/unpublished commits/),
            }),
          );
          expect(fresh.checkouts[0].localWork).toContainEqual(
            expect.objectContaining({ path: 'lib', reason: expect.stringMatching(/local tags/) }),
          );
          expect(fresh.discardToken).not.toBe(before.discardToken);
          expect(fresh.discardToken).not.toBe(untagged.discardToken);
          await expect(
            service.removeProjectCheckouts(projectId, before.discardToken),
          ).rejects.toMatchObject({
            code: 'PROJECT_CHECKOUTS_NOT_CLEAN',
            statusCode: 409,
            details: fresh,
          });
          expect(git(sub, 'show', 'private:part')).toBe('private tagged work');
        }
      });

      it.each(['before inventory', 'after the reflog read'])(
        'refuses a second stash %s during the final per-checkout read',
        async (when) => {
          const { path } = await activeCheckout('topic');
          const sub = await addSubmodule(path);
          await file(sub, 'part', 'first');
          git(sub, 'stash', 'push');
          const report = await service.inspectProjectCheckouts(projectId);
          const runner = module.get(WorktreeGitRunner);
          const run = runner.run.bind(runner);
          let reads = 0;
          jest.spyOn(runner, 'run').mockImplementation(async (cwd, args, options) => {
            const atBarrier =
              when === 'before inventory'
                ? args[0] === 'ls-files' && args.includes('--stage') && !args.includes('-v')
                : args.includes('reflog') && args.includes('show');
            if (cwd !== path || !atBarrier || ++reads !== 2) return run(cwd, args, options);
            const captured =
              when === 'after the reflog read' ? await run(cwd, args, options) : undefined;
            await file(sub, 'part', 'second private edit');
            git(sub, 'stash', 'push');
            return captured ?? run(cwd, args, options);
          });
          await expect(
            service.removeProjectCheckouts(projectId, report.discardToken),
          ).rejects.toMatchObject({
            code: 'PROJECT_CHECKOUTS_NOT_CLEAN',
            details: {
              discardToken: expect.not.stringMatching(report.discardToken),
              checkouts: [
                {
                  path,
                  files: [],
                  localWork: [{ path: 'lib', reason: expect.stringMatching(/stash/i) }],
                },
              ],
            },
          });
          expect(git(sub, 'show', 'stash:part')).toBe('second private edit');
        },
      );
    });

    describe('submodule indexes without working folders', () => {
      it.each(['missing track', 'no row', 'empty folder', 'nested'])(
        'keeps the staged version on preflight and release (%s)',
        async (kind) => {
          const row = await activeCheckout('topic');
          const sub = await addSubmodule(row.path);
          const nested = kind === 'nested';
          const folder = nested ? await addSubmodule(sub) : sub;
          if (nested) {
            git(sub, 'push', 'origin', 'HEAD:refs/heads/topic');
            git(row.path, 'add', 'lib');
            git(row.path, 'commit', '-m', 'pin nested library');
          }
          const admin = await stageSubmodule(folder);
          const filePath = nested ? 'lib/lib/part' : 'lib/part';
          const reason = expect.stringContaining(filePath);
          if (kind === 'empty folder' || nested) {
            await rename(folder, join(directory, 'elsewhere'));
            await mkdir(folder);
            expect(git(row.path, 'status', '--porcelain')).toBe('');
            await expect(
              service.removeTrackCheckout(projectId, row.trackId!),
            ).rejects.toMatchObject({
              code: 'WORKTREE_DIRTY',
              message: reason,
              details: { files: [{ path: filePath }] },
            });
          } else {
            await rename(row.path, join(directory, 'elsewhere'));
            if (kind === 'no row') await storage.deleteWorktree(row.id);
            else
              await expect(
                service.createTrackCheckout(projectId, row.trackId!, {
                  existingBranch: row.branch,
                }),
              ).rejects.toMatchObject({
                code: 'WORKTREE_DIRTY',
                message: reason,
              });
          }
          await expect(service.listOnHost(projectId)).resolves.toMatchObject({
            lanes: [{ inspection: { reason } }],
          });
          await expect(service.releaseTrackCheckouts(projectId)).rejects.toMatchObject({
            code: 'TRACKS_DIRTY',
            details: { tracks: [{ reason }] },
          });
          expectStaged(admin);
        },
      );

      it.each(['missing', 'unknown'])(
        'retains the staged version during a checkout build (%s)',
        async (status) => {
          const { path, trackId } = await activeCheckout('topic');
          const admin = await stageSubmodule(await addSubmodule(path));
          await rename(path, join(directory, 'elsewhere'));
          if (status === 'unknown') await file(path, '.git', 'gitdir: ' + admin + '-stale\n');
          await expect(service.inspectTrackCheckout(projectId, trackId!)).resolves.toMatchObject({
            status,
          });
          const { built, warnings } = await service.materializeTrackCheckouts(projectId);
          expect(built).toEqual([]);
          expect(warnings).toContainEqual(
            expect.objectContaining({ reason: expect.stringContaining('lib/part') }),
          );
          expectStaged(admin);
        },
      );

      it('shows how to read a staged addition before updating a deinitialized submodule', async () => {
        const { path } = await activeCheckout('topic');
        const admin = await stageSubmodule(await addSubmodule(path), 'extra');
        git(path, 'submodule', 'deinit', '-f', 'lib');
        const reason = (await service.listOnHost(projectId)).lanes[0].inspection?.reason;
        expect(reason).toContain('lib/extra');
        expect(reason).toContain('GIT_WORK_TREE=. git --git-dir=' + admin + ' show :extra');
        expect(reason).toContain('git submodule update resets');
        expect(reason).not.toContain('Restore');
        expectStaged(admin, ':extra');
      });

      it('reports only the available stages of each unmerged submodule file', async () => {
        const { path, trackId } = await activeCheckout('topic');
        const sub = await addSubmodule(path);
        const admin = git(sub, 'rev-parse', '--absolute-git-dir');
        const versions = [
          ['part', 1, 'second'],
          ['part', 2, 'ours'],
          ['part', 3, 'theirs'],
          ['extra', 2, 'added here'],
          ['extra', 3, 'added there'],
        ] as const;
        git(sub, 'rm', '--cached', 'part');
        const entries = [];
        for (const [fileName, stage, contents] of versions) {
          await file(sub, fileName, contents);
          const hash = git(sub, 'hash-object', '-w', fileName);
          entries.push(`100644 ${hash} ${stage}\t${fileName}\n`);
        }
        execFileSync('git', ['-C', sub, 'update-index', '--index-info'], {
          input: entries.join(''),
        });
        await rename(path, join(directory, 'elsewhere'));

        const reason = (await service.listOnHost(projectId)).lanes[0].inspection?.reason;
        await expect(service.removeTrackCheckout(projectId, trackId!)).rejects.toMatchObject({
          code: 'WORKTREE_DIRTY',
          message: expect.stringContaining('lib/extra'),
        });
        expect(git(root, 'worktree', 'list', '--porcelain')).toContain(path);
        expect(reason).toContain('git submodule update resets');
        expect(reason).not.toContain('Restore');
        const prefix = 'GIT_WORK_TREE=. git --git-dir=' + admin + ' show ';
        const commands = reason?.split('`').filter((part) => part.startsWith(prefix));
        expect(commands).toHaveLength(versions.length);
        for (const [fileName, stage, contents] of versions) {
          const spec = `:${stage}:${fileName}`;
          expect(commands).toContain(prefix + spec);
          expectStaged(admin, spec, contents);
        }

        const before = await service.inspectProjectCheckouts(projectId);
        await file(root, 'resolution', 'new conflict side');
        const args = ['--git-dir=' + admin, '--work-tree=' + root];
        const blob = git(root, ...args, 'hash-object', '-w', 'resolution');
        execFileSync('git', [...args, 'update-index', '--index-info'], {
          input: `100644 ${blob} 2\textra\n`,
          cwd: root,
        });
        const after = await service.inspectProjectCheckouts(projectId);
        expect(after.discardToken).not.toBe(before.discardToken);
        expect(after.checkouts[0].localWork).toMatchObject([
          {
            path: 'lib/extra',
            identity: expect.not.stringMatching(before.checkouts[0].localWork[0].identity),
          },
          before.checkouts[0].localWork[1],
        ]);
      });

      it('keeps the registration when Git cannot read a submodule index', async () => {
        const { path, trackId } = await activeCheckout('topic');
        const admin = git(await addSubmodule(path), 'rev-parse', '--absolute-git-dir');
        await rename(path, join(directory, 'elsewhere'));
        await file(admin, 'index', 'broken');
        await expect(service.removeTrackCheckout(projectId, trackId!)).rejects.toMatchObject({
          code: 'WORKTREE_STATE_UNKNOWN',
        });
        expect(existsSync(admin)).toBe(true);
      });

      describe.each(['deinitialized', 'no index', 'recursive reset'])('%s', (kind) => {
        it.each(['release', 'Remove', 'Restore', 'build'])('allows %s', async (action) => {
          const { path, branch, trackId } = await activeCheckout('topic');
          const base = git(path, 'rev-parse', 'HEAD');
          const admin = git(await addSubmodule(path), 'rev-parse', '--absolute-git-dir');
          if (kind === 'recursive reset') {
            git(path, '-c', 'submodule.recurse=true', 'reset', '--hard', base);
            expect(existsSync(join(admin, 'index'))).toBe(true);
            expect(git(root, '--git-dir=' + admin, '--work-tree=.', 'ls-files')).toBe('');
          } else {
            git(path, 'submodule', 'deinit', 'lib');
            if (kind === 'no index') await rm(join(admin, 'index'));
          }
          if (action === 'Restore' || action === 'build') {
            await rename(path, join(directory, 'elsewhere'));
            if (action === 'Restore')
              await service.createTrackCheckout(projectId, trackId!, { existingBranch: branch });
            else
              await expect(service.materializeTrackCheckouts(projectId)).resolves.toMatchObject({
                built: [{ path }],
                warnings: [],
              });
            expect(git(path, 'branch', '--show-current')).toBe(branch);
          } else {
            await expect(service.listOnHost(projectId)).resolves.toMatchObject({
              lanes: [{ inspection: { reason: null } }],
            });
            if (action === 'release') await service.releaseTrackCheckouts(projectId);
            else await service.removeTrackCheckout(projectId, trackId!);
            expect(existsSync(path)).toBe(false);
          }
          expect(existsSync(admin)).toBe(false);
        });
      });
    });

    describe('work hidden from status', () => {
      it.each([
        ['assume-unchanged', 'file.txt', /hidden.*file\.txt/i],
        ['skip-worktree', 'file.txt', /hidden.*file\.txt/i],
        ['dirty', 'lib', /submodule.*lib/i],
        ['untracked', 'lib', /submodule.*lib/i],
        ['local', 'lib', /lib.*push/i],
        ['embedded', 'lib', /lib.*push/i],
        ['shallow', 'lib', /lib.*git fetch --unshallow.*push/i],
      ] as const)(
        'protects %s work during release and Remove until explicit discard',
        async (kind, relativePath, reason) => {
          const first = await activeCheckout('a-clean');
          const row = await activeCheckout('topic');
          const { path } = row;
          let protectedPath: string;
          if (kind === 'assume-unchanged' || kind === 'skip-worktree') {
            git(path, 'update-index', '--' + kind, 'file.txt');
            await file(path, 'file.txt', 'hidden edit');
            protectedPath = join(path, 'file.txt');
          } else {
            const sub = await addSubmodule(path, kind);
            if (kind === 'dirty' || kind === 'untracked') {
              if (kind === 'untracked') {
                git(path, 'config', 'diff.ignoreSubmodules', 'all');
                git(path, 'config', 'submodule.lib.ignore', 'all');
              }
              const name = kind === 'dirty' ? 'part' : 'extra';
              await file(sub, name, 'hidden edit');
              protectedPath = join(sub, name);
            } else {
              await commitFile(sub, 'part', 'only copy');
              git(path, 'add', 'lib');
              git(path, 'commit', '-m', 'commit gitlink');
              protectedPath = join(git(sub, 'rev-parse', '--absolute-git-dir'), 'HEAD');
            }
          }
          expect(git(path, 'status', '--porcelain')).toBe('');
          const index = join(git(path, 'rev-parse', '--absolute-git-dir'), 'index');
          const before = await readFile(index);
          const content = await readFile(protectedPath);
          await expect(service.releaseTrackCheckouts(projectId)).rejects.toMatchObject({
            code: 'TRACKS_DIRTY',
            details: { tracks: [{ name: 'TOPIC', reason: expect.stringMatching(reason) }] },
          });
          expect(existsSync(first.path)).toBe(true);
          await expect(service.removeTrackCheckout(projectId, row.trackId!)).rejects.toMatchObject({
            code: 'WORKTREE_DIRTY',
            details: {
              files: expect.arrayContaining([expect.objectContaining({ path: relativePath })]),
            },
          });
          expect(await readFile(protectedPath)).toEqual(content);
          expect(await readFile(index)).toEqual(before);
          await service.removeTrackCheckout(projectId, row.trackId!, { discard: true });
          expect(existsSync(path)).toBe(false);
        },
      );

      it.each(['release', 'Remove'] as const)(
        '%s requires an identical project copy of an ignored submodule env file',
        async (action) => {
          const { path, trackId } = await activeCheckout('topic');
          const sub = await addSubmodule(path, 'env');
          await file(sub, '.env.local', 'private');
          const name = 'lib/.env.local';
          const remove = () =>
            action === 'release'
              ? service.releaseTrackCheckouts(projectId)
              : service.removeTrackCheckout(projectId, trackId!);
          const refusal =
            action === 'release'
              ? {
                  code: 'TRACKS_DIRTY',
                  details: { tracks: [{ name: 'TOPIC', reason: expect.stringContaining(name) }] },
                }
              : { code: 'WORKTREE_LOCAL_ENV', details: { files: [], differingEnvFiles: [name] } };
          await expect(remove()).rejects.toMatchObject(refusal);
          await file(root, name, 'different');
          await expect(remove()).rejects.toMatchObject(refusal);
          expect(await readFile(join(path, name), 'utf8')).toBe('private');
          await file(root, name, 'private');
          await remove();
          expect(existsSync(path)).toBe(false);
          expect(await readFile(join(root, name), 'utf8')).toBe('private');
        },
      );

      it.each([
        ['.env.local', 'directory'],
        ['lib/.env.local', 'directory'],
        ['lib/.env.local', 'missing'],
      ])(
        'allows explicit discard of %s when the root path is %s',
        async (name, rootPath) => {
          const api = await createApiTestApp();
          try {
            const { projectId: id } = seedGitProject(api);
            const tracks = api.app.get(TracksService);
            const { checkoutPath: path, id: trackId } = await tracks.create(id, { name: 'Topic' });
            if (name.startsWith('lib/')) await addSubmodule(path, 'env');
            await file(path, name, 'private');
            if (rootPath === 'directory') await mkdir(join(root, name), { recursive: true });
            await expect(
              api.app.get(WorktreesService).inspectTrackCheckout(id, trackId),
            ).resolves.toMatchObject({
              status: 'dirty',
              differingEnvFiles: [name],
            });
            await expect(tracks.remove(id, trackId)).rejects.toMatchObject({
              code: 'WORKTREE_LOCAL_ENV',
              details: { differingEnvFiles: [name] },
            });
            expect(await readFile(join(path, name), 'utf8')).toBe('private');
            await tracks.remove(id, trackId, true);
            expect(existsSync(path)).toBe(false);
          } finally {
            await api.close();
          }
        },
        30000,
      );

      it('reports the full nested submodule env path even when a root file blocks the directory', async () => {
        const { path, trackId } = await activeCheckout('topic');
        const sub = await addSubmodule(path);
        const nested = await addSubmodule(sub, 'env');
        await file(nested, '.env', 'private');
        await file(root, 'lib', 'regular file');
        await expect(service.inspectTrackCheckout(projectId, trackId!)).resolves.toMatchObject({
          status: 'dirty',
          differingEnvFiles: ['lib/lib/.env'],
        });
      });

      it('accepts ignored submodule env files during update from base and merge', async () => {
        const { path, trackId } = await activeCheckout('topic');
        const sub = await addSubmodule(path, 'env');
        await file(sub, '.env', 'private');
        await commitFile(root, 'advance', 'new base');
        const { headSha } = await service.updateTrackFromBase(projectId, trackId!);
        await expect(
          service.mergeTrackCheckout(projectId, trackId!, headSha),
        ).resolves.toMatchObject({ newSha: headSha });
        expect(await readFile(join(sub, '.env'), 'utf8')).toBe('private');
      });

      describe.each(['release', 'Remove', 'project delete'] as const)(
        'last check before %s',
        (action) => {
          it.each([
            [
              'ordinary file',
              'late.txt',
              action === 'project delete' ? 'hidden' : 'index',
              'WORKTREE_DIRTY',
              /uncommitted/,
            ],
            ['detached commit', null, 'index', 'WORKTREE_WRONG_BRANCH', /detached HEAD/],
            ['assume-unchanged', 'file.txt', 'env', 'WORKTREE_DIRTY', /hidden/],
            ['skip-worktree', 'file.txt', 'env', 'WORKTREE_DIRTY', /hidden/],
            ['submodule env', 'lib/.env', 'history', 'WORKTREE_LOCAL_ENV', /lib\/\.env/],
            ['submodule edit', 'lib/part', 'env', 'WORKTREE_DIRTY', /submodule/],
          ] as const)('preserves a late %s', async (kind, name, barrier, code, reason) => {
            const { path, trackId } = await activeCheckout('topic');
            if (kind.startsWith('submodule')) await addSubmodule(path, 'env');

            const runner = module.get(WorktreeGitRunner);
            const run = runner.run.bind(runner);
            let reads = 0;
            let commit: string | undefined;
            jest.spyOn(runner, 'run').mockImplementation(async (cwd, args, options) => {
              const atBarrier = {
                index: args[0] === 'ls-files' && args.includes('--stage') && !args.includes('-v'),
                hidden: args[0] === 'ls-files' && args.includes('--stage') && args.includes('-v'),
                history: args.includes('rev-list') && args.includes('--remotes'),
                env:
                  args[0] === 'ls-files' &&
                  args.includes('--ignored') &&
                  !args.includes('--directory'),
              };
              // Bulk operations inspect all checkouts before the final check of each one.
              if (cwd === path && atBarrier[barrier] && ++reads === (action === 'Remove' ? 1 : 2)) {
                if (name === null) {
                  git(path, 'switch', '--detach');
                  git(path, 'commit', '--allow-empty', '-m', 'private');
                  commit = git(path, 'rev-parse', 'HEAD');
                } else {
                  if (kind === 'assume-unchanged' || kind === 'skip-worktree') {
                    git(path, 'update-index', '--' + kind, name);
                  }
                  await file(path, name, 'late');
                }
              }
              return run(cwd, args, options);
            });

            if (action === 'project delete') {
              await expect(service.removeProjectCheckouts(projectId)).rejects.toMatchObject({
                code: 'PROJECT_CHECKOUTS_NOT_CLEAN',
                statusCode: 409,
                details: {
                  checkouts: [
                    {
                      path,
                      state: name === null ? 'blocked' : 'work',
                      ...(kind === 'ordinary file' && { files: [{ path: name }] }),
                    },
                  ],
                },
              });
            } else if (action === 'release') {
              await expect(service.releaseTrackCheckouts(projectId)).rejects.toMatchObject({
                code: 'TRACKS_DIRTY',
                details: {
                  tracks: [{ name: 'TOPIC', path, reason: expect.stringMatching(reason) }],
                },
              });
            } else {
              await expect(service.removeTrackCheckout(projectId, trackId!)).rejects.toMatchObject({
                code,
              });
            }
            if (name === null) expect(git(path, 'rev-parse', 'HEAD')).toBe(commit);
            else expect(await readFile(join(path, name), 'utf8')).toBe('late');
          });
        },
      );

      it.each(['no remote', 'stash', 'local branch', 'nested', 'deinitialized'])(
        'checks %s even when the pinned commit is on the remote',
        async (kind) => {
          const { path } = await activeCheckout('topic');
          const sub = await addSubmodule(path);
          let reason = /lib.*push/i;
          if (kind === 'no remote') {
            git(sub, 'remote', 'remove', 'origin');
            reason = /lib.*no remote/i;
          } else if (kind === 'stash') {
            await file(sub, 'part', 'stash');
            git(sub, 'stash', 'push');
            reason = /lib.*stash/i;
          } else {
            const folder = kind === 'nested' ? await addSubmodule(sub) : sub;
            if (kind === 'nested') reason = /lib\/lib.*push/i;
            git(folder, 'switch', '-c', 'private');
            await commitFile(folder, 'part', 'not published');
            git(folder, 'switch', 'main');
            if (kind === 'deinitialized') git(path, 'submodule', 'deinit', 'lib');
          }
          await expect(service.releaseTrackCheckouts(projectId)).rejects.toMatchObject({
            code: 'TRACKS_DIRTY',
            details: { tracks: [{ name: 'TOPIC', reason: expect.stringMatching(reason) }] },
          });
          expect(existsSync(path)).toBe(true);
        },
      );

      it('keeps merge independent of removal and checks the hidden change again without a checkout row', async () => {
        const { path, id, trackId } = await activeCheckout('topic');
        const sha = await commitFile(path, 'next', 'new');
        git(path, 'update-index', '--assume-unchanged', 'file.txt');
        await file(path, 'file.txt', 'hidden edit');
        await expect(
          service.mergeTrackCheckout(projectId, trackId!, sha, { updateFromBase: true }),
        ).resolves.toMatchObject({ newSha: sha });
        await storage.deleteWorktree(id);
        await expect(service.releaseTrackCheckouts(projectId)).rejects.toMatchObject({
          code: 'TRACKS_DIRTY',
        });
        expect(await readFile(join(path, 'file.txt'), 'utf8')).toBe('hidden edit');
      });

      it('preserves local submodule history when a moved checkout leaves only its registration', async () => {
        const { path, trackId, branch } = await activeCheckout('topic');
        const sub = await addSubmodule(path);
        await commitFile(sub, 'part', 'only copy');
        const admin = git(sub, 'rev-parse', '--absolute-git-dir');
        await rename(path, join(directory, 'moved'));
        await expect(service.inspectTrackCheckout(projectId, trackId!)).resolves.toMatchObject({
          status: 'missing',
          unsavedWork: [{ path: 'lib', reason: expect.stringMatching(/push/i) }],
        });
        for (const action of [
          () => service.removeTrackCheckout(projectId, trackId!),
          () => service.createTrackCheckout(projectId, trackId!, { existingBranch: branch }),
        ]) {
          await expect(action()).rejects.toMatchObject({
            code: 'WORKTREE_DIRTY',
            details: { files: [{ path: 'lib' }] },
          });
          expect(existsSync(admin)).toBe(true);
        }
        await service.removeTrackCheckout(projectId, trackId!, { discard: true });
        expect(existsSync(admin)).toBe(false);
      });

      it('recovers a missing checkout without deleting another missing track’s unpublished submodule commit', async () => {
        const protectedTrack = await activeCheckout('first');
        const other = await activeCheckout('second');
        const sub = await addSubmodule(protectedTrack.path);
        const commit = await commitFile(sub, 'part', 'only copy');
        const admin = git(sub, 'rev-parse', '--absolute-git-dir');
        await rename(protectedTrack.path, join(directory, 'moved'));
        await rename(other.path, other.path + '.released-123');

        const result = await service.materializeTrackCheckouts(projectId, undefined, true);
        expect(result.warnings).toMatchObject([
          { name: 'FIRST', reason: expect.stringMatching(/lib.*push/i) },
        ]);
        expect(result.built).toMatchObject([{ trackId: other.trackId, path: other.path }]);
        expect(git(other.path, 'branch', '--show-current')).toBe(other.branch);
        expect(git(root, 'worktree', 'list', '--porcelain')).toContain(protectedTrack.path);
        expect(git(root, '--git-dir', admin, '--work-tree', root, 'show', commit + ':part')).toBe(
          'only copy',
        );
      });

      it('restores submodule storage if moving the checkout fails', async () => {
        const { path } = await activeCheckout('topic');
        const sub = await addSubmodule(path);
        const commit = await commitFile(sub, 'part', 'only copy');
        await file(path, 'work', 'move me');
        const move = rename;
        const failure = jest
          .spyOn(fsPromises, 'rename')
          .mockImplementation(async (source, target) => {
            if (source === path) throw Object.assign(new Error('checkout busy'), { code: 'EBUSY' });
            return move(source, target);
          });
        try {
          const result = await service.materializeTrackCheckouts(projectId);
          expect(result.warnings).toMatchObject([
            { name: 'TOPIC', reason: expect.stringContaining('checkout busy') },
          ]);
          expect(git(sub, 'rev-parse', 'HEAD')).toBe(commit);
          expect(await readFile(join(path, 'work'), 'utf8')).toBe('move me');
        } finally {
          failure.mockRestore();
        }
      });

      it.each(['unregistered', 'unknown', 'dirty'])(
        'disconnects project links from a moved %s checkout and keeps them disconnected on retry',
        async (status) => {
          const { path, trackId } = await activeCheckout('topic');
          if (status === 'unregistered') await addSubmodule(path);
          const admin = git(path, 'rev-parse', '--absolute-git-dir');
          const nested = join(path, 'node_modules', 'old');
          await file(
            nested,
            '.git',
            'gitdir: ' + relative(nested, join(admin, 'modules', 'old')) + '\n',
          );
          await file(path, 'file.txt', 'saved edit');
          if (status === 'unregistered') {
            const backup = join(directory, 'backup');
            await rename(path, backup);
            git(root, 'worktree', 'prune', '--expire=now');
            await rename(backup, path);
          } else if (status === 'unknown') {
            await file(path, '.git', 'gitdir: ' + admin + '-stale\n');
          }
          await expect(service.inspectTrackCheckout(projectId, trackId!)).resolves.toMatchObject({
            status,
          });
          const result = await service.materializeTrackCheckouts(projectId);
          expect(result.built).toMatchObject([{ path }]);
          const leftover = result.warnings[0].leftoverPath!;
          for (const link of ['.git', 'lib/.git', 'node_modules/old/.git']) {
            expect(existsSync(join(leftover, link))).toBe(false);
          }
          for (let attempt = 0; attempt < 2; attempt++) {
            if (attempt) await service.materializeTrackCheckouts(projectId);
            expect(() => git(leftover, 'add', 'file.txt')).toThrow(/not a git repository/i);
            expect(git(path, 'diff', '--cached')).toBe('');
          }
        },
      );

      it.each(['release', 'retry', 'Cancel'])(
        'cleans readable links in an undeletable folder on %s after the top link is gone',
        async (kind) => {
          const { path } = await activeCheckout('topic');
          await addSubmodule(path);
          await file(path, 'node_modules/blocked/local', 'container file');
          const prefix = path + '.released-';
          if (kind !== 'release') await rename(path, prefix + '123');
          const remove = rm;
          const cleanup = jest
            .spyOn(fsPromises, 'rm')
            .mockImplementation(async (target, options) => {
              if (String(target).startsWith(prefix) && options?.recursive)
                throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
              await remove(target, options);
            });
          let topPresent: boolean | undefined;
          let skipped = false;
          const read = readdir;
          const walk = jest
            .spyOn(fsPromises, 'readdir')
            .mockImplementation(async (folder, options) => {
              const name = String(folder);
              if (name.startsWith(prefix)) {
                topPresent ??= existsSync(join(name, '.git'));
                if (name.endsWith('node_modules/blocked')) {
                  skipped = true;
                  throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
                }
              }
              return read(folder, options);
            });
          try {
            if (kind === 'Cancel') {
              await expect(
                service.materializeTrackCheckouts(projectId, undefined, true),
              ).resolves.toMatchObject({
                built: [{ path }],
                warnings: [],
              });
            } else {
              await service.releaseTrackCheckouts(projectId);
              expect(await storage.listWorktrees(projectId)).toEqual([]);
            }
          } finally {
            walk.mockRestore();
            cleanup.mockRestore();
          }
          expect(topPresent).toBe(false);
          expect(skipped).toBe(true);
          const saved = join(dirname(path), (await released(path))[0]);
          expect(existsSync(join(saved, '.git'))).toBe(false);
          expect(existsSync(join(saved, 'lib/.git'))).toBe(false);
          expect(existsSync(join(saved, 'lib/part'))).toBe(true);
        },
      );

      it('names a skipped leftover directory and still disconnects readable links', async () => {
        const { path } = await activeCheckout('topic');
        await addSubmodule(path);
        await file(path, 'node_modules/blocked/local', 'container file');
        await file(path, 'work', 'move me');
        const read = readdir;
        const walk = jest
          .spyOn(fsPromises, 'readdir')
          .mockImplementation(async (folder, options) => {
            if (String(folder).endsWith('node_modules/blocked'))
              throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
            return read(folder, options);
          });
        try {
          const result = await service.materializeTrackCheckouts(projectId);
          expect(result.built).toMatchObject([{ path }]);
          expect(result.warnings).toHaveLength(1);
          const [warning] = result.warnings;
          const saved = warning.leftoverPath!;
          expect(warning.reason).toContain(join(saved, 'node_modules/blocked'));
          expect(existsSync(join(saved, '.git'))).toBe(false);
          expect(existsSync(join(saved, 'lib/.git'))).toBe(false);
        } finally {
          walk.mockRestore();
        }
      });

      it('isolates the leftover submodule and saves its unpublished history outside Git', async () => {
        const { path } = await activeCheckout('topic');
        const sub = await addSubmodule(path);
        const commit = await commitFile(sub, 'part', 'only copy');
        await file(path, 'work', 'move me');
        const result = await service.materializeTrackCheckouts(projectId);
        expect(result.built).toHaveLength(1);
        const [warning] = result.warnings;
        expect(warning.modulesPath).toBe(warning.leftoverPath + '.modules');
        expect(warning.reason).toContain(warning.leftoverPath);
        expect(warning.reason).toContain(warning.modulesPath);
        const saved = join(warning.modulesPath!, 'lib');
        expect(git(root, '--git-dir', saved, '--work-tree', root, 'show', commit + ':part')).toBe(
          'only copy',
        );
        const leftover = warning.leftoverPath!;
        expect(existsSync(join(leftover, '.git'))).toBe(false);
        expect(existsSync(join(leftover, 'lib', '.git'))).toBe(false);
        expect(await readFile(join(leftover, 'lib', 'part'), 'utf8')).toBe('only copy');
        git(path, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init');
        expect(() => git(join(leftover, 'lib'), 'add', 'part')).toThrow(/not a git repository/i);
        expect(git(join(path, 'lib'), 'diff', '--cached')).toBe('');
      });

      it('fails closed when the submodule history cannot be read', async () => {
        const { path, trackId } = await activeCheckout('topic');
        const sub = await addSubmodule(path);
        const dir = git(sub, 'rev-parse', '--absolute-git-dir');
        await file(dir, 'refs/heads/broken', '1'.repeat(40) + '\n');
        await expect(service.inspectTrackCheckout(projectId, trackId!)).resolves.toMatchObject({
          status: 'unknown',
        });
        await expect(service.removeTrackCheckout(projectId, trackId!)).rejects.toMatchObject({
          code: 'WORKTREE_STATE_UNKNOWN',
        });
        expect(existsSync(path)).toBe(true);
      });

      it.each(['pushed', 'tag', 'shallow', 'sparse', 'flagged'])(
        'releases a clean %s checkout',
        async (variant) => {
          const { path } = await activeCheckout('topic');
          if (variant === 'sparse') {
            git(path, 'update-index', '--skip-worktree', 'file.txt');
            await rm(join(path, 'file.txt'));
          } else if (variant === 'flagged') {
            git(path, 'update-index', '--assume-unchanged', 'file.txt');
          } else {
            const sub = await addSubmodule(path, variant);
            if (variant === 'pushed') {
              await commitFile(sub, 'part', 'published');
              git(sub, 'push', 'origin', 'HEAD:refs/heads/topic');
              git(path, 'add', 'lib');
              git(path, 'commit', '-m', 'published gitlink');
            }
          }
          await service.releaseTrackCheckouts(projectId);
          expect(existsSync(path)).toBe(false);
        },
      );

      it('refuses a clean-looking submodule in handoff preflight and a hidden edit before stopping sessions', async () => {
        const api = await createApiTestApp();
        try {
          const seed = seedGitProject(api);
          const id = seed.projectId;
          const tracks = api.app.get(TracksService);
          const created = await tracks.create(id, { name: 'Topic' });
          const path = created.checkoutPath;
          git(path, 'update-index', '--assume-unchanged', 'file.txt');
          await file(path, 'file.txt', 'private');
          api.sqlite
            .prepare(
              "UPDATE sessions SET agent_id = ?, status = 'running', ended_at = NULL WHERE id = ?",
            )
            .run(created.ownerAgentId, seed.sessionId);
          await expect(tracks.remove(id, created.id)).rejects.toMatchObject({
            code: 'WORKTREE_DIRTY',
            details: { files: [{ path: 'file.txt' }] },
          });
          expect(
            api.sqlite.prepare('SELECT status FROM sessions WHERE id = ?').get(seed.sessionId),
          ).toEqual({ status: 'running' });
          git(path, 'update-index', '--no-assume-unchanged', 'file.txt');
          git(path, 'restore', 'file.txt');
          const sub = await addSubmodule(path, 'env');
          await file(sub, '.env.local', 'private');
          await expect(api.app.get(WorktreesService).listOnHost(id)).resolves.toMatchObject({
            lanes: [
              { dirty: true, inspection: { reason: expect.stringContaining('lib/.env.local') } },
            ],
          });
          await expect(tracks.remove(id, created.id)).rejects.toMatchObject({
            code: 'WORKTREE_LOCAL_ENV',
            details: { differingEnvFiles: ['lib/.env.local'] },
          });
          expect(
            api.sqlite.prepare('SELECT status FROM sessions WHERE id = ?').get(seed.sessionId),
          ).toEqual({ status: 'running' });
          await rm(join(sub, '.env.local'));
          await commitFile(sub, 'part', 'local');
          git(path, 'add', 'lib');
          git(path, 'commit', '-m', 'local gitlink');
          await expect(api.app.get(WorktreesService).listOnHost(id)).resolves.toMatchObject({
            lanes: [
              {
                dirty: true,
                inspection: { status: 'clean', reason: expect.stringMatching(/lib.*push/i) },
              },
            ],
          });
          await expect(
            api.app.get(RemoteWorktreeGuard).assertLocalHandoff(id),
          ).rejects.toMatchObject({
            code: 'TRACKS_DIRTY',
            details: { tracks: [{ name: 'Topic', reason: expect.stringMatching(/lib.*push/i) }] },
          });
        } finally {
          await api.close();
        }
      }, 30000);
    });

    it('releases only track checkouts during a freeze and rebuilds active branches after thaw', async () => {
      const lane = await service.create(projectId, leadId, { name: 'lane' });
      const first = await activeCheckout('first');
      const second = await activeCheckout('second');
      const head = await commitFile(first.path, 'feature.txt', 'committed work');
      const records = await storage.listTracks(projectId);
      await storage.setProjectFrozen(projectId, new Date().toISOString());
      await service.releaseTrackCheckouts(projectId);
      await expect(service.materializeTrackCheckouts(projectId)).rejects.toMatchObject({
        code: 'PROJECT_FROZEN',
      });
      expect(await storage.listWorktrees(projectId)).toEqual([laneWithoutRoot(lane)]);
      expect(await storage.listTracks(projectId)).toEqual(records);
      for (const row of [first, second]) {
        expect(existsSync(row.path)).toBe(false);
        expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain(row.path);
        expect(git(root, 'rev-parse', row.branch)).toHaveLength(40);
      }
      await storage.setProjectFrozen(projectId, null);
      await file(root, '.env.local', 'from home');
      await rm(join(root, '.git/info/exclude'));
      git(root, 'branch', '-D', first.branch);
      await track('inactive');
      const result = await service.materializeTrackCheckouts(projectId);
      expect(result.built).toMatchObject([{ trackId: second.trackId, path: second.path }]);
      expect(result.warnings).toMatchObject([
        { name: 'FIRST', reason: expect.stringMatching(/branch/i) },
      ]);
      expect(existsSync(first.path)).toBe(false);
      await expect(service.inspectTrackCheckout(projectId, second.trackId!)).resolves.toMatchObject(
        {
          status: 'clean',
          setupIncomplete: false,
        },
      );
      expect(await readFile(join(second.path, '.env.local'), 'utf8')).toBe('from home');
      expect(git(second.path, 'check-ignore', 'opencode.json')).toBe('opencode.json');
      git(root, 'branch', first.branch, head);
      await service.materializeTrackCheckouts(projectId);
      expect(git(first.path, 'rev-parse', 'HEAD')).toBe(head);
      expect(
        await resolveAgentWorkingFolder(
          storage,
          await storage.getProject(projectId),
          first.trackId,
        ),
      ).toBe(first.path);
    });

    it('inspects and releases registered checkouts even when their local rows are gone', async () => {
      const recorded = await activeCheckout('recorded');
      const other = await activeCheckout('unrecorded');
      const track = await storage.getTrack(other.trackId!);
      await storage.deleteWorktree(other.id);
      await file(other.path, 'work.txt', 'unsaved');
      const listed = async () =>
        (await service.listOnHost(projectId)).lanes.find((lane) => lane.trackId === track.id);
      await expect(listed()).resolves.toMatchObject({
        path: other.path,
        branch: track.branch,
        inspection: { name: track.name, status: 'dirty', reason: 'uncommitted files' },
      });
      await expect(service.releaseTrackCheckouts(projectId)).rejects.toMatchObject({
        code: 'TRACKS_DIRTY',
        details: { tracks: [{ name: track.name, reason: 'uncommitted files' }] },
      });
      expect(await readFile(join(other.path, 'work.txt'), 'utf8')).toBe('unsaved');
      expect(existsSync(recorded.path)).toBe(true);
      expect(await storage.listWorktrees(projectId)).toMatchObject([{ id: recorded.id }]);

      await rm(join(other.path, 'work.txt'));
      await expect(listed()).resolves.toMatchObject({ inspection: { status: 'clean' } });
      await storage.setProjectFrozen(projectId, new Date().toISOString());
      await service.releaseTrackCheckouts(projectId);
      expect(existsSync(other.path)).toBe(false);
      expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain(other.path);
      expect(git(root, 'rev-parse', track.branch)).toBe(track.baseSha);
      expect(await storage.getTrack(track.id)).toEqual(track);
      await expect(service.listOnHost(projectId)).resolves.toEqual({
        lanes: [],
        hasTracks: true,
        hasActiveTracks: true,
      });
      await service.releaseTrackCheckouts(projectId);
    });

    it('removes a stale registration without a row but still refuses an unregistered folder', async () => {
      const missing = await activeCheckout('missing');
      const plain = await activeCheckout('plain');
      await storage.deleteWorktree(missing.id);
      await storage.deleteWorktree(plain.id);
      await rm(missing.path, { recursive: true });
      git(root, 'worktree', 'remove', '--', plain.path);
      await file(plain.path, 'keep.txt', 'local work');

      await expect(service.listOnHost(projectId)).resolves.toMatchObject({
        lanes: [{ trackId: plain.trackId, inspection: { status: 'unregistered' } }],
      });
      await expect(service.releaseTrackCheckouts(projectId)).rejects.toMatchObject({
        code: 'TRACKS_DIRTY',
        details: { tracks: [{ name: 'PLAIN' }] },
      });
      expect(await readFile(join(plain.path, 'keep.txt'), 'utf8')).toBe('local work');
      expect(git(root, 'worktree', 'list', '--porcelain')).toContain(missing.path);
      await rm(plain.path, { recursive: true });
      await service.releaseTrackCheckouts(projectId);
      expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain(missing.path);
    });

    it('still protects a frozen project owned by a remote at both write gates', async () => {
      const row = await activeCheckout('remote');
      const remote = await storage.createRemote({
        name: 'VM',
        baseUrl: 'https://vm.example.test',
        kind: 'address',
      });
      await storage.createRemoteProjectBinding({ projectId, remoteId: remote.id });
      await module.get(ProjectWriteGate).refresh();
      await storage.setProjectFrozen(projectId, new Date().toISOString());
      await expect(service.releaseTrackCheckouts(projectId)).rejects.toMatchObject({
        code: 'PROJECT_REMOTE',
      });
      await expect(storage.deleteReleasedTrackWorktree(projectId, row.id)).rejects.toMatchObject({
        code: 'PROJECT_REMOTE',
      });
      expect(existsSync(row.path)).toBe(true);
      expect(await storage.getWorktree(row.id)).toMatchObject({ trackId: row.trackId });
    });

    it('refuses all removals and names every unsafe checkout, including an incomplete inspection', async () => {
      const clean = await activeCheckout('a-clean');
      const dirty = await activeCheckout('b-dirty');
      const env = await activeCheckout('c-env');
      const merge = await activeCheckout('d-merge');
      const wrong = await activeCheckout('e-wrong');
      await file(dirty.path, 'new.txt', 'work');
      await file(root, '.env', 'root');
      await file(env.path, '.env', 'local');
      git(root, 'commit', '--allow-empty', '-m', 'base advance');
      git(merge.path, 'merge', '--no-ff', '--no-commit', 'main');
      git(wrong.path, 'switch', '--detach');
      await expect(service.releaseTrackCheckouts(projectId)).rejects.toMatchObject({
        code: 'TRACKS_DIRTY',
        details: {
          tracks: [
            { name: 'B-DIRTY', reason: expect.stringMatching(/uncommitted/i) },
            { name: 'C-ENV', reason: expect.stringMatching(/env/i) },
            { name: 'D-MERGE', reason: expect.stringMatching(/merge/i) },
            { name: 'E-WRONG', reason: expect.stringMatching(/branch/i) },
          ],
        },
      });
      expect(existsSync(clean.path)).toBe(true);
      await rm(join(wrong.path, '.git'));
      await rm(dirty.path, { recursive: true });
      expect((await service.listOnHost(projectId)).lanes).toMatchObject([
        { trackId: clean.trackId, inspection: { status: 'clean' } },
        { trackId: dirty.trackId, inspection: { status: 'missing' } },
        { inspection: { status: 'dirty' } },
        { inspection: { status: 'dirty' } },
        { inspection: { status: 'unknown' } },
      ]);
      await expect(service.releaseTrackCheckouts(projectId)).rejects.toMatchObject({
        code: 'TRACKS_DIRTY',
        details: {
          tracks: expect.arrayContaining([
            expect.objectContaining({ name: 'B-DIRTY', reason: expect.stringMatching(/missing/i) }),
            expect.objectContaining({ name: 'E-WRONG', reason: expect.stringMatching(/unknown/i) }),
          ]),
        },
      });
      expect(await storage.listWorktrees(projectId)).toHaveLength(5);
      expect(existsSync(clean.path)).toBe(true);
    });

    it('keeps detached history reachable through the reported recovery ref after a rebuild', async () => {
      const { path, branch } = await activeCheckout('topic');
      git(path, 'switch', '--detach');
      const parent = await commitFile(path, 'file.txt', 'detached work');
      git(path, 'commit', '--allow-empty', '-m', 'empty local tip');
      const tip = git(path, 'rev-parse', 'HEAD');
      expect(git(root, 'for-each-ref', '--contains', tip)).toBe('');

      const { built, warnings } = await service.materializeTrackCheckouts(projectId);
      expect(built).toMatchObject([{ path, branch }]);
      expect(git(path, 'branch', '--show-current')).toBe(branch);
      expect(git(root, 'fsck', '--no-reflogs', '--unreachable')).not.toContain(tip);
      const [warning] = warnings;
      expect(warning.recoveryRef).toMatch(/^refs\/devchain\/recovery\//);
      expect(warning.reason).toContain(warning.recoveryRef);
      expect(git(root, 'rev-parse', warning.recoveryRef!)).toBe(tip);
      expect(git(root, 'rev-parse', warning.recoveryRef + '^')).toBe(parent);
      expect(() => git(warning.leftoverPath!, 'status')).toThrow(/not a git repository/i);
    });

    it('reuses the detached recovery ref after a stop between rename and unregister', async () => {
      const { path, branch } = await activeCheckout('topic');
      git(path, 'switch', '--detach');
      const tip = await commitFile(path, 'file.txt', 'before interruption');
      const ref = 'refs/devchain/recovery/topic/' + tip;
      git(root, 'update-ref', ref, tip);
      const leftover = path + '.leftover-123';
      await rename(path, leftover);

      const { built, warnings } = await service.materializeTrackCheckouts(projectId);
      expect(built).toMatchObject([{ path, branch }]);
      expect(warnings).toMatchObject([{ recoveryRef: ref, reason: expect.stringContaining(ref) }]);
      expect(git(root, 'rev-parse', ref)).toBe(tip);
      expect(() => git(leftover, 'status')).toThrow(/not a git repository/i);
    });

    it('keeps the detached checkout registered until the recovery ref can be written', async () => {
      const { path, id } = await activeCheckout('topic');
      git(path, 'switch', '--detach');
      const tip = await commitFile(path, 'file.txt', 'detached work');
      git(root, 'update-ref', 'refs/devchain/recovery', 'HEAD');
      const failed = await service.materializeTrackCheckouts(projectId);
      expect(failed.built).toEqual([]);
      expect(failed.warnings).toMatchObject([
        { name: 'TOPIC', reason: expect.stringContaining(tip) },
      ]);
      expect(git(path, 'rev-parse', 'HEAD')).toBe(tip);
      expect(git(root, 'worktree', 'list', '--porcelain')).toContain('worktree ' + path);
      expect(await storage.listWorktrees(projectId)).toMatchObject([{ id }]);
      expect(git(root, 'rev-parse', 'refs/devchain/recovery')).toBe(git(root, 'rev-parse', 'HEAD'));

      git(root, 'update-ref', '-d', 'refs/devchain/recovery');
      const retry = await service.materializeTrackCheckouts(projectId);
      expect(retry.built).toMatchObject([{ path }]);
      expect(git(root, 'rev-parse', retry.warnings[0].recoveryRef!)).toBe(tip);
    });

    it.each([
      'build',
      'restore',
      'pruned build',
      'pruned restore',
      'pruned restore without row',
      'pruned Cancel',
    ])('finishes detaching a leftover after interruption on %s', async (action) => {
      const row = await activeCheckout('topic');
      const leftover = row.path + '.leftover-123';
      const admin = git(row.path, 'rev-parse', '--absolute-git-dir');
      await file(row.path, 'file.txt', 'edit');
      await file(row.path, 'old/.git', 'gitdir: ' + join(admin, 'modules', 'old'));
      await rename(row.path, leftover);
      if (action.startsWith('pruned')) git(root, 'worktree', 'prune', '--expire=now');
      if (action.endsWith('without row')) await storage.deleteWorktree(row.id);
      if (!action.includes('restore')) {
        const { built } = await service.materializeTrackCheckouts(
          projectId,
          undefined,
          action.endsWith('Cancel'),
        );
        expect(built).toMatchObject([{ path: row.path }]);
      } else {
        await service.createTrackCheckout(projectId, row.trackId!, {
          existingBranch: row.branch,
        });
      }
      expect(() => git(leftover, 'add', 'file.txt')).toThrow(/not a git repository/i);
      expect(existsSync(join(leftover, 'old/.git'))).toBe(false);
      expect(git(row.path, 'diff', '--cached')).toBe('');
      expect(git(row.path, 'status', '--porcelain')).toBe('');
    });

    it.each(['aliased top', 'nested only', 'nested alias', 'dangling alias', 'independent top'])(
      'prevents staging through a pruned registration after rebuilding (%s)',
      async (kind) => {
        const { path, branch, trackId } = await activeCheckout('topic');
        const admin = git(path, 'rev-parse', '--absolute-git-dir');
        const alias = join(directory, 'project-alias');
        await symlink(kind === 'dangling alias' ? admin : root, alias);
        let target = join(alias, relative(root, admin));
        if (kind === 'nested only') target = admin;
        if (kind === 'dangling alias') target = alias;
        const interrupted = path + '.leftover-123';
        await rename(path, interrupted);
        git(root, 'worktree', 'prune', '--expire=now');
        expect(existsSync(admin)).toBe(false);
        const other = join(directory, 'independent');
        const link = 'gitdir: ' + join(other, '.git') + '\n';
        let working: string;
        if (kind === 'aliased top') {
          await file(interrupted, '.git', 'gitdir: ' + target + '\n');
          await rename(interrupted, path);
          const result = await service.materializeTrackCheckouts(projectId);
          expect(result.built).toMatchObject([{ path }]);
          working = result.warnings[0].leftoverPath!;
        } else {
          await rm(join(interrupted, '.git'));
          if (kind === 'independent top') {
            git(root, 'init', '-b', 'main', other);
            await file(interrupted, '.git', link);
          }
          working = join(interrupted, 'nested');
          await file(working, '.git', 'gitdir: ' + target + '\n');
          await service.createTrackCheckout(projectId, trackId!, { existingBranch: branch });
        }
        expect(git(path, 'rev-parse', '--absolute-git-dir')).toBe(admin);
        await file(working, 'file.txt', 'private edit');
        if (kind === 'independent top') {
          expect(await readFile(join(interrupted, '.git'), 'utf8')).toBe(link);
          git(working, 'add', 'file.txt');
        } else {
          expect(() => git(working, 'add', 'file.txt')).toThrow(/not a git repository/i);
        }
        expect(git(path, 'diff', '--cached')).toBe('');
        expect(existsSync(join(working, '.git'))).toBe(false);
      },
    );

    it.each(['missing', 'present'])(
      'saves exact staged bytes before unregistering a %s checkout with a smudge filter',
      async (folder) => {
        const { path } = await activeCheckout('topic');
        const name = 'nested/filtered.bin';
        git(root, 'config', 'filter.fixture.smudge', 'cat >/dev/null && printf transformed');
        await commitFile(path, '.gitattributes', '*.bin filter=fixture\n');
        await mkdir(join(path, 'nested'));
        const bytes = Buffer.concat([
          Buffer.from('unique staged bytes'),
          Buffer.from([0, 0xff, 0x80, 13, 10]),
        ]);
        await writeFile(join(path, name), bytes);
        git(path, 'add', '--', name);
        const staged = execFileSync('git', ['-C', path, 'cat-file', 'blob', ':' + name]);
        expect(staged).toEqual(bytes);
        expect(git(path, 'cat-file', '--filters', ':' + name)).toBe('transformed');
        await file(path, name, 'working');
        if (folder === 'missing') await rename(path, join(directory, 'elsewhere'));

        const runner = module.get(WorktreeGitRunner);
        const run = runner.run.bind(runner);
        let beforeRemoval: Buffer | undefined;
        jest.spyOn(runner, 'run').mockImplementation(async (cwd, args, options) => {
          if (args[0] === 'worktree' && args[1] === 'remove' && args.includes(path)) {
            const saved = (await readdir(dirname(path))).find((entry) => entry.endsWith('.staged'));
            if (saved) beforeRemoval = await readFile(join(dirname(path), saved, name));
          }
          return run(cwd, args, options);
        });
        const { built, warnings } = await service.materializeTrackCheckouts(projectId);
        expect(built).toMatchObject([{ path }]);
        expect(beforeRemoval).toEqual(staged);
        expect(await readFile(join(warnings[0].stagedPath!, name))).toEqual(staged);
      },
    );

    it('saves staged LF bytes when Git considers the CRLF working file unchanged', async () => {
      const { path } = await activeCheckout('topic');
      await commitFile(path, '.gitattributes', 'line.txt text eol=crlf\n');
      await file(path, 'line.txt', 'unique\r\n');
      git(path, 'add', '--', 'line.txt');
      expect(git(path, 'status', '--porcelain')).toBe('A  line.txt');
      const { warnings } = await service.materializeTrackCheckouts(projectId);
      expect(await readFile(join(warnings[0].stagedPath!, 'line.txt'), 'utf8')).toBe('unique\n');
      expect(await readFile(join(warnings[0].leftoverPath!, 'line.txt'), 'utf8')).toBe(
        'unique\r\n',
      );
    });

    it('saves the staged version separately from later edits and keeps unrelated registrations', async () => {
      const { path } = await activeCheckout('topic');
      const other = join(directory, 'unmanaged');
      git(root, 'worktree', 'add', '-b', 'unmanaged', other);
      const admin = git(other, 'rev-parse', '--absolute-git-dir');
      await rename(other, join(directory, 'elsewhere'));
      const name = 'nested/with spaces.txt';
      await file(path, name, 'staged');
      git(path, 'add', '--', name);
      await file(path, name, 'working');
      const result = await service.materializeTrackCheckouts(projectId);
      expect(result.built).toHaveLength(1);
      expect(existsSync(join(admin, 'index'))).toBe(true);
      const [warning] = result.warnings;
      expect(warning.stagedPath).toBe(warning.leftoverPath + '.staged');
      expect(warning.reason).toContain(warning.stagedPath);
      expect(await readFile(join(warning.stagedPath!, name), 'utf8')).toBe('staged');
      expect(await readFile(join(warning.leftoverPath!, name), 'utf8')).toBe('working');
      expect(git(path, 'status', '--porcelain')).toBe('');
    });

    it.each(['present', 'missing'])(
      'preserves each unmerged stage when the working copy is %s',
      async (folder) => {
        const { path } = await activeCheckout('topic');
        await commitFile(path, 'file.txt', 'ours');
        await commitFile(root, 'file.txt', 'theirs');
        expect(() => git(path, 'merge', 'main')).toThrow();
        const working = await readFile(join(path, 'file.txt'), 'utf8');
        if (folder === 'missing') await rename(path, join(directory, 'elsewhere'));
        const { warnings, built } = await service.materializeTrackCheckouts(projectId);
        expect(built).toHaveLength(1);
        const [warning] = warnings;
        expect(warning.reason).toContain('file.txt');
        if (folder === 'present')
          expect(await readFile(join(warning.leftoverPath!, 'file.txt'), 'utf8')).toBe(working);
        expect(await readFile(join(warning.stagedPath!, 'stage-2', 'file.txt'), 'utf8')).toBe(
          'ours',
        );
        expect(await readFile(join(warning.stagedPath!, 'stage-3', 'file.txt'), 'utf8')).toBe(
          'theirs',
        );
      },
    );

    it('isolates a stale checkout and a plain folder, then reuses valid checkouts', async () => {
      const stale = await activeCheckout('stale');
      const plain = await activeCheckout('plain');
      git(root, 'commit', '--allow-empty', '-m', 'advance');
      const head = await commitFile(root, 'file.txt', 'new content');
      git(root, 'update-ref', 'refs/heads/' + stale.branch, head);
      git(root, 'worktree', 'remove', '--', plain.path);
      await storage.deleteWorktree(plain.id);
      await file(plain.path, 'local.txt', 'keep');
      const result = await service.materializeTrackCheckouts(projectId);
      expect(result.built).toHaveLength(2);
      expect(result.warnings).toHaveLength(2);
      for (const row of [stale, plain]) {
        const warning = result.warnings.find((item) => item.trackId === row.trackId)!;
        expect(warning.leftoverPath).toMatch(new RegExp('^' + row.path + '[.]leftover-[0-9]+$'));
        const original = row === stale ? 'file.txt' : 'local.txt';
        expect(await readFile(join(warning.leftoverPath!, original), 'utf8')).toBe(
          row === stale ? 'base\n' : 'keep',
        );
        expect(git(row.path, 'branch', '--show-current')).toBe(row.branch);
      }
      const leftover = result.warnings.find(
        (item) => item.trackId === stale.trackId,
      )!.leftoverPath!;
      expect(() => git(leftover, 'add', 'file.txt')).toThrow(/not a git repository/i);
      expect(git(stale.path, 'diff', '--cached')).toBe('');
      expect(await readFile(join(stale.path, 'file.txt'), 'utf8')).toBe('new content');
      await file(stale.path, 'node_modules/marker', 'keep');
      await storage.deleteWorktree((await storage.getWorktreeByName(projectId, 'plain'))!.id);
      await expect(service.materializeTrackCheckouts(projectId)).resolves.toEqual({
        built: [],
        warnings: [],
      });
      expect(await readFile(join(stale.path, 'node_modules/marker'), 'utf8')).toBe('keep');
      expect(await storage.listWorktrees(projectId)).toMatchObject([
        { trackId: plain.trackId },
        { trackId: stale.trackId },
      ]);
    });
  });

  it('distinguishes an unregistered directory from a track checkout', async () => {
    const record = await track();
    const path = join(directory, '.devchain', 'worktrees', projectId, record.slug);
    await file(path, 'unrelated.txt', 'keep');
    await expect(service.inspectTrackCheckout(projectId, record.id)).resolves.toMatchObject({
      status: 'unregistered',
      registered: false,
      directoryPresent: true,
    });
  });

  it('updates from base inside the checkout and fast-forwards the root to the reviewed update', async () => {
    const record = await track();
    const checkout = await service.createTrackCheckout(projectId, record.id);
    const checkoutHead = await commitFile(checkout.path, 'feature.txt', 'feature');
    const baseHead = await commitFile(root, 'base.txt', 'base advance');
    await expect(
      service.mergeTrackCheckout(projectId, record.id, checkoutHead),
    ).rejects.toMatchObject({
      code: 'BEHIND',
      details: { preview: { status: 'clean' } },
    });
    const updated = await service.updateTrackFromBase(projectId, record.id);
    expect(git(checkout.path, 'rev-list', '--parents', '-1', 'HEAD')).toBe(
      `${updated.headSha} ${checkoutHead} ${baseHead}`,
    );
    expect(git(root, 'rev-parse', 'HEAD')).toBe(baseHead);
    expect(existsSync(join(root, 'feature.txt'))).toBe(false);
    await expect(
      service.mergeTrackCheckout(projectId, record.id, checkoutHead),
    ).rejects.toMatchObject({
      code: 'HEAD_MISMATCH',
    });
    await expect(
      service.mergeTrackCheckout(projectId, record.id, updated.headSha),
    ).resolves.toEqual({
      baseBranch: 'main',
      oldSha: baseHead,
      newSha: updated.headSha,
    });
    expect(git(root, 'rev-parse', 'HEAD')).toBe(updated.headSha);
    expect(git(root, 'status', '--porcelain')).toBe('');
  });

  it('takes the base advance into a track that is strictly behind, and repeats with no change', async () => {
    const record = await track();
    const checkout = await service.createTrackCheckout(projectId, record.id);
    const baseHead = await commitFile(root, 'base.txt', 'base advance');
    const merge = (head: string) =>
      service.mergeTrackCheckout(projectId, record.id, head, { updateFromBase: true });
    const unchanged = { baseBranch: 'main', oldSha: baseHead, newSha: baseHead };
    await expect(merge(record.baseSha)).resolves.toEqual(unchanged);
    expect(git(checkout.path, 'rev-parse', 'HEAD')).toBe(baseHead);
    expect(existsSync(join(checkout.path, 'base.txt'))).toBe(true);
    await expect(merge(baseHead)).resolves.toEqual(unchanged);
    expect(git(checkout.path, 'rev-parse', 'HEAD')).toBe(baseHead);
    expect(git(root, 'rev-parse', 'HEAD')).toBe(baseHead);
    expect(git(root, 'status', '--porcelain')).toBe('');
  });

  it('refuses a conflicting update with no checkout or root changes', async () => {
    const record = await track();
    const checkout = await service.createTrackCheckout(projectId, record.id);
    const checkoutHead = await commitFile(checkout.path, 'file.txt', 'track');
    const baseHead = await commitFile(root, 'file.txt', 'main');
    await expect(
      service.mergeTrackCheckout(projectId, record.id, checkoutHead, {
        updateFromBase: true,
      }),
    ).rejects.toMatchObject({
      code: 'WORKTREE_MERGE_CONFLICTS',
      details: { files: ['file.txt'] },
    });
    expect(git(checkout.path, 'rev-parse', 'HEAD')).toBe(checkoutHead);
    expect(git(checkout.path, 'status', '--porcelain')).toBe('');
    expect(git(root, 'rev-parse', 'HEAD')).toBe(baseHead);
    expect(git(root, 'status', '--porcelain')).toBe('');
  });

  it('refuses to land when the reviewed track head changes during preview', async () => {
    const checkout = await trackCheckout();
    const reviewed = await commitFile(checkout.path, 'feature.txt', 'reviewed');
    const base = await commitFile(root, 'base.txt', 'main');
    const runner = module.get(WorktreeGitRunner);
    const run = runner.run.bind(runner);
    let latest: string | undefined;
    jest.spyOn(runner, 'run').mockImplementation(async (path, args, options) => {
      const result = await run(path, args, options);
      if (args[0] === 'merge-tree') {
        latest = await commitFile(checkout.path, 'feature.txt', 'edited during preview');
      }
      return result;
    });
    await expect(
      service.mergeTrackCheckout(projectId, checkout.trackId!, reviewed, { updateFromBase: true }),
    ).rejects.toMatchObject({ code: 'HEAD_MISMATCH', details: { expectedHead: reviewed } });
    expect(latest).toBeDefined();
    expect(git(checkout.path, 'rev-parse', 'HEAD')).toBe(latest);
    expect(git(root, 'rev-parse', 'HEAD')).toBe(base);
  });

  it('aborts an update when a real merge hook fails and returns its Git error', async () => {
    const record = await track();
    const checkout = await service.createTrackCheckout(projectId, record.id);
    const checkoutHead = await commitFile(checkout.path, 'feature.txt', 'track');
    const baseHead = await commitFile(root, 'base.txt', 'main');
    const hook = 'hooks/pre-merge-commit';
    await file(directory, hook, '#!/bin/sh\nprintf "fixture refused merge\\n" >&2\nexit 1\n');
    await chmod(join(directory, hook), 0o755);
    await expect(service.updateTrackFromBase(projectId, record.id)).rejects.toMatchObject({
      code: 'WORKTREE_UPDATE_FAILED',
      details: { stderr: expect.stringContaining('fixture refused merge') },
    });
    await expect(service.inspectTrackCheckout(projectId, record.id)).resolves.toMatchObject({
      status: 'clean',
      headSha: checkoutHead,
      mergeInProgress: false,
    });
    expect(git(root, 'rev-parse', 'HEAD')).toBe(baseHead);
  });

  it('refuses landing when the incoming tree would overwrite ignored root files', async () => {
    const checkout = await trackCheckout();
    const before = git(root, 'rev-parse', 'HEAD');
    await commitFile(checkout.path, '.env.local', 'incoming', true);
    await commitFile(checkout.path, 'node_modules/was-file/nested', 'incoming', true);
    const head = await commitFile(checkout.path, 'node_modules/was-directory', 'incoming', true);
    const localFiles = ['.env.local', 'node_modules/was-directory/child', 'node_modules/was-file'];
    for (const path of localFiles) await file(root, path, 'local');

    await expect(
      service.mergeTrackCheckout(projectId, checkout.trackId!, head, { updateFromBase: true }),
    ).rejects.toMatchObject({
      code: 'WORKTREE_UNTRACKED_OVERWRITE',
      details: { path: root, files: localFiles },
    });

    expect(git(root, 'rev-parse', 'HEAD')).toBe(before);
    for (const path of localFiles) expect(await readFile(join(root, path), 'utf8')).toBe('local');
  });

  it('lands a track when ignored root paths match the incoming file and link', async () => {
    const checkout = await trackCheckout();
    const path = '.env.local';
    const link = '.env.link';
    await file(root, path, 'same bytes\n');
    await file(checkout.path, path, 'same bytes\n');
    await symlink('file.txt', join(root, link));
    await symlink('file.txt', join(checkout.path, link));
    git(checkout.path, 'add', '-f', '--', path, link);
    git(checkout.path, 'commit', '-m', 'track the local files');
    const head = git(checkout.path, 'rev-parse', 'HEAD');

    await expect(
      service.mergeTrackCheckout(projectId, checkout.trackId!, head),
    ).resolves.toMatchObject({ newSha: head });
    expect(await readFile(join(root, path), 'utf8')).toBe('same bytes\n');
    expect(await readlink(join(root, link))).toBe('file.txt');
  });

  // A connected project shares .git/info/exclude, so a launch may not depend on a new rule there.
  it('leaves a track clean and mergeable after a Claude launch, without a write to Git', async () => {
    const checkout = await trackCheckout();
    const head = await commitFile(checkout.path, 'track.txt', 'track work');
    const rules = () => readFile(join(root, '.git/info/exclude'), 'utf8');
    const before = await rules();

    await new HooksConfigService(join(directory, 'claude-hooks')).ensureHooksConfig(checkout.path);

    const { hooks } = JSON.parse(
      await readFile(join(checkout.path, '.claude/settings.local.json'), 'utf8'),
    );
    expect(JSON.stringify(hooks.PermissionRequest)).toContain('devchain-question-answer.sh');
    expect(git(checkout.path, 'status', '--porcelain', '--untracked-files=all')).toBe('');
    expect(await rules()).toBe(before);
    await expect(
      service.mergeTrackCheckout(projectId, checkout.trackId!, head),
    ).resolves.toMatchObject({ newSha: head });
  });

  it.each([
    ['node_modules/local.fixture', false],
    ['opencode.json', false],
    ['.claude/settings.local.json', false],
    ['.claude/hooks/devchain-relay.sh', true],
  ] as const)(
    'refuses a divergent update that would overwrite %s in the track checkout (safe to delete: %s)',
    async (path, generated) => {
      const checkout = await trackCheckout();
      const head = await commitFile(checkout.path, 'track.txt', 'track work');
      const base = await commitFile(root, path, 'incoming', true);
      await file(checkout.path, path, 'local');

      // Only a file that launch writes in full may be called safe to delete.
      await expect(
        service.mergeTrackCheckout(projectId, checkout.trackId!, head, { updateFromBase: true }),
      ).rejects.toMatchObject({
        code: 'WORKTREE_UNTRACKED_OVERWRITE',
        details: { path: checkout.path, files: [path], devchainFiles: generated ? [path] : [] },
        message: generated
          ? expect.stringContaining('You can delete them')
          : expect.not.stringContaining('delete'),
      });

      expect(await readFile(join(checkout.path, path), 'utf8')).toBe('local');
      expect(git(checkout.path, 'rev-parse', 'HEAD')).toBe(head);
      expect(git(root, 'rev-parse', 'HEAD')).toBe(base);
      await expect(
        service.inspectTrackCheckout(projectId, checkout.trackId!),
      ).resolves.toMatchObject({
        mergeInProgress: false,
      });
    },
  );

  it.each(['root', 'checkout'] as const)(
    'refuses a merge into the %s that adds a file name that is not valid UTF-8',
    async (destination) => {
      const checkout = await trackCheckout();
      // A Latin-1 name: the byte E9 is not valid UTF-8, so decoded Git output cannot name the file.
      const latin1 = (folder: string) =>
        Buffer.concat([Buffer.from(join(folder, 'node_modules', 'caf')), Buffer.from([0xe9])]);
      const [source, target] =
        destination === 'root' ? [checkout.path, root] : [root, checkout.path];
      if (destination === 'checkout') await commitFile(checkout.path, 'track.txt', 'track work');
      await mkdir(join(source, 'node_modules'), { recursive: true });
      await writeFile(latin1(source), 'incoming');
      git(source, 'add', '-f', '--', 'node_modules');
      git(source, 'commit', '-m', 'legacy fixture');
      await mkdir(join(target, 'node_modules'), { recursive: true });
      await writeFile(latin1(target), 'local');
      const heads = [git(root, 'rev-parse', 'HEAD'), git(checkout.path, 'rev-parse', 'HEAD')];

      await expect(
        service.mergeTrackCheckout(projectId, checkout.trackId!, heads[1], {
          updateFromBase: true,
        }),
      ).rejects.toMatchObject({
        code: 'WORKTREE_UNTRACKED_OVERWRITE',
        details: { path: target, files: ['node_modules/caf\uFFFD'], devchainFiles: [] },
        message: expect.stringContaining('not valid UTF-8'),
      });

      expect(await readFile(latin1(target), 'utf8')).toBe('local');
      expect([git(root, 'rev-parse', 'HEAD'), git(checkout.path, 'rev-parse', 'HEAD')]).toEqual(
        heads,
      );
    },
  );

  it.each([false, true])(
    'removes a track with discard=%s and retains its branch',
    async (discard) => {
      const record = await track();
      const checkout = await service.createTrackCheckout(projectId, record.id);
      const head = await commitFile(checkout.path, 'feature.txt', 'committed');
      await file(checkout.path, 'uncommitted.txt', 'track');
      await file(checkout.path, '.env.local', 'track');
      await expect(service.removeTrackCheckout(projectId, record.id)).rejects.toMatchObject({
        code: 'WORKTREE_DIRTY',
        details: {
          files: [{ path: 'uncommitted.txt', status: '??' }],
          differingEnvFiles: ['.env.local'],
        },
      });
      if (!discard) await rm(join(checkout.path, 'uncommitted.txt'));
      await expect(service.removeTrackCheckout(projectId, record.id)).rejects.toMatchObject({
        code: discard ? 'WORKTREE_DIRTY' : 'WORKTREE_LOCAL_ENV',
        details: {
          files: discard ? [{ path: 'uncommitted.txt', status: '??' }] : [],
          differingEnvFiles: ['.env.local'],
        },
      });
      if (!discard) await file(root, '.env.local', 'track');
      await expect(
        service.removeTrackCheckout(projectId, record.id, { discard }),
      ).resolves.toMatchObject({
        status: 'removed',
        branch: checkout.branch,
      });
      expect(existsSync(checkout.path)).toBe(false);
      expect(await storage.listWorktrees(projectId)).toEqual([]);
      expect(git(root, 'rev-parse', checkout.branch)).toBe(head);
    },
  );

  it('reviews the head without scanning ignored files or counting commits and protects local env edits on removal', async () => {
    const checkout = await trackCheckout();
    const trackId = checkout.trackId!;
    const headSha = await commitFile(checkout.path, 'review.txt', 'ready');
    await file(root, '.env.local', 'root');
    await file(checkout.path, '.env.local', 'local');
    const run = jest.spyOn(module.get(WorktreeGitRunner), 'run');

    await expect(service.inspectTrackCheckout(projectId, trackId, 'review')).resolves.toMatchObject(
      {
        status: 'clean',
        headSha,
      },
    );
    expect(run.mock.calls.some(([, args]) => args.includes('--ignored'))).toBe(false);
    expect(run.mock.calls.some(([, args]) => args[0] === 'rev-list')).toBe(false);

    const details = { differingEnvFiles: ['.env.local'] };
    await expect(service.inspectTrackCheckout(projectId, trackId)).resolves.toMatchObject(details);
    await expect(service.updateTrackFromBase(projectId, trackId)).rejects.toMatchObject({
      code: 'WORKTREE_DIRTY',
      details,
    });
    await expect(service.removeTrackCheckout(projectId, trackId)).rejects.toMatchObject({
      code: 'WORKTREE_LOCAL_ENV',
      details,
    });
    expect(await readFile(join(checkout.path, '.env.local'), 'utf8')).toBe('local');
  });

  it('protects an environment file created during the ignored-file inventory', async () => {
    const checkout = await trackCheckout();
    const runner = module.get(WorktreeGitRunner);
    const run = runner.run.bind(runner);
    jest.spyOn(runner, 'run').mockImplementation(async (path, args, options) => {
      if (path === checkout.path && args[0] === 'ls-files' && args.includes('--directory')) {
        await file(path, '.env.local', 'late edit');
      }
      return run(path, args, options);
    });

    await expect(service.removeTrackCheckout(projectId, checkout.trackId!)).rejects.toMatchObject({
      code: 'WORKTREE_LOCAL_ENV',
      details: { files: [], differingEnvFiles: ['.env.local'] },
    });
    expect(await readFile(join(checkout.path, '.env.local'), 'utf8')).toBe('late edit');
  });

  it('inspects and removes a clean track after its base branch is deleted', async () => {
    git(root, 'branch', 'release');
    const record = await track('feature', '', 'release');
    const checkout = await service.createTrackCheckout(projectId, record.id);
    const head = await commitFile(checkout.path, 'feature.txt', 'committed');
    git(root, 'branch', '-D', 'release');
    await expect(service.inspectTrackCheckout(projectId, record.id)).resolves.toMatchObject({
      status: 'clean',
      headSha: head,
      currentBranch: checkout.branch,
      ahead: null,
      behind: null,
      mergeInProgress: false,
    });
    await expect(service.removeTrackCheckout(projectId, record.id)).resolves.toMatchObject({
      status: 'removed',
      branch: checkout.branch,
    });
    expect(existsSync(checkout.path)).toBe(false);
    expect(git(root, 'rev-parse', checkout.branch)).toBe(head);
  });

  it('preserves metadata for teardown and skips the Git removal once the checkout is gone', async () => {
    const checkout = await trackCheckout();
    const options = { retainRecord: true };
    await expect(
      service.removeTrackCheckout(projectId, checkout.trackId!, options),
    ).resolves.toMatchObject({ status: 'removed' });
    const run = jest.spyOn(module.get(WorktreeGitRunner), 'run');
    await expect(
      service.removeTrackCheckout(projectId, checkout.trackId!, options),
    ).resolves.toMatchObject({ status: 'pruned' });
    expect(run.mock.calls.some(([, args]) => args[0] === 'worktree' && args[1] === 'remove')).toBe(
      false,
    );
    expect(await storage.listWorktrees(projectId)).toMatchObject([{ id: checkout.id }]);
    expect(git(root, 'rev-parse', checkout.branch)).toBe(checkout.baseSha);
  });

  it.each([false, true])('preserves a detached track commit with discard=%s', async (discard) => {
    const checkout = await trackCheckout();
    git(checkout.path, 'checkout', '--detach');
    const detachedHead = await commitFile(checkout.path, 'detached.txt', 'committed');
    expect(git(checkout.path, 'status', '--porcelain')).toBe('');
    expect(git(root, 'branch', '--contains', detachedHead)).toBe('');

    await expect(
      service.removeTrackCheckout(projectId, checkout.trackId!, { discard }),
    ).rejects.toMatchObject({
      code: 'WORKTREE_WRONG_BRANCH',
      details: { currentBranch: null, expectedBranch: checkout.branch },
    });
    expect(git(checkout.path, 'rev-parse', 'HEAD')).toBe(detachedHead);
    expect(git(root, 'rev-parse', checkout.branch)).toBe(checkout.baseSha);
    expect(await storage.listWorktrees(projectId)).toMatchObject([{ id: checkout.id }]);

    await rename(checkout.path, join(directory, 'missing-checkout'));
    await expect(service.inspectTrackCheckout(projectId, checkout.trackId!)).resolves.toMatchObject(
      {
        status: 'wrong_branch',
        registered: true,
        directoryPresent: false,
      },
    );
    await expect(
      service.removeTrackCheckout(projectId, checkout.trackId!, { discard }),
    ).rejects.toMatchObject({ code: 'WORKTREE_WRONG_BRANCH' });
    await expect(
      service.createTrackCheckout(projectId, checkout.trackId!, {
        existingBranch: checkout.branch,
      }),
    ).rejects.toMatchObject({ code: 'WORKTREE_WRONG_BRANCH' });
    expect(git(root, 'worktree', 'list', '--porcelain')).toContain(`HEAD ${detachedHead}`);
  });

  it('creates at the managed home path from the base SHA and allows name reuse after removal', async () => {
    const base = git(root, 'rev-parse', 'HEAD');
    const first = await service.create(projectId, leadId, { name: 'storage' });
    expect(first).toMatchObject({
      path: join(directory, '.devchain/worktrees', projectId, 'storage'),
      branch: `devchain/storage-${first.id.slice(0, 6)}`,
      baseBranch: 'main',
      baseSha: base,
      projectRootPath: root,
    });
    expect(git(first.path, 'branch', '--show-current')).toBe(first.branch);
    expect(git(first.path, 'rev-parse', 'HEAD')).toBe(base);
    await service.remove(projectId, leadId, 'storage');
    expect(git(root, 'rev-parse', first.branch)).toBe(base);
    const second = await service.create(projectId, leadId, { name: 'storage' });
    expect(second.path).toBe(first.path);
    expect(second.branch).not.toBe(first.branch);
    expect(git(second.path, 'rev-parse', 'HEAD')).toBe(base);
  });

  it('derives an epic slug and returns live epic and assignee details', async () => {
    const linked = await epic('Storage: Add Tablés!');
    const lane = await service.create(projectId, leadId, { epicId: linked.id });
    expect(lane.name).toBe('storage-add-tables');
    expect((await service.list(projectId, leadId)).lanes[0].epic).toEqual({
      id: linked.id,
      title: linked.title,
      agentName: 'Lead',
    });
  });

  it('refuses to link a lane to an epic of a track', async () => {
    const record = await track();
    await storage.updateTrack(record.id, { status: 'active' });
    const trackEpic = await storage.createEpic({
      projectId,
      trackId: record.id,
      title: 'Track work',
      description: null,
      data: null,
      tags: [],
      statusId: (await storage.listStatuses(projectId)).items[0].id,
      agentId: null,
    });
    await expect(service.create(projectId, leadId, { epicId: trackEpic.id })).rejects.toMatchObject(
      { code: 'WORKTREE_INVALID_EPIC' },
    );
    expect(await storage.listWorktrees(projectId)).toEqual([]);
  });

  it('serializes default names and refuses the sixth concurrent lane at the fixed cap', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => service.create(projectId, leadId)),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(5);
    expect(results.filter((result) => result.status === 'rejected')).toMatchObject([
      { reason: { code: 'WORKTREE_LIMIT_REACHED' } },
    ]);
    expect((await storage.listWorktrees(projectId)).map((row) => row.name)).toEqual([
      'lane-1',
      'lane-2',
      'lane-3',
      'lane-4',
      'lane-5',
    ]);
    expect(git(root, 'worktree', 'list', '--porcelain').match(/worktree /g)).toHaveLength(6);
  });

  it('refuses existing names and filesystem paths without adding a row', async () => {
    const lane = await service.create(projectId, leadId, { name: 'taken' });
    await expect(service.create(projectId, leadId, { name: 'taken' })).rejects.toMatchObject({
      code: 'WORKTREE_NAME_EXISTS',
    });
    await mkdir(join(directory, '.devchain/worktrees', projectId, 'occupied'));
    await expect(service.create(projectId, leadId, { name: 'occupied' })).rejects.toMatchObject({
      code: 'WORKTREE_PATH_EXISTS',
    });
    expect(await storage.listWorktrees(projectId)).toEqual([laneWithoutRoot(lane)]);
  });

  function laneWithoutRoot(lane: Awaited<ReturnType<WorktreesService['create']>>) {
    const { projectRootPath: _root, ...row } = lane;
    return row;
  }

  it('deletes a reserved row when Git rejects an existing branch', async () => {
    git(root, 'branch', 'devchain/failure-000000');
    jest.spyOn(crypto, 'randomUUID').mockReturnValueOnce('00000000-0000-4000-8000-000000000000');
    await expect(service.create(projectId, leadId, { name: 'failure' })).rejects.toMatchObject({
      code: 'WORKTREE_GIT_FAILED',
      details: { exitCode: 255 },
    });
    expect(await storage.listWorktrees(projectId)).toEqual([]);
    expect(existsSync(join(directory, '.devchain/worktrees', projectId, 'failure'))).toBe(false);
  });

  // Real Git registers the worktree before a failing post-checkout hook returns.
  it('keeps a registered lane managed when its checkout hook fails', async () => {
    await file(
      directory,
      'hooks/post-checkout',
      '#!/bin/sh\nprintf "hook output\\n" > hook-created.txt\nprintf "HOOK=value\\n" > .env\nprintf "checkout hook rejected fixture\\n" >&2\nexit 1\n',
    );
    await chmod(join(directory, 'hooks/post-checkout'), 0o755);
    const path = join(directory, '.devchain/worktrees', projectId, 'hook-failure');
    await expect(service.create(projectId, leadId, { name: 'hook-failure' })).rejects.toMatchObject(
      {
        code: 'WORKTREE_SETUP_FAILED',
        statusCode: 409,
        message:
          'Git created the lane, but a checkout hook failed. Inspect the lane, or remove it with devchain_worktrees_remove.',
        details: {
          name: 'hook-failure',
          path,
          branch: expect.stringMatching(/^devchain\/hook-failure-/),
          stderr: expect.stringContaining('checkout hook rejected fixture'),
        },
      },
    );
    const rows = await storage.listWorktrees(projectId);
    expect(rows).toHaveLength(1);
    const lane = rows[0];
    expect(lane.path).toBe(path);
    expect(git(root, 'worktree', 'list', '--porcelain').split('\n')).toContain(`worktree ${path}`);
    expect(git(path, 'branch', '--show-current')).toBe(lane.branch);
    expect(await readFile(join(path, 'hook-created.txt'), 'utf8')).toBe('hook output\n');
    expect(await readFile(join(path, '.env'), 'utf8')).toBe('HOOK=value\n');

    const sessionId = crypto.randomUUID();
    const mcp = new McpService(
      storage,
      createMcpToolBindingRegistryFixture(storage, {
        worktreesService: service,
        sessionsService: {
          listRunningSessionIdentities: (): ReturnType<
            SessionsService['listRunningSessionIdentities']
          > => [
            {
              id: sessionId,
              agentId: leadId,
              status: 'running',
              startedAt: new Date().toISOString(),
              inheritedSessionIds: [],
            },
          ],
        } as SessionsService,
      }),
    );
    async function call<T>(name: string): Promise<T> {
      const result = await mcp.handleToolCall(name, { sessionId, name: lane.name });
      if (!result.success)
        throw Object.assign(new Error(result.error?.message), {
          code: result.error?.code,
          details: result.error?.data,
        });
      return result.data as T;
    }
    expect((await call<LaneList>('devchain_worktrees_list')).lanes).toEqual([
      expect.objectContaining({
        name: lane.name,
        path,
        branch: lane.branch,
        status: 'present',
        dirtyFiles: [{ path: 'hook-created.txt', status: '??' }],
      }),
    ]);
    expect((await service.listOnHost(projectId)).lanes).toEqual([
      { name: lane.name, path, branch: lane.branch, dirty: true, trackId: null, inspection: null },
    ]);
    await expect(service.create(projectId, leadId, { name: lane.name })).rejects.toMatchObject({
      code: 'WORKTREE_NAME_EXISTS',
    });
    await expect(call('devchain_worktrees_remove')).rejects.toMatchObject({
      code: 'WORKTREE_DIRTY',
    });
    expect(await readFile(join(path, 'hook-created.txt'), 'utf8')).toBe('hook output\n');
    await rename(join(path, 'hook-created.txt'), join(directory, 'saved-hook-output.txt'));
    await expect(call('devchain_worktrees_remove')).rejects.toMatchObject({
      code: 'WORKTREE_LOCAL_ENV',
    });
    expect(await readFile(join(path, '.env'), 'utf8')).toBe('HOOK=value\n');
    await file(root, '.env', 'HOOK=value\n');
    expect(await call<RemovedLane>('devchain_worktrees_remove')).toMatchObject({
      status: 'removed',
      branch: lane.branch,
    });
    expect(await storage.listWorktrees(projectId)).toEqual([]);
    expect(existsSync(path)).toBe(false);
    expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain(path);
    expect(git(root, 'rev-parse', lane.branch)).toBe(lane.baseSha);
    expect(await readFile(join(directory, 'saved-hook-output.txt'), 'utf8')).toBe('hook output\n');
  });

  it('requires a branch base, supports explicit branches and handles a detached root', async () => {
    const base = git(root, 'rev-parse', 'HEAD');
    git(root, 'tag', 'tag-base');
    for (const baseRef of [base, 'tag-base']) {
      await expect(
        service.create(projectId, leadId, { name: 'invalid', baseRef }),
      ).rejects.toMatchObject({ code: 'BASE_MUST_BE_BRANCH' });
    }
    git(root, 'checkout', '--detach', base);
    await expect(service.create(projectId, leadId, { name: 'detached' })).rejects.toMatchObject({
      code: 'BASE_REF_REQUIRED',
    });
    const lane = await service.create(projectId, leadId, { name: 'explicit', baseRef: 'main' });
    expect(lane).toMatchObject({ baseBranch: 'main', baseSha: base });
    expect(git(lane.path, 'rev-parse', 'HEAD')).toBe(base);
  });

  it('computes live drift and ahead/behind and previews conflicts only when named', async () => {
    const lane = await service.create(projectId, leadId, { name: 'conflict' });
    await file(root, 'file.txt', 'root commit\n');
    git(root, 'add', 'file.txt');
    git(root, 'commit', '-m', 'root advance');
    await file(lane.path, 'file.txt', 'lane commit\n');
    git(lane.path, 'add', 'file.txt');
    git(lane.path, 'commit', '-m', 'lane advance');
    await file(root, 'root-new.txt', 'root drift');
    await file(lane.path, 'lane\nnew.txt', 'lane drift');
    const runner = module.get(WorktreeGitRunner);
    const run = jest.spyOn(runner, 'run');
    const listed = await service.list(projectId, leadId);
    expect(listed.lanes[0]).toMatchObject({
      status: 'present',
      headSha: git(lane.path, 'rev-parse', 'HEAD'),
      ahead: 1,
      behind: 1,
      dirtyFiles: [{ status: '??', path: 'lane\nnew.txt' }],
    });
    expect(listed.rootDirtyFiles).toEqual([{ status: '??', path: 'root-new.txt' }]);
    expect(listed.preview).toBeUndefined();
    expect(run.mock.calls.some(([, args]) => args[0] === 'merge-tree')).toBe(false);
    const preview = (await service.list(projectId, leadId, 'conflict')).preview;
    expect(preview).toEqual({ status: 'conflicts', files: ['file.txt'] });
  });

  it('returns clean and unavailable previews according to real Git results', async () => {
    git(root, 'branch', 'temporary-base');
    const lane = await service.create(projectId, leadId, {
      name: 'preview',
      baseRef: 'temporary-base',
    });
    expect((await service.list(projectId, leadId, 'preview')).preview).toEqual({
      status: 'clean',
      files: [],
    });
    git(lane.path, 'checkout', '--orphan', 'unrelated');
    git(lane.path, 'commit', '-m', 'unrelated history');
    expect((await service.list(projectId, leadId, 'preview')).preview).toMatchObject({
      status: 'unavailable',
      stderr: expect.stringContaining('unrelated'),
    });
    git(root, 'branch', '-d', 'temporary-base');
    expect((await service.list(projectId, leadId, 'preview')).preview).toMatchObject({
      status: 'unavailable',
      stderr: expect.stringContaining('temporary-base'),
    });
  });

  it.each(['tracked', 'untracked'])(
    'refuses removal with %s changes and includes the dirty files',
    async (kind) => {
      const lane = await service.create(projectId, leadId, { name: 'dirty' });
      const path = kind === 'tracked' ? 'file.txt' : 'new file.txt';
      await file(lane.path, path, 'changed');
      await expect(service.remove(projectId, leadId, 'dirty')).rejects.toMatchObject({
        code: 'WORKTREE_DIRTY',
        details: { files: [{ path }] },
      });
      expect(existsSync(lane.path)).toBe(true);
      expect(await storage.getWorktree(lane.id)).toEqual(laneWithoutRoot(lane));
    },
  );

  it.each([
    { path: '.env.local', rootCopy: 'missing', isSymlink: false },
    { path: 'nested/.env.production', rootCopy: 'different', isSymlink: false },
    { path: '.env.symlink', rootCopy: 'matching', isSymlink: true },
  ])('protects unsafe ignored environment file $path', async ({ path, rootCopy, isSymlink }) => {
    const lane = await service.create(projectId, leadId, { name: 'env' });
    if (isSymlink) {
      await file(directory, 'outside-env', 'lane-only fixture');
      await symlink(join(directory, 'outside-env'), join(lane.path, path));
    } else {
      await file(lane.path, path, 'lane-only fixture');
    }
    if (rootCopy !== 'missing')
      await file(
        root,
        path,
        rootCopy === 'matching' ? 'lane-only fixture' : 'different root fixture',
      );
    await expect(service.remove(projectId, leadId, 'env')).rejects.toMatchObject({
      code: 'WORKTREE_LOCAL_ENV',
      details: { files: [path] },
    });
    expect(await readFile(join(lane.path, path), 'utf8')).toBe('lane-only fixture');
    expect(await storage.getWorktree(lane.id)).toEqual(laneWithoutRoot(lane));
  });

  it('deletes disposable ignored files, retains identical root env copies and keeps the branch', async () => {
    const lane = await service.create(projectId, leadId, { name: 'ignored' });
    await file(root, 'nested/.env', 'same fixture');
    await file(lane.path, 'nested/.env', 'same fixture');
    await file(lane.path, 'tsconfig.tsbuildinfo', 'generated');
    await file(lane.path, 'node_modules/pkg/index.js', 'installed');
    const removed = await service.remove(projectId, leadId, 'ignored');
    expect(removed).toMatchObject({
      status: 'removed',
      path: lane.path,
      branch: lane.branch,
      deletedIgnoredPaths: ['nested', 'node_modules', 'tsconfig.tsbuildinfo'],
      ignoredPathsTruncated: false,
    });
    expect(existsSync(lane.path)).toBe(false);
    expect(await readFile(join(root, 'nested/.env'), 'utf8')).toBe('same fixture');
    expect(git(root, 'rev-parse', lane.branch)).toBe(lane.baseSha);
    expect(await storage.getWorktreeByName(projectId, 'ignored')).toBeNull();
  });

  it('caps the deleted ignored top-level path report', async () => {
    const lane = await service.create(projectId, leadId, { name: 'cap-report' });
    for (let i = 0; i < 55; i++) await file(lane.path, `cache-${i}.tsbuildinfo`, 'generated');
    const removed = await service.remove(projectId, leadId, 'cap-report');
    expect(removed.deletedIgnoredPaths).toHaveLength(50);
    expect(removed).toMatchObject({ deletedIgnoredPathCount: 55, ignoredPathsTruncated: true });
    expect(existsSync(lane.path)).toBe(false);
  });

  it('lists a missing directory and prunes its registration without deleting the branch', async () => {
    const lane = await service.create(projectId, leadId, { name: 'missing' });
    await rm(lane.path, { recursive: true, force: true });
    expect((await service.list(projectId, leadId, 'missing')).lanes[0]).toMatchObject({
      status: 'missing',
      headSha: null,
      ahead: null,
      behind: null,
    });
    expect(await service.remove(projectId, leadId, 'missing')).toMatchObject({
      status: 'pruned',
      path: lane.path,
    });
    expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain(lane.path);
    expect(git(root, 'rev-parse', lane.branch)).toBe(lane.baseSha);
    expect(await storage.getWorktreeByName(projectId, 'missing')).toBeNull();
  });

  async function snapshot(path: string) {
    const gitDir = git(path, 'rev-parse', '--absolute-git-dir');
    const mergeHeadPath = join(gitDir, 'MERGE_HEAD');
    return {
      head: git(path, 'rev-parse', 'HEAD'),
      branch: git(path, 'rev-parse', '--abbrev-ref', 'HEAD'),
      staged: git(path, 'ls-files', '--stage', '-z'),
      status: git(path, '--no-optional-locks', 'status', '--porcelain=v1', '-z'),
      file: await readFile(join(path, 'file.txt'), 'utf8'),
      mergeHead: existsSync(mergeHeadPath) ? await readFile(mergeHeadPath, 'utf8') : null,
    };
  }

  it('refuses nothing to commit and commits whitespace findings with a literal message', async () => {
    const lane = await service.create(projectId, leadId, { name: 'commit' });
    await expect(service.commit(projectId, leadId, 'commit', 'empty')).rejects.toMatchObject({
      code: 'NOTHING_TO_COMMIT',
    });
    await file(lane.path, 'file.txt', 'allowed whitespace   \n');
    await file(lane.path, 'new\nfile:part.txt', 'new file\n');
    const message = 'literal $(echo test); "quoted" message';
    const committed = await service.commit(projectId, leadId, 'commit', message);
    expect(committed.sha).toBe(git(lane.path, 'rev-parse', 'HEAD'));
    expect(committed.files).toEqual(['file.txt', 'new\nfile:part.txt']);
    expect(git(lane.path, 'log', '-1', '--pretty=%B')).toBe(message);
    expect(git(lane.path, 'status', '--porcelain')).toBe('');
  });

  // The real protocol boundary must preserve Git refusals and task lane fields across the whole workflow.
  it('runs the parallel pilot and reviewed-head/removal lifecycle through MCP', async () => {
    git(root, 'branch', '-m', 'phase/x');
    const sessionId = crypto.randomUUID();
    const mcpModule = await Test.createTestingModule({
      controllers: [McpHttpController],
      providers: [
        McpService,
        { provide: STORAGE_SERVICE, useValue: storage },
        {
          provide: McpToolBindingRegistry,
          useValue: createMcpToolBindingRegistryFixture(storage as StorageService, {
            worktreesService: service,
            sessionsService: {
              listRunningSessionIdentities: (): ReturnType<
                SessionsService['listRunningSessionIdentities']
              > => [
                {
                  id: sessionId,
                  agentId: leadId,
                  status: 'running',
                  startedAt: new Date().toISOString(),
                  inheritedSessionIds: [],
                },
              ],
            } as SessionsService,
          }),
        },
      ],
    }).compile();
    mcpApp = mcpModule.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await mcpApp.init();
    await mcpApp.getHttpAdapter().getInstance().ready();
    async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
      const response = await mcpApp!.inject({
        method: 'POST',
        url: '/mcp/rpc',
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: { sessionId, ...args } },
        },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json<{
        result?: { content: Array<{ text: string }> };
        error?: { message: string; data: { code: string } };
      }>();
      if (body.error)
        throw Object.assign(new Error(body.error.message), {
          code: body.error.data.code,
          details: body.error.data,
        });
      return JSON.parse(body.result!.content[0].text) as T;
    }
    const firstEpic = await epic('First lane task');
    const secondEpic = await epic('Second lane task');
    const first = await call<CreatedLane>('devchain_worktrees_create', {
      name: 'first',
      epicId: firstEpic.id,
    });
    const second = await call<CreatedLane>('devchain_worktrees_create', {
      name: 'second',
      epicId: secondEpic.id,
    });
    for (const [task, lane] of [
      [firstEpic, first],
      [secondEpic, second],
    ] as const) {
      const detail = await call<{
        worktrees: Array<{ path: string; branch: string }>;
        worktreeInstruction: string;
      }>('devchain_get_epic_by_id', { id: task.id });
      expect(detail.worktrees).toEqual([
        expect.objectContaining({ path: lane.path, branch: lane.branch }),
      ]);
      expect(detail.worktreeInstruction).toContain('Work in it by path');
    }
    const assigned = await call<{ epics: Array<{ id: string; worktreePath?: string }> }>(
      'devchain_list_assigned_epics_tasks',
      { agentName: 'Lead' },
    );
    expect(assigned.epics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: secondEpic.id, worktreePath: second.path }),
      ]),
    );
    await file(first.path, 'file.txt', 'first lane\n');
    await file(second.path, 'file.txt', 'second lane\n');
    const firstCommit = await call<CommittedLane>('devchain_worktrees_commit', {
      name: 'first',
      message: 'first change',
    });
    const secondCommit = await call<CommittedLane>('devchain_worktrees_commit', {
      name: 'second',
      message: 'second change',
    });
    await file(root, 'root-drift.txt', 'root edit\n');
    expect((await call<LaneList>('devchain_worktrees_list')).rootDirtyFiles).toEqual([
      expect.objectContaining({ path: 'root-drift.txt' }),
    ]);
    expect(
      await call<MergedLane>('devchain_worktrees_merge', {
        name: 'first',
        expectedHead: firstCommit.sha,
      }),
    ).toEqual({ baseBranch: 'phase/x', oldSha: first.baseSha, newSha: firstCommit.sha });
    const rootBeforeBehind = await snapshot(root);
    const laneBeforeBehind = await snapshot(second.path);
    await expect(
      call('devchain_worktrees_merge', { name: 'second', expectedHead: secondCommit.sha }),
    ).rejects.toMatchObject({
      code: 'BEHIND',
      details: {
        ahead: 1,
        behind: 1,
        preview: { status: 'conflicts', files: ['file.txt'] },
        recovery: expect.stringContaining('devchain_worktrees_commit'),
      },
    });
    expect(await snapshot(root)).toEqual(rootBeforeBehind);
    expect(await snapshot(second.path)).toEqual(laneBeforeBehind);
    expect(() => git(second.path, 'merge', 'phase/x')).toThrow();
    const gitDir = git(second.path, 'rev-parse', '--absolute-git-dir');
    const unmergedIndex = await readFile(join(gitDir, 'index'));
    const mergeHead = await readFile(join(gitDir, 'MERGE_HEAD'));
    await expect(
      call('devchain_worktrees_commit', { name: 'second', message: 'unresolved' }),
    ).rejects.toMatchObject({ code: 'UNMERGED_PATHS', details: { files: ['file.txt'] } });
    expect(await readFile(join(gitDir, 'index'))).toEqual(unmergedIndex);
    expect(await readFile(join(gitDir, 'MERGE_HEAD'))).toEqual(mergeHead);
    git(second.path, 'add', 'file.txt');
    await file(second.path, 'extra.txt', 'not staged by a refused commit\n');
    const markerIndex = await readFile(join(gitDir, 'index'));
    await expect(
      call('devchain_worktrees_commit', { name: 'second', message: 'markers remain' }),
    ).rejects.toMatchObject({ code: 'CONFLICT_MARKERS', details: { files: ['file.txt'] } });
    expect(await readFile(join(gitDir, 'index'))).toEqual(markerIndex);
    expect(await readFile(join(gitDir, 'MERGE_HEAD'))).toEqual(mergeHead);
    expect(git(second.path, 'ls-files', 'extra.txt')).toBe('');
    await file(second.path, 'file.txt', 'first and second resolved\n');
    const resolved = await call<CommittedLane>('devchain_worktrees_commit', {
      name: 'second',
      message: 'resolve both lanes',
    });
    expect(git(second.path, 'rev-list', '--parents', '-n', '1', resolved.sha).split(' ')).toEqual([
      resolved.sha,
      secondCommit.sha,
      firstCommit.sha,
    ]);
    expect(existsSync(join(gitDir, 'MERGE_HEAD'))).toBe(false);
    expect(
      await call<MergedLane>('devchain_worktrees_merge', {
        name: 'second',
        expectedHead: resolved.sha,
      }),
    ).toEqual({ baseBranch: 'phase/x', oldSha: firstCommit.sha, newSha: resolved.sha });
    expect(await readFile(join(root, 'file.txt'), 'utf8')).toBe('first and second resolved\n');
    expect(await readFile(join(root, 'root-drift.txt'), 'utf8')).toBe('root edit\n');
    await file(second.path, 'later.txt', 'post-review edit\n');
    await expect(
      call('devchain_worktrees_merge', { name: 'second', expectedHead: resolved.sha }),
    ).rejects.toMatchObject({ code: 'WORKTREE_DIRTY' });
    await expect(call('devchain_worktrees_remove', { name: 'second' })).rejects.toMatchObject({
      code: 'WORKTREE_DIRTY',
    });
    const later = await call<CommittedLane>('devchain_worktrees_commit', {
      name: 'second',
      message: 'extra commit',
    });
    await expect(
      call('devchain_worktrees_merge', { name: 'second', expectedHead: resolved.sha }),
    ).rejects.toMatchObject({ code: 'HEAD_MISMATCH', details: { currentHead: later.sha } });
    await file(root, '.env', 'ROOT=value\n');
    await file(second.path, '.env', 'LANE=different\n');
    await expect(call('devchain_worktrees_remove', { name: 'second' })).rejects.toMatchObject({
      code: 'WORKTREE_LOCAL_ENV',
    });
    await file(second.path, '.env', 'ROOT=value\n');
    await file(second.path, 'tsconfig.tsbuildinfo', 'build output');
    await file(second.path, 'node_modules/package/output.js', 'dependency output');
    const removed = await call<RemovedLane>('devchain_worktrees_remove', { name: 'second' });
    expect(removed.status).toBe('removed');
    expect(removed.deletedIgnoredPaths).toEqual(
      expect.arrayContaining(['.env', 'tsconfig.tsbuildinfo', 'node_modules']),
    );
    expect(git(root, 'rev-parse', second.branch)).toBe(later.sha);
    const reused = await call<CreatedLane>('devchain_worktrees_create', {
      name: 'second',
      epicId: secondEpic.id,
    });
    expect(reused.path).toBe(second.path);
    expect(reused.branch).not.toBe(second.branch);
    expect(reused.branch).toBe(`devchain/second-${reused.id.slice(0, 6)}`);
    await rm(reused.path, { recursive: true });
    expect(await call<RemovedLane>('devchain_worktrees_remove', { name: 'second' })).toMatchObject({
      status: 'pruned',
    });
    await call('devchain_worktrees_remove', { name: 'first' });
    expect((await call<LaneList>('devchain_worktrees_list')).lanes).toEqual([]);
    expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain(second.path);
  });

  it.each(['tracked', 'untracked'])(
    'refuses %s edits made after a reviewed commit without changing either checkout',
    async (kind) => {
      const lane = await service.create(projectId, leadId, { name: 'dirty-review' });
      await file(lane.path, 'file.txt', 'reviewed\n');
      const reviewed = await service.commit(projectId, leadId, lane.name, 'reviewed');
      await file(lane.path, kind === 'tracked' ? 'file.txt' : 'later.txt', 'later edit\n');
      const beforeRoot = await snapshot(root);
      const beforeLane = await snapshot(lane.path);
      await expect(service.merge(projectId, leadId, lane.name, reviewed.sha)).rejects.toMatchObject(
        { code: 'WORKTREE_DIRTY' },
      );
      expect(await snapshot(root)).toEqual(beforeRoot);
      expect(await snapshot(lane.path)).toEqual(beforeLane);
    },
  );

  it('refuses a clean merge in progress before checking head identity and can commit its unchanged tree', async () => {
    const lane = await service.create(projectId, leadId, { name: 'merge-state' });
    git(root, 'commit', '--allow-empty', '-m', 'base advance');
    git(lane.path, 'merge', '--no-ff', '--no-commit', 'main');
    expect(git(lane.path, 'status', '--porcelain')).toBe('');
    const beforeRoot = await snapshot(root);
    const beforeLane = await snapshot(lane.path);
    await expect(service.merge(projectId, leadId, lane.name, '0'.repeat(40))).rejects.toMatchObject(
      { code: 'MERGE_IN_PROGRESS' },
    );
    expect(await snapshot(root)).toEqual(beforeRoot);
    expect(await snapshot(lane.path)).toEqual(beforeLane);
    const committed = await service.commit(projectId, leadId, lane.name, 'finish empty-tree merge');
    expect(committed.files).toEqual([]);
    expect(
      git(lane.path, 'rev-list', '--parents', '-n', '1', committed.sha).split(' '),
    ).toHaveLength(3);
    expect((await snapshot(lane.path)).mergeHead).toBeNull();
  });

  it('refuses an extra commit after review and reports the current lane head', async () => {
    const lane = await service.create(projectId, leadId, { name: 'head-review' });
    await file(lane.path, 'file.txt', 'reviewed\n');
    const reviewed = await service.commit(projectId, leadId, lane.name, 'reviewed');
    await file(lane.path, 'file.txt', 'another commit\n');
    const current = await service.commit(projectId, leadId, lane.name, 'unreviewed');
    const beforeRoot = await snapshot(root);
    const beforeLane = await snapshot(lane.path);
    await expect(service.merge(projectId, leadId, lane.name, reviewed.sha)).rejects.toMatchObject({
      code: 'HEAD_MISMATCH',
      details: { currentHead: current.sha, expectedHead: reviewed.sha },
    });
    expect(await snapshot(root)).toEqual(beforeRoot);
    expect(await snapshot(lane.path)).toEqual(beforeLane);
  });

  it.each(['other', 'detached'])(
    'refuses landing when root target is %s and preserves both checkouts',
    async (target) => {
      const lane = await service.create(projectId, leadId, { name: 'target' });
      await file(lane.path, 'file.txt', 'lane\n');
      const committed = await service.commit(projectId, leadId, lane.name, 'lane change');
      if (target === 'other') git(root, 'checkout', '-b', 'other');
      else git(root, 'checkout', '--detach');
      const beforeRoot = await snapshot(root);
      const beforeLane = await snapshot(lane.path);
      await expect(
        service.merge(projectId, leadId, lane.name, committed.sha),
      ).rejects.toMatchObject({
        code: 'TARGET_NOT_CHECKED_OUT',
        details: { baseBranch: 'main', rootBranch: target === 'other' ? 'other' : null },
      });
      expect(await snapshot(root)).toEqual(beforeRoot);
      expect(await snapshot(lane.path)).toEqual(beforeLane);
    },
  );

  it.each([false, true])(
    'passes through a root refusal without overwriting an overlapping dirty root file (merge.autostash=%s)',
    async (autostash) => {
      git(root, 'config', 'merge.autostash', String(autostash));
      const lane = await service.create(projectId, leadId, { name: 'root-dirty' });
      await file(lane.path, 'file.txt', 'lane change\n');
      const committed = await service.commit(projectId, leadId, lane.name, 'lane');
      await file(root, 'file.txt', 'uncommitted root contents\n');
      const beforeRoot = await snapshot(root);
      const beforeLane = await snapshot(lane.path);
      await expect(
        service.merge(projectId, leadId, lane.name, committed.sha),
      ).rejects.toMatchObject({
        code: 'ROOT_REFUSED',
        details: { stderr: expect.stringContaining('local changes') },
      });
      expect(await snapshot(root)).toEqual(beforeRoot);
      expect(await snapshot(lane.path)).toEqual(beforeLane);
      expect(git(root, 'stash', 'list')).toBe('');
    },
  );

  it.each(['hook', 'identity', 'signing'])(
    'surfaces %s commit failure once with stderr and leaves HEAD unchanged',
    async (failure) => {
      const lane = await service.create(projectId, leadId, { name: 'failure' });
      await file(lane.path, 'file.txt', 'pending commit\n');
      if (failure === 'hook') {
        await file(
          directory,
          'hooks/pre-commit',
          '#!/bin/sh\nprintf "hook rejected fixture\\n" >&2\nexit 1\n',
        );
        await chmod(join(directory, 'hooks/pre-commit'), 0o755);
      } else if (failure === 'identity') {
        git(root, 'config', 'user.name', '');
      } else {
        git(root, 'config', 'commit.gpgsign', 'true');
        git(root, 'config', 'gpg.format', 'openpgp');
        git(root, 'config', 'gpg.program', '/nonexistent/devchain-fixture-signer');
      }
      const run = jest.spyOn(module.get(WorktreeGitRunner), 'run');
      await expect(
        service.commit(projectId, leadId, lane.name, 'attempt once'),
      ).rejects.toMatchObject({
        code: 'COMMIT_FAILED',
        details: {
          stderr: expect.stringMatching(
            failure === 'hook'
              ? /hook rejected fixture/
              : failure === 'identity'
                ? /ident|name|email/
                : /gpg|signer|sign/,
          ),
        },
      });
      expect(run.mock.calls.filter(([, args]) => args[0] === 'commit')).toHaveLength(1);
      expect(git(lane.path, 'rev-parse', 'HEAD')).toBe(lane.baseSha);
      expect(git(lane.path, 'diff', '--cached', '--name-only')).toBe('file.txt');
    },
  );

  describe('on a VM that syncs Git', () => {
    let coordinator: GitCoordinatorService;

    beforeEach(async () => {
      jest.mocked(hostApiKey.isClaimedHost).mockReturnValue(true);
      files.codeRoots.set(projectId, root);
      await files.ensureFolder({
        projectId,
        kind: 'git',
        type: 'sendonly',
        peerDeviceId: 'home',
        ignores: ['/worktrees'],
      });
      coordinator = module.get(GitCoordinatorService);
    });

    it('publishes the branches of managed and unmanaged linked worktrees', async () => {
      const lane = await service.create(projectId, leadId, { name: 'storage' });
      git(root, 'worktree', 'add', '-b', 'ci-check', join(directory, 'devchain-ci-1'));
      git(root, 'worktree', 'add', '--detach', join(directory, 'detached'));
      expect((await coordinator.status(projectId)).worktreeBranches).toEqual(
        [`refs/heads/${lane.branch}`, 'refs/heads/ci-check'].sort(),
      );
    });

    it('updates and lands a divergent track under one permit and project mutex', async () => {
      const record = await track();
      const mutex = module.get(ProjectGitMutex);
      const withVmPermit = coordinator.withVmPermit.bind(coordinator);
      const runExclusive = mutex.runExclusive.bind(mutex);
      let permitHeld = false;
      const permits = jest.spyOn(coordinator, 'withVmPermit').mockImplementation((id, work) =>
        withVmPermit(id, async () => {
          expect(id).toBe(projectId);
          expect(permitHeld).toBe(false);
          permitHeld = true;
          try {
            return await work();
          } finally {
            permitHeld = false;
          }
        }),
      );
      jest.spyOn(mutex, 'runExclusive').mockImplementation((id, work) => {
        expect(id).toBe(projectId);
        expect(permitHeld).toBe(true);
        return runExclusive(id, work);
      });
      const checkout = await service.createTrackCheckout(projectId, record.id);
      const feature = await commitFile(checkout.path, 'feature.txt', 'track');
      const base = await commitFile(root, 'base.txt', 'main');
      const merged = await service.mergeTrackCheckout(projectId, record.id, feature, {
        updateFromBase: true,
      });
      expect(permits).toHaveBeenCalledTimes(2);
      expect(merged.oldSha).toBe(base);
      expect(git(root, 'rev-list', '--parents', '-1', 'HEAD')).toBe(
        `${merged.newSha} ${feature} ${base}`,
      );
      await expect(
        service.mergeTrackCheckout(projectId, record.id, merged.newSha, {
          updateFromBase: true,
        }),
      ).resolves.toMatchObject({ oldSha: merged.newSha, newSha: merged.newSha });
      await service.removeTrackCheckout(projectId, record.id);
      expect(permits).toHaveBeenCalledTimes(4);
      expect(git(root, 'rev-parse', 'HEAD')).toBe(merged.newSha);
      expect(existsSync(checkout.path)).toBe(false);
    });

    it('waits while the PC owns Git without holding the Git lock, then commits after the VM reclaims', async () => {
      const lane = await service.create(projectId, leadId, { name: 'waiting' });
      await file(lane.path, 'file.txt', 'lane change\n');
      const store = module.get(GitCoordinatorStore);
      const pcOwned = { ...store.read(projectId), owner: 'home' as const, homeName: 'my-PC' };
      store.write(projectId, { ...pcOwned, homeWrites: { write: Date.now() } });
      await files.updateFolder(`git:${projectId}`, { type: 'receiveonly' });
      let settled = false;
      const commit = service.commit(projectId, leadId, lane.name, 'after reclaim').finally(() => {
        settled = true;
      });
      await expect(service.listOnHost(projectId)).resolves.toMatchObject({
        lanes: [{ name: lane.name, dirty: true }],
      });
      expect(settled).toBe(false);
      // The PC confirms its write: the VM keeps its index snapshot and checkpoint.
      await module
        .get(GitCoordinatorIndexService)
        .save(projectId, await readFile(join(root, '.git/index')));
      store.write(projectId, {
        ...pcOwned,
        checkpoint: { writeId: 'write', generation: 0, refsDigest: 'refs', at: Date.now() },
      });
      const committed = await commit;
      expect(git(lane.path, 'log', '-1', '--format=%s')).toBe('after reclaim');
      expect(committed.files).toEqual(['file.txt']);
      expect(await coordinator.status(projectId)).toMatchObject({ owner: 'vm', generation: 1 });
    });

    it('holds one coordinator permit through the root fast-forward', async () => {
      const lane = await service.create(projectId, leadId, { name: 'landing' });
      await file(lane.path, 'file.txt', 'lane change\n');
      const committed = await service.commit(projectId, leadId, lane.name, 'lane change');
      const runner = module.get(WorktreeGitRunner);
      const run = runner.run.bind(runner);
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reachMerge!: () => void;
      const reachedMerge = new Promise<void>((resolve) => {
        reachMerge = resolve;
      });
      jest.spyOn(runner, 'run').mockImplementation(async (path, args, options) => {
        if (args[0] === 'merge') {
          reachMerge();
          await released;
        }
        return run(path, args, options);
      });
      const order: string[] = [];
      const merged = service
        .merge(projectId, leadId, lane.name, committed.sha)
        .then(() => order.push('merged'));
      await reachedMerge;
      const handover = coordinator
        .beginHandover(projectId, {
          expectedGeneration: 0,
          transitionId: null,
          id: 'handover',
          homeName: 'my-PC',
        })
        .then(() => order.push('handover'));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(order).toEqual([]);
      release();
      await Promise.all([merged, handover]);
      expect(order).toEqual(['merged', 'handover']);
      expect(git(root, 'rev-parse', 'HEAD')).toBe(committed.sha);
    });
  });
});
