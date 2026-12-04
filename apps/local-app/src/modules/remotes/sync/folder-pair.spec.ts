import { Test } from '@nestjs/testing';
import type { FolderSyncStatus } from '../../file-sync/file-sync.dto';
import { FileSyncService } from '../../file-sync/file-sync.service';
import { SyncthingRestError } from '../../file-sync/syncthing-rest.client';
import type { GitFence } from '../git-coordinator/git-coordinator.dto';
import { waitForChangeBarrier } from '../git-writes/change-barrier';
import { GitOwnerStore } from '../git-owner.store';
import { RemoteHostClient } from '../operations/remote-host.client';
import { RemoteHostRequestError } from '../transport/host-transport';
import { FolderPair, FolderPairs } from './folder-pair';
import { FakeFolderPairSide } from './testing/fake-folder-pair-side';

const projectId = 'project';
const gitId = `git:${projectId}`;
const codeId = `code:${projectId}`;
const shareId = 'share:folder';
const remoteId = 'remote';
const cachedFence: GitFence = { expectedGeneration: 3, transitionId: null };
const settledFence: GitFence = { expectedGeneration: 9, transitionId: null };

function pairedFolder(folderId = gitId) {
  const home = new FakeFolderPairSide();
  const vm = new FakeFolderPairSide();
  home.files.folders.set(folderId, {
    type: 'sendonly',
    paused: false,
    peerDeviceId: vm.files.deviceId,
    ignores: [],
  });
  vm.files.folders.set(folderId, {
    type: 'receiveonly',
    paused: false,
    peerDeviceId: home.files.deviceId,
    ignores: [],
  });
  const owner = { fence: jest.fn((_projectId: string) => cachedFence) };
  return { home, vm, owner };
}

function inMemoryPair() {
  const { home, vm, owner } = pairedFolder();
  return { pair: new FolderPair({ home, vm }, owner), home, vm, owner };
}

async function productionPair(folderId = gitId) {
  const { home, vm, owner } = pairedFolder(folderId);
  const host = {
    syncDevice: jest.fn(async (_remoteId: string) => vm.files.device()),
    syncStatus: (_remoteId: string, ...args: Parameters<typeof vm.status>) => vm.status(...args),
    syncFolderConfiguration: (_remoteId: string, id: string) => vm.configuration(id),
    syncLocalChanges: (_remoteId: string, id: string) => vm.localChanges(id),
    syncScan: (_remoteId: string, ...args: Parameters<typeof vm.scan>) => vm.scan(...args),
    syncOverride: (_remoteId: string, ...args: Parameters<typeof vm.override>) =>
      vm.override(...args),
    syncFolderType: jest.fn((_remoteId: string, ...args: Parameters<typeof vm.update>) =>
      vm.update(...args),
    ),
    syncRemoveFolder: (_remoteId: string, ...args: Parameters<typeof vm.remove>) =>
      vm.remove(...args),
    syncRevert: (_remoteId: string, ...args: Parameters<typeof vm.revert>) => vm.revert(...args),
  };
  const module = await Test.createTestingModule({
    providers: [
      FolderPairs,
      { provide: FileSyncService, useValue: home.files },
      { provide: RemoteHostClient, useValue: host },
      { provide: GitOwnerStore, useValue: owner },
    ],
  }).compile();
  const pairs = module.get(FolderPairs);
  return { pair: pairs.for(remoteId), pairs, home, vm, host, owner };
}

