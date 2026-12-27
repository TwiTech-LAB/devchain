import { readFileSync } from 'node:fs';
import { MAX_ANSWER_PARTS, MAX_PART_CHOICES } from '../live-questions.js';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  MOBILE_RPC_CATALOG,
  MOBILE_RPC_COMPATIBILITY_FACTS,
  MOBILE_RPC_CRYPTO_MODES,
  MOBILE_RPC_METHODS,
  MOBILE_RPC_PARAMS_MODES,
  getMobileRpcCryptoMode,
  getMobileRpcParamsSchema,
  getMobileRpcResultSchema,
  isMobileRpcMethod,
  type MobileRpcMethod,
  type MobileRpcParams,
  type MobileRpcResult,
} from './index.js';

const trackMethods = [
  'board.getTrackDetails',
  'board.createTrack',
  'board.mergeTrack',
  'board.sendTrackConflictBrief',
  'board.removeTrack',
  'board.getTrackOperation',
] as const;
const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const TRACK_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const STATUS_ID = '22222222-2222-4222-8222-222222222222';
const EPIC_ID = '33333333-3333-4333-8333-333333333333';
const AGENT_ID = '44444444-4444-4444-8444-444444444444';
const SESSION_ID = '55555555-5555-4555-8555-555555555555';
const TEAM_ID = '66666666-6666-4666-8666-666666666666';
const PROFILE_ID = '77777777-7777-4777-8777-777777777777';
const CONFIG_ID = '88888888-8888-4888-8888-888888888888';
const PROVIDER_ID = '99999999-9999-4999-8999-999999999999';
const OPERATION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const COMMENT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PROMPT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CLIENT_MESSAGE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ISO = '2026-08-11T08:00:00.000Z';
const HELPER_PENDING_ID = '12345678-0000-4000-8000-000000000001';
const helperIdentity = { kid: 'a'.repeat(32), publicKey: 'b'.repeat(43), label: 'Build helper' };
const questionMethods = [
  'chat.replyToAskQuestion',
  'chat.listLiveQuestions',
  'chat.getLiveQuestion',
  'chat.markQuestionRead',
  'chat.applyQuestionAction',
] as const;
const liveQuestion = {
  requestId: OPERATION_ID,
  projectId: PROJECT_ID,
  projectName: 'Dev',
  trackId: null,
  trackName: 'Main',
  agentId: AGENT_ID,
  agentName: 'Agent',
  sessionId: SESSION_ID,
  runId: CLIENT_MESSAGE_ID,
  revision: 1,
  source: 'agent',
  toolUseId: null,
  state: 'open',
  text: 'Ship?',
  choices: [{ id: 'yes', label: 'Yes' }],
  recommendedChoiceId: 'yes',
  userOnly: false,
  delegated: false,
  actions: ['answer', 'escalate', 'delegate'],
  escalation: 'none',
  notice: 'none',
  result: null,
  createdAt: 1,
};
const operatorMethods = [
  'operator.createHelperOffer',
  'operator.listHelperRequests',
  'operator.approveHelper',
  'operator.denyHelper',
  'operator.listHelpers',
  'operator.revokeHelper',
] as const satisfies readonly MobileRpcMethod[];

const status = {
  id: STATUS_ID,
  name: 'In Progress',
  color: '#336699',
  position: 1,
};

const epic = {
  id: EPIC_ID,
  projectId: PROJECT_ID,
  title: 'Canonical contract',
  statusId: STATUS_ID,
  statusName: 'In Progress',
  statusColor: '#336699',
  statusPosition: 1,
  status,
  agentId: null,
  parentId: null,
  version: 3,
  updatedAt: ISO,
  description: null,
  createdAt: ISO,
  tags: ['mobile-rpc'],
};

const metrics = {
  inputTokens: 10,
  outputTokens: 5,
  cacheReadTokens: 2,
  cacheCreationTokens: 1,
  totalTokens: 18,
  totalContextConsumption: 18,
  compactionCount: 0,
  phaseBreakdowns: [{ phaseNumber: 1, contribution: 18, peakTokens: 18 }],
  visibleContextTokens: 10,
  totalContextTokens: 18,
  contextWindowTokens: 200_000,
  costUsd: 0.01,
  primaryModel: 'example-model',
  durationMs: 100,
  messageCount: 1,
  isOngoing: true,
};

const message = {
  id: 'message-1',
  parentId: null,
  role: 'assistant' as const,
  timestamp: ISO,
  content: [{ type: 'text' as const, text: 'Done' }],
  toolCalls: [],
  toolResults: [],
  isMeta: false,
  isSidechain: false,
};

const semanticStep = {
  id: 'step-1',
  type: 'output' as const,
  startTime: ISO,
  durationMs: 50,
  content: { outputText: 'Done' },
  context: 'main' as const,
};

const transcriptChunk = {
  id: 'chunk-1',
  type: 'ai' as const,
  startTime: ISO,
  endTime: ISO,
  messages: [message],
  metrics: {
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 2,
    cacheCreationTokens: 1,
    totalTokens: 18,
    messageCount: 1,
    durationMs: 100,
    costUsd: 0.01,
  },
  semanticSteps: [semanticStep],
  turns: [
    {
      id: 'turn-1',
      assistantMessageId: 'message-1',
      timestamp: ISO,
      steps: [semanticStep],
      summary: { thinkingCount: 0, toolCallCount: 0, subagentCount: 0, outputCount: 1 },
      durationMs: 50,
      additiveTurnField: 'preserved',
    },
  ],
  additiveChunkField: { retained: true },
};

const lifecycleOperation = {
  operationId: OPERATION_ID,
  type: 'restore' as const,
  agentId: null,
  sessionId: null,
  projectId: PROJECT_ID,
  status: 'running' as const,
  createdAt: ISO,
  updatedAt: ISO,
};

