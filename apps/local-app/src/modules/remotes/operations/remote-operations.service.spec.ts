/**
 * RemoteOperationsService unit tests.
 * Test layer: pure unit. The contract is which open operation a detach may
 * take over, decided on the row as it is once no step runs; fakes for storage
 * and the runner show the order of those calls.
 */
import { ConflictError } from '../../../common/errors/error-types';
import { resetEnvConfig } from '../../../common/config/env.config';
import type {
  CreateRemoteOperation,
  RemoteOperation,
  RemoteOperationStep,
  RemoteOperationStepState,
} from '../../storage/models/domain.models';
import { RemoteOperationsService } from './remote-operations.service';
import { ClaimRemoteSchema, InstallHostSchema, SshCredentialsSchema } from './remote-operation.dto';
import { generateEd25519PublicKey } from '../../../common/test/ssh-key.fixture';
import {
  HomeGitRecoveryService,
  type HomeGitRecovery,
} from '../git-writes/home-git-recovery.service';

/** A Connect choices store that remembers nothing. */
const noChoices = { recordAttach: () => undefined } as never;

jest.mock('node:os', () => {
  const actual = jest.requireActual('node:os');
  const identity = { username: 'devchain', home: '/home/devchain' };
  return {
    ...actual,
    userInfo: () => ({ username: identity.username }),
    homedir: () => identity.home,
    __setMockIdentity(username: string, home: string): void {
      identity.username = username;
      identity.home = home;
    },
  };
});

