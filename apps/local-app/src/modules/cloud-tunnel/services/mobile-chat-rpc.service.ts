import { Inject, Injectable } from '@nestjs/common';
import { QuestionsService } from '../../questions/questions.service';
import type { MobileRpcParams } from './mobile-rpc-contract.generated';
import type { LiveQuestion, ProviderUsageResponse } from '@devchain/shared';
import {
  StorageService,
  STORAGE_SERVICE,
  type AgentProfileStorage,
  type AgentStorage,
  type ProfileProviderConfigStorage,
  type PromptStorage,
} from '../../storage/interfaces/storage.interface';
import { agentProjectMismatch } from '../../storage/models/agent-errors';
import type { Agent } from '../../storage/models/domain.models';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../../../common/errors/error-types';
import { getPromptType, PROMPT_TYPE } from '../../../common/prompt-type';
import {
  ActiveSessionLookup,
  assertSessionInProject,
  sessionProjectMismatch,
} from '../../sessions/services/active-session-lookup.service';
import { SessionLifecycleFacade } from '../../sessions/services/session-lifecycle-facade.service';
import type { SessionDto, SessionHistoryResponseDto } from '../../sessions/dtos/sessions.dto';
import {
  SessionReaderService,
  type TranscriptSummaryWithCursor,
  type UnifiedChunkedResponse,
  type TranscriptTailResponse,
} from '../../session-reader/services/session-reader.service';
import { TranscriptWatcherService } from '../../session-reader/services/transcript-watcher.service';
import {
  UserAgentMessagingService,
  type SendUserMessageResult,
} from '../../agents/services/user-agent-messaging.service';
import {
  SessionsMessageLogReadFacade,
  type PendingMobileMessage,
} from '../../sessions/services/sessions-message-log-read.facade';
import {
  TeamsService,
  type AgentOverridesForChat,
  type AgentOverrideValues,
} from '../../teams/services/teams.service';
import {
  PendingAskUserQuestionService,
  toPendingAskUserQuestionItem,
  type PendingAskUserQuestionItem,
} from '../../hooks/services/pending-ask-user-question.service';
import { E2eeTrustService } from '../../e2ee/services/e2ee-trust.service';
import { ProviderUsageService } from '../../provider-usage/services/provider-usage.service';
import { ALL_PROJECT_ROWS } from '../../projects/helpers/project-list-options';
import { LifecycleOperationTracker, type LifecycleOperation } from './lifecycle-operation-tracker';
import type { RpcCryptoContext } from './tunnel-rpc-crypto.service';
import { resolveMobileTrackScope } from './mobile-track-scope';
import { projectMobileChunksPage, projectMobileTail } from './mobile-transcript-projection';

/**
 * The phone's transcript page size (`DEFAULT_CHUNK_PAGE_LIMIT` in the mobile app's
 * `useTranscript.ts`). A tail delta that spans more chunks would leave a gap in the phone's
 * window, so the phone gets the expired-cursor answer and loads the latest page instead.
 */
export const MOBILE_TAIL_MAX_DELTA_CHUNKS = 20;

/** Per-agent item returned by `chat.listAgents` (serialized over the tunnel). */
export interface MobileChatAgent {
  id: string;
  name: string;
  /** Discriminator so Task 9 can exclude non-agents from lifecycle. Always 'agent' here. */
  type: 'agent';
  /** Profile (role) display name, resolved from the agent's profileId. */
  profileName?: string;
  /** Provider display name (e.g. 'claude'), resolved via the provider config. */
  providerName?: string;
  /** Provider CONFIGURATION name (the user-named config), resolved via the provider config. */
  providerConfigName?: string;
  /** True when the agent currently has a running session. */
  online: boolean;
  /** Running session id, when online. */
  sessionId?: string;
  /** Persisted activity state of the running session. */
  activityState?: 'idle' | 'busy' | null;
  /**
   * Latest transcript `messageCount` for the agent's running session, sourced
   * O(1) from the {@link TranscriptWatcherService} watcher cache. Present only
   * for online agents and only when the watcher has a cached count; mobile
   * derives `unread = latestMessageCount − lastReadMessageCount`. Best-effort:
   * omitted (no badge) when the watcher has no entry or its lookup throws.
   */
  latestMessageCount?: number;
  /**
   * Present (true) only when the running session has an unanswered AskUserQuestion,
   * however long it has waited.
   */
  pendingQuestion?: true;
  waitingPrompts?: number;
  /** Present (true) only for a disabled agent; such an agent always reports offline. */
  disabled?: true;
  /** Present (true) only for the Project Owner agent. */
  isProjectOwner?: true;
  trackId?: string;
  isTrackOwner?: true;
}

/**
 * Per-team item returned by `chat.listTeams` (serialized over the tunnel). The
 * client groups chat agents by team using this; `memberAgentIds` is in
 * `teamMembers` insertion order (same as `getTeam` member order) so the lead can
 * be rendered first + members in backend order.
 */
export interface MobileChatTeam {
  id: string;
  name: string;
  /** Team lead agent UUID, or null when the team has no lead. */
  teamLeadAgentId: string | null;
  /** Member agent UUIDs in teamMembers insertion order. */
  memberAgentIds: string[];
  /** Convenience count = memberAgentIds.length. */
  memberCount?: number;
}

/**
 * Per-profile item returned by `chat.listProfiles` (serialized over the tunnel) — powers the
 * create-agent modal's profile picker. `familySlug` lets the client group equivalent profiles
 * across providers.
 */
export interface MobileChatProfile {
  id: string;
  name: string;
  familySlug?: string | null;
}

