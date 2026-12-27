import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { TestingModuleBuilder } from '@nestjs/testing';
import { createProductionFileSyncPaths } from '../../modules/file-sync/file-sync-paths';
import type { FileSyncPaths } from '../../modules/file-sync/file-sync-paths';
import { FileSyncService } from '../../modules/file-sync/file-sync.service';
import { SyncthingManager } from '../../modules/file-sync/syncthing-manager.service';
import {
  DEFAULT_GIT_COORDINATOR_TIMINGS,
  GIT_COORDINATOR_TIMINGS,
} from '../../modules/remotes/git-coordinator/git-coordinator.service';
import { GitCoordinatorStore } from '../../modules/remotes/git-coordinator/git-coordinator.store';
import type { GitCoordinatorRecord } from '../../modules/remotes/git-coordinator/git-coordinator.dto';
import { GitOwnerStore } from '../../modules/remotes/git-owner.store';
import {
  GIT_SHIM_HOME,
  GIT_SHIM_REFRESH_MS,
} from '../../modules/remotes/git-shim/git-shim-registry.service';
import {
  DEFAULT_HOME_GIT_HANDOVER_TIMINGS,
  HOME_GIT_HANDOVER_TIMINGS,
} from '../../modules/remotes/git-writes/home-git-handover.service';
import {
  DEFAULT_HOME_GIT_WRITE_TIMINGS,
  HOME_GIT_WRITE_TIMINGS,
} from '../../modules/remotes/git-writes/home-git-write.service';
import { HomeGitWriteStore } from '../../modules/remotes/git-writes/home-git-write.store';
import { HomeGitRecoveryService } from '../../modules/remotes/git-writes/home-git-recovery.service';
import { ensureProvider } from '../../modules/remotes/replica/__fixtures__/replica-seed';
import { RemoteFileSyncService } from '../../modules/remotes/sync/remote-file-sync.service';
import { RemoteLiveSyncService } from '../../modules/remotes/sync/remote-live-sync.service';
import type { Remote, RemoteOperation } from '../../modules/storage/models/domain.models';
import { WORKTREE_ON_VM } from '../../modules/worktrees/worktree-admission.service';
import { seedRemoteProject, type SeededRemoteProject } from './remote-project.fixture';
import { startTwoInstances, waitForValue, type TwoInstances } from './two-instance.fixture';

/**
 * A project connected between two booted DevChain apps over real Syncthing, with the real git
 * shim and supervisor on each side. Commands run as child processes with their own HOME, whose
 * pid file points the supervisor at that side's app. See docs/git-coordinator.md.
 */
export type Side = 'home' | 'vm';

export interface GitResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export interface RunningGit {
  child: ChildProcess;
  result: Promise<GitResult>;
}

export interface GitOwnershipPair {
  pair: TwoInstances;
  seed: SeededRemoteProject;
  projectId: string;
  remote: Remote;
  root(side: Side): string;
  /** Real Git without the shim, for setup and assertions. */
  real(side: Side, ...args: string[]): string;
  hasHeadCommit(side: Side, expected: string): boolean;
  /** Git through the shim, as an agent or a terminal on that side runs it. */
  /** `bypass` runs real Git the same way, for overhead comparisons. */
  start(side: Side, args: string[], options?: { stdin?: boolean; bypass?: boolean }): RunningGit;
  run(side: Side, ...args: string[]): Promise<GitResult>;
  write(side: Side, path: string, content: string): void;
  vm(): GitCoordinatorRecord;
  homeCache(): { owner: string; generation: number };
  /** Waits until the VM confirmed every home write; a home command returns before that. */
  confirmed(timeoutMs?: number, intervalMs?: number): Promise<void>;
  restartHome(): Promise<void>;
  restartHost(): Promise<void>;
  close(): Promise<void>;
}

const REPO = resolve(__dirname, '../../../../..');
const SUPERVISOR = join(REPO, 'scripts', 'lib', 'git-supervisor.js');
const IDENTITY = {
  GIT_AUTHOR_NAME: 'Owner Test',
  GIT_AUTHOR_EMAIL: 'owner@example.test',
  GIT_COMMITTER_NAME: 'Owner Test',
  GIT_COMMITTER_EMAIL: 'owner@example.test',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
};

export function syncthingBinary(): string | null {
  if (process.env.SYNCTHING_BIN) return process.env.SYNCTHING_BIN;
  try {
    return execFileSync('which', ['syncthing'], { encoding: 'utf8' }).trim() || null;
  } catch {
    return null;
  }
}

function pathsFor(dataDir: string): FileSyncPaths {
  return {
    ...createProductionFileSyncPaths(join(dataDir, 'home')),
    syncthingHome: () => join(dataDir, 'syncthing'),
    codeFolder: (project) => join(dataDir, 'projects', project.id),
  };
}

