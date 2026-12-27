import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { holdTransactionAdmission } from './transaction-admission.helper';
import type { ProjectReplicaV1 } from '@devchain/shared';
import { startTwoInstances, type TwoInstances } from './two-instance.fixture';
import { resetEnvConfig } from '../config/env.config';
import { VM_DESTROY_FENCE_PATH } from '../config/vm-destroy-fence';
import { HostHelperService } from '../../modules/remotes/host/host-helper.service';
import { VmProvidersService } from '../../modules/vm-providers/vm-providers.service';
import { ProviderAuthWritebackService } from '../../modules/provider-auth/provider-auth-writeback.service';
import { RemoteOperationRunner } from '../../modules/remotes/operations/remote-operation.runner';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { HostSharedVmStore } from '../../modules/remotes/host/host-shared-vm.store';
import { ProjectChangeJournal } from '../../modules/project-changes/project-change-journal';
import { RemoteHealthService } from '../../modules/remotes/services/remote-health.service';

const KEY = `dck_${'s'.repeat(43)}`;

export type ImportOrder = 'at-lock' | 'after-lock' | 'fence-first';

interface ImportResult {
  committed: boolean;
  code?: string;
  message?: string;
}

/** Four real app/storage graphs: two homes and two VM instances. The shared key
 * keeps authentication out of this ordering fixture (separate tests own keys).
 * Only Proxmox, the privileged fence filesystem and normal OS boundaries differ. */
export class SharedVmGuardFixture {
  alice!: TwoInstances;
  bob!: TwoInstances;
  aliceRemoteId!: string;
  bobRemoteId!: string;
  fenceFile!: string;
  private onPull?: () => Promise<void>;
  private onFence?: () => Promise<void>;
  readonly deletions: string[] = [];
  countDb!: Database.Database;
  private stopImport?: () => Promise<void>;

