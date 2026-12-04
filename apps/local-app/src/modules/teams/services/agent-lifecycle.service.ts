import { Inject, Injectable } from '@nestjs/common';
import { ValidationError } from '../../../common/errors/error-types';
import { createLogger } from '../../../common/logging/logger';
import type { EventName, EventPayload } from '../../events/catalog';
import type { AgentDeletedEventPayload } from '../../events/catalog/agent.deleted';
import { publishAgentsUpdated } from '../../events/catalog/agent.updated';
import { EventsService } from '../../events/services/events.service';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import type {
  AgentDeleteResult,
  AgentStorage,
  DeleteAgentOptions,
  ProjectStorage,
  TransactionalStorage,
} from '../../storage/interfaces/storage.interface';
import type { Agent, CreateAgent, Team, UpdateAgent } from '../../storage/models/domain.models';
import { TeamsStore } from '../storage/teams.store';
import { buildLeadRecipientIds, resolveTeamEventNames } from './team-event-context';

const logger = createLogger('AgentLifecycleService');

type AgentActor = AgentDeletedEventPayload['actor'];
type TeamContext = Pick<Team, 'id'>;

interface CreateOptions {
  actor: AgentActor;
  team?: Pick<Team, 'id' | 'maxMembers' | 'teamLeadAgentId'>;
}

interface DeleteOptions {
  actor: AgentActor;
  guards?: Omit<DeleteAgentOptions, 'presets'>;
  team?: TeamContext;
}

function requireAgentName(name: string): string {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed) throw new ValidationError('Agent name cannot be empty or whitespace only');
  return trimmed;
}

@Injectable()
export class AgentLifecycleService {
  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: Pick<
      AgentStorage,
      'createAgent' | 'updateAgentReportingWrites' | 'deleteAgent' | 'getAgent'
    > &
      Pick<ProjectStorage, 'getProject'> &
      Pick<TransactionalStorage, 'createAgentInTransaction'>,
    private readonly teamsStore: TeamsStore,
    private readonly events: EventsService,
  ) {}

  async create(input: CreateAgent, { actor, team }: CreateOptions): Promise<Agent> {
    const data = { ...input, name: requireAgentName(input.name) };
    const agent = team
      ? await this.teamsStore.createTeamAgentAtomicCapped({
          teamId: team.id,
          maxMembers: team.maxMembers,
          teamLeadAgentId: team.teamLeadAgentId,
          createAgentFn: () => this.storage.createAgentInTransaction(data),
        })
      : await this.storage.createAgent(data);

    await this.publishBestEffort(
      'agent.created',
      {
        agentId: agent.id,
        agentName: agent.name,
        projectId: agent.projectId,
        profileId: agent.profileId,
        providerConfigId: agent.providerConfigId,
        actor,
      },
      { agentId: agent.id, projectId: agent.projectId },
    );
    return agent;
  }

  async update(id: string, patch: UpdateAgent): Promise<Agent> {
    const data =
      patch.name === undefined ? patch : { ...patch, name: requireAgentName(patch.name) };
    const { agent, writtenAgentIds } = await this.storage.updateAgentReportingWrites(id, data);
    await publishAgentsUpdated(this.events, agent.projectId, writtenAgentIds);
    return agent;
  }

  async delete(id: string, options: DeleteOptions): Promise<AgentDeleteResult['agent']> {
    const { agent, memberTeams } = await this.storage.deleteAgent(id, {
      ...options.guards,
      presets: 'remove',
    });

    for (const team of memberTeams) {
      if (!team.survived || team.teamLeadAgentId === agent.id) continue;

      // Never rejects: each lookup failure leaves its name out.
      const eventNames = await resolveTeamEventNames(
        this.storage,
        agent.projectId,
        team.teamLeadAgentId,
      );
      await this.publishBestEffort(
        'team.member.removed',
        {
          teamId: team.id,
          teamName: team.name,
          projectId: agent.projectId,
          teamLeadAgentId: team.teamLeadAgentId,
          removedAgentId: agent.id,
          removedAgentName: agent.name,
          recipientIds: buildLeadRecipientIds(team.teamLeadAgentId),
          agentName: agent.name,
          ...eventNames,
        },
        { agentId: agent.id, teamId: team.id },
      );
    }

    const teamId = options.team?.id ?? memberTeams[0]?.id ?? null;
    const teamName = memberTeams.find((team) => team.id === teamId)?.name ?? null;
    await this.publishBestEffort(
      'agent.deleted',
      {
        agentId: agent.id,
        agentName: agent.name,
        projectId: agent.projectId,
        actor: options.actor,
        teamId,
        teamName,
      },
      { agentId: agent.id, projectId: agent.projectId },
    );
    return agent;
  }

  /** The write has committed: a failed publish is logged and never fails the call. */
  private async publishBestEffort<N extends EventName>(
    name: N,
    payload: EventPayload<N>,
    logContext: Record<string, string>,
  ): Promise<void> {
    try {
      await this.events.publish(name, payload);
    } catch (error) {
      logger.error({ ...logContext, error }, `Failed to publish ${name} event`);
    }
  }
}
