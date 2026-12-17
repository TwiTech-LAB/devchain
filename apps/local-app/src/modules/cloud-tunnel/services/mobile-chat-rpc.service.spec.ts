import { MOBILE_TAIL_MAX_DELTA_CHUNKS, MobileChatRpcService } from './mobile-chat-rpc.service';
import type { StorageService } from '../../storage/interfaces/storage.interface';
import type { ActiveSessionLookup } from '../../sessions/services/active-session-lookup.service';
import type { SessionReaderService } from '../../session-reader/services/session-reader.service';
import type { TranscriptWatcherService } from '../../session-reader/services/transcript-watcher.service';
import type { AgentMessageDeliveryService } from '../../agent-message-delivery/agent-message-delivery.service';
import { UserAgentMessagingService } from '../../agents/services/user-agent-messaging.service';
import { MessageLogService } from '../../sessions/services/message-log.service';
import { SessionsMessageLogReadFacade } from '../../sessions/services/sessions-message-log-read.facade';
import type { SessionLifecycleFacade } from '../../sessions/services/session-lifecycle-facade.service';
import type { TeamsService } from '../../teams/services/teams.service';
import {
  PENDING_ASK_QUESTION_TTL_MS,
  PendingAskUserQuestionService,
} from '../../hooks/services/pending-ask-user-question.service';
import type { E2eeTrustService } from '../../e2ee/services/e2ee-trust.service';
import type { ProviderUsageService } from '../../provider-usage/services/provider-usage.service';
import { LifecycleOperationTracker } from './lifecycle-operation-tracker';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../../../common/errors/error-types';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const TRACK_ID = '22222222-2222-4222-8222-222222222222';
const AGENT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const AGENT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SESSION_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PROFILE_CODER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const PROFILE_REVIEWER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const CONFIG_CLAUDE = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const CONFIG_CODEX = '99999999-9999-4999-8999-999999999999';
const PROVIDER_CLAUDE = '12121212-1212-4212-8212-121212121212';
const PROVIDER_CODEX = '13131313-1313-4313-8313-131313131313';

function agent(over: Partial<Record<string, unknown>>): Record<string, unknown> {
  return {
    id: AGENT_A,
    projectId: PROJECT_ID,
    profileId: PROFILE_CODER,
    providerConfigId: CONFIG_CLAUDE,
    modelOverride: null,
    name: 'Coder',
    description: null,
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
    ...over,
  };
}

function activeSession(over: Partial<Record<string, unknown>>): Record<string, unknown> {
  return {
    sessionId: SESSION_A,
    agentId: AGENT_A,
    projectId: PROJECT_ID,
    status: 'running',
    tmuxSessionId: 'tmux-1',
    startedAt: '2026-06-02T00:00:00.000Z',
    lastActivityAt: '2026-06-02T01:00:00.000Z',
    activityState: 'busy',
    name: 'sess',
    ...over,
  };
}

function build(overrides: {
  storage?: Partial<StorageService>;
  activeSessions?: Partial<ActiveSessionLookup>;
  sessionReader?: Partial<SessionReaderService>;
  transcriptWatcher?: Partial<TranscriptWatcherService>;
  agentMessageDelivery?: Partial<AgentMessageDeliveryService>;
  messageLogRead?: Partial<SessionsMessageLogReadFacade>;
  sessionLifecycle?: Partial<SessionLifecycleFacade>;
  teamsService?: Partial<TeamsService>;
  pendingAskUserQuestion?: Partial<PendingAskUserQuestionService>;
  e2eeTrust?: Partial<E2eeTrustService>;
  providerUsage?: Partial<ProviderUsageService>;
}) {
  const storage = {
    listAgents: jest.fn(),
    listProfileProviderConfigsByIds: jest.fn().mockResolvedValue([]),
    listProvidersByIds: jest.fn().mockResolvedValue([]),
    getAgentProfile: jest.fn(),
    getAgent: jest.fn(),
    ...overrides.storage,
  } as unknown as StorageService;
  const activeSessions = {
    listActiveSessions: jest.fn().mockResolvedValue([]),
    getSessionProjectScope: jest.fn(),
    getActiveSession: jest.fn(),
    ...overrides.activeSessions,
  } as unknown as ActiveSessionLookup;
  const sessionReader = {
    getTranscriptSummaryWithCursor: jest.fn(),
    getUnifiedTranscriptChunks: jest.fn(),
    getTranscriptTail: jest.fn(),
    ...overrides.sessionReader,
  } as unknown as SessionReaderService;
  const transcriptWatcher = {
    // Default: no cached count → field omitted. Tests that assert enrichment
    // override getLastKnownMessageCount explicitly.
    getLastKnownMessageCount: jest.fn().mockReturnValue(null),
    ...overrides.transcriptWatcher,
  } as unknown as TranscriptWatcherService;
  const agentMessageDelivery = {
    deliver: jest.fn(),
    ...overrides.agentMessageDelivery,
  } as unknown as AgentMessageDeliveryService;
  const messageLogRead = {
    findSendReceipt: jest.fn().mockReturnValue(null),
    queryPendingMobile: jest.fn().mockReturnValue([]),
    ...overrides.messageLogRead,
  } as unknown as SessionsMessageLogReadFacade;
  const sessionLifecycle = {
    assertRestorableKind: jest.fn(),
    launch: jest.fn(),
    restart: jest.fn(),
    restore: jest.fn(),
    terminate: jest.fn().mockResolvedValue(undefined),
    ...overrides.sessionLifecycle,
  } as unknown as SessionLifecycleFacade;
  const teamsService = {
    listTeamsWithMemberIds: jest.fn(),
    ...overrides.teamsService,
  } as unknown as TeamsService;
  const pendingAskUserQuestion = {
    getBySession: jest.fn().mockReturnValue([]),
    hasPendingQuestion: jest.fn().mockReturnValue(false),
    clearByToolUseId: jest.fn().mockReturnValue(false),
    ...overrides.pendingAskUserQuestion,
  } as unknown as PendingAskUserQuestionService;
  const e2eeTrust = {
    resolveEffectiveDeviceName: jest.fn().mockReturnValue(undefined),
    ...overrides.e2eeTrust,
  } as unknown as E2eeTrustService;
  const providerUsage = {
    getProjectUsage: jest.fn(),
    ...overrides.providerUsage,
  } as unknown as ProviderUsageService;
  const operationTracker = new LifecycleOperationTracker();
  const service = new MobileChatRpcService(
    storage,
    activeSessions,
    sessionReader,
    transcriptWatcher,
    new UserAgentMessagingService(
      storage,
      activeSessions,
      agentMessageDelivery,
      pendingAskUserQuestion,
      messageLogRead,
    ),
    messageLogRead,
    sessionLifecycle,
    operationTracker,
    teamsService,
    pendingAskUserQuestion,
    e2eeTrust,
    providerUsage,
    {} as never,
  );
  return {
    service,
    storage,
    activeSessions,
    sessionReader,
    transcriptWatcher,
    agentMessageDelivery,
    messageLogRead,
    sessionLifecycle,
    operationTracker,
    teamsService,
    pendingAskUserQuestion,
    e2eeTrust,
    providerUsage,
  };
}

// The RPC layer selects the storage scope and joins project-wide presence to the scoped roster.
describe('MobileChatRpcService track rosters', () => {
  it.each(['listAgents', 'listTeams'] as const)(
    'rejects an unknown track in %s',
    async (method) => {
      const { service } = build({
        storage: { getTrack: jest.fn().mockRejectedValue(new NotFoundError('Track', TRACK_ID)) },
      });
      await expect(
        service[method]({ projectId: PROJECT_ID, trackId: TRACK_ID }),
      ).rejects.toMatchObject({
        details: { code: 'TRACK_NOT_FOUND' },
      });
    },
  );

  it('marks only the track owner and joins the running session by agent ID', async () => {
    const copy = {
      trackId: TRACK_ID,
      isProjectOwner: false,
      profileId: null,
      providerConfigId: null,
    };
    const { service, storage } = build({
      storage: {
        getTrack: jest
          .fn()
          .mockResolvedValue({ id: TRACK_ID, projectId: PROJECT_ID, ownerAgentId: AGENT_A }),
        listAgents: jest.fn().mockResolvedValue({
          items: [
            agent({ ...copy, id: AGENT_A }),
            agent({ ...copy, id: AGENT_B, name: 'Reviewer', disabled: true }),
          ],
        }),
      },
      activeSessions: {
        listActiveSessions: jest
          .fn()
          .mockResolvedValue([
            activeSession({ agentId: 'main-coder', sessionId: 'main-session' }),
            activeSession({ agentId: AGENT_A }),
          ]),
      },
    });

    const result = await service.listAgents({
      projectId: PROJECT_ID,
      trackId: TRACK_ID,
      includeDisabled: true,
    });
    // The whole copied roster: the default page of 100 would drop a running owner.
    expect(storage.listAgents).toHaveBeenCalledWith(
      PROJECT_ID,
      { trackId: TRACK_ID },
      { excludeDisabled: false, limit: Number.MAX_SAFE_INTEGER },
    );
    expect(result).toStrictEqual([
      {
        id: AGENT_A,
        name: 'Coder',
        type: 'agent',
        trackId: TRACK_ID,
        isTrackOwner: true,
        online: true,
        sessionId: SESSION_A,
        activityState: 'busy',
      },
      {
        id: AGENT_B,
        name: 'Reviewer',
        type: 'agent',
        trackId: TRACK_ID,
        disabled: true,
        online: false,
      },
    ]);
  });
});

