import { Inject, Injectable, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  AgentDisabledError,
  ValidationError,
  NotFoundError,
  ConflictError,
  ForbiddenError,
  TeamMemberCapReachedError,
} from '../../../common/errors/error-types';
import { SessionsService } from '../../sessions/services/sessions.service';
import { SessionLifecycleFacade } from '../../sessions/services/session-lifecycle-facade.service';
import { ActiveSessionLookup } from '../../sessions/services/active-session-lookup.service';
import {
  MessageEnqueueService,
  type MessageEnqueueResult,
} from '../../sessions/services/message-enqueue.service';
import { isCommandGuardError } from '../../sessions/services/message-pool.types';
import {
  NO_EFFORT_SUPPORT,
  ProviderAdapterFactory,
} from '../../providers/adapters/provider-adapter.factory';
import { isSessionCommandCapable } from '../../providers/adapters/capabilities/type-guards';
import { groupNamesByProvider } from '../../providers/utils/catalog-names';
import { extractModelFromProfileOptions } from '../../providers/utils/profile-options';
import {
  STORAGE_SERVICE,
  type ListResult,
  type AgentProfileStorage,
  type AgentStorage,
  type ProfileProviderConfigStorage,
  type ProjectStorage,
  type ProviderStorage,
  type TrackStorage,
  type TransactionalStorage,
} from '../../storage/interfaces/storage.interface';
import type { Agent, Team, CreateTeam, UpdateTeam } from '../../storage/models/domain.models';
import { trackScopeFor, type TrackScope } from '../../storage/models/track-scope';
import {
  TeamsStore,
  type TeamMemberReadOptions,
  type TeamsListOptions,
  type TeamWithDetails,
} from '../storage/teams.store';
import {
  dedupeProfileConfigSelections,
  validateAgentsInTrack,
  validateConfigProfileConsistency,
  validateConcurrentTasksCap,
  validateLeadInMembers,
  validateMemberCapacity,
  validateMemberNonEmpty,
  validateProfilesInProject,
  validateSelectionsAgainstProfiles,
} from './teams.validators';
import { AgentMessageDeliveryService } from '../../agent-message-delivery/agent-message-delivery.service';
import { EventsService } from '../../events/services/events.service';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { createLogger } from '../../../common/logging/logger';
import { KeyedSerialQueue } from '../../../common/keyed-serial-queue';
import type { SessionStoppedSource } from '../../events/catalog/session.stopped';
import { publishAgentsUpdated } from '../../events/catalog/agent.updated';
import {
  AgentHasRunningSessionsError,
  AgentNameConflictError,
} from '../../storage/models/agent-errors';
import { getProfileConfigOrThrow } from '../../profiles/services/profile-config-ownership';
import type { RecipientContext } from '../dtos/recipient-context.dto';
import { AgentLifecycleService } from './agent-lifecycle.service';
import { buildLeadRecipientIds, resolveTeamEventNames } from './team-event-context';

const logger = createLogger('TeamsService');

export interface TeamWithLeadName extends Team {
  memberCount: number;
  teamLeadAgentName: string | null;
}

type TeamWithMemberIds = Pick<Team, 'id' | 'trackId' | 'name' | 'teamLeadAgentId'> & {
  memberAgentIds: string[];
};

export type TeamMemberSessionAction = 'restart' | 'compact' | 'stop';

export type TeamMemberSessionControlResult = { agentId: string } & (
  | { action: 'stop'; performedAs: 'stop'; previousSessionId: string }
  | {
      action: 'restart';
      performedAs: 'restart';
      previousSessionId?: string;
      sessionId: string;
    }
  | {
      action: 'compact';
      performedAs: 'command';
      sessionId: string;
      deliveryStatus: Exclude<MessageEnqueueResult['status'], 'failed'>;
    }
);

interface TeamMemberTargetInput {
  leadAgentId: string;
  projectId: string;
  name: string;
  teamName?: string;
}

// The verb names the refused action in target-guard messages; each verb keeps its own lead code.
const TEAM_LEAD_TARGET_CODES = {
  control: 'CANNOT_CONTROL_TEAM_LEAD',
  delete: 'CANNOT_DELETE_TEAM_LEAD',
} as const;

/** The answer for a name that is not in the team. A disabled agent gets the same answer. */
function agentNotFoundInTeam(name: string, teamName: string) {
  return {
    error: {
      code: 'AGENT_NOT_FOUND_IN_TEAM',
      message: `No agent named "${name}" found in team "${teamName}"`,
    },
  };
}

export interface AgentOverrideValues {
  agentId: string;
  providerConfigId: string;
  modelOverride: string | null;
  effortOverride: string | null;
}

function toOverrideValues(agent: Agent): AgentOverrideValues {
  return {
    agentId: agent.id,
    providerConfigId: agent.providerConfigId,
    modelOverride: agent.modelOverride,
    effortOverride: agent.effortOverride,
  };
}

/** A config without `env`, `options` and `description`, which can hold secrets. */
export interface AgentOverrideConfigOption {
  id: string;
  name: string;
  providerId: string;
  providerName?: string;
  model: string | null;
  /** The `--model` of the raw options; launch uses it when `model` is null. Never the options. */
  optionsModel: string | null;
  effort: string | null;
}

export interface AgentOverrideProviderCatalog {
  providerId: string;
  models: string[];
  efforts: string[];
  supportsEffort: boolean;
  requiresModelForEffort: boolean;
}

export interface AgentOverridesForChat extends AgentOverrideValues {
  configs: AgentOverrideConfigOption[];
  providers: AgentOverrideProviderCatalog[];
}

@Injectable()
export class TeamsService {
  private sessionsServiceRef?: SessionsService;
  /**
   * Serializes Disable and Enable per agent, so a rollback never clears a newer flag write.
   * Separate from the session agent lock, which Disable takes inside this queue.
   */
  private readonly agentStateQueue = new KeyedSerialQueue();

