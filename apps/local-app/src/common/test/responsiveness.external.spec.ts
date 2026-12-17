import { GitService } from '../../modules/git/services/git.service';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { once } from 'node:events';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { setTimeout as delay } from 'node:timers/promises';
import {
  FILE_SYNC_PATHS,
  createProductionFileSyncPaths,
} from '../../modules/file-sync/file-sync-paths';
import { refsDigest } from '../../modules/remotes/git-coordinator/git-checkpoint';
import { GitCoordinatorService } from '../../modules/remotes/git-coordinator/git-coordinator.service';
import { GitCoordinatorStore } from '../../modules/remotes/git-coordinator/git-coordinator.store';
import { HomeGitWriteStore } from '../../modules/remotes/git-writes/home-git-write.store';
import { gitBackupRoot } from '../../modules/remotes/git-writes/home-git-recovery-refs';
import { GitOwnerStore } from '../../modules/remotes/git-owner.store';
import {
  DEFAULT_HOME_GIT_WRITE_TIMINGS,
  HOME_GIT_WRITE_TIMINGS,
} from '../../modules/remotes/git-writes/home-git-write.service';
import { FileSyncService } from '../../modules/file-sync/file-sync.service';
import type { FakeFileSyncService } from '../../modules/file-sync/testing/fake-file-sync.service';
import { RemoteHostClient } from '../../modules/remotes/operations/remote-host.client';
import {
  REMOTE_HEALTH_PORT,
  type RemoteHealthPort,
} from '../../modules/remotes/ports/remote-health.port';
import { ProjectReplicaApplier } from '../../modules/remotes/replica/project-replica.applier';
import { ProjectReplicaBuilder } from '../../modules/remotes/replica/project-replica.builder';
import { RemoteFileSyncService } from '../../modules/remotes/sync/remote-file-sync.service';
import { RemoteLiveSyncService } from '../../modules/remotes/sync/remote-live-sync.service';
import { ChildProcessExecutor } from '../../modules/terminal/services/process-executor/child-process-executor';
import { ProcessExecutor } from '../../modules/terminal/services/process-executor/process-executor.port';
import {
  startTwoInstances,
  waitForValue,
  type TestInstance,
  type TwoInstances,
} from './two-instance.fixture';

const interval = 5000;
const cadence = 100;
const rounds = 6;
const baseline = process.env.SYNC_PROFILE_BASELINE === '1';

function files(instance: TestInstance) {
  return instance.app.get(FileSyncService) as unknown as FakeFileSyncService;
}

async function seed(pair: TwoInstances, count = 16) {
  const { host, home } = pair;
  const remote = await pair.registerRemote('Synthetic VM');
  const health = home.app.get<RemoteHealthPort>(REMOTE_HEALTH_PORT);
  await waitForValue(
    async () => health.getState(remote.id).online && health.getState(remote.id).versionMatches,
    10000,
  );
  const projects = [];
  for (let i = 0; i < count; i++) {
    const rootPath = join(host.dataDir, 'project-' + i);
    execFileSync('git', ['init', '--quiet', '-b', 'main', rootPath]);
    const { id: projectId } = await host.storage.createProject({
      name: 'Project ' + i,
      rootPath,
      description: null,
      isTemplate: false,
    });
    const { id: statusId } = (await host.storage.listStatuses(projectId)).items[0];
    const epic = {
      projectId,
      statusId,
      title: 'Root',
      description: null,
      data: null,
      tags: [],
      agentId: null,
    };
    const { id: epicId } = await host.storage.createEpic(epic);
    const { id: childId } = await host.storage.createEpic({
      ...epic,
      title: 'Child',
      parentId: epicId,
    });
    // The overlap window would otherwise include more seed rows on earlier staggered pulls.
    const seededAt = new Date(Date.now() - 60000).toISOString();
    host.sqlite
      .prepare('UPDATE epics SET created_at=?, updated_at=? WHERE project_id=?')
      .run(seededAt, seededAt, projectId);
    await pair.bindProject(projectId, remote.id);
    for (const [instance, peer] of [
      [host, home],
      [home, host],
    ]) {
      const sync = files(instance);
      sync.codeRoots.set(projectId, rootPath);
      sync.gitProjects.add(projectId);
      await sync.addPeer(files(peer).device());
      for (const kind of ['code', 'git'] as const) {
        await sync.ensureFolder({
          projectId,
          kind,
          peerDeviceId: files(peer).deviceId,
          type: kind === 'code' ? 'sendreceive' : instance === host ? 'sendonly' : 'receiveonly',
          ignores: [],
        });
      }
    }
    projects.push({
      projectId,
      epicId,
      childId,
      pulls: [] as number[],
      ownership: [] as number[],
      full: 0,
    });
  }
  return { projects, remote };
}

