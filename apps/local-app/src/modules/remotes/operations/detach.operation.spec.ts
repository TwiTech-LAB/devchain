import type { RemoteOperation } from '../../storage/models/domain.models';
import { DetachOperation } from './detach.operation';
import type { GitOwner } from '../git-owner.store';

function setup(owner: GitOwner = 'vm') {
  const fileSync = { flipBackToHost: jest.fn().mockResolvedValue(undefined) };
  const bindings = {
    get: jest.fn().mockResolvedValue({ remoteId: 'remote-1', state: 'detaching' }),
    update: jest.fn().mockResolvedValue(undefined),
  };
  const liveSync = { start: jest.fn() };
  const applier = { apply: jest.fn().mockResolvedValue(undefined) };
  const host = {
    exportReplica: jest.fn(),
    thaw: jest.fn().mockResolvedValue(undefined),
    removeGitGuard: jest.fn().mockResolvedValue({ removed: true }),
    gitCoordinatorReopen: jest.fn().mockResolvedValue(undefined),
  };
  const copyBack = {
    partialGroups: jest.fn().mockResolvedValue([]),
    finish: jest.fn().mockResolvedValue(undefined),
    copyHome: jest.fn(),
    prepareHomeCopy: jest.fn(),
  };
  const unused = {} as never;
  const detach = new DetachOperation(
    unused,
    bindings as never,
    applier as never,
    host as never,
    unused,
    liveSync as never,
    fileSync as never,
    unused,
    unused,
    copyBack as never,
    {
      clear: jest.fn(),
      get: () => owner,
      fence: () => ({ expectedGeneration: 0, transitionId: null }),
    } as never,
    {
      assertRemoteHandoff: jest.fn().mockResolvedValue(null),
      thawRemoteAdmission: jest.fn().mockResolvedValue(true),
    } as never,
    {} as never,
    { recover: async () => [] } as never,
  );
  return { detach, fileSync, bindings, liveSync, copyBack, host, applier };
}
const operation = (
  steps: Array<{ id: string; state: string }>,
  details: Record<string, unknown>,
): RemoteOperation =>
  ({
    id: 'op-detach',
    kind: 'detach',
    remoteId: 'remote-1',
    projectId: 'A',
    state: 'failed',
    steps,
    details,
  }) as unknown as RemoteOperation;

describe('DetachOperation final pull', () => {
  // The step's apply options are its contract with the replica applier.
  it('allows the Disconnect snapshot to create missing providers', async () => {
    const { detach, host, applier } = setup();
    const replica = { scope: 'detach', generatedAt: '2026-09-22T10:00:00.000Z' };
    host.exportReplica.mockResolvedValue(replica);
    const details = {};
    const step = detach.steps.find(({ id }) => id === 'final_pull')!;

    await step.run({ operation: operation([], details), details, progress: jest.fn() });

    expect(host.exportReplica).toHaveBeenCalledWith('remote-1', 'A', 'detach');
    expect(applier.apply).toHaveBeenCalledWith(replica, {
      mode: 'full',
      remoteId: 'remote-1',
      cursor: replica.generatedAt,
      createMissingProviders: true,
    });
  });
});

describe('DetachOperation rollback', () => {
  // The removal request must precede the ownership flip; no transport app is needed.
  it.each(
    (['vm', 'home'] as const).flatMap((owner) =>
      [true, false].map((installed) => ({ owner, installed })),
    ),
  )(
    "removes this attempt's VM guard only when restoring VM ownership ($owner, installed=$installed)",
    async ({ owner, installed }) => {
      const { detach, host, fileSync } = setup(owner);
      await detach.rollback(
        operation([{ id: 'file_sync_flip', state: 'failed' }], {
          markedDetaching: true,
          vmGuardInstalled: installed,
        }),
      );
      if (installed && owner === 'vm') {
        expect(host.removeGitGuard).toHaveBeenCalledWith(
          'remote-1',
          'A',
          {},
          {
            expectedGeneration: 0,
            transitionId: null,
          },
        );
        expect(host.removeGitGuard.mock.invocationCallOrder[0]).toBeLessThan(
          fileSync.flipBackToHost.mock.invocationCallOrder[0],
        );
      } else {
        expect(host.removeGitGuard).not.toHaveBeenCalled();
      }
    },
  );

  it.each([false, true])(
    'reopens VM Git admission after flipping back (force=%s)',
    async (force) => {
      const { detach, host, fileSync } = setup();
      await detach.rollback(
        operation([{ id: 'file_sync_final', state: 'failed' }], {
          markedDetaching: true,
          fileSyncPaused: true,
          gitAdmissionClosed: true,
          force,
        }),
      );
      expect(host.gitCoordinatorReopen).toHaveBeenCalledWith('remote-1', 'A');
      expect(fileSync.flipBackToHost.mock.invocationCallOrder[0]).toBeLessThan(
        host.gitCoordinatorReopen.mock.invocationCallOrder[0],
      );
    },
  );

  it('keeps the Disconnect cancel retryable when VM guard removal fails', async () => {
    const { detach, host, fileSync, bindings } = setup();
    host.removeGitGuard.mockRejectedValueOnce(new Error('hooks read-only'));
    const target = operation([{ id: 'file_sync_flip', state: 'failed' }], {
      markedDetaching: true,
      vmGuardInstalled: true,
    });
    await expect(detach.rollback(target)).rejects.toThrow('hooks read-only');
    expect(fileSync.flipBackToHost).not.toHaveBeenCalled();
    expect(bindings.update).not.toHaveBeenCalled();
    await detach.rollback(target);
    expect(bindings.update).toHaveBeenCalledWith('A', { state: 'remote' });
  });
  it('unpauses the folders the final sync paused when it failed before its flip', async () => {
    const { detach, fileSync, bindings, liveSync } = setup();

    await detach.rollback(
      operation([{ id: 'file_sync_final', state: 'failed' }], {
        markedDetaching: true,
        fileSyncPaused: true,
      }),
    );

    expect(fileSync.flipBackToHost).toHaveBeenCalledWith('remote-1', 'A', false);
    expect(bindings.update).toHaveBeenCalledWith('A', { state: 'remote' });
    expect(liveSync.start).toHaveBeenCalledWith('A', 'remote-1', { full: true });
  });

  it('leaves the folders alone when neither the final sync nor the flip touched them', async () => {
    const { detach, fileSync } = setup();

    await detach.rollback(
      operation([{ id: 'final_pull', state: 'failed' }], { markedDetaching: true }),
    );

    expect(fileSync.flipBackToHost).not.toHaveBeenCalled();
  });
});

