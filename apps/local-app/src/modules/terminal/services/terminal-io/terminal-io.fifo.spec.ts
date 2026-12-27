import { FOLLOW_NOTE } from '../../../../common/follow-note';
import type { EventsService } from '../../../events/services/events.service';
import type { SettingsService } from '../../../settings/services/settings.service';
import { TerminalDeliveryFacade } from '../terminal-delivery-facade.service';
import { GuestDeliveryService } from '../guest-delivery.service';
import { HumanPromptStateService, type ForcePromptSnapshot } from '../human-prompt-state.service';
import type {
  DaemonSpawnOptions,
  ExecutorResult,
  ProcessExecutorOptions,
} from '../process-executor/process-executor.port';
import { ProcessExecutor } from '../process-executor/process-executor.port';
import { TerminalIOClosingError, TerminalIOService } from './terminal-io.service';
import { ShellForegroundError } from './delivery';

const SUCCESS: ExecutorResult = {
  success: true,
  exitCode: 0,
  stdout: '',
  stderr: '',
  timedOut: false,
  truncated: false,
};

const activeServices: TerminalIOService[] = [];

function commandName(argv: readonly string[]) {
  return argv[1] === 'if-shell' ? argv[6].split(' ')[0] : argv[1];
}

class ControlledExecutor extends ProcessExecutor {
  readonly calls: ProcessExecutorOptions[] = [];
  foregroundGroup = '2345';
  server = '100';
  session = '$1';
  panePid = '1234';
  paneId = '%42';
  readonly reads: Partial<ExecutorResult>[] = [];
  onRun?: (options: ProcessExecutorOptions) => void;
  private readonly heldInputs = new Map<string, () => void>();
  private readonly inputStarted = new Map<string, () => void>();
  private readonly waitingInputs = new Map<string, Promise<ExecutorResult>>();
  private readonly failingInputs = new Set<string>();
  private heldCommand:
    | {
        command: string;
        started: Promise<void>;
        markStarted: () => void;
        released: Promise<void>;
        release: () => void;
      }
    | undefined;

  holdInput(input: string): { started: Promise<void>; release: () => void } {
    let release!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const promise = new Promise<ExecutorResult>((resolve) => {
      release = () => resolve(SUCCESS);
    });
    this.heldInputs.set(input, release);
    this.inputStarted.set(input, markStarted);
    this.waitingInputs.set(input, promise);
    return { started, release: () => this.releaseInput(input) };
  }

  releaseInput(input: string): void {
    this.heldInputs.get(input)?.();
    this.heldInputs.delete(input);
    this.inputStarted.delete(input);
    this.waitingInputs.delete(input);
  }

  failInput(input: string): void {
    this.failingInputs.add(input);
  }

  holdCommand(command: string): { started: Promise<void>; release: () => void } {
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.heldCommand = { command, started, markStarted, released, release };
    return { started, release };
  }

  async run(options: ProcessExecutorOptions): Promise<ExecutorResult> {
    this.calls.push(options);
    this.onRun?.(options);
    const heldCommand = this.heldCommand;
    if (heldCommand?.command === commandName(options.argv)) {
      heldCommand.markStarted();
      await heldCommand.released;
      this.heldCommand = undefined;
    }
    if (options.argv[1] === 'if-shell') return { ...SUCCESS, stdout: 'guest-written\n' };
    if (options.argv[1] === 'display-message' || options.argv[0] === 'ps') {
      const pane = options.argv.at(-1)?.includes('#{session_created}')
        ? [this.server, this.session, 123, this.paneId, this.panePid, 'protected-pane'].join(' ')
        : options.argv.at(-1) === '#{pane_pid} #{pane_id}'
          ? this.panePid + ' ' + this.paneId
          : options.argv.at(-1) === '#{pane_id}'
            ? this.paneId
            : this.panePid;
      const stdout = options.argv[0] === 'ps' ? this.foregroundGroup : pane;
      return { ...SUCCESS, stdout, ...this.reads.shift() };
    }
    if (options.argv[1] === 'load-buffer' && options.input) {
      const failing = [...this.failingInputs].find((input) => options.input?.includes(input));
      if (failing) {
        return { ...SUCCESS, success: false, exitCode: 1, stderr: 'load failed' };
      }
      const held = [...this.waitingInputs.keys()].find((input) => options.input?.includes(input));
      const waiting = held ? this.waitingInputs.get(held) : undefined;
      if (waiting) {
        this.inputStarted.get(held!)?.();
        return waiting;
      }
    }
    return SUCCESS;
  }

  async spawnDaemon(_options: DaemonSpawnOptions): Promise<{ pid: number }> {
    return { pid: 1 };
  }
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
}

function makeService(): {
  executor: ControlledExecutor;
  promptState: HumanPromptStateService;
  service: TerminalIOService;
} {
  const executor = new ControlledExecutor();
  const promptState = new HumanPromptStateService();
  const events = { publish: jest.fn() } as unknown as EventsService;
  const settings = { getFollowNoteEnabled: () => true } as unknown as SettingsService;
  const service = new TerminalIOService(executor, events, promptState, settings);
  activeServices.push(service);
  return { executor, promptState, service };
}

const immediateOptions = { confirm: false, postPasteDelayMs: 0, submitKeys: [] } as const;

