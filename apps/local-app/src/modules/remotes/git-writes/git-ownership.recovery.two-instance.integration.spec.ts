import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as cliLauncher from '../../../common/devchain-cli-launcher';
import { FILE_SYNC_PATHS, type FileSyncPaths } from '../../file-sync/file-sync-paths';
import { FileSyncService, projectFolderId } from '../../file-sync/file-sync.service';
import { SyncthingManager } from '../../file-sync/syncthing-manager.service';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import type { RemoteOperation } from '../../storage/models/domain.models';
import { RemoteHostClient } from '../operations/remote-host.client';
import { RemoteBindingsService } from '../services/remote-bindings.service';
import { RemoteLiveSyncService } from '../sync/remote-live-sync.service';
import { RemoteFileSyncService } from '../sync/remote-file-sync.service';
import { refsDigest } from '../git-coordinator/git-checkpoint';
import { HomeGitWriteService } from './home-git-write.service';
import { HomeGitWriteStore } from './home-git-write.store';
import { HomeGitRecoveryService } from './home-git-recovery.service';
import { gitBackupRoot } from './home-git-recovery-refs';
import {
  startGitOwnership,
  syncthingBinary,
  type GitOwnershipPair,
} from '../../../common/test/git-ownership.fixture';
import { waitForValue } from '../../../common/test/two-instance.fixture';

const binary = syncthingBinary();
const real = binary && process.platform === 'linux' ? describe : describe.skip;
jest.setTimeout(180_000);
const pcExclude = 'pc-only-ignore\n';

function backupDirectory(g: GitOwnershipPair, time: string) {
  const paths = g.pair.home.app.get<FileSyncPaths>(FILE_SYNC_PATHS);
  return join(gitBackupRoot(paths, g.projectId), time);
}

async function waitForStepDown(g: GitOwnershipPair, generation: number) {
  const writes = g.pair.home.app.get(HomeGitWriteService);
  await waitForValue(async () => {
    const record = g.vm();
    return (
      g.homeCache().generation > generation &&
      !(await writes.hasPendingRecovery(g.projectId, g.remote.id, record))
    );
  }, 45_000);
}