describe('DetachOperation cancel', () => {
  it.each(['host_release', 'unbind'])('refuses a cancel after %s started', (id) => {
    const { detach } = setup();
    const started = operation(
      [
        { id: 'file_sync_final', state: 'done' },
        { id, state: 'running' },
      ],
      {},
    );
    expect(() => detach.assertCancellable(started)).toThrow(
      expect.objectContaining({
        details: expect.objectContaining({ code: 'REMOTE_OPERATION_NOT_CANCELLABLE' }),
      }),
    );
  });
});

describe('DetachOperation Docker copy home', () => {
  const ids = (steps: readonly { id: string }[]) => steps.map((step) => step.id);

  it('has the copy step only when the Disconnect asked for it, after the VM stop', () => {
    const { detach } = setup();
    expect(ids(detach.stepsFor({ force: false }))).not.toContain('docker_copy_home');
    expect(ids(detach.stepsFor({ force: false }))).toEqual(
      ids(detach.steps).filter(
        (id) => !['docker_exclude_copy_home', 'docker_copy_home'].includes(id),
      ),
    );
    const withCopy = ids(detach.stepsFor({ force: false, dockerCopyBack: { choices: {} } }));
    expect(withCopy.indexOf('docker_exclude_copy_home')).toBe(
      withCopy.indexOf('docker_stop_host') + 1,
    );
    expect(withCopy.indexOf('docker_copy_home')).toBe(
      withCopy.indexOf('docker_exclude_copy_home') + 1,
    );
    expect(withCopy.indexOf('docker_copy_home')).toBeLessThan(withCopy.indexOf('final_pull'));
  });

  it.each(['docker_exclude_copy_home', 'docker_copy_home'])(
    'skips %s on forced Disconnect or when Docker copy is off',
    (id) => {
      const { detach } = setup();
      const step = detach.steps.find((s) => s.id === id)!;
      expect(step.skip?.({ force: true, dockerCopyBack: { choices: {} } })).toBe(true);
      expect(step.skip?.({ force: false, dockerCopyBack: { choices: {} } })).toBe(false);
      expect(step.skip?.({ force: false })).toBe(true);
    },
  );

  it('prepares only when a stored step still has a Docker-copy request', async () => {
    const { detach, copyBack } = setup();
    const step = detach.steps.find((s) => s.id === 'docker_exclude_copy_home')!;
    const details: Record<string, unknown> = {};
    const run = { operation: operation([], details), details, progress: jest.fn() };
    await step.run(run);
    expect(copyBack.prepareHomeCopy).not.toHaveBeenCalled();
    details.dockerCopyBack = { choices: {} };
    await step.run(run);
    expect(copyBack.prepareHomeCopy).toHaveBeenCalledWith(run);
  });

  it('does nothing when a stored copy step runs without the opt-in', async () => {
    const { detach, copyBack } = setup();
    const step = detach.steps.find((s) => s.id === 'docker_copy_home')!;
    const details: Record<string, unknown> = { force: false };
    await step.run({
      operation: operation([{ id: 'docker_copy_home', state: 'running' }], details),
      details,
      progress: jest.fn(),
    });
    expect(copyBack.copyHome).not.toHaveBeenCalled();

    details.dockerCopyBack = { choices: {} };
    await step.run({
      operation: operation([{ id: 'docker_copy_home', state: 'running' }], details),
      details,
      progress: jest.fn(),
    });
    expect(copyBack.copyHome).toHaveBeenCalledTimes(1);
  });

  it('names the home groups a cancelled copy left incomplete, then drops the record', async () => {
    const { detach, copyBack, bindings } = setup();
    copyBack.partialGroups.mockResolvedValue(['app-db-1']);

    const result = await detach.rollback(
      operation([{ id: 'docker_copy_home', state: 'failed' }], { markedDetaching: true }),
    );

    expect(result).toEqual({ dockerCopyBackPartial: ['app-db-1'] });
    expect(bindings.update).toHaveBeenCalledWith('A', { state: 'remote' });
    expect(copyBack.finish).toHaveBeenCalledWith('op-detach');
  });

  it('keeps the copy record when giving the project back fails, so a second cancel still names it', async () => {
    const { detach, copyBack, bindings } = setup();
    copyBack.partialGroups.mockResolvedValue(['app-db-1']);
    bindings.update.mockRejectedValueOnce(new Error('storage down'));

    await expect(detach.rollback(operation([], { markedDetaching: true }))).rejects.toThrow(
      'storage down',
    );
    expect(copyBack.finish).not.toHaveBeenCalled();
  });
});