export async function startGitOwnership(
  options: {
    vmAcquireMs?: number;
    vmGraceMs?: number;
    homeWrites?: Partial<typeof DEFAULT_HOME_GIT_WRITE_TIMINGS>;
    homeHandover?: Partial<typeof DEFAULT_HOME_GIT_HANDOVER_TIMINGS>;
    recoverBackups?: boolean;
    /** Keep the default synchronization intervals when measuring Git latency. */
    benchmark?: boolean;
  } = {},
): Promise<GitOwnershipPair> {
  const configure = (builder: TestingModuleBuilder, instance: 'home' | 'host', dataDir: string) => {
    // The test writes each side's shim project list itself: both apps share one HOME here.
    builder.overrideProvider(GIT_SHIM_REFRESH_MS).useValue(0);
    builder.overrideProvider(WORKTREE_ON_VM).useValue(() => instance === 'host');
    builder
      .overrideProvider(GIT_SHIM_HOME)
      .useValue(
        join(
          dirname(dataDir),
          instance === 'home' ? 'shim-home' : 'shim-vm',
          '.devchain',
          'git-shim',
        ),
      );
    if (!options.recoverBackups)
      builder
        .overrideProvider(HomeGitRecoveryService)
        .useValue({ schedule: () => undefined, bindingWarnings: () => new Map() });
    if (instance === 'host')
      builder.overrideProvider(GIT_COORDINATOR_TIMINGS).useValue({
        ...DEFAULT_GIT_COORDINATOR_TIMINGS,
        pollMs: 200,
        acquireMs: options.vmAcquireMs ?? 3_000,
        graceMs: options.vmGraceMs ?? DEFAULT_GIT_COORDINATOR_TIMINGS.graceMs,
        gcMs: Infinity,
      });
    else {
      builder.overrideProvider(HOME_GIT_WRITE_TIMINGS).useValue({
        ...DEFAULT_HOME_GIT_WRITE_TIMINGS,
        stepDownPollMs: 300,
        ...options.homeWrites,
      });
      if (options.homeHandover) {
        builder.overrideProvider(HOME_GIT_HANDOVER_TIMINGS).useValue({
          ...DEFAULT_HOME_GIT_HANDOVER_TIMINGS,
          ...options.homeHandover,
        });
      }
    }
    return builder;
  };
  const pair = await startTwoInstances({
    fastSyncthingPulls: !options.benchmark,
    syncIntervalMs: options.benchmark ? undefined : 1_000,
    fileSyncPaths: (_name, dataDir) => pathsFor(dataDir),
    configureModule: configure,
  });
  try {
    const seed = seedRemoteProject(pair.home.sqlite);
    const projectId = seed.projectId;
    ensureProvider(pair.host.sqlite, 'host-claude', seed.providerName, null);
    const remote = await pair.registerRemote('vm-1');
    await waitForValue(
      async () =>
        [pair.home, pair.host].every((i) => i.app.get(SyncthingManager).getConnection() !== null),
      30_000,
    );
    await waitForValue(async () => {
      const list = (await (await fetch(`${pair.home.url}/api/remotes`)).json()) as {
        items: { id: string; online: boolean }[];
      };
      return list.items.find((item) => item.id === remote.id)?.online;
    }, 30_000);

    const root = (side: Side) =>
      join((side === 'home' ? pair.home : pair.host).dataDir, 'projects', projectId);
    const real = (side: Side, ...args: string[]) =>
      execFileSync('git', ['-C', root(side), ...args], {
        encoding: 'utf8',
        env: { ...process.env, ...IDENTITY, DEVCHAIN_GIT_BYPASS: '1' },
      }).trim();
    const write = (side: Side, path: string, content: string) => {
      mkdirSync(join(root(side), path, '..'), { recursive: true });
      writeFileSync(join(root(side), path), content);
    };

    mkdirSync(root('home'), { recursive: true });
    real('home', 'init', '-q', '-b', 'main');
    real('home', 'config', 'commit.gpgsign', 'false');
    // Lane commits run inside the apps, without the test's identity environment.
    real('home', 'config', 'user.name', IDENTITY.GIT_AUTHOR_NAME);
    real('home', 'config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL);
    write('home', 'a.txt', 'one\ntwo\nthree\n');
    real('home', 'add', '.');
    real('home', 'commit', '-qm', 'base');
    pair.home.sqlite
      .prepare('UPDATE projects SET root_path = ? WHERE id = ?')
      .run(root('home'), projectId);
    await runOperation(pair, remote.id, projectId, 'attach');
    // Lanes run Git in the project root, which on this one machine differs per side.
    pair.host.sqlite
      .prepare('UPDATE projects SET root_path = ? WHERE id = ?')
      .run(root('vm'), projectId);
    // A branch ref can arrive before its commit object in a separate transfer.
    const hasHeadCommit = (side: Side, expected: string) => {
      try {
        return real(side, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}') === expected;
      } catch {
        return false;
      }
    };
    const initialHead = real('home', 'rev-parse', 'HEAD');
    await waitForValue(async () => hasHeadCommit('vm', initialHead), 30_000);
    // Let the initial layout settle before a scenario starts its own Git operations.
    const upkeep = pair.home.app.get(RemoteFileSyncService);
    const live = pair.home.app.get(RemoteLiveSyncService);
    await waitForValue(async () => {
      // Drive the real upkeep pass now instead of waiting for the periodic pull.
      if (!upkeep.upkeepState(projectId)?.done) await live.syncNow(projectId);
      if (!upkeep.upkeepState(projectId)?.done) return false;
      for (const instance of [pair.home, pair.host])
        for (const kind of ['code', 'git'])
          if (
            (await instance.app.get(FileSyncService).folderConfiguration(`${kind}:${projectId}`))
              .paused
          )
            return false;
      return true;
    }, 60_000);
    const vm = () => pair.host.app.get(GitCoordinatorStore).read(projectId);
    const homeCache = () => {
      const owners = pair.home.app.get(GitOwnerStore);
      return { owner: owners.get(projectId), generation: owners.generation(projectId) };
    };

    const sideHome = (side: Side) => join(pair.rootDir, `shim-${side}`);
    const shimHome = (side: Side) => join(sideHome(side), '.devchain', 'git-shim');
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const pidFile = (side: Side) => {
      const instance = side === 'home' ? pair.home : pair.host;
      writeFileSync(
        join(sideHome(side), '.devchain', 'devchain.pid'),
        JSON.stringify({
          pid: process.pid,
          port: Number(new URL(instance.url).port),
          host: '127.0.0.1',
        }),
      );
    };
    for (const side of ['home', 'vm'] as const) {
      mkdirSync(join(shimHome(side), 'state'), { recursive: true });
      pidFile(side);
      execFileSync(process.execPath, [
        '-e',
        `require(${JSON.stringify(join(REPO, 'scripts', 'lib', 'git-shim.js'))}).installShim(JSON.parse(process.argv[1]))`,
        JSON.stringify({
          home: shimHome(side),
          realGit,
          supervisor: SUPERVISOR,
          node: process.execPath,
        }),
      ]);
      const state = join(shimHome(side), 'state', projectId);
      writeFileSync(
        join(shimHome(side), 'projects.sh'),
        `case $devchain_common in\n  '${realpathSync(join(root(side), '.git'))}') devchain_project='${projectId}' devchain_side=${side} devchain_remote='${side === 'home' ? 'vm-1' : 'home-pc'}' devchain_state='${state}' ;;\nesac\n`,
      );
    }
    // The shim reads the owner only to choose read locks and the fetch skip.
    const writeState = (side: Side) => {
      const { owner, generation } = side === 'vm' ? vm() : homeCache();
      writeFileSync(join(shimHome(side), 'state', projectId), `${owner} ${generation}\n`);
    };

    const start = (
      side: Side,
      args: string[],
      startOptions: { stdin?: boolean; bypass?: boolean } = {},
    ) => {
      // A stopped app leaves its side's last state, as the shim would see it.
      const instance = side === 'home' ? pair.home : pair.host;
      if (!instance.isClosed()) writeState(side);
      const child = spawn(
        startOptions.bypass ? realGit : join(shimHome(side), 'bin', 'git'),
        args,
        {
          cwd: root(side),
          env: {
            ...process.env,
            ...IDENTITY,
            HOME: sideHome(side),
            PATH: `${join(shimHome(side), 'bin')}:${process.env.PATH}`,
          },
          stdio: [startOptions.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout!.on('data', (chunk) => (stdout += chunk));
      child.stderr!.on('data', (chunk) => (stderr += chunk));
      const result = new Promise<GitResult>((done) =>
        child.on('close', (code, signal) => done({ code, signal, stdout, stderr })),
      );
      return { child, result };
    };

    return {
      pair,
      seed,
      projectId,
      remote,
      root,
      real,
      hasHeadCommit,
      start,
      run: (side, ...args) => start(side, args).result,
      write,
      vm,
      homeCache,
      confirmed: async (timeoutMs = 30_000, intervalMs) => {
        await waitForValue(
          async () =>
            pair.home.app.get(HomeGitWriteStore).list().length === 0 &&
            Object.keys(vm().homeWrites).length === 0,
          timeoutMs,
          intervalMs,
        );
      },
      restartHome: async () => {
        await pair.restartHome();
        pidFile('home');
      },
      restartHost: async () => {
        await pair.restartHost();
      },
      close: () => pair.close(),
    };
  } catch (error) {
    await pair.close();
    throw error;
  }
}

async function runOperation(
  pair: TwoInstances,
  remoteId: string,
  projectId: string,
  kind: 'attach' | 'detach',
): Promise<RemoteOperation> {
  const started = await fetch(`${pair.home.url}/api/remotes/${remoteId}/${kind}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ projectId }),
  });
  if (started.status !== 202) throw new Error(`${kind} refused: ${await started.text()}`);
  const { id } = (await started.json()) as RemoteOperation;
  let last: RemoteOperation | undefined;
  try {
    return await waitForValue(async () => {
      const operation = (await (
        await fetch(`${pair.home.url}/api/remotes/operations/${id}`)
      ).json()) as RemoteOperation;
      last = operation;
      if (operation.state === 'failed')
        throw new Error(`${kind} failed: ${JSON.stringify(operation.steps)}`);
      return operation.state === 'done' ? operation : null;
    }, 90_000);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith('Condition not met')) throw error;
    throw new Error(`${kind}: ${error.message}\n${await describeStall(pair, last)}`, {
      cause: error,
    });
  }
}

interface SyncFolderStatus {
  state: string;
  needTotalItems: number;
  errors: number;
  pullErrors: number;
  error?: string;
  watchError?: string;
}

/**
 * What a timed-out operation was waiting for: its steps, and both Syncthing instances. Device IDs
 * and API keys are cut out, and a part that cannot be read says so instead of hiding the timeout.
 */
async function describeStall(
  pair: TwoInstances,
  operation: RemoteOperation | undefined,
): Promise<string> {
  const lines = ['Operation steps:'];
  for (const step of operation?.steps ?? []) {
    const failure = step.error ? ` error=${step.error.message}` : '';
    lines.push(`  ${step.id} ${step.state} started=${step.startedAt ?? '-'}${failure}`);
  }
  const deviceIds: string[] = [];
  for (const [side, instance] of [
    ['home', pair.home],
    ['vm', pair.host],
  ] as const) {
    lines.push(`Syncthing folders (${side}):`);
    try {
      const { client } = instance.app.get(SyncthingManager).getConnection()!;
      const get = async <T>(path: string) => (await client.request('GET', path)) as T;
      for (const device of await get<{ deviceID: string }[]>('/rest/config/devices'))
        deviceIds.push(device.deviceID, device.deviceID.slice(0, 7));
      const scans = await get<Record<string, { lastScan: string }>>('/rest/stats/folder');
      for (const folder of await get<{ id: string; type: string; paused: boolean }[]>(
        '/rest/config/folders',
      )) {
        const status = await get<SyncFolderStatus>(
          `/rest/db/status?folder=${encodeURIComponent(folder.id)}`,
        );
        lines.push(
          `  ${folder.id} ${folder.type}${folder.paused ? ' paused' : ''} state=${status.state}` +
            ` need=${status.needTotalItems} errors=${status.errors}` +
            ` pullErrors=${status.pullErrors} lastScan=${scans[folder.id]?.lastScan ?? '-'}` +
            (status.error ? ` error=${status.error}` : '') +
            (status.watchError ? ` watchError=${status.watchError}` : ''),
        );
      }
    } catch (error) {
      lines.push(`  not readable: ${(error as Error).message}`);
    }
    lines.push(`Syncthing log (${side}), last 20 lines:`);
    try {
      const log = readFileSync(
        join(pathsFor(instance.dataDir).syncthingHome(), 'syncthing.log'),
        'utf8',
      );
      lines.push(...log.trimEnd().split('\n').slice(-20));
    } catch (error) {
      lines.push(`  not readable: ${(error as Error).message}`);
    }
  }
  let report = lines.join('\n');
  for (const id of deviceIds) report = report.split(id).join('<device>');
  return report
    .replace(/[A-Z2-7]{7}(-[A-Z2-7]{7}){7}/g, '<device>')
    .replace(/\b(device(?:ID)?=)\S+/gi, '$1<device>')
    .replace(/\b[0-9a-f]{48}\b/gi, '<key>');
}

/** The FileSyncService of one side, for folder type assertions. */
export function folderType(pair: GitOwnershipPair, side: Side, kind: 'code' | 'git') {
  const instance = side === 'home' ? pair.pair.home : pair.pair.host;
  return instance.app
    .get(FileSyncService)
    .folderConfiguration(`${kind}:${pair.projectId}`)
    .then((config) => config.type);
}
