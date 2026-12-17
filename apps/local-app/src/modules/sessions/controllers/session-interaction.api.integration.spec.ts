import { randomUUID } from 'node:crypto';
import { createApiTestApp, type ApiTestApp } from '../../../common/test/api-test-app';
import { PendingAskUserQuestionService } from '../../hooks/services/pending-ask-user-question.service';
import { AgentReportStore } from '../services/agent-report.store';
import { ActiveSessionLookup } from '../services/active-session-lookup.service';
import { SessionsMessageLogReadFacade } from '../services/sessions-message-log-read.facade';
import { CliForegroundExecutor } from '../../terminal/services/process-executor/fake-process-executor';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import { TerminalSessionRegistry } from '../../terminal/services/terminal-session/terminal-session-registry';

// HTTP injection exercises request validation, real ownership queries and delivery ordering.
// The executor substitutes for tmux so each test can observe the exact terminal operations.
describe('Session interaction API', () => {
  const executor = new CliForegroundExecutor();
  const tmuxName = 'interaction-agent';
  const foreignProjectId = randomUUID();
  let api: ApiTestApp;
  let projectId: string;
  let agentId: string;
  let offlineAgentId: string;
  let sessionId: string;

  beforeAll(async () => {
    api = await createApiTestApp((builder) =>
      builder
        .overrideProvider(ProcessExecutor)
        .useValue(executor)
        .overrideProvider(TerminalIOService)
        .useClass(TerminalIOService),
    );
    const project = await api.storage.createProject({
      name: 'Session interaction',
      description: null,
      rootPath: api.rootDir,
      isTemplate: false,
    });
    projectId = project.id;
    const provider = await api.storage.createProvider({ name: 'claude' });
    const profile = await api.storage.createAgentProfile({ projectId, name: 'Coder' });
    const config = await api.storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId: provider.id,
      name: 'Default',
      options: null,
      env: null,
    });
    const createAgent = (name: string) =>
      api.storage.createAgent({
        projectId,
        profileId: profile.id,
        providerConfigId: config.id,
        name,
      });
    agentId = (await createAgent('Running')).id;
    offlineAgentId = (await createAgent('Offline')).id;
  });

  beforeEach(() => {
    executor.reset();
    sessionId = randomUUID();
    const now = new Date().toISOString();
    api.sqlite
      .prepare(
        `INSERT INTO sessions (id, agent_id, tmux_session_id, status, started_at, created_at, updated_at)
         VALUES (?, ?, ?, 'running', ?, ?, ?)`,
      )
      .run(sessionId, agentId, tmuxName, now, now, now);
    api.app.get(TerminalSessionRegistry).create(sessionId, tmuxName);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    api.app.get(TerminalSessionRegistry).dispose(sessionId);
    api.app.get(PendingAskUserQuestionService).clearBySession(sessionId);
    api.sqlite.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
  });

  afterAll(async () => {
    await api?.close();
  });

  it('pages compact replies and reads only the selected turn while its owner remains eligible', async () => {
    await api.storage.updateAgent(agentId, { isProjectOwner: true });
    const reports = api.app.get(AgentReportStore);
    const owner = reports.owner(sessionId);
    if (!owner) throw new Error('Expected an eligible session');
    const completedAt = new Date().toISOString();
    const first = { turnId: 'first', completedAt, text: 'First decision.' };
    const reportId = reports.capture(owner, first);
    if (!reportId) throw new Error('Expected a retained report');
    const progress = (reportsAfter?: string) =>
      api.app.inject({
        method: 'GET',
        url: `/api/projects/${projectId}/progress`,
        query: reportsAfter ? { reportsAfter } : {},
      });
    const read = (query: Record<string, string>) =>
      api.app.inject({
        method: 'GET',
        url: `/api/sessions/${sessionId}/final-response`,
        query,
      });
    const identity = {
      projectId,
      sessionId,
      agentId,
      trackId: null,
      reportId,
      completedAt,
      turnId: first.turnId,
    };
    const page = (await progress()).json().agentReports;
    expect(page.items).toEqual([{ ...identity, summary: first.text, truncated: false }]);
    expect((await progress(page.nextCursor)).json().agentReports).toEqual({
      items: [],
      nextCursor: page.nextCursor,
      hasMore: false,
    });
    expect((await progress('invalid')).statusCode).toBe(400);
    expect((await progress('x'.repeat(257))).statusCode).toBe(400);

    const later = reports.capture(owner, {
      turnId: 'second',
      completedAt,
      text: 'Second decision.',
    });
    expect((await progress(page.nextCursor)).json().agentReports.items).toMatchObject([
      { reportId: later },
    ]);
    expect((await read({ projectId, reportId })).json()).toEqual({ ...identity, text: first.text });
    expect((await read({ reportId })).statusCode).toBe(400);
    expect((await read({ projectId })).statusCode).toBe(400);
    expect((await read({ projectId: foreignProjectId, reportId })).statusCode).toBe(403);
    expect((await read({ projectId, reportId: randomUUID() })).statusCode).toBe(404);

    await api.storage.updateAgent(agentId, { isProjectOwner: false });
    const revoked = await read({ projectId, reportId });
    expect(revoked.statusCode).toBe(404);
    expect(revoked.json()).toMatchObject({ code: 'REPORT_NOT_FOUND' });
    expect(revoked.body).not.toContain(first.text);
  });

  const sendMessage = (target: string, payload: Record<string, unknown> = {}) =>
    api.app.inject({
      method: 'POST',
      url: `/api/agents/${target}/messages`,
      payload: { projectId, text: 'Use red', ...payload },
    });

  const sendKey = (target: string, key: string, project = projectId) =>
    api.app.inject({
      method: 'POST',
      url: `/api/sessions/${target}/keys`,
      payload: { projectId: project, key },
    });

  const readSession = (target: string, path: string, project = projectId, lines?: number) =>
    api.app.inject({
      method: 'GET',
      url: `/api/sessions/${target}/${path}`,
      query: {
        projectId: project,
        ...(lines === undefined ? {} : { lines: String(lines) }),
      },
    });

  function setQuestion(target = sessionId, toolUseId = 'choose-color') {
    return api.app.get(PendingAskUserQuestionService).set({
      projectId,
      agentId,
      sessionId: target,
      claudeSessionId: 'claude-session',
      toolUseId,
      questions: [
        {
          header: 'Color',
          question: 'Which color?',
          multiSelect: false,
          options: [{ label: 'Red', description: 'Use red' }],
        },
      ],
    })!;
  }

  const terminalWrites = () =>
    executor.calls
      .map(({ argv }) => argv)
      .filter((argv) => argv[1] === 'paste-buffer' || argv[1] === 'send-keys');

  it('delivers the message to a running agent and returns its receipt', async () => {
    const run = jest.spyOn(executor, 'run');
    const response = await sendMessage(agentId);

    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({ status: 'delivered', messageId: expect.any(String) });
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        argv: ['tmux', 'load-buffer', '-b', expect.any(String), '-'],
        input: '\x1b[200~Use red\x1b[201~',
      }),
    );
    expect(terminalWrites()).toEqual([
      ['tmux', 'paste-buffer', '-b', expect.any(String), '-t', `=${tmuxName}:`],
      ['tmux', 'send-keys', '-t', `=${tmuxName}:`, 'Enter'],
    ]);
  });

  it('rejects sending to an offline agent without starting a terminal', async () => {
    const response = await sendMessage(offlineAgentId);

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'SESSION_NOT_RUNNING' });
    expect(executor.calls).toEqual([]);
  });

  it('rejects a known message ID from another project', async () => {
    const clientMessageId = randomUUID();
    expect((await sendMessage(agentId, { clientMessageId })).statusCode).toBe(201);
    executor.reset();
    const readReceipt = jest.spyOn(api.app.get(SessionsMessageLogReadFacade), 'findSendReceipt');
    const response = await sendMessage(agentId, { projectId: foreignProjectId, clientMessageId });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      code: 'forbidden',
      details: { code: 'AGENT_PROJECT_MISMATCH', agentId, projectId: foreignProjectId },
    });
    expect(readReceipt).not.toHaveBeenCalled();
    expect(executor.calls).toEqual([]);
  });

  it('replays an existing receipt after the session stops and rejects a new ID', async () => {
    const clientMessageId = randomUUID();
    const first = await sendMessage(agentId, { clientMessageId });
    expect(first.statusCode).toBe(201);
    expect(first.json()).toEqual({
      status: 'delivered',
      messageId: expect.any(String),
      clientMessageId,
    });

    const stopped = await api.app.inject({ method: 'DELETE', url: `/api/sessions/${sessionId}` });
    expect(stopped.statusCode).toBe(200);

    const retry = await sendMessage(agentId, { clientMessageId });
    expect(retry.statusCode).toBe(201);
    expect(retry.json()).toEqual(first.json());
    const fresh = await sendMessage(agentId, { clientMessageId: randomUUID() });
    expect(fresh.statusCode).toBe(409);
    expect(fresh.json()).toMatchObject({ code: 'SESSION_NOT_RUNNING' });
    expect(terminalWrites().map((argv) => argv[1])).toEqual(['paste-buffer', 'send-keys']);
  });

  it('returns one receipt when concurrent sends both reach the pool', async () => {
    const clientMessageId = randomUUID();
    const activeSessions = api.app.get(ActiveSessionLookup);
    const getActiveSession = activeSessions.getActiveSession.bind(activeSessions);
    let releaseFirst!: () => void;
    const secondReachedSessionCheck = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    // Both requests must miss the receipt lookup so the session pool decides which one delivers.
    jest
      .spyOn(activeSessions, 'getActiveSession')
      .mockImplementationOnce(async (...args) => {
        await secondReachedSessionCheck;
        return getActiveSession(...args);
      })
      .mockImplementationOnce((...args) => {
        releaseFirst();
        return getActiveSession(...args);
      });

    const [first, retry] = await Promise.all([
      sendMessage(agentId, { clientMessageId }),
      sendMessage(agentId, { clientMessageId }),
    ]);

    expect(first.statusCode).toBe(201);
    expect(retry.statusCode).toBe(201);
    expect(first.json()).toEqual({
      status: 'delivered',
      clientMessageId,
      messageId: expect.any(String),
    });
    expect(retry.json()).toEqual(first.json());
    expect(terminalWrites().filter((argv) => argv[1] === 'paste-buffer')).toHaveLength(1);
  });

  it('dismisses the open question before pasting and leaves a new question open on replay', async () => {
    setQuestion();
    const clientMessageId = randomUUID();
    expect((await sendMessage(agentId, { clientMessageId })).statusCode).toBe(201);
    expect(terminalWrites()).toEqual([
      ['tmux', 'send-keys', '-t', `=${tmuxName}:`, 'Escape'],
      ['tmux', 'paste-buffer', '-b', expect.any(String), '-t', `=${tmuxName}:`],
      ['tmux', 'send-keys', '-t', `=${tmuxName}:`, 'Enter'],
    ]);
    expect((await readSession(sessionId, 'pending-questions')).json()).toEqual([]);

    setQuestion(sessionId, 'next-question');
    executor.reset();
    expect((await sendMessage(agentId, { clientMessageId })).statusCode).toBe(201);
    expect(executor.calls).toEqual([]);
    expect((await readSession(sessionId, 'pending-questions')).json()).toMatchObject([
      { toolUseId: 'next-question' },
    ]);
  });

  it('does not Escape on ordinary chat after a missed close and a resolved replacement', async () => {
    setQuestion();
    setQuestion(sessionId, 'next-question');
    api.app.get(PendingAskUserQuestionService).clearByToolUseId(sessionId, 'next-question');
    expect((await sendMessage(agentId)).statusCode).toBe(201);
    expect(terminalWrites().map((argv) => argv.at(-1))).not.toContain('Escape');
    expect((await readSession(sessionId, 'pending-questions')).json()).toEqual([]);
  });

  it('clears only the answered question when a new one opens during delivery', async () => {
    setQuestion();
    const run = executor.run.bind(executor);
    jest.spyOn(executor, 'run').mockImplementation(async (options) => {
      const result = await run(options);
      if (options.argv[1] === 'send-keys' && options.argv.at(-1) === 'Enter') {
        setQuestion(sessionId, 'next-question');
      }
      return result;
    });

    expect((await sendMessage(agentId)).statusCode).toBe(201);
    const pending = await readSession(sessionId, 'pending-questions');
    expect(pending.statusCode).toBe(200);
    expect(pending.json()).toEqual([expect.objectContaining({ toolUseId: 'next-question' })]);
  });

  it('sends an allowed key through the terminal facade', async () => {
    const response = await sendKey(sessionId, 'Down');

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    expect(terminalWrites()).toEqual([['tmux', 'send-keys', '-t', `=${tmuxName}:`, 'Down']]);
  });

  it('rejects a key outside the allowed set', async () => {
    const response = await sendKey(sessionId, 'C-c');

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'INVALID_KEY' });
    expect(executor.calls).toEqual([]);
  });

  it.each([undefined, 2000])(
    'captures a plain-text screen with lines=%s',
    async (requestedLines) => {
      const lines = requestedLines ?? 0;
      const text = 'Screen output\n';
      executor.enqueueResponse({ type: 'success', stdout: text });
      const response = await readSession(sessionId, 'screen', projectId, requestedLines);

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ text, lines, capturedAt: expect.any(String) });
      expect(executor.calls.map(({ argv }) => argv)).toEqual([
        ['tmux', 'capture-pane', '-p', '-S', `-${lines}`, '-t', `=${tmuxName}:`],
      ]);
    },
  );

  it('rejects a screen request over 2000 lines before running a capture', async () => {
    const response = await readSession(sessionId, 'screen', projectId, 2001);

    expect(response.statusCode).toBe(400);
    expect(executor.calls).toEqual([]);
  });

  it('serializes only the open questions for the requested session', async () => {
    const { toolUseId, questions, createdAt, expiresAt } = setQuestion();
    const otherSessionId = randomUUID();
    setQuestion(otherSessionId);
    try {
      const response = await readSession(sessionId, 'pending-questions');

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual([{ toolUseId, questions, createdAt, expiresAt }]);
    } finally {
      api.app.get(PendingAskUserQuestionService).clearBySession(otherSessionId);
    }
  });

  const actions = [
    { path: 'keys', request: (target: string, project: string) => sendKey(target, 'Up', project) },
    {
      path: 'screen',
      request: (target: string, project: string) => readSession(target, 'screen', project),
    },
    {
      path: 'pending-questions',
      request: (target: string, project: string) =>
        readSession(target, 'pending-questions', project),
    },
  ];

  it.each(actions)('$path refuses a session from another project', async ({ request }) => {
    const response = await request(sessionId, foreignProjectId);

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'forbidden' });
    expect(response.json().details).toEqual({
      code: 'SESSION_PROJECT_MISMATCH',
      sessionId,
      projectId: foreignProjectId,
    });
    expect(executor.calls).toEqual([]);
  });

  it.each(actions)(
    '$path cannot access a standalone provider login terminal',
    async ({ request }) => {
      const loginId = randomUUID();
      const registry = api.app.get(TerminalSessionRegistry);
      registry.create(loginId, 'provider-login');
      try {
        const response = await request(loginId, projectId);

        expect(response.statusCode).toBe(404);
        expect(executor.calls).toEqual([]);
      } finally {
        registry.dispose(loginId);
      }
    },
  );
});