  constructor(
    private readonly teamsStore: TeamsStore,
    @Inject(STORAGE_SERVICE)
    private readonly storage: AgentProfileStorage &
      Pick<
        TransactionalStorage,
        'getAgentSync' | 'getAgentProfileSync' | 'getProfileProviderConfigSync'
      > &
      Pick<
        AgentStorage,
        'getAgent' | 'listAgents' | 'disableAgent' | 'enableAgent' | 'isAgentDisabled'
      > &
      ProfileProviderConfigStorage &
      ProjectStorage &
      Pick<TrackStorage, 'getTrack'> &
      Pick<ProviderStorage, 'listProviderModelsByProviderIds' | 'listProviderEffortsByProviderIds'>,
    private readonly moduleRef: ModuleRef,
    private readonly gate: ProjectWriteGate,
    private readonly sessionLifecycle: SessionLifecycleFacade,
    private readonly activeSessionLookup: ActiveSessionLookup,
    private readonly messageEnqueue: MessageEnqueueService,
    private readonly providerAdapterFactory: ProviderAdapterFactory,
    private readonly messageDelivery: AgentMessageDeliveryService,
    private readonly agentLifecycle: AgentLifecycleService,
    @Optional() private readonly eventsService?: EventsService,
  ) {}

  private getSessionsService(): SessionsService {
    if (!this.sessionsServiceRef) {
      this.sessionsServiceRef = this.moduleRef.get(SessionsService, { strict: false });
    }
    return this.sessionsServiceRef;
  }

  async createTeam(data: CreateTeam): Promise<Team> {
    return this.teamsStore.runTeamWrite(() => this.createTeamInTransaction(data));
  }

  createTeamInTransaction(data: CreateTeam): Team {
    // De-duplicate memberAgentIds and profileIds silently
    const uniqueMembers = [...new Set(data.memberAgentIds)];
    const uniqueProfileIds = data.profileIds ? [...new Set(data.profileIds)] : undefined;
    const teamLeadAgentId = data.teamLeadAgentId ?? null;

    validateMemberNonEmpty(uniqueMembers);
    validateLeadInMembers(teamLeadAgentId, uniqueMembers);
    validateAgentsInTrack(this.storage, data.projectId, data.trackId ?? null, uniqueMembers);

    if (uniqueProfileIds && uniqueProfileIds.length > 0) {
      validateProfilesInProject(this.storage, data.projectId, uniqueProfileIds);
    }

    const dedupedSelections = dedupeProfileConfigSelections(data.profileConfigSelections);
    if (dedupedSelections && dedupedSelections.length > 0) {
      const effectiveProfileIds = uniqueProfileIds ?? [];
      validateSelectionsAgainstProfiles(dedupedSelections, effectiveProfileIds);
      validateConfigProfileConsistency(this.storage, dedupedSelections);
    }
    const filteredSelections = dedupedSelections?.filter((s) => s.configIds.length > 0);

    const effectiveMaxMembers = data.maxMembers ?? 5;
    const effectiveMaxConcurrentTasks = data.maxConcurrentTasks ?? effectiveMaxMembers;
    validateConcurrentTasksCap(effectiveMaxConcurrentTasks, effectiveMaxMembers);
    validateMemberCapacity(
      uniqueMembers,
      teamLeadAgentId,
      effectiveMaxMembers,
      'Initial team exceeds maxMembers',
    );

    return this.teamsStore.createTeamInTransaction({
      ...data,
      teamLeadAgentId,
      maxMembers: effectiveMaxMembers,
      maxConcurrentTasks: effectiveMaxConcurrentTasks,
      memberAgentIds: uniqueMembers,
      profileIds: uniqueProfileIds,
      profileConfigSelections: filteredSelections,
    });
  }

  getTeamSync(id: string, options?: TeamMemberReadOptions): TeamWithDetails | null {
    return this.teamsStore.getTeamSync(id, options);
  }

  listTeamsSync(projectId: string, scope: TrackScope, options?: TeamsListOptions) {
    return this.teamsStore.listTeamsSync(projectId, scope, options);
  }

  async getTeam(id: string, options?: TeamMemberReadOptions): Promise<TeamWithDetails | null> {
    return this.teamsStore.getTeam(id, options);
  }

  /**
   * Module-boundary facade for the cloud-tunnel `chat.listProfiles` RPC (the tunnel module
   * imports `TeamsService`, never `TeamsStore`). Returns the profile ids LINKED to `teamId`,
   * after asserting the team belongs to `projectId` so a caller cannot enumerate another
   * project's team profiles by id.
   */
  async listLinkedProfileIdsForTeam(projectId: string, teamId: string): Promise<string[]> {
    const team = await this.teamsStore.getTeam(teamId);
    if (!team) {
      throw new NotFoundError('Team', teamId);
    }
    if (team.projectId !== projectId) {
      throw new ForbiddenError('Team does not belong to the requested project', {
        code: 'TEAM_PROJECT_MISMATCH',
        teamId,
        projectId,
      });
    }
    return this.teamsStore.listProfilesForTeam(teamId);
  }

  /**
   * Module-boundary facade for the cloud-tunnel `chat.listProfiles` RPC with no team selected:
   * the "standalone" set — profile ids in `projectId` NOT linked to any of its teams. Project
   * scoping is intrinsic (the query filters by `projectId`).
   */
  async listUnlinkedProfileIds(projectId: string): Promise<string[]> {
    return this.teamsStore.listProfilesNotLinkedToAnyTeam(projectId);
  }

  async listTeams(
    projectId: string,
    scope: TrackScope,
    options?: TeamsListOptions,
  ): Promise<ListResult<TeamWithLeadName>> {
    const result = await this.teamsStore.listTeams(projectId, scope, options);

    // Single query to resolve lead agent names (no N+1)
    const agentsResult = await this.storage.listAgents(
      projectId,
      scope,
      scope === 'all' ? undefined : { limit: 1000 },
    );
    const agentNameMap = new Map(agentsResult.items.map((a) => [a.id, a.name]));

    return {
      ...result,
      items: result.items.map((team) => ({
        ...team,
        teamLeadAgentName: team.teamLeadAgentId
          ? (agentNameMap.get(team.teamLeadAgentId) ?? null)
          : null,
      })),
    };
  }

  async findTeamByExactName(
    projectId: string,
    name: string,
    scope: TrackScope,
  ): Promise<Team | null> {
    return this.teamsStore.findTeamByExactName(projectId, name.trim(), scope);
  }