/**
 * Per-config item returned by `chat.listProfileConfigs` (serialized over the tunnel) — the
 * provider-config picker for a chosen profile. `providerName` drives the provider icon;
 * `position` is the profile-local ordering. DEC-1 (v1): ALL of the profile's configs (no team
 * narrowing).
 */
export interface MobileChatProviderConfig {
  id: string;
  profileId: string;
  providerId: string;
  /** Provider display name (e.g. 'claude'), resolved via the config's provider. */
  providerName?: string;
  /** The user-named configuration (unique per profile). */
  name: string;
  /** Order within the profile (0, 1, 2, ...). */
  position: number;
}

/**
 * The created-agent payload returned by `chat.createTeamAgent` / `chat.createIndependentAgent`
 * (serialized over the tunnel) — enough for the mobile client to optimistically insert the new
 * row. `teamId` is the team it was created in (team create) or `null` (independent/standalone).
 */
export interface MobileChatCreatedAgent {
  id: string;
  name: string;
  profileId: string;
  providerConfigId: string;
  description: string | null;
  teamId: string | null;
}

interface AgentPresence {
  online: boolean;
  sessionId?: string;
  activityState?: 'idle' | 'busy' | null;
}

/** Read-only list item returned by `chat.listCustomPrompts`. */
export interface MobileCustomPromptSummary {
  id: string;
  title: string;
}

/** Selection-time detail returned by `chat.getCustomPrompt`. */
export interface MobileCustomPromptDetail extends MobileCustomPromptSummary {
  content: string;
}

/** Immediate result of an async lifecycle RPC — the client polls getOperationStatus next. */
export interface LifecycleStartResult {
  operationId: string;
  status: 'launching' | 'restarting' | 'restoring';
}

/** Result of the synchronous `chat.terminateSession`. */
export interface TerminateResult {
  status: 'terminated';
}

const MOBILE_SENDER_NAME = 'Mobile User';

/**
 * Extract the most specific domain code for a failed lifecycle op. Prefers
 * `AppError.details.code` (e.g. ConflictError's PROVIDER_MISMATCH /
 * NO_PROVIDER_SESSION_ID / INVALID_SESSION_STATE), then the AppError `code`,
 * else a generic internal code.
 */
function lifecycleErrorCode(err: unknown): string {
  if (err instanceof AppError) {
    const detailCode = err.details?.['code'];
    if (typeof detailCode === 'string' && detailCode.length > 0) return detailCode;
    return err.code;
  }
  return 'INTERNAL_ERROR';
}

function lifecycleErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'Lifecycle operation failed';
}

interface QuestionWriteAccess {
  check(): void;
  refresh(): Promise<void>;
}

/**
 * Single composition point for the mobile `chat.*` RPCs.
 *
 * `TunnelHandlerService` delegates each `chat.*` method here (the same pattern
 * it uses for `board.*` → storage today), keeping heavy session/terminal
 * dependencies out of the tunnel handler itself. The DI wiring goes through the
 * narrow facade modules only (no HTTP controllers, no `ChatModule`).
 *
 * Method membership and wire schemas come from the canonical generated contract;
 * `TunnelHandlerService` retains the exhaustive, generated-typed implementation map.
 *
 * Errors thrown from these methods are translated to JSON-RPC via
 * `toJsonRpcError`, preserving the domain code under `error.data.code`.
 */