describe('TerminalIOService pane FIFO', () => {
  afterEach(async () => {
    await Promise.all(
      activeServices.splice(0).map((service) => service.beforeApplicationShutdown()),
    );
  });

  it('runs writes for one pane in call order', async () => {
    const { executor, service } = makeService();
    executor.holdInput('first');

    const first = service.deliverImmediate({ name: 'pane-a' }, 'first', immediateOptions);
    await settle();
    const second = service.deliverImmediate({ name: 'pane-a' }, 'second', immediateOptions);
    await settle();

    expect(executor.calls.filter((call) => call.argv[1] === 'load-buffer')).toHaveLength(1);

    executor.releaseInput('first');
    await Promise.all([first, second]);

    const inputs = executor.calls
      .filter((call) => call.argv[1] === 'load-buffer')
      .map((call) => call.input);
    expect(inputs[0]).toContain('first');
    expect(inputs[1]).toContain('second');
    const states = (service as unknown as { paneDeliveryStates: Map<string, unknown> })
      .paneDeliveryStates;
    expect(states.size).toBe(0);
  });

  it('shares one FIFO across immediate, control, and confirmed delivery APIs', async () => {
    const { executor, service } = makeService();
    executor.holdInput('first');

    const immediate = service.deliverImmediate({ name: 'pane-a' }, 'first', immediateOptions);
    await settle();
    const control = service.sendControl({ name: 'pane-a' }, ['C-c']);
    const delivery = service.deliver({ name: 'pane-a' }, 'third', {
      agentId: 'agent-a',
      confirm: false,
      postPasteDelayMs: 0,
      submitKeys: [],
    });
    await settle();

    expect(executor.calls).toHaveLength(3);
    executor.releaseInput('first');
    await Promise.all([immediate, control, delivery]);

    const mutationOrder = executor.calls
      .filter((call) => call.argv[1] === 'load-buffer' || call.argv[1] === 'send-keys')
      .map((call) => (call.argv[1] === 'send-keys' ? call.argv.at(-1) : call.input));
    expect(mutationOrder[0]).toContain('first');
    expect(mutationOrder[1]).toBe('C-c');
    expect(mutationOrder[2]).toContain('third');
  });

  it('allows different panes to progress independently', async () => {
    const { executor, service } = makeService();
    executor.holdInput('blocked');

    const blocked = service.deliverImmediate({ name: 'pane-a' }, 'blocked', immediateOptions);
    await settle();
    const independent = service.deliverImmediate(
      { name: 'pane-b' },
      'independent',
      immediateOptions,
    );
    await independent;

    const inputs = executor.calls
      .filter((call) => call.argv[1] === 'load-buffer')
      .map((call) => call.input);
    expect(inputs[0]).toContain('blocked');
    expect(inputs[1]).toContain('independent');

    executor.releaseInput('blocked');
    await blocked;
  });

  // Holding an earlier write proves the process reads use the same pane lock as delivery.
  it.each(['deliver', 'deliverImmediate', 'deliverGuarded'] as const)(
    'checks the foreground process only after %s reaches the FIFO head',
    async (method) => {
      const { executor, service } = makeService();
      const held = executor.holdCommand('send-keys');
      const control = service.sendControl({ name: 'pane-a' }, ['C-c']);
      await held.started;
      const options = { ...immediateOptions, agentId: 'agent-a' };
      const pending =
        method === 'deliverGuarded'
          ? service.deliverGuarded({ name: 'pane-a' }, 'automated', options, undefined)
          : service[method]({ name: 'pane-a' }, 'automated', options);
      const refusal = expect(pending).rejects.toBeInstanceOf(ShellForegroundError);
      await settle();

      expect(executor.calls.map((call) => call.argv[1])).toEqual(['send-keys']);
      executor.foregroundGroup = '1234';
      held.release();
      await Promise.all([control, refusal]);

      expect(executor.calls.map((call) => call.argv[1])).toEqual([
        'send-keys',
        'display-message',
        '-o',
      ]);
    },
  );

  // A controlled executor exposes the last async boundary before actual tmux input.
  describe('protected foreground recovery', () => {
    const target = { name: 'protected-pane' };
    const timeout = { timedOut: true, success: false, exitCode: null };
    const failedStart = { success: false, exitCode: null };
    const options = (controller = new AbortController()) => ({
      ...immediateOptions,
      agentId: 'protected-agent',
      submitKeys: ['Enter'],
      protectedDelivery: { signal: controller.signal, isCurrent: () => true },
    });
    const commands = (executor: ControlledExecutor) =>
      executor.calls.map(({ argv }) => (argv[0] === 'ps' ? 'ps' : commandName(argv)));

    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    const sentKeys = (executor: ControlledExecutor) =>
      executor.calls
        .filter(({ argv }) => commandName(argv) === 'send-keys')
        .map(({ argv }) =>
          argv[1] === 'if-shell' ? /'([^']+)' ; display-message/.exec(argv[6])?.[1] : argv.at(-1),
        );

    it.each([
      ['deliver', 'unknown', undefined],
      ['deliverImmediate', 'unknown', undefined],
      ['deliverGuarded', 'unknown', undefined],
      ['deliver', '  /compact', false],
      ['deliverImmediate', '!git status', false],
      ['deliverGuarded', '\t!git status', false],
    ] as const)(
      '%s checks for an earlier uncertain paste when its turn starts (%#)',
      async (method, prefix, outsideText) => {
        const { service, executor } = makeService();
        const hold = executor.holdCommand('paste-buffer');
        const run = executor.run.bind(executor);
        let fail = true;
        jest.spyOn(executor, 'run').mockImplementation(async (call) => {
          const result = await run(call);
          if (fail && call.argv[1] === 'paste-buffer') {
            fail = false;
            return { ...result, success: false, exitCode: 1 };
          }
          return result;
        });
        const prior = expect(
          service.deliverImmediate(target, prefix, {
            ...options(),
            outsideText,
            bracketed: false,
            submitKeys: [],
          }),
        ).rejects.toThrow();
        await hold.started;
        const request = { ...options(), followNote: true, outsideText: false };
        const next =
          method === 'deliverGuarded'
            ? service.deliverGuarded(target, 'trusted', request, undefined)
            : service[method](target, 'trusted', request);
        hold.release();
        await jest.advanceTimersByTimeAsync(1500);
        await prior;
        await expect(next).resolves.toMatchObject({ confirmed: true });
        expect(sentKeys(executor)).toEqual(['Enter']);
      },
    );

    it.each([
      ['prefix', true],
      ['   /compact', false],
      ['\t!git status', false],
      ['\x1b/compact', false],
    ] as const)(
      'keeps follow-note eligibility specific to the pinned pane and lifetime (%#)',
      async (prefix, outside) => {
        const { service, executor, promptState } = makeService();
        const paste = (text: string, outsideText = false) =>
          service.deliverImmediate(target, text, {
            ...options(),
            outsideText,
            followNote: false,
            submitKeys: [],
          });
        async function submit(note: boolean) {
          const before = sentKeys(executor).length;
          const delivery = service.deliverImmediate(target, 'trusted', {
            ...options(),
            followNote: true,
          });
          await jest.advanceTimersByTimeAsync(500);
          await delivery;
          expect(sentKeys(executor).slice(before)).toEqual(
            note ? [FOLLOW_NOTE, 'Enter'] : ['Enter'],
          );
        }
        await paste(prefix, outside);
        await paste('trusted suffix');
        await paste('another trusted suffix');
        executor.paneId = '%43';
        await paste('  #status');
        await submit(true);
        executor.reads.push({ stdout: 'invalid' });
        await service.sendControl(target, ['Enter']);
        executor.paneId = '%42';
        await submit(false);
        await submit(true);
        await paste(prefix, outside);
        promptState.clearSession(target.name);
        await submit(true);
      },
    );

    it('keeps any-pane note exclusion and interruption monotonic across later trusted input', async () => {
      const { service, executor, promptState } = makeService();
      const state = promptState.captureTerminalInput(target.name);
      const request = { ...options(), outsideText: false, submitKeys: [] };
      await expect(
        service.deliverImmediate(target, '/compact', {
          ...request,
          firstMutationGuard: () => false,
        }),
      ).rejects.toThrow();
      expect(state.pendingPaste()).toBeUndefined();
      await service.deliver(target, '/compact', request);
      executor.paneId = '%43';
      await service.deliverImmediate(target, 'more', request);
      expect(state.pendingPaste()).toBe('no-note');
      expect(state.pendingPaste('%43')).toBe('eligible');
      executor.paneId = '%44';
      const run = executor.run.bind(executor);
      const fault = jest.spyOn(executor, 'run').mockImplementation(async (call) => {
        const result = await run(call);
        return call.argv[1] === 'paste-buffer'
          ? { ...result, success: false, exitCode: 1 }
          : result;
      });
      await expect(service.deliverImmediate(target, 'incomplete', options())).rejects.toThrow();
      fault.mockRestore();
      executor.paneId = '%45';
      await service.deliverImmediate(target, '!git status', request);
      expect(state.pendingPaste()).toBe('interrupted');
      executor.paneId = '%44';
      await service.sendControl(target, ['C-m']);
      expect(state.pendingPaste()).toBe(state.pendingPaste('%42'));
    });

    it.each(['accepted', 'uncertain', 'cancelled'])(
      'checks pending paste-only input inside the FIFO when a write is %s',
      async (mode) => {
        const { executor, service, promptState } = makeService();
        const hold = executor.holdCommand(mode === 'cancelled' ? 'load-buffer' : 'paste-buffer');
        const controller = new AbortController();
        const run = executor.run.bind(executor);
        const spy = jest.spyOn(executor, 'run');
        if (mode === 'uncertain')
          spy.mockImplementation(async (options) => {
            const result = await run(options);
            return options.argv[1] === 'paste-buffer'
              ? { ...result, success: false, exitCode: 1 }
              : result;
          });
        const action = service.deliverImmediate(target, 'outside', {
          ...options(controller),
          submitKeys: [],
        });
        await hold.started;
        const warning = service.deliverImmediate(target, 'warning', {
          ...options(),
          failureNotice: true,
        });
        if (mode === 'cancelled') controller.abort();
        hold.release();
        const [input, notice] = await Promise.allSettled([action, warning]);
        spy.mockRestore();
        expect(input.status).toBe(mode === 'accepted' ? 'fulfilled' : 'rejected');
        expect(notice.status).toBe(mode === 'cancelled' ? 'fulfilled' : 'rejected');
        expect(commands(executor).filter((c) => c === 'paste-buffer')).toHaveLength(1);
        expect(commands(executor).filter((c) => c === 'send-keys')).toHaveLength(
          mode === 'cancelled' ? 1 : 0,
        );
        if (mode !== 'cancelled') {
          promptState.recordExecutedInput(target.name);
          const failedControl = jest
            .spyOn(executor, 'run')
            .mockImplementation(async (options) =>
              options.argv[1] === 'send-keys'
                ? { ...SUCCESS, success: false, exitCode: 1 }
                : run(options),
            );
          await expect(service.sendControl(target, ['Enter'])).rejects.toThrow(
            'Failed to send keys',
          );
          failedControl.mockRestore();
          await expect(
            service.deliverImmediate(target, 'warning', { ...options(), failureNotice: true }),
          ).rejects.toThrow('paste-only');
          await service.deliverImmediate(target, 'independent', { ...options() });
          await expect(
            service.deliverImmediate(target, 'fresh', { ...options(), failureNotice: true }),
          ).resolves.toMatchObject({ confirmed: true });
        }
      },
    );

    it.each(['delivery', 'composer', 'control'])(
      'keeps the original paste pending after a %s submit to another pane',
      async (path) => {
        const { service, executor } = makeService();
        const notice = () =>
          service.deliverImmediate(target, 'notice', { ...options(), failureNotice: true });
        const submit = () => {
          if (path === 'composer')
            return service.withComposer(target, (pane) => pane.submit(() => undefined));
          if (path === 'control') return service.sendControl(target, ['Enter']);
          return service.deliverImmediate(target, 'independent', options());
        };
        await service.deliverImmediate(target, 'outside', { ...options(), submitKeys: [] });
        executor.paneId = '%43';
        await submit();
        expect(
          executor.calls.filter((call) => call.argv[1] === 'send-keys').at(-1)?.argv,
        ).toContain('%43');
        executor.paneId = '%42';
        await expect(notice()).rejects.toThrow('paste-only');
        expect(
          executor.calls.filter(
            (call) => call.argv[1] === 'paste-buffer' && call.argv.at(-1) === '%42',
          ),
        ).toHaveLength(1);
        await submit();
        await expect(notice()).resolves.toMatchObject({ confirmed: true });
      },
    );

    it('keeps two pending pastes independent for a single session', async () => {
      const { service, executor } = makeService();
      const notice = () =>
        service.deliverImmediate(target, 'notice', { ...options(), failureNotice: true });
      await service.deliverImmediate(target, 'outside', { ...options(), submitKeys: [] });
      executor.paneId = '%43';
      await expect(notice()).resolves.toMatchObject({ confirmed: true });
      await service.deliverImmediate(target, 'another', { ...options(), submitKeys: [] });
      executor.paneId = '%42';
      await expect(notice()).rejects.toThrow('paste-only');
      await service.deliverImmediate(target, 'independent', options());
      await expect(notice()).resolves.toMatchObject({ confirmed: true });
      executor.paneId = '%43';
      await expect(notice()).rejects.toThrow('paste-only');
    });

    it.each(['delivery', 'control', 'tty'])(
      'retains the paste after an unproven %s submit',
      async (path) => {
        const { service, executor } = makeService();
        await service.deliverImmediate(target, 'outside', { ...options(), submitKeys: [] });
        if (path === 'delivery') {
          executor.reads.push({ stdout: 'invalid' });
          await service.deliverImmediate(target, 'unbound', {
            humanPrompt: true,
            requireForegroundProgram: false,
            confirm: false,
            postPasteDelayMs: 0,
          });
        } else {
          executor.reads.push({ stdout: 'invalid' });
          await service.sendControl(
            target,
            ['Enter'],
            path === 'tty' ? new AbortController().signal : undefined,
          );
        }
        await expect(
          service.deliverImmediate(target, 'notice', { ...options(), failureNotice: true }),
        ).rejects.toThrow('paste-only');
      },
    );

    const registered = (isCurrent: () => Promise<boolean>) => ({
      ...target,
      registration: {
        guestId: 'guest-1',
        sessionIdentity: '100 $1 123',
        projectId: 'project-1',
        tmuxSessionId: target.name,
        isCurrent,
      },
    });

    it.each(['timeout', 'dispose', 'shutdown'] as const)(
      'releases the queue after a stalled registered guest read on %s and ignores a late success',
      async (reason) => {
        const { service, executor, promptState } = makeService();
        const guest = new GuestDeliveryService(service);
        let resume!: (accepted: boolean) => void;
        const check = jest.fn(
          () =>
            new Promise<boolean>((resolve) => {
              resume = resolve;
            }),
        );
        const pending = guest.deliverToGuest(registered(check), 'old');
        await jest.advanceTimersByTimeAsync(1);
        expect(check).toHaveBeenCalledTimes(1);
        expect(commands(executor)).toEqual(['display-message']);
        if (reason === 'dispose') promptState.clearSession(target.name);
        const shutdown = reason === 'shutdown' ? service.beforeApplicationShutdown() : undefined;
        await jest.advanceTimersByTimeAsync(reason === 'timeout' ? 5000 : 1);
        await expect(pending).resolves.toMatchObject({ delivered: false });
        if (!shutdown) {
          const next = guest.deliverToGuest(
            registered(async () => true),
            'new',
          );
          await jest.advanceTimersByTimeAsync(500);
          await expect(next).resolves.toEqual({ delivered: true });
        }
        await shutdown;
        resume(true);
        await jest.advanceTimersByTimeAsync(500);
        expect(commands(executor).filter((c) => c === 'paste-buffer')).toHaveLength(
          shutdown ? 0 : 1,
        );
        expect(sentKeys(executor)).toEqual(shutdown ? [] : ['Enter']);
      },
    );

    it('rejects a registered guest read that exhausts the remaining physical lookup budget', async () => {
      const { service, executor, promptState } = makeService();
      const guest = new GuestDeliveryService(service);
      let now = 0;
      const clock = jest.spyOn(performance, 'now').mockImplementation(() => now);
      executor.onRun = ({ argv }) => {
        if (argv[1] === 'display-message') now += 3000;
      };
      try {
        const send = guest.deliverToGuest(
          registered(async () => {
            now += 2000;
            return true;
          }),
          'late',
        );
        await jest.advanceTimersByTimeAsync(500);
        await expect(send).resolves.toEqual({ delivered: false, error: 'Guest delivery failed' });
        expect(commands(executor)).toEqual(['display-message']);
        expect(promptState.captureTerminalInput(target.name).pendingPaste()).toBeUndefined();
      } finally {
        clock.mockRestore();
      }
    });

    it.each([1, 2, 3])(
      'checks registration after the physical read and rejects a missing row at stage %i',
      async (stage) => {
        const { service, executor, promptState } = makeService();
        const guest = new GuestDeliveryService(service);
        let n = 0;
        const check = jest.fn(async () => {
          expect(commands(executor).at(-1)).toBe('display-message');
          return ++n !== stage;
        });
        const send = guest.deliverToGuest(registered(check), 'protected');
        await jest.advanceTimersByTimeAsync(500);
        await expect(send).resolves.toEqual({ delivered: false, error: 'Guest delivery failed' });
        expect(n).toBe(stage);
        expect(commands(executor).filter((c) => c === 'paste-buffer')).toHaveLength(
          stage === 3 ? 1 : 0,
        );
        expect(sentKeys(executor)).toEqual([]);
        expect(promptState.captureTerminalInput(target.name).pendingPaste()).toBe(
          stage === 3 ? 'interrupted' : undefined,
        );
      },
    );

    it.each(['row', 'server', 'session', 'creation'] as const)(
      'does not adopt a new guest lifetime from stale %s evidence or disturb a managed paste',
      async (change) => {
        const { service, executor, promptState } = makeService();
        const guest = new GuestDeliveryService(service);
        const original = guest.deliverToGuest(
          registered(async () => true),
          'first',
          { submitKeys: [] },
        );
        await jest.advanceTimersByTimeAsync(500);
        await original;
        executor.paneId = '%43';
        await service.deliverImmediate(target, 'prefix', {
          ...options(),
          outsideText: false,
          submitKeys: [],
        });
        const state = promptState.captureTerminalInput(target.name);
        if (change === 'server' || change === 'row') executor.server = '101';
        if (change === 'session') executor.session = '$2';
        if (change === 'creation')
          executor.reads.push({ stdout: '100 $1 124 %42 1234 protected-pane' });
        executor.paneId = '%42';
        executor.calls.length = 0;
        const selected = registered(async () => change !== 'row');
        if (change === 'row') selected.registration.sessionIdentity = '101 $1 123';
        const stale = guest.deliverToGuest(selected, 'stale');
        await jest.advanceTimersByTimeAsync(500);
        await expect(stale).resolves.toMatchObject({ delivered: false });
        expect(commands(executor)).toEqual(['display-message']);
        expect(state.pendingPaste('%42')).toBe('no-note');
        expect(state.pendingPaste('%43')).toBe('eligible');
      },
    );

    const validGuest = '100 $1 123 %42 1234 protected-pane';
    it.each([
      { stdout: '' },
      { stdout: 'invalid' },
      { stdout: validGuest + '-other' },
      { stdout: validGuest + '\n' + validGuest },
      { stdout: validGuest.replace('%42', '42') },
      { stdout: validGuest.replace('1234', '0') },
      { stdout: validGuest, success: false, exitCode: 1 },
      { stdout: validGuest, timedOut: true },
      { stdout: validGuest, truncated: true },
    ])('refuses unusable guest evidence %# before any input', async (read) => {
      const { service, executor, promptState } = makeService();
      const guest = new GuestDeliveryService(service);
      executor.reads.push(read);
      const send = guest.deliverToGuest(target, 'outside');
      await jest.advanceTimersByTimeAsync(500);
      await expect(send).resolves.toMatchObject({ delivered: false });
      expect(commands(executor)).toEqual(['display-message']);
      expect(executor.calls[0].argv).toContain('=protected-pane:');
      expect(promptState.captureTerminalInput(target.name).pendingPaste()).toBeUndefined();
      await service.deliverImmediate(target, 'notice', { ...options(), failureNotice: true });
    });

    it.each([1, 2, 3])(
      'rejects a valid guest reply when read %i finishes before an overdue timer fires',
      async (late) => {
        const { service, executor, promptState } = makeService();
        const guest = new GuestDeliveryService(service);
        let reads = 0;
        let now = 0;
        const clock = jest.spyOn(performance, 'now').mockImplementation(() => now);
        executor.onRun = ({ argv }) => {
          if (argv[1] === 'display-message' && ++reads === late) now += 5000;
        };
        try {
          const send = guest.deliverToGuest(target, 'outside');
          await jest.advanceTimersByTimeAsync(500);
          await expect(send).resolves.toMatchObject({ delivered: false });
          expect(
            commands(executor).filter((c) => c === 'paste-buffer' || c === 'send-keys'),
          ).toEqual(late === 3 ? ['paste-buffer'] : []);
          if (late === 1) expect(commands(executor)).toEqual(['display-message']);
          expect(promptState.captureTerminalInput(target.name).pendingPaste()).toBe(
            late === 3 ? 'interrupted' : undefined,
          );
        } finally {
          clock.mockRestore();
        }
      },
    );

    it('discards late guest lookup evidence without altering the next send', async () => {
      const { service, executor, promptState } = makeService();
      const guest = new GuestDeliveryService(service);
      const held = executor.holdCommand('display-message');
      const pending = guest.deliverToGuest(target, 'old');
      await held.started;
      await jest.advanceTimersByTimeAsync(10000);
      await expect(pending).resolves.toMatchObject({ delivered: false });
      held.release();
      await jest.advanceTimersByTimeAsync(500);
      expect(commands(executor)).toEqual(['display-message']);
      expect(promptState.captureTerminalInput(target.name).pendingPaste()).toBeUndefined();
    });

    it('shares guest and managed pending input until a proven submission', async () => {
      const { service, executor, promptState } = makeService();
      const guest = new GuestDeliveryService(service);
      const paste = guest.deliverToGuest(target, 'outside', { submitKeys: [] });
      await jest.advanceTimersByTimeAsync(500);
      await expect(paste).resolves.toEqual({ delivered: true });
      expect(commands(executor)).not.toContain('ps');
      expect(promptState.captureTerminalInput(target.name).pendingPaste()).toBe('no-note');
      await expect(
        service.deliverImmediate(target, 'warning', { ...options(), failureNotice: true }),
      ).rejects.toThrow('paste-only');
      await service.deliverImmediate(target, 'pinned submit', options());
      await service.deliverImmediate(target, 'warning', { ...options(), failureNotice: true });
    });

    it('does not erase or broaden a pinned restriction with human paste and unproven TTY Enter', async () => {
      const { service, executor } = makeService();
      const warn = () =>
        service.deliverImmediate(target, 'notice', { ...options(), failureNotice: true });
      await service.deliverImmediate(target, 'outside', { ...options(), submitKeys: [] });
      await service.deliverImmediate(target, 'human', {
        ...immediateOptions,
        humanPrompt: true,
        requireForegroundProgram: false,
      });
      executor.reads.push({ stdout: 'unknown' });
      await service.sendControl(target, ['Enter'], new AbortController().signal);
      await expect(warn()).rejects.toThrow('paste-only');
      executor.paneId = '%43';
      await expect(warn()).resolves.toMatchObject({ confirmed: true });
      executor.paneId = '%42';
      await expect(warn()).rejects.toThrow('paste-only');
      expect(commands(executor).filter((c) => c === 'send-keys')).toHaveLength(2);
    });

    it.each(['paste', 'submit'])(
      'keeps the original terminal lifetime when a draft ends during a %s',
      async (phase) => {
        const { service, executor, promptState } = makeService();
        if (phase === 'submit')
          await service.deliverImmediate(target, 'prior', { ...options(), submitKeys: [] });
        const hold = executor.holdCommand(phase === 'paste' ? 'paste-buffer' : 'send-keys');
        const delivery = service.deliverImmediate(target, 'pending', {
          ...options(),
          submitKeys: phase === 'paste' ? [] : ['Enter'],
        });
        await hold.started;
        const draft = promptState.recordPromptText(target.name);
        promptState.transitionToAwaiting(target.name, draft.generation);
        hold.release();
        await delivery;
        const notice = service.deliverImmediate(target, 'notice', {
          ...options(),
          failureNotice: true,
        });
        if (phase === 'paste') await expect(notice).rejects.toThrow('paste-only');
        else await expect(notice).resolves.toMatchObject({ confirmed: true });
      },
    );

    it.each(['clear', 'clearSession'])(
      'rejects queued and preparing work when %s retires the captured lifetime',
      async (clear) => {
        const { service, executor, promptState } = makeService();
        const held = executor.holdCommand('load-buffer');
        const first = service.deliverImmediate(target, 'preparing', immediateOptions);
        await held.started;
        const queued = service.deliverImmediate(target, 'waiting', immediateOptions);
        if (clear === 'clear') promptState.clear();
        else promptState.clearSession(target.name);
        held.release();
        const results = await Promise.allSettled([first, queued]);
        expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
        expect(commands(executor)).not.toContain('paste-buffer');
        await expect(
          service.deliverImmediate(target, 'fresh', { ...options(), failureNotice: true }),
        ).resolves.toMatchObject({ confirmed: true });
      },
    );

    it.each(['pasteText', 'pasteImage', 'submit'] as const)(
      'checks the captured terminal again before composer %s',
      async (kind) => {
        const { service, executor, promptState } = makeService();
        const held = executor.holdCommand(kind === 'submit' ? '-o' : 'load-buffer');
        const current = jest.fn();
        const work = service.withComposer(target, async (pane) => {
          if (kind === 'submit') await pane.submit(current);
          if (kind === 'pasteText') await pane.pasteText('text', current);
          if (kind === 'pasteImage')
            await pane.pasteImage('/synthetic/image.png', 'claude', current);
        });
        const outcome = expect(work).rejects.toThrow();
        await held.started;
        promptState.clearSession(target.name);
        const draft = promptState.captureDraftTarget(target.name);
        held.release();
        await jest.advanceTimersByTimeAsync(500);
        await outcome;
        expect(sentKeys(executor)).toEqual([]);
        expect(commands(executor)).not.toContain('paste-buffer');
        expect(promptState.isCurrentDraftTarget(target.name, draft)).toBe(true);
      },
    );

    it('never checkpoints a disposed terminal after a delayed composer snapshot', async () => {
      const { service, executor, promptState } = makeService();
      const held = executor.holdCommand('display-message');
      const work = service.withComposer(target, async (pane) => {
        await pane.snapshot('%42');
        return pane.checkpoint();
      });
      await held.started;
      promptState.clearSession(target.name);
      const token = promptState.rememberPaneContinuation(target.name);
      held.release();
      await expect(work).rejects.toThrow();
      expect(promptState.takePaneContinuation(target.name)).toBe(token);
    });

    it.each(['control', 'composer', 'delivery'])(
      'does not let a late %s completion clear a new lifetime',
      async (kind) => {
        const { service, executor, promptState } = makeService();
        await service.deliverImmediate(target, 'old', { ...options(), submitKeys: [] });
        const held = executor.holdCommand('send-keys');
        const late =
          kind === 'control'
            ? service.sendControl(target, ['Enter'])
            : kind === 'composer'
              ? service.withComposer(target, (pane) => pane.submit(() => undefined))
              : service.deliverImmediate(target, 'prior', options());
        await held.started;
        promptState.clearSession(target.name);
        const replacement = new TerminalIOService(executor, {} as never, promptState, {} as never);
        activeServices.push(replacement);
        await replacement.deliverImmediate(target, 'new', { ...options(), submitKeys: [] });
        held.release();
        await Promise.allSettled([late]);
        await expect(
          replacement.deliverImmediate(target, 'notice', { ...options(), failureNotice: true }),
        ).rejects.toThrow('paste-only');
      },
    );

    it.each(['tty', 'form'])(
      'pins a restricted %s Enter, without a second submit or an extra foreground check',
      async (kind) => {
        const { service, executor } = makeService();
        await service.deliverImmediate(target, 'pending', { ...options(), submitKeys: [] });
        executor.calls.length = 0;
        if (kind === 'tty')
          await service.sendControl(target, ['Enter'], new AbortController().signal);
        else
          await service.deliverImmediate(target, 'human', {
            humanPrompt: true,
            requireForegroundProgram: false,
            postPasteDelayMs: 0,
          });
        expect(
          executor.calls.filter((call) => call.argv[1] === 'send-keys').map((call) => call.argv),
        ).toEqual([['tmux', 'send-keys', '-t', '%42', 'Enter']]);
        expect(commands(executor)).not.toContain('ps');
        await expect(
          service.deliverImmediate(target, 'notice', { ...options(), failureNotice: true }),
        ).resolves.toMatchObject({ confirmed: true });
      },
    );

    it.each(['dispose', 'shutdown', 'cancel'])(
      'does not send Enter if %s wins during restricted pane resolution',
      async (reason) => {
        const { service, executor, promptState } = makeService();
        await service.deliverImmediate(target, 'outside', { ...options(), submitKeys: [] });
        const lifetime = new AbortController();
        const hold = executor.holdCommand('display-message');
        const pending = service.sendControl(target, ['Enter'], lifetime.signal);
        const rejected = expect(pending).rejects.toThrow();
        await hold.started;
        if (reason === 'dispose') promptState.clearSession(target.name);
        if (reason === 'cancel') lifetime.abort();
        const shutdown = reason === 'shutdown' ? service.beforeApplicationShutdown() : undefined;
        hold.release();
        await rejected;
        await shutdown;
        expect(commands(executor)).not.toContain('send-keys');
      },
    );

    it('never retries a failed human submission or treats it as proof of clearing input', async () => {
      const { service, executor } = makeService();
      await service.deliverImmediate(target, 'outside', { ...options(), submitKeys: [] });
      const run = executor.run.bind(executor);
      const mock = jest.spyOn(executor, 'run').mockImplementation(async (options) => {
        const result = await run(options);
        return options.argv[1] === 'send-keys'
          ? { ...result, success: false, exitCode: 1 }
          : result;
      });
      const work = service.deliverImmediate(target, 'human', {
        humanPrompt: true,
        requireForegroundProgram: false,
        postPasteDelayMs: 0,
      });
      const failed = expect(work).rejects.toThrow('Failed to send keys');
      await jest.advanceTimersByTimeAsync(500);
      await failed;
      mock.mockRestore();
      expect(commands(executor).filter((c) => c === 'send-keys')).toHaveLength(1);
      await expect(
        service.deliverImmediate(target, 'notice', { ...options(), failureNotice: true }),
      ).rejects.toThrow('paste-only');
    });

    it('keeps later FIFO work out after a failed submit with no protection options', async () => {
      const { service, executor } = makeService();
      const hold = executor.holdCommand('paste-buffer');
      const first = service.deliverImmediate(target, 'first', { postPasteDelayMs: 0 });
      await hold.started;
      const next = new TerminalDeliveryFacade(service).deliverToAgent(
        { tmuxSessionId: target.name },
        'next',
        { preKeys: ['Escape'], postPasteDelayMs: 0 },
      );
      executor.reads.push({}, failedStart);
      hold.release();
      await expect(first).rejects.toMatchObject({
        stage: 'submit',
        attempt: 1,
        writePossible: true,
      });
      await expect(next).resolves.toMatchObject({
        delivered: false,
        error: expect.stringMatching(/earlier input/i),
      });
      expect(
        executor.calls
          .filter((call) => call.argv[1] === 'paste-buffer')
          .map((call) => call.argv.at(-1)),
      ).toEqual(['%42']);
      expect(commands(executor)).not.toContain('send-keys');
      executor.paneId = '%43';
      await service.deliverImmediate(target, 'other pane', { postPasteDelayMs: 0 });
      expect(executor.calls.at(-1)?.argv).toEqual(['tmux', 'send-keys', '-t', '%43', 'Enter']);
    });

    it('keeps a successful custom sequence separate from a known submission', async () => {
      const { service } = makeService();
      const custom = () =>
        service.deliverImmediate(target, 'custom', { submitKeys: ['Tab'], postPasteDelayMs: 0 });
      const warn = () =>
        service.deliverImmediate(target, 'warning', { ...options(), failureNotice: true });
      await custom();
      await expect(warn()).resolves.toMatchObject({ confirmed: true });
      await service.deliverImmediate(target, 'outside', { ...options(), submitKeys: [] });
      await custom();
      await expect(warn()).rejects.toThrow('paste-only');
      await service.deliverImmediate(target, 'normal', {
        postPasteDelayMs: 0,
        submitKeys: ['C-m'],
      });
      await expect(warn()).resolves.toMatchObject({ confirmed: true });
    });

    it.each(['paste-buffer', 'send-keys'])(
      'keeps an uncertain guest %s on its original pane across selection changes',
      async (command) => {
        const { service, executor, promptState } = makeService();
        const guest = new GuestDeliveryService(service);
        const run = executor.run.bind(executor);
        const fault = jest.spyOn(executor, 'run').mockImplementation(async (call) => {
          const result = await run(call);
          return commandName(call.argv) === command
            ? { ...result, success: false, exitCode: 1 }
            : result;
        });
        const first = guest.deliverToGuest(target, 'outside');
        await jest.advanceTimersByTimeAsync(800);
        await expect(first).resolves.toMatchObject({ delivered: false });
        fault.mockRestore();
        expect(commands(executor).filter((c) => c === command)).toHaveLength(1);
        expect(commands(executor)).toContain('delete-buffer');
        expect(commands(executor)).not.toContain('ps');
        for (const { argv } of executor.calls.filter((c) =>
          ['paste-buffer', 'send-keys'].includes(commandName(c.argv)),
        )) {
          expect(argv.slice(0, 5)).toEqual(['tmux', 'if-shell', '-F', '-t', '%42']);
          expect(argv[5]).toContain(',' + validGuest + '}');
          expect(argv[6]).toContain('-t %42');
        }
        const state = promptState.captureTerminalInput(target.name);
        expect(state.pendingPaste('%42')).toBe('interrupted');
        executor.paneId = '%43';
        const other = guest.deliverToGuest(target, 'other');
        await jest.advanceTimersByTimeAsync(500);
        await expect(other).resolves.toEqual({ delivered: true });
        executor.paneId = '%42';
        await expect(service.deliverImmediate(target, 'managed', options())).rejects.toMatchObject({
          name: 'InterruptedPasteError',
        });
        await expect(guest.deliverToGuest(target, 'guest')).resolves.toMatchObject({
          delivered: false,
        });
        await service.sendControl(target, ['C-m']);
        expect(state.pendingPaste()).toBeUndefined();
      },
    );

    it.each(['session', 'server'] as const)(
      'retires only guest input on verified %s replacement at the FIFO head',
      async (change) => {
        const { service, executor, promptState } = makeService();
        const guest = new GuestDeliveryService(service);
        executor.paneId = '%43';
        await service.deliverImmediate(target, 'managed', { ...options(), submitKeys: [] });
        executor.paneId = '%42';
        const original = guest.deliverToGuest(target, 'prefix', { submitKeys: [] });
        await jest.advanceTimersByTimeAsync(500);
        await original;
        const state = promptState.captureTerminalInput(target.name);
        const draft = promptState.recordPromptText(target.name);
        const draftTarget = promptState.captureDraftTarget(target.name);
        const token = promptState.rememberPaneContinuation(target.name);
        if (change === 'server') executor.server = '101';
        else executor.session = '$2';
        executor.calls.length = 0;
        const held = executor.holdCommand('display-message');
        const first = guest.deliverToGuest(target, 'first');
        await held.started;
        const next = guest.deliverToGuest(target, 'next');
        held.release();
        await jest.advanceTimersByTimeAsync(1000);
        await expect(Promise.all([first, next])).resolves.toEqual([
          { delivered: true },
          { delivered: true },
        ]);
        expect(
          executor.calls.filter((c) => c.argv[1] === 'load-buffer').map((c) => c.input),
        ).toEqual(['\x1b[200~first\x1b[201~', '\x1b[200~next\x1b[201~']);
        expect(sentKeys(executor)).toEqual(['Enter', 'Enter']);
        expect(state.pendingPaste('%42')).toBeUndefined();
        expect(state.pendingPaste('%43')).toBe('no-note');
        expect(state.signal.aborted).toBe(false);
        expect(promptState.getState(target.name)).toEqual(draft);
        expect(promptState.isCurrentDraftTarget(target.name, draftTarget)).toBe(true);
        expect(promptState.takePaneContinuation(target.name)).toBe(token);
      },
    );

    it.each(['paste-buffer', 'send-keys'])(
      'ignores a retired guest’s late %s result on a reused pane',
      async (stage) => {
        const { service, executor, promptState } = makeService();
        const held = executor.holdCommand(stage);
        const old = new GuestDeliveryService(service).deliverToGuest(target, 'old');
        await jest.advanceTimersByTimeAsync(500);
        await held.started;
        const replacementExecutor = new ControlledExecutor();
        replacementExecutor.server = '101';
        const replacement = new TerminalIOService(
          replacementExecutor,
          {} as never,
          promptState,
          {} as never,
        );
        activeServices.push(replacement);
        const send = new GuestDeliveryService(replacement).deliverToGuest(target, 'new', {
          submitKeys: [],
        });
        await jest.advanceTimersByTimeAsync(500);
        await expect(send).resolves.toEqual({ delivered: true });
        const current = promptState.captureTerminalInput(target.name).captureComposer();
        held.release();
        await jest.advanceTimersByTimeAsync(500);
        await old;
        expect(current('%42')).toBe(true);
        expect(sentKeys(executor)).toEqual(stage === 'paste-buffer' ? [] : ['Enter']);
        expect(promptState.captureTerminalInput(target.name).pendingPaste('%42')).toBe('no-note');
      },
    );

    it.each(['load-buffer', 'paste-buffer'])(
      'never retargets a guest when its server changes during %s',
      async (stage) => {
        const { service, executor } = makeService();
        const guest = new GuestDeliveryService(service);
        const held = executor.holdCommand(stage);
        const old = guest.deliverToGuest(target, 'old');
        await held.started;
        executor.server = '101';
        const replacement = guest.deliverToGuest(target, 'new');
        held.release();
        await jest.advanceTimersByTimeAsync(1200);
        await expect(Promise.all([old, replacement])).resolves.toEqual([
          expect.objectContaining({ delivered: false }),
          { delivered: true },
        ]);
        expect(sentKeys(executor)).toEqual(['Enter']);
        expect(commands(executor).filter((c) => c === 'paste-buffer')).toHaveLength(
          stage === 'load-buffer' ? 1 : 2,
        );
      },
    );

    it.each(['entry', 'paste'] as const)(
      'rechecks both commands after 150 ms at %s',
      async (stage) => {
        const { executor, service } = makeService();
        if (stage === 'paste') executor.reads.push({}, {});
        executor.reads.push({}, stage === 'entry' ? timeout : failedStart);
        const firstMutationGuard = jest.fn(() => true);
        const pending = service.deliver(target, 'synthetic', { ...options(), firstMutationGuard });
        const result = expect(pending).resolves.toMatchObject({ confirmed: true, retryCount: 0 });
        await jest.advanceTimersByTimeAsync(149);
        expect(commands(executor).at(-1)).toBe('ps');
        expect(firstMutationGuard).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1);
        await result;
        expect(firstMutationGuard).toHaveBeenCalledTimes(1);
        expect(commands(executor)).toEqual([
          'display-message',
          'ps',
          ...(stage === 'entry' ? ['display-message', 'ps'] : []),
          'load-buffer',
          'display-message',
          'ps',
          ...(stage === 'paste' ? ['display-message', 'ps'] : []),
          'paste-buffer',
          'delete-buffer',
          'display-message',
          'ps',
          'send-keys',
        ]);
        for (const call of executor.calls.filter(
          ({ argv }) => argv[0] === 'ps' || argv[1] === 'display-message',
        )) {
          expect(call.timeout).toBe(2000);
          expect(call.signal?.aborted).toBe(false);
        }
      },
    );

    it('spends one retry across entry and paste and preserves a refused draft and continuation', async () => {
      const { executor, service, promptState } = makeService();
      const draft = promptState.captureDraftTarget(target.name);
      const continuation = promptState.rememberPaneContinuation(target.name);
      executor.reads.push(timeout, {}, {}, {}, failedStart);
      const pending = service.deliverImmediate(target, 'synthetic', options());
      const result = expect(pending).rejects.toMatchObject({
        stage: 'paste',
        writePossible: false,
        failure: { step: 'ps', reason: 'failed_start' },
      });
      await jest.advanceTimersByTimeAsync(500);
      await result;
      expect(commands(executor)).toEqual([
        'display-message',
        'display-message',
        'ps',
        'load-buffer',
        'display-message',
        'ps',
        'delete-buffer',
      ]);
      expect(promptState.isCurrentDraftTarget(target.name, draft)).toBe(true);
      expect(promptState.takePaneContinuation(target.name)).toBe(continuation);
    });

    it.each([
      ['changed PID', { stdout: '9999 %42' }, {}, 'target_changed'],
      ['changed pane ID', { stdout: '1234 %43' }, {}, 'target_changed'],
      ['shell', {}, { stdout: '1234' }, 'shell'],
      ['persistent timeout', {}, timeout, 'timeout'],
    ] as const)(
      'rejects a %s during recovery without starting input',
      async (_, tmux, ps, reason) => {
        const { executor, service } = makeService();
        executor.reads.push({}, timeout, tmux, ps);
        const pending = service.deliverGuarded(target, 'synthetic', options(), undefined);
        const result = expect(pending).rejects.toMatchObject({
          stage: 'entry',
          attempt: 2,
          writePossible: false,
          ...(reason === 'shell' ? { name: 'ShellForegroundError' } : { failure: { reason } }),
        });
        await jest.advanceTimersByTimeAsync(500);
        await result;
        expect(commands(executor)).toEqual([
          'display-message',
          'ps',
          'display-message',
          ...(reason === 'target_changed' ? [] : ['ps']),
        ]);
      },
    );

    it.each(['cancel', 'session', 'draft', 'shutdown'])('stops recovery on %s', async (loss) => {
      const { executor, service, promptState } = makeService();
      const controller = new AbortController();
      let current = true;
      const request = options(controller);
      request.protectedDelivery.isCurrent = () => current;
      executor.reads.push({}, {}, timeout);
      const result = expect(
        service.deliverImmediate(target, 'synthetic', request),
      ).rejects.toMatchObject({
        stage: 'paste',
        writePossible: false,
        failure: {
          reason: loss === 'cancel' || loss === 'shutdown' ? 'cancelled' : 'target_changed',
        },
      });
      await jest.advanceTimersByTimeAsync(100);
      if (loss === 'cancel') controller.abort();
      if (loss === 'session') current = false;
      if (loss === 'draft') promptState.clearSession(target.name);
      const shutdown = loss === 'shutdown' ? service.beforeApplicationShutdown() : undefined;
      if (loss !== 'cancel' && !shutdown) await jest.advanceTimersByTimeAsync(100);
      await Promise.all([result, shutdown]);
      expect(commands(executor)).toEqual([
        'display-message',
        'ps',
        'load-buffer',
        'display-message',
        'delete-buffer',
      ]);
    });

    it('cancels the in-flight recovery read on teardown even if it completes late', async () => {
      const { executor, service } = makeService();
      executor.reads.push(failedStart);
      const result = expect(
        service.deliverImmediate(target, 'synthetic', options()),
      ).rejects.toMatchObject({
        stage: 'entry',
        attempt: 2,
        failure: { reason: 'cancelled' },
        writePossible: false,
      });
      await jest.advanceTimersByTimeAsync(100);
      const hold = executor.holdCommand('-o');
      await jest.advanceTimersByTimeAsync(50);
      const shutdown = service.beforeApplicationShutdown();
      const aborted = executor.calls.at(-1)?.signal?.aborted;
      hold.release();
      await Promise.all([shutdown, result]);
      expect(aborted).toBe(true);
      expect(commands(executor)).toEqual(['display-message', 'display-message', 'ps']);
    });

    it.each([
      ['nonzero_exit', { exitCode: 5, success: false, timedOut: true }],
      ['truncated', { truncated: true, timedOut: true }],
      ['invalid_pid', { stdout: 'malformed' }],
      ['failed_read', { success: false }],
    ] as const)('does not recover a %s reading', async (reason, reading) => {
      const { executor, service } = makeService();
      executor.reads.push({}, reading);
      await expect(service.deliverImmediate(target, 'synthetic', options())).rejects.toMatchObject({
        stage: 'entry',
        writePossible: false,
        attempt: 1,
        failure: { reason },
      });
      expect(commands(executor)).toEqual(['display-message', 'ps']);
    });

    it.each(['tmux', 'ps'] as const)(
      'refuses late malformed %s output without a retry',
      async (step) => {
        const { executor, service } = makeService();
        if (step === 'ps') executor.reads.push({});
        executor.reads.push({ stdout: 'bad' });
        executor.onRun = ({ argv }) => {
          if (argv[0] === step) jest.advanceTimersByTime(2001);
        };
        const result = expect(
          service.deliverImmediate(target, 'synthetic', options()),
        ).rejects.toMatchObject({
          stage: 'entry',
          attempt: 1,
          writePossible: false,
          failure: { step, reason: 'invalid_pid', elapsedMs: 2001 },
        });
        await jest.advanceTimersByTimeAsync(500);
        await result;
        expect(commands(executor)).toEqual(
          step === 'tmux' ? ['display-message'] : ['display-message', 'ps'],
        );
      },
    );

    it('retries an otherwise valid late read and uses only the fresh pane ID', async () => {
      const { executor, service } = makeService();
      executor.reads.push({ stdout: '4321 %99' });
      executor.onRun = () => {
        if (executor.calls.length === 1) jest.advanceTimersByTime(2001);
      };
      const pending = service.deliverImmediate(target, 'synthetic', options());
      await jest.advanceTimersByTimeAsync(150);
      await expect(pending).resolves.toMatchObject({ confirmed: true, retryCount: 0 });
      expect(commands(executor).slice(0, 3)).toEqual(['display-message', 'display-message', 'ps']);
      expect(executor.calls.find((call) => call.argv[1] === 'paste-buffer')?.argv.at(-1)).toBe(
        '%42',
      );
    });

    it.each(['1234', '1234 neighbor', '1234 %2 extra', '1234 %2:'])(
      'refuses a protected pane reply without an exact pane ID (%s)',
      async (stdout) => {
        const { executor, service } = makeService();
        executor.reads.push({ stdout });
        await expect(
          service.deliverImmediate(target, 'synthetic', options()),
        ).rejects.toMatchObject({
          stage: 'entry',
          writePossible: false,
          failure: { reason: 'invalid_pid' },
        });
        expect(commands(executor)).toEqual(['display-message']);
      },
    );

    it('rejects a changed pane between normal entry and the first key', async () => {
      const { executor, service } = makeService();
      executor.reads.push({}, {}, { stdout: '2222 %42' });
      await expect(
        service.deliverImmediate(target, 'synthetic', {
          ...options(),
          preKeys: ['Tab'],
        }),
      ).rejects.toMatchObject({
        stage: 'pre_keys',
        writePossible: false,
        failure: { reason: 'target_changed' },
      });
      expect(commands(executor)).toEqual([
        'display-message',
        'ps',
        'load-buffer',
        'display-message',
        'delete-buffer',
      ]);
    });

    it('keeps continuation on deferral after recovery and runs the force fence only once', async () => {
      const { executor, service, promptState } = makeService();
      const draft = promptState.captureDraftTarget(target.name);
      const token = promptState.rememberPaneContinuation(target.name);
      const fence = { canStartMutation: jest.fn(() => false), markMutationStarted: jest.fn() };
      executor.reads.push({}, {}, {}, failedStart);
      const pending = service.deliverGuarded(
        target,
        'synthetic',
        {
          ...options(),
          preKeys: ['Tab'],
        },
        undefined,
        fence,
      );
      await jest.advanceTimersByTimeAsync(150);
      await expect(pending).resolves.toEqual({ deferred: 'human_draft' });
      expect(fence.canStartMutation).toHaveBeenCalledTimes(1);
      expect(fence.markMutationStarted).not.toHaveBeenCalled();
      expect(promptState.isCurrentDraftTarget(target.name, draft)).toBe(true);
      expect(promptState.takePaneContinuation(target.name)).toBe(token);
      expect(commands(executor)).toEqual([
        'display-message',
        'ps',
        'load-buffer',
        'display-message',
        'ps',
        'display-message',
        'ps',
        'delete-buffer',
      ]);
    });

    it('treats a failed first key as possible input and consumes the continuation', async () => {
      const { executor, service, promptState } = makeService();
      const draft = promptState.captureDraftTarget(target.name);
      promptState.rememberPaneContinuation(target.name);
      const run = executor.run.bind(executor);
      jest.spyOn(executor, 'run').mockImplementation(async (call) => {
        const result = await run(call);
        return call.argv[1] === 'send-keys' ? { ...result, success: false, exitCode: 1 } : result;
      });
      await expect(
        service.deliverImmediate(target, 'synthetic', {
          ...options(),
          preKeys: ['Tab'],
        }),
      ).rejects.toThrow('Failed to send keys');
      expect(commands(executor).slice(-2)).toEqual(['send-keys', 'delete-buffer']);
      expect(promptState.isCurrentDraftTarget(target.name, draft)).toBe(false);
      expect(promptState.takePaneContinuation(target.name)).toBeUndefined();
    });

    it('stops between recovery commands when the original session disappears', async () => {
      const { executor, service } = makeService();
      const request = options();
      let current = true;
      request.protectedDelivery.isCurrent = () => current;
      executor.reads.push(failedStart);
      executor.onRun = () => {
        if (executor.calls.length === 2) current = false;
      };
      const result = expect(
        service.deliverImmediate(target, 'synthetic', request),
      ).rejects.toMatchObject({
        stage: 'entry',
        attempt: 2,
        writePossible: false,
        failure: { reason: 'target_changed' },
      });
      await jest.advanceTimersByTimeAsync(150);
      await result;
      expect(commands(executor)).toEqual(['display-message', 'display-message']);
    });

    it('cancels a protected FIFO waiter without consuming a continuation', async () => {
      const { executor, service, promptState } = makeService();
      const hold = executor.holdCommand('send-keys');
      const input = service.sendControl(target, ['Left']);
      await hold.started;
      const continuation = promptState.rememberPaneContinuation(target.name);
      const controller = new AbortController();
      const pending = service.deliverImmediate(target, 'synthetic', options(controller));
      const result = pending.catch((error: unknown) => error);
      controller.abort();
      await settle();
      const outcome = await Promise.race([result, Promise.resolve('still waiting')]);
      hold.release();
      await Promise.all([input, result]);
      expect(outcome).toMatchObject({
        name: 'ForegroundUnavailableError',
        stage: 'entry',
        writePossible: false,
        failure: { reason: 'cancelled' },
      });
      expect(commands(executor)).toEqual(['send-keys']);
      expect(promptState.takePaneContinuation(target.name)).toBe(continuation);
    });

    it('revalidates after a slow final read without previewing the mutation fence', async () => {
      const { executor, service, promptState } = makeService();
      const request = options();
      const token = promptState.rememberPaneContinuation(target.name);
      const fence = { canStartMutation: jest.fn(() => true), markMutationStarted: jest.fn() };
      executor.reads.push({}, {}, timeout);
      const pending = service.deliverGuarded(target, 'synthetic', request, undefined, fence);
      await jest.advanceTimersByTimeAsync(100);
      const read = executor.holdCommand('-o');
      await jest.advanceTimersByTimeAsync(50);
      request.protectedDelivery.isCurrent = () => false;
      read.release();
      await expect(pending).rejects.toMatchObject({ stage: 'paste', writePossible: false });
      expect(fence.canStartMutation).not.toHaveBeenCalled();
      expect(fence.markMutationStarted).not.toHaveBeenCalled();
      expect(promptState.takePaneContinuation(target.name)).toBe(token);
      expect(commands(executor).at(-1)).toBe('delete-buffer');
    });
  });

  it('continues the pane queue after a failed write', async () => {
    const { executor, service } = makeService();
    executor.failInput('failed');

    const failed = service.deliverImmediate({ name: 'pane-a' }, 'failed', immediateOptions);
    const next = service.deliverImmediate({ name: 'pane-a' }, 'next', immediateOptions);

    await expect(failed).rejects.toThrow('load failed');
    await expect(next).resolves.toEqual(expect.objectContaining({ confirmed: true }));
  });

  it('defers a stale quiet snapshot after buffer preparation without pane mutation', async () => {
    const { executor, promptState, service } = makeService();
    const draft = promptState.recordPromptText('pane-a');
    promptState.transitionToAwaiting('pane-a', draft.generation);
    const snapshot = promptState.getQuietSnapshot('pane-a');
    promptState.recordExecutedInput('pane-a');

    await expect(
      service.deliverGuarded(
        { name: 'pane-a' },
        'protected',
        { agentId: 'agent-a', confirm: false, postPasteDelayMs: 0 },
        snapshot!,
      ),
    ).resolves.toEqual({ deferred: 'human_draft' });

    expect(executor.calls.map((call) => call.argv[1])).toEqual([
      'display-message',
      '-o',
      'load-buffer',
      'display-message',
      '-o',
      'delete-buffer',
    ]);
    expect(promptState.getState('pane-a').phase).toBe('awaiting_stable_idle');
  });

  it('retains ownership through held confirmation preflight and defers changed input', async () => {
    const { executor, promptState, service } = makeService();
    const draft = promptState.recordPromptText('pane-a');
    promptState.transitionToAwaiting('pane-a', draft.generation);
    const snapshot = promptState.getQuietSnapshot('pane-a');
    const baseline = executor.holdCommand('capture-pane');

    const guarded = service.deliverGuarded(
      { name: 'pane-a' },
      'must not mutate',
      {
        agentId: 'agent-a',
        confirm: true,
        confirmTimeoutMs: 0,
        maxAttempts: 1,
        preKeys: ['Escape'],
        preDelayMs: 25,
        postPasteDelayMs: 0,
        submitKeys: ['Enter'],
      },
      snapshot!,
    );
    await baseline.started;

    const phaseDuringPreflight = promptState.getState('pane-a').phase;
    promptState.recordExecutedInput('pane-a');
    baseline.release();

    expect(phaseDuringPreflight).toBe('awaiting_stable_idle');
    await expect(guarded).resolves.toEqual({ deferred: 'human_draft' });
    expect(executor.calls.map((call) => call.argv[1])).toEqual([
      'display-message',
      '-o',
      'capture-pane',
      'load-buffer',
      'display-message',
      '-o',
      'delete-buffer',
    ]);
    expect(promptState.getState('pane-a').phase).toBe('awaiting_stable_idle');
  });

  it.each([
    [
      'executed input',
      (promptState: HumanPromptStateService) => promptState.recordExecutedInput('pane-a'),
    ],
  ])(
    'cleans a prepared buffer and defers when %s changes during load-buffer',
    async (_activity, recordActivity) => {
      const { executor, promptState, service } = makeService();
      const draft = promptState.recordPromptText('pane-a');
      promptState.transitionToAwaiting('pane-a', draft.generation);
      const snapshot = promptState.getQuietSnapshot('pane-a');
      const load = executor.holdInput('held buffer payload');

      const guarded = service.deliverGuarded(
        { name: 'pane-a' },
        'held buffer payload',
        {
          agentId: 'agent-a',
          confirm: true,
          confirmTimeoutMs: 0,
          maxAttempts: 1,
          preKeys: ['Escape'],
          preDelayMs: 25,
          postPasteDelayMs: 0,
          submitKeys: ['Enter'],
        },
        snapshot!,
      );
      await load.started;

      const phaseDuringLoad = promptState.getState('pane-a').phase;
      recordActivity(promptState);
      load.release();

      await expect(guarded).resolves.toEqual({ deferred: 'human_draft' });
      expect(phaseDuringLoad).toBe('awaiting_stable_idle');
      expect(executor.calls.map((call) => call.argv[1])).toEqual([
        'display-message',
        '-o',
        'capture-pane',
        'load-buffer',
        'display-message',
        '-o',
        'delete-buffer',
      ]);
      expect(promptState.getState('pane-a').phase).toBe('awaiting_stable_idle');
    },
  );

  it('retains ownership through the send gap and defers changed input without mutation', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const { executor, promptState, service } = makeService();
    await service.deliver({ name: 'pane-a' }, 'prime gap', {
      agentId: 'agent-a',
      confirm: false,
      postPasteDelayMs: 0,
      submitKeys: [],
    });
    const callCountBeforeGuard = executor.calls.length;
    const draft = promptState.recordPromptText('pane-a');
    promptState.transitionToAwaiting('pane-a', draft.generation);
    const snapshot = promptState.getQuietSnapshot('pane-a');

    const guarded = service.deliverGuarded(
      { name: 'pane-a' },
      'blocked during gap',
      { agentId: 'agent-a', confirm: false, postPasteDelayMs: 0 },
      snapshot!,
    );
    await settle();

    expect(promptState.getState('pane-a').phase).toBe('awaiting_stable_idle');
    promptState.recordExecutedInput('pane-a');

    await jest.advanceTimersByTimeAsync(500);
    await expect(guarded).resolves.toEqual({ deferred: 'human_draft' });
    expect(executor.calls.slice(callCountBeforeGuard).map((call) => call.argv[1])).toEqual([
      'display-message',
      '-o',
      'load-buffer',
      'display-message',
      '-o',
      'delete-buffer',
    ]);
    expect(promptState.getState('pane-a').phase).toBe('awaiting_stable_idle');
    jest.useRealTimers();
  });

  it('rechecks the full quiet snapshot after queued navigation reaches the FIFO head', async () => {
    const { executor, promptState, service } = makeService();
    executor.holdInput('in-flight');
    const inFlight = service.deliverImmediate({ name: 'pane-a' }, 'in-flight', immediateOptions);
    await settle();

    const draft = promptState.recordPromptText('pane-a');
    promptState.transitionToAwaiting('pane-a', draft.generation);
    const snapshot = promptState.getQuietSnapshot('pane-a');
    promptState.recordExecutedInput('pane-a');
    const navigation = service.sendControl({ name: 'pane-a' }, ['Left']);
    const protectedDelivery = service.deliverGuarded(
      { name: 'pane-a' },
      'must remain held',
      { agentId: 'agent-a', confirm: false, postPasteDelayMs: 0 },
      snapshot!,
    );

    executor.releaseInput('in-flight');
    await inFlight;
    await navigation;
    await expect(protectedDelivery).resolves.toEqual({ deferred: 'human_draft' });

    const paneMutations = executor.calls.filter(
      (call) => call.argv[1] === 'paste-buffer' || call.argv[1] === 'send-keys',
    );
    expect(paneMutations.map((call) => call.argv[1])).toEqual(['paste-buffer', 'send-keys']);
    expect(paneMutations[1].argv.at(-1)).toBe('Left');
    expect(executor.calls.filter((call) => call.argv[1] === 'paste-buffer')).toHaveLength(1);
  });

  it('releases a matching snapshot and starts its write at the FIFO head', async () => {
    const { executor, promptState, service } = makeService();
    const draft = promptState.recordPromptText('pane-a');
    promptState.transitionToAwaiting('pane-a', draft.generation);
    const snapshot = promptState.getQuietSnapshot('pane-a');

    const result = await service.deliverGuarded(
      { name: 'pane-a' },
      'protected',
      { agentId: 'agent-a', confirm: false, postPasteDelayMs: 0 },
      snapshot!,
    );

    expect(result).toEqual(expect.objectContaining({ confirmed: true }));
    expect(promptState.getState('pane-a').phase).toBe('inactive');
    expect(executor.calls[2].input).toContain('protected\r[MsgId:');
  });

  it('starts the first mutation before a post-release microtask can run', async () => {
    const { executor, promptState, service } = makeService();
    const draft = promptState.recordPromptText('pane-a');
    promptState.transitionToAwaiting('pane-a', draft.generation);
    const snapshot = promptState.getQuietSnapshot('pane-a')!;
    const releaseIfQuiet = promptState.releaseIfQuiet.bind(promptState);
    jest.spyOn(promptState, 'releaseIfQuiet').mockImplementation((...args) => {
      const released = releaseIfQuiet(...args);
      if (released) queueMicrotask(() => promptState.recordExecutedInput('pane-a'));
      return released;
    });
    let executedInputEpochAtPaste = -1;
    executor.onRun = (options) => {
      if (options.argv[1] === 'paste-buffer') {
        executedInputEpochAtPaste = promptState.getState('pane-a').executedInputEpoch;
      }
    };

    await service.deliverGuarded(
      { name: 'pane-a' },
      'protected',
      {
        agentId: 'agent-a',
        confirm: false,
        postPasteDelayMs: 0,
        submitKeys: [],
      },
      snapshot,
    );

    expect(executedInputEpochAtPaste).toBe(snapshot.executedInputEpoch);
    expect(promptState.getState('pane-a').executedInputEpoch).toBe(snapshot.executedInputEpoch + 1);
  });

  describe('force delivery guard (real TerminalIOService + HumanPromptState)', () => {
    function makeForceFence(
      promptState: HumanPromptStateService,
      paneName: string,
      forceSnapshot: ForcePromptSnapshot,
      claimState: { phase: string; cancelled?: boolean },
    ) {
      return {
        canStartMutation: () => {
          if (claimState.phase !== 'preparing' || claimState.cancelled) return false;
          return promptState.applyForceDelivery(paneName, forceSnapshot);
        },
        markMutationStarted: () => {
          if (claimState.phase === 'preparing' && !claimState.cancelled) {
            claimState.phase = 'mutating';
          }
        },
      };
    }

    it.each(['awaiting_stable_idle', 'inactive'])('delivers force input from %s', async (phase) => {
      const { executor, promptState, service } = makeService();
      if (phase === 'awaiting_stable_idle') {
        const draft = promptState.recordPromptText('pane-a');
        promptState.transitionToAwaiting('pane-a', draft.generation);
      }
      const forceSnapshot = promptState.getForceSnapshot('pane-a')!;
      expect(forceSnapshot.phase).toBe(phase);
      const claimState = { phase: 'preparing' };

      const result = await service.deliverGuarded(
        { name: 'pane-a' },
        'force-delivered',
        { agentId: 'agent-a', confirm: false, postPasteDelayMs: 0 },
        undefined,
        makeForceFence(promptState, 'pane-a', forceSnapshot, claimState),
      );

      expect(result).toEqual(expect.objectContaining({ confirmed: true }));
      expect(promptState.getState('pane-a').phase).toBe('inactive');
      expect(executor.calls[2].input).toContain('force-delivered');
    });

    it.each(['awaiting_stable_idle', 'inactive'])(
      'defers force input when typing interrupts %s',
      async (phase) => {
        const { executor, promptState, service } = makeService();
        if (phase === 'awaiting_stable_idle') {
          const draft = promptState.recordPromptText('pane-a');
          promptState.transitionToAwaiting('pane-a', draft.generation);
        }
        const forceSnapshot = promptState.getForceSnapshot('pane-a')!;
        expect(forceSnapshot.phase).toBe(phase);
        const claimState = { phase: 'preparing' };
        const load = executor.holdInput('force-held');

        const guarded = service.deliverGuarded(
          { name: 'pane-a' },
          'force-held',
          { agentId: 'agent-a', confirm: false, postPasteDelayMs: 0 },
          undefined,
          makeForceFence(promptState, 'pane-a', forceSnapshot, claimState),
        );
        await load.started;

        promptState.recordPromptText('pane-a');
        load.release();

        await expect(guarded).resolves.toEqual({ deferred: 'human_draft' });
        expect(executor.calls.map((call) => call.argv[1])).toEqual([
          'display-message',
          '-o',
          'load-buffer',
          'display-message',
          '-o',
          'delete-buffer',
        ]);
        expect(promptState.getState('pane-a').phase).toBe('draft_active');
      },
    );

    it('defers when executedInputEpoch changes after buffer prep', async () => {
      const { promptState, service } = makeService();
      const draft = promptState.recordPromptText('pane-a');
      promptState.transitionToAwaiting('pane-a', draft.generation);
      const forceSnapshot = promptState.getForceSnapshot('pane-a')!;
      const claimState = { phase: 'preparing' };

      promptState.recordExecutedInput('pane-a');

      await expect(
        service.deliverGuarded(
          { name: 'pane-a' },
          'force-epoch-changed',
          { agentId: 'agent-a', confirm: false, postPasteDelayMs: 0 },
          undefined,
          makeForceFence(promptState, 'pane-a', forceSnapshot, claimState),
        ),
      ).resolves.toEqual({ deferred: 'human_draft' });
    });

    it('applyForceDelivery runs once per claim even with retries', async () => {
      const { executor, promptState, service } = makeService();
      const draft = promptState.recordPromptText('pane-a');
      promptState.transitionToAwaiting('pane-a', draft.generation);
      const forceSnapshot = promptState.getForceSnapshot('pane-a')!;
      const claimState = { phase: 'preparing' };
      const applyForceSpy = jest.spyOn(promptState, 'applyForceDelivery');

      executor.onRun = (options) => {
        if (options.argv[1] === 'paste-buffer' && applyForceSpy.mock.calls.length === 1) {
          claimState.phase = 'mutating';
        }
      };

      const result = await service.deliverGuarded(
        { name: 'pane-a' },
        'force-once',
        { agentId: 'agent-a', confirm: false, postPasteDelayMs: 0, maxAttempts: 3 },
        undefined,
        makeForceFence(promptState, 'pane-a', forceSnapshot, claimState),
      );

      expect(result).toEqual(expect.objectContaining({ confirmed: true }));
      expect(applyForceSpy).toHaveBeenCalledTimes(1);
      expect(promptState.getState('pane-a').phase).toBe('inactive');
    });
  });

  // A real queue and held executor place disposal on either side of pane admission.
  it('cancels a queued TTY key without taking the restored pane continuation', async () => {
    const { service, executor, promptState } = makeService();
    const target = { name: 'pane-a' };
    const lifetime = new AbortController();
    const held = executor.holdCommand('send-keys');
    const first = service.sendControl(target, ['Left']);
    await held.started;
    const queued = service.sendControl(target, ['Enter'], lifetime.signal);
    lifetime.abort();
    promptState.clearSession(target.name);
    const continuation = promptState.rememberPaneContinuation(target.name);
    const draft = promptState.captureDraftTarget(target.name);
    held.release();
    await first;
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    expect(executor.calls.map(({ argv }) => argv.at(-1))).toEqual(['Left']);
    expect(promptState.takePaneContinuation(target.name)).toBe(continuation);
    expect(promptState.isCurrentDraftTarget(target.name, draft)).toBe(true);
  });

  it.each(['send-keys', 'load-buffer', 'paste-buffer', 'delete-buffer'])(
    'rejects stale TTY completion during %s without invalidating the restored draft',
    async (command) => {
      const { service, executor, promptState } = makeService();
      const target = { name: 'pane-a' };
      const lifetime = new AbortController();
      const held = executor.holdCommand(command);
      const write =
        command === 'send-keys'
          ? service.sendControl(target, ['Enter'], lifetime.signal)
          : service.sendLiteralText(target, 'a'.repeat(4096) + '\r', lifetime.signal);
      await held.started;
      lifetime.abort();
      expect(executor.calls.at(-1)?.signal?.aborted).toBe(true);
      promptState.clearSession(target.name);
      const draft = promptState.captureDraftTarget(target.name);
      held.release();
      await expect(write).rejects.toThrow();
      expect(promptState.isCurrentDraftTarget(target.name, draft)).toBe(true);
      if (command === 'send-keys') {
        expect(executor.calls.map(({ argv }) => argv[1])).toEqual(['send-keys']);
      } else {
        const buffer = executor.calls[0].argv[3];
        expect(executor.calls.map(({ argv }) => argv)).toEqual([
          ['tmux', 'load-buffer', '-b', buffer, '-'],
          ...(command === 'load-buffer'
            ? []
            : [['tmux', 'paste-buffer', '-d', '-b', buffer, '-t', '=pane-a:']]),
          ['tmux', 'delete-buffer', '-b', buffer],
        ]);
      }
    },
  );

  // Hold a real pane queue at each CLI await, including a late success after cancellation.
  describe('TTY CLI command lifetime', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it.each(['has-session', 'send-keys', 'load-buffer', 'paste-buffer', 'delete-buffer'])(
      'cancels a stalled %s on shutdown and rejects its late reply',
      async (command) => {
        const { service, executor } = makeService();
        const target = { name: 'tty' };
        const { signal } = new AbortController();
        const held = executor.holdCommand(command);
        const operation =
          command === 'has-session'
            ? service.ttySessionExists(target, signal)
            : command === 'send-keys'
              ? service.sendControl(target, ['Enter'], signal)
              : service.sendLiteralText(target, 'a'.repeat(4097), signal);
        const outcome = operation.then(
          () => null,
          (error: unknown) => error,
        );
        await held.started;
        const stalled = executor.calls.at(-1)!;
        const commands = executor.calls.map(({ argv }) => argv[1]);
        let drained = false;
        const shutdown = service.beforeApplicationShutdown().then(() => {
          drained = true;
        });
        await jest.advanceTimersByTimeAsync(4999);
        const waitingForClose = !drained;
        await jest.advanceTimersByTimeAsync(1);
        const bounded = drained;
        held.release();
        await shutdown;
        expect(stalled.signal?.aborted).toBe(true);
        expect(waitingForClose).toBe(true);
        expect(bounded).toBe(true);
        expect(await outcome).toBeInstanceOf(TerminalIOClosingError);
        expect(executor.calls.map(({ argv }) => argv[1])).toEqual(commands);
      },
    );

    it.each(['has-session', 'load-buffer', 'paste-buffer', 'delete-buffer'])(
      'gives %s a fresh five-second deadline',
      async (command) => {
        const { service, executor } = makeService();
        const { signal } = new AbortController();
        const target = { name: 'tty' };
        executor.onRun = ({ argv }) => {
          if (argv[1] !== command) jest.advanceTimersByTime(1000);
        };
        const held = executor.holdCommand(command);
        const operation =
          command === 'has-session'
            ? service.ttySessionExists(target, signal)
            : service.sendLiteralText(target, 'a'.repeat(4097), signal);
        const outcome = operation.then(
          () => null,
          (error: unknown) => error,
        );
        await held.started;
        const stalled = executor.calls.at(-1)!;
        await jest.advanceTimersByTimeAsync(4999);
        const before = stalled.signal?.aborted;
        await jest.advanceTimersByTimeAsync(1);
        held.release();
        const result = await outcome;
        expect(before).toBe(false);
        expect(stalled.signal?.aborted).toBe(true);
        expect(signal.aborted).toBe(false);
        expect(result).toBeInstanceOf(Error);
        if (command !== 'has-session') {
          const commands = executor.calls.map(({ argv }) => argv[1]);
          expect(commands.filter((name) => name === 'delete-buffer')).toHaveLength(1);
          expect(commands.filter((name) => name === 'paste-buffer')).toHaveLength(
            command === 'load-buffer' ? 0 : 1,
          );
        }
      },
    );
  });

  it('blocks new writes during shutdown and settles existing tails before cleanup', async () => {
    const { executor, service } = makeService();
    executor.holdInput('in-flight');

    const inFlight = service.deliverImmediate({ name: 'pane-a' }, 'in-flight', immediateOptions);
    await settle();
    const shutdown = service.beforeApplicationShutdown();

    await expect(service.sendControl({ name: 'pane-a' }, ['Enter'])).rejects.toBeInstanceOf(
      TerminalIOClosingError,
    );
    expect(executor.calls.filter((call) => call.argv[1] === 'send-keys')).toHaveLength(0);

    executor.releaseInput('in-flight');
    await inFlight;
    await shutdown;

    const states = (service as unknown as { paneDeliveryStates: Map<string, unknown> })
      .paneDeliveryStates;
    expect(states.size).toBe(0);
  });
});
