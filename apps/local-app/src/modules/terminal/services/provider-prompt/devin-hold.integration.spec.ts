import { EventEmitter2 } from '@nestjs/event-emitter';
import type { TestingModule } from '@nestjs/testing';
import { SESSION_TURN_HOOK_SIGNAL } from '../../../events/signals/session-turn-signals';
import type { DevinCall } from '../../../hooks/services/log-prompt';
import { PendingAskUserQuestionService } from '../../../hooks/services/pending-ask-user-question.service';
import { ProviderUsageAccountsService } from '../../../provider-usage/services/provider-usage-accounts.service';
import { QuestionDeliveryService } from '../../../questions/question-delivery.service';
import { LaunchedProviderCliStore } from '../../../runtime-context-capture/launched-provider-cli.store';
import {
  compileHoldModule,
  FakePane,
  makeSession,
  PROJECT,
  type RecordedScreen,
} from '../../../sessions/services/__test-utils__/prompt-hold-harness';
import { SessionsMessagePoolService } from '../../../sessions/services/sessions-message-pool.service';
import { SessionRowStore } from '../../../storage/sessions/session-row.store';
import { HumanPromptStateService } from '../human-prompt-state.service';
import { HumanPromptInputService } from '../human-prompt-input.service';
import { TerminalIOService } from '../terminal-io/terminal-io.service';
import { TerminalSessionRegistry } from '../terminal-session/terminal-session-registry';
import { ProviderPromptPort } from './provider-prompt.port';
import { PROVIDER_PROMPT_TIMEOUT_MS, ProviderPromptService } from './provider-prompt.service';

// Shortened captures from Devin 3000.18.2 and 3000.18.13.
const screen = (rows: string[], x = 2, visible = true): RecordedScreen => ({
  rows,
  cursor: { x, y: 1, visible },
});
const box = (text: string) => screen(['── Create file ──', '❭ ' + text, '──────────────']);
const EMPTY = box('\x1b[38;5;244mAsk Devin to build features…\x1b[39m');
const DRAFT = box('draft text');
const UNKNOWN = screen(['new layout']);
const QUESTION = screen(
  ['    type your own', '', '↵ confirm · ? help me out · esc cancel'],
  38,
  false,
);
const PERMISSION = screen([
  '  Bypass mode',
  '  Deny',
  '',
  '←→ 1-4 scope · ↵ confirm · \x1b[38;5;244mesc\x1b[39m cancel',
]);
const MENU = screen(['↑↓ select · ↵ resume · esc close · alt+g this directory']);
const PASTE = expect.stringMatching(/^paste:/);
const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);

