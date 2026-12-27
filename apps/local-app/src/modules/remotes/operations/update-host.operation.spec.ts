import { getAppVersion } from '../../../common/app-version';
import { resetEnvConfig } from '../../../common/config/env.config';
import type { RemoteOperation, RemoteOperationStepState } from '../../storage/models/domain.models';
import { RemoteHostRequestError } from '../transport/host-transport';
import { UpdateHostOperation } from './update-host.operation';

const operation = { id: 'op-update', remoteId: 'remote-1' } as RemoteOperation;
const progress = async () => undefined;

// Layer: unit. The preflight reads only the health port, so a stubbed state proves
// the refusal without a host or a runner.
describe('UpdateHostOperation preflight', () => {
  it("refuses a VM that rejects this PC's API key", async () => {
    const health = {
      refresh: async () => ({ online: true, apiKeyRejected: true, version: '1.0.0' }),
    };
    const update = new UpdateHostOperation(health as never, {} as never, {} as never);
    const step = update.steps.find((definition) => definition.id === 'preflight')!;
    await expect(
      step.run({ operation, details: { version: '2.0.0' }, progress }),
    ).rejects.toMatchObject({ code: 'HOST_API_KEY_REJECTED' });
  });
});

// Layer: unit. The host-client boundary captures the install request and the step exposes its details.
describe('UpdateHostOperation registry', () => {
  const originalEnv = process.env;

  afterEach(() => {
    process.env = originalEnv;
    resetEnvConfig();
  });

  function makeUpdate(host: Record<string, unknown>) {
    const update = new UpdateHostOperation(
      {} as never,
      {} as never,
      host as never,
      {
        hostUpdateTimeoutMs: 1_000,
        pollIntervalMs: 1,
      } as never,
    );
    return (id: string) => update.steps.find((definition) => definition.id === id)!;
  }

  // The registry URL holds credentials: the request gets all of it, the details only its origin.
  const registryWithCredentials = 'http://user:secret@lan.test:4873/npm/';
  const version = getAppVersion();
  it.each([
    {
      scenario: 'a home registry',
      registry: registryWithCredentials,
      registryIgnored: false,
      saved: { version, npmRegistry: 'http://lan.test:4873' },
    },
    {
      scenario: 'no home registry',
      registry: undefined,
      registryIgnored: false,
      saved: { version },
    },
    {
      scenario: 'a home registry that the VM ignored',
      registry: registryWithCredentials,
      registryIgnored: true,
      saved: { version, npmRegistry: 'http://lan.test:4873', npmRegistryIgnored: true },
    },
  ])('refreshes the saved target with $scenario', async ({ registry, registryIgnored, saved }) => {
    process.env = { ...originalEnv, HOST_NPM_REGISTRY: registry };
    resetEnvConfig();
    const requestHostUpdate = jest.fn().mockResolvedValue({ outcome: 'started', registryIgnored });
    const step = makeUpdate({
      remoteRuntime: async () => ({ version: '0.0.0-stale' }),
      requestHostUpdate,
    })('update');
    const details: Record<string, unknown> = {
      version: '0.0.0-stale',
      npmRegistry: 'http://old.test/',
      npmRegistryIgnored: true,
    };

    await step.run({ operation, details, progress });

    expect(requestHostUpdate).toHaveBeenCalledWith('remote-1', version, registry);
    expect(details).toStrictEqual(saved);
  });

  // Layer: unit. The status reply alone drives the failure shown to the caller.
  it.each([
    {
      npmRegistryIgnored: true,
      message:
        "The host could not install 2.0.0: ETARGET. This VM's version ignores HOST_NPM_REGISTRY and installed from its image's registry.",
    },
    { npmRegistryIgnored: undefined, message: 'The host could not install 2.0.0: ETARGET.' },
  ])(
    'words a failed update with ignored=$npmRegistryIgnored',
    async ({ npmRegistryIgnored, message }) => {
      const step = makeUpdate({
        remoteRuntime: async () => ({ version: '1.0.0' }),
        hostUpdateStatus: async () => ({ state: 'failed', version: '2.0.0', error: 'ETARGET' }),
      })('wait_healthy');

      await expect(
        step.run({ operation, details: { version: '2.0.0', npmRegistryIgnored }, progress }),
      ).rejects.toMatchObject({ code: 'HOST_UPDATE_FAILED', message });
    },
  );

  it.each(['https://bot:s3cr3t@npm.example/', 'https://s3cr3t@npm.example/'])(
    'removes the credentials that an older VM helper reports in %s',
    async (url) => {
      const step = makeUpdate({
        remoteRuntime: async () => ({ version: '1.0.0' }),
        hostUpdateStatus: async () => ({
          state: 'failed',
          version: '2.0.0',
          error: `npm install failed: GET ${url}devchain-cli`,
        }),
      })('wait_healthy');

      await expect(
        step.run({ operation, details: { version: '2.0.0' }, progress }),
      ).rejects.toMatchObject({
        message:
          'The host could not install 2.0.0: npm install failed: GET https://npm.example/devchain-cli.',
      });
    },
  );
});