  async start(): Promise<void> {
    const options = {
      claimedHost: { key: KEY },
      healthIntervalMs: 600_000,
      syncIntervalMs: 600_000,
    };
    this.alice = await startTwoInstances(options);
    this.bob = await startTwoInstances({
      ...options,
      configureModule: (builder, instance, dataDir) => {
        if (instance !== 'host') return builder;
        // A dedicated real connection lets the busy-bound test constrain only the
        // producer, while unrelated app background writes keep their normal bound.
        this.countDb = new Database(join(dataDir, 'devchain.db'));
        return builder
          .overrideProvider(HostSharedVmStore)
          .useValue(new HostSharedVmStore(drizzle(this.countDb), new ProjectChangeJournal()));
      },
    });
    // Both pairs share env, as documented by the base fixture. Only the owner
    // serves roster/Notify here; count/inbox use each VM instance's own SQLite.
    const root = join(this.alice.rootDir, 'claim-etc');
    const claimHome = join(this.alice.rootDir, 'claim-home');
    const claim = (userName: string, port: number) => ({
      userName,
      port,
      version: '0.25.0',
      homePath: claimHome,
    });
    fs.writeFileSync(
      join(root, 'claim.json'),
      JSON.stringify(claim('alice', Number(new URL(this.alice.host.url).port))),
    );
    fs.mkdirSync(join(root, 'instances', 'bob'), { recursive: true });
    fs.writeFileSync(
      join(root, 'instances', 'bob', 'claim.json'),
      JSON.stringify(claim('bob', Number(new URL(this.bob.host.url).port))),
    );
    process.env.DEVCHAIN_HOST_ETC_DIR = root;
    resetEnvConfig();
    for (const pair of [this.alice, this.bob]) pair.hostApiKey!.setSeenPeerAddress('127.0.0.1');
    this.fenceFile = join(root, 'fence.json');
    const read = fs.readFileSync;
    jest
      .spyOn(fs, 'readFileSync')
      .mockImplementation(((file: fs.PathOrFileDescriptor, ...args: unknown[]) =>
        Reflect.apply(read, fs, [
          file === VM_DESTROY_FENCE_PATH ? this.fenceFile : file,
          ...args,
        ])) as typeof fs.readFileSync);
    jest
      .spyOn(this.alice.host.app.get(HostHelperService), 'destroyFence')
      .mockImplementation(async (mode, operationId) => {
        if (mode === 'clear') {
          fs.rmSync(this.fenceFile, { force: true });
          return { fence: null };
        }
        const fence = {
          ownerUser: 'alice',
          operationId,
          expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        };
        fs.writeFileSync(this.fenceFile, JSON.stringify(fence));
        await this.onFence?.();
        return { fence };
      });
    this.aliceRemoteId = (await this.alice.registerRemote('owner VM')).id;
    this.bobRemoteId = (await this.bob.registerRemote('bob instance')).id;
    const connection = await this.alice.home.storage.createVmProviderConnection({
      kind: 'proxmox',
      name: 'fixture',
      apiUrl: 'https://pve.invalid',
      node: 'node',
      pool: 'devchain',
      storage: 'local',
      imageStorage: 'local',
      bridge: 'vmbr0',
      vmidMin: 100,
      vmidMax: 200,
      namePrefix: 'dc-',
      tag: 'devchain',
      sslFingerprint: 'a'.repeat(64),
      tokenId: 'fixture!token',
      tokenSecret: 'fixture-token',
    });
    this.alice.home.sqlite
      .prepare(
        "UPDATE remotes SET kind='proxmox',vm_provider_connection_id=?,vm_identity=?,vm_spec_json=? WHERE id=?",
      )
      .run(
        connection.id,
        '12345678-1234-1234-1234-123456789abc',
        JSON.stringify({ cores: 2, memory: 4096, disk: 16 }),
        this.aliceRemoteId,
      );
    for (const [pair, remoteId, user] of [
      [this.alice, this.aliceRemoteId, 'alice'],
      [this.bob, this.bobRemoteId, 'bob'],
    ] as const) {
      const identity = await pair.home.storage.createRemoteOperation({
        kind: 'claim',
        remoteId,
        projectId: null,
        details: { userName: user },
        steps: [],
      });
      // Drain registration-triggered polls before arming the import race. The
      // long timer interval keeps only the explicit final roster in that window.
      await this.alice.home.app.get(RemoteHealthService).refresh(this.aliceRemoteId);
      await this.bob.home.app.get(RemoteHealthService).refresh(this.bobRemoteId);
      await pair.home.storage.updateRemoteOperation(identity.id, { state: 'done' });
    }
    jest.spyOn(this.alice.home.app.get(VmProvidersService), 'forConnection').mockResolvedValue({
      getOwnedVm: async () => ({ name: 'dc-owner' }),
      assertOwnedVmIdentity: async () => 101,
      confirmsVmIdle: async () => true,
      destroyVm: async (identity: string) => {
        this.deletions.push(identity);
        throw new Error('Fixture Proxmox declined deletion');
      },
    } as never);
    jest
      .spyOn(this.alice.home.app.get(ProviderAuthWritebackService), 'pullFamiliesNow')
      .mockImplementation(async () => {
        await this.onPull?.();
        return { pulled: true, families: [] };
      });
  }

