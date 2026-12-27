import { QuestionAnswerService } from '../../hooks/services/question-answer.service';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import { PendingAskUserQuestionService } from '../../hooks/services/pending-ask-user-question.service';
import { AppError, ForbiddenError, NotFoundError } from '../../../common/errors/error-types';
import type { EventsService } from '../../events/services/events.service';
import { DEFAULT_PROJECT_WORKSPACE_ID } from '../../storage/db/schema';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { VaultRequestStore } from '../../vault-requests/vault-request.store';
import { MOBILE_RPC_METHODS } from './mobile-rpc-contract.generated';
import {
  MOBILE_RPC_WORKSPACE_SCOPES,
  MobileRpcWorkspaceAccessService,
} from './mobile-rpc-workspace-access.service';
import { MobileChatRpcService } from './mobile-chat-rpc.service';
import { QuestionsService } from '../../questions/questions.service';
import { TerminalSessionRegistry } from '../../terminal/services/terminal-session/terminal-session-registry';
import { TunnelHandlerService } from './tunnel-handler.service';

const WORKSPACE_A = DEFAULT_PROJECT_WORKSPACE_ID;
const WORKSPACE_B = '20000000-0000-4000-8000-000000000002';
const PROJECT_A = '30000000-0000-4000-8000-000000000001';
const PROJECT_B = '30000000-0000-4000-8000-000000000002';
const STATUS_B = '40000000-0000-4000-8000-000000000002';
const EPIC_B = '50000000-0000-4000-8000-000000000002';
const SUBSCRIPTION_B = 'vp-b';
const REQUEST_A = '60000000-0000-4000-8000-000000000001';
const REQUEST_B = '60000000-0000-4000-8000-000000000002';

function createAccessHarness(options?: {
  multiWorkspaceMode?: boolean;
  failClosedPending?: boolean;
  vaultRequests?: Pick<VaultRequestStore, 'get'>;
}) {
  const storage = {
    getProject: jest.fn(async (projectId: string) => ({
      id: projectId,
      workspaceId: projectId === PROJECT_A ? WORKSPACE_A : WORKSPACE_B,
    })),
    getEpic: jest.fn(async () => ({ id: EPIC_B, projectId: PROJECT_B })),
    getStatus: jest.fn(async () => ({ id: STATUS_B, projectId: PROJECT_B })),
  };
  const workspaceMode = {
    getSnapshot: jest.fn(async () => ({
      multiWorkspaceMode: options?.multiWorkspaceMode ?? true,
      failClosedPending: options?.failClosedPending ?? false,
    })),
  };
  const deviceAccess = {
    getAccess: jest.fn((kid: string) => ({
      kid,
      explicit: true,
      workspaceIds: kid === 'kid-a' ? [WORKSPACE_A] : [WORKSPACE_B],
    })),
  };
  const keypair = { exportPublic: jest.fn(async () => ({ kid: 'pc-kid', publicKeyB64: 'key' })) };
  const viewport = {
    resolveSubscriptionProjectId: jest.fn(async () => PROJECT_B),
  };
  const devices = { get: jest.fn() };
  const vaultRequests = options?.vaultRequests ?? {
    get: jest.fn((requestId: string) =>
      requestId === REQUEST_A
        ? { projectId: PROJECT_A }
        : requestId === REQUEST_B
          ? { projectId: PROJECT_B }
          : null,
    ),
  };
  const service = new MobileRpcWorkspaceAccessService(
    storage as never,
    workspaceMode as never,
    deviceAccess as never,
    keypair as never,
    viewport as never,
    vaultRequests as never,
    devices as never,
  );
  return {
    service,
    storage,
    workspaceMode,
    deviceAccess,
    keypair,
    viewport,
    vaultRequests,
    devices,
  };
}