describe('MobileChatRpcService.listAgents', () => {
  it('returns agents enriched with provider, profile, and presence in one call', async () => {
    const { service, storage, activeSessions } = build({
      storage: {
        listAgents: jest.fn().mockResolvedValue({
          items: [
            agent({ id: AGENT_A, profileId: PROFILE_CODER, providerConfigId: CONFIG_CLAUDE }),
            agent({
              id: AGENT_B,
              name: 'Reviewer',
              profileId: PROFILE_REVIEWER,
              providerConfigId: CONFIG_CODEX,
            }),
          ],
          total: 2,
          limit: 100,
          offset: 0,
        }),
        listProfileProviderConfigsByIds: jest.fn().mockResolvedValue([
          { id: CONFIG_CLAUDE, providerId: PROVIDER_CLAUDE, name: 'c1' },
          { id: CONFIG_CODEX, providerId: PROVIDER_CODEX, name: 'c2' },
        ]),
        listProvidersByIds: jest.fn().mockResolvedValue([
          { id: PROVIDER_CLAUDE, name: 'claude' },
          { id: PROVIDER_CODEX, name: 'codex' },
        ]),
        getAgentProfile: jest
          .fn()
          .mockImplementation((id: string) =>
            Promise.resolve(
              id === PROFILE_CODER
                ? { id: PROFILE_CODER, name: 'Coder Profile' }
                : { id: PROFILE_REVIEWER, name: 'Reviewer Profile' },
            ),
          ),
      },
      activeSessions: {
        // only AGENT_A is online
        listActiveSessions: jest
          .fn()
          .mockResolvedValue([activeSession({ agentId: AGENT_A, activityState: 'busy' })]),
      },
    });

    const result = await service.listAgents({ projectId: PROJECT_ID });

    expect(result).toEqual([
      {
        id: AGENT_A,
        name: 'Coder',
        type: 'agent',
        profileName: 'Coder Profile',
        providerName: 'claude',
        providerConfigName: 'c1',
        online: true,
        sessionId: SESSION_A,
        activityState: 'busy',
      },
      {
        id: AGENT_B,
        name: 'Reviewer',
        type: 'agent',
        profileName: 'Reviewer Profile',
        providerName: 'codex',
        providerConfigName: 'c2',
        online: false,
      },
    ]);

    expect(storage.listAgents).toHaveBeenCalledWith(PROJECT_ID, 'main', { excludeDisabled: true });
    expect(activeSessions.listActiveSessions).toHaveBeenCalledWith(PROJECT_ID);
  });

  it('omits a disabled agent by default and returns it flagged with includeDisabled: true', async () => {
    const stored = [
      agent({
        id: AGENT_A,
        name: 'Owner',
        providerConfigId: null,
        profileId: null,
        disabled: false,
        isProjectOwner: true,
      }),
      agent({
        id: AGENT_B,
        name: 'Parked',
        providerConfigId: null,
        profileId: null,
        disabled: true,
      }),
    ];
    // Applies the storage filter, so the test fails if the handler drops the opt-in.
    const listAgents = jest.fn(
      (_projectId: string, _scope: unknown, options?: { excludeDisabled?: boolean }) => {
        const items = options?.excludeDisabled ? stored.filter((a) => !a.disabled) : stored;
        return Promise.resolve({ items, total: items.length, limit: 100, offset: 0 });
      },
    );
    const { service } = build({
      storage: { listAgents: listAgents as unknown as StorageService['listAgents'] },
    });

    const byDefault = await service.listAgents({ projectId: PROJECT_ID });
    expect(byDefault).toEqual([
      { id: AGENT_A, name: 'Owner', type: 'agent', online: false, isProjectOwner: true },
    ]);
    // An enabled agent's entry carries no `disabled` key.
    expect(byDefault[0]).not.toHaveProperty('disabled');

    const withDisabled = await service.listAgents({ projectId: PROJECT_ID, includeDisabled: true });
    expect(withDisabled).toEqual([
      { id: AGENT_A, name: 'Owner', type: 'agent', online: false, isProjectOwner: true },
      { id: AGENT_B, name: 'Parked', type: 'agent', online: false, disabled: true },
    ]);
    expect(withDisabled[1]).not.toHaveProperty('isProjectOwner');
  });

  it('reports a disabled agent with a still-running session row as offline with no session fields', async () => {
    const getLastKnownMessageCount = jest.fn().mockReturnValue(7);
    const { service } = build({
      storage: {
        listAgents: jest.fn().mockResolvedValue({
          items: [agent({ id: AGENT_A, providerConfigId: null, profileId: null, disabled: true })],
          total: 1,
          limit: 100,
          offset: 0,
        }),
      },
      activeSessions: {
        listActiveSessions: jest
          .fn()
          .mockResolvedValue([activeSession({ agentId: AGENT_A, activityState: 'busy' })]),
      },
      transcriptWatcher: { getLastKnownMessageCount },
    });

    const result = await service.listAgents({ projectId: PROJECT_ID, includeDisabled: true });

    expect(result).toEqual([
      { id: AGENT_A, name: 'Coder', type: 'agent', online: false, disabled: true },
    ]);
    expect(getLastKnownMessageCount).not.toHaveBeenCalled();
  });

  it('merges presence: offline agents report online:false with no session', async () => {
    const { service } = build({
      storage: {
        listAgents: jest.fn().mockResolvedValue({
          items: [agent({ id: AGENT_A, providerConfigId: null, profileId: null })],
          total: 1,
          limit: 100,
          offset: 0,
        }),
      },
      activeSessions: { listActiveSessions: jest.fn().mockResolvedValue([]) },
    });

    const result = await service.listAgents({ projectId: PROJECT_ID });

    expect(result).toEqual([{ id: AGENT_A, name: 'Coder', type: 'agent', online: false }]);
  });

  it('resolves providers without N+1 (one configs-by-ids + one providers-by-ids for the page)', async () => {
    const { service, storage } = build({
      storage: {
        listAgents: jest.fn().mockResolvedValue({
          items: [
            agent({ id: AGENT_A, providerConfigId: CONFIG_CLAUDE, profileId: PROFILE_CODER }),
            agent({ id: AGENT_B, providerConfigId: CONFIG_CLAUDE, profileId: PROFILE_CODER }),
          ],
          total: 2,
          limit: 100,
          offset: 0,
        }),
        listProfileProviderConfigsByIds: jest
          .fn()
          .mockResolvedValue([{ id: CONFIG_CLAUDE, providerId: PROVIDER_CLAUDE, name: 'c1' }]),
        listProvidersByIds: jest.fn().mockResolvedValue([{ id: PROVIDER_CLAUDE, name: 'claude' }]),
        getAgentProfile: jest.fn().mockResolvedValue({ id: PROFILE_CODER, name: 'Coder Profile' }),
      },
    });

    await service.listAgents({ projectId: PROJECT_ID });

    expect(storage.listProfileProviderConfigsByIds).toHaveBeenCalledTimes(1);
    // de-duplicated to the single distinct config id shared by both agents
    expect(storage.listProfileProviderConfigsByIds).toHaveBeenCalledWith([CONFIG_CLAUDE]);
    expect(storage.listProvidersByIds).toHaveBeenCalledTimes(1);
    expect(storage.listProvidersByIds).toHaveBeenCalledWith([PROVIDER_CLAUDE]);
    // one fetch per distinct profile (deduped), not per agent
    expect(storage.getAgentProfile).toHaveBeenCalledTimes(1);
  });

  it('skips provider/profile lookups entirely when there are no agents', async () => {
    const { service, storage } = build({
      storage: {
        listAgents: jest.fn().mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 }),
      },
    });

    const result = await service.listAgents({ projectId: PROJECT_ID });

    expect(result).toEqual([]);
    expect(storage.listProfileProviderConfigsByIds).not.toHaveBeenCalled();
    expect(storage.listProvidersByIds).not.toHaveBeenCalled();
    expect(storage.getAgentProfile).not.toHaveBeenCalled();
  });

  it('tolerates a missing profile without failing the whole call', async () => {
    const { service } = build({
      storage: {
        listAgents: jest.fn().mockResolvedValue({
          items: [agent({ id: AGENT_A, profileId: PROFILE_CODER, providerConfigId: null })],
          total: 1,
          limit: 100,
          offset: 0,
        }),
        getAgentProfile: jest.fn().mockRejectedValue(new Error('profile gone')),
      },
    });

    const result = await service.listAgents({ projectId: PROJECT_ID });

    expect(result).toEqual([{ id: AGENT_A, name: 'Coder', type: 'agent', online: false }]);
  });

  describe('latestMessageCount enrichment (watcher cache)', () => {
    const SESSION_B = '22222222-2222-4222-8222-222222222222';

    it('surfaces the watcher-cached message count for online agents, including a genuine 0', async () => {
      const { service } = build({
        storage: {
          listAgents: jest.fn().mockResolvedValue({
            items: [
              agent({ id: AGENT_A, name: 'Coder', providerConfigId: null, profileId: null }),
              agent({ id: AGENT_B, name: 'Reviewer', providerConfigId: null, profileId: null }),
            ],
            total: 2,
            limit: 100,
            offset: 0,
          }),
        },
        activeSessions: {
          listActiveSessions: jest
            .fn()
            .mockResolvedValue([
              activeSession({ agentId: AGENT_A, sessionId: SESSION_A }),
              activeSession({ agentId: AGENT_B, sessionId: SESSION_B }),
            ]),
        },
        transcriptWatcher: {
          // SESSION_A → 5 (a real count); SESSION_B → 0 (a genuine empty count,
          // must round-trip as 0, not be omitted like a missing entry).
          getLastKnownMessageCount: jest.fn((sessionId: string) =>
            sessionId === SESSION_A ? 5 : 0,
          ),
        },
      });

      const result = await service.listAgents({ projectId: PROJECT_ID });

      expect(result).toEqual([
        {
          id: AGENT_A,
          name: 'Coder',
          type: 'agent',
          online: true,
          sessionId: SESSION_A,
          activityState: 'busy',
          latestMessageCount: 5,
        },
        {
          id: AGENT_B,
          name: 'Reviewer',
          type: 'agent',
          online: true,
          sessionId: SESSION_B,
          activityState: 'busy',
          latestMessageCount: 0,
        },
      ]);
    });

    it('omits latestMessageCount when the watcher has no entry for the session (null)', async () => {
      const { service } = build({
        storage: {
          listAgents: jest.fn().mockResolvedValue({
            items: [agent({ id: AGENT_A, name: 'Coder', providerConfigId: null, profileId: null })],
            total: 1,
            limit: 100,
            offset: 0,
          }),
        },
        activeSessions: {
          listActiveSessions: jest
            .fn()
            .mockResolvedValue([activeSession({ agentId: AGENT_A, sessionId: SESSION_A })]),
        },
        transcriptWatcher: { getLastKnownMessageCount: jest.fn().mockReturnValue(null) },
      });

      const result = await service.listAgents({ projectId: PROJECT_ID });

      // Field is absent (deep-equal) — no badge for a session the watcher doesn't know.
      expect(result).toEqual([
        {
          id: AGENT_A,
          name: 'Coder',
          type: 'agent',
          online: true,
          sessionId: SESSION_A,
          activityState: 'busy',
        },
      ]);
    });

    it('omits latestMessageCount and still returns when the watcher lookup throws', async () => {
      const { service } = build({
        storage: {
          listAgents: jest.fn().mockResolvedValue({
            items: [agent({ id: AGENT_A, name: 'Coder', providerConfigId: null, profileId: null })],
            total: 1,
            limit: 100,
            offset: 0,
          }),
        },
        activeSessions: {
          listActiveSessions: jest
            .fn()
            .mockResolvedValue([activeSession({ agentId: AGENT_A, sessionId: SESSION_A })]),
        },
        transcriptWatcher: {
          getLastKnownMessageCount: jest.fn().mockImplementation(() => {
            throw new Error('watcher exploded');
          }),
        },
      });

      // Best-effort: a per-agent lookup error never fails listAgents; field omitted.
      const result = await service.listAgents({ projectId: PROJECT_ID });

      expect(result).toEqual([
        {
          id: AGENT_A,
          name: 'Coder',
          type: 'agent',
          online: true,
          sessionId: SESSION_A,
          activityState: 'busy',
        },
      ]);
    });

    it('never adds latestMessageCount for offline agents and never consults the watcher', async () => {
      const { service, transcriptWatcher } = build({
        storage: {
          listAgents: jest.fn().mockResolvedValue({
            items: [agent({ id: AGENT_A, name: 'Coder', providerConfigId: null, profileId: null })],
            total: 1,
            limit: 100,
            offset: 0,
          }),
        },
        // No active sessions → AGENT_A is offline (no sessionId).
        activeSessions: { listActiveSessions: jest.fn().mockResolvedValue([]) },
        transcriptWatcher: { getLastKnownMessageCount: jest.fn().mockReturnValue(42) },
      });

      const result = await service.listAgents({ projectId: PROJECT_ID });

      expect(result).toEqual([{ id: AGENT_A, name: 'Coder', type: 'agent', online: false }]);
      expect(transcriptWatcher.getLastKnownMessageCount).not.toHaveBeenCalled();
    });
  });

  // Layer: service unit. The flag is set in the listAgents mapping; the real in-memory
  // pending-question store (no I/O) proves the 30-minute case without the Nest graph.
  it('sets pendingQuestion only for an online agent with a question, however old it is', async () => {
    const SESSION_B = '22222222-2222-4222-8222-222222222222';
    const pending = new PendingAskUserQuestionService();
    pending.set({
      projectId: PROJECT_ID,
      agentId: AGENT_A,
      sessionId: SESSION_A,
      claudeSessionId: 'claude-a',
      toolUseId: 'tool-a',
      questions: [],
      now: Date.now() - PENDING_ASK_QUESTION_TTL_MS - 60_000,
    });
    const { service } = build({
      storage: {
        listAgents: jest.fn().mockResolvedValue({
          items: [
            agent({ id: AGENT_A, name: 'Coder', providerConfigId: null, profileId: null }),
            agent({ id: AGENT_B, name: 'Reviewer', providerConfigId: null, profileId: null }),
          ],
          total: 2,
          limit: 100,
          offset: 0,
        }),
      },
      activeSessions: {
        listActiveSessions: jest
          .fn()
          .mockResolvedValue([
            activeSession({ agentId: AGENT_A, sessionId: SESSION_A }),
            activeSession({ agentId: AGENT_B, sessionId: SESSION_B }),
          ]),
      },
      pendingAskUserQuestion: {
        hasPendingQuestion: (sessionId: string) => pending.hasPendingQuestion(sessionId),
      },
    });

    const result = await service.listAgents({ projectId: PROJECT_ID });

    expect(result[0]).toMatchObject({ id: AGENT_A, pendingQuestion: true });
    expect(result[1]).not.toHaveProperty('pendingQuestion');
  });
});