  /** Empty teams have no members from which to infer their track. */
  async listTeamsWithMemberIds(
    projectId: string,
    scope: TrackScope,
    options?: TeamMemberReadOptions,
  ): Promise<TeamWithMemberIds[]> {
    const rows = await this.teamsStore.listTeamsWithMembers(projectId, scope, options);
    return rows.map(({ team, memberAgentIds }) => ({
      id: team.id,
      trackId: team.trackId,
      name: team.name,
      teamLeadAgentId: team.teamLeadAgentId,
      memberAgentIds,
    }));
  }

  private updateTeamInTransaction(id: string, data: UpdateTeam) {
    // Fetch current team to validate cross-field consistency
    const current = this.teamsStore.getTeamSync(id);
    if (!current) {
      throw new NotFoundError('Team', id);
    }

    // De-duplicate memberAgentIds and profileIds when provided
    const dedupedMembers = data.memberAgentIds ? [...new Set(data.memberAgentIds)] : undefined;
    const dedupedProfileIds = data.profileIds ? [...new Set(data.profileIds)] : undefined;
    const effectiveMembers = dedupedMembers ?? current.members.map((m) => m.agentId);
    const effectiveLead =
      data.teamLeadAgentId !== undefined ? data.teamLeadAgentId : current.teamLeadAgentId;

    if (dedupedMembers !== undefined) {
      validateMemberNonEmpty(effectiveMembers);
    }

    validateLeadInMembers(effectiveLead, effectiveMembers);

    if (dedupedMembers !== undefined) {
      validateAgentsInTrack(this.storage, current.projectId, current.trackId, effectiveMembers);
    } else if (data.teamLeadAgentId !== undefined && effectiveLead !== null) {
      // Only the lead changed — validate just the new lead, not all (stale) members.
      validateAgentsInTrack(this.storage, current.projectId, current.trackId, [effectiveLead]);
    }

    if (dedupedProfileIds !== undefined && dedupedProfileIds.length > 0) {
      validateProfilesInProject(this.storage, current.projectId, dedupedProfileIds);
    }

    const dedupedSelections = dedupeProfileConfigSelections(data.profileConfigSelections);
    if (dedupedSelections && dedupedSelections.length > 0) {
      const effectiveProfileIds = dedupedProfileIds ?? current.profileIds;
      validateSelectionsAgainstProfiles(dedupedSelections, effectiveProfileIds);
      validateConfigProfileConsistency(this.storage, dedupedSelections);
    }
    const filteredSelections =
      dedupedSelections !== undefined
        ? dedupedSelections.filter((s) => s.configIds.length > 0)
        : undefined;

    const eMM = data.maxMembers ?? current.maxMembers;
    const eMCT = data.maxConcurrentTasks ?? current.maxConcurrentTasks;
    validateConcurrentTasksCap(eMCT, eMM);

    if (
      dedupedMembers !== undefined ||
      data.teamLeadAgentId !== undefined ||
      data.maxMembers !== undefined
    ) {
      validateMemberCapacity(
        effectiveMembers,
        effectiveLead,
        eMM,
        'Team member count exceeds maxMembers',
      );
    }

    const storeData =
      dedupedMembers !== undefined
        ? {
            ...data,
            memberAgentIds: dedupedMembers,
            profileIds: dedupedProfileIds,
            profileConfigSelections: filteredSelections,
          }
        : { ...data, profileIds: dedupedProfileIds, profileConfigSelections: filteredSelections };

    const result = this.teamsStore.updateTeamInTransaction(id, storeData);
    return { current, result, dedupedMembers };
  }

  /** Replaces both profile link lists of a team, with the same validation as a team update. */
  replaceTeamProfileLinksInTransaction(
    id: string,
    links: Required<Pick<UpdateTeam, 'profileIds' | 'profileConfigSelections'>>,
  ): Team {
    return this.updateTeamInTransaction(id, links).result;
  }

  applyPresetTeamSelectionsInTransaction(
    id: string,
    profileConfigSelections: NonNullable<UpdateTeam['profileConfigSelections']>,
  ): Team {
    return this.teamsStore.runTeamSavepoint(
      () => this.updateTeamInTransaction(id, { profileConfigSelections }).result,
    );
  }

  async updateTeam(id: string, data: UpdateTeam): Promise<Team> {
    const { current, result, dedupedMembers } = await this.teamsStore.runTeamWrite(() =>
      this.updateTeamInTransaction(id, data),
    );
    const previousMaxMembers = current.maxMembers;
    const previousMaxConcurrentTasks = current.maxConcurrentTasks;
    const previousAllowTeamLeadCreateAgents = current.allowTeamLeadCreateAgents;
    const eventNames = await resolveTeamEventNames(
      this.storage,
      current.projectId,
      result.teamLeadAgentId,
    );
    const leadRecipientIds = buildLeadRecipientIds(result.teamLeadAgentId);

    if (
      result.maxMembers !== previousMaxMembers ||
      result.maxConcurrentTasks !== previousMaxConcurrentTasks ||
      result.allowTeamLeadCreateAgents !== previousAllowTeamLeadCreateAgents
    ) {
      try {
        await this.eventsService?.publish('team.config.updated', {
          teamId: id,
          projectId: current.projectId,
          teamLeadAgentId: result.teamLeadAgentId,
          teamName: result.name,
          projectName: eventNames.projectName,
          recipientIds: leadRecipientIds,
          agentName: eventNames.teamLeadAgentName,
          previous: {
            maxMembers: previousMaxMembers,
            maxConcurrentTasks: previousMaxConcurrentTasks,
            allowTeamLeadCreateAgents: previousAllowTeamLeadCreateAgents,
          },
          current: {
            maxMembers: result.maxMembers,
            maxConcurrentTasks: result.maxConcurrentTasks,
            allowTeamLeadCreateAgents: result.allowTeamLeadCreateAgents,
          },
        });
      } catch {
        // Event publish failure is non-fatal
      }
    }

    if (dedupedMembers !== undefined) {
      const previousMemberIds = new Set(current.members.map((m) => m.agentId));
      const nextMemberIds = new Set(dedupedMembers);
      const addedAgentIds = [...nextMemberIds].filter((aid) => !previousMemberIds.has(aid));
      const removedAgentIds = [...previousMemberIds].filter((aid) => !nextMemberIds.has(aid));

      for (const agentId of addedAgentIds) {
        try {
          const agent = await this.storage.getAgent(agentId).catch(() => null);
          await this.eventsService?.publish('team.member.added', {
            teamId: id,
            projectId: current.projectId,
            teamLeadAgentId: result.teamLeadAgentId,
            teamName: result.name,
            addedAgentId: agentId,
            addedAgentName: agent?.name ?? null,
            addedAgentDescription: agent?.description ?? null,
            projectName: eventNames.projectName,
            recipientIds: leadRecipientIds,
            agentName: agent?.name,
            teamLeadAgentName: eventNames.teamLeadAgentName,
          });
        } catch {
          // Best-effort
        }
      }

      for (const agentId of removedAgentIds) {
        try {
          const agent = await this.storage.getAgent(agentId).catch(() => null);
          await this.eventsService?.publish('team.member.removed', {
            teamId: id,
            projectId: current.projectId,
            teamLeadAgentId: result.teamLeadAgentId,
            teamName: result.name,
            removedAgentId: agentId,
            removedAgentName: agent?.name ?? null,
            projectName: eventNames.projectName,
            recipientIds: leadRecipientIds,
            agentName: agent?.name,
            teamLeadAgentName: eventNames.teamLeadAgentName,
          });
        } catch {
          // Best-effort
        }
      }
    }

    return result;
  }