@Injectable()
export class MobileChatRpcService {
  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: AgentProfileStorage &
      AgentStorage &
      ProfileProviderConfigStorage &
      PromptStorage &
      Pick<StorageService, 'listProvidersByIds' | 'getTrack'>,
    private readonly activeSessions: ActiveSessionLookup,
    private readonly sessionReader: SessionReaderService,
    private readonly transcriptWatcher: TranscriptWatcherService,
    private readonly userMessaging: UserAgentMessagingService,
    private readonly messageLogRead: SessionsMessageLogReadFacade,
    private readonly sessionLifecycle: SessionLifecycleFacade,
    private readonly operationTracker: LifecycleOperationTracker,
    private readonly teamsService: TeamsService,
    private readonly pendingAskUserQuestion: PendingAskUserQuestionService,
    private readonly e2eeTrust: E2eeTrustService,
    private readonly providerUsage: ProviderUsageService,
    private readonly questions: QuestionsService,
  ) {}

  /** Presence spans the project. Joining by agent ID keeps each track copy's session separate. */
  async listAgents(params: Record<string, unknown>): Promise<MobileChatAgent[]> {
    const projectId = params['projectId'] as string;
    const includeDisabled = params['includeDisabled'] === true;
    const { trackScope, track } = await resolveMobileTrackScope(
      this.storage,
      projectId,
      params['trackId'] as string | undefined,
    );

    const [agentsResult, activeSessions] = await Promise.all([
      this.storage.listAgents(projectId, trackScope, {
        excludeDisabled: !includeDisabled,
        // A track is a whole copy of Main's roster, and this method has no paging.
        ...(track && ALL_PROJECT_ROWS),
      }),
      this.activeSessions.listActiveSessions(projectId),
    ]);
    const agents = agentsResult.items;

    const presenceByAgent = new Map<string, AgentPresence>();
    for (const session of activeSessions) {
      // One running session per agent (enforced by a partial unique index);
      // keep the first (most recent — listActiveSessions orders by started_at).
      if (!presenceByAgent.has(session.agentId)) {
        presenceByAgent.set(session.agentId, {
          online: true,
          sessionId: session.sessionId,
          activityState: session.activityState ?? null,
        });
      }
    }

    const [providerInfoByConfigId, profileNameById] = await Promise.all([
      this.resolveProviderConfigInfo(agents.map((agent) => agent.providerConfigId)),
      this.resolveProfileNames(agents.map((agent) => agent.profileId)),
    ]);

    const counts = new Map<string, number>();
    const native = params['native'] === true;
    if (native) {
      for (const { sessionId } of this.questions.waiting(new Set([projectId]))) {
        counts.set(sessionId, (counts.get(sessionId) ?? 0) + 1);
      }
    }

    return agents.map((agent) => {
      // Disable sets the flag shortly before it stops the session, so a still-running
      // session row of a disabled agent must not make it look online.
      const presence = agent.disabled ? undefined : presenceByAgent.get(agent.id);
      const item: MobileChatAgent = {
        id: agent.id,
        name: agent.name,
        type: 'agent',
        online: presence?.online ?? false,
      };
      if (agent.disabled) item.disabled = true;
      if (agent.isProjectOwner) item.isProjectOwner = true;
      if (track) {
        item.trackId = track.id;
        if (track.ownerAgentId === agent.id) item.isTrackOwner = true;
      }

      const profileName = agent.profileId ? profileNameById.get(agent.profileId) : undefined;
      if (profileName) item.profileName = profileName;

      const providerInfo = agent.providerConfigId
        ? providerInfoByConfigId.get(agent.providerConfigId)
        : undefined;
      if (providerInfo?.providerName) item.providerName = providerInfo.providerName;
      if (providerInfo?.configName) item.providerConfigName = providerInfo.configName;

      if (presence?.sessionId) {
        item.sessionId = presence.sessionId;
        if (native) item.waitingPrompts = counts.get(presence.sessionId) ?? 0;
        // Best-effort: surface the watcher's cached message count so mobile can
        // derive an unread badge WITHOUT parsing the transcript. A missing entry
        // (null) or a thrown error → omit the field entirely (no badge); a
        // genuine 0 → latestMessageCount: 0. This must never fail listAgents.
        try {
          const count = this.transcriptWatcher.getLastKnownMessageCount(presence.sessionId);
          if (count !== null) item.latestMessageCount = count;
        } catch {
          // Watcher lookup threw — omit the field; listAgents still succeeds.
        }
        if (this.pendingAskUserQuestion.hasPendingQuestion(presence.sessionId)) {
          item.pendingQuestion = true;
        }
      }
      if (presence) item.activityState = presence.activityState ?? null;

      return item;
    });
  }

  /** Preserve team and member insertion order, including empty teams. */
  async listTeams(params: Record<string, unknown>): Promise<MobileChatTeam[]> {
    const projectId = params['projectId'] as string;
    const { trackScope } = await resolveMobileTrackScope(
      this.storage,
      projectId,
      params['trackId'] as string | undefined,
    );
    const teams = await this.teamsService.listTeamsWithMemberIds(projectId, trackScope, {
      excludeDisabledMembers: params['includeDisabled'] !== true,
    });
    return teams.map((team) => ({
      id: team.id,
      name: team.name,
      teamLeadAgentId: team.teamLeadAgentId,
      memberAgentIds: team.memberAgentIds,
      memberCount: team.memberAgentIds.length,
    }));
  }

  /**
   * `chat.getProviderUsage({ projectId, maxAgeSec? })` — the same payload as
   * `GET /api/provider-usage`. Returns cached data at once; `maxAgeSec` only starts
   * background checks, and token accounts are never checked on a request.
   */
  async getProviderUsage(params: Record<string, unknown>): Promise<ProviderUsageResponse> {
    const projectId = params['projectId'] as string;
    const maxAgeSec = params['maxAgeSec'] as number | undefined;
    return this.providerUsage.getProjectUsage(projectId, maxAgeSec);
  }

  /**
   * `chat.listProfiles({ projectId, teamId? })` — the profile picker for the create-agent
   * modal. With a `teamId`: that team's LINKED profiles (the facade asserts the team belongs
   * to `projectId`, rejecting a cross-project team). Without a `teamId`: the "standalone" set —
   * profiles NOT linked to any of the project's teams.
   *
   * Data access goes through the {@link TeamsService} facade (the tunnel module never imports
   * `TeamsStore`). The id list is resolved to profile objects via the project-scoped
   * `storage.listAgentProfiles({ projectId })`, which both supplies the display fields and
   * acts as a second project guard — a profile id outside `projectId` can never resolve to an
   * object and is dropped. The facade's id order is preserved.
   */
  async listProfiles(params: Record<string, unknown>): Promise<MobileChatProfile[]> {
    const projectId = params['projectId'] as string;
    const teamId = (params['teamId'] as string | null | undefined) ?? null;

    const profileIds = teamId
      ? await this.teamsService.listLinkedProfileIdsForTeam(projectId, teamId)
      : await this.teamsService.listUnlinkedProfileIds(projectId);
    if (profileIds.length === 0) return [];

    const profilesResult = await this.storage.listAgentProfiles({ projectId, limit: 1000 });
    const byId = new Map(profilesResult.items.map((profile) => [profile.id, profile]));
    return profileIds.flatMap((id) => {
      const profile = byId.get(id);
      return profile
        ? [{ id: profile.id, name: profile.name, familySlug: profile.familySlug ?? null }]
        : [];
    });
  }

  /**
   * `chat.listProfileConfigs({ projectId, profileId })` — the provider-config picker for a
   * chosen profile. DEC-1 (v1): returns ALL of the profile's configs (no team narrowing — the
   * optional `teamId`-narrowed variant is BACKLOG #1, hence the signature stays easy to extend).
   *
   * MANDATORY project guard FIRST: the `profileId` is id-addressed (not intrinsically
   * project-scoped like a list), so without this a caller could enumerate another project's
   * configs. {@link assertProfileInProject} rejects a cross-project profile before any config
   * is read.
   */
  async listProfileConfigs(params: Record<string, unknown>): Promise<MobileChatProviderConfig[]> {
    const projectId = params['projectId'] as string;
    const profileId = params['profileId'] as string;

    await this.assertProfileInProject(profileId, projectId);

    const configs = await this.storage.listProfileProviderConfigsByProfile(profileId);
    return configs.map((config) => ({
      id: config.id,
      profileId: config.profileId,
      providerId: config.providerId,
      providerName: config.providerName,
      name: config.name,
      position: config.position,
    }));
  }

  /**
   * `chat.createTeamAgent({ projectId, teamId, name, providerConfigId, description? })` — create
   * a TEAM agent. Delegates to the `TeamsService` facade, which asserts the team belongs to the
   * project (rejects a cross-project / lead-less team), validates the profile's link to the team,
   * and creates atomically under the member cap with the same storage name check as REST (emitting
   * `agent.created` + `team.member.added`). DEC-2: NOT gated on `allowTeamLeadCreateAgents`.
   */
  async createTeamAgent(params: Record<string, unknown>): Promise<MobileChatCreatedAgent> {
    const teamId = params['teamId'] as string;
    const agent = await this.teamsService.createTeamAgentForChat({
      projectId: params['projectId'] as string,
      teamId,
      name: params['name'] as string,
      providerConfigId: params['providerConfigId'] as string,
      description: params['description'] as string | undefined,
    });
    return this.toCreatedAgent(agent, teamId);
  }

  /**
   * `chat.createIndependentAgent({ projectId, name, profileId, providerConfigId, description? })`
   * — create a standalone agent through the same lifecycle as REST. Storage requires a unique
   * trimmed, lowercased name key per project. The lifecycle publishes `agent.created` after commit.
   */
  async createIndependentAgent(params: Record<string, unknown>): Promise<MobileChatCreatedAgent> {
    const agent = await this.teamsService.createIndependentAgentForChat({
      projectId: params['projectId'] as string,
      name: params['name'] as string,
      profileId: params['profileId'] as string,
      providerConfigId: params['providerConfigId'] as string,
      description: params['description'] as string | undefined,
    });
    return this.toCreatedAgent(agent, null);
  }

  /**
   * `chat.deleteAgent({ projectId, agentId })` checks project scope before delegating to
   * `TeamsService`. Storage rejects team leads and agents with running sessions inside the
   * delete transaction. The agent and its preset entries are removed together. A cleanup
   * failure rolls back the delete. The lifecycle publishes events after commit.
   */
  async deleteAgent(params: Record<string, unknown>): Promise<{ deleted: true }> {
    const projectId = params['projectId'] as string;
    const agentId = params['agentId'] as string;
    await this.assertAgentInProject(agentId, projectId);
    await this.teamsService.deleteAgentForChat({ projectId, agentId });
    return { deleted: true };
  }

  /**
   * `chat.setAgentDisabled({ projectId, agentId, disabled })` — the same `TeamsService`
   * Disable/Enable as `POST /api/agents/:id/disable|enable`, so the rules (lead, Project
   * Owner, no team), the session stop and the lead notice are identical.
   */
  async setAgentDisabled(
    params: Record<string, unknown>,
  ): Promise<{ agentId: string; disabled: boolean }> {
    const projectId = params['projectId'] as string;
    const agentId = params['agentId'] as string;
    const disabled = params['disabled'] === true;
    await this.assertAgentInProject(agentId, projectId);
    const agent = disabled
      ? await this.teamsService.disableAgent(agentId, 'mobile-rpc')
      : await this.teamsService.enableAgent(agentId);
    return { agentId: agent.id, disabled: agent.disabled };
  }

  /**
   * `chat.getAgentOverrides({ projectId, agentId })` — the agent's config and overrides, the
   * configs it can switch to, and each provider's model and effort catalog.
   */
  async getAgentOverrides(params: Record<string, unknown>): Promise<AgentOverridesForChat> {
    const projectId = params['projectId'] as string;
    const agentId = params['agentId'] as string;
    await this.assertAgentInProject(agentId, projectId);
    return this.teamsService.getAgentOverridesForChat({ agentId });
  }

  /**
   * `chat.setAgentOverrides({ projectId, agentId, providerConfigId, modelOverride, effortOverride })`
   * — the tunnel passes the raw params, so the overrides are trimmed here; `null` clears one.
   */
  async setAgentOverrides(params: Record<string, unknown>): Promise<AgentOverrideValues> {
    const projectId = params['projectId'] as string;
    const agentId = params['agentId'] as string;
    await this.assertAgentInProject(agentId, projectId);
    const trimOrNull = (value: unknown): string | null =>
      typeof value === 'string' ? value.trim() : null;
    return this.teamsService.setAgentOverridesForChat({
      projectId,
      agentId,
      providerConfigId: params['providerConfigId'] as string,
      modelOverride: trimOrNull(params['modelOverride']),
      effortOverride: trimOrNull(params['effortOverride']),
    });
  }

  private toCreatedAgent(agent: Agent, teamId: string | null): MobileChatCreatedAgent {
    return {
      id: agent.id,
      name: agent.name,
      profileId: agent.profileId,
      providerConfigId: agent.providerConfigId,
      description: agent.description,
      teamId,
    };
  }

  /**
   * `chat.getTranscriptSummary({ sessionId, projectId })` — metrics header data
   * (model / context % / cost; the Claude-1M opus read-time override is applied
   * server-side) plus the opaque tail cursor for bootstrapping polling.
   * Ownership-checked first.
   */
  async getTranscriptSummary(
    params: Record<string, unknown>,
  ): Promise<TranscriptSummaryWithCursor> {
    const sessionId = params['sessionId'] as string;
    await assertSessionInProject(this.activeSessions, sessionId, params['projectId'] as string);
    return this.sessionReader.getTranscriptSummaryWithCursor(sessionId);
  }

  /**
   * `chat.getTranscriptChunks({ sessionId, projectId, cursor?, limit?, direction })`
   * — paged transcript. `direction:'backward'` with no cursor returns the last N
   * chunks (the chat-open default); `prevCursor` loads older history.
   * Ownership-checked first.
   */
  async getTranscriptChunks(params: Record<string, unknown>): Promise<UnifiedChunkedResponse> {
    const sessionId = params['sessionId'] as string;
    await assertSessionInProject(this.activeSessions, sessionId, params['projectId'] as string);

    const cursor = params['cursor'] as string | undefined;
    const limit = params['limit'] as number | undefined;
    const direction = (params['direction'] as 'forward' | 'backward' | undefined) ?? 'backward';

    return projectMobileChunksPage(
      await this.sessionReader.getUnifiedTranscriptChunks(sessionId, cursor, limit, direction),
    );
  }

  /**
   * `chat.getTranscriptTail({ sessionId, projectId, since })` — delta recovery
   * for cursor-tail polling. Returns null when the cursor is expired or the delta
   * spans more than one phone page (client should re-bootstrap via the summary).
   * Ownership-checked first.
   */
  async getTranscriptTail(params: Record<string, unknown>): Promise<TranscriptTailResponse | null> {
    const sessionId = params['sessionId'] as string;
    await assertSessionInProject(this.activeSessions, sessionId, params['projectId'] as string);
    const tail = await this.sessionReader.getTranscriptTail(sessionId, params['since'] as string);
    if (tail?.kind === 'delta' && tail.deltaChunks.length > MOBILE_TAIL_MAX_DELTA_CHUNKS) {
      return null;
    }
    return projectMobileTail(tail);
  }

  async listCustomPrompts(params: Record<string, unknown>): Promise<MobileCustomPromptSummary[]> {
    const sessionId = params['sessionId'] as string;
    const projectId = params['projectId'] as string;
    await assertSessionInProject(this.activeSessions, sessionId, projectId);

    const prompts = await this.storage.listPrompts({
      projectId,
      limit: 10000,
      offset: 0,
    });
    if (prompts.total > prompts.items.length) {
      throw new AppError(
        'Custom prompt list exceeds the supported mobile limit',
        'CUSTOM_PROMPT_LIST_TRUNCATED',
        409,
        {
          total: prompts.total,
          returned: prompts.items.length,
        },
      );
    }

    return prompts.items
      .filter(
        (prompt) =>
          prompt.projectId === projectId &&
          getPromptType(prompt.tags ?? [], PROMPT_TYPE.System) === PROMPT_TYPE.Custom,
      )
      .map(({ id, title }) => ({ id, title }));
  }

  async getCustomPrompt(params: Record<string, unknown>): Promise<MobileCustomPromptDetail> {
    const sessionId = params['sessionId'] as string;
    const projectId = params['projectId'] as string;
    const promptId = params['promptId'] as string;
    await assertSessionInProject(this.activeSessions, sessionId, projectId);

    const prompt = await this.storage.getPrompt(promptId);
    if (
      prompt.projectId !== projectId ||
      getPromptType(prompt.tags ?? [], PROMPT_TYPE.System) !== PROMPT_TYPE.Custom
    ) {
      throw new NotFoundError('Custom prompt', promptId);
    }

    return { id: prompt.id, title: prompt.title, content: prompt.content };
  }

  async sendMessage(
    params: Record<string, unknown>,
    cryptoCtx?: RpcCryptoContext,
  ): Promise<SendUserMessageResult> {
    const receipt = await this.userMessaging.sendMessage(
      {
        agentId: params['agentId'] as string,
        projectId: params['projectId'] as string,
        text: params['text'] as string,
        clientMessageId: params['clientMessageId'] as string | undefined,
        source: 'mobile',
      },
      () => {
        const senderName = cryptoCtx?.senderKid
          ? this.e2eeTrust.resolveEffectiveDeviceName(cryptoCtx.senderKid)
          : undefined;
        return {
          senderName: senderName ?? MOBILE_SENDER_NAME,
          framing: senderName !== undefined ? 'sender-footer' : 'plain',
        };
      },
    );
    // This result has no `unconfirmed`. The phone reads it from `chat.getPendingMessages`.
    return receipt.status === 'unconfirmed' ? { ...receipt, status: 'queued' } : receipt;
  }

  /**
   * `chat.getPendingMessages({ agentId, projectId, clientMessageIds })` — the
   * mobile send-state reconciliation read. Returns the server ledger rows for the
   * requested `clientMessageIds` that belong to this agent and originated from
   * mobile (`source==='mobile'`), so the outbox can render true send state
   * (queued/delivered/failed) until each message appears in the canonical
   * transcript. Source-side auth is identical to `sendMessage` — the agent must
   * belong to `projectId` (cross-project → `AGENT_PROJECT_MISMATCH`) — enforced
   * BEFORE any log read. `delivered` here means the tmux paste succeeded, NOT
   * transcript presence (mobile's 'confirmed' comes only from a transcript match).
   */
  async getPendingMessages(params: Record<string, unknown>): Promise<PendingMobileMessage[]> {
    const agentId = params['agentId'] as string;
    const projectId = params['projectId'] as string;
    const clientMessageIds = params['clientMessageIds'] as string[];

    await this.assertAgentInProject(agentId, projectId);
    return this.messageLogRead.queryPendingMobile(agentId, projectId, clientMessageIds);
  }

  /**
   * `chat.launchAgent({ agentId, projectId })` — async. Synchronously validates
   * (agent exists + in project + no active session), then fires the launch
   * pipeline without awaiting it (would exceed the relay timeout). Returns an
   * `operationId` the client polls via `chat.getOperationStatus`.
   */
  async launchAgent(params: Record<string, unknown>): Promise<LifecycleStartResult> {
    const agentId = params['agentId'] as string;
    const projectId = params['projectId'] as string;

    await this.assertAgentInProject(agentId, projectId);
    const active = await this.activeSessions.getActiveSession(agentId, projectId);
    if (active) {
      throw new ConflictError('Agent already has a running session', {
        code: 'SESSION_ALREADY_RUNNING',
        agentId,
        sessionId: active.sessionId,
      });
    }

    const op = this.operationTracker.create({ type: 'launch', agentId, projectId });
    this.runOperation(op.operationId, () => this.sessionLifecycle.launch(agentId, projectId));
    return { operationId: op.operationId, status: 'launching' };
  }

  /**
   * `chat.restartAgent({ agentId, projectId })` — async sequential terminate+launch
   * can exceed the relay timeout. Each operation owns its coordinator acquisition;
   * this transport must not add an outer lock. Returns an `operationId` to poll.
   */
  async restartAgent(params: Record<string, unknown>): Promise<LifecycleStartResult> {
    const agentId = params['agentId'] as string;
    const projectId = params['projectId'] as string;

    await this.assertAgentInProject(agentId, projectId);

    const op = this.operationTracker.create({ type: 'restart', agentId, projectId });
    this.runOperation(op.operationId, () => this.sessionLifecycle.restart(agentId, projectId));
    return { operationId: op.operationId, status: 'restarting' };
  }

  /**
   * `chat.restoreSession({ sessionId, projectId, targetAgentId?, switchToProviderConfigId? })`. The async operation records
   * the pipeline's conflict code for the client.
   *
   * Without `targetAgentId` (older phones), the operation is tracked under the session's owner,
   * and an owner that already runs a session succeeds with that running session.
   * With `targetAgentId`, the operation is tracked under the target, which the phone polls; the
   * shortcut succeeds only when the target already runs the requested session, and otherwise
   * the family restore moves the session to the target.
   */
  async restoreSession(params: Record<string, unknown>): Promise<LifecycleStartResult> {
    const sessionId = params['sessionId'] as string;
    const projectId = params['projectId'] as string;
    const targetAgentId = params['targetAgentId'] as string | undefined;
    const switchToProviderConfigId = params['switchToProviderConfigId'] as string | undefined;

    const scope = await assertSessionInProject(this.activeSessions, sessionId, projectId);
    if (targetAgentId !== undefined) {
      await this.assertAgentInProject(targetAgentId, projectId);
    }

    const op = this.operationTracker.create({
      type: 'restore',
      agentId: targetAgentId ?? scope.agentId,
      sessionId,
      projectId,
    });
    this.runOperation(op.operationId, async () => {
      if (targetAgentId !== undefined) {
        const active = await this.activeSessions.getActiveSession(targetAgentId, projectId);
        if (active?.sessionId === sessionId) {
          this.sessionLifecycle.assertRestorableKind(sessionId);
          return { id: sessionId };
        }
        return this.sessionLifecycle.restore(sessionId, projectId, {
          targetAgentId,
          switchToProviderConfigId,
        });
      }
      if (scope.agentId) {
        const active = await this.activeSessions.getActiveSession(scope.agentId, projectId);
        if (active) {
          this.sessionLifecycle.assertRestorableKind(sessionId);
          // Already running → restore is a no-op success with the current session.
          return { id: active.sessionId };
        }
      }
      return this.sessionLifecycle.restore(sessionId, projectId, { switchToProviderConfigId });
    });
    return { operationId: op.operationId, status: 'restoring' };
  }

  /**
   * `chat.terminateSession({ sessionId, projectId })` — synchronous + idempotent
   * (fast). A missing session is treated as already-terminated; a cross-project
   * session is rejected.
   */
  async terminateSession(params: Record<string, unknown>): Promise<TerminateResult> {
    const sessionId = params['sessionId'] as string;
    const projectId = params['projectId'] as string;

    const scope = await this.activeSessions.getSessionProjectScope(sessionId);
    if (!scope) {
      // Unknown session → nothing to terminate; idempotent success.
      return { status: 'terminated' };
    }
    if (scope.projectId !== projectId) {
      throw sessionProjectMismatch(sessionId, projectId);
    }

    await this.sessionLifecycle.terminate(sessionId);
    return { status: 'terminated' };
  }

  /**
   * `chat.getOperationStatus({ operationId, projectId })` — poll an async
   * lifecycle op, including its terminal status and failure code (so the client
   * learns *why* a launch/restart/restore failed, which presence alone cannot
   * reveal). Project-scoped: an operation owned by another project is rejected
   * with `OPERATION_PROJECT_MISMATCH` (the record is never leaked); an unknown id
   * remains `NotFoundError`.
   */
  async getOperationStatus(params: Record<string, unknown>): Promise<LifecycleOperation> {
    const operationId = params['operationId'] as string;
    const projectId = params['projectId'] as string;
    const op = this.operationTracker.get(operationId);
    if (!op) {
      throw new NotFoundError('Operation', operationId);
    }
    if (op.projectId !== projectId) {
      throw new ForbiddenError('Operation does not belong to the requested project', {
        code: 'OPERATION_PROJECT_MISMATCH',
        operationId,
        projectId,
      });
    }
    return op;
  }

  /**
   * `chat.getAgentStatus({ agentId, projectId })` — the most recent tracked
   * lifecycle operation for an in-project agent (same shape as
   * `getOperationStatus`), or `null` when none is tracked. Project-scoped via
   * `assertAgentInProject` (cross-project → `AGENT_PROJECT_MISMATCH`), so the
   * menu can surface a launch-failure reason without holding an `operationId`.
   */
  async getAgentStatus(params: Record<string, unknown>): Promise<LifecycleOperation | null> {
    const agentId = params['agentId'] as string;
    const projectId = params['projectId'] as string;
    await this.assertAgentInProject(agentId, projectId);
    return this.operationTracker.latestForAgent(agentId) ?? null;
  }

  /**
   * `chat.listPendingAskQuestions({ sessionId, projectId })` — the mobile poll
   * source for an unresolved AskUserQuestion. Returns the session's non-expired
   * pending entries from the in-memory store, serialized to the wire item shape.
   * Project-scoped via `assertSessionInProject`, so a caller cannot read another
   * project's pending question by guessing a sessionId.
   *
   * Runtime cardinality is ≤1 (the agent is blocked single-threaded while the
   * picker is open); the array shape is future-proof and matches `getBySession`.
   */
  async listPendingAskQuestions(
    params: Record<string, unknown>,
    cryptoCtx?: RpcCryptoContext,
  ): Promise<PendingAskUserQuestionItem[]> {
    const { sessionId, projectId } = params as MobileRpcParams<'chat.listPendingAskQuestions'>;
    const scope = await assertSessionInProject(this.activeSessions, sessionId, projectId);
    return this.pendingAskUserQuestion
      .getBySession(sessionId)
      .filter(
        (entry) =>
          entry.projectId === projectId && (!entry.agentId || entry.agentId === scope.agentId),
      )
      .map((entry) => ({
        ...toPendingAskUserQuestionItem(entry),
        binding: cryptoCtx?.senderKid ? this.questions.nativeBinding(entry) : undefined,
      }));
  }

  async replyToAskQuestion(
    params: Record<string, unknown>,
    cryptoCtx: RpcCryptoContext | undefined,
    access: QuestionWriteAccess,
  ) {
    if (!cryptoCtx?.senderKid) throw new ForbiddenError('Encrypted picker reply required');
    const input = params as MobileRpcParams<'chat.replyToAskQuestion'>;
    const scope = await assertSessionInProject(
      this.activeSessions,
      input.sessionId,
      input.projectId,
    );
    if (!scope.agentId) throw new ForbiddenError('Picker session has no agent');
    return this.questions.replyToAskQuestion(
      input,
      scope.agentId,
      access.refresh,
      this.e2eeTrust.resolveEffectiveDeviceName(cryptoCtx.senderKid),
      access.check,
    );
  }

  async listLiveQuestions(params: Record<string, unknown>): Promise<LiveQuestion[]> {
    const { projectId, sessionId, native } = params as MobileRpcParams<'chat.listLiveQuestions'>;
    const scope = await assertSessionInProject(this.activeSessions, sessionId, projectId);
    const { items } = await this.questions.list(projectId, 'User', sessionId);
    return items.filter(
      (q) =>
        q.sessionId === sessionId &&
        q.agentId === scope.agentId &&
        (native === true || q.source === 'agent'),
    );
  }

  async getLiveQuestion(params: Record<string, unknown>): Promise<LiveQuestion> {
    const { projectId, sessionId, requestId } = params as MobileRpcParams<'chat.getLiveQuestion'>;
    const scope = await assertSessionInProject(this.activeSessions, sessionId, projectId);
    const question = await this.questions.get(projectId, requestId, 'User');
    if (
      question.sessionId !== sessionId ||
      question.agentId !== scope.agentId ||
      (params['native'] !== true && question.source !== 'agent')
    ) {
      throw new NotFoundError('Question', requestId);
    }
    return question;
  }

  async markQuestionRead(params: Record<string, unknown>, access: QuestionWriteAccess) {
    const input = params as MobileRpcParams<'chat.markQuestionRead'>;
    const { agentId } = await assertSessionInProject(
      this.activeSessions,
      input.sessionId,
      input.projectId,
    );
    if (!agentId) throw new ForbiddenError('Question session has no agent');
    await access.refresh();
    access.check();
    return this.questions.markRead(input, { agentId });
  }

  async applyQuestionAction(
    params: Record<string, unknown>,
    check: () => void,
  ): Promise<LiveQuestion> {
    const { projectId, requestId, input } = params as MobileRpcParams<'chat.applyQuestionAction'>;
    const { agentId } = await assertSessionInProject(
      this.activeSessions,
      input.sessionId,
      projectId,
    );
    if (!agentId) throw new ForbiddenError('Question session has no agent');
    return this.questions.act(projectId, requestId, 'User', input, { agentId, check });
  }

  /**
   * `chat.listSessions({ agentId, projectId, cursor?, limit?, family? })` — the mobile
   * offline-agent session list: a paginated page of the stopped/failed sessions of the agent,
   * or with `family: true` of its whole family (keyset cursor, default page 20, max 100),
   * returning the existing
   * `SessionHistoryResponseDto` ({ items, nextCursor, hasMore, total }). Project
   * scoping is enforced by `getAgentSessionHistory` (cross-project agent → throws
   * Forbidden), so a caller cannot page another project's agent.
   */
  async listSessions(params: Record<string, unknown>): Promise<SessionHistoryResponseDto> {
    const agentId = params['agentId'] as string;
    const projectId = params['projectId'] as string;
    const cursor = params['cursor'] as string | undefined;
    const limit = (params['limit'] as number | undefined) ?? 20;
    const scope = params['family'] === true ? 'family' : 'agent';
    return this.sessionLifecycle.listAgentHistory(agentId, projectId, cursor, limit, scope);
  }

  /**
   * `chat.deleteSessionRecord({ sessionId, projectId })` — record-only delete
   * (DB row + chat invites; the transcript FILE stays on disk). Rejects unknown
   * (NotFound), cross-project (Forbidden), and running
   * (Conflict `STATUS_RUNNING`) via the shared facade guard before deleting.
   */
  async deleteSessionRecord(params: Record<string, unknown>): Promise<{ deleted: boolean }> {
    const sessionId = params['sessionId'] as string;
    const projectId = params['projectId'] as string;
    return this.sessionLifecycle.deleteSessionRecord(sessionId, projectId);
  }

  /**
   * `chat.renameSession({ sessionId, projectId, name })` — rename, or clear on
   * null/empty/whitespace, a session's name. `name` is nullable (not optional):
   * null preserves the explicit clear semantics. The shared guard rejects
   * unknown/cross-project first; `updateName` trims + enforces the 120-char cap.
   */
  async renameSession(params: Record<string, unknown>): Promise<SessionDto> {
    const sessionId = params['sessionId'] as string;
    const projectId = params['projectId'] as string;
    const name = params['name'] as string | null;
    return this.sessionLifecycle.renameSession(sessionId, projectId, name);
  }

  /** Pre-validate an agent belongs to the requested project. */
  private async assertAgentInProject(agentId: string, projectId: string): Promise<void> {
    const agent = await this.storage.getAgent(agentId);
    if (agent.projectId !== projectId) {
      throw agentProjectMismatch(agentId, projectId);
    }
  }

  /**
   * Pre-validate a profile belongs to the requested project — the security boundary for the
   * id-addressed `chat.listProfileConfigs`. `storage.getAgentProfile` throws `NotFoundError`
   * for an unknown id; a known profile in a different project is rejected as `ForbiddenError`
   * (mirrors {@link assertAgentInProject}).
   */
  private async assertProfileInProject(profileId: string, projectId: string): Promise<void> {
    const profile = await this.storage.getAgentProfile(profileId);
    if (profile.projectId !== projectId) {
      throw new ForbiddenError('Profile does not belong to the requested project', {
        code: 'PROFILE_PROJECT_MISMATCH',
        profileId,
        projectId,
      });
    }
  }

  /**
   * Fire-and-forget an async lifecycle operation: mark it running, then resolve
   * the tracker on success/failure. Deliberately NOT awaited by the caller so the
   * RPC returns before the pipeline finishes (relay-timeout safe).
   */
  private runOperation(
    operationId: string,
    fn: () => Promise<{ id?: string | null } | void>,
  ): void {
    this.operationTracker.markRunning(operationId);
    void fn().then(
      (result) => this.operationTracker.succeed(operationId, result?.id ?? undefined),
      (err: unknown) =>
        this.operationTracker.fail(
          operationId,
          lifecycleErrorCode(err),
          lifecycleErrorMessage(err),
        ),
    );
  }

  /**
   * Batch-resolve providerConfigId → { provider display name, config name } with no N+1:
   * one configs-by-ids fetch, then one providers-by-ids fetch for the distinct providers
   * those configs reference. `providerName` is the PROVIDER's display name (e.g. 'claude',
   * drives the row icon); `configName` is the user-named CONFIGURATION (shown as the row
   * subtitle). Both come from the single configs fetch.
   */
  private async resolveProviderConfigInfo(
    rawConfigIds: ReadonlyArray<string | null | undefined>,
  ): Promise<Map<string, { providerName?: string; configName?: string }>> {
    const configIds = this.distinct(rawConfigIds);
    if (configIds.length === 0) return new Map();

    const configs = await this.storage.listProfileProviderConfigsByIds(configIds);
    const providerIds = this.distinct(configs.map((config) => config.providerId));
    const providers =
      providerIds.length > 0 ? await this.storage.listProvidersByIds(providerIds) : [];
    const providerNameById = new Map(providers.map((provider) => [provider.id, provider.name]));

    const byConfigId = new Map<string, { providerName?: string; configName?: string }>();
    for (const config of configs) {
      byConfigId.set(config.id, {
        providerName: providerNameById.get(config.providerId) ?? config.providerName,
        configName: config.name,
      });
    }
    return byConfigId;
  }

  /**
   * Resolve profileId → profile name. Deduplicated (one fetch per distinct
   * profile, run in parallel); missing profiles are skipped, not fatal.
   */
  private async resolveProfileNames(
    rawProfileIds: ReadonlyArray<string | null | undefined>,
  ): Promise<Map<string, string>> {
    const profileIds = this.distinct(rawProfileIds);
    if (profileIds.length === 0) return new Map();

    const profiles = await Promise.all(
      profileIds.map((id) => this.storage.getAgentProfile(id).catch(() => null)),
    );

    const byId = new Map<string, string>();
    for (const profile of profiles) {
      if (profile?.id && profile.name) byId.set(profile.id, profile.name);
    }
    return byId;
  }

  private distinct(values: ReadonlyArray<string | null | undefined>): string[] {
    return [...new Set(values.filter((value): value is string => !!value))];
  }
}
