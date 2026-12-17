import type { RemotePollListener } from '../ports/remote-health.port';
import { FakeFileSyncService } from '../../file-sync/testing/fake-file-sync.service';
import { FolderPairs } from './folder-pair';
import type { ProjectReplicaChanges } from '@devchain/shared';
import { resetEnvConfig } from '../../../common/config/env.config';
import { ReplicaApplyError } from '../../../common/errors/error-types';
import type { RemoteProjectBinding } from '../../storage/models/domain.models';
import { RemoteHostRequestError } from '../operations/remote-host.client';
import { RemoteRoutineScheduler, type VmRead } from './remote-routine-scheduler.service';
import { RemoteLiveSyncService } from './remote-live-sync.service';
import { RemoteFileSyncService } from './remote-file-sync.service';

const PROJECT = 'project-1';
const REMOTE = 'remote-1';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

function changes(
  cursor: string,
  overrides: { epics?: number; statuses?: string[]; idSets?: string[] } = {},
): ProjectReplicaChanges {
  const epics = Array.from({ length: overrides.epics ?? 0 }, (_, i) => ({ id: `epic-${i}` }));
  return {
    cursor,
    replica: {
      version: 1,
      scope: 'live',
      generatedAt: cursor,
      workspace: { id: 'ws-1', name: 'Team' },
      tables: {
        projects: [{ id: PROJECT }],
        statuses: (overrides.statuses ?? ['New']).map((label) => ({ id: label, label })),
        tags: [],
        providers: [],
        agent_profiles: [],
        profile_provider_configs: [],
        agents: [],
        epics,
        epic_tags: [],
        epic_comments: [],
        epic_relations: [],
        epic_time_segments: [],
      },
    },
    ...(overrides.idSets && {
      idSets: {
        epics: overrides.idSets,
        epic_comments: [],
        epic_relations: [],
        epic_time_segments: [],
      },
    }),
  } as unknown as ProjectReplicaChanges;
}

