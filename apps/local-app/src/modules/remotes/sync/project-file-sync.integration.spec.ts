import { ManagedExclusionsRemovalStore } from './managed-exclusions-removal.store';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { AllExceptionsFilter } from '../../../common/filters/http-exception.filter';
import { waitForValue } from '../../../common/test/two-instance.fixture';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import { ChildProcessExecutor } from '../../terminal/services/process-executor/child-process-executor';
import { SyncPathInspector, SYNC_PATH_FILESYSTEM } from '../../file-sync/sync-path-inspector';
import type {
  SyncInspectRequest,
  SyncPathInspection,
} from '../../file-sync/sync-path-inspection.dto';
import { RemotesController } from '../controllers/remotes.controller';
import { RemotesService } from '../services/remotes.service';
import { FileSyncSuggestionsService } from './file-sync-suggestions.service';
import { ManagedExclusionsCheckService } from './managed-exclusions-check.service';
import { DockerPlanSourceService } from '../docker/docker-plan-source.service';
import { DockerImportInventoryStore } from '../operations/docker-import-inventory.store';
import { FileSyncFailuresService } from './file-sync-failures.service';
import { FileSyncPatternPreviewService } from './file-sync-pattern-preview.service';
import type { FolderSyncStatus, SyncStatusOptions } from '../../file-sync/file-sync.dto';
import { FileSyncController } from '../../file-sync/file-sync.controller';
import { FileSyncManagedExclusionsStore } from '../../file-sync/file-sync-managed-exclusions.store';
import { FileSyncAutoFixStore } from '../../file-sync/file-sync-auto-fix.store';
import { FileSyncService } from '../../file-sync/file-sync.service';
import { FILE_SYNC_PATHS } from '../../file-sync/file-sync-paths';
import { FakeFileSyncService } from '../../file-sync/testing/fake-file-sync.service';
import { HomeGitGuardService } from '../../file-sync/home-git-guard.service';
import { GitService } from '../../git/services/git.service';
import { RemoteHostClient } from '../operations/remote-host.client';
import { REMOTE_HEALTH_PORT } from '../ports/remote-health.port';
import { ProjectReplicaApplier } from '../replica/project-replica.applier';
import { ProjectReplicaBuilder } from '../replica/project-replica.builder';
import { RemoteBindingsService } from '../services/remote-bindings.service';
import { ProjectFileSyncController } from './project-file-sync.controller';
import { RemoteFileSyncService } from './remote-file-sync.service';
import { FolderPairs } from './folder-pair';
import { GitOwnerStore } from '../git-owner.store';
import { RemoteRoutineScheduler } from './remote-routine-scheduler.service';
import { RemoteLiveSyncService } from './remote-live-sync.service';
import { HomeGitRecoveryService } from '../git-writes/home-git-recovery.service';
import { HomeGitWriteStore } from '../git-writes/home-git-write.store';
import { GIT_SHIM_HOME } from '../git-shim/git-shim-registry.service';
import type { GitCoordinatorStatus } from '../git-coordinator/git-coordinator.dto';
import type { RemoteOperation } from '../../storage/models/domain.models';

