import { Test, type TestingModule } from '@nestjs/testing';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { findDevchainCli } from '../../../common/devchain-cli-launcher';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { waitForValue } from '../../../common/test/two-instance.fixture';
import { FILE_SYNC_PATHS, createProductionFileSyncPaths } from '../../file-sync/file-sync-paths';
import { FileSyncService } from '../../file-sync/file-sync.service';
import { HomeGitGuardService } from '../../file-sync/home-git-guard.service';
import { GitService } from '../../git/services/git.service';
import { DB_CONNECTION } from '../../storage/db/db.provider';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { ChildProcessExecutor } from '../../terminal/services/process-executor/child-process-executor';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import { captureGitBaseline, refsDigest } from '../git-coordinator/git-checkpoint';
import { GitCoordinatorIndexService } from '../git-coordinator/git-coordinator-index.service';
import type { GitCoordinatorRecord } from '../git-coordinator/git-coordinator.dto';
import { GitOwnerStore } from '../git-owner.store';
import { GIT_SHIM_HOME } from '../git-shim/git-shim-registry.service';
import { RemoteHostClient } from '../operations/remote-host.client';
import { RemoteBindingsService } from '../services/remote-bindings.service';
import { RemoteLiveSyncService } from '../sync/remote-live-sync.service';
import { RemoteFileSyncService } from '../sync/remote-file-sync.service';
import {
  DEFAULT_HOME_GIT_HANDOVER_TIMINGS,
  HOME_GIT_HANDOVER_TIMINGS,
  HomeGitHandoverService,
} from './home-git-handover.service';
import { HomeGitRecoveryService } from './home-git-recovery.service';
import { FolderPairs } from '../sync/folder-pair';
import { HomeGitWriteStore } from './home-git-write.store';

jest.mock('../../../common/devchain-cli-launcher');
const mockRecoveryWarn = jest.fn();
jest.mock('../../../common/logging/logger', () => {
  const actual = jest.requireActual<typeof import('../../../common/logging/logger')>(
    '../../../common/logging/logger',
  );
  return {
    ...actual,
    createLogger: (context: string) => {
      const logger = actual.createLogger(context);
      if (context === 'HomeGitRecovery')
        logger.warn = (...args: unknown[]) => mockRecoveryWarn(...args);
      return logger;
    },
  };
});

function git(root: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-C',
      root,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.test',
      '-c',
      'commit.gpgSign=false',
      ...args,
    ],
    { encoding: 'utf8', env: { ...process.env, DEVCHAIN_GIT_BYPASS: '1' } },
  ).trim();
}