describe('RemoteOperationsService.gitOwnerStatus', () => {
  const record = {
    owner: 'home',
    generation: 7,
    homeName: 'pc',
    homeWrites: { w1: Date.now(), w2: Date.now() },
    checkpoint: { writeId: 'w0', generation: 6, refsDigest: 'abc', at: 1 },
    vmHolds: { h1: { pid: 1, processStartTime: 't', startedAt: 1 } },
    transition: { kind: 'reclaim', id: 't1', phase: 'sending', lease: null },
  };

  function serviceFor({
    binding = { state: 'remote', remoteId: 'remote-1' } as {
      state: string;
      remoteId: string;
    } | null,
    status = jest.fn().mockResolvedValue(record),
    warning = null as string | null,
    lastError = null as string | null,
    recoveries = [] as HomeGitRecovery[],
    liveRefs = [] as string[],
  } = {}) {
    const storage = {
      getProject: jest.fn(),
      getRemoteProjectBinding: jest.fn().mockResolvedValue(binding),
      getRemote: jest.fn().mockResolvedValue({ id: 'remote-1', name: 'vm-01' }),
    };
    const owners = { get: () => 'vm', generation: () => 3 };
    const recovery = new HomeGitRecoveryService(
      { syncthingHome: () => '/home/devchain/.devchain/syncthing' } as never,
      '',
      storage as never,
      {} as never,
      { gitCoordinatorStatus: status } as never,
      { folderPath: async () => '/project' } as never,
      {
        run: async () => ({
          success: true,
          exitCode: 0,
          stdout: liveRefs.join('\n'),
          stderr: '',
          timedOut: false,
          truncated: false,
        }),
      } as never,
      {} as never,
    );
    jest.spyOn(recovery, 'list').mockResolvedValue(recoveries);
    const service = new RemoteOperationsService(
      storage as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      noChoices,
      { warning: () => warning } as never,
      owners as never,
      { gitCoordinatorStatus: status } as never,
      { lastError: () => lastError, recoveryWarning: recovery.warning.bind(recovery) } as never,
    );
    return { service, storage, status, recovery };
  }

  it('reports the VM record: owner, generation, in-flight writes, checkpoint and transition', async () => {
    const { service } = serviceFor({ warning: 'Git guard was not installed.' });

    await expect(service.gitOwnerStatus('project-1')).resolves.toEqual({
      connected: true,
      remoteId: 'remote-1',
      remoteName: 'vm-01',
      owner: 'home',
      generation: 7,
      live: true,
      homeWrites: 2,
      vmHolds: 1,
      transition: { kind: 'reclaim', phase: 'sending' },
      checkpoint: record.checkpoint,
      warnings: ['Git guard was not installed.'],
    });
  });

  describe('forced reclaim visibility', () => {
    const time = '2026-11-21T12:00:00.000Z';
    const backup = '2026-11-21T12-01-00-000Z';
    const branch = `refs/heads/devchain-recovered/pc-${backup}/feature`;
    const tag = `refs/tags/devchain-recovered/pc-${backup}/release`;
    const refs = [branch, tag];
    const reclaim = { at: Date.parse(time), fromGeneration: 6, homeName: 'pc' };
    const prefix = `The VM 'vm-01' took Git back at ${time}`;
    const pending = `${prefix} because this PC was away. Recovery of this PC's Git work is pending.`;
    const recovered = `${prefix}. This PC's work is in: ${refs.join(', ')}. Merge or delete these branches.`;
    const staged = `Staged changes had conflicts and are in /home/devchain/.devchain/backups/git/project-1/${backup}/index.`;
    const regular = "The VM 'vm-01' took Git back";
    const regularPending = `${regular}. Recovery of this PC's Git work is pending.`;
    const regularRecovered = `${regular}. This PC's work is in: ${refs.join(', ')}. Merge or delete these branches.`;
    const recoveries = (state: HomeGitRecovery['state']): HomeGitRecovery[] => [
      {
        remoteId: 'remote-1',
        pcName: 'pc',
        createdAt: Date.parse(time),
        time: backup,
        state,
        refs: [branch, tag],
        stagedSkipped: undefined,
      },
    ];

    // The service contract combines the coordinator record, recovery marker and live refs.
    it.each([
      ['pending', reclaim, 'pending', [], undefined, [pending]],
      ['fetched', reclaim, 'fetched', refs, undefined, [pending]],
      ['recovered', reclaim, 'recovered', refs, undefined, [recovered]],
      ['staged conflicts', reclaim, 'recovered', refs, 'conflicts', [`${recovered} ${staged}`]],
      ['refs deleted', reclaim, 'recovered', [], undefined, []],
      ['a regular reclaim, recovered', undefined, 'recovered', refs, undefined, [regularRecovered]],
      ['a regular reclaim, pending', undefined, 'pending', [], undefined, [regularPending]],
      ['a regular reclaim, refs deleted', undefined, 'recovered', [], undefined, []],
    ] as const)(
      'reports the warning for %s',
      async (_case, forcedReclaim, state, refs, stagedSkipped, warnings) => {
        const { service } = serviceFor({
          status: jest.fn().mockResolvedValue({ ...record, homeWrites: {}, forcedReclaim }),
          recoveries: [{ ...recoveries(state)[0], stagedSkipped }],
          liveRefs: [...refs],
        });

        expect((await service.gitOwnerStatus('project-1')).warnings).toEqual(warnings);
      },
    );

    it('gives the binding list the recovered refs of a regular reclaim', async () => {
      const { recovery } = serviceFor({
        status: jest.fn().mockResolvedValue({ ...record, homeWrites: {} }),
        recoveries: recoveries('recovered'),
        liveRefs: [...refs],
      });

      await expect(recovery.warning('project-1', 'remote-1')).resolves.toBe(regularRecovered);
    });

    it('shows the saved index path when no refs were recovered', async () => {
      const { service } = serviceFor({
        status: jest.fn().mockResolvedValue({ ...record, homeWrites: {} }),
        recoveries: [{ ...recoveries('nothing')[0], refs: [], stagedSkipped: 'unreadable' }],
      });

      expect((await service.gitOwnerStatus('project-1')).warnings).toEqual([
        `Git could not recover the staged changes saved in /home/devchain/.devchain/backups/git/project-1/${backup}/index.`,
      ]);
    });

    it('reports the recovered refs when the VM record cannot be read', async () => {
      const { service, recovery } = serviceFor({
        status: jest.fn().mockRejectedValue(new Error('offline')),
        recoveries: recoveries('recovered'),
        liveRefs: [...refs],
      });

      expect((await service.gitOwnerStatus('project-1')).warnings).toContain(regularRecovered);
      await expect(recovery.warning('project-1', 'remote-1')).resolves.toBe(regularRecovered);
    });

    describe("another VM's recovered refs", () => {
      const other = 'refs/heads/devchain-recovered/pc-2026-10-01T00-00-00-000Z/feature';
      const previousVm = { ...recoveries('recovered')[0], remoteId: 'remote-0', refs: [other] };

      it('give a new VM no warning', async () => {
        const { service, recovery } = serviceFor({
          status: jest.fn().mockResolvedValue({ ...record, homeWrites: {} }),
          recoveries: [previousVm],
          liveRefs: [other],
        });

        expect((await service.gitOwnerStatus('project-1')).warnings).toEqual([]);
        await expect(recovery.warning('project-1', 'remote-1')).resolves.toBeUndefined();
      });

      it("stay out of this VM's warning", async () => {
        const { recovery } = serviceFor({
          status: jest.fn().mockResolvedValue({ ...record, homeWrites: {} }),
          recoveries: [...recoveries('recovered'), previousVm],
          liveRefs: [...refs, other],
        });

        await expect(recovery.warning('project-1', 'remote-1')).resolves.toBe(regularRecovered);
      });
    });
  });

  describe('stuck home writes', () => {
    const now = Date.parse('2026-10-26T12:00:00.000Z');
    const withWrites = (...ages: number[]) =>
      jest.fn().mockResolvedValue({
        ...record,
        homeWrites: Object.fromEntries(ages.map((age, n) => [`w${n}`, now - age])),
      });

    beforeEach(() => jest.useFakeTimers({ now }));
    afterEach(() => jest.useRealTimers());

    it.each([
      ['with the last error', 'HTTP 413', ': HTTP 413.'],
      ['without a known reason', null, '.'],
    ])('warns when the oldest write waited over a minute, %s', async (_name, lastError, end) => {
      const { service } = serviceFor({ status: withWrites(5_000, 61_000), lastError });

      const { warnings } = await service.gitOwnerStatus('project-1');

      expect(warnings).toEqual([
        `Home Git writes have waited for the VM since 2026-10-26T11:58:59.000Z${end}`,
      ]);
    });

    it.each([[[]], [[5_000, 60_000]]])('stays quiet for writes %j', async (ages) => {
      const { service } = serviceFor({ status: withWrites(...ages), lastError: 'HTTP 413' });

      expect((await service.gitOwnerStatus('project-1')).warnings).toEqual([]);
    });

    it('clears once the VM record has no writes', async () => {
      const status = withWrites(90_000);
      const { service } = serviceFor({ status, lastError: 'HTTP 413' });
      expect((await service.gitOwnerStatus('project-1')).warnings).toHaveLength(1);

      status.mockResolvedValue({ ...record, homeWrites: {} });

      expect((await service.gitOwnerStatus('project-1')).warnings).toEqual([]);
    });
  });

  it("falls back to this PC's cached owner with a warning when the VM record cannot be read", async () => {
    const { service } = serviceFor({ status: jest.fn().mockRejectedValue(new Error('offline')) });

    await expect(service.gitOwnerStatus('project-1')).resolves.toMatchObject({
      owner: 'vm',
      generation: 3,
      live: false,
      homeWrites: 0,
      checkpoint: null,
      warnings: ["The VM could not be reached. Showing this PC's last known Git owner."],
    });
  });

  it('does not ask the VM about a project that is not connected', async () => {
    const { service, status } = serviceFor({ binding: null });

    await expect(service.gitOwnerStatus('project-1')).resolves.toMatchObject({
      connected: false,
      owner: 'home',
    });
    expect(status).not.toHaveBeenCalled();
  });
});