real('Git step-down repairs the home receiver', () => {
  it.each(['configuration', 'directory', 'marker', 'HEAD', 'empty HEAD', 'objects'] as const)(
    'settles and preserves surviving data when %s is missing',
    async (missing) => {
      const g = await startGitOwnership({ recoverBackups: true, vmAcquireMs: 10_000 });
      try {
        const { home, host } = g.pair;
        const files = home.app.get(FileSyncService);
        const live = home.app.get(RemoteLiveSyncService);
        const upkeep = home.app.get(RemoteFileSyncService);
        const recovery = home.app.get(HomeGitRecoveryService);
        const writes = home.app.get(HomeGitWriteService);
        const store = home.app.get(HomeGitWriteStore);
        const paths = home.app.get<FileSyncPaths>(FILE_SYNC_PATHS);
        const gitId = projectFolderId(g.projectId, 'git');
        const gitDir = join(g.root('home'), '.git');
        const partial = missing === 'HEAD' || missing === 'empty HEAD' || missing === 'objects';
        expect(await g.run('home', 'commit', '--allow-empty', '-qm', 'PC owns Git')).toMatchObject({
          code: 0,
        });
        await g.confirmed();
        const generation = g.vm().generation;
        expect(g.vm().owner).toBe('home');

        if (missing === 'configuration' || partial) await files.removeFolder(gitId);
        let pcTip: string | undefined;
        let rawIndex: Buffer | undefined;
        if (partial) {
          g.real('home', 'switch', '-qc', 'pc-only');
          g.real('home', 'commit', '--allow-empty', '-qm', 'PC-only work');
          pcTip = g.real('home', 'rev-parse', 'HEAD');
          g.write('home', 'staged.txt', 'raw staged file\n');
          g.real('home', 'add', 'staged.txt');
          rawIndex = readFileSync(join(gitDir, 'index'));
          if (missing === 'empty HEAD') writeFileSync(join(gitDir, 'HEAD'), '');
          else rmSync(join(gitDir, missing), { recursive: missing === 'objects' });
        } else if (missing === 'configuration') {
          g.write('home', '.git/info/exclude', pcExclude);
        } else if (missing === 'directory') {
          rmSync(gitDir, { recursive: true });
          // A fresh upkeep pass with no Git directory remembers a code-only layout.
          await live.stop(g.projectId);
          live.start(g.projectId, g.remote.id);
          await live.syncNow(g.projectId);
          await waitForValue(async () => upkeep.upkeepState(g.projectId)?.done, 30_000);
          expect((await files.folderConfiguration(gitId)).type).toBe('sendonly');
        } else if (missing === 'marker') {
          rmSync(join(gitDir, '.stfolder'), { recursive: true });
          await files.rescan(gitId).catch(() => undefined);
          await waitForValue(
            async () => /folder marker missing/i.test((await files.status(gitId)).error ?? ''),
            15_000,
          );
        }

        const backupRoot = gitBackupRoot(paths, g.projectId);
        let savedBeforeReset: Buffer | undefined;
        const remove = files.removeFolder.bind(files);
        const observeReset = jest.spyOn(files, 'removeFolder').mockImplementation(async (id) => {
          if (id === gitId && partial) {
            const [backup] = await recovery.list(g.projectId);
            if (backup) savedBeforeReset = readFileSync(join(backupRoot, backup.time, 'index'));
          }
          await remove(id);
        });
        try {
          expect(
            await g.run('vm', 'commit', '--allow-empty', '-qm', 'VM takes Git back'),
          ).toMatchObject({
            code: 0,
          });
          const vmTip = g.real('vm', 'rev-parse', 'HEAD');
          await waitForValue(async () => {
            const record = g.vm();
            return (
              record.generation > generation &&
              (await files.projectFolders(g.projectId)).some(({ id }) => id === gitId) &&
              (await writes.hasPendingRecovery(g.projectId, g.remote.id, record)) === false &&
              store.stepDownStartedAt(g.projectId, g.remote.id, generation + 1) === null &&
              g.hasHeadCommit('home', vmTip)
            );
          }, 45_000);
          expect(g.real('home', 'rev-parse', 'HEAD')).toBe(vmTip);
          expect(g.real('vm', 'rev-parse', 'HEAD')).toBe(vmTip);
          const [backup] = await recovery.list(g.projectId);
          if (partial) {
            expect(savedBeforeReset).toEqual(rawIndex);
            expect(backup.raw).toBe(true);
            const directory = join(backupRoot, backup.time);
            expect(readFileSync(join(directory, 'index'))).toEqual(rawIndex);
            expect(readFileSync(join(directory, 'refs', 'heads', 'pc-only'), 'utf8').trim()).toBe(
              pcTip,
            );
            if (missing === 'HEAD' || missing === 'empty HEAD') {
              if (missing === 'empty HEAD') {
                const original = readdirSync(directory).find((name) =>
                  existsSync(join(directory, name, 'HEAD')),
                );
                expect(original).toBeDefined();
                expect(readFileSync(join(directory, original!, 'HEAD'), 'utf8')).toBe('');
              }
              expect(backup.state).toBe('recovered');
              expect(backup.refs).toEqual([
                expect.stringMatching(/\/devchain-recovered\/.+\/pc-only$/),
              ]);
              expect(g.real('vm', 'rev-parse', backup.refs[0])).toBe(pcTip);
            } else {
              expect(backup).toMatchObject({ state: 'nothing', refs: [] });
              await waitForValue(async () => {
                const response = await home.app.inject({
                  method: 'GET',
                  url: '/api/remotes/bindings',
                });
                const { items } = response.json<{
                  items: { projectId: string; gitRecoveryWarning?: string }[];
                }>();
                return items.some(
                  ({ projectId, gitRecoveryWarning }) =>
                    projectId === g.projectId && gitRecoveryWarning?.includes(directory),
                );
              }, 10_000);
            }
          } else {
            if (missing === 'directory') expect(backup).toBeUndefined();
            if (missing === 'configuration') {
              expect(readFileSync(join(backupRoot, backup.time, 'info', 'exclude'), 'utf8')).toBe(
                pcExclude,
              );
              expect(readFileSync(join(gitDir, 'info', 'exclude'), 'utf8')).not.toBe(pcExclude);
            }
            expect(await files.folderConfiguration(gitId)).toMatchObject({ type: 'receiveonly' });
          }
          if (missing !== 'HEAD' && missing !== 'empty HEAD') {
            const attempted = await g.start('home', ['tag', 'must-refuse'], { bypass: true })
              .result;
            expect(attempted).toMatchObject({
              code: 128,
              stderr: expect.stringContaining('blocked'),
            });
          }
          if (missing === 'directory') {
            g.write('vm', 'after-repair.txt', 'VM index update\n');
            expect(await g.run('vm', 'add', 'after-repair.txt')).toMatchObject({ code: 0 });
            expect(
              await g.run('vm', 'commit', '-qm', 'update the repaired receiver'),
            ).toMatchObject({
              code: 0,
            });
            await waitForValue(
              async () => g.real('home', 'ls-files', 'after-repair.txt') === 'after-repair.txt',
              30_000,
            );
          }
          expect(await host.app.get(FileSyncService).projectFolders(g.projectId)).toContainEqual({
            id: gitId,
            kind: 'git',
          });
        } finally {
          observeReset.mockRestore();
        }
      } finally {
        await g.close();
      }
    },
  );
});

real('Git step-down preserves replaceable files on an intact share', () => {
  it.each([false, true])('backs up only when the receiver differs (PC edit %s)', async (edited) => {
    const g = await startGitOwnership({ recoverBackups: true, vmAcquireMs: 10_000 });
    const vmFiles = g.pair.host.app.get(FileSyncService);
    const gitId = projectFolderId(g.projectId, 'git');
    const update = vmFiles.updateFolder.bind(vmFiles);
    const home = g.pair.home.app;
    try {
      expect(await g.run('home', 'commit', '--allow-empty', '-qm', 'PC owns Git')).toMatchObject({
        code: 0,
      });
      await g.confirmed();
      const { generation, checkpoint } = g.vm();
      const original = readFileSync(join(g.root('vm'), '.git', 'info', 'exclude'), 'utf8');
      const edit = jest.spyOn(vmFiles, 'updateFolder').mockImplementation(async (id, patch) => {
        await update(id, patch);
        // The VM has stopped receiving, so this edit remains on the PC.
        if (edited && id === gitId && patch.type === 'sendonly' && g.vm().owner === 'home')
          g.write('home', '.git/info/exclude', pcExclude);
      });
      try {
        // `git add` can freshen a loose object even when the file is unchanged.
        const blob = g.real('vm', 'rev-parse', 'HEAD:a.txt');
        expect(
          await g.run('vm', 'update-index', '--cacheinfo', `100644,${blob},a.txt`),
        ).toMatchObject({
          code: 0,
        });
        await waitForStepDown(g, generation);
      } finally {
        edit.mockRestore();
      }
      expect(await refsDigest(home.get(ProcessExecutor), g.root('home'))).toBe(
        checkpoint?.refsDigest,
      );
      expect(readFileSync(join(g.root('home'), '.git', 'info', 'exclude'), 'utf8')).toBe(original);
      const backups = await home.get(HomeGitRecoveryService).list(g.projectId);
      if (edited) {
        expect(backups).toHaveLength(1);
        expect(
          readFileSync(join(backupDirectory(g, backups[0].time), 'info', 'exclude'), 'utf8'),
        ).toBe(pcExclude);
      } else {
        expect(backups).toEqual([]);
      }
    } finally {
      await g.close();
    }
  });
});