  async importOnBob(replica: ProjectReplicaV1, order: ImportOrder) {
    const startedAt = Date.now();
    const phases: Array<{ phase: string; elapsedMs: number }> = [];
    const mark = (phase: string) => phases.push({ phase, elapsedMs: Date.now() - startedAt });
    const gate = this.observeCount(order, mark);
    const worker = new Worker(join(__dirname, 'shared-vm-import.worker.cjs'), {
      workerData: {
        appRoot: resolve(__dirname, '../../..'),
        database: join(this.bob.host.dataDir, 'devchain.db'),
        fenceFile: this.fenceFile,
        replica,
        pause: order !== 'fence-first',
        gate: gate.buffer,
      },
    });

    let ready!: (ok: boolean) => void;
    let admit!: (ok: boolean) => void;
    const initialized = new Promise<boolean>((resolve) => (ready = resolve));
    const admitted = new Promise<boolean>((resolve) => (admit = resolve));
    let background: ReturnType<typeof holdTransactionAdmission> | undefined;
    let finished = false;
    const done = new Promise<ImportResult>((resolve) => {
      const finish = (result: ImportResult) => {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        mark('done');
        ready(false);
        admit(false);
        resolve(result);
      };
      const fail = (code: string, message: string) => finish({ committed: false, code, message });
      this.stopImport = async () => {
        fail('WORKER_STOPPED', 'Fixture closed before completion');
        await done;
      };
      const timeout = setTimeout(
        () => fail('WORKER_TIMEOUT', 'Import worker exceeded its budget'),
        20_000,
      );
      worker.on(
        'message',
        (message: { phase: 'ready' | 'admitted' } | ({ phase: 'done' } & ImportResult)) => {
          if (finished) return;
          if (message.phase === 'done') return finish(message);
          mark(message.phase);
          if (message.phase === 'ready') ready(true);
          if (message.phase === 'admitted') {
            gate.hold();
            admit(true);
          }
        },
      );
      worker.once('error', (error: NodeJS.ErrnoException) =>
        fail(error.code ?? 'WORKER_ERROR', 'Import worker crashed'),
      );
      worker.once('exit', (code) => fail('WORKER_EXIT', `Worker exited early (${code})`));
    }).finally(async () => {
      gate.release();
      try {
        await worker.terminate();
      } finally {
        background?.release();
        await background?.held;
      }
    });
    const report = async () => ({ result: await done, phases, countStatuses: gate.countStatuses });
    if (!(await initialized)) throw new Error(JSON.stringify(await report()));

    // Background polls on Bob's main client can block the event loop in BEGIN
    // IMMEDIATE while the worker waits for this same thread to serve the count.
    // The challenged count has its own connection and admission queue.
    const start = () => {
      if (finished) return;
      background = holdTransactionAdmission(this.bob.host.sqlite);
      mark('start');
      worker.postMessage('start');
    };
    if (order !== 'fence-first') {
      this.onPull = async () => {
        // The operation saves the logins again right before the delete.
        this.onPull = undefined;
        start();
        if (!(await admitted)) throw new Error(JSON.stringify(await report()));
      };
    }
    this.onFence = async () => {
      mark('fence');
      if (order === 'fence-first') {
        start();
        await done;
      }
    };

    return report;
  }

  private observeCount(order: ImportOrder, mark: (phase: string) => void) {
    const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    let holding = false;
    const release = () => {
      holding = false;
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
    };

    const countStatuses: Array<number | 'fetch failed'> = [];
    // Record the response received by the roster. A server-side finish alone
    // can't distinguish a delivered 503 from an expired peer deadline.
    const fetch = globalThis.fetch;
    const countUrl = `${this.bob.host.url}/api/host/shared-vm/connected-count`;
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (url !== countUrl || !fs.existsSync(this.fenceFile)) return fetch(url, init);
      try {
        const response = await fetch(url, init);
        countStatuses.push(response.status);
        return response;
      } catch (error) {
        countStatuses.push('fetch failed');
        throw error;
      }
    });
    const exec = this.countDb.exec;
    jest.spyOn(this.countDb, 'exec').mockImplementation((sql) => {
      if (!holding || sql !== 'BEGIN IMMEDIATE') return Reflect.apply(exec, this.countDb, [sql]);
      try {
        if (!fs.existsSync(this.fenceFile)) throw new Error('Count attempted before owner fence');
        mark('lock');
        if (order === 'at-lock') release();
        return Reflect.apply(exec, this.countDb, [sql]);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'SQLITE_BUSY') mark('SQLITE_BUSY');
        throw error;
      } finally {
        if (holding) release();
      }
    });
    const prepare = this.countDb.prepare;
    jest.spyOn(this.countDb, 'prepare').mockImplementation(((sql: string) => {
      const statement = Reflect.apply(prepare, this.countDb, [sql]);
      if (sql === 'SELECT id FROM projects WHERE is_template = 0') {
        const all = statement.all;
        statement.all = (...args: unknown[]) => {
          try {
            return Reflect.apply(all, statement, args);
          } finally {
            // A plain SELECT must capture its stale WAL snapshot before release.
            if (holding) {
              mark('plain-select');
              release();
            }
          }
        };
      }
      return statement;
    }) as Database.Database['prepare']);
    return {
      buffer: gate.buffer,
      hold: () => {
        holding = true;
      },
      release,
      countStatuses,
    };
  }

  async settle(id: string): Promise<void> {
    await this.alice.home.app.get(RemoteOperationRunner).whenIdle(id);
  }

  async close(): Promise<void> {
    await this.stopImport?.();
    jest.restoreAllMocks();
    await this.bob?.host.close();
    this.countDb?.close();
    await this.bob?.close();
    await this.alice?.close();
  }
}
