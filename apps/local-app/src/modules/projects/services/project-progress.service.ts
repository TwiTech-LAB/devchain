import { HOW_IT_WORKS_TAG, ROUTED_BINDING_STATES } from '@devchain/shared';
import { Inject, Injectable } from '@nestjs/common';
import { getEnvConfig } from '../../../common/config/env.config';
import { PendingAskUserQuestionService } from '../../hooks/services/pending-ask-user-question.service';
import { isClaimedHost } from '../../remotes/host-api-key';
import { isTurnBusy } from '../../sessions/services/agent-presence-aggregator';
import { AgentReportStore, type AgentReportPage } from '../../sessions/services/agent-report.store';
import { SessionsService } from '../../sessions/services/sessions.service';
import type { AgentPresenceDto } from '../../sessions/dtos/sessions.dto';
import type { RegistryTemplateMetadataDto } from '../../settings/dtos/settings.dto';
import { SettingsService } from '../../settings/services/settings.service';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import type {
  AgentCurrentEpic,
  AgentStorage,
  EpicStorage,
  ListResult,
  ProjectAgentRosterEntry,
  ProgressProjectListOptions,
  ProjectStatusProgress,
  ProjectStatusSummary,
  ProjectStorage,
  PromptStorage,
  RecentProjectEpic,
  RemoteStorage,
  StatusStorage,
  TrackStorage,
} from '../../storage/interfaces/storage.interface';
import type { RemoteProjectBinding, Track } from '../../storage/models/domain.models';
import { TeamsService } from '../../teams/services/teams.service';
import { VaultRequestStore } from '../../vault-requests/vault-request.store';

type ProjectProgressStorage = Pick<ProjectStorage, 'getProject' | 'listProgressProjects'> &
  Pick<StatusStorage, 'listProjectStatusSummaries' | 'listProjectStatusProgress'> &
  Pick<EpicStorage, 'listRecentProjectEpics' | 'listAgentCurrentEpics'> &
  Pick<AgentStorage, 'listProjectAgentRoster'> &
  Pick<TrackStorage, 'listTracks'> &
  Pick<PromptStorage, 'findFirstTaggedProjectPrompt'> &
  Pick<RemoteStorage, 'listRemoteProjectBindings' | 'listRemoteRegistrationIdentities'>;

export interface ProjectIdentity {
  id: string;
  name: string;
}

export interface ProjectTemplateMetadata {
  slug: string;
  version: string | null;
  source: NonNullable<RegistryTemplateMetadataDto['source']>;
}

type ContextAgent = Pick<ProjectAgentRosterEntry, 'id' | 'name' | 'description' | 'disabled'>;
type MainAgent<T> = T & { isProjectOwner: boolean };
type ProjectTrack<T> = Pick<Track, 'id' | 'name' | 'slug' | 'status' | 'ownerAgentId'> & {
  agents: T[];
};
interface ContextTeam {
  id: string;
  name: string;
  leadAgentId: string | null;
  memberAgentIds: string[];
}

interface ProgressAgent extends Omit<ContextAgent, 'description'> {
  online: boolean;
  sessionId: string | null;
  activityState: NonNullable<AgentPresenceDto['activityState']> | null;
  turnActivityState: NonNullable<AgentPresenceDto['turnActivityState']> | null;
  busySince: string | null;
  turnBusySince: string | null;
  idleSince: string | null;
  lastActivityAt: string | null;
  waitingQuestion: boolean;
  currentTask: Omit<AgentCurrentEpic, 'agentId'> | null;
  recentSteps: string[];
}

export interface ProjectProgressContext {
  project: ProjectIdentity & {
    description: string | null;
    templateMetadata: ProjectTemplateMetadata | null;
  };
  howItWorks: { promptId: string; title: string; content: string } | null;
  statuses: ProjectStatusSummary[];
  teams: ContextTeam[];
  agents: MainAgent<ContextAgent>[];
  tracks: Array<ProjectTrack<ContextAgent> & { teams: ContextTeam[] }>;
}

export interface ProjectProgress {
  agentReports: AgentReportPage;
  asOf: string;
  project: ProjectIdentity;
  statuses: Array<ProjectStatusSummary & Pick<ProjectStatusProgress, 'topLevel' | 'subEpics'>>;
  recentEpics: { items: RecentProjectEpic[]; total: number };
  agents: MainAgent<ProgressAgent>[];
  tracks: ProjectTrack<ProgressAgent>[];
  waitingOnUser: { questions: number; oldestQuestionAgeMs: number | null; vaultRequests: number };
}

interface ProjectLiveCounts {
  agentsOnline: number;
  agentsBusy: number;
  waitingQuestions: number;
  vaultRequests: number;
}

export interface ProjectProgressRow extends ProjectIdentity {
  templateMetadata: ProjectTemplateMetadata | null;
  remote: ProjectIdentity | null;
  statuses: Array<Pick<ProjectStatusProgress, 'id' | 'label' | 'topLevel'>>;
  live: ProjectLiveCounts | null;
  latestEpicUpdateAt: string | null;
}