real('Git step-down backs up a paused receiver before unpausing it', () => {
  it.each(['first attempt', 'retry after a published backup'] as const)(
    'preserves the paused checkout on the %s',
    async (scenario) => {
      const g = await startGitOwnership({
        recoverBackups: true,
        vmAcquireMs: 10_000,
        homeWrites: { stepDownPollMs: 60_000, homeRenewMs: 60_000 },
      });
      try {
        const { home, host } = g.pair;
        const files = home.app.get(FileSyncService);
        const vmFiles = host.app.get(FileSyncService);
        const writes = home.app.get(HomeGitWriteService);
        const recovery = home.app.get(HomeGitRecoveryService);
        const gitId = projectFolderId(g.projectId, 'git');
        const checkoutExclude = join(g.root('home'), '.git', 'info', 'exclude');
        const retry = scenario === 'retry after a published backup';
        expect(await g.run('home', 'commit', '--allow-empty', '-qm', 'PC owns Git')).toMatchObject({
          code: 0,
        });
        await g.confirmed();
        const { generation, checkpoint } = g.vm();
        const vmExclude = readFileSync(join(g.root('vm'), '.git', 'info', 'exclude'), 'utf8');
        await files.updateFolder(gitId, { paused: true });
        if (retry) g.real('home', 'tag', 'only-on-the-paused-PC');
        writeFileSync(checkoutExclude, pcExclude);
        const digestBefore = await refsDigest(home.app.get(ProcessExecutor), g.root('home'));
        if (retry) expect(digestBefore).not.toBe(checkpoint?.refsDigest);
        else expect(digestBefore).toBe(checkpoint?.refsDigest);
        const blob = g.real('vm', 'rev-parse', 'HEAD:a.txt');
        expect(
          await g.run('vm', 'update-index', '--cacheinfo', `100644,${blob},a.txt`),
        ).toMatchObject({
          code: 0,
        });
        expect(g.vm()).toMatchObject({ owner: 'vm', checkpoint });

        // Keep the fixture's VM scan separate from scans performed by step-down.
        const publishVmChanges = vmFiles.rescan.bind(vmFiles);
        const homeScan = jest.spyOn(files, 'rescan');
        const vmScan = jest.spyOn(vmFiles, 'rescan');
        const list = () => recovery.list(g.projectId);
        const stepDown = () => writes.stepDownIfReclaimed(g.projectId, g.remote.id);
        const excludeIn = (time: string) =>
          readFileSync(join(backupDirectory(g, time), 'info', 'exclude'), 'utf8');
        const nextExclude = 'pc-next-ignore\n';
        const updateFolder = files.updateFolder.bind(files);
        const update = jest.spyOn(files, 'updateFolder');
        if (retry) {
          const failUpdate = async () => {
            expect(await files.folderConfiguration(gitId)).toMatchObject({ paused: true });
            const snapshots = await list();
            expect(snapshots).toHaveLength(1);
            expect(excludeIn(snapshots[0].time)).toBe(pcExclude);
            throw new Error('receive-only update failed before it could unpause');
          };
          update.mockImplementationOnce(failUpdate).mockImplementationOnce(failUpdate);
          await expect(stepDown()).rejects.toThrow('receive-only update failed');
          await expect(stepDown()).rejects.toThrow('receive-only update failed');
          expect(await g.run('vm', 'tag', 'only-on-the-paused-PC')).toMatchObject({ code: 0 });
          // Both sides now have the tag. Publish it before unpausing the PC,
          // or the receiver can discard it before the VM watcher sees it.
          await publishVmChanges(gitId);
          const { atime, mtime } = statSync(checkoutExclude);
          expect(nextExclude).toHaveLength(pcExclude.length);
          writeFileSync(checkoutExclude, nextExclude);
          utimesSync(checkoutExclude, atime, mtime);
        }
        update.mockImplementationOnce(async (id, patch) => {
          expect(id).toBe(gitId);
          expect(patch).toMatchObject({ type: 'receiveonly', paused: false });
          expect(await files.folderConfiguration(gitId)).toMatchObject({ paused: true });
          expect(homeScan).not.toHaveBeenCalled();
          expect(vmScan).not.toHaveBeenCalled();
          const snapshots = await list();
          expect(snapshots.map(({ time }) => excludeIn(time))).toEqual(
            retry ? [pcExclude, nextExclude] : [pcExclude],
          );
          return updateFolder(id, patch);
        });

        if (retry) {
          const settle = jest
            .spyOn(files, 'waitForComplete')
            .mockRejectedValueOnce(new Error('settle interrupted'));
          await expect(stepDown()).rejects.toThrow('settle interrupted');
          expect(await files.folderConfiguration(gitId)).toMatchObject({
            type: 'receiveonly',
            paused: false,
          });
          settle.mockRestore();
        }
        await stepDown();
        await waitForStepDown(g, generation);
        expect(await files.folderConfiguration(gitId)).toMatchObject({
          type: 'receiveonly',
          paused: false,
        });
        expect(readFileSync(checkoutExclude, 'utf8')).toBe(vmExclude);
        expect((await list()).map(({ time }) => excludeIn(time))).toEqual(
          retry ? [pcExclude, nextExclude] : [pcExclude],
        );
        expect(await writes.hasPendingRecovery(g.projectId, g.remote.id, g.vm())).toBe(false);
      } finally {
        jest.restoreAllMocks();
        await g.close();
      }
    },
  );
});

