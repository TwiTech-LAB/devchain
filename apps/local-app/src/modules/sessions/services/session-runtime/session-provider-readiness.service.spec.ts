import type { PreflightResult, ProviderCheck } from '../../../core/services/preflight.service';
import { createMockProvider } from '../../../../../test/factories/provider';
import { SessionProviderReadinessService } from './session-provider-readiness.service';

const provider = createMockProvider({ id: 'codex-id', name: 'codex', binPath: '/bin/sh' });
const target = {
  provider,
  project: { id: 'project-1', rootPath: '/project' },
  configId: 'selected-config',
  options: '--verbose',
  configEnv: { SHARED: 'config', CONFIG_ONLY: 'yes' },
  providerEnv: { SHARED: 'provider', PROVIDER_ONLY: 'yes' },
};
const env = { SHARED: 'config', PROVIDER_ONLY: 'yes', CONFIG_ONLY: 'yes' };

function providerCheck(overrides: Partial<ProviderCheck> = {}): ProviderCheck {
  return {
    id: provider.id,
    name: provider.name,
    binPath: provider.binPath,
    binaryStatus: 'pass',
    binaryMessage: 'codex binary found',
    message: 'codex binary found',
    status: 'pass',
    mcpStatus: 'pass',
    ...overrides,
  };
}

function preflightResult(
  providers: ProviderCheck[],
  checks: PreflightResult['checks'] = [],
): PreflightResult {
  const statuses = [...providers, ...checks].map(({ status }) => status);
  return {
    providers,
    checks,
    overall: statuses.includes('fail') ? 'fail' : statuses.includes('warn') ? 'warn' : 'pass',
    supportedMcpProviders: [provider.name],
    timestamp: '2026-01-01T00:00:00.000Z',
  };
}