describe('SshCredentialsSchema', () => {
  it('accepts exactly one authentication source and permits key-name passphrases', () => {
    expect(
      SshCredentialsSchema.parse({ user: 'ubuntu', keyName: 'id_ed25519', passphrase: 'secret' }),
    ).toEqual({ user: 'ubuntu', keyName: 'id_ed25519', passphrase: 'secret' });
    expect(() =>
      SshCredentialsSchema.parse({ user: 'ubuntu', password: 'secret', keyName: 'id_rsa' }),
    ).toThrow('Give exactly one SSH password, private key or key name.');
    expect(() =>
      SshCredentialsSchema.parse({ user: 'ubuntu', password: 'secret', passphrase: 'unused' }),
    ).toThrow('An SSH passphrase applies only to a private key.');
  });
});

it('refuses to connect a provisioning remote without an address', async () => {
  const storage = {
    getRemote: jest.fn().mockResolvedValue({ id: 'remote-1', baseUrl: null }),
    getProject: jest.fn(),
  };
  const runner = { start: jest.fn() };
  const service = new RemoteOperationsService(
    storage as never,
    runner as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    noChoices,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  await expect(service.attach('remote-1', 'project-1')).rejects.toMatchObject({
    details: expect.objectContaining({ code: 'REMOTE_PROVISIONING' }),
  });
  expect(storage.getProject).not.toHaveBeenCalled();
  expect(runner.start).not.toHaveBeenCalled();
});

const ATTACH_STEPS = [
  'preflight',
  'git_config',
  'stop_home_sessions',
  'wait_time_batches',
  'freeze_home',
  'build_replica',
  'push_replica',
  'file_sync_initial',
  'file_sync_flip',
  'bind_remote',
  'thaw_host',
  'start_live_sync',
];

function steps(ids: string[], doneUntil: string, failedAt: string | null): RemoteOperationStep[] {
  const doneIndex = ids.indexOf(doneUntil);
  return ids.map((id, index) => {
    let state: RemoteOperationStepState = index <= doneIndex ? 'done' : 'pending';
    if (id === failedAt) state = 'failed';
    return { id, label: id, state, startedAt: null, endedAt: null, error: null };
  });
}

function operation(overrides: Partial<RemoteOperation>): RemoteOperation {
  return {
    id: 'op-attach',
    kind: 'attach',
    remoteId: 'remote-1',
    projectId: 'project-1',
    state: 'failed',
    steps: steps(ATTACH_STEPS, 'bind_remote', 'thaw_host'),
    details: { importCursor: 'c' },
    createdAt: 't',
    updatedAt: 't',
    ...overrides,
  };
}

describe('RemoteOperationsService.detach', () => {
  let rows: Map<string, RemoteOperation>;
  let calls: string[];
  let storage: {
    getRemote: jest.Mock;
    getProject: jest.Mock;
    listRemoteOperations: jest.Mock;
    getRemoteOperation: jest.Mock;
  };
  let runner: { whenIdle: jest.Mock; start: jest.Mock };
  let service: RemoteOperationsService;

  beforeEach(() => {
    rows = new Map();
    calls = [];
    storage = {
      getRemote: jest.fn().mockResolvedValue({ id: 'remote-1' }),
      getProject: jest.fn().mockResolvedValue({ id: 'project-1' }),
      listRemoteOperations: jest.fn(async () =>
        [...rows.values()].filter((row) => ['running', 'failed'].includes(row.state)),
      ),
      getRemoteOperation: jest.fn(async (id: string) => {
        calls.push(`read ${id}`);
        return structuredClone(rows.get(id));
      }),
    };
    runner = {
      whenIdle: jest.fn(async (id: string) => void calls.push(`idle ${id}`)),
      start: jest.fn(async (input: Omit<CreateRemoteOperation, 'steps'>) => {
        const open = [...rows.values()].find(
          (row) => row.id !== input.supersedes?.id && ['running', 'failed'].includes(row.state),
        );
        if (open) throw new ConflictError('open', { code: 'REMOTE_OPERATION_IN_PROGRESS' });
        calls.push(`start ${input.kind}`);
        const detach = operation({
          id: 'op-detach',
          kind: 'detach',
          state: 'running',
          details: input.details,
        });
        if (input.supersedes) {
          const prior = rows.get(input.supersedes.id)!;
          rows.set(prior.id, {
            ...prior,
            state: 'cancelled',
            details: {
              ...prior.details,
              ...input.supersedes.details,
              supersededAt: new Date().toISOString(),
              supersededBy: detach.id,
            },
          });
        }
        rows.set(detach.id, detach);
        return detach;
      }),
    };
    service = new RemoteOperationsService(
      storage as never,
      runner as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      noChoices,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
  });

  it('starts a detach directly when no operation is open', async () => {
    const detach = await service.detach('remote-1', 'project-1', false);

    expect(detach).toMatchObject({ id: 'op-detach', details: { force: false } });
    expect(runner.start).toHaveBeenCalledWith(
      expect.not.objectContaining({ supersedes: expect.anything() }),
    );
  });

  it.each([false, true])(
    'takes over a failed attach that already bound the project (force %s)',
    async (force) => {
      rows.set('op-attach', operation({}));

      const detach = await service.detach('remote-1', 'project-1', force);

      expect(calls).toEqual(['idle op-attach', 'read op-attach', 'start detach']);
      expect(detach.details).toEqual({ force });
      expect(rows.get('op-attach')).toMatchObject({
        state: 'cancelled',
        steps: operation({}).steps,
        details: { importCursor: 'c', supersededAt: expect.any(String), supersededBy: 'op-detach' },
      });
    },
  );

  it('refuses when the attach is running again after the wait, and supersedes nothing', async () => {
    rows.set('op-attach', operation({}));
    runner.whenIdle.mockImplementationOnce(async (id: string) => {
      calls.push(`idle ${id}`);
      // A retry started while the detach waited.
      rows.set(id, { ...rows.get(id)!, state: 'running' });
    });

    await expect(service.detach('remote-1', 'project-1', true)).rejects.toMatchObject({
      details: { code: 'REMOTE_OPERATION_IN_PROGRESS', operationId: 'op-attach' },
    });
    expect(calls).toEqual(['idle op-attach', 'read op-attach']);
    expect(runner.start).not.toHaveBeenCalled();
  });

  it('refuses a failed attach that never handed the project over: cancel it instead', async () => {
    rows.set(
      'op-attach',
      operation({ steps: steps(ATTACH_STEPS, 'freeze_home', 'build_replica') }),
    );

    await expect(service.detach('remote-1', 'project-1', true)).rejects.toMatchObject({
      message: expect.stringContaining('cancel it instead'),
      details: { code: 'REMOTE_OPERATION_IN_PROGRESS', operationId: 'op-attach' },
    });
    expect(runner.start).not.toHaveBeenCalled();
    expect(rows.get('op-attach')?.state).toBe('failed');
  });

  it.each(['detach', 'force_sync'] as const)(
    'replaces a failed %s only when forced and preserves recovery details',
    async (kind) => {
      const forceSync = {
        source: 'home',
        kinds: ['code', 'git'],
        backups: [{ side: 'vm', kind: 'code', path: '/backup' }],
        replaced: { count: 2, sample: ['changed'] },
      };
      rows.set(
        'op-old',
        operation({
          id: 'op-old',
          kind,
          steps: [],
          details: { forceSync, gitAdmissionClosed: true },
        }),
      );

      await expect(service.detach('remote-1', 'project-1', false)).rejects.toMatchObject({
        details: { code: 'REMOTE_OPERATION_IN_PROGRESS', operationId: 'op-old' },
      });
      const detach = await service.detach('remote-1', 'project-1', true);

      expect(detach.id).toBe('op-detach');
      expect(detach.details.gitAdmissionClosed).toBe(true);
      expect(rows.get('op-old')).toMatchObject({
        state: 'cancelled',
        details: { forceSync, gitAdmissionClosed: false, supersededBy: 'op-detach' },
      });
    },
  );

  it('leaves a running operation to the storage guard without waiting on it', async () => {
    rows.set('op-attach', operation({ state: 'running' }));

    await expect(service.detach('remote-1', 'project-1', true)).rejects.toMatchObject({
      details: { code: 'REMOTE_OPERATION_IN_PROGRESS' },
    });
    expect(runner.whenIdle).not.toHaveBeenCalled();
  });
});

describe('RemoteOperationsService.installHost credentials', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv, PORT: '3001' };
    resetEnvConfig();
  });

  afterAll(() => {
    process.env = originalEnv;
    resetEnvConfig();
  });

  it('seeds credentials before launch and persists only the safe details allowlist', async () => {
    const calls: string[] = [];
    const storage = {
      listRemotes: jest.fn().mockResolvedValue({
        items: [
          {
            id: 'another-user',
            kind: 'proxmox',
            baseUrl: 'https://192.168.1.20:3001',
            name: 'Another user',
          },
        ],
      }),
      listRemoteOperations: jest.fn().mockResolvedValue([]),
      createRemote: jest.fn().mockResolvedValue({
        id: 'remote-install',
        name: 'host',
        baseUrl: 'https://192.168.1.20:3001',
      }),
    };
    const installOperation = {
      seedCredentials: jest.fn(() => calls.push('seed')),
      forget: jest.fn(),
    };
    const runner = {
      start: jest.fn(async (input: Record<string, unknown>) => {
        calls.push('start');
        return {
          id: input.id,
          kind: input.kind,
          remoteId: input.remoteId,
          projectId: null,
          state: 'running',
          steps: [],
          details: input.details,
          createdAt: 'now',
          updatedAt: 'now',
        };
      }),
    };
    const service = new RemoteOperationsService(
      storage as never,
      runner as never,
      {} as never,
      {} as never,
      { isSupported: jest.fn(), getSupportedProviders: jest.fn() } as never,
      installOperation as never,
      { resolve: jest.fn(async (input: never) => ({ credentials: input })) } as never,
      {} as never,
      noChoices,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const ssh = {
      user: 'vm-admin',
      password: 'ssh-password-secret',
      sudoPassword: 'sudo-password-secret',
    };

    const key = generateEd25519PublicKey();
    const operation = await service.installHost(
      InstallHostSchema.parse({
        address: '192.168.1.20',
        ssh,
        name: 'host',
        providerAuth: {},
        minDiskGib: 12,
        sshPublicKeys: [key],
      }),
    );

    expect(calls).toEqual(['seed', 'start']);
    expect(installOperation.seedCredentials).toHaveBeenCalledWith(operation.id, ssh);
    expect(storage.createRemote).toHaveBeenCalledWith({
      name: 'host',
      baseUrl: 'https://192.168.1.20:3001',
      kind: 'address',
      tlsCertificate: null,
    });
    expect(operation.details).toMatchObject({
      address: '192.168.1.20',
      sshUser: 'vm-admin',
      sshAuthKind: 'password',
      minDiskGib: 12,
      bootstrapUrl: 'https://192.168.1.20:3000',
      sshPublicKeys: [key],
    });
    const persisted = JSON.stringify(operation);
    for (const secret of [ssh.password, ssh.sudoPassword]) {
      expect(persisted).not.toContain(secret);
    }
    expect(persisted).not.toContain('privateKey');
    expect(persisted).not.toContain('passphrase');
  });

  it('accepts replacement SSH credentials only for a failed install operation', async () => {
    const failed = {
      id: 'operation-1',
      kind: 'install_host',
      state: 'failed',
      details: {},
    };
    const storage = {
      getRemoteOperation: jest.fn().mockResolvedValue(failed),
      updateRemoteOperation: jest.fn().mockResolvedValue(failed),
    };
    const runner = { retry: jest.fn().mockResolvedValue(failed), assertIdle: jest.fn() };
    const installOperation = { seedCredentials: jest.fn() };
    const service = new RemoteOperationsService(
      storage as never,
      runner as never,
      {} as never,
      {} as never,
      {} as never,
      installOperation as never,
      {
        resolve: jest.fn().mockResolvedValue({
          keyName: 'id_rsa',
          credentials: { user: 'vm-admin', privateKey: 'private-key-secret' },
        }),
      } as never,
      {} as never,
      noChoices,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const ssh = { user: 'vm-admin', keyName: 'id_rsa' };

    await service.retry(failed.id, undefined, ssh);

    expect(installOperation.seedCredentials).toHaveBeenCalledWith(failed.id, {
      user: 'vm-admin',
      privateKey: 'private-key-secret',
    });
    expect(storage.updateRemoteOperation).toHaveBeenCalledWith(failed.id, {
      expectedState: 'failed',
      details: { sshUser: 'vm-admin', sshAuthKind: 'key', sshKeyName: 'id_rsa' },
    });
    expect(runner.retry).toHaveBeenCalledWith(failed.id);
  });
});