  async disbandTeam(id: string): Promise<void> {
    await this.teamsStore.deleteTeam(id);
  }

  async deleteTeamsByProject(projectId: string): Promise<void> {
    return this.teamsStore.deleteTeamsByProject(projectId);
  }

  deleteTeamsByProjectInTransaction(projectId: string): void {
    this.teamsStore.deleteTeamsByProjectInTransaction(projectId);
  }

  async deleteTeamsByIds(ids: string[]): Promise<void> {
    if (!ids || ids.length === 0) return;
    return this.teamsStore.deleteTeamsByIds(ids);
  }

  deleteTeamsByIdsInTransaction(ids: string[]): void {
    this.teamsStore.deleteTeamsByIdsInTransaction(ids);
  }

  async listTeamsByAgent(agentId: string): Promise<Team[]> {
    return this.teamsStore.listTeamsByAgent(agentId);
  }

  async listTeamsLedByAgent(agentId: string): Promise<Team[]> {
    return this.teamsStore.getTeamLeadTeams(agentId);
  }

  async getRecipientContext(agentId: string, projectId: string): Promise<RecipientContext> {
    const agent = await this.storage.getAgent(agentId);
    if (agent.projectId !== projectId) {
      throw new ValidationError('Agent belongs to a different project', {
        agentId,
        projectId,
        agentProjectId: agent.projectId,
      });
    }

    const teams = (await this.teamsStore.listTeamsByAgent(agentId)).filter(
      (team) => team.projectId === projectId,
    );
    const teamNames = teams.map((team) => team.name).sort((a, b) => a.localeCompare(b));
    const isTeamLead = teams.some((team) => team.teamLeadAgentId === agentId);
    const memberRole = isTeamLead ? 'lead' : teamNames.length > 0 ? 'member' : null;

    return {
      isTeamLead,
      teamNames,
      memberRole,
    };
  }

  async countBusyTeamMembers(teamId: string, teamLeadAgentId: string | null): Promise<number> {
    return this.teamsStore.countBusyTeamMembers(teamId, teamLeadAgentId);
  }

  async canDeleteAgent(agentId: string): Promise<{ canDelete: boolean; blockingTeams: string[] }> {
    const leadTeams = await this.teamsStore.getTeamLeadTeams(agentId);

    return {
      canDelete: true,
      blockingTeams: leadTeams.map((t) => t.name),
    };
  }

  async listConfigsVisibleToLead(
    leadAgentId: string,
    projectId: string,
  ): Promise<
    | { configName: string; description: string | null; profileName: string; teamName: string }[]
    | { error: { code: string; message: string; data?: unknown } }
  > {
    const ledTeams = await this.teamsStore.getTeamLeadTeams(leadAgentId);
    const projectTeams = ledTeams.filter((t) => t.projectId === projectId);
    if (projectTeams.length === 0) {
      return {
        error: {
          code: 'FORBIDDEN_NOT_TEAM_LEAD',
          message: 'You do not lead any teams in this project',
        },
      };
    }
    const seen = new Set<string>();
    const configs: {
      configName: string;
      description: string | null;
      profileName: string;
      teamName: string;
    }[] = [];
    for (const team of projectTeams) {
      const teamConfigs = await this.teamsStore.listConfigsForTeam(team.id);
      for (const config of teamConfigs) {
        const profile = await this.storage.getAgentProfile(config.profileId);
        const key = `${config.name.trim().toLowerCase()}|${profile.name.trim().toLowerCase()}|${team.name.trim().toLowerCase()}`;
        if (!seen.has(key)) {
          seen.add(key);
          configs.push({
            configName: config.name,
            description: config.description,
            profileName: profile.name,
            teamName: team.name,
          });
        }
      }
    }
    return configs;
  }

  private async resolveLedTeam(
    leadAgentId: string,
    projectId: string,
    teamName?: string,
  ): Promise<{ team: Team } | { error: { code: string; message: string; data?: unknown } }> {
    const ledTeams = await this.teamsStore.getTeamLeadTeams(leadAgentId);
    const projectTeams = ledTeams.filter((t) => t.projectId === projectId);

    if (projectTeams.length === 0) {
      return {
        error: {
          code: 'FORBIDDEN_NOT_TEAM_LEAD',
          message: 'You do not lead any teams in this project',
        },
      };
    }

    if (teamName) {
      const trimmedName = teamName.trim().toLowerCase();
      const matches = projectTeams.filter((t) => t.name.trim().toLowerCase() === trimmedName);
      if (matches.length === 0) {
        return {
          error: {
            code: 'TEAM_NOT_FOUND_OR_NOT_LED',
            message: `No team named "${teamName}" found among teams you lead`,
          },
        };
      }
      return { team: matches[0] };
    }

    if (projectTeams.length === 1) {
      return { team: projectTeams[0] };
    }

    return {
      error: {
        code: 'AMBIGUOUS_TEAM_LEAD',
        message: 'You lead multiple teams. Specify teamName to disambiguate.',
        data: { candidates: projectTeams.map((t) => ({ teamName: t.name })) },
      },
    };
  }

