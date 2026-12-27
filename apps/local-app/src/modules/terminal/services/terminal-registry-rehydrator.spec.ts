import { TerminalRegistryRehydrator } from './terminal-registry-rehydrator.service';
import { TerminalSessionRegistry } from './terminal-session/terminal-session-registry';
import { TerminalIOService } from './terminal-io/terminal-io.service';
import type { SessionLogPromptsService } from './provider-prompt/session-log-prompts.service';
import type { PtyService } from './pty.service';
import type { SessionPresence } from './terminal-io/types';
import { checkSession } from './terminal-io/lifecycle';
import {
  FakeProcessExecutor,
  UNCLEAR_TMUX_REPLIES,
} from './process-executor/fake-process-executor';
import { SessionTerminalRuntimeService } from '../../session-terminal-runtime/session-terminal-runtime.service';
import type { SessionRunLifecycle } from '../../storage/sessions/session-run-lifecycle';

function createRehydrator(options?: {
  metas?: Array<{ sessionId: string; tmuxSessionName: string }>;
  presence?: Map<string, SessionPresence>;
  blockedSessionIds?: Set<string>;
}) {
  const sessionTerminalRuntime: Partial<SessionTerminalRuntimeService> = {
    listStartupSessions: jest.fn().mockReturnValue(options?.metas ?? []),
    canRetire: jest.fn((id: string) => !options?.blockedSessionIds?.has(id)),
    retireConfirmedLoss: jest.fn(),
    reconcileProviderStartup: jest.fn().mockResolvedValue(undefined),
  };

  const terminalIO: Partial<TerminalIOService> = {
    checkSession: jest.fn().mockImplementation(async (target: { name: string }) => {
      return options?.presence?.get(target.name) ?? 'alive';
    }),
    startHealthCheck: jest.fn(),
    getWindowSize: jest.fn().mockResolvedValue({ cols: 180, rows: 50 }),
  };

  const streaming = new Set<string>();
  const pty = {
    isStreaming: jest.fn((id: string) => streaming.has(id)),
    startStreaming: jest.fn(async (id: string, _name: string, _size: unknown) => {
      streaming.add(id);
    }),
  };

  const registry = new TerminalSessionRegistry();
  const usage = {
    adoptRunning: jest.fn().mockReturnValue(0),
    isWritable: jest.fn().mockReturnValue(true),
    wakeDrain: jest.fn(),
  };

  const logReads: string[] = [];
  const logPrompts: Pick<SessionLogPromptsService, 'onLog'> = {
    onLog: ({ sessionId }) => {
      if (registry.get(sessionId)) logReads.push(sessionId);
    },
  };

  const rehydrator = new TerminalRegistryRehydrator(
    sessionTerminalRuntime as SessionTerminalRuntimeService,
    registry,
    terminalIO as TerminalIOService,
    pty as unknown as PtyService,
    logPrompts as SessionLogPromptsService,
    usage as unknown as SessionRunLifecycle,
  );

  return {
    rehydrator,
    sessionTerminalRuntime,
    registry,
    terminalIO,
    usage,
    pty,
    streaming,
    logReads,
  };
}

