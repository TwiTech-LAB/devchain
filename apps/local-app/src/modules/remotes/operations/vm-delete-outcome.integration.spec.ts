// The real runner, provider and Proxmox client against an HTTPS Proxmox: only they together show how
// many stop and delete requests Proxmox gets when an answer is lost.
import type Database from 'better-sqlite3';
import { ProxmoxClient } from '@devchain/proxmox-client';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeProxmoxServer, type ProxmoxReply } from '../../../common/test/fake-proxmox.server';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import type { PullFamiliesResult } from '../../provider-auth/provider-auth-writeback.service';
import { IntegrationCredentialCipher } from '../../storage/local/integration-credential-cipher';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import type { RemoteOperation } from '../../storage/models/domain.models';
import { ProxmoxVmLifecycleService } from '../../vm-providers/proxmox-vm-lifecycle.service';
import { VmProvidersService } from '../../vm-providers/vm-providers.service';
import type { SharedVmRetryConfirmation } from '../dtos/shared-vm.dto';
import { homeIdentity } from '../home-identity';
import { RemoteSharedVmService } from '../services/remote-shared-vm.service';
import { RemoteSharedVmStore } from '../services/remote-shared-vm.store';
import { CreateVmOperation } from './create-vm.operation';
import { DestroyVmOperation } from './destroy-vm.operation';
import { RemoteOperationRunner } from './remote-operation.runner';
import { RemoteOperationsService } from './remote-operations.service';
import { ResetVmOperation } from './reset-vm.operation';
import { VmOperationsService } from './vm-operations.service';

jest.mock('node:os', () => ({
  ...jest.requireActual('node:os'),
  userInfo: () => ({ username: 'alice' }),
  homedir: () => '/home/alice',
}));

const VMID = 101;
const IDENTITY = '00000000-0000-4000-8000-000000000101';
const UNKNOWN = 'VM_DELETE_OUTCOME_UNKNOWN';
const WAY_ON = (action: string) =>
  `Look at the task history of this VM in Proxmox. ${action} checks the outcome again and sends nothing while it is unknown. If you delete the VM in Proxmox, ${action} finishes this operation.`;
const MINUTE = 60_000;

type Kind = 'stop' | 'delete';