function summary(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: values.length,
    p95Ms: +sorted[Math.ceil(values.length * 0.95) - 1].toFixed(2),
    totalMs: Math.round(values.reduce((a, b) => a + b, 0)),
  };
}

function instrument(
  pair: TwoInstances,
  projects: Awaited<ReturnType<typeof seed>>['projects'],
  delayed = false,
) {
  const { host, home } = pair;
  const byId = new Map(projects.map((p) => [p.projectId, p]));
  const scope = new AsyncLocalStorage<string>();
  const times = {
    upkeep: [] as number[],
    ownership: [] as number[],
    worktree: [] as number[],
    build: [] as number[],
    apply: [] as number[],
    changes: [] as number[],
  };
  const counts = { active: 0, peak: 0, errors: 0, reads: 0, fileGit: 0 };
  const maintenance = new Map<string, number>();
  let response = 0;
  let syncReads = 0,
    peakSync = 0;
  async function measure<T>(samples: number[], run: () => Promise<T>) {
    const start = performance.now();
    try {
      return await run();
    } finally {
      samples.push(performance.now() - start);
    }
  }
  async function read<T>(run: () => Promise<T>, ownership = false) {
    if (!ownership) peakSync = Math.max(peakSync, ++syncReads);
    counts.reads++;
    counts.peak = Math.max(counts.peak, ++counts.active);
    try {
      const result = await run();
      if (delayed) await delay(38 + (response++ % 4));
      return result;
    } catch (error) {
      counts.errors++;
      throw error;
    } finally {
      counts.active--;
      if (!ownership) syncReads--;
    }
  }
  const executor = host.app.get(ProcessExecutor);
  const fallback = executor.run.bind(executor);
  const child = new ChildProcessExecutor();
  executor.run = (request) => {
    if (request.argv.join(' ') !== 'git worktree list --porcelain') return fallback(request);
    if (!request.cwd?.startsWith(host.dataDir + '/')) throw new Error('Unexpected worktree root');
    return measure(times.worktree, () => child.run(request));
  };
  const upkeep = home.app.get(RemoteFileSyncService);
  const tick = upkeep.tick.bind(upkeep);
  upkeep.tick = (...args) => {
    const readVm = args[4];
    // Tag the request itself so a scheduler wake cannot inherit the prior tick's identity.
    if (delayed && readVm) {
      args[4] = (request) => readVm(() => scope.run(args[0], request));
      return measure(times.upkeep, () => tick(...args));
    }
    return scope.run(args[0], () => measure(times.upkeep, () => tick(...args)));
  };
  const builder = host.app.get(ProjectReplicaBuilder);
  const build = builder.build.bind(builder);
  builder.build = (request) => measure(times.build, () => build(request));
  const applier = home.app.get(ProjectReplicaApplier);
  const apply = applier.apply.bind(applier);
  applier.apply = (...args) => measure(times.apply, () => apply(...args));

  const client = home.app.get(RemoteHostClient);
  const changes = client.changes.bind(client);
  client.changes = async (...args) => {
    const result = await read(() => measure(times.changes, () => changes(...args)));
    const project = byId.get(args[1])!;
    project.pulls.push(performance.now());
    if (args[2].full && result.idSets) project.full++;
    return result;
  };
  const status = client.gitCoordinatorStatus.bind(client);
  client.gitCoordinatorStatus = async (remote, id) => {
    if (scope.getStore() === id) {
      counts.fileGit++;
      return read(() => status(remote, id));
    }
    const result = await read(() => measure(times.ownership, () => status(remote, id)), true);
    byId.get(id)!.ownership.push(performance.now());
    return result;
  };
  function limited<A extends unknown[], T>(call: (...args: A) => Promise<T>) {
    return (...args: A) => read(() => call(...args));
  }
  client.syncStatus = limited(client.syncStatus.bind(client));
  client.syncDevice = limited(client.syncDevice.bind(client));
  client.syncFolderExists = limited(client.syncFolderExists.bind(client));
  client.syncFolderIgnores = limited(client.syncFolderIgnores.bind(client));
  client.syncFolderConfiguration = limited(client.syncFolderConfiguration.bind(client));
  client.syncLocalChanges = limited(client.syncLocalChanges.bind(client));
  if (delayed) {
    const git = home.app.get(GitService);
    const mirroredHead = git.mirroredHead.bind(git);
    git.mirroredHead = async (...args) => {
      const result = await mirroredHead(...args);
      maintenance.set(args[0], (maintenance.get(args[0]) ?? 0) + 1);
      return result;
    };
  }
  return { times, counts, maintenance, peakSync: () => peakSync };
}

