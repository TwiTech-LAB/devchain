// Real Syncthing and two booted apps are needed to prove index rebuilds, backup contents and restored ownership.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import { dirname, join, relative } from 'node:path';
import { resetEnvConfig } from '../../../common/config/env.config';
import { hasHeadCommit } from '../../../../test/helpers/git-head.fixture';
import { seedRemoteProject } from '../../../common/test/remote-project.fixture';
import {
  startTwoInstances,
  waitForValue,
  type TestInstance,
  type TwoInstances,
} from '../../../common/test/two-instance.fixture';
import { DEFAULT_FILE_SYNC_IGNORES, type FolderSyncStatus } from '../../file-sync/file-sync.dto';
import { FILE_SYNC_PATHS, type FileSyncPaths } from '../../file-sync/file-sync-paths';
import { FileSyncService, receiverIdle } from '../../file-sync/file-sync.service';
import { projectRepository } from '../../file-sync/project-repository';
import { SyncPathInspector } from '../../file-sync/sync-path-inspector';
import { SyncthingManager } from '../../file-sync/syncthing-manager.service';
import { SyncthingRestError } from '../../file-sync/syncthing-rest.client';
import type { RemoteOperation } from '../../storage/models/domain.models';
import { ensureProvider } from '../replica/__fixtures__/replica-seed';
import { FileSyncFailuresService } from '../sync/file-sync-failures.service';
import { FileSyncSuggestionsService } from '../sync/file-sync-suggestions.service';
import type { ProjectFileSyncFailures } from '../sync/remote-file-sync.dto';
import { RemoteFileSyncService } from '../sync/remote-file-sync.service';
import { RemoteLiveSyncService } from '../sync/remote-live-sync.service';
import { RemoteHostClient, RemoteHostRequestError } from './remote-host.client';
import type { ForceSyncOperationDetails } from './force-sync.operation';
import { GitOwnerStore, type GitOwner } from '../git-owner.store';
import { GitCoordinatorStore } from '../git-coordinator/git-coordinator.store';
import { GitCoordinatorService } from '../git-coordinator/git-coordinator.service';
import { GitCoordinatorIndexService } from '../git-coordinator/git-coordinator-index.service';
import {
  DEFAULT_HOME_GIT_WRITE_TIMINGS,
  HOME_GIT_WRITE_TIMINGS,
} from '../git-writes/home-git-write.service';
import { HomeGitWriteStore } from '../git-writes/home-git-write.store';
import { FileSyncHandoff } from './file-sync-handoff';
import { HomeGitGuardService } from '../../file-sync/home-git-guard.service';

let binary = process.env.SYNCTHING_BIN;
try {
  binary ??= execFileSync('which', ['syncthing'], { encoding: 'utf8' }).trim();
  if (!/^syncthing v2\./.test(execFileSync(binary, ['--version'], { encoding: 'utf8' })))
    binary = undefined;
} catch {
  binary = undefined;
}
if (!binary)
  console.warn('Force sync proof: skipped (set SYNCTHING_BIN or put Syncthing v2 on PATH)');
const real = binary ? describe : describe.skip;
jest.setTimeout(180_000);

const markers = new Set(['.stfolder', '.stignore', '.stversions']);
function contents(
  root: string,
  skip: (name: string) => boolean = () => false,
): Record<string, Buffer> {
  const files: Record<string, Buffer> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (markers.has(entry.name) || skip(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else files[relative(root, path)] = readFileSync(path);
    }
  };
  walk(root);
  return files;
}
const write = (root: string, name: string, value: string) => {
  mkdirSync(dirname(join(root, name)), { recursive: true });
  writeFileSync(join(root, name), value);
};
/** The file's text, or null while a sync replaces it; other read errors still fail. */
const readSynced = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

function idleWithoutErrors(status: FolderSyncStatus): boolean {
  return receiverIdle(status) && !status.error;
}

const git = (root: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-C', root, '-c', 'user.name=Force sync test', '-c', 'user.email=sync@example.test', ...args],
    { encoding: 'utf8' },
  ).trim();
const codeContents = (root: string) =>
  contents(root, (name) => ['.git', 'node_modules', 'keep.local'].includes(name));
// Connected Git deliberately leaves hooks/index per side; compare every replicated metadata file.
const gitContents = (root: string) =>
  contents(
    join(root, '.git'),
    (name) => ['hooks', 'index'].includes(name) || name.endsWith('.lock'),
  );
