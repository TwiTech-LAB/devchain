import { RemoteLiveSyncService } from '../sync/remote-live-sync.service';
import { RemoteRoutineScheduler } from '../sync/remote-routine-scheduler.service';
import { RemoteFileSyncService } from '../sync/remote-file-sync.service';
import { REMOTE_HEALTH_PORT } from '../ports/remote-health.port';
import { ProjectReplicaApplier } from '../replica/project-replica.applier';
import { ProjectReplicaBuilder } from '../replica/project-replica.builder';
import { resetEnvConfig } from '../../../common/config/env.config';
import { Test } from '@nestjs/testing';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { FileSyncService } from '../../file-sync/file-sync.service';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import { exportIndexSnapshot, refsDigest } from '../git-coordinator/git-checkpoint';
import { GitProcessIdentity } from '../git-coordinator/git-process-identity';
import type { GitCoordinatorRecord } from '../git-coordinator/git-coordinator.dto';
import { RemoteHostClient, RemoteHostRequestError } from '../operations/remote-host.client';
import { RemoteBindingsService } from '../services/remote-bindings.service';
import { GitOwnerStore } from '../git-owner.store';
import { FolderPairs } from '../sync/folder-pair';
import { HomeGitTransitions, type HomeGitStepDownContext } from './home-git-transitions';
import {
  DEFAULT_HOME_GIT_WRITE_TIMINGS,
  HOME_GIT_WRITE_TIMINGS,
  HomeGitWriteService,
} from './home-git-write.service';
import { HomeGitWriteStore, type HomeGitWrite } from './home-git-write.store';
import { HomeGitRecoveryService } from './home-git-recovery.service';

jest.mock('../git-coordinator/git-checkpoint');
jest.mock('../../../common/logging/logger', () => {
  const warn = jest.fn();
  return {
    warn,
    createLogger: () => ({ warn, info: jest.fn(), debug: jest.fn(), error: jest.fn() }),
  };
});

// The write-through loop uses fake timers with real SQLite for the owner cache and recovery journal.
const record = (overrides: Partial<GitCoordinatorRecord> = {}): GitCoordinatorRecord => ({
  owner: 'home',
  generation: 3,
  homeName: 'PC',
  homeWrites: {},
  checkpoint: null,
  vmHolds: {},
  transition: null,
  ...overrides,
});
const unreachable = () =>
  new RemoteHostRequestError('offline', {
    remoteId: 'r',
    path: '/x',
    status: null,
    hostCode: null,
  });
const refused = (hostCode: string | null, status = 409) =>
  new RemoteHostRequestError('refused', { remoteId: 'r', path: '/x', status, hostCode });