export interface ProjectProgressPage extends ListResult<ProjectProgressRow> {
  asOf: string;
}

export function toTemplateMetadata(
  metadata: RegistryTemplateMetadataDto | null | undefined,
): ProjectTemplateMetadata | null {
  return metadata
    ? {
        slug: metadata.templateSlug,
        version: metadata.installedVersion,
        // Metadata written before the source field existed came from the registry.
        source: metadata.source ?? 'registry',
      }
    : null;
}

/** Maps each project that runs on a VM to that VM's identity. */
export function routedProjectRemotes(
  bindings: RemoteProjectBinding[],
  remotes: ProjectIdentity[],
): Map<string, ProjectIdentity | undefined> {
  const remotesById = new Map(remotes.map((remote) => [remote.id, remote]));
  return new Map(
    bindings
      .filter(({ state }) => ROUTED_BINDING_STATES.has(state))
      .map(({ projectId, remoteId }) => [projectId, remotesById.get(remoteId)]),
  );
}

function groupRoster<T>(
  tracks: Track[],
  roster: ProjectAgentRosterEntry[],
  projectAgent: (agent: ProjectAgentRosterEntry) => T,
) {
  const agents: MainAgent<T>[] = [];
  const groups = new Map<string, ProjectTrack<T>>();
  for (const { id, name, slug, status, ownerAgentId } of tracks) {
    groups.set(id, { id, name, slug, status, ownerAgentId, agents: [] });
  }
  for (const agent of roster) {
    const row = projectAgent(agent);
    if (agent.trackId === null) {
      agents.push({ ...row, isProjectOwner: agent.isProjectOwner });
    } else {
      groups.get(agent.trackId)?.agents.push(row);
    }
  }
  return { agents, tracks: [...groups.values()] };
}

function recordWaitingSession(sessions: Set<string>, state: AgentPresenceDto | undefined): boolean {
  if (
    !state?.online ||
    !state.pendingQuestion ||
    !state.sessionId ||
    sessions.has(state.sessionId)
  ) {
    return false;
  }
  sessions.add(state.sessionId);
  return true;
}

@Injectable()
export class ProjectProgressService {
  constructor(
    @Inject(STORAGE_SERVICE) private readonly storage: ProjectProgressStorage,
    private readonly sessions: SessionsService,
    private readonly reports: AgentReportStore,
    private readonly teams: TeamsService,
    private readonly settings: SettingsService,
    private readonly pendingQuestions: PendingAskUserQuestionService,
    private readonly vaultRequests: VaultRequestStore,
  ) {}

  async getContext(projectId: string): Promise<ProjectProgressContext> {
    const { id, name, description } = await this.storage.getProject(projectId);
    const [guide, statuses, teams, roster, tracks] = await Promise.all([
      this.storage.findFirstTaggedProjectPrompt(id, HOW_IT_WORKS_TAG),
      this.storage.listProjectStatusSummaries(id),
      this.teams.listTeamsWithMemberIds(id, 'all'),
      this.storage.listProjectAgentRoster([id], 'all'),
      this.storage.listTracks(id),
    ]);
    const grouped = groupRoster(tracks, roster, ({ id, name, description, disabled }) => ({
      id,
      name,
      description,
      disabled,
    }));
    const teamsByTrack = new Map<string | null, ContextTeam[]>();
    for (const { trackId, id, name, teamLeadAgentId, memberAgentIds } of teams) {
      const group = teamsByTrack.get(trackId) ?? [];
      group.push({ id, name, leadAgentId: teamLeadAgentId, memberAgentIds });
      teamsByTrack.set(trackId, group);
    }

    return {
      project: {
        id,
        name,
        description,
        templateMetadata: toTemplateMetadata(this.settings.getProjectTemplateMetadata(id)),
      },
      howItWorks: guide?.content.trim()
        ? { promptId: guide.id, title: guide.title, content: guide.content }
        : null,
      statuses,
      teams: teamsByTrack.get(null) ?? [],
      agents: grouped.agents,
      tracks: grouped.tracks.map((track) => ({
        ...track,
        teams: teamsByTrack.get(track.id) ?? [],
      })),
    };
  }