describe('TerminalRegistryRehydrator', () => {
  it('populates registry from running sessions on bootstrap', async () => {
    const { rehydrator, registry } = createRehydrator({
      metas: [
        { sessionId: 'session-1', tmuxSessionName: 'tmux_1' },
        { sessionId: 'session-2', tmuxSessionName: 'tmux_2' },
      ],
    });

    await rehydrator.onApplicationBootstrap();

    expect(registry.get('session-1')).toBeDefined();
    expect(registry.get('session-1')!.tmuxSessionName).toBe('tmux_1');
    expect(registry.get('session-2')).toBeDefined();
    expect(registry.get('session-2')!.tmuxSessionName).toBe('tmux_2');
  });

  it('marks dead-tmux sessions as failed at bootstrap, preserving alive sessions', async () => {
    const { rehydrator, registry, sessionTerminalRuntime } = createRehydrator({
      metas: [
        { sessionId: 'alive', tmuxSessionName: 'tmux_alive' },
        { sessionId: 'dead', tmuxSessionName: 'tmux_dead' },
      ],
      presence: new Map<string, SessionPresence>([
        ['tmux_alive', 'alive'],
        ['tmux_dead', 'gone'],
      ]),
    });

    await rehydrator.onApplicationBootstrap();

    expect(sessionTerminalRuntime.retireConfirmedLoss).toHaveBeenCalledWith(
      'dead',
      expect.stringContaining('bootstrap'),
    );
    expect(sessionTerminalRuntime.retireConfirmedLoss).not.toHaveBeenCalledWith(
      'alive',
      expect.anything(),
    );
    expect(registry.get('alive')).toBeDefined();
    expect(registry.get('dead')).toBeUndefined();
  });

  it('reads the log of each live terminal after it is registered', async () => {
    const blockedSessionIds = new Set(['blocked']);
    const { rehydrator, logReads } = createRehydrator({
      metas: ['alive', 'dead', 'unclear', 'blocked'].map((id) => ({
        sessionId: id,
        tmuxSessionName: id,
      })),
      blockedSessionIds,
      presence: new Map<string, SessionPresence>([
        ['dead', 'gone'],
        ['unclear', 'unknown'],
      ]),
    });

    await rehydrator.onApplicationBootstrap();
    expect(logReads).toEqual(['alive']);

    // The project returns to this instance.
    blockedSessionIds.clear();
    await rehydrator.recoverProject('project-1');
    expect(logReads).toEqual(['alive', 'alive', 'blocked']);
  });

  it('adopts usage runs before it retires a dead terminal', async () => {
    const { rehydrator, sessionTerminalRuntime, usage } = createRehydrator({
      metas: [{ sessionId: 'dead', tmuxSessionName: 'tmux_dead' }],
      presence: new Map([['tmux_dead', 'gone']]),
    });

    await rehydrator.onApplicationBootstrap();

    expect(usage.adoptRunning.mock.invocationCallOrder[0]).toBeLessThan(
      (sessionTerminalRuntime.retireConfirmedLoss as jest.Mock).mock.invocationCallOrder[0],
    );
  });

  it('still rehydrates when adoption fails', async () => {
    const { rehydrator, registry, usage } = createRehydrator({
      metas: [{ sessionId: 'alive', tmuxSessionName: 'tmux_alive' }],
    });
    usage.adoptRunning.mockImplementation(() => {
      throw new Error('database busy');
    });

    await rehydrator.onApplicationBootstrap();

    expect(registry.get('alive')).toBeDefined();
  });

  it('starts a health check for rehydrated sessions but not for dead ones', async () => {
    const { rehydrator, terminalIO } = createRehydrator({
      metas: [
        { sessionId: 'alive', tmuxSessionName: 'tmux_alive' },
        { sessionId: 'dead', tmuxSessionName: 'tmux_dead' },
      ],
      presence: new Map<string, SessionPresence>([
        ['tmux_alive', 'alive'],
        ['tmux_dead', 'gone'],
      ]),
    });

    await rehydrator.onApplicationBootstrap();

    expect(terminalIO.startHealthCheck).toHaveBeenCalledWith('tmux_alive', 'alive');
    expect(terminalIO.startHealthCheck).not.toHaveBeenCalledWith('tmux_dead', 'dead');
  });

  it('verifies sessions already in registry without double-create', async () => {
    const { rehydrator, registry, terminalIO } = createRehydrator({
      metas: [{ sessionId: 'existing', tmuxSessionName: 'tmux_existing' }],
    });

    registry.create('existing', 'tmux_existing');

    await rehydrator.onApplicationBootstrap();

    expect(registry.size).toBe(1);
    expect(terminalIO.checkSession).toHaveBeenCalledWith({ name: 'tmux_existing' });
  });

  it('is a no-op when no running sessions exist', async () => {
    const { rehydrator, registry, terminalIO } = createRehydrator({
      metas: [],
    });

    await rehydrator.onApplicationBootstrap();

    expect(registry.size).toBe(0);
    expect(terminalIO.checkSession).not.toHaveBeenCalled();
  });

  it('survives concurrent rehydration race (registry.create throws already exists)', async () => {
    const { rehydrator, registry, terminalIO } = createRehydrator({
      metas: [{ sessionId: 'race', tmuxSessionName: 'tmux_race' }],
    });

    (terminalIO.checkSession as jest.Mock).mockImplementation(async () => {
      registry.create('race', 'tmux_race');
      registry.bind('race', terminalIO as TerminalIOService);
      return 'alive';
    });

    await expect(rehydrator.onApplicationBootstrap()).resolves.not.toThrow();

    expect(registry.get('race')).toBeDefined();
    expect(registry.get('race')!.tmuxSessionName).toBe('tmux_race');
  });

  it('normalizes full-history line endings through captured-output policy', async () => {
    const { rehydrator, registry, terminalIO } = createRehydrator({
      metas: [{ sessionId: 'raw', tmuxSessionName: 'tmux_raw' }],
    });
    (terminalIO as Partial<TerminalIOService>).captureHistory = jest
      .fn()
      .mockResolvedValue({ ok: true, output: 'one\ntwo' });

    await rehydrator.onApplicationBootstrap();

    const session = registry.get('raw');
    expect(session).toBeDefined();

    const frames: Array<{ type: string; payload: unknown }> = [];
    session!.stream.on('frame', (frame) => frames.push(frame));

    await session!.requestFullHistory();

    const historyFrame = frames.find((f) => f.type === 'full_history');
    expect(historyFrame).toBeDefined();
    expect((historyFrame!.payload as { ansi: string }).ansi).toBe('one\r\ntwo');
  });

  it('reconciles last with exactly the set of sessions proved dead', async () => {
    const { rehydrator, sessionTerminalRuntime, terminalIO } = createRehydrator({
      metas: [
        { sessionId: 'alive', tmuxSessionName: 'tmux_alive' },
        { sessionId: 'dead-a', tmuxSessionName: 'tmux_dead_a' },
        { sessionId: 'dead-b', tmuxSessionName: 'tmux_dead_b' },
      ],
      presence: new Map<string, SessionPresence>([
        ['tmux_alive', 'alive'],
        ['tmux_dead_a', 'gone'],
        ['tmux_dead_b', 'gone'],
      ]),
    });

    await rehydrator.onApplicationBootstrap();

    expect(sessionTerminalRuntime.reconcileProviderStartup).toHaveBeenCalledWith(
      new Set(['dead-a', 'dead-b']),
    );
    const reconcileOrder = (sessionTerminalRuntime.reconcileProviderStartup as jest.Mock).mock
      .invocationCallOrder[0];
    expect(reconcileOrder).toBeGreaterThan(
      Math.max(...(terminalIO.checkSession as jest.Mock).mock.invocationCallOrder),
    );
    expect(reconcileOrder).toBeGreaterThan(
      Math.max(
        ...(sessionTerminalRuntime.retireConfirmedLoss as jest.Mock).mock.invocationCallOrder,
      ),
    );
  });

  it('leaves a dead terminal of a project it cannot write as it is', async () => {
    const { rehydrator, sessionTerminalRuntime } = createRehydrator({
      metas: [
        { sessionId: 'mirror', tmuxSessionName: 'tmux_mirror' },
        { sessionId: 'dead', tmuxSessionName: 'tmux_dead' },
      ],
      presence: new Map<string, SessionPresence>([
        ['tmux_mirror', 'gone'],
        ['tmux_dead', 'gone'],
      ]),
      blockedSessionIds: new Set(['mirror']),
    });

    await rehydrator.onApplicationBootstrap();

    expect(sessionTerminalRuntime.retireConfirmedLoss).toHaveBeenCalledTimes(1);
    expect(sessionTerminalRuntime.retireConfirmedLoss).toHaveBeenCalledWith(
      'dead',
      expect.any(String),
    );
    expect(sessionTerminalRuntime.reconcileProviderStartup).toHaveBeenCalledWith(new Set(['dead']));
  });

  describe('output stream', () => {
    const metas = [{ sessionId: 's1', tmuxSessionName: 'tmux_1' }];
    const size = { cols: 180, rows: 50 };

    it('starts at the window size of a live session at bootstrap', async () => {
      const { rehydrator, pty, registry } = createRehydrator({ metas });
      // The stream writes into the registry entry, so the entry must exist first.
      pty.startStreaming.mockImplementation(async (id) => {
        expect(registry.get(id)).toBeDefined();
      });

      await rehydrator.onApplicationBootstrap();

      expect(pty.startStreaming.mock.calls).toEqual([['s1', 'tmux_1', size]]);
    });

    it('starts for a live session that is registered but does not stream when a project recovers', async () => {
      const { rehydrator, pty, registry } = createRehydrator({ metas });
      registry.create('s1', 'tmux_1');

      await rehydrator.recoverProject('p');

      expect(pty.startStreaming.mock.calls).toEqual([['s1', 'tmux_1', size]]);
    });

    type Setup = ReturnType<typeof createRehydrator>;
    const duringSizeRead = (setup: Setup, change: () => void) =>
      jest.mocked(setup.terminalIO.getWindowSize!).mockImplementation(async () => {
        change();
        return size;
      });

    it.each<[string, (setup: Setup) => void]>([
      [
        'the tmux session is gone',
        ({ terminalIO }) => jest.mocked(terminalIO.checkSession!).mockResolvedValue('gone'),
      ],
      [
        'the project cannot be written here',
        ({ sessionTerminalRuntime }) =>
          jest.mocked(sessionTerminalRuntime.canRetire!).mockReturnValue(false),
      ],
      [
        'tmux gives no window size',
        ({ terminalIO }) => jest.mocked(terminalIO.getWindowSize!).mockResolvedValue(null),
      ],
      ['the session already streams', ({ streaming }) => streaming.add('s1')],
      [
        'another path starts the stream during the size read',
        (setup) => duringSizeRead(setup, () => setup.streaming.add('s1')),
      ],
      [
        'the session is stopped during the size read',
        (setup) => duringSizeRead(setup, () => setup.registry.dispose('s1')),
      ],
      [
        'the registry entry is replaced during the size read',
        (setup) =>
          duringSizeRead(setup, () => {
            setup.registry.dispose('s1');
            setup.registry.create('s1', 'tmux_1');
          }),
      ],
    ])('does not start when %s', async (_case, arrange) => {
      const setup = createRehydrator({ metas });
      arrange(setup);

      await setup.rehydrator.onApplicationBootstrap();

      expect(setup.pty.startStreaming).not.toHaveBeenCalled();
    });

    it('keeps a session whose stream fails to start, and starts the next one', async () => {
      const { rehydrator, pty, registry, terminalIO, streaming } = createRehydrator({
        metas: [...metas, { sessionId: 's2', tmuxSessionName: 'tmux_2' }],
      });
      pty.startStreaming.mockRejectedValueOnce(new Error('spawn failed'));

      await rehydrator.onApplicationBootstrap();

      expect(registry.list()).toEqual(['s1', 's2']);
      expect(jest.mocked(terminalIO.startHealthCheck!).mock.calls).toEqual([
        ['tmux_1', 's1'],
        ['tmux_2', 's2'],
      ]);
      expect([...streaming]).toEqual(['s2']);
    });
  });

  describe.each(UNCLEAR_TMUX_REPLIES)('when one check gets %s', (_name, reply) => {
    async function sweep(blockedSessionIds?: Set<string>) {
      const setup = createRehydrator({
        metas: ['alive', 'unclear', 'gone'].map((id) => ({
          sessionId: id,
          tmuxSessionName: `tmux_${id}`,
        })),
        blockedSessionIds,
      });
      const executor = new FakeProcessExecutor();
      executor.enqueueResponse({ type: 'success' }, reply, {
        type: 'failure',
        stderr: `can't find session: tmux_gone`,
      });
      jest
        .mocked(setup.terminalIO.checkSession!)
        .mockImplementation((target) => checkSession(executor, target));
      await setup.rehydrator.onApplicationBootstrap();
      expect(setup.sessionTerminalRuntime.retireConfirmedLoss).toHaveBeenCalledTimes(1);
      expect(setup.sessionTerminalRuntime.retireConfirmedLoss).toHaveBeenCalledWith(
        'gone',
        expect.any(String),
      );
      expect(setup.sessionTerminalRuntime.reconcileProviderStartup).toHaveBeenCalledWith(
        new Set(['gone']),
      );
      const checked = jest.mocked(setup.terminalIO.startHealthCheck!).mock.calls;
      const streamed = setup.pty.startStreaming.mock.calls.map(([id]) => id);
      return {
        registered: setup.registry.list(),
        checked: checked.map(([, id]) => id),
        streamed,
      };
    }

    it('keeps that session, lets a health check decide, and handles the others', async () => {
      await expect(sweep()).resolves.toEqual({
        registered: ['alive', 'unclear'],
        checked: ['alive', 'unclear'],
        streamed: ['alive'],
      });
    });

    it('starts no health check for a project it cannot write', async () => {
      await expect(sweep(new Set(['unclear']))).resolves.toEqual({
        registered: ['alive'],
        checked: ['alive'],
        streamed: ['alive'],
      });
    });
  });

  describe('when a project may have become writable', () => {
    const metas = [
      { sessionId: 'alive', tmuxSessionName: 'tmux_alive' },
      { sessionId: 'dead', tmuxSessionName: 'tmux_dead' },
    ];
    const presence = new Map<string, SessionPresence>([
      ['tmux_alive', 'alive'],
      ['tmux_dead', 'gone'],
    ]);

    it.each([
      ['thaw', (r: TerminalRegistryRehydrator) => r.onProjectThawed({ projectId: 'p' })],
      [
        'binding change',
        (r: TerminalRegistryRehydrator) =>
          r.onBindingChanged({
            projectId: 'p',
            remoteId: 'vm',
            state: 'deleted',
            hostCursor: null,
            syncError: null,
          }),
      ],
    ])(
      'adopts, then retires lost terminals of the project, then wakes the drain on %s',
      async (_trigger, recover) => {
        const { rehydrator, sessionTerminalRuntime, usage } = createRehydrator({
          metas,
          presence,
        });

        await recover(rehydrator);

        expect(sessionTerminalRuntime.listStartupSessions).toHaveBeenCalledWith('p');
        expect(sessionTerminalRuntime.retireConfirmedLoss).toHaveBeenCalledWith(
          'dead',
          expect.any(String),
        );
        expect(usage.adoptRunning).toHaveBeenCalledWith('p');
        const retiredAt = (sessionTerminalRuntime.retireConfirmedLoss as jest.Mock).mock
          .invocationCallOrder[0];
        expect(usage.adoptRunning.mock.invocationCallOrder[0]).toBeLessThan(retiredAt);
        expect(usage.wakeDrain.mock.invocationCallOrder[0]).toBeGreaterThan(retiredAt);
      },
    );

    it('changes nothing for a project it still cannot write', async () => {
      const { rehydrator, sessionTerminalRuntime, terminalIO, usage } = createRehydrator({
        metas,
        presence,
      });
      usage.isWritable.mockReturnValue(false);

      await rehydrator.recoverProject('p');

      expect(terminalIO.checkSession).not.toHaveBeenCalled();
      expect(sessionTerminalRuntime.retireConfirmedLoss).not.toHaveBeenCalled();
      expect(usage.adoptRunning).not.toHaveBeenCalled();
      expect(usage.wakeDrain).not.toHaveBeenCalled();
    });
  });
});
