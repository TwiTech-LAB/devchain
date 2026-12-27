import { Test } from '@nestjs/testing';
import type { AuthContext } from 'ssh2';
import { setTimeout as sleep } from 'node:timers/promises';
import { hostKey, startFakeSsh, type FakeSshServer } from '../../../common/test/fake-ssh.server';
import { fixtureTls } from '../../../common/test/tls-fixture';
import { ConflictError } from '../../../common/errors/error-types';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { HostInstallService } from '../host-install/host-install.service';
import { SshRunner } from '../host-install/ssh-runner';
import { ClaimOperation } from './claim.operation';
import { InstallHostOperation, INSTALL_HOST_TIMING } from './install-host.operation';
import { RemoteHostClient } from './remote-host.client';
import { RemoteOperationRunner } from './remote-operation.runner';
import { RemoteOperationsService } from './remote-operations.service';
import type {
  CreateRemoteOperation,
  RemoteOperation,
  UpdateRemoteOperation,
} from '../../storage/models/domain.models';

jest.mock('node:os', () => {
  const actual = jest.requireActual('node:os');
  return {
    ...actual,
    userInfo: () => ({ username: 'devchain' }),
    homedir: () => '/home/devchain',
  };
});

// A real SSH transport is required to prove that abort closes a stalled channel
// while leaving the session usable to stop the detached unit.
describe('host install cancellation over SSH', () => {
  let server: FakeSshServer;
  let install: InstallHostOperation;
  let runner: RemoteOperationRunner;
  let row: RemoteOperation;
  let commands: string[];
  let inputs: string[];
  let holdCheck: boolean;
  let holdPoll: boolean;
  let finished: boolean;
  let stopFails: boolean;
  let stopped: boolean;
  let closedCheck: boolean;
  let closedPoll: boolean;
  let polled: boolean;
  let pollFails: boolean;
  let startFails: boolean;
  let exitCode: string;
  let installer: 'active' | 'finished' | 'absent';
  let sudoRefuses: boolean;
  let holdStop: boolean;
  let releaseStop: () => void;
  let rejectPassword: boolean;
  let service: RemoteOperationsService;
  let logged: jest.SpyInstance[];
  const privateKey = hostKey();
  const claim = {
    kind: 'claim',
    steps: [],
    interrupt: jest.fn(),
    rollback: jest.fn(),
    forget: jest.fn(),
    retryFrom: jest.fn(() => null),
    assertCancellable: jest.fn(() => {
      throw new ConflictError('The claim has started.', { code: 'CLAIM_STARTED' });
    }),
  };
  const passwordSsh = { user: 'admin', password: 'login-secret', sudoPassword: 'sudo-secret' };

  beforeEach(async () => {
    commands = [];
    inputs = [];
    holdCheck = false;
    holdPoll = false;
    finished = false;
    stopFails = false;
    stopped = false;
    closedCheck = false;
    closedPoll = false;
    polled = false;
    pollFails = startFails = sudoRefuses = holdStop = rejectPassword = false;
    exitCode = '';
    installer = 'active';
    logged = [];
    jest.clearAllMocks();
    const authenticate = (context: AuthContext) =>
      context.method === 'password' && rejectPassword ? context.reject() : context.accept();
    server = await startFakeSsh(hostKey(), 0, '', authenticate, (command, stream) => {
      commands.push(command);
      stream.on('data', (data: Buffer) => inputs.push(data.toString()));
      if (command.startsWith('mktemp ')) return false;
      let output = '';
      if (command.includes('__DEVCHAIN_HOST_STATE__')) output = '__DEVCHAIN_HOST_STATE__unclaimed';
      let code = 0;
      if (command.includes(' --check') && holdCheck) {
        stream.on('close', () => {
          closedCheck = true;
        });
        return true;
      }
      if (command.includes('getent passwd')) code = 2;
      if (command.includes('/etc/devchain-host/tls/cert.pem')) output = fixtureTls.cert;
      if (command.includes('printf finished')) output = installer;
      if (command.startsWith('env LC_ALL=C sudo') && sudoRefuses) {
        stream.stderr.write('sudo: a password is required');
        code = 1;
      }
      if (command.includes('systemd-run') && startFails) code = 1;
      if (command.includes('__DEVCHAIN_EXIT__')) {
        polled = true;
        if (holdPoll) {
          stream.on('close', () => {
            closedPoll = true;
          });
          return true;
        }
        if (pollFails) code = 1;
        output = `installing\n__DEVCHAIN_EXIT__${finished ? '0' : exitCode}`;
      }
      if (command.includes('systemctl stop')) {
        code = stopFails ? 1 : 0;
        stopped = !stopFails;
        if (holdStop) {
          releaseStop = () => {
            stream.exit(0);
            stream.end();
          };
          return true;
        }
      }
      stream.exit(code);
      stream.end(output);
      return true;
    });
    const module = await Test.createTestingModule({
      providers: [
        InstallHostOperation,
        SshRunner,
        { provide: HostInstallService, useValue: { render: async () => 'install block' } },
        {
          provide: RemoteHostClient,
          useValue: {
            certificateOf: async () => fixtureTls.cert,
            runtimeAt: async () => ({ state: 'unclaimed', imageVersion: '1.4.0' }),
          },
        },
        { provide: ClaimOperation, useValue: claim },
        {
          provide: STORAGE_SERVICE,
          useValue: { updateRemoteTlsCertificate: jest.fn(async () => undefined) },
        },
        {
          provide: INSTALL_HOST_TIMING,
          useValue: {
            installTimeoutMs: 60_000,
            bootstrapTimeoutMs: 60_000,
            pollIntervalMs: 30_000,
          },
        },
      ],
    }).compile();
    install = module.get(InstallHostOperation);
    const ssh = module.get(SshRunner);
    const withSession = ssh.withSession.bind(ssh);
    jest
      .spyOn(ssh, 'withSession')
      .mockImplementation((options, use) => withSession({ ...options, port: server.port }, use));
    const storage = {
      createRemoteOperation: async (data: CreateRemoteOperation) => {
        row = { ...data, id: 'cancel-test', state: 'running', createdAt: 'now', updatedAt: 'now' };
        return structuredClone(row);
      },
      getRemoteOperation: async () => structuredClone(row),
      updateRemoteOperation: async (_id: string, data: UpdateRemoteOperation) => {
        row = { ...row, ...data };
        return structuredClone(row);
      },
    };
    runner = new RemoteOperationRunner(
      storage as never,
      { broadcastEvent: jest.fn() } as never,
      { kind: 'attach' } as never,
      { kind: 'detach' } as never,
      claim as never,
      { kind: 'update_host' } as never,
      undefined,
      undefined,
      undefined,
      install,
    );
    service = new RemoteOperationsService(
      storage as never,
      runner,
      {} as never,
      {} as never,
      {} as never,
      install,
      { resolve: async (ssh: object) => ({ credentials: ssh }) } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    install.seedCredentials('cancel-test', passwordSsh);
  });

  afterEach(async () => {
    runner.onApplicationShutdown();
    await server.close();
  });

  async function start() {
    await runner.start({
      id: 'cancel-test',
      kind: 'install_host',
      remoteId: 'remote',
      projectId: null,
      details: {
        address: '127.0.0.1',
        sshUser: 'admin',
        sshAuthKind: 'password',
        minDiskGib: 12,
        userName: 'devchain',
        homePath: '/home/devchain',
        port: 3001,
        version: '1.0.0',
        bootstrapUrl: 'https://vm:3000',
        providerAuth: {},
      },
    });
  }

  async function until(predicate: () => boolean) {
    const deadline = Date.now() + 3_000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('Condition did not become true');
      await sleep(10);
    }
  }

  it('cancels a stalled check and closes its SSH channel without waiting for the preflight deadline', async () => {
    holdCheck = true;
    await start();
    await until(() => commands.some((command) => command.includes(' --check')));
    const before = Date.now();
    const cancelled = await runner.cancel('cancel-test');
    expect(Date.now() - before).toBeLessThan(2_000);
    expect(cancelled.state).toBe('cancelled');
    await until(() => closedCheck);
    expect(commands.some((command) => command.includes('systemd-run'))).toBe(false);
    expect(claim.interrupt).toHaveBeenCalledWith('cancel-test');
    expect(install.hasCredentials('cancel-test')).toBe(false);
  });

  it.each([false, true])(
    'stops the unit and cancels promptly with stalled poll=%s',
    async (stall) => {
      holdPoll = stall;
      await start();
      await until(() => polled);
      const before = Date.now();
      const cancelled = await runner.cancel('cancel-test');
      expect(Date.now() - before).toBeLessThan(2_000);
      expect(cancelled.state).toBe('cancelled');
      expect(stopped).toBe(true);
      expect(commands.filter((command) => command.includes('systemctl stop'))).toEqual([
        expect.stringContaining("sudo -S -p '' sh -c"),
      ]);
      expect(commands.find((command) => command.includes('systemctl stop'))).toContain(
        'systemctl kill --signal=SIGKILL',
      );
      // systemd 249 (Ubuntu 22.04) rejects --kill-whom; "all" is its default.
      expect(commands.find((command) => command.includes('systemctl stop'))).not.toContain(
        '--kill-whom',
      );
      expect(commands.find((command) => command.includes('systemctl stop'))).toContain('rm -f');
      expect(commands.join('\n')).not.toContain('sudo-secret');
      expect(inputs).toContain('sudo-secret\n');
      expect(cancelled.steps.find((step) => step.id === 'wait_bootstrap')?.state).toBe('pending');
      expect(cancelled.details.installStopRequired).toBeUndefined();
      if (stall) await until(() => closedPoll);
    },
  );

  it('does not report cancelled when stopping fails, and lets a later cancel retry cleanup', async () => {
    stopFails = true;
    await start();
    await until(() => polled);
    await expect(runner.cancel('cancel-test')).rejects.toMatchObject({ code: 'conflict' });
    expect(row.state).toBe('failed');
    expect(row.details.installStopRequired).toBe(true);
    expect(install.hasCredentials('cancel-test')).toBe(true);
    stopFails = false;
    expect((await runner.cancel('cancel-test')).state).toBe('cancelled');
    expect(stopped).toBe(true);
    expect(install.hasCredentials('cancel-test')).toBe(false);
  });

  const stopCommands = () => commands.filter((command) => command.includes('systemctl stop'));
  const UNIT = 'devchain-host-install-cancel-test';

  /** The installer is started on the VM, then the step fails as after a lost connection. */
  async function failWhileInstalling() {
    installer = 'absent';
    pollFails = true;
    await start();
    await runner.whenIdle('cancel-test');
    expect(row.state).toBe('failed');
    commands = [];
  }

  it('stops the installer of a failed install, and then reports cancelled', async () => {
    await failWhileInstalling();

    expect((await service.cancel('cancel-test')).state).toBe('cancelled');

    expect(stopCommands()).toEqual([expect.stringContaining(UNIT)]);
  });

  it.each(['active', 'finished', 'absent'] as const)(
    'asks for credentials after a restart, and cancels with them when the installer is %s',
    async (state) => {
      await failWhileInstalling();
      install.forget('cancel-test');

      await expect(service.cancel('cancel-test')).rejects.toMatchObject({
        code: 'SSH_CREDENTIALS_REQUIRED',
        message: expect.stringContaining('The installer can still run on the VM.'),
      });
      expect(row.state).toBe('failed');
      expect(commands).toEqual([]);

      installer = state;
      finished = state === 'finished';
      expect((await service.cancel('cancel-test', passwordSsh)).state).toBe('cancelled');

      expect(stopCommands()).toEqual([expect.stringContaining(UNIT)]);
      expect(
        commands.filter((command) => /systemd-run|mktemp|__DEVCHAIN_EXIT__/.test(command)),
      ).toEqual([]);
      expect(claim.rollback).toHaveBeenCalledTimes(1);
      expect(row.details.cancelError).toBeUndefined();
      expect(JSON.stringify(row)).not.toMatch(/login-secret|sudo-secret/);
    },
  );

  it('keeps the operation failed after a wrong SSH password, without any credential saved', async () => {
    logged = [jest.spyOn(process.stdout, 'write'), jest.spyOn(process.stderr, 'write')];
    await failWhileInstalling();
    install.forget('cancel-test');
    rejectPassword = true;

    await expect(service.cancel('cancel-test', passwordSsh)).rejects.toMatchObject({
      code: 'SSH_AUTH_FAILED',
    });

    expect(row.state).toBe('failed');
    expect(row.details.cancelError).toMatchObject({ code: 'SSH_AUTH_FAILED' });
    const output = logged.flatMap((spy) => spy.mock.calls.map(([chunk]) => String(chunk))).join('');
    expect(JSON.stringify(row) + output).not.toMatch(/login-secret|sudo-secret/);
  });

  it.each([
    ['missing', undefined],
    ['wrong', 'wrong-sudo'],
  ])('asks again for a %s sudo password of a key login', async (_case, sudoPassword) => {
    await failWhileInstalling();
    const key = { user: 'admin', privateKey, ...(sudoPassword ? { sudoPassword } : {}) };
    sudoRefuses = true;

    await expect(service.cancel('cancel-test', key)).rejects.toMatchObject({
      code: 'SSH_SUDO_PASSWORD_REQUIRED',
    });
    expect(row.state).toBe('failed');
    expect(stopCommands()).toEqual([]);

    // Retry at the install step must ask in the same way.
    await service.retry('cancel-test', undefined, key);
    await runner.whenIdle('cancel-test');
    expect(row.steps.find((step) => step.id === 'install')?.error?.code).toBe(
      'SSH_SUDO_PASSWORD_REQUIRED',
    );

    sudoRefuses = false;
    const cancelled = await service.cancel('cancel-test', { ...key, sudoPassword: 'right-sudo' });
    expect(cancelled.state).toBe('cancelled');
    expect(stopCommands()).toHaveLength(1);
  });

  it.each([
    ['another kind of operation', { kind: 'claim' as const }],
    ['a running operation', { state: 'running' as const }],
  ])('refuses credentials for %s', async (_case, patch) => {
    await failWhileInstalling();
    row = { ...row, ...patch };
    const before = JSON.stringify(row);

    await expect(service.cancel('cancel-test', passwordSsh)).rejects.toMatchObject({
      details: { reason: 'retry_ssh_not_applicable' },
    });

    expect(JSON.stringify(row)).toBe(before);
    expect(commands).toEqual([]);
  });

  it('refuses credentials after the claim started, and changes nothing', async () => {
    await failWhileInstalling();
    row.steps = [
      ...row.steps,
      { ...row.steps[0], id: 'claim_claim', state: 'failed', startedAt: 'now' },
    ];
    const before = JSON.stringify(row);

    await expect(
      service.cancel('cancel-test', { user: 'other', password: 'other' }),
    ).rejects.toMatchObject({ code: 'conflict' });

    expect(JSON.stringify(row)).toBe(before);
    expect(commands).toEqual([]);
  });

  it('refuses other credentials while a rollback runs, which keeps its own', async () => {
    await failWhileInstalling();
    holdStop = true;
    const first = service.cancel('cancel-test');
    await until(() => stopCommands().length === 1);
    const before = JSON.stringify(row);
    const seeded = jest.spyOn(install, 'seedCredentials');

    await expect(
      service.cancel('cancel-test', { user: 'other', password: 'other' }),
    ).rejects.toMatchObject({ details: { code: 'REMOTE_OPERATION_IN_PROGRESS' } });
    expect(JSON.stringify(row)).toBe(before);
    expect(seeded).not.toHaveBeenCalled();

    releaseStop();
    expect((await first).state).toBe('cancelled');
  });

  it.each([
    ['the installer reported its exit', () => (exitCode = '7')],
    ['systemd-run failed', () => (startFails = true)],
  ])('cancels without credentials and without a stop after %s', async (_case, arrange) => {
    installer = 'absent';
    arrange();
    await start();
    await runner.whenIdle('cancel-test');
    expect(row.state).toBe('failed');
    install.forget('cancel-test');
    commands = [];

    expect((await service.cancel('cancel-test')).state).toBe('cancelled');
    expect(commands).toEqual([]);
  });

  it('finishes normally without sending a stop when no cancel is requested', async () => {
    finished = true;
    await start();
    await runner.whenIdle('cancel-test');
    expect(row.state).toBe('done');
    expect(commands.some((command) => command.includes('systemctl stop'))).toBe(false);
  });
});