describe('DetachOperation preflight', () => {
  function preflightWith(health: Record<string, unknown>) {
    const bindings = {
      get: jest.fn().mockResolvedValue({ remoteId: 'remote-1', state: 'remote', hostCursor: null }),
      update: jest.fn().mockResolvedValue(undefined),
    };
    const liveSync = { stop: jest.fn().mockResolvedValue(undefined) };
    const fileSync = { forcedLoss: jest.fn().mockResolvedValue(null) };
    const unused = {} as never;
    const detach = new DetachOperation(
      { getState: () => ({ online: true, versionMatches: true, ...health }) } as never,
      bindings as never,
      unused,
      unused,
      unused,
      liveSync as never,
      fileSync as never,
      unused,
      unused,
      unused,
      { clear: jest.fn() } as never,
      {
        assertRemoteHandoff: jest.fn().mockResolvedValue(null),
        freezeRemoteEmpty: jest.fn().mockResolvedValue(null),
      } as never,
      {} as never,
      { recover: async () => [] } as never,
    );
    const step = detach.steps.find((definition) => definition.id === 'preflight')!;
    const saved: Record<string, unknown> = {};
    const run = (details: Record<string, unknown>) =>
      step.run({
        operation: operation([], details),
        details,
        // Only a durable report reaches storage when DevChain stops inside the step.
        progress: async (patch: Record<string, unknown>, options?: { durable?: boolean }) => {
          Object.assign(details, patch);
          if (options?.durable) Object.assign(saved, details);
        },
      } as Parameters<typeof step.run>[0]);
    return Object.assign(run, { detach, bindings, fileSync, liveSync, saved });
  }

  it("refuses a VM that rejects this PC's API key unless the disconnect is forced", async () => {
    const run = preflightWith({ apiKeyRejected: true });

    await expect(run({})).rejects.toMatchObject({ code: 'HOST_API_KEY_REJECTED' });
    await expect(run({ force: true })).resolves.toBeUndefined();
  });

  // DevChain 0.28 wrote the binding before the flag, so its stopped Disconnect has no flag.
  it.each([
    ['', (saved: Record<string, unknown>) => ({ ...saved })],
    [' in DevChain 0.28', ({ markedDetaching: _, ...saved }: Record<string, unknown>) => saved],
  ])(
    'gives the project back on cancel after DevChain stopped right after the binding write%s',
    async (_release, stored) => {
      const run = preflightWith({});
      const { detach, bindings, fileSync, liveSync, saved } = run;
      const binding = { remoteId: 'remote-1', state: 'remote', hostCursor: null };
      bindings.get.mockImplementation(async () => ({ ...binding }));
      bindings.update.mockImplementation(async (_: string, patch: { state: string }) => {
        Object.assign(binding, patch);
      });
      const pending = Object.assign(new Error('cancel the Disconnect'), {
        code: 'GIT_RECOVERY_PENDING',
      });
      Object.assign(fileSync, {
        prepareGitDisconnect: jest.fn(async (_p: string, _r: string, detaching: boolean) => {
          if (detaching) throw pending;
        }),
      });
      const start = jest.fn();
      Object.assign(liveSync, { start });
      Object.assign(detach, {
        dockerCopyBack: { partialGroups: async () => [], finish: async () => undefined },
      });

      // The stop loses the step's outcome: the retry starts from what storage has.
      await run({});
      expect(binding.state).toBe('detaching');
      const retried = stored(saved);
      await expect(run(retried)).rejects.toBe(pending);
      await detach.rollback(operation([{ id: 'preflight', state: 'failed' }], retried));

      expect(binding.state).toBe('remote');
      expect(start).toHaveBeenCalledWith('A', 'remote-1', { full: true });
    },
  );
});
