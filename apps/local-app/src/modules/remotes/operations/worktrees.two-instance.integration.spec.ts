// Real authenticated host transport and both app graphs prove lane handoff admission.
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import {
  existsSync,
  readdirSync,
  readFileSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import {
  startTwoInstances,
  waitForValue,
  type TwoInstances,
} from '../../../common/test/two-instance.fixture';
import {
  seedRemoteProject,
  type SeededRemoteProject,
} from '../../../common/test/remote-project.fixture';
import { FileSyncService } from '../../file-sync/file-sync.service';
import { FakeFileSyncService } from '../../file-sync/testing/fake-file-sync.service';
import {
  WORKTREE_ON_VM,
  WorktreeAdmissionService,
} from '../../worktrees/worktree-admission.service';
import { WorktreesService } from '../../worktrees/worktrees.service';
import { TracksService } from '../../tracks/tracks.service';
import { TeamsStore } from '../../teams/storage/teams.store';
import { ensureProvider, replicaSeeder } from '../replica/__fixtures__/replica-seed';
import { ProjectSessionsStopper } from '../services/project-sessions-stopper.service';
import { ProjectGitMutex } from '../../worktrees/project-git-mutex';
import type { Remote, RemoteOperation, Track } from '../../storage/models/domain.models';
import { ProjectFreezeService } from '../host/project-freeze.service';
import { RemoteFileSyncService } from '../sync/remote-file-sync.service';
import { RemoteBindingsService } from '../services/remote-bindings.service';
import { RemoteHealthService } from '../services/remote-health.service';
import { RemoteHostClient } from './remote-host.client';
import { RemoteWorktreeGuard, UNKNOWN_VM_LANES_WARNING } from './remote-worktree-guard';
import { AttachOperation } from './attach.operation';
import { DetachOperation } from './detach.operation';
import { CreateVmOperation } from './create-vm.operation';
import { ResetVmOperation } from './reset-vm.operation';
import { RemoteSharedVmService } from '../services/remote-shared-vm.service';
import { FileSyncHandoff } from './file-sync-handoff';
import { VmProvidersService } from '../../vm-providers/vm-providers.service';
import { ProviderAuthWritebackService } from '../../provider-auth/provider-auth-writeback.service';
import { WorktreeGitRunner } from '../../worktrees/worktree-git-runner';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import { ChildProcessExecutor } from '../../terminal/services/process-executor/child-process-executor';
import { RemoteOperationRunner } from './remote-operation.runner';
import { RemoteOperationsService } from './remote-operations.service';
import type { RemoteOperationStepDefinition } from './remote-operation.types';

jest.mock('node:os', () => {
  const os = jest.requireActual('node:os');
  const fs = jest.requireActual('node:fs');
  const path = jest.requireActual('node:path');
  const bootstrapHome = fs.mkdtempSync(path.join(os.tmpdir(), 'devchain-worktree-import-home-'));
  return {
    ...os,
    __testBootstrapHome: bootstrapHome,
    homedir: () =>
      process.env.HOME?.includes('/devchain-two-instance-') ? process.env.HOME : bootstrapHome,
  };
});

describe('worktree host admission and handoffs between two instances', () => {
  let pair: TwoInstances;
  let seed: SeededRemoteProject;
  let remote: Remote;
  let online = true;

  beforeAll(async () => {
    pair = await startTwoInstances({
      claimedHost: { key: `dck_${'w'.repeat(43)}` },
      // Both apps share the claimed-host environment in this process.
      configureModule: (builder, side) =>
        builder.overrideProvider(WORKTREE_ON_VM).useValue(() => side === 'host'),
      syncIntervalMs: 600_000,
    });
    seed = seedRemoteProject(pair.host.sqlite);
    pair.host.sqlite
      .prepare("UPDATE sessions SET status = 'running', ended_at = NULL WHERE id = ?")
      .run(seed.sessionId);
    remote = await pair.registerRemote('worktree-host');
    await pair.bindProject(seed.projectId, remote.id);
    jest
      .spyOn(pair.home.app.get(RemoteHealthService), 'getState')
      .mockImplementation(() => ({ online, versionMatches: true, apiKeyRejected: false }) as never);
  }, 60_000);

  afterAll(async () => {
    jest.restoreAllMocks();
    await pair?.close();
    const { __testBootstrapHome } = jest.requireMock('node:os');
    rmSync(__testBootstrapHome, { recursive: true, force: true });
  }, 30_000);

  async function laneTool(operation: string, args: Record<string, unknown> = {}) {
    const response = await pair.host.app.inject({
      method: 'POST',
      url: '/mcp/rpc',
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: `devchain_worktrees_${operation}`,
          arguments: { sessionId: seed.sessionId, ...args },
        },
      },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{
      error?: { message: string; data: { code: string } };
      result?: { content: Array<{ text: string }> };
    }>();
    if (body.error)
      throw Object.assign(new Error(body.error.message), {
        code: body.error.data.code,
        details: body.error.data,
      });
    return JSON.parse(body.result!.content[0].text) as unknown;
  }

  async function lane() {
    return pair.host.storage.createWorktree({
      projectId: seed.projectId,
      name: 'storage',
      path: join(homedir(), '.devchain/worktrees', seed.projectId, 'storage'),
      branch: 'devchain/storage-123456',
      baseBranch: 'main',
      baseSha: 'a'.repeat(40),
      createdByType: 'agent',
      createdByAgentId: seed.leadAgentId,
    });
  }

  async function run(
    step: RemoteOperationStepDefinition,
    details: Record<string, unknown>,
    projectId = seed.projectId,
  ) {
    const operation = {
      id: 'test-operation',
      remoteId: remote.id,
      projectId,
      details,
      steps: [],
    } as unknown as RemoteOperation;
    await step.run({
      operation,
      details,
      progress: async (patch) => {
        Object.assign(details, patch);
      },
    });
  }

  // The real admission route, MCP create and composed steps catch the cross-process race.
  async function forcedHandoffRace() {
    // The fake Proxmox VM has no installed owner helper/claim registry. Keep this
    // composed test focused on lane admission; real fencing has separate coverage.
    const sharedVm = pair.home.app.get(RemoteSharedVmService);
    const occupancy = jest
      .spyOn(sharedVm, 'assertAllowed')
      .mockResolvedValue({ unavailable: false, instances: [] });
    const fence = jest
      .spyOn(sharedVm, 'fencedDestroy')
      .mockImplementation(async ({ destroy }) => destroy());
    const gitRunner = new WorktreeGitRunner(new ChildProcessExecutor());
    const nativeGit = jest
      .spyOn(pair.host.app.get(WorktreeGitRunner), 'run')
      .mockImplementation(gitRunner.run.bind(gitRunner));
    const root = join(pair.rootDir, 'forced-handoff-root');
    mkdirSync(root);
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
    git('init', '-b', 'main');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.test');
    git('config', 'commit.gpgsign', 'false');
    git('config', 'core.hooksPath', join(pair.rootDir, 'empty-hooks'));
    writeFileSync(join(root, 'file.txt'), 'base\n');
    git('add', '.');
    git('commit', '-m', 'base');
    pair.host.sqlite
      .prepare('UPDATE projects SET root_path = ? WHERE id = ?')
      .run(root, seed.projectId);
    const files = pair.host.app.get(FileSyncService) as unknown as FakeFileSyncService;
    await files.ensureFolder({
      projectId: seed.projectId,
      kind: 'git',
      type: 'sendonly',
      peerDeviceId: 'home',
      ignores: ['/worktrees'],
    });
    const health = jest
      .spyOn(pair.home.app.get(RemoteHealthService), 'refresh')
      .mockResolvedValue({ online: true, versionMatches: true, apiKeyRejected: false } as never);
    const detach = pair.home.app.get(DetachOperation);
    const client = pair.home.app.get(RemoteHostClient);
    const makeRun = async (details: Record<string, unknown>, projectId: string | null) => {
      const operation = await pair.home.storage.createRemoteOperation({
        kind: projectId ? 'detach' : 'reset_vm',
        remoteId: remote.id,
        projectId,
        details,
        steps: [],
      });
      operation.details = details;
      const progress = jest.fn(
        async (patch: Record<string, unknown>, _options?: { durable?: boolean }) => {
          Object.assign(details, patch);
          await pair.home.storage.updateRemoteOperation(operation.id, { details: { ...details } });
        },
      );
      return { operation, details, progress };
    };
    const preflight = detach.steps.find((step) => step.id === 'preflight')!;
    const flip = detach.steps.find((step) => step.id === 'file_sync_flip')!;
    const flipEffect = jest
      .spyOn(pair.home.app.get(FileSyncHandoff), 'flipToHome')
      .mockImplementation(async () => {
        await expect(laneTool('create', { name: 'race' })).rejects.toMatchObject({
          code: 'LANES_FROZEN',
        });
        throw new Error('handoff unavailable');
      });
    const admissionFailure = jest
      .spyOn(client, 'setLaneAdmission')
      .mockRejectedValueOnce(new Error('admission route failed'));
    const disconnect = await makeRun({ force: true }, seed.projectId);
    await expect(preflight.run(disconnect)).rejects.toMatchObject({ code: 'LANES_UNKNOWN' });
    expect(disconnect.details.laneWarning).not.toBe(UNKNOWN_VM_LANES_WARNING);
    expect(flipEffect).not.toHaveBeenCalled();
    admissionFailure.mockRestore();
    await preflight.run(disconnect);
    expect(disconnect.progress).toHaveBeenCalledWith({ lanesFrozen: true }, { durable: true });
    await expect(laneTool('create', { name: 'race' })).rejects.toMatchObject({
      code: 'LANES_FROZEN',
    });
    await expect(flip.run(disconnect)).rejects.toThrow('handoff unavailable');
    const pending = (await laneTool('create', { name: 'race' })) as { path: string };
    writeFileSync(join(pending.path, 'uncommitted.txt'), 'work in flight\n');
    await expect(flip.run(disconnect)).rejects.toMatchObject({ code: 'LANES_EXIST' });
    expect(flipEffect).toHaveBeenCalledTimes(1);
    rmSync(join(pending.path, 'uncommitted.txt'));
    await laneTool('remove', { name: 'race' });
    await preflight.run(disconnect);
    await detach.rollback(disconnect.operation);
    const afterCancel = await laneTool('create', { name: 'after-cancel' });
    expect(afterCancel).toMatchObject({ name: 'after-cancel' });
    await laneTool('remove', { name: 'after-cancel' });
    flipEffect.mockImplementation(async () => {
      await expect(laneTool('create', { name: 'race' })).rejects.toMatchObject({
        code: 'LANES_FROZEN',
      });
    });
    await pair.home.storage.updateRemoteOperation(disconnect.operation.id, { state: 'cancelled' });
    const runner = pair.home.app.get(RemoteOperationRunner);
    const setAdmission = client.setLaneAdmission.bind(client);
    let failThaw = true;
    const admissionCalls: boolean[] = [];
    const finalThaw = jest
      .spyOn(client, 'setLaneAdmission')
      .mockImplementation(async (remoteId, projectId, frozen) => {
        admissionCalls.push(frozen);
        if (!frozen && failThaw) {
          failThaw = false;
          throw new Error('one failed thaw request');
        }
        await setAdmission(remoteId, projectId, frozen);
      });
    const started = await runner.start({
      kind: 'detach',
      remoteId: remote.id,
      projectId: seed.projectId,
      details: { force: true },
    });
    await runner.whenIdle(started.id);
    const failed = await pair.home.storage.getRemoteOperation(started.id);
    expect(failed.state).toBe('failed');
    expect(failed.details.lanesFrozen).toBe(true);
    expect(failed.steps.find((step) => step.id === 'thaw_lanes')).toMatchObject({
      state: 'failed',
      error: { message: 'one failed thaw request' },
    });
    expect(admissionCalls.filter((frozen) => !frozen)).toHaveLength(1);
    await expect(laneTool('create', { name: 'after-complete' })).rejects.toMatchObject({
      code: 'LANES_FROZEN',
    });
    const frozenCalls = admissionCalls.filter(Boolean).length;
    await runner.retry(started.id);
    await runner.whenIdle(started.id);
    const completed = await pair.home.storage.getRemoteOperation(started.id);
    expect(completed).toMatchObject({
      state: 'done',
      details: { lanesFrozen: false, laneThawWarning: null },
    });
    expect(admissionCalls.filter(Boolean)).toHaveLength(frozenCalls);
    expect(admissionCalls.filter((frozen) => !frozen)).toHaveLength(2);
    const afterComplete = await laneTool('create', { name: 'after-complete' });
    expect(afterComplete).toMatchObject({ name: 'after-complete' });
    await laneTool('remove', { name: 'after-complete' });
    await pair.bindProject(seed.projectId, remote.id);
    finalThaw.mockImplementation(async (remoteId, projectId, frozen) => {
      if (!frozen) throw new Error('VM unreachable during thaw');
      await setAdmission(remoteId, projectId, frozen);
    });
    health.mockResolvedValue({
      online: false,
      versionMatches: true,
      apiKeyRejected: false,
    } as never);
    const offline = await runner.start({
      kind: 'detach',
      remoteId: remote.id,
      projectId: seed.projectId,
      details: { force: true },
    });
    await runner.whenIdle(offline.id);
    const unknown = await pair.home.storage.getRemoteOperation(offline.id);
    expect(unknown).toMatchObject({
      state: 'done',
      details: {
        lanesFrozen: true,
        laneThawWarning: 'Lane admission on the VM may stay closed. Connect clears it.',
      },
    });
    await expect(laneTool('create', { name: 'after-connect' })).rejects.toMatchObject({
      code: 'LANES_FROZEN',
    });
    finalThaw.mockRestore();
    health.mockResolvedValue({
      online: true,
      versionMatches: true,
      apiKeyRejected: false,
    } as never);
    const connectThaw = pair.home.app
      .get(AttachOperation)
      .steps.find((step) => step.id === 'thaw_lanes')!;
    await connectThaw.run({ operation: offline, details: {}, progress: async () => undefined });
    const afterConnect = await laneTool('create', { name: 'after-connect' });
    expect(afterConnect).toMatchObject({ name: 'after-connect' });
    await laneTool('remove', { name: 'after-connect' });
    await pair.bindProject(seed.projectId, remote.id);

    pair.home.sqlite.prepare("UPDATE remotes SET kind = 'proxmox' WHERE id = ?").run(remote.id);
    const getRemote = jest.spyOn(pair.home.storage, 'getRemote').mockResolvedValue({
      ...remote,
      kind: 'proxmox',
      vmProviderConnectionId: 'connection',
      vmIdentity: 'old',
    });
    const pull = jest
      .spyOn(pair.home.app.get(ProviderAuthWritebackService), 'pullFamiliesNow')
      .mockResolvedValue({ pulled: true, families: [] });
    const destroyVm = jest.fn(async (): Promise<void> => {
      await expect(laneTool('create', { name: 'race' })).rejects.toMatchObject({
        code: 'LANES_FROZEN',
      });
      expect(await pair.host.storage.listWorktrees(seed.projectId)).toEqual([]);
      throw new Error('destroy unavailable');
    });
    const provider = jest
      .spyOn(pair.home.app.get(VmProvidersService), 'forConnection')
      .mockResolvedValue({ assertOwnedVmIdentity: async () => 123, destroyVm } as never);
    const reset = pair.home.app.get(ResetVmOperation);
    const resetRun = await makeRun(
      {
        projectIds: [seed.projectId],
        force: true,
        connectionId: 'connection',
        oldIdentity: 'old',
        spec: { memory: 4096 },
      },
      null,
    );
    const steps = reset.stepsFor(resetRun.details);
    await steps[0].run(resetRun);
    await expect(laneTool('create', { name: 'race' })).rejects.toMatchObject({
      code: 'LANES_FROZEN',
    });
    await reset.rollback(resetRun.operation);
    const resetCancelled = await laneTool('create', { name: 'reset-cancelled' });
    expect(resetCancelled).toMatchObject({ name: 'reset-cancelled' });
    await laneTool('remove', { name: 'reset-cancelled' });
    for (const step of steps) {
      if (step.skip?.(resetRun.details)) continue;
      if (step.id === 'destroy') {
        await expect(step.run(resetRun)).rejects.toThrow('destroy unavailable');
        break;
      }
      await step.run(resetRun);
      if (step.id === `detach:${seed.projectId}:preflight`) {
        await expect(laneTool('create', { name: 'race' })).rejects.toMatchObject({
          code: 'LANES_FROZEN',
        });
        expect(resetRun.progress.mock.calls).toEqual(
          expect.arrayContaining([
            [expect.objectContaining({ detachDetails: expect.any(Object) }), { durable: true }],
          ]),
        );
      }
    }
    const afterFailure = (await laneTool('create', { name: 'race' })) as { path: string };
    writeFileSync(join(afterFailure.path, 'uncommitted.txt'), 'work after failure\n');
    const destroy = steps.find((step) => step.id === 'destroy')!;
    await expect(destroy.run(resetRun)).rejects.toMatchObject({ code: 'LANES_EXIST' });
    expect(destroyVm).toHaveBeenCalledTimes(1);
    rmSync(join(afterFailure.path, 'uncommitted.txt'));
    await laneTool('remove', { name: 'race' });
    destroyVm.mockImplementation(async () => {
      await expect(laneTool('create', { name: 'race' })).rejects.toMatchObject({
        code: 'LANES_FROZEN',
      });
      expect(await pair.host.storage.listWorktrees(seed.projectId)).toEqual([]);
      // Destroying a real VM removes this in-memory admission state with its process.
      await pair.host.app.get(WorktreeAdmissionService).setFrozen(seed.projectId, false);
    });
    await destroy.run(resetRun);
    expect(resetRun.details.lanesFrozen).toEqual([]);
    expect(resetRun.details.detachDetails).toMatchObject({
      [seed.projectId]: { lanesFrozen: false },
    });
    expect(destroyVm).toHaveBeenCalledTimes(2);
    await pair.home.storage.updateRemoteOperation(resetRun.operation.id, { state: 'done' });
    occupancy.mockRestore();
    fence.mockRestore();
    pair.home.sqlite
      .prepare(
        "UPDATE remotes SET kind = 'address', base_url = ?, tls_certificate = ? WHERE id = ?",
      )
      .run(remote.baseUrl, remote.tlsCertificate, remote.id);
    await pair.bindProject(seed.projectId, remote.id);
    await files.removeFolder(`git:${seed.projectId}`);
    for (const mock of [health, flipEffect, getRemote, pull, provider, nativeGit])
      mock.mockRestore();
  }

  it('authenticates lane routes and lists tracked lanes, including missing paths', async () => {
    const row = await lane();
    const client = pair.home.app.get(RemoteHostClient);
    const denied = await pair.host.app.inject({
      method: 'GET',
      url: `/api/host/projects/${seed.projectId}/worktrees`,
      remoteAddress: '192.0.2.10',
    });
    expect(denied.statusCode).toBe(401);
    await expect(client.listWorktrees(remote.id, seed.projectId)).resolves.toEqual({
      lanes: [
        {
          name: row.name,
          path: row.path,
          branch: row.branch,
          dirty: false,
          trackId: null,
          inspection: null,
        },
      ],
    });
    const guard = pair.home.app.get(RemoteWorktreeGuard);
    await expect(guard.assertRemoteEmpty(remote.id, seed.projectId)).rejects.toMatchObject({
      code: 'LANES_EXIST',
      details: { names: ['storage'] },
    });
    await pair.host.storage.deleteWorktree(row.id);
    const unavailable = await pair.host.storage.createWorktree({
      ...row,
      id: undefined,
      name: 'old',
      path: '/unmanaged-lane',
    });
    await expect(client.listWorktrees(remote.id, seed.projectId)).resolves.toMatchObject({
      lanes: [{ name: 'old', dirty: true }],
    });
    await expect(guard.assertRemoteEmpty(remote.id, seed.projectId)).rejects.toMatchObject({
      code: 'LANES_EXIST',
    });
    await pair.host.storage.deleteWorktree(unavailable.id);
    await expect(guard.assertRemoteEmpty(remote.id, seed.projectId)).resolves.toBeUndefined();
  });

  async function withTrack(
    side: 'home' | 'host',
    check: (fixture: {
      projectId: string;
      track: Track;
      path: string;
      git: (...args: string[]) => string;
      home: FakeFileSyncService;
    }) => Promise<void>,
  ) {
    const client = pair.home.app.get(RemoteHostClient);
    const root = join(pair.rootDir, 'track-handoff-' + randomUUID());
    mkdirSync(root);
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    git('init', '-b', 'main');
    git('config', 'core.hooksPath', join(pair.rootDir, 'empty-hooks'));
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.test',
      'commit',
      '--no-gpg-sign',
      '--allow-empty',
      '-m',
      'base',
    );
    git('branch', 'devchain/topic');
    const { id: projectId } = await pair[side].storage.createProject({
      name: 'Handoff ' + randomUUID(),
      rootPath: root,
      description: null,
      isTemplate: false,
    });
    const files = pair.host.app.get(FileSyncService) as unknown as FakeFileSyncService;
    files.codeRoots.set(projectId, root);
    if (side === 'host')
      await files.ensureFolder({
        projectId,
        kind: 'git',
        type: 'sendonly',
        peerDeviceId: 'home',
        ignores: ['/worktrees'],
      });
    const track = await pair[side].storage.createTrack({
      projectId,
      slug: 'topic',
      name: 'Topic',
      branch: 'devchain/topic',
      baseBranch: 'main',
      baseSha: git('rev-parse', 'HEAD'),
      status: 'active',
    });
    const executor = jest.mocked(pair.host.app.get(ProcessExecutor).run);
    const fallback = executor.getMockImplementation()!;
    const child = new ChildProcessExecutor();
    const local = jest.mocked(pair.home.app.get(ProcessExecutor).run);
    const other = local.getMockImplementation()!;
    executor.mockImplementation((request) =>
      request.argv[0] === 'git' ? child.run(request) : fallback(request),
    );
    local.mockImplementation((request) =>
      request.argv[0] === 'git' ? child.run(request) : other(request),
    );
    try {
      const result =
        side === 'host'
          ? await client.materializeTrackCheckouts(remote.id, projectId)
          : await pair.home.app.get(WorktreesService).materializeTrackCheckouts(projectId);
      expect(result).toMatchObject({
        built: [{ trackId: track.id, branch: track.branch }],
        warnings: [],
      });
      const home = pair.home.app.get(FileSyncService) as unknown as FakeFileSyncService;
      home.codeRoots.set(projectId, root);
      if (side === 'home') home.gitProjects.add(projectId);
      await check({ projectId, track, path: result.built[0].path, git, home });
    } finally {
      local.mockImplementation(other);
      executor.mockImplementation(fallback);
      await pair.home.app.get(RemoteBindingsService).delete(projectId);
    }
  }

  async function shareGit(home: FakeFileSyncService, projectId: string) {
    await home.ensureFolder({
      projectId,
      kind: 'git',
      type: 'receiveonly',
      peerDeviceId: 'vm',
      ignores: ['/worktrees'],
    });
  }

  function released(path: string) {
    return readdirSync(dirname(path)).filter((name) => name.includes('.released-'));
  }

  async function connect(projectId: string) {
    const runner = pair.home.app.get(RemoteOperationRunner);
    const { id } = await runner.start({
      kind: 'attach',
      remoteId: remote.id,
      projectId,
      details: {},
    });
    await runner.whenIdle(id);
    return pair.home.storage.getRemoteOperation(id);
  }

  it('refuses unsafe local tracks before binding and preserves work written as sessions stop', async () => {
    await withTrack('home', async ({ projectId, path, home }) => {
      const file = join(path, 'work');
      const attach = pair.home.app.get(AttachOperation);
      const preflight = attach.steps[0];
      const gitDir = join(home.codeRoots.get(projectId)!, '.git');
      renameSync(gitDir, gitDir + '.bak');
      home.gitProjects.delete(projectId);
      await expect(run(preflight, {}, projectId)).rejects.toMatchObject({
        code: 'TRACKS_NEED_GIT_SYNC',
      });
      renameSync(gitDir + '.bak', gitDir);
      home.gitProjects.add(projectId);
      writeFileSync(file, 'early');
      await expect(run(preflight, {}, projectId)).rejects.toMatchObject({
        code: 'TRACKS_DIRTY',
        message: expect.stringContaining('Topic: uncommitted files'),
      });
      expect(await pair.home.storage.getRemoteProjectBinding(projectId)).toBeNull();
      rmSync(file);
      const stopper = pair.home.app.get(ProjectSessionsStopper);
      const stop = stopper.stop.bind(stopper);
      const race = jest.spyOn(stopper, 'stop').mockImplementationOnce(async (id) => {
        const result = await stop(id);
        writeFileSync(file, 'late');
        return result;
      });
      const failed = await connect(projectId);
      race.mockRestore();
      expect(failed.steps.find((step) => step.state === 'failed')).toMatchObject({
        id: 'release_tracks',
        error: { code: 'TRACKS_DIRTY' },
      });
      await pair.home.app.get(RemoteOperationRunner).cancel(failed.id);
      expect(existsSync(file)).toBe(true);
      expect(await pair.home.storage.getRemoteProjectBinding(projectId)).toBeNull();
    });
  }, 30000);

  it('keeps a locked checkout and its staged and working versions on Connect cancellation', async () => {
    await withTrack('home', async ({ projectId, path, git }) => {
      const stopper = pair.home.app.get(ProjectSessionsStopper);
      const stop = stopper.stop.bind(stopper);
      const lock = jest.spyOn(stopper, 'stop').mockImplementationOnce(async (id) => {
        const result = await stop(id);
        git('worktree', 'lock', path);
        return result;
      });
      const failed = await connect(projectId);
      lock.mockRestore();
      expect(failed.steps.find((s) => s.state === 'failed')).toMatchObject({
        id: 'release_tracks',
        error: { code: 'TRACKS_DIRTY', message: expect.stringContaining('Topic: locked checkout') },
      });
      writeFileSync(join(path, 'work'), 'staged');
      git('-C', path, 'add', 'work');
      writeFileSync(join(path, 'work'), 'edited');
      await pair.home.app.get(RemoteOperationRunner).cancel(failed.id);
      expect(readFileSync(join(path, 'work'), 'utf8')).toBe('edited');
      expect(git('-C', path, 'show', ':work')).toBe('staged');
      expect(git('worktree', 'list', '--porcelain')).toContain('locked');
    });
  }, 30000);

  it.each(['home', 'host'] as const)(
    'on %s Cancel rebuilds the released track and preserves a late edit in the second',
    async (side) => {
      await withTrack(side, async ({ projectId, path, track, git, home }) => {
        git('branch', 'devchain/zz');
        await pair[side].storage.createTrack({
          projectId,
          slug: 'zz',
          name: 'Second',
          branch: 'devchain/zz',
          baseBranch: 'main',
          baseSha: track.baseSha,
          status: 'active',
        });
        const built = await pair[side].app
          .get(WorktreesService)
          .materializeTrackCheckouts(projectId);
        const other = built.built[0].path;
        if (side === 'host') {
          expect(await pair.home.storage.listTracks(projectId)).toEqual([]);
          await shareGit(home, projectId);
          await pair.bindProject(projectId, remote.id);
        }
        const runner = pair.home.app.get(RemoteOperationRunner);
        const commands = pair[side].app.get(WorktreeGitRunner);
        const execute = commands.run.bind(commands);
        const race = jest.spyOn(commands, 'run').mockImplementation(async (root, args, options) => {
          const result = await execute(root, args, options);
          if (
            args[0] === 'worktree' &&
            args[1] === 'remove' &&
            args.at(-1) === path &&
            !existsSync(path)
          ) {
            writeFileSync(join(other, 'work'), 'staged');
            git('-C', other, 'add', 'work');
            writeFileSync(join(other, 'work'), 'edited');
          }
          return result;
        });
        const { id } = await runner.start({
          kind: side === 'home' ? 'attach' : 'detach',
          remoteId: remote.id,
          projectId,
          details: {},
        });
        await runner.whenIdle(id);
        race.mockRestore();
        const failed = await pair.home.storage.getRemoteOperation(id);
        const step = failed.steps.find((s) => s.state === 'failed');
        expect(step).toMatchObject({
          id: 'release_tracks',
          error: { code: 'TRACKS_DIRTY', message: expect.stringContaining('Second') },
        });
        expect(step?.error?.message).toContain(other);
        expect(existsSync(path)).toBe(false);
        const cancelled = await runner.cancel(id);
        expect(cancelled.state).toBe('cancelled');
        expect(cancelled.details.trackWarnings).toBeUndefined();
        expect(git('-C', path, 'branch', '--show-current')).toBe(track.branch);
        expect(git('-C', path, 'rev-parse', 'HEAD')).toBe(track.baseSha);
        expect(git('-C', other, 'show', ':work')).toBe('staged');
        expect(readFileSync(join(other, 'work'), 'utf8')).toBe('edited');
        expect(released(path)).toEqual([]);
      });
    },
    30000,
  );

  it.each([false, true])(
    'recovers the VM before Disconnect preflight and warns if the call fails (failure=%s)',
    async (fail) => {
      await withTrack('host', async ({ projectId, path, git, track }) => {
        const client = pair.home.app.get(RemoteHostClient);
        await pair.bindProject(projectId, remote.id);
        await client.releaseTrackCheckouts(remote.id, projectId);
        await client.freeze(remote.id, projectId);
        await client.setLaneAdmission(remote.id, projectId, true);
        const build = jest.spyOn(client, 'materializeTrackCheckouts');
        if (fail) build.mockRejectedValueOnce(new Error('unavailable'));
        const result = await pair.home.app.get(DetachOperation).rollback({
          id: randomUUID(),
          remoteId: remote.id,
          projectId,
          steps: [],
          details: {},
        } as unknown as RemoteOperation);
        build.mockRestore();
        if (fail)
          expect(result.trackWarnings).toEqual([expect.stringContaining('Restore in Chat')]);
        else expect(git('-C', path, 'branch', '--show-current')).toBe(track.branch);
      });
    },
    30000,
  );

  it('rebuilds the home checkout after cancelling a Connect stopped after freeze', async () => {
    await withTrack('home', async ({ projectId, track, path, git, home }) => {
      await home.ensureFolder({
        projectId,
        kind: 'git',
        type: 'sendonly',
        paused: true,
        peerDeviceId: 'vm',
        ignores: ['/worktrees'],
      });
      const push = jest
        .spyOn(pair.home.app.get(RemoteHostClient), 'importProject')
        .mockRejectedValueOnce(new Error('interrupted'));
      const failed = await connect(projectId);
      push.mockRestore();
      expect(failed.steps.find((step) => step.state === 'failed')?.id).toBe('push_replica');
      expect(failed.details.tracksReleased).toBe(true);
      expect(existsSync(path)).toBe(false);
      await pair.home.app.get(RemoteOperationRunner).cancel(failed.id);
      expect(await pair.home.storage.getRemoteProjectBinding(projectId)).toBeNull();
      expect(git('-C', path, 'branch', '--show-current')).toBe(track.branch);
      expect(await pair.home.storage.listWorktrees(projectId)).toMatchObject([
        { trackId: track.id },
      ]);
    });
  }, 30000);

  it.each([false, true])(
    'connects after VM lane admission was closed and supports Restore on a build warning (failure=%s)',
    async (failBuild) => {
      await withTrack('home', async ({ projectId, track, path, git }) => {
        const { sqlite, storage } = pair.home;
        const { seedProfile, seedEpic } = replicaSeeder(sqlite);
        const profile = randomUUID();
        seedProfile(profile, projectId, ensureProvider(sqlite, randomUUID(), 'claude', null));
        const agent = await storage.createAgent({
          projectId,
          trackId: track.id,
          profileId: profile,
          providerConfigId: profile + '-config',
          name: 'Lead',
        });
        await storage.updateTrack(track.id, { ownerAgentId: agent.id });
        const team = await pair.home.app.get(TeamsStore).createTeam({
          projectId,
          trackId: track.id,
          teamLeadAgentId: agent.id,
          memberAgentIds: [agent.id],
          name: 'Builders',
        });
        const [status] = (await storage.listStatuses(projectId)).items;
        const epicId = randomUUID();
        seedEpic(epicId, projectId, {
          track_id: track.id,
          agent_id: agent.id,
          status_id: status.id,
        });
        const client = pair.home.app.get(RemoteHostClient);
        await client.setLaneAdmission(remote.id, projectId, true);
        const build = jest.spyOn(client, 'materializeTrackCheckouts');
        if (failBuild) build.mockRejectedValueOnce(new Error('checkout unavailable'));
        const done = await connect(projectId);
        build.mockRestore();
        expect(done.steps.find((step) => step.state === 'failed')).toBeUndefined();
        expect(done.state).toBe('done');
        expect(await storage.getRemoteProjectBinding(projectId)).toMatchObject({ state: 'remote' });
        expect(await storage.listWorktrees(projectId)).toEqual([]);
        expect(await pair.host.storage.getTrack(track.id)).toMatchObject({
          ownerAgentId: agent.id,
        });
        expect(await pair.host.storage.getAgent(agent.id)).toMatchObject({ trackId: track.id });
        expect(await pair.host.app.get(TeamsStore).getTeam(team.id)).toMatchObject({
          trackId: track.id,
        });
        expect(await pair.host.storage.getEpic(epicId)).toMatchObject({ trackId: track.id });
        if (failBuild) {
          expect(done.details.trackWarnings).toEqual(['checkout unavailable']);
          expect(existsSync(path)).toBe(false);
          await pair.host.app.get(TracksService).restore(projectId, track.id);
        } else expect(done.details.trackWarnings).toBeUndefined();
        expect(await pair.host.storage.listWorktrees(projectId)).toMatchObject([
          { trackId: track.id },
        ]);
        expect(git('-C', path, 'branch', '--show-current')).toBe(track.branch);
      });
    },
    30000,
  );

  async function failAfterBinding(projectId: string) {
    const client = pair.home.app.get(RemoteHostClient);
    const thaw = jest.spyOn(client, 'setLaneAdmission').mockRejectedValueOnce(new Error('offline'));
    try {
      const failed = await connect(projectId);
      expect(failed.steps.find((step) => step.state === 'failed')?.id).toBe('thaw_lanes');
      expect(failed.details.tracksReleased).toBe(true);
      expect(await pair.home.storage.getRemoteProjectBinding(projectId)).toMatchObject({
        state: 'remote',
      });
    } finally {
      thaw.mockRestore();
    }
  }

  async function disconnect(projectId: string, force = false) {
    const { app, storage } = pair.home;
    const { id } = await app.get(RemoteOperationsService).detach(remote.id, projectId, force);
    await app.get(RemoteOperationRunner).whenIdle(id);
    return storage.getRemoteOperation(id);
  }

  async function interruptFinalSync(
    home: FakeFileSyncService,
    start: () => Promise<RemoteOperation>,
    prefix = '',
  ) {
    const interrupt = jest
      .spyOn(home, 'ensureFolder')
      .mockRejectedValueOnce(new Error('interrupted'));
    try {
      const failed = await start();
      expect(failed.steps.find((step) => step.state === 'failed')?.id).toBe(
        prefix + 'file_sync_final',
      );
      return failed;
    } finally {
      interrupt.mockRestore();
    }
  }

  // Both databases share a checkout path. Observe the VM before host release, since
  // the last step can rebuild a home checkout at the very same path.
  it('releases a restored VM checkout when Disconnect takes over a failed Connect', async () => {
    await withTrack('home', async ({ projectId, track, path }) => {
      await failAfterBinding(projectId);
      await pair.host.app.get(TracksService).restore(projectId, track.id);
      expect(existsSync(path)).toBe(true);
      const client = pair.home.app.get(RemoteHostClient);
      const release = client.release.bind(client);
      const boundary = jest.spyOn(client, 'release').mockImplementationOnce(async (...args) => {
        expect(await pair.host.storage.listWorktrees(projectId)).toEqual([]);
        expect(existsSync(path)).toBe(false);
        await release(...args);
      });
      try {
        const done = await disconnect(projectId);
        expect(done.steps.find((step) => step.state === 'failed')).toBeUndefined();
        expect(done.state).toBe('done');
        expect(boundary).toHaveBeenCalledWith(remote.id, projectId);
      } finally {
        boundary.mockRestore();
      }
    });
  }, 30_000);

  it('protects a late VM edit when Disconnect takes over a failed Connect', async () => {
    await withTrack('home', async ({ projectId, track, path }) => {
      await failAfterBinding(projectId);
      await pair.host.app.get(TracksService).restore(projectId, track.id);
      const file = join(path, 'work');
      const stopper = pair.host.app.get(ProjectSessionsStopper);
      const stop = stopper.stop.bind(stopper);
      const race = jest.spyOn(stopper, 'stop').mockImplementationOnce(async (id) => {
        const result = await stop(id);
        writeFileSync(file, 'late');
        return result;
      });
      try {
        const failed = await disconnect(projectId);
        expect(failed.steps.find((step) => step.state === 'failed')).toMatchObject({
          id: 'release_tracks',
          error: { code: 'TRACKS_DIRTY' },
        });
        expect(readFileSync(file, 'utf8')).toBe('late');
        await pair.home.app.get(RemoteOperationRunner).cancel(failed.id);
      } finally {
        race.mockRestore();
      }
    });
  }, 30_000);

  it('recovers VM tracks on Cancel before Disconnect has released any checkout', async () => {
    await withTrack('home', async ({ projectId, track, path, git }) => {
      await failAfterBinding(projectId);
      expect(existsSync(path)).toBe(false);
      const client = pair.home.app.get(RemoteHostClient);
      const stop = jest.spyOn(client, 'stopSessions').mockRejectedValueOnce(new Error('offline'));
      const failed = await disconnect(projectId).finally(() => stop.mockRestore());
      expect(failed.steps.find((step) => step.state === 'failed')?.id).toBe('stop_host_sessions');
      expect(failed.details.tracksReleased).toBeUndefined();
      await pair.home.app.get(RemoteOperationRunner).cancel(failed.id);
      expect(await pair.host.storage.listWorktrees(projectId)).toMatchObject([
        { trackId: track.id },
      ]);
      expect(git('-C', path, 'branch', '--show-current')).toBe(track.branch);
    });
  }, 30_000);

  it('keeps VM release progress when a forced Disconnect takes over a failed Disconnect', async () => {
    await withTrack('home', async ({ projectId, home }) => {
      expect((await connect(projectId)).state).toBe('done');
      const failed = await interruptFinalSync(home, () => disconnect(projectId));
      expect(failed.details.tracksReleased).toBe(true);
      const forced = await disconnect(projectId, true);
      expect(forced).toMatchObject({ state: 'done', details: { tracksReleased: true } });
    });
  }, 30_000);

  it('rechecks tracks after freeze and restores them on cancel', async () => {
    await withTrack('host', async ({ projectId, track, path, git, home }) => {
      const client = pair.home.app.get(RemoteHostClient);
      const guard = pair.home.app.get(RemoteWorktreeGuard);
      const detach = pair.home.app.get(DetachOperation);
      const release = detach.steps.find((step) => step.id === 'release_tracks')!;
      const details = {};
      await expect(guard.assertRemoteHandoff(remote.id, projectId)).rejects.toMatchObject({
        code: 'TRACKS_NEED_GIT_SYNC',
      });
      await shareGit(home, projectId);
      await run(detach.steps.find((step) => step.id === 'freeze_host')!, details, projectId);
      const file = join(path, 'uncommitted');
      writeFileSync(file, 'work');
      await expect(client.listWorktrees(remote.id, projectId)).resolves.toMatchObject({
        lanes: [
          {
            trackId: track.id,
            inspection: { name: track.name, status: 'dirty', reason: 'uncommitted files' },
          },
        ],
      });
      await expect(guard.assertRemoteHandoff(remote.id, projectId)).rejects.toMatchObject({
        code: 'TRACKS_DIRTY',
        message: expect.stringContaining('Topic: uncommitted files'),
      });
      await expect(run(release, details, projectId)).rejects.toMatchObject({
        code: 'TRACKS_DIRTY',
        details: { tracks: [{ name: track.name, reason: 'uncommitted files' }] },
      });
      git('-C', path, 'add', 'uncommitted');
      git(
        '-C',
        path,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=test@example.test',
        'commit',
        '--no-gpg-sign',
        '-m',
        'last VM change',
      );
      const stale = await pair.host.app.inject({
        method: 'POST',
        url: `/api/host/projects/${projectId}/worktrees/release-tracks`,
        payload: { expectedGeneration: 42, transitionId: null },
      });
      expect(stale.json()).toMatchObject({ code: 'GIT_GENERATION_MISMATCH' });
      await run(release, details, projectId);
      expect(details).toMatchObject({ tracksReleased: true });
      await expect(client.listWorktrees(remote.id, projectId)).resolves.toEqual({
        lanes: [],
        hasTracks: true,
        hasActiveTracks: true,
      });
      await detach.rollback({
        id: 'cancel-track-release',
        remoteId: remote.id,
        projectId,
        steps: [],
        details: { ...details, markedDetaching: true },
      } as unknown as RemoteOperation);
      await expect(client.listWorktrees(remote.id, projectId)).resolves.toMatchObject({
        lanes: [{ trackId: track.id, inspection: { status: 'clean' } }],
      });
    });
  }, 30_000);

  it('restores a partially released checkout on cancel after row deletion fails', async () => {
    await withTrack('host', async ({ projectId, track, path, git, home }) => {
      await shareGit(home, projectId);
      await pair.bindProject(projectId, remote.id);
      const runner = pair.home.app.get(RemoteOperationRunner);
      pair.host.sqlite.exec(`CREATE TEMP TRIGGER stop_release BEFORE DELETE ON worktrees
        BEGIN SELECT RAISE(ABORT, 'interrupted after Git removal'); END`);
      let id: string;
      try {
        const started = await runner.start({
          kind: 'detach',
          remoteId: remote.id,
          projectId,
          details: {},
        });
        id = started.id;
        await runner.whenIdle(id);
      } finally {
        pair.host.sqlite.exec('DROP TRIGGER stop_release');
      }
      const failed = await pair.home.storage.getRemoteOperation(id);
      expect(failed.steps.find((step) => step.state === 'failed')).toMatchObject({
        id: 'release_tracks',
      });
      expect(released(path)).toHaveLength(1);
      expect(existsSync(path)).toBe(false);
      expect(await pair.host.storage.listWorktrees(projectId)).toHaveLength(1);
      await runner.cancel(id);
      expect(released(path)).toEqual([]);
      expect(await pair.home.storage.getRemoteProjectBinding(projectId)).toMatchObject({
        state: 'remote',
      });
      expect(git('-C', path, 'branch', '--show-current')).toBe(track.branch);
      expect(
        await pair.home.app.get(RemoteHostClient).listWorktrees(remote.id, projectId),
      ).toMatchObject({
        lanes: [{ trackId: track.id, inspection: { status: 'clean' } }],
      });
    });
  }, 30_000);

  it.each([
    ['detach', 'row deletion'],
    ['reset_vm', 'row deletion'],
    ['detach', 'final sync with a lost Git share'],
    ['reset_vm', 'final sync with a lost Git share'],
  ] as const)(
    'upgrades a saved %s preflight and completes on retry after interrupted %s',
    async (kind, interruption) => {
      await withTrack('host', async ({ projectId, track, path, git, home }) => {
        await shareGit(home, projectId);
        git(
          '-C',
          path,
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=test@example.test',
          'commit',
          '--no-gpg-sign',
          '--allow-empty',
          '-m',
          'last VM change',
        );
        const lastCommit = git('rev-parse', track.branch);
        await pair.bindProject(projectId, remote.id);
        const runner = pair.home.app.get(RemoteOperationRunner);
        const reset = kind === 'reset_vm';
        const original = await pair.home.storage.getRemote(remote.id);
        if (reset)
          pair.home.sqlite
            .prepare("UPDATE remotes SET kind = 'proxmox' WHERE id = ?")
            .run(remote.id);
        const definition = reset
          ? pair.home.app.get(ResetVmOperation)
          : pair.home.app.get(DetachOperation);
        const details = { force: false, projectIds: [projectId] };
        const prefix = reset ? `detach:${projectId}:` : '';
        // Reuse the authenticated host for replacement. Both nested handoffs run in full.
        const provision = jest.replaceProperty(pair.home.app.get(CreateVmOperation), 'steps', [
          {
            id: 'replace',
            label: 'Replace VM',
            run: async () => {
              await pair.home.storage.updateRemoteBaseUrl(remote.id, remote.baseUrl);
              await pair.home.storage.updateRemoteTlsCertificate(remote.id, remote.tlsCertificate);
              home.gitProjects.add(projectId);
            },
          },
        ]);
        const plan = definition.stepsFor(details);
        const failure = plan.findIndex((step) => step.id === prefix + 'preflight');
        const { id } = await pair.home.storage.createRemoteOperation({
          kind,
          remoteId: remote.id,
          projectId: reset ? null : projectId,
          details,
          steps: plan
            .filter(
              (step) =>
                ![prefix + 'release_tracks', prefix + 'materialize_tracks'].includes(step.id),
            )
            .map((step, index) => ({
              id: step.id,
              label: step.label,
              state:
                index < failure
                  ? 'done'
                  : index === failure
                    ? 'failed'
                    : step.skip?.(details)
                      ? 'skipped'
                      : 'pending',
              startedAt: index <= failure ? new Date().toISOString() : null,
              endedAt: index <= failure ? new Date().toISOString() : null,
              error: index === failure ? { code: 'LANES_EXIST', message: 'Remove lanes' } : null,
            })),
        });
        await pair.home.storage.updateRemoteOperation(id, { state: 'failed' });
        const destroy = jest
          .spyOn(pair.home.app.get(RemoteSharedVmService), 'fencedDestroy')
          .mockResolvedValue(undefined);
        async function retry() {
          await runner.retry(id);
          await runner.whenIdle(id);
          return pair.home.storage.getRemoteOperation(id);
        }
        try {
          if (interruption === 'row deletion') {
            pair.host.sqlite.exec(`CREATE TEMP TRIGGER stop_release BEFORE DELETE ON worktrees
              BEGIN SELECT RAISE(ABORT, 'interrupted after Git removal'); END`);
            const interrupted = await retry().finally(() => {
              pair.host.sqlite.exec('DROP TRIGGER stop_release');
            });
            const failureStep = interrupted.steps.find((step) => step.state === 'failed');
            expect(failureStep).toMatchObject({
              id: prefix + 'release_tracks',
              error: {
                code: 'WORKTREE_RELEASE_FAILED',
                message: expect.stringContaining(track.name),
              },
            });
            expect(failureStep?.error?.message).toContain(path);
            expect(existsSync(path)).toBe(false);
            expect(released(path)).toHaveLength(1);
            expect(await pair.host.storage.listWorktrees(projectId)).toHaveLength(1);
            if (reset) await expect(runner.cancel(id)).rejects.toThrow('retry it instead');
          } else {
            await home.ensureFolder({
              projectId,
              kind: 'code',
              type: 'sendreceive',
              peerDeviceId: 'vm',
              ignores: [],
            });
            await interruptFinalSync(home, retry, prefix);
            await home.removeFolder('git:' + projectId);
            const refused = await retry();
            expect(refused.steps.find((step) => step.state === 'failed')).toMatchObject({
              id: prefix + 'file_sync_final',
              error: { code: 'TRACKS_NEED_GIT_SYNC' },
            });
            expect(await pair.host.storage.getTrack(track.id)).toMatchObject({ projectId });
            expect(destroy).not.toHaveBeenCalled();
            await shareGit(home, projectId);
          }
          const completed = await retry();
          expect(
            completed.steps
              .filter((step) => step.state === 'failed')
              .map((step) => [step.id, step.error?.message]),
          ).toEqual([]);
          expect(
            completed.steps
              .filter((step) => step.id.startsWith(prefix) && step.id.endsWith('_tracks'))
              .map((step) => [step.id, step.state]),
          ).toEqual([
            [prefix + 'release_tracks', 'done'],
            [prefix + 'materialize_tracks', 'done'],
          ]);
          expect(completed.state).toBe('done');
          expect(released(path)).toEqual([]);
          const binding = await pair.home.storage.getRemoteProjectBinding(projectId);
          if (reset) expect(binding).toMatchObject({ state: 'remote' });
          else {
            expect(binding).toBeNull();
            expect(home.folders.get('git:' + projectId)).toMatchObject({
              paused: true,
              type: 'sendonly',
            });
          }
          const [checkout] = await (reset ? pair.host : pair.home).storage.listWorktrees(projectId);
          expect(checkout).toMatchObject({ trackId: track.id, branch: track.branch });
          expect(git('-C', checkout.path, 'rev-parse', 'HEAD')).toBe(lastCommit);
        } finally {
          destroy.mockRestore();
          provision.restore();
          if (reset)
            pair.home.sqlite
              .prepare('UPDATE remotes SET kind = ? WHERE id = ?')
              .run(original.kind, remote.id);
        }
      });
    },
    30_000,
  );

  it('drains the shared Git lock and refuses every mutation while the authenticated freeze is set', async () => {
    let release!: () => void;
    const held = pair.host.app.get(ProjectGitMutex).runExclusive(
      seed.projectId,
      () =>
        new Promise<void>((done) => {
          release = done;
        }),
    );
    await Promise.resolve();
    let drained = false;
    const client = pair.home.app.get(RemoteHostClient);
    const freeze = client.setLaneAdmission(remote.id, seed.projectId, true).then(() => {
      drained = true;
    });
    const admission = pair.host.app.get(WorktreeAdmissionService);
    await waitForValue(
      async () => {
        try {
          admission.assertUnfrozen(seed.projectId);
          return false;
        } catch {
          return true;
        }
      },
      1_000,
      10,
    );
    for (const call of [
      () => laneTool('create'),
      () => laneTool('commit', { name: 'storage', message: 'commit' }),
      () => laneTool('merge', { name: 'storage', expectedHead: 'a'.repeat(40) }),
      () => laneTool('remove', { name: 'storage' }),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: 'LANES_FROZEN' });
    }
    expect(drained).toBe(false);
    release();
    await Promise.all([held, freeze]);
    await client.setLaneAdmission(remote.id, seed.projectId, false);
    expect(() => admission.assertUnfrozen(seed.projectId)).not.toThrow();
  });

  it('protects lanes during Disconnect and reset, including forced online races, failure, cancel and retry', async () => {
    const row = await lane();
    const detach = pair.home.app
      .get(DetachOperation)
      .steps.find((step) => step.id === 'preflight')!;
    await expect(run(detach, {})).rejects.toMatchObject({ code: 'LANES_EXIST' });
    const reset = pair.home.app.get(ResetVmOperation);
    const details = {
      projectIds: [seed.projectId],
      force: false,
      connectionId: 'connection',
      oldIdentity: 'old',
      spec: { memory: 4096 },
    };
    const getRemote = jest.spyOn(pair.home.storage, 'getRemote').mockResolvedValue({
      ...remote,
      kind: 'proxmox',
      vmProviderConnectionId: 'connection',
      vmIdentity: 'old',
    });
    const preflight = reset.stepsFor(details).find((step) => step.id === 'preflight')!;
    // This fixture has no shared claim registry; isolate lane policy from the
    // independently covered roster guard while retaining both real app graphs.
    const occupancy = jest
      .spyOn(pair.home.app.get(RemoteSharedVmService), 'assertAllowed')
      .mockResolvedValue({ unavailable: false, instances: [] });
    await expect(run(preflight, details)).rejects.toMatchObject({ code: 'LANES_EXIST' });
    await pair.host.storage.deleteWorktree(row.id);
    await withTrack('host', async ({ projectId, path, git, home }) => {
      await shareGit(home, projectId);
      await pair.bindProject(projectId, remote.id);
      const file = join(path, 'private');
      writeFileSync(file, 'original');
      git('-C', path, 'add', 'private');
      git(
        '-C',
        path,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=test@example.test',
        'commit',
        '--no-gpg-sign',
        '-m',
        'base',
      );
      git('-C', path, 'update-index', '--skip-worktree', 'private');
      writeFileSync(file, 'hidden');
      const refusal = {
        code: 'TRACKS_DIRTY',
        message: expect.stringMatching(/Topic.*hidden.*private/i),
      };
      await expect(run(detach, {}, projectId)).rejects.toMatchObject(refusal);
      await expect(
        run(preflight, { ...details, projectIds: [seed.projectId, projectId] }),
      ).rejects.toMatchObject(refusal);
      expect(await pair.home.storage.getRemoteProjectBinding(projectId)).toMatchObject({
        state: 'remote',
      });
      expect(await pair.host.storage.listFrozenProjects()).not.toContainEqual(
        expect.objectContaining({ projectId }),
      );
    });
    await expect(run(preflight, details)).resolves.toBeUndefined();
    getRemote.mockRestore();
    occupancy.mockRestore();
    await expect(run(detach, {})).resolves.toBeUndefined();
    const raced = await lane();
    const freezeHost = pair.home.app
      .get(DetachOperation)
      .steps.find((step) => step.id === 'freeze_host')!;
    await expect(run(freezeHost, {})).rejects.toMatchObject({ code: 'LANES_EXIST' });
    await pair.home.app.get(RemoteHostClient).thaw(remote.id, seed.projectId);
    await pair.host.storage.deleteWorktree(raced.id);
    await pair.home.storage.updateRemoteProjectBinding(seed.projectId, { state: 'remote' });
    const localProject = await pair.home.storage.createProject({
      name: 'local-with-lane',
      rootPath: join(pair.rootDir, 'local'),
      description: null,
      isTemplate: false,
    });
    const local = await pair.home.storage.createWorktree({
      ...row,
      id: undefined,
      projectId: localProject.id,
      createdByAgentId: null,
    });
    const attach = pair.home.app
      .get(AttachOperation)
      .steps.find((step) => step.id === 'preflight')!;
    await expect(run(attach, {}, localProject.id)).rejects.toMatchObject({ code: 'LANES_EXIST' });
    const freezeHome = pair.home.app
      .get(AttachOperation)
      .steps.find((step) => step.id === 'freeze_home')!;
    await expect(run(freezeHome, {}, localProject.id)).rejects.toMatchObject({
      code: 'LANES_EXIST',
    });
    await pair.home.app.get(ProjectFreezeService).thaw(localProject.id);
    await pair.home.storage.deleteWorktree(local.id);
    await forcedHandoffRace();
  });

  it('keeps local projects unaffected and gates connected create on the local sender ignore', async () => {
    const files = pair.host.app.get(FileSyncService) as unknown as FakeFileSyncService;
    await files.ensureFolder({
      projectId: seed.projectId,
      kind: 'git',
      type: 'receiveonly',
      peerDeviceId: 'home',
      ignores: ['/worktrees'],
    });
    for (const call of [
      () => laneTool('create'),
      () => laneTool('commit', { name: 'missing', message: 'commit' }),
      () => laneTool('merge', { name: 'missing', expectedHead: 'a'.repeat(40) }),
      () => laneTool('remove', { name: 'missing' }),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: 'GIT_NOT_OWNED' });
    }
    await files.updateFolder(`git:${seed.projectId}`, { type: 'sendonly', ignores: ['*.lock'] });
    await expect(laneTool('create')).rejects.toMatchObject({
      code: 'GIT_SYNC_IGNORES_PENDING',
    });
    const homeFiles = pair.home.app.get(FileSyncService) as unknown as FakeFileSyncService;
    homeFiles.gitProjects.add(seed.projectId);
    await homeFiles.ensureFolder({
      projectId: seed.projectId,
      kind: 'code',
      type: 'sendreceive',
      peerDeviceId: files.deviceId,
      ignores: ['/.git'],
    });
    await files.ensureFolder({
      projectId: seed.projectId,
      kind: 'code',
      type: 'sendreceive',
      peerDeviceId: homeFiles.deviceId,
      ignores: ['/.git'],
    });
    await homeFiles.ensureFolder({
      projectId: seed.projectId,
      kind: 'git',
      type: 'receiveonly',
      peerDeviceId: files.deviceId,
      ignores: ['*.lock'],
    });
    const upkeep = pair.home.app.get(RemoteFileSyncService);
    for (let attempt = 0; attempt < 4; attempt++)
      await upkeep.tick(seed.projectId, remote.id, () => true);
    for (const side of [homeFiles, files])
      expect((await side.installedIgnores(`git:${seed.projectId}`)).ignore).toContain('/worktrees');
    await expect(
      pair.host.app.get(WorktreeAdmissionService).assertOwned(seed.projectId, true),
    ).resolves.toBeUndefined();
    // Repair an already configured connection too, without a new Connect or acknowledgement.
    for (const side of [homeFiles, files])
      await side.updateFolder(`git:${seed.projectId}`, { ignores: ['*.lock'] });
    // Upkeep repairs ignores at most once per 30 s check interval.
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    try {
      await upkeep.tick(seed.projectId, remote.id, () => true);
    } finally {
      clock.mockRestore();
    }
    for (const side of [homeFiles, files])
      expect((await side.installedIgnores(`git:${seed.projectId}`)).ignore).toContain('/worktrees');
    await files.removeFolder(`git:${seed.projectId}`);
    await expect(
      pair.host.app.get(WorktreeAdmissionService).assertOwned(seed.projectId, true),
    ).resolves.toBeUndefined();
  });

  it('refuses offline Disconnect/reset unless forced and records the exact warning', async () => {
    online = false;
    jest
      .spyOn(pair.home.app.get(RemoteHealthService), 'refresh')
      .mockResolvedValue({ online: false, versionMatches: true, apiKeyRejected: false } as never);
    const detach = pair.home.app
      .get(DetachOperation)
      .steps.find((step) => step.id === 'preflight')!;
    await expect(run(detach, {})).rejects.toMatchObject({ code: 'REMOTE_OFFLINE' });
    const details: Record<string, unknown> = { force: true };
    await expect(run(detach, details)).resolves.toBeUndefined();
    expect(details.laneWarning).toBe(UNKNOWN_VM_LANES_WARNING);
    await pair.home.storage.updateRemoteProjectBinding(seed.projectId, { state: 'remote' });
    const reset = pair.home.app.get(ResetVmOperation);
    const resetDetails = {
      projectIds: [seed.projectId],
      force: false,
      // Accept unknown occupancy separately to exercise the existing offline
      // lane/login force behavior through the real roster service.
      forceOccupied: true,
      confirmedOccupancy: { unavailable: true, instances: [] },
      connectionId: 'connection',
      oldIdentity: 'old',
      spec: { memory: 4096 },
    };
    jest.spyOn(pair.home.storage, 'getRemote').mockResolvedValue({
      ...remote,
      kind: 'proxmox',
      vmProviderConnectionId: 'connection',
      vmIdentity: 'old',
    });
    const step = reset.stepsFor(resetDetails).find((item) => item.id === 'preflight')!;
    await expect(run(step, resetDetails)).rejects.toMatchObject({ code: 'REMOTE_OFFLINE' });
    Object.assign(resetDetails, { force: true });
    await expect(run(step, resetDetails)).resolves.toBeUndefined();
    expect((resetDetails as Record<string, unknown>).laneWarnings).toEqual([
      { projectId: seed.projectId, warning: UNKNOWN_VM_LANES_WARNING },
    ]);
    // A fresh failed health probe also preserves the forced unreachable path.
    online = true;
    const unavailable = jest
      .spyOn(pair.home.app.get(RemoteHostClient), 'setLaneAdmission')
      .mockRejectedValue(new Error('host transport unavailable'));
    const unreachable: Record<string, unknown> = { force: true };
    await expect(run(detach, unreachable)).resolves.toBeUndefined();
    expect(unreachable.laneWarning).toBe(UNKNOWN_VM_LANES_WARNING);
    await pair.home.storage.updateRemoteProjectBinding(seed.projectId, { state: 'remote' });
    await expect(run(step, resetDetails)).resolves.toBeUndefined();
    expect((resetDetails as Record<string, unknown>).laneWarnings).toEqual([
      { projectId: seed.projectId, warning: UNKNOWN_VM_LANES_WARNING },
    ]);
    unavailable.mockRestore();
    await pair.home.app.get(RemoteHostClient).setLaneAdmission(remote.id, seed.projectId, false);
  });
});