describe('Reset and Destroy after a stop or delete request with an open outcome', () => {
  let proxmox: FakeProxmoxServer;
  let sqlite: Database.Database;
  let directory: string;
  let storage: LocalStorageService;
  let client: ProxmoxClient;
  let runner: RemoteOperationRunner;
  let runners: RemoteOperationRunner[];
  let newRunner: () => RemoteOperationRunner;
  let operations: RemoteOperationsService;
  let vmOperations: VmOperationsService;
  let remoteId: string;
  let connectionId: string;
  let clock: number;
  /** Whether DevChain on the VM answers the login read; the fence and the roster are separate. */
  let loginsAnswer: boolean;
  let reads: number;
  const published = new Map<string, RemoteOperation>();

  const vm = () => proxmox.vms.get(VMID);
  /** The stop and delete requests that Proxmox got. */
  const requests = () =>
    proxmox.calls.flatMap(({ method, path }) =>
      method === 'POST' && path.endsWith('/status/stop')
        ? ['stop']
        : method === 'DELETE'
          ? ['delete']
          : [],
    );
  const isRequest = (kind: Kind, { method, path }: { method: string; path: string }) =>
    kind === 'stop' ? path.endsWith('/status/stop') : method === 'DELETE';
  const isTaskList = ({ path }: { path: string }) => path.startsWith('/nodes/hw/tasks?');
  const isTaskStatus = ({ path }: { path: string }) => path.startsWith('/nodes/hw/tasks/');
  /** Answers the first matching request once. */
  const once = (
    matches: (call: { method: string; path: string }) => boolean,
    answer: () => Promise<ProxmoxReply | 'drop'> | ProxmoxReply | 'drop',
  ) => {
    proxmox.intercept = async (call) => {
      if (!matches(call)) return undefined;
      proxmox.intercept = null;
      return answer();
    };
  };
  /** Proxmox accepts the request and runs its task, but its answer does not say so. */
  const loseAnswer = (
    kind: Kind,
    task: { hidden?: boolean; exit?: string | null } = {},
    answer: ProxmoxReply | 'drop' = 'drop',
  ) =>
    once(
      (call) => isRequest(kind, call),
      () => {
        proxmox.addTask(kind === 'stop' ? 'qmstop' : 'qmdestroy', VMID, { exit: null, ...task });
        return answer;
      },
    );
  const lostTask = (kind: Kind) =>
    proxmox.tasks.find(({ type }) => type === (kind === 'stop' ? 'qmstop' : 'qmdestroy'))!;
  const settle = async ({ id }: { id: string }, by = runner): Promise<RemoteOperation> => {
    await by.whenIdle(id);
    return storage.getRemoteOperation(id).catch(() => published.get(id)!);
  };
  const failure = ({ steps }: RemoteOperation) =>
    steps.find(({ state }) => state === 'failed')?.error ?? null;
  const starts: Array<[string, (force?: boolean) => Promise<RemoteOperation>]> = [
    ['Destroy', (force = false) => vmOperations.destroy(remoteId, { force } as never)],
    [
      'Reset',
      (force = false) => vmOperations.reset(remoteId, { force, providerAuth: {} } as never),
    ],
  ];
  const run = async (start: (force?: boolean) => Promise<RemoteOperation>, force = false) =>
    settle(await start(force));
  const retry = async ({ id }: { id: string }, confirm?: SharedVmRetryConfirmation) =>
    settle(await operations.retry(id, undefined, undefined, confirm));
  /** What the user confirms for a VM that is off and cannot name its other users. */
  const offline = {
    forceOccupied: true,
    confirmedOccupancy: { unavailable: true, instances: [] },
  } as SharedVmRetryConfirmation;
  const stopHome = () => {
    runner.onApplicationShutdown();
    runner = newRunner();
    (operations as unknown as { runner: RemoteOperationRunner }).runner = runner;
    (vmOperations as unknown as { runner: RemoteOperationRunner }).runner = runner;
  };
  const restart = async (operation: { id: string }) => {
    await runner.onApplicationBootstrap();
    return settle(operation);
  };
  /** Runs until `reached` resolves, and ends this DevChain before the step can save its result. */
  const crashAt = async (start: () => Promise<RemoteOperation>, reached: Promise<void>) => {
    const operation = await start();
    await reached;
    const ended = runner;
    stopHome();
    return { operation, ended: () => ended.whenIdle(operation.id) };
  };
  const expectUnknown = (operation: RemoteOperation, kind = 'delete', action = 'Retry') => {
    expect(failure(operation)?.code).toBe(UNKNOWN);
    const text = failure(operation)!.message;
    expect(text).toContain(`what happened to its last ${kind} request`);
    expect(text).toContain('did not send a request again');
    expect(text).toContain(WAY_ON(action));
    expect(text).not.toMatch(/UPID|exactly once/);
  };
  const setDetails = async (
    id: string,
    change: (details: Record<string, unknown>) => void,
    data: Partial<Pick<RemoteOperation, 'steps' | 'state'>> = {},
  ) => {
    const { details } = await storage.getRemoteOperation(id);
    change(details);
    return storage.updateRemoteOperation(id, { details, ...data });
  };

  beforeAll(async () => {
    proxmox = new FakeProxmoxServer();
    await proxmox.listen();
  });
  afterAll(() => proxmox.close());

  beforeEach(async () => {
    const wait = global.setTimeout;
    // The poll of a running task; the short timeout of the client stays real.
    jest
      .spyOn(global, 'setTimeout')
      .mockImplementation(((work: () => void, ms?: number, ...args: []) =>
        wait(work, ms === 2000 ? 2 : ms, ...args)) as never);
    clock = 0;
    const now = Date.now;
    jest.spyOn(Date, 'now').mockImplementation(() => now() + clock);

    proxmox.calls.length = 0;
    proxmox.tasks.length = 0;
    proxmox.tokenId = 'devchain@pve!agent';
    proxmox.nodeAudit = false;
    proxmox.holdTasks = false;
    proxmox.intercept = null;
    proxmox.vms.set(VMID, {
      ...proxmox.vms.get(199)!,
      vmid: VMID,
      name: 'devchain-a',
      tags: 'devchain',
      pool: 'devchain',
      status: 'running',
      smbios1: `uuid=${IDENTITY}`,
    });

    directory = mkdtempSync(join(tmpdir(), 'devchain-vm-outcome-'));
    const database = createTestDatabase();
    sqlite = database.sqlite;
    storage = new LocalStorageService(
      database.db,
      new IntegrationCredentialCipher({ secretDirectory: directory, machineIdentity: 'test:u' }),
    );
    const connection = await storage.createVmProviderConnection({
      kind: 'proxmox',
      name: 'Lab',
      apiUrl: proxmox.origin,
      node: 'hw',
      pool: 'devchain',
      storage: 'local-lvm',
      imageStorage: 'local',
      bridge: 'vmbr0',
      vmidMin: 100,
      vmidMax: 198,
      namePrefix: 'devchain-',
      tag: 'devchain',
      sslFingerprint: proxmox.fingerprint,
      caPem: proxmox.caPem,
      tokenId: proxmox.tokenId,
      tokenSecret: proxmox.tokenSecret,
    });
    connectionId = connection.id;
    ({ id: remoteId } = await storage.createRemote({
      name: 'vm-a',
      kind: 'proxmox',
      baseUrl: 'https://vm-a.example:3000',
      vmProviderConnectionId: connection.id,
      vmIdentity: IDENTITY,
      vmSpec: { cores: 2, memory: 4096, disk: 30 },
    }));

    client = new ProxmoxClient({ requestTimeoutMs: 400, maxResponseBytes: 1024 * 1024 });
    const providers = new VmProvidersService(storage, {} as never, client);
    const lifecycle = new ProxmoxVmLifecycleService(storage, client, providers);
    loginsAnswer = true;
    reads = 0;
    const writeback = {
      pullFamiliesNow: async (): Promise<PullFamiliesResult> => {
        reads += 1;
        return { pulled: loginsAnswer && vm()?.status === 'running', families: [] };
      },
    } as never;
    const answers = <T>(value: T) => {
      if (vm()?.status !== 'running') throw new Error('The VM is off');
      return value;
    };
    const host = {
      sharedVmFence: async () => answers({ fence: null }),
      sharedVmRoster: async () =>
        answers({
          instances: [
            {
              user: homeIdentity().user,
              port: 3000,
              version: null,
              connectedCount: 0,
              connectedProjectIds: [],
            },
          ],
        }),
      sharedVmNotify: async () => ({ results: [] }),
    } as never;
    const sharedVm = new RemoteSharedVmService(storage, host, new RemoteSharedVmStore(database.db));
    const none = {} as never;
    const claim = {
      steps: [],
      rollback: async () => undefined,
      retryFrom: () => null,
      forget: () => undefined,
    } as never;
    const create = new CreateVmOperation(storage, lifecycle, providers, claim, host);
    // The steps after the delete are not the subject here.
    const noSteps = {
      steps: [],
      stepsFor: () => [],
      retryFrom: () => null,
      rollbackNewVm: async () => undefined,
      interrupt: async () => undefined,
      forget: () => undefined,
    } as never;
    const reset = new ResetVmOperation(
      storage,
      providers,
      writeback,
      noSteps,
      noSteps,
      noSteps,
      { deleteRemote: () => undefined } as never,
      none,
      sharedVm,
      { keepBeforeReset: async () => 'unreadable', forgetVersion: () => undefined } as never,
    );
    const destroy = new DestroyVmOperation(storage, providers, writeback, lifecycle, sharedVm);
    runners = [];
    newRunner = () => {
      const created = new RemoteOperationRunner(
        storage,
        {
          broadcastEvent: (_topic: string, _type: string, payload: RemoteOperation) =>
            published.set(payload.id, payload),
        } as never,
        { kind: 'attach' } as never,
        { kind: 'detach' } as never,
        { kind: 'claim' } as never,
        { kind: 'update_host' } as never,
        create,
        reset,
        destroy,
      );
      runners.push(created);
      return created;
    };
    runner = newRunner();
    const vault = { familiesOfRemote: async () => [], get: async () => null } as never;
    operations = new RemoteOperationsService(
      storage,
      runner,
      none,
      vault,
      { isSupported: () => true, getSupportedProviders: () => [] } as never,
      none,
      none,
      none,
      none,
      none,
      none,
      host,
      none,
    );
    vmOperations = new VmOperationsService(
      storage,
      runner,
      operations,
      vault,
      providers,
      lifecycle,
      none,
      sharedVm,
    );
  });

  afterEach(async () => {
    proxmox.intercept = null;
    runners.forEach((item) => item.onApplicationShutdown());
    jest.restoreAllMocks();
    sqlite.close();
    rmSync(directory, { recursive: true, force: true });
  });

  /** Proxmox could not start the task. */
  const refused: ProxmoxReply = {
    status: 500,
    statusText: 'unable to fork worker - Cannot allocate memory',
    data: null,
  };
  /** Proxmox started the task and then could not add it to its task list. */
  const lockTimeout: ProxmoxReply = {
    status: 500,
    statusText: "can't lock file '/var/log/pve/tasks/.active.lock' - got timeout",
    data: null,
  };

  describe.each(starts)('%s', (_name, start) => {
    it('saves the request before it is sent and the task after it', async () => {
      const seen: unknown[] = [];
      const saved = async () => {
        const [operation] = await storage.listRemoteOperations({ remoteId, states: ['running'] });
        seen.push(operation.details.destroyRequest);
      };
      const old = proxmox.addTask('qmstop', VMID);
      proxmox.intercept = async (call) => {
        if (isRequest('stop', call) || isRequest('delete', call)) await saved();
        if (isTaskStatus(call)) await saved();
        return undefined;
      };
      expect((await run(start)).state).toBe('done');
      const [deletion, stop] = proxmox.tasks;
      const of = (kind: Kind, knownTasks: string[]) => ({
        vmid: VMID,
        kind,
        node: 'hw',
        tokenId: proxmox.tokenId,
        sentAt: expect.any(String),
        knownTasks,
      });
      expect(seen).toEqual([
        of('stop', [old.id]),
        { ...of('stop', [old.id]), taskId: stop.id },
        of('delete', [stop.id, old.id]),
        { ...of('delete', [stop.id, old.id]), taskId: deletion.id },
      ]);
      expect(requests()).toEqual(['stop', 'delete']);
    });

    describe('when the VM lives after a failed attempt', () => {
      const failRefused = async () => {
        once(
          (call) => isRequest('stop', call),
          () => refused,
        );
        const failed = await run(start);
        expect(failure(failed)?.message).toContain('Proxmox returned 500');
        expect(requests()).toEqual(['stop']);
        return failed;
      };

      it.each([
        ['running', () => undefined],
        [
          'unknown',
          () => {
            proxmox.intercept = async ({ path }) =>
              path.endsWith('/status/current') ? { status: 200, data: {} } : undefined;
          },
        ],
        [
          'not readable',
          () => {
            proxmox.intercept = async ({ path }) =>
              path.endsWith('/status/current') ? 'drop' : undefined;
          },
        ],
      ])('stops for a failed login read while its power state is %s', async (_state, prepare) => {
        const failed = await failRefused();
        loginsAnswer = false;
        prepare();
        const stopped = await retry(failed);
        expect(failure(stopped)?.code).toBe('REMOTE_OFFLINE');
        expect(stopped.details).toMatchObject({ force: false, familyPull: { pulled: true } });
        expect(requests()).toEqual(['stop']);
        expect(vm()).toBeDefined();

        loginsAnswer = true;
        proxmox.intercept = null;
        const done = await retry(stopped);
        expect(done.state).toBe('done');
        expect(done.details).not.toHaveProperty('loginsNotReadAgain');
        expect(requests()).toEqual(['stop', 'stop', 'delete']);
      });

      it('goes on with a saved Force and says that the logins were not read again', async () => {
        const failed = await failRefused();
        loginsAnswer = false;
        expect(await retry(failed, { force: true } as never)).toMatchObject({
          state: 'done',
          details: { force: true, loginsNotReadAgain: true, familyPull: { pulled: true } },
        });
      });

      it('goes on when Proxmox reports it as stopped, with the confirmation of an offline VM', async () => {
        once(
          (call) => isRequest('delete', call),
          () => refused,
        );
        const failed = await run(start);
        expect(vm()?.status).toBe('stopped');
        // The fence needs an answer of the VM, as before.
        expect(failure(await retry(failed))?.code).not.toBe(UNKNOWN);
        expect(requests()).toEqual(['stop', 'delete']);
        expect(await retry(failed, offline)).toMatchObject({
          state: 'done',
          details: { force: false, loginsNotReadAgain: true, familyPull: { pulled: true } },
        });
        expect(requests()).toEqual(['stop', 'delete', 'delete']);
      });

      it.each([
        [
          '403',
          () =>
            once(
              (call) => isRequest('stop', call),
              () => ({ status: 403, data: null }),
            ),
        ],
        [
          '500 before the task started',
          () =>
            once(
              (call) => isRequest('stop', call),
              () => refused,
            ),
        ],
        [
          'a refused connection',
          () =>
            jest
              .spyOn(client, 'stopVm')
              .mockImplementationOnce((target, ...args) =>
                new ProxmoxClient({ requestTimeoutMs: 400, maxResponseBytes: 1024 }).stopVm(
                  { ...target, origin: 'https://127.0.0.1:9' },
                  ...args,
                ),
              ),
        ],
      ])('sends one new request after a clear refusal: %s', async (_case, refuse) => {
        refuse();
        const failed = await run(start);
        expect(failed.state).toBe('failed');
        expect(failed.details.destroyRequest).toBeNull();
        const before = requests().length;
        const readsBefore = reads;
        expect((await retry(failed)).state).toBe('done');
        expect(requests().slice(before)).toEqual(['stop', 'delete']);
        expect(reads).toBe(readsBefore + 1);
      });

      it('sends one new request after the task of a locked VM ended with an error', async () => {
        once(
          (call) => isRequest('stop', call),
          () => ({
            status: 200,
            data: proxmox.addTask('qmstop', VMID, { exit: 'VM is locked (backup)' }).id,
          }),
        );
        const failed = await run(start);
        expect(failure(failed)?.message).toBe('Proxmox task failed');
        const before = reads;
        expect((await retry(failed)).state).toBe('done');
        expect(requests()).toEqual(['stop', 'stop', 'delete']);
        expect(reads).toBe(before + 1);
      });

      it('does not count a VM as deleted when its config fails while Proxmox looks for it', async () => {
        const failed = await failRefused();
        const before = reads;
        proxmox.intercept = async ({ path }) =>
          reads > before && path.endsWith(`/${VMID}/config`)
            ? { status: 500, data: null }
            : undefined;
        expect((await retry(failed)).state).toBe('failed');
        expect((await storage.getRemote(remoteId)).vmIdentity).toBe(IDENTITY);
        expect(requests()).toEqual(['stop']);
      });
    });

    it('does not read a VM that the lost delete removed', async () => {
      once(
        (call) => isRequest('delete', call),
        () => {
          proxmox.vms.delete(VMID);
          return 'drop';
        },
      );
      const failed = await run(start);
      const before = reads;
      expect((await retry(failed)).state).toBe('done');
      expect(reads).toBe(before);
      expect(requests()).toEqual(['stop', 'delete']);
    });

    describe.each<[Kind]>([['stop'], ['delete']])('after the answer of the %s was lost', (kind) => {
      const sent = kind === 'stop' ? ['stop'] : ['stop', 'delete'];
      /** After a stop that ended, the VM is off, and the user confirms that as before. */
      const goOn = (operation: RemoteOperation) =>
        kind === 'stop' ? retry(operation, offline) : retry(operation);
      const finishSoon = (task = lostTask(kind)) => {
        let polls = 0;
        proxmox.intercept = async (call) => {
          if (isTaskStatus(call) && ++polls === 3) proxmox.finishTask(task);
          return undefined;
        };
      };

      it('waits for the task that still runs', async () => {
        loseAnswer(kind);
        const failed = await run(start);
        expect(failure(failed)?.code).not.toBe(UNKNOWN);
        finishSoon();
        const done = await goOn(failed);
        expect(done.state).toBe('done');
        expect(requests()).toEqual(['stop', 'delete']);
      });

      it('waits for it after a restart between the request and the answer', async () => {
        let reach!: () => void;
        let drop!: () => void;
        const reached = new Promise<void>((resolve) => (reach = resolve));
        const dropped = new Promise<void>((resolve) => (drop = resolve));
        once(
          (call) => isRequest(kind, call),
          async (): Promise<'drop'> => {
            proxmox.addTask(kind === 'stop' ? 'qmstop' : 'qmdestroy', VMID, { exit: null });
            reach();
            await dropped;
            return 'drop';
          },
        );
        const { operation, ended } = await crashAt(() => start(), reached);
        drop();
        await ended();
        expect((await storage.getRemoteOperation(operation.id)).state).toBe('running');
        finishSoon();
        const resumed = await restart(operation);
        const done = kind === 'stop' ? await goOn(resumed) : resumed;
        expect(done.state).toBe('done');
        expect(requests()).toEqual(['stop', 'delete']);
      });

      it.each<[string, ProxmoxReply | 'drop']>([
        ['a lost connection', 'drop'],
        ['a 500 of a request that runs', lockTimeout],
      ])('sends nothing for any time, retry or restart after %s', async (_case, answer) => {
        loseAnswer(kind, { hidden: true }, answer);
        const failed = await run(start);
        const lost = lostTask(kind);
        let operation = failed;
        for (const minutes of [0, 10, 1, 24 * 60]) {
          clock += minutes * MINUTE;
          operation = await retry(operation);
          expectUnknown(operation, kind);
        }
        for (let index = 0; index < 5; index += 1) operation = await retry(operation);
        expectUnknown(await retry(operation, { ...offline, force: true } as never), kind);
        await setDetails(operation.id, () => undefined, {
          state: 'running',
          steps: operation.steps.map((step) =>
            step.state === 'failed' ? { ...step, state: 'running' as const, error: null } : step,
          ),
        });
        stopHome();
        operation = await restart(operation);
        expectUnknown(operation, kind);
        expect(requests()).toEqual(sent);
        expect(vm()).toBeDefined();

        if (answer === 'drop') {
          lost.hidden = false;
          finishSoon();
        } else proxmox.vms.delete(VMID);
        expect((await retry(operation)).state).toBe('done');
        expect(requests()).toEqual(answer === 'drop' ? ['stop', 'delete'] : sent);
      });

      it('sends one new request after the task that became visible late had failed', async () => {
        loseAnswer(kind, { hidden: true });
        const unknown = await retry(await run(start));
        expectUnknown(unknown, kind);
        clock += 11 * MINUTE;
        Object.assign(lostTask(kind), { hidden: false, exit: 'command failed' });
        const done = await retry(unknown, kind === 'delete' ? offline : undefined);
        expect(done.state).toBe('done');
        expect(requests()).toEqual(
          kind === 'stop' ? ['stop', 'stop', 'delete'] : [...sent, 'delete'],
        );
      });

      it('finishes when the task ended with success before DevChain looked', async () => {
        loseAnswer(kind);
        const failed = await run(start);
        proxmox.finishTask(lostTask(kind));
        expect((await goOn(failed)).state).toBe('done');
        expect(requests()).toEqual(['stop', 'delete']);
      });

      it('finishes without a request when the user deletes the VM in Proxmox', async () => {
        loseAnswer(kind, { hidden: true });
        const unknown = await retry(await run(start));
        expectUnknown(unknown, kind);
        proxmox.vms.delete(VMID);
        expect((await retry(unknown)).state).toBe('done');
        expect(requests()).toEqual(sent);
      });

      it('takes no older task, no other type and no task of another token as evidence', async () => {
        proxmox.nodeAudit = true;
        const type = kind === 'stop' ? 'qmstop' : 'qmdestroy';
        proxmox.addTask(type, VMID);
        proxmox.addTask(type, VMID, { exit: 'command failed' });
        loseAnswer(kind, { hidden: true });
        const failed = await run(start);
        proxmox.addTask(type, VMID, { owner: 'root@pam' });
        proxmox.addTask(type, VMID, { owner: 'devchain@pve!other', exit: 'command failed' });
        proxmox.addTask(kind === 'stop' ? 'qmdestroy' : 'qmstop', VMID, { exit: 'failed' });
        proxmox.addTask(type, 102);
        proxmox.addTask('vncproxy', VMID, { exit: null });
        expectUnknown(await retry(failed), kind);
        expect(requests()).toEqual(sent);
      });

      it('waits for a running task of another user and then looks again', async () => {
        proxmox.nodeAudit = true;
        loseAnswer(kind, { hidden: true });
        const failed = await run(start);
        const other = proxmox.addTask('qmstop', VMID, { owner: 'root@pam', exit: null });
        let polls = 0;
        proxmox.intercept = async (call) => {
          if (isTaskStatus(call) && ++polls === 3) other.exit = 'OK';
          return undefined;
        };
        expectUnknown(await retry(failed), kind);
        expect(polls).toBeGreaterThanOrEqual(3);
        expect(requests()).toEqual(sent);
      });

      it.each<[string, (call: { path: string }) => boolean, ProxmoxReply | 'drop']>([
        ['the list drops', isTaskList, 'drop'],
        ['the list fails', isTaskList, { status: 500, statusText: 'no', data: null }],
        ['the list is denied', isTaskList, { status: 403, data: null }],
        ['the list has another shape', isTaskList, { status: 200, data: [{ upid: 'x' }] }],
        [
          'the list is a full page',
          isTaskList,
          {
            status: 200,
            data: Array.from({ length: 500 }, (_, index) => ({
              upid: `UPID:hw:${index}:0:1:qmstop:${VMID}:root@pam:`,
              endtime: 1,
            })),
          },
        ],
        ['the status drops', isTaskStatus, 'drop'],
        ['the status is denied', isTaskStatus, { status: 403, data: null }],
        ['the status fails', isTaskStatus, { status: 503, data: null }],
      ])('sends nothing while %s, also with Force', async (_case, matches, answer) => {
        loseAnswer(kind);
        const failed = await run(start, true);
        proxmox.intercept = async (call) => (matches(call) ? answer : undefined);
        const unknown = await retry(failed);
        expectUnknown(unknown, kind);
        expect(failure(unknown)?.message).toContain('could not read its task');
        expectUnknown(await retry(failed, { force: true } as never), kind);
        expect(requests()).toEqual(sent);

        finishSoon();
        expect((await retry(failed, offline)).state).toBe('done');
        expect(requests()).toEqual(['stop', 'delete']);
      });

      it('takes no task as evidence when the earlier tasks were not readable', async () => {
        let lists = 0;
        const first = kind === 'stop' ? [1, 2] : [3, 4];
        const type = kind === 'stop' ? 'qmstop' : 'qmdestroy';
        // Another DevChain with the same token can have started it before our request.
        const older = proxmox.addTask(type, VMID, { exit: null });
        proxmox.intercept = async (call) => {
          if (isTaskList(call) && first.includes(++lists)) return 'drop';
          if (!isRequest(kind, call)) return undefined;
          proxmox.intercept = null;
          proxmox.addTask(type, VMID, { exit: null, hidden: true });
          return lockTimeout;
        };
        const failed = await run(start);
        expect(failed.details.destroyRequest).toMatchObject({ kind, knownTasks: null });

        let polls = 0;
        proxmox.intercept = async (call) => {
          if (isTaskStatus(call) && ++polls === 2) older.exit = 'OK';
          return undefined;
        };
        const waited = await retry(failed);
        expect(polls).toBe(2);
        for (const unknown of [waited, await retry(failed)]) {
          expectUnknown(unknown, kind);
          expect(failure(unknown)?.message).toContain(
            'Proxmox shows no task that proves how it ended.',
          );
          expect(unknown.details.destroyRequest).not.toHaveProperty('taskId');
        }
        expect(requests()).toEqual(sent);

        proxmox.vms.delete(VMID);
        expect((await retry(failed)).state).toBe('done');
        expect(requests()).toEqual(sent);
      });

      it('sends nothing when another token can hide the task', async () => {
        loseAnswer(kind);
        const failed = await run(start);
        proxmox.tokenId = 'devchain@pve!new';
        sqlite.prepare('UPDATE vm_provider_connections SET token_id = ?').run(proxmox.tokenId);
        const unknown = await retry(failed);
        expectUnknown(unknown, kind);
        expect(failure(unknown)?.message).toContain('could not read its task');
        expect(requests()).toEqual(sent);

        proxmox.nodeAudit = true;
        finishSoon();
        expect((await goOn(failed)).state).toBe('done');
        expect(requests()).toEqual(['stop', 'delete']);
      });

      it('sends nothing when DevChain ended after it saved the request and before it sent it', async () => {
        let reach!: () => void;
        let end!: () => void;
        const reached = new Promise<void>((resolve) => (reach = resolve));
        const over = new Promise<void>((resolve) => (end = resolve));
        jest
          .spyOn(client, kind === 'stop' ? 'stopVm' : 'deleteVm')
          .mockImplementationOnce(async () => {
            reach();
            await over;
            throw new Error('The process ended');
          });
        const { operation, ended } = await crashAt(() => start(), reached);
        end();
        await ended();
        const before = requests();
        expectUnknown(await restart(operation), kind);
        expect(requests()).toEqual(before);
      });
    });

    describe('with a saved task ID', () => {
      /** The delete runs, and the first run loses the connection while it waits for it. */
      const failWhileWaiting = async (force = false) => {
        let last = '';
        proxmox.intercept = async (call) => {
          if (isRequest('delete', call)) {
            proxmox.holdTasks = true;
            last = 'delete';
          }
          return isTaskStatus(call) && last ? 'drop' : undefined;
        };
        const failed = await run(start, force);
        proxmox.intercept = null;
        proxmox.holdTasks = false;
        expect(failed.details.destroyRequest).toMatchObject({ taskId: proxmox.tasks[0].id });
        return failed;
      };

      it('waits for exactly this task', async () => {
        const failed = await failWhileWaiting();
        const [task] = proxmox.tasks;
        proxmox.intercept = async (call) => {
          if (isTaskStatus(call)) proxmox.finishTask(task);
          return undefined;
        };
        expect((await retry(failed)).state).toBe('done');
        expect(requests()).toEqual(['stop', 'delete']);
      });

      it('sends one new request after the task failed and the checks ran', async () => {
        const failed = await failWhileWaiting();
        proxmox.finishTask(proxmox.tasks[0], 'command failed');
        vm()!.status = 'running';
        const before = reads;
        expect((await retry(failed)).state).toBe('done');
        expect(reads).toBe(before + 1);
        expect(requests()).toEqual(['stop', 'delete', 'stop', 'delete']);
      });

      it('stops when the task does not end in time', async () => {
        const failed = await failWhileWaiting();
        proxmox.intercept = async (call) => {
          if (isTaskStatus(call)) clock += 5 * MINUTE;
          return undefined;
        };
        expectUnknown(await retry(failed));
        expect(requests()).toEqual(['stop', 'delete']);
      });

      it.each([false, true])(
        'without a status in Proxmox, the running tasks decide (runs: %s)',
        async (runs) => {
          const failed = await failWhileWaiting();
          if (!runs) proxmox.finishTask(proxmox.tasks[0], 'command failed');
          vm()!.status = 'running';
          proxmox.intercept = async (call) =>
            isTaskStatus(call) && call.path.includes('qmdestroy') && requests().length === 2
              ? { status: 400, data: null, errors: { upid: 'no such task' } }
              : undefined;
          const retried = await retry(failed);
          if (runs) expectUnknown(retried);
          else expect(retried.state).toBe('done');
          expect(requests()).toEqual(
            runs ? ['stop', 'delete'] : ['stop', 'delete', 'stop', 'delete'],
          );
        },
      );

      it.each<[string, number, ProxmoxReply | 'drop' | undefined]>([
        ['Proxmox has no status and its list drops', 400, 'drop'],
        ['the status gets a gateway error', 502, undefined],
        ['the status gets no connection to the node', 595, undefined],
      ])('sends nothing when %s', async (_case, status, list) => {
        const failed = await failWhileWaiting();
        proxmox.tasks[0].hidden = true;
        proxmox.intercept = async (call) =>
          isTaskStatus(call) ? { status, data: null } : isTaskList(call) ? list : undefined;
        expectUnknown(await retry(failed, offline));
        expect(requests()).toEqual(['stop', 'delete']);
      });

      it('does not count a VM as deleted while its config cannot be read', async () => {
        const failed = await failWhileWaiting();
        proxmox.finishTask(proxmox.tasks[0], 'command failed');
        proxmox.intercept = async ({ path }) =>
          path.endsWith(`/${VMID}/config`) ? { status: 500, data: null } : undefined;
        expect((await retry(failed, offline)).state).toBe('failed');
        expect((await storage.getRemote(remoteId)).vmIdentity).toBe(IDENTITY);
      });
    });

    it('resumes with one request after a crash before the record of a request', async () => {
      let reach!: () => void;
      let drop!: () => void;
      const reached = new Promise<void>((resolve) => (reach = resolve));
      const dropped = new Promise<void>((resolve) => (drop = resolve));
      once(isTaskList, async (): Promise<'drop'> => {
        reach();
        await dropped;
        return 'drop';
      });
      jest.spyOn(client, 'stopVm').mockRejectedValueOnce(new Error('The process ended'));
      const { operation, ended } = await crashAt(() => start(), reached);
      const saved = await storage.getRemoteOperation(operation.id);
      expect(saved.details.destroyRequest).toBeNull();
      drop();
      await ended();
      // What the ended process still wrote is not part of this case.
      await storage.updateRemoteOperation(operation.id, { details: saved.details });
      expect((await restart(operation)).state).toBe('done');
      expect(requests()).toEqual(['stop', 'delete']);
    });

    it('sends nothing when the record cannot be saved', async () => {
      const update = storage.updateRemoteOperation.bind(storage);
      const spy = jest
        .spyOn(storage, 'updateRemoteOperation')
        .mockImplementation(async (...args) => {
          const request = args[1].details?.destroyRequest as { kind?: string } | null | undefined;
          if (request && !args[1].state) throw new Error('disk full');
          return update(...args);
        });
      const failed = await run(start);
      expect(failure(failed)?.message).toBe('disk full');
      expect(failed.details.destroyRequest).toBeNull();
      expect(requests()).toEqual([]);
      spy.mockRestore();
      expect((await retry(failed)).state).toBe('done');
    });

    it('sends no delete when the identity changed after the stop', async () => {
      proxmox.intercept = async (call) => {
        if (isRequest('stop', call)) vm()!.smbios1 = `uuid=${IDENTITY.replace(/101$/, '999')}`;
        return undefined;
      };
      expect((await run(start)).state).toBe('failed');
      expect(requests()).toEqual(['stop']);
      expect(vm()).toBeDefined();
    });

    describe('of a build that saved no requests', () => {
      const olderBuild = async (
        error: { message: string; code: string | null } | null,
        { startedAt = new Date(Date.now()).toISOString(), running = false } = {},
      ) => {
        loseAnswer('delete', { hidden: true });
        const failed = await run(start);
        proxmox.tasks.length = 0;
        return setDetails(failed.id, (details) => delete details.destroyRequest, {
          state: running ? 'running' : 'failed',
          steps: failed.steps.map((step) =>
            step.state === 'failed'
              ? { ...step, startedAt, error, state: running ? 'running' : 'failed' }
              : step,
          ),
        });
      };
      const path = `/api2/json/nodes/hw/qemu/${VMID}`;
      const lost = { message: `Proxmox request failed for DELETE ${path}?purge=1`, code: null };

      it.each([
        ['Proxmox task failed'],
        [`Proxmox returned 403 for POST ${path}/status/stop; the token was not accepted`],
        [`Proxmox host could not be reached for DELETE ${path}?purge=1 (ECONNREFUSED)`],
        [`Proxmox TLS verification failed for POST ${path}/status/stop (CERT_HAS_EXPIRED)`],
      ])('sends one new request when its error proves the end: %s', async (message) => {
        const failed = await olderBuild({ message, code: null });
        vm()!.status = 'running';
        expect((await retry(failed)).state).toBe('done');
        expect(requests()).toEqual(['stop', 'delete', 'stop', 'delete']);
      });

      it.each([
        ['the answer of the delete was lost', lost],
        ['the delete got a 500', { ...lost, message: `Proxmox returned 500 for DELETE ${path}` }],
        [
          'the delete got a gateway error',
          { ...lost, message: `Proxmox returned 502 for DELETE ${path}` },
        ],
        [
          'TLS broke',
          { ...lost, message: `Proxmox TLS verification failed for DELETE ${path} (EPROTO)` },
        ],
        [
          'its later error came before a request',
          { message: 'The VM is off', code: 'REMOTE_OFFLINE' },
        ],
        ['it saved no error', null],
      ])('sends nothing when %s and Proxmox shows no task', async (_case, error) => {
        let operation = await olderBuild(error);
        for (let index = 0; index < 3; index += 1) {
          operation = await retry(operation, { ...offline, force: true } as never);
          expect(failure(operation)?.code).toBe(UNKNOWN);
          clock += 11 * MINUTE;
        }
        expect(requests()).toEqual(['stop', 'delete']);
        proxmox.vms.delete(VMID);
        expect((await retry(operation)).state).toBe('done');
      });

      it('sends nothing after a restart, and finishes with the task of the delete', async () => {
        const older = await olderBuild(null, { running: true });
        stopHome();
        const unknown = await restart(older);
        expectUnknown(unknown, 'stop or delete');
        // The older build sent its delete directly after a stop that succeeded.
        proxmox.addTask('qmstop', VMID);
        expectUnknown(await retry(unknown), 'stop or delete');
        const task = proxmox.addTask('qmdestroy', VMID, { exit: null });
        proxmox.finishTask(task);
        expect((await retry(unknown)).state).toBe('done');
        expect(requests()).toEqual(['stop', 'delete']);
      });

      it('takes no task from before its last run', async () => {
        const failed = await olderBuild(lost, {
          startedAt: new Date(Date.now() + MINUTE).toISOString(),
        });
        proxmox.addTask('qmdestroy', VMID, { exit: 'command failed' });
        expectUnknown(await retry(failed));
      });

      it('settles by the tasks when a later run stopped before a request', async () => {
        const failed = await olderBuild(
          { message: 'The VM is off', code: 'REMOTE_OFFLINE' },
          { startedAt: new Date(Date.now() + MINUTE).toISOString() },
        );
        proxmox.addTask('qmdestroy', VMID, { exit: 'command failed' });
        expect((await retry(failed, offline)).state).toBe('done');
        expect(requests()).toEqual(['stop', 'delete', 'delete']);
      });

      it('asks for the task that its error names', async () => {
        const failed = await olderBuild(null);
        const task = proxmox.addTask('qmdestroy', VMID, { exit: null });
        await setDetails(failed.id, () => undefined, {
          steps: failed.steps.map((step) =>
            step.state === 'failed'
              ? {
                  ...step,
                  error: {
                    code: null,
                    message: `Proxmox request failed for GET /api2/json/nodes/hw/tasks/${encodeURIComponent(task.id)}/status`,
                  },
                }
              : step,
          ),
        });
        proxmox.intercept = async (call) => {
          if (isTaskStatus(call)) proxmox.finishTask(task);
          return undefined;
        };
        expect((await retry(failed)).state).toBe('done');
        expect(requests()).toEqual(['stop', 'delete']);
      });
    });
  });

  describe('a Destroy that takes over a failed Reset', () => {
    const [[, destroy], [, reset]] = starts;

    it('sends nothing while the request of the Reset is open, also after a Cancel and with Force', async () => {
      loseAnswer('stop', { hidden: true });
      expect((await run(reset)).state).toBe('failed');
      loginsAnswer = false;
      const cancelled = await run(destroy);
      expect(failure(cancelled)?.code).toBe('REMOTE_OFFLINE');
      await runner.cancel(cancelled.id);
      loginsAnswer = true;

      const unknown = await run(destroy, true);
      expectUnknown(unknown, 'stop');
      await expect(runner.cancel(unknown.id)).rejects.toMatchObject({
        details: { code: 'REMOTE_OPERATION_NOT_CANCELLABLE' },
      });
      expect(requests()).toEqual(['stop']);

      lostTask('stop').hidden = false;
      proxmox.finishTask(lostTask('stop'), 'command failed');
      expect((await retry(unknown)).state).toBe('done');
      expect(requests()).toEqual(['stop', 'stop', 'delete']);
    });

    it('goes on when the request of the Reset was refused', async () => {
      once(
        (call) => isRequest('stop', call),
        () => refused,
      );
      expect((await run(reset)).state).toBe('failed');
      expect((await run(destroy)).state).toBe('done');
      expect(requests()).toEqual(['stop', 'stop', 'delete']);
    });
  });

  describe('the clone of a failed Create', () => {
    const failedCreate = async () => {
      sqlite.prepare('UPDATE remotes SET vm_identity = NULL, base_url = NULL').run();
      const operation = await storage.createRemoteOperation({
        kind: 'create_vm',
        remoteId,
        projectId: null,
        details: { connectionId, vmid: VMID, vmName: 'devchain-a' },
        steps: [
          {
            id: 'clone',
            label: 'Clone the VM',
            state: 'failed',
            startedAt: new Date().toISOString(),
            endedAt: null,
            error: { message: 'lost', code: null },
          },
        ],
      });
      vm()!.description = `devchain-operation-id=${operation.id}`;
      return storage.updateRemoteOperation(operation.id, { state: 'failed' });
    };
    /** A clone without an address cannot name its other users. */
    const destroyClone = async (force = false) =>
      settle(await vmOperations.destroy(remoteId, { force, ...offline } as never));
    const cancelError = async (id: string) =>
      (await storage.getRemoteOperation(id)).details.cancelError as {
        code: string;
        message: string;
      };

    it('gets no second request from another Cancel or a Destroy while the outcome is unknown', async () => {
      const { id } = await failedCreate();
      loseAnswer('stop', { hidden: true });
      await expect(runner.cancel(id)).rejects.toThrow();
      await expect(runner.cancel(id)).rejects.toThrow(WAY_ON('Cancel'));
      expect((await cancelError(id)).code).toBe(UNKNOWN);

      const destroyed = await destroyClone(true);
      expectUnknown(destroyed, 'stop');
      expect(requests()).toEqual(['stop']);
      lostTask('stop').hidden = false;
      proxmox.finishTask(lostTask('stop'), 'command failed');
      expect((await retry(destroyed)).state).toBe('done');
      expect(requests()).toEqual(['stop', 'stop', 'delete']);
    });

    it('is cancelled after the lost task ended, and when the user deleted the VM', async () => {
      const { id } = await failedCreate();
      loseAnswer('delete');
      await expect(runner.cancel(id)).rejects.toThrow();
      proxmox.finishTask(lostTask('delete'), 'command failed');
      once(
        (call) => isRequest('delete', call),
        () => 'drop',
      );
      await expect(runner.cancel(id)).rejects.toThrow();
      await expect(runner.cancel(id)).rejects.toThrow(WAY_ON('Cancel'));
      expect(requests()).toEqual(['stop', 'delete', 'delete']);
      proxmox.vms.delete(VMID);
      expect((await runner.cancel(id)).state).toBe('cancelled');
      expect(requests()).toEqual(['stop', 'delete', 'delete']);
    });

    it('is cancelled when the lost delete ends while the Cancel waits for it', async () => {
      const { id } = await failedCreate();
      loseAnswer('delete');
      await expect(runner.cancel(id)).rejects.toThrow();
      proxmox.intercept = async (call) => {
        if (isTaskStatus(call)) proxmox.finishTask(lostTask('delete'));
        return undefined;
      };
      expect((await runner.cancel(id)).state).toBe('cancelled');
      expect(requests()).toEqual(['stop', 'delete']);
    });

    it.each([
      ['Proxmox request failed for DELETE /api2/json/nodes/hw/qemu/101?purge=1', false],
      ['Proxmox task failed', true],
      ['Proxmox request failed for GET /api2/json/nodes/hw/qemu', true],
    ])('reads the failed Cancel of an older build: %s', async (message, goesOn) => {
      const { id } = await failedCreate();
      await setDetails(id, (details) => (details.cancelError = { message, code: null }));
      if (goesOn) expect((await runner.cancel(id)).state).toBe('cancelled');
      else await expect(runner.cancel(id)).rejects.toThrow(WAY_ON('Cancel'));
      expect(requests()).toEqual(goesOn ? ['stop', 'delete'] : []);
    });

    it('is deleted by its VMID in the same way, and never when another VM has the VMID', async () => {
      await failedCreate();
      loseAnswer('delete', { hidden: true });
      const failed = await destroyClone();
      expectUnknown(await retry(failed));
      expect(requests()).toEqual(['stop', 'delete']);
      vm()!.description = 'another VM';
      expect((await retry(failed)).state).toBe('done');
      expect(requests()).toEqual(['stop', 'delete']);
      expect(vm()).toBeDefined();
    });

    it('gets no delete by its VMID when another VM took it after the stop', async () => {
      await failedCreate();
      proxmox.intercept = async (call) => {
        if (isRequest('stop', call)) vm()!.description = 'another VM';
        return undefined;
      };
      await destroyClone();
      expect(requests()).toEqual(['stop']);
      expect(vm()).toBeDefined();
    });
  });
});