const processes = (home: string): number[] => {
  try {
    return execFileSync('pgrep', ['-f', '--', `--home=${home}`], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .map(Number);
  } catch (error) {
    if ((error as { status?: number }).status === 1) return [];
    throw error;
  }
};

real('Force sync through two DevChain apps and private Syncthing peers', () => {
  const savedBinary = process.env.SYNCTHING_BIN;
  let pair: TwoInstances;
  let remoteId: string;
  let projectId: string;
  let homeRoot: string;
  let vmRoot: string;
  let home: FileSyncService;
  let vm: FileSyncService;
  let live: RemoteLiveSyncService;
  let maintenance: RemoteFileSyncService;
  let homes: string[] = [];
  let inspectTranslation: jest.SpyInstance;
  let homeTranslation: jest.SpyInstance;
  let verification: unknown[] = [];
  let statusObservers: jest.SpyInstance[] = [];
  const codeId = () => `code:${projectId}`;
  const gitId = () => `git:${projectId}`;
  const peerConnected = () => home.isConnected(vm.device().deviceId);
  // Live upkeep can briefly pause the VM folders while restoring their configuration.
  const rescanVm = (folderId: string) => live.runExclusive(projectId, () => vm.rescan(folderId));
  const tick = () =>
    live.runExclusive(projectId, (active) => maintenance.tick(projectId, remoteId, active));
  const vmGit = () => pair.host.app.get(GitCoordinatorStore).read(projectId);
  const vmPermit = () =>
    pair.host.app
      .get(GitCoordinatorService)
      .withVmPermit(projectId, async () => git(vmRoot, 'rev-parse', 'HEAD'));

  async function expectVmAdmissionOpen() {
    expect(vmGit()).toMatchObject({ owner: 'vm', transition: null });
    expect(vmGit().closed).toBeUndefined();
    await expect(vmPermit()).resolves.toBe(git(vmRoot, 'rev-parse', 'HEAD'));
  }

  async function configuration(instance: TestInstance, id: string) {
    return instance.app
      .get(SyncthingManager)
      .getConnection()!
      .client.request('GET', `/rest/config/folders/${encodeURIComponent(id)}`) as Promise<{
      type: string;
      paused: boolean;
      maxConflicts: number;
      versioning: { type: string; fsPath: string };
    }>;
  }
  async function operation(id: string, state: RemoteOperation['state'] = 'done') {
    return waitForValue(async () => {
      const response = await pair.home.app.inject({
        method: 'GET',
        url: `/api/remotes/operations/${id}`,
      });
      expect(response.statusCode).toBe(200);
      const row = response.json<RemoteOperation>();
      if (row.state === 'failed' && state !== 'failed') {
        if (row.kind === 'force_sync') {
          const checked = verification.slice(-4);
          const statuses = await Promise.allSettled([
            home.status(codeId(), vm.device().deviceId, { allErrors: true }),
            home.status(gitId(), vm.device().deviceId, { allErrors: true }),
            vm.status(codeId(), home.device().deviceId, { allErrors: true }),
            vm.status(gitId(), home.device().deviceId, { allErrors: true }),
            home.localChanges(gitId()),
            vm.localChanges(gitId()),
          ]);
          const records = await Promise.allSettled(
            [pair.home, pair.host].flatMap((instance) =>
              [codeId(), gitId()].map(async (id) => ({
                id,
                configuration: await configuration(instance, id),
                ignores: await instance.app
                  .get(SyncthingManager)
                  .getConnection()!
                  .client.request('GET', `/rest/db/ignores?folder=${encodeURIComponent(id)}`),
              })),
            ),
          );
          console.error('Force sync verification snapshots:', JSON.stringify(checked));
          console.error(
            'Force sync failed peer statuses (home code/git, VM code/git, local Git changes):',
            JSON.stringify(statuses),
          );
          console.error(
            'Force sync final records/ignores (home code/git, VM code/git):',
            JSON.stringify(records),
          );
        }
        throw new Error(JSON.stringify({ details: row.details, steps: row.steps }));
      }
      return row.state === state ? row : null;
    }, 90_000);
  }
  async function start(source: 'home' | 'vm', state: RemoteOperation['state'] = 'done') {
    const response = await pair.home.app.inject({
      method: 'POST',
      url: `/api/remotes/${remoteId}/force-sync`,
      payload: { projectId, source },
    });
    expect(response.statusCode).toBe(202);
    return operation(response.json<RemoteOperation>().id, state);
  }
  /** Starts a Force sync from this PC; the VM creates its paused Git folder, but the reply is lost. */
  async function startWithLostGitCreateReply() {
    const client = pair.home.app.get(RemoteHostClient);
    const create = client.syncFolders.bind(client);
    let injected = false;
    const failure = jest.spyOn(client, 'syncFolders').mockImplementation(async (...args) => {
      const result = await create(...args);
      if (args[1].kind === 'git' && args[1].forceCopy && !injected) {
        injected = true;
        throw new RemoteHostRequestError('VM create response lost after rebuilding records', {
          remoteId,
          path: '/api/host/sync/folders',
          status: null,
          hostCode: null,
        });
      }
      return result;
    });
    try {
      const failed = await start('home', 'failed');
      expect(injected).toBe(true);
      expect(failed.steps.find((step) => step.id === 'force_copy')?.state).toBe('failed');
      return failed;
    } finally {
      failure.mockRestore();
    }
  }
  async function retry(id: string, state: RemoteOperation['state'] = 'done') {
    const response = await pair.home.app.inject({
      method: 'POST',
      url: `/api/remotes/operations/${id}/retry`,
      payload: {},
    });
    expect(response.statusCode).toBe(202);
    return operation(id, state);
  }
  async function connectedConfiguration(owner: GitOwner = 'vm') {
    // Upkeep briefly pauses Git while recreating connected records; drain its queue before sampling.
    await live.runExclusive(projectId, async () => {
      for (const instance of [pair.home, pair.host]) {
        expect(await configuration(instance, codeId())).toMatchObject({
          type: 'sendreceive',
          paused: false,
          versioning: { type: '' },
        });
        expect(await configuration(instance, gitId())).toMatchObject({
          type: (instance === pair.home) === (owner === 'home') ? 'sendonly' : 'receiveonly',
          paused: false,
          maxConflicts: 0,
          versioning: { type: '' },
        });
        const client = instance.app.get(SyncthingManager).getConnection()!.client;
        expect(
          await client.request('GET', `/rest/db/ignores?folder=${encodeURIComponent(codeId())}`),
        ).toMatchObject({
          ignore: ['/.git', ...DEFAULT_FILE_SYNC_IGNORES, '/keep.local'],
        });
        expect(
          await client.request('GET', `/rest/db/ignores?folder=${encodeURIComponent(gitId())}`),
        ).toMatchObject({
          ignore: ['*.lock', '/hooks', '/index', '/worktrees'],
        });
      }
    });
  }
  async function pausedHomeProblem() {
    await live.runExclusive(projectId, async () => {
      for (const id of [codeId(), gitId()]) await home.updateFolder(id, { paused: true });
    });
    await agedProblem();
  }
  async function agedProblem() {
    // Age only the product's warning clock; real transfers and process timers keep running.
    const now = Date.now.bind(Date);
    let elapsed = 31_000;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now() + elapsed);
    try {
      await tick();
      elapsed += 150_000;
      await tick();
    } finally {
      clock.mockRestore();
    }
    // Syncthing can reconnect while the folders are paused. Retry only the
    // connection probe. Check the warning and offer once in the same upkeep turn.
    await waitForValue(
      () =>
        live.runExclusive(projectId, async () => {
          if (!(await peerConnected())) return false;
          expect(['error', 'setup']).toContain(maintenance.problem(projectId));
          expect(await maintenance.forceSyncOffer(projectId)).toMatchObject({
            offered: true,
            reason: null,
          });
          return true;
        }),
      30_000,
    );
  }

  beforeAll(async () => {
    process.env.SYNCTHING_BIN = binary!;
    resetEnvConfig();
    pair = await startTwoInstances({
      syncIntervalMs: 200,
      fastSyncthingPulls: true,
      configureModule: (builder, side) =>
        side === 'home'
          ? builder.overrideProvider(HOME_GIT_WRITE_TIMINGS).useValue({
              ...DEFAULT_HOME_GIT_WRITE_TIMINGS,
              stepDownPollMs: 60 * 60_000,
            })
          : builder,
      fileSyncPaths: (side, dir) => ({
        syncthingHome: () => join(dir, 'syncthing'),
        codeFolder: (project) => join(dirname(dir), 'shared-home', side, project.id),
      }),
    });
    homeTranslation = jest.spyOn(os, 'homedir').mockReturnValue(join(pair.rootDir, 'shared-home'));
    home = pair.home.app.get(FileSyncService);
    vm = pair.host.app.get(FileSyncService);
    live = pair.home.app.get(RemoteLiveSyncService);
    maintenance = pair.home.app.get(RemoteFileSyncService);
    const inspector = pair.host.app.get(SyncPathInspector);
    const inspect = inspector.inspect.bind(inspector);
    const logicalHome = join(pair.rootDir, 'shared-home', 'home');
    const physicalVm = join(pair.rootDir, 'shared-home', 'host');
    // Both apps share an OS; translate VM paths while retaining real inspection and repository reads.
    inspectTranslation = jest
      .spyOn(inspector, 'inspect')
      .mockImplementation((root, scan, paths) =>
        inspect(
          root.startsWith(logicalHome + '/') ? join(physicalVm, relative(logicalHome, root)) : root,
          scan,
          paths,
        ),
      );
    remoteId = (await pair.registerRemote('Force sync VM')).id;
    await waitForValue(async () => {
      const list = await pair.home.app.inject({ method: 'GET', url: '/api/remotes' });
      return (
        list
          .json<{ items: { id: string; online: boolean }[] }>()
          .items.some((remote) => remote.id === remoteId && remote.online) &&
        [pair.home, pair.host].every((instance) =>
          instance.app.get(SyncthingManager).getConnection(),
        )
      );
    }, 30_000);
    homes = [pair.home, pair.host].map((instance) =>
      instance.app.get<FileSyncPaths>(FILE_SYNC_PATHS).syncthingHome(),
    );
    for (const instance of [pair.home, pair.host]) {
      const manager = instance.app.get(SyncthingManager);
      for (const port of [
        manager.getState().apiPort,
        Number(new URL(instance.app.get(FileSyncService).device().address).port),
      ]) {
        expect(port).not.toBe(3000);
        expect(port).not.toBe(22000);
      }
    }
  }, 60_000);

  beforeEach(async () => {
    for (const instance of [pair.home, pair.host])
      instance.sqlite
        .prepare("UPDATE project_workspaces SET name = 'Previous ' || id WHERE name = 'Handoff'")
        .run();
    const seed = seedRemoteProject(pair.home.sqlite);
    projectId = seed.projectId;
    ensureProvider(pair.host.sqlite, 'host-claude', seed.providerName, null);
    homeRoot = await home.folderPath(projectId);
    vmRoot = join(pair.rootDir, 'shared-home', 'host', projectId);
    pair.home.sqlite
      .prepare('UPDATE projects SET root_path = ? WHERE id = ?')
      .run(homeRoot, projectId);
    home.setIgnores(projectId, [...DEFAULT_FILE_SYNC_IGNORES, '/keep.local']);
    write(homeRoot, 'file.txt', 'original file\n');
    write(homeRoot, 'restore.txt', 'restore this source file\n');
    git(homeRoot, 'init', '-b', 'main');
    git(homeRoot, 'add', '.');
    git(homeRoot, 'commit', '-m', 'source baseline');
    const sourceHead = git(homeRoot, 'rev-parse', 'HEAD');
    const response = await pair.home.app.inject({
      method: 'POST',
      url: `/api/remotes/${remoteId}/attach`,
      payload: { projectId },
    });
    expect(response.statusCode).toBe(202);
    await operation(response.json<RemoteOperation>().id);
    await waitForValue(async () => {
      await live.syncNow(projectId);
      // Folders can report idle while initial Git setup is still settling.
      if (!maintenance.upkeepState(projectId)?.done || !(await peerConnected())) return false;
      const statuses = await Promise.all([
        home.status(codeId()),
        home.status(gitId()),
        vm.status(codeId()),
        vm.status(gitId()),
      ]);
      return statuses.every(idleWithoutErrors) && hasHeadCommit(vmRoot, sourceHead);
    }, 30_000);
    await live.syncNow(projectId);
    await connectedConfiguration();
    verification = [];
    statusObservers = [home, vm].map((files, side) => {
      const status = files.status.bind(files);
      return jest.spyOn(files, 'status').mockImplementation(async (...args) => {
        const result = await status(...args);
        if (args[2]?.allErrors) {
          verification.push({ side: side === 0 ? 'home' : 'vm', id: args[0], status: result });
          verification = verification.slice(-4);
        }
        return result;
      });
    });
  });

  afterEach(async () => {
    await live?.stop(projectId);
    for (const observer of statusObservers) observer.mockRestore();
  });
  afterAll(async () => {
    try {
      await pair?.close();
    } finally {
      inspectTranslation?.mockRestore();
      homeTranslation?.mockRestore();
      if (savedBinary === undefined) delete process.env.SYNCTHING_BIN;
      else process.env.SYNCTHING_BIN = savedBinary;
      resetEnvConfig();
    }
    for (const path of homes)
      await waitForValue(async () => processes(path).length === 0, 15_000, 100);
    if (pair) expect(existsSync(pair.rootDir)).toBe(false);
  }, 60_000);

  it('rebuilds missing home Git from the VM and clears the real folder-path error', async () => {
    const expectedHead = git(vmRoot, 'rev-parse', 'HEAD');
    const sourceCode = codeContents(vmRoot);
    const sourceGit = gitContents(vmRoot);
    rmSync(join(homeRoot, '.git'), { recursive: true, force: true });
    await home.rescan(gitId()).catch((error: unknown) => {
      if (!(error instanceof SyncthingRestError) || error.status !== 500) throw error;
    });
    await waitForValue(
      async () => /folder path missing/i.test((await home.status(gitId())).error ?? ''),
      30_000,
    );
    await agedProblem();
    const done = await start('vm');
    expect((done.details as unknown as ForceSyncOperationDetails).forceSync.verified).toBe(true);
    expect(await projectRepository(homeRoot)).toBe('repository');
    expect(git(homeRoot, 'rev-parse', 'HEAD')).toBe(expectedHead);
    expect(gitContents(homeRoot)).toEqual(sourceGit);
    expect(codeContents(vmRoot)).toEqual(sourceCode);
    expect(gitContents(vmRoot)).toEqual(sourceGit);
    await connectedConfiguration();
    await live.syncNow(projectId);
    expect(maintenance.warning(projectId)).toBeNull();
  });

  it('rebuilds a VM folder that lost its .git from this PC', async () => {
    const expectedHead = git(homeRoot, 'rev-parse', 'HEAD');
    rmSync(join(vmRoot, '.git'), { recursive: true });
    await pausedHomeProblem();

    const done = await start('home');
    expect((done.details as unknown as ForceSyncOperationDetails).forceSync.verified).toBe(true);
    expect(await projectRepository(vmRoot)).toBe('repository');
    expect(git(vmRoot, 'rev-parse', 'HEAD')).toBe(expectedHead);
  });

  it('finishes the rebuild of a VM folder that lost its .git on Retry after the VM create reply is lost', async () => {
    const expectedHead = git(homeRoot, 'rev-parse', 'HEAD');
    const sourceGit = gitContents(homeRoot);
    rmSync(join(vmRoot, '.git'), { recursive: true });
    await pausedHomeProblem();

    const failed = await startWithLostGitCreateReply();
    // The VM Git folder that this operation created holds no repository yet.
    expect(existsSync(join(vmRoot, '.git'))).toBe(true);
    expect(await projectRepository(vmRoot)).toBe('missing');

    const done = await retry(failed.id);
    expect((done.details as unknown as ForceSyncOperationDetails).forceSync.verified).toBe(true);
    expect(await projectRepository(vmRoot)).toBe('repository');
    expect(git(vmRoot, 'rev-parse', 'HEAD')).toBe(expectedHead);
    expect(gitContents(vmRoot)).toEqual(sourceGit);
    await connectedConfiguration();
  });

  it('refuses a VM source that lost its .git with the repository refusal', async () => {
    rmSync(join(vmRoot, '.git'), { recursive: true });
    await pausedHomeProblem();

    const failed = await start('vm', 'failed');
    expect(failed.steps[0]).toMatchObject({
      id: 'preflight',
      state: 'failed',
      error: {
        code: 'FORCE_SYNC_REPOSITORY_MISSING',
        message: expect.stringContaining("Use this PC's files"),
      },
    });
  });

  it('initializes Git on this PC before copying when neither side has .git', async () => {
    for (const root of [homeRoot, vmRoot]) rmSync(join(root, '.git'), { recursive: true });
    await pausedHomeProblem();

    const done = await start('home');
    expect(done.details).toMatchObject({
      gitInit: 'created',
      forceSync: { gitInit: 'created', verified: true },
    });
    expect(await projectRepository(homeRoot)).toBe('repository');
    expect(await projectRepository(vmRoot)).toBe('repository');
  });

  it('refuses to create a Force sync operation when the VM lost its .git and recovery is pending', async () => {
    rmSync(join(vmRoot, '.git'), { recursive: true });
    await pausedHomeProblem();
    const record = pair.host.app.get(GitCoordinatorStore).read(projectId);
    pair.home.app
      .get(HomeGitWriteStore)
      .rememberStepDown(projectId, remoteId, record.generation, Date.now());

    const response = await pair.home.app.inject({
      method: 'POST',
      url: `/api/remotes/${remoteId}/force-sync`,
      payload: { projectId, source: 'home' },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'GIT_RECOVERY_PENDING' });
    const operations = await pair.home.app.inject({
      method: 'GET',
      url: `/api/remotes/operations?projectId=${projectId}`,
    });
    expect(operations.statusCode).toBe(200);
    expect(operations.json<{ items: RemoteOperation[] }>().items.map(({ kind }) => kind)).toEqual([
      'attach',
    ]);
  });

  // Two real peers exercise configured folder discovery, paused status reads and the public routes.
  it.each([
    ['paused code', 'error', 'folder is paused'],
    ['missing home Git', 'setup', 'Git history'],
    ['missing home Git and checkout', 'setup', 'Git history'],
  ] as const)(
    'reports %s after cold upkeep observes a pending PC write',
    async (issue, problem, detail) => {
      const vmGit = pair.host.app.get(GitCoordinatorStore);
      const owner = { ...vmGit.read(projectId), owner: 'home' as const };
      const pending = { ...owner, homeWrites: { interrupted: Date.now() } };
      const homeOwners = pair.home.app.get(GitOwnerStore);
      await live.stop(projectId);
      vmGit.write(projectId, pending);
      homeOwners.commitSettled(projectId, owner);
      if (issue === 'paused code') {
        await home.updateFolder(codeId(), { paused: true });
        await home.updateFolder(gitId(), { ignores: ['/held-drift'] });
      } else {
        await home.removeFolder(gitId());
        if (issue === 'missing home Git and checkout') {
          rmSync(join(homeRoot, '.git'), { recursive: true });
          expect(await projectRepository(homeRoot)).toBe('missing');
          expect(await vm.projectFolders(projectId)).toContainEqual({ id: gitId(), kind: 'git' });
        }
        expect(await home.status(codeId())).toMatchObject({ state: 'idle', needTotalItems: 0 });
      }

      const folders = () =>
        Promise.all([home.projectFolders(projectId), vm.projectFolders(projectId)]);
      const before = await folders();
      const ignores = maintenance.getIgnores(projectId);
      const autoFix = maintenance.getAutoFix(projectId);
      expect(autoFix.enabled).toBe(true);
      expect(maintenance.upkeepState(projectId)).toBeNull();
      const failures = jest.spyOn(pair.home.app.get(FileSyncFailuresService), 'failed');
      const homeShareWrites = jest.spyOn(home, 'updateFolder');
      const vmShareWrites = jest.spyOn(vm, 'updateFolder');
      const suggestions = jest.spyOn(
        pair.home.app.get(FileSyncSuggestionsService),
        'vmSuggestions',
      );
      const startRequest = () =>
        pair.home.app.inject({
          method: 'POST',
          url: `/api/remotes/${remoteId}/force-sync`,
          payload: { projectId, source: 'home' },
        });
      const binding = async () => {
        const response = await pair.home.app.inject({
          method: 'GET',
          url: '/api/remotes/bindings',
        });
        expect(response.statusCode).toBe(200);
        return response
          .json<{
            items: { projectId: string; fileSyncProblem?: string; fileSyncWarning?: string }[];
          }>()
          .items.find((row) => row.projectId === projectId);
      };

      const now = Date.now.bind(Date);
      let elapsed = 0;
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => now() + elapsed);
      try {
        live.start(projectId, remoteId);
        await tick();
        const earlyBinding = await binding();
        expect(earlyBinding).toMatchObject({ projectId });
        expect(earlyBinding).not.toHaveProperty('fileSyncProblem');
        const early = await startRequest();
        expect(early.statusCode).toBe(409);
        expect(early.body).toContain('File sync has no stuck problem to repair.');

        elapsed = 110_000;
        await tick();
        expect(await binding()).not.toHaveProperty('fileSyncProblem');

        elapsed = 150_000;
        await tick();
        expect(await binding()).toMatchObject({
          fileSyncProblem: problem,
          fileSyncWarning: expect.stringContaining(detail),
        });
        expect(failures).not.toHaveBeenCalled();
        expect(suggestions).not.toHaveBeenCalled();
        expect(homeShareWrites).not.toHaveBeenCalled();
        expect(vmShareWrites).not.toHaveBeenCalled();
        expect(await folders()).toEqual(before);
        expect(await configuration(pair.home, codeId())).toMatchObject({
          paused: issue === 'paused code',
        });
        if (issue === 'paused code')
          expect(await home.installedIgnores(gitId())).toMatchObject({ ignore: ['/held-drift'] });
        expect(maintenance.getIgnores(projectId)).toEqual(ignores);
        expect(maintenance.getAutoFix(projectId)).toEqual(autoFix);
        expect(vmGit.read(projectId)).toEqual(pending);

        const result = await pair.home.app.inject({
          method: 'GET',
          url: `/api/projects/${projectId}/file-sync/failed`,
        });
        expect(result.statusCode).toBe(200);
        expect(result.json<ProjectFileSyncFailures>().forceSync).toMatchObject({ offered: true });
        pair.home.app
          .get(HomeGitWriteStore)
          .rememberStepDown(projectId, remoteId, owner.generation, Date.now());
        const start = await startRequest();
        expect(start.statusCode).toBe(409);
        expect(start.json()).toMatchObject({ code: 'GIT_RECOVERY_PENDING' });
      } finally {
        clock.mockRestore();
        failures.mockRestore();
        homeShareWrites.mockRestore();
        vmShareWrites.mockRestore();
        suggestions.mockRestore();
      }
    },
  );

  it('finishes with a receiver-only directory that holds a non-deletable ignored file', async () => {
    await pausedHomeProblem();
    home.setIgnores(projectId, [...home.getIgnores(projectId), '/receiver-only/keep.txt']);
    write(vmRoot, 'receiver-only/keep.txt', 'ignored receiver file\n');
    write(vmRoot, 'receiver-only/remove.txt', 'receiver drift\n');

    const done = await start('home');

    expect(done.details.forceSync).toMatchObject({ verified: true });
    const checkVmFiles = () => {
      expect(readSynced(join(vmRoot, 'receiver-only/keep.txt'))).toBe('ignored receiver file\n');
      expect(readSynced(join(vmRoot, 'receiver-only/remove.txt'))).toBeNull();
    };
    checkVmFiles();

    // Idle peers can still describe the one-way copy until a new VM edit reaches Home.
    const edit = 'VM edit after restoring two-way sync\n';
    write(vmRoot, 'file.txt', edit);
    await rescanVm(codeId());
    await waitForValue(async () => {
      if (readSynced(join(homeRoot, 'file.txt')) !== edit) return false;
      const statuses = await Promise.all([home.status(codeId()), vm.status(codeId())]);
      return statuses.every(idleWithoutErrors);
    }, 30_000);

    checkVmFiles();
    const directory = join(homeRoot, 'receiver-only');
    const entry = lstatSync(directory, { throwIfNoEntry: false });
    if (entry) {
      expect(entry.isDirectory()).toBe(true);
      expect(readdirSync(directory)).toEqual([]);
    }
  });

  it('finishes when a receiver-only directory blocks the source file at the same path', async () => {
    await pausedHomeProblem();
    unlinkSync(join(vmRoot, 'file.txt'));
    write(vmRoot, 'file.txt/receiver-only.txt', 'blocking receiver file\n');
    const status = jest.mocked(vm.status).getMockImplementation()!;
    let sawBlockedPull = false;
    jest.mocked(vm.status).mockImplementation(async (...args) => {
      const result = await status(...args);
      if (
        args[0] === codeId() &&
        result.needTotalItems > 0 &&
        result.needTotalItems === result.pullErrors
      )
        sawBlockedPull = true;
      return result;
    });

    const done = await start('home');

    expect(sawBlockedPull).toBe(true);
    expect(done.details.forceSync).toMatchObject({ verified: true });
    expect(readSynced(join(vmRoot, 'file.txt'))).toBe('original file\n');
  });

  it('makes this PC win, backs up replaced code/Git and restores normal ownership with the ignored-file exception', async () => {
    await pausedHomeProblem();
    const sourceCode = codeContents(homeRoot);
    const sourceGit = gitContents(homeRoot);
    write(vmRoot, 'file.txt', 'VM replacement\n');
    write(vmRoot, 'added.txt', 'VM-only file\n');
    unlinkSync(join(vmRoot, 'restore.txt'));
    write(vmRoot, 'vm-only/plain.txt', 'VM-only nested file\n');
    write(vmRoot, 'vm-only/node_modules/dependency', 'deletable ignored child\n');
    write(vmRoot, 'keep.local', 'keep ignored root file\n');
    git(vmRoot, 'switch', '-c', 'vm-work');
    git(vmRoot, 'add', 'file.txt', 'added.txt', 'restore.txt', 'vm-only/plain.txt');
    git(vmRoot, 'commit', '-m', 'divergent VM metadata');
    const vmHeadFile = readFileSync(join(vmRoot, '.git/HEAD'));
    const vmRef = readFileSync(join(vmRoot, '.git/refs/heads/vm-work'));
    const vmIndex = readFileSync(join(vmRoot, '.git/index'));
    const receiverConfigs: unknown[] = [];
    const ensure = vm.ensureFolder.bind(vm);
    const observe = jest.spyOn(vm, 'ensureFolder').mockImplementation(async (request) => {
      const result = await ensure(request);
      if (request.kind === 'git' && request.forceCopy)
        receiverConfigs.push(await configuration(pair.host, gitId()));
      return result;
    });
    let done: RemoteOperation;
    try {
      done = await start('home');
    } finally {
      observe.mockRestore();
    }
    expect(receiverConfigs).toEqual([
      expect.objectContaining({
        maxConflicts: -1,
        versioning: expect.objectContaining({ type: 'trashcan' }),
      }),
    ]);
    expect(codeContents(vmRoot)).toEqual(sourceCode);
    expect(gitContents(vmRoot)).toEqual(sourceGit);
    expect(codeContents(homeRoot)).toEqual(sourceCode);
    expect(gitContents(homeRoot)).toEqual(sourceGit);
    expect(readFileSync(join(vmRoot, 'keep.local'), 'utf8')).toBe('keep ignored root file\n');
    expect(existsSync(join(vmRoot, 'vm-only/node_modules'))).toBe(false);
    const details = (done.details as unknown as ForceSyncOperationDetails).forceSync;
    expect(details.replaced?.count).toBeGreaterThan(0);
    expect(details.backups).toHaveLength(2);
    const codeBackup = details.backups!.find(
      (backup) => backup.side === 'vm' && backup.kind === 'code',
    )!;
    const gitBackup = details.backups!.find(
      (backup) => backup.side === 'vm' && backup.kind === 'git',
    )!;
    expect(codeBackup.path).toBe(
      join(pair.host.dataDir, 'sync-backups', projectId, done.id, 'code'),
    );
    const savedCode = Object.values(contents(codeBackup.path));
    for (const value of ['VM replacement\n', 'VM-only file\n', 'VM-only nested file\n'])
      expect(savedCode).toContainEqual(Buffer.from(value));
    expect(savedCode).not.toContainEqual(Buffer.from('deletable ignored child\n'));
    const savedGit = Object.values(contents(gitBackup.path));
    for (const value of [vmHeadFile, vmRef, vmIndex]) expect(savedGit).toContainEqual(value);
    await connectedConfiguration();
    write(vmRoot, 'file.txt', 'VM edit after repair\n');
    await rescanVm(codeId());
    await waitForValue(
      async () => readSynced(join(homeRoot, 'file.txt')) === 'VM edit after repair\n',
      30_000,
    );
    git(vmRoot, 'add', 'file.txt');
    git(vmRoot, 'commit', '-m', 'VM owns Git after repair');
    const head = git(vmRoot, 'rev-parse', 'HEAD');
    await rescanVm(gitId());
    await waitForValue(async () => {
      const status = await home.status(gitId());
      return receiverIdle(status) && hasHeadCommit(homeRoot, head);
    }, 30_000);
    expect(git(homeRoot, 'show', 'HEAD:file.txt')).toBe('VM edit after repair');
  });

  // The existing real-peer fixture catches guard hooks/backups crossing with the full Git copy.
  it.each(['home', 'vm'] as const)(
    'keeps PC Git ownership and clean user hooks after Force sync from %s',
    async (source) => {
      const hook = (side: 'home' | 'vm') => `#!/bin/sh\n# user hook from ${side}\nexit 0\n`;
      await live.runExclusive(projectId, async () => {
        await pair.home.app.get(HomeGitGuardService).remove(projectId, { refreshIndex: true });
        for (const [side, root] of [
          ['home', homeRoot],
          ['vm', vmRoot],
        ] as const)
          for (const name of ['reference-transaction', 'post-checkout']) {
            write(root, `.git/hooks/${name}`, hook(side));
            chmodSync(join(root, '.git/hooks', name), 0o755);
          }
        const vmRecord = pair.host.app.get(GitCoordinatorStore);
        const record = { ...vmRecord.read(projectId), owner: 'home' as const };
        vmRecord.write(projectId, record);
        await pair.home.app.get(FileSyncHandoff).flipBackToHost(remoteId, projectId, false);
      });
      await pausedHomeProblem();
      const expectedHead = git(source === 'home' ? homeRoot : vmRoot, 'rev-parse', 'HEAD');
      const ownerBefore = vmGit();
      const client = pair.home.app.get(RemoteHostClient);
      const remove = client.syncRemoveFolder.bind(client);
      let checkedPermit = false;
      const probe = jest.spyOn(client, 'syncRemoveFolder').mockImplementation(async (...args) => {
        await remove(...args);
        if (args[1] !== gitId()) return;
        await expect(client.syncFolderExists(remoteId, gitId())).resolves.toBe(false);
        await expect(vmPermit()).rejects.toMatchObject({ code: 'GIT_PROJECT_DISCONNECTING' });
        expect(vmGit()).toMatchObject({ closed: true, owner: 'home', transition: null });
        checkedPermit = true;
      });
      const done = await start(source).finally(() => probe.mockRestore());
      expect(checkedPermit).toBe(true);
      expect(vmGit()).toEqual(ownerBefore);
      expect((done.details as unknown as ForceSyncOperationDetails).forceSync.verified).toBe(true);
      expect(git(homeRoot, 'rev-parse', 'HEAD')).toBe(expectedHead);
      await connectedConfiguration('home');
      for (const name of ['reference-transaction', 'post-checkout']) {
        expect(readFileSync(join(homeRoot, '.git/hooks', name), 'utf8')).toBe(hook(source));
        expect(existsSync(join(homeRoot, '.git/hooks', `${name}.devchain-saved`))).toBe(false);
        expect(readFileSync(join(vmRoot, '.git/hooks', `${name}.devchain-saved`), 'utf8')).toBe(
          hook(source),
        );
      }
      const refused = spawnSync('git', ['-C', vmRoot, 'tag', 'must-refuse'], { encoding: 'utf8' });
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain('DevChain git shim');
      write(homeRoot, 'after-force.txt', 'PC can commit after repair\n');
      git(homeRoot, 'add', 'after-force.txt');
      git(homeRoot, 'commit', '-m', 'PC still owns Git');
      expect(pair.home.app.get(GitOwnerStore).get(projectId)).toBe('home');
    },
  );

  it('holds an interrupted rebuild across live-sync restart, rejects ignore saves and retries the whole copy', async () => {
    await pausedHomeProblem();
    write(vmRoot, 'file.txt', 'VM change before interruption\n');
    write(vmRoot, 'loser-only.txt', 'remove on retry\n');
    const sourceCode = codeContents(homeRoot);
    const sourceGit = gitContents(homeRoot);
    const failed = await startWithLostGitCreateReply();
    await expect(vmPermit()).rejects.toMatchObject({ code: 'GIT_PROJECT_DISCONNECTING' });
    expect((failed.details as unknown as ForceSyncOperationDetails).forceSync).toMatchObject({
      verified: false,
      backups: expect.any(Array),
    });
    const layout = () =>
      Promise.all([
        configuration(pair.home, codeId()),
        configuration(pair.home, gitId()),
        configuration(pair.host, codeId()),
        configuration(pair.host, gitId()),
      ]);
    const held = await layout();
    expect(held.map((folder) => folder.type)).toEqual([
      'sendonly',
      'sendonly',
      'receiveonly',
      'receiveonly',
    ]);
    expect(held.map((folder) => folder.paused)).toEqual([true, true, true, true]);
    await live.stop(projectId);
    live.start(projectId, remoteId);
    const upkeep = jest.spyOn(home, 'ensureFolder');
    try {
      await live.syncNow(projectId);
      expect(upkeep).not.toHaveBeenCalled();
      expect(await layout()).toEqual(held);
      const ignores = home.getIgnores(projectId);
      const save = await pair.home.app.inject({
        method: 'PUT',
        url: `/api/projects/${projectId}/file-sync/ignores`,
        payload: {
          ignores: ['/new-ignore'],
          revision: (
            await pair.home.app.inject({
              method: 'GET',
              url: `/api/projects/${projectId}/file-sync/ignores`,
            })
          ).json<{ revision: number }>().revision,
        },
      });
      expect(save.statusCode).toBe(409);
      expect(home.getIgnores(projectId)).toEqual(ignores);
    } finally {
      upkeep.mockRestore();
    }
    const done = await retry(failed.id);
    expect((done.details as unknown as ForceSyncOperationDetails).forceSync.verified).toBe(true);
    expect(codeContents(vmRoot)).toEqual(sourceCode);
    expect(gitContents(vmRoot)).toEqual(sourceGit);
    expect(codeContents(homeRoot)).toEqual(sourceCode);
    expect(gitContents(homeRoot)).toEqual(sourceGit);
    await connectedConfiguration();
    await expectVmAdmissionOpen();
    await waitForValue(async () => {
      await live.syncNow(projectId);
      return maintenance.warning(projectId) === null;
    }, 30_000);
  });

  it('lets a journaled reclaim drain while closed and reopens before refusing the copy', async () => {
    const store = pair.host.app.get(GitCoordinatorStore);
    await live.runExclusive(projectId, async () => {
      store.write(projectId, { ...vmGit(), owner: 'home' });
      await pair.home.app.get(FileSyncHandoff).flipBackToHost(remoteId, projectId, false);
    });
    await pausedHomeProblem();
    await pair.host.app
      .get(GitCoordinatorIndexService)
      .save(projectId, readFileSync(join(vmRoot, '.git', 'index')));
    const client = pair.home.app.get(RemoteHostClient);
    const stop = client.stopSessions.bind(client);
    const stopWithJournal = jest
      .spyOn(client, 'stopSessions')
      .mockImplementationOnce(async (...args) => {
        await stop(...args);
        store.write(projectId, {
          ...vmGit(),
          transition: {
            kind: 'reclaim',
            id: 'reclaim-before-close',
            phase: 'sending',
            lease: null,
          },
        });
      });
    const update = vm.updateFolder.bind(vm);
    let replayedWhileClosed = false;
    const pauseReplay = jest.spyOn(vm, 'updateFolder').mockImplementation(async (...args) => {
      if (
        args[0] === gitId() &&
        args[1].type === 'sendonly' &&
        vmGit().transition?.kind === 'reclaim'
      ) {
        if (!vmGit().closed) throw new Error('Wait for the admission close before replay');
        replayedWhileClosed = true;
      }
      return update(...args);
    });
    try {
      const failed = await start('home', 'failed');
      expect(replayedWhileClosed).toBe(true);
      expect(failed.steps.find((step) => step.id === 'close_git_admission')?.error).toMatchObject({
        code: 'GIT_RECOVERY_PENDING',
      });
      expect(failed.steps.find((step) => step.id === 'force_copy')?.state).toBe('pending');
      expect(failed.details.gitAdmissionClosed).toBe(false);
      await expectVmAdmissionOpen();
    } finally {
      stopWithJournal.mockRestore();
      pauseReplay.mockRestore();
    }
  });

  it.each([
    { priorStep: 'stop_host_sessions', copyStarted: false },
    { priorStep: 'force_copy', copyStarted: true },
  ])(
    'handles a legacy Force sync that stopped in $priorStep',
    async ({ priorStep, copyStarted }) => {
      await pausedHomeProblem();
      const client = pair.home.app.get(RemoteHostClient);
      let failed: RemoteOperation;
      if (copyStarted) {
        failed = await startWithLostGitCreateReply();
        await client.gitCoordinatorReopen(remoteId, projectId);
      } else {
        const stop = jest
          .spyOn(client, 'stopSessions')
          .mockRejectedValueOnce(new Error('The previous attempt stopped before copy'));
        failed = await start('home', 'failed').finally(() => stop.mockRestore());
      }
      expect(failed.steps.find((step) => step.id === priorStep)?.state).toBe('failed');

      const details = { ...failed.details };
      delete details.gitAdmissionClosed;
      delete details.forceSyncSharesMayBeRemoved;
      await pair.home.storage.updateRemoteOperation(failed.id, {
        steps: failed.steps.filter((step) => step.id !== 'close_git_admission'),
        details,
      });
      const configurations = () =>
        Promise.all(
          [pair.home, pair.host].flatMap((instance) =>
            [codeId(), gitId()].map((id) => configuration(instance, id)),
          ),
        );
      const before = await configurations();
      const recovery = pair.home.app.get(HomeGitWriteStore);
      recovery.rememberStepDown(projectId, remoteId, vmGit().generation, Date.now());
      const removeHome = jest.spyOn(home, 'removeFolder');
      const removeVm = jest.spyOn(client, 'syncRemoveFolder');
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          const refused = await retry(failed.id, 'failed');
          expect(refused.steps.find((step) => step.id === 'force_copy')?.error).toMatchObject({
            code: 'GIT_RECOVERY_PENDING',
          });
          expect(refused.details.gitAdmissionClosed).toBe(copyStarted);
          expect(await configurations()).toEqual(before);
          if (copyStarted) {
            await expect(vmPermit()).rejects.toMatchObject({ code: 'GIT_PROJECT_DISCONNECTING' });
          } else {
            await expectVmAdmissionOpen();
          }
        }
        expect(removeHome).not.toHaveBeenCalled();
        expect(removeVm).not.toHaveBeenCalled();
      } finally {
        recovery.clearStepDown(projectId, remoteId);
        removeHome.mockRestore();
        removeVm.mockRestore();
      }
      await retry(failed.id);
      await expectVmAdmissionOpen();
    },
  );

  it.each(['force_sync', 'detach'] as const)(
    'reopens VM Git when a Force disconnect takes over a failed %s',
    async (priorKind) => {
      const client = pair.home.app.get(RemoteHostClient);
      const disconnect = async (force: boolean) => {
        const response = await pair.home.app.inject({
          method: 'POST',
          url: `/api/remotes/${remoteId}/detach`,
          payload: { projectId, force },
        });
        expect(response.statusCode).toBe(202);
        return response.json<RemoteOperation>();
      };
      let failed: RemoteOperation;
      if (priorKind === 'force_sync') {
        await pausedHomeProblem();
        failed = await startWithLostGitCreateReply();
      } else {
        const close = client.gitCoordinatorClose.bind(client);
        const lostClose = jest
          .spyOn(client, 'gitCoordinatorClose')
          .mockImplementationOnce(async (...args) => {
            await close(...args);
            throw new Error('The VM closed Git admission before the response was lost');
          });
        try {
          const started = await disconnect(false);
          failed = await operation(started.id, 'failed');
          expect(failed.steps.find((step) => step.id === 'file_sync_final')?.state).toBe('failed');
        } finally {
          lostClose.mockRestore();
        }
      }
      expect(failed.details.gitAdmissionClosed).toBe(true);
      await expect(vmPermit()).rejects.toMatchObject({ code: 'GIT_PROJECT_DISCONNECTING' });
      // Inject a tracked lane into a project that is already frozen.
      pair.host.sqlite
        .prepare(
          `INSERT INTO worktrees
             (id, project_id, name, path, branch, base_branch, base_sha, created_by_type, created_at, updated_at)
           VALUES (?, ?, 'active-lane', ?, 'devchain/active-lane', 'main', ?, 'user', datetime('now'), datetime('now'))`,
        )
        .run(
          projectId,
          projectId,
          join(pair.rootDir, 'active-lane'),
          git(vmRoot, 'rev-parse', 'HEAD'),
        );
      const reopen = jest.spyOn(client, 'gitCoordinatorReopen');
      if (priorKind === 'detach')
        reopen.mockRejectedValueOnce(new Error('The VM could not receive the reopen request'));
      try {
        const replacement = await disconnect(true);
        expect(replacement.details.gitAdmissionClosed).toBe(true);
        const refused = await operation(replacement.id, 'failed');
        expect(refused.steps[0].error).toMatchObject({ code: 'LANES_EXIST' });
        const old = await operation(failed.id, 'cancelled');
        expect(old.details).toMatchObject({
          supersededBy: replacement.id,
          gitAdmissionClosed: false,
        });
        if (priorKind === 'force_sync') {
          await expectVmAdmissionOpen();
        } else {
          expect(refused.details.gitAdmissionClosed).toBe(true);
          expect(vmGit().closed).toBe(true);
        }
        const cancel = await pair.home.app.inject({
          method: 'POST',
          url: `/api/remotes/operations/${replacement.id}/cancel`,
        });
        expect(cancel.statusCode).toBe(200);
        expect(cancel.json<RemoteOperation>().details.gitAdmissionClosed).toBe(false);
        expect(reopen).toHaveBeenCalledTimes(priorKind === 'force_sync' ? 1 : 2);
        await expectVmAdmissionOpen();
      } finally {
        reopen.mockRestore();
        pair.host.sqlite.prepare('DELETE FROM worktrees WHERE id = ?').run(projectId);
      }
    },
  );

  it('retries a lost reopen response without replaying the completed restore', async () => {
    await pausedHomeProblem();
    const client = pair.home.app.get(RemoteHostClient);
    const reopen = client.gitCoordinatorReopen.bind(client);
    const restore = jest.spyOn(pair.home.app.get(FileSyncHandoff), 'restoreConnected');
    const lostReply = jest
      .spyOn(client, 'gitCoordinatorReopen')
      .mockImplementationOnce(async (...args) => {
        expect(vmGit().closed).toBe(true);
        await reopen(...args);
        throw new Error('The VM reopened Git admission before the response was lost');
      });
    try {
      const failed = await start('home', 'failed');
      expect(failed.steps.find((step) => step.id === 'restore')?.state).toBe('done');
      expect(failed.steps.find((step) => step.id === 'thaw_host')?.state).toBe('failed');
      expect(failed.details.gitAdmissionClosed).toBe(true);
      await expectVmAdmissionOpen();
      const done = await retry(failed.id);
      expect(done.details.gitAdmissionClosed).toBe(false);
      expect(restore).toHaveBeenCalledTimes(1);
      await expectVmAdmissionOpen();
    } finally {
      lostReply.mockRestore();
      restore.mockRestore();
    }
  });

  it('closes VM Git before retrying a legacy restore after the close request is lost', async () => {
    await pausedHomeProblem();
    const client = pair.home.app.get(RemoteHostClient);
    const restore = jest
      .spyOn(pair.home.app.get(FileSyncHandoff), 'restoreConnected')
      .mockRejectedValueOnce(new Error('The PC stopped before restore'));
    const failed = await start('home', 'failed').finally(() => restore.mockRestore());
    expect(failed.steps.find((step) => step.id === 'force_copy')?.state).toBe('done');
    expect(failed.steps.find((step) => step.id === 'restore')?.state).toBe('failed');

    const details = { ...failed.details };
    delete details.gitAdmissionClosed;
    delete details.forceSyncSharesMayBeRemoved;
    await pair.home.storage.updateRemoteOperation(failed.id, {
      steps: failed.steps.filter((step) => step.id !== 'close_git_admission'),
      details,
    });
    await client.gitCoordinatorReopen(remoteId, projectId);

    const lostClose = jest.spyOn(client, 'gitCoordinatorClose').mockRejectedValueOnce(
      new RemoteHostRequestError('The VM did not receive the close request', {
        remoteId,
        path: `/api/host/projects/${projectId}/git-coordinator/close`,
        status: null,
        hostCode: null,
      }),
    );
    const interrupted = await retry(failed.id, 'failed').finally(() => lostClose.mockRestore());
    expect(interrupted.steps.find((step) => step.id === 'restore')).toMatchObject({
      state: 'failed',
      error: { code: 'REMOTE_HOST_REQUEST_FAILED' },
    });
    expect(interrupted.details.gitAdmissionClosed).toBe(true);
    await expectVmAdmissionOpen();

    // Sample the VM permit after it accepts the first restored share and before thaw can run.
    const syncFolders = client.syncFolders.bind(client);
    let permitDuringRestore: PromiseSettledResult<string> | undefined;
    const restoring = jest.spyOn(client, 'syncFolders').mockImplementationOnce(async (...args) => {
      const result = await syncFolders(...args);
      [permitDuringRestore] = await Promise.allSettled([vmPermit()]);
      return result;
    });
    const done = await retry(failed.id).finally(() => restoring.mockRestore());
    expect(permitDuringRestore).toMatchObject({
      status: 'rejected',
      reason: { code: 'GIT_PROJECT_DISCONNECTING' },
    });
    expect(done.details.gitAdmissionClosed).toBe(false);
    await connectedConfiguration();
    await expectVmAdmissionOpen();
  });

  it('restores sync and reopens VM Git on Retry after the PC restarts between copy and restore', async () => {
    await pausedHomeProblem();
    const restore = jest
      .spyOn(pair.home.app.get(FileSyncHandoff), 'restoreConnected')
      .mockRejectedValueOnce(new Error('The PC stopped before restore'));
    const failed = await start('home', 'failed').finally(() => restore.mockRestore());
    expect(failed.steps.find((step) => step.id === 'force_copy')?.state).toBe('done');
    expect(failed.steps.find((step) => step.id === 'restore')?.state).toBe('failed');
    await expect(vmPermit()).rejects.toMatchObject({ code: 'GIT_PROJECT_DISCONNECTING' });

    await pair.restartHome();
    home = pair.home.app.get(FileSyncService);
    live = pair.home.app.get(RemoteLiveSyncService);
    maintenance = pair.home.app.get(RemoteFileSyncService);
    await waitForValue(async () => pair.home.app.get(SyncthingManager).getConnection(), 30_000);
    expect((await operation(failed.id, 'failed')).details.gitAdmissionClosed).toBe(true);
    const done = await retry(failed.id);
    expect(done.details.gitAdmissionClosed).toBe(false);
    await connectedConfiguration();
    await expectVmAdmissionOpen();
  });
});