function worstGap(start: number, samples: number[]) {
  return Math.max(...samples.map((at, i) => at - (samples[i - 1] ?? start)));
}

it.each([0, 33, 66])(
  'mirrors 16 projects through six rounds and reconciliation (probe phase %i ms)',
  async (phase) => {
    const pair = await startTwoInstances({ syncIntervalMs: interval, reconcileIntervalMs: 600000 });
    const worker = new Worker(join(__dirname, 'responsiveness-health.fixture.ts'), {
      workerData: { url: pair.host.url + '/health' },
    });
    try {
      await once(worker, 'message');
      const { home, host } = pair;
      const { projects, remote } = await seed(pair);
      const live = home.app.get(RemoteLiveSyncService);
      const upkeep = home.app.get(RemoteFileSyncService);
      // Complete file layout setup before measuring the steady-state reads on both sides of upkeep.
      for (const { projectId } of projects) {
        await upkeep.tick(projectId, remote.id, () => true);
        await upkeep.tick(projectId, remote.id, () => true);
        expect(upkeep.upkeepState(projectId)).toMatchObject({ done: true, problem: null });
      }
      const { times, counts } = instrument(pair, projects);
      const samples = Promise.allSettled([once(worker, 'message')]);
      const start = performance.now();
      worker.postMessage({ start, phase, cadence, count: ((rounds + 1) * interval) / cadence });
      for (const { projectId } of projects) live.start(projectId, remote.id);
      await waitForValue(
        async () => projects.every((p) => p.pulls.length >= rounds && p.ownership.length >= rounds),
        (rounds + 1) * interval,
        10,
      );
      expect(times.apply).toHaveLength(projects.length);
      const present = home.sqlite.prepare('SELECT 1 FROM epics WHERE id=?');
      for (const { childId } of projects) expect(present.get(childId)).toBeDefined();
      const reconcile = performance.now();
      for (const { projectId, childId } of projects) {
        await host.storage.deleteEpic(childId);
        live.start(projectId, remote.id, { full: true });
      }
      await waitForValue(
        async () => projects.every((p) => p.full && !present.get(p.childId)),
        2 * interval,
        10,
      );
      const end = performance.now();
      const [result] = await samples;
      if (result.status === 'rejected') throw result.reason;
      const [health] = result.value as [number[]];
      expect(health).toHaveLength(((rounds + 1) * interval) / cadence);
      for (const { projectId } of projects)
        expect(upkeep.upkeepState(projectId)).toMatchObject({ done: true, problem: null });
      await Promise.all(projects.map((p) => live.stop(p.projectId)));
      const maxPull = Math.max(...projects.map((p) => worstGap(start, p.pulls)));
      const maxOwnership = Math.max(...projects.map((p) => worstGap(start, p.ownership)));
      for (const p of projects) {
        expect(p.pulls).toHaveLength(rounds + 1);
        expect(p.ownership).toHaveLength(rounds + 1);
        expect(p.full).toBe(1);
        expect(present.get(p.epicId)).toBeDefined();
        expect(present.get(p.childId)).toBeUndefined();
      }
      expect(counts.errors).toBe(0);
      expect(counts.active).toBe(0);
      expect(times.apply).toHaveLength(2 * projects.length);
      expect(times.build).toHaveLength(times.changes.length);
      expect(times.upkeep).toHaveLength(times.changes.length);
      expect(counts.fileGit).toBe(2 * times.upkeep.length);
      expect(times.worktree).toHaveLength(counts.fileGit + times.ownership.length);
      expect(Math.max(maxPull, maxOwnership, end - reconcile)).toBeLessThanOrEqual(2 * interval);
      if (baseline) expect(counts.peak).toBeGreaterThan(4);
      else expect(counts.peak).toBeLessThanOrEqual(4);
      process.stdout.write(
        'SYNC_PROFILE ' +
          JSON.stringify({
            phase,
            baseline,
            elapsedMs: Math.round(end - start),
            reconcileMs: Math.round(end - reconcile),
            maxPullMs: Math.round(maxPull),
            maxOwnershipMs: Math.round(maxOwnership),
            gapsMs: projects.map((p) => [
              Math.round(worstGap(start, p.pulls)),
              Math.round(worstGap(start, p.ownership)),
            ]),
            health: summary(health),
            slow: health.filter((ms) => ms > 50).length,
            ...counts,
            stages: Object.fromEntries(
              Object.entries(times).map(([name, samples]) => [name, summary(samples)]),
            ),
          }) +
          '\n',
      );
    } finally {
      await worker.terminate();
      await pair.close();
    }
  },
  70000,
);