describe('RemoteOperationsService.installHost account validation', () => {
  function setMockIdentity(username: string, home: string): void {
    (
      jest.requireMock('node:os') as { __setMockIdentity(username: string, home: string): void }
    ).__setMockIdentity(username, home);
  }

  function makeService() {
    const storage = {
      listRemotes: jest.fn().mockResolvedValue({ items: [] }),
      listRemoteOperations: jest.fn().mockResolvedValue([]),
      createRemote: jest.fn().mockResolvedValue({
        id: 'remote-install',
        name: 'host',
        baseUrl: 'https://192.168.1.20:3001',
      }),
    };
    const installOperation = { seedCredentials: jest.fn(), forget: jest.fn() };
    const runner = {
      start: jest.fn(async (input: Record<string, unknown>) => ({
        id: input.id,
        kind: input.kind,
        remoteId: input.remoteId,
        projectId: null,
        state: 'running',
        steps: [],
        details: input.details,
        createdAt: 'now',
        updatedAt: 'now',
      })),
    };
    const sshKeys = { resolve: jest.fn(async (ssh: unknown) => ({ credentials: ssh })) };
    const service = new RemoteOperationsService(
      storage as never,
      runner as never,
      {} as never,
      {} as never,
      { isSupported: jest.fn(() => true), getSupportedProviders: jest.fn(() => []) } as never,
      installOperation as never,
      sshKeys as never,
      {} as never,
      noChoices,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return { service, runner, storage, installOperation, sshKeys };
  }

  function installBody(overrides: Record<string, unknown> = {}) {
    return InstallHostSchema.parse({
      address: '192.168.1.20',
      ssh: { user: 'vm-admin', password: 'ssh-secret' },
      providerAuth: {},
      minDiskGib: 8,
      ...overrides,
    });
  }

  it('refuses this PC user name before any connection or row is created', async () => {
    setMockIdentity('first.last', '/home/first.last');
    const { service, runner, storage, sshKeys } = makeService();

    await expect(service.installHost(installBody())).rejects.toMatchObject({
      statusCode: 400,
      message:
        'This PC\'s user name "first.last" cannot claim a VM: it must start with a lowercase letter or underscore and use lowercase letters, digits, - or _, with at most 32 characters.',
      details: { reason: 'claim_user_name_invalid' },
    });
    expect(sshKeys.resolve).not.toHaveBeenCalled();
    expect(storage.createRemote).not.toHaveBeenCalled();
    expect(runner.start).not.toHaveBeenCalled();
  });

  it('refuses to retry a claim-capable operation persisted with another identity', async () => {
    setMockIdentity('devchain', '/home/devchain');
    const persisted = {
      id: 'operation-1',
      kind: 'claim',
      state: 'failed',
      details: { userName: 'alice', homePath: '/Users/alice' },
    };
    const storage = { getRemoteOperation: jest.fn().mockResolvedValue(persisted) };
    const runner = { retry: jest.fn() };
    const service = new RemoteOperationsService(
      storage as never,
      runner as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      noChoices,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await expect(service.retry('operation-1')).rejects.toMatchObject({
      statusCode: 400,
      details: { reason: 'claim_identity_mismatch' },
    });
    expect(runner.retry).not.toHaveBeenCalled();
  });

  it('starts the install with a valid default account', async () => {
    setMockIdentity('devchain', '/home/devchain');
    const { service, runner } = makeService();

    const operation = await service.installHost(installBody());

    expect(runner.start).toHaveBeenCalledTimes(1);
    expect(operation.details).toMatchObject({
      userName: 'devchain',
      homePath: '/home/devchain',
    });
  });
});

// Unit layer checks record selection/merging without reading unchanged credentials.
describe('RemoteOperationsService updateLogins', () => {
  it.each(['install_host', 'update_logins'] as const)(
    'prefills from %s and preserves all unchanged entry IDs',
    async (kind) => {
      const previous = operation({
        kind,
        state: 'done',
        details: {
          userName: 'devchain',
          homePath: '/home/devchain',
          port: 3000,
          providerAuth: {
            claude: { choice: 'reuse', entryId: 'old', checkedOut: ['stale'] },
            opencode: { choice: 'generate', entryIds: ['oc1', 'oc2'], checkedOut: ['stale'] },
          },
        },
      });
      const storage = {
        getRemote: jest.fn().mockResolvedValue({ id: 'remote-1', baseUrl: 'https://host:3000' }),
        listRemoteOperations: jest
          .fn()
          .mockImplementation(async (filter) => (filter.states.includes('done') ? [previous] : [])),
      };
      const vault = {
        get: jest.fn().mockResolvedValue({ provider: 'claude' }),
        familiesOfRemote: jest.fn().mockResolvedValue([{ provider: 'opencode', entryId: 'oc2' }]),
      };
      const runner = { start: jest.fn().mockImplementation(async (input) => input) };
      const service = new RemoteOperationsService(
        storage as never,
        runner as never,
        {} as never,
        vault as never,
        { isSupported: () => true } as never,
        {} as never,
        {} as never,
        {} as never,
        noChoices,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
      const result = await service.updateLogins('remote-1', {
        providerAuth: { claude: 'reuse:new' },
        force: false,
      });
      expect(storage.listRemoteOperations).toHaveBeenCalledWith(
        expect.objectContaining({
          kinds: ['claim', 'create_vm', 'reset_vm', 'install_host', 'update_logins'],
          states: ['done'],
        }),
      );
      expect(result.details).toMatchObject({
        claimed: true,
        changedProviders: ['claude'],
        reauth: ['claude'],
        providerAuth: {
          claude: { choice: 'reuse', entryId: 'new', checkedOut: [] },
          opencode: { choice: 'generate', entryIds: ['oc1', 'oc2'], checkedOut: ['oc2'] },
        },
      });
      expect(vault.get).toHaveBeenCalledTimes(1);
      expect(vault.get).toHaveBeenCalledWith('new');
    },
  );
  it('marks replacement choices for an update-logins retry without clearing applyStarted', async () => {
    const current = operation({
      kind: 'update_logins',
      state: 'failed',
      details: {
        applyStarted: true,
        reauth: ['codex'],
        providerAuth: { codex: { choice: 'reuse', entryId: 'old', checkedOut: ['old'] } },
      },
    });
    const storage = {
      getRemoteOperation: jest.fn().mockResolvedValue(current),
      updateRemoteOperation: jest.fn(),
    };
    const runner = { retry: jest.fn() };
    const service = new RemoteOperationsService(
      storage as never,
      runner as never,
      {} as never,
      { get: jest.fn().mockResolvedValue({ provider: 'codex' }) } as never,
      { isSupported: () => true } as never,
      {} as never,
      {} as never,
      {} as never,
      noChoices,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await service.retry(current.id, { codex: 'reuse:new' });
    expect(storage.updateRemoteOperation).toHaveBeenCalledWith(current.id, {
      expectedState: 'failed',
      details: expect.objectContaining({
        applyStarted: true,
        choicesReplaced: true,
        providerAuth: { codex: { choice: 'reuse', entryId: 'new', checkedOut: ['old'] } },
      }),
    });
    expect(runner.retry).toHaveBeenCalledWith(current.id);
  });
});

// Layer: unit. The service owns the input-to-persisted-details contract for own-VM claims.
it('persists public keys when claiming an own VM', async () => {
  const key = generateEd25519PublicKey();
  const remoteId = '2bad6067-3d63-4c92-b14a-5d1f04fa2bfd';
  const storage = {
    getRemote: jest.fn(async () => ({ id: remoteId, baseUrl: 'https://vm:3000' })),
    listRemoteOperations: jest.fn(async () => []),
  };
  const runner = { start: jest.fn(async (request) => request) };
  const service = new RemoteOperationsService(
    storage as never,
    runner as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    noChoices,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  await service.claim(ClaimRemoteSchema.parse({ remoteId, port: 3000, sshPublicKeys: [key] }));
  expect(runner.start).toHaveBeenCalledWith(
    expect.objectContaining({ details: expect.objectContaining({ sshPublicKeys: [key] }) }),
  );
});

// Layer: unit. Claim by address trusts only the pasted fingerprint: the certificate is
// approved before any row, operation or claim exists, and the approved one travels on.
describe('RemoteOperationsService.claim by address', () => {
  const fingerprint = 'AB'.repeat(32);
  const approved = '-----BEGIN CERTIFICATE-----\napproved\n-----END CERTIFICATE-----\n';

  function makeService(existing: Record<string, unknown> | null = null) {
    const calls: string[] = [];
    const storage = {
      listRemotes: jest.fn(async () => ({ items: existing ? [existing] : [] })),
      listRemoteOperations: jest.fn(async () => []),
      createRemote: jest.fn(async (data: Record<string, unknown>) => {
        calls.push('create');
        return { id: 'remote-new', ...data };
      }),
      updateRemoteTlsCertificate: jest.fn(async (id: string, tlsCertificate: string) => {
        calls.push('update');
        return { ...existing, id, tlsCertificate };
      }),
    };
    const remotes = {
      approveCertificate: jest.fn(async () => {
        calls.push('approve');
        return approved;
      }),
    };
    const runner = {
      start: jest.fn(async (request: Record<string, unknown>) => {
        calls.push('start');
        return request;
      }),
    };
    const service = new RemoteOperationsService(
      storage as never,
      runner as never,
      remotes as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      noChoices,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return { service, storage, remotes, runner, calls };
  }

  const body = (overrides: Record<string, unknown> = {}) =>
    ClaimRemoteSchema.parse({
      baseUrl: 'https://192.168.1.20:3000',
      certificateFingerprint: fingerprint.toLowerCase().match(/../g)!.join(':'),
      port: 3001,
      providerAuth: {},
      ...overrides,
    });

  it('approves the bootstrap certificate first, stores it on the new row and in the details', async () => {
    const { service, storage, remotes, runner, calls } = makeService();

    await service.claim(body());

    expect(calls).toEqual(['approve', 'create', 'start']);
    expect(remotes.approveCertificate).toHaveBeenCalledWith(
      'https://192.168.1.20:3000',
      fingerprint,
    );
    expect(storage.createRemote).toHaveBeenCalledWith({
      name: '192.168.1.20',
      baseUrl: 'https://192.168.1.20:3001',
      kind: 'address',
      tlsCertificate: approved,
    });
    expect(runner.start).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'claim',
        remoteId: 'remote-new',
        details: expect.objectContaining({
          bootstrapUrl: 'https://192.168.1.20:3000',
          tlsCertificate: approved,
        }),
      }),
    );
  });

  it('saves nothing and starts nothing when the fingerprint does not match', async () => {
    const { service, storage, remotes, runner } = makeService();
    remotes.approveCertificate.mockRejectedValue(
      new ConflictError('The fingerprint does not match the certificate that this address shows.'),
    );

    await expect(service.claim(body())).rejects.toThrow('The fingerprint does not match');
    expect(storage.createRemote).not.toHaveBeenCalled();
    expect(storage.updateRemoteTlsCertificate).not.toHaveBeenCalled();
    expect(runner.start).not.toHaveBeenCalled();
  });

  it('replaces the certificate of an existing row at the address with the approved one', async () => {
    const existing = {
      id: 'remote-old',
      name: 'vm',
      baseUrl: 'https://192.168.1.20:3001',
      tlsCertificate: 'stale',
    };
    const { service, storage, runner, calls } = makeService(existing);

    await service.claim(body());

    expect(calls).toEqual(['approve', 'update', 'start']);
    expect(storage.updateRemoteTlsCertificate).toHaveBeenCalledWith('remote-old', approved);
    expect(runner.start).toHaveBeenCalledWith(
      expect.objectContaining({
        remoteId: 'remote-old',
        details: expect.objectContaining({ tlsCertificate: approved }),
      }),
    );
  });

  it('keeps the certificate of an existing row while another setup of it is open', async () => {
    const existing = {
      id: 'remote-old',
      name: 'vm',
      baseUrl: 'https://192.168.1.20:3001',
      tlsCertificate: 'stale',
    };
    const { service, storage, runner } = makeService(existing);
    storage.listRemoteOperations.mockResolvedValue([
      { id: 'op-1', kind: 'claim', state: 'running', remoteId: 'remote-old', steps: [] },
    ] as never);

    await expect(service.claim(body())).rejects.toThrow('already open');
    expect(storage.updateRemoteTlsCertificate).not.toHaveBeenCalled();
    expect(runner.start).not.toHaveBeenCalled();
  });

  it('requires a fingerprint with an address, and refuses one with a registered remote', () => {
    expect(() => body({ certificateFingerprint: undefined })).toThrow(
      'Enter the SHA-256 fingerprint of the VM certificate',
    );
    expect(() => body({ certificateFingerprint: 'AB:CD' })).toThrow(
      'Enter the SHA-256 fingerprint of the VM certificate',
    );
    expect(() =>
      ClaimRemoteSchema.parse({
        remoteId: '2bad6067-3d63-4c92-b14a-5d1f04fa2bfd',
        certificateFingerprint: fingerprint,
        providerAuth: {},
      }),
    ).toThrow('give certificateFingerprint only with baseUrl');
  });
});

// Layer: unit. The initial operation details are observable at the runner boundary.
describe('RemoteOperationsService.updateHost registry', () => {
  const originalEnv = process.env;

  afterEach(() => {
    process.env = originalEnv;
    resetEnvConfig();
  });

  async function startUpdate(env: Record<string, string | undefined>) {
    process.env = { ...originalEnv, ...env };
    resetEnvConfig();
    const storage = {
      getRemote: jest.fn(async () => ({ id: 'remote-1' })),
      listRemoteOperations: jest.fn(async () => []),
    };
    const runner = { start: jest.fn(async (request) => request) };
    const service = new RemoteOperationsService(
      storage as never,
      runner as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { refresh: async () => ({ version: '0.0.1' }) } as never,
      noChoices,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return (await service.updateHost('remote-1')).details;
  }

  it('saves only the origin of HOST_NPM_REGISTRY', async () => {
    const details = await startUpdate({
      HOST_NPM_REGISTRY: 'http://user:secret@lan.test:4873/npm/',
    });
    expect(details.npmRegistry).toBe('http://lan.test:4873');
  });

  it('leaves the registry out when HOST_NPM_REGISTRY is unset', async () => {
    const details = await startUpdate({ HOST_NPM_REGISTRY: undefined });
    expect(details).not.toHaveProperty('npmRegistry');
  });
});