describe('MobileRpcWorkspaceAccessService classification', () => {
  it('classifies every non-E2EE method exactly once', () => {
    const nonE2eeMethods = MOBILE_RPC_METHODS.filter((method) => !method.startsWith('e2ee.'));
    expect(Object.keys(MOBILE_RPC_WORKSPACE_SCOPES)).toEqual(nonE2eeMethods);

    const scopes = Object.values(MOBILE_RPC_WORKSPACE_SCOPES);
    expect(scopes.filter((scope) => scope === 'projectId')).toHaveLength(49);
    expect(
      scopes.filter((scope) =>
        [
          'parentId',
          'statusId-or-projectId',
          'epicId',
          'subscriptionId',
          'vaultRequestId',
        ].includes(scope),
      ),
    ).toHaveLength(8);
    expect(
      scopes.filter((scope) => ['authorized-workspaces', 'authorized-projects'].includes(scope)),
    ).toHaveLength(3);
    expect(scopes.filter((scope) => scope === 'operator-helpers')).toHaveLength(6);
  });

  it('requires explicit helper permission while the workspace transition is pending', async () => {
    const { service, devices } = createAccessHarness({
      multiWorkspaceMode: false,
      failClosedPending: true,
    });
    const sender = { senderKid: 'phone' };
    devices.get.mockReturnValue({ trust: 'verified' });
    await expect(service.authorize('operator.listHelpers', {}, sender)).rejects.toMatchObject({
      code: 'OPERATOR_HELPER_PERMISSION_REQUIRED',
    });
    devices.get.mockReturnValue({ trust: 'verified', canApproveHelpers: true });
    await expect(service.authorize('operator.listHelpers', {}, sender)).resolves.toEqual({
      allowedWorkspaceIds: null,
    });
  });

  it('preserves the unrestricted plaintext path while exactly one workspace is stable', async () => {
    const harness = createAccessHarness({ multiWorkspaceMode: false });

    await expect(
      harness.service.authorize('chat.listAgents', { projectId: PROJECT_B }),
    ).resolves.toEqual({ allowedWorkspaceIds: null });
    expect(harness.keypair.exportPublic).not.toHaveBeenCalled();
    expect(harness.deviceAccess.getAccess).not.toHaveBeenCalled();
    expect(harness.storage.getProject).not.toHaveBeenCalled();
  });

  it('requires the verified sender during multi-workspace and pending transitions', async () => {
    const multi = createAccessHarness();
    await expect(
      multi.service.authorize('chat.listAgents', { projectId: PROJECT_A }),
    ).rejects.toMatchObject<Partial<AppError>>({ code: 'WORKSPACE_DEVICE_PAIRING_REQUIRED' });

    const pending = createAccessHarness({ multiWorkspaceMode: false, failClosedPending: true });
    await expect(
      pending.service.authorize('chat.listAgents', { projectId: PROJECT_A }),
    ).rejects.toMatchObject<Partial<AppError>>({ code: 'WORKSPACE_DEVICE_PAIRING_REQUIRED' });
  });

  it('distinguishes desktop encryption unavailability from an outdated or unpaired phone', async () => {
    const harness = createAccessHarness();
    harness.keypair.exportPublic.mockRejectedValueOnce(new Error('secure storage unavailable'));

    await expect(
      harness.service.authorize('chat.listAgents', { projectId: PROJECT_A }),
    ).rejects.toMatchObject<Partial<AppError>>({ code: 'WORKSPACE_E2EE_UNAVAILABLE' });
  });

  it('treats an unknown verified sender key as a re-pair requirement without exposing it', async () => {
    const harness = createAccessHarness();
    harness.deviceAccess.getAccess.mockImplementationOnce(() => {
      throw new NotFoundError('E2EE device', 'unknown-kid');
    });

    await expect(
      harness.service.authorize(
        'chat.listAgents',
        { projectId: PROJECT_A },
        { senderKid: 'unknown-kid' },
      ),
    ).rejects.toMatchObject<Partial<AppError>>({
      code: 'WORKSPACE_DEVICE_PAIRING_REQUIRED',
      details: undefined,
    });
  });

  it('uses inverse device subsets for direct board, chat, and terminal scopes', async () => {
    const harness = createAccessHarness();
    const directCalls = [
      ['board.listTracks', { projectId: PROJECT_A }],
      ['board.listStatuses', { projectId: PROJECT_A }],
      ['chat.listAgents', { projectId: PROJECT_A }],
      ['chat.listLiveQuestions', { projectId: PROJECT_A }],
      ['chat.getLiveQuestion', { projectId: PROJECT_A }],
      ['chat.markQuestionRead', { projectId: PROJECT_A }],
      ['chat.applyQuestionAction', { projectId: PROJECT_A }],
      ['chat.replyToAskQuestion', { projectId: PROJECT_A }],
      [
        'chat.setAgentDisabled',
        { projectId: PROJECT_A, agentId: '00000000-0000-4000-8000-0000000000a1', disabled: true },
      ],
      [
        'chat.getAgentOverrides',
        { projectId: PROJECT_A, agentId: '00000000-0000-4000-8000-0000000000a1' },
      ],
      [
        'chat.setAgentOverrides',
        {
          projectId: PROJECT_A,
          agentId: '00000000-0000-4000-8000-0000000000a1',
          providerConfigId: '00000000-0000-4000-8000-0000000000b1',
          modelOverride: null,
          effortOverride: null,
        },
      ],
      ['terminal.sendKey', { projectId: PROJECT_A }],
    ] as const;

    for (const [method, params] of directCalls) {
      await expect(
        harness.service.authorize(method, params, { senderKid: 'kid-a' }),
      ).resolves.toBeDefined();
      await expect(
        harness.service.authorize(method, params, { senderKid: 'kid-b' }),
      ).rejects.toMatchObject<Partial<ForbiddenError>>({
        code: 'forbidden',
        message: 'Workspace access denied',
        details: undefined,
      });
    }
  });

  it('derives and denies foreign parent, status, epic, and subscription identifiers', async () => {
    const harness = createAccessHarness();
    const derivedCalls = [
      ['board.listParentChildren', { parentId: EPIC_B }],
      ['board.listEpicsByStatus', { statusId: STATUS_B }],
      ['board.getEpicDetail', { epicId: EPIC_B }],
      ['terminal.viewport.unsubscribe', { subscriptionId: SUBSCRIPTION_B }],
    ] as const;

    for (const [method, params] of derivedCalls) {
      await expect(
        harness.service.authorize(method, params, { senderKid: 'kid-a' }),
      ).rejects.toMatchObject({ message: 'Workspace access denied', details: undefined });
    }
    expect(harness.viewport.resolveSubscriptionProjectId).toHaveBeenCalledWith(SUBSCRIPTION_B);
  });

  it('answers an ended or foreign Vault request as not pending, never as workspace revocation', async () => {
    // Multi-workspace phone: the user answered on web (or the TTL fired) while the sheet
    // was open. A 'forbidden' + 'Workspace access denied' answer would make the phone drop
    // its workspaces; a foreign pending id must look the same as a gone one.
    const harness = createAccessHarness();

    await expect(
      harness.service.authorize(
        'vault.fulfillRequest',
        { requestId: REQUEST_A, permanent: false, value: 'v' },
        { senderKid: 'kid-a' },
      ),
    ).resolves.toEqual({ allowedWorkspaceIds: new Set([WORKSPACE_A]) });
    const answers = [
      ['vault.listRequestCandidates', {}],
      ['vault.denyRequest', {}],
      ['vault.approveUse', { decision: 'session' }],
    ] as const;
    for (const [method, answer] of answers) {
      await expect(
        harness.service.authorize(
          method,
          { requestId: REQUEST_A, ...answer },
          { senderKid: 'kid-a' },
        ),
      ).resolves.toEqual({ allowedWorkspaceIds: new Set([WORKSPACE_A]) });
    }
    const refusals = answers.flatMap(([method, answer]) =>
      [REQUEST_B, '60000000-0000-4000-8000-0000000000ff'].map((requestId) =>
        harness.service
          .authorize(method, { requestId, ...answer }, { senderKid: 'kid-a' })
          .catch((error: unknown) => error),
      ),
    );
    for (const refusal of await Promise.all(refusals)) {
      expect(refusal).toMatchObject({
        statusCode: 409,
        code: 'conflict',
        details: { code: 'VAULT_REQUEST_NOT_PENDING' },
      });
    }
  });

  it('answers a request mirrored from a VM only from a device of its workspace', async () => {
    // Home adopts a VM request into its own store, so the same lookup must find it.
    const store = new VaultRequestStore({
      publish: async () => 'event-id',
    } as unknown as EventsService);
    await store.syncRemote(
      'vm-1',
      [
        {
          requestId: REQUEST_B,
          projectId: PROJECT_B,
          sessionId: 'vm-session',
          agentId: 'agent-b',
          agentName: 'Coder',
          familySlug: 'coder',
          type: 'create',
          name: 'API_TOKEN',
          description: 'Token',
          kind: 'secret',
          entryId: null,
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        },
      ],
      10_000,
    );
    const harness = createAccessHarness({ vaultRequests: store });
    const answer = (kid: string) =>
      harness.service.authorize(
        'vault.fulfillRequest',
        { requestId: REQUEST_B, permanent: false, value: 'v' },
        { senderKid: kid },
      );

    try {
      await expect(answer('kid-b')).resolves.toEqual({
        allowedWorkspaceIds: new Set([WORKSPACE_B]),
      });
      await expect(answer('kid-a')).rejects.toMatchObject({
        statusCode: 409,
        details: { code: 'VAULT_REQUEST_NOT_PENDING' },
      });
      await store.dropRemote('vm-1');
      await expect(answer('kid-b')).rejects.toMatchObject({
        statusCode: 409,
        details: { code: 'VAULT_REQUEST_NOT_PENDING' },
      });
    } finally {
      store.onModuleDestroy();
    }
  });

  it('authorizes only the effective workspace subset for both list methods', async () => {
    const harness = createAccessHarness();

    const workspacesA = await harness.service.authorize(
      'board.listWorkspaces',
      {},
      { senderKid: 'kid-a' },
    );
    expect([...workspacesA.allowedWorkspaceIds!]).toEqual([WORKSPACE_A]);

    await expect(
      harness.service.authorize('board.listProjects', {}, { senderKid: 'kid-a' }),
    ).resolves.toMatchObject({ projectListWorkspaceId: WORKSPACE_A });
    await expect(
      harness.service.authorize(
        'board.listProjects',
        { workspaceId: WORKSPACE_B },
        { senderKid: 'kid-a' },
      ),
    ).rejects.toMatchObject({ message: 'Workspace access denied' });

    await expect(
      harness.service.authorize(
        'board.listProjects',
        { workspaceId: WORKSPACE_B },
        { senderKid: 'kid-b' },
      ),
    ).resolves.toMatchObject({ projectListWorkspaceId: WORKSPACE_B });
    await expect(
      harness.service.authorize('board.listProjects', {}, { senderKid: 'kid-b' }),
    ).rejects.toMatchObject({ message: 'Workspace access denied' });
  });

  it('re-resolves a project workspace on every call so moves take effect immediately', async () => {
    const harness = createAccessHarness();
    harness.storage.getProject
      .mockResolvedValueOnce({ id: PROJECT_A, workspaceId: WORKSPACE_A })
      .mockResolvedValueOnce({ id: PROJECT_A, workspaceId: WORKSPACE_B });

    await expect(
      harness.service.authorize(
        'chat.listAgents',
        { projectId: PROJECT_A },
        { senderKid: 'kid-a' },
      ),
    ).resolves.toBeDefined();
    await expect(
      harness.service.authorize(
        'chat.listAgents',
        { projectId: PROJECT_A },
        { senderKid: 'kid-a' },
      ),
    ).rejects.toMatchObject({ message: 'Workspace access denied' });
    expect(harness.storage.getProject).toHaveBeenCalledTimes(2);
  });

  it('does not disclose whether an unresolved identifier exists', async () => {
    const harness = createAccessHarness();
    harness.storage.getEpic.mockRejectedValueOnce(new NotFoundError('Epic', EPIC_B));

    await expect(
      harness.service.authorize('board.getEpicDetail', { epicId: EPIC_B }, { senderKid: 'kid-a' }),
    ).rejects.toEqual(
      expect.objectContaining({ message: 'Workspace access denied', details: undefined }),
    );
  });
});