real('Git step-down preserves a damaged index and skips files Syncthing cannot replace', () => {
  it.each(['split-index', 'socket'] as const)(
    'finishes after preserving the PC with a %s',
    async (damage) => {
      const g = await startGitOwnership({ recoverBackups: true, vmAcquireMs: 10_000 });
      const home = g.pair.home.app;
      const gitDir = join(g.root('home'), '.git');
      let alias: string | undefined;
      let server: ReturnType<typeof createServer> | undefined;
      let index: Buffer | undefined;
      try {
        expect(await g.run('home', 'commit', '--allow-empty', '-qm', 'PC owns Git')).toMatchObject({
          code: 0,
        });
        await g.confirmed();
        const generation = g.vm().generation;
        await home.get(FileSyncService).removeFolder(projectFolderId(g.projectId, 'git'));
        if (damage === 'split-index') {
          g.real('home', 'update-index', '--split-index');
          index = readFileSync(join(gitDir, 'index'));
          const bases = readdirSync(gitDir).filter((name) => name.startsWith('sharedindex.'));
          expect(bases.length).toBeGreaterThan(0);
          for (const base of bases) rmSync(join(gitDir, base));
        } else {
          alias = mkdtempSync(join(tmpdir(), 'git-sock-'));
          symlinkSync(gitDir, join(alias, 'git'), 'dir');
          const socket = join(alias, 'git', 'fsmonitor.sock');
          server = createServer();
          await new Promise<void>((resolve, reject) => {
            server!.once('error', reject);
            server!.listen(socket, resolve);
          });
          g.write('home', '.git/refs/heads/nested.lock', 'ignored by the share\n');
          g.write('home', '.git/info/exclude', pcExclude);
          rmSync(join(gitDir, 'HEAD'));
        }
        expect(await g.run('vm', 'add', 'a.txt')).toMatchObject({ code: 0 });
        await waitForStepDown(g, generation);
        const recovery = home.get(HomeGitRecoveryService);
        const [backup] = await recovery.list(g.projectId);
        const saved = backupDirectory(g, backup.time);
        expect(backup).toMatchObject({ state: 'nothing', refs: [] });
        if (damage === 'split-index') {
          expect(backup.rawIndex).toBe(true);
          expect(readFileSync(join(saved, 'index'))).toEqual(index);
          expect(await recovery.warning(g.projectId, g.remote.id)).toContain(join(saved, 'index'));
        } else {
          expect(backup.raw).toBe(true);
          expect(existsSync(join(saved, 'fsmonitor.sock'))).toBe(false);
          expect(existsSync(join(saved, 'refs', 'heads', 'nested.lock'))).toBe(false);
          expect(readFileSync(join(saved, 'info', 'exclude'), 'utf8')).toBe(pcExclude);
        }
      } finally {
        await new Promise<void>((resolve) =>
          server?.listening ? server.close(() => resolve()) : resolve(),
        );
        if (alias) rmSync(alias, { recursive: true, force: true });
        await g.close();
      }
    },
  );
});

