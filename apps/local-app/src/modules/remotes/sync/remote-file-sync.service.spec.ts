import type { ExclusionSuggestion } from '../../file-sync/sync-path-inspection.dto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError } from '../../../common/errors/error-types';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { GitOwnerStore } from '../git-owner.store';
import type { GitOwner } from '../git-owner.store';
import type { GitCoordinatorRecord } from '../git-coordinator/git-coordinator.dto';
import {
  DEFAULT_FILE_SYNC_IGNORES,
  TRANSIENT_SYNC_ERROR,
  type FolderSyncStatus,
} from '../../file-sync/file-sync.dto';
import { FileSyncUnavailableError } from '../../file-sync/file-sync.service';
import { FakeFileSyncService } from '../../file-sync/testing/fake-file-sync.service';
import { SyncthingRestError } from '../../file-sync/syncthing-rest.client';
import { FileSyncStatusService } from './file-sync-status.service';
import { RemoteFileSyncService, fileSyncFailureDiagnostic } from './remote-file-sync.service';
import type { RemoteOperation } from '../../storage/models/domain.models';
import type { ProjectFileSyncFailures } from './remote-file-sync.dto';
import { FolderPair } from './folder-pair';
import {
  RemoteRoutineScheduler,
  RoutineCapacityBusy,
  type VmRead,
} from './remote-routine-scheduler.service';
import { FakeFolderPairSide } from './testing/fake-folder-pair-side';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

const databases: ReturnType<typeof createTestDatabase>['sqlite'][] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

// The real cache exercises ownership decisions without starting Syncthing.
function setup({ vmGitShare = false } = {}) {
  const { db, sqlite } = createTestDatabase();
  databases.push(sqlite);
  const ownerCache = new GitOwnerStore(db);
  const vmRecord = (): GitCoordinatorRecord => ({
    owner: ownerCache.get('p'),
    generation: ownerCache.generation('p'),
    homeName: 'pc',
    homeWrites: {},
    checkpoint: null,
    vmHolds: {},
    transition: null,
  });
  const files = Object.assign(new FakeFileSyncService(), {
    folderPath: jest.fn(async () => '/checkout'),
  });
  const hostFiles = new FakeFileSyncService();
  const homeSide = new FakeFolderPairSide(files);
  const vmSide = new FakeFolderPairSide(hostFiles);
  const vmUpdate = jest.fn(vmSide.update.bind(vmSide));
  const vmStatus = jest.fn(vmSide.status.bind(vmSide));
  vmSide.update = vmUpdate;
  vmSide.status = vmStatus;
  files.gitProjects.add('p');
  const initial = {
    type: 'receiveonly' as const,
    paused: false,
    peerDeviceId: 'peer',
    ignores: [],
  };
  files.peers.add('peer');
  files.folders.set('code:p', initial);
  hostFiles.folders.set('code:p', { ...initial, type: 'sendonly' });
  if (vmGitShare) hostFiles.folders.set('git:p', { ...initial, type: 'sendonly' });
  const host = {
    syncFolderExists: jest.fn(async (_: string, id: string) => hostFiles.folders.has(id)),
    syncFolderIgnores: jest.fn((_: string, id: string) => hostFiles.installedIgnores(id)),
    installGitGuard: jest.fn(async () => ({ warning: null as string | null })),
    syncDevice: jest.fn(async () => hostFiles.device()),
    syncPeer: jest.fn(async () => undefined),
    syncFolders: jest.fn((_: string, request: Parameters<typeof files.ensureFolder>[0]) =>
      hostFiles.ensureFolder(request),
    ),
    // The VM record agrees with this PC's cache unless a test says otherwise.
    gitCoordinatorStatus: jest.fn(async () => ({
      ...vmRecord(),
      worktreeBranches: [] as string[],
    })),
  };
  const binding = { state: 'remote', remoteId: 'r' };
  const health: { online: boolean; versionMatches: boolean; apiKeyRejected?: boolean } = {
    online: true,
    versionMatches: true,
  };
  const git = {
    mirroredHead: jest.fn(async () => 'head1'),
    refreshIndexFromHead: jest.fn(async () => undefined),
    headReflogSignature: jest.fn(async () => null as { size: number; mtimeMs: number } | null),
  };
  const guard = {
    install: jest.fn(async () => undefined),
    protectBranches: jest.fn(async () => null as string | null),
  };
  const bindings = { get: jest.fn(async () => binding) };
  const storage = {
    listRemoteOperations: jest.fn<Promise<RemoteOperation[]>, []>().mockResolvedValue([]),
    getProject: jest.fn(async () => ({ rootPath: '/checkout' })),
  };
  const autoSettings = { enabled: true, actions: [] };
  const autoFix = { get: jest.fn(() => autoSettings), record: jest.fn() };
  const failures = {
    failed: jest
      .fn<Promise<Pick<ProjectFileSyncFailures, 'groups'> & Partial<ProjectFileSyncFailures>>, []>()
      .mockResolvedValue({ groups: [] }),
  };
  const suggestions = {
    vmSuggestions: jest
      .fn<Promise<{ groups: ExclusionSuggestion[] }>, [string, string]>()
      .mockResolvedValue({ groups: [] }),
  };
  const createService = () =>
    new RemoteFileSyncService(
      files as never,
      host as never,
      bindings as never,
      { getState: () => health } as never,
      { get: () => ['/managed'] } as never,
      git as never,
      guard as never,
      storage as never,
      autoFix as never,
      failures as never,
      ownerCache,
      suggestions as never,
      { evaluate: async () => [] } as never,
      {} as never,
      { for: () => new FolderPair({ home: homeSide, vm: vmSide }, ownerCache) },
    );
  const service = createService();
  const tick = (active = () => true) => service.tick('p', 'r', active);
  return {
    service,
    files,
    hostFiles,
    homeSide,
    vmSide,
    vmUpdate,
    vmStatus,
    vmReverts: () => vmSide.mutations.filter(({ kind }) => kind === 'revert'),
    host,
    binding,
    bindings,
    health,
    git,
    guard,
    storage,
    autoSettings,
    autoFix,
    failures,
    tick,
    ownerCache,
    vmRecord,
    suggestions,
    createService,
  };
}

function exclusion(overrides: Partial<ExclusionSuggestion> = {}): ExclusionSuggestion {
  return {
    path: 'output',
    side: 'vm',
    owner: { uid: 0, name: 'root' },
    home: null,
    vm: null,
    fileCount: 1,
    reason: 'Written by root',
    reasonKind: 'foreignOwner',
    selected: true,
    patternChecksPassed: true,
    patterns: ['(?d)/output'],
    ...overrides,
  };
}

it('counts Git status during upkeep against replica capacity and ignores a retired status result', async () => {
  jest.useFakeTimers();
  const scheduler = new RemoteRoutineScheduler();
  const s = setup({ vmGitShare: true });
  const gate = deferred();
  const controller = new AbortController();
  const { signal } = controller;
  const reads: string[] = [];
  s.host.gitCoordinatorStatus.mockImplementation(async () => {
    reads.push('git');
    await gate.promise;
    return { ...s.vmRecord(), generation: 1, worktreeBranches: [] };
  });
  try {
    for (const projectId of ['first', 'second', 'third']) {
      scheduler.track(
        { projectId, remoteId: 'r', signal: new AbortController().signal },
        1000,
        async ({ read }) => {
          await read(async () => {
            reads.push(projectId);
            await gate.promise;
          });
        },
      );
    }
    scheduler.track({ projectId: 'p', remoteId: 'r', signal }, 1000, async ({ read }) => {
      await s.service.tick('p', 'r', () => !signal.aborted, signal, read);
    });
    await jest.advanceTimersByTimeAsync(1000);
    expect(reads).toHaveLength(3);
    expect(reads).toContain('git');
    controller.abort();
    gate.resolve();
    await jest.advanceTimersByTimeAsync(0);
    expect(reads).toHaveLength(4);
    expect(s.ownerCache.generation('p')).toBe(0);
    expect(s.host.syncDevice).not.toHaveBeenCalled();
  } finally {
    gate.resolve();
    scheduler.onApplicationShutdown();
    jest.useRealTimers();
  }
});

describe('deferred VM reads', () => {
  function denyAt(n: number): VmRead {
    return async (request) => {
      if (--n === 0) throw new RoutineCapacityBusy();
      return request();
    };
  }
  it('keeps scan and peer progress through successive denials and refreshes the Git record', async () => {
    const s = setup({ vmGitShare: true });
    const initial = jest.spyOn(s.files, 'initialFolders');
    const scan = jest.spyOn(s.vmSide, 'scan');
    const attempt = (n: number) => s.service.tick('p', 'r', () => true, undefined, denyAt(n));
    await expect(attempt(2)).rejects.toBeInstanceOf(RoutineCapacityBusy);
    await expect(attempt(3)).rejects.toBeInstanceOf(RoutineCapacityBusy);
    expect(s.service.warning('p')).toBeNull();
    s.host.gitCoordinatorStatus.mockResolvedValueOnce({
      ...s.vmRecord(),
      homeWrites: { write: 1 },
      worktreeBranches: [],
    });
    await s.tick();
    expect(s.service.upkeepState('p')?.done).toBe(false);
    await s.tick();
    expect(s.service.upkeepState('p')?.done).toBe(true);
    expect(initial).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(s.host.syncPeer).toHaveBeenCalledTimes(1);
  });

  it('keeps a denied ignore repair and VM status due without a warning', async () => {
    const s = setup();
    await s.tick();
    await expect(s.service.tick('p', 'r', () => true, undefined, denyAt(2))).rejects.toBeInstanceOf(
      RoutineCapacityBusy,
    );
    expect(s.host.syncFolderIgnores).not.toHaveBeenCalled();
    s.vmStatus.mockRejectedValueOnce(new RoutineCapacityBusy());
    await expect(s.tick()).rejects.toBeInstanceOf(RoutineCapacityBusy);
    expect(s.service.warning('p')).toBeNull();
    await s.tick();
    expect(s.host.syncFolderIgnores).toHaveBeenCalledTimes(1);
    expect(s.vmStatus.mock.calls.filter(([id]) => id === 'code:p')).toHaveLength(2);
  });

  it('retries the saved revision between VM and home without another scan or audit', async () => {
    const s = setup();
    s.files.gitProjects.clear();
    s.files.setIgnores('p', []);
    await s.tick();
    const status = await s.hostFiles.status('code:p');
    s.vmStatus.mockResolvedValue({ ...status, sequence: 1 });
    s.suggestions.vmSuggestions.mockResolvedValue({ groups: [exclusion()] });
    s.vmStatus
      .mockResolvedValueOnce({ ...status, sequence: 1 })
      .mockRejectedValueOnce(new RoutineCapacityBusy());
    s.vmUpdate.mockClear();
    await expect(s.tick()).rejects.toBeInstanceOf(RoutineCapacityBusy);
    expect(s.files.folders.get('code:p')!.ignores).not.toContain('(?d)/output');
    expect(s.hostFiles.folders.get('code:p')!.ignores).toContain('(?d)/output');
    expect(s.autoFix.record).toHaveBeenCalledTimes(1);
    await s.tick();
    await s.tick();
    expect(s.files.folders.get('code:p')!.ignores).toContain('(?d)/output');
    expect(s.vmUpdate.mock.calls.filter(([, patch]) => patch.ignores)).toHaveLength(1);
    expect(s.suggestions.vmSuggestions).toHaveBeenCalledTimes(1);
    expect(s.autoFix.record).toHaveBeenCalledTimes(1);
  });

  it('rechecks the revision before resuming a partial automatic push', async () => {
    const s = setup();
    s.files.gitProjects.clear();
    s.files.setIgnores('p', []);
    await s.tick();
    const status = await s.hostFiles.status('code:p');
    s.vmStatus
      .mockResolvedValueOnce({ ...status, sequence: 1 })
      .mockRejectedValueOnce(new RoutineCapacityBusy());
    s.suggestions.vmSuggestions.mockResolvedValue({ groups: [exclusion()] });
    await expect(s.tick()).rejects.toBeInstanceOf(RoutineCapacityBusy);
    s.files.setIgnores('p', ['/manual']);
    await s.tick();
    for (const side of [s.files, s.hostFiles])
      expect(side.folders.get('code:p')!.ignores).toEqual(['/.git', '/managed', '/manual']);
    expect(s.autoFix.record).toHaveBeenCalledTimes(1);
  });

  it('keeps a late ignore rejection out of a replacement target', async () => {
    const s = setup();
    await s.tick();
    const gate = deferred(),
      dispatched = deferred();
    s.vmUpdate.mockImplementationOnce(async () => {
      dispatched.resolve();
      await gate.promise;
      throw new Error('retired');
    });
    let active = true;
    const save = s.service.saveIgnores('p', ['/saved'], () => active);
    await dispatched.promise;
    active = false;
    s.service.forget('p');
    await s.tick();
    gate.resolve();
    await save;
    expect(s.service.upkeepState('p')?.done).toBe(true);
  });
});

