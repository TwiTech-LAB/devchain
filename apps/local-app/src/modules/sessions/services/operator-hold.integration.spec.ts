import { randomUUID } from 'node:crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { TestingModule } from '@nestjs/testing';
import { SESSION_TURN_HOOK_SIGNAL } from '../../events/signals/session-turn-signals';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import { QuestionDeliveryService } from '../../questions/question-delivery.service';
import { QuestionsService } from '../../questions/questions.service';
import { HumanPromptInputService } from '../../terminal/services/human-prompt-input.service';
import { HumanPromptStateService } from '../../terminal/services/human-prompt-state.service';
import { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import { TerminalSessionRegistry } from '../../terminal/services/terminal-session/terminal-session-registry';
import {
  compileHoldModule,
  FakePane,
  makeSession,
  PROJECT,
  SECOND,
  type ScreenName,
} from './__test-utils__/prompt-hold-harness';
import { FAILURE_NOTICE_SOURCE, type EnqueueOptions } from './message-pool.types';
import { SessionsMessagePoolService } from './sessions-message-pool.service';

/**
 * Layer: backend integration. The queue, the questions, the prompt state and the terminal service
 * are real, because each of them alone could still let a message through. Only tmux is a fake.
 */
describe('automatic messages after a key of the operator', () => {
  const target = { name: 'pane-1' };
  let module: TestingModule;
  let pane: FakePane;
  let pool: SessionsMessagePoolService;
  let io: TerminalIOService;
  let prompts: HumanPromptStateService;
  let prompt: HumanPromptInputService;
  let registry: TerminalSessionRegistry;
  let journal: ProjectChangeJournal;
  let questions: QuestionsService;
  let events: EventEmitter2;
  let session: ReturnType<typeof makeSession>;
  let marker: string | undefined;
  let poolDelayMs: number;
  let generation: string;

  beforeEach(async () => {
    jest.useFakeTimers();
    pane = new FakePane();
    session = makeSession();
    marker = '❯';
    poolDelayMs = SECOND;
    module = await compileHoldModule({
      pane,
      getSession: () => session,
      getMarker: () => marker,
      getPoolDelayMs: () => poolDelayMs,
    });
    await module.init();
    pool = module.get(SessionsMessagePoolService);
    io = module.get(TerminalIOService);
    prompts = module.get(HumanPromptStateService);
    prompt = module.get(HumanPromptInputService);
    registry = module.get(TerminalSessionRegistry);
    journal = module.get(ProjectChangeJournal);
    questions = module.get(QuestionsService);
    events = module.get(EventEmitter2);
    registry.create(session.id, session.tmuxSessionId);
    ({ generation } = journal.readAfter(PROJECT, null, 0));
  });

  afterEach(async () => {
    const closed = module.close();
    await jest.advanceTimersByTimeAsync(6 * SECOND);
    await closed;
    jest.useRealTimers();
  });

  const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);
  const send = (text: string, options: EnqueueOptions = {}) =>
    pool.enqueue('agent-1', text, { source: 'peer', deferWhileHumanTyping: true, ...options });
  const automaticWrites = () => pane.writes.filter((write) => !write.startsWith('key:'));
  const pastes = () => pane.writes.filter((write) => write.startsWith('paste:'));
  const statuses = () => pool.getMessageLog().map(({ status }) => status);
  const heldEntries = () =>
    journal.readAfter(PROJECT, generation, 0).entries.filter(({ code }) => code === 'held');

  /** Sends one guarded key as the operator does. Returns when the key was sent. */
  async function key(name = 'Down') {
    const terminal = registry.get(session.id)!;
    const { screenToken } = (await io.readTokenScreen(terminal))!;
    const pending = io.sendGuardedKey(terminal, { key: name, screenToken });
    await pass(0);
    return pending;
  }
  async function keyAndSettle(name?: string) {
    const pending = key(name);
    await pass(0);
    void pending;
  }

  it('sends a message once at the deadline when the prompt is clear', async () => {
    await keyAndSettle();
    await expect(send('hello')).resolves.toMatchObject({ status: 'queued' });
    await pass(29 * SECOND);
    expect(automaticWrites()).toEqual([]);
    expect(pool.getPoolDetails()).toEqual([
      expect.objectContaining({ holdReason: 'operator_input', humanHeldMessageCount: 1 }),
    ]);
    expect(pool.getPoolDetails()[0].forceEligibleAt).toBeUndefined();

    await pass(4 * SECOND);
    expect(automaticWrites()).toEqual([expect.stringContaining('hello'), 'keys:Enter']);
    expect(statuses()).toEqual(['delivered']);
    await pass(600 * SECOND);
    expect(pastes()).toHaveLength(1);
    expect(heldEntries()).toEqual([]);
  });

  it.each<ScreenName>(['digit', 'text', 'model-menu'])(
    'writes nothing while the prompt shows: %s',
    async (screen) => {
      await keyAndSettle();
      pane.screen = screen;
      await send('first');
      await pass(5 * SECOND);
      await send('second');
      for (const seconds of [30, 30, 600]) {
        await pass(seconds * SECOND);
        expect(automaticWrites()).toEqual([]);
        expect(statuses()).toEqual(['queued', 'queued']);
        expect(pool.getPoolDetails()[0].holdReason).toBe('operator_input');
        expect(heldEntries()).toEqual([
          expect.objectContaining({ kind: 'message', ref: 'agent-1', counters: { waiting: 2 } }),
        ]);
      }

      await keyAndSettle('Up');
      await pass(90 * SECOND);
      expect(automaticWrites()).toEqual([]);
      expect(heldEntries()).toHaveLength(1);

      pane.screen = 'empty';
      await pass(35 * SECOND);
      expect(pastes()).toHaveLength(1);
      expect(pastes()[0].indexOf('first')).toBeLessThan(pastes()[0].indexOf('second'));
      expect(statuses()).toEqual(['delivered', 'delivered']);
      expect(heldEntries()).toHaveLength(1);
    },
  );

  it.each<[string, () => unknown, number]>([
    [
      'a turn starts',
      () =>
        events.emitAsync('session.activity.changed', {
          sessionId: session.id,
          state: 'busy',
          lastActivityAt: null,
          busySince: null,
        }),
      1,
    ],
    ['a person presses Enter', () => io.sendControl(target, ['Enter']), 3],
  ])('checks the prompt again when %s', async (_name, happen, seconds) => {
    await keyAndSettle();
    pane.screen = 'digit';
    await send('hello');
    await pass(32 * SECOND);
    expect(pastes()).toEqual([]);
    pane.screen = 'empty';
    await happen();
    await pass(seconds * SECOND);
    expect(pastes()).toHaveLength(1);
  });

  it('lets the draft of a person come first, and then still checks the prompt', async () => {
    await keyAndSettle();
    await send('hello');
    const terminal = registry.get(session.id)!;
    await prompt.run(terminal, { kind: 'text' }, async () => undefined);
    await pass(120 * SECOND);
    expect(pool.getPoolDetails()[0].holdReason).toBe('human_draft');
    expect(heldEntries()).toEqual([]);

    pane.screen = 'digit';
    const expectedGeneration = prompt.observe(target.name);
    await prompt.run(
      terminal,
      { kind: 'control', tmuxKey: 'Enter', expectedGeneration },
      async () => undefined,
    );
    await pass(10 * SECOND);
    expect(pool.getPoolDetails()[0].holdReason).toBe('operator_input');
    expect(automaticWrites()).toEqual([]);
    pane.screen = 'empty';
    await pass(35 * SECOND);
    expect(pastes()).toHaveLength(1);
  });

  it('writes no unprotected message into the draft of a person after the deadline', async () => {
    await keyAndSettle();
    await send('protected');
    await prompt.run(registry.get(session.id)!, { kind: 'text' }, async () => undefined);
    await pass(40 * SECOND);
    await send('unprotected', { deferWhileHumanTyping: false });
    await pass(60 * SECOND);
    expect(automaticWrites()).toEqual([]);
    expect(statuses()).toEqual(['queued', 'queued']);
    expect(heldEntries()).toEqual([]);
  });

  it('checks the prompt again directly before the first write', async () => {
    await keyAndSettle();
    await send('hello');
    await pass(20 * SECOND);
    const run = pane.run.bind(pane);
    jest.spyOn(pane, 'run').mockImplementation((options) => {
      if (options.argv[1] === 'load-buffer') pane.screen = 'digit';
      return run(options);
    });
    await pass(60 * SECOND);
    expect(automaticWrites()).toEqual([]);
    expect(statuses()).toEqual(['queued']);
  });

  it('keeps the failure notice of a peer message in the queue and sends it once', async () => {
    await keyAndSettle();
    await pool.enqueue('agent-gone', 'peer text', { source: 'peer', senderAgentId: 'agent-1' });
    await pass(3 * SECOND);
    expect(pool.getPoolDetails()).toEqual([
      expect.objectContaining({
        agentId: 'agent-1',
        messages: [
          expect.objectContaining({
            source: FAILURE_NOTICE_SOURCE,
            preview: expect.stringContaining('[Delivery Failed]'),
          }),
        ],
      }),
    ]);
    expect(automaticWrites()).toEqual([]);
    await pass(60 * SECOND);
    expect(automaticWrites()).toEqual([expect.stringContaining('agent-gone'), 'keys:Enter']);
  });

  async function answer() {
    const caller = {
      projectId: PROJECT,
      trackId: null,
      agentId: session.agentId,
      sessionId: session.id,
      startedAt: session.startedAt,
    };
    const question = await questions.ask(caller, { requestKey: 'one', text: 'Which one?' });
    const { requestId, runId, revision } = question;
    const pending = questions.act(PROJECT, requestId, 'User', {
      action: 'answer',
      text: 'This one',
      sessionId: session.id,
      runId,
      revision,
      actionKey: randomUUID(),
    });
    await pass(0);
    return { requestId, answered: await pending };
  }

  describe('the notice about an answered question', () => {
    const noticeOf = async (requestId: string) =>
      (await questions.get(PROJECT, requestId, 'User')).notice;

    it('waits through several keys, answers the caller at once and goes out once', async () => {
      await keyAndSettle();
      const { requestId, answered } = await answer();
      expect(answered).toMatchObject({ state: 'answered', notice: 'sending' });
      await pass(20 * SECOND);
      await keyAndSettle('Up');
      await pass(20 * SECOND);
      await keyAndSettle('Down');
      pane.screen = 'digit';
      await pass(120 * SECOND);
      expect(automaticWrites()).toEqual([]);
      expect(heldEntries()).toEqual([expect.objectContaining({ counters: { waiting: 1 } })]);
      const pools = pool.getPoolDetails();
      expect(pools).toMatchObject([{ messageCount: 1, humanHeldMessageCount: 1, messages: [] }]);
      expect(JSON.stringify(pools)).not.toContain(requestId);
      expect(pool.getMessageLog()).toEqual([]);

      pane.screen = 'empty';
      await pass(40 * SECOND);
      await expect(noticeOf(requestId)).resolves.toBe('sent');
      expect(automaticWrites()).toEqual([expect.stringContaining(requestId), 'keys:Enter']);
    });

    it('is not sent earlier after a key of the phone', async () => {
      await keyAndSettle();
      const { requestId } = await answer();
      await pass(SECOND);
      registry.get(session.id)!.signalInput();
      await io.sendControl(target, ['Down']);
      await pass(27 * SECOND);
      expect(pastes()).toEqual([]);
      await pass(6 * SECOND);
      await expect(noticeOf(requestId)).resolves.toBe('sent');
      expect(pastes()).toHaveLength(1);
    });

    it('ends with its session, and the next session does not get it', async () => {
      await keyAndSettle();
      await answer();
      registry.dispose(session.id);
      session = makeSession();
      registry.create(session.id, session.tmuxSessionId);
      await pass(120 * SECOND);
      expect(automaticWrites()).toEqual([]);
      expect(journal.readAfter(PROJECT, generation, 0).entries).toContainEqual(
        expect.objectContaining({ kind: 'question', code: 'delivery', reason: 'failed' }),
      );
    });
  });

  it.each<[string, (argv: readonly string[]) => boolean]>([
    ['the foreground program', (argv) => argv[0] === 'ps'],
    ['the screen', (argv) => argv.includes('capture-pane') && argv[1] === 'display-message'],
    ['the buffer', (argv) => argv[1] === 'load-buffer'],
  ])('keeps a message when %s cannot be read at the deadline', async (_name, matches) => {
    await keyAndSettle();
    await send('hello');
    await pass(20 * SECOND);
    pane.failing = { matches, times: 1 };
    await pass(15 * SECOND);
    expect(pane.failing.times).toBe(0);
    expect(pastes()).toEqual([]);
    expect(statuses()).toEqual(['queued']);
    await pass(35 * SECOND);
    expect(pastes()).toHaveLength(1);
    expect(statuses()).toEqual(['delivered']);
  });

  it('never writes again after a failure behind a possible write', async () => {
    await keyAndSettle();
    await send('hello');
    pane.failing = { matches: (argv) => argv[1] === 'paste-buffer', times: 1 };
    await pass(600 * SECOND);
    expect(pane.failing.times).toBe(0);
    expect(automaticWrites()).toEqual([]);
    expect(statuses()).toEqual(['failed']);
  });

  it('uses the time that is left for a message that arrives late', async () => {
    await keyAndSettle();
    await pass(29 * SECOND);
    await send('late');
    await pass(500);
    expect(pastes()).toEqual([]);
    await pass(3 * SECOND);
    expect(pastes()).toHaveLength(1);
  });

  it('is not shortened by a key of the phone', async () => {
    await keyAndSettle();
    await send('hello');
    await pass(SECOND);
    registry.get(session.id)!.signalInput();
    await io.sendControl(target, ['Enter']);
    await pass(27 * SECOND);
    expect(pastes()).toEqual([]);
    await pass(6 * SECOND);
    expect(pastes()).toHaveLength(1);
  });

  it('waits only the normal quiet time after a guarded Enter', async () => {
    await keyAndSettle();
    await send('hello');
    await pass(5 * SECOND);
    await keyAndSettle('Enter');
    await pass(1500);
    expect(pastes()).toEqual([]);
    await pass(2 * SECOND);
    expect(pastes()).toHaveLength(1);
  });

  it('keeps the deadline after a key that tmux refused', async () => {
    await keyAndSettle();
    await send('hello');
    await pass(20 * SECOND);
    pane.refuseKeys = true;
    await expect(key('Enter')).resolves.toMatchObject({ outcome: 'refused' });
    await pass(8 * SECOND);
    expect(pastes()).toEqual([]);
    await pass(5 * SECOND);
    expect(pastes()).toHaveLength(1);
  });

  describe('a guarded command', () => {
    const compact = async () => {
      const pending = pool.enqueue('agent-1', '/compact', {
        source: 'team',
        commandGuard: { sessionId: session.id },
      });
      await pass(3 * SECOND);
      return pending;
    };

    it('is refused during the hold, and runs after it without another message', async () => {
      await keyAndSettle();
      await expect(compact()).resolves.toMatchObject({ status: 'failed', error: 'HUMAN_TYPING' });
      await pass(30 * SECOND);
      await expect(compact()).resolves.toMatchObject({ status: 'delivered' });
      expect(automaticWrites()).toEqual([expect.stringContaining('/compact'), 'keys:Enter']);
    });

    it('is refused while the prompt has text, without an entry in the change feed', async () => {
      await keyAndSettle();
      pane.screen = 'text';
      await pass(60 * SECOND);
      await expect(compact()).resolves.toMatchObject({ status: 'failed', error: 'HUMAN_TYPING' });
      expect(automaticWrites()).toEqual([]);
      expect(heldEntries()).toEqual([]);
    });
  });

  describe('a chat message', () => {
    const refused = { status: 'failed', error: 'PROMPT_NOT_CLEAR' };
    const chat = async (options: EnqueueOptions = {}) => {
      const pending = pool.enqueue('agent-1', 'from a person', {
        source: 'mobile',
        immediate: true,
        humanPromptSubmit: true,
        ...options,
      });
      await pass(SECOND);
      return pending;
    };

    it.each<ScreenName>(['digit', 'text', 'model-menu'])(
      'is refused while the prompt shows %s, and goes out once when it is clear',
      async (screen) => {
        await keyAndSettle();
        pane.screen = screen;
        const clientMessageId = randomUUID();
        const first = await chat({ clientMessageId });
        expect(first).toMatchObject(refused);
        const entry = pool.getMessageLog()[0];
        expect(entry).toMatchObject({ ...refused, failureCode: 'tmux_error' });
        expect(journal.readAfter(PROJECT, generation, 0).entries).toContainEqual(
          expect.objectContaining({ code: 'failed', details: { failure: 'prompt_not_clear' } }),
        );
        expect(automaticWrites()).toEqual([]);

        for (const now of [screen, 'empty'] as const) {
          pane.screen = now;
          const { screenReadings } = pane;
          const repeats = await Promise.all([chat({ clientMessageId }), chat({ clientMessageId })]);
          const repeat = { ...refused, duplicate: true, logEntryId: first.logEntryId };
          expect(repeats).toEqual([repeat, repeat]);
          expect(pane.screenReadings).toBe(screenReadings);
        }
        expect(automaticWrites()).toEqual([]);
        expect(statuses()).toEqual(['failed']);

        await expect(chat({ clientMessageId: randomUUID() })).resolves.toMatchObject({
          status: 'delivered',
        });
        expect(automaticWrites()).toEqual([expect.stringContaining('from a person'), 'keys:Enter']);
      },
    );

    it('goes out at once after a key when the prompt is clear', async () => {
      await keyAndSettle();
      await pass(SECOND);
      const { until } = prompts.getOperatorHold(target.name)!;
      await expect(chat()).resolves.toMatchObject({ status: 'delivered' });
      expect(automaticWrites()).toEqual([expect.stringContaining('from a person'), 'keys:Enter']);
      expect(prompts.getOperatorHold(target.name)).toMatchObject({ until });
    });

    it('answers a repeat after another failure with the status alone', async () => {
      await keyAndSettle();
      pane.failing = { matches: (argv) => argv[1] === 'load-buffer', times: 1 };
      const clientMessageId = randomUUID();
      const { logEntryId, ...first } = await chat({ clientMessageId });
      expect(first).toMatchObject({ status: 'failed', error: expect.any(String) });
      const repeat = { status: 'failed', duplicate: true, logEntryId };
      await expect(chat({ clientMessageId })).resolves.toEqual(repeat);
    });

    it.each<[string, () => void]>([
      ['the provider is another one', () => (marker = '❭')],
      ['the provider has no known prompt', () => (marker = undefined)],
      ['tmux shows its copy mode', () => (pane.copyMode = true)],
      [
        'the screen cannot be read',
        () => (pane.failing = { matches: (argv) => argv.includes('capture-pane'), times: 1 }),
      ],
    ])('goes out at once when %s', async (_name, prepare) => {
      await keyAndSettle();
      await pass(SECOND);
      pane.screen = 'digit';
      prepare();
      await expect(chat()).resolves.toMatchObject({ status: 'delivered' });
      expect(pastes()).toHaveLength(1);
      expect(pane.failing?.times ?? 0).toBe(0);
    });

    it('keeps the present rules for the draft of a person', async () => {
      await keyAndSettle();
      pane.screen = 'text';
      await prompt.run(registry.get(session.id)!, { kind: 'text' }, async () => undefined);
      await expect(chat()).resolves.toMatchObject({ status: 'delivered' });
      expect(pastes()).toHaveLength(1);
    });

    it('never joins what a key leaves at the same time', async () => {
      const terminal = registry.get(session.id)!;
      const { screenToken } = (await io.readTokenScreen(terminal))!;
      pane.screenAfterKey = 'digit';
      const pending = io.sendGuardedKey(terminal, { key: '1', screenToken });
      await expect(chat()).resolves.toMatchObject(refused);
      await expect(pending).resolves.toMatchObject({ outcome: 'written' });
      expect(pane.writes).toEqual(['key:1']);
    });

    it('goes out before a key that comes at the same time, and the key is refused', async () => {
      const terminal = registry.get(session.id)!;
      const { screenToken } = (await io.readTokenScreen(terminal))!;
      const run = pane.run.bind(pane);
      let pending: ReturnType<typeof io.sendGuardedKey> | undefined;
      jest.spyOn(pane, 'run').mockImplementation((options) => {
        if (options.argv[1] === 'load-buffer')
          pending = io.sendGuardedKey(terminal, { key: '1', screenToken });
        return run(options);
      });
      await expect(chat()).resolves.toMatchObject({ status: 'delivered' });
      await pass(SECOND);
      await expect(pending).resolves.toMatchObject({ outcome: 'refused' });
      expect(pane.writes).toEqual([expect.stringContaining('from a person'), 'keys:Enter']);
    });

    it.each([false, true])(
      'does not move a waiting automatic message when it is refused: %s',
      async (withChat) => {
        await keyAndSettle();
        await send('automatic');
        await pass(10 * SECOND);
        pane.screen = 'digit';
        if (withChat) await expect(chat()).resolves.toMatchObject(refused);
        else await pass(SECOND);
        pane.screen = 'empty';
        const before = prompts.getOperatorHold(target.name);
        expect(before).toMatchObject({ notClear: false, reported: false });
        await pass(18 * SECOND);
        expect(pastes()).toEqual([]);
        await pass(4 * SECOND);
        expect(pastes()).toEqual([expect.stringContaining('automatic')]);
      },
    );

    it('reads no screen without a key of the operator', async () => {
      pane.screen = 'digit';
      await expect(chat()).resolves.toMatchObject({ status: 'delivered' });
      expect(pane.screenReadings).toBe(0);
    });
  });

  it('leaves input of the page and native replies as they are', async () => {
    await keyAndSettle();
    await pass(SECOND);
    pane.screen = 'digit';
    const { screenReadings } = pane;
    const text = { bracketed: true, humanPrompt: true, requireForegroundProgram: false };
    const reply = { preKeys: ['Escape'], directReply: true };
    const sent = Promise.all([
      io.deliverImmediate(target, 'typed text', text),
      io.deliverImmediate(target, 'pasted text', { ...text, submitKeys: [] }),
      io.sendControl(target, ['Down']),
      io.deliver(target, 'native reply', { agentId: 'agent-1', ...reply }),
    ]);
    await pass(5 * SECOND);
    await sent;
    expect(automaticWrites()).toEqual([
      expect.stringContaining('typed text'),
      'keys:Enter',
      expect.stringContaining('pasted text'),
      'keys:Down',
      'keys:Escape',
      expect.stringContaining('native reply'),
      'keys:Enter',
    ]);
    expect(pane.screenReadings).toBe(screenReadings);
  });

  it('releases the messages when a person confirms it, and not before 30 seconds', async () => {
    await keyAndSettle();
    pane.screen = 'digit';
    await send('hello');
    await pass(28 * SECOND);
    await expect(pool.releaseHumanHeldMessages('agent-1', PROJECT)).resolves.toMatchObject({
      status: 'not_ready',
    });
    await pass(10 * SECOND);
    const [{ humanReleaseEligibleAt, activeSessionId, deferredMessageIds }] = pool.getPoolDetails();
    expect(humanReleaseEligibleAt).toBeLessThanOrEqual(Date.now());
    await expect(
      pool.forceDeferredDelivery('agent-1', PROJECT, activeSessionId!, deferredMessageIds!),
    ).resolves.toMatchObject({ status: 'conflict' });
    await expect(pool.releaseHumanHeldMessages('agent-1', PROJECT)).resolves.toEqual({
      status: 'released',
    });
    await pass(1500);
    expect(pastes()).toEqual([]);
    await pass(2 * SECOND);
    expect(pastes()).toHaveLength(1);
  });

  // OpenCode, Antigravity and Copilot: nobody can read the prompt, and no turn start is reported.
  describe('what waits outside the queue for a provider without a known prompt', () => {
    beforeEach(() => {
      marker = undefined;
    });
    const release = (projectId = PROJECT) => pool.releaseHumanHeldMessages('agent-1', projectId);

    const waiting: Array<[string, () => Promise<unknown>]> = [
      ['the notice about an answer', () => answer()],
      [
        'a question that is forwarded to the owner',
        () =>
          module.get(QuestionDeliveryService).send({
            projectId: PROJECT,
            agentId: 'agent-1',
            origin: registry.get(session.id)!,
            ownerForward: true,
            text: 'forwarded question',
            allowed: () => true,
          }),
      ],
      [
        'a start prompt',
        () =>
          io.deliverAfterHold(target, () =>
            io.deliver(target, 'start prompt', { agentId: 'agent-1' }),
          ),
      ],
    ];

    it.each(waiting)('counts %s, and a person can release it', async (_name, startWaiting) => {
      await keyAndSettle();
      await pass(3600 * SECOND);
      expect(pool.getPoolDetails()).toEqual([]);
      await expect(release()).resolves.toEqual({ status: 'not_found' });

      void startWaiting();
      await pass(60 * SECOND);
      expect(automaticWrites()).toEqual([]);
      expect(heldEntries()).toEqual([expect.objectContaining({ counters: { waiting: 1 } })]);
      const details = pool.getPoolDetails(PROJECT);
      expect(details).toEqual([
        {
          agentId: 'agent-1',
          agentName: 'agent-1',
          projectId: PROJECT,
          messageCount: 1,
          humanHeldMessageCount: 1,
          humanReleaseEligibleAt: expect.any(Number),
          holdReason: 'operator_input',
          waitingMs: 60 * SECOND,
          messages: [],
        },
      ]);
      expect(details[0].humanReleaseEligibleAt).toBeLessThanOrEqual(Date.now());
      expect(pool.getPoolDetails('project-2')).toEqual([]);

      await expect(release('project-2')).resolves.toEqual({ status: 'not_found' });
      await expect(release()).resolves.toEqual({ status: 'released' });
      await pass(5 * SECOND);
      expect(pastes()).toHaveLength(1);
      expect(pool.getPoolDetails()).toEqual([]);
    });

    it.each(waiting)('ends %s with its session', async (_name, startWaiting) => {
      await keyAndSettle();
      void startWaiting().catch(() => undefined);
      await pass(60 * SECOND);
      registry.dispose(session.id);
      session = makeSession();
      registry.create(session.id, session.tmuxSessionId);
      await pass(SECOND);
      expect(pool.getPoolDetails()).toEqual([]);
      await expect(release()).resolves.toEqual({ status: 'not_found' });
      await pass(120 * SECOND);
      expect(automaticWrites()).toEqual([]);
    });

    it.each(waiting)('never repeats %s after an unclear write', async (_name, startWaiting) => {
      await keyAndSettle();
      void startWaiting().catch(() => undefined);
      await pass(60 * SECOND);
      pane.failing = { matches: (argv) => argv.includes('paste-buffer'), times: 1 };
      await expect(release()).resolves.toEqual({ status: 'released' });
      await pass(3600 * SECOND);
      expect(pane.failing.times).toBe(0);
      expect(automaticWrites()).toEqual([]);
      expect(pool.getPoolDetails()).toEqual([]);
      await expect(release()).resolves.toEqual({ status: 'not_found' });
    });

    it('says that an answer notice is uncertain when its delivery is unclear', async () => {
      await keyAndSettle();
      const { requestId } = await answer();
      await pass(60 * SECOND);
      pane.failing = { matches: (argv) => argv.includes('paste-buffer'), times: 1 };
      await release();
      await pass(5 * SECOND);
      const { notice, state } = await questions.get(PROJECT, requestId, 'User');
      expect({ notice, state }).toEqual({ notice: 'uncertain', state: 'answered' });
    });

    it('releases a notice and a queued message together, and not before 30 seconds', async () => {
      await keyAndSettle();
      await answer();
      await send('hello');
      await pass(20 * SECOND);
      expect(pool.getPoolDetails()).toMatchObject([
        { messageCount: 2, humanHeldMessageCount: 2, messages: [{ preview: 'hello' }] },
      ]);
      await expect(release()).resolves.toMatchObject({ status: 'not_ready' });
      await pass(60 * SECOND);
      expect(pastes()).toEqual([]);
      await expect(release()).resolves.toEqual({ status: 'released' });
      await pass(10 * SECOND);
      expect(pastes()).toHaveLength(2);
      expect(pool.getPoolDetails()).toEqual([]);
    });
  });

  it('fails a waiting message when its session ends', async () => {
    await keyAndSettle();
    await send('hello', { senderAgentId: 'agent-2' });
    session.status = 'stopped';
    await events.emitAsync('session.stopped', { sessionId: session.id });
    registry.dispose(session.id);
    await pass(120 * SECOND);
    expect(statuses()).toEqual(['failed']);
    expect(automaticWrites()).toEqual([]);
    expect(journal.readAfter(PROJECT, generation, 0).entries).toContainEqual(
      expect.objectContaining({ kind: 'message', code: 'failed' }),
    );
  });

  it('waits for the start of a turn when nobody can read the prompt of the provider', async () => {
    marker = undefined;
    const keySentAt = Date.now();
    await keyAndSettle();
    await send('hello');
    await pass(60 * SECOND);
    // Only output: the menu that the key moved also causes it.
    await events.emitAsync('session.activity.changed', {
      sessionId: session.id,
      state: 'busy',
      lastActivityAt: null,
      busySince: null,
    });
    await pass(60 * SECOND);
    expect(pastes()).toEqual([]);
    expect(heldEntries()).toHaveLength(1);
    const turnStarted = (firedAtMs: number) =>
      events.emit(SESSION_TURN_HOOK_SIGNAL, {
        sessionId: session.id,
        providerName: 'devin',
        kind: 'prompt-submitted',
        firedAtMs,
      });
    turnStarted(keySentAt - 1);
    await pass(60 * SECOND);
    expect(pastes()).toEqual([]);
    turnStarted(Date.now());
    await pass(3 * SECOND);
    expect(pastes()).toHaveLength(1);
  });

  it.each<[string, EnqueueOptions]>([
    ['pooled', {}],
    ['immediate', { immediate: true }],
    ['idle', { deliveryMode: 'on_idle' }],
  ])('holds back an unprotected %s message too', async (_name, options) => {
    await keyAndSettle();
    const sent = send('hello', { deferWhileHumanTyping: false, ...options });
    await pass(28 * SECOND);
    await expect(sent).resolves.toMatchObject({ status: 'queued' });
    expect(pastes()).toEqual([]);
    await pass(5 * SECOND);
    expect(pastes()).toHaveLength(1);
    expect(statuses()).toEqual(['delivered']);
  });

  it('keeps the order with a message that the pool would send later', async () => {
    poolDelayMs = 10 * SECOND;
    await send('first');
    await keyAndSettle('Enter');
    await send('second');
    await pass(35 * SECOND);
    const text = pastes().join('');
    expect(text.indexOf('first')).toBeGreaterThan(-1);
    expect(text.indexOf('first')).toBeLessThan(text.indexOf('second'));
  });

  it('keeps the order with a pooled message while a notice goes out', async () => {
    poolDelayMs = 60 * SECOND;
    await send('older');
    await keyAndSettle();
    const attempt = () =>
      io.deliver(target, 'notice', { agentId: 'agent-1', inputPromptMarker: '❯' });
    void attempt().catch(() => io.deliverAfterHold(target, attempt));
    pane.onEnter = () => {
      pane.onEnter = undefined;
      void send('newer');
      void send('third', { immediate: true });
    };
    await pass(50 * SECOND);
    expect(
      pastes()
        .join('')
        .match(/notice|older|newer|third/g),
    ).toEqual(['notice', 'older', 'newer', 'third']);
  });

  it('holds only a message for an idle agent back while the agent works', async () => {
    session.activityState = 'busy';
    await keyAndSettle();
    await send('/compact', { deliveryMode: 'on_idle' });
    await send('hello');
    await pass(35 * SECOND);
    expect(pastes()).toEqual([expect.stringContaining('hello')]);
    expect(pastes()[0]).not.toContain('/compact');
    expect(pool.getPoolDetails()).toEqual([
      expect.objectContaining({ holdReason: 'awaiting_idle', messageCount: 1 }),
    ]);
  });

  it('repeats another automatic delivery until the prompt is clear', async () => {
    await keyAndSettle();
    pane.screen = 'digit';
    const options = { agentId: 'agent-1', inputPromptMarker: '❯' };
    const attempt = () => io.deliver(target, 'start prompt', options);
    await expect(attempt()).rejects.toThrow('Nothing was sent');
    const pending = io.deliverAfterHold(target, attempt);
    await pass(60 * SECOND);
    expect(heldEntries()).toEqual([expect.objectContaining({ counters: { waiting: 1 } })]);
    expect(automaticWrites()).toEqual([]);
    pane.screen = 'empty';
    await pass(35 * SECOND);
    await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(pastes()).toHaveLength(1);
  });

  it('reads no screen for a message without a guarded key, or after the hold ended', async () => {
    prompts.captureTerminalInput(target.name);
    await send('hello');
    await pass(10 * SECOND);
    expect(pastes()).toHaveLength(1);
    expect(pane.screenReadings).toBe(0);

    await keyAndSettle();
    await send('after the key');
    await pass(35 * SECOND);
    const { screenReadings } = pane;
    pane.screen = 'digit';
    await send('later');
    await pass(10 * SECOND);
    expect(pastes()).toHaveLength(3);
    expect(pane.screenReadings).toBe(screenReadings);
  });
});