const PARAM_FIXTURES = {
  'board.listWorkspaces': {},
  'board.listProjects': {},
  'board.listTracks': { projectId: PROJECT_ID },
  'board.getTrackDetails': { projectId: PROJECT_ID, trackId: TRACK_ID },
  'board.createTrack': { projectId: PROJECT_ID, operationId: OPERATION_ID, name: 'Fix' },
  'board.mergeTrack': {
    projectId: PROJECT_ID,
    operationId: OPERATION_ID,
    trackId: TRACK_ID,
    expectedHead: 'a'.repeat(40),
  },
  'board.sendTrackConflictBrief': {
    projectId: PROJECT_ID,
    operationId: OPERATION_ID,
    trackId: TRACK_ID,
  },
  'board.removeTrack': { projectId: PROJECT_ID, operationId: OPERATION_ID, trackId: TRACK_ID },
  'board.getTrackOperation': { projectId: PROJECT_ID, operationId: OPERATION_ID },
  'board.listStatuses': { projectId: PROJECT_ID },
  'board.listParentEpics': { projectId: PROJECT_ID },
  'board.listParentChildren': { parentId: EPIC_ID },
  'board.listEpicsByStatus': { statusId: STATUS_ID },
  'board.listParentEpicsByStatus': { projectId: PROJECT_ID, statusId: STATUS_ID },
  'board.getEpicDetail': { epicId: EPIC_ID },
  'board.updateEpicAssignment': {
    projectId: PROJECT_ID,
    epicId: EPIC_ID,
    agentId: null,
    version: 3,
  },
  'board.listEpicComments': { projectId: PROJECT_ID, epicId: EPIC_ID },
  'board.addEpicComment': {
    projectId: PROJECT_ID,
    epicId: EPIC_ID,
    authorName: 'Mobile User',
    content: 'A comment',
  },
  'board.deleteEpicComment': {
    projectId: PROJECT_ID,
    epicId: EPIC_ID,
    commentId: COMMENT_ID,
  },
  'chat.listAgents': { projectId: PROJECT_ID },
  'chat.listTeams': { projectId: PROJECT_ID },
  'chat.getProviderUsage': { projectId: PROJECT_ID, maxAgeSec: 60 },
  'chat.listProfiles': { projectId: PROJECT_ID, teamId: null },
  'chat.listProfileConfigs': { projectId: PROJECT_ID, profileId: PROFILE_ID },
  'chat.createTeamAgent': {
    projectId: PROJECT_ID,
    teamId: TEAM_ID,
    name: 'Coder',
    providerConfigId: CONFIG_ID,
  },
  'chat.createIndependentAgent': {
    projectId: PROJECT_ID,
    name: 'Coder',
    profileId: PROFILE_ID,
    providerConfigId: CONFIG_ID,
  },
  'chat.deleteAgent': { projectId: PROJECT_ID, agentId: AGENT_ID },
  'chat.setAgentDisabled': { projectId: PROJECT_ID, agentId: AGENT_ID, disabled: true },
  'chat.getAgentOverrides': { projectId: PROJECT_ID, agentId: AGENT_ID },
  'chat.setAgentOverrides': {
    projectId: PROJECT_ID,
    agentId: AGENT_ID,
    providerConfigId: CONFIG_ID,
    modelOverride: 'opus',
    effortOverride: null,
  },
  'chat.getTranscriptSummary': { sessionId: SESSION_ID, projectId: PROJECT_ID },
  'chat.getTranscriptChunks': { sessionId: SESSION_ID, projectId: PROJECT_ID },
  'chat.getTranscriptTail': { sessionId: SESSION_ID, projectId: PROJECT_ID, since: 'cursor' },
  'chat.listCustomPrompts': { sessionId: SESSION_ID, projectId: PROJECT_ID },
  'chat.getCustomPrompt': {
    sessionId: SESSION_ID,
    projectId: PROJECT_ID,
    promptId: PROMPT_ID,
  },
  'chat.sendMessage': {
    agentId: AGENT_ID,
    projectId: PROJECT_ID,
    text: 'Hello',
    clientMessageId: CLIENT_MESSAGE_ID,
  },
  'chat.getPendingMessages': {
    agentId: AGENT_ID,
    projectId: PROJECT_ID,
    clientMessageIds: [CLIENT_MESSAGE_ID],
  },
  'chat.launchAgent': { agentId: AGENT_ID, projectId: PROJECT_ID },
  'chat.restartAgent': { agentId: AGENT_ID, projectId: PROJECT_ID },
  'chat.restoreSession': { sessionId: SESSION_ID, projectId: PROJECT_ID },
  'chat.terminateSession': { sessionId: SESSION_ID, projectId: PROJECT_ID },
  'chat.getOperationStatus': { operationId: OPERATION_ID, projectId: PROJECT_ID },
  'chat.getAgentStatus': { agentId: AGENT_ID, projectId: PROJECT_ID },
  'chat.replyToAskQuestion': {
    projectId: PROJECT_ID,
    sessionId: SESSION_ID,
    runId: CLIENT_MESSAGE_ID,
    requestId: OPERATION_ID,
    toolUseId: 'tool-1',
    reply: { action: 'submit', selection: [[0]] },
  },
  'chat.listLiveQuestions': { projectId: PROJECT_ID, sessionId: SESSION_ID },
  'chat.getLiveQuestion': { projectId: PROJECT_ID, sessionId: SESSION_ID, requestId: OPERATION_ID },
  'chat.markQuestionRead': {
    projectId: PROJECT_ID,
    sessionId: SESSION_ID,
    runId: CLIENT_MESSAGE_ID,
    requestId: OPERATION_ID,
  },
  'chat.applyQuestionAction': {
    projectId: PROJECT_ID,
    requestId: OPERATION_ID,
    input: {
      sessionId: SESSION_ID,
      runId: CLIENT_MESSAGE_ID,
      revision: 1,
      actionKey: 'a',
      action: 'answer',
      choiceId: 'yes',
    },
  },
  'chat.listPendingAskQuestions': { sessionId: SESSION_ID, projectId: PROJECT_ID },
  'chat.listSessions': { agentId: AGENT_ID, projectId: PROJECT_ID },
  'chat.deleteSessionRecord': { sessionId: SESSION_ID, projectId: PROJECT_ID },
  'chat.renameSession': { sessionId: SESSION_ID, projectId: PROJECT_ID, name: null },
  'terminal.viewport.subscribe': { sessionId: SESSION_ID, projectId: PROJECT_ID },
  'terminal.viewport.unsubscribe': { subscriptionId: 'vp-1' },
  'terminal.sendKey': { sessionId: SESSION_ID, projectId: PROJECT_ID, key: 'Enter' },
  'e2ee.adoptDeviceKey': {
    kid: 'kid',
    publicKeyB64: 'public-key',
    label: 'Alice’s iPhone',
  },
  'e2ee.revokeDeviceKey': {},
  'e2ee.bindNotificationRoutingIdentity': {
    routingKid: 'kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k',
  },
  'e2ee.listVmKeys': { nonce: 'n'.repeat(16) },
  'vault.listRequests': { types: ['create', 'grant', 'use'] },
  'vault.listRequestCandidates': { requestId: '00000000-0000-4000-8000-000000000301' },
  'vault.fulfillRequest': {
    requestId: '00000000-0000-4000-8000-000000000301',
    value: 'value',
    permanent: false,
  },
  'vault.denyRequest': { requestId: '00000000-0000-4000-8000-000000000301', reason: 'Not now' },
  'vault.approveUse': { requestId: '00000000-0000-4000-8000-000000000301', decision: 'once' },
  'operator.createHelperOffer': {},
  'operator.listHelperRequests': {},
  'operator.approveHelper': { pendingId: HELPER_PENDING_ID },
  'operator.denyHelper': { pendingId: HELPER_PENDING_ID },
  'operator.listHelpers': {},
  'operator.revokeHelper': { kid: helperIdentity.kid, approvedAt: ISO },
} satisfies Record<MobileRpcMethod, unknown>;