// A small Nest app proves routing and validation with both real application services; no transfer is needed.
describe('project file sync settings routes', () => {
  const projectId = '00000000-0000-4000-8000-000000000001';
  let app: NestFastifyApplication;
  let files: FakeFileSyncService;
  let root: string;
  const foreignPaths = new Set<string>();
  let operations: RemoteOperation[] = [];
  const remoteId = '00000000-0000-4000-8000-000000000002';
  const binding = { state: 'local', remoteId, projectId };
  const otherBinding = { state: 'remote', remoteId: 'other-vm', projectId: 'other-project' };
  let bindings = [binding];
  const autoSettings = { enabled: true, actions: [] };
  const record = jest.fn();
  const managedPatterns = jest.fn<string[], [string]>(() => []);
  const listContainers = jest.fn();
  const connectDocker = jest.fn(async () => ({ json: listContainers }));
  const readRevision = async () => {
    const current = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/file-sync/ignores`,
    });
    expect(current.statusCode).toBe(200);
    return current.json<{ revision: number }>().revision;
  };
  const host = {
    gitCoordinatorStatus: jest.fn<Promise<GitCoordinatorStatus>, [string, string]>(),
    syncDevice: jest.fn(async () => ({ deviceId: 'VM' })),
    syncInspect: jest
      .fn<Promise<SyncPathInspection>, [string, SyncInspectRequest]>()
      .mockRejectedValue(new Error('VM unavailable')),
    syncStatus: jest
      .fn<Promise<FolderSyncStatus>, [string, string, string?, SyncStatusOptions?]>()
      .mockRejectedValue(new Error('VM unavailable')),
  };

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'devchain-project-suggestions-'));
    execFileSync('git', ['init', '-q', root]);
    mkdirSync(join(root, 'logs'));
    writeFileSync(join(root, '.gitignore'), 'logs/\n');
    writeFileSync(join(root, 'logs/file'), 'runtime');
    foreignPaths.add(join(root, 'logs/file'));
    files = new FakeFileSyncService();
    files.codeRoots.set(projectId, root);
    files.codeRoots.set(otherBinding.projectId, root);
    const module = await Test.createTestingModule({
      controllers: [ProjectFileSyncController, FileSyncController, RemotesController],
      providers: [
        RemoteFileSyncService,
        FolderPairs,
        { provide: GitOwnerStore, useValue: { get: () => 'vm' } },
        {
          provide: FileSyncAutoFixStore,
          useValue: {
            get: () => autoSettings,
            setEnabled: (_id: string, enabled: boolean) => {
              autoSettings.enabled = enabled;
              return autoSettings;
            },
            record,
          },
        },
        { provide: RemotesService, useValue: {} },
        RemoteRoutineScheduler,
        RemoteLiveSyncService,
        HomeGitRecoveryService,
        { provide: FILE_SYNC_PATHS, useValue: { syncthingHome: () => join(root, 'syncthing') } },
        { provide: GIT_SHIM_HOME, useValue: join(root, 'git-shim') },
        { provide: HomeGitWriteStore, useValue: {} },
        FileSyncSuggestionsService,
        ManagedExclusionsCheckService,
        { provide: ManagedExclusionsRemovalStore, useValue: {} },
        {
          provide: DockerPlanSourceService,
          useValue: { connect: connectDocker },
        },
        { provide: DockerImportInventoryStore, useValue: { get: () => null } },
        FileSyncFailuresService,
        FileSyncPatternPreviewService,
        SyncPathInspector,
        {
          provide: SYNC_PATH_FILESYSTEM,
          useValue: {
            ...fs,
            lstat: async (path: string) =>
              Object.assign(await fs.lstat(path), { uid: foreignPaths.has(path) ? 0 : 1000 }),
          },
        },
        { provide: ProcessExecutor, useValue: new ChildProcessExecutor() },
        {
          provide: STORAGE_SERVICE,
          useValue: {
            getProject: async () => ({ id: projectId, rootPath: root }),
            getRemote: async () => ({ name: 'lab-vm' }),
            listRemoteProjectBindings: async () => bindings,
            listRemoteOperations: async () => operations,
          },
        },
        { provide: FileSyncService, useValue: files },
        {
          provide: RemoteBindingsService,
          useValue: {
            list: async () => [],
            get: async () => (binding.state === 'local' ? null : binding),
          },
        },
        {
          provide: REMOTE_HEALTH_PORT,
          useValue: {
            getState: () => ({ online: true, versionMatches: true }),
            registerPollListener: () => () => undefined,
          },
        },
        { provide: RemoteHostClient, useValue: host },
        { provide: ProjectReplicaApplier, useValue: {} },
        { provide: ProjectReplicaBuilder, useValue: {} },
        { provide: FileSyncManagedExclusionsStore, useValue: { get: managedPatterns } },
        { provide: GitService, useValue: {} },
        { provide: HomeGitGuardService, useValue: {} },
      ],
    }).compile();
    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('serves stored Docker exclusions offline and evaluates them for a selected remote', async () => {
    const url = `/api/projects/${projectId}/file-sync/managed-exclusions`;
    managedPatterns.mockReturnValueOnce(['/logs']).mockReturnValueOnce(['/logs']);
    const stored = await app.inject({ method: 'GET', url });
    expect(stored.statusCode).toBe(200);
    expect(stored.json()).toEqual({
      exclusions: [
        {
          pattern: '/logs',
          containers: [],
          status: 'stays',
          reason: { kind: 'unchecked', cause: 'not-connected' },
        },
      ],
    });
    expect(connectDocker).not.toHaveBeenCalled();
    listContainers.mockResolvedValueOnce([
      { Names: ['/logger'], Mounts: [{ Type: 'bind', Source: join(root, 'logs') }] },
    ]);
    const checked = await app.inject({ method: 'GET', url: url + '?remoteId=' + remoteId });
    expect(checked.statusCode).toBe(200);
    expect(checked.json()).toEqual({
      exclusions: [
        {
          pattern: '/logs',
          containers: [],
          status: 'stays',
          reason: { kind: 'docker', side: 'home', name: 'logger' },
        },
      ],
    });
    expect((await app.inject({ method: 'GET', url: url + '?remoteId=bad' })).statusCode).toBe(400);
  });

  it('refuses ignore saves during a persisted force_sync hold before storing the desired list', async () => {
    const before = files.getIgnores(projectId);
    operations = [{ kind: 'force_sync', state: 'failed' } as RemoteOperation];
    try {
      const result = await app.inject({
        method: 'PUT',
        url: `/api/projects/${projectId}/file-sync/ignores`,
        payload: { revision: await readRevision(), ignores: ['/blocked'] },
      });
      expect(result.statusCode).toBe(409);
      expect(result.json().message).toBe(
        'Force sync is running for this project. Save the list after it finishes.',
      );
      expect(files.getIgnores(projectId)).toEqual(before);
    } finally {
      operations = [];
    }
  });

  it('rechecks the hold inside the live-sync queue before an earlier save changes ignores', async () => {
    const live = app.get(RemoteLiveSyncService);
    const before = files.getIgnores(projectId);
    const exclusive = jest.spyOn(live, 'runExclusive').mockImplementationOnce(async (_, work) => {
      operations = [{ kind: 'force_sync', state: 'running' } as RemoteOperation];
      return work(() => true);
    });
    try {
      const result = await app.inject({
        method: 'PUT',
        url: `/api/projects/${projectId}/file-sync/ignores`,
        payload: { revision: await readRevision(), ignores: ['/queued'] },
      });
      expect(result.statusCode).toBe(409);
      expect(files.getIgnores(projectId)).toEqual(before);
    } finally {
      operations = [];
      exclusive.mockRestore();
    }
  });

  it('exposes the active file sync warning classification through bindings', async () => {
    const service = app.get(RemoteFileSyncService);
    const warning = jest
      .spyOn(service, 'warning')
      .mockReturnValue('File sync could not finish updating this project.');
    const problem = jest.spyOn(service, 'problem').mockReturnValue('setup');
    binding.state = 'remote';
    try {
      const response = await app.inject({ method: 'GET', url: '/api/remotes/bindings' });
      expect(response.statusCode).toBe(200);
      expect(response.json().items[0]).toMatchObject({
        fileSyncWarning: 'File sync could not finish updating this project.',
        fileSyncProblem: 'setup',
      });
      binding.state = 'local';
      const local = await app.inject({ method: 'GET', url: '/api/remotes/bindings' });
      expect(local.json().items[0]).not.toHaveProperty('fileSyncProblem');
    } finally {
      binding.state = 'local';
      warning.mockRestore();
      problem.mockRestore();
    }
  });

  it('serves routing while a VM status is pending and refreshes its recovery warning on later polls', async () => {
    const time = '2026-11-21T12:00:00.000Z';
    const status: GitCoordinatorStatus = {
      owner: 'vm',
      generation: 1,
      homeName: 'pc',
      homeWrites: {},
      vmHolds: {},
      transition: null,
      checkpoint: null,
      forcedReclaim: { at: Date.parse(time), fromGeneration: 0, homeName: 'pc' },
      worktreeBranches: [],
    };
    const backup = join(root, 'backups', 'git', projectId, 'reclaim');
    const ref = 'refs/heads/devchain-recovered/pc-reclaim/feature';
    const marker = {
      projectId,
      remoteId,
      pcName: 'pc',
      createdAt: Date.parse(time),
      refs: [ref],
    };
    await fs.mkdir(backup, { recursive: true });
    const gitRoot = join(backup, 'worktree');
    execFileSync('git', ['init', '-q', gitRoot]);
    const publishMarker = async (state: 'pending' | 'recovered') => {
      const filename = join(backup, 'recovery.json');
      await fs.writeFile(filename + '.next', JSON.stringify({ ...marker, state }));
      await fs.rename(filename + '.next', filename);
    };
    await publishMarker('pending');
    execFileSync('git', [
      '-C',
      gitRoot,
      '-c',
      'user.name=DevChain Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '--allow-empty',
      '-qm',
      'Recovery test',
    ]);
    execFileSync('git', ['-C', gitRoot, 'update-ref', ref, 'HEAD']);

    let releaseStatus!: () => void;
    const withheld = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    host.gitCoordinatorStatus.mockImplementation(async () => {
      await withheld;
      return status;
    });
    const readBindings = async () => {
      const response = await app.inject({ method: 'GET', url: '/api/remotes/bindings' });
      expect(response.statusCode).toBe(200);
      return response.json<{ items: (typeof binding & { gitRecoveryWarning?: string })[] }>().items;
    };
    const warningFor = async () => (await readBindings())[0].gitRecoveryWarning;
    files.codeRoots.set(projectId, gitRoot);
    binding.state = 'remote';
    bindings = [binding, otherBinding];
    try {
      const first = await readBindings();
      await waitForValue(async () => host.gitCoordinatorStatus.mock.calls.length > 0, 2000);
      const whilePending = await readBindings();
      expect(first).toEqual([binding, otherBinding]);
      expect(whilePending).toEqual(first);
      expect(host.gitCoordinatorStatus).toHaveBeenCalledTimes(1);
      releaseStatus();
      const prefix = `The VM 'lab-vm' took Git back at ${time}`;
      const pending = `${prefix} because this PC was away. Recovery of this PC's Git work is pending.`;
      await waitForValue(async () => (await warningFor()) === pending, 2000);

      await publishMarker('recovered');
      const recovered = `${prefix}. This PC's work is in: ${ref}. Merge or delete these branches.`;
      await waitForValue(async () => (await warningFor()) === recovered, 2000);
      execFileSync('git', ['-C', gitRoot, 'update-ref', '-d', ref]);
      await waitForValue(async () => (await warningFor()) === undefined, 2000);
    } finally {
      releaseStatus();
      binding.state = 'local';
      bindings = [binding];
      await readBindings();
      host.gitCoordinatorStatus.mockReset();
      files.codeRoots.set(projectId, root);
    }
  });

  it('stores an unbound project through the new PUT and keeps the GET readable', async () => {
    const save = await app.inject({
      method: 'PUT',
      url: `/api/projects/${projectId}/file-sync/ignores`,
      payload: { revision: await readRevision(), ignores: ['/runtime'] },
    });
    expect(save.statusCode).toBe(200);
    expect(save.json()).toEqual({
      ignores: ['/runtime'],
      revision: files.getIgnoresRevision(projectId),
      applied: false,
      message: 'Saved. The list applies at the next Connect.',
    });
    const read = await app.inject({
      method: 'GET',
      url: `/api/file-sync/projects/${projectId}/ignores`,
    });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual({
      ignores: ['/runtime'],
      revision: files.getIgnoresRevision(projectId),
    });
  });

  it('reads the default-on preference and changes it separately from the ignore list', async () => {
    const url = `/api/projects/${projectId}/file-sync/auto-fix`;
    expect((await app.inject({ method: 'GET', url })).json()).toEqual({
      enabled: true,
      actions: [],
    });
    const revision = files.getIgnoresRevision(projectId);
    const disabled = await app.inject({ method: 'PUT', url, payload: { enabled: false } });
    expect(disabled.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url })).json()).toEqual({
      enabled: false,
      actions: [],
    });
    expect(files.getIgnoresRevision(projectId)).toBe(revision);
    expect(
      (await app.inject({ method: 'PUT', url, payload: { enabled: 'false' } })).statusCode,
    ).toBe(400);
  });

  it('refuses an invalid body before changing the desired list', async () => {
    files.setIgnores(projectId, ['/keep']);
    const result = await app.inject({
      method: 'PUT',
      url: `/api/projects/${projectId}/file-sync/ignores`,
      payload: {
        revision: files.getIgnoresRevision(projectId),
        ignores: ['/changed'],
        type: 'sendonly',
      },
    });
    expect(result.statusCode).toBe(400);
    expect(files.getIgnores(projectId)).toEqual(['/keep']);
  });

  it('rejects a stale open draft after an automatic list write and rereads both GET routes', async () => {
    const first = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/file-sync/ignores`,
    });
    const snapshot = first.json<{ ignores: string[]; revision: number }>();
    files.setIgnores(projectId, [...snapshot.ignores, '/automatic']);
    const stale = await app.inject({
      method: 'PUT',
      url: `/api/projects/${projectId}/file-sync/ignores`,
      payload: { ignores: ['/old-draft'], revision: snapshot.revision },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ message: 'The file list changed. Review it again.' });
    for (const url of [
      `/api/projects/${projectId}/file-sync/ignores`,
      `/api/file-sync/projects/${projectId}/ignores`,
    ]) {
      const read = await app.inject({ method: 'GET', url });
      expect(read.json()).toEqual({
        ignores: [...snapshot.ignores, '/automatic'],
        revision: snapshot.revision + 1,
      });
    }
  });

  it('returns home suggestions when the VM is unavailable without changing the desired list', async () => {
    files.setIgnores(projectId, []);
    const result = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/file-sync/suggestions`,
      payload: { remoteId },
    });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({
      ownerSide: 'home',
      vm: 'unavailable',
      overLimit: false,
      groups: [{ path: 'logs', selected: true, pattern: '(?d)logs', patterns: ['(?d)logs'] }],
    });
    expect(host.syncInspect).toHaveBeenCalledWith(remoteId, {
      path: root,
      scan: true,
      paths: ['logs'],
    });
    expect(files.getIgnores(projectId)).toEqual([]);
    const bad = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/file-sync/suggestions`,
      payload: { remoteId, scan: true },
    });
    expect(bad.statusCode).toBe(400);
  });

  it('scans the VM once, protects its staged files and inspects its new candidates at home', async () => {
    const vmRoot = mkdtempSync(join(tmpdir(), 'devchain-vm-suggestions-'));
    try {
      execFileSync('git', ['init', '-q', vmRoot]);
      mkdirSync(join(vmRoot, 'logs'));
      mkdirSync(join(vmRoot, 'clockwork'));
      writeFileSync(join(vmRoot, '.gitignore'), 'logs/\nclockwork/\n');
      writeFileSync(join(vmRoot, 'logs/keep'), 'staged only on VM');
      writeFileSync(join(vmRoot, 'clockwork/file'), 'runtime');
      foreignPaths.add(join(vmRoot, 'clockwork/file'));
      execFileSync('git', ['-C', vmRoot, 'add', '-f', 'logs/keep']);
      const inspector = app.get(SyncPathInspector);
      host.syncInspect
        .mockClear()
        .mockImplementation((_remote, request) =>
          inspector.inspect(vmRoot, request.scan, request.paths, request.patterns),
        );
      const result = await app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/file-sync/suggestions`,
        payload: { remoteId },
      });
      expect(result.statusCode).toBe(200);
      expect(result.json().groups).toEqual([
        expect.objectContaining({
          path: 'logs',
          selected: true,
          patterns: ['!/logs/keep', '(?d)logs'],
        }),
        expect.objectContaining({
          path: 'clockwork',
          side: 'vm',
          selected: false,
          home: expect.objectContaining({ kind: 'missing' }),
          patterns: [],
        }),
      ]);
      expect(host.syncInspect).toHaveBeenCalledTimes(2);
      expect(host.syncInspect).toHaveBeenCalledWith(remoteId, {
        path: root,
        scan: true,
        paths: ['logs'],
      });
    } finally {
      host.syncInspect.mockReset().mockRejectedValue(new Error('VM unavailable'));
      rmSync(vmRoot, { recursive: true, force: true });
    }
  });

  it('lists connected failed files with facts and reports an unreadable VM without failing the route', async () => {
    const url = `/api/projects/${projectId}/file-sync/failed`;
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(409);
    const vmRoot = mkdtempSync(join(tmpdir(), 'devchain-vm-failures-'));
    const codeId = `code:${projectId}`;
    try {
      binding.state = 'remote';
      await files.ensureFolder({
        projectId,
        kind: 'code',
        type: 'sendreceive',
        peerDeviceId: 'VM',
        ignores: [],
      });
      const baseline = await files.status(codeId);
      const homeStatus = jest.spyOn(files, 'status').mockResolvedValue({
        ...baseline,
        errors: 1,
        fileErrors: [{ path: 'logs/file', error: 'permission denied' }],
      });
      execFileSync('git', ['init', '-q', vmRoot]);
      mkdirSync(join(vmRoot, 'logs'));
      writeFileSync(join(vmRoot, '.gitignore'), 'logs/\n');
      writeFileSync(join(vmRoot, 'logs/file'), 'VM staged');
      writeFileSync(join(vmRoot, 'logs/runtime'), 'runtime');
      execFileSync('git', ['-C', vmRoot, 'add', '-f', 'logs/file']);
      host.syncStatus.mockResolvedValueOnce({
        ...baseline,
        errors: 2,
        fileErrors: [
          { path: 'logs/file', error: 'chmod: operation not permitted' },
          { path: 'logs/runtime', error: 'permission denied' },
        ],
      });
      host.syncInspect.mockImplementation((_remote, request) =>
        app.get(SyncPathInspector).inspect(vmRoot, request.scan, request.paths, request.patterns),
      );
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        forceSync: {
          offered: false,
          reason: expect.any(String),
          pending: { fromVm: 0, fromHome: null },
        },
        ownerSide: 'vm',
        home: { entries: [{ path: 'logs/file', git: { state: 'repo', tracked: false } }] },
        vm: {
          entries: [
            { path: 'logs/file', git: { state: 'repo', tracked: true } },
            { path: 'logs/runtime', git: { ignored: true } },
          ],
        },
        groups: [
          {
            path: 'logs/file',
            patterns: [],
            chown: { vm: expect.stringContaining(`${vmRoot}/logs/file`) },
          },
          { path: 'logs/runtime', selected: true, patterns: ['(?d)/logs/runtime'] },
        ],
      });
      host.syncInspect.mockRejectedValue(new Error('VM unavailable'));
      const unavailable = await app.inject({ method: 'GET', url });
      expect(unavailable.statusCode).toBe(200);
      expect(unavailable.json()).toMatchObject({
        home: { entries: [{ path: 'logs/file', owner: { uid: expect.any(Number) } }] },
        vm: { entries: [], readError: "DevChain could not read the VM's errors." },
        groups: [{ path: 'logs/file', gitUnchecked: true, patterns: [] }],
      });
      homeStatus.mockRestore();
    } finally {
      binding.state = 'local';
      rmSync(vmRoot, { recursive: true, force: true });
    }
  });
});