describe('MobileChatRpcService transcript RPCs', () => {
  const scopeOk = { sessionId: SESSION_A, agentId: AGENT_A, projectId: PROJECT_ID };

  describe('ownership enforcement (session → agent → project)', () => {
    it('throws NotFoundError when the session does not exist — before any read', async () => {
      const { service, sessionReader, activeSessions } = build({
        activeSessions: { getSessionProjectScope: jest.fn().mockResolvedValue(null) },
      });

      await expect(
        service.getTranscriptSummary({ sessionId: SESSION_A, projectId: PROJECT_ID }),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(activeSessions.getSessionProjectScope).toHaveBeenCalledWith(SESSION_A);
      expect(sessionReader.getTranscriptSummaryWithCursor).not.toHaveBeenCalled();
    });

    it('throws ForbiddenError with SESSION_PROJECT_MISMATCH for a cross-project session', async () => {
      const otherProject = '44444444-4444-4444-8444-444444444444';
      const { service, sessionReader } = build({
        activeSessions: {
          getSessionProjectScope: jest
            .fn()
            .mockResolvedValue({ ...scopeOk, projectId: otherProject }),
        },
      });

      const err = await service
        .getTranscriptChunks({ sessionId: SESSION_A, projectId: PROJECT_ID })
        .catch((e) => e);
      expect(err).toBeInstanceOf(ForbiddenError);
      expect((err as ForbiddenError).details).toMatchObject({
        code: 'SESSION_PROJECT_MISMATCH',
        sessionId: SESSION_A,
        projectId: PROJECT_ID,
      });
      expect(sessionReader.getUnifiedTranscriptChunks).not.toHaveBeenCalled();
    });

    // The RPCs and reader spies verify rejection happens before transcript access.
    it.each([
      ['getTranscriptSummary', 'getTranscriptSummaryWithCursor'],
      ['getTranscriptTail', 'getTranscriptTail'],
    ] as const)('rejects a cross-project session in %s', async (method, read) => {
      const { service, sessionReader } = build({
        activeSessions: {
          getSessionProjectScope: jest.fn().mockResolvedValue({ ...scopeOk, projectId: 'other' }),
        },
      });

      await expect(
        service[method]({ sessionId: SESSION_A, projectId: PROJECT_ID, since: 'abc' }),
      ).rejects.toMatchObject({
        details: { code: 'SESSION_PROJECT_MISMATCH', sessionId: SESSION_A, projectId: PROJECT_ID },
      });
      expect(sessionReader[read]).not.toHaveBeenCalled();
    });

    it('enforces ownership on the tail path too', async () => {
      const { service, sessionReader } = build({
        activeSessions: { getSessionProjectScope: jest.fn().mockResolvedValue(null) },
      });

      await expect(
        service.getTranscriptTail({ sessionId: SESSION_A, projectId: PROJECT_ID, since: 'abc' }),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(sessionReader.getTranscriptTail).not.toHaveBeenCalled();
    });
  });

  describe('getTranscriptChunks', () => {
    it("defaults direction to 'backward' (last N) when none is provided", async () => {
      const { service, sessionReader } = build({
        activeSessions: { getSessionProjectScope: jest.fn().mockResolvedValue(scopeOk) },
        sessionReader: {
          getUnifiedTranscriptChunks: jest
            .fn()
            .mockResolvedValue({ chunks: [], nextCursor: null, prevCursor: null, totalCount: 0 }),
        },
      });

      await service.getTranscriptChunks({ sessionId: SESSION_A, projectId: PROJECT_ID });

      expect(sessionReader.getUnifiedTranscriptChunks).toHaveBeenCalledWith(
        SESSION_A,
        undefined,
        undefined,
        'backward',
      );
    });

    it('projects AI chunks for the phone and leaves user chunks whole', async () => {
      const userChunk = {
        id: 'u1',
        type: 'user',
        messages: [{ id: 'mu', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      };
      const aiChunk = {
        id: 'a1',
        type: 'ai',
        messages: [
          { id: 'ma', role: 'assistant', content: [{ type: 'text', text: 'long reply' }] },
        ],
        semanticSteps: [{ id: 's1', type: 'output', content: { outputText: 'long reply' } }],
        turns: [],
      };
      const { service } = build({
        activeSessions: { getSessionProjectScope: jest.fn().mockResolvedValue(scopeOk) },
        sessionReader: {
          getUnifiedTranscriptChunks: jest.fn().mockResolvedValue({
            chunks: [userChunk, aiChunk],
            nextCursor: null,
            prevCursor: null,
            totalCount: 2,
          }),
        },
      });

      const page = (await service.getTranscriptChunks({
        sessionId: SESSION_A,
        projectId: PROJECT_ID,
      })) as {
        chunks: Array<{ messages: Array<{ content: unknown[] }>; semanticSteps?: unknown[] }>;
      };

      expect(page.chunks[0].messages[0].content).toHaveLength(1);
      expect(page.chunks[1].messages[0].content).toEqual([]);
      expect(page.chunks[1].semanticSteps).toEqual([
        { id: 's1', type: 'output', content: { outputText: 'long reply' } },
      ]);
    });
  });

  describe('getTranscriptTail', () => {
    it('delegates with the since cursor and propagates a null (expired) result', async () => {
      const { service, sessionReader } = build({
        activeSessions: { getSessionProjectScope: jest.fn().mockResolvedValue(scopeOk) },
        sessionReader: { getTranscriptTail: jest.fn().mockResolvedValue(null) },
      });

      const result = await service.getTranscriptTail({
        sessionId: SESSION_A,
        projectId: PROJECT_ID,
        since: 'CUR',
      });

      expect(result).toBeNull();
      expect(sessionReader.getTranscriptTail).toHaveBeenCalledWith(SESSION_A, 'CUR');
    });

    const deltaSpanning = (chunkCount: number) => ({
      kind: 'delta' as const,
      cursor: 'NEXT',
      replaceFromChunkId: 'chunk-0',
      replaceFromChunkIndex: 0,
      deltaChunks: Array.from({ length: chunkCount }, (_, index) => ({ id: `chunk-${index}` })),
      deltaMessages: [],
      totalChunkCount: chunkCount,
      totalMessageCount: chunkCount,
    });

    it('sends the delta without deltaMessages and with projected AI chunks', async () => {
      const aiChunk = {
        id: 'chunk-ai',
        type: 'ai',
        startTime: new Date(0),
        endTime: new Date(0),
        messages: [{ id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'body' }] }],
        metrics: {},
        semanticSteps: [
          {
            id: 's1',
            type: 'tool_result',
            content: { toolCallId: 't1', toolResultContent: 'big', isError: false },
          },
        ],
        turns: [],
      };
      const tail = (await tailFor({
        ...deltaSpanning(1),
        deltaChunks: [aiChunk],
        deltaMessages: [{ id: 'm1' }],
      })) as unknown as { deltaChunks: Array<typeof aiChunk>; deltaMessages: unknown[] };
      expect(tail.deltaMessages).toEqual([]);
      expect(tail.deltaChunks[0].messages[0].content).toEqual([]);
      expect(tail.deltaChunks[0].semanticSteps[0].content).toEqual({
        toolCallId: 't1',
        isError: false,
      });
    });

    async function tailFor(answer: unknown) {
      const { service } = build({
        activeSessions: { getSessionProjectScope: jest.fn().mockResolvedValue(scopeOk) },
        sessionReader: { getTranscriptTail: jest.fn().mockResolvedValue(answer) },
      });
      return service.getTranscriptTail({
        sessionId: SESSION_A,
        projectId: PROJECT_ID,
        since: 'CUR',
      });
    }

    it('answers a delta wider than one phone page with the expired-cursor null', async () => {
      await expect(tailFor(deltaSpanning(MOBILE_TAIL_MAX_DELTA_CHUNKS + 1))).resolves.toBeNull();
    });

    it('passes a one-page delta and a full refetch through unchanged', async () => {
      const page = deltaSpanning(MOBILE_TAIL_MAX_DELTA_CHUNKS);
      await expect(tailFor(page)).resolves.toEqual(page);
      const refetch = { kind: 'full-refetch-required', sourceChangeKind: 'file-replacement' };
      await expect(tailFor(refetch)).resolves.toBe(refetch);
    });
  });
});

describe('MobileChatRpcService custom prompt RPCs', () => {
  const PROMPT_A = '14141414-1414-4414-8414-141414141414';
  const PROMPT_B = '15151515-1515-4515-8515-151515151515';
  const OTHER_PROJECT_ID = '16161616-1616-4616-8616-161616161616';
  const scopeOk = { sessionId: SESSION_A, agentId: AGENT_A, projectId: PROJECT_ID };
  const promptSummary = (id: string, tags: string[], projectId: string | null = PROJECT_ID) => ({
    id,
    projectId,
    title: 'Duplicate title',
    contentPreview: 'must not be returned',
    version: 1,
    tags,
    createdAt: '2026-07-28T00:00:00.000Z',
    updatedAt: '2026-07-28T00:00:00.000Z',
  });

  it('lists only authorized Custom ids/titles in one bounded storage read', async () => {
    const { service, storage } = build({
      activeSessions: { getSessionProjectScope: jest.fn().mockResolvedValue(scopeOk) },
      storage: {
        listPrompts: jest.fn().mockResolvedValue({
          items: [
            promptSummary(PROMPT_A, ['type:custom']),
            promptSummary(PROMPT_B, ['TYPE:EXPERIMENTAL']),
            promptSummary('17171717-1717-4717-8717-171717171717', ['type:system']),
            promptSummary('18181818-1818-4818-8818-181818181818', []),
            promptSummary(
              '19191919-1919-4919-8919-191919191919',
              ['type:custom'],
              OTHER_PROJECT_ID,
            ),
          ],
          total: 5,
          limit: 10000,
          offset: 0,
        }),
      },
    });

    await expect(
      service.listCustomPrompts({ sessionId: SESSION_A, projectId: PROJECT_ID }),
    ).resolves.toEqual([
      { id: PROMPT_A, title: 'Duplicate title' },
      { id: PROMPT_B, title: 'Duplicate title' },
    ]);
    expect(storage.listPrompts).toHaveBeenCalledTimes(1);
    expect(storage.listPrompts).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      limit: 10000,
      offset: 0,
    });
  });

  it('fails with a typed domain error instead of returning a truncated list', async () => {
    const { service } = build({
      activeSessions: { getSessionProjectScope: jest.fn().mockResolvedValue(scopeOk) },
      storage: {
        listPrompts: jest.fn().mockResolvedValue({
          items: [promptSummary(PROMPT_A, ['type:custom'])],
          total: 2,
          limit: 10000,
          offset: 0,
        }),
      },
    });

    const err = await service
      .listCustomPrompts({ sessionId: SESSION_A, projectId: PROJECT_ID })
      .catch((error) => error);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('CUSTOM_PROMPT_LIST_TRUNCATED');
    expect((err as AppError).details).toEqual({
      total: 2,
      returned: 1,
    });
  });

  it('checks session/project ownership before listing prompts', async () => {
    const { service, storage } = build({
      activeSessions: {
        getSessionProjectScope: jest.fn().mockResolvedValue({
          ...scopeOk,
          projectId: OTHER_PROJECT_ID,
        }),
      },
      storage: { listPrompts: jest.fn() },
    });

    const err = await service
      .listCustomPrompts({ sessionId: SESSION_A, projectId: PROJECT_ID })
      .catch((error) => error);
    expect(err).toBeInstanceOf(ForbiddenError);
    expect((err as ForbiddenError).details).toMatchObject({
      code: 'SESSION_PROJECT_MISMATCH',
      sessionId: SESSION_A,
      projectId: PROJECT_ID,
    });
    expect(storage.listPrompts).not.toHaveBeenCalled();
  });

  // The RPC and storage spy verify the prompt is never read for a foreign session.
  it('checks session/project ownership before fetching a prompt', async () => {
    const { service, storage } = build({
      activeSessions: {
        getSessionProjectScope: jest.fn().mockResolvedValue({
          ...scopeOk,
          projectId: OTHER_PROJECT_ID,
        }),
      },
      storage: { getPrompt: jest.fn() },
    });

    await expect(
      service.getCustomPrompt({ sessionId: SESSION_A, projectId: PROJECT_ID, promptId: PROMPT_A }),
    ).rejects.toMatchObject({
      details: { code: 'SESSION_PROJECT_MISMATCH', sessionId: SESSION_A, projectId: PROJECT_ID },
    });
    expect(storage.getPrompt).not.toHaveBeenCalled();
  });

  it('returns full content only after project and Custom type revalidation', async () => {
    const { service, storage } = build({
      activeSessions: { getSessionProjectScope: jest.fn().mockResolvedValue(scopeOk) },
      storage: {
        getPrompt: jest.fn().mockResolvedValue({
          ...promptSummary(PROMPT_A, ['type:custom']),
          content: 'full prompt body',
        }),
      },
    });

    await expect(
      service.getCustomPrompt({
        sessionId: SESSION_A,
        projectId: PROJECT_ID,
        promptId: PROMPT_A,
      }),
    ).resolves.toEqual({
      id: PROMPT_A,
      title: 'Duplicate title',
      content: 'full prompt body',
    });
    expect(storage.getPrompt).toHaveBeenCalledWith(PROMPT_A);
  });

  it.each([
    ['cross-project', ['type:custom'], OTHER_PROJECT_ID],
    ['System', ['type:system'], PROJECT_ID],
    ['untyped', [], PROJECT_ID],
  ])('does not expose %s prompt content', async (_case, tags, promptProjectId) => {
    const { service } = build({
      activeSessions: { getSessionProjectScope: jest.fn().mockResolvedValue(scopeOk) },
      storage: {
        getPrompt: jest.fn().mockResolvedValue({
          ...promptSummary(PROMPT_A, tags, promptProjectId),
          content: 'secret prompt body',
        }),
      },
    });

    await expect(
      service.getCustomPrompt({
        sessionId: SESSION_A,
        projectId: PROJECT_ID,
        promptId: PROMPT_A,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('MobileChatRpcService.sendMessage', () => {
  const runningSession = {
    sessionId: SESSION_A,
    agentId: AGENT_A,
    projectId: PROJECT_ID,
    status: 'running',
    tmuxSessionId: 'tmux-1',
    startedAt: '2026-06-02T00:00:00.000Z',
    lastActivityAt: null,
    activityState: null,
    name: null,
  };

  function buildSend(over: {
    agent?: Record<string, unknown> | null;
    active?: unknown;
    deliver?: unknown;
    messageLogRead?: Partial<SessionsMessageLogReadFacade>;
    /** Entries returned by pendingAskUserQuestion.getBySession (default: none). */
    pending?: unknown[];
    effectiveSenderName?: string;
  }) {
    return build({
      storage: {
        getAgent: jest
          .fn()
          .mockResolvedValue(over.agent ?? { id: AGENT_A, projectId: PROJECT_ID, name: 'Coder' }),
      },
      activeSessions: {
        getActiveSession: jest
          .fn()
          .mockResolvedValue(over.active === undefined ? runningSession : over.active),
      },
      agentMessageDelivery: {
        deliver: jest
          .fn()
          .mockResolvedValue(
            over.deliver ?? { status: 'queued', results: [{ agentId: AGENT_A, status: 'queued' }] },
          ),
      },
      messageLogRead: over.messageLogRead,
      ...(over.pending !== undefined
        ? { pendingAskUserQuestion: { getBySession: jest.fn().mockReturnValue(over.pending) } }
        : {}),
      ...(over.effectiveSenderName !== undefined
        ? {
            e2eeTrust: {
              resolveEffectiveDeviceName: jest.fn().mockReturnValue(over.effectiveSenderName),
            },
          }
        : {}),
    });
  }

  it('delivers thread-free (mcp.direct) by agent UUID and returns queued', async () => {
    const { service, agentMessageDelivery, e2eeTrust } = buildSend({});

    const result = await service.sendMessage({
      agentId: AGENT_A,
      projectId: PROJECT_ID,
      text: 'hello agent',
    });

    expect(result).toEqual({ status: 'queued' });
    expect(agentMessageDelivery.deliver).toHaveBeenCalledTimes(1);
    const [recipients, message, policy] = (agentMessageDelivery.deliver as jest.Mock).mock.calls[0];
    // recipient is the agent UUID (not the name) — passthrough resolver keys on agent_id
    expect(recipients).toEqual([AGENT_A]);
    // thread-free: mcp.direct with NO threadId, senderType user
    expect(message).toMatchObject({
      kind: 'mcp.direct',
      body: 'hello agent',
      source: 'mobile',
      projectId: PROJECT_ID,
      senderName: 'Mobile User',
      senderType: 'user',
      // plain framing: the human user's turn is delivered as raw text with NO
      // agent-oriented banner (regression guard that mobile stays thread-free + plain)
      framing: 'plain',
    });
    expect(message.threadId).toBeUndefined();
    expect(message.framing).toBe('plain');
    expect(e2eeTrust.resolveEffectiveDeviceName).not.toHaveBeenCalled();
    // deliver-only: immediate + requireActiveSession (no auto-launch)
    expect(policy).toEqual({ immediate: true, requireActiveSession: true });
  });

  it('uses the decrypt-authenticated device name and sender-footer framing when resolved', async () => {
    const { service, agentMessageDelivery, e2eeTrust } = buildSend({
      effectiveSenderName: 'Desk Phone',
    });

    await service.sendMessage(
      {
        agentId: AGENT_A,
        projectId: PROJECT_ID,
        text: 'from phone',
        senderName: 'Spoofed Name',
        deviceName: 'Spoofed Device',
        __senderKid: 'spoofed-kid',
      },
      { senderKid: 'authenticated-kid' },
    );

    expect(e2eeTrust.resolveEffectiveDeviceName).toHaveBeenCalledWith('authenticated-kid');
    const [, message] = (agentMessageDelivery.deliver as jest.Mock).mock.calls[0];
    expect(message).toMatchObject({ senderName: 'Desk Phone', framing: 'sender-footer' });
  });

  it('keeps unresolved authenticated kids unattributed under plain framing', async () => {
    const { service, agentMessageDelivery, e2eeTrust } = buildSend({});

    await service.sendMessage(
      { agentId: AGENT_A, projectId: PROJECT_ID, text: 'from unknown phone' },
      { senderKid: 'unknown-kid' },
    );

    expect(e2eeTrust.resolveEffectiveDeviceName).toHaveBeenCalledWith('unknown-kid');
    const [, message] = (agentMessageDelivery.deliver as jest.Mock).mock.calls[0];
    expect(message).toMatchObject({ senderName: 'Mobile User', framing: 'plain' });
  });

  it('maps a delivered outcome to status:delivered', async () => {
    const { service } = buildSend({
      deliver: { status: 'delivered', results: [{ agentId: AGENT_A, status: 'delivered' }] },
    });

    const result = await service.sendMessage({
      agentId: AGENT_A,
      projectId: PROJECT_ID,
      text: 'hi',
    });

    expect(result).toEqual({ status: 'delivered' });
  });

  it('hard-errors SESSION_NOT_RUNNING and never delivers when no active session', async () => {
    const { service, agentMessageDelivery } = buildSend({ active: null });

    const err = await service
      .sendMessage({ agentId: AGENT_A, projectId: PROJECT_ID, text: 'hi' })
      .catch((e) => e);

    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('SESSION_NOT_RUNNING');
    expect((err as AppError).statusCode).toBe(409);
    expect(agentMessageDelivery.deliver).not.toHaveBeenCalled();
  });

  it('surfaces SESSION_NOT_RUNNING when the deliver race fails (requireActiveSession guard)', async () => {
    const { service } = buildSend({
      deliver: {
        status: 'failed',
        results: [{ agentId: AGENT_A, status: 'failed', error: 'SESSION_NOT_RUNNING' }],
      },
    });

    const err = await service
      .sendMessage({ agentId: AGENT_A, projectId: PROJECT_ID, text: 'hi' })
      .catch((e) => e);

    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('SESSION_NOT_RUNNING');
  });

  it('rejects a cross-project agent with ForbiddenError before any delivery', async () => {
    const { service, agentMessageDelivery, activeSessions } = buildSend({
      agent: { id: AGENT_A, projectId: '44444444-4444-4444-8444-444444444444', name: 'Coder' },
    });

    const err = await service
      .sendMessage({ agentId: AGENT_A, projectId: PROJECT_ID, text: 'hi' })
      .catch((e) => e);

    expect(err).toBeInstanceOf(ForbiddenError);
    expect((err as ForbiddenError).details).toMatchObject({ code: 'AGENT_PROJECT_MISMATCH' });
    expect(activeSessions.getActiveSession).not.toHaveBeenCalled();
    expect(agentMessageDelivery.deliver).not.toHaveBeenCalled();
  });

  const pendingEntry = {
    projectId: PROJECT_ID,
    agentId: AGENT_A,
    sessionId: SESSION_A,
    claudeSessionId: 'cc-1',
    toolUseId: 'tu-1',
    questions: [],
    createdAt: 0,
    expiresAt: 0,
    status: 'pending' as const,
  };

  describe('picker dismissal (preKeys)', () => {
    it('sends ESC before the answer paste when a question is pending for the session', async () => {
      const { service, agentMessageDelivery } = buildSend({ pending: [pendingEntry] });

      await service.sendMessage({ agentId: AGENT_A, projectId: PROJECT_ID, text: 'Red' });

      const [, , policy] = (agentMessageDelivery.deliver as jest.Mock).mock.calls[0];
      expect(policy).toMatchObject({
        immediate: true,
        requireActiveSession: true,
        preKeys: ['Escape'],
      });
      expect(policy.preDelayMs).toBeGreaterThan(0);
    });

    it('does NOT send preKeys when no question is pending (plain chat)', async () => {
      const { service, agentMessageDelivery } = buildSend({ pending: [] });

      await service.sendMessage({ agentId: AGENT_A, projectId: PROJECT_ID, text: 'just chatting' });

      const [, , policy] = (agentMessageDelivery.deliver as jest.Mock).mock.calls[0];
      expect(policy.preKeys).toBeUndefined();
      expect(policy).toEqual({ immediate: true, requireActiveSession: true });
    });
  });

  describe('clear-on-send (pending AskUserQuestion)', () => {
    it('clears the observed tool-use ID after a successful delivery', async () => {
      const { service, pendingAskUserQuestion } = buildSend({
        pending: [pendingEntry],
        deliver: { status: 'delivered', results: [{ agentId: AGENT_A, status: 'delivered' }] },
      });

      await service.sendMessage({ agentId: AGENT_A, projectId: PROJECT_ID, text: 'answer' });

      expect(pendingAskUserQuestion.clearByToolUseId).toHaveBeenCalledWith(
        SESSION_A,
        pendingEntry.toolUseId,
      );
    });

    it('does NOT clear when delivery failed (SESSION_NOT_RUNNING race)', async () => {
      const { service, pendingAskUserQuestion } = buildSend({
        pending: [pendingEntry],
        deliver: {
          status: 'failed',
          results: [{ agentId: AGENT_A, status: 'failed', error: 'SESSION_NOT_RUNNING' }],
        },
      });

      await expect(
        service.sendMessage({ agentId: AGENT_A, projectId: PROJECT_ID, text: 'answer' }),
      ).rejects.toBeInstanceOf(AppError);
      expect(pendingAskUserQuestion.clearByToolUseId).not.toHaveBeenCalled();
    });
  });

  describe('clientMessageId / messageId threading', () => {
    const CLIENT_MSG_ID = '10101010-1010-4010-8010-101010101010';
    const LOG_ENTRY_ID = '20202020-2020-4020-8020-202020202020';

    it('threads clientMessageId into the delivery message and echoes messageId + clientMessageId', async () => {
      const { service, agentMessageDelivery } = buildSend({
        deliver: {
          status: 'delivered',
          results: [{ agentId: AGENT_A, status: 'delivered', messageId: LOG_ENTRY_ID }],
        },
      });

      const result = await service.sendMessage({
        agentId: AGENT_A,
        projectId: PROJECT_ID,
        text: 'idempotent hi',
        clientMessageId: CLIENT_MSG_ID,
      });

      expect(result).toEqual({
        status: 'delivered',
        messageId: LOG_ENTRY_ID,
        clientMessageId: CLIENT_MSG_ID,
      });
      const [, message] = (agentMessageDelivery.deliver as jest.Mock).mock.calls[0];
      expect(message.clientMessageId).toBe(CLIENT_MSG_ID);
    });

    it('replays the mobile send receipt after the active session stops', async () => {
      const log = new MessageLogService();
      const logRead = new SessionsMessageLogReadFacade(log);
      const { service, activeSessions, agentMessageDelivery } = buildSend({
        messageLogRead: { findSendReceipt: logRead.findSendReceipt.bind(logRead) },
      });
      jest.mocked(agentMessageDelivery.deliver).mockImplementationOnce(async (_agents, message) => {
        log.addEntry({
          id: LOG_ENTRY_ID,
          agentId: AGENT_A,
          agentName: 'Coder',
          projectId: message.projectId,
          text: message.body,
          source: message.source,
          clientMessageId: message.clientMessageId,
          status: 'delivered',
          timestamp: Date.now(),
          immediate: true,
        });
        return {
          status: 'delivered',
          results: [{ agentId: AGENT_A, status: 'delivered', messageId: LOG_ENTRY_ID }],
        };
      });
      const params = {
        agentId: AGENT_A,
        projectId: PROJECT_ID,
        text: 'idempotent hi',
        clientMessageId: CLIENT_MSG_ID,
      };

      const first = await service.sendMessage(params);
      expect(first).toEqual({
        status: 'delivered',
        messageId: LOG_ENTRY_ID,
        clientMessageId: CLIENT_MSG_ID,
      });
      jest.mocked(activeSessions.getActiveSession).mockResolvedValue(null);

      await expect(service.sendMessage(params)).resolves.toEqual(first);
      expect(activeSessions.getActiveSession).toHaveBeenCalledTimes(1);
      expect(agentMessageDelivery.deliver).toHaveBeenCalledTimes(1);
    });

    it('omits messageId/clientMessageId when the caller sends neither (desktop-compatible shape)', async () => {
      const { service, agentMessageDelivery } = buildSend({});

      const result = await service.sendMessage({
        agentId: AGENT_A,
        projectId: PROJECT_ID,
        text: 'legacy send',
      });

      expect(result).toEqual({ status: 'queued' });
      const [, message] = (agentMessageDelivery.deliver as jest.Mock).mock.calls[0];
      expect(message.clientMessageId).toBeUndefined();
    });
  });
});

describe('MobileChatRpcService.getPendingMessages', () => {
  const CLIENT_MSG_ID = '10101010-1010-4010-8010-101010101010';

  it('rejects a cross-project agent with AGENT_PROJECT_MISMATCH before reading the log', async () => {
    const { service, messageLogRead } = build({
      storage: {
        getAgent: jest
          .fn()
          .mockResolvedValue(agent({ projectId: '44444444-4444-4444-8444-444444444444' })),
      },
    });

    const err = await service
      .getPendingMessages({
        agentId: AGENT_A,
        projectId: PROJECT_ID,
        clientMessageIds: [CLIENT_MSG_ID],
      })
      .catch((e) => e);

    expect(err).toBeInstanceOf(ForbiddenError);
    expect((err as ForbiddenError).details).toMatchObject({ code: 'AGENT_PROJECT_MISMATCH' });
    expect(messageLogRead.queryPendingMobile).not.toHaveBeenCalled();
  });
});

describe('MobileChatRpcService.listPendingAskQuestions', () => {
  const scopeOk = { sessionId: SESSION_A, agentId: AGENT_A, projectId: PROJECT_ID };

  it('returns the session pending entries serialized to the wire item shape', async () => {
    const createdAt = 1_700_000_000_000;
    const expiresAt = createdAt + 30 * 60 * 1000;
    const { service, pendingAskUserQuestion } = build({
      activeSessions: { getSessionProjectScope: jest.fn().mockResolvedValue(scopeOk) },
      pendingAskUserQuestion: {
        getBySession: jest.fn().mockReturnValue([
          {
            projectId: PROJECT_ID,
            agentId: AGENT_A,
            sessionId: SESSION_A,
            claudeSessionId: 'claude-1',
            toolUseId: 'toolu_1',
            questions: [
              {
                question: 'Pick one',
                header: 'Choice',
                multiSelect: false,
                options: [{ label: 'A', description: 'first' }],
              },
            ],
            createdAt,
            expiresAt,
            status: 'pending',
          },
        ]),
      },
    });

    const result = await service.listPendingAskQuestions({
      sessionId: SESSION_A,
      projectId: PROJECT_ID,
    });

    expect(pendingAskUserQuestion.getBySession).toHaveBeenCalledWith(SESSION_A);
    // Wire shape: only toolUseId + normalized questions + timestamps. The internal
    // claudeSessionId / status / projectId / sessionId must NOT leak.
    expect(result).toEqual([
      {
        toolUseId: 'toolu_1',
        questions: [
          {
            question: 'Pick one',
            header: 'Choice',
            multiSelect: false,
            options: [{ label: 'A', description: 'first' }],
          },
        ],
        createdAt,
        expiresAt,
      },
    ]);
  });

  it('throws ForbiddenError (SESSION_PROJECT_MISMATCH) for a cross-project session before consulting the store', async () => {
    const otherProject = '44444444-4444-4444-8444-444444444444';
    const { service, pendingAskUserQuestion } = build({
      activeSessions: {
        getSessionProjectScope: jest
          .fn()
          .mockResolvedValue({ ...scopeOk, projectId: otherProject }),
      },
    });

    const err = await service
      .listPendingAskQuestions({ sessionId: SESSION_A, projectId: PROJECT_ID })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenError);
    expect((err as ForbiddenError).details).toMatchObject({
      code: 'SESSION_PROJECT_MISMATCH',
      sessionId: SESSION_A,
      projectId: PROJECT_ID,
    });
    expect(pendingAskUserQuestion.getBySession).not.toHaveBeenCalled();
  });

  it('throws NotFoundError for an unknown session before consulting the store', async () => {
    const { service, pendingAskUserQuestion } = build({
      activeSessions: { getSessionProjectScope: jest.fn().mockResolvedValue(null) },
    });

    await expect(
      service.listPendingAskQuestions({ sessionId: SESSION_A, projectId: PROJECT_ID }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(pendingAskUserQuestion.getBySession).not.toHaveBeenCalled();
  });
});

describe('MobileChatRpcService lifecycle RPCs', () => {
  // Let fire-and-forget runOperation .then/.catch settle before asserting tracker state.
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const agentInProject = { id: AGENT_A, projectId: PROJECT_ID, name: 'Coder' };
  const scopeOk = { sessionId: SESSION_A, agentId: AGENT_A, projectId: PROJECT_ID };

  describe('launchAgent', () => {
    it('returns launching immediately and the tracker reaches succeeded with the new session', async () => {
      const { service, operationTracker, sessionLifecycle } = build({
        storage: { getAgent: jest.fn().mockResolvedValue(agentInProject) },
        activeSessions: { getActiveSession: jest.fn().mockResolvedValue(null) },
        sessionLifecycle: { launch: jest.fn().mockResolvedValue({ id: 'new-session-id' }) },
      });

      const result = await service.launchAgent({ agentId: AGENT_A, projectId: PROJECT_ID });

      expect(result.status).toBe('launching');
      expect(result.operationId).toBeTruthy();
      // returns BEFORE the pipeline finishes (not awaited)
      expect(sessionLifecycle.launch).toHaveBeenCalledWith(AGENT_A, PROJECT_ID);

      await flush();
      const op = operationTracker.get(result.operationId);
      expect(op).toMatchObject({
        type: 'launch',
        status: 'succeeded',
        sessionId: 'new-session-id',
        agentId: AGENT_A,
      });
    });

    it('records failure with the domain error code when the launch pipeline rejects', async () => {
      const { service, operationTracker } = build({
        storage: { getAgent: jest.fn().mockResolvedValue(agentInProject) },
        activeSessions: { getActiveSession: jest.fn().mockResolvedValue(null) },
        sessionLifecycle: {
          launch: jest
            .fn()
            .mockRejectedValue(new ConflictError('boom', { code: 'INVALID_SESSION_STATE' })),
        },
      });

      const { operationId } = await service.launchAgent({
        agentId: AGENT_A,
        projectId: PROJECT_ID,
      });
      await flush();

      expect(operationTracker.get(operationId)).toMatchObject({
        status: 'failed',
        errorCode: 'INVALID_SESSION_STATE',
      });
    });

    it('rejects (ConflictError SESSION_ALREADY_RUNNING) without creating an op when already running', async () => {
      const { service, sessionLifecycle } = build({
        storage: { getAgent: jest.fn().mockResolvedValue(agentInProject) },
        activeSessions: {
          getActiveSession: jest.fn().mockResolvedValue({ sessionId: SESSION_A }),
        },
      });

      const err = await service
        .launchAgent({ agentId: AGENT_A, projectId: PROJECT_ID })
        .catch((e) => e);

      expect(err).toBeInstanceOf(ConflictError);
      expect((err as ConflictError).details).toMatchObject({ code: 'SESSION_ALREADY_RUNNING' });
      expect(sessionLifecycle.launch).not.toHaveBeenCalled();
    });

    it('rejects a cross-project agent before launching', async () => {
      const { service, sessionLifecycle } = build({
        storage: {
          getAgent: jest.fn().mockResolvedValue({ id: AGENT_A, projectId: 'other', name: 'Coder' }),
        },
      });

      const err = await service
        .launchAgent({ agentId: AGENT_A, projectId: PROJECT_ID })
        .catch((e) => e);

      expect(err).toBeInstanceOf(ForbiddenError);
      expect((err as ForbiddenError).details).toMatchObject({ code: 'AGENT_PROJECT_MISMATCH' });
      expect(sessionLifecycle.launch).not.toHaveBeenCalled();
    });
  });

  describe('restartAgent', () => {
    it('returns restarting and the tracker reaches succeeded', async () => {
      const { service, operationTracker, sessionLifecycle } = build({
        storage: { getAgent: jest.fn().mockResolvedValue(agentInProject) },
        sessionLifecycle: { restart: jest.fn().mockResolvedValue({ id: 'restarted-session' }) },
      });

      const result = await service.restartAgent({ agentId: AGENT_A, projectId: PROJECT_ID });
      expect(result.status).toBe('restarting');
      expect(sessionLifecycle.restart).toHaveBeenCalledWith(AGENT_A, PROJECT_ID);

      await flush();
      expect(operationTracker.get(result.operationId)).toMatchObject({
        type: 'restart',
        status: 'succeeded',
        sessionId: 'restarted-session',
      });
    });
  });

  describe('restoreSession', () => {
    const SWITCH_CONFIG_ID = 'c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0c0';

    it('treats an already-running agent as success without invoking restore (STATUS_RUNNING)', async () => {
      const { service, operationTracker, sessionLifecycle } = build({
        activeSessions: {
          getSessionProjectScope: jest.fn().mockResolvedValue(scopeOk),
          getActiveSession: jest.fn().mockResolvedValue({ sessionId: 'running-session' }),
        },
        sessionLifecycle: { restore: jest.fn() },
      });

      const result = await service.restoreSession({ sessionId: SESSION_A, projectId: PROJECT_ID });
      expect(result.status).toBe('restoring');

      await flush();
      expect(sessionLifecycle.restore).not.toHaveBeenCalled();
      expect(operationTracker.get(result.operationId)).toMatchObject({
        type: 'restore',
        status: 'succeeded',
        sessionId: 'running-session',
      });
    });

    it('passes the switch config to the owner restore', async () => {
      const { service, sessionLifecycle } = build({
        activeSessions: {
          getSessionProjectScope: jest.fn().mockResolvedValue(scopeOk),
          getActiveSession: jest.fn().mockResolvedValue(null),
        },
        sessionLifecycle: { restore: jest.fn().mockResolvedValue({ id: SESSION_A }) },
      });

      await service.restoreSession({
        sessionId: SESSION_A,
        projectId: PROJECT_ID,
        switchToProviderConfigId: SWITCH_CONFIG_ID,
      });
      await flush();

      expect(sessionLifecycle.restore).toHaveBeenCalledWith(SESSION_A, PROJECT_ID, {
        switchToProviderConfigId: SWITCH_CONFIG_ID,
      });
    });

    // The RPC unit test covers the already-active path that bypasses a full restore.
    it('records the save point conflict even when the agent is already running', async () => {
      const { service, operationTracker } = build({
        activeSessions: {
          getSessionProjectScope: jest.fn().mockResolvedValue(scopeOk),
          getActiveSession: jest.fn().mockResolvedValue({ sessionId: 'running-session' }),
        },
        sessionLifecycle: {
          assertRestorableKind: () => {
            throw new ConflictError('Save points cannot be restored', {
              code: 'SAVE_POINT_NOT_RESTORABLE',
            });
          },
        },
      });

      const { operationId } = await service.restoreSession({
        sessionId: SESSION_A,
        projectId: PROJECT_ID,
      });
      await flush();
      expect(operationTracker.get(operationId)).toMatchObject({
        status: 'failed',
        errorCode: 'SAVE_POINT_NOT_RESTORABLE',
      });
    });

    it('maps a restore ConflictError code (PROVIDER_MISMATCH) onto the operation', async () => {
      const { service, operationTracker } = build({
        activeSessions: {
          getSessionProjectScope: jest.fn().mockResolvedValue(scopeOk),
          getActiveSession: jest.fn().mockResolvedValue(null),
        },
        sessionLifecycle: {
          restore: jest
            .fn()
            .mockRejectedValue(new ConflictError('mismatch', { code: 'PROVIDER_MISMATCH' })),
        },
      });

      const { operationId } = await service.restoreSession({
        sessionId: SESSION_A,
        projectId: PROJECT_ID,
      });
      await flush();

      expect(operationTracker.get(operationId)).toMatchObject({
        status: 'failed',
        errorCode: 'PROVIDER_MISMATCH',
      });
    });

    describe('with targetAgentId', () => {
      const ownerLive = 'a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0';
      const targetLive = 'b0b0b0b0-b0b0-4b0b-8b0b-b0b0b0b0b0b0';
      const buildTarget = (
        targetActive: string,
        overrides: { restore?: jest.Mock; targetProjectId?: string } = {},
      ) =>
        build({
          storage: {
            getAgent: jest.fn().mockResolvedValue({
              id: AGENT_B,
              projectId: overrides.targetProjectId ?? PROJECT_ID,
              name: 'Clone',
            }),
          },
          activeSessions: {
            getSessionProjectScope: jest.fn().mockResolvedValue(scopeOk),
            getActiveSession: jest.fn().mockImplementation(async (agentId: string) => ({
              sessionId: agentId === AGENT_A ? ownerLive : targetActive,
            })),
          },
          sessionLifecycle: {
            restore: overrides.restore ?? jest.fn().mockResolvedValue({ id: SESSION_A }),
          },
        });
      const restoreInto = (service: MobileChatRpcService) =>
        service.restoreSession({
          sessionId: SESSION_A,
          projectId: PROJECT_ID,
          targetAgentId: AGENT_B,
        });

      it('tracks the operation under the target and restores past other live sessions', async () => {
        const { service, operationTracker, sessionLifecycle } = buildTarget(targetLive);

        const { operationId } = await restoreInto(service);
        await flush();

        expect(sessionLifecycle.restore).toHaveBeenCalledWith(SESSION_A, PROJECT_ID, {
          targetAgentId: AGENT_B,
        });
        expect(operationTracker.get(operationId)).toMatchObject({
          agentId: AGENT_B,
          status: 'succeeded',
          sessionId: SESSION_A,
        });
        await expect(
          service.getAgentStatus({ agentId: AGENT_B, projectId: PROJECT_ID }),
        ).resolves.toMatchObject({ operationId });
      });

      it('passes the switch config to the restore', async () => {
        const { service, sessionLifecycle } = buildTarget(targetLive);

        await service.restoreSession({
          sessionId: SESSION_A,
          projectId: PROJECT_ID,
          targetAgentId: AGENT_B,
          switchToProviderConfigId: SWITCH_CONFIG_ID,
        });
        await flush();

        expect(sessionLifecycle.restore).toHaveBeenCalledWith(SESSION_A, PROJECT_ID, {
          targetAgentId: AGENT_B,
          switchToProviderConfigId: SWITCH_CONFIG_ID,
        });
      });

      it('succeeds without a restore only when the target already runs the requested session', async () => {
        const { service, operationTracker, sessionLifecycle } = buildTarget(SESSION_A);

        const { operationId } = await restoreInto(service);
        await flush();

        expect(sessionLifecycle.restore).not.toHaveBeenCalled();
        expect(operationTracker.get(operationId)).toMatchObject({
          agentId: AGENT_B,
          status: 'succeeded',
          sessionId: SESSION_A,
        });
      });

      it('refuses a target in another project before creating an operation', async () => {
        const { service, operationTracker, sessionLifecycle } = buildTarget(targetLive, {
          targetProjectId: 'other',
        });

        const err = await restoreInto(service).catch((e) => e);

        expect(err).toBeInstanceOf(ForbiddenError);
        expect((err as ForbiddenError).details).toMatchObject({ code: 'AGENT_PROJECT_MISMATCH' });
        expect(sessionLifecycle.restore).not.toHaveBeenCalled();
        expect(operationTracker.latestForAgent(AGENT_B)).toBeUndefined();
      });

      it.each([
        new ForbiddenError('outside family', { code: 'SESSION_FAMILY_MISMATCH' }),
        new ConflictError('running elsewhere', { code: 'SESSION_RUNNING_ON_OTHER_AGENT' }),
        new ConflictError('related running', { code: 'SESSION_LINEAGE_RUNNING' }),
      ])('records the restore code $details.code on the operation', async (error) => {
        const { service, operationTracker } = buildTarget(targetLive, {
          restore: jest.fn().mockRejectedValue(error),
        });

        const { operationId } = await restoreInto(service);
        await flush();

        expect(operationTracker.get(operationId)).toMatchObject({
          status: 'failed',
          errorCode: error.details?.['code'],
          errorMessage: error.message,
        });
      });
    });

    it('rejects unknown session (NotFound) and cross-project session (Forbidden)', async () => {
      const unknown = build({
        activeSessions: { getSessionProjectScope: jest.fn().mockResolvedValue(null) },
      });
      await expect(
        unknown.service.restoreSession({ sessionId: SESSION_A, projectId: PROJECT_ID }),
      ).rejects.toBeInstanceOf(NotFoundError);

      const cross = build({
        activeSessions: {
          getSessionProjectScope: jest.fn().mockResolvedValue({ ...scopeOk, projectId: 'other' }),
        },
      });
      const err = await cross.service
        .restoreSession({ sessionId: SESSION_A, projectId: PROJECT_ID })
        .catch((e) => e);
      expect(err).toBeInstanceOf(ForbiddenError);
      expect((err as ForbiddenError).details).toMatchObject({
        code: 'SESSION_PROJECT_MISMATCH',
        sessionId: SESSION_A,
        projectId: PROJECT_ID,
      });
    });
  });

  describe('terminateSession (synchronous, idempotent)', () => {
    it('terminates an owned session', async () => {
      const { service, sessionLifecycle } = build({
        activeSessions: { getSessionProjectScope: jest.fn().mockResolvedValue(scopeOk) },
      });

      const result = await service.terminateSession({
        sessionId: SESSION_A,
        projectId: PROJECT_ID,
      });
      expect(result).toEqual({ status: 'terminated' });
      expect(sessionLifecycle.terminate).toHaveBeenCalledWith(SESSION_A);
    });

    it('is idempotent for an unknown session (no terminate call)', async () => {
      const { service, sessionLifecycle } = build({
        activeSessions: { getSessionProjectScope: jest.fn().mockResolvedValue(null) },
      });

      const result = await service.terminateSession({
        sessionId: SESSION_A,
        projectId: PROJECT_ID,
      });
      expect(result).toEqual({ status: 'terminated' });
      expect(sessionLifecycle.terminate).not.toHaveBeenCalled();
    });

    it('rejects a cross-project session', async () => {
      const { service, sessionLifecycle } = build({
        activeSessions: {
          getSessionProjectScope: jest.fn().mockResolvedValue({ ...scopeOk, projectId: 'other' }),
        },
      });

      const err = await service
        .terminateSession({ sessionId: SESSION_A, projectId: PROJECT_ID })
        .catch((e) => e);
      expect(err).toBeInstanceOf(ForbiddenError);
      expect(sessionLifecycle.terminate).not.toHaveBeenCalled();
    });
  });

  describe('getOperationStatus', () => {
    it('returns the tracked operation for the owning project', async () => {
      const { service, operationTracker } = build({
        storage: { getAgent: jest.fn().mockResolvedValue(agentInProject) },
        activeSessions: { getActiveSession: jest.fn().mockResolvedValue(null) },
        sessionLifecycle: { launch: jest.fn().mockResolvedValue({ id: 's' }) },
      });
      const { operationId } = await service.launchAgent({
        agentId: AGENT_A,
        projectId: PROJECT_ID,
      });

      const op = await service.getOperationStatus({ operationId, projectId: PROJECT_ID });
      expect(op.operationId).toBe(operationId);
      expect(op.type).toBe('launch');
      void operationTracker;
    });

    it('throws NotFound for an unknown operationId', async () => {
      const { service } = build({});
      await expect(
        service.getOperationStatus({
          operationId: '00000000-0000-4000-8000-000000000000',
          projectId: PROJECT_ID,
        }),
      ).rejects.toBeInstanceOf(NotFoundError);
    });

    it('rejects a cross-project operation with ForbiddenError and does not leak the record', async () => {
      const otherProject = '44444444-4444-4444-8444-444444444444';
      const { service } = build({
        storage: { getAgent: jest.fn().mockResolvedValue(agentInProject) },
        activeSessions: { getActiveSession: jest.fn().mockResolvedValue(null) },
        sessionLifecycle: { launch: jest.fn().mockResolvedValue({ id: 's' }) },
      });
      const { operationId } = await service.launchAgent({
        agentId: AGENT_A,
        projectId: PROJECT_ID,
      });

      const err = await service
        .getOperationStatus({ operationId, projectId: otherProject })
        .catch((e) => e);
      expect(err).toBeInstanceOf(ForbiddenError);
      expect((err as ForbiddenError).details).toMatchObject({
        code: 'OPERATION_PROJECT_MISMATCH',
        operationId,
        projectId: otherProject,
      });
    });
  });

  describe('getAgentStatus', () => {
    it('returns the latest tracked operation for an in-project agent', async () => {
      const { service } = build({
        storage: { getAgent: jest.fn().mockResolvedValue(agentInProject) },
        activeSessions: { getActiveSession: jest.fn().mockResolvedValue(null) },
        sessionLifecycle: { launch: jest.fn().mockResolvedValue({ id: 's' }) },
      });
      const { operationId } = await service.launchAgent({
        agentId: AGENT_A,
        projectId: PROJECT_ID,
      });

      const status = await service.getAgentStatus({ agentId: AGENT_A, projectId: PROJECT_ID });
      expect(status).not.toBeNull();
      expect(status?.operationId).toBe(operationId);
      expect(status?.type).toBe('launch');
      expect(status?.agentId).toBe(AGENT_A);
    });

    it('returns null for a known in-project agent with no tracked operation', async () => {
      const { service } = build({
        storage: { getAgent: jest.fn().mockResolvedValue(agentInProject) },
      });
      await expect(
        service.getAgentStatus({ agentId: AGENT_A, projectId: PROJECT_ID }),
      ).resolves.toBeNull();
    });

    it('rejects a cross-project agent with ForbiddenError before consulting the tracker', async () => {
      const otherProject = '44444444-4444-4444-8444-444444444444';
      const { service, storage } = build({
        storage: {
          getAgent: jest
            .fn()
            .mockResolvedValue({ id: AGENT_A, projectId: otherProject, name: 'Coder' }),
        },
      });

      const err = await service
        .getAgentStatus({ agentId: AGENT_A, projectId: PROJECT_ID })
        .catch((e) => e);
      expect(err).toBeInstanceOf(ForbiddenError);
      expect((err as ForbiddenError).details).toMatchObject({ code: 'AGENT_PROJECT_MISMATCH' });
      expect((storage.getAgent as jest.Mock).mock.calls).toHaveLength(1);
    });
  });
});

describe('MobileChatRpcService.getProviderUsage', () => {
  it('returns ProviderUsageService.getProjectUsage(projectId, maxAgeSec)', async () => {
    const usage = { accounts: [], config: { enabled: true } };
    const { service, providerUsage } = build({
      providerUsage: { getProjectUsage: jest.fn().mockResolvedValue(usage) },
    });

    const result = await service.getProviderUsage({ projectId: PROJECT_ID, maxAgeSec: 60 });

    expect(providerUsage.getProjectUsage).toHaveBeenCalledWith(PROJECT_ID, 60);
    expect(result).toBe(usage);
  });
});

describe('MobileChatRpcService.listTeams', () => {
  it.each([undefined, TRACK_ID])(
    'keeps disabled members only with includeDisabled for track %s',
    async (trackId) => {
      const DISABLED_MEMBER = 'member-disabled';
      const stored = {
        id: 'team-a',
        trackId: trackId ?? null,
        name: 'Alpha',
        teamLeadAgentId: 'lead-1',
        memberAgentIds: ['lead-1', DISABLED_MEMBER, 'member-3'],
      };
      // Applies the store filter, so the test fails if the handler drops the opt-in.
      const listTeamsWithMemberIds = jest.fn(
        (_projectId: string, _scope: unknown, options?: { excludeDisabledMembers?: boolean }) =>
          Promise.resolve([
            options?.excludeDisabledMembers
              ? {
                  ...stored,
                  memberAgentIds: stored.memberAgentIds.filter((id) => id !== DISABLED_MEMBER),
                }
              : stored,
          ]),
      );
      const { service } = build({
        storage: { getTrack: jest.fn().mockResolvedValue({ id: trackId, projectId: PROJECT_ID }) },
        teamsService: { listTeamsWithMemberIds },
      });

      const [byDefault] = await service.listTeams({ projectId: PROJECT_ID, trackId });
      const scope = trackId ? { trackId } : 'main';
      expect(listTeamsWithMemberIds).toHaveBeenCalledWith(PROJECT_ID, scope, {
        excludeDisabledMembers: true,
      });
      expect(byDefault).toMatchObject({ memberAgentIds: ['lead-1', 'member-3'], memberCount: 2 });
      expect(byDefault).not.toHaveProperty('trackId');

      const [withDisabled] = await service.listTeams({
        projectId: PROJECT_ID,
        trackId,
        includeDisabled: true,
      });
      expect(listTeamsWithMemberIds).toHaveBeenCalledWith(PROJECT_ID, scope, {
        excludeDisabledMembers: false,
      });
      expect(withDisabled).toMatchObject({
        memberAgentIds: ['lead-1', DISABLED_MEMBER, 'member-3'],
        memberCount: 3,
      });
    },
  );

  it('returns teams with lead + ordered memberAgentIds + memberCount, scoped by projectId', async () => {
    const { service, teamsService } = build({
      teamsService: {
        listTeamsWithMemberIds: jest.fn().mockResolvedValue([
          {
            id: 'team-a',
            name: 'Alpha',
            teamLeadAgentId: 'lead-1',
            memberAgentIds: ['lead-1', 'member-2', 'member-3'],
          },
        ]),
      },
    });

    const result = await service.listTeams({ projectId: PROJECT_ID });

    expect(teamsService.listTeamsWithMemberIds).toHaveBeenCalledWith(PROJECT_ID, 'main', {
      excludeDisabledMembers: true,
    });

    expect(result).toEqual([
      {
        id: 'team-a',
        name: 'Alpha',
        teamLeadAgentId: 'lead-1',
        memberAgentIds: ['lead-1', 'member-2', 'member-3'],
        memberCount: 3,
      },
    ]);
  });

  it('preserves multi-team membership (an agent in two teams appears in both) and insertion order', async () => {
    // Mirrors the web sidebar: each section is built from its own members with no
    // cross-team dedup, so a shared agent legitimately appears under both teams.
    const { service } = build({
      teamsService: {
        listTeamsWithMemberIds: jest.fn().mockResolvedValue([
          {
            id: 'team-x',
            name: 'X',
            teamLeadAgentId: 'lead-1',
            memberAgentIds: ['lead-1', 'shared-agent'],
          },
          {
            id: 'team-y',
            name: 'Y',
            teamLeadAgentId: null,
            memberAgentIds: ['shared-agent', 'other-agent'],
          },
        ]),
      },
    });

    const result = await service.listTeams({ projectId: PROJECT_ID });

    expect(result).toEqual([
      {
        id: 'team-x',
        name: 'X',
        teamLeadAgentId: 'lead-1',
        memberAgentIds: ['lead-1', 'shared-agent'],
        memberCount: 2,
      },
      {
        id: 'team-y',
        name: 'Y',
        teamLeadAgentId: null,
        memberAgentIds: ['shared-agent', 'other-agent'],
        memberCount: 2,
      },
    ]);
  });

  it('includes teams with no members (memberAgentIds: [], memberCount: 0) — client decides to omit', async () => {
    const { service } = build({
      teamsService: {
        listTeamsWithMemberIds: jest
          .fn()
          .mockResolvedValue([
            { id: 'empty-team', name: 'Empty', teamLeadAgentId: null, memberAgentIds: [] },
          ]),
      },
    });

    const result = await service.listTeams({ projectId: PROJECT_ID });

    expect(result).toEqual([
      {
        id: 'empty-team',
        name: 'Empty',
        teamLeadAgentId: null,
        memberAgentIds: [],
        memberCount: 0,
      },
    ]);
  });

  describe('chat.listSessions', () => {
    it('defaults the page size to 20 when limit is omitted', async () => {
      const listAgentHistory = jest
        .fn()
        .mockResolvedValue({ items: [], nextCursor: null, hasMore: false, total: 0 });
      const { service } = build({ sessionLifecycle: { listAgentHistory } });

      await service.listSessions({ agentId: AGENT_A, projectId: PROJECT_ID });

      expect(listAgentHistory).toHaveBeenCalledWith(AGENT_A, PROJECT_ID, undefined, 20, 'agent');
    });
  });
});

const TEAM_A = '21212121-2121-4121-8121-212121212121';
const OTHER_PROJECT = '31313131-3131-4131-8131-313131313131';

function makeProfile(id: string, name: string, projectId: string = PROJECT_ID) {
  return {
    id,
    projectId,
    name,
    familySlug: null,
    systemPrompt: null,
    instructions: null,
    temperature: null,
    maxTokens: null,
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
  };
}

describe('MobileChatRpcService.listProfiles', () => {
  it("teamId given → the team's linked profiles (facade), resolved + in facade order", async () => {
    const { service, teamsService, storage } = build({
      teamsService: {
        listLinkedProfileIdsForTeam: jest.fn().mockResolvedValue([PROFILE_REVIEWER, PROFILE_CODER]),
      },
      storage: {
        listAgentProfiles: jest.fn().mockResolvedValue({
          items: [makeProfile(PROFILE_CODER, 'Coder'), makeProfile(PROFILE_REVIEWER, 'Reviewer')],
        }),
      },
    });

    const out = await service.listProfiles({ projectId: PROJECT_ID, teamId: TEAM_A });

    expect(teamsService.listLinkedProfileIdsForTeam).toHaveBeenCalledWith(PROJECT_ID, TEAM_A);
    expect(storage.listAgentProfiles).toHaveBeenCalledWith({ projectId: PROJECT_ID, limit: 1000 });
    expect(out).toEqual([
      { id: PROFILE_REVIEWER, name: 'Reviewer', familySlug: null },
      { id: PROFILE_CODER, name: 'Coder', familySlug: null },
    ]);
  });

  it('no teamId → the standalone (unlinked) set', async () => {
    const { service, teamsService } = build({
      teamsService: { listUnlinkedProfileIds: jest.fn().mockResolvedValue([PROFILE_CODER]) },
      storage: {
        listAgentProfiles: jest
          .fn()
          .mockResolvedValue({ items: [makeProfile(PROFILE_CODER, 'Coder')] }),
      },
    });

    const out = await service.listProfiles({ projectId: PROJECT_ID });

    expect(teamsService.listUnlinkedProfileIds).toHaveBeenCalledWith(PROJECT_ID);
    expect(out).toEqual([{ id: PROFILE_CODER, name: 'Coder', familySlug: null }]);
  });

  it('drops a profile id that does not resolve within the project (defense-in-depth)', async () => {
    const { service } = build({
      teamsService: {
        listUnlinkedProfileIds: jest
          .fn()
          .mockResolvedValue([PROFILE_CODER, '00000000-0000-4000-8000-000000000000']),
      },
      storage: {
        listAgentProfiles: jest
          .fn()
          .mockResolvedValue({ items: [makeProfile(PROFILE_CODER, 'Coder')] }),
      },
    });

    const out = await service.listProfiles({ projectId: PROJECT_ID });

    expect(out).toEqual([{ id: PROFILE_CODER, name: 'Coder', familySlug: null }]);
  });

  it('propagates the facade rejection for a cross-project teamId (no profile fetch)', async () => {
    const listAgentProfiles = jest.fn();
    const { service } = build({
      teamsService: {
        listLinkedProfileIdsForTeam: jest.fn().mockRejectedValue(
          new ForbiddenError('Team does not belong to the requested project', {
            code: 'TEAM_PROJECT_MISMATCH',
          }),
        ),
      },
      storage: { listAgentProfiles },
    });

    await expect(
      service.listProfiles({ projectId: PROJECT_ID, teamId: TEAM_A }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(listAgentProfiles).not.toHaveBeenCalled();
  });

  it('empty id set → [] without resolving profiles', async () => {
    const listAgentProfiles = jest.fn();
    const { service } = build({
      teamsService: { listUnlinkedProfileIds: jest.fn().mockResolvedValue([]) },
      storage: { listAgentProfiles },
    });

    expect(await service.listProfiles({ projectId: PROJECT_ID })).toEqual([]);
    expect(listAgentProfiles).not.toHaveBeenCalled();
  });
});

// ---- T2: chat.createTeamAgent / createIndependentAgent / deleteAgent ----

describe('MobileChatRpcService.createTeamAgent', () => {
  it('delegates to the facade and maps the created agent with its teamId', async () => {
    const createTeamAgentForChat = jest
      .fn()
      .mockResolvedValue(agent({ id: AGENT_A, name: 'New Member', description: 'd' }));
    const { service } = build({ teamsService: { createTeamAgentForChat } });

    const out = await service.createTeamAgent({
      projectId: PROJECT_ID,
      teamId: TEAM_A,
      name: 'New Member',
      providerConfigId: CONFIG_CLAUDE,
    });

    expect(createTeamAgentForChat).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT_ID,
        teamId: TEAM_A,
        name: 'New Member',
        providerConfigId: CONFIG_CLAUDE,
      }),
    );
    expect(out).toEqual({
      id: AGENT_A,
      name: 'New Member',
      profileId: PROFILE_CODER,
      providerConfigId: CONFIG_CLAUDE,
      description: 'd',
      teamId: TEAM_A,
    });
  });
});

describe('MobileChatRpcService.createIndependentAgent', () => {
  it('delegates to the facade and maps the result with teamId: null', async () => {
    const createIndependentAgentForChat = jest
      .fn()
      .mockResolvedValue(agent({ id: AGENT_A, name: 'Solo', description: null }));
    const { service } = build({ teamsService: { createIndependentAgentForChat } });

    const out = await service.createIndependentAgent({
      projectId: PROJECT_ID,
      name: 'Solo',
      profileId: PROFILE_CODER,
      providerConfigId: CONFIG_CLAUDE,
    });

    expect(createIndependentAgentForChat).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT_ID,
        name: 'Solo',
        profileId: PROFILE_CODER,
        providerConfigId: CONFIG_CLAUDE,
      }),
    );
    expect(out).toEqual({
      id: AGENT_A,
      name: 'Solo',
      profileId: PROFILE_CODER,
      providerConfigId: CONFIG_CLAUDE,
      description: null,
      teamId: null,
    });
  });
});

describe('MobileChatRpcService.deleteAgent', () => {
  it('project-guards FIRST, then delegates, and returns { deleted: true }', async () => {
    const deleteAgentForChat = jest.fn().mockResolvedValue(undefined);
    const { service } = build({
      storage: { getAgent: jest.fn().mockResolvedValue(agent({ id: AGENT_A })) },
      teamsService: { deleteAgentForChat },
    });

    const out = await service.deleteAgent({ projectId: PROJECT_ID, agentId: AGENT_A });

    expect(deleteAgentForChat).toHaveBeenCalledWith({ projectId: PROJECT_ID, agentId: AGENT_A });
    expect(out).toEqual({ deleted: true });
  });

  it('rejects a cross-project agentId (AGENT_PROJECT_MISMATCH) before delegating', async () => {
    const deleteAgentForChat = jest.fn();
    const { service } = build({
      storage: {
        getAgent: jest.fn().mockResolvedValue(agent({ id: AGENT_A, projectId: OTHER_PROJECT })),
      },
      teamsService: { deleteAgentForChat },
    });

    await expect(
      service.deleteAgent({ projectId: PROJECT_ID, agentId: AGENT_A }),
    ).rejects.toMatchObject({ details: { code: 'AGENT_PROJECT_MISMATCH' } });
    expect(deleteAgentForChat).not.toHaveBeenCalled();
  });
});

// Layer: service unit. The raw-params projection, the trim and the project guard live in this
// service, so a stubbed TeamsService is the cheapest layer that catches a regression in them.
describe('MobileChatRpcService agent overrides', () => {
  it.each([
    {
      label: 'trims both padded overrides',
      sent: { modelOverride: '  opus  ', effortOverride: '\thigh ' },
      stored: { modelOverride: 'opus', effortOverride: 'high' },
    },
    {
      label: 'keeps null for both overrides, so both clear',
      sent: { modelOverride: null, effortOverride: null },
      stored: { modelOverride: null, effortOverride: null },
    },
  ])('setAgentOverrides $label', async ({ sent, stored }) => {
    // Echoes what it receives, so the result shows what the RPC layer sent to the write.
    const setAgentOverridesForChat = jest.fn(
      (input: Parameters<TeamsService['setAgentOverridesForChat']>[0]) =>
        Promise.resolve({
          agentId: input.agentId,
          providerConfigId: input.providerConfigId,
          modelOverride: input.modelOverride,
          effortOverride: input.effortOverride,
        }),
    );
    const { service } = build({
      storage: { getAgent: jest.fn().mockResolvedValue(agent({ id: AGENT_A })) },
      teamsService: { setAgentOverridesForChat },
    });

    const result = await service.setAgentOverrides({
      projectId: PROJECT_ID,
      agentId: AGENT_A,
      providerConfigId: CONFIG_CLAUDE,
      ...sent,
    });

    expect(result).toEqual({ agentId: AGENT_A, providerConfigId: CONFIG_CLAUDE, ...stored });
  });

  it('setAgentOverrides does not forward extra raw params to the write', async () => {
    const setAgentOverridesForChat = jest.fn().mockResolvedValue({
      agentId: AGENT_A,
      providerConfigId: CONFIG_CLAUDE,
      modelOverride: null,
      effortOverride: null,
    });
    const { service } = build({
      storage: { getAgent: jest.fn().mockResolvedValue(agent({ id: AGENT_A })) },
      teamsService: { setAgentOverridesForChat },
    });

    await service.setAgentOverrides({
      projectId: PROJECT_ID,
      agentId: AGENT_A,
      providerConfigId: CONFIG_CLAUDE,
      modelOverride: null,
      effortOverride: null,
      name: 'renamed',
    });

    // The tunnel hands over the raw params; only the projected fields may reach storage.
    expect(setAgentOverridesForChat.mock.calls[0][0]).not.toHaveProperty('name');
  });

  it.each([
    {
      method: 'getAgentOverrides' as const,
      facade: 'getAgentOverridesForChat' as const,
      params: {},
    },
    {
      method: 'setAgentOverrides' as const,
      facade: 'setAgentOverridesForChat' as const,
      params: { providerConfigId: CONFIG_CLAUDE, modelOverride: null, effortOverride: null },
    },
  ])(
    '$method rejects a cross-project agentId (AGENT_PROJECT_MISMATCH) before delegating',
    async ({ method, facade, params }) => {
      const delegate = jest.fn();
      const { service } = build({
        storage: {
          getAgent: jest.fn().mockResolvedValue(agent({ id: AGENT_A, projectId: OTHER_PROJECT })),
        },
        teamsService: { [facade]: delegate },
      });

      await expect(
        service[method]({ projectId: PROJECT_ID, agentId: AGENT_A, ...params }),
      ).rejects.toMatchObject({ details: { code: 'AGENT_PROJECT_MISMATCH' } });
      expect(delegate).not.toHaveBeenCalled();
    },
  );
});

describe('MobileChatRpcService.setAgentDisabled', () => {
  it.each([
    { disabled: true, method: 'disableAgent' as const, args: [AGENT_A, 'mobile-rpc'] },
    { disabled: false, method: 'enableAgent' as const, args: [AGENT_A] },
  ])(
    'disabled: $disabled calls TeamsService.$method and returns the stored state',
    async ({ disabled, method, args }) => {
      const disableAgent = jest.fn().mockResolvedValue(agent({ id: AGENT_A, disabled: true }));
      const enableAgent = jest.fn().mockResolvedValue(agent({ id: AGENT_A, disabled: false }));
      const { service, teamsService } = build({
        storage: { getAgent: jest.fn().mockResolvedValue(agent({ id: AGENT_A })) },
        teamsService: { disableAgent, enableAgent },
      });

      const out = await service.setAgentDisabled({
        projectId: PROJECT_ID,
        agentId: AGENT_A,
        disabled,
      });

      expect(teamsService[method]).toHaveBeenCalledWith(...args);
      expect(method === 'disableAgent' ? enableAgent : disableAgent).not.toHaveBeenCalled();
      expect(out).toEqual({ agentId: AGENT_A, disabled });
    },
  );

  it('rejects a cross-project agentId (AGENT_PROJECT_MISMATCH) before delegating', async () => {
    const disableAgent = jest.fn();
    const { service } = build({
      storage: {
        getAgent: jest.fn().mockResolvedValue(agent({ id: AGENT_A, projectId: OTHER_PROJECT })),
      },
      teamsService: { disableAgent },
    });

    await expect(
      service.setAgentDisabled({ projectId: PROJECT_ID, agentId: AGENT_A, disabled: true }),
    ).rejects.toMatchObject({ details: { code: 'AGENT_PROJECT_MISMATCH' } });
    expect(disableAgent).not.toHaveBeenCalled();
  });

  it('passes a server rule failure through with its message', async () => {
    const ruleError = new ConflictError('Cannot disable "Owner" — they are the Project Owner');
    const { service } = build({
      storage: { getAgent: jest.fn().mockResolvedValue(agent({ id: AGENT_A })) },
      teamsService: { disableAgent: jest.fn().mockRejectedValue(ruleError) },
    });

    await expect(
      service.setAgentDisabled({ projectId: PROJECT_ID, agentId: AGENT_A, disabled: true }),
    ).rejects.toBe(ruleError);
  });
});

describe('MobileChatRpcService.listProfileConfigs', () => {
  function makeConfig(over: Partial<Record<string, unknown>>): Record<string, unknown> {
    return {
      id: CONFIG_CLAUDE,
      profileId: PROFILE_CODER,
      providerId: PROVIDER_CLAUDE,
      providerName: 'claude',
      name: 'Claude cfg',
      description: null,
      options: null,
      env: null,
      position: 0,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
      ...over,
    };
  }

  it('returns ALL of the profile configs (DEC-1) mapped to the result type', async () => {
    const { service, storage } = build({
      storage: {
        getAgentProfile: jest.fn().mockResolvedValue(makeProfile(PROFILE_CODER, 'Coder')),
        listProfileProviderConfigsByProfile: jest.fn().mockResolvedValue([
          makeConfig({
            id: CONFIG_CLAUDE,
            providerId: PROVIDER_CLAUDE,
            providerName: 'claude',
            name: 'Claude cfg',
            position: 0,
          }),
          makeConfig({
            id: CONFIG_CODEX,
            providerId: PROVIDER_CODEX,
            providerName: 'codex',
            name: 'Codex cfg',
            position: 1,
          }),
        ]),
      },
    });

    const out = await service.listProfileConfigs({
      projectId: PROJECT_ID,
      profileId: PROFILE_CODER,
    });

    expect(storage.listProfileProviderConfigsByProfile).toHaveBeenCalledWith(PROFILE_CODER);
    expect(out).toEqual([
      {
        id: CONFIG_CLAUDE,
        profileId: PROFILE_CODER,
        providerId: PROVIDER_CLAUDE,
        providerName: 'claude',
        name: 'Claude cfg',
        position: 0,
      },
      {
        id: CONFIG_CODEX,
        profileId: PROFILE_CODER,
        providerId: PROVIDER_CODEX,
        providerName: 'codex',
        name: 'Codex cfg',
        position: 1,
      },
    ]);
  });

  it('rejects a cross-project profileId BEFORE reading configs (security boundary)', async () => {
    const listConfigs = jest.fn();
    const { service } = build({
      storage: {
        getAgentProfile: jest
          .fn()
          .mockResolvedValue(makeProfile(PROFILE_CODER, 'Coder', OTHER_PROJECT)),
        listProfileProviderConfigsByProfile: listConfigs,
      },
    });

    await expect(
      service.listProfileConfigs({ projectId: PROJECT_ID, profileId: PROFILE_CODER }),
    ).rejects.toMatchObject({ details: { code: 'PROFILE_PROJECT_MISMATCH' } });
    expect(listConfigs).not.toHaveBeenCalled();
  });

  it('propagates NotFoundError for an unknown profileId', async () => {
    const { service } = build({
      storage: {
        getAgentProfile: jest
          .fn()
          .mockRejectedValue(new NotFoundError('AgentProfile', PROFILE_CODER)),
      },
    });

    await expect(
      service.listProfileConfigs({ projectId: PROJECT_ID, profileId: PROFILE_CODER }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});
