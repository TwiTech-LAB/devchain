import { TerminalIOService } from './terminal-io.service';
import {
  CliForegroundExecutor,
  FakeProcessExecutor,
  type CannedResponse,
} from '../process-executor/fake-process-executor';
import type { SessionTarget, DeliveryOptions } from './types';
import type { EventsService } from '../../../events/services/events.service';
import type { SettingsService } from '../../../settings/services/settings.service';
import { HumanPromptStateService } from '../human-prompt-state.service';
import { FOLLOW_NOTE } from '../../../../common/follow-note';
import { draftChipCount, ShellForegroundError } from './delivery';
import { providerTraits } from '../../../providers/adapters/provider-traits';

jest.mock('../../../../common/delivery-nonce', () => ({
  generateDeliveryNonce: () => 'abc1234',
}));

const mockLoggerWarn = jest.fn();
jest.mock('../../../../common/logging/logger', () => ({
  createLogger: () => ({
    info: jest.fn(),
    warn: (...args: unknown[]) => mockLoggerWarn(...args),
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));

const target: SessionTarget = { name: 'test-session' };
const NONCE = 'abc1234';

function makeService(followNoteEnabled = true) {
  const fake = new CliForegroundExecutor();
  const events = { publish: jest.fn() } as unknown as EventsService;
  const promptState = new HumanPromptStateService();
  const settings = {
    getFollowNoteEnabled: () => followNoteEnabled,
  } as unknown as SettingsService;
  const svc = new TerminalIOService(fake, events, promptState, settings);
  return { fake, promptState, svc };
}

function deliveryCalls(fake: FakeProcessExecutor) {
  return fake.calls.filter((call) => call.argv[1] !== 'display-message' && call.argv[0] !== 'ps');
}

describe('Copilot composer image chips', () => {
  const filename = '0de184ce-1bbb-464b-a662-1e142596a131.png';
  const prompt = '❯ PROBE 062452953 Acknowledge these images. ';
  const rule = '─'.repeat(70);
  const chip = providerTraits('copilot').imagePasteChip!;
  const count = (...rows: string[]) =>
    draftChipCount([rule, ...rows, rule].join('\n'), filename, chip);

  it.each(['[📷', '[image:'])(
    'recognizes %s across row breaks around the separator and filename',
    (label) => {
      expect(count(prompt + label, `  ${filename}]`)).toBe(1);

      const chars = Array.from(`${label} ${filename}]`);
      for (let split = 1; split < chars.length; split++) {
        expect(
          count(prompt + chars.slice(0, split).join(''), '  ' + chars.slice(split).join('')),
        ).toBe(1);
      }
      expect(count(`${prompt}${label}${filename}]`)).toBe(0);
      expect(count(prompt + label, `  ${filename}.bak]`)).toBe(0);
    },
  );
});

async function advanceDelivery<T>(pending: Promise<T>): Promise<T> {
  // Attach rejection handling before timers run, including paths asserted with rejects.
  const observed = pending.then(
    (value) => ({ ok: true as const, value }),
    (error) => ({ ok: false as const, error }),
  );
  await jest.advanceTimersByTimeAsync(10000);
  const result = await observed;
  if (!result.ok) throw result.error;
  return result.value;
}

describe('TerminalIOService delivery', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  describe('deliver', () => {
    // The executor boundary and fake timers reproduce a CLI exit during the launch handshake.
    it('refuses the paste and submit when the CLI exits during the pre-delay', async () => {
      const { fake, svc } = makeService();
      setTimeout(() => {
        fake.foregroundGroup = '1234';
      }, 1000);

      await expect(
        advanceDelivery(
          svc.deliver(target, 'echo AUTOMATED_TEXT', {
            agentId: 'agent-1',
            preKeys: ['Enter'],
            preDelayMs: 2000,
          }),
        ),
      ).rejects.toMatchObject({
        name: ShellForegroundError.name,
        stage: 'paste',
        writePossible: true,
      });

      expect(fake.calls.filter((call) => call.argv[1] === 'paste-buffer')).toHaveLength(0);
      expect(
        fake.calls.filter((call) => call.argv[1] === 'send-keys').map((call) => call.argv),
      ).toEqual([['tmux', 'send-keys', '-t', '%42', 'Enter']]);
      expect(fake.calls.at(-1)?.argv[1]).toBe('delete-buffer');
    });

    it('reports a failed submit check without logging pane data or pressing Enter', async () => {
      const { fake, svc } = makeService();
      const run = fake.run.bind(fake);
      jest.spyOn(fake, 'run').mockImplementation(async (options) => {
        const result = await run(options);
        if (
          options.argv[0] === 'ps' &&
          fake.calls.some((call) => call.argv[1] === 'paste-buffer')
        ) {
          return {
            ...result,
            success: false,
            exitCode: 3,
            stdout: 'private output',
            stderr: '/private/error',
          };
        }
        return result;
      });
      mockLoggerWarn.mockClear();
      await expect(
        svc.deliverImmediate(target, 'private message', { postPasteDelayMs: 0 }),
      ).rejects.toMatchObject({ name: 'ForegroundUnavailableError', stage: 'submit' });
      expect(mockLoggerWarn.mock.calls).toEqual([
        [
          {
            kind: 'unavailable',
            step: 'ps',
            reason: 'nonzero_exit',
            elapsedMs: 0,
            exitCode: 3,
            stage: 'submit',
            attempt: 1,
            writePossible: true,
          },
          'Foreground check unavailable',
        ],
      ]);
      expect(deliveryCalls(fake).map((call) => call.argv[1])).toEqual([
        'load-buffer',
        'paste-buffer',
        'delete-buffer',
      ]);
    });

    it.each([
      ['paste', { preKeys: ['Tab'] }, ['Tab']],
      ['follow_note', { followNote: true }, ['paste']],
      ['submit', {}, ['paste']],
      ['submit_retry', {}, ['paste', 'Enter']],
      ['escape', { confirm: true }, ['paste']],
      ['fallback_submit', { confirm: true, maxAttempts: 1 }, ['paste']],
      ['resubmit', { inputPromptMarker: '>' }, ['paste', 'Enter']],
    ] as const)(
      'does not retry or replay after a possible write at %s',
      async (stage, overrides, writes) => {
        const { fake, promptState, svc } = makeService();
        const draft = promptState.captureDraftTarget(target.name);
        promptState.rememberPaneContinuation(target.name);
        const run = fake.run.bind(fake);
        let checks = 0;
        const failureAt = stage === 'submit_retry' || stage === 'resubmit' ? 4 : 3;
        jest.spyOn(fake, 'run').mockImplementation(async (call) => {
          const result = await run(call);
          if (call.argv[0] === 'ps' && ++checks === failureAt)
            return { ...result, success: false, timedOut: true, exitCode: null };
          if (stage === 'submit_retry' && call.argv[1] === 'send-keys')
            return { ...result, success: false, exitCode: 1 };
          if (stage === 'resubmit' && call.argv[1] === 'capture-pane')
            return { ...result, stdout: '> [Pasted text]' };
          return result;
        });
        const firstMutationGuard = jest.fn(() => true);
        mockLoggerWarn.mockClear();
        const pending = advanceDelivery(
          svc.deliver(target, 'synthetic', {
            agentId: 'protected',
            protectedDelivery: { signal: new AbortController().signal, isCurrent: () => true },
            confirm: false,
            confirmTimeoutMs: 0,
            postPasteDelayMs: 0,
            firstMutationGuard,
            ...overrides,
          }),
        );
        if (stage === 'resubmit') {
          await expect(pending).resolves.toMatchObject({ confirmed: true, retryCount: 0 });
          expect(mockLoggerWarn).toHaveBeenCalledWith(
            expect.objectContaining({ stage, writePossible: true }),
            'Foreground check unavailable',
          );
        } else {
          await expect(pending).rejects.toMatchObject({
            name: 'ForegroundUnavailableError',
            stage,
            attempt: 1,
            writePossible: true,
          });
        }
        expect(checks).toBe(failureAt);
        expect(firstMutationGuard).toHaveBeenCalledTimes(1);
        expect(
          deliveryCalls(fake)
            .filter((c) => ['send-keys', 'paste-buffer'].includes(c.argv[1]))
            .map((c) => (c.argv[1] === 'paste-buffer' ? 'paste' : c.argv.at(-1))),
        ).toEqual(writes);
        expect(fake.calls.filter((c) => c.argv[1] === 'delete-buffer')).toHaveLength(1);
        expect(promptState.isCurrentDraftTarget(target.name, draft)).toBe(false);
        expect(promptState.takePaneContinuation(target.name)).toBeUndefined();
        const later = svc.deliverImmediate(target, 'later', {
          postPasteDelayMs: 0,
          preKeys: ['Tab'],
        });
        if (stage === 'paste' || stage === 'resubmit')
          await expect(later).resolves.toMatchObject({ confirmed: true });
        else {
          await expect(later).rejects.toMatchObject({ name: 'InterruptedPasteError' });
          expect(
            deliveryCalls(fake).filter((call) =>
              ['paste-buffer', 'send-keys'].includes(call.argv[1]),
            ),
          ).toHaveLength(writes.length);
        }
      },
    );

    it.each([
      [
        'pre-keys, follow note, submit retry and resubmit',
        false,
        ['Tab', 'paste', FOLLOW_NOTE, 'Enter', 'Enter', 'Enter'],
      ],
      ['escape and fallback submit', true, ['paste', 'Escape', 'paste', 'Enter']],
    ] as const)('pins every protected input for %s', async (_label, confirm, expected) => {
      const { fake, svc } = makeService();
      if (!confirm) {
        fake.setDefaultResponse({ type: 'success', stdout: '> [Pasted text]' });
        const run = fake.run.bind(fake);
        let failed = false;
        jest.spyOn(fake, 'run').mockImplementation(async (call) => {
          const result = await run(call);
          if (!failed && call.argv.at(-1) === 'Enter') {
            failed = true;
            return { ...result, success: false, exitCode: 1 };
          }
          return result;
        });
      }
      await advanceDelivery(
        svc.deliver(target, 'synthetic', {
          agentId: 'protected',
          protectedDelivery: { signal: new AbortController().signal, isCurrent: () => true },
          confirm,
          confirmTimeoutMs: 0,
          postPasteDelayMs: 0,
          ...(!confirm && { preKeys: ['Tab'], followNote: true, inputPromptMarker: '>' }),
        }),
      );
      const writes = fake.calls.filter(({ argv }) =>
        ['send-keys', 'paste-buffer'].includes(argv[1]),
      );
      expect(
        writes.map(({ argv }) => (argv[1] === 'paste-buffer' ? 'paste' : argv.at(-1))),
      ).toEqual(expected);
      for (const { argv } of writes) expect(argv[argv.indexOf('-t') + 1]).toBe('%42');
    });

    it('sends bracketed-paste via load-buffer + paste-buffer argv sequence', async () => {
      const { fake, svc } = makeService();
      // captureStrict baseline
      fake.enqueueResponse({ type: 'success', stdout: '' });
      // load-buffer
      fake.enqueueResponse({ type: 'success' });
      // paste-buffer
      fake.enqueueResponse({ type: 'success' });
      // delete-buffer
      fake.enqueueResponse({ type: 'success' });
      // confirmPasteDelivery poll — nonce found
      fake.enqueueResponse({
        type: 'success',
        stdout: `some output [MsgId:${NONCE}]`,
      });
      // send-keys (Enter)
      fake.enqueueResponse({ type: 'success' });

      const opts: DeliveryOptions = { agentId: 'agent-1', confirm: true };
      const result = await advanceDelivery(svc.deliver(target, 'hello', opts));

      expect(result.confirmed).toBe(true);
      expect(result.method).toBe('nonce');
      expect(result.retryCount).toBe(0);

      const loadBufferCall = fake.calls.find((c) => c.argv[1] === 'load-buffer');
      expect(loadBufferCall).toBeDefined();
      expect(loadBufferCall!.argv).toContain('-b');
      expect(loadBufferCall!.argv).toContain('-');

      const pasteBufferCall = fake.calls.find((c) => c.argv[1] === 'paste-buffer');
      expect(pasteBufferCall).toBeDefined();
      expect(pasteBufferCall!.argv).toContain('-b');
      expect(pasteBufferCall!.argv.at(-1)).toBe('%42');

      const sendKeysCall = fake.calls.find((c) => c.argv[1] === 'send-keys');
      expect(sendKeysCall).toBeDefined();
      expect(sendKeysCall!.argv).toContain('Enter');
    });

    it('confirmed-path retry success: first sendKeys fails, second succeeds', async () => {
      const { fake, svc } = makeService();
      fake.enqueueResponse({ type: 'success', stdout: '' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success', stdout: `[MsgId:${NONCE}]` });
      // submit-key first attempt fails
      fake.enqueueResponse({ type: 'failure', stderr: 'transient' });
      // submit-key retry succeeds
      fake.enqueueResponse({ type: 'success' });

      const result = await advanceDelivery(
        svc.deliver(target, 'msg', { agentId: 'a1', confirm: true }),
      );

      expect(result.confirmed).toBe(true);
      expect(result.method).toBe('nonce');
      const submitCalls = fake.calls.filter((c) => c.argv[1] === 'send-keys');
      expect(submitCalls).toHaveLength(2);
    });

    it('confirmed-path double-failure: both submit-key sends throw', async () => {
      const { fake, svc } = makeService();
      fake.enqueueResponse({ type: 'success', stdout: '' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success', stdout: `[MsgId:${NONCE}]` });
      // both submit-key attempts fail
      fake.enqueueResponse({ type: 'failure', stderr: 'fail1' });
      fake.enqueueResponse({ type: 'failure', stderr: 'fail2' });

      await expect(
        advanceDelivery(svc.deliver(target, 'msg', { agentId: 'a1', confirm: true })),
      ).rejects.toThrow(/Failed to send keys/);
    });

    it('unconfirmed-path retry success: first submit fails, second succeeds', async () => {
      const { fake, svc } = makeService();
      // load-buffer, paste-buffer, delete-buffer (confirm:false skips baseline capture)
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });
      // submit-key first attempt fails
      fake.enqueueResponse({ type: 'failure', stderr: 'transient' });
      // submit-key retry succeeds
      fake.enqueueResponse({ type: 'success' });

      const result = await advanceDelivery(
        svc.deliver(target, 'msg', {
          agentId: 'a1',
          confirm: false,
          postPasteDelayMs: 0,
        }),
      );

      expect(result.confirmed).toBe(true);
      const submitCalls = fake.calls.filter((c) => c.argv[1] === 'send-keys');
      expect(submitCalls).toHaveLength(2);
    });

    it('pre-keys fail-fast: no retry on pre-key send failure', async () => {
      const { fake, svc } = makeService();
      // pre-key send fails immediately
      fake.enqueueResponse({ type: 'failure', stderr: 'session gone' });

      await expect(
        advanceDelivery(svc.deliver(target, 'msg', { agentId: 'a1', preKeys: ['Escape'] })),
      ).rejects.toThrow(/Failed to send keys/);

      // Only 1 call — no retry for pre-keys
      expect(deliveryCalls(fake)).toHaveLength(1);
      expect(deliveryCalls(fake)[0].argv).toContain('Escape');
    });

    it('no submit keys: helper is no-op when submitKeys is empty', async () => {
      const { fake, svc } = makeService();
      fake.enqueueResponse({ type: 'success', stdout: '' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success', stdout: `[MsgId:${NONCE}]` });

      const result = await advanceDelivery(
        svc.deliver(target, 'msg', {
          agentId: 'a1',
          confirm: true,
          submitKeys: [],
        }),
      );

      expect(result.confirmed).toBe(true);
      const submitCalls = fake.calls.filter((c) => c.argv[1] === 'send-keys');
      expect(submitCalls).toHaveLength(0);
    });

    const codes = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => String.fromCharCode(from + i)).join('');
    it.each([
      ['an end-of-paste sequence', 'a\x1b[201~\r! b', 'a[201~\r! b'],
      ['8-bit CSI', 'a\u009b201~b', 'a201~b'],
      ['NUL and DEL', 'a\0b\x7fc', 'abc'],
      ['every C0 character', `<${codes(0, 0x1f)}>`, '<\t\r\r>'],
      ['every C1 character and its neighbours', codes(0x7e, 0xa0), '~\u00a0'],
      ['no tab, line end, emoji or Cyrillic', '\ta\nb\r\nc\rd 👩‍💻 Їжак', '\ta\rb\rc\rd 👩‍💻 Їжак'],
    ])('removes %s from a bracketed paste and still confirms it', async (_name, text, pasted) => {
      const { fake, svc } = makeService();
      const run = jest.spyOn(fake, 'run');
      fake.enqueueResponse({ type: 'success', stdout: '' }); // baseline
      fake.enqueueResponse({ type: 'success' }); // load-buffer
      fake.enqueueResponse({ type: 'success' }); // paste-buffer
      fake.enqueueResponse({ type: 'success' }); // delete-buffer
      fake.enqueueResponse({ type: 'success', stdout: `[MsgId:${NONCE}]` });

      const result = await advanceDelivery(svc.deliver(target, text, { agentId: 'a1' }));

      expect(run.mock.calls.find(([call]) => call.argv[1] === 'load-buffer')?.[0].input).toBe(
        `\x1b[200~${pasted}\r[MsgId:${NONCE}]\x1b[201~`,
      );
      expect(result).toMatchObject({ confirmed: true, method: 'nonce', nonce: NONCE });
    });

    it('3-tier confirmation: paste_indicator fallback', async () => {
      const { fake, svc } = makeService();
      // baseline — no paste indicator
      fake.enqueueResponse({ type: 'success', stdout: 'baseline text' });
      // load-buffer, paste-buffer, delete-buffer
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });
      // confirmation poll — no nonce, but new paste indicator line
      fake.enqueueResponse({
        type: 'success',
        stdout: 'baseline text\nContent pasted successfully',
      });
      // send-keys
      fake.enqueueResponse({ type: 'success' });

      const result = await advanceDelivery(
        svc.deliver(target, 'msg', {
          agentId: 'a1',
          confirm: true,
        }),
      );

      expect(result.confirmed).toBe(true);
      expect(result.method).toBe('paste_indicator');
    });

    it('retries on paste-not-confirmed and sends Escape between attempts', async () => {
      const { fake, svc } = makeService();

      // Attempt 1: baseline + load + paste + delete
      fake.enqueueResponse({ type: 'success', stdout: '' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });
      // confirm polls: ~2 polls before 50ms timeout (poll at 0ms, sleep 150ms, poll at ~150ms > 50ms)
      fake.enqueueResponse({ type: 'success', stdout: 'no match' });
      fake.enqueueResponse({ type: 'success', stdout: 'no match' });
      // Escape key after failed attempt
      fake.enqueueResponse({ type: 'success' });
      // Attempt 2: baseline + load + paste + delete
      fake.enqueueResponse({ type: 'success', stdout: '' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });
      // confirm → nonce found immediately
      fake.enqueueResponse({
        type: 'success',
        stdout: `found [MsgId:${NONCE}]`,
      });
      // send-keys (Enter)
      fake.enqueueResponse({ type: 'success' });

      const result = await advanceDelivery(
        svc.deliver(target, 'msg', {
          agentId: 'a1',
          confirm: true,
          confirmTimeoutMs: 50,
          maxAttempts: 2,
        }),
      );

      expect(result.retryCount).toBe(1);
      expect(result.confirmed).toBe(true);

      const escapeCalls = fake.calls.filter(
        (c) => c.argv[1] === 'send-keys' && c.argv.includes('Escape'),
      );
      expect(escapeCalls.length).toBeGreaterThanOrEqual(1);
    }, 15000);

    it('returns unconfirmed after exhausting max attempts', async () => {
      const { fake, svc } = makeService();

      for (let attempt = 0; attempt < 2; attempt++) {
        // baseline + load + paste + delete
        fake.enqueueResponse({ type: 'success', stdout: '' });
        fake.enqueueResponse({ type: 'success' });
        fake.enqueueResponse({ type: 'success' });
        fake.enqueueResponse({ type: 'success' });
        // 2 confirm polls before timeout
        fake.enqueueResponse({ type: 'success', stdout: 'nope' });
        fake.enqueueResponse({ type: 'success', stdout: 'nope' });
        if (attempt < 1) {
          fake.enqueueResponse({ type: 'success' }); // Escape
        }
      }
      // Fallback Enter
      fake.enqueueResponse({ type: 'success' });

      const result = await advanceDelivery(
        svc.deliver(target, 'msg', {
          agentId: 'a1',
          confirm: true,
          confirmTimeoutMs: 50,
          maxAttempts: 2,
        }),
      );

      expect(result.confirmed).toBe(false);
      expect(result.retryCount).toBe(1);
    }, 15000);

    it.each(['paste', 'submit', 'fallback', 'cancellation'] as const)(
      'blocks the next operation after an uncertain %s',
      async (phase) => {
        const { fake, svc } = makeService();
        const run = fake.run.bind(fake);
        const controller = new AbortController();
        const fault = jest.spyOn(fake, 'run').mockImplementation(async (options) => {
          const result = await run(options);
          if (phase === 'cancellation' && options.argv[1] === 'paste-buffer') controller.abort();
          if (options.argv[1] === (phase === 'paste' ? 'paste-buffer' : 'send-keys'))
            return { ...result, success: false, exitCode: 1 };
          return result;
        });
        const first = advanceDelivery(
          svc.deliver(target, 'interrupted', {
            agentId: 'a1',
            postPasteDelayMs: 0,
            confirm: phase === 'fallback',
            maxAttempts: 1,
            confirmTimeoutMs: 0,
            protectedDelivery: { signal: controller.signal, isCurrent: () => true },
          }),
        );
        if (phase === 'fallback') await expect(first).resolves.toMatchObject({ confirmed: false });
        else await expect(first).rejects.toThrow();
        fault.mockRestore();
        const writes = () =>
          deliveryCalls(fake).filter((call) =>
            ['send-keys', 'paste-buffer'].includes(call.argv[1]),
          );
        expect(writes().map((call) => call.argv[1])).toEqual([
          'paste-buffer',
          ...Array(phase === 'submit' ? 2 : phase === 'fallback' ? 1 : 0).fill('send-keys'),
        ]);
        const count = writes().length;
        await expect(
          svc.deliverImmediate(target, 'automatic', { preKeys: ['Escape'], postPasteDelayMs: 0 }),
        ).rejects.toMatchObject({ name: 'InterruptedPasteError' });
        expect(writes()).toHaveLength(count);
      },
    );

    it('enforces the 500 ms per-agent gap between consecutive deliveries', async () => {
      const { fake, svc } = makeService();
      await svc.deliver(target, 'first', {
        agentId: 'same-agent',
        confirm: false,
        postPasteDelayMs: 0,
      });
      const before = fake.calls.length;
      let settled = false;
      const second = svc
        .deliver(target, 'second', { agentId: 'same-agent', confirm: false, postPasteDelayMs: 0 })
        .then((result) => {
          settled = true;
          return result;
        });
      await jest.advanceTimersByTimeAsync(499);
      expect(settled).toBe(false);
      expect(fake.calls).toHaveLength(before + 2);
      await jest.advanceTimersByTimeAsync(1);
      expect(await second).toMatchObject({ confirmed: true });
      expect(fake.calls.filter((call) => call.argv[1] === 'paste-buffer')).toHaveLength(2);
    });
  });

  describe('deliverImmediate', () => {
    it('bypasses per-agent gap', async () => {
      const { fake, svc } = makeService();

      for (let i = 0; i < 20; i++) {
        fake.enqueueResponse({ type: 'success', stdout: '' });
      }

      const start = Date.now();
      await svc.deliverImmediate(target, 'first', { confirm: false, postPasteDelayMs: 0 });
      await svc.deliverImmediate(target, 'second', { confirm: false, postPasteDelayMs: 0 });
      const elapsed = Date.now() - start;

      expect(elapsed).toBeLessThan(300);
    });

    it('brackets multiline prompt text and performs no submit-key write when submitKeys is empty', async () => {
      const { fake, svc } = makeService();
      const runSpy = jest.spyOn(fake, 'run');
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });

      await advanceDelivery(
        svc.deliverImmediate(target, 'first line\nsecond line', {
          bracketed: true,
          submitKeys: [],
          confirm: false,
          postPasteDelayMs: 0,
        }),
      );

      const loadBufferCall = runSpy.mock.calls.find(
        ([options]) => options.argv[1] === 'load-buffer',
      );
      expect(loadBufferCall?.[0].input).toBe('\x1b[200~first line\rsecond line\x1b[201~');
      expect(fake.calls.filter((call) => call.argv[1] === 'send-keys')).toHaveLength(0);
    });
  });

  describe('deliverGuarded', () => {
    function quietSnapshot(promptState: HumanPromptStateService) {
      const draft = promptState.recordPromptText(target.name);
      promptState.transitionToAwaiting(target.name, draft.generation);
      return promptState.getQuietSnapshot(target.name)!;
    }

    it('preserves nonce confirmation after the prepared baseline', async () => {
      const { fake, promptState, svc } = makeService();
      fake.enqueueResponse({ type: 'success', stdout: 'baseline' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success', stdout: `output [MsgId:${NONCE}]` });
      fake.enqueueResponse({ type: 'success' });

      const result = await advanceDelivery(
        svc.deliverGuarded(
          target,
          'guarded',
          { agentId: 'a1', confirm: true, postPasteDelayMs: 0 },
          quietSnapshot(promptState),
        ),
      );

      expect(result).toEqual(
        expect.objectContaining({ confirmed: true, method: 'nonce', retryCount: 0 }),
      );
      expect(promptState.getState(target.name).phase).toBe('inactive');
      expect(deliveryCalls(fake).map((call) => call.argv[1])).toEqual([
        'capture-pane',
        'load-buffer',
        'paste-buffer',
        'delete-buffer',
        'capture-pane',
        'send-keys',
      ]);
    });

    it('preserves repair and retry after the guarded first mutation starts', async () => {
      const { fake, promptState, svc } = makeService();
      fake.enqueueResponse({ type: 'success', stdout: 'baseline' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success', stdout: 'not confirmed' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success', stdout: 'retry baseline' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success' });
      fake.enqueueResponse({ type: 'success', stdout: `output [MsgId:${NONCE}]` });
      fake.enqueueResponse({ type: 'success' });

      const result = await advanceDelivery(
        svc.deliverGuarded(
          target,
          'guarded retry',
          {
            protectedDelivery: { signal: new AbortController().signal, isCurrent: () => true },
            agentId: 'a1',
            confirm: true,
            confirmTimeoutMs: 0,
            maxAttempts: 2,
            postPasteDelayMs: 0,
          },
          quietSnapshot(promptState),
        ),
      );

      expect(result).toEqual(
        expect.objectContaining({ confirmed: true, method: 'nonce', retryCount: 1 }),
      );
      expect(
        fake.calls.some((call) => call.argv[1] === 'send-keys' && call.argv.includes('Escape')),
      ).toBe(true);
    });
  });

  describe('follow note', () => {
    const NOTE_ARGV = ['tmux', 'send-keys', '-t', '%42', '-l', '--', FOLLOW_NOTE];
    const ENTER_ARGV = ['tmux', 'send-keys', '-t', '%42', 'Enter'];

    function noteCalls(fake: FakeProcessExecutor) {
      return fake.calls.filter((c) => c.argv.includes(FOLLOW_NOTE));
    }

    const NOTE_OPTS = { agentId: 'a1', postPasteDelayMs: 0, followNote: true } as const;

    // One confirmed-mode attempt: baseline capture, the three buffer steps, then the check.
    function enqueuePaste(fake: FakeProcessExecutor, confirmation: CannedResponse) {
      fake.enqueueResponse({ type: 'success', stdout: '' }); // baseline
      fake.enqueueResponse({ type: 'success' }); // load-buffer
      fake.enqueueResponse({ type: 'success' }); // paste-buffer
      fake.enqueueResponse({ type: 'success' }); // delete-buffer
      fake.enqueueResponse(confirmation);
    }

    function enqueueConfirmedPaste(fake: FakeProcessExecutor) {
      enqueuePaste(fake, { type: 'success', stdout: `[MsgId:${NONCE}]` });
    }

    it('types the note after paste-buffer and before the submit keys', async () => {
      const { fake, svc } = makeService();
      enqueueConfirmedPaste(fake);

      const result = await advanceDelivery(svc.deliver(target, 'hello', NOTE_OPTS));

      expect(result.confirmed).toBe(true);
      const calls = deliveryCalls(fake);
      expect(calls.map((c) => c.argv[1])).toEqual([
        'capture-pane',
        'load-buffer',
        'paste-buffer',
        'delete-buffer',
        'capture-pane',
        'send-keys',
        'send-keys',
      ]);
      expect(calls[5].argv).toEqual(NOTE_ARGV);
      expect(calls[6].argv).toEqual(ENTER_ARGV);
    });

    it('waits at least 100 ms between the note and the submit keys', async () => {
      const { fake, svc } = makeService();
      const writtenAt: number[] = [];
      const run = fake.run.bind(fake);
      jest.spyOn(fake, 'run').mockImplementation((opts) => {
        if (opts.argv[1] === 'send-keys') writtenAt.push(Date.now());
        return run(opts);
      });

      await advanceDelivery(svc.deliver(target, 'hello', { ...NOTE_OPTS, confirm: false }));

      expect(writtenAt).toHaveLength(2);
      expect(writtenAt[1] - writtenAt[0]).toBeGreaterThanOrEqual(95);
    });

    it('types the note once when a capture error counts as delivered', async () => {
      const { fake, svc } = makeService();
      enqueuePaste(fake, { type: 'failure', stderr: 'capture failed' });

      const result = await advanceDelivery(svc.deliver(target, 'hello', NOTE_OPTS));

      expect(result.confirmed).toBe(true);
      expect(noteCalls(fake)).toHaveLength(1);
      expect(fake.calls.at(-1)!.argv).toEqual(ENTER_ARGV);
    });

    it('types the note once when confirmation is off', async () => {
      const { fake, svc } = makeService();

      await advanceDelivery(svc.deliver(target, 'hello', { ...NOTE_OPTS, confirm: false }));
      await advanceDelivery(
        svc.deliverImmediate(target, 'hello', {
          confirm: false,
          postPasteDelayMs: 0,
          followNote: true,
        }),
      );

      const calls = deliveryCalls(fake);
      expect(calls.map((c) => c.argv[1])).toEqual([
        'load-buffer',
        'paste-buffer',
        'delete-buffer',
        'send-keys',
        'send-keys',
        'load-buffer',
        'paste-buffer',
        'delete-buffer',
        'send-keys',
        'send-keys',
      ]);
      expect(calls[3].argv).toEqual(NOTE_ARGV);
      expect(calls[4].argv).toEqual(ENTER_ARGV);
      expect(calls[8].argv).toEqual(NOTE_ARGV);
      expect(calls[9].argv).toEqual(ENTER_ARGV);
    });

    it('types the note once, after the attempt that succeeds', async () => {
      const { fake, svc } = makeService();
      enqueuePaste(fake, { type: 'success', stdout: 'no match' }); // unconfirmed
      fake.enqueueResponse({ type: 'success' }); // Escape
      enqueueConfirmedPaste(fake);

      const result = await advanceDelivery(
        svc.deliver(target, 'hello', {
          ...NOTE_OPTS,
          confirmTimeoutMs: 0,
          maxAttempts: 2,
        }),
      );

      expect(result).toEqual(expect.objectContaining({ confirmed: true, retryCount: 1 }));
      expect(noteCalls(fake)).toHaveLength(1);
      const calls = deliveryCalls(fake);
      const noteIndex = calls.findIndex((c) => c.argv.includes(FOLLOW_NOTE));
      const lastPasteIndex = calls.map((c) => c.argv[1]).lastIndexOf('paste-buffer');
      const escapeIndex = calls.findIndex((c) => c.argv.includes('Escape'));
      expect(escapeIndex).toBeLessThan(lastPasteIndex);
      expect(noteIndex).toBeGreaterThan(lastPasteIndex);
      expect(calls[noteIndex + 1].argv).toEqual(ENTER_ARGV);
    });

    it('writes the note once when the submit keys fail and the retry succeeds', async () => {
      const { fake, svc } = makeService();
      enqueueConfirmedPaste(fake);
      fake.enqueueResponse({ type: 'success' }); // note
      fake.enqueueResponse({ type: 'failure', stderr: 'transient' }); // Enter
      fake.enqueueResponse({ type: 'success' }); // Enter retry

      const result = await advanceDelivery(svc.deliver(target, 'hello', NOTE_OPTS));

      expect(result.confirmed).toBe(true);
      expect(noteCalls(fake)).toHaveLength(1);
      expect(fake.calls.filter((c) => c.argv.includes('Enter'))).toHaveLength(2);
    });

    it('still sends the submit keys when the note write fails', async () => {
      const { fake, svc } = makeService();
      enqueueConfirmedPaste(fake);
      fake.enqueueResponse({ type: 'failure', stderr: 'note failed' }); // note
      fake.enqueueResponse({ type: 'success' }); // Enter

      const result = await advanceDelivery(svc.deliver(target, 'hello', NOTE_OPTS));

      expect(result.confirmed).toBe(true);
      expect(noteCalls(fake)).toHaveLength(1);
      expect(fake.calls.at(-1)!.argv).toEqual(ENTER_ARGV);
    });

    it('does not type the note when the paste is never confirmed', async () => {
      const { fake, svc } = makeService();
      for (let attempt = 0; attempt < 2; attempt++) {
        enqueuePaste(fake, { type: 'success', stdout: 'nope' });
        if (attempt < 1) fake.enqueueResponse({ type: 'success' }); // Escape
      }

      const result = await advanceDelivery(
        svc.deliver(target, 'hello', {
          ...NOTE_OPTS,
          confirmTimeoutMs: 0,
          maxAttempts: 2,
        }),
      );

      expect(result.confirmed).toBe(false);
      expect(noteCalls(fake)).toHaveLength(0);
      expect(fake.calls.at(-1)!.argv).toEqual(ENTER_ARGV);
    });

    it.each<[string, string, Omit<DeliveryOptions, 'agentId'>]>([
      ['submitKeys is empty', 'hello', { submitKeys: [], followNote: true }],
      ['bracketed is false', 'hello', { bracketed: false, followNote: true }],
      ['followNote is false', 'hello', { followNote: false }],
      ['followNote is unset', 'hello', {}],
      ['the text is a provider command', '/compact', { followNote: true }],
      ['the text is a shell command', '!git status', { followNote: true }],
      ['the command follows spaces', '   /compact', { followNote: true }],
      ['the command follows a newline', '\n\t!git status', { followNote: true }],
      ['the command follows a removed character', '\0/compact', { followNote: true }],
    ])('does not type the note when %s', async (_label, text, options) => {
      const { fake, svc } = makeService();
      const runSpy = jest.spyOn(fake, 'run');

      await advanceDelivery(
        svc.deliver(target, text, {
          agentId: 'a1',
          confirm: false,
          postPasteDelayMs: 0,
          ...options,
        }),
      );
      await advanceDelivery(
        svc.deliverImmediate(target, text, { confirm: false, postPasteDelayMs: 0, ...options }),
      );

      expect(fake.calls.filter((c) => c.argv[1] === 'paste-buffer')).toHaveLength(2);
      expect(noteCalls(fake)).toHaveLength(0);
      const immediatePaste = runSpy.mock.calls
        .filter(([call]) => call.argv[1] === 'load-buffer')
        .at(-1)?.[0].input;
      const rawText = text.replace(/\n/g, '\r').replace('\0', '');
      expect(immediatePaste).toBe(
        options.bracketed === false ? rawText : `\x1b[200~${rawText}\x1b[201~`,
      );
      if (options.submitKeys === undefined) {
        expect(fake.calls.at(-1)?.argv).toEqual(ENTER_ARGV);
      }
    });

    it('types the note for a message that only mentions a command', async () => {
      const { fake, svc } = makeService();

      await advanceDelivery(
        svc.deliverImmediate(target, 'please run /compact', {
          confirm: false,
          postPasteDelayMs: 0,
          followNote: true,
        }),
      );

      expect(noteCalls(fake)).toHaveLength(1);
    });

    it('makes no pane writes, including the note, when the human-draft guard refuses', async () => {
      const { fake, promptState, svc } = makeService();
      const draft = promptState.recordPromptText(target.name);
      promptState.transitionToAwaiting(target.name, draft.generation);
      const snapshot = promptState.getQuietSnapshot(target.name)!;
      promptState.recordExecutedInput(target.name);

      const result = await advanceDelivery(
        svc.deliverGuarded(target, 'hello', { ...NOTE_OPTS, confirm: false }, snapshot),
      );

      expect(result).toEqual({ deferred: 'human_draft' });
      expect(deliveryCalls(fake).map((c) => c.argv[1])).toEqual(['load-buffer', 'delete-buffer']);
    });

    it('keeps the note free of paste-confirmation and submit triggers', () => {
      expect(FOLLOW_NOTE).not.toMatch(/pasted/i);
      expect(FOLLOW_NOTE).not.toMatch(/[\r\n]/);
      expect(FOLLOW_NOTE).not.toContain('[MsgId:');
    });

    describe('settings gate', () => {
      it.each(['deliver', 'deliverImmediate', 'deliverGuarded'] as const)(
        '%s omits the follow note when disabled',
        async (method) => {
          const { fake, promptState, svc } = makeService(false);
          const options = { ...NOTE_OPTS, confirm: false, postPasteDelayMs: 0, followNote: true };
          if (method === 'deliverGuarded') {
            const draft = promptState.recordPromptText(target.name);
            promptState.transitionToAwaiting(target.name, draft.generation);
            const snapshot = promptState.getQuietSnapshot(target.name)!;
            expect(
              await advanceDelivery(svc.deliverGuarded(target, 'hello', options, snapshot)),
            ).toMatchObject({ confirmed: true });
          } else {
            expect(await advanceDelivery(svc[method](target, 'hello', options))).toMatchObject({
              confirmed: true,
            });
          }
          expect(noteCalls(fake)).toHaveLength(0);
          expect(deliveryCalls(fake).map((c) => c.argv[1])).toEqual([
            'load-buffer',
            'paste-buffer',
            'delete-buffer',
            'send-keys',
          ]);
        },
      );
    });
  });

  describe('submission check', () => {
    const MARKER = '›';
    const CHECK_OPTS = { agentId: 'a1', postPasteDelayMs: 0, inputPromptMarker: MARKER } as const;
    const STUCK_PLACEHOLDER = ['• Ran ls', '', '› [Pasted Content 1024 chars]', '', '  ⏎ send'];
    const SCREENS: Record<string, string[]> = {
      'the input box is cleared': ['• Working (1s)', '', '› Ask Codex to do anything'],
      'the nonce is only in the transcript': [
        '› hello',
        `  [MsgId:${NONCE}]`,
        '',
        '• Working (1s)',
        '',
        '› Ask Codex to do anything',
      ],
      'no line starts with the marker': ['hello', `[MsgId:${NONCE}]`],
      'the last marker line is a menu line': [
        '› hello',
        `  [MsgId:${NONCE}]`,
        '',
        '  Allow command?',
        '› 1. Yes, proceed',
        '  2. No',
      ],
    };

    function enqueueSubmittedPaste(fake: FakeProcessExecutor) {
      fake.enqueueResponse({ type: 'success', stdout: '' }); // baseline
      fake.enqueueResponse({ type: 'success' }); // load-buffer
      fake.enqueueResponse({ type: 'success' }); // paste-buffer
      fake.enqueueResponse({ type: 'success' }); // delete-buffer
      fake.enqueueResponse({ type: 'success', stdout: `[MsgId:${NONCE}]` }); // confirmation
      fake.enqueueResponse({ type: 'success' }); // send-keys Enter
    }

    const enterCalls = (fake: FakeProcessExecutor) =>
      fake.calls.filter((c) => c.argv[1] === 'send-keys' && c.argv.includes('Enter'));
    const captureCalls = (fake: FakeProcessExecutor) =>
      fake.calls.filter((c) => c.argv[1] === 'capture-pane');

    beforeEach(() => mockLoggerWarn.mockClear());

    it('submits exactly once more when the message is still in the input box after 2 s', async () => {
      const { fake, svc } = makeService();
      enqueueSubmittedPaste(fake);
      fake.setDefaultResponse({ type: 'success', stdout: STUCK_PLACEHOLDER.join('\n') });

      const result = await advanceDelivery(svc.deliver(target, 'hello', CHECK_OPTS));

      expect(result).toMatchObject({ confirmed: true, method: 'nonce' });
      expect(enterCalls(fake)).toHaveLength(2);
      // Baseline and confirmation, then one capture every 150 ms from 150 ms to 1950 ms.
      expect(captureCalls(fake)).toHaveLength(2 + 13);
      expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
      const [context] = mockLoggerWarn.mock.calls[0];
      expect(context).toEqual({
        sessionName: target.name,
        nonce: NONCE,
        polls: 13,
        elapsedMs: expect.any(Number),
      });
      expect(JSON.stringify(mockLoggerWarn.mock.calls)).not.toContain('Pasted Content');
    });

    it.each(Object.keys(SCREENS))('does not submit again when %s', async (name) => {
      const { fake, svc } = makeService();
      enqueueSubmittedPaste(fake);
      fake.enqueueResponse({ type: 'success', stdout: SCREENS[name].join('\n') });

      await advanceDelivery(svc.deliver(target, 'hello', CHECK_OPTS));

      expect(enterCalls(fake)).toHaveLength(1);
      expect(captureCalls(fake)).toHaveLength(3);
    });

    it('stops without throwing or submitting when a capture fails', async () => {
      const { fake, svc } = makeService();
      enqueueSubmittedPaste(fake);
      fake.enqueueResponse({ type: 'success', stdout: STUCK_PLACEHOLDER.join('\n') });
      fake.enqueueResponse({ type: 'failure', stderr: 'capture failed' });
      fake.setDefaultResponse({ type: 'success', stdout: STUCK_PLACEHOLDER.join('\n') });

      const result = await advanceDelivery(svc.deliver(target, 'hello', CHECK_OPTS));

      expect(result).toEqual({ confirmed: true, nonce: NONCE, retryCount: 0, method: 'nonce' });
      expect(enterCalls(fake)).toHaveLength(1);
      expect(captureCalls(fake)).toHaveLength(4);
    });

    it('makes no extra capture without a marker', async () => {
      const { fake, svc } = makeService();
      enqueueSubmittedPaste(fake);
      fake.setDefaultResponse({ type: 'success', stdout: STUCK_PLACEHOLDER.join('\n') });

      await advanceDelivery(svc.deliver(target, 'hello', { agentId: 'a1', postPasteDelayMs: 0 }));

      expect(enterCalls(fake)).toHaveLength(1);
      expect(captureCalls(fake)).toHaveLength(2);
    });
  });

  describe('sendControl', () => {
    it('sends control keys via tmux send-keys', async () => {
      const { fake, svc } = makeService();
      fake.enqueueResponse({ type: 'success' });

      await svc.sendControl(target, ['C-c']);

      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0].argv).toEqual(['tmux', 'send-keys', '-t', '=test-session:', 'C-c']);
    });

    it('throws on send-keys failure', async () => {
      const { fake, svc } = makeService();
      fake.enqueueResponse({ type: 'failure', stderr: 'no session' });

      await expect(svc.sendControl(target, ['Enter'])).rejects.toThrow(/Failed to send keys/);
    });
  });
});