  async createTeamAgent(input: {
    leadAgentId: string;
    projectId: string;
    teamName?: string;
    name: string;
    description?: string;
    configName: string;
    profileName?: string;
  }): Promise<
    | {
        agent: {
          id: string;
          name: string;
          description: string | null;
          profileName: string;
          configName: string;
        };
        teamName: string;
      }
    | { error: { code: string; message: string; data?: unknown } }
  > {
    // Admit before returning team/config resolution responses.
    this.gate.assertWritable(input.projectId);
    // 1. Resolve team
    const teamResult = await this.resolveLedTeam(
      input.leadAgentId,
      input.projectId,
      input.teamName,
    );
    if ('error' in teamResult) return teamResult;
    const { team } = teamResult;

    // 2. Check allowTeamLeadCreateAgents flag
    if (!team.allowTeamLeadCreateAgents) {
      return {
        error: {
          code: 'TEAM_LEAD_CREATION_DISABLED',
          message: 'Team does not allow lead-initiated agent creation',
          data: { teamId: team.id, teamName: team.name },
        },
      };
    }

    // 3. Resolve config
    const teamConfigs = await this.teamsStore.listConfigsForTeam(team.id);
    const configsWithProfiles: Array<{
      id: string;
      profileId: string;
      name: string;
      description: string | null;
      profileName: string;
    }> = [];
    for (const config of teamConfigs) {
      const profile = await this.storage.getAgentProfile(config.profileId);
      configsWithProfiles.push({
        id: config.id,
        profileId: config.profileId,
        name: config.name,
        description: config.description,
        profileName: profile.name,
      });
    }

    const trimmedConfigName = input.configName.trim().toLowerCase();
    let candidates = configsWithProfiles.filter(
      (c) => c.name.trim().toLowerCase() === trimmedConfigName,
    );
    if (input.profileName) {
      const trimmedProfileName = input.profileName.trim().toLowerCase();
      candidates = candidates.filter(
        (c) => c.profileName.trim().toLowerCase() === trimmedProfileName,
      );
    }

    if (candidates.length === 0) {
      return {
        error: {
          code: 'CONFIG_NOT_FOUND',
          message: `No provider configuration named "${input.configName}" found for this team`,
        },
      };
    }
    if (candidates.length > 1) {
      return {
        error: {
          code: 'AMBIGUOUS_CONFIG_NAME',
          message: `Multiple configurations named "${input.configName}" found. Specify profileName to disambiguate.`,
          data: {
            candidates: candidates.map((c) => ({
              configName: c.name,
              profileName: c.profileName,
            })),
          },
        },
      };
    }

    const resolved = candidates[0];

    const effectiveDescription = input.description?.trim() || resolved.description?.trim() || '';
    let agent: Agent;
    try {
      agent = await this.agentLifecycle.create(
        {
          projectId: input.projectId,
          profileId: resolved.profileId,
          providerConfigId: resolved.id,
          name: input.name,
          description: effectiveDescription,
        },
        { team, actor: { type: 'agent', id: input.leadAgentId } },
      );
    } catch (error) {
      if (error instanceof AgentNameConflictError) {
        return { error: { code: AgentNameConflictError.code, message: error.message } };
      }
      if (error instanceof TeamMemberCapReachedError) {
        return {
          error: {
            code: 'TEAM_MEMBER_CAP_REACHED',
            message: error.message,
            data: error.details,
          },
        };
      }
      throw error;
    }

    // Publish the membership addition after the capped create commits.
    try {
      const eventNames = await resolveTeamEventNames(
        this.storage,
        input.projectId,
        team.teamLeadAgentId,
      );
      await this.eventsService?.publish('team.member.added', {
        teamId: team.id,
        projectId: input.projectId,
        teamLeadAgentId: team.teamLeadAgentId,
        teamName: team.name,
        addedAgentId: agent.id,
        addedAgentName: agent.name,
        addedAgentDescription: agent.description ?? null,
        projectName: eventNames.projectName,
        recipientIds: buildLeadRecipientIds(team.teamLeadAgentId),
        agentName: agent.name,
        teamLeadAgentName: eventNames.teamLeadAgentName,
      });
    } catch (error) {
      logger.error(
        { agentId: agent.id, projectId: input.projectId, teamId: team.id, error },
        'Failed to publish team.member.added event',
      );
    }

    return {
      agent: {
        id: agent.id,
        name: agent.name,
        description: agent.description,
        profileName: resolved.profileName,
        configName: resolved.name,
      },
      teamName: team.name,
    };
  }

