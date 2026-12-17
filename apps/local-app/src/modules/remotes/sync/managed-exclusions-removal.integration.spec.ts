import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getEnvConfig } from '../../../common/config/env.config';
import { SyncPathInspector } from '../../file-sync/sync-path-inspector';
import type { SyncInspectRequest } from '../../file-sync/sync-path-inspection.dto';
import { RemoteLiveSyncService } from './remote-live-sync.service';
import {
  RemoteRoutineScheduler,
  RoutineCapacityBusy,
  type VmRead,
} from './remote-routine-scheduler.service';
import { Test } from '@nestjs/testing';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { FileSyncAutoFixStore } from '../../file-sync/file-sync-auto-fix.store';
import { FileSyncIgnoresStore } from '../../file-sync/file-sync-ignores.store';
import { FileSyncManagedExclusionsStore } from '../../file-sync/file-sync-managed-exclusions.store';
import { FileSyncService } from '../../file-sync/file-sync.service';
import { HomeGitGuardService } from '../../file-sync/home-git-guard.service';
import { FakeFileSyncService } from '../../file-sync/testing/fake-file-sync.service';
import { GitService } from '../../git/services/git.service';
import { DB_CONNECTION } from '../../storage/db/db.provider';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { GitOwnerStore } from '../git-owner.store';
import {
  connectExclusions,
  DockerImportInventoryStore,
  type DockerImportInventory,
} from '../operations/docker-import-inventory.store';
import { RemoteHostClient } from '../operations/remote-host.client';
import { REMOTE_HEALTH_PORT } from '../ports/remote-health.port';
import { RemoteBindingsService } from '../services/remote-bindings.service';
import { FileSyncFailuresService } from './file-sync-failures.service';
import { FileSyncSuggestionsService } from './file-sync-suggestions.service';
import { ManagedExclusionsCheckService } from './managed-exclusions-check.service';
import { ManagedExclusionsRemovalStore } from './managed-exclusions-removal.store';
import type { ManagedExclusionRow } from './remote-file-sync.dto';
import { RemoteFileSyncService } from './remote-file-sync.service';
import { FolderPairs } from './folder-pair';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { resolve, promise };
}

const root = '/checkout';
const project = 'p';
const remote = 'vm';
const code = 'code:p';
const patterns = ['/tmp', '/tmp/db', '/tmp-other'];
const userPatterns = ['!/tmp/cache', '/user'];
const passed: ManagedExclusionRow[] = [{ pattern: '/tmp', status: 'will-remove', containers: [] }];
const importedAt = '2026-10-10T00:00:00.000Z';
const records: DockerImportInventory = {
  importedAt,
  items: [
    {
      name: 'db',
      imageId: 'image',
      sizeBytes: null,
      volumes: [],
      bindPaths: ['/tmp', '/tmp/db'],
      dataRepresentations: [
        { volumes: [], bindPaths: [root + '/tmp/files'] },
        { volumes: ['vol'], bindPaths: [root + '/tmp'] },
      ],
    },
  ],
  groups: [
    { volumes: [], bindPaths: [root + '/tmp/db'], homeDiscardedAt: importedAt },
    { volumes: ['vol'], bindPaths: [root + '/tmp'], vmDiscardedAt: importedAt },
    { volumes: [], bindPaths: [root + '/tmp-other'], vmDiscardedAt: importedAt },
  ],
};

function denyAt(n: number): VmRead {
  return async (request) => {
    if (--n === 0) throw new RoutineCapacityBusy();
    return request();
  };
}

