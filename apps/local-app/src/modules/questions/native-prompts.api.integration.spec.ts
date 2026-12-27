import captures from './__fixtures__/claude-receipts.json';
import { execFile } from 'node:child_process';
import { QuestionAnswerService } from '../hooks/services/question-answer.service';
import { HooksConfigService } from '../hooks/services/hooks-config.service';
import { TerminalIOService } from '../terminal/services/terminal-io/terminal-io.service';
import type { ScopedOperatorCaller } from '../operator-mcp/operator-scoped-caller';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SESSION_TRANSCRIPT_TURN_SIGNAL,
  type SessionTranscriptTurnSignal,
} from '../events/signals/session-turn-signals';
import { ProcessExecutor } from '../terminal/services/process-executor/process-executor.port';
import { DEFAULT_PROJECT_WORKSPACE_ID } from '../storage/db/schema';
import { SessionRowStore } from '../storage/sessions/session-row.store';
import { ProviderPromptPort } from '../terminal/services/provider-prompt/provider-prompt.port';
import { SessionLogPromptsService } from '../terminal/services/provider-prompt/session-log-prompts.service';
import { FakePane } from '../sessions/services/__test-utils__/prompt-hold-harness';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { LiveQuestionSchema, type LiveQuestion } from '@devchain/shared';
import { createApiTestApp, type ApiTestApp } from '../../common/test/api-test-app';
import { seedRemoteProject } from '../../common/test/remote-project.fixture';
import { MOBILE_RPC_CATALOG } from '../cloud-tunnel/services/mobile-rpc-contract.generated';
import { TunnelHandlerService } from '../cloud-tunnel/services/tunnel-handler.service';
import { E2eeDeviceStoreService } from '../e2ee/services/e2ee-device-store.service';
import { PairedDeviceWorkspaceAccessService } from '../e2ee/services/paired-device-workspace-access.service';
import {
  PendingAskUserQuestionService,
  PENDING_ASK_QUESTION_TTL_MS,
} from '../hooks/services/pending-ask-user-question.service';
import { nothingHeld } from '../../common/test/operator-held.fixture';
import { OperatorMcpService, type OperatorCaller } from '../operator-mcp/operator-mcp.service';
import {
  MAX_PROJECT_ENTRIES,
  ProjectChangeJournal,
} from '../project-changes/project-change-journal';
import { TerminalSessionRegistry } from '../terminal/services/terminal-session/terminal-session-registry';
import { ProjectChangesWaitService } from '../projects/services/project-changes-wait.service';
import { QuestionDeliveryService } from './question-delivery.service';
import { QuestionsService } from './questions.service';

const PRIVATE = 'PRIVATE-MARKER';
const TMUX = 'native-prompts';

/**
 * Layer: API integration. The hooks, the turn, the store, the lists, the change feed and the
 * dispatcher of the phone (after its decryption) have to agree on the same prompts. Only the
 * terminal is simulated. The tests report the requests for a permission to the store and open them
 * at once, because `open-prompt.api.integration.spec.ts` covers the way from the hook to there.
 */
