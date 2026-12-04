import type { ProviderAdapter } from '../../../providers/adapters/provider-adapter.interface';
import type { ProviderRuntimePlan } from '../provider-runtime-preparation/provider-runtime-preparation.types';
import { CleanupStack } from './cleanup-stack';
import { SessionRuntimeStarter } from './session-runtime-starter.service';

jest.mock('../../../../common/logging/logger', () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

const sessionId = 'session-1';
const tmuxSessionName = 'tmux-session-1';
const tmux = { name: tmuxSessionName };
const project = { id: 'project-1', rootPath: '/workspace/project' };
const agent = { id: 'agent-1' };
const plan = { fork: null } as ProviderRuntimePlan;

function setup({ staleRegistry = false, stalePty = false } = {}) {
  let registered = staleRegistry;
  let streaming = stalePty;
  const terminalIO = {
    createEmptySession: jest.fn().mockResolvedValue(tmux),
    destroyExpectedSession: jest.fn().mockResolvedValue({ outcome: 'destroyed' }),
    setAlternateScreen: jest.fn().mockResolvedValue(undefined),
    startHealthCheck: jest.fn(),
    typeCommand: jest.fn().mockResolvedValue(undefined),
  };
  const ptyService = {
    isStreaming: jest.fn(() => streaming),
    stopStreaming: jest.fn(() => {
      streaming = false;
    }),
    startStreaming: jest.fn(async () => {
      if (streaming) throw new Error('Session already streaming');
      streaming = true;
    }),
  };
  const registry = {
    get: jest.fn(() => (registered ? { sessionId } : undefined)),
    dispose: jest.fn(() => {
      registered = false;
    }),
    create: jest.fn(() => {
      if (registered) throw new Error('TerminalSession already exists');
      registered = true;
    }),
    bind: jest.fn(),
  };
  const runtime = {
    typedArgs: ['/bin/sh', '/private/launch/session.sh'],
    rollback: jest.fn().mockResolvedValue(undefined),
    afterCommand: jest.fn().mockResolvedValue(undefined),
  };
  const preparation = { materialize: jest.fn().mockResolvedValue(runtime) };
  const hooks = { ensureHooksConfig: jest.fn().mockResolvedValue(undefined) };
  const copilot = {
    providerName: 'copilot',
    ensureHooksConfig: jest.fn().mockResolvedValue(undefined),
  };
  const devin = {
    providerName: 'devin',
    ensureHooksConfig: jest.fn().mockResolvedValue(undefined),
  };
  const events = { publish: jest.fn().mockResolvedValue(undefined) };
  const starter = new SessionRuntimeStarter(
    preparation as never,
    hooks as never,
    copilot as never,
    devin as never,
    terminalIO as never,
    ptyService as never,
    registry as never,
    events as never,
  );
  return {
    starter,
    preparation,
    hooks,
    copilot,
    devin,
    terminalIO,
    ptyService,
    registry,
    events,
    runtime,
  };
}

function startInput(providerName = 'claude', usesAlternateScreen?: boolean) {
  const adapter: ProviderAdapter & { hooksEnabled: boolean } = {
    providerName,
    hooksEnabled: true,
    buildLaunchArgs: () => ({ argv: [] }),
    ...(usesAlternateScreen !== undefined && { terminalOutputBehavior: { usesAlternateScreen } }),
  };
  return { sessionId, tmuxSessionName, project, agent, plan, adapter };
}

describe('SessionRuntimeStarter', () => {
  it.each([
    { method: 'startLaunch', alternateScreen: true, expectedGate: true },
    { method: 'startRestore', alternateScreen: undefined, expectedGate: false },
  ] as const)(
    'runs the startup steps in order through $method',
    async ({ method, alternateScreen, expectedGate }) => {
      const { starter, preparation, hooks, terminalIO, ptyService, registry, events, runtime } =
        setup();
      const result = await starter[method](
        startInput('claude', alternateScreen),
        new CleanupStack(),
      );

      expect(result).toBe(method === 'startLaunch' ? runtime : undefined);
      expect(terminalIO.createEmptySession).toHaveBeenCalledWith(tmuxSessionName, {
        cwd: project.rootPath,
      });
      expect(terminalIO.setAlternateScreen).toHaveBeenCalledWith(tmux, expectedGate);
      expect(terminalIO.startHealthCheck).toHaveBeenCalledWith(tmuxSessionName, sessionId);
      expect(registry.create).toHaveBeenCalledWith(sessionId, tmuxSessionName, {
        normalizeCapturedLineEndings: true,
      });
      expect(ptyService.startStreaming).toHaveBeenCalledWith(sessionId, tmuxSessionName);
      expect(registry.bind).toHaveBeenCalledWith(sessionId, terminalIO);
      expect(terminalIO.typeCommand).toHaveBeenCalledWith(tmux, runtime.typedArgs);
      if (method === 'startLaunch') {
        expect(events.publish).toHaveBeenCalledWith('session.starting', {
          sessionId,
          projectId: project.id,
          agentId: agent.id,
        });
      } else {
        expect(events.publish).not.toHaveBeenCalled();
      }
      const order = [
        preparation.materialize,
        hooks.ensureHooksConfig,
        terminalIO.createEmptySession,
        terminalIO.setAlternateScreen,
        terminalIO.startHealthCheck,
        ...(method === 'startRestore' ? [registry.get, ptyService.isStreaming] : []),
        registry.create,
        ptyService.startStreaming,
        registry.bind,
        ...(method === 'startLaunch' ? [events.publish] : []),
        terminalIO.typeCommand,
        runtime.afterCommand,
      ].map((step) => step.mock.invocationCallOrder[0]);
      expect(order).toEqual([...order].sort((a, b) => a - b));
    },
  );

  it.each([
    { kind: 'launch', method: 'startLaunch', providerName: 'claude', installer: 'hooks' },
    { kind: 'fork', method: 'startLaunch', providerName: 'copilot', installer: 'copilot' },
    { kind: 'restore', method: 'startRestore', providerName: 'devin', installer: 'devin' },
    { kind: 'rollback', method: 'startRestore', providerName: 'claude', installer: 'hooks' },
  ] as const)(
    'installs the selected provider hooks for $kind',
    async ({ method, providerName, installer }) => {
      const fixture = setup();

      await fixture.starter[method](startInput(providerName), new CleanupStack());

      for (const candidate of ['hooks', 'copilot', 'devin'] as const) {
        const install = fixture[candidate].ensureHooksConfig;
        if (candidate === installer) expect(install).toHaveBeenCalledWith(project.rootPath);
        else expect(install).not.toHaveBeenCalled();
      }
    },
  );

  it('skips hook setup when the adapter has no hook capability', async () => {
    const { starter, hooks, copilot, devin } = setup();
    const input = {
      ...startInput(),
      adapter: { providerName: 'opencode', buildLaunchArgs: () => ({ argv: [] }) },
    };

    await starter.startLaunch(input, new CleanupStack());

    for (const installer of [hooks, copilot, devin])
      expect(installer.ensureHooksConfig).not.toHaveBeenCalled();
  });

  it.each(['hooks', 'events'] as const)('starts the command if %s fails', async (failing) => {
    const { starter, hooks, events, terminalIO } = setup();
    const operation = failing === 'hooks' ? hooks.ensureHooksConfig : events.publish;
    operation.mockRejectedValueOnce(new Error('unavailable'));

    await starter.startLaunch(startInput(), new CleanupStack());

    expect(terminalIO.typeCommand).toHaveBeenCalledTimes(1);
  });

  it.each([
    { staleRegistry: false, stalePty: false },
    { staleRegistry: true, stalePty: false },
    { staleRegistry: false, stalePty: true },
    { staleRegistry: true, stalePty: true },
  ])(
    'sweeps stale restore resources independently ($staleRegistry registry, $stalePty PTY)',
    async ({ staleRegistry, stalePty }) => {
      const { starter, registry, ptyService } = setup({ staleRegistry, stalePty });

      await starter.startRestore(startInput(), new CleanupStack());

      expect(registry.dispose.mock.calls).toEqual(staleRegistry ? [[sessionId]] : []);
      expect(ptyService.stopStreaming.mock.calls).toEqual(stalePty ? [[sessionId]] : []);
      const order = [
        ...(staleRegistry ? [registry.dispose] : []),
        ...(stalePty ? [ptyService.stopStreaming] : []),
        registry.create,
        ptyService.startStreaming,
      ].map((step) => step.mock.invocationCallOrder[0]);
      expect(order).toEqual([...order].sort((a, b) => a - b));
    },
  );

  it('stops streaming and disposes the registry before unwinding the other compensators', async () => {
    const { starter, terminalIO, ptyService, registry, runtime } = setup();
    const cleanup = new CleanupStack();
    const rollbackRow = jest.fn().mockResolvedValue(undefined);
    cleanup.push('durable', rollbackRow);
    terminalIO.typeCommand.mockRejectedValueOnce(new Error('send-keys failed'));

    await expect(starter.startLaunch(startInput(), cleanup)).rejects.toThrow('send-keys failed');
    await cleanup.rollback({ sessionId });

    expect(ptyService.stopStreaming).toHaveBeenCalledWith(sessionId);
    expect(registry.dispose).toHaveBeenCalledWith(sessionId);
    expect(terminalIO.destroyExpectedSession).toHaveBeenCalledWith(tmux, {
      onUnknownError: 'retire',
    });
    const order = [
      ptyService.stopStreaming,
      registry.dispose,
      terminalIO.destroyExpectedSession,
      runtime.rollback,
      rollbackRow,
    ].map((step) => step.mock.invocationCallOrder[0]);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(ptyService.isStreaming()).toBe(false);
    expect(registry.get()).toBeUndefined();
  });
});