describe('live sync Docker exclusion removal', () => {
  let database: ReturnType<typeof createTestDatabase>;
  let managed: FileSyncManagedExclusionsStore;
  let inventory: DockerImportInventoryStore;
  let history: FileSyncAutoFixStore;
  let user: FileSyncIgnoresStore;
  let home: FakeFileSyncService;
  let vm: FakeFileSyncService;
  let service: RemoteFileSyncService;
  let active: boolean;
  let held: boolean;
  const binding = { state: 'remote', remoteId: remote };
  const getBinding = jest.fn(async () => ({ ...binding }));
  const evaluate = jest.fn<
    ReturnType<ManagedExclusionsCheckService['evaluate']>,
    Parameters<ManagedExclusionsCheckService['evaluate']>
  >();
  const status = jest.fn(async () => ({
    owner: 'vm' as 'vm' | 'home',
    generation: 0,
    vmHolds: {},
    homeWrites: {},
    transition: null,
    checkpoint: null,
    worktreeBranches: [],
  }));
  const install = jest.fn();
  const pushes: string[] = [];
  const signal = new AbortController().signal;
  const tick = () => service.tick(project, remote, () => active, signal);
  const changeCount = () => database.sqlite.prepare('SELECT total_changes() AS count').get();

  beforeEach(async () => {
    database = createTestDatabase();
    home = new FakeFileSyncService();
    vm = new FakeFileSyncService();
    user = new FileSyncIgnoresStore(database.db);
    user.set(project, userPatterns);
    Object.assign(home, {
      getIgnores: user.get.bind(user),
      getIgnoresRevision: user.revision.bind(user),
      setIgnores: user.set.bind(user),
    });
    home.codeRoots.set(project, root);
    home.folders.set(code, {
      type: 'receiveonly',
      ignores: [],
      paused: false,
      peerDeviceId: vm.deviceId,
    });
    vm.folders.set(code, {
      type: 'sendonly',
      ignores: [],
      paused: false,
      peerDeviceId: home.deviceId,
    });
    const update = home.updateFolder.bind(home);
    jest.spyOn(home, 'updateFolder').mockImplementation(async (id, patch) => {
      if (patch.ignores) pushes.push('home');
      return update(id, patch);
    });
    active = true;
    held = false;
    Object.assign(binding, { state: 'remote', remoteId: remote });
    evaluate.mockReset().mockResolvedValue(passed);
    const module = await Test.createTestingModule({
      providers: [
        RemoteFileSyncService,
        FolderPairs,
        ManagedExclusionsRemovalStore,
        FileSyncAutoFixStore,
        FileSyncManagedExclusionsStore,
        DockerImportInventoryStore,
        { provide: DB_CONNECTION, useValue: database.db },
        { provide: FileSyncService, useValue: home },
        {
          provide: RemoteHostClient,
          useValue: {
            gitCoordinatorStatus: status,
            syncFolderExists: async (_remote: string, id: string) => vm.folders.has(id),
            syncFolderType: (
              _remote: string,
              id: string,
              patch: Parameters<typeof vm.updateFolder>[1],
            ) => {
              if (patch.ignores) pushes.push('vm');
              return vm.updateFolder(id, patch);
            },
            syncDevice: async () => vm.device(),
            syncPeer: async () => undefined,
            syncFolders: (_remote: string, request: Parameters<typeof vm.ensureFolder>[0]) =>
              vm.ensureFolder(request),
            syncScan: (_remote: string, id: string) => vm.rescan(id),
            syncStatus: (_remote: string, id: string, peer?: string) => vm.status(id, peer),
            syncFolderConfiguration: (_remote: string, id: string) => vm.folderConfiguration(id),
          },
        },
        { provide: RemoteBindingsService, useValue: { get: getBinding } },
        {
          provide: REMOTE_HEALTH_PORT,
          useValue: { getState: () => ({ online: true, versionMatches: true }) },
        },
        {
          provide: STORAGE_SERVICE,
          useValue: {
            getProject: async () => ({ rootPath: await home.folderPath(project) }),
            listRemoteOperations: async () =>
              held ? [{ kind: 'force_sync', state: 'running' }] : [],
          },
        },
        GitOwnerStore,
        { provide: ManagedExclusionsCheckService, useValue: { evaluate } },
        { provide: FileSyncSuggestionsService, useValue: {} },
        { provide: FileSyncFailuresService, useValue: {} },
        { provide: GitService, useValue: {} },
        { provide: HomeGitGuardService, useValue: { install } },
      ],
    }).compile();
    service = module.get(RemoteFileSyncService);
    managed = module.get(FileSyncManagedExclusionsStore);
    inventory = module.get(DockerImportInventoryStore);
    history = module.get(FileSyncAutoFixStore);
    history.setEnabled(project, false);
    managed.set(project, patterns);
    inventory.set(project, remote, records);
    inventory.set(project, 'other', records);
    await service.tick(project, remote, () => active);
    expect(evaluate).not.toHaveBeenCalled();
    expect(home.folders.get(code)?.type).toBe('sendreceive');
    expect(vm.folders.get(code)?.type).toBe('sendreceive');
    pushes.length = 0;
  });
  afterEach(() => {
    jest.restoreAllMocks();
    database.sqlite.close();
  });

  describe('current Docker facts after losing final admission', () => {
    let directory: string;
    let checkout: string;
    let peerRoot: string;
    let saved: DockerImportInventory;
    const pattern = '/data/db';
    const list = jest.fn();
    const dockerScan = jest.fn();
    // Compose accepts JSON as YAML. Simulate only its normalized config output at the CLI boundary.
    const compose = jest.fn(async (path: string) => {
      const file = join(path, 'compose.yaml');
      return existsSync(file) ? JSON.parse(await readFile(file, 'utf8')) : null;
    });
    let inspector: SyncPathInspector;
    const vmInspect = jest.fn(async (_id: string, request: SyncInspectRequest, stop: AbortSignal) =>
      inspector.inspect(peerRoot, false, request.paths, undefined, undefined, {
        signal: stop,
        requestedTreesOnly: true,
      }),
    );
    let checks: ManagedExclusionsCheckService;
    const denied = async () => {
      const read = denyAt(2);
      await expect(
        service.tick(project, remote, () => active, signal, read),
      ).rejects.toBeInstanceOf(RoutineCapacityBusy);
    };
    const protectedState = async () => {
      expect(managed.get(project)).toEqual([pattern]);
      expect(inventory.get(project, remote)).toEqual(saved);
      expect(inventory.get(project, 'other')).toEqual(records);
      expect(history.get(project).actions).toEqual([]);
      expect(service.getIgnores(project)).toEqual({ ignores: userPatterns, revision: 1 });
      for (const side of [vm, home])
        expect((await side.installedIgnores(code)).ignore).toEqual([
          '/.git',
          pattern,
          ...userPatterns,
        ]);
      expect(pushes).toEqual([]);
    };
    beforeEach(async () => {
      directory = await mkdtemp(join(tmpdir(), 'docker-removal-'));
      checkout = join(directory, 'home');
      peerRoot = join(directory, 'vm');
      for (const dir of [checkout, peerRoot])
        await mkdir(join(dir, 'data/db'), { recursive: true });
      home.codeRoots.set(project, checkout);
      managed.set(project, [pattern]);
      const nested = join(checkout, 'data/db/nested');
      saved = {
        importedAt,
        items: [
          {
            ...records.items[0],
            bindPaths: [pattern],
            dataRepresentations: [{ volumes: [], bindPaths: [nested] }],
          },
        ],
        groups: [{ volumes: [], bindPaths: [nested], homeDiscardedAt: importedAt }],
      };
      inventory.set(project, remote, saved);
      for (const side of [vm, home])
        side.folders.get(code)!.ignores = ['/.git', pattern, ...userPatterns];
      list.mockReset().mockResolvedValue([]);
      dockerScan.mockReset().mockResolvedValue({ containers: [] });
      compose.mockClear();
      vmInspect.mockClear();
      inspector = new SyncPathInspector({} as never);
      jest.spyOn(inspector, 'inspect');
      checks = new ManagedExclusionsCheckService(
        managed,
        inventory,
        { getProject: async () => ({ rootPath: checkout }) } as never,
        { getState: () => ({ online: true, versionMatches: true }) } as never,
        { connect: async () => ({ json: list }), compose } as never,
        { dockerScan, syncInspect: vmInspect } as never,
        inspector,
        home as never,
      );
      evaluate.mockImplementation(checks.evaluate.bind(checks));
    });
    afterEach(async () => {
      await rm(directory, { recursive: true, force: true });
    });

    function liveFixture() {
      const scheduler = new RemoteRoutineScheduler();
      const changes = jest.fn(async () => null);
      const live = new RemoteLiveSyncService(
        {
          getState: () => ({ online: true, versionMatches: true }),
          registerPollListener: () => () => undefined,
        } as never,
        { get: async () => ({ ...binding, syncError: null }) } as never,
        { changes } as never,
        {} as never,
        {} as never,
        service,
        scheduler,
      );
      return { live, changes, scheduler };
    }

    it.each([
      { shared: false, bind: true },
      { shared: true, bind: true },
      { shared: false, bind: false },
    ])(
      'rechecks after 40 seconds of full sync capacity (Git share: $shared, new Compose bind: $bind)',
      async ({ shared, bind }) => {
        jest.useFakeTimers();
        if (shared) home.folders.set('git:p', { ...home.folders.get(code)!, type: 'receiveonly' });
        const interval = getEnvConfig().REMOTES_SYNC_INTERVAL_MS;
        const { live, changes, scheduler } = liveFixture();
        const inspected = deferred(),
          finish = deferred(),
          peers = deferred();
        let busy = 0,
          peak = 0,
          ownership = 0;
        evaluate.mockImplementationOnce(async (...args) => {
          const answer = await checks.evaluate(...args);
          inspected.resolve();
          await finish.promise;
          return answer;
        });
        try {
          live.start(project, remote);
          await jest.advanceTimersByTimeAsync(interval);
          await inspected.promise;
          const controller = new AbortController();
          for (let i = 0; i < 3; i++)
            scheduler.track(
              { projectId: 'peer-' + i, remoteId: remote, signal: controller.signal },
              1000,
              async ({ read }) =>
                read(async () => {
                  busy++;
                  await peers.promise;
                  busy--;
                }),
            );
          scheduler.registerOwnership(1000, async ({ read }) =>
            read(async () => {
              ownership++;
              peak = Math.max(peak, busy + 1);
            }),
          );
          await jest.advanceTimersByTimeAsync(2000);
          expect(busy).toBe(3);
          expect(peak).toBe(4);
          finish.resolve();
          await jest.advanceTimersByTimeAsync(1);
          await live.runExclusive(project, async () => undefined);
          await protectedState();
          if (bind)
            await writeFile(
              join(checkout, 'compose.yaml'),
              JSON.stringify({
                services: {
                  db: {
                    image: 'postgres',
                    profiles: ['data'],
                    volumes: [
                      { type: 'bind', source: './data/db', target: '/var/lib/postgresql/data' },
                    ],
                  },
                },
              }),
            );
          const previous = ownership;
          await jest.advanceTimersByTimeAsync(40000);
          expect(ownership).toBeGreaterThan(previous);
          expect(list).toHaveBeenCalledTimes(1);
          expect(dockerScan).toHaveBeenCalledTimes(1);
          expect(compose).toHaveBeenCalledTimes(1);
          expect(inspector.inspect).toHaveBeenCalledTimes(2);
          if (shared) {
            await live.pullNow(project);
            expect(changes).toHaveBeenCalledTimes(1);
          }
          expect(evaluate).toHaveBeenCalledTimes(1);
          await protectedState();
          controller.abort();
          peers.resolve();
          await jest.advanceTimersByTimeAsync(interval + 2);
          await live.runExclusive(project, async () => undefined);
          expect(evaluate).toHaveBeenCalledTimes(2);
          expect(changes).toHaveBeenCalled();
          if (!bind) {
            expect(vmInspect).toHaveBeenCalledTimes(2);
            expect(managed.get(project)).toEqual([]);
            expect(history.get(project).actions).toHaveLength(1);
            expect(pushes).toEqual(['vm', 'home']);
            return;
          }
          await protectedState();
          await expect(evaluate.mock.results[1].value).resolves.toMatchObject([
            { pattern, status: 'stays', reason: { kind: 'docker', side: 'compose', name: 'db' } },
          ]);
          expect(compose).toHaveBeenLastCalledWith(
            checkout,
            expect.objectContaining({ allProfiles: true, strict: true }),
          );
          expect(vmInspect).toHaveBeenCalledTimes(1);
        } finally {
          finish.resolve();
          peers.resolve();
          await live.onApplicationShutdown();
          scheduler.onApplicationShutdown();
          jest.useRealTimers();
        }
      },
    );

    it.each([
      'home bind',
      'VM bind',
      'VM inspection failure',
      'incomplete',
      'foreign owner',
      'Docker unavailable',
    ] as const)('retains protection until next start after %s', async (reason) => {
      await denied();
      if (reason === 'home bind')
        list.mockResolvedValue([
          { Id: 'a', Names: ['/db'], Mounts: [{ Type: 'bind', Source: checkout + pattern }] },
        ]);
      if (reason === 'VM bind')
        dockerScan.mockResolvedValue({
          containers: [{ name: 'db', mounts: [{ type: 'bind', source: checkout + pattern }] }],
        });
      if (reason === 'Docker unavailable') dockerScan.mockRejectedValue(new Error('offline'));
      if (reason === 'VM inspection failure')
        vmInspect.mockRejectedValueOnce(new Error('unavailable'));
      if (reason === 'incomplete' || reason === 'foreign owner') {
        const result = await inspector.inspect(peerRoot, false, ['data/db'], undefined, undefined, {
          requestedTreesOnly: true,
        });
        const entry = result.entries.find((item) => item.path === 'data/db')!;
        if (reason === 'incomplete') entry.incomplete = true;
        else entry.foreignOwners = [{ uid: 998, name: 'db' }];
        vmInspect.mockResolvedValueOnce(result);
      }
      await tick();
      await tick();
      await protectedState();
      expect(evaluate).toHaveBeenCalledTimes(2);
    });
    it('paces repeated denials by routine turns and removes only once when capacity returns', async () => {
      jest.useFakeTimers();
      try {
        for (let turn = 0; turn < 3; turn++) {
          await denied();
          const read = jest.fn(async () => {
            throw new RoutineCapacityBusy();
          });
          for (let wake = 0; wake < 5; wake++) {
            await service.tick(project, remote, () => true, signal, read, turn * 1000);
            await jest.advanceTimersByTimeAsync(1);
          }
          expect(read).not.toHaveBeenCalled();
          await protectedState();
          expect(list).toHaveBeenCalledTimes(turn + 1);
          expect(dockerScan).toHaveBeenCalledTimes(turn + 1);
          expect(compose).toHaveBeenCalledTimes(turn + 1);
          expect(inspector.inspect).toHaveBeenCalledTimes(2 * (turn + 1));
          await jest.advanceTimersByTimeAsync(995);
        }
        await tick();
        await tick();
        expect(evaluate).toHaveBeenCalledTimes(4);
        expect(inspector.inspect).toHaveBeenCalledTimes(8);
        expect(managed.get(project)).toEqual([]);
        expect(inventory.get(project, remote)).toEqual({
          ...saved,
          items: [{ ...saved.items[0], bindPaths: [], dataRepresentations: [] }],
          groups: [],
        });
        expect(inventory.get(project, 'other')).toEqual(records);
        expect(history.get(project).actions).toEqual([
          { at: expect.any(String), kind: 'docker-exclusion-removed', patterns: [pattern] },
        ]);
        expect(pushes).toEqual(['vm', 'home']);
        for (const side of [vm, home])
          expect((await side.installedIgnores(code)).ignore).toEqual(['/.git', ...userPatterns]);
      } finally {
        jest.useRealTimers();
      }
    });

    it.each(['/data', '/data/db/nested'])(
      'retains a previously safe candidate when %s is now managed',
      async (related) => {
        await denied();
        managed.set(project, [pattern, related]);
        await tick();
        await tick();
        expect(managed.get(project)).toEqual([pattern, related]);
        expect(inventory.get(project, remote)).toEqual(saved);
        expect(history.get(project).actions).toHaveLength(0);
        expect(pushes).toEqual([]);
        expect(evaluate).toHaveBeenCalledTimes(2);
      },
    );

    it('discards a stopped inspection before a same-VM reattach', async () => {
      const entered = deferred(),
        finish = deferred();
      const { live, changes, scheduler } = liveFixture();
      evaluate.mockImplementationOnce(async (...args) => {
        const rows = await checks.evaluate(...args);
        entered.resolve();
        await finish.promise;
        return rows;
      });
      try {
        live.start(project, remote);
        const first = live.pullNow(project);
        await entered.promise;
        const stopped = live.stop(project);
        live.start(project, remote);
        finish.resolve();
        await Promise.all([stopped, first]);
        await protectedState();
        expect(changes).not.toHaveBeenCalled();
        await live.pullNow(project);
        expect(history.get(project).actions).toHaveLength(0);
        await live.pullNow(project);
        expect(evaluate).toHaveBeenCalledTimes(2);
        expect(history.get(project).actions).toHaveLength(1);
      } finally {
        finish.resolve();
        await live.onApplicationShutdown();
        scheduler.onApplicationShutdown();
      }
    });
  });
  it.each([false, true])(
    'revalidates Docker scan inputs after a deferred check (revision changed: %s)',
    async (changed) => {
      const read = denyAt(2);
      await expect(
        service.tick(project, remote, () => active, signal, read),
      ).rejects.toBeInstanceOf(RoutineCapacityBusy);
      expect(history.get(project).actions).toHaveLength(0);
      if (changed) {
        user.set(project, ['/new']);
        evaluate.mockResolvedValue([]);
      }
      await tick();
      expect(evaluate).toHaveBeenCalledTimes(2);
      expect(managed.get(project)).toEqual(changed ? patterns : ['/tmp-other']);
      expect(history.get(project).actions).toHaveLength(changed ? 0 : 1);
    },
  );

  it('clears only the passed subtrees, records the action and installs the committed list once', async () => {
    await tick();
    expect(managed.get(project)).toEqual(['/tmp-other']);
    const saved = inventory.get(project, remote);
    expect(saved).toEqual({
      importedAt,
      items: [
        {
          ...records.items[0],
          bindPaths: [],
          dataRepresentations: [{ volumes: ['vol'], bindPaths: [] }],
        },
      ],
      groups: [{ ...records.groups![1], bindPaths: [] }, records.groups![2]],
    });
    expect(connectExclusions({ managedExclusions: [], codePaths: [] }, saved, root)).toEqual([
      '/tmp-other',
    ]);
    expect(inventory.get(project, 'other')).toEqual(records);
    expect(history.get(project)).toEqual({
      enabled: false,
      actions: [
        { at: expect.any(String), kind: 'docker-exclusion-removed', patterns: ['/tmp', '/tmp/db'] },
      ],
    });
    expect(service.getIgnores(project)).toEqual({ ignores: userPatterns, revision: 1 });
    expect(pushes).toEqual(['vm', 'home']);
    for (const side of [home, vm])
      expect((await side.installedIgnores(code)).ignore).toEqual([
        '/.git',
        '/tmp-other',
        ...userPatterns,
      ]);
    await tick();
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(evaluate).toHaveBeenCalledWith(
      project,
      remote,
      signal,
      expect.objectContaining({ rootPath: root }),
    );
    expect(pushes).toEqual(['vm', 'home']);
  });

  it('leaves retained rows untouched until the next project state', async () => {
    evaluate.mockResolvedValue([
      {
        pattern: '/tmp',
        containers: [],
        status: 'stays',
        reason: { kind: 'unchecked', cause: 'offline' },
      },
    ]);
    const before = changeCount();
    await tick();
    await tick();
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(changeCount()).toEqual(before);
    expect(pushes).toEqual([]);
    service.forget(project);
    await tick();
    await tick();
    expect(evaluate).toHaveBeenCalledTimes(2);
  });

  it.each(['stopped', 'forgotten state', 'detaching', 'different remote', 'open hold'])(
    'aborts the write after evaluation for %s',
    async (reason) => {
      evaluate.mockImplementationOnce(async () => {
        getBinding.mockImplementationOnce(async () => {
          if (reason === 'stopped') active = false;
          if (reason === 'forgotten state') service.forget(project);
          if (reason === 'detaching') binding.state = 'detaching';
          if (reason === 'different remote') binding.remoteId = 'other';
          return { ...binding };
        });
        held = reason === 'open hold';
        return passed;
      });
      const before = changeCount();
      await tick();
      expect(evaluate).toHaveBeenCalledTimes(1);
      expect(changeCount()).toEqual(before);
      expect(pushes).toEqual([]);
      if (reason === 'open hold') {
        held = false;
        await tick();
        expect(evaluate).toHaveBeenCalledTimes(2);
        expect(pushes).toEqual(['vm', 'home']);
      } else if (reason !== 'forgotten state') {
        await tick();
        expect(evaluate).toHaveBeenCalledTimes(1);
        expect(changeCount()).toEqual(before);
        expect(pushes).toEqual([]);
      }
    },
  );

  it.each(['root', 'managed paths', 'revision', 'reclaim', 'generation', 'Git hold'])(
    'rejects a changed %s at the end of inspection',
    async (reason) => {
      const vmRecord = await status();
      home.folders.set('git:p', { ...home.folders.get(code)!, type: 'receiveonly' });
      if (reason === 'reclaim') status.mockResolvedValueOnce({ ...vmRecord, owner: 'home' });
      evaluate.mockImplementationOnce(async () => {
        if (reason === 'root') home.codeRoots.set(project, '/second');
        if (reason === 'revision') user.set(project, ['/new']);
        if (reason === 'managed paths') managed.set(project, [...patterns, '/tmp/new']);
        if (reason === 'generation') status.mockResolvedValueOnce({ ...vmRecord, generation: 1 });
        if (reason === 'Git hold')
          status.mockResolvedValueOnce({ ...vmRecord, vmHolds: { working: 1 } });
        return passed;
      });
      await tick();
      expect(pushes).toEqual([]);
      expect(history.get(project).actions).toEqual([]);
      expect(inventory.get(project, remote)).toEqual(records);
      expect(managed.get(project)).toContain('/tmp');
      home.codeRoots.set(project, root);
      evaluate.mockResolvedValue([]);
      await tick();
      expect(evaluate).toHaveBeenCalledTimes(2);
      expect(pushes).toEqual([]);
    },
  );

  it.each(['VM status', 'VM push', 'home push'])(
    'retries only the pending peer apply after %s failure without migrating paused folders',
    async (reason) => {
      service.forget(project);
      home.gitProjects.add(project);
      await tick();
      expect(service.upkeepState(project)?.done).toBe(true);
      install.mockClear();
      pushes.length = 0;
      for (const side of [home, vm]) {
        side.folders.get(code)!.paused = true;
        jest
          .spyOn(side, 'status')
          .mockResolvedValue({ ...(await side.status(code)), pullErrors: 1 });
      }
      if (reason === 'VM push')
        jest.spyOn(vm, 'updateFolder').mockRejectedValueOnce(new Error('offline'));
      if (reason === 'home push')
        jest.mocked(home.updateFolder).mockRejectedValueOnce(new Error('offline'));
      if (reason === 'VM status') {
        const read = denyAt(3);
        await expect(
          service.tick(project, remote, () => true, signal, read),
        ).rejects.toBeInstanceOf(RoutineCapacityBusy);
      } else await tick();
      expect(history.get(project).actions).toHaveLength(1);
      expect(home.folders.get(code)!.ignores).toContain('/tmp');
      await tick();
      expect(evaluate).toHaveBeenCalledTimes(1);
      expect(install).not.toHaveBeenCalled();
      expect(pushes).toEqual(reason === 'VM push' ? ['vm', 'vm', 'home'] : ['vm', 'home']);
      for (const side of [home, vm])
        expect(side.folders.get(code)).toMatchObject({
          paused: true,
          ignores: ['/.git', '/tmp-other', ...userPatterns],
        });
      expect(history.get(project).actions).toHaveLength(1);
      expect(service.upkeepState(project)?.done).toBe(true);
    },
  );

  it('leaves an inventory removed by VM reset absent at commit', async () => {
    evaluate.mockImplementationOnce(async () => {
      inventory.delete(project, remote);
      return passed;
    });
    await tick();
    expect(inventory.get(project, remote)).toBeNull();
    expect(managed.get(project)).toEqual(['/tmp-other']);
    expect(pushes).toEqual(['vm', 'home']);
  });

  // Real SQLite rollback and the public tick expose a consumed attempt that mocks miss.
  it('rolls back a failed removal and retries with fresh checks in the same state', async () => {
    database.sqlite.exec(`CREATE TRIGGER reject_action BEFORE INSERT ON settings
      WHEN NEW.key = 'fileSync.autoFix' BEGIN SELECT RAISE(ABORT, 'cannot record action'); END`);
    await tick();
    expect(managed.get(project)).toEqual(patterns);
    expect(inventory.get(project, remote)).toEqual(records);
    expect(history.get(project).actions).toEqual([]);
    expect(pushes).toEqual([]);

    database.sqlite.exec('DROP TRIGGER reject_action');
    evaluate.mockResolvedValue([{ pattern: '/tmp-other', status: 'will-remove', containers: [] }]);
    await tick();
    await tick();
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(managed.get(project)).toEqual(['/tmp', '/tmp/db']);
    expect(inventory.get(project, remote)).toEqual({
      ...records,
      groups: records.groups!.slice(0, 2),
    });
    expect(inventory.get(project, 'other')).toEqual(records);
    expect(history.get(project).actions).toEqual([
      { at: expect.any(String), kind: 'docker-exclusion-removed', patterns: ['/tmp-other'] },
    ]);
    expect(service.getIgnores(project)).toEqual({ ignores: userPatterns, revision: 1 });
    expect(pushes).toEqual(['vm', 'home']);
    for (const side of [home, vm])
      expect((await side.installedIgnores(code)).ignore).toEqual([
        '/.git',
        '/tmp',
        '/tmp/db',
        ...userPatterns,
      ]);
  });

  it('retries a failed peer apply from committed settings without another evaluation or action', async () => {
    jest.spyOn(vm, 'updateFolder').mockRejectedValueOnce(new Error('VM unavailable'));
    await tick();
    expect(managed.get(project)).toEqual(['/tmp-other']);
    expect(history.get(project).actions).toHaveLength(1);
    expect(pushes).toEqual(['vm']);
    await tick();
    await tick();
    expect(pushes).toEqual(['vm', 'vm', 'home']);
    for (const side of [home, vm])
      expect((await side.installedIgnores(code)).ignore).toEqual([
        '/.git',
        '/tmp-other',
        ...userPatterns,
      ]);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(history.get(project).actions).toHaveLength(1);
  });
});