const comment = {
  id: COMMENT_ID,
  epicId: EPIC_ID,
  authorName: 'Mobile User',
  content: 'A comment',
  createdAt: ISO,
  updatedAt: ISO,
};

const createdAgent = {
  id: AGENT_ID,
  name: 'Coder',
  profileId: PROFILE_ID,
  providerConfigId: CONFIG_ID,
  description: null,
  teamId: null,
};

const session = {
  id: SESSION_ID,
  epicId: null,
  agentId: AGENT_ID,
  tmuxSessionId: 'tmux-1',
  status: 'stopped' as const,
  startedAt: ISO,
  endedAt: ISO,
  name: null,
  createdAt: ISO,
  updatedAt: ISO,
};

const RESULT_FIXTURES = {
  'board.listWorkspaces': [
    {
      id: '0defa017-0000-4000-8000-000000000001',
      name: 'Default',
      isDefault: true,
      position: 0,
      projectCount: 1,
    },
  ],
  'board.listProjects': [{ id: PROJECT_ID, name: 'DevChain' }],
  'board.getTrackDetails': {
    trackId: TRACK_ID,
    name: 'Fix',
    baseBranch: 'main',
    headSha: null,
    checkoutReady: false,
    ownerAvailable: false,
  },
  'board.createTrack': { operationId: OPERATION_ID },
  'board.mergeTrack': { operationId: OPERATION_ID },
  'board.sendTrackConflictBrief': { operationId: OPERATION_ID },
  'board.removeTrack': { operationId: OPERATION_ID },
  'board.getTrackOperation': { operationId: OPERATION_ID, status: 'pending', action: 'create' },
  'board.listTracks': [
    { id: TRACK_ID, name: 'Fix', slug: 'fix', status: 'failed', ownerAgentId: null },
  ],
  'board.listStatuses': [{ status, epicCount: 1 }],
  'board.listParentEpics': {
    statuses: [status],
    items: [{ ...epic, childCount: 0, childStatusCounts: [] }],
    total: 1,
    limit: 20,
    offset: 0,
  },
  'board.listParentChildren': {
    items: [epic],
    total: 1,
    limit: 50,
    offset: 0,
    childStatusCounts: [],
  },
  'board.listEpicsByStatus': [epic],
  'board.listParentEpicsByStatus': {
    items: [{ ...epic, childCount: 0, childStatusCounts: [] }],
    total: 1,
    limit: 20,
    offset: 0,
  },
  'board.getEpicDetail': epic,
  'board.updateEpicAssignment': epic,
  'board.listEpicComments': { items: [comment], total: 1, limit: 20, offset: 0 },
  'board.addEpicComment': comment,
  'board.deleteEpicComment': { deleted: true },
  'chat.listAgents': [
    {
      id: AGENT_ID,
      name: 'Coder',
      type: 'agent',
      online: true,
      sessionId: SESSION_ID,
      activityState: 'busy',
    },
  ],
  'chat.listTeams': [
    {
      id: TEAM_ID,
      name: 'Builders',
      teamLeadAgentId: null,
      memberAgentIds: [AGENT_ID],
      memberCount: 1,
    },
  ],
  'chat.getProviderUsage': {
    accounts: [
      {
        accountKey: 'claude:login',
        provider: 'claude',
        label: 'Claude',
        windows: [
          { id: '5h', label: '5-hour limit', kind: '5h', usedPercent: 42, resetsAt: 1_760_000_000 },
        ],
        extras: [],
        plan: 'max',
        source: 'cli',
        fetchedAt: '2026-10-17T12:00:00.000Z',
        state: 'ok',
        error: null,
      },
    ],
    config: {
      enabled: true,
      runningMaxAgeMin: 5,
      openProjectMaxAgeMin: 30,
      hoverMaxAgeSec: 60,
      tokenCheckMinutes: 10,
    },
  },
  'chat.listProfiles': [{ id: PROFILE_ID, name: 'Coder', familySlug: null }],
  'chat.listProfileConfigs': [
    {
      id: CONFIG_ID,
      profileId: PROFILE_ID,
      providerId: PROVIDER_ID,
      providerName: 'codex',
      name: 'gpt',
      position: 0,
    },
  ],
  'chat.createTeamAgent': { ...createdAgent, teamId: TEAM_ID },
  'chat.createIndependentAgent': createdAgent,
  'chat.deleteAgent': { deleted: true },
  'chat.setAgentDisabled': { agentId: AGENT_ID, disabled: true },
  'chat.getAgentOverrides': {
    agentId: AGENT_ID,
    providerConfigId: CONFIG_ID,
    modelOverride: null,
    effortOverride: 'high',
    configs: [
      {
        id: CONFIG_ID,
        name: 'default',
        providerId: PROVIDER_ID,
        providerName: 'claude',
        model: null,
        effort: null,
      },
    ],
    providers: [
      {
        providerId: PROVIDER_ID,
        models: ['opus'],
        efforts: ['high'],
        supportsEffort: true,
        requiresModelForEffort: false,
      },
    ],
  },
  'chat.setAgentOverrides': {
    agentId: AGENT_ID,
    providerConfigId: CONFIG_ID,
    modelOverride: 'opus',
    effortOverride: null,
  },
  'chat.getTranscriptSummary': {
    sessionId: SESSION_ID,
    providerName: 'codex',
    metrics,
    messageCount: 1,
    isOngoing: true,
    cursor: 'cursor-1',
  },
  'chat.getTranscriptChunks': {
    chunks: [transcriptChunk],
    nextCursor: null,
    prevCursor: null,
    totalCount: 1,
  },
  'chat.getTranscriptTail': {
    kind: 'delta',
    cursor: 'cursor-2',
    replaceFromChunkId: 'chunk-1',
    replaceFromChunkIndex: 0,
    deltaChunks: [transcriptChunk],
    deltaMessages: [message],
    metrics,
    totalChunkCount: 1,
    totalMessageCount: 1,
  },
  'chat.listCustomPrompts': [{ id: PROMPT_ID, title: 'Review' }],
  'chat.getCustomPrompt': { id: PROMPT_ID, title: 'Review', content: 'Review this change.' },
  'chat.sendMessage': {
    status: 'queued',
    messageId: 'message-log-1',
    clientMessageId: CLIENT_MESSAGE_ID,
  },
  'chat.getPendingMessages': [
    {
      messageId: 'message-log-1',
      clientMessageId: CLIENT_MESSAGE_ID,
      text: 'Hello',
      status: 'queued',
      timestamp: 1_786_435_200_000,
    },
  ],
  'chat.launchAgent': { operationId: OPERATION_ID, status: 'launching' },
  'chat.restartAgent': { operationId: OPERATION_ID, status: 'restarting' },
  'chat.restoreSession': { operationId: OPERATION_ID, status: 'restoring' },
  'chat.terminateSession': { status: 'terminated' },
  'chat.getOperationStatus': lifecycleOperation,
  'chat.getAgentStatus': null,
  'chat.replyToAskQuestion': { status: 'sent' },
  'chat.listLiveQuestions': [{ ...liveQuestion, readAt: null }],
  'chat.getLiveQuestion': liveQuestion,
  'chat.markQuestionRead': { readAt: 2 },
  'chat.applyQuestionAction': { ...liveQuestion, readAt: 2 },
  'chat.listPendingAskQuestions': [
    {
      toolUseId: 'tool-1',
      binding: { runId: CLIENT_MESSAGE_ID, requestId: OPERATION_ID, state: 'ready', readAt: null },
      questions: [
        {
          question: 'Continue?',
          header: 'Decision',
          multiSelect: false,
          options: [{ label: 'Yes', description: 'Continue execution' }],
        },
      ],
      createdAt: 1_786_435_200_000,
      expiresAt: 1_786_437_000_000,
    },
  ],
  'chat.listSessions': {
    items: [
      {
        id: SESSION_ID,
        providerSessionId: 'provider-session',
        providerNameAtLaunch: 'codex',
        status: 'stopped',
        startedAt: ISO,
        endedAt: ISO,
        lastActivityAt: ISO,
        sizeBytes: 1024,
        transcriptAvailable: true,
        name: null,
      },
    ],
    nextCursor: null,
    hasMore: false,
    total: 1,
  },
  'chat.deleteSessionRecord': { deleted: true },
  'chat.renameSession': session,
  'terminal.viewport.subscribe': { subscriptionId: 'vp-1' },
  'terminal.viewport.unsubscribe': { ok: false },
  'terminal.sendKey': { ok: true },
  'e2ee.adoptDeviceKey': { kid: 'kid', trust: 'unverified', verifiedVia: 'email-tofu' },
  'e2ee.revokeDeviceKey': { kid: 'kid', removed: true },
  'e2ee.bindNotificationRoutingIdentity': {
    kid: 'kid',
    routingKid: 'kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k',
    bound: true,
  },
  'e2ee.listVmKeys': {
    v: 1,
    nonce: 'n'.repeat(16),
    vms: [
      { kid: 'vm-kid', publicKeyB64: 'vm-key', instanceId: 'instance-2', name: 'My VM' },
      { kid: 'vm-kid-2', publicKeyB64: 'vm-key-2', instanceId: null, name: 'Signed out' },
    ],
    removedKids: ['old-kid'],
  },
  'vault.listRequests': [
    {
      requestId: '00000000-0000-4000-8000-000000000301',
      projectId: 'project-1',
      projectName: 'Alpha',
      sessionId: 'session-1',
      agentId: 'agent-1',
      agentName: 'Coder',
      familySlug: null,
      type: 'create',
      name: 'API_TOKEN',
      description: 'Deploys',
      kind: 'secret',
      entryId: null,
      entryDescription: null,
      createdAt: 1,
      expiresAt: 2,
    },
  ],
  'vault.listRequestCandidates': [
    {
      id: 'entry-1',
      name: 'API_TOKEN',
      kind: 'secret',
      description: 'Deploys',
      ownerProjectId: null,
      ownerProjectName: null,
      alreadyAvailable: false,
    },
  ],
  'vault.fulfillRequest': {
    requestId: '00000000-0000-4000-8000-000000000301',
    status: 'fulfilled',
    permanent: false,
    entryId: null,
  },
  'vault.denyRequest': { ok: true },
  'vault.approveUse': {
    requestId: '00000000-0000-4000-8000-000000000301',
    status: 'approved',
    decision: 'once',
  },
  'operator.createHelperOffer': { offer: 'offer', expiresAt: 2, installBlock: 'install offer' },
  'operator.listHelperRequests': [
    {
      ...helperIdentity,
      pendingId: HELPER_PENDING_ID,
      clientIp: null,
      createdAt: 1,
      expiresAt: 2,
      safetyCode: 'code',
    },
  ],
  'operator.approveHelper': { ok: true },
  'operator.denyHelper': { ok: true },
  'operator.listHelpers': [{ ...helperIdentity, approvedAt: ISO, lastSeenAt: ISO }],
  'operator.revokeHelper': { ok: true },
} satisfies Record<MobileRpcMethod, unknown>;

