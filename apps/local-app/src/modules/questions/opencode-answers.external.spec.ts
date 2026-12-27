import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { LiveQuestion } from '@devchain/shared';
import { createApiTestApp, type ApiTestApp } from '../../common/test/api-test-app';
import { seedRemoteProject } from '../../common/test/remote-project.fixture';
import { PendingAskUserQuestionService } from '../hooks/services/pending-ask-user-question.service';
import { OperatorMcpService, type OperatorCaller } from '../operator-mcp/operator-mcp.service';
import { QuestionsService } from './questions.service';
import { opencodeReader } from '../session-reader/open-prompts/opencode';
import { FakePane } from '../sessions/services/__test-utils__/prompt-hold-harness';
import { ProcessExecutor } from '../terminal/services/process-executor/process-executor.port';
import { SessionLogPromptsService } from '../terminal/services/provider-prompt/session-log-prompts.service';
import { TerminalSessionRegistry } from '../terminal/services/terminal-session/terminal-session-registry';

// Only paired captures from the real CLIs prove that the plugin, SQL reader and API agree on
// identity and on the stored receipt. Switch paths in the test session row. Both files stay read-only.
const captures = process.env.OPENCODE_PROMPT_FIXTURES;
const external = captures ? describe : describe.skip;
external('OpenCode answers from captured session databases', () => {
  let api: ApiTestApp;
  let projectId: string;
  let agentId: string;
  let sessionId: string;
  let origin: string;
  const pane = new FakePane();
  beforeAll(async () => {
    api = await createApiTestApp((builder) =>
      builder.overrideProvider(ProcessExecutor).useValue(pane),
    );
    const seed = seedRemoteProject(api.sqlite);
    projectId = seed.projectId;
    agentId = seed.memberAgentId;
    await api.app.listen(0, '127.0.0.1');
    origin = await api.app.getUrl();
  });
  beforeEach(() => {
    sessionId = randomUUID();
  });
  afterEach(() => {
    api.app.get(TerminalSessionRegistry).dispose(sessionId);
    api.sqlite.prepare('DELETE FROM sessions WHERE id=?').run(sessionId);
    expect(pane.writes).toEqual([]);
  });
  afterAll(() => api?.close());

  const root = () => '/api/projects/' + projectId + '/questions';
  const page = async () =>
    (await api.app.inject({ method: 'GET', url: root() })).json<{ items: LiveQuestion[] }>().items;
  const status = async (q: LiveQuestion) =>
    (await api.app.inject({ method: 'GET', url: root() + '/' + q.requestId })).json<LiveQuestion>();
  const target = (q: LiveQuestion) => ({
    sessionId,
    runId: q.runId,
    revision: q.revision,
    actionKey: randomUUID(),
  });
  const web = (q: LiveQuestion, payload: object) =>
    api.app
      .inject({ method: 'POST', url: root() + '/' + q.requestId + '/action', payload })
      .then((r) => r.json<LiveQuestion>());
  async function operator(
    q: LiveQuestion,
    body?: object,
    caller: OperatorCaller = { kind: 'local' },
  ) {
    const result = await api.app.get(OperatorMcpService).callTool(
      'devchain_operations_' + (body ? 'write' : 'read'),
      {
        operation: body ? 'questions.apply-action' : 'questions.get',
        params: { projectId, requestId: q.requestId },
        ...(body && { body }),
      },
      caller,
    );
    expect(result.isError).toBeFalsy();
    return JSON.parse((result.content as Array<{ text: string }>)[0].text) as LiveQuestion;
  }

  async function open(name: string, beforeRead = false) {
    const path = join(captures!, 'opencode-' + name + '-open.db');
    const db = new Database(path, { readonly: true, fileMustExist: true });
    const providerSessionId = db
      .prepare('SELECT id FROM session_v2 WHERE parent_id IS NULL')
      .pluck()
      .get() as string;
    db.close();
    const snapshot = await opencodeReader({ path, providerSessionId })([]);
    const prompt = snapshot!.open[0];
    if (prompt.kind !== 'question') throw Error('Missing question');
    const [session, message, id] = JSON.parse(prompt.id);
    const fields = prompt.question.parts.map((p) => (p.multiSelect ? 'multiselect' : 'string'));
    const now = new Date().toISOString();
    api.sqlite
      .prepare(
        `INSERT INTO sessions(id,agent_id,tmux_session_id,status,provider_name_at_launch,started_at,created_at,updated_at,provider_session_id,transcript_path)
      VALUES (?,?,?,'running','opencode',?,?,?,?,?)`,
      )
      .run(sessionId, agentId, pane.name, now, now, now, providerSessionId, path);
    api.app.get(TerminalSessionRegistry).create(sessionId, pane.name);
    const refresh = () =>
      api.app.get(SessionLogPromptsService).read(sessionId, AbortSignal.timeout(2000));
    if (!beforeRead) await refresh();
    const report = async (accepted: boolean, override: object = {}) => {
      const response = await api.app.inject({
        method: 'POST',
        url: '/api/hooks/question-answer',
        payload: {
          provider: 'opencode',
          sessionId,
          call: { session, message, id },
          accepted,
          ...override,
        },
      });
      expect(response.json()).toEqual({});
    };
    const call = () =>
      fetch(origin + '/api/hooks/question-answer', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'opencode',
          sessionId,
          call: { session, message, id },
          fields,
        }),
        signal: AbortSignal.timeout(12000),
      }).then((r) => r.json());
    const wait = async () => {
      const output = call();
      const until = Date.now() + 3000;
      const store = api.app.get(PendingAskUserQuestionService);
      while (
        !store.getLogEntries(sessionId).some((e) => 'hook' in e && e.hook === 'waiting') &&
        Date.now() < until
      )
        await new Promise((resolve) => setTimeout(resolve, 10));
      const [q] = await page();
      expect(q).toMatchObject({ answerBy: 'user', actions: ['answer', 'delegate', 'keep'] });
      return { q, output };
    };
    const finish = async () => {
      api.sqlite
        .prepare('UPDATE sessions SET transcript_path=? WHERE id=?')
        .run(path.replace('-open.db', '-over.db'), sessionId);
      await refresh();
    };
    return { wait, finish, report };
  }
  it.each(['2.0.31', '2.6.7'])(
    'recovers a terminal answer with blank parts from %s',
    async (version) => {
      const { finish } = await open(version + '.empty-part');
      const [q] = await page();
      expect(q).toMatchObject({ actions: [], answerBy: 'terminal' });
      await finish();
      expect(await operator(q)).toMatchObject({
        state: 'answered',
        result: {
          responder: 'User',
          actionKey: 'terminal',
          answers: {
            'Which color?': 'Blue',
            'Which fruits?': 'not answered',
            'Which name?': 'not answered',
          },
        },
      });
      expect(await page()).toEqual([]);
    },
  );
  it.each(['2.0.31.dismissed', '2.6.7.dismissed', '2.6.7.child-question'])(
    'ends the exact picker on Escape in %s',
    async (name) => {
      const { finish, wait } = await open(name);
      const { q, output } = name.startsWith('2.0')
        ? { q: (await page())[0], output: Promise.resolve({}) }
        : await wait();
      if (name.includes('child')) expect(q.subagent?.type).toBe('asker');
      await finish();
      expect(await output).toEqual({});
      expect(await status(q)).toMatchObject({ state: 'resolved', result: null, actions: [] });
      expect(await page()).toEqual([]);
    },
  );
  it.each(['2.0.31.three-parts', '2.6.7.three-parts-terminal'])(
    'keeps choices and own words from the terminal in %s',
    async (name) => {
      const { finish, wait } = await open(name);
      const { q, output } = name.startsWith('2.0')
        ? { q: (await page())[0], output: Promise.resolve({}) }
        : await wait();
      await finish();
      expect(await output).toEqual({});
      expect(await status(q)).toMatchObject({
        state: 'answered',
        result: {
          actionKey: 'terminal',
          answers: { 'Which fruits?': 'Apple, Pear, green, own, words' },
        },
      });
    },
  );
  it.each(['page', 'operator'])(
    'waits for the database to confirm a three-part answer from the %s',
    async (actor) => {
      const { wait, finish, report } = await open('2.6.7.three-parts', actor === 'page');
      const { q, output } = await wait();
      const grant = actor === 'operator' ? await web(q, { ...target(q), action: 'delegate' }) : q;
      const current = actor === 'operator' ? await operator(grant) : q;
      const body = {
        ...target(current),
        action: 'answer',
        parts: [{ choiceIds: ['2'] }, { choiceIds: ['1', '2'] }, { text: 'my own "words", two' }],
      };
      const sent = actor === 'operator' ? operator(current, body) : web(current, body);
      expect(await output).toEqual({
        parts: [['Blue'], ['Apple', 'Pear, green'], ['my own "words", two']],
      });
      expect(await status(q)).toMatchObject({
        state: 'open',
        notice: 'sending',
        actions: [],
        result: null,
      });
      await finish();
      if (actor === 'operator') await report(true);
      const decision = await sent;
      expect(decision).toMatchObject({
        notice: 'sent',
        state: 'answered',
        result: {
          actionKey: body.actionKey,
          responder: actor === 'operator' ? 'Operator' : 'User',
        },
      });
      expect((await status(q)).result).toEqual(decision.result);
      expect(await page()).toEqual([]);
    },
  );
  // The recorded row is the same when the plugin or a person chose Red1. Exercise both
  // arrival orders at the HTTP boundary, including the old plugin that sends no evidence.
  it.each([
    { order: 'plugin first', accepted: false, winner: 'User' },
    { order: 'database first', accepted: false, winner: 'User' },
    { order: 'plugin first', accepted: true, winner: 'Operator' },
    { order: 'database first', accepted: true, winner: 'Operator' },
    { order: 'late', accepted: true, winner: 'Operator' },
    { order: 'late', accepted: false, winner: 'User' },
    { order: 'legacy', accepted: null, winner: 'Unknown' },
    { order: 'different', accepted: null, winner: 'User' },
    { order: 'plugin first', accepted: false, winner: null },
    { order: 'database first', accepted: false, winner: null },
    { order: 'legacy', accepted: null, winner: null },
  ])(
    'settles an app claim once ($order, accepted=$accepted, winner=$winner)',
    async ({ order, accepted, winner }) => {
      const { wait, finish, report } = await open(
        winner === null ? '2.6.7.dismissed' : '2.6.7.question',
      );
      const { q, output } = await wait();
      const entire = { kind: 'entire' as const };
      const authority = {
        context: {
          homeInstanceId: 'home',
          accountId: 'user',
          connectionTag: 'app',
          permission: 'operator.control',
          routineAnswers: true,
          policy: { v: 1, approved: entire, effective: entire, revision: 1 },
        },
        owner: { kind: 'home' },
      } as const;
      const caller: OperatorCaller = {
        kind: 'oauth',
        authority,
        currentAuthority: () => authority,
      };
      const body = { ...target(q), action: 'answer', choiceId: order === 'different' ? '2' : '1' };
      await report(true); // No claim yet.
      const sent = operator(q, body, caller);
      const answer = await output;
      expect(answer).toEqual({ parts: [[q.parts![0].options[Number(body.choiceId) - 1].label]] });
      await report(true, { sessionId: randomUUID() });
      await report(true, { call: { session: 'other', message: 'other', id: 'other' } });
      await report(true, { fields: ['string'] });
      expect(await status(q)).toMatchObject({ notice: 'sending', result: null });
      if (order === 'plugin first') {
        await report(accepted!);
        if (accepted) {
          expect(await sent).toMatchObject({ result: { responder: 'Operator', text: 'Red1' } });
          expect(await page()).toEqual([]);
        } else {
          await report(true); // A conflicting second report cannot overturn rejection.
          expect((await status(q)).result).toBeNull();
        }
      }
      await finish();
      if (winner && order !== 'plugin first' && order !== 'different') {
        // A refresh while the provider response is pending must preserve the visible card only.
        const [sending] = await page();
        expect(sending).toMatchObject({
          requestId: q.requestId,
          state: 'open',
          notice: 'sending',
          actions: [],
          result: null,
        });
        const service = api.app.get(QuestionsService);
        expect(service.waiting(new Set([projectId]))).toEqual([]);
        expect((await service.list(projectId, 'User')).items).toEqual([]);
        expect(api.app.get(PendingAskUserQuestionService).getLogEntries(sessionId)).toEqual([]);
        const opList = await api.app
          .get(OperatorMcpService)
          .callTool(
            'devchain_operations_read',
            { operation: 'questions.list', params: { projectId } },
            caller,
          );
        expect(JSON.parse((opList.content as { text: string }[])[0].text)).toEqual({ items: [] });
        for (const action of ['delegate', 'keep', 'answer']) {
          const response = await api.app.inject({
            method: 'POST',
            url: root() + '/' + q.requestId + '/action',
            payload: { ...target(sending), action, ...(action === 'answer' && { choiceId: '1' }) },
          });
          expect(response.statusCode).toBe(409);
        }
        expect((await status(q)).result).toBeNull();
        if (order !== 'database first') {
          expect(await sent).toMatchObject({ result: { responder: 'Unknown', text: 'Red1' } });
          expect((await status(q)).operatorAnswer).toBeUndefined();
        }
      }
      if (order === 'database first' || order === 'late') await report(accepted!);
      await sent;
      if (accepted !== null) await report(!accepted);
      const refreshed = (await api.app.inject(root())).json<{
        items: LiveQuestion[];
        operatorAnswers?: LiveQuestion[];
      }>();
      expect(refreshed.items).toEqual([]);
      if (winner === 'Operator')
        expect(refreshed.operatorAnswers).toMatchObject([
          { requestId: q.requestId, result: { responder: 'Operator' } },
        ]);
      else expect(refreshed.operatorAnswers).toBeUndefined();
      const saved = await status(q);
      if (winner) {
        expect(saved).toMatchObject({
          state: 'answered',
          result: {
            responder: winner,
            text: 'Red1',
            actionKey: winner === 'User' ? 'terminal' : body.actionKey,
          },
        });
      } else expect(saved).toMatchObject({ state: 'resolved', result: null });
      if (winner === 'Operator')
        expect(saved.operatorAnswer).toMatchObject({ basis: 'project', reference: 'A172CEDC' });
      else expect(saved.operatorAnswer).toBeUndefined();
      const repeat = await api.app.get(OperatorMcpService).callTool(
        'devchain_operations_write',
        {
          operation: 'questions.apply-action',
          params: { projectId, requestId: q.requestId },
          body,
        },
        caller,
      );
      expect(repeat.isError).toBe(true);
      if (winner === 'Unknown') {
        api.app.get(TerminalSessionRegistry).dispose(sessionId);
        await report(true);
        expect((await api.app.inject(root() + '/' + q.requestId)).statusCode).toBe(404);
      }
      const events = api.sqlite
        .prepare(
          "SELECT id FROM events WHERE name='operator.question.answered' AND json_extract(payload_json,'$.requestId')=?",
        )
        .all(q.requestId);
      expect(events).toHaveLength(winner === 'Operator' ? 1 : 0);
    },
    12000,
  );

  it.each(['page', 'operator', 'terminal'])('settles a single choice by the %s', async (actor) => {
    const { wait, finish, report } = await open('2.6.7.question');
    const { q, output } = await wait();
    const current = actor === 'operator' ? await web(q, { ...target(q), action: 'delegate' }) : q;
    const body = {
      ...target(current),
      action: 'answer',
      choiceId: actor === 'terminal' ? '2' : '1',
    };
    const sent = actor === 'operator' ? operator(current, body) : web(current, body);
    expect(await output).toEqual({ parts: [[actor === 'terminal' ? 'Blue1' : 'Red1']] });
    if (actor === 'operator') await report(true);
    await finish();
    expect(await sent).toMatchObject({
      state: 'answered',
      result: { text: 'Red1', actionKey: actor === 'terminal' ? 'terminal' : body.actionKey },
    });
  });
  it('refuses a second claim before the database settles a simultaneous terminal answer', async () => {
    const { wait, finish } = await open('2.6.7.question');
    const { q, output } = await wait();
    const grant = await web(q, { ...target(q), action: 'delegate' });
    const submit = () =>
      api.app
        .inject({
          method: 'POST',
          url: root() + '/' + q.requestId + '/action',
          payload: { ...target(grant), action: 'answer', choiceId: '2' },
        })
        .then((response) => response.statusCode);
    const writes = Promise.all([submit(), submit()]);
    expect(await output).toEqual({ parts: [['Blue1']] });
    await finish();
    expect((await writes).sort()).toEqual([200, 409]);
    expect(await operator(q)).toMatchObject({
      state: 'answered',
      result: { actionKey: 'terminal', text: 'Red1' },
    });
  });

  it('returns an empty response for a stale call and never attaches to the next question', async () => {
    const { wait, finish } = await open('2.6.7.question');
    const { q, output } = await wait();
    const stale = fetch(origin + '/api/hooks/question-answer', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'opencode',
        sessionId,
        call: { session: 'other', message: 'old', id: 'stale' },
        fields: ['string'],
      }),
      signal: AbortSignal.timeout(13000),
    }).then((response) => response.json());
    const body = { ...target(q), action: 'answer', choiceId: '1' };
    const reply = web(q, body);
    expect(await output).toEqual({ parts: [['Red1']] });
    await finish();
    expect(await reply).toMatchObject({ state: 'answered', result: { actionKey: body.actionKey } });
    expect(await stale).toEqual({});
  }, 15000);

  it('retains the claim past five seconds, then settles it from a later read', async () => {
    const { wait, finish } = await open('2.6.7.question');
    const { q, output } = await wait();
    const body = { ...target(q), action: 'answer', choiceId: '1' };
    const reply = web(q, body);
    expect(await output).toEqual({ parts: [['Red1']] });
    expect(await reply).toMatchObject({
      state: 'open',
      notice: 'uncertain',
      actions: [],
      answerBy: 'terminal',
    });
    const current = await status(q);
    const duplicate = await api.app.inject({
      method: 'POST',
      url: root() + '/' + q.requestId + '/action',
      payload: { ...body, ...target(current) },
    });
    expect(duplicate.statusCode).toBe(409);
    await finish();
    expect(await status(q)).toMatchObject({
      state: 'answered',
      notice: 'sent',
      result: { actionKey: body.actionKey },
    });
  }, 12000);
  it('never sends an answer if the terminal result is read before the claim', async () => {
    const { wait, finish } = await open('2.6.7.three-parts-terminal');
    const { q, output } = await wait();
    await finish();
    expect(await output).toEqual({});
    const response = await api.app.inject({
      method: 'POST',
      url: root() + '/' + q.requestId + '/action',
      payload: {
        ...target(q),
        action: 'answer',
        parts: [{ text: 'one' }, { text: 'two' }, { text: 'three' }],
      },
    });
    expect(response.statusCode).toBe(409);
    expect(await status(q)).toMatchObject({ state: 'answered', result: { actionKey: 'terminal' } });
  });
  it('retires the plugin connection and the prior decision on a restore under the same ID', async () => {
    const { wait } = await open('2.6.7.question');
    const { q, output } = await wait();
    const registry = api.app.get(TerminalSessionRegistry);
    registry.dispose(sessionId);
    registry.create(sessionId, pane.name);
    expect(await output).toEqual({});
    expect(await page()).toEqual([]);
    const gone = await api.app.inject({ method: 'GET', url: root() + '/' + q.requestId });
    expect(gone.statusCode).toBe(404);
  });

  it('compares by part order when two questions have the same text', async () => {
    const { wait, finish } = await open('2.6.7.six-parts');
    const { q, output } = await wait();
    const parts = q.parts!.map(({ options }, index) => ({
      choiceIds: index === 3 ? options.map((o) => o.id) : [String([2, 1, 3, 0, 1, 2][index])],
    }));
    const body = { ...target(q), action: 'answer', parts };
    const sent = web(q, body);
    expect(await output).toEqual({
      parts: [
        ['Blue'],
        ['Green'],
        ['L'],
        q.parts![3].options.map((o) => o.label),
        ['Rome'],
        ['Friday'],
      ],
    });
    await finish();
    const result = (await sent).result!;
    expect(result.text).toContain('Color A → Blue; Color B → Green');
    expect(result.actionKey).toBe(body.actionKey);
    expect(result).not.toHaveProperty('answers');
  });
});
