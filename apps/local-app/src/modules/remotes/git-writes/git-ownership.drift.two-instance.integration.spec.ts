import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { FILE_SYNC_PATHS, type FileSyncPaths } from '../../file-sync/file-sync-paths';
import {
  FileSyncService,
  projectFolderId,
  senderIndexReached,
} from '../../file-sync/file-sync.service';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import { refsDigest } from '../git-coordinator/git-checkpoint';
import { RemoteHostClient } from '../operations/remote-host.client';
import { RemoteLiveSyncService } from '../sync/remote-live-sync.service';
import { HomeGitWriteService } from './home-git-write.service';
import {
  folderType,
  startGitOwnership,
  syncthingBinary,
  type RunningGit,
} from '../../../common/test/git-ownership.fixture';
import { waitForValue } from '../../../common/test/two-instance.fixture';

const binary = syncthingBinary();
const real = binary && process.platform === 'linux' ? describe : describe.skip;
jest.setTimeout(180_000);

real('Git change barriers with receive-only drift', () => {
  it.each(
    (['handover', 'home write'] as const).flatMap((barrier) =>
      (['freshening', 'deletion'] as const).map((drift) => ({ barrier, drift })),
    ),
  )('$barrier confirms after reverting a receiver $drift', async ({ barrier, drift }) => {
    const g = await startGitOwnership({
      homeWrites: { barrierMs: 10_000 },
      homeHandover: { barrierMs: 10_000 },
    });
    try {
      const sender = barrier === 'handover' ? 'vm' : 'home';
      const receiver = sender === 'vm' ? 'home' : 'vm';
      const homeFiles = g.pair.home.app.get(FileSyncService);
      const vmFiles = g.pair.host.app.get(FileSyncService);
      const gitId = projectFolderId(g.projectId, 'git');
      if (sender === 'home') {
        expect(
          await g.run('home', 'commit', '--allow-empty', '-qm', 'move ownership'),
        ).toMatchObject({ code: 0 });
        await g.confirmed();
      }
      const senderFiles = sender === 'home' ? homeFiles : vmFiles;
      const receiverFiles = receiver === 'home' ? homeFiles : vmFiles;
      const head = g.real(sender, 'rev-parse', 'HEAD');
      const object = `objects/${head.slice(0, 2)}/${head.slice(2)}`;
      const ref = 'refs/heads/barrier-delete';
      g.real(sender, 'branch', 'barrier-delete', head);
      await senderFiles.rescan(gitId);
      const receiverGit = join(g.root(receiver), '.git');
      await waitForValue(
        async () => existsSync(join(receiverGit, ref)) && existsSync(join(receiverGit, object)),
        30_000,
      );
      const name = drift === 'freshening' ? object : ref;
      const path = join(receiverGit, name);
      const original = statSync(path);
      let blocked = false;
      let injected = false;
      const neededWithDrift = async (id: string, needed: () => Promise<string[]>) => {
        if (id !== gitId || injected) return needed();
        injected = true;
        expect(await folderType(g, receiver, 'git')).toBe('receiveonly');
        if (drift === 'freshening')
          utimesSync(path, original.atime, new Date(original.mtimeMs + 60_000));
        else unlinkSync(path);
        await receiverFiles.rescan(gitId);
        const names = await waitForValue(async () => {
          const status = await receiverFiles.status(gitId);
          const changed =
            drift === 'freshening'
              ? status.receiveOnlyChangedFiles > 0
              : status.receiveOnlyChangedFiles === 0 && status.receiveOnlyChangedDeletes === 1;
          const pending = await needed();
          return changed && pending.includes(name) ? pending : null;
        }, 5_000);
        blocked = true;
        return names;
      };

      if (barrier === 'handover') {
        const host = g.pair.home.app.get(RemoteHostClient);
        const needed = host.syncRemoteNeedThrough.bind(host);
        jest
          .spyOn(host, 'syncRemoteNeedThrough')
          .mockImplementation((...args) => neededWithDrift(args[1], () => needed(...args)));
      } else {
        const needed = homeFiles.remoteNeedThrough.bind(homeFiles);
        jest
          .spyOn(homeFiles, 'remoteNeedThrough')
          .mockImplementation((...args) => neededWithDrift(args[0], () => needed(...args)));
      }
      const revert = jest.spyOn(receiverFiles, 'revertLocalChanges');
      expect(await g.run('home', 'commit', '--allow-empty', '-qm', 'after barrier')).toMatchObject({
        code: 0,
      });
      await g.confirmed(15_000);
      expect(blocked).toBe(true);
      expect(revert.mock.calls.map(([id]) => id)).toEqual([gitId]);
      if (drift === 'freshening')
        expect(Math.abs(statSync(path).mtimeMs - original.mtimeMs)).toBeLessThan(1);
      else expect(readFileSync(path, 'utf8')).toBe(`${head}\n`);
    } finally {
      jest.restoreAllMocks();
      await g.close();
    }
  });

  it('keeps a receiver-only ref when the code read fails during handover', async () => {
    const g = await startGitOwnership({ homeHandover: { barrierMs: 10_000 } });
    let senderStarted!: () => void;
    const readingSender = new Promise<void>((resolve) => (senderStarted = resolve));
    let releaseSender!: () => void;
    const senderReply = new Promise<void>((resolve) => (releaseSender = resolve));
    let write: RunningGit | undefined;
    try {
      await g.pair.home.app.get(RemoteLiveSyncService).stop(g.projectId);
      expect(g.vm().owner).toBe('vm');
      const home = g.pair.home.app.get(FileSyncService);
      const host = g.pair.home.app.get(RemoteHostClient);
      const codeId = projectFolderId(g.projectId, 'code');
      const gitId = projectFolderId(g.projectId, 'git');
      const head = g.real('home', 'rev-parse', 'HEAD');
      const ref = '.git/refs/heads/receiver-only';
      const main = join(g.root('home'), '.git/refs/heads/main');
      const prior = statSync(main);
      const status = host.syncStatus.bind(host);
      const needed = host.syncRemoteNeedThrough.bind(host);
      let failedCodeRead = false;
      jest.spyOn(host, 'syncRemoteNeedThrough').mockImplementation(async (...args) => {
        if (args[1] === codeId) {
          await readingSender;
          failedCodeRead = true;
          throw new Error('Could not read needed code files');
        }

        utimesSync(main, prior.atime, new Date(prior.mtimeMs + 60_000));
        g.write('home', ref, `${head}\n`);
        await home.rescan(gitId);
        return waitForValue(async () => {
          const receiver = await home.status(gitId);
          const sender = await status(g.remote.id, gitId, home.device().deviceId);
          const names = await needed(...args);
          return names.includes('refs/heads/main') &&
            receiver.receiveOnlyChangedFiles >= 2 &&
            receiver.needTotalItems === 0 &&
            sender.needTotalItems === 0 &&
            sender.peer?.remoteState === 'valid' &&
            senderIndexReached(sender, receiver)
            ? names
            : null;
        }, 5_000);
      });
      jest.spyOn(host, 'syncStatus').mockImplementationOnce(async (...args) => {
        const snapshot = await status(...args);
        senderStarted();
        await senderReply;
        return snapshot;
      });
      const abort = jest.spyOn(host, 'handoverAbort');
      const revert = jest.spyOn(home, 'revertLocalChanges');

      write = g.start('home', ['commit', '--allow-empty', '-qm', 'blocked by handover']);
      await waitForValue(async () => failedCodeRead, 15_000);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const abortedWhileSenderHeld = abort.mock.calls.length > 0;
      releaseSender();

      expect((await write.result).code).not.toBe(0);
      expect(g.vm()).toMatchObject({ owner: 'vm', transition: null });
      expect(revert).not.toHaveBeenCalled();
      expect(abortedWhileSenderHeld).toBe(false);
      expect(readFileSync(join(g.root('home'), ref), 'utf8')).toBe(`${head}\n`);
    } finally {
      senderStarted();
      releaseSender();
      await write?.result;
      jest.restoreAllMocks();
      await g.close();
    }
  });
});