describe('SessionProviderReadinessService', () => {
  const adapter = {
    providerName: provider.name,
    launchRejectEnv: ['UNSUPPORTED_ENV'],
    provisionProjectPath: jest.fn(),
  };

  function setup() {
    const runChecks = jest.fn().mockResolvedValue(preflightResult([providerCheck()]));
    const ensureMcp = jest.fn().mockResolvedValue({ success: true });
    const ensureProjectProvisioning = jest.fn().mockResolvedValue({ success: true, warnings: [] });
    const readiness = new SessionProviderReadinessService(
      {} as never,
      { runChecks } as never,
      { ensureMcp, ensureProjectProvisioning } as never,
      { getAdapter: () => adapter } as never,
      {} as never,
      {} as never,
    );
    return { readiness, runChecks, ensureMcp, ensureProjectProvisioning };
  }

  it('rejects unsupported environment before looking up the binary or running preflight', async () => {
    const { readiness, runChecks, ensureMcp, ensureProjectProvisioning } = setup();
    await expect(
      readiness.check(
        {
          ...target,
          provider: { ...provider, binPath: 'missing' },
          configEnv: { PATH: '/missing', UNSUPPORTED_ENV: 'value' },
        },
        { mode: 'launch' },
      ),
    ).rejects.toThrow('UNSUPPORTED_ENV is not supported');
    expect(runChecks).not.toHaveBeenCalled();
    expect(ensureMcp).not.toHaveBeenCalled();
    expect(ensureProjectProvisioning).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'the system check',
      checks: [{ name: 'tmux', status: 'fail' as const, message: 'tmux not found' }],
      providerFailure: {},
      message: 'tmux: tmux not found',
    },
    {
      name: 'the binary',
      checks: [],
      providerFailure: { binaryStatus: 'fail' as const, message: 'codex binary not accessible' },
      message: 'codex: codex binary not accessible',
    },
    {
      name: 'provider env',
      checks: [],
      providerFailure: { providerEnvStatus: 'fail' as const, details: 'Invalid provider env vars' },
      message: 'codex: codex binary found (Invalid provider env vars)',
    },
    {
      name: 'config env',
      checks: [],
      providerFailure: { configEnvStatus: 'fail' as const, details: 'Invalid env vars' },
      message: 'codex: codex binary found (Invalid env vars)',
    },
    {
      name: 'config options',
      checks: [],
      providerFailure: {
        configOptionsStatus: 'fail' as const,
        details: 'Config options: Invalid quoting',
      },
      message: 'codex: codex binary found (Config options: Invalid quoting)',
    },
  ])(
    'refuses failure in $name before repairing MCP or provisioning trust',
    async ({ checks, providerFailure, message }) => {
      const { readiness, runChecks, ensureMcp, ensureProjectProvisioning } = setup();
      runChecks.mockResolvedValue(
        preflightResult(
          [providerCheck({ status: 'fail', mcpStatus: 'fail', ...providerFailure })],
          checks,
        ),
      );

      await expect(readiness.check(target, { mode: 'launch' })).rejects.toMatchObject({
        statusCode: 400,
        message: 'Preflight checks failed',
        details: { failedChecks: message },
      });
      expect(runChecks).toHaveBeenCalledTimes(1);
      expect(ensureMcp).not.toHaveBeenCalled();
      expect(ensureProjectProvisioning).not.toHaveBeenCalled();
    },
  );

  it.each([
    { result: 'pass', checks: [providerCheck()], failure: null },
    {
      result: 'warn',
      checks: [providerCheck({ status: 'warn', mcpStatus: 'warn', mcpMessage: 'still drifted' })],
      failure: 'codex: still drifted',
    },
    {
      result: 'missing',
      checks: [],
      failure: 'codex: Preflight returned no check for the provider',
    },
  ])(
    'repairs a failed MCP list and handles a $result recheck before trust',
    async ({ checks, failure }) => {
      const { readiness, runChecks, ensureMcp, ensureProjectProvisioning } = setup();
      runChecks
        .mockResolvedValueOnce(
          preflightResult([
            providerCheck({ status: 'fail', mcpStatus: 'fail', message: 'MCP list failed' }),
          ]),
        )
        .mockResolvedValueOnce(preflightResult(checks));

      const checked = readiness.check(target, { mode: 'launch' });
      if (failure) {
        await expect(checked).rejects.toMatchObject({
          statusCode: 400,
          message: 'Preflight checks failed',
          details: {
            failedChecks: failure,
            ...(checks.length > 0
              ? { code: 'MCP_NOT_CONFIGURED', providerId: provider.id, providerName: provider.name }
              : {}),
          },
        });
        expect(ensureProjectProvisioning).not.toHaveBeenCalled();
      } else {
        await expect(checked).resolves.toMatchObject({ provider });
        expect(ensureProjectProvisioning).toHaveBeenCalledWith(provider, '/project', { env });
        expect(runChecks.mock.invocationCallOrder[1]).toBeLessThan(
          ensureProjectProvisioning.mock.invocationCallOrder[0],
        );
      }
      expect(ensureMcp).toHaveBeenCalledWith(provider, '/project', { env });
      expect(runChecks.mock.invocationCallOrder[0]).toBeLessThan(
        ensureMcp.mock.invocationCallOrder[0],
      );
      expect(ensureMcp.mock.invocationCallOrder[0]).toBeLessThan(
        runChecks.mock.invocationCallOrder[1],
      );
      const session = {
        config: { id: target.configId, options: target.options, env: target.configEnv },
        providerOverride: { ...provider, env: target.providerEnv },
        env,
      };
      expect(runChecks.mock.calls).toEqual([
        ['/project', { session: { ...session, recheck: false } }],
        ['/project', { session: { ...session, recheck: true } }],
      ]);
    },
  );

  it.each([
    { request: { mode: 'launch' } as const, requiresCheck: false, skip: false },
    { request: { mode: 'launch' } as const, requiresCheck: false, skip: true },
    { request: { mode: 'restart' } as const, requiresCheck: false, skip: false },
    { request: { mode: 'restore', switching: false } as const, requiresCheck: false, skip: false },
    { request: { mode: 'restore', switching: true } as const, requiresCheck: true, skip: false },
    {
      request: { mode: 'copy', providerBinPath: '/bin/sh' } as const,
      requiresCheck: true,
      skip: false,
    },
    {
      request: { mode: 'copy', providerBinPath: '/bin/sh' } as const,
      requiresCheck: false,
      skip: true,
    },
  ])(
    'applies the missing check rule for $request (bypass=$skip)',
    async ({ request, requiresCheck, skip }) => {
      const { readiness, runChecks, ensureMcp, ensureProjectProvisioning } = setup();
      runChecks.mockResolvedValue(preflightResult([]));
      const saved = jest.replaceProperty(process, 'env', {
        ...process.env,
        SKIP_PREFLIGHT: skip ? '1' : '0',
      });
      try {
        const checked = readiness.check(target, request);
        if (requiresCheck) {
          await expect(checked).rejects.toMatchObject({
            statusCode: 400,
            message: 'Preflight checks failed',
            details: { failedChecks: 'codex: Preflight returned no check for the provider' },
          });
        } else {
          await expect(checked).resolves.toMatchObject({ provider });
        }
        expect(ensureMcp).not.toHaveBeenCalled();
        if (skip) {
          expect(ensureProjectProvisioning).toHaveBeenCalledWith(provider, '/project', { env });
        } else {
          expect(ensureProjectProvisioning).not.toHaveBeenCalled();
        }
      } finally {
        saved.restore();
      }
    },
  );

  it.each([{ mode: 'restore', switching: false }, { mode: 'restart' }] as const)(
    'skips trust-only provisioning for $mode when the provider passes',
    async (request) => {
      const { readiness, ensureMcp, ensureProjectProvisioning } = setup();
      await readiness.check(target, request);
      expect(ensureMcp).not.toHaveBeenCalled();
      expect(ensureProjectProvisioning).not.toHaveBeenCalled();
    },
  );
});
