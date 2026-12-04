import { and, eq, inArray, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type {
  AgentDeleteResult,
  AgentReadOptions,
  AgentStorage,
  AgentUpdateResult,
  DeleteAgentOptions,
  ListOptions,
  ListResult,
} from '../../interfaces/storage.interface';
import type { Agent, AgentProfile, CreateAgent, UpdateAgent } from '../../models/domain.models';
import {
  AgentDisabledError,
  ConflictError,
  NotFoundError,
} from '../../../../common/errors/error-types';
import {
  AgentHasRunningSessionsError,
  AgentNameConflictError,
  profileProjectMismatch,
} from '../../models/agent-errors';
import { agentNameKey } from '../../models/agent-name-key';
import { configNotFound, configProfileMismatch } from '../../models/profile-config-errors';
import {
  removeAgentFromProjectPresets,
  removeTeamFromProjectPresets,
  renameAgentInProjectPresets,
} from '../../../settings/local/project-preset-references';
import { createLogger } from '../../../../common/logging/logger';
import {
  agentProfiles,
  agents,
  epics,
  profileProviderConfigs,
  sessions,
  teamMembers,
  teams,
} from '../../db/schema';
import { resolveFamilyAgentIds, selectSessionHeir } from '../../sessions/session-row.store';
import { BaseStorageDelegate, type StorageDelegateContext } from './base-storage.delegate';

const logger = createLogger('AgentStorageDelegate');

export interface AgentStorageDelegateDependencies {
  getAgentProfile: (id: string) => Promise<AgentProfile>;
}

export class AgentStorageDelegate extends BaseStorageDelegate implements AgentStorage {
  constructor(
    context: StorageDelegateContext,
    private readonly dependencies: AgentStorageDelegateDependencies,
  ) {
    super(context);
  }

  async createAgent(data: CreateAgent): Promise<Agent> {
    return this.txRunner.runImmediateQueuedOrJoin(() => this.createAgentInTransaction(data));
  }

  createAgentInTransaction(data: CreateAgent): Agent {
    this.txRunner.assertActiveOwnership();
    this.assertProfileConfigOwnership(data.projectId, data.profileId, data.providerConfigId);
    this.assertAgentNameAvailable(data.projectId, data.name);

    const now = new Date().toISOString();
    const agent: Agent = {
      id: randomUUID(),
      ...data,
      isProjectOwner: data.isProjectOwner ?? false,
      description: data.description ?? null,
      modelOverride: data.modelOverride ?? null,
      effortOverride: data.effortOverride ?? null,
      disabled: false,
      createdAt: now,
      updatedAt: now,
    };

    this.db.insert(agents).values(agent).run();
    logger.info({ agentId: agent.id, projectId: agent.projectId }, 'Created agent');
    return agent;
  }

  async getAgent(id: string): Promise<Agent> {
    return this.getAgentSync(id);
  }

  getAgentSync(id: string): Agent {
    const row = this.db.select().from(agents).where(eq(agents.id, id)).limit(1).get();
    if (!row) {
      throw new NotFoundError('Agent', id);
    }
    return this.mapAgentRow(row);
  }

  isAgentDisabled(id: string): boolean {
    const row = this.db
      .select({ disabled: agents.disabled })
      .from(agents)
      .where(eq(agents.id, id))
      .get();
    return row?.disabled ?? false;
  }

  async listAgents(
    projectId: string,
    options: ListOptions & AgentReadOptions = {},
  ): Promise<ListResult<Agent>> {
    return this.listAgentsSync(projectId, options);
  }

  listAgentsSync(
    projectId: string,
    options: ListOptions & AgentReadOptions = {},
  ): ListResult<Agent> {
    const limit = options.limit || 100;
    const offset = options.offset || 0;

    const items = this.db
      .select()
      .from(agents)
      .where(
        and(
          eq(agents.projectId, projectId),
          options.excludeDisabled ? eq(agents.disabled, false) : undefined,
        ),
      )
      .limit(limit)
      .offset(offset)
      .all();

    return {
      items: items.map((item) => this.mapAgentRow(item)),
      total: items.length,
      limit,
      offset,
    };
  }

  async listProjectOwners(projectIds: string[]): Promise<Agent[]> {
    if (projectIds.length === 0) {
      return [];
    }

    const rows = await this.db
      .select()
      .from(agents)
      .where(and(eq(agents.isProjectOwner, true), inArray(agents.projectId, projectIds)));

    // The partial unique index on (project_id) for owner rows guarantees that
    // this single read can produce at most one owner for each project.
    return rows.map((row) => this.mapAgentRow(row));
  }

  async getAgentByName(
    projectId: string,
    name: string,
    options: AgentReadOptions = {},
  ): Promise<Agent & { profile?: AgentProfile }> {
    const normalized = name.toLowerCase();

    const result = await this.db
      .select()
      .from(agents)
      .where(
        and(
          eq(agents.projectId, projectId),
          sql`lower(${agents.name}) = ${normalized}`,
          options.excludeDisabled ? eq(agents.disabled, false) : undefined,
        ),
      )
      .limit(1);

    const record = result[0];
    if (!record) {
      throw new NotFoundError('Agent', `${projectId}:${name}`);
    }

    const agent = this.mapAgentRow(record);
    const profile = await this.dependencies.getAgentProfile(agent.profileId);

    return { ...agent, profile };
  }

  async updateAgent(id: string, data: UpdateAgent): Promise<Agent> {
    return this.txRunner.runImmediateQueuedOrJoin(() => this.updateAgentInTransaction(id, data));
  }

  updateAgentInTransaction(id: string, data: UpdateAgent): Agent {
    return this.updateAgentReportingWritesInTransaction(id, data).agent;
  }

  async updateAgentReportingWrites(id: string, data: UpdateAgent): Promise<AgentUpdateResult> {
    return this.txRunner.runImmediateQueuedOrJoin(() =>
      this.updateAgentReportingWritesInTransaction(id, data),
    );
  }

  private updateAgentReportingWritesInTransaction(
    id: string,
    data: UpdateAgent,
  ): AgentUpdateResult {
    this.txRunner.assertActiveOwnership();
    const current = this.getAgentSync(id);
    const projectId = data.projectId ?? current.projectId;
    this.writeGate?.assertWritable(current.projectId);
    if (projectId !== current.projectId) this.writeGate?.assertWritable(projectId);
    const profileId = data.profileId ?? current.profileId;
    const providerConfigId = data.providerConfigId ?? current.providerConfigId;
    const name = data.name ?? current.name;

    if (
      projectId !== current.projectId ||
      profileId !== current.profileId ||
      providerConfigId !== current.providerConfigId
    ) {
      this.assertProfileConfigOwnership(projectId, profileId, providerConfigId);
    }

    // Legacy duplicates may still update without changing their name key or project.
    if (projectId !== current.projectId || agentNameKey(name) !== agentNameKey(current.name)) {
      this.assertAgentNameAvailable(projectId, name, id);
    }

    const now = new Date().toISOString();
    const writtenAgentIds = [id];
    if (data.isProjectOwner === true) {
      if (current.disabled) {
        throw new AgentDisabledError(current);
      }

      const displacedOwners = this.db
        .update(agents)
        .set({ isProjectOwner: false, updatedAt: now })
        .where(and(eq(agents.projectId, current.projectId), eq(agents.isProjectOwner, true)))
        .returning({ id: agents.id })
        .all();
      writtenAgentIds.push(
        ...displacedOwners.map((owner) => owner.id).filter((ownerId) => ownerId !== id),
      );
    }

    const result = this.db
      .update(agents)
      .set({ ...data, updatedAt: now })
      .where(eq(agents.id, id))
      .run();
    if (result.changes !== 1) {
      throw new NotFoundError('Agent', id);
    }
    const agent = this.getAgentSync(id);
    if (agent.name !== current.name) {
      renameAgentInProjectPresets(this.rawClient, current.projectId, current.name, agent.name);
    }
    return { agent, writtenAgentIds };
  }

  private assertAgentNameAvailable(projectId: string, name: string, excludeId?: string): void {
    const key = agentNameKey(name);
    const projectAgents = this.db
      .select({ id: agents.id, name: agents.name })
      .from(agents)
      .where(eq(agents.projectId, projectId))
      .all();
    if (projectAgents.some((agent) => agent.id !== excludeId && agentNameKey(agent.name) === key)) {
      throw new AgentNameConflictError(name);
    }
  }

  private assertProfileConfigOwnership(
    projectId: string,
    profileId: string,
    configId: string,
  ): void {
    const profile = this.db
      .select({ projectId: agentProfiles.projectId })
      .from(agentProfiles)
      .where(eq(agentProfiles.id, profileId))
      .get();
    if (!profile) throw new NotFoundError('Agent profile', profileId);
    if (profile.projectId !== projectId) throw profileProjectMismatch(profileId, projectId);

    const config = this.db
      .select({ profileId: profileProviderConfigs.profileId })
      .from(profileProviderConfigs)
      .where(eq(profileProviderConfigs.id, configId))
      .get();
    if (!config) throw configNotFound(configId);
    if (config.profileId !== profileId) throw configProfileMismatch(configId, profileId);
  }

  async deleteAgent(id: string, options: DeleteAgentOptions): Promise<AgentDeleteResult> {
    return this.txRunner.runImmediateQueuedOrJoin(() => this.deleteAgentInTransaction(id, options));
  }

  deleteAgentInTransaction(id: string, options: DeleteAgentOptions): AgentDeleteResult {
    this.txRunner.assertActiveOwnership();
    const { name, projectId, isProjectOwner, disabled } = this.getAgentSync(id);
    this.writeGate?.assertWritable(projectId);

    if (options.protectDisabled && disabled) {
      throw new AgentDisabledError({ id, name });
    }

    if (options.protectProjectOwner && isProjectOwner) {
      throw new ConflictError(`Cannot delete "${name}" — they are the Project Owner`, {
        code: 'AGENT_IS_PROJECT_OWNER',
        agentId: id,
        projectId,
      });
    }

    if (options.protectTeamLead) {
      const ledTeam = this.db
        .select({ id: teams.id, name: teams.name, projectId: teams.projectId })
        .from(teams)
        .where(eq(teams.teamLeadAgentId, id))
        .limit(1)
        .get();

      if (ledTeam) {
        throw new ConflictError(
          `Cannot delete "${name}" — they are the lead of team "${ledTeam.name}"`,
          {
            code: 'AGENT_IS_TEAM_LEAD',
            agentId: id,
            projectId: ledTeam.projectId,
            teamId: ledTeam.id,
            teamName: ledTeam.name,
          },
        );
      }
    }

    const relatedSessions = this.db.select().from(sessions).where(eq(sessions.agentId, id)).all();
    const runningSessions = relatedSessions.filter((s) => s.status === 'running');

    if (runningSessions.length > 0) {
      throw new AgentHasRunningSessionsError(id, runningSessions.length);
    }

    const memberTeams = this.db
      .select({
        id: teams.id,
        name: teams.name,
        projectId: teams.projectId,
        teamLeadAgentId: teams.teamLeadAgentId,
      })
      .from(teamMembers)
      .innerJoin(teams, eq(teams.id, teamMembers.teamId))
      .where(eq(teamMembers.agentId, id))
      .all()
      .map((team) => {
        const members = this.db
          .select({ count: sql<number>`count(*)` })
          .from(teamMembers)
          .where(eq(teamMembers.teamId, team.id))
          .get();
        return { ...team, survived: Number(members?.count ?? 0) > 1 };
      });

    const disbandedTeams = memberTeams.filter((team) => !team.survived);
    for (const team of disbandedTeams) {
      if (team.projectId !== projectId) this.writeGate?.assertWritable(team.projectId);
    }
    const teamIdsToDisband = disbandedTeams.map((team) => team.id);
    if (teamIdsToDisband.length > 0) {
      logger.info(
        { agentId: id, teamIds: teamIdsToDisband },
        'Disbanding teams that would become empty after agent deletion',
      );
      this.db.delete(teams).where(inArray(teams.id, teamIdsToDisband)).run();
    }

    const completedSessions = relatedSessions.filter(
      (s) => s.status === 'stopped' || s.status === 'failed',
    );

    const heir = completedSessions.length > 0 ? this.findSessionHeir(id) : null;
    if (heir) {
      logger.info(
        { agentId: id, heirAgentId: heir, count: completedSessions.length },
        'Moving completed sessions of the agent to a family member',
      );
      this.db
        .update(sessions)
        .set({ agentId: heir, updatedAt: new Date().toISOString() })
        .where(and(eq(sessions.agentId, id), inArray(sessions.status, ['stopped', 'failed'])))
        .run();
    } else if (completedSessions.length > 0) {
      logger.info(
        { agentId: id, count: completedSessions.length },
        'Auto-deleting completed sessions for agent',
      );

      for (const session of completedSessions) {
        this.db.delete(sessions).where(eq(sessions.id, session.id)).run();
      }
    }

    // The foreign key clears the assignee without advancing the epic's version.
    this.db
      .update(epics)
      .set({
        agentId: null,
        version: sql`${epics.version} + 1`,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(epics.agentId, id))
      .run();

    const result = this.db.delete(agents).where(eq(agents.id, id)).run();
    if (result.changes !== 1) {
      throw new NotFoundError('Agent', id);
    }
    if (options.presets === 'remove') {
      removeAgentFromProjectPresets(this.rawClient, projectId, name);
      for (const team of disbandedTeams) {
        removeTeamFromProjectPresets(this.rawClient, team.projectId, team.name);
      }
    }
    logger.info(
      {
        agentId: id,
        deletedSessions: heir ? 0 : completedSessions.length,
        movedSessions: heir ? completedSessions.length : 0,
        disbandedTeams: teamIdsToDisband.length,
      },
      'Deleted agent',
    );
    return {
      agent: { id, name, projectId },
      memberTeams: memberTeams.map(({ id, name, teamLeadAgentId, survived }) => ({
        id,
        name,
        teamLeadAgentId,
        survived,
      })),
    };
  }

  private findSessionHeir(agentId: string): string | null {
    const members = resolveFamilyAgentIds(this.rawClient, agentId).filter((id) => id !== agentId);
    return selectSessionHeir(this.rawClient, members);
  }

  async disableAgent(id: string): Promise<{ agent: Agent; changed: boolean }> {
    return this.txRunner.runImmediateQueued(() => {
      const target = this.db.select().from(agents).where(eq(agents.id, id)).limit(1).get();
      if (!target) {
        throw new NotFoundError('Agent', id);
      }
      // Eligibility guards the enabled-to-disabled step only; a repeat keeps the flag as is.
      if (target.disabled) {
        return { agent: this.mapAgentRow(target), changed: false };
      }

      if (target.isProjectOwner) {
        throw new ConflictError(`Cannot disable "${target.name}" — they are the Project Owner`, {
          code: 'AGENT_IS_PROJECT_OWNER',
          agentId: id,
          projectId: target.projectId,
        });
      }

      const ledTeam = this.db
        .select({ id: teams.id, name: teams.name })
        .from(teams)
        .where(eq(teams.teamLeadAgentId, id))
        .limit(1)
        .get();
      if (ledTeam) {
        throw new ConflictError(
          `Cannot disable "${target.name}" — they are the lead of team "${ledTeam.name}"`,
          {
            code: 'AGENT_IS_TEAM_LEAD',
            agentId: id,
            projectId: target.projectId,
            teamId: ledTeam.id,
            teamName: ledTeam.name,
          },
        );
      }

      const membership = this.db
        .select({ teamId: teamMembers.teamId })
        .from(teamMembers)
        .where(eq(teamMembers.agentId, id))
        .limit(1)
        .get();
      if (!membership) {
        throw new ConflictError(`Cannot disable "${target.name}" — they are not in a team`, {
          code: 'AGENT_NOT_IN_TEAM',
          agentId: id,
          projectId: target.projectId,
        });
      }

      const updatedAt = new Date().toISOString();
      this.db.update(agents).set({ disabled: true, updatedAt }).where(eq(agents.id, id)).run();
      logger.info({ agentId: id, projectId: target.projectId }, 'Disabled agent');
      return { agent: this.mapAgentRow({ ...target, disabled: true, updatedAt }), changed: true };
    });
  }

  async enableAgent(id: string): Promise<Agent> {
    return this.txRunner.runImmediateQueued(() => {
      const target = this.db.select().from(agents).where(eq(agents.id, id)).limit(1).get();
      if (!target) {
        throw new NotFoundError('Agent', id);
      }
      if (!target.disabled) {
        return this.mapAgentRow(target);
      }
      const updatedAt = new Date().toISOString();
      this.db.update(agents).set({ disabled: false, updatedAt }).where(eq(agents.id, id)).run();
      logger.info({ agentId: id, projectId: target.projectId }, 'Enabled agent');
      return this.mapAgentRow({ ...target, disabled: false, updatedAt });
    });
  }

  private mapAgentRow(row: {
    id: string;
    projectId: string;
    isProjectOwner: boolean;
    profileId: string;
    providerConfigId: string;
    modelOverride?: string | null;
    effortOverride?: string | null;
    name: string;
    description: string | null;
    disabled: boolean;
    createdAt: string;
    updatedAt: string;
  }): Agent {
    return {
      id: row.id,
      projectId: row.projectId,
      isProjectOwner: row.isProjectOwner,
      profileId: row.profileId,
      providerConfigId: row.providerConfigId,
      modelOverride: row.modelOverride ?? null,
      effortOverride: row.effortOverride ?? null,
      name: row.name,
      description: row.description,
      disabled: row.disabled,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}
