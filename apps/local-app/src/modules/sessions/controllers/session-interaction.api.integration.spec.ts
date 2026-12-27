import { randomUUID } from 'node:crypto';
import { createApiTestApp, type ApiTestApp } from '../../../common/test/api-test-app';
import { PendingAskUserQuestionService } from '../../hooks/services/pending-ask-user-question.service';
import { MobileChatRpcService } from '../../cloud-tunnel/services/mobile-chat-rpc.service';
import { ProviderAdapterFactory } from '../../providers/adapters/provider-adapter.factory';
import { AgentReportStore } from '../services/agent-report.store';
import { ActiveSessionLookup } from '../services/active-session-lookup.service';
import { SessionsMessageLogReadFacade } from '../services/sessions-message-log-read.facade';
import { CliForegroundExecutor } from '../../terminal/services/process-executor/fake-process-executor';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import screens from '../../terminal/services/terminal-io/__fixtures__/prompt-screens.json';
import { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import { HumanPromptStateService } from '../../terminal/services/human-prompt-state.service';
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

  describe('when a key of the operator left a digit in the prompt', () => {
    const code = 'PROMPT_NOT_CLEAR';
    const text =
      'A key of the operator left text or a menu in the prompt of this agent. Nothing was sent. ' +
      'Clear the prompt, then send the message again.';
    let screen: 'digit' | 'empty';

    beforeEach(() => {
      screen = 'digit';
      jest
        .spyOn(api.app.get(ProviderAdapterFactory), 'getRuntimePromptBehaviorForAgent')
        .mockResolvedValue({ inputPromptMarker: '❯' });
      const terminal = api.app.get(TerminalSessionRegistry).get(sessionId)!;
      api.app
        .get(HumanPromptStateService)
        .captureTerminalInput(tmuxName)
        .recordGuardedKey({ lifetimeId: terminal.lifetimeId, key: '1', at: performance.now() });
      const run = executor.run.bind(executor);
      jest.spyOn(executor, 'run').mockImplementation(async (options) => {
        const result = await run(options);
        if (options.argv[1] !== 'display-message' || !options.argv.includes('capture-pane'))
          return result;
        const { rows, cursor } = screens.find(
          (s) => s.program === 'claude' && s.screen === screen,
        )!;
        const header = `${cursor.x} ${cursor.y} 80 24 0 0000 0 [0] 1 $1 1 %42 1234 ${tmuxName}`;
        return { ...result, stdout: `${header}\n${rows.join('\n')}\n` };
      });
    });

    it('refuses a message of the operator and each repeat with 409', async () => {
      const clientMessageId = randomUUID();
      const atTheSameTime = () =>
        Promise.all([1, 2].map(() => sendMessage(agentId, { clientMessageId })));
      for (const shown of ['digit', 'empty'] as const) {
        screen = shown;
        for (const response of await atTheSameTime()) {
          expect(response.statusCode).toBe(409);
          expect(response.json()).toMatchObject({ code, message: text });
        }
      }
      expect(terminalWrites()).toEqual([]);

      const fresh = await sendMessage(agentId, { clientMessageId: randomUUID() });
      expect(fresh.statusCode).toBe(201);
      expect(terminalWrites().map((argv) => argv[1])).toEqual(['paste-buffer', 'send-keys']);
    });

    it('refuses a message of the phone and its repeat with the same code', async () => {
      const phone = api.app.get(MobileChatRpcService, { strict: false });
      const params = { agentId, projectId, text: 'Use red', clientMessageId: randomUUID() };
      for (const shown of ['digit', 'empty'] as const) {
        screen = shown;
        await expect(phone.sendMessage(params)).rejects.toMatchObject({ code, message: text });
      }
      expect(terminalWrites()).toEqual([]);
      const clientMessageIds = [params.clientMessageId];
      await expect(
        phone.getPendingMessages({ agentId, projectId, clientMessageIds }),
      ).resolves.toMatchObject([{ status: 'failed', failureCode: 'tmux_error' }]);
      await phone.sendMessage({ ...params, clientMessageId: randomUUID() });
      expect(terminalWrites().map((argv) => argv[1])).toEqual(['paste-buffer', 'send-keys']);
    });
  });

  it('does not Escape on ordinary chat after a missed close and a resolved replacement', async () => {
    setQuestion();
    setQuestion(sessionId, 'next-question');
    api.app
      .get(PendingAskUserQuestionService)
      .clearByToolUseId(sessionId, 'next-question', 'answered');
    expect((await sendMessage(agentId)).statusCode).toBe(201);
    expect(terminalWrites().map((argv) => argv.at(-1))).not.toContain('Escape');
    expect((await readSession(sessionId, 'pending-questions')).json()).toEqual([]);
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

  const paneHeader = `0 2 80 24 0 0000 1 [0] 4321 $7 1700000000 %42 1234 ${tmuxName}\n`;
  const menu = '1. Continue the work\n2. Stop the work now\n';

  it('gives the visible text and its token from one reading', async () => {
    executor.enqueueResponse({ type: 'success', stdout: paneHeader + menu });
    const response = await readSession(sessionId, 'screen');

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      text: menu,
      lines: 0,
      capturedAt: expect.any(String),
      screenToken: expect.any(String),
    });
    expect(executor.calls.map(({ argv }) => argv[1])).toEqual(['display-message']);
  });

  it('gives the scrollback with the token of the visible screen, read before it', async () => {
    executor.enqueueResponse({ type: 'success', stdout: paneHeader + menu });
    executor.enqueueResponse({ type: 'success', stdout: `Earlier line\n${menu}` });
    const response = await readSession(sessionId, 'screen', projectId, 2000);

    expect(response.json()).toMatchObject({
      text: `Earlier line\n${menu}`,
      lines: 2000,
      screenToken: expect.any(String),
    });
    expect(executor.calls.map(({ argv }) => argv[1])).toEqual(['display-message', 'capture-pane']);
  });

  it('gives the screen without a token when the reading for the token fails', async () => {
    executor.enqueueResponse({ type: 'success', stdout: 'not a header\n' });
    executor.enqueueResponse({ type: 'success', stdout: menu });
    const response = await readSession(sessionId, 'screen');

    expect(response.json()).toEqual({ text: menu, lines: 0, capturedAt: expect.any(String) });
  });

  const post = (path: 'keys' | 'control-keys', payload: object, target = sessionId) =>
    api.app.inject({
      method: 'POST',
      url: `/api/sessions/${target}/${path}`,
      payload: { projectId, ...payload },
    });

  /** Answers like one pane with a CLI in front and gives the guarded tmux commands. */
  function tmuxPane() {
    const run = executor.run.bind(executor);
    const commands: string[] = [];
    jest.spyOn(executor, 'run').mockImplementation(async (options) => {
      const { argv } = options;
      const result = await run(options);
      if (argv.includes('capture-pane')) return { ...result, stdout: paneHeader + menu };
      if (argv[1] !== 'if-shell') return result;
      commands.push(argv[6]);
      const nonce = /(\S+)-written$/.exec(argv[6])![1];
      return { ...result, stdout: `${paneHeader}${menu}${nonce}-written\n` };
    });
    return commands;
  }
  const readToken = async (target = sessionId) =>
    (await readSession(target, 'screen')).json<{ screenToken: string }>().screenToken;

  it.each([
    { key: 'Home' },
    { key: 'F5' },
    { key: 'c' },
    { key: 'Up', modifiers: { shift: true } },
    { key: 'C-c', modifiers: { ctrl: true } },
    { key: 'Up', allowScreenChange: true },
  ])('refuses %j without a screen token and sends nothing', async (payload) => {
    const response = await post('keys', payload);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      outcome: 'refused',
      reason: 'screen_token_required',
      message: expect.stringContaining('sessions.get-screen'),
    });
    expect(executor.calls).toEqual([]);
  });

  it('takes false modifiers and allowScreenChange as not given', async () => {
    const payload = { key: 'Up', modifiers: { shift: false }, allowScreenChange: false };
    const response = await post('keys', payload);

    expect(response.json()).toEqual({ ok: true });
    expect(terminalWrites()).toEqual([['tmux', 'send-keys', '-t', `=${tmuxName}:`, 'Up']]);
  });

  it('rejects an unknown modifier name', async () => {
    const response = await post('keys', { key: 'Up', modifiers: { control: true } });

    expect(response.statusCode).toBe(400);
    expect(executor.calls).toEqual([]);
  });

  it.each([{ shift: true }, { ctrl: false, shift: true }])(
    'sends Up with %j and a token as Shift+Up',
    async (modifiers) => {
      const commands = tmuxPane();
      const screenToken = await readToken();
      const response = await post('keys', { key: 'Up', modifiers, screenToken });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        outcome: 'written',
        screenToken: expect.any(String),
      });
      expect(commands).toEqual([expect.stringContaining('send-keys -t %42 S-Up ;')]);
      expect(response.body).not.toMatch(/%42|1234|4321|interaction-agent/);
    },
  );

  it('sends Ctrl+C only as a control key, and names that operation in the refusal', async () => {
    const commands = tmuxPane();
    const screenToken = await readToken();
    const refused = await post('keys', { key: 'c', modifiers: { ctrl: true }, screenToken });

    expect(refused.json()).toMatchObject({
      outcome: 'refused',
      reason: 'key_not_supported',
      message: expect.stringContaining('sessions.send-control-key'),
    });
    expect(commands).toEqual([]);

    const response = await post('control-keys', { key: 'ctrl+c', screenToken });
    expect(response.json()).toMatchObject({ outcome: 'written' });
    expect(commands).toEqual([expect.stringContaining('send-keys -t %42 C-c ;')]);
  });

  it('requires a token for a control key', async () => {
    const response = await post('control-keys', { key: 'ctrl+d' });

    expect(response.statusCode).toBe(400);
    expect(executor.calls).toEqual([]);
  });

  it('refuses the token of another session with only the screen of the target', async () => {
    const commands = tmuxPane();
    const screenToken = await readToken();
    const registry = api.app.get(TerminalSessionRegistry);
    registry.dispose(sessionId);
    registry.create(sessionId, tmuxName);
    const response = await post('keys', { key: 'Up', screenToken });

    expect(response.json()).toMatchObject({ outcome: 'refused', reason: 'terminal_changed' });
    expect(commands).toEqual([]);
  });

  it.each(['keys', 'control-keys'] as const)(
    '%s answers not_running for a session without a terminal',
    async (path) => {
      api.app.get(TerminalSessionRegistry).dispose(sessionId);
      const response = await post(path, { key: 'ctrl+c', screenToken: 'token' });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ outcome: 'refused', reason: 'not_running' });
      expect(executor.calls).toEqual([]);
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

  const postToProject = (path: string, target: string, project: string, payload: object) =>
    api.app.inject({
      method: 'POST',
      url: `/api/sessions/${target}/${path}`,
      payload: { projectId: project, ...payload },
    });

  const actions = [
    { path: 'keys', request: (target: string, project: string) => sendKey(target, 'Up', project) },
    {
      path: 'guarded keys',
      request: (target: string, project: string) =>
        postToProject('keys', target, project, { key: 'Up', screenToken: 'token' }),
    },
    {
      path: 'control-keys',
      request: (target: string, project: string) =>
        postToProject('control-keys', target, project, { key: 'ctrl+c', screenToken: 'token' }),
    },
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

  it.each(actions)('$path does not find an unknown session', async ({ request }) => {
    const response = await request(randomUUID(), projectId);

    expect(response.statusCode).toBe(404);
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