describe('TunnelHandlerService workspace pre-dispatch integration', () => {
  function createHandler(
    storage: Record<string, jest.Mock>,
    workspaceAccess: Pick<MobileRpcWorkspaceAccessService, 'authorize'>,
    chat?: MobileChatRpcService,
  ) {
    const mobileChat = { listAgents: jest.fn() };
    const mobileBoard = {};
    const viewport = { unsubscribe: jest.fn() };
    const terminalKey = { sendKey: jest.fn() };
    const handler = new TunnelHandlerService(
      storage,
      chat ?? (mobileChat as never),
      mobileBoard as never,
      viewport as never,
      {} as never,
      terminalKey as never,
      {} as never,
      {} as never,
      { get: (kid: string) => (kid === 'kid-a' ? { kid } : null) } as never,
      {} as never,
      {} as never,
      {} as never,
      workspaceAccess as never,
    );
    return { handler, mobileChat, viewport, terminalKey };
  }

  // Exercise the real authorization, adapter and decision service together. Only the
  // terminal delivery boundary is synthetic, so a misrouted decision is observable.
  function createQuestionHarness(multiWorkspaceMode = true) {
    const { service, storage } = createAccessHarness({ multiWorkspaceMode });
    const scope = { projectId: PROJECT_A, sessionId: STATUS_B };
    const agent = { id: EPIC_B, projectId: PROJECT_A, name: 'Worker', trackId: null };
    const owner = { ...agent, id: REQUEST_B, isProjectOwner: true };
    const session = {
      id: scope.sessionId,
      agentId: agent.id,
      startedAt: '2026-01-01',
      tmuxSessionId: 'synthetic',
      status: 'running',
    };
    const terminals = new TerminalSessionRegistry();
    terminals.create(session.id, session.tmuxSessionId);
    const send = jest.fn().mockResolvedValue('sent');
    const pending = new PendingAskUserQuestionService();
    const questions = new QuestionsService(
      {
        getProject: async () => ({ name: 'Project' }),
        getAgentSync: () => agent,
        listAgentsSync: () => ({ items: [agent, owner] }),
      } as never,
      new ProjectWriteGate(),
      { getActiveSessionForAgent: () => session } as never,
      terminals,
      pending,
      { send } as never,
      new ProjectChangeJournal(),
      new QuestionAnswerService(pending),
    );
    const caller = { ...scope, agentId: agent.id, trackId: null, startedAt: session.startedAt };
    const lookup = {
      agentId: agent.id as string | null,
      async getSessionProjectScope(id: string) {
        return {
          sessionId: id,
          projectId: id === REQUEST_B ? PROJECT_B : PROJECT_A,
          agentId: this.agentId,
        };
      },
    };
    const chat = new MobileChatRpcService(
      storage as never,
      lookup as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      pending,
      { resolveEffectiveDeviceName: () => 'My phone' } as never,
      {} as never,
      questions,
    );
    const { handler } = createHandler(storage, service, chat);
    const request = (method: string, params: Record<string, unknown>, senderKid = 'kid-a') =>
      handler.handle({ jsonrpc: '2.0', id: 'phone', method, params }, { senderKid });
    return { scope, agent, owner, caller, pending, questions, lookup, storage, request, send };
  }

  it('requires a paired sender for reads even in a single workspace', async () => {
    const { scope, caller, questions, request } = createQuestionHarness(false);
    const { requestId, runId } = await questions.ask(caller, { requestKey: 'q', text: 'Proceed?' });
    const read = { ...scope, requestId, runId };
    await expect(request('chat.markQuestionRead', read, 'unpaired')).resolves.toMatchObject({
      error: { message: 'Paired device unavailable' },
    });
    await expect(request('chat.listLiveQuestions', scope)).resolves.toMatchObject({
      result: [{ requestId, readAt: null }],
    });
  });

  it('binds mobile actions to the admitted project, session and run as a human', async () => {
    const { scope, owner, caller, questions, request, send } = createQuestionHarness();
    const q = await questions.ask(caller, {
      requestKey: 'q',
      text: 'Proceed?',
      choices: [{ id: 'yes', label: 'Yes' }],
    });
    const target = { ...scope, requestId: q.requestId };
    const input = {
      sessionId: scope.sessionId,
      revision: q.revision,
      runId: q.runId,
      actionKey: 'forward',
      action: 'escalate',
    };
    const action = { projectId: PROJECT_A, requestId: q.requestId, input };
    await expect(request('chat.listLiveQuestions', scope)).resolves.toMatchObject({
      result: [{ requestId: q.requestId }],
    });
    await expect(
      request('chat.listLiveQuestions', { ...scope, sessionId: REQUEST_A }),
    ).resolves.toMatchObject({ result: [] });
    await expect(
      request('chat.getLiveQuestion', { ...target, sessionId: REQUEST_A }),
    ).resolves.toHaveProperty('error');
    await expect(request('chat.applyQuestionAction', action, 'kid-b')).resolves.toMatchObject({
      error: { message: 'Workspace access denied' },
    });
    await expect(
      request('chat.applyQuestionAction', { ...action, input: { ...input, actor: 'User' } }),
    ).resolves.toMatchObject({ error: { code: -32602 } });
    for (const invalid of [
      { sessionId: REQUEST_B },
      { sessionId: REQUEST_A },
      { runId: REQUEST_A },
      { revision: 2 },
    ]) {
      await expect(
        request('chat.applyQuestionAction', { ...action, input: { ...input, ...invalid } }),
      ).resolves.toHaveProperty('error');
    }
    expect(send).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) {
      await expect(request('chat.applyQuestionAction', action)).resolves.toMatchObject({
        result: { state: 'open', escalation: 'sent', revision: 2 },
      });
    }
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: owner.id,
        ownerForward: true,
        text: expect.stringContaining(q.requestId),
      }),
    );
    await expect(
      request('chat.applyQuestionAction', {
        ...action,
        input: { ...input, revision: 2, action: 'answer', choiceId: 'yes', actionKey: 'decision' },
      }),
    ).resolves.toMatchObject({ result: { state: 'answered', notice: 'sent' } });
    await expect(request('chat.getLiveQuestion', target)).resolves.toMatchObject({
      result: { result: { responder: 'User', actionKey: 'decision' } },
    });
    await expect(request('chat.listLiveQuestions', scope)).resolves.toMatchObject({ result: [] });
  });

  it('binds a native reply to the current picker and rechecks access at delivery', async () => {
    const { scope, agent, pending, questions, lookup, storage, request, send } =
      createQuestionHarness();
    const entry = pending.set({
      ...scope,
      agentId: agent.id,
      claudeSessionId: 'claude',
      toolUseId: 'color',
      questions: [
        {
          header: 'Color',
          question: 'Pick one',
          multiSelect: false,
          options: [{ label: 'Red', description: '' }],
        },
      ],
    })!;
    const binding = questions.nativeBinding(entry)!;
    const read = { ...scope, runId: binding.runId, requestId: binding.requestId };
    lookup.agentId = REQUEST_B;
    await expect(request('chat.markQuestionRead', read)).resolves.toHaveProperty('error');
    lookup.agentId = agent.id;
    storage.getProject
      .mockResolvedValueOnce({ id: PROJECT_A, workspaceId: WORKSPACE_A })
      .mockResolvedValueOnce({ id: PROJECT_A, workspaceId: WORKSPACE_B });
    await expect(request('chat.markQuestionRead', read)).resolves.toMatchObject({
      error: { message: 'Workspace access denied' },
    });
    await expect(request('chat.listPendingAskQuestions', scope)).resolves.toMatchObject({
      result: [
        { toolUseId: entry.toolUseId, binding: { ...binding, state: 'ready', readAt: null } },
      ],
    });
    const { result } = await request('chat.markQuestionRead', read);
    expect(result).toEqual({ readAt: expect.any(Number) });
    const { readAt } = await questions.get(scope.projectId, binding.requestId, 'User');
    expect(result).toEqual({ readAt });
    expect(pending.find(scope.sessionId, entry.toolUseId)).toBe(entry);
    await expect(request('chat.listPendingAskQuestions', scope)).resolves.toMatchObject({
      result: [{ binding: { ...binding, readAt, state: 'ready' } }],
    });
    const native = {
      ...scope,
      runId: binding.runId,
      requestId: binding.requestId,
      toolUseId: entry.toolUseId,
      reply: { action: 'submit', selection: [[0]] },
    };
    const method = 'chat.replyToAskQuestion';
    lookup.agentId = null;
    await expect(request(method, native)).resolves.toHaveProperty('error');
    lookup.agentId = agent.id;
    await expect(request(method, native, 'kid-b')).resolves.toMatchObject({
      error: { message: 'Workspace access denied' },
    });
    for (const invalid of [
      { projectId: PROJECT_B },
      { sessionId: REQUEST_A },
      { sessionId: REQUEST_B },
      { runId: REQUEST_A },
      { requestId: REQUEST_A },
      { toolUseId: 'other' },
      { reply: { action: 'skip', text: 'red' } },
      { reply: { action: 'submit', selection: [[1]] } },
    ]) {
      await expect(request(method, { ...native, ...invalid })).resolves.toHaveProperty('error');
    }
    expect(send).not.toHaveBeenCalled();
    await expect(request(method, native)).resolves.toMatchObject({ result: { status: 'sent' } });
    await expect(request('chat.markQuestionRead', read)).resolves.toHaveProperty('error');
    await expect(request(method, native)).resolves.toHaveProperty('error');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: agent.id,
        text: 'Color → Red\n[SentBy:"My phone"]',
        ownerForward: false,
      }),
    );
    const checkAtWrite = send.mock.calls[0][0].nativeReply.authorize;
    await expect(checkAtWrite()).resolves.toBeUndefined();
    storage.getProject.mockResolvedValueOnce({ id: PROJECT_A, workspaceId: WORKSPACE_B });
    await expect(checkAtWrite()).rejects.toThrow('Workspace access denied');
  });

  it('runs params validation before workspace authorization', async () => {
    const workspaceAccess = { authorize: jest.fn() };
    const { handler } = createHandler({}, workspaceAccess);

    const response = await handler.handle({
      jsonrpc: '2.0',
      id: 'invalid',
      method: 'chat.listAgents',
      params: { projectId: 'not-a-uuid' },
    });

    expect(response.error?.code).toBe(-32602);
    expect(workspaceAccess.authorize).not.toHaveBeenCalled();
  });

  it('fails closed outside tests if the authorization provider is unavailable', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const handler = new TunnelHandlerService(
        {},
        { listAgents: jest.fn() } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
      const response = await handler.handle({
        jsonrpc: '2.0',
        id: 'missing-gate',
        method: 'chat.listAgents',
        params: { projectId: PROJECT_A },
      });
      expect(response.error).toEqual({
        code: -32603,
        message: 'Mobile RPC workspace authorization is unavailable',
      });
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });

  it('filters ordered workspace results and keeps authorized empty workspaces', async () => {
    const storage = {
      listProjectWorkspaces: jest.fn(async () => [
        {
          id: WORKSPACE_A,
          name: 'Default',
          isDefault: true,
          position: 0,
          projectCount: 4,
        },
        {
          id: WORKSPACE_B,
          name: 'Empty authorized workspace',
          isDefault: false,
          position: 1,
          projectCount: 0,
        },
      ]),
    };
    const workspaceAccess = {
      authorize: jest.fn(async () => ({ allowedWorkspaceIds: new Set([WORKSPACE_B]) })),
    };
    const { handler } = createHandler(storage, workspaceAccess);

    const response = await handler.handle({
      jsonrpc: '2.0',
      id: 'workspaces',
      method: 'board.listWorkspaces',
      params: {},
    });

    expect(response.result).toEqual([
      {
        id: WORKSPACE_B,
        name: 'Empty authorized workspace',
        isDefault: false,
        position: 1,
        projectCount: 0,
      },
    ]);
  });

  it('defaults legacy project listings to Default and honors an explicit workspace only', async () => {
    const storage = { listProjects: jest.fn(async () => ({ items: [], total: 0 })) };
    const workspaceAccess = {
      authorize: jest
        .fn()
        .mockResolvedValueOnce({
          allowedWorkspaceIds: new Set([WORKSPACE_A]),
          projectListWorkspaceId: WORKSPACE_A,
        })
        .mockResolvedValueOnce({
          allowedWorkspaceIds: new Set([WORKSPACE_B]),
          projectListWorkspaceId: WORKSPACE_B,
        }),
    };
    const { handler } = createHandler(storage, workspaceAccess);

    await handler.handle({ jsonrpc: '2.0', id: 'old', method: 'board.listProjects', params: {} });
    await handler.handle({
      jsonrpc: '2.0',
      id: 'new',
      method: 'board.listProjects',
      params: { workspaceId: WORKSPACE_B },
    });

    expect(storage.listProjects).toHaveBeenNthCalledWith(1, { workspaceId: WORKSPACE_A });
    expect(storage.listProjects).toHaveBeenNthCalledWith(2, { workspaceId: WORKSPACE_B });
  });

  it('returns an authorization error before board, chat, or terminal domain handlers run', async () => {
    const denial = new ForbiddenError('Workspace access denied');
    const workspaceAccess = { authorize: jest.fn(async () => Promise.reject(denial)) };
    const storage = { listStatuses: jest.fn() };
    const { handler, mobileChat, terminalKey } = createHandler(storage, workspaceAccess);
    const requests = [
      ['board.listStatuses', { projectId: PROJECT_B }],
      ['chat.listAgents', { projectId: PROJECT_B }],
      ['terminal.sendKey', { projectId: PROJECT_B, sessionId: PROJECT_A, key: 'Enter' }],
    ] as const;

    for (const [method, params] of requests) {
      const response = await handler.handle({ jsonrpc: '2.0', id: method, method, params });
      expect(response.error).toMatchObject({
        message: 'Workspace access denied',
        data: { code: 'forbidden' },
      });
    }
    expect(storage.listStatuses).not.toHaveBeenCalled();
    expect(mobileChat.listAgents).not.toHaveBeenCalled();
    expect(terminalKey.sendKey).not.toHaveBeenCalled();
  });
});
