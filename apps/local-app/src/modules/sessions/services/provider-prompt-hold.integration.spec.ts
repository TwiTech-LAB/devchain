import { randomUUID } from 'node:crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { TestingModule } from '@nestjs/testing';
import { SESSION_TURN_HOOK_SIGNAL } from '../../events/signals/session-turn-signals';
import { QuestionAnswerService } from '../../hooks/services/question-answer.service';
import { PendingAskUserQuestionService } from '../../hooks/services/pending-ask-user-question.service';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import { QuestionsService } from '../../questions/questions.service';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { SessionRowStore } from '../../storage/sessions/session-row.store';
import {
  HumanPromptInputService,
  type PromptInput,
} from '../../terminal/services/human-prompt-input.service';
import { HumanPromptStateService } from '../../terminal/services/human-prompt-state.service';
import {
  ProviderPromptPort,
  type OpenQuestion,
  type ProviderPromptState,
} from '../../terminal/services/provider-prompt/provider-prompt.port';
import screens from '../../terminal/services/terminal-io/__fixtures__/prompt-screens.json';
import { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import type { SessionTarget } from '../../terminal/services/terminal-io/types';
import { TerminalSessionRegistry } from '../../terminal/services/terminal-session/terminal-session-registry';
import {
  compileHoldModule,
  FakePane,
  makeSession,
  PROJECT,
  SECOND,
} from './__test-utils__/prompt-hold-harness';
import { SessionsController } from '../controllers/sessions.controller';
import { MessageActivityStreamService } from './message-activity-stream.service';
import type { EnqueueOptions } from './message-pool.types';
import { SessionsMessagePoolService } from './sessions-message-pool.service';

jest.mock('../../../common/logging/logger', () => {
  // Modules create their logger at import time, before a top-level const exists.
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { ...jest.requireActual('../../../common/logging/logger'), createLogger: () => logger };
});
const mockLogger = jest
  .requireMock<{ createLogger: () => Record<string, jest.Mock> }>('../../../common/logging/logger')
  .createLogger();

const MINUTE = 60 * SECOND;
const WAITING: ProviderPromptState = { kind: 'waiting', prompt: 'permission prompt' };
const CLEAR: ProviderPromptState = { kind: 'clear', activity: 'idle' };
const BUSY: ProviderPromptState = { kind: 'clear', activity: 'busy' };
const UNKNOWN: ProviderPromptState = { kind: 'unknown' };
const QUESTION: ProviderPromptState = { kind: 'waiting', prompt: 'input needed' };

/** The provider answers with `state`. The questions are the ones of the real store. */
class FakePrompt extends ProviderPromptPort {
  state: ProviderPromptState = CLEAR;
  requests = 0;
  /** The number of the request at which a prompt is open. */
  opensAt?: number;
  /** The answer to a request that started before `state` changed. */
  answer?: ProviderPromptState;
  /** How long an answer takes. */
  delayMs = 0;
  questions!: PendingAskUserQuestionService;
  sessionId!: () => string;

  inputBox() {
    return { sessionId: this.sessionId(), marker: '❯' };
  }

  async read(): Promise<ProviderPromptState> {
    this.requests += 1;
    if (this.requests === this.opensAt) this.state = WAITING;
    if (this.delayMs) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    return this.answer ?? this.state;
  }

  findOpenQuestion(): OpenQuestion | undefined {
    const entry = this.questions.getOpenQuestion(this.sessionId());
    return entry && { ...entry, id: entry.toolUseId };
  }

  closeQuestion(_target: SessionTarget, { id }: OpenQuestion): void {
    this.questions.clearByToolUseId(this.sessionId(), id, 'not_open');
  }

  watchQuestionEnds(watcher: (tmuxSessionName: string) => void): void {
    queueMicrotask(() => this.questions.watchEnds(() => watcher('pane-1')));
  }
}

/**
 * Layer: backend integration. The queue, the questions, the prompt state and the terminal service
 * are real, because each of them alone could still let a message through or change the order. Only
 * tmux and the answer of the provider are fakes.
 */
describe('automatic messages while the provider waits for a person', () => {
  const target = { name: 'pane-1' };
  let module: TestingModule;
  let pane: FakePane;
  let provider: FakePrompt;
  let pool: SessionsMessagePoolService;
  let io: TerminalIOService;
  let registry: TerminalSessionRegistry;
  let journal: ProjectChangeJournal;
  let pending: PendingAskUserQuestionService;
  let questions: QuestionsService;
  let prompt: HumanPromptInputService;
  let prompts: HumanPromptStateService;
  let events: EventEmitter2;
  let session: ReturnType<typeof makeSession>;
  let poolDelayMs: number;
  let hasFollowNote: boolean;
  let generation: string;

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    pane = new FakePane();
    provider = new FakePrompt();
    session = makeSession();
    poolDelayMs = SECOND;
    hasFollowNote = false;
    module = await compileHoldModule({
      pane,
      getSession: () => session,
      getMarker: () => '❯',
      getPoolDelayMs: () => poolDelayMs,
      hasFollowNote: () => hasFollowNote,
      providers: [
        { provide: ProviderPromptPort, useValue: provider },
        {
          provide: SessionRowStore,
          useValue: {
            getSessionProjectScope: (sessionId: string) => ({
              sessionId,
              agentId: 'agent-1',
              projectId: PROJECT,
              trackId: null,
            }),
          },
        },
      ],
    });
    pending = module.get(PendingAskUserQuestionService);
    provider.questions = pending;
    provider.sessionId = () => session.id;
    await module.init();
    pool = module.get(SessionsMessagePoolService);
    io = module.get(TerminalIOService);
    registry = module.get(TerminalSessionRegistry);
    journal = module.get(ProjectChangeJournal);
    questions = module.get(QuestionsService);
    prompt = module.get(HumanPromptInputService);
    prompts = module.get(HumanPromptStateService);
    events = module.get(EventEmitter2);
    registry.create(session.id, session.tmuxSessionId);
    ({ generation } = journal.readAfter(PROJECT, null, 0));
  });

  afterEach(async () => {
    const closed = module.close();
    await jest.advanceTimersByTimeAsync(6 * SECOND);
    await closed;
    jest.useRealTimers();
    const logged = JSON.stringify(Object.values(mockLogger).flatMap((log) => log.mock.calls));
    expect(logged).not.toContain('text-of');
  });

  const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);
  const send = (name: string, options: EnqueueOptions = {}) =>
    pool.enqueue('agent-1', `text-of-${name}`, {
      source: 'peer',
      deferWhileHumanTyping: true,
      ...options,
    });
  const immediate = { immediate: true, deferWhileHumanTyping: false };
  const pastes = () => pane.writes.filter((write) => write.startsWith('paste:'));
  const sentNames = () =>
    [
      ...pastes()
        .join('')
        .matchAll(/text-of-([\w-]+)|\[(Question|Delivery Failed)/g),
    ].map(([, name, notice]) => name ?? notice);
  const statuses = () => pool.getMessageLog().map(({ status }) => status);
  const entries = () => journal.readAfter(PROJECT, generation, 0).entries;
  const heldEntries = () => entries().filter(({ code }) => code === 'held');
  const release = () => pool.releaseHumanHeldMessages('agent-1', PROJECT);

  const openQuestion = (toolUseId = 'question-1') =>
    pending.set({
      projectId: PROJECT,
      agentId: 'agent-1',
      sessionId: session.id,
      claudeSessionId: 'claude',
      toolUseId,
      questions: [],
    });
  const endQuestion = (toolUseId = 'question-1') =>
    pending.clearByToolUseId(session.id, toolUseId, 'answered');
  const openPermission = (subagentId: string | null = null, uncertain = false) => {
    const { requestId } = pending.requestPermission({
      sessionId: session.id,
      subagent: subagentId === null ? null : { id: subagentId, type: 'Explore' },
      tool: 'Bash',
    })!;
    expect(pending.openPermission(session.id, requestId, uncertain)).toBe(true);
  };

  async function answerQuestionOfAgent() {
    const caller = {
      projectId: PROJECT,
      trackId: null,
      agentId: session.agentId,
      sessionId: session.id,
      startedAt: session.startedAt,
    };
    const { requestId, runId, revision } = await questions.ask(caller, {
      requestKey: randomUUID(),
      text: 'Which one?',
    });
    const answered = questions.act(PROJECT, requestId, 'User', {
      action: 'answer',
      text: 'This one',
      sessionId: session.id,
      runId,
      revision,
      actionKey: randomUUID(),
    });
    await pass(0);
    return { requestId, answered: await answered };
  }

  const startPrompt = (keys?: { preKeys: string[]; preDelayMs: number }) => {
    const attempt = () =>
      io.deliver(target, 'text-of-start', { agentId: 'agent-1', inputPromptMarker: '❯', ...keys });
    return attempt().catch(() => io.deliverAfterHold(target, attempt));
  };

  const writers: Array<[string, string, () => unknown]> = [
    ['an agent message', 'peer', () => send('peer')],
    ['an immediate message', 'now', () => send('now', { immediate: true })],
    ['an unprotected immediate message', 'automation', () => send('automation', immediate)],
    [
      'an unprotected pooled message',
      'pooled',
      () => send('pooled', { deferWhileHumanTyping: false }),
    ],
    ['an idle message', 'idle', () => send('idle', { deliveryMode: 'on_idle' })],
    [
      'a failure notice',
      'Delivery Failed',
      () => pool.enqueue('agent-gone', 'lost', { source: 'peer', senderAgentId: 'agent-1' }),
    ],
    ['the notice about an answer', 'Question', () => answerQuestionOfAgent()],
    ['a start prompt', 'start', () => void startPrompt()],
  ];

  it.each(writers)('holds %s, shows it and sends it once', async (_name, name, write) => {
    provider.state = WAITING;
    void write();
    await pass(5 * MINUTE);
    expect(pane.writes).toEqual([]);
    expect(pool.getPoolDetails()).toEqual([
      expect.objectContaining({
        agentId: 'agent-1',
        messageCount: 1,
        humanHeldMessageCount: 1,
        holdReason: 'provider_prompt',
        humanReleaseEligibleAt: expect.any(Number),
      }),
    ]);
    expect(pool.getPoolDetails()[0].forceEligibleAt).toBeUndefined();
    expect(heldEntries()).toEqual([
      expect.objectContaining({
        kind: 'message',
        reason: 'provider_prompt',
        ref: 'agent-1',
        counters: { waiting: 1 },
      }),
    ]);

    provider.state = CLEAR;
    await pass(40 * SECOND);
    expect(sentNames()).toEqual([name]);
    expect(pool.getPoolDetails()).toEqual([]);
    await pass(10 * MINUTE);
    expect(pastes()).toHaveLength(1);
    expect(heldEntries()).toHaveLength(1);
  });

  it('sends all of them in the order in which they came', async () => {
    provider.state = WAITING;
    const order = writers.filter(([, name]) => name !== 'Delivery Failed');
    for (const [, , write] of order) {
      void write();
      await pass(2 * SECOND);
    }
    expect(pane.writes).toEqual([]);
    expect(pool.getPoolDetails()[0].messageCount).toBe(order.length);
    provider.state = CLEAR;
    await pass(2 * MINUTE);
    // A message for an idle agent holds no notice back.
    expect(sentNames().filter((name) => name !== 'idle')).toEqual(
      order.map(([, name]) => name).filter((name) => name !== 'idle'),
    );
    expect(sentNames()).toHaveLength(order.length);
  });

  it('lets no later message overtake the ones that wait', async () => {
    provider.state = WAITING;
    await send('first', { submitKeys: ['Enter'] });
    await pass(2 * SECOND);
    await send('second', { submitKeys: ['Tab'] });
    await pass(2 * SECOND);
    provider.state = CLEAR;
    // Different submit keys give each message its own paste, so the third one comes in between.
    const third = send('third', immediate);
    await pass(100);
    const fourth = send('fourth', immediate);
    await pass(20 * SECOND);
    await expect(Promise.all([third, fourth])).resolves.toMatchObject([
      { status: 'queued' },
      { status: 'queued' },
    ]);
    expect(sentNames()).toEqual(['first', 'second', 'third', 'fourth']);
  });

  it('keeps the order with a message that is still in the pool', async () => {
    poolDelayMs = 10 * SECOND;
    provider.state = WAITING;
    await send('pooled');
    await send('now', immediate);
    await pass(SECOND);
    expect(pool.getPoolDetails()[0].deferredMessageIds).toHaveLength(2);
    provider.state = CLEAR;
    await pass(40 * SECOND);
    expect(sentNames()).toEqual(['pooled', 'now']);
  });

  it('sends a direct failure notice after the messages that wait already', async () => {
    provider.state = WAITING;
    await send('first');
    await pass(2 * SECOND);
    provider.state = CLEAR;
    void pool.enqueue('agent-gone', 'lost', { source: 'peer', senderAgentId: 'agent-1' });
    await pass(40 * SECOND);
    expect(sentNames()).toEqual(['first', 'Delivery Failed']);
  });

  describe('when the state is unknown', () => {
    beforeEach(() => {
      provider.state = UNKNOWN;
    });

    it('writes at once, and asks once before the write', async () => {
      const sent = send('peer', immediate);
      await pass(SECOND);
      await expect(sent).resolves.toMatchObject({ status: 'delivered' });
      expect(pane.writes).toEqual([expect.stringContaining('text-of-peer'), 'keys:Enter']);
      expect(provider.requests).toBe(1);
      expect(heldEntries()).toEqual([]);
    });

    it('does not end a hold', async () => {
      provider.state = WAITING;
      await send('peer');
      await pass(5 * SECOND);
      provider.state = UNKNOWN;
      await pass(10 * MINUTE);
      expect(pane.writes).toEqual([]);
      provider.state = CLEAR;
      await pass(40 * SECOND);
      expect(sentNames()).toEqual(['peer']);
    });

    it.each([5 * SECOND, 40 * MINUTE])('holds for a known question after %i ms', async (ms) => {
      openQuestion();
      await pass(ms);
      await send('peer');
      await pass(5 * MINUTE);
      expect(pane.writes).toEqual([]);
      expect(pool.getPoolDetails()[0].holdReason).toBe('provider_prompt');
    });

    it.each<[string, () => unknown]>([
      ['its event', () => endQuestion()],
      ['the end of the turn', () => pending.endMainTurn(session.id, 'hook', Date.now())],
    ])('sends all messages in order when the question ends with %s', async (_name, end) => {
      openQuestion();
      await send('first');
      await pass(5 * SECOND);
      await send('second', immediate);
      await pass(5 * MINUTE);
      expect(pane.writes).toEqual([]);
      end();
      await pass(3 * SECOND);
      expect(sentNames()).toEqual(['first', 'second']);
      expect(statuses()).toEqual(['delivered', 'delivered']);
    });

    it('does not take the end of a question for the end of a reported prompt', async () => {
      openQuestion();
      provider.state = WAITING;
      await send('peer');
      await pass(5 * SECOND);
      provider.state = UNKNOWN;
      endQuestion();
      await pass(5 * MINUTE);
      expect(pane.writes).toEqual([]);
    });

    it('holds across a replacement, a stale result and delivery until the exact question ends', async () => {
      openQuestion();
      await send('peer');
      await pass(5 * SECOND);
      const entry = openQuestion('question-2')!;
      entry.questions = [
        {
          header: 'Part',
          question: 'Q?',
          multiSelect: false,
          options: [{ label: 'Yes', description: '' }],
        },
      ];
      const hooks = module.get(QuestionAnswerService);
      const hook = hooks.wait(
        {
          sessionId: session.id,
          claudeSessionId: 'claude',
          firedAtMs: Date.now(),
          toolName: 'AskUserQuestion',
          toolInput: { questions: entry.questions },
        },
        new AbortController().signal,
      );
      endQuestion();
      endQuestion();
      const delivered = hooks.answer(entry, { 'Q?': 'Yes' });
      expect(await hook).toEqual({ answers: { 'Q?': 'Yes' } });
      await pass(6 * SECOND);
      await expect(delivered).resolves.toEqual({ status: 'uncertain' });
      expect(pane.writes).toEqual([]);
      endQuestion('question-2');
      await pass(3 * SECOND);
      expect(sentNames()).toEqual(['peer']);
    });

    it('holds for the question that follows', async () => {
      openQuestion();
      await send('peer');
      await pass(5 * SECOND);
      openQuestion('question-2');
      await pass(5 * MINUTE);
      expect(pane.writes).toEqual([]);
      endQuestion('question-2');
      await pass(3 * SECOND);
      expect(sentNames()).toEqual(['peer']);
    });
  });

  describe('a known permission prompt', () => {
    it.each([
      [CLEAR, 2],
      [UNKNOWN, 2],
      [CLEAR, 0],
    ])('holds no message and no notice: %j, %i prompts', async (state, count) => {
      provider.state = state;
      if (count > 0) openPermission();
      if (count > 1) openPermission('sub');
      const answer = answerQuestionOfAgent();
      await pass(5 * SECOND);
      expect((await answer).answered).toMatchObject({ notice: 'sent' });
      await send('peer');
      await pass(5 * SECOND);
      expect(sentNames()).toEqual(['Question', 'peer']);
      expect(heldEntries()).toEqual([]);
      expect(pending.getOpenPermissions(session.id)).toHaveLength(count);
    });

    it.each<[string, number, () => unknown, () => unknown]>([
      ['no prompt is known', 0, () => undefined, () => undefined],
      ['the prompt is uncertain', 0, () => openPermission('sub', true), () => undefined],
      [
        'a sub-agent stopped',
        1,
        () => openPermission('sub'),
        () => pending.endSubagentPermission(session.id, 'sub'),
      ],
      [
        'the turn ended',
        1,
        () => openPermission(),
        () => pending.endMainTurn(session.id, 'hook', Date.now()),
      ],
      [
        'an older state closed it',
        1,
        () => openPermission(),
        () => pending.endPermissionsByState(session.id, performance.now()),
      ],
    ])('releases nothing when %s', async (_name, ended, open, end) => {
      provider.state = WAITING;
      open();
      await send('peer');
      await pass(5 * SECOND);
      provider.state = UNKNOWN;
      const known = pending.getOpenPermissions(session.id).length;
      end();
      expect(pending.getOpenPermissions(session.id)).toHaveLength(known - ended);
      await pass(5 * MINUTE);
      expect(pane.writes).toEqual([]);
      expect(pool.getPoolDetails()[0].holdReason).toBe('provider_prompt');
      provider.state = CLEAR;
      await pass(40 * SECOND);
      expect(sentNames()).toEqual(['peer']);
    });
  });

  // The hook of a question runs before its picker opens, and the provider is `busy` meanwhile.
  describe('a known question when the provider reports no prompt', () => {
    const isOpen = () => pending.hasPendingQuestion(session.id);
    const holdForQuestion = async (state: ProviderPromptState) => {
      provider.state = state;
      openQuestion();
      await send('first');
      await send('second', { immediate: true });
      await pass(10 * MINUTE);
      expect(pane.writes).toEqual([]);
      expect(isOpen()).toBe(true);
      expect(pool.getPoolDetails()).toEqual([
        expect.objectContaining({ holdReason: 'provider_prompt', humanHeldMessageCount: 2 }),
      ]);
    };

    it('holds while the provider is busy, until the late picker was answered', async () => {
      await holdForQuestion(BUSY);
      // Another prompt says nothing about the picker of this question.
      provider.state = WAITING;
      await pass(MINUTE);
      provider.state = BUSY;
      await pass(MINUTE);
      expect(isOpen()).toBe(true);
      provider.state = QUESTION;
      await pass(MINUTE);
      expect(pane.writes).toEqual([]);
      provider.state = BUSY;
      await pass(40 * SECOND);
      expect(sentNames()).toEqual(['first', 'second']);
      expect(isOpen()).toBe(false);
      expect(statuses()).toEqual(['delivered', 'delivered']);
    });

    it.each<[string, ProviderPromptState, () => unknown]>([
      ['the provider is idle', BUSY, () => (provider.state = CLEAR)],
      ['the turn ends', BUSY, () => pending.endMainTurn(session.id, 'hook', Date.now())],
      ['the turn ends', UNKNOWN, () => pending.endMainTurn(session.id, 'hook', Date.now())],
    ])('sends all messages in order when %s after %j', async (_name, state, end) => {
      await holdForQuestion(state);
      end();
      await pass(40 * SECOND);
      expect(sentNames()).toEqual(['first', 'second']);
      expect(isOpen()).toBe(false);
    });

    it('is closed by the first check when the provider is idle', async () => {
      openQuestion();
      void send('peer', immediate);
      await pass(SECOND);
      expect(sentNames()).toEqual(['peer']);
      expect(isOpen()).toBe(false);
    });

    it('stays open when it opened during the request', async () => {
      provider.delayMs = SECOND;
      const sent = send('peer', immediate);
      await pass(500);
      openQuestion();
      provider.state = BUSY;
      provider.answer = CLEAR;
      await pass(5 * SECOND);
      await expect(sent).resolves.toMatchObject({ status: 'queued' });
      expect(isOpen()).toBe(true);
      provider.answer = undefined;
      await pass(10 * MINUTE);
      expect(pane.writes).toEqual([]);
    });

    it('does not count a prompt from before the question', async () => {
      provider.state = WAITING;
      await send('peer');
      await pass(5 * SECOND);
      openQuestion();
      provider.state = BUSY;
      await pass(10 * MINUTE);
      expect(pane.writes).toEqual([]);
      expect(isOpen()).toBe(true);
    });

    it.each([
      [BUSY, 'released'],
      [UNKNOWN, 'prompt_open'],
    ])('decides on a release: %j', async (state, status) => {
      await holdForQuestion(state);
      await expect(release()).resolves.toEqual({ status });
      await pass(10 * SECOND);
      expect(sentNames()).toEqual(status === 'released' ? ['first', 'second'] : []);
    });
  });

  describe('a new check', () => {
    const turn = (kind: 'prompt-submitted' | 'stopped') => () =>
      events.emit(SESSION_TURN_HOOK_SIGNAL, {
        sessionId: session.id,
        providerName: 'claude',
        kind,
        firedAtMs: Date.now(),
      });
    const key = (keys: string[]) => async () => {
      registry.get(session.id)!.signalInput();
      await io.sendControl(target, keys);
    };

    it.each<[string, () => unknown]>([
      ['Escape of a person', key(['Escape'])],
      ['an arrow of a person', key(['Down'])],
      ['a hook at the start of a turn', turn('prompt-submitted')],
      ['a hook at the end of a turn', turn('stopped')],
      [
        'the change to idle',
        () =>
          events.emitAsync('session.activity.changed', {
            sessionId: session.id,
            state: 'idle',
            lastActivityAt: null,
            busySince: null,
          }),
      ],
    ])('follows %s', async (_name, happen) => {
      provider.state = WAITING;
      await send('peer');
      await pass(5 * SECOND);
      provider.state = CLEAR;
      await happen();
      await pass(3 * SECOND);
      expect(sentNames()).toEqual(['peer']);
    });

    it('follows no terminal output', async () => {
      provider.state = WAITING;
      await send('peer');
      await pass(2 * SECOND);
      const { requests } = provider;
      const terminal = registry.get(session.id)!;
      for (let i = 0; i < 20; i += 1) {
        terminal.pushFrame(`Working ${i}`);
        await pass(SECOND);
      }
      expect(provider.requests).toBe(requests);
    });

    it('is not made while nothing waits', async () => {
      provider.state = WAITING;
      await key(['1'])();
      turn('stopped')();
      openQuestion();
      endQuestion();
      await pass(10 * MINUTE);
      expect(provider.requests).toBe(0);
    });
  });

  // DevChain takes a digit for the start of a draft, and the digit never reaches the input box.
  describe('a digit of a person that answers the prompt', () => {
    const type = (text: string) =>
      prompt.run(registry.get(session.id)!, { kind: 'text', characterCount: text.length }, () =>
        io.sendLiteralText(target, text, registry.get(session.id)!.disposedSignal),
      );

    it.each([
      ['a message', () => send('waiting')],
      ['a start prompt', () => void startPrompt().catch(() => undefined)],
      ['the notice about an answer', () => answerQuestionOfAgent()],
    ])('lets %s go out without a release', async (_name, write) => {
      provider.state = WAITING;
      void write();
      await pass(5 * SECOND);
      await type('1');
      provider.state = CLEAR;
      await pass(10 * SECOND);
      expect(pastes()).toHaveLength(1);
      expect(prompts.getState(target.name).phase).not.toBe('draft_active');
    });

    it('keeps the message back while the input box shows text', async () => {
      provider.state = WAITING;
      await send('peer');
      await pass(5 * SECOND);
      await type('1');
      await type('my own words');
      provider.state = CLEAR;
      pane.screen = 'text';
      await pass(10 * MINUTE);
      expect(pastes()).toEqual([]);
      expect(pool.getPoolDetails()[0].holdReason).toBe('human_draft');
    });

    describe('while nothing waits', () => {
      const phase = () => prompts.getState(target.name).phase;
      const answer = async (next: ProviderPromptState) => {
        await type('1');
        provider.state = next;
      };
      const turnEnds = () =>
        events.emit(SESSION_TURN_HOOK_SIGNAL, {
          sessionId: session.id,
          providerName: 'claude',
          kind: 'stopped',
          firedAtMs: Date.now(),
        });
      const expectDraft = async () => {
        await send('peer');
        await pass(MINUTE);
        expect(pastes()).toEqual([]);
        expect(phase()).toBe('draft_active');
        expect(pool.getPoolDetails()[0].holdReason).toBe('human_draft');
      };

      beforeEach(() => {
        poolDelayMs = 0;
        provider.state = WAITING;
      });

      it.each([CLEAR, BUSY])(
        'lets a message one minute later go out at once: %j',
        async (state) => {
          await answer(state);
          await pass(MINUTE);
          expect(provider.requests).toBe(1);
          void send('peer', { immediate: true });
          await pass(0.1 * SECOND);
          expect(sentNames()).toEqual(['peer']);
        },
      );

      it('lets a message go out 2 s after the last key', async () => {
        await answer(CLEAR);
        await pass(SECOND);
        await send('peer');
        turnEnds();
        await pass(0.9 * SECOND);
        expect(phase()).toBe('draft_active');
        await pass(0.3 * SECOND);
        expect(sentNames()).toEqual(['peer']);
      });

      it('ends the draft after the second of two prompts', async () => {
        await answer(WAITING);
        await pass(5 * SECOND);
        expect(phase()).toBe('draft_active');
        await answer(CLEAR);
        await pass(3 * SECOND);
        expect(phase()).toBe('inactive');
      });

      it.each<[string, () => unknown]>([
        ['the state', () => (provider.state = UNKNOWN)],
        ['the box', () => (pane.screen = 'model-menu')],
      ])('asks again after the next event when %s cannot be read', async (_name, hide) => {
        await answer(CLEAR);
        hide();
        await pass(10 * MINUTE);
        expect(phase()).toBe('draft_active');
        expect(provider.requests).toBe(1);
        provider.state = CLEAR;
        pane.screen = 'empty';
        turnEnds();
        await pass(SECOND);
        expect(phase()).toBe('inactive');
      });

      it('keeps the draft when the key of the person is not on the screen yet', async () => {
        provider.state = CLEAR;
        await type('1');
        turnEnds();
        await pass(SECOND);
        expect(phase()).toBe('draft_active');
        pane.screen = 'digit';
        await expectDraft();
      });

      it.each<[string, () => unknown]>([
        ['starts a text', () => (pane.screen = 'digit')],
        ['leaves the text that was there before', () => (pane.screen = 'text')],
        ['has an unknown effect', () => (provider.state = UNKNOWN)],
        ['did not close the prompt', () => (provider.state = WAITING)],
      ])('keeps the draft when the digit %s', async (_name, prepare) => {
        await answer(CLEAR);
        prepare();
        await expectDraft();
      });
    });
  });

  describe('an Enter of a person during their draft', () => {
    const phase = () => prompts.getState(target.name).phase;
    const run = (input: PromptInput, keys: string[]) =>
      prompt.run(registry.get(session.id)!, input, () => io.sendControl(target, keys));
    const type = (text: string) =>
      run({ kind: 'text', characterCount: text.length }, ['-l', '--', text]);
    const press = (tmuxKey: string) =>
      run({ kind: 'control', tmuxKey, expectedGeneration: prompt.observe(target.name) }, [tmuxKey]);
    const activity = (state: 'busy' | 'idle') => {
      session.activityState = state;
      events.emit('session.activity.changed', {
        sessionId: session.id,
        state,
        lastActivityAt: null,
        busySince: null,
      });
    };
    // Only the pane queue knows the order of the key, the last screen reading and the first write.
    describe('while the first draft of a terminal is open', () => {
      const secret = 'text-of-secret';
      const direct = [
        // The notice about an answer refuses by itself, and the user sends it again.
        ...writers.filter(([, name]) => name !== 'Question'),
        [
          'a start prompt with a leading Enter',
          'start',
          () => void startPrompt({ preKeys: ['Enter'], preDelayMs: 100 }),
        ],
      ] as const;

      it.each(direct)('holds %s and sends it once after the draft', async (_name, name, write) => {
        await type(secret);
        pane.boxText = secret;
        const before = pane.writes.length;
        void write();
        await pass(MINUTE);
        expect(pane.writes).toHaveLength(before);
        expect(phase()).toBe('draft_active');
        await press('Enter');
        pane.boxText = undefined;
        await pass(MINUTE);
        expect(sentNames()).toEqual([name]);
        expect(pool.getPoolDetails()).toEqual([]);
      });

      it.each(direct)('sends %s after a release', async (_name, name, write) => {
        await type(secret);
        pane.boxText = secret;
        void write();
        await pass(MINUTE);
        expect(await release()).toEqual({ status: 'released' });
        await pass(5 * SECOND);
        expect(sentNames()).toEqual([name]);
      });

      it('does not keep a start prompt back for a digit that answered a prompt', async () => {
        await type('1');
        void startPrompt({ preKeys: ['Enter'], preDelayMs: 100 });
        await pass(5 * SECOND);
        expect(sentNames()).toEqual(['start']);
      });
    });

    describe('after a draft ended by a key', () => {
      const secret = 'text-of-secret';
      async function leaveDraft() {
        await type(secret);
        await press('Enter');
        pane.boxText = secret;
        await pass(3000);
      }

      it.each([
        ...writers,
        [
          'a start prompt with a leading Enter',
          'start',
          () => void startPrompt({ preKeys: ['Enter'], preDelayMs: 100 }),
        ] as const,
      ])(
        'holds %s without disclosing the text and sends it once after clearing',
        async (_name, name, write) => {
          const emit = jest.spyOn(events, 'emit');
          const barrier = jest.spyOn(events, 'emitAsync');
          await leaveDraft();
          const before = pane.writes.length;
          void write();
          await pass(5000);
          expect(pane.writes).toHaveLength(before);
          expect(pool.getPoolDetails()[0]).toMatchObject({ holdReason: 'unsent_text' });
          expect(heldEntries()).toEqual([expect.objectContaining({ reason: 'unsent_text' })]);
          expect(
            JSON.stringify([
              pool.getPoolDetails(),
              SessionsController.prototype.getPools.call({ messagePoolService: pool }),
              jest.mocked(module.get(MessageActivityStreamService).broadcastPoolsUpdated).mock
                .calls,
              entries(),
              pool.getMessageLog(),
              emit.mock.calls,
              barrier.mock.calls,
            ]),
          ).not.toContain(secret);
          pane.boxText = undefined;
          await press('Enter');
          await pass(1900);
          expect(pastes()).toEqual([]);
          await pass(MINUTE);
          expect(sentNames()).toEqual([name]);
          expect(pool.getPoolDetails()).toEqual([]);
        },
      );

      it.each([
        'unknown layout',
        'no screen',
        'failure',
        'pane',
        'pid',
        'session',
        'input',
        'generation',
      ])('rejects a stale or unreadable proof: %s', async (problem) => {
        await leaveDraft();
        pane.boxText = undefined;
        const execute = pane.run.bind(pane);
        const spy = jest.spyOn(pane, 'run').mockImplementation(async (options) => {
          const result = await execute(options);
          if (!options.argv.includes('capture-pane') || options.argv[1] !== 'display-message')
            return result;
          switch (problem) {
            case 'unknown layout':
              return { ...result, stdout: result.stdout.replace('❯', '?') };
            case 'no screen':
              return { ...result, stdout: '' };
            case 'failure':
              throw new Error(secret);
            case 'pane':
              return { ...result, stdout: result.stdout.replace('%42', '%43') };
            case 'pid':
              return { ...result, stdout: result.stdout.replace('%42 1234', '%42 9876') };
            case 'session':
              provider.sessionId = () => 'restored';
              break;
            case 'input':
              registry.get(session.id)!.signalInput();
              break;
            case 'generation':
              prompts.recordPromptText(target.name, 1);
              break;
          }
          return result;
        });
        await send('peer');
        await pass(5000);
        expect(pastes()).toEqual([]);
        expect(pool.getPoolDetails()[0]).toMatchObject({ holdReason: 'unsent_text' });
        spy.mockRestore();
        provider.sessionId = () => session.id;
        await press('Enter');
        await pass(5000);
        expect(sentNames()).toEqual(['peer']);
      });

      it('discards a late empty reading when the same session and tmux name are restored', async () => {
        await leaveDraft();
        pane.boxText = undefined;
        const execute = pane.run.bind(pane);
        const spy = jest.spyOn(pane, 'run').mockImplementation(async (options) => {
          const result = await execute(options);
          if (options.argv.includes('capture-pane') && options.argv[1] === 'display-message') {
            spy.mockRestore();
            registry.dispose(session.id);
            registry.create(session.id, target.name);
            const draft = prompts.recordPromptText(target.name, 1);
            prompts.transitionToAwaiting(target.name, draft.generation);
            pane.boxText = secret;
          }
          return result;
        });
        const old = io.deliver(target, 'text-of-old', { agentId: session.agentId });
        await expect(old).rejects.toThrow();
        await send('new');
        await pass(5000);
        expect(pastes()).toEqual([]);
        expect(pool.getPoolDetails()[0].holdReason).toBe('unsent_text');
        pane.boxText = undefined;
        await pass(31 * SECOND);
        expect(sentNames()).toEqual(['new']);
      });

      it('returns an answer notice to waiting when the person types during an empty reading', async () => {
        await leaveDraft();
        const answering = answerQuestionOfAgent();
        await pass(5000);
        expect(pool.getPoolDetails()[0].holdReason).toBe('unsent_text');
        pane.boxText = undefined;
        const execute = pane.run.bind(pane);
        const spy = jest.spyOn(pane, 'run').mockImplementation(async (options) => {
          const result = await execute(options);
          if (options.argv.includes('capture-pane') && options.argv[1] === 'display-message') {
            spy.mockRestore();
            registry.get(session.id)!.signalInput();
          }
          return result;
        });
        await press('Enter');
        await pass(5000);
        expect(pastes()).toEqual([]);
        expect(pool.getPoolDetails()[0].holdReason).toBe('unsent_text');
        await pass(MINUTE);
        await answering;
        expect(sentNames()).toEqual(['Question']);
      });

      it('checks after loading the buffer and after the provider, even if the box was empty at entry', async () => {
        await leaveDraft();
        pane.boxText = undefined;
        const execute = pane.run.bind(pane);
        jest.spyOn(pane, 'run').mockImplementation(async (options) => {
          if (options.argv[1] === 'load-buffer') pane.boxText = secret;
          return execute(options);
        });
        provider.state = WAITING;
        await send('peer');
        await pass(5000);
        expect(pane.screenReadings).toBe(0);
        expect(pool.getPoolDetails()[0].holdReason).toBe('provider_prompt');
        provider.state = CLEAR;
        pane.boxText = undefined;
        await pass(31000);
        expect(pane.screenReadings).toBe(1);
        expect(pastes()).toEqual([]);
        expect(pool.getPoolDetails()[0].holdReason).toBe('unsent_text');
      });

      it.each(['Enter', 'BSpace'].flatMap((key) => [CLEAR, BUSY].map((state) => ({ key, state }))))(
        'reads once after $key during $state.activity, even with a suggestion and a queued message',
        async ({ key, state }) => {
          provider.state = state;
          const empty = screens.find((s) => s.program === 'claude' && s.screen === 'empty')!;
          const rows = [...empty.rows];
          rows[empty.cursor.y] += '\x1b[2mTry this\x1b[0m';
          rows.push('Press up to edit queued messages');
          pane.recorded = { rows, cursor: empty.cursor };
          await type('z');
          await press(key);
          await pass(MINUTE);
          expect(pane.screenReadings).toBe(0);
          await send('first');
          await pass(3000);
          expect(sentNames()).toEqual(['first']);
          expect(pane.screenReadings).toBe(1);
          await send('second');
          await pass(3000);
          expect(sentNames()).toEqual(['first', 'second']);
          expect(pane.screenReadings).toBe(1);
        },
      );

      it('keeps the original hold through a turn end and failed checks while /compact alone waits for idle', async () => {
        await leaveDraft();
        void pool.enqueue('agent-1', '/compact', {
          source: 'peer',
          deliveryMode: 'on_idle',
          deferWhileHumanTyping: true,
        });
        await pass(5000);
        const [detail] = pool.getPoolDetails();
        expect(detail.holdReason).toBe('unsent_text');
        activity('busy');
        pane.failing = { matches: (argv) => argv.includes('capture-pane'), times: 2 };
        events.emit(SESSION_TURN_HOOK_SIGNAL, {
          sessionId: session.id,
          providerName: 'claude',
          kind: 'stopped',
          firedAtMs: Date.now(),
        });
        await pass(2 * MINUTE);
        expect(pool.getPoolDetails()[0]).toMatchObject({
          holdReason: 'unsent_text',
          humanReleaseEligibleAt: detail.humanReleaseEligibleAt,
        });
        expect(heldEntries()).toHaveLength(1);
        expect(pastes()).toEqual([]);
        pane.boxText = undefined;
        await pass(31 * SECOND);
        expect(pool.getPoolDetails()[0].holdReason).toBe('awaiting_idle');
        activity('idle');
        await pass(MINUTE);
        expect(pastes()).toEqual([expect.stringContaining('/compact')]);
      });

      it('does not waive the check on Send now', async () => {
        await leaveDraft();
        activity('busy');
        await send('peer', { deliveryMode: 'on_idle' });
        await pass(31000);
        const [{ activeSessionId, deferredMessageIds }] = pool.getPoolDetails();
        const forced = pool.forceDeferredDelivery(
          'agent-1',
          PROJECT,
          activeSessionId!,
          deferredMessageIds!,
        );
        await pass(5000);
        await expect(forced).resolves.toMatchObject({
          status: 'deferred',
          reason: 'Unsent text may still be in the input box',
        });
        expect(pastes()).toEqual([]);
        expect(pool.getPoolDetails()[0].holdReason).toBe('unsent_text');
      });

      it('protects a second draft started during Release, including a key that ends it', async () => {
        await leaveDraft();
        await send('peer');
        await pass(35000);
        provider.delayMs = 500;
        const pendingRelease = release();
        await pass(100);
        const typed = type('new');
        await pass(1000);
        await typed;
        // Typing is the reason, not an open prompt.
        expect(await pendingRelease).toMatchObject({ status: 'not_ready' });
        expect(phase()).toBe('draft_active');
        provider.delayMs = 0;
        await press('Enter');
        await pass(35000);
        expect(pastes()).toEqual([]);
        expect(await release()).toEqual({ status: 'released' });
        await pass(5000);
        expect(sentNames()).toEqual(['peer']);
      });

      it('keeps new input protected after a release and before the next write', async () => {
        await leaveDraft();
        await send('peer');
        await pass(35000);
        expect(await release()).toEqual({ status: 'released' });
        await type('new');
        await pass(5000);
        expect(phase()).toBe('draft_active');
        await press('Enter');
        await pass(5000);
        expect(pastes()).toEqual([]);
        expect(pool.getPoolDetails()[0].holdReason).toBe('unsent_text');
        pane.boxText = undefined;
        await pass(31 * SECOND);
        expect(sentNames()).toEqual(['peer']);
      });

      it('leaves personal typing, paste, form and chat available while an automatic delivery waits', async () => {
        await leaveDraft();
        await send('peer');
        await pass(5000);
        const reads = pane.screenReadings;
        await type('new');
        await run({ kind: 'paste' }, ['-l', '--', 'pasted']);
        await run({ kind: 'form-send', submitted: () => true }, ['Enter']);
        const chat = pool.enqueue('agent-1', 'text-of-chat', {
          source: 'mobile',
          immediate: true,
          humanPromptSubmit: true,
        });
        await pass(1000);
        await expect(chat).resolves.toMatchObject({ status: 'delivered' });
        expect(pane.screenReadings).toBe(reads);
        expect(sentNames()).toEqual(['chat']);
        await pass(5000);
        expect(pool.getPoolDetails()[0].holdReason).toBe('unsent_text');
      });
    });

    /** Each prompt is known to DevChain. The second function answers it. */
    const known: Array<[string, () => Promise<unknown>, () => unknown]> = [
      [
        'a reported permission prompt',
        async () => {
          provider.state = WAITING;
          await send('first');
          // A message behind a draft asks nothing. The refused chat reports the prompt.
          const chat = pool.enqueue('agent-1', 'text-of-chat', {
            source: 'mobile',
            immediate: true,
            humanPromptSubmit: true,
          });
          await pass(SECOND);
          await expect(chat).resolves.toMatchObject({ status: 'failed' });
        },
        () => (provider.state = BUSY),
      ],
      [
        'a question',
        async () => {
          provider.state = QUESTION;
          openQuestion();
        },
        () => {
          provider.state = BUSY;
          endQuestion();
        },
      ],
    ];

    describe.each(known)('that answers %s', (name, open, answer) => {
      const names = name === 'a question' ? ['first', 'second'] : ['second'];
      const sendRest = async () => {
        for (const rest of names) await send(rest);
      };

      it.each<[string, () => Promise<unknown>]>([
        ['sends it', () => press('Enter')],
        [
          'clears it',
          async () => {
            await press('Escape');
            await press('Escape');
          },
        ],
        [
          'releases the messages',
          async () => expect(await release()).toEqual({ status: 'released' }),
        ],
      ])('keeps their text until the person %s', async (_name, finish) => {
        await type('half');
        pane.boxText = 'half';
        await open();
        await press('Enter');
        answer();
        await sendRest();
        await pass(MINUTE);
        expect(pastes()).toEqual([]);
        expect(pool.getPoolDetails()[0]).toMatchObject({
          holdReason: 'human_draft',
          messageCount: 2,
          humanReleaseEligibleAt: expect.any(Number),
        });
        await finish();
        pane.boxText = undefined;
        await pass(5 * SECOND);
        expect(sentNames()).toEqual(['first', 'second']);
        expect(statuses().filter((status) => status === 'delivered')).toHaveLength(2);
      });

      it('ends the draft 2 s later when the box is empty', async () => {
        await type('half');
        await open();
        await press('Enter');
        answer();
        await pass(1.9 * SECOND);
        expect(phase()).toBe('draft_active');
        await pass(0.2 * SECOND);
        expect(phase()).toBe('inactive');
        await sendRest();
        await pass(3 * SECOND);
        expect(sentNames()).toEqual(['first', 'second']);
      });

      it('keeps the draft while the state is unknown', async () => {
        await type('half');
        await open();
        await press('Enter');
        answer();
        provider.state = UNKNOWN;
        await pass(MINUTE);
        expect(phase()).toBe('draft_active');
        expect(pastes()).toEqual([]);
      });
    });

    it('leaves no draft after the choices of a question', async () => {
      provider.state = QUESTION;
      openQuestion();
      for (const key of ['1', '3']) await type(key);
      await press('Enter');
      provider.state = BUSY;
      endQuestion();
      await pass(2.1 * SECOND);
      expect(phase()).toBe('inactive');
    });

    it.each([
      ['idle', CLEAR],
      ['busy', BUSY],
    ])('ends with a question whose end got lost: %s', async (_name, state) => {
      openQuestion();
      provider.state = state;
      await type('text');
      await press('Enter');
      await send('peer');
      await pass(5 * SECOND);
      expect(phase()).toBe(state === CLEAR ? 'inactive' : 'draft_active');
      provider.state = CLEAR;
      activity('idle');
      await pass(3 * SECOND);
      expect(phase()).toBe('inactive');
      expect(sentNames()).toEqual(['peer']);
      expect(pending.hasPendingQuestion(session.id)).toBe(false);
    });

    it('ends the draft at once without a known prompt, and asks and reads nothing', async () => {
      await type('text');
      await press('Enter');
      expect(phase()).toBe('awaiting_stable_idle');
      await pass(MINUTE);
      expect(provider.requests).toBe(0);
      expect(pane.screenReadings).toBe(0);
    });
  });

  describe('a prompt that opens in the middle of a delivery', () => {
    const PASTE = expect.stringMatching(/^paste:/);
    const loseText = () => (pane.showsPaste = false);
    const keepInBox = () => (pane.boxText = '[Pasted text #1 +2 lines]');
    const failFirstEnter = () =>
      (pane.failing = { matches: (argv) => argv[1] === 'send-keys', times: 1 });
    const type = (text: string) =>
      prompt.run(registry.get(session.id)!, { kind: 'text', characterCount: text.length }, () =>
        io.sendLiteralText(target, text, registry.get(session.id)!.disposedSignal),
      );
    const pressEscape = async () => {
      registry.get(session.id)!.signalInput();
      await io.sendControl(target, ['Escape']);
    };
    const pressEnter = async () => {
      registry.get(session.id)!.signalInput();
      await io.sendControl(target, ['Enter']);
    };
    const replyWithCard = () =>
      io.deliver(target, 'text-of-card', {
        agentId: 'agent-1',
        preKeys: ['Escape'],
        directReply: true,
        failureNotice: true,
        authorizeNonReplayableWrite: async () => undefined,
      });
    const chat = () =>
      pool.enqueue('agent-1', 'text-of-chat', {
        source: 'mobile',
        immediate: true,
        humanPromptSubmit: true,
      });
    const hasLeftText = () =>
      prompts.captureTerminalInput(target.name).pendingPaste() === 'stopped';
    /** Its text was pasted, and the prompt is open. */
    const stopAfterPaste = async () => {
      provider.opensAt = provider.requests + 2;
      await send('stopped');
      await pass(5 * SECOND);
      expect(statuses()).toEqual(['unconfirmed']);
      expect(pane.writes).toEqual([PASTE]);
    };

    it.each<[string, () => unknown, EnqueueOptions, number, unknown[]]>([
      ['the note', () => (hasFollowNote = true), {}, 2, [PASTE]],
      ['Enter after the note', () => (hasFollowNote = true), {}, 3, [PASTE, 'keys:-l -- FOLLOW']],
      ['Enter', () => undefined, {}, 2, [PASTE]],
      ['Enter after a failed Enter', failFirstEnter, {}, 3, [PASTE]],
      ['the repeated Enter', keepInBox, {}, 3, [PASTE, 'keys:Enter']],
      ['Escape before the second attempt', loseText, {}, 2, [PASTE]],
      ['the second paste', loseText, {}, 3, [PASTE, 'keys:Escape']],
      ['the last Enter', loseText, {}, 4, [PASTE, 'keys:Escape', PASTE]],
    ])('stops before %s', async (_name, prepare, options, opensAt, writes) => {
      prepare();
      provider.opensAt = opensAt;
      void send('peer', options);
      await pass(20 * SECOND);
      const written = () =>
        pane.writes.map((w) => (w.startsWith('keys:-l') ? 'keys:-l -- FOLLOW' : w));
      expect(written()).toEqual(writes);
      expect(statuses()).toEqual(['unconfirmed']);
      expect(provider.requests).toBe(opensAt);

      provider.state = CLEAR;
      await pass(10 * MINUTE);
      expect(written()).toEqual(writes);
      expect(entries().filter(({ code }) => code === 'unconfirmed')).toHaveLength(1);
      expect(heldEntries()).toEqual([]);
    });

    it.each<[string, EnqueueOptions]>([
      ['an immediate message', { immediate: true }],
      ['an unprotected immediate message', immediate],
    ])('reports %s as unconfirmed', async (_name, options) => {
      provider.opensAt = 2;
      const sent = send('peer', options);
      await pass(5 * SECOND);
      await expect(sent).resolves.toMatchObject({ status: 'unconfirmed' });
      expect(statuses()).toEqual(['unconfirmed']);
      expect(pane.writes).toEqual([PASTE]);
    });

    it('writes a failure notice once', async () => {
      provider.opensAt = 2;
      void pool.enqueue('agent-gone', 'lost', { source: 'peer', senderAgentId: 'agent-1' });
      await pass(5 * SECOND);
      provider.state = CLEAR;
      await pass(10 * MINUTE);
      expect(pane.writes).toEqual([PASTE]);
      expect(pool.getPoolDetails()).toEqual([]);
    });

    it('reports the notice about an answer as uncertain', async () => {
      provider.opensAt = 2;
      const { requestId } = await answerQuestionOfAgent();
      await pass(5 * SECOND);
      expect(entries()).toContainEqual(
        expect.objectContaining({ kind: 'question', ref: requestId, reason: 'uncertain' }),
      );
      provider.state = CLEAR;
      await pass(10 * MINUTE);
      expect(pane.writes).toEqual([PASTE]);
    });

    it('holds a start prompt after its first Enter, and then starts it again', async () => {
      provider.opensAt = 2;
      const sent = startPrompt({ preKeys: ['Enter'], preDelayMs: 100 });
      await pass(5 * MINUTE);
      expect(pane.writes).toEqual(['keys:Enter']);
      expect(pool.getPoolDetails()).toEqual([
        expect.objectContaining({ holdReason: 'provider_prompt', messageCount: 1 }),
      ]);
      provider.state = CLEAR;
      await pass(MINUTE);
      await expect(sent).resolves.toMatchObject({ confirmed: true });
      expect(pane.writes).toEqual(['keys:Enter', 'keys:Enter', PASTE, 'keys:Enter']);
      await pass(10 * MINUTE);
      expect(sentNames()).toEqual(['start']);
      expect(pool.getPoolDetails()).toEqual([]);
    });

    it('writes a start prompt once', async () => {
      provider.opensAt = 2;
      const sent = startPrompt();
      await pass(5 * SECOND);
      await expect(sent).resolves.toMatchObject({ confirmed: false });
      provider.state = CLEAR;
      await pass(10 * MINUTE);
      expect(pane.writes).toEqual([PASTE]);
    });

    it.each([UNKNOWN, BUSY])('stops for a question that a hook reports: %j', async (state) => {
      hasFollowNote = true;
      provider.state = state;
      const sent = send('peer', immediate);
      await pass(0);
      const writes = [PASTE, expect.stringMatching(/^keys:-l/)];
      expect(pane.writes).toEqual(writes);
      openQuestion();
      await pass(5 * SECOND);
      await expect(sent).resolves.toMatchObject({ status: 'unconfirmed' });
      expect(pane.writes).toEqual(writes);
    });

    it.each<[string, () => Promise<unknown>, object]>([
      ['a message', () => send('peer', { immediate: true }), { status: 'delivered' }],
      ['an unprotected message', () => send('peer', immediate), { status: 'delivered' }],
      ['a start prompt', startPrompt, { confirmed: true }],
    ])('changes no write and no receipt of %s without a prompt', async (_name, write, receipt) => {
      const sent = write();
      await pass(5 * SECOND);
      await expect(sent).resolves.toMatchObject(receipt);
      expect(pane.writes).toEqual([PASTE, 'keys:Enter']);
      expect(provider.requests).toBe(2);
    });

    it('asks no second time after an unknown state', async () => {
      hasFollowNote = true;
      provider.state = UNKNOWN;
      provider.delayMs = 2 * SECOND;
      const sent = send('peer', immediate);
      await pass(5 * SECOND);
      await expect(sent).resolves.toMatchObject({ status: 'delivered' });
      expect(pane.writes).toHaveLength(3);
      expect(provider.requests).toBe(1);
    });

    it.each<[string, () => Promise<unknown>]>([
      ['a digit', () => type('1')],
      ['Escape', pressEscape],
      ['Enter', pressEnter],
    ])('keeps later messages back after an answer with %s', async (_name, answer) => {
      await stopAfterPaste();
      await send('second');
      await pass(5 * SECOND);
      expect(pool.getPoolDetails()[0].holdReason).toBe('provider_prompt');

      void answer();
      await pass(SECOND);
      provider.state = CLEAR;
      pane.boxText = 'text-of-stopped';
      await send('third', immediate);
      await pass(5 * MINUTE);
      expect(sentNames()).toEqual(['stopped']);
      expect(pool.getPoolDetails()).toEqual([
        expect.objectContaining({
          holdReason: 'unsent_text',
          humanHeldMessageCount: 2,
          humanReleaseEligibleAt: expect.any(Number),
        }),
      ]);
      expect(heldEntries()).toEqual([
        expect.objectContaining({ reason: 'provider_prompt' }),
        expect.objectContaining({ reason: 'unsent_text' }),
      ]);

      pane.boxText = undefined;
      await pass(40 * SECOND);
      expect(sentNames()).toEqual(['stopped', 'second', 'third']);
      expect(statuses().sort()).toEqual(['delivered', 'delivered', 'unconfirmed']);
      await send('fourth');
      await pass(5 * SECOND);
      expect(sentNames()).toEqual(['stopped', 'second', 'third', 'fourth']);
    });

    it.each<[string, () => Promise<unknown>]>([
      ['a digit', () => type('1')],
      ['Escape', pressEscape],
    ])('sends the later messages after %s and a release', async (_name, answer) => {
      await stopAfterPaste();
      await send('second');
      await pass(5 * SECOND);
      await expect(release()).resolves.toMatchObject({ status: 'not_ready' });
      await answer();
      provider.state = CLEAR;
      pane.boxText = 'text-of-stopped';
      await pass(MINUTE);
      await expect(release()).resolves.toEqual({ status: 'released' });
      await pass(10 * SECOND);
      expect(sentNames()).toEqual(['stopped', 'second']);
      await send('third');
      await pass(10 * SECOND);
      expect(sentNames()).toEqual(['stopped', 'second', 'third']);
    });

    it.each<[string, () => unknown, () => unknown]>([
      ['a permission prompt', () => undefined, () => undefined],
      ['a question', () => openQuestion(), () => endQuestion()],
    ])('joins nothing after an Enter that answers %s', async (_name, open, end) => {
      await stopAfterPaste();
      open();
      pane.boxText = 'text-of-stopped';
      await send('second');
      await send('third', immediate);
      await pass(5 * SECOND);
      await pressEnter();
      end();
      provider.state = BUSY;
      await pass(5 * MINUTE);
      expect(sentNames()).toEqual(['stopped']);
      expect(pool.getPoolDetails()).toEqual([
        expect.objectContaining({ holdReason: 'unsent_text', humanHeldMessageCount: 2 }),
      ]);
      // The person sends the text.
      pane.boxText = undefined;
      await pressEnter();
      await pass(5 * SECOND);
      expect(sentNames()).toEqual(['stopped', 'second', 'third']);
    });

    describe('while nothing waits', () => {
      it.each<[string, () => unknown]>([
        ['an Enter of a person', pressEnter],
        ['Escape of a person', pressEscape],
        [
          'the end of the turn',
          () =>
            events.emit(SESSION_TURN_HOOK_SIGNAL, {
              sessionId: session.id,
              providerName: 'claude',
              kind: 'stopped',
              firedAtMs: Date.now(),
            }),
        ],
      ])('forgets the text after %s when the box is empty', async (_name, happen) => {
        await stopAfterPaste();
        provider.state = CLEAR;
        await happen();
        await pass(3 * SECOND);
        expect(hasLeftText()).toBe(false);
        const terminal = registry.get(session.id)!;
        const { screenToken } = (await io.readTokenScreen(terminal))!;
        const key = io.sendGuardedKey(terminal, { key: 'Down', screenToken });
        await pass(SECOND);
        await expect(key).resolves.toMatchObject({ outcome: 'written' });
        provider.state = QUESTION;
        const answer = replyWithCard();
        await pass(5 * SECOND);
        await expect(answer).resolves.toMatchObject({ confirmed: true });
      });

      it('reads the box once for each event, and not on its own', async () => {
        await stopAfterPaste();
        provider.state = CLEAR;
        pane.boxText = 'text-of-stopped';
        const { requests } = provider;
        await pass(10 * MINUTE);
        expect(provider.requests).toBe(requests);
        await pressEnter();
        await pass(10 * MINUTE);
        expect(provider.requests).toBe(requests + 1);
        expect(hasLeftText()).toBe(true);
        pane.boxText = undefined;
        await pressEscape();
        await pass(3 * SECOND);
        expect(hasLeftText()).toBe(false);
      });
    });

    describe('for a message of a person', () => {
      const formText = () =>
        io.deliverImmediate(target, 'text-of-form', {
          humanPrompt: true,
          refuseOpenPrompt: true,
          requireForegroundProgram: false,
        });
      const personal: Array<[string, () => Promise<unknown>, object]> = [
        ['a chat', chat, { status: 'unconfirmed' }],
        ['the text of the form', formText, { confirmed: false }],
      ];

      it.each(personal)('stops %s, and joins nothing to it', async (_name, write, result) => {
        provider.opensAt = 2;
        const written = write();
        await pass(SECOND);
        await expect(written).resolves.toMatchObject(result);
        expect(pane.writes).toEqual([PASTE]);
        expect(hasLeftText()).toBe(true);

        pane.boxText = 'text-of-person';
        provider.state = CLEAR;
        await send('peer');
        await pass(10 * MINUTE);
        expect(pastes()).toHaveLength(1);
        expect(pool.getPoolDetails()[0].holdReason).toBe('unsent_text');
        await pressEnter();
        pane.boxText = undefined;
        await pass(5 * SECOND);
        expect(sentNames().at(-1)).toBe('peer');
      });

      it.each(personal)('asks only once for %s when the state is unknown', async (_name, write) => {
        provider.state = UNKNOWN;
        provider.delayMs = 2 * SECOND;
        const written = write();
        await pass(3 * SECOND);
        await written;
        expect(pane.writes).toEqual([PASTE, 'keys:Enter']);
        expect(provider.requests).toBe(1);
      });

      it('asks only once for a form with images when the state is unknown', async () => {
        provider.state = UNKNOWN;
        await io.withComposer(target, async (composer) => {
          await composer.refuseOpenPrompt();
          await composer.refuseOpenPrompt();
        });
        expect(provider.requests).toBe(1);
      });
    });

    it('refuses the card while the text can be left, and writes nothing', async () => {
      await stopAfterPaste();
      provider.state = QUESTION;
      const answer = expect(replyWithCard()).rejects.toThrow('No input was sent');
      await pass(SECOND);
      await answer;
      expect(pane.writes).toEqual([PASTE]);
    });

    it.each<[string, () => Promise<unknown>]>([
      ['Escape', pressEscape],
      ['a digit', () => type('1')],
    ])('refuses a chat after %s while the text is visible', async (_name, answer) => {
      await stopAfterPaste();
      await answer();
      provider.state = CLEAR;
      pane.boxText = 'text-of-stopped';
      const refused = chat();
      await pass(SECOND);
      await expect(refused).resolves.toMatchObject({
        status: 'failed',
        error: 'PROMPT_HAS_UNSENT_TEXT',
      });
      expect(pastes()).toHaveLength(1);
      pane.boxText = undefined;
      const sent = chat();
      await pass(5 * SECOND);
      await expect(sent).resolves.toMatchObject({ status: 'delivered' });
      expect(sentNames()).toEqual(['stopped', 'chat']);
    });

    describe('and hides the input box directly after the Enter of DevChain', () => {
      const hideBox = (state: ProviderPromptState) => {
        pane.onEnter = () => {
          pane.onEnter = undefined;
          pane.screen = 'model-menu';
          provider.state = state;
        };
      };
      it.each([
        ['stayed in the box', 'text-of-first'],
        ['was sent', undefined],
      ])('reports the message as unconfirmed when the text %s', async (_name, boxText) => {
        hideBox(WAITING);
        await send('first');
        await pass(5 * SECOND);
        expect(statuses()).toEqual(['unconfirmed']);
        await send('second');
        await pass(5 * SECOND);
        expect(pane.writes).toEqual([PASTE, 'keys:Enter']);
        pane.screen = 'empty';
        pane.boxText = boxText;
        provider.state = CLEAR;
        await pass(5 * MINUTE);
        expect(sentNames()).toEqual(boxText ? ['first'] : ['first', 'second']);
        pane.boxText = undefined;
        await pass(40 * SECOND);
        expect(sentNames()).toEqual(['first', 'second']);
      });

      it.each([CLEAR, UNKNOWN])('reports it as delivered as before: %j', async (state) => {
        hideBox(state);
        await send('first');
        await pass(5 * SECOND);
        expect(statuses()).toEqual(['delivered']);
        expect(provider.requests).toBe(3);
      });
    });

    it('sends a message that comes when the input box is empty again', async () => {
      await stopAfterPaste();
      provider.state = CLEAR;
      await send('second');
      await pass(5 * SECOND);
      expect(sentNames()).toEqual(['stopped', 'second']);
      expect(heldEntries()).toEqual([]);
    });

    it.each<[string, () => unknown]>([
      ['a notice about an answer', () => answerQuestionOfAgent()],
      [
        'a failure notice',
        () => pool.enqueue('agent-gone', 'lost', { source: 'peer', senderAgentId: 'agent-1' }),
      ],
    ])('lets %s wait for the empty input box too', async (_name, write) => {
      await stopAfterPaste();
      provider.state = CLEAR;
      pane.boxText = 'text-of-stopped';
      void write();
      await pass(5 * MINUTE);
      expect(pastes()).toHaveLength(1);
      expect(pool.getPoolDetails()[0].holdReason).toBe('unsent_text');
      pane.boxText = undefined;
      await pass(40 * SECOND);
      expect(pastes()).toHaveLength(2);
    });

    it('waits when the terminal cannot be read, and fails when the program is closed', async () => {
      await stopAfterPaste();
      provider.state = CLEAR;
      pane.failing = { matches: (argv) => argv[0] === 'ps', times: 1 };
      await send('second', immediate);
      await pass(SECOND);
      expect(pool.getPoolDetails()[0].holdReason).toBe('unsent_text');
      pane.foregroundGroup = '1234';
      await pass(40 * SECOND);
      expect(statuses().sort()).toEqual(['failed', 'unconfirmed']);
    });

    it('also waits for the end of a hold of the operator', async () => {
      await stopAfterPaste();
      provider.state = CLEAR;
      const terminal = registry.get(session.id)!;
      const { lifetimeId } = terminal;
      prompts
        .captureTerminalInput(target.name)
        .recordGuardedKey({ lifetimeId, key: 'Down', at: performance.now() });
      await send('second');
      await pass(20 * SECOND);
      expect(pastes()).toHaveLength(1);
      await pass(MINUTE);
      expect(sentNames()).toEqual(['stopped', 'second']);
    });
  });

  it.each<[string, () => void, string]>([
    ['the program is closed', () => (pane.foregroundGroup = '1234'), 'original shell'],
    [
      'the terminal cannot be read',
      () => (pane.failing = { matches: (argv) => argv[0] === 'ps', times: 1 }),
      'Cannot verify',
    ],
    [
      'the message cannot be loaded',
      () => (pane.failing = { matches: (argv) => argv[1] === 'load-buffer', times: 1 }),
      'Failed to load',
    ],
  ])('fails as before when %s and nothing waits', async (_name, prepare, error) => {
    prepare();
    const sent = send('peer', immediate);
    await pass(SECOND);
    await expect(sent).resolves.toMatchObject({
      status: 'failed',
      error: expect.stringContaining(error),
    });
    expect(pane.writes).toEqual([]);
    expect(heldEntries()).toEqual([]);
  });

  it('keeps a waiting message when the terminal cannot be read once', async () => {
    provider.state = WAITING;
    await send('peer');
    await pass(5 * SECOND);
    pane.failing = { matches: (argv) => argv[0] === 'ps', times: 1 };
    await pass(40 * SECOND);
    expect(pane.failing.times).toBe(0);
    expect(statuses()).toEqual(['queued']);
  });

  it.each([
    [WAITING, 'queued'],
    [UNKNOWN, 'failed'],
    [CLEAR, 'failed'],
  ])('decides on an interrupted paste after the prompt: %j', async (state, status) => {
    prompts.captureTerminalInput(target.name).recordPaste('%42', 'interrupted');
    provider.state = state;
    const sent = send('peer', immediate);
    await pass(SECOND);
    await expect(sent).resolves.toMatchObject({ status });
    expect(pane.writes).toEqual([]);
  });

  it('sends nothing before the hold of the operator and the prompt both ended', async () => {
    const terminal = registry.get(session.id)!;
    const { screenToken } = (await io.readTokenScreen(terminal))!;
    void io.sendGuardedKey(terminal, { key: 'Down', screenToken });
    await pass(0);
    provider.state = WAITING;
    await send('peer');
    await pass(35 * SECOND);
    expect(pool.getPoolDetails()[0].holdReason).toBe('provider_prompt');
    pane.screen = 'digit';
    provider.state = CLEAR;
    await pass(2 * MINUTE);
    expect(pastes()).toEqual([]);
    pane.screen = 'empty';
    provider.state = WAITING;
    await pass(2 * MINUTE);
    expect(pastes()).toEqual([]);
    provider.state = CLEAR;
    await pass(40 * SECOND);
    expect(sentNames()).toEqual(['peer']);
  });

  describe('Release and Send now', () => {
    const questionFrom = (ms: number) => async () => {
      openQuestion();
      await pass(ms);
    };
    const nothing = async () => undefined;
    const rows: Array<[string, ProviderPromptState, () => Promise<unknown>, boolean]> = [
      ['the provider waits', WAITING, nothing, false],
      ['a question is known and the state is unknown', UNKNOWN, questionFrom(SECOND), false],
      ['a question is known and the provider is idle', CLEAR, questionFrom(SECOND), true],
      ['a question is known and the provider is busy', BUSY, questionFrom(SECOND), true],
      ['a question is older than 30 minutes', UNKNOWN, questionFrom(31 * MINUTE), true],
      [
        'the hook is still waiting',
        UNKNOWN,
        async () => {
          pending.setHook(openQuestion()!, 'waiting');
          await pass(40 * MINUTE);
        },
        false,
      ],
      [
        'the hook disconnected after 40 minutes',
        UNKNOWN,
        async () => {
          const question = openQuestion()!;
          pending.setHook(question, 'waiting');
          await pass(40 * MINUTE);
          pending.setHook(question, 'lost');
        },
        true,
      ],
      ['the state is unknown', UNKNOWN, nothing, true],
      ['only a permission prompt is known', UNKNOWN, async () => openPermission(), true],
      ['the state is clear', CLEAR, nothing, true],
    ];

    it.each(rows)('Release when %s', async (_name, state, prepare, isAllowed) => {
      await prepare();
      provider.state = WAITING;
      void send('peer', immediate);
      await pass(20 * SECOND);
      provider.state = state;
      await expect(release()).resolves.toMatchObject({ status: 'not_ready' });
      await pass(11 * SECOND);
      // With the answer clear, the queue itself has sent the message by now.
      if (pastes().length === 0) {
        await expect(release()).resolves.toEqual({
          status: isAllowed ? 'released' : 'prompt_open',
        });
      }
      await pass(5 * SECOND);
      expect(sentNames()).toEqual(isAllowed ? ['peer'] : []);
    });

    it('Release after a menu warning, while the provider itself waits: refused', async () => {
      provider.state = WAITING;
      void send('peer', immediate);
      await pass(31 * SECOND);
      await expect(
        pool.releaseHumanHeldMessages('agent-1', PROJECT, { menuWarningShown: true }),
      ).resolves.toEqual({ status: 'prompt_open' });
      expect(pool.getPoolDetails()[0].holdReason).toBe('provider_prompt');
      expect(sentNames()).toEqual([]);
    });

    it.each(rows)('Send now when %s', async (_name, state, prepare, isAllowed) => {
      session.activityState = 'busy';
      await send('peer', { deliveryMode: 'on_idle' });
      await pass(31 * SECOND);
      await prepare();
      provider.state = state;
      const [{ activeSessionId, deferredMessageIds }] = pool.getPoolDetails();
      const forced = pool.forceDeferredDelivery(
        'agent-1',
        PROJECT,
        activeSessionId!,
        deferredMessageIds!,
      );
      await pass(5 * SECOND);
      await expect(forced).resolves.toMatchObject(
        isAllowed
          ? { status: 'delivered' }
          : { status: 'conflict', reason: 'Answer the prompt in the terminal first' },
      );
      expect(sentNames()).toEqual(isAllowed ? ['peer'] : []);
    });

    it('still holds after a release when a prompt opens', async () => {
      provider.state = WAITING;
      await send('peer');
      await pass(29 * SECOND);
      provider.state = UNKNOWN;
      await pass(3 * SECOND);
      await expect(release()).resolves.toEqual({ status: 'released' });
      provider.state = WAITING;
      await pass(MINUTE);
      expect(pane.writes).toEqual([]);
      expect(pool.getPoolDetails()[0].humanReleaseEligibleAt).toBeDefined();
    });
  });

  describe('next to a message for an idle agent', () => {
    const LEFT_TEXT = 'Unsent text may still be in the input box';
    const onIdle = { deliveryMode: 'on_idle' } as const;
    /** One entry for each paste. */
    const pasted = () =>
      pastes().map((paste) =>
        [...paste.matchAll(/text-of-([\w-]+)/g)].map(([, name]) => name).join('+'),
      );
    const activity = (state: 'busy' | 'idle') => {
      session.activityState = state;
      events.emit('session.activity.changed', {
        sessionId: session.id,
        state,
        lastActivityAt: null,
        busySince: null,
      });
    };
    const answerPrompt = () => {
      provider.state = BUSY;
      events.emit(SESSION_TURN_HOOK_SIGNAL, {
        sessionId: session.id,
        providerName: 'claude',
        kind: 'tool-finished',
        firedAtMs: Date.now(),
      });
    };
    const details = () => pool.getPoolDetails()[0];
    const sendNow = () =>
      pool.forceDeferredDelivery(
        'agent-1',
        PROJECT,
        details().activeSessionId!,
        details().deferredMessageIds!,
      );
    /** The text of a stopped message is in the box, and only a message for an idle agent waits. */
    const leaveText = async () => {
      session.activityState = 'idle';
      provider.state = CLEAR;
      provider.opensAt = provider.requests + 2;
      await send('stopped');
      await pass(5 * SECOND);
      expect(statuses()).toEqual(['unconfirmed']);
      provider.state = CLEAR;
      pane.boxText = 'text-of-person';
    };

    beforeEach(() => {
      session.activityState = 'busy';
      provider.state = WAITING;
    });

    it.each([
      ['before', ['compact', 'peer']],
      ['after', ['peer', 'compact']],
    ])('lets the others go out while the agent works: %s', async (_name, names) => {
      for (const name of names) await send(name, name === 'compact' ? onIdle : {});
      await pass(5 * SECOND);
      expect(details()).toMatchObject({ holdReason: 'provider_prompt', messageCount: 2 });
      answerPrompt();
      await pass(2 * SECOND);
      expect(pasted()).toEqual(['peer']);
      expect(details()).toMatchObject({ holdReason: 'awaiting_idle', messageCount: 1 });
      expect(details().forceEligibleAt).toBeDefined();

      void send('later', { immediate: true });
      await pass(0.1 * SECOND);
      expect(pasted()).toEqual(['peer', 'later']);
      await pass(MINUTE);
      expect(pasted()).toHaveLength(2);
      activity('idle');
      await pass(5 * SECOND);
      expect(pasted()).toEqual(['peer', 'later', 'compact']);
      expect(new Set(statuses())).toEqual(new Set(['delivered']));
    });

    it('keeps the order inside each kind', async () => {
      for (const name of ['a', 'idle-1', 'b', 'idle-2', 'c'])
        await send(name, name.startsWith('idle') ? onIdle : {});
      await pass(5 * SECOND);
      answerPrompt();
      await pass(5 * SECOND);
      expect(pasted()).toEqual(['a+b+c']);
      activity('idle');
      await pass(5 * SECOND);
      expect(pasted()).toEqual(['a+b+c', 'idle-1+idle-2']);
      expect(statuses()).toEqual(Array(5).fill('delivered'));
    });

    it('sends all in the order of their arrival to an idle agent, and never joins the kinds', async () => {
      session.activityState = 'idle';
      for (const name of ['idle-1', 'peer', 'idle-2']) {
        void send(name, name === 'peer' ? {} : onIdle);
        await pass(100);
      }
      await pass(5 * SECOND);
      provider.state = CLEAR;
      await pass(40 * SECOND);
      expect(pasted()).toEqual(['idle-1', 'peer', 'idle-2']);
    });

    it('holds the rest when the next prompt opens after the first group', async () => {
      session.activityState = 'idle';
      await send('first');
      await send('compact', onIdle);
      await send('second');
      await pass(5 * SECOND);
      pane.onEnter = () => {
        pane.onEnter = undefined;
        activity('busy');
        provider.state = WAITING;
        void send('third', { immediate: true });
      };
      provider.state = CLEAR;
      await pass(MINUTE);
      expect(pasted()).toEqual(['first']);
      expect(details()).toMatchObject({ holdReason: 'provider_prompt', messageCount: 3 });
      answerPrompt();
      await pass(2 * SECOND);
      expect(pasted()).toEqual(['first', 'second+third']);
      activity('idle');
      await pass(5 * SECOND);
      expect(pasted()).toEqual(['first', 'second+third', 'compact']);
      expect(statuses()).toEqual(Array(4).fill('delivered'));
    });

    it('lets the others go out after the draft of a person', async () => {
      const terminal = registry.get(session.id)!;
      provider.state = BUSY;
      await prompt.run(terminal, { kind: 'text', characterCount: 4 }, async () => undefined);
      await send('compact', onIdle);
      await send('peer');
      await pass(5 * SECOND);
      expect(details()).toMatchObject({ holdReason: 'human_draft', messageCount: 2 });
      const { generation: expectedGeneration } = prompts.getState(target.name);
      await prompt.run(
        terminal,
        { kind: 'control', tmuxKey: 'Enter', expectedGeneration },
        async () => undefined,
      );
      await pass(3 * SECOND);
      expect(pasted()).toEqual(['peer']);
      expect(details()).toMatchObject({ holdReason: 'awaiting_idle', messageCount: 1 });
    });

    it('lets no new message in between two groups', async () => {
      const terminal = registry.get(session.id)!;
      session.activityState = 'idle';
      provider.state = CLEAR;
      await prompt.run(terminal, { kind: 'text', characterCount: 4 }, async () => undefined);
      await send('compact', onIdle);
      await send('peer');
      const { generation: expectedGeneration } = prompts.getState(target.name);
      pane.onEnter = () => {
        pane.onEnter = undefined;
        void send('later', { immediate: true });
      };
      await prompt.run(
        terminal,
        { kind: 'control', tmuxKey: 'Enter', expectedGeneration },
        async () => undefined,
      );
      await pass(10 * SECOND);
      expect(pasted()).toEqual(['compact', 'peer', 'later']);
    });

    it('releases the others, and Send now takes the rest', async () => {
      await send('compact', onIdle);
      await send('peer');
      await pass(35 * SECOND);
      provider.state = UNKNOWN;
      expect(details()).toMatchObject({ holdReason: 'provider_prompt', humanHeldMessageCount: 2 });
      await expect(release()).resolves.toEqual({ status: 'released' });
      await pass(3 * SECOND);
      expect(pasted()).toEqual(['peer']);
      expect(details()).toMatchObject({ holdReason: 'awaiting_idle', humanHeldMessageCount: 0 });
      const sent = sendNow();
      await pass(3 * SECOND);
      await expect(sent).resolves.toEqual({ status: 'delivered', deliveredCount: 1 });
      expect(pasted()).toEqual(['peer', 'compact']);
    });

    it('sends everything in order with Send now, in separate pastes', async () => {
      await send('compact', onIdle);
      await send('peer');
      await pass(35 * SECOND);
      provider.state = UNKNOWN;
      const sent = sendNow();
      await pass(5 * SECOND);
      await expect(sent).resolves.toEqual({ status: 'delivered', deliveredCount: 2 });
      expect(pasted()).toEqual(['compact', 'peer']);
    });

    it('asks once in 30 s while only such a message waits', async () => {
      session.activityState = 'idle';
      await send('compact', onIdle);
      await pass(MINUTE);
      const { requests } = provider;
      await pass(5 * MINUTE);
      expect(provider.requests).toBe(requests + 10);
      expect(details()).toMatchObject({
        holdReason: 'provider_prompt',
        humanReleaseEligibleAt: expect.any(Number),
      });
    });

    it('shows the end of the prompt while the agent works, and writes nothing', async () => {
      session.activityState = 'idle';
      await send('compact', onIdle);
      await pass(5 * SECOND);
      activity('busy');
      await pass(SECOND);
      expect(details().holdReason).toBe('provider_prompt');
      const { requests } = provider;
      provider.state = UNKNOWN;
      await pass(5 * MINUTE);
      expect(provider.requests).toBe(requests + 10);
      expect(details().holdReason).toBe('provider_prompt');

      answerPrompt();
      await pass(3 * SECOND);
      expect(provider.requests).toBe(requests + 11);
      expect(details().holdReason).toBe('awaiting_idle');
      expect(details().forceEligibleAt).toBeDefined();
      await pass(5 * MINUTE);
      expect(provider.requests).toBe(requests + 11);
      expect(pane.writes).toEqual([]);
    });

    it('keeps the hold of an open question until its end', async () => {
      session.activityState = 'idle';
      openQuestion();
      await send('compact', onIdle);
      await pass(5 * SECOND);
      activity('busy');
      provider.state = BUSY;
      await pass(5 * MINUTE);
      expect(details().holdReason).toBe('provider_prompt');
      endQuestion();
      await pass(SECOND);
      expect(details().holdReason).toBe('awaiting_idle');
    });

    describe('and text of a stopped message', () => {
      const writes = () => pane.writes.length;

      it.each<[string, () => unknown]>([
        ['Release', () => release()],
        [
          'the box is empty',
          () => {
            pane.boxText = undefined;
            return io.sendControl(target, ['Enter']);
          },
        ],
      ])('waits only for the idle agent after: %s', async (_name, end) => {
        await leaveText();
        await send('compact', onIdle);
        await pass(35 * SECOND);
        activity('busy');
        await pass(35 * SECOND);
        expect(details().holdReason).toBe('unsent_text');
        const { requests } = provider;
        await pass(5 * MINUTE);
        expect(provider.requests).toBe(requests + 10);
        const ended = end();
        await pass(2.1 * SECOND);
        await ended;
        expect(details()).toMatchObject({ holdReason: 'awaiting_idle' });
        expect(details().forceEligibleAt).toBeDefined();
        expect(pasted()).toEqual(['stopped']);
      });

      it('sees without an event that the box is empty', async () => {
        await leaveText();
        await send('compact', onIdle);
        await pass(5 * SECOND);
        activity('busy');
        await pass(5 * SECOND);
        pane.boxText = undefined;
        await pass(31 * SECOND);
        expect(details().holdReason).toBe('awaiting_idle');
      });

      it('is not joined by Send now, which gives the reason', async () => {
        await leaveText();
        session.activityState = 'busy';
        await send('compact', onIdle);
        await pass(31 * SECOND);
        expect(details().forceEligibleAt).toBeLessThanOrEqual(Date.now());
        const before = writes();
        const refused = sendNow();
        await pass(3 * SECOND);
        await expect(refused).resolves.toEqual({ status: 'deferred', reason: LEFT_TEXT });
        expect(writes()).toBe(before);
        expect(details()).toMatchObject({
          holdReason: 'unsent_text',
          humanReleaseEligibleAt: expect.any(Number),
        });
        pane.boxText = undefined;
        const sent = sendNow();
        await pass(3 * SECOND);
        await expect(sent).resolves.toMatchObject({ status: 'delivered' });
        expect(pasted()).toEqual(['stopped', 'compact']);
      });
    });

    it.each<[string, () => unknown]>([
      ['the session stops', () => events.emitAsync('session.stopped', { sessionId: session.id })],
      [
        'the agent is disabled and its session stops',
        () => {
          jest.spyOn(module.get(STORAGE_SERVICE), 'isAgentDisabled').mockReturnValue(true);
          return events.emitAsync('session.stopped', { sessionId: session.id });
        },
      ],
      ['DevChain stops', () => module.close()],
    ])('ends each message once when %s during the first group', async (_name, stop) => {
      await send('compact', onIdle);
      await send('peer');
      await pass(5 * SECOND);
      provider.delayMs = SECOND;
      answerPrompt();
      await pass(0.5 * SECOND);
      expect(pasted()).toEqual([]);
      const stopped = stop();
      await pass(10 * SECOND);
      await stopped;
      expect(statuses()).toEqual(['failed', 'failed']);
      expect(pane.writes).toEqual([]);
      expect(pool.getPoolDetails()).toEqual([]);
    });
  });

  it('keeps the order with a pooled message while a notice goes out', async () => {
    poolDelayMs = MINUTE;
    await send('older');
    provider.state = WAITING;
    void startPrompt();
    await pass(5 * SECOND);
    pane.onEnter = () => {
      pane.onEnter = undefined;
      void send('newer');
      void send('third', { immediate: true });
    };
    provider.state = CLEAR;
    await pass(40 * SECOND);
    expect(sentNames()).toEqual(['start', 'older', 'newer', 'third']);
  });

  it('refuses a guarded command and leaves no hold', async () => {
    provider.state = WAITING;
    const compact = pool.enqueue('agent-1', '/compact', {
      source: 'team',
      commandGuard: { sessionId: session.id },
    });
    await pass(3 * SECOND);
    await expect(compact).resolves.toMatchObject({ status: 'failed', error: 'HUMAN_TYPING' });
    expect(pane.writes).toEqual([]);
    provider.state = UNKNOWN;
    void send('idle', { deliveryMode: 'on_idle' });
    await pass(3 * SECOND);
    expect(sentNames()).toEqual(['idle']);
    expect(heldEntries()).toEqual([]);
  });

  describe('the reply to a question', () => {
    const reply = () =>
      io.deliver(target, 'text-of-card', {
        agentId: 'agent-1',
        preKeys: ['Escape'],
        directReply: true,
        failureNotice: true,
        authorizeNonReplayableWrite: async () => undefined,
      });
    const PASTE = expect.stringContaining('text-of-card');

    it('goes out for a question', async () => {
      openQuestion();
      provider.state = QUESTION;
      const sent = reply();
      await pass(5 * SECOND);
      await expect(sent).resolves.toMatchObject({ confirmed: true });
      expect(pane.writes).toEqual(['keys:Escape', PASTE, 'keys:Enter']);
    });

    it.each<ProviderPromptState>([
      WAITING,
      { kind: 'waiting', prompt: 'dialog open' },
      { kind: 'waiting', prompt: 'other' },
      CLEAR,
      BUSY,
      UNKNOWN,
    ])('writes nothing: %j', async (state) => {
      openQuestion();
      provider.state = state;
      const refused = expect(reply()).rejects.toThrow('Nothing was sent');
      await pass(SECOND);
      await refused;
      expect(pane.writes).toEqual([]);
      expect(pending.hasPendingQuestion(session.id)).toBe(true);
    });

    it.each([
      [2, ['keys:Escape']],
      [3, ['keys:Escape', PASTE]],
    ])('stops at request %i when another prompt opens', async (opensAt, writes) => {
      openQuestion();
      provider.state = QUESTION;
      provider.opensAt = opensAt;
      const sent = reply();
      await pass(5 * SECOND);
      await expect(sent).resolves.toMatchObject({ confirmed: false });
      expect(pane.writes).toEqual(writes);
    });

    it('stops when the next question opens', async () => {
      openQuestion();
      provider.state = QUESTION;
      jest.spyOn(provider, 'read').mockImplementation(async () => {
        if (pane.writes.length === 1) openQuestion('question-2');
        return QUESTION;
      });
      const sent = reply();
      await pass(5 * SECOND);
      await expect(sent).resolves.toMatchObject({ confirmed: false });
      expect(pane.writes).toEqual(['keys:Escape']);
    });
  });

  it('gives nothing to the next session', async () => {
    provider.state = WAITING;
    await send('peer');
    void startPrompt().catch(() => undefined);
    await pass(3 * SECOND);
    const { requestId } = await answerQuestionOfAgent();
    await pass(5 * SECOND);
    session.status = 'stopped';
    await events.emitAsync('session.stopped', { sessionId: session.id });
    registry.dispose(session.id);
    session = makeSession();
    registry.create(session.id, session.tmuxSessionId);
    provider.state = CLEAR;
    await pass(5 * MINUTE);
    expect(pane.writes).toEqual([]);
    expect(statuses()).toEqual(['failed']);
    expect(pool.getPoolDetails()).toEqual([]);
    expect(entries()).toContainEqual(
      expect.objectContaining({ kind: 'question', ref: requestId, reason: 'failed' }),
    );
  });

  it('lets the key of a person wait only for the request that runs', async () => {
    provider.state = UNKNOWN;
    provider.delayMs = 2 * SECOND;
    void send('peer', immediate);
    await pass(100);
    let isTyped = false;
    void io.sendControl(target, ['Down']).then(() => (isTyped = true));
    await pass(SECOND);
    expect(isTyped).toBe(false);
    await pass(2 * SECOND);
    expect(isTyped).toBe(true);
  });
});
