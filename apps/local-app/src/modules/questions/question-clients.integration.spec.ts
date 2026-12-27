import { randomUUID } from 'node:crypto';
import { LiveQuestionSchema, type LiveQuestion } from '@devchain/shared';
import { createApiTestApp } from '../../common/test/api-test-app';
import { seedRemoteProject } from '../../common/test/remote-project.fixture';
import { TunnelHandlerService } from '../cloud-tunnel/services/tunnel-handler.service';
import { E2eeDeviceStoreService } from '../e2ee/services/e2ee-device-store.service';
import { PairedDeviceWorkspaceAccessService } from '../e2ee/services/paired-device-workspace-access.service';
import { McpService } from '../mcp/services/mcp.service';
import { OperationCatalog } from '../operator-mcp/operation-catalog';
import { OperatorMcpService } from '../operator-mcp/operator-mcp.service';
import { ProjectWriteGate } from '../storage/write-gate/project-write-gate';
import { TerminalIOService } from '../terminal/services/terminal-io/terminal-io.service';
import { TerminalSessionRegistry } from '../terminal/services/terminal-session/terminal-session-registry';

function target({ sessionId, runId, revision }: LiveQuestion) {
  return { sessionId, runId, revision, actionKey: randomUUID() };
}

// Only a shared application graph can prove that HTTP, Operator and the mobile
// dispatcher race against the same decision. The phone starts after decryption.
it('shares grants, decisions and run lifetime across the three question clients', async () => {
  const api = await createApiTestApp((builder) =>
    builder.overrideProvider(TunnelHandlerService).useClass(TunnelHandlerService),
  );
  try {
    const { app, sqlite } = api;
    const {
      workspaceId,
      projectId,
      memberAgentId,
      sessionId: ownerSession,
    } = seedRemoteProject(sqlite);
    const sessionId = randomUUID();
    const registry = app.get(TerminalSessionRegistry);
    sqlite
      .prepare(
        "UPDATE sessions SET status='running',ended_at=NULL,tmux_session_id='owner' WHERE id=?",
      )
      .run(ownerSession);
    sqlite
      .prepare(
        "INSERT INTO sessions(id,agent_id,status,tmux_session_id,started_at,created_at,updated_at) VALUES (?,?,'running','requester','now','now','now')",
      )
      .run(sessionId, memberAgentId);
    registry.create(ownerSession, 'owner');
    registry.create(sessionId, 'requester');
    const io = jest.mocked(app.get(TerminalIOService));
    io.checkSession.mockResolvedValue('alive');
    io.deliver.mockResolvedValue({ confirmed: true, nonce: 'fixture', retryCount: 0 });
    const senderKid = 'synthetic';
    app
      .get(E2eeDeviceStoreService)
      .add({ kid: senderKid, publicKeyB64: Buffer.alloc(32, 7).toString('base64') });
    const mobile = (method: string, params: Record<string, unknown>) =>
      app
        .get(TunnelHandlerService)
        .handle({ jsonrpc: '2.0', id: randomUUID(), method, params }, { senderKid });
    const scope = { projectId, sessionId };
    const list = () => mobile('chat.listLiveQuestions', scope);
    const apply = (q: LiveQuestion, input: object) =>
      mobile('chat.applyQuestionAction', { projectId, requestId: q.requestId, input });
    const web = (q: LiveQuestion, payload: object, operation = 'action') =>
      app.inject({
        method: 'POST',
        url: `/api/projects/${q.projectId}/questions/${q.requestId}/${operation}`,
        payload,
      });
    const webRead = (q: LiveQuestion) => web(q, { sessionId, runId: q.runId }, 'read');
    const phoneRead = (q: LiveQuestion) =>
      mobile('chat.markQuestionRead', {
        projectId: q.projectId,
        sessionId,
        runId: q.runId,
        requestId: q.requestId,
      });
    const ask = async (key: string, choices?: LiveQuestion['choices']) =>
      LiveQuestionSchema.parse(
        (
          await app
            .get(McpService)
            .handleToolCall('devchain_ask_user', { sessionId, requestKey: key, text: key, choices })
        ).data,
      );
    const discussion = await ask('Constraints?');
    const q = await ask('Proceed?', [{ id: 'yes', label: 'Yes' }]);
    expect(
      app
        .get(OperationCatalog)
        .list()
        .filter(({ domain }) => domain === 'questions')
        .map(({ id }) => id),
    ).toEqual(['questions.apply-action', 'questions.get', 'questions.list']);
    expect(discussion).not.toHaveProperty('readAt');
    expect(await list()).toMatchObject({ error: { message: 'Workspace access denied' } });
    expect(await phoneRead(discussion)).toMatchObject({
      error: { message: 'Workspace access denied' },
    });
    await app.get(PairedDeviceWorkspaceAccessService).updateAccess(senderKid, [workspaceId]);
    expect((await web(q, target(q), 'read')).statusCode).toBe(400);
    expect((await web(q, { sessionId: ownerSession, runId: q.runId }, 'read')).statusCode).toBe(
      409,
    );
    expect((await webRead({ ...q, runId: randomUUID() })).statusCode).toBe(409);
    expect((await phoneRead({ ...q, runId: randomUUID() })).error?.data).toMatchObject({
      code: 'conflict',
    });
    const gate = app.get(ProjectWriteGate);
    const remote = await api.storage.createRemote({
      name: 'Question fixture',
      kind: 'address',
      baseUrl: 'https://questions.example.test',
    });
    await api.storage.createRemoteProjectBinding({ projectId, remoteId: remote.id });
    await api.storage.updateRemoteProjectBinding(projectId, { state: 'remote' });
    await gate.refresh();
    expect((await webRead(discussion)).statusCode).toBe(423);
    expect((await phoneRead(discussion)).error?.data).toMatchObject({ code: 'PROJECT_REMOTE' });
    await api.storage.deleteRemoteProjectBinding(projectId);
    await gate.refresh();

    const other = await api.storage.createProject({
      workspaceId,
      name: 'Other project',
      rootPath: `${api.rootDir}/other`,
      description: null,
      isTemplate: false,
    });
    const wrongProject = { ...discussion, projectId: other.id };
    const mismatch = {
      code: 'forbidden',
      details: { code: 'SESSION_PROJECT_MISMATCH', sessionId, projectId: other.id },
    };
    const deniedPhone = await phoneRead(wrongProject);
    expect(deniedPhone.error).toMatchObject({ code: -32603, data: mismatch });
    expect(JSON.stringify(deniedPhone.error)).not.toContain(projectId);
    const deniedWeb = await webRead(wrongProject);
    expect(deniedWeb.statusCode).toBe(403);
    expect(deniedWeb.json()).toMatchObject(mismatch);
    expect(deniedWeb.body).not.toContain(projectId);
    expect(await list()).toMatchObject({
      result: [
        { requestId: discussion.requestId, readAt: null },
        { requestId: q.requestId, readAt: null },
      ],
    });
    const [browserRead, mobileRead] = await Promise.all([
      webRead(discussion),
      phoneRead(discussion),
    ]);
    expect(browserRead.statusCode).toBe(200);
    expect(browserRead.headers['cache-control']).toBe('no-store');
    const read = browserRead.json<{ readAt: number }>();
    expect(read).toEqual({ readAt: expect.any(Number) });
    expect(mobileRead.result).toEqual(read);
    gate.markFrozen(projectId, new Date().toISOString());
    expect((await webRead(discussion)).statusCode).toBe(423);
    expect((await phoneRead(discussion)).error?.data).toMatchObject({ code: 'PROJECT_FROZEN' });
    gate.markThawed(projectId);
    expect((await webRead(discussion)).json()).toEqual(read);
    expect((await phoneRead(discussion)).result).toEqual(read);
    expect(await list()).toMatchObject({
      result: [
        { ...discussion, ...read, actions: ['answer', 'delegate', 'escalate'] },
        { readAt: null },
      ],
    });
    expect(io.deliver).not.toHaveBeenCalled();
    const escalate = { ...target(q), action: 'escalate' };
    const forwarded = LiveQuestionSchema.parse((await apply(q, escalate)).result);
    expect(forwarded).toMatchObject({
      state: 'open',
      escalation: 'sent',
      readAt: expect.any(Number),
    });
    // The installed phone keeps its strict controls even when the page replays its action.
    expect(forwarded.actions).toEqual(['answer', 'delegate']);
    expect((await web(q, escalate)).json()).toEqual({
      ...forwarded,
      actions: [...forwarded.actions, 'keep'],
    });
    expect(io.deliver.mock.calls.map(([pane]) => pane.name)).toEqual(['owner']);

    const respond = (question: LiveQuestion) => ({
      ...target(question),
      action: 'answer',
      choiceId: 'yes',
    });
    const phone = respond(forwarded);
    const browser = respond(forwarded);
    const [phoneReply, webReply] = await Promise.all([apply(q, phone), web(q, browser)]);
    const winner = webReply.statusCode === 200 ? browser : phone;
    if (winner === browser) expect(phoneReply.error).toMatchObject({ data: { code: 'conflict' } });
    else expect(webReply.statusCode).toBe(409);
    expect(winner === browser ? webReply.json() : phoneReply.result).toMatchObject({
      state: 'answered',
      notice: 'sent',
      result: { actionKey: winner.actionKey },
    });
    expect(
      await mobile('chat.getLiveQuestion', { ...scope, requestId: q.requestId }),
    ).toMatchObject({
      result: { state: 'answered', result: { responder: 'User', actionKey: winner.actionKey } },
    });
    expect(await list()).toMatchObject({ result: [{ requestId: discussion.requestId }] });
    expect((await webRead(q)).statusCode).toBe(409);
    expect((await phoneRead(q)).error?.data).toMatchObject({ code: 'conflict' });

    const grant = LiveQuestionSchema.parse(
      (await web(discussion, { ...target(discussion), action: 'delegate' })).json(),
    );
    const body = { ...target(grant), action: 'answer', text: 'Keep the current scope' };
    const result = await app.get(OperatorMcpService).callTool(
      'devchain_operations_write',
      {
        operation: 'questions.apply-action',
        params: { projectId, requestId: grant.requestId },
        body,
      },
      { kind: 'local' },
    );
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result)).not.toContain('readAt');
    expect(
      await mobile('chat.getLiveQuestion', { ...scope, requestId: grant.requestId }),
    ).toMatchObject({ result: { result: { responder: 'Operator', actionKey: body.actionKey } } });
    expect(await list()).toMatchObject({ result: [] });
    const browserList = async () =>
      (await app.inject('/api/projects/' + projectId + '/questions')).json();
    expect(await browserList()).toMatchObject({
      items: [],
      operatorAnswers: [
        {
          requestId: grant.requestId,
          operatorAnswer: { basis: 'question', at: expect.any(Number) },
        },
      ],
    });
    registry.dispose(sessionId);
    expect(await browserList()).toEqual({ items: [] });
    registry.create(sessionId, 'requester');
    expect((await apply(q, phone)).error).toMatchObject({ data: { code: 'not_found' } });
    const replacement = await ask('Constraints?');
    expect((await webRead(discussion)).statusCode).toBe(409);
    expect((await phoneRead(discussion)).error?.data).toMatchObject({ code: 'conflict' });
    expect(await list()).toMatchObject({
      result: [{ requestId: replacement.requestId, readAt: null }],
    });
    expect(io.deliver.mock.calls.map(([pane]) => pane.name)).toEqual([
      'owner',
      'requester',
      'requester',
    ]);
  } finally {
    await api.close();
  }
});
