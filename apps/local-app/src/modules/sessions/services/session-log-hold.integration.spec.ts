import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestingModule } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { SESSION_LOG_SIGNAL } from '../../events/signals/session-turn-signals';
import { QuestionAnswerService } from '../../hooks/services/question-answer.service';
import { PendingAskUserQuestionService } from '../../hooks/services/pending-ask-user-question.service';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import { QuestionDeliveryService } from '../../questions/question-delivery.service';
import { QuestionsService } from '../../questions/questions.service';
import Database from 'better-sqlite3';
import {
  layouts,
  type Layout,
  promptDatabase,
  finish,
  question,
} from '../../session-reader/__fixtures__/prompt-database';
import { SessionRowStore } from '../../storage/sessions/session-row.store';
import { HumanPromptInputService } from '../../terminal/services/human-prompt-input.service';
import { HumanPromptStateService } from '../../terminal/services/human-prompt-state.service';
import { ProviderPromptPort } from '../../terminal/services/provider-prompt/provider-prompt.port';
import { ProviderPromptService } from '../../terminal/services/provider-prompt/provider-prompt.service';
import { SessionLogPromptsService } from '../../terminal/services/provider-prompt/session-log-prompts.service';
import { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import { TerminalSessionRegistry } from '../../terminal/services/terminal-session/terminal-session-registry';
import {
  compileHoldModule,
  FakePane,
  makeSession,
  PROJECT,
  SECOND,
} from './__test-utils__/prompt-hold-harness';
import { SessionsMessagePoolService } from './sessions-message-pool.service';

// A recording of another session. Its last resume is later than each question of these tests.
const FOREIGN_LOG = readFileSync(
  join(__dirname, '../../session-reader/__fixtures__/copilot-events-multiturn.jsonl'),
);

// Layer: only a real log, prompt port, queue and pane guard together can catch a stale release or Enter.
describe('delivery with a session log', () => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'copilot-delivery-'));
  const session = {
    ...makeSession(),
    providerNameAtLaunch: 'copilot',
    transcriptPath: join(directory.path, 'events.jsonl'),
  };
  const { id: sessionId, agentId } = session;
  const target = { name: session.tmuxSessionId };
  let module: TestingModule;
  let pane: FakePane;
  let pool: SessionsMessagePoolService;
  let io: TerminalIOService;
  let prompts: ProviderPromptPort;
  let questions: QuestionsService;
  let reads: jest.SpiedFunction<SessionLogPromptsService['read']>;
  const read = () => prompts.read(target, 2345);
  const wake = () => module.get(EventEmitter2).emit(SESSION_LOG_SIGNAL, { sessionId });
  const waiting = () => questions.waiting(new Set([PROJECT]));
  const send = (text: string) => pool.enqueue(agentId, text, { source: 'peer', immediate: true });
  const chat = () =>
    pool.enqueue(agentId, 'chat', { source: 'mobile', immediate: true, humanPromptSubmit: true });
  const append = (type: string, data: object) =>
    appendFileSync(
      session.transcriptPath,
      JSON.stringify({ type, timestamp: '2026-01-02T00:00:00.500Z', data }) + '\n',
    );
  const ask = (toolCallId: string) =>
    append('tool.execution_start', {
      toolName: 'ask_user',
      toolCallId,
      arguments: { message: 'private question' },
    });
  const end = (toolCallId: string) => append('tool.execution_complete', { toolCallId });
  const release = (logPromptIds?: readonly string[], draftWarningShown = false) =>
    pool.releaseHumanHeldMessages(agentId, PROJECT, {
      menuWarningShown: true,
      draftWarningShown,
      logPromptIds: logPromptIds?.slice(),
    });
  // Real filesystem reads must finish before the fake clock reaches the port timeout.
  async function advance(ms: number) {
    for (let remaining = ms; remaining > 0; remaining -= 250) {
      await jest.advanceTimersByTimeAsync(Math.min(remaining, 250));
      while (reads.mock.results.length) {
        const pending = reads.mock.results.map((result) => result.value);
        reads.mockClear();
        await Promise.all(pending);
        await jest.advanceTimersByTimeAsync(0);
      }
    }
  }

  beforeEach(async () => {
    jest.useFakeTimers();
    pane = new FakePane();
    const rows = {
      getSession: () => session,
      getRunningTerminalSession: () => ({ sessionId, agentId, providerNameAtLaunch: 'copilot' }),
      getSessionProjectScope: () => ({ sessionId, agentId, projectId: PROJECT, trackId: null }),
    };
    module = await compileHoldModule({
      pane,
      getSession: () => session,
      getMarker: () => undefined,
      getPoolDelayMs: () => SECOND,
      providers: [
        { provide: SessionRowStore, useValue: rows },
        SessionLogPromptsService,
        {
          provide: ProviderPromptPort,
          inject: [PendingAskUserQuestionService, SessionLogPromptsService],
          useFactory: (store: PendingAskUserQuestionService, logs: SessionLogPromptsService) =>
            new ProviderPromptService(pane, rows as never, {} as never, {} as never, store, logs),
        },
      ],
    });
    module.get(TerminalSessionRegistry).create(sessionId, target.name);
    await module.init();
    pool = module.get(SessionsMessagePoolService);
    io = module.get(TerminalIOService);
    prompts = module.get(ProviderPromptPort);
    questions = module.get(QuestionsService);
    reads = jest.spyOn(module.get(SessionLogPromptsService), 'read');
    writeFileSync(session.transcriptPath, '');
    append('session.start', { sessionId });
  });
  afterEach(async () => {
    const closed = module.close();
    await advance(6000);
    await closed;
    jest.useRealTimers();
  });
  afterAll(() => directory.remove());

  function bindDatabase(layout: Layout, path: string | null) {
    const providerNameAtLaunch = layout === 'agy' ? 'agy' : 'opencode';
    const rows = module.get(SessionRowStore);
    jest
      .spyOn(rows, 'getRunningTerminalSession')
      .mockReturnValue({ ...rows.getRunningTerminalSession(target.name)!, providerNameAtLaunch });
    jest.spyOn(rows, 'getSession').mockReturnValue({
      ...rows.getSession(sessionId)!,
      providerNameAtLaunch,
      providerSessionId: 'root',
      transcriptPath: path,
    });
  }

  it('holds a child question across a lock and releases the message only on a proven database answer', async () => {
    const path = join(directory.path, randomUUID() + '.db');
    const db = promptDatabase(path, 'parts');
    try {
      bindDatabase('parts', path);
      await read();
      const hook = module.get(QuestionAnswerService).wait(
        {
          provider: 'opencode',
          sessionId,
          call: { session: 'child', message: 'm', id: question.id },
          fields: ['string'],
        },
        new AbortController().signal,
      );
      const [q] = (await questions.list(PROJECT, 'User')).items;
      const peer = send('peer');
      await advance(1000);
      expect(await peer).toMatchObject({ status: 'queued' });
      const claim = questions.act(PROJECT, q.requestId, 'User', {
        sessionId,
        runId: q.runId,
        revision: q.revision,
        actionKey: 'chosen',
        action: 'answer',
        choiceId: '1',
      });
      expect(await hook).toEqual({ parts: [['Red8']] });
      db.exec('BEGIN EXCLUSIVE');
      expect(await read()).toMatchObject({ kind: 'waiting', logComplete: false });
      expect(await questions.get(PROJECT, q.requestId, 'User')).toMatchObject({
        state: 'open',
        notice: 'sending',
        actions: [],
        result: null,
      });
      expect(pane.writes).toEqual([]);
      db.exec('ROLLBACK');
      db.prepare('UPDATE session_part SET data=?').run(
        JSON.stringify({
          ...question,
          state: { status: 'completed', metadata: { answers: [['Red8']] } },
        }),
      );
      await read();
      expect(await claim).toMatchObject({
        state: 'answered',
        result: { actionKey: 'chosen', text: 'Red8' },
      });
      await advance(5000);
      expect(pane.writes.join('').match(/peer/g)).toEqual(['peer']);
    } finally {
      db.close();
    }
  });

  it.each(['unknown', 'wrong field', 'wrong count', '21 parts', '101 choices'])(
    'keeps an unusable OpenCode form held for %s',
    async (mode) => {
      const path = join(directory.path, randomUUID() + '.db');
      const db = promptDatabase(path, 'parts');
      try {
        const field = question.state.input.questions[0];
        const fields =
          mode === '21 parts'
            ? Array(21).fill(field)
            : [
                {
                  ...field,
                  options:
                    mode === '101 choices' ? Array(101).fill(field.options[0]) : field.options,
                },
              ];
        const input = mode === 'unknown' ? {} : { questions: fields };
        db.prepare('UPDATE session_part SET data=?').run(
          JSON.stringify({ ...question, state: { status: 'running', input } }),
        );
        bindDatabase('parts', path);
        await read();
        const hook = module.get(QuestionAnswerService).wait(
          {
            provider: 'opencode',
            sessionId,
            call: { session: 'child', message: 'm', id: question.id },
            fields:
              mode === 'wrong field'
                ? ['multiselect']
                : mode === 'wrong count'
                  ? ['string', 'string']
                  : fields.map(() => 'string' as const),
          },
          new AbortController().signal,
        );
        expect(await hook).toEqual({});
        const peer = send('peer');
        await advance(2000);
        expect(await peer).toMatchObject({ status: 'queued' });
        expect(waiting()).toMatchObject([{ answerBy: 'terminal' }]);
        expect(pane.writes).toEqual([]);
      } finally {
        db.close();
      }
    },
  );

  describe.each(layouts)('%s database', (layout) => {
    const bind = (path: string | null) => bindDatabase(layout, path);

    it('requires a new warning if the database becomes unreadable after release', async () => {
      const path = join(directory.path, randomUUID() + '.db');
      const db = promptDatabase(path, layout);
      try {
        bind(path);
        const first = send('peer');
        await advance(31000);
        expect(await first).toMatchObject({ status: 'queued' });
        const [hold] = pool.getPoolDetails();
        expect(await release(hold.logPromptIds)).toEqual({ status: 'released' });
        db.close();
        renameSync(path, path + '.missing');
        await advance(4000);
        expect(pane.writes).toEqual([]);
        const [again] = pool.getPoolDetails();
        expect(again).toMatchObject({
          holdReason: 'terminal_menu',
          logPromptIds: hold.logPromptIds,
        });
        expect(await release(again.logPromptIds)).toEqual({ status: 'released' });
        await advance(4000);
        expect(pane.writes).toEqual([expect.stringContaining('peer'), 'keys:Enter']);
      } finally {
        if (db.open) db.close();
      }
    });

    it('recovers on a cold first write and holds until the exact row ends', async () => {
      const path = join(directory.path, randomUUID() + '.db');
      const db = promptDatabase(path, layout);
      try {
        bind(path);
        const first = send('held-message');
        await advance(500);
        expect(await first).toMatchObject({ status: 'queued' });
        const [prompt] = waiting();
        expect(prompt).toMatchObject({
          provider: layout === 'agy' ? 'agy' : 'opencode',
          answerBy: 'terminal',
          uncertain: false,
        });
        db.close();
        renameSync(path, path + '.old');
        writeFileSync(path, '');
        await advance(2200);
        expect(await read()).toMatchObject({ kind: 'waiting' });
        renameSync(path + '.old', path);
        const restored = new Database(path);
        try {
          restored.exec(
            layout === 'agy'
              ? 'UPDATE steps SET idx=3,status=3'
              : "UPDATE session_message SET session_id='other' WHERE id='m'",
          );
          wake();
          await advance(1500);
          expect(waiting()).toMatchObject([{ requestId: prompt.requestId, uncertain: true }]);
          expect(pane.writes).toEqual([]);
          restored.exec(
            layout === 'agy'
              ? 'UPDATE steps SET idx=2,status=9'
              : `
            UPDATE session_message SET session_id='child' WHERE id='m';
            INSERT INTO session_message VALUES ('new','child','assistant',2,'{"content":[]}');`,
          );
          expect(await read()).toMatchObject({ kind: 'waiting' });
          expect(waiting()).toMatchObject([
            { requestId: prompt.requestId, uncertain: layout !== 'agy' },
          ]);
          restored.exec(finish(layout));
          wake();
          await advance(5000);
          expect(waiting()).toEqual([]);
          expect(pane.writes.join('').match(/held-message/g)).toEqual(['held-message']);
          expect(pane.writes.filter((w) => w === 'keys:Enter')).toHaveLength(1);
        } finally {
          restored.close();
        }
      } finally {
        if (db.open) db.close();
      }
    });

    it('reconciles a late source on watcher signals and delivers once after the end', async () => {
      const path = join(directory.path, randomUUID() + '.db');
      const db = promptDatabase(path, layout);
      try {
        const journal = module.get(ProjectChangeJournal);
        const { generation } = journal.readAfter(PROJECT, null, 0);
        const feed = () =>
          journal
            .readAfter(PROJECT, generation, 0)
            .entries.filter((e) => e.kind === 'native_prompt');
        bind(null);
        expect(await read()).toEqual({ kind: 'unknown', fromScreen: true });
        wake();
        await advance(100);
        bind(path);
        wake();
        await advance(1100);
        expect((await questions.list(PROJECT, 'User')).items).toMatchObject([
          { sessionId, answerBy: 'terminal' },
        ]);
        expect(feed()).toMatchObject([{ code: 'pending' }]);
        const delivery = send('queued-text');
        await advance(250);
        expect(await delivery).toMatchObject({ status: 'queued' });
        expect(pane.writes).toEqual([]);
        db.exec(finish(layout));
        wake();
        await advance(1250);
        expect(waiting()).toEqual([]);
        expect(feed()).toMatchObject([{ code: 'pending' }, { code: 'cleared' }]);
        await advance(5000);
        expect(pane.writes.join('').match(/queued-text/g)).toEqual(['queued-text']);
      } finally {
        db.close();
      }
    });

    if (layout !== 'agy') {
      it('shows a second-turn child question and its end on child-only wakes', async () => {
        const path = join(directory.path, randomUUID() + '.db');
        const db = promptDatabase(path, layout);
        try {
          bind(path);
          db.exec(`INSERT INTO session_message VALUES ('previous','child','assistant',0,'{"content":[]}');
            UPDATE session_message SET type='idle' WHERE id='m'`);
          wake();
          await advance(100);
          expect(waiting()).toEqual([]);
          db.exec("UPDATE session_message SET type='assistant' WHERE id='m'");
          wake();
          await advance(1100);
          expect(waiting()).toMatchObject([{ sessionId, provider: 'opencode' }]);
          db.exec(finish(layout));
          wake();
          await advance(1100);
          expect(waiting()).toEqual([]);
          const journal = module.get(ProjectChangeJournal);
          const { generation } = journal.readAfter(PROJECT, null, 0);
          expect(
            journal
              .readAfter(PROJECT, generation, 0)
              .entries.filter((e) => e.kind === 'native_prompt'),
          ).toMatchObject([{ code: 'pending' }, { code: 'cleared' }]);
        } finally {
          db.close();
        }
      });
      it('ignores a fork and never treats an unreported permission as clear', async () => {
        const path = join(directory.path, randomUUID() + '.db');
        const db = promptDatabase(path, layout);
        try {
          bind(path);
          db.exec("UPDATE session_v2 SET fork_session_id='root' WHERE id='child'");
          db.prepare(
            "INSERT INTO session_message VALUES ('permission','root','assistant',1,?)",
          ).run(JSON.stringify({ content: [{ ...question, name: 'shell' }] }));
          expect(await read()).toEqual({ kind: 'unknown', fromScreen: true, logComplete: true });
          const sent = send('allowed');
          await advance(3000);
          await sent;
          expect(pane.writes.join('')).toContain('allowed');
        } finally {
          db.close();
        }
      });
    }
  });

  it('holds a fork before its first write and finds the copied folder again after restore', async () => {
    const providerSessionId = randomUUID();
    const folder = join(directory.path, '.copilot', 'session-state', providerSessionId);
    mkdirSync(folder, { recursive: true });
    const path = join(folder, 'events.jsonl');
    const rows = module.get(SessionRowStore);
    const fork = { ...rows.getSession(sessionId)!, providerSessionId, transcriptPath: path };
    const getSession = jest.spyOn(rows, 'getSession').mockReturnValue(fork);
    const previousHome = process.env.HOME;
    const open = (message: string, timestamp: string) =>
      appendFileSync(
        path,
        JSON.stringify({
          type: 'tool.execution_start',
          timestamp,
          data: { toolName: 'ask_user', toolCallId: message, arguments: { message } },
        }) + '\n',
      );
    try {
      process.env.HOME = directory.path;
      writeFileSync(
        path,
        JSON.stringify({ type: 'session.start', data: { sessionId: providerSessionId } }) + '\n',
      );
      open('fork question', '2026-01-02T00:00:00.500Z');
      const delivery = send('peer');
      await advance(1000);
      expect(await delivery).toMatchObject({ status: 'queued' });
      expect(pane.writes).toEqual([]);
      expect((await questions.list(PROJECT, 'User')).items).toMatchObject([
        { sessionId, text: 'fork question', answerBy: 'terminal' },
      ]);

      const registry = module.get(TerminalSessionRegistry);
      registry.dispose(sessionId);
      pane.sessionCreated = Date.parse('2026-01-02T00:00:01Z') / 1000;
      registry.create(sessionId, target.name);
      getSession.mockReturnValue({ ...fork, transcriptPath: null });
      expect(await read()).toMatchObject({ kind: 'unknown', logComplete: true });
      appendFileSync(path, '{"type":"session.resume"}\n');
      open('restored question', '2026-01-02T00:00:02Z');
      expect(await read()).toMatchObject({ kind: 'waiting' });
      expect((await questions.list(PROJECT, 'User')).items).toMatchObject([
        { sessionId, text: 'restored question', answerBy: 'terminal' },
      ]);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      getSession.mockRestore();
    }
  });

  it('recovers on the first write, keeps the queue across replacement, and drains once in order', async () => {
    ask('A');
    const first = send('first');
    await advance(500);
    expect(await first).toMatchObject({ status: 'queued' });
    const [a] = waiting();
    expect(a).toMatchObject({ provider: 'copilot', answerBy: 'terminal' });
    end('A');
    ask('B');
    end('A');
    wake();
    await advance(500);
    expect(waiting()).toEqual([
      expect.objectContaining({ requestId: expect.not.stringMatching(a.requestId) }),
    ]);
    await send('second');
    expect(pane.writes).toEqual([]);
    end('B');
    wake();
    await advance(1500);
    expect(waiting()).toEqual([]);
    await advance(5000);
    expect(pool.getMessageLog().map((entry) => entry.status)).toEqual(['delivered', 'delivered']);
    expect(pane.writes.join('').match(/first|second/g)).toEqual(['first', 'second']);
    expect(pane.writes.filter((write) => write === 'keys:Enter')).toHaveLength(1);
  });

  it('checks creation time on watcher-first recovery and coalesces to the last signal without a write', async () => {
    pane.sessionCreated = Date.parse('2026-01-02T00:00:01Z') / 1000;
    ask('A');
    wake();
    await advance(250);
    expect(waiting()).toEqual([]);
    pane.sessionCreated--;
    wake();
    wake();
    await advance(1100);
    expect(waiting()).toHaveLength(1);
    end('A');
    wake();
    await advance(1200);
    expect(waiting()).toEqual([]);
    expect(await read()).toEqual({ kind: 'unknown', fromScreen: true, logComplete: true });
  });

  it.each([
    'empty',
    'header',
    'cut',
    'replaced',
    'missing',
    'partial end',
    'end then partial',
    'foreign',
    'foreign in the same file',
    'empty, then foreign in the same file',
    'resume',
  ])('keeps both messages until the exact end of the question (%s)', async (mode) => {
    const journal = module.get(ProjectChangeJournal);
    const { generation } = journal.readAfter(PROJECT, null, 0);
    const path = session.transcriptPath;
    const header =
      JSON.stringify({
        type: 'session.start',
        timestamp: '2026-01-01T00:00:00Z',
        data: { sessionId },
      }) + '\n';
    const completion =
      JSON.stringify({ type: 'tool.execution_complete', data: { toolCallId: 'A' } }) + '\n';
    writeFileSync(path, header);
    ask('A');
    const first = send('first');
    await advance(500);
    expect(await first).toMatchObject({ status: 'queued' });
    await send('second');
    const [original] = waiting();
    switch (mode) {
      case 'empty':
        writeFileSync(path, '');
        break;
      case 'header':
        writeFileSync(path, header);
        break;
      case 'cut':
        writeFileSync(path, header + '{"type":"assistant.turn_end"}\n');
        break;
      case 'replaced':
        writeFileSync(
          path + '.new',
          header + '{"type":"tool.execution_complete","data":{"toolCallId":"other"}}\n',
        );
        renameSync(path + '.new', path);
        break;
      case 'foreign':
        writeFileSync(path + '.new', header.replace(sessionId, randomUUID()) + completion);
        renameSync(path + '.new', path);
        break;
      case 'empty, then foreign in the same file':
        writeFileSync(path, '');
        wake();
        await advance(1500);
        writeFileSync(path, FOREIGN_LOG);
        break;
      case 'foreign in the same file':
        writeFileSync(path, FOREIGN_LOG);
        break;
      case 'missing':
        renameSync(path, path + '.missing');
        break;
      case 'partial end':
        appendFileSync(path, completion.slice(0, -2));
        break;
      case 'end then partial':
        appendFileSync(path, completion + '{"type":"assistant.');
        break;
      case 'resume':
        writeFileSync(
          path,
          header + '{"type":"session.resume","timestamp":"2026-01-02T00:00:00Z"}\n',
        );
        break;
    }
    wake();
    await advance(32000);
    const uncertain =
      mode.startsWith('empty') || ['header', 'cut', 'replaced', 'resume'].includes(mode);
    const expected = { requestId: original.requestId, uncertain };
    expect(waiting()).toMatchObject([expected]);
    expect((await questions.list(PROJECT, 'User')).items).toMatchObject([expected]);
    const changes = journal
      .readAfter(PROJECT, generation, 0)
      .entries.filter((entry) => entry.kind === 'native_prompt');
    expect(changes).toHaveLength(uncertain ? 2 : 1);
    if (uncertain)
      expect(changes[1]).toMatchObject({
        details: { uncertain: true },
        related: { requestId: original.requestId },
      });
    const actions = Promise.allSettled([
      chat(),
      io.sendControl(target, ['Enter'], undefined, { fromOperator: true }),
    ]);
    await advance(1000);
    expect(await actions).toMatchObject([
      { value: { error: 'PROMPT_OPEN' } },
      { status: 'rejected' },
    ]);
    expect(pane.writes).toEqual([]);

    switch (mode) {
      case 'missing':
        renameSync(path + '.missing', path);
        end('A');
        break;
      case 'foreign':
      case 'foreign in the same file':
      case 'empty, then foreign in the same file':
        writeFileSync(path, header + completion);
        break;
      case 'partial end':
        appendFileSync(path, completion.slice(-2));
        break;
      case 'end then partial':
        appendFileSync(path, 'turn_end"}\n');
        break;
      case 'resume':
        appendFileSync(path, '{"type":"session.resume","timestamp":"2026-01-02T00:00:01Z"}\n');
        break;
      default:
        end('A');
    }
    wake();
    await advance(5000);
    expect(waiting()).toEqual([]);
    expect(pane.writes.join('').match(/first|second/g)).toEqual(['first', 'second']);
  });

  it('requires an exact end for each ID, clears uncertainty on reappearance, and allows a warned exit', async () => {
    ask('A');
    ask('B');
    const sent = send('first');
    await advance(1000);
    expect(await sent).toMatchObject({ status: 'queued' });
    const [a, b] = waiting();
    end('A');
    end('other');
    wake();
    await advance(1500);
    expect(waiting()).toMatchObject([{ requestId: b.requestId, uncertain: false }]);
    expect(pane.writes).toEqual([]);
    const reset = () => {
      writeFileSync(session.transcriptPath, '');
      append('session.start', { sessionId });
    };
    reset();
    await read();
    expect(waiting()).toMatchObject([{ requestId: b.requestId, uncertain: true }]);
    ask('B');
    await read();
    expect(waiting()).toMatchObject([{ requestId: b.requestId, uncertain: false }]);
    reset();
    await advance(31000);
    expect(await release([a.requestId])).toEqual({ status: 'prompt_open' });
    expect(await pool.releaseHumanHeldMessages(agentId, PROJECT)).toEqual({
      status: 'prompt_open',
    });
    expect(await release([b.requestId])).toEqual({ status: 'released' });
    await advance(5000);
    expect(waiting()).toEqual([]);
    const next = send('next');
    await advance(5000);
    expect(await next).toMatchObject({ status: 'delivered' });
    expect(pane.writes.join('').match(/first|next/g)).toEqual(['first', 'next']);
  });

  it('does not release a prompt that took the bytes of the shown one', async () => {
    ask('A');
    const first = send('first');
    await advance(500);
    expect(await first).toMatchObject({ status: 'queued' });
    const [a] = waiting();
    await advance(32000);
    const path = session.transcriptPath;
    writeFileSync(path, readFileSync(path, 'utf8').replace('"toolCallId":"A"', '"toolCallId":"B"'));
    wake();
    await advance(1500);
    expect(waiting()).toMatchObject([
      { requestId: expect.not.stringMatching(a.requestId), uncertain: false },
      { requestId: a.requestId, uncertain: true },
    ]);
    expect(await release([a.requestId])).toEqual({ status: 'prompt_open' });
    await advance(35000);
    expect(pane.writes).toEqual([]);
  });

  it('retains the last opening on an incomplete read, including for chat and both operator key paths', async () => {
    ask('A');
    expect(await read()).toMatchObject({ kind: 'waiting', prompt: 'input needed' });
    appendFileSync(session.transcriptPath, '{');
    const terminal = module.get(TerminalSessionRegistry).get(sessionId)!;
    const { screenToken } = (await io.readTokenScreen(terminal))!;
    const results = Promise.allSettled([
      chat(),
      io.sendGuardedKey(terminal, { key: 'Enter', screenToken }),
      io.sendControl(target, ['Enter'], undefined, { fromOperator: true }),
      send('peer'),
    ]);
    await advance(1500);
    expect(await results).toMatchObject([
      { value: { error: 'PROMPT_OPEN' } },
      { value: { reason: 'prompt_open' } },
      { status: 'rejected' },
      { value: { status: 'queued' } },
    ]);
    expect(pane.writes).toEqual([]);
  });

  it.each(['session end', 'source change'])(
    'discards a delayed observation after a %s',
    async (cause) => {
      ask('A');
      const path = session.transcriptPath;
      const run = pane.run.bind(pane);
      jest.spyOn(pane, 'run').mockImplementationOnce(async (options) => {
        const observed = await run(options);
        if (cause === 'session end')
          module.get(PendingAskUserQuestionService).clearBySession(sessionId);
        else session.transcriptPath = path + '.other';
        return observed;
      });
      try {
        expect(await read()).toEqual({ kind: 'unknown', fromScreen: true });
        expect(waiting()).toEqual([]);
      } finally {
        session.transcriptPath = path;
      }
    },
  );

  it.each(['chat', 'automatic'])(
    'stops %s after the paste when the first read saw nothing',
    async (kind) => {
      const path = session.transcriptPath;
      if (kind === 'chat') session.transcriptPath = path + '.undiscovered';
      pane.onPaste = () => {
        session.transcriptPath = path;
        ask('A');
      };
      const result = kind === 'chat' ? chat() : send('peer');
      await advance(1000);
      expect(await result).toMatchObject({ status: 'unconfirmed' });
      expect(pane.writes).toEqual([expect.stringMatching(/^paste:/)]);
    },
  );

  describe('a person typing into the picker', () => {
    const input = () => module.get(HumanPromptInputService);
    const terminal = () => module.get(TerminalSessionRegistry).get(sessionId)!;
    const state = () => module.get(HumanPromptStateService).getState(target.name);
    const type = (text: string) =>
      input().run(terminal(), { kind: 'text', characterCount: text.length }, () =>
        io.sendLiteralText(target, text),
      );
    const press = (tmuxKey: string) =>
      input().run(
        terminal(),
        { kind: 'control', tmuxKey, expectedGeneration: input().observe(target.name) },
        () => io.sendControl(target, [tmuxKey]),
      );
    const pastes = () => pane.writes.filter((write) => write.startsWith('paste:'));
    const hold = async () => {
      ask('A');
      const delivery = send('peer');
      await advance(500);
      expect(await delivery).toMatchObject({ status: 'queued' });
    };

    it.each(['copilot', 'agy', 'opencode'])(
      'does not read the screen after Enter for %s',
      async (providerNameAtLaunch) => {
        const rows = module.get(SessionRowStore);
        jest.spyOn(rows, 'getRunningTerminalSession').mockReturnValue({
          ...rows.getRunningTerminalSession(target.name)!,
          providerNameAtLaunch,
        });
        await type('draft');
        await press('Enter');
        pane.boxText = 'unknown layout';
        await advance(3000);
        void send('peer');
        await advance(5000);
        expect(pastes()).toEqual([expect.stringContaining('peer')]);
        expect(pane.screenReadings).toBe(0);
      },
    );

    it.each(['Enter', 'Escape', 'digit'])(
      'ends only the draft submitted with %s and resumes a held message',
      async (key) => {
        await hold();
        await type(key === 'digit' ? '1' : 'my words');
        if (key !== 'digit') await press(key);
        end('A');
        await advance(1900);
        expect(pastes()).toEqual([]);
        await advance(4000);
        expect(state().phase).toBe('inactive');
        expect(pastes()).toEqual([expect.stringContaining('peer')]);
      },
    );

    it.each(['earlier text', 'later text', 'later key', 'another end', 'release'])(
      'protects the draft across %s',
      async (mode) => {
        if (mode === 'earlier text') await type('before');
        ask('A');
        await read();
        if (mode !== 'earlier text') await type('reply');
        await press('Enter');
        if (mode === 'later text') await type('next');
        if (mode === 'later key') await press('Down');
        const before = state();
        if (mode === 'another end') {
          ask('B');
          end('B');
        } else if (mode !== 'release') end('A');
        const delivery = send('peer');
        wake();
        await advance(32000);
        expect(await delivery).toMatchObject({ status: 'queued' });
        if (mode === 'release') {
          expect(await release([waiting()[0].requestId])).toEqual({ status: 'prompt_open' });
          await advance(5000);
        }
        expect(state()).toEqual(before);
        expect(state().phase).toBe('draft_active');
        expect(pastes()).toEqual([]);
      },
    );

    it.each([
      ['words', 'Escape'],
      ['words', 'BSpace'],
      ['words', 'Down'],
      ['words', 'digit'],
      ['no draft', 'Escape'],
      ['no draft', 'digit'],
      ['no draft', 'BSpace'],
      ['digit', 'Escape'],
      ['Escape', 'Escape'],
    ])('protects new text after an answer (%s, then %s)', async (first, last) => {
      await hold();
      if (first === 'words') await type('answer');
      if (first === 'digit') await type('1');
      else await press(first === 'Escape' ? 'Escape' : 'Enter');
      if (last === 'digit') await type('2');
      else {
        await type(last === 'BSpace' ? 'x' : 'new');
        await press(last);
      }
      end('A');
      wake();
      await advance(1300);
      expect(pool.getPoolDetails()[0].holdReason).toBe('human_draft');
      await advance(31000);
      expect(state().phase).toBe('draft_active');
      expect(pastes()).toEqual([]);
      expect(pool.getPoolDetails()[0].holdReason).toBe('human_draft');
      expect(await pool.releaseHumanHeldMessages(agentId, PROJECT)).toEqual({ status: 'released' });
      await advance(5000);
      expect(pastes()).toEqual([expect.stringContaining('peer')]);
    });

    it.each(['message', 'answer notice'])(
      'retires the menu without losing the %s or its draft',
      async (kind) => {
        ask('A');
        const result =
          kind === 'message'
            ? send('peer')
            : module.get(QuestionDeliveryService).send({
                projectId: PROJECT,
                agentId,
                origin: terminal(),
                ownerForward: false,
                text: 'answer notice',
                allowed: () => true,
              });
        await advance(500);
        await type('draft');
        end('A');
        wake();
        await advance(1300);
        expect(pool.getPoolDetails()[0].holdReason).toBe('human_draft');
        await advance(31000);
        expect(pastes()).toEqual([]);
        expect(await pool.releaseHumanHeldMessages(agentId, PROJECT)).toEqual({
          status: 'released',
        });
        await advance(5000);
        if (kind === 'answer notice') expect(await result).toBe('sent');
        expect(pastes()).toHaveLength(1);
      },
    );

    it.each(['open', 'uncertain'])(
      'requires a single warning for the draft and %s prompt',
      async (mode) => {
        await hold();
        await advance(31000);
        const [old] = pool.getPoolDetails();
        await type('draft');
        if (mode === 'uncertain') {
          writeFileSync(session.transcriptPath, '');
          append('session.start', { sessionId });
          wake();
        }
        await advance(31000);
        expect(await release(old.logPromptIds)).toEqual({ status: 'prompt_open' });
        expect(pastes()).toEqual([]);
        expect(waiting()).toHaveLength(1);
        const [both] = pool.getPoolDetails();
        expect(both).toMatchObject({
          holdReason: 'terminal_menu',
          hasDraft: true,
          logPromptIds: old.logPromptIds,
        });
        expect(await release(both.logPromptIds, true)).toEqual({ status: 'released' });
        await advance(5000);
        expect(state().phase).toBe('inactive');
        expect(pastes()).toEqual([expect.stringContaining('peer')]);
        expect(waiting()).toHaveLength(mode === 'open' ? 1 : 0);
      },
    );

    it('takes back a pending release when new text reaches the pane before the paste', async () => {
      await hold();
      await advance(31000);
      expect(await release(pool.getPoolDetails()[0].logPromptIds)).toEqual({ status: 'released' });
      await type('new draft');
      await advance(3000);
      expect(pastes()).toEqual([]);
      expect(
        module.get(HumanPromptStateService).findTerminalInput(target.name)?.promptHold?.released,
      ).toBe(false);
      expect(pool.getPoolDetails()[0]).toMatchObject({
        hasDraft: true,
        holdReason: 'terminal_menu',
      });
    });

    describe.each(['copilot', ...layouts] as const)('a release of only a draft (%s)', (source) => {
      let db: Database.Database | undefined;
      let open: () => void;
      let hide: () => void;
      const REOPEN: Record<Layout, string> = {
        agy: 'UPDATE steps SET status=9 WHERE idx=2',
        inline:
          "UPDATE session_message SET data=json_set(data,'$.content[0].state.status','running')",
        parts: "UPDATE session_part SET data=json_set(data,'$.state.status','running')",
      };
      const queue = async () => {
        const queued = pool.enqueue(agentId, 'peer', {
          source: 'peer',
          immediate: true,
          deferWhileHumanTyping: true,
        });
        await advance(32000);
        expect(await queued).toMatchObject({ status: 'queued' });
        expect(pool.getPoolDetails()[0]).toMatchObject({ holdReason: 'human_draft' });
      };
      const releaseDraft = () => pool.releaseHumanHeldMessages(agentId, PROJECT);

      beforeEach(() => {
        db = undefined;
        if (source === 'copilot') {
          open = () => ask('B');
          hide = () => renameSync(session.transcriptPath, session.transcriptPath + '.hidden');
          return;
        }
        const path = join(directory.path, randomUUID() + '.db');
        db = promptDatabase(path, source);
        db.exec(finish(source));
        bindDatabase(source, path);
        open = () => void db!.exec(REOPEN[source]);
        hide = () => void db!.exec('BEGIN EXCLUSIVE');
      });
      afterEach(() => db?.close());

      it.each([
        ['at once', 'before the paste', []],
        ['at once', 'before the Enter', ['peer']],
        ['after an earlier prompt', 'before the paste', []],
        ['after an earlier prompt', 'before the Enter', ['peer']],
      ])('stops when the log fails (typed %s, new prompt %s)', async (typed, when, expected) => {
        if (typed === 'after an earlier prompt') {
          if (source === 'copilot') ask('A');
          else open();
          await read();
          expect(waiting()).toHaveLength(1);
        }
        await type('my text');
        if (typed === 'after an earlier prompt') {
          if (source === 'copilot') end('A');
          else db!.exec(finish(source));
          await read();
        }
        await queue();
        expect(waiting()).toEqual([]);
        expect(await releaseDraft()).toEqual({ status: 'released' });
        const change = () => {
          open();
          hide();
        };
        if (when === 'before the paste') change();
        else pane.onPaste = change;
        await advance(6000);
        expect(pastes()).toEqual(expected.map((text) => expect.stringContaining(text)));
        expect(pane.writes).not.toContain('keys:Enter');
        if (when === 'before the paste') {
          expect(pool.getPoolDetails()[0]).toMatchObject({ holdReason: 'provider_prompt' });
          // The log stays unreadable. The next release is given for this state.
          await advance(31000);
          expect(await releaseDraft()).toEqual({ status: 'released' });
          await advance(6000);
          expect(pastes()).toHaveLength(1);
          expect(pane.writes.at(-1)).toBe('keys:Enter');
        }
      });

      it.each(['unchanged', 'unreadable at the release', 'a readable new prompt'])(
        'control: %s',
        async (mode) => {
          await type('my text');
          await queue();
          if (mode === 'unreadable at the release') hide();
          expect(await releaseDraft()).toEqual({ status: 'released' });
          if (mode === 'a readable new prompt') open();
          await advance(6000);
          expect(pastes()).toHaveLength(mode === 'a readable new prompt' ? 0 : 1);
          if (mode === 'a readable new prompt')
            expect(pool.getPoolDetails()[0]).toMatchObject({ holdReason: 'terminal_menu' });
          else expect(pane.writes.at(-1)).toBe('keys:Enter');
        },
      );
    });

    it('stops when the log fails after the release of only a key of the operator', async () => {
      const { screenToken } = (await io.readTokenScreen(terminal()))!;
      const key = io.sendGuardedKey(terminal(), { key: 'Up', screenToken });
      await advance(1000);
      expect(await key).toMatchObject({ outcome: 'written' });
      const queued = send('peer');
      await advance(32000);
      expect(await queued).toMatchObject({ status: 'queued' });
      expect(pool.getPoolDetails()[0]).toMatchObject({ holdReason: 'operator_input' });
      expect(await pool.releaseHumanHeldMessages(agentId, PROJECT)).toEqual({ status: 'released' });
      ask('B');
      renameSync(session.transcriptPath, session.transcriptPath + '.hidden');
      await advance(6000);
      expect(pastes()).toEqual([]);
    });

    it('prunes one ID before the draft allows another delivery', async () => {
      ask('B');
      await hold();
      await type('draft');
      const [first, second] = waiting();
      expect(pool.getPoolDetails()[0].logPromptIds).toEqual([first.requestId, second.requestId]);
      end('B');
      wake();
      await advance(1400);
      expect(pool.getPoolDetails()[0].logPromptIds).toEqual([second.requestId]);
    });

    it('checks again when a protected message arrives after a missed log signal', async () => {
      ask('A');
      await read();
      await type('typed');
      await press('Enter');
      await advance(3000);
      expect(state().phase).toBe('draft_active');
      end('A');
      const delivery = pool.enqueue(agentId, 'peer', {
        source: 'peer',
        immediate: true,
        deferWhileHumanTyping: true,
      });
      await advance(5000);
      expect(await delivery).toMatchObject({ status: 'queued' });
      expect(pastes()).toEqual([expect.stringContaining('peer')]);
    });

    it('recognizes the next answer during the quiet period of the first', async () => {
      await hold();
      await type('first');
      await press('Enter');
      end('A');
      ask('B');
      await read();
      await type('second');
      await press('Escape');
      expect(pastes()).toEqual([]);
      end('B');
      wake();
      await advance(5000);
      expect(pastes()).toEqual([expect.stringContaining('peer')]);
    });

    it('needs the exact end after the file loses the question, even when the watcher sees a successor', async () => {
      await hold();
      await type('first reply');
      await press('Enter');
      writeFileSync(session.transcriptPath, '');
      append('session.start', { sessionId });
      wake();
      await advance(4000);
      expect(waiting()).toMatchObject([{ uncertain: true }]);
      expect(state().phase).toBe('draft_active');
      expect(pastes()).toEqual([]);
      end('A');
      ask('B');
      wake();
      await advance(3000);
      expect(state().phase).toBe('inactive');
      expect(pastes()).toEqual([]);
      await type('second reply');
      await press('Enter');
      end('B');
      wake();
      await advance(5000);
      expect(pastes()).toEqual([expect.stringContaining('peer')]);
    });

    it('preserves the mark of a stopped paste after the personal answer', async () => {
      pane.onPaste = () => ask('A');
      const stopped = send('stopped');
      await advance(1000);
      expect(await stopped).toMatchObject({ status: 'unconfirmed' });
      await type('reply');
      await press('Enter');
      end('A');
      wake();
      await advance(4000);
      expect(state().phase).toBe('inactive');
      expect(
        module.get(HumanPromptStateService).findTerminalInput(target.name)?.pendingPaste(),
      ).toBe('stopped');
    });
  });

  it('lets a person release a waiting answer notice once and leaves the question open', async () => {
    ask('A');
    const sent = module.get(QuestionDeliveryService).send({
      projectId: PROJECT,
      agentId,
      origin: module.get(TerminalSessionRegistry).get(sessionId)!,
      ownerForward: false,
      text: 'answer notice',
      allowed: () => true,
    });
    await advance(1000);
    expect(pane.writes).toEqual([]);
    await advance(31000);
    const [hold] = pool.getPoolDetails();
    expect(await release(hold.logPromptIds)).toEqual({ status: 'released' });
    await advance(4000);
    expect(await sent).toBe('sent');
    expect(pane.writes).toEqual([expect.stringContaining('answer notice'), 'keys:Enter']);
    expect(waiting()).toHaveLength(1);
  });

  it('keeps the read requirement even when the watcher already retired the released ID', async () => {
    ask('A');
    void send('peer');
    await advance(32000);
    const [hold] = pool.getPoolDetails();
    expect(await release(hold.logPromptIds)).toEqual({ status: 'released' });
    end('A');
    await read();
    ask('B');
    renameSync(session.transcriptPath, session.transcriptPath + '.invisible');
    await advance(5000);
    expect(pane.writes).toEqual([]);
    renameSync(session.transcriptPath + '.invisible', session.transcriptPath);
    wake();
    await advance(1400);
    expect(pool.getPoolDetails()[0]).toMatchObject({
      holdReason: 'terminal_menu',
      logPromptIds: [waiting()[0].requestId],
    });
    expect(waiting()[0].requestId).not.toBe(hold.logPromptIds![0]);
  });

  it.each(['before paste', 'before Enter'])(
    'stops at a failed read %s after releasing a readable prompt',
    async (when) => {
      ask('A');
      void send('peer');
      await advance(32000);
      const [hold] = pool.getPoolDetails();
      expect(await release(hold.logPromptIds)).toEqual({ status: 'released' });
      const replace = () => {
        end('A');
        ask('B');
        renameSync(session.transcriptPath, session.transcriptPath + '.unreadable');
      };
      if (when === 'before paste') replace();
      else pane.onPaste = replace;
      await advance(5000);
      expect(pane.writes).toEqual(when === 'before paste' ? [] : [expect.stringContaining('peer')]);
      if (when === 'before paste')
        expect(pool.getPoolDetails()[0]).toMatchObject({
          holdReason: 'terminal_menu',
          logPromptIds: hold.logPromptIds,
        });
      else expect(pool.getMessageLog()[0].status).toBe('unconfirmed');
    },
  );

  it.each(['before release', 'before paste', 'before Enter', 'never'])(
    'limits a warning to A when B opens %s',
    async (when) => {
      ask('A');
      void send('peer');
      await advance(1000);
      await advance(31000);
      const [hold] = pool.getPoolDetails();
      expect(hold.holdReason).toBe('terminal_menu');
      expect(await release()).toEqual({ status: 'prompt_open' });
      const replace = () => {
        end('A');
        ask('B');
      };
      if (when === 'before release') replace();
      expect(await release(hold.logPromptIds)).toEqual({
        status: when === 'before release' ? 'prompt_open' : 'released',
      });
      if (when === 'before paste') replace();
      if (when === 'before Enter') pane.onPaste = replace;
      await advance(5000);
      const paste = expect.stringContaining('peer');
      expect(pane.writes).toEqual(
        when === 'never' ? [paste, 'keys:Enter'] : when === 'before Enter' ? [paste] : [],
      );
      expect(waiting()).toHaveLength(1);
    },
  );
});
