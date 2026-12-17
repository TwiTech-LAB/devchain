// Two full apps are the smallest layer that exercises the runner, replica, live mirror and
// ownership changes together. As in the lane handoff suite, real Git proves both registration
// links, branch history and a usable merge. The fixture supplies the file sync boundary.
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { seedRemoteProject } from '../../../common/test/remote-project.fixture';
import { startTwoInstances, type TestInstance } from '../../../common/test/two-instance.fixture';
import { FileSyncService } from '../../file-sync/file-sync.service';
import type { FakeFileSyncService } from '../../file-sync/testing/fake-file-sync.service';
import { resolveAgentWorkingFolder } from '../../storage/models/agent-working-folder';
import { TeamsStore } from '../../teams/storage/teams.store';
import { ChildProcessExecutor } from '../../terminal/services/process-executor/child-process-executor';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import type { TrackDetails } from '../../tracks/tracks.service';
import { WORKTREE_ON_VM } from '../../worktrees/worktree-admission.service';
import { GitCoordinatorService } from '../git-coordinator/git-coordinator.service';
import { ensureProvider } from '../replica/__fixtures__/replica-seed';
import { RemoteHealthService } from '../services/remote-health.service';
import { RemoteLiveSyncService } from '../sync/remote-live-sync.service';
import { RemoteOperationRunner } from './remote-operation.runner';

jest.mock('node:os', () => ({
  ...jest.requireActual('node:os'),
  homedir: () => process.env.HOME,
}));

