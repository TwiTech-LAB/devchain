import { EventEmitter2 } from '@nestjs/event-emitter';
import type { TestingModule } from '@nestjs/testing';
import {
  appendFileSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  devinSessionStorePath,
  DEVIN_STORE_SESSIONS_DIR,
} from '../../../../common/devin-transcript-paths';
import { SESSION_LOG_SIGNAL } from '../../../events/signals/session-turn-signals';
import { PendingAskUserQuestionService } from '../../../hooks/services/pending-ask-user-question.service';
import { ProviderUsageAccountsService } from '../../../provider-usage/services/provider-usage-accounts.service';
import { QuestionsService } from '../../../questions/questions.service';
import { LaunchedProviderCliStore } from '../../../runtime-context-capture/launched-provider-cli.store';
import {
  compileHoldModule,
  FakePane,
  makeSession,
  PROJECT,
} from '../../../sessions/services/__test-utils__/prompt-hold-harness';
import { SessionsMessagePoolService } from '../../../sessions/services/sessions-message-pool.service';
import { SessionRowStore } from '../../../storage/sessions/session-row.store';
import { HumanPromptInputService } from '../human-prompt-input.service';
import { TerminalIOService } from '../terminal-io/terminal-io.service';
import { TerminalSessionRegistry } from '../terminal-session/terminal-session-registry';
import { PermissionPromptWatchService } from './permission-prompt-watch.service';
import { ProviderPromptPort } from './provider-prompt.port';
import { ProviderPromptService } from './provider-prompt.service';
import { SessionLogPromptsService } from './session-log-prompts.service';

const [, , , , call, red, , canceled, , , , , approved] = readFileSync(
  join(__dirname, '../../../session-reader/open-prompts/devin.jsonl'),
  'utf8',
)
  .trim()
  .split('\n');
const questionId = JSON.parse(call).node.message.tool_calls[0].id;
const permissionId = JSON.parse(approved).node.message.tool_call_id;
const started = Date.parse(JSON.parse(call).node.message.metadata.created_at);
const cursor = { x: 2, y: 1, visible: true };
const empty = { rows: ['────', '❭ \x1b[38;5;244mAsk Devin…\x1b[39m', '────'], cursor };
const question = { rows: ['Other', '↵ confirm · ? help me out · esc cancel'], cursor };
const permission = { rows: ['  Deny', '↵ confirm · esc cancel'], cursor };