real('Git step-down publishes the complete refs in a damaged backup', () => {
  it.each(['missing blob', 'diverged promisor clone', 'saved diverged promisor plan'] as const)(
    'recovers the PC-only work with a %s',
    async (damage) => {
      const g = await startGitOwnership({ recoverBackups: true, vmAcquireMs: 10_000 });
      const home = g.pair.home.app;
      const gitDir = join(g.root('home'), '.git');
      const promisor = damage !== 'missing blob';
      const recovery = home.get(HomeGitRecoveryService);
      const paused = promisor
        ? jest.spyOn(recovery, 'schedule').mockImplementation(() => {})
        : undefined;
      try {
        expect(await g.run('home', 'commit', '--allow-empty', '-qm', 'PC owns Git')).toMatchObject({
          code: 0,
        });
        await g.confirmed();
        const generation = g.vm().generation;
        await home.get(FileSyncService).removeFolder(projectFolderId(g.projectId, 'git'));
        if (promisor) {
          const origin = join(g.pair.rootDir, 'promisor');
          const partial = join(g.pair.rootDir, 'partial');
          g.real('home', 'clone', '-q', '--bare', g.root('home'), origin);
          g.real('home', '--git-dir', origin, 'config', 'uploadpack.allowFilter', 'true');
          g.real(
            'home',
            'clone',
            '-q',
            '--no-checkout',
            '--filter=blob:none',
            `file://${origin}`,
            partial,
          );
          renameSync(gitDir, join(g.pair.rootDir, 'complete-git'));
          renameSync(join(partial, '.git'), gitDir);
          expect(g.real('home', 'config', '--get', 'remote.origin.promisor')).toBe('true');
          const oldBlob = g.real('home', 'rev-parse', 'main:a.txt');
          expect(g.real('home', 'rev-list', '--objects', '--missing=print', 'main')).toContain(
            `?${oldBlob}`,
          );
          renameSync(origin, `${origin}-offline`);
          g.real('home', 'branch', 'kept');
          g.real('home', 'symbolic-ref', 'HEAD', 'refs/heads/kept');
        } else {
          g.real('home', 'switch', '-qc', 'kept');
        }
        g.write('home', 'kept.txt', 'complete PC work\n');
        g.real('home', 'add', 'kept.txt');
        g.real('home', 'commit', '-qm', 'kept PC-only data');
        const kept = g.real('home', 'rev-parse', 'HEAD');
        if (damage === 'missing blob') {
          g.real('home', 'switch', '-qc', 'broken', 'main');
          g.write('home', 'lost.txt', 'missing PC blob\n');
          g.real('home', 'add', 'lost.txt');
          g.real('home', 'commit', '-qm', 'broken PC-only data');
          const blob = g.real('home', 'rev-parse', 'HEAD:lost.txt');
          rmSync(join(gitDir, 'objects', blob.slice(0, 2), blob.slice(2)));
        }
        if (promisor) {
          expect(await g.run('vm', 'commit', '--allow-empty', '-qm', 'VM diverges')).toMatchObject({
            code: 0,
          });
          const vmTip = g.real('vm', 'rev-parse', 'HEAD');
          await waitForValue(
            async () =>
              g.homeCache().generation > generation &&
              g.real('home', 'rev-parse', 'HEAD') === vmTip,
            30_000,
          );
          const [pending] = await recovery.list(g.projectId);
          const path = backupDirectory(g, pending.time);
          expect(
            spawnSync('git', ['--git-dir', path, 'cat-file', '-e', vmTip], {
              env: { ...process.env, GIT_NO_LAZY_FETCH: '1', DEVCHAIN_GIT_BYPASS: '1' },
            }).status,
          ).toBe(1);
          if (damage === 'saved diverged promisor plan') {
            const file = join(path, 'recovery.json');
            const marker = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
            const destination = `refs/heads/devchain-recovered/PC-${pending.time}/kept`;
            writeFileSync(
              file,
              JSON.stringify({
                ...marker,
                plan: [{ source: 'refs/heads/kept', destination, oid: kept }],
                refs: [destination],
              }),
            );
          }
          paused?.mockRestore();
          recovery.schedule(g.projectId, g.remote.id);
        } else {
          expect(await g.run('vm', 'add', 'a.txt')).toMatchObject({ code: 0 });
        }
        await waitForStepDown(g, generation);
        const [backup] = await recovery.list(g.projectId);
        expect(backup).toMatchObject({
          state: 'recovered',
          refs: [expect.stringMatching(/\/devchain-recovered\/.+\/kept$/)],
        });
        expect(g.real('vm', 'rev-parse', backup.refs[0])).toBe(kept);
        if (damage === 'missing blob') {
          expect(backup.unrecoveredRefs).toContain('refs/heads/broken');
          const warning = await recovery.warning(g.projectId, g.remote.id);
          expect(warning).toContain('refs/heads/broken');
          expect(warning).toContain(backupDirectory(g, backup.time));
        }
      } finally {
        paused?.mockRestore();
        await g.close();
      }
    },
  );

  it('recovers an intact sibling when the saved HEAD tree is absent', async () => {
    const g = await startGitOwnership({ recoverBackups: true, vmAcquireMs: 10_000 });
    const home = g.pair.home.app;
    try {
      expect(await g.run('home', 'commit', '--allow-empty', '-qm', 'PC owns Git')).toMatchObject({
        code: 0,
      });
      await g.confirmed();
      const generation = g.vm().generation;
      await home.get(FileSyncService).removeFolder(projectFolderId(g.projectId, 'git'));
      g.real('home', 'switch', '-qc', 'kept');
      g.real('home', 'commit', '--allow-empty', '-qm', 'complete side branch');
      const kept = g.real('home', 'rev-parse', 'HEAD');
      g.real('home', 'switch', '-q', 'main');
      g.write('home', 'lost.txt', 'absent HEAD tree\n');
      g.real('home', 'add', 'lost.txt');
      g.real('home', 'commit', '-qm', 'current PC branch');
      const tree = g.real('home', 'rev-parse', 'HEAD^{tree}');
      g.write('home', 'staged.txt', 'saved staged work\n');
      g.real('home', 'add', 'staged.txt');
      const gitDir = join(g.root('home'), '.git');
      rmSync(join(gitDir, 'objects', tree.slice(0, 2), tree.slice(2)));
      expect(
        await g.run('vm', 'commit', '--allow-empty', '-qm', 'VM takes Git back'),
      ).toMatchObject({ code: 0 });
      await waitForStepDown(g, generation);
      const recovery = home.get(HomeGitRecoveryService);
      const [backup] = await recovery.list(g.projectId);
      expect(backup).toMatchObject({
        state: 'recovered',
        stagedSkipped: 'unreadable',
        unrecoveredRefs: ['refs/heads/main'],
        refs: [expect.stringMatching(/\/kept$/)],
      });
      expect(g.real('vm', 'rev-parse', backup.refs[0])).toBe(kept);
      const path = backupDirectory(g, backup.time);
      expect(g.real('home', '--git-dir', path, 'ls-files', 'staged.txt')).toBe('staged.txt');
      expect(await recovery.warning(g.projectId, g.remote.id)).toContain(join(path, 'index'));
    } finally {
      await g.close();
    }
  });
});

// These cases need an expired lease. The reclaim suite separately tests
// refusal before expiry and the transition across the deadline.
const graceMs = 1_000;

