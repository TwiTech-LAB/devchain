import { EventEmitter2 } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import { ForbiddenError } from '../../common/errors/error-types';
import { createApiTestApp, type ApiTestApp } from '../../common/test/api-test-app';
import { seedRemoteProject } from '../../common/test/remote-project.fixture';
import { SESSION_LOG_SIGNAL } from '../events/signals/session-turn-signals';
import { QuestionsService } from '../questions/questions.service';
import { TerminalSessionRegistry } from '../terminal/services/terminal-session/terminal-session-registry';
import { HooksService } from './services/hooks.service';
import { PendingAskUserQuestionService } from './services/pending-ask-user-question.service';

// Only the HTTP boundary and live question service exercise strict ingestion, wake order and actions.
describe('Devin prompt hooks', () => {
  let api: ApiTestApp;
  let store: PendingAskUserQuestionService;
  let projectId: string;
  let agentId: string;
  let sessionId: string;
  beforeAll(async () => {
    api = await createApiTestApp();
    ({ projectId, memberAgentId: agentId } = seedRemoteProject(api.sqlite));
    store = api.app.get(PendingAskUserQuestionService);
  });
  beforeEach(() => {
    sessionId = randomUUID();
    const start = new Date(Date.now() - 5000).toISOString();
    api.sqlite
      .prepare(
        `INSERT INTO sessions (id,agent_id,tmux_session_id,status,provider_name_at_launch,provider_session_id,started_at,created_at,updated_at)
      VALUES (?,?,'test-devin','running','devin','one-colour',?,?,?)`,
      )
      .run(sessionId, agentId, start, start, start);
    api.app.get(TerminalSessionRegistry).create(sessionId, 'test-devin');
  });
  afterEach(() => {
    api.app.get(TerminalSessionRegistry).dispose(sessionId);
    store.clearBySession(sessionId);
    api.sqlite.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
  });
  afterAll(() => api?.close());

  const send = (fields: object = {}) =>
    api.app.inject({
      method: 'POST',
      url: '/api/hooks/events',
      payload: {
        hookEventName: 'DevinPrompt',
        event: 'PreToolUse',
        providerSessionId: 'one-colour',
        sessionId,
        toolName: 'ask_user_question',
        toolUseId: 'q',
        firedAtMs: Date.now(),
        ...fields,
      },
    });

  it.each([
    { toolInput: {} },
    { toolUseId: null },
    { command: 'private' },
    { toolResponse: 'private' },
    { toolName: 't'.repeat(1001) },
    { toolUseId: 'i'.repeat(201) },
  ])('rejects invalid prompt field %#', async (fields) => {
    expect((await send(fields)).statusCode).toBe(400);
  });

  it('records only the latest time per call and event before waking readers', async () => {
    const firedAtMs = Date.now() - 50;
    const wake = jest.fn(() => store.getDevinHooks(sessionId));
    api.app.get(EventEmitter2).once(SESSION_LOG_SIGNAL, wake);
    expect((await send({ firedAtMs })).json()).toMatchObject({ handled: true });
    expect(wake).toHaveReturnedWith({
      calls: [{ kind: 'question', id: 'q', firedAtMs }],
      posts: [],
    });
    await send({ event: 'PostToolUse', firedAtMs: firedAtMs + 1 });
    await send({ firedAtMs: firedAtMs - 1 });
    expect(store.getDevinHooks(sessionId)).toEqual({
      calls: [{ kind: 'question', id: 'q', firedAtMs }],
      posts: [{ id: 'q', firedAtMs: firedAtMs + 1 }],
    });
    api.app.get(HooksService).fenceRuntime(sessionId);
    expect((await send({ firedAtMs })).json()).toMatchObject({ handled: false });
    expect(store.getDevinHooks(sessionId)).toBeUndefined();
  });

  it('discards hook times at the end of a session and on a new run under the same ID', async () => {
    const permission = { event: 'PermissionRequest', toolName: 'exec' };
    await send(permission);
    expect(store.getDevinHooks(sessionId)?.calls).toHaveLength(1);
    api.sqlite
      .prepare('UPDATE sessions SET started_at = ? WHERE id = ?')
      .run(new Date().toISOString(), sessionId);
    expect(store.getDevinHooks(sessionId)).toBeUndefined();
    await send(permission);
    expect(store.getDevinHooks(sessionId)?.calls).toHaveLength(1);
    store.onSessionCrashed({ sessionId, sessionName: 'test-devin' });
    expect(store.getDevinHooks(sessionId)).toBeUndefined();
  });

  it('keeps a Devin permission separate from the question and from Claude release marks', async () => {
    await send({ event: 'PermissionRequest' });
    expect(store.listPermissionRequests(sessionId)).toEqual([]);
    expect(store.getDevinHooks(sessionId)).toBeUndefined();
    await send({ event: 'PermissionRequest', toolName: 'exec', firedAtMs: Date.now() - 100 });
    const [{ requestId }] = store.listPermissionRequests(sessionId);
    store.openPermission(sessionId, requestId);
    expect(store.permissionMarks(sessionId)).toEqual([]);
    expect(store.releasePermissions(sessionId, [{ requestId, requests: 1 }])).toBe(false);
    store.endMainTurn(sessionId, 'hook', Date.now());
    expect(store.getOpenPermissions(sessionId)).toMatchObject([
      { provider: 'devin', tool: 'exec', uncertain: false },
    ]);
  });

  it('keeps individual permission observations after candidate expiry, Stop and later requests until a fence', async () => {
    const now = Date.now();
    const permission = { event: 'PermissionRequest', toolName: 'exec' };
    await send({ ...permission, toolUseId: 'first', firedAtMs: now - 3000 });
    const [{ requestId }] = store.listPermissionRequests(sessionId);
    expect(store.dropPermissionCandidate(sessionId, requestId)).toBe(true);
    await api.app.inject({
      method: 'POST',
      url: '/api/hooks/events',
      payload: {
        hookEventName: 'Stop',
        providerName: 'devin',
        sessionId,
        projectId,
        agentId,
        providerSessionId: 'one-colour',
        tmuxSessionName: 'test-devin',
        firedAtMs: now - 2000,
      },
    });
    await send({ ...permission, toolUseId: 'second', firedAtMs: now - 1000 });
    await send({ ...permission, toolUseId: null, firedAtMs: now });
    expect(store.getDevinHooks(sessionId)?.calls).toEqual([
      { kind: 'permission', id: 'first', firedAtMs: now - 3000 },
      { kind: 'permission', id: 'second', firedAtMs: now - 1000 },
      { kind: 'permission', id: null, firedAtMs: now },
    ]);
    api.app.get(HooksService).fenceRuntime(sessionId);
    expect(store.getDevinHooks(sessionId)).toBeUndefined();
  });

  it.each(['devin', 'codex'])(
    'shows %s terminal answers and refuses answers and delegation through DevChain',
    async (provider) => {
      const questions = api.app.get(QuestionsService);
      store.reconcileLog(
        sessionId,
        provider,
        'one-colour',
        [
          {
            id: 'q',
            kind: 'question',
            createdAt: Date.now(),
            subagent: null,
            question: { parts: [{ text: 'Colour?', multiSelect: false, options: [] }] },
          },
        ],
        new Map(),
      );
      const [{ requestId }] = store.getLogEntries(sessionId);
      const question = await questions.get(projectId, requestId, 'User');
      expect(question).toMatchObject({
        answerBy: 'terminal',
        actions: [],
        delegated: false,
        provider,
      });
      const { revision, runId } = question;
      for (const action of [{ action: 'delegate' }, { action: 'answer', text: 'red' }] as const) {
        await expect(
          questions.act(projectId, requestId, 'User', {
            ...action,
            sessionId,
            runId,
            revision,
            actionKey: randomUUID(),
          }),
        ).rejects.toThrow(ForbiddenError);
      }
      store.reconcileLog(sessionId, provider, 'one-colour', [], new Map([[requestId, [['Red']]]]));
      expect(await questions.get(projectId, requestId, 'User')).toMatchObject({
        state: 'answered',
        result: { text: 'Red', actionKey: 'terminal' },
      });
    },
  );
});