  async createTeamAgentForRest(input: {
    actorLeadAgentId: string;
    projectId: string;
    teamId: string;
    providerConfigId: string;
    name: string;
    description?: string;
  }) {
    const team = await this.teamsStore.getTeam(input.teamId);
    if (!team || team.projectId !== input.projectId) {
      throw new NotFoundError('Team');
    }
    if (team.teamLeadAgentId === null) {
      throw new ValidationError('Team has no lead');
    }
    if (input.actorLeadAgentId !== team.teamLeadAgentId) {
      throw new ValidationError('Not team lead');
    }

    const config = await this.storage.getProfileProviderConfig(input.providerConfigId);
    const profile = await this.storage.getAgentProfile(config.profileId);
    if (profile.projectId !== team.projectId) {
      throw new NotFoundError('Provider config');
    }

    const teamProfileIds = await this.teamsStore.listProfilesForTeam(input.teamId);
    if (!teamProfileIds.includes(config.profileId)) {
      throw new ValidationError('Profile not linked to team');
    }

    const effectiveDescription = input.description?.trim() || config.description?.trim() || '';

    let agent: Agent;
    try {
      agent = await this.agentLifecycle.create(
        {
          projectId: input.projectId,
          profileId: config.profileId,
          providerConfigId: input.providerConfigId,
          name: input.name,
          description: effectiveDescription,
        },
        { team, actor: { type: 'agent', id: input.actorLeadAgentId } },
      );
    } catch (error) {
      if (error instanceof TeamMemberCapReachedError) {
        throw new ConflictError('Team is at member cap');
      }
      throw error;
    }

    try {
      const eventNames = await resolveTeamEventNames(
        this.storage,
        input.projectId,
        team.teamLeadAgentId,
      );
      await this.eventsService?.publish('team.member.added', {
        teamId: input.teamId,
        projectId: input.projectId,
        teamLeadAgentId: team.teamLeadAgentId,
        teamName: team.name,
        addedAgentId: agent.id,
        addedAgentName: agent.name,
        addedAgentDescription: agent.description ?? null,
        projectName: eventNames.projectName,
        recipientIds: buildLeadRecipientIds(team.teamLeadAgentId),
        agentName: agent.name,
        teamLeadAgentName: eventNames.teamLeadAgentName,
      });
    } catch {
      // Best-effort
    }

    return agent;
  }

  private async resolveTeamMemberTarget(
    input: TeamMemberTargetInput,
    verb: keyof typeof TEAM_LEAD_TARGET_CODES,
  ): Promise<
    | { team: Team; targetAgent: Agent }
    | { error: { code: string; message: string; data?: unknown } }
  > {
    const teamResult = await this.resolveLedTeam(
      input.leadAgentId,
      input.projectId,
      input.teamName,
    );
    if ('error' in teamResult) return teamResult;
    const { team } = teamResult;

    const teamDetail = await this.teamsStore.getTeam(team.id);
    if (!teamDetail) {
      return { error: { code: 'TEAM_NOT_FOUND_OR_NOT_LED', message: 'Team no longer exists' } };
    }
    const memberAgentIds = teamDetail.members.map((m) => m.agentId);
    const { items: projectAgents } = await this.storage.listAgents(
      input.projectId,
      trackScopeFor(team.trackId),
      {
        limit: 10000,
        excludeDisabled: true,
      },
    );
    const memberAgents = projectAgents.filter((a) => memberAgentIds.includes(a.id));

    const trimmedName = input.name.trim().toLowerCase();
    const nameMatches = memberAgents.filter((a) => a.name.trim().toLowerCase() === trimmedName);

    if (nameMatches.length === 0) {
      return agentNotFoundInTeam(input.name, team.name);
    }
    if (nameMatches.length > 1) {
      return {
        error: {
          code: 'AMBIGUOUS_AGENT_NAME',
          message: `Multiple agents named "${input.name}" found in team "${team.name}". Cannot disambiguate.`,
        },
      };
    }

    const targetAgent = nameMatches[0];

    if (targetAgent.id === team.teamLeadAgentId) {
      return {
        error: {
          code: TEAM_LEAD_TARGET_CODES[verb],
          message: `Cannot ${verb} "${targetAgent.name}" — they are the team lead of "${team.name}"`,
        },
      };
    }

    // A shared agent's session and lifetime affect every team it belongs to.
    const agentTeams = await this.teamsStore.listTeamsByAgent(targetAgent.id);
    for (const agentTeam of agentTeams) {
      if (agentTeam.id === team.id) continue;
      if (agentTeam.teamLeadAgentId === targetAgent.id) {
        return {
          error: {
            code: 'TARGET_LEADS_OTHER_TEAM',
            message: `Cannot ${verb} "${targetAgent.name}" — they lead team "${agentTeam.name}"`,
          },
        };
      }
      return {
        error: {
          code: 'TARGET_BELONGS_TO_OTHER_TEAM',
          message: `Cannot ${verb} "${targetAgent.name}" — they also belong to team "${agentTeam.name}". Remove them from that team first.`,
        },
      };
    }

    return { team, targetAgent };
  }

  async controlTeamMemberSession(
    input: TeamMemberTargetInput & { action: TeamMemberSessionAction },
  ): Promise<
    | { result: TeamMemberSessionControlResult }
    | { error: { code: string; message: string; data?: unknown } }
  > {
    this.gate.assertWritable(input.projectId);
    const target = await this.resolveTeamMemberTarget(input, 'control');
    if ('error' in target) return target;

    const { targetAgent } = target;
    const activeSession = await this.activeSessionLookup.getActiveSession(
      targetAgent.id,
      input.projectId,
    );

    if (input.action === 'restart') {
      const session = await this.sessionLifecycle.restart(targetAgent.id, input.projectId, {
        source: 'team-management',
      });
      if (activeSession && session.id === activeSession.sessionId) {
        return {
          error: {
            code: 'RESTART_FAILED',
            message: `Could not restart "${targetAgent.name}" — the previous session is still active`,
          },
        };
      }
      return {
        result: {
          agentId: targetAgent.id,
          action: 'restart',
          performedAs: 'restart',
          ...(activeSession ? { previousSessionId: activeSession.sessionId } : {}),
          sessionId: session.id,
        },
      };
    }

    if (!activeSession) {
      return {
        error: {
          code: 'NO_ACTIVE_SESSION',
          message: `No active session for "${targetAgent.name}"`,
        },
      };
    }

    if (input.action === 'stop') {
      await this.sessionLifecycle.terminate(activeSession.sessionId, {
        source: 'team-management',
        expectedAgentId: targetAgent.id,
      });
      return {
        result: {
          agentId: targetAgent.id,
          action: 'stop',
          performedAs: 'stop',
          previousSessionId: activeSession.sessionId,
        },
      };
    }

    const providerName = activeSession.providerNameAtLaunch;
    const adapter =
      providerName && this.providerAdapterFactory.isSupported(providerName)
        ? this.providerAdapterFactory.getAdapter(providerName)
        : undefined;
    const command =
      adapter && isSessionCommandCapable(adapter) ? adapter.sessionCommands.compact : undefined;
    if (!command) {
      return {
        error: {
          code: 'COMPACT_UNSUPPORTED',
          message: `The provider for "${targetAgent.name}" does not support compaction`,
        },
      };
    }

    const [delivery] = await this.messageEnqueue.enqueue([
      {
        agentId: targetAgent.id,
        text: command,
        source: 'team.session_control',
        submitKeys: ['Enter'],
        deliveryMode: 'immediate',
        projectId: input.projectId,
        senderAgentId: input.leadAgentId,
        commandGuard: { sessionId: activeSession.sessionId },
      },
    ]);
    if (!delivery || delivery.status === 'failed') {
      const error = delivery?.error;
      const code = isCommandGuardError(error) ? error : 'DELIVERY_FAILED';
      return {
        error: { code, message: `Could not deliver the compact command to "${targetAgent.name}"` },
      };
    }
    return {
      result: {
        agentId: targetAgent.id,
        action: 'compact',
        performedAs: 'command',
        sessionId: activeSession.sessionId,
        deliveryStatus: delivery.status,
      },
    };
  }

