import { QuestionAnswerService } from '../../hooks/services/question-answer.service';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import { randomUUID } from 'node:crypto';
import type { LiveQuestion } from '@devchain/shared';
import { QuestionsService } from '../../questions/questions.service';
import { QuestionDeliveryService } from '../../questions/question-delivery.service';
import { PendingAskUserQuestionService } from '../../hooks/services/pending-ask-user-question.service';
import { HumanPromptInputService } from '../../terminal/services/human-prompt-input.service';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { SessionLauncherFacade } from './session-launcher-facade.service';
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import { Test, type TestingModule } from '@nestjs/testing';
import { EventsService } from '../../events/services/events.service';
import { emitHumanPromptStateChangedBarrier } from '../../events/catalog/session.human-prompt-state-changed';
import { ProviderAdapterFactory } from '../../providers/adapters/provider-adapter.factory';
import { SettingsService } from '../../settings/services/settings.service';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { TerminalSessionRegistry } from '../../terminal/services/terminal-session/terminal-session-registry';
import { HumanPromptStateService } from '../../terminal/services/human-prompt-state.service';
import {
  ProcessExecutor,
  type DaemonSpawnOptions,
  type ExecutorResult,
  type ProcessExecutorOptions,
} from '../../terminal/services/process-executor/process-executor.port';
import { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import { FOLLOW_NOTE } from '../../../common/follow-note';
import type { SessionDto } from '../dtos/sessions.dto';
import { DeliveryFailureNotifierService } from './delivery-failure-notifier.service';
import { MessageActivityStreamService } from './message-activity-stream.service';
import { FAILURE_NOTICE_SOURCE, type MessagePoolConfig } from './message-pool.types';
import { MessageLogService } from './message-log.service';
import { SessionCoordinatorService } from './session-coordinator.service';
import { SessionsMessagePoolService } from './sessions-message-pool.service';
import { SessionsService } from './sessions.service';

const SUCCESS: ExecutorResult = {
  success: true,
  exitCode: 0,
  stdout: '',
  stderr: '',
  timedOut: false,
  truncated: false,
};

class DeterministicPaneExecutor extends ProcessExecutor {
  readonly effects: string[] = [];
  onRead?: (n: number) => void;
  reads = 0;
  timeoutAt?: number;
  failEnter = false;
  private readonly buffers = new Map<string, string>();
  private heldLoad:
    | {
        needle: string;
        started: Promise<void>;
        markStarted: () => void;
        released: Promise<void>;
        release: () => void;
      }
    | undefined;
  private heldPaste:
    | {
        needle: string;
        started: Promise<void>;
        markStarted: () => void;
        released: Promise<void>;
        release: () => void;
      }
    | undefined;

  holdLoadContaining(needle: string): { started: Promise<void>; release: () => void } {
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.heldLoad = { needle, started, markStarted, released, release };
    return { started, release };
  }

  holdPasteContaining(needle: string): { started: Promise<void>; release: () => void } {
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.heldPaste = { needle, started, markStarted, released, release };
    return { started, release };
  }

  async run(options: ProcessExecutorOptions): Promise<ExecutorResult> {
    const command = options.argv[1];
    if (command === 'display-message')
      return { ...SUCCESS, stdout: options.argv.at(-1) === '#{pane_pid}' ? '1234' : '1234 %42' };
    if (options.argv[0] === 'ps') {
      this.reads += 1;
      this.onRead?.(this.reads);
      if (this.timeoutAt === this.reads)
        return { ...SUCCESS, timedOut: true, success: false, exitCode: null };
      return { ...SUCCESS, stdout: '2345' };
    }
    if (command === 'load-buffer') {
      const input = options.input ?? '';
      const hold = this.heldLoad;
      if (hold && input.includes(hold.needle)) {
        hold.markStarted();
        await hold.released;
        this.heldLoad = undefined;
      }
      this.buffers.set(this.argumentAfter(options.argv, '-b'), input);
      return SUCCESS;
    }

    if (command === 'paste-buffer') {
      const target = this.argumentAfter(options.argv, '-t');
      const buffer = this.argumentAfter(options.argv, '-b');
      const contents = this.buffers.get(buffer) ?? '';
      const hold = this.heldPaste;
      if (hold && contents.includes(hold.needle)) {
        hold.markStarted();
        await hold.released;
        this.heldPaste = undefined;
      }
      this.effects.push(`${target}:paste:${contents}`);
      return SUCCESS;
    }

    if (command === 'send-keys') {
      const targetIndex = options.argv.indexOf('-t');
      const target = options.argv[targetIndex + 1] ?? '';
      const keys = options.argv.slice(targetIndex + 2).join(' ');
      this.effects.push(`${target}:keys:${keys}`);
      if (keys === 'Enter' && this.failEnter) return { ...SUCCESS, success: false, exitCode: 1 };
      return SUCCESS;
    }

    if (command === 'capture-pane') {
      return { ...SUCCESS, stdout: this.effects.join('\n') };
    }

    return SUCCESS;
  }

  async spawnDaemon(_options: DaemonSpawnOptions): Promise<{ pid: number }> {
    return { pid: 1 };
  }

  private argumentAfter(argv: readonly string[], flag: string): string {
    const index = argv.indexOf(flag);
    return index >= 0 ? (argv[index + 1] ?? '') : '';
  }
}

/**
 * Layer: backend integration. Real Nest event discovery, the per-agent coordinator,
 * prompt state, message pool, and TerminalIO FIFO are retained. Only the tmux process
 * boundary is replaced with a deterministic pane so races have observable output.
 */
describe('protected message ownership interleavings', () => {
  let moduleRef: TestingModule;
  let eventEmitter: EventEmitter2;
  let humanPromptState: HumanPromptStateService;
  let messagePool: SessionsMessagePoolService;
  let pane: DeterministicPaneExecutor;
  let terminalIO: TerminalIOService;

  const session: SessionDto = {
    id: 'session-1',
    epicId: null,
    agentId: 'agent-1',
    tmuxSessionId: 'tmux-1',
    providerSessionId: null,
    providerNameAtLaunch: null,
    status: 'running',
    startedAt: '2026-08-22T00:00:00.000Z',
    endedAt: null,
    lastActivityAt: '2026-08-22T00:00:00.000Z',
    activityState: 'busy',
    busySince: '2026-08-22T00:00:00.000Z',
    transcriptPath: null,
    name: null,
    createdAt: '2026-08-22T00:00:00.000Z',
    updatedAt: '2026-08-22T00:00:00.000Z',
  };

  const requester = {
    ...session,
    id: randomUUID(),
    agentId: 'requester',
    tmuxSessionId: 'requester-pane',
  };
  const caller = {
    projectId: 'project-1',
    trackId: null,
    agentId: requester.agentId,
    sessionId: requester.id,
    startedAt: requester.startedAt,
  };
  let ownerDisabled: boolean;
  let config: MessagePoolConfig;

  beforeEach(async () => {
    ownerDisabled = false;
    pane = new DeterministicPaneExecutor();
    session.activityState = 'busy';
    config = {
      enabled: true,
      delayMs: 10_000,
      maxWaitMs: 30_000,
      maxMessages: 10,
      separator: '\n---\n',
    };

    moduleRef = await Test.createTestingModule({
      imports: [EventEmitterModule.forRoot({ wildcard: true, delimiter: '.' })],
      providers: [
        HumanPromptStateService,
        HumanPromptInputService,
        PendingAskUserQuestionService,
        QuestionAnswerService,
        QuestionsService,
        QuestionDeliveryService,
        ProjectChangeJournal,
        {
          provide: ProjectWriteGate,
          useValue: {
            assertWritable: jest.fn(),
            assertNotDeleting: jest.fn(),
            isWritable: () => true,
            isDeleting: () => false,
          },
        },
        {
          provide: SessionLauncherFacade,
          useValue: { ensureActiveSession: async () => ({ sessionId: session.id }) },
        },
        {
          provide: TerminalSessionRegistry,
          inject: [HumanPromptStateService],
          useFactory: (state: HumanPromptStateService) => {
            const registry = new TerminalSessionRegistry(undefined, state);
            registry.create('session-1', 'tmux-1');
            return registry;
          },
        },
        TerminalIOService,
        SessionsMessagePoolService,
        SessionCoordinatorService,
        MessageLogService,
        { provide: ProcessExecutor, useValue: pane },
        { provide: EventsService, useValue: { publish: jest.fn(), publishHint: jest.fn() } },
        {
          provide: SessionsService,
          useValue: {
            getActiveSessionForAgent: jest.fn((id: string) =>
              id === requester.agentId ? requester : session,
            ),
            getSession: jest.fn((id: string) => (id === requester.id ? requester : session)),
            listActiveSessions: jest.fn(async () => [session]),
          },
        },
        {
          provide: SettingsService,
          useValue: {
            getMessagePoolConfig: jest.fn(() => config),
            getMessagePoolConfigForProject: jest.fn(() => config),
            getFollowNoteEnabled: jest.fn(() => true),
          },
        },
        {
          provide: STORAGE_SERVICE,
          useValue: {
            isAgentDisabled: jest.fn().mockReturnValue(false),
            getAgentSync: () => ({
              id: requester.agentId,
              projectId: caller.projectId,
              trackId: null,
            }),
            listAgentsSync: () => ({
              items: [
                {
                  id: session.agentId,
                  projectId: caller.projectId,
                  trackId: null,
                  isProjectOwner: true,
                  disabled: ownerDisabled,
                },
              ],
            }),
            getProject: async () => ({ name: 'Project' }),
            getAgent: jest.fn(async () => ({
              id: 'agent-1',
              name: 'Agent One',
              projectId: 'project-1',
            })),
          },
        },
        {
          provide: MessageActivityStreamService,
          useValue: {
            broadcastEnqueued: jest.fn(),
            broadcastDelivered: jest.fn(),
            broadcastUnconfirmed: jest.fn(),
            broadcastFailed: jest.fn(),
            broadcastPoolsUpdated: jest.fn(),
          },
        },
        {
          provide: ProviderAdapterFactory,
          useValue: {
            getRuntimePromptBehaviorForAgent: jest.fn(async () => ({
              postPasteDelayMs: 0,
              followNote: true,
            })),
          },
        },
        {
          provide: DeliveryFailureNotifierService,
          useValue: { notifySendersOfFailure: jest.fn(async () => undefined) },
        },
      ],
    }).compile();
    await moduleRef.init();

    eventEmitter = moduleRef.get(EventEmitter2);
    humanPromptState = moduleRef.get(HumanPromptStateService);
    messagePool = moduleRef.get(SessionsMessagePoolService);
    terminalIO = moduleRef.get(TerminalIOService);
  });

  afterEach(async () => {
    await moduleRef.close();
  });

  describe('question delivery', () => {
    let registry: TerminalSessionRegistry;
    let input: HumanPromptInputService;
    let questions: QuestionsService;
    let question: LiveQuestion;
    beforeEach(async () => {
      jest.useFakeTimers();
      registry = moduleRef.get(TerminalSessionRegistry);
      registry.create(requester.id, requester.tmuxSessionId);
      input = moduleRef.get(HumanPromptInputService);
      questions = moduleRef.get(QuestionsService);
      question = await questions.ask(caller, { requestKey: 'scope', text: 'Which checks?' });
    });
    afterEach(() => {
      registry.dispose(requester.id);
      registry.dispose(session.id);
      jest.useRealTimers();
    });

    const accepted = async () => undefined;
    function picker(toolUseId = 'color') {
      const store = moduleRef.get(PendingAskUserQuestionService);
      const entry = store.set({
        ...caller,
        claudeSessionId: 'claude',
        toolUseId,
        questions: [
          {
            header: toolUseId,
            question: 'Choose',
            multiSelect: false,
            options: [{ label: 'Red', description: '' }],
          },
        ],
      })!;
      const { runId, requestId } = questions.nativeBinding(entry)!;
      const target = { ...caller, toolUseId, runId, requestId };
      return {
        entry,
        store,
        read: () => questions.markRead(target, { agentId: caller.agentId }),
        answer: (action: 'skip' | 'submit' = 'submit', authorize: () => Promise<void> = accepted) =>
          questions.replyToAskQuestion(
            { ...target, reply: action === 'skip' ? { action } : { action, selection: [[0]] } },
            caller.agentId,
            authorize,
          ),
      };
    }

    it('sends nothing if the hook disconnects during the phone access check', async () => {
      const { entry, answer } = picker();
      const stop = new AbortController();
      const hook = moduleRef.get(QuestionAnswerService).wait(
        {
          sessionId: entry.sessionId,
          claudeSessionId: entry.claudeSessionId,
          toolName: 'AskUserQuestion',
          toolInput: { questions: entry.questions },
          firedAtMs: Date.now(),
        },
        stop.signal,
      );
      const result = await answer('submit', async () => stop.abort());
      expect(await hook).toEqual({});
      expect(result).toEqual({ status: 'failed' });
      expect(questions.nativeBinding(entry)).toBeUndefined();
      await expect(answer()).rejects.toThrow('changed');
      expect(pane.effects).toEqual([]);
    });

    it.each(['submit', 'skip'] as const)(
      'claims one native %s and never queues a retry',
      async (action) => {
        const { answer, entry, store } = picker();
        const first = answer(action);
        await expect(answer('skip')).rejects.toThrow('changed');
        expect(questions.nativeBinding(entry)?.state).toBe('sending');
        await jest.advanceTimersByTimeAsync(5000);
        await expect(first).resolves.toEqual({ status: 'sent' });
        expect(pane.effects).toEqual([
          '%42:keys:Escape',
          expect.stringContaining(action === 'skip' ? 'Skip (no preference)' : 'color → Red'),
          '%42:keys:Enter',
        ]);
        expect(store.hasPendingQuestion(requester.id)).toBe(false);
        expect(messagePool.getMessageLog()).toEqual([]);
        expect(messagePool.getPoolStats()).toEqual([]);
      },
    );

    it.each(['replace', 'expire', 'revoke', 'dispose'] as const)(
      'checks the original picker after preparing the buffer on %s',
      async (change) => {
        const { answer, entry } = picker();
        let authorized = true;
        const hold = pane.holdLoadContaining('color → Red');
        const result = answer('submit', async () => {
          if (!authorized) throw new Error('revoked');
        });
        await hold.started;
        const replacement = change === 'replace' ? picker('size') : null;
        if (change === 'expire') jest.setSystemTime(entry.expiresAt);
        if (change === 'revoke') authorized = false;
        if (change === 'dispose') registry.dispose(caller.sessionId);
        hold.release();
        await jest.advanceTimersByTimeAsync(5000);
        await expect(result).resolves.toEqual({ status: 'failed' });
        expect(pane.effects).toEqual([]);
        if (replacement) expect(questions.nativeBinding(replacement.entry)?.state).toBe('ready');
      },
    );

    it('halts a skip after Escape when the picker changes during the dismissal delay', async () => {
      const { answer } = picker();
      const result = answer('skip');
      await jest.advanceTimersByTimeAsync(10);
      expect(pane.effects).toEqual(['%42:keys:Escape']);
      const replacement = picker('size');
      await jest.advanceTimersByTimeAsync(5000);
      await expect(result).resolves.toEqual({ status: 'uncertain' });
      expect(pane.effects).toEqual(['%42:keys:Escape']);
      expect(questions.nativeBinding(replacement.entry)?.state).toBe('ready');
    });

    it('leaves a failed dismissal read-only if access changes before paste', async () => {
      const { answer, entry } = picker();
      const result = answer('submit', async () => {
        if (pane.effects.length) throw new Error('device revoked');
      });
      await jest.advanceTimersByTimeAsync(5000);
      await expect(result).resolves.toEqual({ status: 'uncertain' });
      expect(questions.nativeBinding(entry)?.state).toBe('uncertain');
      await expect(answer()).rejects.toThrow('changed');
      expect(pane.effects).toEqual(['%42:keys:Escape']);
    });

    it('unblocks notices after the replacement closes even if the original never did', async () => {
      const old = picker();
      const replacement = picker('size');
      expect(old.read).toThrow('changed');
      expect(questions.nativeBinding(replacement.entry)).toMatchObject({
        state: 'ready',
        readAt: null,
      });
      await expect(old.answer('skip')).rejects.toThrow('changed');
      replacement.store.clearByToolUseId(caller.sessionId, 'size', 'answered');
      expect(
        (await questions.list(caller.projectId, 'User')).items.map((item) => item.source),
      ).toEqual(['agent']);
      await expect(act('answer')).resolves.toMatchObject({ notice: 'sent' });
      expect(pane.effects).toEqual([expect.stringContaining(question.requestId), '%42:keys:Enter']);
    });

    it('never retries Enter or accepts another reply after an uncertain submission', async () => {
      const { answer, entry } = picker();
      pane.failEnter = true;
      const result = answer();
      await jest.advanceTimersByTimeAsync(5000);
      await expect(result).resolves.toEqual({ status: 'uncertain' });
      expect(questions.nativeBinding(entry)?.state).toBe('uncertain');
      await expect(answer('skip')).rejects.toThrow('changed');
      expect(pane.effects).toEqual([
        '%42:keys:Escape',
        expect.stringContaining('color → Red'),
        '%42:keys:Enter',
      ]);
    });

    async function submit(id: string, kind: 'form' | 'tty') {
      const terminal = registry.get(id)!;
      if (kind === 'form') {
        await input.run(terminal, { kind: 'form-send', submitted: () => true }, accepted);
      } else {
        await input.run(terminal, { kind: 'text', characterCount: 3 }, accepted);
        await input.run(
          terminal,
          {
            kind: 'control',
            tmuxKey: 'Enter',
            expectedGeneration: input.observe(terminal.tmuxSessionName),
          },
          accepted,
        );
      }
      expect(humanPromptState.getState(terminal.tmuxSessionName).phase).toBe(
        'awaiting_stable_idle',
      );
    }

    function act(action: 'answer' | 'retryNotice' | 'escalate', q = question) {
      const base = {
        sessionId: q.sessionId,
        runId: q.runId,
        revision: q.revision,
        actionKey: randomUUID(),
      };
      return questions.act(
        caller.projectId,
        q.requestId,
        'User',
        action === 'answer' ? { ...base, action, text: 'All' } : { ...base, action },
      );
    }

    it.each([
      ['form', 'answer'],
      ['tty', 'answer'],
      ['form', 'escalate'],
      ['tty', 'escalate'],
    ] as const)(
      'delivers after quiet %s submission without a pool lane for %s',
      async (kind, action) => {
        const owner = action === 'escalate';
        const terminal = registry.get(owner ? session.id : requester.id)!;
        await submit(terminal.sessionId, kind);
        await jest.advanceTimersByTimeAsync(5000);
        expect(messagePool.getPoolStats()).toEqual([]);
        const result = await act(action);
        expect(result).toMatchObject(
          owner ? { state: 'open', escalation: 'sent' } : { state: 'answered', notice: 'sent' },
        );
        expect(pane.effects).toEqual([
          expect.stringContaining(owner ? question.text : question.requestId),
          '%42:keys:Enter',
        ]);
        expect(humanPromptState.getState(terminal.tmuxSessionName).phase).toBe('inactive');
        expect(messagePool.getMessageLog()).toEqual([]);
      },
    );

    it('retries only the original notice after the human draft is submitted', async () => {
      const terminal = registry.get(requester.id)!;
      await input.run(terminal, { kind: 'text' }, accepted);
      const failed = await act('answer');
      expect(failed).toMatchObject({ state: 'answered', notice: 'failed' });
      expect(pane.effects).toEqual([]);
      await input.run(
        terminal,
        {
          kind: 'control',
          tmuxKey: 'Enter',
          expectedGeneration: input.observe(terminal.tmuxSessionName),
        },
        accepted,
      );
      await jest.advanceTimersByTimeAsync(5000);
      expect(await act('retryNotice', failed)).toMatchObject({
        notice: 'sent',
        result: failed.result,
      });
      expect(pane.effects).toEqual([expect.stringContaining(question.requestId), '%42:keys:Enter']);
    });

    it('waits out only the remaining grace, restarted by actual input but not provider output', async () => {
      await submit(requester.id, 'form');
      const terminal = registry.get(requester.id)!;
      await jest.advanceTimersByTimeAsync(1500);
      await input.run(
        terminal,
        { kind: 'control', tmuxKey: 'Up', expectedGeneration: null },
        accepted,
      );
      await jest.advanceTimersByTimeAsync(500);
      const pending = act('answer');
      await jest.advanceTimersByTimeAsync(1499);
      expect(pane.effects).toEqual([]);
      terminal.pushFrame('Still working');
      await jest.advanceTimersByTimeAsync(1);
      expect((await pending).notice).toBe('sent');
      expect(pane.effects).toHaveLength(2);
    });

    it('cancels the quiet wait on same-ID owner replacement', async () => {
      await submit(session.id, 'tty');
      const forward = act('escalate');
      await jest.advanceTimersByTimeAsync(100);
      expect((await questions.status(caller, question.requestId)).escalation).toBe('sending');
      registry.dispose(session.id);
      registry.create(session.id, 'tmux-1');
      expect((await forward).escalation).toBe('failed');
      await jest.advanceTimersByTimeAsync(5000);
      expect(pane.effects).toEqual([]);
    });

    it.each(['text', 'control', 'picker', 'owner disabled', 'withdrawal'])(
      'refuses %s during quiet delivery preparation without releasing the prompt',
      async (change) => {
        const terminal = registry.get(session.id)!;
        await submit(session.id, 'form');
        await jest.advanceTimersByTimeAsync(2000);
        const hold = pane.holdLoadContaining(question.requestId);
        const forward = act('escalate');
        await hold.started;
        try {
          expect(humanPromptState.getState('tmux-1').phase).toBe('awaiting_stable_idle');
          if (change === 'text') await input.run(terminal, { kind: 'text' }, accepted);
          if (change === 'control')
            await input.run(
              terminal,
              { kind: 'control', tmuxKey: 'Up', expectedGeneration: null },
              accepted,
            );
          if (change === 'picker')
            moduleRef.get(PendingAskUserQuestionService).set({
              sessionId: session.id,
              agentId: session.agentId,
              projectId: caller.projectId,
              toolUseId: 'picker',
              claudeSessionId: 'synthetic',
              questions: [],
            });
          if (change === 'owner disabled') ownerDisabled = true;
          if (change === 'withdrawal')
            await questions.resolve(caller, question.requestId, {
              runId: question.runId,
              revision: question.revision + 1,
              actionKey: randomUUID(),
              action: 'withdraw',
            });
        } finally {
          hold.release();
        }
        expect((await forward).escalation).toBe('failed');
        expect(pane.effects).toEqual([]);
        expect(humanPromptState.getState('tmux-1').phase).toBe(
          change === 'text' ? 'draft_active' : 'awaiting_stable_idle',
        );
      },
    );

    it('does not press Enter or offer a retry when typing resumes after a possible paste', async () => {
      await submit(requester.id, 'tty');
      await jest.advanceTimersByTimeAsync(2000);
      const hold = pane.holdPasteContaining(question.requestId);
      const notice = act('answer');
      await hold.started;
      try {
        await input.run(registry.get(requester.id)!, { kind: 'text' }, accepted);
      } finally {
        hold.release();
      }
      expect(await notice).toMatchObject({ notice: 'uncertain', actions: [] });
      expect(pane.effects).toEqual([expect.stringContaining(question.requestId)]);
      expect(humanPromptState.getState(requester.tmuxSessionId).phase).toBe('draft_active');
    });

    it('never submits paste-only work from a pool release ahead of an owner forward', async () => {
      await submit(session.id, 'form');
      const hold = pane.holdLoadContaining('paste only');
      await messagePool.enqueue('agent-1', 'paste only', {
        source: 'assignment',
        deferWhileHumanTyping: true,
        submitKeys: [],
      });
      await jest.advanceTimersByTimeAsync(2000);
      await hold.started;
      const forward = act('escalate');
      await jest.advanceTimersByTimeAsync(0);
      hold.release();
      await jest.advanceTimersByTimeAsync(5000);
      expect((await forward).escalation).toBe('failed');
      expect(pane.effects).toEqual([expect.stringContaining('paste only')]);
    });

    it.each(['pool', 'question'])(
      'delivers both messages once when the %s reaches the pane FIFO first',
      async (first) => {
        const enqueue = () =>
          messagePool.enqueue('agent-1', 'ordinary assignment', {
            source: 'assignment',
            deferWhileHumanTyping: true,
          });
        await submit(session.id, 'tty');
        const hold = pane.holdLoadContaining(
          first === 'pool' ? 'ordinary assignment' : question.requestId,
        );
        if (first === 'pool') await enqueue();
        await jest.advanceTimersByTimeAsync(2000);
        const forward = act('escalate');
        await hold.started;
        try {
          if (first === 'question') await enqueue();
          await jest.advanceTimersByTimeAsync(2000);
          expect(pane.effects).toEqual([]);
        } finally {
          hold.release();
        }
        await jest.advanceTimersByTimeAsync(5000);
        expect((await forward).escalation).toBe('sent');
        expect(pane.effects.filter((e) => e.includes('ordinary assignment'))).toHaveLength(1);
        expect(pane.effects.filter((e) => e.includes(question.requestId))).toHaveLength(1);
        expect(pane.effects.filter((e) => e.includes('keys:Enter'))).toHaveLength(2);
        expect(messagePool.getPoolStats()).toEqual([]);
        expect(messagePool.getMessageLog()).toEqual([
          expect.objectContaining({ text: 'ordinary assignment', status: 'delivered' }),
        ]);
      },
    );
  });

  it('binds protected work to the exact lane before any pane mutation', async () => {
    const draft = humanPromptState.recordPromptText('tmux-1');
    await emitHumanPromptStateChangedBarrier(eventEmitter, {
      sessionId: session.id,
      tmuxSessionName: 'tmux-1',
      generation: draft.generation,
      phase: 'draft_active',
    });

    await expect(
      messagePool.enqueue('agent-1', 'protected after human text', {
        source: 'agent-message',
        deliveryMode: 'immediate',
        deferWhileHumanTyping: true,
      }),
    ).resolves.toMatchObject({ status: 'queued' });

    expect(pane.effects).toEqual([]);
    expect(messagePool.getPoolDetails()).toEqual([
      expect.objectContaining({
        agentId: 'agent-1',
        messageCount: 1,
        humanHeldMessageCount: 1,
      }),
    ]);
    expect(messagePool.getMessageLog()).toEqual([
      expect.objectContaining({ text: 'protected after human text', status: 'queued' }),
    ]);
  });

  it('finishes protected delivery before later human text mutates the pane', async () => {
    const held = pane.holdPasteContaining('protected before typing');
    const protectedDelivery = messagePool.enqueue('agent-1', 'protected before typing', {
      source: 'agent-message',
      deliveryMode: 'immediate',
      deferWhileHumanTyping: true,
    });
    await held.started;

    const draft = humanPromptState.recordPromptText('tmux-1');
    const laterHumanText = (async () => {
      await emitHumanPromptStateChangedBarrier(eventEmitter, {
        sessionId: session.id,
        tmuxSessionName: 'tmux-1',
        generation: draft.generation,
        phase: 'draft_active',
      });
      await terminalIO.sendControl({ name: 'tmux-1' }, ['-l', '--', 'later human text']);
    })();

    await Promise.resolve();
    expect(pane.effects).toEqual([]);

    held.release();
    await expect(protectedDelivery).resolves.toMatchObject({ status: 'delivered' });
    await laterHumanText;

    expect(pane.effects).toHaveLength(4);
    expect(pane.effects[0]).toContain('paste:');
    expect(pane.effects[0]).toContain('protected before typing');
    expect(pane.effects[1]).toBe(`%42:keys:-l -- ${FOLLOW_NOTE}`);
    expect(pane.effects[2]).toBe('%42:keys:Enter');
    expect(pane.effects[3]).toBe('=tmux-1::keys:-l -- later human text');
    expect(messagePool.getPoolDetails()).toEqual([]);
    expect(messagePool.getMessageLog()).toEqual([
      expect.objectContaining({ text: 'protected before typing', status: 'delivered' }),
    ]);
  });

  describe('before the first write', () => {
    const protectedInput = { source: 'assignment', deferWhileHumanTyping: true } as const;

    beforeEach(() => {
      jest.useFakeTimers();
      jest
        .mocked(moduleRef.get(ProviderAdapterFactory).getRuntimePromptBehaviorForAgent)
        .mockResolvedValue({ postPasteDelayMs: 0 });
    });
    afterEach(() => jest.useRealTimers());

    async function release() {
      const current = humanPromptState.getState('tmux-1');
      const transition = humanPromptState.transitionToAwaiting('tmux-1', current.generation);
      if (!transition.accepted) throw new Error('test prompt transition rejected');
      await emitHumanPromptStateChangedBarrier(eventEmitter, {
        sessionId: session.id,
        tmuxSessionName: 'tmux-1',
        generation: transition.state.generation,
        phase: 'awaiting_stable_idle',
      });
      await jest.advanceTimersByTimeAsync(2000);
    }

    it.each(['ordinary', 'immediate', 'pooling off', 'idle claim'] as const)(
      'holds one %s receipt when typing begins during the last read',
      async (kind) => {
        if (kind === 'pooling off') config.enabled = false;
        if (kind === 'idle claim') session.activityState = 'idle';
        pane.onRead = (n) => {
          if (n === 2) humanPromptState.recordPromptText('tmux-1');
        };
        const input = {
          ...protectedInput,
          clientMessageId: 'original',
          deliveryMode:
            kind === 'immediate'
              ? ('immediate' as const)
              : kind === 'idle claim'
                ? ('on_idle' as const)
                : ('default' as const),
        };
        const receipt = await messagePool.enqueue('agent-1', 'assignment', input);
        if (kind === 'ordinary') {
          await expect(messagePool.flushNow('agent-1')).resolves.toMatchObject({
            outcome: 'deferred',
            deliveredCount: 0,
          });
        }
        expect(receipt.status).toBe('queued');
        expect(pane.effects).toEqual([]);
        expect(messagePool.getPoolDetails()[0]).toMatchObject({
          messageCount: 1,
          activeSessionId: session.id,
          deferredMessageIds: [receipt.logEntryId],
        });
        expect(messagePool.getMessageLog()).toEqual([
          expect.objectContaining({ id: receipt.logEntryId, status: 'queued' }),
        ]);
        expect(moduleRef.get(MessageActivityStreamService).broadcastEnqueued).toHaveBeenCalledTimes(
          1,
        );
        expect(
          moduleRef.get(DeliveryFailureNotifierService).notifySendersOfFailure,
        ).not.toHaveBeenCalled();
        const activity = moduleRef.get(MessageActivityStreamService);
        expect(activity.broadcastFailed).not.toHaveBeenCalled();
        expect(activity.broadcastDelivered).not.toHaveBeenCalled();
        await release();
        expect(activity.broadcastDelivered).toHaveBeenCalledTimes(1);
        expect(pane.effects.filter((effect) => effect.includes('paste:'))).toHaveLength(1);
        expect(messagePool.getMessageById(receipt.logEntryId!)?.status).toBe('delivered');
        expect(messagePool.getPoolDetails()).toEqual([]);
      },
    );

    it('rebinds an interrupted recovery in order and does not enqueue a second time', async () => {
      const first = await messagePool.enqueue('agent-1', 'first', protectedInput);
      const second = await messagePool.enqueue('agent-1', 'second', protectedInput);
      pane.timeoutAt = 2;
      const flush = messagePool.flushNow('agent-1');
      await jest.advanceTimersByTimeAsync(100);
      const draft = humanPromptState.recordPromptText('tmux-1');
      const activation = emitHumanPromptStateChangedBarrier(eventEmitter, {
        sessionId: session.id,
        tmuxSessionName: 'tmux-1',
        generation: draft.generation,
        phase: 'draft_active',
      });
      await jest.advanceTimersByTimeAsync(50);
      await expect(flush).resolves.toMatchObject({ outcome: 'deferred', deliveredCount: 0 });
      await activation;
      expect(pane.effects).toEqual([]);
      expect(messagePool.getPoolDetails()[0].deferredMessageIds).toEqual([
        first.logEntryId,
        second.logEntryId,
      ]);
      expect(moduleRef.get(MessageActivityStreamService).broadcastEnqueued).toHaveBeenCalledTimes(
        2,
      );
      await release();
      expect(pane.effects.filter((x) => x.includes('paste:'))).toEqual([
        expect.stringContaining('first\r---\rsecond'),
      ]);
      expect(messagePool.getMessageLog().map((x) => x.status)).toEqual(['delivered', 'delivered']);
    });

    it('delivers only the legacy part of an interrupted mixed flush and returns the held receipt', async () => {
      config.maxMessages = 2;
      const legacy = await messagePool.enqueue('agent-1', 'legacy');
      pane.onRead = (n) => {
        if (n === 2) humanPromptState.recordPromptText('tmux-1');
      };
      const pending = messagePool.enqueue('agent-1', 'protected', protectedInput);
      await jest.advanceTimersByTimeAsync(500);
      const held = await pending;
      expect(held.status).toBe('queued');
      expect(messagePool.getMessageById(legacy.logEntryId!)?.status).toBe('delivered');
      expect(messagePool.getMessageById(held.logEntryId!)?.status).toBe('queued');
      expect(pane.effects.filter((e) => e.includes('paste:'))).toEqual([
        expect.stringContaining('legacy'),
      ]);
      expect(pane.effects.join('')).not.toContain('protected');
      await release();
      expect(messagePool.getMessageById(held.logEntryId!)?.status).toBe('delivered');
      expect(pane.effects.filter((e) => e.includes('paste:'))).toHaveLength(2);
    });

    it('merges receipts admitted at the same timestamp in order across both queues', async () => {
      config.maxMessages = 3;
      const first = await messagePool.enqueue('agent-1', 'first', protectedInput);
      const second = await messagePool.enqueue('agent-1', 'second', {
        ...protectedInput,
        deliveryMode: 'on_idle',
      });
      pane.onRead = (n) => {
        if (n === 2) humanPromptState.recordPromptText('tmux-1');
      };
      const last = await messagePool.enqueue('agent-1', 'third', {
        ...protectedInput,
        deliveryMode: 'immediate',
      });
      expect(new Set(messagePool.getMessageLog().map((entry) => entry.timestamp)).size).toBe(1);
      expect(last).toMatchObject({ status: 'queued', poolSize: 3 });
      expect(messagePool.getPoolDetails()[0].deferredMessageIds).toEqual([
        first.logEntryId,
        second.logEntryId,
        last.logEntryId,
      ]);
      expect((await messagePool.enqueue('agent-1', 'extra', protectedInput)).status).toBe('failed');
      expect(pane.effects).toEqual([]);
      session.activityState = 'idle';
      await release();
      await jest.advanceTimersByTimeAsync(5000);
      expect(pane.effects.filter((e) => e.includes('paste:'))).toEqual([
        expect.stringContaining('first'),
        expect.stringContaining('second'),
        expect.stringContaining('third'),
      ]);
      expect(messagePool.getMessageLog().map((entry) => entry.status)).toEqual([
        'delivered',
        'delivered',
        'delivered',
      ]);
      expect(messagePool.getPoolDetails()).toEqual([]);
    });

    it.each([
      ['legacy', 'Message pool capacity reached', 'pool_capacity_exceeded'],
      ['project-safe', 'DELIVERY_FAILED', 'project_delivery_failed'],
    ] as const)(
      'settles an interrupted immediate receipt once at full capacity (%s)',
      async (failureDisclosure, error, failureCode) => {
        config.maxMessages = 1;
        const waiting = await messagePool.enqueue('agent-1', 'waiting', {
          ...protectedInput,
          deliveryMode: 'on_idle',
        });
        pane.onRead = (n) => {
          if (n === 2) humanPromptState.recordPromptText('tmux-1');
        };
        const input = {
          ...protectedInput,
          deliveryMode: 'immediate' as const,
          failureDisclosure,
          clientMessageId: 'refused',
        };
        const refused = await messagePool.enqueue('agent-1', 'refused', input);
        expect(refused).toMatchObject({ status: 'failed', error, logEntryId: expect.any(String) });
        expect(messagePool.getMessageById(refused.logEntryId!)).toMatchObject({
          status: 'failed',
          error,
          failureCode,
          immediate: true,
        });
        expect(await messagePool.enqueue('agent-1', 'refused', input)).toMatchObject({
          status: 'failed',
          duplicate: true,
          logEntryId: refused.logEntryId,
        });
        expect(messagePool.getMessageLog()).toHaveLength(2);
        expect(messagePool.getPoolDetails()[0]).toMatchObject({
          messageCount: 1,
          deferredMessageIds: [waiting.logEntryId],
        });
        expect(pane.effects).toEqual([]);
        session.activityState = 'idle';
        await release();
        expect(pane.effects.filter((e) => e.includes('paste:'))).toEqual([
          expect.stringContaining('waiting'),
        ]);
        expect(pane.effects.join('')).not.toContain('refused');
        expect(messagePool.getMessageById(waiting.logEntryId!)?.status).toBe('delivered');
        const activity = moduleRef.get(MessageActivityStreamService);
        expect(activity.broadcastEnqueued).toHaveBeenCalledTimes(2);
        expect(activity.broadcastFailed).toHaveBeenCalledTimes(1);
        expect(activity.broadcastFailed).toHaveBeenCalledWith(
          expect.objectContaining({ id: refused.logEntryId, error, failureCode }),
        );
        expect(
          moduleRef.get(DeliveryFailureNotifierService).notifySendersOfFailure,
        ).not.toHaveBeenCalled();
      },
    );

    it('still sends an uninterrupted immediate message when the queue is full', async () => {
      config.maxMessages = 1;
      const waiting = await messagePool.enqueue('agent-1', 'waiting', {
        ...protectedInput,
        deliveryMode: 'on_idle',
      });
      const sent = await messagePool.enqueue('agent-1', 'direct', {
        ...protectedInput,
        deliveryMode: 'immediate',
      });
      expect(sent.status).toBe('delivered');
      expect(pane.effects.filter((e) => e.includes('paste:'))).toEqual([
        expect.stringContaining('direct'),
      ]);
      expect(messagePool.getPoolDetails()[0].deferredMessageIds).toEqual([waiting.logEntryId]);
    });

    it('rechecks an inactive prompt after an executed input change', async () => {
      pane.onRead = (n) => {
        if (n === 2) humanPromptState.recordExecutedInput('tmux-1');
      };
      const receipt = await messagePool.enqueue('agent-1', 'epoch', {
        ...protectedInput,
        deliveryMode: 'immediate',
      });
      expect(receipt.status).toBe('queued');
      expect(pane.effects).toEqual([]);
      await jest.advanceTimersByTimeAsync(1000);
      expect(messagePool.getMessageById(receipt.logEntryId!)?.status).toBe('delivered');
      expect(pane.effects.filter((e) => e.includes('paste:'))).toHaveLength(1);
    });

    it('still requires provider idle when a deferred claim is interrupted during recovery', async () => {
      session.activityState = 'idle';
      pane.timeoutAt = 2;
      const sent = messagePool.enqueue('agent-1', 'idle required', {
        ...protectedInput,
        deliveryMode: 'on_idle',
      });
      await jest.advanceTimersByTimeAsync(100);
      humanPromptState.recordPromptText('tmux-1');
      session.activityState = 'busy';
      await jest.advanceTimersByTimeAsync(50);
      const held = await sent;
      expect(held.status).toBe('queued');
      await release();
      expect(pane.effects).toEqual([]);
      session.activityState = 'idle';
      await jest.advanceTimersByTimeAsync(2000);
      expect(messagePool.getMessageById(held.logEntryId!)?.status).toBe('delivered');
      expect(pane.effects.filter((e) => e.includes('paste:'))).toHaveLength(1);
    });

    it.each(['restore', 'disable and re-enable', 'stop', 'crash', 'shutdown'] as const)(
      'cancels pending recovery on %s without sending or requeueing',
      async (kind) => {
        pane.timeoutAt = 2;
        const sent = messagePool.enqueue('agent-1', 'interrupted', {
          ...protectedInput,
          deliveryMode: 'immediate',
        });
        await jest.advanceTimersByTimeAsync(100);
        expect(pane.reads).toBe(2);
        if (kind === 'restore') {
          const registry = moduleRef.get(TerminalSessionRegistry);
          registry.dispose(session.id);
          registry.create(session.id, 'tmux-1');
        } else if (kind === 'disable and re-enable') {
          messagePool.advanceDisableFence('agent-1');
        } else if (kind === 'stop') {
          await messagePool.handleSessionStopped({
            sessionId: session.id,
            source: 'subscriber',
            reason: 'user-requested',
          });
        } else if (kind === 'crash') {
          await messagePool.handleSessionCrashed({ sessionId: session.id, sessionName: 'tmux-1' });
        } else {
          await messagePool.onModuleDestroy();
        }
        const result = await sent;
        expect(result.status).toBe('failed');
        if (kind === 'disable and re-enable') expect(result.error).toBe('AGENT_DISABLED');
        else expect(messagePool.getMessageLog()[0].failureCode).toBe('no_active_session');
        await jest.advanceTimersByTimeAsync(500);
        expect(pane.reads).toBe(2);
        expect(pane.effects).toEqual([]);
        expect(messagePool.getPoolDetails()).toEqual([]);
        expect(moduleRef.get(MessageActivityStreamService).broadcastFailed).toHaveBeenCalledTimes(
          1,
        );
      },
    );

    it('fails only the obsolete receipts if a restored session reuses both names', async () => {
      const old = await messagePool.enqueue('agent-1', 'obsolete', protectedInput);
      const registry = moduleRef.get(TerminalSessionRegistry);
      registry.dispose(session.id);
      registry.create(session.id, 'tmux-1');
      const current = await messagePool.enqueue('agent-1', 'current', protectedInput);
      await messagePool.flushNow('agent-1');
      expect(messagePool.getMessageById(old.logEntryId!)).toMatchObject({
        status: 'failed',
        failureCode: 'no_active_session',
      });
      expect(messagePool.getMessageById(current.logEntryId!)?.status).toBe('delivered');
      expect(pane.effects.join('')).not.toContain('obsolete');
      expect(pane.effects.filter((e) => e.includes('paste:'))).toEqual([
        expect.stringContaining('current'),
      ]);
    });

    it('includes the wait for the agent lock in the shutdown deadline', async () => {
      humanPromptState.recordPromptText('tmux-1');
      await messagePool.enqueue('agent-1', 'held', protectedInput);
      let unlock!: () => void;
      const blocked = new Promise<void>((resolve) => {
        unlock = resolve;
      });
      const owner = moduleRef
        .get(SessionCoordinatorService)
        .withAgentLock('agent-1', () => blocked);
      let settled = false;
      const shutdown = messagePool.onModuleDestroy().then(() => {
        settled = true;
      });
      try {
        await jest.advanceTimersByTimeAsync(4999);
        expect(settled).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        expect(settled).toBe(true);
      } finally {
        unlock();
        await owner;
        await shutdown;
      }
      expect(pane.effects).toEqual([]);
    });

    it('runs force authorization only at the first possible write after a retry', async () => {
      const force = jest.spyOn(humanPromptState, 'applyForceDelivery');
      const held = await messagePool.enqueue('agent-1', 'force', {
        ...protectedInput,
        deliveryMode: 'on_idle',
      });
      await jest.advanceTimersByTimeAsync(30000);
      pane.timeoutAt = 2;
      const result = messagePool.forceDeferredDelivery('agent-1', 'project-1', session.id, [
        held.logEntryId!,
      ]);
      await jest.advanceTimersByTimeAsync(149);
      expect(force).not.toHaveBeenCalled();
      expect(pane.effects).toEqual([]);
      await jest.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toMatchObject({ status: 'delivered' });
      expect(force).toHaveBeenCalledTimes(1);
    });

    it('attempts the initial shutdown flush without waiting for recovery', async () => {
      await messagePool.enqueue('agent-1', 'final', protectedInput);
      pane.timeoutAt = 2;
      await messagePool.onModuleDestroy();
      expect(pane.reads).toBe(2);
      expect(pane.effects).toEqual([]);
      expect(messagePool.getMessageLog()[0].status).toBe('failed');
    });

    it.each(['legacy', 'command', 'human', 'failure notice'] as const)(
      'does not recover a %s send',
      async (kind) => {
        session.activityState = 'idle';
        pane.timeoutAt = 1;
        const result = await messagePool.enqueue('agent-1', 'excluded', {
          deliveryMode: 'immediate',
          source: kind === 'failure notice' ? FAILURE_NOTICE_SOURCE : 'input',
          commandGuard: kind === 'command' ? { sessionId: session.id } : undefined,
          humanPromptSubmit: kind === 'human',
          deferWhileHumanTyping: kind !== 'legacy',
        });
        expect(result.status).toBe('failed');
        expect(pane.reads).toBe(1);
        expect(pane.effects).toEqual([]);
        expect(
          moduleRef.get(DeliveryFailureNotifierService).notifySendersOfFailure,
        ).not.toHaveBeenCalled();
      },
    );

    it('does not recover a mixed batch or disclose a protected failure', async () => {
      const legacy = await messagePool.enqueue('agent-1', 'legacy');
      const safe = await messagePool.enqueue('agent-1', 'safe', {
        ...protectedInput,
        senderAgentId: 'sender',
        failureDisclosure: 'project-safe',
      });
      pane.timeoutAt = 2;
      await expect(messagePool.flushNow('agent-1')).resolves.toMatchObject({
        success: false,
        reason: 'DELIVERY_FAILED',
      });
      expect(messagePool.getMessageById(legacy.logEntryId!)).toMatchObject({
        status: 'failed',
        failureCode: 'tmux_error',
      });
      expect(messagePool.getMessageById(safe.logEntryId!)).toMatchObject({
        status: 'failed',
        error: 'DELIVERY_FAILED',
        failureCode: 'project_delivery_failed',
      });
      expect(pane.reads).toBe(2);
      expect(pane.effects).toEqual([]);
      expect(
        moduleRef.get(DeliveryFailureNotifierService).notifySendersOfFailure,
      ).toHaveBeenCalledTimes(1);
    });

    it.each(['ordinary', 'immediate', 'idle claim'] as const)(
      'recovers once for an eligible %s send',
      async (kind) => {
        if (kind === 'idle claim') session.activityState = 'idle';
        pane.timeoutAt = 2;
        const sent = messagePool.enqueue('agent-1', 'protected', {
          ...protectedInput,
          deliveryMode:
            kind === 'immediate' ? 'immediate' : kind === 'idle claim' ? 'on_idle' : 'default',
        });
        const pending =
          kind === 'ordinary' ? sent.then(() => messagePool.flushNow('agent-1')) : sent;
        await jest.advanceTimersByTimeAsync(150);
        await pending;
        expect(pane.reads).toBe(4);
        expect(messagePool.getMessageLog()[0]).toMatchObject({
          status: 'delivered',
          retryCount: 0,
        });
        expect(pane.effects.filter((x) => x.includes('paste:'))).toHaveLength(1);
      },
    );
  });

  it('cancels lifecycle detachment while guarded delivery is still preparing', async () => {
    jest.useFakeTimers();
    const draft = humanPromptState.recordPromptText('tmux-1');
    await emitHumanPromptStateChangedBarrier(eventEmitter, {
      sessionId: session.id,
      tmuxSessionName: 'tmux-1',
      generation: draft.generation,
      phase: 'draft_active',
    });
    await messagePool.enqueue('agent-1', 'cancel held load', {
      source: 'agent-message',
      deferWhileHumanTyping: true,
    });
    const awaiting = humanPromptState.transitionToAwaiting('tmux-1', draft.generation);
    if (!awaiting.accepted) throw new Error('test prompt transition rejected');
    await emitHumanPromptStateChangedBarrier(eventEmitter, {
      sessionId: session.id,
      tmuxSessionName: 'tmux-1',
      generation: awaiting.state.generation,
      phase: 'awaiting_stable_idle',
    });
    const held = pane.holdLoadContaining('cancel held load');

    jest.advanceTimersByTime(2_000);
    await held.started;
    await messagePool.handleSessionStopped({
      sessionId: session.id,
      source: 'subscriber',
      reason: 'user-requested',
    });

    expect(messagePool.getMessageLog()[0]).toMatchObject({ status: 'failed' });
    held.release();
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
    expect(pane.effects).toEqual([]);
    expect(messagePool.getMessageLog()[0]).toMatchObject({ status: 'failed' });
    jest.useRealTimers();
  });

  it('awaits lifecycle detachment after the first pane mutation starts', async () => {
    jest.useFakeTimers();
    const draft = humanPromptState.recordPromptText('tmux-1');
    await emitHumanPromptStateChangedBarrier(eventEmitter, {
      sessionId: session.id,
      tmuxSessionName: 'tmux-1',
      generation: draft.generation,
      phase: 'draft_active',
    });
    await messagePool.enqueue('agent-1', 'finish held paste', {
      source: 'agent-message',
      deferWhileHumanTyping: true,
    });
    const awaiting = humanPromptState.transitionToAwaiting('tmux-1', draft.generation);
    if (!awaiting.accepted) throw new Error('test prompt transition rejected');
    await emitHumanPromptStateChangedBarrier(eventEmitter, {
      sessionId: session.id,
      tmuxSessionName: 'tmux-1',
      generation: awaiting.state.generation,
      phase: 'awaiting_stable_idle',
    });
    const held = pane.holdPasteContaining('finish held paste');

    jest.advanceTimersByTime(2_000);
    await held.started;
    const stopped = messagePool.handleSessionStopped({
      sessionId: session.id,
      source: 'subscriber',
      reason: 'user-requested',
    });
    let stoppedSettled = false;
    void stopped.then(() => {
      stoppedSettled = true;
    });
    await Promise.resolve();

    expect(stoppedSettled).toBe(false);
    expect(messagePool.getMessageLog()[0]).toMatchObject({ status: 'queued' });
    held.release();
    await jest.advanceTimersByTimeAsync(1_000);
    await stopped;

    expect(pane.effects[0]).toContain('finish held paste');
    expect(messagePool.getMessageLog()[0]).toMatchObject({ status: 'delivered' });
    jest.useRealTimers();
  });
});
