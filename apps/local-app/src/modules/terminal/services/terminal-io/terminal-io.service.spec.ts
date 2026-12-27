import { processIdsEnv } from '../../../../common/process-ids-env';
import { TerminalIOService } from './terminal-io.service';
import {
  CliForegroundExecutor,
  FakeProcessExecutor,
} from '../process-executor/fake-process-executor';
import {
  DeliveryRefusedError,
  ForegroundUnavailableError,
  requireForegroundProgram,
  PasteNotConfirmedError,
  ShellForegroundError,
  TypeCommandFailedError,
} from './delivery';
import { readForegroundState } from './foreground';
import type {
  ExecutorResult,
  ProcessExecutorOptions,
} from '../process-executor/process-executor.port';
import type { EventsService } from '../../../events/services/events.service';
import type { SettingsService } from '../../../settings/services/settings.service';
import { HumanPromptStateService } from '../human-prompt-state.service';

describe('TerminalIOService', () => {
  let fake: FakeProcessExecutor;
  let svc: TerminalIOService;
  let humanPromptState: HumanPromptStateService;

  beforeEach(() => {
    fake = new FakeProcessExecutor();
    const events = { publish: jest.fn() } as unknown as EventsService;
    humanPromptState = new HumanPromptStateService();
    const settings = { getFollowNoteEnabled: () => true } as unknown as SettingsService;
    svc = new TerminalIOService(fake, events, humanPromptState, settings);
  });

  // The executor boundary verifies the exact tmux commands and stdin without a live pane.
  describe('sendLiteralText', () => {
    const target = { name: 'agent-pane' };

    it('sends exactly 4,096 bytes as one literal command', async () => {
      const data = '-' + 'a'.repeat(4_095);
      const takeContinuation = jest.spyOn(humanPromptState, 'takePaneContinuation');

      await svc.sendLiteralText(target, data);

      expect(fake.calls.map(({ argv }) => argv)).toEqual([
        ['tmux', 'send-keys', '-t', '=agent-pane:', '-l', '--', data],
      ]);
      expect(takeContinuation).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['4,097 ASCII bytes', 'a'.repeat(4_097)],
      ['3,000 Cyrillic characters', 'я'.repeat(3_000)],
    ])('buffers %s in a single pane operation', async (_label, data) => {
      const takeContinuation = jest.spyOn(humanPromptState, 'takePaneContinuation');
      const run = jest.spyOn(fake, 'run');

      await svc.sendLiteralText(target, data);

      const bufferName = fake.calls[0]?.argv[3];
      expect(fake.calls.map(({ argv }) => argv)).toEqual([
        ['tmux', 'load-buffer', '-b', expect.any(String), '-'],
        ['tmux', 'paste-buffer', '-b', bufferName, '-t', '=agent-pane:'],
        ['tmux', 'delete-buffer', '-b', bufferName],
      ]);
      expect(run.mock.calls[0][0].input).toBe(data);
      expect(takeContinuation).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a CR outside bracketed paste', 'a'.repeat(4_096) + '\r', false],
      [
        'a CR inside complete bracketed paste',
        '\x1b[200~' + 'a'.repeat(4_096) + '\r\x1b[201~',
        true,
      ],
    ])('handles the draft target for %s', async (_label, data, remainsCurrent) => {
      const draftTarget = humanPromptState.captureDraftTarget(target.name);
      const run = jest.spyOn(fake, 'run');

      await svc.sendLiteralText(target, data);

      expect(run.mock.calls[0][0].input).toBe(data);
      expect(humanPromptState.isCurrentDraftTarget(target.name, draftTarget)).toBe(remainsCurrent);
    });
  });

  // Executor-backed service tests observe both the foreground reads and absence of pane writes.
  describe('foreground program guard', () => {
    const target = { name: 'agent-pane' };
    const options = {
      agentId: 'agent-1',
      confirm: false,
      postPasteDelayMs: 0,
      preKeys: ['Escape'],
    };
    const methods = ['deliver', 'deliverImmediate', 'deliverGuarded'] as const;
    const deliver = (
      method: (typeof methods)[number],
      text = 'automated text',
      deliveryOptions: typeof options & { requireForegroundProgram?: boolean } = options,
    ) =>
      method === 'deliverGuarded'
        ? svc.deliverGuarded(target, text, deliveryOptions, undefined)
        : svc[method](target, text, deliveryOptions);

    it.each(methods)('refuses %s before any keys when the shell is in front', async (method) => {
      fake.enqueueResponse(
        { type: 'success', stdout: '1234 %42\n' },
        { type: 'success', stdout: ' 1234\n' },
      );
      await expect(deliver(method)).rejects.toBeInstanceOf(ShellForegroundError);
      expect(fake.calls.map((call) => call.argv)).toEqual([
        ['tmux', 'display-message', '-p', '-t', '=agent-pane:', '#{pane_pid} #{pane_id}'],
        ['ps', '-o', 'tpgid=', '-p', '1234'],
      ]);
    });

    it.each([
      ['CLI', '2345'],
      ['CLI under a wrapper without exec', '3456'],
    ])('allows a %s with its own foreground group', async (_program, foregroundGroup) => {
      const cli = new CliForegroundExecutor();
      cli.foregroundGroup = foregroundGroup;
      const cliSvc = new TerminalIOService(
        cli,
        { publish: jest.fn() } as unknown as EventsService,
        new HumanPromptStateService(),
        { getFollowNoteEnabled: () => true } as unknown as SettingsService,
      );
      await expect(cliSvc.deliver(target, 'automated text', options)).resolves.toMatchObject({
        confirmed: true,
      });
      expect(cli.calls.some((call) => call.argv[1] === 'paste-buffer')).toBe(true);
      expect(cli.calls.at(-1)?.argv).toEqual(['tmux', 'send-keys', '-t', '%42', 'Enter']);
    });

    it.each(['deliver', 'deliverImmediate'] as const)(
      '%s writes nothing and keeps the draft target when the first-mutation guard refuses',
      async (method) => {
        const cli = new CliForegroundExecutor();
        const prompts = new HumanPromptStateService();
        const cliSvc = new TerminalIOService(
          cli,
          { publish: jest.fn() } as unknown as EventsService,
          prompts,
          { getFollowNoteEnabled: () => true } as unknown as SettingsService,
        );
        const draftTarget = prompts.captureDraftTarget(target.name);

        await expect(
          cliSvc[method](target, 'automated text', { ...options, firstMutationGuard: () => false }),
        ).rejects.toBeInstanceOf(DeliveryRefusedError);

        const tmux = cli.calls
          .filter((call) => call.argv[0] === 'tmux')
          .map((call) => call.argv[1]);
        expect(tmux).not.toContain('paste-buffer');
        expect(tmux).not.toContain('send-keys');
        expect(tmux.filter((command) => command === 'load-buffer')).toHaveLength(
          tmux.filter((command) => command === 'delete-buffer').length,
        );
        expect(prompts.isCurrentDraftTarget(target.name, draftTarget)).toBe(true);
      },
    );

    const numeric: ExecutorResult = {
      success: true,
      exitCode: 0,
      stdout: '2345',
      stderr: 'private stderr',
      truncated: false,
      timedOut: false,
    };

    describe.each(['tmux', 'ps'] as const)('%s check', (step) => {
      it.each([
        ['failed_start', { success: false, exitCode: null }],
        ['nonzero_exit', { success: false, exitCode: 7 }],
        ['timeout', { timedOut: true }],
        ['truncated', { truncated: true }],
        ...[
          '',
          '  ',
          'private output',
          '1234junk',
          '-1',
          '0',
          '2147483648',
          '9007199254740992',
        ].map((stdout) => ['invalid_pid', { stdout }] as const),
      ] as const)('refuses %s without writing or exposing output (%j)', async (reason, fields) => {
        const run = jest.spyOn(fake, 'run');
        if (step === 'ps') run.mockResolvedValueOnce({ ...numeric, stdout: '1234 %42' });
        const result = { ...numeric, ...fields };
        run.mockResolvedValueOnce(result);
        const pending = deliver('deliverImmediate');
        await expect(pending).rejects.toBeInstanceOf(ForegroundUnavailableError);
        await expect(pending).rejects.toMatchObject({
          stage: 'entry',
          attempt: 1,
          failure: {
            step,
            reason,
            elapsedMs: expect.any(Number),
            ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
          },
        });
        expect(run).toHaveBeenCalledTimes(step === 'tmux' ? 1 : 2);
      });

      it('rejects a late success even if the executor timer has not fired', async () => {
        jest.useFakeTimers();
        try {
          const run = jest.spyOn(fake, 'run').mockImplementation(async ({ argv }) => {
            jest.advanceTimersByTime(argv[0] === step ? 2001 : 1500);
            return { ...numeric, stdout: argv[0] === 'tmux' ? '1234 %42' : '2345' };
          });
          await expect(deliver('deliverImmediate')).rejects.toMatchObject({
            failure: { step, reason: 'timeout', elapsedMs: 2001, exitCode: 0 },
          });
          expect(run).toHaveBeenCalledTimes(step === 'tmux' ? 1 : 2);
        } finally {
          jest.useRealTimers();
        }
      });

      it('keeps cancellation distinct from timeout even with a late reply', async () => {
        const controller = new AbortController();
        const run = jest.spyOn(fake, 'run').mockImplementation(async ({ argv, signal }) => {
          expect(signal).toBe(controller.signal);
          if (argv[0] === step) controller.abort();
          return { ...numeric, timedOut: controller.signal.aborted };
        });
        await expect(
          requireForegroundProgram(fake, target, controller.signal),
        ).rejects.toMatchObject({
          failure: { step, reason: 'cancelled' },
        });
        expect(run).toHaveBeenCalledTimes(step === 'tmux' ? 1 : 2);
      });
    });

    it('measures each command separately and retains both verified IDs', async () => {
      jest.useFakeTimers();
      try {
        jest.spyOn(fake, 'run').mockImplementation(async ({ argv, timeout }) => {
          expect(timeout).toBe(2000);
          jest.advanceTimersByTime(1500);
          return { ...numeric, stdout: argv[0] === 'tmux' ? '1234' : '2345' };
        });
        await expect(readForegroundState(fake, target)).resolves.toEqual({
          kind: 'program',
          panePid: 1234,
          foregroundGroup: 2345,
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('converts an executor rejection into a safe refusal', async () => {
      jest.spyOn(fake, 'run').mockRejectedValueOnce(new Error('private spawn failure'));
      await expect(deliver('deliverImmediate')).rejects.toMatchObject({
        message: 'Cannot verify the foreground program. Automated delivery refused.',
        failure: { step: 'tmux', reason: 'failed_start' },
      });
      expect(fake.calls).toHaveLength(0);
    });

    it.each(methods)(
      'allows human input to opt out for %s without foreground reads',
      async (method) => {
        const humanOptions = { ...options, humanPrompt: true, requireForegroundProgram: false };
        await expect(deliver(method, 'human text', humanOptions)).resolves.toMatchObject({
          confirmed: true,
        });
        expect(fake.calls.find((call) => call.argv[1] === 'paste-buffer')?.argv.at(-1)).toBe(
          '=' + target.name + ':',
        );
        expect(
          fake.calls.some((call) => call.argv[1] === 'display-message' || call.argv[0] === 'ps'),
        ).toBe(false);
      },
    );
  });

  describe('submission check human guard', () => {
    const target = { name: 'agent-pane' };
    const options = {
      agentId: 'agent-1',
      confirm: false,
      postPasteDelayMs: 0,
      inputPromptMarker: '›',
    };
    const stuckScreen = '› [Pasted Content 1024 chars]';

    beforeEach(() => {
      jest.useFakeTimers();
      fake = new CliForegroundExecutor();
      svc = new TerminalIOService(
        fake,
        {} as EventsService,
        humanPromptState,
        {} as SettingsService,
      );
      fake.setDefaultResponse({ type: 'success', stdout: stuckScreen });
    });
    afterEach(() => jest.useRealTimers());

    const enterCount = () =>
      fake.calls.filter((call) => call.argv[1] === 'send-keys' && call.argv.includes('Enter'))
        .length;

    it.each([
      ['deliver', 'no human input', 2],
      ['deliver', 'executed input', 1],
      ['deliver', 'typing', 1],
      ['deliverImmediate', 'executed input', 1],
      ['deliverGuarded', 'executed input', 1],
    ] as const)('%s with %s sends %s Enter', async (method, input, expectedEnters) => {
      const pending =
        method === 'deliverGuarded'
          ? svc.deliverGuarded(target, 'text', options, undefined)
          : svc[method](target, 'text', options);
      setTimeout(() => {
        if (input === 'executed input') humanPromptState.recordExecutedInput(target.name);
        if (input === 'typing') humanPromptState.recordPromptText(target.name);
      }, 500);

      await jest.advanceTimersByTimeAsync(5000);

      await expect(pending).resolves.toMatchObject({ confirmed: true });
      expect(enterCount()).toBe(expectedEnters);
    });
  });

  describe('createSession', () => {
    // The executor boundary is the cheapest layer that verifies both tmux and child env.
    it('uses process ids over inherited and supplied ids for a new session', async () => {
      const uid = jest.spyOn(process, 'getuid').mockReturnValue(1001);
      const gid = jest.spyOn(process, 'getgid').mockReturnValue(1002);
      try {
        await svc.createSession('ids', ['bash'], {
          cwd: '/tmp',
          env: { DEVCHAIN_UID: '1000', DEVCHAIN_GID: '1000', KEEP: 'yes' },
        });
        expect(fake.calls[0].env).toEqual({
          DEVCHAIN_UID: '1001',
          DEVCHAIN_GID: '1002',
          KEEP: 'yes',
        });
        expect(fake.calls[0].argv.slice(-5)).toEqual([
          '-e',
          'DEVCHAIN_UID=1001',
          '-e',
          'DEVCHAIN_GID=1002',
          'bash',
        ]);
      } finally {
        uid.mockRestore();
        gid.mockRestore();
      }
    });

    it('adds no ids or tmux env arguments when process ids are unavailable', async () => {
      const uid = process.getuid;
      const gid = process.getgid;
      Object.defineProperty(process, 'getuid', { value: undefined, configurable: true });
      Object.defineProperty(process, 'getgid', { value: undefined, configurable: true });
      try {
        await svc.createSession('windows', ['bash'], { cwd: '/tmp', env: { KEEP: 'yes' } });
        expect(fake.calls[0].env).toEqual({ KEEP: 'yes' });
        expect(fake.calls[0].argv).toEqual([
          'tmux',
          'new-session',
          '-d',
          '-s',
          'windows',
          '-c',
          '/tmp',
          'bash',
        ]);
      } finally {
        Object.defineProperty(process, 'getuid', { value: uid, configurable: true });
        Object.defineProperty(process, 'getgid', { value: gid, configurable: true });
      }
    });
    it('sends correct tmux argv for new-session, set-option status, and set-clipboard', async () => {
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });

      const target = await svc.createSession('my-session', ['bash'], { cwd: '/tmp' });

      expect(target).toEqual({ name: 'my-session' });
      expect(fake.calls).toHaveLength(3);
      expect(fake.calls[0].argv).toEqual([
        'tmux',
        'new-session',
        '-d',
        '-s',
        'my-session',
        '-c',
        '/tmp',
        ...Object.entries(processIdsEnv()).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
        'bash',
      ]);
      expect(fake.calls[0].mode).toBe('pipe');
      // No caller env: tmux inherits ours unvalidated, so an exported shell function cannot block it.
      expect(fake.calls[0].env).toBeUndefined();
      expect(fake.calls[1].argv).toEqual([
        'tmux',
        'set-option',
        '-t',
        'my-session',
        'status',
        'off',
      ]);
      expect(fake.calls[2].argv).toEqual(['tmux', 'set-option', '-s', 'set-clipboard', 'on']);
    });

    it('retries without -e when a tmux older than 3.2 refuses the flag', async () => {
      const uid = jest.spyOn(process, 'getuid').mockReturnValue(1001);
      const gid = jest.spyOn(process, 'getgid').mockReturnValue(1002);
      try {
        fake.enqueueResponse({
          type: 'failure',
          stderr: 'usage: new-session [-AdDEPX] [-c start-directory] [-F format]',
        });
        await expect(svc.createSession('old', ['bash'], { cwd: '/tmp' })).resolves.toEqual({
          name: 'old',
        });
        expect(fake.calls[1].argv).toEqual([
          'tmux',
          'new-session',
          '-d',
          '-s',
          'old',
          '-c',
          '/tmp',
          'bash',
        ]);
      } finally {
        uid.mockRestore();
        gid.mockRestore();
      }
    });

    it('throws on create failure', async () => {
      fake.enqueueResponse({ type: 'failure', stderr: 'duplicate session' });

      await expect(svc.createSession('dup', ['bash'], { cwd: '/tmp' })).rejects.toThrow(
        /Failed to create tmux session/,
      );
    });

    it('passes env to ProcessExecutor', async () => {
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });

      await svc.createSession('s', ['cmd'], { cwd: '/w', env: { FOO: 'bar' } });

      expect(fake.calls[0].env).toEqual({ FOO: 'bar', ...processIdsEnv() });
    });
  });

  describe('destroySession', () => {
    it('sends kill-session with exact-match prefix', async () => {
      fake.enqueueResponse({ type: 'success' });

      await svc.destroySession({ name: 'my-session' });

      expect(fake.calls[0].argv).toEqual(['tmux', 'kill-session', '-t', '=my-session']);
    });

    it('throws on destroy failure', async () => {
      fake.enqueueResponse({ type: 'failure', stderr: 'no such session' });

      await expect(svc.destroySession({ name: 'gone' })).rejects.toThrow(
        /Failed to destroy tmux session/,
      );
    });

    it('clears prompt state after successful destruction', async () => {
      humanPromptState.recordPromptText('my-session');
      fake.enqueueResponse({ type: 'success' });

      await svc.destroySession({ name: 'my-session' });

      expect(humanPromptState.getState('my-session').phase).toBe('inactive');
      expect(humanPromptState.getState('my-session').generation).toBe(0);
    });

    it('keeps prompt state when destruction fails', async () => {
      humanPromptState.recordPromptText('still-running');
      fake.enqueueResponse({ type: 'failure', stderr: 'permission denied' });

      await expect(svc.destroySession({ name: 'still-running' })).rejects.toThrow();

      expect(humanPromptState.getState('still-running').phase).toBe('draft_active');
    });
  });

  describe('listSessions', () => {
    it('returns devchain_ prefixed sessions', async () => {
      fake.enqueueResponse({
        type: 'success',
        stdout: 'devchain_proj_abc\nother_session\ndevchain_proj_def\n',
      });

      const sessions = await svc.listSessions();

      expect(sessions).toEqual([{ name: 'devchain_proj_abc' }, { name: 'devchain_proj_def' }]);
      expect(fake.calls[0].argv).toEqual(['tmux', 'list-sessions', '-F', '#{session_name}']);
    });

    it('returns empty array on tmux failure (no server)', async () => {
      fake.enqueueResponse({ type: 'failure' });

      const sessions = await svc.listSessions();
      expect(sessions).toEqual([]);
    });
  });

  describe('checkSession', () => {
    const failedReply = {
      success: false,
      exitCode: 1,
      stdout: '',
      stderr: '',
      timedOut: false,
      truncated: false,
    };
    // Only the response can distinguish a lost CLI from an absent tmux session.
    const unclearReplies = [
      { reason: 'failed spawn', exitCode: null, stderr: '' },
      { reason: 'interrupted child', exitCode: null, stderr: "can't find session: exact-name" },
      { reason: 'timed out', timedOut: true, stderr: "can't find session: exact-name" },
      { reason: 'truncated', truncated: true, stderr: "can't find session: exact-name" },
      { reason: 'wrong target', stderr: "can't find session: another-name" },
      { reason: 'access denied', stderr: 'permission denied on /private/path' },
    ];

    it('returns alive when has-session succeeds, within a time limit', async () => {
      const run = jest.spyOn(fake, 'run');

      await expect(svc.checkSession({ name: 'my-session' })).resolves.toBe('alive');

      expect(run).toHaveBeenCalledWith(
        expect.objectContaining({
          argv: ['tmux', 'has-session', '-t', '=my-session'],
          timeout: 5000,
        }),
      );
    });

    it.each([
      "can't find session: exact-name",
      'no server running on /tmp/tmux-1000/default',
      'error connecting to /tmp/tmux-1000/default (No such file or directory)',
      'no current target',
    ])('returns gone when tmux answers: %s', async (stderr) => {
      fake.enqueueResponse({ type: 'failure', stderr: stderr + '\n' });
      await expect(svc.checkSession({ name: 'exact-name' })).resolves.toBe('gone');
    });

    it.each([
      ...unclearReplies,
      { reason: 'truncated success', success: true, exitCode: 0, truncated: true, stderr: '' },
    ])('returns unknown without an authoritative answer ($reason)', async (row) => {
      const { reason: _reason, ...reply } = row;
      jest.spyOn(fake, 'run').mockResolvedValueOnce({ ...failedReply, ...reply });
      await expect(svc.checkSession({ name: 'exact-name' })).resolves.toBe('unknown');
    });

    it('returns unknown when the executor throws, but still throws for an aborted caller', async () => {
      const run = jest.spyOn(fake, 'run').mockRejectedValue(new Error('private command'));
      await expect(svc.checkSession({ name: 'exact-name' })).resolves.toBe('unknown');

      const caller = new AbortController();
      run.mockImplementationOnce(async () => {
        caller.abort(new Error('caller left'));
        throw new Error('private command');
      });
      await expect(svc.checkSession({ name: 'exact-name' }, caller.signal)).rejects.toThrow(
        'caller left',
      );
    });

    it.each(unclearReplies)(
      'rejects a TTY check without an authoritative answer ($reason)',
      async ({ reason: _reason, ...reply }) => {
        jest.spyOn(fake, 'run').mockResolvedValueOnce({ ...failedReply, ...reply });
        const { signal } = new AbortController();
        await expect(svc.ttySessionExists({ name: 'exact-name' }, signal)).rejects.toThrow(
          /^TTY session check failed$/,
        );
      },
    );

    it('does not disclose a rejected TTY probe error', async () => {
      jest.spyOn(fake, 'run').mockRejectedValueOnce(new Error('private command'));
      await expect(
        svc.ttySessionExists({ name: 'exact-name' }, new AbortController().signal),
      ).rejects.toThrow(/^TTY session check failed$/);
    });

    it.each(["can't find session: exact-name", 'no server running on /tmp/tmux-1000/default'])(
      'returns false for a confirmed TTY absence: %s',
      async (stderr) => {
        fake.enqueueResponse({ type: 'failure', stderr: stderr + '\n' });
        await expect(
          svc.ttySessionExists({ name: 'exact-name' }, new AbortController().signal),
        ).resolves.toBe(false);
      },
    );

    // The executor boundary lets a slow live probe finish without depending on host load.
    it('waits for a slow live session when the caller has no deadline', async () => {
      jest.useFakeTimers();
      // Node's native AbortSignal.timeout uses an internal clock outside Jest's fake timers.
      const timeout = jest.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), ms);
        return controller.signal;
      });
      try {
        const run = fake.run.bind(fake);
        jest.spyOn(fake, 'run').mockImplementationOnce(async (options) => {
          await new Promise((resolve) => setTimeout(resolve, 2400));
          if (options.signal?.aborted) fake.enqueueResponse({ type: 'timeout' });
          return run(options);
        });
        const probe = svc.checkSession({ name: 'slow-live-session' });
        await jest.advanceTimersByTimeAsync(2400);
        await expect(probe).resolves.toBe('alive');
      } finally {
        timeout.mockRestore();
        jest.useRealTimers();
      }
    });
  });

  // ── Capture ─────────────────────────────────────────────────────────────

  describe('captureHistory', () => {
    it('sends correct argv with escape flag', async () => {
      fake.enqueueResponse({ type: 'success', stdout: 'line1\nline2\n' });

      const result = await svc.captureHistory({ name: 'sess' }, 500);

      expect(result).toEqual({ ok: true, output: 'line1\nline2\n' });
      expect(fake.calls[0].argv).toEqual([
        'tmux',
        'capture-pane',
        '-p',
        '-S',
        '-500',
        '-t',
        '=sess:',
        '-e',
      ]);
    });

    it('joins soft-wrapped rows with -J only when asked, also on the fallback', async () => {
      fake.enqueueResponse({ type: 'success', stdout: 'text' });
      await svc.captureHistory({ name: 'sess' }, 100);
      expect(fake.calls[0].argv).not.toContain('-J');

      fake.enqueueResponse({ type: 'failure', stderr: 'unknown option -- e' });
      fake.enqueueResponse({ type: 'success', stdout: 'fallback text' });
      await svc.captureHistory({ name: 'sess' }, 100, true, { joinWrappedLines: true });
      expect(fake.calls[1].argv).toEqual(expect.arrayContaining(['-J', '-e']));
      expect(fake.calls[2].argv).toContain('-J');
      expect(fake.calls[2].argv).not.toContain('-e');
    });

    it('sends argv without -e when includeEscapes is false', async () => {
      fake.enqueueResponse({ type: 'success', stdout: 'text' });

      await svc.captureHistory({ name: 'sess' }, 100, false);

      expect(fake.calls[0].argv).not.toContain('-e');
    });

    it('retries without -e when option is unknown', async () => {
      fake.enqueueResponse({ type: 'failure', stderr: 'unknown option -- e' });
      fake.enqueueResponse({ type: 'success', stdout: 'fallback text' });

      const result = await svc.captureHistory({ name: 'sess' }, 100);

      expect(result.ok).toBe(true);
      expect(result.output).toBe('fallback text');
      expect(fake.calls).toHaveLength(2);
      expect(fake.calls[1].argv).not.toContain('-e');
    });

    // The executor keeps the first 5 MB of an output, which are the oldest lines.
    it.each([
      ['with escapes', []],
      ['on the fallback', [{ type: 'failure', stderr: 'unknown option -- e' } as const]],
    ])('asks for fewer lines until the newest line fits, %s', async (_case, before) => {
      const limit = 5 * 1024 * 1024;
      fake.enqueueResponse(
        ...before,
        { type: 'success', stdout: 'old\n'.repeat(limit / 2) + 'newest\n' },
        { type: 'success', stdout: 'old\n'.repeat(limit / 3) + 'newest\n' },
        { type: 'success', stdout: 'old\nnewest\n' },
      );

      const result = await svc.captureHistory({ name: 'sess' }, 10_001);

      expect(result).toMatchObject({ ok: true, output: 'old\nnewest\n' });
      const calls = fake.calls.slice(before.length);
      expect(calls.map(({ argv }) => argv[4])).toEqual(['-10001', '-5000', '-2500']);
      expect(calls.every(({ argv }) => argv.includes('-e') === !before.length)).toBe(true);
    });

    it('stops at the visible screen when that is still too large', async () => {
      fake.setDefaultResponse({ type: 'success', stdout: 'x'.repeat(5 * 1024 * 1024 + 1) });

      await expect(svc.captureHistory({ name: 'sess' }, 2)).resolves.toMatchObject({ ok: true });

      expect(fake.calls.map(({ argv }) => argv[4])).toEqual(['-2', '-1', '-0']);
    });

    it('returns error on capture failure', async () => {
      fake.enqueueResponse({ type: 'failure', stderr: 'session not found' });

      const result = await svc.captureHistory({ name: 'gone' }, 100);

      expect(result.ok).toBe(false);
      expect(result.error).toContain('session not found');
    });
  });

  describe('captureStrict', () => {
    it('captures without escape sequences', async () => {
      fake.enqueueResponse({ type: 'success', stdout: 'strict output' });

      const result = await svc.captureStrict({ name: 'sess' }, 10);

      expect(result).toEqual({ ok: true, output: 'strict output' });
      expect(fake.calls[0].argv).toEqual([
        'tmux',
        'capture-pane',
        '-p',
        '-S',
        '-10',
        '-t',
        '=sess:',
      ]);
      expect(fake.calls[0].outputLimits).toEqual({ maxBytes: 256 * 1024 });
    });

    it('returns error result on failure', async () => {
      fake.enqueueResponse({ type: 'failure', stderr: 'no pane' });

      const result = await svc.captureStrict({ name: 'bad' }, 5);

      expect(result.ok).toBe(false);
      expect(result.error).toContain('no pane');
    });
  });

  describe('send-gap lifecycle', () => {
    it('drops settled queue tails and clears retained timestamps on module teardown', async () => {
      const gap = (
        svc as unknown as {
          gap: {
            ensureGap(agentId: string, minMs?: number): Promise<void>;
            lastByAgent: Map<string, number>;
            tailByAgent: Map<string, Promise<void>>;
          };
        }
      ).gap;

      await gap.ensureGap('agent-cleanup', 0);
      await Promise.resolve();
      expect(gap.tailByAgent.size).toBe(0);
      expect(gap.lastByAgent.size).toBe(1);

      svc.beforeApplicationShutdown();
      expect(gap.tailByAgent.size).toBe(0);
      expect(gap.lastByAgent.size).toBe(0);
    });
  });

  describe('captureScreen', () => {
    const LIST = ['list-clients', '-t', '=sess', '-F'];
    const COUNTERS = '#{client_pid} #{client_written} #{client_discarded}';

    it('reads the counters, the cursor and the picture in one tmux call', async () => {
      const text = '12 34 56\ncursor 1 1\nlast line\n';
      fake.enqueueResponse({
        type: 'success',
        stdout: `4242 1000 0\n4343 2000 50\ncursor 12 5\n${text}`,
      });

      expect(await svc.captureScreen({ name: 'sess' }, 500)).toEqual({
        output: text,
        cursor: { x: 12, y: 5 },
        clients: new Map([
          [4242, { written: 1000, discarded: 0 }],
          [4343, { written: 2000, discarded: 50 }],
        ]),
      });
      expect(fake.calls.map(({ argv }) => argv)).toEqual([
        [
          ...['tmux', ...LIST, COUNTERS, ';'],
          ...['display-message', '-p', '-t', '=sess:', 'cursor #{cursor_x} #{cursor_y}', ';'],
          ...['capture-pane', '-p', '-S', '-500', '-t', '=sess:', '-J', '-e'],
        ],
      ]);
    });

    it('gives no clients for a tmux that does not know the counters, and for none attached', async () => {
      fake.enqueueResponse(
        { type: 'success', stdout: '4242  \ncursor 0 1\ntext\n' },
        { type: 'success', stdout: 'cursor 0 1\ntext\n' },
      );
      for (let i = 0; i < 2; i += 1)
        expect(await svc.captureScreen({ name: 'sess' }, 500)).toEqual({
          output: 'text\n',
          cursor: { x: 0, y: 1 },
          clients: new Map(),
        });
    });

    it('asks for fewer lines when the picture is larger than 5 MB', async () => {
      fake.enqueueResponse(
        { type: 'success', stdout: 'cursor 0 1\n' + 'old\n'.repeat(2 * 1024 * 1024) },
        { type: 'success', stdout: '7 9 0\ncursor 0 2\nnewest\n' },
      );
      expect(await svc.captureScreen({ name: 'sess' }, 1000)).toEqual({
        output: 'newest\n',
        cursor: { x: 0, y: 2 },
        clients: new Map([[7, { written: 9, discarded: 0 }]]),
      });
      expect(fake.calls.map(({ argv }) => argv[argv.indexOf('-S') + 1])).toEqual(['-1000', '-500']);
    });

    it.each([
      { type: 'failure', stderr: 'no session' } as const,
      { type: 'success', stdout: 'text without a header\n' } as const,
    ])('gives null for %j', async (response) => {
      fake.enqueueResponse(response);
      expect(await svc.captureScreen({ name: 'sess' }, 500)).toBeNull();
    });

    it('reads only the counters with getClientOutputs', async () => {
      fake.enqueueResponse({ type: 'success', stdout: '4242 1000 3\n' }, { type: 'failure' });
      expect(await svc.getClientOutputs({ name: 'sess' })).toEqual(
        new Map([[4242, { written: 1000, discarded: 3 }]]),
      );
      expect(fake.calls[0].argv).toEqual(['tmux', ...LIST, COUNTERS]);
      expect(await svc.getClientOutputs({ name: 'sess' })).toEqual(new Map());
    });
  });

  describe('getWindowSize', () => {
    it('reads the size of the exact session', async () => {
      fake.enqueueResponse({ type: 'success', stdout: '180 50\n' });

      await expect(svc.getWindowSize({ name: 'sess' })).resolves.toEqual({ cols: 180, rows: 50 });
      expect(fake.calls[0].argv).toEqual([
        'tmux',
        'display-message',
        '-p',
        '-t',
        '=sess:',
        '#{window_width} #{window_height}',
      ]);
    });

    it.each(['', ' ', '0 50', '180 0', '-1 50', '180', '180 50 1', '18.5 50'])(
      'returns null for the reply %j',
      async (stdout) => {
        fake.enqueueResponse({ type: 'success', stdout });
        await expect(svc.getWindowSize({ name: 'sess' })).resolves.toBeNull();
      },
    );

    it('returns null when the command fails', async () => {
      fake.enqueueResponse({ type: 'failure' });
      await expect(svc.getWindowSize({ name: 'sess' })).resolves.toBeNull();
    });
  });

  describe('guest health', () => {
    const target = { name: 'exact-name' };
    const missing = "can't find session: exact-name";
    const absentSocket = 'error connecting to /tmp/tmux-1000/default (No such file or directory)\n';
    it.each([
      missing,
      "can't find session exact-name",
      'no server running on /tmp/private/socket',
      absentSocket,
    ])('requires exact missing-session confirmation for diagnostic %#', async (stderr) => {
      fake.enqueueResponse({ type: 'failure', stderr }, { type: 'failure', stderr });
      await expect(svc.probeGuestSession(target)).resolves.toEqual({ kind: 'absent' });
      expect(fake.calls.map((c) => c.argv[1])).toEqual(['display-message', 'has-session']);
      expect(fake.calls[1].argv.at(-1)).toBe('=exact-name');
    });
    it.each([
      { stderr: 'error connecting to /tmp/tmux-1000/default (Permission denied)' },
      { stderr: 'error connecting to  (No such file or directory)' },
      { stderr: 'error connecting to relative (No such file or directory)' },
      { stderr: absentSocket + 'unexpected' },
      { stderr: absentSocket, stdout: ' ' },
      { stderr: absentSocket, exitCode: null },
      { stderr: absentSocket, timedOut: true },
      { stderr: absentSocket, truncated: true },
    ])('keeps an ambiguous socket confirmation inconclusive (%#)', async (fields) => {
      jest
        .spyOn(fake, 'run')
        .mockResolvedValueOnce({
          success: false,
          exitCode: 1,
          stdout: '',
          stderr: absentSocket,
          timedOut: false,
          truncated: false,
        })
        .mockResolvedValueOnce({
          success: false,
          exitCode: 1,
          stdout: '',
          timedOut: false,
          truncated: false,
          ...fields,
        });
      await expect(svc.probeGuestSession(target)).resolves.toEqual({ kind: 'unavailable' });
      expect(fake.run).toHaveBeenCalledTimes(2);
    });
    it('confirms a server-only display and never refreshes from name alone', async () => {
      fake.enqueueResponse(
        { type: 'success', stdout: '123     \n' },
        { type: 'failure', stderr: missing },
      );
      await expect(svc.probeGuestSession(target)).resolves.toEqual({ kind: 'absent' });
      fake.enqueueResponse({ type: 'success', stdout: '123     \n' }, { type: 'success' });
      await expect(svc.probeGuestSession(target)).resolves.toEqual({ kind: 'unavailable' });
    });
    it.each([
      { stdout: '' },
      { stdout: 'broken' },
      { stdout: '123 $0 100 %1 456 another' },
      { success: false, exitCode: null, stderr: missing },
      { success: false, exitCode: 1, stderr: "can't find session another" },
      { success: false, exitCode: 1, stderr: missing, truncated: true },
      { success: false, exitCode: 1, stderr: missing, timedOut: true },
    ])('treats ambiguous guest observation %# as inconclusive', async (fields) => {
      const run = fake.run.bind(fake);
      jest
        .spyOn(fake, 'run')
        .mockImplementationOnce(async (call) => ({ ...(await run(call)), ...fields }));
      fake.enqueueResponse({ type: 'success' }, { type: 'failure', stderr: missing });
      await expect(svc.probeGuestSession(target)).resolves.toEqual({ kind: 'unavailable' });
      expect(fake.calls).toHaveLength(1);
    });
    it('uses one elapsed-time budget for the observation and absence confirmation', async () => {
      let now = 0;
      const clock = jest.spyOn(performance, 'now').mockImplementation(() => now);
      try {
        const run = fake.run.bind(fake);
        jest.spyOn(fake, 'run').mockImplementation(async (call) => {
          now += 2500;
          return run(call);
        });
        fake.enqueueResponse(
          { type: 'success', stdout: '123     \n' },
          { type: 'failure', stderr: missing },
        );
        await expect(svc.probeGuestSession(target)).resolves.toEqual({ kind: 'unavailable' });
        expect(fake.calls).toHaveLength(2);
      } finally {
        clock.mockRestore();
      }
    });
  });

  describe('guest registration', () => {
    const target = { name: 'sess' };
    const identity = '123 $0 1700000000';
    const pane = identity + ' %1 222 sess';
    it('uses the first pane directory including spaces and allows a different selected pane', async () => {
      fake.enqueueResponse(
        { type: 'success', stdout: identity + ' %2 223 sess\n' },
        {
          type: 'success',
          stdout:
            pane + '\t/tmp/a project/dir with spaces\n' + identity + ' %2 223 sess\t/tmp/other\n',
        },
        { type: 'success', stdout: identity + ' %4 300 sess\n' },
      );
      await expect(svc.getGuestSessionIdentity(target)).resolves.toBe(identity);
      await expect(svc.getSessionCwd(target, identity)).resolves.toBe(
        '/tmp/a project/dir with spaces',
      );
      await expect(svc.getGuestSessionIdentity(target)).resolves.toBe(identity);
      expect(fake.calls.map((c) => c.argv[1])).toEqual([
        'display-message',
        'list-panes',
        'display-message',
      ]);
      for (const { argv } of fake.calls) expect(argv).toContain('=sess:');
    });
    it.each([
      '',
      'badformat',
      pane + '\t',
      pane + '\trelative',
      pane + '-other\t/tmp',
      pane.replace('123', '124') + '\t/tmp',
      pane.replace('$0', '$1') + '\t/tmp',
      pane + '\t/tmp\ninvalid',
    ])('rejects unusable directory evidence %#', async (stdout) => {
      fake.enqueueResponse({ type: 'success', stdout });
      await expect(svc.getSessionCwd(target, identity)).resolves.toBeNull();
    });
    it.each(['failure', 'timeout'] as const)(
      'rejects %s during directory discovery',
      async (type) => {
        fake.enqueueResponse({ type });
        await expect(svc.getSessionCwd(target, identity)).resolves.toBeNull();
      },
    );
    it('does not accept an overdue or cancelled directory observation', async () => {
      let now = 0;
      const timer = jest.spyOn(performance, 'now').mockImplementation(() => now);
      const controller = new AbortController();
      try {
        const run = fake.run.bind(fake);
        jest.spyOn(fake, 'run').mockImplementation(async (call) => {
          const value = await run(call);
          now += 5000;
          return { ...value, stdout: pane + '\t/tmp' };
        });
        await expect(svc.getSessionCwd(target, identity)).resolves.toBeNull();
        controller.abort();
        await expect(svc.getGuestSessionIdentity(target, controller.signal)).rejects.toThrow();
        expect(fake.calls).toHaveLength(1);
      } finally {
        timer.mockRestore();
      }
    });
  });

  // ── Monitoring ──────────────────────────────────────────────────────────

  describe('waitForOutput', () => {
    it('returns true when predicate matches', async () => {
      // baseline capture
      fake.enqueueResponse({ type: 'success', stdout: 'initial' });
      // first poll
      fake.enqueueResponse({ type: 'success', stdout: 'initial with READY marker' });

      const matched = await svc.waitForOutput(
        { name: 'sess' },
        (output) => output.includes('READY'),
        { pollIntervalMs: 10, timeoutMs: 2000 },
      );

      expect(matched).toBe(true);
    });

    it('returns false on timeout when predicate never matches', async () => {
      fake.setDefaultResponse({ type: 'success', stdout: 'nothing here' });

      const matched = await svc.waitForOutput(
        { name: 'sess' },
        (output) => output.includes('NEVER'),
        { pollIntervalMs: 10, timeoutMs: 50 },
      );

      expect(matched).toBe(false);
    }, 5000);

    it('returns false when output settles without predicate match', async () => {
      // baseline
      fake.enqueueResponse({ type: 'success', stdout: '' });
      // poll 1 — changed (outputDetected)
      fake.enqueueResponse({ type: 'success', stdout: 'some output' });
      // poll 2 — skip first
      fake.enqueueResponse({ type: 'success', stdout: 'some output changed' });
      // poll 3+ — settled (same output)
      fake.setDefaultResponse({ type: 'success', stdout: 'some output changed' });

      const matched = await svc.waitForOutput(
        { name: 'sess' },
        (output) => output.includes('NEVER'),
        { pollIntervalMs: 10, timeoutMs: 5000, settleMs: 30 },
      );

      expect(matched).toBe(false);
    }, 10000);
  });

  // ── New surface (T2) ──────────────────────────────────────────────────

  describe('createEmptySession', () => {
    it('sends new-session with no command argv', async () => {
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });

      const target = await svc.createEmptySession('sess-1', { cwd: '/tmp' });

      expect(target).toEqual({ name: 'sess-1' });
      expect(fake.calls[0].argv).toEqual([
        'tmux',
        'new-session',
        '-d',
        '-s',
        'sess-1',
        '-c',
        '/tmp',
        ...Object.entries(processIdsEnv()).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
      ]);
    });

    it('honors env if passed', async () => {
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });

      await svc.createEmptySession('sess', { cwd: '/home', env: { MY_VAR: 'val' } });

      expect(fake.calls[0].env).toEqual({ MY_VAR: 'val', ...processIdsEnv() });
    });

    it('defaults cwd to process.cwd() when omitted', async () => {
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });

      await svc.createEmptySession('sess');

      expect(fake.calls[0].argv).toContain(process.cwd());
    });

    describe('history limit', () => {
      const getScrollbackLines = jest.fn(() => 10_000);
      const limit = (lines: number) => ['set-option', '-g', 'history-limit', String(lines)];
      const read = ['tmux', 'show-options', '-gv', 'history-limit'];
      const ids = () =>
        Object.entries(processIdsEnv()).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
      const create = (name: string, idArgs = ids()) => [
        ...['new-session', '-d', '-s', name, '-c', '/tmp'],
        ...idArgs,
      ];
      const chain = (name: string, idArgs = ids()) => [
        ...['tmux', ...limit(10_000), ';', ...create(name, idArgs), ';', ...limit(2000)],
      ];
      const argvs = () => fake.calls.map(({ argv }) => argv);

      beforeEach(() => {
        getScrollbackLines.mockReset().mockReturnValue(10_000);
        svc = new TerminalIOService(fake, {} as EventsService, humanPromptState, {
          getScrollbackLines,
        } as unknown as SettingsService);
      });

      it('raises the limit for the new pane and sets the old value again in one call', async () => {
        fake.enqueueResponse({ type: 'success', stdout: '2000\n' });

        await svc.createEmptySession('s', { cwd: '/tmp', env: { A: 'b' } });

        expect(argvs().slice(0, 2)).toEqual([read, chain('s')]);
        expect(
          argvs()
            .flat()
            .filter((arg) => arg === 'history-limit'),
        ).toHaveLength(3);
        for (const { env } of fake.calls.slice(0, 2)) {
          expect(env).toEqual({ A: 'b', ...processIdsEnv() });
        }
      });

      it.each([
        'no server running on /tmp/tmux-1000/default',
        'error connecting to /tmp/tmux-1000/default (No such file or directory)',
      ])('reads the value through a helper session when tmux says: %s', async (stderr) => {
        fake.enqueueResponse({ type: 'failure', stderr }, { type: 'success', stdout: '2000\n' });

        await svc.createEmptySession('s', { cwd: '/tmp', env: { A: 'b' } });

        const [, helper, created] = argvs();
        expect(helper).toEqual([
          ...['tmux', 'new-session', '-d', '-s', expect.not.stringMatching(/^devchain_/)],
          ...['sleep', '5', ';', ...read.slice(1)],
        ]);
        expect(created).toEqual(chain('s'));
        expect(fake.calls[1].env).toEqual({ A: 'b', ...processIdsEnv() });
      });

      it.each<[string, () => void]>([
        ['is larger', () => fake.enqueueResponse({ type: 'success', stdout: '20000\n' })],
        ['is equal', () => fake.enqueueResponse({ type: 'success', stdout: '10000\n' })],
        ['is not a number', () => fake.enqueueResponse({ type: 'success', stdout: '' })],
        ['cannot be read', () => fake.enqueueResponse({ type: 'failure', stderr: 'other' })],
        ['is not read in time', () => fake.enqueueResponse({ type: 'timeout' })],
        [
          'cannot be read through the helper',
          () =>
            fake.enqueueResponse(
              { type: 'failure', stderr: 'no server running on /tmp/x' },
              { type: 'failure', stderr: 'other' },
            ),
        ],
        [
          'is not asked for because the setting cannot be read',
          () =>
            getScrollbackLines.mockImplementation(() => {
              throw new Error('database busy');
            }),
        ],
      ])('changes no limit when the tmux value %s', async (_case, arrange) => {
        arrange();

        await expect(svc.createEmptySession('s', { cwd: '/tmp' })).resolves.toEqual({ name: 's' });

        expect(argvs()).toContainEqual(['tmux', ...create('s')]);
        expect(argvs().filter((argv) => argv.join(' ').includes('-g history-limit'))).toEqual([]);
      });

      it('sets the old value again and throws when the session cannot be created', async () => {
        fake.enqueueResponse(
          { type: 'success', stdout: '2000\n' },
          { type: 'failure', stderr: 'duplicate session: s' },
          { type: 'failure', stderr: 'repair failed too' },
        );

        await expect(svc.createEmptySession('s', { cwd: '/tmp' })).rejects.toThrow(
          'Failed to create tmux session "s": duplicate session: s',
        );

        expect(argvs()).toEqual([read, chain('s'), ['tmux', ...limit(2000)]]);
      });

      it('keeps the chain and its repair on a tmux older than 3.2', async () => {
        const uid = jest.spyOn(process, 'getuid').mockReturnValue(1001);
        const gid = jest.spyOn(process, 'getgid').mockReturnValue(1002);
        try {
          fake.enqueueResponse(
            { type: 'success', stdout: '2000\n' },
            { type: 'failure', stderr: 'usage: new-session [-AdDEPX] [-c start-directory]' },
          );

          await svc.createEmptySession('s', { cwd: '/tmp' });

          expect(argvs().slice(0, 4)).toEqual([
            read,
            chain('s'),
            ['tmux', ...limit(2000)],
            chain('s', []),
          ]);
        } finally {
          uid.mockRestore();
          gid.mockRestore();
        }
      });

      it('does not mix the steps of two creations', async () => {
        fake.setDefaultResponse({ type: 'success', stdout: '2000\n' });

        await Promise.all(['a', 'b'].map((name) => svc.createEmptySession(name, { cwd: '/tmp' })));

        const steps = argvs().filter((argv) => argv.includes('history-limit'));
        expect(steps).toEqual([read, chain('a'), read, chain('b')]);
      });

      it('creates the next session after a failed one', async () => {
        fake.enqueueResponse(
          { type: 'success', stdout: '2000\n' },
          { type: 'failure', stderr: 'duplicate session: a' },
          { type: 'success' },
          { type: 'success', stdout: '2000\n' },
        );

        const results = await Promise.allSettled(
          ['a', 'b'].map((name) => svc.createEmptySession(name, { cwd: '/tmp' })),
        );

        expect(results.map(({ status }) => status)).toEqual(['rejected', 'fulfilled']);
        expect(argvs()).toContainEqual(chain('b'));
      });
    });
  });

  describe('setAlternateScreen', () => {
    it.each([false, true])('sets alternate-screen enabled=%s', async (enabled) => {
      fake.enqueueResponse({ type: 'success' });

      await svc.setAlternateScreen({ name: 'sess-1' }, enabled);

      expect(fake.calls[0].argv).toEqual([
        'tmux',
        'set-window-option',
        '-t',
        '=sess-1',
        'alternate-screen',
        enabled ? 'on' : 'off',
      ]);
      expect(fake.calls[0].mode).toBe('pipe');
    });
  });

  describe('typeCommand', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());
    it('sends quoted command via send-keys -l then Enter', async () => {
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });

      await svc.typeCommand({ name: 'sess-1' }, ['claude', '--help']);

      expect(fake.calls).toHaveLength(2);
      expect(fake.calls[0].argv).toEqual([
        'tmux',
        'send-keys',
        '-t',
        '=sess-1:',
        '-l',
        '--',
        "'claude' '--help'",
      ]);
      expect(fake.calls[1].argv).toEqual(['tmux', 'send-keys', '-t', '=sess-1:', 'Enter']);
    });

    it('throws on empty argv', async () => {
      await expect(svc.typeCommand({ name: 'sess' }, [])).rejects.toThrow(/empty argv/);
    });

    it('refuses a line over 1,000 UTF-8 bytes with phase length and sends no keys', async () => {
      // 502 characters, 1,001 bytes once quoted: the limit counts bytes.
      const error = await svc
        .typeCommand({ name: 'sess' }, [`${'é'.repeat(499)}x`])
        .catch((e) => e);

      expect(error).toBeInstanceOf(TypeCommandFailedError);
      expect(error).toMatchObject({ phase: 'length', sessionName: 'sess' });
      expect(fake.calls).toHaveLength(0);
    });

    it('waits 500 ms before typing the next command in the same pane', async () => {
      fake.setDefaultResponse({ type: 'success' });
      await svc.typeCommand({ name: 'sess' }, ['cmd1']);
      let settled = false;
      const second = svc.typeCommand({ name: 'sess' }, ['cmd2']).then(() => {
        settled = true;
      });
      await jest.advanceTimersByTimeAsync(499);
      expect(settled).toBe(false);
      expect(fake.calls).toHaveLength(2);
      await jest.advanceTimersByTimeAsync(1);
      await second;
      expect(fake.calls).toHaveLength(4);
      expect(fake.calls[2].argv[6]).toBe("'cmd2'");
    });

    it.each([
      { phase: 'literal', timeout: false, cause: 'gone' },
      { phase: 'enter', timeout: false, cause: 'vanished' },
      { phase: 'literal', timeout: true, cause: 'timed out' },
      { phase: 'enter', timeout: true, cause: 'timed out' },
    ])('reports $phase failure with cause $cause', async ({ phase, timeout, cause }) => {
      if (phase === 'enter') fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse(
        timeout ? { type: 'timeout' } : { type: 'failure', exitCode: 1, stderr: cause },
      );
      const pending = svc.typeCommand({ name: 'sess' }, ['cmd']).catch((e) => e);
      await jest.advanceTimersByTimeAsync(10000);
      const error = await pending;
      expect(error).toBeInstanceOf(TypeCommandFailedError);
      expect(error).toMatchObject({ phase, sessionName: 'sess', cause });
      expect(fake.calls).toHaveLength(phase === 'enter' ? 2 : 1);
    });
  });

  describe('listAllSessionNames', () => {
    it('returns Set of all session names', async () => {
      fake.enqueueResponse({
        type: 'success',
        stdout: 'session1\ndevchain_proj_abc\nmy-other\n',
      });

      const names = await svc.listAllSessionNames();

      expect(names).toEqual(new Set(['session1', 'devchain_proj_abc', 'my-other']));
      expect(fake.calls[0].argv).toEqual(['tmux', 'list-sessions', '-F', '#{session_name}']);
    });

    it('returns empty Set when tmux fails (no sessions)', async () => {
      fake.enqueueResponse({ type: 'failure' });

      const names = await svc.listAllSessionNames();

      expect(names).toEqual(new Set());
    });
  });

  // ── applyWindowTheme ──────────────────────────────────────────────────────

  describe('applyWindowTheme', () => {
    const target = { name: 'devchain_proj_abc' };
    const fg = '#c9d1d9';
    const bg = '#1a1a1a';

    // Layer: backend-unit — FakeProcessExecutor makes exact argv safety directly observable without a real tmux installation.

    it('sends exact set-window-option argv for window-style and window-active-style', async () => {
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });

      await svc.applyWindowTheme(target, fg, bg);

      expect(fake.calls).toHaveLength(2);
      expect(fake.calls[0].argv).toEqual([
        'tmux',
        'set-window-option',
        '-t',
        `=${target.name}:`,
        'window-style',
        `fg=${fg},bg=${bg}`,
      ]);
      expect(fake.calls[0].mode).toBe('pipe');
      expect(fake.calls[1].argv).toEqual([
        'tmux',
        'set-window-option',
        '-t',
        `=${target.name}:`,
        'window-active-style',
        `fg=${fg},bg=${bg}`,
      ]);
      expect(fake.calls[1].mode).toBe('pipe');
    });

    it.each([
      { foreground: 'red', background: bg, invalid: 'foreground' },
      { foreground: fg, background: 'rgb(0,0,0)', invalid: 'background' },
      { foreground: '#fff', background: bg, invalid: 'foreground' },
      { foreground: '1a1a1a', background: bg, invalid: 'foreground' },
      { foreground: '#C9D1D9', background: '#1A1A1A', invalid: undefined },
    ])(
      'validates window theme $foreground / $background',
      async ({ foreground, background, invalid }) => {
        if (invalid) {
          await expect(svc.applyWindowTheme(target, foreground, background)).rejects.toThrow(
            new RegExp(invalid),
          );
          expect(fake.calls).toHaveLength(0);
        } else {
          fake.enqueueResponse({ type: 'success' });
          fake.enqueueResponse({ type: 'success' });
          await svc.applyWindowTheme(target, foreground, background);
          expect(fake.calls).toHaveLength(2);
          expect(fake.calls[0].argv).toContain(`fg=${foreground},bg=${background}`);
          expect(fake.calls[1].argv).toContain(`fg=${foreground},bg=${background}`);
        }
      },
    );

    it('throws when applying window-style fails and skips active style', async () => {
      fake.enqueueResponse({ type: 'failure', stderr: 'no such session' });

      await expect(svc.applyWindowTheme(target, fg, bg)).rejects.toThrow(
        /window-style.*no such session/,
      );
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0].argv).toContain('window-style');
    });

    it('throws when applying window-active-style fails after window-style succeeds', async () => {
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'failure', stderr: 'session vanished' });

      await expect(svc.applyWindowTheme(target, fg, bg)).rejects.toThrow(
        /window-active-style.*session vanished/,
      );
      expect(fake.calls).toHaveLength(2);
      expect(fake.calls[0].argv).toContain('window-style');
      expect(fake.calls[1].argv).toContain('window-active-style');
    });

    it('throws when tmux style command times out', async () => {
      fake.enqueueResponse({ type: 'timeout' });

      await expect(svc.applyWindowTheme(target, fg, bg)).rejects.toThrow(/window-style.*timed out/);
      expect(fake.calls).toHaveLength(1);
    });
  });

  // The executor boundary shows the order of pane reads and writes around the guard.
  describe('first-mutation guard and the confirmation baseline', () => {
    const target = { name: 'agent-pane' };
    const indicator = '[Pasted Content 10 chars]';

    /** A pane whose screen Escape changes; capture reads can be held. */
    class ScreenExecutor extends CliForegroundExecutor {
      screen = `draft\n${indicator}`;
      private heldCapture: Promise<void> | null = null;
      captured = false;

      holdNextCapture(): () => void {
        let release!: () => void;
        this.heldCapture = new Promise<void>((resolve) => (release = resolve));
        return () => release();
      }

      async run(options: ProcessExecutorOptions): Promise<ExecutorResult> {
        if (options.argv[1] === 'capture-pane') {
          this.calls.push(options);
          this.captured = true;
          const held = this.heldCapture;
          this.heldCapture = null;
          if (held) await held;
          return {
            success: true,
            exitCode: 0,
            stdout: this.screen,
            stderr: '',
            timedOut: false,
            truncated: false,
          };
        }
        if (options.argv[1] === 'send-keys' && options.argv.includes('Escape')) {
          this.screen = `cleared\n${indicator}`;
        }
        return super.run(options);
      }
    }

    const build = () => {
      const executor = new ScreenExecutor();
      const service = new TerminalIOService(
        executor,
        { publish: jest.fn() } as unknown as EventsService,
        new HumanPromptStateService(),
        { getFollowNoteEnabled: () => false } as unknown as SettingsService,
      );
      return { executor, service };
    };
    const paneWrites = (executor: ScreenExecutor) =>
      executor.calls.filter((c) => c.argv[1] === 'paste-buffer' || c.argv[1] === 'send-keys');

    it.each(['deliver', 'deliverImmediate'] as const)(
      '%s reads the baseline after a pre-key, so a pane change from the pre-key does not confirm a missing paste',
      async (method) => {
        const { executor, service } = build();
        const options = {
          agentId: 'agent-1',
          confirm: true,
          confirmTimeoutMs: 0,
          maxAttempts: 1,
          postPasteDelayMs: 0,
          preKeys: ['Escape'],
          firstMutationGuard: () => true,
        };

        const delivery = service[method](target, 'automated text', options);

        if (method === 'deliver') {
          await expect(delivery).resolves.toMatchObject({ confirmed: false });
        } else {
          await expect(delivery).rejects.toBeInstanceOf(PasteNotConfirmedError);
        }
        const escape = executor.calls.findIndex((c) => c.argv.includes('Escape'));
        const firstCapture = executor.calls.findIndex((c) => c.argv[1] === 'capture-pane');
        expect(escape).toBeGreaterThanOrEqual(0);
        expect(firstCapture).toBeGreaterThan(escape);
      },
    );

    it.each(['deliver', 'deliverImmediate'] as const)(
      '%s refuses with no pane write when the guard turns false during the baseline read',
      async (method) => {
        const { executor, service } = build();
        let allowed = true;
        const releaseCapture = executor.holdNextCapture();

        const delivery = service[method](target, 'automated text', {
          agentId: 'agent-1',
          confirm: true,
          postPasteDelayMs: 0,
          firstMutationGuard: () => allowed,
        });
        while (!executor.captured) await new Promise<void>((resolve) => setImmediate(resolve));
        allowed = false;
        releaseCapture();

        await expect(delivery).rejects.toBeInstanceOf(DeliveryRefusedError);
        expect(paneWrites(executor)).toEqual([]);
      },
    );
  });
});