describe('VM ownership scans without failures', () => {
  const start = Date.UTC(2026, 9, 10);
  const at = (seconds: number) => jest.setSystemTime(start + seconds * 1000);
  beforeEach(() => jest.useFakeTimers().setSystemTime(start));
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });
  const ready = async (groups: ExclusionSuggestion[] = []) => {
    const s = setup();
    s.files.gitProjects.clear();
    s.files.setIgnores('p', []);
    await s.tick();
    const status = await s.hostFiles.status('code:p');
    let sequence = 0;
    s.vmStatus.mockImplementation(async () => ({ ...status, sequence }));
    s.suggestions.vmSuggestions.mockResolvedValue({ groups });
    return {
      ...s,
      setSequence: (value: number) => {
        sequence = value;
      },
    };
  };

  it('scans sequence zero on Connect, saves the same checked rules and records only VM exclusions', async () => {
    const s = await ready([exclusion({ side: 'home' })]);
    await s.tick();
    expect(s.suggestions.vmSuggestions).toHaveBeenCalledWith('p', 'r', [], expect.anything());
    expect(s.failures.failed).not.toHaveBeenCalled();
    expect(s.files.getIgnores('p')).toEqual(['(?d)/output']);
    expect(s.autoFix.record).toHaveBeenCalledTimes(1);
    expect(s.autoFix.record).toHaveBeenCalledWith(
      'p',
      expect.objectContaining({
        kind: 'exclude',
        side: 'vm',
        patterns: ['(?d)/output'],
      }),
    );
    at(150);
    await s.tick();
    expect(s.suggestions.vmSuggestions).toHaveBeenCalledTimes(1);
    s.service.forget('p');
    at(180);
    await s.tick();
    await s.tick();
    expect(s.suggestions.vmSuggestions).toHaveBeenCalledTimes(2);
    expect(s.autoFix.record).toHaveBeenCalledTimes(1);
    const restarted = s.createService();
    await restarted.tick('p', 'r', () => true);
    await restarted.tick('p', 'r', () => true);
    expect(s.suggestions.vmSuggestions).toHaveBeenCalledTimes(3);
    expect(s.autoFix.record).toHaveBeenCalledTimes(1);
  });

  it('retains a changed sequence until two minutes elapse and then stops on unchanged sequences', async () => {
    const s = await ready();
    await s.tick();
    s.setSequence(1);
    at(30);
    await s.tick();
    s.setSequence(2);
    at(90);
    await s.tick();
    expect(s.suggestions.vmSuggestions).toHaveBeenCalledTimes(1);
    at(120);
    await s.tick();
    expect(s.suggestions.vmSuggestions).toHaveBeenCalledTimes(2);
    at(240);
    await s.tick();
    expect(s.suggestions.vmSuggestions).toHaveBeenCalledTimes(2);
  });

  it('retains a sequence change that arrives during inspection', async () => {
    const s = await ready();
    s.suggestions.vmSuggestions.mockImplementationOnce(async () => {
      s.setSequence(1);
      return { groups: [] };
    });
    await s.tick();
    at(120);
    await s.tick();
    expect(s.suggestions.vmSuggestions).toHaveBeenCalledTimes(2);
  });

  it.each(['inspection', 'revision', 'hold', 'push'] as const)(
    'retries a failed %s without requiring another VM edit',
    async (failure) => {
      const s = await ready([exclusion()]);
      if (failure === 'inspection')
        s.suggestions.vmSuggestions.mockRejectedValueOnce(new Error('offline'));
      if (failure === 'revision')
        s.suggestions.vmSuggestions.mockImplementationOnce(async () => {
          s.files.setIgnores('p', ['/manual']);
          return { groups: [exclusion()] };
        });
      if (failure === 'hold')
        s.suggestions.vmSuggestions.mockImplementationOnce(async () => {
          s.storage.listRemoteOperations.mockResolvedValue([
            { kind: 'force_sync', state: 'running' } as RemoteOperation,
          ]);
          return { groups: [exclusion()] };
        });
      if (failure === 'push') s.vmUpdate.mockRejectedValueOnce(new Error('offline'));
      await s.tick();
      expect(s.suggestions.vmSuggestions).toHaveBeenCalledTimes(1);
      expect(s.files.getIgnores('p')).toEqual(
        failure === 'revision' ? ['/manual'] : failure === 'push' ? ['(?d)/output'] : [],
      );
      s.storage.listRemoteOperations.mockResolvedValue([]);
      at(30);
      await s.tick();
      at(90);
      await s.tick();
      expect(s.suggestions.vmSuggestions).toHaveBeenCalledTimes(1);
      at(120);
      await s.tick();
      expect(s.suggestions.vmSuggestions).toHaveBeenCalledTimes(2);
      expect(s.files.getIgnores('p')).toContain('(?d)/output');
      for (const files of [s.files, s.hostFiles])
        expect(files.folders.get('code:p')!.ignores).toContain('(?d)/output');
    },
  );

  it.each(['disabled', 'offline', 'binding', 'hold'] as const)(
    'does not inspect behind the %s gate, and scans when it opens',
    async (gate) => {
      const s = await ready();
      if (gate === 'disabled') s.autoSettings.enabled = false;
      if (gate === 'offline') s.health.online = false;
      if (gate === 'binding') s.binding.state = 'home';
      if (gate === 'hold')
        s.storage.listRemoteOperations.mockResolvedValue([
          { kind: 'force_sync', state: 'running' } as RemoteOperation,
        ]);
      await s.tick();
      expect(s.suggestions.vmSuggestions).not.toHaveBeenCalled();
      s.autoSettings.enabled = true;
      s.health.online = true;
      s.binding.state = 'remote';
      s.storage.listRemoteOperations.mockResolvedValue([]);
      at(30);
      await s.tick();
      expect(s.suggestions.vmSuggestions).toHaveBeenCalledTimes(1);
    },
  );

  it('does not save tracked, nonignored, unowned, unchecked or blocked candidates', async () => {
    const s = await ready([
      exclusion({ selected: false }),
      exclusion({ reasonKind: 'untracked' }),
      exclusion({ patternChecksPassed: false }),
      exclusion({ blockedBy: '!/output' }),
      exclusion({ gitUnchecked: true }),
    ]);
    await s.tick();
    expect(s.files.getIgnores('p')).toEqual([]);
    expect(s.autoFix.record).not.toHaveBeenCalled();
    expect(s.failures.failed).not.toHaveBeenCalled();
  });
});

it.each(['done', 'cancelled'] as const)(
  'resumes ordinary file upkeep after Force sync is %s',
  async (state) => {
    const s = setup();
    s.storage.listRemoteOperations.mockResolvedValue([
      { kind: 'force_sync', state } as RemoteOperation,
    ]);
    await s.tick();
    expect(s.host.syncDevice).toHaveBeenCalled();
    expect(s.vmUpdate).toHaveBeenCalled();
  },
);