// The real log, prompt store, terminal guard and queue must agree even between the hook and screen.
describe('Devin prompts before the first export', () => {
  const home = mkdtempDisposableSync(join(tmpdir(), 'devin-log-'));
  const original = process.env.HOME;
  const providerSessionId = 'one-colour';
  const root = join(
    devinSessionStorePath(home.path, PROJECT),
    DEVIN_STORE_SESSIONS_DIR,
    providerSessionId,
  );
  const path = join(root, 'log.jsonl');
  const session = {
    ...makeSession(),
    providerNameAtLaunch: 'devin',
    providerSessionId,
    transcriptPath: null,
  };
  const { agentId, id: sessionId } = session;
  const target = { name: session.tmuxSessionId };
  let module: TestingModule;
  let pane: FakePane;
  let store: PendingAskUserQuestionService;
  let questions: QuestionsService;
  let registry: TerminalSessionRegistry;
  let prompts: ProviderPromptPort;
  let pool: SessionsMessagePoolService;
  let reads: jest.SpiedFunction<ProviderPromptPort['read']>;
  const read = () => prompts.read(target, 2345);
  const list = async () => (await questions.list(PROJECT, 'User')).items;
  const send = () =>
    pool.enqueue(agentId, 'waiting', { source: 'peer', deferWhileHumanTyping: true });
  const wake = () => module.get(EventEmitter2).emit(SESSION_LOG_SIGNAL, { sessionId });
  const output = () => registry.get(sessionId)!.pushFrame('changed');
  const append = (row: string) => appendFileSync(path, row + '\n');
  const hook = (
    event: 'PreToolUse' | 'PostToolUse' | 'PermissionRequest',
    id = questionId,
    toolName = 'ask_user_question',
  ) => {
    expect(
      store.recordDevinPrompt({
        hookEventName: 'DevinPrompt',
        event,
        sessionId,
        providerSessionId,
        toolName,
        toolUseId: id,
        firedAtMs: Date.now(),
      }),
    ).toBe(true);
    wake();
  };
  // Allow actual filesystem reads to settle before the fake clock advances past their deadline.
  async function pass(ms: number) {
    for (let left = ms; left > 0; left -= 500) {
      await jest.advanceTimersByTimeAsync(Math.min(left, 500));
      while (reads.mock.results.length) {
        const pending = reads.mock.results.map((r) => r.value);
        reads.mockClear();
        await Promise.all(pending);
        await jest.advanceTimersByTimeAsync(0);
      }
    }
  }

  beforeAll(() => {
    process.env.HOME = home.path;
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'meta.json'), JSON.stringify({ id: providerSessionId }));
  });
  afterAll(() => {
    if (original === undefined) delete process.env.HOME;
    else process.env.HOME = original;
    home.remove();
  });
  beforeEach(async () => {
    jest.useFakeTimers({ now: started });
    writeFileSync(path, '');
    pane = new FakePane();
    pane.recorded = empty;
    module = await compileHoldModule({
      pane,
      getSession: () => session,
      getMarker: () => '❭',
      getPoolDelayMs: () => 1000,
      providers: [
        {
          provide: SessionRowStore,
          useValue: {
            getSession: () => session,
            getSessionProjectScope: () => ({
              sessionId,
              agentId,
              projectId: PROJECT,
              trackId: null,
            }),
            getRunningTerminalSession: () => ({
              sessionId,
              agentId,
              providerNameAtLaunch: 'devin',
            }),
          },
        },
        { provide: LaunchedProviderCliStore, useValue: {} },
        { provide: ProviderUsageAccountsService, useValue: {} },
        SessionLogPromptsService,
        PermissionPromptWatchService,
        { provide: ProviderPromptPort, useClass: ProviderPromptService },
      ],
    });
    await module.init();
    registry = module.get(TerminalSessionRegistry);
    registry.create(sessionId, target.name);
    store = module.get(PendingAskUserQuestionService);
    prompts = module.get(ProviderPromptPort);
    pool = module.get(SessionsMessagePoolService);
    questions = module.get(QuestionsService);
    reads = jest.spyOn(prompts, 'read');
  });
  afterEach(async () => {
    registry.dispose(sessionId);
    const closed = module.close();
    await pass(5000);
    await closed;
    jest.useRealTimers();
  });

  // The reader can finish while the same guard is still waiting for its tmux reply.
  async function delayFirstScreen() {
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => (release = resolve));
    const run = pane.run.bind(pane);
    pane.run = async (options) => {
      const result = await run(options);
      if (options.argv.includes('capture-pane')) {
        pane.run = run;
        await delayed;
      }
      return result;
    };
    const logs = jest.spyOn(module.get(SessionLogPromptsService), 'read');
    const first = read();
    await logs.mock.results[0].value;
    logs.mockRestore();
    return { first, release };
  }

  it.each([
    ['Canceled', 'result first', canceled],
    ['Red', 'result first', red],
    ['Canceled', 'publish first', canceled],
    ['Red', 'publish first', red],
  ] as const)(
    'settles an unhooked question with two overlapping reads (%s, %s)',
    async (answer, order, row) => {
      append(call);
      const { first, release } = await delayFirstScreen();
      await send();
      append(row);
      // Both reads started with no published request. In the second ordering the screen returns
      // while the other reader is awaiting filesystem I/O.
      const second = read();
      if (order === 'result first') await second;
      release();
      await first;
      const [item] = await list();
      if (order === 'publish first') expect(item.text).toBe('Pick a colour');
      await second;
      await pass(35000);
      expect({ open: (await list()).length, writes: pane.writes }).toEqual({
        open: 0,
        writes: [expect.stringContaining('waiting'), 'keys:Enter'],
      });
      if (item)
        expect(await questions.get(PROJECT, item.requestId, 'User')).toMatchObject({
          result: answer === 'Red' ? { text: 'Red' } : null,
        });
    },
  );

  it('recovers the consumed answer after the pane lookup for a successor fails', async () => {
    append(call);
    const { first, release } = await delayFirstScreen();
    append(red);
    append(call.replace(questionId, 'successor'));
    pane.failing = {
      times: 1,
      matches: (argv) => argv[1] === 'display-message' && !argv.includes('capture-pane'),
    };
    await read();
    release();
    await first;
    const [item] = await list();
    expect(item.text).toBe('Pick a colour');
    await read();
    const [remaining] = await list();
    expect(await questions.get(PROJECT, item.requestId, 'User')).toMatchObject({
      result: { text: 'Red' },
    });
    expect(remaining.requestId).not.toBe(item.requestId);
    append(canceled.replace(questionId, 'successor'));
    await send();
    await pass(35000);
    expect(await list()).toHaveLength(0);
    expect(pane.writes).toEqual([expect.stringContaining('waiting'), 'keys:Enter']);
  });

  it.each(['Red', 'own words', 'Escape'])(
    'shows a first-turn question and records %s after output',
    async (answer) => {
      append(call);
      pane.recorded = question;
      hook('PreToolUse');
      await pass(1000);
      const [item] = await list();
      expect(item).toMatchObject({
        text: 'Pick a colour',
        actions: [],
        answerBy: 'terminal',
        parts: [{ options: [{ label: 'Red' }, { label: 'Blue' }] }],
      });
      if (answer !== 'Escape')
        append(
          answer === 'Red' ? red : red.replace('["Red"]', '["Other"],"custom_text":"own words"'),
        );
      pane.recorded = empty;
      output();
      await pass(1500);
      expect(await list()).toHaveLength(0);
      expect(await questions.get(PROJECT, item.requestId, 'User')).toMatchObject(
        answer === 'Escape' ? { result: null } : { result: { text: answer } },
      );
    },
  );

  it.each(['answer', 'Escape', 'not asked'])(
    'checks the previous run against the screen on restore (%s)',
    async (mode) => {
      pane.sessionCreated = Math.floor(started / 1000) + 5;
      append(call);
      wake();
      await pass(1000);
      expect(await list()).toEqual([]);
      if (mode === 'not asked') {
        await send();
        await pass(3000);
        expect(pane.writes).toHaveLength(2);
        return;
      }
      pane.recorded = question;
      output();
      await pass(1500);
      const [item] = await list();
      expect(item.text).toBe('Pick a colour');
      await send();
      await pass(3000);
      expect(pane.writes).toEqual([]);
      if (mode === 'answer') append(red);
      pane.recorded = empty;
      output();
      await pass(35000);
      expect(await list()).toHaveLength(0);
      expect(await questions.get(PROJECT, item.requestId, 'User')).toMatchObject({
        result: mode === 'answer' ? { text: 'Red' } : null,
      });
      expect(pane.writes).toEqual([expect.stringContaining('waiting'), 'keys:Enter']);
    },
  );

  it('waits for the provider session binding and coalesces output until the picker closes', async () => {
    append(call);
    pane.recorded = question;
    const rows = module.get(SessionRowStore);
    const get = jest
      .spyOn(rows, 'getSession')
      .mockReturnValue({ ...rows.getSession(sessionId)!, providerSessionId: null });
    wake();
    await pass(500);
    expect(await list()).toHaveLength(0);
    get.mockRestore();
    module.get(EventEmitter2).emit('session.providerSessionId.discovered', {
      sessionId,
      providerName: 'devin',
      providerSessionId,
    });
    await pass(500);
    expect(await list()).toHaveLength(1);
    pane.recorded = empty;
    output();
    output();
    await pass(999);
    expect(await list()).toHaveLength(1);
    await pass(1);
    expect(await list()).toEqual([]);
    pane.recorded = question;
    append(call.replace(questionId, 'second'));
    output();
    await pass(5000);
    expect(await list()).toEqual([]);
    wake();
    await pass(500);
    expect(await list()).toHaveLength(1);
  });

  it('keeps a known question strict if the screen never returns', async () => {
    append(call);
    await read();
    const logs = module.get(SessionLogPromptsService);
    expect(logs.known(sessionId)).toEqual({ kind: 'waiting', prompt: 'input needed' });
    const run = pane.run.bind(pane);
    pane.run = (options) =>
      options.argv.includes('capture-pane') ? new Promise(() => undefined) : run(options);
    const pending = read();
    await jest.advanceTimersByTimeAsync(2001);
    expect(await pending).toMatchObject({ kind: 'waiting' });
    expect(await pending).not.toHaveProperty('fromScreen');
    const released = module.get(TerminalIOService).releaseHolds(target, {
      menuWarningShown: true,
      draftWarningShown: true,
      permissionWarningShown: true,
    });
    await jest.advanceTimersByTimeAsync(2001);
    expect(await released).toBe(false);
  });

  it('protects the screen when the log pane lookup hangs', async () => {
    append(call);
    pane.recorded = permission;
    const run = pane.run.bind(pane);
    pane.run = (options) =>
      options.argv[1] === 'display-message' && !options.argv.includes('capture-pane')
        ? new Promise(() => undefined)
        : run(options);
    const pending = read();
    await jest.advanceTimersByTimeAsync(2001);
    expect(await pending).toEqual({ kind: 'waiting', prompt: 'permission prompt' });
  });

  it('holds a delayed permission after the candidate expires until its menu opens and closes', async () => {
    hook('PermissionRequest', permissionId, 'exec');
    await send();
    await pass(8500);
    expect(store.listPermissionRequests(sessionId)).toEqual([]);
    expect(pane.writes).toEqual([]);
    pane.recorded = permission;
    await read();
    pane.recorded = empty;
    await pass(35000);
    expect(pane.writes).toEqual([expect.stringContaining('waiting'), 'keys:Enter']);
  });

  it('keeps a late answer after PostToolUse and reopens only a newer occurrence', async () => {
    append(call);
    hook('PreToolUse');
    await pass(1500);
    const [item] = await list();
    hook('PostToolUse');
    await pass(2000);
    expect(await list()).toEqual([]);
    append(call);
    append(red);
    wake();
    await pass(2000);
    expect(await questions.get(PROJECT, item.requestId, 'User')).toMatchObject({
      result: { text: 'Red' },
    });
    hook('PreToolUse');
    await pass(1500);
    const [repeat] = await list();
    expect(repeat.requestId).not.toBe(item.requestId);
    expect(repeat.toolUseId).not.toBe(item.toolUseId);
  });

  it('keeps a repeated question open although its last PostToolUse is less than a second older', async () => {
    append(call);
    append(call);
    append(red);
    wake();
    await pass(4300);
    hook('PostToolUse');
    await jest.advanceTimersByTimeAsync(930);
    hook('PreToolUse');
    // The menu is late, and each reading sees the old hook again.
    await pass(3000);
    expect(await list()).toHaveLength(1);
    await send();
    await pass(35000);
    expect(pane.writes).toEqual([]);
    expect(
      await module.get(TerminalIOService).releaseHolds(target, { menuWarningShown: true }),
    ).toBe(false);

    pane.recorded = question;
    await read();
    pane.recorded = empty;
    await pass(35000);
    expect(await list()).toEqual([]);
    expect(pane.writes).toEqual([expect.stringContaining('waiting'), 'keys:Enter']);
  });

  it.each(['getSession', 'getRunningTerminalSession'] as const)(
    'counts a hook that already arrived when %s fails',
    async (lookup) => {
      wake();
      await pass(100);
      expect((await read()).kind).toBe('clear');
      // The last reading is too fresh, so the hook starts none of its own yet.
      hook('PermissionRequest', permissionId, 'exec');
      pane.recorded = permission;
      const failure = jest.spyOn(module.get(SessionRowStore), lookup);
      failure.mockImplementation(() => {
        throw new Error('database is locked');
      });
      const io = module.get(TerminalIOService);
      const state = await read();
      expect(state).toMatchObject({ kind: 'waiting' });
      expect(state).not.toHaveProperty('fromScreen');
      const warned = {
        menuWarningShown: true,
        draftWarningShown: true,
        permissionWarningShown: true,
      };
      // Release can also stop with the error of the lookup. It must not succeed.
      expect(await io.releaseHolds(target, warned).catch(() => false)).toBe(false);

      // The delayed reading runs from a timer, and a takeover calls the service directly.
      await pass(1500);
      expect(() => module.get(SessionLogPromptsService).onLog({ sessionId })).not.toThrow();
      await pass(1500);
      expect((await read()).kind).toBe('waiting');
      expect(pane.writes).toEqual([]);
      failure.mockRestore();
    },
  );

  it.each(['missing', 'cut'])(
    'keeps a delayed question through a %s log until a proven end',
    async (mode) => {
      append(call);
      hook('PreToolUse');
      await pass(1000);
      if (mode === 'missing') unlinkSync(path);
      else writeFileSync(path, '');
      await send();
      await pass(9000);
      expect(pane.writes).toEqual([]);
      if (mode === 'missing') hook('PostToolUse');
      else {
        pane.recorded = question;
        output();
        await pass(1500);
        pane.recorded = empty;
        output();
      }
      await pass(35000);
      expect(await list()).toEqual([]);
      expect(pane.writes).toEqual([expect.stringContaining('waiting'), 'keys:Enter']);
    },
  );

  it('checks the log again after the box replaces a question', async () => {
    append(call);
    pane.recorded = question;
    await read();
    const [item] = await list();
    const run = pane.run.bind(pane);
    pane.run = async (options) => {
      if (options.argv.includes('capture-pane')) {
        append(red);
        pane.run = run;
      }
      return run(options);
    };
    pane.recorded = empty;
    await read();
    expect(await questions.get(PROJECT, item.requestId, 'User')).toMatchObject({
      result: { text: 'Red' },
    });
  });

  it('waits for the exact result of an automatically approved permission', async () => {
    hook('PermissionRequest', permissionId, 'exec');
    await send();
    await pass(8500);
    expect(pane.writes).toEqual([]);
    append(approved);
    wake();
    await pass(35000);
    expect(pane.writes).toEqual([expect.stringContaining('waiting'), 'keys:Enter']);
  });

  it('shows successive permission tools and closes each from the screen alone', async () => {
    pane.recorded = permission;
    hook('PermissionRequest', 'a', 'exec');
    await pass(1200);
    const [first] = await list();
    expect(first).toMatchObject({
      kind: 'permission',
      tool: 'exec',
      answerBy: 'terminal',
      actions: [],
    });
    hook('PermissionRequest', 'b', 'write');
    await pass(1500);
    const [second] = await list();
    expect(second).toMatchObject({ tool: 'write' });
    expect(second.requestId).not.toBe(first.requestId);
    pane.recorded = empty;
    output();
    await pass(6500);
    expect(await list()).toEqual([]);
  });

  it('does not submit a human draft when a log answer arrives', async () => {
    const input = module.get(HumanPromptInputService);
    const io = module.get(TerminalIOService);
    await input.run(registry.get(sessionId)!, { kind: 'text', characterCount: 5 }, () =>
      io.sendLiteralText(target, 'draft'),
    );
    append(call);
    pane.recorded = question;
    await read();
    await input.run(
      registry.get(sessionId)!,
      {
        kind: 'control',
        tmuxKey: 'Enter',
        expectedGeneration: input.observe(target.name),
        providerName: 'devin',
      },
      () => io.sendControl(target, ['Enter']),
    );
    append(red);
    pane.recorded = { rows: ['────', '❭ draft', '────'], cursor };
    wake();
    await send();
    await pass(35000);
    expect(await list()).toEqual([]);
    expect(pane.writes).toEqual(['keys:-l -- draft', 'keys:Enter']);
  });

  it('discards a hook without a log entry when the terminal alone is replaced', async () => {
    hook('PreToolUse');
    await pass(500);
    expect(await list()).toHaveLength(0);
    expect((await read()).kind).toBe('waiting');
    registry.dispose(sessionId);
    registry.create(sessionId, target.name);
    expect(store.getDevinHooks(sessionId)).toBeUndefined();
    expect((await read()).kind).toBe('clear');
  });

  it.each(['session.stopped', 'session.crashed'])(
    'does not carry an open call over %s and a restore with the same IDs',
    async (event) => {
      append(call);
      hook('PreToolUse');
      await pass(1000);
      expect(await list()).toHaveLength(1);
      const stopped = module
        .get(EventEmitter2)
        .emitAsync(event, { sessionId, sessionName: target.name });
      await pass(1);
      await stopped;
      expect(store.getDevinHooks(sessionId)).toBeUndefined();
      registry.dispose(sessionId);
      registry.create(sessionId, target.name);
      pane.sessionCreated = Math.floor(started / 1000) + 5;
      expect(store.getDevinHooks(sessionId)).toBeUndefined();
      expect((await read()).kind).toBe('clear');
      expect(await list()).toHaveLength(0);
    },
  );
});