real('Disconnect after a forced Git reclaim', () => {
  it.each(['healthy', 'missing'] as const)(
    'saves a staged deletion before Disconnect with a %s PC share',
    async (share) => {
      const g = await startGitOwnership({
        vmGraceMs: graceMs,
        recoverBackups: true,
        homeWrites: { stepDownPollMs: 60_000, homeRenewMs: 60_000 },
      });
      try {
        const { home, host } = g.pair;
        const client = home.app.get(RemoteHostClient);
        const withheld = jest
          .spyOn(client, 'homeWriteEnd')
          .mockRejectedValue(new Error('confirmation withheld'));
        expect(await g.run('home', 'rm', '--cached', 'a.txt')).toMatchObject({ code: 0 });
        expect(g.real('home', 'diff', '--cached', '--name-status')).toBe('D\ta.txt');
        const before = g.vm();
        const writes = Object.keys(before.homeWrites);
        expect(writes).toHaveLength(1);
        const bindings = home.app.get(RemoteBindingsService);
        const pc = home.app.get(FileSyncService).device().deviceId;
        const vmFiles = host.app.get(FileSyncService);
        const syncthing = host.app.get(SyncthingManager).getConnection()!.client;
        const pausePeer = (paused: boolean) =>
          syncthing.request('PATCH', `/rest/config/devices/${encodeURIComponent(pc)}`, { paused });
        await client.homeRenew(g.remote.id, g.projectId, {
          expectedGeneration: before.generation,
          transitionId: null,
        });
        const expires = Date.now() + graceMs;
        await pausePeer(true);
        await waitForValue(async () => !(await vmFiles.isConnected(pc)), 15_000);
        if (share === 'missing')
          await home.app.get(FileSyncService).removeFolder(projectFolderId(g.projectId, 'git'));
        await waitForValue(async () => Date.now() >= expires, graceMs + 1_000);
        expect(
          await g.run('vm', 'commit', '--allow-empty', '-qm', 'VM work after reclaim'),
        ).toMatchObject({ code: 0 });
        expect(g.vm().supersededWrites?.[writes[0]]).toMatchObject({
          generation: before.generation,
        });
        await pausePeer(false);
        await waitForValue(() => vmFiles.isConnected(pc), 15_000);
        expect(g.homeCache()).toEqual({ owner: 'home', generation: before.generation });

        const started = await fetch(`${home.url}/api/remotes/${g.remote.id}/detach`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ projectId: g.projectId }),
        });
        expect(started.status).toBe(202);
        const { id } = (await started.json()) as RemoteOperation;
        const operationUrl = `${home.url}/api/remotes/operations/${id}`;
        const terminal = () =>
          waitForValue(async () => {
            const operation = (await (await fetch(operationUrl)).json()) as RemoteOperation;
            return operation.state === 'failed' || operation.state === 'done' ? operation : null;
          }, 45_000);
        const refused = await terminal();
        expect(refused).toMatchObject({
          state: 'failed',
          steps: expect.arrayContaining([
            expect.objectContaining({
              id: 'preflight',
              error: {
                code: 'GIT_RECOVERY_PENDING',
                message: expect.stringContaining('Run the Disconnect again'),
              },
            }),
          ]),
        });
        expect(await bindings.get(g.projectId)).toMatchObject({
          remoteId: g.remote.id,
          state: 'remote',
        });
        const list = () => home.app.get(HomeGitRecoveryService).list(g.projectId);
        const [saved] = await list();
        const paths = home.app.get<FileSyncPaths>(FILE_SYNC_PATHS);
        const backup = join(
          dirname(paths.syncthingHome()),
          'backups',
          'git',
          g.projectId,
          saved.time,
        );
        expect(readdirSync(backup)).toContain('recovery.json');
        expect(readdirSync(backup)).toContain('index');

        withheld.mockRestore();
        await waitForValue(
          async () =>
            (await list()).some(({ state }) => state === 'fetched' || state === 'recovered'),
          30_000,
        );
        await g.confirmed();
        // Run the next ownership check without waiting for the deliberately long poll interval.
        await home.app.get(HomeGitWriteService).stepDownIfReclaimed(g.projectId, g.remote.id);
        const recovered = await waitForValue(
          async () => (await list()).find(({ state }) => state === 'recovered'),
          30_000,
        );
        expect(recovered.refs).toEqual([
          expect.stringMatching(/^refs\/heads\/devchain-recovered\/.+\/staged$/),
        ]);
        const [staged] = recovered.refs;
        expect(g.real('vm', 'diff-tree', '--no-commit-id', '--name-status', '-r', staged)).toBe(
          'D\ta.txt',
        );

        expect((await fetch(`${operationUrl}/retry`, { method: 'POST' })).status).toBe(202);
        expect(await terminal()).toMatchObject({ state: 'done' });
        expect(await bindings.get(g.projectId)).toBeNull();
        expect(g.real('home', 'diff-tree', '--no-commit-id', '--name-status', '-r', staged)).toBe(
          'D\ta.txt',
        );
      } finally {
        jest.restoreAllMocks();
        await g.close();
      }
    },
  );
});