  async getProgress(
    projectId: string,
    limit?: number,
    reportsAfter?: string,
  ): Promise<ProjectProgress> {
    const { id, name } = await this.storage.getProject(projectId);
    const [statusRows, recentEpics, currentEpics, tracks, { roster, presence }] = await Promise.all(
      [
        this.storage.listProjectStatusProgress([id]),
        this.storage.listRecentProjectEpics(id, limit),
        this.storage.listAgentCurrentEpics(id),
        this.storage.listTracks(id),
        this.readPresence([id]),
      ],
    );
    const tasksByAgent = new Map(currentEpics.map(({ agentId, ...task }) => [agentId, task]));
    const now = Date.now();
    const waitingSessions = new Set<string>();
    const grouped = groupRoster(tracks, roster, ({ id, name, disabled }): ProgressAgent => {
      const state = presence.get(id);
      recordWaitingSession(waitingSessions, state);
      return {
        id,
        name,
        disabled,
        online: state?.online ?? false,
        sessionId: state?.sessionId ?? null,
        activityState: state?.activityState ?? null,
        turnActivityState: state?.turnActivityState ?? null,
        busySince: state?.busySince ?? null,
        turnBusySince: state?.turnBusySince ?? null,
        idleSince: state?.idleSince ?? null,
        lastActivityAt: state?.lastActivityAt ?? null,
        waitingQuestion: state?.pendingQuestion ?? false,
        currentTask: tasksByAgent.get(id) ?? null,
        recentSteps: state?.recentSteps ?? [],
      };
    });

    return {
      asOf: new Date(now).toISOString(),
      project: { id, name },
      statuses: statusRows.map(({ id, label, position, hidden, topLevel, subEpics }) => ({
        id,
        label,
        position,
        hidden,
        topLevel,
        subEpics,
      })),
      recentEpics,
      agentReports: this.reports.page(id, reportsAfter),
      ...grouped,
      waitingOnUser: {
        questions: waitingSessions.size,
        oldestQuestionAgeMs: this.pendingQuestions.oldestPendingAgeMs(waitingSessions, now),
        vaultRequests: this.readVaultCounts().get(id) ?? 0,
      },
    };
  }

  async listProgress(options: ProgressProjectListOptions = {}): Promise<ProjectProgressPage> {
    const { items, total, offset, limit } = await this.storage.listProgressProjects(options);
    const page = { total, offset, limit };
    if (items.length === 0) return { ...page, items: [], asOf: new Date().toISOString() };
    const onVm = isClaimedHost(getEnvConfig().DEVCHAIN_HOST_ETC_DIR);

    const projectIds = items.map(({ id }) => id);
    const [statuses, remotes] = await Promise.all([
      this.storage.listProjectStatusProgress(projectIds),
      onVm ? new Map<string, ProjectIdentity | undefined>() : this.readRoutedProjects(),
    ]);
    const liveProjectIds = projectIds.filter((id) => !remotes.has(id));
    const live = await this.readLiveCounts(liveProjectIds);
    const metadata = this.settings.getAllProjectTemplateMetadataMap();
    const rows = new Map<string, ProjectProgressRow>();

    for (const { id, name } of items) {
      rows.set(id, {
        id,
        name,
        templateMetadata: toTemplateMetadata(metadata.get(id)),
        remote: remotes.get(id) ?? null,
        statuses: [],
        live: live.get(id) ?? null,
        latestEpicUpdateAt: null,
      });
    }

    for (const { projectId, id, label, topLevel, latestEpicUpdateAt } of statuses) {
      const row = rows.get(projectId);
      if (!row) continue;
      row.statuses.push({ id, label, topLevel });
      if (
        latestEpicUpdateAt &&
        (!row.latestEpicUpdateAt || latestEpicUpdateAt > row.latestEpicUpdateAt)
      ) {
        row.latestEpicUpdateAt = latestEpicUpdateAt;
      }
    }

    return { ...page, items: [...rows.values()], asOf: new Date().toISOString() };
  }

  private async readPresence(projectIds: string[]) {
    const [roster, presence] = await Promise.all([
      this.storage.listProjectAgentRoster(projectIds, 'all'),
      this.sessions.getAgentPresence(),
    ]);
    return { roster, presence };
  }

  private async readRoutedProjects(): Promise<Map<string, ProjectIdentity | undefined>> {
    return routedProjectRemotes(
      await this.storage.listRemoteProjectBindings(),
      this.storage.listRemoteRegistrationIdentities(),
    );
  }

  private async readLiveCounts(projectIds: string[]): Promise<Map<string, ProjectLiveCounts>> {
    const counts = new Map<string, ProjectLiveCounts>();
    if (projectIds.length === 0) return counts;

    const { roster, presence } = await this.readPresence(projectIds);
    const waitingSessions = new Set<string>();
    const vaultCounts = this.readVaultCounts();
    for (const id of projectIds) {
      counts.set(id, {
        agentsOnline: 0,
        agentsBusy: 0,
        waitingQuestions: 0,
        vaultRequests: vaultCounts.get(id) ?? 0,
      });
    }

    for (const { projectId, id } of roster) {
      const project = counts.get(projectId);
      const state = presence.get(id);
      if (!project || !state?.online) continue;
      project.agentsOnline++;
      if (isTurnBusy(state)) project.agentsBusy++;
      if (recordWaitingSession(waitingSessions, state)) project.waitingQuestions++;
    }
    return counts;
  }

  private readVaultCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const { projectId, requestId } of this.vaultRequests.listPending()) {
      if (this.vaultRequests.remoteOrigin(requestId) === null) {
        counts.set(projectId, (counts.get(projectId) ?? 0) + 1);
      }
    }
    return counts;
  }
}