describe('automatic exclusions', () => {
  const start = Date.UTC(2026, 9, 5);
  const group = (overrides: Partial<ExclusionSuggestion> = {}): ExclusionSuggestion => ({
    path: 'output',
    side: 'vm',
    owner: { uid: 0, name: 'root' },
    home: null,
    vm: null,
    fileCount: 1,
    reason: 'Written by root',
    reasonKind: 'foreignOwner',
    selected: true,
    patternChecksPassed: true,
    patterns: ['(?d)/output'],
    ...overrides,
  });
  const at = (seconds: number) => jest.setSystemTime(start + seconds * 1000);
  beforeEach(() => jest.useFakeTimers().setSystemTime(start));
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });
  const ready = async (groups: ExclusionSuggestion[]) => {
    const s = setup();
    s.files.gitProjects.clear();
    s.files.setIgnores('p', []);
    s.failures.failed.mockResolvedValue({ groups });
    await s.tick();
    const original = await s.hostFiles.status('code:p');
    let count = 1;
    s.vmStatus.mockImplementation(async () => ({ ...original, errors: count }));
    await s.tick();
    return {
      ...s,
      setCount: (value: number) => {
        count = value;
      },
    };
  };

  it('does not consume the automatic fix cooldown when failure inspection is denied', async () => {
    const s = await ready([group()]);
    s.failures.failed.mockRejectedValueOnce(new RoutineCapacityBusy());
    at(120);
    await expect(s.tick()).rejects.toBeInstanceOf(RoutineCapacityBusy);
    await s.tick();
    expect(s.files.getIgnores('p')).toContain('(?d)/output');
    expect(s.autoFix.record).toHaveBeenCalledTimes(1);
  });

  it('reports persistent failed files during a pending PC write and applies the exclusion once released', async () => {
    const s = setup({ vmGitShare: true });
    s.files.setIgnores('p', []);
    s.failures.failed.mockResolvedValue({ groups: [group()] });
    const read = s.hostFiles.status.bind(s.hostFiles);
    jest.spyOn(s.hostFiles, 'status').mockImplementation(async (...args) => ({
      ...(await read(...args)),
      ...(args[0] === 'code:p' ? { errors: 1 } : {}),
    }));
    const settled = { ...s.vmRecord(), worktreeBranches: [] };
    s.host.gitCoordinatorStatus.mockResolvedValue({
      ...settled,
      homeWrites: { pending: start },
    });

    await s.tick();
    at(120);
    await s.tick();
    expect(s.service.failedCounts('p')).toEqual({ home: 0, vm: 1 });
    expect(s.files.getIgnores('p')).toEqual([]);
    expect(s.files.getIgnoresRevision('p')).toBe(1);

    s.host.gitCoordinatorStatus.mockResolvedValue(settled);
    await s.tick();
    at(150);
    await s.tick();
    expect(s.files.getIgnores('p')).toEqual(['(?d)/output']);
  });

  it('saves qualifying groups once in dialog order, records the additions and bounds reinspection', async () => {
    const s = await ready([
      group({ patterns: ['!/output/keep', '(?d)/output'] }),
      group({ path: 'cache', side: 'home', patterns: ['(?d)/cache'] }),
    ]);
    at(119);
    await s.tick();
    expect(s.failures.failed).not.toHaveBeenCalled();
    at(150);
    await s.tick();
    expect(s.files.getIgnores('p')).toEqual(['!/output/keep', '(?d)/output', '(?d)/cache']);
    expect(s.files.getIgnoresRevision('p')).toBe(2);
    expect(s.autoFix.record).toHaveBeenCalledWith(
      'p',
      expect.objectContaining({
        kind: 'exclude',
        side: 'vm',
        patterns: ['!/output/keep', '(?d)/output'],
      }),
    );
    at(180);
    await s.tick();
    expect(s.failures.failed).toHaveBeenCalledTimes(1);
    s.setCount(2);
    at(210);
    await s.tick();
    expect(s.failures.failed).toHaveBeenCalledTimes(2);
    at(809);
    await s.tick();
    expect(s.failures.failed).toHaveBeenCalledTimes(2);
    at(840);
    await s.tick();
    expect(s.failures.failed).toHaveBeenCalledTimes(3);
    expect(s.files.getIgnoresRevision('p')).toBe(2);
    s.setCount(0);
    at(870);
    await s.tick();
    s.setCount(1);
    at(900);
    await s.tick();
    at(1020);
    await s.tick();
    expect(s.failures.failed).toHaveBeenCalledTimes(4);
  });

  it.each([
    [
      'tracked',
      {
        home: {
          path: 'output',
          kind: 'file',
          owner: { uid: 0, name: 'root' },
          foreignOwner: true,
          foreignOwners: [],
          fileCount: 1,
          ignored: true,
          ignoreRule: null,
          ignoreRules: [],
          ignoredAncestor: null,
          tracked: true,
          trackedDescendants: [],
        },
      },
    ],
    ['not ignored', { selected: false }],
    ['not foreign', { reasonKind: 'untracked' }],
    ['blocked', { blockedBy: '!/output' }],
    ['unchecked Git', { gitUnchecked: true }],
    [
      'failed rule check',
      { pathCount: 2, pathSample: ['output', 'other'], patternChecksPassed: false },
    ],
    ['failed literal check', { patternChecksPassed: false }],
  ] as Array<[string, Partial<ExclusionSuggestion>]>)(
    'does not save %s groups',
    async (_name, overrides) => {
      const s = await ready([group(overrides)]);
      at(120);
      await s.tick();
      expect(s.files.getIgnores('p')).toEqual([]);
      expect(s.autoFix.record).not.toHaveBeenCalled();
    },
  );

  it('accepts a merged group only after its second pass succeeded', async () => {
    const s = await ready([
      group({
        pathCount: 2,
        pathSample: ['a.egg-info', 'b.egg-info'],
        patternChecksPassed: true,
        patterns: ['(?d)*.egg-info'],
      }),
    ]);
    at(120);
    await s.tick();
    expect(s.files.getIgnores('p')).toEqual(['(?d)*.egg-info']);
  });

  it('does nothing while disabled and reinspects when enabled', async () => {
    const s = await ready([group()]);
    s.autoSettings.enabled = false;
    at(120);
    await s.tick();
    expect(s.failures.failed).not.toHaveBeenCalled();
    expect(s.files.getIgnores('p')).toEqual([]);
    s.autoSettings.enabled = true;
    at(150);
    await s.tick();
    expect(s.files.getIgnores('p')).toEqual(['(?d)/output']);
  });

  it('keeps the warning and writes nothing when the complete list would exceed 200 lines', async () => {
    const s = await ready([group()]);
    const initial = Array.from({ length: 200 }, (_, index) => `/existing-${index}`);
    s.files.setIgnores('p', initial);
    const revision = s.files.getIgnoresRevision('p');
    at(120);
    await s.tick();
    expect(s.files.getIgnores('p')).toEqual(initial);
    expect(s.files.getIgnoresRevision('p')).toBe(revision);
    expect(s.service.problem('p')).toBe('failed-files');
    expect(s.autoFix.record).not.toHaveBeenCalled();
  });
});

// Unit service tests retain folder records; HTTP and real scans are covered by the two-instance lane.
describe('saving desired file sync ignores', () => {
  async function atStep(step: 'directions' | 'guard' | 'done') {
    const s = setup();
    if (step === 'directions') {
      const update = s.vmUpdate.getMockImplementation()!;
      s.vmUpdate.mockImplementation(async (...args) => {
        if (args[1].type === 'sendreceive') throw new Error('direction unavailable');
        return update(...args);
      });
      await s.tick();
      s.vmUpdate.mockImplementation(update);
    } else {
      if (step === 'guard') s.guard.install.mockRejectedValueOnce(new Error('guard unavailable'));
      await s.tick();
    }
    return s;
  }

  it('applies the managed/user union to the VM before home', async () => {
    const s = await atStep('done');
    const [started, gate] = [deferred(), deferred()];
    const update = s.vmUpdate.getMockImplementation()!;
    s.vmUpdate.mockImplementationOnce(async (...args) => {
      started.resolve();
      await gate.promise;
      return update(...args);
    });
    const saved = s.service.saveIgnores('p', ['!/managed', '/runtime'], () => true);
    await started.promise;
    expect(s.files.getIgnores('p')).toEqual(['!/managed', '/runtime']);
    expect(s.files.folders.get('code:p')!.ignores).not.toContain('/runtime');
    gate.resolve();
    await expect(saved).resolves.toMatchObject({ applied: true });
    for (const files of [s.files, s.hostFiles]) {
      expect(files.folders.get('code:p')!.ignores).toEqual([
        '/.git',
        '/managed',
        '!/managed',
        '/runtime',
      ]);
    }
  });

  it.each([undefined, 0, 2])(
    'restarts only sides with positive pullErrors (%s)',
    async (pullErrors) => {
      const s = await atStep('done');
      const vmStatus = await s.hostFiles.status('code:p');
      s.vmStatus.mockResolvedValue({ ...vmStatus, errors: 3, pullErrors });
      const read = s.files.status.bind(s.files);
      jest
        .spyOn(s.files, 'status')
        .mockImplementation(async (...args) => ({ ...(await read(...args)), pullErrors }));
      const homePatch = jest.spyOn(s.files, 'updateFolder');
      s.vmUpdate.mockClear();
      const result = await s.service.saveIgnores('p', ['/runtime'], () => true);
      expect(result).toMatchObject({ applied: true, revision: 1 });
      const expected = pullErrors ? [{ paused: true }, { paused: false }] : [];
      expect(
        s.vmUpdate.mock.calls.map((call) => call[1]).filter((patch) => patch.paused !== undefined),
      ).toEqual(expected);
      expect(
        homePatch.mock.calls.map((call) => call[1]).filter((patch) => patch.paused !== undefined),
      ).toEqual(expected);
      if (pullErrors)
        expect(s.vmUpdate.mock.invocationCallOrder.at(-1)).toBeLessThan(
          homePatch.mock.invocationCallOrder[0],
        );
    },
  );

  it('resumes after a failed pause and preserves the applied save result', async () => {
    const s = await atStep('done');
    s.vmStatus.mockResolvedValue({ ...(await s.hostFiles.status('code:p')), pullErrors: 1 });
    const patch = s.vmUpdate.getMockImplementation()!;
    s.vmUpdate.mockImplementation(async (...args) => {
      if (args[1].paused === true) throw new Error('lost response');
      return patch(...args);
    });
    await expect(s.service.saveIgnores('p', ['/runtime'], () => true)).resolves.toMatchObject({
      ignores: ['/runtime'],
      applied: true,
    });
    expect(s.vmUpdate).toHaveBeenCalledWith('code:p', { paused: false }, undefined);
    expect(s.files.folders.get('code:p')!.ignores).toContain('/runtime');
  });

  it('keeps a failed resume owed and completes it on later ticks', async () => {
    const s = await atStep('done');
    s.vmStatus.mockResolvedValue({ ...(await s.hostFiles.status('code:p')), pullErrors: 1 });
    const patch = s.vmUpdate.getMockImplementation()!;
    let lostResumes = 2;
    s.vmUpdate.mockImplementation(async (...args) => {
      if (args[1].paused === false && lostResumes-- > 0) throw new Error('network down');
      return patch(...args);
    });
    await expect(s.service.saveIgnores('p', ['/runtime'], () => true)).resolves.toMatchObject({
      applied: true,
    });
    expect(s.hostFiles.folders.get('code:p')!.paused).toBe(true);
    await s.tick();
    expect(s.hostFiles.folders.get('code:p')!.paused).toBe(true);
    await s.tick();
    expect(s.hostFiles.folders.get('code:p')!.paused).toBe(false);
    const resumes = s.vmUpdate.mock.calls.filter((call) => call[1].paused === false);
    await s.tick();
    expect(s.vmUpdate.mock.calls.filter((call) => call[1].paused === false)).toEqual(resumes);
  });

  it('unpauses a code folder that a home restart left paused', async () => {
    const s = setup();
    s.hostFiles.folders.get('code:p')!.paused = true;
    s.files.folders.get('code:p')!.paused = true;
    await s.tick();
    expect(s.hostFiles.folders.get('code:p')!.paused).toBe(false);
    expect(s.files.folders.get('code:p')!.paused).toBe(false);
  });

  const retries = (['directions', 'guard', 'done'] as const).flatMap((step) =>
    (['vm', 'home', 'missing-home', 'offline', 'key', 'version', 'binding'] as const).map(
      (failure) => ({ step, failure }),
    ),
  );
  it.each(retries)('retries the stored list after $failure at $step', async ({ step, failure }) => {
    const s = await atStep(step);
    if (failure === 'vm') s.vmUpdate.mockRejectedValueOnce(new Error('VM failed'));
    if (failure === 'home' || failure === 'missing-home') {
      jest
        .spyOn(s.files, 'updateFolder')
        .mockRejectedValueOnce(
          failure === 'missing-home'
            ? new SyncthingRestError('missing folder', { path: '/rest/db/ignores', status: 404 })
            : new Error('home failed'),
        );
    }
    if (failure === 'offline') s.health.online = false;
    if (failure === 'key') s.health.apiKeyRejected = true;
    if (failure === 'version') s.health.versionMatches = false;
    if (failure === 'binding') s.bindings.get.mockRejectedValueOnce(new Error('store read failed'));
    const result = await s.service.saveIgnores('p', ['/runtime'], () => true);
    expect(result.applied).toBe(false);
    expect(result.message).toMatch(/Saved, not applied yet: .+; DevChain applies it automatically/);
    if (failure === 'missing-home') expect(result.message).toContain('folder is not shared');
    expect(s.files.getIgnores('p')).toEqual(['/runtime']);
    s.health.online = s.health.versionMatches = true;
    s.health.apiKeyRejected = false;
    await s.tick();
    for (const files of [s.files, s.hostFiles]) {
      expect(files.folders.get('code:p')).toMatchObject({
        type: 'sendreceive',
        ignores: ['/.git', '/managed', '/runtime'],
      });
    }
    expect(s.guard.install).toHaveBeenCalled();
  });

  it.each(['absent', 'create', 'settle', 'ignores'] as const)(
    'preserves setup at %s and pushes the newest list later',
    async (step) => {
      const s = setup();
      if (step === 'create') jest.spyOn(s.files, 'projectFolders').mockResolvedValueOnce([]);
      if (step === 'settle') s.files.need.set('git:p', { needItems: 1, needBytes: 1 });
      if (step === 'ignores') s.vmUpdate.mockRejectedValueOnce(new Error('ignores unavailable'));
      if (step !== 'absent') await s.tick();
      s.health.online = false;
      await s.service.saveIgnores('p', ['/runtime'], () => true);
      expect(s.files.folders.get('code:p')!.ignores).not.toContain('/runtime');
      s.files.need.clear();
      s.health.online = true;
      await s.tick();
      expect(s.files.folders.get('git:p')).toMatchObject({ type: 'receiveonly' });
      expect(s.hostFiles.folders.get('git:p')).toMatchObject({ type: 'sendonly' });
      expect(s.guard.install).toHaveBeenCalledWith('p', 'r');
      expect(s.files.folders.get('code:p')!.ignores).toContain('/runtime');
      expect(s.hostFiles.folders.get('code:p')!.ignores).toContain('/runtime');
    },
  );

  it('waits for git setup to settle even when the VM is healthy', async () => {
    const s = setup();
    s.files.need.set('git:p', { needItems: 1, needBytes: 1 });
    await s.tick();
    await expect(s.service.saveIgnores('p', ['/runtime'], () => true)).resolves.toMatchObject({
      applied: false,
    });
    expect(s.hostFiles.folders.get('code:p')!.ignores).not.toContain('/.git');
    s.files.need.clear();
    await s.tick();
    expect(s.hostFiles.folders.get('code:p')!.ignores).toContain('/runtime');
  });

  it.each(['unbound', 'attaching', 'detaching', 'not-running'] as const)(
    'only stores during %s',
    async (state) => {
      const s = setup();
      if (state === 'unbound') s.bindings.get.mockResolvedValue(null as never);
      else if (state !== 'not-running') s.binding.state = state;
      await expect(
        s.service.saveIgnores('p', ['/runtime'], () => state !== 'not-running'),
      ).resolves.toMatchObject({ applied: false });
      expect(s.files.getIgnores('p')).toEqual(['/runtime']);
      expect(s.hostFiles.folders.get('code:p')!.ignores).toEqual([]);
    },
  );

  it('restores defaults and applies them live', async () => {
    const s = await atStep('done');
    s.files.setIgnores('p', ['/runtime']);
    await expect(s.service.saveIgnores('p', null, () => true)).resolves.toMatchObject({
      applied: true,
      ignores: DEFAULT_FILE_SYNC_IGNORES,
    });
    expect(s.hostFiles.folders.get('code:p')!.ignores).toEqual([
      '/.git',
      '/managed',
      ...DEFAULT_FILE_SYNC_IGNORES,
    ]);
  });
});