function startWithIntervals(ms: number, syncIntervalMs = ms) {
  return startTwoInstances({
    syncIntervalMs,
    configureModule: (builder, _side, directory) =>
      builder
        .overrideProvider(FILE_SYNC_PATHS)
        .useValue(createProductionFileSyncPaths(directory))
        .overrideProvider(HOME_GIT_WRITE_TIMINGS)
        .useValue({ ...DEFAULT_HOME_GIT_WRITE_TIMINGS, stepDownPollMs: ms }),
  });
}

function createGate() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { gate, release };
}

it('retries a journaled reclaim while four peer ownership reads remain blocked', async () => {
  const ms = 1000;
  const pair = await startWithIntervals(ms, 600000);
  const { gate, release } = createGate();
  try {
    const { projects, remote } = await seed(pair, 9);
    const { home, host } = pair;
    const [{ projectId }, ...peers] = projects;
    const live = home.app.get(RemoteLiveSyncService);
    const owners = home.app.get(GitOwnerStore);
    const writes = home.app.get(HomeGitWriteStore);
    const store = host.app.get(GitCoordinatorStore);
    const vm = store.read(projectId);
    owners.commitSettled(projectId, { ...vm, owner: 'home' });
    store.write(projectId, { ...vm, generation: 1, checkpoint: null });
    const sync = files(home);
    const wait = sync.waitForComplete.bind(sync);
    const client = home.app.get(RemoteHostClient);
    const status = client.gitCoordinatorStatus.bind(client);
    let held = 0;
    client.gitCoordinatorStatus = async (remoteId, id) => {
      const result = await status(remoteId, id);
      if (id !== projectId) {
        held++;
        await gate;
        held--;
      }
      return result;
    };
    const backups = gitBackupRoot(home.app.get(FILE_SYNC_PATHS), projectId);
    const attempts: number[] = [];
    const stamp = () => writes.stepDownStartedAt(projectId, remote.id, 1);
    let failedAt = 0;
    sync.waitForComplete = async (id, options) => {
      if (id === 'git:' + projectId) {
        attempts.push(stamp()!);
        if (attempts.length === 1) {
          for (const peer of peers) live.start(peer.projectId, remote.id);
          await waitForValue(async () => held === 4, 3000);
          failedAt = performance.now();
          throw new Error('injected settlement failure');
        }
      }
      return wait(id, options);
    };
    live.start(projectId, remote.id);
    await waitForValue(async () => failedAt, 6000);
    const original = attempts[0];
    const expected = [new Date(original).toISOString().replace(/[:.]/g, '-')];
    expect(await readdir(backups)).toEqual(expected);
    expect(owners.get(projectId)).toBe('home');
    await waitForValue(async () => owners.get(projectId) === 'vm', 2 * ms);
    expect(held).toBe(4);
    expect(attempts).toEqual([original, original]);
    expect(owners.generation(projectId)).toBe(1);
    expect(stamp()).toBeNull();
    expect(await readdir(backups)).toEqual(expected);
    process.stdout.write(
      'SYNC_RECOVERY ' +
        JSON.stringify({
          held,
          attempts: attempts.length,
          settledMs: Math.round(performance.now() - failedAt),
        }) +
        '\n',
    );
  } finally {
    release();
    await pair.close();
  }
}, 30000);

