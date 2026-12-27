import { EventEmitter2 } from '@nestjs/event-emitter';
import type { TestingModule } from '@nestjs/testing';
import { appendFileSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SESSION_LOG_SIGNAL } from '../../events/signals/session-turn-signals';
import { SessionRowStore } from '../../storage/sessions/session-row.store';
import { QuestionsService } from '../../questions/questions.service';
import { SessionLogPromptsService } from '../../terminal/services/provider-prompt/session-log-prompts.service';
import { PendingAskUserQuestionService } from '../../hooks/services/pending-ask-user-question.service';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import { CodexAdapter } from '../../providers/adapters/codex.adapter';
import { HumanPromptInputService } from '../../terminal/services/human-prompt-input.service';
import { HumanPromptStateService } from '../../terminal/services/human-prompt-state.service';
import { ProviderPromptPort } from '../../terminal/services/provider-prompt/provider-prompt.port';
import { ProviderPromptService } from '../../terminal/services/provider-prompt/provider-prompt.service';
import codexFields from '../../terminal/services/terminal-io/__fixtures__/codex-fields.json';
import codexScreens from '../../terminal/services/terminal-io/__fixtures__/codex-screens.json';
import { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import { TerminalSessionRegistry } from '../../terminal/services/terminal-session/terminal-session-registry';
import {
  compileHoldModule,
  FakePane,
  makeSession,
  PROJECT,
  SECOND,
  type RecordedScreen,
} from './__test-utils__/prompt-hold-harness';
import type { EnqueueOptions } from './message-pool.types';
import { createLaunchPipelineHarness } from './session-runtime/__test-utils__/pipeline-harness';
import { SessionsMessagePoolService } from './sessions-message-pool.service';

const MINUTE = 60 * SECOND;
const recorded = (name: string): RecordedScreen =>
  codexScreens.find((s) => s.version === '0.180.0' && s.screen === name)!;
const field = (name: string, size = '120x40'): RecordedScreen => {
  const { styled, cursor } = codexFields.find(
    (s) => s.version === '0.180.0' && s.size === size && s.name === name,
  )!;
  return { rows: styled.split('\n'), cursor };
};
const IDLE = recorded('idle');
const PLAN = recorded('plan approval');
const QUESTION = recorded('question');
const BLANK: RecordedScreen = { rows: ['', '', ''], cursor: { x: 0, y: 0, visible: true } };

/**
 * Layer: backend integration. The queue, the prompt state, the terminal service and the reader of
 * the screen are real, because only together they decide if a message reaches a menu. Only tmux is
 * a fake. Its screens are captures of the real Codex.
 */
describe('messages while Codex shows a menu', () => {
  const target = { name: 'pane-1' };
  let module: TestingModule;
  let pane: FakePane;
  let pool: SessionsMessagePoolService;
  let io: TerminalIOService;
  let registry: TerminalSessionRegistry;
  let prompt: HumanPromptInputService;
  let prompts: HumanPromptStateService;
  let journal: ProjectChangeJournal;
  let session: ReturnType<typeof makeSession>;
  let generation: string;
  const directory = mkdtempDisposableSync(join(tmpdir(), 'codex-hold-'));
  const path = join(directory.path, 'events.jsonl');
  const [header, start, call, output] = readFileSync(
    join(__dirname, '../../session-reader/open-prompts/codex.jsonl'),
    'utf8',
  ).split('\n');
  let reads: jest.SpiedFunction<SessionLogPromptsService['read']> | undefined;
  const bind = () => {
    Object.assign(session, {
      transcriptPath: path,
      providerSessionId: JSON.parse(header).payload.id,
    });
    writeFileSync(path, header + '\n' + start + '\n');
    reads = jest.spyOn(module.get(SessionLogPromptsService), 'read');
  };
  const ask = () => appendFileSync(path, call + '\n');
  const finish = () => appendFileSync(path, output + '\n');
  const refresh = () =>
    module.get(SessionLogPromptsService).read(session.id, new AbortController().signal);
  afterAll(() => directory.remove());

  beforeEach(async () => {
    jest.useFakeTimers();
    pane = new FakePane();
    pane.recorded = IDLE;
    session = makeSession();
    const findSession = (name: string) =>
      session.status === 'running' && session.tmuxSessionId === name
        ? { sessionId: session.id, agentId: session.agentId, providerNameAtLaunch: 'codex' }
        : null;
    const rows = {
      getRunningTerminalSession: findSession,
      getSession: () => ({ ...session, providerNameAtLaunch: 'codex' }),
      getSessionProjectScope: () => ({
        projectId: PROJECT,
        agentId: session.agentId,
        trackId: null,
      }),
    };
    module = await compileHoldModule({
      pane,
      getSession: () => session,
      getMarker: () => '›',
      getPoolDelayMs: () => SECOND,
      providers: [
        { provide: SessionRowStore, useValue: rows },
        SessionLogPromptsService,
        {
          provide: ProviderPromptPort,
          inject: [PendingAskUserQuestionService, SessionLogPromptsService],
          useFactory: (questions: PendingAskUserQuestionService, logs: SessionLogPromptsService) =>
            new ProviderPromptService(
              pane,
              rows as never,
              {} as never,
              {} as never,
              questions,
              logs,
            ),
        },
      ],
    });
    await module.init();
    pool = module.get(SessionsMessagePoolService);
    io = module.get(TerminalIOService);
    registry = module.get(TerminalSessionRegistry);
    prompt = module.get(HumanPromptInputService);
    prompts = module.get(HumanPromptStateService);
    journal = module.get(ProjectChangeJournal);
    registry.create(session.id, session.tmuxSessionId);
    ({ generation } = journal.readAfter(PROJECT, null, 0));
  });

  afterEach(async () => {
    const closed = module.close();
    await jest.advanceTimersByTimeAsync(6 * SECOND);
    await closed;
    reads = undefined;
    jest.useRealTimers();
  });

  const PASTE = expect.stringMatching(/^paste:/);
  // Wait for filesystem I/O before advancing the shared screen/log deadline.
  const pass = async (ms: number) => {
    if (!reads) return jest.advanceTimersByTimeAsync(ms);
    for (let left = ms; left > 0; left -= 250) {
      await jest.advanceTimersByTimeAsync(Math.min(left, 250));
      while (reads.mock.results.length) {
        const pending = reads.mock.results.map((result) => result.value);
        reads.mockClear();
        await Promise.all(pending);
        await jest.advanceTimersByTimeAsync(0);
      }
    }
  };
  const immediate = { immediate: true, deferWhileHumanTyping: false };
  const send = (name: string, options: EnqueueOptions = {}) =>
    pool.enqueue('agent-1', `text-of-${name}`, {
      source: 'peer',
      deferWhileHumanTyping: true,
      ...options,
    });
  const chat = () =>
    pool.enqueue('agent-1', 'text-of-chat', {
      source: 'mobile',
      immediate: true,
      humanPromptSubmit: true,
    });
  const formText = () =>
    io.deliverImmediate(target, 'text-of-form', {
      humanPrompt: true,
      refuseOpenPrompt: true,
      requireForegroundProgram: false,
    });
  const type = (text: string) =>
    prompt.run(registry.get(session.id)!, { kind: 'text', characterCount: text.length }, () =>
      io.sendLiteralText(target, text, registry.get(session.id)!.disposedSignal),
    );
  /** A key that is no text, so that it starts no draft. The menu closes. */
  const answer = async () => {
    pane.recorded = IDLE;
    registry.get(session.id)!.signalInput();
    await io.sendControl({ name: pane.name }, ['Escape']);
    pane.writes.pop();
  };
  const sentNames = () =>
    pane.writes.flatMap((write) => [...write.matchAll(/text-of-(\w+)/g)].map(([, name]) => name));
  const statuses = () => pool.getMessageLog().map(({ status }) => status);
  const once = (happen: () => void) => {
    let isDone = false;
    return () => {
      if (!isDone) happen();
      isDone = true;
    };
  };
  const show = (screen: RecordedScreen) => once(() => (pane.recorded = screen));

  const pressDraftKey = (tmuxKey: string, duringAck?: () => Promise<void>) =>
    prompt.run(
      registry.get(session.id)!,
      {
        kind: 'control',
        tmuxKey,
        expectedGeneration: prompt.observe(pane.name),
        providerName: 'codex',
      },
      async () => {
        await io.sendControl(target, [tmuxKey]);
        await duringAck?.();
      },
    );

  // Exercise the real key acknowledgement and rollout reader on both sides of the draft boundary.
  describe('a draft behind the Codex picker', () => {
    beforeEach(bind);
    it.each([
      ['C-c', 'before'],
      ['C-c', 'after'],
      ['Escape', 'between'],
      ['Escape', 'before'],
      ['Escape', 'after'],
      ['BSpace', 'before'],
      ['BSpace', 'after'],
    ])('holds the next message after %s with the end %s acknowledgement', async (key, order) => {
      await type('z');
      ask();
      await refresh();
      pane.recorded = QUESTION;
      const end = async () => {
        finish();
        await refresh();
        pane.recorded = IDLE;
        pane.boxText = 'z';
      };
      if (key === 'Escape') await pressDraftKey('Escape');
      if (order === 'between') await end();
      await pressDraftKey(key, order === 'before' ? end : undefined);
      if (order === 'after') await end();
      if (key === 'BSpace') await pressDraftKey('Enter');
      await send('first');
      await pass(5000);
      expect(sentNames()).toEqual([]);
      expect(pool.getPoolDetails()[0]).toMatchObject({ holdReason: 'unsent_text' });
      await send('second');
      pane.boxText = undefined;
      await pressDraftKey('C-c');
      await pass(1900);
      expect(sentNames()).toEqual([]);
      await pass(3600);
      expect(sentNames()).toEqual(['first', 'second']);
      expect(statuses()).toEqual(['delivered', 'delivered']);
    });

    it.each(['Enter', 'Escape'])(
      'holds a failure notice after %s ended the question and left the draft open',
      async (key) => {
        await type('z');
        ask();
        await refresh();
        pane.recorded = QUESTION;
        await pressDraftKey(key);
        finish();
        await refresh();
        pane.recorded = IDLE;
        pane.boxText = 'z';
        const before = pane.writes.length;
        void pool.enqueue('agent-gone', 'lost', { source: 'peer', senderAgentId: 'agent-1' });
        await pass(MINUTE);
        expect(pane.writes).toHaveLength(before);
        pane.boxText = undefined;
        await pressDraftKey('C-c');
        await pass(MINUTE);
        expect(pane.writes.filter((write) => write.startsWith('paste:'))).toHaveLength(1);
      },
    );
  });
  it.each(['Enter', 'C-c', 'BSpace'])(
    'adds just one screen reading for the first delivery after %s',
    async (key) => {
      await type('z');
      await pressDraftKey(key);
      await pass(60000);
      expect(pane.screenReadings).toBe(0);
      await send('first');
      await pass(3000);
      expect(pane.screenReadings).toBe(4);
      await send('second');
      await pass(3000);
      expect(pane.screenReadings).toBe(7);
      expect(sentNames()).toEqual(['first', 'second']);
    },
  );

  it.each([['Enter'], ['C-c'], ['Escape', 'Escape']])(
    'checks the ordinary box after an unseen prompt or %s',
    async (...keys) => {
      await type('z');
      if (keys.length === 1) pane.recorded = QUESTION;
      for (const key of keys) await pressDraftKey(key);
      pane.recorded = IDLE;
      pane.boxText = 'z';
      await send('first');
      await pass(5000);
      expect(sentNames()).toEqual([]);
      expect(pool.getPoolDetails()[0]).toMatchObject({ holdReason: 'unsent_text' });
    },
  );

  describe('Plan mode questions in the bound rollout', () => {
    beforeEach(bind);
    const list = async () => (await module.get(QuestionsService).list(PROJECT, 'Operator')).items;

    it('recovers on watcher attach in a long turn, holds before the screen changes and drains once in order', async () => {
      const large = JSON.stringify({
        type: 'response_item',
        payload: { type: 'message', text: 'a'.repeat(4 * 1024 * 1024) },
      });
      appendFileSync(path, large + '\n');
      ask();
      module.get(EventEmitter2).emit(SESSION_LOG_SIGNAL, { sessionId: session.id });
      await pass(SECOND);
      expect(await list()).toHaveLength(1);
      await send('first');
      await pass(2 * SECOND);
      await send('second', immediate);
      await pass(SECOND);
      expect(pane.writes).toEqual([]);
      const [entry] = await list();
      expect(entry).toMatchObject({
        source: 'native',
        kind: 'question',
        provider: 'codex',
        subagent: null,
        answerBy: 'terminal',
        actions: [],
        parts: [
          {
            header: 'Color',
            text: 'Which color?',
            multiSelect: false,
            options: [{ label: 'Red' }, { label: 'Blue' }],
          },
          {
            header: 'Fruit',
            text: 'Which fruit?',
            multiSelect: false,
            options: [{ label: 'Apple' }, { label: 'Pear, green' }],
          },
        ],
      });
      const questions = module.get(QuestionsService);
      expect(questions.waiting(new Set([PROJECT]))).toMatchObject([
        { requestId: entry.requestId, answerBy: 'terminal' },
      ]);
      finish();
      await refresh();
      await pass(10 * SECOND);
      expect(await list()).toEqual([]);
      expect(await questions.get(PROJECT, entry.requestId, 'Operator')).toMatchObject({
        state: 'answered',
        notice: 'sent',
        actions: [],
        result: {
          responder: 'User',
          actionKey: 'terminal',
          text: 'Color → Blue; Fruit → Pear, green, own, words "x"',
          answers: { 'Which color?': 'Blue', 'Which fruit?': 'Pear, green, own, words "x"' },
        },
      });
      const changes = journal
        .readAfter(PROJECT, generation, 0)
        .entries.filter((e) => e.kind === 'native_prompt');
      expect(changes).toMatchObject([
        {
          code: 'pending',
          related: { requestId: entry.requestId },
          details: { provider: 'codex', answerBy: 'terminal' },
        },
        { code: 'cleared', related: { requestId: entry.requestId }, reason: 'answered' },
      ]);
      expect(JSON.stringify(changes)).not.toMatch(/Pear|Which color/);
      expect(sentNames()).toEqual(['first', 'second']);
      expect(statuses()).toEqual(['delivered', 'delivered']);
    });

    it.each(['screen', 'log'])('keeps the other hold when the %s clears first', async (first) => {
      pane.recorded = PLAN;
      ask();
      await send('peer');
      await pass(2 * SECOND);
      if (first === 'log') {
        pane.recorded = BLANK;
        finish();
        await refresh();
        expect(await list()).toEqual([]);
      } else {
        await answer();
      }
      await pass(35 * SECOND);
      expect(pane.writes).toEqual([]);
      expect(pool.getPoolDetails()[0].holdReason).toBe('terminal_menu');
      if (first === 'screen') {
        finish();
        await refresh();
      } else await answer();
      await pass(5 * SECOND);
      expect(sentNames()).toEqual(['peer']);
    });

    it('refuses operator keys and a menu-only release for a known ID even with an unreadable log', async () => {
      ask();
      await send('peer');
      await pass(31 * SECOND);
      const [entry] = await list();
      appendFileSync(path, '{');
      pane.recorded = field('transcript overlay');
      await expectKeys([]);
      expect(
        await pool.releaseHumanHeldMessages(session.agentId, PROJECT, { menuWarningShown: true }),
      ).toMatchObject({ status: 'prompt_open' });
      expect(pool.getPoolDetails()[0].logPromptIds).toEqual([entry.requestId]);
      expect(pane.writes).toEqual([]);
    });

    it.each(['routine', 'forwarded'] as const)(
      'gives an app with the %s right no answer and no delegation',
      async (right) => {
        ask();
        await refresh();
        const questions = module.get(QuestionsService);
        const app = { kind: 'oauth' as const, connectionId: 'app', access: () => right };
        const [entry] = (await questions.list(PROJECT, app)).items;
        expect(entry).toMatchObject({ provider: 'codex', answerBy: 'terminal', actions: [] });
        const { requestId, sessionId, runId, revision } = entry;
        for (const viewer of [app, 'Web'] as const)
          for (const input of [
            { action: 'answer' as const, parts: [{ choiceIds: ['1'] }, { choiceIds: ['1'] }] },
            { action: 'delegate' as const },
          ])
            await expect(
              questions.act(PROJECT, requestId, viewer, {
                ...input,
                sessionId,
                runId: runId!,
                revision,
                actionKey: 'key-1',
              }),
            ).rejects.toThrow('Action is not permitted for this question');
        expect(pane.writes).toEqual([]);
        expect((await list())[0]).toMatchObject({ requestId, revision, delegated: false });
      },
    );

    it('one release covers the named question and unproven draft only after both warnings', async () => {
      await type('z');
      ask();
      await refresh();
      await pressDraftKey('C-c');
      pane.boxText = 'z';
      await send('first');
      await pass(35 * SECOND);
      const [entry] = await list();
      const logPromptIds = [entry.requestId];
      expect(pool.getPoolDetails()[0]).toMatchObject({
        holdReason: 'terminal_menu',
        logPromptIds,
        hasDraft: true,
      });
      const release = (draftWarningShown: boolean) =>
        pool.releaseHumanHeldMessages(session.agentId, PROJECT, {
          menuWarningShown: true,
          draftWarningShown,
          logPromptIds,
        });
      expect(await release(false)).toEqual({ status: 'prompt_open' });
      expect(await release(true)).toEqual({ status: 'released' });
      await pass(10 * SECOND);
      expect(sentNames()).toEqual(['first']);
      expect(statuses()).toEqual(['delivered']);
    });

    it('limits a release to the warned ID even after the screen is clear', async () => {
      ask();
      await send('first');
      await pass(31 * SECOND);
      const [entry] = await list();
      const release = (id: string) =>
        pool.releaseHumanHeldMessages(session.agentId, PROJECT, {
          menuWarningShown: true,
          logPromptIds: [id],
        });
      expect(await release('other')).toEqual({ status: 'prompt_open' });
      expect(await release(entry.requestId)).toEqual({ status: 'released' });
      pane.onPaste = once(() => {
        finish();
        appendFileSync(path, call.replace('call_9fea7d9095e4', 'successor') + '\n');
      });
      await pass(5 * SECOND);
      expect(pane.writes).toEqual([PASTE]);
      expect(await list()).toMatchObject([
        { requestId: expect.not.stringMatching(entry.requestId) },
      ]);
    });

    it.each(['screen', 'log'])(
      'keeps the other source at the shared deadline when the %s hangs',
      async (slow) => {
        pane.recorded = PLAN;
        ask();
        if (slow === 'log') reads!.mockImplementationOnce(() => new Promise(() => undefined));
        else {
          const run = pane.run.bind(pane);
          jest
            .spyOn(pane, 'run')
            .mockImplementation((options) =>
              options.argv.includes('capture-pane') ? new Promise(() => undefined) : run(options),
            );
        }
        const state = module.get(ProviderPromptPort).read(target, 2345);
        if (slow === 'screen') await reads!.mock.results[0].value;
        else reads!.mockClear();
        await jest.advanceTimersByTimeAsync(2000);
        expect(await state).toMatchObject(
          slow === 'log'
            ? { kind: 'waiting', prompt: 'other' }
            : { kind: 'waiting', logPromptIds: [expect.any(String)], screen: 'unknown' },
        );
      },
    );

    it('keeps text typed before the picker until the screen is clear and the box empty', async () => {
      ask();
      await refresh();
      await type('draft');
      pane.recorded = QUESTION;
      await send('peer');
      const terminal = registry.get(session.id)!;
      await prompt.run(
        terminal,
        {
          kind: 'control',
          tmuxKey: 'Enter',
          expectedGeneration: prompt.observe(target.name),
          providerName: 'codex',
        },
        () => io.sendControl(target, ['Enter']),
      );
      finish();
      await refresh();
      pane.recorded = IDLE;
      pane.boxText = 'draft';
      await pass(5 * SECOND);
      expect(prompts.getState(target.name).phase).toBe('draft_active');
      expect(sentNames()).toEqual([]);
      pane.boxText = undefined;
      await answer();
      await pass(5 * SECOND);
      expect(prompts.getState(target.name).phase).toBe('inactive');
      expect(sentNames()).toEqual(['peer']);
    });

    it('ignores a killed program’s unanswered call when the restored tmux session is newer', async () => {
      ask();
      pane.sessionCreated = Math.ceil(Date.parse(JSON.parse(call).timestamp) / 1000);
      await send('peer');
      await pass(5 * SECOND);
      expect(await list()).toEqual([]);
      expect(sentNames()).toEqual(['peer']);
    });

    it('leaves the screen check in charge for an unknown log layout', async () => {
      appendFileSync(path, call.replace('function_call', 'new_call') + '\n');
      pane.recorded = PLAN;
      await send('peer');
      await pass(5 * SECOND);
      expect(await list()).toEqual([]);
      expect(pane.writes).toEqual([]);
      await answer();
      await pass(5 * SECOND);
      expect(sentNames()).toEqual(['peer']);
    });
  });

  it.each(['plan approval', 'question', 'question, own words', '/model', 'command approval'])(
    'holds three messages, shows them and sends each one once and in order: %s',
    async (name) => {
      pane.recorded = recorded(name);
      await send('first');
      await send('second', { immediate: true });
      await send('third', immediate);
      await pass(5 * MINUTE);
      expect(pane.writes).toEqual([]);
      expect(pool.getPoolDetails()).toEqual([
        expect.objectContaining({ holdReason: 'terminal_menu', humanHeldMessageCount: 3 }),
      ]);
      expect(prompts.findTerminalInput(target.name)?.promptHold).toMatchObject({
        isReported: true,
        fromScreen: true,
      });
      const { entries } = journal.readAfter(PROJECT, generation, 0);
      expect(entries.filter(({ code }) => code === 'held')).toHaveLength(1);

      // An unreadable screen does not end the hold.
      pane.recorded = BLANK;
      await pass(5 * MINUTE);
      expect(pane.writes).toEqual([]);
      expect(prompts.findTerminalInput(target.name)?.promptHold?.fromScreen).toBe(true);

      await answer();
      await pass(10 * SECOND);
      expect(sentNames()).toEqual(['first', 'second', 'third']);
      expect(statuses()).toEqual(['delivered', 'delivered', 'delivered']);
      await pass(10 * MINUTE);
      expect(sentNames()).toHaveLength(3);
    },
  );

  it.each([
    ['MCP question, text', '120x40'],
    // The Chat page can be this narrow. Codex then breaks its keys into three or four lines.
    ['MCP question, two texts', '44x24'],
    ['MCP question, two texts', '30x20'],
    ['/review, custom instructions', '120x40'],
    ['/resume', '120x40'],
    ['command approval, full screen', '120x40'],
  ])(
    'holds a message and refuses the chat while a field or list is open: %s, %s',
    async (name, size) => {
      pane.recorded = field(name, size);
      await send('peer');
      const refused = chat();
      await pass(5 * MINUTE);
      await expect(refused).resolves.toMatchObject({ status: 'failed', error: 'PROMPT_OPEN' });
      expect(pane.writes).toEqual([]);
      expect(pool.getPoolDetails()).toEqual([
        expect.objectContaining({ holdReason: 'terminal_menu', humanHeldMessageCount: 1 }),
      ]);

      await answer();
      await pass(10 * SECOND);
      expect(sentNames()).toEqual(['peer']);
      await pass(10 * MINUTE);
      expect(sentNames()).toHaveLength(1);
    },
  );

  it.each<[string, string[]]>([
    ['MCP question, text', []],
    ['/review, custom instructions', ['Down', 'Escape', 'Enter', 'C-t', 'C-c', 'C-d']],
    ['/resume', ['Down', 'Escape']],
    ['/experimental', ['Down', 'Escape']],
    ['transcript browser', ['Down', 'Escape']],
    // Escape only changes the view, so without Ctrl+T the operator could open it but not leave it.
    ['transcript overlay', ['Down', 'Escape', 'C-t']],
    // F2 opens it, and the status line of Codex asks for this key.
    ['warnings view', ['Down', 'Escape']],
    // Only `q` and Ctrl+C close these two, so only a person does.
    ['/diff', ['Down']],
    ['command approval, full screen', ['Down']],
  ])('limits the keys of the operator in a field or list: %s', async (name, allowed) => {
    pane.recorded = field(name);
    await expectKeys(allowed);
  });

  it('gives no Escape to a list that would save with it', async () => {
    const list = field('/experimental');
    pane.recorded = {
      ...list,
      rows: list.rows.map((row) => row.replace(/esc(\x1b\[[\d;]*m| )+cancel/, 'esc save/close')),
    };
    expect(pane.recorded.rows.join('')).toContain('esc save/close');
    await expectKeys(['Down']);
  });

  /** Both ways of the operator to send a key, for each of six keys. */
  async function expectKeys(allowed: string[]) {
    const terminal = registry.get(session.id)!;
    for (const key of ['Down', 'Escape', 'Enter', 'C-t', 'C-c', 'C-d']) {
      const request = /^C-/.test(key)
        ? {
            key: key.slice(2),
            modifiers: { ctrl: true },
            group: /[cd]$/.test(key) ? ('control' as const) : undefined,
          }
        : { key };
      const { screenToken } = (await io.readTokenScreen(terminal))!;
      const settled = Promise.allSettled([
        io.sendGuardedKey(terminal, { ...request, screenToken }),
        io.sendControl(target, [key], undefined, { fromOperator: true }),
      ]);
      await pass(SECOND);
      const [guarded, plain] = await settled;
      expect([key, guarded.status === 'fulfilled' && guarded.value.outcome, plain.status]).toEqual(
        allowed.includes(key) ? [key, 'written', 'fulfilled'] : [key, 'refused', 'rejected'],
      );
    }
  }

  // Codex can stand still. The old picture then gets a new valid token, and a Ctrl+C with it would
  // reach the turn, the approval or the question below the view.
  it.each(['/diff', 'command approval, full screen'])(
    'refuses Ctrl+C with a new token for a picture that did not change: %s',
    async (name) => {
      pane.recorded = field(name);
      const terminal = registry.get(session.id)!;
      const press = async (request: { key: string; group?: 'control' }, screenToken: string) => {
        const modifiers = { ctrl: request.group === 'control' };
        const sent = io.sendGuardedKey(terminal, { ...request, modifiers, screenToken });
        await pass(SECOND);
        return sent;
      };
      const first = (await io.readTokenScreen(terminal))!.screenToken;
      const moved = await press({ key: 'Down' }, first);
      expect(moved).toMatchObject({ outcome: 'written', screenChanged: false });
      const next = 'screenToken' in moved && moved.screenToken;
      expect(next).toBeTruthy();
      expect(next).not.toBe(first);
      for (let i = 0; i < 2; i += 1) {
        expect(await press({ key: 'c', group: 'control' }, next || '')).toMatchObject({
          outcome: 'refused',
          reason: 'prompt_open',
        });
      }
      expect(pane.writes).toHaveLength(1);
    },
  );

  it('refuses the chat and the form before the write, and takes them after the menu', async () => {
    pane.recorded = PLAN;
    const refusedForm = expect(formText()).rejects.toThrow('Nothing was sent');
    await pass(SECOND);
    await refusedForm;
    const refusedChat = chat();
    await pass(SECOND);
    await expect(refusedChat).resolves.toMatchObject({
      status: 'failed',
      error: 'PROMPT_OPEN',
    });
    expect(pane.writes).toEqual([]);

    await answer();
    const sentForm = formText();
    await pass(SECOND);
    await expect(sentForm).resolves.toMatchObject({ confirmed: true });
    const sentChat = chat();
    await pass(SECOND);
    await expect(sentChat).resolves.toMatchObject({ status: 'delivered' });
    expect(pane.writes).toEqual([PASTE, 'keys:Enter', PASTE, 'keys:Enter']);
  });

  const failReading = () =>
    (pane.failing = {
      matches: (argv) => argv[1] === 'display-message' && argv.includes('capture-pane'),
      times: Infinity,
    });
  const screens: Array<[string, () => unknown]> = [
    ['an idle Codex', () => undefined],
    ['a blank screen', () => (pane.recorded = BLANK)],
    [
      'a menu in a changed layout',
      () => {
        // Without the line with its keys, which alone would tell that it is open.
        const rows = PLAN.rows.filter((row) => !row.includes('esc'));
        pane.recorded = { ...PLAN, rows: rows.map((row) => row.replace('›', '>')) };
      },
    ],
    ['a screen that cannot be read', failReading],
  ];

  it.each(screens)('writes and reports as before with %s', async (_name, prepare) => {
    prepare();
    await send('peer');
    await pass(5 * SECOND);
    const sentChat = chat();
    await pass(5 * SECOND);
    await expect(sentChat).resolves.toMatchObject({ status: 'delivered' });
    const sentForm = formText();
    await pass(5 * SECOND);
    await expect(sentForm).resolves.toMatchObject({ confirmed: true });
    expect(pane.writes).toEqual([PASTE, 'keys:Enter', PASTE, 'keys:Enter', PASTE, 'keys:Enter']);
    expect(statuses()).toEqual(['delivered', 'delivered']);
    expect(pool.getPoolDetails()).toEqual([]);
  });

  it('reads the screen before the paste, before Enter and after it', async () => {
    void send('peer', immediate);
    await pass(5 * SECOND);
    expect(statuses()).toEqual(['delivered']);
    expect(pane.screenReadings).toBe(3);
    await pass(10 * MINUTE);
    expect(pane.screenReadings).toBe(3);
  });

  describe('a menu that opens in the middle of a delivery', () => {
    it('stops the message before its Enter, and the next one waits for the empty box', async () => {
      pane.onPaste = show(PLAN);
      await send('first');
      await pass(5 * SECOND);
      expect(statuses()).toEqual(['unconfirmed']);
      await send('second');
      await pass(5 * MINUTE);
      expect(pane.writes).toEqual([PASTE]);
      expect(pool.getPoolDetails()[0].holdReason).toBe('terminal_menu');

      pane.boxText = 'text-of-first';
      await answer();
      await pass(5 * MINUTE);
      expect(sentNames()).toEqual(['first']);
      expect(pool.getPoolDetails()[0].holdReason).toBe('unsent_text');
      pane.boxText = undefined;
      await pass(40 * SECOND);
      expect(sentNames()).toEqual(['first', 'second']);
      expect(statuses().sort()).toEqual(['delivered', 'unconfirmed']);
    });

    it.each<[string, () => unknown]>([
      ['an unreadable screen', () => (pane.recorded = BLANK)],
      [
        'an unreadable foreground program',
        () => (pane.failing = { matches: (argv) => argv[0] === 'ps', times: 1 }),
      ],
    ])('stops the form text also after %s', async (_name, prepare) => {
      prepare();
      pane.onPaste = show(PLAN);
      const written = formText();
      await pass(5 * SECOND);
      await expect(written).resolves.toMatchObject({ confirmed: false });
      expect(pane.writes).toEqual([PASTE]);
    });

    it('stops a message also when the first screen was not readable', async () => {
      pane.recorded = BLANK;
      pane.onPaste = show(PLAN);
      const sent = send('first', immediate);
      await pass(5 * SECOND);
      await expect(sent).resolves.toMatchObject({ status: 'unconfirmed' });
      expect(pane.writes).toEqual([PASTE]);
    });

    it('does not confirm a message whose Enter met a menu that stays open', async () => {
      pane.onEnter = show(PLAN);
      await send('first');
      await pass(5 * SECOND);
      expect(statuses()).toEqual(['unconfirmed']);
      await send('second');
      await pass(5 * MINUTE);
      expect(pane.writes).toEqual([PASTE, 'keys:Enter']);
      await answer();
      await pass(5 * SECOND);
      expect(sentNames()).toEqual(['first', 'second']);
    });
  });

  // The launch, its refusal and the wait are real, because the start prompt has no receipt.
  describe('the start prompt', () => {
    async function launch(whileStarting?: () => Promise<void>) {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      const { launchInitialPromptBehavior, runtimePromptBehavior } = new CodexAdapter();
      Object.assign(mocks.adapter, { runtimePromptBehavior });
      mocks.storage.getInitialSessionPrompt.mockResolvedValue({ content: 'text-of-start' });
      const prepared = await mocks.providerRuntimePreparation.materialize();
      mocks.providerRuntimePreparation.materialize.mockResolvedValue({
        ...prepared,
        config: { ...prepared.config, promptHandshake: launchInitialPromptBehavior },
      });
      Object.assign(mocks.terminalIO, {
        deliver: io.deliver.bind(io),
        deliverAfterHold: io.deliverAfterHold.bind(io),
        createEmptySession: async (name: string) => {
          registry.dispose(session.id);
          pane.name = name;
          session.tmuxSessionId = name;
          registry.create(session.id, name);
        },
      });
      const isStarted = new Promise<void>((resolve) =>
        mocks.terminalIO.waitForOutput.mockImplementation(async () => resolve()),
      );
      const launched = pipeline.launch(
        { projectId: PROJECT, agentId: 'agent-1', epicId: 'epic-1' },
        () => undefined,
      );
      // The launch reads files before it starts its timers.
      await Promise.race([isStarted, launched]);
      await whileStarting?.();
      await pass(20 * SECOND);
      await expect(launched).resolves.toMatchObject({ status: 'running' });
    }

    const isShown = () =>
      expect(pool.getPoolDetails()).toEqual([
        expect.objectContaining({ holdReason: 'terminal_menu', messageCount: 1 }),
      ]);

    it('waits for text that a person typed while the program started', async () => {
      pane.recorded = IDLE;
      await launch(async () => {
        await type('z');
        pane.boxText = 'z';
      });
      await pass(5 * MINUTE);
      expect(pane.writes).toEqual(['keys:-l -- z']);
      expect(pool.getPoolDetails()).toEqual([expect.objectContaining({ messageCount: 1 })]);
      pane.boxText = undefined;
      await pressDraftKey('C-c');
      await pass(MINUTE);
      expect(pane.writes.filter((write) => write.startsWith('paste:'))).toHaveLength(1);
      expect(sentNames()).toEqual(['start']);
      expect(pool.getPoolDetails()).toEqual([]);
    });

    it('waits for a menu that is open before its first Enter', async () => {
      pane.recorded = recorded('new model at the start');
      await launch();
      await pass(5 * MINUTE);
      expect(pane.writes).toEqual([]);
      isShown();
      await answer();
      await pass(10 * SECOND);
      expect(pane.writes).toEqual(['keys:Enter', PASTE, 'keys:Enter']);
      await pass(10 * MINUTE);
      expect(sentNames()).toEqual(['start']);
      expect(pool.getPoolDetails()).toEqual([]);
    });

    it.each([
      ['an idle screen', IDLE],
      ['a blank screen', BLANK],
    ])('waits for a menu that opens after its first Enter and %s', async (_name, first) => {
      pane.recorded = first;
      pane.onEnter = show(recorded('new model at the start'));
      await launch();
      await pass(5 * MINUTE);
      expect(pane.writes).toEqual(['keys:Enter']);
      isShown();
      await answer();
      await pass(10 * SECOND);
      expect(pane.writes).toEqual(['keys:Enter', 'keys:Enter', PASTE, 'keys:Enter']);
      await pass(10 * MINUTE);
      expect(sentNames()).toEqual(['start']);
    });

    it.each([
      ['start', 'reader'],
      ['peer', 'reader'],
      ['start', 'watcher'],
      ['peer', 'watcher'],
      ['start', 'neither'],
      ['peer', 'neither'],
    ])(
      'checks the log after a released %s paste (first to see the question: %s)',
      async (kind, first) => {
        bind();
        pane.recorded = PLAN;
        pane.showsPaste = false;
        if (kind === 'start') await launch();
        else await send('peer');
        await pass(31 * SECOND);
        expect(
          await pool.releaseHumanHeldMessages(session.agentId, PROJECT, { menuWarningShown: true }),
        ).toEqual({ status: 'released' });
        const interrupt = () => appendFileSync(path, '{');
        pane.onPaste = once(() => {
          ask();
          if (first === 'watcher') void refresh().then(interrupt);
          if (first === 'neither') interrupt();
        });
        await pass(5 * SECOND);
        expect(pane.writes).toEqual([PASTE]);
        if (first === 'reader') interrupt();
        if (first !== 'neither') {
          expect(module.get(QuestionsService).waiting(new Set([PROJECT]))).toMatchObject([
            { provider: 'codex' },
          ]);
          pane.recorded = IDLE;
        }
        await send('next');
        await pass(35 * SECOND);
        expect(pane.writes).toEqual([PASTE]);
        expect(pool.getPoolDetails()[0].humanHeldMessageCount).toBe(1);
      },
    );

    it('sends no first Enter when a person releases it over the menu', async () => {
      pane.recorded = recorded('new model at the start');
      pane.showsPaste = false;
      await launch();
      await pass(31 * SECOND);
      await expect(
        pool.releaseHumanHeldMessages('agent-1', PROJECT, { menuWarningShown: true }),
      ).resolves.toEqual({ status: 'released' });
      await pass(10 * MINUTE);
      expect(pane.writes).toEqual([PASTE, 'keys:Enter']);
    });

    it('is not repeated when the menu opens after its paste', async () => {
      pane.onPaste = show(PLAN);
      await launch();
      await answer();
      await pass(10 * MINUTE);
      expect(pane.writes).toEqual(['keys:Enter', PASTE]);
    });
  });

  describe('release by a person', () => {
    const release = (menuWarningShown?: boolean) =>
      pool.releaseHumanHeldMessages('agent-1', PROJECT, { menuWarningShown });
    const releaseOverMenu = async () => {
      await pass(31 * SECOND);
      await expect(release(true)).resolves.toEqual({ status: 'released' });
    };
    const holdReason = () => pool.getPoolDetails()[0]?.holdReason;

    beforeEach(() => {
      // A menu of Codex shows no pasted text.
      pane.recorded = PLAN;
      pane.showsPaste = false;
    });

    it('lets one delivery out with one paste and one Enter, and no second try', async () => {
      await send('first');
      await releaseOverMenu();
      await pass(10 * SECOND);
      expect(pane.writes).toEqual([PASTE, 'keys:Enter']);
      expect(statuses()).toEqual(['unconfirmed']);

      await send('second');
      await pass(5 * MINUTE);
      expect(pane.writes).toEqual([PASTE, 'keys:Enter']);
      expect(holdReason()).toBe('terminal_menu');
    });

    it('lets one of two notices and one queue out', async () => {
      const notice = (name: string) => {
        const attempt = () => io.deliver(target, `text-of-${name}`, { agentId: 'agent-1' });
        void attempt()
          .catch(() => io.deliverAfterHold(target, attempt))
          .catch(() => undefined);
      };
      notice('one');
      notice('two');
      await pass(SECOND);
      await send('peer');
      await releaseOverMenu();
      await pass(5 * MINUTE);
      expect(sentNames()).toEqual(['one']);
      expect(pane.writes).toEqual([PASTE, 'keys:Enter']);
    });

    it('sends as normal when the menu is gone before the delivery', async () => {
      await send('first');
      await releaseOverMenu();
      pane.recorded = IDLE;
      pane.showsPaste = true;
      await pass(10 * SECOND);
      await send('second');
      await pass(10 * SECOND);
      expect(sentNames()).toEqual(['first', 'second']);
      expect(statuses()).toEqual(['delivered', 'delivered']);
    });

    it('is not ended by a chat, form text or key that the same menu refuses', async () => {
      // Only a question refuses a key of the operator.
      pane.recorded = QUESTION;
      await send('first');
      await releaseOverMenu();
      await pass(SECOND / 2);
      const refused = Promise.all([
        chat(),
        formText().catch((error: Error) => error.message),
        io
          .sendControl(target, ['Down'], undefined, { fromOperator: true })
          .catch((error: Error) => error.name),
      ]);
      await pass(SECOND / 2);
      await expect(refused).resolves.toEqual([
        expect.objectContaining({ status: 'failed', error: 'PROMPT_OPEN' }),
        expect.stringContaining('Nothing was sent'),
        'PromptNotClearError',
      ]);
      await pass(10 * SECOND);
      expect(sentNames()).toEqual(['first']);
      expect(pane.writes).toEqual([PASTE, 'keys:Enter']);
    });

    it('is refused before 30 s and for Send now', async () => {
      await send('first');
      await pass(20 * SECOND);
      await expect(release(true)).resolves.toMatchObject({ status: 'not_ready' });
      await pass(20 * SECOND);
      const [{ activeSessionId, deferredMessageIds }] = pool.getPoolDetails();
      await expect(
        pool.forceDeferredDelivery('agent-1', PROJECT, activeSessionId!, deferredMessageIds!),
      ).resolves.toMatchObject({ status: 'conflict', promptOpen: true });
      await pass(MINUTE);
      expect(pane.writes).toEqual([]);
    });

    it.each([
      ['before the own words', true],
      ['after the own words', false],
    ])('needs the warning, and shows the menu, with a message sent %s', async (_name, isFirst) => {
      pane.recorded = recorded('question, own words');
      if (isFirst) await send('peer');
      await pass(SECOND);
      await type('my words');
      if (!isFirst) await send('peer');
      await pass(31 * SECOND);
      expect(holdReason()).toBe(isFirst ? 'terminal_menu' : 'human_draft');

      await expect(release()).resolves.toEqual({ status: 'prompt_open' });
      expect(holdReason()).toBe('terminal_menu');
      await pass(5 * MINUTE);
      expect(sentNames()).toEqual([]);

      await expect(release(true)).resolves.toEqual({ status: 'released' });
      await pass(10 * SECOND);
      expect(sentNames()).toEqual(['peer']);
    });
  });

  it.each([
    ['question', false],
    ['question, own words', false],
    ['plan approval', true],
    ['/model', true],
    ['idle', true],
  ])('decides on a key of the operator: %s', async (name, isAllowed) => {
    pane.recorded = recorded(name);
    const terminal = registry.get(session.id)!;
    const { screenToken } = (await io.readTokenScreen(terminal))!;
    const key = io.sendGuardedKey(terminal, { key: 'Down', screenToken });
    const plainKey = io.sendControl(target, ['Down'], undefined, { fromOperator: true });
    const settled = Promise.allSettled([key, plainKey]);
    await pass(SECOND);
    const [guarded, plain] = await settled;
    expect(guarded).toMatchObject({
      value: isAllowed ? { outcome: 'written' } : { outcome: 'refused', reason: 'prompt_open' },
    });
    expect(plain.status).toBe(isAllowed ? 'fulfilled' : 'rejected');
    expect(pane.writes).toEqual(isAllowed ? ['key:Down', 'keys:Down'] : []);
  });

  describe('keys in a menu that can confirm something', () => {
    const guarded = async (key: string, extra: object = {}) => {
      const terminal = registry.get(session.id)!;
      const { screenToken } = (await io.readTokenScreen(terminal))!;
      const sent = io.sendGuardedKey(terminal, { key, screenToken, ...extra });
      await pass(SECOND);
      return sent;
    };
    const plain = async (keys: string[], fromOperator = true) => {
      const sent = Promise.allSettled([io.sendControl(target, keys, undefined, { fromOperator })]);
      await pass(SECOND);
      return (await sent)[0].status;
    };
    const confirming: Array<[string, object?]> = [
      ['Enter'],
      ['1'],
      ['Tab'],
      ['Escape'],
      ['Up', { modifiers: { ctrl: true } }],
      ['c', { modifiers: { ctrl: true }, group: 'control' }],
    ];
    const plainConfirming = [['Enter'], ['-l', '--', '1'], ['Tab'], ['Escape'], ['C-c']];

    it('refuses every key that is not navigation, on every way of the operator', async () => {
      pane.recorded = PLAN;
      for (const [key, extra] of confirming)
        await expect(guarded(key, extra)).resolves.toMatchObject({
          outcome: 'refused',
          reason: 'prompt_open',
        });
      for (const keys of plainConfirming) await expect(plain(keys)).resolves.toBe('rejected');
      expect(pane.writes).toEqual([]);
    });

    it('lets the operator choose and leave the model menu', async () => {
      pane.recorded = recorded('/model');
      await expect(guarded('Enter')).resolves.toMatchObject({ outcome: 'written' });
      await expect(plain(['Escape'])).resolves.toBe('fulfilled');
      expect(pane.writes).toEqual(['key:Enter', 'keys:Escape']);
    });

    it('does not limit the keys of the user', async () => {
      pane.recorded = PLAN;
      await expect(plain(['Enter'], false)).resolves.toBe('fulfilled');
      expect(pane.writes).toEqual(['keys:Enter']);
    });
  });

  describe('a digit of a person', () => {
    const phase = () => prompts.getState(target.name).phase;

    it.each([true, false])('leaves no draft when it answers the menu: %s', async (isWaiting) => {
      pane.recorded = QUESTION;
      if (isWaiting) await send('peer');
      await pass(5 * SECOND);
      await type('1');
      pane.recorded = IDLE;
      await pass(5 * SECOND);
      expect(phase()).toBe('inactive');
      if (!isWaiting) await send('peer');
      await pass(5 * SECOND);
      expect(sentNames()).toEqual(['peer']);
    });

    it('starts a draft when it stays in the box', async () => {
      await type('1');
      pane.boxText = '1';
      await send('peer');
      await pass(5 * MINUTE);
      expect(phase()).toBe('draft_active');
      expect(sentNames()).toEqual([]);
      expect(pool.getPoolDetails()[0].holdReason).toBe('human_draft');
    });
  });

  it.each([
    ['ends', false],
    ['is replaced or restored', true],
  ])('gives nothing to the next session when the session %s', async (_name, hasNext) => {
    pane.recorded = PLAN;
    await send('peer');
    const attempt = () => io.deliver(target, 'text-of-start', { agentId: 'agent-1' });
    const notice = attempt().catch(() => io.deliverAfterHold(target, attempt));
    const ended = expect(notice).rejects.toThrow();
    await pass(5 * SECOND);
    session.status = 'stopped';
    await module.get(EventEmitter2).emitAsync('session.stopped', { sessionId: session.id });
    registry.dispose(session.id);
    if (hasNext) {
      session = makeSession();
      registry.create(session.id, session.tmuxSessionId);
    }
    pane.recorded = IDLE;
    await pass(5 * MINUTE);
    await ended;
    expect(pane.writes).toEqual([]);
    expect(statuses()).toEqual(['failed']);
    expect(pool.getPoolDetails()).toEqual([]);
  });
});