const saved = (n: number, overrides: Partial<HomeGitWrite> = {}): HomeGitWrite => ({
  writeId: `hw-${n}`,
  projectId: 'p',
  remoteId: 'r',
  pid: 70 + n,
  processStartTime: 'boot:1',
  generation: 3,
  createdAt: n,
  ...overrides,
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

describe('HomeGitWriteService', () => {
  let live: RemoteLiveSyncService;
  const timings = { ...DEFAULT_HOME_GIT_WRITE_TIMINGS };
  const backup = { schedule: jest.fn(), list: async () => [] };
  const originalInterval = process.env.REMOTES_SYNC_INTERVAL_MS;
  let service: HomeGitWriteService;
  let database: ReturnType<typeof createTestDatabase>;
  let writes: HomeGitWriteStore;
  let owners: GitOwnerStore;
  const signal = new AbortController().signal;
  const host = {
    gitCoordinatorStatus: jest.fn(),
    homeWriteBegin: jest.fn(),
    homeWriteEnd: jest.fn(),
    homeRenew: jest.fn(),
    syncStatus: jest.fn(),
    syncDevice: jest.fn(),
    syncRevert: jest.fn(),
  };
  const files = {
    folderPath: jest.fn(),
    projectFolders: jest.fn(),
    device: jest.fn(),
    folderConfiguration: jest.fn(),
    rescan: jest.fn(),
    status: jest.fn(),
    remoteNeedThrough: jest.fn(),
  };
  const processes = { read: jest.fn() };
  const transitions = { handover: jest.fn(), stepDown: jest.fn() };
  const bindings = { get: jest.fn(), list: jest.fn() };

  beforeEach(async () => {
    process.env.REMOTES_SYNC_INTERVAL_MS = '600000';
    resetEnvConfig();
    Object.assign(timings, DEFAULT_HOME_GIT_WRITE_TIMINGS);
    jest.useFakeTimers({ now: 1_000 });
    jest.resetAllMocks();
    database = createTestDatabase();
    writes = new HomeGitWriteStore(database.db);
    owners = new GitOwnerStore(database.db);
    owners.commitSettled('p', record());
    jest.mocked(refsDigest).mockResolvedValue('digest');
    jest.mocked(exportIndexSnapshot).mockResolvedValue(Buffer.from('DIRC'));
    transitions.stepDown.mockImplementation(async (context: HomeGitStepDownContext) => {
      context.settled?.();
      owners.commitSettled(context.projectId, context.record);
    });
    bindings.get.mockResolvedValue({ projectId: 'p', remoteId: 'r', state: 'remote' });
    bindings.list.mockResolvedValue([]);
    processes.read.mockResolvedValue('boot:1');
    host.gitCoordinatorStatus.mockResolvedValue(record());
    host.homeWriteBegin.mockResolvedValue(record());
    host.homeWriteEnd.mockResolvedValue(record());
    host.homeRenew.mockResolvedValue(record());
    host.syncStatus.mockResolvedValue({ fileErrors: [] });
    host.syncDevice.mockResolvedValue({ deviceId: 'VM' });
    files.folderPath.mockResolvedValue('/project');
    files.projectFolders.mockResolvedValue([
      { id: 'code:p', kind: 'code' },
      { id: 'git:p', kind: 'git' },
    ]);
    files.device.mockReturnValue({ deviceId: 'HOME' });
    files.folderConfiguration.mockResolvedValue({
      type: 'receiveonly',
      devices: [{ deviceID: 'HOME' }, { deviceID: 'VM' }],
    });
    files.status.mockResolvedValue({ sequence: 40 });
    files.remoteNeedThrough.mockResolvedValue([]);
    const module = await Test.createTestingModule({
      providers: [
        HomeGitWriteService,
        RemoteRoutineScheduler,
        RemoteLiveSyncService,
        {
          provide: REMOTE_HEALTH_PORT,
          useValue: {
            getState: () => ({ online: false }),
            registerPollListener: () => () => undefined,
          },
        },
        { provide: ProjectReplicaApplier, useValue: {} },
        { provide: ProjectReplicaBuilder, useValue: {} },
        { provide: RemoteFileSyncService, useValue: { forget: jest.fn(), tick: jest.fn() } },
        FolderPairs,
        {
          provide: HomeGitRecoveryService,
          useValue: backup,
        },
        {
          provide: STORAGE_SERVICE,
          useValue: { getRemote: async () => ({ name: 'vm-01' }) },
        },
        { provide: RemoteBindingsService, useValue: bindings },
        { provide: RemoteHostClient, useValue: host },
        { provide: FileSyncService, useValue: files },
        { provide: GitProcessIdentity, useValue: processes },
        { provide: ProcessExecutor, useValue: {} },
        { provide: HomeGitTransitions, useValue: transitions },
        { provide: HomeGitWriteStore, useValue: writes },
        { provide: GitOwnerStore, useValue: owners },
        { provide: HOME_GIT_WRITE_TIMINGS, useValue: timings },
      ],
    }).compile();
    service = module.get(HomeGitWriteService);
    live = module.get(RemoteLiveSyncService);
  });
  afterEach(async () => {
    await service.onModuleDestroy();
    await live.onApplicationShutdown();
    if (originalInterval === undefined) delete process.env.REMOTES_SYNC_INTERVAL_MS;
    else process.env.REMOTES_SYNC_INTERVAL_MS = originalInterval;
    resetEnvConfig();
    database.sqlite.close();
    jest.useRealTimers();
  });

  it('registers a write in one VM round trip, saved first, and reuses its id after no answer', async () => {
    host.homeWriteBegin.mockRejectedValueOnce(unreachable());
    await expect(service.acquire('p', 77, signal)).rejects.toMatchObject({
      code: 'GIT_VM_UNREACHABLE',
      statusCode: 503,
    });
    const [saved] = writes.list();
    expect(saved).toMatchObject({ pid: 77, processStartTime: 'boot:1', generation: 3 });
    const { writeId } = await service.acquire('p', 77, signal);
    expect(writeId).toBe(saved.writeId);
    expect(host.homeWriteBegin).toHaveBeenLastCalledWith('r', 'p', {
      expectedGeneration: 3,
      transitionId: null,
      writeId,
      homeName: expect.any(String),
    });
    expect(host.gitCoordinatorStatus).not.toHaveBeenCalled();
  });

  it('refuses a recovery write when its project is now bound to a different VM', async () => {
    await expect(service.acquire('p', 77, signal, 'previous-vm')).rejects.toMatchObject({
      code: 'GIT_RECOVERY_REMOTE_CHANGED',
      statusCode: 409,
    });
    expect(host.homeWriteBegin).not.toHaveBeenCalled();
    expect(writes.list().length).toBe(0);
  });

  it('renews once per project while writes are saved and retries a failed renewal on the next interval', async () => {
    writes.put(saved(1));
    writes.put(saved(2));
    host.homeRenew.mockRejectedValueOnce(unreachable());
    await service.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(29_999);
    expect(host.homeRenew).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(host.homeRenew.mock.calls).toEqual([
      ['r', 'p', { expectedGeneration: 3, transitionId: null }],
    ]);

    writes.delete('hw-1');
    owners.commitSettled('p', record({ owner: 'home', generation: 4 }));
    await jest.advanceTimersByTimeAsync(30_000);
    expect(host.homeRenew).toHaveBeenCalledTimes(2);
    expect(host.homeRenew).toHaveBeenLastCalledWith('r', 'p', {
      expectedGeneration: 4,
      transitionId: null,
    });

    writes.delete('hw-2');
    await jest.advanceTimersByTimeAsync(30_000);
    expect(host.homeRenew).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['the VM owns Git', 'vm', [record({ owner: 'vm' })], ['handover']],
    [
      'the VM took back Git this PC owned',
      'home',
      [record({ owner: 'vm', generation: 4 }), record({ owner: 'vm', generation: 4 })],
      ['stepDown', 'handover'],
    ],
    [
      'a handover is unfinished',
      'vm',
      [record({ transition: { kind: 'handover', id: 'h', phase: 'published', lease: 1 } })],
      ['handover'],
    ],
  ] as const)(
    'moves Git before registering the write when %s',
    async (_case, cached, vm, moves) => {
      owners.commitSettled('p', record({ owner: cached, generation: 3 }));
      // A cached home owner tries its generation first; the VM refuses it.
      if (cached === 'home') {
        host.homeWriteBegin.mockRejectedValueOnce(refused('GIT_GENERATION_MISMATCH'));
      }
      for (const answer of vm) host.gitCoordinatorStatus.mockResolvedValueOnce(answer);
      host.gitCoordinatorStatus.mockResolvedValue(record({ generation: 6 }));
      const order: string[] = [];
      transitions.handover.mockImplementation(async () => order.push('handover'));
      transitions.stepDown.mockImplementation(async () => {
        order.push('stepDown');
        owners.commitSettled('p', record({ owner: 'vm', generation: 4 }));
      });
      const { writeId } = await service.acquire('p', 77, signal);
      expect(order).toEqual(moves);
      expect(transitions.handover).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: 'p', remoteName: 'vm-01', writeId, signal }),
      );
      expect(owners.get('p')).toBe('home');
      expect(owners.generation('p')).toBe(6);
      expect(host.homeWriteBegin).toHaveBeenLastCalledWith(
        'r',
        'p',
        expect.objectContaining({ expectedGeneration: 6 }),
      );
      expect(writes.get(writeId)?.generation).toBe(6);
    },
  );

  describe('committed step-down recovery', () => {
    const reclaimed = record({ owner: 'vm', generation: 4 });
    const polls = () => host.gitCoordinatorStatus.mock.calls.filter(([, id]) => id === 'p').length;
    async function failRoutine(ms = 1000) {
      timings.stepDownPollMs = ms;
      await service.onApplicationBootstrap();
      live.start('p', 'r');
      host.gitCoordinatorStatus.mockResolvedValue(reclaimed);
      transitions.stepDown.mockRejectedValueOnce(new Error('settlement unavailable'));
      await jest.advanceTimersByTimeAsync(ms);
      expect(transitions.stepDown).toHaveBeenCalledTimes(1);
      expect(owners.get('p')).toBe('home');
      expect(writes.stepDownStartedAt('p', 'r', 4)).toBe(Date.now());
      expect(await service.hasPendingRecovery('p', 'r', reclaimed)).toBe(true);
    }

    it.each([1000, 5000])(
      'retries once at the next %i ms recovery poll with all routine reads blocked',
      async (ms) => {
        const peers = deferred(),
          settling = deferred();
        processes.read.mockResolvedValue(false);
        await failRoutine(ms);
        const startedAt = writes.stepDownStartedAt('p', 'r', 4);
        const settled = transitions.stepDown.getMockImplementation()!;
        transitions.stepDown.mockImplementationOnce(async (context: HomeGitStepDownContext) => {
          await settling.promise;
          await settled(context);
        });
        bindings.get.mockImplementation(async (projectId) => ({
          state: 'remote',
          projectId,
          remoteId: 'r',
        }));
        host.gitCoordinatorStatus.mockImplementation(async (_remote, id) => {
          if (id === 'p') return reclaimed;
          await peers.promise;
          return record();
        });
        for (let i = 0; i < 8; i++) live.start('peer-' + i, 'r');
        try {
          await jest.advanceTimersByTimeAsync(ms - 1);
          expect(host.gitCoordinatorStatus.mock.calls.filter(([, id]) => id !== 'p')).toHaveLength(
            4,
          );
          expect(polls()).toBe(1);
          expect(backup.schedule).not.toHaveBeenCalled();
          await jest.advanceTimersByTimeAsync(1);
          expect(polls()).toBe(2);
          expect(transitions.stepDown).toHaveBeenCalledTimes(2);
          expect(transitions.stepDown.mock.calls[1][0].startedAt).toBe(startedAt);
          await jest.advanceTimersByTimeAsync(ms * 2);
          expect(polls()).toBe(2);
          expect(owners.get('p')).toBe('home');
          expect(writes.stepDownStartedAt('p', 'r', 4)).toBe(startedAt);
          expect(backup.schedule).not.toHaveBeenCalled();
          settling.resolve();
          await jest.advanceTimersByTimeAsync(0);
          expect(owners.fence('p').expectedGeneration).toBe(4);
          expect(owners.get('p')).toBe('vm');
          expect(writes.stepDownStartedAt('p', 'r', 4)).toBeNull();
          expect(await service.hasPendingRecovery('p', 'r', reclaimed)).toBe(false);
          expect(backup.schedule).toHaveBeenCalledWith('p', 'r');
        } finally {
          settling.resolve();
          peers.resolve();
          await jest.advanceTimersByTimeAsync(0);
        }
      },
    );

    it('does not send an unjournaled status failure to the recovery timer', async () => {
      timings.stepDownPollMs = 1000;
      await service.onApplicationBootstrap();
      await jest.advanceTimersByTimeAsync(500);
      live.start('p', 'r');
      host.gitCoordinatorStatus.mockRejectedValueOnce(unreachable());
      await jest.advanceTimersByTimeAsync(1500);
      expect(polls()).toBe(1);
      expect(writes.stepDownStartedAt('p', 'r', 4)).toBeNull();
      await jest.advanceTimersByTimeAsync(500);
      expect(polls()).toBe(2);
    });

    it('keeps confirmations and backup recovery stopped over repeated failures without immediate retries', async () => {
      await failRoutine();
      writes.put(saved(5));
      writes.put(saved(6));
      processes.read.mockResolvedValue(false);
      const retry = record({
        ...reclaimed,
        supersededWrites: { 'hw-5': { generation: 3, at: 1 } },
      });
      host.gitCoordinatorStatus.mockResolvedValue(retry);
      transitions.stepDown.mockRejectedValueOnce(new Error('still unavailable'));
      await jest.advanceTimersByTimeAsync(1999);
      expect(transitions.stepDown).toHaveBeenCalledTimes(2);
      expect(polls()).toBe(2);
      expect(writes.list()).toHaveLength(2);
      expect(backup.schedule).not.toHaveBeenCalled();
      expect(host.homeWriteEnd).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(owners.get('p')).toBe('vm');
      expect(writes.list()).toEqual([saved(6)]);
      await jest.advanceTimersByTimeAsync(timings.batchQuietMs);
      expect(host.homeWriteEnd).toHaveBeenCalledWith(
        'r',
        'p',
        expect.objectContaining({ writeId: 'hw-6' }),
      );
      expect(writes.list()).toHaveLength(0);
      expect(backup.schedule).toHaveBeenCalledTimes(1);
      expect(transitions.stepDown.mock.calls.map(([context]) => context.startedAt)).toEqual([
        2000, 2000, 2000,
      ]);
    });

    it.each(['stop', 'replace', 'shutdown', 'binding', 'journal', 'generation'])(
      'rejects a stale recovery reply after %s',
      async (action) => {
        await failRoutine();
        const status = deferred();
        host.gitCoordinatorStatus.mockImplementationOnce(async () => {
          await status.promise;
          return action === 'generation' ? record({ ...reclaimed, generation: 5 }) : reclaimed;
        });
        await jest.advanceTimersByTimeAsync(1000);
        expect(polls()).toBe(2);
        if (action === 'stop') await live.stop('p');
        if (action === 'replace') live.start('p', 'other');
        if (action === 'shutdown') await service.onModuleDestroy();
        if (action === 'binding')
          bindings.get.mockResolvedValue({ state: 'detaching', remoteId: 'r' });
        if (action === 'journal') writes.clearStepDown('p', 'r');
        status.resolve();
        await jest.advanceTimersByTimeAsync(0);
        expect(transitions.stepDown).toHaveBeenCalledTimes(1);
        expect(owners.get('p')).toBe('home');
        expect(backup.schedule).not.toHaveBeenCalled();
        if (action !== 'journal') expect(writes.stepDownStartedAt('p', 'r', 4)).toBe(2000);
      },
    );

    it('hands a surviving journal to the replacement on the same VM, without reviving the stopped check', async () => {
      await failRoutine();
      await live.stop('p');
      await jest.advanceTimersByTimeAsync(1500);
      expect(polls()).toBe(1);
      live.start('p', 'r');
      await jest.advanceTimersByTimeAsync(500);
      expect(owners.get('p')).toBe('vm');
      expect(transitions.stepDown.mock.calls[1][0].startedAt).toBe(2000);
    });

    it('only logs safe project and operation details for a failed settlement', async () => {
      const { warn } = jest.requireMock('../../../common/logging/logger');
      transitions.stepDown.mockRejectedValueOnce(new Error('/private/repo?password=secret'));
      await failRoutine();
      expect(warn.mock.calls).toEqual([
        [
          { projectId: 'p', operation: 'step-down', generation: 4 },
          'Home Git step-down settlement failed',
        ],
      ]);
    });

    it('drains a committed retry behind earlier work even when stop removes the target before queue entry', async () => {
      await failRoutine();
      const earlier = deferred(),
        enter = deferred(),
        finish = deferred();
      const order: string[] = [];
      const prior = live.runExclusive('p', async () => {
        await earlier.promise;
        order.push('earlier');
      });
      const settled = transitions.stepDown.getMockImplementation()!;
      transitions.stepDown.mockImplementationOnce(async (context: HomeGitStepDownContext) => {
        order.push('commit');
        await enter.promise;
        await context.runInTarget!(async () => {
          order.push('settling');
          await finish.promise;
          await settled(context);
        });
      });
      try {
        await jest.advanceTimersByTimeAsync(2000);
        const stopped = live.stop('p').then(() => order.push('stop'));
        enter.resolve();
        await jest.advanceTimersByTimeAsync(0);
        expect(order).toEqual(['commit']);
        earlier.resolve();
        await prior;
        await jest.advanceTimersByTimeAsync(0);
        expect(order).toEqual(['commit', 'earlier', 'settling']);
        expect(writes.stepDownStartedAt('p', 'r', 4)).toBe(2000);
        finish.resolve();
        await stopped;
        expect(order.at(-1)).toBe('stop');
        expect(owners.get('p')).toBe('vm');
        expect(writes.stepDownStartedAt('p', 'r', 4)).toBeNull();
      } finally {
        earlier.resolve();
        enter.resolve();
        finish.resolve();
      }
    });

    it.each(['same VM', 'different VM', 'shutdown'])(
      'does not publish an old committed retry after %s',
      async (action) => {
        await failRoutine();
        const finish = deferred();
        const settled = transitions.stepDown.getMockImplementation()!;
        transitions.stepDown.mockImplementationOnce(async (context: HomeGitStepDownContext) => {
          await finish.promise;
          await settled(context);
        });
        await jest.advanceTimersByTimeAsync(1000);
        const stopped = live.stop('p');
        const remoteId = action === 'different VM' ? 'other' : 'r';
        if (action === 'shutdown') await service.onModuleDestroy();
        else {
          bindings.get.mockResolvedValue({ state: 'remote', projectId: 'p', remoteId });
          live.start('p', remoteId);
        }
        finish.resolve();
        await stopped;
        expect(owners.get('p')).toBe('home');
        expect(writes.stepDownStartedAt('p', 'r', 4)).toBe(2000);
        expect(backup.schedule).not.toHaveBeenCalled();
        if (action === 'shutdown') return;
        if (remoteId === 'other') {
          host.gitCoordinatorStatus.mockResolvedValue(record({ generation: 7 }));
          expect(await service.hasPendingRecovery('p', 'other', record({ generation: 7 }))).toBe(
            false,
          );
        }
        await jest.advanceTimersByTimeAsync(1000);
        expect(host.gitCoordinatorStatus).toHaveBeenLastCalledWith(remoteId, 'p');
        expect(owners.generation('p')).toBe(remoteId === 'r' ? 4 : 7);
      },
    );

    it.each(['live first', 'recovery first', 'no live target'])(
      'retries the saved journal on startup with %s',
      async (order) => {
        writes.rememberStepDown('p', 'r', 4, 678);
        bindings.list.mockResolvedValue([{ projectId: 'p', remoteId: 'r', state: 'remote' }]);
        host.gitCoordinatorStatus.mockResolvedValue(reclaimed);
        transitions.stepDown.mockRejectedValueOnce(unreachable());
        if (order === 'live first') live.start('p', 'r');
        await service.onApplicationBootstrap();
        await jest.advanceTimersByTimeAsync(0);
        if (order === 'recovery first') live.start('p', 'r');
        await jest.advanceTimersByTimeAsync(4999);
        expect(polls()).toBe(1);
        expect(writes.stepDownStartedAt('p', 'r', 4)).toBe(678);
        await jest.advanceTimersByTimeAsync(1);
        expect(polls()).toBe(2);
        expect(transitions.stepDown.mock.calls.map(([context]) => context.startedAt)).toEqual([
          678, 678,
        ]);
        expect(writes.stepDownStartedAt('p', 'r', 4)).toBeNull();
        expect(owners.get('p')).toBe('vm');
      },
    );

    it('propagates direct handover failure and recovers without requiring a live project', async () => {
      await service.onApplicationBootstrap();
      host.homeWriteBegin.mockRejectedValueOnce(refused('GIT_GENERATION_MISMATCH'));
      host.gitCoordinatorStatus.mockResolvedValue(reclaimed);
      transitions.stepDown.mockRejectedValueOnce(unreachable());
      await expect(service.acquire('p', 77, signal)).rejects.toThrow('offline');
      expect(transitions.handover).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(4999);
      expect(polls()).toBe(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(polls()).toBe(2);
      expect(owners.get('p')).toBe('vm');
      expect(writes.stepDownStartedAt('p', 'r', 4)).toBeNull();
    });

    it('rechecks the journal after waiting for explicit Git admission', async () => {
      await failRoutine();
      const gate = deferred();
      host.homeWriteBegin.mockImplementationOnce(() => gate.promise);
      const write = service.acquire('p', 77, signal);
      await jest.advanceTimersByTimeAsync(1000);
      writes.clearStepDown('p', 'r');
      gate.resolve();
      await write;
      await jest.advanceTimersByTimeAsync(0);
      expect(polls()).toBe(1);
      expect(transitions.stepDown).toHaveBeenCalledTimes(1);
    });

    it('leaves a still-running Git process on the ordinary interval before journaling', async () => {
      await service.onApplicationBootstrap();
      await jest.advanceTimersByTimeAsync(2500);
      live.start('p', 'r');
      writes.put(saved(1));
      host.gitCoordinatorStatus.mockResolvedValue(reclaimed);
      await jest.advanceTimersByTimeAsync(7500);
      expect(polls()).toBe(1);
      expect(writes.stepDownStartedAt('p', 'r', 4)).toBeNull();
      processes.read.mockResolvedValue(false);
      await jest.advanceTimersByTimeAsync(2500);
      expect(polls()).toBe(2);
      expect(owners.get('p')).toBe('vm');
    });

    it('protects superseded write settlement across a failure without a live target', async () => {
      timings.homeRenewMs = 500;
      writes.put(saved(1));
      host.homeRenew.mockRejectedValue(refused('GIT_HOME_WRITE_SUPERSEDED'));
      host.gitCoordinatorStatus.mockResolvedValue(
        record({ ...reclaimed, supersededWrites: { 'hw-1': { generation: 3, at: 1 } } }),
      );
      transitions.stepDown.mockRejectedValueOnce(unreachable());
      await service.onApplicationBootstrap();
      await jest.advanceTimersByTimeAsync(490);
      processes.read.mockResolvedValue(false);
      await jest.advanceTimersByTimeAsync(4509);
      expect(polls()).toBe(1);
      expect(writes.get('hw-1')).toBeDefined();
      expect(backup.schedule).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(polls()).toBe(2);
      expect(writes.get('hw-1')).toBeNull();
      expect(owners.get('p')).toBe('vm');
      expect(backup.schedule).toHaveBeenCalledTimes(1);
    });

    it('keeps a failed explicit disconnect visible and skips an obsolete retry after successful settlement', async () => {
      await failRoutine();
      transitions.stepDown.mockRejectedValueOnce(new Error('disconnect failed'));
      await expect(service.stepDownIfReclaimed('p', 'r')).rejects.toThrow('disconnect failed');
      expect(await service.hasPendingRecovery('p', 'r', reclaimed)).toBe(true);
      await service.stepDownIfReclaimed('p', 'r');
      await live.stop('p');
      await jest.advanceTimersByTimeAsync(2000);
      expect(transitions.stepDown).toHaveBeenCalledTimes(3);
      expect(writes.stepDownStartedAt('p', 'r', 4)).toBeNull();
      expect(await service.hasPendingRecovery('p', 'r', reclaimed)).toBe(false);
    });
  });

  it('adopts a VM-only write on an urgent recovery retry even with all routine slots occupied', async () => {
    const gate = deferred();
    live.start('disconnect', 'r');
    for (let i = 0; i < 4; i++) live.start('busy-' + i, 'r');
    bindings.get.mockImplementation(async (projectId: string) => ({
      projectId,
      remoteId: 'r',
      state: 'remote',
    }));
    bindings.list.mockResolvedValue([{ projectId: 'p', remoteId: 'r', state: 'remote' }]);
    let attempts = 0;
    host.gitCoordinatorStatus.mockImplementation(async (_remote, project) => {
      if (project === 'disconnect') return record({ generation: 7 });
      if (project !== 'p') await gate.promise;
      else if (++attempts === 1) throw unreachable();
      return record({ homeWrites: project === 'p' ? { 'hw-77-remote': 100 } : {} });
    });
    try {
      await service.onApplicationBootstrap();
      await jest.advanceTimersByTimeAsync(0);
      expect(attempts).toBe(1);
      expect(writes.list()).toEqual([]);
      await jest.advanceTimersByTimeAsync(4999);
      expect(
        host.gitCoordinatorStatus.mock.calls.filter(([, id]) => id.startsWith('busy-')),
      ).toHaveLength(4);
      await jest.advanceTimersByTimeAsync(1);
      expect(attempts).toBe(2);
      expect(writes.get('hw-77-remote')).toMatchObject({ projectId: 'p', generation: 3 });
      expect(owners.generation('disconnect')).toBe(0);
      await service.stepDownIfReclaimed('disconnect', 'r');
      expect(owners.generation('disconnect')).toBe(7);
      await live.stop('disconnect');
      await jest.advanceTimersByTimeAsync(300);
      expect(host.homeWriteEnd).toHaveBeenCalledWith(
        'r',
        'p',
        expect.objectContaining({ writeId: 'hw-77-remote' }),
      );
    } finally {
      gate.resolve();
      await jest.advanceTimersByTimeAsync(0);
    }
    expect(
      host.gitCoordinatorStatus.mock.calls.filter(([, id]) => id === 'disconnect'),
    ).toHaveLength(1);
  });

  it.each(['stop', 'replace', 'rebind', 'shutdown'])(
    'discards a delayed ownership reply after %s with the binding still remote',
    async (action) => {
      const reply = deferred();
      host.gitCoordinatorStatus.mockImplementationOnce(async () => {
        await reply.promise;
        return record({ owner: 'vm', generation: 4 });
      });
      await service.onApplicationBootstrap();
      live.start('p', 'r');
      await jest.advanceTimersByTimeAsync(5000);
      expect(host.gitCoordinatorStatus).toHaveBeenCalledTimes(1);
      if (action === 'stop') {
        await live.stop('p');
        live.start('p', 'r');
      } else if (action === 'replace') live.start('p', 'other');
      else if (action === 'rebind')
        bindings.get.mockResolvedValue({ projectId: 'p', remoteId: 'other', state: 'remote' });
      else await service.onModuleDestroy();
      reply.resolve();
      await jest.advanceTimersByTimeAsync(0);
      expect(owners.get('p')).toBe('home');
      expect(writes.stepDownStartedAt('p', 'r', 4)).toBeNull();
      expect(transitions.stepDown).not.toHaveBeenCalled();
      if (action === 'stop') {
        host.gitCoordinatorStatus.mockResolvedValue(record({ owner: 'vm', generation: 4 }));
        await jest.advanceTimersByTimeAsync(5000);
        expect(owners.get('p')).toBe('vm');
      }
    },
  );

  it('retires a probe stopped during local checks before committing the step-down', async () => {
    const inspection = deferred();
    owners.commitSettled('p', record({ owner: 'vm' }));
    host.gitCoordinatorStatus.mockResolvedValue(record({ owner: 'vm', generation: 4 }));
    files.folderConfiguration.mockImplementationOnce(async () => {
      await inspection.promise;
      return { type: 'sendonly' };
    });
    await service.onApplicationBootstrap();
    live.start('p', 'r');
    await jest.advanceTimersByTimeAsync(5000);
    expect(files.folderConfiguration).toHaveBeenCalledWith('git:p');
    await live.stop('p');
    inspection.resolve();
    await jest.advanceTimersByTimeAsync(0);
    expect(transitions.stepDown).not.toHaveBeenCalled();
    expect(writes.stepDownStartedAt('p', 'r', 4)).toBeNull();
    expect(owners.generation('p')).toBe(3);
  });

  it('skips a busy Git project and retries a failed probe on the next interval', async () => {
    const busy = deferred();
    host.homeWriteBegin.mockImplementationOnce(() => busy.promise);
    await service.onApplicationBootstrap();
    live.start('p', 'r');
    const write = service.acquire('p', 77, signal);
    await jest.advanceTimersByTimeAsync(5000);
    busy.resolve();
    await write;
    await jest.advanceTimersByTimeAsync(0);
    expect(host.gitCoordinatorStatus).not.toHaveBeenCalled();
    host.gitCoordinatorStatus
      .mockRejectedValueOnce(unreachable())
      .mockResolvedValue(record({ generation: 4 }));
    await jest.advanceTimersByTimeAsync(5000);
    expect(owners.generation('p')).toBe(3);
    await jest.advanceTimersByTimeAsync(5000);
    expect(owners.generation('p')).toBe(4);
  });

  it('releases the status slot through settlement and drains a committed step-down on stop', async () => {
    const settle = deferred();
    const status = deferred();
    const settled = transitions.stepDown.getMockImplementation()!;
    transitions.stepDown.mockImplementationOnce(async (context: HomeGitStepDownContext) => {
      await settle.promise;
      await settled(context);
    });
    bindings.get.mockImplementation(async (projectId: string) => ({
      projectId,
      remoteId: 'r',
      state: 'remote',
    }));
    const probes: string[] = [];
    host.gitCoordinatorStatus.mockImplementation(async (_remote, project) => {
      probes.push(project);
      if (project === 'p') return record({ owner: 'vm', generation: 4 });
      await status.promise;
      return record();
    });
    await service.onApplicationBootstrap();
    live.start('p', 'r');
    await jest.advanceTimersByTimeAsync(5000);
    try {
      expect(writes.stepDownStartedAt('p', 'r', 4)).not.toBeNull();
      for (let i = 0; i < 4; i++) live.start('other-' + i, 'r');
      await jest.advanceTimersByTimeAsync(10000);
      expect(probes.sort()).toEqual(['other-0', 'other-1', 'other-2', 'other-3', 'p']);
      let stopped = false;
      const stopping = live.stop('p').then(() => {
        stopped = true;
      });
      await jest.advanceTimersByTimeAsync(0);
      expect(stopped).toBe(false);
      settle.resolve();
      await stopping;
      expect(owners.get('p')).toBe('vm');
      expect(writes.stepDownStartedAt('p', 'r', 4)).toBeNull();
    } finally {
      settle.resolve();
      status.resolve();
      await jest.advanceTimersByTimeAsync(0);
    }
  });

  it('steps down on the poll once the VM took back Git, and holds home writes until it ends', async () => {
    bindings.list.mockResolvedValue([{ projectId: 'p', remoteId: 'r', state: 'remote' }]);
    host.gitCoordinatorStatus.mockResolvedValueOnce(record());
    await service.onApplicationBootstrap();
    live.start('p', 'r');
    await jest.advanceTimersByTimeAsync(5_000);
    expect(transitions.stepDown).not.toHaveBeenCalled();
    let finish!: () => void;
    transitions.stepDown.mockImplementation(() => new Promise<void>((done) => (finish = done)));
    host.gitCoordinatorStatus.mockResolvedValue(record({ owner: 'vm', generation: 4 }));
    await jest.advanceTimersByTimeAsync(5_000);
    expect(transitions.stepDown).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'p', record: record({ owner: 'vm', generation: 4 }) }),
    );
    const write = service.acquire('p', 77, signal);
    await jest.advanceTimersByTimeAsync(0);
    expect(host.homeWriteBegin).not.toHaveBeenCalled();
    owners.commitSettled('p', record({ owner: 'vm', generation: 4 }));
    finish();
    await write.catch(() => undefined);
    expect(host.homeWriteBegin).not.toHaveBeenCalledWith(
      'r',
      'p',
      expect.objectContaining({ expectedGeneration: 3 }),
    );
  });

  it.each([
    ['cached home ownership', true, false, false, 'receiveonly', 4, null, true],
    ['a saved superseded write', false, true, false, 'receiveonly', 4, null, true],
    ['a locally started handover', false, false, true, 'receiveonly', 4, null, true],
    ['a send-only Git folder', false, false, false, 'sendonly', 4, null, true],
    ['no local evidence', false, false, false, 'receiveonly', 4, null, false],
    ['evidence from another VM', false, true, true, 'receiveonly', 4, 'other', false],
    ['an active reclaim', true, true, true, 'sendonly', 4, 'reclaim', false],
  ] as const)(
    'checks the authoritative VM record for step-down with %s',
    async (_case, cachedHome, savedWrite, startedHandover, type, generation, variant, expected) => {
      owners.commitSettled('p', record({ owner: cachedHome ? 'home' : 'vm', generation: 3 }));
      const remoteId = variant === 'other' ? 'other' : 'r';
      if (savedWrite) writes.put(saved(1, { remoteId }));
      if (startedHandover) writes.rememberHandover('p', remoteId, 'h');
      files.folderConfiguration.mockResolvedValue({ type });
      processes.read.mockResolvedValue(false);
      host.gitCoordinatorStatus.mockResolvedValue(
        record({
          owner: 'vm',
          generation,
          supersededWrites: { 'hw-1': { generation: 3, at: 1 } },
          supersededHandovers: ['h'],
          transition:
            variant === 'reclaim'
              ? { kind: 'reclaim', id: 'r1', phase: 'sending', lease: null }
              : null,
        }),
      );
      await service.stepDownIfReclaimed('p', 'r');
      expect(transitions.stepDown).toHaveBeenCalledTimes(Number(expected));
      if (expected)
        expect(transitions.stepDown).toHaveBeenCalledWith(
          expect.objectContaining({ preserveSuperseded: savedWrite || startedHandover }),
        );
    },
  );

  it('stops confirmation on a superseded write and keeps it until step-down completes', async () => {
    writes.put(saved(1));
    processes.read.mockResolvedValue(false);
    const reclaimed = record({
      owner: 'vm',
      generation: 4,
      supersededWrites: { 'hw-1': { generation: 3, at: 1 } },
    });
    host.gitCoordinatorStatus.mockResolvedValue(reclaimed);
    host.homeWriteEnd.mockRejectedValue(refused('GIT_HOME_WRITE_SUPERSEDED'));
    let finish!: () => void;
    const settle = transitions.stepDown.getMockImplementation()!;
    transitions.stepDown.mockImplementation(async (context: HomeGitStepDownContext) => {
      await new Promise<void>((resolve) => (finish = resolve));
      await settle(context);
    });
    await service.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(10_000);
    expect(host.homeWriteEnd).toHaveBeenCalledTimes(1);
    expect(transitions.stepDown).toHaveBeenCalledTimes(1);
    expect(writes.get('hw-1')).toMatchObject({ writeId: 'hw-1' });
    finish();
    await jest.advanceTimersByTimeAsync(0);
    expect(writes.get('hw-1')).toBeNull();
    expect(owners.get('p')).toBe('vm');
    expect(owners.generation('p')).toBe(4);
  });

  it('cancels a stalled change barrier when the poll sees a reclaim and waits for unknown Git processes', async () => {
    writes.put(saved(1));
    processes.read.mockImplementation(async (pid) => (pid === 72 ? null : false));
    bindings.list.mockResolvedValue([{ projectId: 'p', remoteId: 'r', state: 'remote' }]);
    files.remoteNeedThrough.mockResolvedValue(['.git/refs/heads/main']);
    await service.onApplicationBootstrap();
    live.start('p', 'r');
    await jest.advanceTimersByTimeAsync(3_500);
    expect(files.remoteNeedThrough).toHaveBeenCalled();
    expect(host.homeWriteEnd).not.toHaveBeenCalled();
    processes.read.mockResolvedValueOnce('boot:1');
    const { writeId } = await service.acquire('p', 72, signal);
    host.gitCoordinatorStatus.mockResolvedValue(
      record({
        owner: 'vm',
        generation: 4,
        supersededWrites: {
          'hw-1': { generation: 3, at: 1 },
          [writeId]: { generation: 3, at: 2 },
        },
      }),
    );
    await jest.advanceTimersByTimeAsync(1_500);
    files.remoteNeedThrough.mockClear();
    await jest.advanceTimersByTimeAsync(4_999);
    expect(files.remoteNeedThrough).not.toHaveBeenCalled();
    expect(transitions.stepDown).not.toHaveBeenCalled();
    expect(writes.list().length).toBe(2);

    processes.read.mockResolvedValue(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(transitions.stepDown).toHaveBeenCalledTimes(1);
    expect(writes.list().length).toBe(0);
  });

  it('reconciles a superseded lease renewal immediately', async () => {
    writes.put(saved(1));
    host.homeRenew.mockRejectedValue(refused('GIT_HOME_WRITE_SUPERSEDED'));
    host.gitCoordinatorStatus.mockResolvedValue(
      record({
        owner: 'vm',
        generation: 4,
        supersededWrites: { 'hw-1': { generation: 3, at: 1 } },
      }),
    );
    await service.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(29_999);
    expect(host.gitCoordinatorStatus).not.toHaveBeenCalled();
    processes.read.mockResolvedValue(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(transitions.stepDown).toHaveBeenCalledTimes(1);
    expect(writes.list().length).toBe(0);
  });

  it('resumes a step-down after changing the only trigger, the folder direction', async () => {
    owners.commitSettled('p', record({ owner: 'vm', generation: 3 }));
    host.gitCoordinatorStatus.mockResolvedValue(record({ owner: 'vm', generation: 4 }));
    files.folderConfiguration.mockResolvedValueOnce({ type: 'sendonly' });
    transitions.stepDown.mockRejectedValueOnce(new Error('settle failed'));
    await expect(service.stepDownIfReclaimed('p', 'r')).rejects.toThrow('settle failed');
    const { startedAt } = transitions.stepDown.mock.calls[0][0];
    await jest.advanceTimersByTimeAsync(5_000);
    await service.stepDownIfReclaimed('p', 'r');
    expect(transitions.stepDown).toHaveBeenLastCalledWith(expect.objectContaining({ startedAt }));
    expect(transitions.stepDown).toHaveBeenCalledTimes(2);
    expect(owners.get('p')).toBe('vm');
    expect(owners.generation('p')).toBe(4);
  });

  it.each(['a journal', 'superseded work'] as const)(
    'resumes an equal-generation step-down with %s and clears pending recovery',
    async (evidence) => {
      const vm = record({ owner: 'vm', generation: 4 });
      owners.commitSettled('p', vm);
      if (evidence === 'a journal') writes.rememberStepDown('p', 'r', 4, 100);
      else {
        writes.put(saved(1));
        vm.supersededWrites = { 'hw-1': { generation: 3, at: 100 } };
      }
      host.gitCoordinatorStatus.mockResolvedValue(vm);
      processes.read.mockResolvedValue(false);

      await expect(service.hasPendingRecovery('p', 'r', vm)).resolves.toBe(true);
      await service.stepDownIfReclaimed('p', 'r');
      expect(transitions.stepDown).toHaveBeenCalledWith(
        expect.objectContaining({
          preserveSuperseded: evidence === 'superseded work',
          startedAt: evidence === 'a journal' ? 100 : Date.now(),
        }),
      );
      await expect(service.hasPendingRecovery('p', 'r', vm)).resolves.toBe(false);

      const changes = database.sqlite.prepare('SELECT total_changes()').pluck();
      const before = changes.get();
      await service.stepDownIfReclaimed('p', 'r');
      expect(changes.get()).toBe(before);
      expect(transitions.stepDown).toHaveBeenCalledTimes(1);
    },
  );

  it('reports no pending recovery when the forced reclaim predates the VM cache', async () => {
    owners.commitSettled('p', record({ owner: 'vm', generation: 4 }));
    const vm = record({
      owner: 'vm',
      generation: 5,
      forcedReclaim: { at: 100, fromGeneration: 3, homeName: 'PC' },
    });
    await expect(service.hasPendingRecovery('p', 'r', vm)).resolves.toBe(false);
  });

  it('keeps the write in flight while its git is alive or unknown, and confirms it once git is gone', async () => {
    const { writeId } = await service.acquire('p', 77, signal);
    processes.read
      .mockResolvedValueOnce('boot:1')
      .mockResolvedValueOnce(null)
      .mockResolvedValue(false);
    await jest.advanceTimersByTimeAsync(550);
    expect(host.homeWriteEnd).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(100);
    expect(host.homeWriteEnd).toHaveBeenCalledWith('r', 'p', {
      expectedGeneration: 3,
      transitionId: null,
      writeId,
      batch: [writeId],
      refsDigest: 'digest',
      indexBase64: Buffer.from('DIRC').toString('base64'),
    });
    expect(writes.list().length).toBe(0);
  });

  it('waits for changed items up to the scanned sequence, but never for items the VM failed', async () => {
    processes.read.mockResolvedValueOnce('boot:1').mockResolvedValue(false);
    files.remoteNeedThrough
      .mockResolvedValueOnce(['bad.txt', 'slow.txt'])
      .mockResolvedValue(['bad.txt']);
    host.syncStatus.mockResolvedValue({ fileErrors: [{ path: 'bad.txt', error: 'denied' }] });
    await service.acquire('p', 77, signal);
    await jest.advanceTimersByTimeAsync(300);
    expect(files.rescan).toHaveBeenCalledWith('code:p');
    expect(files.remoteNeedThrough).toHaveBeenCalledWith('code:p', 'VM', 40);
    expect(host.homeWriteEnd).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(250);
    expect(host.homeWriteEnd).toHaveBeenCalledTimes(1);
    expect(writes.list().length).toBe(0);
  });

  it.each([
    ['the revert succeeds', null],
    ['the revert fails', refused('GIT_GENERATION_MISMATCH')],
  ])(
    'defers without an index, then attempts Revert once while Git items are pending (%s)',
    async (_case, failure) => {
      processes.read.mockResolvedValueOnce('boot:1').mockResolvedValue(false);
      // Syncthing answers the revert first; the items arrive three polls later.
      let pollsAfterRevert = -1;
      host.syncRevert.mockImplementation(async (_r, _id, _fence, beforeSend: () => void) => {
        beforeSend();
        pollsAfterRevert = 0;
        if (failure) throw failure;
      });
      files.remoteNeedThrough.mockImplementation(async (folderId: string) => {
        if (folderId === 'code:p') return pollsAfterRevert < 0 ? ['src/app.ts'] : [];
        if (pollsAfterRevert >= 0) pollsAfterRevert += 1;
        return pollsAfterRevert <= 3 ? ['objects/ab/cd'] : [];
      });
      let indexed = false;
      host.syncStatus.mockImplementation(async () => ({
        state: 'idle',
        needTotalItems: 0,
        receiveOnlyChangedFiles: 301,
        fileErrors: [],
        globalFiles: indexed ? 1 : 0,
        globalDirectories: indexed ? 1 : 0,
      }));
      files.status.mockResolvedValue({
        sequence: 40,
        state: 'idle',
        localFiles: 1,
        localDirectories: 1,
        needTotalItems: 0,
        peer: { remoteState: 'valid' },
      });
      await service.acquire('p', 77, signal);
      await jest.advanceTimersByTimeAsync(300);
      expect(host.syncRevert).not.toHaveBeenCalled();
      expect(host.homeWriteEnd).not.toHaveBeenCalled();
      indexed = true;
      await jest.advanceTimersByTimeAsync(100);
      expect(host.syncRevert).toHaveBeenCalledTimes(1);
      expect(host.syncRevert).toHaveBeenCalledWith(
        'r',
        'git:p',
        { expectedGeneration: 3, transitionId: null },
        expect.any(Function),
      );
      expect(host.homeWriteEnd).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(500);
      expect(pollsAfterRevert).toBe(4);
      expect(host.syncRevert).toHaveBeenCalledTimes(1);
      expect(host.homeWriteEnd).toHaveBeenCalledTimes(1);
      expect(writes.list().length).toBe(0);
    },
  );

  it('retries a confirmation the VM did not answer until it lands, remembering why it failed', async () => {
    processes.read.mockResolvedValueOnce('boot:1').mockResolvedValue(false);
    host.homeWriteEnd
      .mockRejectedValueOnce(unreachable())
      .mockRejectedValueOnce(refused(null, 413));
    await service.acquire('p', 77, signal);
    await jest.advanceTimersByTimeAsync(300);
    expect(host.homeWriteEnd).toHaveBeenCalledTimes(1);
    expect(writes.list().length).toBe(1);
    expect(service.lastError('p')).toBe('the VM could not be reached');
    await jest.advanceTimersByTimeAsync(1_300);
    expect(host.homeWriteEnd).toHaveBeenCalledTimes(2);
    expect(service.lastError('p')).toBe('HTTP 413');
    await jest.advanceTimersByTimeAsync(3_000);
    expect(host.homeWriteEnd).toHaveBeenCalledTimes(3);
    expect(writes.list().length).toBe(0);
    expect(service.lastError('p')).toBeNull();
  });

  it('forgets the last error once no saved write of the project remains', async () => {
    processes.read.mockResolvedValueOnce('boot:1').mockResolvedValue(false);
    host.homeWriteEnd.mockRejectedValue(refused('GIT_CHECKPOINT_INCOMPLETE'));
    await service.acquire('p', 77, signal);
    await jest.advanceTimersByTimeAsync(300);
    expect(service.lastError('p')).toBe('GIT_CHECKPOINT_INCOMPLETE (HTTP 409)');

    for (const { writeId } of writes.list()) writes.delete(writeId);
    await jest.advanceTimersByTimeAsync(2_000);

    expect(service.lastError('p')).toBeNull();
  });

  it.each(['GIT_HOME_WRITE_UNKNOWN', 'GIT_GENERATION_MISMATCH'])(
    'drops a batch member the VM never registered (%s) and confirms the others',
    async (code) => {
      for (const n of [1, 2, 3]) writes.put(saved(n));
      processes.read.mockResolvedValue('boot:2');
      host.homeWriteEnd.mockImplementation(async (_r, _p, { writeId }) => {
        if (writeId === 'hw-2') throw refused(code);
        return record();
      });
      await service.onApplicationBootstrap();
      await jest.advanceTimersByTimeAsync(10_000);
      expect(host.homeWriteEnd.mock.calls.map(([, , body]) => body.writeId)).toEqual([
        'hw-1',
        'hw-2',
        'hw-3',
      ]);
      expect(writes.list().length).toBe(0);
    },
  );

  it('confirms every finished write of the project with one sync check, oldest first', async () => {
    writes.put(saved(3, { generation: 5 }));
    writes.put(saved(1));
    writes.put(saved(2, { generation: 4 }));
    processes.read.mockResolvedValue('boot:2');
    await service.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(files.rescan.mock.calls).toEqual([['code:p'], ['git:p']]);
    const index = Buffer.from('DIRC').toString('base64');
    expect(host.homeWriteEnd.mock.calls).toEqual(
      [
        ['hw-1', 3],
        ['hw-2', 4],
        ['hw-3', 5],
      ].map(([writeId, expectedGeneration]) => [
        'r',
        'p',
        {
          expectedGeneration,
          transitionId: null,
          writeId,
          batch: ['hw-1', 'hw-2', 'hw-3'],
          refsDigest: 'digest',
          indexBase64: index,
        },
      ]),
    );
    expect(writes.list().length).toBe(0);
  });

  it.each([
    ['joins the batch once it ends within the settle wait', 1_000],
    ['blocks confirmation when it outlasts the settle wait', 5_000],
  ])('a write whose git still runs %s', async (_case, runsMs) => {
    writes.put(saved(1));
    writes.put(saved(2));
    const alive = new Set([72]);
    processes.read.mockImplementation(async (pid: number) =>
      alive.has(pid) ? 'boot:1' : 'boot:2',
    );
    await service.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(runsMs);
    expect(host.homeWriteEnd).not.toHaveBeenCalled();
    alive.clear();
    await jest.advanceTimersByTimeAsync(1_000);
    const confirmed = host.homeWriteEnd.mock.calls.map(([, , body]) => body.writeId);
    expect(confirmed).toEqual(['hw-1', 'hw-2']);
    expect(files.rescan).toHaveBeenCalledTimes(2);
    expect(writes.list().length).toBe(0);
  });

  it.each([
    ['a VM that does not answer', unreachable()],
    ['GIT_CHECKPOINT_INCOMPLETE', refused('GIT_CHECKPOINT_INCOMPLETE')],
  ])(
    'stops the batch at %s, keeps the later members, and retries them with one more sync check',
    async (_case, error) => {
      for (const n of [1, 2, 3, 4]) writes.put(saved(n));
      processes.read.mockResolvedValue('boot:2');
      const seen: [string, string[]][] = [];
      host.homeWriteEnd.mockImplementation(async (_r, _p, { writeId }) => {
        seen.push([writeId, writes.list().map((write) => write.writeId)]);
        if (writeId === 'hw-2' && seen.length === 2) throw error;
        return record();
      });
      await service.onApplicationBootstrap();
      await jest.advanceTimersByTimeAsync(10_000);
      expect(seen).toEqual([
        ['hw-1', ['hw-1', 'hw-2', 'hw-3', 'hw-4']],
        ['hw-2', ['hw-2', 'hw-3', 'hw-4']],
        ['hw-2', ['hw-2', 'hw-3', 'hw-4']],
        ['hw-3', ['hw-3', 'hw-4']],
        ['hw-4', ['hw-4']],
      ]);
      expect(files.rescan).toHaveBeenCalledTimes(4);
      expect(writes.list().length).toBe(0);
    },
  );

  it('leaves out a saved write that is not tracked until its project settles', async () => {
    writes.put(saved(1));
    bindings.list.mockResolvedValue([{ projectId: 'p', remoteId: 'r', state: 'remote' }]);
    host.gitCoordinatorStatus.mockRejectedValue(unreachable());
    processes.read.mockResolvedValueOnce('boot:1').mockResolvedValue('boot:2');
    await service.onApplicationBootstrap();
    const { writeId } = await service.acquire('p', 77, signal);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(host.homeWriteEnd.mock.calls.map(([, , body]) => body.writeId)).toEqual([writeId]);
    expect(writes.list().map((write) => write.writeId)).toEqual(['hw-1']);
  });

  it('confirms a saved write after a restart without its supervisor', async () => {
    writes.put(saved(1, { pid: 77 }));
    processes.read.mockResolvedValue('boot:2');
    service.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(300);
    expect(host.homeWriteEnd).toHaveBeenCalledWith(
      'r',
      'p',
      expect.objectContaining({ writeId: 'hw-1', expectedGeneration: 3 }),
    );
  });
});