function supportsReftable(): boolean {
  const probe = mkdtempSync(join(tmpdir(), 'devchain-reftable-probe-'));
  try {
    return (
      spawnSync('git', ['init', '-q', '--ref-format=reftable', probe], {
        env: { ...process.env, DEVCHAIN_GIT_BYPASS: '1' },
      }).status === 0
    );
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

function objectFile(gitDir: string, oid: string): string {
  return join(gitDir, 'objects', oid.slice(0, 2), oid.slice(2));
}

// Ref storage and shallow negotiation require real Git. Ownership and sync are service boundaries.
describe('Home Git backup recovery', () => {
  const startedAt = 1_000;
  const time = '1970-01-01T00-00-01-000Z';
  const record: GitCoordinatorRecord = {
    owner: 'vm',
    generation: 1,
    homeName: 'PC',
    homeWrites: {},
    checkpoint: null,
    vmHolds: {},
    transition: null,
  };
  let directory: string;
  let root: string;
  let testing: TestingModule;
  let database: ReturnType<typeof createTestDatabase>;

  beforeEach(async () => {
    mockRecoveryWarn.mockClear();
    database = createTestDatabase();
    directory = await mkdtemp(join(tmpdir(), 'devchain-git-recovery-'));
    root = join(directory, 'pc');
    testing = await Test.createTestingModule({
      providers: [
        HomeGitHandoverService,
        FolderPairs,
        HomeGitRecoveryService,
        { provide: FILE_SYNC_PATHS, useValue: createProductionFileSyncPaths(directory) },
        { provide: GIT_SHIM_HOME, useValue: join(directory, '.devchain', 'git-shim') },
        { provide: STORAGE_SERVICE, useValue: { getRemote: () => ({ name: 'VM' }) } },
        { provide: ProcessExecutor, useClass: ChildProcessExecutor },
        {
          provide: RemoteBindingsService,
          useValue: { get: () => ({ state: 'remote', remoteId: 'r' }) },
        },
        {
          provide: RemoteHostClient,
          useValue: { syncOverride: jest.fn(), gitCoordinatorStatus: () => record },
        },
        {
          provide: FileSyncService,
          useValue: {
            folderPath: () => root,
            folderConfiguration: async () => ({ paused: false, type: 'sendonly', devices: [] }),
            updateFolder: jest.fn(),
            status: async () => ({ state: 'idle' }),
            device: () => ({ deviceId: 'PC' }),
            waitForComplete: jest.fn(),
          },
        },
        { provide: HomeGitGuardService, useValue: { install: jest.fn() } },
        { provide: GitCoordinatorIndexService, useValue: {} },
        GitOwnerStore,
        { provide: DB_CONNECTION, useValue: database.db },
        { provide: GitService, useValue: { refreshIndexFromHead: jest.fn() } },
        {
          provide: RemoteLiveSyncService,
          useValue: { runExclusive: (_: string, work: () => Promise<void>) => work() },
        },
        { provide: HOME_GIT_HANDOVER_TIMINGS, useValue: DEFAULT_HOME_GIT_HANDOVER_TIMINGS },
        { provide: RemoteFileSyncService, useValue: { gitReceiverReady: jest.fn() } },
        { provide: HomeGitWriteStore, useValue: { get: () => null } },
      ],
    }).compile();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await testing.close();
    database.sqlite.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function backup(): Promise<string> {
    await testing.get(HomeGitHandoverService).stepDown({
      projectId: 'p',
      remoteId: 'r',
      remoteName: 'VM',
      record,
      startedAt,
      signal: new AbortController().signal,
    });
    return join(directory, '.devchain', 'backups', 'git', 'p', time);
  }

  async function installSupervisor(waitForTrigger = false): Promise<HomeGitRecoveryService> {
    const supervisor = join(directory, 'lib', 'git-supervisor.js');
    await mkdir(dirname(supervisor));
    await writeFile(
      supervisor,
      `
      const { existsSync } = require('node:fs');
      const { execFileSync } = require('node:child_process');
      process.once('message', ({ ready }) => {
        if (ready !== 'test-write') process.exit(1);
        if (${!waitForTrigger} || existsSync('run-fetch')) execFileSync('git', process.argv.slice(2));
        process.disconnect();
      });
      process.send({ writeId: 'test-write' });
    `,
    );
    jest.mocked(findDevchainCli).mockReturnValue(join(directory, 'cli.js'));
    return testing.get(HomeGitRecoveryService);
  }

  async function recoverBackup(recovery: HomeGitRecoveryService) {
    return waitForValue(async () => {
      recovery.schedule('p', 'r');
      const [entry] = await recovery.list('p');
      return entry.state === 'recovered' && entry;
    }, 5_000);
  }

  const reftable = supportsReftable();
  (reftable ? it : it.skip)(
    `saves no rollback baseline for reftable, reads its logical HEAD and backs it up${reftable ? '' : ' (Git cannot initialize reftable)'}`,
    async () => {
      git(directory, 'init', '-qb', 'main', '--ref-format=reftable', root);
      git(root, 'commit', '-qm', 'saved tip', '--allow-empty');
      const tip = git(root, 'rev-parse', 'HEAD');
      const executor = testing.get(ProcessExecutor);

      // Reftable keeps operation state such as CHERRY_PICK_HEAD in the ref store, so a forced
      // reclaim cannot prove that a rollback removed it. No baseline means no forced reclaim.
      expect(await captureGitBaseline(executor, root, 0)).toBeUndefined();
      const attached = await refsDigest(executor, root);
      git(root, 'switch', '-q', '--detach');
      expect(await refsDigest(executor, root)).not.toBe(attached);
      expect(git(root, '--git-dir', await backup(), 'rev-parse', 'HEAD')).toBe(tip);
    },
  );

  it('keeps recovery pending after a zero exit without the planned ref', async () => {
    const upstream = join(directory, 'upstream');
    const vm = join(directory, 'vm');
    git(directory, 'init', '-qb', 'main', upstream);
    git(upstream, 'commit', '-qm', 'shared tip', '--allow-empty');
    git(directory, 'clone', '-q', upstream, root);
    git(directory, 'clone', '-q', upstream, vm);
    git(upstream, 'switch', '-qc', 'topic');
    git(upstream, 'commit', '-qm', 'parent outside the shallow boundary', '--allow-empty');
    git(upstream, 'commit', '-qm', 'shallow tip', '--allow-empty');
    git(root, 'fetch', '-q', '--depth=1', upstream, 'refs/heads/topic:refs/heads/topic');
    const tip = git(root, 'rev-parse', 'refs/heads/topic');
    const saved = await backup();
    expect(await readFile(join(saved, 'shallow'), 'utf8')).toBe(`${tip}\n`);
    root = vm;

    const recovery = await installSupervisor(true);
    recovery.schedule('p', 'r');
    const [error] = await waitForValue(async () => mockRecoveryWarn.mock.calls[0], 5_000);
    expect(error).toMatchObject({
      error: { message: expect.stringContaining('all planned refs') },
    });
    const [pending] = await recovery.list('p');
    expect(pending.state).toBe('pending');
    expect(git(root, 'for-each-ref', '--format=%(refname)', 'refs/heads/devchain-recovered')).toBe(
      '',
    );

    await writeFile(join(root, 'run-fetch'), '');
    const now = Date.now.bind(Date);
    jest.spyOn(Date, 'now').mockImplementation(() => now() + 5_001);
    recovery.schedule('p', 'r');
    const fetched = await waitForValue(async () => {
      const [entry] = await recovery.list('p');
      return entry.state === 'fetched' && entry;
    }, 5_000);
    expect(fetched.refs).toEqual(pending.refs);
    expect(fetched.refs).toEqual([
      expect.stringMatching(/^refs\/heads\/devchain-recovered\/[^/]+\/topic$/),
    ]);
    const [destination] = fetched.refs;
    expect(git(root, 'rev-parse', destination)).toBe(tip);
    expect(await readFile(join(root, '.git', 'shallow'), 'utf8')).toBe(`${tip}\n`);
  }, 15_000);

  it('checks a saved plan again and clears it when its objects are missing', async () => {
    const vm = join(directory, 'vm');
    git(directory, 'init', '-qb', 'main', root);
    git(root, 'commit', '-qm', 'base', '--allow-empty');
    git(directory, 'clone', '-q', root, vm);
    await writeFile(join(root, 'lost.txt'), 'PC-only object\n');
    git(root, 'add', 'lost.txt');
    git(root, 'commit', '-qm', 'PC-only ref');
    const oid = git(root, 'rev-parse', 'HEAD');
    const blob = git(root, 'rev-parse', 'HEAD:lost.txt');
    const path = await backup();
    await rm(objectFile(path, blob));
    const markerPath = join(path, 'recovery.json');
    const marker = JSON.parse(await readFile(markerPath, 'utf8')) as Record<string, unknown>;
    const destination = 'refs/heads/devchain-recovered/PC/broken';
    await writeFile(
      markerPath,
      JSON.stringify({
        ...marker,
        plan: [{ source: 'refs/heads/main', destination, oid }],
        refs: [destination],
      }),
    );
    root = vm;
    const recovery = testing.get(HomeGitRecoveryService);
    recovery.schedule('p', 'r');
    await waitForValue(async () => (await recovery.list('p'))[0]?.state === 'nothing', 5_000);
    expect(await recovery.list('p')).toEqual([
      expect.objectContaining({ state: 'nothing', refs: [], unrecoveredRefs: ['refs/heads/main'] }),
    ]);
    expect(JSON.parse(await readFile(markerPath, 'utf8'))).not.toHaveProperty('plan');
    expect(git(root, 'for-each-ref', destination)).toBe('');
    expect(await recovery.warning('p', 'r')).toContain(path);
  });

  it('fetches both branches when only the receiving project has a needed blob', async () => {
    const vm = join(directory, "VM owner's checkout:live");
    git(directory, 'init', '-qb', 'main', root);
    git(root, 'commit', '-qm', 'base', '--allow-empty');
    git(directory, 'clone', '-q', '--no-hardlinks', root, vm);
    git(root, 'switch', '-qc', 'needs-project-blob');
    const contents = 'same content in divergent trees\n';
    await writeFile(join(root, 'pc.txt'), contents);
    git(root, 'add', 'pc.txt');
    git(root, 'commit', '-qm', 'PC adds the blob in its own tree');
    const pcTip = git(root, 'rev-parse', 'HEAD');
    const blob = git(root, 'rev-parse', 'HEAD:pc.txt');
    git(root, 'switch', '-qc', 'healthy', 'main');
    git(root, 'commit', '-qm', 'independent PC branch', '--allow-empty');
    const healthy = git(root, 'rev-parse', 'HEAD');
    const path = await backup();
    await rm(objectFile(path, blob));
    await writeFile(join(vm, 'vm.txt'), contents);
    git(vm, 'add', 'vm.txt');
    git(vm, 'commit', '-qm', 'VM adds the same blob in its own tree');
    expect(git(vm, 'rev-parse', 'HEAD:vm.txt')).toBe(blob);
    root = vm;

    const recovery = await installSupervisor();
    const recovered = await recoverBackup(recovery);
    expect(recovered.unrecoveredRefs).toBeUndefined();
    expect(recovered.refs).toEqual([
      expect.stringMatching(/\/healthy$/),
      expect.stringMatching(/\/needs-project-blob$/),
    ]);
    expect(git(vm, 'rev-parse', recovered.refs[0])).toBe(healthy);
    expect(git(vm, 'rev-parse', recovered.refs[1])).toBe(pcTip);
    expect(git(vm, 'show', `${recovered.refs[1]}:pc.txt`)).toBe(contents.trim());
  }, 15_000);

  describe.each(['new plan', 'saved plan'] as const)('%s', (planKind) => {
    (process.getuid?.() === 0 ? it.skip : it)(
      'retries a branch whose object folder cannot be read for a time',
      async () => {
        const vm = join(directory, 'vm');
        git(directory, 'init', '-qb', 'main', root);
        git(root, 'commit', '-qm', 'base', '--allow-empty');
        git(directory, 'clone', '-q', '--no-hardlinks', root, vm);
        git(root, 'switch', '-qc', 'kept');
        await writeFile(join(root, 'kept.txt'), 'PC-only work\n');
        git(root, 'add', 'kept.txt');
        git(root, 'commit', '-qm', 'PC-only commit');
        const pcTip = git(root, 'rev-parse', 'HEAD');
        const blob = git(root, 'rev-parse', 'HEAD:kept.txt');
        const path = await backup();
        const markerPath = join(path, 'recovery.json');
        if (planKind === 'saved plan') {
          const saved = JSON.parse(await readFile(markerPath, 'utf8')) as Record<string, unknown>;
          const destination = 'refs/heads/devchain-recovered/PC/kept';
          await writeFile(
            markerPath,
            JSON.stringify({
              ...saved,
              plan: [{ source: 'refs/heads/kept', destination, oid: pcTip }],
              refs: [destination],
            }),
          );
        }
        const marker = await readFile(markerPath);
        root = vm;
        const recovery = await installSupervisor();

        // Without search permission, Git can neither read nor rule out the loose blob.
        const folder = dirname(objectFile(path, blob));
        try {
          await chmod(folder, 0o644);
          recovery.schedule('p', 'r');
          await waitForValue(async () => mockRecoveryWarn.mock.calls[0], 5_000);
          expect(await readFile(markerPath)).toEqual(marker);
        } finally {
          await chmod(folder, 0o755);
        }
        const now = Date.now.bind(Date);
        jest.spyOn(Date, 'now').mockImplementation(() => now() + 5_001);

        const recovered = await recoverBackup(recovery);
        expect(recovered.unrecoveredRefs).toBeUndefined();
        expect(recovered.refs).toEqual([expect.stringMatching(/\/kept$/)]);
        expect(git(vm, 'rev-parse', recovered.refs[0])).toBe(pcTip);
      },
      15_000,
    );
  });

  describe.each(['HEAD tree held by the project', 'backup objects folder unwritable'] as const)(
    '%s',
    (condition) => {
      const needsPermissions = condition === 'backup objects folder unwritable';
      const testStaged = needsPermissions && process.getuid?.() === 0 ? it.skip : it;
      testStaged(
        'recovers the exact staged contents',
        async () => {
          const vm = join(directory, 'vm');
          git(directory, 'init', '-qb', 'main', root);
          await writeFile(join(root, 'base.txt'), 'base\n');
          git(root, 'add', 'base.txt');
          git(root, 'commit', '-qm', 'common tree');
          const tree = git(root, 'rev-parse', 'HEAD^{tree}');
          git(directory, 'clone', '-q', '--no-hardlinks', root, vm);
          git(vm, 'commit', '-qm', 'VM advances', '--allow-empty');
          await writeFile(join(root, 'staged.txt'), 'exact saved staged work\n');
          git(root, 'add', 'staged.txt');
          const path = await backup();
          const savedIndex = await readFile(join(path, 'index'));
          root = vm;
          const recovery = await installSupervisor();

          if (!needsPermissions) {
            await rm(objectFile(path, tree));
          } else {
            const objects = join(path, 'objects');
            const entries = await readdir(objects, { withFileTypes: true });
            const folders = [
              objects,
              ...entries
                .filter((entry) => entry.isDirectory())
                .map(({ name }) => join(objects, name)),
            ];
            const markerPath = join(path, 'recovery.json');
            const marker = await readFile(markerPath);
            try {
              for (const folder of folders) await chmod(folder, 0o555);
              recovery.schedule('p', 'r');
              const [failure] = await waitForValue(
                async () => mockRecoveryWarn.mock.calls[0],
                5_000,
              );
              expect(failure).toMatchObject({
                error: { message: expect.stringContaining('write-tree') },
              });
              expect(await readFile(markerPath)).toEqual(marker);
            } finally {
              for (const folder of folders) await chmod(folder, 0o755);
            }
            const now = Date.now.bind(Date);
            jest.spyOn(Date, 'now').mockImplementation(() => now() + 5_001);
          }

          const recovered = await recoverBackup(recovery);
          expect(recovered.stagedSkipped).toBeUndefined();
          expect(recovered.refs).toEqual([expect.stringMatching(/\/staged$/)]);
          expect(git(vm, 'show', `${recovered.refs[0]}:staged.txt`)).toBe(
            'exact saved staged work',
          );
          expect(await readFile(join(path, 'index'))).toEqual(savedIndex);
        },
        15_000,
      );
    },
  );
});