// The adapter seam lets the spec control both index snapshots and observe dispatched mutations.
describe('FolderPair.revertReceiver', () => {
  const cases: {
    name: string;
    receiver: Partial<FolderSyncStatus> & { receiveOnlyChangedDirectories?: number };
    senderNeeds?: number;
    remoteState?: string;
    result: 'clean' | 'reverted' | 'deferred';
  }[] = [
    {
      name: 'defers while an idle receiver has no index',
      receiver: { receiveOnlyChangedFiles: 1, globalFiles: 0, globalDirectories: 0 },
      result: 'deferred',
    },
    {
      name: 'reverts an addition',
      receiver: { localFiles: 2, receiveOnlyChangedFiles: 1 },
      result: 'reverted',
    },
    { name: 'reverts an edit', receiver: { receiveOnlyChangedFiles: 1 }, result: 'reverted' },
    { name: 'reverts a deletion', receiver: { receiveOnlyChangedDeletes: 1 }, result: 'reverted' },
    {
      name: 'reverts a changed symlink',
      receiver: { receiveOnlyChangedSymlinks: 1 },
      result: 'reverted',
    },
    {
      name: 'treats directory-only changes as clean',
      receiver: { localDirectories: 2, receiveOnlyChangedDirectories: 1 },
      result: 'clean',
    },
    {
      name: 'reverts when every remaining need is a failed pull',
      receiver: { receiveOnlyChangedFiles: 1, needTotalItems: 1, pullErrors: 1 },
      result: 'reverted',
    },
    {
      name: 'defers when a needed item is still eligible to pull',
      receiver: { receiveOnlyChangedFiles: 1, needTotalItems: 2, pullErrors: 1 },
      result: 'deferred',
    },
    {
      name: 'defers when the sender still needs items',
      receiver: { receiveOnlyChangedFiles: 1 },
      senderNeeds: 1,
      result: 'deferred',
    },
    {
      name: 'defers when the sender sees an invalid receiver index',
      receiver: { receiveOnlyChangedFiles: 1 },
      remoteState: 'unknown',
      result: 'deferred',
    },
    {
      name: 'uses the file count from an older VM',
      receiver: {
        receiveOnlyChangedFiles: 1,
        receiveOnlyChangedDeletes: undefined,
        receiveOnlyChangedSymlinks: undefined,
      },
      result: 'reverted',
    },
  ];

  it.each(cases)('$name', async ({ receiver, senderNeeds = 0, remoteState = 'valid', result }) => {
    const { pair, home, vm } = inMemoryPair();
    vm.scriptStatus(gitId, (status) => ({ ...status, ...receiver }));
    home.scriptStatus(gitId, (status) => ({
      ...status,
      needTotalItems: senderNeeds,
      peer: status.peer && { ...status.peer, completion: 75, needItems: 2, remoteState },
    }));
    const receiverStatus = await pair.status('vm', gitId);
    await expect(
      pair.revertReceiver('vm', gitId, { receiverStatus, stop: () => true }),
    ).resolves.toBe(result);
    expect(home.statusReads).toEqual(
      result === 'clean' ? [] : [{ folderId: gitId, peerDeviceId: vm.files.deviceId, options: {} }],
    );
    expect(home.mutations).toEqual([]);
    expect(vm.mutations).toEqual(
      result === 'reverted' ? [{ kind: 'revert', folderId: gitId, fence: cachedFence }] : [],
    );
  });

  it('propagates an abort that occurs during the sender status read', async () => {
    const { pair, home, vm } = inMemoryPair();
    const stop = new AbortController();
    const reason = new Error('The operation was cancelled');
    home.files.receiveOnlyChanges.set(gitId, { count: 1, sample: [] });
    vm.scriptStatus(gitId, (status) => {
      stop.abort(reason);
      return { ...status, needTotalItems: 1 };
    });

    const receiverStatus = await pair.status('home', gitId);
    await expect(
      pair.revertReceiver('home', gitId, { receiverStatus, stop: stop.signal }),
    ).rejects.toBe(reason);
    expect(vm.statusReads).toEqual([
      { folderId: gitId, peerDeviceId: home.files.deviceId, options: {} },
    ]);
    expect(home.mutations).toEqual([]);
  });

  it('defers if the caller becomes inactive just before dispatch', async () => {
    const { pair, vm, owner } = inMemoryPair();
    vm.files.receiveOnlyChanges.set(gitId, { count: 1, sample: [] });
    const receiverStatus = await pair.status('vm', gitId);
    let running = true;
    owner.fence.mockImplementationOnce(() => {
      running = false;
      return cachedFence;
    });

    await expect(
      pair.revertReceiver('vm', gitId, { receiverStatus, stop: () => running }),
    ).resolves.toBe('deferred');
    expect(vm.mutations).toEqual([]);
  });

  it('waits for a Revert already dispatched when the caller stops', async () => {
    const { pair, home } = inMemoryPair();
    home.files.receiveOnlyChanges.set(gitId, { count: 1, sample: [] });
    const receiverStatus = await pair.status('home', gitId);
    const stop = new AbortController();
    const revert = home.files.revertLocalChanges.bind(home.files);
    jest.spyOn(home.files, 'revertLocalChanges').mockImplementationOnce(async (id) => {
      stop.abort();
      await revert(id);
    });

    await expect(
      pair.revertReceiver('home', gitId, { receiverStatus, stop: stop.signal }),
    ).resolves.toBe('reverted');
    await expect(pair.localChanges('home', gitId)).resolves.toEqual({ count: 0, sample: [] });
  });
});