function git(path: string, ...args: string[]) {
  return execFileSync('git', ['-C', path, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function commit(path: string, text: string) {
  writeFileSync(join(path, 'work.txt'), text);
  git(path, 'add', 'work.txt');
  git(path, 'commit', '-m', text);
  return git(path, 'rev-parse', 'HEAD');
}

function useRepository(instance: TestInstance, projectId: string, root: string) {
  const run = jest.mocked(instance.app.get(ProcessExecutor).run);
  const fallback = run.getMockImplementation()!;
  const child = new ChildProcessExecutor();
  run.mockImplementation((request) =>
    request.argv[0] === 'git' ? child.run(request) : fallback(request),
  );
  const files = instance.app.get(FileSyncService) as unknown as FakeFileSyncService;
  files.codeRoots.set(projectId, root);
  files.gitProjects.add(projectId);
  return files;
}

it('keeps a track usable through Connect, cancelled and completed Disconnect, and offline recovery', async () => {
  const pair = await startTwoInstances({
    // The apps share one process environment, but only the host is a VM.
    configureModule: (builder, side) =>
      builder.overrideProvider(WORKTREE_ON_VM).useValue(() => side === 'host'),
    syncIntervalMs: 600_000,
  });
  const { home, host, rootDir } = pair;
  try {
    const { projectId, providerName, statusIds } = seedRemoteProject(home.sqlite);
    ensureProvider(host.sqlite, 'host-claude', providerName, null);
    const root = join(rootDir, 'project');
    home.sqlite.prepare('UPDATE projects SET root_path = ? WHERE id = ?').run(root, projectId);
    mkdirSync(root);
    git(root, 'init', '-b', 'main');
    git(root, 'config', 'user.name', 'Fixture');
    git(root, 'config', 'user.email', 'fixture@example.test');
    git(root, 'config', 'commit.gpgsign', 'false');
    git(root, 'config', 'core.hooksPath', join(rootDir, 'empty-hooks'));
    git(root, 'commit', '--allow-empty', '-m', 'base');
    const files = useRepository(home, projectId, root);
    useRepository(host, projectId, root);
    const remote = await pair.registerRemote('track-vm');
    const health = home.app.get(RemoteHealthService);
    expect(await health.refresh(remote.id)).toMatchObject({ online: true });
    const runner = home.app.get(RemoteOperationRunner);

    async function handoff(
      kind: 'attach' | 'detach',
      expected: 'done' | 'failed' = 'done',
      force = false,
    ) {
      const { id } = await runner.start({
        kind,
        remoteId: remote.id,
        projectId,
        details: { force },
      });
      await runner.whenIdle(id);
      const operation = await home.storage.getRemoteOperation(id);
      const failed = operation.steps.find((step) => step.state === 'failed');
      if (expected === 'done') expect(failed).toBeUndefined();
      expect(operation.state).toBe(expected);
      return operation;
    }

    async function createTrack(instance: TestInstance, name: string) {
      const response = await instance.app.inject({
        method: 'POST',
        url: '/api/tracks',
        payload: { projectId, name },
      });
      const created = response.json<TrackDetails>();
      expect(created).toMatchObject({ status: 'active', checkoutState: 'clean', agentCount: 2 });
      return created;
    }

    const track = await createTrack(home, 'Topic');
    const { id: trackId, checkoutPath: path, branch, ownerAgentId } = track;
    expect(path).toBe(
      join(rootDir, 'shared-home', '.devchain', 'worktrees', projectId, track.slug),
    );
    const epic = await home.storage.createEpic({
      projectId,
      trackId,
      agentId: ownerAgentId,
      title: 'Topic work',
      statusId: statusIds[0],
      description: null,
      data: null,
      tags: [],
    });
    const [team] = (await home.app.get(TeamsStore).listTeams(projectId, { trackId })).items;
    const ids = (await home.storage.listAgents(projectId, { trackId })).items
      .map(({ id }) => id)
      .sort();
    expect(ids).toHaveLength(2);

    async function checkTrack(instance: TestInstance, sha: string) {
      const { storage, app } = instance;
      expect(await storage.getTrack(trackId)).toMatchObject({
        projectId,
        ownerAgentId,
        branch,
        status: 'active',
      });
      const agents = (await storage.listAgents(projectId, { trackId })).items;
      expect(agents.map(({ id }) => id).sort()).toEqual(ids);
      const copy = await app.get(TeamsStore).getTeam(team.id);
      expect(copy).toMatchObject({ trackId, teamLeadAgentId: ownerAgentId });
      expect(copy!.members.map(({ agentId }) => agentId).sort()).toEqual(ids);
      expect(await storage.getEpic(epic.id)).toMatchObject({
        trackId,
        agentId: ownerAgentId,
        title: epic.title,
      });
      expect(await storage.listWorktrees(projectId)).toMatchObject([{ trackId, path, branch }]);
      const project = await storage.getProject(projectId);
      expect(await resolveAgentWorkingFolder(storage, project, agents[0].trackId)).toBe(path);
      expect(git(path, 'branch', '--show-current')).toBe(branch);
      expect(git(path, 'rev-parse', 'HEAD')).toBe(sha);
    }

    async function refuseDirty(instance: TestInstance, kind: 'attach' | 'detach') {
      const { storage } = instance;
      const before = await storage.listWorktrees(projectId);
      const record = await storage.getTrack(trackId);
      const binding = await home.storage.getRemoteProjectBinding(projectId);
      const dirty = join(path, 'work.txt');
      writeFileSync(dirty, kind);
      const failed = await handoff(kind, 'failed');
      expect(failed.steps.find((step) => step.state === 'failed')).toMatchObject({
        id: 'preflight',
        error: {
          code: 'TRACKS_DIRTY',
          message: expect.stringContaining('Topic: uncommitted files'),
        },
      });
      expect(await storage.listWorktrees(projectId)).toEqual(before);
      expect(await storage.getTrack(trackId)).toEqual(record);
      expect(await home.storage.getRemoteProjectBinding(projectId)).toEqual(binding);
      expect(readFileSync(dirty, 'utf8')).toBe(kind);
      await runner.cancel(failed.id);
      git(path, 'restore', 'work.txt');
    }

    // The fixture uses identical paths on both sides. At the Git sync boundary, park the
    // sender's repository and give the receiver a separate copy at the same absolute path.
    async function transfer(kind: 'attach' | 'detach', sender: string) {
      const ensure = files.ensureFolder.bind(files);
      const sync = jest.spyOn(files, 'ensureFolder').mockImplementation(async (request) => {
        if (request.kind === 'git' && !existsSync(sender)) {
          expect(existsSync(path)).toBe(false);
          renameSync(root, sender);
          cpSync(sender, root, {
            recursive: true,
            filter: (source) => source !== join(sender, '.git', 'worktrees'),
          });
        }
        return ensure(request);
      });
      try {
        await handoff(kind);
      } finally {
        sync.mockRestore();
      }
      expect(git(sender, 'worktree', 'list', '--porcelain')).not.toContain(path);
      expect(files.folders.get('git:' + projectId)).toMatchObject({
        type: kind === 'attach' ? 'receiveonly' : 'sendonly',
        paused: kind === 'detach',
      });
    }

    const first = commit(path, 'home');
    writeFileSync(join(path, 'work.txt'), 'staged only');
    git(path, 'add', 'work.txt');
    writeFileSync(join(path, 'work.txt'), 'edited again');
    renameSync(path, join(rootDir, 'moved'));
    const missing = await handoff('attach', 'failed');
    expect(missing.steps.find((step) => step.state === 'failed')).toMatchObject({
      id: 'preflight',
      error: {
        code: 'TRACKS_DIRTY',
        message: expect.stringMatching(/missing checkout.*work\.txt/),
      },
    });
    const cancelled = await runner.cancel(missing.id);
    const saved = readdirSync(dirname(path)).find((name) => name.endsWith('.staged'));
    expect(saved).toBeDefined();
    const stagedPath = join(dirname(path), saved!);
    expect(cancelled.details.trackWarnings).toEqual([expect.stringContaining(stagedPath)]);
    expect(readFileSync(join(stagedPath, 'work.txt'), 'utf8')).toBe('staged only');
    await checkTrack(home, first);
    git(path, '-c', 'protocol.file.allow=always', 'submodule', 'add', root, 'lib');
    git(path, 'commit', '-m', 'pin library');
    const sub = join(path, 'lib');
    const admin = git(sub, 'rev-parse', '--absolute-git-dir');
    writeFileSync(join(sub, 'part'), 'staged only');
    git(sub, 'add', 'part');
    writeFileSync(join(sub, 'part'), 'edited again');
    const moved = join(rootDir, 'moved-module');
    renameSync(path, moved);
    const blocked = await handoff('attach', 'failed');
    const stoppedConnect = await runner.cancel(blocked.id);
    expect(stoppedConnect.details.trackWarnings).toEqual([expect.stringContaining('lib/part')]);
    expect(stoppedConnect.details.trackWarnings).toEqual([expect.not.stringContaining('Restore')]);
    expect(git(root, 'worktree', 'list', '--porcelain')).toContain(path);
    expect(git(root, '--git-dir=' + admin, '--work-tree=.', 'show', ':part')).toBe('staged only');
    renameSync(moved, path);
    git(sub, 'reset', '--hard', 'HEAD');
    git(path, 'submodule', 'deinit', '-f', 'lib');
    git(path, '-c', 'submodule.recurse=true', 'reset', '--hard', first);

    await refuseDirty(home, 'attach');
    await transfer('attach', join(rootDir, 'first-home'));
    expect(await home.storage.listWorktrees(projectId)).toEqual([]);
    await checkTrack(host, first);
    const second = commit(path, 'host');
    await refuseDirty(host, 'detach');

    // Fail at the file sync boundary after release and before the host copy is removed.
    const interrupted = jest
      .spyOn(files, 'ensureFolder')
      .mockRejectedValueOnce(new Error('sync interrupted'));
    const stopped = await handoff('detach', 'failed');
    interrupted.mockRestore();
    expect(stopped.steps.find((step) => step.state === 'failed')?.id).toBe('file_sync_final');
    expect(await host.storage.listWorktrees(projectId)).toEqual([]);
    expect(existsSync(path)).toBe(false);
    expect(await runner.cancel(stopped.id)).toMatchObject({ state: 'cancelled' });
    await checkTrack(host, second);

    await transfer('detach', join(rootDir, 'first-vm'));
    await checkTrack(home, second);
    expect(await home.storage.getRemoteProjectBinding(projectId)).toBeNull();
    // Closing admission makes an accidental VM permit request fail even if Git is idle.
    const coordinator = home.app.get(GitCoordinatorService);
    await coordinator.close(projectId);
    const third = commit(path, 'back home');
    const merged = await home.app.inject({
      method: 'POST',
      url: '/api/tracks/' + trackId + '/merge',
      payload: { projectId, expectedHead: third },
    });
    expect(merged.json()).toMatchObject({ outcome: 'merged', newSha: third });
    expect(git(root, 'rev-parse', 'main')).toBe(third);
    expect(readFileSync(join(root, 'work.txt'), 'utf8')).toBe('back home');
    await coordinator.reopen(projectId);

    // Mirror track rows but take the VM's later Git commit and checkouts offline with it.
    const mirror = join(rootDir, 'mirror');
    await transfer('attach', mirror);
    const extra = await createTrack(host, 'Host only');
    const vmHead = commit(path, 'not synced');
    await home.app.get(RemoteLiveSyncService).pullNow(projectId);
    expect(await home.storage.getTrack(extra.id)).toMatchObject({ status: 'active' });
    await host.close();
    expect(await health.refresh(remote.id)).toMatchObject({ online: false });
    renameSync(root, join(rootDir, 'offline-repo'));
    renameSync(dirname(path), join(rootDir, 'offline-checkouts'));
    renameSync(mirror, root);
    expect(vmHead).not.toBe(third);
    expect(git(root, 'rev-parse', branch)).toBe(third);
    expect(existsSync(path)).toBe(false);
    const forced = await handoff('detach', 'done', true);
    await checkTrack(home, third);
    expect(await home.storage.getTrack(extra.id)).toMatchObject({ status: 'failed' });
    expect(forced.details.forcedLoss).toMatchObject({
      incompleteTracks: [{ name: extra.name, reason: 'incomplete after a forced Disconnect' }],
    });
  } finally {
    await pair.close();
  }
}, 60_000);