// Only the real queue and pane guard together can prove the order and which keys reached tmux.
describe('Devin prompt protection', () => {
  const target = { name: 'pane-1' };
  const session = makeSession();
  const { agentId, id: sessionId } = session;
  let module: TestingModule;
  let pane: FakePane;
  let pool: SessionsMessagePoolService;
  let io: TerminalIOService;
  let registry: TerminalSessionRegistry;
  let store: PendingAskUserQuestionService;
  let prompts: ProviderPromptService;
  const terminal = () => registry.get(sessionId)!;
  const read = () => prompts.read(target, 2345);
  const observation = () =>
    prompts.devinObservation(
      module.get(HumanPromptStateService).captureTerminalInput(target.name),
      sessionId,
    );
  const hook = (
    kind: 'permission' | 'question' = 'permission',
    id: string | null = 'call',
    firedAtMs = 5000,
  ) => observation().observeCall({ kind, id, firedAtMs } as DevinCall);
  const candidate = () => {
    hook();
    return store.requestPermission({ sessionId, tool: 'Exec', subagent: null })!;
  };
  const send = (text: string) =>
    pool.enqueue(agentId, text, { source: 'peer', deferWhileHumanTyping: true });
  const chat = () =>
    pool.enqueue(agentId, 'chat', { source: 'mobile', immediate: true, humanPromptSubmit: true });
  const press = (key: string) => io.sendControl(target, [key], undefined, { fromOperator: true });
  const close = async () => {
    pane.recorded = EMPTY;
    terminal().signalInput();
    await io.sendControl(target, ['Escape']);
    await pass(10000);
  };

  beforeEach(async () => {
    jest.useFakeTimers();
    pane = new FakePane();
    pane.recorded = MENU;
    const providerNameAtLaunch = 'devin';
    module = await compileHoldModule({
      pane,
      getSession: () => session,
      getMarker: () => '❭',
      getPoolDelayMs: () => 1000,
      providers: [
        {
          provide: SessionRowStore,
          useValue: {
            getRunningTerminalSession: () => ({ sessionId, agentId, providerNameAtLaunch }),
            getSession: () => ({ ...session, providerNameAtLaunch }),
            getSessionProjectScope: () => ({ projectId: PROJECT, agentId, trackId: null }),
          },
        },
        { provide: LaunchedProviderCliStore, useValue: {} },
        { provide: ProviderUsageAccountsService, useValue: {} },
        { provide: ProviderPromptPort, useClass: ProviderPromptService },
      ],
    });
    await module.init();
    pool = module.get(SessionsMessagePoolService);
    io = module.get(TerminalIOService);
    registry = module.get(TerminalSessionRegistry);
    store = module.get(PendingAskUserQuestionService);
    prompts = module.get<ProviderPromptService>(ProviderPromptPort);
    registry.create(sessionId, target.name);
  });

  afterEach(async () => {
    const closed = module.close();
    await pass(6000);
    await closed;
    jest.useRealTimers();
  });

  describe('after a guarded operator key', () => {
    beforeEach(async () => {
      pane.recorded = EMPTY;
      const { screenToken } = (await io.readTokenScreen(terminal()))!;
      const sent = io.sendGuardedKey(terminal(), { key: 'Down', screenToken });
      await pass(500);
      expect(await sent).toMatchObject({ outcome: 'written' });
      pane.recorded = screen(['❭ quoted in the transcript', 'new layout']);
    });

    it.each(['unknown', 'draft', 'menu', 'call'] as const)(
      'uses the start of a turn only for an unobserved, unfamiliar layout (%s)',
      async (kind) => {
        if (kind === 'draft') pane.recorded = DRAFT;
        if (kind === 'call') hook();
        if (kind === 'menu') {
          pane.recorded = MENU;
          await read();
          pane.recorded = UNKNOWN;
        }
        await send('waiting');
        await pass(35000);
        expect(pane.writes).toEqual(['key:Down']);
        module.get(EventEmitter2).emit(SESSION_TURN_HOOK_SIGNAL, {
          sessionId,
          providerName: 'devin',
          kind: 'prompt-submitted',
          firedAtMs: Date.now(),
        });
        await pass(65000);
        expect(pool.getMessageLog()[0].status).toBe(kind === 'unknown' ? 'delivered' : 'queued');
        expect(pane.writes).toEqual(
          kind === 'unknown'
            ? ['key:Down', expect.stringContaining('waiting'), 'keys:Enter']
            : ['key:Down'],
        );
      },
    );

    it('refuses chat when a draft is visible in the box', async () => {
      pane.recorded = DRAFT;
      const sent = chat();
      await pass(5000);
      expect(await sent).toMatchObject({ status: 'failed', error: 'PROMPT_NOT_CLEAR' });
      expect(pane.writes).toEqual(['key:Down']);
    });

    it('does not treat a transcript marker on an unfamiliar screen as unsent chat input', async () => {
      const sent = chat();
      await pass(5000);
      expect(await sent).toMatchObject({ status: 'delivered' });
      expect(pane.writes).toEqual(['key:Down', expect.stringContaining('chat'), 'keys:Enter']);
    });
  });

  it('holds messages through a hidden draft and sends them once in order after the box empties', async () => {
    await send('first');
    await pass(2000);
    await send('second');
    await pass(31000);
    expect(pool.getPoolDetails()[0]).toMatchObject({
      holdReason: 'provider_prompt',
      humanHeldMessageCount: 2,
    });
    const [{ activeSessionId, deferredMessageIds }] = pool.getPoolDetails();
    expect(
      await pool.forceDeferredDelivery(agentId, PROJECT, activeSessionId!, deferredMessageIds!),
    ).toMatchObject({ status: 'conflict', promptOpen: true });
    expect(
      await pool.releaseHumanHeldMessages(agentId, PROJECT, {
        menuWarningShown: true,
        draftWarningShown: true,
        permissionWarningShown: true,
      }),
    ).toEqual({ status: 'prompt_open' });
    pane.recorded = DRAFT;
    await pass(65000);
    expect(pool.getPoolDetails()[0].holdReason).toBe('unsent_text');
    expect(pane.writes).toEqual([]);
    await close();
    await pass(60000);
    expect(pool.getMessageLog().map((entry) => entry.status)).toEqual(['delivered', 'delivered']);
    expect(pane.writes.join(' ').match(/first|second/g)).toEqual(['first', 'second']);
  });

  describe.each(['menu', 'permission', 'question'] as const)('with a known %s', (kind) => {
    beforeEach(async () => {
      if (kind === 'menu') return;
      pane.recorded = EMPTY;
      hook(kind);
      await pass(600_000);
    });

    it('refuses chat and form text', async () => {
      await expect(chat()).resolves.toMatchObject({ status: 'failed', error: 'PROMPT_OPEN' });
      await expect(
        io.withComposer(target, (composer) => composer.refuseOpenPrompt()),
      ).rejects.toMatchObject({ name: 'PromptNotClearError' });
      expect(pane.writes).toEqual([]);
    });

    it('holds the leading Enter of a start prompt', async () => {
      const start = io.deliver(target, 'start', { agentId, preKeys: ['Enter'] });
      const refused = expect(start).rejects.toMatchObject({ name: 'PromptHeldError' });
      await pass(3000);
      await refused;
      expect(pane.writes).toEqual([]);
    });

    it('refuses a guarded /compact', async () => {
      await expect(
        pool.enqueue(agentId, '/compact', { source: 'peer', commandGuard: { sessionId } }),
      ).resolves.toMatchObject({ status: 'failed', error: 'HUMAN_TYPING' });
      expect(pane.writes).toEqual([]);
    });

    it('holds the notice of an answer until the person leaves the menu', async () => {
      const notice = module.get(QuestionDeliveryService).send({
        projectId: PROJECT,
        agentId,
        origin: terminal(),
        ownerForward: false,
        text: 'Question answered',
        allowed: () => true,
      });
      await pass(4000);
      expect(pane.writes).toEqual([]);
      if (kind !== 'menu') observation().endCall('call', 5001);
      await close();
      expect(await notice).toBe('sent');
      expect(pane.writes).toEqual(['keys:Escape', PASTE, 'keys:Enter']);
    });

    it('refuses both operator paths including navigation, and allows direct human input', async () => {
      for (const key of [
        'Up',
        'Down',
        'Left',
        'Right',
        'Home',
        'End',
        'PageUp',
        'PageDown',
        'Enter',
        'Escape',
        'Tab',
        '1',
        'C-c',
        'C-d',
      ]) {
        const { screenToken } = (await io.readTokenScreen(terminal()))!;
        const request = key.startsWith('C-')
          ? { key: key.slice(2), modifiers: { ctrl: true }, group: 'control' as const }
          : { key };
        const sent = io.sendGuardedKey(terminal(), { ...request, screenToken });
        await pass(500);
        expect(await sent).toMatchObject({ outcome: 'refused', reason: 'prompt_open' });
        await expect(press(key)).rejects.toMatchObject({ name: 'PromptNotClearError' });
      }
      expect(pane.writes).toEqual([]);
      await io.sendLiteralText(target, 'own words');
      await io.sendControl(target, ['Enter']);
      expect(pane.writes).toEqual(['keys:-l -- own words', 'keys:Enter']);
    });
  });

  it.each(['unknown', 'failed', 'timeout'])(
    'keeps a wait with no queued message through a %s reading',
    async (failure) => {
      await expect(press('Down')).rejects.toMatchObject({ name: 'PromptNotClearError' });
      pane.recorded = UNKNOWN;
      if (failure === 'failed')
        pane.failing = { times: Infinity, matches: (argv) => argv.includes('capture-pane') };
      if (failure === 'timeout') {
        const run = pane.run.bind(pane);
        pane.run = (options) =>
          options.argv[1] === 'display-message' && options.argv.includes('capture-pane')
            ? new Promise(() => undefined)
            : run(options);
      }
      const release = io.releaseHolds(target, {
        menuWarningShown: true,
        permissionWarningShown: true,
        draftWarningShown: true,
      });
      await pass(PROVIDER_PROMPT_TIMEOUT_MS + 10);
      expect(await release).toBe(false);
      const refused = expect(press('Left')).rejects.toMatchObject({ name: 'PromptNotClearError' });
      await pass(PROVIDER_PROMPT_TIMEOUT_MS + 10);
      await refused;
      await send('message');
      await pass(6000);
      expect(pane.writes).toEqual([]);
      expect(pool.getPoolDetails()[0].holdReason).toBe('provider_prompt');
    },
  );

  it('drops the old lifetime on restore and rollback with the same name and ID', async () => {
    const first = observation();
    expect(first.lifetimeId).toBe(terminal().lifetimeId);
    hook();
    expect((await read()).kind).toBe('waiting');
    registry.dispose(sessionId);
    registry.create(sessionId, target.name);
    expect(observation().lifetimeId).toBe(terminal().lifetimeId);
    expect(observation().lifetimeId).not.toBe(first.lifetimeId);
    first.observeCall({ id: 'old', kind: 'permission', firedAtMs: 200 });
    pane.recorded = UNKNOWN;
    expect(await read()).toEqual({ kind: 'unknown', fromScreen: true });
  });

  it('keeps the hook after a candidate disappears and accepts a box immediately after the permission menu', async () => {
    pane.recorded = UNKNOWN;
    const { requestId } = candidate();
    await expect(press('Enter')).rejects.toMatchObject({ name: 'PromptNotClearError' });
    expect(store.dropPermissionCandidate(sessionId, requestId)).toBe(true);
    expect(await io.releaseHolds(target, { permissionWarningShown: true })).toBe(false);
    pane.recorded = PERMISSION;
    expect((await read()).kind).toBe('waiting');
    pane.recorded = EMPTY;
    expect((await read()).kind).toBe('clear');
    expect(pane.writes).toEqual([]);
  });

  it('does not release an uncertain permission on a failed reading', async () => {
    const { requestId } = candidate();
    store.openPermission(sessionId, requestId, true);
    jest.spyOn(pane, 'run').mockImplementation(async (options) => {
      if (options.argv.includes('capture-pane')) throw new Error('capture failed');
      return FakePane.prototype.run.call(pane, options);
    });
    expect(
      await io.releaseHolds(target, {
        menuWarningShown: true,
        permissionWarningShown: true,
        permissionMarks: [{ requestId, requests: 1 }],
        draftWarningShown: true,
      }),
    ).toBe(false);
  });

  it.each(['permission', 'question'] as const)(
    'holds a %s for any delay before the menu and checks the ID and time of its result',
    async (kind) => {
      pane.recorded = EMPTY;
      hook(kind);
      await send('waiting');
      for (const delay of [1000, 7000, 592000]) {
        await pass(delay);
        expect(
          await io.releaseHolds(target, {
            menuWarningShown: true,
            draftWarningShown: true,
            permissionWarningShown: true,
          }),
        ).toBe(false);
        expect(pane.writes).toEqual([]);
      }
      const [{ activeSessionId, deferredMessageIds }] = pool.getPoolDetails();
      expect(
        await pool.forceDeferredDelivery(agentId, PROJECT, activeSessionId!, deferredMessageIds!),
      ).toMatchObject({ status: 'conflict', promptOpen: true });
      observation().endCall('other', 5001);
      observation().endCall('call', 3999);
      await pass(35000);
      expect(pane.writes).toEqual([]);
      observation().endCall('call', 5000);
      hook(kind);
      await pass(65000);
      expect(pane.writes).toEqual([expect.stringContaining('waiting'), 'keys:Enter']);
    },
  );

  it.each(['permission', 'question'] as const)(
    'only a matching menu followed by a box can end a %s without a result',
    async (kind) => {
      hook(kind);
      pane.recorded = kind === 'question' ? PERMISSION : QUESTION;
      await read();
      pane.recorded = EMPTY;
      expect((await read()).kind).toBe('waiting');
      pane.recorded = kind === 'question' ? QUESTION : PERMISSION;
      await read();
      pane.recorded = EMPTY;
      expect((await read()).kind).toBe('clear');
      hook(kind);
      expect((await read()).kind).toBe('clear');
      hook(kind, 'call', 6100);
      observation().endCall('call', 5001);
      expect((await read()).kind).toBe('waiting');
    },
  );

  it('releases the queue after an exact result when the screen remains unknown', async () => {
    hook();
    pane.recorded = UNKNOWN;
    await send('waiting');
    await pass(5000);
    expect(pane.writes).toEqual([]);
    observation().endCall('call', 5001);
    await pass(35000);
    expect(pane.writes).toEqual([expect.stringContaining('waiting'), 'keys:Enter']);
  });

  it.each(['menu', 'second call', 'unsent text'] as const)(
    'keeps a %s after the result and an unknown reading',
    async (other) => {
      if (other === 'unsent text') {
        await read();
        pane.recorded = DRAFT;
        await send('waiting');
        await pass(5000);
        expect(pool.getPoolDetails()[0].holdReason).toBe('unsent_text');
      }
      hook();
      if (other === 'second call') hook('question', 'second');
      pane.recorded = other === 'menu' ? PERMISSION : UNKNOWN;
      if (other !== 'unsent text') await send('waiting');
      await pass(35000);
      observation().endCall('call', 5001);
      pane.recorded = UNKNOWN;
      await pass(65000);
      expect(pane.writes).toEqual([]);
    },
  );

  it('accepts a result only within the two clocks’ one-second tolerance', async () => {
    pane.recorded = EMPTY;
    hook('question', 'call', 5000);
    observation().endCall('call', 3999);
    expect((await read()).kind).toBe('waiting');
    observation().endCall('call', 4000);
    hook('question', 'call', 5000);
    expect((await read()).kind).toBe('clear');
  });

  it.each([true, false])(
    'matches a successor only to a reading begun after the first result (late capture: %s)',
    async (late) => {
      hook('permission', 'first', 100);
      hook('permission', 'second', 200);
      pane.recorded = PERMISSION;
      await read();
      const release = delayScreen();
      if (!late) observation().endCall('first', 300);
      const capture = read();
      if (late) observation().endCall('first', 300);
      release();
      await capture;
      pane.recorded = EMPTY;
      expect((await read()).kind).toBe(late ? 'waiting' : 'clear');
    },
  );

  it('matches repeated captures of one menu to the oldest permission only', async () => {
    hook('permission', 'second', 200);
    hook('permission', 'first', 100);
    pane.recorded = PERMISSION;
    await read();
    await read();
    pane.recorded = EMPTY;
    expect((await read()).kind).toBe('waiting');
    observation().endCall('first', 300);
    expect((await read()).kind).toBe('waiting');
    observation().endCall('second', 300);
    expect((await read()).kind).toBe('clear');
  });

  it('can end an anonymous permission only by seeing its menu after the hook', async () => {
    pane.recorded = PERMISSION;
    await read();
    hook('permission', null);
    pane.recorded = EMPTY;
    observation().endCall('5000', 6000);
    expect((await read()).kind).toBe('waiting');
    pane.recorded = PERMISSION;
    await read();
    pane.recorded = EMPTY;
    expect((await read()).kind).toBe('clear');
  });

  function delayScreen() {
    const run = pane.run.bind(pane);
    let release!: () => void;
    const captured = new Promise<void>((resolve) => (release = resolve));
    jest.spyOn(pane, 'run').mockImplementationOnce(async (options) => {
      const result = await run(options);
      await captured;
      return result;
    });
    return release;
  }

  it('does not accept a late box even when the capture ignores its deadline', async () => {
    await read();
    pane.recorded = EMPTY;
    const release = delayScreen();
    const before = read();
    await pass(PROVIDER_PROMPT_TIMEOUT_MS);
    expect((await before).kind).toBe('waiting');
    release();
    await pass(1);
    pane.recorded = UNKNOWN;
    expect((await read()).kind).toBe('waiting');
  });

  it.each(['hook', 'menu'])(
    'ignores a box read that started before a newer %s',
    async (observation) => {
      pane.recorded = EMPTY;
      const release = delayScreen();
      const before = read();
      if (observation === 'hook') hook();
      else {
        pane.recorded = QUESTION;
        await read();
      }
      release();
      expect((await before).kind).toBe('waiting');
    },
  );

  it.each([true, false])(
    'stops before Enter or a retry when a permission opens after paste (confirmed paste: %s)',
    async (confirmed) => {
      pane.recorded = UNKNOWN;
      pane.failing = {
        times: 1,
        matches: (argv) => argv[1] === 'display-message' && argv.includes('capture-pane'),
      };
      pane.showsPaste = confirmed;
      pane.onPaste = () => {
        pane.recorded = PERMISSION;
        pane.onPaste = undefined;
      };
      await send('first');
      await pass(10000);
      expect(pool.getMessageLog()[0].status).toBe('unconfirmed');
      await send('second');
      await pass(35000);
      expect(pane.writes).toEqual([expect.stringContaining('first')]);
      pane.recorded = EMPTY;
      await read();
      hook();
      pane.recorded = UNKNOWN;
      await pass(35000);
      observation().endCall('call', 5001);
      await pass(35000);
      expect(pane.writes).toEqual([expect.stringContaining('first')]);
      expect(pool.getPoolDetails()[0].holdReason).toBe('unsent_text');
      pane.showsPaste = true;
      await close();
      await pass(60000);
      expect(pane.writes).toEqual([
        expect.stringContaining('first'),
        'keys:Escape',
        expect.stringContaining('second'),
        'keys:Enter',
      ]);
    },
  );

  it('accepts chat in an empty box after an interrupted paste', async () => {
    pane.recorded = EMPTY;
    pane.onPaste = () => {
      pane.recorded = PERMISSION;
      pane.onPaste = undefined;
    };
    await send('first');
    await pass(5000);
    pane.recorded = EMPTY;
    const sent = chat();
    await pass(5000);
    expect(await sent).toMatchObject({ status: 'delivered' });
    expect(pane.writes).toEqual([
      expect.stringContaining('first'),
      expect.stringContaining('chat'),
      'keys:Enter',
    ]);
  });

  it('keeps ordinary Enter compatible with an unknown layout and still protects a later readable draft', async () => {
    pane.recorded = UNKNOWN;
    const input = module.get(HumanPromptInputService);
    await input.run(terminal(), { kind: 'text', characterCount: 1 }, () =>
      io.sendLiteralText(target, 'a'),
    );
    await input.run(
      terminal(),
      { kind: 'control', tmuxKey: 'Enter', expectedGeneration: input.observe(target.name) },
      () => io.sendControl(target, ['Enter']),
    );
    await pass(3000);
    await send('first');
    await pass(5000);
    pane.recorded = DRAFT;
    await send('second');
    await pass(5000);
    expect(pane.writes.filter((w) => w.startsWith('paste:'))).toEqual([
      expect.stringContaining('first'),
    ]);
    expect(pool.getPoolDetails()[0].holdReason).toBe('unsent_text');
  });
});
