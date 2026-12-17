import { Test } from '@nestjs/testing';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { FILE_SYNC_PATHS, createProductionFileSyncPaths } from '../../file-sync/file-sync-paths';
import { FileSyncService } from '../../file-sync/file-sync.service';
import { FolderPairs } from '../sync/folder-pair';
import type { WaitForCompleteOptions } from '../../file-sync/file-sync.service';
import type { FolderSyncStatus } from '../../file-sync/file-sync.dto';
import { HomeGitGuardService } from '../../file-sync/home-git-guard.service';
import { GitService } from '../../git/services/git.service';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import { GitCoordinatorIndexService } from '../git-coordinator/git-coordinator-index.service';
import type { GitCoordinatorRecord, GitTransition } from '../git-coordinator/git-coordinator.dto';
import { exportIndexSnapshot, refsDigest } from '../git-coordinator/git-checkpoint';
import { GitOwnerStore } from '../git-owner.store';
import { RemoteHostClient, RemoteHostRequestError } from '../operations/remote-host.client';
import { RemoteLiveSyncService } from '../sync/remote-live-sync.service';
import { RemoteFileSyncService } from '../sync/remote-file-sync.service';
import {
  DEFAULT_HOME_GIT_HANDOVER_TIMINGS,
  HOME_GIT_HANDOVER_TIMINGS,
  HomeGitHandoverService,
} from './home-git-handover.service';
import type { HomeGitTransitionContext } from './home-git-transitions';

jest.mock('../git-coordinator/git-checkpoint');

// Unit tests drive the handover and step-down orchestration against an in-memory VM that follows
// the coordinator's phase rules; the coordinator integration spec covers the VM side over HTTP.
const refused = (hostCode: string) =>
  new RemoteHostRequestError('refused', { remoteId: 'r', path: '/x', status: 409, hostCode });
const vmOwned = (): GitCoordinatorRecord => ({
  owner: 'vm',
  generation: 0,
  homeName: 'PC',
  homeWrites: {},
  checkpoint: { writeId: 'w0', generation: 0, refsDigest: 'refs', at: 1 },
  vmHolds: {},
  transition: null,
});
const handover = (
  phase: Extract<GitTransition, { kind: 'handover' }>['phase'],
): GitCoordinatorRecord => ({
  ...vmOwned(),
  ...(phase === 'published' && { owner: 'home' as const, generation: 1 }),
  transition: {
    kind: 'handover',
    id: 'h1',
    phase,
    lease: 1,
    sequences: { 'code:p': 4, 'git:p': 9 },
  },
});
const synced = (overrides: Partial<FolderSyncStatus> = {}): FolderSyncStatus => ({
  folderId: 'git:p',
  state: 'idle',
  localFiles: 3,
  localDirectories: 1,
  globalFiles: 3,
  globalDirectories: 1,
  needTotalItems: 0,
  needBytes: 0,
  receiveOnlyChangedFiles: 0,
  peer: { deviceId: 'HOME', completion: 100, needItems: 0, needBytes: 0, remoteState: 'valid' },
  ...overrides,
});