describe('remote file maintenance', () => {
  const withoutIndex = (status: FolderSyncStatus) => ({
    ...status,
    globalFiles: 0,
    globalDirectories: 0,
  });

  // Ticking with fake peers covers the public warning and recovery without running Syncthing.
  it.each([
    ['code of an AppError', new AppError('Peer unavailable at /srv/peer', 'PEER'), 'PEER'],
    ['plain error code', Object.assign(new Error('Internal path'), { code: 'ENOENT' }), 'ENOENT'],
    ['plain error name', new TypeError('Internal path'), 'TypeError'],
  ])('shows the %s in the retry warning', async (_label, error, cause) => {
    const s = setup();
    s.host.syncFolders.mockRejectedValueOnce(error);

    await s.tick();

    expect(s.service.warning('p')).toBe(
      `File sync could not finish updating this project: ${cause}. It will retry automatically.`,
    );
    expect(s.service.problem('p')).toBe('setup');
  });

  // A real file system error holds the absolute path in its message and in `path`, and
  // FileSyncService wraps such a message in an AppError. Ticking shows what the user sees;
  // the diagnostic is the record that the retry log writes.
  it.each([
    ['a file system error', (failure: Error) => failure, { cause: 'ENOTDIR', syscall: 'scandir' }],
    [
      'an AppError that wraps a file system message',
      (failure: Error) => new FileSyncUnavailableError(failure.message),
      { cause: 'FILE_SYNC_UNAVAILABLE' },
    ],
  ])(
    'keeps the local path of %s out of the retry warning and its log record',
    async (_label, wrap, diagnostic) => {
      const directory = await mkdtemp(join(tmpdir(), 'devchain-file-sync-'));
      try {
        const checkout = join(directory, 'checkout');
        await writeFile(checkout, '');
        const failure: Error = await readdir(checkout).then(
          () => new Error('readdir of a regular file did not fail'),
          (error: Error) => error,
        );
        expect(failure.message).toContain(checkout);
        const error = wrap(failure);
        const s = setup();
        s.host.syncFolders.mockRejectedValueOnce(error);

        await s.tick();

        expect(s.service.warning('p')).toBe(
          `File sync could not finish updating this project: ${diagnostic.cause}. It will retry automatically.`,
        );
        expect(fileSyncFailureDiagnostic(error)).toEqual(diagnostic);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('clears a retry warning after successful upkeep of a project without Git', async () => {
    const s = setup();
    s.files.gitProjects.clear();
    await s.tick();
    s.host.syncFolderExists.mockRejectedValueOnce(new Error('Offline'));

    await s.tick();
    expect(s.service.warning('p')).toContain('retry automatically');

    await s.tick();
    expect(s.service.warning('p')).toBeNull();
    expect(s.service.problem('p')).toBeNull();
  });

  // The fake peers expose the installed ignores and pause state through the normal tick.
  it('only observes a cold project with a missing PC checkout until its home write is confirmed', async () => {
    const s = setup({ vmGitShare: true });
    s.files.gitProjects.clear();
    s.files.setIgnores('p', ['/configured']);
    const heldCode = { paused: true, ignores: ['/held'] };
    for (const files of [s.files, s.hostFiles]) await files.updateFolder('code:p', heldCode);
    s.ownerCache.commitSettled('p', { ...s.vmRecord(), owner: 'home' });
    const settled = { ...s.vmRecord(), worktreeBranches: [] };
    s.host.gitCoordinatorStatus.mockResolvedValue({ ...settled, homeWrites: { pending: 1 } });

    await s.tick();
    for (const files of [s.files, s.hostFiles])
      expect(files.folders.get('code:p')).toMatchObject(heldCode);
    expect(s.homeSide.mutations).toEqual([]);
    expect(s.vmSide.mutations).toEqual([]);

    s.host.gitCoordinatorStatus.mockResolvedValue(settled);
    await s.tick();
    for (const files of [s.files, s.hostFiles])
      expect(files.folders.get('code:p')).toMatchObject({
        type: 'sendreceive',
        paused: false,
        ignores: ['/.git', '/managed', '/configured'],
      });
  });

  it('keeps receive-only changes until an active VM Git hold ends', async () => {
    const s = setup();
    await s.tick();
    const drift = { count: 1, sample: ['refs/heads/local-edit'] };
    s.files.receiveOnlyChanges.set('git:p', drift);
    const settled = { ...s.vmRecord(), worktreeBranches: [] };
    s.host.gitCoordinatorStatus.mockResolvedValue({
      ...settled,
      vmHolds: { running: { pid: 1, processStartTime: 'start', startedAt: 1 } },
    });

    await s.tick();
    expect(s.files.receiveOnlyChanges.get('git:p')).toEqual(drift);

    s.host.gitCoordinatorStatus.mockResolvedValue(settled);
    await s.tick();
    expect(s.files.receiveOnlyChanges.has('git:p')).toBe(false);
  });

  it('maintains code without reading VM Git status when neither peer shares Git', async () => {
    const s = setup();
    s.files.gitProjects.clear();
    s.host.gitCoordinatorStatus.mockRejectedValue(new Error('Cannot read Git status'));

    await s.tick();
    expect(s.files.folders.get('code:p')).toMatchObject({ type: 'sendreceive', paused: false });
    expect(s.host.gitCoordinatorStatus).not.toHaveBeenCalled();
  });

  it('retries code upkeep when the VM Git record is unreadable for a missing PC checkout', async () => {
    const s = setup({ vmGitShare: true });
    s.files.gitProjects.clear();
    s.files.folders.get('code:p')!.paused = true;
    s.host.gitCoordinatorStatus.mockRejectedValueOnce(new Error('Cannot read Git status'));
    s.host.gitCoordinatorStatus.mockResolvedValue({
      ...s.vmRecord(),
      owner: 'home',
      generation: 1,
      worktreeBranches: [],
    });

    await s.tick();
    expect(s.files.folders.get('code:p')).toMatchObject({ paused: true });

    await s.tick();
    expect(s.files.folders.get('code:p')).toMatchObject({ type: 'sendreceive', paused: false });
    expect(s.service.warning('p')).toBeNull();
  });

  // The fake folder records expose the sender's survival and receiver-only network work.
  it('restores saved PC ownership after restart without reverting or guarding its Git', async () => {
    const s = setup();
    s.ownerCache.commitSettled('p', { ...s.vmRecord(), owner: 'home' });
    s.files.receiveOnlyChanges.set('git:p', { count: 1, sample: ['refs/heads/local-commit'] });
    s.hostFiles.receiveOnlyChanges.set('git:p', { count: 1, sample: ['refs/heads/vm-edit'] });
    const homeRevert = jest.spyOn(s.files, 'revertLocalChanges');
    const homeEnsure = jest.spyOn(s.files, 'ensureFolder');
    await s.tick();
    expect(s.vmReverts()).toEqual([
      { kind: 'revert', folderId: 'git:p', fence: { expectedGeneration: 0, transitionId: null } },
    ]);
    expect(s.files.receiveOnlyChanges.get('git:p')).toEqual({
      count: 1,
      sample: ['refs/heads/local-commit'],
    });
    expect(s.guard.install).not.toHaveBeenCalled();
    await s.tick();
    s.service.forget('p');
    await s.tick();
    expect(s.files.folders.get('git:p')).toMatchObject({ type: 'sendonly', paused: false });
    expect(s.hostFiles.folders.get('git:p')).toMatchObject({ type: 'receiveonly', paused: false });
    expect(s.host.syncFolders.mock.invocationCallOrder[0]).toBeLessThan(
      homeEnsure.mock.invocationCallOrder[0],
    );
    expect(s.host.installGitGuard).toHaveBeenLastCalledWith(
      'r',
      'p',
      { homeName: hostname(), reason: 'pc-git' },
      { expectedGeneration: 0, transitionId: null },
    );
    expect(s.guard.install).not.toHaveBeenCalled();
    expect(homeRevert).not.toHaveBeenCalled();
    expect(s.git.refreshIndexFromHead).not.toHaveBeenCalled();
    expect(s.service.warning('p')).toBeNull();
  });

  it('never rebuilds the VM index while this PC owns Git and reverts only idle VM Git', async () => {
    const s = setup();
    s.ownerCache.commitSettled('p', { ...s.vmRecord(), owner: 'home' });
    await s.tick();
    s.git.mirroredHead.mockResolvedValue('head2');
    await s.tick();
    s.hostFiles.receiveOnlyChanges.set('git:p', { count: 1, sample: ['refs/heads/vm-edit'] });
    s.vmSide.scriptStatus('git:p', (status) => ({ ...status, state: 'scanning' }));
    await s.tick();
    expect(s.vmReverts()).toEqual([]);
    s.hostFiles.folders.get('git:p')!.paused = true;
    await s.tick();
    expect(s.vmReverts()).toEqual([]);
    s.hostFiles.folders.get('git:p')!.paused = false;
    await s.tick();
    expect(s.vmReverts()).toHaveLength(1);
    expect(s.hostFiles.receiveOnlyChanges.has('git:p')).toBe(false);
    expect(s.git.refreshIndexFromHead).not.toHaveBeenCalled();
    expect(s.service.warning('p')).toBeNull();
  });

  it('protects VM worktree branches only while this PC owns Git, without blocking upkeep', async () => {
    const vmOwned = setup();
    await vmOwned.tick();
    await vmOwned.tick();
    expect(vmOwned.guard.protectBranches).not.toHaveBeenCalled();
    const s = setup({ vmGitShare: true });
    s.ownerCache.commitSettled('p', { ...s.vmRecord(), owner: 'home' });
    s.host.gitCoordinatorStatus.mockResolvedValue({
      ...s.vmRecord(),
      worktreeBranches: ['refs/heads/lane'],
    });
    await s.tick();
    await s.tick();
    expect(s.guard.protectBranches).toHaveBeenLastCalledWith('p', 'r', ['refs/heads/lane']);
    s.guard.protectBranches.mockRejectedValueOnce(new Error('hooks unwritable'));
    s.hostFiles.receiveOnlyChanges.set('git:p', { count: 1, sample: ['refs/heads/vm-edit'] });
    await s.tick();
    expect(s.vmReverts()).toHaveLength(1);
    expect(s.service.warning('p')).toBeNull();

    const protectionUpdates = s.guard.protectBranches.mock.calls.length;
    s.host.gitCoordinatorStatus.mockRejectedValueOnce(new Error('Cannot list Git worktrees'));
    await s.tick();
    expect(s.guard.protectBranches).toHaveBeenCalledTimes(protectionUpdates);
    expect(s.guard.protectBranches).toHaveBeenLastCalledWith('p', 'r', ['refs/heads/lane']);
  });

  it.each([
    ['an unconfirmed home write', { homeWrites: { write: 1 } }],
    [
      'a transition',
      { transition: { kind: 'reclaim', id: 'r1', phase: 'sending', lease: null } as const },
    ],
    ['a Disconnect', { closed: true }],
  ])('holds Git maintenance during %s on the VM', async (_, activity) => {
    const s = setup();
    s.git.headReflogSignature.mockResolvedValue({ size: 1, mtimeMs: 1 });
    await s.tick();
    await s.tick();
    const rebuilds = s.git.refreshIndexFromHead.mock.calls.length;
    s.host.gitCoordinatorStatus.mockResolvedValue({
      ...s.vmRecord(),
      ...activity,
      worktreeBranches: [],
    });
    s.files.receiveOnlyChanges.set('git:p', { count: 1, sample: ['refs/heads/home-edit'] });
    s.git.mirroredHead.mockResolvedValue('head2');
    s.vmUpdate.mockClear();
    const homePatch = jest.spyOn(s.files, 'updateFolder');
    await s.tick();
    await s.tick();
    expect(s.files.receiveOnlyChanges.has('git:p')).toBe(true);
    expect(s.git.refreshIndexFromHead).toHaveBeenCalledTimes(rebuilds);
    // The reflog was read once before the hold and is stable since, but no code folder restarts.
    expect(s.git.headReflogSignature).toHaveBeenCalledTimes(1);
    expect(s.vmUpdate).not.toHaveBeenCalled();
    expect(homePatch).not.toHaveBeenCalled();
  });

  it('leaves the Git folder alone and warns when the VM reclaimed it from a handover', async () => {
    const s = setup();
    s.hostFiles.folders.set('git:p', {
      type: 'sendonly',
      paused: false,
      peerDeviceId: 'peer',
      ignores: [],
    });
    s.host.gitCoordinatorStatus.mockResolvedValue({
      ...s.vmRecord(),
      generation: 1,
      forcedReclaim: { at: 1, fromGeneration: 0, homeName: 'PC' },
      worktreeBranches: [],
    });
    await s.tick();
    await s.tick();
    expect(s.hostFiles.folders.get('git:p')).toMatchObject({ type: 'sendonly' });
    expect(s.host.syncFolders).not.toHaveBeenCalledWith(
      'r',
      expect.objectContaining({ kind: 'git' }),
      expect.anything(),
    );
    expect(s.ownerCache.revision('p')).toBe(0);
    expect(s.service.warning('p')).toContain('The VM took Git back');

    s.host.gitCoordinatorStatus.mockRejectedValueOnce(new Error('Offline'));
    await s.tick();
    expect(s.service.warning('p')).toContain('retry automatically');

    // An open write lets the tick observe sync without evaluating the handover again.
    s.host.gitCoordinatorStatus.mockResolvedValue({
      ...s.vmRecord(),
      homeWrites: { pending: 1 },
      worktreeBranches: [],
    });
    await s.tick();
    expect(s.service.warning('p')).toContain('The VM took Git back');
  });

  it('fences VM calls with the newer generation despite a stale forced reclaim', async () => {
    const s = setup({ vmGitShare: true });
    s.ownerCache.commitSettled('p', { ...s.vmRecord(), generation: 1 });
    s.host.gitCoordinatorStatus.mockResolvedValue({
      ...s.vmRecord(),
      generation: 2,
      forcedReclaim: { at: 1, fromGeneration: 0, homeName: 'PC' },
      worktreeBranches: [],
    });
    await s.tick();
    expect(s.ownerCache.get('p')).toBe('vm');
    expect(s.ownerCache.generation('p')).toBe(2);
    expect(s.host.syncFolders).toHaveBeenCalledWith(
      'r',
      expect.objectContaining({ kind: 'git', type: 'sendonly' }),
      { expectedGeneration: 2, transitionId: null },
    );
    await s.tick();
    expect(s.git.refreshIndexFromHead).toHaveBeenCalledTimes(1);
  });

  it('warns that Git is moving to this PC when the home record is ahead', async () => {
    const s = setup({ vmGitShare: true });
    s.ownerCache.commitSettled('p', { ...s.vmRecord(), owner: 'home' });
    s.host.gitCoordinatorStatus.mockResolvedValue({
      ...s.vmRecord(),
      generation: 1,
      worktreeBranches: [],
    });
    await s.tick();
    expect(s.service.warning('p')).toContain('Git is moving to this PC');
  });

  it('gates all work by ownership, health version, and the live lifecycle', async () => {
    const s = setup();
    for (const state of ['attaching', 'detaching', 'failed']) {
      s.binding.state = state;
      await s.tick();
    }
    s.binding.state = 'remote';
    s.health.versionMatches = false;
    await s.tick();
    s.health.versionMatches = true;
    s.health.apiKeyRejected = true;
    await s.tick();
    s.health.apiKeyRejected = false;
    await s.tick(() => false);
    expect(s.host.syncFolders).not.toHaveBeenCalled();
  });

  it('moves Git first, applies system ignores before user negations and changes host code first', async () => {
    const s = setup();
    s.files.setIgnores('p', ['!/.git', '!/managed']);
    await s.tick();
    expect(s.files.folders.get('git:p')).toMatchObject({
      type: 'receiveonly',
      ignores: ['*.lock', '/hooks', '/index', '/worktrees'],
    });
    expect(s.hostFiles.folders.get('git:p')).toMatchObject({ type: 'sendonly' });
    for (const files of [s.files, s.hostFiles]) {
      expect(files.folders.get('code:p')).toMatchObject({
        type: 'sendreceive',
        ignores: ['/.git', '/managed', '!/.git', '!/managed'],
      });
    }
    expect(s.guard.install).toHaveBeenCalledWith('p', 'r');
    expect(s.git.refreshIndexFromHead).not.toHaveBeenCalled();
  });

  it('only reverts idle receive-only Git; index refresh runs once per mirrored HEAD', async () => {
    const s = setup();
    const revert = jest.spyOn(s.files, 'revertLocalChanges');
    await s.tick();
    await s.tick();
    await s.tick();
    expect(s.git.refreshIndexFromHead).toHaveBeenCalledTimes(1);
    s.git.mirroredHead.mockResolvedValue('head2');
    await s.tick();
    expect(s.git.refreshIndexFromHead).toHaveBeenCalledTimes(2);
    const status = await s.files.status('git:p');
    const statusSpy = jest
      .spyOn(s.files, 'status')
      .mockResolvedValue({ ...status, receiveOnlyChangedFiles: 1, state: 'scanning' });
    await s.tick();
    expect(revert).not.toHaveBeenCalled();
    statusSpy.mockResolvedValue({ ...status, receiveOnlyChangedFiles: 1 });
    s.files.folders.get('git:p')!.type = 'sendreceive';
    await s.tick();
    expect(revert).not.toHaveBeenCalled();
    s.files.folders.get('git:p')!.type = 'receiveonly';
    await s.tick();
    expect(revert).toHaveBeenCalledWith('git:p');
    expect(s.git.refreshIndexFromHead).toHaveBeenCalledTimes(2);
  });

  it('defers upkeep without the sender index and mirrors HEAD only on a clean tick', async () => {
    const s = setup();
    await s.tick();
    s.homeSide.scriptStatus('git:p', withoutIndex, withoutIndex);
    s.files.receiveOnlyChanges.set('git:p', { count: 1, sample: ['refs/heads/local-edit'] });

    await s.tick();
    expect(s.files.receiveOnlyChanges.has('git:p')).toBe(true);
    expect(s.git.mirroredHead).not.toHaveBeenCalled();
    expect(s.git.refreshIndexFromHead).not.toHaveBeenCalled();

    await s.tick();
    expect(s.files.receiveOnlyChanges.has('git:p')).toBe(false);
    expect(s.git.mirroredHead).not.toHaveBeenCalled();

    await s.tick();
    expect(s.git.refreshIndexFromHead).toHaveBeenCalledTimes(1);
  });

  it('rebuilds the receiver index after a take and a return bring back the old HEAD', async () => {
    const s = setup();
    await s.tick();
    await s.tick();
    await s.tick();
    expect(s.git.refreshIndexFromHead).toHaveBeenCalledTimes(1);
    // Take, commit on the PC and return, all between two ticks; the VM then checks out head1 again.
    s.ownerCache.commitSettled('p', { ...s.vmRecord(), owner: 'home', generation: 1 });
    s.ownerCache.commitSettled('p', { ...s.vmRecord(), owner: 'vm', generation: 2 });
    await s.tick();
    expect(s.git.refreshIndexFromHead).toHaveBeenCalledTimes(2);
    await s.tick();
    expect(s.git.refreshIndexFromHead).toHaveBeenCalledTimes(2);
  });

  it('keeps a guard skip warning visible after successful upkeep', async () => {
    const s = setup();
    s.guard.install.mockResolvedValue('Custom hooksPath: guard was skipped' as never);
    await s.tick();
    await s.tick();
    expect(s.service.warning('p')).toContain('guard was skipped');
  });

  it('retries an index refresh failure and ignores an unborn HEAD', async () => {
    const s = setup();
    await s.tick();
    s.git.refreshIndexFromHead.mockRejectedValueOnce(new Error('index locked'));
    await s.tick();
    expect(s.service.warning('p')).toContain('retry automatically');
    await s.tick();
    expect(s.git.refreshIndexFromHead).toHaveBeenCalledTimes(2);
    expect(s.service.warning('p')).toBeNull();
    s.git.mirroredHead.mockResolvedValue(null as never);
    await s.tick();
    expect(s.git.refreshIndexFromHead).toHaveBeenCalledTimes(2);
  });

  it('replays an interrupted migration after losing its in-memory progress', async () => {
    const s = setup();
    s.guard.install.mockRejectedValueOnce(new Error('busy'));
    await s.tick();
    s.service.forget('p');
    await s.tick();
    expect(s.guard.install).toHaveBeenCalledTimes(2);
    expect(s.files.folders.get('code:p')?.type).toBe('sendreceive');
    expect(s.service.warning('p')).toBeNull();
  });

  // The fake peers expose the intermediate folder state without a running Syncthing pair.
  it.each(['vm', 'home'] as const)(
    'keeps the active receiver ready when the %s sender fails',
    async (owner) => {
      const s = setup();
      const id = 'git:p';
      const [receiver, sender] = owner === 'vm' ? [s.files, s.hostFiles] : [s.hostFiles, s.files];
      s.ownerCache.commitSettled('p', { ...s.vmRecord(), owner, generation: 3 });
      const ready = {
        type: 'receiveonly' as const,
        peerDeviceId: sender.deviceId,
        ignores: ['*.lock', '/hooks', '/index', '/worktrees'],
        paused: false,
      };
      const sending = { ...ready, type: 'sendonly' as const, peerDeviceId: receiver.deviceId };
      receiver.folders.set(id, { ...ready, ignores: [] });
      sender.folders.set(id, sending);
      const failure = new AppError('Sender unavailable', 'SENDER_UNAVAILABLE');
      if (owner === 'vm') s.host.syncFolders.mockRejectedValueOnce(failure);
      else jest.spyOn(s.files, 'ensureFolder').mockRejectedValueOnce(failure);

      await s.tick();
      expect(s.service.upkeepState('p')).toMatchObject({
        done: false,
        problem: 'setup',
        warning: expect.stringContaining('SENDER_UNAVAILABLE'),
      });
      expect(receiver.folders.get(id)).toEqual(ready);
      expect(sender.folders.get(id)).toEqual(sending);
      expect([...s.homeSide.mutations, ...s.vmSide.mutations]).toEqual([]);

      receiver.need.set(id, { needItems: 1, needBytes: 1 });
      await s.tick();
      expect(s.host.syncFolders).toHaveBeenCalledTimes(2);
      expect(receiver.folders.get(id)).toEqual(ready);
      expect(sender.folders.get(id)).toEqual(sending);
      const scan = { kind: 'scan', folderId: id };
      const fence = { expectedGeneration: 3, transitionId: null };
      expect(s.homeSide.mutations.at(-1)).toEqual(scan);
      expect(s.vmSide.mutations.at(-1)).toEqual({ ...scan, fence });
      expect(s.service.warning('p')).toContain('settling');
      receiver.need.delete(id);
      await s.tick();
      expect(s.service.upkeepState('p')).toMatchObject({ done: true, warning: null });
    },
  );

  it.each([
    'new',
    'paused',
    'wrong peer',
    'wrong path',
    'old sender',
    'backup',
    'missing VM',
    'paused VM',
    'VM receiver',
  ])('keeps a %s share paused at home until VM setup succeeds', async (layout) => {
    const s = setup();
    const id = 'git:p';
    if (layout !== 'new') {
      s.files.folders.set(id, {
        type: layout === 'old sender' ? 'sendonly' : 'receiveonly',
        paused: layout === 'paused',
        peerDeviceId: layout === 'wrong peer' ? 'other' : s.hostFiles.deviceId,
        ignores: [],
        ...(layout === 'backup' && { backupPath: '/backup' }),
      });
      if (layout !== 'missing VM')
        s.hostFiles.folders.set(id, {
          type: layout === 'VM receiver' ? 'receiveonly' : 'sendonly',
          paused: layout === 'paused VM',
          peerDeviceId: s.files.deviceId,
          ignores: [],
        });
      if (layout === 'wrong path')
        jest.spyOn(s.files, 'localGitConfiguration').mockResolvedValueOnce({
          ...(await s.files.localGitConfiguration('p')),
          path: '/old/.git',
        });
    }
    s.host.syncFolders.mockRejectedValueOnce(new Error('offline'));
    await s.tick();
    expect(s.files.folders.get(id)).toMatchObject({
      type: 'receiveonly',
      paused: true,
      peerDeviceId: s.hostFiles.deviceId,
    });
    expect(s.service.problem('p')).toBe('setup');
    await s.tick();
    expect(s.files.folders.get(id)).toMatchObject({ type: 'receiveonly', paused: false });
    expect(s.service.upkeepState('p')).toMatchObject({ done: true, warning: null });
  });

  it('keeps the home sender paused if VM reclaim invalidates its fence during setup', async () => {
    const s = setup();
    s.ownerCache.commitSettled('p', { ...s.vmRecord(), owner: 'home', generation: 3 });
    s.vmUpdate.mockImplementationOnce(async () => {
      await s.hostFiles.updateFolder('git:p', { type: 'sendonly' });
      throw new AppError('VM reclaimed Git', 'GIT_GENERATION_MISMATCH', 409);
    });
    await s.tick();
    expect(s.vmUpdate).toHaveBeenCalledWith(
      'git:p',
      { paused: false },
      { expectedGeneration: 3, transitionId: null },
    );
    expect(s.hostFiles.folders.get('git:p')).toMatchObject({ type: 'sendonly', paused: false });
    expect(s.files.folders.get('git:p')).toMatchObject({ type: 'sendonly', paused: true });
    expect(s.service.warning('p')).toContain('GIT_GENERATION_MISMATCH');
  });

  it.each(['ignores', 'directions', 'guard'])(
    'retries failed %s without reverting code',
    async (step) => {
      const s = setup();
      const revert = jest.spyOn(s.files, 'revertLocalChanges');
      if (step === 'guard') s.guard.install.mockRejectedValueOnce(new Error('filesystem'));
      else {
        const update = s.vmUpdate.getMockImplementation()!;
        let failed = false;
        s.vmUpdate.mockImplementation(async (...args) => {
          if (
            !failed &&
            args[0] === 'code:p' &&
            (step === 'ignores' ? args[1].ignores : args[1].type)
          ) {
            failed = true;
            throw new Error('offline');
          }
          return update(...args);
        });
      }
      await s.tick();
      expect(s.service.warning('p')).toContain('retry automatically');
      await s.tick();
      expect(s.service.warning('p')).toBeNull();
      expect(s.files.folders.get('code:p')?.type).toBe('sendreceive');
      expect(s.guard.install).toHaveBeenCalledTimes(step === 'guard' ? 2 : 1);
      expect(revert).not.toHaveBeenCalledWith('code:p');
    },
  );

  it('does not switch code before Git settles, and stops before subsequent migration steps', async () => {
    const s = setup();
    const read = s.files.status.bind(s.files);
    jest
      .spyOn(s.files, 'status')
      .mockImplementation(async (...args) => ({ ...(await read(...args)), needTotalItems: 1 }));
    await s.tick();
    expect(s.files.folders.get('code:p')?.type).toBe('receiveonly');
    expect(s.service.warning('p')).toContain('settling');

    await s.files.updateFolder('git:p', { paused: true });
    await s.tick();
    expect(s.service.warning('p')).toContain('Git share is not receiving');

    await s.files.updateFolder('git:p', { paused: false });
    let active = true;
    s.files.status = async (...args) => {
      active = false;
      return read(...args);
    };
    await s.tick(() => active);
    expect(s.service.warning('p')).toContain('settling');
    expect(s.guard.install).not.toHaveBeenCalled();
  });

  it('keeps a receiver edit through move until its index arrives and waits for a clean tick', async () => {
    const s = setup();
    s.homeSide.scriptStatus('git:p', withoutIndex);
    s.files.receiveOnlyChanges.set('git:p', { count: 1, sample: ['refs/heads/local-edit'] });

    await s.tick();
    expect(s.files.receiveOnlyChanges.has('git:p')).toBe(true);
    expect(s.files.folders.get('code:p')?.type).toBe('receiveonly');

    await s.tick();
    expect(s.files.receiveOnlyChanges.has('git:p')).toBe(false);
    expect(s.files.folders.get('code:p')?.type).toBe('receiveonly');
    expect(s.guard.install).not.toHaveBeenCalled();

    await s.tick();
    expect(s.files.folders.get('code:p')?.type).toBe('sendreceive');
    expect(s.guard.install).toHaveBeenCalledWith('p', 'r');
  });
});

// Unit tests keep elapsed-time boundaries deterministic without waiting on network transfers.
describe('connected file sync checks', () => {
  const start = new Date(2026, 8, 28, 16, 15).getTime();
  beforeEach(() => jest.useFakeTimers().setSystemTime(start));
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });
  const at = (seconds: number) => jest.setSystemTime(start + seconds * 1000);
  const ready = async (hasGit = true) => {
    const s = setup();
    if (!hasGit) s.files.gitProjects.clear();
    await s.tick();
    return s;
  };

  it.each([
    ['the VM shares Git', true, 'setup'],
    ['neither side shares Git', false, null],
  ] as const)(
    'checks the expected shares during ordinary upkeep when %s',
    async (_, vmGitShare, problem) => {
      const s = setup({ vmGitShare });
      s.files.gitProjects.clear();

      await s.tick();
      expect(s.service.upkeepState('p')).toMatchObject({ done: true });
      await s.tick();
      at(90);
      await s.tick();
      expect(s.service.problem('p')).toBeNull();
      at(120);
      await s.tick();
      expect(s.service.problem('p')).toBe(problem);
      expect(s.service.warning('p')).toBe(
        vmGitShare ? 'This PC has not shared the Git history folder since 16:15.' : null,
      );
      expect(s.files.folders.has('git:p')).toBe(false);
    },
  );

  it.each(['home', 'vm'] as const)(
    'warns about %s failed files only after grace and clears the count on recovery',
    async (side) => {
      const s = await ready();
      const source = side === 'home' ? s.files : s.hostFiles;
      const read = source.status.bind(source);
      let count = 4;
      jest.spyOn(source, 'status').mockImplementation(async (...args) => ({
        ...(await read(...args)),
        ...(args[0] === 'code:p' ? { errors: count } : {}),
      }));
      await s.tick();
      at(90);
      await s.tick();
      expect(s.service.warning('p')).toBeNull();
      expect(s.service.failedCounts('p')).toBeNull();
      expect(s.service.problem('p')).toBeNull();
      at(120);
      await s.tick();
      expect(s.service.warning('p')).toBe(
        `4 files on ${side === 'vm' ? 'the VM' : 'this PC'} fail to sync since 16:15.`,
      );
      expect(s.service.problem('p')).toBe('failed-files');
      expect(s.service.failedCounts('p')).toEqual({
        home: side === 'home' ? 4 : 0,
        vm: side === 'vm' ? 4 : 0,
      });
      count = 0;
      at(150);
      await s.tick();
      expect(s.service.warning('p')).toBeNull();
      expect(s.service.failedCounts('p')).toBeNull();
    },
  );

  it('retains VM failures and their original time across failed VM status reads', async () => {
    const s = await ready(false);
    const status = await s.hostFiles.status('code:p');
    s.vmStatus.mockResolvedValue({ ...status, errors: 7 });
    await s.tick();
    s.vmStatus.mockRejectedValue(new Error('VM status unavailable'));
    at(120);
    await s.tick();
    expect(s.service.warning('p')).toBe('7 files on the VM fail to sync since 16:15.');
    expect(s.service.failedCounts('p')).toEqual({ home: 0, vm: 7 });
    at(150);
    await s.tick();
    expect(s.service.warning('p')).toBe('7 files on the VM fail to sync since 16:15.');
    s.vmStatus.mockResolvedValue(status);
    at(180);
    await s.tick();
    expect(s.service.warning('p')).toBeNull();
    expect(s.service.failedCounts('p')).toBeNull();
  });

  it.each([true, false])(
    'debounces disconnection and clears at recovery (git: %s)',
    async (hasGit) => {
      const s = await ready(hasGit);
      const connected = jest.spyOn(s.files, 'isConnected').mockResolvedValue(false);
      await s.tick();
      at(90);
      await s.tick();
      expect(s.service.warning('p')).toBeNull();
      at(120);
      await s.tick();
      expect(s.service.warning('p')).toContain('No file sync connection to the VM since 16:15');
      expect(s.service.problem('p')).toBe('connection');
      expect(connected).toHaveBeenCalledWith('peer');
      expect(connected).not.toHaveBeenCalledWith(s.files.deviceId);
      connected.mockResolvedValue(true);
      at(150);
      await s.tick();
      expect(s.service.warning('p')).toBeNull();
      connected.mockResolvedValue(false);
      at(180);
      await s.tick();
      connected.mockResolvedValue(true);
      at(270);
      await s.tick();
      expect(s.service.warning('p')).toBeNull();
      connected.mockResolvedValue(false);
      at(300);
      await s.tick();
      expect(s.service.warning('p')).toBeNull();
    },
  );

  it.each([
    ['paused', {}, true, 'folder is paused'],
    ['state', { state: 'error' }, false, 'folder is in an error state'],
    ['message', { error: 'permission denied' }, false, 'permission denied'],
    ['count', { errors: 3 }, false, '3 files failed'],
  ] as const)(
    'debounces a folder %s problem using the check clock',
    async (_name, patch, paused, text) => {
      const s = await ready();
      const read = s.files.status.bind(s.files);
      const status = jest.spyOn(s.files, 'status').mockImplementation(async (...args) => ({
        ...(await read(...args)),
        ...(args[0] === 'git:p' ? { ...patch, ...(paused ? { state: '' } : {}) } : {}),
      }));
      s.files.folders.get('git:p')!.paused = paused;
      await s.tick();
      at(90);
      await s.tick();
      expect(s.service.warning('p')).toBeNull();
      at(120);
      await s.tick();
      expect(s.service.warning('p')).toBe(`File sync at home has an error since 16:15: ${text}.`);
      expect(s.service.problem('p')).toBe(_name === 'count' ? 'failed-files' : 'error');
      status.mockRestore();
      s.files.folders.get('git:p')!.paused = false;
      at(150);
      await s.tick();
      expect(s.service.warning('p')).toBeNull();
    },
  );

  it.each(['code:p', 'git:p', 'peer'])('detects and clears stalled %s items', async (side) => {
    const s = await ready();
    let count = 12;
    const read = s.files.status.bind(s.files);
    jest.spyOn(s.files, 'status').mockImplementation(async (...args) => {
      const status = await read(...args);
      if (side === 'peer' && status.peer) status.peer.needItems = count;
      else if (args[0] === side) status.needTotalItems = count;
      return status;
    });
    await s.tick();
    at(570);
    await s.tick();
    expect(s.service.warning('p')).toBeNull();
    at(600);
    await s.tick();
    expect(s.service.warning('p')).toContain(
      side === 'peer' ? 'The VM has not received 12' : 'This PC has not received 12',
    );
    expect(s.service.warning('p')).toContain('since 16:15');
    expect(s.service.problem('p')).toBe('stalled');
    count = 11;
    at(630);
    await s.tick();
    expect(s.service.warning('p')).toBeNull();
    count = 13;
    at(1200);
    await s.tick();
    expect(s.service.warning('p')).toBeNull();
    at(1230);
    await s.tick();
    expect(s.service.warning('p')).toContain('13 pending');
    count = 0;
    at(1260);
    await s.tick();
    expect(s.service.warning('p')).toBeNull();
    count = 1;
    at(1290);
    await s.tick();
    expect(s.service.warning('p')).toBeNull();
  });

  it.each(['home', 'peer'] as const)(
    'restarts the %s stall clock when bytes fall with constant items',
    async (side) => {
      const s = await ready(false);
      const read = s.files.status.bind(s.files);
      let bytes = 100;
      jest.spyOn(s.files, 'status').mockImplementation(async (...args) => {
        const status = await read(...args);
        if (side === 'home') Object.assign(status, { needTotalItems: 1, needBytes: bytes });
        else Object.assign(status.peer!, { needItems: 1, needBytes: bytes });
        return status;
      });
      await s.tick();
      at(570);
      bytes = 50;
      await s.tick();
      at(600);
      await s.tick();
      expect(s.service.problem('p')).toBeNull();
      at(1170);
      await s.tick();
      expect(s.service.problem('p')).toBe('stalled');
    },
  );

  it.each([true, false])(
    'retains a failed-check warning until successful retry (git: %s)',
    async (hasGit) => {
      const s = await ready(hasGit);
      const check = jest
        .spyOn(s.files, 'isConnected')
        .mockRejectedValueOnce(new Error('unavailable'));
      await s.tick();
      expect(s.service.warning('p')).toContain('could not read the file sync status');
      at(5);
      await s.tick();
      expect(s.service.warning('p')).toContain('could not read the file sync status');
      expect(check).toHaveBeenCalledTimes(1);
      at(30);
      await s.tick();
      expect(s.service.warning('p')).toBeNull();
      expect(check).toHaveBeenCalledTimes(2);
    },
  );

  it('shows the invalid VM peer count until a successful status check', async () => {
    const s = await ready(false);
    const configuration = await s.files.folderConfiguration('code:p');
    jest.spyOn(s.files, 'folderConfiguration').mockResolvedValueOnce({
      ...configuration,
      devices: [{ deviceID: s.files.device().deviceId }],
    });

    await s.tick();
    const warning = s.service.warning('p');
    expect(warning).toContain('Expected one VM device in the code folder');
    expect(s.service.problem('p')).toBe('setup');

    at(5);
    await s.tick();
    expect(s.service.warning('p')).toBe(warning);

    at(30);
    await s.tick();
    expect(s.service.warning('p')).toBeNull();
    expect(s.service.problem('p')).toBeNull();
  });

  it('reports the VM count of the check in the measured status and keeps it through an answer without a count', async () => {
    const s = await ready(false);
    const status = await s.hostFiles.status('code:p');
    expect(status.errors).toBeUndefined();
    // The real status service on this upkeep service: the response must agree with the warning.
    const measured = new FileSyncStatusService(
      s.files as never,
      { getState: () => ({ running: true, version: 'v2.1.5', error: null }) } as never,
      { list: async () => [{ projectId: 'p', ...s.binding }] } as never,
      s.service,
      { getState: () => s.health } as never,
      s.storage as never,
    );
    const step = async (seconds: number, vm: typeof status | Error) => {
      if (vm instanceof Error) s.vmStatus.mockRejectedValue(vm);
      else s.vmStatus.mockResolvedValue(vm);
      at(seconds);
      await s.tick();
      const [{ verdict, reason, failed }] = (await measured.status({ projectId: 'p' })).scopes;
      return { vm: failed.vm, verdict, reason, warning: s.service.warning('p') };
    };
    const seven = '7 files on the VM fail to sync since 16:15.';
    const mixed = [
      { path: 'a', error: 'chmod a: operation not permitted' },
      { path: 'b', error: TRANSIENT_SYNC_ERROR },
      { path: 'c', error: TRANSIENT_SYNC_ERROR },
    ];

    expect(await step(0, status)).toMatchObject({ vm: null, verdict: 'in-sync', warning: null });
    expect(await step(30, { ...status, errors: 7 })).toMatchObject({ vm: 0, warning: null });
    expect(await step(150, { ...status, errors: 7, fileErrors: mixed })).toEqual({
      vm: 7,
      verdict: 'problem',
      reason: seven,
      warning: seven,
    });
    expect(s.service.failedCounts('p')).toEqual({ home: 0, vm: 7 });
    const inspections = s.failures.failed.mock.calls.length;
    // The answer has no count: the warning and its count clear, as before, and no repair starts.
    expect(await step(180, status)).toMatchObject({ vm: 7, verdict: 'in-sync', warning: null });
    expect(s.service.failedCounts('p')).toBeNull();
    expect(s.failures.failed).toHaveBeenCalledTimes(inspections);
    // A rejected read is no evidence of recovery either; only a real zero clears the count.
    expect(await step(210, new Error('VM status unavailable'))).toMatchObject({ vm: 7 });
    expect(await step(240, { ...status, errors: 0 })).toMatchObject({ vm: 0, warning: null });
  });

  it('keeps upkeep and guard warnings independent, with check warnings first', async () => {
    const s = setup();
    s.guard.install.mockResolvedValue('guard skipped' as never);
    await s.tick();
    s.git.mirroredHead.mockRejectedValue(new Error('locked'));
    const check = jest
      .spyOn(s.files, 'isConnected')
      .mockRejectedValueOnce(new Error('unavailable'));
    await s.tick();
    expect(s.service.warning('p')).toContain('could not read');
    at(30);
    await s.tick();
    expect(check).toHaveBeenCalledTimes(2);
    expect(s.service.warning('p')).toContain('could not finish updating');
    expect(s.service.problem('p')).toBe('setup');
    s.git.mirroredHead.mockResolvedValue('head');
    at(60);
    await s.tick();
    expect(s.service.warning('p')).toBe('guard skipped');
    expect(s.service.problem('p')).toBeNull();
  });

  it('throttles checks, gates offline/version mismatch, and resets on forget', async () => {
    const s = setup();
    const check = jest.spyOn(s.files, 'isConnected');
    await s.tick();
    expect(check).not.toHaveBeenCalled();
    s.vmStatus.mockClear();
    await s.tick();
    at(29);
    await s.tick();
    expect(check).toHaveBeenCalledTimes(1);
    expect(s.vmStatus).toHaveBeenCalledTimes(1);
    expect(s.vmStatus).toHaveBeenLastCalledWith('code:p', undefined, {});
    at(30);
    await s.tick();
    expect(check).toHaveBeenCalledTimes(2);
    expect(s.vmStatus).toHaveBeenCalledTimes(2);
    at(60);
    s.health.online = false;
    await s.tick();
    s.health.online = true;
    s.health.versionMatches = false;
    await s.tick();
    s.health.versionMatches = true;
    s.health.apiKeyRejected = true;
    await s.tick();
    s.health.apiKeyRejected = false;
    await s.tick(() => false);
    expect(check).toHaveBeenCalledTimes(2);
    expect(s.vmStatus).toHaveBeenCalledTimes(2);
    s.service.forget('p');
    await s.tick();
    await s.tick();
    expect(check).toHaveBeenCalledTimes(3);
  });

  it('keeps each project timer and warning independent', async () => {
    const s = await ready(false);
    s.files.folders.set('code:other', {
      ...s.files.folders.get('code:p')!,
      peerDeviceId: 'other-peer',
    });
    s.hostFiles.folders.set('code:other', { ...s.files.folders.get('code:other')! });
    s.files.peers.add('other-peer');
    const otherTick = () => s.service.tick('other', 'r', () => true);
    await otherTick();
    s.files.peers.delete('peer');
    const check = jest.spyOn(s.files, 'isConnected');
    await s.tick();
    await otherTick();
    expect(check).toHaveBeenCalledTimes(2);
    at(120);
    await s.tick();
    await otherTick();
    expect(s.service.warning('p')).toContain('No file sync connection');
    expect(s.service.warning('other')).toBeNull();
  });

  it('discards a completed check when the live lifecycle stopped during the read', async () => {
    const s = await ready(false);
    let active = true;
    jest.spyOn(s.files, 'status').mockImplementationOnce(async () => {
      active = false;
      throw new Error('read interrupted');
    });
    await s.tick(() => active);
    expect(s.service.warning('p')).toBeNull();
  });
});

// Existing connected folders must be repaired without waiting for a new Connect.
describe('worktree metadata ignore upkeep', () => {
  const start = Date.parse('2026-10-12T00:00:00.000Z');
  beforeEach(() => jest.useFakeTimers().setSystemTime(start));
  afterEach(() => jest.useRealTimers());

  it('repairs legacy ignore lists on both hosts at most once per check interval', async () => {
    const s = setup();
    await s.tick();
    for (const files of [s.files, s.hostFiles])
      await files.updateFolder('git:p', { ignores: ['*.lock'] });
    await s.tick();
    for (const files of [s.files, s.hostFiles])
      expect((await files.installedIgnores('git:p')).ignore).toContain('/worktrees');
    for (const files of [s.files, s.hostFiles]) await files.updateFolder('git:p', { ignores: [] });
    // A pass inside the interval makes no ignore requests to either host.
    jest.setSystemTime(start + 10_000);
    await s.tick();
    for (const files of [s.files, s.hostFiles])
      expect((await files.installedIgnores('git:p')).ignore).toEqual([]);
    jest.setSystemTime(start + 31_000);
    await s.tick();
    for (const files of [s.files, s.hostFiles])
      expect((await files.installedIgnores('git:p')).ignore).toContain('/worktrees');
  });
});

describe('code folder watch heal', () => {
  const signature = (size: number) => ({ size, mtimeMs: 1000 + size });
  /** Records code-folder pauses and resumes on both sides, in call order. */
  const record = (s: ReturnType<typeof setup>) => {
    const events: string[] = [];
    const vmPatch = s.vmUpdate.getMockImplementation()!;
    s.vmUpdate.mockImplementation(async (...args) => {
      if (args[0] === 'code:p' && 'paused' in args[1]) events.push(`vm:${args[1].paused}`);
      return vmPatch(...args);
    });
    const homePatch = s.files.updateFolder.bind(s.files);
    jest.spyOn(s.files, 'updateFolder').mockImplementation(async (id, patch) => {
      if (id === 'code:p' && 'paused' in patch) events.push(`home:${patch.paused}`);
      return homePatch(id, patch);
    });
    return events;
  };
  const restart = (side: string) => [`${side}:true`, `${side}:false`];
  /** Finishes the layout move so that later ticks run ordinary upkeep. */
  const ready = async (owner: GitOwner = 'vm') => {
    const s = setup();
    s.ownerCache.commitSettled('p', { ...s.vmRecord(), owner });
    await s.tick();
    return { ...s, events: record(s) };
  };

  it.each([
    ['vm', 'home'],
    ['home', 'vm'],
  ] as const)(
    'restarts the %s owner, then the %s receiver, once the HEAD reflog stops changing',
    async (owner, receiver) => {
      const s = await ready(owner);
      s.git.headReflogSignature.mockResolvedValue(signature(1));
      await s.tick();
      expect(s.events).toEqual([]);
      await s.tick();
      expect(s.events).toEqual([...restart(owner), ...restart(receiver)]);
      await s.tick();
      expect(s.events).toHaveLength(4);
      // A commit only appends to the reflog; it still counts once it settles.
      s.git.headReflogSignature.mockResolvedValue(signature(2));
      await s.tick();
      s.git.headReflogSignature.mockResolvedValue(signature(3));
      await s.tick();
      expect(s.events).toHaveLength(4);
      await s.tick();
      expect(s.events.slice(4)).toEqual([...restart(owner), ...restart(receiver)]);
      // `forget` starts a new lifetime, whose first read counts as a change.
      s.service.forget('p');
      await s.tick();
      s.events.length = 0;
      await s.tick();
      await s.tick();
      expect(s.events).toEqual([...restart(owner), ...restart(receiver)]);
      expect(s.files.folders.get('code:p')!.paused).toBe(false);
      expect(s.hostFiles.folders.get('code:p')!.paused).toBe(false);
      expect(s.service.warning('p')).toBeNull();
    },
  );

  it('retains the receiver restart when its VM status was deferred', async () => {
    const s = await ready();
    s.git.headReflogSignature.mockResolvedValue(signature(1));
    await s.tick();
    s.vmStatus.mockRejectedValueOnce(new RoutineCapacityBusy());
    await expect(s.tick()).rejects.toBeInstanceOf(RoutineCapacityBusy);
    await s.tick();
    expect(s.events).toEqual([...restart('vm'), ...restart('home')]);
  });

  it('cannot pay off a replacement target’s owed resume with a stale watcher restart', async () => {
    const s = await ready();
    s.git.headReflogSignature.mockResolvedValue(signature(1));
    await s.tick();
    const gate = deferred(),
      started = deferred();
    const config = s.vmSide.configuration.bind(s.vmSide);
    jest.spyOn(s.vmSide, 'configuration').mockImplementationOnce(async (id) => {
      const value = await config(id);
      started.resolve();
      await gate.promise;
      return value;
    });
    let active = true;
    const old = s.tick(() => active);
    await started.promise;
    active = false;
    s.service.forget('p');
    await s.tick();
    s.vmStatus.mockResolvedValue({ ...(await s.hostFiles.status('code:p')), pullErrors: 1 });
    const patch = s.vmUpdate.getMockImplementation()!;
    let owed = true;
    s.vmUpdate.mockImplementation(async (...args) => {
      if (args[1].paused === false && owed) {
        owed = false;
        throw new Error('resume failed');
      }
      return patch(...args);
    });
    await s.service.saveIgnores('p', ['/changed'], () => true);
    expect(s.hostFiles.folders.get('code:p')!.paused).toBe(true);
    gate.resolve();
    await old;
    expect(s.hostFiles.folders.get('code:p')!.paused).toBe(true);
    await s.tick();
    expect(s.hostFiles.folders.get('code:p')!.paused).toBe(false);
  });

  it('restarts nothing without a reflog', async () => {
    const s = await ready();
    await s.tick();
    await s.tick();
    expect(s.git.headReflogSignature).toHaveBeenCalledWith('/checkout');
    expect(s.events).toEqual([]);
  });

  it('restarts the owner at once and the receiver only after both code folders are idle', async () => {
    const s = await ready();
    s.git.headReflogSignature.mockResolvedValue(signature(1));
    s.files.need.set('code:p', { needItems: 2, needBytes: 10 });
    await s.tick();
    await s.tick();
    expect(s.events).toEqual(restart('vm'));
    s.files.need.delete('code:p');
    const status = s.vmStatus.getMockImplementation()!;
    s.vmStatus.mockImplementation(async (...args) => ({
      ...(await status(...args)),
      state: 'scanning',
    }));
    await s.tick();
    expect(s.events).toEqual(restart('vm'));
    s.vmStatus.mockImplementation(status);
    await s.tick();
    expect(s.events).toEqual([...restart('vm'), ...restart('home')]);
  });

  it.each(['vm', 'home'] as const)(
    'leaves a paused %s code folder paused and does not restart it later',
    async (side) => {
      const s = await ready();
      const folder = (side === 'vm' ? s.hostFiles : s.files).folders.get('code:p')!;
      s.git.headReflogSignature.mockResolvedValue(signature(1));
      folder.paused = true;
      await s.tick();
      await s.tick();
      expect(folder.paused).toBe(true);
      folder.paused = false;
      await s.tick();
      expect(s.events.filter((event) => event.startsWith(side))).toEqual([]);
    },
  );

  it('keeps a failed resume owed and resumes the folder on the next tick', async () => {
    const s = await ready();
    s.git.headReflogSignature.mockResolvedValue(signature(1));
    await s.tick();
    const patch = s.vmUpdate.getMockImplementation()!;
    s.vmUpdate.mockImplementationOnce(patch).mockImplementationOnce(async () => {
      throw new Error('network down');
    });
    await s.tick();
    expect(s.hostFiles.folders.get('code:p')!.paused).toBe(true);
    expect(s.events).toEqual(['vm:true']);
    await s.tick();
    expect(s.hostFiles.folders.get('code:p')!.paused).toBe(false);
    // The owner stayed due, so it restarts again before the receiver.
    expect(s.events).toEqual(['vm:true', 'vm:false', ...restart('vm'), ...restart('home')]);
    expect(s.service.warning('p')).toBeNull();
  });

  it('logs a failed restart without a warning and still runs Git receiver upkeep', async () => {
    const s = await ready();
    s.git.headReflogSignature.mockResolvedValue(signature(1));
    await s.tick();
    s.vmUpdate.mockImplementationOnce(async () => {
      throw new Error('VM busy');
    });
    s.files.receiveOnlyChanges.set('git:p', { count: 1, sample: ['refs/heads/home-edit'] });
    const revert = jest.spyOn(s.files, 'revertLocalChanges');
    await s.tick();
    expect(s.service.warning('p')).toBeNull();
    expect(revert).toHaveBeenCalledWith('git:p');
    expect(s.hostFiles.folders.get('code:p')!.paused).toBe(false);
    expect(s.events).toEqual(['vm:false']);
    s.git.headReflogSignature.mockRejectedValueOnce(new Error('EACCES'));
    await s.tick();
    expect(s.service.warning('p')).toBeNull();
    await s.tick();
    expect(s.events.slice(1)).toEqual([...restart('vm'), ...restart('home')]);
  });
});