// The real Nest factory and production adapters run against in-memory peers, with no VM network.
describe('FolderPairs', () => {
  it('allows a barrier to retry when home Syncthing is unavailable before Revert dispatch', async () => {
    const { home, vm, owner } = pairedFolder();
    const snapshot = await home.files.status(gitId);
    let available = true;
    let unavailableLookups = 0;
    let reverted = false;
    const request = jest.fn(async (method: string, path: string) => {
      if (method === 'POST') {
        reverted = true;
        return;
      }
      if (path.startsWith('/rest/folder/errors?')) return { errors: [] };
      return { ...snapshot, receiveOnlyChangedFiles: reverted ? 0 : 1 };
    });
    const connection = { deviceId: home.files.deviceId, client: { request } };
    const manager = {
      getConnection: () => {
        if (available) return connection;
        unavailableLookups += 1;
        return null;
      },
      getState: () => ({ error: 'temporarily unavailable' }),
    };
    const files = new FileSyncService(manager as never, {} as never, {} as never, {} as never);
    const host = {
      syncStatus: jest.fn((_remoteId: string, ...args: Parameters<typeof vm.status>) =>
        vm.status(...args),
      ),
    };
    host.syncStatus.mockImplementationOnce(async (_remoteId, ...args) => {
      const status = await vm.status(...args);
      available = false;
      return status;
    });
    const pair = new FolderPairs(files, host as never, owner as never).for(remoteId);

    jest.useFakeTimers({ now: 0 });
    try {
      await waitForChangeBarrier({
        sequences: { [gitId]: 1 },
        needed: async () => (reverted ? [] : ['refs/heads/receiver-drift']),
        pair,
        receiver: 'home',
        revertFolderId: gitId,
        signal: new AbortController().signal,
        timeoutMs: 20,
        pollMs: 10,
        sleep: async (ms) => {
          available = true;
          jest.advanceTimersByTime(ms);
        },
      });
      expect(unavailableLookups).toBe(1);
      expect(request.mock.calls.filter(([method]) => method === 'POST')).toEqual([
        ['POST', '/rest/db/revert?folder=git%3Aproject'],
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    { folderId: gitId, requested: undefined, expected: cachedFence },
    { folderId: gitId, requested: settledFence, expected: settledFence },
    { folderId: codeId, requested: settledFence, expected: undefined },
    { folderId: shareId, requested: undefined, expected: undefined },
  ])(
    'routes VM operations on $folderId with fence $expected',
    async ({ folderId, requested, expected }) => {
      const { pair, vm, owner } = await productionPair(folderId);
      vm.files.receiveOnlyChanges.set(folderId, { count: 1, sample: [] });
      const receiverStatus = await pair.status('vm', folderId, {
        peer: 'known-home',
        allErrors: true,
      });
      expect(vm.statusReads).toEqual([
        { folderId, peerDeviceId: 'known-home', options: { allErrors: true } },
      ]);
      await expect(pair.configuration('vm', folderId)).resolves.toMatchObject({
        type: 'receiveonly',
      });
      await expect(pair.localChanges('vm', folderId)).resolves.toEqual({ count: 1, sample: [] });
      expect(owner.fence).not.toHaveBeenCalled();

      const patch = { paused: true, ignores: ['ignored'] };
      await pair.scan('vm', folderId, { fence: requested, signal: AbortSignal.abort() });
      await pair.override('vm', folderId, requested);
      await pair.update('vm', folderId, patch, { fence: requested });
      await expect(
        pair.revertReceiver('vm', folderId, {
          receiverStatus,
          stop: () => true,
          fence: requested,
        }),
      ).resolves.toBe('reverted');
      await pair.remove('vm', folderId, requested);

      expect(vm.mutations).toEqual([
        { kind: 'scan', folderId, fence: expected },
        { kind: 'override', folderId, fence: expected },
        { kind: 'update', folderId, patch, fence: expected },
        { kind: 'revert', folderId, fence: expected },
        { kind: 'remove', folderId, fence: expected },
      ]);
      expect(owner.fence.mock.calls).toEqual(
        expected === cachedFence ? Array.from({ length: 5 }, () => [projectId]) : [],
      );
    },
  );

  it('keeps home operations and forced updates free of VM calls and device lookups', async () => {
    const { pair, home, vm, host, owner } = await productionPair();
    await expect(pair.status('home', gitId)).resolves.toMatchObject({ peer: null });
    await pair.update('vm', gitId, { type: 'receiveonly', paused: true }, { force: true });
    await pair.update('home', gitId, { type: 'sendonly', paused: true }, { force: true });
    const stop = new AbortController();
    const reason = new Error('Stop scanning');
    stop.abort(reason);
    await expect(pair.scan('home', gitId, { signal: stop.signal })).rejects.toBe(reason);

    expect(home.files.folders.get(gitId)).toMatchObject({ type: 'sendonly', paused: true });
    expect(vm.files.folders.get(gitId)).toMatchObject({ type: 'receiveonly', paused: false });
    expect(vm.statusReads).toEqual([]);
    expect(vm.mutations).toEqual([]);
    expect(host.syncDevice).not.toHaveBeenCalled();
    expect(owner.fence).not.toHaveBeenCalled();
  });

  it('looks up the VM device on the first peer read and refreshes it for a new pair', async () => {
    const { pair, pairs, host, vm } = await productionPair();
    await expect(pair.status('vm', gitId, { peer: true })).resolves.toMatchObject({
      peer: { remoteState: 'valid' },
    });
    expect(host.syncDevice).not.toHaveBeenCalled();
    const reads = await Promise.all([
      pair.status('home', gitId, { peer: true }),
      pair.status('home', gitId, { peer: true }),
    ]);
    expect(reads.map((status) => status.peer?.deviceId)).toEqual([
      vm.files.deviceId,
      vm.files.deviceId,
    ]);
    expect(host.syncDevice.mock.calls).toEqual([[remoteId]]);

    host.syncDevice.mockResolvedValueOnce({ ...vm.files.device(), deviceId: 'replacement-vm' });
    const reset = pairs.for(remoteId);
    await expect(reset.status('home', gitId, { peer: true })).resolves.toMatchObject({
      peer: { deviceId: 'replacement-vm' },
    });
  });

  it.each(['home', 'vm'] as const)(
    'only tolerates a missing %s folder when requested',
    async (side) => {
      const { pair, host } = await productionPair();
      await pair.remove(side, gitId);
      await expect(pair.configuration(side, gitId)).rejects.toBeInstanceOf(SyncthingRestError);
      if (side === 'vm') {
        host.syncFolderType.mockRejectedValue(
          new RemoteHostRequestError('Folder not found', {
            remoteId,
            path: '/api/host/sync',
            status: 404,
            hostCode: null,
          }),
        );
      }

      const patch = { paused: true };
      await expect(pair.update(side, gitId, patch)).rejects.toMatchObject({ status: 404 });
      await expect(pair.update(side, gitId, patch, { missingOk: true })).resolves.toBeUndefined();
    },
  );

  it('lets other VM failures surface even if a missing folder is acceptable', async () => {
    const { pair, host } = await productionPair();
    const stale = new RemoteHostRequestError('Stale Git fence', {
      remoteId,
      path: '/api/host/sync',
      status: 409,
      hostCode: 'GIT_GENERATION_MISMATCH',
    });
    host.syncFolderType.mockRejectedValueOnce(stale);
    await expect(pair.update('vm', gitId, { paused: true }, { missingOk: true })).rejects.toBe(
      stale,
    );
  });
});
