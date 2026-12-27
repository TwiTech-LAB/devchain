import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { Socket } from 'socket.io';
import { ControllerRouteInventory } from '../../../common/http/controller-route-inventory';
import { OperationCatalog } from '../../operator-mcp/operation-catalog';
import { createApiTestApp, type ApiTestApp } from '../../../common/test/api-test-app';
import { TunnelHandlerService } from '../../cloud-tunnel/services/tunnel-handler.service';
import { E2eeDeviceStoreService } from '../../e2ee/services/e2ee-device-store.service';
import { PairedDeviceWorkspaceAccessService } from '../../e2ee/services/paired-device-workspace-access.service';
import {
  SESSION_TRANSCRIPT_TURN_SIGNAL,
  type SessionTranscriptTurnSignal,
} from '../../events/signals/session-turn-signals';
import { HooksConfigService } from '../../hooks/services/hooks-config.service';
import { PendingAskUserQuestionService } from '../../hooks/services/pending-ask-user-question.service';
import { ProviderAdapterFactory } from '../../providers/adapters/provider-adapter.factory';
import { QuestionsService } from '../../questions/questions.service';
import { SessionImageStore } from '../../runtime-directory/session-image-store.service';
import { TerminalGateway } from '../../terminal/gateways/terminal.gateway';
import { CliForegroundExecutor } from '../../terminal/services/process-executor/fake-process-executor';
import {
  ProcessExecutor,
  type ExecutorResult,
  type ProcessExecutorOptions,
} from '../../terminal/services/process-executor/process-executor.port';
import { HumanPromptStateService } from '../../terminal/services/human-prompt-state.service';
import {
  ProviderPromptPort,
  type ProviderPromptKind,
} from '../../terminal/services/provider-prompt/provider-prompt.port';
import { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import { TerminalSessionRegistry } from '../../terminal/services/terminal-session/terminal-session-registry';
import { SessionsMessagePoolService } from '../services/sessions-message-pool.service';

const CLAUDE = '/fixture/claude';
const BORDER = '─'.repeat(80);

/**
 * Claude Code in a tmux pane, with its input box and one prompt. A key answers an open prompt, and
 * `claude agents --json` reports it.
 */
class ClaudePane extends CliForegroundExecutor {
  prompt?: ProviderPromptKind;
  /** Runs at each `claude agents --json`, with its number. The result makes the request fail. */
  onStateRequest?: (request: number) => 'time limit' | 'no matching process' | void;
  private stateRequests = 0;
  /** Runs after each key. */
  onKey?: (key: string) => void;
  /** Holds the next `claude agents --json` until it resolves. */
  nextRequestGate?: Promise<void>;
  /** `claude agents --json` fails. */
  isUnreadable = false;
  /** Everything that reached the pane. */
  writes: string[] = [];
  answers: string[] = [];
  turns: string[] = [];
  /** Text that was pasted while a prompt was open. */
  leaks: string[] = [];
  /** Opens a prompt directly after a paste. */
  onPaste?: (text: string) => void;
  private box = '';
  private readonly buffers = new Map<string, string>();

  override reset(): void {
    super.reset();
    this.prompt = undefined;
    this.isUnreadable = false;
    this.nextRequestGate = undefined;
    this.onStateRequest = undefined;
    this.stateRequests = 0;
    this.onKey = undefined;
    this.foregroundGroup = '2345';
    this.writes = [];
    this.answers = [];
    this.turns = [];
    this.leaks = [];
    this.onPaste = undefined;
    this.box = '';
  }

  override async run(options: ProcessExecutorOptions): Promise<ExecutorResult> {
    const { argv, input } = options;
    const result = await super.run(options);
    const after = (flag: string) => argv[argv.indexOf(flag) + 1];
    if (argv.includes('agents')) {
      // Like the real executor: a request that was cancelled before its start runs no program.
      options.signal?.throwIfAborted();
      const gate = this.nextRequestGate;
      this.nextRequestGate = undefined;
      await gate;
      const failure = this.onStateRequest?.(++this.stateRequests);
      if (failure === 'time limit') return new Promise(() => undefined);
      if (failure) return { ...result, stdout: '[]' };
      if (this.isUnreadable) return { ...result, success: false, exitCode: 1 };
      const status = this.prompt
        ? { status: 'waiting', waitingFor: this.prompt }
        : { status: 'idle' };
      return { ...result, stdout: JSON.stringify([{ pid: 2345, ...status }]) };
    }
    switch (argv[1]) {
      case 'load-buffer':
        this.buffers.set(after('-b'), (input ?? '').replace(/\x1b\[20[01]~/g, ''));
        break;
      case 'paste-buffer':
        this.paste(this.buffers.get(after('-b'))!);
        break;
      case 'send-keys':
        this.press(argv.at(-1)!, argv.includes('-l'));
        break;
      case 'if-shell': {
        const key = /send-keys -t %42 (?:-l -- )?(\S+)/.exec(argv[6])![1];
        this.press(key);
        return {
          ...result,
          stdout: `${this.frame()}${/(\S+)-written$/.exec(argv[6])![1]}-written\n`,
        };
      }
      case 'capture-pane':
        return { ...result, stdout: this.rows().join('\n') };
      case 'display-message':
        if (argv.includes('capture-pane')) return { ...result, stdout: this.frame() };
        if (argv.at(-1)?.includes('#{session_created}'))
          return { ...result, stdout: '1 $1 1 %42 1234 open-prompt' };
        if (argv.at(-1) === '#{pane_id}') return { ...result, stdout: '%42' };
    }
    return result;
  }

  private paste(text: string) {
    this.writes.push(text);
    if (this.prompt) this.leaks.push(text);
    else this.box += text;
    this.onPaste?.(text);
  }

  private press(key: string, isText = false) {
    this.writes.push(`<${key}>`);
    if (this.prompt) {
      this.answers.push(key);
      this.prompt = undefined;
    } else if (key === 'Enter') {
      this.turns.push(this.box);
      this.box = '';
    } else if (isText) this.box += key;
    this.onKey?.(key);
  }

  private rows() {
    if (this.prompt) return ['Secret question', '❯ 1. Yes', '  2. No'];
    return ['', BORDER, `❯\xa0${this.box}`, BORDER];
  }

  private frame() {
    const header = `${2 + this.box.length} 2 80 24 0 0000 1 [0] 1 $1 1 %42 1234 open-prompt`;
    return `${header}\n${this.rows().join('\n')}\n`;
  }
}

/**
 * Layer: API integration. The routes of the web, the operator, the page's terminal and the phone
 * (after its decryption) meet in the real queue, question store, provider request and pane queue.
 * Only the pane and the program in it are simulated.
 */
describe('an open prompt of Claude Code', () => {
  const pane = new ClaudePane();
  const senderKid = 'paired-phone';
  const page = { id: 'page', emit: jest.fn() } as unknown as Socket;
  let api: ApiTestApp;
  let projectId: string;
  let agentId: string;
  let sessionId: string;
  let pending: PendingAskUserQuestionService;

  beforeAll(async () => {
    api = await createApiTestApp((builder) =>
      builder
        .overrideProvider(ProcessExecutor)
        .useValue(pane)
        .overrideProvider(TerminalIOService)
        .useClass(TerminalIOService)
        .overrideProvider(TunnelHandlerService)
        .useClass(TunnelHandlerService),
    );
    const { storage, app } = api;
    const project = await storage.createProject({
      name: 'Open prompt',
      description: null,
      rootPath: api.rootDir,
      isTemplate: false,
    });
    projectId = project.id;
    const provider = await storage.createProvider({ name: 'claude', binPath: CLAUDE });
    const profile = await storage.createAgentProfile({ projectId, name: 'Coder' });
    const config = await storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId: provider.id,
      name: 'Default',
      options: null,
      env: null,
    });
    const agent = await storage.createAgent({
      projectId,
      profileId: profile.id,
      providerConfigId: config.id,
      name: 'Agent',
    });
    agentId = agent.id;
    app
      .get(E2eeDeviceStoreService)
      .add({ kid: senderKid, publicKeyB64: Buffer.alloc(32, 7).toString('base64') });
    await app
      .get(PairedDeviceWorkspaceAccessService)
      .updateAccess(senderKid, [project.workspaceId]);
    pending = app.get(PendingAskUserQuestionService);
  });

  beforeEach(() => {
    pane.reset();
    jest
      .spyOn(api.app.get(ProviderAdapterFactory), 'getRuntimePromptBehaviorForAgent')
      .mockResolvedValue({ inputPromptMarker: '❯', postPasteDelayMs: 0 });
    sessionId = randomUUID();
    const now = new Date().toISOString();
    api.sqlite
      .prepare(
        `INSERT INTO sessions (id, agent_id, tmux_session_id, status, provider_name_at_launch, started_at, created_at, updated_at)
         VALUES (?, ?, 'open-prompt', 'running', 'claude', ?, ?, ?)`,
      )
      .run(sessionId, agentId, now, now, now);
    const session = api.app.get(TerminalSessionRegistry).create(sessionId, 'open-prompt');
    session.subscribe(page.id);
    session.claimAuthority(page.id);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    api.app.get(TerminalSessionRegistry).dispose(sessionId);
    pending.clearBySession(sessionId);
    api.sqlite.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
    expect(pane.leaks).toEqual([]);
  });

  afterAll(async () => {
    await api?.close();
  });

  const phone = (method: string, params: object) =>
    api.app
      .get(TunnelHandlerService)
      .handle(
        { jsonrpc: '2.0', id: randomUUID(), method, params: { projectId, ...params } },
        { senderKid },
      );
  const phoneChat = (text: string, clientMessageId = randomUUID() as string) =>
    phone('chat.sendMessage', { agentId, text, clientMessageId });
  const webChat = (text: string, clientMessageId = randomUUID() as string) =>
    api.app.inject({
      method: 'POST',
      url: `/api/agents/${agentId}/messages`,
      payload: { projectId, text, clientMessageId },
    });
  const pageInput = (payload: object) =>
    api.app
      .get(TerminalGateway)
      .handleInput(page, { sessionId, ...payload } as Parameters<
        TerminalGateway['handleInput']
      >[1]);
  const formText = (data: string) =>
    pageInput({ kind: 'form-text', requestId: randomUUID(), data });
  const formSend = (text: string) =>
    pageInput({
      kind: 'form-send',
      projectId,
      sendId: randomUUID(),
      resume: false,
      segments: [
        { kind: 'text', text },
        { kind: 'image', attachmentId: 'image.png' },
      ],
    });
  const operatorKey = (path: 'keys' | 'control-keys', payload: object) =>
    api.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/${path}`,
      payload: { projectId, ...payload },
    });
  const agentMessage = (text: string) =>
    api.app
      .get(SessionsMessagePoolService)
      .enqueue(agentId, text, { source: 'peer', immediate: true, deferWhileHumanTyping: true });
  const until = async (isDone: () => boolean, ms = 8000) => {
    const deadline = Date.now() + ms;
    while (!isDone() && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 20));
  };

  function openQuestion(toolUseId = 'question-1') {
    const questions = api.app.get(QuestionsService);
    const entry = pending.set({
      projectId,
      agentId,
      sessionId,
      claudeSessionId: 'claude',
      toolUseId,
      questions: [
        {
          header: 'Color',
          question: 'Secret question',
          multiSelect: false,
          options: [{ label: 'Red', description: '' }],
        },
      ],
    })!;
    pane.prompt = 'input needed';
    const { runId, requestId } = questions.nativeBinding(entry)!;
    const target = { sessionId, runId, requestId, toolUseId };
    return {
      card: () =>
        phone('chat.replyToAskQuestion', {
          ...target,
          reply: { action: 'submit', selection: [[0]] },
        }),
    };
  }

  const NOT_CLEAR = 'PROMPT_NOT_CLEAR';
  const isOpen = () => pending.hasPendingQuestion(sessionId);
  const count = (text: string) => pane.turns.join('\n').split(text).length - 1;

  const prompts: Array<[string, () => unknown, () => Promise<unknown>]> = [
    [
      'a question',
      () => openQuestion(),
      async () => {
        await phone('terminal.sendKey', { sessionId, key: '1' });
        pending.clearByToolUseId(sessionId, 'question-1', 'answered');
      },
    ],
    [
      'a permission prompt',
      () => (pane.prompt = 'permission prompt'),
      () => phone('terminal.sendKey', { sessionId, key: '1' }),
    ],
  ];

  describe.each(prompts)('%s', (name, open, answer) => {
    it('refuses the chat of the phone and the web, and Retry sends it after the answer', async () => {
      open();
      const ids = [randomUUID(), randomUUID()];
      const message = expect.stringContaining('waits for an answer');
      for (let i = 0; i < 2; i += 1) {
        const [mobile, web] = await Promise.all([
          phoneChat('from phone', ids[0]),
          webChat('from web', ids[1]),
        ]);
        expect(mobile.error).toMatchObject({ message, data: { code: NOT_CLEAR } });
        expect(web.statusCode).toBe(409);
        expect(web.json()).toMatchObject({ code: NOT_CLEAR, message });
        expect(JSON.stringify([mobile, web.json()])).not.toContain('Secret');
      }
      expect(pane.writes).toEqual([]);
      expect(isOpen()).toBe(name === 'a question');

      await answer();
      expect(pane.answers).toEqual(['1']);
      expect((await phoneChat('from phone')).result).toMatchObject({ status: 'delivered' });
      expect((await webChat('from web')).statusCode).toBe(201);
      expect(pane.turns).toEqual([
        expect.stringContaining('from phone'),
        expect.stringContaining('from web'),
      ]);
    });

    it('refuses the form of the page, and Escape lets the text go out', async () => {
      jest.spyOn(api.app.get(SessionImageStore), 'resolvePath').mockResolvedValue('/image.png');
      open();
      await expect(formText('typed')).resolves.toMatchObject({ ok: false, code: NOT_CLEAR });
      await expect(formSend('with image')).resolves.toMatchObject({
        status: 'rejected',
        confirmedSegments: 0,
        code: NOT_CLEAR,
      });
      expect(pane.writes).toEqual([]);

      await pageInput({ data: '\x1b' });
      expect(pane.answers).toEqual(['Escape']);
      await expect(formText('typed')).resolves.toMatchObject({ ok: true });
      await expect(formSend('with image')).resolves.toMatchObject({ status: 'submitted' });
      expect(pane.turns).toEqual(['typed', 'with image"/image.png"']);
    });

    it('holds agent messages and a notice, and sends them once in order', async () => {
      open();
      await agentMessage('first');
      await agentMessage('second');
      const questions = api.app.get(QuestionsService);
      const caller = { projectId, trackId: null, agentId, sessionId };
      const { startedAt } = api.sqlite
        .prepare('SELECT started_at AS startedAt FROM sessions WHERE id = ?')
        .get(sessionId) as { startedAt: string };
      const asked = await questions.ask(
        { ...caller, startedAt },
        { requestKey: randomUUID(), text: 'Which one?' },
      );
      await questions.act(projectId, asked.requestId, 'User', {
        action: 'answer',
        text: 'This one',
        sessionId,
        runId: asked.runId,
        revision: asked.revision,
        actionKey: randomUUID(),
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(pane.writes).toEqual([]);
      await answer();
      await until(() => count('User answered') === 1);
      const sent = [...pane.turns.join('\n').matchAll(/first|second|User answered/g)];
      expect(sent.map(([text]) => text)).toEqual(['first', 'second', 'User answered']);
    }, 15_000);

    it('takes one answer when a chat, an agent message and the answer come together', async () => {
      open();
      const [chat] = await Promise.all([
        phoneChat('chat text'),
        agentMessage('agent text'),
        answer(),
      ]);
      await until(() => count('agent text') === 1);
      expect(pane.answers).toEqual(['1']);
      expect(count('agent text')).toBe(1);
      expect(count('chat text')).toBe(chat.error ? 0 : 1);
    }, 15_000);
  });

  describe('that opens after the paste of a person', () => {
    const openAfterPaste = (matches: string, open: () => unknown) => {
      pane.onPaste = (text) => {
        if (!text.includes(matches)) return;
        pane.onPaste = undefined;
        open();
      };
    };
    const ledger = (clientMessageId: string) =>
      phone('chat.getPendingMessages', { agentId, clientMessageIds: [clientMessageId] });
    const ways: Array<[string, () => Promise<unknown>, object]> = [
      ['the chat of the phone', () => phoneChat('my text'), { result: { status: 'queued' } }],
      [
        'the chat of the web and the operator',
        async () => (await webChat('my text')).json(),
        { status: 'unconfirmed' },
      ],
      ['the text of the form', () => formText('my text'), { ok: false, code: 'DELIVERY_ERROR' }],
      [
        'the form with an image',
        () => formSend('my text'),
        { status: 'inspect', confirmedSegments: 1 },
      ],
    ];
    const opened: Array<[string, () => unknown]> = [
      ['a question', () => openQuestion()],
      ['a permission prompt', () => (pane.prompt = 'permission prompt')],
    ];

    beforeEach(() =>
      jest.spyOn(api.app.get(SessionImageStore), 'resolvePath').mockResolvedValue('/image.png'),
    );

    describe.each(opened)('%s', (_name, open) => {
      it.each(ways)('gets no Enter from %s', async (_way, send, result) => {
        openAfterPaste('my text', open);
        await expect(send()).resolves.toMatchObject(result);
        expect(pane.writes).toEqual([expect.stringContaining('my text')]);
      });

      it('gets no Enter from the form after its last part', async () => {
        openAfterPaste('image.png', open);
        const result = await formSend('my text');
        expect(result).toMatchObject({ status: 'inspect', confirmedSegments: 2 });
        expect(result).not.toHaveProperty('code');
        expect(pane.writes).toEqual(['my text', '"/image.png"']);
      });
    });

    it('writes a repeated chat no second time, and joins no agent message to it', async () => {
      const ids = [randomUUID(), randomUUID()];
      openAfterPaste('from phone', () => (pane.prompt = 'permission prompt'));
      await phoneChat('from phone', ids[0]);
      await phoneChat('from phone', ids[0]);
      expect((await ledger(ids[0])).result).toEqual([
        expect.objectContaining({ status: 'unconfirmed' }),
      ]);
      await agentMessage('agent text');
      await phone('terminal.sendKey', { sessionId, key: '1' });
      await new Promise((resolve) => setTimeout(resolve, 3000));
      expect(pane.writes).toEqual([expect.stringContaining('from phone'), '<1>']);

      await phone('terminal.sendKey', { sessionId, key: 'Enter' });
      await until(() => count('agent text') === 1);
      expect(pane.turns).toEqual([
        expect.stringContaining('from phone'),
        expect.stringContaining('agent text'),
      ]);

      openAfterPaste('from web', () => (pane.prompt = 'permission prompt'));
      for (let i = 0; i < 2; i += 1)
        expect((await webChat('from web', ids[1])).json()).toMatchObject({ status: 'unconfirmed' });
      expect(pane.writes.join().split('from web')).toHaveLength(2);
    }, 20_000);
  });

  it.each([
    ['the phone', () => phone('terminal.sendKey', { sessionId, key: '1' })],
    ['the page', () => pageInput({ data: '1', ttyMode: true })],
    ['the operator, in a menu', () => operatorKey('keys', { key: '1' })],
  ])('leaves no draft after a digit of %s that answers a prompt', async (_name, press) => {
    pane.prompt = 'dialog open';
    await press();
    expect(pane.answers).toEqual(['1']);
    const { getState } = api.app.get(HumanPromptStateService);
    const phase = () => getState.call(api.app.get(HumanPromptStateService), 'open-prompt').phase;
    expect(phase()).toBe('draft_active');
    await until(() => phase() === 'inactive');
    await agentMessage('agent text');
    expect(count('agent text')).toBe(1);
  });

  it.each([
    ['the page', () => pageInput({ data: '\r', ttyMode: true })],
    ['the phone', () => phone('terminal.sendKey', { sessionId, key: 'Enter' })],
    ['the operator, in a menu', () => operatorKey('keys', { key: 'Enter' })],
  ])(
    'keeps half a text when Enter of %s answers a prompt',
    async (_name, press) => {
      await pageInput({ data: 'half a text', ttyMode: true });
      pane.prompt = 'dialog open';
      await agentMessage('agent text');
      // The refusal is how DevChain learns of this prompt: a message behind a draft asks nothing.
      expect((await phoneChat('chat text')).error).toBeDefined();
      await press();
      expect(pane.answers).toEqual(['Enter']);
      await new Promise((resolve) => setTimeout(resolve, 2500));
      expect(pane.turns).toEqual([]);

      await pageInput({ data: '\r', ttyMode: true });
      await until(() => count('agent text') === 1);
      expect(pane.turns).toEqual(['half a text', expect.stringContaining('agent text')]);
      expect(pane.turns[1]).not.toContain('half');
    },
    15_000,
  );

  describe('the card of the phone', () => {
    it('answers its question once, and a second answer is refused', async () => {
      const { card } = openQuestion();
      const results = await Promise.all([card(), card()]);
      expect(results.filter(({ result }) => result)).toEqual([
        expect.objectContaining({ result: { status: 'sent' } }),
      ]);
      expect(pane.answers).toEqual(['Escape']);
      expect(pane.turns).toEqual([expect.stringContaining('Color → Red')]);
      expect(isOpen()).toBe(false);
      expect((await card()).error).toBeDefined();
      expect(pane.turns).toHaveLength(1);
    });

    it('writes nothing into a permission prompt and works again after it', async () => {
      const { card } = openQuestion();
      pane.prompt = 'permission prompt';
      expect((await card()).result).toEqual({ status: 'failed' });
      expect(pane.writes).toEqual([]);
      pane.prompt = 'input needed';
      expect((await card()).result).toEqual({ status: 'sent' });
      expect(pane.turns).toEqual([expect.stringContaining('Color → Red')]);
    });

    describe('after its Escape', () => {
      const ESCAPE = '<Escape>';
      const TEXT = expect.stringContaining('Color → Red');
      /** Claude writes the end of the turn into its transcript, and DevChain reads it. */
      const readTurnEnd = () => {
        const signal: SessionTranscriptTurnSignal = {
          sessionId,
          providerName: 'claude',
          turn: { open: false, atMs: Date.now() },
          grew: true,
        };
        api.app.get(EventEmitter2).emit(SESSION_TRANSCRIPT_TURN_SIGNAL, signal);
      };
      const afterEscape = (run: () => unknown) => {
        pane.onKey = (key) => {
          if (key === 'Escape') run();
        };
      };
      const afterText = (run: () => unknown) => {
        pane.onPaste = () => run();
      };
      const places: Array<[string, typeof afterEscape, unknown[]]> = [
        ['before the text', afterEscape, [ESCAPE]],
        ['between the text and the Enter', afterText, [ESCAPE, TEXT]],
      ];

      it.each(places)(
        'continues when Claude records the reply’s own Escape %s',
        async (_name, at) => {
          const { card } = openQuestion();
          at(() =>
            api.app.get(EventEmitter2).emit(SESSION_TRANSCRIPT_TURN_SIGNAL, {
              sessionId,
              providerName: 'claude',
              grew: true,
              turn: { open: true, atMs: Date.now() },
              questionResult: { toolUseId: 'question-1', rejected: true },
            } satisfies SessionTranscriptTurnSignal),
          );
          expect((await card()).result).toEqual({ status: 'sent' });
          expect(isOpen()).toBe(false);
          expect(pane.writes).toEqual([ESCAPE, TEXT, '<Enter>']);
        },
      );

      it.each(places)('goes on when the turn ends %s', async (_name, at) => {
        const { card } = openQuestion();
        const wasOpen: boolean[] = [];
        at(() => {
          readTurnEnd();
          wasOpen.push(isOpen());
        });
        expect((await card()).result).toEqual({ status: 'sent' });
        expect(wasOpen).toEqual([false]);
        expect(pane.writes).toEqual([ESCAPE, TEXT, '<Enter>']);
        expect(pane.turns).toEqual([TEXT]);
      });

      const openNext = () => openQuestion('question-2');
      it.each<[string, () => unknown]>([
        ['was answered', () => pending.clearByToolUseId(sessionId, 'question-1', 'answered')],
        ['was replaced', openNext],
        [
          'ended with its turn and the next one opened',
          () => {
            readTurnEnd();
            openNext();
          },
        ],
        ['ended with the session', () => pending.clearBySession(sessionId)],
        ['lost its terminal', () => api.app.get(TerminalSessionRegistry).dispose(sessionId)],
      ])('stops when the question %s', async (_name, change) => {
        const { card } = openQuestion();
        afterEscape(change);
        expect((await card()).result).toEqual({ status: 'uncertain' });
        expect(pane.writes).toEqual([ESCAPE]);
      });

      it.each(places)('stops for a permission prompt that shows %s', async (_name, at, writes) => {
        const { card } = openQuestion();
        at(() => {
          readTurnEnd();
          pane.prompt = 'permission prompt';
        });
        expect((await card()).result).toEqual({ status: 'uncertain' });
        expect(pane.writes).toEqual(writes);
        expect(pane.prompt).toBe('permission prompt');
      });

      describe.each(['time limit', 'no matching process'] as const)(
        'when the state cannot be read: %s',
        (failure) => {
          it('writes nothing at the first request, and a second try arrives', async () => {
            const { card } = openQuestion();
            pane.onStateRequest = (request) => (request === 1 ? failure : undefined);
            expect((await card()).result).toEqual({ status: 'failed' });
            expect([pane.writes, isOpen()]).toEqual([[], true]);
            expect((await card()).result).toEqual({ status: 'sent' });
            expect(pane.turns).toEqual([TEXT]);
          });

          it.each([
            [2, 'open', [ESCAPE]],
            [2, 'closed', [ESCAPE]],
            [3, 'open', [ESCAPE, TEXT]],
            [3, 'closed', [ESCAPE, TEXT]],
          ])('stops at request %i with the question still %s', async (at, question, writes) => {
            const { card } = openQuestion();
            if (question === 'closed') afterEscape(readTurnEnd);
            pane.onStateRequest = (request) => (request === at ? failure : undefined);
            expect((await card()).result).toEqual({ status: 'uncertain' });
            expect(pane.writes).toEqual(writes);
            expect(isOpen()).toBe(question === 'open');
          });
        },
      );

      it('goes before the message that waited for the question', async () => {
        const { card } = openQuestion();
        await agentMessage('agent text');
        expect(pane.writes).toEqual([]);
        afterEscape(readTurnEnd);
        expect((await card()).result).toEqual({ status: 'sent' });
        await until(() => count('agent text') > 0);
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(pane.turns).toEqual([TEXT, expect.stringContaining('agent text')]);
      }, 15_000);
    });

    it('writes nothing when the turn ends before its Escape', async () => {
      const { card } = openQuestion();
      pane.onStateRequest = () => {
        api.app.get(PendingAskUserQuestionService).endMainTurn(sessionId, 'hook', Date.now());
      };
      expect((await card()).result).toEqual({ status: 'failed' });
      expect([pane.writes, isOpen()]).toEqual([[], false]);
      expect((await card()).error).toBeDefined();
      expect(pane.writes).toEqual([]);
    });

    it('is the one answer when a chat and an agent message come at the same time', async () => {
      const { card } = openQuestion();
      const [chat, answered] = await Promise.all([
        phoneChat('chat text'),
        card(),
        agentMessage('agent text'),
      ]);
      expect(answered.result).toEqual({ status: 'sent' });
      await until(() => count('agent text') === 1);
      expect(pane.answers).toEqual(['Escape']);
      expect([count('Color → Red'), count('agent text')]).toEqual([1, 1]);
      expect(count('chat text')).toBe(chat.error ? 0 : 1);
    }, 15_000);
  });

  it.each(['phone', 'page'])(
    'ends a typed log answer submitted by the %s before the next agent message',
    async (source) => {
      const path = join(api.rootDir, sessionId + '.jsonl');
      api.sqlite
        .prepare(
          "UPDATE sessions SET provider_name_at_launch='copilot', transcript_path=? WHERE id=?",
        )
        .run(path, sessionId);
      const append = (type: string, data: object) =>
        appendFileSync(
          path,
          JSON.stringify({ type, data, timestamp: new Date().toISOString() }) + '\n',
        );
      append('session.start', { sessionId });
      append('tool.execution_start', {
        toolName: 'ask_user',
        toolCallId: 'one',
        arguments: { message: 'Your answer?' },
      });
      const read = () => api.app.get(ProviderPromptPort).read({ name: 'open-prompt' }, 2345);
      expect(await read()).toMatchObject({ kind: 'waiting' });
      if (source === 'phone')
        expect(await agentMessage('agent text')).toMatchObject({ status: 'queued' });
      const draft = () => api.app.get(HumanPromptStateService).getState('open-prompt').phase;
      pane.prompt = 'input needed';
      await pageInput({ data: 'my own words', ttyMode: true });
      expect(draft()).toBe('draft_active');
      pane.prompt = 'input needed';
      if (source === 'phone')
        expect((await phone('terminal.sendKey', { sessionId, key: 'Enter' })).result).toEqual({
          ok: true,
        });
      else await pageInput({ data: '\r', ttyMode: true });
      expect(pane.answers).toEqual(['my own words', 'Enter']);
      append('tool.execution_complete', { toolCallId: 'one' });
      await read();
      await until(() => draft() === 'inactive');
      expect(draft()).toBe('inactive');
      if (source === 'page') await agentMessage('agent text');
      await until(() => count('agent text') === 1);
      expect(count('agent text')).toBe(1);
    },
    20000,
  );

  function loggedPicker() {
    const path = join(api.rootDir, sessionId + '.jsonl');
    api.sqlite
      .prepare(
        "UPDATE sessions SET provider_name_at_launch='copilot', transcript_path=? WHERE id=?",
      )
      .run(path, sessionId);
    const append = (type: string, data: object) =>
      appendFileSync(
        path,
        JSON.stringify({ type, data, timestamp: new Date().toISOString() }) + '\n',
      );
    const ask = (toolCallId: string) =>
      append('tool.execution_start', {
        toolName: 'ask_user',
        toolCallId,
        arguments: { message: 'Your answer?' },
      });
    const read = () => api.app.get(ProviderPromptPort).read({ name: 'open-prompt' }, 2345);
    const details = async () => {
      const response = await api.app.inject({
        method: 'GET',
        url: '/api/sessions/pools',
        query: { projectId },
      });
      return response.json().pools[0];
    };
    const release = (logPromptIds: string[], draftWarningShown?: boolean) =>
      api.app.inject({
        method: 'POST',
        url: `/api/sessions/pools/${agentId}/release-human-hold`,
        payload: { projectId, menuWarningShown: true, logPromptIds, draftWarningShown },
      });
    append('session.start', { sessionId });
    return {
      ask,
      read,
      details,
      release,
      end: (toolCallId: string) => append('tool.execution_complete', { toolCallId }),
    };
  }

  it.each(['page', 'phone'])(
    'follows consecutive pickers through the %s without using an old answer for the next',
    async (source) => {
      const { ask, read, end, details } = loggedPicker();
      const keys: Record<string, string> = { Down: '\x1b[B', Enter: '\r', Escape: '\x1b' };
      const press = async (key: string) => {
        pane.prompt = 'input needed';
        if (source === 'phone' && key !== 'words') {
          await new Promise((resolve) => setTimeout(resolve, 160));
          expect((await phone('terminal.sendKey', { sessionId, key })).result).toEqual({
            ok: true,
          });
        } else await pageInput({ data: keys[key] ?? key, ttyMode: true });
      };
      const sequences = [
        ['1'],
        ['Down', 'Enter'],
        ['words', 'Escape'],
        ['Enter', 'words', 'Enter'],
        ['words', 'Enter', 'words', 'Enter'],
      ];
      ask('0');
      expect(await agentMessage('protected')).toMatchObject({ status: 'queued' });
      for (const [i, sequence] of sequences.entries()) {
        for (const key of sequence) await press(key);
        const [old] = (await details()).logPromptIds;
        end(String(i));
        if (i + 1 < sequences.length) ask(String(i + 1));
        await read();
        if (i + 1 < sequences.length) {
          expect((await details()).logPromptIds).not.toContain(old);
          expect(count('protected')).toBe(0);
        }
      }
      await until(() => count('protected') === 1);
      expect(count('protected')).toBe(1);
    },
    20000,
  );

  it.each(['page', 'phone'])(
    'keeps text after an answer on the %s and requires both warnings for the next picker',
    async (source) => {
      const { ask, read, end, details, release } = loggedPicker();
      ask('A');
      expect(await agentMessage('protected')).toMatchObject({ status: 'queued' });
      pane.prompt = 'input needed';
      if (source === 'phone')
        expect((await phone('terminal.sendKey', { sessionId, key: 'Enter' })).result).toEqual({
          ok: true,
        });
      else await pageInput({ data: '\r', ttyMode: true });
      pane.prompt = 'input needed';
      await pageInput({ data: 'new words', ttyMode: true });
      pane.prompt = 'input needed';
      if (source === 'phone') {
        await new Promise((resolve) => setTimeout(resolve, 160));
        expect((await phone('terminal.sendKey', { sessionId, key: 'Escape' })).result).toEqual({
          ok: true,
        });
      } else await pageInput({ data: '\x1b', ttyMode: true });
      end('A');
      await read();
      expect(await details()).toMatchObject({ holdReason: 'human_draft' });
      ask('B');
      await read();
      const both = await details();
      expect(both).toMatchObject({
        hasDraft: true,
        holdReason: 'terminal_menu',
        logPromptIds: [expect.any(String)],
      });
      const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 31000);
      expect((await release(both.logPromptIds)).statusCode).toBe(409);
      expect((await release(both.logPromptIds, true)).statusCode).toBe(201);
      // Advance the release deadline only. The send-gap clock is shared with the next session.
      now.mockRestore();
      await until(() => count('protected') === 1);
      expect(count('protected')).toBe(1);
    },
    15000,
  );

  it('holds behind a confirmed Claude permission on a failed read and still allows personal keys', async () => {
    const request = pending.requestPermission({ sessionId, subagent: null, tool: 'Bash' })!;
    pending.openPermission(sessionId, request.requestId);
    pane.isUnreadable = true;
    pane.prompt = 'permission prompt';
    expect((await phoneChat('chat')).error).toMatchObject({ data: { code: NOT_CLEAR } });
    expect((await webChat('web')).statusCode).toBe(409);
    expect((await operatorKey('keys', { key: 'Down' })).statusCode).toBe(409);
    const screen = await api.app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/screen`,
      query: { projectId },
    });
    expect(
      (await operatorKey('keys', { key: 'Enter', screenToken: screen.json().screenToken })).json(),
    ).toMatchObject({ reason: 'prompt_open' });
    expect(await agentMessage('agent text')).toMatchObject({ status: 'queued' });
    expect(api.app.get(SessionsMessagePoolService).getPoolDetails()[0]).toMatchObject({
      holdReason: 'provider_prompt',
    });
    expect(pane.writes).toEqual([]);
    pane.isUnreadable = false;
    await pageInput({ data: '\x1b', ttyMode: true });
    expect(pane.answers).toEqual(['Escape']);
    await until(() => count('agent text') === 1);
    expect(count('agent text')).toBe(1);
  }, 15000);

  it('lets messages and operator keys through a never-confirmed Claude permission on an unknown state', async () => {
    const request = pending.requestPermission({ sessionId, subagent: null, tool: 'Bash' })!;
    pending.openPermission(sessionId, request.requestId, true);
    pane.isUnreadable = true;
    expect((await webChat('web')).statusCode).toBe(201);
    expect(await agentMessage('agent text')).toMatchObject({ status: 'delivered' });
    expect((await operatorKey('keys', { key: 'Down' })).statusCode).toBe(200);
  });

  it.each(['release-human-hold', 'force-deferred'])(
    'keeps %s unavailable to every operator dispatcher',
    (action) => {
      const route = `/api/sessions/pools/:agentId/${action}`;
      const inventory = api.app.get(ControllerRouteInventory).listRoutes();
      expect(inventory.find((item) => item.path === route && item.method === 'POST')).toMatchObject(
        {
          classification: 'excluded',
          exclusion: { reason: 'human-only' },
        },
      );
      expect(
        api.app
          .get(OperationCatalog)
          .list()
          .some((item) => item.path === route),
      ).toBe(false);
    },
  );

  it('refuses a chat for a question older than 30 minutes', async () => {
    openQuestion();
    pane.isUnreadable = true;
    const now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now + 31 * 60_000);
    expect(pending.getBySession(sessionId)).toEqual([]);
    expect((await webChat('late')).json()).toMatchObject({ code: NOT_CLEAR });
    expect(pane.writes).toEqual([]);
    pending.clearByToolUseId(sessionId, 'question-1', 'answered');
    pane.prompt = undefined;
    expect((await webChat('late')).statusCode).toBe(201);
    expect(count('late')).toBe(1);
  });

  describe('a key of the operator', () => {
    const KINDS = [
      'permission prompt',
      'input needed',
      'sandbox request',
      'worker request',
      'other',
    ] as const;
    const readToken = async () => {
      const response = await api.app.inject({
        method: 'GET',
        url: `/api/sessions/${sessionId}/screen`,
        query: { projectId },
      });
      return response.json<{ screenToken: string }>().screenToken;
    };
    const ways: Array<[string, () => ReturnType<typeof operatorKey>]> = [
      ['without a token', () => operatorKey('keys', { key: 'Down' })],
      [
        'with a token',
        async () => operatorKey('keys', { key: 'Down', screenToken: await readToken() }),
      ],
      [
        'as a control key',
        async () => operatorKey('control-keys', { key: 'ctrl+c', screenToken: await readToken() }),
      ],
    ];

    describe.each(ways)('%s', (_way, press) => {
      const expectRefused = async () => {
        const response = await press();
        const { code, reason, message } = response.json();
        expect(code ?? reason).toMatch(/^prompt_open$/i);
        expect(response.statusCode).toBe(code ? 409 : 200);
        expect(message).toContain('Tell the user');
        expect(response.body).not.toContain('Secret');
        expect(pane.writes).toEqual([]);
      };

      it.each(KINDS)('is refused for: %s', async (kind) => {
        pane.prompt = kind;
        await expectRefused();
      });

      it('is refused for a known question when the state is unknown', async () => {
        openQuestion();
        pane.isUnreadable = true;
        await expectRefused();
      });

      it.each<[string, () => unknown]>([
        ['a menu that a person opened', () => (pane.prompt = 'dialog open')],
        ['no prompt', () => undefined],
        ['an unknown state', () => (pane.isUnreadable = true)],
      ])('goes out for %s', async (_name, prepare) => {
        prepare();
        expect((await press()).statusCode).toBe(200);
        expect(pane.writes).toHaveLength(1);
      });
    });
  });

  it.each(['permission prompt', 'input needed', 'dialog open'] as const)(
    'lets each key of a person through: %s',
    async (kind) => {
      const keys: Array<() => Promise<unknown>> = [
        () => phone('terminal.sendKey', { sessionId, key: 'Down' }),
        () => pageInput({ data: 'y', ttyMode: true }),
        () => pageInput({ data: '\x1b' }),
      ];
      for (const press of keys) {
        const before = pane.answers.length;
        pane.prompt = kind;
        // The phone allows one key in 150 ms.
        await new Promise((resolve) => setTimeout(resolve, 160));
        await press();
        expect(pane.answers).toHaveLength(before + 1);
      }
    },
  );

  describe('Claude hook scripts', () => {
    const SECRET = 'SECRET-TOKEN';
    let origin: string;
    let script: string;

    beforeAll(async () => {
      await api.app.listen(0, '127.0.0.1');
      origin = await api.app.getUrl();
      await api.app.get(HooksConfigService).ensureHooksConfig(api.rootDir);
      script = join(api.rootDir, '.claude', 'hooks', 'devchain-relay.sh');
    });

    /** Runs the script as Claude does. It returns before DevChain has the hook. */
    async function hook(hook_event_name: string, fields: object = {}, url = origin) {
      const running = promisify(execFile)('bash', [script], {
        env: {
          ...process.env,
          DEVCHAIN_HOOK_PROVIDER: 'claude',
          DEVCHAIN_API_URL: url,
          DEVCHAIN_TMUX_SESSION_NAME: 'open-prompt',
          DEVCHAIN_PROJECT_ID: projectId,
          DEVCHAIN_AGENT_ID: agentId,
          DEVCHAIN_SESSION_ID: sessionId,
        },
      });
      running.child.stdin!.end(
        JSON.stringify({ hook_event_name, session_id: 'claude', ...fields }),
      );
      expect((await running).stdout).toBe('');
    }
    it('sends the phone choice through the hook and holds chat and queued input until the end', async () => {
      const { card } = openQuestion();
      const entry = pending.getOpenQuestion(sessionId)!;
      const fields = { tool_name: 'AskUserQuestion', tool_input: { questions: entry.questions } };
      const running = promisify(execFile)(
        'bash',
        [join(api.rootDir, 'claude-hooks', 'devchain-question-answer.sh')],
        {
          env: {
            PATH: process.env.PATH,
            HOME: api.rootDir,
            DEVCHAIN_API_URL: origin,
            DEVCHAIN_SESSION_ID: sessionId,
          },
        },
      );
      running.child.stdin!.end(
        JSON.stringify({ ...fields, hook_event_name: 'PermissionRequest', session_id: 'claude' }),
      );
      await until(() => entry.hook === 'waiting');
      expect((await phoneChat('chat text')).error?.data).toMatchObject({ code: NOT_CLEAR });
      await agentMessage('agent text');
      const reply = card();
      const { answers } = JSON.parse((await running).stdout).hookSpecificOutput.decision
        .updatedInput;
      expect(answers).toEqual({ 'Secret question': 'Red' });
      expect(pane.writes).toEqual([]);
      pane.prompt = undefined;
      await hook('PostToolUse', {
        ...fields,
        tool_use_id: entry.toolUseId,
        tool_response: { answers },
      });
      expect((await reply).result).toEqual({ status: 'sent' });
      await until(() => count('agent text') === 1);
      expect(pane.answers).toEqual([]);
      expect(pane.turns).toEqual([expect.stringContaining('agent text')]);
    }, 15000);

    const askPermission = (agent: object = {}, url?: string) =>
      hook(
        'PermissionRequest',
        { ...agent, tool_name: 'Bash', tool_input: { command: `curl -H ${SECRET}` } },
        url,
      );
    const list = async () => {
      const response = await api.app.inject({
        method: 'GET',
        url: `/api/projects/${projectId}/questions`,
      });
      expect(response.body).not.toContain(SECRET);
      return response.json<{ items: Array<{ requestId: string; createdAt: number }> }>().items;
    };
    const untilListed = async (length: number, ms = 7000) => {
      const deadline = Date.now() + ms;
      while ((await list()).length !== length && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 50));
      const items = await list();
      expect(items).toHaveLength(length);
      return items;
    };
    const subagent = { agent_id: 'sub-1', agent_type: 'Explore' };

    it('show the wait of a sub-agent after the turn of its parent, until it stops', async () => {
      await hook('UserPromptSubmit');
      await hook('Stop');
      const askedAt = Date.now();
      pane.prompt = 'permission prompt';
      await askPermission(subagent);
      const [item] = await untilListed(1);
      expect(item).toMatchObject({
        kind: 'permission',
        source: 'native',
        tool: 'Bash',
        subagent: { id: 'sub-1', type: 'Explore' },
        uncertain: false,
      });
      expect(item.createdAt).toBeGreaterThanOrEqual(askedAt);
      expect(item.createdAt - askedAt).toBeLessThan(1000);

      await agentMessage('agent text');
      await hook('UserPromptSubmit');
      await hook('Stop');
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(await list()).toMatchObject([{ requestId: item.requestId }]);
      expect(pane.writes).toEqual([]);

      await hook('SubagentStop', subagent);
      await untilListed(0);
      // Its end releases nothing. Only the state of Claude does.
      expect(pane.writes).toEqual([]);
      pane.prompt = undefined;
      await hook('Stop');
      await until(() => count('agent text') === 1);
      expect(count('agent text')).toBe(1);
    }, 30_000);

    it('protects the real routes after a watcher failure and accepts only a human warning for the current marks', async () => {
      pane.prompt = 'permission prompt';
      await askPermission(subagent);
      const [entry] = await untilListed(1);
      expect(entry).toMatchObject({ uncertain: false });
      pane.isUnreadable = true;
      const terminal = api.app.get(TerminalSessionRegistry).get(sessionId)!;
      terminal.pushFrame('output');
      await until(() => pending.getOpenPermissions(sessionId)[0]?.uncertain === true);
      expect(await list()).toMatchObject([{ requestId: entry.requestId, uncertain: true }]);
      expect((await phoneChat('chat')).error).toMatchObject({ data: { code: NOT_CLEAR } });
      expect((await operatorKey('keys', { key: 'Down' })).statusCode).toBe(409);
      const screen = await api.app.inject({
        method: 'GET',
        url: `/api/sessions/${sessionId}/screen`,
        query: { projectId },
      });
      expect(
        (
          await operatorKey('keys', { key: 'Enter', screenToken: screen.json().screenToken })
        ).json(),
      ).toMatchObject({ reason: 'prompt_open' });
      expect(await agentMessage('protected')).toMatchObject({ status: 'queued' });
      const pools = await api.app.inject({
        method: 'GET',
        url: '/api/sessions/pools',
        query: { projectId },
      });
      const marks = [{ requestId: entry.requestId, requests: 1 }];
      expect(pools.json().pools).toMatchObject([
        { holdReason: 'provider_prompt', permissionMarks: marks },
      ]);
      const now = Date.now();
      jest.spyOn(Date, 'now').mockReturnValue(now + 31000);
      const release = (warning: object) =>
        api.app.inject({
          method: 'POST',
          url: `/api/sessions/pools/${agentId}/release-human-hold`,
          payload: { projectId, ...warning },
        });
      expect((await release({ permissionMarks: marks })).statusCode).toBe(409);
      expect((await release({ permissionWarningShown: true })).statusCode).toBe(409);
      expect(
        (
          await release({
            permissionWarningShown: true,
            permissionMarks: [{ requestId: entry.requestId, requests: 2 }],
          })
        ).statusCode,
      ).toBe(409);
      expect(pane.writes).toEqual([]);
      expect((await phone('terminal.sendKey', { sessionId, key: 'Escape' })).result).toEqual({
        ok: true,
      });
      expect(pane.answers).toEqual(['Escape']);
      expect(
        (await release({ permissionWarningShown: true, permissionMarks: marks })).statusCode,
      ).toBe(201);
      await until(() => count('protected') === 1);
      expect(count('protected')).toBe(1);
      expect(await list()).toMatchObject([{ requestId: entry.requestId, uncertain: true }]);
    }, 25000);

    it('do not stop Claude when DevChain cannot be reached, and show no prompt', async () => {
      pane.prompt = 'permission prompt';
      const startedAt = Date.now();
      await askPermission({}, 'http://127.0.0.1:9');
      expect(Date.now() - startedAt).toBeLessThan(2000);
      await agentMessage('agent text');
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect([await list(), pane.writes]).toEqual([[], []]);

      await askPermission();
      await untilListed(1);
    }, 15_000);

    it('delay no key and no message while DevChain asks for the state', async () => {
      const readScreen = async () =>
        (
          await api.app.inject({
            method: 'GET',
            url: `/api/sessions/${sessionId}/screen`,
            query: { projectId },
          })
        ).json<{ screenToken: string }>().screenToken;
      let release!: () => void;
      const before = pane.calls.length;
      pane.nextRequestGate = new Promise((resolve) => {
        release = resolve;
      });
      await askPermission(subagent);
      const isAsked = () => pane.nextRequestGate === undefined;
      const screenToken = await readScreen();
      await until(isAsked);
      expect([isAsked(), pane.calls.length > before]).toEqual([true, true]);

      const startedAt = Date.now();
      const guarded = await operatorKey('keys', { key: 'Down', screenToken });
      expect(guarded.statusCode).toBe(200);
      expect((await phone('terminal.sendKey', { sessionId, key: 'Enter' })).error).toBeUndefined();
      expect((await webChat('from web')).statusCode).toBe(201);
      expect(Date.now() - startedAt).toBeLessThan(4000);
      expect(pane.writes.join()).toMatch(/<Down>.*<Enter>.*from web/s);
      release();
    }, 15_000);

    it('open nothing in a restored session, and its own request opens a prompt', async () => {
      pane.prompt = 'permission prompt';
      await askPermission(subagent);
      const [old] = await untilListed(1);
      const registry = api.app.get(TerminalSessionRegistry);
      registry.dispose(sessionId);
      registry.create(sessionId, 'open-prompt');
      expect(await list()).toEqual([]);
      await askPermission(subagent);
      const [item] = await untilListed(1);
      expect(item.requestId).not.toBe(old.requestId);
    }, 20_000);
  });

  it('sends the text of the form to a shell in the foreground as before', async () => {
    openQuestion();
    pane.prompt = undefined;
    pane.foregroundGroup = '1234';
    await expect(formText('ls')).resolves.toMatchObject({ ok: true });
    expect(pane.turns).toEqual(['ls']);
    expect(pane.calls.some(({ argv }) => argv.includes('agents'))).toBe(false);
  });

  it('starts no program for another provider', async () => {
    api.sqlite
      .prepare("UPDATE sessions SET provider_name_at_launch = 'codex' WHERE id = ?")
      .run(sessionId);
    expect((await webChat('hello')).statusCode).toBe(201);
    await expect(formText('typed')).resolves.toMatchObject({ ok: true });
    expect((await operatorKey('keys', { key: 'Down' })).statusCode).toBe(200);
    expect(pane.turns).toHaveLength(2);
    expect(pane.calls.some(({ argv }) => argv.includes('agents'))).toBe(false);
  });
});