describe('mobile RPC catalog', () => {
  it('contains unique methods with the canonical domain counts', () => {
    expect(MOBILE_RPC_METHODS).toHaveLength(70);
    expect(new Set(MOBILE_RPC_METHODS).size).toBe(MOBILE_RPC_METHODS.length);
    expect(Object.keys(MOBILE_RPC_CATALOG)).toEqual(MOBILE_RPC_METHODS);

    const counts = Object.groupBy(MOBILE_RPC_METHODS, (method) => method.split('.')[0]);
    expect(counts.board).toHaveLength(19);
    expect(counts.chat).toHaveLength(33);
    expect(counts.terminal).toHaveLength(3);
    expect(counts.e2ee).toHaveLength(4);
    expect(counts.vault).toHaveLength(5);
    expect(counts.operator).toEqual(operatorMethods);
  });

  // The standalone mobile catalog cannot import the page schema. Guard the shared limits here.
  it('matches the page limits for multipart answers and excludes page-only controls', () => {
    const method = 'chat.applyQuestionAction';
    const params = PARAM_FIXTURES[method];
    const { sessionId, runId, revision, actionKey } = params.input;
    const valid = (action: string, extra: object = {}) =>
      getMobileRpcParamsSchema(method).safeParse({
        ...params,
        input: { sessionId, runId, revision, actionKey, action, ...extra },
      }).success;
    const choiceIds = Array.from({ length: MAX_PART_CHOICES }, (_, i) => String(i + 1));
    const parts = Array.from({ length: MAX_ANSWER_PARTS }, () => ({ choiceIds }));
    expect(valid('answer', { parts })).toBe(true);
    expect(valid('answer', { parts: [...parts, { text: 'extra' }] })).toBe(false);
    expect(valid('answer', { parts: [{ choiceIds: [...choiceIds, 'extra'] }] })).toBe(false);
    expect(valid('keep')).toBe(false);
    expect(valid('unkeep')).toBe(false);
  });

  it('accepts unknown provider usage values and extra fields in chat.getProviderUsage results', () => {
    const base = RESULT_FIXTURES['chat.getProviderUsage'];
    const result = {
      ...base,
      futureField: true,
      accounts: [
        {
          ...base.accounts[0],
          provider: 'future-provider',
          source: 'future-source',
          state: 'future-state',
          futureField: 1,
          windows: [
            {
              id: 'w',
              label: 'W',
              kind: 'future-kind',
              usedPercent: 130,
              resetsAt: null,
              extra: 1,
            },
          ],
        },
      ],
      config: { ...base.config, futureField: 1 },
    };
    expect(getMobileRpcResultSchema('chat.getProviderUsage').safeParse(result).success).toBe(true);
  });

  it('rejects additive params for strict methods and permits them for passthrough methods', () => {
    const strictMethods = MOBILE_RPC_METHODS.filter(
      (method) => MOBILE_RPC_CATALOG[method].paramsMode === MOBILE_RPC_PARAMS_MODES.strict,
    );
    expect(strictMethods).toEqual([
      ...trackMethods,
      'chat.listCustomPrompts',
      'chat.getCustomPrompt',
      'chat.getPendingMessages',
      ...questionMethods,
      'terminal.sendKey',
      'vault.listRequestCandidates',
      'vault.fulfillRequest',
      'vault.denyRequest',
      'vault.approveUse',
      ...operatorMethods,
    ]);

    for (const method of MOBILE_RPC_METHODS) {
      const fixture = PARAM_FIXTURES[method];
      expect(getMobileRpcParamsSchema(method).safeParse(fixture).success, method).toBe(true);
      const withAdditiveField = { ...fixture, additiveField: 'retained' };
      const acceptsAdditiveField =
        getMobileRpcParamsSchema(method).safeParse(withAdditiveField).success;
      expect(acceptsAdditiveField, method).toBe(!strictMethods.includes(method));
    }

    expect(MOBILE_RPC_METHODS).toHaveLength(strictMethods.length + 45);
  });

  it.each([
    'board.listStatuses',
    'board.listParentEpics',
    'board.listParentEpicsByStatus',
    'board.listEpicsByStatus',
    'chat.listAgents',
    'chat.listTeams',
  ] as const)('%s accepts a track UUID and rejects an all-tracks scope', (method) => {
    const schema = getMobileRpcParamsSchema(method);
    const params = PARAM_FIXTURES[method];
    expect(schema.safeParse({ ...params, trackId: TRACK_ID }).success).toBe(true);
    expect(schema.safeParse({ ...params, trackId: 'all' }).success).toBe(false);
  });

  it.each([
    { method: 'chat.listAgents', fields: { trackId: TRACK_ID, isTrackOwner: true } },
    { method: 'board.listEpicsByStatus', fields: { trackId: TRACK_ID } },
  ] as const)('%s accepts track metadata but rejects a null track ID', ({ method, fields }) => {
    const schema = getMobileRpcResultSchema(method);
    const row = RESULT_FIXTURES[method][0];
    expect(schema.safeParse([{ ...row, ...fields }]).success).toBe(true);
    expect(schema.safeParse([{ ...row, trackId: null }]).success).toBe(false);
  });

  it('rejects a null track owner flag on an agent', () => {
    const agent = RESULT_FIXTURES['chat.listAgents'][0];
    const result = [{ ...agent, trackId: TRACK_ID, isTrackOwner: null }];
    expect(getMobileRpcResultSchema('chat.listAgents').safeParse(result).success).toBe(false);
  });

  it('classifies the plaintext bootstrap and sealed-only methods', () => {
    const byMode = Object.groupBy(MOBILE_RPC_METHODS, getMobileRpcCryptoMode);
    expect(byMode[MOBILE_RPC_CRYPTO_MODES.conditionalSeal]).toHaveLength(46);
    expect(byMode[MOBILE_RPC_CRYPTO_MODES.plaintextBootstrap]).toEqual(['e2ee.adoptDeviceKey']);
    expect(byMode[MOBILE_RPC_CRYPTO_MODES.sealedOnly]).toEqual([
      ...trackMethods,
      ...questionMethods,
      'e2ee.revokeDeviceKey',
      'e2ee.bindNotificationRoutingIdentity',
      'e2ee.listVmKeys',
      'vault.listRequestCandidates',
      'vault.fulfillRequest',
      'vault.denyRequest',
      ...operatorMethods,
    ]);
  });

  it('accepts an existing entry in place of a value on vault.fulfillRequest', () => {
    const params = { requestId: '00000000-0000-4000-8000-000000000301', permanent: true };

    expect(
      getMobileRpcParamsSchema('vault.fulfillRequest').safeParse({ ...params, entryId: 'entry-1' })
        .success,
    ).toBe(true);
  });

  it.each([
    { name: 'omitted metadata', metadata: {}, accepted: true },
    { name: 'label at the limit', metadata: { label: 'x'.repeat(120) }, accepted: true },
    { name: 'label above the limit', metadata: { label: 'x'.repeat(121) }, accepted: false },
    { name: 'empty attestation', metadata: { attestation: '' }, accepted: true },
    {
      name: 'attestation at the limit',
      metadata: { attestation: 'x'.repeat(4096) },
      accepted: true,
    },
    {
      name: 'attestation above the limit',
      metadata: { attestation: 'x'.repeat(4097) },
      accepted: false,
    },
    { name: 'numeric attestation', metadata: { attestation: 42 }, accepted: false },
    { name: 'null attestation', metadata: { attestation: null }, accepted: false },
  ])('validates optional adopt-device metadata: $name', ({ metadata, accepted }) => {
    const schema = getMobileRpcParamsSchema('e2ee.adoptDeviceKey');
    const base = { kid: 'kid', publicKeyB64: 'public-key' };

    expect(schema.safeParse({ ...base, ...metadata }).success).toBe(accepted);
  });

  it.each([
    {
      name: 'listSessions with family',
      method: 'chat.listSessions',
      extra: { family: true },
      accepted: true,
    },
    {
      name: 'listSessions with a string family',
      method: 'chat.listSessions',
      extra: { family: 'true' },
      accepted: false,
    },
    {
      name: 'restoreSession with a target',
      method: 'chat.restoreSession',
      extra: { targetAgentId: AGENT_ID },
      accepted: true,
    },
    {
      name: 'restoreSession with a non-UUID target',
      method: 'chat.restoreSession',
      extra: { targetAgentId: 'agent' },
      accepted: false,
    },
  ] as const)('validates family session params: $name', ({ method, extra, accepted }) => {
    const params = { ...PARAM_FIXTURES[method], ...extra };
    expect(getMobileRpcParamsSchema(method).safeParse(params).success).toBe(accepted);
  });

  it.each([
    { name: 'without owner fields (older PC)', owner: {}, accepted: true },
    { name: 'with an owner', owner: { agentId: AGENT_ID, agentName: 'Coder' }, accepted: true },
    { name: 'with a deleted owner', owner: { agentId: null, agentName: null }, accepted: true },
    { name: 'with a non-UUID owner', owner: { agentId: 'agent' }, accepted: false },
  ])('validates session history items $name', ({ owner, accepted }) => {
    const page = RESULT_FIXTURES['chat.listSessions'];
    const items = page.items.map((item) => ({ ...item, ...owner }));
    expect(
      getMobileRpcResultSchema('chat.listSessions').safeParse({ ...page, items }).success,
    ).toBe(accepted);
  });

  it('accepts a representative producer-wire fixture for every result schema', () => {
    for (const method of MOBILE_RPC_METHODS) {
      const result = getMobileRpcResultSchema(method).safeParse(RESULT_FIXTURES[method]);
      expect(result.success, method).toBe(true);
    }
  });

  it('models verified producer drift rather than stale consumer declarations', () => {
    expect(
      getMobileRpcResultSchema('chat.launchAgent').safeParse({
        operationId: OPERATION_ID,
        status: 'launching',
      }).success,
    ).toBe(true);
    expect(
      getMobileRpcResultSchema('chat.launchAgent').safeParse({
        operationId: OPERATION_ID,
        status: 'pending',
      }).success,
    ).toBe(false);

    expect(
      getMobileRpcResultSchema('chat.sendMessage').safeParse({ status: 'delivered' }).success,
    ).toBe(true);
    expect(
      getMobileRpcResultSchema('chat.sendMessage').safeParse({
        status: 'queued',
        clientMessageId: CLIENT_MESSAGE_ID,
      }).success,
    ).toBe(true);
    expect(
      getMobileRpcResultSchema('chat.getOperationStatus').safeParse(lifecycleOperation).success,
    ).toBe(true);
    expect(getMobileRpcResultSchema('chat.getAgentStatus').safeParse(null).success).toBe(true);
    expect(
      getMobileRpcResultSchema('terminal.viewport.unsubscribe').safeParse({ ok: false }).success,
    ).toBe(true);
    expect(getMobileRpcResultSchema('terminal.sendKey').safeParse({ ok: false }).success).toBe(
      false,
    );
    expect(getMobileRpcResultSchema('board.getEpicDetail').safeParse(epic).success).toBe(true);
    const epicWithJsonOmittedFields = {
      id: epic.id,
      projectId: epic.projectId,
      title: epic.title,
      statusId: epic.statusId,
      agentId: epic.agentId,
      parentId: epic.parentId,
      version: epic.version,
      updatedAt: epic.updatedAt,
      description: epic.description,
      createdAt: epic.createdAt,
      tags: epic.tags,
    };
    expect(
      getMobileRpcResultSchema('board.getEpicDetail').safeParse(epicWithJsonOmittedFields).success,
    ).toBe(true);
  });

  it('enforces the 17-value terminal key enum', () => {
    const schema = getMobileRpcParamsSchema('terminal.sendKey');
    const keys = [
      'Up',
      'Down',
      'Left',
      'Right',
      'Enter',
      'Escape',
      'Tab',
      '0',
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
      '7',
      '8',
      '9',
    ];
    expect(keys).toHaveLength(17);
    for (const key of keys) {
      expect(schema.safeParse({ sessionId: SESSION_ID, projectId: PROJECT_ID, key }).success).toBe(
        true,
      );
    }
    expect(
      schema.safeParse({ sessionId: SESSION_ID, projectId: PROJECT_ID, key: 'Space' }).success,
    ).toBe(false);
  });

  it('retains additive fields on passthrough result objects', () => {
    const input = {
      ...epic,
      additiveTopLevel: { supported: true },
      status: { ...status, additiveNested: 'preserved' },
    };
    const parsed = getMobileRpcResultSchema('board.getEpicDetail').parse(input);
    expect(parsed).toMatchObject({
      additiveTopLevel: { supported: true },
      status: { additiveNested: 'preserved' },
    });

    const transcript = getMobileRpcResultSchema('chat.getTranscriptChunks').parse(
      RESULT_FIXTURES['chat.getTranscriptChunks'],
    );
    expect(transcript.chunks[0]).toMatchObject({
      additiveChunkField: { retained: true },
      turns: [{ additiveTurnField: 'preserved' }],
    });
  });

  it('accepts ISO transcript timestamps and rejects raw Date values at every known layer', () => {
    const schema = getMobileRpcResultSchema('chat.getTranscriptChunks');
    expect(schema.safeParse(RESULT_FIXTURES['chat.getTranscriptChunks']).success).toBe(true);

    const replacements: Array<(fixture: Record<string, unknown>) => void> = [
      (fixture) => {
        const chunks = fixture.chunks as Array<Record<string, unknown>>;
        chunks[0].startTime = new Date(ISO);
      },
      (fixture) => {
        const chunks = fixture.chunks as Array<Record<string, unknown>>;
        const messages = chunks[0].messages as Array<Record<string, unknown>>;
        messages[0].timestamp = new Date(ISO);
      },
      (fixture) => {
        const chunks = fixture.chunks as Array<Record<string, unknown>>;
        const steps = chunks[0].semanticSteps as Array<Record<string, unknown>>;
        steps[0].startTime = new Date(ISO);
      },
      (fixture) => {
        const chunks = fixture.chunks as Array<Record<string, unknown>>;
        const turns = chunks[0].turns as Array<Record<string, unknown>>;
        turns[0].timestamp = new Date(ISO);
      },
      (fixture) => {
        const chunks = fixture.chunks as Array<Record<string, unknown>>;
        const turns = chunks[0].turns as Array<Record<string, unknown>>;
        const steps = turns[0].steps as Array<Record<string, unknown>>;
        steps[0].startTime = new Date(ISO);
      },
    ];

    for (const replace of replacements) {
      const fixture = structuredClone(
        RESULT_FIXTURES['chat.getTranscriptChunks'],
      ) as unknown as Record<string, unknown>;
      replace(fixture);
      expect(schema.safeParse(fixture).success).toBe(false);
    }
  });

  it('records only the approved sparse compatibility facts', () => {
    const compatibility = Object.fromEntries(
      MOBILE_RPC_METHODS.flatMap((method) => {
        const entry = MOBILE_RPC_CATALOG[method] as {
          compatibility?: readonly string[];
        };
        return entry.compatibility ? [[method, entry.compatibility]] : [];
      }),
    );
    expect(compatibility).toEqual({
      'board.listEpicsByStatus': [MOBILE_RPC_COMPATIBILITY_FACTS.projectIdDerivedFromStatus],
      'chat.getTranscriptChunks': [
        MOBILE_RPC_COMPATIBILITY_FACTS.transcriptIsoTimestampProjection,
        MOBILE_RPC_COMPATIBILITY_FACTS.deprecatedTranscriptTurnsPreserved,
      ],
      'chat.getTranscriptTail': [
        MOBILE_RPC_COMPATIBILITY_FACTS.expiredCursorReturnsNull,
        MOBILE_RPC_COMPATIBILITY_FACTS.replaceFromChunkIdAuthoritative,
        MOBILE_RPC_COMPATIBILITY_FACTS.transcriptIsoTimestampProjection,
        MOBILE_RPC_COMPATIBILITY_FACTS.deprecatedTranscriptTurnsPreserved,
      ],
      'chat.sendMessage': [MOBILE_RPC_COMPATIBILITY_FACTS.optionalClientMessageId],
      'terminal.viewport.subscribe': [
        MOBILE_RPC_COMPATIBILITY_FACTS.viewportDimensionsIgnored,
        MOBILE_RPC_COMPATIBILITY_FACTS.viewportRequiresTunnelV2,
      ],
      'e2ee.adoptDeviceKey': [
        MOBILE_RPC_COMPATIBILITY_FACTS.nonCanonicalInstallIdKeepsAppendBehavior,
        MOBILE_RPC_COMPATIBILITY_FACTS.trustImplementationValidatesKeyAndKid,
      ],
      'e2ee.revokeDeviceKey': [
        MOBILE_RPC_COMPATIBILITY_FACTS.revokeParamsIgnored,
        MOBILE_RPC_COMPATIBILITY_FACTS.revokeIdentityFromVerifiedSenderKid,
      ],
      'e2ee.bindNotificationRoutingIdentity': [
        MOBILE_RPC_COMPATIBILITY_FACTS.bindIdentityFromVerifiedSenderKid,
      ],
    });
  });

  it('derives guards, lookups, and method-indexed public types from the catalog', () => {
    expect(isMobileRpcMethod('chat.sendMessage')).toBe(true);
    expect(isMobileRpcMethod('chat.unknown')).toBe(false);
    expect(isMobileRpcMethod(null)).toBe(false);

    expectTypeOf<MobileRpcParams<'e2ee.adoptDeviceKey'>['attestation']>().toEqualTypeOf<
      string | undefined
    >();
    expectTypeOf<MobileRpcParams<'terminal.sendKey'>['key']>().toEqualTypeOf<
      | 'Up'
      | 'Down'
      | 'Left'
      | 'Right'
      | 'Enter'
      | 'Escape'
      | 'Tab'
      | '0'
      | '1'
      | '2'
      | '3'
      | '4'
      | '5'
      | '6'
      | '7'
      | '8'
      | '9'
    >();
    expectTypeOf<MobileRpcResult<'terminal.viewport.unsubscribe'>>().toMatchTypeOf<{
      ok: boolean;
    }>();
    expectTypeOf<MobileRpcResult<'chat.getAgentStatus'>>().toMatchTypeOf<{
      agentId: string | null;
      sessionId: string | null;
    } | null>();
  });

  it('is a self-contained source with no runtime import except zod and no barrel export', () => {
    const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
    const imports = Array.from(source.matchAll(/from\s+['"]([^'"]+)['"]/g), (match) => match[1]);
    expect(imports).toEqual(['zod']);

    const sharedBarrel = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
    expect(sharedBarrel).not.toContain('mobile-rpc-contract');
  });
});