describe('RemoteLiveSyncService', () => {
  let binding: RemoteProjectBinding;
  let online: boolean;
  let apiKeyRejected: boolean;
  let versionMatches: boolean;
  const listeners = new Set<RemotePollListener>();
  const registerPollListener = (listener: RemotePollListener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const health = { getState: jest.fn(), registerPollListener };
  let homeEpicIds: string[];
  let bindings: { list: jest.Mock; get: jest.Mock; update: jest.Mock };
  let host: { changes: jest.Mock; exportReplica: jest.Mock };
  let applier: { apply: jest.Mock };
  let builder: { build: jest.Mock };
  let service: RemoteLiveSyncService;
  let files: { tick: jest.Mock; forget: jest.Mock };

  beforeEach(() => {
    process.env.REMOTES_SYNC_INTERVAL_MS = '1000';
    process.env.REMOTES_RECONCILE_INTERVAL_MS = '60000';
    resetEnvConfig();
    binding = {
      projectId: PROJECT,
      remoteId: REMOTE,
      state: 'remote',
      hostCursor: '2026-09-22T10:00:00.000Z',
      syncError: null,
      syncFailedAt: null,
      createdAt: 't',
      updatedAt: 't',
    };
    online = true;
    apiKeyRejected = false;
    homeEpicIds = [];
    bindings = {
      list: jest.fn(async () => [binding]),
      get: jest.fn(async () => ({ ...binding })),
      update: jest.fn(async (_projectId: string, data: Partial<RemoteProjectBinding>) => {
        binding = { ...binding, ...data };
        return binding;
      }),
    };
    host = {
      changes: jest.fn(async (_r: string, _p: string, { full }: { full: boolean }) =>
        changes('2026-09-22T10:00:05.000Z', full ? { idSets: [] } : undefined),
      ),
      exportReplica: jest.fn(async () => ({ generatedAt: '2026-09-22T10:01:00.000Z' })),
    };
    applier = { apply: jest.fn(async () => []) };
    builder = {
      build: jest.fn(async () => ({
        ok: true,
        idSets: {
          epics: homeEpicIds,
          epic_comments: [],
          epic_relations: [],
          epic_time_segments: [],
        },
      })),
    };
    versionMatches = true;
    health.getState
      .mockReset()
      .mockImplementation((remoteId: string) =>
        remoteId === REMOTE
          ? { online, apiKeyRejected, versionMatches }
          : { online: true, versionMatches: true },
      );
    files = { tick: jest.fn(async () => undefined), forget: jest.fn() };
    service = new RemoteLiveSyncService(
      health as never,
      bindings as never,
      host as never,
      applier as never,
      builder as never,
      files as never,
      new RemoteRoutineScheduler(),
    );
  });

  afterEach(async () => {
    await service.onApplicationShutdown();
    listeners.clear();
    jest.useRealTimers();
    delete process.env.REMOTES_SYNC_INTERVAL_MS;
    delete process.env.REMOTES_RECONCILE_INTERVAL_MS;
    resetEnvConfig();
  });

  it.each(
    (['force_sync'] as const).flatMap((kind) =>
      (['running', 'failed'] as const).map((state) => ({ kind, state })),
    ),
  )(
    'retains the $state $kind hold after restarting live sync while DB pulls continue',
    async ({ kind, state }) => {
      const storage = {
        listRemoteOperations: jest.fn(async () => [{ kind, state }]),
      };
      const fileBoundary = {
        ensureFolder: jest.fn(),
        device: jest.fn(),
      };
      const folderPairs = { for: jest.fn() };
      const index = { refreshIndexFromHead: jest.fn() };
      for (let boot = 0; boot < 2; boot++) {
        await service.onApplicationShutdown();
        const health = {
          getState: () => ({ online: true, versionMatches: true }),
          registerPollListener,
        };
        const upkeep = new RemoteFileSyncService(
          fileBoundary as never,
          host as never,
          bindings as never,
          health as never,
          {} as never,
          index as never,
          {} as never,
          storage as never,
          {} as never,
          {} as never,
          {} as never,
          {} as never,
          {} as never,
          {} as never,
          folderPairs,
        );
        service = new RemoteLiveSyncService(
          health as never,
          bindings as never,
          host as never,
          applier as never,
          builder as never,
          upkeep,
          new RemoteRoutineScheduler(),
        );
        await service.onApplicationBootstrap();
        await service.syncNow(PROJECT);
      }
      expect(host.changes).toHaveBeenCalledTimes(2);
      expect(applier.apply).toHaveBeenCalledTimes(2);
      expect(storage.listRemoteOperations).toHaveBeenCalledWith({
        projectId: PROJECT,
        kinds: ['force_sync'],
        states: ['running', 'failed'],
        limit: 1,
      });
      expect(fileBoundary.ensureFolder).not.toHaveBeenCalled();
      expect(fileBoundary.device).not.toHaveBeenCalled();
      expect(folderPairs.for).not.toHaveBeenCalled();
      expect(index.refreshIndexFromHead).not.toHaveBeenCalled();
    },
  );

  it('pulls since the binding cursor, applies live, then advances the cursor', async () => {
    host.changes.mockResolvedValueOnce(changes('2026-09-22T10:00:05.000Z', { epics: 1 }));
    service.start(PROJECT, REMOTE);

    await service.syncNow(PROJECT);

    expect(host.changes).toHaveBeenCalledWith(REMOTE, PROJECT, {
      since: '2026-09-22T10:00:00.000Z',
      full: false,
    });
    expect(applier.apply).toHaveBeenCalledWith(expect.objectContaining({ scope: 'live' }), {
      mode: 'live',
      remoteId: REMOTE,
      cursor: '2026-09-22T10:00:05.000Z',
      idSets: undefined,
      createMissingProviders: true,
    });
    expect(binding.hostCursor).toBe('2026-09-22T10:00:05.000Z');
  });

  it('skips the apply and the cursor write when a pull changes nothing', async () => {
    service.start(PROJECT, REMOTE);
    await service.syncNow(PROJECT);
    applier.apply.mockClear();
    bindings.update.mockClear();

    await service.syncNow(PROJECT);

    expect(applier.apply).not.toHaveBeenCalled();
    expect(bindings.update).not.toHaveBeenCalled();
  });

  it('applies when a whole-arriving table changed even with no epic rows', async () => {
    service.start(PROJECT, REMOTE);
    await service.syncNow(PROJECT);
    applier.apply.mockClear();
    host.changes.mockResolvedValueOnce(
      changes('2026-09-22T10:00:06.000Z', { statuses: ['New', 'Done'] }),
    );

    await service.syncNow(PROJECT);

    expect(applier.apply).toHaveBeenCalledTimes(1);
  });

  it('never moves the cursor backwards', async () => {
    host.changes.mockResolvedValueOnce(changes('2026-09-22T09:00:00.000Z', { epics: 1 }));
    service.start(PROJECT, REMOTE);

    await service.syncNow(PROJECT);

    expect(applier.apply).toHaveBeenCalledTimes(1);
    expect(binding.hostCursor).toBe('2026-09-22T10:00:00.000Z');
    expect(bindings.update).not.toHaveBeenCalled();
  });

  it('starts from a full reconcile at startup and passes the ID sets to the applier', async () => {
    host.changes.mockResolvedValueOnce(
      changes('2026-09-22T10:00:05.000Z', { idSets: ['epic-kept'] }),
    );
    homeEpicIds = ['epic-kept', 'epic-deleted-on-host'];
    await service.onApplicationBootstrap();

    await service.syncNow(PROJECT);
    await service.syncNow(PROJECT);

    expect(host.changes.mock.calls.map(([, , options]) => options.full)).toEqual([true, false]);
    expect(applier.apply).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ idSets: expect.objectContaining({ epics: ['epic-kept'] }) }),
    );
  });

  it('skips a full reconcile whose ID sets already match home', async () => {
    homeEpicIds = ['b', 'a'];
    service.start(PROJECT, REMOTE);
    await service.syncNow(PROJECT);
    applier.apply.mockClear();
    host.changes.mockResolvedValueOnce(changes('2026-09-22T10:00:07.000Z', { idSets: ['a', 'b'] }));
    service.start(PROJECT, REMOTE, { full: true });

    await service.syncNow(PROJECT);

    expect(host.changes).toHaveBeenLastCalledWith(
      REMOTE,
      PROJECT,
      expect.objectContaining({ full: true }),
    );
    expect(applier.apply).not.toHaveBeenCalled();
  });

  function notifyLoss() {
    for (const listener of listeners) listener.lost(REMOTE);
  }

  function outage() {
    online = false;
    notifyLoss();
    online = true;
    for (const listener of listeners) listener.polled(REMOTE);
  }

  const fullFlags = () => host.changes.mock.calls.map(([, , options]) => options.full);

  it.each(['offline', 'rejected', 'unknown'] as const)(
    'remembers %s initial health before the first slot or bootstrap',
    async (state) => {
      online = state === 'rejected';
      apiKeyRejected = state === 'rejected';
      if (state === 'unknown') health.getState.mockReturnValueOnce(undefined);
      service.start(PROJECT, REMOTE);
      online = true;
      apiKeyRejected = false;
      await service.syncNow(PROJECT);
      await service.pullNow(PROJECT);
      expect(fullFlags()).toEqual([true, false]);
    },
  );

  it('keeps the listener synchronous and conservative if cached health cannot be read', async () => {
    service.start(PROJECT, REMOTE);
    health.getState.mockImplementationOnce(() => {
      throw new Error('cache unavailable');
    });
    notifyLoss();
    expect(bindings.get).not.toHaveBeenCalled();
    expect(host.changes).not.toHaveBeenCalled();
    expect(bindings.update).not.toHaveBeenCalled();
    await service.syncNow(PROJECT);
    await service.syncNow(PROJECT);
    expect(fullFlags()).toEqual([true, false]);
  });

  it('keeps an ID reconciliation due if the host omitted complete IDs', async () => {
    service.start(PROJECT, REMOTE);
    await service.syncNow(PROJECT);
    outage();
    host.changes.mockResolvedValueOnce(changes('2026-09-22T10:00:06.000Z'));
    await service.syncNow(PROJECT);
    await service.syncNow(PROJECT);
    await service.syncNow(PROJECT);
    expect(fullFlags()).toEqual([false, true, true, false]);
    expect(binding.hostCursor).toBe('2026-09-22T10:00:05.000Z');
  });

  it('ignores repeated version-only loss and unregisters at shutdown', async () => {
    service.start(PROJECT, REMOTE);
    await service.onApplicationBootstrap();
    expect(listeners.size).toBe(1);
    await service.syncNow(PROJECT);
    versionMatches = false;
    notifyLoss();
    notifyLoss();
    await service.pullNow(PROJECT);
    notifyLoss();
    await service.pullNow(PROJECT);
    expect(fullFlags()).toEqual([true, false, false]);
    await service.onApplicationShutdown();
    expect(listeners.size).toBe(0);
  });

  it('retires the missed outage when the same project starts a new lifetime on the same VM', async () => {
    service.start(PROJECT, REMOTE);
    outage();
    await service.stop(PROJECT);
    service.start(PROJECT, REMOTE);
    await service.syncNow(PROJECT);
    expect(fullFlags()).toEqual([false]);
  });

  it.each(['offline', 'key rejection'])(
    'observes 20 seconds of %s behind saturated reads at the default cadence',
    async (reason) => {
      jest.useFakeTimers().setSystemTime(0);
      await service.onApplicationShutdown();
      process.env.REMOTES_SYNC_INTERVAL_MS = '5000';
      resetEnvConfig();
      service = new RemoteLiveSyncService(
        health as never,
        bindings as never,
        host as never,
        applier as never,
        builder as never,
        files as never,
        new RemoteRoutineScheduler(),
      );
      const projects = Array.from({ length: 16 }, (_, i) => 'p' + i);
      const gate = deferred();
      bindings.get.mockImplementation(async (projectId: string) => ({
        ...binding,
        projectId,
        remoteId: projectId.startsWith('healthy') ? 'other' : REMOTE,
      }));
      const calls: string[] = [];
      host.changes.mockImplementation(
        async (remoteId: string, id: string, { full }: { full: boolean }) => {
          if (remoteId === REMOTE && calls.length < 3) {
            calls.push(id);
            await gate.promise;
          }
          return changes('2026-09-22T10:00:05.000Z', full ? { idSets: [] } : undefined);
        },
      );
      for (const id of projects) {
        service.start(id, REMOTE);
        service.start('healthy' + id, 'other');
      }
      const attempts = (id: string) =>
        host.changes.mock.calls.filter(([, p]) => p === id).map(([, , options]) => options.full);
      try {
        await jest.advanceTimersByTimeAsync(5000);
        expect(calls).toHaveLength(3);
        online = reason !== 'offline';
        apiKeyRejected = reason === 'key rejection';
        notifyLoss();
        notifyLoss();
        await jest.advanceTimersByTimeAsync(20000);
        expect(host.changes.mock.calls.filter(([r]) => r === REMOTE)).toHaveLength(3);
        online = true;
        apiKeyRejected = false;
        for (const listener of listeners) listener.polled(REMOTE);
      } finally {
        gate.resolve();
      }
      await jest.advanceTimersByTimeAsync(10000);
      for (const id of projects) {
        const held = calls.includes(id) ? 1 : 0;
        expect(attempts(id).slice(held, held + 2)).toEqual([true, false]);
        expect(attempts('healthy' + id)).toEqual(Array(7).fill(false));
      }
    },
  );

  it.each(['binding', 'upkeep'])(
    'captures an outage during %s preparation at the first changes dispatch',
    async (boundary) => {
      const gate = deferred(),
        started = deferred();
      const held = async () => {
        started.resolve();
        await gate.promise;
        return binding;
      };
      if (boundary === 'binding') bindings.get.mockImplementationOnce(held);
      else files.tick.mockImplementationOnce(held);
      service.start(PROJECT, REMOTE);
      const first = service.syncNow(PROJECT);
      await started.promise;
      outage();
      expect(host.changes).not.toHaveBeenCalled();
      gate.resolve();
      await first;
      await service.pullNow(PROJECT);
      expect(fullFlags()).toEqual([true, false]);
    },
  );

  it.each([
    'incremental',
    'full',
    'apply',
    'cursor',
    'ID check',
    'export',
    'snapshot apply',
    'snapshot cursor',
  ] as const)('preserves a newer reconciliation request across an older %s', async (boundary) => {
    const snapshot = boundary === 'export' || boundary.startsWith('snapshot');
    if (snapshot) binding.syncError = 'retry';
    service.start(PROJECT, REMOTE);
    if (boundary === 'ID check') {
      await service.syncNow(PROJECT);
      host.changes.mockClear();
      applier.apply.mockClear();
      bindings.update.mockClear();
    }
    if (boundary !== 'incremental') outage();
    if (boundary === 'ID check') service.start(PROJECT, REMOTE, { full: true });
    const entered = deferred(),
      gate = deferred();
    const hold = async () => {
      entered.resolve();
      await gate.promise;
    };
    if (boundary === 'incremental' || boundary === 'full')
      host.changes.mockImplementationOnce(async () => {
        await hold();
        return changes('2026-09-22T10:00:05.000Z', { epics: 1, idSets: [] });
      });
    if (boundary === 'apply' || boundary === 'snapshot apply')
      applier.apply.mockImplementationOnce(async () => {
        await hold();
        return [];
      });
    if (boundary === 'cursor' || boundary === 'snapshot cursor') {
      const update = bindings.update.getMockImplementation()!;
      bindings.update.mockImplementationOnce(async (...args) => {
        await hold();
        return update(...args);
      });
    }
    if (boundary === 'ID check') {
      const build = builder.build.getMockImplementation()!;
      builder.build.mockImplementationOnce(async () => {
        await hold();
        return build();
      });
    }
    if (boundary === 'export')
      host.exportReplica.mockImplementationOnce(async () => {
        await hold();
        return { generatedAt: '2026-09-22T10:01:00.000Z' };
      });
    const old = service.syncNow(PROJECT);
    await entered.promise;
    if (['full', 'cursor', 'snapshot apply'].includes(boundary))
      service.start(PROJECT, REMOTE, { full: true });
    else outage();
    gate.resolve();
    await old;
    if (boundary === 'ID check') {
      expect(applier.apply).not.toHaveBeenCalled();
      expect(bindings.update).not.toHaveBeenCalled();
    }
    await service.pullNow(PROJECT);
    await service.syncNow(PROJECT);
    expect(fullFlags()).toEqual([...(snapshot ? [] : [boundary !== 'incremental']), true, false]);
    expect(binding.syncError).toBeNull();
    expect(binding.hostCursor).toBe(
      snapshot ? '2026-09-22T10:01:00.000Z' : '2026-09-22T10:00:05.000Z',
    );
  });

  it('pulls nothing while the remote is offline and reconciles fully once it is back', async () => {
    service.start(PROJECT, REMOTE);
    online = false;
    await service.syncNow(PROJECT);
    await service.syncNow(PROJECT);
    expect(host.changes).not.toHaveBeenCalled();

    online = true;
    await service.syncNow(PROJECT);
    await service.syncNow(PROJECT);

    expect(host.changes.mock.calls.map(([, , options]) => options.full)).toEqual([true, false]);
  });

  it("pulls nothing while the VM rejects this PC's API key and reconciles fully after", async () => {
    service.start(PROJECT, REMOTE);
    apiKeyRejected = true;
    await service.syncNow(PROJECT);
    expect(host.changes).not.toHaveBeenCalled();

    apiKeyRejected = false;
    await service.syncNow(PROJECT);

    expect(host.changes.mock.calls.map(([, , options]) => options.full)).toEqual([true]);
  });

  it('treats an unreachable host as a skipped tick', async () => {
    host.changes.mockRejectedValueOnce(
      new RemoteHostRequestError('down', {
        remoteId: REMOTE,
        path: '/',
        status: null,
        hostCode: null,
      }),
    );
    service.start(PROJECT, REMOTE);
    outage();

    await service.syncNow(PROJECT);

    expect(applier.apply).not.toHaveBeenCalled();
    expect(bindings.update).not.toHaveBeenCalled();
    await service.syncNow(PROJECT);
    await service.syncNow(PROJECT);
    expect(fullFlags()).toEqual([true, true, false]);
  });

  it('records a failed apply, re-snapshots with home env kept, then clears the failure', async () => {
    host.changes.mockResolvedValueOnce(changes('2026-09-22T10:00:05.000Z', { epics: 1 }));
    applier.apply.mockRejectedValueOnce(new ReplicaApplyError('epics', 'epic-0', 'boom'));
    service.start(PROJECT, REMOTE);

    await service.syncNow(PROJECT);

    expect(bindings.update.mock.calls.map(([, data]) => data)).toEqual([
      { syncError: 'Replica apply failed at epics row epic-0: boom' },
      { syncError: null, hostCursor: '2026-09-22T10:01:00.000Z' },
    ]);
    expect(host.exportReplica).toHaveBeenCalledWith(REMOTE, PROJECT, 'attach');
    expect(applier.apply).toHaveBeenLastCalledWith(
      { generatedAt: '2026-09-22T10:01:00.000Z' },
      {
        mode: 'full',
        remoteId: REMOTE,
        cursor: '2026-09-22T10:01:00.000Z',
        keepInstanceConfig: true,
        createMissingProviders: true,
      },
    );
    expect(binding.state).toBe('remote');
    expect(binding.syncError).toBeNull();
  });

  it('uses the full requirement at recovery export when a loss follows failed apply', async () => {
    service.start(PROJECT, REMOTE);
    applier.apply.mockRejectedValueOnce(new ReplicaApplyError('epics', 'epic-0', 'conflict'));
    const update = bindings.update.getMockImplementation()!;
    bindings.update.mockImplementationOnce(async (...args) => {
      outage();
      return update(...args);
    });
    await service.syncNow(PROJECT);
    expect(host.exportReplica).toHaveBeenCalledTimes(1);
    expect(binding.syncError).toBeNull();
    await service.syncNow(PROJECT);
    expect(fullFlags()).toEqual([false, false]);
  });

  it('keeps the failure and waits a reconcile interval before retrying a failed re-snapshot', async () => {
    jest.useFakeTimers();
    host.changes.mockResolvedValueOnce(changes('2026-09-22T10:00:05.000Z', { epics: 1 }));
    applier.apply.mockRejectedValueOnce(new ReplicaApplyError('epics', 'epic-0', 'boom'));
    host.exportReplica.mockRejectedValueOnce(new Error('export failed'));
    service.start(PROJECT, REMOTE);

    await service.syncNow(PROJECT);
    await service.syncNow(PROJECT);

    expect(binding.syncError).toBe('Replica apply failed at epics row epic-0: boom');
    expect(host.exportReplica).toHaveBeenCalledTimes(1);
    expect(host.changes).toHaveBeenCalledTimes(1);
    expect(binding.hostCursor).toBe('2026-09-22T10:00:00.000Z');
    outage();
    jest.setSystemTime(Date.now() + 60_000);
    await service.syncNow(PROJECT);
    expect(host.exportReplica).toHaveBeenCalledTimes(2);
    expect(binding.syncError).toBeNull();
    expect(binding.hostCursor).toBe('2026-09-22T10:01:00.000Z');
    await service.syncNow(PROJECT);
    expect(fullFlags()).toEqual([false, false]);
  });

  it('resumes a persisted failure with a re-snapshot after a restart, not an incremental pull', async () => {
    // The previous process recorded the failure and its re-snapshot never succeeded.
    binding = { ...binding, syncError: 'Replica apply failed at epics row epic-0: boom' };
    await service.onApplicationBootstrap();

    await service.syncNow(PROJECT);

    expect(host.changes).not.toHaveBeenCalled();
    expect(host.exportReplica).toHaveBeenCalledWith(REMOTE, PROJECT, 'attach');
    expect(bindings.update.mock.calls.map(([, data]) => data)).toEqual([
      { syncError: null, hostCursor: '2026-09-22T10:01:00.000Z' },
    ]);
    expect(binding.syncError).toBeNull();
  });

  it.each([true, false])(
    'completes multi-read turns under sustained 200 ms jitter (ownership registered first: %s)',
    async (first) => {
      jest.useFakeTimers().setSystemTime(0);
      const interval = 5000;
      process.env.REMOTES_SYNC_INTERVAL_MS = String(interval);
      resetEnvConfig();
      const scheduler = new RemoteRoutineScheduler();
      const targets = Array.from({ length: 16 }, (_, i) => 'p' + i);
      const complete = new Map<string, number>();
      const last = new Map<string, number>();
      let peak = 0,
        peakSync = 0,
        sync = 0,
        active = 0,
        calls = 0,
        gap = 0;
      const finish = (key: string) => {
        if (!key.startsWith('file')) gap = Math.max(gap, Date.now() - (last.get(key) ?? 0));
        last.set(key, Date.now());
        complete.set(key, (complete.get(key) ?? 0) + 1);
      };
      const vm = async (ownership = false) => {
        peak = Math.max(peak, ++active);
        if (!ownership) peakSync = Math.max(peakSync, ++sync);
        await new Promise((resolve) => setTimeout(resolve, 188 + ((calls++ * 13) % 25)));
        active--;
        if (!ownership) sync--;
      };
      const register = () =>
        scheduler.registerOwnership(interval, async ({ read, projectId }) => {
          await read(() => vm(true));
          finish('git' + projectId);
        });
      if (first) register();
      bindings.get.mockImplementation(async (projectId: string) => ({ ...binding, projectId }));
      const home = new FakeFileSyncService();
      const peer = new FakeFileSyncService();
      await home.addPeer(peer.device());
      for (const id of targets) {
        home.gitProjects.add(id);
        for (const kind of ['code', 'git'] as const) {
          await home.ensureFolder({
            projectId: id,
            kind,
            type: kind === 'code' ? 'sendreceive' : 'receiveonly',
            peerDeviceId: peer.deviceId,
            ignores: [],
          });
          await peer.ensureFolder({
            projectId: id,
            kind,
            type: kind === 'code' ? 'sendreceive' : 'sendonly',
            peerDeviceId: home.deviceId,
            ignores: [],
          });
        }
      }
      const folders = home.projectFolders.bind(home);
      home.projectFolders = async (id) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return folders(id);
      };
      const client = {
        ...host,
        gitCoordinatorStatus: async () => {
          await vm();
          return {
            owner: 'vm',
            generation: 0,
            homeWrites: {},
            vmHolds: {},
            transition: null,
            worktreeBranches: [],
          };
        },
        syncDevice: async () => {
          await vm();
          return peer.device();
        },
        syncFolderIgnores: async (_r: string, id: string) => {
          await vm();
          return peer.installedIgnores(id);
        },
        syncFolderConfiguration: async (_r: string, id: string) => {
          await vm();
          return peer.folderConfiguration(id);
        },
        syncStatus: async (_r: string, ...args: Parameters<typeof peer.status>) => {
          await vm();
          return peer.status(...args);
        },
        syncPeer: async () => new Promise((resolve) => setTimeout(resolve, 200)),
        syncFolders: (_r: string, req: Parameters<typeof peer.ensureFolder>[0]) =>
          peer.ensureFolder(req),
        syncFolderType: (_r: string, ...args: Parameters<typeof peer.updateFolder>) =>
          peer.updateFolder(...args),
        syncScan: (_r: string, id: string) => peer.rescan(id),
      };
      const owners = {
        get: () => 'vm',
        revision: () => 0,
        verdict: () => 'in_sync',
        fence: () => ({ expectedGeneration: 0, transitionId: null }),
      };
      const health = {
        getState: () => ({ online: true, versionMatches: true }),
        registerPollListener,
      };
      const upkeep = new RemoteFileSyncService(
        home as never,
        client as never,
        bindings as never,
        health as never,
        { get: () => [] } as never,
        {
          headReflogSignature: async () => null,
          mirroredHead: async (id: string) => {
            finish('file' + id);
            return null;
          },
        } as never,
        { install: async () => null } as never,
        { listRemoteOperations: async () => [] } as never,
        { get: () => ({ enabled: false }) } as never,
        {} as never,
        owners as never,
        {} as never,
        { evaluate: async () => [] } as never,
        {} as never,
        new FolderPairs(home as never, client as never, owners as never),
      );
      service = new RemoteLiveSyncService(
        health as never,
        bindings as never,
        host as never,
        applier as never,
        builder as never,
        upkeep,
        scheduler,
      );
      host.changes.mockImplementation(async (_remote: string, id: string) => {
        await vm();
        finish('pull' + id);
        return changes('2026-09-22T10:00:05.000Z');
      });
      for (const id of targets.slice(0, 12)) service.start(id, REMOTE);
      if (!first) register();
      for (const id of targets.slice(12)) service.start(id, REMOTE);
      try {
        await jest.advanceTimersByTimeAsync(8 * interval);
        for (const id of targets)
          expect(upkeep.upkeepState(id)).toMatchObject({ done: true, problem: null });
        await jest.advanceTimersByTimeAsync(112 * interval);
        expect(peak).toBeLessThanOrEqual(4);
        expect(peakSync).toBeLessThanOrEqual(3);
        for (const id of targets)
          for (const op of ['file', 'pull', 'git']) {
            expect(complete.get(op + id) ?? 0).toBeGreaterThanOrEqual(60);
            expect(Date.now() - (last.get(op + id) ?? 0)).toBeLessThanOrEqual(2 * interval);
          }
        expect(gap).toBeLessThanOrEqual(2 * interval);
      } finally {
        const stop = service.onApplicationShutdown();
        await jest.advanceTimersByTimeAsync(1000);
        await stop;
      }
    },
    30000,
  );

  it('keeps denied file work eligible after a joined replica and waits outside the exclusive queue', async () => {
    const start = deferred();
    const scan = deferred();
    const exclusive = deferred();
    const events: string[] = [];
    const gate = deferred();
    files.tick.mockImplementation(
      async (id: string, _r: string, _active: unknown, _signal: unknown, read: VmRead) => {
        if (id !== PROJECT) return;
        await read(async () => {
          events.push('status');
        });
        start.resolve();
        await scan.promise;
        await read(async () => {
          events.push('maintained');
        });
      },
    );
    jest.useFakeTimers().setSystemTime(0);
    bindings.get.mockImplementation(async (projectId: string) => ({ ...binding, projectId }));
    host.changes.mockImplementation(async (_remote: string, id: string) => {
      if (id !== PROJECT && id !== 'other') await gate.promise;
      events.push(id);
      return changes('2026-09-22T10:00:05.000Z');
    });
    for (const id of ['one', 'two', PROJECT, 'three']) service.start(id, REMOTE);
    await jest.advanceTimersByTimeAsync(1000);
    await start.promise;
    try {
      const joined = service.syncNow(PROJECT);
      scan.resolve();
      await jest.advanceTimersByTimeAsync(0);
      expect(events).toEqual(['status', PROJECT]);
      await joined;
      const save = service.runExclusive(PROJECT, () => exclusive.promise);
      service.start('other', REMOTE);
      gate.resolve();
      await jest.advanceTimersByTimeAsync(180);
      expect(events).toContain('other');
      expect(events).not.toContain('maintained');
      exclusive.resolve();
      await save;
      await jest.advanceTimersByTimeAsync(20);
      expect(events.filter((e) => e === 'maintained')).toHaveLength(1);
      expect(events.filter((e) => e === PROJECT)).toHaveLength(1);
    } finally {
      gate.resolve();
      scan.resolve();
      exclusive.resolve();
    }
  });

  async function saturate(projects = [PROJECT, 'snapshot', 'second', 'third']) {
    jest.useFakeTimers().setSystemTime(0);
    const gate = deferred();
    bindings.get.mockImplementation(async (projectId: string) => ({
      ...binding,
      projectId,
      syncError: projectId === 'snapshot' ? 'failed' : null,
    }));
    host.exportReplica.mockImplementation(async () => {
      await gate.promise;
      return { generatedAt: '2026-09-22T10:01:00.000Z' };
    });
    host.changes.mockImplementation(async (_: string, projectId: string) => {
      if (projectId !== PROJECT) await gate.promise;
      return changes('2026-09-22T10:00:05.000Z');
    });
    for (const id of projects) service.start(id, REMOTE);
    await jest.advanceTimersByTimeAsync(1000);
    return gate;
  }

  it.each([
    { join: false, outcome: 'yields the queue and resumes when capacity returns' },
    { join: true, outcome: 'serves both syncNow callers before capacity returns' },
  ])('when reads fill during upkeep, $outcome', async ({ join }) => {
    const scan = deferred();
    const replica = deferred();
    files.tick.mockImplementationOnce(() => scan.promise);
    const gate = await saturate(['second', 'snapshot', PROJECT, 'third']);
    let synced = 0;
    let saved = false;
    const projectReads = () => host.changes.mock.calls.filter(([, id]) => id === PROJECT);
    try {
      expect(files.tick.mock.calls[0][0]).toBe(PROJECT);
      expect(host.changes).toHaveBeenCalledTimes(2);
      expect(host.exportReplica).toHaveBeenCalledTimes(1);
      host.changes.mockImplementationOnce(async () => {
        await replica.promise;
        return changes('2026-09-22T10:00:05.000Z');
      });
      const callers = join
        ? [1, 2].map(async () => {
            await service.syncNow(PROJECT);
            synced++;
          })
        : [];
      outage();
      scan.resolve();
      await jest.advanceTimersByTimeAsync(0);
      const save = service.runExclusive(PROJECT, async () => {
        saved = true;
      });
      await jest.advanceTimersByTimeAsync(0);
      expect(projectReads()).toHaveLength(join ? 1 : 0);
      expect(synced).toBe(0);
      expect(saved).toBe(!join);
      replica.resolve();
      await jest.advanceTimersByTimeAsync(0);
      expect(synced).toBe(callers.length);
      expect(saved).toBe(true);
      await Promise.all([...callers, save]);
    } finally {
      scan.resolve();
      replica.resolve();
      gate.resolve();
    }
    await jest.advanceTimersByTimeAsync(0);
    expect(projectReads()).toHaveLength(1);
    expect(projectReads()[0][2].full).toBe(true);
    expect(files.tick).toHaveBeenCalledTimes(4);
  });

  it('queues an explicit refresh behind an exclusive save even if the routine turn is still waiting', async () => {
    const gate = await saturate();
    const exclusive = deferred();
    try {
      const save = service.runExclusive(PROJECT, () => exclusive.promise);
      const joined = [service.syncNow(PROJECT), service.syncNow(PROJECT)];
      await jest.advanceTimersByTimeAsync(0);
      expect(host.changes.mock.calls.filter(([, id]) => id === PROJECT)).toHaveLength(0);
      exclusive.resolve();
      await Promise.all([save, ...joined]);
      expect(host.changes.mock.calls.filter(([, id]) => id === PROJECT)).toHaveLength(1);
    } finally {
      exclusive.resolve();
      gate.resolve();
    }
    await jest.advanceTimersByTimeAsync(1);
    expect(host.changes.mock.calls.filter(([, id]) => id === PROJECT)).toHaveLength(1);
  });

  it('leaves explicit pulls and exclusive work free while a routine pull waits and skips a now busy project', async () => {
    const gate = await saturate();
    const exclusive = deferred();
    const events: string[] = [];
    try {
      expect(files.tick).toHaveBeenCalledTimes(3);
      expect(host.exportReplica).toHaveBeenCalledTimes(1);
      const sync = service.syncNow(PROJECT);
      await jest.advanceTimersByTimeAsync(0);
      const pull = service.pullNow(PROJECT);
      const save = service.runExclusive(PROJECT, async () => {
        events.push('saving');
        await exclusive.promise;
      });
      await jest.advanceTimersByTimeAsync(0);
      expect(events).toEqual(['saving']);
      expect(host.changes.mock.calls.filter(([, id]) => id === PROJECT)).toHaveLength(2);
      gate.resolve();
      await jest.advanceTimersByTimeAsync(0);
      exclusive.resolve();
      await Promise.all([sync, pull, save]);
      expect(files.tick).toHaveBeenCalledTimes(5);
    } finally {
      gate.resolve();
      exclusive.resolve();
    }
  });

  it.each(['stop and reattach', 'replace', 'shutdown'])(
    'drops pending pulls on %s',
    async (action) => {
      const gate = await saturate();
      let shutdown: Promise<void> | undefined;
      try {
        if (action === 'shutdown') shutdown = service.onApplicationShutdown();
        else if (action === 'replace') service.start(PROJECT, 'new-vm');
        else {
          await service.stop(PROJECT);
          service.start(PROJECT, REMOTE);
        }
      } finally {
        gate.resolve();
      }
      await shutdown;
      await jest.advanceTimersByTimeAsync(0);
      expect(files.tick).toHaveBeenCalledTimes(3);
      if (action === 'stop and reattach') {
        await service.pullNow(PROJECT);
        expect(host.changes.mock.calls.filter(([, id]) => id === PROJECT)).toHaveLength(1);
      }
    },
  );

  it('rechecks the binding and active queue after admission before starting file upkeep', async () => {
    jest.useFakeTimers();
    const gate = deferred();
    bindings.get.mockImplementationOnce(async () => {
      await gate.promise;
      return binding;
    });
    service.start(PROJECT, REMOTE);
    await jest.advanceTimersByTimeAsync(1000);
    const save = service.runExclusive(PROJECT, async () => gate.promise);
    gate.resolve();
    await save;
    binding.state = 'detaching';
    await jest.advanceTimersByTimeAsync(1000);
    expect(files.tick).not.toHaveBeenCalled();
  });

  it('rejects the old replica after an immediate reattach to the same VM', async () => {
    jest.useFakeTimers();
    const gate = deferred();
    host.changes.mockImplementationOnce(async () => {
      await gate.promise;
      return changes('2026-09-22T10:01:00.000Z', { epics: 1 });
    });
    service.start(PROJECT, REMOTE);
    await jest.advanceTimersByTimeAsync(1000);
    const stop = service.stop(PROJECT);
    service.start(PROJECT, REMOTE);
    gate.resolve();
    await stop;
    await jest.advanceTimersByTimeAsync(1000);
    expect(host.changes).toHaveBeenCalledTimes(2);
    expect(applier.apply).toHaveBeenCalledTimes(1);
    expect(binding.hostCursor).toBe('2026-09-22T10:00:05.000Z');
  });

  it('runs one pull per project at a time', async () => {
    let release!: () => void;
    host.changes.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(changes('2026-09-22T10:00:05.000Z', { epics: 1 }));
        }),
    );
    jest.useFakeTimers();
    await service.onApplicationBootstrap();

    const first = service.syncNow(PROJECT);
    const second = service.syncNow(PROJECT);
    try {
      await jest.advanceTimersByTimeAsync(2_000);
      expect(host.changes).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
    await Promise.all([first, second]);

    expect(host.changes).toHaveBeenCalledTimes(1);
  });

  it('pullNow runs a fresh pull after one already in flight', async () => {
    let release!: () => void;
    host.changes.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(changes('2026-09-22T10:00:05.000Z', { epics: 1 }));
        }),
    );
    service.start(PROJECT, REMOTE);
    const inFlight = service.syncNow(PROJECT);
    await new Promise((resolve) => setImmediate(resolve));

    const fresh = service.pullNow(PROJECT);
    release();
    await Promise.all([inFlight, fresh]);

    expect(host.changes).toHaveBeenCalledTimes(2);
    expect(host.changes).toHaveBeenLastCalledWith(REMOTE, PROJECT, {
      since: '2026-09-22T10:00:05.000Z',
      full: false,
    });
  });

  it('pullNow does nothing for a project without live sync', async () => {
    await service.pullNow('home-owned');

    expect(host.changes).not.toHaveBeenCalled();
  });

  it('drains the active file tick before stop allows a handoff and cancels the remaining pull', async () => {
    let release!: () => void;
    let active!: () => boolean;
    let tickSignal!: AbortSignal;
    files.tick.mockImplementationOnce(
      (_project: string, _remote: string, isActive: () => boolean, signal: AbortSignal) => {
        active = isActive;
        tickSignal = signal;
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    );
    service.start(PROJECT, REMOTE);
    const first = service.syncNow(PROJECT);
    const concurrent = service.syncNow(PROJECT);
    await Promise.resolve();
    expect(files.tick).toHaveBeenCalledTimes(1);
    let stopped = false;
    const stop = service.stop(PROJECT).then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    expect(active()).toBe(false);
    expect(tickSignal.aborted).toBe(true);
    release();
    await Promise.all([first, concurrent, stop]);
    expect(files.forget).toHaveBeenCalledWith(PROJECT);
    expect(host.changes).not.toHaveBeenCalled();
  });

  // Unit tests observe queue ordering through the runner's public callbacks, with deterministic gates.
  it('serializes exclusive saves behind ticks and retains the last queued owner', async () => {
    jest.useFakeTimers();
    await service.onApplicationBootstrap();
    const events: string[] = [];
    const [tickGate, saveGate, tickReady, saveReady] = [
      deferred(),
      deferred(),
      deferred(),
      deferred(),
    ];
    files.tick.mockImplementationOnce(async () => {
      events.push('tick');
      tickReady.resolve();
      await tickGate.promise;
    });
    const tick = service.syncNow(PROJECT);
    await tickReady.promise;
    const first = service.runExclusive(PROJECT, async (active) => {
      expect(active()).toBe(true);
      events.push('first-save');
      saveReady.resolve();
      await saveGate.promise;
      return 'applied';
    });
    const second = service.runExclusive(PROJECT, async () => {
      events.push('second-save');
    });
    await jest.advanceTimersByTimeAsync(2_000);
    expect(events).toEqual(['tick']);
    tickGate.resolve();
    await saveReady.promise;
    await jest.advanceTimersByTimeAsync(2_000);
    expect(files.tick).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['tick', 'first-save']);
    saveGate.resolve();
    await expect(first).resolves.toBe('applied');
    await Promise.all([tick, second]);
    expect(events).toEqual(['tick', 'first-save', 'second-save']);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(files.tick).toHaveBeenCalledTimes(2);
  });

  it('drains queued work on stop and gives it an inactive lifecycle', async () => {
    service.start(PROJECT, REMOTE);
    const [gate, ready] = [deferred(), deferred()];
    const first = service.runExclusive(PROJECT, async () => {
      ready.resolve();
      await gate.promise;
    });
    await ready.promise;
    const second = service.runExclusive(PROJECT, async (active) => active());
    const stop = service.stop(PROJECT);
    expect(service.isRunning(PROJECT)).toBe(false);
    expect(files.forget).not.toHaveBeenCalled();
    gate.resolve();
    await expect(second).resolves.toBe(false);
    await Promise.all([first, stop]);
    expect(files.forget).toHaveBeenCalledWith(PROJECT);
  });

  it('continues queued work after an exclusive callback rejects', async () => {
    service.start(PROJECT, REMOTE);
    const failed = service.runExclusive(PROJECT, async () => {
      throw new Error('save failed');
    });
    const next = service.runExclusive(PROJECT, async () => 'saved');
    await expect(failed).rejects.toThrow('save failed');
    await expect(next).resolves.toBe('saved');
    await service.syncNow(PROJECT);
    expect(host.changes).toHaveBeenCalledTimes(1);
  });

  it('pullNow still pulls when another exclusive save is queued while it waits', async () => {
    service.start(PROJECT, REMOTE);
    const gate = deferred();
    const first = service.runExclusive(PROJECT, async () => {
      await gate.promise;
    });
    const pull = service.pullNow(PROJECT);
    const later = service.runExclusive(PROJECT, async () => 'saved');
    gate.resolve();
    await Promise.all([first, pull, later]);
    expect(host.changes).toHaveBeenCalledTimes(1);
  });

  it('writes nothing for a pull that finishes after stop', async () => {
    let release!: () => void;
    host.changes.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(changes('2026-09-22T10:00:05.000Z', { epics: 1 }));
        }),
    );
    service.start(PROJECT, REMOTE);
    const pull = service.syncNow(PROJECT);
    await new Promise((resolve) => setImmediate(resolve));

    const stopped = service.stop(PROJECT);
    release();
    await Promise.all([pull, stopped]);

    expect(service.isRunning(PROJECT)).toBe(false);
    expect(applier.apply).not.toHaveBeenCalled();
    expect(bindings.update).not.toHaveBeenCalled();
  });

  it('does not pull a project whose binding is no longer remote', async () => {
    binding = { ...binding, state: 'detaching' };
    service.start(PROJECT, REMOTE);

    await service.syncNow(PROJECT);

    expect(host.changes).not.toHaveBeenCalled();
  });
});