real('Git backup recovery after a PC restart', () => {
  // Reboot both before the fetch and while its exact write is still waiting for the VM.
  it('recovers the original branch tips and staged tree through one home write', async () => {
    const g = await startGitOwnership({
      vmGraceMs: graceMs,
      recoverBackups: true,
      homeWrites: { batchQuietMs: 1_000 },
    });
    try {
      const { home } = g.pair;
      expect(await g.run('home', 'commit', '--allow-empty', '-qm', 'saved PC work')).toMatchObject({
        code: 0,
      });
      await g.confirmed();
      const saved = g.real('home', 'rev-parse', 'HEAD');
      const client = home.app.get(RemoteHostClient);
      jest.spyOn(client, 'homeWriteEnd').mockRejectedValue(new Error('confirmation lost'));
      expect(
        await g.run('home', 'commit', '--allow-empty', '-qm', 'offline PC work'),
      ).toMatchObject({
        code: 0,
      });
      const pcTip = g.real('home', 'rev-parse', 'HEAD');
      g.real('home', 'branch', 'new-topic', saved);
      g.write('home', 'staged.txt', 'only staged on the PC\n');
      g.real('home', 'add', 'staged.txt');

      const before = g.vm();
      await client.homeRenew(g.remote.id, g.projectId, {
        expectedGeneration: before.generation,
        transitionId: null,
      });
      const expires = Date.now() + graceMs;
      await home.close();
      await waitForValue(async () => Date.now() >= expires, graceMs + 1_000);
      expect(
        await g.run('vm', 'commit', '--allow-empty', '-qm', 'work after reclaim'),
      ).toMatchObject({
        code: 0,
      });
      const vmTip = g.real('vm', 'rev-parse', 'HEAD');

      const pause = jest
        .spyOn(HomeGitRecoveryService.prototype, 'schedule')
        .mockImplementation(() => undefined);
      await g.restartHome();
      await waitForValue(
        () => Promise.resolve(g.homeCache().generation === g.vm().generation),
        30_000,
      );
      expect(g.homeCache().owner).toBe('vm');
      const app = () => g.pair.home.app;
      const recoveries = () => app().get(HomeGitRecoveryService).list(g.projectId);
      const [pending] = await recoveries();
      expect(pending.state).toBe('pending');
      const paths = app().get<FileSyncPaths>(FILE_SYNC_PATHS);
      const backups = join(dirname(paths.syncthingHome()), 'backups', 'git', g.projectId);
      const markerFile = join(backups, pending.time, 'recovery.json');
      const marker = () =>
        JSON.parse(readFileSync(markerFile, 'utf8')) as {
          writeId: string;
          state: string;
          refs: string[];
        };
      const superseded = join(backups, '1999-01-01T00-00-00-000Z');
      mkdirSync(superseded);
      writeFileSync(
        join(superseded, 'recovery.json'),
        JSON.stringify({
          projectId: g.projectId,
          remoteId: g.remote.id,
          pcName: pending.pcName,
          createdAt: Date.UTC(1999, 0, 1),
          state: 'fetched',
          refs: ['refs/heads/devchain-recovered/earlier/main'],
          writeId: Object.keys(before.homeWrites)[0],
        }),
      );
      const empty = join(backups, '2000-01-01T00-00-00-000Z');
      g.real('home', 'clone', '--quiet', '--bare', g.root('home'), empty);
      const blob = g.real('home', 'rev-parse', 'HEAD:a.txt');
      execFileSync('git', ['--git-dir', empty, 'update-index', '--index-info'], {
        input: [1, 2, 3].map((stage) => `100644 ${blob} ${stage}\ta.txt\n`).join(''),
        env: { ...process.env, GIT_INDEX_FILE: join(empty, 'index') },
      });
      writeFileSync(
        join(empty, 'recovery.json'),
        JSON.stringify({
          projectId: g.projectId,
          remoteId: g.remote.id,
          pcName: pending.pcName,
          createdAt: 946684800000,
          state: 'pending',
        }),
      );
      pause.mockRestore();

      await g.restartHome();
      jest
        .spyOn(app().get(RemoteHostClient), 'homeWriteEnd')
        .mockRejectedValue(new Error('confirmation paused for restart'));
      await waitForValue(async () => marker().state === 'fetched', 40_000);
      const fetched = marker();
      expect(app().get(HomeGitWriteStore).get(fetched.writeId)).toMatchObject({
        projectId: g.projectId,
        remoteId: g.remote.id,
      });
      const knownWrites = Object.keys(g.vm().confirmedWrites ?? {});
      expect(
        (await recoveries()).find(({ time }) => time === '2000-01-01T00-00-00-000Z'),
      ).toMatchObject({
        state: 'nothing',
        refs: [],
        stagedSkipped: 'conflicts',
      });

      await g.restartHome();
      await waitForValue(async () => marker().state === 'recovered', 40_000);
      expect(marker()).toEqual({ ...fetched, state: 'recovered' });
      expect(
        (await recoveries()).find(({ time }) => time === '1999-01-01T00-00-00-000Z'),
      ).toMatchObject({ state: 'nothing', unreadable: true, refs: [] });
      expect(Object.keys(g.vm().confirmedWrites ?? {}).sort()).toEqual(
        [...knownWrites, fetched.writeId].sort(),
      );
      const ns = `refs/heads/devchain-recovered/${pending.pcName}-${pending.time}/`;
      expect(fetched.refs).toEqual([`${ns}main`, `${ns}new-topic`, `${ns}staged`]);
      expect(
        g.real('vm', 'for-each-ref', '--format=%(refname)', 'refs/heads/devchain-recovered'),
      ).toBe(fetched.refs.join('\n'));
      expect(g.real('vm', 'rev-parse', `${ns}main`)).toBe(pcTip);
      expect(g.real('vm', 'rev-parse', `${ns}new-topic`)).toBe(saved);
      expect(g.real('vm', 'rev-parse', `${ns}staged^`)).toBe(pcTip);
      expect(g.real('vm', 'show', `${ns}staged:staged.txt`)).toBe('only staged on the PC');
      expect(g.real('vm', 'rev-parse', 'refs/heads/main')).toBe(vmTip);
    } finally {
      jest.restoreAllMocks();
      await g.close();
    }
  });

  // The stash object can survive locally without its recovery ref or a confirmed write.
  it.each([
    'marker publication is interrupted',
    'the fetched write is superseded',
    'the VM is offline before the fetch',
  ] as const)('recovers the same saved stash ref when %s', async (scenario) => {
    const g = await startGitOwnership({ vmGraceMs: graceMs, recoverBackups: true });
    try {
      const { home } = g.pair;
      const client = home.app.get(RemoteHostClient);
      const offline = scenario === 'the VM is offline before the fetch';
      if (!offline)
        jest.spyOn(client, 'homeWriteEnd').mockRejectedValue(new Error('confirmation paused'));
      const seed = join(g.pair.rootDir, 'saved-project');
      g.real('home', 'clone', '--quiet', g.root('home'), seed);
      writeFileSync(join(seed, 'a.txt'), 'only in the saved stash\n');
      g.real(
        'home',
        '-C',
        seed,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.test',
        'stash',
        'push',
        '-qm',
        'saved stash',
      );
      const stash = g.real('home', '-C', seed, 'rev-parse', 'refs/stash');
      const paths = home.app.get<FileSyncPaths>(FILE_SYNC_PATHS);
      const time = '2026-11-21T17-00-00-000Z';
      const backups = join(dirname(paths.syncthingHome()), 'backups', 'git', g.projectId);
      const backup = join(backups, time);
      mkdirSync(backups, { recursive: true });
      renameSync(join(seed, '.git'), backup);
      const file = join(backup, 'recovery.json');
      const marker = () =>
        JSON.parse(readFileSync(file, 'utf8')) as {
          state: string;
          writeId: string;
          refs: string[];
        };
      const ref = `refs/heads/devchain-recovered/PC-${time}/stash`;
      const recovery = home.app.get(HomeGitRecoveryService);
      const supervisor = recovery as unknown as { supervise(): Promise<string> };
      const fetchBackup = offline ? jest.spyOn(supervisor, 'supervise') : undefined;
      if (offline) await g.pair.host.close();
      let interrupted = false;
      const journal = HomeGitRecoveryService.prototype as unknown as {
        save(directory: string, marker: { state: string }): Promise<void>;
      };
      const save = journal.save;
      const publication = jest.spyOn(journal, 'save').mockImplementation(function (
        this: HomeGitRecoveryService,
        directory,
        marker,
      ) {
        if (
          scenario === 'marker publication is interrupted' &&
          directory === backup &&
          marker.state === 'fetched'
        ) {
          interrupted = true;
          return Promise.reject(new Error('interrupted after Git exited successfully'));
        }
        return save.call(this, directory, marker);
      });
      writeFileSync(
        file,
        JSON.stringify({
          projectId: g.projectId,
          remoteId: g.remote.id,
          pcName: 'PC',
          createdAt: Date.parse('2026-11-21T17:00:00.000Z'),
          state: 'pending',
        }),
      );
      if (fetchBackup) {
        const acquire = jest.spyOn(home.app.get(HomeGitWriteService), 'acquire');
        // The retry after restart must use the normal supervisor and its IPC journal.
        jest
          .spyOn(cliLauncher, 'findDevchainCli')
          .mockReturnValueOnce(join(__dirname, '../../../../test/fixtures/offline-vm/cli.js'));
        recovery.schedule(g.projectId, g.remote.id);
        await waitForValue(async () => fetchBackup.mock.results[0] !== undefined, 15_000);
        await expect(fetchBackup.mock.results[0].value).rejects.toThrow(
          'Git recovery fetch failed (1)',
        );
        expect(acquire.mock.calls.length).toBeGreaterThan(1);
        acquire.mockRestore();
        expect(marker()).toMatchObject({ state: 'pending', refs: [ref] });
        expect(g.real('home', 'for-each-ref', ref)).toBe('');
        await g.restartHost();
        await waitForValue(async () => marker().state === 'recovered', 45_000);
        expect(g.real('vm', 'rev-parse', ref)).toBe(stash);
        return;
      }
      await waitForValue(
        async () =>
          scenario === 'marker publication is interrupted'
            ? interrupted
            : marker().state === 'fetched',
        40_000,
      );
      const first = marker();
      expect(first).toMatchObject({
        state: interrupted ? 'pending' : 'fetched',
        writeId: expect.any(String),
        refs: [ref],
      });
      expect(g.real('home', 'rev-parse', ref)).toBe(stash);

      if (scenario === 'the fetched write is superseded') {
        await waitForValue(
          async () =>
            g.real('vm', 'for-each-ref', '--format=%(objectname)', ref) === stash &&
            (await g.run('vm', 'cat-file', '-t', stash)).stdout.trim() === 'commit',
          30_000,
        );
        await client.homeRenew(g.remote.id, g.projectId, {
          expectedGeneration: g.vm().generation,
          transitionId: null,
        });
        const expires = Date.now() + graceMs;
        await home.close();
        await waitForValue(async () => Date.now() >= expires, graceMs + 1_000);
        expect(
          await g.run('vm', 'commit', '--allow-empty', '-qm', 'VM took recovery back'),
        ).toMatchObject({ code: 0 });
        expect(g.vm().supersededWrites?.[first.writeId]).toBeDefined();
        expect(g.real('vm', 'for-each-ref', ref)).toBe('');
        expect(g.real('vm', 'cat-file', '-t', stash)).toBe('commit');
      }
      await home.close();
      publication.mockRestore();
      await g.restartHome();
      await waitForValue(async () => marker().state === 'recovered', 45_000);
      const recovered = marker();
      expect(recovered.refs).toEqual([ref]);
      if (interrupted) expect(recovered.writeId).toBe(first.writeId);
      else expect(recovered.writeId).not.toBe(first.writeId);
      expect(Object.keys(g.vm().confirmedWrites ?? {})).toEqual([recovered.writeId]);
      expect(
        g.real('vm', 'for-each-ref', '--format=%(refname)', 'refs/heads/devchain-recovered'),
      ).toBe(ref);
      expect(g.real('vm', 'rev-parse', ref)).toBe(stash);
      expect(g.real('vm', 'show', `${ref}:a.txt`)).toBe('only in the saved stash');
    } finally {
      jest.restoreAllMocks();
      await g.close();
    }
  });
});