// The shared schema is the first boundary common to both ends of the relay.
describe('mobile track wire contract', () => {
  it.each([
    ['board.createTrack', { name: '  ' }],
    ['board.createTrack', { baseBranch: 'custom' }],
    ['board.createTrack', { launch: true }],
    ['board.removeTrack', { discard: true }],
    ['board.sendTrackConflictBrief', { recipient: AGENT_ID }],
    ['board.sendTrackConflictBrief', { text: 'custom' }],
    ['board.mergeTrack', { expectedHead: 'a'.repeat(41) }],
    ['board.mergeTrack', { expectedHead: 'z'.repeat(64) }],
    ['board.mergeTrack', { force: true }],
    ['board.getTrackDetails', { checkoutPath: '/tmp' }],
    ['board.getTrackOperation', { operationId: 'invalid' }],
  ] as const)('rejects unsupported %s input %j', (method, fields) => {
    expect(
      getMobileRpcParamsSchema(method).safeParse({ ...PARAM_FIXTURES[method], ...fields }).success,
    ).toBe(false);
  });

  it('accepts a full SHA-256 head', () => {
    const params = { ...PARAM_FIXTURES['board.mergeTrack'], expectedHead: 'F'.repeat(64) };
    expect(getMobileRpcParamsSchema('board.mergeTrack').parse(params)).toEqual(params);
  });

  const operation = getMobileRpcResultSchema('board.getTrackOperation');
  const removed = { outcome: 'removed', trackId: TRACK_ID };
  it.each([
    { action: 'create', outcome: 'created', trackId: TRACK_ID, name: 'Fix', baseBranch: 'main' },
    { action: 'remove', ...removed },
    {
      action: 'merge',
      outcome: 'merged',
      removal: { outcome: 'failed', errorCode: 'TRACK_REMOVE_FAILED' },
    },
    { action: 'merge', outcome: 'nothing_to_merge', removal: removed },
    { action: 'merge', outcome: 'conflicts', files: ['src/a file.ts'] },
    ...[
      'dirty',
      'merge_in_progress',
      'head_mismatch',
      'target_not_checked_out',
      'preview_unavailable',
      'update_failed',
      'untracked_overwrite',
      'root_refused',
    ].map((outcome) => ({ action: 'merge', outcome })),
    ...['queued', 'delivered', 'failed', 'unconfirmed'].map((outcome) => ({
      action: 'sendConflictBrief',
      outcome,
    })),
    { action: 'remove', status: 'failed', errorCode: 'TRACK_REMOVE_FAILED' },
  ])('preserves terminal fields for %j', (fields) => {
    const result = { operationId: OPERATION_ID, status: 'completed', ...fields, extra: true };
    expect(operation.parse(result)).toEqual(result);
  });

  it.each([
    { action: 'create', outcome: 'removed', trackId: TRACK_ID },
    { action: 'merge', outcome: 'conflicts' },
    { action: 'merge', outcome: 'merged', removal: { outcome: 'removed' } },
    { action: 'remove', status: 'failed', errorCode: 'failed in /home/me' },
  ])('rejects invalid terminal fields for %j', (fields) => {
    const result = { operationId: OPERATION_ID, status: 'completed', ...fields };
    expect(operation.safeParse(result).success).toBe(false);
  });

  it.each(['/home/me', 'C:/repo', '..\\secret', 'a/../secret', '\\\\server', ''])(
    'rejects unsafe conflict path %j',
    (file) => {
      expect(
        operation.safeParse({
          operationId: OPERATION_ID,
          status: 'completed',
          action: 'merge',
          outcome: 'conflicts',
          files: [file],
        }).success,
      ).toBe(false);
    },
  );
});
