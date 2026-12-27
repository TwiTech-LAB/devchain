import { RemoteRoutineScheduler } from '../sync/remote-routine-scheduler.service';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import type { GitCoordinatorRecord, GitFence } from '../git-coordinator/git-coordinator.dto';
import { GitOwnerStore } from '../git-owner.store';
import type { HomeGitRecovery } from '../git-writes/home-git-recovery.service';
import {
  DEFAULT_HOME_GIT_WRITE_TIMINGS,
  HomeGitWriteService,
} from '../git-writes/home-git-write.service';
import { HomeGitWriteStore } from '../git-writes/home-git-write.store';
import { join } from 'node:path';
import {
  InvalidManagedExclusionsError,
  type FileSyncManagedExclusionsStore,
} from '../../file-sync/file-sync-managed-exclusions.store';
import {
  FileSyncService,
  FileSyncTimeoutError,
  FileSyncUnavailableError,
} from '../../file-sync/file-sync.service';
import { shareFolderId, shareId } from '../../file-sync/share-paths';
import type { HomeGitGuardService } from '../../file-sync/home-git-guard.service';
import { FakeFileSyncService } from '../../file-sync/testing/fake-file-sync.service';
import type { SyncFolderPatch } from '../../file-sync/file-sync.dto';
import type { RemoteOperation } from '../../storage/models/domain.models';
import { ChildProcessExecutor } from '../../terminal/services/process-executor/child-process-executor';
import { FakeProcessExecutor } from '../../terminal/services/process-executor/fake-process-executor';
import type { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import { FileSyncHandoff } from './file-sync-handoff';
import type { RemoteHostClient } from './remote-host.client';
import type { RemoteOperationStepRun } from './remote-operation.types';
import { FolderPair } from '../sync/folder-pair';
import { FakeFolderPairSide } from '../sync/testing/fake-folder-pair-side';

const operation = { id: 'op-1', remoteId: 'r1', projectId: 'p1' } as RemoteOperation;
const databases: ReturnType<typeof createTestDatabase>['sqlite'][] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

/** In-memory stand-in mirroring the store's empty-selection-clears contract. */
class FakeManagedExclusionsStore {
  readonly projects = new Map<string, string[]>();

  get(projectId: string): string[] {
    return this.projects.get(projectId) ?? [];
  }

  set(projectId: string, patterns: string[] | null): string[] {
    if (patterns === null || patterns.length === 0) this.projects.delete(projectId);
    else this.projects.set(projectId, patterns);
    return this.get(projectId);
  }
}

function setup(git = false) {
  const { db, sqlite } = createTestDatabase();
  databases.push(sqlite);
  const owner = new GitOwnerStore(db);
  const home = new FakeFileSyncService();
  const peer = new FakeFileSyncService();
  if (git) home.gitProjects.add('p1');
  const guard = {
    install: jest.fn(async (): Promise<string | null> => null),
    remove: jest.fn(async () => ({ removed: false, indexRefreshed: null, warning: null })),
    reinstall: jest.fn(async (): Promise<string | null> => null),
  };
  const managed = new FakeManagedExclusionsStore();
  const calls: string[] = [];
  const homeSide = new FakeFolderPairSide(home);
  const vmSide = new FakeFolderPairSide(peer);
  const updateVm = vmSide.update.bind(vmSide);
  const vm = Object.assign(vmSide, {
    update: jest.fn(async (id: string, patch: SyncFolderPatch, fence?: GitFence) => {
      calls.push(`host ${id} ${JSON.stringify(patch)}`);
      await updateVm(id, patch, fence);
    }),
    status: jest.fn(vmSide.status.bind(vmSide)),
    scan: jest.fn(vmSide.scan.bind(vmSide)),
    revert: jest.fn(vmSide.revert.bind(vmSide)),
    override: jest.fn(vmSide.override.bind(vmSide)),
    remove: jest.fn(vmSide.remove.bind(vmSide)),
  });
  const host = {
    syncFolderExists: jest.fn(async (_r: string, id: string) => peer.folders.has(id)),
    syncRemoteNeed: jest.fn(async (_r: string, id: string, device: string) =>
      peer.remoteNeed(id, device),
    ),
    removeGitGuard: jest.fn(async () => ({ removed: false })),
    installGitGuard: jest.fn(async (): Promise<{ warning: string | null }> => ({ warning: null })),
    syncDevice: jest.fn(async () => peer.device()),
    syncPeer: jest.fn(async (_r: string, device: { deviceId: string }) => {
      await peer.addPeer({ deviceId: device.deviceId, address: 'tcp://home:22000' });
    }),
    syncFolders: jest.fn(async (_r: string, request) => peer.ensureFolder(request)),
    syncForceCopyBackup: jest.fn(async (_r: string, request) => peer.forceCopyBackup(request)),
    syncShareBackup: jest.fn(async (_r: string, request) => peer.shareBackup(request)),
    syncShareFolder: jest.fn(async (_r: string, request) => peer.ensureShareFolder(request)),
    gitCoordinatorStatus: jest.fn(async () => vmRecord()),
    gitCoordinatorRecord: jest.fn(async () => vmRecord()),
    gitCoordinatorClose: jest.fn(async () => vmRecord()),
  };
  const update = home.updateFolder.bind(home);
  const vmRecord = (): GitCoordinatorRecord => ({
    owner: owner.get('p1'),
    generation: owner.generation('p1'),
    homeName: 'pc',
    homeWrites: {},
    checkpoint: null,
    vmHolds: {},
    transition: null,
  });
  jest.spyOn(home, 'updateFolder').mockImplementation(async (id, patch) => {
    calls.push(`home ${id} ${JSON.stringify(patch)}`);
    await update(id, patch);
  });
  const writes = new HomeGitWriteStore(db);
  const listBackups = jest.fn(async (): Promise<HomeGitRecovery[]> => []);
  const executor = new FakeProcessExecutor();
  const stepDown = jest.fn();
  const homeGit = new HomeGitWriteService(
    { getRemote: async () => ({ name: 'VM' }) } as never,
    {} as never,
    host as never,
    home as never,
    {} as never,
    executor,
    writes,
    { stepDown } as never,
    owner,
    { list: listBackups } as never,
    DEFAULT_HOME_GIT_WRITE_TIMINGS,
    { for: jest.fn() },
    new RemoteRoutineScheduler(),
  );
  const hasPendingRecovery = jest.spyOn(homeGit, 'hasPendingRecovery');
  const handoff = new FileSyncHandoff(
    home as unknown as FileSyncService,
    host as unknown as RemoteHostClient,
    managed as unknown as FileSyncManagedExclusionsStore,
    guard as unknown as HomeGitGuardService,
    executor,
    owner,
    homeGit,
    { for: () => new FolderPair({ home: homeSide, vm }, owner) },
  );
  const reports: Record<string, unknown>[] = [];
  const run: RemoteOperationStepRun = {
    operation,
    details: {},
    progress: async (patch) => {
      Object.assign(run.details, patch);
      reports.push(patch);
    },
  };
  return {
    home,
    peer,
    host,
    vm,
    handoff,
    run,
    calls,
    reports,
    managed,
    guard,
    owner,
    vmRecord,
    hasPendingRecovery,
    stepDown,
    writes,
    listBackups,
  };
}

describe('FileSyncHandoff', () => {
  // Injected statuses and fake timers exercise the unsafe boundary without a daemon.
  it.each(['files', 'directories', 'sender busy', 'receiver busy'] as const)(
    'does not Revert during reset until the barrier holds (%s)',
    async (gap) => {
      jest.useFakeTimers();
      try {
        const { home, peer, vm, handoff, run } = setup();
        peer.receiveOnlyChanges.set('code:p1', { count: 1, sample: ['drift'] });
        let ready = false;
        const homeStatus = home.status.bind(home);
        jest.spyOn(home, 'status').mockImplementation(async (id, device) => ({
          ...(await homeStatus(id, device)),
          ...(!ready && gap === 'sender busy' && { state: 'scanning' }),
        }));
        vm.status.mockImplementation(async (id, device) => ({
          ...(await peer.status(id, device)),
          ...(!ready && gap === 'files' && { globalFiles: 0 }),
          ...(!ready && gap === 'directories' && { globalDirectories: 0 }),
          ...(!ready && gap === 'receiver busy' && { state: 'scanning' }),
        }));
        const copy = handoff.initial(run, 'p1');
        await jest.advanceTimersByTimeAsync(0);
        expect(vm.status).toHaveBeenCalled();
        expect(vm.revert).not.toHaveBeenCalled();
        ready = true;
        await jest.advanceTimersByTimeAsync(10);
        expect(vm.revert).toHaveBeenCalledWith('code:p1', undefined, expect.any(Function));
        await jest.advanceTimersByTimeAsync(10);
        await copy;
      } finally {
        jest.useRealTimers();
      }
    },
  );

  // The in-memory service retains actual records; spies cover only durable/network boundaries.
  it.each(['home', 'vm'] as const)(
    'rebuilds both kinds from %s, recording backups and replacements before destructive effects',
    async (source) => {
      const { home, peer, host, vm, handoff, run, managed, guard } = setup();
      const loser = source === 'home' ? peer : home;
      const winner = source === 'home' ? home : peer;
      run.details.forceSync = { source, kinds: ['code', 'git'], custom: 'preserved' };
      managed.set('p1', ['(?d)/generated']);
      home.setIgnores('p1', ['(?d)/logs']);
      loser.receiveOnlyChanges.set('code:p1', {
        count: 201,
        sample: Array.from({ length: 200 }, (_, i) => `code-${i}`),
      });
      loser.receiveOnlyChanges.set('git:p1', { count: 2, sample: ['HEAD', 'refs/heads/main'] });
      const progress = run.progress;
      run.progress = jest.fn(async (patch, options) => {
        if (patch.forceSync) expect(options).toEqual({ durable: true });
        await progress(patch);
      });
      const remove = home.removeFolder.bind(home);
      jest.spyOn(home, 'removeFolder').mockImplementation(async (id) => {
        expect(run.details.forceSync).toMatchObject({
          verified: false,
          backups: [
            {
              side: source === 'home' ? 'vm' : 'home',
              kind: 'code',
              path: expect.stringContaining('/op-1/code'),
            },
            {
              side: source === 'home' ? 'vm' : 'home',
              kind: 'git',
              path: expect.stringContaining('/op-1/git'),
            },
          ],
        });
        expect(guard.remove).toHaveBeenCalledWith('p1', { refreshIndex: false });
        expect(host.removeGitGuard).toHaveBeenCalledWith(
          'r1',
          'p1',
          {},
          { expectedGeneration: 0, transitionId: null },
        );
        await remove(id);
      });
      const revert = loser.revertLocalChanges.bind(loser);
      jest.spyOn(loser, 'revertLocalChanges').mockImplementation(async (id) => {
        expect(run.details.forceSync).toMatchObject({
          replaced: { count: 203, sample: expect.arrayContaining(['code-0']) },
        });
        expect(source === 'home' ? home.override : vm.override).toHaveBeenCalled();
        await revert(id);
      });
      jest.spyOn(home, 'override');
      const initialFolders = jest.spyOn(home, 'initialFolders');
      await handoff.forceCopy(run, 'p1', source, ['code', 'git']);
      expect(initialFolders).not.toHaveBeenCalled();
      expect(run.details.forceSync).toMatchObject({
        source,
        custom: 'preserved',
        verified: true,
        replaced: { count: 203 },
      });
      expect(
        (run.details.forceSync as { replaced: { sample: string[] } }).replaced.sample,
      ).toHaveLength(200);
      for (const kind of ['code', 'git']) {
        expect(winner.folders.get(`${kind}:p1`)).toMatchObject({ type: 'sendonly', paused: false });
        expect(winner.folders.get(`${kind}:p1`)?.backupPath).toBeUndefined();
        expect(loser.folders.get(`${kind}:p1`)).toMatchObject({
          type: 'receiveonly',
          paused: false,
          backupPath: expect.stringContaining(`/op-1/${kind}`),
        });
        expect(winner.folders.get(`${kind}:p1`)?.ignores).toEqual(
          kind === 'code' ? ['/.git', '(?d)/generated', '(?d)/logs'] : ['*.lock', '/worktrees'],
        );
      }
    },
  );

  it('waits for the source index before Override in a force copy', async () => {
    jest.useFakeTimers();
    try {
      const { home, peer, vm, handoff, run } = setup();
      let indexed = false;
      vm.status.mockImplementation(async (id, device) => ({
        ...(await peer.status(id, device)),
        globalFiles: indexed ? 1 : 0,
      }));
      const override = jest.spyOn(home, 'override');
      const copy = handoff.forceCopy(run, 'p1', 'home', ['code']);
      await jest.advanceTimersByTimeAsync(0);
      expect(vm.status).toHaveBeenCalled();
      expect(override).not.toHaveBeenCalled();
      expect(vm.revert).not.toHaveBeenCalled();
      indexed = true;
      await jest.advanceTimersByTimeAsync(500);
      await copy;
      expect(override).toHaveBeenCalledWith('code:p1');
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(['backups', 'replaced'] as const)(
    'fails a durable %s checkpoint before its destructive effects',
    async (checkpoint) => {
      const { home, vm, handoff, run, guard } = setup();
      const remove = jest.spyOn(home, 'removeFolder');
      const progress = run.progress;
      run.progress = async (patch, options) => {
        if (patch.forceSync && checkpoint in (patch.forceSync as object)) {
          expect(options).toEqual({ durable: true });
          throw new Error('details unavailable');
        }
        await progress(patch);
      };
      await expect(handoff.forceCopy(run, 'p1', 'home', ['code'])).rejects.toThrow(
        'details unavailable',
      );
      if (checkpoint === 'backups') {
        expect(remove).not.toHaveBeenCalled();
        expect(vm.remove).not.toHaveBeenCalled();
        expect(guard.remove).not.toHaveBeenCalled();
      }
      expect(vm.revert).not.toHaveBeenCalled();
    },
  );

  it('repeats the entire rebuild on Retry and tolerates missing records', async () => {
    const { home, vm, handoff, run } = setup();
    const remove = jest.spyOn(home, 'removeFolder');
    vm.override.mockRejectedValueOnce(new Error('lost answer'));
    await expect(handoff.forceCopy(run, 'p1', 'vm', ['code'])).rejects.toThrow('lost answer');
    expect(run.details.forceSync).toMatchObject({ verified: false });
    await handoff.forceCopy(run, 'p1', 'vm', ['code']);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(vm.remove).toHaveBeenCalledTimes(2);
    expect(vm.scan).toHaveBeenCalledTimes(3);
    expect(run.details.forceSync).toMatchObject({ verified: true });
  });

  // One failed folder must stop the other before the step fails, or its Revert overlaps Retry.
  it('drains every folder before a failed force copy returns', async () => {
    const { home, vm, handoff, run } = setup();
    home.receiveOnlyChanges.set('code:p1', { count: 1, sample: ['loser-only.txt'] });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let statusHeld!: () => void;
    const holding = new Promise<void>((resolve) => (statusHeld = resolve));
    const scans = new Map<string, number>();
    vm.scan.mockImplementation(async (id: string) => {
      scans.set(id, (scans.get(id) ?? 0) + 1);
      if (id !== 'git:p1' || scans.get(id) !== 2) return;
      await holding;
      throw new Error('lost git scan answer');
    });
    const status = vm.status.getMockImplementation()!;
    let senderReads = 0;
    vm.status.mockImplementation(async (id, device, options) => {
      const value = await status(id, device, options);
      // The completion poll reads the sender first, followed by Revert's sender read.
      if (id === 'code:p1' && device && scans.get(id) === 2 && ++senderReads === 2) {
        statusHeld();
        await held;
      }
      return value;
    });
    let stopped!: () => void;
    const stopping = new Promise<void>((resolve) => (stopped = resolve));
    const wait = home.waitForComplete.bind(home);
    jest.spyOn(home, 'waitForComplete').mockImplementation((id, options) => {
      if (id === 'code:p1') options.signal?.addEventListener('abort', stopped, { once: true });
      return wait(id, options);
    });
    const revert = jest.spyOn(home, 'revertLocalChanges');
    let settled = false;
    const copy = handoff.forceCopy(run, 'p1', 'vm', ['code', 'git']).finally(() => {
      settled = true;
    });
    await stopping;
    expect(settled).toBe(false);
    release();
    await expect(copy).rejects.toThrow();
    expect(revert).not.toHaveBeenCalled();
    expect(run.details.forceSync).toMatchObject({ verified: false });
  });

  it('keeps receiver drift when Connect is cancelled during the Revert sender read', async () => {
    const { home, peer, vm, handoff, run } = setup();
    peer.receiveOnlyChanges.set('code:p1', { count: 1, sample: ['receiver-drift'] });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const reading = new Promise<void>((resolve) => (started = resolve));
    const status = home.status.bind(home);
    let senderReads = 0;
    jest.spyOn(home, 'status').mockImplementation(async (...args) => {
      if (++senderReads === 2) {
        started();
        await held;
      }
      return status(...args);
    });

    const cancelled = expect(handoff.initial(run, 'p1')).rejects.toThrow(
      'The Connect was cancelled.',
    );
    await reading;
    handoff.interrupt(run.operation.id);
    release();
    await cancelled;
    expect(vm.revert).not.toHaveBeenCalled();
    expect(peer.receiveOnlyChanges.has('code:p1')).toBe(true);
  });

  // A Revert already sent cannot be stopped; its poll must still end before the step fails.
  it('waits for a Revert in flight when the same poll loses its sender read', async () => {
    const { home, vm, handoff, run } = setup();
    home.receiveOnlyChanges.set('code:p1', { count: 1, sample: ['loser-only.txt'] });
    let reverting!: () => void;
    const revertStarted = new Promise<void>((resolve) => (reverting = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const events: string[] = [];
    const scans = new Map<string, number>();
    vm.scan.mockImplementation(async (id: string) => {
      scans.set(id, (scans.get(id) ?? 0) + 1);
      if (id !== 'git:p1' || scans.get(id) !== 2) return;
      await revertStarted;
      throw new Error('lost git scan answer');
    });
    const status = vm.status.getMockImplementation()!;
    let senderFailed = false;
    vm.status.mockImplementation(async (id: string, device?: string) => {
      // The code sender read inside the wait; it fails after the Git lane has failed.
      if (id === 'code:p1' && device && scans.get('code:p1') === 2 && !senderFailed) {
        senderFailed = true;
        await revertStarted;
        await new Promise((resolve) => setTimeout(resolve, 10));
        throw new Error('lost sender status');
      }
      return status(id, device);
    });
    const revert = home.revertLocalChanges.bind(home);
    jest.spyOn(home, 'revertLocalChanges').mockImplementation(async (id) => {
      events.push('revert started');
      reverting();
      await held;
      await revert(id);
      events.push('revert completed');
    });
    let settled = false;
    const copy = handoff.forceCopy(run, 'p1', 'vm', ['code', 'git']).finally(() => {
      settled = true;
      events.push('force copy ended');
    });
    await revertStarted;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(senderFailed).toBe(true);
    expect(settled).toBe(false);
    release();
    await expect(copy).rejects.toThrow();
    expect(events).toEqual(['revert started', 'revert completed', 'force copy ended']);
  });

  it('keeps the earlier replacement report when Retry finds the loser converged', async () => {
    const { home, handoff, run } = setup();
    home.receiveOnlyChanges.set('code:p1', { count: 2, sample: ['a.txt', 'b.txt'] });
    const status = home.status.bind(home);
    let finalReads = 0;
    jest.spyOn(home, 'status').mockImplementation(async (id, device, options) => {
      if (options?.allErrors && ++finalReads === 1) throw new Error('lost final status');
      return status(id, device, options);
    });
    await expect(handoff.forceCopy(run, 'p1', 'vm', ['code'])).rejects.toThrow('lost final status');
    expect(home.receiveOnlyChanges.has('code:p1')).toBe(false);
    await handoff.forceCopy(run, 'p1', 'vm', ['code']);
    expect(run.details.forceSync).toMatchObject({
      verified: true,
      replaced: { count: 2, sample: ['a.txt', 'b.txt'] },
    });
  });

  it.each([
    'receiver files',
    'sender files',
    'folder error',
    'receive-only changes',
    'receive-only deletions',
    'receive-only symlinks',
    'incomplete',
    'other folder fails',
    'transient',
  ] as const)('checks %s after the force-copy wait', async (failure) => {
    const { home, peer, vm, handoff, run } = setup();
    let afterWait = false;
    const wait = home.waitForComplete.bind(home);
    jest.spyOn(home, 'waitForComplete').mockImplementation(async (id, options) => {
      const result = await wait(id, options);
      afterWait = true;
      return result;
    });
    const failures = Array.from({ length: 4 }, (_, i) => ({
      path: `failed-${i}`,
      error: 'disk full',
    }));
    vm.status.mockImplementation(async (id, device) => ({
      ...(await peer.status(id, device)),
      ...(afterWait && failure === 'receiver files' && { errors: 4, fileErrors: failures }),
      ...(afterWait && failure === 'folder error' && { error: 'folder path missing' }),
      ...(afterWait && failure === 'receive-only changes' && { receiveOnlyChangedFiles: 1 }),
      ...(afterWait && failure === 'receive-only deletions' && { receiveOnlyChangedDeletes: 1 }),
      ...(afterWait && failure === 'receive-only symlinks' && { receiveOnlyChangedSymlinks: 1 }),
      ...(afterWait && failure === 'incomplete' && { localFiles: 0 }),
      ...(afterWait && failure === 'other folder fails' && id === 'code:p1' && { localFiles: 0 }),
      ...(afterWait &&
        failure === 'other folder fails' &&
        id === 'git:p1' && { errors: 4, fileErrors: failures }),
      ...(afterWait &&
        failure === 'transient' && {
          errors: 1,
          fileErrors: [
            { path: 'changing', error: 'file modified but not rescanned; will try again later' },
          ],
        }),
    }));
    const status = home.status.bind(home);
    jest.spyOn(home, 'status').mockImplementation(async (id, device) => ({
      ...(await status(id, device)),
      ...(afterWait && failure === 'sender files' && { errors: 4, fileErrors: failures }),
    }));
    const copy = handoff.forceCopy(
      run,
      'p1',
      'home',
      failure === 'other folder fails' ? ['code', 'git'] : ['code'],
    );
    if (failure === 'transient') {
      await copy;
      expect(run.details.forceSync).toMatchObject({ verified: true });
    } else {
      const error = await copy.catch((error: unknown) => error);
      expect(error).toMatchObject({ code: 'FORCE_SYNC_INCOMPLETE' });
      if (failure === 'receiver files' || failure === 'other folder fails') {
        expect((error as Error).message).toContain('failed-2: disk full');
        expect((error as Error).message).not.toContain('failed-3');
      }
      expect(run.details.forceSync).toMatchObject({ verified: false });
    }
  });

  /** Marks the moment the force-copy wait has returned, for checks of the verification reads. */
  function afterForceCopyWait(home: ReturnType<typeof setup>['home']) {
    const state = { done: false };
    const wait = home.waitForComplete.bind(home);
    jest.spyOn(home, 'waitForComplete').mockImplementation(async (id, options) => {
      const result = await wait(id, options);
      state.done = true;
      return result;
    });
    return state;
  }

  it.each(['home', 'vm'] as const)(
    'reads again while the %s side scans after the force-copy wait',
    async (side) => {
      const { home, peer, vm, handoff, run } = setup();
      const waited = afterForceCopyWait(home);
      let scans = 2;
      let reads = 0;
      const scanning = <T extends { state: string }>(status: T): T => {
        if (!waited.done) return status;
        reads += 1;
        if (scans === 0) return status;
        scans -= 1;
        return { ...status, state: 'scanning' };
      };
      if (side === 'vm') {
        vm.status.mockImplementation(async (id, device) => scanning(await peer.status(id, device)));
      } else {
        const status = home.status.bind(home);
        jest
          .spyOn(home, 'status')
          .mockImplementation(async (id, device) => scanning(await status(id, device)));
      }

      await handoff.forceCopy(run, 'p1', 'home', ['code']);

      expect(run.details.forceSync).toMatchObject({ verified: true });
      expect(reads).toBe(3);
    },
  );

  it('fails the force copy when a side still scans at the wait limit', async () => {
    const { home, peer, vm, handoff, run } = setup();
    const waited = afterForceCopyWait(home);
    const now = Date.now.bind(Date);
    let offset = 0;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now() + offset);
    let reads = 0;
    vm.status.mockImplementation(async (id, device) => {
      const status = await peer.status(id, device);
      if (!waited.done) return status;
      reads += 1;
      // The second read happens after the copy's whole wait limit.
      if (reads === 2) offset = 31 * 60_000;
      return { ...status, state: 'scanning' as const };
    });
    try {
      const error = await handoff
        .forceCopy(run, 'p1', 'home', ['code'])
        .catch((error: unknown) => error);

      expect(error).toMatchObject({ code: 'FORCE_SYNC_INCOMPLETE' });
      expect(reads).toBe(2);
      expect(run.details.forceSync).toMatchObject({ verified: false });
    } finally {
      clock.mockRestore();
    }
  });

  it('reads each side once to report a failed force-copy wait', async () => {
    const { home, peer, vm, handoff, run } = setup();
    let failed = false;
    jest.spyOn(home, 'waitForComplete').mockImplementation(async () => {
      failed = true;
      throw new Error('The copy did not finish in time.');
    });
    let reads = 0;
    vm.status.mockImplementation(async (id, device) => {
      const status = await peer.status(id, device);
      if (!failed) return status;
      reads += 1;
      return { ...status, state: 'scanning' as const };
    });

    const error = await handoff
      .forceCopy(run, 'p1', 'home', ['code'])
      .catch((error: unknown) => error);

    expect(error).toMatchObject({ code: 'FORCE_SYNC_INCOMPLETE' });
    expect(reads).toBe(1);
  });

  it.each(['home', 'vm'] as const)(
    're-creates missing connected records after a verified copy from %s',
    async (source) => {
      const { home, peer, handoff, run, guard } = setup();
      await expect(handoff.restoreConnected(run, 'p1', ['code', 'git'])).rejects.toMatchObject({
        code: 'FORCE_SYNC_NOT_VERIFIED',
      });
      await handoff.forceCopy(run, 'p1', source, ['code', 'git']);
      home.folders.clear();
      peer.folders.clear();
      guard.install.mockResolvedValueOnce('guard unsupported');
      await handoff.restoreConnected(run, 'p1', ['code', 'git']);
      for (const side of [home, peer]) {
        expect(side.folders.get('code:p1')).toMatchObject({ type: 'sendreceive', paused: false });
        expect(side.folders.get('git:p1')).toMatchObject({
          type: side === home ? 'receiveonly' : 'sendonly',
          paused: false,
          ignores: ['*.lock', '/hooks', '/index', '/worktrees'],
        });
        for (const folder of side.folders.values()) expect(folder.backupPath).toBeUndefined();
      }
      expect(run.details.guardWarning).toBe('guard unsupported');
    },
  );

  it('excludes saved home/VM conflicts, counts an old-mtime new copy and reuses the baseline after transfer Retry', async () => {
    const { home, peer, host, handoff, run } = setup();
    record(home, 'sendonly');
    record(peer, 'receiveonly');
    const root = mkdtempSync(join(tmpdir(), 'devchain-merge-baseline-'));
    const homeOld = 'home.sync-conflict-old.txt';
    const vmOld = 'vm.sync-conflict-old.txt';
    const newCopy = 'new.sync-conflict-local-time.txt';
    try {
      home.codeRoots.set('p1', root);
      writeFileSync(join(root, homeOld), 'before Connect');
      peer.remoteNeeds.set('code:p1', {
        total: 2,
        deleted: 0,
        sample: [],
        conflictPaths: [vmOld],
        conflictsOverCap: false,
      });
      const baseline = jest.spyOn(home, 'conflictBaseline');
      const complete = home.waitForComplete.bind(home);
      jest.spyOn(home, 'waitForComplete').mockImplementation(async (id, options) => {
        expect(run.details.fileSyncConflictBaseline).toEqual({
          baselineOverCap: false,
          paths: expect.arrayContaining([homeOld, vmOld]),
        });
        for (const name of [vmOld, newCopy]) {
          writeFileSync(join(root, name), 'transferred');
          utimesSync(join(root, name), 1, 1);
        }
        return complete(id, options);
      });
      const conflicts = jest
        .spyOn(home, 'conflicts')
        .mockRejectedValueOnce(new Error('after transfer'));
      await expect(handoff.initial(run, 'p1')).rejects.toThrow('after transfer');
      const retry: RemoteOperationStepRun = {
        ...run,
        details: structuredClone(run.details),
        progress: async (patch) => void Object.assign(retry.details, patch),
      };
      await handoff.initial(retry, 'p1');
      expect(retry.details.fileSyncConflicts).toEqual({ total: 1, sample: [newCopy] });
      expect(baseline).toHaveBeenCalledTimes(1);
      expect(host.syncRemoteNeed).toHaveBeenCalledTimes(1);
      expect(conflicts).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['home', 'VM', 'union', 'overlap'] as const)(
    'records a complete or over-cap %s baseline without truncation',
    async (source) => {
      const { home, peer, handoff, run } = setup();
      record(home, 'sendonly');
      record(peer, 'receiveonly');
      jest.spyOn(home, 'conflictBaseline').mockResolvedValue(
        source === 'home'
          ? { baselineOverCap: true }
          : {
              baselineOverCap: false,
              paths:
                source === 'union' || source === 'overlap'
                  ? Array.from({ length: 600 }, (_, index) => `home-${index}`)
                  : [],
            },
      );
      peer.remoteNeeds.set('code:p1', {
        total: 0,
        deleted: 0,
        sample: [],
        conflictPaths:
          source === 'union' || source === 'overlap'
            ? Array.from(
                { length: 600 },
                (_, index) => `${source === 'overlap' ? 'home' : 'vm'}-${index}`,
              )
            : [],
        conflictsOverCap: source === 'VM',
      });
      await handoff.initial(run, 'p1');
      if (source === 'overlap') {
        expect(run.details.fileSyncConflictBaseline).toMatchObject({ baselineOverCap: false });
        expect((run.details.fileSyncConflictBaseline as { paths: string[] }).paths).toHaveLength(
          600,
        );
      } else {
        expect(run.details.fileSyncConflictBaseline).toEqual({ baselineOverCap: true });
        expect(run.details.fileSyncConflicts).toMatchObject({ baselineOverCap: true });
      }
    },
  );

  function record(side: FakeFileSyncService, type: 'sendonly' | 'receiveonly') {
    side.folders.set('code:p1', { type, paused: true, peerDeviceId: 'peer', ignores: [] });
  }

  it.each([
    [false, false, 'reset'],
    [true, false, 'reset'],
    [false, true, 'reset'],
    [true, true, 'merge'],
  ] as const)(
    'selects %s/%s pre-existing records as %s, before changing folders',
    async (homeExists, hostExists, mode) => {
      const { home, peer, host, handoff, run } = setup();
      if (homeExists) record(home, 'sendonly');
      if (hostExists) record(peer, 'receiveonly');
      const progress = run.progress;
      run.progress = jest.fn(async (patch, options) => {
        if (patch.fileSyncMode) {
          expect(options).toEqual({ durable: true });
          expect(host.syncFolders).not.toHaveBeenCalled();
          expect(home.folders.has('code:p1')).toBe(homeExists);
          expect(peer.folders.has('code:p1')).toBe(hostExists);
        }
        await progress(patch);
      });
      const wait = jest.spyOn(home, 'waitForComplete');
      await handoff.initial(run, 'p1');
      expect(run.details.fileSyncMode).toBe(mode);
      expect(home.folders.get('code:p1')?.type).toBe(mode === 'merge' ? 'sendreceive' : 'sendonly');
      expect(peer.folders.get('code:p1')?.type).toBe(
        mode === 'merge' ? 'sendreceive' : 'receiveonly',
      );
      expect(wait).toHaveBeenCalledWith(
        'code:p1',
        expect.objectContaining({
          symmetric: mode === 'merge',
          requireNoReceiveOnlyChanges: mode === 'reset',
        }),
      );
    },
  );

  it('fails existence errors without saving a mode or changing folders', async () => {
    const { home, host, handoff, run } = setup();
    host.syncFolderExists.mockRejectedValueOnce(new Error('host status 502'));
    const ensure = jest.spyOn(home, 'ensureFolder');
    await expect(handoff.initial(run, 'p1')).rejects.toThrow('host status 502');
    expect(run.details.fileSyncMode).toBeUndefined();
    expect(ensure).not.toHaveBeenCalled();
    expect(host.syncFolders).not.toHaveBeenCalled();
  });

  it.each(['merge', 'reset'] as const)(
    'reverts only receive-only folders in initial %s mode',
    async (mode) => {
      const { home, peer, vm, handoff, run } = setup(true);
      if (mode === 'merge') {
        record(home, 'sendonly');
        record(peer, 'receiveonly');
      }
      for (const id of ['code:p1', 'git:p1'])
        peer.receiveOnlyChanges.set(id, { count: 1, sample: ['drift'] });
      await handoff.initial(run, 'p1');
      expect(vm.revert.mock.calls.map(([id]) => id).sort()).toEqual(
        mode === 'merge' ? ['git:p1'] : ['code:p1', 'git:p1'],
      );
    },
  );

  it.each(['mode', 'vmEdits'] as const)(
    'fails the %s checkpoint before its folder effects',
    async (checkpoint) => {
      const { home, peer, host, handoff, run } = setup();
      record(home, 'sendonly');
      record(peer, 'receiveonly');
      const progress = run.progress;
      run.progress = jest.fn(async (patch, options) => {
        if (patch[checkpoint === 'mode' ? 'fileSyncMode' : 'vmEdits']) {
          expect(options).toEqual({ durable: true });
          throw new Error('details storage failed');
        }
        await progress(patch);
      });
      const ensure = jest.spyOn(home, 'ensureFolder');
      await expect(handoff.initial(run, 'p1')).rejects.toThrow('details storage failed');
      expect(ensure).not.toHaveBeenCalled();
      expect(home.folders.get('code:p1')).toMatchObject({ type: 'sendonly', paused: true });
      if (checkpoint === 'mode') expect(host.syncFolders).not.toHaveBeenCalled();
      else expect(host.syncRemoteNeed).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['scan', 'after transfer'] as const)(
    'Retry after %s reuses mode and the original VM-edit report',
    async (failure) => {
      const { home, peer, host, vm, handoff, run } = setup(true);
      record(home, 'sendonly');
      record(peer, 'receiveonly');
      const report = {
        total: 3,
        deleted: 1,
        sample: [{ path: 'gone.txt', deleted: true }],
        conflictPaths: [],
        conflictsOverCap: false,
      };
      peer.remoteNeeds.set('code:p1', report);
      vm.scan.mockImplementationOnce(async () => {
        expect(peer.folders.get('code:p1')).toMatchObject({ type: 'sendreceive', paused: false });
        expect(home.folders.get('code:p1')).toMatchObject({ type: 'sendonly', paused: true });
        if (failure === 'scan') throw new Error('after VM scan');
      });
      const need = host.syncRemoteNeed.getMockImplementation()!;
      host.syncRemoteNeed.mockImplementation(async (...args) => {
        expect(home.folders.get('code:p1')?.paused).toBe(true);
        expect(vm.scan).toHaveBeenCalled();
        return need(...args);
      });
      const conflicts = jest.spyOn(home, 'conflicts');
      if (failure === 'after transfer')
        conflicts.mockRejectedValueOnce(new Error('conflict walk failed'));
      await expect(handoff.initial(run, 'p1')).rejects.toThrow(
        failure === 'scan' ? 'after VM scan' : 'conflict walk failed',
      );
      expect(run.details.fileSyncMode).toBe('merge');
      const baseline = run.details.fileSyncConflictBaseline;
      host.syncFolderExists.mockRejectedValue(new Error('must not reselect'));
      if (failure === 'after transfer')
        peer.remoteNeeds.set('code:p1', {
          total: 0,
          deleted: 0,
          sample: [],
          conflictPaths: [],
          conflictsOverCap: false,
        });
      const retryRun: RemoteOperationStepRun = {
        ...run,
        details: structuredClone(run.details),
        progress: async (patch) => void Object.assign(retryRun.details, patch),
      };
      await handoff.initial(retryRun, 'p1');
      expect(retryRun.details.vmEdits).toEqual(report);
      expect(retryRun.details.fileSyncConflictBaseline).toEqual(
        baseline ?? { baselineOverCap: false, paths: [] },
      );
      expect(host.syncFolderExists).toHaveBeenCalledTimes(1);
      expect(host.syncRemoteNeed).toHaveBeenCalledTimes(1);
      expect(home.folders.get('git:p1')).toMatchObject({ type: 'sendonly' });
      expect(peer.folders.get('git:p1')).toMatchObject({ type: 'receiveonly' });
      expect(retryRun.details.fileSyncConflicts).toEqual({ total: 0, sample: [] });
    },
  );

  // The host calls and fake folder state prove ordering without running Syncthing.
  it('removes the VM guard before folder changes and keeps the removal across Retry', async () => {
    const { home, host, handoff, run } = setup(true);
    host.removeGitGuard.mockResolvedValueOnce({ removed: true });
    host.syncDevice.mockRejectedValueOnce(new Error('pair failed'));
    const ensure = jest.spyOn(home, 'ensureFolder');

    await expect(handoff.initial(run, 'p1')).rejects.toThrow('pair failed');
    expect(run.details.vmGuardRemoved).toBe(true);
    expect(ensure).not.toHaveBeenCalled();

    await handoff.initial(run, 'p1');
    expect(host.removeGitGuard).toHaveBeenCalledWith(
      'r1',
      'p1',
      {},
      { expectedGeneration: 0, transitionId: null },
    );
    expect(run.details.vmGuardRemoved).toBe(true);
    expect(host.removeGitGuard.mock.invocationCallOrder[1]).toBeLessThan(
      ensure.mock.invocationCallOrder[0],
    );
  });

  it('fails initial before any folder change when guard removal fails, and can Retry', async () => {
    const { home, host, handoff, run } = setup(true);
    host.removeGitGuard.mockRejectedValueOnce(new Error('hooks are read-only'));
    const ensure = jest.spyOn(home, 'ensureFolder');

    await expect(handoff.initial(run, 'p1')).rejects.toThrow('hooks are read-only');
    expect(host.syncDevice).not.toHaveBeenCalled();
    expect(ensure).not.toHaveBeenCalled();
    expect(run.details.vmGuardRemoved).toBeUndefined();

    await handoff.initial(run, 'p1');
    expect(home.folders.get('git:p1')).toMatchObject({ paused: false });
  });

  it.each([null, 'VM git guard skipped: core.hooksPath is set'])(
    'installs the VM guard after both copies are paused and records warning %p',
    async (warning) => {
      const { home, peer, host, handoff, run } = setup(true);
      await handoff.initial(run, 'p1');
      host.installGitGuard.mockImplementationOnce(async () => {
        for (const id of ['code:p1', 'git:p1']) {
          expect(peer.folders.get(id)).toMatchObject({ type: 'receiveonly', paused: true });
          expect(home.folders.get(id)).toMatchObject({ type: 'sendonly', paused: true });
        }
        return { warning };
      });

      await handoff.flipToHome(run, 'p1', false);

      expect(host.installGitGuard).toHaveBeenCalledWith(
        'r1',
        'p1',
        { homeName: hostname(), reason: 'disconnect' },
        { expectedGeneration: 0, transitionId: null },
      );
      expect(run.details).toMatchObject({
        vmGuardWarning: warning,
        vmGuardInstalled: warning === null,
      });
    },
  );

  it('keeps cleanup ownership when VM guard installation fails after a partial write', async () => {
    const { host, handoff, run } = setup(true);
    await handoff.initial(run, 'p1');
    const progress = jest.spyOn(run, 'progress');
    host.installGitGuard.mockImplementationOnce(async () => {
      // A throttled marker could be lost if home stops here, so it must be durable first.
      expect(progress).toHaveBeenLastCalledWith({ vmGuardInstalled: true }, { durable: true });
      throw new Error('second hook failed');
    });

    await expect(handoff.flipToHome(run, 'p1', false)).rejects.toThrow('second hook failed');
    expect(run.details.vmGuardInstalled).toBe(true);
  });

  it('refuses to proceed with a code-only copy when Git became unavailable after track release', async () => {
    const { handoff, run, home, peer } = setup();
    run.details.hasTracks = true;
    await expect(handoff.initial(run, 'p1')).rejects.toMatchObject({
      code: 'TRACKS_NEED_GIT_SYNC',
    });
    expect(home.folders.size).toBe(0);
    expect(peer.folders.size).toBe(0);
  });

  it('refuses a missing VM Git share before closing admission or pausing folders', async () => {
    const { handoff, run, host, peer } = setup(true);
    run.details.hasTracks = true;
    await handoff.initial(run, 'p1');
    await handoff.flipToHost(run, 'p1');
    await peer.removeFolder('git:p1');

    await expect(handoff.final(run, 'p1')).rejects.toMatchObject({
      code: 'TRACKS_NEED_GIT_SYNC',
      message: expect.stringMatching(/restore the Git share.*retry/i),
    });
    expect(host.gitCoordinatorClose).not.toHaveBeenCalled();
    expect(run.details.fileSyncPaused).toBeUndefined();
    expect(peer.folders.has('git:p1')).toBe(false);
  });

  it('shares every folder paused, unpauses the receiver first and reports completion', async () => {
    const { home, peer, handoff, run, calls, reports } = setup();

    await handoff.initial(run, 'p1');

    for (const id of ['code:p1']) {
      expect(home.folders.get(id)).toMatchObject({ type: 'sendonly', paused: false });
      expect(peer.folders.get(id)).toMatchObject({ type: 'receiveonly', paused: false });
    }
    expect(calls).toEqual(['host code:p1 {"paused":false}', 'home code:p1 {"paused":false}']);
    expect(reports.at(-1)).toEqual({
      fileSync: {
        folders: {
          'code:p1': { completion: 100, needItems: 0, needBytes: 0 },
        },
      },
    });
  });

  it('makes code two-way while connected and pauses the home-owned layout on disconnect', async () => {
    const { handoff, run, calls } = setup();
    await handoff.initial(run, 'p1');
    calls.length = 0;

    await handoff.flipToHost(run, 'p1');
    await handoff.flipToHome(run, 'p1', false);

    expect(calls).toEqual([
      'host code:p1 {"type":"sendreceive"}',
      'home code:p1 {"type":"sendreceive"}',
      'host code:p1 {"type":"receiveonly","paused":true}',
      'home code:p1 {"type":"sendonly","paused":true}',
    ]);
  });

  it('changes only home on a forced flip and its cancellation', async () => {
    const { handoff, run, host, vm, home, peer, calls, guard } = setup(true);
    await handoff.initial(run, 'p1');
    calls.length = 0;
    vm.update.mockClear();
    host.syncDevice.mockClear();
    host.removeGitGuard.mockClear();
    guard.remove.mockClear();

    await handoff.flipToHome(run, 'p1', true);

    expect(calls).toEqual([
      'home code:p1 {"type":"sendonly","paused":true}',
      'home git:p1 {"type":"sendonly","paused":true}',
    ]);
    expect(run.details.vmGuardSkipped).toContain('VM guard skipped');
    expect(guard.remove).toHaveBeenCalledWith('p1', { refreshIndex: true });

    await handoff.flipBackToHost('r1', 'p1', true);

    expect(vm.update).not.toHaveBeenCalled();
    expect(host.syncDevice).not.toHaveBeenCalled();
    expect(host.gitCoordinatorStatus).not.toHaveBeenCalled();
    expect(host.installGitGuard).not.toHaveBeenCalled();
    expect(host.removeGitGuard).not.toHaveBeenCalled();
    expect(home.folders.get('code:p1')).toMatchObject({ type: 'sendreceive', paused: false });
    expect(home.folders.get('git:p1')).toMatchObject({ type: 'receiveonly', paused: false });
    expect(peer.folders.get('git:p1')).toMatchObject({ type: 'receiveonly', paused: false });
    expect(guard.reinstall).toHaveBeenCalledWith('p1', 'r1');
  });

  it('deletes leftover syncthing temp files at home on a normal and a forced disconnect', async () => {
    const { home, handoff, run } = setup();
    const root = mkdtempSync(join(tmpdir(), 'devchain-flip-home-'));
    try {
      writeFileSync(join(root, '.syncthing.app.ts.tmp'), 'partial');
      writeFileSync(join(root, 'app.ts'), 'kept');
      mkdirSync(join(root, '.git', 'objects'), { recursive: true });
      writeFileSync(join(root, '.git', '.syncthing.index.tmp'), 'partial');
      home.codeRoots.set('p1', root);
      await handoff.initial(run, 'p1');

      await handoff.flipToHome(run, 'p1', false);

      expect(existsSync(join(root, '.syncthing.app.ts.tmp'))).toBe(false);
      expect(existsSync(join(root, '.git', '.syncthing.index.tmp'))).toBe(false);

      writeFileSync(join(root, '~syncthing~forced.tmp'), 'partial');

      await handoff.flipToHome(run, 'p1', true);

      expect(existsSync(join(root, '~syncthing~forced.tmp'))).toBe(false);
      expect(existsSync(join(root, 'app.ts'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('never fails the flip when the temp-file cleanup cannot even start', async () => {
    const { home, handoff, run, guard } = setup();
    await handoff.initial(run, 'p1');
    // The cleanup absorbs its own walk errors; only a failed root lookup reaches the flip.
    jest.spyOn(home, 'folderPath').mockRejectedValue(new Error('project root unknown'));

    await expect(handoff.flipToHome(run, 'p1', true)).resolves.toBeUndefined();

    expect(guard.remove).toHaveBeenCalledWith('p1', { refreshIndex: true });
  });

  it('reports a guard skip warning from the connect flip in the operation details', async () => {
    const { handoff, run, guard, reports } = setup(true);
    guard.install.mockResolvedValueOnce('Git guard skipped: core.hooksPath is set');
    await handoff.initial(run, 'p1');

    await handoff.flipToHost(run, 'p1');

    expect(reports).toContainEqual({ guardWarning: 'Git guard skipped: core.hooksPath is set' });
  });

  it('reports no guard warning when the guard installs cleanly', async () => {
    const { handoff, run, reports } = setup(true);
    await handoff.initial(run, 'p1');

    await handoff.flipToHost(run, 'p1');

    expect(reports).not.toContainEqual(
      expect.objectContaining({ guardWarning: expect.anything() }),
    );
  });

  it('stops sharing at home even when the remote cannot be reached, and says why', async () => {
    const { home, handoff, run, vm } = setup();
    await handoff.initial(run, 'p1');
    vm.remove.mockRejectedValue(new Error('remote offline'));

    await expect(handoff.removeFolders('r1', 'p1')).resolves.toBe('remote offline');
    expect(home.folders.size).toBe(0);
  });

  it('installs the union of the user ignores and the managed exclusions on both sides', async () => {
    const { home, peer, handoff, run, managed } = setup();
    home.setIgnores('p1', ['(?d)venv']);
    managed.set('p1', ['/state/db', '/state/uploads']);

    await handoff.initial(run, 'p1');

    const expected = ['/.git', '/state/db', '/state/uploads', '(?d)venv'];
    expect(home.folders.get('code:p1')?.ignores).toEqual(expected);
    expect(peer.folders.get('code:p1')?.ignores).toEqual(expected);
    expect(home.getIgnores('p1')).toEqual(['(?d)venv']);
  });

  it('does not duplicate a managed pattern the user already ignores', async () => {
    const { home, peer, handoff, run, managed } = setup();
    home.setIgnores('p1', ['/state/db']);
    managed.set('p1', ['/state/db']);

    await handoff.initial(run, 'p1');

    expect(home.folders.get('code:p1')?.ignores).toEqual(['/.git', '/state/db']);
    expect(peer.folders.get('code:p1')?.ignores).toEqual(['/.git', '/state/db']);
  });

  it('re-installs the union on both sides paused before the final sync unpauses', async () => {
    const { home, peer, handoff, run, calls, managed } = setup();
    await handoff.initial(run, 'p1');
    managed.set('p1', ['/state/db']);
    await handoff.flipToHost(run, 'p1');
    home.setIgnores('p1', [...home.getIgnores('p1'), '(?d)/vm-output']);
    calls.length = 0;

    await handoff.final(run, 'p1');

    const expected = ['/.git', '/state/db', ...home.getIgnores('p1')];
    expect(home.folders.get('code:p1')).toMatchObject({ type: 'sendreceive', paused: false });
    expect(peer.folders.get('code:p1')).toMatchObject({ type: 'sendreceive', paused: false });
    expect(home.folders.get('code:p1')?.ignores).toEqual(expected);
    expect(peer.folders.get('code:p1')?.ignores).toEqual(expected);
    expect(calls).toEqual(['host code:p1 {"paused":false}', 'home code:p1 {"paused":false}']);
  });

  it('records that final paused the folders before pausing them, so a cancel can unpause', async () => {
    const { home, peer, vm, handoff, run, reports } = setup();
    await handoff.initial(run, 'p1');
    await handoff.flipToHost(run, 'p1');
    reports.length = 0;
    vm.update.mockRejectedValueOnce(new Error('unpause failed'));

    await expect(handoff.final(run, 'p1')).rejects.toThrow('unpause failed');

    expect(reports[0]).toEqual({ fileSyncPaused: true });
    expect(peer.folders.get('code:p1')).toMatchObject({ paused: true });
    expect(home.folders.get('code:p1')).toMatchObject({ paused: true });
  });

  // Unit orchestration is enough to prove failure precedes all sync side effects.
  it.each(['initial', 'final'] as const)(
    '%s refuses corrupt exclusions before pairing or sharing',
    async (phase) => {
      const { home, host, handoff, run, managed, calls } = setup();
      const ensure = jest.spyOn(home, 'ensureFolder');
      jest.spyOn(managed, 'get').mockImplementation(() => {
        throw new InvalidManagedExclusionsError();
      });

      await expect(handoff[phase](run, 'p1')).rejects.toMatchObject({
        code: 'FILE_SYNC_MANAGED_EXCLUSIONS_INVALID',
      });
      expect(ensure).not.toHaveBeenCalled();
      expect(host.syncDevice).not.toHaveBeenCalled();
      expect(host.syncFolders).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
    },
  );

  it('fails the step with the missing-binary reason when Syncthing is not running', async () => {
    const reason = 'Syncthing was not found on PATH or in ~/.devchain/bin.';
    const { run, owner } = setup();
    const fileSync = new FileSyncService(
      { getConnection: () => null, getState: () => ({ error: reason }) } as never,
      {} as never,
      {} as never,
      { get: () => [] } as never,
    );
    const handoff = new FileSyncHandoff(
      fileSync,
      {
        removeGitGuard: async () => ({ removed: false }),
        syncFolderExists: async () => false,
      } as unknown as RemoteHostClient,
      new FakeManagedExclusionsStore() as unknown as FileSyncManagedExclusionsStore,
      {} as HomeGitGuardService,
      new FakeProcessExecutor(),
      owner,
      {} as never,
      { for: jest.fn() },
    );
    const error = await handoff.initial(run, 'p1').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(FileSyncUnavailableError);
    expect((error as Error).message).toContain(reason);
  });
});

// Unit orchestration owns the per-kind direction order, rollback and failure policies.
describe('split git handoffs', () => {
  it('installs distinct ignore lists and changes git receiver first before installing the guard', async () => {
    const { home, peer, handoff, run, calls, guard, managed, owner, vmRecord } = setup(true);
    owner.commitSettled('p1', { ...vmRecord(), owner: 'home' });
    home.setIgnores('p1', ['!/.git', '!/data', 'node_modules']);
    managed.set('p1', ['/data']);
    await handoff.initial(run, 'p1');
    expect(home.folders.get('code:p1')?.ignores).toEqual([
      '/.git',
      '/data',
      '!/.git',
      '!/data',
      'node_modules',
    ]);
    expect(peer.folders.get('git:p1')?.ignores).toEqual(['*.lock', '/worktrees']);
    expect(home.folders.get('git:p1')?.ignores).toEqual(['*.lock', '/worktrees']);
    expect(guard.install).not.toHaveBeenCalled();
    calls.length = 0;
    await handoff.flipToHost(run, 'p1');
    expect(calls.slice(-2)).toEqual([
      'home git:p1 {"type":"receiveonly","ignores":["*.lock","/hooks","/index","/worktrees"]}',
      'host git:p1 {"type":"sendonly","ignores":["*.lock","/hooks","/index","/worktrees"]}',
    ]);
    for (const side of [home, peer]) expect(side.folders.get('code:p1')?.type).toBe('sendreceive');
    expect(guard.install).toHaveBeenCalledWith('p1', 'r1');
  });

  it('scans both code copies, never reverts code, and uses symmetric peer completion on final', async () => {
    const { home, vm, handoff, run } = setup(true);
    await handoff.initial(run, 'p1');
    await handoff.flipToHost(run, 'p1');
    const scan = jest.spyOn(home, 'rescan');
    const revert = jest.spyOn(home, 'revertLocalChanges');
    const wait = jest.spyOn(home, 'waitForComplete');
    for (const id of ['code:p1', 'git:p1'])
      home.receiveOnlyChanges.set(id, { count: 1, sample: ['drift'] });
    jest.spyOn(home, 'status');
    vm.scan.mockClear();
    await handoff.final(run, 'p1');
    expect(scan).toHaveBeenCalledWith('code:p1', expect.any(AbortSignal));
    expect(vm.scan).toHaveBeenCalledWith('code:p1', undefined, undefined, true);
    expect(revert).not.toHaveBeenCalledWith('code:p1');
    expect(revert).toHaveBeenCalledWith('git:p1');
    expect(wait).toHaveBeenCalledWith(
      'code:p1',
      expect.objectContaining({ symmetric: true, requireNoReceiveOnlyChanges: false }),
    );
    expect(wait).toHaveBeenCalledWith(
      'git:p1',
      expect.objectContaining({ symmetric: false, requireNoReceiveOnlyChanges: true }),
    );
    expect(home.status).toHaveBeenCalledWith('code:p1', expect.any(String), {});
  });

  it('closes VM Git admission on Disconnect and waits for PC writes and recovery', async () => {
    jest.useFakeTimers();
    try {
      const { home, peer, host, handoff, run, owner, vmRecord, hasPendingRecovery, calls } =
        setup(true);
      await handoff.initial(run, 'p1');
      await handoff.flipToHost(run, 'p1');
      const oldRevision = owner.revision('p1');
      const ensureHome = jest.spyOn(home, 'ensureFolder');
      host.syncFolders.mockClear();
      calls.length = 0;
      const busy = { ...vmRecord(), owner: 'home' as const, homeWrites: { write: 1 } };
      host.gitCoordinatorClose.mockResolvedValue(busy);
      host.gitCoordinatorStatus.mockResolvedValue(busy);
      const refused = expect(handoff.final(run, 'p1')).rejects.toMatchObject({
        code: 'GIT_RECOVERY_PENDING',
        statusCode: 409,
        message: expect.stringContaining('Cancel the Disconnect'),
      });
      await jest.advanceTimersByTimeAsync(2_000);
      expect(run.details).toMatchObject({ gitAdmissionClosed: true });
      expect(hasPendingRecovery).not.toHaveBeenCalled();
      expect(owner.revision('p1')).toBe(oldRevision);

      // Step-down cleared the saved write while its recovery marker was still pending.
      const reclaimed = {
        ...vmRecord(),
        generation: busy.generation + 1,
        supersededWrites: { write: { generation: busy.generation, at: 1 } },
      };
      hasPendingRecovery.mockResolvedValueOnce(true);
      host.gitCoordinatorStatus.mockResolvedValue(reclaimed);
      await jest.advanceTimersByTimeAsync(1_000);
      await refused;
      expect(hasPendingRecovery).toHaveBeenCalledWith('p1', 'r1', reclaimed);
      expect(owner.revision('p1')).toBe(oldRevision);
      expect(run.details.fileSyncPaused).toBeUndefined();
      expect(ensureHome).not.toHaveBeenCalled();
      expect(host.syncFolders).not.toHaveBeenCalled();
      expect(calls).toEqual([]);

      host.gitCoordinatorClose.mockResolvedValue({
        ...busy,
        generation: reclaimed.generation + 1,
        homeWrites: {},
      });
      const final = handoff.final(run, 'p1');
      await jest.advanceTimersByTimeAsync(1_000);
      await final;
      expect(owner.get('p1')).toBe('home');
      expect(await home.folderConfiguration('git:p1')).toMatchObject({ type: 'sendonly' });
      expect(await peer.folderConfiguration('git:p1')).toMatchObject({ type: 'receiveonly' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('fails Disconnect with the busy reason when VM Git does not settle', async () => {
    jest.useFakeTimers();
    try {
      const { host, handoff, run, vmRecord } = setup(true);
      await handoff.initial(run, 'p1');
      const transition = { kind: 'reclaim', id: 'r', phase: 'index', lease: null } as const;
      host.gitCoordinatorClose.mockResolvedValue({ ...vmRecord(), transition });
      host.gitCoordinatorStatus.mockResolvedValue({ ...vmRecord(), transition });
      const final = expect(handoff.final(run, 'p1')).rejects.toMatchObject({
        code: 'GIT_STILL_BUSY',
        message: expect.stringContaining('Git is moving between this PC and the VM'),
      });
      await jest.advanceTimersByTimeAsync(2 * 60_000 + 1_000);
      await final;
    } finally {
      jest.useRealTimers();
    }
  });

  it('refuses disconnect while an explicit settlement still fails on a journaled reclaim', async () => {
    const { handoff, host, owner, vmRecord, writes, stepDown } = setup(true);
    owner.commitSettled('p1', { ...vmRecord(), owner: 'home', generation: 2 });
    host.syncFolderExists.mockResolvedValue(true);
    host.gitCoordinatorStatus.mockResolvedValue({ ...vmRecord(), owner: 'vm', generation: 3 });
    stepDown.mockRejectedValue(new Error('settlement unavailable'));
    for (let i = 0; i < 2; i++) {
      await expect(handoff.prepareGitDisconnect('p1', 'r1', false)).rejects.toMatchObject({
        code: 'GIT_RECOVERY_PENDING',
      });
    }
    expect(stepDown).toHaveBeenCalledTimes(2);
    expect(writes.stepDownStartedAt('p1', 'r1', 3)).toBe(stepDown.mock.calls[0][0].startedAt);
    expect(owner.get('p1')).toBe('home');
  });

  it('refuses the Force sync copy after a VM reclaim with a superseded home write', async () => {
    const { handoff, run, owner, host, vmRecord, writes, guard } = setup(true);
    owner.commitSettled('p1', { ...vmRecord(), owner: 'home', generation: 2 });
    writes.put({
      writeId: 'write-1',
      projectId: 'p1',
      remoteId: 'r1',
      pid: 30,
      processStartTime: 'boot:1',
      generation: 2,
      createdAt: 1,
    });
    host.gitCoordinatorRecord.mockResolvedValue({
      ...vmRecord(),
      owner: 'vm',
      generation: 3,
      forcedReclaim: { fromGeneration: 2, at: 2, homeName: 'pc' },
      supersededWrites: { 'write-1': { generation: 2, at: 2 } },
    });

    await expect(handoff.forceCopy(run, 'p1', 'vm', ['git'])).rejects.toMatchObject({
      code: 'GIT_RECOVERY_PENDING',
      message: expect.stringContaining('Force disconnect'),
    });
    expect(host.gitCoordinatorRecord).toHaveBeenCalledTimes(1);
    expect(owner.generation('p1')).toBe(2);
    expect(owner.get('p1')).toBe('home');
    expect(guard.remove).not.toHaveBeenCalled();
  });

  it('refuses a restore retry with an in-sync owner cache and a pending backup', async () => {
    const { handoff, run, owner, host, vmRecord, listBackups } = setup(true);
    const record = { ...vmRecord(), generation: 3 };
    owner.commitSettled('p1', record);
    host.gitCoordinatorRecord.mockResolvedValue(record);
    listBackups.mockResolvedValue([
      { remoteId: 'r1', pcName: 'pc', time: '1', createdAt: 1, state: 'pending', refs: [] },
    ]);
    run.details.forceSync = { verified: true };

    await expect(handoff.restoreConnected(run, 'p1', ['git'])).rejects.toMatchObject({
      code: 'GIT_RECOVERY_PENDING',
    });
    expect(host.gitCoordinatorRecord).toHaveBeenCalledTimes(1);
    expect(host.syncFolders).not.toHaveBeenCalled();
  });

  it('refuses to follow a VM Git record during a transition', async () => {
    const { handoff, run, owner, host, vmRecord } = setup(true);
    host.gitCoordinatorRecord.mockResolvedValue({
      ...vmRecord(),
      generation: 1,
      transition: { kind: 'reclaim', id: 'r', phase: 'sending', lease: null },
    });
    run.details.forceSync = { verified: true };

    await expect(handoff.restoreConnected(run, 'p1', ['git'])).rejects.toMatchObject({
      code: 'GIT_TRANSITION_PENDING',
    });
    expect(owner.generation('p1')).toBe(0);
  });

  it.each(['vm', 'home'] as const)(
    'restores %s Git ownership after cancelled disconnect, then removes both on rollback',
    async (value) => {
      const { home, peer, handoff, run, guard, host, vm, owner, vmRecord, hasPendingRecovery } =
        setup(true);
      await handoff.initial(run, 'p1');
      await handoff.flipToHost(run, 'p1');
      owner.commitSettled('p1', { ...vmRecord(), owner: value });
      guard.install.mockClear();
      await handoff.flipToHome(run, 'p1', false);
      expect(guard.remove).toHaveBeenCalledWith('p1', { refreshIndex: value === 'vm' });
      host.gitCoordinatorStatus.mockResolvedValue({ ...vmRecord(), generation: 1, closed: true });
      await handoff.flipBackToHost('r1', 'p1', false);
      expect(owner.generation('p1')).toBe(1);
      expect(vm.update).toHaveBeenCalledWith('git:p1', expect.objectContaining({ paused: false }), {
        expectedGeneration: 1,
        transitionId: null,
      });
      expect(hasPendingRecovery).not.toHaveBeenCalled();
      expect(home.folders.get('git:p1')).toMatchObject({
        type: value === 'home' ? 'sendonly' : 'receiveonly',
        paused: false,
      });
      expect(peer.folders.get('git:p1')).toMatchObject({
        type: value === 'vm' ? 'sendonly' : 'receiveonly',
        paused: false,
      });
      for (const side of [home, peer])
        expect(side.folders.get('code:p1')).toMatchObject({ type: 'sendreceive', paused: false });
      if (value === 'vm') expect(guard.reinstall).toHaveBeenCalledWith('p1', 'r1');
      else {
        expect(host.installGitGuard).toHaveBeenLastCalledWith(
          'r1',
          'p1',
          { homeName: hostname(), reason: 'pc-git' },
          { expectedGeneration: 1, transitionId: null },
        );
        expect(guard.reinstall).not.toHaveBeenCalled();
        expect(guard.install).not.toHaveBeenCalled();
      }
      await handoff.removeFolders('r1', 'p1');
      expect(home.folders.size).toBe(0);
      expect(peer.folders.size).toBe(0);
      expect(guard.remove).toHaveBeenCalledTimes(2);
      // A cancelled Connect keeps home's own index: the VM never owned git.
      expect(guard.remove).toHaveBeenLastCalledWith('p1', { refreshIndex: false });
    },
  );

  it('tolerates disappeared shares in every flip but propagates other errors', async () => {
    const { home, peer, handoff, run, vm } = setup(true);
    await handoff.initial(run, 'p1');
    peer.folders.delete('git:p1');
    await handoff.flipToHost(run, 'p1');
    await handoff.flipToHome(run, 'p1', false);
    await handoff.flipBackToHost('r1', 'p1', false);
    vm.update.mockRejectedValueOnce(new Error('unavailable'));
    await expect(handoff.flipToHost(run, 'p1')).rejects.toThrow('unavailable');
    home.folders.delete('git:p1');
    await expect(handoff.flipToHome(run, 'p1', true)).resolves.toBeUndefined();
  });

  // A cancel must reach every wait of a running Connect; the abort wiring is
  // proven here against the fake, one wait at a time.
  describe('interrupt', () => {
    /** Resolves once a condition flips true; a bounded tick loop is enough for the in-memory fake. */
    async function until(condition: () => boolean): Promise<void> {
      for (let i = 0; i < 1_000 && !condition(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    }

    /**
     * A rescan that ends on the cancel signal the way the REST-backed one does,
     * and otherwise waits for the test's release — so a step can be held inside
     * its scan.
     */
    function gatedRescan(home: FakeFileSyncService) {
      const releases: Array<() => void> = [];
      const spy = jest.spyOn(home, 'rescan').mockImplementation(
        (_folderId: string, signal?: AbortSignal) =>
          new Promise<void>((resolve, reject) => {
            // A scan starting after the cancel must end with it, like the real client.
            signal?.throwIfAborted();
            let settled = false;
            const settle = (finish: () => void) => {
              if (settled) return;
              settled = true;
              finish();
            };
            signal?.addEventListener('abort', () => settle(() => reject(signal.reason)), {
              once: true,
            });
            releases.push(() => settle(resolve));
          }),
      );
      return { spy, release: (index: number) => releases[index]?.() };
    }

    it('ends initial while its home rescan is still pending, which settles only afterwards', async () => {
      const { home, handoff, run } = setup(true);
      const rescan = gatedRescan(home);
      const initial = handoff.initial(run, 'p1');
      await until(() => rescan.spy.mock.calls.length >= 2);

      handoff.interrupt('op-1');

      await expect(initial).rejects.toThrow('The Connect was cancelled.');
      // The scans never finished on their own; their gates settle after the step ended.
      rescan.release(0);
      rescan.release(1);
    });

    it('ends initial during the completion wait with the cancel reason', async () => {
      const { home, peer, handoff, run } = setup();
      // The receiver never becomes complete, so the wait would outlive the test.
      peer.need.set('code:p1', { needItems: 2, needBytes: 2048 });
      const realWait = home.waitForComplete.bind(home);
      let waiting!: () => void;
      const waitStarted = new Promise<void>((resolve) => (waiting = resolve));
      jest
        .spyOn(home, 'waitForComplete')
        .mockImplementation((folderId, options) => (waiting(), realWait(folderId, options)));
      const initial = handoff.initial(run, 'p1');
      await waitStarted;

      handoff.interrupt('op-1');

      await expect(initial).rejects.toThrow('The Connect was cancelled.');
    });

    it('ends initial during the pairing wait with the cancel reason', async () => {
      const { home, handoff, run } = setup();
      const connected = jest.spyOn(home, 'isConnected').mockResolvedValue(false);
      const initial = handoff.initial(run, 'p1');
      await until(() => connected.mock.calls.length >= 1);

      handoff.interrupt('op-1');

      await expect(initial).rejects.toThrow('The Connect was cancelled.');
    });

    it('does not let a superseded run drop the newer controller of the same operation', async () => {
      const { home, handoff, run } = setup();
      const rescan = gatedRescan(home);
      const first = handoff.initial(run, 'p1');
      await until(() => rescan.spy.mock.calls.length >= 1);
      const second = handoff.initial(run, 'p1');
      await until(() => rescan.spy.mock.calls.length >= 2);

      // The first run finishes late; only the second controller may be interrupted.
      rescan.release(0);
      await expect(first).resolves.toBeUndefined();

      handoff.interrupt('op-1');
      await expect(second).rejects.toThrow('The Connect was cancelled.');
      rescan.release(1);
    });

    /** A connected project with a Git folder, ready for the final sync of a Disconnect. */
    async function connected() {
      const context = setup(true);
      await context.handoff.initial(context.run, 'p1');
      await context.handoff.flipToHost(context.run, 'p1');
      return context;
    }
    type Connected = Awaited<ReturnType<typeof connected>>;
    const CANCELLED = 'The Disconnect was cancelled.';
    const mergeConnect = ({ handoff, run }: Connected) => {
      run.details.fileSyncMode = 'merge';
      return handoff.initial(run, 'p1');
    };
    const shareCopy = ({ handoff, run }: Connected) => {
      const path = '/home/u/notes';
      return handoff.copyShare(run, { shareId: shareId(path), path, ignores: [] });
    };

    // The two-instance spec shows that the option reaches the request to the VM.
    it.each<[string, string[], (context: Connected) => Promise<void>]>([
      ['a merge Connect', ['code:p1', 'code:p1'], mergeConnect],
      ['a Disconnect', ['code:p1', 'git:p1'], ({ handoff, run }) => handoff.final(run, 'p1')],
      ['a share copy', [shareFolderId('/home/u/notes')], shareCopy],
      [
        'a Force sync from the VM',
        ['code:p1', 'code:p1'],
        ({ handoff, run }) => handoff.forceCopy(run, 'p1', 'vm', ['code']),
      ],
    ])('%s waits for each slow VM scan', async (_, folderIds, start) => {
      const context = await connected();
      const { scan } = context.vm;
      scan.mockClear();

      await start(context);

      expect(scan.mock.calls.map(([folderId, , ...options]) => [folderId, ...options])).toEqual(
        folderIds.map((folderId) => [folderId, undefined, true]),
      );
    });

    // Each state holds until the cancel, so a missing signal fails the test with a timeout.
    it.each<[string, (context: Connected) => () => boolean]>([
      [
        'VM Git to settle',
        ({ host, vmRecord }) => {
          const busy = { ...vmRecord(), vmHolds: { hold: 1 } } as unknown as GitCoordinatorRecord;
          host.gitCoordinatorClose.mockResolvedValue(busy);
          host.gitCoordinatorStatus.mockResolvedValue(busy);
          return () => host.gitCoordinatorClose.mock.calls.length > 0;
        },
      ],
      [
        'the VM to connect',
        ({ home }) => {
          const isConnected = jest.spyOn(home, 'isConnected').mockResolvedValue(false);
          return () => isConnected.mock.calls.length > 0;
        },
      ],
      [
        'a VM code folder scan that never answers',
        ({ vm }) => {
          const scan = vm.scan.getMockImplementation()!;
          let scanning = false;
          vm.scan.mockImplementation((id, ...rest) => {
            if (id !== 'code:p1') return scan(id, ...rest);
            scanning = true;
            return new Promise(() => undefined);
          });
          return () => scanning;
        },
      ],
      [
        'the files of both folders',
        ({ home }) => {
          for (const id of ['code:p1', 'git:p1'])
            home.need.set(id, { needItems: 1, needBytes: 64 });
          const wait = jest.spyOn(home, 'waitForComplete');
          return () => wait.mock.calls.length === 2;
        },
      ],
    ])(
      'ends final while it waits for %s, and the rollback resumes both folders',
      async (_, hold) => {
        const context = await connected();
        const { home, peer, vm, handoff, run, vmRecord, host } = context;
        const removed = [
          vm.remove,
          jest.spyOn(home, 'removeFolder'),
          vm.revert,
          jest.spyOn(home, 'revertLocalChanges'),
        ];
        const waiting = hold(context);
        const final = handoff.final(run, 'p1');
        final.catch(() => undefined);
        await until(waiting);
        expect(waiting()).toBe(true);

        handoff.interrupt('op-1', CANCELLED);
        await expect(final).rejects.toThrow(CANCELLED);

        host.gitCoordinatorStatus.mockResolvedValue(vmRecord());
        await handoff.flipBackToHost('r1', 'p1', false);
        for (const side of [home, peer]) {
          expect(side.folders.get('code:p1')).toMatchObject({ type: 'sendreceive', paused: false });
        }
        expect(peer.folders.get('git:p1')).toMatchObject({ type: 'sendonly', paused: false });
        expect(home.folders.get('git:p1')).toMatchObject({ type: 'receiveonly', paused: false });
        for (const change of removed) expect(change).not.toHaveBeenCalled();
      },
    );

    // The two-instance spec covers the final sync of a Disconnect.
    it.each<[string, number, (context: Connected) => Promise<void>]>([
      ['the first VM scan of a merge Connect', 1, mergeConnect],
      ['the last scans of a merge Connect', 2, mergeConnect],
      ['the scans of a share copy', 1, shareCopy],
    ])('does not start %s after a cancel during VM unpause %i', async (_, nth, start) => {
      const context = await connected();
      const { vm, handoff } = context;
      const update = vm.update.getMockImplementation()!;
      let unpauses = 0;
      let answer: (() => void) | undefined;
      vm.update.mockImplementation(async (id, patch, fence) => {
        if (patch.paused === false && ++unpauses === nth)
          await new Promise<void>((resolve) => (answer = resolve));
        return update(id, patch, fence);
      });
      vm.scan.mockClear();
      const step = start(context);
      step.catch(() => undefined);
      await until(() => answer !== undefined);
      const scans = vm.scan.mock.calls.length;

      handoff.interrupt('op-1', CANCELLED);
      answer!();

      await expect(step).rejects.toThrow(CANCELLED);
      expect(vm.scan).toHaveBeenCalledTimes(scans);
    });

    it('keeps a cancelled merge Connect waiting for a VM scan that has not answered', async () => {
      const { vm, handoff, run } = await connected();
      const scan = vm.scan.getMockImplementation()!;
      let answer!: () => void;
      vm.scan.mockClear();
      // The merge scans the VM once before the wait; the second scan belongs to the wait.
      vm.scan
        .mockImplementationOnce(scan)
        .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
      let ended = false;
      run.details.fileSyncMode = 'merge';
      const initial = handoff.initial(run, 'p1');
      initial.catch(() => undefined).finally(() => (ended = true));
      await until(() => vm.scan.mock.calls.length === 2);
      expect(vm.scan).toHaveBeenCalledTimes(2);

      handoff.interrupt('op-1');
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(ended).toBe(false);

      answer();
      await expect(initial).rejects.toThrow('The Connect was cancelled.');
    });

    it('lets a started folder change of final finish before the cancel ends it', async () => {
      const { peer, host, handoff, run } = await connected();
      host.syncFolders.mockClear();
      let answer!: () => void;
      host.syncFolders.mockImplementationOnce(async (_r, request) => {
        await new Promise<void>((resolve) => (answer = resolve));
        return peer.ensureFolder(request);
      });
      let ended = false;
      const final = handoff.final(run, 'p1');
      final.catch(() => undefined).finally(() => (ended = true));
      await until(() => host.syncFolders.mock.calls.length === 1);

      handoff.interrupt('op-1', CANCELLED);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(ended).toBe(false);

      answer();
      await expect(final).rejects.toThrow(CANCELLED);
      // The second folder is not touched, and the rollback knows that a folder is paused.
      expect(host.syncFolders).toHaveBeenCalledTimes(1);
      expect(run.details.fileSyncPaused).toBe(true);
    });
  });
});

// The in-memory service keeps both sides' records; fake timers drive the waits.
describe('FileSyncHandoff share folders', () => {
  const path = '/home/u/notes';
  const share = { shareId: shareId(path), path, ignores: ['/cache'] };
  const id = shareFolderId(path);
  const backupPath = `/fake/sync-backups/shares/${share.shareId}/op-1`;

  it("replaces the VM folder with this PC's, recording the backup first, then syncs two ways without it", async () => {
    const { home, peer, host, vm, handoff, run } = setup();
    await expect(handoff.syncShareBothWays(run, share)).rejects.toThrow('has not been verified');
    // An orphan VM share keeps its old index unless the copy removes it first.
    peer.folders.set(id, { type: 'sendreceive', paused: false, peerDeviceId: 'old', ignores: [] });
    peer.receiveOnlyChanges.set(id, { count: 2, sample: ['vm-only.txt', 'vm-newer.txt'] });
    const remove = peer.removeFolder.bind(peer);
    jest.spyOn(peer, 'removeFolder').mockImplementation(async (folderId) => {
      expect(run.details.shareFolder).toEqual({ backupPath, verified: false });
      await remove(folderId);
    });
    const revert = peer.revertLocalChanges.bind(peer);
    jest.spyOn(peer, 'revertLocalChanges').mockImplementation(async (folderId) => {
      expect(run.details.shareFolder).toMatchObject({
        replaced: { count: 2, sample: ['vm-only.txt', 'vm-newer.txt'] },
      });
      expect(vm.status).toHaveBeenCalled();
      await revert(folderId);
    });

    await handoff.copyShare(run, share);

    expect(peer.removeFolder).toHaveBeenCalledWith(id);
    expect(peer.revertLocalChanges).toHaveBeenCalledWith(id);
    expect(home.folders.get(id)).toEqual({
      type: 'sendonly',
      paused: false,
      peerDeviceId: peer.deviceId,
      ignores: ['/cache'],
    });
    expect(peer.folders.get(id)).toEqual({
      type: 'receiveonly',
      paused: false,
      peerDeviceId: home.deviceId,
      ignores: ['/cache'],
      backupPath,
    });
    expect(run.details.shareFolder).toEqual({
      backupPath,
      verified: true,
      replaced: { count: 2, sample: ['vm-only.txt', 'vm-newer.txt'] },
    });

    const order: string[] = [];
    host.syncShareFolder.mockImplementationOnce(
      async (_r, request) => (order.push('vm'), peer.ensureShareFolder(request)),
    );
    const ensureHome = home.ensureShareFolder.bind(home);
    jest
      .spyOn(home, 'ensureShareFolder')
      .mockImplementation(async (request) => (order.push('home'), ensureHome(request)));
    await handoff.syncShareBothWays(run, share);
    expect(order).toEqual(['vm', 'home']);
    for (const [side, other] of [
      [home, peer],
      [peer, home],
    ])
      expect(side.folders.get(id)).toEqual({
        type: 'sendreceive',
        paused: false,
        peerDeviceId: other.deviceId,
        ignores: ['/cache'],
      });
  });

  it('keeps a share copy waiting past 30 minutes while the VM index grows, and fails it 10 minutes after it stops', async () => {
    jest.useFakeTimers();
    try {
      const { home, peer, vm, handoff, run } = setup();
      let globalFiles = 0;
      const homeStatus = home.status.bind(home);
      jest.spyOn(home, 'status').mockImplementation(async (folderId, device) => ({
        ...(await homeStatus(folderId, device)),
        localFiles: 10_000,
      }));
      vm.status.mockImplementation(async (folderId, device) => ({
        ...(await peer.status(folderId, device)),
        globalFiles,
      }));
      let error: unknown = null;
      const copy = handoff.copyShare(run, share).catch((e: unknown) => (error = e));
      for (let minute = 0; minute < 40; minute++) {
        globalFiles += 1;
        await jest.advanceTimersByTimeAsync(60_000);
      }
      await jest.advanceTimersByTimeAsync(9 * 60_000);
      expect(error).toBeNull();
      await jest.advanceTimersByTimeAsync(2 * 60_000);
      await copy;
      expect(error).toBeInstanceOf(FileSyncTimeoutError);
    } finally {
      jest.useRealTimers();
    }
  });

  it('ends a share copy wait with the cancel reason', async () => {
    jest.useFakeTimers();
    try {
      const { peer, vm, handoff, run } = setup();
      vm.status.mockImplementation(async (folderId, device) => ({
        ...(await peer.status(folderId, device)),
        globalFiles: 0,
      }));
      const copy = handoff.copyShare(run, share).catch((e: unknown) => e);
      await jest.advanceTimersByTimeAsync(2_000);
      handoff.interrupt('op-1', 'Sharing the folder was cancelled.');
      await jest.advanceTimersByTimeAsync(1_000);
      expect(await copy).toMatchObject({ message: 'Sharing the folder was cancelled.' });
      expect(vm.revert).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});

// A temporary root and fake process boundary prove init decisions and Retry without Syncthing.
describe('FileSyncHandoff.ensureRepository', () => {
  /** The layout `git init` leaves behind: HEAD, objects/ and refs/. */
  const usableGitDirectory = (root: string) => {
    for (const folder of ['objects', 'refs'])
      mkdirSync(join(root, '.git', folder), { recursive: true });
    writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  };
  const handoffAt = (root: string, executor: ProcessExecutor) =>
    new FileSyncHandoff(
      { folderPath: async () => root } as unknown as FileSyncService,
      {} as RemoteHostClient,
      {} as FileSyncManagedExclusionsStore,
      {} as HomeGitGuardService,
      executor,
      { get: () => 'vm' } as never,
      {} as never,
      { for: jest.fn() },
    );

  it.each(['missing', 'empty', 'repository', 'worktree'] as const)(
    'initializes only a missing repository (%s), then Retry leaves it alone',
    async (layout) => {
      const root = mkdtempSync(join(tmpdir(), 'handoff-repository-'));
      const executor = new FakeProcessExecutor();
      const handoff = handoffAt(root, executor);
      try {
        if (layout === 'empty' || layout === 'repository') mkdirSync(join(root, '.git'));
        if (layout === 'repository') usableGitDirectory(root);
        if (layout === 'worktree') writeFileSync(join(root, '.git'), 'gitdir: /other/worktree');
        const created = layout === 'missing' || layout === 'empty';
        expect(await handoff.ensureRepository('p1')).toBe(created);
        expect(executor.calls).toEqual(
          created
            ? [expect.objectContaining({ argv: ['git', 'init'], cwd: root, mode: 'pipe' })]
            : [],
        );
        if (created) usableGitDirectory(root);
        expect(await handoff.ensureRepository('p1')).toBe(false);
        expect(executor.calls).toHaveLength(created ? 1 : 0);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // Real Git is the only layer that reproduces an init that writes HEAD and then fails.
  it('completes a partial .git from a failed init on the next attempt, with no saved state', async () => {
    const root = mkdtempSync(join(tmpdir(), 'handoff-partial-init-'));
    const handoff = handoffAt(root, new ChildProcessExecutor());
    try {
      // A stale config.lock makes git init write HEAD and refs/, then exit 128 before objects/.
      mkdirSync(join(root, '.git'));
      writeFileSync(join(root, '.git', 'config.lock'), '');
      await expect(handoff.ensureRepository('p1')).rejects.toMatchObject({
        code: 'GIT_INIT_FAILED',
      });
      expect(existsSync(join(root, '.git', 'HEAD'))).toBe(true);
      rmSync(join(root, '.git', 'config.lock'));

      // A Retry and a new Connect after Cancel both start from this same state.
      expect(await handoff.ensureRepository('p1')).toBe(true);
      expect(spawnSync('git', ['-C', root, 'status', '--porcelain']).status).toBe(0);
      expect(await handoff.ensureRepository('p1')).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves the Git error and runs init again on Retry', async () => {
    const root = mkdtempSync(join(tmpdir(), 'handoff-init-failure-'));
    const executor = new FakeProcessExecutor();
    executor.enqueueResponse(
      { type: 'failure', stderr: 'fatal: permission denied' },
      { type: 'success' },
    );
    const handoff = handoffAt(root, executor);
    try {
      await expect(handoff.ensureRepository('p1')).rejects.toMatchObject({
        code: 'GIT_INIT_FAILED',
        message: 'fatal: permission denied',
      });
      expect(await handoff.ensureRepository('p1')).toBe(true);
      expect(executor.calls).toHaveLength(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