it('keeps a fifth project fresh through three held file scans and an unsettled reclaim', async () => {
  const ms = 1000;
  const pair = await startWithIntervals(ms);
  const { gate, release } = createGate();
  try {
    const { projects, remote } = await seed(pair, 5);
    const { home, host } = pair;
    const slow = new Set(projects.slice(0, 3).map((p) => p.projectId));
    const reclaim = projects[3].projectId;
    const healthy = projects[4];
    const live = home.app.get(RemoteLiveSyncService);
    const owners = home.app.get(GitOwnerStore);
    const store = host.app.get(GitCoordinatorStore);
    const vm = store.read(reclaim);
    owners.commitSettled(reclaim, { ...vm, owner: 'home' });
    const sync = files(home);
    const digest = await refsDigest(home.app.get(ProcessExecutor), await sync.folderPath(reclaim));
    store.write(reclaim, {
      ...vm,
      generation: 1,
      checkpoint: { generation: 0, writeId: 'fixture', refsDigest: digest, at: Date.now() },
    });
    const { counts } = instrument(pair, projects);
    const blocked = new Set<string>();
    const initialFolders = sync.initialFolders.bind(sync);
    sync.initialFolders = async (id) => {
      if (slow.has(id)) {
        blocked.add(id);
        await gate;
      }
      return initialFolders(id);
    };
    let settling = false;
    const wait = sync.waitForComplete.bind(sync);
    sync.waitForComplete = async (id, options) => {
      if (id === 'git:' + reclaim) {
        settling = true;
        await gate;
      }
      return wait(id, options);
    };
    for (const id of [...slow, reclaim]) live.start(id, remote.id);
    await waitForValue(async () => blocked.size === 3 && settling, 5000);
    const start = performance.now();
    live.start(healthy.projectId, remote.id);
    const mirrored = home.sqlite.prepare('SELECT 1 FROM epics WHERE id=?');
    await waitForValue(
      async () =>
        healthy.ownership.some((at) => at >= start) &&
        healthy.pulls.length &&
        mirrored.get(healthy.childId),
      2 * ms,
      10,
    );
    const freshnessMs = Math.round(performance.now() - start);
    expect(freshnessMs).toBeLessThanOrEqual(2 * ms);
    expect(owners.get(reclaim)).toBe('home');
    if (!baseline) expect(counts.peak).toBeLessThanOrEqual(4);
    release();
    await waitForValue(
      async () => owners.get(reclaim) === 'vm' && projects.every((p) => mirrored.get(p.childId)),
      5000,
    );
    expect(counts.errors).toBe(0);
    process.stdout.write(
      'SYNC_CONTENTION ' + JSON.stringify({ baseline, freshnessMs, peak: counts.peak }) + '\n',
    );
  } finally {
    release();
    await pair.close();
  }
}, 30000);

it('measures all startup ownership reads separately from scheduled work', async () => {
  const pair = await startWithIntervals(600000);
  try {
    const { projects } = await seed(pair);
    const store = pair.host.app.get(GitCoordinatorStore);
    for (const { projectId } of projects)
      store.write(projectId, { ...store.read(projectId), generation: 1 });
    const { times } = instrument(pair, projects);
    const coordinator = pair.host.app.get(GitCoordinatorService);
    const status = coordinator.status.bind(coordinator);
    let active = 0;
    let peak = 0;
    let start = 0;
    coordinator.status = async (id) => {
      start ||= performance.now();
      peak = Math.max(peak, ++active);
      try {
        return await status(id);
      } finally {
        active--;
      }
    };
    const home = await pair.restartHome();
    const owners = home.app.get(GitOwnerStore);
    await waitForValue(
      async () => projects.every((p) => owners.generation(p.projectId) === 1),
      10000,
      10,
    );
    expect(times.worktree).toHaveLength(projects.length);
    expect(times.build).toHaveLength(0);
    process.stdout.write(
      'SYNC_STARTUP ' +
        JSON.stringify({
          baseline,
          elapsedMs: Math.round(performance.now() - start),
          peak,
          worktree: summary(times.worktree),
        }) +
        '\n',
    );
  } finally {
    await pair.close();
  }
}, 30000);