// Layer: unit. The restart hooks decide from the saved step states and details alone.
describe('UpdateHostOperation restart point', () => {
  const update = new UpdateHostOperation({} as never, {} as never, {} as never);
  const staleVersion = '0.0.0-stale';

  function savedStep(id: string, state: RemoteOperationStepState, started = state !== 'pending') {
    return {
      id,
      label: id,
      state,
      startedAt: started ? 'started' : null,
      endedAt: null,
      error: null,
    };
  }

  it.each([
    {
      scenario: 'initial freeze failure',
      steps: [savedStep('freeze_projects', 'failed'), savedStep('update', 'pending')],
      retry: null,
      resume: null,
    },
    {
      scenario: 'unfinished update with a retained start time',
      steps: [savedStep('update', 'pending', true), savedStep('wait_healthy', 'pending')],
      retry: 'update',
      resume: 'update',
    },
    {
      scenario: 'failed wait with the current version',
      steps: [savedStep('update', 'done'), savedStep('wait_healthy', 'failed')],
      version: getAppVersion(),
      retry: 'update',
      resume: null,
    },
    {
      scenario: 'Docker failure after the wait',
      steps: [
        savedStep('update', 'done'),
        savedStep('wait_healthy', 'done'),
        savedStep('docker', 'failed'),
      ],
      retry: null,
      resume: null,
    },
    {
      scenario: 'thaw failure after the wait',
      steps: [
        savedStep('update', 'done'),
        savedStep('wait_healthy', 'done'),
        savedStep('thaw_projects', 'failed'),
      ],
      retry: null,
      resume: null,
    },
    {
      scenario: 'Docker-only update',
      steps: [savedStep('docker', 'failed')],
      versionChange: false,
      retry: null,
      resume: null,
    },
  ])(
    'chooses restart points after $scenario',
    ({ steps, version, versionChange, retry, resume }) => {
      const saved = {
        ...operation,
        steps,
        details: { version: version ?? staleVersion, versionChange },
      };
      expect(update.retryFrom(saved)).toBe(retry);
      expect(update.resumeFrom(saved)).toBe(resume);
    },
  );
});

// Layer: unit. Thaw replies from the host-client boundary determine whether the loop continues.
describe('UpdateHostOperation thaw', () => {
  const details = { version: '2.0.0', frozenProjectIds: ['p-1', 'p-2'] };
  const frozen = { ...operation, details };

  function withThawError(status: number, hostCode: string | null) {
    const error = new RemoteHostRequestError('Thaw failed', {
      remoteId: frozen.remoteId,
      path: '/api/host/projects/p-1/thaw',
      status,
      hostCode,
    });
    const thaw = jest.fn().mockRejectedValueOnce(error).mockResolvedValue(undefined);
    const update = new UpdateHostOperation({} as never, {} as never, { thaw } as never);
    const step = update.steps.find((definition) => definition.id === 'thaw_projects')!;
    return {
      error,
      thaw,
      runStep: () => step.run({ operation: frozen, details, progress }),
      update,
    };
  }

  it.each(['step', 'rollback'])('thaws the remaining project during %s', async (entryPoint) => {
    const { thaw, runStep, update } = withThawError(404, 'not_found');
    await expect(
      entryPoint === 'step' ? runStep() : update.rollback(frozen),
    ).resolves.toBeUndefined();
    expect(thaw.mock.calls).toEqual([
      ['remote-1', 'p-1'],
      ['remote-1', 'p-2'],
    ]);
  });

  it.each([
    [404, null],
    [500, 'not_found'],
  ])('propagates a thaw failure with status %i and code %s', async (status, hostCode) => {
    const { error, thaw, runStep } = withThawError(status, hostCode);
    await expect(runStep()).rejects.toBe(error);
    expect(thaw).toHaveBeenCalledTimes(1);
  });
});
