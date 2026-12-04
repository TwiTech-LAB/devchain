import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { FILE_SYNC_PATHS, type FileSyncPaths } from '../../file-sync/file-sync-paths';
import { FileSyncService, projectFolderId } from '../../file-sync/file-sync.service';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import { WorktreesService } from '../../worktrees/worktrees.service';
import { refsDigest } from '../git-coordinator/git-checkpoint';
import { GitCoordinatorIndexService } from '../git-coordinator/git-coordinator-index.service';
import { RemoteHostClient } from '../operations/remote-host.client';
import { HomeGitWriteService } from './home-git-write.service';
import { HomeGitWriteStore } from './home-git-write.store';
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

real('Git reclaim after the PC goes offline', () => {
  // Only the two-instance fixture exercises both the supervised process lifetimes and the VM
  // rollback against files that actually arrived from the paused rebase.
  it('keeps the last quiet baseline while a supervised PC rebase is still live', async () => {
    const graceMs = 5_000;
    const g = await startGitOwnership({ vmGraceMs: graceMs, vmAcquireMs: 2_500 });
    const rebases: { git: RunningGit; release: string }[] = [];
    try {
      const { home, host } = g.pair;
      const client = home.app.get(RemoteHostClient);
      const homeFiles = home.app.get(FileSyncService);
      const vmFiles = host.app.get(FileSyncService);
      const writes = home.app.get(HomeGitWriteService);
      const indexes = host.app.get(GitCoordinatorIndexService);
      const directory = indexes.directory(g.projectId);
      const snapshot = () => ({
        baseline: readFileSync(join(directory, 'baseline.json')),
        index: readFileSync(join(directory, 'index')),
        vmIndex: readFileSync(join(g.root('vm'), '.git', 'index')),
        identity: g.vm().baseline,
        checkpoint: g.vm().checkpoint,
      });
      const pc = async (...args: string[]) =>
        expect(await g.run('home', ...args)).toMatchObject({ code: 0 });
      await pc('switch', '-qc', 'topic');
      await pc('commit', '--allow-empty', '-qm', 'topic commit');
      await pc('switch', '-q', 'main');
      g.write('home', 'main.txt', 'main work\n');
      await pc('add', 'main.txt');
      await pc('commit', '-qm', 'advance main');
      await pc('switch', '-qc', 'next');
      g.write('home', 'next.txt', 'next work\n');
      await pc('add', 'next.txt');
      await pc('commit', '-qm', 'advance next');
      await pc('switch', '-q', 'topic');
      await g.confirmed();

      const overlap = async (target: string) => {
        const before = snapshot();
        const ready = join(g.pair.rootDir, `rebase-${target}-ready`);
        const release = join(g.pair.rootDir, `rebase-${target}-release`);
        const script = join(g.pair.rootDir, `rebase-${target}.sh`);
        writeFileSync(
          script,
          `touch "${ready}"\nwhile [ ! -f "${release}" ]; do sleep 0.05; done\n`,
        );
        const git = g.start('home', ['rebase', '--exec', `sh "${script}"`, target]);
        rebases.push({ git, release });
        await waitForValue(async () => existsSync(ready), 15_000);
        const [longId] = Object.keys(g.vm().homeWrites);
        expect(longId).toBeDefined();

        await pc('config', '--local', 'test.checkpoint', target);
        const shortId = Object.keys(g.vm().homeWrites).find((id) => id !== longId)!;
        expect(shortId).toBeDefined();
        await waitForValue(
          async () => writes.lastError(g.projectId) || g.vm().checkpoint?.writeId === shortId,
          30_000,
        );
        expect(g.vm().homeWrites).toHaveProperty(longId);
        expect(g.vm().homeWrites).toHaveProperty(shortId);
        expect(snapshot()).toEqual(before);
        expect(writes.lastError(g.projectId)).toBe(
          'another Git command on the PC is still running',
        );
        return { git, release, before, shortId, longId };
      };

      const online = await overlap('main');
      writeFileSync(online.release, '');
      expect(await online.git.result).toMatchObject({ code: 0 });
      await g.confirmed();
      expect(g.vm().confirmedWrites).toHaveProperty(online.longId);
      expect(g.vm().confirmedWrites).toHaveProperty(online.shortId);
      const baseline = await indexes.readBaseline(g.projectId);
      expect(baseline.refsDigest).not.toBe(online.before.identity?.refsDigest);
      expect(baseline.sequencer).toEqual([]);
      const refs = g.real('vm', 'for-each-ref', '--format=%(refname) %(objectname)');

      const offline = await overlap('next');
      const root = g.root('home');
      const digest = await refsDigest(home.app.get(ProcessExecutor), root);
      const vmExecutor = host.app.get(ProcessExecutor);
      await homeFiles.rescan(projectFolderId(g.projectId, 'git'));
      await waitForValue(
        async () =>
          existsSync(join(g.root('vm'), '.git', 'rebase-merge')) &&
          (await refsDigest(vmExecutor, g.root('vm'))) === digest,
        30_000,
      );
      const fence = { expectedGeneration: g.vm().generation, transitionId: null };
      await expect(
        client.homeWriteEnd(g.remote.id, g.projectId, {
          ...fence,
          writeId: offline.shortId,
          refsDigest: digest,
          indexBase64: readFileSync(join(root, '.git', 'index')).toString('base64'),
        }),
      ).rejects.toMatchObject({ status: 409, hostCode: 'GIT_CHECKPOINT_INCOMPLETE' });
      expect(snapshot()).toEqual(offline.before);
      const device = homeFiles.device().deviceId;
      await client.homeRenew(g.remote.id, g.projectId, fence);
      const expires = Date.now() + graceMs;
      await home.close();
      await waitForValue(async () => !(await vmFiles.isConnected(device)), 15_000);
      await waitForValue(async () => Date.now() >= expires, graceMs);

      g.write('vm', 'after-reclaim.txt', 'VM work after the PC disappeared\n');
      expect(await g.run('vm', 'add', 'after-reclaim.txt')).toMatchObject({
        code: 0,
        stderr: expect.stringContaining('this VM took Git back'),
      });
      expect(g.vm()).toMatchObject({
        owner: 'vm',
        forcedReclaim: { fromGeneration: fence.expectedGeneration },
      });
      expect(g.real('vm', 'for-each-ref', '--format=%(refname) %(objectname)')).toBe(refs);
    } finally {
      for (const { release } of rebases) writeFileSync(release, '');
      await Promise.all(rebases.map(({ git }) => git.result));
      await g.close();
    }
  });

  it.each(['before confirm', 'in home-sending', 'in published'] as const)(
    'waits for the lease and restores the VM baseline when the PC powers off %s',
    async (outage) => {
      const graceMs = 10_000;
      const g = await startGitOwnership({ vmAcquireMs: 2_500, vmGraceMs: graceMs });
      try {
        const { home, host } = g.pair;
        const client = home.app.get(RemoteHostClient);
        const homeFiles = home.app.get(FileSyncService);
        const vmFiles = host.app.get(FileSyncService);
        const gitId = projectFolderId(g.projectId, 'git');
        const pc = homeFiles.device().deviceId;
        let unconfirmedHead: string | undefined;
        let stagedEntries: string | undefined;
        if (outage === 'before confirm') {
          expect(
            await g.run('home', 'commit', '--allow-empty', '-qm', 'confirmed PC state'),
          ).toMatchObject({ code: 0 });
          await g.confirmed();
          jest
            .spyOn(client, 'homeWriteEnd')
            .mockRejectedValue(new Error('confirmation answer lost'));
          expect(
            await g.run('home', 'commit', '--allow-empty', '-qm', 'unconfirmed PC state'),
          ).toMatchObject({ code: 0 });
          unconfirmedHead = g.real('home', 'rev-parse', 'HEAD');
          await homeFiles.rescan(gitId);
          await waitForValue(
            async () => g.real('vm', 'rev-parse', 'HEAD') === unconfirmedHead,
            30_000,
          );
          g.write('home', 'staged-only.txt', 'PC staging before reclaim\n');
          g.real('home', 'update-index', '--split-index');
          g.real('home', 'add', 'staged-only.txt');
          stagedEntries = g.real('home', 'ls-files', '--stage');
          expect(stagedEntries).toContain('\tstaged-only.txt');
          g.real('home', 'branch', 'pc-only', unconfirmedHead);
          g.real(
            'home',
            '-c',
            'core.preferSymlinkRefs=true',
            'symbolic-ref',
            'refs/heads/pc-alias',
            'refs/heads/pc-only',
          );
          expect(readlinkSync(join(g.root('home'), '.git', 'refs', 'heads', 'pc-alias'))).toBe(
            'refs/heads/pc-only',
          );
          expect(g.real('home', 'rev-parse', 'refs/heads/pc-alias')).toBe(unconfirmedHead);
        } else {
          const phase = client.handoverPhase.bind(client);
          jest.spyOn(client, 'handoverPhase').mockImplementation(async (...args) => {
            const publishing = args[2].phase === 'published';
            if (publishing && outage === 'in home-sending') throw new Error('PC went offline');
            const record = await phase(...args);
            if (publishing) throw new Error('PC went offline before receiving publication');
            return record;
          });
          expect(
            await g.run('home', 'commit', '--allow-empty', '-qm', 'interrupted handover'),
          ).toMatchObject({ code: 1 });
          expect(g.vm().transition?.phase).toBe(
            outage === 'in home-sending' ? 'home-sending' : 'published',
          );
          expect(g.homeCache().owner).toBe('vm');
          expect(await folderType(g, 'home', 'git')).toBe('sendonly');
          if (outage === 'in home-sending') {
            g.real(
              'home',
              '-c',
              'core.preferSymlinkRefs=true',
              'symbolic-ref',
              'HEAD',
              'refs/heads/pc-unborn',
            );
            expect(readlinkSync(join(g.root('home'), '.git', 'HEAD'))).toBe('refs/heads/pc-unborn');
          }
        }

        const before = g.vm();
        const baseline = await host.app.get(GitCoordinatorIndexService).readBaseline(g.projectId);
        const expectedRefs = new Map(baseline.refs.map(({ name, oid }) => [name, oid]));
        const confirmedHead = expectedRefs.get('refs/heads/main');
        if (!confirmedHead) throw new Error('The fixture baseline has no main branch');
        if (unconfirmedHead) expect(unconfirmedHead).not.toBe(confirmedHead);
        const fence = {
          expectedGeneration: before.generation,
          transitionId: before.transition?.id ?? null,
        };
        expect(await vmFiles.isConnected(pc)).toBe(true);
        // Start a known grace window while the PC is still online so shutdown time is included.
        const earliestExpiry = Date.now() + graceMs;
        if (before.transition) await client.handoverRenew(g.remote.id, g.projectId, fence);
        else await client.homeRenew(g.remote.id, g.projectId, fence);
        const latestExpiry = Date.now() + graceMs;
        await home.close();
        await waitForValue(async () => !(await vmFiles.isConnected(pc)), 15_000);

        g.write('vm', 'offline.txt', 'VM work while the PC is gone\n');
        const blocked = await g.run('vm', 'add', 'offline.txt');
        const reason = before.transition
          ? 'a home handover is pending'
          : 'a home Git write is unconfirmed';
        expect(blocked.code).toBe(1);
        expect(blocked.stderr.trim().split('\n')).toEqual([
          expect.stringMatching(
            /takes Git back at \d{2}:\d{2}:\d{2} \(in [1-9]\d* s\).*Wait until then and run the same command again\. Do not stop your task\.$/,
          ),
        ]);
        expect(blocked.stderr).toContain(
          `git: Git is on PC '${before.homeName}': ${reason}. This is temporary:`,
        );
        expect(g.vm().generation).toBe(before.generation);

        if (outage === 'in home-sending') {
          await waitForValue(async () => Date.now() >= earliestExpiry - 1_000, graceMs);
          let waitedInsideGrace = false;
          const isConnected = vmFiles.isConnected.bind(vmFiles);
          const probe = jest.spyOn(vmFiles, 'isConnected').mockImplementation(async (device) => {
            if (Date.now() < earliestExpiry) waitedInsideGrace = true;
            return isConnected(device);
          });
          const lane = await host.app
            .get(WorktreesService)
            .create(g.projectId, g.seed.leadAgentId, { name: 'offline-lane' });
          probe.mockRestore();
          expect(waitedInsideGrace).toBe(true);
          expect(g.real('vm', 'rev-parse', lane.branch)).toBe(confirmedHead);
          expectedRefs.set(`refs/heads/${lane.branch}`, confirmedHead);
        } else {
          await waitForValue(async () => Date.now() >= latestExpiry, graceMs);
        }
        expect(await g.run('vm', 'add', 'offline.txt')).toMatchObject({ code: 0 });
        expect(g.real('vm', 'rev-parse', 'HEAD')).toBe(confirmedHead);
        expect(await g.run('vm', 'commit', '-qm', 'VM work after reclaim')).toMatchObject({
          code: 0,
        });
        expect(g.real('vm', 'rev-parse', 'HEAD^')).toBe(confirmedHead);
        expectedRefs.set('refs/heads/main', g.real('vm', 'rev-parse', 'HEAD'));
        const refs = g.real('vm', 'for-each-ref', '--format=%(refname) %(objectname)').split('\n');
        expect(new Map(refs.map((line) => line.split(' ', 2) as [string, string]))).toEqual(
          expectedRefs,
        );

        const reclaimed = g.vm();
        expect(reclaimed).toMatchObject({
          owner: 'vm',
          generation: before.generation + 1,
          transition: null,
          homeWrites: {},
          forcedReclaim: {
            fromGeneration: before.generation,
            homeName: before.homeName,
            at: expect.any(Number),
          },
        });
        for (const writeId of Object.keys(before.homeWrites))
          expect(reclaimed.supersededWrites?.[writeId]).toMatchObject({
            generation: before.generation,
          });
        if (before.transition)
          expect(reclaimed.supersededHandovers).toContain(before.transition.id);
        expect(home.isClosed()).toBe(true);

        await g.restartHome();
        await waitForValue(async () => g.homeCache().generation === reclaimed.generation, 30_000);
        expect(g.homeCache().owner).toBe('vm');
        expect(await folderType(g, 'home', 'git')).toBe('receiveonly');
        const homeApp = g.pair.home.app;
        const executor = homeApp.get(ProcessExecutor);
        expect(await refsDigest(executor, g.root('home'))).toBe(
          await refsDigest(host.app.get(ProcessExecutor), g.root('vm')),
        );
        const savedWrites = homeApp.get(HomeGitWriteStore).list();
        expect(savedWrites.filter((write) => write.projectId === g.projectId)).toEqual([]);

        const paths = homeApp.get<FileSyncPaths>(FILE_SYNC_PATHS);
        const backups = join(dirname(paths.syncthingHome()), 'backups', 'git', g.projectId);
        const entries = readdirSync(backups);
        expect(entries).toHaveLength(1);
        const backup = join(backups, entries[0]);
        expect(readdirSync(backup)).toEqual(
          expect.arrayContaining(['HEAD', 'refs', 'objects', 'config', 'index', 'recovery.json']),
        );
        expect(JSON.parse(readFileSync(join(backup, 'recovery.json'), 'utf8'))).toEqual({
          projectId: g.projectId,
          remoteId: g.remote.id,
          pcName: before.homeName,
          createdAt: expect.any(Number),
          state: 'pending',
        });
        if (stagedEntries) {
          expect(g.real('home', 'for-each-ref', 'refs/heads/pc-only', 'refs/heads/pc-alias')).toBe(
            '',
          );
          expect(g.real('home', '--git-dir', backup, 'rev-parse', 'refs/heads/pc-alias')).toBe(
            unconfirmedHead,
          );
          expect(g.real('home', '--git-dir', backup, 'symbolic-ref', 'refs/heads/pc-alias')).toBe(
            'refs/heads/pc-only',
          );
          const indexEntries = execFileSync('git', ['--git-dir', backup, 'ls-files', '--stage'], {
            cwd: g.root('home'),
            encoding: 'utf8',
            env: {
              ...process.env,
              DEVCHAIN_GIT_BYPASS: '1',
              GIT_INDEX_FILE: join(backup, 'index'),
            },
          });
          expect(indexEntries.trim()).toBe(stagedEntries);
        }
        if (outage === 'in home-sending') {
          expect(g.real('home', 'symbolic-ref', 'HEAD')).toBe('refs/heads/main');
          expect(g.real('home', '--git-dir', backup, 'symbolic-ref', 'HEAD')).toBe(
            'refs/heads/pc-unborn',
          );
          expect(g.real('home', '--git-dir', backup, 'for-each-ref', 'refs/heads/pc-unborn')).toBe(
            '',
          );
        }
      } finally {
        jest.restoreAllMocks();
        await g.close();
      }
    },
  );
});