  async deleteTeamAgent(
    input: TeamMemberTargetInput,
  ): Promise<
    | { result: { deletedAgentId: string; deletedAgentName: string; teamName: string } }
    | { error: { code: string; message: string } }
  > {
    // Admit before terminating team-agent tmux sessions.
    this.gate.assertWritable(input.projectId);
    const target = await this.resolveTeamMemberTarget(input, 'delete');
    if ('error' in target) return target;
    const { team, targetAgent } = target;

    if (
      targetAgent.trackId != null &&
      (await this.storage.getTrack(targetAgent.trackId)).ownerAgentId === targetAgent.id
    ) {
      return {
        error: {
          code: 'AGENT_IS_TRACK_OWNER',
          message: `"${targetAgent.name}" is the track owner`,
        },
      };
    }

    // Auto-terminate running sessions (best-effort)
    try {
      const sessionsService = this.getSessionsService();
      const activeSessions = await sessionsService.listActiveSessions(
        input.projectId,
        new Set([targetAgent.id]),
      );
      for (const session of activeSessions) {
        try {
          await sessionsService.terminateSession(
            session.id,
            { source: 'team-management', reason: 'agent-deletion' },
            { expectedAgentId: targetAgent.id },
          );
        } catch (error) {
          logger.error(
            { sessionId: session.id, agentId: targetAgent.id, error },
            'Failed to terminate session before agent deletion',
          );
        }
      }
    } catch (error) {
      logger.error(
        { agentId: targetAgent.id, error },
        'Failed to list active sessions before agent deletion',
      );
    }

    // A Disable can commit while the session stop above runs; the delete transaction refuses it.
    try {
      const agent = await this.agentLifecycle.delete(targetAgent.id, {
        team,
        actor: { type: 'agent', id: input.leadAgentId },
        guards: { protectDisabled: true },
      });
      return {
        result: { deletedAgentId: agent.id, deletedAgentName: agent.name, teamName: team.name },
      };
    } catch (error) {
      if (error instanceof AgentDisabledError) {
        return agentNotFoundInTeam(input.name, team.name);
      }
      if (error instanceof AgentHasRunningSessionsError) {
        return {
          error: { code: AgentHasRunningSessionsError.code, message: error.message },
        };
      }
      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // Mobile chat-tunnel agent create/delete facades (MobileAddAgent T2).
  // The cloud-tunnel module composes these via TeamsService (never TeamsStore),
  // so the team-domain validation + event enrichment stay in one place.
  // ---------------------------------------------------------------------------

  /**
   * `chat.createTeamAgent` facade: resolve the team (assert it belongs to `projectId`, reject a
   * lead-less team), then delegate to {@link createTeamAgentForRest} with the team's own lead as
   * the actor (DEC-2: human-initiated, NOT gated on `allowTeamLeadCreateAgents`, mirroring REST).
   * `createTeamAgentForRest` validates profile-linked-to-team + per-project name-uniqueness, and
   * creates atomically under the member cap (emitting `agent.created` + `team.member.added`).
   */
  async createTeamAgentForChat(input: {
    projectId: string;
    teamId: string;
    name: string;
    providerConfigId: string;
    description?: string;
  }): Promise<Agent> {
    const team = await this.teamsStore.getTeam(input.teamId);
    if (!team) {
      throw new NotFoundError('Team', input.teamId);
    }
    if (team.projectId !== input.projectId) {
      throw new ForbiddenError('Team does not belong to the requested project', {
        code: 'TEAM_PROJECT_MISMATCH',
        teamId: input.teamId,
        projectId: input.projectId,
      });
    }
    if (team.teamLeadAgentId === null) {
      throw new ValidationError('Team has no lead');
    }
    return this.createTeamAgentForRest({
      actorLeadAgentId: team.teamLeadAgentId,
      projectId: input.projectId,
      teamId: input.teamId,
      providerConfigId: input.providerConfigId,
      name: input.name,
      description: input.description,
    });
  }

  /** Create a standalone chat agent with the selected config's default description. */
  async createIndependentAgentForChat(input: {
    projectId: string;
    name: string;
    profileId: string;
    providerConfigId: string;
    description?: string;
  }): Promise<Agent> {
    // Project-guard the selected profile FIRST — prove it belongs to this project
    // before any config lookup, so config validation can never run against an
    // out-of-project profile and a foreign profile id is never revealed.
    const profile = await this.storage.getAgentProfile(input.profileId);
    if (profile.projectId !== input.projectId) {
      throw new ForbiddenError('Profile does not belong to the requested project', {
        code: 'PROFILE_PROJECT_MISMATCH',
        profileId: input.profileId,
        projectId: input.projectId,
      });
    }

    const config = await getProfileConfigOrThrow(
      this.storage,
      input.providerConfigId,
      input.profileId,
    );

    return this.agentLifecycle.create(
      {
        projectId: input.projectId,
        profileId: input.profileId,
        providerConfigId: input.providerConfigId,
        name: input.name,
        description: input.description?.trim() || config.description?.trim() || '',
      },
      { actor: null },
    );
  }

  /**
   * `chat.getAgentOverrides` facade: the agent's current config and overrides, every config of
   * its profile in position order, and the model and effort catalogs of their providers.
   * The caller has already asserted the agent belongs to the project.
   */
  async getAgentOverridesForChat(input: { agentId: string }): Promise<AgentOverridesForChat> {
    const agent = await this.storage.getAgent(input.agentId);
    const configs = await this.storage.listProfileProviderConfigsByProfile(agent.profileId);

    const providerNames = new Map<string, string | undefined>();
    for (const config of configs) {
      if (!providerNames.has(config.providerId)) {
        providerNames.set(config.providerId, config.providerName);
      }
    }
    const providerIds = [...providerNames.keys()];
    const [models, efforts] = await Promise.all([
      this.storage.listProviderModelsByProviderIds(providerIds),
      this.storage.listProviderEffortsByProviderIds(providerIds),
    ]);

    const modelsByProvider = groupNamesByProvider(models);
    const effortsByProvider = groupNamesByProvider(efforts);

    return {
      ...toOverrideValues(agent),
      configs: configs.map((config) => ({
        id: config.id,
        name: config.name,
        providerId: config.providerId,
        providerName: config.providerName,
        model: config.model,
        optionsModel: extractModelFromProfileOptions(config.options),
        effort: config.effort,
      })),
      providers: providerIds.map((providerId) => {
        const providerName = providerNames.get(providerId);
        const support = providerName
          ? this.providerAdapterFactory.getEffortSupport(providerName)
          : NO_EFFORT_SUPPORT;
        return {
          providerId,
          models: modelsByProvider.get(providerId) ?? [],
          efforts: effortsByProvider.get(providerId) ?? [],
          ...support,
        };
      }),
    };
  }

  /**
   * `chat.setAgentOverrides` facade: store the agent's config, model override and effort
   * override. The config must belong to the agent's profile. Values are not checked against the
   * provider catalogs, and a running session keeps its values until the next launch or restart.
   * The caller has already asserted the agent belongs to the project.
   */
  async setAgentOverridesForChat(
    input: AgentOverrideValues & { projectId: string },
  ): Promise<AgentOverrideValues> {
    this.gate.assertWritable(input.projectId);
    const agent = await this.storage.getAgent(input.agentId);
    await getProfileConfigOrThrow(this.storage, input.providerConfigId, agent.profileId);
    const updated = await this.agentLifecycle.update(input.agentId, {
      providerConfigId: input.providerConfigId,
      modelOverride: input.modelOverride,
      effortOverride: input.effortOverride,
    });
    return toOverrideValues(updated);
  }

  /** The chat caller has already checked project scope. Storage protects every team lead. */
  async deleteAgentForChat(input: { projectId: string; agentId: string }): Promise<void> {
    // Admit before returning the team-lead deletion conflict.
    this.gate.assertWritable(input.projectId);
    await this.agentLifecycle.delete(input.agentId, {
      actor: null,
      guards: { protectTeamLead: true },
    });
  }

  async deleteAgentForAutomation(input: { projectId: string; agentId: string }): Promise<void> {
    await this.agentLifecycle.delete(input.agentId, {
      actor: null,
      guards: { protectProjectOwner: true, protectTeamLead: true, protectDisabled: true },
    });
  }

  /**
   * Disable a team agent, then stop its running session. Storage checks eligibility in the
   * same transaction as the flag write, so a rejected request never stops a session. When the
   * stop fails, a flag that this call set is cleared again and the stop error is returned.
   */
  async disableAgent(agentId: string, source: SessionStoppedSource): Promise<Agent> {
    return this.agentStateQueue.run(agentId, async () => {
      const { agent, changed } = await this.storage.disableAgent(agentId);
      try {
        await this.sessionLifecycle.stopDisabledAgent(agentId, {
          source,
          reason: 'user-requested',
        });
      } catch (error) {
        if (changed) {
          try {
            await this.storage.enableAgent(agentId);
          } catch (rollbackError) {
            logger.error(
              { agentId, error: rollbackError },
              'Failed to clear the disabled flag after the session stop failed',
            );
          }
        }
        throw error;
      }
      if (changed) {
        await publishAgentsUpdated(this.eventsService, agent.projectId, [agent.id]);
        await this.notifyLeadsOfAgentState(agent, 'disabled');
      }
      return agent;
    });
  }

  /** Clear the disabled flag. Starts no session. */
  async enableAgent(agentId: string): Promise<Agent> {
    return this.agentStateQueue.run(agentId, async () => {
      const wasDisabled = this.storage.isAgentDisabled(agentId);
      const agent = await this.storage.enableAgent(agentId);
      if (wasDisabled) {
        await publishAgentsUpdated(this.eventsService, agent.projectId, [agent.id]);
        await this.notifyLeadsOfAgentState(agent, 'enabled');
      }
      return agent;
    });
  }

  /**
   * One system message per lead of the agent's teams. A lead without a running session is
   * not started, and a failed notice never fails the state change.
   */
  private async notifyLeadsOfAgentState(
    agent: Agent,
    state: 'disabled' | 'enabled',
  ): Promise<void> {
    const body =
      state === 'disabled'
        ? `Agent ${agent.name} is disabled. It is not available until a user enables it.`
        : `Agent ${agent.name} is enabled again.`;
    let leadIds: Set<string>;
    try {
      const teams = await this.teamsStore.listTeamsByAgent(agent.id);
      leadIds = new Set(
        teams
          .map((team) => team.teamLeadAgentId)
          .filter((leadId): leadId is string => leadId !== null && leadId !== agent.id),
      );
    } catch (error) {
      logger.warn(
        { agentId: agent.id, state, error: error instanceof Error ? error.message : error },
        'Failed to read the team leads for the agent state notice',
      );
      return;
    }
    for (const leadId of leadIds) {
      try {
        await this.messageDelivery.deliver(
          [leadId],
          {
            kind: 'pooled',
            body,
            source: 'agent.state',
            projectId: agent.projectId,
            senderName: 'System',
          },
          { submitKeys: ['Enter'], requireActiveSession: true },
        );
      } catch (error) {
        logger.warn(
          {
            agentId: agent.id,
            leadId,
            state,
            error: error instanceof Error ? error.message : error,
          },
          'Failed to notify a team lead about the agent state change',
        );
      }
    }
  }
}
