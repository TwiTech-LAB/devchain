// The SDK transports, real registry and migrated SQLite must agree on one live caller per request.
import { randomUUID } from 'node:crypto';
import { LiveQuestionSchema, type LiveQuestion } from '@devchain/shared';
import { TerminalSessionRegistry } from '../terminal/services/terminal-session/terminal-session-registry';
import { TerminalIOService } from '../terminal/services/terminal-io/terminal-io.service';
import { EventsService } from '../events/services/events.service';
import { PendingAskUserQuestionService } from '../hooks/services/pending-ask-user-question.service';
import { createTrackCheckoutFixture, createTrackInput } from '../../../test/factories/track';
import { createApiTestApp, type ApiTestApp } from '../../common/test/api-test-app';
import {
  seedRemoteProject,
  type SeededRemoteProject,
} from '../../common/test/remote-project.fixture';
import { trackMcpPath, TRACK_MCP_SESSION_HEADER } from '../../common/track-mcp';
import { TeamsStore } from '../teams/storage/teams.store';
import { McpService } from './services/mcp.service';

interface Connection {
  url: string;
  sessionId?: string;
  modern?: boolean;
}

describe('Track-bound MCP', () => {
  let api: ApiTestApp;
  let seed: SeededRemoteProject;
  const checkout = createTrackCheckoutFixture();

  beforeEach(async () => {
    api = await createApiTestApp();
    seed = seedRemoteProject(api.sqlite);
    api.sqlite
      .prepare("UPDATE sessions SET status = 'running', ended_at = NULL WHERE id = ?")
      .run(seed.sessionId);
  });

  afterEach(async () => {
    await api.close();
    await checkout.cleanup();
  });

  async function launch(name: string, fork = true) {
    const { projectId, profileId, configId, leadAgentId } = seed;
    const trackId = randomUUID();
    const input = createTrackInput(projectId, name, { id: trackId });
    if (fork) {
      await api.storage.reserveTrackFork(
        {
          projectId,
          name,
          requestId: randomUUID(),
          sourceSessionId: seed.sessionId,
          expectedAgentId: leadAgentId,
        },
        { ...input, id: trackId },
      );
    } else {
      await api.storage.createTrack(input);
    }
    const agent = await api.storage.createAgent({
      name,
      projectId,
      trackId,
      profileId,
      providerConfigId: configId,
    });
    if (fork) {
      await api.storage.runInSyncTransaction(() =>
        api.storage.activateTrackInTransaction(trackId, {
          branch: input.branch,
          baseBranch: input.baseBranch,
          baseSha: input.baseSha,
          ownerAgentId: null,
          disabledAgentIds: [],
          agentCopies: new Map([[leadAgentId, agent]]),
        }),
      );
    }
    await api.storage.createWorktree({
      projectId,
      trackId,
      name,
      path: await checkout.create(),
      branch: input.branch,
      baseBranch: input.baseBranch,
      baseSha: input.baseSha,
      createdByType: 'user',
    });
    const sessionId = randomUUID();
    api.sqlite
      .prepare(
        `INSERT INTO sessions
      (id, agent_id, status, started_at, created_at, updated_at)
      VALUES (?, ?, 'running', 'now', 'now', 'now')`,
      )
      .run(sessionId, agent.id);
    return { url: trackMcpPath(trackId), sessionId, trackId, agentId: agent.id };
  }

  async function call({ url, sessionId, modern }: Connection, name: string, args: object) {
    const version = '2026-07-28';
    const response = await api.app.inject({
      method: 'POST',
      url,
      headers: {
        accept: modern ? 'application/json' : 'application/json, text/event-stream',
        ...(sessionId && { [TRACK_MCP_SESSION_HEADER]: sessionId }),
        ...(modern && {
          'mcp-protocol-version': version,
          'mcp-method': 'tools/call',
          'mcp-name': name,
        }),
      },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name,
          arguments: args,
          ...(modern && {
            _meta: {
              'io.modelcontextprotocol/protocolVersion': version,
              'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          }),
        },
      },
    });
    expect(response.statusCode).toBe(200);
    const { result } = response.json<{
      result: { isError?: boolean; content: Array<{ text: string }> };
    }>();
    return JSON.parse(
      result.content[result.isError && url !== '/operator/mcp' ? 1 : 0].text,
    ) as unknown;
  }

  function bindTerminal(id: string) {
    const name = 'synthetic-' + id;
    api.sqlite.prepare('UPDATE sessions SET tmux_session_id = ? WHERE id = ?').run(name, id);
    api.app.get(TerminalSessionRegistry).create(id, name);
  }

  function operator(tool: 'find' | 'read' | 'write', args: object) {
    return call({ url: '/operator/mcp' }, 'devchain_operations_' + tool, args);
  }

  function action(q: LiveQuestion) {
    return {
      sessionId: q.sessionId,
      runId: q.runId,
      revision: q.revision,
      actionKey: randomUUID(),
    };
  }

  // This route group needs both real MCP transports: the session supplies the requester
  // and only the in-process Operator dispatcher can mark a Fastify request as delegated.
  it('shares one decision between fork MCP, project HTTP and delegated Operator MCP', async () => {
    const fork = await launch('questions');
    const { projectId, sessionId } = seed;
    bindTerminal(fork.sessionId);
    bindTerminal(sessionId);
    const terminal = jest.mocked(api.app.get(TerminalIOService));
    terminal.deliver.mockResolvedValue({ confirmed: true, nonce: 'fixture', retryCount: 0 });
    const text = 'Choose ' + randomUUID();
    const args = {
      sessionId,
      requestKey: 'release',
      text,
      choices: [{ id: 'later', label: 'Next week' }],
      recommendedChoiceId: 'later',
    };
    const q = LiveQuestionSchema.parse(await call(fork, 'devchain_ask_user', args));
    expect(q).toMatchObject({
      text,
      trackId: fork.trackId,
      agentId: fork.agentId,
      sessionId: fork.sessionId,
      projectId,
      revision: 1,
      recommendedChoiceId: 'later',
    });
    expect(await call(fork, 'devchain_ask_user', args)).toEqual(q);
    const params = { projectId, requestId: q.requestId };
    const url = '/api/projects/' + projectId + '/questions';
    const list = await api.app.inject({ method: 'GET', url });
    expect(list.headers['cache-control']).toBe('no-store');
    expect(list.json()).toMatchObject({
      items: [{ ...params, actions: expect.arrayContaining(['delegate']) }],
    });
    expect(await operator('find', { domain: 'questions' })).toMatchObject({
      operations: expect.arrayContaining([
        expect.objectContaining({ id: 'questions.get', effect: 'read' }),
        expect.objectContaining({ id: 'questions.list', effect: 'read' }),
        expect.objectContaining({ id: 'questions.apply-action', effect: 'write' }),
      ]),
    });
    const read = () => operator('read', { operation: 'questions.get', params });
    expect(await read()).toMatchObject({ requestId: q.requestId, actions: [] });
    const write = (body: object) =>
      operator('write', { operation: 'questions.apply-action', params, body });
    const human = (body: object) =>
      api.app.inject({ method: 'POST', url: url + '/' + q.requestId + '/action', payload: body });
    const grant = { ...action(q), action: 'delegate' };
    expect(await write(grant)).toMatchObject({ status: 403 });
    expect(await write({ ...action(q), action: 'answer', choiceId: 'later' })).toMatchObject({
      status: 403,
    });
    expect((await human({ ...grant, actor: 'User' })).statusCode).toBe(400);
    const granted = LiveQuestionSchema.parse((await human(grant)).json());
    expect(await read()).toMatchObject({ delegated: true, actions: ['answer'] });
    const revoked = LiveQuestionSchema.parse(
      (await human({ ...action(granted), action: 'revoke' })).json(),
    );
    expect(await write({ ...action(granted), action: 'answer', choiceId: 'later' })).toMatchObject({
      status: 409,
    });
    expect(await write({ ...action(revoked), action: 'answer', choiceId: 'later' })).toMatchObject({
      status: 403,
    });
    const current = LiveQuestionSchema.parse(
      (await human({ ...action(revoked), action: 'delegate' })).json(),
    );
    const answer = { ...action(current), action: 'answer', choiceId: 'later' };
    expect(await write({ ...answer, actor: 'User' })).toMatchObject({ code: 'VALIDATION_ERROR' });
    const decided = LiveQuestionSchema.parse(await write(answer));
    expect(decided).toMatchObject({
      state: 'answered',
      notice: 'sent',
      result: {
        responder: 'Operator',
        choiceId: 'later',
        text: 'Next week',
        actionKey: answer.actionKey,
      },
    });
    expect(await write(answer)).toEqual(decided);
    expect(terminal.deliver).toHaveBeenCalledTimes(1);
    expect(
      await call(fork, 'devchain_question_status', { sessionId, requestId: q.requestId }),
    ).toEqual(decided);
    expect(
      await call({ url: '/mcp' }, 'devchain_question_status', {
        sessionId,
        requestId: q.requestId,
      }),
    ).toMatchObject({ code: 'FORBIDDEN' });
    expect(await operator('read', { operation: 'questions.list', params: { projectId } })).toEqual({
      items: [],
    });
    expect(
      api.sqlite.prepare('SELECT id FROM events WHERE instr(payload_json, ?) > 0').all(text),
    ).toEqual([]);
  });

  it('allows only the live requester to close a discussion and rejects a restored caller', async () => {
    const { sessionId, projectId } = seed;
    bindTerminal(sessionId);
    const main = { url: '/mcp' };
    const request = {
      sessionId: sessionId.slice(0, 8),
      requestKey: 'talk',
      text: 'Discuss?',
      userOnly: true,
    };
    expect(
      await call(main, 'devchain_ask_user', { ...request, agentId: seed.leadAgentId }),
    ).toMatchObject({ code: 'VALIDATION_ERROR' });
    const q = LiveQuestionSchema.parse(await call(main, 'devchain_ask_user', request));
    expect(q).toMatchObject({ trackId: null, choices: [], userOnly: true });
    const url = '/api/projects/' + projectId + '/questions/' + q.requestId;
    const grant = { ...action(q), action: 'delegate' };
    expect(
      (await api.app.inject({ method: 'POST', url: url + '/action', payload: grant })).statusCode,
    ).toBe(403);
    const params = { projectId, requestId: q.requestId };
    expect(
      await operator('write', {
        operation: 'questions.apply-action',
        params,
        body: { ...action(q), action: 'answer', text: 'Approved' },
      }),
    ).toMatchObject({ status: 403 });
    const close = { ...action(q), requestId: q.requestId, action: 'resolve' };
    expect(await call(main, 'devchain_question_resolve', close)).toMatchObject({
      state: 'resolved',
      result: null,
    });
    const other = LiveQuestionSchema.parse(
      await call(main, 'devchain_ask_user', { ...request, requestKey: 'cancel' }),
    );
    expect(
      await call(main, 'devchain_question_resolve', {
        ...action(other),
        requestId: other.requestId,
        action: 'withdraw',
      }),
    ).toMatchObject({ state: 'withdrawn' });
    const registry = api.app.get(TerminalSessionRegistry);
    registry.dispose(sessionId);
    bindTerminal(sessionId);
    expect(await call(main, 'devchain_question_resolve', close)).toMatchObject({
      code: 'NOT_FOUND',
    });
    expect((await api.app.inject({ method: 'GET', url })).statusCode).toBe(404);
  });

  it('attributes direct HTTP answers to the user and rejects unrelated project and Vault fields', async () => {
    const { projectId, sessionId } = seed;
    bindTerminal(sessionId);
    const main = { url: '/mcp' };
    const q = LiveQuestionSchema.parse(
      await call(main, 'devchain_ask_user', {
        sessionId,
        requestKey: 'date',
        text: 'When?',
        userOnly: true,
      }),
    );
    const path = (id: string) => '/api/projects/' + id + '/questions/' + q.requestId + '/action';
    const answer = { ...action(q), action: 'answer', text: 'Friday' };
    expect(
      (await api.app.inject({ method: 'POST', url: path(randomUUID()), payload: answer }))
        .statusCode,
    ).toBe(404);
    expect(
      (
        await api.app.inject({
          method: 'POST',
          url: path(projectId),
          payload: { ...answer, vaultRequestId: randomUUID() },
        })
      ).statusCode,
    ).toBe(400);
    const accepted = await api.app.inject({
      method: 'POST',
      url: path(projectId),
      payload: answer,
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toMatchObject({
      state: 'answered',
      result: { responder: 'User', text: 'Friday' },
    });
  });

  it.each(['main', 'fork'])(
    'rejects a same-ID restore while resolving an ask from %s',
    async (scope) => {
      const { projectId } = seed;
      const fork = scope === 'fork' ? await launch('restore') : null;
      const sessionId = fork?.sessionId ?? seed.sessionId;
      bindTerminal(sessionId);
      const asking = api.app.get(McpService).handleToolCall(
        'devchain_ask_user',
        {
          sessionId,
          requestKey: 'before-restore',
          text: 'Ready?',
        },
        fork ? { trackId: fork.trackId, sessionId } : undefined,
      );
      api.app.get(TerminalSessionRegistry).dispose(sessionId);
      bindTerminal(sessionId);
      expect(await asking).toMatchObject({
        success: false,
        error: { code: 'INVALID_SESSION_BINDING' },
      });
      expect(
        await operator('read', { operation: 'questions.list', params: { projectId } }),
      ).toEqual({
        items: [],
      });
    },
  );

  it('keeps native pickers read-only across both HTTP caller types', async () => {
    const { projectId, sessionId, leadAgentId } = seed;
    bindTerminal(sessionId);
    const entry = api.app.get(PendingAskUserQuestionService).set({
      projectId,
      sessionId,
      agentId: leadAgentId,
      toolUseId: 'tool',
      claudeSessionId: 'test',
      questions: [
        {
          question: 'Pick?',
          header: 'Native',
          multiSelect: false,
          options: [{ label: 'Once', description: '' }],
        },
      ],
    })!;
    await api.app.get(EventsService).publish('claude.hooks.ask_user_question.pending', entry);
    const url = '/api/projects/' + projectId + '/questions';
    const list = await api.app.inject({ method: 'GET', url });
    const picker = LiveQuestionSchema.parse(list.json<{ items: unknown[] }>().items[0]);
    expect(picker).toMatchObject({ source: 'native', toolUseId: 'tool', actions: [] });
    const params = { projectId, requestId: picker.requestId };
    const body = { ...action(picker), action: 'answer', text: 'Once' };
    expect(
      await operator('write', { operation: 'questions.apply-action', params, body }),
    ).toMatchObject({ status: 403 });
    expect(
      (
        await api.app.inject({
          method: 'POST',
          url: url + '/' + picker.requestId + '/action',
          payload: body,
        })
      ).statusCode,
    ).toBe(403);
    expect(api.app.get(TerminalIOService).deliver).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'isolates parallel calls despite an inherited ID collision (modern=%s)',
    async (modern) => {
      const first = await launch('first');
      const second = await launch('second');
      const { projectId, sessionId } = seed;
      api.sqlite
        .prepare('UPDATE sessions SET inherited_session_ids = ? WHERE id = ?')
        .run(JSON.stringify([first.sessionId]), sessionId);
      for (const [name, { trackId, agentId }] of [
        ['first', first],
        ['second', second],
      ] as const) {
        await api.app
          .get(TeamsStore)
          .createTeam({ projectId, trackId, name, memberAgentIds: [agentId] });
        await api.storage.createEpic({
          projectId,
          trackId,
          title: name,
          statusId: seed.statusIds[0],
          agentId,
          description: null,
          data: null,
          tags: [],
        });
      }
      const main = { url: '/mcp', sessionId: first.sessionId };
      const queries = [first, second, main].map(async (connection) => {
        const [teams, epics] = await Promise.all([
          call({ ...connection, modern }, 'devchain_teams_list', {
            sessionId: sessionId.slice(0, 8),
          }),
          call({ ...connection, modern }, 'devchain_list_epics', { sessionId }),
        ]);
        return { teams, epics };
      });
      const [a, b, ordinary] = await Promise.all(queries);
      for (const [name, result] of [
        ['first', a],
        ['second', b],
      ] as const) {
        expect(result.teams).toMatchObject({ teams: [{ name }] });
        expect(result.epics).toMatchObject({ epics: [{ title: name }] });
      }
      expect(ordinary.teams).toMatchObject({ teams: [{ name: 'Builders' }] });
      expect(ordinary.epics).toMatchObject({
        epics: expect.arrayContaining([expect.objectContaining({ id: seed.rootEpicId })]),
        total: 3,
      });
    },
  );

  it('refuses missing, malformed, inherited, stale and mismatched launch IDs before any write', async () => {
    const fork = await launch('first');
    const other = await launch('second');
    const ordinary = await launch('ordinary', false);
    const inherited = randomUUID();
    const set = api.sqlite.prepare('UPDATE sessions SET inherited_session_ids = ? WHERE id = ?');
    set.run(JSON.stringify([inherited]), fork.sessionId);
    const write = (connection: Connection) =>
      call(connection, 'devchain_create_epic', {
        sessionId: seed.sessionId,
        title: 'Forbidden',
        statusName: 'New',
      });
    const refused = { code: 'INVALID_SESSION_BINDING' };
    for (const id of [
      undefined,
      'not-a-uuid',
      fork.sessionId.slice(0, 8),
      inherited,
      seed.sessionId,
      other.sessionId,
    ]) {
      expect(await write({ url: fork.url, sessionId: id })).toMatchObject(refused);
    }
    expect(await write(ordinary)).toMatchObject(refused);
    expect(await write({ url: fork.url, modern: true })).toMatchObject(refused);
    await api.storage.updateTrack(other.trackId, { status: 'removing' });
    expect(await write(other)).toMatchObject(refused);
    api.sqlite.prepare("UPDATE sessions SET status = 'stopped' WHERE id = ?").run(fork.sessionId);
    expect(await write(fork)).toMatchObject(refused);
    expect(api.sqlite.prepare("SELECT id FROM epics WHERE title = 'Forbidden'").all()).toEqual([]);
  });

  it('preserves optional caller omission, validates supplied arguments and keeps target IDs and text intact', async () => {
    const fork = await launch('first');
    const { sessionId, promptId } = seed;
    api.sqlite
      .prepare('UPDATE prompts SET content = ? WHERE id = ?')
      .run('{{agent_name}}', promptId);
    expect(await call(fork, 'devchain_get_prompt', { id: promptId })).toMatchObject({
      prompt: { content: '{{agent_name}}' },
    });
    expect(await call(fork, 'devchain_get_prompt', { id: promptId, sessionId })).toMatchObject({
      prompt: { content: 'first' },
    });
    expect(await call(fork, 'devchain_get_prompt', { id: promptId, sessionId: 'x' })).toMatchObject(
      { code: 'VALIDATION_ERROR' },
    );
    expect(await call(fork, 'devchain_list_epics', {})).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(await call(fork, 'devchain_teams_configs_list', { sessionId })).toMatchObject({
      code: 'FORBIDDEN_NOT_TEAM_LEAD',
    });
    api.sqlite.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
    const title = 'Keep ' + sessionId;
    expect(
      await call(fork, 'devchain_create_epic', { sessionId, title, statusName: 'New' }),
    ).toMatchObject({ id: expect.any(String), version: 1 });
    expect(api.sqlite.prepare('SELECT track_id FROM epics WHERE title = ?').all(title)).toEqual([
      { track_id: fork.trackId },
    ]);
  });

  it('checks the binding even without a caller argument and leaves nested session IDs unchanged', async () => {
    const fork = await launch('first');
    const data = { sessionId: seed.sessionId };
    const args = { epicId: seed.rootEpicId, type: 'note', data };
    expect(await call({ url: fork.url }, 'devchain_create_record', args)).toMatchObject({
      code: 'INVALID_SESSION_BINDING',
    });
    expect(await call(fork, 'devchain_list_sessions', {})).toMatchObject({
      sessions: expect.any(Array),
    });
    const result = await call(fork, 'devchain_create_record', args);
    expect(result).toMatchObject({ id: expect.any(String) });
    const records = await api.storage.listRecords(seed.rootEpicId);
    expect(records.items).toHaveLength(1);
    const stored = records.items[0].data;
    expect(typeof stored === 'string' ? JSON.parse(stored) : stored).toEqual(data);
  });
});