it('completes cold setup and continues maintenance with delayed VM reads', async () => {
  const ms = 1000;
  const pair = await startWithIntervals(ms);
  try {
    const { projects, remote } = await seed(pair);
    const live = pair.home.app.get(RemoteLiveSyncService);
    const upkeep = pair.home.app.get(RemoteFileSyncService);
    const { counts, maintenance, peakSync } = instrument(pair, projects, true);
    await delay(ms + 1);
    const start = performance.now();
    for (const { projectId } of projects) live.start(projectId, remote.id);
    const snapshots: {
      round: number;
      setup: number[];
      maintenance: number[];
      pulls: number[];
      ownership: number[];
    }[] = [];
    for (const round of [8, 16, 24, 32]) {
      await delay(Math.max(1, start + round * ms - performance.now()));
      snapshots.push({
        round,
        setup: projects.map(({ projectId }) => Number(upkeep.upkeepState(projectId)?.done)),
        maintenance: projects.map(({ projectId }) => maintenance.get(projectId) ?? 0),
        pulls: projects.map((p) => p.pulls.length),
        ownership: projects.map((p) => p.ownership.length),
      });
    }
    for (const { projectId } of projects) expect(upkeep.upkeepState(projectId)?.problem).toBeNull();
    await Promise.all(projects.map((p) => live.stop(p.projectId)));
    await waitForValue(async () => counts.active === 0, ms);
    process.stdout.write(
      'SYNC_COLD ' + JSON.stringify({ snapshots, ...counts, peakSync: peakSync() }) + '\n',
    );
    expect(peakSync()).toBeLessThanOrEqual(3);
    expect(counts.errors).toBe(0);
    expect(counts.peak).toBeLessThanOrEqual(4);
    for (const [index, snapshot] of snapshots.entries()) {
      expect(snapshot.setup).toEqual(projects.map(() => 1));
      for (const field of ['maintenance', 'pulls', 'ownership'] as const) {
        expect(snapshot[field].every((n, i) => n > (snapshots[index - 1]?.[field][i] ?? 0))).toBe(
          true,
        );
      }
    }
  } finally {
    await pair.close();
  }
}, 60000);

it('removes a deleted child on the first successful pull after a queued outage', async () => {
  const ms = 1000;
  const pair = await startWithIntervals(ms);
  const { gate, release } = createGate();
  try {
    const { projects, remote } = await seed(pair, 4);
    const { home, host } = pair;
    const target = projects[0];
    const live = home.app.get(RemoteLiveSyncService);
    const health = home.app.get<RemoteHealthPort>(REMOTE_HEALTH_PORT);
    const client = home.app.get(RemoteHostClient);
    const changes = client.changes.bind(client);
    const child = home.sqlite.prepare('SELECT 1 FROM epics WHERE id=?');
    const held = new Set<string>();
    const flags: boolean[] = [];
    const seenBeforeDispatch: boolean[] = [];
    const seeded = new Set<string>();
    client.changes = async (...args) => {
      const [, id, options] = args;
      const present = Boolean(child.get(target.childId));
      const result = await changes(...args);
      if (id === target.projectId) {
        flags.push(options.full);
        seenBeforeDispatch.push(present);
      } else if (seeded.has(id)) {
        held.add(id);
        await gate;
      } else seeded.add(id);
      return result;
    };
    for (const { projectId } of projects) live.start(projectId, remote.id);
    await waitForValue(async () => projects.every((p) => child.get(p.childId)), 2 * ms, 10);
    expect(flags).toEqual([false]);
    await waitForValue(async () => held.size === 3, 2 * ms, 10);
    const before = await home.storage.getRemoteProjectBinding(target.projectId);
    // Route the fixture's health poll to a missing path while its host database stays writable.
    await home.storage.updateRemoteBaseUrl(remote.id, remote.baseUrl + '/offline');
    expect((await health.refresh(remote.id)).online).toBe(false);
    await host.storage.deleteEpic(target.childId);
    await delay(2 * ms);
    expect(health.getState(remote.id).online).toBe(false);
    expect(flags).toEqual([false]);
    expect(child.get(target.childId)).toBeDefined();
    expect((await home.storage.getRemoteProjectBinding(target.projectId))?.hostCursor).toBe(
      before?.hostCursor,
    );
    await home.storage.updateRemoteBaseUrl(remote.id, remote.baseUrl);
    expect((await health.refresh(remote.id)).online).toBe(true);
    release();
    await waitForValue(async () => flags.length >= 3, 3 * ms, 10);
    expect(flags.slice(1, 3)).toEqual([true, false]);
    expect(seenBeforeDispatch.slice(1, 3)).toEqual([true, false]);
    expect(child.get(target.childId)).toBeUndefined();
    expect(child.get(target.epicId)).toBeDefined();
    const after = await home.storage.getRemoteProjectBinding(target.projectId);
    expect(after?.syncError).toBeNull();
    expect(Date.parse(after!.hostCursor!)).toBeGreaterThan(Date.parse(before!.hostCursor!));
  } finally {
    release();
    await pair.close();
  }
}, 30000);