real('Git step-down after the PC and VM diverge', () => {
  it('backs up the PC-only branch and settles on the VM refs and commit', async () => {
    const settleMs = 30_000;
    // Keep the PC send-only until both Syncthing indexes have seen the divergent writes.
    const g = await startGitOwnership({
      homeWrites: { stepDownPollMs: 5 * 60_000 },
      homeHandover: { settleMs },
    });
    try {
      const gitId = projectFolderId(g.projectId, 'git');
      const home = g.pair.home.app;
      const vm = g.pair.host.app;
      const homeFiles = home.get(FileSyncService);
      const vmFiles = vm.get(FileSyncService);
      const base = g.real('vm', 'rev-parse', 'HEAD');
      const edit = '.git/refs/heads/step-down-edit';
      const deletion = '.git/refs/heads/step-down-delete';
      g.real('vm', 'branch', 'step-down-edit', base);
      g.real('vm', 'branch', 'step-down-delete', base);
      await vmFiles.rescan(gitId);
      await waitForValue(
        async () =>
          existsSync(join(g.root('home'), edit)) && existsSync(join(g.root('home'), deletion)),
        30_000,
      );

      expect(await g.run('home', 'commit', '--allow-empty', '-qm', 'PC checkpoint')).toMatchObject({
        code: 0,
      });
      await g.confirmed();
      const homeRecord = g.vm();
      expect(homeRecord.owner).toBe('home');

      expect(await g.run('vm', 'commit', '--allow-empty', '-qm', 'VM-only commit')).toMatchObject({
        code: 0,
      });
      const reclaimed = g.vm();
      expect(reclaimed).toMatchObject({ owner: 'vm', generation: homeRecord.generation + 1 });
      expect(g.homeCache()).toEqual({ owner: 'home', generation: homeRecord.generation });
      expect(await folderType(g, 'vm', 'git')).toBe('sendonly');
      expect(await folderType(g, 'home', 'git')).toBe('sendonly');

      g.real('home', 'commit', '--allow-empty', '-qm', 'PC-only commit');
      const pcCommit = g.real('home', 'rev-parse', 'HEAD');
      g.real('home', 'branch', 'pc-only');
      const vmCommit = g.real('vm', 'rev-parse', 'HEAD');
      expect(() => g.real('home', 'cat-file', '-e', vmCommit)).toThrow();
      expect(() => g.real('vm', 'cat-file', '-e', pcCommit)).toThrow();
      expect(g.real('vm', 'branch', '--list', 'pc-only')).toBe('');

      await Promise.all([homeFiles.rescan(gitId), vmFiles.rescan(gitId)]);
      // A real Syncthing peer must receive the PC's extra index entries to exercise the settle check.
      await waitForValue(async () => {
        const status = await vmFiles.status(gitId);
        return status.globalFiles > status.localFiles;
      }, 30_000);

      const homeRoot = g.root('home');
      const object = join(homeRoot, '.git/objects', base.slice(0, 2), base.slice(2));
      const original = statSync(object);
      const wait = homeFiles.waitForComplete.bind(homeFiles);
      const drift = jest
        .spyOn(homeFiles, 'waitForComplete')
        .mockImplementationOnce(async (id, options) => {
          expect(await folderType(g, 'home', 'git')).toBe('receiveonly');
          g.write('home', edit, `${pcCommit}\n`);
          utimesSync(object, original.atime, new Date(original.mtimeMs + 60_000));
          unlinkSync(join(homeRoot, deletion));
          await homeFiles.rescan(gitId);
          await waitForValue(async () => {
            const status = await homeFiles.status(gitId);
            return status.receiveOnlyChangedFiles >= 2 && status.receiveOnlyChangedDeletes === 1;
          }, 10_000);
          return wait(id, options);
        });

      const started = Date.now();
      await home.get(HomeGitWriteService).stepDownIfReclaimed(g.projectId, g.remote.id);
      expect(Date.now() - started).toBeLessThan(settleMs);
      expect(g.homeCache()).toEqual({ owner: 'vm', generation: reclaimed.generation });
      expect(await folderType(g, 'home', 'git')).toBe('receiveonly');
      expect(drift).toHaveBeenCalled();
      expect(readFileSync(join(homeRoot, edit), 'utf8')).toBe(`${base}\n`);
      expect(readFileSync(join(homeRoot, deletion), 'utf8')).toBe(`${base}\n`);
      expect(Math.abs(statSync(object).mtimeMs - original.mtimeMs)).toBeLessThan(1);
      expect(await refsDigest(home.get(ProcessExecutor), g.root('home'))).toBe(
        await refsDigest(vm.get(ProcessExecutor), g.root('vm')),
      );
      expect(g.real('home', 'branch', '--list', 'pc-only')).toBe('');
      const backups = join(
        dirname(home.get<FileSyncPaths>(FILE_SYNC_PATHS).syncthingHome()),
        'backups',
        'git',
        g.projectId,
      );
      const [backup] = readdirSync(backups);
      expect(
        g.real(
          'home',
          '--git-dir',
          join(backups, backup),
          'rev-parse',
          'refs/heads/pc-only^{commit}',
        ),
      ).toBe(pcCommit);
      expect(g.real('home', 'cat-file', '-t', vmCommit)).toBe('commit');
    } finally {
      jest.restoreAllMocks();
      await g.close();
    }
  });
});