describe('HomeGitHandoverService', () => {
  let service: HomeGitHandoverService;
  let vm: GitCoordinatorRecord;
  let calls: string[];
  let directory: string;
  let root: string;
  let database: ReturnType<typeof createTestDatabase>;
  const host = {
    handoverBegin: jest.fn(),
    handoverPhase: jest.fn(),
    handoverComplete: jest.fn(),
    handoverRenew: jest.fn(),
    handoverAbort: jest.fn(),
    gitCoordinatorStatus: jest.fn(),
    gitCoordinatorIndex: jest.fn(),
    syncRemoteNeedThrough: jest.fn(),
    syncDevice: jest.fn(),
    syncScan: jest.fn(),
    syncOverride: jest.fn(),
    syncStatus: jest.fn(),
  };
  const files = {
    device: jest.fn(),
    folderConfiguration: jest.fn(),
    rescan: jest.fn(),
    status: jest.fn(),
    updateFolder: jest.fn(),
    removeFolder: jest.fn(),
    ensureFolder: jest.fn(),
    folderPath: jest.fn(),
    waitForComplete: jest.fn(),
    revertLocalChanges: jest.fn(),
    override: jest.fn(),
  };
  const guard = { install: jest.fn(), remove: jest.fn(), protectBranches: jest.fn() };
  const indexes = { save: jest.fn(), replace: jest.fn() };
  const git = { refreshIndexFromHead: jest.fn() };
  const log = (entry: string) => async () => {
    calls.push(entry);
  };
  const context = (
    record: GitCoordinatorRecord,
    signal = new AbortController().signal,
  ): HomeGitTransitionContext => ({
    projectId: 'p',
    remoteId: 'r',
    remoteName: 'vm-01',
    record,
    writeId: 'hw-1',
    signal,
  });

  beforeEach(async () => {
    jest.resetAllMocks();
    database = createTestDatabase();
    const owners = new GitOwnerStore(database.db);
    calls = [];
    vm = vmOwned();
    directory = await mkdtemp(join(tmpdir(), 'home-git-handover-'));
    root = join(directory, 'project');
    await mkdir(join(root, '.git', 'refs', 'heads'), { recursive: true });
    await mkdir(join(root, '.git', 'objects', 'ab'), { recursive: true });
    await writeFile(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(join(root, '.git', 'refs', 'heads', 'main'), 'abcd\n');
    await writeFile(join(root, '.git', 'objects', 'ab', 'cd'), 'object');
    host.handoverBegin.mockImplementation(async (_r, _p, { id }) => {
      calls.push('begin');
      vm = { ...vm, transition: { kind: 'handover', id, phase: 'draining', lease: 1 } };
      return structuredClone(vm);
    });
    host.handoverPhase.mockImplementation(async (_r, _p, { phase, writeId }) => {
      calls.push(`phase:${phase}`);
      const transition = vm.transition as Extract<GitTransition, { kind: 'handover' }>;
      if (phase === 'draining') transition.sequences = { 'code:p': 4, 'git:p': 9 };
      else if (phase !== 'published') transition.phase = phase;
      else {
        vm = { ...vm, owner: 'home', generation: vm.generation + 1 };
        vm.homeWrites[writeId] = 1;
        transition.phase = 'published';
      }
      return structuredClone(vm);
    });
    host.handoverComplete.mockImplementation(async () => {
      calls.push('complete');
      vm = { ...vm, transition: null };
      return structuredClone(vm);
    });
    host.handoverAbort.mockImplementation(async () => {
      calls.push('abort');
      vm = { ...vm, transition: null };
      return structuredClone(vm);
    });
    host.handoverRenew.mockResolvedValue(undefined);
    host.gitCoordinatorStatus.mockImplementation(async () => ({
      ...structuredClone(vm),
      worktreeBranches: ['lane-1'],
    }));
    host.gitCoordinatorIndex.mockResolvedValue(Buffer.from('DIRC'));
    host.syncRemoteNeedThrough.mockResolvedValue([]);
    host.syncOverride.mockImplementation(log('vm:override'));
    host.syncStatus.mockResolvedValue(synced());
    host.syncDevice.mockResolvedValue({ deviceId: 'VM' });
    host.syncScan.mockResolvedValue(undefined);
    files.device.mockReturnValue({ deviceId: 'HOME' });
    files.rescan.mockResolvedValue(undefined);
    files.status.mockResolvedValue(synced());
    files.folderConfiguration.mockResolvedValue({ paused: false, type: 'sendonly', devices: [] });
    files.folderPath.mockResolvedValue(root);
    files.updateFolder.mockImplementation(async (_id, { type }) => calls.push(`home:${type}`));
    files.waitForComplete.mockImplementation(log('settle'));
    guard.install.mockImplementation(async () => {
      calls.push('guard-on');
      return null;
    });
    guard.remove.mockImplementation(async () => {
      calls.push('guard-off');
      return { removed: true, indexRefreshed: null, warning: null };
    });
    guard.protectBranches.mockImplementation(async () => {
      calls.push('protect');
      return null;
    });
    indexes.save.mockImplementation(log('index-save'));
    indexes.replace.mockImplementation(log('index-install'));
    const commit = owners.commitSettled.bind(owners);
    jest.spyOn(owners, 'commitSettled').mockImplementation((id, record) => {
      commit(id, record);
      calls.push(`cache:${owners.get(id)}:${owners.generation(id)}`);
    });
    git.refreshIndexFromHead.mockImplementation(log('index-from-head'));
    jest.mocked(refsDigest).mockResolvedValue('refs');
    jest.mocked(exportIndexSnapshot).mockResolvedValue(Buffer.from('DIRC'));
    const module = await Test.createTestingModule({
      providers: [
        HomeGitHandoverService,
        FolderPairs,
        { provide: RemoteHostClient, useValue: host },
        { provide: FileSyncService, useValue: files },
        { provide: HomeGitGuardService, useValue: guard },
        { provide: GitCoordinatorIndexService, useValue: indexes },
        { provide: GitOwnerStore, useValue: owners },
        { provide: GitService, useValue: git },
        { provide: ProcessExecutor, useValue: { run: jest.fn().mockResolvedValue({}) } },
        {
          provide: RemoteLiveSyncService,
          useValue: { runExclusive: (_id: string, work: () => Promise<unknown>) => work() },
        },
        { provide: RemoteFileSyncService, useValue: { gitReceiverReady: jest.fn() } },
        { provide: FILE_SYNC_PATHS, useValue: createProductionFileSyncPaths(directory) },
        {
          provide: HOME_GIT_HANDOVER_TIMINGS,
          useValue: {
            ...DEFAULT_HOME_GIT_HANDOVER_TIMINGS,
            barrierPollMs: 1,
            retryMs: 1,
            renewMs: 5,
          },
        },
      ],
    }).compile();
    service = module.get(HomeGitHandoverService);
  });
  afterEach(async () => {
    database.sqlite.close();
    await rm(directory, { recursive: true, force: true });
  });

  const finish = [
    'guard-off',
    'protect',
    'index-save',
    'index-install',
    'complete',
    'cache:home:1',
  ];
  const flip = ['phase:vm-receiving', 'phase:home-sending', 'home:sendonly', 'phase:published'];

  it('runs C1–C4 receiver first and caches home ownership only after handoverComplete', async () => {
    const started = jest.fn();
    const begin = host.handoverBegin.getMockImplementation()!;
    host.handoverBegin.mockImplementation(async (...args) => {
      expect(started).toHaveBeenCalledWith(args[2].id);
      return begin(...args);
    });
    await service.handover({ ...context(vmOwned()), started });
    expect(calls).toEqual(['begin', 'phase:draining', ...flip, ...finish]);
    expect(host.handoverPhase).toHaveBeenCalledWith(
      'r',
      'p',
      expect.objectContaining({ phase: 'published', writeId: 'hw-1' }),
    );
    expect(guard.protectBranches).toHaveBeenCalledWith('p', 'r', ['lane-1']);
    expect(indexes.save).toHaveBeenCalledWith('p', Buffer.from('DIRC'), expect.any(Function));
    expect(vm).toMatchObject({ owner: 'home', generation: 1, homeWrites: { 'hw-1': 1 } });
  });

  it.each([
    ['draining', flip],
    ['vm-receiving', flip.slice(1)],
    ['home-sending', flip.slice(2)],
    ['published', []],
  ] as const)('resumes a handover found in phase %s and finishes forward', async (phase, rest) => {
    vm = handover(phase);
    await service.handover(context(structuredClone(vm)));
    expect(calls).toEqual([...rest, ...finish]);
  });

  it('waits for VM Git processes to drain before the VM guard and sequences', async () => {
    host.handoverPhase.mockRejectedValueOnce(refused('GIT_VM_HELD'));
    await service.handover(context(vmOwned()));
    expect(calls.slice(0, 3)).toEqual(['begin', 'phase:draining', 'phase:vm-receiving']);
    expect(host.handoverPhase.mock.calls[0][2]).toMatchObject({ phase: 'draining' });
  });

  it('waits for VM changes up to the recorded sequences, but not for items that failed here', async () => {
    host.syncRemoteNeedThrough.mockImplementation(async (_r, folderId: string) => {
      calls.push(`need:${folderId}`);
      return folderId === 'code:p' && calls.filter((call) => call === 'need:code:p').length < 2
        ? ['src/app.ts', 'logs/denied.log']
        : ['logs/denied.log'];
    });
    files.status.mockResolvedValue({ fileErrors: [{ path: 'logs/denied.log', error: 'denied' }] });
    vm = handover('draining');
    await service.handover(context(structuredClone(vm)));
    expect(host.syncRemoteNeedThrough).toHaveBeenCalledWith('r', 'code:p', 'HOME', 4);
    expect(host.syncRemoteNeedThrough).toHaveBeenCalledWith('r', 'git:p', 'HOME', 9);
    expect(calls.indexOf('phase:vm-receiving')).toBe(calls.lastIndexOf('need:git:p') + 1);
    expect(calls.filter((call) => call === 'need:code:p')).toHaveLength(2);
  });

  it('reverts the idle Git folder here once while VM items are pending, and passes after they arrive', async () => {
    // Syncthing answers the revert first; the items arrive three polls later.
    let pollsAfterRevert = -1;
    files.revertLocalChanges.mockImplementation(async (_id: string, beforeSend: () => void) => {
      beforeSend();
      pollsAfterRevert = 0;
    });
    host.syncRemoteNeedThrough.mockImplementation(async (_r, folderId: string) => {
      if (folderId !== 'git:p') return [];
      if (pollsAfterRevert >= 0) pollsAfterRevert += 1;
      return pollsAfterRevert <= 3 ? ['objects/ab/cd'] : [];
    });
    files.status.mockResolvedValue(synced({ receiveOnlyChangedFiles: 2, fileErrors: [] }));
    vm = handover('draining');
    await service.handover(context(structuredClone(vm)));
    expect(files.revertLocalChanges).toHaveBeenCalledTimes(1);
    expect(files.revertLocalChanges).toHaveBeenCalledWith('git:p', expect.any(Function));
    expect(pollsAfterRevert).toBe(4);
    expect(calls).toEqual([...flip, ...finish]);
  });

  it('keeps receiver drift when the supervisor cancels during the Revert sender read', async () => {
    const supervisor = new AbortController();
    const reason = new Error('The supervisor stopped');
    vm = handover('draining');
    host.syncRemoteNeedThrough.mockImplementation(async (_r, folderId: string) =>
      folderId === 'git:p' ? ['refs/heads/deleted'] : [],
    );
    files.status.mockResolvedValue(synced({ receiveOnlyChangedDeletes: 1 }));
    host.syncStatus.mockImplementationOnce(async () => {
      supervisor.abort(reason);
      return synced();
    });

    await expect(service.handover(context(structuredClone(vm), supervisor.signal))).rejects.toBe(
      reason,
    );
    expect(files.revertLocalChanges).not.toHaveBeenCalled();
    expect(host.handoverAbort).toHaveBeenCalledTimes(1);
    expect(vm.owner).toBe('vm');
  });

  it('renews the lease while it waits before the flip', async () => {
    host.syncRemoteNeedThrough.mockImplementation(async () =>
      host.handoverRenew.mock.calls.length ? [] : ['src/app.ts'],
    );
    vm = handover('draining');
    await service.handover(context(structuredClone(vm)));
    expect(host.handoverRenew).toHaveBeenCalledWith('r', 'p', {
      expectedGeneration: 0,
      transitionId: 'h1',
    });
  });

  it('leaves a blocked handover when its renewal reports the handover was superseded', async () => {
    vm = handover('draining');
    host.syncRemoteNeedThrough.mockResolvedValue(['src/app.ts']);
    host.handoverRenew.mockRejectedValue(refused('GIT_HOME_WRITE_SUPERSEDED'));
    const superseded = jest.fn();
    await expect(service.handover({ ...context(vm), superseded })).rejects.toMatchObject({
      hostCode: 'GIT_HOME_WRITE_SUPERSEDED',
    });
    expect(superseded).toHaveBeenCalledTimes(1);
    expect(host.handoverAbort).not.toHaveBeenCalled();
    expect(guard.remove).not.toHaveBeenCalled();
  });

  it('renews after the flip with the published generation until handover completes', async () => {
    jest.useFakeTimers();
    vm = handover('draining');
    let releaseSending!: () => void;
    let releaseComplete!: () => void;
    const sending = new Promise<void>((resolve) => (releaseSending = resolve));
    const completing = new Promise<void>((resolve) => (releaseComplete = resolve));
    const runPhase = host.handoverPhase.getMockImplementation()!;
    const complete = host.handoverComplete.getMockImplementation()!;
    host.handoverPhase.mockImplementation(async (...args) => {
      if (args[2].phase === 'home-sending') await sending;
      return runPhase(...args);
    });
    host.handoverComplete.mockImplementation(async (...args) => {
      await completing;
      return complete(...args);
    });
    const work = service.handover(context(structuredClone(vm)));
    try {
      await jest.advanceTimersByTimeAsync(5);
      expect(vm.transition?.phase).toBe('vm-receiving');
      expect(host.handoverRenew).toHaveBeenLastCalledWith('r', 'p', {
        expectedGeneration: 0,
        transitionId: 'h1',
      });
      releaseSending();
      await jest.advanceTimersByTimeAsync(5);
      expect(vm.transition?.phase).toBe('published');
      expect(host.handoverRenew).toHaveBeenLastCalledWith('r', 'p', {
        expectedGeneration: 1,
        transitionId: 'h1',
      });
      releaseComplete();
      await work;
      const renewals = host.handoverRenew.mock.calls.length;
      await jest.advanceTimersByTimeAsync(10);
      expect(host.handoverRenew).toHaveBeenCalledTimes(renewals);
    } finally {
      releaseSending();
      releaseComplete();
      jest.useRealTimers();
      await work;
    }
  });

  it('renews the lease of the new handover after a reread', async () => {
    vm = handover('draining');
    const renewed = (id: string) =>
      host.handoverRenew.mock.calls.some(([, , fence]) => fence.transitionId === id);
    host.syncRemoteNeedThrough.mockImplementation(async () =>
      renewed((vm.transition as { id: string }).id) ? [] : ['src/app.ts'],
    );
    host.handoverPhase.mockImplementationOnce(async () => {
      // The VM ended h1's lease and a new handover h2 now drains.
      vm = {
        ...vm,
        transition: {
          kind: 'handover',
          id: 'h2',
          phase: 'draining',
          lease: 2,
          sequences: { 'code:p': 5, 'git:p': 10 },
        },
      };
      throw refused('GIT_GENERATION_MISMATCH');
    });
    await service.handover(context(structuredClone(vm)));
    expect(host.handoverRenew).toHaveBeenLastCalledWith('r', 'p', {
      expectedGeneration: 0,
      transitionId: 'h2',
    });
  });

  it.each([
    ['for VM changes', ['begin', 'phase:draining', 'abort']],
    ['for VM Git to exit', ['begin', 'abort']],
  ])(
    'aborts before the flip when the supervisor goes away while waiting %s',
    async (wait, expected) => {
      const supervisor = new AbortController();
      if (wait === 'for VM changes')
        host.syncRemoteNeedThrough.mockImplementation(async () => {
          supervisor.abort();
          return [];
        });
      else
        host.handoverPhase.mockImplementationOnce(async () => {
          supervisor.abort();
          throw refused('GIT_VM_HELD');
        });
      await expect(service.handover(context(vmOwned(), supervisor.signal))).rejects.toThrow();
      expect(calls).toEqual(expected);
    },
  );

  it('finishes forward after the flip even when the supervisor is gone', async () => {
    const supervisor = new AbortController();
    supervisor.abort();
    vm = handover('vm-receiving');
    await service.handover(context(structuredClone(vm), supervisor.signal));
    expect(calls).toEqual([...flip.slice(1), ...finish]);
    expect(host.handoverAbort).not.toHaveBeenCalled();
  });

  it('rereads the VM record after a refused retry and continues from its phase', async () => {
    const publish = host.handoverPhase.getMockImplementation()!;
    host.handoverPhase.mockImplementationOnce(async (...args) => {
      await publish(...args);
      throw refused('GIT_GENERATION_MISMATCH');
    });
    vm = handover('home-sending');
    await service.handover(context(structuredClone(vm)));
    expect(calls).toEqual(['home:sendonly', 'phase:published', ...finish]);
  });

  it('steps down guard first, settles, rebuilds the index, and caches the VM generation last', async () => {
    const reclaimed = { ...vmOwned(), generation: 4 };
    await service.stepDown(context(reclaimed));
    expect(calls).toEqual([
      'guard-on',
      'home:receiveonly',
      'settle',
      'index-from-head',
      'cache:vm:4',
    ]);
    expect(existsSync(join(directory, '.devchain', 'backups'))).toBe(false);
    expect(files.override).not.toHaveBeenCalled();
    expect(host.syncOverride).not.toHaveBeenCalled();
  });

  it.each(['device lookup', 'folder removal', 'folder creation'] as const)(
    'stops a replaced repair during %s and lets the successor reuse the backup',
    async (stage) => {
      const replacement = new AbortController();
      const settled = jest.fn();
      const reclaimed = { ...vmOwned(), generation: 4 };
      files.status.mockResolvedValue(synced({ state: 'error' }));
      let entered!: () => void;
      const held = new Promise<void>((resolve) => (entered = resolve));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const pause = async () => {
        entered();
        await gate;
      };
      if (stage === 'device lookup') {
        host.syncDevice.mockImplementationOnce(async () => {
          await pause();
          return { deviceId: 'old-peer' };
        });
      } else if (stage === 'folder removal') files.removeFolder.mockImplementationOnce(pause);
      else files.ensureFolder.mockImplementationOnce(pause);
      const old = service.stepDown({
        ...context(reclaimed, replacement.signal),
        startedAt: 1000,
        settled,
      });
      await held;
      replacement.abort();
      release();
      await expect(old).rejects.toMatchObject({ name: 'AbortError' });
      expect(files.removeFolder).toHaveBeenCalledTimes(stage === 'device lookup' ? 0 : 1);
      expect(files.ensureFolder).toHaveBeenCalledTimes(stage === 'folder creation' ? 1 : 0);
      expect(host.syncOverride).not.toHaveBeenCalled();
      expect(files.waitForComplete).not.toHaveBeenCalled();
      expect(git.refreshIndexFromHead).not.toHaveBeenCalled();
      expect(settled).not.toHaveBeenCalled();
      expect(calls).toEqual(['guard-on']);

      await service.stepDown({ ...context(reclaimed), startedAt: 1000, settled });
      expect(files.ensureFolder).toHaveBeenLastCalledWith(
        expect.objectContaining({ peerDeviceId: 'VM' }),
      );
      expect(await readdir(join(directory, '.devchain', 'backups', 'git', 'p'))).toEqual([
        '1970-01-01T00-00-01-000Z',
      ]);
      expect(exportIndexSnapshot).toHaveBeenCalledTimes(1);
      expect(settled).toHaveBeenCalledTimes(1);
      expect(calls.at(-1)).toBe('cache:vm:4');
    },
  );

  it('skips the initial guard when replacement interrupts folder inspection', async () => {
    const replacement = new AbortController();
    files.folderConfiguration.mockImplementationOnce(async () => {
      replacement.abort();
      return { type: 'sendonly' };
    });
    await expect(service.stepDown(context(vmOwned(), replacement.signal))).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(guard.install).not.toHaveBeenCalled();
    expect(files.rescan).not.toHaveBeenCalled();
    expect(host.syncScan).not.toHaveBeenCalled();
  });

  it('skips index refresh when replacement interrupts the repaired guard', async () => {
    const replacement = new AbortController();
    files.status.mockResolvedValue(synced({ state: 'error' }));
    guard.install.mockResolvedValueOnce(null).mockImplementationOnce(async () => {
      replacement.abort();
      return null;
    });
    await expect(service.stepDown(context(vmOwned(), replacement.signal))).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(guard.install).toHaveBeenCalledTimes(2);
    expect(git.refreshIndexFromHead).not.toHaveBeenCalled();
  });

  it('uses the committed queue and discards a late settlement after replacement', async () => {
    const replacement = new AbortController();
    const runInTarget = jest.fn(async (work: () => Promise<void>) => work());
    const settled = jest.fn();
    files.waitForComplete.mockImplementationOnce(async () => replacement.abort());
    await expect(
      service.stepDown({
        ...context({ ...vmOwned(), generation: 4 }),
        signal: replacement.signal,
        runInTarget,
        settled,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(runInTarget).toHaveBeenCalledTimes(1);
    expect(settled).not.toHaveBeenCalled();
    expect(calls).toEqual(['guard-on', 'home:receiveonly']);
  });

  it('backs up divergent Git before going receive-only and overriding from the VM', async () => {
    jest.mocked(refsDigest).mockResolvedValue('changed by an unshimmed git');
    const backups = join(directory, '.devchain', 'backups', 'git', 'p');
    files.updateFolder.mockImplementation(async (_id, { type }) => {
      const [backup] = await readdir(backups);
      expect(existsSync(join(backups, backup, 'refs', 'heads', 'main'))).toBe(true);
      expect(existsSync(join(backups, backup, 'objects', 'ab', 'cd'))).toBe(true);
      calls.push(`home:${type} after backup`);
    });
    await service.stepDown(context({ ...vmOwned(), generation: 4 }));
    expect(calls).toEqual([
      'guard-on',
      'home:receiveonly after backup',
      'vm:override',
      'settle',
      'index-from-head',
      'cache:vm:4',
    ]);
    expect(host.syncOverride).toHaveBeenCalledWith('r', 'git:p', {
      expectedGeneration: 4,
      transitionId: null,
    });
  });

  it('preserves the index of superseded Git even when the refs match and a retry is needed', async () => {
    const reclaimed = {
      ...context({ ...vmOwned(), generation: 4 }),
      preserveSuperseded: true,
      startedAt: 1_000,
    };
    files.waitForComplete.mockRejectedValueOnce(new Error('connection lost'));
    await expect(service.stepDown(reclaimed)).rejects.toThrow('connection lost');
    await service.stepDown(reclaimed);

    const backups = join(directory, '.devchain', 'backups', 'git', 'p');
    expect(await readdir(backups)).toEqual(['1970-01-01T00-00-01-000Z']);
    expect(refsDigest).toHaveBeenCalledTimes(1);
    expect(exportIndexSnapshot).toHaveBeenCalledTimes(1);
    expect(host.syncOverride).toHaveBeenCalledTimes(2);
  });

  it('reverts receive-only Git changes only after the VM index has fully arrived', async () => {
    await service.stepDown(context({ ...vmOwned(), generation: 4 }));
    const options = files.waitForComplete.mock.calls[0][1] as WaitForCompleteOptions;
    files.status.mockResolvedValue(synced({ receiveOnlyChangedFiles: 2 }));
    host.syncStatus.mockResolvedValueOnce(synced({ peer: null }));
    await options.receiver();
    expect(files.revertLocalChanges).not.toHaveBeenCalled();
    host.syncStatus.mockResolvedValueOnce(synced());
    await options.receiver();
    expect(files.revertLocalChanges).toHaveBeenCalledWith('git:p', expect.any(Function));
  });
});