describe('native prompts of one session', () => {
  const senderKid = 'paired-phone';
  let api: ApiTestApp;
  let projectId: string;
  let agentId: string;
  let leadAgentId: string;
  let workspaceId: string;
  let sessionId: string;
  let store: PendingAskUserQuestionService;

  beforeAll(async () => {
    api = await createApiTestApp((builder) =>
      builder.overrideProvider(TunnelHandlerService).useClass(TunnelHandlerService),
    );
    const seed = seedRemoteProject(api.sqlite);
    projectId = seed.projectId;
    workspaceId = seed.workspaceId;
    agentId = seed.memberAgentId;
    leadAgentId = seed.leadAgentId;
    api.app
      .get(E2eeDeviceStoreService)
      .add({ kid: senderKid, publicKeyB64: Buffer.alloc(32, 7).toString('base64') });
    await api.app
      .get(PairedDeviceWorkspaceAccessService)
      .updateAccess(senderKid, [seed.workspaceId]);
    store = api.app.get(PendingAskUserQuestionService);
    await api.app.get(HooksConfigService).ensureHooksConfig(api.rootDir);
    await api.app.listen(0, '127.0.0.1');
  });

  beforeEach(() => {
    sessionId = randomUUID();
    const now = new Date().toISOString();
    api.sqlite
      .prepare(
        `INSERT INTO sessions (id, agent_id, tmux_session_id, status, provider_name_at_launch, started_at, created_at, updated_at)
         VALUES (?, ?, ?, 'running', 'claude', ?, ?, ?)`,
      )
      .run(sessionId, agentId, TMUX, now, now, now);
    api.app.get(TerminalSessionRegistry).create(sessionId, TMUX);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    api.app.get(TerminalSessionRegistry).dispose(sessionId);
    store.clearBySession(sessionId);
    api.sqlite.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
  });

  afterAll(() => api?.close());

  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const get = async <T>(url: string, query: Record<string, string> = {}) => {
    const response = await api.app.inject({ method: 'GET', url, query });
    expect(response.statusCode).toBe(200);
    return response.json<T>();
  };
  const url = () => `/api/projects/${projectId}/questions`;
  const list = async () => (await get<{ items: LiveQuestion[] }>(url())).items;
  const phone = (method: string, params: object) =>
    api.app
      .get(TunnelHandlerService)
      .handle(
        { jsonrpc: '2.0', id: randomUUID(), method, params: { projectId, ...params } },
        { senderKid },
      );
  const operator = async (
    tool: 'read' | 'write',
    args: object,
    caller: OperatorCaller = { kind: 'local' },
  ) => {
    const { isError, content } = await api.app
      .get(OperatorMcpService)
      .callTool(`devchain_operations_${tool}`, args as Record<string, unknown>, caller);
    return { isError, text: (content as Array<{ text: string }>)[0].text };
  };

  async function hook(hookEventName: string, fields: object = {}) {
    const response = await api.app.inject({
      method: 'POST',
      url: '/api/hooks/events',
      payload: {
        projectId,
        agentId,
        sessionId,
        hookEventName,
        claudeSessionId: 'claude',
        tmuxSessionName: TMUX,
        firedAtMs: Date.now(),
        ...fields,
      },
    });
    expect(response.json()).toMatchObject({ ok: true, handled: true });
  }
  const askQuestion = (hookEventName: 'PreToolUse' | 'PostToolUse' = 'PreToolUse') =>
    hook(hookEventName, {
      toolName: 'AskUserQuestion',
      toolUseId: 'question-1',
      toolInput: {
        questions: [
          {
            header: 'Color',
            question: `${PRIVATE} question`,
            multiSelect: false,
            options: [{ label: 'Red', description: '' }],
          },
        ],
      },
    });
  const request = (subagentId: string | null, tool = 'Bash', firedAtMs = Date.now()) =>
    store.requestPermission({
      sessionId,
      subagent: subagentId === null ? null : { id: subagentId, type: `Explore ${PRIVATE}` },
      tool,
      firedAtMs,
    });
  const openPermission = (subagentId: string | null, tool?: string, uncertain = false) => {
    const { requestId } = request(subagentId, tool)!;
    expect(store.openPermission(sessionId, requestId, uncertain)).toBe(true);
    return requestId;
  };

  const read = async <T>(operation: string, query?: object, params: object = { id: projectId }) => {
    const { isError, text } = await operator('read', {
      operation,
      params,
      ...(query && { query }),
    });
    expect(isError).toBeFalsy();
    return { ...(JSON.parse(text) as T), raw: text };
  };
  interface Progress {
    agents: Array<{ id: string; waitingQuestion: boolean }>;
    waitingOnUser: { questions: number; items?: Array<Record<string, unknown>> };
  }
  const progress = () => read<Progress>('projects.get-progress');
  const listed = async () => {
    const { items } = await read<{
      items: Array<{ id: string; live: { waitingQuestions: number } }>;
    }>('projects.list-progress', { limit: 100 }, {});
    return items.find(({ id }) => id === projectId)!.live.waitingQuestions;
  };
  const opList = async () =>
    (await read<{ items: LiveQuestion[] }>('questions.list', undefined, { projectId })).items;
  const opGet = (requestId: string) =>
    read<LiveQuestion>('questions.get', undefined, { projectId, requestId });
  interface Changes {
    outcome: string;
    cursor: string;
    coverage?: unknown;
    groups?: Array<{ kind: string; steps: Array<{ code: string; requestId?: string }> }>;
  }
  const changes = (after?: string, waitMs?: number) =>
    read<Changes>('projects.get-changes', after ? { after, ...(waitMs && { waitMs }) } : undefined);
  const steps = ({ groups = [] }: Changes) =>
    groups.filter(({ kind }) => kind === 'native_prompt').flatMap((group) => group.steps);
  const promptSteps = (page: Changes) =>
    steps(page).map(({ code, requestId }) => [code, requestId]);

  /** One read of each, compared field by field. */
  async function agreed() {
    const status = await progress();
    const items = await opList();
    const rows = status.waitingOnUser.items ?? [];
    expect(rows.map(({ requestId }) => requestId)).toEqual(
      items.slice(0, 10).map(({ requestId }) => requestId),
    );
    expect(status.waitingOnUser.questions).toBe(items.length);
    expect(await listed()).toBe(items.length);
    for (const row of rows) {
      const { raw: _raw, ...item } = await opGet(row.requestId as string);
      expect(item).toMatchObject(items.find(({ requestId }) => requestId === row.requestId)!);
      expect(row).toEqual({
        requestId: item.requestId,
        revision: item.revision,
        agentId: item.agentId,
        sessionId: item.sessionId,
        kind: item.kind ?? 'question',
        source: item.source,
        provider: item.provider ?? null,
        subagent: !!item.subagent,
        uncertain: item.uncertain ?? false,
        ageMs: expect.any(Number),
        answerBy: item.answerBy,
      });
    }
    return { status, items };
  }

  function caller(agent = agentId, session = sessionId) {
    const { started_at: startedAt } = api.sqlite
      .prepare('SELECT started_at FROM sessions WHERE id = ?')
      .get(session) as { started_at: string };
    return { projectId, trackId: null, agentId: agent, sessionId: session, startedAt };
  }
  const askThroughDevChain = (requestKey: string) =>
    api.app
      .get(QuestionsService)
      .ask(caller(), { requestKey, text: `${PRIVATE} decision`, choices: [] });
  const decide = (question: LiveQuestion, action: 'delegate' | 'revoke') =>
    api.app.get(QuestionsService).act(projectId, question.requestId, 'User', {
      sessionId,
      runId: question.runId,
      revision: question.revision,
      actionKey: randomUUID(),
      action,
    });
  const answerAsOperator = ({ requestId, runId, revision }: LiveQuestion) =>
    operator('write', {
      operation: 'questions.apply-action',
      params: { projectId, requestId },
      body: { sessionId, runId, revision, actionKey: randomUUID(), action: 'answer', text: 'yes' },
    });

  it('shows a prompt of a sub-agent the same in status, changes, list and `get`, and wakes a waiting reader', async () => {
    const quiet = await progress();
    expect(quiet.waitingOnUser).toEqual({
      questions: 0,
      oldestQuestionAgeMs: null,
      vaultRequests: 0,
    });
    await hook('Stop');
    const { cursor } = await changes();
    const waiting = changes(cursor, 20_000);
    await wait(50);
    const startedAt = Date.now();
    const requestId = openPermission('sub-1');
    const woken = await waiting;
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(promptSteps(woken)).toEqual([['pending', requestId]]);
    expect(woken.coverage ?? (await changes()).coverage).toBeDefined();

    const { status, items } = await agreed();
    expect(items).toMatchObject([
      { requestId, agentId, kind: 'permission', provider: 'claude', answerBy: 'terminal' },
    ]);
    expect(status.agents.find(({ id }) => id === agentId)?.waitingQuestion).toBe(true);
    expect(status.raw).not.toMatch(/Bash|Explore|sub-1|PRIVATE/);
    expect(woken.raw).not.toMatch(/Bash|Explore|sub-1|PRIVATE/);

    const coverage = (await changes()).raw;
    expect(coverage).toContain('claude_prompts_not_seen');
  });

  it('counts every prompt of two agents and removes exactly the one that ends', async () => {
    const other = randomUUID();
    const now = new Date().toISOString();
    api.sqlite
      .prepare(
        `INSERT INTO sessions (id, agent_id, tmux_session_id, status, provider_name_at_launch, started_at, created_at, updated_at)
         VALUES (?, ?, 'other', 'running', 'claude', ?, ?, ?)`,
      )
      .run(other, leadAgentId, now, now, now);
    api.app.get(TerminalSessionRegistry).create(other, 'other');
    try {
      const own = openPermission('sub-1');
      await wait(5);
      const asked = await askThroughDevChain('one');
      await wait(5);
      const { requestId: theirs } = store.requestPermission({
        sessionId: other,
        subagent: null,
        tool: 'Bash',
      })!;
      store.openPermission(other, theirs);
      await wait(5);
      await askQuestion();

      const four = await agreed();
      expect(four.status.waitingOnUser.questions).toBe(4);
      expect(four.items).toMatchObject([
        // The question of the main agent hides the prompt of its sub-agent.
        { requestId: own, uncertain: true, revision: 2, actions: [], answerBy: 'terminal' },
        { requestId: asked.requestId, source: 'agent', actions: [], answerBy: 'user' },
        { requestId: theirs, agentId: leadAgentId },
        { kind: 'question', answerBy: 'user' },
      ]);
      const { cursor } = await changes();
      store.endSubagentPermission(sessionId, 'sub-1', Date.now() + 5);
      expect((await agreed()).items.map(({ requestId }) => requestId)).toEqual(
        four.items.map(({ requestId }) => requestId).filter((id) => id !== own),
      );
      expect(promptSteps(await changes(cursor))).toEqual([['cleared', own]]);
    } finally {
      api.app.get(TerminalSessionRegistry).dispose(other);
      store.clearBySession(other);
      api.sqlite.prepare('DELETE FROM sessions WHERE id = ?').run(other);
    }
  });

  it('names the 10 oldest of more prompts, and the true total', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => openPermission(`sub-${i}`));
    const { status } = await agreed();
    expect(status.waitingOnUser.questions).toBe(12);
    expect(status.waitingOnUser.items?.map(({ requestId }) => requestId)).toEqual(ids.slice(0, 10));
  });

  it('tells another prompt from the same count, also after the cursor expired', async () => {
    const first = openPermission(null);
    const { cursor } = await changes();
    await wait(5);
    store.endMainTurn(sessionId, 'hook', Date.now() + 5);
    await wait(20);
    const next = openPermission(null);

    expect(promptSteps(await changes(cursor))).toEqual([
      ['cleared', first],
      ['pending', next],
    ]);
    expect((await agreed()).items.map(({ requestId }) => requestId)).toEqual([next]);

    const journal = api.app.get(ProjectChangeJournal);
    for (let i = 0; i <= MAX_PROJECT_ENTRIES; i++)
      journal.append(projectId, {
        kind: 'question',
        code: 'opened',
        ref: randomUUID(),
        trackId: null,
        counters: { revision: 1 },
        related: { agentId, sessionId, runId: randomUUID() },
      });
    expect((await changes(cursor)).outcome).toBe('reset');
    const after = await agreed();
    expect(after.items.map(({ requestId }) => requestId)).toEqual([next]);
    expect(after.status.raw).not.toContain(first);
  });

  it('works out who may answer at each read, without a new revision or a change', async () => {
    await askQuestion();
    const question = store.getOpenQuestion(sessionId)!;
    const { cursor } = await changes();
    const answerBy = async () => {
      const [item] = (await agreed()).items;
      expect(item).toMatchObject({ requestId: question.requestId, revision: 1, actions: [] });
      return item.answerBy;
    };
    expect(await answerBy()).toBe('user');

    const service = api.app.get(QuestionsService);
    const send = jest.spyOn(api.app.get(QuestionDeliveryService), 'send');
    const reply = () => {
      const { runId, requestId } = service.nativeBinding(question)!;
      return service.replyToAskQuestion(
        {
          projectId,
          sessionId,
          runId,
          requestId,
          toolUseId: question.toolUseId,
          reply: { action: 'skip' },
        },
        agentId,
        async () => undefined,
      );
    };
    for (const [outcome, later] of [
      ['failed', 'user'],
      ['uncertain', 'terminal'],
    ] as const) {
      let finish!: (value: typeof outcome) => void;
      send.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
      const running = reply();
      expect(await answerBy()).toBe('terminal');
      finish(outcome);
      await running;
      expect(await answerBy()).toBe(later);
    }
    expect((await changes(cursor)).outcome).toBe('unchanged');

    // The reply can still arrive, so the terminal closes the question.
    await askQuestion('PostToolUse');
    const [ended] = steps(await changes(cursor));
    expect(ended).toMatchObject({ code: 'cleared', reason: 'answered', promptKind: 'question' });
    expect(ended).not.toHaveProperty('answerBy');
  });

  it('says in the changes only what is true at the opening and at the end', async () => {
    const { cursor } = await changes();
    await askQuestion();
    const question = store.getOpenQuestion(sessionId)!;
    const permission = openPermission('sub-1');
    jest.spyOn(api.app.get(QuestionDeliveryService), 'send').mockResolvedValueOnce('sent');
    const service = api.app.get(QuestionsService);
    const { runId, requestId } = service.nativeBinding(question)!;
    const { toolUseId } = question;
    const reply = { action: 'skip' } as const;
    await service.replyToAskQuestion(
      { projectId, sessionId, runId, requestId, toolUseId, reply },
      agentId,
      async () => undefined,
    );
    store.markPermissions(sessionId, false);
    await wait(5);
    store.endSubagentPermission(sessionId, 'sub-1', Date.now());

    const common = { seq: expect.any(Number), agentId, provider: 'claude' };
    const ofQuestion = { ...common, requestId, promptKind: 'question', subagent: false };
    const ofPermission = {
      ...common,
      requestId: permission,
      promptKind: 'permission',
      subagent: true,
    };
    expect(steps(await changes(cursor))).toEqual([
      { ...ofQuestion, code: 'pending', revision: 1, answerBy: 'user' },
      { ...ofPermission, code: 'pending', revision: 1, uncertain: true, answerBy: 'terminal' },
      { ...ofQuestion, code: 'cleared', reason: 'replied_by_message', revision: 1 },
      { ...ofPermission, code: 'cleared', reason: 'turn_ended', revision: 2 },
    ]);
  });

  it('leaves an old question to the terminal and drops it with its session', async () => {
    await askQuestion();
    const later = Date.now() + PENDING_ASK_QUESTION_TTL_MS + 1000;
    jest.spyOn(Date, 'now').mockReturnValue(later);
    expect((await agreed()).items).toMatchObject([{ revision: 1, answerBy: 'terminal' }]);
    jest.restoreAllMocks();
    store.clearBySession(sessionId);
    expect((await agreed()).items).toEqual([]);
    expect((await progress()).waitingOnUser).not.toHaveProperty('items');
  });

  it('refuses the operator once the right to answer is gone', async () => {
    const asked = await askThroughDevChain('delegated');
    const delegated = await decide(asked, 'delegate');
    expect((await agreed()).items).toMatchObject([{ answerBy: 'operator', actions: ['answer'] }]);
    const revoked = await decide(delegated, 'revoke');
    expect((await agreed()).items).toMatchObject([{ answerBy: 'user', actions: [] }]);
    expect(await answerAsOperator(revoked)).toMatchObject({ isError: true });

    const again = await decide(revoked, 'delegate');
    api.sqlite.prepare(`UPDATE sessions SET status = 'stopped' WHERE id = ?`).run(sessionId);
    expect(await answerAsOperator(again)).toMatchObject({ isError: true });
    expect((await progress()).waitingOnUser.questions).toBe(0);

    api.sqlite.prepare(`UPDATE sessions SET status = 'running' WHERE id = ?`).run(sessionId);
    expect((await opGet(again.requestId)).state).toBe('open');
    await api.app.get(QuestionsService).resolve(caller(), again.requestId, {
      runId: again.runId,
      revision: again.revision,
      actionKey: randomUUID(),
      action: 'withdraw',
    });
    expect(await answerAsOperator(again)).toMatchObject({ isError: true });
    expect((await agreed()).items).toEqual([]);
    expect(await opGet(again.requestId)).toMatchObject({ state: 'withdrawn', result: null });
  });

  it('shows each prompt under its own ID in the list, `get` and the change feed', async () => {
    const changesUrl = `/api/projects/${projectId}/changes`;
    const { cursor } = await get<{ cursor: string }>(changesUrl);
    // Claude never confirmed it, so the later question of the same agent ends it.
    const main = openPermission(null, undefined, true);
    const reader = openPermission('sub-1', 'Read');
    request('sub-1', 'Read');
    const writer = openPermission('sub-2', 'Write');
    expect((await list()).map(({ requestId }) => requestId)).toEqual([main, reader, writer]);
    await wait(20);
    await askQuestion();

    const items = await list();
    for (const item of items) {
      expect(LiveQuestionSchema.parse(item)).toEqual(item);
      expect(await get(`${url()}/${item.requestId}`)).toEqual(item);
    }
    const native = { source: 'native', provider: 'claude', agentId, sessionId, state: 'open' };
    const readOnly = { choices: [], actions: [], userOnly: true, delegated: false };
    const permission = { ...native, ...readOnly, kind: 'permission', toolUseId: null };
    expect(items).toMatchObject([
      {
        ...permission,
        requestId: reader,
        subagent: { id: 'sub-1', type: `Explore ${PRIVATE}` },
        tool: 'Read',
        requests: 2,
        uncertain: true,
        answerBy: 'terminal',
        text: `Read waits for your approval in the terminal (sub-agent Explore ${PRIVATE})`,
      },
      { ...permission, requestId: writer, subagent: { id: 'sub-2' }, tool: 'Write', requests: 1 },
      {
        ...native,
        ...readOnly,
        kind: 'question',
        revision: 1,
        subagent: null,
        toolUseId: 'question-1',
        text: `${PRIVATE} question`,
        answerBy: 'user',
      },
    ]);
    const question = items[2].requestId;
    await askQuestion('PostToolUse');
    expect((await list()).map(({ requestId }) => requestId)).toEqual([reader, writer]);

    const read = await operator('read', {
      operation: 'projects.get-changes',
      params: { id: projectId },
      query: { after: cursor },
    });
    expect(read.text).not.toContain(PRIVATE);
    expect(read.text).not.toMatch(/Read|Write|Bash|sub-1|Explore/);
    const { groups } = JSON.parse(read.text) as { groups: Array<{ kind: string }> };
    const prompt = (
      code: string,
      requestId: string,
      promptKind: string,
      subagent: boolean,
      { reason, uncertain }: { reason?: string; uncertain?: true } = {},
    ) => ({
      kind: 'native_prompt',
      ref: sessionId,
      track: 'main',
      steps: [
        {
          seq: expect.any(Number),
          code,
          ...(reason && { reason }),
          revision: expect.any(Number),
          agentId,
          requestId,
          provider: 'claude',
          promptKind,
          subagent,
          ...(uncertain && { uncertain }),
          ...(code === 'pending' && { answerBy: promptKind === 'question' ? 'user' : 'terminal' }),
        },
      ],
    });
    expect(groups.filter(({ kind }) => kind === 'native_prompt')).toEqual([
      prompt('pending', main, 'permission', false, { uncertain: true }),
      prompt('pending', reader, 'permission', true, { uncertain: true }),
      prompt('pending', writer, 'permission', true, { uncertain: true }),
      prompt('cleared', main, 'permission', false, { reason: 'replaced', uncertain: true }),
      prompt('pending', question, 'question', false),
      prompt('cleared', question, 'question', false, { reason: 'answered' }),
    ]);
  });

  it('keeps a new prompt of a sub-agent when its earlier stop arrives late', async () => {
    const old = openPermission('sub-1');
    await wait(30);
    const stoppedAt = Date.now();
    await wait(200);
    // The request after the stop arrives first. It counts for the prompt that is still known.
    expect(request('sub-1')).toEqual({ requestId: old, isOpen: true });
    const before = await list();
    store.endSubagentPermission(sessionId, 'sub-1', stoppedAt);
    expect(await list()).toEqual(before);

    await wait(30);
    store.endSubagentPermission(sessionId, 'sub-1', Date.now());
    expect(await list()).toEqual([]);
    await wait(200);
    const next = openPermission('sub-1');
    expect(next).not.toBe(old);
    expect(await list()).toMatchObject([{ requestId: next, revision: 1, requests: 1 }]);
  });

  it('ends the prompts of the main agent with the hook of its turn end', async () => {
    const sub = openPermission('sub-1');
    openPermission(null);
    await wait(20);
    await hook('Stop');
    expect((await list()).map(({ requestId }) => requestId)).toEqual([sub]);
  });

  it('keeps a Copilot form out of Claude phone reads, replies and events while exposing its full parts only on detail reads', async () => {
    const other = randomUUID();
    const directory = mkdtempDisposableSync(join(tmpdir(), 'copilot-questions-'));
    const path = join(directory.path, 'events.jsonl');
    const now = new Date().toISOString();
    api.sqlite
      .prepare(
        `INSERT INTO sessions (id,agent_id,tmux_session_id,status,provider_name_at_launch,started_at,created_at,updated_at,transcript_path)
      VALUES (?,?,'pane-1','running','copilot',?,?,?,?)`,
      )
      .run(other, leadAgentId, now, now, now, path);
    api.app.get(TerminalSessionRegistry).create(other, 'pane-1');
    const logs = new SessionLogPromptsService(api.app.get(SessionRowStore), new FakePane(), store);
    const refresh = () => logs.read(other, new AbortController().signal);
    const write = (type: string, data: object) =>
      appendFileSync(path, JSON.stringify({ type, data, timestamp: now, agentId: 'child' }) + '\n');
    const phoneReads = async () => [
      (await phone('chat.listAgents', {})).result,
      ...(await Promise.all(
        [sessionId, other].map(async (id) => [
          (await phone('chat.listPendingAskQuestions', { sessionId: id })).result,
          await get(`/api/sessions/${id}/pending-questions`, { projectId }),
        ]),
      )),
    ];
    try {
      await askQuestion();
      const [claude] = await list();
      expect(claude.parts).toMatchObject([
        { header: 'Color', text: PRIVATE + ' question', options: [{ label: 'Red' }] },
      ]);
      const baseline = JSON.stringify(await phoneReads());
      const { cursor } = await changes();
      const emit = jest.spyOn(api.app.get(EventEmitter2), 'emit');
      const emitAsync = jest.spyOn(api.app.get(EventEmitter2), 'emitAsync');
      write('session.start', { sessionId: other });
      write('tool.execution_start', {
        toolName: 'ask_user',
        toolCallId: 'form',
        arguments: {
          message: PRIVATE,
          requestedSchema: {
            properties: {
              colors: { title: 'Colors', type: 'array', items: { enum: ['Red', 'Blue'] } },
              reason: { type: 'string' },
            },
          },
        },
      });
      write('permission.requested', {
        requestId: 'permission',
        permissionRequest: { kind: 'shell', fullCommandText: PRIVATE },
      });
      await refresh();
      await refresh();
      store.endMainTurn(other, 'hook', null);
      store.endMainTurn(other, 'transcript', Date.now());
      const { items, status } = await agreed();
      expect(items).toHaveLength(3);
      const form = items.find((item) => item.provider === 'copilot' && item.kind === 'question')!;
      expect(LiveQuestionSchema.parse(form)).toMatchObject({
        answerBy: 'terminal',
        text: PRIVATE,
        actions: [],
        choices: [],
        toolUseId: null,
        subagent: { id: 'child' },
        parts: [
          {
            text: 'Colors',
            multiSelect: true,
            options: [
              { id: '1', label: 'Red', description: '' },
              { id: '2', label: 'Blue' },
            ],
          },
          { text: 'reason', multiSelect: false, options: [] },
        ],
      });
      expect(status.raw).not.toMatch(/PRIVATE|parts|Colors/);
      expect(JSON.stringify(await phoneReads())).toEqual(baseline);
      const send = jest.spyOn(api.app.get(QuestionDeliveryService), 'send');
      const binding = { sessionId: other, requestId: form.requestId, runId: form.runId };
      for (const reply of [{ action: 'skip' }, { action: 'submit', selection: [[0]] }]) {
        expect(
          (await phone('chat.replyToAskQuestion', { ...binding, toolUseId: 'form', reply })).error,
        ).toBeDefined();
      }
      expect((await phone('chat.markQuestionRead', binding)).result).toEqual({
        readAt: expect.any(Number),
      });
      expect(send).not.toHaveBeenCalled();
      const pendingQuestion = async () =>
        (
          await get<Record<string, { pendingQuestion: boolean }>>('/api/sessions/agents/presence', {
            projectId,
          })
        )[leadAgentId].pendingQuestion;
      expect(await pendingQuestion()).toBe(true);
      write('tool.execution_complete', { toolCallId: 'form' });
      await refresh();
      expect(await pendingQuestion()).toBe(false);
      expect((await list()).some((q) => q.provider === 'copilot' && q.kind === 'permission')).toBe(
        true,
      );
      appendFileSync(
        path,
        JSON.stringify({
          type: 'session.shutdown',
          timestamp: new Date(Date.parse(now) + 1000).toISOString(),
        }) + '\n',
      );
      await refresh();
      await refresh();
      expect(await list()).toEqual([claude]);
      const page = await changes(cursor);
      expect(page.raw).not.toMatch(/PRIVATE|parts|Colors|answered/);
      expect(steps(page).map((step) => step.code)).toEqual([
        'pending',
        'pending',
        'cleared',
        'cleared',
      ]);
      expect(
        [...emit.mock.calls, ...emitAsync.mock.calls].filter(([name]) =>
          String(name).includes('ask_user_question'),
        ),
      ).toEqual([]);
    } finally {
      logs.onModuleDestroy();
      store.clearBySession(other);
      api.app.get(TerminalSessionRegistry).dispose(other);
      api.sqlite.prepare('DELETE FROM sessions WHERE id = ?').run(other);
      directory.remove();
    }
  });

  it('shows both Devin prompts in status, operator reads and opted-in phones with no answer action', async () => {
    const { requestId } = store.requestPermission({
      sessionId,
      provider: 'devin',
      subagent: null,
      tool: 'exec',
    })!;
    store.openPermission(sessionId, requestId);
    store.reconcileLog(
      sessionId,
      'devin',
      'one-colour',
      [
        {
          id: JSON.stringify(['call', 0]),
          createdAt: Date.now(),
          kind: 'question',
          subagent: null,
          question: { parts: [{ text: 'Pick a colour', multiSelect: false, options: [] }] },
        },
      ],
      new Map(),
    );
    const { items } = await agreed();
    expect(items).toHaveLength(2);
    const native = { sessionId, native: true };
    const cards = (await phone('chat.listLiveQuestions', native)).result;
    for (const prompt of [items, await list(), cards]) {
      expect(prompt).toEqual(
        expect.arrayContaining(
          ['permission', 'question'].map((kind) =>
            expect.objectContaining({
              kind,
              provider: 'devin',
              actions: [],
              answerBy: 'terminal',
              delegated: false,
            }),
          ),
        ),
      );
    }
    expect((await phone('chat.listAgents', { native: true })).result).toContainEqual(
      expect.objectContaining({ sessionId, waitingPrompts: 2 }),
    );
    expect((await phone('chat.listLiveQuestions', { sessionId })).result).toEqual([]);
    expect((await phone('chat.listPendingAskQuestions', { sessionId })).result).toEqual([]);
    for (const entry of items) expect((await answerAsOperator(entry)).isError).toBe(true);
  });

  it.each(['copilot', 'antigravity', 'opencode', 'codex'])(
    'opts in to the %s prompts for only this session without changing installed phones',
    async (provider) => {
      const q = await askThroughDevChain('baseline');
      const detail = { sessionId, requestId: q.requestId };
      const installed = async () =>
        JSON.stringify(
          await Promise.all(
            [
              phone('chat.listLiveQuestions', { sessionId }),
              phone('chat.getLiveQuestion', detail),
              phone('chat.listPendingAskQuestions', { sessionId }),
              phone('chat.listAgents', {}),
            ].map(async (reply) => (await reply).result),
          ),
        );
      const baseline = await installed();
      const native = { sessionId, native: true };
      const count = async (waitingPrompts: number) => {
        const { result } = await phone('chat.listAgents', { native: true });
        expect(result).toContainEqual(expect.objectContaining({ sessionId, waitingPrompts }));
      };
      await count(1);
      const prompts = [null, { id: 'child', type: 'worker' }].flatMap((subagent, index) => {
        const base = { createdAt: Date.now(), subagent };
        return [
          {
            ...base,
            id: JSON.stringify(['chat', 2 * index, 'call']),
            kind: 'question' as const,
            question: { parts: [{ text: 'Pick', multiSelect: false, options: [] }] },
          },
          {
            ...base,
            id: JSON.stringify(['chat', 2 * index + 1, 'call']),
            kind: 'permission' as const,
            tool: 'Tool',
          },
        ];
      });
      store.reconcileLog(sessionId, provider, 'chat', prompts, new Map());
      expect(await installed()).toBe(baseline);
      const items = MOBILE_RPC_CATALOG['chat.listLiveQuestions'].resultSchema.parse(
        (await phone('chat.listLiveQuestions', native)).result,
      );
      expect(items).toHaveLength(5);
      await count(items.length);
      for (const row of items.filter((item) => item.source === 'native')) {
        expect(row.provider).toBe(provider);
        expect(row.toolUseId).toEqual(expect.any(String));
        expect(row.actions).toEqual([]);
        expect(row).not.toHaveProperty('command');
        const { requestId, runId } = row;
        expect((await phone('chat.getLiveQuestion', { ...native, requestId })).result).toEqual(row);
        expect((await phone('chat.getLiveQuestion', { sessionId, requestId })).error).toBeDefined();
        expect(
          (await phone('chat.markQuestionRead', { sessionId, requestId, runId })).result,
        ).toEqual({ readAt: expect.any(Number) });
      }
      expect(await installed()).toBe(baseline);
    },
  );

  it('allows the phone to delegate, revoke and answer an OpenCode plugin call only once', async () => {
    const hook = {
      provider: 'opencode' as const,
      sessionId,
      call: { session: 'child', message: 'message', id: 'call' },
    };
    store.reconcileLog(
      sessionId,
      'opencode',
      'main',
      [
        {
          id: JSON.stringify(['child', 'message', 'call']),
          kind: 'question',
          createdAt: Date.now(),
          subagent: { id: 'child', type: 'Task' },
          question: {
            parts: [
              {
                text: 'Pick',
                multiSelect: true,
                options: [
                  { label: 'Red', description: '' },
                  { label: 'Blue', description: '' },
                ],
              },
            ],
          },
        },
      ],
      new Map(),
    );
    const answers = api.app.get(QuestionAnswerService);
    const signal = new AbortController().signal;
    const output = answers.wait({ ...hook, fields: ['multiselect'] }, signal);
    const [item] = MOBILE_RPC_CATALOG['chat.listLiveQuestions'].resultSchema.parse(
      (await phone('chat.listLiveQuestions', { sessionId, native: true })).result,
    );
    const { requestId, runId } = item;
    const apply = (revision: number, action: string, extra: object = {}) =>
      phone('chat.applyQuestionAction', {
        requestId,
        input: { sessionId, runId, revision, actionKey: randomUUID(), action, ...extra },
      });
    expect(item.actions).toEqual(['answer', 'delegate']);
    const delegated = LiveQuestionSchema.parse((await apply(item.revision, 'delegate')).result);
    expect(delegated.actions).toEqual(['answer', 'revoke']);
    const revoked = LiveQuestionSchema.parse((await apply(delegated.revision, 'revoke')).result);
    expect(revoked.actions).toEqual(['answer', 'delegate']);
    expect((await apply(delegated.revision, 'answer', { text: 'late' })).error?.data).toMatchObject(
      { code: 'conflict' },
    );
    const result = apply(revoked.revision, 'answer', { parts: [{ choiceIds: ['2', '1'] }] });
    expect(await output).toEqual({ parts: [['Blue', 'Red']] });
    answers.wait({ ...hook, accepted: true }, signal);
    expect((await result).result).toMatchObject({
      state: 'answered',
      result: { text: 'Blue, Red' },
    });
    expect((await phone('chat.listLiveQuestions', { sessionId, native: true })).result).toEqual([]);
  });

  it('advertises zero waiting prompts on an idle session and confirms the current sealed bind', async () => {
    const { result } = await phone('chat.listAgents', { native: true });
    expect(result).toContainEqual(expect.objectContaining({ sessionId, waitingPrompts: 0 }));
    const routingKid = 'k'.repeat(43);
    for (const optIn of [true, false]) {
      const flag = optIn ? { native: true } : {};
      expect(
        (await phone('e2ee.bindNotificationRoutingIdentity', { routingKid, ...flag })).result,
      ).toEqual({ kid: senderKid, routingKid, bound: true, ...flag });
      expect(api.app.get(E2eeDeviceStoreService).get(senderKid)?.native).toBe(optIn || undefined);
    }
  });

  it('gives the readers of questions the same answers with and without a permission prompt', async () => {
    const read = async () => ({
      pending: await phone('chat.listPendingAskQuestions', { sessionId }),
      live: await phone('chat.listLiveQuestions', { sessionId }),
      agents: await phone('chat.listAgents', {}),
      session: await get(`/api/sessions/${sessionId}/pending-questions`, { projectId }),
      presence: await get('/api/sessions/agents/presence', { projectId }),
    });
    const stable = async () =>
      JSON.stringify(await read(), (key, value: unknown) =>
        key === 'id' || /At$|Since$/.test(key) ? undefined : value,
      );
    const emit = jest.spyOn(api.app.get(EventEmitter2), 'emit');
    const emitAsync = jest.spyOn(api.app.get(EventEmitter2), 'emitAsync');
    const without = await stable();
    const ids = [openPermission(null), openPermission('sub-1')];
    expect(await stable()).toBe(without);
    const events = [...emit.mock.calls, ...emitAsync.mock.calls].map(([name]) => String(name));
    expect(events.filter((name) => name.includes('ask_user_question'))).toEqual([]);
    for (const requestId of ids)
      expect((await phone('chat.getLiveQuestion', { sessionId, requestId })).error).toBeDefined();

    await wait(20);
    store.clearBySession(sessionId);
    await askQuestion();
    const alone = await read();
    const [{ runId, requestId }] = await list();
    openPermission('sub-1');
    const both = await read();
    expect(JSON.stringify(both.pending.result)).toBe(JSON.stringify(alone.pending.result));
    expect(both.agents.result).toEqual(alone.agents.result);
    expect(both.presence).toEqual(alone.presence);
    expect(both.session).toEqual(alone.session);
    const [item] = MOBILE_RPC_CATALOG['chat.listPendingAskQuestions'].resultSchema.parse(
      both.pending.result,
    );
    expect(Object.keys((both.pending.result as object[])[0])).toEqual([
      'toolUseId',
      'questions',
      'createdAt',
      'expiresAt',
      'binding',
    ]);
    expect(item.binding).toEqual({ runId, requestId, readAt: null, state: 'ready' });
  });

  it('extends the phone deadline only while the hook waits and removes the binding on loss', async () => {
    await askQuestion();
    const entry = store.getOpenQuestion(sessionId)!;
    const pending = async () => (await phone('chat.listPendingAskQuestions', { sessionId })).result;
    const short = entry.expiresAt;
    store.setHook(entry, 'waiting');
    const long = entry.createdAt + 86400000;
    expect(await pending()).toMatchObject([{ expiresAt: long, binding: { state: 'ready' } }]);
    const now = jest.spyOn(Date, 'now').mockReturnValue(entry.createdAt + 31 * 60000);
    expect(await pending()).toMatchObject([{ expiresAt: long }]);
    now.mockRestore();
    store.setHook(entry, 'lost');
    const items = await pending();
    expect(items).toMatchObject([{ expiresAt: short }]);
    expect((items as { binding?: unknown }[])[0].binding).toBeUndefined();
    expect(await list()).toMatchObject([{ answerBy: 'terminal', actions: [], uncertain: true }]);
    expect((await progress()).waitingOnUser).toMatchObject({ questions: 1, uncertain: 1 });
  });

  it('refuses parts for DevChain questions without consuming the action key', async () => {
    const agent = await askThroughDevChain('normal');
    const body = {
      action: 'answer',
      sessionId,
      runId: agent.runId,
      revision: agent.revision,
      actionKey: randomUUID(),
    };
    const submit = (answer: object) =>
      api.app.inject({
        method: 'POST',
        url: `${url()}/${agent.requestId}/action`,
        payload: { ...body, ...answer },
      });
    expect((await submit({ parts: [{ text: 'no' }] })).statusCode).toBe(400);
    expect((await opGet(agent.requestId)).revision).toBe(agent.revision);
    expect((await submit({ text: 'yes' })).json()).toMatchObject({ state: 'answered' });
  });

  // The actual scripts, dispatcher and paired-device route must meet at one claim.
  describe('a waiting Claude picker', () => {
    const part = (question: string, multiSelect = false) => ({
      header: 'Color',
      question,
      multiSelect,
      options: [
        { label: 'Red', description: '' },
        { label: 'Blue, green', description: '' },
      ],
    });
    const target = ({ runId, revision }: LiveQuestion) => ({
      sessionId,
      runId,
      revision,
      actionKey: randomUUID(),
    });
    const web = (q: LiveQuestion, payload: object) =>
      api.app.inject({
        method: 'POST',
        url: `${url()}/${q.requestId}/action`,
        payload,
      });
    const operation = (q: LiveQuestion, body: object) => ({
      operation: 'questions.apply-action',
      params: { projectId, requestId: q.requestId },
      body,
    });
    const mobile = (q: LiveQuestion, selection?: number[][]) =>
      phone('chat.replyToAskQuestion', {
        sessionId,
        requestId: q.requestId,
        runId: q.runId,
        toolUseId: q.toolUseId,
        reply: selection ? { action: 'submit', selection } : { action: 'skip' },
      });
    async function waiting(questions = [part('First?')], toolUseId = 'picker', annotated = false) {
      const apiUrl = await api.app.getUrl();
      function run(hook_event_name: string, answers?: Record<string, string>, captured?: object) {
        const hook = hook_event_name === 'PermissionRequest';
        const script = hook
          ? 'claude-hooks/devchain-question-answer.sh'
          : '.claude/hooks/devchain-relay.sh';
        return new Promise<string>((resolve, reject) => {
          const child = execFile(
            join(api.rootDir, script),
            {
              timeout: 10000,
              env: {
                HOME: api.rootDir,
                PATH: process.env.PATH,
                DEVCHAIN_API_URL: apiUrl,
                DEVCHAIN_PROJECT_ID: projectId,
                DEVCHAIN_AGENT_ID: agentId,
                DEVCHAIN_SESSION_ID: sessionId,
                DEVCHAIN_TMUX_SESSION_NAME: TMUX,
              },
            },
            (error, stdout) => (error ? reject(error) : resolve(stdout)),
          );
          child.stdin!.end(
            JSON.stringify({
              hook_event_name,
              session_id: 'claude',
              tool_name: 'AskUserQuestion',
              tool_input: {
                questions,
                ...(annotated && { annotations: {} }),
                ...(answers && { answers }),
              },
              ...captured,
              ...(!hook && { tool_use_id: toolUseId }),
              ...(answers && { tool_response: { answers } }),
            }),
          );
        });
      }
      await run('PreToolUse');
      const output = run('PermissionRequest');
      const deadline = Date.now() + 2000;
      while (store.find(sessionId, toolUseId)?.hook !== 'waiting' && Date.now() < deadline)
        await wait(10);
      expect(store.find(sessionId, toolUseId)?.hook).toBe('waiting');
      const q = (await list()).find((item) => item.toolUseId === toolUseId)!;
      return {
        q,
        output,
        sent: async () => JSON.parse(await output).hookSpecificOutput.decision.updatedInput.answers,
        post: (answers: Record<string, string>) => run('PostToolUse', answers),
        postCaptured: (receipt: object) => run('PostToolUse', undefined, receipt),
      };
    }

    beforeEach(() => jest.clearAllMocks());
    afterEach(() => {
      const io = jest.mocked(api.app.get(TerminalIOService));
      expect(io.deliver).not.toHaveBeenCalled();
      expect(io.sendControl).not.toHaveBeenCalled();
    });

    const logResult = (q: LiveQuestion, rejected: boolean, interrupted = false) =>
      api.app.get(EventEmitter2).emit(SESSION_TRANSCRIPT_TURN_SIGNAL, {
        sessionId,
        providerName: 'claude',
        grew: true,
        turn: { open: !interrupted, atMs: Date.now() },
        questionResult: { toolUseId: q.toolUseId!, rejected },
      } satisfies SessionTranscriptTurnSignal);

    // The provider can report idle before the terminal answer reaches the HTTP endpoint.
    // Run the same receipt through each real end path with and without a previous action.
    it.each(
      ['state', 'disconnect', 'turn', 'replacement', 'log'].flatMap((end) =>
        [false, true].map((delegated) => ({ end, delegated })),
      ),
    )(
      'settles only the original picker after $end closes it (delegated $delegated)',
      async ({ end, delegated }) => {
        const first = await waiting();
        const q = delegated ? await decide(first.q, 'delegate') : first.q;
        const prompts = api.app.get(ProviderPromptPort);
        if (end === 'state') {
          const target = { name: TMUX };
          prompts.closeQuestion(target, prompts.findOpenQuestion(target)!);
        } else if (end === 'disconnect') {
          const pane = new FakePane();
          const run = jest.mocked(api.app.get(ProcessExecutor).run);
          run
            .mockImplementationOnce(pane.run.bind(pane))
            .mockImplementationOnce(pane.run.bind(pane));
          jest.spyOn(prompts, 'read').mockResolvedValueOnce({ kind: 'clear', activity: 'idle' });
          api.app.getHttpServer().closeAllConnections();
          const until = Date.now() + 3000;
          while (store.hasPendingQuestion(sessionId) && Date.now() < until) await wait(10);
        } else if (end === 'turn') await hook('Stop');
        else if (end === 'log') logResult(q, false);

        if (end !== 'replacement') expect(await list()).toEqual([]);
        const next = await waiting(undefined, 'next');
        expect(await first.output).toBe('');
        const closed = await opGet(q.requestId);
        expect(closed).toMatchObject({
          state: end === 'log' ? 'answered' : 'resolved',
          result: null,
          actions: [],
          delegated: false,
        });
        expect(
          (await web(closed, { ...target(closed), action: 'answer', choiceId: '1' })).statusCode,
        ).toBe(409);

        const { cursor } = await changes();
        const emit = jest.spyOn(api.app.get(EventEmitter2), 'emit');
        emit.mockClear();
        const answers = { 'First?': 'Blue, green' };
        await first.post(answers);
        expect(await opGet(q.requestId)).toMatchObject({
          state: 'answered',
          notice: 'sent',
          actions: [],
          result: { responder: 'User', actionKey: 'terminal', answers },
        });
        expect(await list()).toEqual([next.q]);
        expect(emit).not.toHaveBeenCalledWith(
          'claude.hooks.ask_user_question.resolved',
          expect.anything(),
        );
        expect(steps(await changes(cursor))).toEqual([]);
        await next.post({ 'First?': 'Red' });
        expect(await next.output).toBe('');
      },
    );

    it.each(['Escape', 'Chat about this'])('keeps %s resolved without a receipt', async (end) => {
      const { q, output } = await waiting();
      logResult(q, true, end === 'Escape');
      expect(await output).toBe('');
      expect(await opGet(q.requestId)).toMatchObject({
        state: 'resolved',
        result: null,
        actions: [],
      });
      expect(await list()).toEqual([]);
    });

    it('requires every part and the original identity, and forgets the picker on restore', async () => {
      const { q, output, post } = await waiting([part('First?'), part('Second?')]);
      await hook('Stop');
      expect(await output).toBe('');
      const answers = { 'First?': 'Red', 'Second?': 'Red' };
      for (const invalid of [
        { projectId: randomUUID() },
        { sessionId: randomUUID() },
        { claudeSessionId: 'other' },
        { toolResponse: { answers: { 'First?': 'Red' } } },
      ]) {
        await hook('PostToolUse', {
          toolName: 'AskUserQuestion',
          toolUseId: q.toolUseId,
          toolInput: {},
          toolResponse: { answers },
          ...invalid,
        });
      }
      expect(await opGet(q.requestId)).toMatchObject({ state: 'resolved', result: null });
      const registry = api.app.get(TerminalSessionRegistry);
      registry.dispose(sessionId);
      const old = () => api.app.inject({ method: 'GET', url: `${url()}/${q.requestId}` });
      expect((await old()).statusCode).toBe(404);
      registry.create(sessionId, TMUX);
      const next = await waiting(undefined, 'restored');
      await post(answers);
      expect((await old()).statusCode).toBe(404);
      expect(await list()).toEqual([next.q]);
      await next.post({ 'First?': 'Red' });
      expect(await next.output).toBe('');
    });

    it('wakes a waiting reader on delegation and enforces fresh rights through the operator dispatcher', async () => {
      const { q, sent, post } = await waiting([
        part('First?'),
        part('Second?', true),
        part('Third?'),
      ]);
      expect(q.actions).toEqual(['answer', 'delegate', 'keep']);
      expect(await answerAsOperator(q)).toMatchObject({ isError: true });
      const { cursor } = await changes();
      const page = changes(cursor, 10000);
      await wait(30);
      const delegated = await decide(q, 'delegate');
      const woken = await page;
      expect(steps(woken)).toMatchObject([
        { requestId: q.requestId, code: 'pending', revision: q.revision + 1, answerBy: 'operator' },
      ]);
      const {
        items: [read],
        status,
      } = await agreed();
      expect(read).toMatchObject({
        revision: delegated.revision,
        actions: ['answer'],
        answerBy: 'operator',
      });
      expect(woken.raw + status.raw).not.toMatch(/First\?|Red|Blue, green/);
      const revoked = await decide(delegated, 'revoke');
      expect(await answerAsOperator(delegated)).toMatchObject({ isError: true });
      expect(await answerAsOperator(revoked)).toMatchObject({ isError: true });
      expect(steps(await changes(woken.cursor))).toMatchObject([
        { requestId: q.requestId, revision: revoked.revision, answerBy: 'user' },
      ]);
      await decide(revoked, 'delegate');
      const current = await opGet(q.requestId);
      const text = 'a "quote" $HOME `test` ü\nnext\tline';
      const body = {
        ...target(current),
        action: 'answer',
        parts: [{ choiceIds: ['1'] }, { choiceIds: ['2', '1'] }, { text }],
      };
      for (const change of [
        { sessionId: randomUUID() },
        { runId: randomUUID() },
        { revision: read.revision },
        { actionKey: 'terminal' },
      ])
        expect((await operator('write', operation(q, { ...body, ...change }))).isError).toBe(true);
      const write = operation(q, body);
      const request = operator('write', write);
      const answers = await sent();
      expect(answers).toEqual({ 'First?': 'Red', 'Second?': 'Blue, green, Red', 'Third?': text });
      expect((await mobile(q, [[0], [0], [0]])).error?.data).toMatchObject({ code: 'conflict' });
      await post(answers);
      const result = await request;
      expect(result.isError).toBeFalsy();
      expect(JSON.parse(result.text)).toMatchObject({
        state: 'answered',
        notice: 'sent',
        revision: current.revision + 1,
        delegated: false,
        actions: [],
        result: { responder: 'Operator', actionKey: body.actionKey, answers },
      });
      expect((await operator('write', write)).text).toBe(result.text);
      expect(
        (await operator('write', operation(q, { ...body, parts: [{ text: 'different' }] })))
          .isError,
      ).toBe(true);
      expect(await list()).toEqual([]);
      const next = await waiting(undefined, 'new');
      expect(await answerAsOperator(current)).toMatchObject({ isError: true });
      expect((await opGet(q.requestId)).result).toMatchObject({ answers });
      await next.post({ 'First?': 'Red' });
      expect(await next.output).toBe('');
      expect((await opGet(next.q.requestId)).result).toMatchObject({
        actionKey: 'terminal',
        text: 'Red',
      });
    });

    it('rejects invalid parts before recording any decision', async () => {
      const { q, sent, post } = await waiting();
      const targetVersion = target(q);
      for (const parts of [
        [],
        [{ choiceIds: ['0'] }],
        [{ choiceIds: ['1', '1'] }],
        [{ choiceIds: ['1', '2'] }],
        [{ text: ' ' }],
        [{ text: 'a\rb' }],
        [{ text: 'a\u007fb' }],
        [{ text: 'a', choiceIds: ['1'] }],
        [{ text: 'a' }, { text: 'b' }],
      ]) {
        const response = await web(q, { ...targetVersion, action: 'answer', parts });
        expect(response.statusCode).toBe(400);
      }
      const input = { ...targetVersion, action: 'answer', choiceId: '1' };
      expect((await list())[0]).toEqual(q);
      const submitted = web(q, input).then((r) => r.json());
      expect(await sent()).toEqual({ 'First?': 'Red' });
      await post({ 'First?': 'Red' });
      expect(await submitted).toMatchObject({
        result: { choiceId: '1', text: 'Red', responder: 'User' },
      });
    });

    it.each(['submit', 'skip', 'terminal'] as const)(
      'uses the sealed picker method for %s',
      async (mode) => {
        const { q, sent, post } = await waiting([part('First?'), part('Second?', true)]);
        const reply = mobile(q, mode === 'skip' ? undefined : [[0], [1, 0]]);
        const actual = await sent();
        expect(actual).toEqual(
          mode === 'skip'
            ? { 'First?': 'Skip (no preference)', 'Second?': 'Skip (no preference)' }
            : { 'First?': 'Red', 'Second?': 'Blue, green, Red' },
        );
        const answers = mode === 'terminal' ? { ...actual, 'First?': 'other' } : actual;
        await post(answers);
        if (mode === 'terminal')
          expect((await reply).error?.data).toMatchObject({ code: 'conflict' });
        else expect((await reply).result).toEqual({ status: 'sent' });
        expect((await opGet(q.requestId)).result).toMatchObject({
          responder: 'User',
          answers,
          ...(mode === 'terminal' && { actionKey: 'terminal' }),
        });
      },
    );

    it('keeps one claim across all three clients and lets the terminal win before the receipt', async () => {
      const { q, sent, post } = await waiting();
      const grant = await decide(q, 'delegate');
      const body = { ...target(grant), action: 'answer', text: 'operator' };
      const op = operator('write', operation(grant, body));
      const page = web(grant, { ...target(grant), action: 'answer', text: 'page' }).then(
        (r) => r.statusCode,
      );
      const reply = mobile(grant, [[0]]);
      const actual = await sent();
      expect(['operator', 'page', 'Red']).toContain(actual['First?']);
      const revoked = await web(grant, { ...target(grant), action: 'revoke' });
      expect(revoked.statusCode).toBe(409);
      const terminal = { 'First?': 'Blue, green' };
      await post(terminal);
      const [operatorResult, pageStatus, phoneResult] = await Promise.all([op, page, reply]);
      expect(!operatorResult.isError).toBe(actual['First?'] === 'operator');
      expect(pageStatus === 200).toBe(actual['First?'] === 'page');
      expect(phoneResult.error?.data).toMatchObject({ code: 'conflict' });
      expect((await opGet(q.requestId)).result).toMatchObject({
        actionKey: 'terminal',
        responder: 'User',
        answers: terminal,
      });
    });

    it('checks revocation against the operator claim while a terminal receipt races both', async () => {
      const { q, output, post } = await waiting();
      const grant = await decide(q, 'delegate');
      const [revoke, answer] = await Promise.all([
        web(grant, { ...target(grant), action: 'revoke' }),
        answerAsOperator(grant),
        post({ 'First?': 'Blue, green' }),
      ]);
      if (revoke.statusCode === 200) expect(answer.isError).toBe(true);
      const decision = await output;
      if (decision) {
        expect(revoke.statusCode).not.toBe(200);
        expect(answer.isError).toBeFalsy();
        expect(JSON.parse(decision).hookSpecificOutput.decision.updatedInput.answers).toEqual({
          'First?': 'yes',
        });
      } else expect(answer.isError).toBe(true);
      expect((await opGet(q.requestId)).result).toMatchObject({
        responder: 'User',
        actionKey: 'terminal',
        text: 'Blue, green',
      });
    });

    // The dispatcher admits a workspace before the question service loads its own project.
    // Revoke real SQLite state in either read, after it has already produced its result.
    it.each(
      ['pairing', 'grant'].flatMap((loss) =>
        ['project', 'question'].map((during) => ({ loss, during })),
      ),
    )(
      'refuses a lost $loss during the $during lookup for both kinds of question',
      async ({ loss, during }) => {
        const devices = api.app.get(E2eeDeviceStoreService);
        const grants = api.app.get(PairedDeviceWorkspaceAccessService);
        const delivery = jest.spyOn(api.app.get(QuestionDeliveryService), 'send');
        const load = api.storage.getProject.bind(api.storage);
        const { q, output, post } = await waiting();
        const agent = await askThroughDevChain('guard');
        for (const original of [agent, q]) {
          for (const action of ['answer', 'escalate', 'delegate', 'revoke']) {
            const row = action === 'revoke' ? await decide(original, 'delegate') : original;
            const input = { ...target(row), action, ...(action === 'answer' && { text: 'mine' }) };
            const before = await list();
            const spy = jest.spyOn(api.storage, 'getProject');
            if (during === 'question') spy.mockImplementationOnce(load);
            let changed = false;
            spy.mockImplementationOnce(async (id) => {
              const project = await load(id);
              if (loss === 'grant')
                await grants.updateAccess(senderKid, [DEFAULT_PROJECT_WORKSPACE_ID]);
              else devices.revoke(senderKid);
              changed = true;
              return project;
            });
            try {
              const reply = await phone('chat.applyQuestionAction', {
                requestId: row.requestId,
                input,
              });
              expect(changed).toBe(true);
              expect(reply.error?.message).toBe(
                loss === 'grant' ? 'Workspace access denied' : 'Paired device unavailable',
              );
              expect(await list()).toEqual(before);
              expect(delivery).not.toHaveBeenCalled();
            } finally {
              spy.mockRestore();
              if (loss === 'pairing')
                devices.add({
                  kid: senderKid,
                  publicKeyB64: Buffer.alloc(32, 7).toString('base64'),
                });
              await grants.updateAccess(senderKid, [workspaceId]);
            }
          }
        }
        await post({ 'First?': 'Red' });
        expect(await output).toBe('');
      },
    );

    it.each(['chat.markQuestionRead', 'chat.replyToAskQuestion'])(
      'rechecks the grant after the last project lookup in %s',
      async (method) => {
        const { q, output, post } = await waiting();
        const grants = api.app.get(PairedDeviceWorkspaceAccessService);
        const load = api.storage.getProject.bind(api.storage);
        jest
          .spyOn(api.storage, 'getProject')
          .mockImplementationOnce(load)
          .mockImplementationOnce(async (id) => {
            const row = await load(id);
            await grants.updateAccess(senderKid, [DEFAULT_PROJECT_WORKSPACE_ID]);
            return row;
          });
        try {
          const result =
            method === 'chat.markQuestionRead'
              ? await phone(method, { sessionId, runId: q.runId, requestId: q.requestId })
              : await mobile(q, [[0]]);
          expect(result.error?.message).toBe('Workspace access denied');
          expect(await list()).toEqual([q]);
          await post({ 'First?': 'Red' });
          expect(await output).toBe('');
        } finally {
          await grants.updateAccess(senderKid, [workspaceId]);
        }
      },
    );

    it('delivers one multipart answer even if access ends before the receipt', async () => {
      const { q, sent, post } = await waiting([part('First?'), part('Second?')]);
      const input = {
        ...target(q),
        action: 'answer',
        parts: [{ choiceIds: ['1'] }, { text: 'my words' }],
      };
      const send = () => phone('chat.applyQuestionAction', { requestId: q.requestId, input });
      const result = send();
      const actual = await sent();
      expect(actual).toEqual({ 'First?': 'Red', 'Second?': 'my words' });
      const grants = api.app.get(PairedDeviceWorkspaceAccessService);
      await grants.updateAccess(senderKid, [DEFAULT_PROJECT_WORKSPACE_ID]);
      try {
        expect((await send()).error?.message).toBe('Workspace access denied');
        await post(actual);
        expect((await result).result).toMatchObject({
          state: 'answered',
          result: { answers: actual },
        });
      } finally {
        await grants.updateAccess(senderKid, [workspaceId]);
      }
      expect((await send()).result).toMatchObject({
        state: 'answered',
        result: { answers: actual },
      });
    });

    it('waits for device authorization before claiming and rechecks the revision', async () => {
      const { q, output, post } = await waiting();
      const service = api.app.get(QuestionsService);
      let resume!: () => void;
      const authorized = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const answer = service.replyToAskQuestion(
        {
          projectId,
          sessionId,
          runId: q.runId,
          requestId: q.requestId,
          toolUseId: q.toolUseId!,
          reply: { action: 'skip' },
        },
        agentId,
        () => authorized,
      );
      const grant = await decide(q, 'delegate');
      resume();
      await expect(answer).rejects.toThrow('changed');
      expect((await opGet(q.requestId)).revision).toBe(grant.revision);
      await post({ 'First?': 'Red' });
      expect(await output).toBe('');
    });

    it('returns uncertain to the phone within the bridge deadline and never sends again', async () => {
      const { q, sent, post } = await waiting();
      const { runId, requestId } = q;
      // The question is older than the phone deadline without a hook.
      const phoneState = async () => {
        const now = jest.spyOn(Date, 'now').mockReturnValue(q.createdAt + 31 * 60000);
        const { result } = await phone('chat.listPendingAskQuestions', { sessionId });
        now.mockRestore();
        return result;
      };
      const binding = { runId, requestId, readAt: null };
      const start = Date.now();
      const result = mobile(q, [[0]]);
      const actual = await sent();
      expect(await phoneState()).toMatchObject([{ binding: { ...binding, state: 'sending' } }]);
      expect((await result).result).toEqual({ status: 'uncertain' });
      expect(Date.now() - start).toBeLessThan(10000);
      expect(await phoneState()).toMatchObject([{ binding: { ...binding, state: 'uncertain' } }]);
      // A person may still release waiting messages 30 minutes after the opening.
      const release = api.app.get(ProviderPromptPort).findOpenQuestion({ name: TMUX });
      expect(release?.expiresAt).toBe(q.createdAt + 30 * 60000);
      expect((await mobile(q)).error?.data).toMatchObject({ code: 'conflict' });
      await post(actual);
      expect((await opGet(q.requestId)).result).toMatchObject({
        responder: 'User',
        answers: actual,
      });
    }, 12000);

    it('leaves a timed-out decision read-only until a late receipt even after the log end', async () => {
      const { q, sent, post } = await waiting();
      const input = { ...target(q), action: 'answer', text: 'own words' };
      const response = web(q, input).then((r) => r.json());
      const actual = await sent();
      expect((await opGet(q.requestId)).notice).toBe('sending');
      expect((await mobile(q)).error).toBeDefined();
      expect(await response).toMatchObject({
        notice: 'uncertain',
        answerBy: 'terminal',
        result: null,
        actions: [],
      });
      expect((await web(q, input)).json()).toMatchObject({ notice: 'uncertain' });
      expect(
        (await web(q, { ...target(await opGet(q.requestId)), action: 'answer', text: 'again' }))
          .statusCode,
      ).toBe(409);
      expect((await mobile(q)).error).toBeDefined();
      store.clearByToolUseId(sessionId, q.toolUseId!, 'answered');
      expect(await list()).toEqual([]);
      expect((await opGet(q.requestId)).notice).toBe('uncertain');
      await post(actual);
      expect((await opGet(q.requestId)).result).toMatchObject({
        actionKey: input.actionKey,
        text: 'own words',
      });
    }, 12000);

    function approvedApp(): ScopedOperatorCaller {
      const selection = { kind: 'selected' as const, workspaceIds: [workspaceId] };
      const authority: ScopedOperatorCaller['authority'] = {
        owner: { kind: 'home' },
        context: {
          accountId: 'user',
          homeInstanceId: 'home',
          connectionTag: 'app',
          permission: 'operator.control',
          routineAnswers: true,
          policy: { v: 1, approved: selection, effective: selection, revision: 1 },
        },
      };
      return { kind: 'oauth', authority, currentAuthority: () => authority };
    }
    const answer = (q: LiveQuestion) =>
      operation(q, { ...target(q), action: 'answer', text: 'private-answer' });
    const setting = async (enabled: boolean) => {
      const result = await api.app.inject({
        method: 'PUT',
        url: '/api/operator-mcp/routine-answers',
        payload: { projectId, enabled },
      });
      expect(result.statusCode).toBe(200);
    };
    const control = async (q: LiveQuestion, action: string) => {
      const response = await web(q, { ...target(q), action });
      expect(response.statusCode).toBe(200);
      return response.json<LiveQuestion>();
    };

    it('keeps the existing answer surface for every caller without the right', async () => {
      const q = await askThroughDevChain('legacy');
      const without = approvedApp();
      delete without.authority.context.routineAnswers;
      const bridge = { held: nothingHeld, isAdmitted: () => true };
      const callers: OperatorCaller[] = [
        { kind: 'local' },
        { kind: 'token' },
        { kind: 'token', ...bridge },
        { kind: 'helper', kid: 'helper', ...bridge },
        without,
      ];
      const read = { operation: 'questions.get', params: { projectId, requestId: q.requestId } };
      const expected = await operator('read', read);
      for (const caller of callers) {
        expect(await operator('read', read, caller)).toEqual(expected);
        expect((await operator('write', answer(q), caller)).isError).toBe(true);
      }
      const delegated = await control(q, 'delegate');
      const granted = await operator('read', read);
      expect(JSON.parse(granted.text)).toMatchObject({
        actions: ['answer'],
        answerBy: 'operator',
        revision: delegated.revision,
      });
      for (const caller of callers) expect(await operator('read', read, caller)).toEqual(granted);
      const readOnly = approvedApp();
      readOnly.authority.context.permission = 'operator.read';
      expect((await operator('write', answer(delegated), readOnly)).isError).toBe(true);
      expect(JSON.parse((await operator('read', read, readOnly)).text)).toMatchObject({
        actions: [],
        answerBy: 'user',
      });
    });

    // Each captured PostToolUse reports Blue, the same answer DevChain tried to send.
    it.each(captures)(
      'identifies the winner from the Claude $version $kind receipt',
      async ({ version, kind, receipt }) => {
        const { q, sent, postCaptured } = await waiting(
          receipt.tool_input.questions,
          receipt.tool_use_id,
        );
        const app = approvedApp();
        const delegated = version === '2.1.358';
        const current = delegated ? await control(q, 'delegate') : q;
        const write = operation(current, { ...target(current), action: 'answer', choiceId: '2' });
        const claim = operator('write', write, app);
        expect(await sent()).toEqual(receipt.tool_response.answers);
        if (kind !== 'terminal-fast') {
          expect(JSON.parse((await claim).text)).toMatchObject({
            notice: 'uncertain',
            result: null,
          });
          logResult(q, false);
          expect((await opGet(q.requestId)).result).toBeNull();
        }
        await postCaptured(receipt);
        expect((await claim).isError).toBeFalsy();
        expect((await operator('write', write, app)).isError).toBe(true);
        const saved = await get<LiveQuestion>(url() + '/' + q.requestId);
        const events = api.sqlite
          .prepare(
            "SELECT payload_json FROM events WHERE name='operator.question.answered' AND json_extract(payload_json,'$.requestId')=?",
          )
          .all(q.requestId);
        const recent = await get<{ operatorAnswers?: LiveQuestion[] }>(url());
        if (kind === 'hook') {
          const credit = { basis: delegated ? 'question' : 'project', reference: 'A172CEDC' };
          expect(saved).toMatchObject({
            result: { text: 'Blue', responder: 'Operator' },
            operatorAnswer: credit,
          });
          expect(recent.operatorAnswers).toMatchObject([
            { requestId: q.requestId, operatorAnswer: credit },
          ]);
          expect(events).toHaveLength(1);
        } else {
          expect(saved.result).toMatchObject({
            text: 'Blue',
            responder: 'User',
            actionKey: 'terminal',
          });
          expect(saved.operatorAnswer).toBeUndefined();
          expect(recent.operatorAnswers).toBeUndefined();
          expect(events).toHaveLength(0);
        }
      },
      12000,
    );

    it.each(['app', 'page', 'phone'])(
      'handles pre-existing Claude annotations for the %s',
      async (source) => {
        const { receipt } = captures.find((c) => c.kind === 'terminal-fast')!;
        const { q, sent, postCaptured } = await waiting(
          receipt.tool_input.questions,
          receipt.tool_use_id,
          true,
        );
        const input = { ...target(q), action: 'answer', choiceId: '2' };
        const app = approvedApp();
        const write = operation(q, input);
        const reply =
          source === 'app'
            ? operator('write', write, app)
            : source === 'phone'
              ? mobile(q, [[1]])
              : web(q, input).then((r) => r.statusCode);
        expect(await sent()).toEqual(receipt.tool_response.answers);
        await postCaptured(receipt);
        if (source === 'phone') expect(await reply).toMatchObject({ result: { status: 'sent' } });
        else if (source === 'page') expect(await reply).toBe(200);
        else {
          expect(await reply).not.toMatchObject({ isError: true });
          expect((await operator('write', write, app)).isError).toBe(true);
        }
        const saved = await get<LiveQuestion>(url() + '/' + q.requestId);
        const detail = { sessionId, requestId: q.requestId };
        expect(
          (await phone('chat.getLiveQuestion', { ...detail, native: true })).result,
        ).toMatchObject({ result: saved.result });
        expect((await phone('chat.getLiveQuestion', detail)).error).toBeDefined();
        expect(saved.result).toMatchObject({
          text: 'Blue',
          responder: source === 'app' ? 'Unknown' : 'User',
        });
        expect(saved.operatorAnswer).toBeUndefined();
        expect(
          api.sqlite
            .prepare(
              "SELECT id FROM events WHERE name='operator.question.answered' AND json_extract(payload_json,'$.requestId')=?",
            )
            .all(q.requestId),
        ).toHaveLength(0);
      },
    );

    it('wakes a waiting app when the user restores the project default', async () => {
      const q = await control(await askThroughDevChain('return-to-default'), 'keep');
      const app = approvedApp();
      const read = { operation: 'questions.get', params: { projectId, requestId: q.requestId } };
      expect(JSON.parse((await operator('read', read, app)).text).actions).toEqual([]);
      const { cursor } = await changes();
      const pending = operator(
        'read',
        {
          operation: 'projects.get-changes',
          params: { id: projectId },
          query: { after: cursor, waitMs: 10000 },
        },
        { ...app, expiresAt: Date.now() + 60000 },
      );
      const waits = api.app.get(ProjectChangesWaitService);
      const deadline = Date.now() + 2000;
      while (!waits.stats.parked && Date.now() < deadline) await wait(10);
      expect(waits.stats.parked).toBe(1);
      const current = await control(q, 'unkeep');
      const page = JSON.parse((await pending).text) as Changes;
      expect(page.groups?.flatMap((group) => group.steps)).toMatchObject([{ code: 'unkept' }]);
      expect(JSON.parse((await operator('read', read, app)).text)).toMatchObject({
        actions: ['answer'],
        revision: current.revision,
        answerBy: 'operator',
      });
    });

    it('limits routine access to the approved caller and attributes a confirmed provider answer', async () => {
      const { q, post, sent } = await waiting();
      const app = approvedApp();
      const read = { operation: 'questions.list', params: { projectId } };
      const expected = { actions: ['answer'], answerBy: 'operator', delegated: false };
      expect(JSON.parse((await operator('read', read, app)).text).items).toMatchObject([expected]);
      expect((await progress()).waitingOnUser.items).toMatchObject([{ answerBy: 'user' }]);
      expect(q.answerBy).toBe('user');
      const kept = await control(q, 'keep');
      expect(kept).toMatchObject({ kept: true, delegated: false });
      expect((await operator('write', answer(kept), app)).isError).toBe(true);
      const current = await control(kept, 'unkeep');
      const write = answer(current);
      const request = operator('write', write, app);
      await post(await sent());
      expect((await request).isError).toBeFalsy();
      expect((await operator('write', write, app)).isError).toBe(true);
      expect(await get(url())).toMatchObject({
        items: [],
        operatorAnswers: [
          { requestId: q.requestId, operatorAnswer: { reference: 'A172CEDC', basis: 'project' } },
        ],
      });
      expect(JSON.parse((await operator('read', read, app)).text)).toEqual({ items: [] });
      expect(JSON.parse((await operator('read', read)).text)).toEqual({ items: [] });
      expect(await get(url() + '/' + q.requestId)).toMatchObject({
        operatorAnswer: { reference: 'A172CEDC', basis: 'project', at: expect.any(Number) },
        result: { responder: 'Operator' },
      });
    });

    it('preserves explicit delegation with the switch off and keeps question text and connection IDs out of events', async () => {
      const send = jest
        .spyOn(api.app.get(QuestionDeliveryService), 'send')
        .mockResolvedValue('sent');
      const q = await askThroughDevChain('explicit');
      const app = approvedApp();
      const write = answer(q);
      await setting(false);
      try {
        expect((await operator('write', write, app)).isError).toBe(true);
        const delegated = await control(q, 'delegate');
        const act = answer(delegated);
        expect((await operator('write', act, app)).isError).toBeFalsy();
        expect((await operator('write', act, app)).isError).toBe(true);
        const other = approvedApp();
        other.authority.context.connectionTag = 'other';
        expect((await operator('write', act, other)).isError).toBe(true);
        expect(send).toHaveBeenCalledTimes(1);
        const result = await get<LiveQuestion>(url() + '/' + q.requestId);
        expect(result.operatorAnswer).toEqual({
          reference: 'A172CEDC',
          basis: 'question',
          at: expect.any(Number),
        });
        const events = api.sqlite
          .prepare("SELECT payload_json FROM events WHERE name='operator.question.answered'")
          .all() as { payload_json: string }[];
        expect(
          events
            .map((row) => JSON.parse(row.payload_json))
            .filter((e) => e.requestId === q.requestId),
        ).toEqual([
          {
            projectId,
            sessionId,
            agentId,
            runId: q.runId,
            requestId: q.requestId,
            ...result.operatorAnswer,
          },
        ]);
      } finally {
        await setting(true);
      }
    });

    it('never promotes an agent-only question, a permission or a picker without a waiting hook', async () => {
      const q = await api.app
        .get(QuestionsService)
        .ask(caller(), { requestKey: 'user', text: 'private', userOnly: true });
      const app = approvedApp();
      expect((await operator('write', answer(q), app)).isError).toBe(true);
      openPermission('sub-1');
      await askQuestion();
      const rows = JSON.parse(
        (await operator('read', { operation: 'questions.list', params: { projectId } }, app)).text,
      ).items as LiveQuestion[];
      expect(rows).toHaveLength(3);
      for (const row of rows) {
        expect(row.actions).toEqual([]);
        expect((await operator('write', answer(row), app)).isError).toBe(true);
      }
    });

    // Pause the real lookup after the workspace policy has admitted the write.
    async function duringLoad(
      q: LiveQuestion,
      app: ScopedOperatorCaller,
      change: () => Promise<void>,
    ) {
      const service = api.app.get(QuestionsService);
      const act = service.act.bind(service);
      const load = api.storage.getProject.bind(api.storage);
      let resume!: () => void;
      const paused = new Promise<void>((resolve) => {
        resume = resolve;
      });
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      jest.spyOn(service, 'act').mockImplementationOnce((...args) => {
        jest.spyOn(api.storage, 'getProject').mockImplementationOnce(async (id) => {
          const row = await load(id);
          entered();
          await paused;
          return row;
        });
        return act(...args);
      });
      const pending = operator('write', answer(q), app);
      try {
        await Promise.race([
          started,
          pending.then(() => {
            throw Error('Did not reach the claim');
          }),
        ]);
        await change();
      } finally {
        resume();
      }
      expect((await pending).isError).toBe(true);
    }

    it.each(['Full', 'access', 'project', 'account', 'right', 'switch', 'keep'])(
      'rechecks %s during the answer lookup',
      async (reason) => {
        const q = await askThroughDevChain(reason);
        const app = approvedApp();
        const send = jest
          .spyOn(api.app.get(QuestionDeliveryService), 'send')
          .mockResolvedValue('sent');
        const live = structuredClone(app.authority);
        try {
          await duringLoad(q, app, async () => {
            app.currentAuthority = () => live;
            if (reason === 'Full') live.context.permission = 'operator.read';
            if (reason === 'access') app.currentAuthority = () => null;
            if (reason === 'account') live.context.accountId = 'another';
            if (reason === 'right') delete live.context.routineAnswers;
            if (reason === 'project')
              live.owner = {
                kind: 'home',
                held: { projects: new Map([[projectId, []]]), remoteIds: new Set(), code: false },
              };
            if (reason === 'switch') await setting(false);
            if (reason === 'keep') await control(q, 'keep');
          });
          expect(send).not.toHaveBeenCalled();
          expect(await get(url() + '/' + q.requestId)).toMatchObject({
            state: 'open',
            result: null,
          });
        } finally {
          if (reason === 'switch') await setting(true);
        }
      },
    );

    it.each([true, false])(
      'commits and delivers only the winner in 100 races, operator first=%s',
      async (first) => {
        const send = jest
          .spyOn(api.app.get(QuestionDeliveryService), 'send')
          .mockResolvedValue('sent');
        const app = approvedApp();
        for (let i = 0; i < 100; i++) {
          const q = await askThroughDevChain('race-' + i);
          const user = () => web(q, { ...target(q), action: 'answer', text: 'user' });
          if (first) {
            let finish!: () => void;
            let claimed!: () => void;
            const ready = new Promise<void>((resolve) => {
              claimed = resolve;
            });
            send.mockImplementationOnce(
              () =>
                new Promise((resolve) => {
                  finish = () => resolve('sent');
                  claimed();
                }),
            );
            const pending = operator('write', answer(q), app);
            await Promise.race([
              ready,
              pending.then(() => {
                throw Error('Did not deliver');
              }),
            ]);
            try {
              await setting(false);
              expect((await web(q, { ...target(q), action: 'keep' })).statusCode).toBe(409);
              expect((await user()).statusCode).toBe(409);
            } finally {
              finish();
            }
            expect((await pending).isError).toBeFalsy();
          } else {
            await duringLoad(q, app, async () => {
              await setting(false);
              const kept = await control(q, 'keep');
              expect((await operator('write', answer(kept), app)).isError).toBe(true);
              expect(
                (await web(kept, { ...target(kept), action: 'answer', text: 'user' })).statusCode,
              ).toBe(200);
            });
          }
          await setting(true);
          expect(send).toHaveBeenCalledTimes(i + 1);
          expect(await get(url() + '/' + q.requestId)).toMatchObject({
            state: 'answered',
            result: { responder: first ? 'Operator' : 'User' },
          });
        }
      },
      60000,
    );

    it('refuses a replay for selected access while the scoped reader can recover the result', async () => {
      const { q, sent, post } = await waiting();
      const grant = await decide(q, 'delegate');
      const selection = { kind: 'selected' as const, workspaceIds: [workspaceId] };
      const authority: ScopedOperatorCaller['authority'] = {
        owner: { kind: 'home' },
        context: {
          accountId: 'user',
          homeInstanceId: 'home',
          connectionTag: 'app',
          permission: 'operator.control',
          policy: { v: 1, approved: selection, effective: selection, revision: 1 },
        },
      };
      const caller: ScopedOperatorCaller = {
        kind: 'oauth',
        authority,
        currentAuthority: () => authority,
      };
      const body = { ...target(grant), action: 'answer', text: 'scoped' };
      const write = operation(q, body);
      const request = operator('write', write, caller);
      await post(await sent());
      expect((await request).isError).toBeFalsy();
      expect((await operator('write', write, caller)).isError).toBe(true);
      const recovered = await operator(
        'read',
        { operation: 'questions.get', params: write.params },
        caller,
      );
      expect(JSON.parse(recovered.text)).toMatchObject({
        result: { text: 'scoped', actionKey: body.actionKey },
      });
    });
  });

  it('refuses every decision about a permission prompt, and only a person marks it as read', async () => {
    const requestId = openPermission('sub-1');
    const [{ runId, revision }] = await list();
    const target = () => ({ sessionId, runId, revision, actionKey: randomUUID() });
    const actions = [
      { ...target(), action: 'delegate' },
      { ...target(), action: 'revoke' },
      { ...target(), action: 'escalate' },
      { ...target(), action: 'retryNotice' },
      { ...target(), action: 'answer', parts: [{ text: 'yes' }] },
      { ...target(), action: 'answer', text: 'yes' },
      { ...target(), action: 'answer', choiceId: 'yes' },
    ];
    for (const input of actions) {
      const web = await api.app.inject({
        method: 'POST',
        url: `${url()}/${requestId}/action`,
        payload: input,
      });
      expect(web.statusCode).toBe(403);
      const params = { projectId, requestId };
      const write = { operation: 'questions.apply-action', params, body: input };
      expect(await operator('write', write)).toMatchObject({ isError: true });
      expect((await phone('chat.applyQuestionAction', { requestId, input })).error).toBeDefined();
    }
    const read = { sessionId, runId };
    const marked = await phone('chat.markQuestionRead', { ...read, requestId });
    expect(marked.result).toEqual({ readAt: expect.any(Number) });
    expect(await list()).toMatchObject([
      { requestId, revision, delegated: false, ...(marked.result as object) },
    ]);
    const web = await api.app.inject({
      method: 'POST',
      url: `${url()}/${requestId}/read`,
      payload: read,
    });
    expect(web.statusCode).toBe(200);
    expect(await list()).toMatchObject([{ requestId, revision, ...web.json<object>() }]);
  });

  it('forgets prompts and candidates of a run when its terminal is restored', async () => {
    openPermission(null);
    const candidate = request('sub-1')!;
    const registry = api.app.get(TerminalSessionRegistry);
    registry.dispose(sessionId);
    registry.create(sessionId, TMUX);
    expect(store.openPermission(sessionId, candidate.requestId)).toBe(false);
    expect(await list()).toEqual([]);
    await wait(20);
    const next = openPermission(null);
    expect((await list()).map(({ requestId }) => requestId)).toEqual([next]);
  });
});
